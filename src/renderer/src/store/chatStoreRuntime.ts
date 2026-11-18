import type { EngineEvent, EngineEventEnvelope, UnifiedMessage } from '@shared/types';

import { rlog } from '../log/logger';
import {
  applyDesktopEnvelope,
  resetDesktopEnvelopeCursorsForTest,
  type DesktopProjectorHost,
} from './desktopEventProjector';
import { persistDismissMap } from './dismissMap';
import {
  isMainOwnedOutbox,
  resetOutboxBridgeForTest,
  scheduleOutboxPersist,
} from './outboxBridge';
import { projectQueuedAttachments } from './queueAttachments';
import { logQueueDispatchDecision, queueDispatchBlockReason } from './queueDispatchDiagnostics';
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

/** 用户主动点过停止的会话 — 下一个 turn.ended 不再自动派发排队消息
 *  （引擎的 stopReason 不统一：opencode 中止后仍报 end_turn，
 *  只看 stopReason 挡不住「点了停止任务还在跑」）。 */
export const stopRequested = new Set<string>();

/**
 * 用户停止闩锁（sessionId）：**持久**记忆「这个会话刚被用户中止过」。
 *
 * 与 `stopRequested` 的区别是关键：后者在 turn.ended 里被 `delete` **消费掉**
 * （一次性），因此 turn.ended 之后的任何自动派发路径都已失忆 —— 实测缺陷：
 * 用户在「有排队消息」时点中止，排队的那条仍被自动发了出去。`queueDispatch`
 * 有 9 个调用点（turn.ended / session.dispatching 结束 / background timeout /
 * 重试链 / 回退补发 …），逐个补判据必漏，故改为在 `dispatchNextQueued` **单点**
 * 设闸。
 *
 * 置位：`cancelSession`（本进程用户停止）与 turn.ended 的 `userStopped` 盖章
 * （覆盖手机端 RPC 中止 —— 它不进本进程 stopRequested 账本）。
 * 解除：新回合起跑（turn.started）或用户再次主动发送 —— 与既有语义
 * 「排队消息保留在队列里，由用户自行删除或**下次回合后再续发**」一致。
 */
export const userStopLatch = new Set<string>();

/** 停止后引擎长时间不确认收尾的看门狗（sessionId → timer）：超时恢复按钮并提示，
 *  防止 notify 型 cancel 返回后用户连点，也防止引擎彻底卡死时按钮永久锁死。 */
export const cancelWatchdogs = new Map<string, ReturnType<typeof setTimeout>>();

/** dispatchNextQueued 的空闲重试定时器（sessionId → timer）：队列已就绪但会话
 *  仍 sending/dispatching 时保留队首，等待这些瞬态结束再补发。 */
export const queueDispatchTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** 「已出队、尚未真正发送」窗口（sessionId）。出队即 splice，但 `sendPromptTo` 要
 *  500ms 后才调用、`sending` 那时才置位；这段状态仍空闲的窗口里，任何同拍的第二次
 *  派发触发都会再摘一条，绕开串行语义。出队置位、该定时器内发送前解除（同一同步块
 *  紧接着置 `sending`，无 await 空窗）。 */
export const queueDispatchArmed = new Set<string>();

/** 仅供单测：清空排队派发的模块级闩锁 / 在途武装 / 重试定时器。
 *
 *  队列本身在 store 里（用例可 `setState` 重置），但这三样是模块级状态：同一测试
 *  文件的相邻用例会互相串味 —— 上个用例 `cancelSession` 留下的 user-stop 闩锁、
 *  或刚出队 500ms 内仍 armed 的在途窗口，会让「本该派发」的下一个用例被判
 *  user-stopped / in-flight，队列原地不动（2026-11-10 全量实测：userStopQueue 与
 *  cancelSteer 各红一条，隔离单跑全绿）。与 `resetXxxLoaderForTest` 同口径。 */
export function resetQueueDispatchForTest(): void {
  userStopLatch.clear();
  queueDispatchArmed.clear();
  for (const timer of queueDispatchTimers.values()) clearTimeout(timer);
  queueDispatchTimers.clear();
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

/** 派发队列下一条（跳过 steering 项）。会话仍忙时不摘队，500ms 后重试。
 *  noRetry：一次性探测（不武装重试定时器）——session.dispatching 结束踢出队用，
 *  避免重试循环悬在整个回合上、覆盖 turn.ended 的 userStopped 扣留语义。 */
export function dispatchNextQueued(get: ChatGetFn, set: ChatSetFn, sessionId: string, opts?: { noRetry?: boolean }): void {
  if (isMainOwnedOutbox()) return;
  const existing = queueDispatchTimers.get(sessionId);
  if (existing) clearTimeout(existing);
  queueDispatchTimers.delete(sessionId);
  const queue = [...(get().queues[sessionId] ?? [])];
  const diagnostic = {
    queueLength: queue.length,
    steeringCount: queue.filter((q) => q.steering).length,
    userStopped: userStopLatch.has(sessionId),
    noRetry: opts?.noRetry === true,
  };
  const idx = queue.findIndex((q) => !q.steering);
  if (idx < 0) {
    logQueueDispatchDecision(get, sessionId, queue.length === 0 ? 'empty' : 'steering', diagnostic);
    return;
  }
  // 在途窗口内的重入一律让位：不武装重试定时器，在途那条发出后由它的回合收尾再续。
  if (queueDispatchArmed.has(sessionId)) {
    logQueueDispatchDecision(get, sessionId, 'in-flight', diagnostic);
    return;
  }
  // 用户停止闩锁：本会话刚被用户中止过 → 不自动派发排队消息（保留在队列里，
  // 由用户自行删除、或在下一个回合起跑后再续发）。设在**单点**是刻意的 ——
  // 队列派发有 9 个调用点（turn.ended / session.dispatching 结束 / background
  // timeout / 重试链 / 回退补发 / 归档还原 …），逐个补判据必漏；实测缺陷正是
  // 「点中止后排队消息仍被自动发出」，而其中一个调用点根本不看 userStopped。
  if (userStopLatch.has(sessionId)) {
    logQueueDispatchDecision(get, sessionId, 'user-stopped', diagnostic);
    return;
  }
  const nextMeta = get().sessions.find((m) => m.id === sessionId);
  // 已归档会话只读：普通用户排队消息保持原样不派发（不重试），还原归档时
  // archiveSession 会重新触发 dispatchNextQueued；cron/auto 自动化来源仍可运行。
  if (nextMeta?.archived && queue[idx]!.source !== 'cron' && queue[idx]!.source !== 'auto') {
    logQueueDispatchDecision(get, sessionId, 'archived', diagnostic);
    return;
  }
  const blockedBy = queueDispatchBlockReason(get, sessionId);
  if (blockedBy) {
    logQueueDispatchDecision(get, sessionId, 'blocked', diagnostic, blockedBy);
    if (opts?.noRetry) return;
    queueDispatchTimers.set(
      sessionId,
      setTimeout(() => {
        queueDispatchTimers.delete(sessionId);
        dispatchNextQueued(get, set, sessionId);
      }, 500),
    );
    return;
  }
  logQueueDispatchDecision(get, sessionId, 'dispatch', diagnostic);
  const [next] = queue.splice(idx, 1);
  queueDispatchArmed.add(sessionId);
  set((s) => ({ queues: { ...s.queues, [sessionId]: queue } }));
  scheduleOutboxPersist(get);
  // 手机端桥接信号：队列行随快照消失到气泡经历史落账之间有空窗（手机只剩
  // Working…）。显式推送「派发消费」让手机端先补 pending 气泡——手动删除/编辑
  // 出队不发此信号，手机端据此精确区分，不会为删除补出幽灵气泡。
  try {
    // 与 flushQueueSync 同口径：图片只给张数，文件引用路径供手机桥接气泡魔法贴切分；
    // 手机上传文档（remote-attachments）不得混进 fileAttachments（见 projectQueuedAttachments）。
    window.cyberslots.remoteQueueConsumed({
      sessionId,
      item: {
        id: next!.id,
        text: next!.text,
        ...projectQueuedAttachments(next!.attachments),
        goal: next!.goal || undefined,
      },
    });
  } catch {
    /* 推送失败静默：空窗不补气泡，回显经 refetch 落账（旧行为） */
  }
  setTimeout(() => {
    queueDispatchArmed.delete(sessionId);
    if (next!.goal) {
      void get().setGoalTo(sessionId, next!.text, next!.attachments);
      return;
    }
    void get().sendPromptTo(
      sessionId,
      next!.text,
      next!.attachments,
      undefined,
      next!.selections,
      undefined,
      next!.source === 'cron' || next!.source === 'auto' ? 'auto' : 'user',
    );
  }, 500);
}

export const PROJECTOR_HOST: DesktopProjectorHost = {
  mutateUi,
  removePendingMessage,
  clearCancelling,
  isBusyStatus,
  sessionTurnBusy,
  stampTurnStart,
  bumpSessionUpdatedAt,
  dispatchNextQueued,
  clearActivity,
  noteActivity,
  touchHistory,
  persistDismissMap,
  towerDismissKey: TOWER_DISMISS_KEY,
  userStopLatch,
  stopRequested,
  activityTerminalSessions,
  activityLatestTurn,
  turnErrorRetryInFlight,
};

/** 引擎事件归约入口（onEngineEvent 合批后逐条调用；导出供测试直喂）。 */
export function applyEnvelope(set: ChatSetFn, get: ChatGetFn, envelope: EngineEventEnvelope): void {
  applyDesktopEnvelope(set, get, PROJECTOR_HOST, envelope);
}

/** 清理已删除会话在模块级 Map/Set/Timer 中持有的瞬态状态，防止句柄泄漏。 */
export function cleanupSessionRuntime(sessionId: string): void {
  historyTouchedAt.delete(sessionId);
  pinnedHistories.delete(sessionId);
  stopRequested.delete(sessionId);
  const cancelTimer = cancelWatchdogs.get(sessionId);
  if (cancelTimer) clearTimeout(cancelTimer);
  cancelWatchdogs.delete(sessionId);
  const queueTimer = queueDispatchTimers.get(sessionId);
  if (queueTimer) clearTimeout(queueTimer);
  queueDispatchTimers.delete(sessionId);
  clearActivityThrottle(sessionId);
  activityTerminalSessions.delete(sessionId);
  activityLatestTurn.delete(sessionId);
  clearSwarmRefreshSeq(sessionId);
}
