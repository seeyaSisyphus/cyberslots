/**
 * BackgroundRailPill — 移动端「后台任务」状态行条（输入框上方 TopRails）。
 *
 * 覆盖没有专属 rail 的长驻后台工作：Monitor（命令/WS 观察）、后台 Bash、异步子代理。
 * Workflow / Tower 各由专属 rail 承载。样式遵循 rails 行条范式：
 * 20px 定宽图标槽、单行摘要、右侧轻量态势；点按整行在输入框上方原地折叠展开
 *（.collapsible），点某条定位到正文对应工具卡。零嵌套框、零视口破坏。
 * 数据源双轨（同一套统一任务形状）：
 *   ① 原生台账 `tasks`（runtime.backgroundTasks，跨引擎 BackgroundTaskRegistry
 *      的远程投影）—— 非空时优先；
 *   ② 旧式消息派生（@shared/backgroundRailState 扫描消息流）—— 无原生台账时回落。
 * 左滑隐藏（SwipeRail）：记录「任务集合签名」，任务有变化（新增/状态跃迁）后
 * 自动重新出现；纯内存记忆，不跨重启。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Activity, Bot, Radar, TerminalSquare } from 'lucide-react';

import { fmtDurationShort } from '@shared/format';
import { isTerminalBackgroundTaskStatus, type BackgroundTaskStatus } from '@shared/backgroundTask';
import { computeBackgroundRailState, isGenericBackgroundTask } from '@shared/backgroundRailState';
import {
  backgroundKindLabelKey,
  isActiveBackgroundItem,
  normalizeDerivedBackgroundItem,
  normalizeNativeBackgroundItem,
  resolveBackgroundRailViewState,
  selectPrimaryBackgroundItem,
  type BackgroundRailItem,
  type BackgroundRailKind,
} from '@shared/backgroundRailView';
import type { RemoteBackgroundTask } from '../rpc/protocol';
import { useT, type MobileMsgKey } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import { useAsyncRailDismiss } from '../hooks/useRailDismiss';
import { useRailExpanded } from '../hooks/useRailExpanded';
import {
  RAIL_KIND_CHIP,
  RAIL_PRESS,
  RailChevron,
  RailHeaderRow,
  RailIconSlot,
  RailTrailSpacer,
} from './RailRow';
import { SwipeRail } from './SwipeRail';
import { haptics } from '../services/haptics';

/** 终态任务在 rail 上的保留窗口（与 @shared/backgroundTask.visibleBackgroundTasks 同口径）。 */
export const BACKGROUND_RAIL_TERMINAL_GRACE_MS = 5000;

export { backgroundRailItemSignature } from '@shared/backgroundRailView';
export type { BackgroundRailItem, BackgroundRailKind } from '@shared/backgroundRailView';

/**
 * 收帧时钟（契约 347/44）：主进程投影的 `elapsedMs` / `settledAgoMs` 是**投影时刻**
 * 的年龄，消费端以收到该帧的本地时刻为锚点外推；同一任务只接受更大的源值
 *（迟到/重复帧不得把表拨回去）。绝不拿本机时钟减远端 `startedAt/updatedAt`。
 */
export interface BackgroundRailClock {
  /** 源年龄 → 当前年龄（本地外推）。源缺失返回 undefined。 */
  advance(key: string, field: 'elapsed' | 'settled', src: number | undefined, now: number): number | undefined;
  /** 丢弃已不在当前任务集里的锚点，避免长会话无限累积。 */
  prune(keys: ReadonlySet<string>): void;
}

export function createBackgroundRailClock(): BackgroundRailClock {
  const anchors = new Map<
    string,
    { elapsed?: { src: number; at: number }; settled?: { src: number; at: number } }
  >();
  return {
    prune(keys) {
      for (const key of anchors.keys()) if (!keys.has(key)) anchors.delete(key);
    },
    advance(key, field, src, now) {
      if (src === undefined) return undefined;
      let rec = anchors.get(key);
      if (!rec) {
        rec = {};
        anchors.set(key, rec);
      }
      const prev = rec[field];
      if (prev) {
        const shown = prev.src + Math.max(0, now - prev.at);
        const candidate = (src > prev.src ? src : prev.src) + Math.max(0, now - (src > prev.src ? now : prev.at));
        if (candidate < shown) return shown;
      }
      if (!prev || src > prev.src) rec[field] = { src, at: now };
      const anchor = rec[field]!;
      return anchor.src + Math.max(0, now - anchor.at);
    },
  };
}

export interface BackgroundRailPillProps {
  sessionId: string;
  messages?: readonly unknown[];
  /** 原生任务台账（runtime.backgroundTasks）。`undefined` = 该会话无台账 → 回落
   *  消息派生；空数组 = 权威「没有任务」，不回落（防已 lost 任务从正文卡复活）。 */
  tasks?: readonly RemoteBackgroundTask[];
  /** 引擎本身是否写入过后台任务台账（`runtime.hasEngineBackgroundLedger`）。
   *  显式 `false` 表示当前 `tasks` 仅含宿主 XAgent 任务，引擎任务仍须合并消息派生并保留计数兜底。 */
  hasEngineLedger?: boolean;
  /** 后台任务计数（runtime.bg）。与 `tasks` **互不替代**：claude / codex / opencode /
   *  kimi / dsh 只发 `background.status` 的 alive/pending 计数、不喂任务级台账，后台
   *  命令也未必产出 `content.background` 工具卡 —— 旧实现只认任务级明细，于是输入框
   *  提示「后台任务运行中」而行条整条消失（2026-10-31 手机端实证）。计数 > 0 且无明细
   *  时出 counts-only 行条，与 placeholder 同源。 */
  bg?: { alive: number; pending: number };
  separator?: boolean;
  onLocate?: (msgId: string) => void;
  /** `ask` 模式已就绪待手动回传的子代理结果数。 */
  askReturnCount?: number;
  /** 稳定任务 id 集（缺列表时由共享签名退回数量）。 */
  askReturnKey?: string | null;
  /** 回传 RPC 是否在途。 */
  askReturnDispatching?: boolean;
  /** 点击主行「回传结果 (N)」触发回传；返回 false 时由行条弹失败提示。 */
  onDispatchAskReturn?: () => Promise<boolean>;
}

function kindIcon(kind: BackgroundRailKind): JSX.Element {
  switch (kind) {
    case 'monitor':
      return <Radar size={13} strokeWidth={2} />;
    case 'subagent':
      return <Bot size={13} strokeWidth={2} />;
    case 'command':
    case 'shell':
    case 'terminal':
      return <TerminalSquare size={13} strokeWidth={2} />;
    default:
      return <Activity size={13} strokeWidth={2} />;
  }
}

function kindLabel(kind: BackgroundRailKind, t: (key: MobileMsgKey) => string): string {
  return t(backgroundKindLabelKey(kind));
}

/** 原生任务是否仍在 rail 可见窗口内：活跃任务常驻，终态任务保留 5s 后淡出。 */
function isVisibleRailItem(item: BackgroundRailItem, now: number): boolean {
  if (!isTerminalBackgroundTaskStatus(item.status as BackgroundTaskStatus)) return true;
  return item.settledAt !== undefined && now - item.settledAt < BACKGROUND_RAIL_TERMINAL_GRACE_MS;
}

/** 判定当前会话的引擎本身是否拥有任务级台账（排除仅含 owner:'host' 宿主任务的情形）。 */
function resolveHasEngineLedger(
  tasks: readonly RemoteBackgroundTask[] | undefined,
  hasEngineLedger: boolean | undefined,
): boolean {
  if (hasEngineLedger !== undefined) return hasEngineLedger;
  if (tasks === undefined) return false;
  if (tasks.length > 0 && tasks.every((task) => task.owner === 'host')) return false;
  return true;
}

function buildToolCallMessageIdMap(messages: readonly unknown[]): ReadonlyMap<string, string> | undefined {
  let map: Map<string, string> | undefined;
  for (const raw of messages) {
    if (typeof raw !== 'object' || raw === null) continue;
    const msg = raw as { kind?: unknown; id?: unknown; toolCallId?: unknown };
    if (msg.kind === 'tool_call' && typeof msg.toolCallId === 'string' && typeof msg.id === 'string') {
      if (!map) map = new Map();
      map.set(msg.toolCallId, msg.id);
    }
  }
  return map;
}

/**
 * 归一化 rail 任务列表（**含已超出保留窗口的终态任务** —— 签名必须稳定，
 * 否则终态任务退场会被误判成「任务变化」让已隐藏的行条重新弹出）。
 * 引擎具备任务级台账时（`resolveHasEngineLedger === true`）以原生为准（空数组 = 确实没有任务，
 * 不得回落派生）；仅含宿主任务或无台账引擎则保留消息派生并与其合并。
 */
export function buildBackgroundRailItems(
  tasks: readonly RemoteBackgroundTask[] | undefined,
  messages: readonly unknown[],
  now: number = Date.now(),
  clock?: BackgroundRailClock,
  hasEngineLedger?: boolean,
): BackgroundRailItem[] {
  const engineLedger = resolveHasEngineLedger(tasks, hasEngineLedger);
  let nativeItems: BackgroundRailItem[] = [];
  if (tasks !== undefined) {
    const generic = tasks.filter(isGenericBackgroundTask);
    const needsToolCallLookup = generic.some((task) => task.messageId === undefined && task.toolCallId !== undefined);
    const toolCallMap = needsToolCallLookup ? buildToolCallMessageIdMap(messages) : undefined;
    nativeItems = generic.map((task) => {
      const active = isActiveBackgroundItem(task);
      const key = `native:${task.id}`;
      const elapsedMs = active
        ? (clock?.advance(key, 'elapsed', task.elapsedMs, now) ?? task.elapsedMs)
        : task.elapsedMs;
      // 终态保留窗：主进程投影的 `settledAgoMs` 是投影时刻的年龄，收帧后本地外推。
      const settledAgoMs = active
        ? undefined
        : (clock?.advance(key, 'settled', task.settledAgoMs, now) ?? task.settledAgoMs);
      const resolvedMessageId =
        task.messageId ?? (task.toolCallId !== undefined ? toolCallMap?.get(task.toolCallId) : undefined);
      return normalizeNativeBackgroundItem(
        resolvedMessageId !== undefined && task.messageId === undefined
          ? { ...task, messageId: resolvedMessageId }
          : task,
        {
          elapsedMs,
          settledAt: settledAgoMs !== undefined ? now - settledAgoMs : undefined,
        },
      );
    });
    clock?.prune(new Set(nativeItems.map((item) => item.key)));
    if (engineLedger) return nativeItems;
  }
  const state = computeBackgroundRailState(messages, now);
  const derivedItems = state ? state.tasks.map(normalizeDerivedBackgroundItem) : [];
  return nativeItems.length > 0 ? [...nativeItems, ...derivedItems] : derivedItems;
}

/** 当前应展示的任务：活跃任务 + 终态保留窗口内的任务。 */
export function visibleBackgroundRailItems(
  items: readonly BackgroundRailItem[],
  now: number = Date.now(),
): BackgroundRailItem[] {
  return items.filter((item) => isVisibleRailItem(item, now));
}

/**
 * 行条可见性（会话页 railSlots.active 与行条本体**同源**，防两处判据漂移）。
 * 计数兜底与行条一致：无任务级明细但 `bg.alive + bg.pending > 0` 时同样可见 ——
 * 输入框 placeholder 已按同一计数提示「后台任务运行中」，rail 不得整条消失。
 *
 * **计数兜底只在引擎没有任务级台账时成立**（`tasks === undefined`）：台账一旦存在，
 * 计数就由台账解释 —— 条目全被专属 rail（workflow / 塔）过滤掉时再出一行不可展开的
 * 「后台任务 · 运行中」，就是与专属 rail 重复的死行（2026-11-04 dsh workflow 实证）。
 */
export function hasVisibleBackgroundRail(args: {
  tasks: readonly RemoteBackgroundTask[] | undefined;
  hasEngineLedger?: boolean;
  messages: readonly unknown[];
  bg: { alive: number; pending: number } | undefined;
  dismissed: string | undefined;
  askReturnCount?: number;
  askReturnKey?: string | null;
  now?: number;
  clock?: BackgroundRailClock;
}): boolean {
  const now = args.now ?? Date.now();
  const engineLedger = resolveHasEngineLedger(args.tasks, args.hasEngineLedger);
  const allItems = buildBackgroundRailItems(args.tasks, args.messages, now, args.clock, args.hasEngineLedger);
  const visible = visibleBackgroundRailItems(allItems, now);
  const state = resolveBackgroundRailViewState({
    allItems,
    visibleItemCount: visible.length,
    counts: args.bg,
    hasTaskLedger: engineLedger,
    askReturnCount: args.askReturnCount,
    askReturnKey: args.askReturnKey,
  });
  if (!state.active) return false;
  // 签名用全量任务（含已退场终态）：退场不是「任务变化」，不得让已隐藏行条复现。
  return state.signature !== args.dismissed;
}

/** 封装会话页行条可见性与终态 5s 自动退场定时器，与 `BackgroundRailPill` 同源并控制页面体积。 */
export function useBackgroundRailVisible(args: {
  sessionId?: string;
  tasks: readonly RemoteBackgroundTask[] | undefined;
  hasEngineLedger?: boolean;
  messages: readonly unknown[];
  bg: { alive: number; pending: number } | undefined;
  dismissed: string | undefined;
  askReturnCount?: number;
  askReturnKey?: string | null;
}): boolean {
  const [clockTick, setClockTick] = useState(0);
  const clockRef = useRef<BackgroundRailClock | null>(null);
  if (!clockRef.current) clockRef.current = createBackgroundRailClock();
  const clockSessionRef = useRef(args.sessionId);
  useEffect(() => {
    if (clockSessionRef.current === args.sessionId) return;
    clockSessionRef.current = args.sessionId;
    clockRef.current = createBackgroundRailClock();
    setClockTick((n) => n + 1);
  }, [args.sessionId]);

  useEffect(() => {
    const tasks = args.tasks ?? [];
    if (tasks.length === 0) return;
    const now = Date.now();
    const items = buildBackgroundRailItems(tasks, [], now, clockRef.current ?? undefined);
    const expiring = items.some(
      (item) =>
        isTerminalBackgroundTaskStatus(item.status as BackgroundTaskStatus) &&
        item.settledAt !== undefined &&
        now - item.settledAt < BACKGROUND_RAIL_TERMINAL_GRACE_MS,
    );
    if (!expiring) return;
    const timer = setTimeout(() => setClockTick((n) => n + 1), 1000);
    return () => clearTimeout(timer);
  }, [args.tasks, clockTick]);

  return useMemo(
    () =>
      hasVisibleBackgroundRail({
        tasks: args.tasks,
        hasEngineLedger: args.hasEngineLedger,
        messages: args.messages,
        bg: args.bg,
        dismissed: args.dismissed,
        askReturnCount: args.askReturnCount,
        askReturnKey: args.askReturnKey,
        clock: clockRef.current ?? undefined,
      }),
    [
      args.tasks,
      args.hasEngineLedger,
      args.bg?.alive,
      args.bg?.pending,
      args.messages,
      args.dismissed,
      args.askReturnCount,
      args.askReturnKey,
      clockTick,
    ],
  );
}

export default function BackgroundRailPill({
  sessionId,
  messages,
  tasks,
  hasEngineLedger,
  bg,
  separator = false,
  onLocate,
  askReturnCount = 0,
  askReturnKey = null,
  askReturnDispatching = false,
  onDispatchAskReturn,
}: BackgroundRailPillProps): JSX.Element | null {
  const t = useT();
  const dismissed = useRemoteStore((s) => s.backgroundRailDismissed[sessionId]);
  const dismiss = useRemoteStore((s) => s.dismissBackgroundRail);
  const showToast = useRemoteStore((s) => s.showToast);
  const [now, setNow] = useState(() => Date.now());
  // 收帧锚点表：跨渲染保持（源年龄只在前进时重锚，迟到/重复帧不回拨）。
  const clockRef = useRef<BackgroundRailClock | null>(null);
  if (!clockRef.current) clockRef.current = createBackgroundRailClock();
  const clock = clockRef.current;
  const clockSessionRef = useRef(sessionId);
  useEffect(() => {
    if (clockSessionRef.current === sessionId) return;
    clockSessionRef.current = sessionId;
    clockRef.current = createBackgroundRailClock();
    setNow(Date.now());
  }, [sessionId]);

  const engineLedger = resolveHasEngineLedger(tasks, hasEngineLedger);
  const allItems = useMemo(
    () => buildBackgroundRailItems(tasks, messages ?? [], now, clock, hasEngineLedger),
    [tasks, messages, now, clock, hasEngineLedger],
  );
  const items = useMemo(() => visibleBackgroundRailItems(allItems, now), [allItems, now]);
  const activeCount = useMemo(() => items.filter(isActiveBackgroundItem).length, [items]);
  // 计数兜底：**没有引擎任务级台账**的引擎（claude / codex / opencode）仍在报在途 →
  // 出 counts-only 行条（与输入框 placeholder 同一计数源），不可展开（没有内容可展开）。
  // 引擎台账存在时（`engineLedger === true`）不走这条路：条目为空就是「没有通用后台任务」，
  // 在途计数可能全属专属 rail（dsh workflow / 塔），出了也是重复的死行。
  const {
    countsTotal,
    countsOnly,
    askCount,
    hasAskReturn,
    signature,
    active,
  } = resolveBackgroundRailViewState({
    allItems,
    visibleItemCount: items.length,
    counts: bg,
    hasTaskLedger: engineLedger,
    askReturnCount,
    askReturnKey,
  });
  // 签名用全量任务（含已退场终态）：退场不是「任务变化」，不得让已隐藏行条复现。
  const needsTick = items.length > 0 || countsOnly;
  const expandable = items.length > 0;

  useEffect(() => {
    if (!needsTick) return;
    // 激活瞬间先对一次表：长时间无任务后 `now` 可能陈旧，不能拿旧时钟算首帧。
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [needsTick]);

  // 离场态派生自「正在关闭的签名」：任务真变化（新增/状态跃迁）时离场态自动
  // 失效，行条带新内容原地弹出；落库复核 / 撤销 / 卸载与切会话清理全部
  // 收口到共享状态机。
  const { dismissing, handleDismiss, handleUndoDismiss } = useAsyncRailDismiss({
    signature,
    resetKey: sessionId,
    onCommit: (committedKey) => dismiss(sessionId, committedKey),
    onUndo: () => dismiss(sessionId, ''),
  });
  // 展开态是用户交互偏好（默认收起），按 session 持久化；离场/不可展开只是临时抑制，不写偏好。
  const { open, toggle } = useRailExpanded({
    sessionId,
    railId: 'background',
    canExpand: expandable,
    suppressed: dismissing,
  });

  if (!active) return null;
  if (dismissed === signature) return null;

  const current = selectPrimaryBackgroundItem(items);

  const locate = (messageId: string): void => {
    haptics.impact('light');
    onLocate?.(messageId);
  };

  // 展开态下完整列表已在下方展示，主行不再复读单任务标题与单任务事件/耗时（与 QueueRailPill 同口径）。
  const showHeaderPreview = !(expandable && open);
  const badgeCount = countsOnly ? countsTotal : activeCount;
  const primaryTitle = !showHeaderPreview
    ? undefined
    : countsOnly
      ? t('bgRailRunning')
      : current
        ? current.title
        : hasAskReturn
          ? t('xagentAskReturnReady', { n: askCount })
          : undefined;

  const toggleOpen = (): void => {
    haptics.impact('light');
    toggle();
  };

  const handleDispatchAskReturn = (): void => {
    if (!onDispatchAskReturn || askReturnDispatching) return;
    haptics.impact('medium');
    void onDispatchAskReturn().then((ok) => {
      if (!ok) showToast(t('xagentAskReturnFailed'));
    });
  };

  const askReturnBtn = hasAskReturn ? (
    <button
      type="button"
      data-xagent-return-btn
      disabled={askReturnDispatching || !onDispatchAskReturn}
      onClick={(e) => {
        e.stopPropagation();
        handleDispatchAskReturn();
      }}
      className={`inline-flex h-5 shrink-0 items-center rounded bg-accent/15 px-1.5 text-[10.5px] font-medium leading-none text-accent disabled:cursor-not-allowed disabled:opacity-50 ${RAIL_PRESS}`}
    >
      {t('xagentAskReturnBtn', { n: askCount })}
    </button>
  ) : null;

  return (
    <SwipeRail
      onDismiss={handleDismiss}
      onUndoDismiss={handleUndoDismiss}
      dismissToastText={t('bgRailDismissToast')}
      dismissing={dismissing}
      separator={separator}
      style={{ background: 'transparent' }}
    >
      <RailHeaderRow
        icon={<Activity size={12} strokeWidth={2} />}
        iconClassName="text-accent"
        title={t('bgRailTitle')}
        badge={
          badgeCount > 1 && (
            <span className="shrink-0 text-[10.5px] font-normal tabular-nums text-ink-faint">
              ({badgeCount})
            </span>
          )
        }
        summary={primaryTitle}
        summaryClassName="min-w-0 flex-1 truncate font-medium text-ink"
        trailing={
          showHeaderPreview &&
          !countsOnly &&
          (current?.eventCount != null || current?.elapsedMs != null) ? (
            <>
              {current.eventCount != null && (
                <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-ink-faint">
                  {t('bgRailEvents', { n: current.eventCount })}
                </span>
              )}
              {current.elapsedMs != null && (
                <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-ink-faint">
                  {fmtDurationShort(current.elapsedMs)}
                </span>
              )}
            </>
          ) : undefined
        }
        actions={askReturnBtn}
        expanded={expandable ? open : undefined}
        ariaLabel={expandable ? (open ? t('bgRailCollapse') : t('bgRailExpand')) : undefined}
        onClick={expandable ? toggleOpen : undefined}
        chevron={expandable ? 'auto' : 'spacer'}
      />

      {/* 原地展开：使用 .collapsible 实现平滑手风琴折叠展开，零视口破坏；
          内嵌滚动容器必须挂 .no-scrollbar（契约 49）：.scroll-quiet 会占 4px 滚动条槽位，
          任务数超出 max-h-48 时把展开项右侧「事件 / 耗时」整体左推 4px，与主行错位。 */}
      <div className={`collapsible ${open && expandable ? 'open' : ''}`}>
        <div>
          <div
            className="border-t max-h-48 overflow-y-auto overscroll-contain no-scrollbar p-1 bg-bg-panel/40"
            style={{ borderColor: 'color-mix(in srgb, var(--line) 35%, transparent)' }}
          >
            {items.map((item) => {
              const infoBody = (
                <>
                  <RailIconSlot className="text-accent/80">
                    {kindIcon(item.kind)}
                  </RailIconSlot>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 leading-5">
                      <span className={RAIL_KIND_CHIP}>{kindLabel(item.kind, t)}</span>
                      <span className="truncate font-medium text-ink">
                        {item.title}
                      </span>
                    </div>
                    {/* 子代理行只保留任务身份与耗时：thinking / tool:xxx 属实时执行过程，
                        用户明确不需要在后台任务行条里跟随。 */}
                    {item.progressText && item.kind !== 'subagent' && (
                      <div className="mt-0.5 truncate font-mono text-[10.5px] text-ink-faint">
                        {item.progressText}
                      </div>
                    )}
                    {item.error && (
                      <div className="mt-0.5 break-words text-[10.5px] text-err">
                        {item.error}
                      </div>
                    )}
                  </div>
                  {(item.eventCount != null || item.elapsedMs != null) && (
                    <div className="flex shrink-0 items-center gap-1.5 self-center">
                      {item.eventCount != null && (
                        <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-ink-faint">
                          {t('bgRailEvents', { n: item.eventCount })}
                        </span>
                      )}
                      {item.elapsedMs != null && (
                        <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-ink-faint">
                          {fmtDurationShort(item.elapsedMs)}
                        </span>
                      )}
                    </div>
                  )}
                </>
              );
              const handleItemClick = (): void => {
                if (item.messageId) {
                  locate(item.messageId);
                } else {
                  haptics.impact('light');
                }
              };
              return (
                <div key={item.key}>
                  <button
                    type="button"
                    onClick={handleItemClick}
                    className={`flex w-full items-start gap-1.5 rounded-xl px-2 py-1.5 text-left text-[11.5px] ${RAIL_PRESS}`}
                    style={{ color: 'var(--ink)' }}
                  >
                    {infoBody}
                    {item.messageId ? <RailChevron className="self-center" /> : <RailTrailSpacer />}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </SwipeRail>
  );
}
