/**
 * OmpAdapter 后台任务 rail 上报单测（omp RPC → `background.task.*`）。
 *
 * 框架与 `OmpAdapter.subagent.test.ts` 同手法：不经真实子进程，直调私有
 * `handleFrame` 驱动真机帧形状（`.dev/omp-protocol-research/23-probe-subagent.md`）。
 *
 * 钉住的契约：
 *   · 契约 506：引擎自报「终态 / 静默」信号有语义边界 —— 后台任务 `isTerminal`
 *     不得清掉仍存活的作业账，rail 与计数同生同灭；
 *   · **只有 `detached:true` 的子代理才进 rail**（前台/阻塞式子代理只开卡，不上报）；
 *   · lifecycle started → upsert（running/subagent/可取消/父 toolCallId 归属）；
 *   · progress → 字段变化才 upsert（progressText / eventCount / lastEvent /
 *     outputTail / elapsedMs / tokens / cost / toolCount / model）；
 *   · lifecycle 终态 / 子代理 agent_end 终态 / async-result → settled（completed/
 *     failed/canceled）；session_settled 对仍活跃的任务如实标 `lost`（不伪造完成）；
 *   · `details.async` 的 bash/eval 作业建独立 rail 任务（bash→shell、不可取消），
 *     `type:'task'` 由子代理帧负责、不另建。
 */
import { afterEach, describe, expect, it } from 'vitest';

import type { BackgroundTaskView } from '@shared/backgroundTask';
import type { EngineEvent } from '@shared/types';
import {
  createFakeOmpSession,
  type FakeOmpSession,
} from '../../../../test/helpers/engineCompatibility/adapterTestSeams';

type Json = Record<string, unknown>;
type UpsertEvent = Extract<EngineEvent, { type: 'background.task.upsert' }>;
type SettledEvent = Extract<EngineEvent, { type: 'background.task.settled' }>;

const sessions: FakeOmpSession[] = [];

afterEach(async () => {
  for (const s of sessions.splice(0)) await s.dispose();
});

async function makeAdapter() {
  const session = createFakeOmpSession();
  sessions.push(session);
  await session.start();
  return {
    adapter: session.adapter,
    session,
    as: { handleFrame: (frame: Json) => session.emitFrame(frame) },
    events: session.events,
  };
}

const upserts = (events: EngineEvent[]): UpsertEvent[] =>
  events.filter((e): e is UpsertEvent => e.type === 'background.task.upsert');
const settled = (events: EngineEvent[]): SettledEvent[] =>
  events.filter((e): e is SettledEvent => e.type === 'background.task.settled');
const taskUpserts = (events: EngineEvent[], id: string): UpsertEvent[] =>
  upserts(events).filter((e) => e.task.id === id);
const cardUpserts = (events: EngineEvent[], toolCallId: string) =>
  events.filter(
    (e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert' && e.toolCallId === toolCallId,
  );
const statusEvents = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'background.status' }> => e.type === 'background.status');

/** rail taskId 带派发身份：`subagent:<parentToolCallId>:<id>`。 */
const SUB_TASK_ID = 'subagent:call_bg:BgSub';

const SUB_FILE = '/tmp/omp-nonexistent/BgSub.jsonl';

/** 真机 `subagent_lifecycle.payload` 键集（`raw/23/progress.jsonl` 实测：无 `description`）。 */
function lifecycle(status: string, over: Json = {}): Json {
  return {
    type: 'subagent_lifecycle',
    payload: {
      id: 'BgSub',
      agent: 'task',
      parentToolCallId: 'call_bg',
      detached: true,
      agentSource: 'bundled',
      status,
      sessionFile: SUB_FILE,
      index: 0,
      ...over,
    },
  };
}

/** 真机 `subagent_progress.payload` 形状（progress 字段逐字取自探针）。 */
function progressFrame(progressOver: Json = {}, payloadOver: Json = {}): Json {
  return {
    type: 'subagent_progress',
    payload: {
      index: 0,
      agent: 'task',
      agentSource: 'bundled',
      task: 'Complete assignment thoroughly:\n\nReply with BG_OK',
      parentToolCallId: 'call_bg',
      detached: true,
      assignment: 'Reply with BG_OK',
      progress: {
        index: 0,
        id: 'BgSub',
        agent: 'task',
        agentSource: 'bundled',
        status: 'running',
        lastIntent: 'Reading files',
        recentTools: [{ tool: 'bash', args: 'ls', intent: 'Listing files' }],
        recentOutput: ['line one', 'line two'],
        toolCount: 3,
        requests: 1,
        tokens: 1200,
        cost: 0.01,
        durationMs: 4500,
        resolvedModel: 'wb/deepseek-v4.1-flash:max',
        resolvedModelIdentity: 'wb/deepseek-v4.1-flash',
        contextTokens: 1300,
        ...progressOver,
      },
      sessionFile: SUB_FILE,
      ...payloadOver,
    },
  };
}

/** 真机 `details.async` 工具结果形状（bash 后台作业）。 */
function bashToolResult(asyncOver: Json = {}): Json {
  return {
    content: [{ type: 'text', text: 'Backgrounded as job bg_1 (killed once it has run 300s in total).' }],
    details: { async: { state: 'running', jobId: 'bg_1', type: 'bash', ...asyncOver } },
  };
}

describe('OmpAdapter 后台任务 rail — 子代理', () => {
  it('detached:true 的 lifecycle started 建 rail 任务（subagent/running/可取消/父调用归属）', async () => {
    const { adapter, as, events } = await makeAdapter();
    as.handleFrame(lifecycle('started'));

    const tasks = taskUpserts(events, 'subagent:call_bg:BgSub');
    expect(tasks).toHaveLength(1);
    const task = tasks[0]!.task;
    expect(task).toMatchObject({
      id: 'subagent:call_bg:BgSub',
      engine: 'omp',
      kind: 'subagent',
      status: 'running',
      title: 'BgSub',
      tracking: 'live',
      cancellable: true,
      link: { toolCallId: 'call_bg' },
      source: 'engine',
      detail: { agentType: 'task' },
    });
    expect(typeof task.startedAt).toBe('number');
    expect(typeof task.updatedAt).toBe('number');
    // 卡照常开，且打 background（后台派发）。
    expect(cardUpserts(events, 'call_bg')[0]?.content?.background).toBe(true);
    await adapter.dispose();
  });

  it('detached:false 的前台子代理：开卡但不上报 rail、不打 background', async () => {
    const { adapter, as, events } = await makeAdapter();
    as.handleFrame(lifecycle('started', { detached: false, description: '前台子代理' }));
    as.handleFrame(progressFrame({}, { detached: false }));

    expect(upserts(events)).toHaveLength(0);
    const cards = cardUpserts(events, 'call_bg');
    expect(cards.length).toBeGreaterThan(0);
    expect(cards.every((c) => c.content?.background !== true)).toBe(true);
    // 卡仍在推进（in_progress），不是被吞掉。
    expect(cards.at(-1)?.status).toBe('in_progress');
    await adapter.dispose();
  });

  it('progress 合并上报：字段变化才 emit（同帧去重）', async () => {
    const { adapter, as, events } = await makeAdapter();
    as.handleFrame(lifecycle('started'));
    as.handleFrame(progressFrame());

    const afterFirst = taskUpserts(events, 'subagent:call_bg:BgSub');
    expect(afterFirst).toHaveLength(2); // started + progress
    expect(afterFirst[1]!.task).toMatchObject({
      status: 'running',
      progressText: 'Reading files',
      eventCount: 3,
      lastEvent: 'line two',
      outputTail: ['line one', 'line two'],
      elapsedMs: 4500,
      detail: {
        agentType: 'task',
        model: 'wb/deepseek-v4.1-flash:max',
        tokens: 1200,
        cost: 0.01,
        toolCount: 3,
      },
    });

    // 完全相同的 progress 帧 → 不重复上报。
    as.handleFrame(progressFrame());
    expect(taskUpserts(events, 'subagent:call_bg:BgSub')).toHaveLength(2);

    // 字段变化 → 再报一帧。
    as.handleFrame(progressFrame({ lastIntent: 'Writing files', toolCount: 4, tokens: 1500, durationMs: 5200 }));
    const latest = taskUpserts(events, 'subagent:call_bg:BgSub').at(-1)!.task;
    expect(latest.progressText).toBe('Writing files');
    expect(latest.eventCount).toBe(4);
    expect(latest.elapsedMs).toBe(5200);
    expect(latest.detail?.tokens).toBe(1500);
    await adapter.dispose();
  });

  it('★ 卡面签名不变但 recentOutput/cost 变化：后台 rail 仍更新（去重不得掐断 rail 输入）', async () => {
    const { adapter, as, events } = await makeAdapter();
    as.handleFrame(lifecycle('started'));
    as.handleFrame(progressFrame());
    const before = taskUpserts(events, SUB_TASK_ID).length;

    // line/stats/model 全部不变，只有 rail 自己的字段变化。
    as.handleFrame(progressFrame({ recentOutput: ['line one', 'line two', 'line three'], cost: 0.02 }));

    const after = taskUpserts(events, SUB_TASK_ID);
    expect(after).toHaveLength(before + 1);
    expect(after.at(-1)!.task).toMatchObject({
      lastEvent: 'line three',
      outputTail: ['line one', 'line two', 'line three'],
      detail: expect.objectContaining({ cost: 0.02 }),
    });
    await adapter.dispose();
  });

  it('lifecycle 终态：completed → settled completed；aborted → canceled', async () => {
    {
      const { adapter, as, events } = await makeAdapter();
      as.handleFrame(lifecycle('started'));
      as.handleFrame(lifecycle('completed'));
      expect(settled(events)).toEqual([
        expect.objectContaining({ taskId: 'subagent:call_bg:BgSub', status: 'completed' }),
      ]);
      await adapter.dispose();
    }
    {
      const { adapter, as, events } = await makeAdapter();
      as.handleFrame(lifecycle('started'));
      as.handleFrame(lifecycle('aborted'));
      expect(settled(events)).toEqual([
        expect.objectContaining({ taskId: 'subagent:call_bg:BgSub', status: 'canceled' }),
      ]);
      await adapter.dispose();
    }
  });

  it('progress 先带 status:aborted 也能收口（不依赖 lifecycle 终态帧）', async () => {
    const { adapter, as, events } = await makeAdapter();
    as.handleFrame(lifecycle('started'));
    as.handleFrame(progressFrame({ status: 'aborted' }));
    expect(settled(events)).toEqual([
      expect.objectContaining({ taskId: 'subagent:call_bg:BgSub', status: 'canceled' }),
    ]);
    await adapter.dispose();
  });

  it('★ agent_end{isTerminal} 不得抢先按 completed 结算：随后 lifecycle failed/aborted 必须如实落地', async () => {
    for (const [terminal, expected] of [
      ['failed', 'failed'],
      ['aborted', 'canceled'],
    ] as const) {
      const { adapter, as, events } = await makeAdapter();
      as.handleFrame(lifecycle('started'));
      as.handleFrame({
        type: 'subagent_event',
        payload: { id: 'BgSub', event: { type: 'agent_end', isTerminal: true } },
      });
      // 真机时序：agent_end 比 lifecycle 终态早 ~4ms —— 此刻**不得**结算 rail。
      expect(settled(events)).toEqual([]);
      as.handleFrame(lifecycle(terminal));
      expect(settled(events)).toEqual([
        expect.objectContaining({ taskId: SUB_TASK_ID, status: expected }),
      ]);
      await adapter.dispose();
    }
  });

  it('agent_end 已收口后，progress.status 终态仍能落地（不被 view.terminated 吞掉）', async () => {
    const { adapter, as, events } = await makeAdapter();
    as.handleFrame(lifecycle('started'));
    as.handleFrame({
      type: 'subagent_event',
      payload: { id: 'BgSub', event: { type: 'agent_end', isTerminal: true } },
    });
    as.handleFrame(progressFrame({ status: 'failed' }));
    expect(settled(events)).toEqual([
      expect.objectContaining({ taskId: SUB_TASK_ID, status: 'failed' }),
    ]);
    await adapter.dispose();
  });

  it('★ 同名子代理第二次派发：rail taskId 带父调用身份，不被终态粘滞吞掉', async () => {
    const { adapter, as, events } = await makeAdapter();
    as.handleFrame(lifecycle('started'));
    as.handleFrame(lifecycle('completed'));
    // 模型自选 name 可重复：第二次派发复用 `BgSub`，父调用不同。
    as.handleFrame(lifecycle('started', { parentToolCallId: 'call_bg2' }));

    expect(taskUpserts(events, SUB_TASK_ID)[0]!.task.status).toBe('running');
    const second = taskUpserts(events, 'subagent:call_bg2:BgSub');
    expect(second).toHaveLength(1);
    expect(second[0]!.task).toMatchObject({ status: 'running', title: 'BgSub' });
    await adapter.dispose();
  });

  it('★ 同名派发复用：上一轮的迟到投递信封不得结算新任务', async () => {
    const { adapter, as, events } = await makeAdapter();
    as.handleFrame(lifecycle('started'));
    as.handleFrame(lifecycle('completed'));
    // 第二轮同名派发（新父调用）→ 新视图、新 rail 任务仍在跑。
    as.handleFrame(lifecycle('started', { parentToolCallId: 'call_bg2' }));
    // 上一轮的投递信封迟到：timestamp 早于第二轮视图的派发时刻。
    as.handleFrame({
      type: 'message_end',
      message: {
        role: 'custom',
        customType: 'async-result',
        content:
          '<system-notice><task-result id="BgSub" agent="task" status="completed"><output>OLD</output></task-result></system-notice>',
        timestamp: Date.now() - 60_000,
        details: { jobs: [{ jobId: 'BgSub', type: 'task' }] },
      },
    });
    expect(settled(events).filter((e) => e.taskId === 'subagent:call_bg2:BgSub')).toEqual([]);
    await adapter.dispose();
  });

  it('★ 引擎意外退出：rail 全部标 lost、子代理卡同口径收口、后台计数 reset', async () => {
    const { adapter, session, as, events } = await makeAdapter();
    as.handleFrame(lifecycle('started'));
    session.emitExit({ code: 1, signal: null, error: new Error('omp exited with code 1') });

    expect(settled(events)).toEqual([
      expect.objectContaining({ taskId: SUB_TASK_ID, status: 'lost' }),
    ]);
    const lastCard = cardUpserts(events, 'call_bg').at(-1)!;
    expect(lastCard.status).toBe('canceled');
    expect(lastCard.content?.background).toBe(false);
    expect(statusEvents(events).some((e) => e.change === 'reset' && e.alive === 0)).toBe(true);
    await adapter.dispose();
  });

  it('async-result 投递信封 = 权威终态（cancelled → canceled + abort-reason）', async () => {
    const { adapter, as, events } = await makeAdapter();
    as.handleFrame(lifecycle('started'));
    as.handleFrame({
      type: 'message_end',
      message: {
        role: 'custom',
        customType: 'async-result',
        content:
          '<system-notice>\nBackground job BgSub has completed.\n<task-result id="BgSub" agent="task" status="cancelled" duration="4.4s">\n' +
          '<meta lines="1" size="0B" />\n<abort-reason>Cancelled by caller</abort-reason>\n<output>\n(no output) after 1 req\n</output>\n</task-result>\n</system-notice>',
        details: { jobs: [{ jobId: 'BgSub', type: 'task', label: 'BgSub', durationMs: 4442 }] },
      },
    });
    expect(settled(events)).toEqual([
      expect.objectContaining({
        taskId: 'subagent:call_bg:BgSub',
        status: 'canceled',
        error: 'Cancelled by caller',
      }),
    ]);
    // 卡照旧收结果正文（rail 结算不改变卡语义）。
    expect(cardUpserts(events, 'call_bg').at(-1)?.content?.text).toContain('(no output)');
    await adapter.dispose();
  });

  it('session_settled：仍活跃的 detached 子代理标 lost（绝不伪造 completed）', async () => {
    const { adapter, as, events } = await makeAdapter();
    as.handleFrame(lifecycle('started'));
    as.handleFrame(progressFrame());
    as.handleFrame({ type: 'session_settled' });

    const out = settled(events);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ taskId: 'subagent:call_bg:BgSub', status: 'lost' });
    expect(out.some((e) => e.status === 'completed')).toBe(false);
    // 只结算 rail 不收卡会让正文卡永久停在 in_progress + background（契约 210/212）。
    const lastCard = cardUpserts(events, 'call_bg').at(-1)!;
    expect(lastCard.status).toBe('canceled');
    expect(lastCard.content?.background).toBe(false);
    await adapter.dispose();
  });
});

describe('OmpAdapter 后台任务 rail — 异步作业', () => {
  it('bash 的 details.async running 建 shell 任务（不可取消 + toolCallId 归属），终态收口', async () => {
    const { adapter, as, events } = await makeAdapter();
    as.handleFrame({
      type: 'tool_execution_start',
      toolCallId: 'call_bash',
      toolName: 'bash',
      args: { command: 'sleep 6' },
      intent: 'Running requested sleep command',
    });
    as.handleFrame({
      type: 'tool_execution_end',
      toolCallId: 'call_bash',
      toolName: 'bash',
      result: bashToolResult(),
    });

    const tasks = taskUpserts(events, 'async:1:bg_1');
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.task).toMatchObject({
      id: 'async:1:bg_1',
      engine: 'omp',
      kind: 'shell',
      status: 'running',
      title: 'Running requested sleep command',
      cancellable: false,
      tracking: 'live',
      link: { toolCallId: 'call_bash' },
      source: 'engine',
    });

    // 重复的 running 帧不重复建任务。
    as.handleFrame({
      type: 'tool_execution_update',
      toolCallId: 'call_bash',
      toolName: 'bash',
      partialResult: bashToolResult(),
    });
    expect(taskUpserts(events, 'async:1:bg_1')).toHaveLength(1);

    as.handleFrame({
      type: 'tool_execution_update',
      toolCallId: 'call_bash',
      toolName: 'bash',
      partialResult: bashToolResult({ state: 'completed' }),
    });
    expect(settled(events)).toEqual([
      expect.objectContaining({ taskId: 'async:1:bg_1', status: 'completed' }),
    ]);
    await adapter.dispose();
  });

  it('★ agent_end{isTerminal} 不得清掉仍在 rail 上存活的异步作业（计数与 rail 同源）', async () => {
    const { adapter, as, events } = await makeAdapter();
    as.handleFrame({
      type: 'tool_execution_start',
      toolCallId: 'call_bash',
      toolName: 'bash',
      args: { command: 'npm run typecheck' },
      intent: '运行项目完整类型检查',
    });
    as.handleFrame({
      type: 'tool_execution_end',
      toolCallId: 'call_bash',
      toolName: 'bash',
      result: bashToolResult(),
    });
    expect(statusEvents(events).at(-1)).toMatchObject({ alive: 1 });

    // 主回合收尾：模型已 `wait` 过后台作业，omp 认为没有 async delivery（isTerminal），
    // 但作业本身仍在跑 —— 此刻**不得**出账，否则 rail 在跑、placeholder/看板却显示已空闲。
    as.handleFrame({ type: 'agent_end', isTerminal: true });
    expect(statusEvents(events).at(-1)).toMatchObject({ alive: 1 });
    expect(settled(events)).toHaveLength(0);
    expect(taskUpserts(events, 'async:1:bg_1')).toHaveLength(1);

    // 作业真终态才出账 + rail 收口。
    as.handleFrame({
      type: 'tool_execution_update',
      toolCallId: 'call_bash',
      toolName: 'bash',
      partialResult: bashToolResult({ state: 'completed' }),
    });
    expect(statusEvents(events).at(-1)).toMatchObject({ alive: 0 });
    expect(settled(events)).toEqual([
      expect.objectContaining({ taskId: 'async:1:bg_1', status: 'completed' }),
    ]);
    await adapter.dispose();
  });

  it('async.type === task 不另建作业任务（子代理帧负责）', async () => {
    const { adapter, as, events } = await makeAdapter();
    as.handleFrame({
      type: 'tool_execution_end',
      toolCallId: 'call_task',
      toolName: 'task',
      result: { content: [], details: { async: { state: 'running', jobId: 'BgSub', type: 'task' } } },
    });
    expect(taskUpserts(events, 'async:1:BgSub')).toHaveLength(0);
    await adapter.dispose();
  });

  it('★ wait/jobs 快照 details.jobs[] 是 bash 作业的带内终态通道（RPC JobSnapshot 用 id）', async () => {
    const { adapter, as, events } = await makeAdapter();
    as.handleFrame({
      type: 'tool_execution_end',
      toolCallId: 'call_bash',
      toolName: 'bash',
      result: bashToolResult(),
    });
    as.handleFrame({
      type: 'tool_execution_end',
      toolCallId: 'call_jobs',
      toolName: 'jobs',
      result: {
        content: [],
        details: { jobs: [{ id: 'bg_1', type: 'bash', status: 'completed', label: 'sleep', durationMs: 1000 }] },
      },
    });
    expect(settled(events)).toEqual([
      expect.objectContaining({ taskId: 'async:1:bg_1', status: 'completed' }),
    ]);
    await adapter.dispose();
  });

  it('★ cancel 快照 details.cancelled[] 结算对应 rail 任务（canceled）', async () => {
    const { adapter, as, events } = await makeAdapter();
    as.handleFrame({
      type: 'tool_execution_end',
      toolCallId: 'call_bash',
      toolName: 'bash',
      result: bashToolResult(),
    });
    as.handleFrame({
      type: 'tool_execution_end',
      toolCallId: 'call_cancel',
      toolName: 'cancel',
      result: { content: [], details: { cancelled: [{ id: 'bg_1', status: 'cancelled' }] } },
    });
    expect(settled(events)).toEqual([
      expect.objectContaining({ taskId: 'async:1:bg_1', status: 'canceled' }),
    ]);
    await adapter.dispose();
  });

  it('★ async-result 的 details.jobs[] 无 status：不得伪造 completed（交给 session_settled 标 lost）', async () => {
    const { adapter, as, events } = await makeAdapter();
    as.handleFrame({
      type: 'tool_execution_end',
      toolCallId: 'call_bash',
      toolName: 'bash',
      result: bashToolResult(),
    });
    // 真机 cancel.jsonl 实测：投递信封 jobs[] 只有 jobId/type/label/durationMs，无 status；
    // <task-result> 块只对子代理存在。
    as.handleFrame({
      type: 'message_end',
      message: {
        role: 'custom',
        customType: 'async-result',
        content: '<system-notice>Background job bg_1 has completed.</system-notice>',
        details: { jobs: [{ jobId: 'bg_1', type: 'bash', label: 'sleep', durationMs: 1000 }] },
      },
    });
    expect(settled(events)).toEqual([]);
    as.handleFrame({ type: 'session_settled' });
    expect(settled(events)).toEqual([
      expect.objectContaining({ taskId: 'async:1:bg_1', status: 'lost' }),
    ]);
    await adapter.dispose();
  });

  it('session_settled：登记中的 bash 作业整批出清（bgKeys 不漏 job key）', async () => {
    const { adapter, as, events } = await makeAdapter();
    as.handleFrame({
      type: 'tool_execution_end',
      toolCallId: 'call_bash',
      toolName: 'bash',
      result: bashToolResult(),
    });
    as.handleFrame({ type: 'session_settled' });
    // 台账计数必须归零（否则「后台运行中」徽标常亮 / canSuspendAdapter 恒 false）。
    const statuses = statusEvents(events);
    expect(statuses.at(-1)).toMatchObject({ alive: 0 });
    await adapter.dispose();
  });

  it('session_settled：仍活跃的异步作业标 lost', async () => {
    const { adapter, as, events } = await makeAdapter();
    as.handleFrame({
      type: 'tool_execution_end',
      toolCallId: 'call_bash',
      toolName: 'bash',
      result: bashToolResult(),
    });
    as.handleFrame({ type: 'session_settled' });
    expect(settled(events)).toEqual([
      expect.objectContaining({ taskId: 'async:1:bg_1', status: 'lost' }),
    ]);
    await adapter.dispose();
  });
});

/** 防「字段名漂移」的窄类型锚点：BackgroundTaskView 的必填面在测试里逐字出现。 */
const _requiredTaskFields: Array<keyof BackgroundTaskView> = [
  'id',
  'engine',
  'kind',
  'status',
  'title',
  'updatedAt',
  'cancellable',
  'tracking',
  'source',
];
void _requiredTaskFields;
