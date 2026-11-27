import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { check, type Update } from '@tauri-apps/plugin-updater';
import { AlertTriangle, Database, Plus } from 'lucide-react';
import { api, buildDropDatabaseSql, buildDropTableSql } from './api/tauri';
import { CommandPalette, type PaletteCommand } from './components/CommandPalette';
import { ConfirmProdModal } from './components/ConfirmProdModal';
import { ConnectionModal } from './components/ConnectionModal';
import { CreateDatabaseModal } from './components/CreateDatabaseModal';
import { DataGridView } from './components/DataGridView';
import { ExecutionCapsule } from './components/ExecutionCapsule';
import { ImportExportModal } from './components/ImportExportModal';
import { RedisBrowserView } from './components/RedisBrowserView';
import { SidebarIsland } from './components/SidebarIsland';
import { SqlWorkbenchView } from './components/SqlWorkbenchView';
import { TableDesignerView } from './components/TableDesignerView';
import { TopbarIsland } from './components/TopbarIsland';
import { UpdateModal } from './components/UpdateModal';
import { WorkspaceTabs } from './components/WorkspaceTabs';
import type {
  CapsuleMetrics,
  ConnectionConfig,
  ObjectTree,
  ThemePolarity,
  WorkspaceTab,
} from './types/ferro';

const POLARITY_STORAGE_KEY = 'ferrodb_polarity';

export const App: React.FC = () => {
  const [polarity, setPolarity] = useState<ThemePolarity>(() => {
    const saved = localStorage.getItem(POLARITY_STORAGE_KEY);
    return saved === 'light' ? 'light' : 'dark';
  });

  const [connections, setConnections] = useState<ConnectionConfig[]>([]);
  const [activeConnId, setActiveConnId] = useState<string | null>(null);
  const [trees, setTrees] = useState<Record<string, ObjectTree>>({});
  const [connectedIds, setConnectedIds] = useState<Set<string>>(new Set());
  const [connectingId, setConnectingId] = useState<string | null>(null);
  const [loadingDbKeys, setLoadingDbKeys] = useState<Set<string>>(new Set());
  const treesRef = useRef(trees);
  treesRef.current = trees;
  const loadingDbKeysRef = useRef<Set<string>>(new Set());

  const [tabs, setTabs] = useState<WorkspaceTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [metricsByTab, setMetricsByTab] = useState<Record<string, CapsuleMetrics>>({});

  // Modals & Toast
  const [connModalOpen, setConnModalOpen] = useState(false);
  const [editingConn, setEditingConn] = useState<ConnectionConfig | null>(null);
  const [createDbConn, setCreateDbConn] = useState<ConnectionConfig | null>(null);
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [availableUpdate, setAvailableUpdate] = useState<Update | null>(null);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [transferState, setTransferState] = useState<{
    open: boolean;
    mode: 'export' | 'import';
    table?: string;
    sql?: string;
  }>({ open: false, mode: 'export' });
  const [confirmState, setConfirmState] = useState<{
    open: boolean;
    isProd: boolean;
    sql: string;
    title?: string;
    danger?: boolean;
    requiredWord?: string;
    confirmLabel?: string;
    confirmPrompt?: string;
    onConfirm: () => Promise<void>;
  }>({ open: false, isProd: false, sql: '', onConfirm: async () => {} });

  const [toast, setToast] = useState<{ msg: string; isError: boolean } | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const notify = useCallback((msg: string, isError = false) => {
    setToast({ msg, isError });
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), isError ? 5200 : 3200);
  }, []);

  const handleChangePolarity = useCallback((next: ThemePolarity) => {
    setPolarity(next);
    localStorage.setItem(POLARITY_STORAGE_KEY, next);
  }, []);

  const updateTabMetrics = useCallback((tabId: string, metrics: CapsuleMetrics) => {
    setMetricsByTab((prev) => {
      const cur = prev[tabId];
      if (
        cur &&
        cur.rowLabel === metrics.rowLabel &&
        cur.latencyMs === metrics.latencyMs &&
        cur.statusText === metrics.statusText &&
        cur.pendingCount === metrics.pendingCount &&
        cur.onPreviewPending === metrics.onPreviewPending
      ) {
        return prev;
      }
      return { ...prev, [tabId]: metrics };
    });
  }, []);

  const openOrFocusTab = useCallback((newTab: WorkspaceTab) => {
    setTabs((prev) => {
      const existing = prev.find((t) => t.id === newTab.id);
      if (existing) return prev;
      return [...prev, newTab];
    });
    setActiveTabId(newTab.id);
  }, []);

  const connectAndOpen = useCallback(
    async (conn: ConnectionConfig, autoOpenFirst = true): Promise<ObjectTree | null> => {
      setActiveConnId(conn.id);
      if (connectedIds.has(conn.id)) {
        if (conn.driver === 'redis') {
          openOrFocusTab({
            id: `redis:${conn.id}`,
            kind: 'redis',
            title: `${conn.name} · Redis`,
            connectionId: conn.id,
            driver: 'redis',
          });
        }
        return treesRef.current[conn.id] ?? null;
      }

      setConnectingId(conn.id);
      try {
        const tree = await api.connectSession(conn.id);
        setTrees((prev) => ({ ...prev, [conn.id]: tree }));
        setConnectedIds((prev) => new Set(prev).add(conn.id));

        const firstDb = tree.databases[0]?.name;
        if (firstDb) {
          setTabs((prev) =>
            prev.map((t) =>
              t.kind === 'sql' && t.connectionId === conn.id && !t.database
                ? { ...t, database: firstDb }
                : t,
            ),
          );
        }

        if (autoOpenFirst && conn.driver === 'redis') {
          openOrFocusTab({
            id: `redis:${conn.id}`,
            kind: 'redis',
            title: `${conn.name} · Redis`,
            connectionId: conn.id,
            driver: 'redis',
          });
        }
        return tree;
      } catch (err) {
        notify(`连接 "${conn.name}" 失败: ${String(err)}`, true);
        return null;
      } finally {
        setConnectingId(null);
      }
    },
    [connectedIds, notify, openOrFocusTab],
  );

  // Initial startup load of saved connections
  useEffect(() => {
    let mounted = true;
    api
      .listConnections()
      .then((list) => {
        if (!mounted) return;
        setConnections(list);
      })
      .catch((err) => notify(`初始化连接列表失败: ${String(err)}`, true));
    return () => {
      mounted = false;
    };
  }, [notify]);

  // Global Ctrl+K shortcut + suppress default WebView2 browser context menu
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmdOpen((v) => !v);
      }
    };
    const onContextMenu = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable ||
          target.closest('.cm-editor'))
      ) {
        return;
      }
      e.preventDefault();
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('contextmenu', onContextMenu);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('contextmenu', onContextMenu);
    };
  }, []);

  // Silent startup check for updates on GitHub Releases
  useEffect(() => {
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const found = await check();
        if (!cancelled && found) {
          setAvailableUpdate(found);
          setUpdateModalOpen(true);
        }
      } catch {
        // Ignore offline/network errors during background check
      }
    }, 3000);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, []);

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? null,
    [tabs, activeTabId],
  );

  const activeConn = useMemo(() => {
    const cid = activeTab?.connectionId ?? activeConnId;
    return connections.find((c) => c.id === cid) ?? connections[0] ?? null;
  }, [activeTab, activeConnId, connections]);

  const handleDisconnect = async (connId: string) => {
    try {
      await api.disconnectSession(connId);
      setConnectedIds((prev) => {
        const next = new Set(prev);
        next.delete(connId);
        return next;
      });
      setTabs((prev) => prev.filter((t) => t.connectionId !== connId));
      notify('已断开数据库会话');
    } catch (err) {
      notify(`断开失败: ${String(err)}`, true);
    }
  };

  const handleLoadDatabaseTables = useCallback(
    async (connId: string, database: string, force = false) => {
      const dbKey = `${connId}:${database}`;
      if (loadingDbKeysRef.current.has(dbKey)) return;
      const curDb = treesRef.current[connId]?.databases.find((d) => d.name === database);
      if (!force && curDb && curDb.tablesLoaded !== false) return;

      loadingDbKeysRef.current.add(dbKey);
      setLoadingDbKeys(new Set(loadingDbKeysRef.current));
      try {
        const tables = await api.listDatabaseTables(connId, database);
        setTrees((prev) => {
          const existing = prev[connId];
          if (!existing) return prev;
          return {
            ...prev,
            [connId]: {
              ...existing,
              databases: existing.databases.map((db) =>
                db.name === database ? { ...db, tables, tablesLoaded: true } : db,
              ),
            },
          };
        });
      } catch (err) {
        notify(`加载库 "${database}" 表清单失败: ${String(err)}`, true);
      } finally {
        loadingDbKeysRef.current.delete(dbKey);
        setLoadingDbKeys(new Set(loadingDbKeysRef.current));
      }
    },
    [notify],
  );

  const sqlConnections = useMemo(
    () => connections.filter((c) => c.driver !== 'redis'),
    [connections],
  );

  const handleChangeSqlTabTarget = useCallback(
    async (tabId: string, nextConnId: string, nextDatabase?: string) => {
      const targetConn = connections.find((c) => c.id === nextConnId);
      if (!targetConn) return;
      setActiveConnId(targetConn.id);

      if (!connectedIds.has(targetConn.id)) {
        setTabs((prev) =>
          prev.map((t) =>
            t.id === tabId
              ? {
                  ...t,
                  connectionId: targetConn.id,
                  driver: targetConn.driver,
                  database: undefined,
                  title: `查询 · ${targetConn.name}`,
                }
              : t,
          ),
        );
        const tree = await connectAndOpen(targetConn, false);
        const resolvedDb = nextDatabase ?? tree?.databases?.[0]?.name;
        setTabs((prev) =>
          prev.map((t) => (t.id === tabId ? { ...t, database: resolvedDb } : t)),
        );
        const dbNode = tree?.databases.find((d) => d.name === resolvedDb);
        if (resolvedDb && dbNode?.tablesLoaded === false) {
          void handleLoadDatabaseTables(targetConn.id, resolvedDb);
        }
        return;
      }

      const tree = treesRef.current[targetConn.id];
      const resolvedDb =
        nextDatabase !== undefined ? nextDatabase : tree?.databases?.[0]?.name;
      setTabs((prev) =>
        prev.map((t) =>
          t.id === tabId
            ? {
                ...t,
                connectionId: targetConn.id,
                driver: targetConn.driver,
                database: resolvedDb,
                title: `查询 · ${targetConn.name}`,
              }
            : t,
        ),
      );
      const dbNode = tree?.databases.find((d) => d.name === resolvedDb);
      if (resolvedDb && dbNode?.tablesLoaded === false) {
        void handleLoadDatabaseTables(targetConn.id, resolvedDb);
      }
    },
    [connections, connectedIds, connectAndOpen, handleLoadDatabaseTables],
  );

  const handleRefreshTree = async (connId: string) => {
    try {
      const prevTree = treesRef.current[connId];
      const loadedDbNames = new Set(
        (prevTree?.databases ?? [])
          .filter((d) => d.tablesLoaded !== false)
          .map((d) => d.name),
      );
      const freshTree = await api.listObjectTree(connId);
      setTrees((prev) => ({ ...prev, [connId]: freshTree }));
      const toReload = freshTree.databases
        .filter((d) => d.tablesLoaded === false && loadedDbNames.has(d.name))
        .map((d) => d.name);
      if (toReload.length > 0) {
        await Promise.all(toReload.map((db) => handleLoadDatabaseTables(connId, db, true)));
      }
      notify('对象树已刷新');
    } catch (err) {
      notify(`刷新对象树失败: ${String(err)}`, true);
    }
  };

  useEffect(() => {
    if (activeTabId && !tabs.some((t) => t.id === activeTabId)) {
      setActiveTabId(tabs[tabs.length - 1]?.id ?? null);
    }
  }, [tabs, activeTabId]);

  const closeTabsMatching = useCallback((predicate: (t: WorkspaceTab) => boolean) => {
    setTabs((prev) => prev.filter((t) => !predicate(t)));
  }, []);

  const handleDropDatabase = useCallback(
    (conn: ConnectionConfig, database: string) => {
      const sql = buildDropDatabaseSql(conn.driver, database);
      setConfirmState({
        open: true,
        isProd: conn.env === 'prod',
        danger: true,
        sql,
        title: `删除数据库 "${database}"`,
        requiredWord: database,
        confirmPrompt: `请输入数据库名 "${database}" 确认永久删除（不可恢复）：`,
        confirmLabel: '永久删除数据库',
        onConfirm: async () => {
          try {
            await api.applyDdl({ connectionId: conn.id, ddlSql: sql });
            closeTabsMatching((t) => t.connectionId === conn.id && t.database === database);
            const tree = await api.listObjectTree(conn.id);
            setTrees((prev) => ({ ...prev, [conn.id]: tree }));
            notify(`已删除数据库 "${database}"`);
          } catch (err) {
            notify(`删除数据库失败: ${String(err)}`, true);
          }
        },
      });
    },
    [closeTabsMatching, notify],
  );

  const handleDropTable = useCallback(
    (
      conn: ConnectionConfig,
      database: string,
      tableName: string,
      tableKind: 'table' | 'view',
    ) => {
      const sql = buildDropTableSql(conn.driver, database, tableName, tableKind);
      const kindLabel = tableKind === 'view' ? '视图' : '数据表';
      setConfirmState({
        open: true,
        isProd: conn.env === 'prod',
        danger: true,
        sql,
        title: `删除${kindLabel} "${tableName}"`,
        requiredWord: tableName,
        confirmPrompt: `请输入${kindLabel}名 "${tableName}" 确认永久删除（不可恢复）：`,
        confirmLabel: `删除${kindLabel}`,
        onConfirm: async () => {
          try {
            await api.applyDdl({ connectionId: conn.id, database, ddlSql: sql });
            closeTabsMatching(
              (t) =>
                t.connectionId === conn.id &&
                t.database === database &&
                t.tableName === tableName,
            );
            await handleLoadDatabaseTables(conn.id, database, true);
            notify(`已删除${kindLabel} "${tableName}"`);
          } catch (err) {
            notify(`删除${kindLabel}失败: ${String(err)}`, true);
          }
        },
      });
    },
    [closeTabsMatching, notify],
  );

  const handleDeleteConnection = async (conn: ConnectionConfig) => {
    try {
      await api.deleteConnection(conn.id);
      setConnections((prev) => prev.filter((c) => c.id !== conn.id));
      setConnectedIds((prev) => {
        const next = new Set(prev);
        next.delete(conn.id);
        return next;
      });
      setTabs((prev) => prev.filter((t) => t.connectionId !== conn.id));
      notify(`已删除连接 "${conn.name}"`);
    } catch (err) {
      notify(`删除失败: ${String(err)}`, true);
    }
  };

  const openSqlTab = useCallback(
    (conn: ConnectionConfig | null, database?: string, initialSql?: string) => {
      if (!conn) {
        notify('请先选择或新建一个数据库连接', true);
        return;
      }
      if (conn.driver === 'redis') {
        openOrFocusTab({
          id: `redis:${conn.id}`,
          kind: 'redis',
          title: `${conn.name} · Redis`,
          connectionId: conn.id,
          driver: 'redis',
        });
        return;
      }
      const id = `sql:${conn.id}:${Date.now()}`;
      const db = database ?? trees[conn.id]?.databases?.[0]?.name;
      openOrFocusTab({
        id,
        kind: 'sql',
        title: `查询 · ${conn.name}`,
        connectionId: conn.id,
        driver: conn.driver,
        database: db,
        initialSql,
      });
    },
    [notify, openOrFocusTab, trees],
  );

  const handleCloseTab = (tabId: string) => {
    setTabs((prev) => {
      const idx = prev.findIndex((t) => t.id === tabId);
      const next = prev.filter((t) => t.id !== tabId);
      if (activeTabId === tabId) {
        const fallback = next[Math.min(idx, next.length - 1)] ?? null;
        setActiveTabId(fallback ? fallback.id : null);
      }
      return next;
    });
  };

  const paletteCommands: PaletteCommand[] = useMemo(() => {
    const cmds: PaletteCommand[] = [
      {
        id: 'theme-dark',
        label: '切换为 深海流光玻璃主题 (Bioluminescent Dark)',
        group: '主题外观',
        action: () => handleChangePolarity('dark'),
      },
      {
        id: 'theme-light',
        label: '切换为 悬浮岛屿浅色主题 (Floating Islands Light)',
        group: '主题外观',
        action: () => handleChangePolarity('light'),
      },
      {
        id: 'new-conn',
        label: '新建数据库连接 (MySQL / PostgreSQL / SQLite / Redis / MSSQL)',
        group: '连接',
        action: () => {
          setEditingConn(null);
          setConnModalOpen(true);
        },
      },
      {
        id: 'new-sql',
        label: '打开新的 SQL 查询工作台',
        group: '工作台',
        action: () => openSqlTab(activeConn),
      },
      {
        id: 'check-update',
        label: '检查应用更新 (GitHub Releases)',
        group: '应用',
        action: () => setUpdateModalOpen(true),
      },
      ...(activeConn &&
      connectedIds.has(activeConn.id) &&
      (activeConn.driver === 'mysql' ||
        activeConn.driver === 'postgres' ||
        activeConn.driver === 'mssql')
        ? [
            {
              id: 'new-db',
              label: `新建数据库 · ${activeConn.name}`,
              group: '数据库',
              action: () => setCreateDbConn(activeConn),
            },
          ]
        : []),
    ];

    for (const c of connections) {
      cmds.push({
        id: `conn-${c.id}`,
        label: `连接并打开 · ${c.name} (${c.driver.toUpperCase()})`,
        group: '连接',
        action: () => connectAndOpen(c, true),
      });
      const tree = trees[c.id];
      if (tree) {
        let tableCmdCount = 0;
        for (const db of tree.databases) {
          for (const t of db.tables) {
            if (tableCmdCount >= 300) break;
            tableCmdCount += 1;
            cmds.push({
              id: `tbl-${c.id}-${db.name}-${t.name}`,
              label: `${c.name} / ${db.name} → ${t.name}`,
              group: '数据表',
              action: () =>
                openOrFocusTab({
                  id: `data:${c.id}:${db.name}:${t.name}`,
                  kind: 'data',
                  title: t.name,
                  connectionId: c.id,
                  driver: c.driver,
                  database: db.name,
                  tableName: t.name,
                }),
            });
          }
          if (tableCmdCount >= 300) break;
        }
      }
    }
    return cmds;
  }, [
    activeConn,
    connectAndOpen,
    connectedIds,
    connections,
    handleChangePolarity,
    openOrFocusTab,
    openSqlTab,
    trees,
  ]);

  const activeMetrics: CapsuleMetrics = (activeTab && metricsByTab[activeTab.id]) || {
    rowLabel: activeConn ? activeConn.driver.toUpperCase() : '未连接',
    latencyMs: 0,
    statusText: 'Rust 引擎就绪',
    pendingCount: 0,
  };

  return (
    <div
      className="ferro-shell"
      data-polarity={polarity}
      data-driver={activeConn?.driver ?? 'sqlite'}
      data-env={activeConn?.env ?? 'dev'}
    >
      <div className="bio-aura" />
      {activeConn?.env === 'prod' && <div className="prod-beacon-bar" />}

      <TopbarIsland
        activeConn={activeConn}
        connectedIds={connectedIds}
        polarity={polarity}
        hasAvailableUpdate={availableUpdate !== null}
        onChangePolarity={handleChangePolarity}
        onNewQuery={() => openSqlTab(activeConn)}
        onOpenImportExport={() => {
          if (!activeConn || !connectedIds.has(activeConn.id)) {
            notify('请先连接一个关系型数据库再执行导入/导出', true);
            return;
          }
          setTransferState({
            open: true,
            mode: 'export',
            table: activeTab?.tableName,
          });
        }}
        onOpenUpdateModal={() => setUpdateModalOpen(true)}
        onOpenCommandPalette={() => setCmdOpen(true)}
        onOpenNewConnection={() => {
          setEditingConn(null);
          setConnModalOpen(true);
        }}
      />

      <div className="flex-1 min-h-0 flex gap-3">
        <SidebarIsland
          connections={connections}
          activeConnId={activeConn?.id ?? null}
          trees={trees}
          connectedIds={connectedIds}
          connectingId={connectingId}
          loadingDbKeys={loadingDbKeys}
          onConnect={(c) => connectAndOpen(c, true)}
          onSelectConnection={(id) => setActiveConnId(id)}
          onDisconnect={handleDisconnect}
          onRefreshTree={handleRefreshTree}
          onLoadDatabaseTables={handleLoadDatabaseTables}
          onEditConnection={(c) => {
            setEditingConn(c);
            setConnModalOpen(true);
          }}
          onDeleteConnection={handleDeleteConnection}
          onOpenTableData={(conn, database, tableName) => {
            setActiveConnId(conn.id);
            openOrFocusTab({
              id: `data:${conn.id}:${database}:${tableName}`,
              kind: 'data',
              title: tableName,
              connectionId: conn.id,
              driver: conn.driver,
              database,
              tableName,
            });
          }}
          onOpenTableDesigner={(conn, database, tableName) => {
            setActiveConnId(conn.id);
            openOrFocusTab({
              id: `designer:${conn.id}:${database}:${tableName}`,
              kind: 'designer',
              title: `结构 · ${tableName}`,
              connectionId: conn.id,
              driver: conn.driver,
              database,
              tableName,
            });
          }}
          onNewTable={(conn, database) => {
            setActiveConnId(conn.id);
            openOrFocusTab({
              id: `newtable:${conn.id}:${database}:${Date.now()}`,
              kind: 'designer',
              title: `新建表 · ${database}`,
              connectionId: conn.id,
              driver: conn.driver,
              database,
              tableName: 'new_table',
              isNewTable: true,
            });
          }}
          onNewDatabase={(conn) => {
            setActiveConnId(conn.id);
            setCreateDbConn(conn);
          }}
          onDropDatabase={handleDropDatabase}
          onDropTable={handleDropTable}
          onNewSqlForConn={(conn, db, initialSql) => openSqlTab(conn, db, initialSql)}
        />

        <main className="workspace-island flex-1 min-w-0 min-h-0 flex flex-col">
          {activeConn?.env === 'prod' && (
            <div
              className="px-4 py-1.5 border-b flex items-center justify-between text-xs font-medium shrink-0"
              style={{
                background: 'var(--danger-soft)',
                color: 'var(--danger)',
                borderColor: 'var(--border-color)',
              }}
            >
              <span className="flex items-center gap-2">
                <AlertTriangle size={14} />
                <span>
                  <strong>生产环境警示 (PROD)：</strong>所有数据修改与 DDL 变更将强制弹出 SQL 预览与二次确认。
                </span>
              </span>
              <span className="font-mono font-bold">SAFE MODE</span>
            </div>
          )}

          {tabs.length > 0 && (
            <WorkspaceTabs
              tabs={tabs}
              activeTabId={activeTabId}
              onSelectTab={(id) => setActiveTabId(id)}
              onCloseTab={handleCloseTab}
              onNewQueryTab={() => openSqlTab(activeConn)}
            />
          )}

          {/* Active Tab Content (all open tabs stay mounted to preserve state) */}
          {tabs.length === 0 ? (
            <div className="flex-1 flex flex-col items-center justify-center p-8 text-center space-y-4">
              <div
                className="w-14 h-14 rounded-2xl flex items-center justify-center border"
                style={{
                  background: 'var(--accent-soft)',
                  borderColor: 'var(--border-strong)',
                  color: 'var(--accent)',
                }}
              >
                <Database size={28} />
              </div>
              <div className="space-y-1">
                <h2 className="text-base font-bold">欢迎使用 FerroDB Studio</h2>
                <p className="text-xs max-w-md" style={{ color: 'var(--text-muted)' }}>
                  从左侧选择已保存的连接与数据表，或新建 MySQL / PostgreSQL / SQLite / Redis / SQL Server 连接开始工作。
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setEditingConn(null);
                    setConnModalOpen(true);
                  }}
                  className="btn-ferro btn-ferro-accent"
                >
                  <Plus size={14} />
                  <span>新建连接</span>
                </button>
                <button type="button" onClick={() => setCmdOpen(true)} className="btn-ferro">
                  打开 Ctrl+K 命令面板
                </button>
              </div>
            </div>
          ) : (
            tabs.map((tab) => {
              const tabConn = connections.find((c) => c.id === tab.connectionId);
              if (!tabConn) return null;
              const isVisible = tab.id === activeTabId;

              return (
                <div
                  key={tab.id}
                  className={isVisible ? 'flex-1 min-h-0 flex flex-col' : 'hidden'}
                >
                  {tab.kind === 'data' && tab.tableName && (
                    <DataGridView
                      tabId={tab.id}
                      conn={tabConn}
                      database={tab.database}
                      tableName={tab.tableName}
                      onMetricsChange={updateTabMetrics}
                      onOpenDesigner={() =>
                        openOrFocusTab({
                          id: `designer:${tabConn.id}:${tab.database}:${tab.tableName}`,
                          kind: 'designer',
                          title: `结构 · ${tab.tableName}`,
                          connectionId: tabConn.id,
                          driver: tabConn.driver,
                          database: tab.database,
                          tableName: tab.tableName,
                        })
                      }
                      onOpenImport={() =>
                        setTransferState({
                          open: true,
                          mode: 'import',
                          table: tab.tableName,
                        })
                      }
                      onOpenExport={(sql) =>
                        setTransferState({
                          open: true,
                          mode: 'export',
                          table: tab.tableName,
                          sql,
                        })
                      }
                      onRequestProdConfirm={(sqlPreview, onConfirm) =>
                        setConfirmState({ open: true, isProd: true, sql: sqlPreview, onConfirm })
                      }
                      onShowSqlPreview={(sqlPreview, onConfirm) =>
                        setConfirmState({ open: true, isProd: false, sql: sqlPreview, onConfirm })
                      }
                      onNotify={notify}
                    />
                  )}

                  {tab.kind === 'sql' && (
                    <SqlWorkbenchView
                      tabId={tab.id}
                      conn={tabConn}
                      connections={sqlConnections}
                      connectedIds={connectedIds}
                      connectingId={connectingId}
                      database={tab.database}
                      initialSql={tab.initialSql}
                      objectTree={trees[tabConn.id]}
                      polarity={polarity}
                      onChangeTarget={handleChangeSqlTabTarget}
                      onConnectConn={(c) => void connectAndOpen(c, false)}
                      onMetricsChange={updateTabMetrics}
                      onOpenExportSql={(sqlText) =>
                        setTransferState({ open: true, mode: 'export', sql: sqlText })
                      }
                      onNotify={notify}
                    />
                  )}

                  {tab.kind === 'designer' && tab.tableName && (
                    <TableDesignerView
                      tabId={tab.id}
                      conn={tabConn}
                      database={tab.database}
                      tableName={tab.tableName}
                      isNewTable={tab.isNewTable}
                      onMetricsChange={updateTabMetrics}
                      onTableCreatedOrAltered={() =>
                        tab.database
                          ? void handleLoadDatabaseTables(tabConn.id, tab.database, true)
                          : void handleRefreshTree(tabConn.id)
                      }
                      onRequestProdConfirm={(ddlSql, onConfirm) =>
                        setConfirmState({ open: true, isProd: true, sql: ddlSql, onConfirm })
                      }
                      onNotify={notify}
                    />
                  )}

                  {tab.kind === 'redis' && (
                    <RedisBrowserView
                      tabId={tab.id}
                      conn={tabConn}
                      onMetricsChange={updateTabMetrics}
                      onNotify={notify}
                    />
                  )}
                </div>
              );
            })
          )}

          <ExecutionCapsule
            metrics={activeMetrics}
            onOpenSql={() => openSqlTab(activeConn)}
            onOpenCommandPalette={() => setCmdOpen(true)}
          />
        </main>
      </div>

      {/* Floating Toast */}
      {toast && (
        <div
          className="fixed top-16 right-6 z-50 max-w-md px-3.5 py-2.5 rounded-xl border shadow-xl text-xs font-medium"
          style={{
            background: 'var(--surface-elevated)',
            borderColor: toast.isError ? 'var(--danger)' : 'var(--accent)',
            color: toast.isError ? 'var(--danger)' : 'var(--text-primary)',
          }}
        >
          {toast.msg}
        </div>
      )}

      <ConnectionModal
        open={connModalOpen}
        editingConn={editingConn}
        onClose={() => setConnModalOpen(false)}
        onSaved={async (saved) => {
          const list = await api.listConnections();
          setConnections(list);
          notify(`连接 "${saved.name}" 已加密保存`);
          connectAndOpen(saved, true);
        }}
      />

      <ImportExportModal
        open={transferState.open}
        initialMode={transferState.mode}
        conn={activeConn}
        objectTree={activeConn ? trees[activeConn.id] : undefined}
        defaultTable={transferState.table}
        defaultSql={transferState.sql}
        onClose={() => setTransferState((s) => ({ ...s, open: false }))}
        onNotify={notify}
        onCompleted={() => {
          if (activeConn) handleRefreshTree(activeConn.id);
        }}
      />

      <CommandPalette
        open={cmdOpen}
        commands={paletteCommands}
        onClose={() => setCmdOpen(false)}
      />

      <ConfirmProdModal
        open={confirmState.open}
        isProd={confirmState.isProd}
        sqlPreview={confirmState.sql}
        title={confirmState.title}
        danger={confirmState.danger}
        requiredWord={confirmState.requiredWord}
        confirmLabel={confirmState.confirmLabel}
        confirmPrompt={confirmState.confirmPrompt}
        onClose={() => setConfirmState((s) => ({ ...s, open: false }))}
        onConfirm={confirmState.onConfirm}
      />

      <CreateDatabaseModal
        open={createDbConn !== null}
        conn={createDbConn}
        onClose={() => setCreateDbConn(null)}
        onNotify={notify}
        onCreated={async (conn, dbName) => {
          const tree = await api.listObjectTree(conn.id);
          setTrees((prev) => ({ ...prev, [conn.id]: tree }));
          notify(`已创建数据库 "${dbName}"`);
        }}
      />

      <UpdateModal
        open={updateModalOpen}
        initialUpdate={availableUpdate}
        onClose={() => setUpdateModalOpen(false)}
        onUpdateFound={setAvailableUpdate}
      />
    </div>
  );
};
