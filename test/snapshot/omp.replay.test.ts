/**
 * omp 真实录制回放（RPC v2：basic-turn / edit / question / approval / subagent / cancel）。
 *
 * 回放规则：
 *   · 入站 `response` 按录制里的请求 id 建 map，公开请求按 id 兑现；
 *   · ready / response 不进入事件流；事件帧按 wire 原序回放；
 *   · 交互场景在录制的 extension_ui_response / abort 处切分：测试先用公开
 *     `answerPermission` / `cancel` 触发后续事件，再完成回合；
 *   · prompt_result 的 id 必须与公开 prompt 的 id 对上（Fake 记录 mismatch）；
 *   · `<cwd>` / `<sessionDir>` 在回放前映射到临时目录（用于工具路径与 ChangeTracker 归因）。
 *
 * expected.json 只保存结构化摘要：事件计数、turn 终态/用量、消息/远程投影的占位
 * 文本长度序列、工具 path/diff/locations、ChangeTracker 条目。时间、墙钟耗时、
 * message id / request id / toolCallId、自然语言正文都不入 expected。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

const electronState = vi.hoisted(() => ({ userData: '' }));
vi.mock('electron', () => ({
  app: {
    getPath: () => electronState.userData,
    getVersion: () => 'test',
    isPackaged: false,
  },
}));

import type { RemoteMessage } from '@shared/remote';
import type { EngineEvent, ToolCallContent, UnifiedMessage, UsageInfo } from '@shared/types';

import { initLogger } from '../../src/main/log/logger';
import type { OmpFrame } from '../../src/main/engine/omp/rpcTransport';
import {
  createOmpTestHarness,
  type OmpReplayPlan,
  type OmpTestHarness,
} from '../helpers/engineCompatibility/ompDriver';
import {
  assertRecordAllowed,
  normalizeTokens,
  readExpected,
  readMeta,
  readWireFrames,
  snapshotMode,
  stableStringify,
  writeExpected,
  type ScenarioRef,
} from './replay';

interface WireEnvelope {
  channel: string;
  direction: 'in' | 'out';
  payload: OmpFrame;
}

interface ReplayEnv {
  root: string;
  userData: string;
  cwd: string;
  sessionDir: string;
}

interface ReplayPlanInfo extends OmpReplayPlan {
  recordedPromptId: string;
  recordedPromptResultId: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isEnvelope(value: unknown): value is WireEnvelope {
  if (!isRecord(value)) return false;
  const direction = value.direction;
  return (
    typeof value.channel === 'string' &&
    (direction === 'in' || direction === 'out') &&
    isRecord(value.payload)
  );
}

function eventsOf<T extends EngineEvent['type']>(
  events: readonly EngineEvent[],
  type: T,
): Extract<EngineEvent, { type: T }>[] {
  return events.filter((event): event is Extract<EngineEvent, { type: T }> => event.type === type);
}

interface TextDigest {
  placeholders: number;
  lengths: number[];
  residualChars: number;
}

/** 占位正文摘要：只留 `<text:length=N>` 的长度序列；任何残留字符必须为 0。 */
function digestText(text: string): TextDigest {
  const lengths: number[] = [];
  const residual = text.replace(/<text:length=(\d+)>/g, (_whole, rawLength) => {
    lengths.push(Number(rawLength));
    return '';
  });
  return { placeholders: lengths.length, lengths, residualChars: residual.length };
}

function digestUsage(usage: UsageInfo | undefined) {
  if (!usage) return null;
  return {
    inputTokens: usage.inputTokens ?? 0,
    outputTokens: usage.outputTokens ?? 0,
    cachedInputTokens: usage.cachedInputTokens ?? 0,
    totalTokens: usage.totalTokens ?? 0,
    apiCalls: usage.apiCalls ?? 0,
    contextUsed: usage.contextUsed ?? null,
    contextMax: usage.contextMax ?? null,
  };
}

function summarizeMessages(messages: readonly UnifiedMessage[]) {
  return messages.map((message) => {
    if (message.kind === 'text' || message.kind === 'thinking') {
      return {
        kind: message.kind,
        turnId: message.turnId,
        streaming: message.streaming,
        text: digestText(message.text),
      };
    }
    if (message.kind === 'turn_end') {
      return {
        kind: message.kind,
        turnId: message.turnId,
        stopReason: message.stopReason,
        engine: message.engine ?? null,
        usage: digestUsage(message.usage),
      };
    }
    return { kind: message.kind, turnId: message.turnId };
  });
}

function summarizeRemote(messages: readonly RemoteMessage[]) {
  return messages
    .filter((message) => message.kind === 'text' || message.kind === 'thinking')
    .map((message) => ({
      kind: message.kind,
      turnId: message.turnId,
      streaming: message.streaming,
      text: digestText(message.text),
    }));
}

/** 把临时 cwd/sessionDir 路径收回占位，expected 不落随机临时目录。 */
function normalizePath(value: string, env: ReplayEnv): string {
  return value.split(env.cwd).join('<cwd>').split(env.sessionDir).join('<sessionDir>');
}

function digestOptionalText(value: string | undefined): TextDigest | null {
  return typeof value === 'string' ? digestText(value) : null;
}

/** 子代理元数据摘要：只留结构字段，正文一律是脱敏占位。 */
function summarizeSubagent(subagent: NonNullable<ToolCallContent['subagent']>) {
  return {
    ...(subagent.model === undefined ? {} : { model: subagent.model }),
    ...(subagent.name === undefined ? {} : { name: subagent.name }),
    ...(subagent.modelSource === undefined ? {} : { modelSource: subagent.modelSource }),
    ...(subagent.agentType === undefined ? {} : { agentType: subagent.agentType }),
    ...(subagent.ids === undefined ? {} : { ids: subagent.ids }),
    ...(subagent.transcriptIds === undefined ? {} : { transcriptIds: subagent.transcriptIds }),
    ...(subagent.stats === undefined ? {} : { stats: subagent.stats }),
    ...(subagent.resultSource === undefined ? {} : { resultSource: subagent.resultSource }),
  };
}

/** 子代理过程流摘要：seq/kind/工具结构保留，正文与输入输出按脱敏占位比对。 */
function summarizeTranscript(
  entries: NonNullable<NonNullable<ToolCallContent['progress']>['transcript']>,
) {
  return entries.map((entry) => ({
    seq: entry.seq,
    kind: entry.kind,
    ...(entry.text === undefined ? {} : { text: entry.text }),
    ...(entry.input === undefined ? {} : { input: entry.input }),
    ...(entry.output === undefined ? {} : { output: entry.output }),
    ...(entry.toolCallId === undefined ? {} : { toolCallId: entry.toolCallId }),
    ...(entry.toolKind === undefined ? {} : { toolKind: entry.toolKind }),
    ...(entry.toolName === undefined ? {} : { toolName: entry.toolName }),
    ...(entry.streaming === undefined ? {} : { streaming: entry.streaming }),
    ...(entry.ok === undefined ? {} : { ok: entry.ok }),
  }));
}

function summarizeRichMessages(messages: readonly UnifiedMessage[], env: ReplayEnv) {
  return messages.map((message) => {
    if (message.kind === 'text' || message.kind === 'thinking') {
      return {
        kind: message.kind,
        turnId: message.turnId,
        streaming: message.streaming,
        text: digestText(message.text),
      };
    }
    if (message.kind === 'turn_end') {
      return {
        kind: message.kind,
        turnId: message.turnId,
        stopReason: message.stopReason,
        engine: message.engine ?? null,
        usage: digestUsage(message.usage),
      };
    }
    if (message.kind === 'tool_call') {
      return {
        kind: message.kind,
        turnId: message.turnId,
        toolKind: message.toolKind,
        toolName: message.toolName ?? null,
        status: message.status,
        locations: (message.locations ?? []).map((path) => normalizePath(path, env)),
        title: digestText(message.title),
        text: digestOptionalText(message.content?.text),
        diff: message.content?.diff
          ? {
              path: normalizePath(message.content.diff.path, env),
              oldText: digestOptionalText(message.content.diff.oldText),
              newText: digestOptionalText(message.content.diff.newText),
            }
          : null,
        patch: digestOptionalText(message.content?.patch),
        changeKind: message.content?.changeKind ?? null,
        additions: message.content?.additions ?? null,
        deletions: message.content?.deletions ?? null,
        ...(message.content?.taskPrompt === undefined
          ? {}
          : { taskPrompt: digestOptionalText(message.content.taskPrompt) }),
        ...(message.content?.subagent === undefined
          ? {}
          : { subagent: summarizeSubagent(message.content.subagent) }),
        ...(message.content?.progress?.transcript === undefined
          ? {}
          : { transcript: summarizeTranscript(message.content.progress.transcript) }),
        ...(message.content?.receipt === undefined ? {} : { receipt: message.content.receipt }),
        ...(message.content?.background === undefined
          ? {}
          : { background: message.content.background }),
        ...(message.content?.bgTracking === undefined
          ? {}
          : { bgTracking: message.content.bgTracking }),
      };
    }
    if (message.kind === 'permission' || message.kind === 'ask_user') {
      return {
        kind: message.kind,
        turnId: message.turnId,
        isQuestion: message.kind === 'ask_user',
        multiSelect: message.kind === 'ask_user' ? (message.multiSelect ?? false) : false,
        optionCount: message.options.length,
        answeredOptionId: message.answeredOptionId ?? null,
        answeredOptionIds: message.kind === 'ask_user' ? (message.answeredOptionIds ?? null) : null,
      };
    }
    return { kind: message.kind, turnId: message.turnId };
  });
}

function summarizeRichRemote(messages: readonly RemoteMessage[], env: ReplayEnv) {
  return messages.map((message) => {
    if (message.kind === 'text' || message.kind === 'thinking') {
      return {
        kind: message.kind,
        turnId: message.turnId,
        streaming: message.streaming,
        text: digestText(message.text),
      };
    }
    if (message.kind === 'tool_call') {
      return {
        kind: message.kind,
        turnId: message.turnId,
        toolKind: message.toolKind,
        toolName: message.toolName ?? null,
        status: message.status,
        locations: (message.locations ?? []).map((path) => normalizePath(path, env)),
        title: digestText(message.title),
        detail: digestOptionalText(message.detail),
      };
    }
    return { kind: message.kind, turnId: message.turnId };
  });
}

function materialize(value: unknown, tokens: Readonly<Record<string, string>>): unknown {
  if (typeof value === 'string') {
    let out = value;
    for (const [token, replacement] of Object.entries(tokens)) out = out.split(token).join(replacement);
    return out;
  }
  if (Array.isArray(value)) return value.map((item) => materialize(item, tokens));
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = materialize(item, tokens);
    return out;
  }
  return value;
}

function materializeFrame(frame: OmpFrame, env: ReplayEnv): OmpFrame {
  const materialized = materialize(frame, { '<cwd>': env.cwd, '<sessionDir>': env.sessionDir });
  return isRecord(materialized) ? materialized : frame;
}

/**
 * 从录制 wire 构造回放计划：
 *   · responses：入站 response 按录制 id；
 *   · startupEvents：prompt 之前的事件帧；
 *   · turnEvents：prompt 后、交互应答/取消前的事件帧；
 *   · afterInteraction / afterAbort：同步点之后的事件帧（按 wire 原序）。
 */
function buildReplayPlan(ref: ScenarioRef, env: ReplayEnv): ReplayPlanInfo {
  const envelopes = readWireFrames(ref).filter(isEnvelope).filter((item) => item.channel === 'rpc');
  expect(envelopes.length).toBeGreaterThan(0);
  const responses = new Map<string, OmpFrame>();
  for (const item of envelopes) {
    const payload = item.payload;
    if (
      item.direction === 'in' &&
      payload.type === 'response' &&
      typeof payload.id === 'string'
    ) {
      responses.set(payload.id, materializeFrame(payload, env));
    }
  }
  const promptIndex = envelopes.findIndex(
    (item) => item.direction === 'out' && item.payload.type === 'prompt',
  );
  expect(promptIndex, '录制里缺少 prompt 出站帧').toBeGreaterThan(-1);
  const promptFrame = envelopes[promptIndex]!.payload;
  const recordedPromptId = typeof promptFrame.id === 'string' ? promptFrame.id : '';
  expect(recordedPromptId).not.toBe('');

  const syncOutIndex = envelopes.findIndex(
    (item, index) =>
      index > promptIndex &&
      item.direction === 'out' &&
      (item.payload.type === 'extension_ui_response' ||
        item.payload.type === 'abort_and_restore_queue' ||
        item.payload.type === 'abort'),
  );
  const syncFrame = syncOutIndex >= 0 ? envelopes[syncOutIndex]!.payload : undefined;
  const startupEvents = envelopes
    .slice(0, promptIndex)
    .filter((item) => item.direction === 'in')
    .map((item) => materializeFrame(item.payload, env))
    .filter((frame) => frame.type !== 'ready' && frame.type !== 'response');
  const beforeSync = envelopes.slice(promptIndex + 1, syncOutIndex >= 0 ? syncOutIndex : undefined);
  const afterSync = syncOutIndex >= 0 ? envelopes.slice(syncOutIndex + 1) : [];
  const turnEvents = beforeSync
    .filter((item) => item.direction === 'in')
    .map((item) => materializeFrame(item.payload, env))
    .filter((frame) => frame.type !== 'ready' && frame.type !== 'response');
  const afterEvents = afterSync
    .filter((item) => item.direction === 'in')
    .map((item) => materializeFrame(item.payload, env))
    .filter((frame) => frame.type !== 'ready' && frame.type !== 'response');

  const allEvents = [...turnEvents, ...afterEvents];
  const promptResult = allEvents.find((frame) => frame.type === 'prompt_result');
  expect(promptResult, '录制里缺少 prompt_result').toBeTruthy();
  const recordedPromptResultId = typeof promptResult?.id === 'string' ? promptResult.id : '';
  expect(recordedPromptResultId).toBe(recordedPromptId);

  const plan: ReplayPlanInfo = {
    responses,
    startupEvents,
    turnEvents,
    recordedPromptId,
    recordedPromptResultId,
  };
  if (syncFrame?.type === 'extension_ui_response' && typeof syncFrame.id === 'string') {
    plan.afterInteraction = { id: syncFrame.id, events: afterEvents };
  } else if (syncFrame) {
    plan.afterAbort = afterEvents;
  }
  return plan;
}

const tempDirs: string[] = [];
const harnesses: OmpTestHarness[] = [];

function makeEnv(): ReplayEnv {
  const root = mkdtempSync(join(tmpdir(), 'omp-replay-'));
  tempDirs.push(root);
  const userData = join(root, 'user-data');
  const cwd = join(root, 'workspace');
  const sessionDir = join(root, 'sessions');
  mkdirSync(userData, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });
  electronState.userData = userData;
  initLogger();
  return { root, userData, cwd, sessionDir };
}

function makeHarness(env: ReplayEnv, plan: OmpReplayPlan): OmpTestHarness {
  const harness = createOmpTestHarness({
    cwd: env.cwd,
    sessionDir: env.sessionDir,
    replay: plan,
    modelId: 'deepseek/deepseek-v4-pro',
  });
  harnesses.push(harness);
  return harness;
}

async function settleAndDispose(harness: OmpTestHarness): Promise<void> {
  await harness.driver.dispose();
  await expect(harness.driver.settleChanges()).resolves.toBeUndefined();
  expect(harness.driver.errors).toEqual([]);
}

async function waitForPermission(
  harness: OmpTestHarness,
  isQuestion?: boolean,
): Promise<Extract<EngineEvent, { type: 'permission.request' }>> {
  let found: Extract<EngineEvent, { type: 'permission.request' }> | undefined;
  await vi.waitFor(() => {
    found = harness.driver.events.find(
      (event): event is Extract<EngineEvent, { type: 'permission.request' }> =>
        event.type === 'permission.request' &&
        (isQuestion === undefined || event.isQuestion === isQuestion),
    );
    expect(found, '未等到 permission.request').toBeTruthy();
  });
  return found!;
}

async function waitForActivity(harness: OmpTestHarness): Promise<void> {
  await vi.waitFor(() => {
    const active = harness.driver.events.some(
      (event) =>
        event.type === 'text.delta' ||
        event.type === 'thinking.delta' ||
        event.type === 'tool.upsert' ||
        event.type === 'permission.request',
    );
    expect(active, '未等到真实活动帧').toBe(true);
  });
}

function assertPromptCorrespondence(
  harness: OmpTestHarness,
  plan: ReplayPlanInfo,
): void {
  const fake = harness.fake;
  const promptRequest = fake.requests.find((request) => request.type === 'prompt');
  expect(`${String(promptRequest?.id)}:${String(promptRequest?.type)}`).toBe(
    `${plan.recordedPromptId}:prompt`,
  );
  expect(fake.promptRequestId).toBe(plan.recordedPromptId);
  expect(fake.requests.every((request) => plan.responses.has(String(request.id)))).toBe(true);
  expect(fake.replayErrors).toEqual([]);
  const replayedPromptResult = fake.inbound.find((frame) => frame.type === 'prompt_result');
  expect(replayedPromptResult?.id).toBe(promptRequest?.id);
}

async function buildRichSummary(harness: OmpTestHarness, env: ReplayEnv) {
  const events = harness.driver.events;
  const ends = eventsOf(events, 'turn.ended');
  const starts = eventsOf(events, 'turn.started');
  const counts = new Map<string, number>();
  for (const event of events) counts.set(event.type, (counts.get(event.type) ?? 0) + 1);
  const changes = (await harness.driver.changes()).map((change) => ({
    path: normalizePath(change.path, env),
    status: change.status,
    adds: change.adds,
    dels: change.dels,
    sessions: change.sessions,
    confidence: change.confidence ?? null,
  }));
  return normalizeTokens({
    events: {
      counts: Object.fromEntries(
        [
          'turn.started',
          'turn.ended',
          'text.delta',
          'thinking.delta',
          'tool.upsert',
          'permission.request',
          'permission.resolved',
          'error',
        ].map((type) => [type, counts.get(type) ?? 0]),
      ),
      endings: ends.map((event) => ({
        turnId: event.turnId,
        stopReason: event.stopReason,
        usage: digestUsage(event.usage),
      })),
    },
    messages: summarizeRichMessages(harness.driver.messages, env),
    remote: summarizeRichRemote(harness.driver.remoteMessages, env),
    changes,
    terminal: {
      starts: starts.length,
      ends: ends.length,
      openTurns: harness.driver.finalize().openTurns,
    },
  });
}

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    await harness.driver.settleChanges().catch(() => undefined);
    await harness.driver.dispose().catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  electronState.userData = '';
});

const BASIC_REF: ScenarioRef = { engine: 'omp', scenario: 'basic-turn' };
const EDIT_REF: ScenarioRef = { engine: 'omp', scenario: 'edit' };
const QUESTION_REF: ScenarioRef = { engine: 'omp', scenario: 'question' };
const CANCEL_REF: ScenarioRef = { engine: 'omp', scenario: 'cancel' };
const SUBAGENT_REF: ScenarioRef = { engine: 'omp', scenario: 'subagent' };
const APPROVAL_REF: ScenarioRef = { engine: 'omp', scenario: 'approval' };

describe('omp 真实录制回放', () => {
  it('缺失夹具会让回放直接红，而不是空断言通过', () => {
    for (const ref of [BASIC_REF, EDIT_REF, QUESTION_REF, CANCEL_REF]) {
      expect(() => readWireFrames({ ...ref, scenario: '__missing__' })).toThrow(/缺少 wire/);
      expect(() => readMeta({ ...ref, scenario: '__missing__' })).toThrow(/缺少场景元数据/);
    }
  });

  it('basic-turn：公开 start/prompt/dispose 回放录制 wire，并产出可审摘要', async () => {
    const mode = snapshotMode();
    assertRecordAllowed(mode);
    const meta = readMeta(BASIC_REF);
    expect(meta.source).toBe('recorded');
    expect(meta.protocolGen).toBe('omp.rpc.v2');
    expect(meta.normalizer).toBe('omp.rpc.frame');

    const env = makeEnv();
    const plan = buildReplayPlan(BASIC_REF, env);
    const harness = makeHarness(env, plan);
    const started = await harness.start();
    expect(started.engineSessionId.length).toBeGreaterThan(0);
    const fake = harness.fake;

    // 公开请求与录制 id 对齐：握手 p1/p2 → 启动控制面 p3..p8。
    const control = fake.requests.slice(0, 8).map((request) => `${String(request.id)}:${String(request.type)}`);
    expect(control).toEqual([
      'p1:negotiate_protocol',
      'p2:set_event_filter',
      'p3:get_session_stats',
      'p4:get_state',
      'p5:set_subagent_subscription',
      'p6:set_ask_dialog',
      'p7:get_available_commands',
      'p8:get_available_models',
    ]);

    await harness.driver.prompt('replay prompt text is not from fixture');
    assertPromptCorrespondence(harness, plan);

    await settleAndDispose(harness);
    const starts = eventsOf(harness.driver.events, 'turn.started');
    const ends = eventsOf(harness.driver.events, 'turn.ended');
    expect(starts).toHaveLength(1);
    expect(ends).toHaveLength(1);
    expect(ends[0]!.stopReason).toBe('end_turn');
    expect(eventsOf(harness.driver.events, 'error')).toHaveLength(0);

    const counts = new Map<string, number>();
    for (const event of harness.driver.events) counts.set(event.type, (counts.get(event.type) ?? 0) + 1);
    const eventSummary = {
      counts: Object.fromEntries(
        ['turn.started', 'turn.ended', 'text.delta', 'thinking.delta', 'error'].map((type) => [
          type,
          counts.get(type) ?? 0,
        ]),
      ),
      endings: ends.map((event) => ({
        turnId: event.turnId,
        stopReason: event.stopReason,
        usage: digestUsage(event.usage),
      })),
    };
    const summary = normalizeTokens({
      events: eventSummary,
      messages: summarizeMessages(harness.driver.messages),
      remote: summarizeRemote(harness.driver.remoteMessages),
    });
    const actual = stableStringify(summary);
    if (mode === 'refresh') writeExpected(BASIC_REF, actual);
    else if (mode !== 'eval') expect(actual, '录制回放摘要与 expected.json 不一致').toBe(stableStringify(readExpected(BASIC_REF)));
  });

  it('edit：公开回答真实审批后回放 write 工具卡与结构化 diff', async () => {
    const mode = snapshotMode();
    assertRecordAllowed(mode);
    const env = makeEnv();
    const plan = buildReplayPlan(EDIT_REF, env);
    plan.holdTurnEvents = true;
    const harness = makeHarness(env, plan);
    await harness.start();
    const fake = harness.fake;

    const promptPromise = harness.driver.prompt('replay edit prompt');
    void promptPromise.catch(() => undefined);
    // 先让 turn.started 触发的影子 git 基线落定，再落盘「引擎工具实际写入」的文件；
    // 这样 ChangeTracker 的 turn diff 才会包含它。
    await harness.driver.settleChanges();
    writeFileSync(join(env.cwd, 'WIRE_EDIT.txt'), 'WIRE_EDIT_OK\n', 'utf8');
    fake.releaseTurnEvents();

    const approval = await waitForPermission(harness);
    const firstOption = approval.options[0]?.optionId;
    expect(firstOption).toBeTruthy();
    harness.driver.answerPermission(approval.requestId, firstOption);
    await promptPromise;

    const outboundResponse = fake.outbound.find(
      (frame) => frame.type === 'extension_ui_response' && frame.id === approval.requestId,
    );
    expect(outboundResponse).toMatchObject({ value: firstOption });
    const toolStart = fake.inbound.find((frame) => frame.type === 'tool_execution_start');
    const toolEnd = fake.inbound.find((frame) => frame.type === 'tool_execution_end');
    expect(toolStart?.toolName).toBe('write');
    const endResult = isRecord(toolEnd?.result) ? toolEnd.result : undefined;
    const endDetails = endResult && isRecord(endResult.details) ? endResult.details : undefined;
    // 夹具里的 `<cwd>` 必须被映射到本次临时 cwd，路径证据才可用于归因判断。
    expect(endDetails?.resolvedPath).toBe(join(env.cwd, 'WIRE_EDIT.txt'));
    assertPromptCorrespondence(harness, plan);

    await settleAndDispose(harness);
    const ends = eventsOf(harness.driver.events, 'turn.ended');
    expect(ends).toHaveLength(1);
    expect(ends[0]!.stopReason).toBe('end_turn');

    const toolCalls = harness.driver.messages.filter(
      (message): message is Extract<UnifiedMessage, { kind: 'tool_call' }> => message.kind === 'tool_call',
    );
    const writeCard = toolCalls.find((card) => card.toolName === 'write');
    expect(writeCard).toBeTruthy();
    expect(writeCard!.status).toBe('completed');
    // 本录制里结构化 diff 仍在：path 是脱敏占位（文件名已在结果帧 resolvedPath 中，
    // locations/ChangeTracker 由下一条用例验证），newText/additions 证明适配器没有丢 diff。
    expect(writeCard!.content?.diff).toBeTruthy();
    expect(writeCard!.content?.diff?.newText).toMatch(/^<text:length=\d+>$/);
    expect(writeCard!.content?.additions).toBe(1);
    expect(writeCard!.content?.deletions).toBe(0);
    const answeredCard = harness.driver.messages.find(
      (message) =>
        (message.kind === 'permission' || message.kind === 'ask_user') &&
        message.requestId === approval.requestId,
    );
    if (answeredCard?.kind === 'permission' || answeredCard?.kind === 'ask_user') {
      expect(answeredCard.answeredOptionId).toBe(firstOption);
    } else {
      throw new Error('edit: answered permission card missing');
    }

    const actual = stableStringify(await buildRichSummary(harness, env));
    if (mode === 'refresh') writeExpected(EDIT_REF, actual);
    else if (mode !== 'eval') expect(actual, 'edit 回放摘要与 expected.json 不一致').toBe(stableStringify(readExpected(EDIT_REF)));
  });

  it('edit 终态 locations 与 ChangeTracker 落到真实临时 cwd', async () => {
    const env = makeEnv();
    const plan = buildReplayPlan(EDIT_REF, env);
    plan.holdTurnEvents = true;
    const harness = makeHarness(env, plan);
    await harness.start();
    const fake = harness.fake;
    const promptPromise = harness.driver.prompt('replay edit prompt');
    void promptPromise.catch(() => undefined);
    await harness.driver.settleChanges();
    writeFileSync(join(env.cwd, 'WIRE_EDIT.txt'), 'WIRE_EDIT_OK\n', 'utf8');
    fake.releaseTurnEvents();
    const approval = await waitForPermission(harness);
    harness.driver.answerPermission(approval.requestId, approval.options[0]?.optionId);
    await promptPromise;
    await settleAndDispose(harness);
    const writeCard = harness.driver.messages.find(
      (message): message is Extract<UnifiedMessage, { kind: 'tool_call' }> =>
        message.kind === 'tool_call' && message.toolName === 'write',
    );
    expect(writeCard?.content?.diff).toBeTruthy();
    expect(writeCard?.content?.diff?.newText).toMatch(/^<text:length=\d+>$/);
    expect(writeCard?.locations?.map((path) => normalizePath(path, env))).toContain(
      join('<cwd>', 'WIRE_EDIT.txt'),
    );
    const changes = await harness.driver.changes();
    expect(changes.map((change) => normalizePath(change.path, env))).toContain(
      join('<cwd>', 'WIRE_EDIT.txt'),
    );
  });

  it('question：公开回答真实 ask，验证 answers / answeredOptionId 后完成回合', async () => {
    const mode = snapshotMode();
    assertRecordAllowed(mode);
    const env = makeEnv();
    const plan = buildReplayPlan(QUESTION_REF, env);
    const harness = makeHarness(env, plan);
    await harness.start();
    const fake = harness.fake;

    const promptPromise = harness.driver.prompt('replay question prompt');
    void promptPromise.catch(() => undefined);
    const question = await waitForPermission(harness, true);
    const firstOption = question.options[0]?.optionId;
    expect(firstOption).toBeTruthy();
    harness.driver.answerPermission(question.requestId, firstOption);
    await promptPromise;

    const questionUiId = question.requestId.split('#')[0];
    // 18.18.6 把提问从 `ask`（answers 数组）改成 `select`（单个 value）：
    // 断言必须按**入站 method** 分流，否则升级当天会把「协议换了形状」误报成适配器坏了。
    const askFrame = fake.inbound.find(
      (frame) => frame.type === 'extension_ui_request' && frame.method === 'ask',
    );
    const selectFrame = fake.inbound.find(
      (frame) => frame.type === 'extension_ui_request' && frame.method === 'select',
    );
    expect(askFrame !== undefined || selectFrame !== undefined).toBe(true);
    const outboundResponse = fake.outbound.find(
      (frame) => frame.type === 'extension_ui_response' && frame.id === questionUiId,
    );
    expect(outboundResponse).toBeTruthy();
    if (askFrame !== undefined) {
      expect(outboundResponse).toMatchObject({
        answers: [{ selectedOptions: [firstOption] }],
      });
    } else {
      // select 形态：回传单个 value（脱敏后是占位串），且不得同时带 answers。
      expect(typeof outboundResponse!.value).toBe('string');
      expect((outboundResponse as { answers?: unknown }).answers).toBeUndefined();
    }
    assertPromptCorrespondence(harness, plan);

    await settleAndDispose(harness);
    const ends = eventsOf(harness.driver.events, 'turn.ended');
    expect(ends).toHaveLength(1);
    expect(ends[0]!.stopReason).toBe('end_turn');
    const askMessage = harness.driver.messages.find(
      (message): message is Extract<UnifiedMessage, { kind: 'ask_user' }> =>
        message.kind === 'ask_user',
    );
    expect(askMessage).toBeTruthy();
    expect(askMessage!.answeredOptionId).toBe(firstOption);

    const actual = stableStringify(await buildRichSummary(harness, env));
    if (mode === 'refresh') writeExpected(QUESTION_REF, actual);
    else if (mode !== 'eval') expect(actual, 'question 回放摘要与 expected.json 不一致').toBe(stableStringify(readExpected(QUESTION_REF)));
  });

  it('approval：真实 18.14 三项审批回放出非提问卡，并按 session 选项原样回传', async () => {
    const mode = snapshotMode();
    assertRecordAllowed(mode);
    const env = makeEnv();
    const plan = buildReplayPlan(APPROVAL_REF, env);
    const harness = makeHarness(env, plan);
    await harness.start();
    const fake = harness.fake;

    const promptPromise = harness.driver.prompt('replay approval prompt');
    void promptPromise.catch(() => undefined);
    const approval = await waitForPermission(harness, false);
    expect(approval.isQuestion).toBe(false);
    // 18.14.0 真机选项族逐项保真（审批不是提问，session 变体不得丢失）。
    expect(approval.options.map((option) => option.optionId)).toEqual([
      'Approve',
      'Approve bash for this session',
      'Deny',
    ]);
    expect(approval.options.map((option) => option.kind)).toEqual([
      'allow_once',
      'allow_session',
      'reject_once',
    ]);
    const sessionOption = approval.options.find((option) => option.kind === 'allow_session');
    expect(sessionOption?.optionId).toBe('Approve bash for this session');
    harness.driver.answerPermission(approval.requestId, sessionOption!.optionId);
    await promptPromise;

    const outboundResponse = fake.outbound.find(
      (frame) => frame.type === 'extension_ui_response' && frame.id === approval.requestId,
    );
    expect(outboundResponse).toMatchObject({ value: 'Approve bash for this session' });
    assertPromptCorrespondence(harness, plan);

    await settleAndDispose(harness);
    const ends = eventsOf(harness.driver.events, 'turn.ended');
    expect(ends).toHaveLength(1);
    expect(ends[0]!.stopReason).toBe('end_turn');
    expect(eventsOf(harness.driver.events, 'error')).toHaveLength(0);

    const bashCard = harness.driver.messages.find(
      (message): message is Extract<UnifiedMessage, { kind: 'tool_call' }> =>
        message.kind === 'tool_call' && message.toolName === 'bash',
    );
    expect(bashCard, '未找到被审批的 bash 工具卡').toBeTruthy();
    expect(bashCard!.status).toBe('completed');
    const answeredCard = harness.driver.messages.find(
      (message) =>
        (message.kind === 'permission' || message.kind === 'ask_user') &&
        message.requestId === approval.requestId,
    );
    if (answeredCard?.kind === 'permission' || answeredCard?.kind === 'ask_user') {
      expect(answeredCard.kind).toBe('permission');
      expect(answeredCard.options.map((option) => option.optionId)).toEqual([
        'Approve',
        'Approve bash for this session',
        'Deny',
      ]);
      expect(answeredCard.answeredOptionId).toBe('Approve bash for this session');
    } else {
      throw new Error('approval: answered permission card missing');
    }

    const actual = stableStringify(await buildRichSummary(harness, env));
    if (mode === 'refresh') writeExpected(APPROVAL_REF, actual);
    else if (mode !== 'eval') expect(actual, 'approval 回放摘要与 expected.json 不一致').toBe(stableStringify(readExpected(APPROVAL_REF)));
  });

  it('subagent：公开回答真实审批后回放 task 子代理卡、过程流与终态', async () => {
    const mode = snapshotMode();
    assertRecordAllowed(mode);
    const env = makeEnv();
    const plan = buildReplayPlan(SUBAGENT_REF, env);
    const harness = makeHarness(env, plan);
    await harness.start();
    const fake = harness.fake;

    const promptPromise = harness.driver.prompt('replay subagent prompt');
    void promptPromise.catch(() => undefined);
    // 该录制里 task 派发前有一次审批（omp 18.14 的 select 带 session 选项，
    // 适配器按通用单值卡收下，仍走公开 answerPermission）。
    const approval = await waitForPermission(harness);
    const firstOption = approval.options[0]?.optionId;
    expect(firstOption).toBeTruthy();
    harness.driver.answerPermission(approval.requestId, firstOption);
    await promptPromise;

    const outboundResponse = fake.outbound.find(
      (frame) => frame.type === 'extension_ui_response' && frame.id === approval.requestId,
    );
    expect(outboundResponse).toMatchObject({ value: firstOption });
    // 子代理过程流与终态来自真实 wire（lifecycle started→completed + progress 多帧）。
    expect(
      fake.inbound.filter((frame) => frame.type === 'subagent_progress').length,
    ).toBeGreaterThan(0);
    expect(
      fake.inbound.some(
        (frame) =>
          frame.type === 'subagent_lifecycle' && isRecord(frame.payload)
            ? frame.payload.status === 'completed'
            : false,
      ),
    ).toBe(true);
    assertPromptCorrespondence(harness, plan);

    await settleAndDispose(harness);
    const ends = eventsOf(harness.driver.events, 'turn.ended');
    expect(ends).toHaveLength(1);
    expect(ends[0]!.stopReason).toBe('end_turn');

    const taskCard = harness.driver.messages.find(
      (message): message is Extract<UnifiedMessage, { kind: 'tool_call' }> =>
        message.kind === 'tool_call' && message.toolName === 'task',
    );
    expect(taskCard, '未找到 task 子代理卡').toBeTruthy();
    expect(taskCard!.content?.taskPrompt).toMatch(/^<text:length=\d+>$/);
    expect(taskCard!.status).toBe('completed');
    expect(taskCard!.content?.subagent?.model).toBeTruthy();
    expect(taskCard!.content?.subagent?.modelSource).toBe('engine');
    expect(taskCard!.content?.subagent?.agentType).toBe('task');
    expect(taskCard!.content?.subagent?.stats?.totalTokens).toBeGreaterThan(0);
    const subagentIds = fake.inbound
      .filter((frame) => frame.type === 'subagent_progress')
      .map((frame) => {
        const payload = isRecord(frame.payload) ? frame.payload : undefined;
        const progress = payload && isRecord(payload.progress) ? payload.progress : undefined;
        return progress ? String(progress.id ?? '') : '';
      })
      .filter(Boolean);
    expect(subagentIds.length).toBeGreaterThan(0);
    expect(taskCard!.content?.subagent?.transcriptIds).toEqual(
      expect.arrayContaining([subagentIds[0]!]),
    );
    const transcript = taskCard!.content?.progress?.transcript;
    if (transcript !== undefined) {
      expect(transcript.length).toBeGreaterThan(0);
      for (const entry of transcript) {
        const placeholders = /^(?:<text:length=\d+>)+$/;
        if (entry.text !== undefined) expect(entry.text).toMatch(placeholders);
        if (entry.input !== undefined) expect(entry.input).toMatch(placeholders);
        if (entry.output !== undefined) expect(entry.output).toMatch(placeholders);
      }
    }

    const actual = stableStringify(await buildRichSummary(harness, env));
    if (mode === 'refresh') writeExpected(SUBAGENT_REF, actual);
    else if (mode !== 'eval') expect(actual, 'subagent 回放摘要与 expected.json 不一致').toBe(stableStringify(readExpected(SUBAGENT_REF)));
  });

  it('cancel：等真实活动帧后公开 cancel，验证 cancelled 终态且无悬挂', async () => {
    const mode = snapshotMode();
    assertRecordAllowed(mode);
    const env = makeEnv();
    const plan = buildReplayPlan(CANCEL_REF, env);
    const harness = makeHarness(env, plan);
    await harness.start();
    const fake = harness.fake;

    const promptPromise = harness.driver.prompt('replay cancel prompt');
    void promptPromise.catch(() => undefined);
    await waitForActivity(harness);
    await harness.driver.cancel();
    await promptPromise;

    expect(fake.requests.some((request) => request.type === 'abort_and_restore_queue')).toBe(true);
    const replayedPromptResult = fake.inbound.find((frame) => frame.type === 'prompt_result');
    expect(replayedPromptResult).toMatchObject({ status: 'aborted' });
    assertPromptCorrespondence(harness, plan);
    await settleAndDispose(harness);
    const ends = eventsOf(harness.driver.events, 'turn.ended');
    expect(ends).toHaveLength(1);
    expect(ends[0]!.stopReason).toBe('cancelled');
    expect(eventsOf(harness.driver.events, 'error')).toHaveLength(0);
    expect(harness.driver.finalize().openTurns).toEqual([]);
    expect(harness.driver.finalize().violations).toEqual([]);

    const actual = stableStringify(await buildRichSummary(harness, env));
    if (mode === 'refresh') writeExpected(CANCEL_REF, actual);
    else if (mode !== 'eval') expect(actual, 'cancel 回放摘要与 expected.json 不一致').toBe(stableStringify(readExpected(CANCEL_REF)));
  });
});
