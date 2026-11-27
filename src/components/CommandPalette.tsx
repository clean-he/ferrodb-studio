import React, { useMemo, useState } from 'react';
import { Search } from 'lucide-react';

export interface PaletteCommand {
  id: string;
  label: string;
  group: string;
  action: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  commands: PaletteCommand[];
  onClose: () => void;
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({ open, commands, onClose }) => {
  const [query, setQuery] = useState('');

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return commands;
    return commands.filter(
      (c) => c.label.toLowerCase().includes(q) || c.group.toLowerCase().includes(q),
    );
  }, [commands, query]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-20 p-4"
      style={{ background: 'rgba(5, 8, 16, 0.56)', backdropFilter: 'blur(6px)' }}
      onClick={onClose}
    >
      <div
        className="island-card w-full max-w-xl overflow-hidden"
        style={{ background: 'var(--surface-elevated)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="p-3 border-b flex items-center gap-2.5"
          style={{ borderColor: 'var(--border-color)' }}
        >
          <Search size={16} style={{ color: 'var(--accent)' }} />
          <input
            autoFocus
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') onClose();
              else if (e.key === 'Enter' && filtered[0]) {
                filtered[0].action();
                setQuery('');
                onClose();
              }
            }}
            placeholder="搜索连接、数据表、切换明暗主题、新建查询..."
            className="flex-1 bg-transparent border-0 outline-none text-sm"
            style={{ color: 'var(--text-primary)' }}
          />
          <button type="button" onClick={onClose} className="btn-ferro">
            ESC
          </button>
        </div>

        <div className="max-h-80 overflow-y-auto nice-scroll p-2 space-y-1">
          {filtered.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                item.action();
                setQuery('');
                onClose();
              }}
              className="w-full text-left px-3 py-2 rounded-xl flex items-center justify-between gap-2 text-xs cursor-pointer transition hover:opacity-90"
              style={{ color: 'var(--text-primary)', background: 'transparent' }}
              onMouseEnter={(e) => {
                e.currentTarget.style.background = 'var(--surface-hover)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.background = 'transparent';
              }}
            >
              <span>{item.label}</span>
              <span
                className="font-mono px-1.5 py-0.5 rounded"
                style={{ background: 'var(--island-bg)', color: 'var(--text-muted)' }}
              >
                {item.group}
              </span>
            </button>
          ))}
          {filtered.length === 0 && (
            <div className="p-6 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
              没有匹配的命令
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
