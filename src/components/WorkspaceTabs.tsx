import React from 'react';
import { Layers, Plus, Table2, TerminalSquare, Wrench, X } from 'lucide-react';
import type { WorkspaceTab } from '../types/ferro';

interface WorkspaceTabsProps {
  tabs: WorkspaceTab[];
  activeTabId: string | null;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onNewQueryTab: () => void;
}

export const WorkspaceTabs: React.FC<WorkspaceTabsProps> = ({
  tabs,
  activeTabId,
  onSelectTab,
  onCloseTab,
  onNewQueryTab,
}) => {
  const iconForKind = (kind: WorkspaceTab['kind']) => {
    switch (kind) {
      case 'data':
        return <Table2 size={14} />;
      case 'sql':
        return <TerminalSquare size={14} />;
      case 'designer':
        return <Wrench size={14} />;
      case 'redis':
        return <Layers size={14} />;
    }
  };

  return (
    <div
      className="px-3 border-b flex items-center justify-between gap-2 shrink-0"
      style={{ borderColor: 'var(--border-color)', background: 'var(--island-bg)' }}
    >
      <div
        className="flex items-center gap-1 flex-1 min-w-0 overflow-x-auto overflow-y-hidden tab-scroll"
        onWheel={(e) => {
          if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
            e.currentTarget.scrollLeft += e.deltaY;
          }
        }}
      >
        {tabs.map((tab) => {
          const isActive = tab.id === activeTabId;
          return (
            <div
              key={tab.id}
              onClick={() => onSelectTab(tab.id)}
              className={`tab-item group ${isActive ? 'active' : ''}`}
            >
              <span style={{ color: isActive ? 'var(--accent)' : 'var(--text-muted)' }}>
                {iconForKind(tab.kind)}
              </span>
              <span className="max-w-[180px] truncate">{tab.title}</span>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onCloseTab(tab.id);
                }}
                className="p-0.5 rounded opacity-60 hover:opacity-100 cursor-pointer"
                title="关闭标签页"
              >
                <X size={12} />
              </button>
            </div>
          );
        })}
      </div>

      <button
        type="button"
        onClick={onNewQueryTab}
        className="p-1.5 rounded-lg cursor-pointer shrink-0 transition"
        style={{ color: 'var(--text-secondary)' }}
        title="新建 SQL 查询标签"
      >
        <Plus size={15} />
      </button>
    </div>
  );
};
