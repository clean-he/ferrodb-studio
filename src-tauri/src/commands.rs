use crate::ddl::{generate_alter_ddl, generate_create_table_sql};
use crate::drivers::mssql::MssqlDriver;
use crate::drivers::mysql::MysqlDriver;
use crate::drivers::postgres::PostgresDriver;
use crate::drivers::redis_driver::RedisDriver;
use crate::drivers::sqlite::SqliteDriver;
use crate::drivers::SqlDatabaseDriver;
use crate::models::{
    ApplyDdlRequest, BatchMutationRequest, ConnectionConfig, ConnectionInput, DbDriver,
    DdlPreviewRequest, ExecuteSqlRequest, ExportRequest, ExportResult, ImportRequest, ImportResult,
    ObjectTree, PageQueryRequest, QueryHistoryEntry, QueryResult, RedisCommandResult,
    RedisKeyDetail, RedisKeyItem, TableObject, TableSchema, TestConnectionResult,
};
use crate::ssh_tunnel::ActiveTunnel;
use crate::storage::AppStorage;
use crate::transfer::{run_export, run_import};
use chrono::Utc;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Instant;
use tauri::State;
use tokio::sync::RwLock;
use uuid::Uuid;

pub enum DriverHandle {
    Sql(Arc<dyn SqlDatabaseDriver>),
    Redis(Arc<RedisDriver>),
}

pub struct ActiveSession {
    pub config: ConnectionConfig,
    pub handle: DriverHandle,
    pub tunnel: Option<ActiveTunnel>,
}

pub struct AppState {
    pub storage: Arc<AppStorage>,
    pub sessions: Arc<RwLock<HashMap<String, ActiveSession>>>,
}

async fn establish_driver(cfg: &ConnectionConfig) -> anyhow::Result<(DriverHandle, Option<ActiveTunnel>)> {
    if cfg.driver == DbDriver::Sqlite {
        let drv = SqliteDriver::connect(cfg).await?;
        return Ok((DriverHandle::Sql(Arc::new(drv)), None));
    }

    let tunnel = if let Some(ssh) = &cfg.ssh {
        if ssh.enabled {
            let remote_host = cfg
                .host
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("127.0.0.1");
            let default_port = match cfg.driver {
                DbDriver::Mysql => 3306,
                DbDriver::Postgres => 5432,
                DbDriver::Redis => 6379,
                DbDriver::Mssql => 1433,
                DbDriver::Sqlite => 0,
            };
            let remote_port = cfg.port.unwrap_or(default_port);
            Some(ActiveTunnel::start(ssh, remote_host, remote_port).await?)
        } else {
            None
        }
    } else {
        None
    };

    let t_port = tunnel.as_ref().map(|t| t.local_port);

    let res: anyhow::Result<DriverHandle> = match cfg.driver {
        DbDriver::Mysql => MysqlDriver::connect(cfg, t_port)
            .await
            .map(|d| DriverHandle::Sql(Arc::new(d))),
        DbDriver::Postgres => PostgresDriver::connect(cfg, t_port)
            .await
            .map(|d| DriverHandle::Sql(Arc::new(d))),
        DbDriver::Mssql => MssqlDriver::connect(cfg, t_port)
            .await
            .map(|d| DriverHandle::Sql(Arc::new(d))),
        DbDriver::Redis => RedisDriver::connect(cfg, t_port)
            .await
            .map(|d| DriverHandle::Redis(Arc::new(d))),
        DbDriver::Sqlite => unreachable!(),
    };

    match res {
        Ok(handle) => Ok((handle, tunnel)),
        Err(e) => {
            if let Some(t) = tunnel {
                t.close();
            }
            Err(e)
        }
    }
}

async fn get_sql_driver(state: &AppState, conn_id: &str) -> Result<Arc<dyn SqlDatabaseDriver>, String> {
    let sessions = state.sessions.read().await;
    let sess = sessions
        .get(conn_id)
        .ok_or_else(|| "当前连接尚未建立会话，请先点击连接".to_string())?;
    match &sess.handle {
        DriverHandle::Sql(d) => Ok(d.clone()),
        DriverHandle::Redis(_) => Err("Redis 连接不支持关系型 SQL 操作".to_string()),
    }
}

async fn get_redis_driver(state: &AppState, conn_id: &str) -> Result<Arc<RedisDriver>, String> {
    let sessions = state.sessions.read().await;
    let sess = sessions
        .get(conn_id)
        .ok_or_else(|| "Redis 连接尚未建立会话，请先点击连接".to_string())?;
    match &sess.handle {
        DriverHandle::Redis(d) => Ok(d.clone()),
        DriverHandle::Sql(_) => Err("当前连接不是 Redis 引擎".to_string()),
    }
}

#[tauri::command]
pub async fn list_connections(state: State<'_, AppState>) -> Result<Vec<ConnectionConfig>, String> {
    state.storage.list_connections().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn save_connection(
    state: State<'_, AppState>,
    input: ConnectionInput,
) -> Result<ConnectionConfig, String> {
    state.storage.save_connection(input).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn delete_connection(state: State<'_, AppState>, connection_id: String) -> Result<(), String> {
    let removed = {
        let mut sessions = state.sessions.write().await;
        sessions.remove(&connection_id)
    };
    if let Some(sess) = removed {
        if let DriverHandle::Sql(d) = sess.handle {
            d.close().await;
        }
        if let Some(t) = sess.tunnel {
            t.close();
        }
    }
    state
        .storage
        .delete_connection(&connection_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn test_connection(input: ConnectionInput) -> Result<TestConnectionResult, String> {
    let start = Instant::now();
    let cfg = ConnectionConfig {
        id: input.id.unwrap_or_else(|| "test".to_string()),
        name: input.name,
        group: input.group,
        driver: input.driver,
        env: input.env,
        host: input.host,
        port: input.port,
        database: input.database,
        username: input.username,
        password: input.password,
        file_path: input.file_path,
        use_tls: input.use_tls,
        ssh: input.ssh,
        created_at: Utc::now().to_rfc3339(),
    };

    match establish_driver(&cfg).await {
        Ok((handle, tunnel)) => {
            let ver_res = match &handle {
                DriverHandle::Sql(d) => d.test_ping().await,
                DriverHandle::Redis(r) => r.test_ping().await,
            };
            if let DriverHandle::Sql(d) = handle {
                d.close().await;
            }
            if let Some(t) = tunnel {
                t.close();
            }
            let ms = start.elapsed().as_millis() as u64;
            match ver_res {
                Ok(ver) => Ok(TestConnectionResult {
                    success: true,
                    latency_ms: ms,
                    server_version: ver.clone(),
                    message: format!("连接成功 · {ver} · 耗时 {ms}ms"),
                }),
                Err(e) => Ok(TestConnectionResult {
                    success: false,
                    latency_ms: ms,
                    server_version: String::new(),
                    message: format!("握手后探活失败: {e}"),
                }),
            }
        }
        Err(e) => Ok(TestConnectionResult {
            success: false,
            latency_ms: start.elapsed().as_millis() as u64,
            server_version: String::new(),
            message: format!("{e:#}"),
        }),
    }
}

#[tauri::command]
pub async fn connect_session(
    state: State<'_, AppState>,
    connection_id: String,
) -> Result<ObjectTree, String> {
    let cfg = state
        .storage
        .get_connection(&connection_id)
        .map_err(|e| e.to_string())?;

    // Close existing session if present
    let prev = {
        let mut sessions = state.sessions.write().await;
        sessions.remove(&connection_id)
    };
    if let Some(old) = prev {
        if let DriverHandle::Sql(d) = old.handle {
            d.close().await;
        }
        if let Some(t) = old.tunnel {
            t.close();
        }
    }

    let (handle, tunnel) = establish_driver(&cfg)
        .await
        .map_err(|e| format!("{e:#}"))?;

    let tree = match &handle {
        DriverHandle::Sql(d) => d
            .list_object_tree(&connection_id)
            .await
            .map_err(|e| format!("{e:#}"))?,
        DriverHandle::Redis(_) => ObjectTree {
            connection_id: connection_id.clone(),
            driver: DbDriver::Redis,
            databases: vec![],
        },
    };

    let mut sessions = state.sessions.write().await;
    sessions.insert(
        connection_id,
        ActiveSession {
            config: cfg,
            handle,
            tunnel,
        },
    );

    Ok(tree)
}

#[tauri::command]
pub async fn disconnect_session(state: State<'_, AppState>, connection_id: String) -> Result<(), String> {
    let removed = {
        let mut sessions = state.sessions.write().await;
        sessions.remove(&connection_id)
    };
    if let Some(sess) = removed {
        if let DriverHandle::Sql(d) = sess.handle {
            d.close().await;
        }
        if let Some(t) = sess.tunnel {
            t.close();
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn list_object_tree(
    state: State<'_, AppState>,
    connection_id: String,
) -> Result<ObjectTree, String> {
    let sessions = state.sessions.read().await;
    if let Some(sess) = sessions.get(&connection_id) {
        return match &sess.handle {
            DriverHandle::Sql(d) => d
                .list_object_tree(&connection_id)
                .await
                .map_err(|e| format!("{e:#}")),
            DriverHandle::Redis(_) => Ok(ObjectTree {
                connection_id,
                driver: DbDriver::Redis,
                databases: vec![],
            }),
        };
    }
    drop(sessions);
    connect_session(state, connection_id).await
}

#[tauri::command]
pub async fn list_database_tables(
    state: State<'_, AppState>,
    connection_id: String,
    database: String,
) -> Result<Vec<TableObject>, String> {
    let drv = get_sql_driver(&state, &connection_id).await?;
    drv.list_database_tables(&database)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn fetch_table_page(
    state: State<'_, AppState>,
    req: PageQueryRequest,
) -> Result<QueryResult, String> {
    let drv = get_sql_driver(&state, &req.connection_id).await?;
    drv.fetch_table_page(&req).await.map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn get_table_schema(
    state: State<'_, AppState>,
    connection_id: String,
    database: Option<String>,
    table_name: String,
) -> Result<TableSchema, String> {
    let drv = get_sql_driver(&state, &connection_id).await?;
    drv.get_table_schema(database.as_deref(), &table_name)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn apply_table_mutations(
    state: State<'_, AppState>,
    req: BatchMutationRequest,
) -> Result<u64, String> {
    let drv = get_sql_driver(&state, &req.connection_id).await?;
    drv.apply_mutations(req.database.as_deref(), &req.table_name, &req.mutations)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn execute_sql(
    state: State<'_, AppState>,
    req: ExecuteSqlRequest,
) -> Result<QueryResult, String> {
    let conn_meta = {
        let sessions = state.sessions.read().await;
        sessions.get(&req.connection_id).map(|s| (s.config.name.clone(), s.config.driver))
    }
    .ok_or_else(|| "当前连接尚未建立会话，请先点击连接".to_string())?;

    let drv = get_sql_driver(&state, &req.connection_id).await?;
    let start = Instant::now();
    let res = drv.execute_sql(req.database.as_deref(), &req.sql).await;

    let entry = match &res {
        Ok(qr) => QueryHistoryEntry {
            id: Uuid::new_v4().to_string(),
            connection_id: req.connection_id.clone(),
            connection_name: conn_meta.0,
            driver: conn_meta.1,
            database: req.database.clone(),
            sql: req.sql.clone(),
            execution_ms: qr.execution_ms,
            row_count: qr.rows.len(),
            success: true,
            error: None,
            executed_at: Utc::now().to_rfc3339(),
        },
        Err(e) => QueryHistoryEntry {
            id: Uuid::new_v4().to_string(),
            connection_id: req.connection_id.clone(),
            connection_name: conn_meta.0,
            driver: conn_meta.1,
            database: req.database.clone(),
            sql: req.sql.clone(),
            execution_ms: start.elapsed().as_millis() as u64,
            row_count: 0,
            success: false,
            error: Some(format!("{e:#}")),
            executed_at: Utc::now().to_rfc3339(),
        },
    };
    let _ = state.storage.append_history(entry);

    res.map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn get_query_history(state: State<'_, AppState>) -> Result<Vec<QueryHistoryEntry>, String> {
    state.storage.list_history().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn clear_query_history(state: State<'_, AppState>) -> Result<(), String> {
    state.storage.clear_history().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn generate_ddl_preview(req: DdlPreviewRequest) -> Result<String, String> {
    if req.is_new_table {
        Ok(generate_create_table_sql(
            req.driver,
            &req.table_name,
            &req.desired_columns,
            &req.desired_indexes,
        ))
    } else {
        Ok(generate_alter_ddl(
            req.driver,
            &req.table_name,
            &req.original_columns,
            &req.desired_columns,
            &req.original_indexes,
            &req.desired_indexes,
        ))
    }
}

#[tauri::command]
pub async fn apply_ddl(state: State<'_, AppState>, req: ApplyDdlRequest) -> Result<u64, String> {
    let drv = get_sql_driver(&state, &req.connection_id).await?;
    drv.apply_ddl(req.database.as_deref(), &req.ddl_sql)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn redis_scan_keys(
    state: State<'_, AppState>,
    connection_id: String,
    pattern: String,
    count: Option<usize>,
) -> Result<Vec<RedisKeyItem>, String> {
    let drv = get_redis_driver(&state, &connection_id).await?;
    drv.scan_keys(&pattern, count.unwrap_or(100))
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn redis_get_key(
    state: State<'_, AppState>,
    connection_id: String,
    key: String,
) -> Result<RedisKeyDetail, String> {
    let drv = get_redis_driver(&state, &connection_id).await?;
    drv.get_key_detail(&key).await.map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn redis_set_key(
    state: State<'_, AppState>,
    connection_id: String,
    key: String,
    value: String,
    ttl: Option<i64>,
) -> Result<(), String> {
    let drv = get_redis_driver(&state, &connection_id).await?;
    drv.set_string_key(&key, &value, ttl)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn redis_delete_key(
    state: State<'_, AppState>,
    connection_id: String,
    key: String,
) -> Result<u64, String> {
    let drv = get_redis_driver(&state, &connection_id).await?;
    drv.delete_key(&key).await.map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn redis_exec_command(
    state: State<'_, AppState>,
    connection_id: String,
    command: String,
) -> Result<RedisCommandResult, String> {
    let drv = get_redis_driver(&state, &connection_id).await?;
    drv.exec_command(&command)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn export_data(
    state: State<'_, AppState>,
    req: ExportRequest,
) -> Result<ExportResult, String> {
    let driver_kind = {
        let sessions = state.sessions.read().await;
        sessions
            .get(&req.connection_id)
            .map(|s| s.config.driver)
            .ok_or_else(|| "当前连接尚未建立会话".to_string())?
    };
    let drv = get_sql_driver(&state, &req.connection_id).await?;
    run_export(driver_kind, drv.as_ref(), &req)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn import_data(
    state: State<'_, AppState>,
    req: ImportRequest,
) -> Result<ImportResult, String> {
    let drv = get_sql_driver(&state, &req.connection_id).await?;
    run_import(drv.as_ref(), &req)
        .await
        .map_err(|e| format!("{e:#}"))
}
