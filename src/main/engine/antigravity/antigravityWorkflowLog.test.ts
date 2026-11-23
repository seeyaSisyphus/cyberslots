import { describe, expect, it } from 'vitest';

import {
  antigravityWorkflowPendingAgentId,
  isAntigravityWorkflowPendingAgentId,
  isAntigravityWorkflowTool,
  parseAntigravityWorkflowChildTranscript,
  parseAntigravityWorkflowCompletionLogs,
  parseAntigravityWorkflowTaskLog,
} from './antigravityWorkflowLog';

const SESSION_ID = '21306894-cc15-4b61-b9ec-e81d8d4ba426';
const FAST_ID = '28ac66ae-8915-4b31-92b6-6aff9b963309';
const SLOW_ID = '256a2713-f54e-449b-82ef-1fdeef32c298';
const RESEARCH_ID = '221a01cc-5635-4c9c-9879-427457fc9748';

const SLOW_RESULT = [
  'SLOW_AGENT_DONE',
  'Reliable software represents the cornerstone of modern technological infrastructure, ensuring that computational systems behave predictably, correctly, and dependably even in the presence of unexpected inputs, hardware faults, network latency, and adverse operational conditions. Developing software that consistently meets rigorous standards of reliability demands a comprehensive engineering approach that encompasses thoughtful architectural patterns, disciplined design methodologies, defensive coding techniques, extensive automated testing, and observable operational procedures.',
  '',
  'At its core, reliability is fundamentally concerned with fault tolerance and graceful degradation. No system exists in a completely sterile or perfect operating environment; disks will inevitably fail, memory can be corrupted by cosmic rays, upstream network connections will drop packets, and distributed microservices will experience varying levels of transient timeouts. When designing reliable software, systems architects actively assume that every external dependency will eventually fail at an inconvenient moment. Instead of permitting catastrophic unhandled failures that tear down the entire application stack, resilient systems incorporate circuit breakers, idempotent retries with exponential backoff and randomized jitter, dead-letter queues, and isolated fallback states. Isolating critical subsystems through clean architectural boundaries and bulkhead patterns prevents an error in an auxiliary or non-essential feature from cascading across the entire service topology.',
  '',
  'Furthermore, state management and data integrity are pivotal to establishing long-term trust in any digital platform. High reliability dictates that state transitions are deterministic, verifiable, and protected against concurrency race conditions. Using transactional guarantees, immutable data structures, atomic updates, and append-only event logs prevents subtle state corruption that could otherwise remain undetected for months. Distributed consensus algorithms and strictly typed contracts between decoupled services ensure that data remains consistent across disparate nodes.',
  '',
  'Rigorous software testing practices also underpin reliable code. While unit testing establishes foundational confidence in individual functions and classes, comprehensive integration testing, contract verification, end-to-end user journey simulation, and automated stress testing validate holistic behavior under heavy load. Advanced engineering teams supplement standard test suites with property-based testing and chaos engineering experiments, deliberately injecting simulated network partitions and random host terminations into staging or production clusters to observe resilience directly.',
  '',
  'Finally, true operational reliability requires total observability and rapid recovery capabilities. When failures inevitably manifest, telemetry data including structured logging, distributed tracing, and real-time metrics allows site reliability engineers to quickly isolate root causes without guesswork. Through comprehensive monitoring, robust telemetry, automated blue-green or canary deployments, automated health checks, and actionable alerting thresholds, software systems can achieve high availability, operational stability, and lasting user trust.',
].join('\n');

const SLOW_PREVIEW = `${SLOW_RESULT.split('\n')[0]}\n${SLOW_RESULT.split('\n')[1]!.slice(0, 120)}...`;
const FAST_PROMPT =
  'Return only FAST_AGENT_DONE. Do not read or write files, do not run commands, do not browse, and do not use any tools other than finish.\n\nWhen you are done, call the finish tool with your result.';
const SLOW_PROMPT =
  'Return a string whose first line is SLOW_AGENT_DONE followed by at least 350 English words about reliable software. Do not read or write files, do not run commands, do not browse, and do not use any tools other than finish.\n\nWhen you are done, call the finish tool with your result.';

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

const TASK_LOG_FINAL = [
  '- [phase] Background Probe',
  '- [Fast Agent Result]',
  'FAST_AGENT_DONE',
  '- [Slow Agent Result]',
  SLOW_RESULT,
  `- [agent:self] Fast Agent: done (${FAST_ID}): "FAST_AGENT_DONE"`,
  `- [agent:self] Slow Agent: done (${SLOW_ID}): ${JSON.stringify(SLOW_PREVIEW).slice(0, -1)}`,
  '',
].join('\n');

function jsonl(rows: readonly unknown[]): string {
  return `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
}

const FAST_CHILD_ROWS = [
  {
    step_index: 0,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: '2026-11-19T14:27:18Z',
    content: `<USER_REQUEST>\n${FAST_PROMPT}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-11-19T22:27:18+08:00.\n</ADDITIONAL_METADATA>`,
  },
  {
    step_index: 1,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-11-19T14:27:19Z',
    model: 'gemini-3.8-flash-low',
    input_tokens: 14847,
    cache_read_tokens: 0,
    output_tokens: 18,
    tool_calls: [{ name: 'finish', args: { result: 'FAST_AGENT_DONE' } }],
  },
  {
    step_index: 2,
    source: 'MODEL',
    type: 'GENERIC',
    status: 'DONE',
    created_at: '2026-11-19T14:27:22Z',
    content: 'Created At: 2026-11-19T22:27:22+08:00\nTask is complete.',
  },
];

const SLOW_CHILD_ROWS = [
  {
    step_index: 0,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: '2026-11-19T14:27:18Z',
    content: `<USER_REQUEST>\n${SLOW_PROMPT}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-11-19T22:27:18+08:00.\n</ADDITIONAL_METADATA>`,
  },
  {
    step_index: 1,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-11-19T14:27:18Z',
    model: 'gemini-3.8-flash-low',
    input_tokens: 14868,
    cache_read_tokens: 0,
    output_tokens: 508,
    tool_calls: [{ name: 'finish', args: { result: SLOW_RESULT } }],
  },
  {
    step_index: 2,
    source: 'MODEL',
    type: 'GENERIC',
    status: 'DONE',
    created_at: '2026-11-19T14:27:22Z',
    content: 'Created At: 2026-11-19T22:27:22+08:00\nTask is complete.',
  },
];

describe('antigravityWorkflowLog', () => {
  it('只精确识别 ACP / transcript 的 run_workflow，不模糊匹配相似工具或正文', () => {
    const acpInput: Record<string, unknown> = {
      Description: 'Probe workflow execution',
      Script: 'phase("Probe")\nres = await agent("x", role="Probe Agent")\n',
      WaitMsBeforeAsync: 10000,
    };
    const acpUpdate: Record<string, unknown> = {
      kind: 'other',
      title: 'Run run_workflow',
      status: 'in_progress',
      toolCallId: 'call_10018524510735019050',
      rawInput: acpInput,
    };
    expect(isAntigravityWorkflowTool(acpUpdate)).toBe(true);
    expect(isAntigravityWorkflowTool(acpUpdate, acpInput)).toBe(true);

    const transcriptUpdate: Record<string, unknown> = {
      title: 'Run run_workflow',
      name: 'run_workflow',
      kind: 'other',
      rawInput: { name: 'run_workflow', ...acpInput },
    };
    expect(isAntigravityWorkflowTool(transcriptUpdate, { name: 'run_workflow' })).toBe(true);

    expect(isAntigravityWorkflowTool({ title: 'Run run_command', name: 'run_command' })).toBe(false);
    expect(isAntigravityWorkflowTool({ title: 'Run run_workflow demo' })).toBe(false);
    expect(isAntigravityWorkflowTool({ title: 'Run run_command', rawInput: acpInput })).toBe(false);
    expect(isAntigravityWorkflowTool({ title: 'Run run_workflow', name: 'run_command' })).toBe(false);
    expect(
      isAntigravityWorkflowTool({
        title: 'File run_workflow.md',
        rawInput: { Path: 'run_workflow.md' },
      }),
    ).toBe(false);
    expect(isAntigravityWorkflowTool({ title: 'Run run_workflow_script' })).toBe(false);
    expect(isAntigravityWorkflowTool({ title: 'Run run_workflow' }, { name: 'run_command' })).toBe(false);
    expect(isAntigravityWorkflowTool({ title: 'Run run_workflow' }, { name: 'run_workflow' })).toBe(true);
    expect(isAntigravityWorkflowTool(undefined)).toBe(false);
  });

  it('running 无 id → running 有 id → 部分 done → 全部 done，补挂 UUID 不产生重复成员', () => {
    const first = parseAntigravityWorkflowTaskLog(TASK_LOG_RUNNING);
    expect(first).toHaveLength(1);
    expect(first[0]!.title).toBe('Background Probe');
    expect(first[0]!.agents).toHaveLength(2);
    expect(first[0]!.agents.map((agent) => agent.label)).toEqual(['Fast Agent', 'Slow Agent']);
    expect(first[0]!.agents.map((agent) => agent.state)).toEqual(['running', 'running']);
    expect(first[0]!.agents[0]!.id).toBe(
      antigravityWorkflowPendingAgentId(0, 'Fast Agent', 0),
    );
    expect(first[0]!.agents[1]!.id).toBe(
      antigravityWorkflowPendingAgentId(0, 'Slow Agent', 0),
    );
    expect(first[0]!.agents[0]!.id).not.toBe(first[0]!.agents[1]!.id);
    expect(isAntigravityWorkflowPendingAgentId(first[0]!.agents[0]!.id)).toBe(true);

    const fast = first[0]!.agents[0]!;
    fast.model = 'gemini-3.8-flash-low';
    fast.tokens = 14865;
    fast.toolCalls = 1;

    const second = parseAntigravityWorkflowTaskLog(TASK_LOG_IDS, { previous: first });
    expect(second[0]!.agents).toHaveLength(2);
    expect(second[0]!.agents.map((agent) => agent.id)).toEqual([FAST_ID, SLOW_ID]);
    expect(second[0]!.agents[0]).toMatchObject({
      label: 'Fast Agent',
      state: 'running',
      model: 'gemini-3.8-flash-low',
      tokens: 14865,
      toolCalls: 1,
    });
    expect(second[0]!.agents[1]).toMatchObject({
      label: 'Slow Agent',
      state: 'running',
    });

    const third = parseAntigravityWorkflowTaskLog(TASK_LOG_PARTIAL, { previous: second });
    expect(third[0]!.agents).toHaveLength(2);
    expect(third[0]!.agents[0]).toMatchObject({
      id: FAST_ID,
      state: 'done',
      resultPreview: 'FAST_AGENT_DONE',
    });
    expect(third[0]!.agents[1]).toMatchObject({ id: SLOW_ID, state: 'running' });

    const final = parseAntigravityWorkflowTaskLog(TASK_LOG_FINAL, { previous: third });
    expect(final).toHaveLength(1);
    expect(final[0]!.agents).toHaveLength(2);
    expect(final[0]!.agents.map((agent) => agent.id)).toEqual([FAST_ID, SLOW_ID]);
    expect(final[0]!.agents[0]).toMatchObject({
      state: 'done',
      resultPreview: 'FAST_AGENT_DONE',
    });
    expect(final[0]!.agents[1]).toMatchObject({
      state: 'done',
      resultPreview: SLOW_PREVIEW,
    });
    expect(final[0]!.agents[1]!.resultPreview).not.toBe(SLOW_RESULT);
  });

  it('解析 research / image-generator / 自定义代理与同 phase 混排的 self 成员', () => {
    const researchLabel = 'Track 1: Screenshot, fromSurface, NO_SURFACE, pageVisible,…';
    const researchResult = `agent "${RESEARCH_ID}": the agent ended without calling finish`;
    const text = [
      '- [phase] Mixed Agents',
      `- [agent:research] ${researchLabel}: error (${RESEARCH_ID}): ${researchResult}`,
      `- [agent:image-generator] Render Image: done (${SLOW_ID}): "image.png"`,
      '- [agent:custom_reviewer] Review: running',
      '- [agent:self] Local Summary: queued',
      `- [agent:research] Track 2: pending (${SESSION_ID})`,
      '',
    ].join('\n');

    const agents = parseAntigravityWorkflowTaskLog(text)[0]!.agents;
    expect(agents.map((agent) => agent.label)).toEqual([
      researchLabel,
      'Render Image',
      'Review',
      'Local Summary',
      'Track 2',
    ]);
    expect(agents.map((agent) => agent.state)).toEqual([
      'failed',
      'done',
      'running',
      'queued',
      'queued',
    ]);
    expect(agents[0]).toMatchObject({ id: RESEARCH_ID, resultPreview: researchResult });
    expect(agents[1]).toMatchObject({ id: SLOW_ID, resultPreview: 'image.png' });
    expect(agents[4]).toMatchObject({ id: SESSION_ID });
  });

  it('多 phase、同名 role 按出场次序编号，失败/取消状态与长结果不丢正文', () => {
    const longResult = `line-1\nline-2\n${'x'.repeat(5000)}`;
    const text = [
      '- [phase] Alpha',
      `- [agent:self] Worker: running (${FAST_ID})`,
      `- [agent:self] Worker: done (${SLOW_ID}): "two"`,
      '- [phase] Beta',
      '- [agent:self] Worker: running',
      '- [agent:self] Worker: failed: "bad"',
      `- [agent:self] Long: done (${SESSION_ID}): ${JSON.stringify(longResult)}`,
      '',
    ].join('\n');

    const phases = parseAntigravityWorkflowTaskLog(text);
    expect(phases.map((phase) => phase.title)).toEqual(['Alpha', 'Beta']);
    expect(phases[0]!.agents).toHaveLength(2);
    expect(phases[0]!.agents.map((agent) => agent.id)).toEqual([FAST_ID, SLOW_ID]);
    expect(phases[0]!.agents.map((agent) => agent.label)).toEqual(['Worker', 'Worker']);
    expect(phases[1]!.agents).toHaveLength(3);
    expect(phases[1]!.agents.map((agent) => agent.state)).toEqual(['running', 'failed', 'done']);
    expect(phases[1]!.agents[0]!.id).toBe(
      antigravityWorkflowPendingAgentId(1, 'Worker', 0),
    );
    expect(phases[1]!.agents[1]!.id).toBe(
      antigravityWorkflowPendingAgentId(1, 'Worker', 1),
    );
    expect(phases[1]!.agents[1]!.resultPreview).toBe('bad');
    expect(phases[1]!.agents[2]!.resultPreview).toBe(longResult);
    expect(phases[1]!.agents[2]!.resultPreview).toHaveLength(longResult.length);
  });

  it('failed / canceled / cancelled 与无 UUID 的终态行都按行内状态收口', () => {
    const text = [
      '- [phase] Probe',
      `- [agent:self] A: failed (${FAST_ID}): "boom"`,
      `- [agent:self] B: canceled (${SLOW_ID})`,
      '- [agent:self] C: cancelled: "stopped"',
      '',
    ].join('\n');

    const phases = parseAntigravityWorkflowTaskLog(text);
    expect(phases[0]!.agents.map((agent) => [agent.label, agent.state, agent.resultPreview])).toEqual([
      ['A', 'failed', 'boom'],
      ['B', 'cancelled', undefined],
      ['C', 'cancelled', 'stopped'],
    ]);
    expect(isAntigravityWorkflowPendingAgentId(phases[0]!.agents[2]!.id)).toBe(true);
  });

  it('未知行、结果块正文、非法 UUID 与非全等状态词绝不猜成成员', () => {
    const text = [
      'Created At: 2026-11-19T22:27:16+08:00',
      'Task Description: Background Probe',
      '- [phase] Probe',
      '- [Fast Agent Result]',
      'FAST_AGENT_DONE',
      '- [agent:self] Ghost: working',
      '- [agent:self] Ghost: running (not-a-uuid)',
      '- [agent:self] Ghost: running trailing',
      '- random - [agent:self] Fake: running',
      '- [agent:self] NoColon running',
      '- [agent:] Ghost: running',
      '- [agent:   ] Ghost: running',
      '- [agent: self] Ghost: running',
      '- [agent:self ] Ghost: running',
      '- [agent:self] Real: running',
      '',
    ].join('\n');

    const phases = parseAntigravityWorkflowTaskLog(text);
    expect(phases).toHaveLength(1);
    expect(phases[0]!.title).toBe('Probe');
    expect(phases[0]!.agents.map((agent) => agent.label)).toEqual(['Real']);
    expect(phases[0]!.agents[0]!.state).toBe('running');
  });

  it('长结果按 JSON 字符串全量解码，截断缺少右引号时也保留已到达正文', () => {
    const longResult = `first\nsecond\n${'y'.repeat(6000)}`;
    const quoted = JSON.stringify(longResult);
    const complete = parseAntigravityWorkflowTaskLog(
      `- [phase] Probe\n- [agent:self] Long: done (${FAST_ID}): ${quoted}\n`,
    );
    expect(complete[0]!.agents[0]!.resultPreview).toBe(longResult);

    const truncated = parseAntigravityWorkflowTaskLog(
      `- [phase] Probe\n- [agent:self] Long: done (${FAST_ID}): ${quoted.slice(0, -1)}\n`,
    );
    expect(truncated[0]!.agents[0]!.resultPreview).toBe(longResult);
  });

  it('最终 Logs: 解析 phase 与命名结果块，剥掉系统包装和引擎日志路径', () => {
    const completion = [
      `[Message] sender=${SESSION_ID}/task-4 content=Task id "${SESSION_ID}/task-4" finished with result:`,
      'Workflow "Background Probe: Run Fast and Slow agents concurrently" completed.',
      'Logs:',
      '- [phase] Background Probe',
      '- [Fast Agent Result]',
      'FAST_AGENT_DONE',
      '- [Slow Agent Result]',
      SLOW_RESULT,
      `Log: file:///tmp/${SESSION_ID}/.system_generated/tasks/task-4.log`,
      '</SYSTEM_MESSAGE>',
    ].join('\n');

    const logs = parseAntigravityWorkflowCompletionLogs(completion);
    expect(logs).toBeDefined();
    expect(logs!.description).toBe('Background Probe: Run Fast and Slow agents concurrently');
    expect(logs!.completed).toBe(true);
    expect(logs!.phaseTitles).toEqual(['Background Probe']);
    expect(logs!.sections).toEqual([
      { title: 'Fast Agent Result', phaseTitle: 'Background Probe', text: 'FAST_AGENT_DONE' },
      { title: 'Slow Agent Result', phaseTitle: 'Background Probe', text: SLOW_RESULT },
    ]);
    expect(logs!.sections[1]!.text).not.toContain('Log: file:///');
    expect(logs!.logs).not.toContain('</SYSTEM_MESSAGE>');
    expect(logs!.logs).not.toContain('Log: file:///');
    const taskPhases = parseAntigravityWorkflowTaskLog(logs!.logs);
    expect(taskPhases.map((phase) => phase.title)).toEqual(['Background Probe']);
    expect(taskPhases[0]!.agents).toEqual([]);
    expect(parseAntigravityWorkflowCompletionLogs('Workflow "x" completed.')).toBeUndefined();
  });

  it('completion Logs 遇到 research 汇总行时封闭前一个 Result，不污染结果正文', () => {
    const completion = [
      `Workflow "Mixed Agents" failed.`,
      'Logs:',
      '- [phase] Mixed Agents',
      '- [Track 1 Result]',
      'BEFORE_AGENT_SUMMARY',
      `- [agent:research] Track 1: error (${FAST_ID}): agent "${FAST_ID}": the agent ended without calling finish`,
      'AFTER_AGENT_SUMMARY_MUST_NOT_ENTER_RESULT',
      '</SYSTEM_MESSAGE>',
    ].join('\n');

    const logs = parseAntigravityWorkflowCompletionLogs(completion);
    expect(logs?.sections).toEqual([
      { title: 'Track 1 Result', phaseTitle: 'Mixed Agents', text: 'BEFORE_AGENT_SUMMARY' },
    ]);
    expect(logs?.logs).toContain('- [agent:research] Track 1:');
  });

  it('子转录累计快照：任务书、实际模型、四桶累计、planner/工具调用数与 finish result', () => {
    const fast = parseAntigravityWorkflowChildTranscript(jsonl(FAST_CHILD_ROWS));
    expect(fast).toEqual({
      taskPrompt: FAST_PROMPT,
      model: 'gemini-3.8-flash-low',
      inputTokens: 14847,
      cacheReadTokens: 0,
      outputTokens: 18,
      totalTokens: 14865,
      plannerCalls: 1,
      toolCalls: 1,
      generationMs: 4_000,
      finishResult: 'FAST_AGENT_DONE',
    });

    const slow = parseAntigravityWorkflowChildTranscript(jsonl(SLOW_CHILD_ROWS));
    expect(slow.taskPrompt).toBe(SLOW_PROMPT);
    expect(slow.model).toBe('gemini-3.8-flash-low');
    expect(slow.inputTokens).toBe(14868);
    expect(slow.cacheReadTokens).toBe(0);
    expect(slow.outputTokens).toBe(508);
    expect(slow.totalTokens).toBe(15376);
    expect(slow.plannerCalls).toBe(1);
    expect(slow.toolCalls).toBe(1);
    expect(slow.finishResult).toBe(SLOW_RESULT);
    expect(slow.finishResult!.length).toBe(3331);
    expect(slow.finishResult!.startsWith('SLOW_AGENT_DONE\n')).toBe(true);
    expect(slow.finishResult!.endsWith('lasting user trust.')).toBe(true);
  });

  it('子转录同一 step_index 只计一次，最后实际模型与多 planner 累计正确', () => {
    const rows = [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\nDo it\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'RUNNING',
        model: 'model-a',
        input_tokens: 10,
        cache_read_tokens: 2,
        output_tokens: 3,
        tool_calls: [{ name: 'read_file', args: { Path: '/tmp/a' } }],
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'model-a',
        input_tokens: 10,
        cache_read_tokens: 2,
        output_tokens: 3,
        tool_calls: [{ name: 'read_file', args: { Path: '/tmp/a' } }],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'model-b',
        input_tokens: 5,
        cache_read_tokens: 1,
        output_tokens: 4,
        tool_calls: [
          { name: 'finish', args: { result: 'ok' } },
          { name: 'read_file', args: { Path: '/tmp/b' } },
        ],
      },
    ];
    const snapshot = parseAntigravityWorkflowChildTranscript(jsonl(rows));
    expect(snapshot.taskPrompt).toBe('Do it');
    expect(snapshot.model).toBe('model-b');
    expect(snapshot.inputTokens).toBe(15);
    expect(snapshot.cacheReadTokens).toBe(3);
    expect(snapshot.outputTokens).toBe(7);
    expect(snapshot.totalTokens).toBe(25);
    expect(snapshot.plannerCalls).toBe(2);
    expect(snapshot.toolCalls).toBe(3);
    expect(snapshot.finishResult).toBe('ok');
  });

  it('非 USER_EXPLICIT 的 USER_INPUT 不作任务书；畸形 JSONL 尾部不抛错也不改变累计', () => {
    const rows = [
      {
        step_index: 0,
        source: 'SYSTEM',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\nwrong\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\nright\n</USER_REQUEST>',
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        model: 'm',
        input_tokens: 1,
        cache_read_tokens: 2,
        output_tokens: 3,
        tool_calls: [],
      },
    ];
    const text = `${jsonl(rows)}{"step_index":3,"source":"MODEL","type":"PLANNER_RESPONSE"`;
    const snapshot = parseAntigravityWorkflowChildTranscript(text);
    expect(snapshot.taskPrompt).toBe('right');
    expect(snapshot.inputTokens).toBe(1);
    expect(snapshot.cacheReadTokens).toBe(2);
    expect(snapshot.outputTokens).toBe(3);
    expect(snapshot.totalTokens).toBe(6);
    expect(snapshot.plannerCalls).toBe(1);

    expect(parseAntigravityWorkflowChildTranscript('')).toEqual({
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      plannerCalls: 0,
      toolCalls: 0,
    });
  });
});
