import React from 'react';
import { ArrowUpRight, Search, TerminalSquare } from 'lucide-react';
import type { CapsuleMetrics } from '../types/ferro';

interface ExecutionCapsuleProps {
  metrics: CapsuleMetrics;
  onOpenSql: () => void;
  onOpenCommandPalette: () => void;
}

export const ExecutionCapsule: React.FC<ExecutionCapsuleProps> = ({
  metrics,
  onOpenSql,
  onOpenCommandPalette,
}) => {
  return (
    <div className="execution-capsule">
      <span className="flex items-center gap-1.5 font-semibold">
        <span className="led-dot led-ok" />
        <span className="mono-num">{metrics.rowLabel}</span>
      </span>

      <span style={{ color: 'var(--border-strong)' }}>|</span>

      <span className="mono-num font-semibold" style={{ color: 'var(--success)' }}>
        {metrics.latencyMs}ms
      </span>

      <span className="hidden md:inline truncate max-w-[190px]" style={{ color: 'var(--text-muted)' }}>
        {metrics.statusText}
      </span>

      {metrics.pendingCount > 0 && (
        <button
          type="button"
          onClick={metrics.onPreviewPending}
          className="px-2.5 py-0.5 rounded-full text-xs font-semibold cursor-pointer inline-flex items-center gap-1"
          style={{ background: 'var(--warning-soft)', color: 'var(--warning)' }}
        >
          <span>待提交 {metrics.pendingCount} 处</span>
          <ArrowUpRight size={12} />
        </button>
      )}

      <button
        type="button"
        onClick={onOpenSql}
        className="px-2.5 py-1 rounded-full text-xs font-semibold cursor-pointer inline-flex items-center gap-1"
        style={{ background: 'var(--accent)', color: 'var(--accent-contrast)' }}
      >
        <TerminalSquare size={12} />
        <span>SQL 工作台</span>
      </button>

      <button
        type="button"
        onClick={onOpenCommandPalette}
        className="px-2.5 py-1 rounded-full text-xs font-semibold cursor-pointer border inline-flex items-center gap-1"
        style={{ borderColor: 'var(--border-color)', background: 'var(--surface-hover)' }}
      >
        <Search size={12} />
        <span>Ctrl+K</span>
      </button>
    </div>
  );
};
