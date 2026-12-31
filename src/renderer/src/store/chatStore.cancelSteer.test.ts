// @vitest-environment jsdom
// 需要 jsdom：chatStore 依赖链（logger.ts 等）模块级访问 window。

/**
 * `cancelSteer` 的保真契约（「引导中可撤回」渲染层）。
 *
 * 用户要求：
 *   · 撤回成功 → **只清 `steering` 标记**，队列项留在原位置、不删除、不回填输入框；
 *     之后按普通排队项在本回合结束后派发；
 *   · 撤回失败/已被消费 → 保持 `steering`（等 user.echo / steer.confirmed 移除），
 *     不静默删除、不假装成功；
 *   · 引擎自行撤销（`steer.cancelled` reason='engine'）→ 同样只清标记、保留队列项。
 *
 * 这里的断言刻意盯「数组身份与位置」：用 filter 实现（删除）或把项挪到队首都会红。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { QueuedMessage, SessionMeta, SteerCancelResult } from '@shared/types';

import { OutboxIpcTestDouble } from '../../../../test/helpers/outboxIpcTestDouble';
import { rlog } from '../log/logger';
import { applyEnvelope, resetQueueDispatchForTest, useChatStore } from './chatStore';
import { bindOutboxSnapshotListener } from './outboxBridge';
import { useTrustStore } from './trustStore';

const SID = 's-cancel-steer';

const session = (over: Partial<SessionMeta> = {}): SessionMeta => ({
  id: SID,
  engine: 'claude',
  title: SID,
  cwd: '/ws',
  chatMode: 'work',
  modelId: 'claude/sonnet',
  permissionMode: 'default',
  planMode: false,
  status: 'running',
  capabilities: { goal: false, steer: true, steerCancel: true, fork: false, compact: false },
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
  ...over,
});

const INITIAL_QUEUE: QueuedMessage[] = [
  { id: 'q1', text: '第一条' },
  { id: 'q2', text: '引导中的一条', steering: true },
  { id: 'q3', text: '第三条' },
];

let dbl: OutboxIpcTestDouble;

beforeEach(() => {
  // 模块级派发闩锁/在途窗口不随 store.setState 复位：不清会让相邻用例互相串味。
  resetQueueDispatchForTest();
  useTrustStore.setState({ pendingTrust: null });

  dbl = new OutboxIpcTestDouble({
    readSessionGate: (sessionId) => {
      const st = useChatStore.getState();
      const m = st.sessions.find((s) => s.id === sessionId);
      if (!m) return { exists: false };
      return {
        exists: true,
        status: m.status,
        archived: m.archived === true,
        isDispatching: !!st.dispatching[sessionId],
      };
    },
  });
  dbl.seed(SID, INITIAL_QUEUE);
  dbl.installOnWindow({
    trustConfirm: vi.fn().mockResolvedValue({}),
    sessionMarkRead: vi.fn().mockResolvedValue(undefined),
    sessionMessagesGet: vi.fn().mockResolvedValue([]),
    sessionModelSet: vi.fn().mockResolvedValue(undefined),
    sessionModeSet: vi.fn().mockResolvedValue(undefined),
    sessionCancel: vi.fn().mockResolvedValue({}),
  });
  bindOutboxSnapshotListener(useChatStore.setState);

  useChatStore.setState({
    sessions: [session()],
    ui: {},
    queues: dbl.snapshot(),
    sending: {},
    dispatching: {},
    efforts: {},
    kimiModels: [],
    codexCatalog: [],
    opencodeCatalog: null,
    ompCatalog: null,
    dshCatalog: null,
    activeSessionId: SID,
    settings: { language: 'zh' } as never,
  } as never);
});

afterEach(() => {
  dbl.dispose();
  resetQueueDispatchForTest();
  useTrustStore.setState({ pendingTrust: null });
  vi.useRealTimers();
  vi.clearAllMocks();
});

const queueIds = (): string[] => (useChatStore.getState().queues[SID] ?? []).map((q) => q.id);
const queueItem = (id: string) => (useChatStore.getState().queues[SID] ?? []).find((q) => q.id === id);

describe('chatStore.cancelSteer · 只清标记、保留队列项', () => {
  it('★ cancelled：清 steering、数组身份与位置不变（不删除、不插队）', async () => {
    const r = await useChatStore.getState().cancelSteer(SID, 'q2');

    expect(r).toBe('cancelled');
    expect(dbl.api.outboxCancelSteer).toHaveBeenCalledTimes(1);
    expect(dbl.cancelSteerMock).toHaveBeenCalledWith(SID, 'q2');
    // 队列项一个不少、顺序完全不变 —— 撤回不是删除。
    expect(queueIds()).toEqual(['q1', 'q2', 'q3']);
    expect(queueItem('q2')).toMatchObject({ text: '引导中的一条' });
    expect(queueItem('q2')?.steering).toBeUndefined();
    // 相邻项的 steering 状态不受牵连。
    expect(queueItem('q1')?.steering).toBeFalsy();
    expect(queueItem('q3')?.steering).toBeFalsy();
  });

  it('★ consumed：保持 steering=true（等 user.echo / steer.confirmed 移除），不静默删除', async () => {
    dbl.cancelSteerMock.mockResolvedValue('consumed' satisfies SteerCancelResult);

    const r = await useChatStore.getState().cancelSteer(SID, 'q2');

    expect(r).toBe('consumed');
    expect(queueIds()).toEqual(['q1', 'q2', 'q3']);
    expect(queueItem('q2')?.steering).toBe(true);
  });

  it('unsupported / unknown：同样保持 steering=true（不假装成功）', async () => {
    dbl.cancelSteerMock
      .mockResolvedValueOnce('unsupported' satisfies SteerCancelResult)
      .mockResolvedValueOnce('unknown' satisfies SteerCancelResult);

    await expect(useChatStore.getState().cancelSteer(SID, 'q2')).resolves.toBe('unsupported');
    expect(queueItem('q2')?.steering).toBe(true);

    await expect(useChatStore.getState().cancelSteer(SID, 'q2')).resolves.toBe('unknown');
    expect(queueItem('q2')?.steering).toBe(true);
    expect(queueIds()).toEqual(['q1', 'q2', 'q3']);
  });

  it('IPC 抛错：返回 unknown、保持 steering（不删项）', async () => {
    dbl.api.outboxCancelSteer.mockRejectedValueOnce(new Error('ipc down'));

    const r = await useChatStore.getState().cancelSteer(SID, 'q2');

    expect(r).toBe('unknown');
    expect(queueIds()).toEqual(['q1', 'q2', 'q3']);
    expect(queueItem('q2')?.steering).toBe(true);
  });

  it('队列项已不存在：返回 none，且不打扰引擎', async () => {
    const r = await useChatStore.getState().cancelSteer(SID, 'missing');

    expect(r).toBe('none');
    expect(dbl.cancelSteerMock).not.toHaveBeenCalled();
    expect(queueIds()).toEqual(['q1', 'q2', 'q3']);
  });

  it('★ 撤回成功且回合已结束：恢复普通排队项并补一次派发（不永久滞留）', async () => {
    vi.useFakeTimers();
    try {
      // turn.ended 先于撤回回执：会话已 idle，之后不会再有事件来踢队列。
      useChatStore.setState({ sessions: [session({ status: 'idle' })] });

      await expect(useChatStore.getState().cancelSteer(SID, 'q2')).resolves.toBe('cancelled');
      await vi.advanceTimersByTimeAsync(500);

      // 主进程 SessionQueueCoordinator 摘走了队首普通项 q1；q2 已恢复普通排队项、留在原位。
      expect(dbl.promptMock).toHaveBeenCalledTimes(1);
      expect(queueIds()).toEqual(['q2', 'q3']);
      expect(queueItem('q2')).toMatchObject({ text: '引导中的一条' });
      expect(queueItem('q2')?.steering).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('chatStore.steerQueued · steerAcked（受理后才允许撤回）', () => {
  it('IPC 在途 steerAcked=false；受理成功置 true', async () => {
    let resolveSteer!: (ok: boolean) => void;
    const pending = new Promise<boolean>((res) => {
      resolveSteer = res;
    });
    dbl.steerMock.mockImplementationOnce(() => pending);
    const nonSteering: QueuedMessage[] = INITIAL_QUEUE.map((q) =>
      q.id === 'q2' ? { id: q.id, text: q.text } : q,
    );
    dbl.seed(SID, nonSteering, true);

    const run = useChatStore.getState().steerQueued(SID, 'q2');
    await Promise.resolve();
    // 乐观置位 steering 但尚未受理：UI 据此只显示 spinner（不出现撤回 X）。
    expect(queueItem('q2')).toMatchObject({ steering: true, steerAcked: false });

    resolveSteer(true);
    await expect(run).resolves.toBe('steering');
    expect(queueItem('q2')).toMatchObject({ steering: true, steerAcked: true });
  });
});

describe('chatStore.steerQueued · 空闲直发必须等待真实 dispatch', () => {
  function idleQueue(): void {
    const items: QueuedMessage[] = [
      { id: 'q1', text: '第一条' },
      { id: 'q2', text: '空闲引导' },
      { id: 'q3', text: '第三条' },
    ];
    dbl.seed(SID, items, true);
    useChatStore.setState({
      sessions: [session({ status: 'idle' })],
      queues: dbl.snapshot(),
    });
  }

  it('dispatch 未返回前保留队列；成功后才删除且只调用一次', async () => {
    idleQueue();
    let resolvePrompt!: (value: { delivered: true }) => void;
    dbl.promptMock.mockImplementationOnce(
      () =>
        new Promise<{ delivered: true }>((resolve) => {
          resolvePrompt = resolve;
        }),
    );

    const run = useChatStore.getState().steerQueued(SID, 'q2');
    await Promise.resolve();
    expect(dbl.promptMock).toHaveBeenCalledTimes(1);
    expect(dbl.promptMock.mock.calls[0]![7]).toBe('dispatch');
    expect(queueItem('q2')).toBeTruthy();

    resolvePrompt({ delivered: true });
    await expect(run).resolves.toBe('sent');
    expect(queueIds()).toEqual(['q1', 'q3']);
    expect(dbl.promptMock).toHaveBeenCalledTimes(1);
  });

  it('delivered:false 不是成功：保留队列并返回非 sent', async () => {
    idleQueue();
    dbl.promptMock.mockResolvedValueOnce({ delivered: false, reason: 'aborted' });

    await expect(useChatStore.getState().steerQueued(SID, 'q2')).resolves.toBe('none');
    expect(queueIds()).toEqual(['q1', 'q2', 'q3']);
    expect(dbl.promptMock).toHaveBeenCalledTimes(1);
  });

  it('dispatch 显式失败：保留队列且不重复发送', async () => {
    idleQueue();
    dbl.promptMock.mockRejectedValueOnce(new Error('dispatch failed'));

    await expect(useChatStore.getState().steerQueued(SID, 'q2')).resolves.toBe('none');
    expect(queueIds()).toEqual(['q1', 'q2', 'q3']);
    expect(dbl.promptMock).toHaveBeenCalledTimes(1);
  });

  it('信任 resume 回到同一 steerQueued：确认后挂起仍保队列，最终只发一次', async () => {
    idleQueue();
    dbl.promptMock.mockRejectedValueOnce(new Error('UNTRUSTED_WORKSPACE'));
    let resolveSecond!: (value: { delivered: true }) => void;
    dbl.promptMock.mockImplementationOnce(
      () =>
        new Promise<{ delivered: true }>((resolve) => {
          resolveSecond = resolve;
        }),
    );

    await expect(useChatStore.getState().steerQueued(SID, 'q2')).resolves.toBe('none');
    expect(dbl.promptMock).toHaveBeenCalledTimes(1);
    expect(queueItem('q2')).toBeTruthy();
    expect(useTrustStore.getState().pendingTrust).not.toBeNull();

    const confirming = useTrustStore.getState().confirmTrust();
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    expect(dbl.promptMock).toHaveBeenCalledTimes(2);
    expect(queueItem('q2')).toBeTruthy();

    resolveSecond({ delivered: true });
    await confirming;
    expect(dbl.promptMock).toHaveBeenCalledTimes(2);
    expect(queueIds()).toEqual(['q1', 'q3']);
    expect(useTrustStore.getState().pendingTrust).toBeNull();
  });
});

describe('chatStore.applyEnvelope · steer.cancelled', () => {
  const push = (messageId: string, reason: 'user' | 'engine'): void => {
    const event = { type: 'steer.cancelled', messageId, reason } as const;
    applyEnvelope(useChatStore.setState as never, useChatStore.getState as never, {
      sessionId: SID,
      event,
      ts: Date.now(),
    } as never);
    dbl.applyEngineEvent(SID, event);
  };

  it('★ 事件清 steering、保留队列项在原位置（不删除）', () => {
    push('q2', 'engine');

    expect(queueIds()).toEqual(['q1', 'q2', 'q3']);
    expect(queueItem('q2')).toMatchObject({ text: '引导中的一条' });
    expect(queueItem('q2')?.steering).toBeUndefined();
  });

  it('user 撤回事件同样幂等（与 cancelSteer 返回值路径可能重复到达）', () => {
    push('q2', 'user');
    push('q2', 'user');

    expect(queueIds()).toEqual(['q1', 'q2', 'q3']);
    expect(queueItem('q2')?.steering).toBeUndefined();
  });

  it('★ 手动停止后恢复普通排队项：不自动续发，用户可再手动发送', async () => {
    vi.useFakeTimers();
    dbl.onUserCancel(SID);
    await useChatStore.getState().cancelSession(SID);

    push('q2', 'engine');
    const endedEvent = { type: 'turn.ended', turnId: 1, stopReason: 'cancelled', userStopped: true } as const;
    applyEnvelope(useChatStore.setState as never, useChatStore.getState as never, {
      sessionId: SID,
      event: endedEvent,
      ts: Date.now(),
    } as never);
    dbl.applyEngineEvent(SID, endedEvent);
    await vi.advanceTimersByTimeAsync(600);

    expect(queueIds()).toEqual(['q1', 'q2', 'q3']);
    expect(queueItem('q2')?.steering).toBeUndefined();
    expect(dbl.promptMock).not.toHaveBeenCalled();

    useChatStore.setState({ sessions: [session({ status: 'idle' })] });
    await expect(useChatStore.getState().steerQueued(SID, 'q2')).resolves.toBe('sent');
    expect(dbl.promptMock).toHaveBeenCalledTimes(1);
    expect(queueIds()).toEqual(['q1', 'q3']);
  });

  it('未知 messageId 不影响任何队列项', () => {
    push('nope', 'engine');

    expect(queueIds()).toEqual(['q1', 'q2', 'q3']);
    expect(queueItem('q2')?.steering).toBe(true);
  });

  it('★ 事件撤回且回合已结束：同样补一次派发（不永久滞留）', async () => {
    vi.useFakeTimers();
    try {
      useChatStore.setState({ sessions: [session({ status: 'idle' })] });
      push('q2', 'engine');
      await vi.advanceTimersByTimeAsync(500);

      // q2 恢复普通排队项；队首 q1 被 SessionQueueCoordinator 摘走。
      expect(dbl.promptMock).toHaveBeenCalledTimes(1);
      expect(queueIds()).toEqual(['q2', 'q3']);
      expect(queueItem('q2')).toMatchObject({ text: '引导中的一条' });
      expect(queueItem('q2')?.steering).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('chatStore.cancelSession · 来源日志', () => {
  it('记录实际发起 session:cancel 的入口来源', async () => {
    const warn = vi.spyOn(rlog, 'warn').mockImplementation(() => undefined);

    await useChatStore.getState().cancelSession(SID, 'shortcut-ctrl-k');

    expect(warn).toHaveBeenCalledWith('chat', 'cancel requested', {
      sessionId: SID,
      source: 'shortcut-ctrl-k',
    });
  });
});
