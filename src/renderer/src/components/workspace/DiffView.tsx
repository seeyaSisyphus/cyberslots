/**
 * DiffView — before/after 行级对照（见同类 StructuredDiff：
 * LCS 回溯出增/删/上下文行，红/绿着色的统一 diff）。数据来自主进程
 * ChangeTracker 的编辑前基线 vs 当前磁盘内容。超大文件降级为纯统计。
 *
 * 聚焦渲染（codex「N unmodified lines」样式）：foldRows 把行序列折成
 * hunk（改动块 + 上下 3 行）与 gap（未改动区），gap 默认折叠为可展开
 * 灰条，大文件不再整文件平铺；打开后滚动定位到第一个改动块。
 * 头部「查看完整文件」复用 chatStore.requestFilePreview 链路（切文件
 * tab + 打开预览，WorkspacePanel 消费信号后自动关掉本 diff）。
 */

import { useEffect, useRef, useState } from 'react';
import { ChevronRight, FileCode, RotateCcw, X } from 'lucide-react';

import type { SessionChangeDiff } from '@shared/ipc';
import { BrandHero } from '../brand';
import { FileLabel } from '../changedFilePath';
import { useChatStore } from '../../store/chatStore';
import { useT } from '../../i18n';
import { buildRows, foldRows, type Row } from './diffRows';

export default function DiffView({
  sessionId,
  path,
  nonce,
  canRevert = true,
  root,
  showRootName,
  onClose,
  onRevert,
}: {
  sessionId: string;
  path: string;
  nonce: number;
  /** 已接受文件只读查看 diff，隐藏回退按钮。 */
  canRevert?: boolean;
  /** 归属 workspace 根 — header 目录前缀口径与 ChangesList 一致。 */
  root: string;
  /** 多根 workspace：目录前缀补 root 名。 */
  showRootName?: boolean;
  onClose: () => void;
  onRevert: () => void;
}): JSX.Element {
  const t = useT();
  const [data, setData] = useState<SessionChangeDiff | null>(null);
  // 展开的 gap 段（按段下标记）；数据重取后重置回折叠态。
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
  const bodyRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let alive = true;
    void window.cyberslots.sessionChangesDiff(sessionId, path).then((d) => {
      if (alive) {
        setData(d);
        setExpanded(new Set());
      }
    });
    return () => {
      alive = false;
    };
  }, [sessionId, path, nonce]);

  const name = path.split(/[\\/]/).pop() ?? path;
  const rows = data ? buildRows(data.before, data.after) : null;
  const segments = rows ? foldRows(rows) : null;
  const adds = rows?.reduce((n, r) => n + (r.t === 'add' ? 1 : 0), 0) ?? 0;
  const dels = rows?.reduce((n, r) => n + (r.t === 'del' ? 1 : 0), 0) ?? 0;
  const firstHunkIdx = segments?.findIndex((s) => s.t === 'hunk') ?? -1;

  // 打开（或重取）后滚动定位到第一个改动块；展开/收起 gap 不触发（data 未变）。
  useEffect(() => {
    if (!data) return;
    bodyRef.current?.querySelector('[data-first-hunk]')?.scrollIntoView({ block: 'nearest' });
  }, [data]);

  const toggleGap = (idx: number): void =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2">
        {/* 文件名恒完整从左起：截断只发生在弱化目录前缀（与 ChangesList 同组件同口径） */}
        <span className="min-w-0 flex-1 text-ui font-medium">
          <FileLabel path={path} name={name} root={root} showRootName={showRootName} />
        </span>
        <span className="font-mono text-[11px] text-ok">+{adds}</span>
        <span className="font-mono text-[11px] text-err">-{dels}</span>
        {/* 查看完整文件：切文件 tab 预览（deleted 文件磁盘上不存在，无此入口） */}
        {data !== null && data.after !== null && (
          <button
            title={t('diffOpenFullFile')}
            onClick={() => useChatStore.getState().requestFilePreview(sessionId, path)}
            className="rounded-md p-1 text-ink-faint transition hover:bg-bg-active hover:text-ink"
          >
            <FileCode size={13} />
          </button>
        )}
        {canRevert && (
          <button
            title={t('wsRevertFileTitle')}
            onClick={onRevert}
            className="rounded-md p-1 text-ink-faint transition hover:bg-bg-active hover:text-err"
          >
            <RotateCcw size={13} />
          </button>
        )}
        <button title={t('close')} onClick={onClose} className="rounded-md p-1 text-ink-faint transition hover:bg-bg-active hover:text-ink">
          <X size={14} />
        </button>
      </div>
      <div ref={bodyRef} className="min-h-0 flex-1 overflow-auto font-mono text-[11.5px] leading-5">
        {segments === null ? (
          <div className="flex flex-col items-center justify-center gap-2 px-3 py-8 text-ink-faint">
            {/* 面板内容区级等待按规范用 BrandHero */}
            <BrandHero size={48} />
            {t('loading')}
          </div>
        ) : segments.length === 0 ? (
          <div className="px-3 py-8 text-center text-ink-faint">{t('diffNoChange')}</div>
        ) : (
          segments.map((seg, si) =>
            seg.t === 'hunk' ? (
              <div key={si} {...(si === firstHunkIdx ? { 'data-first-hunk': true } : {})}>
                {seg.rows.map((r, ri) => (
                  <DiffRow key={ri} row={r} />
                ))}
              </div>
            ) : (
              <div key={si}>
                <button
                  onClick={() => toggleGap(si)}
                  className="flex w-full items-center gap-1 bg-bg-hover/50 px-2 py-0.5 text-left text-ink-faint transition hover:bg-bg-hover hover:text-ink-soft"
                >
                  <ChevronRight size={11} className={`shrink-0 transition-transform ${expanded.has(si) ? 'rotate-90' : ''}`} />
                  {t('diffUnmodifiedLines', { n: seg.rows.length })}
                </button>
                {expanded.has(si) && seg.rows.map((r, ri) => <DiffRow key={ri} row={r} />)}
              </div>
            ),
          )
        )}
      </div>
    </div>
  );
}

function DiffRow({ row: r }: { row: Row }): JSX.Element {
  return (
    <div className={`flex whitespace-pre-wrap px-2 ${r.t === 'add' ? 'bg-ok/10' : r.t === 'del' ? 'bg-err/10' : ''}`}>
      <span className="w-9 shrink-0 select-none pr-2 text-right text-ink-faint/70">{r.oldN ?? ''}</span>
      <span className="w-9 shrink-0 select-none pr-2 text-right text-ink-faint/70">{r.newN ?? ''}</span>
      <span className={`w-3 shrink-0 select-none ${r.t === 'add' ? 'text-ok' : r.t === 'del' ? 'text-err' : 'text-transparent'}`}>
        {r.t === 'add' ? '+' : r.t === 'del' ? '-' : ' '}
      </span>
      <span className="min-w-0 flex-1 break-all">{r.text || ' '}</span>
    </div>
  );
}
