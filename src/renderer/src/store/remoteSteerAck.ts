/**
 * remote.steer 的渲染层回执 —— 从 chatStore 抽出的叶子模块（契约 448）。
 *
 * 同一 sessionId+queueItemId 的重试共享一个真实 steerQueued Promise，但每个 opId
 * 都独立回执。仍 steering 的项以权威快照确认，已消失的项拒绝并交由快照对账；
 * 不用可能已复用的 ID 作为全局成功凭证。chatStore 只保留一行接线（契约 448）。
 */

import { rlog } from '../log/logger';

type SteerResult = 'steering' | 'moved' | 'head' | 'sent' | 'none';

interface RemoteSteerState {
  queues: Record<string, Array<{ id: string; text: string; steering?: boolean; steerAcked?: boolean }>>;
  steerQueued(sessionId: string, id: string): Promise<SteerResult>;
}

type GetRemoteSteerState = () => RemoteSteerState;

interface RemoteSteerEvent {
  id?: string;
  text?: string;
  opId?: string;
}

const MAX_IN_FLIGHT = 64;
const MAX_SUCCESSES = 128;
const inFlight = new Map<string, Promise<SteerResult>>();
const succeeded = new Set<string>();

function rememberSuccess(key: string): void {
  succeeded.delete(key);
  succeeded.add(key);
  if (succeeded.size <= MAX_SUCCESSES) return;
  const oldest = succeeded.values().next().value;
  if (oldest !== undefined) succeeded.delete(oldest);
}

const keyOf = (sessionId: string, queueItemId: string, text: string): string => `${sessionId}\0${queueItemId}\0${text}`;

/** 仅测试使用：清理本进程的回执幂等状态，模拟一次全新渲染进程。 */
export function resetRemoteSteerAckForTest(): void {
  inFlight.clear();
  succeeded.clear();
}

function acknowledge(event: RemoteSteerEvent, ok: boolean): void {
  if (event.opId) void window.cyberslots.remoteQueueOpAck(event.opId, ok);
}

/** ack 语义：只有真正被引擎受理（steering）或空闲直发（sent）才算成功；
 *  moved/head = 未受理降级，必须 ack false 让手机清乐观态并拉权威快照。 */
export function remoteSteerAckOk(result: SteerResult): boolean {
  return result === 'steering' || result === 'sent';
}

function attachAck(sessionId: string, event: RemoteSteerEvent, flight: Promise<SteerResult>): void {
  void flight.then((result) => acknowledge(event, remoteSteerAckOk(result))).catch((err) => {
    rlog.error('chat', 'remote.steer failed', { sessionId }, err);
    acknowledge(event, false);
  });
}

export function handleRemoteSteerAck(
  get: GetRemoteSteerState,
  sessionId: string,
  event: RemoteSteerEvent,
): void {
  const list = get().queues[sessionId] ?? [];
  const item = event.id
    ? list.find((q) => q.id === event.id)
    : list.find((q) => q.text === event.text);
  const queueItemId = item?.id ?? event.id;
  const text = item?.text ?? event.text;
  if (!queueItemId || text === undefined) {
    acknowledge(event, false);
    return;
  }
  const key = keyOf(sessionId, queueItemId, text);
  const existing = inFlight.get(key);
  if (existing) {
    attachAck(sessionId, event, existing);
    return;
  }
  if (item?.steering) {
    // 已受理的 steering 不重复注入；别处发起但仍在途的操作也不冒认成功。
    if (item.steerAcked !== false) {
      rememberSuccess(key);
      acknowledge(event, true);
    } else {
      acknowledge(event, false);
    }
    return;
  }
  if (!item) {
    // 只有本进程刚刚见证过的同 ID 成功才可幂等重试；未知缺失仍拒绝并对账。
    acknowledge(event, succeeded.has(key));
    return;
  }
  if (inFlight.size >= MAX_IN_FLIGHT) {
    acknowledge(event, false);
    return;
  }
  const flight = Promise.resolve().then(() => get().steerQueued(sessionId, queueItemId));
  inFlight.set(key, flight);
  void flight.then(
    (result) => {
      if (remoteSteerAckOk(result)) rememberSuccess(key);
      if (inFlight.get(key) === flight) inFlight.delete(key);
    },
    () => {
      if (inFlight.get(key) === flight) inFlight.delete(key);
    },
  );
  attachAck(sessionId, event, flight);
}
