pub mod commands;
pub mod crypto;
pub mod ddl;
pub mod drivers;
pub mod models;
pub mod ssh_tunnel;
pub mod storage;
pub mod transfer;

use crate::commands::AppState;
use crate::storage::AppStorage;
use std::collections::HashMap;
use std::sync::Arc;
use tauri::Manager;
use tokio::sync::RwLock;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .setup(|app| {
            let app_data_dir = app
                .path()
                .app_data_dir()
                .expect("failed to resolve app data dir");

            let storage = Arc::new(AppStorage::new(app_data_dir)?);
            let storage_clone = storage.clone();
            tauri::async_runtime::block_on(async move {
                storage_clone.ensure_seeded().await
            })?;

            app.manage(AppState {
                storage,
                sessions: Arc::new(RwLock::new(HashMap::new())),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::list_connections,
            commands::save_connection,
            commands::delete_connection,
            commands::test_connection,
            commands::connect_session,
            commands::disconnect_session,
            commands::list_object_tree,
            commands::fetch_table_page,
            commands::get_table_schema,
            commands::apply_table_mutations,
            commands::execute_sql,
            commands::get_query_history,
            commands::clear_query_history,
            commands::generate_ddl_preview,
            commands::apply_ddl,
            commands::redis_scan_keys,
            commands::redis_get_key,
            commands::redis_set_key,
            commands::redis_delete_key,
            commands::redis_exec_command,
            commands::export_data,
            commands::import_data,
        ])
        .run(tauri::generate_context!())
        .expect("error while running FerroDB Studio");
}

#[cfg(test)]
mod integration_tests {
    use crate::ddl::{generate_alter_ddl, generate_create_table_sql};
    use crate::drivers::sqlite::SqliteDriver;
    use crate::drivers::SqlDatabaseDriver;
    use crate::models::{
        ColumnDef, ConnectionInput, DbDriver, EnvKind, ExportRequest, ImportRequest,
        PageQueryRequest, RowMutation, TransferFormat,
    };
    use crate::storage::AppStorage;
    use crate::transfer::{run_export, run_import};
    use serde_json::{json, Map};
    use uuid::Uuid;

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
        assert!(tables.iter().any(|t| t.name == "v_monthly_revenue" && t.kind == "view"));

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
            .execute_sql(None, "SELECT order_no, amount_cny FROM orders WHERE order_no = 'ORD-TEST-9999'")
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

        drv.apply_mutations(
            None,
            "orders",
            &[RowMutation::Delete { primary_keys: pk }],
        )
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

        drv.close().await;
        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
}
