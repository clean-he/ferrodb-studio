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
            storage.cleanup_legacy_sample()?;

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
            commands::list_database_tables,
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
