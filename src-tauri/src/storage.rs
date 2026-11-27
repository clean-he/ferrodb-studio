use crate::crypto::VaultCrypto;
use crate::models::{ConnectionConfig, ConnectionInput, DbDriver, EnvKind, QueryHistoryEntry};
use anyhow::Result;
use chrono::Utc;
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use std::fs;
use std::path::{Path, PathBuf};
use std::str::FromStr;
use uuid::Uuid;

pub struct AppStorage {
    data_dir: PathBuf,
    vault: VaultCrypto,
}

impl AppStorage {
    pub fn new(data_dir: PathBuf) -> Result<Self> {
        fs::create_dir_all(&data_dir)?;
        let vault = VaultCrypto::load_or_create(&data_dir.join("vault.key"))?;
        Ok(Self { data_dir, vault })
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    fn connections_file(&self) -> PathBuf {
        self.data_dir.join("connections.json")
    }

    fn history_file(&self) -> PathBuf {
        self.data_dir.join("history.json")
    }

    pub async fn ensure_seeded(&self) -> Result<()> {
        let sample_db_path = self.data_dir.join("sample_ecommerce.db");
        if !sample_db_path.exists() {
            seed_sample_sqlite_db(&sample_db_path).await?;
        }

        if !self.connections_file().exists() {
            let default_conn = ConnectionConfig {
                id: "conn-sample-sqlite".to_string(),
                name: "本地示例库 (sample_ecommerce.db)".to_string(),
                group: "本地开发".to_string(),
                driver: DbDriver::Sqlite,
                env: EnvKind::Dev,
                host: None,
                port: None,
                database: Some("main".to_string()),
                username: None,
                password: None,
                file_path: Some(sample_db_path.to_string_lossy().to_string()),
                use_tls: false,
                ssh: None,
                created_at: Utc::now().to_rfc3339(),
            };
            self.write_connections_raw(&[default_conn])?;
        }
        Ok(())
    }

    pub fn list_connections(&self) -> Result<Vec<ConnectionConfig>> {
        let path = self.connections_file();
        if !path.exists() {
            return Ok(Vec::new());
        }
        let raw = fs::read_to_string(&path)?;
        if raw.trim().is_empty() {
            return Ok(Vec::new());
        }
        let mut items: Vec<ConnectionConfig> = serde_json::from_str(&raw)?;
        for c in &mut items {
            c.password = self.vault.decrypt_opt(&c.password)?;
            if let Some(ssh) = &mut c.ssh {
                ssh.password = self.vault.decrypt_opt(&ssh.password)?;
                ssh.passphrase = self.vault.decrypt_opt(&ssh.passphrase)?;
            }
        }
        Ok(items)
    }

    pub fn get_connection(&self, id: &str) -> Result<ConnectionConfig> {
        self.list_connections()?
            .into_iter()
            .find(|c| c.id == id)
            .ok_or_else(|| anyhow::anyhow!("找不到指定连接: {id}"))
    }

    pub fn save_connection(&self, input: ConnectionInput) -> Result<ConnectionConfig> {
        let mut items = self.list_connections()?;
        let now = Utc::now().to_rfc3339();
        let id = input
            .id
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("conn-{}", Uuid::new_v4().simple()));

        let created_at = items
            .iter()
            .find(|c| c.id == id)
            .map(|c| c.created_at.clone())
            .unwrap_or(now);

        let cfg = ConnectionConfig {
            id: id.clone(),
            name: input.name,
            group: if input.group.trim().is_empty() {
                "默认分组".to_string()
            } else {
                input.group
            },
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
            created_at,
        };

        if let Some(slot) = items.iter_mut().find(|c| c.id == id) {
            *slot = cfg.clone();
        } else {
            items.push(cfg.clone());
        }

        self.write_connections_raw(&items)?;
        Ok(cfg)
    }

    pub fn delete_connection(&self, id: &str) -> Result<()> {
        let mut items = self.list_connections()?;
        items.retain(|c| c.id != id);
        self.write_connections_raw(&items)?;
        Ok(())
    }

    fn write_connections_raw(&self, items: &[ConnectionConfig]) -> Result<()> {
        let mut encrypted = Vec::with_capacity(items.len());
        for item in items {
            let mut copy = item.clone();
            copy.password = self.vault.encrypt_opt(&copy.password)?;
            if let Some(ssh) = &mut copy.ssh {
                ssh.password = self.vault.encrypt_opt(&ssh.password)?;
                ssh.passphrase = self.vault.encrypt_opt(&ssh.passphrase)?;
            }
            encrypted.push(copy);
        }
        let json = serde_json::to_string_pretty(&encrypted)?;
        fs::write(self.connections_file(), json)?;
        Ok(())
    }

    pub fn list_history(&self) -> Result<Vec<QueryHistoryEntry>> {
        let path = self.history_file();
        if !path.exists() {
            return Ok(Vec::new());
        }
        let raw = fs::read_to_string(&path)?;
        if raw.trim().is_empty() {
            return Ok(Vec::new());
        }
        Ok(serde_json::from_str(&raw)?)
    }

    pub fn append_history(&self, entry: QueryHistoryEntry) -> Result<()> {
        let mut list = self.list_history().unwrap_or_default();
        list.insert(0, entry);
        list.truncate(200);
        fs::write(self.history_file(), serde_json::to_string_pretty(&list)?)?;
        Ok(())
    }

    pub fn clear_history(&self) -> Result<()> {
        fs::write(self.history_file(), "[]")?;
        Ok(())
    }
}

pub async fn seed_sample_sqlite_db(path: &Path) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let url = format!("sqlite://{}?mode=rwc", path.to_string_lossy());
    let opts = SqliteConnectOptions::from_str(&url)?.create_if_missing(true);
    let pool = SqlitePoolOptions::new().max_connections(1).connect_with(opts).await?;

    let statements = [
        r#"CREATE TABLE IF NOT EXISTS categories (
            category_id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL UNIQUE,
            description TEXT
        );"#,
        r#"CREATE TABLE IF NOT EXISTS customers (
            customer_id INTEGER PRIMARY KEY AUTOINCREMENT,
            full_name TEXT NOT NULL,
            email TEXT NOT NULL UNIQUE,
            tier TEXT NOT NULL DEFAULT 'STANDARD',
            city TEXT,
            ltv_cny REAL NOT NULL DEFAULT 0.0
        );"#,
        r#"CREATE TABLE IF NOT EXISTS products (
            sku TEXT PRIMARY KEY,
            category_id INTEGER NOT NULL,
            title TEXT NOT NULL,
            price REAL NOT NULL,
            stock INTEGER NOT NULL DEFAULT 0,
            FOREIGN KEY (category_id) REFERENCES categories(category_id)
        );"#,
        r#"CREATE TABLE IF NOT EXISTS orders (
            order_id INTEGER PRIMARY KEY AUTOINCREMENT,
            order_no TEXT NOT NULL UNIQUE,
            customer_id INTEGER NOT NULL,
            amount_cny REAL NOT NULL,
            status TEXT NOT NULL DEFAULT 'PAID',
            created_at TEXT NOT NULL,
            FOREIGN KEY (customer_id) REFERENCES customers(customer_id)
        );"#,
        r#"CREATE TABLE IF NOT EXISTS order_items (
            item_id INTEGER PRIMARY KEY AUTOINCREMENT,
            order_id INTEGER NOT NULL,
            sku TEXT NOT NULL,
            qty INTEGER NOT NULL,
            unit_price REAL NOT NULL,
            FOREIGN KEY (order_id) REFERENCES orders(order_id)
        );"#,
        r#"CREATE INDEX IF NOT EXISTS idx_orders_status_dt ON orders(status, created_at);"#,
        r#"CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id);"#,
        r#"CREATE VIEW IF NOT EXISTS v_monthly_revenue AS
            SELECT substr(created_at, 1, 7) AS month,
                   COUNT(*) AS orders_cnt,
                   ROUND(SUM(amount_cny), 2) AS gmv_cny,
                   ROUND(AVG(amount_cny), 2) AS avg_ticket
            FROM orders
            GROUP BY substr(created_at, 1, 7);"#,
        r#"INSERT OR IGNORE INTO categories (category_id, name, description) VALUES
            (1, '外设硬件', '客制化机械键盘与精密输入设备'),
            (2, '音频设备', '桌面级解码耳放与监听音箱'),
            (3, '桌面照明', '护眼工业风桌面台灯与氛围灯'),
            (4, '连接配件', '雷电扩展坞与高速编织线材');"#,
        r#"INSERT OR IGNORE INTO customers (customer_id, full_name, email, tier, city, ltv_cny) VALUES
            (201, '林知夏', 'zhixia.lin@example.com', 'BLACK_CARD', '杭州', 18420.00),
            (202, '陈默然', 'moran.chen@example.com', 'GOLD', '上海', 6150.50),
            (203, '周星澜', 'xinglan.zhou@example.com', 'BLACK_CARD', '深圳', 29300.00),
            (204, '苏晚晴', 'wanqing.su@example.com', 'SILVER', '北京', 3490.00),
            (205, '顾长风', 'changfeng.gu@example.com', 'GOLD', '成都', 8920.00),
            (206, '沈清秋', 'qingqiu.shen@example.com', 'BLACK_CARD', '南京', 15680.00);"#,
        r#"INSERT OR IGNORE INTO products (sku, category_id, title, price, stock) VALUES
            ('FER-KEY-01', 1, '机械键盘 Field-75', 1299.00, 42),
            ('FER-AMP-02', 2, '桌面 DAC 解码器', 2150.00, 16),
            ('FER-LAMP-03', 3, '工业台灯 Brass-L', 458.50, 89),
            ('FER-HUB-04', 4, '雷电4 扩展坞 Pro', 890.00, 31),
            ('FER-MIC-05', 2, '电容桌面麦克风 Studio', 1680.00, 24);"#,
        r#"INSERT OR IGNORE INTO orders (order_id, order_no, customer_id, amount_cny, status, created_at) VALUES
            (1001, 'ORD-2026-8801', 201, 1299.00, 'SHIPPED', '2026-10-18 09:14:22'),
            (1002, 'ORD-2026-8802', 202, 458.50, 'COMPLETED', '2026-10-22 11:05:49'),
            (1003, 'ORD-2026-8803', 203, 3420.00, 'COMPLETED', '2026-11-04 14:32:10'),
            (1004, 'ORD-2026-8804', 204, 189.00, 'REFUNDED', '2026-11-11 17:48:03'),
            (1005, 'ORD-2026-8805', 205, 890.00, 'PAID', '2026-11-25 08:21:15'),
            (1006, 'ORD-2026-8806', 206, 2150.00, 'SHIPPED', '2026-11-26 10:09:44'),
            (1007, 'ORD-2026-8807', 201, 1680.00, 'PAID', '2026-11-27 09:35:18');"#,
        r#"INSERT OR IGNORE INTO order_items (item_id, order_id, sku, qty, unit_price) VALUES
            (1, 1001, 'FER-KEY-01', 1, 1299.00),
            (2, 1002, 'FER-LAMP-03', 1, 458.50),
            (3, 1003, 'FER-AMP-02', 1, 2150.00),
            (4, 1003, 'FER-KEY-01', 1, 1270.00),
            (5, 1005, 'FER-HUB-04', 1, 890.00),
            (6, 1006, 'FER-AMP-02', 1, 2150.00),
            (7, 1007, 'FER-MIC-05', 1, 1680.00);"#,
    ];

    for sql in statements {
        sqlx::query(sql).execute(&pool).await?;
    }
    pool.close().await;
    Ok(())
}
