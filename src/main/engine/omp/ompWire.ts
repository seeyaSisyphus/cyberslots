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

import { OMP_READONLY_TOOLS, readOnlySystemInstruction } from '../readOnlyPolicy';
import { existsSync } from 'node:fs';

import type {
  GoalInfo,
  PermissionMode,
  PermissionOptionView,
  ToolCallStatus,
} from '@shared/types';
import type { BackgroundTaskStatus } from '@shared/backgroundTask';

import { L } from '../../i18n';
import { DEFAULT_TURN_WATCHDOG_MIN } from '../turnWatchdog';
import type { ResolvedProtocolProfile } from '../ir';
import { OMP_FRAME_CATALOG, OMP_UI_REQUEST_CATALOG } from './dialect';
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
import type { OmpFormField } from './ompHtmlForm';
import type { OmpFrame, OmpTransportFactory } from './rpcTransport';

import {
  asyncJobOf,
  batchTaskOf,
  commandInfoFrom,
  engineProgressLine,
  errorTextOf,
  firstNonEmptyLine,
  isRecord,
  mapOmpTodoPhases,
  mapOmpTodos,
  num,
  outputTailLines,
  resolvedToolLocationsFor,
  str,
  subagentBackgroundTitle,
  subagentTitleCandidate,
  type SubagentTitleCandidate,
  type SubagentTitleTier,
} from './dialect/wireParse';
export {
  asyncJobOf,
  batchTaskOf,
  commandInfoFrom,
  engineProgressLine,
  errorTextOf,
  firstNonEmptyLine,
  isRecord,
  mapOmpTodoPhases,
  mapOmpTodos,
  num,
  outputTailLines,
  resolvedToolLocationsFor,
  str,
  subagentBackgroundTitle,
  subagentTitleCandidate,
  type SubagentTitleCandidate,
  type SubagentTitleTier,
};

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
 * **按设计不投**的已知帧（从 `OMP_FRAME_CATALOG` 单一真值表派生）—— 显式列出，未列出的才进审计。
 */
export const DEFERRED_FRAMES = new Set<string>(OMP_FRAME_CATALOG.listKnownTypes().ignored);

/** `extension_ui_request.method` 中 CS 无对应面、已知可忽略的方法（从 `OMP_UI_REQUEST_CATALOG` 单一真值表派生）。 */
export const IGNORED_UI_METHODS = new Set<string>(OMP_UI_REQUEST_CATALOG.listKnownTypes().ignored);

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

/** 计划审批 select 的合法 option 文本（对齐 omp `src/modes/rpc/rpc-plan.ts`）。 */
export const RPC_PLAN_APPROVE_OPTION = 'Approve and execute';
export const RPC_PLAN_REFINE_OPTION = 'Refine plan';

/** 挂起审批（`extension_ui_request{method:"select",options:<审批选项族>}` 或计划审批）。 */
export interface PendingApproval {
  kind: 'approval';
  /** 引擎给出的**全部** option 文本（应答即选中项原样回传）。 */
  options: string[];
  /** title 解析出的工具信息（未知工具也有 —— 正文原样透传）。 */
  descriptor: ToolApprovalDescriptor;
  /** true = omp 原生计划审批（`approval:true` + `planFilePath`），绝不随权限档热切自动批准。 */
  planReview?: boolean;
}

/** 富 `ask` 帧的整单流程（逐问出卡，收齐后一次性 `answers[]`）。 */
export interface AskFlow {
  kind: 'ask';
  /** 引擎侧整单 request id（应答用它，不是逐问卡的 requestId）。 */
  uiId: string;
  questions: AskQuestion[];
  /** 已出到第几问。 */
  step: number;
}

/**
 * `omp 19.1.0` HTML `<form>` 提问帧的整单流程（逐字段出卡，收齐后一次性 `{data}`）。
 *
 * 与 `AskFlow` 共用 `QuestionFlowController`：`questions` 承载字段列表，
 * `answerPermission` 按 `kind` 分流到 `answerFormStep`。
 */
export interface OmpFormFlow {
  kind: 'form';
  uiId: string;
  questions: OmpFormField[];
  step: number;
  /** 无法在卡面渲染的块数（`<img>`/`<svg>`），出卡时提示用户。 */
  droppedBlocks: number;
  /** 无 `name` 被跳过的控件数（引擎不会为它们生成提交键）。 */
  droppedControls: number;
  /**
   * `<input type=hidden>` 的 `[name, value]`：引擎自己的提交语义是「hidden 值先铺底」，
   * 回包时必须一并带上（否则模型拿到的 `data` 少键，与终端内渲染的表单不等价）。
   */
  hidden: Array<[string, string]>;
}

/** 控制面登记的所有「逐问/逐字段」流程。 */
export type OmpFlow = AskFlow | OmpFormFlow;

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
  /** 宿主会话 id（仅用于只读审计日志摘要，不入 wire）。 */
  sessionId?: string;
  modelId?: string;
  /** 引擎级默认模型（模型不可用预校验回退时优先使用，对齐契约 173）。 */
  preferredModelId?: string;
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
  /** 只读 sidechat：构造期冻结 `--no-tools --tools=... --approval-mode always-ask`。 */
  readOnly?: boolean;
  /** 宿主工具（MCP server）清单。 */
  hostMcpServers?: HostMcpServerSpec[];
  createTransport?: OmpTransportFactory;
  protocolProfile?: ResolvedProtocolProfile;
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
  if (opts.readOnly) {
    args.push(
      '--mode', 'rpc-ui',
      '--no-tools',
      `--tools=${OMP_READONLY_TOOLS.join(',')}`,
      '--approval-mode', 'always-ask',
      '--no-extensions',
    );
  } else {
    for (const f of opts.configFiles ?? []) args.push('--config', f);
    args.push('--mode', 'rpc-ui', ...approvalArgs(opts.permissionMode ?? 'default'), '--no-extensions');
  }
  if (opts.modelId) args.push('--model', opts.modelId);
  if (opts.sessionDir) args.push('--session-dir', opts.sessionDir);
  if (resumeSessionFileExists(opts.resumeSessionId)) args.push('--session', opts.resumeSessionId!);
  for (const dir of opts.extraDirs ?? []) args.push('--add-dir', dir);
  const systemPrompt = opts.readOnly
    ? [readOnlySystemInstruction(), opts.systemPrompt?.trim()].filter(Boolean).join('\n\n')
    : opts.systemPrompt;
  if (systemPrompt) args.push('--append-system-prompt', systemPrompt);
  return args;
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

/** 解析 omp `rpc-plan.ts` 计划审批 `title`（`Approve plan "<title>" and start implementation?\n\n<preview>`）。 */
export function extractPlanApprovalHeader(rawTitle: string | undefined): { planTitle?: string; preview?: string } {
  if (!rawTitle) return {};
  const match = /^Approve plan "(.+?)" and start implementation\?(?:\r?\n\r?\n([\s\S]*))?$/.exec(rawTitle);
  if (!match) {
    const trimmed = rawTitle.trim();
    return trimmed ? { preview: trimmed } : {};
  }
  const planTitle = match[1]?.trim() || undefined;
  const preview = match[2]?.trim() || undefined;
  return {
    ...(planTitle ? { planTitle } : {}),
    ...(preview ? { preview } : {}),
  };
}

/** 引擎审批选项 → 卡片选项：**逐项、原序、原文**映射。 */
export function approvalOptionViews(options: readonly string[], isPlanApproval = false): PermissionOptionView[] {
  return options.map((option) => {
    if (isPlanApproval) {
      if (option === RPC_PLAN_APPROVE_OPTION) {
        return { optionId: option, name: L('批准并执行', 'Approve and execute'), kind: 'allow_once' };
      }
      if (option === RPC_PLAN_REFINE_OPTION) {
        return { optionId: option, name: L('修改计划', 'Refine plan'), kind: 'reject_once' };
      }
    }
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

/** 单值帧应答形状（undefined = 无法映射）。
 *
 *  不变式：`select` 只接受 `question.options` 里的字面量；绝不把自由文本直接塞进
 *  `select.value`（上游 `labels.indexOf(value) === -1` 会视作取消并 `abort()` 整回合）。
 *  含 `OTHER_OPTION` 的自由文本由 `OmpControlPlane` 走两步接力（先回 Other 选项，再自动回填随后的 input/editor）。 */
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
  titleTier?: SubagentTitleTier;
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
