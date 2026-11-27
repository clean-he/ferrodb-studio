import React, { useEffect, useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';

interface ConfirmProdModalProps {
  open: boolean;
  isProd: boolean;
  sqlPreview: string;
  title?: string;
  danger?: boolean;
  requiredWord?: string;
  confirmLabel?: string;
  confirmPrompt?: string;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}

export const ConfirmProdModal: React.FC<ConfirmProdModalProps> = ({
  open,
  isProd,
  sqlPreview,
  title,
  danger = false,
  requiredWord,
  confirmLabel,
  confirmPrompt,
  onClose,
  onConfirm,
}) => {
  const [confirmWord, setConfirmWord] = useState('');
  const [running, setRunning] = useState(false);

  useEffect(() => {
    setConfirmWord('');
  }, [open, requiredWord]);

  if (!open) return null;

  const effectiveDanger = danger || isProd;
  const expectedWord = requiredWord ?? (isProd ? 'PROD' : null);
  const canConfirm =
    !expectedWord ||
    (requiredWord
      ? confirmWord.trim() === requiredWord
      : confirmWord.trim().toUpperCase() === 'PROD');

  const handleConfirm = async () => {
    if (!canConfirm) return;
    setRunning(true);
    try {
      await onConfirm();
      setConfirmWord('');
      onClose();
    } finally {
      setRunning(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'rgba(5, 8, 16, 0.62)', backdropFilter: 'blur(6px)' }}
      onClick={onClose}
    >
      <div
        className="island-card w-full max-w-xl overflow-hidden"
        style={{ background: 'var(--surface-elevated)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="px-5 py-3.5 border-b flex items-center justify-between"
          style={{
            borderColor: 'var(--border-color)',
            background: effectiveDanger ? 'var(--danger-soft)' : 'transparent',
          }}
        >
          <div
            className="flex items-center gap-2 font-bold text-sm"
            style={{ color: effectiveDanger ? 'var(--danger)' : 'var(--text-primary)' }}
          >
            {effectiveDanger && <AlertTriangle size={16} />}
            <span>{title ?? (isProd ? '生产环境写入保护 · 请二次确认' : '预览即将执行的 SQL 语句')}</span>
          </div>
          <button type="button" onClick={onClose} className="btn-ferro">
            <X size={14} />
          </button>
        </div>

        <div className="p-5 space-y-4 text-xs">
          {isProd && requiredWord && (
            <div
              className="px-3 py-2 rounded-xl border font-semibold"
              style={{
                background: 'var(--danger-soft)',
                borderColor: 'var(--danger)',
                color: 'var(--danger)',
              }}
            >
              当前连接为生产环境 (PROD)，请确认以下高危 DDL 语句影响范围。
            </div>
          )}

          <pre
            className="p-3 rounded-xl border font-mono leading-6 max-h-60 overflow-auto m-0"
            style={{ background: 'var(--surface-bg)', borderColor: 'var(--border-color)' }}
          >
            {sqlPreview}
          </pre>

          {expectedWord && (
            <label className="block space-y-1.5">
              <span className="font-semibold" style={{ color: 'var(--danger)' }}>
                {confirmPrompt ?? '请输入 PROD 确认向生产数据库提交上述变更：'}
              </span>
              <input
                autoFocus
                type="text"
                value={confirmWord}
                onChange={(e) => setConfirmWord(e.target.value)}
                placeholder={requiredWord ? `输入 ${requiredWord}` : '输入 PROD'}
                className="input-ferro w-full font-mono"
              />
            </label>
          )}

          <div className="flex justify-end gap-2">
            <button type="button" onClick={onClose} className="btn-ferro">
              取消
            </button>
            <button
              type="button"
              disabled={!canConfirm || running}
              onClick={handleConfirm}
              className={
                danger
                  ? 'btn-ferro disabled:opacity-40 disabled:cursor-not-allowed'
                  : 'btn-ferro btn-ferro-accent disabled:opacity-40 disabled:cursor-not-allowed'
              }
              style={
                danger
                  ? {
                      background: 'var(--danger)',
                      borderColor: 'var(--danger)',
                      color: '#ffffff',
                    }
                  : undefined
              }
            >
              {running ? '执行中...' : confirmLabel ?? '确认执行'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
