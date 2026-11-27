import React, { useCallback, useEffect, useState } from 'react';
import { Plus, RefreshCw, Save, Trash2 } from 'lucide-react';
import { api } from '../api/tauri';
import type {
  CapsuleMetrics,
  ConnectionConfig,
  RedisKeyDetail,
  RedisKeyItem,
} from '../types/ferro';

interface RedisBrowserViewProps {
  tabId: string;
  conn: ConnectionConfig;
  onMetricsChange: (tabId: string, metrics: CapsuleMetrics) => void;
  onNotify: (msg: string, isError?: boolean) => void;
}

export const RedisBrowserView: React.FC<RedisBrowserViewProps> = ({
  tabId,
  conn,
  onMetricsChange,
  onNotify,
}) => {
  const [pattern, setPattern] = useState('*');
  const [keys, setKeys] = useState<RedisKeyItem[]>([]);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [detail, setDetail] = useState<RedisKeyDetail | null>(null);
  const [editStringVal, setEditStringVal] = useState('');
  const [editTtl, setEditTtl] = useState('');
  const [cliInput, setCliInput] = useState('');
  const [cliLogs, setCliLogs] = useState<{ cmd: string; out: string; ms: number }[]>([]);
  const [loading, setLoading] = useState(false);

  // New key inline form
  const [showNewKey, setShowNewKey] = useState(false);
  const [newKeyName, setNewKeyName] = useState('');
  const [newKeyVal, setNewKeyVal] = useState('');
  const [newKeyTtl, setNewKeyTtl] = useState('');

  const scanKeys = useCallback(async () => {
    setLoading(true);
    try {
      const list = await api.redisScanKeys(conn.id, pattern || '*', 150);
      setKeys(list);
      if (list.length > 0 && !selectedKey) {
        setSelectedKey(list[0].key);
      }
    } catch (err) {
      onNotify(`Redis SCAN 失败: ${String(err)}`, true);
    } finally {
      setLoading(false);
    }
  }, [conn.id, pattern, selectedKey, onNotify]);

  useEffect(() => {
    scanKeys();
  }, [scanKeys]);

  const loadKeyDetail = useCallback(
    async (key: string) => {
      try {
        const d = await api.redisGetKey(conn.id, key);
        setDetail(d);
        setEditStringVal(
          typeof d.value === 'string' ? d.value : JSON.stringify(d.value, null, 2),
        );
        setEditTtl(d.ttl > 0 ? String(d.ttl) : '');
      } catch (err) {
        onNotify(`读取 Key "${key}" 失败: ${String(err)}`, true);
      }
    },
    [conn.id, onNotify],
  );

  useEffect(() => {
    if (selectedKey) loadKeyDetail(selectedKey);
    else setDetail(null);
  }, [selectedKey, loadKeyDetail]);

  useEffect(() => {
    onMetricsChange(tabId, {
      rowLabel: `${keys.length} Keys`,
      latencyMs: cliLogs[cliLogs.length - 1]?.ms ?? 0,
      statusText: detail ? `${detail.keyType} · ${detail.key}` : 'Redis 就绪',
      pendingCount: 0,
    });
  }, [tabId, keys.length, detail, cliLogs, onMetricsChange]);

  const handleSaveStringKey = async () => {
    if (!detail) return;
    try {
      const ttlNum = editTtl.trim() ? Number(editTtl) : null;
      await api.redisSetKey(conn.id, detail.key, editStringVal, ttlNum);
      onNotify(`已更新 Key "${detail.key}"`);
      await loadKeyDetail(detail.key);
      await scanKeys();
    } catch (err) {
      onNotify(`保存失败: ${String(err)}`, true);
    }
  };

  const handleDeleteKey = async (key: string) => {
    try {
      await api.redisDeleteKey(conn.id, key);
      onNotify(`已删除 Key "${key}"`);
      setSelectedKey(null);
      await scanKeys();
    } catch (err) {
      onNotify(`删除失败: ${String(err)}`, true);
    }
  };

  const handleCreateKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newKeyName.trim()) return;
    try {
      const ttl = newKeyTtl.trim() ? Number(newKeyTtl) : null;
      await api.redisSetKey(conn.id, newKeyName.trim(), newKeyVal, ttl);
      setShowNewKey(false);
      setSelectedKey(newKeyName.trim());
      setNewKeyName('');
      setNewKeyVal('');
      setNewKeyTtl('');
      onNotify('新建 Redis String Key 成功');
      await scanKeys();
    } catch (err) {
      onNotify(`新建失败: ${String(err)}`, true);
    }
  };

  const handleRunCli = async (e: React.FormEvent) => {
    e.preventDefault();
    const cmd = cliInput.trim();
    if (!cmd) return;
    setCliInput('');
    try {
      const res = await api.redisExecCommand(conn.id, cmd);
      setCliLogs((prev) => [...prev, { cmd, out: res.output, ms: res.executionMs }]);
    } catch (err) {
      setCliLogs((prev) => [...prev, { cmd, out: `ERR: ${String(err)}`, ms: 0 }]);
    }
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      {/* Toolbar */}
      <div
        className="px-4 py-2.5 border-b flex flex-wrap items-center justify-between gap-2"
        style={{ borderColor: 'var(--border-color)', background: 'var(--island-bg)' }}
      >
        <div className="flex items-center gap-2">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              scanKeys();
            }}
            className="flex items-center gap-2"
          >
            <input
              type="text"
              value={pattern}
              onChange={(e) => setPattern(e.target.value)}
              placeholder="SCAN 匹配模式 (如 user:*)..."
              className="input-ferro font-mono w-56"
            />
            <button type="submit" className="btn-ferro">
              <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
              <span>SCAN 扫描</span>
            </button>
          </form>
        </div>

        <button
          type="button"
          onClick={() => setShowNewKey((v) => !v)}
          className="btn-ferro btn-ferro-accent"
        >
          <Plus size={13} />
          <span>新建 Key</span>
        </button>
      </div>

      {showNewKey && (
        <form
          onSubmit={handleCreateKey}
          className="px-4 py-2.5 border-b flex flex-wrap items-center gap-2 text-xs"
          style={{ borderColor: 'var(--border-color)', background: 'var(--accent-soft)' }}
        >
          <input
            type="text"
            value={newKeyName}
            onChange={(e) => setNewKeyName(e.target.value)}
            placeholder="Key 名称"
            className="input-ferro font-mono w-44"
          />
          <input
            type="text"
            value={newKeyVal}
            onChange={(e) => setNewKeyVal(e.target.value)}
            placeholder="String 值"
            className="input-ferro font-mono flex-1 min-w-[160px]"
          />
          <input
            type="text"
            value={newKeyTtl}
            onChange={(e) => setNewKeyTtl(e.target.value)}
            placeholder="TTL(秒,可留空)"
            className="input-ferro font-mono w-32"
          />
          <button type="submit" className="btn-ferro btn-ferro-accent">
            保存
          </button>
        </form>
      )}

      {/* Split Pane */}
      <div className="flex-1 min-h-0 flex flex-col md:flex-row">
        <div
          className="w-full md:w-72 border-b md:border-b-0 md:border-r overflow-y-auto nice-scroll p-2.5 space-y-1.5"
          style={{ borderColor: 'var(--border-color)', background: 'var(--island-bg)' }}
        >
          {keys.map((k) => {
            const active = selectedKey === k.key;
            return (
              <button
                key={k.key}
                type="button"
                onClick={() => setSelectedKey(k.key)}
                className="w-full text-left p-2 rounded-xl border cursor-pointer transition text-xs space-y-1"
                style={{
                  background: active ? 'var(--accent-soft)' : 'var(--surface-bg)',
                  borderColor: active ? 'var(--accent)' : 'var(--border-color)',
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono font-semibold truncate">{k.key}</span>
                  <span
                    className="font-mono text-xs px-1.5 rounded"
                    style={{ background: 'var(--island-bg)', color: 'var(--accent)' }}
                  >
                    {k.keyType}
                  </span>
                </div>
                <div className="font-mono text-xs" style={{ color: 'var(--text-muted)' }}>
                  TTL: {k.ttl < 0 ? 'PERSIST' : `${k.ttl}s`}
                </div>
              </button>
            );
          })}
          {keys.length === 0 && (
            <div className="p-6 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
              未扫描到匹配的 Key
            </div>
          )}
        </div>

        <div className="flex-1 min-w-0 flex flex-col">
          {detail ? (
            <>
              <div
                className="p-3 border-b flex flex-wrap items-center justify-between gap-2"
                style={{ borderColor: 'var(--border-color)' }}
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span
                    className="font-mono text-xs font-bold px-2 py-0.5 rounded"
                    style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                  >
                    {detail.keyType}
                  </span>
                  <span className="font-mono text-xs font-bold truncate">{detail.key}</span>
                </div>

                <div className="flex items-center gap-2">
                  {detail.keyType === 'STRING' && (
                    <>
                      <input
                        type="text"
                        value={editTtl}
                        onChange={(e) => setEditTtl(e.target.value)}
                        placeholder="TTL(s)"
                        className="input-ferro font-mono w-20 py-1"
                      />
                      <button type="button" onClick={handleSaveStringKey} className="btn-ferro">
                        <Save size={12} />
                        <span>保存值</span>
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    onClick={() => handleDeleteKey(detail.key)}
                    className="btn-ferro"
                    style={{ color: 'var(--danger)' }}
                  >
                    <Trash2 size={12} />
                    <span>删除</span>
                  </button>
                </div>
              </div>

              {detail.keyType === 'STRING' ? (
                <textarea
                  value={editStringVal}
                  onChange={(e) => setEditStringVal(e.target.value)}
                  className="flex-1 p-4 font-mono text-xs outline-none resize-none bg-transparent"
                  style={{ color: 'var(--text-primary)' }}
                />
              ) : (
                <pre className="flex-1 overflow-auto nice-scroll p-4 m-0 font-mono text-xs leading-6">
                  {editStringVal}
                </pre>
              )}
            </>
          ) : (
            <div
              className="flex-1 flex items-center justify-center text-xs"
              style={{ color: 'var(--text-muted)' }}
            >
              请从左侧选择一个 Key 查看或编辑内容
            </div>
          )}

          {/* Live Redis CLI */}
          <div
            className="border-t p-3 space-y-2 workspace-capsule-pad"
            style={{ borderColor: 'var(--border-color)', background: 'var(--island-bg)' }}
          >
            <div
              className="h-28 overflow-y-auto nice-scroll font-mono text-xs p-2.5 rounded-xl border space-y-1.5"
              style={{ background: 'var(--surface-bg)', borderColor: 'var(--border-color)' }}
            >
              {cliLogs.length === 0 ? (
                <div style={{ color: 'var(--text-muted)' }}>
                  // 实时 Redis 命令终端 — 可输入 PING, DBSIZE, INFO server, KEYS *
                </div>
              ) : (
                cliLogs.map((entry, idx) => (
                  <div key={idx}>
                    <div style={{ color: 'var(--accent)' }}>redis&gt; {entry.cmd}</div>
                    <pre className="m-0 whitespace-pre-wrap">{entry.out}</pre>
                  </div>
                ))
              )}
            </div>
            <form onSubmit={handleRunCli} className="flex items-center gap-2">
              <span className="font-mono text-xs font-bold" style={{ color: 'var(--accent)' }}>
                redis&gt;
              </span>
              <input
                type="text"
                value={cliInput}
                onChange={(e) => setCliInput(e.target.value)}
                placeholder="输入 Redis 命令并回车执行..."
                className="input-ferro flex-1 font-mono"
              />
              <button type="submit" className="btn-ferro btn-ferro-accent">
                执行
              </button>
            </form>
          </div>
        </div>
      </div>
    </div>
  );
};
