import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ChevronDown,
  ChevronRight,
  Database,
  Edit3,
  Eye,
  FolderMinus,
  FolderOpen,
  Play,
  Plus,
  RefreshCw,
  Search,
  Table2,
  TerminalSquare,
  Trash2,
  Unplug,
  Wrench,
} from 'lucide-react';
import type { ConnectionConfig, ObjectTree } from '../types/ferro';
import { DriverBadge } from './DriverBadge';

interface SidebarIslandProps {
  connections: ConnectionConfig[];
  activeConnId: string | null;
  trees: Record<string, ObjectTree>;
  connectedIds: Set<string>;
  connectingId: string | null;
  loadingDbKeys: Set<string>;
  onConnect: (conn: ConnectionConfig) => void;
  onSelectConnection: (connId: string) => void;
  onDisconnect: (connId: string) => void;
  onRefreshTree: (connId: string) => void;
  onLoadDatabaseTables: (connId: string, database: string, force?: boolean) => Promise<void>;
  onEditConnection: (conn: ConnectionConfig) => void;
  onDeleteConnection: (conn: ConnectionConfig) => void;
  onOpenTableData: (conn: ConnectionConfig, database: string, tableName: string) => void;
  onOpenTableDesigner: (conn: ConnectionConfig, database: string, tableName: string) => void;
  onNewTable: (conn: ConnectionConfig, database: string) => void;
  onNewDatabase: (conn: ConnectionConfig) => void;
  onDropDatabase: (conn: ConnectionConfig, database: string) => void;
  onDropTable: (
    conn: ConnectionConfig,
    database: string,
    tableName: string,
    tableKind: 'table' | 'view',
  ) => void;
  onNewSqlForConn: (conn: ConnectionConfig, database?: string, initialSql?: string) => void;
}

type ContextTarget =
  | { kind: 'connection'; conn: ConnectionConfig }
  | { kind: 'database'; conn: ConnectionConfig; database: string }
  | {
      kind: 'table';
      conn: ConnectionConfig;
      database: string;
      tableName: string;
      tableKind: 'table' | 'view';
    };

interface ContextMenuState {
  x: number;
  y: number;
  target: ContextTarget;
}

interface MenuItem {
  label: string;
  icon: React.ReactNode;
  danger?: boolean;
  dividerBefore?: boolean;
  onClick: () => void;
}

export const SidebarIsland: React.FC<SidebarIslandProps> = ({
  connections,
  activeConnId,
  trees,
  connectedIds,
  connectingId,
  loadingDbKeys,
  onConnect,
  onSelectConnection,
  onDisconnect,
  onRefreshTree,
  onLoadDatabaseTables,
  onEditConnection,
  onDeleteConnection,
  onOpenTableData,
  onOpenTableDesigner,
  onNewTable,
  onNewDatabase,
  onDropDatabase,
  onDropTable,
  onNewSqlForConn,
}) => {
  const [filter, setFilter] = useState('');
  const [expandedConns, setExpandedConns] = useState<Set<string>>(new Set());
  const [expandedDbs, setExpandedDbs] = useState<Set<string>>(new Set());
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);

  const prevConnectedRef = useRef<Set<string>>(new Set());

  // Automatically expand connections when they become connected, and remove when disconnected
  useEffect(() => {
    const prev = prevConnectedRef.current;
    const newlyConnected: string[] = [];
    const disconnected: string[] = [];

    for (const id of connectedIds) {
      if (!prev.has(id)) newlyConnected.push(id);
    }
    for (const id of prev) {
      if (!connectedIds.has(id)) disconnected.push(id);
    }

    if (newlyConnected.length > 0 || disconnected.length > 0) {
      setExpandedConns((curr) => {
        const next = new Set(curr);
        for (const id of newlyConnected) next.add(id);
        for (const id of disconnected) next.delete(id);
        return next;
      });
    }
    prevConnectedRef.current = new Set(connectedIds);
  }, [connectedIds]);

  // Dismiss context menu on outside click / right-click / Escape
  useEffect(() => {
    if (!ctxMenu) return;
    const close = () => setCtxMenu(null);
    const onContextElsewhere = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('[data-ferro-ctx-target="true"]')) return;
      close();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('click', close);
    window.addEventListener('contextmenu', onContextElsewhere);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('contextmenu', onContextElsewhere);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [ctxMenu]);

  const grouped = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const map = new Map<string, ConnectionConfig[]>();
    for (const c of connections) {
      const tree = trees[c.id];
      const connHit =
        !q || c.name.toLowerCase().includes(q) || c.driver.toLowerCase().includes(q);
      const tableHit = tree?.databases.some(
        (db) =>
          db.name.toLowerCase().includes(q) ||
          db.tables.some((t) => t.name.toLowerCase().includes(q)),
      );
      if (!connHit && !tableHit) continue;
      const g = c.group || '默认分组';
      const arr = map.get(g) ?? [];
      arr.push(c);
      map.set(g, arr);
    }
    return Array.from(map.entries());
  }, [connections, trees, filter]);

  const toggleConn = (connId: string) => {
    setExpandedConns((prev) => {
      const next = new Set(prev);
      if (next.has(connId)) next.delete(connId);
      else next.add(connId);
      return next;
    });
  };

  const toggleDb = (connId: string, dbName: string, tablesLoaded?: boolean) => {
    const key = `${connId}:${dbName}`;
    const willExpand = !expandedDbs.has(key);
    setExpandedDbs((prev) => {
      const next = new Set(prev);
      if (willExpand) next.add(key);
      else next.delete(key);
      return next;
    });
    if (willExpand && tablesLoaded === false) {
      void onLoadDatabaseTables(connId, dbName);
    }
  };

  const openContextMenu = (e: React.MouseEvent, target: ContextTarget) => {
    e.preventDefault();
    e.stopPropagation();
    const menuWidth = 196;
    const menuHeight = 300;
    const x = Math.min(e.clientX, window.innerWidth - menuWidth);
    const y = Math.min(e.clientY, window.innerHeight - menuHeight);
    setCtxMenu({ x: Math.max(8, x), y: Math.max(8, y), target });
  };

  const menuItems: MenuItem[] = useMemo(() => {
    if (!ctxMenu) return [];
    const t = ctxMenu.target;

    if (t.kind === 'connection') {
      const { conn } = t;
      const isConnected = connectedIds.has(conn.id);
      const isExpanded = expandedConns.has(conn.id);
      const items: MenuItem[] = [];

      if (!isConnected) {
        items.push({
          label: '打开连接',
          icon: <Play size={13} />,
          onClick: () => onConnect(conn),
        });
      } else {
        items.push({
          label: isExpanded ? '收起对象树' : '展开对象树',
          icon: isExpanded ? <FolderMinus size={13} /> : <FolderOpen size={13} />,
          onClick: () => {
            onSelectConnection(conn.id);
            toggleConn(conn.id);
          },
        });
        if (
          conn.driver === 'mysql' ||
          conn.driver === 'postgres' ||
          conn.driver === 'mssql'
        ) {
          items.push({
            label: '新建数据库',
            icon: <Database size={13} />,
            onClick: () => onNewDatabase(conn),
          });
        }
        items.push({
          label: '新建查询 (SQL)',
          icon: <TerminalSquare size={13} />,
          onClick: () => onNewSqlForConn(conn),
        });
        if (conn.driver !== 'redis') {
          items.push({
            label: '刷新对象树',
            icon: <RefreshCw size={13} />,
            onClick: () => onRefreshTree(conn.id),
          });
        }
        items.push({
          label: '断开连接',
          icon: <Unplug size={13} />,
          onClick: () => onDisconnect(conn.id),
        });
      }

      items.push({
        label: '编辑连接',
        icon: <Edit3 size={13} />,
        dividerBefore: true,
        onClick: () => onEditConnection(conn),
      });
      items.push({
        label: '删除连接',
        icon: <Trash2 size={13} />,
        danger: true,
        onClick: () => onDeleteConnection(conn),
      });
      return items;
    }

    if (t.kind === 'database') {
      const dbKey = `${t.conn.id}:${t.database}`;
      const isExpanded = expandedDbs.has(dbKey);
      const dbNode = trees[t.conn.id]?.databases.find((d) => d.name === t.database);
      const items: MenuItem[] = [
        {
          label: isExpanded ? '收起数据库' : '展开数据库',
          icon: isExpanded ? <FolderMinus size={13} /> : <FolderOpen size={13} />,
          onClick: () => toggleDb(t.conn.id, t.database, dbNode?.tablesLoaded),
        },
        {
          label: '新建数据表',
          icon: <Plus size={13} />,
          onClick: () => onNewTable(t.conn, t.database),
        },
        {
          label: '新建查询 (SQL)',
          icon: <TerminalSquare size={13} />,
          onClick: () => onNewSqlForConn(t.conn, t.database),
        },
        {
          label: '刷新表清单',
          icon: <RefreshCw size={13} />,
          dividerBefore: true,
          onClick: () => void onLoadDatabaseTables(t.conn.id, t.database, true),
        },
      ];
      if (
        t.conn.driver === 'mysql' ||
        t.conn.driver === 'postgres' ||
        t.conn.driver === 'mssql'
      ) {
        items.push({
          label: '删除数据库',
          icon: <Trash2 size={13} />,
          danger: true,
          dividerBefore: true,
          onClick: () => onDropDatabase(t.conn, t.database),
        });
      }
      return items;
    }

    return [
      {
        label: t.tableKind === 'view' ? '打开视图' : '打开数据表',
        icon: <Table2 size={13} />,
        onClick: () => onOpenTableData(t.conn, t.database, t.tableName),
      },
      {
        label: '设计表结构 / 查看 DDL',
        icon: <Wrench size={13} />,
        onClick: () => onOpenTableDesigner(t.conn, t.database, t.tableName),
      },
      {
        label: '新建查询 (SELECT)',
        icon: <TerminalSquare size={13} />,
        onClick: () =>
          onNewSqlForConn(
            t.conn,
            t.database,
            `SELECT *\nFROM ${t.tableName}\nLIMIT 100;`,
          ),
      },
      {
        label: t.tableKind === 'view' ? '删除视图' : '删除数据表',
        icon: <Trash2 size={13} />,
        danger: true,
        dividerBefore: true,
        onClick: () => onDropTable(t.conn, t.database, t.tableName, t.tableKind),
      },
    ];
  }, [
    ctxMenu,
    trees,
    connectedIds,
    expandedConns,
    expandedDbs,
    onConnect,
    onSelectConnection,
    onNewDatabase,
    onDropDatabase,
    onDropTable,
    onLoadDatabaseTables,
    onNewSqlForConn,
    onRefreshTree,
    onDisconnect,
    onEditConnection,
    onDeleteConnection,
    onNewTable,
    onOpenTableData,
    onOpenTableDesigner,
  ]);

  const hasFilter = filter.trim().length > 0;

  return (
    <aside className="island-card w-[285px] shrink-0 flex flex-col min-h-0 overflow-hidden">
      <div className="p-3 border-b space-y-2.5" style={{ borderColor: 'var(--border-color)' }}>
        <div className="flex items-center justify-between">
          <span
            className="text-xs font-bold tracking-wider uppercase"
            style={{ color: 'var(--text-secondary)' }}
          >
            连接与对象树
          </span>
          <span className="mono-num text-xs" style={{ color: 'var(--text-muted)' }}>
            {connections.length} 连接
          </span>
        </div>

        <div className="relative">
          <input
            type="text"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="搜索连接、库、数据表..."
            className="input-ferro w-full pl-8"
          />
          <Search
            size={14}
            className="absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
            style={{ color: 'var(--text-muted)' }}
          />
        </div>
      </div>

      <div
        className="flex-1 overflow-y-auto nice-scroll p-2.5 space-y-4"
        onScroll={() => ctxMenu && setCtxMenu(null)}
      >
        {grouped.length === 0 && (
          <div className="p-6 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
            暂无匹配的连接或表对象
          </div>
        )}

        {grouped.map(([groupName, items]) => (
          <div key={groupName} className="space-y-1">
            <div
              className="px-2 text-xs font-bold uppercase tracking-wider"
              style={{ color: 'var(--text-muted)' }}
            >
              {groupName}
            </div>

            {items.map((conn) => {
              const isConnected = connectedIds.has(conn.id);
              const isConnecting = connectingId === conn.id;
              const isActive = activeConnId === conn.id;
              const isExpanded = hasFilter ? isConnected : expandedConns.has(conn.id);
              const tree = trees[conn.id];
              const q = filter.trim().toLowerCase();

              return (
                <div key={conn.id} className="space-y-1">
                  {/* Single-line clean connection row; click connects or expands/collapses; right-click opens menu */}
                  <div
                    data-ferro-ctx-target="true"
                    className="rounded-xl px-2 py-2 border transition cursor-pointer flex items-center justify-between gap-1.5"
                    style={{
                      background: isActive ? 'var(--surface-active)' : 'transparent',
                      borderColor: isActive ? 'var(--border-strong)' : 'transparent',
                    }}
                    title={`${conn.name}（点击展开/收起，右键查看更多操作）`}
                    onClick={() => {
                      if (!isConnected) {
                        onConnect(conn);
                      } else {
                        onSelectConnection(conn.id);
                        toggleConn(conn.id);
                      }
                    }}
                    onContextMenu={(e) => openContextMenu(e, { kind: 'connection', conn })}
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="shrink-0" style={{ color: 'var(--text-muted)' }}>
                        {isConnected && isExpanded ? (
                          <ChevronDown size={14} />
                        ) : (
                          <ChevronRight size={14} />
                        )}
                      </span>
                      <span
                        className={`led-dot ${
                          isConnecting
                            ? 'led-warn'
                            : isConnected
                              ? 'led-ok'
                              : 'opacity-30 bg-current'
                        }`}
                      />
                      <DriverBadge driver={conn.driver} />
                      <span className="text-xs font-semibold truncate">{conn.name}</span>
                    </div>

                    {conn.env === 'prod' && (
                      <span
                        className="font-mono text-xs px-1 rounded font-bold shrink-0"
                        style={{ background: 'var(--danger-soft)', color: 'var(--danger)' }}
                      >
                        PROD
                      </span>
                    )}
                  </div>

                  {/* Child databases & tables (collapsed when connection is collapsed) */}
                  {isConnected && isExpanded && tree && conn.driver !== 'redis' && (
                    <div
                      className="pl-3 ml-3 border-l space-y-1"
                      style={{ borderColor: 'var(--border-color)' }}
                    >
                      {tree.databases.map((db) => {
                        const dbKey = `${conn.id}:${db.name}`;
                        const isLoadingDb = loadingDbKeys.has(dbKey);
                        const dbMatches = db.name.toLowerCase().includes(q);
                        const connMatches = conn.name.toLowerCase().includes(q);
                        const matchingTables = hasFilter
                          ? db.tables.filter((t) => t.name.toLowerCase().includes(q))
                          : db.tables;
                        const isDbExpanded =
                          expandedDbs.has(dbKey) || (hasFilter && matchingTables.length > 0);
                        const tables =
                          hasFilter && !dbMatches && !connMatches ? matchingTables : db.tables;

                        if (hasFilter && !dbMatches && !connMatches && matchingTables.length === 0) {
                          return null;
                        }

                        return (
                          <div key={db.name} className="space-y-0.5">
                            <div
                              data-ferro-ctx-target="true"
                              className="flex items-center gap-1.5 px-1.5 py-1 rounded-lg text-xs font-semibold cursor-pointer hover:opacity-90"
                              style={{ color: 'var(--text-secondary)' }}
                              onClick={() => toggleDb(conn.id, db.name, db.tablesLoaded)}
                              onContextMenu={(e) =>
                                openContextMenu(e, { kind: 'database', conn, database: db.name })
                              }
                            >
                              {isLoadingDb ? (
                                <RefreshCw
                                  size={12}
                                  className="animate-spin shrink-0"
                                  style={{ color: 'var(--accent)' }}
                                />
                              ) : isDbExpanded ? (
                                <ChevronDown size={13} className="shrink-0" />
                              ) : (
                                <ChevronRight size={13} className="shrink-0" />
                              )}
                              <Database size={12} className="shrink-0" style={{ color: 'var(--accent)' }} />
                              <span className="truncate flex-1">{db.name}</span>
                              {db.tablesLoaded !== false && db.tables.length > 0 && (
                                <span className="mono-num text-[11px] opacity-55 shrink-0">
                                  {db.tables.length}
                                </span>
                              )}
                            </div>

                            {isDbExpanded && (
                              <div className="pl-3 space-y-0.5">
                                {isLoadingDb && tables.length === 0 ? (
                                  <div
                                    className="px-2 py-1 text-[11px]"
                                    style={{ color: 'var(--text-muted)' }}
                                  >
                                    加载表清单...
                                  </div>
                                ) : tables.length === 0 && db.tablesLoaded !== false ? (
                                  <div
                                    className="px-2 py-1 text-[11px]"
                                    style={{ color: 'var(--text-muted)' }}
                                  >
                                    暂无数据表
                                  </div>
                                ) : (
                                  tables.map((tbl) => (
                                    <div
                                      key={tbl.name}
                                      data-ferro-ctx-target="true"
                                      className="tree-row flex items-center justify-between gap-1 px-2 py-1 rounded-lg text-xs cursor-pointer transition"
                                      style={{ color: 'var(--text-secondary)' }}
                                      onClick={() => onOpenTableData(conn, db.name, tbl.name)}
                                      onContextMenu={(e) =>
                                        openContextMenu(e, {
                                          kind: 'table',
                                          conn,
                                          database: db.name,
                                          tableName: tbl.name,
                                          tableKind: tbl.kind === 'view' ? 'view' : 'table',
                                        })
                                      }
                                    >
                                      <div className="flex items-center gap-1.5 min-w-0">
                                        {tbl.kind === 'view' ? (
                                          <Eye size={13} style={{ color: 'var(--accent)' }} />
                                        ) : (
                                          <Table2 size={13} style={{ color: 'var(--text-muted)' }} />
                                        )}
                                        <span className="truncate font-medium">{tbl.name}</span>
                                      </div>
                                      {tbl.rowEstimate !== null && tbl.rowEstimate !== undefined && (
                                        <span className="mono-num text-xs opacity-65 shrink-0">
                                          {tbl.rowEstimate}
                                        </span>
                                      )}
                                    </div>
                                  ))
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {isConnected && isExpanded && conn.driver === 'redis' && (
                    <div
                      className="pl-3 ml-3 border-l text-xs"
                      style={{ borderColor: 'var(--border-color)', color: 'var(--accent)' }}
                    >
                      <div
                        className="px-2 py-1 rounded cursor-pointer"
                        style={{ background: 'var(--accent-soft)' }}
                        onClick={() => onConnect(conn)}
                      >
                        db0 · 打开键值与命令行
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ))}
      </div>

      <div
        className="px-3 py-2 border-t flex items-center justify-between text-xs"
        style={{ borderColor: 'var(--border-color)', color: 'var(--text-muted)' }}
      >
        <span className="flex items-center gap-1.5">
          <span className="led-dot led-ok" />
          <span>Rust 5 引擎内核</span>
        </span>
        <span className="mono-num">AES-256-GCM</span>
      </div>

      {/* Right-Click Context Menu Portal (inside .ferro-shell so theme CSS vars apply) */}
      {ctxMenu &&
        createPortal(
          <div
            className="fixed z-50 w-48 rounded-xl border p-1.5 shadow-2xl text-xs space-y-0.5"
            style={{
              left: ctxMenu.x,
              top: ctxMenu.y,
              background: 'var(--surface-elevated)',
              color: 'var(--text-primary)',
              borderColor: 'var(--border-strong)',
              boxShadow: '0 18px 40px -10px rgba(0, 0, 0, 0.55), var(--island-shadow)',
              backdropFilter: 'blur(20px)',
              WebkitBackdropFilter: 'blur(20px)',
            }}
            onClick={(e) => e.stopPropagation()}
            onContextMenu={(e) => e.preventDefault()}
          >
            {menuItems.map((item, idx) => (
              <React.Fragment key={idx}>
                {item.dividerBefore && (
                  <div
                    className="my-1 border-t"
                    style={{ borderColor: 'var(--border-color)' }}
                  />
                )}
                <button
                  type="button"
                  onClick={() => {
                    setCtxMenu(null);
                    item.onClick();
                  }}
                  className="w-full text-left px-2.5 py-1.5 rounded-lg flex items-center gap-2 cursor-pointer transition font-medium"
                  style={{
                    color: item.danger ? 'var(--danger)' : 'var(--text-primary)',
                    background: 'transparent',
                  }}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.background = item.danger
                      ? 'var(--danger-soft)'
                      : 'var(--surface-hover)';
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.background = 'transparent';
                  }}
                >
                  <span style={{ color: item.danger ? 'var(--danger)' : 'var(--text-secondary)' }}>
                    {item.icon}
                  </span>
                  <span>{item.label}</span>
                </button>
              </React.Fragment>
            ))}
          </div>,
          document.querySelector('.ferro-shell') ?? document.body,
        )}
    </aside>
  );
};
