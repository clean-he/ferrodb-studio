use ferrodb_lib::crypto::VaultCrypto;
use ferrodb_lib::ddl::{generate_alter_ddl, generate_create_table_sql};
use ferrodb_lib::drivers::mysql::MysqlDriver;
use ferrodb_lib::drivers::sqlite::SqliteDriver;
use ferrodb_lib::drivers::SqlDatabaseDriver;
use ferrodb_lib::models::{
    BatchMutationRequest, ColumnDef, ConnectionConfig, ConnectionInput, DbDriver, EnvKind,
    ExportRequest, ImportRequest, PageQueryRequest, RowMutation, TransferFormat,
};
use ferrodb_lib::storage::AppStorage;
use ferrodb_lib::transfer::{run_export, run_import};
use serde_json::{json, Map};
use uuid::Uuid;

#[test]
fn roundtrip_aes_gcm() {
    let vault = VaultCrypto::from_raw_key([42u8; 32]);
    let secret = "P@ssw0rd_测试密码!";
    let encrypted = vault.encrypt(secret).unwrap();
    assert!(encrypted.starts_with("enc:v1:"));
    assert_ne!(encrypted, secret);
    let decrypted = vault.decrypt(&encrypted).unwrap();
    assert_eq!(decrypted, secret);
}

#[test]
fn deserializes_frontend_camelcase_row_mutations() {
    let payload = r#"{
        "connectionId": "conn-1",
        "database": "main",
        "tableName": "orders",
        "mutations": [
            { "kind": "update", "primaryKeys": { "order_id": 1001 }, "changes": { "order_id": 10012 } },
            { "kind": "insert", "values": { "order_no": "ORD-1", "amount_cny": 99.5 } },
            { "kind": "delete", "primaryKeys": { "order_id": 1002 } }
        ]
    }"#;

    let req: BatchMutationRequest = serde_json::from_str(payload).expect("camelCase payload should deserialize");
    assert_eq!(req.connection_id, "conn-1");
    assert_eq!(req.database.as_deref(), Some("main"));
    assert_eq!(req.table_name, "orders");
    assert_eq!(req.mutations.len(), 3);

    match &req.mutations[0] {
        RowMutation::Update { primary_keys, changes } => {
            assert_eq!(primary_keys.get("order_id"), Some(&json!(1001)));
            assert_eq!(changes.get("order_id"), Some(&json!(10012)));
        }
        other => panic!("expected Update, got {other:?}"),
    }

    match &req.mutations[1] {
        RowMutation::Insert { values } => {
            assert_eq!(values.get("order_no"), Some(&json!("ORD-1")));
            assert_eq!(values.get("amount_cny"), Some(&json!(99.5)));
        }
        other => panic!("expected Insert, got {other:?}"),
    }

    match &req.mutations[2] {
        RowMutation::Delete { primary_keys } => {
            assert_eq!(primary_keys.get("order_id"), Some(&json!(1002)));
        }
        other => panic!("expected Delete, got {other:?}"),
    }
}

#[test]
fn generates_postgres_create_table_ddl() {
    let cols = vec![
        ColumnDef {
            name: "id".into(),
            data_type: "BIGINT".into(),
            length: None,
            nullable: false,
            is_primary_key: true,
            default_value: None,
            comment: None,
        },
        ColumnDef {
            name: "email".into(),
            data_type: "VARCHAR".into(),
            length: Some("128".into()),
            nullable: false,
            is_primary_key: false,
            default_value: None,
            comment: None,
        },
    ];
    let sql = generate_create_table_sql(DbDriver::Postgres, "users", &cols, &[]);
    assert!(sql.contains("CREATE TABLE \"users\""));
    assert!(sql.contains("\"email\" VARCHAR(128) NOT NULL"));
    assert!(sql.contains("PRIMARY KEY (\"id\")"));
}

#[tokio::test]
async fn sqlite_end_to_end_crud_ddl_and_transfer() {
    let tmp_dir = std::env::temp_dir().join(format!("ferrodb_test_{}", Uuid::new_v4().simple()));
    let storage = AppStorage::new(tmp_dir.clone()).unwrap();
    storage.ensure_seeded().await.unwrap();

    let conns = storage.list_connections().unwrap();
    assert_eq!(conns.len(), 1);
    let sample_conn = &conns[0];
    assert_eq!(sample_conn.driver, DbDriver::Sqlite);

    // Save encrypted MySQL config and verify password roundtrip
    let saved = storage
        .save_connection(ConnectionInput {
            id: None,
            name: "test-mysql".into(),
            group: "测试".into(),
            driver: DbDriver::Mysql,
            env: EnvKind::Staging,
            host: Some("127.0.0.1".into()),
            port: Some(3306),
            database: Some("app".into()),
            username: Some("dev".into()),
            password: Some("Secret#123".into()),
            file_path: None,
            use_tls: false,
            ssh: None,
        })
        .unwrap();
    let loaded = storage.get_connection(&saved.id).unwrap();
    assert_eq!(loaded.password.as_deref(), Some("Secret#123"));

    // Connect to seeded SQLite sample DB
    let drv = SqliteDriver::connect(sample_conn).await.unwrap();
    let ver = drv.test_ping().await.unwrap();
    assert!(ver.starts_with("SQLite"));

    let tree = drv.list_object_tree(&sample_conn.id).await.unwrap();
    let tables = &tree.databases[0].tables;
    assert!(tables.iter().any(|t| t.name == "orders" && t.kind == "table"));
    assert!(tables
        .iter()
        .any(|t| t.name == "v_monthly_revenue" && t.kind == "view"));

    // Paginated query with WHERE and ORDER BY
    let page = drv
        .fetch_table_page(&PageQueryRequest {
            connection_id: sample_conn.id.clone(),
            database: None,
            table_name: "orders".into(),
            page: 1,
            page_size: 50,
            sort_column: Some("amount_cny".into()),
            sort_dir: Some("desc".into()),
            where_clause: Some("amount_cny >= 1000".into()),
        })
        .await
        .unwrap();
    assert!(page.total_count.unwrap_or(0) >= 3);

    // Insert + Update + Delete inside transaction
    let mut insert_vals = Map::new();
    insert_vals.insert("order_no".into(), json!("ORD-TEST-9999"));
    insert_vals.insert("customer_id".into(), json!(201));
    insert_vals.insert("amount_cny".into(), json!(777.0));
    insert_vals.insert("status".into(), json!("PAID"));
    insert_vals.insert("created_at".into(), json!("2026-11-27 12:00:00"));

    let affected = drv
        .apply_mutations(
            None,
            "orders",
            &[RowMutation::Insert {
                values: insert_vals,
            }],
        )
        .await
        .unwrap();
    assert_eq!(affected, 1);

    // Raw SQL query verification
    let qres = drv
        .execute_sql(
            None,
            "SELECT order_no, amount_cny FROM orders WHERE order_no = 'ORD-TEST-9999'",
        )
        .await
        .unwrap();
    assert_eq!(qres.rows.len(), 1);
    assert_eq!(qres.rows[0][1], json!(777.0));

    // Update and Delete via PK
    let mut pk = Map::new();
    pk.insert("order_no".into(), json!("ORD-TEST-9999"));
    let mut chg = Map::new();
    chg.insert("status".into(), json!("SHIPPED"));
    drv.apply_mutations(
        None,
        "orders",
        &[RowMutation::Update {
            primary_keys: pk.clone(),
            changes: chg,
        }],
    )
    .await
    .unwrap();

    drv.apply_mutations(None, "orders", &[RowMutation::Delete { primary_keys: pk }])
        .await
        .unwrap();

    // DDL generation & apply new table + CSV/JSON export & import roundtrip
    let new_cols = vec![
        ColumnDef {
            name: "id".into(),
            data_type: "INTEGER".into(),
            length: None,
            nullable: false,
            is_primary_key: true,
            default_value: None,
            comment: None,
        },
        ColumnDef {
            name: "tag".into(),
            data_type: "TEXT".into(),
            length: None,
            nullable: false,
            is_primary_key: false,
            default_value: None,
            comment: None,
        },
    ];
    let create_sql = generate_create_table_sql(DbDriver::Sqlite, "custom_tags", &new_cols, &[]);
    drv.apply_ddl(None, &create_sql).await.unwrap();

    let alter_sql = generate_alter_ddl(
        DbDriver::Sqlite,
        "custom_tags",
        &new_cols,
        &[
            new_cols[0].clone(),
            new_cols[1].clone(),
            ColumnDef {
                name: "score".into(),
                data_type: "INTEGER".into(),
                length: None,
                nullable: true,
                is_primary_key: false,
                default_value: Some("0".into()),
                comment: None,
            },
        ],
        &[],
        &[],
    );
    drv.apply_ddl(None, &alter_sql).await.unwrap();

    let csv_path = tmp_dir.join("categories.csv");
    let exp = run_export(
        DbDriver::Sqlite,
        &drv,
        &ExportRequest {
            connection_id: sample_conn.id.clone(),
            database: None,
            table_name: Some("categories".into()),
            custom_sql: None,
            format: TransferFormat::Csv,
            output_path: csv_path.to_string_lossy().to_string(),
        },
    )
    .await
    .unwrap();
    assert_eq!(exp.rows_exported, 4);

    // Import JSON into custom_tags
    let json_path = tmp_dir.join("tags_import.json");
    std::fs::write(
        &json_path,
        r#"[{"id": 1, "tag": "alpha", "score": 95}, {"id": 2, "tag": "beta", "score": 88}]"#,
    )
    .unwrap();
    let imp = run_import(
        &drv,
        &ImportRequest {
            connection_id: sample_conn.id.clone(),
            database: None,
            table_name: Some("custom_tags".into()),
            format: TransferFormat::Json,
            input_path: json_path.to_string_lossy().to_string(),
        },
    )
    .await
    .unwrap();
    assert_eq!(imp.rows_imported, 2);

    // Drop table via apply_ddl and verify removal from object tree
    drv.apply_ddl(None, r#"DROP TABLE "custom_tags";"#)
        .await
        .unwrap();
    let tree_after_drop = drv.list_object_tree(&sample_conn.id).await.unwrap();
    assert!(
        !tree_after_drop.databases[0]
            .tables
            .iter()
            .any(|t| t.name == "custom_tags"),
        "custom_tags should no longer exist after DROP TABLE"
    );

    drv.close().await;
    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
#[ignore = "requires live MySQL instance via TEST_MYSQL_* env vars"]
async fn mysql_live_docker_connection_smoke() {
    let host = std::env::var("TEST_MYSQL_HOST").unwrap_or_else(|_| "127.0.0.1".to_string());
    let port: u16 = std::env::var("TEST_MYSQL_PORT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(3306);
    let user = std::env::var("TEST_MYSQL_USER").unwrap_or_else(|_| "root".to_string());
    let password = std::env::var("TEST_MYSQL_PASSWORD").expect("TEST_MYSQL_PASSWORD must be set");
    let database = std::env::var("TEST_MYSQL_DB").ok().filter(|s| !s.trim().is_empty());

    let cfg = ConnectionConfig {
        id: "mysql-docker-test".to_string(),
        name: "Docker MySQL Smoke".to_string(),
        group: "测试".to_string(),
        driver: DbDriver::Mysql,
        env: EnvKind::Dev,
        host: Some(host.clone()),
        port: Some(port),
        database: database.clone(),
        username: Some(user.clone()),
        password: Some(password.clone()),
        file_path: None,
        use_tls: false,
        ssh: None,
        created_at: "2026-11-27T00:00:00Z".to_string(),
    };

    let t0 = std::time::Instant::now();
    let drv = MysqlDriver::connect(&cfg, None)
        .await
        .expect("MysqlDriver::connect (non-TLS) failed");
    let ver = drv.test_ping().await.expect("test_ping failed");
    let ping_ms = t0.elapsed().as_millis();
    println!("PING_OK|ver={ver}|latency_ms={ping_ms}");

    let tree = drv
        .list_object_tree("mysql-docker-test")
        .await
        .expect("list_object_tree failed");
    println!("DATABASES_COUNT={}", tree.databases.len());
    for db in &tree.databases {
        let names: Vec<&str> = db.tables.iter().map(|t| t.name.as_str()).collect();
        println!("DB={}|TABLES_COUNT={}|SAMPLE={:?}", db.name, db.tables.len(), &names[..names.len().min(8)]);
    }

    let sql_res = drv
        .execute_sql(
            None,
            "SELECT VERSION() AS version, USER() AS db_user, NOW() AS server_time",
        )
        .await
        .expect("execute_sql failed");
    println!(
        "SQL_OK|exec_ms={}|cols={:?}|rows={:?}",
        sql_res.execution_ms,
        sql_res.columns.iter().map(|c| &c.name).collect::<Vec<_>>(),
        sql_res.rows
    );

    if let Some((db_name, tbl_name)) = tree
        .databases
        .iter()
        .find_map(|db| db.tables.first().map(|t| (db.name.clone(), t.name.clone())))
    {
        let schema = drv
            .get_table_schema(Some(&db_name), &tbl_name)
            .await
            .expect("get_table_schema failed");
        println!(
            "SCHEMA_OK|target={db_name}.{tbl_name}|cols={}|indexes={}|ddl_len={}",
            schema.columns.len(),
            schema.indexes.len(),
            schema.ddl.len()
        );

        let page = drv
            .fetch_table_page(&PageQueryRequest {
                connection_id: "mysql-docker-test".to_string(),
                database: Some(db_name.clone()),
                table_name: tbl_name.clone(),
                page: 1,
                page_size: 10,
                sort_column: None,
                sort_dir: None,
                where_clause: None,
            })
            .await
            .expect("fetch_table_page failed");
        println!(
            "PAGE_OK|target={db_name}.{tbl_name}|rows={}|total={:?}|exec_ms={}",
            page.rows.len(),
            page.total_count,
            page.execution_ms
        );
    } else {
        println!("NO_USER_TABLES_PRESENT");
    }

    drv.close().await;

    // Also test TLS mode (use_tls: true)
    let mut tls_cfg = cfg.clone();
    tls_cfg.use_tls = true;
    match MysqlDriver::connect(&tls_cfg, None).await {
        Ok(tls_drv) => {
            match tls_drv.test_ping().await {
                Ok(tver) => println!("TLS_OK|ver={tver}"),
                Err(e) => println!("TLS_PING_ERR={e:#}"),
            }
            tls_drv.close().await;
        }
        Err(e) => println!("TLS_CONNECT_ERR={e:#}"),
    }
}
