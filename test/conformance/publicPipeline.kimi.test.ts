/**
 * kimi 公开驱动技术验证（P0）。
 *
 * 走真实 `KimiKapAdapter.start()/prompt()/cancel()/dispose()`：REST 走真实
 * `fetch`，事件走真实 `ws` 与 2.5 wire（server_hello → subscribe_v2 ack →
 * transcript.reset / transcript.ops）。对端是本机 Fake KAP（HTTP + WebSocket），
 * 不 spawn 真 CLI；所有合成帧带 `synthetic: true`，**不是** recorded cassette。
 *
 * 下游断言仍由共享 `EngineTestDriver` 完成：真实 `foldMessages` →
 * `ChangeTracker` → `toRemoteMessages`，不重复实现折叠/归因。
 *
 * 场景：普通回合 / 编辑卡纯文本终态仍保留开卡 diff+path（7b50f10b / b52da29f）/
 * 单题 question 答案回带（f3183b76）/ cancel / dispose 在途结算 / dispose 迟到帧。
 *
 * 已知边界：dispose 会关闭 WS，之后到达的 transcript 帧不会经适配器转发；
 * 本文件用「已挂起的真实 REST 刷新在 dispose 之后落地」验证销毁后也不再 emit。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ASK_BACK_OPTION_ID, type EngineEvent, type UnifiedMessage } from '@shared/types';

import {
  FAKE_KAP_PROMPT_ID,
  startKimiPublicPipeline,
  waitUntil,
  withDeadline,
  type KimiPublicPipeline,
} from '../helpers/engineCompatibility/kimiDriver';
import type {
  TranscriptOp,
  TranscriptStep,
  TranscriptStepState,
  TranscriptTurn,
  TranscriptTurnState,
} from '../../src/main/engine/kimi/kapTranscriptTypes';

const state = vi.hoisted(() => ({ dir: '' }));
const logState = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('../../src/main/log/logger', () => ({
  log: logState,
  logDir: () => state.dir,
  writeRendererLogs: vi.fn(),
  writeMobileLogs: vi.fn(),
  setLogRetentionDays: vi.fn(),
  sweepOldShards: vi.fn(),
  initLogger: vi.fn(),
}));

const TURN_ID = 't1';
const STEP_ID = 't1.0';
const FRAME_ID = 't1.0.f1';
const LATE_TURN_ID = 't2';
const LATE_STEP_ID = 't2.0';
const LATE_FRAME_ID = 't2.0.f1';
const REPLY = 'KAP synthetic reply — hello from the fake transcript';

interface WireIds {
  turnId: string;
  stepId: string;
  frameId: string;
}

const MAIN_WIRE: WireIds = { turnId: TURN_ID, stepId: STEP_ID, frameId: FRAME_ID };
const LATE_WIRE: WireIds = { turnId: LATE_TURN_ID, stepId: LATE_STEP_ID, frameId: LATE_FRAME_ID };

const TOOL_CALL_ID = 'tc-edit-1';
const TOOL_FRAME_ID = `${STEP_ID}.edit`;
const EDIT_REL_PATH = 'src/edited.ts';
const EDIT_OLD_TEXT = 'export const value = 1;\n';
const EDIT_NEW_TEXT = 'export const value = 2;\nexport const extra = true;\n';
const EDIT_OUTPUT = 'Applied edit to src/edited.ts';
const QUESTION_INTERACTION_ID = 'int-question-1';
const QUESTION_REQUEST_ID = `${QUESTION_INTERACTION_ID}#0`;
const QUESTION_OPTION_ID = 'opt_alpha';
const APPROVAL_INTERACTION_ID = 'int-approval-1';
const SUBAGENT_ID = 'sa-child-1';
const SUBAGENT_TASK_ID = 'task-child-1';
const SUBAGENT_PARENT_TOOL_CALL_ID = 'tc-agent-1';
const SUBAGENT_WIRE = { turnId: 'st1', stepId: 'st1.0', frameId: 'st1.0.f1' } as const;
const SUBAGENT_PROMPT = '调查 src/main 的启动路径并汇报';
const SUBAGENT_REPLY = '子代理过程：已读取入口文件';
const SUBAGENT_RESULT = '入口在 src/main/index.ts';

const dirs: string[] = [];
const rigs: KimiPublicPipeline[] = [];

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'cs-kimi-public-'));
  mkdirSync(join(state.dir, 'logs'), { recursive: true });
  dirs.push(state.dir);
});

afterEach(async () => {
  for (const rig of rigs.splice(0)) await rig.teardown();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function makeRig(): Promise<KimiPublicPipeline> {
  const cwd = mkdtempSync(join(state.dir, 'cwd-'));
  const rig = await startKimiPublicPipeline({ cwd });
  rigs.push(rig);
  return rig;
}

function turnHeader(
  state: TranscriptTurnState,
  wire: WireIds = MAIN_WIRE,
  promptId: string = FAKE_KAP_PROMPT_ID,
): TranscriptTurn {
  return {
    kind: 'turn',
    turnId: wire.turnId,
    triggerPromptId: promptId,
    ordinal: 1,
    state,
    origin: { kind: 'user' },
    steps: [],
    startedAt: new Date().toISOString(),
    ...(state === 'running' || state === 'queued' ? {} : { endedAt: new Date().toISOString() }),
  };
}

function stepHeader(state: TranscriptStepState, wire: WireIds = MAIN_WIRE): TranscriptStep {
  return {
    kind: 'step',
    stepId: wire.stepId,
    turnId: wire.turnId,
    ordinal: 0,
    state,
    frames: [],
  };
}

function runningOps(
  text = REPLY,
  wire: WireIds = MAIN_WIRE,
  promptId: string = FAKE_KAP_PROMPT_ID,
): TranscriptOp[] {
  return [
    { op: 'turn.upsert', turn: turnHeader('running', wire, promptId) },
    { op: 'step.upsert', turnId: wire.turnId, step: stepHeader('running', wire) },
    {
      op: 'frame.upsert',
      turnId: wire.turnId,
      stepId: wire.stepId,
      frame: { kind: 'text', frameId: wire.frameId, text, role: 'assistant' },
    },
  ];
}

function completedOps(
  wire: WireIds = MAIN_WIRE,
  promptId: string = FAKE_KAP_PROMPT_ID,
): TranscriptOp[] {
  return [
    { op: 'step.upsert', turnId: wire.turnId, step: stepHeader('completed', wire) },
    { op: 'turn.upsert', turn: turnHeader('completed', wire, promptId) },
  ];
}

function cancelledOps(wire: WireIds = MAIN_WIRE): TranscriptOp[] {
  return [
    { op: 'step.upsert', turnId: wire.turnId, step: stepHeader('interrupted', wire) },
    { op: 'turn.upsert', turn: turnHeader('cancelled', wire) },
  ];
}

/** 开卡：KAP 既有样本形状（Edit 的 input + file_io display 双份 path/diff）。 */
function editToolRunningOps(): TranscriptOp[] {
  return [
    {
      op: 'frame.upsert',
      turnId: TURN_ID,
      stepId: STEP_ID,
      frame: {
        kind: 'tool',
        frameId: TOOL_FRAME_ID,
        toolCallId: TOOL_CALL_ID,
        name: 'Edit',
        state: 'running',
        input: { path: EDIT_REL_PATH, old_string: EDIT_OLD_TEXT, new_string: EDIT_NEW_TEXT },
        display: {
          kind: 'file_io',
          operation: 'edit',
          path: EDIT_REL_PATH,
          before: EDIT_OLD_TEXT,
          after: EDIT_NEW_TEXT,
        },
      },
    },
  ];
}

/** 终态只回纯文本 output（无 display/input）：开卡结构化 diff 必须由适配器缓存保留。 */
function editToolDoneOps(): TranscriptOp[] {
  return [
    {
      op: 'frame.upsert',
      turnId: TURN_ID,
      stepId: STEP_ID,
      frame: {
        kind: 'tool',
        frameId: TOOL_FRAME_ID,
        toolCallId: TOOL_CALL_ID,
        name: 'Edit',
        state: 'done',
        output: EDIT_OUTPUT,
      },
    },
    ...completedOps(),
  ];
}

function questionInteractionRequest(): Record<string, unknown> {
  return {
    questions: [
      {
        id: 'q_0',
        question: 'Which option should I take?',
        multi_select: false,
        options: [
          { id: QUESTION_OPTION_ID, label: 'Alpha' },
          { id: 'opt_beta', label: 'Beta' },
        ],
      },
    ],
  };
}

function multiQuestionInteractionRequest(): Record<string, unknown> {
  return {
    questions: [
      {
        id: 'q_0',
        question: 'Which option should I take?',
        multi_select: false,
        options: [
          { id: QUESTION_OPTION_ID, label: 'Alpha' },
          { id: 'opt_beta', label: 'Beta' },
        ],
      },
      {
        id: 'q_1',
        question: 'Which follow-up should I take?',
        multi_select: false,
        options: [
          { id: 'opt_gamma', label: 'Gamma' },
          { id: 'opt_delta', label: 'Delta' },
        ],
      },
    ],
  };
}

function multiSelectQuestionRequest(): Record<string, unknown> {
  return {
    questions: [
      {
        id: 'q_0',
        question: 'Pick any options',
        multi_select: true,
        options: [
          { id: QUESTION_OPTION_ID, label: 'Alpha' },
          { id: 'opt_beta', label: 'Beta' },
        ],
      },
    ],
  };
}

function questionRequests(rig: KimiPublicPipeline): Extract<EngineEvent, { type: 'permission.request' }>[] {
  return rig.driver.events.filter(
    (event): event is Extract<EngineEvent, { type: 'permission.request' }> =>
      event.type === 'permission.request' && event.isQuestion,
  );
}

async function waitForQuestionRequest(
  rig: KimiPublicPipeline,
  count: number,
): Promise<Extract<EngineEvent, { type: 'permission.request' }>> {
  await waitUntil(() => questionRequests(rig).length >= count, `kimi question request #${count}`);
  return questionRequests(rig).at(-1)!;
}

function approvalInteractionRequest(): Record<string, unknown> {
  return {
    tool_name: 'Bash',
    action: 'echo WIRE_APPROVAL_OK',
    tool_input_display: { kind: 'command', command: 'echo WIRE_APPROVAL_OK' },
  };
}

/** 父工具帧：agent_call + agentRefs 是 KAP 子代理任务书/归属的唯一真实来源。 */
function agentCallOps(): TranscriptOp[] {
  return [
    {
      op: 'frame.upsert',
      turnId: TURN_ID,
      stepId: STEP_ID,
      frame: {
        kind: 'tool',
        frameId: `${STEP_ID}.agent`,
        toolCallId: SUBAGENT_PARENT_TOOL_CALL_ID,
        name: 'Agent',
        state: 'running',
        input: {},
        display: { kind: 'agent_call', agent_name: 'explore', prompt: SUBAGENT_PROMPT },
        agentRefs: [{ agentId: SUBAGENT_ID, role: 'child' }],
      },
    },
  ];
}

function subagentTaskOps(state: 'running' | 'completed'): TranscriptOp[] {
  return [
    {
      op: 'task.upsert',
      task: {
        taskId: SUBAGENT_TASK_ID,
        kind: 'subagent',
        state,
        detached: false,
        description: SUBAGENT_PROMPT,
        agentId: SUBAGENT_ID,
        outputTail: '',
        model: 'k3-pro',
        ...(state === 'completed' ? { resultSummary: SUBAGENT_RESULT } : {}),
      },
    },
  ];
}

/** 子代理自己的 transcript（agent_id=SUBAGENT_ID）：正文增量进卡内过程流。 */
function subagentStreamOps(): TranscriptOp[] {
  return [
    {
      op: 'turn.upsert',
      turn: {
        kind: 'turn',
        turnId: SUBAGENT_WIRE.turnId,
        ordinal: 1,
        state: 'running',
        origin: { kind: 'user' },
        steps: [],
        startedAt: new Date().toISOString(),
      },
    },
    {
      op: 'step.upsert',
      turnId: SUBAGENT_WIRE.turnId,
      step: {
        kind: 'step',
        stepId: SUBAGENT_WIRE.stepId,
        turnId: SUBAGENT_WIRE.turnId,
        ordinal: 0,
        state: 'running',
        frames: [],
      },
    },
    {
      op: 'frame.upsert',
      turnId: SUBAGENT_WIRE.turnId,
      stepId: SUBAGENT_WIRE.stepId,
      frame: { kind: 'text', frameId: SUBAGENT_WIRE.frameId, text: SUBAGENT_REPLY, role: 'assistant' },
    },
  ];
}

function isEventOf<T extends EngineEvent['type']>(
  event: EngineEvent,
  type: T,
): event is Extract<EngineEvent, { type: T }> {
  return event.type === type;
}

async function waitForEvent<T extends EngineEvent['type']>(
  rig: KimiPublicPipeline,
  type: T,
  predicate: (event: Extract<EngineEvent, { type: T }>) => boolean = () => true,
): Promise<Extract<EngineEvent, { type: T }>> {
  await waitUntil(
    () => rig.driver.events.some((event) => isEventOf(event, type) && predicate(event)),
    `event ${type}`,
  );
  const found = rig.driver.events.find(
    (event): event is Extract<EngineEvent, { type: T }> => isEventOf(event, type) && predicate(event),
  );
  if (!found) throw new Error(`event ${type} disappeared after wait`);
  return found;
}

/** 一回合的完整公开路径：prompt() → REST prompt_id → 两批 transcript ops。 */
async function runTurn(
  rig: KimiPublicPipeline,
  text: string,
): Promise<{ promptRequest: { body: unknown } }> {
  rig.server.sendReset();
  const promptPromise = rig.driver.prompt(text);
  const promptRequest = await rig.server.waitForPrompt();
  rig.server.sendOps(runningOps());
  rig.server.sendOps(completedOps());
  await promptPromise;
  return { promptRequest };
}

function textBodies(messages: readonly UnifiedMessage[]): string[] {
  return messages
    .filter((message) => message.kind === 'text')
    .map((message) => (message.kind === 'text' ? message.text : ''));
}

function remoteTextBodies(rig: KimiPublicPipeline): string[] {
  return rig.driver.remoteMessages
    .filter((message) => message.kind === 'text')
    .map((message) => (message.kind === 'text' ? message.text : ''));
}

describe('kimi 公开驱动：真实 KAP wire + 真实下游管线', () => {
  it('start 走 2.5 meta / POST /sessions / WS 握手 / 订阅 ack，普通回合折叠到消息与远程投影', async () => {
    const rig = await makeRig();
    const started = await rig.driver.start();
    await rig.server.waitForSubscription();

    expect(started.engineSessionId).toBe(rig.sessionId);
    expect(rig.host.calls.ensure).toBeGreaterThanOrEqual(1);
    expect(rig.host.calls.meta).toBeGreaterThanOrEqual(1);
    expect(rig.host.calls.catalog).toBeGreaterThanOrEqual(1);
    expect(rig.server.connections).toHaveLength(1);
    expect(rig.server.connections[0]?.protocol).toContain(`kimi-code.bearer.${rig.server.token}`);
    expect(rig.server.clientHelloCount).toBe(1);
    expect(rig.server.subscribeRequests).toHaveLength(1);
    expect(rig.server.subscribeRequests[0]?.payload).toMatchObject({
      session_id: rig.sessionId,
      transcript: { '*': 'delta' },
    });
    expect(rig.server.subscribeAckCount).toBe(1);

    const startup = rig.server.requests.map((request) => `${request.method} ${request.path}`);
    expect(startup).toEqual(
      expect.arrayContaining([
        'POST /api/v1/sessions',
        `GET /api/v1/sessions/${rig.sessionId}/status`,
        `GET /api/v1/sessions/${rig.sessionId}/skills`,
        `GET /api/v1/sessions/${rig.sessionId}/goal`,
      ]),
    );
    const createSession = rig.server.requests.find(
      (request) => request.method === 'POST' && request.path === '/api/v1/sessions',
    );
    expect(createSession?.body).toMatchObject({ metadata: { cwd: rig.cwd } });

    const { promptRequest } = await runTurn(rig, 'hello from fake KAP');
    expect(promptRequest.body).toMatchObject({
      content: [{ type: 'text', text: 'hello from fake KAP' }],
    });

    expect(textBodies(rig.driver.messages)).toEqual([REPLY]);
    expect(remoteTextBodies(rig)).toEqual([REPLY]);
    const starts = rig.driver.events.filter((event) => event.type === 'turn.started');
    const ends = rig.driver.events.filter((event) => event.type === 'turn.ended');
    expect(starts).toHaveLength(1);
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ turnId: 1, stopReason: 'end_turn' });

    const report = rig.driver.finalize();
    expect(report.violations).toEqual([]);
    expect(report.openTurns).toEqual([]);

    await rig.driver.settleChanges();
    expect(rig.driver.errors).toEqual([]);
    await expect(rig.driver.changes()).resolves.toEqual([]);

    expect(rig.server.outboundFrames.length).toBeGreaterThan(0);
    expect(rig.server.outboundFrames.every((frame) => frame.synthetic === true)).toBe(true);
  });

  it('cancel 经 :abort 后由 WS cancelled 终态结算 prompt，stopReason 为取消', async () => {
    const rig = await makeRig();
    await rig.driver.start();
    await rig.server.waitForSubscription();
    rig.server.sendReset();

    const promptPromise = rig.driver.prompt('cancel this turn');
    await rig.server.waitForPrompt();
    rig.server.sendOps(runningOps('partial reply before cancel'));

    const cancellation = rig.driver.cancel();
    const abort = await rig.server.waitForRequest(
      (request) =>
        request.method === 'POST' &&
        request.path.endsWith(':abort') &&
        request.path.includes('/prompts/'),
      'prompt-level :abort',
    );
    await cancellation;
    expect(abort.path).toBe(`/api/v1/sessions/${rig.sessionId}/prompts/${FAKE_KAP_PROMPT_ID}:abort`);

    rig.server.sendOps(cancelledOps());
    await promptPromise;

    const ends = rig.driver.events.filter((event) => event.type === 'turn.ended');
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ turnId: 1, stopReason: 'cancelled' });
    expect(rig.driver.events.filter((event) => event.type === 'error')).toEqual([]);
    expect(textBodies(rig.driver.messages)).toEqual(['partial reply before cancel']);

    const report = rig.driver.finalize();
    expect(report.violations).toEqual([]);
    expect(report.openTurns).toEqual([]);
    await rig.driver.settleChanges();
    expect(rig.driver.errors).toEqual([]);
  });

  // 7b50f10b / b52da29f 变异场景：终态只回文本时不得擦掉开卡 diff/path。
  it('编辑终态必须同时保留 diff 与顶层 locations，ChangeTracker 与远程工具卡同源', async () => {
    const rig = await makeRig();
    mkdirSync(join(rig.cwd, 'src'), { recursive: true });
    const absPath = join(rig.cwd, EDIT_REL_PATH);
    writeFileSync(absPath, EDIT_OLD_TEXT, 'utf8');

    await rig.driver.start();
    await rig.server.waitForSubscription();
    rig.server.sendReset();

    const promptPromise = rig.driver.prompt('edit src/edited.ts');
    await rig.server.waitForPrompt();
    // turn.started → ChangeTracker.onTurnStart 的基线快照先落盘，再改文件；
    // 否则改动会被拍进基线，回合末树间 diff 看不到。
    await rig.driver.settleChanges();
    writeFileSync(absPath, EDIT_NEW_TEXT, 'utf8');

    rig.server.sendOps(runningOps('editing the file'));
    rig.server.sendOps(editToolRunningOps());
    rig.server.sendOps(editToolDoneOps());
    await promptPromise;
    await rig.driver.settleChanges();

    const localTool = rig.driver.messages.find(
      (message) => message.kind === 'tool_call' && message.toolCallId === TOOL_CALL_ID,
    );
    expect(localTool?.kind).toBe('tool_call');
    if (localTool?.kind !== 'tool_call') throw new Error('edit tool card missing');
    expect(localTool.title).toContain('edit');
    expect(localTool.locations ?? []).toContain(EDIT_REL_PATH);
    expect(localTool.content?.diff).toEqual({
      path: EDIT_REL_PATH,
      oldText: EDIT_OLD_TEXT,
      newText: EDIT_NEW_TEXT,
    });
    expect(localTool.content?.text).toBe(EDIT_OUTPUT);

    // 直接盯适配器终态事件：缓存合并必须发生在 adapter 出口，不能只靠 fold 的
    // `{...prev,...next}` 兜住（否则生产端丢 diff 也能被折叠层掩盖）。
    const toolEvents = rig.driver.events.filter(
      (event): event is Extract<EngineEvent, { type: 'tool.upsert' }> =>
        event.type === 'tool.upsert' && event.toolCallId === TOOL_CALL_ID,
    );
    const terminalToolEvent = toolEvents.find((event) => event.status === 'completed');
    expect(terminalToolEvent?.content?.diff).toEqual({
      path: EDIT_REL_PATH,
      oldText: EDIT_OLD_TEXT,
      newText: EDIT_NEW_TEXT,
    });
    expect(terminalToolEvent?.content?.text).toBe(EDIT_OUTPUT);
    expect(terminalToolEvent?.locations).toContain(EDIT_REL_PATH);

    const remoteTool = rig.driver.remoteMessages.find(
      (message) => message.kind === 'tool_call' && message.toolName === 'Edit',
    );
    expect(remoteTool).toMatchObject({
      kind: 'tool_call',
      diff: { path: EDIT_REL_PATH, oldText: EDIT_OLD_TEXT, newText: EDIT_NEW_TEXT },
    });
    if (remoteTool?.kind !== 'tool_call') throw new Error('remote edit card missing');
    expect(remoteTool.diff?.path).toBe(EDIT_REL_PATH);

    const changes = await rig.driver.changes();
    const edited = changes.find((change) =>
      change.path.replace(/\\/g, '/').endsWith(EDIT_REL_PATH),
    );
    expect(edited).toMatchObject({ name: 'edited.ts', status: 'modified', confidence: 'confirmed' });

    const report = rig.driver.finalize();
    expect(report.violations).toEqual([]);
    expect(report.openTurns).toEqual([]);
    expect(rig.driver.errors).toEqual([]);
  });

  // f3183b76：answers 键必须是 question.id=q_0；成功收卡回带 optionId，不得抹成 __cancelled__。
  it('单题 question：扁平 interaction → REST answers[q_0] → permission.resolved 与双端卡片保留作答', async () => {
    const rig = await makeRig();
    await rig.driver.start();
    await rig.server.waitForSubscription();
    rig.server.sendReset();

    const promptPromise = rig.driver.prompt('ask me one question');
    await rig.server.waitForPrompt();
    rig.server.sendOps(runningOps('preparing the question'));
    rig.server.sendInteraction({
      interactionId: QUESTION_INTERACTION_ID,
      kind: 'question',
      request: questionInteractionRequest(),
    });

    const asked = await waitForEvent(
      rig,
      'permission.request',
      (event) => event.requestId === QUESTION_REQUEST_ID,
    );
    expect(asked).toMatchObject({
      type: 'permission.request',
      requestId: QUESTION_REQUEST_ID,
      isQuestion: true,
      title: 'Which option should I take?',
    });
    expect(asked.options.map((option) => option.optionId)).toEqual(
      expect.arrayContaining([QUESTION_OPTION_ID, 'opt_beta', 'skip']),
    );
    expect(
      rig.server.outboundFrames.find((frame) => frame.type === 'interaction')?.synthetic,
    ).toBe(true);

    rig.driver.answerPermission(QUESTION_REQUEST_ID, QUESTION_OPTION_ID);

    const answerPost = await rig.server.waitForRequest(
      (request) =>
        request.method === 'POST' &&
        request.path === `/api/v1/sessions/${rig.sessionId}/interactions/${QUESTION_INTERACTION_ID}`,
      'POST /sessions/:id/interactions/:interactionId',
    );
    expect(answerPost.body).toEqual({
      kind: 'question',
      method: 'click',
      answers: { q_0: { kind: 'single', option_id: QUESTION_OPTION_ID } },
    });

    const resolved = await waitForEvent(
      rig,
      'permission.resolved',
      (event) => event.requestId === QUESTION_REQUEST_ID && event.optionId === QUESTION_OPTION_ID,
    );
    expect(resolved).toMatchObject({
      type: 'permission.resolved',
      requestId: QUESTION_REQUEST_ID,
      optionId: QUESTION_OPTION_ID,
    });

    rig.server.sendOps(completedOps());
    await promptPromise;
    await rig.driver.settleChanges();

    const card = rig.driver.messages.find(
      (message) => message.kind === 'ask_user' && message.requestId === QUESTION_REQUEST_ID,
    );
    expect(card).toMatchObject({ kind: 'ask_user', answeredOptionId: QUESTION_OPTION_ID });
    expect(card?.kind === 'ask_user' ? card.answeredOptionId : undefined).not.toBe('__cancelled__');

    const remoteCard = rig.driver.remoteMessages.find(
      (message) => message.kind === 'ask_user' && message.requestId === QUESTION_REQUEST_ID,
    );
    expect(remoteCard).toMatchObject({ kind: 'ask_user', answeredOptionId: QUESTION_OPTION_ID });
    expect(remoteCard?.kind === 'ask_user' ? remoteCard.answeredOptionId : undefined).not.toBe('__cancelled__');

    const ends = rig.driver.events.filter((event) => event.type === 'turn.ended');
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ turnId: 1, stopReason: 'end_turn' });

    const report = rig.driver.finalize();
    expect(report.violations).toEqual([]);
    expect(report.openTurns).toEqual([]);
    expect(rig.driver.errors).toEqual([]);
  });

  // 拒绝路径：REST decision 必须是 rejected（含 feedback），本地 resolved/卡片不得抹成取消。
  it('approval reject：REST rejected + feedback，resolved 与双端卡片保持 reject', async () => {
    const rig = await makeRig();
    await rig.driver.start();
    await rig.server.waitForSubscription();
    rig.server.sendReset();

    const promptPromise = rig.driver.prompt('reject the command');
    await rig.server.waitForPrompt();
    rig.server.sendOps(runningOps('preparing a command'));
    rig.server.sendInteraction({
      interactionId: APPROVAL_INTERACTION_ID,
      kind: 'approval',
      request: approvalInteractionRequest(),
    });

    const asked = await waitForEvent(
      rig,
      'permission.request',
      (event) => event.requestId === APPROVAL_INTERACTION_ID,
    );
    expect(asked.isQuestion).toBe(false);

    rig.driver.answerPermission(APPROVAL_INTERACTION_ID, 'reject', 'do not run this');

    const answerPost = await rig.server.waitForRequest(
      (request) =>
        request.method === 'POST' &&
        request.path === `/api/v1/sessions/${rig.sessionId}/interactions/${APPROVAL_INTERACTION_ID}`,
      'POST rejected approval',
    );
    expect(answerPost.body).toEqual({
      kind: 'approval',
      decision: 'rejected',
      feedback: 'do not run this',
    });

    const resolved = await waitForEvent(
      rig,
      'permission.resolved',
      (event) => event.requestId === APPROVAL_INTERACTION_ID && event.optionId === 'reject',
    );
    expect(resolved).toMatchObject({
      type: 'permission.resolved',
      requestId: APPROVAL_INTERACTION_ID,
      optionId: 'reject',
      note: 'do not run this',
    });

    rig.server.sendOps(completedOps());
    await promptPromise;
    await rig.driver.settleChanges();

    const card = rig.driver.messages.find(
      (message) => message.kind === 'permission' && message.requestId === APPROVAL_INTERACTION_ID,
    );
    expect(card).toMatchObject({ kind: 'permission', answeredOptionId: 'reject' });
    expect(card?.kind === 'permission' ? card.answeredOptionId : undefined).not.toBe('__cancelled__');
    const remoteCard = rig.driver.remoteMessages.find(
      (message) => message.kind === 'permission' && message.requestId === APPROVAL_INTERACTION_ID,
    );
    expect(remoteCard).toMatchObject({ kind: 'permission', answeredOptionId: 'reject' });

    expect(rig.driver.finalize().violations).toEqual([]);
    expect(rig.driver.finalize().openTurns).toEqual([]);
    expect(rig.driver.errors).toEqual([]);
  });

  // 跳过路径：引擎按 answered/skipped 结算，本地 resolved 回带 skip，卡片不得显示取消。
  it('question skip：REST answers skipped、resolved 回带 skip、卡片非已取消', async () => {
    const rig = await makeRig();
    await rig.driver.start();
    await rig.server.waitForSubscription();
    rig.server.sendReset();

    const promptPromise = rig.driver.prompt('ask a question I will skip');
    await rig.server.waitForPrompt();
    rig.server.sendOps(runningOps('preparing the question'));
    rig.server.sendInteraction({
      interactionId: QUESTION_INTERACTION_ID,
      kind: 'question',
      request: questionInteractionRequest(),
    });

    await waitForEvent(rig, 'permission.request', (event) => event.requestId === QUESTION_REQUEST_ID);
    rig.driver.answerPermission(QUESTION_REQUEST_ID, 'skip');

    const answerPost = await rig.server.waitForRequest(
      (request) =>
        request.method === 'POST' &&
        request.path === `/api/v1/sessions/${rig.sessionId}/interactions/${QUESTION_INTERACTION_ID}`,
      'POST skipped question',
    );
    expect(answerPost.body).toEqual({
      kind: 'question',
      method: 'click',
      answers: { q_0: { kind: 'skipped' } },
    });

    const resolved = await waitForEvent(
      rig,
      'permission.resolved',
      (event) => event.requestId === QUESTION_REQUEST_ID && event.optionId === 'skip',
    );
    expect(resolved).toMatchObject({ requestId: QUESTION_REQUEST_ID, optionId: 'skip' });

    rig.server.sendOps(completedOps());
    await promptPromise;
    await rig.driver.settleChanges();

    const card = rig.driver.messages.find(
      (message) => message.kind === 'ask_user' && message.requestId === QUESTION_REQUEST_ID,
    );
    expect(card).toMatchObject({ kind: 'ask_user', answeredOptionId: 'skip' });
    expect(card?.kind === 'ask_user' ? card.answeredOptionId : undefined).not.toBe('__cancelled__');

    expect(rig.driver.finalize().violations).toEqual([]);
    expect(rig.driver.finalize().openTurns).toEqual([]);
    expect(rig.driver.finalize().unsettledPermissions).toEqual([]);
  });

  // 自由文本：答案走 other（不能丢成 skipped），卡片保留 note 哨兵。
  it('question note：REST other 文本、resolved 回带 note、卡片 answeredNote 保留', async () => {
    const rig = await makeRig();
    await rig.driver.start();
    await rig.server.waitForSubscription();
    rig.server.sendReset();

    const promptPromise = rig.driver.prompt('ask a question I will answer in free text');
    await rig.server.waitForPrompt();
    rig.server.sendOps(runningOps('preparing the question'));
    rig.server.sendInteraction({
      interactionId: QUESTION_INTERACTION_ID,
      kind: 'question',
      request: questionInteractionRequest(),
    });

    await waitForEvent(rig, 'permission.request', (event) => event.requestId === QUESTION_REQUEST_ID);
    rig.driver.answerPermission(QUESTION_REQUEST_ID, undefined, 'custom free text');

    const answerPost = await rig.server.waitForRequest(
      (request) =>
        request.method === 'POST' &&
        request.path === `/api/v1/sessions/${rig.sessionId}/interactions/${QUESTION_INTERACTION_ID}`,
      'POST free-text question',
    );
    expect(answerPost.body).toEqual({
      kind: 'question',
      method: 'click',
      answers: { q_0: { kind: 'other', text: 'custom free text' } },
    });

    const resolved = await waitForEvent(
      rig,
      'permission.resolved',
      (event) => event.requestId === QUESTION_REQUEST_ID && event.note === 'custom free text',
    );
    expect(resolved).toMatchObject({ requestId: QUESTION_REQUEST_ID, note: 'custom free text' });
    expect(resolved.optionId).toBeUndefined();

    rig.server.sendOps(completedOps());
    await promptPromise;
    await rig.driver.settleChanges();

    const card = rig.driver.messages.find(
      (message) => message.kind === 'ask_user' && message.requestId === QUESTION_REQUEST_ID,
    );
    expect(card).toMatchObject({
      kind: 'ask_user',
      answeredOptionId: '__note__',
      answeredNote: 'custom free text',
    });
    expect(card?.kind === 'ask_user' ? card.answeredOptionId : undefined).not.toBe('__cancelled__');

    expect(rig.driver.finalize().violations).toEqual([]);
  });

  // 多选：数组选项原样进 multi answer，resolved/折叠保留 answeredOptionIds。
  it('question multi-select：数组作答 → REST multi、卡片 answeredOptionIds', async () => {
    const rig = await makeRig();
    await rig.driver.start();
    await rig.server.waitForSubscription();
    rig.server.sendReset();

    const promptPromise = rig.driver.prompt('ask a multi-select question');
    await rig.server.waitForPrompt();
    rig.server.sendOps(runningOps('preparing the question'));
    rig.server.sendInteraction({
      interactionId: QUESTION_INTERACTION_ID,
      kind: 'question',
      request: multiSelectQuestionRequest(),
    });

    const asked = await waitForEvent(
      rig,
      'permission.request',
      (event) => event.requestId === QUESTION_REQUEST_ID,
    );
    expect(asked.multiSelect).toBe(true);

    rig.driver.answerPermission(QUESTION_REQUEST_ID, [QUESTION_OPTION_ID, 'opt_beta']);

    const answerPost = await rig.server.waitForRequest(
      (request) =>
        request.method === 'POST' &&
        request.path === `/api/v1/sessions/${rig.sessionId}/interactions/${QUESTION_INTERACTION_ID}`,
      'POST multi-select question',
    );
    expect(answerPost.body).toEqual({
      kind: 'question',
      method: 'click',
      answers: { q_0: { kind: 'multi', option_ids: [QUESTION_OPTION_ID, 'opt_beta'] } },
    });

    await waitForEvent(
      rig,
      'permission.resolved',
      (event) =>
        event.requestId === QUESTION_REQUEST_ID &&
        Array.isArray(event.optionId) &&
        event.optionId.length === 2,
    );

    rig.server.sendOps(completedOps());
    await promptPromise;
    await rig.driver.settleChanges();

    const card = rig.driver.messages.find(
      (message) => message.kind === 'ask_user' && message.requestId === QUESTION_REQUEST_ID,
    );
    expect(card).toMatchObject({
      kind: 'ask_user',
      answeredOptionIds: [QUESTION_OPTION_ID, 'opt_beta'],
      answeredOptionId: QUESTION_OPTION_ID,
    });
    expect(card?.kind === 'ask_user' ? card.answeredOptionId : undefined).not.toBe('__cancelled__');

    expect(rig.driver.finalize().violations).toEqual([]);
  });

  // 多问 + __back__：回切是本地导航（不发 POST），重出前一题后改答，最终一次整单提交。
  it('question __back__：回到上一题并改答，最终一次整单 answers', async () => {
    const rig = await makeRig();
    await rig.driver.start();
    await rig.server.waitForSubscription();
    rig.server.sendReset();

    const promptPromise = rig.driver.prompt('ask two questions and go back');
    await rig.server.waitForPrompt();
    rig.server.sendOps(runningOps('preparing the questions'));
    rig.server.sendInteraction({
      interactionId: QUESTION_INTERACTION_ID,
      kind: 'question',
      request: multiQuestionInteractionRequest(),
    });

    const first = await waitForQuestionRequest(rig, 1);
    expect(first.requestId).toBe(QUESTION_REQUEST_ID);
    expect(first.canBack).toBe(false);
    rig.driver.answerPermission(first.requestId, QUESTION_OPTION_ID);

    const second = await waitForQuestionRequest(rig, 2);
    expect(second.requestId).toBe(`${QUESTION_INTERACTION_ID}#1`);
    expect(second.canBack).toBe(true);
    expect(second.title).toContain('(2/2)');

    rig.driver.answerPermission(second.requestId, ASK_BACK_OPTION_ID);
    const back = await waitForQuestionRequest(rig, 3);
    expect(back.requestId).toBe(first.requestId);
    expect(back.title).not.toContain('(2/2)');
    // 回切是纯本地导航：引擎侧还没有任何 interaction POST。
    expect(
      rig.server.requests.filter(
        (request) => request.method === 'POST' && request.path.includes('/interactions/'),
      ),
    ).toHaveLength(0);

    rig.driver.answerPermission(back.requestId, 'opt_beta');
    const secondAgain = await waitForQuestionRequest(rig, 4);
    expect(secondAgain.requestId).toBe(second.requestId);
    rig.driver.answerPermission(secondAgain.requestId, 'opt_delta');

    const answerPost = await rig.server.waitForRequest(
      (request) =>
        request.method === 'POST' &&
        request.path === `/api/v1/sessions/${rig.sessionId}/interactions/${QUESTION_INTERACTION_ID}`,
      'POST two-question flow',
    );
    expect(answerPost.body).toEqual({
      kind: 'question',
      method: 'click',
      answers: {
        q_0: { kind: 'single', option_id: 'opt_beta' },
        q_1: { kind: 'single', option_id: 'opt_delta' },
      },
    });

    rig.server.sendOps(completedOps());
    await promptPromise;
    await rig.driver.settleChanges();

    const firstCard = rig.driver.messages.find(
      (message) => message.kind === 'ask_user' && message.requestId === first.requestId,
    );
    expect(firstCard).toMatchObject({ kind: 'ask_user', answeredOptionId: 'opt_beta' });
    const secondCard = rig.driver.messages.find(
      (message) => message.kind === 'ask_user' && message.requestId === second.requestId,
    );
    expect(secondCard).toMatchObject({ kind: 'ask_user', answeredOptionId: 'opt_delta' });
    expect(
      rig.driver.messages.some(
        (message) => message.kind === 'ask_user' && message.answeredOptionId === '__cancelled__',
      ),
    ).toBe(false);

    expect(rig.driver.finalize().violations).toEqual([]);
    expect(rig.driver.finalize().openTurns).toEqual([]);
    expect(rig.driver.finalize().unsettledPermissions).toEqual([]);
  });

  // 审批路径：interaction(approval) → permission.request → 公开作答 → REST decision 与 resolved 同源。
  it('approval interaction：公开作答回带 approve，REST decision 与 resolved 一致', async () => {
    const rig = await makeRig();
    await rig.driver.start();
    await rig.server.waitForSubscription();
    rig.server.sendReset();

    const promptPromise = rig.driver.prompt('run a command after approval');
    await rig.server.waitForPrompt();
    rig.server.sendOps(runningOps('preparing a command'));
    rig.server.sendInteraction({
      interactionId: APPROVAL_INTERACTION_ID,
      kind: 'approval',
      request: approvalInteractionRequest(),
    });

    const asked = await waitForEvent(
      rig,
      'permission.request',
      (event) => event.requestId === APPROVAL_INTERACTION_ID,
    );
    expect(asked).toMatchObject({
      type: 'permission.request',
      requestId: APPROVAL_INTERACTION_ID,
      isQuestion: false,
    });
    expect(asked.title).toContain('Bash');
    expect(asked.options.map((option) => option.optionId)).toEqual([
      'approve',
      'approve_session',
      'reject',
    ]);

    rig.driver.answerPermission(APPROVAL_INTERACTION_ID, 'approve');

    const answerPost = await rig.server.waitForRequest(
      (request) =>
        request.method === 'POST' &&
        request.path === `/api/v1/sessions/${rig.sessionId}/interactions/${APPROVAL_INTERACTION_ID}`,
      'POST approval interaction',
    );
    expect(answerPost.body).toEqual({ kind: 'approval', decision: 'approved' });

    const resolved = await waitForEvent(
      rig,
      'permission.resolved',
      (event) => event.requestId === APPROVAL_INTERACTION_ID && event.optionId === 'approve',
    );
    expect(resolved).toMatchObject({ type: 'permission.resolved', optionId: 'approve' });

    rig.server.sendOps(completedOps());
    await promptPromise;
    await rig.driver.settleChanges();

    const report = rig.driver.finalize();
    expect(report.violations).toEqual([]);
    expect(report.openTurns).toEqual([]);
    expect(rig.driver.errors).toEqual([]);
  });

  // 1193479e 类：子代理任务书/模型/过程流必须在折叠与手机投影里同时存活。
  it('subagent：agentRefs + task 生命周期 → 任务书/模型/过程流/结果双端保留', async () => {
    const rig = await makeRig();
    await rig.driver.start();
    await rig.server.waitForSubscription();
    rig.server.sendReset();

    const promptPromise = rig.driver.prompt('delegate to a subagent');
    await rig.server.waitForPrompt();
    rig.server.sendOps(runningOps('spawning a subagent'));
    rig.server.sendOps(agentCallOps());
    rig.server.sendOps(subagentTaskOps('running'));

    // `subagent.spawned` 是 ingress 内部事件，适配器消费后只发工具卡；
    // 等「开卡 + 模型」这一帧落定再推子代理自身流。
    await waitUntil(
      () =>
        rig.driver.events.some(
          (event) =>
            event.type === 'tool.upsert' &&
            event.toolCallId === SUBAGENT_PARENT_TOOL_CALL_ID &&
            event.content?.subagent?.model === 'k3-pro',
        ),
      'subagent card with model',
    );

    rig.server.sendOps(subagentStreamOps(), { agentId: SUBAGENT_ID });
    await waitUntil(
      () =>
        rig.driver.events.some(
          (event) =>
            event.type === 'tool.upsert' &&
            event.toolCallId === SUBAGENT_PARENT_TOOL_CALL_ID &&
            String(JSON.stringify(event.content?.progress?.transcript)).includes(SUBAGENT_REPLY),
        ),
      'subagent transcript entry',
    );
    rig.server.sendOps(subagentTaskOps('completed'));
    rig.server.sendOps(completedOps());
    await promptPromise;
    await rig.driver.settleChanges();

    const card = rig.driver.messages.find(
      (message) =>
        message.kind === 'tool_call' && message.toolCallId === SUBAGENT_PARENT_TOOL_CALL_ID,
    );
    expect(card).toBeDefined();
    expect(card?.kind === 'tool_call' ? card.status : undefined).toBe('completed');
    expect(card?.kind === 'tool_call' ? card.content?.taskPrompt : undefined).toBe(SUBAGENT_PROMPT);
    expect(card?.kind === 'tool_call' ? card.content?.subagent?.model : undefined).toBe('k3-pro');
    expect(JSON.stringify(card?.kind === 'tool_call' ? card.content?.progress?.transcript : undefined)).toContain(
      SUBAGENT_REPLY,
    );
    expect(card?.kind === 'tool_call' ? card.content?.text : undefined).toBe(SUBAGENT_RESULT);

    const remoteCard = rig.driver.remoteMessages.find(
      (message) =>
        message.kind === 'tool_call' && message.title.includes('explore'),
    );
    expect(remoteCard).toBeDefined();
    if (remoteCard?.kind !== 'tool_call') throw new Error('remote subagent card missing');
    expect(remoteCard.task?.taskPrompt).toBe(SUBAGENT_PROMPT);
    expect(remoteCard.task?.subagent?.model).toBe('k3-pro');
    expect(JSON.stringify(remoteCard.task?.progress?.transcript)).toContain(SUBAGENT_REPLY);

    const report = rig.driver.finalize();
    expect(report.violations).toEqual([]);
    expect(report.openTurns).toEqual([]);
    expect(rig.driver.errors).toEqual([]);
  });

  // 失败工具：错误终态必须保留开卡结构，且失败编辑不得把盘上改动记成成功归因。
  it('失败的 edit：error 终态保留 diff/locations，ChangeTracker 不记成功变更', async () => {
    const rig = await makeRig();
    mkdirSync(join(rig.cwd, 'src'), { recursive: true });
    const absPath = join(rig.cwd, EDIT_REL_PATH);
    writeFileSync(absPath, EDIT_OLD_TEXT, 'utf8');

    await rig.driver.start();
    await rig.server.waitForSubscription();
    rig.server.sendReset();

    const promptPromise = rig.driver.prompt('edit a file that cannot be written');
    await rig.server.waitForPrompt();
    await rig.driver.settleChanges();

    rig.server.sendOps(runningOps('attempting the edit'));
    rig.server.sendOps(editToolRunningOps());
    await waitUntil(
      () =>
        rig.driver.events.some(
          (event) =>
            event.type === 'tool.upsert' &&
            event.toolCallId === TOOL_CALL_ID &&
            event.content?.diff?.path === EDIT_REL_PATH,
        ),
      'kimi edit card with diff',
    );
    // 工具可能成功写入后才失败：盘上已变，终态仍是 error。
    writeFileSync(absPath, EDIT_NEW_TEXT, 'utf8');
    rig.server.sendOps([
      {
        op: 'frame.upsert',
        turnId: TURN_ID,
        stepId: STEP_ID,
        frame: {
          kind: 'tool',
          frameId: TOOL_FRAME_ID,
          toolCallId: TOOL_CALL_ID,
          name: 'Edit',
          state: 'error',
          error: 'EACCES: permission denied',
          output: 'EACCES: permission denied',
        },
      },
    ]);
    rig.server.sendOps(completedOps());
    await promptPromise;
    await rig.driver.settleChanges();

    const toolEvents = rig.driver.events.filter(
      (event): event is Extract<EngineEvent, { type: 'tool.upsert' }> =>
        event.type === 'tool.upsert' && event.toolCallId === TOOL_CALL_ID,
    );
    const terminal = toolEvents.at(-1)!;
    expect(terminal.status).toBe('failed');
    expect(terminal.content?.text).toBe('EACCES: permission denied');
    expect(terminal.content?.diff).toEqual({
      path: EDIT_REL_PATH,
      oldText: EDIT_OLD_TEXT,
      newText: EDIT_NEW_TEXT,
    });
    expect(terminal.locations).toContain(EDIT_REL_PATH);

    // 失败工具：盘上改动不得以 confirmed 成功归因进变更清单。
    expect(await rig.driver.changes()).toEqual([]);

    expect(rig.driver.finalize().violations).toEqual([]);
    expect(rig.driver.finalize().openTurns).toEqual([]);
    expect(rig.driver.errors).toEqual([]);
  });

  // 真实重试形态：step.retry 先 scheduled，同一 step 转 running 出 started，completed 结 recovered。
  it('重试链 scheduled → started → recovered：全部先于 turn.ended，正文不重复', async () => {
    const rig = await makeRig();
    await rig.driver.start();
    await rig.server.waitForSubscription();
    rig.server.sendReset();

    const promptPromise = rig.driver.prompt('retry then recover');
    await rig.server.waitForPrompt();
    rig.server.sendOps([{ op: 'turn.upsert', turn: turnHeader('running') }]);

    rig.server.sendOps([
      {
        op: 'step.upsert',
        turnId: TURN_ID,
        step: {
          ...stepHeader('running'),
          retry: {
            failedAttempt: 1,
            nextAttempt: 2,
            maxAttempts: 3,
            delayMs: 120,
            errorName: 'rate_limit',
            errorMessage: 'rate limited',
            statusCode: 429,
          },
        },
      },
    ]);
    await waitUntil(
      () =>
        rig.driver.events.some((event) => event.type === 'turn.retry.scheduled') &&
        rig.driver.events.some((event) => event.type === 'turn.retry.started'),
      'kimi retry scheduled + started',
    );

    rig.server.sendOps([
      {
        op: 'frame.upsert',
        turnId: TURN_ID,
        stepId: STEP_ID,
        frame: { kind: 'text', frameId: FRAME_ID, text: 'reply after retry', role: 'assistant' },
      },
      { op: 'step.upsert', turnId: TURN_ID, step: stepHeader('completed') },
      { op: 'turn.upsert', turn: turnHeader('completed') },
    ]);
    await promptPromise;
    await rig.driver.settleChanges();

    const retryTypes = rig.driver.events
      .filter((event) => event.type.startsWith('turn.retry.'))
      .map((event) => event.type);
    expect(retryTypes).toEqual([
      'turn.retry.scheduled',
      'turn.retry.started',
      'turn.retry.recovered',
    ]);

    const events = rig.driver.events;
    const endedIndex = events.findIndex((event) => event.type === 'turn.ended');
    for (const type of ['turn.retry.scheduled', 'turn.retry.started', 'turn.retry.recovered'] as const) {
      const index = events.findIndex((event) => event.type === type);
      expect(index).toBeGreaterThanOrEqual(0);
      expect(index).toBeLessThan(endedIndex);
    }

    const report = rig.driver.finalize();
    expect(report.violations).toEqual([]);
    expect(report.activeRetries).toEqual([]);
    expect(report.openTurns).toEqual([]);
    expect(textBodies(rig.driver.messages)).toEqual(['reply after retry']);
    expect(rig.driver.errors).toEqual([]);
  });

  // 耗尽路径：failed 终态把重试结清为 exhausted，且后续 prompt 不被锁死。
  it('重试耗尽：exhausted 先于 turn.ended，随后新 prompt 正常成回合', async () => {
    const rig = await makeRig();
    await rig.driver.start();
    await rig.server.waitForSubscription();
    rig.server.sendReset();

    const promptPromise = rig.driver.prompt('retry until exhausted');
    await rig.server.waitForPrompt();
    rig.server.sendOps([{ op: 'turn.upsert', turn: turnHeader('running') }]);
    rig.server.sendOps([
      {
        op: 'step.upsert',
        turnId: TURN_ID,
        step: {
          ...stepHeader('running'),
          retry: {
            failedAttempt: 1,
            nextAttempt: 2,
            maxAttempts: 2,
            delayMs: 10,
            errorName: 'rate_limit',
            errorMessage: 'rate limited',
            statusCode: 429,
          },
        },
      },
    ]);
    await waitUntil(
      () =>
        rig.driver.events.some((event) => event.type === 'turn.retry.scheduled') &&
        rig.driver.events.some((event) => event.type === 'turn.retry.started'),
      'kimi retry scheduled + started',
    );

    rig.server.sendOps([
      {
        op: 'turn.upsert',
        turn: { ...turnHeader('failed'), error: 'rate limit exhausted' },
      },
    ]);
    await promptPromise;
    await rig.driver.settleChanges();

    const exhaustedIndex = rig.driver.events.findIndex((event) => event.type === 'turn.retry.exhausted');
    const endedIndex = rig.driver.events.findIndex((event) => event.type === 'turn.ended');
    expect(exhaustedIndex).toBeGreaterThanOrEqual(0);
    expect(exhaustedIndex).toBeLessThan(endedIndex);
    const ended = rig.driver.events.find(
      (event): event is Extract<EngineEvent, { type: 'turn.ended' }> => event.type === 'turn.ended',
    );
    expect(ended?.stopReason).toBe('error');
    expect(rig.driver.finalize().activeRetries).toEqual([]);
    expect(rig.driver.finalize().violations).toEqual([]);

    // 队列不被锁死：耗尽后第二次 prompt 仍能完整走完。
    const promptPostsBefore = rig.server.requests.filter(
      (request) => request.method === 'POST' && request.path.endsWith('/prompts'),
    ).length;
    const secondPrompt = rig.driver.prompt('prompt after retry exhaustion');
    await waitUntil(
      () =>
        rig.server.requests.filter(
          (request) => request.method === 'POST' && request.path.endsWith('/prompts'),
        ).length > promptPostsBefore,
      'second kimi prompt POST',
    );
    // 真实 KAP 每个 prompt 分配唯一 id；fake 必须同形，否则终态去重表会把第二次当重放。
    const secondPromptId = rig.server.promptId;
    expect(secondPromptId).not.toBe(FAKE_KAP_PROMPT_ID);
    const wire2: WireIds = { turnId: 't2', stepId: 't2.0', frameId: 't2.0.f1' };
    rig.server.sendOps(runningOps('reply after exhaustion', wire2, secondPromptId));
    rig.server.sendOps(completedOps(wire2, secondPromptId));
    await secondPrompt;
    await rig.driver.settleChanges();

    const starts = rig.driver.events.filter((event) => event.type === 'turn.started');
    const ends = rig.driver.events.filter((event) => event.type === 'turn.ended');
    expect(starts).toHaveLength(2);
    expect(ends).toHaveLength(2);
    expect(textBodies(rig.driver.messages)).toEqual([
      'reply after exhaustion',
    ]);
    expect(rig.driver.finalize().violations).toEqual([]);
    expect(rig.driver.finalize().openTurns).toEqual([]);
    expect(rig.driver.errors).toEqual([]);
  });

  it('dispose 在途回合：prompt 正常结算且恰好一条取消终态', async () => {
    const rig = await makeRig();
    await rig.driver.start();
    await rig.server.waitForSubscription();
    rig.server.sendReset();

    const promptPromise = rig.driver.prompt('dispose while running');
    await rig.server.waitForPrompt();
    rig.server.sendOps(runningOps('partial reply before dispose'));

    // kimi 的终态由 prompt finally 在 dispose 返回后补发：显式让出一轮宏任务再封口，
    // 否则会偶发被记成 after-seal（2026-11-10 加固）。
    const disposing = rig.driver.dispose({ waitForSettle: true });
    await withDeadline(promptPromise, 'prompt settle on dispose');
    await disposing;

    const starts = rig.driver.events.filter((event) => event.type === 'turn.started');
    const ends = rig.driver.events.filter((event) => event.type === 'turn.ended');
    expect(starts).toHaveLength(1);
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ turnId: 1, stopReason: 'cancelled' });

    const report = rig.driver.finalize();
    expect(report.violations).toEqual([]);
    expect(report.openTurns).toEqual([]);
    expect(rig.driver.errors).toEqual([]);
  });

  it('dispose 后迟到的 status 响应不得再发出任何事件', async () => {
    const rig = await makeRig();
    await rig.driver.start();
    await rig.server.waitForSubscription();
    await runTurn(rig, 'turn before dispose');
    await rig.driver.settleChanges();

    const messagesBefore = JSON.stringify(rig.driver.messages);
    const remoteBefore = JSON.stringify(rig.driver.remoteMessages);
    const statusGate = rig.server.holdNextStatus();
    rig.server.sendSessionEvent('session.meta.updated');
    await withDeadline(statusGate.entered, 'held status request');

    const disposing = rig.driver.dispose();
    rig.server.sendOps(runningOps('late generation text', LATE_WIRE), { seq: 4 });
    await disposing;
    await waitUntil(() => rig.server.openClientCount === 0, 'adapter websocket close');
    expect(rig.server.sendOps(completedOps(LATE_WIRE), { seq: 5 })).toBe(0);

    const eventCount = rig.driver.events.length;
    statusGate.release();
    await new Promise<void>((resolve) => setTimeout(resolve, 100));

    expect(rig.driver.events).toHaveLength(eventCount);
    expect(rig.driver.finalize().violations).toEqual([]);
    expect(JSON.stringify(rig.driver.messages)).toBe(messagesBefore);
    expect(JSON.stringify(rig.driver.remoteMessages)).toBe(remoteBefore);
  });
});
