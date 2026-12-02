import { describe, expect, it } from 'vitest';

import type { CanonicalFrame } from '../ir';
import type { GenTiming } from '../turnUsage';
import {
  AntigravityWorkflowCoordinator,
  type AntigravityWorkflowHost,
} from './antigravityWorkflow';
import type { AntigravityWorkflowTaskBinding } from './antigravityTranscriptWatch';

const ACP_ID = 'call_10018524510735019050';
const TX_ID = 'tx_step_4';
const WF_SESSION = '21306894-cc15-4b61-b9ec-e81d8d4ba426';
const TASK_ID = `${WF_SESSION}/task-4`;
const FAST_ID = '28ac66ae-8915-4b31-92b6-6aff9b963309';
const SLOW_ID = '256a2713-f54e-449b-82ef-1fdeef32c298';
const DESC = 'Background Probe: Run Fast and Slow agents concurrently';
const SCRIPT = 'phase("Background Probe")\nres = await parallel([])\n';
const ACP_INPUT = { Description: DESC, Script: SCRIPT, WaitMsBeforeAsync: 0 };
const TRANSCRIPT_INPUT = { name: 'run_workflow', ...ACP_INPUT };

const TASK_LOG_RUNNING = [
  '- [phase] Background Probe',
  '- [agent:self] Fast Agent: running',
  '- [agent:self] Slow Agent: running',
  '',
].join('\n');

const TASK_LOG_IDS = [
  '- [phase] Background Probe',
  `- [agent:self] Fast Agent: running (${FAST_ID})`,
  `- [agent:self] Slow Agent: running (${SLOW_ID})`,
  '',
].join('\n');

const TASK_LOG_PARTIAL = [
  '- [phase] Background Probe',
  `- [agent:self] Fast Agent: done (${FAST_ID}): "FAST_AGENT_DONE"`,
  `- [agent:self] Slow Agent: running (${SLOW_ID})`,
  '',
].join('\n');

const TASK_LOG_DONE = [
  '- [phase] Background Probe',
  `- [agent:self] Fast Agent: done (${FAST_ID}): "FAST_AGENT_DONE"`,
  `- [agent:self] Slow Agent: done (${SLOW_ID}): "SLOW_AGENT_DONE"`,
  '',
].join('\n');

const TASK_LOG_DONE_TRUNCATED = [
  '- [phase] Background Probe',
  `- [agent:self] Fast Agent: done (${FAST_ID}): "FAST_AGENT_DONE"`,
  `- [agent:self] Slow Agent: done (${SLOW_ID}): "SLOW_AGENT_DONE\\nReliable software ...`,
  '',
].join('\n');

const COMPLETION_TEXT = [
  `Task id "${TASK_ID}" finished with result:`,
  `Workflow "${DESC}" completed.`,
  'Logs:',
  '- [phase] Background Probe',
  '- [Fast Agent Result]',
  'FAST_AGENT_DONE',
  '- [Slow Agent Result]',
  'SLOW_AGENT_DONE',
  '</SYSTEM_MESSAGE>',
].join('\n');

const FAST_RESULT = 'FAST_AGENT_DONE';
const SLOW_RESULT = 'SLOW_AGENT_DONE\nReliable software represents the cornerstone.';

function childLog(input: {
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  result: string;
  model?: string;
}): string {
  return `${[
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-19T14:00:00Z',
      content: '<USER_REQUEST>\nDo it\n</USER_REQUEST>',
    }),
    JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-19T14:00:04Z',
      model: input.model ?? 'gemini-3.8-flash-low',
      input_tokens: input.inputTokens,
      cache_read_tokens: input.cacheReadTokens,
      output_tokens: input.outputTokens,
      tool_calls: [{ name: 'finish', args: { result: input.result } }],
    }),
  ].join('\n')}\n`;
}

interface Timer {
  at: number;
  fn: () => void;
}

function createHarness(opts?: { enableDiscovery?: boolean }) {
  const frames: CanonicalFrame[] = [];
  const bgRegisters: Array<{ key: string; title: string }> = [];
  const bgSettles: Array<{ key: string; expectContinuation?: boolean }> = [];
  const usage: Array<{
    delta: { input: number; cacheRead: number; output: number };
    opts: { calls?: number; toolCalls?: number; model?: string; timing: GenTiming };
  }> = [];
  const continues: string[] = [];
  const held: string[] = [];
  const released: string[] = [];
  const taskLogs = new Map<string, string>();
  const childLogs = new Map<string, string>();
  const discoveredBindings: AntigravityWorkflowTaskBinding[] = [];
  const timers = new Map<number, Timer>();
  let timerSeq = 0;
  let now = 1_000;
  let turnActive = false;

  const host: AntigravityWorkflowHost = {
    emitFrame: (frame) => frames.push(frame),
    holdTool: (key) => held.push(key),
    releaseTool: (key) => released.push(key),
    registerBg: (key, opts) => {
      bgRegisters.push({ key, title: opts.title });
      return true;
    },
    settleBg: (opts) => bgSettles.push(opts),
    readTaskLog: (taskId) => {
      const text = taskLogs.get(taskId);
      return text === undefined ? undefined : { path: `/brain/${taskId}.log`, text };
    },
    readChildTranscript: (childId) => {
      const text = childLogs.get(childId);
      return text === undefined ? undefined : { path: `/${childId}.jsonl`, text };
    },
    ...(opts?.enableDiscovery ? { discoverWorkflowBindings: () => [...discoveredBindings] } : {}),
    addBackgroundUsage: (delta, opts) => usage.push({ delta, opts }),
    isTurnActive: () => turnActive,
    isDisposed: () => false,
    continueTurn: (reason) => continues.push(reason),
    now: () => now,
    setTimeout: (fn, ms) => {
      timerSeq += 1;
      timers.set(timerSeq, { at: now + ms, fn });
      return timerSeq;
    },
    clearTimeout: (handle) => {
      timers.delete(handle as number);
    },
    log: () => undefined,
  };

  const coordinator = new AntigravityWorkflowCoordinator(host, {
    pollMs: 100,
    drainMs: 1_000,
    maxStallMs: 60_000,
  });

  const advance = (ms: number): void => {
    now += ms;
    for (;;) {
      let dueId: number | undefined;
      let dueAt = Number.POSITIVE_INFINITY;
      for (const [id, timer] of timers) {
        if (timer.at <= now && timer.at < dueAt) {
          dueAt = timer.at;
          dueId = id;
        }
      }
      if (dueId === undefined) return;
      const timer = timers.get(dueId);
      timers.delete(dueId);
      timer?.fn();
    }
  };

  const toolFrames = () =>
    frames.filter(
      (frame): frame is Extract<CanonicalFrame, { kind: 'tool.upsert' }> =>
        frame.kind === 'tool.upsert',
    );
  const latestCard = (id = ACP_ID) =>
    toolFrames()
      .filter((frame) => frame.toolCallId === id)
      .at(-1);
  const workflowFrames = () =>
    toolFrames().filter((frame) => frame.toolKind === 'workflow');

  const openAcp = (status: 'in_progress' | 'pending' | 'completed' | 'failed' = 'in_progress') => {
    coordinator.handleToolUpdate({
      id: ACP_ID,
      update: {
        sessionUpdate: status === 'in_progress' ? 'tool_call' : 'tool_call_update',
        title: 'Run run_workflow',
        status,
      },
      rawInput: ACP_INPUT,
      isUpdate: status !== 'in_progress',
      status,
      turnId: 1,
    });
  };

  const openRunning = () => {
    openAcp('in_progress');
    coordinator.handleToolUpdate({
      id: ACP_ID,
      update: { sessionUpdate: 'tool_call_update', status: 'in_progress' },
      isUpdate: true,
      status: 'in_progress',
      turnId: 1,
    });
  };

  const claimTranscript = () => {
    coordinator.handleToolUpdate({
      id: TX_ID,
      update: {
        title: 'Run run_workflow',
        status: 'in_progress',
        rawInput: TRANSCRIPT_INPUT,
      },
      rawInput: TRANSCRIPT_INPUT,
      isUpdate: false,
      status: 'in_progress',
      turnId: 2,
    });
  };

  const startTask = () => {
    coordinator.handleToolUpdate({
      id: TX_ID,
      update: {
        toolCallId: TX_ID,
        status: 'in_progress',
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: `Tool is running as a background task with task id: ${TASK_ID}\nTask Description: ${DESC}\nTask logs are available at: file:///tmp/task-4.log`,
            },
          },
        ],
      },
      isUpdate: true,
      status: 'in_progress',
      turnId: 2,
    });
  };

  return {
    coordinator,
    frames,
    bgRegisters,
    bgSettles,
    usage,
    continues,
    held,
    released,
    taskLogs,
    childLogs,
    discoveredBindings,
    toolFrames,
    latestCard,
    workflowFrames,
    openAcp,
    openRunning,
    claimTranscript,
    startTask,
    advance,
    setTurnActive: (value: boolean) => {
      turnActive = value;
    },
    timerCount: () => timers.size,
  };
}

describe('antigravityWorkflow 协调器', () => {
  it('ACP 首帧开 workflow 卡；pending 不登记后台，批准后的 in_progress 才登记账本与 rail', () => {
    const h = createHarness();
    h.openAcp('in_progress');
    expect(h.workflowFrames()).toHaveLength(1);
    expect(h.latestCard()).toMatchObject({
      toolCallId: ACP_ID,
      toolName: 'run_workflow',
      toolKind: 'workflow',
      status: 'in_progress',
      content: { workflow: { name: DESC, status: 'in_progress', phases: [] } },
    });
    expect(h.bgRegisters).toHaveLength(0);

    h.coordinator.handleToolUpdate({
      id: ACP_ID,
      update: { sessionUpdate: 'tool_call_update', status: 'pending' },
      isUpdate: true,
      status: 'pending',
      turnId: 1,
    });
    expect(h.latestCard()?.status).toBe('pending');
    expect(h.bgRegisters).toHaveLength(0);

    h.coordinator.handleToolUpdate({
      id: ACP_ID,
      update: { sessionUpdate: 'tool_call_update', status: 'in_progress' },
      isUpdate: true,
      status: 'in_progress',
      turnId: 1,
    });
    expect(h.latestCard()?.status).toBe('in_progress');
    expect(h.bgRegisters).toHaveLength(1);
    expect(h.bgRegisters[0]).toMatchObject({ title: DESC });
    expect(h.held).toHaveLength(1);
    expect(
      h.frames.some(
        (frame) =>
          frame.kind === 'background.task.upsert' &&
          frame.task.kind === 'workflow' &&
          frame.task.title === DESC,
      ),
    ).toBe(true);
  });

  it('transcript tx_step 只绑定 ACP callId，不产生第二张普通工具卡', () => {
    const h = createHarness();
    h.openRunning();
    h.claimTranscript();
    expect(h.workflowFrames().map((frame) => frame.toolCallId)).toEqual([ACP_ID, ACP_ID]);
    expect(h.workflowFrames().some((frame) => frame.toolCallId === TX_ID)).toBe(false);
    expect(h.latestCard()?.toolCallId).toBe(ACP_ID);
  });

  it('task log 全量快照：running 无 id → id → 分成员 done，最终 Logs 收口并结算 rail/账本', () => {
    const h = createHarness();
    h.openRunning();
    h.claimTranscript();
    h.startTask();
    expect(h.latestCard()?.content?.workflow?.taskId).toBe(TASK_ID);

    h.taskLogs.set(TASK_ID, TASK_LOG_RUNNING);
    h.advance(101);
    expect(h.latestCard()?.content?.workflow?.phases[0]?.agents).toHaveLength(2);
    expect(h.latestCard()?.content?.workflow?.phases[0]?.agents[0]?.id).toContain('agy-workflow-pending:');

    h.taskLogs.set(TASK_ID, TASK_LOG_IDS);
    h.advance(101);
    expect(
      h.latestCard()?.content?.workflow?.phases[0]?.agents.map((agent) => agent.id),
    ).toEqual([FAST_ID, SLOW_ID]);

    h.taskLogs.set(TASK_ID, TASK_LOG_PARTIAL);
    h.advance(101);
    expect(
      h.latestCard()?.content?.workflow?.phases[0]?.agents.map((agent) => agent.state),
    ).toEqual(['done', 'running']);

    h.taskLogs.set(TASK_ID, TASK_LOG_DONE);
    h.advance(101);
    expect(
      h.latestCard()?.content?.workflow?.phases[0]?.agents.map((agent) => agent.state),
    ).toEqual(['done', 'done']);

    h.taskLogs.set(TASK_ID, [
      '- [phase] Background Probe',
      '- [Fast Agent Result]',
      'FAST_AGENT_DONE',
      '- [Slow Agent Result]',
      'SLOW_AGENT_DONE',
      '',
    ].join('\n'));
    h.advance(101);
    expect(h.latestCard()?.content?.workflow?.phases[0]?.agents.map((agent) => agent.state)).toEqual(['done', 'done']);
    expect(h.latestCard()?.content?.workflow?.phases[0]?.agents.map((agent) => agent.resultPreview)).toEqual([
      'FAST_AGENT_DONE',
      'SLOW_AGENT_DONE',
    ]);

    h.setTurnActive(false);
    expect(h.coordinator.onTaskCompletion({ taskId: TASK_ID, text: COMPLETION_TEXT, output: COMPLETION_TEXT }, true)).toBe(true);
    expect(h.continues).toEqual(['workflow-task']);
    expect(h.bgSettles[0]?.expectContinuation).toBe(true);
    const card = h.latestCard();
    expect(card?.status).toBe('completed');
    expect(card?.content?.workflow?.status).toBe('completed');
    expect(card?.content?.workflow?.phases[0]?.agents.map((agent) => agent.state)).toEqual([
      'done',
      'done',
    ]);
    expect(h.bgSettles).toHaveLength(1);
    expect(
      h.frames.some(
        (frame) =>
          frame.kind === 'background.task.settled' && frame.status === 'completed',
      ),
    ).toBe(true);
    expect(
      h.usage,
      '没有子转录时间戳时不拿 run 墙钟冒充生成时长',
    ).toHaveLength(0);
    expect(h.released).toHaveLength(1);
  });

  it('成员累计快照按 childId 水位做非负差分，最终补读不双计并回填完整 finish result', () => {
    const h = createHarness();
    h.openRunning();
    h.claimTranscript();
    h.startTask();

    h.taskLogs.set(TASK_ID, TASK_LOG_IDS);
    h.childLogs.set(
      FAST_ID,
      childLog({ inputTokens: 100, cacheReadTokens: 10, outputTokens: 20, result: FAST_RESULT }),
    );
    h.childLogs.set(
      SLOW_ID,
      childLog({ inputTokens: 200, cacheReadTokens: 20, outputTokens: 30, result: SLOW_RESULT }),
    );
    h.advance(101);
    expect(h.usage).toHaveLength(2);
    expect(h.usage.map((entry) => entry.delta)).toEqual([
      { input: 100, cacheRead: 10, output: 20 },
      { input: 200, cacheRead: 20, output: 30 },
    ]);

    h.taskLogs.set(TASK_ID, TASK_LOG_DONE_TRUNCATED);
    h.childLogs.set(
      FAST_ID,
      childLog({ inputTokens: 150, cacheReadTokens: 10, outputTokens: 40, result: FAST_RESULT }),
    );
    h.advance(101);
    expect(h.usage).toHaveLength(3);
    expect(h.usage[2]?.delta).toEqual({ input: 50, cacheRead: 0, output: 20 });
    expect(
      h.latestCard()?.content?.workflow?.phases[0]?.agents[0]?.resultPreview,
    ).toBe(FAST_RESULT);

    expect(h.coordinator.onTaskCompletion({ taskId: TASK_ID, text: COMPLETION_TEXT, output: COMPLETION_TEXT }, false)).toBe(true);
    expect(h.usage).toHaveLength(3);
    h.childLogs.set(FAST_ID, `${h.childLogs.get(FAST_ID)!.trimEnd()}\n${JSON.stringify({
      step_index: 3,
      source: 'MODEL',
      type: 'GENERIC',
      created_at: '2026-11-19T14:00:20Z',
      content: 'Task is complete',
    })}\n`);
    h.advance(101);
    expect(
      h.usage.slice(0, 2).map((entry) => entry.opts.timing),
      'Generic 行不再单独放大生成时长',
    ).toEqual([{ genMs: 4_000 }, { genMs: 4_000 }]);
    expect(h.usage).toHaveLength(3);
    const card = h.latestCard();
    expect(card?.content?.workflow?.usage?.totalTokens).toBe(450);
    expect(card?.content?.workflow?.phases[0]?.agents.map((agent) => agent.tokens)).toEqual([
      200, 250,
    ]);
    expect(card?.content?.workflow?.phases[0]?.agents[1]?.resultPreview).toBe(SLOW_RESULT);
  });

  it('同一 childId 跨阶段复用时继续读取后续 planner，增量账与结果不停在首轮', () => {
    const h = createHarness();
    h.openRunning();
    h.claimTranscript();
    h.startTask();
    h.taskLogs.set(TASK_ID, TASK_LOG_IDS);
    h.childLogs.set(
      FAST_ID,
      childLog({ inputTokens: 100, cacheReadTokens: 0, outputTokens: 20, result: 'FIRST' }),
    );
    h.advance(101);
    expect(h.usage).toHaveLength(1);

    h.taskLogs.set(TASK_ID, TASK_LOG_PARTIAL);
    h.advance(101);
    h.taskLogs.set(TASK_ID, TASK_LOG_IDS);
    const first = h.childLogs.get(FAST_ID)!.trimEnd();
    h.childLogs.set(
      FAST_ID,
      `${first}\n${JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-3.8-flash-low',
        input_tokens: 50,
        cache_read_tokens: 0,
        output_tokens: 10,
        tool_calls: [{ name: 'finish', args: { result: 'SECOND' } }],
      })}\n`,
    );
    h.advance(101);

    expect(h.usage.at(-1)?.delta).toEqual({ input: 50, cacheRead: 0, output: 10 });
    expect(h.latestCard()?.content?.workflow?.phases[0]?.agents[0]?.resultPreview).toBe('SECOND');
  });

  it('同一 childId 跨 phase 只汇总一次 tokens，且保留各阶段自己的结果', () => {
    const h = createHarness();
    h.openRunning();
    h.claimTranscript();
    h.startTask();
    h.taskLogs.set(TASK_ID, [
      '- [phase] First',
      `- [agent:self] Fast Agent: done (${FAST_ID}): "FIRST"`,
      '- [phase] Second',
      `- [agent:self] Fast Agent: running (${FAST_ID})`,
      '',
    ].join('\n'));
    h.childLogs.set(FAST_ID, childLog({ inputTokens: 100, cacheReadTokens: 0, outputTokens: 20, result: 'FIRST' }));
    h.advance(101);
    expect(h.latestCard()?.content?.workflow?.usage?.totalTokens).toBe(120);

    const first = h.childLogs.get(FAST_ID)!.trimEnd();
    h.childLogs.set(FAST_ID, `${first}\n${JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      model: 'gemini-3.8-flash-low',
      input_tokens: 50,
      cache_read_tokens: 0,
      output_tokens: 10,
      tool_calls: [{ name: 'finish', args: { result: 'SECOND' } }],
    })}\n`);
    h.advance(101);
    expect(h.latestCard()?.content?.workflow?.usage?.totalTokens).toBe(180);
    expect(h.latestCard()?.content?.workflow?.phases.map((phase) => phase.agents[0]?.resultPreview)).toEqual(['FIRST', 'SECOND']);

    expect(h.coordinator.onTaskCompletion({
      taskId: TASK_ID,
      text: `Workflow "${DESC}" completed.\nLogs:\n- [phase] First\n- [phase] Second\n- [Fast Agent Result]\nSECOND_COMPLETION`,
      output: '',
    }, false)).toBe(true);
    expect(h.latestCard()?.content?.workflow?.phases.map((phase) => phase.agents[0]?.resultPreview)).toEqual(['FIRST', 'SECOND_COMPLETION']);
  });

  it('同一 childId 在新 run 中不从零重放历史用量', () => {
    const h = createHarness();
    h.openRunning();
    h.claimTranscript();
    h.startTask();
    h.taskLogs.set(TASK_ID, TASK_LOG_DONE);
    h.childLogs.set(FAST_ID, childLog({ inputTokens: 100, cacheReadTokens: 0, outputTokens: 20, result: FAST_RESULT }));
    h.childLogs.set(SLOW_ID, childLog({ inputTokens: 200, cacheReadTokens: 0, outputTokens: 30, result: SLOW_RESULT }));
    h.advance(101);
    expect(h.usage).toHaveLength(2);
    expect(h.coordinator.onTaskCompletion({ taskId: TASK_ID, text: COMPLETION_TEXT, output: COMPLETION_TEXT }, false)).toBe(true);

    h.coordinator.handleToolUpdate({
      id: 'call_second_run',
      update: { sessionUpdate: 'tool_call_update', title: 'Run run_workflow', status: 'in_progress' },
      rawInput: ACP_INPUT,
      isUpdate: true,
      status: 'in_progress',
      turnId: 3,
    });
    h.coordinator.handleToolUpdate({
      id: 'tx_step_8',
      update: { status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: `Tool is running as a background task with task id: ${WF_SESSION}/task-8\nTask Description: ${DESC}` } }] },
      isUpdate: true,
      status: 'in_progress',
      turnId: 3,
    });
    h.taskLogs.set(`${WF_SESSION}/task-8`, TASK_LOG_IDS);
    h.advance(101);
    expect(h.usage).toHaveLength(2);
  });

  it('ACP completed 只当回执处理：静默窗口不误杀长 run，迟到 completion 仍能收口', () => {
    const h = createHarness();
    h.openRunning();
    h.claimTranscript();
    h.startTask();
    h.taskLogs.set(TASK_ID, TASK_LOG_RUNNING);
    h.advance(101);
    expect(h.latestCard()?.status).toBe('in_progress');

    h.coordinator.handleToolUpdate({
      id: ACP_ID,
      update: { sessionUpdate: 'tool_call_update', status: 'completed' },
      isUpdate: true,
      status: 'completed',
      turnId: 1,
    });
    h.advance(200);
    expect(h.latestCard()?.status).toBe('in_progress');
    expect(
      h.latestCard()?.content?.workflow?.phases[0]?.agents.map((agent) => agent.state),
    ).toEqual(['running', 'running']);

    h.advance(1_000);
    expect(h.latestCard()?.status).toBe('in_progress');
    expect(
      h.latestCard()?.content?.workflow?.phases[0]?.agents.map((agent) => agent.state),
    ).toEqual(['running', 'running']);
    expect(h.bgSettles).toHaveLength(0);

    h.taskLogs.set(TASK_ID, TASK_LOG_DONE);
    h.advance(100);
    expect(h.coordinator.onTaskCompletion({ taskId: TASK_ID, text: COMPLETION_TEXT, output: COMPLETION_TEXT }, false)).toBe(true);
    expect(h.latestCard()?.status).toBe('completed');
    expect(h.latestCard()?.content?.workflow?.phases[0]?.agents.map((agent) => agent.state)).toEqual(['done', 'done']);
    expect(h.bgSettles).toHaveLength(1);
  });

  it('绝对静默上界才允许失败收口，不伪造引擎错误正文', () => {
    const h = createHarness();
    h.openRunning();
    h.claimTranscript();
    h.startTask();
    h.taskLogs.set(TASK_ID, TASK_LOG_RUNNING);
    h.advance(101);
    h.coordinator.handleToolUpdate({
      id: ACP_ID,
      update: { sessionUpdate: 'tool_call_update', status: 'completed' },
      isUpdate: true,
      status: 'completed',
      turnId: 1,
    });
    h.advance(60_000);
    expect(h.latestCard()?.status).toBe('failed');
    expect(h.latestCard()?.content?.workflow?.error).toBeUndefined();
    expect(h.bgSettles).toHaveLength(1);
  });

  it('从未学到 taskId 的 ACP completed 在短静默窗后按 ACP 结局完成', () => {
    const h = createHarness();
    h.openRunning();
    h.coordinator.handleToolUpdate({
      id: ACP_ID,
      update: { sessionUpdate: 'tool_call_update', status: 'completed' },
      isUpdate: true,
      status: 'completed',
      turnId: 1,
    });
    h.advance(1_000);
    expect(h.latestCard()?.status).toBe('completed');
  });

  it('成员全 done 但完成通知丢失时，绝对上界按真实状态 completed 而非 failed', () => {
    const h = createHarness();
    h.openRunning();
    h.claimTranscript();
    h.startTask();
    h.taskLogs.set(TASK_ID, TASK_LOG_DONE);
    h.advance(101);
    h.coordinator.handleToolUpdate({
      id: ACP_ID,
      update: { sessionUpdate: 'tool_call_update', status: 'completed' },
      isUpdate: true,
      status: 'completed',
      turnId: 1,
    });
    h.advance(60_000);
    expect(h.latestCard()?.status).toBe('completed');
  });

  it('短 run 的最终 Logs 直接完成，不注册后台账本', () => {
    const h = createHarness();
    h.openAcp('in_progress');
    h.coordinator.handleToolUpdate({
      id: ACP_ID,
      update: { sessionUpdate: 'tool_call_update', status: 'completed' },
      isUpdate: true,
      status: 'completed',
      turnId: 1,
    });
    h.claimTranscript();
    h.coordinator.handleToolUpdate({
      id: TX_ID,
      update: {
        status: 'completed',
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: `Workflow "${DESC}" completed.\nLogs:\n- [phase] Background Probe\n- [Result]\nPROBE_OK`,
            },
          },
        ],
      },
      isUpdate: true,
      status: 'completed',
      turnId: 2,
    });
    expect(h.latestCard()?.status).toBe('completed');
    expect(h.latestCard()?.content?.workflow?.phases.map((phase) => phase.title)).toEqual([
      'Background Probe',
    ]);
    expect(h.bgRegisters).toHaveLength(0);
    expect(h.bgSettles).toHaveLength(0);
  });

  it('回合结束仍 pending 的审批 run 立即 canceled，不留下空轮询', () => {
    const h = createHarness();
    h.openAcp('in_progress');
    h.coordinator.handleToolUpdate({
      id: ACP_ID,
      update: { sessionUpdate: 'tool_call_update', status: 'pending' },
      isUpdate: true,
      status: 'pending',
      turnId: 1,
    });
    h.coordinator.settlePendingOnTurnEnd();
    expect(h.latestCard()?.status).toBe('canceled');
    expect(h.coordinator.hasActiveRuns()).toBe(false);
    expect(h.timerCount()).toBe(0);
  });

  it('审批拒绝的 failed 帧立即收口且不登记后台', () => {
    const h = createHarness();
    h.openAcp('in_progress');
    h.coordinator.handleToolUpdate({
      id: ACP_ID,
      update: { sessionUpdate: 'tool_call_update', status: 'pending' },
      isUpdate: true,
      status: 'pending',
      turnId: 1,
    });
    h.coordinator.handleToolUpdate({
      id: ACP_ID,
      update: {
        sessionUpdate: 'tool_call_update',
        status: 'failed',
        content: [{ type: 'content', content: { type: 'text', text: 'Permission denied' } }],
      },
      isUpdate: true,
      status: 'failed',
      turnId: 1,
    });
    expect(h.latestCard()?.status).toBe('failed');
    expect(h.latestCard()?.content?.workflow?.error).toBe('Permission denied');
    expect(h.bgRegisters).toHaveLength(0);
    expect(h.bgSettles).toHaveLength(0);
  });

  it('cancelAll 同批收卡、结清账本与 rail；dispose 只清理不广播', () => {
    const h = createHarness();
    h.openRunning();
    h.claimTranscript();
    h.startTask();
    h.taskLogs.set(TASK_ID, TASK_LOG_RUNNING);
    h.advance(101);

    h.coordinator.cancelAll('canceled', { broadcast: true });
    expect(h.latestCard()?.status).toBe('canceled');
    expect(
      h.latestCard()?.content?.workflow?.phases[0]?.agents.map((agent) => agent.state),
    ).toEqual(['cancelled', 'cancelled']);
    expect(h.bgSettles).toHaveLength(1);
    expect(
      h.frames.some(
        (frame) => frame.kind === 'background.task.settled' && frame.status === 'canceled',
      ),
    ).toBe(true);
    expect(h.coordinator.hasActiveRuns()).toBe(false);

    const h2 = createHarness();
    h2.openRunning();
    h2.claimTranscript();
    const before = h2.frames.length;
    h2.coordinator.dispose();
    h2.advance(10_000);
    expect(h2.frames).toHaveLength(before);
    expect(h2.coordinator.hasActiveRuns()).toBe(false);
    expect(h2.bgSettles).toHaveLength(0);
    expect(h2.timerCount()).toBe(0);
  });

  it('审批中的 transcript replay 不抢跑、不登记后台，回合结束可正常取消', () => {
    const h = createHarness();
    h.openAcp('pending');
    h.claimTranscript();
    h.coordinator.handleToolUpdate({
      id: TX_ID,
      update: {
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: `Workflow "${DESC}" completed.\nLogs:\n- [phase] Late replay` } }],
      },
      isUpdate: true,
      status: 'completed',
      turnId: 1,
    });
    expect(h.latestCard()?.status).toBe('pending');
    expect(h.bgRegisters).toHaveLength(0);
    expect(h.timerCount()).toBe(0);
    h.coordinator.settlePendingOnTurnEnd();
    expect(h.latestCard()?.status).toBe('canceled');
    expect(h.coordinator.hasActiveRuns()).toBe(false);
  });

  it('审批后迟到的 transcript replay 只吞掉，不复活拒绝的 run；相同脚本允许重新发起', () => {
    const h = createHarness();
    h.openAcp('pending');
    h.coordinator.handleToolUpdate({
      id: ACP_ID,
      update: { sessionUpdate: 'tool_call_update', status: 'failed' },
      isUpdate: true,
      status: 'failed',
      turnId: 1,
    });
    const afterFailure = h.workflowFrames().length;
    expect(h.claimTranscript()).toBeUndefined();
    expect(h.workflowFrames()).toHaveLength(afterFailure);
    expect(h.workflowFrames().some((frame) => frame.toolCallId === TX_ID)).toBe(false);
    expect(h.coordinator.hasActiveRuns()).toBe(false);

    h.coordinator.handleToolUpdate({
      id: 'call_rerun',
      update: { sessionUpdate: 'tool_call', title: 'Run run_workflow', status: 'in_progress' },
      rawInput: ACP_INPUT,
      isUpdate: false,
      status: 'in_progress',
      turnId: 2,
    });
    expect(h.latestCard('call_rerun')?.status).toBe('in_progress');
    h.coordinator.handleToolUpdate({
      id: 'tx_step_9',
      update: { status: 'in_progress', rawInput: TRANSCRIPT_INPUT },
      rawInput: TRANSCRIPT_INPUT,
      isUpdate: false,
      status: 'in_progress',
      turnId: 2,
    });
    expect(h.workflowFrames().some((frame) => frame.toolCallId === 'tx_step_9')).toBe(false);
    expect(h.bgRegisters).toHaveLength(1);
  });

  it('同名同脚本并发 run 按 generic 出场顺序各自领取 taskId', () => {
    const h = createHarness();
    for (const id of ['call_first', 'call_second']) {
      h.coordinator.handleToolUpdate({
        id,
        update: { sessionUpdate: 'tool_call', title: 'Run run_workflow', status: 'in_progress' },
        rawInput: ACP_INPUT,
        isUpdate: false,
        status: 'in_progress',
        turnId: 1,
      });
    }
    for (const [index, step] of [10, 11].entries()) {
      const taskId = `${WF_SESSION}/task-${20 + index}`;
      expect(h.coordinator.handleToolUpdate({
        id: `tx_step_${step}`,
        update: {
          status: 'in_progress',
          content: [{ type: 'content', content: { type: 'text', text: `Tool is running as a background task with task id: ${taskId}\nTask Description: ${DESC}` } }],
        },
        isUpdate: true,
        status: 'in_progress',
        turnId: 1,
      })).toBe(true);
      expect(h.latestCard(index === 0 ? 'call_first' : 'call_second')?.content?.workflow?.taskId).toBe(taskId);
    }
    expect(h.bgRegisters).toHaveLength(2);
    expect(h.coordinator.handleToolUpdate({
      id: 'call_unrelated_command',
      update: {
        sessionUpdate: 'tool_call_update',
        status: 'in_progress',
        content: [{ type: 'content', content: { type: 'text', text: `Tool is running as a background task with task id: ${WF_SESSION}/task-99\nTask Description: ${DESC}` } }],
      },
      isUpdate: true,
      status: 'in_progress',
      turnId: 1,
    })).toBe(false);
  });

  it('manage_task kill 即时结算 research workflow，补读最终日志与子转录，迟到取消通知幂等', () => {
    const h = createHarness();
    h.openRunning();
    h.claimTranscript();
    h.startTask();
    h.taskLogs.set(TASK_ID, [
      '- [phase] Background Probe',
      `- [agent:research] Track 1: Screenshot: running (${FAST_ID})`,
      '',
    ].join('\n'));
    h.childLogs.set(FAST_ID, childLog({
      inputTokens: 40,
      cacheReadTokens: 5,
      outputTokens: 15,
      result: 'PARTIAL_RESEARCH_RESULT',
    }));
    expect(h.timerCount()).toBeGreaterThan(0);
    expect(h.coordinator.onTaskCancelled(`${WF_SESSION}/task-99`)).toBe(false);

    expect(h.coordinator.onTaskCancelled(TASK_ID)).toBe(true);
    const card = h.latestCard();
    expect(card?.status).toBe('canceled');
    expect(card?.content?.workflow).toMatchObject({
      taskId: TASK_ID,
      status: 'canceled',
      usage: { totalTokens: 60 },
      phases: [{
        agents: [{
          id: FAST_ID,
          label: 'Track 1: Screenshot',
          state: 'cancelled',
          tokens: 60,
          toolCalls: 1,
          resultPreview: 'PARTIAL_RESEARCH_RESULT',
        }],
      }],
    });
    expect(h.timerCount()).toBe(0);
    expect(h.bgSettles).toEqual([{ key: 'workflow:1', onUnderflow: 'ignore', expectContinuation: false }]);
    expect(h.released).toEqual(['workflow:1']);
    expect(h.frames.filter((frame) => frame.kind === 'background.task.settled')).toHaveLength(1);
    expect(h.frames.find((frame) => frame.kind === 'background.task.settled')).toMatchObject({ status: 'canceled' });
    expect(h.coordinator.hasActiveRuns()).toBe(false);

    const frameCount = h.frames.length;
    const usageCount = h.usage.length;
    expect(h.coordinator.onTaskCompletion({
      taskId: TASK_ID,
      text: `Task id "${TASK_ID}" was canceled with result:\nWorkflow "${DESC}" canceled.`,
      output: '',
      canceled: true,
    }, false)).toBe(true);
    expect(h.coordinator.onTaskCancelled(TASK_ID)).toBe(true);
    h.advance(5_000);
    expect(h.frames).toHaveLength(frameCount);
    expect(h.usage).toHaveLength(usageCount);
    expect(h.bgSettles).toHaveLength(1);

    h.coordinator.dispose();
    expect(h.coordinator.onTaskCancelled(TASK_ID)).toBe(false);
  });

  it('final 幂等：重复 task completion / ACP completed 不再发帧、不再结算账本', () => {
    const h = createHarness();
    h.openRunning();
    h.claimTranscript();
    h.startTask();
    h.taskLogs.set(TASK_ID, TASK_LOG_DONE);
    h.advance(101);
    expect(h.coordinator.onTaskCompletion({ taskId: TASK_ID, text: COMPLETION_TEXT, output: COMPLETION_TEXT }, false)).toBe(true);
    const afterFirst = h.toolFrames().length;
    const settles = h.bgSettles.length;
    h.coordinator.handleToolUpdate({
      id: ACP_ID,
      update: { sessionUpdate: 'tool_call_update', status: 'completed' },
      isUpdate: true,
      status: 'completed',
      turnId: 1,
    });
    expect(h.coordinator.onTaskCompletion({ taskId: TASK_ID, text: COMPLETION_TEXT, output: COMPLETION_TEXT }, false)).toBe(true);
    h.advance(5_000);
    expect(h.toolFrames()).toHaveLength(afterFirst);
    expect(h.bgSettles).toHaveLength(settles);
  });

  it('注入 revokeBg 时：onTaskCancelled 与 cancelAll(canceled) 调用 revokeBg 而非 settleBg', () => {
    const runCancelFlow = (mode: 'task-cancelled' | 'cancel-all') => {
      const bgRevokes: string[] = [];
      const bgSettles: Array<{ key: string; expectContinuation?: boolean }> = [];
      const host: AntigravityWorkflowHost = {
        emitFrame: () => undefined,
        holdTool: () => undefined,
        releaseTool: () => undefined,
        registerBg: () => true,
        revokeBg: (key) => {
          bgRevokes.push(key);
          return true;
        },
        settleBg: (opts) => bgSettles.push(opts),
        readTaskLog: () => undefined,
        readChildTranscript: () => undefined,
        addBackgroundUsage: () => undefined,
        isTurnActive: () => false,
        isDisposed: () => false,
        continueTurn: () => undefined,
        now: () => 1_000,
        setTimeout: () => 1,
        clearTimeout: () => undefined,
      };
      const coord = new AntigravityWorkflowCoordinator(host, { pollMs: 100, drainMs: 1_000, maxStallMs: 60_000 });
      coord.handleToolUpdate({
        id: ACP_ID,
        update: { sessionUpdate: 'tool_call', title: 'Run run_workflow', status: 'in_progress' },
        rawInput: ACP_INPUT,
        isUpdate: false,
        status: 'in_progress',
        turnId: 1,
      });
      coord.handleToolUpdate({
        id: TX_ID,
        update: { status: 'in_progress', rawInput: TRANSCRIPT_INPUT },
        rawInput: TRANSCRIPT_INPUT,
        isUpdate: false,
        status: 'in_progress',
        turnId: 1,
      });
      coord.handleToolUpdate({
        id: TX_ID,
        update: {
          status: 'in_progress',
          content: [{ type: 'content', content: { type: 'text', text: `Tool is running as a background task with task id: ${TASK_ID}\nTask Description: ${DESC}` } }],
        },
        isUpdate: true,
        status: 'in_progress',
        turnId: 1,
      });
      if (mode === 'task-cancelled') coord.onTaskCancelled(TASK_ID);
      else coord.cancelAll('canceled', { broadcast: true });
      coord.dispose();
      return { bgRevokes, bgSettles };
    };

    const byKill = runCancelFlow('task-cancelled');
    expect(byKill.bgRevokes).toEqual(['workflow:1']);
    expect(byKill.bgSettles).toEqual([]);

    const byAbort = runCancelFlow('cancel-all');
    expect(byAbort.bgRevokes).toEqual(['workflow:1']);
    expect(byAbort.bgSettles).toEqual([]);
  });

  it('活跃回合内 ACP 不含 taskId 时经 discoverWorkflowBindings 实时绑定并轮询成员；ACP failed 收口前补读最终日志', () => {
    const h = createHarness({ enableDiscovery: true });
    h.setTurnActive(true);
    h.openRunning();
    expect(h.latestCard()?.content?.workflow?.taskId).toBeUndefined();
    expect(h.latestCard()?.content?.workflow?.phases).toEqual([]);

    // 稍后转录落盘 taskId 与任务日志，仍在同一活跃回合内（不依赖回合结束扫描）
    h.discoveredBindings.push({
      stepId: TX_ID,
      resultStepIndex: 4,
      taskId: TASK_ID,
      isWorkflowCall: true,
      rawInput: TRANSCRIPT_INPUT,
      description: DESC,
    });
    h.taskLogs.set(TASK_ID, TASK_LOG_IDS);
    h.childLogs.set(
      FAST_ID,
      childLog({ inputTokens: 120, cacheReadTokens: 10, outputTokens: 20, result: FAST_RESULT }),
    );
    h.advance(101);

    expect(h.latestCard()?.content?.workflow?.taskId).toBe(TASK_ID);
    expect(h.latestCard()?.content?.workflow?.phases[0]?.agents.map((a) => a.id)).toEqual([
      FAST_ID,
      SLOW_ID,
    ]);
    expect(h.latestCard()?.content?.workflow?.usage?.totalTokens).toBe(150);

    // 阶段 2 失败前任务日志落盘最终状态，紧接着 ACP 直接下发 tool_call_update(failed)
    const phase2ErrId = '98d07289-b4fa-4dc4-8a9e-bb4f5158dd16';
    h.taskLogs.set(
      TASK_ID,
      [
        '- [phase] Background Probe',
        `- [agent:self] Fast Agent: done (${FAST_ID}): "FAST_AGENT_DONE"`,
        `- [agent:self] Slow Agent: done (${SLOW_ID}): "SLOW_AGENT_DONE"`,
        '- [phase] Integrate',
        `- [agent:self] Integrate Agent: error (${phase2ErrId}): quota exhausted`,
        '',
      ].join('\n'),
    );
    h.childLogs.set(
      SLOW_ID,
      childLog({ inputTokens: 200, cacheReadTokens: 0, outputTokens: 30, result: SLOW_RESULT }),
    );
    h.coordinator.handleToolUpdate({
      id: ACP_ID,
      update: {
        sessionUpdate: 'tool_call_update',
        status: 'failed',
        content: [{ type: 'content', content: { type: 'text', text: 'workflow execution failed: quota' } }],
      },
      isUpdate: true,
      status: 'failed',
      turnId: 1,
    });

    const finalCard = h.latestCard();
    expect(finalCard?.status).toBe('failed');
    expect(finalCard?.content?.workflow).toMatchObject({
      taskId: TASK_ID,
      status: 'failed',
      error: 'workflow execution failed: quota',
      usage: { totalTokens: 380 },
    });
    expect(finalCard?.content?.workflow?.phases).toHaveLength(2);
    expect(finalCard?.content?.workflow?.phases[0]?.agents.map((a) => a.state)).toEqual([
      'done',
      'done',
    ]);
    expect(finalCard?.content?.workflow?.phases[1]?.agents[0]).toMatchObject({
      id: phase2ErrId,
      state: 'failed',
    });
    expect(h.timerCount()).toBe(0);
  });

  it('并发双 workflow 探测绑定按序认领且不提前生成 tx_step 合成卡；pending 清除探测轮询', () => {
    const h = createHarness({ enableDiscovery: true });
    const t1 = `${WF_SESSION}/task-11`;
    const t2 = `${WF_SESSION}/task-12`;
    h.discoveredBindings.push(
      { stepId: 'tx_step_11', resultStepIndex: 11, taskId: t1, isWorkflowCall: true, rawInput: TRANSCRIPT_INPUT, description: DESC },
      { stepId: 'tx_step_12', resultStepIndex: 12, taskId: t2, isWorkflowCall: true, rawInput: TRANSCRIPT_INPUT, description: DESC },
    );

    // call_1 先到达，只绑定 tx_step_11，不得替 call_2 创建 tx_step_12 卡片
    h.coordinator.handleToolUpdate({
      id: 'call_1',
      update: { sessionUpdate: 'tool_call_update', title: 'Run run_workflow', status: 'in_progress' },
      rawInput: ACP_INPUT,
      isUpdate: true,
      status: 'in_progress',
      turnId: 1,
    });
    expect(h.latestCard('call_1')?.content?.workflow?.taskId).toBe(t1);
    expect(h.workflowFrames().some((f) => f.toolCallId.startsWith('tx_step_'))).toBe(false);

    // call_2 到达后顺位认领 tx_step_12
    h.coordinator.handleToolUpdate({
      id: 'call_2',
      update: { sessionUpdate: 'tool_call_update', title: 'Run run_workflow', status: 'in_progress' },
      rawInput: ACP_INPUT,
      isUpdate: true,
      status: 'in_progress',
      turnId: 1,
    });
    expect(h.latestCard('call_2')?.content?.workflow?.taskId).toBe(t2);
    expect(h.workflowFrames().some((f) => f.toolCallId.startsWith('tx_step_'))).toBe(false);

    // 审批 pending 必须停掉探测轮询，不提前绑定后台
    const hPending = createHarness({ enableDiscovery: true });
    hPending.discoveredBindings.push({
      stepId: TX_ID,
      resultStepIndex: 4,
      taskId: TASK_ID,
      isWorkflowCall: true,
      rawInput: TRANSCRIPT_INPUT,
      description: DESC,
    });
    hPending.openAcp('in_progress');
    hPending.coordinator.handleToolUpdate({
      id: ACP_ID,
      update: { sessionUpdate: 'tool_call_update', status: 'pending' },
      isUpdate: true,
      status: 'pending',
      turnId: 1,
    });
    expect(hPending.timerCount()).toBe(0);
    hPending.advance(1_000);
    expect(hPending.bgRegisters).toHaveLength(0);
    expect(hPending.latestCard()?.status).toBe('pending');
  });

  it('后台失败通知（failed:true）按失败收口并保留清洗后的引擎错误与最终成员快照', () => {
    const h = createHarness();
    h.openRunning();
    h.claimTranscript();
    h.startTask();
    h.taskLogs.set(TASK_ID, TASK_LOG_PARTIAL);
    h.advance(101);

    const failOutput = [
      'Encountered error in tool execution: workflow execution failed (line 243): WorkflowError: 429 quota',
      `Log: file:///tmp/task-4.log`,
    ].join('\n');
    expect(
      h.coordinator.onTaskCompletion(
        {
          taskId: TASK_ID,
          failed: true,
          text: `Task id "${TASK_ID}" failed with result:\n${failOutput}`,
          output: failOutput,
        },
        false,
      ),
    ).toBe(true);

    const card = h.latestCard();
    expect(card?.status).toBe('failed');
    expect(card?.content?.workflow).toMatchObject({
      taskId: TASK_ID,
      status: 'failed',
      error: 'workflow execution failed (line 243): WorkflowError: 429 quota',
    });
    expect(card?.content?.workflow?.phases[0]?.agents.map((a) => a.state)).toEqual([
      'done',
      'failed',
    ]);
  });
});
