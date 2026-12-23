import { samplePayloadBytes, type PayloadSizeSample } from '@shared/channelPerfPolicy';
import { SessionScopedRegistry } from '@shared/sessionScopedRegistry';
import { UNIFIED_MESSAGE_KNOWN_FIELDS } from '@shared/types';
import type { EngineEvent, EngineEventEnvelope, UnifiedMessage } from '@shared/types';
import { hasActiveBackgroundWork } from '@shared/toolPresentation';

import { rlog } from '../log/logger';
import { residentThrashTracker } from '../log/perfMonitor';
import {
  applyDesktopEnvelope,
  applyDesktopEnvelopeBatch,
  forgetDesktopSessionEnvelopeState,
  resetDesktopEnvelopeCursorsForTest,
  type DesktopProjectorHost,
} from './desktopEventProjector';
import { useRaceStore } from './raceStore';
import { forgetInteractionSession } from './interactionStateStore';
import { forgetLiveTail, onHistoriesEvicted } from './chatStoreLiveTail';
import { persistDismissMap } from './dismissMap';
import { resetOutboxBridgeForTest } from './outboxBridge';
import {
  bumpSessionUpdatedAt,
  clearAllPromptDispatchEpochsForTest,
  clearSwarmRefreshSeq,
  forgetPromptDispatchTrack,
  isBusyStatus,
  mutateUi,
  mutateUiBatch,
  removePendingMessage,
  sessionTurnBusy,
  stampTurnStart,
  TOWER_DISMISS_KEY,
  turnErrorRetryInFlight,
} from './chatStoreHelpers';
import type { ChatGetFn, ChatSetFn, ResidentHistoryStats } from './chatStoreTypes';

const sessionRuntimeResources = new SessionScopedRegistry({ evictionPolicy: { kind: 'session-bound' } });

/** 停止后引擎长时间不确认收尾的看门狗（sessionId → timer）：超时恢复按钮并提示，
 *  防止 notify 型 cancel 返回后用户连点，也防止引擎彻底卡死时按钮永久锁死。 */
export const cancelWatchdogs = new Map<string, ReturnType<typeof setTimeout>>();

/** 仅供单测：清理 Outbox 快照订阅、延迟淘汰定时器与事件序列游标。 */
export function resetQueueDispatchForTest(): void {
  resetOutboxBridgeForTest();
  resetDesktopEnvelopeCursorsForTest();
  clearAllPromptDispatchEpochsForTest();
  modelSwitchTracks.clear();
  modelSwitchSeqBySession.clear();
  effortWriteChains.clear();
  if (evictDebounceTimer !== undefined) {
    clearTimeout(evictDebounceTimer);
    evictDebounceTimer = undefined;
  }
  if (chatRuntimeFlags.warmUpTimer !== undefined) {
    clearTimeout(chatRuntimeFlags.warmUpTimer);
    chatRuntimeFlags.warmUpTimer = undefined;
  }
  clearMissionWarmUpTimer();
  deferredEvict = undefined;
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

/** 节流窗口内最新待发标签（sessionId → 待定项）：后到事件覆盖先到；
 *  `text.delta` 仅记延迟计算标记，在 200ms 回调触发时才扫描最近正文段并只取首 400 字，
 *  避免每条 delta 都扫描消息数组并对长 ConsString 做整串 `.trim()` 扁平化。 */
type PendingActivityEntry =
  | { kind: 'label'; label: string }
  | { kind: 'text'; fallback?: string };
const activityPendingLabels = sessionRuntimeResources.createMap<string, PendingActivityEntry>();

/** 已进入终态、尚未起新回合的会话：丢弃迟到事件，防止旧活动行回填
 *  并遮住被打断列从消息尾扫出的新鲜 step。 */
export const activityTerminalSessions = new Set<string>();

const ACTIVITY_THROTTLE_MS = 200;

/** 渲染层常驻的完整历史条数上限与近似字节预算（UTF-16 估算）。
 *  超出任一阈值后按 LRU 卸下最久未触碰的闲置会话消息（保留轻量 UI 态），
 *  防止长对话/已结束赛马/后台未水合流把渲染进程堆推向近 GB。 */
export const MAX_RESIDENT_HISTORIES = 8;
export const MAX_RESIDENT_HISTORY_BYTES = 24 * 1024 * 1024;
const EVICT_DEBOUNCE_MS = 2_000;
let evictDebounceTimer: ReturnType<typeof setTimeout> | undefined;
let deferredEvict: { set: ChatSetFn; get: ChatGetFn; blockedBySessionId: string } | undefined;

const messagesBytesCache = new WeakMap<readonly UnifiedMessage[], number>();

export const MESSAGE_UNKNOWN_FIELD_MAX_DEPTH = 4;
export const MESSAGE_UNKNOWN_FIELD_MAX_NODES = 128;

export function sampleUnknownMessageFieldBytes(message: UnifiedMessage): PayloadSizeSample {
  return samplePayloadBytes(
    message,
    MESSAGE_UNKNOWN_FIELD_MAX_DEPTH,
    MESSAGE_UNKNOWN_FIELD_MAX_NODES,
    UNIFIED_MESSAGE_KNOWN_FIELDS,
    -1,
  );
}

export function estimateMessagesBytes(messages: readonly UnifiedMessage[]): number {
  const cached = messagesBytesCache.get(messages);
  if (cached !== undefined) return cached;
  let bytes = 0;
  for (const m of messages) {
    bytes += 128 + sampleUnknownMessageFieldBytes(m).bytes;
    if ('text' in m && typeof m.text === 'string') bytes += m.text.length * 2;
    if (m.kind === 'tool_call') {
      bytes += (m.title?.length ?? 0) * 2;
      const c = m.content;
      if (c) {
        if (c.text) bytes += c.text.length * 2;
        if (c.patch) bytes += c.patch.length * 2;
        if (c.command) bytes += c.command.length * 2;
        if (c.diff) {
          bytes += (c.diff.oldText?.length ?? 0) * 2 + (c.diff.newText?.length ?? 0) * 2;
        }
        if (c.progress?.tail) {
          for (const line of c.progress.tail) bytes += line.length * 2;
        }
        if (c.progress?.transcript) {
          for (const entry of c.progress.transcript) {
            bytes += 64;
            if ('text' in entry && typeof entry.text === 'string') bytes += entry.text.length * 2;
          }
        }
      }
    } else if (m.kind === 'error') {
      bytes += (m.message?.length ?? 0) * 2;
    }
  }
  messagesBytesCache.set(messages, bytes);
  return bytes;
}

/** 会话历史最近一次被使用/更新的时间（用于 LRU；不入 store，避免额外渲染）。 */
export const historyTouchedAt = new Map<string, number>();

/** 有组件正在消费该会话消息的 pin 引用计数表。MissionControl 卡片/QuickZoom 水合后必须
 *  pin 到卸载 —— 否则 evict 把 hydrated 清回 false 后，卡片 effect 会再次 hydrate，
 *  形成抖动循环（此前进入总控台 OOM 的根因）。多处同时持有同一会话时按引用计数保护。 */
const pinnedHistoryCounts = new Map<string, number>();

export function pinHistoryRef(id: string): number {
  const next = (pinnedHistoryCounts.get(id) ?? 0) + 1;
  pinnedHistoryCounts.set(id, next);
  return next;
}

/** 递减历史 pin 引用计数；仅当引用归零（真正释放为可淘汰）时返回 true。 */
export function unpinHistoryRef(id: string): boolean {
  const cur = pinnedHistoryCounts.get(id);
  if (!cur) return false;
  if (cur <= 1) {
    pinnedHistoryCounts.delete(id);
    return true;
  }
  pinnedHistoryCounts.set(id, cur - 1);
  return false;
}

export function isHistoryPinned(id: string): boolean {
  return (pinnedHistoryCounts.get(id) ?? 0) > 0;
}

export function getHistoryPinCount(id: string): number {
  return pinnedHistoryCounts.get(id) ?? 0;
}

/** 兼容旧调用方与测试夹具的 Set 形态适配器（底层真源为引用计数表 pinnedHistoryCounts）。 */
export const pinnedHistories = {
  has: (id: string): boolean => isHistoryPinned(id),
  add: (id: string): void => {
    pinHistoryRef(id);
  },
  delete: (id: string): boolean => unpinHistoryRef(id),
  clear: (): void => {
    pinnedHistoryCounts.clear();
  },
  get size(): number {
    return pinnedHistoryCounts.size;
  },
  [Symbol.iterator]: () => pinnedHistoryCounts.keys(),
};

/** 会话级思考深度落盘串行链（快速连点/快捷键循环时保证最终选择最后落盘）。 */
const effortWriteChains = new Map<string, Promise<void>>();

/** 会话级切模型请求代次与最后权威模型（防止 O→A→B 连续切换时 B 失败错误回滚到未生效的乐观模型 A）。 */
interface ModelSwitchTrack {
  seq: number;
  inFlight: number;
  confirmedUiModel: string;
  confirmedMetaModel: string | undefined;
}
const modelSwitchTracks = new Map<string, ModelSwitchTrack>();
const modelSwitchSeqBySession = sessionRuntimeResources.createMap<string, number>();

export function currentModelSwitchSeq(sessionId: string): number {
  return modelSwitchSeqBySession.get(sessionId) ?? 0;
}

/** 登记一次切模型请求；同会话已有在途请求时保留并发前最后权威模型，不被前序乐观值覆盖。 */
export function beginModelSwitch(
  sessionId: string,
  curUiModel: string,
  curMetaModel: string | undefined,
): number {
  const seq = (modelSwitchSeqBySession.get(sessionId) ?? 0) + 1;
  modelSwitchSeqBySession.set(sessionId, seq);
  const existing = modelSwitchTracks.get(sessionId);
  if (existing && existing.inFlight > 0) {
    existing.seq = seq;
    existing.inFlight += 1;
    return seq;
  }
  modelSwitchTracks.set(sessionId, {
    seq,
    inFlight: 1,
    confirmedUiModel: curUiModel,
    confirmedMetaModel: curMetaModel,
  });
  return seq;
}

/** 结束一次成功的切模型请求；仅当为该会话最新代次时返回 true 并推进权威模型。 */
export function finishModelSwitchSuccess(sessionId: string, seq: number, modelId: string): boolean {
  const track = modelSwitchTracks.get(sessionId);
  if (!track) return false;
  track.inFlight = Math.max(0, track.inFlight - 1);
  const isLatest = track.seq === seq;
  if (isLatest) {
    track.confirmedUiModel = modelId;
    track.confirmedMetaModel = modelId;
  }
  if (track.inFlight === 0) modelSwitchTracks.delete(sessionId);
  return isLatest;
}

/** 结束一次失败的切模型请求；仅最新代次需要回滚，且回滚目标恒为并发爆发前最后权威模型。 */
export function finishModelSwitchError(
  sessionId: string,
  seq: number,
): { shouldRollback: boolean; uiModel: string; metaModel: string | undefined } {
  const track = modelSwitchTracks.get(sessionId);
  if (!track) return { shouldRollback: false, uiModel: '', metaModel: undefined };
  track.inFlight = Math.max(0, track.inFlight - 1);
  const isLatest = track.seq === seq;
  const uiModel = track.confirmedUiModel;
  const metaModel = track.confirmedMetaModel;
  if (track.inFlight === 0) modelSwitchTracks.delete(sessionId);
  return { shouldRollback: isLatest, uiModel, metaModel };
}

/** 该会话是否仍有本地在途的 setModel 请求。 */
export function hasInFlightModelSwitch(sessionId: string): boolean {
  return (modelSwitchTracks.get(sessionId)?.inFlight ?? 0) > 0;
}

/** 变更面板点击的解析序号：异步多根解析返回时只允许最新一次点击落地。 */
export const changePreviewSeq = new Map<string, number>();

/** 会话历史加载的单调序号与在途请求（按 bridge 引用去重，避免测试替换 mock 后卡死）。 */
const hydrateSeq = new Map<string, number>();
const inFlightHydrate = new Map<string, { seq: number; bridgeFn: unknown }>();

/** 登记一次历史加载请求：非 force 且同 bridge 已有在途请求时返回 null 跳过重复调用。 */
export function beginHydrateRequest(sessionId: string, bridgeFn: unknown, force: boolean): number | null {
  const inflight = inFlightHydrate.get(sessionId);
  if (!force && inflight && inflight.bridgeFn === bridgeFn) return null;
  residentThrashTracker.noteReload(sessionId);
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
  engineConfigsLazyAt: 0,
  warmUpTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  missionWarmUpTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  missionWarmUpSessionId: null as string | null,
};

export function clearMissionWarmUpTimer(sessionId?: string): void {
  if (sessionId && chatRuntimeFlags.missionWarmUpSessionId !== sessionId) return;
  if (chatRuntimeFlags.missionWarmUpTimer !== undefined) {
    clearTimeout(chatRuntimeFlags.missionWarmUpTimer);
    chatRuntimeFlags.missionWarmUpTimer = undefined;
  }
  chatRuntimeFlags.missionWarmUpSessionId = null;
}

export const WARM_UP_DELAY = 400;

export function touchHistory(sessionId: string): void {
  historyTouchedAt.set(sessionId, Date.now());
  // O(1) 指针比较：仅在活跃会话确实切离此前阻塞淘汰的 running 会话时补跑延迟淘汰，流式热路径零扫描。
  if (deferredEvict && deferredEvict.get().activeSessionId !== deferredEvict.blockedBySessionId) {
    flushDeferredEvictSessionHistories();
  }
}

function isOpenSidechat(s: ReturnType<ChatGetFn>, sessionId: string): boolean {
  const sidechats = s.sidechats;
  if (!sidechats) return false;
  for (const ids of Object.values(sidechats)) {
    if (ids?.includes(sessionId)) return true;
  }
  return false;
}

function canEvictHistory(get: ChatGetFn, sessionId: string): boolean {
  const s = get();
  if (s.activeSessionId === sessionId || isHistoryPinned(sessionId) || inFlightHydrate.has(sessionId)) return false;
  if (
    s.sending[sessionId] ||
    s.dispatching[sessionId] ||
    s.dispatchAcked?.[sessionId] ||
    s.cancelling[sessionId] ||
    s.undoing[sessionId]
  ) {
    return false;
  }
  const retry = s.turnRetry?.[sessionId];
  if (retry && retry.phase !== 'exhausted') return false;
  const ui = s.ui[sessionId];
  if (hasActiveBackgroundWork(ui?.bgPending, ui?.backgroundTasks?.tasks)) return false;
  const meta = s.sessions.find((m) => m.id === sessionId);
  // 元数据尚未同步到前端的新建会话不误淘汰；真正已删除会话由 onSessionMetasChanged / deleteSession 显式清理。
  if (!meta) return false;
  if (meta.status === 'running' || meta.status === 'starting' || meta.status === 'awaiting') return false;
  // 赛马角色会话：仅保护仍在进行中或当前正打开查看的赛马，已终态且未打开的允许按 LRU 卸下消息缓存。
  if (meta.raceId) {
    const raceState = useRaceStore.getState();
    const race = raceState.races[meta.raceId];
    if (raceState.activeRaceId === meta.raceId) return false;
    if (race && race.stage !== 'done') return false;
  }
  // sidechat 仅在仍挂载于当前打开的右侧面板时免淘汰。
  if (meta.sidechat && isOpenSidechat(s, sessionId)) return false;
  if ((s.queues[sessionId]?.length ?? 0) > 0) return false;
  return true;
}

export type { ResidentHistoryStats };

/** 统计当前渲染层常驻历史（ui.messages 非空）的条数与估算字节占用，供视口 pin 上限与预算裁剪决策。 */
export function getResidentHistoryStats(get: ChatGetFn): ResidentHistoryStats {
  const state = get();
  let totalCount = 0;
  let evictableCount = 0;
  let pinnedCount = 0;
  let totalBytes = 0;
  let evictableBytes = 0;
  let pinnedBytes = 0;
  for (const [id, ui] of Object.entries(state.ui)) {
    if (!ui || ui.messages.length === 0) continue;
    const bytes = estimateMessagesBytes(ui.messages);
    totalCount += 1;
    totalBytes += bytes;
    if (isHistoryPinned(id)) {
      pinnedCount += 1;
      pinnedBytes += bytes;
    } else if (canEvictHistory(get, id)) {
      evictableCount += 1;
      evictableBytes += bytes;
    }
  }
  return { totalCount, evictableCount, pinnedCount, totalBytes, evictableBytes, pinnedBytes };
}

/** 淘汰闲置历史（纯内存卸下视图缓存）：消息权威在主进程 messageStore，
 *  下次打开经 sessionMessagesGet 重新水合即可，淘汰前无需任何落盘。
 *  字节预算只统计可淘汰闲置集合，避免单个大活跃会话把全部轻型闲置标签清零。 */
export function evictSessionHistories(set: ChatSetFn, get: ChatGetFn): void {
  deferredEvict = undefined;
  const state = get();
  let evictableBytes = 0;
  const candidates: Array<{ id: string; bytes: number; touchedAt: number }> = [];
  for (const [id, ui] of Object.entries(state.ui)) {
    if (!ui || ui.messages.length === 0) continue;
    if (!canEvictHistory(get, id)) continue;
    const bytes = estimateMessagesBytes(ui.messages);
    evictableBytes += bytes;
    candidates.push({ id, bytes, touchedAt: historyTouchedAt.get(id) ?? 0 });
  }
  if (candidates.length === 0) return;
  if (candidates.length <= MAX_RESIDENT_HISTORIES && evictableBytes <= MAX_RESIDENT_HISTORY_BYTES) return;
  candidates.sort((a, b) => a.touchedAt - b.touchedAt);

  const evictIds: string[] = [];
  let remaining = candidates.length;
  for (const item of candidates) {
    if (remaining <= MAX_RESIDENT_HISTORIES && evictableBytes <= MAX_RESIDENT_HISTORY_BYTES) break;
    evictIds.push(item.id);
    remaining -= 1;
    evictableBytes -= item.bytes;
    historyTouchedAt.delete(item.id);
  }
  if (evictIds.length === 0) return;
  residentThrashTracker.noteEvictions(evictIds);
  const evictedSnapshots: Array<{ id: string; messages: UnifiedMessage[]; updatedAt: number }> = [];
  for (const id of evictIds) {
    const cur = state.ui[id];
    if (!cur || !cur.hydrated || cur.messages.length === 0) continue;
    const meta = state.sessions.find((m) => m.id === id);
    evictedSnapshots.push({ id, messages: cur.messages, updatedAt: meta?.updatedAt ?? 0 });
  }
  set((s) => {
    let ui = s.ui;
    for (const id of evictIds) {
      const cur = ui[id];
      if (!cur || cur.messages.length === 0) continue;
      ui = { ...ui, [id]: { ...cur, messages: [], hydrated: false } };
    }
    return ui === s.ui ? s : { ui };
  });
  onHistoriesEvicted(evictedSnapshots);
}

/** 防抖触发闲置历史淘汰（供 turn.ended / 状态回落调用，避免后台/子代理流长驻内存；
 *  仅当当前焦点会话处于 running 流式输出时避让延后并记录唤醒标记，awaiting 等非流式态照常淘汰）。 */
export function scheduleEvictSessionHistories(set: ChatSetFn, get: ChatGetFn): void {
  if (evictDebounceTimer !== undefined) return;
  evictDebounceTimer = setTimeout(() => {
    evictDebounceTimer = undefined;
    const s = get();
    const activeId = s.activeSessionId;
    const activeMeta = activeId ? s.sessions.find((m) => m.id === activeId) : undefined;
    if (activeId && activeMeta?.status === 'running') {
      deferredEvict = { set, get, blockedBySessionId: activeId };
      return;
    }
    deferredEvict = undefined;
    evictSessionHistories(set, get);
  }, EVICT_DEBOUNCE_MS);
}

/** 若此前因焦点会话 running 而延后了历史淘汰，在焦点会话离开 running / 切换 / 删除后补排一次。 */
export function flushDeferredEvictSessionHistories(set?: ChatSetFn, get?: ChatGetFn): void {
  const pending = deferredEvict;
  if (!pending) return;
  const nextSet = set ?? pending.set;
  const nextGet = get ?? pending.get;
  const s = nextGet();
  const activeId = s.activeSessionId;
  const activeMeta = activeId ? s.sessions.find((m) => m.id === activeId) : undefined;
  if (activeId && activeMeta?.status === 'running') {
    deferredEvict = { set: nextSet, get: nextGet, blockedBySessionId: activeId };
    return;
  }
  deferredEvict = undefined;
  scheduleEvictSessionHistories(nextSet, nextGet);
}

export async function enqueueEffortWrite(
  sessionId: string,
  effort: string | undefined,
): Promise<{ ok: boolean; error?: unknown }> {
  const prev = effortWriteChains.get(sessionId) ?? Promise.resolve();
  let result: { ok: boolean; error?: unknown } = { ok: true };
  const next = prev
    .then(() => window.cyberslots.sessionSetEffort(sessionId, effort ?? null))
    .then(() => undefined)
    .catch((err) => {
      // 持久化失败不阻断 UI（交互式入口会额外提示并对账；非交互路径仅记日志）。
      rlog.error('chat', 'sessionSetEffort ipc failed', { sessionId }, err);
      result = { ok: false, error: err };
    });
  effortWriteChains.set(sessionId, next);
  await next;
  return result;
}

export function persistSessionEffort(sessionId: string, effort: string | undefined): void {
  void enqueueEffortWrite(sessionId, effort);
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

/** 取正文首行非空预览（先切前 400 字符再 trimStart，避免对 100KB+ ConsString 全串 .trim() 扁平化）。 */
function firstLinePreview(text: string): string | undefined {
  const len = text.length;
  if (len === 0) return undefined;
  const head = len > 400 ? text.slice(0, 400) : text;
  const trimmed = head.trimStart();
  if (trimmed.length > 0) {
    const nl = trimmed.indexOf('\n');
    return (nl >= 0 ? trimmed.slice(0, nl) : trimmed).slice(0, 80);
  }
  if (len <= 400) return undefined;
  const rest = text.trimStart();
  if (!rest) return undefined;
  const nl = rest.indexOf('\n');
  return (nl >= 0 ? rest.slice(0, nl) : rest).slice(0, 80);
}

/** 取「最近一条非空正文」首行，遇到 user 边界即停（steer 后未出新正文不回退旧回答）。 */
function extractTextActivityLabel(msgs: readonly UnifiedMessage[] | undefined): string | undefined {
  if (!msgs || msgs.length === 0) return undefined;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]!;
    if (m.kind === 'text') {
      const preview = firstLinePreview(m.text);
      if (preview) return preview;
    } else if (m.kind === 'user') {
      break;
    }
  }
  return undefined;
}

function scheduleActivityFlush(set: ChatSetFn, get: ChatGetFn, sessionId: string): void {
  activityThrottleTimers.set(
    sessionId,
    setTimeout(() => {
      activityThrottleTimers.delete(sessionId);
      const pending = activityPendingLabels.get(sessionId);
      activityPendingLabels.delete(sessionId);
      if (!pending) return;
      const latest =
        pending.kind === 'text'
          ? (extractTextActivityLabel(get().ui[sessionId]?.messages) ?? pending.fallback)
          : pending.label;
      if (latest === undefined || get().lastActivity[sessionId] === latest) return;
      set((s) => ({ lastActivity: { ...s.lastActivity, [sessionId]: latest } }));
    }, ACTIVITY_THROTTLE_MS),
  );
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

  if (event.type === 'text.delta') {
    if (!event.text) return;
    const prev = activityPendingLabels.get(sessionId);
    if (activityThrottleTimers.has(sessionId)) {
      if (prev?.kind !== 'text') {
        activityPendingLabels.set(sessionId, {
          kind: 'text',
          ...(prev?.kind === 'label' ? { fallback: prev.label } : {}),
        });
      }
      return;
    }
    activityPendingLabels.set(sessionId, { kind: 'text' });
    scheduleActivityFlush(set, get, sessionId);
    return;
  }

  let label: string | undefined;
  if (event.type === 'tool.upsert') {
    label = event.title;
  } else if (event.type === 'thinking.delta') {
    label = get().settings?.language === 'en' ? 'Thinking…' : '思考中…';
  } else if (event.type === 'error') {
    label = event.message.split('\n', 1)[0]!.slice(0, 80);
  }
  if (!label) return;
  // 200ms 节流：窗口内后到事件覆盖先到值（工具标题/新正文段不被丢弃）。
  if (activityThrottleTimers.has(sessionId)) {
    const prev = activityPendingLabels.get(sessionId);
    if (prev?.kind !== 'label' || prev.label !== label) {
      activityPendingLabels.set(sessionId, { kind: 'label', label });
    }
    return;
  }
  if (get().lastActivity[sessionId] === label) return;
  activityPendingLabels.set(sessionId, { kind: 'label', label });
  scheduleActivityFlush(set, get, sessionId);
}

export const PROJECTOR_HOST: DesktopProjectorHost = {
  mutateUi,
  mutateUiBatch,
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
  isRaceViewOpen: () => Boolean(useRaceStore.getState().activeRaceId),
  scheduleEvictHistories: scheduleEvictSessionHistories,
  flushDeferredEvictHistories: flushDeferredEvictSessionHistories,
};

/** 引擎事件单条归约入口（导出供测试直喂）。 */
export function applyEnvelope(set: ChatSetFn, get: ChatGetFn, envelope: EngineEventEnvelope): void {
  applyDesktopEnvelope(set, get, PROJECTOR_HOST, envelope);
}

/** 引擎事件批量归约入口（onEngineEvent 原始批次直入：先序检后合批）。 */
export function applyEnvelopeBatch(set: ChatSetFn, get: ChatGetFn, envelopes: readonly EngineEventEnvelope[]): void {
  applyDesktopEnvelopeBatch(set, get, PROJECTOR_HOST, envelopes);
}

export const promoteSidechatOpIds = new Map<string, { opId: string; fingerprint: string }>();

/** 清理已删除/关闭 sidechat 的转正幂等键，避免模块级映射无限累积。 */
export function clearPromoteSidechatOpId(sidechatId: string): void {
  promoteSidechatOpIds.delete(sidechatId);
}

/** 清理已删除会话在模块级 Map/Set/Timer 中持有的瞬态状态，防止句柄泄漏。 */
export function cleanupSessionRuntime(sessionId: string): void {
  clearPromoteSidechatOpId(sessionId);
  forgetDesktopSessionEnvelopeState(sessionId);
  forgetPromptDispatchTrack(sessionId);
  historyTouchedAt.delete(sessionId);
  pinnedHistoryCounts.delete(sessionId);
  const cancelTimer = cancelWatchdogs.get(sessionId);
  if (cancelTimer) clearTimeout(cancelTimer);
  cancelWatchdogs.delete(sessionId);
  clearActivityThrottle(sessionId);
  sessionRuntimeResources.disposeSession(sessionId);
  activityTerminalSessions.delete(sessionId);
  activityLatestTurn.delete(sessionId);
  clearSwarmRefreshSeq(sessionId);
  hydrateSeq.delete(sessionId);
  inFlightHydrate.delete(sessionId);
  modelSwitchTracks.delete(sessionId);
  effortWriteChains.delete(sessionId);
  changePreviewSeq.delete(sessionId);
  forgetInteractionSession(sessionId);
  forgetLiveTail(sessionId);
  if (deferredEvict?.blockedBySessionId === sessionId) {
    flushDeferredEvictSessionHistories();
  }
}

export function chatRuntimeSessionStats(sessionId: string): {
  effortWriteChains: number;
  changePreviewSeq: number;
  modelSwitchSeq: number;
  inFlightHydrate: number;
  activityPendingLabels: number;
  activityThrottleTimers: number;
  cancelWatchdogs: number;
  modelSwitchTracks: number;
  hydrateSeq: number;
} {
  return {
    effortWriteChains: effortWriteChains.has(sessionId) ? 1 : 0,
    changePreviewSeq: changePreviewSeq.has(sessionId) ? 1 : 0,
    modelSwitchSeq: modelSwitchSeqBySession.has(sessionId) ? 1 : 0,
    inFlightHydrate: inFlightHydrate.has(sessionId) ? 1 : 0,
    activityPendingLabels: activityPendingLabels.has(sessionId) ? 1 : 0,
    activityThrottleTimers: activityThrottleTimers.has(sessionId) ? 1 : 0,
    cancelWatchdogs: cancelWatchdogs.has(sessionId) ? 1 : 0,
    modelSwitchTracks: modelSwitchTracks.has(sessionId) ? 1 : 0,
    hydrateSeq: hydrateSeq.has(sessionId) ? 1 : 0,
  };
}
