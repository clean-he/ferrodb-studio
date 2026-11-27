use crate::ddl::{generate_create_table_sql, quote_ident};
use crate::drivers::{build_mutation_sql, split_sql_statements, SqlDatabaseDriver};
use crate::models::{
    ColumnDef, ConnectionConfig, DatabaseNode, DbDriver, IndexDef, ObjectTree, PageQueryRequest,
    QueryColumnMeta, QueryResult, RowMutation, TableObject, TableSchema,
};
use anyhow::{Context, Result};
use async_trait::async_trait;
use serde_json::{json, Value};
use sqlx::sqlite::{SqliteConnectOptions, SqlitePool, SqlitePoolOptions, SqliteRow};
use sqlx::{Column, Row, TypeInfo, ValueRef};
use std::collections::HashSet;
use std::str::FromStr;
use std::time::Instant;

pub struct SqliteDriver {
    pool: SqlitePool,
}

impl SqliteDriver {
    pub async fn connect(cfg: &ConnectionConfig) -> Result<Self> {
        let path = cfg
            .file_path
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .context("SQLite 连接需要指定数据库文件路径")?;
        let url = format!("sqlite://{path}?mode=rwc");
        let opts = SqliteConnectOptions::from_str(&url)?.create_if_missing(true);
        let pool = SqlitePoolOptions::new()
            .max_connections(4)
            .connect_with(opts)
            .await
            .with_context(|| format!("打开 SQLite 数据库失败: {path}"))?;
        Ok(Self { pool })
    }
}

fn decode_sqlite_cell(row: &SqliteRow, idx: usize) -> Value {
    let raw = match row.try_get_raw(idx) {
        Ok(r) => r,
        Err(_) => return Value::Null,
    };
    if raw.is_null() {
        return Value::Null;
    }
    let type_name = raw.type_info().name().to_uppercase();
    if type_name.contains("INT") {
        if let Ok(v) = row.try_get::<i64, _>(idx) {
            return json!(v);
        }
    }
    if type_name.contains("REAL") || type_name.contains("FLOAT") || type_name.contains("DOUBLE") {
        if let Ok(v) = row.try_get::<f64, _>(idx) {
            return json!(v);
        }
    }
    if type_name.contains("BOOL") {
        if let Ok(v) = row.try_get::<bool, _>(idx) {
            return json!(v);
        }
    }
    if let Ok(v) = row.try_get::<String, _>(idx) {
        return Value::String(v);
    }
    if let Ok(v) = row.try_get::<i64, _>(idx) {
        return json!(v);
    }
    if let Ok(v) = row.try_get::<f64, _>(idx) {
        return json!(v);
    }
    if let Ok(bytes) = row.try_get::<Vec<u8>, _>(idx) {
        return Value::String(format!("<BLOB {} bytes>", bytes.len()));
    }
    Value::Null
}

fn rows_to_query_result(
    rows: Vec<SqliteRow>,
    pk_cols: &HashSet<String>,
    elapsed_ms: u64,
    total_count: Option<u64>,
) -> QueryResult {
    let mut columns = Vec::new();
    if let Some(first) = rows.first() {
        for col in first.columns() {
            let name = col.name().to_string();
            columns.push(QueryColumnMeta {
                is_primary_key: pk_cols.contains(&name),
                name,
                data_type: col.type_info().name().to_string(),
            });
        }
    }
    let mut out_rows = Vec::with_capacity(rows.len());
    for row in &rows {
        let mut r = Vec::with_capacity(row.len());
        for idx in 0..row.len() {
            r.push(decode_sqlite_cell(row, idx));
        }
        out_rows.push(r);
    }
    let count = out_rows.len();
    QueryResult {
        columns,
        rows: out_rows,
        total_count,
        affected_rows: count as u64,
        execution_ms: elapsed_ms,
        message: format!("查询成功 · 返回 {count} 行"),
    }
}

impl SqliteDriver {
    async fn query_tables(&self) -> Result<Vec<TableObject>> {
        let raw_tables: Vec<(String, String)> = sqlx::query_as(
            "SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name",
        )
        .fetch_all(&self.pool)
        .await?;

        let mut tables = Vec::with_capacity(raw_tables.len());
        for (name, kind) in raw_tables {
            let qname = quote_ident(DbDriver::Sqlite, &name);
            let cnt: Option<i64> = sqlx::query_scalar(&format!("SELECT COUNT(*) FROM {qname}"))
                .fetch_one(&self.pool)
                .await
                .ok();
            tables.push(TableObject {
                name,
                kind,
                row_estimate: cnt,
            });
        }
        Ok(tables)
    }
}

#[async_trait]
impl SqlDatabaseDriver for SqliteDriver {
    async fn test_ping(&self) -> Result<String> {
        let ver: String = sqlx::query_scalar("SELECT sqlite_version()")
            .fetch_one(&self.pool)
            .await?;
        Ok(format!("SQLite {ver}"))
    }

    async fn list_object_tree(&self, connection_id: &str) -> Result<ObjectTree> {
        let tables = self.query_tables().await?;
        Ok(ObjectTree {
            connection_id: connection_id.to_string(),
            driver: DbDriver::Sqlite,
            databases: vec![DatabaseNode {
                name: "main".to_string(),
                tables,
                tables_loaded: true,
            }],
        })
    }

    async fn list_database_tables(&self, _database: &str) -> Result<Vec<TableObject>> {
        self.query_tables().await
    }

    async fn get_table_schema(&self, _database: Option<&str>, table_name: &str) -> Result<TableSchema> {
        let pragma_sql = format!("PRAGMA table_info({})", quote_ident(DbDriver::Sqlite, table_name));
        let col_rows = sqlx::query(&pragma_sql).fetch_all(&self.pool).await?;

        let mut columns = Vec::with_capacity(col_rows.len());
        for r in &col_rows {
            let name: String = r.try_get("name")?;
            let data_type: String = r.try_get("type")?;
            let notnull: i64 = r.try_get("notnull")?;
            let pk: i64 = r.try_get("pk")?;
            let dflt: Option<String> = r.try_get("dflt_value")?;
            columns.push(ColumnDef {
                name,
                data_type: if data_type.is_empty() { "TEXT".to_string() } else { data_type },
                length: None,
                nullable: notnull == 0 && pk == 0,
                is_primary_key: pk > 0,
                default_value: dflt,
                comment: None,
            });
        }

        let idx_list_sql = format!("PRAGMA index_list({})", quote_ident(DbDriver::Sqlite, table_name));
        let idx_rows = sqlx::query(&idx_list_sql).fetch_all(&self.pool).await?;
        let mut indexes = Vec::new();
        for ir in &idx_rows {
            let idx_name: String = ir.try_get("name")?;
            let unique: i64 = ir.try_get("unique")?;
            let info_sql = format!("PRAGMA index_info({})", quote_ident(DbDriver::Sqlite, &idx_name));
            let info_rows = sqlx::query(&info_sql).fetch_all(&self.pool).await?;
            let cols: Vec<String> = info_rows
                .iter()
                .filter_map(|x| x.try_get::<Option<String>, _>("name").ok().flatten())
                .collect();
            indexes.push(IndexDef {
                name: idx_name,
                columns: cols,
                is_unique: unique > 0,
                method: "BTREE".to_string(),
            });
        }

        let stored_ddl: Option<String> = sqlx::query_scalar(
            "SELECT sql FROM sqlite_master WHERE name = ? AND type IN ('table', 'view')",
        )
        .bind(table_name)
        .fetch_optional(&self.pool)
        .await?
        .flatten();

        let ddl = stored_ddl.unwrap_or_else(|| {
            generate_create_table_sql(DbDriver::Sqlite, table_name, &columns, &indexes)
        });

        Ok(TableSchema {
            database: "main".to_string(),
            table_name: table_name.to_string(),
            columns,
            indexes,
            ddl,
        })
    }

    async fn fetch_table_page(&self, req: &PageQueryRequest) -> Result<QueryResult> {
        let start = Instant::now();
        let schema = self
            .get_table_schema(req.database.as_deref(), &req.table_name)
            .await?;
        let pk_set: HashSet<String> = schema
            .columns
            .iter()
            .filter(|c| c.is_primary_key)
            .map(|c| c.name.clone())
            .collect();

        let qtable = quote_ident(DbDriver::Sqlite, &req.table_name);
        let where_sql = req
            .where_clause
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|w| format!(" WHERE {w}"))
            .unwrap_or_default();

        let count_sql = format!("SELECT COUNT(*) FROM {qtable}{where_sql}");
        let total: i64 = sqlx::query_scalar(&count_sql).fetch_one(&self.pool).await?;

        let order_sql = if let Some(sc) = req.sort_column.as_deref().filter(|s| !s.is_empty()) {
            let dir = if req.sort_dir.as_deref().map(|d| d.eq_ignore_ascii_case("desc")).unwrap_or(false) {
                "DESC"
            } else {
                "ASC"
            };
            format!(" ORDER BY {} {dir}", quote_ident(DbDriver::Sqlite, sc))
        } else {
            String::new()
        };

        let page = req.page.max(1);
        let page_size = req.page_size.clamp(1, 1000);
        let offset = (page - 1) * page_size;
        let query_sql = format!("SELECT * FROM {qtable}{where_sql}{order_sql} LIMIT {page_size} OFFSET {offset}");
        let rows = sqlx::query(&query_sql).fetch_all(&self.pool).await?;
        let elapsed = start.elapsed().as_millis() as u64;

        let mut res = rows_to_query_result(rows, &pk_set, elapsed, Some(total.max(0) as u64));
        if res.columns.is_empty() {
            res.columns = schema
                .columns
                .into_iter()
                .map(|c| QueryColumnMeta {
                    name: c.name,
                    data_type: c.data_type,
                    is_primary_key: c.is_primary_key,
                })
                .collect();
        }
        Ok(res)
    }

    async fn apply_mutations(
        &self,
        _database: Option<&str>,
        table_name: &str,
        mutations: &[RowMutation],
    ) -> Result<u64> {
        let qtable = quote_ident(DbDriver::Sqlite, table_name);
        let mut tx = self.pool.begin().await?;
        let mut affected = 0u64;
        for m in mutations {
            let sql = build_mutation_sql(DbDriver::Sqlite, &qtable, m)?;
            let done = sqlx::query(&sql).execute(&mut *tx).await?;
            affected += done.rows_affected();
        }
        tx.commit().await?;
        Ok(affected)
    }

    async fn execute_sql(&self, _database: Option<&str>, sql: &str) -> Result<QueryResult> {
        let start = Instant::now();
        let stmts = split_sql_statements(sql);
        if stmts.is_empty() {
            anyhow::bail!("SQL 语句为空");
        }

        let mut last_rows: Option<Vec<SqliteRow>> = None;
        let mut total_affected = 0u64;

        for (i, stmt) in stmts.iter().enumerate() {
            let is_last = i + 1 == stmts.len();
            let upper = stmt.trim_start().to_uppercase();
            let returns_rows = upper.starts_with("SELECT")
                || upper.starts_with("WITH")
                || upper.starts_with("PRAGMA")
                || upper.starts_with("EXPLAIN");

            if is_last && returns_rows {
                let rows = sqlx::query(stmt).fetch_all(&self.pool).await?;
                last_rows = Some(rows);
            } else {
                let done = sqlx::query(stmt).execute(&self.pool).await?;
                total_affected += done.rows_affected();
            }
        }

        let elapsed = start.elapsed().as_millis() as u64;
        if let Some(rows) = last_rows {
            Ok(rows_to_query_result(rows, &HashSet::new(), elapsed, None))
        } else {
            Ok(QueryResult {
                columns: Vec::new(),
                rows: Vec::new(),
                total_count: None,
                affected_rows: total_affected,
                execution_ms: elapsed,
                message: format!("执行成功 · 影响 {total_affected} 行 · 耗时 {elapsed}ms"),
            })
        }
    }

    async fn apply_ddl(&self, _database: Option<&str>, ddl_sql: &str) -> Result<u64> {
        let stmts = split_sql_statements(ddl_sql);
        let mut affected = 0u64;
        for stmt in stmts {
            let done = sqlx::query(&stmt).execute(&self.pool).await?;
            affected += done.rows_affected();
        }
        Ok(affected)
    }

    async fn close(&self) {
        self.pool.close().await;
    }
}
