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
import { ClaudeAdapter, type ClaudeAdapterOptions } from './ClaudeAdapter';

type Json = Record<string, unknown>;

type AdapterInternals = {
  handleLine(line: string): void;
  dispose(): Promise<void>;
  child: unknown;
  bg: { alive: number; pending: number };
  monitorCards: Map<string, { title: string; monitor: unknown; taskId?: string; eventCount: number }>;
  monitorTaskIdToToolUse: Map<string, string>;
  asyncTaskIds: Set<string>;
};

const adapters: ClaudeAdapter[] = [];

function makeAdapter(opts: Partial<ClaudeAdapterOptions> = {}): {
  adapter: ClaudeAdapter;
  as: AdapterInternals;
  events: EngineEvent[];
} {
  const events: EngineEvent[] = [];
  const adapter = new ClaudeAdapter({ cwd: '.', ...opts }, (e) => events.push(e));
  adapters.push(adapter);
  return { adapter, as: adapter as unknown as AdapterInternals, events };
}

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
  for (const adapter of adapters.splice(0)) {
    (adapter as unknown as AdapterInternals).child = undefined;
    await adapter.dispose().catch(() => undefined);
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
    expect(as.bg.alive).toBe(1);
    expect(as.monitorCards.size).toBe(1);
  });

  it('tool_result 是派发回执：卡保持 in_progress、账本不结清、回执不当事', () => {
    const { as, events } = makeAdapter();
    as.handleLine(toolUse('mon-1', { description: '等待 dev server', command: 'npm run dev' }));
    as.handleLine(toolResult('mon-1', 'Monitor started (task task-1, 300s). You will be notified on each event.', {
      structured: { taskId: 'task-1', timeoutMs: 300_000 },
    }));

    expect(as.monitorCards.size).toBe(1);
    expect(as.monitorCards.get('mon-1')?.taskId).toBe('task-1');
    expect(as.monitorTaskIdToToolUse.get('task-1')).toBe('mon-1');
    expect(as.bg.alive).toBe(1);
    expect(monitorCards(events, 'mon-1').some((c) => c.status === 'completed')).toBe(false);
    const card = monitorCards(events, 'mon-1').at(-1);
    expect(card?.content?.monitor?.eventCount).toBeUndefined();
    expect(card?.content?.monitor?.lastEvent).toBeUndefined();
  });

  it('task_started：登记 task_id，但绝不把 Monitor 收进 asyncTaskIds（不挂起主回合）', () => {
    const { as } = makeAdapter();
    as.handleLine(toolUse('mon-1', { description: '等待 dev server', command: 'npm run dev' }));
    as.handleLine(toolResult('mon-1', 'Monitor started (task task-1)', { structured: { taskId: 'task-1' } }));
    as.handleLine(taskStarted('task-1', 'mon-1'));

    expect(as.asyncTaskIds.has('mon-1')).toBe(false);
    expect(as.monitorTaskIdToToolUse.get('task-1')).toBe('mon-1');
    expect(as.bg.alive).toBe(1);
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
    expect(card?.status).toBe('in_progress');
    expect(card?.content?.monitor).toMatchObject({
      eventCount: 2,
      lastEvent: 'Local: http://localhost:5173',
    });
    expect(card?.content?.monitor?.events).toEqual(['VITE ready', 'Local: http://localhost:5173']);
    expect(as.bg.alive).toBe(1);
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
    expect(as.bg.alive).toBe(0);
    expect(as.monitorCards.size).toBe(0);
    expect(as.monitorTaskIdToToolUse.size).toBe(0);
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
    expect(as.bg.alive).toBe(0);
    expect(as.monitorCards.size).toBe(0);
  });

  it('conversation_reset：在途 Monitor 收 canceled 卡并结清账本', () => {
    const { as, events } = makeAdapter();
    as.handleLine(toolUse('mon-1', { description: '等待 dev server', command: 'npm run dev' }));
    expect(as.bg.alive).toBe(1);

    as.handleLine(line({ type: 'conversation_reset', new_conversation_id: 'conv-new', trigger: 'clear' }));

    const canceled = monitorCards(events, 'mon-1').find((c) => c.status === 'canceled');
    expect(canceled).toBeTruthy();
    expect(as.bg.alive).toBe(0);
    expect(as.monitorCards.size).toBe(0);
    expect(as.monitorTaskIdToToolUse.size).toBe(0);
  });
});
