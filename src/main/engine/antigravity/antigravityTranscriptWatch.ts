/**
 * antigravityTranscriptWatch — agy >= 1.5.1 后台任务与异步子代理的本地转录尾随器。
 *
 * 协议事实（agy 1.5.1~1.5.8 实测 + 内嵌 changelog 核实）：
 *   · `session/prompt` 一旦返回 `PromptResponse`，agy 立即关闭 `streamFence`
 *     （`Stream goroutine exited`），此后即使后台 `run_command`（`task-<n>`）或
 *     `invoke_subagent`（`send_message`）完成并唤醒内部 cascade，ACP stdio 也**不会**
 *     再推送任何 `session/update` 或 `session/request_permission`；
 *   · 同时，后台 `run_command` 转入 `RUNNING` 时 ACP 不发 `Tool is running as a
 *     background task` 文本，只把命令卡留在 `in_progress` 就结束当前 prompt 回合；
 *   · 但 agy 的本地脑目录 `<appDataDir>/brain/<sessionId>/.system_generated/logs/`
 *     实时追加 `transcript_full.jsonl`（及 `transcript.jsonl`），完整包含：
 *       1) `GENERIC(status=RUNNING)` 的真实 `task-<n>` id；
 *       2) `SYSTEM_MESSAGE` 的后台命令结束结果 / 子代理 `send_message` 正文；
 *       3) 唤醒后父会话 `PLANNER_RESPONSE`（思考 / 工具调用 / 最终正文 / token 用量）
 *          与对应 `GENERIC` 工具结果（`step_index = P + 1 + callIndex`）。
 *
 * 本模块只做增量字节读取与纯结构解析，不全量重读大文件、不截断正文（契约 225）、
 * 日志只记 step/id 计数摘要（绝不落正文）。
 */
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { join, win32 } from 'node:path';

import type { ToolCallStatus, UsageInfo } from '@shared/types';

import { isValidSwarmSessionId, resolveSwarmAppDataPath } from '../../swarm/swarmPath';
import { isAbsolutePath, pathOpsForPaths, relativePath } from '../../util/pathFlavor';

import { acpCumulativeBreakdown } from '../acp/acpWire';
import { ZERO_BREAKDOWN, addBreakdown, usageFromBreakdown, type UsageBreakdown } from '../turnUsage';
import {
  acpSubagentConversationIds,
  acpSwarmAction,
  acpSwarmWorkerName,
  antigravityArg,
} from './antigravityAcp';
import {
  tagSubagentFailureTimestamp,
  tagSubagentMessageTimestamp,
  type AntigravitySubagentDispatchEvidence,
} from './antigravitySubagentLifecycle';
import {
  antigravityBackgroundTaskId,
  parseAntigravityTaskCompletion,
  type AntigravityTaskCompletion,
} from './antigravityBackgroundTask';
import {
  parseAntigravitySubagentFailure,
  parseAntigravitySubagentMessage,
  parseAntigravitySubagentQuotaFailure,
  type AntigravitySubagentFailure,
  type AntigravitySubagentMessage,
  type SelfResumedTranscriptPeek,
  type SelfResumedTranscriptPhase,
} from './antigravityContinuation';
import type { AntigravityFailureDetail } from './antigravityFailure';
import { num, str } from './antigravityProtocol';
import {
  collectUnreadTailSteps,
  resolveAcpConfirmedEndIndex,
  shouldBreakTurnWindowScan,
  type AntigravityAcpTurnEvidence,
} from './antigravityTurnWindowBoundary';
import { canonicalSwarmToolName, stripOuterQuotes } from './dialect';
import { agyRecord, parseAgyJsonRecord } from './dialect/wireParse';

const INITIAL_TAIL_BYTES = 128 * 1024;
const READ_CHUNK_BYTES = 256 * 1024;
const TASK_DESCRIPTION_LINE_RE = /^Task Description:[ \t]*(.+)$/m;
export const DEFAULT_TRANSCRIPT_POLL_MS = 350;
export const DEFAULT_INTERACTION_STALL_MS = 2_500;

export function antigravityTranscriptToolStatus(status: string): ToolCallStatus {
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

export interface TranscriptToolCall {
  /** 对应 `GENERIC` 结果步骤号（agy 恒为 `plannerStepIndex + 1 + index`）。 */
  resultStepIndex: number;
  name: string;
  args: Record<string, unknown>;
}

export type AntigravityTranscriptStep =
  | {
      kind: 'system';
      stepIndex: number;
      taskCompletion?: AntigravityTaskCompletion;
      subagentMessage?: AntigravitySubagentMessage;
      subagentFailure?: AntigravitySubagentFailure;
    }
  | {
      kind: 'checkpoint';
      stepIndex: number;
      inputTokens?: number;
      cacheReadTokens?: number;
      outputTokens?: number;
    }
  | {
      kind: 'planner';
      stepIndex: number;
      model?: string;
      incomplete?: true;
      thinking?: string;
      content?: string;
      toolCalls: TranscriptToolCall[];
      inputTokens?: number;
      cacheReadTokens?: number;
      outputTokens?: number;
    }
  | {
      kind: 'generic';
      stepIndex: number;
      status: string;
      content?: string;
      error?: string;
      backgroundTaskId?: string;
    };

function subagentDispatchRawInput(call: TranscriptToolCall): Record<string, unknown> | undefined {
  const swarmTool = canonicalSwarmToolName(call.name);
  const isSubagent = /^(?:invoke|start)_subagent$/i.test(call.name);
  const isSwarmAdd = swarmTool === 'swarm' && acpSwarmAction(call.args) === 'add';
  if (!isSubagent && !isSwarmAdd) return undefined;
  return isSwarmAdd ? { toolName: swarmTool, ...call.args } : { name: call.name, ...call.args };
}

function extractSubagentDispatchChildIds(content: string): readonly string[] {
  return acpSubagentConversationIds({
    content: [{ type: 'content', content: { type: 'text', text: content } }],
  });
}

/** 原生工具结果步骤与 invoke_subagent / swarm(add) 回执一一对应；只从该位置认领取决于后续结算的 conversationId。 */
export function antigravitySubagentDispatchEvidence(
  steps: readonly AntigravityTranscriptStep[],
): AntigravitySubagentDispatchEvidence[] {
  const generic = new Map(
    steps.flatMap((step) => step.kind === 'generic' && step.content ? [[step.stepIndex, step.content]] : []),
  );
  const out: AntigravitySubagentDispatchEvidence[] = [];
  for (const step of steps) {
    if (step.kind !== 'planner') continue;
    for (const call of step.toolCalls) {
      const rawInput = subagentDispatchRawInput(call);
      if (!rawInput) continue;
      const content = generic.get(call.resultStepIndex);
      if (!content) continue;
      const childIds = extractSubagentDispatchChildIds(content);
      if (childIds.length === 0) continue;
      out.push({
        resultStepIndex: call.resultStepIndex,
        rawInput,
        childIds,
      });
    }
  }
  return out;
}

/** 解析当前会话对应的 `transcript_full.jsonl` 与兜底 `transcript.jsonl` 候选路径。 */
export function isValidAntigravitySessionId(sessionId: string): boolean {
  return isValidSwarmSessionId(sessionId);
}

export function antigravityAppDataPath(
  acpArgs: readonly string[] = [],
  env?: NodeJS.ProcessEnv,
): string {
  return resolveSwarmAppDataPath(acpArgs, env);
}

export function antigravityTranscriptCandidates(
  sessionId: string,
  acpArgs: readonly string[] = [],
  env?: NodeJS.ProcessEnv,
): string[] {
  if (!isValidAntigravitySessionId(sessionId)) return [];
  const logsDir = join(antigravityAppDataPath(acpArgs, env), 'brain', sessionId, '.system_generated', 'logs');
  return [join(logsDir, 'transcript_full.jsonl'), join(logsDir, 'transcript.jsonl')];
}

export function resolveAntigravityTranscriptFile(
  sessionId: string,
  acpArgs: readonly string[] = [],
  env?: NodeJS.ProcessEnv,
): string | undefined {
  for (const candidate of antigravityTranscriptCandidates(sessionId, acpArgs, env)) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function readStepTokenFields(parsed: Record<string, unknown>): {
  inputTokens?: number;
  cacheReadTokens?: number;
  outputTokens?: number;
} {
  const inputTokens = num(parsed.input_tokens);
  const cacheReadTokens = num(parsed.cache_read_tokens);
  const outputTokens = num(parsed.output_tokens);
  return {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
  };
}

interface UsageAccumulator {
  usageTotal: UsageBreakdown;
  plannerCalls: number;
  contextUsed: number | undefined;
}

function accumulateStepUsage(
  acc: UsageAccumulator,
  step: { inputTokens?: number; cacheReadTokens?: number; outputTokens?: number },
  updateContextUsed: boolean,
): void {
  if (
    step.inputTokens === undefined &&
    step.cacheReadTokens === undefined &&
    step.outputTokens === undefined
  ) {
    return;
  }
  const breakdown = acpCumulativeBreakdown({
    usage: {
      inputTokens: step.inputTokens ?? 0,
      cachedReadTokens: step.cacheReadTokens ?? 0,
      outputTokens: step.outputTokens ?? 0,
    },
  });
  if (!breakdown) return;
  acc.usageTotal = addBreakdown(acc.usageTotal, breakdown);
  acc.plannerCalls += 1;
  if (updateContextUsed) {
    const ctx = (step.inputTokens ?? 0) + (step.cacheReadTokens ?? 0);
    if (ctx > 0) acc.contextUsed = Math.round(ctx);
  }
}

function parseTranscriptRecord(line: string): Record<string, unknown> | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    return agyRecord(parseAgyJsonRecord(trimmed));
  } catch {
    return undefined;
  }
}

function parseIgnorableUserInputStepIndex(line: string): number | undefined {
  const parsed = parseTranscriptRecord(line);
  if (!parsed || str(parsed.source) !== 'USER' || str(parsed.type) !== 'USER_INPUT') {
    return undefined;
  }
  return num(parsed.step_index);
}

/** 单行 JSONL → 归一化步骤；无关行（USER_INPUT 等）返回 undefined。 */
export function parseAntigravityTranscriptStep(line: string): AntigravityTranscriptStep | undefined {
  const parsed = parseTranscriptRecord(line);
  if (!parsed) return undefined;
  const stepIndex = num(parsed.step_index);
  if (stepIndex === undefined) return undefined;
  const source = str(parsed.source);
  const type = str(parsed.type);

  if (source === 'SYSTEM' && type === 'SYSTEM_MESSAGE') {
    const content = str(parsed.content) ?? '';
    const subagentFailure = tagSubagentFailureTimestamp(
      parseAntigravitySubagentFailure(content) ?? parseAntigravitySubagentQuotaFailure(content),
      content,
    );
    const taskCompletion = subagentFailure ? undefined : parseAntigravityTaskCompletion(content);
    const subagentMessage =
      taskCompletion || subagentFailure
        ? undefined
        : tagSubagentMessageTimestamp(parseAntigravitySubagentMessage(content), content);
    return {
      kind: 'system',
      stepIndex,
      ...(taskCompletion ? { taskCompletion } : {}),
      ...(subagentMessage ? { subagentMessage } : {}),
      ...(subagentFailure ? { subagentFailure } : {}),
    };
  }

  if (source === 'SYSTEM' && type === 'CHECKPOINT') {
    return {
      kind: 'checkpoint',
      stepIndex,
      ...readStepTokenFields(parsed),
    };
  }

  if (source === 'MODEL' && type === 'PLANNER_RESPONSE') {
    const rawCalls = Array.isArray(parsed.tool_calls) ? parsed.tool_calls : [];
    const toolCalls: TranscriptToolCall[] = [];
    rawCalls.forEach((rawItem, idx) => {
      const raw = agyRecord(rawItem);
      if (!raw) return;
      const fnRecord = agyRecord(raw.function);
      const name = str(raw.name) ?? str(fnRecord?.name);
      if (!name) return;
      const rawArgs = agyRecord(raw.args) ?? agyRecord(fnRecord?.arguments) ?? {};
      toolCalls.push({
        resultStepIndex: stepIndex + 1 + idx,
        name,
        args: rawArgs,
      });
    });
    const model = str(parsed.model);
    const plannerStatus = str(parsed.status);
    const thinking = str(parsed.thinking);
    const content = str(parsed.content);
    return {
      kind: 'planner',
      stepIndex,
      ...(model ? { model } : {}),
      ...(plannerStatus && plannerStatus !== 'DONE' ? { incomplete: true as const } : {}),
      ...(thinking ? { thinking } : {}),
      ...(content ? { content } : {}),
      toolCalls,
      ...readStepTokenFields(parsed),
    };
  }

  if (source === 'MODEL' && type === 'GENERIC') {
    const status = str(parsed.status) ?? 'DONE';
    const content = str(parsed.content);
    const error = str(parsed.error);
    const backgroundTaskId = content ? antigravityBackgroundTaskId(content) : undefined;
    return {
      kind: 'generic',
      stepIndex,
      status,
      ...(content ? { content } : {}),
      ...(error ? { error } : {}),
      ...(backgroundTaskId ? { backgroundTaskId } : {}),
    };
  }

  return undefined;
}

/** 计算工具卡相对工作区展示路径：先按路径 flavor 算 relative，再将 Windows 相对反斜杠统一为 `/`（跨平台一致，根外保持原绝对路径）。 */
export function antigravityDisplayPath(rawPath: string | undefined, cwd: string): string | undefined {
  if (!rawPath || !cwd || !isAbsolutePath(rawPath)) return rawPath;
  const rel = relativePath(cwd, rawPath);
  if (!rel || isAbsolutePath(rel)) return rawPath;
  return pathOpsForPaths(cwd, rawPath) === win32 ? rel.split(/[\\/]/).join('/') : rel;
}

/** 将转录里的 `tool_calls` 项转为与 ACP `tool_call` 同构的 update 载荷。 */
export function buildTranscriptToolCallUpdate(
  call: TranscriptToolCall,
  cwd: string,
): Record<string, unknown> {
  const toolCallId = `tx_step_${call.resultStepIndex}`;
  const lower = call.name.toLowerCase();
  const swarmTool = canonicalSwarmToolName(call.name);
  const rawPath =
    str(call.args.Path) ??
    str(call.args.path) ??
    str(call.args.TargetFile) ??
    str(call.args.DirectoryPath) ??
    str(call.args.SearchPath);
  const displayPath = antigravityDisplayPath(rawPath, cwd);
  const rawInput: Record<string, unknown> =
    swarmTool === 'swarm' ? { toolName: swarmTool, ...call.args } : { name: call.name, ...call.args };

  if (swarmTool === 'swarm') {
    const action = acpSwarmAction(call.args);
    const worker = acpSwarmWorkerName(call.args);
    const swarmTitle = stripOuterQuotes(antigravityArg(call.args, 'title'));
    const title =
      action === 'add' && worker
        ? worker
        : action === 'title' && swarmTitle
          ? `Swarm: ${swarmTitle}`
          : action === 'kill' && worker
            ? `Stop swarm worker ${worker}`
            : action
              ? `Swarm ${action}`
              : 'Swarm';
    return {
      toolCallId,
      name: 'swarm',
      kind: action === 'status' || action === 'models' ? 'read' : 'other',
      status: 'in_progress',
      title,
      rawInput,
    };
  }
  if (swarmTool === 'read_board') {
    const since = antigravityArg(call.args, 'since');
    return {
      toolCallId,
      name: 'read_board',
      kind: 'read',
      status: 'in_progress',
      title: since !== undefined ? `Read swarm board #${since}+` : 'Read swarm board',
      rawInput,
    };
  }
  if (swarmTool === 'post_message') {
    return {
      toolCallId,
      name: 'post_message',
      kind: 'other',
      status: 'in_progress',
      title: 'Post to swarm board',
      rawInput,
    };
  }
  if (swarmTool === 'swarm_wait') {
    const since = antigravityArg(call.args, 'since');
    return {
      toolCallId,
      name: 'swarm_wait',
      kind: 'other',
      status: 'in_progress',
      title: since !== undefined ? `Wait on swarm board #${since}+` : 'Wait on swarm board',
      rawInput,
    };
  }

  if (lower === 'run_command') {
    const cmd = str(call.args.CommandLine) ?? str(call.args.command) ?? call.name;
    return {
      toolCallId,
      kind: 'execute',
      status: 'in_progress',
      title: cmd,
      rawInput,
    };
  }
  if (lower === 'read_file' || lower === 'view_file' || lower === 'list_dir') {
    return {
      toolCallId,
      kind: 'read',
      status: 'in_progress',
      title: displayPath ? `File ${displayPath}` : `Run ${call.name}`,
      ...(rawPath ? { locations: [{ path: rawPath }] } : {}),
      rawInput,
    };
  }
  if (lower === 'grep_search' || lower === 'find_by_name' || lower === 'search_web') {
    return {
      toolCallId,
      kind: 'search',
      status: 'in_progress',
      title: str(call.args.Query) ?? str(call.args.Pattern) ?? `Run ${call.name}`,
      ...(rawPath ? { locations: [{ path: rawPath }] } : {}),
      rawInput,
    };
  }
  if (
    lower === 'edit_file' ||
    lower === 'write_file' ||
    lower === 'write_to_file' ||
    lower === 'replace_file_content' ||
    lower === 'multi_replace_file_content'
  ) {
    return {
      toolCallId,
      kind: 'edit',
      status: 'in_progress',
      title: displayPath ? `Edit ${displayPath}` : `Run ${call.name}`,
      ...(rawPath ? { locations: [{ path: rawPath }] } : {}),
      rawInput,
    };
  }
  return {
    toolCallId,
    kind: 'other',
    status: 'in_progress',
    title: `Run ${call.name}`,
    rawInput,
  };
}

export interface LineStreamResult {
  /** 实际开始扫描的文件字节偏移（若文件被截短则从 0 重起，否则等于入参 offset）。 */
  startOffset: number;
  /** 已成功消费并闭合换行的字节偏移。 */
  consumedOffset: number;
  /** 本次读取结束时的文件大小。 */
  fileSize: number;
}

/**
 * 从 `offset` 起按块连续读取直至 EOF 的全部完整行（以 `\n` 闭合），通过回调逐行交付，
 * 既不会被 `READ_CHUNK_BYTES` 截断大回合，也能透传超过单块上限的超长单行；回调返回 `false`
 * 时在当前行末精确停住，不跳过批次内剩余行。
 */
export function streamCompleteLines(
  file: string,
  offset: number,
  onLine: (line: string, startOffset: number, endOffset: number) => boolean | void,
): LineStreamResult {
  let size = 0;
  try {
    size = statSync(file).size;
  } catch {
    return { startOffset: offset, consumedOffset: offset, fileSize: 0 };
  }
  const startOffset = size < offset ? 0 : offset;
  if (size <= 0 || size <= startOffset) {
    return { startOffset, consumedOffset: startOffset, fileSize: size };
  }

  let consumedOffset = startOffset;
  let lineStartOffset = startOffset;
  const carryChunks: Buffer[] = [];
  const chunkBuf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  const fd = openSync(file, 'r');
  try {
    let cursor = startOffset;
    while (true) {
      const bytesRead = readSync(fd, chunkBuf, 0, READ_CHUNK_BYTES, cursor);
      if (bytesRead <= 0) break;
      const chunkStart = cursor;
      cursor += bytesRead;
      const chunk = chunkBuf.subarray(0, bytesRead);
      let pos = 0;
      while (pos < bytesRead) {
        const nl = chunk.indexOf(0x0a, pos);
        if (nl < 0) {
          carryChunks.push(Buffer.from(chunk.subarray(pos)));
          break;
        }
        let rawLineBuf: Buffer;
        if (carryChunks.length > 0) {
          if (nl > pos) carryChunks.push(chunk.subarray(pos, nl));
          rawLineBuf = Buffer.concat(carryChunks);
          carryChunks.length = 0;
        } else {
          rawLineBuf = chunk.subarray(pos, nl);
        }
        if (rawLineBuf.length > 0 && rawLineBuf[rawLineBuf.length - 1] === 0x0d) {
          rawLineBuf = rawLineBuf.subarray(0, rawLineBuf.length - 1);
        }
        const curLineStart = lineStartOffset;
        const lineEndOffset = chunkStart + nl + 1;
        const line = rawLineBuf.length > 0 ? rawLineBuf.toString('utf8') : '';
        consumedOffset = lineEndOffset;
        lineStartOffset = lineEndOffset;
        pos = nl + 1;
        if (onLine(line, curLineStart, lineEndOffset) === false) {
          return { startOffset, consumedOffset, fileSize: Math.max(size, cursor) };
        }
      }
    }
  } finally {
    closeSync(fd);
  }
  return { startOffset, consumedOffset, fileSize: Math.max(size, consumedOffset) };
}

function tailMaxStepIndex(file: string): { size: number; maxStepIndex: number } {
  let size = 0;
  try {
    size = statSync(file).size;
  } catch {
    return { size: 0, maxStepIndex: -1 };
  }
  if (size <= 0) return { size: 0, maxStepIndex: -1 };

  let windowBytes = INITIAL_TAIL_BYTES;
  let maxStepIndex = -1;
  const fd = openSync(file, 'r');
  try {
    while (true) {
      const start = Math.max(0, size - windowBytes);
      const length = size - start;
      const buf = Buffer.allocUnsafe(length);
      const bytesRead = readSync(fd, buf, 0, length, start);
      if (bytesRead <= 0) break;
      let slice = buf.subarray(0, bytesRead);
      if (start > 0) {
        // 起始截断可能落在首行或 UTF-8 多字节字符中间：跳过首个换行后再解码，保证字节边界与结构完整性。
        const firstNl = slice.indexOf(0x0a);
        if (firstNl < 0) {
          windowBytes *= 2;
          continue;
        }
        slice = slice.subarray(firstNl + 1);
      }
      const rawLines = slice.toString('utf8').split(/\r?\n/);
      for (const line of rawLines) {
        const step = parseAntigravityTranscriptStep(line);
        if (step && step.stepIndex > maxStepIndex) maxStepIndex = step.stepIndex;
      }
      if (maxStepIndex >= 0 || start === 0) break;
      windowBytes *= 2;
    }
  } finally {
    closeSync(fd);
  }
  return { size, maxStepIndex };
}

function fileSizeOf(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

function findOffsetAfterStep(file: string, minStepIndex: number): number {
  if (minStepIndex < 0) return 0;
  let resumeOffset = 0;
  let reachedNewStep = false;
  const { consumedOffset } = streamCompleteLines(file, 0, (line, lineStart, lineEnd) => {
    if (reachedNewStep) return false;
    if (!line) return true;
    const step = parseAntigravityTranscriptStep(line);
    if (!step) return true;
    if (step.stepIndex > minStepIndex) {
      reachedNewStep = true;
      resumeOffset = lineStart;
      return false;
    }
    resumeOffset = lineEnd;
    return true;
  });
  return reachedNewStep ? resumeOffset : consumedOffset;
}

export interface TranscriptWatcherCallbacks {
  sessionId: () => string;
  cwd: string;
  acpArgs: () => readonly string[];
  env?: NodeJS.ProcessEnv;
  /** 当前进程是否已带 `--dangerously-skip-permissions`（非跳过模式需检测权限挂起）。 */
  skipPermissions: () => boolean;
  /** ACP 侧当前是否已有活跃非转录回合（例如用户刚发新 prompt 或旧版自起帧已接管）。 */
  isBusyOnAcp: () => boolean;
  /** 是否仍有未结清后台工作（alive 或 pending）。 */
  hasBackgroundPending: () => boolean;
  /** ACP 已消费或已缓冲的子代理通知；只有这些通知才允许越过游标，不能重复投影父回复。 */
  isSubagentMessageConsumed?: (childId: string, msg?: AntigravitySubagentMessage) => boolean;
  /** 已消费的子代理失败通知（`worker-failure:*`）；未消费过的失败通知必须截断窗口并留给尾随器。 */
  isSubagentFailureConsumed?: (failure: AntigravitySubagentFailure) => boolean;
  /** 任务是否仍处于活跃/待关联态（用于过滤已结算的 taskCompletion，避免误判为待消费系统通知）。 */
  isTaskActive?: (taskId: string) => boolean;
  /** 迟到子代理重绑前瞻用（只读）：判断派发证据是否匹配当前仍未绑定的空回执调用。 */
  matchesUnboundSubagentDispatch?: (evidence: AntigravitySubagentDispatchEvidence) => boolean;
  /** 本回合已由 ACP 真实交付的文本尾部与工具数（用于区分同回合多波次中段停顿与下一回合边界）。 */
  getAcpTurnEvidence?: () => AntigravityAcpTurnEvidence | undefined;
  onTaskCompletion: (task: AntigravityTaskCompletion) => void;
  onSubagentMessage: (msg: AntigravitySubagentMessage) => void;
  onSubagentFailure?: (failure: AntigravitySubagentFailure) => void;
  /** 开起转录投影回合；若被适配器抑制闸门拒绝必须返回 false，避免在已退役 turnId 上空放帧。 */
  onOpenTurn: () => boolean | number | void;
  onThinking: (text: string) => void;
  onText: (text: string) => void;
  onToolCall: (update: Record<string, unknown>, isUpdate: boolean) => void;
  /** collectTurnEndRunningTaskIds / syncAfterAcpSpontaneousTurn 的安全步骤（尾随通知留给 watcher）。 */
  onTurnWindowSteps?: (steps: readonly AntigravityTranscriptStep[]) => void;
  onTurnComplete: (summary: { contextUsed?: number; usage?: UsageInfo; tailText: string }) => void;
  /** 非 yolo 模式下唤醒回合卡在工具确认/提问时，交由适配器发最小 continuation prompt 挂载交互流。 */
  onInteractionStall: () => void;
  /** ACP 回合末极窄竞态迟到落盘的后台任务启动步骤，用于反查绑定已晋升的命令行卡片。 */
  onBackgroundTaskStarted?: (taskId: string) => void;
  /** 进程错误已暂存、等待 Worker 归属或后台全部结清后的最终仲裁。 */
  hasPendingExecutorFailure?: () => boolean;
  /** 无 ACP 响应流时轮询进程执行器日志中的致命错误（如自起接续回合内 429 额度耗尽）。 */
  pollExecutorFailure?: () => AntigravityFailureDetail | undefined;
  /** 进程执行器日志出现终态错误且尚未通过转录步骤收尾时的兜底结清回调。 */
  onExecutorFailure?: (detail: AntigravityFailureDetail) => void;
  /** 压缩 CHECKPOINT 落盘的活性信号，用于重置超时看门狗而不泄露恢复文案。 */
  onCheckpoint?: () => void;
}

export interface SpontaneousTurnTranscriptSync {
  readonly runningTaskIds: string[];
  readonly taskState: TurnEndTaskState;
  readonly dispatches: readonly AntigravitySubagentDispatchEvidence[];
  readonly contextUsed?: number;
  readonly usage?: UsageInfo;
}

export type { SelfResumedTranscriptPeek, SelfResumedTranscriptPhase };

interface TurnWindowEvent {
  endOffset: number;
  step: AntigravityTranscriptStep | undefined;
  stepIndex: number;
  runningTaskId: string | undefined;
  completionTaskId: string | undefined;
  taskCompletion: AntigravityTaskCompletion | undefined;
  isSystemNotify: boolean;
  isSubagentNotify: boolean;
  isIgnorableTail?: boolean;
}

interface CollectedTurnWindow {
  startOffset: number;
  consumedOffset: number;
  fileSize: number;
  events: TurnWindowEvent[];
  lastPlannerIdx: number;
  lastRunningIdx: number;
}

function collectTurnWindowEvents(
  file: string,
  scanStartOffset: number,
  opts?: {
    minStepIndex?: number;
    isSubagentMessageConsumed?: (childId: string, msg?: AntigravitySubagentMessage) => boolean;
    isSubagentFailureConsumed?: (failure: AntigravitySubagentFailure) => boolean;
    isTaskActive?: (taskId: string) => boolean;
  },
): CollectedTurnWindow {
  const events: TurnWindowEvent[] = [];
  const windowRunningTasks = new Set<string>();
  let lastPlannerIdx = -1;
  let lastRunningIdx = -1;

  const { startOffset, consumedOffset, fileSize } = streamCompleteLines(
    file,
    scanStartOffset,
    (line, _lineStart, lineEnd) => {
      if (!line) return;
      const step = parseAntigravityTranscriptStep(line);
      const userInputStepIndex = step ? undefined : parseIgnorableUserInputStepIndex(line);
      const parsedStepIndex = step?.stepIndex ?? userInputStepIndex;
      if (parsedStepIndex !== undefined && opts?.minStepIndex !== undefined && parsedStepIndex <= opts.minStepIndex) {
        return;
      }
      const idx = events.length;
      const runningTaskId =
        step?.kind === 'generic' && step.status === 'RUNNING' ? step.backgroundTaskId : undefined;
      if (runningTaskId) windowRunningTasks.add(runningTaskId);
      const taskCompletion = step?.kind === 'system' ? step.taskCompletion : undefined;
      const completionTaskId = taskCompletion?.taskId;
      const failurePending =
        step?.kind === 'system' &&
        step.subagentFailure !== undefined &&
        !(opts?.isSubagentFailureConsumed?.(step.subagentFailure) ?? false);
      const messagePending =
        step?.kind === 'system' &&
        step.subagentMessage !== undefined &&
        !(opts?.isSubagentMessageConsumed?.(step.subagentMessage.childId, step.subagentMessage) ?? false);
      const subagentPending = messagePending || failurePending;
      const taskNotifyPending =
        taskCompletion !== undefined &&
        (opts?.isTaskActive === undefined ||
          (completionTaskId !== undefined &&
            (opts.isTaskActive(completionTaskId) || windowRunningTasks.has(completionTaskId))));
      const isSystemNotify = step?.kind === 'system' && Boolean(taskNotifyPending || subagentPending);
      if (step?.kind === 'planner') lastPlannerIdx = idx;
      if (runningTaskId) lastRunningIdx = idx;
      events.push({
        endOffset: lineEnd,
        step,
        stepIndex: parsedStepIndex ?? -1,
        runningTaskId,
        completionTaskId,
        taskCompletion,
        isSystemNotify,
        isSubagentNotify: subagentPending,
        isIgnorableTail: userInputStepIndex !== undefined,
      });
    },
  );
  return { startOffset, consumedOffset, fileSize, events, lastPlannerIdx, lastRunningIdx };
}

function hasLookaheadMatchingSubagentDispatch(
  events: readonly TurnWindowEvent[],
  fromIndex: number,
  prefixSteps: readonly AntigravityTranscriptStep[],
  matches: (evidence: AntigravitySubagentDispatchEvidence) => boolean,
): boolean {
  const combined: AntigravityTranscriptStep[] = [...prefixSteps];
  for (let j = fromIndex; j < events.length; j += 1) {
    const step = events[j]!.step;
    if (!step) continue;
    combined.push(step);
    if (step.kind === 'planner' && !step.incomplete && step.toolCalls.length === 0) break;
  }
  const prefixStepIds = new Set(
    antigravitySubagentDispatchEvidence(prefixSteps).map((d) => d.resultStepIndex),
  );
  return antigravitySubagentDispatchEvidence(combined).some(
    (d) => !prefixStepIds.has(d.resultStepIndex) && matches(d),
  );
}

/** 判定自起回合转录窗口内 agy 是否仍在执行或思考，还是已落盘末步 `PLANNER_RESPONSE(toolCalls: [])`。 */
export function classifySelfResumedTranscriptWindow(
  window: Pick<CollectedTurnWindow, 'events' | 'lastPlannerIdx' | 'lastRunningIdx'> & { hasPartialTail: boolean },
): SelfResumedTranscriptPhase {
  if (window.hasPartialTail || window.lastPlannerIdx < 0) return 'active';
  const tailBoundary = Math.max(window.lastPlannerIdx, window.lastRunningIdx);
  let turnEndCount = window.events.length;
  while (turnEndCount > tailBoundary + 1) {
    const ev = window.events[turnEndCount - 1]!;
    if (ev.step?.kind !== 'system' && !ev.isIgnorableTail) break;
    turnEndCount -= 1;
  }
  if (window.lastPlannerIdx !== turnEndCount - 1) return 'active';

  const genericByStep = new Map<number, Extract<AntigravityTranscriptStep, { kind: 'generic' }>>();
  for (let i = 0; i < turnEndCount; i += 1) {
    const step = window.events[i]!.step;
    if (step?.kind === 'generic') genericByStep.set(step.stepIndex, step);
  }
  for (let i = 0; i < turnEndCount; i += 1) {
    const step = window.events[i]!.step;
    if (step?.kind !== 'planner') continue;
    if (step.incomplete) return 'active';
    for (const call of step.toolCalls) {
      const result = genericByStep.get(call.resultStepIndex);
      if (!result) return 'active';
      if (result.status === 'RUNNING' && !result.backgroundTaskId) return 'active';
    }
  }
  const lastPlanner = window.events[window.lastPlannerIdx]!.step;
  if (lastPlanner?.kind !== 'planner' || lastPlanner.toolCalls.length > 0) return 'active';
  return 'completed';
}

export interface TranscriptWatcherOptions {
  pollMs?: number;
  stallMs?: number;
}

export interface TurnEndTaskState {
  /** 本回合在 safeOffset 之前观测到的全部 GENERIC(RUNNING) taskId（按转录出现顺序）。 */
  startedTaskIds: readonly string[];
  /** 本回合在 safeOffset 之前已落盘并被游标跨过的 SYSTEM_MESSAGE(taskCompletion)。 */
  completions: readonly AntigravityTaskCompletion[];
}

export interface AntigravityWorkflowTaskBinding {
  /** 对应转录步骤别名 `tx_step_<resultStepIndex>`。 */
  stepId: string;
  resultStepIndex: number;
  taskId: string;
  /** 是否由同回合 `PLANNER_RESPONSE(run_workflow)` 精确配对。 */
  isWorkflowCall: boolean;
  rawInput?: Record<string, unknown>;
  description?: string;
}

function isInteractiveQuestionTool(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  const bare = normalized.includes(':') ? normalized.slice(normalized.lastIndexOf(':') + 1) : normalized;
  return bare === 'ask_question' || bare === 'ask_user_question' || bare === 'askquestion';
}

export class AntigravityTranscriptWatcher {
  private readonly pollMs: number;
  private readonly stallMs: number;
  private file: string | undefined;
  private turnStartOffset = 0;
  private turnMinStepIndex = -1;
  private watchOffset = 0;
  private maxSeenStepIndex = -1;
  private lastSubagentDispatches: AntigravitySubagentDispatchEvidence[] = [];
  private lastTurnEndTaskState: TurnEndTaskState = { startedTaskIds: [], completions: [] };
  private timer: NodeJS.Timeout | undefined;
  private watchGen = 0;
  private projectingTurn = false;
  private consumedUnseenSteps = false;
  private openedTools = new Map<number, string>();
  private readonly usageAcc: UsageAccumulator = {
    usageTotal: { ...ZERO_BREAKDOWN },
    plannerCalls: 0,
    contextUsed: undefined,
  };
  private tailText = '';
  private stalledPlanner:
    | {
        step: Extract<AntigravityTranscriptStep, { kind: 'planner' }>;
        since: number;
        anchor?: { file: string; offset: number; prevMaxStep: number };
      }
    | undefined;
  private workflowPeekFile: string | undefined;
  private workflowPeekOffset = 0;
  private workflowPeekMinStepIndex = -1;
  private readonly workflowPeekedPlanners = new Map<number, Record<string, unknown>>();
  private readonly workflowPeekedNonWorkflowSteps = new Set<number>();
  private readonly workflowPeekedBindings = new Map<number, AntigravityWorkflowTaskBinding>();
  private subagentPeekFile: string | undefined;
  private subagentPeekOffset = 0;
  private subagentPeekMinStepIndex = -1;
  private readonly subagentPeekCalls = new Map<number, Record<string, unknown>>();
  private readonly subagentPeekGenerics = new Map<number, readonly string[]>();
  private readonly subagentPeekDispatches = new Map<number, AntigravitySubagentDispatchEvidence>();
  private stepOpenAnchor: { file: string; offset: number; prevMaxStep: number } | undefined;

  constructor(
    private readonly cb: TranscriptWatcherCallbacks,
    opts: TranscriptWatcherOptions = {},
  ) {
    this.pollMs = opts.pollMs ?? DEFAULT_TRANSCRIPT_POLL_MS;
    this.stallMs = opts.stallMs ?? DEFAULT_INTERACTION_STALL_MS;
  }

  get isProjectingTurn(): boolean {
    return this.projectingTurn;
  }

  get isWaitingOnStall(): boolean {
    return this.stalledPlanner !== undefined;
  }

  get hasWatchCursor(): boolean {
    return this.file !== undefined || this.maxSeenStepIndex >= 0;
  }

  /** Whether watcher consumed any post-prompt transcript step not yet synced back to ACP SessionState. */
  hasConsumedUnseenSteps(): boolean {
    return this.consumedUnseenSteps;
  }

  clearConsumedUnseenSteps(): void {
    this.consumedUnseenSteps = false;
  }

  /** 用户 prompt 起跑时记下文件起点，供回合末提取本轮转入后台的 `task-<n>`。 */
  markPromptTurnStart(): void {
    this.stopTimer();
    this.resetTurnState();
    this.consumedUnseenSteps = false;
    this.lastTurnEndTaskState = { startedTaskIds: [], completions: [] };
    const resolved = this.resolveFile();
    this.file = resolved;
    if (!resolved) {
      this.turnStartOffset = 0;
      this.turnMinStepIndex = -1;
      this.watchOffset = 0;
      this.maxSeenStepIndex = -1;
      this.resetWorkflowPeek(undefined, 0, -1);
      this.resetSubagentPeek(undefined, 0, -1);
      return;
    }
    const { size, maxStepIndex } = tailMaxStepIndex(resolved);
    this.turnStartOffset = size;
    this.turnMinStepIndex = maxStepIndex;
    this.watchOffset = size;
    this.maxSeenStepIndex = maxStepIndex;
    this.resetWorkflowPeek(resolved, size, maxStepIndex);
    this.resetSubagentPeek(resolved, size, maxStepIndex);
  }

  /**
   * `session/prompt` 结束瞬间扫描本回合新增步骤：
   *   1. 找出本轮处于 `RUNNING` 且尚未在本轮内完成的后台 `task-<n>`；
   *   2. 把尾随游标停在最后一个非终局系统通知之前（若完成通知在极窄竞态窗内已落盘，
   *      留给随后的 `startWatching()` 第一拍消费，绝不吞掉）。
   */
  /** 自起接续回合起跑时：只停止空闲轮询并按需首次锚定游标，不回卷或跳过先期步骤。 */
  markSpontaneousTurnStart(): void {
    this.stopTimer();
    this.resetTurnState();
    const resolved = this.resolveFile();
    if (!resolved) {
      this.turnMinStepIndex = this.maxSeenStepIndex;
      this.resetWorkflowPeek(undefined, 0, this.maxSeenStepIndex);
      this.resetSubagentPeek(undefined, 0, this.maxSeenStepIndex);
      return;
    }
    const fileChanged = this.file !== undefined && this.file !== resolved;
    this.file = resolved;
    if (fileChanged) {
      const nextOffset = findOffsetAfterStep(resolved, this.maxSeenStepIndex);
      this.turnStartOffset = nextOffset;
      this.watchOffset = nextOffset;
    } else if (this.watchOffset === 0 && this.maxSeenStepIndex < 0) {
      const { size, maxStepIndex } = tailMaxStepIndex(resolved);
      this.turnStartOffset = size;
      this.watchOffset = size;
      this.maxSeenStepIndex = maxStepIndex;
    } else if (this.turnStartOffset < this.watchOffset) {
      this.turnStartOffset = this.watchOffset;
    }
    this.turnMinStepIndex = this.maxSeenStepIndex;
    this.resetWorkflowPeek(resolved, this.watchOffset, this.maxSeenStepIndex);
    this.resetSubagentPeek(resolved, this.watchOffset, this.maxSeenStepIndex);
  }

  private advancePeekCursor(
    currentFile: string | undefined,
    currentOffset: number,
    reset: (file: string, offset: number) => void,
    onStep: (step: AntigravityTranscriptStep) => void,
  ): number | undefined {
    const resolved = this.resolveFile();
    if (!resolved) return undefined;
    let offset = currentOffset;
    if (currentFile !== resolved) {
      reset(resolved, 0);
      offset = 0;
    }
    let size = 0;
    try {
      size = statSync(resolved).size;
    } catch {
      return offset;
    }
    if (size < offset) {
      reset(resolved, 0);
      offset = 0;
    }
    if (size > offset) {
      const { consumedOffset } = streamCompleteLines(resolved, offset, (line) => {
        if (!line) return;
        const step = parseAntigravityTranscriptStep(line);
        if (step) onStep(step);
      });
      return consumedOffset;
    }
    return offset;
  }

  /**
   * 活跃回合内只读增量探测本轮 `run_workflow` 的后台 `task-<n>` 绑定：
   * 独立维护 `workflowPeekOffset`，绝不推进 `watchOffset` / `turnStartOffset` / `maxSeenStepIndex`，
   * 避免干扰回合末 `collectTurnEndRunningTaskIds` 或尾随器消费。
   */
  peekWorkflowTaskBindings(): readonly AntigravityWorkflowTaskBinding[] {
    const nextOffset = this.advancePeekCursor(
      this.workflowPeekFile,
      this.workflowPeekOffset,
      (file, offset) => this.resetWorkflowPeek(file, offset),
      (step) => {
        if (step.stepIndex <= this.workflowPeekMinStepIndex) return;
        if (step.kind === 'planner') {
          for (const call of step.toolCalls) {
            if (call.resultStepIndex <= this.workflowPeekMinStepIndex) continue;
            if (call.name.toLowerCase() === 'run_workflow') {
              const rawInput: Record<string, unknown> = { name: call.name, ...call.args };
              this.workflowPeekedPlanners.set(call.resultStepIndex, rawInput);
              const existing = this.workflowPeekedBindings.get(call.resultStepIndex);
              if (existing && !existing.isWorkflowCall) {
                this.workflowPeekedBindings.set(call.resultStepIndex, {
                  ...existing,
                  isWorkflowCall: true,
                  rawInput,
                });
              }
            } else {
              this.workflowPeekedNonWorkflowSteps.add(call.resultStepIndex);
            }
          }
          return;
        }
        if (step.kind === 'generic' && step.status === 'RUNNING' && step.backgroundTaskId) {
          const rawInput = this.workflowPeekedPlanners.get(step.stepIndex);
          const isWorkflowCall = rawInput !== undefined;
          if (!isWorkflowCall && this.workflowPeekedNonWorkflowSteps.has(step.stepIndex)) return;
          const description = step.content
            ? TASK_DESCRIPTION_LINE_RE.exec(step.content)?.[1]?.trim()
            : undefined;
          if (!isWorkflowCall && !description) return;
          this.workflowPeekedBindings.set(step.stepIndex, {
            stepId: `tx_step_${step.stepIndex}`,
            resultStepIndex: step.stepIndex,
            taskId: step.backgroundTaskId,
            isWorkflowCall,
            ...(rawInput ? { rawInput } : {}),
            ...(description ? { description } : {}),
          });
        }
      },
    );
    if (nextOffset === undefined) return [];
    this.workflowPeekOffset = nextOffset;
    return this.sortedWorkflowPeekBindings();
  }

  /**
   * 活跃回合内只读增量探测本轮 `invoke_subagent` / `start_subagent` / `swarm(add)` 的子会话派发证据：
   * 独立维护 `subagentPeekOffset`，不推进 `watchOffset` / `turnStartOffset` / `maxSeenStepIndex`。
   */
  peekSubagentDispatches(): readonly AntigravitySubagentDispatchEvidence[] {
    const nextOffset = this.advancePeekCursor(
      this.subagentPeekFile,
      this.subagentPeekOffset,
      (file, offset) => this.resetSubagentPeek(file, offset),
      (step) => {
        if (step.stepIndex <= this.subagentPeekMinStepIndex) return;
        if (step.kind === 'planner') {
          for (const call of step.toolCalls) {
            if (call.resultStepIndex <= this.subagentPeekMinStepIndex) continue;
            const rawInput = subagentDispatchRawInput(call);
            if (!rawInput) continue;
            this.subagentPeekCalls.set(call.resultStepIndex, rawInput);
            const childIds = this.subagentPeekGenerics.get(call.resultStepIndex);
            if (childIds) {
              this.subagentPeekDispatches.set(call.resultStepIndex, {
                resultStepIndex: call.resultStepIndex,
                rawInput,
                childIds,
              });
            }
          }
          return;
        }
        if (step.kind === 'generic' && step.content) {
          const childIds = extractSubagentDispatchChildIds(step.content);
          if (childIds.length === 0) return;
          const rawInput = this.subagentPeekCalls.get(step.stepIndex);
          if (!rawInput) {
            this.subagentPeekGenerics.set(step.stepIndex, childIds);
            return;
          }
          this.subagentPeekDispatches.set(step.stepIndex, {
            resultStepIndex: step.stepIndex,
            rawInput,
            childIds,
          });
        }
      },
    );
    if (nextOffset === undefined) return [];
    this.subagentPeekOffset = nextOffset;
    return [...this.subagentPeekDispatches.values()].sort(
      (a, b) => a.resultStepIndex - b.resultStepIndex,
    );
  }

  private resetWorkflowPeek(
    file: string | undefined,
    offset: number,
    minStepIndex = this.workflowPeekMinStepIndex,
  ): void {
    this.workflowPeekFile = file;
    this.workflowPeekOffset = offset;
    this.workflowPeekMinStepIndex = minStepIndex;
    this.workflowPeekedPlanners.clear();
    this.workflowPeekedNonWorkflowSteps.clear();
    this.workflowPeekedBindings.clear();
  }

  private resetSubagentPeek(
    file: string | undefined,
    offset: number,
    minStepIndex = this.subagentPeekMinStepIndex,
  ): void {
    this.subagentPeekFile = file;
    this.subagentPeekOffset = offset;
    this.subagentPeekMinStepIndex = minStepIndex;
    this.subagentPeekCalls.clear();
    this.subagentPeekGenerics.clear();
    this.subagentPeekDispatches.clear();
  }

  private sortedWorkflowPeekBindings(): AntigravityWorkflowTaskBinding[] {
    return [...this.workflowPeekedBindings.values()].sort(
      (a, b) => a.resultStepIndex - b.resultStepIndex,
    );
  }

  turnEndSubagentDispatches(): readonly AntigravitySubagentDispatchEvidence[] {
    return this.lastSubagentDispatches;
  }

  turnEndTaskState(): TurnEndTaskState {
    return this.lastTurnEndTaskState;
  }

  collectTurnEndRunningTaskIds(opts?: { stopOnSubagentNotify?: boolean }): string[] {
    return this.scanTurnWindow(this.turnStartOffset, {
      ...(opts?.stopOnSubagentNotify ? { stopOnSubagentNotify: true } : {}),
    }).runningTaskIds;
  }

  /** ACP 侧静默收口的自起接续回合结束后：推进游标与步号、抽取遗漏的用量/上下文并保留尾随未消费通知。 */
  syncAfterAcpSpontaneousTurn(isTaskActive?: (taskId: string) => boolean): SpontaneousTurnTranscriptSync {
    return this.scanTurnWindow(this.watchOffset, { isTaskActive, collectUsage: true, fromWatchCursor: true });
  }

  /** 收口未由 `toolCalls=[]` 终结的转录投影回合（ACP 静默/报错/被抢占结束时调用），结清累计用量并复位 `projectingTurn`。 */
  finishProjectedTurn(): { contextUsed?: number; usage?: UsageInfo } | undefined {
    const hasPendingUsage =
      this.usageAcc.contextUsed !== undefined || this.usageAcc.plannerCalls > 0;
    if (!this.projectingTurn && !this.stalledPlanner && !hasPendingUsage) {
      return undefined;
    }
    const summary = this.readAccumulatedUsageSummary();
    this.resetTurnState();
    return summary.contextUsed === undefined && summary.usage === undefined ? undefined : summary;
  }

  /** 只读探针：供 ACP 自起回合在静默期到点时检测转录是否仍在运行/思考，绝不推进游标或改写内部账本。 */
  peekSpontaneousTurnTranscriptState(isTaskActive?: (taskId: string) => boolean): SelfResumedTranscriptPeek {
    const resolved = this.resolveFile();
    if (!resolved) return { phase: 'no-transcript', watermark: 'none' };
    const fileChanged = this.file !== undefined && this.file !== resolved;
    const reanchored = fileChanged || fileSizeOf(resolved) < this.watchOffset;
    const scanOffset = reanchored
      ? findOffsetAfterStep(resolved, this.maxSeenStepIndex)
      : this.watchOffset;
    const collected = collectTurnWindowEvents(resolved, scanOffset, {
      ...(reanchored ? { minStepIndex: this.maxSeenStepIndex } : {}),
      isSubagentMessageConsumed: this.cb.isSubagentMessageConsumed,
      isSubagentFailureConsumed: this.cb.isSubagentFailureConsumed,
      isTaskActive: isTaskActive ?? this.cb.isTaskActive,
    });
    const hasPartialTail = collected.fileSize > Math.max(collected.startOffset, collected.consumedOffset);
    const lastStepIndex = collected.events.at(-1)?.stepIndex ?? -1;
    const watermark = `${collected.fileSize}:${collected.events.length}:${lastStepIndex}:${hasPartialTail ? 1 : 0}`;
    const phase = classifySelfResumedTranscriptWindow({
      events: collected.events,
      lastPlannerIdx: collected.lastPlannerIdx,
      lastRunningIdx: collected.lastRunningIdx,
      hasPartialTail,
    });
    return { phase, watermark };
  }

  private scanTurnWindow(
    scanStartOffset: number,
    opts?: {
      isTaskActive?: (taskId: string) => boolean;
      collectUsage?: boolean;
      stopOnSubagentNotify?: boolean;
      fromWatchCursor?: boolean;
    },
  ): SpontaneousTurnTranscriptSync {
    const prevFile = this.file;
    const prevWatchOffset = this.watchOffset;
    const prevMaxSeenStep = this.maxSeenStepIndex;
    this.lastSubagentDispatches = [];
    this.lastTurnEndTaskState = { startedTaskIds: [], completions: [] };
    const resolved = this.resolveFile();
    if (!resolved) {
      return { runningTaskIds: [], taskState: this.lastTurnEndTaskState, dispatches: [] };
    }
    const fileChanged = prevFile !== undefined && prevFile !== resolved;
    const reanchored = fileChanged || fileSizeOf(resolved) < Math.max(scanStartOffset, prevWatchOffset);
    const filterMinStep = reanchored
      ? opts?.fromWatchCursor
        ? prevMaxSeenStep
        : this.turnMinStepIndex
      : undefined;
    const effectiveScanStart = reanchored
      ? findOffsetAfterStep(resolved, filterMinStep ?? -1)
      : scanStartOffset;
    if (reanchored) {
      this.turnStartOffset = findOffsetAfterStep(resolved, this.turnMinStepIndex);
    }
    this.file = resolved;

    const { startOffset, fileSize, events, lastPlannerIdx, lastRunningIdx } = collectTurnWindowEvents(
      resolved,
      effectiveScanStart,
      {
        ...(filterMinStep !== undefined ? { minStepIndex: filterMinStep } : {}),
        isSubagentMessageConsumed: this.cb.isSubagentMessageConsumed,
        isSubagentFailureConsumed: this.cb.isSubagentFailureConsumed,
        isTaskActive: opts?.isTaskActive ?? this.cb.isTaskActive,
      },
    );
    const sameFile = !reanchored && startOffset >= scanStartOffset;
    const advanceWatchOffset = (nextOffset: number): void => {
      if (!sameFile || nextOffset > prevWatchOffset) this.watchOffset = nextOffset;
    };

    if (events.length === 0) {
      if (fileSize <= startOffset) {
        const { size, maxStepIndex } = tailMaxStepIndex(resolved);
        advanceWatchOffset(size);
        if (maxStepIndex > this.maxSeenStepIndex) this.maxSeenStepIndex = maxStepIndex;
      } else {
        // 文件末尾仅存在尚未闭合换行的半行：游标停在起点等待完整行，避免吞掉首行。
        advanceWatchOffset(startOffset);
      }
      return { runningTaskIds: [], taskState: this.lastTurnEndTaskState, dispatches: [] };
    }

    // 游标只推进到「尚未被 ACP 消费的 SYSTEM_MESSAGE」或「终结 PLANNER_RESPONSE 之后的新通知」之前；
    // 其余步骤按完整行真实字节结尾推进并同步最大步号。
    let safeOffset = startOffset;
    let safeCount = 0;
    let lastSafePlannerIdx = -1;
    let seenTerminalPlanner = false;
    const startedTaskIds: string[] = [];
    const completions: AntigravityTaskCompletion[] = [];
    const safeSteps: AntigravityTranscriptStep[] = [];
    const windowNewSteps: AntigravityTranscriptStep[] = [];
    const usageAcc: UsageAccumulator = { usageTotal: { ...ZERO_BREAKDOWN }, plannerCalls: 0, contextUsed: undefined };

    const tailBoundary = Math.max(lastPlannerIdx, lastRunningIdx);
    const stopOnSubagentNotify = opts?.stopOnSubagentNotify ?? false;
    const acpConfirmedEndIdx = resolveAcpConfirmedEndIndex(events, this.cb.getAcpTurnEvidence?.());
    for (let i = 0; i < events.length; i += 1) {
      const ev = events[i]!;
      const isNewStep = sameFile ? ev.endOffset > prevWatchOffset : ev.stepIndex > prevMaxSeenStep;
      // 尾随未消费的 SYSTEM_MESSAGE（或已越过当前回合终结 PLANNER_RESPONSE 后的新通知）留给尾随器结算；
      // 若后续步骤已有本回合 ACP 交付证据（单次 session/prompt 多波次自唤醒），则不因前序空工具 PLANNER 提前截断。
      // 回合后迟到重绑（stopOnSubagentNotify）遇到子代理/新系统通知时，仅当通知之后至当前回合终结前仍含匹配待绑定调用的派发才跨越，否则截断保护下轮。
      if (
        shouldBreakTurnWindowScan({
          index: i,
          acpConfirmedEndIdx,
          seenTerminalPlanner,
          tailBoundary,
          isSystemNotify: ev.isSystemNotify,
          isSubagentNotify: ev.isSubagentNotify,
          isNewStep,
          stopOnSubagentNotify,
          hasLookaheadMatch: () =>
            Boolean(
              this.cb.matchesUnboundSubagentDispatch &&
                hasLookaheadMatchingSubagentDispatch(
                  events,
                  i + 1,
                  safeSteps,
                  this.cb.matchesUnboundSubagentDispatch,
                ),
            ),
        })
      ) {
        break;
      }
      safeCount = i + 1;
      safeOffset = ev.endOffset;
      if (ev.step) {
        safeSteps.push(ev.step);
        if (isNewStep) {
          windowNewSteps.push(ev.step);
        }
        if (ev.step.kind === 'planner') {
          lastSafePlannerIdx = i;
          seenTerminalPlanner = !ev.step.incomplete && ev.step.toolCalls.length === 0;
        }
      }
      if (ev.stepIndex > this.maxSeenStepIndex) this.maxSeenStepIndex = ev.stepIndex;
      if (ev.runningTaskId) startedTaskIds.push(ev.runningTaskId);
      if (ev.taskCompletion) completions.push(ev.taskCompletion);
      if (
        opts?.collectUsage &&
        (sameFile || ev.stepIndex > prevMaxSeenStep) &&
        (ev.step?.kind === 'planner' || ev.step?.kind === 'checkpoint')
      ) {
        accumulateStepUsage(usageAcc, ev.step, ev.step.kind === 'planner');
      }
    }

    const dispatches = antigravitySubagentDispatchEvidence(safeSteps);
    this.lastSubagentDispatches = dispatches;
    this.lastTurnEndTaskState = { startedTaskIds, completions };
    advanceWatchOffset(safeOffset);
    this.cb.onTurnWindowSteps?.(windowNewSteps);

    const running = new Set<string>();
    for (let i = 0; i < safeCount; i += 1) {
      const ev = events[i]!;
      if (ev.runningTaskId) {
        running.add(ev.runningTaskId);
      } else if (ev.completionTaskId && i < lastSafePlannerIdx) {
        running.delete(ev.completionTaskId);
      }
    }
    const usage =
      opts?.collectUsage && usageAcc.plannerCalls > 0
        ? usageFromBreakdown(usageAcc.usageTotal, { apiCalls: usageAcc.plannerCalls })
        : undefined;
    return {
      runningTaskIds: [...running],
      taskState: this.lastTurnEndTaskState,
      dispatches,
      ...(usageAcc.contextUsed === undefined ? {} : { contextUsed: usageAcc.contextUsed }),
      ...(usage === undefined ? {} : { usage }),
    };
  }

  /** 存在未结清后台工作时启动尾随轮询（幂等）。 */
  startWatching(): void {
    if (this.timer) return;
    if (!this.file) {
      const resolved = this.resolveFile();
      if (resolved) {
        this.file = resolved;
        if (this.watchOffset === 0 && this.maxSeenStepIndex < 0) {
          const { size, maxStepIndex } = tailMaxStepIndex(resolved);
          this.watchOffset = size;
          this.maxSeenStepIndex = maxStepIndex;
          this.turnMinStepIndex = maxStepIndex;
          this.workflowPeekMinStepIndex = maxStepIndex;
          this.subagentPeekMinStepIndex = maxStepIndex;
        }
      }
    }
    this.scheduleNext();
  }

  stop(): void {
    this.watchGen += 1;
    this.stopTimer();
    this.resetTurnState();
  }

  /** 新用户 prompt 跳游标前同步读取 `[watchOffset .. EOF]` 未消费步骤并推进游标，防止轮询间隙内终态通知被吞。 */
  drainUnreadTailSteps(): readonly AntigravityTranscriptStep[] {
    const drained = collectUnreadTailSteps({
      resolved: this.resolveFile(),
      prevFile: this.file,
      watchOffset: this.watchOffset,
      maxSeenStepIndex: this.maxSeenStepIndex,
      fileSizeOf,
      findOffsetAfterStep,
      streamCompleteLines,
      parseStep: parseAntigravityTranscriptStep,
    });
    this.file = drained.file;
    this.watchOffset = drained.watchOffset;
    this.maxSeenStepIndex = drained.maxSeenStepIndex;
    const dispatches = antigravitySubagentDispatchEvidence(drained.steps);
    if (dispatches.length > 0) this.lastSubagentDispatches = dispatches;
    return drained.steps;
  }

  /** 单步轮询（公开供单测确定性驱动）。 */
  pollOnce(now = Date.now()): void {
    if (this.cb.isBusyOnAcp()) return;
    const pollGen = this.watchGen;
    const resolved = this.resolveFile();
    if (resolved) {
      if (this.file !== resolved) {
        this.file = resolved;
        this.watchOffset = findOffsetAfterStep(resolved, this.maxSeenStepIndex);
        if (this.projectingTurn || this.stalledPlanner) {
          const minStep = this.projectingTurn
            ? this.turnMinStepIndex
            : (this.stalledPlanner?.anchor?.prevMaxStep ?? this.turnMinStepIndex);
          this.turnStartOffset = findOffsetAfterStep(resolved, minStep);
        } else {
          this.turnStartOffset = this.watchOffset;
          this.turnMinStepIndex = Math.max(this.turnMinStepIndex, this.maxSeenStepIndex);
          this.workflowPeekMinStepIndex = Math.max(this.workflowPeekMinStepIndex, this.maxSeenStepIndex);
          this.subagentPeekMinStepIndex = Math.max(this.subagentPeekMinStepIndex, this.maxSeenStepIndex);
        }
      }

      const prevOffset = this.watchOffset;
      const { startOffset, consumedOffset } = streamCompleteLines(
        resolved,
        prevOffset,
        (line, lineStart, lineEnd) => {
          this.watchOffset = lineEnd;
          if (!line) return true;
          const step = parseAntigravityTranscriptStep(line);
          if (!step) return true;
          // 注意：并发工具结果可能乱序落盘（如 step 575 先写、step 571 后写），
          // 已打开的合成工具步骤允许按 stepIndex 补齐，其余严格要求 > maxSeenStepIndex。
          const isPendingToolResult =
            step.kind === 'generic' && this.openedTools.has(step.stepIndex);
          if (!isPendingToolResult && step.stepIndex <= this.maxSeenStepIndex) return true;
          const prevMaxStep = this.maxSeenStepIndex;
          if (step.stepIndex > this.maxSeenStepIndex) this.maxSeenStepIndex = step.stepIndex;
          this.stepOpenAnchor = { file: resolved, offset: lineStart, prevMaxStep };
          let ok = false;
          try {
            ok = this.consumeStep(step, now);
          } finally {
            this.stepOpenAnchor = undefined;
          }
          if (!ok) {
            this.watchOffset = lineStart;
            this.maxSeenStepIndex = prevMaxStep;
            return false;
          }
          if (this.watchGen !== pollGen || this.cb.isBusyOnAcp()) return false;
          return true;
        },
      );
      if (consumedOffset === startOffset && startOffset !== prevOffset) {
        this.watchOffset = startOffset;
      }
      if (this.watchGen !== pollGen || this.cb.isBusyOnAcp()) return;
    }

    if (this.projectingTurn || this.stalledPlanner || this.cb.hasBackgroundPending() || this.cb.hasPendingExecutorFailure?.()) {
      const failure = this.cb.pollExecutorFailure?.();
      if (failure) {
        this.stopTimer();
        this.resetTurnState();
        this.cb.onExecutorFailure?.(failure);
        return;
      }
    }

    if (this.stalledPlanner && now - this.stalledPlanner.since >= this.stallMs) {
      // 非跳过权限下工具确认或任意模式下 ask_question 长时间未落盘 GENERIC → 卡在确认/提问，
      // 交由适配器发 continuation prompt 挂载真实交互流（此前未广播该步骤，无重复）。
      this.stalledPlanner = undefined;
      this.stopTimer();
      this.cb.onInteractionStall();
    }
  }

  private consumeStep(step: AntigravityTranscriptStep, now: number): boolean {
    if (step.kind === 'system') {
      this.consumedUnseenSteps = true;
      if (step.subagentFailure) this.cb.onSubagentFailure?.(step.subagentFailure);
      else if (step.taskCompletion) this.cb.onTaskCompletion(step.taskCompletion);
      else if (step.subagentMessage) this.cb.onSubagentMessage(step.subagentMessage);
      return true;
    }

    if (step.kind === 'checkpoint') {
      if (!this.ensureTurnOpen()) return false;
      this.consumedUnseenSteps = true;
      accumulateStepUsage(this.usageAcc, step, false);
      this.cb.onCheckpoint?.();
      return true;
    }

    if (step.kind === 'planner') {
      if (this.stalledPlanner) {
        if (!this.emitPlannerStep(this.stalledPlanner.step)) return false;
        this.stalledPlanner = undefined;
      }
      const hasSwarmWait = step.toolCalls.some((tool) => canonicalSwarmToolName(tool.name) === 'swarm_wait');
      const mayAwaitInteraction =
        step.toolCalls.length > 0 &&
        step.toolCalls.some((tool) => {
          const swarmTool = canonicalSwarmToolName(tool.name);
          if (swarmTool === 'swarm_wait') return false;
          if (hasSwarmWait && (swarmTool === 'read_board' || swarmTool === 'post_message')) return false;
          return isInteractiveQuestionTool(tool.name) || !this.cb.skipPermissions();
        });
      if (mayAwaitInteraction) {
        this.consumedUnseenSteps = true;
        this.stalledPlanner = {
          step,
          since: now,
          ...(this.stepOpenAnchor ? { anchor: this.stepOpenAnchor } : {}),
        };
        return true;
      }
      return this.emitPlannerStep(step);
    }

    // GENERIC 到来证明上一条挂起观测的 PLANNER_RESPONSE 已获准执行。
    if (this.stalledPlanner) {
      if (!this.emitPlannerStep(this.stalledPlanner.step)) return false;
      this.stalledPlanner = undefined;
    }
    return this.emitGenericStep(step);
  }

  private ensureTurnOpen(): boolean {
    if (this.projectingTurn) return true;
    if (this.cb.onOpenTurn() === false) return false;
    this.projectingTurn = true;
    const anchor = this.stalledPlanner?.anchor ?? this.stepOpenAnchor;
    if (anchor) {
      const targetFile = this.file ?? anchor.file;
      const anchorOffset =
        anchor.file === targetFile
          ? anchor.offset
          : findOffsetAfterStep(targetFile, anchor.prevMaxStep);
      this.turnStartOffset = anchorOffset;
      this.turnMinStepIndex = anchor.prevMaxStep;
      this.resetWorkflowPeek(targetFile, anchorOffset, anchor.prevMaxStep);
      this.resetSubagentPeek(targetFile, anchorOffset, anchor.prevMaxStep);
    }
    return true;
  }

  private readAccumulatedUsageSummary(): { contextUsed?: number; usage?: UsageInfo } {
    const usage =
      this.usageAcc.plannerCalls > 0
        ? usageFromBreakdown(this.usageAcc.usageTotal, { apiCalls: this.usageAcc.plannerCalls })
        : undefined;
    return {
      ...(this.usageAcc.contextUsed === undefined ? {} : { contextUsed: this.usageAcc.contextUsed }),
      ...(usage === undefined ? {} : { usage }),
    };
  }

  private emitPlannerStep(step: Extract<AntigravityTranscriptStep, { kind: 'planner' }>): boolean {
    if (!this.ensureTurnOpen()) return false;
    this.consumedUnseenSteps = true;
    accumulateStepUsage(this.usageAcc, step, true);
    if (step.thinking) this.cb.onThinking(step.thinking);
    for (const call of step.toolCalls) {
      const update = buildTranscriptToolCallUpdate(call, this.cb.cwd);
      const id = str(update.toolCallId)!;
      this.openedTools.set(call.resultStepIndex, id);
      this.cb.onToolCall(update, false);
    }
    if (step.content) {
      this.tailText = (this.tailText + step.content).slice(-2048);
      this.cb.onText(step.content);
    }
    if (step.toolCalls.length === 0) {
      const summary = {
        ...this.readAccumulatedUsageSummary(),
        tailText: this.tailText,
      };
      this.resetTurnState();
      this.cb.onTurnComplete(summary);
    }
    return true;
  }

  private emitGenericStep(step: Extract<AntigravityTranscriptStep, { kind: 'generic' }>): boolean {
    const toolCallId = this.openedTools.get(step.stepIndex);
    if (!toolCallId) {
      this.consumedUnseenSteps = true;
      if (step.status === 'RUNNING' && step.backgroundTaskId) {
        this.cb.onBackgroundTaskStarted?.(step.backgroundTaskId);
      }
      return true;
    }
    if (!this.ensureTurnOpen()) return false;
    this.consumedUnseenSteps = true;
    if (step.status === 'RUNNING') {
      const text = step.content;
      this.cb.onToolCall(
        {
          toolCallId,
          status: 'in_progress',
          ...(text
            ? { content: [{ type: 'content', content: { type: 'text', text } }] }
            : {}),
        },
        true,
      );
      return true;
    }
    this.openedTools.delete(step.stepIndex);
    const text = step.content ?? step.error;
    this.cb.onToolCall(
      {
        toolCallId,
        status: antigravityTranscriptToolStatus(step.status),
        ...(text
          ? { content: [{ type: 'content', content: { type: 'text', text } }] }
          : {}),
      },
      true,
    );
    return true;
  }

  private resolveFile(): string | undefined {
    return resolveAntigravityTranscriptFile(
      this.cb.sessionId(),
      this.cb.acpArgs(),
      this.cb.env,
    );
  }

  private scheduleNext(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.pollOnce();
      if (this.projectingTurn || this.stalledPlanner || this.cb.hasBackgroundPending() || this.cb.hasPendingExecutorFailure?.()) {
        this.scheduleNext();
      }
    }, this.pollMs);
    this.timer.unref?.();
  }

  private stopTimer(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private resetTurnState(): void {
    this.projectingTurn = false;
    this.lastSubagentDispatches = [];
    this.openedTools.clear();
    this.usageAcc.usageTotal = { ...ZERO_BREAKDOWN };
    this.usageAcc.plannerCalls = 0;
    this.usageAcc.contextUsed = undefined;
    this.tailText = '';
    this.stalledPlanner = undefined;
  }
}
