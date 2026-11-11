// @vitest-environment jsdom
/**
 * 用户中止 → 排队消息不得被自动派发（回归）。
 *
 * 实测缺陷：用户在「有排队消息」时点中止，排队的那条仍被自动发了出去。
 * 根因不是 turn.ended 分支（它本来就按 userStopped 早退），而是**其它**自动派发
 * 路径 —— 其中 `session.dispatching {active:false}` 完全不看 userStopped，而
 * `stopRequested` 在 turn.ended 里已被 `delete` 消费，后续路径全部失忆。
 *
 * 修法：`dispatchNextQueued` 单点设持久闩锁（覆盖全部 9 个调用点），
 * 解除点是「新回合起跑」或「用户再次主动发送」。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { rlog } from '../log/logger';
import { applyEnvelope, resetQueueDispatchForTest, useChatStore } from './chatStore';

const SID = 's-stop';

/** window.cyberslots 桩：用 Proxy 让任意 IPC 名都返回已 resolve 的 mock，
 *  免得逐个补方法名（applyEnvelope 触达的 IPC 面比本用例关心的宽得多）。 */
function stubBridge(): void {
  const bridge = new Proxy(
    {},
    { get: () => vi.fn().mockResolvedValue(undefined) },
  );
  (globalThis as unknown as { window: unknown }).window = { cyberslots: bridge };
}

function seedQueue(): void {
  useChatStore.setState({
    sessions: [{ id: SID, status: 'idle', title: 't', engine: 'claude' } as never],
    queues: { [SID]: [{ id: 'q1', text: '排队的问题', source: 'user' } as never] },
    ui: { [SID]: { messages: [], hydrated: true, modes: { planMode: false } } as never },
    turnRetry: {},
  });
}

const push = (event: unknown): void =>
  applyEnvelope(useChatStore.setState as never, useChatStore.getState as never, {
    sessionId: SID,
    event: event as never,
    ts: Date.now(),
  });

const queueLen = (): number => (useChatStore.getState().queues[SID] ?? []).length;

describe('用户中止后排队消息的派发闸门', () => {
  beforeEach(() => {
    // 模块级派发闩锁/在途窗口不随 store.setState 复位：不清理时上一个用例
    // 刚出队的 500ms armed 窗口会让本用例的派发被判 in-flight（队列原地不动）。
    resetQueueDispatchForTest();
    vi.spyOn(rlog, 'info').mockImplementation(() => undefined);
    stubBridge();
    seedQueue();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('turn.ended 带 userStopped 盖章 → 本事件内不派发（既有语义）', () => {
    push({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', userStopped: true } as never);
    expect(queueLen()).toBe(1);
  });

  it('★ 其后的 session.dispatching 结束不得补派发，并记录拦截原因', () => {
    push({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', userStopped: true } as never);
    // 这条路径历史上完全不看 userStopped —— 缺陷就在这里。
    push({ type: 'session.dispatching', active: false } as never);
    expect(queueLen()).toBe(1);
    expect(rlog.info).toHaveBeenCalledWith('chat', 'queue dispatch decision', expect.objectContaining({
      sessionId: SID,
      outcome: 'user-stopped',
      userStopped: true,
      queueLength: 1,
    }));
    expect(JSON.stringify(vi.mocked(rlog.info).mock.calls)).not.toContain('排队的问题');
  });

  it('引擎按 interrupted 收尾（无 userStopped 盖章）同样扣留', () => {
    // claude 被 interrupt 时按 end_turn/background 收尾的情形由此兜住 ——
    // 渲染层只看 stopReason 也能识别「用户中止」。
    push({ type: 'turn.ended', turnId: 1, stopReason: 'interrupted' } as never);
    push({ type: 'session.dispatching', active: false } as never);
    expect(queueLen()).toBe(1);
  });

  it('★ 新回合起跑解除闩锁 → 再来的派发踢生效（不会永久卡死队列）', () => {
    push({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', userStopped: true } as never);
    push({ type: 'session.dispatching', active: false } as never);
    expect(queueLen()).toBe(1);
    // 新回合起跑（用户再发 / 引擎自起）→ 闩锁解除
    push({ type: 'turn.started', turnId: 2 } as never);
    push({ type: 'session.dispatching', active: false } as never);
    expect(queueLen()).toBe(0);
  });

  it('未中止过的会话不受影响（无闩锁即正常派发）', () => {
    push({ type: 'session.dispatching', active: false } as never);
    expect(queueLen()).toBe(0);
  });
});
