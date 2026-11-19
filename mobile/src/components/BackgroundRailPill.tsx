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
import { Activity, Bot, ChevronRight, Radar, Square, TerminalSquare } from 'lucide-react';

import { fmtDurationShort } from '@shared/format';
import {
  isActiveBackgroundTask,
  isTerminalBackgroundTaskStatus,
  type BackgroundTaskKind,
  type BackgroundTaskStatus,
} from '@shared/backgroundTask';
import {
  computeBackgroundRailState,
  isGenericBackgroundTask,
  type BackgroundTaskKind as DerivedBackgroundTaskKind,
  type BackgroundRailTask as DerivedBackgroundRailTask,
} from '@shared/backgroundRailState';
import type { RemoteBackgroundTask, ToolCallStatus } from '../rpc/protocol';
import { useT, type MobileMsgKey } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import {
  RAIL_KIND_CHIP,
  RAIL_PRESS,
  RailChevron,
  RailIconSlot,
  RailRow,
  RailRowButton,
  RailTrailSpacer,
} from './RailRow';
import { SwipeRail } from './SwipeRail';
import { haptics } from '../services/haptics';

/** 终态任务在 rail 上的保留窗口（与 @shared/backgroundTask.visibleBackgroundTasks 同口径）。 */
export const BACKGROUND_RAIL_TERMINAL_GRACE_MS = 5000;

/** 统一任务视图的 kind：原生台账九种 + 消息派生的 `command`。 */
export type BackgroundRailKind = BackgroundTaskKind | DerivedBackgroundTaskKind;

/** 行条与抽屉共用的任务形状（原生台账 / 消息派生在此归一）。 */
export interface BackgroundRailItem {
  /** 稳定键：来源前缀防 native id 与消息 id 撞车。 */
  key: string;
  kind: BackgroundRailKind;
  status: BackgroundTaskStatus | ToolCallStatus;
  title: string;
  progressText?: string;
  /** 失败态错误摘要（展开列表展示，同桌面 BackgroundRail）。 */
  error?: string;
  eventCount?: number;
  elapsedMs?: number;
  /** 终态落定时刻（**本地时钟**：由收帧锚点换算，仅终态原生任务有值）。
   *  保留窗口按 `now - settledAt` 计算，全程本地时钟，不跨端减时间戳。 */
  settledAt?: number;
  /** 正文定位锚点（原生 = link.messageId；派生 = 消息 id）；缺省 = 只展开详情。 */
  messageId?: string;
  /** Host-owned（如 `xagent:<taskId>`）且当前可中止时的原始任务 id。 */
  hostCancelId?: string;
}

/**
 * 收帧时钟（契约 347/44）：主进程投影的 `elapsedMs` / `settledAgoMs` 是**投影时刻**
 * 的年龄，消费端以收到该帧的本地时刻为锚点外推；同一任务只接受更大的源值
 *（迟到/重复帧不得把表拨回去）。绝不拿本机时钟减远端 `startedAt/updatedAt`。
 */
export interface BackgroundRailClock {
  /** 源年龄 → 当前年龄（本地外推）。源缺失返回 undefined。 */
  advance(key: string, field: 'elapsed' | 'settled', src: number | undefined, now: number): number | undefined;
}

export function createBackgroundRailClock(): BackgroundRailClock {
  const anchors = new Map<
    string,
    { elapsed?: { src: number; at: number }; settled?: { src: number; at: number } }
  >();
  return {
    advance(key, field, src, now) {
      if (src === undefined) return undefined;
      let rec = anchors.get(key);
      if (!rec) {
        rec = {};
        anchors.set(key, rec);
      }
      const prev = rec[field];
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
  /** 回传 RPC 是否在途。 */
  askReturnDispatching?: boolean;
  /** 点击主行「回传结果 (N)」触发回传；返回 false 时由行条弹失败提示。 */
  onDispatchAskReturn?: () => Promise<boolean>;
  /** 展开区点击 host-owned（如 xagent:）任务的中止钮。 */
  onCancelHostTask?: (taskId: string) => Promise<boolean>;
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
  switch (kind) {
    case 'monitor':
      return t('bgRailMonitor');
    case 'subagent':
      return t('bgRailSubagent');
    case 'command':
    case 'shell':
    case 'terminal':
      return t('bgRailCommand');
    default:
      return t('bgRailOther');
  }
}

function nativeRailItem(task: RemoteBackgroundTask, now: number, clock?: BackgroundRailClock): BackgroundRailItem {
  const active = isActiveBackgroundTask(task);
  const key = `native:${task.id}`;
  const elapsedMs = active
    ? (clock?.advance(key, 'elapsed', task.elapsedMs, now) ?? task.elapsedMs)
    : task.elapsedMs;
  // 终态保留窗：主进程投影的 `settledAgoMs` 是投影时刻的年龄，收帧后本地外推。
  const settledAgoMs = active
    ? undefined
    : (clock?.advance(key, 'settled', task.settledAgoMs, now) ?? task.settledAgoMs);
  const hostCancelId =
    task.owner === 'host' && task.cancellable === true && task.id.startsWith('xagent:')
      ? task.id
      : undefined;
  return {
    key,
    kind: task.kind,
    status: task.status,
    title: task.title,
    progressText: task.progressText,
    ...(task.error !== undefined ? { error: task.error } : {}),
    eventCount: task.eventCount,
    elapsedMs,
    settledAt: settledAgoMs !== undefined ? now - settledAgoMs : undefined,
    messageId: task.messageId,
    ...(hostCancelId !== undefined ? { hostCancelId } : {}),
  };
}

function derivedRailItem(task: DerivedBackgroundRailTask): BackgroundRailItem {
  return {
    key: `derived:${task.messageId}`,
    kind: task.kind,
    status: task.status,
    title: task.title,
    progressText: task.detail,
    eventCount: task.eventCount,
    elapsedMs: task.elapsedTimeMs,
    messageId: task.messageId,
  };
}

/** 原生任务是否仍在 rail 可见窗口内：活跃任务常驻，终态任务保留 5s 后淡出。 */
function isVisibleRailItem(item: BackgroundRailItem, now: number): boolean {
  if (!isTerminalBackgroundTaskStatus(item.status as BackgroundTaskStatus)) return true;
  return item.settledAt !== undefined && now - item.settledAt <= BACKGROUND_RAIL_TERMINAL_GRACE_MS;
}

/**
 * 归一化 rail 任务列表（**含已超出保留窗口的终态任务** —— 签名必须稳定，
 * 否则终态任务退场会被误判成「任务变化」让已隐藏的行条重新弹出）。
 * `tasks !== undefined` = 原生台账**权威**（空数组 = 确实没有任务，不得回落派生，
 * 否则已 lost / 已终态的任务会被正文卡复活）；`undefined` = 无台账引擎才回落派生。
 */
export function buildBackgroundRailItems(
  tasks: readonly RemoteBackgroundTask[] | undefined,
  messages: readonly unknown[],
  now: number = Date.now(),
  clock?: BackgroundRailClock,
): BackgroundRailItem[] {
  if (tasks !== undefined) {
    return tasks.filter(isGenericBackgroundTask).map((task) => nativeRailItem(task, now, clock));
  }
  const state = computeBackgroundRailState(messages, now);
  return state ? state.tasks.map(derivedRailItem) : [];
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
/** 统一推导 rail 当前签名：tasks / countsOnly 保持原口径，并叠加 `|ask:N` 防隐藏后新结果漏弹出。 */
function computeBackgroundRailSignature(args: {
  allItems: readonly BackgroundRailItem[];
  countsOnly: boolean;
  bg: { alive: number; pending: number } | undefined;
  askCount: number;
}): string {
  const base = args.countsOnly
    ? `bgPending:${args.bg!.alive}:${args.bg!.pending}`
    : backgroundRailItemSignature(args.allItems);
  if (args.askCount <= 0) return base;
  return base ? `${base}|ask:${args.askCount}` : `xagent|ask:${args.askCount}`;
}

export function hasVisibleBackgroundRail(args: {
  tasks: readonly RemoteBackgroundTask[] | undefined;
  messages: readonly unknown[];
  bg: { alive: number; pending: number } | undefined;
  dismissed: string | undefined;
  askReturnCount?: number;
  now?: number;
  clock?: BackgroundRailClock;
}): boolean {
  const now = args.now ?? Date.now();
  const allItems = buildBackgroundRailItems(args.tasks, args.messages, now, args.clock);
  const visible = visibleBackgroundRailItems(allItems, now);
  const countsTotal = args.bg ? args.bg.alive + args.bg.pending : 0;
  const countsOnly = args.tasks === undefined && visible.length === 0 && countsTotal > 0;
  const askCount = Math.max(0, args.askReturnCount ?? 0);
  if (visible.length === 0 && !countsOnly && askCount <= 0) return false;
  // 签名用全量任务（含已退场终态）：退场不是「任务变化」，不得让已隐藏行条复现。
  const signature = computeBackgroundRailSignature({
    allItems,
    countsOnly,
    bg: args.bg,
    askCount,
  });
  return signature !== args.dismissed;
}

/** 封装会话页行条可见性与终态 5s 自动退场定时器，与 `BackgroundRailPill` 同源并控制页面体积。 */
export function useBackgroundRailVisible(args: {
  tasks: readonly RemoteBackgroundTask[] | undefined;
  messages: readonly unknown[];
  bg: { alive: number; pending: number } | undefined;
  dismissed: string | undefined;
  askReturnCount?: number;
}): boolean {
  const [clockTick, setClockTick] = useState(0);
  const clockRef = useRef<BackgroundRailClock | null>(null);
  if (!clockRef.current) clockRef.current = createBackgroundRailClock();

  useEffect(() => {
    const tasks = args.tasks ?? [];
    if (tasks.length === 0) return;
    const now = Date.now();
    const items = buildBackgroundRailItems(tasks, [], now, clockRef.current ?? undefined);
    const expiring = items.some(
      (item) =>
        isTerminalBackgroundTaskStatus(item.status as BackgroundTaskStatus) &&
        item.settledAt !== undefined &&
        now - item.settledAt <= BACKGROUND_RAIL_TERMINAL_GRACE_MS,
    );
    if (!expiring) return;
    const timer = setTimeout(() => setClockTick((n) => n + 1), 1000);
    return () => clearTimeout(timer);
  }, [args.tasks, clockTick]);

  return useMemo(
    () =>
      hasVisibleBackgroundRail({
        tasks: args.tasks,
        messages: args.messages,
        bg: args.bg,
        dismissed: args.dismissed,
        askReturnCount: args.askReturnCount,
        clock: clockRef.current ?? undefined,
      }),
    [args.tasks, args.bg?.alive, args.bg?.pending, args.messages, args.dismissed, args.askReturnCount, clockTick],
  );
}

/** 结构签名：只含**活跃**任务的身份 / 类型 / 状态，顺序无关；进度与耗时不得入签名。
 *  终态任务不计入 —— 它们退场（保留窗结束 / 主进程剪枝）不是「任务变化」，计入会
 *  让已隐藏的行条无端重新弹出；活跃任务进入终态时签名本来就会变化。 */
export function backgroundRailItemSignature(items: readonly BackgroundRailItem[]): string {
  return items
    .filter((item) => isActiveRailItem(item))
    .map((item) => `${item.key}:${item.kind}:${item.status}`)
    .sort()
    .join('|');
}

/** 活跃判据（终态任务在保留窗口内仍展示，但不计入「运行中」）。 */
function isActiveRailItem(item: BackgroundRailItem): boolean {
  return !isTerminalBackgroundTaskStatus(item.status as BackgroundTaskStatus);
}

export default function BackgroundRailPill({
  sessionId,
  messages,
  tasks,
  bg,
  separator = false,
  onLocate,
  askReturnCount = 0,
  askReturnDispatching = false,
  onDispatchAskReturn,
  onCancelHostTask,
}: BackgroundRailPillProps): JSX.Element | null {
  const t = useT();
  const dismissed = useRemoteStore((s) => s.backgroundRailDismissed[sessionId]);
  const dismiss = useRemoteStore((s) => s.dismissBackgroundRail);
  const showToast = useRemoteStore((s) => s.showToast);
  const [open, setOpen] = useState(false);
  const [dismissingSig, setDismissingSig] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  // 收帧锚点表：跨渲染保持（源年龄只在前进时重锚，迟到/重复帧不回拨）。
  const clockRef = useRef<BackgroundRailClock | null>(null);
  if (!clockRef.current) clockRef.current = createBackgroundRailClock();
  const clock = clockRef.current;
  /** 210ms 离场动画的定时器：撤销必须在它落账前取消，否则撤销后仍会隐藏。 */
  const dismissTimerRef = useRef<number | null>(null);

  const allItems = useMemo(
    () => buildBackgroundRailItems(tasks, messages ?? [], now, clock),
    [tasks, messages, now, clock],
  );
  const items = useMemo(() => visibleBackgroundRailItems(allItems, now), [allItems, now]);
  const activeCount = useMemo(() => items.filter(isActiveRailItem).length, [items]);
  // 计数兜底：**没有任务级台账**的引擎（claude / codex / opencode）仍在报在途 →
  // 出 counts-only 行条（与输入框 placeholder 同一计数源），不可展开（没有内容可展开）。
  // 台账存在时（`tasks !== undefined`）不走这条路：条目为空就是「没有通用后台任务」，
  // 在途计数可能全属专属 rail（dsh workflow / 塔），出了也是重复的死行。
  const countsTotal = bg ? bg.alive + bg.pending : 0;
  const countsOnly = tasks === undefined && items.length === 0 && countsTotal > 0;
  const askCount = Math.max(0, askReturnCount);
  const hasAskReturn = askCount > 0;
  // 签名用全量任务（含已退场终态）：退场不是「任务变化」，不得让已隐藏行条复现。
  const signature = computeBackgroundRailSignature({
    allItems,
    countsOnly,
    bg,
    askCount,
  });
  const active = items.length > 0 || countsOnly || hasAskReturn;
  const needsTick = items.length > 0 || countsOnly;

  useEffect(() => {
    if (!needsTick) return;
    // 激活瞬间先对一次表：长时间无任务后 `now` 可能陈旧，不能拿旧时钟算首帧。
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [needsTick]);

  // 离场态派生自「正在关闭的签名」：任务真变化（新增/状态跃迁）时离场态自动
  // 失效，行条带新内容原地弹出（与 ShadowGitPill / ChangesStatusPill 同手法）。
  const dismissing = dismissingSig !== null && dismissingSig === signature;

  if (!active) return null;
  if (dismissed === signature) return null;

  const current = items.filter(isActiveRailItem).at(-1) ?? items[items.length - 1];

  const locate = (messageId: string): void => {
    haptics.impact('light');
    setOpen(false);
    onLocate?.(messageId);
  };

  const handleDismiss = (): void => {
    if (dismissing) return;
    const clickedSig = signature;
    setDismissingSig(clickedSig);
    setOpen(false);
    if (dismissTimerRef.current !== null) window.clearTimeout(dismissTimerRef.current);
    dismissTimerRef.current = window.setTimeout(() => {
      dismissTimerRef.current = null;
      dismiss(sessionId, clickedSig);
      setDismissingSig(null);
    }, 210);
  };

  const handleUndoDismiss = (): void => {
    if (dismissTimerRef.current !== null) {
      window.clearTimeout(dismissTimerRef.current);
      dismissTimerRef.current = null;
    }
    dismiss(sessionId, '');
    setDismissingSig(null);
  };

  const expandable = items.length > 0;
  const badgeCount = countsOnly ? countsTotal : activeCount;
  const primaryTitle = countsOnly
    ? t('bgRailRunning')
    : current
      ? current.title
      : hasAskReturn
        ? t('xagentAskReturnReady', { n: askCount })
        : undefined;

  const toggleOpen = (): void => {
    haptics.impact('light');
    setOpen((v) => !v);
  };

  const handleDispatchAskReturn = (): void => {
    if (!onDispatchAskReturn || askReturnDispatching) return;
    haptics.impact('medium');
    void onDispatchAskReturn().then((ok) => {
      if (!ok) showToast(t('xagentAskReturnFailed'));
    });
  };

  const rowSummary = (
    <>
      <RailIconSlot className="text-accent">
        <Activity size={12} strokeWidth={2} />
      </RailIconSlot>
      <span className="shrink-0 font-medium" style={{ color: 'var(--ink)' }}>
        {t('bgRailTitle')}
      </span>
      {badgeCount > 1 && (
        <span className="shrink-0 text-[10.5px] font-normal tabular-nums text-ink-faint">
          ({badgeCount})
        </span>
      )}
      <span className="min-w-0 flex-1 truncate font-medium text-ink">
        {primaryTitle}
      </span>
      {!countsOnly && current?.eventCount != null && (
        <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-ink-faint">
          {t('bgRailEvents', { n: current.eventCount })}
        </span>
      )}
      {!countsOnly && current?.elapsedMs != null && (
        <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-ink-faint">
          {fmtDurationShort(current.elapsedMs)}
        </span>
      )}
    </>
  );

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
      {!expandable ? (
        <RailRow style={{ color: 'var(--ink-faint)' }}>
          {rowSummary}
          {askReturnBtn}
          <RailTrailSpacer />
        </RailRow>
      ) : hasAskReturn ? (
        <RailRow style={{ color: 'var(--ink-faint)' }}>
          <RailRowButton
            variant="bare"
            expanded={open}
            ariaLabel={open ? t('bgRailCollapse') : t('bgRailExpand')}
            style={{ color: 'var(--ink-faint)' }}
            onClick={toggleOpen}
          >
            {rowSummary}
          </RailRowButton>
          {askReturnBtn}
          <button
            type="button"
            aria-label={open ? t('bgRailCollapse') : t('bgRailExpand')}
            onClick={toggleOpen}
            className={`flex h-5 w-5 shrink-0 items-center justify-center ${RAIL_PRESS}`}
          >
            <RailChevron expanded={open} />
          </button>
        </RailRow>
      ) : (
        <RailRowButton
          expanded={open}
          ariaLabel={open ? t('bgRailCollapse') : t('bgRailExpand')}
          style={{ color: 'var(--ink-faint)' }}
          onClick={toggleOpen}
        >
          {rowSummary}
          <RailChevron expanded={open} />
        </RailRowButton>
      )}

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
                  {item.hostCancelId ? (
                    <div
                      className="flex w-full items-start gap-1.5 rounded-xl px-2 py-1.5 text-[11.5px]"
                      style={{ color: 'var(--ink)' }}
                    >
                      <button
                        type="button"
                        onClick={handleItemClick}
                        className={`flex min-w-0 flex-1 items-start gap-1.5 text-left ${RAIL_PRESS}`}
                      >
                        {infoBody}
                      </button>
                      <button
                        type="button"
                        data-xagent-cancel={item.hostCancelId}
                        aria-label={t('xagentCancelTask')}
                        title={t('xagentCancelTask')}
                        onClick={(e) => {
                          e.stopPropagation();
                          haptics.impact('medium');
                          void onCancelHostTask?.(item.hostCancelId!);
                        }}
                        className={`flex h-5 w-5 shrink-0 items-center justify-center self-center rounded text-ink-faint hover:text-err ${RAIL_PRESS}`}
                      >
                        <Square size={10} />
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={handleItemClick}
                      className={`flex w-full items-start gap-1.5 rounded-xl px-2 py-1.5 text-left text-[11.5px] ${RAIL_PRESS}`}
                      style={{ color: 'var(--ink)' }}
                    >
                      {infoBody}
                      {item.messageId ? (
                        <RailIconSlot className="text-ink-faint self-center">
                          <ChevronRight size={12} className="shrink-0" />
                        </RailIconSlot>
                      ) : (
                        <RailTrailSpacer />
                      )}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </SwipeRail>
  );
}
