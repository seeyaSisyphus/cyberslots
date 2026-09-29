/**
 * WebDownloadDrawer — 网页面板底部下载抽屉（内置浏览器的下载 UI）。
 *
 * 三条设计约束（改前先读，都踩过）：
 *  1. **布局行，不是浮层**：页面是原生 WebContentsView，永远压在 HTML 之上（airspace）。
 *     浮层气泡要先把网页藏起来才看得见，而下载恰恰要求「边下边看」——所以抽屉插在
 *     占位 div 之下，靠占位收缩 + ResizeObserver 重报 bounds 让位（同 WebDebugDrawer）。
 *  2. **明细 SSOT 在主进程**：本组件只渲染 chatStore 的镜像；打开时拉一次
 *     webDownloadSnapshot 拉齐（增量事件可能早于面板挂载），并 markRead 清徽标。
 *  3. **路径不出主进程**：条目里没有落盘路径，操作一律只传 id（open/reveal 由主进程
 *     查表执行）；动作返回 false 时**就地在行内**给反馈，不静默、不擅自删行。
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import { Ban, Check, Download, FolderOpen, Pause, Trash2, TriangleAlert, X } from 'lucide-react';

import { fmtBytes } from '@shared/format';
import type { WebDownloadCmd, WebDownloadItem } from '@shared/webBrowser';
import { useChatStore } from '../store/chatStore';
import { useT } from '../i18n';
import { useDrawerMaxHeight } from '../hooks/useDrawerMaxHeight';
import { Tip } from './Tip';
import { IconButton } from './IconButton';

const DRAWER_H_KEY = 'cs.webDownloadDrawerHeight';
const DRAWER_H_MIN = 180;
const DRAWER_H_MAX = 600;
const DRAWER_H_DEF = 240;

const clampDrawerHeight = (h: number): number => Math.max(DRAWER_H_MIN, Math.min(DRAWER_H_MAX, Math.round(h)));

function readDrawerHeight(): number {
  const saved = Number(localStorage.getItem(DRAWER_H_KEY));
  return Number.isFinite(saved) && saved >= DRAWER_H_MIN && saved <= DRAWER_H_MAX ? saved : DRAWER_H_DEF;
}

/** 进度百分比：totalBytes 未知（服务端没给 Content-Length）返回 null = 不确定态。 */
function percentOf(item: WebDownloadItem): number | null {
  if (item.totalBytes <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((item.receivedBytes / item.totalBytes) * 100)));
}

type NoteKey = 'webDownloadFileGone' | 'webDownloadRetryFailed';

/** 单条下载行（五态：进行中 / 已暂停 / 已完成 / 已取消 / 中断）。 */
function DownloadRow({ sessionId, item }: { sessionId: string; item: WebDownloadItem }): JSX.Element {
  const t = useT();
  const [note, setNote] = useState<NoteKey | null>(null);
  const noteTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pct = percentOf(item);

  useEffect(() => () => { if (noteTimer.current) clearTimeout(noteTimer.current); }, []);

  const act = useCallback(
    (cmd: WebDownloadCmd, failKey: NoteKey) => {
      void window.cyberslots
        .webDownloadCmd(sessionId, item.id, cmd)
        .then((ok) => {
          if (ok) return;
          setNote(failKey);
          if (noteTimer.current) clearTimeout(noteTimer.current);
          noteTimer.current = setTimeout(() => setNote(null), 2400);
        })
        .catch(() => undefined);
    },
    [sessionId, item.id],
  );

  const actionBtn = 'rounded-md border border-line px-1.5 py-0.5 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-ink';
  const size = item.totalBytes > 0 ? `${fmtBytes(item.receivedBytes)} / ${fmtBytes(item.totalBytes)}` : fmtBytes(item.receivedBytes);

  return (
    <div className="group/dl flex items-start gap-2 border-b border-line/60 px-2.5 py-2 transition hover:bg-bg-hover">
      <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center">
        {item.state === 'progressing' && <Download size={13} className="text-accent" />}
        {item.state === 'paused' && <Pause size={13} className="text-ink-faint" />}
        {item.state === 'completed' && <Check size={13} className="text-ink-soft" />}
        {item.state === 'cancelled' && <Ban size={13} className="text-ink-faint" />}
        {item.state === 'interrupted' && <TriangleAlert size={13} className="text-err" />}
      </span>

      <div className="min-w-0 flex-1">
        <div className="truncate text-[12px] leading-[18px] text-ink" title={item.filename}>
          {item.filename}
        </div>
        <div className={`truncate text-[11px] leading-4 ${item.state === 'interrupted' ? 'text-err' : 'text-ink-faint'}`}>
          {item.state === 'progressing' && `${item.host} · ${size}`}
          {item.state === 'paused' && `${item.host} · ${size} · ${t('webDownloadPaused')}`}
          {item.state === 'completed' && `${item.host} · ${fmtBytes(item.receivedBytes)} · ${t('webDownloadDone')}`}
          {item.state === 'cancelled' && `${item.host} · ${t('webDownloadCancelled')}`}
          {item.state === 'interrupted' && `${item.host} · ${t('webDownloadInterrupted')}`}
        </div>
        {item.state === 'progressing' && (
          <div className="mt-1 flex items-center gap-1.5">
            <div className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-bg">
              {/* 总长未知时给一段定宽浅色条（不确定态），不假装百分比 */}
              <div className={`h-full rounded-full ${pct === null ? 'w-[40%] bg-accent/40' : 'bg-accent'}`} style={pct === null ? undefined : { width: `${pct}%` }} />
            </div>
            {pct !== null && <span className="shrink-0 text-[10px] leading-4 tabular-nums text-ink-faint">{pct}%</span>}
          </div>
        )}
      </div>

      {note && <span className="mt-0.5 shrink-0 text-[11px] leading-4 text-err">{t(note)}</span>}

      <div
        className={`mt-0.5 flex shrink-0 items-center gap-1 transition ${item.state === 'interrupted' ? 'opacity-100' : 'opacity-0 group-hover/dl:opacity-100'}`}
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

export default function WebDownloadDrawer({ sessionId, onClose }: { sessionId: string; onClose: () => void }): JSX.Element {
  const t = useT();
  const items = useChatStore((s) => s.webDownloads[sessionId]) ?? [];
  const setWebDownloads = useChatStore((s) => s.setWebDownloads);
  const [drawerHeight, setDrawerHeight] = useState(readDrawerHeight);
  const drag = useRef<{ startY: number; startH: number } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  /** 高度防溢出：可用高上界 = 面板高 − 固定兄弟行 − 网页区保底（同 WebDebugDrawer，见 hook 注释）。 */
  const maxAvailH = useDrawerMaxHeight(rootRef);
  const renderHeight = maxAvailH === null ? drawerHeight : Math.max(0, Math.min(drawerHeight, maxAvailH));

  // 打开即标记已读（清工具条徽标）→ 再拉权威快照：先 markRead 后取快照，
  // 快照里的 unread 才已是清零态（否则镜像与主进程不同步，下面的可见即已读会重复触发）。
  useEffect(() => {
    let alive = true;
    void (async () => {
      await window.cyberslots.webDownloadMarkRead(sessionId).catch(() => undefined);
      const list = await window.cyberslots.webDownloadSnapshot(sessionId).catch(() => null);
      if (alive && list) setWebDownloads(sessionId, list);
    })();
    return () => { alive = false; };
  }, [sessionId, setWebDownloads]);

  // 抽屉开着时新到的终态条目同样算「已看到」：否则用户盯着列表，工具条徽标还在涨未读数
  // （Chrome 同款口径：可见即已读）。回执后同步清镜像的 unread，避免同一批反复触发。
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
    void window.cyberslots.webDownloadClear(sessionId).then((list) => setWebDownloads(sessionId, list)).catch(() => undefined);
  }, [sessionId, setWebDownloads]);

  const hasTerminal = items.some((d) => d.state !== 'progressing' && d.state !== 'paused');

  return (
    <div ref={rootRef} className="relative flex shrink-0 flex-col border-t border-line" style={{ height: renderHeight }}>
      {/* 顶部拖动条：调整抽屉高度（与调试抽屉同款交互 + 独立记忆键） */}
      <div
        className="absolute -top-1 left-0 right-0 z-20 h-2 cursor-ns-resize"
        onPointerDown={(e) => {
          e.preventDefault();
          (e.target as HTMLElement).setPointerCapture(e.pointerId);
          // 以渲染高为基准（被可用高夹紧时 = 实际高度），避免手柄拖动整体偏一段。
          drag.current = { startY: e.clientY, startH: renderHeight };
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (!d) return;
          const next = clampDrawerHeight(d.startH + (d.startY - e.clientY));
          setDrawerHeight(next);
          localStorage.setItem(DRAWER_H_KEY, String(next));
        }}
        onPointerUp={() => { drag.current = null; }}
        onPointerCancel={() => { drag.current = null; }}
      />
      <div className="flex shrink-0 items-center gap-1 border-b border-line px-2 py-1">
        <span className="flex shrink-0 items-center gap-1 px-0.5 text-[11px] font-medium text-ink">
          <Download size={12} className="text-ink-soft" />
          {t('webDownload')}
          {items.length > 0 && <span className="text-ink-faint">{items.length}</span>}
        </span>
        <div className="min-w-0 flex-1" />
        <IconButton
          className="flex shrink-0 items-center justify-center h-5 w-5 rounded text-ink-soft transition hover:bg-bg-hover hover:text-err disabled:opacity-40"
          disabled={!hasTerminal}
          onClick={clearDone}
          bare
          label={t('webDownloadClear')}
        >
          <Trash2 size={13} />
        </IconButton>
        <IconButton
          className="flex shrink-0 items-center justify-center h-5 w-5 rounded text-ink-soft transition hover:bg-bg-hover hover:text-ink"
          onClick={onClose}
          bare
          label={t('webDownloadClose')}
        >
          <X size={13} />
        </IconButton>
      </div>
      {items.length === 0 ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
          <FolderOpen size={28} className="text-ink-faint" />
          <div className="text-[12.5px] font-medium text-ink">{t('webDownloadEmpty')}</div>
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto">
          {items.map((d) => (
            <DownloadRow key={d.id} sessionId={sessionId} item={d} />
          ))}
        </div>
      )}
    </div>
  );
}
