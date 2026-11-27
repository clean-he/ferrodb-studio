pub mod mssql;
pub mod mysql;
pub mod postgres;
pub mod redis_driver;
pub mod sqlite;

use crate::ddl::quote_ident;
use crate::models::{
    ConnectionConfig, DbDriver, ObjectTree, PageQueryRequest, QueryResult, RowMutation, TableObject,
    TableSchema,
};
use anyhow::Result;
use async_trait::async_trait;
use serde_json::Value;

#[async_trait]
pub trait SqlDatabaseDriver: Send + Sync {
    async fn test_ping(&self) -> Result<String>;
    async fn list_object_tree(&self, connection_id: &str) -> Result<ObjectTree>;
    async fn list_database_tables(&self, database: &str) -> Result<Vec<TableObject>>;
    async fn get_table_schema(&self, database: Option<&str>, table_name: &str) -> Result<TableSchema>;
    async fn fetch_table_page(&self, req: &PageQueryRequest) -> Result<QueryResult>;
    async fn apply_mutations(
        &self,
        database: Option<&str>,
        table_name: &str,
        mutations: &[RowMutation],
    ) -> Result<u64>;
    async fn execute_sql(&self, database: Option<&str>, sql: &str) -> Result<QueryResult>;
    async fn apply_ddl(&self, database: Option<&str>, ddl_sql: &str) -> Result<u64>;
    async fn close(&self);
}

pub fn split_sql_statements(script: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let chars: Vec<char> = script.chars().collect();
    let len = chars.len();
    let mut i = 0;

    let mut in_single = false;
    let mut in_double = false;
    let mut in_backtick = false;
    let mut in_line_comment = false;
    let mut in_block_comment = false;

    while i < len {
        let ch = chars[i];
        let next = if i + 1 < len { Some(chars[i + 1]) } else { None };

        if in_line_comment {
            cur.push(ch);
            if ch == '\n' {
                in_line_comment = false;
            }
            i += 1;
            continue;
        }
        if in_block_comment {
            cur.push(ch);
            if ch == '*' && next == Some('/') {
                cur.push('/');
                in_block_comment = false;
                i += 2;
                continue;
            }
            i += 1;
            continue;
        }

        if !in_single && !in_double && !in_backtick {
            if ch == '-' && next == Some('-') {
                in_line_comment = true;
                cur.push(ch);
                cur.push('-');
                i += 2;
                continue;
            }
            if ch == '/' && next == Some('*') {
                in_block_comment = true;
                cur.push(ch);
                cur.push('*');
                i += 2;
                continue;
            }
        }

        if ch == '\'' && !in_double && !in_backtick {
            if in_single && next == Some('\'') {
                cur.push('\'');
                cur.push('\'');
                i += 2;
                continue;
            }
            in_single = !in_single;
            cur.push(ch);
            i += 1;
            continue;
        }

        if ch == '"' && !in_single && !in_backtick {
            in_double = !in_double;
            cur.push(ch);
            i += 1;
            continue;
        }

        if ch == '`' && !in_single && !in_double {
            in_backtick = !in_backtick;
            cur.push(ch);
            i += 1;
            continue;
        }

        if ch == ';' && !in_single && !in_double && !in_backtick {
            let trimmed = cur.trim();
            if !trimmed.is_empty() {
                out.push(trimmed.to_string());
            }
            cur.clear();
            i += 1;
            continue;
        }

        cur.push(ch);
        i += 1;
    }

    let tail = cur.trim();
    if !tail.is_empty() {
        out.push(tail.to_string());
    }
    out
}

pub fn format_sql_literal(driver: DbDriver, val: &Value) -> String {
    match val {
        Value::Null => "NULL".to_string(),
        Value::Bool(b) => match driver {
            DbDriver::Postgres => if *b { "TRUE".into() } else { "FALSE".into() },
            _ => if *b { "1".into() } else { "0".into() },
        },
        Value::Number(n) => n.to_string(),
        Value::String(s) => {
            let escaped = s.replace('\'', "''");
            if driver == DbDriver::Mssql {
                format!("N'{escaped}'")
            } else {
                format!("'{escaped}'")
            }
        }
        Value::Array(_) | Value::Object(_) => {
            let json_str = val.to_string().replace('\'', "''");
            format!("'{json_str}'")
        }
    }
}

pub fn build_mutation_sql(
    driver: DbDriver,
    qualified_table: &str,
    mutation: &RowMutation,
) -> Result<String> {
    match mutation {
        RowMutation::Update {
            primary_keys,
            changes,
        } => {
            if primary_keys.is_empty() {
                anyhow::bail!("UPDATE 操作需要至少一个主键条件");
            }
            if changes.is_empty() {
                anyhow::bail!("UPDATE 操作没有任何字段变更");
            }
            let sets: Vec<String> = changes
                .iter()
                .map(|(k, v)| format!("{} = {}", quote_ident(driver, k), format_sql_literal(driver, v)))
                .collect();
            let wheres: Vec<String> = primary_keys
                .iter()
                .map(|(k, v)| {
                    if v.is_null() {
                        format!("{} IS NULL", quote_ident(driver, k))
                    } else {
                        format!("{} = {}", quote_ident(driver, k), format_sql_literal(driver, v))
                    }
                })
                .collect();
            Ok(format!(
                "UPDATE {qualified_table} SET {} WHERE {}",
                sets.join(", "),
                wheres.join(" AND ")
            ))
        }
        RowMutation::Insert { values } => {
            if values.is_empty() {
                anyhow::bail!("INSERT 操作需要至少一个字段");
            }
            let cols: Vec<String> = values.keys().map(|k| quote_ident(driver, k)).collect();
            let vals: Vec<String> = values
                .values()
                .map(|v| format_sql_literal(driver, v))
                .collect();
            Ok(format!(
                "INSERT INTO {qualified_table} ({}) VALUES ({})",
                cols.join(", "),
                vals.join(", ")
            ))
        }
        RowMutation::Delete { primary_keys } => {
            if primary_keys.is_empty() {
                anyhow::bail!("DELETE 操作需要至少一个主键条件");
            }
            let wheres: Vec<String> = primary_keys
                .iter()
                .map(|(k, v)| {
                    if v.is_null() {
                        format!("{} IS NULL", quote_ident(driver, k))
                    } else {
                        format!("{} = {}", quote_ident(driver, k), format_sql_literal(driver, v))
                    }
                })
                .collect();
            Ok(format!(
                "DELETE FROM {qualified_table} WHERE {}",
                wheres.join(" AND ")
            ))
        }
    }
}

pub fn effective_host_port(cfg: &ConnectionConfig, tunnel_port: Option<u16>) -> (String, u16) {
    if let Some(lp) = tunnel_port {
        return ("127.0.0.1".to_string(), lp);
    }
    let default_port = match cfg.driver {
        DbDriver::Mysql => 3306,
        DbDriver::Postgres => 5432,
        DbDriver::Redis => 6379,
        DbDriver::Mssql => 1433,
        DbDriver::Sqlite => 0,
    };
    (
        cfg.host.clone().unwrap_or_else(|| "127.0.0.1".to_string()),
        cfg.port.unwrap_or(default_port),
    )
}
