/**
 * AtFileMenu — 输入 @ 后的工作区文件/文件夹补全弹层。
 * 与 SlashMenu 同一视觉语言：底部悬浮、键盘上下选择、Enter/Tab 确认。
 */

import type { FsNode } from '@shared/ipc';
import { File, Folder } from 'lucide-react';

import { useT } from '../i18n';
import { BrandSpinner } from './brand';

interface Props {
  query: string;
  items: FsNode[];
  active: number;
  loading: boolean;
  onActiveChange: (index: number) => void;
  onPick: (node: FsNode) => void;
}

export default function AtFileMenu({ query, items, active, loading, onActiveChange, onPick }: Props): JSX.Element {
  const t = useT();
  return (
    <div className="absolute bottom-full left-0 right-0 z-30 mb-2 overflow-hidden rounded-[20px] border border-line/70 bg-bg-input shadow-lg">
      <div className="flex items-center gap-2 border-b border-line px-3 py-1.5 text-[10.5px] text-ink-faint">
        <span className="font-mono text-accent">@{query || '*'}</span>
        <span className="min-w-0 flex-1 truncate">{t('atFilesHint')}</span>
      </div>
      <div className="no-scrollbar max-h-60 overflow-y-auto py-1">
        {loading && items.length === 0 ? (
          <div className="flex items-center justify-center gap-2 px-3 py-4 text-[11px] text-ink-faint">
            <BrandSpinner size={12} color="var(--accent)" /> {t('atFilesLoading')}
          </div>
        ) : items.length === 0 ? (
          <div className="px-3 py-3 text-[11px] text-ink-faint">{t('atFilesEmpty')}</div>
        ) : (
          items.map((node, i) => (
            <button
              key={node.path}
              data-idx={i}
              onMouseEnter={() => onActiveChange(i)}
              onClick={() => onPick(node)}
              className={`flex w-full items-center gap-2.5 px-3 py-1.5 text-left transition ${i === active ? 'bg-bg-hover' : ''}`}
            >
              <span className="shrink-0 text-ink-faint">
                {node.dir ? <Folder size={14} /> : <File size={14} />}
              </span>
              <span className="min-w-0 flex-1 truncate text-ui text-ink">{node.name}</span>
              {node.dir && <span className="shrink-0 text-[10px] text-ink-faint">{t('atFolder')}</span>}
              <span className="max-w-[45%] shrink-0 truncate text-[10.5px] text-ink-faint" title={node.path}>
                {node.path}
              </span>
            </button>
          ))
        )}
      </div>
      <div className="border-t border-line px-3 py-1 text-[10.5px] text-ink-faint">{t('atFilesFooter')}</div>
    </div>
  );
}
