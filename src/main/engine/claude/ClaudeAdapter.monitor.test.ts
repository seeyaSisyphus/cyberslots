/**
 * ClaudeAdapter `Monitor` 工具链路回归锚点（2.1.296）。
 *
 * 真实线网形态（本机 2.1.296 包源核对）：
 *   tool_use → 建卡 + 入后台账本
 *   tool_result → **派发回执**（MonitorOutput `{taskId,timeoutMs,persistent?}` /
 *                 "Monitor started (task …)"），**不是终态**
 *   task_started → 登记 task_id ↔ tool_use_id，**不挂起主回合**
 *   user 消息（mode:task-notification / monitorEvent）→ 追加事件尾部
 *   task_notification → 真终态，收卡 + 结清账本
 *
 * 直调 handleLine，不 spawn。删掉任一分支必须让本文件转红。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import {
  createFakeClaudeSession,
  type FakeClaudeSession,
} from '../../../../test/helpers/engineCompatibility/adapterTestSeams';

type Json = Record<string, unknown>;

type SessionHandle = {
  session: FakeClaudeSession;
  as: { handleLine(line: string): void };
  events: EngineEvent[];
};

const sessions: FakeClaudeSession[] = [];

function makeAdapter(): SessionHandle {
  const session = createFakeClaudeSession();
  sessions.push(session);
  return {
    session,
    as: { handleLine: (raw: string) => session.adapter.ingestStreamLine(raw) },
    events: session.events,
  };
}

async function startTurn(session: FakeClaudeSession, text = 'run'): Promise<{ promise: Promise<void> }> {
  const promise = session.adapter.prompt(text);
  await Promise.resolve();
  await Promise.resolve();
  return { promise };
}

const bgStatus = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'background.status' }> => e.type === 'background.status');

const line = (ev: Json): string => JSON.stringify(ev);

const toolUse = (id: string, input: Json): string =>
  line({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Monitor', input }] },
  });

const toolResult = (id: string, content: string, opts: { isError?: boolean; structured?: Json } = {}): string =>
  line({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: opts.isError }] },
    ...(opts.structured ? { tool_use_result: opts.structured } : {}),
  });

const taskStarted = (taskId: string, toolUseId: string): string =>
  line({
    type: 'system',
    subtype: 'task_started',
    task_id: taskId,
    tool_use_id: toolUseId,
    task_type: 'local_bash',
    shell_kind: 'monitor',
  });

const monitorEvent = (watchId: string, text: string): string =>
  line({
    type: 'user',
    mode: 'task-notification',
    monitorEvent: { watchId, kind: 'event' },
    message: { role: 'user', content: [{ type: 'text', text }] },
  });

const taskNotification = (taskId: string, status: string, summary = ''): string =>
  line({ type: 'system', subtype: 'task_notification', task_id: taskId, status, summary });

const monitorCards = (
  events: EngineEvent[],
  id?: string,
): Array<Extract<EngineEvent, { type: 'tool.upsert' }>> =>
  events.filter(
    (e): e is Extract<EngineEvent, { type: 'tool.upsert' }> =>
      e.type === 'tool.upsert' &&
      (id ? e.toolCallId === id : e.toolName === 'Monitor' || !!e.content?.monitor),
  );

afterEach(async () => {
  for (const session of sessions.splice(0)) {
    await session.dispose().catch(() => undefined);
  }
  vi.restoreAllMocks();
});

describe('ClaudeAdapter Monitor 工具链路', () => {
  it('tool_use：建 Monitor 卡（description 标题）并入后台账本', () => {
    const { as, events } = makeAdapter();
    as.handleLine(toolUse('mon-1', { description: '等待 dev server', command: 'npm run dev', timeout_ms: 300_000 }));

    const cards = monitorCards(events);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      toolCallId: 'mon-1',
      title: '等待 dev server',
      status: 'in_progress',
      content: {
        monitor: { kind: 'command', target: 'npm run dev', timeoutMs: 300_000 },
      },
    });
    expect(bgStatus(events).at(-1)?.alive).toBe(1);
  });

  it('tool_result 是派发回执：卡保持 in_progress、账本不结清、回执不当事', () => {
    const { as, events } = makeAdapter();
    as.handleLine(toolUse('mon-1', { description: '等待 dev server', command: 'npm run dev' }));
    as.handleLine(toolResult('mon-1', 'Monitor started (task task-1, 300s). You will be notified on each event.', {
      structured: { taskId: 'task-1', timeoutMs: 300_000 },
    }));

    expect(bgStatus(events).at(-1)?.alive).toBe(1);
    expect(monitorCards(events, 'mon-1').some((c) => c.status === 'completed')).toBe(false);
    const card = monitorCards(events, 'mon-1').at(-1);
    expect(card?.content?.monitor?.eventCount).toBeUndefined();
    expect(card?.content?.monitor?.lastEvent).toBeUndefined();

    // 回执已登记 taskId → mon-1 映射，即使跳过 task_started 也能正确路由后续 monitorEvent。
    as.handleLine(monitorEvent('task-1', '<task-notification><event>probe</event></task-notification>'));
    expect(monitorCards(events, 'mon-1').at(-1)?.content?.monitor?.lastEvent).toBe('probe');
  });

  it('task_started：登记 task_id，但绝不把 Monitor 收进 asyncTaskIds（不挂起主回合）', async () => {
    const { session, as, events } = makeAdapter();
    const turn = await startTurn(session);
    as.handleLine(toolUse('mon-1', { description: '等待 dev server', command: 'npm run dev' }));
    as.handleLine(toolResult('mon-1', 'Monitor started (task task-1)', { structured: { taskId: 'task-1' } }));
    as.handleLine(taskStarted('task-1', 'mon-1'));

    expect(bgStatus(events).at(-1)?.alive).toBe(1);
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await turn.promise;
    expect(events.filter((e) => e.type === 'turn.ended')).toHaveLength(1);
  });

  it('tool_progress：更新进行中卡片的 elapsedMs', () => {
    const { as, events } = makeAdapter();
    as.handleLine(toolUse('mon-1', { description: '等待 dev server', command: 'npm run dev' }));
    as.handleLine(line({
      type: 'tool_progress',
      tool_use_id: 'mon-1',
      tool_name: 'Monitor',
      elapsed_time_seconds: 12,
    }));

    expect(monitorCards(events, 'mon-1').some((c) => c.content?.elapsedMs === 12_000)).toBe(true);
  });

  it('monitorEvent user 消息：追加有界事件尾部，不推进回合', () => {
    const { as, events } = makeAdapter();
    as.handleLine(toolUse('mon-1', { description: '等待 dev server', command: 'npm run dev' }));
    as.handleLine(toolResult('mon-1', 'Monitor started (task task-1)', { structured: { taskId: 'task-1' } }));
    as.handleLine(monitorEvent('task-1', '<task-notification>VITE ready\nLocal: http://localhost:5173</task-notification>'));

    const card = monitorCards(events, 'mon-1').at(-1);
    // 事件帧**不带 status**：重复 in_progress 会被 SessionManager 当成「新工具开始」
    // 清空回合正文累计（正文被高频监控事件截碎）。
    expect(card?.status).toBeUndefined();
    expect(card?.content?.monitor).toMatchObject({
      eventCount: 2,
      lastEvent: 'Local: http://localhost:5173',
    });
    expect(card?.content?.monitor?.events).toEqual(['VITE ready', 'Local: http://localhost:5173']);
    expect(card?.content?.background).toBe(true);
    expect(bgStatus(events).at(-1)?.alive).toBe(1);
  });

  it('value.body 的 <event> 标签：逐条提取原文（wrapper 不进事件）', () => {
    const { as, events } = makeAdapter();
    as.handleLine(toolUse('mon-1', { description: '等待 dev server', command: 'npm run dev' }));
    as.handleLine(toolResult('mon-1', 'Monitor started (task task-1)', { structured: { taskId: 'task-1' } }));
    as.handleLine(line({
      type: 'user',
      mode: 'task-notification',
      monitorEvent: { watchId: 'task-1', kind: 'output' },
      value: {
        taskId: 'task-1',
        summary: 'Monitor event: "VITE ready"',
        body: '<system-reminder><task-notification><event>VITE ready</event></task-notification></system-reminder>',
      },
    }));

    const card = monitorCards(events, 'mon-1').at(-1);
    expect(card?.content?.monitor?.events).toEqual(['VITE ready']);
    expect(card?.content?.monitor?.eventCount).toBe(1);
  });

  it('只有 value.summary：从 `Monitor event: "…"` 解出事件原文', () => {
    const { as, events } = makeAdapter();
    as.handleLine(toolUse('mon-1', { description: '等待 dev server', command: 'npm run dev' }));
    as.handleLine(toolResult('mon-1', 'Monitor started (task task-1)', { structured: { taskId: 'task-1' } }));
    as.handleLine(line({
      type: 'user',
      mode: 'task-notification',
      value: { taskId: 'task-1', summary: 'Monitor event: "server ready"' },
    }));

    expect(monitorCards(events, 'mon-1').at(-1)?.content?.monitor).toMatchObject({
      eventCount: 1,
      lastEvent: 'server ready',
      events: ['server ready'],
    });
  });

  it('线网不带 watchId：唯一在跑的 Monitor 可无歧义归属', () => {
    const { as, events } = makeAdapter();
    as.handleLine(toolUse('mon-1', { description: '等待 dev server', command: 'npm run dev' }));
    as.handleLine(line({
      type: 'user',
      mode: 'task-notification',
      message: { role: 'user', content: [{ type: 'text', text: '<task-notification><event>line a</event></task-notification>' }] },
    }));

    expect(monitorCards(events, 'mon-1').at(-1)?.content?.monitor?.lastEvent).toBe('line a');
  });

  it('多路 Monitor 且不带 watchId：丢弃（绝不把 A 的输出挂到 B）', () => {
    const { as, events } = makeAdapter();
    as.handleLine(toolUse('mon-1', { description: 'mon A', command: 'a' }));
    as.handleLine(toolUse('mon-2', { description: 'mon B', command: 'b' }));
    const before = monitorCards(events).length;

    as.handleLine(line({
      type: 'user',
      mode: 'task-notification',
      message: { role: 'user', content: [{ type: 'text', text: '<task-notification><event>line a</event></task-notification>' }] },
    }));

    expect(monitorCards(events)).toHaveLength(before);
  });

  it('普通子代理的 <task-notification> 不被误当监控事件（无 Monitor 标记）', () => {
    const { as, events } = makeAdapter();
    as.handleLine(toolUse('mon-1', { description: '等待 dev server', command: 'npm run dev' }));
    const before = monitorCards(events).length;

    as.handleLine(line({
      type: 'user',
      mode: 'task-notification',
      message: { role: 'user', content: [{ type: 'text', text: '<task-notification>Agent "audit" finished</task-notification>' }] },
    }));

    expect(monitorCards(events)).toHaveLength(before);
  });

  it('事件计数是真实累计：超过 50 条尾部窗口后不饱和', () => {
    const { as, events } = makeAdapter();
    as.handleLine(toolUse('mon-1', { description: '等待 dev server', command: 'npm run dev' }));
    as.handleLine(toolResult('mon-1', 'Monitor started (task task-1)', { structured: { taskId: 'task-1' } }));
    for (let i = 0; i < 55; i += 1) {
      as.handleLine(monitorEvent('task-1', `<task-notification><event>line ${i}</event></task-notification>`));
    }

    const card = monitorCards(events, 'mon-1').at(-1);
    expect(card?.content?.monitor?.eventCount).toBe(55);
    expect(card?.content?.monitor?.events).toHaveLength(50);
    expect(card?.content?.monitor?.lastEvent).toBe('line 54');
  });

  it('task_notification：真终态收 completed 卡并结清账本', () => {
    const { as, events } = makeAdapter();
    as.handleLine(toolUse('mon-1', { description: '等待 dev server', command: 'npm run dev' }));
    as.handleLine(toolResult('mon-1', 'Monitor started (task task-1)', { structured: { taskId: 'task-1' } }));
    as.handleLine(monitorEvent('task-1', '<task-notification>VITE ready</task-notification>'));
    as.handleLine(taskNotification('task-1', 'completed', 'server ready'));

    const done = monitorCards(events, 'mon-1').find((c) => c.status === 'completed');
    expect(done).toBeTruthy();
    expect(done?.content?.monitor?.lastEvent).toBe('server ready');
    expect(done?.content?.background).toBe(false);
    // Monitor 终态不会自起接续回合 → 不进 pending（否则完成语义空等 30s）。
    expect(bgStatus(events).at(-1)).toMatchObject({ alive: 0, pending: 0 });
    const countAfterDone = monitorCards(events).length;
    as.handleLine(monitorEvent('task-1', '<task-notification><event>late</event></task-notification>'));
    expect(monitorCards(events)).toHaveLength(countAfterDone);
  });

  it('WS 形态：target 取 ws.url', () => {
    const { as, events } = makeAdapter();
    as.handleLine(toolUse('mon-ws', { description: '监听事件流', ws: { url: 'wss://example.test/events' }, timeout_ms: 60_000 }));

    const card = monitorCards(events, 'mon-ws')[0];
    expect(card?.content?.monitor).toMatchObject({
      kind: 'ws',
      target: 'wss://example.test/events',
      timeoutMs: 60_000,
    });
  });

  it('旧版/前台终态 result（无 taskId 回执）：失败收 failed 卡并回滚账本', () => {
    const { as, events } = makeAdapter();
    as.handleLine(toolUse('mon-1', { description: '等待 dev server', command: 'npm run dev' }));
    as.handleLine(toolResult('mon-1', 'monitor failed', { isError: true }));

    const failed = monitorCards(events, 'mon-1').find((c) => c.status === 'failed');
    expect(failed).toBeTruthy();
    expect(bgStatus(events).at(-1)?.alive).toBe(0);
    const before = monitorCards(events).length;
    as.handleLine(line({
      type: 'user',
      mode: 'task-notification',
      message: { role: 'user', content: [{ type: 'text', text: '<task-notification><event>late</event></task-notification>' }] },
    }));
    expect(monitorCards(events)).toHaveLength(before);
  });

  it('conversation_reset：在途 Monitor 收 canceled 卡并结清账本', () => {
    const { as, events } = makeAdapter();
    as.handleLine(toolUse('mon-1', { description: '等待 dev server', command: 'npm run dev' }));
    as.handleLine(taskStarted('task-1', 'mon-1'));
    expect(bgStatus(events).at(-1)?.alive).toBe(1);

    as.handleLine(line({ type: 'conversation_reset', new_conversation_id: 'conv-new', trigger: 'clear' }));

    const canceled = monitorCards(events, 'mon-1').find((c) => c.status === 'canceled');
    expect(canceled).toBeTruthy();
    expect(bgStatus(events).at(-1)?.alive).toBe(0);
    const before = monitorCards(events).length;
    as.handleLine(monitorEvent('task-1', '<task-notification><event>late</event></task-notification>'));
    expect(monitorCards(events)).toHaveLength(before);
  });

  it('★ Monitor 只保引擎活性、不挂起回合完成（普通后台任务仍挂起）', async () => {
    const { session, as, events } = makeAdapter();
    const t1 = await startTurn(session, 'turn-1');
    as.handleLine(toolUse('mon-1', { description: '等待 dev server', command: 'npm run dev' }));
    expect(bgStatus(events).at(-1)?.alive).toBe(1);
    // 监控可跑 30 分钟：若按普通后台任务挂起回合，完成通知/队列派发会被整段压住。
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await t1.promise;
    expect(events.filter((e) => e.type === 'turn.ended')).toHaveLength(1);

    const t2 = await startTurn(session, 'turn-2');
    as.handleLine(line({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'bg-bash', name: 'Bash', input: { command: 'sleep 60', run_in_background: true } }],
      },
    }));
    as.handleLine(line({
      type: 'system',
      subtype: 'task_started',
      task_id: 'task-bash',
      tool_use_id: 'bg-bash',
      task_type: 'local_bash',
      is_backgrounded: true,
    }));
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    // 普通后台 Bash 在跑 → turn-2 被挂起，不再产出第二条 turn.ended。
    expect(events.filter((e) => e.type === 'turn.ended')).toHaveLength(1);
    session.process()!.emitExit(0, null);
    await t2.promise;
  });

  it('★ 终态早于派发回执：迟到回执不把 canceled 翻成 completed', () => {
    const { as, events } = makeAdapter();
    as.handleLine(toolUse('mon-1', { description: '等待 dev server', command: 'npm run dev' }));
    as.handleLine(taskStarted('task-1', 'mon-1'));
    as.handleLine(taskNotification('task-1', 'stopped'));
    expect(monitorCards(events, 'mon-1').some((c) => c.status === 'canceled')).toBe(true);
    const before = monitorCards(events).length;

    as.handleLine(toolResult('mon-1', 'Monitor started (task task-1)'));

    expect(monitorCards(events)).toHaveLength(before);
    expect(monitorCards(events).some((c) => c.status === 'completed')).toBe(false);
  });

  it('★ 带 watchId 但映射已删：不按「唯一在跑」兜底（A 的迟到事件不得挂到 B）', () => {
    const { as, events } = makeAdapter();
    as.handleLine(toolUse('mon-1', { description: 'mon A', command: 'a' }));
    as.handleLine(toolUse('mon-2', { description: 'mon B', command: 'b' }));
    as.handleLine(taskStarted('task-a', 'mon-1'));
    as.handleLine(taskNotification('task-a', 'completed'));
    const before = monitorCards(events, 'mon-2').length;

    // A 已终态、映射已删；此刻只剩 B 在跑，不能把 A 的事件挂到 B。
    as.handleLine(monitorEvent('task-a', '<task-notification><event>A late line</event></task-notification>'));

    expect(monitorCards(events, 'mon-2')).toHaveLength(before);
    expect(monitorCards(events, 'mon-2').some((c) => c.content?.monitor?.lastEvent === 'A late line')).toBe(false);
  });

  it('★ task_started 的 monitor 命名族：即使没有卡也绝不进 asyncTaskIds', async () => {
    const { session, as, events } = makeAdapter();
    const turn = await startTurn(session);
    as.handleLine(line({
      type: 'system',
      subtype: 'task_started',
      task_id: 'task-x',
      tool_use_id: 'ghost-mon',
      task_type: 'local_monitor',
    }));
    as.handleLine(line({
      type: 'system',
      subtype: 'task_started',
      task_id: 'task-y',
      tool_use_id: 'ghost-shell',
      shell_kind: 'monitor',
    }));
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await turn.promise;
    expect(events.filter((e) => e.type === 'turn.ended')).toHaveLength(1);
  });

  it('dispose：静默清理在途 Monitor 映射，不广播 canceled', async () => {
    const { session, as, events } = makeAdapter();
    await session.start();
    as.handleLine(toolUse('mon-1', { description: '等待 dev server', command: 'npm run dev' }));
    as.handleLine(taskStarted('task-1', 'mon-1'));
    expect(bgStatus(events).at(-1)?.alive).toBe(1);

    const before = events.length;
    await session.dispose();

    expect(monitorCards(events.slice(before))).toHaveLength(0);
    expect(monitorCards(events).some((c) => c.status === 'canceled')).toBe(false);
  });
});
