import React, { useEffect, useState } from 'react';
import { Download, Upload, X } from 'lucide-react';
import { api } from '../api/tauri';
import type { ConnectionConfig, ObjectTree, TransferFormat } from '../types/ferro';

interface ImportExportModalProps {
  open: boolean;
  initialMode: 'export' | 'import';
  conn: ConnectionConfig | null;
  objectTree?: ObjectTree;
  defaultTable?: string;
  defaultSql?: string;
  onClose: () => void;
  onNotify: (msg: string, isError?: boolean) => void;
  onCompleted: () => void;
}

export const ImportExportModal: React.FC<ImportExportModalProps> = ({
  open,
  initialMode,
  conn,
  objectTree,
  defaultTable,
  defaultSql,
  onClose,
  onNotify,
  onCompleted,
}) => {
  const [mode, setMode] = useState<'export' | 'import'>(initialMode);
  const [format, setFormat] = useState<TransferFormat>('csv');
  const [selectedTable, setSelectedTable] = useState(
    defaultTable || objectTree?.databases?.[0]?.tables?.[0]?.name || '',
  );
  const [customSql, setCustomSql] = useState(defaultSql || '');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setMode(initialMode);
    setSelectedTable(defaultTable || objectTree?.databases?.[0]?.tables?.[0]?.name || '');
    setCustomSql(defaultSql || '');
  }, [open, initialMode, defaultTable, defaultSql, objectTree]);

  if (!open || !conn) return null;

  const tables = objectTree?.databases?.[0]?.tables ?? [];
  const dbName = objectTree?.databases?.[0]?.name;

  const handleRunExport = async () => {
    const ext = format;
    const targetName = selectedTable || 'query_export';
    const outPath = await api.pickSaveFile('选择导出保存位置', `${targetName}.${ext}`, [
      { name: ext.toUpperCase(), extensions: [ext] },
    ]);
    if (!outPath) return;

    setBusy(true);
    try {
      const res = await api.exportData({
        connectionId: conn.id,
        database: dbName,
        tableName: customSql.trim() ? undefined : selectedTable,
        customSql: customSql.trim() || undefined,
        format,
        outputPath: outPath,
      });
      onNotify(`导出完成 · 共 ${res.rowsExported} 行 → ${res.outputPath}`);
      onClose();
    } catch (err) {
      onNotify(`导出失败: ${String(err)}`, true);
    } finally {
      setBusy(false);
    }
  };

  const handleRunImport = async () => {
    const inPath = await api.pickOpenFile('选择要导入的数据文件', [
      { name: format.toUpperCase(), extensions: [format] },
    ]);
    if (!inPath) return;

    setBusy(true);
    try {
      const res = await api.importData({
        connectionId: conn.id,
        database: dbName,
        tableName: format === 'sql' ? undefined : selectedTable,
        format,
        inputPath: inPath,
      });
      onNotify(`${res.message} · 耗时 ${res.executionMs}ms`);
      onCompleted();
      onClose();
    } catch (err) {
      onNotify(`导入失败: ${String(err)}`, true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'rgba(5, 8, 16, 0.58)', backdropFilter: 'blur(6px)' }}
      onClick={onClose}
    >
      <div
        className="island-card w-full max-w-lg overflow-hidden"
        style={{ background: 'var(--surface-elevated)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="px-5 py-3.5 border-b flex items-center justify-between"
          style={{ borderColor: 'var(--border-color)' }}
        >
          <span className="text-sm font-bold">数据导入与导出 ({conn.name})</span>
          <button type="button" onClick={onClose} className="btn-ferro">
            <X size={14} />
            <span>关闭</span>
          </button>
        </div>

        <div className="p-5 space-y-4 text-xs">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setMode('export')}
              className={`btn-ferro ${mode === 'export' ? 'btn-ferro-accent' : ''}`}
            >
              <Download size={13} />
              <span>导出数据</span>
            </button>
            <button
              type="button"
              onClick={() => setMode('import')}
              className={`btn-ferro ${mode === 'import' ? 'btn-ferro-accent' : ''}`}
            >
              <Upload size={13} />
              <span>导入数据</span>
            </button>
          </div>

          <div className="space-y-1.5">
            <div className="font-semibold" style={{ color: 'var(--text-secondary)' }}>
              文件格式
            </div>
            <div className="flex items-center gap-2">
              {(
                [
                  ['csv', 'CSV (.csv)'],
                  ['json', 'JSON (.json)'],
                  ['sql', 'SQL 脚本 (.sql)'],
                ] as const
              ).map(([fmt, label]) => (
                <button
                  key={fmt}
                  type="button"
                  onClick={() => setFormat(fmt)}
                  className={`btn-ferro ${format === fmt ? 'btn-ferro-accent' : ''}`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {!(mode === 'import' && format === 'sql') && (
            <label className="block space-y-1">
              <span style={{ color: 'var(--text-secondary)' }}>目标数据表</span>
              <select
                value={selectedTable}
                onChange={(e) => setSelectedTable(e.target.value)}
                className="input-ferro w-full font-mono"
              >
                {tables.map((t) => (
                  <option key={t.name} value={t.name}>
                    {t.name}
                  </option>
                ))}
              </select>
            </label>
          )}

          {mode === 'export' && (
            <label className="block space-y-1">
              <span style={{ color: 'var(--text-secondary)' }}>
                自定义导出 SQL（留空则导出整张表）
              </span>
              <textarea
                rows={3}
                value={customSql}
                onChange={(e) => setCustomSql(e.target.value)}
                placeholder="例如：SELECT * FROM orders WHERE status = 'PAID';"
                className="input-ferro w-full font-mono"
              />
            </label>
          )}

          <div className="pt-2 flex justify-end gap-2">
            <button type="button" onClick={onClose} className="btn-ferro">
              取消
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={mode === 'export' ? handleRunExport : handleRunImport}
              className="btn-ferro btn-ferro-accent"
            >
              {busy
                ? '处理中...'
                : mode === 'export'
                  ? '选择保存位置并导出'
                  : '选择文件并导入'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
