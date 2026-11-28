import { createHash } from 'node:crypto';
import {
  isSwarmCoordinator,
  isSwarmDonePost,
  parseSwarmWakeupMessage,
  type SwarmSnapshot,
} from '@shared/swarmRail';
import type { SubagentTranscriptEntry, ToolCallStatus } from '@shared/types';
import { acpToolStatus } from '../acp/acpWire';
import type { SubagentCardModelSource, SubagentCardSignal } from '../ir';
import {
  extractTranscriptChildAnchors,
  isPartialBatchCount,
  reapplySettledTranscriptTimestamps,
  resolveSettledWindowWakeupGate,
  type SubagentReattachFloor,
} from './antigravitySubagentHydration';
export type { SubagentReattachFloor };
import type { ToolCardContentInput } from '../toolCard';
import {
  acpSwarmAction,
  acpSwarmTasksSignature,
  acpSwarmWorkerAction,
  acpSwarmWorkerName,
  acpToolOutputText,
  antigravityArg,
  isExplicitNonSwarmTool,
} from './antigravityAcp';
import type { AntigravityTaskCompletion } from './antigravityBackgroundTask';
import type { AntigravitySubagentFailure, AntigravitySubagentMessage } from './antigravityContinuation';
import { str } from './antigravityProtocol';
import type { AntigravitySubagentTailSnapshot } from './antigravitySubagentTranscript';
import { subagentViewOf } from './antigravityToolViews';
import type { AntigravityTranscriptStep } from './antigravityTranscriptWatch';
import { acpRecordProp, canonicalSwarmToolName, type SwarmControlToolName } from './dialect';

const MESSAGE_HEADER_RE = /\[Message\]([^\r\n]*?)\bcontent=/i;
const MESSAGE_TIMESTAMP_RE = /\btimestamp=([^\s\]]+)/i;
const SEND_MESSAGE_OK_RE = /\bMessage sent to\s+"([^"\s]+)"/i;
const SEND_MESSAGE_UUID_OK_RE =
  /\bMessage sent to\s+"([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})"\.?/i;
const SEND_MESSAGE_ERROR_RE =
  /\b(?:error|failed|not found|invalid|cannot|unable|denied|rejected|canceled|cancelled)\b/i;

const messageTimestamps = new WeakMap<AntigravitySubagentMessage, string>();
const failureTimestamps = new WeakMap<AntigravitySubagentFailure, string>();

export function rememberBounded<T>(set: Set<T>, key: T, max = 128): void {
  set.delete(key);
  set.add(key);
  while (set.size > max) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

export function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, max = 128): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/** 空回执的账本占位键：真实 child 未到前先占一条可结算/可撤销的后台账。 */
export function subagentPlaceholderKey(callId: string): string {
  return `call:${callId}`;
}

/** 普通 invoke_subagent 在 BackgroundTaskRegistry 中的任务键（第 2+ 波次带 wave 后缀避开终态粘滞）。 */
export function subagentDetailKey(callId: string, wave = 1): string {
  return wave <= 1 ? `subagent:${callId}` : `subagent:${callId}#wave:${String(wave)}`;
}

/** 子代理在 BackgroundLedger 中的活性键（第 1 波次沿用裸 childId，第 2+ 波次按 wave 递增避开 retired tombstone）。 */
export function subagentWaveLedgerKey(childId: string, wave: number): string {
  return wave <= 1 ? childId : `${childId}#wave:${String(wave)}`;
}

export function extractAntigravitySystemMessageTimestamp(raw: string): string | undefined {
  const header = MESSAGE_HEADER_RE.exec(raw)?.[1];
  return header ? MESSAGE_TIMESTAMP_RE.exec(header)?.[1]?.trim() || undefined : undefined;
}

export function tagSubagentMessageTimestamp(
  msg: AntigravitySubagentMessage | undefined,
  rawText: string,
): AntigravitySubagentMessage | undefined {
  if (!msg) return undefined;
  const ts = extractAntigravitySystemMessageTimestamp(rawText);
  if (ts) messageTimestamps.set(msg, ts);
  return msg;
}

export function subagentMessageTimestampOf(
  msg: AntigravitySubagentMessage | undefined,
): string | undefined {
  return msg ? messageTimestamps.get(msg) : undefined;
}

export function tagSubagentFailureTimestamp(
  failure: AntigravitySubagentFailure | undefined,
  rawText: string,
): AntigravitySubagentFailure | undefined {
  if (!failure) return undefined;
  const ts = extractAntigravitySystemMessageTimestamp(rawText);
  if (ts) failureTimestamps.set(failure, ts);
  return failure;
}

export function subagentFailureTimestampOf(
  failure: AntigravitySubagentFailure | undefined,
): string | undefined {
  return failure ? failureTimestamps.get(failure) : undefined;
}

export function subagentFailureHandledKey(failure: AntigravitySubagentFailure): string {
  const ts = failureTimestamps.get(failure);
  return ts
    ? `worker-failure:${failure.childId}:${ts}:${failure.detail}`
    : `worker-failure:${failure.childId}:${failure.detail}`;
}

export function subagentMessageDedupKey(
  childId: string,
  text: string,
  timestamp?: string,
): string {
  const digest = createHash('sha256').update(text).digest('base64url');
  return `${childId}#msg:${timestamp ?? ''}:${digest}`;
}

export function subagentHandledKey(params: {
  childId: string;
  text?: string;
  timestamp?: string;
  sessionId?: string;
}): string {
  const wakeup = params.text ? parseSwarmWakeupMessage(params.text) : undefined;
  if (wakeup) {
    const scopeId = params.sessionId || params.childId;
    return `${scopeId}#swarm:${String(wakeup.endSeq ?? wakeup.seq)}`;
  }
  if (params.text === undefined) return params.childId;
  return subagentMessageDedupKey(params.childId, params.text, params.timestamp);
}

export function clearChildTimestamplessHandledKeys(handled: Set<string>, childId: string): void {
  const prefix = `${childId}#msg::`;
  for (const key of [...handled]) {
    if (key.startsWith(prefix)) handled.delete(key);
  }
}

export interface AntigravityCallModelMeta {
  model?: string;
  modelSource?: SubagentCardModelSource;
  modelsUsed?: string[];
  stats?: AntigravitySubagentTailSnapshot['stats'];
}

export function splitSubagentTailSnapshot(
  snap: AntigravitySubagentTailSnapshot | undefined,
  prevMeta?: AntigravityCallModelMeta,
  partialBatch = false,
): {
  progress?: { line?: string; transcript?: SubagentTranscriptEntry[] };
  model?: string;
  modelSource?: SubagentCardModelSource;
  modelsUsed?: string[];
  stats?: AntigravitySubagentTailSnapshot['stats'];
} {
  const line = snap?.line;
  const transcript = snap?.transcript?.length ? snap.transcript : undefined;
  const progress =
    line !== undefined || transcript
      ? {
          ...(line !== undefined ? { line } : {}),
          ...(transcript ? { transcript } : {}),
        }
      : undefined;
  const mergedModels = [
    ...new Set(
      [prevMeta?.modelsUsed ?? prevMeta?.model ?? [], snap?.modelsUsed ?? snap?.model ?? []]
        .flat()
        .filter(Boolean),
    ),
  ];
  const model = mergedModels.at(-1);
  const modelsUsed = mergedModels.length > 1 ? mergedModels : undefined;
  const observedSnapModel = Boolean(snap?.model || snap?.modelsUsed?.length);
  const modelSource: SubagentCardModelSource | undefined = model
    ? observedSnapModel
      ? 'engine'
      : prevMeta?.modelSource
    : undefined;
  const stats = partialBatch && prevMeta?.stats ? prevMeta.stats : (snap?.stats ?? prevMeta?.stats);
  return {
    ...(progress ? { progress } : {}),
    ...(model ? { model } : {}),
    ...(modelSource ? { modelSource } : {}),
    ...(modelsUsed ? { modelsUsed } : {}),
    ...(stats ? { stats } : {}),
  };
}

export interface SubagentCallProgressMeta {
  turnId?: number;
  title: string;
  rawInput: Record<string, unknown>;
  transcriptIds: string[];
  model?: string;
  modelSource?: SubagentCardModelSource;
  modelsUsed?: string[];
  stats?: AntigravitySubagentTailSnapshot['stats'];
}

export interface SettledSubagentCallProgressMeta extends SubagentCallProgressMeta {
  lastSeq?: number;
  lastTextLen?: number;
  lastOutputLen?: number;
  lastOk?: boolean;
  settledTurnId?: number;
  childFloors?: Record<string, SubagentReattachFloor>;
  settledTsBySeq?: Record<number, number>;
  lastWakeupStepIndex?: number;
}

export function buildSubagentCallMeta(params: {
  turnId?: number;
  title: string;
  rawInput: Record<string, unknown>;
  transcriptIds: readonly string[];
  model?: string;
  modelSource?: SubagentCardModelSource;
  modelsUsed?: string[];
  stats?: AntigravitySubagentTailSnapshot['stats'];
}): SubagentCallProgressMeta {
  return {
    ...(params.turnId !== undefined ? { turnId: params.turnId } : {}),
    title: params.title,
    rawInput: params.rawInput,
    transcriptIds: [...params.transcriptIds],
    ...(params.model ? { model: params.model } : {}),
    ...(params.model && params.modelSource ? { modelSource: params.modelSource } : {}),
    ...(params.modelsUsed ? { modelsUsed: params.modelsUsed } : {}),
    ...(params.stats ? { stats: params.stats } : {}),
  };
}

export function buildSettledSubagentCallMeta(params: {
  turnId?: number;
  title: string;
  rawInput: Record<string, unknown>;
  transcriptIds: readonly string[];
  tail: ReturnType<typeof splitSubagentTailSnapshot> & { modelSource?: SubagentCardModelSource };
  prevLastSeq?: number;
  prevLastTextLen?: number;
  prevLastOutputLen?: number;
  prevLastOk?: boolean;
  settledTurnId?: number;
  prevChildFloors?: Readonly<Record<string, SubagentReattachFloor>>;
  prevSettledTsBySeq?: Readonly<Record<number, number>>;
  lastWakeupStepIndex?: number;
}): SettledSubagentCallProgressMeta {
  const lastEntry = params.tail.progress?.transcript?.at(-1);
  const lastSeq = lastEntry?.seq ?? params.prevLastSeq;
  const lastTextLen = lastEntry ? (lastEntry.text?.length ?? 0) : params.prevLastTextLen;
  const lastOutputLen = lastEntry ? (lastEntry.output?.length ?? 0) : params.prevLastOutputLen;
  const lastOk = lastEntry ? lastEntry.ok : params.prevLastOk;
  const anchors = extractTranscriptChildAnchors(
    params.transcriptIds,
    params.tail.progress?.transcript,
    {
      ...(params.prevChildFloors ? { childFloors: params.prevChildFloors } : {}),
      ...(params.prevSettledTsBySeq ? { settledTsBySeq: params.prevSettledTsBySeq } : {}),
    },
  );
  return {
    ...buildSubagentCallMeta({
      turnId: params.turnId,
      title: params.title,
      rawInput: params.rawInput,
      transcriptIds: params.transcriptIds,
      model: params.tail.model,
      ...(params.tail.model && params.tail.modelSource ? { modelSource: params.tail.modelSource } : {}),
      modelsUsed: params.tail.modelsUsed,
      stats: params.tail.stats,
    }),
    ...(lastSeq !== undefined ? { lastSeq } : {}),
    ...(lastTextLen !== undefined ? { lastTextLen } : {}),
    ...(lastOutputLen !== undefined ? { lastOutputLen } : {}),
    ...(lastOk !== undefined ? { lastOk } : {}),
    ...(params.settledTurnId !== undefined ? { settledTurnId: params.settledTurnId } : {}),
    ...(anchors.childFloors ? { childFloors: anchors.childFloors } : {}),
    ...(anchors.settledTsBySeq ? { settledTsBySeq: anchors.settledTsBySeq } : {}),
    ...(params.lastWakeupStepIndex !== undefined ? { lastWakeupStepIndex: params.lastWakeupStepIndex } : {}),
  };
}

export function buildSubagentMetaPayload(
  transcriptIds: readonly string[],
  tail: {
    model?: string;
    modelSource?: SubagentCardModelSource;
    modelsUsed?: string[];
    stats?: AntigravitySubagentTailSnapshot['stats'];
  },
  sessionFile: string | undefined,
  baseSubagent?: ToolCardContentInput['subagent'],
  wave?: number,
): ToolCardContentInput['subagent'] | undefined {
  const hasIds = transcriptIds.length > 0;
  const waveField = wave !== undefined && wave > 1 ? wave : undefined;
  if (!baseSubagent && !hasIds && !tail.model && !tail.stats && waveField === undefined) return undefined;
  const effectiveModelSource = tail.model
    ? (tail.modelSource ??
      baseSubagent?.modelSource ??
      (tail.model !== baseSubagent?.model ? 'engine' : undefined))
    : undefined;
  return {
    ...(baseSubagent ?? {}),
    ...(hasIds ? { transcriptIds: [...transcriptIds] } : {}),
    ...(sessionFile ? { sessionFile } : {}),
    ...(tail.model
      ? {
          model: tail.model,
          ...(effectiveModelSource ? { modelSource: effectiveModelSource } : {}),
          ...(tail.modelsUsed ? { modelsUsed: tail.modelsUsed } : {}),
        }
      : {}),
    ...(tail.stats ? { stats: tail.stats } : {}),
    ...(waveField !== undefined ? { wave: waveField } : {}),
  };
}

export function buildSubagentCardPayloads(
  opts: {
    callId: string;
    title: string;
    rawInput: Record<string, unknown>;
    status: 'in_progress' | 'completed' | 'failed' | 'canceled';
    phase: 'progress' | 'settled';
    transcriptIds: readonly string[];
    tail: ReturnType<typeof splitSubagentTailSnapshot> & { modelSource?: SubagentCardModelSource };
    isBackground: boolean;
    bgTracking: 'live' | 'detached';
    receipt?: boolean;
    text?: string;
    summary?: string;
    signalTurnId?: number;
    wave?: number;
  },
  sessionFile: string | undefined,
): {
  signal: SubagentCardSignal;
  update: Record<string, unknown>;
  extra: ToolCardContentInput;
} {
  const wave = opts.wave !== undefined && opts.wave > 1 ? opts.wave : undefined;
  const baseSubagent = subagentViewOf(opts.rawInput, {}, opts.status);
  const subagent = buildSubagentMetaPayload(
    opts.transcriptIds,
    opts.tail,
    sessionFile,
    baseSubagent,
    wave,
  );
  const signalModelSource = opts.tail.model
    ? (opts.tail.modelSource ??
      baseSubagent?.modelSource ??
      (opts.tail.model !== baseSubagent?.model ? 'engine' : undefined))
    : undefined;
  const signal: SubagentCardSignal = {
    kind: 'subagent.signal',
    phase: opts.phase,
    toolCallId: opts.callId,
    ...(opts.signalTurnId !== undefined ? { turnId: opts.signalTurnId } : {}),
    title: opts.title,
    ...(opts.phase === 'settled' ? { status: opts.status, immediate: true } : {}),
    ...(opts.summary !== undefined ? { summary: opts.summary } : {}),
    isBackground: opts.isBackground,
    ...(opts.receipt !== undefined ? { receipt: opts.receipt } : {}),
    bgTracking: opts.bgTracking,
    ...(subagent?.transcriptIds ? { transcriptIds: subagent.transcriptIds } : {}),
    ...(subagent?.sessionFile ? { sessionFile: subagent.sessionFile } : {}),
    ...(opts.tail.model ? { model: opts.tail.model, ...(signalModelSource ? { modelSource: signalModelSource } : {}) } : {}),
    ...(opts.tail.modelsUsed ? { modelsUsed: opts.tail.modelsUsed } : {}),
    ...(opts.tail.stats ? { stats: opts.tail.stats } : {}),
    ...(opts.tail.progress?.line !== undefined ? { line: opts.tail.progress.line } : {}),
    ...(opts.tail.progress?.transcript ? { transcript: opts.tail.progress.transcript } : {}),
    ...(wave !== undefined ? { wave } : {}),
    emitFrame: false,
  };
  const update: Record<string, unknown> = {
    toolCallId: opts.callId,
    kind: 'task',
    title: opts.title,
    status: opts.status,
    rawInput: opts.rawInput,
    ...(opts.text !== undefined
      ? { content: [{ type: 'content', content: { type: 'text', text: opts.text } }] }
      : {}),
  };
  const extra: ToolCardContentInput = {
    background: opts.isBackground,
    ...(opts.receipt !== undefined ? { receipt: opts.receipt } : {}),
    bgTracking: opts.bgTracking,
    ...(opts.text !== undefined ? { text: opts.text } : {}),
    ...(opts.tail.progress ? { progress: opts.tail.progress } : {}),
    ...(subagent ? { subagent } : {}),
  };
  return { signal, update, extra };
}

export function resolveSwarmControlDispatch(params: {
  callId: string;
  update: Record<string, unknown>;
  rawInput: Record<string, unknown> | undefined;
  terminalStatus: boolean;
  receiptStatus: ToolCallStatus | undefined;
  callToolNames: Map<string, SwarmControlToolName>;
}): {
  isSwarmControlTool: boolean;
  parkedOnWait: boolean;
  postedTurn: boolean;
} {
  const canonicalTool = !isExplicitNonSwarmTool(params.update, params.rawInput)
    ? canonicalSwarmToolName(str(params.update.name)) ??
      canonicalSwarmToolName(antigravityArg(params.rawInput, 'toolName', 'name')) ??
      canonicalSwarmToolName(str(params.update.title)) ??
      params.callToolNames.get(params.callId) ??
      (acpSwarmWorkerAction(params.update, params.rawInput) ? 'swarm' : undefined)
    : undefined;
  if (canonicalTool) {
    if (params.terminalStatus) params.callToolNames.delete(params.callId);
    else params.callToolNames.set(params.callId, canonicalTool);
  }
  const parkedOnWait = canonicalTool === 'swarm_wait' && params.receiptStatus === 'completed';
  let postedTurn = false;
  if (canonicalTool === 'post_message' && params.receiptStatus === 'completed') {
    const posted = antigravityArg(params.rawInput, 'message', 'text') ?? '';
    if (posted.length > 0 && !isSwarmDonePost(posted)) postedTurn = true;
  }
  return {
    isSwarmControlTool: canonicalTool !== undefined,
    parkedOnWait,
    postedTurn,
  };
}

export interface SwarmPostLookupLike {
  snapshot: SwarmSnapshot;
  post?: { agent?: string; text: string };
  member?: SwarmSnapshot['members'][number];
}

export type SwarmWakeupResolution =
  | { kind: 'short-circuit'; accept: boolean }
  | { kind: 'settle'; targetChildId: string; message: AntigravitySubagentMessage; expectContinuation: boolean };

export function resolveSwarmWakeupDecision(params: {
  resolved: SwarmPostLookupLike;
  seen: boolean;
  allowContinuation: boolean;
  originalChildId: string;
  lookupLatestMemberPost: (conversationId: string) => SwarmPostLookupLike;
}): SwarmWakeupResolution {
  const { resolved, seen, allowContinuation, originalChildId } = params;
  if (resolved.snapshot.status !== 'ok') {
    return { kind: 'short-circuit', accept: !seen };
  }
  const coord = resolved.snapshot.members.find((m) => isSwarmCoordinator(m));
  const anyWorking = resolved.snapshot.members.some((m) => m.state === 'working');
  const hasUnread = resolved.snapshot.headSeq > (coord?.lastReadSeq ?? 0);
  const expectContinuation = allowContinuation && !resolved.snapshot.swarmDone && (anyWorking || hasUnread);

  const authorMember = resolved.post?.agent
    ? resolved.snapshot.members.find((m) => m.name === resolved.post?.agent)
    : undefined;
  const nonCoordAuthor = authorMember && !isSwarmCoordinator(authorMember) ? authorMember : undefined;
  const nonCoordSender =
    resolved.member && !isSwarmCoordinator(resolved.member) ? resolved.member : undefined;
  const targetMember = nonCoordAuthor ?? nonCoordSender;
  const targetChildId = targetMember?.conversationId ?? originalChildId;

  if (targetMember?.auxiliary) {
    return { kind: 'short-circuit', accept: !seen && expectContinuation };
  }
  const finished = Boolean(
    (resolved.post && isSwarmDonePost(resolved.post.text)) ||
    targetMember?.completed ||
    targetMember?.killed ||
    resolved.snapshot.swarmDone,
  );
  if (!finished) {
    return { kind: 'short-circuit', accept: !seen };
  }
  let postText = resolved.post?.text;
  if (
    targetMember?.conversationId &&
    (resolved.post?.agent !== targetMember.name ||
      (!isSwarmDonePost(postText ?? '') && targetMember.completed))
  ) {
    const memberLatest = params.lookupLatestMemberPost(targetMember.conversationId);
    postText = memberLatest.post?.text ?? postText;
  }
  return {
    kind: 'settle',
    targetChildId,
    message: {
      childId: targetChildId,
      text: postText ?? (targetMember?.killed ? 'Retired' : ''),
    },
    expectContinuation,
  };
}

export function collectActiveExtraSwarmMembers(
  snap: SwarmSnapshot,
  hasChild: (childId: string) => boolean,
  hasUnboundWorkerName: (name: string) => boolean,
): Map<string, string> {
  const activeExtra = new Map<string, string>();
  if (snap.swarmDone) return activeExtra;
  for (const member of snap.members) {
    if (isSwarmCoordinator(member) || member.auxiliary || !member.conversationId) continue;
    if (member.completed || member.killed || member.state !== 'working') continue;
    if (hasChild(member.conversationId)) continue;
    if (hasUnboundWorkerName(member.name)) continue;
    activeExtra.set(member.conversationId, member.name);
  }
  return activeExtra;
}

function isSendMessageToolName(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === 'send_message' || normalized === 'run send_message';
}

/** 判定 Antigravity `send_message` 原生结果是否为有效送达（拦截软错误，提取可选收件人）。 */
export function parseAntigravitySendMessageResult(outputText?: string): {
  ok: boolean;
  recipient?: string;
} {
  const text = outputText ?? '';
  const okMatch = SEND_MESSAGE_OK_RE.exec(text);
  if (text && !okMatch && SEND_MESSAGE_ERROR_RE.test(text)) {
    return { ok: false };
  }
  const recipient = okMatch?.[1]?.trim();
  return recipient ? { ok: true, recipient } : { ok: true };
}

/** 识别父会话成功向子代理发出的 `send_message` 工具调用，忽略进行中/失败/取消及普通命令误匹配。 */
export function extractAntigravitySendMessageRecipient(input: {
  update: Record<string, unknown>;
  rawInput?: Record<string, unknown>;
  status?: ToolCallStatus;
  title?: string;
  toolName?: string;
}): string | undefined {
  const receiptStatus = acpToolStatus(input.update.status) ?? input.status;
  if (receiptStatus !== 'completed') return undefined;
  if (input.update.kind === 'execute' || antigravityArg(input.rawInput, 'CommandLine') !== undefined) {
    return undefined;
  }
  if (
    typeof input.update.kind === 'string' &&
    input.update.kind !== '' &&
    input.update.kind !== 'other'
  ) {
    return undefined;
  }
  const candidates = [
    str(input.update.name),
    antigravityArg(input.rawInput, 'toolName', 'name'),
    input.toolName,
    str(input.update.title),
    input.title,
  ];
  const explicitMatch = candidates.some((candidate) => isSendMessageToolName(candidate));
  if (!explicitMatch) {
    const explicitName =
      str(input.update.name) ??
      antigravityArg(input.rawInput, 'toolName', 'name') ??
      input.toolName;
    const rawTitle = (str(input.update.title) ?? input.title)?.trim();
    if (explicitName || (rawTitle && /^run\s+\S+/i.test(rawTitle))) return undefined;
    if (
      antigravityArg(input.rawInput, 'Recipient') === undefined ||
      antigravityArg(input.rawInput, 'Message') === undefined
    ) {
      return undefined;
    }
  }
  const outputText = acpToolOutputText(input.update) ?? '';
  const parsed = parseAntigravitySendMessageResult(outputText);
  if (!parsed.ok) return undefined;
  const recipient =
    antigravityArg(input.rawInput, 'Recipient', 'recipient')?.trim() || parsed.recipient;
  return recipient || undefined;
}

function transcriptGenericStatus(status: string): ToolCallStatus {
  switch (status.toUpperCase()) {
    case 'RUNNING':
      return 'in_progress';
    case 'PENDING':
      return 'pending';
    case 'ERROR':
    case 'INVALID':
      return 'failed';
    case 'CANCELED':
    case 'CANCELLED':
    case 'SKIPPED':
      return 'canceled';
    default:
      return 'completed';
  }
}

export interface TranscriptWindowRouteCallbacks {
  onBeforeSubagentSteps(): void;
  onSwarmSubagentMessage(msg: AntigravitySubagentMessage, hasLaterPlanner: boolean): void;
  onMarkSubagentMessageHandled(msg: AntigravitySubagentMessage): void;
  onMarkSubagentFailureHandled(failure: AntigravitySubagentFailure): void;
  onFinalSubagentMessage(
    childId: string,
    msg: AntigravitySubagentMessage,
    hasLaterPlanner: boolean,
    hadWakeupBefore: boolean,
    lastWakeupStepIndex?: number,
    wakeupCount?: number,
  ): void;
  onFinalSubagentFailure(
    childId: string,
    failure: AntigravitySubagentFailure,
    hadWakeupBefore: boolean,
    lastWakeupStepIndex?: number,
    wakeupCount?: number,
  ): void;
  onTrailingSubagentWakeup(childId: string, wakeupCount: number): void;
  onWorkflowPlannerCall(call: { resultStepIndex: number; name: string; args: Record<string, unknown> }): void;
  onGenericStep(step: Extract<AntigravityTranscriptStep, { kind: 'generic' }>): boolean;
  onBackgroundTaskStarted(taskId: string): void;
  onTaskCompletion(task: AntigravityTaskCompletion, startedTaskIds: ReadonlySet<string>): void;
}

interface ChildWindowTimeline {
  messages: Array<{ stepIndex: number; message: AntigravitySubagentMessage }>;
  failures: Array<{ stepIndex: number; failure: AntigravitySubagentFailure }>;
  wakeups: Array<{ stepIndex: number }>;
}

/** 统一路由转录窗口步骤：同窗口同 childId 多轮 subagentMessage 只按末轮净结算并标记前序已消费，同时识别窗口内 send_message 复醒。 */
export function routeTranscriptWindowSteps(
  steps: readonly AntigravityTranscriptStep[],
  cb: TranscriptWindowRouteCallbacks,
): void {
  let maxPlannerStepIndex = -1;
  const sendMessageCalls = new Map<number, Record<string, unknown>>();
  for (const step of steps) {
    if (step.kind !== 'planner') continue;
    if (step.stepIndex > maxPlannerStepIndex) maxPlannerStepIndex = step.stepIndex;
    for (const call of step.toolCalls) {
      if (call.name.toLowerCase() === 'send_message') {
        sendMessageCalls.set(call.resultStepIndex, call.args);
      }
    }
  }

  const swarmMessages: Array<{ stepIndex: number; message: AntigravitySubagentMessage }> = [];
  const timelines = new Map<string, ChildWindowTimeline>();
  const ensureTimeline = (childId: string): ChildWindowTimeline => {
    let entry = timelines.get(childId);
    if (!entry) {
      entry = { messages: [], failures: [], wakeups: [] };
      timelines.set(childId, entry);
    }
    return entry;
  };

  for (const step of steps) {
    if (step.kind === 'system' && step.subagentFailure) {
      ensureTimeline(step.subagentFailure.childId).failures.push({
        stepIndex: step.stepIndex,
        failure: step.subagentFailure,
      });
      continue;
    }
    if (step.kind === 'system' && step.subagentMessage) {
      if (parseSwarmWakeupMessage(step.subagentMessage.text)) {
        swarmMessages.push({ stepIndex: step.stepIndex, message: step.subagentMessage });
      } else {
        ensureTimeline(step.subagentMessage.childId).messages.push({
          stepIndex: step.stepIndex,
          message: step.subagentMessage,
        });
      }
      continue;
    }
    if (step.kind === 'generic') {
      const status = transcriptGenericStatus(step.status);
      const args = sendMessageCalls.get(step.stepIndex);
      let recipient: string | undefined;
      if (args) {
        const text = step.content ?? step.error;
        recipient = extractAntigravitySendMessageRecipient({
          update: {
            status,
            ...(text ? { content: [{ type: 'content', content: { type: 'text', text } }] } : {}),
          },
          rawInput: { name: 'send_message', ...args },
          status,
          toolName: 'send_message',
        });
      } else if (status === 'completed' && step.content) {
        recipient = SEND_MESSAGE_UUID_OK_RE.exec(step.content)?.[1];
      }
      if (recipient) {
        ensureTimeline(recipient).wakeups.push({ stepIndex: step.stepIndex });
      }
    }
  }

  if (swarmMessages.length > 0 || timelines.size > 0) {
    cb.onBeforeSubagentSteps();
  }

  for (const item of swarmMessages) {
    cb.onSwarmSubagentMessage(item.message, maxPlannerStepIndex > item.stepIndex);
  }

  for (const [childId, tl] of timelines) {
    const lastMsg = tl.messages.at(-1);
    const lastFail = tl.failures.at(-1);
    const lastWake = tl.wakeups.at(-1);
    const msgIdx = lastMsg?.stepIndex ?? -1;
    const failIdx = lastFail?.stepIndex ?? -1;
    const wakeIdx = lastWake?.stepIndex ?? -1;

    if (wakeIdx > msgIdx && wakeIdx > failIdx) {
      for (const item of tl.messages) cb.onMarkSubagentMessageHandled(item.message);
      for (const item of tl.failures) cb.onMarkSubagentFailureHandled(item.failure);
      cb.onTrailingSubagentWakeup(childId, tl.wakeups.length);
      continue;
    }
    if (failIdx > msgIdx && lastFail) {
      for (const item of tl.messages) cb.onMarkSubagentMessageHandled(item.message);
      for (let i = 0; i < tl.failures.length - 1; i += 1) {
        cb.onMarkSubagentFailureHandled(tl.failures[i]!.failure);
      }
      let failWakeupCount = 0;
      let lastFailWakeupStepIndex: number | undefined;
      for (const w of tl.wakeups) {
        if (w.stepIndex < failIdx) {
          failWakeupCount += 1;
          lastFailWakeupStepIndex = w.stepIndex;
        }
      }
      cb.onFinalSubagentFailure(
        childId,
        lastFail.failure,
        lastFailWakeupStepIndex !== undefined,
        lastFailWakeupStepIndex,
        failWakeupCount > 0 ? failWakeupCount : undefined,
      );
      continue;
    }
    if (lastMsg) {
      for (let i = 0; i < tl.messages.length - 1; i += 1) {
        cb.onMarkSubagentMessageHandled(tl.messages[i]!.message);
      }
      for (const item of tl.failures) cb.onMarkSubagentFailureHandled(item.failure);
      let msgWakeupCount = 0;
      let lastWakeupStepIndex: number | undefined;
      for (const w of tl.wakeups) {
        if (w.stepIndex < msgIdx) {
          msgWakeupCount += 1;
          lastWakeupStepIndex = w.stepIndex;
        }
      }
      cb.onFinalSubagentMessage(
        childId,
        lastMsg.message,
        maxPlannerStepIndex > msgIdx,
        lastWakeupStepIndex !== undefined,
        lastWakeupStepIndex,
        msgWakeupCount > 0 ? msgWakeupCount : undefined,
      );
    }
  }

  const startedTaskIds = new Set<string>();
  for (const step of steps) {
    if (step.kind === 'planner') {
      for (const call of step.toolCalls) {
        if (call.name.toLowerCase() === 'run_workflow') cb.onWorkflowPlannerCall(call);
      }
      continue;
    }
    if (step.kind === 'generic') {
      const workflowClaimed = cb.onGenericStep(step);
      if (!workflowClaimed && step.status === 'RUNNING' && step.backgroundTaskId) {
        startedTaskIds.add(step.backgroundTaskId);
        cb.onBackgroundTaskStarted(step.backgroundTaskId);
      }
      continue;
    }
    if (step.kind === 'system' && step.taskCompletion) {
      cb.onTaskCompletion(step.taskCompletion, startedTaskIds);
    }
  }
}

/** 预发送未读尾段冲刷前：同 childId 多条非 Swarm subagentMessage 仅保留末条，前序标已消费。 */
export function coalesceUnreadSubagentSteps(
  steps: readonly AntigravityTranscriptStep[],
  markHandled: (msg: AntigravitySubagentMessage) => void,
): AntigravityTranscriptStep[] {
  const lastIndexByChild = new Map<string, number>();
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i]!;
    if (
      step.kind === 'system' &&
      step.subagentMessage &&
      !parseSwarmWakeupMessage(step.subagentMessage.text)
    ) {
      lastIndexByChild.set(step.subagentMessage.childId, i);
    }
  }
  const out: AntigravityTranscriptStep[] = [];
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i]!;
    if (
      step.kind === 'system' &&
      step.subagentMessage &&
      !parseSwarmWakeupMessage(step.subagentMessage.text) &&
      lastIndexByChild.get(step.subagentMessage.childId) !== i
    ) {
      markHandled(step.subagentMessage);
      continue;
    }
    out.push(step);
  }
  return out;
}

export interface AntigravitySubagentDispatchEvidence {
  resultStepIndex: number;
  rawInput: Record<string, unknown>;
  childIds: readonly string[];
}

export interface AntigravitySubagentCall {
  callId: string;
  title: string;
  rawInput: Record<string, unknown>;
}

export interface AntigravitySubagentCompletion extends AntigravitySubagentCall {
  done: boolean;
  text: string;
  transcriptIds: readonly string[];
}

/** 中断时交还给适配器的调用快照；`tracked` 是仍在账本里的成员。 */
export interface AntigravitySubagentInterruptedCall {
  callId: string;
  title: string;
  rawInput: Record<string, unknown>;
  transcriptIds: string[];
  tracked: string[];
}

export interface AntigravitySubagentDetachedCall extends AntigravitySubagentCall {
  transcriptIds: string[];
  detached: boolean;
}

export interface AntigravitySubagentInterrupt {
  active: AntigravitySubagentInterruptedCall[];
  unbound: AntigravitySubagentInterruptedCall[];
}

interface ActiveCall extends AntigravitySubagentCall {
  transcriptIds: string[];
  remaining: Set<string>;
  results: Map<string, string>;
}

function normalizeSwarmField(val: unknown): string {
  if (val === undefined || val === null) return '';
  if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
    return String(val).trim();
  }
  return JSON.stringify(val);
}

export function sameSwarmAddInput(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  if (acpSwarmAction(a) !== 'add' || acpSwarmAction(b) !== 'add') return false;
  const briefA = antigravityArg(a, 'brief') ?? '';
  const briefB = antigravityArg(b, 'brief') ?? '';
  const tasksA = acpSwarmTasksSignature(a) ?? '';
  const tasksB = acpSwarmTasksSignature(b) ?? '';
  if (!briefA && !tasksA) return false;
  return (
    briefA === briefB &&
    tasksA === tasksB &&
    acpSwarmWorkerName(a) === acpSwarmWorkerName(b) &&
    normalizeSwarmField(acpRecordProp(a, 'model')) === normalizeSwarmField(acpRecordProp(b, 'model')) &&
    normalizeSwarmField(acpRecordProp(a, 'workspace', 'workspace_mode')) ===
      normalizeSwarmField(acpRecordProp(b, 'workspace', 'workspace_mode')) &&
    normalizeSwarmField(acpRecordProp(a, 'role')) === normalizeSwarmField(acpRecordProp(b, 'role')) &&
    normalizeSwarmField(acpRecordProp(a, 'n')) === normalizeSwarmField(acpRecordProp(b, 'n')) &&
    normalizeSwarmField(acpRecordProp(a, 'channels')) ===
      normalizeSwarmField(acpRecordProp(b, 'channels'))
  );
}

export interface AntigravityAuxiliarySubagentCall {
  callId: string;
  title: string;
  rawInput: Record<string, unknown>;
}

/** 匹配未绑定的辅助 swarm(add) 调用（纯函数，不修改状态）。 */
export function matchUnboundAuxiliarySubagent(
  unbound: ReadonlyMap<string, AntigravityAuxiliarySubagentCall>,
  claimedAuxChildren: ReadonlySet<string>,
  wasChildClaimed: (childId: string) => boolean,
  evidence: AntigravitySubagentDispatchEvidence,
): AntigravityAuxiliarySubagentCall | undefined {
  if (
    acpSwarmAction(evidence.rawInput) !== 'add' ||
    evidence.childIds.length === 0 ||
    evidence.childIds.some((id) => claimedAuxChildren.has(id) || wasChildClaimed(id))
  ) {
    return undefined;
  }
  const matches = [...unbound.values()].filter((entry) =>
    sameSwarmAddInput(entry.rawInput, evidence.rawInput),
  );
  return matches.length === 1 ? matches[0] : undefined;
}

function sameBrief(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const swarmA = acpSwarmAction(a);
  const swarmB = acpSwarmAction(b);
  if (swarmA === 'add' || swarmB === 'add') {
    return sameSwarmAddInput(a, b);
  }
  const prompt = antigravityArg(a, 'prompt');
  if (!prompt || prompt !== antigravityArg(b, 'prompt')) return false;
  return antigravityArg(a, 'role') === antigravityArg(b, 'role')
    && antigravityArg(a, 'typename') === antigravityArg(b, 'typename');
}

export interface AntigravityHistoricalSubagentCall extends AntigravitySubagentCall {
  transcriptIds: string[];
  isSwarm: boolean;
}

export interface AntigravityReactivatedSubagent extends AntigravitySubagentCall {
  childId: string;
  transcriptIds: string[];
  wave: number;
  reopenedCard: boolean;
  ledgerKey: string;
}

/** ACP 工具回执与 agy 子会话消息之间的关联；不持有任何 UI 状态。 */
export class AntigravitySubagentLifecycle {
  private readonly active = new Map<string, ActiveCall>();
  private readonly childOwners = new Map<string, string>();
  private readonly claimedChildren = new Set<string>();
  private readonly unbound = new Map<string, AntigravitySubagentCall>();
  private readonly settled = new Set<string>();
  private readonly detached = new Set<string>();
  private readonly historicalByCall = new Map<string, AntigravityHistoricalSubagentCall>();
  private readonly historicalChildToCall = new Map<string, string>();
  private readonly callWaves = new Map<string, number>();
  private readonly childWaves = new Map<string, number>();
  private readonly activeLedgerKeys = new Map<string, string>();

  get bindingPendingCount(): number {
    return this.unbound.size;
  }

  get activeCallCount(): number {
    return this.active.size;
  }

  get historicalCallCount(): number {
    return this.historicalByCall.size;
  }

  hasActiveMatching(predicate: (rawInput: Record<string, unknown>) => boolean): boolean {
    for (const call of this.active.values()) {
      if (predicate(call.rawInput)) return true;
    }
    return false;
  }

  hasUnboundMatching(predicate: (rawInput: Record<string, unknown>) => boolean): boolean {
    for (const call of this.unbound.values()) {
      if (predicate(call.rawInput)) return true;
    }
    return false;
  }

  track(call: AntigravitySubagentCall, childIds: readonly string[]): string[] {
    if (this.settled.has(call.callId) || this.detached.has(call.callId)) return [];
    const active = this.active.get(call.callId);
    if (childIds.length === 0) {
      if (!active) this.unbound.set(call.callId, { ...call, rawInput: { ...call.rawInput } });
      return [];
    }
    // 同一 call 已持有的成员（含已完成的）不重复进入 remaining；已被其它 call
    // 认领的 child 也不抢 —— 否则重复帧会把已结算成员重新挂成永久 pending。
    const owned = [...new Set(childIds)].filter((childId) =>
      !active?.transcriptIds.includes(childId) && !this.claimedByOther(childId, call.callId));
    if (owned.length === 0) {
      if (!active) this.unbound.set(call.callId, { ...call, rawInput: { ...call.rawInput } });
      return [];
    }
    this.unbound.delete(call.callId);
    const target: ActiveCall = active ?? {
      ...call,
      rawInput: { ...call.rawInput },
      transcriptIds: [],
      remaining: new Set<string>(),
      results: new Map<string, string>(),
    };
    if (!active) {
      this.active.set(call.callId, target);
      if (!this.callWaves.has(call.callId)) this.callWaves.set(call.callId, 1);
    }
    const wave = this.callWaves.get(call.callId) ?? 1;
    for (const childId of owned) {
      target.remaining.add(childId);
      target.transcriptIds.push(childId);
      this.childOwners.set(childId, call.callId);
      const childWave = Math.max(this.childWaves.get(childId) ?? 1, wave);
      this.childWaves.set(childId, childWave);
      this.activeLedgerKeys.set(childId, subagentWaveLedgerKey(childId, childWave));
      this.remember(this.claimedChildren, childId, 512);
    }
    this.recordHistoricalCall(target);
    return owned;
  }

  /** 按历史已结算的普通原生子代理复醒新波次；正在运行、未知成员或 Swarm Worker 返回 undefined。 */
  reactivate(childId: string): AntigravityReactivatedSubagent | undefined {
    if (this.childOwners.has(childId)) return undefined;
    const callId = this.historicalChildToCall.get(childId);
    const hist = callId ? this.historicalByCall.get(callId) : undefined;
    if (!callId || !hist || hist.isSwarm) return undefined;
    this.settled.delete(callId);
    this.detached.delete(callId);
    const prevCallWave = this.callWaves.get(callId) ?? 1;
    const nextChildWave = (this.childWaves.get(childId) ?? 1) + 1;
    this.childWaves.set(childId, nextChildWave);
    const existing = this.active.get(callId);
    const wave = existing
      ? Math.max(prevCallWave, nextChildWave)
      : Math.max(prevCallWave + 1, nextChildWave);
    this.callWaves.set(callId, wave);
    const ledgerKey = subagentWaveLedgerKey(childId, nextChildWave);
    if (existing) {
      existing.remaining.add(childId);
      existing.results.delete(childId);
      if (!existing.transcriptIds.includes(childId)) existing.transcriptIds.push(childId);
    } else {
      this.active.set(callId, {
        callId: hist.callId,
        title: hist.title,
        rawInput: { ...hist.rawInput },
        transcriptIds: [...hist.transcriptIds],
        remaining: new Set([childId]),
        results: new Map(),
      });
    }
    this.childOwners.set(childId, callId);
    this.activeLedgerKeys.set(childId, ledgerKey);
    return {
      callId: hist.callId,
      title: hist.title,
      rawInput: { ...hist.rawInput },
      childId,
      transcriptIds: [...hist.transcriptIds],
      wave,
      reopenedCard: !existing,
      ledgerKey,
    };
  }

  historicalCallForChild(childId: string): AntigravityHistoricalSubagentCall | undefined {
    const callId = this.historicalChildToCall.get(childId);
    return callId ? this.historicalByCall.get(callId) : undefined;
  }

  /** 同窗直结波次（未先经过 reactivate）：为历史子代理递增 wave 并回传新代次。 */
  advanceSettledWave(childId: string): { callId: string; wave: number } | undefined {
    const callId = this.historicalChildToCall.get(childId);
    const hist = callId ? this.historicalByCall.get(callId) : undefined;
    if (!callId || !hist || hist.isSwarm) return undefined;
    const wave = (this.callWaves.get(callId) ?? 1) + 1;
    this.callWaves.set(callId, wave);
    return { callId, wave };
  }

  /** 从持久化历史消息恢复已结清子代理台账与 wave（支持重启/空闲挂起后原卡续跑）。 */
  hydrateHistoricalCalls(
    entries: readonly (AntigravityHistoricalSubagentCall & { wave?: number })[],
  ): void {
    for (const entry of entries) {
      if (!entry.callId || entry.transcriptIds.length === 0) continue;
      if (this.active.has(entry.callId)) continue;
      if (!this.historicalByCall.has(entry.callId)) {
        this.historicalByCall.set(entry.callId, {
          callId: entry.callId,
          title: entry.title,
          rawInput: { ...entry.rawInput },
          transcriptIds: [...entry.transcriptIds],
          isSwarm: entry.isSwarm,
        });
      }
      for (const childId of entry.transcriptIds) {
        if (!this.historicalChildToCall.has(childId)) {
          this.historicalChildToCall.set(childId, entry.callId);
        }
        this.remember(this.claimedChildren, childId, 512);
      }
      const prevWave = this.callWaves.get(entry.callId) ?? 1;
      const hydratedWave = Math.max(prevWave, entry.wave ?? 1);
      this.callWaves.set(entry.callId, hydratedWave);
      for (const childId of entry.transcriptIds) {
        this.childWaves.set(childId, Math.max(this.childWaves.get(childId) ?? 1, hydratedWave));
      }
      this.remember(this.settled, entry.callId);
    }
  }

  ledgerKeyOf(childId: string): string {
    return this.activeLedgerKeys.get(childId) ?? childId;
  }

  callWaveOf(callId: string): number {
    return this.callWaves.get(callId) ?? 1;
  }

  callWaveOfChild(childId: string): number {
    const callId = this.childOwners.get(childId) ?? this.historicalChildToCall.get(childId);
    return callId ? (this.callWaves.get(callId) ?? 1) : 1;
  }

  snapshotActiveLedgerKeys(): Map<string, string> {
    return new Map(this.activeLedgerKeys);
  }

  snapshotActiveCallWaves(): Map<string, number> {
    const out = new Map<string, number>();
    for (const callId of this.active.keys()) out.set(callId, this.callWaves.get(callId) ?? 1);
    return out;
  }

  bind(evidence: AntigravitySubagentDispatchEvidence): (AntigravitySubagentCall & { childIds: string[] }) | undefined {
    // 已归属或历史曾绑定/结算的 child 不得再作为候选：防止同任务书多波次/跨回合把新调用劫持到已死旧子会话。
    const childIds = [...new Set(evidence.childIds)].filter((childId) => !this.wasChildClaimed(childId));
    if (childIds.length === 0) return undefined;
    const candidates = [...this.unbound.values()].filter((call) => sameBrief(call.rawInput, evidence.rawInput));
    if (candidates.length !== 1) return undefined;
    const call = candidates[0]!;
    return { ...call, rawInput: { ...call.rawInput, ...evidence.rawInput }, childIds };
  }

  complete(childId: string, text: string): AntigravitySubagentCompletion | undefined {
    const callId = this.childOwners.get(childId);
    const call = callId ? this.active.get(callId) : undefined;
    if (!callId || !call?.remaining.delete(childId)) return undefined;
    this.childOwners.delete(childId);
    this.activeLedgerKeys.delete(childId);
    call.results.set(childId, text);
    const done = call.remaining.size === 0;
    const result = {
      callId: call.callId,
      title: call.title,
      rawInput: call.rawInput,
      done,
      // 只聚合真正到达的成员结果；空段不产生分隔符，空结果保持空正文。
      text: call.transcriptIds.flatMap((id) => {
        const value = call.results.get(id);
        return value === undefined || value.length === 0 ? [] : [value];
      }).join('\n\n'),
      transcriptIds: [...call.transcriptIds],
    };
    if (done) {
      this.active.delete(callId);
      this.remember(this.settled, callId);
    }
    return result;
  }

  detachUnbound(): AntigravitySubagentCall[] {
    const calls = [...this.unbound.values()];
    this.unbound.clear();
    for (const call of calls) this.remember(this.detached, call.callId);
    return calls;
  }

  /** 失败清理：返回该 call 已绑定的全部 child（不能只看失败帧携带的 ids）。 */
  forget(callId: string): string[] {
    const active = this.active.get(callId);
    const children = active ? [...active.transcriptIds] : [];
    this.unbound.delete(callId);
    this.active.delete(callId);
    this.removeHistoricalCall(callId);
    this.callWaves.delete(callId);
    for (const childId of children) {
      if (this.childOwners.get(childId) === callId) this.childOwners.delete(childId);
      this.activeLedgerKeys.delete(childId);
      this.childWaves.delete(childId);
    }
    return children;
  }

  hasChild(childId: string): boolean {
    // 局部复醒多成员批次时，未唤醒的兄弟不在 childOwners 中；若借 isClaimed 扫描 transcriptIds 会误判为活跃而拦截补唤醒/结清/失败。
    return this.childOwners.has(childId);
  }

  wasChildClaimed(childId: string): boolean {
    return this.isClaimed(childId) || this.claimedChildren.has(childId);
  }

  isBindingPending(callId: string): boolean {
    return this.unbound.has(callId);
  }

  isCallTracked(callId: string): boolean {
    return this.active.has(callId);
  }

  /** 将未收到终态交付的单个子成员从运行账移除；若调用下已无未结清成员，则整体收为 detached 回执。 */
  detachChild(childId: string): AntigravitySubagentDetachedCall | undefined {
    const callId = this.childOwners.get(childId);
    const call = callId ? this.active.get(callId) : undefined;
    if (!callId || !call?.remaining.delete(childId)) return undefined;
    this.childOwners.delete(childId);
    this.activeLedgerKeys.delete(childId);
    const detached = call.remaining.size === 0;
    if (detached) {
      this.active.delete(callId);
      this.remember(this.detached, callId);
    }
    return {
      callId: call.callId,
      title: call.title,
      rawInput: call.rawInput,
      transcriptIds: [...call.transcriptIds],
      detached,
    };
  }

  /** 进程重签/异常退出/终态失败：吐出待结算的卡并复位归属账；失败调用留墓碑防止迟到帧复活。 */
  interrupt(opts?: { rememberSettled?: boolean }): AntigravitySubagentInterrupt {
    const active = [...this.active.values()].map((call) => ({
      callId: call.callId,
      title: call.title,
      rawInput: { ...call.rawInput },
      transcriptIds: [...call.transcriptIds],
      tracked: [...call.remaining],
    }));
    const unbound = [...this.unbound.values()].map((call) => ({
      callId: call.callId,
      title: call.title,
      rawInput: { ...call.rawInput },
      transcriptIds: [],
      tracked: [],
    }));
    this.active.clear();
    this.childOwners.clear();
    this.activeLedgerKeys.clear();
    this.unbound.clear();
    this.settled.clear();
    this.detached.clear();
    if (opts?.rememberSettled) {
      for (const call of [...active, ...unbound]) {
        this.remember(this.settled, call.callId);
        this.removeHistoricalCall(call.callId);
      }
    }
    return { active, unbound };
  }

  clear(): void {
    this.active.clear();
    this.childOwners.clear();
    this.claimedChildren.clear();
    this.unbound.clear();
    this.settled.clear();
    this.detached.clear();
    this.historicalByCall.clear();
    this.historicalChildToCall.clear();
    this.callWaves.clear();
    this.childWaves.clear();
    this.activeLedgerKeys.clear();
  }

  private recordHistoricalCall(call: ActiveCall): void {
    const entry: AntigravityHistoricalSubagentCall = {
      callId: call.callId,
      title: call.title,
      rawInput: { ...call.rawInput },
      transcriptIds: [...call.transcriptIds],
      isSwarm: acpSwarmAction(call.rawInput) === 'add',
    };
    this.historicalByCall.delete(call.callId);
    this.historicalByCall.set(call.callId, entry);
    for (const childId of entry.transcriptIds) {
      this.historicalChildToCall.set(childId, call.callId);
    }
    while (this.historicalByCall.size > 128) {
      const oldest = this.historicalByCall.keys().next().value;
      if (oldest === undefined) break;
      this.removeHistoricalCall(oldest);
    }
  }

  private removeHistoricalCall(callId: string): void {
    const existing = this.historicalByCall.get(callId);
    if (!existing) return;
    this.historicalByCall.delete(callId);
    for (const childId of existing.transcriptIds) {
      if (this.historicalChildToCall.get(childId) === callId) {
        this.historicalChildToCall.delete(childId);
      }
    }
  }

  private isClaimed(childId: string): boolean {
    if (this.childOwners.has(childId)) return true;
    for (const call of this.active.values()) {
      if (call.transcriptIds.includes(childId)) return true;
    }
    return false;
  }

  private claimedByOther(childId: string, callId: string): boolean {
    const owner = this.childOwners.get(childId);
    if (owner !== undefined) return owner !== callId;
    for (const [id, call] of this.active) {
      if (id !== callId && call.transcriptIds.includes(childId)) return true;
    }
    return false;
  }

  private remember(set: Set<string>, id: string, limit = 128): void {
    set.add(id);
    if (set.size <= limit) return;
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
}

export function resolveSubagentTailSnapshot(params: {
  snap: AntigravitySubagentTailSnapshot | undefined;
  prevMeta?: AntigravityCallModelMeta & { transcriptIds?: readonly string[] };
  settledTsBySeq?: Readonly<Record<number, number>>;
  totalMembers?: number;
  fallbackTotalMembers?: number;
  trackedCount: number;
}): ReturnType<typeof splitSubagentTailSnapshot> {
  const totalMembers = params.totalMembers ?? params.prevMeta?.transcriptIds?.length ?? params.fallbackTotalMembers;
  return splitSubagentTailSnapshot(
    reapplySettledTranscriptTimestamps(params.snap, params.settledTsBySeq),
    params.prevMeta,
    isPartialBatchCount(totalMembers, params.trackedCount),
  );
}

export function evaluateSettledWindowWakeup(params: {
  outcome:
    | { status: 'completed'; childId: string; message: AntigravitySubagentMessage }
    | { status: 'failed'; childId: string; failure: AntigravitySubagentFailure };
  handled: ReadonlySet<string>;
  sessionId?: string;
  timestamp?: string;
  wakeupStepIndex?: number;
  prevLastWakeupStepIndex?: number;
  wakeupCount?: number;
  alreadyReactivatedCount: number;
}): { accept: boolean; clearTimestampless: boolean; handledKey: string } {
  const { outcome, timestamp, sessionId, wakeupCount, alreadyReactivatedCount } = params;
  const ts =
    timestamp ??
    (outcome.status === 'completed'
      ? subagentMessageTimestampOf(outcome.message)
      : subagentFailureTimestampOf(outcome.failure));
  const handledKey =
    outcome.status === 'completed'
      ? subagentHandledKey({
          childId: outcome.childId,
          text: outcome.message.text,
          timestamp: ts,
          sessionId,
        })
      : subagentFailureHandledKey(outcome.failure);
  const gate = resolveSettledWindowWakeupGate({
    handled: params.handled,
    childId: outcome.childId,
    handledKey,
    hasTimestamp: Boolean(ts),
    wakeupStepIndex: params.wakeupStepIndex,
    prevLastWakeupStepIndex: params.prevLastWakeupStepIndex,
    hasUnpairedWakeup: wakeupCount === undefined || wakeupCount > alreadyReactivatedCount,
    isCompleted: outcome.status === 'completed',
  });
  return { ...gate, handledKey };
}
