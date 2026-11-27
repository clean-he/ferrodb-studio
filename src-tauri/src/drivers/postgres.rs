use crate::ddl::{generate_create_table_sql, quote_ident};
use crate::drivers::{build_mutation_sql, effective_host_port, split_sql_statements, SqlDatabaseDriver};
use crate::models::{
    ColumnDef, ConnectionConfig, DatabaseNode, DbDriver, IndexDef, ObjectTree, PageQueryRequest,
    QueryColumnMeta, QueryResult, RowMutation, TableObject, TableSchema,
};
use anyhow::{Context, Result};
use async_trait::async_trait;
use chrono::{DateTime, NaiveDate, NaiveDateTime, Utc};
use rust_decimal::Decimal;
use serde_json::{json, Value};
use sqlx::postgres::{PgConnectOptions, PgPool, PgPoolOptions, PgRow, PgSslMode};
use sqlx::{Column, Row, TypeInfo, ValueRef};
use std::collections::HashSet;
use std::time::Instant;
use uuid::Uuid;

pub struct PostgresDriver {
    pool: PgPool,
    database: String,
}

impl PostgresDriver {
    pub async fn connect(cfg: &ConnectionConfig, tunnel_port: Option<u16>) -> Result<Self> {
        let (host, port) = effective_host_port(cfg, tunnel_port);
        let db_name = cfg
            .database
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("postgres")
            .to_string();

        let opts = PgConnectOptions::new()
            .host(&host)
            .port(port)
            .username(cfg.username.as_deref().unwrap_or("postgres"))
            .password(cfg.password.as_deref().unwrap_or(""))
            .database(&db_name)
            .ssl_mode(if cfg.use_tls {
                PgSslMode::Require
            } else {
                PgSslMode::Prefer
            });

        let pool = PgPoolOptions::new()
            .max_connections(5)
            .acquire_timeout(std::time::Duration::from_secs(10))
            .connect_with(opts)
            .await
            .with_context(|| format!("连接 PostgreSQL {host}:{port}/{db_name} 失败"))?;

        Ok(Self {
            pool,
            database: db_name,
        })
    }

    fn split_schema_table<'a>(&self, table_name: &'a str) -> (&'a str, &'a str) {
        if let Some((schema, tbl)) = table_name.split_once('.') {
            (schema, tbl)
        } else {
            ("public", table_name)
        }
    }

    fn qualify_table(&self, table_name: &str) -> String {
        let (schema, tbl) = self.split_schema_table(table_name);
        format!(
            "{}.{}",
            quote_ident(DbDriver::Postgres, schema),
            quote_ident(DbDriver::Postgres, tbl)
        )
    }
}

fn decode_pg_cell(row: &PgRow, idx: usize) -> Value {
    let raw = match row.try_get_raw(idx) {
        Ok(r) => r,
        Err(_) => return Value::Null,
    };
    if raw.is_null() {
        return Value::Null;
    }
    let type_name = raw.type_info().name().to_uppercase();
    if type_name == "BOOL" {
        if let Ok(v) = row.try_get::<bool, _>(idx) {
            return json!(v);
        }
    }
    if type_name == "INT2" {
        if let Ok(v) = row.try_get::<i16, _>(idx) {
            return json!(v);
        }
    }
    if type_name == "INT4" {
        if let Ok(v) = row.try_get::<i32, _>(idx) {
            return json!(v);
        }
    }
    if type_name == "INT8" {
        if let Ok(v) = row.try_get::<i64, _>(idx) {
            return json!(v);
        }
    }
    if type_name == "FLOAT4" {
        if let Ok(v) = row.try_get::<f32, _>(idx) {
            return json!(v);
        }
    }
    if type_name == "FLOAT8" {
        if let Ok(v) = row.try_get::<f64, _>(idx) {
            return json!(v);
        }
    }
    if type_name == "NUMERIC" {
        if let Ok(v) = row.try_get::<Decimal, _>(idx) {
            return Value::String(v.to_string());
        }
    }
    if type_name == "UUID" {
        if let Ok(v) = row.try_get::<Uuid, _>(idx) {
            return Value::String(v.to_string());
        }
    }
    if type_name == "JSON" || type_name == "JSONB" {
        if let Ok(v) = row.try_get::<Value, _>(idx) {
            return v;
        }
    }
    if type_name == "TIMESTAMPTZ" {
        if let Ok(v) = row.try_get::<DateTime<Utc>, _>(idx) {
            return Value::String(v.to_rfc3339());
        }
    }
    if type_name == "TIMESTAMP" {
        if let Ok(v) = row.try_get::<NaiveDateTime, _>(idx) {
            return Value::String(v.format("%Y-%m-%d %H:%M:%S").to_string());
        }
    }
    if type_name == "DATE" {
        if let Ok(v) = row.try_get::<NaiveDate, _>(idx) {
            return Value::String(v.format("%Y-%m-%d").to_string());
        }
    }
    if let Ok(v) = row.try_get::<String, _>(idx) {
        return Value::String(v);
    }
    if let Ok(bytes) = row.try_get::<Vec<u8>, _>(idx) {
        return Value::String(format!("<BYTEA {} bytes>", bytes.len()));
    }
    Value::Null
}

fn pg_rows_to_result(
    rows: Vec<PgRow>,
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
            r.push(decode_pg_cell(row, idx));
        }
        out_rows.push(r);
    }
    let cnt = out_rows.len();
    QueryResult {
        columns,
        rows: out_rows,
        total_count,
        affected_rows: cnt as u64,
        execution_ms: elapsed_ms,
        message: format!("查询成功 · 返回 {cnt} 行"),
    }
}

impl PostgresDriver {
    async fn query_tables(&self) -> Result<Vec<TableObject>> {
        let rows: Vec<(String, String, String)> = sqlx::query_as(
            "SELECT table_schema, table_name, CASE WHEN table_type = 'VIEW' THEN 'view' ELSE 'table' END \
             FROM information_schema.tables \
             WHERE table_schema NOT IN ('pg_catalog', 'information_schema') \
             ORDER BY table_schema, table_type, table_name",
        )
        .fetch_all(&self.pool)
        .await?;

        Ok(rows
            .into_iter()
            .map(|(schema, name, kind)| {
                let display = if schema == "public" {
                    name
                } else {
                    format!("{schema}.{name}")
                };
                TableObject {
                    name: display,
                    kind,
                    row_estimate: None,
                }
            })
            .collect())
    }
}

#[async_trait]
impl SqlDatabaseDriver for PostgresDriver {
    async fn test_ping(&self) -> Result<String> {
        let ver: String = sqlx::query_scalar("SELECT version()")
            .fetch_one(&self.pool)
            .await?;
        let short = ver.split(',').next().unwrap_or(&ver).to_string();
        Ok(short)
    }

    async fn list_object_tree(&self, connection_id: &str) -> Result<ObjectTree> {
        let tables = self.query_tables().await?;
        Ok(ObjectTree {
            connection_id: connection_id.to_string(),
            driver: DbDriver::Postgres,
            databases: vec![DatabaseNode {
                name: self.database.clone(),
                tables,
                tables_loaded: true,
            }],
        })
    }

    async fn list_database_tables(&self, _database: &str) -> Result<Vec<TableObject>> {
        self.query_tables().await
    }

    async fn get_table_schema(&self, _database: Option<&str>, table_name: &str) -> Result<TableSchema> {
        let (schema, tbl) = self.split_schema_table(table_name);
        let pk_rows: Vec<String> = sqlx::query_scalar(
            "SELECT kcu.column_name \
             FROM information_schema.table_constraints tc \
             JOIN information_schema.key_column_usage kcu \
               ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema \
             WHERE tc.constraint_type = 'PRIMARY KEY' AND tc.table_schema = $1 AND tc.table_name = $2",
        )
        .bind(schema)
        .bind(tbl)
        .fetch_all(&self.pool)
        .await?;
        let pk_set: HashSet<String> = pk_rows.into_iter().collect();

        let col_rows: Vec<(String, String, Option<i32>, String, Option<String>)> = sqlx::query_as(
            "SELECT column_name, udt_name, character_maximum_length, is_nullable, column_default \
             FROM information_schema.columns \
             WHERE table_schema = $1 AND table_name = $2 \
             ORDER BY ordinal_position",
        )
        .bind(schema)
        .bind(tbl)
        .fetch_all(&self.pool)
        .await?;

        let columns: Vec<ColumnDef> = col_rows
            .into_iter()
            .map(|(name, udt_name, max_len, is_nullable, def)| {
                let is_pk = pk_set.contains(&name);
                ColumnDef {
                    name,
                    data_type: udt_name.to_uppercase(),
                    length: max_len.map(|n| n.to_string()),
                    nullable: is_nullable.eq_ignore_ascii_case("YES"),
                    is_primary_key: is_pk,
                    default_value: def,
                    comment: None,
                }
            })
            .collect();

        let idx_rows: Vec<(String, String)> = sqlx::query_as(
            "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = $2 ORDER BY indexname",
        )
        .bind(schema)
        .bind(tbl)
        .fetch_all(&self.pool)
        .await?;

        let indexes: Vec<IndexDef> = idx_rows
            .into_iter()
            .map(|(name, def)| {
                let is_unique = def.to_uppercase().contains("UNIQUE INDEX");
                let cols = def
                    .rsplit_once('(')
                    .and_then(|(_, r)| r.strip_suffix(')'))
                    .map(|c| c.split(',').map(|s| s.trim().trim_matches('"').to_string()).collect())
                    .unwrap_or_default();
                IndexDef {
                    name,
                    columns: cols,
                    is_unique,
                    method: "BTREE".to_string(),
                }
            })
            .collect();

        let ddl = generate_create_table_sql(DbDriver::Postgres, table_name, &columns, &indexes);
        Ok(TableSchema {
            database: self.database.clone(),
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

        let qtable = self.qualify_table(&req.table_name);
        let where_sql = req
            .where_clause
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|w| format!(" WHERE {w}"))
            .unwrap_or_default();

        let (schema_name, tbl_only) = self.split_schema_table(&req.table_name);
        let mut fast_total: Option<i64> = None;
        if where_sql.is_empty() {
            let est: Option<i64> = sqlx::query_scalar::<_, Option<i64>>(
                "SELECT CAST(c.reltuples AS BIGINT) \
                 FROM pg_class c \
                 JOIN pg_namespace n ON n.oid = c.relnamespace \
                 WHERE n.nspname = $1 AND c.relname = $2",
            )
            .bind(schema_name)
            .bind(tbl_only)
            .fetch_optional(&self.pool)
            .await
            .ok()
            .flatten()
            .flatten();
            if let Some(n) = est {
                if n >= 50_000 {
                    fast_total = Some(n);
                }
            }
        }
        let total: i64 = match fast_total {
            Some(n) => n,
            None => {
                let count_sql = format!("SELECT COUNT(*) FROM {qtable}{where_sql}");
                sqlx::query_scalar(&count_sql).fetch_one(&self.pool).await?
            }
        };

        let order_sql = if let Some(sc) = req.sort_column.as_deref().filter(|s| !s.is_empty()) {
            let dir = if req.sort_dir.as_deref().map(|d| d.eq_ignore_ascii_case("desc")).unwrap_or(false) {
                "DESC"
            } else {
                "ASC"
            };
            format!(" ORDER BY {} {dir}", quote_ident(DbDriver::Postgres, sc))
        } else {
            String::new()
        };

        let page = req.page.max(1);
        let page_size = req.page_size.clamp(1, 1000);
        let offset = (page - 1) * page_size;
        let query_sql = format!("SELECT * FROM {qtable}{where_sql}{order_sql} LIMIT {page_size} OFFSET {offset}");
        let rows = sqlx::query(&query_sql).fetch_all(&self.pool).await?;
        let elapsed = start.elapsed().as_millis() as u64;

        let mut res = pg_rows_to_result(rows, &pk_set, elapsed, Some(total.max(0) as u64));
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
        let qtable = self.qualify_table(table_name);
        let mut tx = self.pool.begin().await?;
        let mut affected = 0u64;
        for m in mutations {
            let sql = build_mutation_sql(DbDriver::Postgres, &qtable, m)?;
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

        let mut last_rows: Option<Vec<PgRow>> = None;
        let mut total_affected = 0u64;
        for (i, stmt) in stmts.iter().enumerate() {
            let is_last = i + 1 == stmts.len();
            let upper = stmt.trim_start().to_uppercase();
            let returns_rows = upper.starts_with("SELECT")
                || upper.starts_with("WITH")
                || upper.starts_with("EXPLAIN")
                || upper.starts_with("SHOW");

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
            Ok(pg_rows_to_result(rows, &HashSet::new(), elapsed, None))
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
        let non_tx = stmts.iter().any(|stmt| {
            let mut words = stmt.split_whitespace();
            matches!(
                (words.next(), words.next()),
                (Some(a), Some(b))
                    if (a.eq_ignore_ascii_case("CREATE") || a.eq_ignore_ascii_case("DROP"))
                        && b.eq_ignore_ascii_case("DATABASE")
            )
        });

        let mut affected = 0u64;
        if non_tx {
            for stmt in stmts {
                let done = sqlx::query(&stmt).execute(&self.pool).await?;
                affected += done.rows_affected();
            }
            return Ok(affected);
        }

        let mut tx = self.pool.begin().await?;
        for stmt in stmts {
            let done = sqlx::query(&stmt).execute(&mut *tx).await?;
            affected += done.rows_affected();
        }
        tx.commit().await?;
        Ok(affected)
    }

    async fn close(&self) {
        self.pool.close().await;
    }
}
