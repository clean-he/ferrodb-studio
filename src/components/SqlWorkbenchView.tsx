import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
} from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { MSSQL, MySQL, PostgreSQL, SQLite, StandardSQL, sql } from '@codemirror/lang-sql';
import { HighlightStyle, bracketMatching, syntaxHighlighting } from '@codemirror/language';
import { EditorState, Compartment } from '@codemirror/state';
import {
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder,
} from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { Database, Download, Play, Sparkles, Trash2 } from 'lucide-react';
import { api } from '../api/tauri';
import { DriverBadge } from './DriverBadge';
import type {
  CapsuleMetrics,
  ConnectionConfig,
  ObjectTree,
  QueryHistoryEntry,
  QueryResult,
  ThemePolarity,
} from '../types/ferro';

interface SqlWorkbenchViewProps {
  tabId: string;
  conn: ConnectionConfig;
  connections: ConnectionConfig[];
  connectedIds: Set<string>;
  connectingId: string | null;
  database?: string;
  initialSql?: string;
  objectTree?: ObjectTree;
  polarity: ThemePolarity;
  onChangeTarget: (tabId: string, nextConnId: string, nextDatabase?: string) => void;
  onConnectConn: (conn: ConnectionConfig) => void;
  onMetricsChange: (tabId: string, metrics: CapsuleMetrics) => void;
  onOpenExportSql: (sqlText: string) => void;
  onNotify: (msg: string, isError?: boolean) => void;
}

const DARK_HIGHLIGHT = HighlightStyle.define([
  { tag: tags.keyword, color: '#7dd3fc', fontWeight: '700' },
  { tag: [tags.function(tags.variableName), tags.standard(tags.name)], color: '#67e8f9', fontWeight: '600' },
  { tag: tags.string, color: '#6ee7b7' },
  { tag: tags.number, color: '#f0abfc' },
  { tag: tags.comment, color: '#7688aa', fontStyle: 'italic' },
  { tag: tags.operator, color: '#93c5fd' },
  { tag: tags.punctuation, color: '#a8b8d8' },
]);

const LIGHT_HIGHLIGHT = HighlightStyle.define([
  { tag: tags.keyword, color: '#1d4ed8', fontWeight: '700' },
  { tag: [tags.function(tags.variableName), tags.standard(tags.name)], color: '#0284c7', fontWeight: '600' },
  { tag: tags.string, color: '#047857' },
  { tag: tags.number, color: '#9333ea' },
  { tag: tags.comment, color: '#64748b', fontStyle: 'italic' },
  { tag: tags.operator, color: '#2563eb' },
  { tag: tags.punctuation, color: '#475569' },
]);

function makeEditorTheme(polarity: ThemePolarity) {
  return EditorView.theme(
    {
      '&': {
        height: '100%',
        fontSize: '13px',
        fontFamily: 'var(--font-mono)',
        backgroundColor: 'transparent',
        color: 'var(--text-primary)',
      },
      '.cm-scroller': {
        overflow: 'auto',
        lineHeight: '1.6',
      },
      '.cm-content': {
        padding: '10px 0',
        caretColor: 'var(--accent)',
      },
      '.cm-gutters': {
        backgroundColor: 'var(--island-bg)',
        color: 'var(--text-muted)',
        borderRight: '1px solid var(--border-color)',
        minWidth: '42px',
      },
      '.cm-activeLine': {
        backgroundColor:
          polarity === 'dark' ? 'rgba(255,255,255,0.035)' : 'rgba(15,23,42,0.035)',
      },
      '.cm-activeLineGutter': {
        backgroundColor:
          polarity === 'dark' ? 'rgba(255,255,255,0.06)' : 'rgba(15,23,42,0.06)',
        color: 'var(--text-primary)',
      },
      '.cm-selectionBackground, ::selection': {
        backgroundColor: 'var(--accent-soft) !important',
      },
      '.cm-tooltip.cm-tooltip-autocomplete': {
        backgroundColor: 'var(--surface-elevated)',
        border: '1px solid var(--border-strong)',
        borderRadius: '10px',
        boxShadow: 'var(--island-shadow)',
        color: 'var(--text-primary)',
      },
      '.cm-tooltip-autocomplete ul li[aria-selected]': {
        backgroundColor: 'var(--accent-soft)',
        color: 'var(--text-primary)',
      },
    },
    { dark: polarity === 'dark' },
  );
}

export const SqlWorkbenchView: React.FC<SqlWorkbenchViewProps> = ({
  tabId,
  conn,
  connections,
  connectedIds,
  connectingId,
  database,
  initialSql,
  objectTree,
  polarity,
  onChangeTarget,
  onConnectConn,
  onMetricsChange,
  onOpenExportSql,
  onNotify,
}) => {
  const defaultQuery = useMemo(() => {
    if (initialSql) return initialSql;
    const firstTable = objectTree?.databases?.[0]?.tables?.[0]?.name;
    if (firstTable) {
      return `-- 按 Ctrl+Enter 运行选中或全部 SQL，支持表名/字段自动补全\nSELECT *\nFROM ${firstTable}\nLIMIT 50;`;
    }
    return `-- 按 Ctrl+Enter 运行 SQL\nSELECT 1 AS status;`;
  }, [initialSql, objectTree]);

  const [sqlText, setSqlText] = useState(defaultQuery);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<QueryResult | null>(null);
  const [messages, setMessages] = useState<string[]>([
    'SQL 工作台就绪 — 支持方言高亮、表名/字段自动补全与执行历史记录。',
  ]);
  const [historyList, setHistoryList] = useState<QueryHistoryEntry[]>([]);
  const [subTab, setSubTab] = useState<'results' | 'messages' | 'history'>('results');
  const [schemaMap, setSchemaMap] = useState<Record<string, string[]>>({});

  const editorHostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const themeCompartment = useRef(new Compartment());
  const sqlCompartment = useRef(new Compartment());
  const runRef = useRef<() => void>(() => {});

  // Load schema columns for autocomplete from object tree
  useEffect(() => {
    let cancelled = false;
    async function loadAutocompleteSchema() {
      const dbNode =
        objectTree?.databases.find((d) => d.name === database) ?? objectTree?.databases?.[0];
      if (!dbNode || dbNode.tables.length === 0) {
        if (!cancelled) setSchemaMap({});
        return;
      }
      const nextMap: Record<string, string[]> = {};
      const topTables = dbNode.tables.slice(0, 10);
      await Promise.all(
        topTables.map(async (t) => {
          try {
            const sch = await api.getTableSchema(conn.id, dbNode.name, t.name);
            nextMap[t.name] = sch.columns.map((c) => c.name);
          } catch {
            nextMap[t.name] = [];
          }
        }),
      );
      if (!cancelled) setSchemaMap(nextMap);
    }
    loadAutocompleteSchema();
    return () => {
      cancelled = true;
    };
  }, [conn.id, database, objectTree]);

  const refreshHistory = useCallback(async () => {
    try {
      const list = await api.getQueryHistory();
      setHistoryList(list);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    refreshHistory();
  }, [refreshHistory]);

  const runSql = useCallback(async () => {
    const view = viewRef.current;
    let queryToRun = view ? view.state.doc.toString() : sqlText;
    if (view) {
      const sel = view.state.selection.main;
      if (!sel.empty) {
        queryToRun = view.state.sliceDoc(sel.from, sel.to);
      }
    }
    if (!queryToRun.trim()) {
      onNotify('请输入要执行的 SQL 语句', true);
      return;
    }

    setRunning(true);
    try {
      const res = await api.executeSql({
        connectionId: conn.id,
        database,
        sql: queryToRun,
      });
      setResult(res);
      setMessages((prev) => [
        `[${new Date().toTimeString().slice(0, 8)}] [OK] ${res.message} · ${res.executionMs}ms`,
        ...prev,
      ]);
      setSubTab(res.columns.length > 0 ? 'results' : 'messages');
      await refreshHistory();
    } catch (err) {
      const errMsg = String(err);
      setMessages((prev) => [
        `[${new Date().toTimeString().slice(0, 8)}] [ERROR] ${errMsg}`,
        ...prev,
      ]);
      setSubTab('messages');
      onNotify(`SQL 执行失败: ${errMsg}`, true);
      await refreshHistory();
    } finally {
      setRunning(false);
    }
  }, [conn.id, database, sqlText, onNotify, refreshHistory]);

  runRef.current = runSql;

  const sqlDialect = useMemo(() => {
    switch (conn.driver) {
      case 'mysql':
        return MySQL;
      case 'postgres':
        return PostgreSQL;
      case 'sqlite':
        return SQLite;
      case 'mssql':
        return MSSQL;
      default:
        return StandardSQL;
    }
  }, [conn.driver]);

  // Initialize CodeMirror 6 once per tab mount
  useEffect(() => {
    if (!editorHostRef.current) return;

    const runKeymap = keymap.of([
      {
        key: 'Mod-Enter',
        run: () => {
          runRef.current();
          return true;
        },
      },
      ...closeBracketsKeymap,
      ...completionKeymap,
      ...defaultKeymap,
      ...historyKeymap,
      indentWithTab,
    ]);

    const state = EditorState.create({
      doc: sqlText,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        history(),
        bracketMatching(),
        closeBrackets(),
        autocompletion(),
        placeholder('在此编写 SQL 查询，Ctrl+Enter 运行选中语句或全部脚本...'),
        sqlCompartment.current.of(
          sql({
            dialect: sqlDialect,
            schema: schemaMap,
            upperCaseKeywords: true,
          }),
        ),
        themeCompartment.current.of([
          makeEditorTheme(polarity),
          syntaxHighlighting(polarity === 'dark' ? DARK_HIGHLIGHT : LIGHT_HIGHLIGHT),
        ]),
        runKeymap,
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            setSqlText(update.state.doc.toString());
          }
        }),
      ],
    });

    const view = new EditorView({
      state,
      parent: editorHostRef.current,
    });
    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Reconfigure theme dynamically when polarity changes
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: themeCompartment.current.reconfigure([
        makeEditorTheme(polarity),
        syntaxHighlighting(polarity === 'dark' ? DARK_HIGHLIGHT : LIGHT_HIGHLIGHT),
      ]),
    });
  }, [polarity]);

  // Reconfigure SQL schema & dialect dynamically
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: sqlCompartment.current.reconfigure(
        sql({
          dialect: sqlDialect,
          schema: schemaMap,
          upperCaseKeywords: true,
        }),
      ),
    });
  }, [sqlDialect, schemaMap]);

  useEffect(() => {
    onMetricsChange(tabId, {
      rowLabel: result ? `返回 ${result.rows.length} 行` : 'SQL 就绪',
      latencyMs: result?.executionMs ?? 0,
      statusText: result ? result.message : `${conn.name}${database ? ` / ${database}` : ''}`,
      pendingCount: 0,
    });
  }, [tabId, result, conn.name, database, onMetricsChange]);

  const setEditorDoc = (text: string) => {
    setSqlText(text);
    const view = viewRef.current;
    if (view) {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: text },
      });
    }
  };

  const formatBasicSql = () => {
    const kwRe =
      /\b(select|from|where|inner join|left join|right join|join|on|group by|order by|having|limit|offset|insert into|values|update|set|delete from|as|and|or|desc|asc)\b/gi;
    const formatted = sqlText
      .replace(kwRe, (m) => m.toUpperCase())
      .replace(/\s+(FROM|WHERE|GROUP BY|ORDER BY|HAVING|LIMIT)\b/g, '\n$1')
      .trim();
    setEditorDoc(formatted);
    onNotify('已完成 SQL 关键字大写与断行格式化');
  };

  const quickSnippets = useMemo(() => {
    const dbNode =
      objectTree?.databases.find((d) => d.name === database) ?? objectTree?.databases?.[0];
    const firstTbl = dbNode?.tables?.[0]?.name;
    if (!firstTbl) return [];
    return [
      {
        label: `查询 ${firstTbl}`,
        sql: `SELECT *\nFROM ${firstTbl}\nLIMIT 50;`,
      },
      {
        label: '行数统计',
        sql: `SELECT COUNT(*) AS total_rows\nFROM ${firstTbl};`,
      },
    ];
  }, [objectTree, database]);

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      {/* Toolbar */}
      <div
        className="px-4 py-2 border-b flex flex-wrap items-center justify-between gap-2"
        style={{ borderColor: 'var(--border-color)', background: 'var(--island-bg)' }}
      >
        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            disabled={running}
            onClick={runSql}
            className="btn-ferro btn-ferro-accent disabled:opacity-50"
          >
            <Play size={13} fill="currentColor" />
            <span>{running ? '执行中...' : '运行 (Ctrl+Enter)'}</span>
          </button>

          <button type="button" onClick={formatBasicSql} className="btn-ferro">
            <Sparkles size={13} />
            <span>格式化</span>
          </button>

          {result && result.rows.length > 0 && (
            <button
              type="button"
              onClick={() => onOpenExportSql(sqlText)}
              className="btn-ferro"
            >
              <Download size={13} />
              <span>导出结果</span>
            </button>
          )}

          <span className="w-px h-5 mx-0.5" style={{ background: 'var(--border-color)' }} />

          <div className="flex items-center gap-1.5 flex-wrap">
            <DriverBadge driver={conn.driver} />
            <select
              value={conn.id}
              onChange={(e) => onChangeTarget(tabId, e.target.value)}
              className="input-ferro py-1 text-xs max-w-[190px]"
              title="切换查询连接"
            >
              {connections.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                  {connectedIds.has(c.id) ? '' : ' (未连接)'}
                </option>
              ))}
            </select>

            {!connectedIds.has(conn.id) && (
              <button
                type="button"
                disabled={connectingId === conn.id}
                onClick={() => onConnectConn(conn)}
                className="btn-ferro disabled:opacity-50"
              >
                {connectingId === conn.id ? '连接中...' : '连接'}
              </button>
            )}

            {connectedIds.has(conn.id) && (objectTree?.databases?.length ?? 0) > 0 && (
              <div className="flex items-center gap-1.5">
                <Database size={13} className="shrink-0" style={{ color: 'var(--accent)' }} />
                <select
                  value={database ?? ''}
                  onChange={(e) => onChangeTarget(tabId, conn.id, e.target.value || undefined)}
                  className="input-ferro py-1 text-xs font-mono max-w-[180px]"
                  title="切换当前数据库"
                >
                  {!database && <option value="">选择数据库...</option>}
                  {objectTree?.databases.map((db) => (
                    <option key={db.name} value={db.name}>
                      {db.name}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          {quickSnippets.map((snip) => (
            <button
              key={snip.label}
              type="button"
              onClick={() => setEditorDoc(snip.sql)}
              className="btn-ferro"
            >
              {snip.label}
            </button>
          ))}
        </div>
      </div>

      {/* CodeMirror 6 Editor */}
      <div
        ref={editorHostRef}
        className="h-52 shrink-0 border-b overflow-hidden"
        style={{ borderColor: 'var(--border-color)' }}
      />

      {/* Result Sub-tabs */}
      <div
        className="px-4 py-1.5 border-b flex items-center justify-between text-xs"
        style={{ borderColor: 'var(--border-color)', background: 'var(--island-bg)' }}
      >
        <div className="flex items-center gap-4">
          <button
            type="button"
            onClick={() => setSubTab('results')}
            className="py-1 font-semibold border-b-2 cursor-pointer"
            style={{
              borderColor: subTab === 'results' ? 'var(--accent)' : 'transparent',
              color: subTab === 'results' ? 'var(--text-primary)' : 'var(--text-muted)',
            }}
          >
            结果集 ({result?.rows.length ?? 0})
          </button>
          <button
            type="button"
            onClick={() => setSubTab('messages')}
            className="py-1 font-semibold border-b-2 cursor-pointer"
            style={{
              borderColor: subTab === 'messages' ? 'var(--accent)' : 'transparent',
              color: subTab === 'messages' ? 'var(--text-primary)' : 'var(--text-muted)',
            }}
          >
            执行消息 ({messages.length})
          </button>
          <button
            type="button"
            onClick={() => setSubTab('history')}
            className="py-1 font-semibold border-b-2 cursor-pointer"
            style={{
              borderColor: subTab === 'history' ? 'var(--accent)' : 'transparent',
              color: subTab === 'history' ? 'var(--text-primary)' : 'var(--text-muted)',
            }}
          >
            执行历史 ({historyList.length})
          </button>
        </div>

        {result && (
          <span className="mono-num" style={{ color: 'var(--success)' }}>
            耗时 {result.executionMs}ms · {result.rows.length} 行
          </span>
        )}
      </div>

      {/* Output Pane */}
      {subTab === 'results' && (
        <div className="flex-1 overflow-auto nice-scroll workspace-capsule-pad">
          {result && result.columns.length > 0 ? (
            <table className="ferro-table">
              <thead>
                <tr>
                  <th style={{ width: 46, textAlign: 'center' }}>#</th>
                  {result.columns.map((c) => (
                    <th key={c.name}>
                      <span>{c.name}</span>{' '}
                      <span className="opacity-60 font-mono text-xs">{c.dataType}</span>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {result.rows.map((r, rIdx) => (
                  <tr key={rIdx}>
                    <td
                      className="mono-num text-center"
                      style={{ color: 'var(--text-muted)', background: 'var(--island-bg)' }}
                    >
                      {rIdx + 1}
                    </td>
                    {r.map((cell, cIdx) => (
                      <td
                        key={cIdx}
                        className={typeof cell === 'number' ? 'mono-num' : ''}
                        style={{ color: cell === null ? 'var(--text-muted)' : 'var(--text-primary)' }}
                      >
                        {cell === null
                          ? 'NULL'
                          : typeof cell === 'object'
                            ? JSON.stringify(cell)
                            : String(cell)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <div className="p-8 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
              {result ? result.message : '尚未运行查询，按 Ctrl+Enter 或点击「运行」开始执行'}
            </div>
          )}
        </div>
      )}

      {subTab === 'messages' && (
        <div className="flex-1 overflow-auto nice-scroll p-4 font-mono text-xs space-y-1.5 workspace-capsule-pad">
          {messages.map((m, i) => (
            <div
              key={i}
              style={{
                color: m.includes('[ERROR]')
                  ? 'var(--danger)'
                  : m.includes('[OK]')
                    ? 'var(--success)'
                    : 'var(--text-secondary)',
              }}
            >
              {m}
            </div>
          ))}
        </div>
      )}

      {subTab === 'history' && (
        <div className="flex-1 overflow-auto nice-scroll p-3 space-y-2 workspace-capsule-pad">
          <div className="flex justify-end">
            <button
              type="button"
              onClick={async () => {
                await api.clearQueryHistory();
                setHistoryList([]);
              }}
              className="btn-ferro"
            >
              <Trash2 size={12} />
              <span>清空历史</span>
            </button>
          </div>
          {historyList.map((h) => (
            <div
              key={h.id}
              onClick={() => setEditorDoc(h.sql)}
              className="p-2.5 rounded-xl border flex items-center justify-between gap-3 text-xs cursor-pointer transition hover:opacity-90"
              style={{ background: 'var(--island-bg)', borderColor: 'var(--border-color)' }}
              title="点击回填到编辑器"
            >
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-mono" style={{ color: 'var(--text-muted)' }}>
                    {h.executedAt.slice(11, 19)}
                  </span>
                  <span className="font-semibold" style={{ color: 'var(--accent)' }}>
                    {h.connectionName}
                  </span>
                  <span
                    className="px-1.5 rounded font-mono text-xs"
                    style={{
                      background: h.success ? 'var(--success-soft)' : 'var(--danger-soft)',
                      color: h.success ? 'var(--success)' : 'var(--danger)',
                    }}
                  >
                    {h.success ? `${h.rowCount} 行` : '失败'}
                  </span>
                </div>
                <div className="font-mono truncate">{h.sql}</div>
              </div>
              <span className="mono-num shrink-0" style={{ color: 'var(--text-secondary)' }}>
                {h.executionMs}ms
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
