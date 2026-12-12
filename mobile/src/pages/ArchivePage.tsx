/** ArchivePage — 手机端已归档会话列表与管理。
 *  - 列表数据来自 session.listArchived（桌面只投影已归档普通会话）；
 *  - 支持标题/正文全文搜索（session.search + 归档 sessionIds 范围）；
 *  - 支持最近更新 / 最早更新 / 标题排序；
 *  - 支持项目文件夹分组（Group by Project）与折叠/展开记忆；
 *  - 卡片左滑（Swipe to Reveal）露出还原与删除操作，右侧常驻幽灵更多按钮；
 *  - 点卡片进入归档只读查看（#session/:id?archive=1）；
 *  - 卡片上可直接「还原」回会话列表或「删除」彻底清除（二次确认）。 */

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Archive, ArchiveRestore, ArrowUpDown, CalendarX2, CheckSquare, ChevronsUpDown, MessageSquare, RefreshCw, Search, Trash2 } from 'lucide-react';
import { baseName, timeAgo } from '@shared/format';
import { archivedDisplayTimestamp, type ArchiveTimestampBasis } from '@shared/sessionTree';
import type { SessionSummary } from '../rpc/protocol';
import {
  compareArchivedSessions,
  deriveTriSelectionState,
  groupArchivedByPosition,
} from '@shared/archiveModel';
import { useArchiveController } from '@shared-ui/hooks/useArchiveController';
import { projectRawKey, type ProjectGroup, type WorkspaceRef } from './projectGroups';
import { useRemoteStore, type RemoteStore } from '../store/remoteStore';
import {
  readMobileArchiveCollapsed,
  readMobileArchiveGroupByProject,
  writeMobileArchiveCollapsed,
  writeMobileArchiveGroupByProject,
} from '../store/uiPreferenceStore';
import { BrandSpinner } from '../components/BrandSpinner';
import { EngineIcon } from '../components/EngineIcon';
import { StatusBadge } from '../components/StatusBadge';
import { HostSessionDeleteConfirm } from '../components/HostSessionDeleteConfirm';
import { MobileSelect } from '../components/SelectSheet';
import { SearchSheet } from '../components/SearchSheet';
import { canAdoptMobileSearch } from '@shared/searchReturn';
import { useSearchReturnStore } from '../services/searchReturn';
import { ArchiveCleanupSheet } from '../components/ArchiveCleanupSheet';
import { TriStateCheckbox } from '../components/TriStateCheckbox';
import { Ic } from '../components/TurnParts';
import { haptics } from '../services/haptics';
import { translate, useI18nStore, useT } from '../i18n';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { useScrollRestore } from '../hooks/useScrollRestore';

type ArchiveSortKey = 'archivedAt' | 'archivedAtAsc' | 'updatedAt' | 'updatedAtAsc' | 'title' | 'titleDesc';

const REVEAL_W = 80;
const REVEAL_THRESHOLD = 32;
const COMMIT_DEEP = 135;
const LOCK_AT = 8;
const V_WINDOW_MS = 140;
const FLAT_PAGE_SIZE = 50;
const GROUP_PAGE_SIZE = 50;

/** 稳定的空数组引用：store 选择器里回落用，避免每次渲染换引用触发重算。 */
const EMPTY_WORKSPACES: WorkspaceRef[] = [];
const EMPTY_ARCHIVED_SESSIONS: SessionSummary[] = [];

export function selectArchivedSessions(state: RemoteStore): SessionSummary[] {
  return Array.isArray(state.archivedSessions) ? state.archivedSessions : EMPTY_ARCHIVED_SESSIONS;
}

/** 归档页跨路由卸载的运行期记忆（同 HomePage.homeSavedScroll 口径；刷新/冷启动不复活）。
 *  滚动位置 + 排序 + 已展开分页一起记：只回贴 scrollTop 而分页回到 50 条时，
 *  浏览器会把位置钳在缩短后的列表末尾，看起来像「没恢复」。 */
let archiveSavedScroll = 0;
let archiveSavedSortKey: ArchiveSortKey = 'archivedAt';
let archiveSavedFlatLimit = FLAT_PAGE_SIZE;
/** 分组模式每个文件夹的「显示剩余」展开量（跨卸载保留，避免回到 50 条把位置钳断）。 */
const archiveSavedGroupLimits = new Map<string, number>();

/** 单测隔离：模块级记忆会跨用例串位，测试在 beforeEach/afterEach 调用。 */
export function resetArchiveListMemoryForTest(): void {
  archiveSavedScroll = 0;
  archiveSavedSortKey = 'archivedAt';
  archiveSavedFlatLimit = FLAT_PAGE_SIZE;
  archiveSavedGroupLimits.clear();
}

function groupSessions(sorted: SessionSummary[], workspaces: ReadonlyArray<WorkspaceRef>, sortKey: ArchiveSortKey): ProjectGroup<SessionSummary>[] {
  return groupArchivedByPosition(sorted, workspaces, {
    chatLabel: translate('groupChatLabel'),
    projectKeyOf: projectRawKey,
    titleSortDir: sortKey === 'title' ? 'asc' : sortKey === 'titleDesc' ? 'desc' : undefined,
  });
}

interface Sample {
  x: number;
  t: number;
}

const ArchivedCard = memo(function ArchivedCard({
  session,
  timestampBasis = 'archived',
  busy,
  onOpen,
  onRestore,
  onDelete,
  selectionMode,
  selected,
  onToggleSelect,
  children,
  swipeKey = session.id,
}: {
  session: SessionSummary;
  timestampBasis?: ArchiveTimestampBasis;
  busy: boolean;
  onOpen?: () => void;
  onRestore: () => Promise<boolean>;
  onDelete: () => void;
  selectionMode?: boolean;
  selected?: boolean;
  onToggleSelect?: () => void;
  children?: ReactNode;
  swipeKey?: string;
}): JSX.Element {
  const t = useT();
  const locale = useI18nStore((s) => s.locale);
  const activeSwipeId = useRemoteStore((s) => s.activeSwipeId);
  const setActiveSwipeId = useRemoteStore((s) => s.setActiveSwipeId);
  const isOpen = activeSwipeId === swipeKey;

  const rootRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const hintLeftRef = useRef<HTMLDivElement>(null);
  const hintRightRef = useRef<HTMLDivElement>(null);
  const discLeftRef = useRef<HTMLDivElement>(null);
  const discRightRef = useRef<HTMLDivElement>(null);
  const labelLeftRef = useRef<HTMLSpanElement>(null);
  const labelRightRef = useRef<HTMLSpanElement>(null);

  const lastSwipeAt = useRef(0);
  const committingRef = useRef(false);
  const deepArmedRef = useRef<'restore' | 'delete' | null>(null);
  const [deepArmed, setDeepArmed] = useState<'restore' | 'delete' | null>(null);
  const [collapsed, setCollapsed] = useState(false);

  const gesture = useRef<{
    x0: number;
    y0: number;
    locked: null | 'h' | 'v';
    baseX: number;
    x: number;
    samples: Sample[];
  }>({ x0: 0, y0: 0, locked: null, baseX: 0, x: 0, samples: [] });

  const timers = useRef<number[]>([]);
  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const tm of pending) clearTimeout(tm);
      pending.length = 0;
    };
  }, []);

  /** 位移绘制到 DOM：卡片平移 + 左侧还原 / 右侧删除背景圆钮与文本生长 */
  const paint = (x: number, fade = 1, deep: 'restore' | 'delete' | null = null): void => {
    const track = trackRef.current;
    const hintLeft = hintLeftRef.current;
    const hintRight = hintRightRef.current;
    const discLeft = discLeftRef.current;
    const discRight = discRightRef.current;
    const labelLeft = labelLeftRef.current;
    const labelRight = labelRightRef.current;
    if (!track) return;

    track.style.transform = `translateX(${x}px)`;
    track.style.opacity = String(fade);

    // 右滑（x > 0）：露出左侧金色还原区
    if (x > 0 && hintLeft && discLeft && labelLeft) {
      if (hintRight) hintRight.style.opacity = '0';
      const p = Math.min(1, Math.max(0, x / REVEAL_W));
      hintLeft.style.opacity = (p * 0.98).toFixed(3);
      discLeft.style.opacity = (0.35 + 0.65 * p).toFixed(3);
      discLeft.style.transform = deep === 'restore' ? 'scale(1.08)' : `scale(${(0.70 + 0.30 * p).toFixed(3)})`;
      labelLeft.style.opacity = (p * p).toFixed(3);
      labelLeft.textContent = deep === 'restore' ? t('releaseToRestore') : t('archivedRestore');
    }
    // 左滑（x < 0）：露出右侧红色删除区
    else if (x < 0 && hintRight && discRight && labelRight) {
      if (hintLeft) hintLeft.style.opacity = '0';
      const p = Math.min(1, Math.max(0, -x / REVEAL_W));
      hintRight.style.opacity = (p * 0.98).toFixed(3);
      discRight.style.opacity = (0.35 + 0.65 * p).toFixed(3);
      discRight.style.transform = deep === 'delete' ? 'scale(1.08)' : `scale(${(0.70 + 0.30 * p).toFixed(3)})`;
      labelRight.style.opacity = (p * p).toFixed(3);
      labelRight.textContent = deep === 'delete' ? t('releaseToDelete') : t('archivedDelete');
    }
    // 归零
    else {
      if (hintLeft) hintLeft.style.opacity = '0';
      if (hintRight) hintRight.style.opacity = '0';
    }
  };

  /** 全局单卡互斥与弹回原位 */
  useEffect(() => {
    if (!isOpen && !committingRef.current && !collapsed) {
      const root = rootRef.current;
      const track = trackRef.current;
      if (root && track) {
        const m = getComputedStyle(track).transform;
        let curX = 0;
        try {
          curX = m === 'none' ? 0 : new DOMMatrixReadOnly(m).m41;
        } catch {
          curX = 0;
        }
        if (Math.abs(curX) > 1) {
          root.classList.add('swipe-settle');
          paint(0);
          timers.current.push(
            window.setTimeout(() => {
              root.classList.remove('swipe-settle');
              deepArmedRef.current = null;
              setDeepArmed(null);
            }, 340),
          );
        }
      }
    }
  }, [isOpen, collapsed]);

  /** 收拢弹回原位 */
  const closeReveal = (): void => {
    setActiveSwipeId(null);
    const root = rootRef.current;
    if (!root) return;
    root.classList.add('swipe-settle');
    paint(0);
    timers.current.push(
      window.setTimeout(() => {
        root.classList.remove('swipe-settle');
        deepArmedRef.current = null;
        setDeepArmed(null);
      }, 340),
    );
  };

  /** 执行还原操作（深滑直接贯穿滑出并提交） */
  const executeRestore = (fromDeepSwipe = false): void => {
    if (busy || committingRef.current || collapsed) return;
    committingRef.current = true;
    setActiveSwipeId(null);
    const root = rootRef.current;
    const track = trackRef.current;
    if (!root || !track) return;

    root.classList.add('swipe-settle');
    const w = track.offsetWidth || 280;
    paint(w + 36, 0, fromDeepSwipe ? 'restore' : null);
    timers.current.push(window.setTimeout(() => setCollapsed(true), 110));
    timers.current.push(window.setTimeout(async () => {
      try {
        await onRestore();
      } finally {
        committingRef.current = false;
        setCollapsed(false);
        paint(0);
      }
    }, 340));
  };

  /** 删除只请求确认；取消时卡片必须仍然可用。 */
  const executeDelete = (): void => {
    if (busy || committingRef.current || collapsed) return;
    closeReveal();
    onDelete();
  };

  const onTouchStart = (e: React.TouchEvent): void => {
    if (selectionMode || busy) return;
    if (committingRef.current || collapsed) return;
    const root = rootRef.current;
    const track = trackRef.current;
    if (!root || !track) return;

    let baseX = 0;
    if (root.classList.contains('swipe-settle')) {
      root.classList.remove('swipe-settle');
      const m = getComputedStyle(track).transform;
      try {
        baseX = m === 'none' ? 0 : new DOMMatrixReadOnly(m).m41;
      } catch {
        baseX = 0;
      }
    } else if (isOpen) {
      const m = getComputedStyle(track).transform;
      try {
        baseX = m === 'none' ? 0 : new DOMMatrixReadOnly(m).m41;
      } catch {
        baseX = 0;
      }
    }

    const t0 = e.touches[0];
    const now = performance.now();
    gesture.current = {
      x0: t0.clientX,
      y0: t0.clientY,
      locked: null,
      baseX,
      x: baseX,
      samples: [{ x: baseX, t: now }],
    };
  };

  const onTouchMove = (e: React.TouchEvent): void => {
    if (committingRef.current || collapsed) return;
    const g = gesture.current;
    if (!g.samples.length) return;
    const t0 = e.touches[0];
    const dxRaw = t0.clientX - g.x0;
    const dyRaw = t0.clientY - g.y0;

    if (g.locked === null) {
      if (Math.abs(dxRaw) < LOCK_AT && Math.abs(dyRaw) < LOCK_AT) return;
      if (Math.abs(dxRaw) >= LOCK_AT && Math.abs(dxRaw) > Math.abs(dyRaw) * 1.5) {
        g.locked = 'h';
        if (!isOpen) setActiveSwipeId(swipeKey);
      } else {
        g.locked = 'v';
        return;
      }
    }
    if (g.locked !== 'h') return;

    lastSwipeAt.current = Date.now();
    let x = g.baseX + dxRaw;

    // 深滑阻尼：右滑还原阻尼
    if (x > COMMIT_DEEP) {
      const over = x - COMMIT_DEEP;
      x = COMMIT_DEEP + 24 * (1 - 1 / (1 + over / 48));
    }
    // 左滑删除阻尼
    else if (-x > COMMIT_DEEP) {
      const over = -x - COMMIT_DEEP;
      x = -(COMMIT_DEEP + 24 * (1 - 1 / (1 + over / 48)));
    }

    g.x = x;
    const now = performance.now();
    g.samples.push({ x: g.x, t: now });
    while (g.samples.length > 2 && now - g.samples[0].t > V_WINDOW_MS) g.samples.shift();

    let crossedDeep: 'restore' | 'delete' | null = null;
    if (x >= COMMIT_DEEP) crossedDeep = 'restore';
    else if (-x >= COMMIT_DEEP) crossedDeep = 'delete';

    if (crossedDeep !== deepArmedRef.current) {
      deepArmedRef.current = crossedDeep;
      setDeepArmed(crossedDeep);
      if (crossedDeep) haptics.impact('medium');
    }

    paint(g.x, 1, crossedDeep);
  };

  const onTouchEnd = (): void => {
    const g = gesture.current;
    if (g.locked !== 'h' || committingRef.current || collapsed) return;

    const first = g.samples[0];
    const last = g.samples[g.samples.length - 1];
    const stale = performance.now() - last.t > V_WINDOW_MS;
    const span = last.t - first.t;
    const v = !stale && span > 1 ? (last.x - first.x) / span : 0;
    const flickLeft = v < -0.35;
    const flickRight = v > 0.35;

    // 1. 深滑贯穿触发
    if (g.x >= COMMIT_DEEP) {
      executeRestore(true);
      return;
    }
    if (-g.x >= COMMIT_DEEP) {
      executeDelete();
      return;
    }

    // 2. 右滑（还原）
    if (g.x > 0) {
      if (g.baseX > 10) {
        if (g.x < REVEAL_W - 16 || flickLeft) {
          closeReveal();
        } else {
          const root = rootRef.current;
          if (root) {
            root.classList.add('swipe-settle');
            paint(REVEAL_W);
            timers.current.push(window.setTimeout(() => root.classList.remove('swipe-settle'), 340));
          }
        }
        return;
      }
      if (g.x >= REVEAL_THRESHOLD || flickRight) {
        setActiveSwipeId(swipeKey);
        const root = rootRef.current;
        if (root) {
          root.classList.add('swipe-settle');
          paint(REVEAL_W);
          timers.current.push(window.setTimeout(() => root.classList.remove('swipe-settle'), 340));
        }
      } else {
        closeReveal();
      }
      return;
    }

    // 3. 左滑（删除）
    if (g.x < 0) {
      if (g.baseX < -10) {
        if (-g.x < REVEAL_W - 16 || flickRight) {
          closeReveal();
        } else {
          const root = rootRef.current;
          if (root) {
            root.classList.add('swipe-settle');
            paint(-REVEAL_W);
            timers.current.push(window.setTimeout(() => root.classList.remove('swipe-settle'), 340));
          }
        }
        return;
      }
      if (-g.x >= REVEAL_THRESHOLD || flickLeft) {
        setActiveSwipeId(swipeKey);
        const root = rootRef.current;
        if (root) {
          root.classList.add('swipe-settle');
          paint(-REVEAL_W);
          timers.current.push(window.setTimeout(() => root.classList.remove('swipe-settle'), 340));
        }
      } else {
        closeReveal();
      }
      return;
    }

    closeReveal();
  };

  return (
    <div className={`collapsible session-collapsible ${collapsed ? '' : 'open'}`}>
      <div>
        <div
          ref={rootRef}
          data-session-id={session.id}
          className="relative select-none overflow-hidden rounded-sheet"
          style={{ touchAction: 'pan-y', WebkitTouchCallout: 'none' } as React.CSSProperties}
          onTouchStart={onTouchStart}
          onTouchMove={onTouchMove}
          onTouchEnd={onTouchEnd}
          onTouchCancel={() => { if (gesture.current.locked === 'h') closeReveal(); }}
        onClickCapture={(e) => {
          const target = e.target as HTMLElement;
          if (target?.closest?.('.swipe-hint button')) return;
          if (isOpen || Date.now() - lastSwipeAt.current < 320) {
            e.preventDefault();
            e.stopPropagation();
            if (isOpen) closeReveal();
          }
        }}
      >
        {/* 左侧背景动作区：右滑露出「还原」 */}
        <div
          ref={hintLeftRef}
          className={`swipe-hint absolute inset-0 flex items-center justify-start pl-[16px] ${
            isOpen ? 'pointer-events-auto' : 'pointer-events-none'
          }`}
          style={{
            opacity: 0,
            background: 'linear-gradient(270deg, transparent 20%, color-mix(in srgb, var(--accent) 14%, transparent) 100%)',
          }}
        >
          <button
            type="button"
            disabled={busy}
            onClick={(e) => {
              e.stopPropagation();
              closeReveal();
              if (!busy) void onRestore();
            }}
            className="flex flex-col items-center gap-1 active:scale-95 transition-transform"
            aria-label={t('archivedRestore')}
          >
            <div
              ref={discLeftRef}
              className={`swipe-disc flex h-[34px] w-[34px] items-center justify-center rounded-full ${
                deepArmed === 'restore' ? 'disc-deep-armed' : isOpen ? 'disc-open' : ''
              }`}
              style={{
                background: deepArmed === 'restore' ? 'var(--accent)' : 'var(--accent-soft)',
                border: `1.5px solid ${deepArmed === 'restore' ? 'var(--accent)' : 'color-mix(in srgb, var(--accent) 40%, transparent)'}`,
                color: deepArmed === 'restore' ? '#fff' : 'var(--accent)',
              }}
            >
              <ArchiveRestore size={15} />
            </div>
            <span
              ref={labelLeftRef}
              className="swipe-label text-[10px] font-medium leading-none"
              style={{ color: deepArmed === 'restore' ? 'var(--accent)' : 'var(--ink-soft)', opacity: 0 }}
            >
              {deepArmed === 'restore' ? t('releaseToRestore') : t('archivedRestore')}
            </span>
          </button>
        </div>

        {/* 右侧背景动作区：左滑露出「删除」 */}
        <div
          ref={hintRightRef}
          className={`swipe-hint absolute inset-0 flex items-center justify-end pr-[16px] ${
            isOpen ? 'pointer-events-auto' : 'pointer-events-none'
          }`}
          style={{
            opacity: 0,
            background: 'linear-gradient(90deg, transparent 20%, color-mix(in srgb, var(--err) 14%, transparent) 100%)',
          }}
        >
          <button
            type="button"
            disabled={busy}
            onClick={(e) => {
              e.stopPropagation();
              closeReveal();
              if (!busy) onDelete();
            }}
            className="flex flex-col items-center gap-1 active:scale-95 transition-transform"
            aria-label={t('archivedDelete')}
          >
            <div
              ref={discRightRef}
              className={`swipe-disc flex h-[34px] w-[34px] items-center justify-center rounded-full ${
                deepArmed === 'delete' ? 'disc-deep-armed-err' : isOpen ? 'disc-open' : ''
              }`}
              style={{
                background: deepArmed === 'delete' ? 'var(--err)' : 'color-mix(in srgb, var(--err) 14%, transparent)',
                border: `1.5px solid ${deepArmed === 'delete' ? 'var(--err)' : 'color-mix(in srgb, var(--err) 40%, transparent)'}`,
                color: deepArmed === 'delete' ? '#fff' : 'var(--err)',
              }}
            >
              <Trash2 size={15} />
            </div>
            <span
              ref={labelRightRef}
              className="swipe-label text-[10px] font-medium leading-none"
              style={{ color: deepArmed === 'delete' ? 'var(--err)' : 'var(--ink-soft)', opacity: 0 }}
            >
              {deepArmed === 'delete' ? t('releaseToDelete') : t('archivedDelete')}
            </span>
          </button>
        </div>

        {/* 卡片正面：点击直达会话，若处于展开态则点击收拢 */}
        <div
          ref={trackRef}
          className="swipe-track relative"
          style={{ transform: 'translateX(0px)', opacity: 1 }}
        >
          {children ?? (
          <div
            role="button"
            tabIndex={0}
            aria-disabled={busy || undefined}
            onClick={(e) => {
              if (busy) {
                e.preventDefault();
                e.stopPropagation();
                return;
              }
              if (selectionMode) {
                e.preventDefault();
                e.stopPropagation();
                haptics.selection();
                onToggleSelect?.();
                return;
              }
              if (isOpen) {
                e.preventDefault();
                e.stopPropagation();
                closeReveal();
                return;
              }
              onOpen?.();
            }}
            onKeyDown={(e) => {
              if (busy) return;
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                if (selectionMode) {
                  onToggleSelect?.();
                } else {
                  onOpen?.();
                }
              }
            }}
            className={`flex w-full items-center gap-3 rounded-sheet p-3 text-left transition ${busy ? 'cursor-default' : 'cursor-pointer active:opacity-75'}`}
            style={{
              background: 'var(--bg-panel)',
              border: '1px solid color-mix(in srgb, var(--line) 55%, transparent)',
            }}
          >
            {/* 多选模式下左侧勾选框 */}
            {selectionMode && (
              <TriStateCheckbox
                state={selected ? 'checked' : 'unchecked'}
                className="mr-0.5"
              />
            )}
            {/* 引擎图标圆片 */}
            <span
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full"
              style={{ background: 'var(--bg-hover)' }}
              aria-hidden
            >
              <EngineIcon engine={session.engine} size={15} />
            </span>
            {/* 标题与元数据 */}
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-1.5">
                <StatusBadge status={session.status} interrupted={!!session.interrupted} />
                <span className="truncate text-[13.5px] font-medium" style={{ color: 'var(--ink)' }}>
                  {session.title}
                </span>
              </span>
              <span className="mt-0.5 flex items-baseline gap-1.5 text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
                {session.chatMode === 'work' && (session.worktreeSource ?? session.cwd) ? (
                  <>
                    <span className="flex shrink-0 self-center">
                      <Ic name="folder" size={11} />
                    </span>
                    <span className="min-w-0 truncate font-mono">
                      {baseName(session.worktreeSource ?? session.cwd!)}
                    </span>
                  </>
                ) : (
                  <>
                    <span className="flex shrink-0 self-center">
                      <MessageSquare size={11} />
                    </span>
                    <span className="min-w-0 truncate">chat</span>
                  </>
                )}
              </span>
            </span>
            {/* 右侧相对时间戳 */}
            <span className="shrink-0 self-center pr-1 text-right font-mono text-[11px]" style={{ color: 'var(--ink-faint)' }}>
              {timeAgo(archivedDisplayTimestamp(session, timestampBasis), locale)}
            </span>
          </div>
          )}
        </div>
      </div>
    </div>
  </div>
);
});

/** 文件夹内部会话列表：支持首屏 50 条快速上屏，超大项目支持渐进展开剩余项。 */
function GroupSessionList({
  groupKey,
  sessions,
  timestampBasis,
  busyId,
  locked,
  onOpen,
  onRestore,
  onDelete,
  selectionMode,
  selectedIds,
  onToggleSelect,
}: {
  groupKey: string;
  sessions: SessionSummary[];
  timestampBasis: ArchiveTimestampBasis;
  busyId: string | null;
  /** 全局互斥在途（批量删除/批量还原）：锁死卡片滑动区的还原与删除入口。 */
  locked?: boolean;
  onOpen: (id: string) => void;
  onRestore: (id: string) => Promise<boolean>;
  onDelete: (s: SessionSummary) => void;
  selectionMode?: boolean;
  selectedIds?: Set<string>;
  onToggleSelect?: (id: string) => void;
}): JSX.Element {
  const [limit, setLimit] = useState(() => archiveSavedGroupLimits.get(groupKey) ?? GROUP_PAGE_SIZE);
  const visible = sessions.slice(0, limit);
  const remaining = sessions.length - limit;

  return (
    <div className="space-y-2 pt-0.5">
      {visible.map((s) => (
        <ArchivedCard
          key={s.id}
          session={s}
          timestampBasis={timestampBasis}
          busy={!!locked || busyId === s.id}
          onOpen={() => onOpen(s.id)}
          onRestore={() => onRestore(s.id)}
          onDelete={() => onDelete(s)}
          selectionMode={selectionMode}
          selected={selectedIds?.has(s.id)}
          onToggleSelect={() => onToggleSelect?.(s.id)}
        />
      ))}
      {remaining > 0 && (
        <button
          type="button"
          onClick={() =>
            setLimit((prev) => {
              const next = prev + 100;
              archiveSavedGroupLimits.set(groupKey, next);
              return next;
            })
          }
          className="flex w-full items-center justify-center gap-1.5 rounded-xl py-2 text-[12px] text-ink-faint transition active:scale-[0.98] active:bg-bg-hover active:text-ink"
          style={{ background: 'color-mix(in srgb, var(--bg-hover) 65%, transparent)' }}
        >
          <span>{translate('showingRemaining', { n: remaining })}</span>
        </button>
      )}
    </div>
  );
}

/** 分组内容折叠容器：高度平滑过渡；折叠后延迟卸载内部卡片，彻底释放几百个 DOM 节点的重排与绘制开销。 */
function FolderCollapsibleGroup({
  open,
  skipAnim,
  children,
}: {
  open: boolean;
  skipAnim?: boolean;
  children: ReactNode;
}): JSX.Element {
  const [mounted, setMounted] = useState(open);

  useLayoutEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    if (skipAnim) {
      setMounted(false);
      return;
    }
    const id = setTimeout(() => setMounted(false), 220);
    return () => clearTimeout(id);
  }, [open, skipAnim]);

  return (
    <div
      className={`collapsible ${open && mounted ? 'open' : ''}`}
      style={skipAnim ? { transition: 'none' } : undefined}
    >
      <div>
        <div
          className="folder-collapsible-inner"
          style={skipAnim ? { transition: 'none' } : undefined}
        >
          {mounted ? children : null}
        </div>
      </div>
    </div>
  );
}

export default function ArchivePage(): JSX.Element {
  const t = useT();
  const locale = useI18nStore((s) => s.locale);
  const zh = locale === 'zh';
  const archivedLoaded = useRemoteStore((s) => s.archivedLoaded ?? false);
  // 归档页分组与首页同口径：命名工作区优先于 cwd 项目（归档的工作区会话仍显示
  // 自定义组名，而不是被拆进各自目录的项目组）。
  const archiveWorkspaces = useRemoteStore((s) => (Array.isArray(s.settings?.workspaces) ? s.settings!.workspaces : EMPTY_WORKSPACES));
  const archivedSessions = useRemoteStore(selectArchivedSessions);
  const refreshArchivedSessions = useRemoteStore((s) => s.refreshArchivedSessions);
  const restoreArchivedSession = useRemoteStore((s) => s.restoreArchivedSession);
  const deleteArchivedSession = useRemoteStore((s) => s.deleteArchivedSession);
  const deleteFlow = useRemoteStore((s) => s.archiveDeleteFlow ?? null);
  const batchRestoring = useRemoteStore((s) => s.archiveBatchRestoring ?? false);
  const runArchiveDeleteFlow = useRemoteStore((s) => s.runArchiveDeleteFlow);
  const stopArchiveDeleteFlow = useRemoteStore((s) => s.stopArchiveDeleteFlow);
  const refreshArchiveDeleteFlow = useRemoteStore((s) => s.refreshArchiveDeleteFlow);
  const runArchiveBatchRestore = useRemoteStore((s) => s.runArchiveBatchRestore);
  const connState = useRemoteStore((s) => s.connState);
  const deviceToken = useRemoteStore((s) => s.deviceToken);
  // 折叠状态按 host 维度隔离：切 host 先载入新 host 快照，再允许回写。
  const hostId = useRemoteStore((s) => s.hostId);
  const [refreshing, setRefreshing] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmTarget, setConfirmTarget] = useState<SessionSummary | null>(null);

  // 按天清理与批量删除状态（运行态托管在 remoteStore，离开再回来不丢失）
  const [cleanupSheetOpen, setCleanupSheetOpen] = useState(false);
  const [confirmCleanupTargets, setConfirmCleanupTargets] = useState<SessionSummary[] | null>(null);
  const [confirmClearAllOpen, setConfirmClearAllOpen] = useState(false);
  const [busyBackTick, setBusyBackTick] = useState(0);

  /** 批量删除流程运行态（唯一执行器）：null = 空闲，否则给出「正在处理第 current 条 / 共 total 条」。 */
  const cleaning = deleteFlow ? { current: deleteFlow.current, total: deleteFlow.total } : null;
  /** 中止请求已提交：横幅「停止」钮进入禁用态，防重复点击。 */
  const stopRequested = deleteFlow?.stopRequested ?? false;
  /** 批量删除在途。 */
  const deleting = deleteFlow !== null;
  /** 全局互斥：删除流程 / 批量还原 / 单条在途期间，锁死所有还原、删除与导航入口。 */
  const locked = deleting || batchRestoring || busyId !== null;

  const [searchOpen, setSearchOpen] = useState(() => {
    const snapshot = useSearchReturnStore.getState().snapshot;
    return canAdoptMobileSearch(snapshot, 'mobile-archive', history.state);
  });
  const [searchQuery, setSearchQuery] = useState(() => {
    const snapshot = useSearchReturnStore.getState().snapshot;
    return canAdoptMobileSearch(snapshot, 'mobile-archive', history.state)
      ? (snapshot?.committedQuery || snapshot?.query || '')
      : '';
  });
  const searchHasContent = searchQuery.trim().length > 0;
  const [sortKey, setSortKey] = useState<ArchiveSortKey>(archiveSavedSortKey);
  // 排序/分页/滚动仍只保留 PWA 运行期内存；分组与折叠是设备级 / host 级持久偏好。
  const [groupByProject, setGroupByProject] = useState<boolean>(() => readMobileArchiveGroupByProject());
  const loadedHostRef = useRef<string | null>(hostId);
  const didMountRef = useRef(false);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>(() =>
    readMobileArchiveCollapsed(hostId),
  );
  const [flatLimit, setFlatLimit] = useState(archiveSavedFlatLimit);
  const [skipGroupAnim, setSkipGroupAnim] = useState(false);
  const skipTimerRef = useRef<number | undefined>(undefined);
  const listRef = useRef<HTMLDivElement>(null);
  // 归档列表跨路由卸载恢复（契约 220）：滚动位置 + 分页展开量一起恢复，
  // 避免只回贴 scrollTop、列表却只剩 50 条导致位置被浏览器钳到末尾。
  const handleListScroll = useScrollRestore(listRef, archiveSavedScroll, (top) => {
    archiveSavedScroll = top;
  });
  const listViewRef = useRef({ sortKey, groupByProject });

  // 排序/分组变化时重新分页；挂载时不重置（否则会把还原的 flatLimit 打回 50）。
  useEffect(() => {
    const prev = listViewRef.current;
    if (prev.sortKey === sortKey && prev.groupByProject === groupByProject) return;
    listViewRef.current = { sortKey, groupByProject };
    setFlatLimit(FLAT_PAGE_SIZE);
  }, [sortKey, groupByProject]);
  // 运行期记忆：排序与已展开分页跨卸载保留（刷新/冷启动不复活）。
  useEffect(() => {
    archiveSavedSortKey = sortKey;
    archiveSavedFlatLimit = flatLimit;
  }, [sortKey, flatLimit]);
  useEffect(() => {
    writeMobileArchiveGroupByProject(groupByProject, { preserveOnFailure: didMountRef.current });
  }, [groupByProject]);

  // host 变更：先读入新 host 的折叠快照再解除持久化闸门，旧 host 内存绝不写进新 host。
  useEffect(() => {
    if (loadedHostRef.current === hostId) return;
    loadedHostRef.current = null;
    setCollapsedGroups(readMobileArchiveCollapsed(hostId));
  }, [hostId]);

  useEffect(() => {
    if (loadedHostRef.current === null) {
      loadedHostRef.current = hostId;
      // 新 host 的首次恢复写与冷启动同口径：读失败时不把空默认值写成 override。
      didMountRef.current = false;
      return;
    }
    writeMobileArchiveCollapsed(hostId, collapsedGroups, { preserveOnFailure: didMountRef.current });
    didMountRef.current = true;
  }, [collapsedGroups, hostId]);

  const toggleGroup = (key: string): void => {
    haptics.impact('light');
    setCollapsedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const sortedArchived = useMemo(() => {
    const opts =
      sortKey === 'archivedAt'
        ? ({ field: 'archivedAt', dir: 'desc' } as const)
        : sortKey === 'archivedAtAsc'
          ? ({ field: 'archivedAt', dir: 'asc' } as const)
          : sortKey === 'title'
            ? ({ field: 'title', dir: 'asc', locale: 'zh', tieBreakUpdatedDesc: true } as const)
            : sortKey === 'titleDesc'
              ? ({ field: 'title', dir: 'desc', locale: 'zh', tieBreakUpdatedDesc: true } as const)
              : sortKey === 'updatedAtAsc'
                ? ({ field: 'updatedAt', dir: 'asc' } as const)
                : ({ field: 'updatedAt', dir: 'desc' } as const);
    return [...archivedSessions].sort((a, b) => compareArchivedSessions(a, b, opts));
  }, [archivedSessions, sortKey]);

  const {
    cleanupDays,
    setCleanupDays,
    preview,
    setPreview,
    cutoff,
    cleanupMatches,
    matchCount,
    batchMode: selectionMode,
    setBatchMode: setSelectionMode,
    selectedIds,
    setSelectedIds,
    toggleSelectOne,
    selectMultiple,
    toggleSelectAll: toggleScopeSelectAll,
    exitBatchMode,
    triStateOf,
  } = useArchiveController({ sessions: sortedArchived, preserveOutsideScope: false });

  // 预览模式：仅展示将被清理的这批会话；正常模式：展示全量归档
  const activeSessions = useMemo(
    () => (preview ? cleanupMatches : sortedArchived),
    [preview, cleanupMatches, sortedArchived],
  );

  const timestampBasis: ArchiveTimestampBasis =
    sortKey === 'archivedAt' || sortKey === 'archivedAtAsc'
      ? 'archived'
      : sortKey === 'title' || sortKey === 'titleDesc'
        ? 'title'
        : 'updated';

  const groups = useMemo(() => {
    return groupByProject ? groupSessions(activeSessions, archiveWorkspaces, sortKey) : [];
  }, [activeSessions, archiveWorkspaces, sortKey, groupByProject]);

  const displayedFlat = useMemo(() => {
    return activeSessions.slice(0, flatLimit);
  }, [activeSessions, flatLimit]);
  const [confirmBatchTargets, setConfirmBatchTargets] = useState<SessionSummary[] | null>(null);

  // 批量手动删除 / 批量还原在途期间若停留在本页，结束后自动退出多选模式。
  const prevDeleteKindRef = useRef(deleteFlow?.kind ?? null);
  useEffect(() => {
    const prevKind = prevDeleteKindRef.current;
    prevDeleteKindRef.current = deleteFlow?.kind ?? null;
    if (prevKind === 'manual' && !deleteFlow) {
      exitBatchMode();
    }
  }, [deleteFlow, exitBatchMode]);

  const prevBatchRestoringRef = useRef(batchRestoring);
  useEffect(() => {
    const was = prevBatchRestoringRef.current;
    prevBatchRestoringRef.current = batchRestoring;
    if (was && !batchRestoring) {
      exitBatchMode();
    }
  }, [batchRestoring, exitBatchMode]);

  // 返回键拦截：多选模式开启时按系统返回键退出多选，不直接离开归档页
  useBackIntercept(selectionMode, () => {
    if (locked) return;
    exitBatchMode();
  });

  // 批量操作在途拦截：吞掉返回键并立即重装拦截帧，避免连按返回意外离开页面；
  // 流程收尾时由 hook 自行回收虚拟历史记录。
  useBackIntercept(
    deleting || batchRestoring,
    () => {
      setBusyBackTick((n) => n + 1);
    },
    { modal: 'archive-delete-busy' },
    false,
    busyBackTick,
  );

  const allVisibleIds = useMemo(() => {
    return groupByProject ? activeSessions.map((s) => s.id) : displayedFlat.map((s) => s.id);
  }, [groupByProject, activeSessions, displayedFlat]);

  const selectAllState = triStateOf(allVisibleIds);
  const allSelected = selectAllState === 'checked';
  const someSelected = selectAllState === 'indeterminate';

  const toggleSelectAll = useCallback(() => {
    toggleScopeSelectAll(allVisibleIds);
  }, [toggleScopeSelectAll, allVisibleIds]);

  const handleBatchRestore = async (): Promise<void> => {
    const st = useRemoteStore.getState();
    if (selectedIds.size === 0 || locked || st.archiveDeleteFlow || st.archiveBatchRestoring) return;
    haptics.impact('medium');
    await runArchiveBatchRestore([...selectedIds]);
    exitBatchMode();
  };

  /** 批量删除统一入口（清空全部 / 按天清理 / 勾选批量删除共用）：
   *  - 执行前先关闭确认框、抽屉、搜索层等瞬态入口；
   *  - 实际循环与进度/中止态托管在 remoteStore.runArchiveDeleteFlow，
   *    保证跨路由卸载重挂载时进度与互斥不断裂，且不逐条弹 toast。 */
  const runDeleteFlow = async (
    targets: SessionSummary[],
    kind: 'clearAll' | 'cleanup' | 'manual',
  ): Promise<void> => {
    const st = useRemoteStore.getState();
    if (locked || st.archiveDeleteFlow || st.archiveBatchRestoring || targets.length === 0) return;
    haptics.impact('heavy');

    setConfirmClearAllOpen(false);
    setConfirmCleanupTargets(null);
    setConfirmBatchTargets(null);
    setCleanupSheetOpen(false);
    setSearchOpen(false);
    if (kind !== 'manual') setPreview(false);

    await runArchiveDeleteFlow(targets, kind);
  };

  /** 中止：请求 store 在当前条自然收尾后于循环边界停止。 */
  const stopDeleteFlow = (): void => {
    const flow = useRemoteStore.getState().archiveDeleteFlow;
    if (!flow || flow.stopRequested) return;
    haptics.impact('medium');
    stopArchiveDeleteFlow();
  };

  // 勾选批量删除（多选底栏）：走唯一执行器
  const handleManualBatchDelete = async (targets: SessionSummary[]): Promise<void> => {
    await runDeleteFlow(targets, 'manual');
  };

  // 按天批量清理（清理抽屉 → 二次确认后执行）：走唯一执行器
  const handleBatchDelete = async (targets: SessionSummary[]): Promise<void> => {
    await runDeleteFlow(targets, 'cleanup');
  };

  // 一键清空全部已归档会话：走唯一执行器
  const handleClearAll = async (): Promise<void> => {
    await runDeleteFlow([...archivedSessions], 'clearAll');
  };

  const allGroupKeys = useMemo(() => groups.map((g) => g.key), [groups]);
  const allCollapsed = allGroupKeys.length > 0 && allGroupKeys.every((k) => !!collapsedGroups[k]);

  const toggleCollapseAll = (): void => {
    haptics.impact('light');
    // 批量切换时临时跳过逐帧 CSS 过渡，直接瞬时完成，彻底消灭几百个子项逐帧重排引起的卡顿
    setSkipGroupAnim(true);
    clearTimeout(skipTimerRef.current);
    skipTimerRef.current = window.setTimeout(() => setSkipGroupAnim(false), 120);

    if (allCollapsed) {
      setCollapsedGroups({});
    } else {
      const next: Record<string, boolean> = {};
      for (const k of allGroupKeys) next[k] = true;
      setCollapsedGroups(next);
    }
  };

  useEffect(() => {
    // 进入归档页即拉最新列表：覆盖 archive/unarchive 事件在断线窗口丢失的情况；
    // 若已加载且正在批量删除/还原，跳过挂载刷新防与在途逐条变更竞态闪回。
    const st = useRemoteStore.getState();
    if (connState === 'ready' && !(st.archivedLoaded && (st.archiveDeleteFlow || st.archiveBatchRestoring))) {
      void refreshArchivedSessions();
    }
    // 批量删除由宿主执行：进页即拉一次权威投影 —— PWA 被杀掉重进、换端或断线恢复后，
    // 进度横幅与「停止」钮都能原样回来（不再依赖本机循环存活）。
    if (connState === 'ready') void refreshArchiveDeleteFlow();
  }, [connState, refreshArchivedSessions, refreshArchiveDeleteFlow]);

  // 与 SessionPage 同款韧性补拉：连接晚于挂载时每 2.5s 重试，直到成功。
  useEffect(() => {
    if (archivedLoaded || !deviceToken) return;
    let tries = 0;
    const timer = window.setInterval(() => {
      tries += 1;
      void refreshArchivedSessions();
      if (tries >= 24) window.clearInterval(timer);
    }, 2500);
    return () => window.clearInterval(timer);
  }, [archivedLoaded, deviceToken, refreshArchivedSessions]);

  const handleRefresh = async (): Promise<void> => {
    if (refreshing || locked) return;
    setRefreshing(true);
    try {
      await refreshArchivedSessions();
    } finally {
      setRefreshing(false);
    }
  };

  const handleRestore = async (id: string): Promise<boolean> => {
    if (locked) return false;
    haptics.impact('medium');
    setBusyId(id);
    try {
      return await restoreArchivedSession(id);
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (): Promise<void> => {
    const target = confirmTarget;
    if (!target || locked) return;
    setConfirmTarget(null);
    setBusyId(target.id);
    try {
      await deleteArchivedSession(target.id);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="flex h-full flex-col">
      {/* 顶部通透导航栏：第一排纯粹标题栏，绝不挤占标题 */}
      <div
        className="flex shrink-0 items-center justify-between px-3.5 py-2.5"
        style={{
          background: 'color-mix(in srgb, var(--bg) 88%, transparent)',
          backdropFilter: 'blur(20px)',
          WebkitBackdropFilter: 'blur(20px)',
        }}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <button
            onClick={() => {
              if (locked) return;
              haptics.impact('light');
              location.hash = '#home';
            }}
            disabled={locked}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink disabled:opacity-40"
            aria-label={t('navBack')}
          >
            <Ic name="chevL" size={18} />
          </button>
          <span className="flex min-w-0 items-center gap-2 text-[16px] font-semibold" style={{ color: 'var(--ink)' }}>
            <span className="truncate">{t('archivedTitle')}</span>
            {archivedLoaded && sortedArchived.length > 0 && (
              <span className="shrink-0 rounded-full px-1.5 py-0.5 text-[10.5px] font-mono font-medium" style={{ background: 'var(--bg-active)', color: 'var(--ink-faint)' }}>
                {sortedArchived.length}
              </span>
            )}
          </span>
        </div>

        <button
          onClick={() => void handleRefresh()}
          disabled={refreshing || locked}
          aria-label={t('refresh')}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink disabled:opacity-50"
        >
          {refreshing ? <BrandSpinner size={13} color="var(--accent)" /> : <RefreshCw size={14} />}
        </button>
      </div>

      {/* 第二排：操作工具栏，左侧为直观的分段视图切换，右侧为搜索与排序 */}
      <div
        className="flex shrink-0 items-center justify-between px-4 pb-2 pt-1"
        style={{
          background: 'color-mix(in srgb, var(--bg) 88%, transparent)',
          backdropFilter: 'blur(20px)',
          WebkitBackdropFilter: 'blur(20px)',
        }}
      >
        {/* 左侧：文件夹 / 平铺 视图分段选择器，语义彻底透明 */}
        <div className="flex items-center gap-2">
          <div
            className="flex items-center rounded-full p-0.5 shadow-sm"
            style={{
              background: 'color-mix(in srgb, var(--bg-panel) 85%, transparent)',
              border: '1px solid color-mix(in srgb, var(--line) 45%, transparent)',
            }}
          >
            <button
              type="button"
              onClick={() => {
                if (!groupByProject) {
                  haptics.selection();
                  setGroupByProject(true);
                }
              }}
              className="flex h-[28px] items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium transition-all duration-150 active:scale-95"
              style={
                groupByProject
                  ? {
                      background: 'var(--bg)',
                      color: 'var(--ink)',
                      boxShadow: '0 1px 4px rgba(0, 0, 0, 0.08)',
                    }
                  : {
                      background: 'transparent',
                      color: 'var(--ink-faint)',
                    }
              }
              aria-pressed={groupByProject}
            >
              <Ic name="folder" size={13} />
              <span>{t('viewFolders')}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                if (groupByProject) {
                  haptics.selection();
                  setGroupByProject(false);
                }
              }}
              className="flex h-[28px] items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium transition-all duration-150 active:scale-95"
              style={
                !groupByProject
                  ? {
                      background: 'var(--bg)',
                      color: 'var(--ink)',
                      boxShadow: '0 1px 4px rgba(0, 0, 0, 0.08)',
                    }
                  : {
                      background: 'transparent',
                      color: 'var(--ink-faint)',
                    }
              }
              aria-pressed={!groupByProject}
            >
              <Ic name="list" size={13} />
              <span>{t('viewFlat')}</span>
            </button>
          </div>

          {/* 全部折叠/展开：仅在文件夹模式且有多组时平滑呈现 */}
          {groupByProject && groups.length > 1 && (
            <button
              type="button"
              onClick={toggleCollapseAll}
              className="flex h-[32px] w-[32px] items-center justify-center rounded-full text-ink-soft transition active:scale-90 active:bg-bg-hover"
              style={{
                background: 'color-mix(in srgb, var(--bg-panel) 85%, transparent)',
                border: '1px solid color-mix(in srgb, var(--line) 45%, transparent)',
              }}
              title={allCollapsed ? t('expandAll') : t('collapseAll')}
              aria-label={allCollapsed ? t('expandAll') : t('collapseAll')}
            >
              <ChevronsUpDown size={15} className="shrink-0" />
            </button>
          )}
        </div>

        {/* 右侧：多选 + 清理 + 搜索 + 排序（34px 舒适触控圆钮） */}
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => {
              if (locked) return;
              haptics.impact('light');
              if (selectionMode) exitBatchMode();
              else {
                setSelectionMode(true);
                setSelectedIds(new Set());
              }
            }}
            disabled={locked}
            aria-label={selectionMode ? t('archivedBatchExit') : t('archivedBatchSelect')}
            title={selectionMode ? t('archivedBatchExit') : t('archivedBatchSelect')}
            className="flex h-[34px] w-[34px] items-center justify-center rounded-full transition active:scale-90 disabled:opacity-50"
            style={
              selectionMode
                ? {
                    background: 'var(--accent-soft)',
                    color: 'var(--accent)',
                    border: '1px solid transparent',
                  }
                : {
                    background: 'color-mix(in srgb, var(--bg-panel) 85%, transparent)',
                    color: 'var(--ink-soft)',
                    border: '1px solid color-mix(in srgb, var(--line) 45%, transparent)',
                  }
            }
          >
            <CheckSquare size={16} className="shrink-0" />
          </button>
          <button
            type="button"
            onClick={() => {
              if (locked) return;
              haptics.impact('light');
              setCleanupSheetOpen(true);
            }}
            disabled={locked}
            aria-label={t('archivedCleanup')}
            title={t('archivedCleanup')}
            className="relative flex h-[34px] w-[34px] items-center justify-center rounded-full transition active:scale-90 disabled:opacity-50"
            style={
              preview || cleanupSheetOpen
                ? {
                    background: 'var(--accent-soft)',
                    color: 'var(--accent)',
                    border: '1px solid transparent',
                  }
                : {
                    background: 'color-mix(in srgb, var(--bg-panel) 85%, transparent)',
                    color: 'var(--ink-soft)',
                    border: '1px solid color-mix(in srgb, var(--line) 45%, transparent)',
                  }
            }
          >
            <CalendarX2 size={16} className="shrink-0" />
            {preview && (
              <span
                className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full ring-2 ring-[var(--bg)]"
                style={{ background: 'var(--accent)' }}
              />
            )}
          </button>

          <button
            type="button"
            onClick={() => {
              if (locked) return;
              haptics.impact('light');
              setSearchOpen(true);
            }}
            disabled={locked}
            aria-label={t('archivedSearch')}
            title={t('archivedSearch')}
            aria-expanded={searchOpen}
            className="relative flex h-[34px] w-[34px] items-center justify-center rounded-full transition active:scale-90 active:bg-bg-hover disabled:opacity-50"
            style={
              searchOpen || searchHasContent
                ? {
                    background: 'var(--accent-soft)',
                    color: 'var(--accent)',
                    border: '1px solid transparent',
                  }
                : {
                    background: 'color-mix(in srgb, var(--bg-panel) 85%, transparent)',
                    color: 'var(--ink-soft)',
                    border: '1px solid color-mix(in srgb, var(--line) 45%, transparent)',
                  }
            }
          >
            <Search size={16} className="shrink-0" />
            {searchHasContent && (
              <span
                className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full ring-2 ring-[var(--bg)]"
                style={{ background: 'var(--accent)' }}
              />
            )}
          </button>

          <MobileSelect<ArchiveSortKey>
            title={t('sortAndView')}
            value={sortKey}
            options={[
              { value: 'archivedAt', label: t('sortArchivedRecent') },
              { value: 'archivedAtAsc', label: t('sortArchivedOldest') },
              { value: 'updatedAt', label: t('sortRecent') },
              { value: 'updatedAtAsc', label: t('sortOldest') },
              { value: 'title', label: t('sortTitle') },
              { value: 'titleDesc', label: t('sortTitleDesc') },
            ]}
            onChange={setSortKey}
            renderTrigger={(selected, openSheet) => {
              const isDefaultSort = sortKey === 'archivedAt';
              return (
                <button
                  type="button"
                  onClick={openSheet}
                  aria-label={selected?.label || t('sortAndView')}
                  title={selected?.label || t('sortAndView')}
                  className="relative flex h-[34px] w-[34px] items-center justify-center rounded-full transition active:scale-90 active:bg-bg-hover"
                  style={
                    !isDefaultSort
                      ? {
                          background: 'var(--accent-soft)',
                          color: 'var(--accent)',
                          border: '1px solid transparent',
                        }
                      : {
                          background: 'color-mix(in srgb, var(--bg-panel) 85%, transparent)',
                          color: 'var(--ink-soft)',
                          border: '1px solid color-mix(in srgb, var(--line) 45%, transparent)',
                        }
                  }
                >
                  <ArrowUpDown size={16} className="shrink-0" />
                  {!isDefaultSort && (
                    <span
                      className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full ring-2 ring-[var(--bg)]"
                      style={{ background: 'var(--accent)' }}
                    />
                  )}
                  <span style={{ position: 'absolute', width: 1, height: 1, padding: 0, margin: -1, overflow: 'hidden', clip: 'rect(0, 0, 0, 0)', whiteSpace: 'nowrap', border: 0 }}>
                    {selected?.label || t('sortRecent')}
                  </span>
                </button>
              );
            }}
          />
        </div>
      </div>

      {/* 批量删除进度横幅：常驻在列表滚动区上方，内嵌唯一的中止出口 */}
      {cleaning && (
        <div
          className="mx-4 mb-2 flex shrink-0 items-center gap-2 rounded-2xl px-3 py-2"
          style={{
            background: 'color-mix(in srgb, var(--err) 8%, transparent)',
            border: '1px solid color-mix(in srgb, var(--err) 22%, transparent)',
          }}
        >
          <BrandSpinner size={14} color="var(--err)" />
          <span
            className="min-w-0 flex-1 truncate text-[12px] font-medium tabular-nums"
            style={{ color: 'var(--ink)' }}
          >
            {t('archivedDeletingProgress', { current: cleaning.current, total: cleaning.total })}
          </span>
          <button
            type="button"
            onClick={stopDeleteFlow}
            disabled={stopRequested}
            className="shrink-0 rounded-full px-2.5 py-1 text-[11.5px] font-medium transition active:scale-95 disabled:opacity-40"
            style={{
              background: 'color-mix(in srgb, var(--err) 14%, transparent)',
              border: '1px solid color-mix(in srgb, var(--err) 32%, transparent)',
              color: 'var(--err)',
            }}
          >
            {t('archivedDeleteStop')}
          </button>
        </div>
      )}

      {/* 滚动列表区：滚动时自动收起在途滑动展开态 */}
      <div
        ref={listRef}
        onScroll={(e) => {
          handleListScroll(e);
          if (useRemoteStore.getState().activeSwipeId) {
            useRemoteStore.getState().setActiveSwipeId(null);
          }
          if (!groupByProject && flatLimit < sortedArchived.length) {
            const el = e.currentTarget;
            if (el.scrollHeight - el.scrollTop - el.clientHeight < 350) {
              setFlatLimit((prev) => Math.min(prev + FLAT_PAGE_SIZE, sortedArchived.length));
            }
          }
        }}
        className="scrollbar-stable min-h-0 flex-1 space-y-2.5 overflow-y-auto pl-4 pr-3 pb-6 [scrollbar-gutter:stable]"
        style={{ scrollbarGutter: 'stable' }}
      >
        {/* 预览清理模式黄色高光横幅 */}
        {preview && (
          <div className="rounded-2xl border border-warn/30 bg-warn/10 p-3 shadow-xs">
            <div className="flex items-center justify-between">
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-warn/20 text-warn">
                  <CalendarX2 size={13} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[12px] font-semibold text-warn">
                    {t('archivedCleanupPreviewTitle', { n: matchCount })}
                  </div>
                  <div className="text-[10px] text-ink-faint">
                    {t('archivedCleanupCutoff', {
                      cutoff: new Date(cutoff).toLocaleDateString(zh ? 'zh-CN' : 'en-US', {
                        year: 'numeric',
                        month: 'numeric',
                        day: 'numeric',
                      }),
                    })}
                  </div>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5 pl-2">
                {matchCount > 0 && (
                  <button
                    type="button"
                    disabled={locked}
                    onClick={() => {
                      if (locked) return;
                      haptics.impact('medium');
                      setConfirmCleanupTargets(cleanupMatches);
                    }}
                    className="rounded-full bg-err px-3 py-1 text-[11px] font-semibold text-white shadow-xs transition active:scale-95 disabled:opacity-50"
                  >
                    {t('archivedDelete')}
                  </button>
                )}
                <button
                  type="button"
                  disabled={locked}
                  onClick={() => {
                    if (locked) return;
                    haptics.impact('light');
                    setPreview(false);
                  }}
                  className="rounded-full border border-line bg-bg px-2.5 py-1 text-[11px] text-ink-soft transition active:scale-95 disabled:opacity-50"
                >
                  {t('archivedCleanupPreviewExit')}
                </button>
              </div>
            </div>
          </div>
        )}

        {!archivedLoaded ? (
          <div className="flex h-full flex-col items-center justify-center gap-2" style={{ color: 'var(--ink-faint)' }}>
            <BrandSpinner size={32} color="var(--brand-star)" />
            <span className="text-[12px]">{connState === 'ready' ? t('syncingArchive') : t('connWaitingDesktop')}</span>
          </div>
        ) : preview && cleanupMatches.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 py-16 text-ink-faint">
            <CalendarX2 size={32} className="opacity-40 text-warn" />
            <span className="text-[13px]">{t('archivedCleanupPreviewEmpty', { n: cleanupDays })}</span>
            <button
              type="button"
              onClick={() => setPreview(false)}
              className="mt-2 rounded-full border border-line px-3.5 py-1 text-[12px] text-ink-soft active:scale-95"
            >
              {t('archivedCleanupPreviewExit')}
            </button>
          </div>
        ) : sortedArchived.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 py-16" style={{ color: 'var(--ink-faint)' }}>
            <Archive size={32} className="opacity-40" />
            <span className="text-[13px]">{t('archivedEmpty')}</span>
          </div>
        ) : groupByProject ? (
          <div className="space-y-3">
            {groups.map((g) => {
              const groupSessionIds = g.sessions.map((s) => s.id);
              const groupState = deriveTriSelectionState(groupSessionIds, selectedIds);
              const groupAllSelected = groupState === 'checked';

              return (
                <div key={g.key} className="space-y-2">
                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => toggleGroup(g.key)}
                    className="flex w-full cursor-pointer select-none items-center gap-2 rounded-[16px] px-3 py-2 text-left transition-all duration-150 active:scale-[0.985]"
                    style={{
                      background: !collapsedGroups[g.key]
                        ? 'color-mix(in srgb, var(--bg-hover) 85%, transparent)'
                        : 'color-mix(in srgb, var(--bg-hover) 50%, transparent)',
                      color: 'var(--ink-soft)',
                    }}
                  >
                    {selectionMode && (
                      <TriStateCheckbox
                        state={groupState}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (locked) return;
                          haptics.selection();
                          selectMultiple(groupSessionIds, !groupAllSelected);
                        }}
                      />
                    )}
                    <span className={`flex shrink-0 self-center transition-colors duration-200 ${!collapsedGroups[g.key] ? 'text-accent' : 'text-ink-faint'}`}>
                      {g.kind === 'workspace' ? (
                        <Ic name="layers" size={13} />
                      ) : g.kind === 'project' ? (
                        <Ic name="folder" size={13} />
                      ) : (
                        <MessageSquare size={13} />
                      )}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium" style={{ color: 'var(--ink)' }}>
                      {g.label}
                    </span>
                    <span
                      className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-mono"
                      style={{ background: 'var(--bg-active)', color: 'var(--ink-faint)' }}
                    >
                      {g.sessions.length}
                    </span>
                    <span
                      className="shrink-0 text-ink-faint"
                      style={{
                        transform: collapsedGroups[g.key] ? 'rotate(0deg)' : 'rotate(90deg)',
                        transition: 'transform 240ms cubic-bezier(0.32, 0.72, 0, 1)',
                      }}
                    >
                      <Ic name="chevR" size={12} />
                    </span>
                  </div>
                  <FolderCollapsibleGroup open={!collapsedGroups[g.key]} skipAnim={skipGroupAnim}>
                    <GroupSessionList
                      groupKey={g.key}
                      sessions={g.sessions}
                      timestampBasis={timestampBasis}
                      busyId={busyId}
                      locked={locked}
                      onOpen={(id) => {
                        if (locked) return;
                        haptics.impact('light');
                        location.hash = `#session/${id}?archive=1`;
                      }}
                      onRestore={handleRestore}
                      onDelete={(s) => {
                        if (locked) return;
                        haptics.impact('light');
                        setConfirmTarget(s);
                      }}
                      selectionMode={selectionMode}
                      selectedIds={selectedIds}
                      onToggleSelect={toggleSelectOne}
                    />
                  </FolderCollapsibleGroup>
                </div>
              );
            })}
          </div>
        ) : (
          <>
            {displayedFlat.map((s) => (
              <ArchivedCard
                key={s.id}
                session={s}
                timestampBasis={timestampBasis}
                busy={locked}
                onOpen={() => {
                  if (locked) return;
                  haptics.impact('light');
                  location.hash = `#session/${s.id}?archive=1`;
                }}
                onRestore={() => handleRestore(s.id)}
                onDelete={() => {
                  if (locked) return;
                  haptics.impact('light');
                  setConfirmTarget(s);
                }}
                selectionMode={selectionMode}
                selected={selectedIds.has(s.id)}
                onToggleSelect={() => toggleSelectOne(s.id)}
              />
            ))}
            {flatLimit < sortedArchived.length && (
              <div className="flex items-center justify-center py-2 text-[11px] text-ink-faint">
                <BrandSpinner size={13} color="var(--accent)" />
                <span className="ml-1.5">{t('loadedProgress', { loaded: displayedFlat.length, total: sortedArchived.length })}</span>
              </div>
            )}
          </>
        )}
      </div>

      <SearchSheet
        open={searchOpen}
        onClose={() => {
          setSearchOpen(false);
          const snapshot = useSearchReturnStore.getState().snapshot;
          if (!canAdoptMobileSearch(snapshot, 'mobile-archive', history.state)) {
            setSearchQuery('');
          }
        }}
        archivedOnly
        onQueryChange={setSearchQuery}
        renderSession={(session, children) => (
          <ArchivedCard
            key={session.id}
            session={session}
            swipeKey={`archive-search:${session.id}`}
            busy={locked || confirmTarget !== null}
            onRestore={() => handleRestore(session.id)}
            onDelete={() => {
              if (locked) return;
              haptics.impact('medium');
              setConfirmTarget(session);
            }}
          >
            {children}
          </ArchivedCard>
        )}
        onSelectSession={(id, msgId) => {
          if (locked) return;
          if (msgId) {
            useRemoteStore.getState().setSearchHighlight({
              sessionId: id,
              messageId: msgId,
              nonce: Date.now(),
            });
          }
          location.hash = `#session/${id}?archive=1`;
        }}
      />
      <HostSessionDeleteConfirm
        sessionIds={confirmTarget?.id}
        open={confirmTarget !== null}
        title={t('archivedDeleteConfirmTitle')}
        message={t('archivedDeleteConfirmMessage')}
        confirmLabel={t('archivedDelete')}
        danger
        busy={busyId === confirmTarget?.id}
        onConfirm={() => void handleDelete()}
        onClose={() => {
          if (busyId !== confirmTarget?.id) setConfirmTarget(null);
        }}
      />

      {/* 按天批量清理抽屉 */}
      <ArchiveCleanupSheet
        open={cleanupSheetOpen}
        onClose={() => setCleanupSheetOpen(false)}
        sessions={sortedArchived}
        days={cleanupDays}
        onDaysChange={(d) => setCleanupDays(d)}
        onPreview={() => setPreview(true)}
        onRunCleanup={() => {
          if (deleting) return;
          setConfirmCleanupTargets(cleanupMatches);
        }}
        onClearAll={() => {
          if (deleting) return;
          setConfirmClearAllOpen(true);
        }}
        busy={deleting}
      />

      {/* 按天批量清理二次确认弹窗 */}
      <HostSessionDeleteConfirm
        sessionIds={confirmCleanupTargets ? confirmCleanupTargets.map((s) => s.id) : null}
        open={confirmCleanupTargets !== null}
        title={t('archivedCleanupConfirmTitle', { n: confirmCleanupTargets?.length ?? 0 })}
        message={t('archivedCleanupConfirmBody')}
        confirmLabel={t('archivedDelete')}
        danger
        busy={deleting}
        onConfirm={() => {
          if (confirmCleanupTargets) void handleBatchDelete(confirmCleanupTargets);
        }}
        onClose={() => { if (!deleting) setConfirmCleanupTargets(null); }}
      />

      {/* 清空全部已归档会话二次确认弹窗 */}
      <HostSessionDeleteConfirm
        sessionIds={confirmClearAllOpen ? archivedSessions.map((s) => s.id) : null}
        open={confirmClearAllOpen}
        title={t('archivedClearAllConfirmTitle')}
        message={t('archivedClearAllConfirmBody', { n: archivedSessions.length })}
        confirmLabel={t('archivedClearAll')}
        danger
        busy={deleting}
        onConfirm={() => void handleClearAll()}
        onClose={() => { if (!deleting) setConfirmClearAllOpen(false); }}
      />
      {/* 底部批量选择操作栏 */}
      {selectionMode && (
        <div
          className="shrink-0 border-t border-line/40 px-4 pt-2.5 pb-[max(10px,env(safe-area-inset-bottom))] shadow-lg transition-all duration-200"
          style={{
            background: 'color-mix(in srgb, var(--bg) 92%, transparent)',
            backdropFilter: 'blur(20px)',
            WebkitBackdropFilter: 'blur(20px)',
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <div
                role="button"
                tabIndex={0}
                onClick={() => {
                  if (locked) return;
                  haptics.selection();
                  toggleSelectAll();
                }}
                className="flex cursor-pointer select-none items-center gap-1.5 text-[12.5px] font-medium transition active:opacity-75"
                style={{ color: 'var(--ink)' }}
              >
                <TriStateCheckbox
                  state={allSelected ? 'checked' : someSelected ? 'indeterminate' : 'unchecked'}
                />
                <span>{t('archivedBatchSelected', { n: selectedIds.size })}</span>
              </div>
              <button
                type="button"
                disabled={locked}
                onClick={() => {
                  if (locked) return;
                  haptics.selection();
                  toggleSelectAll();
                }}
                className="rounded-full px-2 py-0.5 text-[11.5px] text-ink-faint transition active:bg-bg-hover active:text-ink disabled:opacity-50"
              >
                {allSelected ? t('deselectAll') : t('selectAll')}
              </button>
            </div>
            <div className="flex items-center gap-1.5">
              {selectedIds.size > 0 && (
                <>
                  <button
                    type="button"
                    onClick={() => void handleBatchRestore()}
                    disabled={locked}
                    className="rounded-full px-3 py-1.5 text-[12px] font-medium transition active:scale-95 disabled:opacity-50"
                    style={{
                      background: 'color-mix(in srgb, var(--accent) 15%, transparent)',
                      color: 'var(--accent)',
                    }}
                  >
                    {t('archivedBatchRestore', { n: selectedIds.size })}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (locked) return;
                      haptics.impact('medium');
                      const targets = sortedArchived.filter((s) => selectedIds.has(s.id));
                      setConfirmBatchTargets(targets);
                    }}
                    disabled={locked}
                    className="rounded-full bg-err px-3.5 py-1.5 text-[12px] font-semibold text-white shadow-xs transition active:scale-95 disabled:opacity-50"
                  >
                    {t('archivedBatchDelete', { n: selectedIds.size })}
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => {
                  if (locked) return;
                  haptics.impact('light');
                  exitBatchMode();
                }}
                disabled={locked}
                className="rounded-full border border-line bg-bg-panel px-3 py-1.5 text-[12px] text-ink-soft transition active:scale-95 disabled:opacity-50"
              >
                {t('archivedBatchExit')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 批量选择删除二次确认弹窗 */}
      <HostSessionDeleteConfirm
        sessionIds={confirmBatchTargets ? confirmBatchTargets.map((s) => s.id) : null}
        open={confirmBatchTargets !== null}
        title={t('archivedBatchDeleteConfirmTitle', { n: confirmBatchTargets?.length ?? 0 })}
        message={t('archivedBatchDeleteConfirmMessage')}
        confirmLabel={t('archivedDelete')}
        danger
        busy={deleting}
        onConfirm={() => {
          if (confirmBatchTargets) void handleManualBatchDelete(confirmBatchTargets);
        }}
        onClose={() => {
          if (!deleting) setConfirmBatchTargets(null);
        }}
      />
    </div>
  );
}
