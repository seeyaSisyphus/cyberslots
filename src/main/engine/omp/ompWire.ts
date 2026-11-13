/**
 * ompWire —— oh-my-pi RPC 帧解码、常量、状态视图类型与纯投影映射。
 *
 * 从 `OmpAdapter.ts` 拆出的纯协议层（无进程/传输/状态机副作用）：
 *  - CLI 启动参数构造与模型/路径辅助；
 *  - 帧字段提取（`isRecord`/`str`/`num`/`asyncJobOf`/`errorTextOf`）；
 *  - 工具卡/计划/命令/Goal/审批/单值询问纯映射；
 *  - `<task-result>` 信封与持续时间解析；
 *  - 子代理卡去重签名（`subagentCardSig`）。
 */

import { existsSync } from 'node:fs';

import type {
  GoalInfo,
  PermissionMode,
  PermissionOptionView,
  PlanEntry,
  SlashCommandInfo,
  ToolCallStatus,
} from '@shared/types';
import type { BackgroundTaskStatus } from '@shared/backgroundTask';

import { L } from '../../i18n';
import { DEFAULT_TURN_WATCHDOG_MIN } from '../turnWatchdog';
import type { ToolCardContentInput } from '../toolCard';
import type { SubagentStream } from '../subagentStream';
import {
  TOOL_APPROVAL_APPROVE,
  TOOL_APPROVAL_DENY,
  type ToolApprovalDescriptor,
} from './approvalTitle';
import type { AskQuestion, GenericQuestion } from './askForm';
import { approvalBucket } from './approvalMode';
import type { HostMcpServerSpec } from './hostToolsBridge';
import type { OmpFrame, OmpTransportFactory } from './rpcTransport';

/** 权限轴档位全集（与旧 omp 同构）：plan 已拆为独立开关、不进此列。 */
export const AVAILABLE_MODES: PermissionMode[] = ['default', 'auto', 'yolo'];

/** 控制面命令的默认超时（ack / get_state / set_model / abort 等短命令）。 */
export const CONTROL_REQUEST_TIMEOUT_MS = 60_000;

/** 模型目录拉取超时（`get_available_models` 实测 1.65MB / 7 片，比特大但仍是控制面调用）。 */
export const CATALOG_REQUEST_TIMEOUT_MS = 45_000;

/**
 * 后台账「异步工作」合成 key（`rpc:async:<gen>`）的**绝对生命周期上界**（红线 2）。
 * 到点兜底收账，只向「少计」方向容错。
 */
export const ASYNC_WORK_CEILING_MS = DEFAULT_TURN_WATCHDOG_MIN * 60_000;

/** permissionMode → spawn flag（approval 不在 RPC 运行时面，只能换参数重启进程）。 */
export function approvalArgs(mode: PermissionMode): string[] {
  switch (approvalBucket(mode)) {
    case 'write':
      return ['--approval-mode', 'write'];
    case 'yolo':
      return ['--auto-approve'];
    default:
      return ['--approval-mode', 'always-ask'];
  }
}

/** 一帧序列化后的 utf8 字节数（含尾随换行 —— 与传输层 `send` 的口径逐位一致）。 */
export function frameBytes(frame: OmpFrame): number {
  return Buffer.byteLength(`${JSON.stringify(frame)}\n`, 'utf8');
}

/** 上游「生成失败当正文」假正常签名。**必须锚到行尾**（`$`）。 */
export const GENERATION_FAILED_RE =
  /Generation failed with finish reason:\s*(MALFORMED_FUNCTION_CALL|UNEXPECTED_TOOL_CALL)\s*$/i;

/**
 * **按设计不投**的已知帧 —— 显式列出，未列出的才进审计。
 */
export const DEFERRED_FRAMES = new Set<string>([
  'todo_auto_clear',
  'retry_fallback_applied',
  'retry_fallback_succeeded',
  'tool_stream_update',
  'model_changed',
  'advisor_cost_changed',
  'advisor_yielded',
  'ttsr_triggered',
  'irc_message',
  'cache_warming_start',
  'cache_warming_end',
  'config_warnings_changed',
  'manual_compaction_start',
  'manual_compaction_end',
  'btw_delta',
  'btw_record',
  'live_phase',
  'live_levels',
  'live_transcript',
  'live_end',
]);

/** `extension_ui_request.method` 中 CS 无对应面、已知可忽略的方法（不审计，防刷屏）。 */
export const IGNORED_UI_METHODS = new Set<string>([
  'setWidget',
  'setStatus',
  'setTitle',
  'set_editor_text',
  'open_url',
]);

/** 本回合从实时帧捕获的致命失败（红线 9）。 */
export interface TurnFailure {
  message: string;
  code?: string;
  status?: number;
  /** 产出点显式声明的瞬时性（自动重试分类优先信它，见 turnRetry）。 */
  transient?: boolean;
  /** 自动重试的纠正提示与气泡短标签（见 EngineEvent.error）。 */
  retryText?: string;
  retryDisplayText?: string;
  retryMaxAttempts?: number;
}

export interface ActiveTurn {
  id: number;
  /** 宿主 prompt 发起的回合（有 `prompt_result` 收据）vs 引擎自发回合。 */
  host: boolean;
  startedAt: number;
  /** 收尾时是否仍有引擎侧后台工作未完结（`agent_end.awaitingAsyncWork` 等）。 */
  backgroundPending: boolean;
}

/** 挂起审批（`extension_ui_request{method:"select",options:<审批选项族>}`）。 */
export interface PendingApproval {
  kind: 'approval';
  /** 引擎给出的**全部** option 文本（应答即选中项原样回传）。 */
  options: string[];
  /** title 解析出的工具信息（未知工具也有 —— 正文原样透传）。 */
  descriptor: ToolApprovalDescriptor;
}

/** 富 `ask` 帧的整单流程（逐问出卡，收齐后一次性 `answers[]`）。 */
export interface AskFlow {
  /** 引擎侧整单 request id（应答用它，不是逐问卡的 requestId）。 */
  uiId: string;
  questions: AskQuestion[];
  /** 已出到第几问。 */
  step: number;
}

/** 单值帧（select/confirm/input/editor）的挂起项。 */
export interface PendingSingle {
  question: GenericQuestion;
  uiId: string;
}

/** 在途宿主工具调用（`host_tool_call` → MCP 执行 → `host_tool_result`）。 */
export interface PendingHostCall {
  /** 引擎侧 `host_tool_call.id`（回包与取消都按它认）。 */
  callId: string;
  /** 引擎侧工具调用 id（与 `tool_execution_*` 同源，仅诊断用）。 */
  toolCallId: string;
  toolName: string;
  controller: AbortController;
  canceled: boolean;
}

export interface OmpAdapterOptions {
  cwd: string;
  modelId?: string;
  permissionMode?: PermissionMode;
  /** 恢复既有引擎会话（**会话文件绝对路径** = 本适配器的 engineSessionId 主锚）。 */
  resumeSessionId?: string;
  /** 会话存储目录（`--session-dir`）；缺省 = 引擎默认会话区。 */
  sessionDir?: string;
  /** 追加 system prompt（`--append-system-prompt`，工具使用提示等）。 */
  systemPrompt?: string;
  /** 其余工作区根（可重复 `--add-dir`）。 */
  extraDirs?: string[];
  /** 额外 config overlay（`--config`；子代理模型 / goal continuationModes 等）。 */
  configFiles?: string[];
  /** 回合活性看门狗（分钟）：连续无协议事件判僵死；0 = 关，缺省 = 默认 30。 */
  turnTimeoutMin?: number;
  /** 显式 CLI 路径（settings override）。 */
  cliPath?: string;
  /** 无人值守（赛马角色会话）：审批与提问**自动应答**。 */
  unattended?: boolean;
  /** 宿主工具（MCP server）清单。 */
  hostMcpServers?: HostMcpServerSpec[];
  createTransport?: OmpTransportFactory;
}

/** `provider/modelId` → `{provider, modelId}`（首个 `/` 切分）。 */
export function splitModelRef(ref: string): { provider: string; modelId: string } {
  const slash = ref.indexOf('/');
  if (slash <= 0 || slash >= ref.length - 1) return { provider: '', modelId: ref };
  return { provider: ref.slice(0, slash), modelId: ref.slice(slash + 1) };
}

/** 会话文件仍在？`--session <path>` 对缺失路径 fail-closed。 */
export function resumeSessionFileExists(path: string | undefined): boolean {
  if (!path) return false;
  try {
    return existsSync(path);
  } catch {
    return false;
  }
}

/** goal 续跑 overlay 的**内容**（`--config` 指向的 YAML）——单一真源。 */
export const OMP_GOAL_OVERLAY_YAML = 'goal:\n  continuationModes:\n    - rpc\n';

/** 构造 `omp --mode rpc-ui` 的 spawn 参数（独立函数便于测试断言）。 */
export function buildOmpArgs(opts: OmpAdapterOptions): string[] {
  const args: string[] = [];
  for (const f of opts.configFiles ?? []) args.push('--config', f);
  args.push('--mode', 'rpc-ui', ...approvalArgs(opts.permissionMode ?? 'default'), '--no-extensions');
  if (opts.modelId) args.push('--model', opts.modelId);
  if (opts.sessionDir) args.push('--session-dir', opts.sessionDir);
  if (resumeSessionFileExists(opts.resumeSessionId)) args.push('--session', opts.resumeSessionId!);
  for (const dir of opts.extraDirs ?? []) args.push('--add-dir', dir);
  if (opts.systemPrompt) args.push('--append-system-prompt', opts.systemPrompt);
  return args;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** 批量 task（`args.tasks[]`）首个槽位的任务书（RPC 实测派发恒走批量形态）。 */
export function batchTaskOf(args: Record<string, unknown>): unknown {
  const tasks = args.tasks;
  if (!Array.isArray(tasks) || tasks.length === 0) return undefined;
  const first = tasks[0];
  return isRecord(first) ? first.task : undefined;
}

/** 工具结果/进度信封里的后台任务结构（`details.async`）。 */
export function asyncJobOf(envelope: unknown): Record<string, unknown> | undefined {
  if (!isRecord(envelope)) return undefined;
  const details = isRecord(envelope.details) ? envelope.details : undefined;
  return details && isRecord(details.async) ? details.async : undefined;
}

/** 文件工具终态的 `details.resolvedPath` → locations。 */
export function resolvedToolLocationsFor(toolName: string, value: unknown): string[] | undefined {
  if (toolName !== 'edit' && toolName !== 'write') return undefined;
  if (!isRecord(value) || !isRecord(value.details)) return undefined;
  const path = str(value.details.resolvedPath);
  return path ? [path] : undefined;
}

/** 后台任务 rail 的 taskId 命名空间。 */
export function subagentBackgroundTaskId(view: { id: string; parentToolCallId?: string }): string {
  return view.parentToolCallId !== undefined
    ? `subagent:${view.parentToolCallId}:${view.id}`
    : `subagent:${view.id}`;
}

/** 异步作业 taskId：带**进程代际**。 */
export function asyncBackgroundTaskId(spawnGen: number, jobId: string): string {
  return `async:${spawnGen}:${jobId}`;
}

/** 取文本首个非空行（子代理标题/进度摘要只显示一行）。 */
export function firstNonEmptyLine(text: string | undefined): string | undefined {
  if (!text) return undefined;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

/** 子代理 rail 标题：模型自选 name（= 帧 `id`）→ 任务书首行（不用 `agent`）。 */
export function subagentBackgroundTitle(payload: Record<string, unknown>): string | undefined {
  return (
    firstNonEmptyLine(str(payload.name)) ??
    firstNonEmptyLine(str(payload.id)) ??
    firstNonEmptyLine(str(payload.description)) ??
    firstNonEmptyLine(str(payload.assignment) ?? str(payload.task))
  );
}

/** `recentOutput` 是字符串数组；对象形态按 text/line 兜底。 */
export function outputTailLines(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const lines: string[] = [];
  for (const item of raw) {
    const line = str(item) ?? (isRecord(item) ? (str(item.text) ?? str(item.line)) : undefined);
    if (line !== undefined) lines.push(line);
  }
  return lines.length > 0 ? lines.slice(-20) : undefined;
}

/** 进度帧的引擎原生当前行：`lastIntent` → 最近工具的 intent/tool。 */
export function engineProgressLine(progress: Record<string, unknown>): string | undefined {
  const intent = str(progress.lastIntent);
  if (intent !== undefined) return intent;
  const recentTools = Array.isArray(progress.recentTools) ? progress.recentTools : undefined;
  const lastTool = recentTools && recentTools.length > 0 ? recentTools[recentTools.length - 1] : undefined;
  return isRecord(lastTool) ? (str(lastTool.intent) ?? str(lastTool.tool)) : undefined;
}

/** 子代理终态（lifecycle / progress / async-result）→ 后台任务终态。 */
export function backgroundStatusFromTerminal(raw: string | undefined): BackgroundTaskStatus {
  switch (raw) {
    case 'failed':
      return 'failed';
    case 'aborted':
    case 'cancelled':
    case 'canceled':
      return 'canceled';
    case 'timed_out':
    case 'timeout':
      return 'timed_out';
    default:
      return 'completed';
  }
}

/** 异步作业 `details.async.state` → 后台任务终态（未知终态如实标失联）。 */
export function backgroundStatusFromAsyncState(raw: string | undefined): BackgroundTaskStatus {
  switch (raw) {
    case 'completed':
      return 'completed';
    case 'failed':
    case 'error':
      return 'failed';
    case 'cancelled':
    case 'canceled':
    case 'aborted':
      return 'canceled';
    case 'timed_out':
    case 'timeout':
      return 'timed_out';
    default:
      return 'lost';
  }
}

/** 终态帧上的错误正文（`error` 可为字符串或 `{message}`；`errorMessage` 兜底）。 */
export function errorTextOf(detail: Record<string, unknown> | undefined): string | undefined {
  if (!detail) return undefined;
  const error = detail.error;
  if (typeof error === 'string' && error.length > 0) return error;
  if (isRecord(error)) {
    const message = str(error.message);
    if (message) return message;
  }
  return str(detail.errorMessage);
}

/** omp 待办 → CyberSlots 计划条目。 */
export function mapOmpTodos(raw: unknown): PlanEntry[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: PlanEntry[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const content = str(item.content);
    if (!content) continue;
    const status = str(item.status) ?? 'pending';
    if (status === 'abandoned') continue;
    out.push({
      content,
      status: status === 'completed' ? 'completed' : status === 'in_progress' ? 'in_progress' : 'pending',
    });
  }
  return out.length > 0 ? out : undefined;
}

/** `TodoPhase[]` 拍平为计划条目。 */
export function mapOmpTodoPhases(raw: unknown): PlanEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const flat: unknown[] = [];
  for (const phase of raw) {
    if (!isRecord(phase) || !Array.isArray(phase.tasks)) continue;
    flat.push(...phase.tasks);
  }
  return mapOmpTodos(flat);
}

/** 异步投递信封里的 `<task-result>` 块。 */
export interface TaskResultEnvelope {
  id: string;
  status: string;
  output?: string;
  abortReason?: string;
  /** 引擎人类可读时长（`5m22s` / `15.6s` / `1h2m3s`）→ 毫秒；解析失败 undefined。 */
  durationMs?: number;
  /** 正文来源：`<output>` 全文 / `<preview>` 预览 / `<merge-summary>` 或兜底文本。 */
  source: 'output' | 'preview' | 'merge';
}

const TASK_RESULT_RE = /<task-result\b([^>]*)>([\s\S]*?)<\/task-result>/g;
const TASK_RESULT_OUTPUT_RE = /<output>([\s\S]*?)<\/output>/;
const TASK_RESULT_PREVIEW_RE = /<preview\b[^>]*>([\s\S]*?)<\/preview>/;
const TASK_RESULT_MERGE_RE = /<merge-summary>([\s\S]*?)<\/merge-summary>/;
const TASK_RESULT_ABORT_RE = /<abort-reason>([\s\S]*?)<\/abort-reason>/;

/** 信封/作业状态 → 卡面 ToolCallStatus。 */
export function toolStatusFromEnvelope(raw: string | undefined): ToolCallStatus | undefined {
  switch (raw) {
    case undefined:
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'aborted':
    case 'cancelled':
    case 'canceled':
      return 'canceled';
    default:
      return 'completed';
  }
}

/** 引擎人类可读时长 → ms。 */
export function parseOmpDurationMs(raw: string | undefined): number | undefined {
  const text = raw?.trim();
  if (!text) return undefined;
  if (/^\d+(?:\.\d+)?$/u.test(text)) return Number(text);
  const m = /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?$/u.exec(text);
  if (!m || !m.slice(1).some((v) => v !== undefined)) return undefined;
  const [, h, min, s, ms] = m;
  const total =
    (h ? Number(h) * 3_600_000 : 0) +
    (min ? Number(min) * 60_000 : 0) +
    (s ? Number(s) * 1000 : 0) +
    (ms ? Number(ms) : 0);
  return Number.isFinite(total) ? total : undefined;
}

/** `<task-result>` 内文 → 正文与来源。 */
export function envelopeBody(inner: string): { body: string; source: 'output' | 'preview' | 'merge' } | undefined {
  const output = TASK_RESULT_OUTPUT_RE.exec(inner)?.[1];
  if (output !== undefined) return { body: output.trim(), source: 'output' };
  const preview = TASK_RESULT_PREVIEW_RE.exec(inner)?.[1];
  if (preview !== undefined) return { body: preview.trim(), source: 'preview' };
  const merge = TASK_RESULT_MERGE_RE.exec(inner)?.[1];
  if (merge !== undefined) return { body: merge.trim(), source: 'merge' };
  const fallback = inner
    .replace(/<meta\b[^>]*?\/?>/g, '')
    .replace(/<abort-reason>([\s\S]*?)<\/abort-reason>/g, '$1')
    .trim();
  return fallback ? { body: fallback, source: 'merge' } : undefined;
}

/** 解析投递信封里全部 `<task-result>` 块（缺 id 的块丢弃）。 */
export function parseTaskResultEnvelopes(text: string): TaskResultEnvelope[] {
  const out: TaskResultEnvelope[] = [];
  TASK_RESULT_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TASK_RESULT_RE.exec(text)) !== null) {
    const attrs = m[1] ?? '';
    const inner = m[2] ?? '';
    const id = /\bid="([^"]*)"/.exec(attrs)?.[1];
    if (!id) continue;
    const status = /\bstatus="([^"]*)"/.exec(attrs)?.[1] ?? 'completed';
    const body = envelopeBody(inner);
    const abortRaw = TASK_RESULT_ABORT_RE.exec(inner)?.[1];
    const durationMs = parseOmpDurationMs(/\bduration="([^"]*)"/.exec(attrs)?.[1]);
    out.push({
      id,
      status,
      ...(body ? { output: body.body, source: body.source } : { source: 'merge' as const }),
      ...(abortRaw !== undefined ? { abortReason: abortRaw.trim() } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    });
  }
  return out;
}

/** 从 `tool_execution_start.args` 取命令原文 / 写文件内容。 */
export function toolCardContentFor(
  toolName: string,
  args: Record<string, unknown> | undefined,
  intent: string | undefined,
): ToolCardContentInput | undefined {
  if (!args) return intent ? { text: intent } : undefined;
  switch (toolName) {
    case 'bash': {
      const command = str(args.command);
      return command ? { command } : intent ? { text: intent } : undefined;
    }
    case 'write': {
      const path = str(args.path) ?? str(args.file_path);
      const content = str(args.content);
      if (path && content !== undefined) return { diff: { path, newText: content } };
      return intent ? { text: intent } : undefined;
    }
    case 'edit': {
      const path = str(args.path) ?? str(args.file_path);
      if (path) {
        const oldText = str(args.oldText) ?? str(args.old_string);
        const newText = str(args.newText) ?? str(args.new_string);
        return {
          diff: {
            path,
            ...(oldText !== undefined ? { oldText } : {}),
            ...(newText !== undefined ? { newText } : {}),
          },
        };
      }
      return intent ? { text: intent } : undefined;
    }
    default:
      return intent ? { text: intent } : undefined;
  }
}

/** 未解析出工具信息时的兜底描述符。 */
export function unknownApproval(rawTitle: string | undefined): ToolApprovalDescriptor {
  return {
    toolName: 'unknown',
    known: false,
    args: {},
    ...(rawTitle ? { body: rawTitle } : {}),
    truncated: false,
  };
}

/** 审批卡标题。 */
export function approvalTitle(descriptor: ToolApprovalDescriptor | undefined): string {
  const toolName = descriptor?.toolName;
  switch (toolName) {
    case 'bash':
      return L('允许执行命令？', 'Allow running a command?');
    case 'edit':
      return L('允许编辑文件？', 'Allow editing a file?');
    case 'write':
      return L('允许写入文件？', 'Allow writing a file?');
    default:
      return toolName && toolName !== 'unknown'
        ? L(`允许工具 ${toolName}？`, `Allow tool ${toolName}?`)
        : L('需要授权', 'Permission required');
  }
}

/** 审批卡正文（含截断声明）。 */
export function approvalBody(descriptor: ToolApprovalDescriptor | undefined): string | undefined {
  const parts: string[] = [];
  if (descriptor?.body) parts.push(descriptor.body);
  if (descriptor?.truncated) {
    parts.push(
      L('⚠ 正文被引擎截断（超长命令/内容未完整展示）', '⚠ Body truncated by the engine (long command/content not fully shown)'),
    );
  }
  return parts.length > 0 ? parts.join('\n\n') : undefined;
}

/** 引擎审批选项 → 卡片选项：**逐项、原序、原文**映射。 */
export function approvalOptionViews(options: readonly string[]): PermissionOptionView[] {
  return options.map((option) => {
    if (option === TOOL_APPROVAL_APPROVE) {
      return { optionId: option, name: L('批准', 'Approve'), kind: 'allow_once' };
    }
    if (option === TOOL_APPROVAL_DENY) {
      return { optionId: option, name: L('拒绝', 'Deny'), kind: 'reject_once' };
    }
    return { optionId: option, name: option, kind: 'allow_session' };
  });
}

/** 单值帧的兜底标题（引擎未给 title 时）。 */
export function defaultSingleTitle(method: GenericQuestion['method']): string {
  switch (method) {
    case 'confirm':
      return L('请确认', 'Please confirm');
    case 'input':
      return L('请输入', 'Enter a value');
    case 'editor':
      return L('请编辑文本', 'Edit text');
    default:
      return L('请选择', 'Select an option');
  }
}

/** 单值帧应答形状（undefined = 无法映射）。 */
export function singleValueResponse(
  question: GenericQuestion,
  selected: string | undefined,
  note: string | undefined,
): { value?: string; confirmed?: boolean; cancelled?: boolean } | undefined {
  switch (question.method) {
    case 'confirm': {
      if (selected === 'yes') return { confirmed: true };
      if (selected === 'no') return { confirmed: false };
      return undefined;
    }
    case 'select': {
      if (note) return { value: note };
      if (selected !== undefined && question.options.includes(selected)) return { value: selected };
      return undefined;
    }
    default: {
      if (note) return { value: note };
      return undefined;
    }
  }
}

/** 无人值守下的单值帧自动应答（防无人应答挂死回合）。 */
export function autoResponseFor(question: GenericQuestion): { value?: string; confirmed?: boolean; cancelled?: boolean } {
  switch (question.method) {
    case 'select':
      return question.options[0] !== undefined ? { value: question.options[0] } : { cancelled: true };
    case 'confirm':
      return { confirmed: true };
    default:
      return { cancelled: true };
  }
}

/** GUI 语境下不适用/危险的斜杠命令。 */
export const COMMAND_BLACKLIST = new Set<string>([
  'share',
  'export',
  'stats',
  'computer',
  'browser',
  'join',
  'collab',
  'say',
  'quit',
  'exit',
]);

/** RPC 命令目录项 → CS 斜杠菜单项。 */
export function commandInfoFrom(item: Record<string, unknown>): SlashCommandInfo | undefined {
  const name = str(item.name);
  if (!name || COMMAND_BLACKLIST.has(name)) return undefined;
  const description = str(item.description);
  const input = isRecord(item.input) ? item.input : undefined;
  const hint = input ? str(input.hint) : undefined;
  return {
    name,
    ...(description !== undefined ? { description } : {}),
    ...(hint !== undefined ? { hint } : {}),
  };
}

/** RPC `goal_updated.goal.status` → CS `GoalInfo.status`。 */
export function goalStatusFor(raw: string | undefined): GoalInfo['status'] | null {
  switch (raw) {
    case 'active':
      return 'active';
    case 'paused':
      return 'paused';
    case 'budget-limited':
      return 'budgetLimited';
    case 'blocked':
      return 'blocked';
    case 'complete':
      return 'complete';
    case 'dropped':
      return null;
    default:
      return null;
  }
}

/** RPC `goal_updated.goal` → CS `GoalInfo`。 */
export function goalInfoFrom(goal: Record<string, unknown> | undefined): GoalInfo | null {
  if (!goal) return null;
  const status = goalStatusFor(str(goal.status));
  if (status === null) return null;
  const objective = str(goal.objective) ?? '';
  const tokensUsed = num(goal.tokensUsed) ?? 0;
  const timeUsedSeconds = num(goal.timeUsedSeconds) ?? 0;
  const createdAtMs = num(goal.createdAt);
  const updatedAtMs = num(goal.updatedAt);
  return {
    objective,
    status,
    tokensUsed,
    timeUsedSeconds,
    ...(createdAtMs !== undefined ? { createdAtMs } : {}),
    ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
  };
}

/** 一个子代理的适配器侧视图（RPC 帧 → 一张 TaskCard）。 */
export interface SubagentView {
  id: string;
  _emitSig?: string;
  lineLockedToEngine?: boolean;
  viewKey: string;
  cardId: string;
  splitCard?: boolean;
  slotIndex?: number;
  parentToolCallId?: string;
  turnId: number;
  agentType?: string;
  model?: string;
  modelSource?: 'engine' | 'inherited' | 'configured';
  taskPrompt?: string;
  taskPromptTruncated?: boolean;
  sessionFile?: string;
  detached?: boolean;
  startedAt?: number;
  title?: string;
  stream: SubagentStream;
  line: string;
  confirmed: boolean;
  runEpoch?: number;
  resultText?: string;
  resultLen: number;
  resultSource?: 'output' | 'preview' | 'merge';
  resultSettled?: boolean;
  stats?: { totalTokens?: number; totalDurationMs?: number; totalToolUseCount?: number };
  terminated: boolean;
}

/** 进度帧路径的卡面去重签名：覆盖 `emitSubagentCard` 在该路径会读到的视图字段。 */
export function subagentCardSig(view: SubagentView): string {
  return JSON.stringify({
    line: view.line,
    stats: view.stats
      ? {
          totalTokens: view.stats.totalTokens,
          totalDurationMs:
            view.stats.totalDurationMs !== undefined ? Math.floor(view.stats.totalDurationMs / 1000) : undefined,
          totalToolUseCount: view.stats.totalToolUseCount,
        }
      : undefined,
    model: view.model,
    modelSource: view.modelSource,
    agentType: view.agentType,
    sessionFile: view.sessionFile,
    taskPromptLen: view.taskPrompt?.length,
    taskPromptTruncated: view.taskPromptTruncated,
    title: view.title,
    detached: view.detached === true,
    id: view.id,
    confirmed: view.confirmed,
    terminated: view.terminated,
    runEpoch: view.runEpoch,
    resultLen: view.resultLen,
    resultSource: view.resultSource,
    resultSettled: view.resultSettled,
  });
}
