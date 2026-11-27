use crate::drivers::effective_host_port;
use crate::models::{
    ConnectionConfig, RedisCommandResult, RedisKeyDetail, RedisKeyItem,
};
use anyhow::{Context, Result};
use redis::aio::MultiplexedConnection;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::time::Instant;
use tokio::sync::Mutex;

pub struct RedisDriver {
    conn: Mutex<MultiplexedConnection>,
}

impl RedisDriver {
    pub async fn connect(cfg: &ConnectionConfig, tunnel_port: Option<u16>) -> Result<Self> {
        let (host, port) = effective_host_port(cfg, tunnel_port);
        let db_idx = cfg
            .database
            .as_deref()
            .and_then(|s| s.trim().parse::<i64>().ok())
            .unwrap_or(0);

        let scheme = if cfg.use_tls { "rediss" } else { "redis" };
        let url = match (
            cfg.username.as_deref().filter(|s| !s.is_empty()),
            cfg.password.as_deref().filter(|s| !s.is_empty()),
        ) {
            (Some(u), Some(p)) => format!("{scheme}://{u}:{p}@{host}:{port}/{db_idx}"),
            (None, Some(p)) => format!("{scheme}://:{p}@{host}:{port}/{db_idx}"),
            _ => format!("{scheme}://{host}:{port}/{db_idx}"),
        };

        let client = redis::Client::open(url).context("无效的 Redis 连接参数")?;
        let conn = client
            .get_multiplexed_async_connection()
            .await
            .with_context(|| format!("连接 Redis {host}:{port} 失败"))?;

        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    pub async fn test_ping(&self) -> Result<String> {
        let mut c = self.conn.lock().await;
        let pong: String = redis::cmd("PING").query_async(&mut *c).await?;
        let info: String = redis::cmd("INFO")
            .arg("server")
            .query_async(&mut *c)
            .await
            .unwrap_or_default();
        let ver = info
            .lines()
            .find(|l| l.starts_with("redis_version:"))
            .and_then(|l| l.split_once(':'))
            .map(|(_, v)| v.trim().to_string())
            .unwrap_or_else(|| pong);
        Ok(format!("Redis {ver}"))
    }

    pub async fn scan_keys(&self, pattern: &str, count: usize) -> Result<Vec<RedisKeyItem>> {
        let mut c = self.conn.lock().await;
        let pat = if pattern.trim().is_empty() { "*" } else { pattern.trim() };
        let (_, keys): (u64, Vec<String>) = redis::cmd("SCAN")
            .arg(0)
            .arg("MATCH")
            .arg(pat)
            .arg("COUNT")
            .arg(count.max(50))
            .query_async(&mut *c)
            .await?;

        let mut items = Vec::with_capacity(keys.len());
        for k in keys {
            let key_type: String = redis::cmd("TYPE")
                .arg(&k)
                .query_async(&mut *c)
                .await
                .unwrap_or_else(|_| "unknown".to_string());
            let ttl: i64 = redis::cmd("TTL")
                .arg(&k)
                .query_async(&mut *c)
                .await
                .unwrap_or(-1);
            items.push(RedisKeyItem {
                key: k,
                key_type: key_type.to_uppercase(),
                ttl,
            });
        }
        items.sort_by(|a, b| a.key.cmp(&b.key));
        Ok(items)
    }

    pub async fn get_key_detail(&self, key: &str) -> Result<RedisKeyDetail> {
        let mut c = self.conn.lock().await;
        let key_type: String = redis::cmd("TYPE").arg(key).query_async(&mut *c).await?;
        let ttl: i64 = redis::cmd("TTL").arg(key).query_async(&mut *c).await?;
        let upper = key_type.to_uppercase();

        let value = match upper.as_str() {
            "STRING" => {
                let s: String = redis::cmd("GET").arg(key).query_async(&mut *c).await?;
                Value::String(s)
            }
            "HASH" => {
                let map: HashMap<String, String> =
                    redis::cmd("HGETALL").arg(key).query_async(&mut *c).await?;
                json!(map)
            }
            "LIST" => {
                let list: Vec<String> = redis::cmd("LRANGE")
                    .arg(key)
                    .arg(0)
                    .arg(200)
                    .query_async(&mut *c)
                    .await?;
                json!(list)
            }
            "SET" => {
                let set: Vec<String> = redis::cmd("SMEMBERS").arg(key).query_async(&mut *c).await?;
                json!(set)
            }
            "ZSET" => {
                let pairs: Vec<(String, f64)> = redis::cmd("ZRANGE")
                    .arg(key)
                    .arg(0)
                    .arg(200)
                    .arg("WITHSCORES")
                    .query_async(&mut *c)
                    .await?;
                let formatted: Vec<Value> = pairs
                    .into_iter()
                    .map(|(member, score)| json!({ "member": member, "score": score }))
                    .collect();
                json!(formatted)
            }
            _ => Value::String(format!("<Unsupported type: {upper}>")),
        };

        Ok(RedisKeyDetail {
            key: key.to_string(),
            key_type: upper,
            ttl,
            value,
        })
    }

    pub async fn set_string_key(&self, key: &str, value: &str, ttl: Option<i64>) -> Result<()> {
        let mut c = self.conn.lock().await;
        if let Some(secs) = ttl.filter(|&t| t > 0) {
            let _: () = redis::cmd("SETEX")
                .arg(key)
                .arg(secs)
                .arg(value)
                .query_async(&mut *c)
                .await?;
        } else {
            let _: () = redis::cmd("SET")
                .arg(key)
                .arg(value)
                .query_async(&mut *c)
                .await?;
        }
        Ok(())
    }

    pub async fn delete_key(&self, key: &str) -> Result<u64> {
        let mut c = self.conn.lock().await;
        let deleted: u64 = redis::cmd("DEL").arg(key).query_async(&mut *c).await?;
        Ok(deleted)
    }

    pub async fn exec_command(&self, raw_cmd: &str) -> Result<RedisCommandResult> {
        let start = Instant::now();
        let tokens = split_redis_args(raw_cmd);
        if tokens.is_empty() {
            anyhow::bail!("Redis 命令为空");
        }

        let mut cmd = redis::cmd(&tokens[0]);
        for arg in &tokens[1..] {
            cmd.arg(arg);
        }

        let mut c = self.conn.lock().await;
        let val: redis::Value = cmd.query_async(&mut *c).await?;
        let elapsed = start.elapsed().as_millis() as u64;
        Ok(RedisCommandResult {
            output: format_redis_value(&val, 0),
            execution_ms: elapsed,
        })
    }
}

fn split_redis_args(input: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;

    for ch in input.chars() {
        if let Some(q) = quote {
            if ch == q {
                quote = None;
            } else {
                cur.push(ch);
            }
        } else if ch == '"' || ch == '\'' {
            quote = Some(ch);
        } else if ch.is_whitespace() {
            if !cur.is_empty() {
                args.push(std::mem::take(&mut cur));
            }
        } else {
            cur.push(ch);
        }
    }
    if !cur.is_empty() {
        args.push(cur);
    }
    args
}

fn format_redis_value(val: &redis::Value, indent: usize) -> String {
    let pad = "  ".repeat(indent);
    match val {
        redis::Value::Nil => "(nil)".to_string(),
        redis::Value::Int(n) => format!("(integer) {n}"),
        redis::Value::BulkString(bytes) => String::from_utf8(bytes.clone())
            .unwrap_or_else(|_| format!("<bytes len={}>", bytes.len())),
        redis::Value::SimpleString(s) => s.clone(),
        redis::Value::Okay => "OK".to_string(),
        redis::Value::Array(items) => {
            if items.is_empty() {
                "(empty array)".to_string()
            } else {
                items
                    .iter()
                    .enumerate()
                    .map(|(i, v)| format!("{pad}{}) {}", i + 1, format_redis_value(v, indent + 1)))
                    .collect::<Vec<_>>()
                    .join("\n")
            }
        }
        redis::Value::Map(pairs) => pairs
            .iter()
            .map(|(k, v)| {
                format!(
                    "{pad}{} => {}",
                    format_redis_value(k, 0),
                    format_redis_value(v, 0)
                )
            })
            .collect::<Vec<_>>()
            .join("\n"),
        redis::Value::Double(f) => f.to_string(),
        redis::Value::Boolean(b) => b.to_string(),
        other => format!("{other:?}"),
    }
}
