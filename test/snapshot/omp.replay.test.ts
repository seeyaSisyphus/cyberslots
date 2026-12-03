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
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
  assertBuildStreamProjection,
  normalizeTokens,
  readExpected,
  readMeta,
  readWireFrames,
  snapshotMode,
  stableStringify,
  writeExpected,
  type ScenarioRef,
} from './replay';
import {
  assertScenarioOutcome,
  backgroundLifecycleProblems,
} from '../../scripts/engine-recorders/observer.mjs';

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

/** 把临时 cwd/sessionDir 路径收回占位，并统一分隔符为正斜杠，expected 不落随机临时目录。 */
function normalizePath(value: string, env: ReplayEnv): string {
  const toPosix = (p: string) => p.split('\\').join('/');
  return toPosix(value)
    .split(toPosix(env.cwd))
    .join('<cwd>')
    .split(toPosix(env.sessionDir))
    .join('<sessionDir>');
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
  const meta = readMeta(ref);
  const allFrames = readWireFrames(ref);
  // resume 是两段式：第二段复用第一段的会话文件（传 resumeSessionId=会话文件路径），
  // 回放只跑第二段，第一段只用来取会话文件路径与边界。
  const phases = ref.scenario === 'resume' ? meta.phases : undefined;
  if (ref.scenario === 'resume' && (phases === undefined || phases.length !== 2)) {
    throw new Error('resume: 录制缺少 phases 两段边界');
  }
  const frames = phases === undefined ? allFrames : allFrames.slice(phases[0]!.frames);
  const envelopes = frames.filter(isEnvelope).filter((item) => item.channel === 'rpc');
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

  /** 出站帧 → 入站事件帧（滤掉 ready/response；它们是请求回执，不是事件）。 */
  const eventsBetween = (from: number, to: number | undefined): OmpFrame[] =>
    envelopes
      .slice(from, to)
      .filter((item) => item.direction === 'in')
      .map((item) => materializeFrame(item.payload, env))
      .filter((frame) => frame.type !== 'ready' && frame.type !== 'response');

  // 交互闸门：prompt 之后的每个 `extension_ui_response`（按录制顺序）都是一个同步点。
  // 单交互场景 = 1 个闸门；shell（两次审批）/ 多问（逐题作答）会有多个 —— 必须逐闸推进，
  // 否则第二张卡会被「回合终态」抢先结清（实测：第二问 settle 在 turn-end）。
  const interactionIndices: number[] = [];
  let abortIndex = -1;
  for (let index = promptIndex + 1; index < envelopes.length; index += 1) {
    const item = envelopes[index]!;
    if (item.direction !== 'out') continue;
    if (item.payload.type === 'extension_ui_response') interactionIndices.push(index);
    else if (item.payload.type === 'abort_and_restore_queue' || item.payload.type === 'abort') {
      abortIndex = index;
      break;
    }
  }

  const firstGateIndex = interactionIndices[0] ?? abortIndex;
  const startupEvents = eventsBetween(0, promptIndex);
  // compact：两段式录制（turn 段 + 压缩段）；压缩事件必须在 `compact` 回执之后回放，
  // 否则压缩卡会抢在第一段回合里到达、被 turn.ended 按终态误结。
  const isCompact = ref.scenario === 'compact';
  const compactPhases = isCompact ? meta.phases : undefined;
  if (isCompact && (compactPhases === undefined || compactPhases.length !== 2)) {
    throw new Error('compact: 录制缺少 phases 两段边界');
  }
  const compactEvents = isCompact
    ? envelopes
        .slice(compactPhases![0]!.frames)
        .filter((item) => item.direction === 'in')
        .map((item) => materializeFrame(item.payload, env))
        .filter((frame) => frame.type !== 'ready' && frame.type !== 'response')
    : undefined;
  const turnEvents = eventsBetween(
    promptIndex + 1,
    isCompact ? compactPhases![0]!.frames : firstGateIndex >= 0 ? firstGateIndex : undefined,
  );
  const interactions = interactionIndices.map((index, order) => ({
    id: String(envelopes[index]!.payload.id ?? ''),
    events: eventsBetween(index + 1, interactionIndices[order + 1] ?? (abortIndex >= 0 ? abortIndex : undefined)),
  }));
  const afterEvents = abortIndex >= 0 ? eventsBetween(abortIndex + 1, undefined) : [];

  const allEvents = [...turnEvents, ...interactions.flatMap((gate) => [...gate.events]), ...afterEvents];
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
  if (interactions.length > 0) plan.interactions = interactions;
  if (abortIndex >= 0) plan.afterAbort = afterEvents;
  if (compactEvents !== undefined) plan.compactEvents = compactEvents;
  return plan;
}

const tempDirs: string[] = [];
const harnesses: OmpTestHarness[] = [];

function makeEnv(): ReplayEnv {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omp-replay-')));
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

function makeHarness(env: ReplayEnv, plan: OmpReplayPlan, resumeSessionId?: string): OmpTestHarness {
  const harness = createOmpTestHarness({
    cwd: env.cwd,
    sessionDir: env.sessionDir,
    replay: plan,
    modelId: 'deepseek/deepseek-v4-pro',
    ...(resumeSessionId === undefined ? {} : { resumeSessionId }),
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

/** 第 n 个 permission.request（同一回合可能连问多次，shell 就是两次 bash 审批）。 */
async function waitForPermissionAt(
  harness: OmpTestHarness,
  index: number,
): Promise<Extract<EngineEvent, { type: 'permission.request' }>> {
  await vi.waitFor(() => {
    expect(
      eventsOf(harness.driver.events, 'permission.request').length,
      `未等到第 ${index + 1} 个 permission.request`,
    ).toBeGreaterThan(index);
  });
  return eventsOf(harness.driver.events, 'permission.request')[index]!;
}

/** 一次回合里允许应答的审批上限（防止录制异常时死循环）。 */
const MAX_REPLAY_APPROVALS = 8;

/**
 * 等第 n 个审批到达，或回合先收口（返回 undefined）。
 *
 * 录制里模型派发 task 的次数不固定（19.1.0 实测同一场景会出现 1 次或 2 次），
 * 回放侧必须「来一个答一个」才能把回合走完；把次数钉进断言属于契约 598 禁止的
 * 字面量断言。
 */
async function waitForApprovalOrSettled(
  harness: OmpTestHarness,
  index: number,
  isSettled: () => boolean,
): Promise<{ requestId: string; optionId: string } | undefined> {
  try {
    await vi.waitFor(
      () => {
        if (isSettled()) return;
        expect(
          eventsOf(harness.driver.events, 'permission.request').length,
          `未等到第 ${index + 1} 个 permission.request`,
        ).toBeGreaterThan(index);
      },
      { timeout: 15_000 },
    );
  } catch {
    return undefined;
  }
  if (isSettled()) return undefined;
  const event = eventsOf(harness.driver.events, 'permission.request')[index];
  const optionId = event?.options[0]?.optionId;
  if (event === undefined || optionId === undefined) return undefined;
  return { requestId: event.requestId, optionId };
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

/**
 * G1 交互生命周期四码 + 终局状态闭环码（定义见 src/main/engine/turnInvariantLedger.ts）。
 * 所有 OMP 回放用例在 writeExpected 前统一观测，消除「只有部分场景断言
 * finalize().violations」的盲区。断言只读终局报告，不写入 expected 数据。
 */
const G1_REPLAY_CODES: ReadonlySet<string> = new Set([
  'permission.tombstone-replay-conflict',
  'permission.blocking-mismatch',
  'permission.premature-cancel-on-turn-end',
  'permission.foreground-unsettled-at-turn-end',
  'session.status.running-at-finalize',
]);

function assertOmpReplayInvariants(
  harness: OmpTestHarness,
  label: string,
  requireCleanViolations = false,
) {
  assertBuildStreamProjection(harness.driver.messages, harness.driver.remoteMessages, label);
  const report = harness.driver.finalize();
  expect(
    report.violations.map((violation) => violation.code).filter((code) => G1_REPLAY_CODES.has(code)),
    `${label} 回放不得命中 G1 不变量违例`,
  ).toEqual([]);
  if (requireCleanViolations) {
    expect(report.violations, `${label} 回放不得存在任何不变量违例`).toEqual([]);
  }
  return report;
}

async function buildRichSummary(harness: OmpTestHarness, env: ReplayEnv) {
  const events = harness.driver.events;
  const report = assertOmpReplayInvariants(harness, 'omp');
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
      openTurns: report.openTurns,
    },
  });
}

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    await harness.driver.settleChanges().catch(() => undefined);
    await harness.driver.dispose().catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  electronState.userData = '';
});

const BASIC_REF: ScenarioRef = { engine: 'omp', scenario: 'basic-turn' };
const EDIT_REF: ScenarioRef = { engine: 'omp', scenario: 'edit' };
const QUESTION_REF: ScenarioRef = { engine: 'omp', scenario: 'question' };
const CANCEL_REF: ScenarioRef = { engine: 'omp', scenario: 'cancel' };
const SUBAGENT_REF: ScenarioRef = { engine: 'omp', scenario: 'subagent' };
const APPROVAL_REF: ScenarioRef = { engine: 'omp', scenario: 'approval' };
const SHELL_REF: ScenarioRef = { engine: 'omp', scenario: 'shell' };
const MULTI_REF: ScenarioRef = { engine: 'omp', scenario: 'question-multi' };
const SHELL_ERROR_REF: ScenarioRef = { engine: 'omp', scenario: 'shell-error' };
const STEER_REF: ScenarioRef = { engine: 'omp', scenario: 'steer' };
const RESUME_REF: ScenarioRef = { engine: 'omp', scenario: 'resume' };
const BACKGROUND_REF: ScenarioRef = { engine: 'omp', scenario: 'background' };
const COMPACT_REF: ScenarioRef = { engine: 'omp', scenario: 'compact' };
const QUESTION_CHOICE_FREE_TEXT_REF: ScenarioRef = {
  engine: 'omp',
  scenario: 'question-choice-free-text',
};

describe('omp 真实录制回放', () => {
  it('缺失夹具会让回放直接红，而不是空断言通过', () => {
    for (const ref of [
      BASIC_REF,
      EDIT_REF,
      QUESTION_REF,
      MULTI_REF,
      CANCEL_REF,
      SHELL_REF,
      SHELL_ERROR_REF,
      STEER_REF,
    ]) {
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
    assertOmpReplayInvariants(harness, 'omp/basic-turn', true);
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
    expect(String(endDetails?.resolvedPath).replace(/\\/g, '/')).toBe(
      join(env.cwd, 'WIRE_EDIT.txt').replace(/\\/g, '/'),
    );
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
      '<cwd>/WIRE_EDIT.txt',
    );
    const changes = await harness.driver.changes();
    expect(changes.map((change) => normalizePath(change.path, env))).toContain(
      '<cwd>/WIRE_EDIT.txt',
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
    // 19.1.0 起 RPC 宿主无条件提供 `ui.formDialog`，`ask` 工具改发整张 HTML `<form>`
    // （作答 `{data:{字段:值}}`）。断言必须按**入站 method** 分流，否则升级当天会把
    // 「协议换了形状」误报成适配器坏了。
    const askFrame = fake.inbound.find(
      (frame) => frame.type === 'extension_ui_request' && frame.method === 'ask',
    );
    const selectFrame = fake.inbound.find(
      (frame) => frame.type === 'extension_ui_request' && frame.method === 'select',
    );
    const formFrame = fake.inbound.find(
      (frame) => frame.type === 'extension_ui_request' && frame.method === 'form',
    );
    expect(askFrame !== undefined || selectFrame !== undefined || formFrame !== undefined).toBe(true);
    const outboundResponse = fake.outbound.find(
      (frame) => frame.type === 'extension_ui_response' && frame.id === questionUiId,
    );
    expect(outboundResponse).toBeTruthy();
    if (formFrame !== undefined) {
      // form 形态：一次性回 `{data}`，值是所选选项的**提交值**（不是卡面文案）。
      const data = (outboundResponse as { data?: Record<string, unknown> }).data;
      expect(data).toBeTruthy();
      expect(Object.values(data!)).toContain(firstOption);
      expect((outboundResponse as { answers?: unknown }).answers).toBeUndefined();
    } else if (askFrame !== undefined) {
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

  it('question-choice-free-text：原生提问自由文本端到端作答并完成回合', async () => {
    const mode = snapshotMode();
    assertRecordAllowed(mode);
    const env = makeEnv();
    const plan = buildReplayPlan(QUESTION_CHOICE_FREE_TEXT_REF, env);
    const harness = makeHarness(env, plan);
    await harness.start();
    const fake = harness.fake;

    const promptPromise = harness.driver.prompt('replay question-choice-free-text prompt');
    void promptPromise.catch(() => undefined);
    const question = await waitForPermission(harness, true);
    // 必须**收到帧之后**再判形态：19.1.0 起自由文本走 HTML `<form>`
    // （"Other" 是宿主自备的自由文本位，不再是一个显式选项）。
    const formSurface = fake.inbound.some(
      (frame) => frame.type === 'extension_ui_request' && frame.method === 'form',
    );
    expect(question.isQuestion).toBe(true);
    expect(question.allowFreeText).toBe(true);
    if (!formSurface) {
      expect(question.options.some((o) => o.optionId === 'Other (type your own)')).toBe(true);
    }
    harness.driver.answerPermission(question.requestId, undefined, 'WIRE_FREE_TEXT_ANSWER');
    await promptPromise;

    const questionRequests = eventsOf(harness.driver.events, 'permission.request').filter(
      (ev) => ev.isQuestion,
    );
    expect(questionRequests).toHaveLength(1);

    const uiResponses = fake.outbound.filter((frame) => frame.type === 'extension_ui_response');
    if (formSurface) {
      // 单字段表单：一次 `{data}` 把自由文本作为该字段的值提交。
      expect(uiResponses).toHaveLength(1);
      expect(JSON.stringify((uiResponses[0] as { data?: unknown }).data)).toContain(
        'WIRE_FREE_TEXT_ANSWER',
      );
    } else {
      expect(uiResponses).toHaveLength(2);
      expect(uiResponses[0]).toMatchObject({ value: 'Other (type your own)' });
      expect(uiResponses[1]).toMatchObject({ value: 'WIRE_FREE_TEXT_ANSWER' });
    }
    expect(fake.contractViolations).toEqual([]);
    expect(fake.replayErrors).toEqual([]);
    assertPromptCorrespondence(harness, plan);

    await settleAndDispose(harness);
    const ends = eventsOf(harness.driver.events, 'turn.ended');
    expect(ends).toHaveLength(1);
    expect(ends[0]!.stopReason).toBe('end_turn');
    expect(eventsOf(harness.driver.events, 'error')).toHaveLength(0);

    const askTool = harness.driver.messages.find(
      (message): message is Extract<UnifiedMessage, { kind: 'tool_call' }> =>
        message.kind === 'tool_call' && message.toolName === 'ask',
    );
    expect(askTool?.status).toBe('completed');

    const askMessage = harness.driver.messages.find(
      (message): message is Extract<UnifiedMessage, { kind: 'ask_user' }> =>
        message.kind === 'ask_user',
    );
    expect(askMessage).toBeTruthy();
    expect(askMessage!.allowFreeText).toBe(true);
    expect(askMessage!.answeredOptionId).toBe('__note__');
    expect(askMessage!.answeredNote).toBe('WIRE_FREE_TEXT_ANSWER');

    const actual = stableStringify(await buildRichSummary(harness, env));
    if (mode === 'refresh') writeExpected(QUESTION_CHOICE_FREE_TEXT_REF, actual);
    else if (mode !== 'eval') {
      expect(actual, 'question-choice-free-text 回放摘要与 expected.json 不一致').toBe(
        stableStringify(readExpected(QUESTION_CHOICE_FREE_TEXT_REF)),
      );
    }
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

  it('question-multi：两问逐张作答，每张卡各自回带（不串答）', async () => {
    const mode = snapshotMode();
    assertRecordAllowed(mode);
    const env = makeEnv();
    const plan = buildReplayPlan(MULTI_REF, env);
    const harness = makeHarness(env, plan);
    await harness.start();
    const fake = harness.fake;

    const promptPromise = harness.driver.prompt('replay question-multi prompt');
    void promptPromise.catch(() => undefined);
    const asked: string[] = [];
    const optionsUsed: string[] = [];
    for (let index = 0; index < 2; index += 1) {
      const question = await waitForPermissionAt(harness, index);
      expect(question.isQuestion).toBe(true);
      const optionId = question.options[0]?.optionId;
      expect(optionId, `第 ${index + 1} 问缺少可选项`).toBeTruthy();
      harness.driver.answerPermission(question.requestId, optionId);
      asked.push(question.requestId);
      optionsUsed.push(optionId!);
    }
    await promptPromise;
    // 两张卡必须是两次独立提问（同一个 requestId 只该答一次，否则就是串答/重复出卡）。
    expect(new Set(asked).size).toBe(2);

    for (const [index, requestId] of asked.entries()) {
      const response = fake.outbound.find(
        (frame) => frame.type === 'extension_ui_response' && frame.id === requestId.split('#')[0],
      );
      expect(response, `第 ${index + 1} 问缺少出站回执`).toBeTruthy();
    }
    assertPromptCorrespondence(harness, plan);

    await settleAndDispose(harness);
    const ends = eventsOf(harness.driver.events, 'turn.ended');
    expect(ends).toHaveLength(1);
    expect(ends[0]!.stopReason).toBe('end_turn');
    expect(eventsOf(harness.driver.events, 'error')).toHaveLength(0);

    const cards = harness.driver.messages.filter(
      (message): message is Extract<UnifiedMessage, { kind: 'ask_user' }> =>
        message.kind === 'ask_user',
    );
    expect(cards).toHaveLength(2);
    for (const [index, card] of cards.entries()) {
      // 核心不变量：每张卡带回自己的答案，不能张冠李戴。
      expect(card.answeredOptionId).toBe(optionsUsed[index]);
    }

    const actual = stableStringify(await buildRichSummary(harness, env));
    if (mode === 'refresh') writeExpected(MULTI_REF, actual);
    else if (mode !== 'eval') expect(actual, 'question-multi 回放摘要与 expected.json 不一致').toBe(stableStringify(readExpected(MULTI_REF)));
  });

  it('steer：在途注入发出真实 steer 帧（正文与录制逐字一致）', async () => {
    const mode = snapshotMode();
    assertRecordAllowed(mode);
    const env = makeEnv();
    const plan = buildReplayPlan(STEER_REF, env);
    const harness = makeHarness(env, plan);
    await harness.start();
    const fake = harness.fake;

    // steer 是**出站**帧（适配器→引擎），不在 fake.inbound 里：从录制 wire 里取。
    const recordedSteer = readWireFrames(STEER_REF)
      .filter(isEnvelope)
      .filter((item) => item.channel === 'rpc' && item.direction === 'out')
      .map((item) => item.payload)
      .find((payload) => payload.type === 'steer');
    const recordedMessage =
      typeof recordedSteer?.message === 'string' ? recordedSteer.message : undefined;
    expect(recordedMessage, '录制里缺少 steer 帧').toBeTruthy();

    const promptPromise = harness.driver.prompt('replay steer prompt');
    void promptPromise.catch(() => undefined);
    // 公开 steer：必须在回合进行中调用（这里紧跟 prompt，回合尚未收尾）。
    await expect(harness.driver.steer(recordedMessage!)).resolves.toBe(true);
    await promptPromise;

    // omp 的 steer 走 `transport.request`（不是 fire-and-forget 的 send），所以证据在 requests 里。
    const sentSteer = fake.requests.find((frame) => frame.type === 'steer');
    expect(sentSteer, '适配器没有发出 steer 请求').toBeTruthy();
    expect(sentSteer?.message).toBe(recordedMessage);

    await settleAndDispose(harness);
    const ends = eventsOf(harness.driver.events, 'turn.ended');
    expect(ends.length).toBeGreaterThanOrEqual(1);
    expect(eventsOf(harness.driver.events, 'error')).toHaveLength(0);

    const actual = stableStringify(await buildRichSummary(harness, env));
    if (mode === 'refresh') writeExpected(STEER_REF, actual);
    else if (mode !== 'eval') expect(actual, 'steer 回放摘要与 expected.json 不一致').toBe(stableStringify(readExpected(STEER_REF)));
  });

  it('background：异步子代理派发点亮后台台账（background.task.upsert）', async () => {
    const mode = snapshotMode();
    assertRecordAllowed(mode);
    const env = makeEnv();
    const plan = buildReplayPlan(BACKGROUND_REF, env);
    const harness = makeHarness(env, plan);
    await harness.start();

    // 录制里 `task` 工具被派发前有一次真实审批（异步子代理），必须按公开路径作答，
    // 否则回放会卡在扩展 UI 闸门上（第一版就因此 60s 超时）。
    const promptPromise = harness.driver.prompt('replay background prompt');
    void promptPromise.catch(() => undefined);
    const approval = await waitForPermissionAt(harness, 0);
    expect(approval.isQuestion).toBe(false);
    harness.driver.answerPermission(approval.requestId, approval.options[0]!.optionId);
    await promptPromise;
    assertPromptCorrespondence(harness, plan);
    const preDisposeEvents = [...harness.driver.events];
    await settleAndDispose(harness);

    const events = harness.driver.events;
    expect(eventsOf(events, 'error')).toHaveLength(0);
    const upserts = events.filter((event) => event.type === 'background.task.upsert');
    const statuses = events.filter(
      (event) => event.type === 'background.status' && event.alive > 0,
    );
    expect(
      upserts.length > 0 || statuses.length > 0,
      'background 场景没有点亮后台台账（无 task.upsert 也无 status{alive>0}）',
    ).toBe(true);
    if (mode === 'eval' || eventsOf(preDisposeEvents, 'turn.started').length > 1) {
      assertScenarioOutcome('background', {
        scenario: 'background',
        errors: 0,
        answerErrors: [],
        backgroundTasks: upserts.length + statuses.length,
        backgroundActive: upserts.length + statuses.length > 0 ? 1 : 0,
        lifecycleEvents: preDisposeEvents,
      }, env.cwd, 'omp');
    } else {
      expect(backgroundLifecycleProblems('dispatch-pending', preDisposeEvents)).toEqual([]);
    }

    const ends = eventsOf(events, 'turn.ended');
    expect(ends.length).toBeGreaterThanOrEqual(1);

    // 与其它场景同口径的摘要（真值锚进 expected.json）。
    const counts = new Map<string, number>();
    for (const event of events) counts.set(event.type, (counts.get(event.type) ?? 0) + 1);
    const summary = normalizeTokens({
      events: {
        counts: Object.fromEntries(
          ['turn.started', 'turn.ended', 'text.delta', 'thinking.delta', 'error', 'background.task.upsert'].map(
            (type) => [type, counts.get(type) ?? 0],
          ),
        ),
        endings: ends.map((event) => ({
          turnId: event.turnId,
          stopReason: event.stopReason,
          usage: digestUsage(event.usage),
        })),
      },
      messages: summarizeMessages(harness.driver.messages),
      remote: summarizeRemote(harness.driver.remoteMessages),
    });
    const actual = stableStringify(summary);
    assertOmpReplayInvariants(harness, 'omp/background', true);
    if (mode === 'refresh') writeExpected(BACKGROUND_REF, actual);
    else if (mode !== 'eval') {
      expect(actual, 'background 回放摘要与 expected.json 不一致').toBe(
        stableStringify(readExpected(BACKGROUND_REF)),
      );
    }
  });

  it('resume：第二段用会话文件续接（engineSessionId 仍是第一段的会话文件）', async () => {
    const mode = snapshotMode();
    assertRecordAllowed(mode);
    const meta = readMeta(RESUME_REF);
    expect(meta.phases).toHaveLength(2);

    // 第一段的会话文件路径（omp 的 engineSessionId 主锚）：从 phase 1 的
    // get_session_stats 响应里取，<sessionDir> 令牌按本次环境物化。
    const phase1Frames = readWireFrames(RESUME_REF).slice(0, meta.phases![0]!.frames);
    const sessionFileToken = (() => {
      for (const frame of phase1Frames) {
        if (!isEnvelope(frame) || frame.channel !== 'rpc' || frame.direction !== 'in') continue;
        const data = isRecord(frame.payload.data) ? frame.payload.data : undefined;
        const file = typeof data?.sessionFile === 'string' ? data.sessionFile : undefined;
        if (file) return file;
      }
      return undefined;
    })();
    expect(sessionFileToken, 'resume 录制缺少第一段的 sessionFile').toBeTruthy();

    const env = makeEnv();
    const resumePath = sessionFileToken!.replace('<sessionDir>', env.sessionDir);
    mkdirSync(env.sessionDir, { recursive: true });
    writeFileSync(resumePath, '{}\n', 'utf8');

    const plan = buildReplayPlan(RESUME_REF, env);
    const harness = makeHarness(env, plan, resumePath);
    const started = await harness.start();
    // 续接的会话文件必须就是第一段那个（不是新建会话目录）。
    expect(started.engineSessionId).toBe(resumePath);

    await harness.driver.prompt('replay resume prompt');
    assertPromptCorrespondence(harness, plan);
    await settleAndDispose(harness);
    const ends = eventsOf(harness.driver.events, 'turn.ended');
    expect(ends).toHaveLength(1);
    expect(eventsOf(harness.driver.events, 'error')).toHaveLength(0);

    // 与其它场景同口径的摘要比对：resume 的 expected 也是真值锚（台账要求三件套齐全）。
    const counts = new Map<string, number>();
    for (const event of harness.driver.events) counts.set(event.type, (counts.get(event.type) ?? 0) + 1);
    const summary = normalizeTokens({
      events: {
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
      },
      messages: summarizeMessages(harness.driver.messages),
      remote: summarizeRemote(harness.driver.remoteMessages),
    });
    const actual = stableStringify(summary);
    assertOmpReplayInvariants(harness, 'omp/resume', true);
    if (mode === 'refresh') writeExpected(RESUME_REF, actual);
    else if (mode !== 'eval') {
      expect(actual, 'resume 回放摘要与 expected.json 不一致').toBe(stableStringify(readExpected(RESUME_REF)));
    }
  });

  it('shell-error：失败命令回放出非 completed 的命令卡（错误分支不丢）', async () => {
    const mode = snapshotMode();
    assertRecordAllowed(mode);
    const env = makeEnv();
    const plan = buildReplayPlan(SHELL_ERROR_REF, env);
    const harness = makeHarness(env, plan);
    await harness.start();

    const promptPromise = harness.driver.prompt('replay shell-error prompt');
    void promptPromise.catch(() => undefined);
    const approval = await waitForPermissionAt(harness, 0);
    expect(approval.isQuestion).toBe(false);
    harness.driver.answerPermission(approval.requestId, approval.options[0]!.optionId);
    await promptPromise;
    expect(eventsOf(harness.driver.events, 'permission.request')).toHaveLength(1);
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
    expect(bashCard, '未找到失败命令的 bash 卡').toBeTruthy();
    // 核心不变量：失败命令的卡不能显示成 completed（否则 UI 会把失败当成功）。
    expect(bashCard!.status).not.toBe('completed');
    expect(bashCard!.toolKind).toBe('execute');

    const actual = stableStringify(await buildRichSummary(harness, env));
    if (mode === 'refresh') writeExpected(SHELL_ERROR_REF, actual);
    else if (mode !== 'eval') expect(actual, 'shell-error 回放摘要与 expected.json 不一致').toBe(stableStringify(readExpected(SHELL_ERROR_REF)));
  });

  it('shell：真实 bash 审批回放出 execute 卡，逐项审批回执原样回传', async () => {
    const mode = snapshotMode();
    assertRecordAllowed(mode);
    const env = makeEnv();
    const plan = buildReplayPlan(SHELL_REF, env);
    const harness = makeHarness(env, plan);
    await harness.start();
    const fake = harness.fake;

    const promptPromise = harness.driver.prompt('replay shell prompt');
    void promptPromise.catch(() => undefined);

    // 按录制实际审批次数推进闸门（18.18.6 会先探测再执行=2次，18.20.3 直接执行=1次）。
    const expectedApprovals = plan.interactions?.length ?? 0;
    expect(expectedApprovals).toBeGreaterThanOrEqual(1);
    const answered: string[] = [];
    for (let index = 0; index < expectedApprovals; index += 1) {
      const approval = await waitForPermissionAt(harness, index);
      expect(approval.isQuestion).toBe(false);
      expect(approval.options.map((option) => option.optionId)).toEqual([
        'Approve',
        'Approve bash for this session',
        'Deny',
      ]);
      harness.driver.answerPermission(approval.requestId, approval.options[0]!.optionId);
      answered.push(approval.requestId);
    }
    await promptPromise;

    expect(eventsOf(harness.driver.events, 'permission.request')).toHaveLength(expectedApprovals);
    for (const requestId of answered) {
      expect(
        fake.outbound.find(
          (frame) => frame.type === 'extension_ui_response' && frame.id === requestId,
        ),
      ).toMatchObject({ value: 'Approve' });
    }
    assertPromptCorrespondence(harness, plan);

    await settleAndDispose(harness);
    const ends = eventsOf(harness.driver.events, 'turn.ended');
    expect(ends).toHaveLength(1);
    expect(ends[0]!.stopReason).toBe('end_turn');
    expect(eventsOf(harness.driver.events, 'error')).toHaveLength(0);

    const bashCards = harness.driver.messages.filter(
      (message): message is Extract<UnifiedMessage, { kind: 'tool_call' }> =>
        message.kind === 'tool_call' && message.toolName === 'bash',
    );
    expect(bashCards.length).toBeGreaterThan(0);
    for (const card of bashCards) {
      expect(card.status).toBe('completed');
      // 终态整卡不得把开卡声明的 kind 弄丢（P2 内核回归锚点）。
      expect(card.toolKind).toBe('execute');
    }

    const actual = stableStringify(await buildRichSummary(harness, env));
    if (mode === 'refresh') writeExpected(SHELL_REF, actual);
    else if (mode !== 'eval') expect(actual, 'shell 回放摘要与 expected.json 不一致').toBe(stableStringify(readExpected(SHELL_REF)));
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
    //
    // 一次回合里模型**可能派发多次 task**（实测 19.1.0 会出现两次，每次一条审批）——
    // 每张审批都必须应答，否则整局会停在挂起审批上、回合永不收口。所以这里逐条应答
    // 直到回合收口，而不是把「只有一次审批」钉进断言（契约 598：不钉模型行为字面量）。
    let promptSettled = false;
    void promptPromise.then(
      () => {
        promptSettled = true;
      },
      () => {
        promptSettled = true;
      },
    );
    const answeredApprovals: Array<{ requestId: string; optionId: string }> = [];
    for (let index = 0; index < MAX_REPLAY_APPROVALS && !promptSettled; index += 1) {
      const next = await waitForApprovalOrSettled(harness, index, () => promptSettled);
      if (next === undefined) break;
      harness.driver.answerPermission(next.requestId, next.optionId);
      answeredApprovals.push(next);
    }
    await promptPromise;
    expect(answeredApprovals.length, 'subagent 录制里应当至少有一次 task 审批').toBeGreaterThan(0);

    const firstApproval = answeredApprovals[0]!;
    const firstOption = firstApproval.optionId;
    const outboundResponse = fake.outbound.find(
      (frame) => frame.type === 'extension_ui_response' && frame.id === firstApproval.requestId,
    );
    expect(outboundResponse).toMatchObject({ value: firstOption });
    // 每一次被应答的审批都必须真的发出出站回执（不得有一条沉默挂起）。
    for (const answered of answeredApprovals) {
      expect(
        fake.outbound.find(
          (frame) => frame.type === 'extension_ui_response' && frame.id === answered.requestId,
        ),
        `审批 ${answered.requestId} 缺少出站回执`,
      ).toBeTruthy();
    }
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
    // 回合数由「模型派发了几次 task」决定，不是协议不变量：只要求至少收口一次，
    // 且**最后一次**是正常 end_turn（没有卡在 cancelled/error 上）。
    expect(ends.length).toBeGreaterThanOrEqual(1);
    expect(ends[ends.length - 1]!.stopReason).toBe('end_turn');

    // 录制里模型可能先派发一次失败的 task 再重试成功（19.1.0 实测两次 task，
    // 第一条 isError:true）。子代理场景的语义不变量是「至少有一张 task 卡走到 completed」，
    // 不是「第一张 task 卡一定成功」—— 后者是模型重试行为的字面量。
    const taskCards = harness.driver.messages.filter(
      (message): message is Extract<UnifiedMessage, { kind: 'tool_call' }> =>
        message.kind === 'tool_call' && message.toolName === 'task',
    );
    expect(taskCards.length, '未找到 task 子代理卡').toBeGreaterThan(0);
    const taskCard = taskCards.find((card) => card.status === 'completed');
    expect(taskCard, '未找到走到 completed 的 task 子代理卡').toBeTruthy();
    expect(taskCard!.content?.taskPrompt).toMatch(/^<text:length=\d+>$/);
    expect(taskCard!.content?.subagent?.model).toBeTruthy();
    expect(taskCard!.content?.subagent?.modelSource).toBe('engine');
    const lifecycleAgent = fake.inbound
      .map((frame) =>
        frame.type === 'subagent_lifecycle' && isRecord(frame.payload) ? frame.payload.agent : undefined,
      )
      .find((agent): agent is string => typeof agent === 'string' && agent.length > 0);
    expect(lifecycleAgent).toBeTruthy();
    expect(taskCard!.content?.subagent?.agentType).toBe(lifecycleAgent);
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


  it('compact：长历史回合后公开 compact()，压缩卡成对收口且后台回合收尾', async () => {
    const mode = snapshotMode();
    assertRecordAllowed(mode);
    const env = makeEnv();
    const plan = buildReplayPlan(COMPACT_REF, env);
    const harness = makeHarness(env, plan);
    await harness.start();
    const fake = harness.fake;

    await harness.driver.prompt('replay compact prompt (recorded with ~70k token history)');
    await harness.driver.compact();

    const compactRequest = fake.requests.find((request) => request.type === 'compact');
    expect(compactRequest, 'compact 没有发出 RPC 请求').toBeTruthy();
    await settleAndDispose(harness);

    // 压缩卡必须**成对**：in_progress 开卡 → 终态收卡（只开不收 = 卡永久转圈）。
    const cards = eventsOf(harness.driver.events, 'tool.upsert') as Array<{
      toolKind?: string;
      status?: string;
    }>;
    const compactCards = cards.filter((card) => card.toolKind === 'compact');
    expect(compactCards.length, 'compact 没有产出压缩卡').toBeGreaterThan(0);
    expect(compactCards.at(-1)?.status, '压缩卡未收口').toBe('completed');

    // 压缩回合以 background 收尾（与用户新回合区分）。
    const ends = eventsOf(harness.driver.events, 'turn.ended');
    expect(ends.at(-1)?.stopReason).toBe('background');
    expect(eventsOf(harness.driver.events, 'error')).toHaveLength(0);
    expect(harness.driver.finalize().openTurns).toEqual([]);

    const actual = stableStringify(await buildRichSummary(harness, env));
    if (mode === 'refresh') writeExpected(COMPACT_REF, actual);
    else if (mode !== 'eval') expect(actual, 'compact 回放摘要与 expected.json 不一致').toBe(stableStringify(readExpected(COMPACT_REF)));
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

/**
 * 动态读取录制 wire.jsonl，按真实回合边界（prompt/agent_start → prompt_result/session_settled）
 * 累加每个回合内唯一 assistant `message_end` 的正有限 `message.duration`（按 responseId →
 * messageId → timestamp 去重；契约 598：钉语义不变量，不钉字面量）。
 */
function sumUniqueMessageEndDurationsByTurn(ref: ScenarioRef): number[] {
  const meta = readMeta(ref);
  const allFrames = readWireFrames(ref);
  const frames =
    ref.scenario === 'resume' && meta.phases?.length === 2
      ? allFrames.slice(meta.phases[0]!.frames)
      : allFrames;
  const envelopes = frames.filter(isEnvelope).filter((item) => item.channel === 'rpc');

  const turnSums: number[] = [];
  let inTurn = false;
  let sum = 0;
  let seenKeys = new Set<string>();
  let fallbackIndex = 0;

  const closeTurn = (): void => {
    if (!inTurn) return;
    turnSums.push(sum);
    inTurn = false;
    sum = 0;
    seenKeys = new Set<string>();
    fallbackIndex = 0;
  };

  for (const env of envelopes) {
    const p = env.payload;
    if (env.direction === 'out' && (p.type === 'prompt' || p.type === 'compact')) {
      inTurn = true;
      continue;
    }
    if (env.direction !== 'in') continue;
    if (p.type === 'agent_start' || p.type === 'manual_compaction_start') {
      inTurn = true;
      continue;
    }
    if (p.type === 'message_end' && isRecord(p.message) && p.message.role === 'assistant') {
      if (!inTurn) inTurn = true;
      const msg = p.message;
      const responseId =
        typeof msg.responseId === 'string' && msg.responseId.length > 0 ? msg.responseId : undefined;
      const messageId =
        (typeof p.messageId === 'string' && p.messageId.length > 0 ? p.messageId : undefined) ??
        (typeof msg.id === 'string' && msg.id.length > 0 ? msg.id : undefined);
      const ts =
        typeof msg.timestamp === 'number' && Number.isFinite(msg.timestamp)
          ? String(msg.timestamp)
          : undefined;
      const dedupeKey = responseId
        ? `resp:${responseId}`
        : messageId
          ? `msg:${messageId}`
          : ts
            ? `ts:${ts}`
            : `idx:${fallbackIndex++}`;
      if (!seenKeys.has(dedupeKey)) {
        seenKeys.add(dedupeKey);
        const dur = msg.duration;
        if (typeof dur === 'number' && Number.isFinite(dur) && dur > 0) {
          sum += dur;
        }
      }
      continue;
    }
    if (p.type === 'prompt_result' || p.type === 'session_settled' || p.type === 'manual_compaction_end') {
      closeTurn();
    }
  }
  if (inTurn) closeTurn();
  return turnSums;
}

describe('omp G4 / 契约 598：apiDurationMs 动态求和语义不变量', () => {
  const scenarios: Array<{
    name: string;
    ref: ScenarioRef;
    drive: (harness: OmpTestHarness, plan: ReplayPlanInfo) => Promise<void>;
  }> = [
    {
      name: 'basic-turn（单步基准）',
      ref: BASIC_REF,
      drive: async (harness) => {
        await harness.driver.prompt('replay basic duration invariant');
      },
    },
    {
      name: 'approval（多步审批）',
      ref: APPROVAL_REF,
      drive: async (harness) => {
        const promptPromise = harness.driver.prompt('replay approval duration invariant');
        void promptPromise.catch(() => undefined);
        const approval = await waitForPermission(harness, false);
        const sessionOption = approval.options.find((option) => option.kind === 'allow_session');
        harness.driver.answerPermission(approval.requestId, sessionOption!.optionId);
        await promptPromise;
      },
    },
    {
      name: 'shell（多步命令审批）',
      ref: SHELL_REF,
      drive: async (harness, plan) => {
        const promptPromise = harness.driver.prompt('replay shell duration invariant');
        void promptPromise.catch(() => undefined);
        const expectedApprovals = plan.interactions?.length ?? 0;
        for (let index = 0; index < expectedApprovals; index += 1) {
          const approval = await waitForPermissionAt(harness, index);
          harness.driver.answerPermission(approval.requestId, approval.options[0]!.optionId);
        }
        await promptPromise;
      },
    },
    {
      name: 'question-multi（多步连续提问）',
      ref: MULTI_REF,
      drive: async (harness) => {
        const promptPromise = harness.driver.prompt('replay multi-question duration invariant');
        void promptPromise.catch(() => undefined);
        for (let index = 0; index < 2; index += 1) {
          const question = await waitForPermissionAt(harness, index);
          harness.driver.answerPermission(question.requestId, question.options[0]!.optionId);
        }
        await promptPromise;
      },
    },
    {
      name: 'steer（在途注入多步）',
      ref: STEER_REF,
      drive: async (harness) => {
        const recordedSteer = readWireFrames(STEER_REF)
          .filter(isEnvelope)
          .filter((item) => item.channel === 'rpc' && item.direction === 'out')
          .map((item) => item.payload)
          .find((payload) => payload.type === 'steer');
        const recordedMessage =
          typeof recordedSteer?.message === 'string' ? recordedSteer.message : '';
        const promptPromise = harness.driver.prompt('replay steer duration invariant');
        void promptPromise.catch(() => undefined);
        await harness.driver.steer(recordedMessage);
        await promptPromise;
      },
    },
    {
      name: 'subagent（多步子代理调用）',
      ref: SUBAGENT_REF,
      drive: async (harness) => {
        const promptPromise = harness.driver.prompt('replay subagent duration invariant');
        void promptPromise.catch(() => undefined);
        let promptSettled = false;
        void promptPromise.then(
          () => {
            promptSettled = true;
          },
          () => {
            promptSettled = true;
          },
        );
        for (let index = 0; index < MAX_REPLAY_APPROVALS && !promptSettled; index += 1) {
          const next = await waitForApprovalOrSettled(harness, index, () => promptSettled);
          if (next === undefined) break;
          harness.driver.answerPermission(next.requestId, next.optionId);
        }
        await promptPromise;
      },
    },
    {
      name: 'background（宿主多步 + 后台自发回合）',
      ref: BACKGROUND_REF,
      drive: async (harness) => {
        const promptPromise = harness.driver.prompt('replay background duration invariant');
        void promptPromise.catch(() => undefined);
        const approval = await waitForPermissionAt(harness, 0);
        harness.driver.answerPermission(approval.requestId, approval.options[0]!.optionId);
        await promptPromise;
      },
    },
  ];

  it.each(scenarios)(
    '$name：turn.ended.apiDurationMs 必须等于 wire 唯一 message_end.duration 之和',
    async ({ ref, drive }) => {
      const expectedByTurn = sumUniqueMessageEndDurationsByTurn(ref);
      expect(expectedByTurn.some((ms) => ms > 0)).toBe(true);

      const env = makeEnv();
      const plan = buildReplayPlan(ref, env);
      const harness = makeHarness(env, plan);
      await harness.start();
      const midTurnSnapshots: Array<ReturnType<typeof harness.adapter.snapshotInFlightUsage>> = [];
      const unsubMid = harness.eventSource.subscribe((ev) => {
        if (ev.type === 'permission.request' || ev.type === 'tool.upsert') {
          const snap = harness.adapter.snapshotInFlightUsage();
          if (snap) midTurnSnapshots.push(snap);
        }
      });
      await drive(harness, plan);
      unsubMid();
      await settleAndDispose(harness);

      const posMid = midTurnSnapshots.filter((s) => s != null && s.outputTokens > 0);
      if (
        ref.scenario === 'approval' ||
        ref.scenario === 'shell' ||
        ref.scenario === 'question-multi' ||
        ref.scenario === 'subagent' ||
        ref.scenario === 'background'
      ) {
        expect(posMid.length, `${ref.scenario} 多步工具回合必须采集到至少 1 份正输出在途 snapshot`).toBeGreaterThan(0);
      }
      for (const snap of posMid) {
        expect(
          (snap!.mainGenMs ?? 0) + (snap!.subagentGenMs ?? 0),
          `${ref.scenario} 在途 snapshot outputTokens > 0 时生成耗时必须 > 0`,
        ).toBeGreaterThan(0);
      }

      const ends = eventsOf(harness.driver.events, 'turn.ended');
      expect(ends, `${ref.scenario}: turn.ended 数量与 wire 回合段不一致`).toHaveLength(
        expectedByTurn.length,
      );
      for (let i = 0; i < expectedByTurn.length; i += 1) {
        const expectedSum = expectedByTurn[i]!;
        if (expectedSum > 0) {
          expect(
            ends[i]!.apiDurationMs,
            `${ref.scenario} turn[${i}] apiDurationMs 应等于唯一 message_end.duration 之和`,
          ).toBeCloseTo(expectedSum, 3);
        }
      }
    },
  );
});
