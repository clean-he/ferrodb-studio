use ferrodb_lib::crypto::VaultCrypto;
use ferrodb_lib::ddl::{generate_alter_ddl, generate_create_table_sql};
use ferrodb_lib::drivers::sqlite::SqliteDriver;
use ferrodb_lib::drivers::SqlDatabaseDriver;
use ferrodb_lib::models::{
    BatchMutationRequest, ColumnDef, ConnectionInput, DbDriver, EnvKind, ExportRequest,
    ImportRequest, PageQueryRequest, RowMutation, TransferFormat,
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
        "tableName": "items",
        "mutations": [
            { "kind": "update", "primaryKeys": { "id": 1 }, "changes": { "id": 2 } },
            { "kind": "insert", "values": { "code": "SKU-1", "price": 99.5 } },
            { "kind": "delete", "primaryKeys": { "id": 3 } }
        ]
    }"#;

    let req: BatchMutationRequest =
        serde_json::from_str(payload).expect("camelCase payload should deserialize");
    assert_eq!(req.connection_id, "conn-1");
    assert_eq!(req.database.as_deref(), Some("main"));
    assert_eq!(req.table_name, "items");
    assert_eq!(req.mutations.len(), 3);

    match &req.mutations[0] {
        RowMutation::Update {
            primary_keys,
            changes,
        } => {
            assert_eq!(primary_keys.get("id"), Some(&json!(1)));
            assert_eq!(changes.get("id"), Some(&json!(2)));
        }
        other => panic!("expected Update, got {other:?}"),
    }

    match &req.mutations[1] {
        RowMutation::Insert { values } => {
            assert_eq!(values.get("code"), Some(&json!("SKU-1")));
            assert_eq!(values.get("price"), Some(&json!(99.5)));
        }
        other => panic!("expected Insert, got {other:?}"),
    }

    match &req.mutations[2] {
        RowMutation::Delete { primary_keys } => {
            assert_eq!(primary_keys.get("id"), Some(&json!(3)));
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

    // Clean startup creates no seeded sample connection
    storage.cleanup_legacy_sample().unwrap();
    assert!(storage.list_connections().unwrap().is_empty());

    // Save legacy sample artifact + real user connection and ensure cleanup removes only legacy sample
    let legacy_sample = tmp_dir.join("sample_ecommerce.db");
    std::fs::write(&legacy_sample, b"").unwrap();
    storage
        .save_connection(ConnectionInput {
            id: Some("conn-sample-sqlite".into()),
            name: "legacy-sample".into(),
            group: "default".into(),
            driver: DbDriver::Sqlite,
            env: EnvKind::Dev,
            host: None,
            port: None,
            database: Some("main".into()),
            username: None,
            password: None,
            file_path: Some(legacy_sample.to_string_lossy().to_string()),
            use_tls: false,
            ssh: None,
        })
        .unwrap();

    let db_file = tmp_dir.join("test_e2e.db");
    let sqlite_conn = storage
        .save_connection(ConnectionInput {
            id: None,
            name: "e2e-sqlite".into(),
            group: "dev".into(),
            driver: DbDriver::Sqlite,
            env: EnvKind::Dev,
            host: None,
            port: None,
            database: Some("main".into()),
            username: None,
            password: None,
            file_path: Some(db_file.to_string_lossy().to_string()),
            use_tls: false,
            ssh: None,
        })
        .unwrap();

    storage.cleanup_legacy_sample().unwrap();
    assert!(!legacy_sample.exists());
    let conns_after = storage.list_connections().unwrap();
    assert_eq!(conns_after.len(), 1);
    assert_eq!(conns_after[0].id, sqlite_conn.id);

    // Save encrypted MySQL config and verify password roundtrip
    let saved = storage
        .save_connection(ConnectionInput {
            id: None,
            name: "test-mysql".into(),
            group: "dev".into(),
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

    // Connect to empty temp SQLite DB and create schema via DDL
    let drv = SqliteDriver::connect(&sqlite_conn).await.unwrap();
    let ver = drv.test_ping().await.unwrap();
    assert!(ver.starts_with("SQLite"));

    drv.apply_ddl(
        None,
        r#"
        CREATE TABLE "items" (
            "id" INTEGER PRIMARY KEY AUTOINCREMENT,
            "code" TEXT NOT NULL UNIQUE,
            "amount" REAL NOT NULL,
            "status" TEXT NOT NULL
        );
        CREATE VIEW "v_items" AS SELECT "code", "amount" FROM "items";
        "#,
    )
    .await
    .unwrap();

    let tree = drv.list_object_tree(&sqlite_conn.id).await.unwrap();
    let tables = &tree.databases[0].tables;
    assert!(tables.iter().any(|t| t.name == "items" && t.kind == "table"));
    assert!(tables.iter().any(|t| t.name == "v_items" && t.kind == "view"));

    let db_tables = drv.list_database_tables("main").await.unwrap();
    assert!(db_tables.iter().any(|t| t.name == "items" && t.kind == "table"));

    // Insert + Update + Delete inside transaction
    let mut insert_vals = Map::new();
    insert_vals.insert("code".into(), json!("ITM-1"));
    insert_vals.insert("amount".into(), json!(1200.0));
    insert_vals.insert("status".into(), json!("ACTIVE"));

    let mut insert_vals_2 = Map::new();
    insert_vals_2.insert("code".into(), json!("ITM-2"));
    insert_vals_2.insert("amount".into(), json!(350.0));
    insert_vals_2.insert("status".into(), json!("PENDING"));

    let affected = drv
        .apply_mutations(
            None,
            "items",
            &[
                RowMutation::Insert {
                    values: insert_vals,
                },
                RowMutation::Insert {
                    values: insert_vals_2,
                },
            ],
        )
        .await
        .unwrap();
    assert_eq!(affected, 2);

    // Paginated query with WHERE and ORDER BY
    let page = drv
        .fetch_table_page(&PageQueryRequest {
            connection_id: sqlite_conn.id.clone(),
            database: None,
            table_name: "items".into(),
            page: 1,
            page_size: 50,
            sort_column: Some("amount".into()),
            sort_dir: Some("desc".into()),
            where_clause: Some("amount >= 1000".into()),
        })
        .await
        .unwrap();
    assert_eq!(page.total_count, Some(1));

    // Raw SQL query verification
    let qres = drv
        .execute_sql(None, "SELECT code, amount FROM items WHERE code = 'ITM-1'")
        .await
        .unwrap();
    assert_eq!(qres.rows.len(), 1);
    assert_eq!(qres.rows[0][1], json!(1200.0));

    // Update and Delete via PK
    let mut pk = Map::new();
    pk.insert("code".into(), json!("ITM-2"));
    let mut chg = Map::new();
    chg.insert("status".into(), json!("DONE"));
    drv.apply_mutations(
        None,
        "items",
        &[RowMutation::Update {
            primary_keys: pk.clone(),
            changes: chg,
        }],
    )
    .await
    .unwrap();

    drv.apply_mutations(None, "items", &[RowMutation::Delete { primary_keys: pk }])
        .await
        .unwrap();

    // DDL generation & apply new table + ALTER + CSV export + JSON import + DROP TABLE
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

    let csv_path = tmp_dir.join("items.csv");
    let exp = run_export(
        DbDriver::Sqlite,
        &drv,
        &ExportRequest {
            connection_id: sqlite_conn.id.clone(),
            database: None,
            table_name: Some("items".into()),
            custom_sql: None,
            format: TransferFormat::Csv,
            output_path: csv_path.to_string_lossy().to_string(),
        },
    )
    .await
    .unwrap();
    assert_eq!(exp.rows_exported, 1);

    let json_path = tmp_dir.join("tags_import.json");
    std::fs::write(
        &json_path,
        r#"[{"id": 1, "tag": "alpha", "score": 95}, {"id": 2, "tag": "beta", "score": 88}]"#,
    )
    .unwrap();
    let imp = run_import(
        &drv,
        &ImportRequest {
            connection_id: sqlite_conn.id.clone(),
            database: None,
            table_name: Some("custom_tags".into()),
            format: TransferFormat::Json,
            input_path: json_path.to_string_lossy().to_string(),
        },
    )
    .await
    .unwrap();
    assert_eq!(imp.rows_imported, 2);

    drv.apply_ddl(None, r#"DROP TABLE "custom_tags";"#)
        .await
        .unwrap();
    let tree_after_drop = drv.list_object_tree(&sqlite_conn.id).await.unwrap();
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
