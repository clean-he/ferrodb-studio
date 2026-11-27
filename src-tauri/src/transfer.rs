use crate::ddl::{generate_create_table_sql, quote_ident};
use crate::drivers::{format_sql_literal, SqlDatabaseDriver};
use crate::models::{
    DbDriver, ExportRequest, ExportResult, ImportRequest, ImportResult, QueryResult, RowMutation,
    TransferFormat,
};
use anyhow::{Context, Result};
use serde_json::{Map, Value};
use std::fs;
use std::path::Path;
use std::time::Instant;

pub async fn run_export(
    driver_kind: DbDriver,
    driver: &dyn SqlDatabaseDriver,
    req: &ExportRequest,
) -> Result<ExportResult> {
    let query_res: QueryResult = if let Some(sql) = req.custom_sql.as_deref().filter(|s| !s.trim().is_empty()) {
        driver.execute_sql(req.database.as_deref(), sql).await?
    } else if let Some(tbl) = req.table_name.as_deref().filter(|s| !s.trim().is_empty()) {
        let qtable = match driver_kind {
            DbDriver::Mysql => {
                if let Some(db) = req.database.as_deref().filter(|s| !s.trim().is_empty()) {
                    format!("{}.{}", quote_ident(driver_kind, db), quote_ident(driver_kind, tbl))
                } else {
                    quote_ident(driver_kind, tbl)
                }
            }
            _ => quote_ident(driver_kind, tbl),
        };
        driver
            .execute_sql(req.database.as_deref(), &format!("SELECT * FROM {qtable}"))
            .await?
    } else {
        anyhow::bail!("导出需要指定表名或自定义查询语句");
    };

    if let Some(parent) = Path::new(&req.output_path).parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }

    let col_names: Vec<String> = query_res.columns.iter().map(|c| c.name.clone()).collect();
    let row_count = query_res.rows.len();

    match req.format {
        TransferFormat::Csv => {
            let mut wtr = csv::Writer::from_path(&req.output_path)
                .with_context(|| format!("创建 CSV 文件失败: {}", req.output_path))?;
            wtr.write_record(&col_names)?;
            for row in &query_res.rows {
                let record: Vec<String> = row.iter().map(value_to_plain_string).collect();
                wtr.write_record(&record)?;
            }
            wtr.flush()?;
        }
        TransferFormat::Json => {
            let mut objs = Vec::with_capacity(row_count);
            for row in &query_res.rows {
                let mut map = Map::new();
                for (i, col) in col_names.iter().enumerate() {
                    map.insert(col.clone(), row.get(i).cloned().unwrap_or(Value::Null));
                }
                objs.push(Value::Object(map));
            }
            let json = serde_json::to_string_pretty(&objs)?;
            fs::write(&req.output_path, json)?;
        }
        TransferFormat::Sql => {
            let tbl = req.table_name.as_deref().unwrap_or("exported_table");
            let mut out = String::new();
            if let Some(t) = req.table_name.as_deref().filter(|s| !s.trim().is_empty()) {
                if let Ok(schema) = driver.get_table_schema(req.database.as_deref(), t).await {
                    out.push_str(&generate_create_table_sql(
                        driver_kind,
                        t,
                        &schema.columns,
                        &schema.indexes,
                    ));
                    out.push_str("\n\n");
                }
            }
            let qtable = quote_ident(driver_kind, tbl);
            let qcols: Vec<String> = col_names.iter().map(|c| quote_ident(driver_kind, c)).collect();
            let cols_joined = qcols.join(", ");
            for row in &query_res.rows {
                let vals: Vec<String> = row
                    .iter()
                    .map(|v| format_sql_literal(driver_kind, v))
                    .collect();
                out.push_str(&format!(
                    "INSERT INTO {qtable} ({cols_joined}) VALUES ({});\n",
                    vals.join(", ")
                ));
            }
            fs::write(&req.output_path, out)?;
        }
    }

    Ok(ExportResult {
        rows_exported: row_count,
        output_path: req.output_path.clone(),
    })
}

pub async fn run_import(
    driver: &dyn SqlDatabaseDriver,
    req: &ImportRequest,
) -> Result<ImportResult> {
    let start = Instant::now();
    let content = fs::read_to_string(&req.input_path)
        .with_context(|| format!("读取导入文件失败: {}", req.input_path))?;

    match req.format {
        TransferFormat::Sql => {
            let affected = driver.apply_ddl(req.database.as_deref(), &content).await?;
            let elapsed = start.elapsed().as_millis() as u64;
            Ok(ImportResult {
                rows_imported: affected as usize,
                execution_ms: elapsed,
                message: format!("SQL 脚本导入完成 · 影响 {affected} 行"),
            })
        }
        TransferFormat::Csv => {
            let tbl = req
                .table_name
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .context("导入 CSV 需要指定目标数据表")?;
            let mut rdr = csv::Reader::from_reader(content.as_bytes());
            let headers: Vec<String> = rdr.headers()?.iter().map(|s| s.to_string()).collect();
            let mut mutations = Vec::new();
            for rec in rdr.records() {
                let record = rec?;
                let mut map = Map::new();
                for (i, h) in headers.iter().enumerate() {
                    let raw = record.get(i).unwrap_or("");
                    let val = if raw.eq_ignore_ascii_case("NULL") || raw.is_empty() {
                        Value::Null
                    } else if let Ok(n) = raw.parse::<i64>() {
                        Value::Number(n.into())
                    } else if let Ok(f) = raw.parse::<f64>() {
                        serde_json::Number::from_f64(f)
                            .map(Value::Number)
                            .unwrap_or_else(|| Value::String(raw.to_string()))
                    } else {
                        Value::String(raw.to_string())
                    };
                    map.insert(h.clone(), val);
                }
                mutations.push(RowMutation::Insert { values: map });
            }
            let total = mutations.len();
            if total > 0 {
                driver
                    .apply_mutations(req.database.as_deref(), tbl, &mutations)
                    .await?;
            }
            let elapsed = start.elapsed().as_millis() as u64;
            Ok(ImportResult {
                rows_imported: total,
                execution_ms: elapsed,
                message: format!("CSV 导入完成 · 共写入 {total} 行"),
            })
        }
        TransferFormat::Json => {
            let tbl = req
                .table_name
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .context("导入 JSON 需要指定目标数据表")?;
            let arr: Vec<Map<String, Value>> = serde_json::from_str(&content)
                .context("JSON 导入文件必须是对象数组 [{...}, ...]")?;
            let mutations: Vec<RowMutation> = arr
                .into_iter()
                .map(|values| RowMutation::Insert { values })
                .collect();
            let total = mutations.len();
            if total > 0 {
                driver
                    .apply_mutations(req.database.as_deref(), tbl, &mutations)
                    .await?;
            }
            let elapsed = start.elapsed().as_millis() as u64;
            Ok(ImportResult {
                rows_imported: total,
                execution_ms: elapsed,
                message: format!("JSON 导入完成 · 共写入 {total} 行"),
            })
        }
    }
}

fn value_to_plain_string(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        other => other.to_string(),
    }
}
