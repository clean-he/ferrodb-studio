import React, { useCallback, useEffect, useState } from 'react';
import { Copy, Play, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { api } from '../api/tauri';
import type {
  CapsuleMetrics,
  ColumnDef,
  ConnectionConfig,
  IndexDef,
} from '../types/ferro';

interface TableDesignerViewProps {
  tabId: string;
  conn: ConnectionConfig;
  database?: string;
  tableName: string;
  isNewTable?: boolean;
  onMetricsChange: (tabId: string, metrics: CapsuleMetrics) => void;
  onTableCreatedOrAltered: (newTableName: string) => void;
  onRequestProdConfirm: (ddlSql: string, onConfirm: () => Promise<void>) => void;
  onNotify: (msg: string, isError?: boolean) => void;
}

const DEFAULT_TYPES: Record<string, string[]> = {
  sqlite: ['INTEGER', 'TEXT', 'REAL', 'BLOB', 'NUMERIC', 'DATETIME'],
  mysql: ['BIGINT', 'INT', 'VARCHAR', 'TEXT', 'DECIMAL', 'DATETIME', 'JSON', 'TINYINT'],
  postgres: ['BIGINT', 'INT4', 'VARCHAR', 'TEXT', 'NUMERIC', 'TIMESTAMPTZ', 'JSONB', 'UUID', 'BOOL'],
  mssql: ['BIGINT', 'INT', 'NVARCHAR', 'VARCHAR', 'DECIMAL', 'DATETIME2', 'BIT', 'UNIQUEIDENTIFIER'],
};

export const TableDesignerView: React.FC<TableDesignerViewProps> = ({
  tabId,
  conn,
  database,
  tableName,
  isNewTable = false,
  onMetricsChange,
  onTableCreatedOrAltered,
  onRequestProdConfirm,
  onNotify,
}) => {
  const [subTab, setSubTab] = useState<'columns' | 'indexes'>('columns');
  const [editingTableName, setEditingTableName] = useState(
    isNewTable ? 'new_table' : tableName,
  );
  const [origColumns, setOrigColumns] = useState<ColumnDef[]>([]);
  const [columns, setColumns] = useState<ColumnDef[]>([]);
  const [origIndexes, setOrigIndexes] = useState<IndexDef[]>([]);
  const [indexes, setIndexes] = useState<IndexDef[]>([]);
  const [ddlPreview, setDdlPreview] = useState('');
  const [loading, setLoading] = useState(false);

  const loadSchema = useCallback(async () => {
    if (isNewTable) {
      const starter: ColumnDef[] = [
        {
          name: 'id',
          dataType: conn.driver === 'sqlite' ? 'INTEGER' : 'BIGINT',
          length: null,
          nullable: false,
          isPrimaryKey: true,
          defaultValue: conn.driver === 'sqlite' ? 'AUTOINCREMENT' : null,
          comment: '主键ID',
        },
        {
          name: 'name',
          dataType: conn.driver === 'sqlite' ? 'TEXT' : 'VARCHAR',
          length: conn.driver === 'sqlite' ? null : '128',
          nullable: false,
          isPrimaryKey: false,
          defaultValue: null,
          comment: '名称',
        },
      ];
      setOrigColumns([]);
      setColumns(starter);
      setOrigIndexes([]);
      setIndexes([]);
      return;
    }

    setLoading(true);
    try {
      const sch = await api.getTableSchema(conn.id, database, tableName);
      setOrigColumns(sch.columns);
      setColumns(sch.columns.map((c) => ({ ...c })));
      setOrigIndexes(sch.indexes);
      setIndexes(sch.indexes.map((i) => ({ ...i, columns: [...i.columns] })));
    } catch (err) {
      onNotify(`加载表结构失败: ${String(err)}`, true);
    } finally {
      setLoading(false);
    }
  }, [conn.id, conn.driver, database, tableName, isNewTable, onNotify]);

  useEffect(() => {
    loadSchema();
  }, [loadSchema]);

  useEffect(() => {
    let cancelled = false;
    api
      .generateDdlPreview({
        driver: conn.driver,
        database,
        tableName: editingTableName || 'new_table',
        isNewTable,
        originalColumns: origColumns,
        desiredColumns: columns,
        originalIndexes: origIndexes,
        desiredIndexes: indexes,
      })
      .then((sql) => {
        if (!cancelled) setDdlPreview(sql);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [
    conn.driver,
    database,
    editingTableName,
    isNewTable,
    origColumns,
    columns,
    origIndexes,
    indexes,
  ]);

  useEffect(() => {
    onMetricsChange(tabId, {
      rowLabel: `${columns.length} 字段 · ${indexes.length} 索引`,
      latencyMs: 0,
      statusText: isNewTable ? `新建表: ${editingTableName}` : `设计: ${tableName}`,
      pendingCount: 0,
    });
  }, [tabId, columns.length, indexes.length, isNewTable, editingTableName, tableName, onMetricsChange]);

  const typeOptions = DEFAULT_TYPES[conn.driver] ?? DEFAULT_TYPES.mysql;

  const updateCol = (idx: number, patch: Partial<ColumnDef>) => {
    setColumns((prev) => prev.map((c, i) => (i === idx ? { ...c, ...patch } : c)));
  };

  const addColumn = () => {
    setColumns((prev) => [
      ...prev,
      {
        name: `col_${prev.length + 1}`,
        dataType: typeOptions[1] ?? 'VARCHAR',
        length: conn.driver === 'sqlite' ? null : '64',
        nullable: true,
        isPrimaryKey: false,
        defaultValue: null,
        comment: null,
      },
    ]);
  };

  const addIndex = () => {
    const firstCol = columns[0]?.name ?? 'id';
    setIndexes((prev) => [
      ...prev,
      {
        name: `idx_${editingTableName}_${prev.length + 1}`,
        columns: [firstCol],
        isUnique: false,
        method: 'BTREE',
      },
    ]);
  };

  const executeApplyDdl = async () => {
    if (!ddlPreview.trim() || ddlPreview.trim().startsWith('-- 暂无结构变更')) {
      onNotify('当前没有检测到需要执行的 DDL 变更');
      return;
    }
    try {
      await api.applyDdl({
        connectionId: conn.id,
        database,
        ddlSql: ddlPreview,
      });
      onNotify(`DDL 执行成功 (${editingTableName})`);
      onTableCreatedOrAltered(editingTableName);
      if (!isNewTable) await loadSchema();
    } catch (err) {
      onNotify(`DDL 执行失败: ${String(err)}`, true);
    }
  };

  const handleApplyClick = () => {
    if (conn.env === 'prod') {
      onRequestProdConfirm(ddlPreview, executeApplyDdl);
    } else {
      executeApplyDdl();
    }
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      {/* Toolbar */}
      <div
        className="px-4 py-2.5 border-b flex flex-wrap items-center justify-between gap-2"
        style={{ borderColor: 'var(--border-color)', background: 'var(--island-bg)' }}
      >
        <div className="flex items-center gap-2 flex-wrap">
          {isNewTable && (
            <label className="flex items-center gap-2 text-xs">
              <span style={{ color: 'var(--text-secondary)' }}>表名:</span>
              <input
                type="text"
                value={editingTableName}
                onChange={(e) => setEditingTableName(e.target.value)}
                className="input-ferro font-mono font-semibold w-44"
              />
            </label>
          )}
          <button
            type="button"
            onClick={() => setSubTab('columns')}
            className={`btn-ferro ${subTab === 'columns' ? 'btn-ferro-accent' : ''}`}
          >
            字段结构 ({columns.length})
          </button>
          <button
            type="button"
            onClick={() => setSubTab('indexes')}
            className={`btn-ferro ${subTab === 'indexes' ? 'btn-ferro-accent' : ''}`}
          >
            索引管理 ({indexes.length})
          </button>
        </div>

        <div className="flex items-center gap-2">
          {subTab === 'columns' ? (
            <button type="button" onClick={addColumn} className="btn-ferro">
              <Plus size={13} />
              <span>添加字段</span>
            </button>
          ) : (
            <button type="button" onClick={addIndex} className="btn-ferro">
              <Plus size={13} />
              <span>新建索引</span>
            </button>
          )}

          {!isNewTable && (
            <button type="button" onClick={loadSchema} className="btn-ferro">
              <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
              <span>重新加载</span>
            </button>
          )}

          <button type="button" onClick={handleApplyClick} className="btn-ferro btn-ferro-accent">
            <Play size={13} />
            <span>{isNewTable ? '创建数据表' : '应用结构变更'}</span>
          </button>
        </div>
      </div>

      {/* Editor Tables */}
      <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
        {subTab === 'columns' ? (
          <div className="flex-1 overflow-auto nice-scroll border-b" style={{ borderColor: 'var(--border-color)' }}>
            <table className="ferro-table">
              <thead>
                <tr>
                  <th>字段名</th>
                  <th>数据类型</th>
                  <th>长度/精度</th>
                  <th>允许 NULL</th>
                  <th>主键</th>
                  <th>默认值</th>
                  <th>注释</th>
                  <th style={{ width: 54 }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {columns.map((col, idx) => (
                  <tr key={idx}>
                    <td>
                      <input
                        type="text"
                        value={col.name}
                        onChange={(e) => updateCol(idx, { name: e.target.value })}
                        className="input-ferro font-mono w-36 py-1"
                      />
                    </td>
                    <td>
                      <input
                        list={`types-${conn.driver}`}
                        value={col.dataType}
                        onChange={(e) => updateCol(idx, { dataType: e.target.value.toUpperCase() })}
                        className="input-ferro font-mono w-32 py-1"
                      />
                    </td>
                    <td>
                      <input
                        type="text"
                        value={col.length ?? ''}
                        placeholder="如 128"
                        onChange={(e) => updateCol(idx, { length: e.target.value || null })}
                        className="input-ferro font-mono w-24 py-1"
                      />
                    </td>
                    <td className="text-center">
                      <input
                        type="checkbox"
                        checked={col.nullable}
                        onChange={(e) => updateCol(idx, { nullable: e.target.checked })}
                        className="cursor-pointer"
                      />
                    </td>
                    <td className="text-center">
                      <input
                        type="checkbox"
                        checked={col.isPrimaryKey}
                        onChange={(e) => updateCol(idx, { isPrimaryKey: e.target.checked })}
                        className="cursor-pointer"
                      />
                    </td>
                    <td>
                      <input
                        type="text"
                        value={col.defaultValue ?? ''}
                        placeholder="默认值"
                        onChange={(e) => updateCol(idx, { defaultValue: e.target.value || null })}
                        className="input-ferro font-mono w-28 py-1"
                      />
                    </td>
                    <td>
                      <input
                        type="text"
                        value={col.comment ?? ''}
                        placeholder="字段备注"
                        onChange={(e) => updateCol(idx, { comment: e.target.value || null })}
                        className="input-ferro w-36 py-1"
                      />
                    </td>
                    <td className="text-center">
                      <button
                        type="button"
                        onClick={() => setColumns((prev) => prev.filter((_, i) => i !== idx))}
                        className="p-1 rounded cursor-pointer"
                        style={{ color: 'var(--danger)' }}
                        title="删除字段"
                      >
                        <Trash2 size={14} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <datalist id={`types-${conn.driver}`}>
              {typeOptions.map((t) => (
                <option key={t} value={t} />
              ))}
            </datalist>
          </div>
        ) : (
          <div className="flex-1 overflow-auto nice-scroll border-b" style={{ borderColor: 'var(--border-color)' }}>
            <table className="ferro-table">
              <thead>
                <tr>
                  <th>索引名</th>
                  <th>包含字段 (逗号分隔)</th>
                  <th>唯一索引</th>
                  <th>方法</th>
                  <th style={{ width: 54 }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {indexes.map((ix, idx) => (
                  <tr key={idx}>
                    <td>
                      <input
                        type="text"
                        value={ix.name}
                        onChange={(e) =>
                          setIndexes((prev) =>
                            prev.map((x, i) => (i === idx ? { ...x, name: e.target.value } : x)),
                          )
                        }
                        className="input-ferro font-mono w-48 py-1"
                      />
                    </td>
                    <td>
                      <input
                        type="text"
                        value={ix.columns.join(', ')}
                        onChange={(e) =>
                          setIndexes((prev) =>
                            prev.map((x, i) =>
                              i === idx
                                ? {
                                    ...x,
                                    columns: e.target.value
                                      .split(',')
                                      .map((s) => s.trim())
                                      .filter(Boolean),
                                  }
                                : x,
                            ),
                          )
                        }
                        className="input-ferro font-mono w-56 py-1"
                      />
                    </td>
                    <td className="text-center">
                      <input
                        type="checkbox"
                        checked={ix.isUnique}
                        onChange={(e) =>
                          setIndexes((prev) =>
                            prev.map((x, i) => (i === idx ? { ...x, isUnique: e.target.checked } : x)),
                          )
                        }
                        className="cursor-pointer"
                      />
                    </td>
                    <td className="font-mono">{ix.method}</td>
                    <td className="text-center">
                      <button
                        type="button"
                        onClick={() => setIndexes((prev) => prev.filter((_, i) => i !== idx))}
                        className="p-1 rounded cursor-pointer"
                        style={{ color: 'var(--danger)' }}
                      >
                        <Trash2 size={14} />
                      </button>
                    </td>
                  </tr>
                ))}
                {indexes.length === 0 && (
                  <tr>
                    <td colSpan={5} className="text-center py-8" style={{ color: 'var(--text-muted)' }}>
                      暂无索引，点击右上角「新建索引」添加
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* Live DDL Preview */}
        <div
          className="h-48 shrink-0 flex flex-col workspace-capsule-pad"
          style={{ background: 'var(--island-bg)' }}
        >
          <div
            className="px-4 py-1.5 border-b flex items-center justify-between text-xs"
            style={{ borderColor: 'var(--border-color)' }}
          >
            <span className="font-semibold">
              实时 DDL 预览 ({conn.driver.toUpperCase()} 方言)
            </span>
            <button
              type="button"
              onClick={() => {
                navigator.clipboard?.writeText(ddlPreview);
                onNotify('DDL 已复制到剪贴板');
              }}
              className="btn-ferro"
            >
              <Copy size={12} />
              <span>复制 DDL</span>
            </button>
          </div>
          <pre
            className="flex-1 overflow-auto nice-scroll p-3 m-0 font-mono text-xs leading-5"
            style={{ background: 'var(--surface-bg)', color: 'var(--text-primary)' }}
          >
            {ddlPreview}
          </pre>
        </div>
      </div>
    </div>
  );
};
