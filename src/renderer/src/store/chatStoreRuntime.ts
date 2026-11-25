import type { EngineEvent, EngineEventEnvelope, UnifiedMessage } from '@shared/types';

import { rlog } from '../log/logger';
import {
  applyDesktopEnvelope,
  applyDesktopEnvelopeBatch,
  resetDesktopEnvelopeCursorsForTest,
  type DesktopProjectorHost,
} from './desktopEventProjector';
import { persistDismissMap } from './dismissMap';
import { resetOutboxBridgeForTest } from './outboxBridge';
import {
  bumpSessionUpdatedAt,
  clearSwarmRefreshSeq,
  isBusyStatus,
  mutateUi,
  removePendingMessage,
  sessionTurnBusy,
  stampTurnStart,
  TOWER_DISMISS_KEY,
  turnErrorRetryInFlight,
} from './chatStoreHelpers';
import type { ChatGetFn, ChatSetFn } from './chatStoreTypes';

/** 停止后引擎长时间不确认收尾的看门狗（sessionId → timer）：超时恢复按钮并提示，
 *  防止 notify 型 cancel 返回后用户连点，也防止引擎彻底卡死时按钮永久锁死。 */
export const cancelWatchdogs = new Map<string, ReturnType<typeof setTimeout>>();

/** 仅供单测：清理 Outbox 快照订阅与事件序列游标。 */
export function resetQueueDispatchForTest(): void {
  resetOutboxBridgeForTest();
  resetDesktopEnvelopeCursorsForTest();
}

/** 每会话最近一次 turn.started 的回合号：用于识别迟到的旧回合 turn.ended
 *  （background 自发回合的 local turnId 可能小于当前回合），避免旧收尾
 *  把新回合的活动行锁进终态。
 *  前提：同一 adapter 内 turnId 单调递增（自发回合不早于 prompt 回合）；
 *  adapter 重启后 turnId 归 1，由新的 turn.started 覆盖。 */
export const activityLatestTurn = new Map<string, number>();

/** noteActivity 的 set() 200ms 节流定时器（sessionId → timer）：侧栏
 *  lastActivity 更新频率上限 ~5 次/秒，消除每 delta 触发的副作用。 */
const activityThrottleTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** 节流窗口内最新待发标签（sessionId → label）：后到事件覆盖先到，
 *  避免工具标题/新正文段在窗口内被「首帧语义」丢弃。 */
const activityPendingLabels = new Map<string, string>();

/** 已进入终态、尚未起新回合的会话：丢弃迟到事件，防止旧活动行回填
 *  并遮住被打断列从消息尾扫出的新鲜 step。 */
export const activityTerminalSessions = new Set<string>();

const ACTIVITY_THROTTLE_MS = 200;

/** 渲染层常驻的完整历史条数上限。超出后把最久未触碰的闲置会话消息
 *  从内存卸下（保留 models/modes/bgPending 等轻量 UI 态），下次打开时
 *  再从 messages/<id>.json 水合 —— 功能不丢，内存不再随打开过的会话数
 *  线性增长。活跃/运行中/赛马/sidechat/有排队消息的会话不参与淘汰。 */
const MAX_RESIDENT_HISTORIES = 8;

/** 会话历史最近一次被使用/更新的时间（用于 LRU；不入 store，避免额外渲染）。 */
export const historyTouchedAt = new Map<string, number>();

/** 有组件正在消费该会话消息的 pin 集合。MissionControl 卡片水合后必须
 *  pin 到卸载 —— 否则 evict 把 hydrated 清回 false 后，卡片 effect 会
 *  再次 hydrate，形成抖动循环（此前进入总控台 OOM 的根因）。 */
export const pinnedHistories = new Set<string>();

/** 会话级思考深度落盘串行链（快速连点/快捷键循环时保证最终选择最后落盘）。 */
const effortWriteChains = new Map<string, Promise<void>>();

/** 变更面板点击的解析序号：异步多根解析返回时只允许最新一次点击落地。 */
export const changePreviewSeq = new Map<string, number>();

/** 会话历史加载的单调序号与在途请求（按 bridge 引用去重，避免测试替换 mock 后卡死）。 */
const hydrateSeq = new Map<string, number>();
const inFlightHydrate = new Map<string, { seq: number; bridgeFn: unknown }>();

/** 登记一次历史加载请求：非 force 且同 bridge 已有在途请求时返回 null 跳过重复调用。 */
export function beginHydrateRequest(sessionId: string, bridgeFn: unknown, force: boolean): number | null {
  const inflight = inFlightHydrate.get(sessionId);
  if (!force && inflight && inflight.bridgeFn === bridgeFn) return null;
  const seq = (hydrateSeq.get(sessionId) ?? 0) + 1;
  hydrateSeq.set(sessionId, seq);
  inFlightHydrate.set(sessionId, { seq, bridgeFn });
  return seq;
}

/** 结束对应序号的历史加载在途标记。 */
export function finishHydrateRequest(sessionId: string, seq: number): void {
  if (inFlightHydrate.get(sessionId)?.seq === seq) {
    inFlightHydrate.delete(sessionId);
  }
}

/** 判断加载序号是否仍为该会话最新一次请求（拦截 force / 二次触发后的迟到旧响应）。 */
export function isLatestHydrateRequest(sessionId: string, seq: number): boolean {
  return hydrateSeq.get(sessionId) === seq;
}

/** 选中即预热的防抖与轻量共享运行态标量。 */
export const chatRuntimeFlags = {
  fsEventNonce: 0,
  worktreePendingInflight: false,
  worktreePendingQueued: false,
  opencodeCatalogLoading: false,
  ompCatalogLoading: false,
  engineConfigsLazyAt: 0,
  warmUpTimer: undefined as ReturnType<typeof setTimeout> | undefined,
};

export const WARM_UP_DELAY = 400;

export function touchHistory(sessionId: string): void {
  historyTouchedAt.set(sessionId, Date.now());
}

function canEvictHistory(get: ChatGetFn, sessionId: string): boolean {
  const s = get();
  if (s.activeSessionId === sessionId || pinnedHistories.has(sessionId)) return false;
  if (s.sending[sessionId] || s.dispatching[sessionId] || s.cancelling[sessionId] || s.undoing[sessionId]) return false;
  const meta = s.sessions.find((m) => m.id === sessionId);
  if (!meta) return false;
  if (meta.status === 'running' || meta.status === 'starting' || meta.status === 'awaiting') return false;
  // 赛马角色会话与打开的 sidechat 分支属于活跃视图/编排参与者，不淘汰。
  if (meta.raceId || meta.sidechat) return false;
  if ((s.queues[sessionId]?.length ?? 0) > 0) return false;
  return true;
}

/** 淘汰闲置历史（纯内存卸下视图缓存）：消息权威在主进程 messageStore，
 *  下次打开经 sessionMessagesGet 重新水合即可，淘汰前无需任何落盘。 */
export function evictSessionHistories(set: ChatSetFn, get: ChatGetFn): void {
  const state = get();
  const loaded = Object.keys(state.ui)
    .filter((id) => {
      const ui = state.ui[id];
      return !!ui?.hydrated && ui.messages.length > 0 && canEvictHistory(get, id);
    })
    .sort((a, b) => (historyTouchedAt.get(a) ?? 0) - (historyTouchedAt.get(b) ?? 0));
  if (loaded.length <= MAX_RESIDENT_HISTORIES) return;
  const evictIds = loaded.slice(0, loaded.length - MAX_RESIDENT_HISTORIES);
  for (const id of evictIds) {
    historyTouchedAt.delete(id);
  }
  set((s) => {
    let ui = s.ui;
    for (const id of evictIds) {
      const cur = ui[id];
      if (!cur?.hydrated) continue;
      ui = { ...ui, [id]: { ...cur, messages: [], hydrated: false } };
    }
    return ui === s.ui ? s : { ui };
  });
}

export function persistSessionEffort(sessionId: string, effort: string | undefined): void {
  const prev = effortWriteChains.get(sessionId) ?? Promise.resolve();
  const next = prev
    .then(() => window.cyberslots.sessionSetEffort(sessionId, effort ?? null))
    .catch((err) => {
      // 持久化失败不阻断 UI（本次运行内内存态仍生效）；记日志便于排查。
      rlog.error('chat', 'sessionSetEffort ipc failed', { sessionId }, err);
    });
  effortWriteChains.set(sessionId, next);
}

/** 清除会话的「正在停止」态并撤掉看门狗（turn.ended / 状态回落 / 超时共用）。 */
export function clearCancelling(set: ChatSetFn, sessionId: string): void {
  const timer = cancelWatchdogs.get(sessionId);
  if (timer) {
    clearTimeout(timer);
    cancelWatchdogs.delete(sessionId);
  }
  set((s) => (s.cancelling[sessionId] ? { cancelling: { ...s.cancelling, [sessionId]: false } } : s));
}

/** 从事件流提炼「正在做什么」摘要：工具标题 > 正文首行 > 思考中 > 错误首行。
 *  尾扫最近正文段取首行 + 200ms 节流（窗口内后到值覆盖先到），
 *  避免每个 token 都触发侧栏/看板重渲染。 */
export function clearActivityThrottle(sessionId: string): void {
  activityPendingLabels.delete(sessionId);
  const timer = activityThrottleTimers.get(sessionId);
  if (timer) {
    clearTimeout(timer);
    activityThrottleTimers.delete(sessionId);
  }
}

/** 回合边界/新输入/终态：清掉活动行本身（不只是缓存），避免旧标签
 *  跨回合残留或用户停止后继续显示旧回答。 */
export function clearActivity(set: ChatSetFn, get: ChatGetFn, sessionId: string): void {
  clearActivityThrottle(sessionId);
  if (get().lastActivity[sessionId] === undefined) return;
  set((s) => {
    const next = { ...s.lastActivity };
    delete next[sessionId];
    return { lastActivity: next };
  });
}

export function noteActivity(set: ChatSetFn, get: ChatGetFn, sessionId: string, event: EngineEvent): void {
  // 回合起跑/用户新输入：旧活动行立即失效（含尚未触发的节流定时器）。
  if (event.type === 'turn.started') {
    activityLatestTurn.set(sessionId, event.turnId);
    activityTerminalSessions.delete(sessionId);
    clearActivity(set, get, sessionId);
    return;
  }
  if (event.type === 'user.echo') {
    activityTerminalSessions.delete(sessionId);
    clearActivity(set, get, sessionId);
    return;
  }
  // 终态后的迟到帧（引擎收尾残留/重连重放）不得把旧活动行写回来。
  // error 帧例外仅作乱序兜底（终态帧先到、error 后到）；正常顺序下
  // error 先写入、随后 turn.ended / status 终态会清掉活动行。
  if (activityTerminalSessions.has(sessionId) && event.type !== 'error') return;

  let label: string | undefined;
  if (event.type === 'tool.upsert') {
    label = event.title;
  } else if (event.type === 'thinking.delta') {
    label = get().settings?.language === 'en' ? 'Thinking…' : '思考中…';
  } else if (event.type === 'text.delta' && event.text) {
    // 取「最近一条非空正文」并遇到 user 边界即停：同一 turn 内 steer 后
    // 还没产出新正文时，不要再显示 steer 前的旧回答。
    const msgs = get().ui[sessionId]?.messages ?? [];
    let current: Extract<UnifiedMessage, { kind: 'text' }> | undefined;
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i]!;
      if (m.kind === 'text' && m.text.trim()) {
        current = m;
        break;
      }
      if (m.kind === 'user') break;
    }
    if (current) {
      // 每拍都从当前段取首行：同一消息内首行也会随 appendText 增长
      // （首 delta 可能只有一两个字），不能按 messageId 缓存冻结残词。
      // 先截 400 字符再切行，避免超长单行每拍全量 split。
      label = current.text.trimStart().slice(0, 400).split('\n', 1)[0]!.slice(0, 80);
    }
  } else if (event.type === 'error') {
    label = event.message.split('\n', 1)[0]!.slice(0, 80);
  }
  if (!label) return;
  // 200ms 节流：窗口内后到事件覆盖先到值（工具标题/新正文段不被丢弃）。
  if (activityThrottleTimers.has(sessionId)) {
    if (activityPendingLabels.get(sessionId) !== label) {
      activityPendingLabels.set(sessionId, label);
    }
    return;
  }
  if (get().lastActivity[sessionId] === label) return;
  activityPendingLabels.set(sessionId, label);
  activityThrottleTimers.set(
    sessionId,
    setTimeout(() => {
      activityThrottleTimers.delete(sessionId);
      const latest = activityPendingLabels.get(sessionId);
      activityPendingLabels.delete(sessionId);
      if (latest === undefined || get().lastActivity[sessionId] === latest) return;
      set((s) => ({ lastActivity: { ...s.lastActivity, [sessionId]: latest } }));
    }, ACTIVITY_THROTTLE_MS),
  );
}

export const PROJECTOR_HOST: DesktopProjectorHost = {
  mutateUi,
  removePendingMessage,
  clearCancelling,
  isBusyStatus,
  sessionTurnBusy,
  stampTurnStart,
  bumpSessionUpdatedAt,
  clearActivity,
  noteActivity,
  touchHistory,
  persistDismissMap,
  towerDismissKey: TOWER_DISMISS_KEY,
  activityTerminalSessions,
  activityLatestTurn,
  turnErrorRetryInFlight,
};

/** 引擎事件单条归约入口（导出供测试直喂）。 */
export function applyEnvelope(set: ChatSetFn, get: ChatGetFn, envelope: EngineEventEnvelope): void {
  applyDesktopEnvelope(set, get, PROJECTOR_HOST, envelope);
}

/** 引擎事件批量归约入口（onEngineEvent 原始批次直入：先序检后合批）。 */
export function applyEnvelopeBatch(set: ChatSetFn, get: ChatGetFn, envelopes: readonly EngineEventEnvelope[]): void {
  applyDesktopEnvelopeBatch(set, get, PROJECTOR_HOST, envelopes);
}

/** 清理已删除会话在模块级 Map/Set/Timer 中持有的瞬态状态，防止句柄泄漏。 */
export function cleanupSessionRuntime(sessionId: string): void {
  historyTouchedAt.delete(sessionId);
  pinnedHistories.delete(sessionId);
  const cancelTimer = cancelWatchdogs.get(sessionId);
  if (cancelTimer) clearTimeout(cancelTimer);
  cancelWatchdogs.delete(sessionId);
  clearActivityThrottle(sessionId);
  activityTerminalSessions.delete(sessionId);
  activityLatestTurn.delete(sessionId);
  clearSwarmRefreshSeq(sessionId);
  hydrateSeq.delete(sessionId);
  inFlightHydrate.delete(sessionId);
}
