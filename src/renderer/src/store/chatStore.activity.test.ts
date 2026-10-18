// @vitest-environment jsdom
// 需要 jsdom：chatStore 依赖链（logger.ts 等）模块级访问 window。
//
// 总控台运行中卡片「正在做什么」活动行回归（2026-10-17 用户报障：长回合
// 里卡片一直显示好几轮前的「还没连上」，实际后续已产出多段正文）。
//
// 根因（修复前）：noteActivity 按 sessionId 缓存「本回合第一段正文首行」，
// 只在 turn.ended 清除；同一 turn 内 steer / 工具切换产生的新正文段
// （messageFold 会分配新的 uuid 消息 id）全部复用旧首行。
//
// 本用例锚定四条出口：
//  1. 同一 turn 内换段必须推进活动行；
//  2. user.echo / turn.started / turn.ended / 终态必须清值（含节流窗口内竞态）；
//  3. running/awaiting/starting 不得误清；
//  4. 200ms 节流窗口内后到的最新标签必须覆盖先到值。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, EngineEventEnvelope, SessionMeta, UnifiedMessage } from '@shared/types';
import type { MessageOp } from '@shared/messageOps';

import { applyEnvelope, useChatStore } from './chatStore';

const ACTIVITY_WAIT_MS = 250;
const initialState = useChatStore.getState();
let sidSeq = 0;
const nextSid = (): string => `s-activity-${++sidSeq}`;

/** window.cyberslots 桩：applyEnvelope 触达的 IPC 面比本用例关心的宽得多。 */
function stubBridge(): void {
  const bridge = new Proxy({}, { get: () => vi.fn().mockResolvedValue(undefined) });
  (window as unknown as { cyberslots?: unknown }).cyberslots = bridge;
}

const meta = (id: string, status: SessionMeta['status']): SessionMeta => ({
  id,
  engine: 'claude',
  title: 't',
  cwd: '',
  chatMode: 'chat',
  modelId: 'm',
  permissionMode: 'default',
  planMode: false,
  status,
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
});

const textMsg = (id: string, text: string, turnId = 1): UnifiedMessage => ({
  kind: 'text',
  id,
  turnId,
  text,
  streaming: true,
  createdAt: 1,
});

const userMsg = (id: string, text: string, turnId = 1): UnifiedMessage => ({
  kind: 'user',
  id,
  turnId,
  text,
  createdAt: 2,
});

const putText = (id: string, text: string, afterId: string | null, turnId = 1): MessageOp => ({
  op: 'put',
  id,
  afterId,
  msg: textMsg(id, text, turnId),
});

const putUser = (id: string, text: string, afterId: string | null, turnId = 1): MessageOp => ({
  op: 'put',
  id,
  afterId,
  msg: userMsg(id, text, turnId),
});

const appendText = (id: string, text: string): MessageOp => ({ op: 'appendText', id, text });

function seed(sessionId: string, status: SessionMeta['status'] = 'running'): void {
  useChatStore.setState({
    sessions: [meta(sessionId, status)],
    ui: {
      [sessionId]: { hydrated: true, messages: [], modes: { planMode: false } },
    },
    lastActivity: {},
    queues: {},
    sending: {},
    dispatching: {},
    cancelling: {},
    turnRetry: {},
    activeSessionId: undefined,
    refreshWorktreePending: async () => undefined,
    sendPromptTo: vi.fn(async () => undefined),
  } as never);
}

function feed(sessionId: string, event: EngineEvent, ops?: MessageOp[]): void {
  const envelope: EngineEventEnvelope = {
    sessionId,
    event,
    ts: Date.now(),
    ...(ops?.length ? { ops } : {}),
  };
  applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, envelope);
}

function activity(sessionId: string): string | undefined {
  return useChatStore.getState().lastActivity[sessionId];
}

beforeEach(() => {
  vi.useFakeTimers();
  stubBridge();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  useChatStore.setState(initialState, true);
});

describe('总控台活动行（noteActivity）', () => {
  it('同一回合内新正文段必须推进活动行（旧实现冻结在第一段）', async () => {
    const sid = nextSid();
    seed(sid);

    feed(sid, { type: 'text.delta', turnId: 1, text: '第一段正文\n更多细节' }, [
      putText('m1', '第一段正文\n更多细节', null),
    ]);
    await vi.advanceTimersByTimeAsync(ACTIVITY_WAIT_MS);
    expect(activity(sid)).toBe('第一段正文');

    // 工具调用后引擎开启新正文段：messageFold 会生成新的 uuid 消息 id。
    feed(sid, { type: 'text.delta', turnId: 1, text: '第二段正文\n更多细节' }, [
      putText('m2', '第二段正文\n更多细节', 'm1'),
    ]);
    await vi.advanceTimersByTimeAsync(ACTIVITY_WAIT_MS);
    expect(activity(sid)).toBe('第二段正文');
  });

  it('同一段正文首行增长时活动行必须补全（首 delta 只有残词）', async () => {
    const sid = nextSid();
    seed(sid);

    feed(sid, { type: 'text.delta', turnId: 1, text: '还' }, [putText('m1', '还', null)]);
    await vi.advanceTimersByTimeAsync(ACTIVITY_WAIT_MS);
    expect(activity(sid)).toBe('还');

    feed(sid, { type: 'text.delta', turnId: 1, text: '没连上' }, [appendText('m1', '没连上')]);
    await vi.advanceTimersByTimeAsync(ACTIVITY_WAIT_MS);
    expect(activity(sid)).toBe('还没连上');
  });

  it('用户插话（user.echo）清掉旧回答，后续正文立即恢复', async () => {
    const sid = nextSid();
    seed(sid);

    feed(sid, { type: 'text.delta', turnId: 1, text: '旧回答' }, [putText('m1', '旧回答', null)]);
    await vi.advanceTimersByTimeAsync(ACTIVITY_WAIT_MS);
    expect(activity(sid)).toBe('旧回答');

    feed(sid, { type: 'user.echo', turnId: 1, text: '新问题', messageId: 'u1' }, [
      putUser('u1', '新问题', 'm1'),
    ]);
    expect(activity(sid)).toBeUndefined();

    feed(sid, { type: 'text.delta', turnId: 1, text: '新回答' }, [putText('m2', '新回答', 'u1')]);
    await vi.advanceTimersByTimeAsync(ACTIVITY_WAIT_MS);
    expect(activity(sid)).toBe('新回答');
  });

  it('新回合起跑清掉上一回合残留（含节流窗口内竞态）', async () => {
    const sid = nextSid();
    seed(sid);

    feed(sid, { type: 'text.delta', turnId: 1, text: '上一回合' }, [
      putText('m1', '上一回合', null, 1),
    ]);
    await vi.advanceTimersByTimeAsync(ACTIVITY_WAIT_MS);
    expect(activity(sid)).toBe('上一回合');

    // 新正文已排入节流窗口，turn.started 抢先到达：推进后不得回填旧值。
    feed(sid, { type: 'text.delta', turnId: 2, text: '新回合正文' }, [
      putText('m2', '新回合正文', 'm1', 2),
    ]);
    feed(sid, { type: 'turn.started', turnId: 2 });
    await vi.advanceTimersByTimeAsync(ACTIVITY_WAIT_MS * 2);

    expect(activity(sid)).toBeUndefined();
  });

  it('turn.ended 清掉活动行，未到点的节流不得回填', async () => {
    const sid = nextSid();
    seed(sid);

    feed(sid, { type: 'text.delta', turnId: 1, text: '旧值' }, [putText('m1', '旧值', null)]);
    await vi.advanceTimersByTimeAsync(ACTIVITY_WAIT_MS);
    expect(activity(sid)).toBe('旧值');

    feed(sid, { type: 'text.delta', turnId: 1, text: '未到点的新值' }, [
      putText('m2', '未到点的新值', 'm1'),
    ]);
    feed(sid, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
    await vi.advanceTimersByTimeAsync(ACTIVITY_WAIT_MS * 2);

    expect(activity(sid)).toBeUndefined();
  });

  it.each(['idle', 'error', 'closed'] as const)(
    'session.status %s 终态清掉无 turn.ended 的残留，迟到正文不得回填',
    async (terminalStatus) => {
      const sid = nextSid();
      seed(sid);

      feed(sid, { type: 'text.delta', turnId: 1, text: '旧值' }, [putText('m1', '旧值', null)]);
      await vi.advanceTimersByTimeAsync(ACTIVITY_WAIT_MS);
      expect(activity(sid)).toBe('旧值');

      feed(sid, { type: 'session.status', status: terminalStatus });
      expect(activity(sid)).toBeUndefined();

      // 终态后迟到的正文帧不得把旧活动行写回来（否则会遮住 interrupted 的 step）。
      feed(sid, { type: 'text.delta', turnId: 1, text: '迟到正文' }, [
        putText('m2', '迟到正文', 'm1'),
      ]);
      await vi.advanceTimersByTimeAsync(ACTIVITY_WAIT_MS * 2);
      expect(activity(sid)).toBeUndefined();
    },
  );

  it('终态后乱序到达的 error 仍写入错误首行', async () => {
    const sid = nextSid();
    seed(sid);

    feed(sid, { type: 'session.status', status: 'error' });
    expect(activity(sid)).toBeUndefined();

    feed(sid, { type: 'error', turnId: 1, message: '引擎启动失败\n细节', source: 'engine' });
    await vi.advanceTimersByTimeAsync(ACTIVITY_WAIT_MS);
    expect(activity(sid)).toBe('引擎启动失败');
  });

  it('终态后 turn.started / running / user.echo 必须解除守卫', async () => {
    const sid = nextSid();
    seed(sid);

    feed(sid, { type: 'text.delta', turnId: 1, text: '旧值' }, [putText('m1', '旧值', null)]);
    await vi.advanceTimersByTimeAsync(ACTIVITY_WAIT_MS);
    feed(sid, { type: 'session.status', status: 'idle' });
    expect(activity(sid)).toBeUndefined();

    // turn.started 解除守卫。
    feed(sid, { type: 'turn.started', turnId: 2 });
    feed(sid, { type: 'text.delta', turnId: 2, text: '新回合' }, [putText('m2', '新回合', 'm1', 2)]);
    await vi.advanceTimersByTimeAsync(ACTIVITY_WAIT_MS);
    expect(activity(sid)).toBe('新回合');

    // 非终态 status 解除守卫。
    feed(sid, { type: 'session.status', status: 'closed' });
    expect(activity(sid)).toBeUndefined();
    feed(sid, { type: 'session.status', status: 'running' });
    feed(sid, { type: 'text.delta', turnId: 2, text: '重连后' }, [putText('m3', '重连后', 'm2', 2)]);
    await vi.advanceTimersByTimeAsync(ACTIVITY_WAIT_MS);
    expect(activity(sid)).toBe('重连后');

    // user.echo 解除守卫。
    feed(sid, { type: 'session.status', status: 'closed' });
    expect(activity(sid)).toBeUndefined();
    feed(sid, { type: 'user.echo', turnId: 2, text: '再插话', messageId: 'u1' }, [
      putUser('u1', '再插话', 'm3', 2),
    ]);
    feed(sid, { type: 'text.delta', turnId: 2, text: '插话后的回答' }, [
      putText('m4', '插话后的回答', 'u1', 2),
    ]);
    await vi.advanceTimersByTimeAsync(ACTIVITY_WAIT_MS);
    expect(activity(sid)).toBe('插话后的回答');
  });

  it('迟到的旧回合 turn.ended 不得锁死新回合活动行', async () => {
    const sid = nextSid();
    seed(sid);

    feed(sid, { type: 'turn.started', turnId: 2 });
    feed(sid, { type: 'text.delta', turnId: 2, text: '新回合进行中' }, [
      putText('m1', '新回合进行中', null, 2),
    ]);
    await vi.advanceTimersByTimeAsync(ACTIVITY_WAIT_MS);
    expect(activity(sid)).toBe('新回合进行中');

    // 引擎后台自发回合的迟到收尾：turnId 1 < 当前回合 2。
    feed(sid, { type: 'turn.ended', turnId: 1, stopReason: 'background' });

    feed(sid, { type: 'text.delta', turnId: 2, text: '新回合后续' }, [
      putText('m2', '新回合后续', 'm1', 2),
    ]);
    await vi.advanceTimersByTimeAsync(ACTIVITY_WAIT_MS);
    expect(activity(sid)).toBe('新回合后续');
  });

  it.each(['running', 'awaiting', 'starting'] as const)(
    'session.status %s 不得误清已有活动行',
    async (status) => {
      const sid = nextSid();
      seed(sid);

      feed(sid, { type: 'text.delta', turnId: 1, text: '进行中' }, [
        putText('m1', '进行中', null),
      ]);
      await vi.advanceTimersByTimeAsync(ACTIVITY_WAIT_MS);
      expect(activity(sid)).toBe('进行中');

      feed(sid, { type: 'session.status', status });
      expect(activity(sid)).toBe('进行中');
    },
  );

  it('200ms 节流窗口内后到的最新标签必须覆盖先到值', async () => {
    const sid = nextSid();
    seed(sid);

    feed(sid, { type: 'text.delta', turnId: 1, text: '正文' }, [
      putText('m1', '正文', null),
    ]);
    // 定时器未触发前，思考事件到达：旧实现直接丢弃，定时器仍写正文。
    feed(sid, { type: 'thinking.delta', turnId: 1, text: '推理' });

    await vi.advanceTimersByTimeAsync(ACTIVITY_WAIT_MS);
    expect(activity(sid)).toBe('思考中…');
  });
});
