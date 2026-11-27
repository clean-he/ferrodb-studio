# FerroDB Studio

基于 **Tauri 2 + Rust + React 19 + TypeScript + CodeMirror 6** 构建的多引擎桌面数据库管理工具，融合 **深海流光玻璃（深色）** 与 **悬浮岛屿空间（浅色）** 双模主题。

## 支持数据库与核心能力

- **5 大数据库引擎（Rust 原生异步驱动）**
  - **SQLite**：本地 SQLite 数据库文件浏览、查询与表结构管理
  - **MySQL / MariaDB**
  - **PostgreSQL**
  - **Redis**（Key 模式扫描、结构化详情查看/编辑、实时 RESP3 命令终端）
  - **SQL Server (MSSQL)**
- **安全连接与 SSH 隧道**：基于 `aes-gcm` 本地加密保存数据库密码与 SSH 凭证，内置 `russh` 异步端口转发隧道（密码 / 私钥认证）；`PROD` 生产库开启顶部安全光带及二次确认保护。
- **数据表格浏览器**：服务端分页、排序、`WHERE` 过滤、双击单元格原地编辑、新增/删除行、SQL 预览与事务提交。
- **SQL 查询工作台**：CodeMirror 6 方言高亮、基于当前库表结构的自动补全、`Ctrl+Enter` 运行、结果集 / 执行消息 / 执行历史。
- **表结构设计器与 DDL**：可视化新建表与改字段、索引管理、实时方言 DDL 预览。
- **导入与导出**：原生文件对话框支持 **CSV / JSON / SQL** 导出与导入。

## 快速运行

在 `d:\AgyProjects\ferrodb` 目录执行：

```powershell
# 启动开发模式（自动注入 Rust 与 MinGW-w64 路径并确保 WebView2Loader.dll 就位）
.\dev.ps1

# 打包发布版本
.\build.ps1
```

## 在线更新与 GitHub Actions 自动发版

本客户端已集成 `tauri-plugin-updater` 与 `tauri-plugin-process`，默认从 GitHub Releases 拉取 `latest.json` 并校验 Ed25519 签名包。

发布新版本流程：

1. 同步更新以下版本号（例如 `0.1.3`）以及中文更新日志 [RELEASE_NOTES.md](./RELEASE_NOTES.md)：
   - `package.json` 中的 `"version"`
   - `src-tauri/tauri.conf.json` 中的 `"version"`
   - `src-tauri/Cargo.toml` 中的 `version`
2. 提交变更并推送对应版本 Tag：
   ```powershell
   git add .
   git commit -m "chore: release v0.1.1"
   git tag v0.1.1
   git push origin main --tags
   ```
3. GitHub Actions（`.github/workflows/release.yml`）将自动编译 Windows 安装包、生成签名并发布 Release，已安装旧版的客户端打开即可在线升级。
