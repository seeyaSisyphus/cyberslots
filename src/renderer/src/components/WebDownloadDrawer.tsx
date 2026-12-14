/**
 * WebDownloadDrawer — 网页面板底部下载抽屉（内置浏览器的下载 UI）。
 *
 * 核心契约与设计：
 *  1. **布局行保证网页不黑屏**：插在占位 div 之下，占位 div 自动收缩高度，
 *     ResizeObserver 实时上报新 bounds 给 WebContentsView，使网页画面完全保持显示（边下边看）。
 *  2. **优雅现代样式**：
 *     - 顶部微妙可拖动手柄（高度记忆与可用高度上限夹紧）；
 *     - 头部展示「近期的下载记录」、任务计数、打开下载文件夹与清空记录入口；
 *     - 每行搭载专属文件类型图标（FileIcon）、下载进度条与人性化相对时间（如 3.0 MB · 2 分钟前）；
 *     - 点击已完成行直接调用主进程打开文件，hover 浮现快捷动作胶囊（打开/文件夹/暂停/继续/重试/移除）。
 *  3. **明细 SSOT 在主进程**：本组件渲染 chatStore 镜像；打开即拉快照并 markRead 清徽标；可见即已读。
 *  4. **路径不出主进程**：条目不含绝对落盘路径，操作只传 id，由主进程查表执行。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Ban,
  Check,
  Download,
  ExternalLink,
  FolderOpen,
  Pause,
  Trash2,
  TriangleAlert,
  X,
} from 'lucide-react';

import { fmtBytes, timeAgoHuman, type RelTimeKey } from '@shared/format';
import { stripIpcError } from '@shared/ipcError';
import type { WebDownloadCmd, WebDownloadItem } from '@shared/webBrowser';
import { useChatStore } from '../store/chatStore';
import {
  ensureSessionCoordination,
  ensureSessionMemory,
  isSessionMemoryDeleted,
  peekSessionMemory,
} from '../store/rightPanelMemoryStore';
import { useScrollPositionRestore } from '../hooks/useScrollPositionRestore';
import { showToast } from '../store/toastStore';
import { useT } from '../i18n';
import { rlog } from '../log/logger';
import { useResizableDrawerHeight } from '../hooks/useResizableDrawerHeight';
import FileIcon from './workspace/fileIcons';
import { Tip } from './Tip';
import { IconButton } from './IconButton';

const DRAWER_H_DEF = 240;

/** 进度百分比：totalBytes 未知（服务端未给 Content-Length）返回 null = 不确定态。 */
function percentOf(item: WebDownloadItem): number | null {
  if (item.totalBytes <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((item.receivedBytes / item.totalBytes) * 100)));
}

type NoteKey = 'webDownloadFileGone' | 'webDownloadRetryFailed';

/** 单条下载行（五态：进行中 / 已暂停 / 已完成 / 已取消 / 中断）。 */
function DownloadRow({ sessionId, item }: { sessionId: string; item: WebDownloadItem }): JSX.Element {
  const t = useT();
  const [note, setNote] = useState<NoteKey | null>(null);
  const noteTimer = useRef<NodeJS.Timeout | null>(null);
  const pct = percentOf(item);

  useEffect(() => () => {
    clearTimeout(noteTimer.current ?? undefined);
  }, []);

  const act = useCallback(
    (cmd: WebDownloadCmd, failKey: NoteKey) => {
      void window.cyberslots
        .webDownloadCmd(sessionId, item.id, cmd)
        .then((ok) => {
          if (ok) return;
          setNote(failKey);
          clearTimeout(noteTimer.current ?? undefined);
          noteTimer.current = setTimeout(() => setNote(null), 2400);
        })
        .catch(() => undefined);
    },
    [sessionId, item.id],
  );

  const actionBtn =
    'rounded-md border border-line bg-bg px-2 py-0.5 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-ink active:scale-95';
  const size = item.totalBytes > 0 ? `${fmtBytes(item.receivedBytes)} / ${fmtBytes(item.totalBytes)}` : fmtBytes(item.receivedBytes);

  return (
    <div
      className={`group/dl relative flex items-center gap-2.5 rounded-xl border border-transparent px-2.5 py-2 transition ${
        item.state === 'completed' ? 'cursor-pointer hover:border-line/50 hover:bg-bg-hover' : 'hover:bg-bg-hover/80'
      }`}
      onClick={() => {
        if (item.state === 'completed') {
          act('open', 'webDownloadFileGone');
        }
      }}
    >
      {/* 左侧：文件类型大图标（IDE 品牌图标）+ 右下角状态微徽章 */}
      <div className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-line/50 bg-bg shadow-xs">
        <FileIcon name={item.filename} size={20} />
        {item.state === 'progressing' && (
          <span className="absolute -bottom-1 -right-1 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-accent text-white shadow-xs">
            <Download size={8} strokeWidth={2.5} />
          </span>
        )}
        {item.state === 'paused' && (
          <span className="absolute -bottom-1 -right-1 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-ink-faint text-white shadow-xs">
            <Pause size={8} strokeWidth={2.5} />
          </span>
        )}
        {item.state === 'interrupted' && (
          <span className="absolute -bottom-1 -right-1 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-err text-white shadow-xs">
            <TriangleAlert size={8} strokeWidth={2.5} />
          </span>
        )}
        {item.state === 'cancelled' && (
          <span className="absolute -bottom-1 -right-1 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-ink-faint text-white shadow-xs">
            <Ban size={8} strokeWidth={2.5} />
          </span>
        )}
        {item.state === 'completed' && (
          <span className="absolute -bottom-1 -right-1 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-ok text-white shadow-xs">
            <Check size={8} strokeWidth={2.5} />
          </span>
        )}
      </div>

      {/* 中间：文件名、状态信息与进度条 */}
      <div className="min-w-0 flex-1">
        <div className="truncate text-[12.5px] font-medium leading-[18px] text-ink" title={item.filename}>
          {item.filename}
        </div>
        <div className={`mt-0.5 truncate text-[11px] leading-4 ${item.state === 'interrupted' ? 'text-err' : 'text-ink-faint'}`}>
          {item.state === 'progressing' && `${size}${pct !== null ? ` · ${pct}%` : ` · ${item.host}`}`}
          {item.state === 'paused' && `${fmtBytes(item.receivedBytes)} · ${t('webDownloadPaused')}`}
          {item.state === 'completed' && `${fmtBytes(item.receivedBytes)} · ${timeAgoHuman(item.endedAt ?? item.startedAt, t as (k: RelTimeKey, p?: { n: number }) => string)}`}
          {item.state === 'cancelled' && `${fmtBytes(item.receivedBytes)} · ${t('webDownloadCancelled')}`}
          {item.state === 'interrupted' && `${item.host} · ${t('webDownloadInterrupted')}`}
        </div>
        {item.state === 'progressing' && (
          <div className="mt-1 flex items-center gap-1.5">
            <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-bg">
              <div
                className={`h-full rounded-full transition-all duration-150 ${pct === null ? 'w-[40%] bg-accent/40' : 'bg-accent'}`}
                style={pct === null ? undefined : { width: `${pct}%` }}
              />
            </div>
            {pct !== null && <span className="shrink-0 text-[10px] tabular-nums font-mono text-ink-faint">{pct}%</span>}
          </div>
        )}
        {note && <div className="mt-0.5 text-[11px] leading-4 text-err">{t(note)}</div>}
      </div>

      {/* 右侧：动作按钮组（hover 显示，中断态常驻） */}
      <div
        className={`flex shrink-0 items-center gap-1 transition ${
          item.state === 'interrupted' ? 'opacity-100' : 'opacity-0 group-hover/dl:opacity-100'
        }`}
        onClick={(e) => e.stopPropagation()}
      >
        {item.state === 'progressing' && item.resumable && (
          <button className={actionBtn} onClick={() => act('pause', 'webDownloadFileGone')}>{t('webDownloadPause')}</button>
        )}
        {item.state === 'paused' && (
          <button className={actionBtn} onClick={() => act('resume', 'webDownloadFileGone')}>{t('webDownloadResume')}</button>
        )}
        {(item.state === 'progressing' || item.state === 'paused') && (
          <button className={actionBtn} onClick={() => act('cancel', 'webDownloadFileGone')}>{t('webDownloadCancel')}</button>
        )}
        {item.state === 'completed' && (
          <>
            <button className={actionBtn} onClick={() => act('open', 'webDownloadFileGone')}>{t('webDownloadOpen')}</button>
            <Tip content={t('webDownloadReveal')}>
              <button className={actionBtn} onClick={() => act('reveal', 'webDownloadFileGone')}>{t('webDownloadFolder')}</button>
            </Tip>
          </>
        )}
        {(item.state === 'interrupted' || item.state === 'cancelled') && (
          <button className={actionBtn} onClick={() => act('retry', 'webDownloadRetryFailed')}>{t('webDownloadRetry')}</button>
        )}
        {item.state !== 'progressing' && item.state !== 'paused' && (
          <Tip content={t('webDownloadRemoveHint')}>
            <button className={`${actionBtn} hover:text-err`} onClick={() => act('remove', 'webDownloadFileGone')}>{t('webDownloadRemove')}</button>
          </Tip>
        )}
      </div>
    </div>
  );
}

export default function WebDownloadDrawer({
  sessionId,
  onClose,
}: {
  sessionId: string;
  onClose: () => void;
}): JSX.Element {
  const t = useT();
  const items = useChatStore((s) => s.webDownloads[sessionId]) ?? [];
  const setWebDownloads = useChatStore((s) => s.setWebDownloads);
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const { renderHeight, dragHandleProps } = useResizableDrawerHeight({
    rootRef,
    preferenceId: 'webDownloadDrawerHeight',
    defaultHeight: DRAWER_H_DEF,
    minHeight: 180,
    maxHeight: 600,
  });

  // 打开即标记已读（清工具条徽标）→ 再拉权威快照（downloadSnapshotGen 防旧请求跨会话写回）
  useEffect(() => {
    let alive = true;
    const coord = ensureSessionCoordination(sessionId);
    const snapGen = coord ? ++coord.webSession.downloadSnapshotGen : 0;
    void (async () => {
      await window.cyberslots.webDownloadMarkRead(sessionId).catch(() => undefined);
      const list = await window.cyberslots.webDownloadSnapshot(sessionId).catch(() => null);
      if (isSessionMemoryDeleted(sessionId)) return;
      if (coord && coord.webSession.downloadSnapshotGen !== snapGen) return;
      if (alive && list) setWebDownloads(sessionId, list);
    })();
    return () => { alive = false; };
  }, [sessionId, setWebDownloads]);

  const savedDlScroll = peekSessionMemory(sessionId)?.web.session.downloadDrawer.scrollTop ?? null;
  const listScroll = useScrollPositionRestore({
    enabled: items.length > 0,
    restoreKey: sessionId,
    scrollRef: listRef,
    savedPosition: savedDlScroll !== null ? { top: savedDlScroll } : null,
    defaultPosition: { top: 0 },
    onSave: (pos) => {
      const m = ensureSessionMemory(sessionId);
      if (m) m.web.session.downloadDrawer.scrollTop = pos.top;
    },
  });

  // 抽屉开着时新到的终态条目同样算「已看到」
  const hasUnreadItem = items.some((d) => d.unread);
  useEffect(() => {
    if (!hasUnreadItem) return;
    void window.cyberslots
      .webDownloadMarkRead(sessionId)
      .then(() => {
        const cur = useChatStore.getState().webDownloads[sessionId] ?? [];
        setWebDownloads(sessionId, cur.map((d) => (d.unread ? { ...d, unread: false } : d)));
      })
      .catch(() => undefined);
  }, [hasUnreadItem, sessionId, setWebDownloads]);

  const clearDone = useCallback(() => {
    void (async () => {
      try {
        const list = await window.cyberslots.webDownloadClear(sessionId);
        setWebDownloads(sessionId, list);
      } catch (err) {
        const message = stripIpcError(err);
        rlog.warn('web.download', 'download clear failed', { sessionId, error: message });
        showToast({ message: `${t('webDownloadClear')}: ${message}`, kind: 'error' });
        const list = await window.cyberslots.webDownloadSnapshot(sessionId).catch(() => null);
        if (list) setWebDownloads(sessionId, list);
      }
    })();
  }, [sessionId, setWebDownloads, t]);

  const openFolder = useCallback(() => {
    void window.cyberslots.webDownloadOpenFolder?.().catch(() => undefined);
  }, []);

  const hasTerminal = items.some((d) => d.state !== 'progressing' && d.state !== 'paused');
  const activeCount = items.filter((d) => d.state === 'progressing' || d.state === 'paused').length;

  return (
    <div
      ref={rootRef}
      className="relative flex shrink-0 flex-col border-t border-line bg-bg-panel/95"
      style={{ height: renderHeight }}
    >
      {/* 顶部微细拖动调节把手（防溢出夹紧 + 记忆） */}
      <div
        className="group/drag absolute -top-1.5 left-0 right-0 z-20 flex h-3 cursor-ns-resize items-center justify-center"
        {...dragHandleProps}
      >
        <div className="h-1 w-10 rounded-full bg-transparent transition-colors group-hover/drag:bg-accent/40" />
      </div>

      {/* 头部工具条：近期的下载记录 + 完整的下载记录 + 清空已结束 + 关闭 */}
      <div className="flex shrink-0 items-center justify-between border-b border-line/50 px-3 py-1.5">
        <div className="flex items-center gap-1.5">
          <Download size={13} className="text-accent" />
          <span className="text-[12px] font-semibold text-ink">
            {t('webDownloadRecent')}
          </span>
          {activeCount > 0 && (
            <span className="rounded-full bg-accent/15 px-1.5 py-0.2 text-[10px] font-mono font-medium tabular-nums text-accent">
              {activeCount}
            </span>
          )}
          {items.length > 0 && activeCount === 0 && (
            <span className="text-[11px] font-normal text-ink-faint">
              ({items.length})
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {/* 打开下载目录（完整的下载记录） */}
          <button
            type="button"
            className="group/dl-full flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            onClick={openFolder}
          >
            <span className="group-hover/dl-full:underline">{t('webDownloadFullHistory')}</span>
            <ExternalLink size={11} className="text-ink-faint transition group-hover/dl-full:text-ink" />
          </button>

          {hasTerminal && (
            <IconButton
              className="flex h-5 w-5 items-center justify-center rounded text-ink-soft transition hover:bg-bg-hover hover:text-err"
              onClick={clearDone}
              bare
              label={t('webDownloadClear')}
            >
              <Trash2 size={13} />
            </IconButton>
          )}

          <IconButton
            className="flex h-5 w-5 items-center justify-center rounded text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            onClick={onClose}
            bare
            label={t('webDownloadClose')}
          >
            <X size={14} />
          </IconButton>
        </div>
      </div>

      {/* 列表区域 */}
      {items.length === 0 ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1.5 px-6 py-6 text-center text-ink-faint">
          <FolderOpen size={24} className="text-ink-faint" />
          <div className="text-[12px] font-medium text-ink">{t('webDownloadEmpty')}</div>
          <button
            type="button"
            className="mt-1 flex items-center gap-1 text-[11px] text-ink-soft transition hover:text-accent hover:underline"
            onClick={openFolder}
          >
            <span>{t('webDownloadFullHistory')}</span>
            <ExternalLink size={10} />
          </button>
        </div>
      ) : (
        <div
          ref={listRef}
          onScroll={() => listScroll.onScroll()}
          className="min-h-0 flex-1 space-y-0.5 overflow-y-auto overscroll-contain px-2 py-1.5 scroll-quiet"
        >
          {items.map((d) => (
            <DownloadRow key={d.id} sessionId={sessionId} item={d} />
          ))}
        </div>
      )}
    </div>
  );
}
