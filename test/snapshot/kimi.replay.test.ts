/**
 * kimi 真实录制回放 ——
 * 用真实 `KimiKapAdapter` 公开 start/prompt/dispose 回放 KAP 1.0 Conversation v1（2.7.2）录制 wire，而不是只跑纯归一化。
 *
 * 回放方式：
 *   · Fake KAP 从录制 HTTP 响应恢复 `sessionId` / `promptId`，并按 method+path
 *     原样返回录制 status/body；公开 driver 仍是真实 fetch/ws + `EngineTestDriver`。
 *   · 真实 WS 客户端完成自己的 `subscribe` → `response` 握手，
 *     录制里的握手/控制应答/心跳帧（response/ping/server_hello/ack）被跳过，避免干扰真实握手。
 *   · 其余 `channel:ws,direction:in` 帧按录制顺序广播。脱敏把文本替换成 `<text:length=N>` 占位后，
 *     `item.delta` 片段不再与 `item.ended` 完整串满足前缀重合，故经 `sanitizeRecordedKimiConvFrame`
 *     丢弃 `item.delta` 并清空 `item.started` 的局部文本前缀，由 `item.ended` 投递完整占位正文。
 *     不恢复、不猜测原文；recorded vs replayed 的 wire 形状都写入 expected 供审计。
 *   · edit 把录制里的 `<cwd>` 占位映射到临时 cwd（路径结构断言用）。
 *   · question 在 pending interaction 处暂停广播，公开 `answerPermission` 自动
 *     作答（选项从录制 ended response 的答案 label 反推），再继续广播。
 *   · cancel 在录制 `:abort` 请求位置暂停广播，公开 `cancel()` 触发真实 abort，
 *     再回放 cancelled 终态。
 *
 * expected.json 只保留人工检查过的结构化事件/消息摘要与 wire 形状；时间、随机 id、
 * 模型自然语言一律剔除。夹具文本本身是脱敏 `<text:length=N>` 占位，按占位断言。
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, ToolCallContent, UnifiedMessage } from '@shared/types';

import {
  FakeKapServer,
  sanitizeRecordedKimiConvFrame,
  startKimiPublicPipeline,
  waitUntil,
  withDeadline,
  type FakeKapRecordedHttp,
  type FakeKapRequest,
  type KimiPublicPipeline,
} from '../helpers/engineCompatibility/kimiDriver';
import {
  assertScenarioOutcome,
  bindScenarioAnswerer,
  createScenarioObserver,
} from '../../scripts/engine-recorders/observer.mjs';
import {
  assertRecordAllowed,
  assertBuildStreamProjection,
  listScenarios,
  normalizeTokens,
  readExpected,
  readMeta,
  readWireFrames,
  snapshotMode,
  writeExpected,
  stableStringify,
  type ScenarioRef,
} from './replay';
import { assertNoOrphanEcho, assertTurnStatsOwnership } from './streamShape';

const ENGINE = 'kimi';
const SCENARIOS = [
  'basic-turn',
  'edit',
  'question',
  'question-multi',
  'cancel',
  'approval',
  'shell',
  'shell-error',
  'plan',
  'steer',
  'resume',
  'compact',
  'background',
  'subagent',
  'question-background',
] as const;
type ScenarioName = (typeof SCENARIOS)[number];

const REF_OF = (scenario: ScenarioName): ScenarioRef => ({ engine: ENGINE, scenario });

type Json = Record<string, unknown>;

const state = vi.hoisted(() => ({ dir: '' }));
const logState = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('../../../src/main/log/logger', () => ({
  log: logState,
  logDir: () => state.dir,
  writeRendererLogs: vi.fn(),
  writeMobileLogs: vi.fn(),
  setLogRetentionDays: vi.fn(),
  sweepOldShards: vi.fn(),
  initLogger: vi.fn(),
}));

const dirs: string[] = [];
const rigs: KimiPublicPipeline[] = [];

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'cs-kimi-replay-'));
  // compatAudit 的 logDirReady 是模块级单例；每个用例换 userData 后目录需存在。
  mkdirSync(join(state.dir, 'logs'), { recursive: true });
  dirs.push(state.dir);
});

afterEach(async () => {
  for (const rig of rigs.splice(0)) await rig.teardown();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function asRecord(value: unknown): Json | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Json)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function replaceCwdValue(value: unknown, cwd: string): unknown {
  if (typeof value === 'string') return value.split('<cwd>').join(cwd);
  if (Array.isArray(value)) return value.map((item) => replaceCwdValue(item, cwd));
  if (value && typeof value === 'object') {
    const out: Json = {};
    for (const [key, item] of Object.entries(value)) out[key] = replaceCwdValue(item, cwd);
    return out;
  }
  return value;
}

/** 录制是 out/in 成对出现的 HTTP 请求；按 URL 配对（并发请求时 out 可能连续出现）。 */
function pairHttpResponses(frames: readonly unknown[]): FakeKapRecordedHttp[] {
  const out: FakeKapRecordedHttp[] = [];
  const pending: { method: string; path: string; url: string }[] = [];
  for (const raw of frames) {
    const envelope = asRecord(raw);
    const payload = asRecord(envelope?.payload);
    if (!envelope || !payload) continue;
    if (envelope.channel === 'http' && envelope.direction === 'out') {
      const url = asString(payload.url);
      if (!url) continue;
      pending.push({
        method: String(payload.method ?? 'GET'),
        path: new URL(url).pathname,
        url,
      });
      continue;
    }
    if (envelope.channel !== 'http' || envelope.direction !== 'in') continue;
    const url = asString(payload.url);
    if (!url) continue;
    const index = pending.findIndex((entry) => entry.url === url);
    const matched = index >= 0 ? pending.splice(index, 1)[0] : undefined;
    if (!matched) continue;
    out.push({
      method: matched.method,
      path: matched.path,
      status: Number(payload.status ?? 0),
      body: payload.body,
    });
  }
  return out;
}

function isReplayWsIn(envelope: Json): boolean {
  const payload = asRecord(envelope.payload);
  if (envelope.channel !== 'ws' || envelope.direction !== 'in' || !payload) return false;
  const type = String(payload.type ?? '');
  return type !== 'response' && type !== 'ping' && type !== 'server_hello' && type !== 'ack';
}

function wsInFrames(frames: readonly unknown[]): Json[] {
  return frames
    .map(asRecord)
    .filter((envelope): envelope is Json => envelope !== undefined && isReplayWsIn(envelope))
    .map((envelope) => asRecord(envelope.payload))
    .filter((payload): payload is Json => payload !== undefined);
}

function itemTypesOfFrame(frame: Json): string[] {
  if (frame.type === 'item.started' || frame.type === 'item.ended') {
    const item = asRecord(frame.item);
    return typeof item?.type === 'string' ? [item.type] : [];
  }
  if (frame.type === 'turns' && Array.isArray(frame.turns)) {
    const out: string[] = [];
    for (const rawTurn of frame.turns) {
      const turn = asRecord(rawTurn);
      if (!Array.isArray(turn?.items)) continue;
      for (const rawItem of turn.items) {
        const item = asRecord(rawItem);
        if (typeof item?.type === 'string') out.push(item.type);
      }
    }
    return out;
  }
  return [];
}

function prepareReplayFrames(frames: readonly unknown[], cwd: string): Json[] {
  return wsInFrames(frames)
    .map((frame) => asRecord(replaceCwdValue(frame, cwd)) ?? frame)
    .map(sanitizeRecordedKimiConvFrame)
    .filter((frame): frame is Json => frame !== undefined);
}

function answerKeyPseudonym(key: string): string {
  return `<q:${createHash('sha256').update(key).digest('hex').slice(0, 12)}>`;
}

interface QuestionAnswer {
  interactionId: string;
  requestId: string;
  questionId: string;
  optionId: string;
  optionIds: string[];
  recordedOptionId?: string;
}

function recoverQuestion(frames: readonly unknown[]): QuestionAnswer | undefined {
  let pending: Json | undefined;
  let ended: Json | undefined;
  for (const raw of frames) {
    const envelope = asRecord(raw);
    const payload = asRecord(envelope?.payload);
    if (envelope?.channel !== 'ws' || envelope.direction !== 'in' || !payload) continue;
    if (payload.type !== 'interaction' || payload.kind !== 'question') continue;
    if (payload.status === 'pending' && !pending) pending = payload;
    if (payload.status === 'ended') ended = payload;
  }
  if (!pending) return undefined;
  const interactionId = asString(pending.interaction_id);
  const request = asRecord(pending.request);
  const questions = Array.isArray(request?.questions) ? request.questions : [];
  const question = asRecord(questions[0]);
  const questionId = asString(question?.id);
  if (!interactionId || !questionId) return undefined;
  const rawOptions = Array.isArray(question?.options) ? question.options : [];
  const options = rawOptions.map(asRecord).filter((option): option is Json => option !== undefined);
  const optionIds = options.map((option) => String(option.id ?? '')).filter(Boolean);
  if (optionIds.length === 0) return undefined;

  // 录制 ended response 的 answers 值是被选中的 label 占位；按 label 反推 option id。
  const response = asRecord(ended?.response);
  const answers = asRecord(response?.answers);
  const selectedLabel = answers ? Object.values(answers)[0] : undefined;
  const selected = options.find((option) => option.label === selectedLabel);

  // 录制 answer POST 的 option_id 也被脱敏；用它的声明长度做一致性校验。
  let recordedOptionId: string | undefined;
  for (const raw of frames) {
    const envelope = asRecord(raw);
    const payload = asRecord(envelope?.payload);
    if (envelope?.channel !== 'http' || envelope.direction !== 'out' || !payload) continue;
    const url = asString(payload.url);
    if (!url || !url.endsWith(`/interactions/${interactionId}`)) continue;
    const body = asRecord(payload.body);
    const answerMap = asRecord(body?.answers);
    const answer = asRecord(
      answerMap?.[questionId] ??
        answerMap?.[answerKeyPseudonym(questionId)] ??
        Object.values(answerMap ?? {})[0],
    );
    recordedOptionId = asString(answer?.option_id);
  }

  const optionId = asString(selected?.id) ?? optionIds[0]!;
  return {
    interactionId,
    requestId: `${interactionId}#0`,
    questionId,
    optionId,
    optionIds,
    ...(recordedOptionId === undefined ? {} : { recordedOptionId }),
  };
}

interface MultiQuestionStep {
  requestId: string;
  optionId: string;
}

interface MultiQuestionAnswer {
  interactionId: string;
  steps: MultiQuestionStep[];
}

/** 多问流：同一个 interaction 里 ≥2 个子问题，逐问出卡、逐问作答，末题才 POST。 */
function recoverQuestions(frames: readonly unknown[]): MultiQuestionAnswer | undefined {
  let pending: Json | undefined;
  let ended: Json | undefined;
  for (const raw of frames) {
    const envelope = asRecord(raw);
    const payload = asRecord(envelope?.payload);
    if (envelope?.channel !== 'ws' || envelope.direction !== 'in' || !payload) continue;
    if (payload.type !== 'interaction' || payload.kind !== 'question') continue;
    if (payload.status === 'pending' && !pending) pending = payload;
    if (payload.status === 'ended') ended = payload;
  }
  if (!pending) return undefined;
  const interactionId = asString(pending.interaction_id);
  const items = Array.isArray(asRecord(pending.request)?.questions)
    ? (asRecord(pending.request)?.questions as unknown[])
    : [];
  if (!interactionId || items.length < 2) return undefined;
  const answers = asRecord(asRecord(ended?.response)?.answers);
  const steps: MultiQuestionStep[] = [];
  for (const [idx, raw] of items.entries()) {
    const item = asRecord(raw);
    const id = asString(item?.id);
    const options = Array.isArray(item?.options)
      ? item!.options.map(asRecord).filter((option): option is Json => option !== undefined)
      : [];
    const optionIds = options.map((option) => asString(option.id)).filter((id): id is string => !!id);
    const recordedLabel =
      id === undefined
        ? undefined
        : (answers?.[id] ?? answers?.[answerKeyPseudonym(id)] ?? Object.values(answers ?? {})[idx]);
    const matched = options.find((option) => option.label === recordedLabel);
    const optionId = asString(matched?.id) ?? optionIds[0];
    if (optionId === undefined) return undefined;
    steps.push({ requestId: `${interactionId}#${idx}`, optionId });
  }
  return { interactionId, steps };
}

interface BackgroundQuestionStep {
  interactionId: string;
  requestId: string;
  toolCallId: string;
  optionId: string;
}

interface QuestionBackgroundRecording {
  /**
   * `true` = 真机录制件，**恰好一张**后台提问卡；`false` = 合成事故件，Order A/B 两张。
   * 回放分支与断言都按它分叉：单卡件绝不允许被补出第二张卡或第二次作答 POST。
   */
  singleBackground: boolean;
  a: BackgroundQuestionStep;
  /** 合成件的第二张卡（Order B）；单卡真机件必须为 undefined。 */
  b?: BackgroundQuestionStep;
  /** 与后台卡同帧流出现的前台审批（非提问）：pending 到达即答，不进入后台延迟检查点。 */
  foregroundApprovals: ApprovalAnswer[];
  /** 夹具里的 `turn.ended` 条数：真机单卡件作答后会起后续回合（2），合成件只有 1。 */
  turnEndCount: number;
}

/**
 * 后台提问夹具恢复：
 *   · 合成事故件 —— 两个后台非阻塞提问，Order A（interaction pending → tool_call ended）
 *     与 Order B（tool_call ended → interaction pending），且服务端各重推一次 pending。
 *   · 真机录制件 —— 恰好一张后台提问卡，同样含一次服务端重推；期间可能夹**前台审批**
 *     （真机提示词会跑 Bash），那类卡必须即时作答，不算第二张后台卡。
 * 选项 id 直接从待答帧读取，不猜标签；多出第三张卡一律判为不支持（返回 undefined），
 * 绝不在回放里替录制补卡。
 */
function recoverQuestionBackground(
  frames: readonly unknown[],
): QuestionBackgroundRecording | undefined {
  const pending = new Map<string, Json[]>();
  for (const raw of frames) {
    const envelope = asRecord(raw);
    const payload = asRecord(envelope?.payload);
    if (envelope?.channel !== 'ws' || envelope.direction !== 'in' || !payload) continue;
    if (payload.type !== 'interaction' || payload.kind !== 'question' || payload.status !== 'pending') continue;
    const interactionId = asString(payload.interaction_id);
    if (!interactionId) continue;
    const list = pending.get(interactionId) ?? [];
    list.push(payload);
    pending.set(interactionId, list);
  }
  const flows = [...pending.entries()];
  const toStep = ([interactionId, payloads]: [string, Json[]]): BackgroundQuestionStep | undefined => {
    const first = payloads[0];
    const request = asRecord(first?.request);
    const questions = Array.isArray(request?.questions) ? request.questions : [];
    const question = asRecord(questions[0]);
    const options = Array.isArray(question?.options) ? question.options : [];
    const optionId = asString(asRecord(options[0])?.id);
    const toolCallId = asString(first?.tool_call_id);
    if (!optionId || !toolCallId) return undefined;
    // 服务端重推同一 pending 是事故形状的一部分：少于两次就不算「各重推一次」。
    if (payloads.length < 2) return undefined;
    return {
      interactionId,
      requestId: `${interactionId}#0`,
      toolCallId,
      optionId,
    };
  };
  const turnEndCount = frames.filter((raw) => {
    const envelope = asRecord(raw);
    const payload = asRecord(envelope?.payload);
    return envelope?.channel === 'ws' && envelope.direction === 'in' && payload?.type === 'turn.ended';
  }).length;
  const foregroundApprovals = recoverApprovals(frames);

  if (flows.length === 2) {
    const [firstEntry, secondEntry] = flows;
    if (!firstEntry || !secondEntry) return undefined;
    const a = toStep(firstEntry);
    const b = toStep(secondEntry);
    // 两张卡必须有各自的 interaction / tool_call：同一个 id 再推一次只是重推，不是第二张。
    if (!a || !b || a.interactionId === b.interactionId || a.toolCallId === b.toolCallId) return undefined;
    return { singleBackground: false, a, b, foregroundApprovals, turnEndCount };
  }
  if (flows.length === 1) {
    const only = flows[0];
    if (!only) return undefined;
    const a = toStep(only);
    if (!a) return undefined;
    return { singleBackground: true, a, foregroundApprovals, turnEndCount };
  }
  return undefined;
}

interface ApprovalAnswer {
  interactionId: string;
  requestId: string;
  toolName?: string;
  toolCallId?: string;
  optionId: string;
  recordedDecision?: string;
}

/**
 * 从 pending/ended interaction 恢复**全部**审批身份；选项本身由适配器定义（不在 wire 里）。
 * 按 pending 首次出现顺序返回：同一 interaction 的重推只算一条。
 */
function recoverApprovals(frames: readonly unknown[]): ApprovalAnswer[] {
  const pending = new Map<string, Json>();
  const ended = new Map<string, Json>();
  const order: string[] = [];
  for (const raw of frames) {
    const envelope = asRecord(raw);
    const payload = asRecord(envelope?.payload);
    if (envelope?.channel !== 'ws' || envelope.direction !== 'in' || !payload) continue;
    if (payload.type !== 'interaction' || payload.kind !== 'approval') continue;
    const interactionId = asString(payload.interaction_id);
    if (!interactionId) continue;
    if (payload.status === 'pending') {
      if (!pending.has(interactionId)) order.push(interactionId);
      pending.set(interactionId, payload);
    } else if (payload.status === 'ended') {
      ended.set(interactionId, payload);
    }
  }
  return order.flatMap((interactionId) => {
    const pendingFrame = pending.get(interactionId);
    const request = asRecord(pendingFrame?.request);
    const response = asRecord(ended.get(interactionId)?.response);
    return [
      {
        interactionId,
        // KAP 审批的 requestId 就是 interaction_id（提问才带 `#idx` 后缀）。
        requestId: interactionId,
        ...(asString(request?.tool_name) === undefined ? {} : { toolName: asString(request?.tool_name) }),
        ...(asString(pendingFrame?.tool_call_id) === undefined
          ? {}
          : { toolCallId: asString(pendingFrame?.tool_call_id) }),
        optionId: 'approve',
        ...(asString(response?.decision) === undefined
          ? {}
          : { recordedDecision: asString(response?.decision) }),
      },
    ];
  });
}

/** 单审批场景（approval / shell）取第一条；其余由 `recoverApprovals` 全量消费。 */
function recoverApproval(frames: readonly unknown[]): ApprovalAnswer | undefined {
  return recoverApprovals(frames)[0];
}

interface SubagentRecording {
  agentId: string;
  model?: string;
  toolCallId?: string;
  /** `agent_call` display.prompt 的脱敏占位原文（含长度信息）。 */
  taskPrompt?: string;
  /** `agent_call` display.agent_name 的脱敏占位原文。 */
  agentType?: string;
  /** 子代理自身 transcript 的 frame kind 序列（过程流证据）。 */
  transcriptKinds: string[];
}

/** 从 Conversation v1 wire 恢复子代理身份与过程流证据（只读结构，不猜正文）。 */
function recoverSubagent(frames: readonly unknown[]): SubagentRecording | undefined {
  let agentId: string | undefined;
  let model: string | undefined;
  for (const raw of frames) {
    const envelope = asRecord(raw);
    const payload = asRecord(envelope?.payload);
    if (envelope?.channel !== 'ws' || envelope.direction !== 'in' || !payload) continue;
    if (payload.type === 'agent' && typeof payload.agent_id === 'string' && payload.agent_id !== 'main') {
      agentId ??= asString(payload.agent_id);
      model ??= asString(payload.model);
    }
    if (payload.type === 'task' && payload.kind === 'subagent') {
      agentId ??= asString(payload.child_agent_id);
      model ??= asString(payload.model);
    }
  }
  const transcriptKinds: string[] = [];
  let toolCallId: string | undefined;
  let taskPrompt: string | undefined;
  let agentType: string | undefined;

  const inspectMainItem = (item: Json, fallbackId?: string): void => {
    const display = asRecord(item.display);
    if (display?.kind === 'agent_call') {
      toolCallId ??= asString(item.item_id) ?? fallbackId;
      taskPrompt ??= asString(display.prompt);
      agentType ??= asString(display.agent_name);
    }
    const refs = Array.isArray(item.agent_refs) ? item.agent_refs : [];
    const ref = refs.map(asRecord).find((entry) => entry?.role === 'child') ?? asRecord(refs[0]);
    if (ref) {
      toolCallId ??= asString(item.item_id) ?? fallbackId;
      agentId ??= asString(ref.agent_id);
    }
  };

  for (const raw of frames) {
    const envelope = asRecord(raw);
    const payload = asRecord(envelope?.payload);
    if (envelope?.channel !== 'ws' || envelope.direction !== 'in' || !payload) continue;
    const frameAgentId = asString(payload.agent_id);

    if (frameAgentId && frameAgentId !== 'main' && agentId !== undefined && frameAgentId === agentId) {
      if (payload.type === 'item.started' || payload.type === 'item.ended') {
        const item = asRecord(payload.item);
        if (typeof item?.type === 'string') transcriptKinds.push(item.type);
      } else if (payload.type === 'turns' && Array.isArray(payload.turns)) {
        for (const rawTurn of payload.turns) {
          const turn = asRecord(rawTurn);
          if (!Array.isArray(turn?.items)) continue;
          for (const rawItem of turn.items) {
            const item = asRecord(rawItem);
            if (typeof item?.type === 'string') transcriptKinds.push(item.type);
          }
        }
      }
      continue;
    }

    if (payload.type === 'item.started' || payload.type === 'item.ended') {
      const item = asRecord(payload.item);
      if (item?.type === 'tool_call') inspectMainItem(item);
    } else if (payload.type === 'item.updated') {
      const set = asRecord(payload.set);
      if (set) inspectMainItem(set, asString(payload.item_id));
    } else if (payload.type === 'turns' && Array.isArray(payload.turns)) {
      for (const rawTurn of payload.turns) {
        const turn = asRecord(rawTurn);
        if (!Array.isArray(turn?.items)) continue;
        for (const rawItem of turn.items) {
          const item = asRecord(rawItem);
          if (item?.type === 'tool_call') inspectMainItem(item);
        }
      }
    }
  }
  if (!agentId) return undefined;
  return {
    agentId,
    ...(model === undefined ? {} : { model }),
    ...(toolCallId === undefined ? {} : { toolCallId }),
    ...(taskPrompt === undefined ? {} : { taskPrompt }),
    ...(agentType === undefined ? {} : { agentType }),
    transcriptKinds,
  };
}

interface ScenarioData {
  scenario: ScenarioName;
  cwd: string;
  httpResponses: FakeKapRecordedHttp[];
  sessionId: string;
  promptId: string;
  promptText: string;
  modelId?: string;
  recordedFrames: Json[];
  beforeFrames: Json[];
  afterFrames: Json[];
  steerText?: string;
  question?: QuestionAnswer;
  multi?: MultiQuestionAnswer;
  approval?: ApprovalAnswer;
  subagent?: SubagentRecording;
  questionBackground?: QuestionBackgroundRecording;
}

function loadScenario(scenario: ScenarioName, cwd: string): ScenarioData {
  const ref = REF_OF(scenario);
  const meta = readMeta(ref);
  const allFrames = readWireFrames(ref);
  // resume 是两段式：第二段复用第一段的会话（**没有** POST /sessions），所以切片后
  // 会话 id 必须从第一段取，回放也按第二段跑（只验证续接后的行为）。
  const phases = scenario === 'resume' ? meta.phases : undefined;
  if (scenario === 'resume' && (phases === undefined || phases.length !== 2)) {
    throw new Error('resume: 录制缺少 phases 两段边界');
  }
  const phase1Frames = phases?.[0]?.frames ?? allFrames.length;
  const frames = scenario === 'resume' ? allFrames.slice(phase1Frames) : allFrames;
  const httpResponses = pairHttpResponses(frames);
  const createSession = pairHttpResponses(
    scenario === 'resume' ? allFrames.slice(0, phase1Frames) : frames,
  ).find((entry) => entry.method === 'POST' && entry.path === '/api/v1/sessions');
  const createSessionData = asRecord(asRecord(createSession?.body)?.data);
  const sessionId = asString(createSessionData?.id);
  if (!sessionId) throw new Error(`${scenario}: 录制缺少 POST /sessions 的 session id`);

  const promptResponse = httpResponses.find(
    (entry) => entry.method === 'POST' && entry.path.endsWith('/prompts') && entry.status === 200,
  );
  const promptResponseData = asRecord(asRecord(promptResponse?.body)?.data);
  const promptId = asString(promptResponseData?.prompt_id);
  if (!promptId) throw new Error(`${scenario}: 录制缺少 POST /prompts 的 prompt_id`);

  let promptText: string | undefined;
  let modelId: string | undefined;
  for (const raw of frames) {
    const envelope = asRecord(raw);
    const payload = asRecord(envelope?.payload);
    if (envelope?.channel !== 'http' || envelope.direction !== 'out' || !payload) continue;
    const url = asString(payload.url);
    if (!url) continue;
    if (payload.method === 'POST' && url.endsWith('/api/v1/sessions')) {
      const body = asRecord(payload.body);
      modelId = asString(asRecord(body?.agent_config)?.model);
    }
    if (payload.method === 'POST' && url.endsWith('/prompts')) {
      const bodyContent = asRecord(payload.body)?.content;
      const content = Array.isArray(bodyContent) ? bodyContent : [];
      promptText = asString(asRecord(content[0])?.text);
    }
  }
  if (!promptText) throw new Error(`${scenario}: 录制缺少 prompt 出站正文占位`);

  // steer：同一回合的第二次 POST /prompts（第一次是 prompt 本身）。
  const promptPosts = frames
    .map(asRecord)
    .filter((envelope) => envelope?.channel === 'http' && envelope.direction === 'out')
    .map((envelope) => asRecord(envelope?.payload))
    .filter((payload) => payload?.method === 'POST' && String(payload.url ?? '').endsWith('/prompts'));
  const steerBody = asRecord(asRecord(promptPosts[1])?.body);
  const steerContent = Array.isArray(steerBody?.content) ? asRecord(steerBody!.content[0]) : undefined;
  const steerText = asString(steerContent?.text);

  const recordedFrames = wsInFrames(frames);
  const question = scenario === 'question' ? recoverQuestion(frames) : undefined;
  if (scenario === 'question' && !question) throw new Error('question: 录制缺少可恢复的 pending question');
  const multi = scenario === 'question-multi' ? recoverQuestions(frames) : undefined;
  if (scenario === 'question-multi' && !multi) {
    throw new Error('question-multi: 录制缺少可恢复的多问（≥2 个子问题）');
  }
  // shell 也走审批（Bash 命令在 KAP 侧是 approval interaction）：是否真有 pending
  // 审批由录制决定，不强制 —— 引擎若把 echo 判为免审批，就落回默认直放路径。
  const wantsApproval = scenario === 'approval' || scenario === 'shell' || scenario === 'shell-error';
  const approval = wantsApproval ? recoverApproval(frames) : undefined;
  if (scenario === 'approval' && !approval) throw new Error('approval: 录制缺少可恢复的 pending approval');
  const questionBackground =
    scenario === 'question-background' ? recoverQuestionBackground(frames) : undefined;
  if (scenario === 'question-background' && !questionBackground) {
    throw new Error(
      'question-background: 夹具必须是「两张各重推一次 pending 的后台提问（合成 Order A/B）」或' +
        '「恰好一张重推一次 pending 的后台提问（真机单卡）」，第三张不补',
    );
  }
  const subagent = scenario === 'subagent' ? recoverSubagent(frames) : undefined;
  if (scenario === 'subagent' && !subagent) throw new Error('subagent: 录制缺少子代理派发证据');
  if (scenario === 'subagent' && subagent && subagent.transcriptKinds.length === 0) {
    throw new Error('subagent: 录制缺少子代理自身过程流');
  }

  // question / approval（含 shell 的审批暂停）在 pending interaction 后暂停；
  // cancel 在 abort 出站请求前暂停。
  let splitIndex = -1;
  if (
    scenario === 'question' ||
    scenario === 'question-multi' ||
    scenario === 'approval' ||
    ((scenario === 'shell' || scenario === 'shell-error') && approval)
  ) {
    const kind =
      scenario === 'approval' || scenario === 'shell' || scenario === 'shell-error'
        ? 'approval'
        : 'question';
    const interactionId =
      scenario === 'question'
        ? question?.interactionId
        : scenario === 'question-multi'
          ? multi?.interactionId
          : approval?.interactionId;
    splitIndex = frames.findIndex((raw) => {
      const envelope = asRecord(raw);
      const payload = asRecord(envelope?.payload);
      return (
        envelope?.channel === 'ws' &&
        envelope.direction === 'in' &&
        payload?.type === 'interaction' &&
        payload.status === 'pending' &&
        payload.kind === kind &&
        payload.interaction_id === interactionId
      );
    });
    if (splitIndex < 0) throw new Error(`${scenario}: 找不到 pending interaction 帧`);
  } else if (scenario === 'cancel') {
    splitIndex = frames.findIndex((raw) => {
      const envelope = asRecord(raw);
      const payload = asRecord(envelope?.payload);
      const url = asString(payload?.url);
      return (
        envelope?.channel === 'http' &&
        envelope.direction === 'out' &&
        payload?.method === 'POST' &&
        url !== undefined &&
        url.endsWith(':abort')
      );
    });
    if (splitIndex < 0) throw new Error('cancel: 找不到 :abort 出站请求');
  } else if (
    scenario === 'subagent' &&
    httpResponses.some(
      (entry) =>
        entry.method === 'GET' && entry.path.includes('/agents/') && entry.path.endsWith('/turns'),
    )
  ) {
    // 真实会话里 task(running) 触发的 REST /agents/:id/turns 在后续终态 WS 帧之前已返回；
    // 在此处切分并等待补种落地，避免本地 HTTP 与同步爆发的 WS 帧赛跑。
    splitIndex = frames.findIndex((raw) => {
      const envelope = asRecord(raw);
      const payload = asRecord(envelope?.payload);
      return (
        envelope?.channel === 'ws' &&
        envelope.direction === 'in' &&
        payload?.type === 'task' &&
        payload.status === 'running' &&
        typeof payload.child_agent_id === 'string' &&
        payload.child_agent_id.length > 0
      );
    });
  }

  const beforeFrames =
    splitIndex < 0 ? prepareReplayFrames(frames, cwd) : prepareReplayFrames(frames.slice(0, splitIndex + 1), cwd);
  const afterFrames =
    splitIndex < 0 ? [] : prepareReplayFrames(frames.slice(splitIndex + 1), cwd);

  return {
    scenario,
    cwd,
    httpResponses,
    sessionId,
    promptId,
    promptText,
    ...(modelId === undefined ? {} : { modelId }),
    recordedFrames,
    beforeFrames,
    afterFrames,
    ...(steerText === undefined ? {} : { steerText }),
    ...(question === undefined ? {} : { question }),
    ...(multi === undefined ? {} : { multi }),
    ...(approval === undefined ? {} : { approval }),
    ...(subagent === undefined ? {} : { subagent }),
    ...(questionBackground === undefined ? {} : { questionBackground }),
  };
}

interface ScenarioRun {
  rig: KimiPublicPipeline;
  server: FakeKapServer;
  data: ScenarioData;
  asked?: Extract<EngineEvent, { type: 'permission.request' }>;
  answerPost?: { path: string; body: unknown };
  resolved?: Extract<EngineEvent, { type: 'permission.resolved' }>;
  abortRequest?: { path: string; body: unknown };
  questionBackgroundAnswers?: Array<{
    step: BackgroundQuestionStep;
    asked: Extract<EngineEvent, { type: 'permission.request' }>;
    post: FakeKapRequest;
    resolved: Extract<EngineEvent, { type: 'permission.resolved' }>;
  }>;
  report: ReturnType<KimiPublicPipeline['driver']['finalize']>;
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

async function sendFrames(server: FakeKapServer, frames: readonly Json[]): Promise<void> {
  for (const frame of frames) {
    expect(server.sendRecordedFrame(frame)).toBeGreaterThan(0);
  }
}

async function waitForSecondStatus(
  server: FakeKapServer,
  sessionId: string,
  httpResponses: readonly FakeKapRecordedHttp[],
): Promise<void> {
  const minCount = httpResponses.filter(
    (response) => response.method === 'GET' && response.path === `/api/v1/sessions/${sessionId}`,
  ).length;
  if (minCount <= 0) return;
  await waitUntil(
    () =>
      server.requests.filter(
        (request) => request.method === 'GET' && request.path === `/api/v1/sessions/${sessionId}`,
      ).length >= minCount,
    'recording\'s session status refresh',
  );
}

type AnswerTiming = 'immediate' | 'after-tool-end' | 'after-turn-end';

async function runScenario(
  scenario: ScenarioName,
  options: { answerTiming?: AnswerTiming } = {},
): Promise<ScenarioRun> {
  const answerTiming = options.answerTiming ?? 'after-tool-end';
  const cwd = mkdtempSync(join(state.dir, 'cwd-'));
  const data = loadScenario(scenario, cwd);
  const server = await FakeKapServer.start({
    sessionId: data.sessionId,
    promptId: data.promptId,
    recordedHttp: data.httpResponses,
  });
  const rig = await startKimiPublicPipeline({
    cwd,
    modelId: data.modelId,
    server,
    ...(scenario === 'resume' ? { resumeSessionId: data.sessionId } : {}),
  });
  rigs.push(rig);
  // question-background 用真实观察器生命周期驱动作答检查点：只调公开 answerPermission。
  const observer =
    scenario === 'question-background'
      ? createScenarioObserver(scenario, ENGINE, { answerTiming })
      : undefined;
  if (observer) {
    expect(observer.answerTiming).toBe(answerTiming);
    rig.eventSource.subscribe(observer.emit);
    bindScenarioAnswerer(observer, rig.adapter);
  }

  const started = await rig.driver.start();
  // resume 的核心语义：续接后仍是同一个 KAP 会话（不是新建）。
  expect(started.engineSessionId).toBe(data.sessionId);
  // plan 场景：录制里 prompt 之前有一次 POST /sessions/:id/profile（plan_mode=true）——
  // 回放必须同源，否则出站帧序列与摘要都对不上。
  if (scenario === 'plan') {
    await rig.driver.setPlanMode(true);
    // 场景级断言：plan 开关必须真的发到 KAP 的 profile 面（agent_config.plan_mode=true），
    // 而不是只在本地翻一个布尔。start() 也会 POST /profile（模型配置），故按 body 精确匹配。
    const planProfile = await server.waitForRequest(
      (request) =>
        request.method === 'POST' &&
        request.path.endsWith('/profile') &&
        asRecord(asRecord(request.body)?.agent_config)?.plan_mode === true,
      'POST /sessions/:id/profile { agent_config.plan_mode: true }',
    );
    expect(asRecord(asRecord(planProfile.body)?.agent_config)?.plan_mode).toBe(true);
  }
  await server.waitForSubscription();
  expect(server.connections).toHaveLength(1);
  expect(server.subscribeAckCount).toBe(1);
  expect(server.subscribeRequests.length).toBeGreaterThanOrEqual(1);
  expect(
    data.recordedFrames.some(
      (frame) =>
        frame.type === 'server_hello' ||
        frame.type === 'ack' ||
        frame.type === 'response' ||
        frame.type === 'ping',
    ),
  ).toBe(false);

  observer?.beginPrompt();
  const promptPromise = rig.driver.prompt(data.promptText);
  const submitted = await server.waitForPrompt();
  expect(submitted.body).toMatchObject({ content: [{ type: 'text', text: data.promptText }] });
  // 等 prompt POST 响应被适配器消费（active.promptId 落地），再放 WS 完成帧。
  await new Promise<void>((resolve) => setTimeout(resolve, 20));

  // steer 场景：回合已 active，按录制的第二次 POST /prompts 注入补充指令。
  if (scenario === 'steer') {
    if (data.steerText === undefined) throw new Error('steer: 录制缺少第二次 POST /prompts');
    const accepted = await rig.driver.steer(data.steerText, undefined, 'kimi-steer-replay');
    expect(accepted).toBe(true);
  }

  let asked: ScenarioRun['asked'];
  let answerPost: ScenarioRun['answerPost'];
  let resolved: ScenarioRun['resolved'];
  let abortRequest: ScenarioRun['abortRequest'];
  let questionBackgroundAnswers: ScenarioRun['questionBackgroundAnswers'];

  if (scenario === 'question' && data.question) {
    await sendFrames(server, data.beforeFrames);
    asked = await waitForEvent(
      rig,
      'permission.request',
      (event) => event.requestId === data.question?.requestId && event.isQuestion === true,
    );
    rig.driver.answerPermission(asked.requestId, data.question.optionId);
    answerPost = await server.waitForRequest(
      (request) =>
        request.method === 'POST' &&
        request.path ===
          `/api/v1/sessions/${data.sessionId}/interactions/${data.question?.interactionId}`,
      'POST /sessions/:id/interactions/:interactionId',
    );
    resolved = await waitForEvent(
      rig,
      'permission.resolved',
      (event) => event.requestId === data.question?.requestId && event.optionId === data.question?.optionId,
    );
    await sendFrames(server, data.afterFrames);
  } else if (scenario === 'question-multi' && data.multi) {
    await sendFrames(server, data.beforeFrames);
    // 逐问作答：适配器在非末题作答后立刻出下一张卡（resolved 也逐卡发），
    // 末题作答才 POST。所以这里按顺序等每一张卡、答每一张卡。
    for (const step of data.multi.steps) {
      const askedEvent = await waitForEvent(
        rig,
        'permission.request',
        (event) => event.requestId === step.requestId && event.isQuestion === true,
      );
      rig.driver.answerPermission(askedEvent.requestId, step.optionId);
      asked = askedEvent;
    }
    answerPost = await server.waitForRequest(
      (request) =>
        request.method === 'POST' &&
        request.path === `/api/v1/sessions/${data.sessionId}/interactions/${data.multi?.interactionId}`,
      'POST /sessions/:id/interactions/:interactionId',
    );
    const lastStep = data.multi.steps[data.multi.steps.length - 1]!;
    resolved = await waitForEvent(
      rig,
      'permission.resolved',
      (event) => event.requestId === lastStep.requestId && event.optionId === lastStep.optionId,
    );
    await sendFrames(server, data.afterFrames);
  } else if (
    (scenario === 'approval' || scenario === 'shell' || scenario === 'shell-error') &&
    data.approval
  ) {
    await sendFrames(server, data.beforeFrames);
    asked = await waitForEvent(
      rig,
      'permission.request',
      (event) =>
        event.requestId === data.approval?.requestId && event.isQuestion === false,
    );
    rig.driver.answerPermission(asked.requestId, data.approval.optionId);
    answerPost = await server.waitForRequest(
      (request) =>
        request.method === 'POST' &&
        request.path ===
          `/api/v1/sessions/${data.sessionId}/interactions/${data.approval?.interactionId}`,
      'POST /sessions/:id/interactions/:interactionId',
    );
    resolved = await waitForEvent(
      rig,
      'permission.resolved',
      (event) =>
        event.requestId === data.approval?.requestId && event.optionId === data.approval?.optionId,
    );
    await sendFrames(server, data.afterFrames);
  } else if (scenario === 'cancel') {
    await sendFrames(server, data.beforeFrames);
    const cancellation = rig.driver.cancel();
    abortRequest = await server.waitForRequest(
      (request) => request.method === 'POST' && request.path.endsWith(':abort'),
      'POST /sessions/:id/prompts/:promptId:abort',
    );
    await cancellation;
    await sendFrames(server, data.afterFrames);
  } else if (scenario === 'question-background' && data.questionBackground && observer) {
    const qbg = data.questionBackground;
    // 合成件：Order A/B 两张后台卡；真机件：恰好一张，另一张不存在也不得被补出来。
    const single = qbg.singleBackground;
    const steps: BackgroundQuestionStep[] = qbg.b === undefined ? [qbg.a] : [qbg.a, qbg.b];
    // 边界必须按**脱敏后的 WS 帧列表**计算：原始 fx 帧里夹着 HTTP 配对，下标不可复用。
    const frames = data.beforeFrames;
    const pendingIndexes = (interactionId: string): number[] =>
      frames.flatMap((frame, index) =>
        frame.type === 'interaction' &&
        frame.status === 'pending' &&
        frame.interaction_id === interactionId
          ? [index]
          : [],
      );
    const pendingAIndexes = pendingIndexes(qbg.a.interactionId);
    const pendingBIndexes = qbg.b === undefined ? [] : pendingIndexes(qbg.b.interactionId);
    const turnEndIndex = frames.findIndex((frame) => frame.type === 'turn.ended');
    if (pendingAIndexes.length < 2 || (!single && pendingBIndexes.length < 2) || turnEndIndex < 0) {
      throw new Error('question-background: 回放帧缺少重推 pending / turn.ended 边界');
    }
    if (turnEndIndex <= pendingAIndexes[1]!) {
      throw new Error('question-background: 作答检查点必须早于第一个 turn.ended');
    }
    // 单卡件没有 B 边界：`duplicatePendingB` 保持 -1，任何代码都不得把它当作已到达。
    const boundaries = {
      pendingA: pendingAIndexes[0]!,
      duplicatePendingA: pendingAIndexes[1]!,
      duplicatePendingB: single ? -1 : pendingBIndexes[1]!,
      turnEnd: turnEndIndex,
    };
    const resolvedFor = (requestId: string) =>
      rig.driver.events.filter(
        (event): event is Extract<EngineEvent, { type: 'permission.resolved' }> =>
          event.type === 'permission.resolved' && event.requestId === requestId,
      );
    const askedFor = (requestId: string) =>
      rig.driver.events.filter(
        (event): event is Extract<EngineEvent, { type: 'permission.request' }> =>
          event.type === 'permission.request' && event.requestId === requestId,
      );
    const answers: NonNullable<ScenarioRun['questionBackgroundAnswers']> = [];
    const collectAnswer = async (step: BackgroundQuestionStep): Promise<void> => {
      const asked = await waitForEvent(
        rig,
        'permission.request',
        (event) => event.requestId === step.requestId && event.isQuestion === true,
      );
      const post = await server.waitForRequest(
        (request) =>
          request.method === 'POST' &&
          request.path === `/api/v1/sessions/${data.sessionId}/interactions/${step.interactionId}`,
        `POST interactions/${step.interactionId}`,
      );
      const resolvedEvent = await waitForEvent(
        rig,
        'permission.resolved',
        (event) => event.requestId === step.requestId,
      );
      answers.push({ step, asked, post, resolved: resolvedEvent });
    };
    const assertNoEarlyAnswer = (label: string): void => {
      for (const step of steps) {
        expect(resolvedFor(step.requestId), `${label}: ${step.requestId} 不得提前 resolved`).toEqual([]);
      }
      expect(
        rig.driver.events.some(
          (event) => event.type === 'turn.ended' && event.stopReason === 'cancelled',
        ),
        `${label}: 不得取消回合`,
      ).toBe(false);
    };
    // 前台审批（真机提示词会跑 Bash，故夹带审批）：pending 到达即答，不进入后台延迟队列。
    const waitApproval = async (approval: ApprovalAnswer): Promise<void> => {
      await waitForEvent(
        rig,
        'permission.request',
        (event) => event.requestId === approval.requestId && event.isQuestion === false,
      );
      await waitForEvent(
        rig,
        'permission.resolved',
        (event) => event.requestId === approval.requestId && event.optionId === approval.optionId,
      );
    };
    /**
     * 按**帧序**注入，但在前台审批 pending 之后停一拍等它真的答完再继续。
     *
     * 录制里审批应答（POST，往返约 15s）与后台提问 pending 交错：提问卡在等待审批
     * 往返期间就已打开，审批 resolved 一到，不变量台账会看到「awaiting + 只剩
     * 非阻塞卡」的一帧（`permission.blocking-mismatch`）。零延迟 fake server 把这段
     * 交错压成同一拍，更会稳定命中；这里按帧序等审批真的收口再放下一帧，
     * 不增删帧、不改顺序，也不降低任何卡片断言。
     */
    const approvalPendingAt = new Map<number, ApprovalAnswer>();
    for (const approval of qbg.foregroundApprovals) {
      const index = frames.findIndex(
        (frame) =>
          frame.type === 'interaction' &&
          frame.status === 'pending' &&
          frame.interaction_id === approval.interactionId,
      );
      if (index >= 0) approvalPendingAt.set(index, approval);
    }
    const sendThrough = async (from: number, through: number): Promise<void> => {
      if (from > through) return;
      let cursor = from;
      for (const [index, approval] of [...approvalPendingAt].sort(
        (left, right) => left[0] - right[0],
      )) {
        if (index < cursor || index > through) continue;
        await sendFrames(server, frames.slice(cursor, index + 1));
        await waitApproval(approval);
        cursor = index + 1;
      }
      await sendFrames(server, frames.slice(cursor, through + 1));
    };

    if (observer.answerTiming === 'after-tool-end') {
      // Order A：interaction pending 先到；tool_call ended 才放行作答。
      await sendThrough(0, boundaries.pendingA);
      await waitForEvent(
        rig,
        'permission.request',
        (event) => event.requestId === qbg.a.requestId && event.isQuestion === true,
      );
      assertNoEarlyAnswer('pending A');
      expect(askedFor(qbg.a.requestId)).toHaveLength(1);
      expect(observer.pendingAnswerCount()).toBe(1);

      // tool_call ended + 服务端重推同一 pending：检查点放行 A，重推不应再出卡。
      await sendThrough(boundaries.pendingA + 1, boundaries.duplicatePendingA);
      await collectAnswer(qbg.a);
      // 检查点只放行 A；B 尚未到达，更不得提前 resolved，也不得有取消。
      if (qbg.b !== undefined) expect(resolvedFor(qbg.b.requestId)).toEqual([]);
      expect(observer.pendingAnswerCount()).toBe(0);
    } else {
      // Order A：tool_call ended、重复 pending、非中止 turn.ended 前都不得提前作答。
      await sendThrough(0, boundaries.duplicatePendingA);
      await waitForEvent(
        rig,
        'permission.request',
        (event) => event.requestId === qbg.a.requestId && event.isQuestion === true,
      );
      assertNoEarlyAnswer('tool A ended + duplicate pending A');
      expect(askedFor(qbg.a.requestId)).toHaveLength(1);
      expect(observer.pendingAnswerCount()).toBe(1);
    }

    if (qbg.b !== undefined) {
      const stepB = qbg.b;
      // Order B：tool_call ended 先到，interaction pending 后到；after-tool-end 在 pending
      // 到达时就能识别「工具已结束」，after-turn-end 仍须等到 turn.ended。
      await sendThrough(boundaries.duplicatePendingA + 1, boundaries.duplicatePendingB);
      await waitForEvent(
        rig,
        'permission.request',
        (event) => event.requestId === stepB.requestId && event.isQuestion === true,
      );
      expect(askedFor(stepB.requestId)).toHaveLength(1);
      if (observer.answerTiming === 'after-turn-end') {
        // 仍未到 turn.ended：A/B 都不得提前 resolved。
        assertNoEarlyAnswer('tool B ended + pending B');
        expect(observer.pendingAnswerCount()).toBe(2);
      } else {
        // after-tool-end 的检查点已到：B 刚在 pending 命中「工具已结束」而放行。
        expect(observer.pendingAnswerCount()).toBe(0);
        expect(
          rig.driver.events.some(
            (event) => event.type === 'turn.ended' && event.stopReason === 'cancelled',
          ),
        ).toBe(false);
      }
    }

    // 作答阶段起点：合成件 B 的重复 pending 之后；单卡件 A 的重复 pending 之后。
    const answerPhaseFrom = single
      ? boundaries.duplicatePendingA + 1
      : boundaries.duplicatePendingB + 1;
    if (observer.answerTiming === 'after-turn-end') {
      // 非中止 turn.ended 是 after-turn-end 的唯一检查点；此刻才放行 A（及合成件的 B）。
      await sendThrough(answerPhaseFrom, boundaries.turnEnd);
      // 到达前 A/B 都未 resolved（上一段已断言），到达后才放行作答。
      const turnEndedEvent = await waitForEvent(rig, 'turn.ended');
      expect(turnEndedEvent.stopReason).toBe('end_turn');
      for (const step of steps) await collectAnswer(step);
      // 检查点只放行「第一个真实回合」；真机单卡件的后续回合在作答后才起。
      const checkpointEnds = rig.driver.events.filter(
        (event): event is Extract<EngineEvent, { type: 'turn.ended' }> => event.type === 'turn.ended',
      );
      expect(checkpointEnds).toHaveLength(1);
      expect(checkpointEnds[0]?.stopReason).toBe('end_turn');
      await sendThrough(boundaries.turnEnd + 1, frames.length - 1);
    } else {
      if (qbg.b !== undefined) await collectAnswer(qbg.b);
      await sendThrough(answerPhaseFrom, frames.length - 1);
    }

    // 回合收口：夹具里有几段真实回合就收几段；作答触发的后续回合按 background 收口
    // （答案在回合结束后送达，引擎自发起续跑），绝不是取消/中断。
    await waitUntil(
      () =>
        rig.driver.events.filter((event) => event.type === 'turn.ended').length >=
        qbg.turnEndCount,
      'recorded turn ends',
    );
    const turnEnds = rig.driver.events.filter(
      (event): event is Extract<EngineEvent, { type: 'turn.ended' }> => event.type === 'turn.ended',
    );
    expect(turnEnds).toHaveLength(qbg.turnEndCount);
    if (single && observer.answerTiming === 'after-tool-end') {
      // 真机单卡件在工具结束时就答（比录制里更早）：引擎据此提前起后台续跑，
      // 本地回合号先收续跑回合、后收原回合。只钉「每段各收一次、各按语义收口」。
      expect(countBy(turnEnds.map((event) => event.stopReason))).toEqual({
        background: 1,
        end_turn: 1,
      });
    } else {
      expect(turnEnds[0]?.stopReason).toBe('end_turn');
      for (const event of turnEnds.slice(1)) expect(event.stopReason).toBe('background');
    }

    // 每张卡只出一次、只答一次、只 POST 一次；答案定格到卡面。
    for (const { step, resolved: resolvedEvent } of answers) {
      expect(askedFor(step.requestId)).toHaveLength(1);
      expect(resolvedFor(step.requestId)).toHaveLength(1);
      expect(resolvedEvent.optionId).toBe(step.optionId);
      expect(
        server.requests.filter(
          (request) =>
            request.method === 'POST' &&
            request.path === `/api/v1/sessions/${data.sessionId}/interactions/${step.interactionId}`,
        ),
      ).toHaveLength(1);
    }
    const questionRequestIds = rig.driver.events.filter(
      (event) => event.type === 'permission.request' && event.isQuestion === true,
    );
    expect(questionRequestIds).toHaveLength(steps.length);
    const cards = rig.driver.messages.filter(
      (message): message is Extract<UnifiedMessage, { kind: 'ask_user' }> => message.kind === 'ask_user',
    );
    expect(cards).toHaveLength(steps.length);
    expect(cards[0]?.answeredOptionId).toBe(qbg.a.optionId);
    if (qbg.b !== undefined) expect(cards[1]?.answeredOptionId).toBe(qbg.b.optionId);
    // 前台审批（真机录制夹带）：恰好一张卡、一次 POST、一次 resolved，且早于后台卡作答。
    for (const approval of qbg.foregroundApprovals) {
      const approvalRequests = askedFor(approval.requestId);
      expect(approvalRequests, `${approval.requestId} 审批卡应恰好一张`).toHaveLength(1);
      expect(approvalRequests[0]?.isQuestion).toBe(false);
      expect(approval.recordedDecision).toBe('approved');
      const approvalPosts = server.requests.filter(
        (request) =>
          request.method === 'POST' &&
          request.path === `/api/v1/sessions/${data.sessionId}/interactions/${approval.interactionId}`,
      );
      expect(approvalPosts, `${approval.requestId} 审批应答应恰好一次 POST`).toHaveLength(1);
      expect(approvalPosts[0]?.body).toEqual({ kind: 'approval', decision: 'approved' });
      const approvalResolved = resolvedFor(approval.requestId);
      expect(approvalResolved).toHaveLength(1);
      expect(approvalResolved[0]?.optionId).toBe(approval.optionId);
      const approvalIndex = rig.driver.events.indexOf(approvalResolved[0]!);
      for (const answer of answers) {
        expect(
          approvalIndex,
          `${approval.requestId} 是前台审批，必须在后台卡作答前即时 resolved`,
        ).toBeLessThan(rig.driver.events.indexOf(answer.resolved));
      }
    }
    expect(observer.pendingAnswerCount()).toBe(0);
    expect(
      rig.driver.events.filter(
        (event) => event.type === 'turn.ended' && event.stopReason === 'cancelled',
      ),
    ).toEqual([]);
    questionBackgroundAnswers = answers;
  } else if (scenario === 'subagent' && data.afterFrames.length > 0) {
    await sendFrames(server, data.beforeFrames);
    await rig.waitForSubagentTurnsSettled(data.subagent?.agentId);
    await sendFrames(server, data.afterFrames);
  } else {
    await sendFrames(server, data.beforeFrames);
  }

  await withDeadline(promptPromise, `${scenario} replayed prompt`);
  // compact：第一段普通回合跑完后，调公开 compact()（KAP 的压缩接口）。
  if (scenario === 'compact') await withDeadline(rig.driver.compact(), 'compact');
  await rig.driver.settleChanges();
  await waitForSecondStatus(server, data.sessionId, data.httpResponses);
  await rig.driver.dispose();
  if (scenario === 'steer') {
    const ends = rig.driver.events.filter(
      (event): event is Extract<EngineEvent, { type: 'turn.ended' }> => event.type === 'turn.ended',
    );
    expect(ends.map((event) => [event.turnId, event.stopReason])).toEqual([
      [1, 'end_turn'],
      [2, 'end_turn'],
    ]);
    assertNoOrphanEcho(rig.driver.messages);
    assertTurnStatsOwnership(rig.driver.messages);
  }
  const report = rig.driver.finalize();

  return {
    rig,
    server,
    data,
    ...(asked === undefined ? {} : { asked }),
    ...(answerPost === undefined ? {} : { answerPost }),
    ...(resolved === undefined ? {} : { resolved }),
    ...(abortRequest === undefined ? {} : { abortRequest }),
    ...(questionBackgroundAnswers === undefined ? {} : { questionBackgroundAnswers }),
    report,
  };
}

function normalizeCwdPath(path: string, cwd: string): string {
  return path.split(cwd).join('<cwd>');
}

function normalizeHttpPath(path: string, sessionId: string): string {
  return path
    .split(sessionId)
    .join('<sessionId>')
    .replace(/question_[A-Za-z0-9-]+/g, '<interactionId>')
    .replace(/approval_[A-Za-z0-9-]+/g, '<interactionId>')
    .replace(/msg_[A-Za-z0-9]+/g, '<promptId>');
}

function summarizeDiff(
  diff: { path?: string; oldText?: string; newText?: string } | undefined,
  cwd: string,
): Json | undefined {
  if (!diff) return undefined;
  return {
    ...(diff.path === undefined ? {} : { path: normalizeCwdPath(diff.path, cwd) }),
    ...(diff.oldText === undefined ? {} : { oldText: diff.oldText }),
    ...(diff.newText === undefined ? {} : { newText: diff.newText }),
  };
}

function summarizeEvents(events: readonly EngineEvent[], cwd: string): unknown[] {
  const out: unknown[] = [];
  for (const event of events) {
    switch (event.type) {
      case 'turn.started':
        out.push({ type: event.type, turnId: event.turnId });
        break;
      case 'text.delta':
        out.push({ type: event.type, turnId: event.turnId, text: event.text });
        break;
      case 'thinking.delta':
        out.push({ type: event.type, turnId: event.turnId, text: event.text });
        break;
      case 'tool.upsert': {
        const diff = summarizeDiff(event.content?.diff, cwd);
        out.push({
          type: event.type,
          turnId: event.turnId,
          status: event.status,
          toolKind: event.toolKind,
          toolName: event.toolName,
          locations: event.locations?.map((path) => normalizeCwdPath(path, cwd)),
          ...(diff === undefined ? {} : { diff }),
          ...(event.content?.text === undefined ? {} : { text: event.content.text }),
        });
        break;
      }
      case 'permission.request':
        out.push({
          type: event.type,
          isQuestion: event.isQuestion === true,
          multiSelect: event.multiSelect === true,
          optionIds: event.options.map((option) => option.optionId),
          // 后台非阻塞提问必须钉住 id 与 background 位：没有这两项，「跨 turn 仍可作答」
          // 的核心语义在 expected 里不可见（普通前台提问不改变既有期望）。
          ...(event.background === true
            ? { requestId: event.requestId, background: true }
            : {}),
        });
        break;
      case 'permission.resolved':
        out.push({ type: event.type, optionId: event.optionId });
        break;
      case 'steer.confirmed':
        out.push({ type: event.type, turnId: event.turnId, messageId: event.messageId });
        break;
      case 'steer.cancelled':
        out.push({ type: event.type, messageId: event.messageId, reason: event.reason });
        break;
      case 'turn.ended':
        out.push({
          type: event.type,
          turnId: event.turnId,
          stopReason: event.stopReason,
          backgroundPending: event.backgroundPending,
          usage: event.usage,
        });
        break;
      case 'session.status':
        out.push({ type: event.type, status: event.status });
        break;
      case 'system.notice':
        out.push({ type: event.type });
        break;
      case 'error':
        out.push({ type: event.type, source: event.source, code: event.code });
        break;
      default:
        break;
    }
  }
  return out;
}

/** 子代理元数据摘要：只留结构字段，正文一律是脱敏占位。 */
function summarizeSubagent(subagent: NonNullable<ToolCallContent['subagent']>): Json {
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
): Json[] {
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

function summarizeMessages(messages: readonly UnifiedMessage[], cwd: string): unknown[] {
  const out: unknown[] = [];
  for (const message of messages) {
    if (message.kind === 'text') {
      out.push({
        kind: message.kind,
        turnId: message.turnId,
        text: message.text,
        streaming: message.streaming,
      });
    } else if (message.kind === 'tool_call') {
      const diff = summarizeDiff(message.content?.diff, cwd);
      out.push({
        kind: message.kind,
        turnId: message.turnId,
        toolKind: message.toolKind,
        toolName: message.toolName,
        status: message.status,
        locations: message.locations?.map((path) => normalizeCwdPath(path, cwd)),
        ...(diff === undefined ? {} : { diff }),
        ...(message.content?.text === undefined ? {} : { text: message.content.text }),
        ...(message.content?.taskPrompt === undefined
          ? {}
          : { taskPrompt: message.content.taskPrompt }),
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
      });
    } else if (message.kind === 'permission') {
      out.push({
        kind: message.kind,
        turnId: message.turnId,
        isQuestion: false,
        optionIds: message.options.map((option) => option.optionId),
        ...(message.answeredOptionId === undefined
          ? {}
          : { answeredOptionId: message.answeredOptionId }),
      });
    } else if (message.kind === 'ask_user') {
      out.push({
        kind: message.kind,
        turnId: message.turnId,
        multiSelect: message.multiSelect === true,
        answeredOptionId: message.answeredOptionId,
        optionIds: message.options?.map((option) => option.optionId),
      });
    } else if (message.kind === 'turn_end') {
      out.push({
        kind: message.kind,
        turnId: message.turnId,
        stopReason: message.stopReason,
        engine: message.engine,
      });
    }
  }
  return out;
}

function summarizeRemote(rig: KimiPublicPipeline, cwd: string): unknown[] {
  const out: unknown[] = [];
  for (const message of rig.driver.remoteMessages) {
    if (message.kind === 'text' || message.kind === 'thinking') {
      out.push({
        kind: message.kind,
        turnId: message.turnId,
        text: message.text,
        streaming: message.streaming,
      });
    } else if (message.kind === 'tool_call') {
      const diff = summarizeDiff(message.diff, cwd);
      out.push({
        kind: message.kind,
        turnId: message.turnId,
        toolKind: message.toolKind,
        toolName: message.toolName,
        status: message.status,
        locations: message.locations?.map((path) => normalizeCwdPath(path, cwd)),
        ...(diff === undefined ? {} : { diff }),
        ...(message.detail === undefined ? {} : { detail: message.detail }),
      });
    } else if (message.kind === 'ask_user') {
      out.push({
        kind: message.kind,
        turnId: message.turnId,
        multiSelect: message.multiSelect === true,
        answeredOptionId: message.answeredOptionId,
        optionIds: message.options?.map((option) => option.optionId),
      });
    } else if (message.kind === 'turn_end') {
      out.push({ kind: message.kind, turnId: message.turnId, stopReason: message.stopReason });
    }
  }
  return out;
}

function countBy(values: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const value of values) out[value] = (out[value] ?? 0) + 1;
  return out;
}

function summarizeWire(server: FakeKapServer, data: ScenarioData): Json {
  const replayed = server.outboundFrames;
  const recordedItems = data.recordedFrames.flatMap(itemTypesOfFrame);
  const replayedItems = replayed.flatMap(itemTypesOfFrame);
  return {
    http: countBy(
      server.requests.map(
        (request) => `${request.method} ${normalizeHttpPath(request.path, data.sessionId)}`,
      ),
    ),
    recorded: {
      wsIn: countBy(data.recordedFrames.map((frame) => String(frame.type ?? ''))),
      items: countBy(recordedItems),
    },
    replayed: {
      wsIn: countBy(replayed.map((frame) => String(frame.type ?? ''))),
      items: countBy(replayedItems),
    },
  };
}

function summarizeRest(server: FakeKapServer, data: ScenarioData): unknown[] | undefined {
  const rest = server.requests.filter(
    (request) =>
      request.method === 'POST' &&
      (request.path.includes('/interactions/') || request.path.endsWith(':abort')),
  );
  if (rest.length === 0) return undefined;
  return rest.map((request) => ({
    method: request.method,
    path: normalizeHttpPath(request.path, data.sessionId),
    body: request.body,
  }));
}

/**
 * 契约 598：`turn.ended` 的**相对位置**是受 I/O 时序驱动的非不变量 —— 收口可能被一次
 * reconcile 往返推到下一回合之后（同版本重跑会左右横跳）。比对前对两侧做**同一归一**：
 * 把每个 `turn.ended` / `turn_end` 归位到「其后第一个更大 turnId 的条目之前」，
 * 只放弃位置、保留条数与内容；`eventTypes` 只归一顺序、集合原样保留。
 */
function normalizeTurnEndOrder(summary: unknown): Json {
  const out = JSON.parse(JSON.stringify(summary)) as Json;
  const isTurnEnd = (entry: Json): boolean => entry.type === 'turn.ended' || entry.kind === 'turn_end';
  const turnIdOf = (entry: Json): number | undefined => {
    const raw = entry.turnId;
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
  };
  // ① 回合终态的位置受 I/O 时序驱动：把每个 turn 结束归位到「其后第一个更大 turnId 的条目之前」。
  for (const key of ['events', 'messages', 'remoteMessages']) {
    const list = out[key];
    if (!Array.isArray(list)) continue;
    const entries = list as Json[];
    const ends = entries.filter(isTurnEnd);
    if (ends.length < 2) continue;
    const rest = entries.filter((entry) => !isTurnEnd(entry));
    for (const end of ends.sort((a, b) => (turnIdOf(a) ?? 0) - (turnIdOf(b) ?? 0))) {
      const endTurnId = turnIdOf(end);
      const at =
        endTurnId === undefined
          ? rest.length
          : rest.findIndex((entry) => {
              const turnId = turnIdOf(entry);
              return turnId !== undefined && turnId > endTurnId;
            });
      rest.splice(at < 0 ? rest.length : at, 0, end);
    }
    out[key] = rest;
  }
  // ② `session.status` 是幂等的 UI 信号：与哪次回合终态/收卡相邻取决于收口时机。
  //    只放弃**位置**、保留各状态**条数**（idle 另按既有字段兼容）。
  const events = out.events;
  if (Array.isArray(events)) {
    const list = events as Json[];
    const idle = list.filter((entry) => entry.type === 'session.status' && entry.status === 'idle');
    out.idleStatusCount = idle.length;
    const statusCounts: Record<string, number> = {};
    for (const entry of list) {
      if (entry.type !== 'session.status' || typeof entry.status !== 'string') continue;
      statusCounts[entry.status] = (statusCounts[entry.status] ?? 0) + 1;
    }
    out.sessionStatusCounts = statusCounts;
    out.events = list.filter((entry) => entry.type !== 'session.status');
  }
  // ③ `eventTypes` 只归一顺序、**保留集合**：`summarizeEvents` 会跳过只存在于事件族、
  //    不落 events 条目的类型（plan.update / usage.update / models.update 等），若从归一后
  //    events 重派生，这些事件族消失就再也检测不到。
  if (Array.isArray(out.eventTypes)) {
    out.eventTypes = [...new Set((out.eventTypes as unknown[]).map(String))].sort();
  }
  return out;
}

function summarizeRun(run: ScenarioRun): Json {
  const { rig, server, data } = run;
  const rest = summarizeRest(server, data);
  return {
    events: summarizeEvents(rig.driver.events, data.cwd),
    eventTypes: [...new Set(rig.driver.events.map((event) => event.type))],
    messages: summarizeMessages(rig.driver.messages, data.cwd),
    remoteMessages: summarizeRemote(rig, data.cwd),
    wire: summarizeWire(server, data),
    ...(rest === undefined ? {} : { rest }),
  };
}

for (const scenario of SCENARIOS) {
  describe(`kimi 录制回放：${scenario}`, () => {
    it('缺失夹具/期望时直接红，而不是空断言通过', () => {
      expect(() => readWireFrames({ engine: ENGINE, scenario: '__missing__' })).toThrow(/缺少 wire/);
      expect(() => readMeta({ engine: ENGINE, scenario: '__missing__' })).toThrow(/缺少场景元数据/);
      expect(() => readExpected({ engine: ENGINE, scenario: '__missing__' })).toThrow(/缺少期望输出/);
    });

    it('夹具存在且元数据可审计', () => {
      expect(listScenarios(ENGINE)).toContain(scenario);
      const meta = readMeta(REF_OF(scenario));
      expect(meta.normalizer).toBe('kimi.kap.wire');
      expect(meta.protocolGen).toBe('kimi.kap.conv.v1');
      expect(meta.engineVersion).toBeTruthy();
      if (scenario === 'question-background') {
        // 合成事故回放与真机 extra 探针共用驱动；合成件不得冒充认证，真机件只作观察期证据。
        expect(['synthetic', 'recorded']).toContain(meta.source);
        expect('engineVersionSource' in meta ? meta.engineVersionSource : undefined).toBe(
          meta.source === 'recorded' ? 'probe' : 'synthetic',
        );
        expect(meta.driverType).toBe('adapter');
      } else {
        expect(meta.source).toBe('recorded');
      }
      expect(readWireFrames(REF_OF(scenario)).length).toBeGreaterThan(0);
    });

    it('真实 adapter 回放：录制 HTTP/WS + 真实下游折叠', async () => {
      const mode = snapshotMode();
      assertRecordAllowed(mode);
      const run = await runScenario(scenario);
      const summary = normalizeTokens(summarizeRun(run));
      const serialized = stableStringify(normalizeTurnEndOrder(summary));

      expect(run.report.ok).toBe(true);
      expect(run.report.violations).toEqual([]);
      expect(run.report.openTurns).toEqual([]);
      expect(run.rig.driver.errors).toEqual([]);
      assertBuildStreamProjection(run.rig.driver.messages, run.rig.driver.remoteMessages, `kimi/${scenario}`);

      if (scenario === 'background') {
        // 后台派发必须点亮账本：KAP 的 task 帧经适配器转成 background.task.upsert
        // 或 background.status{alive>0}（只有工具卡带 background 标记不算）。
        const upserts = run.rig.driver.events.filter((event) => event.type === 'background.task.upsert');
        const alive = run.rig.driver.events.filter(
          (event) => event.type === 'background.status' && event.alive > 0,
        );
        expect(
          upserts.length > 0 || alive.length > 0,
          'background 场景没有点亮后台账本（无 task.upsert 也无 status{alive>0}）',
        ).toBe(true);
        assertScenarioOutcome('background', {
          scenario: 'background',
          errors: 0,
          answerErrors: [],
          backgroundTasks: upserts.length + alive.length,
          backgroundActive: upserts.length + alive.length > 0 ? 1 : 0,
          lifecycleEvents: run.rig.driver.events,
        }, run.data.cwd, 'kimi');
      }

      if (scenario === 'question' && run.data.question) {
        expect(run.asked).toBeDefined();
        expect(run.asked?.options.map((option) => option.optionId)).toEqual(
          expect.arrayContaining([run.data.question.optionId]),
        );
        expect(run.answerPost?.body).toEqual({
          kind: 'question',
          method: 'click',
          answers: {
            [run.data.question.questionId]: {
              kind: 'single',
              option_id: run.data.question.optionId,
            },
          },
        });
        expect(run.resolved?.optionId).toBe(run.data.question.optionId);
        const placeholder = /^<text:length=(\d+)>$/.exec(run.data.question.recordedOptionId ?? '');
        if (placeholder) {
          expect(Number(placeholder[1])).toBe(run.data.question.optionId.length);
        }
        const card = run.rig.driver.messages.find(
          (message) => message.kind === 'ask_user',
        );
        expect(card?.kind).toBe('ask_user');
        if (card?.kind === 'ask_user') {
          expect(card.answeredOptionId).toBe(run.data.question.optionId);
          expect(card.answeredOptionId).not.toBe('__cancelled__');
        }
        const remoteCard = run.rig.driver.remoteMessages.find(
          (message) => message.kind === 'ask_user',
        );
        expect(remoteCard?.kind).toBe('ask_user');
        if (remoteCard?.kind === 'ask_user') {
          expect(remoteCard.answeredOptionId).toBe(run.data.question.optionId);
        }
      }

      if (scenario === 'approval' && run.data.approval) {
        expect(run.asked).toBeDefined();
        expect(run.asked?.isQuestion).toBe(false);
        expect(run.asked?.requestId).toBe(run.data.approval.requestId);
        // 适配器声明的审批选项（引擎 wire 只给 tool_name/action，不含选项）。
        expect(run.asked?.options.map((option) => option.optionId)).toEqual([
          'approve',
          'approve_session',
          'reject',
        ]);
        expect(run.answerPost?.body).toEqual({ kind: 'approval', decision: 'approved' });
        expect(run.resolved?.optionId).toBe('approve');
        // 录制里引擎回执的 decision（已由 kimi.preserveKeys 保真）必须为 'approved'。
        expect(run.data.approval.recordedDecision).toBe('approved');
        const permissionCard = run.rig.driver.messages.find(
          (message) => message.kind === 'permission',
        );
        expect(permissionCard?.kind).toBe('permission');
        if (permissionCard?.kind === 'permission') {
          expect(permissionCard.answeredOptionId).toBe('approve');
          expect(permissionCard.options.map((option) => option.optionId)).toEqual([
            'approve',
            'approve_session',
            'reject',
          ]);
        }
        const toolCard = run.rig.driver.messages.find(
          (message) => message.kind === 'tool_call' && message.toolKind === 'execute',
        );
        expect(toolCard?.kind).toBe('tool_call');
        if (toolCard?.kind === 'tool_call') expect(toolCard.status).toBe('completed');
      }

      if (scenario === 'question-multi' && run.data.multi) {
        // 多问的核心不变量：每张卡都带回**自己的**答案（不能串答），且整单 POST 覆盖全部子问题。
        const cards = run.rig.driver.messages.filter(
          (message): message is Extract<UnifiedMessage, { kind: 'ask_user' }> =>
            message.kind === 'ask_user',
        );
        expect(cards.length).toBe(run.data.multi.steps.length);
        for (const [index, step] of run.data.multi.steps.entries()) {
          expect(cards[index]?.answeredOptionId, `第 ${index + 1} 张提问卡未带回答案`).toBe(
            step.optionId,
          );
        }
        const postedAnswers = asRecord(asRecord(run.answerPost?.body)?.answers);
        expect(Object.keys(postedAnswers ?? {})).toHaveLength(run.data.multi.steps.length);
        expect(run.resolved?.optionId).toBe(
          run.data.multi.steps[run.data.multi.steps.length - 1]!.optionId,
        );
      }

      if (scenario === 'subagent' && run.data.subagent) {
        const recorded = run.data.subagent;
        const card = run.rig.driver.messages.find(
          (message): message is Extract<UnifiedMessage, { kind: 'tool_call' }> =>
            message.kind === 'tool_call' && message.content?.taskPrompt !== undefined,
        );
        expect(card, '未找到带任务书的子代理卡').toBeTruthy();
        expect(card!.content?.taskPrompt).toBe(recorded.taskPrompt);
        // 开卡时 text 与任务书同源（渲染层靠相等去重）；终态 text 被结果正文覆盖。
        const opening = run.rig.driver.events.find(
          (event): event is Extract<EngineEvent, { type: 'tool.upsert' }> =>
            event.type === 'tool.upsert' &&
            event.toolCallId === recorded.toolCallId &&
            event.content?.taskPrompt !== undefined,
        );
        expect(opening?.content?.text).toBe(recorded.taskPrompt);
        if (card!.content?.text !== undefined) {
          expect(card!.content.text).toMatch(/^<text:length=\d+>$/);
        }
        expect(card!.content?.subagent?.agentType).toBe(recorded.agentType);
        expect(card!.status).toBe('completed');
        // 硬断言：扁平 task 帧的 model 必须落到卡上（漏接时卡只有 agentType）。
        expect(recorded.model).toBeTruthy();
        expect(card!.content?.subagent?.model).toBe(recorded.model);
        // child_agent_id = 子会话 id：卡的 transcriptIds 必须指向它（⤢/手机按此寻址）。
        expect(card!.content?.subagent?.transcriptIds).toEqual([recorded.agentId]);
        // 过程流必须非空（agent-0 的 thinking/正文；夹具里只有正文帧保留占位）。
        const transcript = card!.content?.progress?.transcript ?? [];
        expect(recorded.transcriptKinds.length).toBeGreaterThan(0);
        expect(transcript.length).toBeGreaterThan(0);
        expect(
          transcript.some(
            (entry) =>
              (entry.kind === 'text' || entry.kind === 'think') &&
              typeof entry.text === 'string' &&
              /^<text:length=\d+>$/.test(entry.text),
          ),
        ).toBe(true);
        // 远程投影同样要有模型 / transcriptIds / 过程流（手机端渲染依赖）。
        const remoteTask = run.rig.driver.remoteMessages.find(
          (message) => message.kind === 'tool_call' && message.task !== undefined,
        );
        expect(remoteTask?.kind).toBe('tool_call');
        if (remoteTask?.kind === 'tool_call') {
          expect(remoteTask.task?.subagent?.model).toBe(recorded.model);
          expect(remoteTask.task?.subagent?.transcriptIds).toEqual([recorded.agentId]);
          const remoteTranscript = remoteTask.task?.progress?.transcript ?? [];
          expect(remoteTranscript.length).toBeGreaterThan(0);
        }
        const taskFrame = run.data.recordedFrames.find(
          (frame) =>
            frame.type === 'task' &&
            frame.kind === 'subagent' &&
            frame.child_agent_id === recorded.agentId,
        );
        expect(taskFrame).toMatchObject({ model: recorded.model });
      }

      if (scenario === 'cancel') {
        expect(run.abortRequest?.path.endsWith(':abort')).toBe(true);
        expect(run.abortRequest?.body).toEqual({});
        const ended = run.rig.driver.events.filter((event) => event.type === 'turn.ended');
        expect(ended).toHaveLength(1);
        expect(ended[0]).toMatchObject({ stopReason: 'cancelled' });
      }

      if (scenario === 'question-background' && run.data.questionBackground) {
        const qbg = run.data.questionBackground;
        const steps = qbg.b === undefined ? [qbg.a] : [qbg.a, qbg.b];
        // 真机单卡件一问一答一次；合成件两张卡各答一次（不得少答，也不得补答）。
        expect(run.questionBackgroundAnswers).toHaveLength(steps.length);
        for (const answer of run.questionBackgroundAnswers ?? []) {
          expect(answer.post.body).toEqual({
            kind: 'question',
            method: 'click',
            answers: {
              q_0: { kind: 'single', option_id: answer.step.optionId },
            },
          });
        }
        // Order A：interaction(pending) 先于 tool_call ended；Order B：tool_call ended 先于 interaction(pending)。
        const frames = run.data.beforeFrames;
        const pendingIndex = (interactionId: string) =>
          frames.findIndex(
            (frame) =>
              frame.type === 'interaction' &&
              frame.status === 'pending' &&
              frame.interaction_id === interactionId,
          );
        const toolEndIndex = (interactionId: string) => {
          const item = frames.find(
            (frame) =>
              frame.type === 'item.ended' &&
              asRecord(frame.item)?.type === 'tool_call' &&
              asRecord(frame.item)?.interaction_id === interactionId,
          );
          return item === undefined ? -1 : frames.indexOf(item);
        };
        expect(pendingIndex(qbg.a.interactionId)).toBeGreaterThanOrEqual(0);
        expect(toolEndIndex(qbg.a.interactionId)).toBeGreaterThan(pendingIndex(qbg.a.interactionId));
        if (qbg.b !== undefined) {
          expect(qbg.singleBackground).toBe(false);
          expect(toolEndIndex(qbg.b.interactionId)).toBeGreaterThanOrEqual(0);
          expect(pendingIndex(qbg.b.interactionId)).toBeGreaterThan(toolEndIndex(qbg.b.interactionId));
        } else {
          // 真机单卡件：录制里只有这一张后台提问 interaction —— 第二张只可能来自回放侧伪造。
          expect(qbg.singleBackground).toBe(true);
          const questionIds = new Set(
            run.data.recordedFrames
              .filter((frame) => frame.type === 'interaction' && frame.kind === 'question')
              .map((frame) => String(frame.interaction_id ?? '')),
          );
          expect([...questionIds]).toEqual([qbg.a.interactionId]);
        }
      }

      if (scenario === 'edit') {
        const toolCard = run.rig.driver.messages.find(
          (message) => message.kind === 'tool_call',
        );
        expect(toolCard?.kind).toBe('tool_call');
        if (toolCard?.kind === 'tool_call') {
          expect(toolCard.locations ?? []).toEqual(
            expect.arrayContaining([`${run.data.cwd}/WIRE_EDIT.txt`]),
          );
          expect(toolCard.status).toBe('completed');
        }
        const terminal = run.rig.driver.events
          .filter(
            (event): event is Extract<EngineEvent, { type: 'tool.upsert' }> =>
              event.type === 'tool.upsert',
          )
          .find((event) => event.status === 'completed');
        expect(terminal?.locations ?? []).toEqual([`${run.data.cwd}/WIRE_EDIT.txt`]);
      }

      // ---- 结构层（expected.json）：全部不变量与场景断言通过后方允许写盘 ----
      if (mode === 'refresh') {
        writeExpected(REF_OF(scenario), summary);
      } else if (mode !== 'eval') {
        const expected = readExpected(REF_OF(scenario));
        expect(serialized).toBe(stableStringify(normalizeTurnEndOrder(expected)));
      }
    });

    if (scenario === 'question-background') {
      it('after-turn-end：turn.end 前不提前作答；turn.end 后唯一 POST/resolved 且答案定格', async () => {
        const mode = snapshotMode();
        assertRecordAllowed(mode);
        const run = await runScenario(scenario, { answerTiming: 'after-turn-end' });
        const qbg = run.data.questionBackground!;
        const steps = qbg.b === undefined ? [qbg.a] : [qbg.a, qbg.b];
        // 真机单卡件一问一答一次；合成件两张卡各一次。
        expect(run.questionBackgroundAnswers).toHaveLength(steps.length);
        const byRequest = new Map(
          (run.questionBackgroundAnswers ?? []).map((answer) => [answer.step.requestId, answer]),
        );
        for (const step of steps) {
          const answer = byRequest.get(step.requestId);
          expect(answer, `${step.requestId} 未在 turn.end 后作答`).toBeDefined();
          expect(answer?.post.body).toEqual({
            kind: 'question',
            method: 'click',
            answers: { q_0: { kind: 'single', option_id: step.optionId } },
          });
          expect(answer?.resolved.requestId).toBe(step.requestId);
          expect(answer?.resolved.optionId).toBe(step.optionId);
        }
        // 作答确实发生在第一个回合结束之后（检查点语义的事件级证据）。
        const firstTurnEndIndex = run.rig.driver.events.findIndex(
          (event) => event.type === 'turn.ended',
        );
        expect(firstTurnEndIndex).toBeGreaterThanOrEqual(0);
        for (const answer of run.questionBackgroundAnswers ?? []) {
          expect(run.rig.driver.events.indexOf(answer.resolved)).toBeGreaterThan(firstTurnEndIndex);
        }
        const cards = run.rig.driver.messages.filter(
          (message): message is Extract<UnifiedMessage, { kind: 'ask_user' }> =>
            message.kind === 'ask_user',
        );
        expect(cards).toHaveLength(steps.length);
        expect(cards.map((card) => card.answeredOptionId)).toEqual(steps.map((step) => step.optionId));
        expect(
          run.rig.driver.events.filter(
            (event) => event.type === 'turn.ended' && event.stopReason === 'cancelled',
          ),
        ).toEqual([]);
        const turnEnded = run.rig.driver.events.filter((event) => event.type === 'turn.ended');
        // 夹具里有几段真实回合就收几段：真机单卡件作答后会起后续回合（2 段）。
        expect(turnEnded).toHaveLength(qbg.turnEndCount);
        expect(turnEnded[0]).toMatchObject({ stopReason: 'end_turn' });
        // 答案在回合结束后送达，引擎自发的后续回合按 background 收口 —— 绝不是取消/中断。
        for (const event of turnEnded.slice(1)) expect(event.stopReason).toBe('background');
        expect(run.report.ok).toBe(true);
        expect(run.report.violations).toEqual([]);
        expect(run.rig.driver.errors).toEqual([]);
      });
    }
  });
}

describe('question-background 观察器作答时机声明', () => {
  it('默认 immediate；可由 options/extras 显式声明，非法值回落默认', () => {
    expect(createScenarioObserver('question-background', 'kimi').answerTiming).toBe('immediate');
    expect(
      createScenarioObserver('question-background', 'kimi', { answerTiming: 'after-tool-end' }).answerTiming,
    ).toBe('after-tool-end');
    expect(
      createScenarioObserver('question-background', 'kimi', {
        options: { answerTiming: 'after-turn-end' },
      }).answerTiming,
    ).toBe('after-turn-end');
    expect(
      createScenarioObserver('question-background', 'kimi', {
        extras: { answerTiming: 'after-tool-end' },
      }).answerTiming,
    ).toBe('after-tool-end');
    expect(
      createScenarioObserver('question-background', 'kimi', { answerTiming: 'sometimes' as AnswerTiming })
        .answerTiming,
    ).toBe('immediate');
  });
});

describe('kimi transcript 权威对账（KAP 1.0 没有 GET /interactions）', () => {
  it('失败工具触发按 agent GET transcript，真实往返收缺席卡；不再调用不存在的 /interactions', async () => {
    const cwd = mkdtempSync(join(state.dir, 'cwd-'));
    const server = await FakeKapServer.start();
    const rig = await startKimiPublicPipeline({ cwd, server });
    rigs.push(rig);
    await rig.driver.start();
    await server.waitForSubscription();

    server.sendInteraction({
      interactionId: 'int-transcript-probe',
      kind: 'approval',
      request: { tool_name: 'Shell', action: 'execute' },
    });
    await waitForEvent(
      rig,
      'permission.request',
      (event) => event.requestId === 'int-transcript-probe',
    );

    // 权威列表：主 agent 已不 pending（覆盖自动跟踪），其它 agent 默认空集。
    server.setPendingInteractions('main', []);
    server.sendConvFrame({
      type: 'turn.started',
      turn: {
        turn_id: 't_transcript_probe',
        ordinal: 1,
        kind: 'agent',
        status: 'running',
        started_at: '2026-11-24T05:00:00.000Z',
        steps: [],
      },
    });
    server.sendConvFrame({
      type: 'item.ended',
      turn_id: 't_transcript_probe',
      item: {
        type: 'tool_call',
        item_id: 'tc_transcript_probe',
        status: 'ended',
        outcome: 'failed',
        created_at: '2026-11-24T05:00:00.000Z',
        started_at: '2026-11-24T05:00:00.000Z',
        ended_at: '2026-11-24T05:00:00.000Z',
        name: 'Shell',
        interaction_id: 'int-transcript-probe',
      },
    });

    const transcriptGet = await server.waitForRequest(
      (request) =>
        request.method === 'GET' &&
        request.path === `/api/v1/sessions/${server.sessionId}/transcript`,
      'GET /sessions/:id/transcript?agent_id=main&page_size=1',
    );
    expect(transcriptGet.query?.agent_id).toBe('main');
    await waitForEvent(
      rig,
      'permission.resolved',
      (event) => event.requestId === 'int-transcript-probe',
    );
    expect(
      server.requests.filter(
        (request) => request.method === 'GET' && request.path.endsWith('/interactions'),
      ),
      '不得调用不存在的 GET /sessions/:id/interactions',
    ).toEqual([]);
    expect(
      server.requests.filter(
        (request) =>
          request.method === 'GET' &&
          request.path === `/api/v1/sessions/${server.sessionId}/transcript`,
      ),
    ).toHaveLength(1);
    await rig.driver.dispose();
  });
});

describe('kimi 对账 agent 域闭合（公开链路）', () => {
  async function startProbeRig(): Promise<{
    server: FakeKapServer;
    rig: KimiPublicPipeline;
  }> {
    const cwd = mkdtempSync(join(state.dir, 'cwd-'));
    const server = await FakeKapServer.start();
    const rig = await startKimiPublicPipeline({ cwd, server });
    rigs.push(rig);
    await rig.driver.start();
    await server.waitForSubscription();
    return { server, rig };
  }

  function sendFailedTool(server: FakeKapServer, interactionId: string, itemId: string): void {
    server.sendConvFrame({
      type: 'turn.started',
      turn: {
        turn_id: 't_agent_probe',
        ordinal: 1,
        kind: 'agent',
        status: 'running',
        started_at: '2026-11-24T06:00:00.000Z',
        steps: [],
      },
    });
    server.sendConvFrame({
      type: 'item.ended',
      turn_id: 't_agent_probe',
      item: {
        type: 'tool_call',
        item_id: itemId,
        status: 'ended',
        outcome: 'failed',
        created_at: '2026-11-24T06:00:00.000Z',
        started_at: '2026-11-24T06:00:00.000Z',
        ended_at: '2026-11-24T06:00:00.000Z',
        name: 'Shell',
        interaction_id: interactionId,
      },
    });
  }

  it('子代理 interaction 不在 subagentEvents 也按卡片 agent 查询；main 空列表不误收', async () => {
    const { server, rig } = await startProbeRig();
    const interactionId = 'int-child-agent';
    server.sendInteraction({
      agentId: 'agent-child',
      interactionId,
      kind: 'approval',
      request: { tool_name: 'Shell', action: 'execute' },
    });
    await waitForEvent(rig, 'permission.request', (event) => event.requestId === interactionId);
    server.setPendingInteractions('main', []);
    server.setPendingInteractions('agent-child', [interactionId]);
    sendFailedTool(server, interactionId, 'tc-child-agent');

    const childGet = await server.waitForRequest(
      (request) =>
        request.method === 'GET' &&
        request.path === `/api/v1/sessions/${server.sessionId}/transcript` &&
        request.query?.agent_id === 'agent-child',
      'GET transcript agent_id=agent-child',
    );
    expect(childGet.query?.page_size).toBe('1');
    expect(
      server.requests.some(
        (request) =>
          request.method === 'GET' &&
          request.path === `/api/v1/sessions/${server.sessionId}/transcript` &&
          request.query?.agent_id === 'main',
      ),
    ).toBe(true);
    await new Promise((r) => setTimeout(r, 30));
    expect(
      rig.driver.events.some(
        (event) => event.type === 'permission.resolved' && event.requestId === interactionId,
      ),
      'child 仍 pending 时不得按 main 空列表收卡',
    ).toBe(false);
    await rig.driver.dispose();
  });

  it('卡片所属 agent 未知时不收卡（只按 main 查询，保留卡片）', async () => {
    const { server, rig } = await startProbeRig();
    const interactionId = 'int-unknown-agent';
    server.sendInteraction({
      agentId: 'agent-unknown',
      interactionId,
      kind: 'approval',
      request: { tool_name: 'Shell', action: 'execute' },
    });
    await waitForEvent(rig, 'permission.request', (event) => event.requestId === interactionId);
    // 模拟台账丢失：卡片所属 agent 查不到。
    rig.adapter.interactionAgentIds.delete(interactionId);
    server.setPendingInteractions('main', []);
    server.setPendingInteractions('agent-unknown', []);
    sendFailedTool(server, interactionId, 'tc-unknown-agent');

    await server.waitForRequest(
      (request) =>
        request.method === 'GET' &&
        request.path === `/api/v1/sessions/${server.sessionId}/transcript` &&
        request.query?.agent_id === 'main',
      'GET transcript agent_id=main',
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(
      server.requests.some(
        (request) =>
          request.method === 'GET' &&
          request.path === `/api/v1/sessions/${server.sessionId}/transcript` &&
          request.query?.agent_id === 'agent-unknown',
      ),
      '未知 agent 不应进入查询域',
    ).toBe(false);
    expect(
      rig.driver.events.some(
        (event) => event.type === 'permission.resolved' && event.requestId === interactionId,
      ),
      '未知 agent 的卡不得被 resolve',
    ).toBe(false);
    await rig.driver.dispose();
  });
});
