/**
 * kapInteractionIngress 状态机：pending 幂等 / ended 先到 tombstone /
 * question 全 step 收卡 / expiry 只提示不清卡 / 30min 对账 / subscribe 回放看护。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { KapAuditSummary } from './kapCommon';
import { KapInteractionIngress } from './kapInteractionIngress';
import type { KapInteractionFrame } from './kapInteractionWire';

function interaction(overrides: Partial<KapInteractionFrame> = {}): KapInteractionFrame {
  return {
    type: 'interaction',
    session_id: 'sess-1',
    agent_id: 'main',
    event_created_at: '2026-10-30T00:00:00.000Z',
    interaction_id: 'int-1',
    status: 'pending',
    kind: 'approval',
    request: { tool_name: 'Bash', action: 'exec' },
    ...overrides,
  };
}

function questionFrame(overrides: Partial<KapInteractionFrame> = {}): KapInteractionFrame {
  return interaction({
    kind: 'question',
    request: {
      questions: [
        { id: 'q_0', question: '第一问', multi_select: false, options: [{ id: 'opt_0_0', label: 'A' }] },
        { id: 'q_1', question: '第二问', multi_select: true, options: [{ id: 'opt_1_0', label: 'X' }] },
      ],
    },
    ...overrides,
  });
}

function endedFrame(overrides: Partial<KapInteractionFrame> = {}): KapInteractionFrame {
  return interaction({ status: 'ended', outcome: 'answered', ended_at: '2026-10-30T00:01:00.000Z', ...overrides });
}

const inflight: KapInteractionIngress[] = [];

function setup() {
  const calls = {
    surface: [] as unknown[],
    adopt: [] as unknown[],
    resolve: [] as string[],
    notices: [] as string[],
    audits: [] as { kind: string; summary: KapAuditSummary }[],
    replays: 0,
    reconciles: 0,
    expired: [] as string[][],
  };
  const ingress = new KapInteractionIngress({
    sessionId: () => 'sess-1',
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    audit: (kind, summary) => calls.audits.push({ kind, summary }),
    notice: (text) => calls.notices.push(text),
    requestReplay: () => {
      calls.replays += 1;
    },
    surfaceApproval: (item) => calls.surface.push(item),
    adoptQuestion: (item) => calls.adopt.push(item),
    resolveInteraction: (id) => calls.resolve.push(id),
    reconcile: () => {
      calls.reconciles += 1;
    },
    onExpired: (ids) => calls.expired.push(ids),
  });
  inflight.push(ingress);
  return { ingress, calls };
}

afterEach(() => {
  for (const ingress of inflight.splice(0)) ingress.dispose();
  vi.useRealTimers();
});

describe('KapInteractionIngress approval pending/ended', () => {
  it('pending 只出一张卡，重复帧只刷新寿命；ended 收卡且重复 ended 幂等', () => {
    const { ingress, calls } = setup();
    const first = ingress.onFrame(interaction({ tool_call_id: 'call-1' }));
    expect(calls.surface).toHaveLength(1);
    expect(calls.surface[0]).toMatchObject({ approval_id: 'int-1', tool_name: 'Bash', tool_call_id: 'call-1' });
    expect(first.pending).toEqual({
      type: 'event.approval.requested',
      payload: expect.objectContaining({ approval_id: 'int-1', tool_name: 'Bash' }),
      interactionId: 'int-1',
      requestIds: ['int-1'],
    });
    expect(ingress.kindOf('int-1')).toBe('approval');
    expect(ingress.requestIdsOf('int-1')).toEqual(['int-1']);

    const duplicate = ingress.onFrame(interaction({ request: { tool_name: 'Bash', expires_at: '2026-10-30T09:00:00.000Z' } }));
    expect(duplicate).toEqual({});
    expect(calls.surface).toHaveLength(1);

    const ended = ingress.onFrame(endedFrame({ outcome: 'approved' }));
    expect(ended.ended).toEqual({ interactionId: 'int-1', requestIds: ['int-1'], outcome: 'approved' });
    expect(calls.resolve).toEqual(['int-1']);
    expect(ingress.hasCards()).toBe(false);

    expect(ingress.onFrame(endedFrame())).toEqual({});
    expect(calls.resolve).toEqual(['int-1']);
    // ended 之后的同 id pending 被 tombstone 挡住，不重新出卡。
    expect(ingress.onFrame(interaction()).pending).toBeUndefined();
    expect(calls.surface).toHaveLength(1);
  });

  it('跨宿主 ended 先到：写 tombstone，随后 pending 不出卡', () => {
    const { ingress, calls } = setup();
    expect(ingress.onFrame(endedFrame({ interaction_id: 'int-early', outcome: 'rejected' }))).toEqual({});
    expect(calls.resolve).toEqual([]);
    expect(calls.audits.map((a) => a.kind)).toContain('interaction-ended-unknown');

    const result = ingress.onFrame(interaction({ interaction_id: 'int-early' }));
    expect(result).toEqual({});
    expect(calls.surface).toHaveLength(0);
  });

  it('surfaceApproval 回调同步收卡（无人值守自动批准）时不再投递 pending 事件', () => {
    let ingress: KapInteractionIngress;
    ingress = new KapInteractionIngress({
      sessionId: () => 'sess-1',
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
      audit: vi.fn(),
      notice: vi.fn(),
      requestReplay: vi.fn(),
      surfaceApproval: () => ingress.markResolved('int-1'),
    });
    try {
      expect(ingress.onFrame(interaction())).toEqual({});
      expect(ingress.hasCards()).toBe(false);
    } finally {
      ingress.dispose();
    }
  });

  it('会话不匹配 / 空 id / 坏帧一律丢弃并审计', () => {
    const { ingress, calls } = setup();
    expect(ingress.onFrame(interaction({ session_id: 'other' }))).toEqual({});
    expect(ingress.onFrame(interaction({ interaction_id: '' }))).toEqual({});
    const badStatus = interaction();
    Reflect.set(badStatus, 'status', 'mystery');
    expect(ingress.onFrame(badStatus)).toEqual({});
    const badKind = interaction();
    Reflect.set(badKind, 'kind', 'mystery');
    expect(ingress.onFrame(badKind)).toEqual({});
    expect(calls.surface).toHaveLength(0);
    expect(calls.audits.map((a) => a.kind)).toEqual(
      expect.arrayContaining([
        'interaction-session-mismatch',
        'interaction-empty-id',
        'interaction-bad-status',
        'interaction-bad-kind',
      ]),
    );
  });

  it('缺少 request / questions 空的坏帧不产卡', () => {
    const { ingress, calls } = setup();
    expect(ingress.onFrame(interaction({ request: undefined }))).toEqual({});
    expect(ingress.onFrame(questionFrame({ request: { questions: [] } }))).toEqual({});
    expect(calls.surface).toHaveLength(0);
    expect(calls.adopt).toHaveLength(0);
    expect(calls.audits.map((a) => a.kind)).toEqual(
      expect.arrayContaining(['interaction-invalid-approval', 'interaction-invalid-question']),
    );
  });

  it('markResolved 写 tombstone：重订阅回放不再出卡，也不再触发 resolve', () => {
    const { ingress, calls } = setup();
    ingress.onFrame(interaction());
    ingress.markResolved('int-1');
    expect(ingress.hasCards()).toBe(false);

    expect(ingress.onFrame(interaction()).pending).toBeUndefined();
    expect(calls.surface).toHaveLength(1);
    expect(ingress.onFrame(endedFrame()).ended).toBeUndefined();
    expect(calls.resolve).toHaveLength(0);
  });
});

describe('KapInteractionIngress question flow', () => {
  it('多问 flow 只用 interaction_id 出一张 flow，requestIds 覆盖每个 step', () => {
    const { ingress, calls } = setup();
    const result = ingress.onFrame(questionFrame());
    expect(calls.adopt).toHaveLength(1);
    expect(result.pending).toEqual({
      type: 'event.question.requested',
      payload: expect.objectContaining({
        question_id: 'int-1',
        questions: expect.arrayContaining([expect.objectContaining({ id: 'q_0' })]),
      }),
      interactionId: 'int-1',
      requestIds: ['int-1#0', 'int-1#1'],
    });
    expect(ingress.kindOf('int-1')).toBe('question');
    expect(ingress.requestIdsOf('int-1')).toEqual(['int-1#0', 'int-1#1']);

    expect(ingress.onFrame(questionFrame())).toEqual({});
    expect(calls.adopt).toHaveLength(1);
  });

  it('跨宿主 ended 收掉全部 step，重复 ended/pending 幂等', () => {
    const { ingress, calls } = setup();
    ingress.onFrame(questionFrame());
    const ended = ingress.onFrame(endedFrame({ outcome: 'dismissed' }));
    expect(ended.ended).toEqual({
      interactionId: 'int-1',
      requestIds: ['int-1#0', 'int-1#1'],
      outcome: 'dismissed',
    });
    expect(calls.resolve).toEqual(['int-1']);
    expect(ingress.hasCards()).toBe(false);

    expect(ingress.onFrame(endedFrame())).toEqual({});
    expect(calls.resolve).toEqual(['int-1']);
    expect(ingress.onFrame(questionFrame()).pending).toBeUndefined();
    expect(calls.adopt).toHaveLength(1);
  });

  it('三问 flow 的 requestIds 完整覆盖 #0..#2', () => {
    const { ingress } = setup();
    const result = ingress.onFrame(
      questionFrame({
        request: { questions: [{ id: 'q_0' }, { id: 'q_1' }, { id: 'q_2' }] },
      }),
    );
    expect(result.pending?.requestIds).toEqual(['int-1#0', 'int-1#1', 'int-1#2']);
  });
});

describe('KapInteractionIngress expiry 与对账时钟', () => {
  it('expires_at 到点只提示、不 resolve、卡片保留；过期后不计入 watchdog 挂起集合', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-30T00:00:00.000Z'));
    const { ingress, calls } = setup();
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    ingress.onFrame(interaction({ request: { tool_name: 'Bash', expires_at: expiresAt } }));
    expect(ingress.hangingRequestIds()).toEqual(['int-1']);

    vi.advanceTimersByTime(60_000);
    expect(calls.expired).toEqual([['int-1']]);
    expect(calls.resolve).toEqual([]);
    expect(ingress.hasCards()).toBe(true);
    expect(ingress.hangingRequestIds()).toEqual([]);

    // 同一到期点只提示一次。
    expect(ingress.onTick(Date.now()).staleIds).toEqual([]);
    // 卡片仍可由服务端 terminal 收掉。
    ingress.onFrame(endedFrame());
    expect(calls.resolve).toEqual(['int-1']);
  });

  it('重复 pending 携带更晚的 expires_at 时以新寿命为准', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-30T00:00:00.000Z'));
    const { ingress, calls } = setup();
    ingress.onFrame(
      interaction({ request: { tool_name: 'Bash', expires_at: new Date(Date.now() + 60_000).toISOString() } }),
    );
    ingress.onFrame(
      interaction({ request: { tool_name: 'Bash', expires_at: new Date(Date.now() + 600_000).toISOString() } }),
    );
    vi.advanceTimersByTime(120_000);
    expect(calls.expired).toEqual([]);
    vi.advanceTimersByTime(480_000);
    expect(calls.expired).toEqual([['int-1']]);
  });

  it('onTick 幂等返回新到期 id；无 expires_at 的审批不伪造过期时间', () => {
    const { ingress, calls } = setup();
    ingress.onFrame(interaction({ interaction_id: 'no-expiry' }));
    expect(ingress.onTick(Date.now() + 10 * 60 * 60_000).staleIds).toEqual([]);

    ingress.onFrame(
      interaction({
        interaction_id: 'with-expiry',
        request: { tool_name: 'Bash', expires_at: '2026-10-30T01:00:00.000Z' },
      }),
    );
    expect(ingress.onTick(Date.parse('2026-10-30T01:00:01.000Z')).staleIds).toEqual(['with-expiry']);
    expect(ingress.onTick(Date.parse('2026-10-30T01:00:02.000Z')).staleIds).toEqual([]);
    expect(calls.resolve).toEqual([]);
  });

  it('有卡时每 30 分钟重发订阅 + 对账，收卡后停表', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-30T00:00:00.000Z'));
    const { ingress, calls } = setup();
    ingress.onFrame(questionFrame());

    vi.advanceTimersByTime(30 * 60_000);
    expect(calls.reconciles).toBe(1);
    expect(calls.replays).toBe(1);
    expect(calls.resolve).toEqual([]);

    vi.advanceTimersByTime(30 * 60_000);
    expect(calls.reconciles).toBe(2);
    expect(calls.replays).toBe(2);

    ingress.onFrame(endedFrame());
    vi.advanceTimersByTime(30 * 60_000);
    expect(calls.reconciles).toBe(2);
    expect(calls.replays).toBe(2);
  });

  it('resetAll 清状态与定时器；dispose 后不再处理帧', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-30T00:00:00.000Z'));
    const { ingress, calls } = setup();
    ingress.onFrame(questionFrame());
    ingress.resetAll();
    expect(ingress.hasCards()).toBe(false);
    vi.advanceTimersByTime(60 * 60_000);
    expect(calls.reconciles).toBe(0);
    expect(calls.replays).toBe(0);

    ingress.onFrame(questionFrame());
    ingress.dispose();
    expect(ingress.hasCards()).toBe(false);
    expect(ingress.onFrame(questionFrame())).toEqual({});
    expect(calls.adopt).toHaveLength(2);
  });
});

describe('KapInteractionIngress subscribe ack 回放看护', () => {
  it('ack 后 1s 内没收到同 id 帧 → 重发一次订阅', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-30T00:00:00.000Z'));
    const { ingress, calls } = setup();
    ingress.onFrame(interaction());
    ingress.onSubscribed();
    expect(calls.replays).toBe(0);
    vi.advanceTimersByTime(1_000);
    expect(calls.replays).toBe(1);
    expect(calls.audits.map((a) => a.kind)).toContain('interaction-replay-missing');
  });

  it('ack 后收到同 id 回放帧 → 不再重发', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-30T00:00:00.000Z'));
    const { ingress, calls } = setup();
    ingress.onFrame(interaction());
    ingress.onSubscribed();
    ingress.onFrame(interaction());
    vi.advanceTimersByTime(1_000);
    expect(calls.replays).toBe(0);
  });

  it('没有 pending 卡时 ack 不排回放', () => {
    vi.useFakeTimers();
    const { ingress, calls } = setup();
    ingress.onSubscribed();
    vi.advanceTimersByTime(5_000);
    expect(calls.replays).toBe(0);
  });
});

describe('KapInteractionIngress tombstone 边界', () => {
  it('ended tombstone 上限 256：最老的被淘汰，最近的仍挡 pending', () => {
    const { ingress, calls } = setup();
    for (let i = 0; i < 300; i += 1) {
      ingress.onFrame(endedFrame({ interaction_id: `old-${i}` }));
    }
    expect(calls.surface).toHaveLength(0);

    // 前 44 个已被淘汰：重新 pending 会出卡。
    expect(ingress.onFrame(interaction({ interaction_id: 'old-40' })).pending).toBeDefined();
    // 最近的仍在 tombstone 内：不重新出卡。
    expect(ingress.onFrame(interaction({ interaction_id: 'old-299' })).pending).toBeUndefined();
    expect(calls.surface).toHaveLength(1);
  });
});
