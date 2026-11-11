/**
 * OmpAdapter — drives one `omp --mode rpc-ui` child process (oh-my-pi over its
 * native JSONL RPC surface) and translates its frames into engine-agnostic
 * `EngineEvent`s. 这是 oh-my-pi 唯一的接入形态（旧 ACP 壳已退役）。
 *
 * 与已退役 ACP 壳的关键差异（历史对照 · 真机实测，实施必须遵守）：
 *   · **无空闲期黑洞**：RPC 不做「开放 promptTurn」门控 → 引擎自发回合
 *     （异步子代理结果注入 / goal 续跑 / todo 提醒）**正常发事件**，由
 *     `agent_start` / `agent_end` / `session_settled` 原生表达（ACP 那套
 *     `ensureBackgroundTurn` / `session_busy` 重投兜底**一律不移植**）。
 *   · **逐消息 usage 是「逐 API 调用增量」**（三条 assistant 之和 = 会话统计，
 *     逐位相等）→ **禁差分**（差分反而归零，与 claude 的进程累计口径**相反**）。
 *   · **`prompt_result` 是 prompt 专属终局收据**：自发回合没有它；被拒 prompt 会
 *     发**双 response（先 error 后 success）**，故回合收口只认 `prompt_result`
 *     （有）或 `session_settled`（无）。
 *   · **审批是 `extension_ui_request{method:"select"}`**（历史上 2 档 Approve/Deny；
 *     18.14 起可带 `Approve … for this session` 变体，无 `toolCallId`、无 always 记忆）
 *     —— 能力面如实表态「审批面净回退」，UI 按引擎选项**逐项映射** + `title` 解析
 *     + **帧 id 路由**（选项文本原样回传）。
 *   · **RPC 无 `locations` 字段** → start 不凭 args 自拼；终态 `result.details.path`
 *     可补为 `locations`，统一由 `buildToolCard` 的 `filterLocations` 拦截虚拟路径。
 *   · **上下文水位无事件通道**：`contextUsage` 只在 `get_state` / `get_session_stats`
 *     的响应里 → `usage.update` 由启动、每条 assistant `message_end` 与回合收尾后的**主动拉取**驱动（非事件驱动）。
 *
 * 共享件直用（红线 11，禁重写）：`toolCard` / `turnUsage` / `turnWatchdog` /
 * `compatAudit`（经 `ompAudit`）/ `virtualPath`（经 toolCard）/ `killTree`
 * （经 rpcTransport）。传输层见 `./rpcTransport`；CLI 解析与身份见 `./identity`。
 */

import { existsSync } from 'node:fs';

import type {
  GoalControlAction,
  GoalInfo,
  PermissionMode,
  PermissionOptionView,
  PlanEntry,
  SlashCommandInfo,
  SubagentTranscriptEntry,
  ToolCallContent,
  ToolCallStatus,
  UsageInfo,
  WorkflowAgentTranscript,
} from '@shared/types';
import { ASK_BACK_OPTION_ID } from '@shared/types';
import type { BackgroundTaskKind, BackgroundTaskStatus, BackgroundTaskView } from '@shared/backgroundTask';
import { captureTaskPrompt } from '@shared/subagentTranscript';
import { shellCommandTitle } from '@shared/shellCommand';
import { ompToolKind, ompToolTarget } from '@shared/ompTool';
import { endsWithToolCallEcho } from '@shared/mdFence';
import { classifyOmpCompactRejection } from '@shared/compaction';
import {
  detectOmpTextToolTranscriptStall,
  TEXT_SINCE_TOOL_CAP,
  TEXT_TOOL_TRANSCRIPT_RETRY_MAX_ATTEMPTS,
  TEXT_TOOL_TRANSCRIPT_RETRY_TEXT,
  type OmpTextToolTranscriptAnomaly,
} from '../ompShared/textToolTranscriptGuard';
import { OmpToolPlaceholderFilter } from '../ompShared/toolPlaceholder';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import type { EngineAdapter, EngineEventSink, InFlightUsageSnapshot } from '../EngineAdapter';
import { BackgroundLedger } from '../backgroundLedger';
import {
  ToolCardRegistry,
  isTerminal,
  type ToolCardPatch,
  type ToolCardState,
} from '../lifecycle/toolCardRegistry';
import {
  QuestionRegistry,
  type QuestionAnswerInput,
  type QuestionSettleReason,
  type QuestionState,
} from '../lifecycle/questionRegistry';
import { SubagentStream, SUBAGENT_LINE_MAX, type SubagentProgressFrame } from '../subagentStream';
import { DEFAULT_TURN_WATCHDOG_MIN, TurnWatchdog } from '../turnWatchdog';
import { TurnUsageAccumulator } from '../turnUsage';
import {
  SettledTools,
  buildToolCard,
  buildToolContent,
  type ToolCardContentInput,
  type ToolCardFrame,
} from '../toolCard';
import { prepareOmpPromptFrame, prepareOmpSteerFrame } from './outboundPayload';
import { resultText, toolResultLocationsFor } from './toolResult';
import {
  TOOL_APPROVAL_APPROVE,
  TOOL_APPROVAL_DENY,
  isToolApprovalOptions,
  parseToolApprovalTitle,
  type ToolApprovalDescriptor,
} from './approvalTitle';
import {
  SKIP_OPTION_ID,
  askAnswerFor,
  autoAnswerFor,
  parseAskQuestions,
  parseGenericQuestion,
  recommendedLabel,
  type AskQuestion,
  type GenericQuestion,
} from './askForm';
import { OmpApprovalMode, approvalBucket } from './approvalMode';
import { OmpCompactCards } from './compactCard';
import { OmpHostToolsBridge, type HostMcpServerSpec, type HostToolCallOutcome } from './hostToolsBridge';
import { OMP_ENGINE_ID, fetchOmpCatalogCached, ompAudit, ompSpawnEnv, resolveOmpCli } from './identity';
import { OmpSubagentUsage } from './subagentUsage';
import { parseOmpSubagentEntries } from './subagentTranscript';
import { OMP_NO_TIMEOUT, OmpTransport, createOmpTransport, type OmpExit, type OmpFrame, type OmpTransportFactory } from './rpcTransport';

/** 权限轴档位全集（与旧 omp 同构）：plan 已拆为独立开关、不进此列。 */
const AVAILABLE_MODES: PermissionMode[] = ['default', 'auto', 'yolo'];

/** 控制面命令的默认超时（ack / get_state / set_model / abort 等短命令）。 */
const CONTROL_REQUEST_TIMEOUT_MS = 60_000;

/** 模型目录拉取超时（`get_available_models` 实测 1.65MB / 7 片，比特大但仍是控制面调用）。 */
const CATALOG_REQUEST_TIMEOUT_MS = 45_000;

/**
 * 后台账「异步工作」合成 key（`rpc:async:<gen>`）的**绝对生命周期上界**（红线 2：任何
 * in-flight 账本都必须有终态减记路径**与超时上界**，严禁「只能靠重启清账」）。
 *
 * 该 key 的正常减记源是 `agent_end{isTerminal}` / `session_settled` 两个结构化终态信号；
 * 但引擎静默 / 半死时终态信号可能**永不到达**，而登记它的回合一旦收尾，`turnWatchdog`
 * 也随之 disarm —— 没有独立上界的话 `hasPending()` 会**恒为 true**，之后每个
 * `turn.ended` 都背 `backgroundPending`（旧 omp「台账挂一整夜」的同形态，见
 * 14 号 §一.2）。这里取与看门狗默认同源的时长作上界：到点兜底收账，**只向「少计」方向
 * 容错**（宁可提前消停，绝不永久挂起）。
 */
export const ASYNC_WORK_CEILING_MS = DEFAULT_TURN_WATCHDOG_MIN * 60_000;

export { approvalBucket, type ApprovalBucket } from './approvalMode';

/** permissionMode → spawn flag（approval 不在 RPC 运行时面，只能换参数重启进程）。 */
function approvalArgs(mode: PermissionMode): string[] {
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
function frameBytes(frame: OmpFrame): number {
  return Buffer.byteLength(`${JSON.stringify(frame)}\n`, 'utf8');
}

/** 上游「生成失败当正文」假正常签名（与旧 omp 同款协议知识；RPC 面结构化信号优先，
 *  文本正则只作兜底 —— 见 14 号 §一.9）。**必须锚到行尾**（`$`）：omp 的 agent loop
 *  在该次生成失败后直接放弃本回合，故失败原话必独占收尾。 */
const GENERATION_FAILED_RE = /Generation failed with finish reason:\s*(MALFORMED_FUNCTION_CALL|UNEXPECTED_TOOL_CALL)\s*$/i;

/**
 * **按设计不投**（P3 事件与兜底层已完成，非「待接线」）的已知帧 —— 显式列出，未列出的
 * 才进审计。列在这里 = 明确表态「本端无对应 `EngineEvent` 面」，**不是静默丢弃**：
 * 空白名单会让这些每回合都出现的帧刷爆 `unknown-event` 审计，把真正的「漏接线」淹在噪声里。
 *
 * 分三类（逐类给机制理由）：
 *   · **引擎降级**（`retry_fallback_*`）：模型状态由 `config_update` → `models.update` 覆盖，
 *     无独立事件面。
 *   · **旁路信道 / 后台旁观**（`btw_*` / `live_*`）：非对话主链，CS 无渲染面。
 *   · **无消费方的杂项信号**：`model_changed`（当前模型已由 `config_update` → `models.update`
 *     覆盖）、`tool_stream_update`（`tool_execution_update` 才是工具卡的权威增量通道）、
 *     `advisor_*` / `ttsr_triggered` / `irc_message` / `cache_warming_*` /
 *     `config_warnings_changed`（均无对应 UI 面）。
 *   · **手动压缩的事件对面**（`manual_compaction_start` / `manual_compaction_end`）：卡片
 *     终态以串行 RPC 响应为单一真源（见 `compact()`），接线事件会双源驱动同一张卡。
 *
 * `todo_auto_clear` 在 18.8.7 **没有 emitter**（只有类型与消费方，全 raw 0 帧，32 报告 §26
 * 修正 M4）→ 结构上不可达；`todo_reminder`（活的 todo 轴）已在 `handleFrame` 里真接线
 * （`onTodoReminder` → `plan.update`），故**不在此列**。
 */
const DEFERRED_FRAMES = new Set<string>([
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
const IGNORED_UI_METHODS = new Set<string>(['setWidget', 'setStatus', 'setTitle', 'set_editor_text', 'open_url']);

/** 本回合从实时帧捕获的致命失败（红线 9：引擎可能把致命错当正文吐回并正常收尾）。 */
interface TurnFailure {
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

interface ActiveTurn {
  id: number;
  /** 宿主 prompt 发起的回合（有 `prompt_result` 收据）vs 引擎自发回合。 */
  host: boolean;
  startedAt: number;
  /** 收尾时是否仍有引擎侧后台工作未完结（`agent_end.awaitingAsyncWork` 等）。 */
  backgroundPending: boolean;
}

/** 挂起审批（`extension_ui_request{method:"select",options:<审批选项族>}`）。 */
interface PendingApproval {
  kind: 'approval';
  /** 引擎给出的**全部** option 文本（应答即选中项原样回传）。 */
  options: string[];
  /** title 解析出的工具信息（未知工具也有 —— 正文原样透传）。 */
  descriptor: ToolApprovalDescriptor;
}

/**
 * 富 `ask` 帧的整单流程（逐问出卡，收齐后一次性 `answers[]`）。
 *
 * **只是协议聚合**：待答 / 作答 / 跳过 / 结清状态的单一真源在 `QuestionRegistry`；
 * 这里保留整单的协议原文（收齐后要按顺序一次性回包）与已出到第几问。作答也不再
 * 在这里存第二份 —— 整单回包的每问答案一律从 registry 的账推导。
 */
interface AskFlow {
  /** 引擎侧整单 request id（应答用它，不是逐问卡的 requestId）。 */
  uiId: string;
  questions: AskQuestion[];
  /** 已出到第几问。 */
  step: number;
}

/** 挂起提问（富 ask 的某一问 / 单值帧），按**逐问卡 requestId** 路由。 */
interface PendingQuestion {
  kind: 'ask-step' | 'single';
  uiId: string;
  idx: number;
}

/** 单值帧（select/confirm/input/editor）的挂起项。 */
interface PendingSingle {
  question: GenericQuestion;
  uiId: string;
}

/** 在途宿主工具调用（`host_tool_call` → MCP 执行 → `host_tool_result`）。 */
interface PendingHostCall {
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
  /** 无人值守（赛马角色会话）：审批与提问**自动应答**，防无人应答把整回合 abort
   *  （对齐 claude / 旧 omp 的 `unattended`）。 */
  unattended?: boolean;
  /** 宿主工具（MCP server）清单 —— 与旧 omp ACP 的 `mcpServers` 注入**同源**
   *  （`acpMcpServers()` + `registryAcpServers()` 的并列 concat），但注册走
   *  `hostToolsBridge`（`set_host_tools`），不经 CLI 的 mcpServers 字段（RPC 面没有它）。 */
  hostMcpServers?: HostMcpServerSpec[];
  createTransport?: OmpTransportFactory;
}

/** `provider/modelId` → `{provider, modelId}`（首个 `/` 切分）。 */
export function splitModelRef(ref: string): { provider: string; modelId: string } {
  const slash = ref.indexOf('/');
  if (slash <= 0 || slash >= ref.length - 1) return { provider: '', modelId: ref };
  return { provider: ref.slice(0, slash), modelId: ref.slice(slash + 1) };
}

/** 会话文件仍在？`--session <path>` 对缺失路径 fail-closed（main.ts 的 `throwIfMissing`），
 *  故恢复前先探存在性；不存在 = 无会话可恢复，当作新建（诚实降级，非静默改写引擎状态）。 */
export function resumeSessionFileExists(path: string | undefined): boolean {
  if (!path) return false;
  try {
    return existsSync(path);
  } catch {
    return false;
  }
}

/**
 * goal 续跑 overlay 的**内容**（`--config` 指向的 YAML）——单一真源。
 *
 * 32 报告 §26.2 真机实测：默认 `goal.continuationModes=["interactive"]` 下
 * `goal op=create/resume` **都不起回合**（0 次 `agent_start`）；只有 spawn 期下发
 * `continuationModes:["rpc"]` 才会自动续跑（create 后 41–70ms 起回合）。故「建完就干活」
 * 不是白来的 —— 启动侧**必须**把本内容写成临时文件并经 `configFiles`（= `--config`）下发。
 * 内容留在这里而不是启动侧，是为了让「忘了下发 = goal 不动」这条协议事实有一个可断言的锚。
 */
export const OMP_GOAL_OVERLAY_YAML = 'goal:\n  continuationModes:\n    - rpc\n';

/** 构造 `omp --mode rpc-ui` 的 spawn 参数（独立函数便于测试断言）。 */
export function buildOmpArgs(opts: OmpAdapterOptions): string[] {
  const args: string[] = [];
  for (const f of opts.configFiles ?? []) args.push('--config', f);
  args.push('--mode', 'rpc-ui', ...approvalArgs(opts.permissionMode ?? 'default'), '--no-extensions');
  if (opts.modelId) args.push('--model', opts.modelId);
  if (opts.sessionDir) args.push('--session-dir', opts.sessionDir);
  // `--session`/`--resume` 取值含路径分隔符或 `.jsonl` 时按**精确路径**恢复
  // （oh-my-pi main.ts 的 resume 分支：`SessionManager.open(value, …, {throwIfMissing:true})`）。
  if (resumeSessionFileExists(opts.resumeSessionId)) args.push('--session', opts.resumeSessionId!);
  for (const dir of opts.extraDirs ?? []) args.push('--add-dir', dir);
  if (opts.systemPrompt) args.push('--append-system-prompt', opts.systemPrompt);
  return args;
}


/**
 * 启动前校验模型存在性（2026-11-05 修复）。
 *
 * 用户改过 `models.yml`后，会话落盘的`modelId`可能变成不存在的 slug→omp 启动必 exit 1。
 * 此处用当前目录缓存校验，失效则自动替换成可用模型并广播事件，避免会话永久不可用。
 *
 * 契约：
 *  - 目录拉取成功但模型不存在 → 返回替代模型或 undefined（无可用时）
 *  - 目录拉取失败或超时 → 返回原 modelId（断网不误判，让 omp 自报错）
 *
 * @returns 返回应使用的模型值（与入参相同时说明未变化；不同说明已自愈替换）
 */
export async function validateModelBeforeSpawn(
  modelId: string | undefined,
  sessionId: string,
): Promise<string | undefined> {
  if (!modelId) return undefined; // 无显式模型要求，让引擎用默认
  try {
    // **强制重拉**：进程级缓存可能 stale（如 provider 改名场景），必须用最新目录判据。
    const catalog = await fetchOmpCatalogCached(true);
    // 契约 A：catalog.error 存在表示拉取失败/超时，按原样透传（断网不误判）
    if ('error' in catalog || !catalog) {
      log.warn('engine.omp', 'model validation skipped due to catalog error', {
        sessionId,
        requested: modelId,
        error: catalog?.error || 'catalog not returned',
      });
      return modelId;
    }
    const slugs = catalog.models.map((m) => m.slug);
    if (slugs.includes(modelId)) return modelId; // 存在，通过
    // 不存在 → 找替代模型（优先引擎默认，其次目录首项）。排除当前值（避免选回同名）。
    const preferred = catalog.models[0]?.slug; // 引擎默认通常是目录首项
    for (const slug of [preferred, ...slugs]) {
      if (slug && slug !== modelId) return slug;
    }
    // 实在没有可用的就返回 undefined，让调用方决定是静默失败还是报错。
    log.warn('engine.omp', 'model not found before spawn, no replacement available', {
      sessionId,
      requested: modelId,
    });
    return undefined;
  } catch (err) {
    // 目录拉取异常（非 Promise.resolve({ error }) 路径）也不阻断启动：让 omp 自己报错了。
    log.warn('engine.omp', 'model validation skipped due to catalog exception', {
      sessionId,
      requested: modelId,
      error: err instanceof Error ? err.message : String(err),
    });
    return modelId; // 无法校验，按原样传递
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** 批量 task（`args.tasks[]`）首个槽位的任务书（RPC 实测派发恒走批量形态）。 */
function batchTaskOf(args: Record<string, unknown>): unknown {
  const tasks = args.tasks;
  if (!Array.isArray(tasks) || tasks.length === 0) return undefined;
  const first = tasks[0];
  return isRecord(first) ? first.task : undefined;
}

/** 工具结果/进度信封里的后台任务结构（`details.async`）。 */
function asyncJobOf(envelope: unknown): Record<string, unknown> | undefined {
  if (!isRecord(envelope)) return undefined;
  const details = isRecord(envelope.details) ? envelope.details : undefined;
  return details && isRecord(details.async) ? details.async : undefined;
}

/** 文件工具终态的 `details.resolvedPath`（oh-my-pi 实测字段）→ locations。
 *  `toolResultLocationsFor` 只认 path/file_path；resolvedPath 是同一事实的
 *  不同字段名，漏读会让真实写盘的卡没有 locations、ChangeTracker 失明。 */
function resolvedToolLocationsFor(toolName: string, value: unknown): string[] | undefined {
  if (toolName !== 'edit' && toolName !== 'write') return undefined;
  if (!isRecord(value) || !isRecord(value.details)) return undefined;
  const path = str(value.details.resolvedPath);
  return path ? [path] : undefined;
}

/** 后台任务 rail 的 taskId 命名空间（与工具卡 id 隔离；注册表按 id 合并）。
 *  **带派发身份**：引擎侧子代理 id 是模型自选 name（可重复），只用 id 会让第二次
 *  同名派发撞上注册表的终态粘滞（整帧忽略 → 新子代理永远不上 rail）。父 task
 *  调用 id 在同一会话内唯一，天然区分派发；缺省时退回裸 id（无父调用的帧极少）。 */
function subagentBackgroundTaskId(view: { id: string; parentToolCallId?: string }): string {
  return view.parentToolCallId !== undefined
    ? `subagent:${view.parentToolCallId}:${view.id}`
    : `subagent:${view.id}`;
}

/** 异步作业 taskId：带**进程代际**（引擎重启后作业 id 从 1 重来，裸 id 会撞上
 *  上一代的终态粘滞 / 账本 tombstone）。 */
function asyncBackgroundTaskId(spawnGen: number, jobId: string): string {
  return `async:${spawnGen}:${jobId}`;
}

/** 取文本首个非空行（子代理标题/进度摘要只显示一行）。 */
function firstNonEmptyLine(text: string | undefined): string | undefined {
  if (!text) return undefined;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

/** 子代理 rail 标题：模型自选 name（= 帧 `id`）→ 任务书首行。
 *  **不得用 `agent`**：它是子代理类型（真机实测恒为 `'task'`），当标题会让批量
 *  派发的 N 个子代理在 rail 上全部显示「task」。`description` 真机帧里不存在，
 *  只作未来兼容的末位候选。 */
function subagentBackgroundTitle(payload: Record<string, unknown>): string | undefined {
  return (
    firstNonEmptyLine(str(payload.name)) ??
    firstNonEmptyLine(str(payload.id)) ??
    firstNonEmptyLine(str(payload.description)) ??
    firstNonEmptyLine(str(payload.assignment) ?? str(payload.task))
  );
}

/** `recentOutput` 是字符串数组（实测 `["STEER_OK"]`）；对象形态按 text/line 兜底。 */
function outputTailLines(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const lines: string[] = [];
  for (const item of raw) {
    const line = str(item) ?? (isRecord(item) ? (str(item.text) ?? str(item.line)) : undefined);
    if (line !== undefined) lines.push(line);
  }
  return lines.length > 0 ? lines.slice(-20) : undefined;
}

/** 进度帧的引擎原生当前行：`lastIntent` → 最近工具的 intent/tool。
 *  card 与 rail 共用这一个取值口径，避免两处各自 fallback 漂移（契约 354）。 */
function engineProgressLine(progress: Record<string, unknown>): string | undefined {
  const intent = str(progress.lastIntent);
  if (intent !== undefined) return intent;
  const recentTools = Array.isArray(progress.recentTools) ? progress.recentTools : undefined;
  const lastTool = recentTools && recentTools.length > 0 ? recentTools[recentTools.length - 1] : undefined;
  return isRecord(lastTool) ? (str(lastTool.intent) ?? str(lastTool.tool)) : undefined;
}

/** 子代理终态（lifecycle / progress / async-result）→ 后台任务终态。 */
function backgroundStatusFromTerminal(raw: string | undefined): BackgroundTaskStatus {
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

/** 异步作业 `details.async.state` → 后台任务终态（未知终态如实标失联，不伪造完成）。 */
function backgroundStatusFromAsyncState(raw: string | undefined): BackgroundTaskStatus {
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
function errorTextOf(detail: Record<string, unknown> | undefined): string | undefined {
  if (!detail) return undefined;
  const error = detail.error;
  if (typeof error === 'string' && error.length > 0) return error;
  if (isRecord(error)) {
    const message = str(error.message);
    if (message) return message;
  }
  return str(detail.errorMessage);
}

/**
 * omp 待办 → CyberSlots 计划条目（`PlanEntry` 的值域只有 `pending|in_progress|completed`）。
 *
 * omp 的 `TodoStatus` 是 5 值（`pending|in_progress|completed|abandoned|blocked`，
 * `wire/rpc-wire.generated.ts:382`）—— 逐字同名者直传，另两值按**不改语义**的原则处置：
 *   · `blocked` → `pending`：它本就未开始（`blocker` 文案在 `PlanEntry` 无位可放）；
 *   · `abandoned` → **整条丢弃**：`PlanEntry` 无「已放弃」态，映射成 `pending` 会把
 *     「已放弃」伪装成「待办」，映射成 `completed` 是谎报完成 —— 宁可如实不展示。
 * 空清单返回 `undefined`（调用方据此决定是「清空」还是「无数据」，不在这里替它选）。
 */
function mapOmpTodos(raw: unknown): PlanEntry[] | undefined {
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

/** `TodoPhase[]`（`get_state.todoPhases` / `set_todos` 回执，`wire/state.ts:131`）拍平为计划条目。 */
function mapOmpTodoPhases(raw: unknown): PlanEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const flat: unknown[] = [];
  for (const phase of raw) {
    if (!isRecord(phase) || !Array.isArray(phase.tasks)) continue;
    flat.push(...phase.tasks);
  }
  return mapOmpTodos(flat);
}

/** 异步投递信封里的 `<task-result>` 块（匹配键 = `id`；见 `onCustomMessage`）。 */
interface TaskResultEnvelope {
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

/** 信封/作业状态 → 卡面 ToolCallStatus（未知/缺省按 completed；与 async-result 既有口径一致）。 */
function toolStatusFromEnvelope(raw: string | undefined): ToolCallStatus | undefined {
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

/** 引擎人类可读时长 → ms。真实样本：`5m22s` / `5m8s` / `15.6s`；兼容 `1h2m3s` / `322ms`。
 *  纯数字按 ms（协议漂移兜底）。解析失败返回 undefined（调用方走无 duration 分支）。 */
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

/** `<task-result>` 内文 → 正文与来源。`<output>` 全文优先，其次 `<preview>` 预览，
 *  再次 `<merge-summary>`；aborted 信封只有 meta/abort-reason 时**只剥已知标签**留文本
 *  （绝不按 `<[^>]*>` 全剥 —— 会把正文里的比较运算符吃掉）。 */
function envelopeBody(inner: string): { body: string; source: 'output' | 'preview' | 'merge' } | undefined {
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

/** 解析投递信封里全部 `<task-result>` 块（缺 id 的块丢弃 —— 无法归属）。 */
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

/** 从 `tool_execution_start.args` 取命令原文 / 写文件内容（各工具入参形态不同）。 */
function toolCardContentFor(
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

/** 逐问卡的 requestId（与旧 omp ACP 的 `uiId#idx` 同构；归属表 `askSteps` 按它路由）。 */
function askStepRequestId(uiId: string, idx: number): string {
  return `${uiId}#${idx}`;
}

/** registry 状态 → 完整结构帧（终态专用：开卡结构由 registry 保证不会缺）。
 *  `turnId` 用**本帧回合**：后台卡可在开卡回合之后收尾，registry 内部归属开卡回合。 */
function toolCardFrameFromState(state: ToolCardState, turnId: number): ToolCardFrame {
  return {
    turnId,
    toolCallId: state.toolCallId,
    ...(state.toolName === undefined ? {} : { toolName: state.toolName }),
    ...(state.toolKind === undefined ? {} : { toolKind: state.toolKind }),
    ...(state.title === undefined ? {} : { title: state.title }),
    status: state.status,
    ...(state.content === undefined ? {} : { content: state.content }),
    ...(state.locations === undefined ? {} : { locations: state.locations }),
  };
}

/** 未解析出工具信息时的兜底描述符（`rawTitle` 原样作正文，保证信息不丢）。 */
function unknownApproval(rawTitle: string | undefined): ToolApprovalDescriptor {
  return {
    toolName: 'unknown',
    known: false,
    args: {},
    ...(rawTitle ? { body: rawTitle } : {}),
    truncated: false,
  };
}

/**
 * 审批卡标题：已知三类工具出中文/英文动作名（命令执行 / 文件编辑 / 文件写入），
 * 未知工具（含 `mcp__…` 宿主工具）如实显示引擎侧工具名 —— 不猜、不吞。
 */
function approvalTitle(descriptor: ToolApprovalDescriptor | undefined): string {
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

/**
 * 审批卡正文：结构化正文（命令 / 路径 / 内容）+ 截断声明。
 * **截断必须如实透出**（引擎 `truncateForPrompt` 的 2000 字符上限）——否则用户以为
 * 自己看到的是完整命令，会对一条看不见尾巴的命令点「批准」。
 */
function approvalBody(descriptor: ToolApprovalDescriptor | undefined): string | undefined {
  const parts: string[] = [];
  if (descriptor?.body) parts.push(descriptor.body);
  if (descriptor?.truncated) {
    parts.push(
      L('⚠ 正文被引擎截断（超长命令/内容未完整展示）', '⚠ Body truncated by the engine (long command/content not fully shown)'),
    );
  }
  return parts.length > 0 ? parts.join('\n\n') : undefined;
}

/**
 * 引擎审批选项 → 卡片选项：**逐项、原序、原文**映射（不丢选项、不伪造）。
 *   · `Approve` → allow_once；`Deny` → reject_once；
 *   · `Approve …` session 变体 → allow_session，name 用引擎原文（真实语义不翻译、不合并）。
 */
function approvalOptionViews(options: readonly string[]): PermissionOptionView[] {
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
function defaultSingleTitle(method: GenericQuestion['method']): string {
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

/** 单值帧应答形状（undefined = 无法映射 → 调用方回 cancelled 并记账）。 */
function singleValueResponse(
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
      // input / editor：正文即 `value`（自由文本），无文本 = 取消。
      if (note) return { value: note };
      return undefined;
    }
  }
}

/** 无人值守下的单值帧自动应答（防无人应答挂死回合）。 */
function autoResponseFor(question: GenericQuestion): { value?: string; confirmed?: boolean; cancelled?: boolean } {
  switch (question.method) {
    case 'select':
      return question.options[0] !== undefined ? { value: question.options[0] } : { cancelled: true };
    case 'confirm':
      return { confirmed: true };
    default:
      // input / editor 需要文本 —— **绝不替用户编造**，如实取消。
      return { cancelled: true };
  }
}

/** GUI 语境下不适用/危险的斜杠命令（与旧 `omp/OmpAdapter` 的 `COMMAND_BLACKLIST` 逐字同源：
 *  同一二进制的同一份命令目录，属**协议知识**，各留各的副本 —— 与 SKILL「差异三分类」的
 *  「协议知识参数化留在适配器」一致；两份 10 项 `Set` 不构成共享件提取面）。 */
const COMMAND_BLACKLIST = new Set<string>([
  'share', // 发加密链接上公网
  'export', // 导 HTML 文件
  'stats', // 起本地 dashboard
  'computer', // 桌面控制
  'browser', // 浏览器模式切换
  'join', // 加入 collab
  'collab',
  'say', // TTS 播放
  'quit',
  'exit',
]);

/** RPC 命令目录项 → CS 斜杠菜单项（`input.hint` → `hint`；skill 走 `name:'skill:<x>'`）。 */
function commandInfoFrom(item: Record<string, unknown>): SlashCommandInfo | undefined {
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

/** RPC `goal_updated.goal.status` → CS `GoalInfo.status`（值域不同名：`budget-limited` → `budgetLimited`）。
 *  `dropped` 是**瞬时态**（32 报告 §26：清空判据接受「dropped 即清」）→ 返回 null（goal 已无）。 */
function goalStatusFor(raw: string | undefined): GoalInfo['status'] | null {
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
      return null; // dropped 之后没有任何 null 形态帧 —— 收到即清（GoalBar 收敛为无目标）
    default:
      return null;
  }
}

/** RPC `goal_updated.goal` → CS `GoalInfo`；status 不可识别 / dropped → null（清空）。 */
function goalInfoFrom(goal: Record<string, unknown> | undefined): GoalInfo | null {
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
interface SubagentView {
  /** 引擎侧子代理 id（取消通道的寻址键；与卡 id 不同 —— 批量派发时多 id 共用一张卡）。
   *  拆卡路径下可能先由 args 的 name 预建，再由 ack/lifecycle 的真实 id 覆盖（setViewId）。 */
  id: string;
  /** emitSubagentCard 签名缓存（去重）：对 line/stats/模型/身份真变化才发。 */
  _emitSig?: string;
  /** 进度行源已锁定为引擎 intent：正文/思考 delta 不再自动顶行（per-view 粘滞）。 */
  lineLockedToEngine?: boolean;
  /** 视图唯一键（`this.subagents` 的 map 键）：普通路径 `${cardId}::${id}`（同卡多成员
   *  各自一条，保留旧聚合语义），拆卡路径 = `cardId`（parent+slot 天然唯一）。
   *  `SubagentStream` 回调捕获它（不捕获可变 id）。 */
  viewKey: string;
  /** 卡 id：普通路径 = 父 task 工具调用 id（一张卡聚合多个成员）；拆卡路径 =
   *  `subagent-card:<parent>:<slot>`（一个成员一张卡）。 */
  cardId: string;
  /** 拆卡：N>1 批量派发时每槽位一张卡；普通路径 undefined。 */
  splitCard?: boolean;
  /** 拆卡槽位下标（args.tasks 下标 / ack `details.progress[].index`）。 */
  slotIndex?: number;
  /** 发起该子代理的 task 工具调用 id（帧上原样给出）。引擎侧 `id` 是模型自选 name、
   *  可重复 —— rail 任务 id 用它做派发身份，避免同名子代理撞上注册表的终态粘滞。 */
  parentToolCallId?: string;
  turnId: number;
  agentType?: string;
  model?: string;
  modelSource?: 'engine' | 'inherited' | 'configured';
  taskPrompt?: string;
  taskPromptTruncated?: boolean;
  sessionFile?: string;
  /** 引擎自报的后台派发标志（`payload.detached`）：**只有 true 才进后台任务 rail**；
   *  false/缺省 = 前台阻塞式子代理（卡照常开，但不打 background、不上报任务）。 */
  detached?: boolean;
  /** 视图创建/重试 run 起点（≈ 派发时刻）；后台任务 rail 的 `startedAt`，拆卡迟到帧守卫。 */
  startedAt?: number;
  /** rail 标题（模型自选 name / 任务书首行；`agent` 是类型，不作标题）。 */
  title?: string;
  stream: SubagentStream;
  /** 最近一次进度行（空串不覆盖 —— 渲染层浅合并会把已有的行冲空）。 */
  line: string;
  /** 已收到真实引擎证据（ack/lifecycle/progress/event/result）：receipt 卡据此补
   *  ids/transcriptIds/sessionFile；未确认前 ⤢/停止不拿占位 id 去寻址。 */
  confirmed: boolean;
  /** 拆卡重试代次：messageFold 据此 reset 旧 run 的 transcript/text/进度/用量。
   *  普通路径不写（同卡多成员共享 transcript）。 */
  runEpoch?: number;
  /** 已回填的结果正文（最长者胜）。 */
  resultText?: string;
  /** 已回填正文长度（去重键；只许变长，短预览不覆盖更全正文）。 */
  resultLen: number;
  resultSource?: 'output' | 'preview' | 'merge';
  /** 结果已落定（信封/作业）：settleLost 不用 canceled 覆盖已回填产物。 */
  resultSettled?: boolean;
  stats?: { totalTokens?: number; totalDurationMs?: number; totalToolUseCount?: number };
  terminated: boolean;
}

export class OmpAdapter implements EngineAdapter {
  private transport: OmpTransport | undefined;
  private engineSessionId = '';
  private disposed = false;
  /** `session_settled` 后、下一次用户 prompt 前的迟到子代理帧：无 parent/index 时丢弃
   *  （避免 settle 后 idIndex 已清理时新建 `subagent:<id>` 幻影卡）。 */
  private sessionSettled = false;
  /** 宿主 prompt 已收到 `prompt_result`（即使后台异步工作未完）：此后没有在途回合时，
   *  上一回合的迟到消息/工具帧一律丢弃，不得新开「幽灵回合」。 */
  private promptSettled = false;
  /** 主动结束进程（换审批档重启 / 看门狗强杀）期间：旧进程的 exit 回调不得 emit 红错
   *  （this.transport 已指向新实例或已明示结束）。 */
  private suppressExitEmit = false;
  /** 重启后强制按本实例已确立的会话路径恢复（覆盖构造期 opts.resumeSessionId）。 */
  private overrideResumePath: string | undefined;
  /** 恢复路径的模型兜底（覆盖构造期 opts.modelId；见 `ensureResumeModel`）。 */
  private overrideModelId: string | undefined;

  private readonly approvalMode: OmpApprovalMode;
  private currentModelId: string | undefined;
  private modelValues: string[] = [];
  private modelEfforts: string[] | undefined;
  private currentThinkingLevel: string = ''; // 用于 setModel 后补发 thinking.update
  private engineContextWindow = 0;
  private fallbackContextWindow = 0;
  private lastUsage: { used: number; size: number } | undefined;
  private contextUsageReadSeq = 0;
  private contextUsageAppliedSeq = 0;
  private directoryRefreshInFlight = false;

  private turnId = 0;
  private activeTurn: ActiveTurn | undefined;
  private pendingPrompt:
    | { id: string; turnId: number; resolve: () => void; reject: (error: Error) => void }
    | undefined;

  private readonly turnWatchdog: TurnWatchdog;
  private readonly turnUsage = new TurnUsageAccumulator();
  private readonly settledTools = new SettledTools();
  /** 工具卡状态机（内核件 `lifecycle/toolCardRegistry`）：开卡 upsert、终态只能 settle
   *  合并。omp 的终态帧本来就是**整卡重建**（toolName/toolKind/status/content/locations
   *  全带），迁移前靠 `PendingToolCards` 台账把开卡 diff/command/taskPrompt 补回来；
   *  现在开卡结构落在 registry，终态帧发 registry 合并后的结构化整卡（kimi 范式），
   *  结构上不可能再把开卡结构冲掉。 */
  private readonly toolCards = new ToolCardRegistry();

  /** 子代理视图（viewKey → 卡状态 + 过程流）。键语义见 `SubagentView.viewKey`：
   *  普通路径 `${cardId}::${id}`（同卡多成员各自一条），拆卡路径 = `cardId`。 */
  private readonly subagents = new Map<string, SubagentView>();
  /** engineId → viewKey（按 id 回填/事件路由用）。同一 id 并发多视图时进 ambiguousIds。 */
  private readonly idIndex = new Map<string, string>();
  /** 同一 engineId 同时映射到多个存活视图（协议歧义）：id-only 回填拒绝 + 审计。 */
  private readonly ambiguousIds = new Set<string>();
  /** N>1 批量派发的父 task 调用 id（父卡抑制；保留到会话结束防迟到 update 幻影卡）。 */
  private readonly batchTaskParents = new Set<string>();
  /** 父 task 调用 id → 拆卡槽位 cardId（按 slot 路由 ack/lifecycle）。 */
  private readonly batchTaskMembers = new Map<string, string[]>();
  /** 同名子代理的近期 run 台账（拆卡结果年龄守卫；每 id 最多 4 条）。 */
  private readonly recentRuns = new Map<string, Array<{ startedAt: number; completedAt?: number }>>();
  /** 已扫描 `<task-result>` 的工具文本长度（toolCallId+kind → 上次长度，防 O(n²)）。 */
  private readonly resultScanLens = new Map<string, number>();
  /** 批量派发的一张卡内，成员 seq 段分配器（**只增不回收**）。
   *  同 id 终态后被新派发复用时，若按「当前成员数」重算会与存活兄弟撞 seq；这里
   *  按卡单调递增，删除视图不影响后续分配。拆卡路径每个 cardId 只有一个成员，
   *  但仍按 cardId 分配（rebuild 时取下一个 ordinal，保证新 stream 不与旧段撞号）。 */
  private readonly cardMemberSeq = new Map<string, number>();
  /** 已上报后台任务 rail 的**子代理**任务（taskId → 进度字段签名）。
   *  签名用于「只在字段变化时 emit」；终态结算时移除（幂等 + 迟到帧不复活）。 */
  private readonly bgTaskSigs = new Map<string, string>();
  /** 已上报后台任务 rail 的**异步作业** taskId（bash/eval 等非 task 型）。
   *  结算/会话失联按这份归属出账（未上报过的 job 不凭空结算）。 */
  private readonly bgAsyncTaskIds = new Set<string>();
  /** 子代理用量采集（唯一真源 = 子代理自己的转写文件；见 `./subagentUsage`）。 */
  private readonly subagentUsage = new OmpSubagentUsage();
  /** 后台任务账本（共享件）。RPC 有引擎自报的 `awaitingAsyncWork` / `hasPendingAsyncWork`
   *  与 `session_settled`，故按「引擎信号驱动」接（不用 ACP 那套回执文本嗅探）。 */
  private readonly bgLedger: BackgroundLedger;
  /** 本适配器登记过的后台账 key（`session_settled` 时逐 key 出账 —— 账本无「按前缀清」，
   *  这份 key 台账只做归属，计数仍归共享件）。 */
  private readonly bgKeys = new Set<string>();
  /** 引擎进程代际（每次 `spawnEngine` 自增）。作业 id（`bg_N`）进程内从 1 重来，
   *  代际进入 rail taskId / 账本 key —— 复用 id 不会撞上一代的终态粘滞与 tombstone。 */
  private spawnGen = 0;
  /** `agent_end.awaitingAsyncWork` 合成 key 的代级（见 `onAgentEnd`）。共享账本对已结算
   *  key 记 tombstone（`register` 拒绝重申）—— 固定 key 会让**第二轮**起永远登记不上
   *  （`turn.ended.backgroundPending` 恒 false，契约 284 的反面）。每次整批出清自增一代，
   *  代内重复帧仍按同 key 幂等（不虚增），代间互不阻塞。 */
  private asyncGen = 0;
  /** `rpc:async:<gen>` 合成 key 的绝对生命周期上界定时器（见 `ASYNC_WORK_CEILING_MS`）：
   *  登记时武装、整批出清（`settleBackgroundJobs`）或 `dispose` 时撤销。终端状态信号丢失
   *  时到点兜底收账，绝不永久挂起（红线 2）。 */
  private asyncWorkCeilingTimer: ReturnType<typeof setTimeout> | undefined;
  /** 上一次发出去的 goal 快照键（status|tokensUsed|timeUsedSeconds）—— pause/drop 会推
   *  「前置 flush」帧（status 未变、只有时间账变），靠它把 flush 挡在世界之外。 */
  private goalKey = '';
  /** 首次命令目录 settle（`available_commands_update` 或 pull 响应），一次性。 */
  private commandsSettled = false;
  private resolveCommandsReady: (() => void) | undefined;
  /** `commandsReady`：首次目录落地即 resolve（永不 reject，见 EngineAdapter 契约）。 */
  readonly commandsReady: Promise<void>;

  private turnTextBuffer = '';
  private turnTextTail = '';
  /** 最后一次真实 `tool_execution_start` 之后的正文（伪工具转录判据）。 */
  private turnTextSinceTool = '';
  /** 本回合真实工具调用 id（去重；伪转录判据的 `realToolCalls`）。 */
  private readonly turnToolCallIds = new Set<string>();
  /** 本回合最近一次伪工具转录判定明细（仅命中时写）。 */
  private textToolAnomaly: OmpTextToolTranscriptAnomaly | undefined;
  private turnFailure: TurnFailure | undefined;
  private turnDurationObservedMs: number | undefined;

  /** 挂起审批，键 = 引擎帧 id（并发两审批**按帧 id 路由**，与到达顺序无关 ——
   *  12 号探针实测两帧同毫秒到达、先答第二个也正确路由）。 */
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  /** 提问卡状态机（内核件 `lifecycle/questionRegistry`）：待答 / 作答 / 跳过 / 结清
   *  的**单一真源**。富 `ask` 与 select 回退两条路径都落这里；下面的 `askFlows` /
   *  `askSteps` / `pendingSingles` 只是协议聚合与「这张卡属于哪一问」的索引，**不承载
   *  未答状态** —— 任何 pending 判定都必须问 registry（已结清 / 未知 id 的迟到作答
   *  幂等丢弃），任何收卡载荷都必须从 registry 的作答账回带。 */
  private readonly questions = new QuestionRegistry();
  /** 富 `ask` 整单流程，键 = 引擎的整单 request id。 */
  private readonly askFlows = new Map<string, AskFlow>();
  /** 逐问卡的 requestId（`${uiId}#${idx}`）→ 归属。 */
  private readonly askSteps = new Map<string, PendingQuestion>();
  /** 单值帧（select/confirm/input/editor）挂起项：requestId → 帧信息。 */
  private readonly pendingSingles = new Map<string, PendingSingle>();

  /** 宿主工具（MCP）桥。无 `hostMcpServers` 时为 undefined（＝不注册任何宿主工具）。 */
  private hostTools: OmpHostToolsBridge | undefined;
  /** 在途宿主工具调用，键 = `host_tool_call.id`。 */
  private readonly pendingHostCalls = new Map<string, PendingHostCall>();

  /** 压缩卡机械（卡片 id 记忆化 + 自动压缩终态映射 + 收卡补读，见 ./compactCard）。 */
  private readonly compactCards: OmpCompactCards;

  constructor(
    private readonly opts: OmpAdapterOptions,
    private readonly emit: EngineEventSink,
  ) {
    this.approvalMode = new OmpApprovalMode(opts.permissionMode, {
      hasActiveTurn: () => this.activeTurn !== undefined,
      hasSession: () => this.engineSessionId.length > 0,
      isDisposed: () => this.disposed,
      emitModes: () => this.emitModes(),
      pendingApprovalIds: () => [...this.pendingApprovals.keys()],
      approve: (id) => this.answerPermission(id, TOOL_APPROVAL_APPROVE),
      respawn: () => this.respawnForApproval(),
      reportError: (detail) =>
        this.emitError(
          'client',
          `${L('切换权限模式失败（引擎重启未完成）', 'Failed to switch permission mode (engine restart incomplete)')}: ${detail}`,
        ),
      reportStatus: () => this.emit({ type: 'session.status', status: 'error', detail: 'respawn-failed' }),
      logError: (message, mode, err) => log.error('engine.omp', message, { mode }, err),
    });
    this.currentModelId = opts.modelId;
    this.bgLedger = new BackgroundLedger(
      {
        emit: (status) => this.emit({ type: 'background.status', ...status }),
        log: (message, fields) => log.debug('engine.omp', message, fields ?? {}),
      },
      { pendingChannel: false },
    );
    this.compactCards = new OmpCompactCards({
      emit: (event) => this.emit(event),
      turnId: () => (this.activeTurn ? this.activeTurn.id : this.ensureTurn(false)),
      cardOpts: () => ({ cwd: this.opts.cwd, settled: this.settledTools }),
      windows: () => ({ engine: this.engineContextWindow, fallback: this.fallbackContextWindow }),
      refreshUsage: (timeoutMs) => this.refreshContextUsage(undefined, timeoutMs),
    });
    this.commandsReady = new Promise<void>((resolve) => {
      this.resolveCommandsReady = resolve;
    });
    this.turnWatchdog = new TurnWatchdog(
      () => this.opts.turnTimeoutMin ?? DEFAULT_TURN_WATCHDOG_MIN,
      (min) => this.onTurnWatchdogFire(min),
      () => this.onTurnWatchdogKill(),
    );
  }

  // ---------------------------------------------------------------- lifecycle

  async start(): Promise<{ engineSessionId: string }> {
    this.emit({ type: 'session.status', status: 'starting' });
    // 子代理用量采集基线：早于此刻出生的子代理转写文件从 EOF 起算（进程重启不重吞）。
    this.subagentUsage.begin();
    // （重）启动归零并广播 reset —— 后台账本只在内存，重启后引擎侧作业状态不可知，
    // 渲染层/主进程镜像据此清掉可能残留的后台态（自愈点同 ACP `resetBackgroundSniff`）。
    this.resetBackgroundLedger();
    // 恢复路径必须有模型（否则 omp 会因 `unknown/unknown` 拒绝恢复并退出）。
    await this.ensureResumeModel();

    // 启动前校验模型存在性（2026-11-05 修复）：用当前目录缓存校验，失效则自动替换。
    // 注意：此处的 modelId 可能是 overrideModelId（恢复兜底），也可能是 opts.modelId（用户指定）。
    // **前置 disposed 检查**：防止 close 在 catalog fetch 窗口期落进来导致进程泄漏。
    if (this.disposed) {
      log.warn('engine.omp', 'disposed before model validation', { cwd: this.opts.cwd });
      throw new Error('Engine disposed during start');
    }
    const validatedModelId = await validateModelBeforeSpawn(this.currentModelId, this.opts.cwd);
    // **post-validate disposed check**：validation 期间若 dispose，立即抛错避免后续 spawn。
    if (this.disposed) {
      log.warn('engine.omp', 'disposed after model validation', { cwd: this.opts.cwd });
      throw new Error('Engine disposed during start');
    }
    if (validatedModelId !== this.currentModelId) {
      log.info('engine.omp', 'model validated and replaced before spawn', {
        from: this.currentModelId,
        to: validatedModelId,
        cwd: this.opts.cwd,
      });
      this.overrideModelId = validatedModelId;
      this.currentModelId = validatedModelId;
    }

    // **竞态保护**：热重启场景下，新 adapter 可能在旧启动的 cleanup 窗口被替换。
    // 必须确保 spawn 时使用的 adapter 引用与最终 cleanup 时的检查同源。
    const adapterAtStart = this;
    this.approvalMode.noteSpawned(await this.spawnEngine());
    // **cleanup 同源检查**：摘除旧 adapter 前验证仍是同一个实例，避免误删新 adapter。
    if (adapterAtStart !== this) {
      log.debug('engine.omp', 'adapter changed during spawn, skipping cleanup of old instance', { cwd: this.opts.cwd });
      return { engineSessionId: this.engineSessionId };
    }
    await this.postSpawnHandshake();

    // 宿主工具（MCP）桥：连 server → listTools → `set_host_tools`（注册失败必须留痕）。
    // **只在 start 连接一次**：换审批档重启时桥跨进程存活，由 `registerHostTools` 重注册。
    await this.setupHostTools();

    this.emitModes();
    if (this.currentModelId) {
      this.emit({ type: 'models.update', current: this.currentModelId, available: this.modelValues });
    }
    // 模型目录异步加载，失败只记账，不阻断 start。
    void this.refreshModelCatalog();
    this.emit({ type: 'session.status', status: 'idle' });
    return { engineSessionId: this.engineSessionId };
  }

  /**
   * spawn 后的**会话级握手**（start 与换审批档重启共用 —— 漏接线会让新进程退回
   * 默认状态：子代理订阅回到 off、ask 退回逐题 select 回退路径）。
   *
   * 覆盖：`get_state` 回读（会话文件主锚 + 模型信息/思考值域）、子代理事件订阅、
   * ask 对话框开关、命令目录 pull（`commandsReady` 的闭合通道，pull≡push 见 32 报告 §2A）。
   * **不含宿主工具桥**：连接（`setupHostTools`，进程级）只在 start 做一次；重启由调用方
   * 走 `registerHostTools` 重注册。
   */
  private async postSpawnHandshake(): Promise<void> {
    const state = await this.getState();
    const sessionFile = str(state.sessionFile);
    if (sessionFile) {
      this.engineSessionId = sessionFile;
    } else {
      const sessionId = str(state.sessionId);
      if (sessionId) this.engineSessionId = sessionId;
      // 会话文件路径缺席 = 失去主锚（恢复精度下降）——如实记账。
      ompAudit('protocol-mismatch', 'get_state-without-sessionFile', state);
    }

    this.applyModelInfo(isRecord(state.model) ? state.model : undefined);
    if (!this.currentModelId && this.modelValues.length > 0) this.currentModelId = this.modelValues[0];

    // 恢复种子：`get_state.todoPhases` 是引擎侧的待办快照（32 报告 §26）。RPC 无 plan 通道，
    // 计划轴整体走 todo 轴，故恢复时必须把快照投一次 —— 否则续跑的会话看不到已在进行的待办行条。
    // 会话级形态（`turnId:0, sessionLevel:true`）：此刻不属于任何对话回合，正是该形态的定义。
    const todoEntries = mapOmpTodoPhases(state.todoPhases);
    if (todoEntries) this.emit({ type: 'plan.update', turnId: 0, sessionLevel: true, entries: todoEntries });

    // 子代理过程流订阅默认 off → **必须显式开**（不订阅 = 过程流恒空，不是「引擎不支持」）。
    // 失败只记账不阻断启动（P4 过程流面据此降级）。
    await this.requestQuiet({ type: 'set_subagent_subscription', level: 'events' }, 'set_subagent_subscription');

    // ask 工具**只在 rpc-ui 下有 UI 上下文**；`set_ask_dialog{enabled:true}` 才会把
    // 整单富帧 `method:"ask"` 打开（否则退化为逐题 select + editor，10 号探针 §11 路径 A/B）。
    // 失败只记账：回退路径（select/editor）本适配器同样受理。
    await this.requestQuiet({ type: 'set_ask_dialog', enabled: true }, 'set_ask_dialog');

    // 命令目录：推送帧（`available_commands_update`）之外再主动 pull 一次（32 报告
    // §2A 实测 pull≡push），既是兜底刷新也是 `commandsReady` 的闭合通道。
    void this.refreshCommands();
  }

  /** spawn + 握手（start 与审批档重启共用）。 */
  private async spawnEngine(): Promise<PermissionMode> {
    // 新进程的作业 id 从 1 重来：推进代际，让 rail taskId / 账本 key 与上一代隔离。
    this.spawnGen += 1;
    // 新一代进程的 toolCallId 空间与旧代无关：工具卡状态机随 spawn 作废（同 claude）。
    this.toolCards.clear();
    // 换代：旧代提问卡已不可能再作答 —— 索引整代作废、registry 清账（旧代答案绝不
    // 串到新进程同 id 的卡上）。respawn 路径已先 `withdrawPendingInputs('cancel')` 收口。
    this.questions.clear();
    this.askFlows.clear();
    this.askSteps.clear();
    this.pendingSingles.clear();
    const options = this.spawnOptions();
    const spec = resolveOmpCli(buildOmpArgs(options), this.opts.cliPath);
    const transport = createOmpTransport({ command: spec.command, args: spec.args, cwd: this.opts.cwd, env: ompSpawnEnv(), onFrame: (frame) => this.handleFrame(frame), onExit: (exit) => this.handleExit(exit) }, this.opts.createTransport);
    this.transport = transport;
    await transport.start();
    void this.refreshContextUsage(undefined);
    return options.permissionMode;
  }

  /** 合并构造期配置与运行时最新值，得到本次 spawn 的恢复路径、模型与审批档。 */
  private spawnOptions(): OmpAdapterOptions & { permissionMode: PermissionMode } {
    return {
      ...this.opts,
      modelId: this.overrideModelId ?? this.opts.modelId,
      resumeSessionId: this.overrideResumePath ?? this.opts.resumeSessionId,
      permissionMode: this.approvalMode.mode,
    };
  }

  /**
   * 恢复路径的模型兜底（2026-10-17 实机复现后修）。
   *
   * **实测事实**：带 `--session` 恢复时，omp 读的是**转录里最后一条 assistant 的
   * `provider`/`model`**（不是 `model_change` 条目 —— 加它无效，已对照验证）。而 CS
   * 「切引擎 → 原生交接」合成的转录在目标模型未知时把每条消息写成 `unknown/unknown`
   * → omp 恢复时 `Could not restore model unknown/unknown` 直接退出（code=1）。
   *
   * 故恢复前**必须**让 `--model` 有值：优先构造期 `modelId`（CS 权威）；否则从
   * `omp models --json` 目录取首项（同二进制同目录，进程外可拉）。目录也拿不到时
   * **如实记账后照旧恢复** —— 让引擎自己明确报错，绝不静默降级成「空会话」。
   */
  private async ensureResumeModel(): Promise<void> {
    const resume = this.overrideResumePath ?? this.opts.resumeSessionId;
    if (!resume || this.opts.modelId || this.overrideModelId) return;
    try {
      // **强制重拉**：进程级目录缓存可能是 provider 改名**之前**水合的（本次事故
      // 就是 `wb/global:*` 整族改名），用缓存取首项可能又拿到一个死 slug。
      const catalog = await fetchOmpCatalogCached(true);
      const first = catalog?.models?.[0]?.slug;
      if (!first) {
        ompAudit('rejected-method', 'resume-model-fallback', 'catalog empty/unavailable');
        return;
      }
      this.overrideModelId = first;
      this.currentModelId = first;
      log.info('engine.omp', 'resume model fallback resolved', { model: first, resume });
    } catch (err) {
      ompAudit('rejected-method', 'resume-model-fallback', String(err));
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    // 在途回合必须由适配器自己以 cancelled 结清：否则 SessionManager 的 prompt
    // promise 会一直悬挂（旧实现只在下面 reject，既不产生 turn.ended 也不闭回合）。
    if (this.activeTurn) this.settleTurn('cancelled', { backgroundPending: false });
    // 销毁前收口 rail：仍活跃的任务标 lost（含子代理卡），账本归零并广播 reset。
    // close/undo 路径的注册表随后也会被 SessionManager reset；但直接 dispose 的
    // 路径没有别的生产者，不发则双端幽灵任务常驻。
    this.settleLostBackgroundTasks(
      L('引擎已结束，任务结果未知', 'Engine disposed before the task reported a result'),
    );
    this.resetBackgroundLedger();
    this.turnWatchdog.disarm();
    this.clearAsyncWorkCeiling();
    for (const view of this.subagents.values()) view.stream.cancel();
    this.subagents.clear();
    this.idIndex.clear();
    this.ambiguousIds.clear();
    this.batchTaskParents.clear();
    this.batchTaskMembers.clear();
    this.recentRuns.clear();
    this.resultScanLens.clear();
    // 会话销毁：工具卡状态机同组作废（dispose 不广播收卡，与 subagent 同口径）。
    this.toolCards.clear();
    this.cardMemberSeq.clear();
    this.bgTaskSigs.clear();
    this.bgAsyncTaskIds.clear();
    this.toolTitles.clear();
    this.subagentUsage.clear();
    this.settleCommandsReady();
    this.withdrawPendingInputs('dispose');
    // 在途宿主工具调用先取消（AbortController 传给 MCP client），再关桥。
    this.settleHostCalls();
    await this.closeHostTools();
    // 正常路径已由上面的 settleTurn 兑现；这里只兜底没有 activeTurn 的孤儿 prompt，
    // 同样 resolve（dispose 不是「prompt 失败」，调用方按已结算处理）。
    const prompt = this.pendingPrompt;
    this.pendingPrompt = undefined;
    prompt?.resolve();
    const transport = this.transport;
    this.transport = undefined;
    await transport?.dispose();
  }

  /**
   * 撤销全部挂起审批 / 提问卡并各发一条 `permission.resolved`（卡面据此收口）。
   *
   * 提问卡先由 registry 按原因结清（已答卡按答案结算、未答落 skipped/cancelled），
   * 再逐张回带 registry 的作答账 —— 取消 / dispose / 换代出口也不能把已答卡落成
   * 「已跳过」（kimi `f3183b76` 的同族出口，契约 521）。
   */
  private withdrawPendingInputs(reason: QuestionSettleReason = 'cancel'): void {
    for (const [requestId] of this.pendingApprovals) {
      this.respondUi(requestId, { cancelled: true });
      this.emit({ type: 'permission.resolved', requestId });
    }
    this.questions.settleOpen(reason);
    for (const [uiId, flow] of this.askFlows) {
      // 整单只发一帧 cancelled（逐问卡各自收口）。
      this.respondUi(uiId, { cancelled: true });
      for (let idx = 0; idx < flow.questions.length; idx += 1) {
        const requestId = askStepRequestId(uiId, idx);
        this.emit({
          type: 'permission.resolved',
          requestId,
          ...(this.questionEcho(requestId) ?? {}),
        });
      }
    }
    for (const [requestId, pending] of this.pendingSingles) {
      this.respondUi(pending.uiId, { cancelled: true });
      this.emit({
        type: 'permission.resolved',
        requestId,
        ...(this.questionEcho(requestId) ?? {}),
      });
    }
    this.pendingApprovals.clear();
    this.askFlows.clear();
    this.askSteps.clear();
    this.pendingSingles.clear();
  }

  /** 取消全部在途宿主工具调用（取消后**不再回包** —— 与引擎的 cancel 语义互斥）。 */
  private settleHostCalls(): void {
    for (const [, pending] of this.pendingHostCalls) {
      pending.canceled = true;
      pending.controller.abort(new Error('omp: host tool call settled'));
    }
    this.pendingHostCalls.clear();
  }

  // ------------------------------------------------------------------ actions

  prompt(text: string, attachments?: string[], effort?: string): Promise<void> {
    const respawn = this.approvalMode.beforePrompt();
    if (respawn) return respawn.then(() => this.approvalMode.trackPrompt(this.promptInner(text, attachments, effort)));
    return this.approvalMode.trackPrompt(this.promptInner(text, attachments, effort));
  }

  private async promptInner(text: string, attachments?: string[], effort?: string): Promise<void> {
    const transport = this.requireTransport();
    this.sessionSettled = false;
    this.promptSettled = false;
    // 新回合起点清工具卡状态机（同 claude/kimi）：上一回合的后台卡若在后续回合迟到
    // 收尾，`emitToolCard` 走 openAndSettle 单帧兜底（不丢卡）；这里清空只防跨回合
    // toolCallId 空间与状态无界增长。
    this.toolCards.clear();

    // 思考档：RPC 有 `set_thinking_level`（会话级热切，无需重启）—— 见 `applyThinkingLevel`。
    if (effort) await this.applyThinkingLevel(effort);

    const promptId = transport.newId();
    const frame = prepareOmpPromptFrame(
      promptId,
      text,
      attachments,
      transport.maxOutboundBytes,
      frameBytes,
      (detail) => this.emitError('client', detail, 'omp-prompt-send-failed'),
    );

    const turnId = this.openTurn(true);
    const settled = new Promise<void>((resolve, reject) => {
      this.pendingPrompt = { id: promptId, turnId, resolve, reject };
    });

    // prompt 的 ack（首个 response）与回合终局（prompt_result）分离：被拒 prompt 会
    // 发双 response，只认 prompt_result 才是终局（32 报告 §A2/M9）。
    const ack = await transport
      .request(frame, { timeoutMs: CONTROL_REQUEST_TIMEOUT_MS })
      .catch((err: unknown) => {
        this.pendingPrompt = undefined;
        const detail = err instanceof Error ? err.message : String(err);
        this.emitError(
          'client',
          L(`omp 消息发送失败：${detail}`, `omp prompt failed: ${detail}`),
          'omp-prompt-send-failed',
        );
        this.settleTurn('error', { backgroundPending: false });
        throw new Error(detail);
      });
    if (ack.success === false) {
      // 交付被拒（`agentInvoked:false` 类）——终局仍以 prompt_result 为准；只记诊断。
      log.warn('engine.omp', 'prompt ack reported failure', { detail: str(ack.error) ?? '' });
    }
    await settled;
  }

  /**
   * 思考档下发（`set_thinking_level`）：RPC 对**非法值静默降级**（`success:true`、不发
   * 事件，32 报告 §06i 修正 M12 实证）—— 只校验成功位会把「写错的值」读成「已生效」，
   * 正是 14 号 §一.1 的教科书形态。故：
   *   ① 发送前用模型自报的 `modelEfforts` 校验值域（值域未知则不臆断），越域即记
   *      `thinking-level-silent`；
   *   ② 发送后 `get_state` 回读**实际生效档位**（注释里承诺的回读就此真正接上；
   *      `thinking_level_changed` 事件只覆盖引擎主动切换，不覆盖本命令），不符再记一次。
   */
  private async applyThinkingLevel(effort: string): Promise<void> {
    if (this.modelEfforts && this.modelEfforts.length > 0 && !this.modelEfforts.includes(effort)) {
      ompAudit('protocol-mismatch', 'thinking-level-silent:out-of-domain', {
        effort,
        available: this.modelEfforts,
      });
    }
    await this.requestQuiet({ type: 'set_thinking_level', level: effort }, 'set_thinking_level');
    const state = await this.getState().catch((err: unknown) => {
      // 回读失败**不是**「引擎不支持」：静默吞掉等于把「档位是否真生效」这条唯一实证通道
      // 关掉 —— 正是 omp 思考档旧伤所在面（14 号 §一.1）。记账（红线 1），继续走。
      ompAudit('protocol-mismatch', 'thinking-level-readback-failed', {
        effort,
        detail: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    });
    const applied = state ? str(state.thinkingLevel) : undefined;
    if (applied !== undefined && applied.toLowerCase() !== effort.toLowerCase()) {
      ompAudit('protocol-mismatch', 'thinking-level-silent:not-applied', { effort, applied });
    }
  }

  async cancel(): Promise<void> {
    const transport = this.transport;
    if (!transport || this.disposed) return;
    // **先撤挂起审批/提问卡**（引擎停在等授权/等作答上时中断救不回来），再发协议中断。
    this.withdrawPendingInputs('cancel');
    // 在途宿主工具调用随回合取消（否则 MCP 侧仍在跑，结果回来时回合已收）。
    this.settleHostCalls();
    this.turnWatchdog.resume();
    // 「停止 + 扣留」必须走 `abort_and_restore_queue`：plain `abort` 会续跑搁浅队列
    // （32 报告 §06g/§B4/B4 实测）。被拒（旧版无此法）→ 记账后回落 plain abort。
    const restored = await transport.request({ type: 'abort_and_restore_queue' }, { timeoutMs: CONTROL_REQUEST_TIMEOUT_MS }).catch(
      (err: unknown) => {
        log.warn('engine.omp', 'abort_and_restore_queue failed', { detail: String(err) });
        return undefined;
      },
    );
    if (!restored || restored.success !== true) {
      ompAudit('rejected-method', 'abort_and_restore_queue', restored ?? 'no-response');
      await transport.request({ type: 'abort' }, { timeoutMs: CONTROL_REQUEST_TIMEOUT_MS }).catch((err: unknown) => {
        log.warn('engine.omp', 'abort failed', { detail: String(err) });
      });
    }
    // 扣留的排队输入（P2/契约 284 的跨端回填通道）本轮仅留痕，接线在 P3。
    // **响应字段是 `steering` / `followUp`**（wire state.ts:183-197 AbortAndRestoreQueueResult
    // = `{steering, followUp, imagesDropped?, truncated?}`）—— 旧代码读 `withdrawn` 是
    // 不存在的字段，留痕分支永不触发（红线 1 的典型形态：协议写错被静默吞掉）。
    if (restored && restored.success === true && isRecord(restored.data)) {
      const steering = Array.isArray(restored.data.steering) ? restored.data.steering : [];
      const followUp = Array.isArray(restored.data.followUp) ? restored.data.followUp : [];
      const count = steering.length + followUp.length;
      if (count > 0) {
        log.info('engine.omp', 'abort withdrew queued input', {
          count,
          steering: steering.length,
          followUp: followUp.length,
          // 载荷超传输上限时的引擎自述（如实透出，别让「被截断」被读成「就这么多」）。
          ...(restored.data.truncated === true ? { truncated: true } : {}),
          ...(restored.data.imagesDropped === true ? { imagesDropped: true } : {}),
        });
      }
    }
  }

  async setModel(modelId: string): Promise<void> {
    const transport = this.requireTransport();
    const ref = splitModelRef(modelId);
    if (!ref.provider) {
      throw new Error(L(`模型标识须为 provider/modelId：${modelId}`, `Model ref must be provider/modelId: ${modelId}`));
    }
    const res = await transport.request({ type: 'set_model', provider: ref.provider, modelId: ref.modelId });
    if (res.success !== true) {
      throw new Error(str(res.error) ?? L('切换模型被引擎拒绝', 'Model switch rejected by the engine'));
    }
    this.currentModelId = modelId;
    // **同步覆盖值**：`overrideModelId` 是 spawn 期模型（`spawnOptions` 优先于构造期
    // `opts.modelId`），由恢复兜底写入。用户显式切走的模型必须一并更新它 —— 否则
    // 下次换审批档重启（respawnForApproval）会带着**旧兜底值** `--model` 恢复，
    // 把用户的选择静默改回去（2026-10-17 对抗审核）。
    this.overrideModelId = modelId;
    this.applyModelInfo(isRecord(res.data) ? res.data : undefined);
    // Bug 2 修复：setModel 后必须补发 thinking.update，否则手机端模型切换后思考档位停留在旧值
    //（omp 只在 thinking_level_changed 和 config_update 时发该事件，而它们发生在 set_model 响应之前）；
    // buildRuntimeView 会按 thinking.model !== models.current 丢弃旧模型的 thinking 帧。
    this.emit({
      type: 'thinking.update',
      current: this.currentThinkingLevel,
      available: this.modelEfforts ?? [],
      ...(this.currentModelId ? { model: this.currentModelId } : {}),
    });
    this.emit({ type: 'models.update', current: modelId, available: this.modelValues });
    void this.refreshModelCatalog();
    void this.refreshContextUsage('model-switch');
  }

  async setMode(mode: PermissionMode): Promise<void> {
    await this.approvalMode.setMode(mode);
  }


  /** 取消一个**运行中**的后台子代理（RPC `cancel_subagent`；引擎按 subagentId 硬杀，
   *  含嵌套子代理）。返回 true = 确实在运行并已中止；false = 已结束/未知 —— 引擎把
   *  这类情形按 no-op 成功返回，调用方按「已结束」提示而不是报错。 */
  async cancelSubagent(subagentId: string): Promise<boolean> {
    const transport = this.requireTransport();
    const res = await transport.request(
      { type: 'cancel_subagent', subagentId },
      { timeoutMs: CONTROL_REQUEST_TIMEOUT_MS },
    );
    if (res.success !== true) {
      throw new Error(str(res.error) ?? L('取消子代理被引擎拒绝', 'Subagent cancel rejected by the engine'));
    }
    const data = isRecord(res.data) ? res.data : undefined;
    return data?.cancelled === true;
  }

  /**
   * 读取一个子代理的完整转录（RPC `get_subagent_messages`）。这是**文件不可读时的
   * 一次性兜底**：引擎按 `fromByte` 读到 EOF，调用方不应把它放进 3s 轮询；常规完整
   * 历史走主进程直接读文件（可增量、4MB 有界，见 `./subagentTranscript`）。
   */
  async readSubagentTranscript(
    ref: { subagentId?: string; sessionFile?: string },
    fromByte = 0,
  ): Promise<WorkflowAgentTranscript> {
    const transport = this.requireTransport();
    const res = await transport.request(
      {
        type: 'get_subagent_messages',
        ...(ref.subagentId !== undefined ? { subagentId: ref.subagentId } : {}),
        ...(ref.sessionFile !== undefined ? { sessionFile: ref.sessionFile } : {}),
        ...(fromByte > 0 ? { fromByte } : {}),
      },
      { timeoutMs: CONTROL_REQUEST_TIMEOUT_MS },
    );
    if (res.success !== true) return { entries: [], unavailable: true, source: 'rpc-fallback' };
    const data = isRecord(res.data) ? res.data : undefined;
    const rawEntries = Array.isArray(data?.entries) ? data.entries : [];
    const parsed = parseOmpSubagentEntries(rawEntries, { cwd: this.opts.cwd });
    const nextByte = num(data?.nextByte);
    return {
      entries: parsed.entries,
      ...(parsed.taskPrompt !== undefined ? { taskPrompt: parsed.taskPrompt } : {}),
      ...(nextByte !== undefined ? { nextByte } : {}),
      nextSeq: parsed.nextSeq,
      ...(parsed.truncated ? { tooLarge: true } : {}),
      source: 'rpc-fallback',
    };
  }

  /** 运行中子代理快照（RPC `get_subagents`）。仅用于卡上没有 `transcriptIds` 时
   *  解析「这张卡当前对应哪个运行中成员」；已终态成员不在快照里。 */
  async listSubagents(): Promise<Array<{ id: string; parentToolCallId?: string; sessionFile?: string }>> {
    const transport = this.requireTransport();
    const res = await transport.request({ type: 'get_subagents' }, { timeoutMs: CONTROL_REQUEST_TIMEOUT_MS });
    if (res.success !== true) return [];
    const data = isRecord(res.data) ? res.data : undefined;
    const list = Array.isArray(data?.subagents) ? data.subagents : [];
    const out: Array<{ id: string; parentToolCallId?: string; sessionFile?: string }> = [];
    for (const item of list) {
      if (!isRecord(item)) continue;
      const id = str(item.id);
      if (id === undefined) continue;
      const parentToolCallId = str(item.parentToolCallId);
      const sessionFile = str(item.sessionFile);
      out.push({
        id,
        ...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
        ...(sessionFile !== undefined ? { sessionFile } : {}),
      });
    }
    return out;
  }

  /**
   * 计划模式：**诚实 no-op**（`PLAN_MODE_SUPPORT['omp'] === false`，用户裁决 ⑤）。
   *
   * RPC 面**完全不可达 plan**（32 报告 §06e 负验证三连：47 命令无 plan/goal、25 键无
   * plan 字段、`/plan` 落回普通 prompt）。故本方法：
   *   · **不下发任何引擎动作**（没有可下发的原生面）；
   *   · **不 respawn**（重启也变不出 plan 能力）；
   *   · **不把做不到的态报成 true**（`modes.update.planMode` 恒为 false）——
   *     谎报 true 会让 UI 显示「已在计划模式」而模型实际可写，是红线 1 的静默吞错形态。
   * 计划轴由 **todo 轴**承载（`onTodoReminder` / `postSpawnHandshake` → `plan.update`），
   * 故能力面 `planStream` 仍按 **native** 表态（见 `@shared/engineCapabilities` 该格）。
   */
  async setPlanMode(_active: boolean): Promise<void> {
    this.emitModes();
  }

  /**
   * 应答路由（requestId 三路）：挂起审批 / 富 ask 的某一问 / 单值帧（select·confirm·
   * input·editor）。工具服务层（browser/computer）的审批在 SessionManager 侧按
   * requestId 前缀拦掉，不会到这里。
   *
   * 提问两路的 pending 判定**一律问 `QuestionRegistry`**（索引只回答「属于哪一问」）：
   * 已结清 / 未知 id 的迟到作答幂等丢弃 —— 不重复回包、答案不回退（契约 521）。
   */
  answerPermission(requestId: string, optionId?: string | string[], note?: string): void {
    // 第一行 resume 看门狗（出卡时 pause 过，漏 resume 会永久停表）。
    this.turnWatchdog.resume();
    const approval = this.pendingApprovals.get(requestId);
    if (approval) {
      this.answerApproval(requestId, approval, optionId, note);
      return;
    }
    const state = this.questions.get(requestId);
    const pending = state?.status === 'pending';
    const step = this.askSteps.get(requestId);
    if (pending && step) {
      this.answerAskStep(step, requestId, optionId, note);
      return;
    }
    const single = this.pendingSingles.get(requestId);
    if (pending && single) {
      this.answerSingleQuestion(requestId, single, optionId, note);
      return;
    }
    // 迟到/重复应答（用户连点、卡已被 cancel 收口）：仅留痕，不记兼容审计（非协议漂移）。
    log.debug('engine.omp', 'answerPermission for unknown requestId', { requestId });
  }

  /**
   * 审批应答。RPC 的 select 应答 = **选中 option 文本本身**（逐项，含
   * `Approve Shell for this session` 这类 session 变体 —— 不归一化成 `Approve`）。
   *
   * `Deny` 与 `cancelled` 在引擎侧**同效**（工具都不执行），但**不可互换**：
   *   · 用户在卡上点「Deny」→ 回 `{value:"Deny"}`（引擎看到的是一次显式拒绝，可继续追问）；
   *   · 用户取消（UI 传 undefined）/ 选项无法映射 → 回 `{cancelled:true}`
   *     （引擎按「对话框被关掉」处理）。
   * 两者都必须**显式发出**：沉默会让引擎永久停在等授权上（红线 1）。
   */
  private answerApproval(
    requestId: string,
    pending: PendingApproval,
    optionId: string | string[] | undefined,
    note: string | undefined,
  ): void {
    this.pendingApprovals.delete(requestId);
    const selected = Array.isArray(optionId) ? optionId[0] : optionId;
    log.debug('engine.omp', 'permission answered', {
      requestId,
      tool: pending.descriptor.toolName,
      optionId: selected ?? '(cancelled)',
    });
    if (typeof selected === 'string' && pending.options.includes(selected)) {
      this.respondUi(requestId, { value: selected });
    } else {
      this.respondUi(requestId, { cancelled: true });
      if (selected !== undefined) {
        // 非法选项值 = 协议漂移（不是用户取消）→ 记账（红线 1）。
        ompAudit('protocol-mismatch', 'permission-option-unmapped', { requestId, optionId: selected });
      }
    }
    this.emit({ type: 'permission.resolved', requestId, optionId: selected, note });
    if (this.activeTurn) this.emit({ type: 'session.status', status: 'running' });
  }

  // ------------------------------------------------------------- 可选能力面

  /** 在途用量快照（error/background 收尾终账、退出冲账、周期检查点统一取它）。
   *  纯只读、与 `finish` 同源（`turnUsage.snapshot`）——RPC 逐消息 usage 可靠，
   *  故本引擎**实现**它（与旧 omp ACP 的缺席相反：ACP 拿不到中途累计）。 */
  snapshotInFlightUsage(): InFlightUsageSnapshot | null {
    // **快照前先收子代理增量**（`EngineAdapter.ts:182-185` 的 omp 惯例）：异步子代理的
    // 用量只在它自己的转写文件里，不先收一次，中断/后台回合的子代理 token 会整块漏账。
    this.harvestSubagentUsage();
    return this.turnUsage.snapshot();
  }

  /**
   * 主进程下发的上下文窗口（引擎自报缺席时的兜底）。**引擎自报优先**：只有在自己
   * 尚未从协议里学到窗口时才用它，后续任一自报值都会覆盖它（`engineContextWindow`）。
   */
  setContextWindow(size: number): void {
    if (!Number.isFinite(size) || size <= 0) return;
    this.fallbackContextWindow = size;
    if (this.engineContextWindow > 0 || !this.lastUsage) return;
    this.emit({ type: 'usage.update', used: this.lastUsage.used, size });
  }

  /** 手动上下文压缩（RPC `compact` 命令）。卡片终态以**串行 RPC 响应为单一真源**
   *  （零事件审计设计，32 报告 §06c；引擎同时推的 `manual_compaction_*` 事件帧不投，
   *  见 DEFERRED_FRAMES 注），「命令发起即起跑」、结局由响应三分类归一（判别与文案在
   *  @shared/compaction；契约 349：绝不冒认成功）。压缩回合以 `stopReason:'background'
   *  + backgroundKind:'compact'` 收尾——否则渲染层拿旧 usage 重复触发自动压缩 → 死循环。 */
  async compact(): Promise<void> {
    const transport = this.requireTransport();
    const existing = this.activeTurn;
    const turnId = existing ? existing.id : this.openTurn(false);
    const cardId = this.compactCards.idFor(turnId);
    const closeTurn = (): void => {
      if (!existing) this.settleTurn('background', { backgroundKind: 'compact', backgroundPending: false });
    };
    this.compactCards.emit(turnId, cardId, 'in_progress', L('正在压缩上下文…', 'Compacting context…'));
    const res = await transport.request({ type: 'compact' }, { timeoutMs: OMP_NO_TIMEOUT }).catch((err: unknown) => {
      const detail = err instanceof Error ? err.message : String(err);
      this.compactCards.emit(turnId, cardId, 'failed', detail);
      closeTurn();
      throw err instanceof Error ? err : new Error(detail);
    });
    if (res.success !== true) {
      const detail = str(res.error) ?? L('压缩失败', 'Compaction failed');
      const rejection = classifyOmpCompactRejection(detail);
      if (rejection.kind !== 'failed') {
        this.compactCards.emit(turnId, cardId, 'canceled', L(...rejection.card));
        closeTurn();
        if (rejection.kind === 'noop') throw new Error(L(...rejection.neutral));
        return;
      }
      ompAudit('protocol-mismatch', 'compact-rejected', rejection.detail);
      this.compactCards.emit(turnId, cardId, 'failed', rejection.detail);
      closeTurn();
      return;
    }
    const before = num(isRecord(res.data) ? res.data.tokensBefore : undefined);
    // 压缩后水位**必须补读**：回执只有 `tokensBefore`，双端标准形态的
    // `before (pct) → after (pct) · 释放 X` 全靠这次补读（28 号 §5：compact 是串行
    // 阻塞命令，响应到达即压缩已提交，紧随其后的 contextUsage 就是压缩后真值）。
    const after = await this.compactCards.readAfter();
    this.compactCards.emit(turnId, cardId, 'completed', this.compactCards.titleFor(before, after, false));
    closeTurn();
  }

  /**
   * 在途 steer：RPC `steer` 命令（`{type:'steer', message, images?}`，ack 实测 1–8ms
   * 「受理即回」）。**不打 `steerConfirmable`** —— RPC 的 steer 不回声任何 client id
   * （32 报告 §24：`queue_update` / 转写都只有纯文本），无法把「引擎真正消费」锚回
   * 某条 messageId；谎报可确认会让 SessionManager 延迟回显到超时兜底（60s 才补气泡）。
   *
   * 语义注意（32 报告 §23/§24 实测，与「排队等下一步」不同）：
   *   · steer **会立刻切断子代理/父回合当前的可中断工具**（`bash sleep` 被 let-go，
   *     `isError:false`），这是引擎语义，适配器不额外干预；
   *   · 空闲期 steer 会**自起一个回合**（无 `prompt_result`）—— 由 `agent_start` /
   *     `session_settled` 收口（本适配器已支持无宿主回合）。
   * 引擎忙且真的受理返回 `{success:true}`；被拒（如旧版无此命令）返回 false，让调用方
   * 把该条留在队列。
   */
  async steer(text: string, attachments?: string[], _messageId?: string): Promise<boolean> {
    const transport = this.transport;
    if (!transport || this.disposed) return false;
    const id = transport.newId();
    const frame = prepareOmpSteerFrame(
      id,
      text,
      attachments,
      transport.maxOutboundBytes,
      frameBytes,
      (detail) => log.warn('engine.omp', 'steer payload preparation failed', { detail }),
    );
    if (!frame) return false;
    const res = await transport
      .request(frame, { timeoutMs: CONTROL_REQUEST_TIMEOUT_MS })
      .catch((err: unknown) => {
        ompAudit('rejected-method', 'steer', String(err));
        return undefined;
      });
    if (!res || res.success !== true) {
      ompAudit('rejected-method', 'steer', res ? (str(res.error) ?? res) : 'no-response');
      return false;
    }
    return true;
  }

  /** 原生 goal 面（RPC `goal` 命令，32 报告 §26）。`op:'create'` 建目标；成功即从响应
   *  快照发 `goal.update`（不必等 `goal_updated`；引擎同时也会推一帧，去重在 `emitGoal`）。
   *
   *  ⚠ **「建完就干活」需 spawn 期 overlay**：32 报告 §26.2 实测，默认
   *  `goal.continuationModes=["interactive"]` 下 create/resume **都不起回合**；须在
   *  spawn 参数里下发 `--config <overlay>`（`goal.continuationModes:["rpc"]`）才会自动
   *  续跑。overlay 的构造由启动侧（`buildOmpArgs` 的 `configFiles`）负责 —— 本方法
   *  只发命令，不谎报「已续跑」。 */
  async setGoal(objective: string): Promise<void> {
    const res = await this.goalOp({ op: 'create', objective });
    if (res.success !== true) {
      throw new Error(str(res.error) ?? L('创建目标被引擎拒绝', 'Goal creation rejected by the engine'));
    }
    this.emitGoal(goalInfoFrom(isRecord(res.data) ? (res.data.goal as Record<string, unknown> | undefined) : undefined));
  }

  /** goal 控制（pause / resume / clear→RPC `drop`）。 */
  async controlGoal(action: GoalControlAction): Promise<void> {
    const op = action === 'clear' ? 'drop' : action;
    const res = await this.goalOp({ op });
    if (res.success !== true) {
      throw new Error(str(res.error) ?? L('目标操作被引擎拒绝', 'Goal operation rejected by the engine'));
    }
    if (op === 'drop') {
      this.emitGoal(null);
      return;
    }
    this.emitGoal(goalInfoFrom(isRecord(res.data) ? (res.data.goal as Record<string, unknown> | undefined) : undefined));
  }

  private goalOp(payload: OmpFrame): Promise<OmpFrame> {
    const transport = this.requireTransport();
    return transport.request({ type: 'goal', ...payload }, { timeoutMs: CONTROL_REQUEST_TIMEOUT_MS });
  }

  /** 命令目录主动拉取（`get_available_commands`；推送帧之外的可编程刷新通道）。 */
  private async refreshCommands(): Promise<void> {
    const transport = this.transport;
    if (!transport || this.disposed) {
      this.settleCommandsReady();
      return;
    }
    try {
      const res = await transport.request(
        { type: 'get_available_commands' },
        { timeoutMs: CATALOG_REQUEST_TIMEOUT_MS },
      );
      if (res.success === true && isRecord(res.data) && Array.isArray(res.data.commands)) {
        this.emitCommands(res.data.commands);
      } else if (res.success !== true) {
        ompAudit('rejected-method', 'get_available_commands', str(res.error) ?? res);
      }
    } catch (err) {
      ompAudit('parse-error', 'command-catalog-fetch-failed', String(err));
    } finally {
      // 目录是 best-effort 面：无论成败都闭合 `commandsReady`（契约：永不 reject）。
      this.settleCommandsReady();
    }
  }

  private emitCommands(raw: unknown[]): void {
    const commands: SlashCommandInfo[] = [];
    for (const item of raw) {
      if (!isRecord(item)) continue;
      const info = commandInfoFrom(item);
      if (info) commands.push(info);
    }
    this.emit({ type: 'commands.update', commands });
    this.settleCommandsReady();
  }

  private settleCommandsReady(): void {
    if (this.commandsSettled) return;
    this.commandsSettled = true;
    this.resolveCommandsReady?.();
    this.resolveCommandsReady = undefined;
  }

  /** goal 去重出口：pause/drop 会推「前置 flush」帧（status 未变、只有时间账变），
   *  靠 (status|tokensUsed|timeUsedSeconds) 键把它挡在世界之外，避免 UI 状态回弹。 */
  private emitGoal(goal: GoalInfo | null): void {
    const key = goal ? `${goal.status}|${goal.tokensUsed}|${goal.timeUsedSeconds}` : '∅';
    if (key === this.goalKey) return;
    this.goalKey = key;
    this.emit({ type: 'goal.update', goal });
  }

  // ------------------------------------------------------------- frame mapping

  private handleFrame(frame: OmpFrame): void {
    if (this.disposed) return;
    const type = str(frame.type);
    if (!type) return;
    // 任意协议帧都算活性（看门狗靠它重排倒计时）。
    this.turnWatchdog.feed();

    switch (type) {
      case 'agent_start':
        this.ensureTurn(false);
        return;
      case 'turn_start':
        return;
      case 'message_start':
      case 'message_update':
        if (this.dropLateAfterSettle(type)) return;
        this.onMessageFrame(frame);
        return;
      case 'message_end':
        if (this.dropLateAfterSettle(type)) return;
        this.onMessageEnd(frame);
        return;
      case 'tool_execution_start':
        if (this.dropLateAfterSettle(type)) return;
        this.onToolStart(frame);
        return;
      case 'tool_execution_update':
        if (this.dropLateAfterSettle(type)) return;
        this.onToolUpdate(frame);
        return;
      case 'tool_execution_end': {
        if (this.dropLateAfterSettle(type)) {
          const lateToolCallId = str(frame.toolCallId);
          // 在途工具账必须无条件结清；迟到帧也不能把 hold 永久留在看门狗里。
          if (lateToolCallId !== undefined) this.turnWatchdog.releaseTool(lateToolCallId);
          return;
        }
        this.onToolEnd(frame);
        return;
      }
      case 'turn_end':
        this.onTurnEnd(frame);
        return;
      case 'agent_end':
        this.onAgentEnd(frame);
        return;
      case 'prompt_result':
        this.onPromptResult(frame);
        return;
      case 'session_settled':
        this.onSessionSettled();
        return;
      case 'auto_compaction_start':
        this.compactCards.onAutoStart(frame);
        return;
      case 'auto_compaction_end':
        this.compactCards.onAutoEnd(frame);
        return;
      case 'extension_ui_request':
        this.onExtensionUiRequest(frame);
        return;
      case 'host_tool_call':
        this.onHostToolCall(frame);
        return;
      case 'host_tool_cancel':
        this.onHostToolCancel(frame);
        return;
      case 'host_uri_request':
        this.onHostUriRequest(frame);
        return;
      case 'host_uri_cancel':
        // CS 不发布任何 URI scheme → 不存在待取消的宿主 URI 请求；如实留痕（不静默）。
        log.debug('engine.omp', 'ignoring inbound host_uri_cancel (no URI schemes published)', {
          id: str(frame.id) ?? '',
          targetId: str(frame.targetId) ?? '',
        });
        return;
      case 'host_tool_update':
        // 宿主工具进度是**出站**帧（宿主 → 引擎）；引擎回灌同 id 的入站 update
        // 属协议噪声（11 号探针 V17 只观测到出站方向）——静默丢弃会掩盖漂移，故留痕。
        log.debug('engine.omp', 'ignoring inbound host_tool_update', { id: str(frame.id) ?? '' });
        return;
      case 'thinking_level_changed':
        this.onThinkingLevelChanged(frame);
        return;
      case 'config_update':
        this.onConfigUpdate(frame);
        return;
      case 'session_info_update':
        this.onSessionInfoUpdate(frame);
        return;
      case 'subagent_lifecycle':
      case 'subagent_progress':
      case 'subagent_event':
        this.onSubagentFrame(type, frame);
        return;
      case 'queue_update':
        this.onQueueUpdate(frame);
        return;
      case 'goal_updated':
        this.onGoalUpdated(frame);
        return;
      case 'todo_reminder':
        this.onTodoReminder(frame);
        return;
      case 'available_commands_update':
        if (Array.isArray(frame.commands)) this.emitCommands(frame.commands);
        return;
      case 'command_output':
        this.onCommandOutput(frame);
        return;
      case 'notice':
        this.onNotice(frame);
        return;
      case 'extension_error':
        this.onExtensionError(frame);
        return;
      case 'rpc_frame_error':
        this.onRpcFrameError(frame);
        return;
      case 'response':
        // 无主 response（首个已兑现请求、第二个成为事件）：被拒 prompt 的双 response
        // 形态即此。**不以它判回合结局**（终局信号是 prompt_result），只留诊断痕。
        log.debug('engine.omp', 'unmatched response frame', {
          command: str(frame.command),
          success: frame.success,
        });
        return;
      case 'ready':
      case 'rpc_chunk':
        return;
      case 'auto_retry_start':
        this.onAutoRetryStart(frame);
        return;
      case 'auto_retry_end':
        this.onAutoRetryEnd(frame);
        return;
      default:
        if (DEFERRED_FRAMES.has(type)) return;
        ompAudit('unknown-event', `frame:${type}`, frame);
        return;
    }
  }

  // ---- 文本 / 思考

  /**
   * 宿主 prompt 已结算且没有在途回合时，迟到的消息/工具帧一律丢弃。
   *
   * 没有这道闸门，`ensureTurn(false)` 会为迟到帧新开一个「幽灵回合」并照常 emit
   * turn.started/text.delta —— 取消/收尾后的上一回合残留帧会污染下一次会话视图。
   * 新回合的合法入口只有 `agent_start`（它自己开回合）；本闸门不拦它。
   */
  private dropLateAfterSettle(type: string): boolean {
    if (!this.promptSettled || this.activeTurn !== undefined) return false;
    ompAudit('protocol-mismatch', 'frame-after-settle', { frameType: type });
    return true;
  }

  private onMessageFrame(frame: OmpFrame): void {
    const event = isRecord(frame.assistantMessageEvent) ? frame.assistantMessageEvent : undefined;
    if (!event) return;
    const eventType = str(event.type);
    const delta = str(event.delta);
    if (delta === undefined) return;
    const turn = this.ensureTurn(false);
    // 帧顶层 messageId（message_start/update 共享同一 id）：自动重试重新生成时
    // 引擎换新 id，渲染层据此切段，避免半截失败文本与重试正文粘连（P1.2）。
    const messageId = str(frame.messageId);
    if (messageId !== undefined) this.currentMessageId = messageId;
    this.toolPlaceholders.push(turn, eventType, this.currentMessageId, delta);
  }

  /** 当前 assistant 消息的引擎 messageId（重试换 id 时更新；用于切段判据）。 */
  private currentMessageId: string | undefined;
  private readonly toolPlaceholders = new OmpToolPlaceholderFilter({
    emit: (event) => this.emit(event),
    accumulateText: (text) => this.accumulateTurnText(text),
  });

  private accumulateTurnText(text: string): void {
    // 8KB 头截断缓冲（错误签名检测）+ 64KB 尾沿缓冲（工具调用回执 dump 判尾），
    // 与旧 omp 同口径；收尾时用于「致命失败当正文」的改判（红线 9）。
    if (this.turnTextBuffer.length < 8 * 1024) this.turnTextBuffer = (this.turnTextBuffer + text).slice(0, 8 * 1024);
    this.turnTextTail = (this.turnTextTail + text).slice(-64 * 1024);
    this.turnTextSinceTool = (this.turnTextSinceTool + text).slice(-TEXT_SINCE_TOOL_CAP);
  }

  private onMessageEnd(frame: OmpFrame): void {
    const message = isRecord(frame.message) ? frame.message : undefined;
    if (!message) return;
    if (message.role === 'custom') {
      this.onCustomMessage(message);
      return;
    }
    if (message.role !== 'assistant') return;
    this.toolPlaceholders.end(this.turnId, message);
    this.promoteNarration(this.turnId, str(frame.messageId), message);
    this.accountUsage(message);
    void this.refreshContextUsage(undefined);
    // 实时帧是 `errorId` 的唯一来源（prompt_result / get_messages 事后都不含）——
    // 从实时帧捕获位掩码判据（语言无关，红线 9）。
    const stopReason = str(message.stopReason);
    if (stopReason === 'error' || num(message.errorStatus) !== undefined) {
      const errorId = num(message.errorId);
      this.turnFailure = {
        message: str(message.errorMessage) ?? L('上游生成失败', 'Upstream generation failed'),
        code: errorId !== undefined ? `omp-errorId-${errorId}` : 'omp-message-error',
        status: num(message.errorStatus),
      };
    }
  }

  /**
   * 把「写给用户的正文」从思考段里改判出来（omp `ThinkingContent.narration`）。
   *
   * Claude Opus 5.5 在工具调用之间写给用户的答复，Anthropic 以 signed thinking 块
   * 返回（签名头 kind=`narration`），wire 上带 `narration: true` 且注明「当正文显示」。
   * **流式期宿主拿不到该标志**：`set_event_filter{messageUpdates:"delta"}` 会剥掉
   * `assistantMessageEvent.partial`（omp `rpc-session-events.withoutPartial`），只有
   * `message_end` 的完整 `message.content` 带 —— 故在这里按块下发改判事件；不改判
   * 的话，答复会折进「思考」块，回合结束后从正文里消失。
   *
   * **倒序**遍历：相邻多个 narration 块在流里已拼进同一思考段，倒序让每个块各自
   * 命中该段的后缀并依次切开，最终正文顺序仍与内容数组一致。
   * 不带 `narration` 的思考块一律不动（推理保持折叠）。
   */
  private promoteNarration(turnId: number, messageId: string | undefined, message: Record<string, unknown>): void {
    const content = message.content;
    if (!Array.isArray(content)) return;
    for (let i = content.length - 1; i >= 0; i--) {
      const block = content[i];
      if (!isRecord(block) || block.type !== 'thinking' || block.narration !== true) continue;
      const text = str(block.thinking);
      if (text === undefined) continue;
      this.emit({
        type: 'thinking.promote',
        turnId,
        text,
        ...(messageId !== undefined ? { messageId } : {}),
      });
    }
  }

  /**
   * `role:"custom"` 注入消息。与子代理相关的一类 = **异步结果投递信封**
   * （`customType:"async-result"`，32 报告 §23.7 实测形态）：
   *
   * ```
   * <system-notice>
   * Background job <id> has completed. …
   * <task-result id="<id>" agent="task" status="completed|cancelled" duration="…">
   * <meta … />
   * <output>…结果正文…</output>
   * </task-result>
   * </system-notice>
   * ```
   *
   * **匹配键是 `id`**（不是 `agent`/`label`）—— 这正是 omp 侧的已知坑（14 号 §二.b）。
   * 信封既是「结果落点」（`content.text`）也是「后台作业终态」的权威来源（`details.jobs`）。
   * skill 正文（`customType:"skill-prompt"`）属 P3/P5 的呈现面，本层不动。
   */
  private onCustomMessage(message: Record<string, unknown>): void {
    if (str(message.customType) !== 'async-result') return;
    const content = str(message.content);
    const results = content ? parseTaskResultEnvelopes(content) : [];
    const resultById = new Map(results.map((r) => [r.id, r] as const));
    const messageTs = num(message.timestamp);
    for (const r of results) {
      const view = this.findViewByEngineId(r.id);
      if (!view) {
        ompAudit(
          'protocol-mismatch',
          this.ambiguousIds.has(r.id) ? 'subagent-result-ambiguous' : 'task-result-unknown-id',
          { id: r.id },
        );
        continue;
      }
      // 同名派发复用（模型自选 name 可重复）：投递信封可能晚于新一轮 `started` 才到。
      // 信封时间戳早于当前视图的派发时刻 = 上一轮的结果 —— 绝不能把旧结果/旧终态
      // 盖到新任务与新卡上（rail 会被错误结算成 completed）。
      if (messageTs !== undefined && view.startedAt !== undefined && messageTs < view.startedAt) {
        ompAudit('protocol-mismatch', 'stale-async-result', {
          id: r.id,
          messageTs,
          startedAt: view.startedAt,
        });
        continue;
      }
      // duration + 近期 run 台账守卫（同名再派发后旧结果在新 started 之后迟到的场景）。
      if (this.isStaleEnvelope(view, messageTs, r.durationMs)) continue;
      const toolStatus: ToolCallStatus =
        r.status === 'failed' ? 'failed' : r.status === 'cancelled' || r.status === 'aborted' ? 'canceled' : 'completed';
      if (r.output !== undefined) {
        this.applySubagentResult(view, r.output, {
          status: r.status,
          receivedAt: messageTs,
          durationMs: r.durationMs,
          source: r.source,
        });
      } else {
        view.terminated = true;
        view.stream.close();
        this.emitSubagentCard(view, {
          status: toolStatus,
          background: false,
          receipt: false,
          ...(r.abortReason !== undefined ? { text: r.abortReason } : {}),
        });
      }
      // 投递信封也是子代理后台任务的权威终态（lifecycle 帧丢失时的兜底）；
      // 未上报过 rail 的任务由 settle 自带归属检查空转。
      this.settleSubagentBackgroundTask(view, r.status, {
        ...(r.abortReason !== undefined ? { error: r.abortReason } : {}),
      });
      // 投递信封同时是后台作业的**权威终态**（`details.jobs[].jobId`）→ 出账。
      this.settleBackgroundJob(this.asyncTaskId(r.id), 'task');
    }
    // 自定义消息的 details.jobs[] 也可能带 resultText/resolvedModel（async-result 投递）。
    this.applyJobSnapshots(message);
    const details = isRecord(message.details) ? message.details : undefined;
    if (details && Array.isArray(details.jobs)) {
      for (const job of details.jobs) {
        if (isRecord(job)) {
          const jobId = str(job.jobId) ?? str(job.id);
          if (jobId && !this.findViewByEngineId(jobId)) {
            const type = str(job.type);
            this.settleBackgroundJob(this.asyncTaskId(jobId), type);
            // 投递信封的 `details.jobs[]` **不带 status**（真机实测只有
            // jobId/type/label/durationMs），只有 `<task-result>` 块才有成功/失败判据。
            // 没有 status 证据就**不得默认 completed** —— 把回执当终态会让实际失败/
            // 被取消的作业在 rail 上显示「已完成」。保持 running，由 session_settled
            // 如实标 lost（结果未知）。
            const evidence = resultById.get(jobId)?.status ?? str(job.status);
            if (evidence !== undefined) this.settleAsyncBackgroundTask(jobId, evidence);
          }
        }
      }
    }
    this.harvestSubagentUsage();
  }

  private accountUsage(message: Record<string, unknown>): void {
    const usage = isRecord(message.usage) ? message.usage : undefined;
    if (!usage) return;
    const provider = str(message.provider);
    const model = str(message.model);
    const modelKey = provider && model ? `${provider}/${model}` : model;
    // 逐消息 usage = 逐 API 调用增量（**禁差分**）；三桶互斥交共享件相加 + 归一。
    // 按 `provider/model` 分账（引擎侧不提供 byModel，唯一可行路径 = CS 自聚逐消息）。
    this.turnUsage.addRaw(
      {
        input: num(usage.input),
        cacheRead: num(usage.cacheRead),
        cacheWrite: num(usage.cacheWrite),
        output: num(usage.output),
      },
      { calls: 1, ...(modelKey ? { model: modelKey } : {}) },
    );
  }

  // ---- 工具卡

  /** toolCallId → 已定标题（intent / 首个非空结果首行）。**一旦定下不再覆盖**：
   *  批量 task 的 partial 文本是**轮转的**「Running agent X...」（一个 task 调用派发
   *  多个子代理时逐个子代理推进），逐帧覆盖会让卡头在多个名字之间闪动
   *  （2026-10-17 用户实测：RootCauseSweep ↔ PredicateAttack 快速切换）。
   *  卡标题的真源是 tool_execution_start 的 `intent`（引擎在调用发起时给出，稳定）。 */
  private readonly toolTitles = new Map<string, string>();

  /** 本次工具卡要带的标题：已定过 → undefined（不覆盖折叠层里的现值）；
   *  未定 → 取候选首行并记住（intent 优先，其次首个非空 partial/结果首行）。 */
  private takeToolTitle(toolCallId: string, candidate: string | undefined): string | undefined {
    if (this.toolTitles.has(toolCallId)) return undefined;
    const title = candidate?.split('\n', 1)[0]?.trim();
    if (!title) return undefined;
    this.toolTitles.set(toolCallId, title);
    return title;
  }

  /** 记录一次真实工具调用（任意生命周期帧都可作为首次证据）：伪转录判据只看
   *  「最后一次真实调用之后」的正文，首次见到该 id 即清空判据缓冲。 */
  private noteRealToolCall(toolCallId: string): void {
    if (!toolCallId || this.turnToolCallIds.has(toolCallId)) return;
    this.turnToolCallIds.add(toolCallId);
    this.turnTextSinceTool = '';
  }

  private onToolStart(frame: OmpFrame): void {
    const toolCallId = str(frame.toolCallId);
    if (!toolCallId) return;
    this.toolPlaceholders.discardPending();
    this.noteRealToolCall(toolCallId);
    const turn = this.ensureTurn(false);
    this.turnWatchdog.holdTool(toolCallId);
    const toolName = str(frame.toolName) ?? '';
    const args = isRecord(frame.args) ? frame.args : undefined;
    const intent = str(frame.intent);
    const content = buildToolContent(toolCardContentFor(toolName, args, intent) ?? {});
    // N>1 批量 task：拆成每成员一张卡（父派发卡抑制）。start 即发 receipt 卡，
    // 保证「派发时刻卡面可识别」（契约 199）；ack/lifecycle 到达后升级为运行态。
    if (toolName === 'task') {
      const members = this.dispatchMembersFromArgs(args);
      if (members.length > 1) {
        this.batchTaskParents.add(toolCallId);
        const cardIds: string[] = [];
        members.forEach((member, index) => {
          const view = this.ensureSplitView(toolCallId, index, member);
          cardIds.push(view.cardId);
          this.emitSubagentCard(view, { status: 'in_progress', background: false, receipt: true });
        });
        this.batchTaskMembers.set(toolCallId, cardIds);
        // 父派发不建卡：`emitToolCard` 对批量父 id 直接返回，registry 里也不留卡
        //（否则要等 dispose 才释放）。
        return;
      }
    }
    // read 的主体是 `args.path`（引擎把行区间编码在 path 里：`src/foo.ts:204-397`）。
    // intent 常只有「Read ...」的人类描述，同文件不同区间会显示成同一行；path 是唯一
    // 能区分两次读取的权威来源。其余工具仍以 intent 优先（稳定、可读）。
    const readPath = toolName === 'read' ? str(args?.path) : undefined;
    const title = readPath ?? this.takeToolTitle(toolCallId, intent);
    if (readPath) this.toolTitles.set(toolCallId, readPath);
    this.emitToolCard(turn, toolCallId, toolName, args, {
      ...(title !== undefined ? { title } : {}),
      status: 'in_progress',
      ...(content !== undefined ? { content } : {}),
    });
  }

  private onToolUpdate(frame: OmpFrame): void {
    const toolCallId = str(frame.toolCallId);
    if (!toolCallId) return;
    this.noteRealToolCall(toolCallId);
    const toolName = str(frame.toolName) ?? '';
    const text = resultText(frame.partialResult);
    if (text !== undefined) this.scanToolResultText(toolCallId, toolName, text, 'update');
    const title = this.takeToolTitle(toolCallId, text);
    // 卡标题只在「本次新定」时下发；rail 标题要的是**当前已定**标题（intent 优先）。
    const railTitle = this.toolTitles.get(toolCallId) ?? title;
    this.observeAsyncJob(frame.partialResult, {
      toolCallId,
      toolName,
      ...(railTitle !== undefined ? { title: railTitle } : {}),
    });
    const turn = this.ensureTurn(false);
    const content = text !== undefined ? buildToolContent({ text }) : undefined;
    this.emitToolCard(turn, toolCallId, toolName, undefined, {
      ...(title !== undefined ? { title } : {}),
      status: 'in_progress',
      ...(content !== undefined ? { content } : {}),
    });
  }

  private onToolEnd(frame: OmpFrame): void {
    const toolCallId = str(frame.toolCallId);
    if (!toolCallId) return;
    this.noteRealToolCall(toolCallId);
    // 在途工具出账必须无条件（红线 2 的让位预算泄漏防护）。
    this.turnWatchdog.releaseTool(toolCallId);
    const toolName = str(frame.toolName) ?? '';
    const text = resultText(frame.result);
    const locations = toolResultLocationsFor(toolName, frame.result) ?? resolvedToolLocationsFor(toolName, frame.result);
    if (text !== undefined) this.scanToolResultText(toolCallId, toolName, text, 'end');
    // wait/jobs/read agent:// 的 details.jobs[] / results[]：按 id 回填结果/模型
    //（只回填，不结算 rail —— 419/363）。
    this.applyJobSnapshots(frame.result);
    const title = this.takeToolTitle(toolCallId, text);
    const railTitle = this.toolTitles.get(toolCallId) ?? title;
    this.observeAsyncJob(frame.result, {
      toolCallId,
      toolName,
      ...(railTitle !== undefined ? { title: railTitle } : {}),
    });
    // N>1 批量 task 的父卡抑制：ack 的 details.progress[] 确认成员并升级 receipt 卡；
    // 父派发本身不建卡（用户裁定：正文只显示子代理卡）。
    if (this.batchTaskParents.has(toolCallId)) {
      // 父派发卡不建卡（`emitToolCard` 抑制），registry 里也不留卡，无需出账。
      this.syncBatchMembersFromAck(toolCallId, frame);
      this.toolTitles.delete(toolCallId);
      this.resultScanLens.delete(`${toolCallId}:update`);
      this.resultScanLens.delete(`${toolCallId}:end`);
      return;
    }
    const turn = this.ensureTurn(false);
    // 后台派发的 task 卡**不收终态**（契约 199：有真终态事件的通道打 `background:true`
    // 并保持 in_progress，由 `subagent_lifecycle` 终态收卡）—— RPC 的 task 工具在
    // detached 派发下立刻返回**回执**（"Spawned agent … Results auto-deliver"），
    // 若就此收敛为 completed，子代理过程流与结果会挂在一张已灰的卡上。
    const detached = str(asyncJobOf(frame.result)?.state) === 'running';
    const isLoading = detached && toolName === 'task';
    const status: ToolCallStatus = frame.isError === true ? 'failed' : isLoading ? 'in_progress' : 'completed';
    // 终态只给本帧补丁（文本 / background / receipt / locations）；开卡结构（diff /
    // command / taskPrompt）由 `emitToolCard` 里的 registry settle 逐键合并保留，绝不
    // 从零重建。
    const content = buildToolContent(
      isLoading
        ? { ...(text !== undefined ? { text } : {}), background: true, receipt: true }
        : text !== undefined
          ? { text }
          : {},
    );
    this.emitToolCard(turn, toolCallId, toolName, undefined, {
      ...(title !== undefined ? { title } : {}),
      status,
      ...(content !== undefined ? { content } : {}),
      ...(locations !== undefined ? { locations } : {}),
    });
    // 卡已收口：标题账本按 toolCallId 释放（长会话不随工具调用数增长）。
    this.toolTitles.delete(toolCallId);
    this.resultScanLens.delete(`${toolCallId}:update`);
    this.resultScanLens.delete(`${toolCallId}:end`);
  }

  /** 工具文本里的 `<task-result>` 信封回填。onToolUpdate 只对 wait/jobs/read agent://
   *  或文本增长时扫（防 O(n²)）；onToolEnd 全扫（includes 早退）。 */
  private scanToolResultText(
    toolCallId: string,
    toolName: string,
    text: string,
    kind: 'update' | 'end',
  ): void {
    if (!text.includes('<task-result')) return;
    if (kind === 'update') {
      const title = this.toolTitles.get(toolCallId) ?? '';
      const relevant =
        toolName === 'wait' ||
        toolName === 'jobs' ||
        (toolName === 'read' && title.includes('agent://'));
      const key = `${toolCallId}:update`;
      const prev = this.resultScanLens.get(key) ?? 0;
      if (!relevant && text.length <= prev) return;
      this.resultScanLens.set(key, text.length);
    }
    this.backfillSubagentResults(text, Date.now());
  }

  /** wait/jobs/read 的 details.jobs[] / details.results[] → 按 id 回填结果/模型。
   *  只回填，不结算 rail（契约 419/363）。 */
  private applyJobSnapshots(envelope: unknown): void {
    if (!isRecord(envelope)) return;
    const details = isRecord(envelope.details) ? envelope.details : undefined;
    if (!details) return;
    const receivedAt = Date.now();
    for (const key of ['jobs', 'results'] as const) {
      const list = details[key];
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        if (!isRecord(entry)) continue;
        const id = str(entry.id) ?? str(entry.jobId);
        if (!id) continue;
        const view = this.findViewByEngineId(id);
        if (!view) continue;
        this.applySubagentJobResult(view, entry, receivedAt);
      }
    }
  }

  /** N>1 批量 task 的 ack：`details.progress[]` 确认成员并升级 receipt 卡。 */
  private syncBatchMembersFromAck(toolCallId: string, frame: OmpFrame): void {
    const result = isRecord(frame.result) ? frame.result : undefined;
    const details = result && isRecord(result.details) ? result.details : undefined;
    const progressList = details && Array.isArray(details.progress) ? details.progress : undefined;
    const asyncRunning = str(asyncJobOf(frame.result)?.state) === 'running';
    const cardIds = this.batchTaskMembers.get(toolCallId) ?? [];
    if (progressList && progressList.length > 0) {
      progressList.forEach((entry, fallbackIndex) => {
        if (!isRecord(entry)) return;
        const index = num(entry.index) ?? fallbackIndex;
        const id = str(entry.id) ?? str(entry.name) ?? `slot:${index}`;
        const captured = captureTaskPrompt(entry.task) ?? captureTaskPrompt(entry.assignment);
        let view = this.subagents.get(this.splitCardId(toolCallId, index));
        if (!view) {
          view = this.ensureSplitView(toolCallId, index, {
            id,
            ...(str(entry.agent) !== undefined ? { agent: str(entry.agent)! } : {}),
            ...(captured !== undefined ? { taskPrompt: captured.taskPrompt } : {}),
          });
        } else {
          if (view.terminated) {
            view._emitSig = undefined;
            view.lineLockedToEngine = undefined;
          }
          this.setViewId(view, id);
          const agent = str(entry.agent);
          if (agent !== undefined && (view.agentType === undefined || view.agentType === 'task')) {
            view.agentType = agent;
          }
          if (view.taskPrompt === undefined && captured !== undefined) {
            view.taskPrompt = captured.taskPrompt;
            view.taskPromptTruncated = captured.taskPromptTruncated;
          }
        }
        if (!cardIds.includes(view.cardId)) cardIds.push(view.cardId);
        view.confirmed = true;
        if (asyncRunning) view.detached = true;
        const tokens = num(entry.tokens);
        const durationMs = num(entry.durationMs);
        const toolCount = num(entry.toolCount);
        if (tokens !== undefined || durationMs !== undefined || toolCount !== undefined) {
          view.stats = {
            ...(tokens !== undefined ? { totalTokens: tokens } : {}),
            ...(durationMs !== undefined ? { totalDurationMs: durationMs } : {}),
            ...(toolCount !== undefined ? { totalToolUseCount: toolCount } : {}),
          };
        }
        const model = str(entry.resolvedModel) ?? str(entry.resolvedModelIdentity);
        if (model !== undefined) {
          view.model = model;
          view.modelSource = 'engine';
        }
        const entryStatus = str(entry.status);
        const toolStatus: ToolCallStatus =
          entryStatus === 'failed'
            ? 'failed'
            : entryStatus === 'aborted' || entryStatus === 'cancelled' || entryStatus === 'canceled'
              ? 'canceled'
              : entryStatus === 'completed'
                ? 'completed'
                : 'in_progress';
        // 逐成员终态（failed/aborted/completed）是引擎证据：立即收卡；rail 仍由
        // lifecycle / async-result / settleLost 结算（ack 终态可能被 lifecycle 纠正，
        // 提前结算会让注册表终态粘滞与卡面不一致）。
        if (toolStatus !== 'in_progress') {
          view.terminated = true;
          view.stream.close();
          const now = Date.now();
          this.recordRecentRun(
            view.id,
            view.startedAt ?? now,
            view.stats?.totalDurationMs !== undefined
              ? (view.startedAt ?? now) + view.stats.totalDurationMs
              : now,
          );
        }
        this.emitSubagentCard(view, {
          status: toolStatus,
          background: toolStatus === 'in_progress' && view.detached === true,
          receipt: false,
        });
      });
    } else if (frame.isError !== true) {
      // ack 既无 error 也无 progress：receipt 卡保留为「已派发」诚实态；审计以便观测。
      ompAudit('protocol-mismatch', 'batch-ack-without-progress', { toolCallId });
    }
    this.batchTaskMembers.set(toolCallId, cardIds);
    if (frame.isError === true) {
      const errorText = resultText(frame.result);
      for (const cardId of cardIds) {
        const view = this.subagents.get(cardId);
        if (!view || view.confirmed || view.terminated) continue;
        view.terminated = true;
        view.stream.close();
        this.emitSubagentCard(view, {
          status: 'failed',
          background: false,
          receipt: false,
          ...(errorText !== undefined ? { text: errorText } : {}),
        });
      }
    }
  }

  /**
   * 工具结果里的**后台任务信号**。RPC 实测形态：
   *   · `details.async = {state, jobId, type}`（bash 派发回执 / task 派发回执）；
   *   · `details.jobs[]` / `details.cancelled[]`（`wait`/`jobs`/`cancel` 工具的
   *     **带内终态快照** —— bash/eval 的完成回执 details 会被引擎丢弃，这是模型在
   *     同回合内消费后台结果时唯一可得的终态通道，与 ACP 适配器同口径）。
   *
   * 接 `backgroundLedger`（共享件，红线 11）：
   *   · `state === 'running'` → 登记（key 幂等，重复 update 帧不会重复计数）；
   *   · `state` 为其他值（`completed` / `cancelled` /…）→ `settle({key, onUnderflow:'ignore'})`。
   * **只向「少计」方向容错**：拿不到结构性状态就不登记；结算按 key，未登记时整体空转，
   * 绝不凭空 +1（红线 2）。
   */
  private observeAsyncJob(
    envelope: unknown,
    ctx: { toolCallId?: string; toolName?: string; title?: string } = {},
  ): void {
    const async = asyncJobOf(envelope);
    if (async) {
      const jobId = str(async.jobId);
      if (jobId) {
        const state = str(async.state);
        const type = str(async.type);
        if (state === 'running') {
          // 账本 key 用带代际的 rail taskId：登记进 `bgKeys` 后，`settleBackgroundJobs`
          //（agent_end{isTerminal} / session_settled 的权威清账口）才能整批出清；
          // 旧实现直接 `bgLedger.register(jobId)` 漏了 key，bash 作业永远出不了账。
          this.registerBackgroundJob(this.asyncTaskId(jobId), type);
          // `type:'task'` 的后台作业 = 子代理（由 subagent 帧建/收 rail 任务，这里不另建）。
          // 其它 type（bash/eval）是独立作业 → rail 上报（kind: bash→shell，其余 job）。
          if (type !== undefined) {
            this.ensureAsyncBackgroundTask(jobId, type, {
              ...(ctx.toolCallId !== undefined ? { toolCallId: ctx.toolCallId } : {}),
              ...(ctx.title !== undefined ? { title: ctx.title } : {}),
            });
          }
        } else {
          this.settleBackgroundJob(this.asyncTaskId(jobId), type);
          // 只结算**上报过**的异步作业；type:'task' 从未上报（settle 自带归属检查）。
          this.settleAsyncBackgroundTask(jobId, state);
        }
      }
    }
    // `details.jobs` / `details.cancelled` 与 `details.async` 可以同时缺席/出现，
    // 不能因 `async` 缺席就提前 return（wait/jobs 结果只有 jobs[]）。
    this.settleAsyncJobSnapshots(envelope);
  }

  /** `wait`/`jobs`/`cancel` 结果快照里的带内终态（`details.jobs[]` / `details.cancelled[]`）。
   *  `task` 型作业不走此路：批量派发的主 spawn 先收不代表整批收齐，批终态由聚合回执
   *  与子代理帧裁决（与 ACP `sniffBackgroundSettle` 同口径）。 */
  private settleAsyncJobSnapshots(envelope: unknown): void {
    if (!isRecord(envelope)) return;
    const details = isRecord(envelope.details) ? envelope.details : undefined;
    if (!details) return;
    const jobs = details.jobs;
    if (Array.isArray(jobs)) {
      for (const job of jobs) {
        if (!isRecord(job)) continue;
        const id = str(job.id);
        if (!id) continue;
        const type = str(job.type);
        if (type === 'task' || this.findViewByEngineId(id)) continue;
        const status = str(job.status);
        if (status === undefined || status === 'running') continue;
        this.settleBackgroundJob(this.asyncTaskId(id), type);
        this.settleAsyncBackgroundTask(id, status);
      }
    }
    const cancelled = details.cancelled;
    if (Array.isArray(cancelled)) {
      for (const item of cancelled) {
        if (!isRecord(item)) continue;
        const id = str(item.id);
        if (!id || this.findViewByEngineId(id)) continue;
        this.settleBackgroundJob(this.asyncTaskId(id), 'cancelled');
        this.settleAsyncBackgroundTask(id, str(item.status) ?? 'cancelled');
      }
    }
  }

  /** 异步作业的 rail taskId（带进程代际；见 `asyncBackgroundTaskId`）。 */
  private asyncTaskId(jobId: string): string {
    return asyncBackgroundTaskId(this.spawnGen, jobId);
  }

  /** 子代理的 rail taskId。普通路径带父 task 调用身份（见 `subagentBackgroundTaskId`）；
   *  拆卡路径用**槽位稳定身份** `subagent:<parent>:<slot>` —— 引擎 id 会在 ack/lifecycle
   *  到达时覆盖，若 rail 用可变 id 会在 id 变更后重复注册、旧任务永久 running。 */
  private subagentTaskId(view: SubagentView): string {
    return view.splitCard
      ? `subagent:${view.parentToolCallId ?? 'unknown'}:${view.slotIndex ?? 0}`
      : subagentBackgroundTaskId(view);
  }

  /** 登记一个后台账 key（幂等：账本按 key 去重，重复帧不会重复计数）。 */
  private registerBackgroundJob(key: string, title?: string): void {
    if (this.bgLedger.isAlive(key)) return;
    if (this.bgLedger.register(key, title !== undefined ? { title } : undefined)) this.bgKeys.add(key);
  }

  /**
   * 登记 `agent_end{awaitingAsyncWork}` 的**合成 key**，并武装绝对生命周期上界定时器。
   *
   * 与普通作业 key 的区别：作业 key（`details.async.jobId`）有逐作业的 `state` 终态帧可锚定，
   * 合成 key 只有「整批出清」一个减记源（`agent_end{isTerminal}` / `session_settled`）——
   * 该信号一旦丢失就是「只增不减」，故必须自带超时上界（红线 2）。
   */
  private registerAsyncWork(): void {
    this.registerBackgroundJob(`rpc:async:${this.asyncGen}`);
    if (this.asyncWorkCeilingTimer) return;
    if (ASYNC_WORK_CEILING_MS <= 0) return;
    this.asyncWorkCeilingTimer = setTimeout(() => {
      this.asyncWorkCeilingTimer = undefined;
      if (this.bgLedger.alive === 0) return;
      // 到点兜底：终态信号未到（引擎静默 / 半死）→ 收账，只向「少计」容错。
      log.warn('engine.omp', 'async work ceiling reached — settled synthetic background key', {
        asyncGen: this.asyncGen,
      });
      ompAudit('protocol-mismatch', 'async-work-ceiling', { asyncGen: this.asyncGen });
      this.settleBackgroundJobs();
    }, ASYNC_WORK_CEILING_MS);
    this.asyncWorkCeilingTimer.unref?.();
  }

  /** 按 key 出账（未登记则整体空转，绝不凭空 −1）。 */
  private settleBackgroundJob(key: string, title?: string): void {
    this.bgKeys.delete(key);
    this.bgLedger.settle({ key, onUnderflow: 'ignore', ...(title !== undefined ? { title } : {}) });
  }

  /**
   * 引擎自报的权威完结信号：把登记中的后台账出清（计数器归零并广播快照）。
   *
   * `keepLiveAsyncJobs`（`agent_end{isTerminal}` 专用）：wire 上 `isTerminal` 的语义是
   * 「没有 continuation / async delivery」，**不等于「后台作业已结束」** —— 模型在主回合
   * 内 `wait` 过后台作业、omp 认为没有更多注入时同样会 isTerminal，而作业本身可能仍在
   * 跑（rail 上仍挂着 `bgAsyncTaskIds`）。这种 key 必须保留，否则 rail 显示「后台任务在
   * 跑」、`bg` 计数却归零，placeholder / 看板 / 侧栏全部显示「已空闲」（2026-11-02 实测：
   * 后台 `npm run typecheck` 仍在跑，主回合收尾后输入框不再提示「后台任务运行中」）。
   * 其终态仍由 `details.async.state` / `details.jobs[]` / `session_settled` 结算。
   */
  private settleBackgroundJobs(opts?: { keepLiveAsyncJobs?: boolean }): void {
    this.clearAsyncWorkCeiling();
    for (const key of [...this.bgKeys]) {
      // rail 上仍存活的异步作业：保留其账（key 与 rail taskId 同形，见 observeAsyncJob）。
      if (opts?.keepLiveAsyncJobs && this.bgAsyncTaskIds.has(key)) continue;
      this.settleBackgroundJob(key);
    }
    // 整批出清 = 一代异步工作结束：推进代级，让**下一轮** `agent_end{awaitingAsyncWork}`
    // 能用全新 key 重新登记（否则旧 key 的 tombstone 会永久吞掉后续所有 `register`）。
    this.asyncGen += 1;
  }

  /** 后台账本归零并广播 `background.status{change:'reset'}`（引擎进程更替 / 退出 / 销毁
   *  的自愈点，同 ACP 适配器 `resetBackgroundSniff`）。渲染层与主进程镜像只认这条事件，
   *  不发则「后台任务运行中」徽标与 `canSuspendAdapter` 会永久滞留。 */
  private resetBackgroundLedger(): void {
    this.clearAsyncWorkCeiling();
    this.bgKeys.clear();
    this.bgTaskSigs.clear();
    this.bgAsyncTaskIds.clear();
    this.asyncGen += 1;
    this.bgLedger.rollback();
  }

  /** 撤销合成 key 的上界定时器（整批出清 / dispose 时调用）。 */
  private clearAsyncWorkCeiling(): void {
    if (!this.asyncWorkCeilingTimer) return;
    clearTimeout(this.asyncWorkCeilingTimer);
    this.asyncWorkCeilingTimer = undefined;
  }

  /**
   * 工具卡的唯一发射口（tool_use 开卡 / 进度 / tool_result 终态）。
   *
   * 开卡/进度帧**保持本帧补丁形状**（`takeToolTitle` 已冻结标题，只在新定时下发；
   * 回吐整卡会把同一标题重复成后续帧的覆盖，也会让过程流正文翻倍）。
   * 终态帧按 omp 既有形态发**结构化整卡**：迁移前它由 `PendingToolCards` 把开卡
   * content/locations 补回来，现在由 registry `settle` 逐键合并 —— 开卡 diff /
   * command / taskPrompt / locations 一个不少，结构上不可能再被终态帧冲掉。
   */
  private emitToolCard(
    turnId: number,
    toolCallId: string,
    toolName: string,
    args: Record<string, unknown> | undefined,
    extra: { title?: string; status?: ToolCallStatus; content?: ToolCallContent; locations?: readonly string[] },
  ): void {
    // N>1 批量 task 的父派发卡抑制：正文只显示子代理卡（用户裁定方案 B）。
    if (this.batchTaskParents.has(toolCallId)) return;
    const isTask = toolName === 'task';
    const rawTitle = extra.title;
    // 标题清洗（命令卡的 title 常是整条命令行，可带引擎自加的 `cd …;` 前缀）。
    const cleaned =
      rawTitle !== undefined && rawTitle !== ''
        ? shellCommandTitle(rawTitle, { cwd: this.opts.cwd }) || rawTitle
        : undefined;
    let content = extra.content;
    if (isTask && args) {
      // 任务书来源：RPC `tool_execution_start.args` 是结构化超集 —— 单发 `args.task`，
      // 批量 `args.tasks[].task`（32 报告 §23：实测父会话 5 次派发**全部**走批量形态）。
      // 无需再从 `rawInput.name` 反推工具名（那正是 ACP 的坑，见 14 号 §二.b）。
      if (!content?.taskPrompt) {
        const captured = captureTaskPrompt(args.task) ?? captureTaskPrompt(batchTaskOf(args));
        if (captured) content = { ...(content ?? {}), ...captured };
      }
    }
    const toolKind = ompToolKind(toolName);
    // registry 归属开卡回合：后台/迟到帧可能落在后续回合，事件 turnId 仍用本帧回合。
    const existing = this.toolCards.get(toolCallId);
    const patch: ToolCardPatch = {
      ...(toolName ? { toolName } : {}),
      ...(toolKind !== undefined ? { toolKind } : {}),
      ...(cleaned !== undefined ? { title: cleaned } : {}),
      ...(extra.status !== undefined ? { status: extra.status } : {}),
      ...(content !== undefined ? { content } : {}),
      ...(extra.locations !== undefined ? { locations: extra.locations } : {}),
    };
    // 非终态（开卡 / 进度 / detached task 回执）：只合并状态，帧保持补丁形状。
    if (!isTerminal(extra.status)) {
      this.toolCards.upsert(toolCallId, existing?.turnId ?? turnId, patch);
      const card = buildToolCard(
        {
          turnId,
          toolCallId,
          ...(cleaned !== undefined ? { title: cleaned } : {}),
          toolKind,
          ...(toolName ? { toolName } : {}),
          ...(extra.status !== undefined ? { status: extra.status } : {}),
          ...(content !== undefined ? { content } : {}),
          ...(extra.locations !== undefined ? { locations: extra.locations } : {}),
        },
        { cwd: this.opts.cwd, settled: this.settledTools },
      );
      if (card) this.emit(card);
      return;
    }
    // 终态：未开卡（跨代/迟到/无 start 的结果帧）显式走 openAndSettle 单帧兜底，
    // 保持迁移前「终态帧可自成一卡」的行为，不因内核接入丢卡。
    const state: ToolCardState =
      existing === undefined
        ? this.toolCards.openAndSettle(toolCallId, turnId, patch)
        : this.toolCards.settle(toolCallId, existing.turnId, patch);
    const card = buildToolCard(toolCardFrameFromState(state, turnId), {
      cwd: this.opts.cwd,
      settled: this.settledTools,
    });
    if (card) this.emit(card);
  }

  // ---- 子代理

  /** 拆卡卡号：一次派发 N>1 时每个槽位一张卡（parent+slot 稳定，不用可变 engine id）。 */
  private splitCardId(parentToolCallId: string, slotIndex: number): string {
    return `subagent-card:${parentToolCallId}:${slotIndex}`;
  }

  /** 视图唯一键：普通路径 `cardId::engineId`（同卡多成员各自一条），拆卡路径 = cardId。 */
  private viewKeyFor(cardId: string, engineId: string, split: boolean): string {
    return split ? cardId : `${cardId}::${engineId}`;
  }

  /** 按 engine id 找视图；并发同 id（ambiguous）时拒绝（回填不认错卡）。 */
  private findViewByEngineId(id: string): SubagentView | undefined {
    if (this.ambiguousIds.has(id)) return undefined;
    const key = this.idIndex.get(id);
    return key !== undefined ? this.subagents.get(key) : undefined;
  }

  /** 设置视图的 engine id 并维护 idIndex。
   *  同名**顺序复用**（旧视图已 terminated）→ 驱逐旧映射、新派发接管；
   *  同名**并发**（旧视图仍在运行）→ ambiguousIds + 审计，id-only 回填拒绝。
   *  普通视图 id 应稳定；若变化，调用方必须保证 viewKey 同步重建（本函数会审计）。 */
  private setViewId(view: SubagentView, nextId: string): void {
    if (view.id === nextId) {
      const existingKey = this.idIndex.get(nextId);
      if (existingKey === undefined) {
        this.idIndex.set(nextId, view.viewKey);
      } else if (existingKey !== view.viewKey) {
        const conflict = this.subagents.get(existingKey);
        if (conflict && !conflict.terminated) {
          this.ambiguousIds.add(nextId);
          ompAudit('protocol-mismatch', 'subagent-id-ambiguous', {
            id: nextId,
            a: existingKey,
            b: view.viewKey,
          });
        } else {
          this.idIndex.set(nextId, view.viewKey);
          this.ambiguousIds.delete(nextId);
        }
      }
      return;
    }
    const oldId = view.id;
    if (this.idIndex.get(oldId) === view.viewKey) this.idIndex.delete(oldId);
    const conflictKey = this.idIndex.get(nextId);
    if (conflictKey !== undefined && conflictKey !== view.viewKey) {
      const conflict = this.subagents.get(conflictKey);
      if (conflict && !conflict.terminated) {
        this.ambiguousIds.add(nextId);
        ompAudit('protocol-mismatch', 'subagent-id-ambiguous', {
          id: nextId,
          a: conflictKey,
          b: view.viewKey,
        });
      } else {
        // 顺序复用：旧 run 已 terminated，驱逐旧映射，新派发接管。
        this.idIndex.delete(nextId);
        this.ambiguousIds.delete(nextId);
      }
    }
    view.id = nextId;
    this.idIndex.set(nextId, view.viewKey);
  }

  /** 记录同名子代理的近期 run（结果年龄守卫；每 id 最多 4 条）。 */
  private recordRecentRun(id: string, startedAt: number, completedAt?: number): void {
    const list = this.recentRuns.get(id) ?? [];
    list.push({ startedAt, ...(completedAt !== undefined ? { completedAt } : {}) });
    if (list.length > 4) list.splice(0, list.length - 4);
    this.recentRuns.set(id, list);
  }

  /** 拆卡重试/同名再派发：重置旧 run 的卡面状态，保留稳定身份与槽位。
   *  关键：`settledTools.delete(cardId)`，否则新 run 的 in_progress 会被旧终态守卫锁死。 */
  private rebuildView(view: SubagentView): void {
    const now = Date.now();
    const oldCompleted =
      view.stats?.totalDurationMs !== undefined
        ? (view.startedAt ?? now) + view.stats.totalDurationMs
        : now;
    if (view.startedAt !== undefined) this.recordRecentRun(view.id, view.startedAt, oldCompleted);
    this.settledTools.delete(view.cardId);
    view.stream.cancel();
    const ordinal = this.cardMemberSeq.get(view.cardId) ?? 0;
    this.cardMemberSeq.set(view.cardId, ordinal + 1);
    view.stream = new SubagentStream(
      { emit: (f) => this.onSubagentStream(view.viewKey, f) },
      { seqBase: ordinal * 1_000_000 },
    );
    view.startedAt = now;
    view.terminated = false;
    view.resultSettled = undefined;
    view.resultText = undefined;
    view.resultLen = 0;
    view.resultSource = undefined;
    view.confirmed = false;
    view.sessionFile = undefined;
    view.agentType = undefined;
    view.detached = undefined;
    view.stats = undefined;
    view.model = undefined;
    view.modelSource = undefined;
    view.line = '';
    view.lineLockedToEngine = undefined;
    view._emitSig = undefined;
    if (view.splitCard) view.runEpoch = (view.runEpoch ?? 1) + 1;
  }

  /** 结果年龄守卫：同名旧 run 的 completed 结果不得写进新卡。
   *  · 近期 run 台账：旧 run 已完成（completedAt <= 当前 startedAt）且时长匹配 → 旧结果；
   *  · 无台账时退化为 `receivedAt - durationMs`（500ms 帧/时钟容差），只向「少计」容错。 */
  private isStaleEnvelope(view: SubagentView, receivedAt?: number, durationMs?: number): boolean {
    const hasReceivedAt = receivedAt !== undefined;
    const at = receivedAt ?? Date.now();
    const startedAt = view.startedAt ?? 0;
    if (durationMs === undefined) {
      // 协议漂移：无 duration 时只做时间回退（交付时刻早于 run 起点才拒绝），并审计；
      // 不再整条丢弃 —— timestamp/duration 并非所有通道都必然存在，硬丢会吞掉合法结果。
      if (view.splitCard) {
        ompAudit('protocol-mismatch', 'stale-async-result-unbounded', { id: view.id });
      }
      return hasReceivedAt && at < startedAt;
    }
    if (view.splitCard && !hasReceivedAt) {
      // 拆卡无投递时间戳：只能靠 recentRuns + 时长比对；审计以便观测协议漂移。
      ompAudit('protocol-mismatch', 'stale-async-result-unbounded', { id: view.id });
    }
    // 旧 run 台账：拒绝「推算起点落在旧 run 区间内」或「时长与旧 run 相近、且当前 run
    // 的已流逝时间明显不是这个时长」的信封。
    //
    // **已知歧义（如实记录，不做假精度）**：`wait` 快照只给 `durationMs`，没有作业完成
    // 的绝对时刻 —— 「同名旧 run 的迟到结果」与「同名新 run 的延迟消费结果」在信号上
    // 不可区分（两者都是 elapsed ≫ duration 且 duration 与旧 run 相近）。本实现选择
    // **拒绝**（宁可让新卡如实收成「结果未知」，也绝不把旧结果写进新卡：写入错误结果
    // 是静默污染，且回填按长度去重后不可自愈）。prompt 投递（elapsed ≈ duration）的
    // 合法结果不受影响 —— 下面 `currentElapsed` 守卫正是为此存在。
    const inferredStart = at - durationMs;
    const currentElapsed = Math.max(0, at - startedAt);
    for (const run of this.recentRuns.get(view.id) ?? []) {
      if (run.completedAt === undefined || run.completedAt > startedAt) continue;
      const oldDuration = run.completedAt - run.startedAt;
      const overlapsOldRun = inferredStart >= run.startedAt && inferredStart <= run.completedAt;
      const sameLengthButElapsedMismatch =
        Math.abs(oldDuration - durationMs) <= 5_000 && Math.abs(currentElapsed - durationMs) > 5_000;
      if (overlapsOldRun || sameLengthButElapsedMismatch) {
        ompAudit('protocol-mismatch', 'stale-async-result', { id: view.id, durationMs });
        return true;
      }
    }
    // 拆卡即使没有 timestamp，也用 Date.now() 反推起点：当前 run 不可能在
    // startedAt + duration 之前完成，因此短旧 run 的迟到结果可被拒；普通路径保持
    // 旧行为（fixture/旧通道常无 timestamp，硬判会吞掉合法结果）。
    return (hasReceivedAt || view.splitCard === true) && at - durationMs < startedAt - 500;
  }

  /** 把一段子代理产物正文写回其卡（只许变长；回填命中即收卡面终态，不结算 rail）。 */
  private applySubagentResult(
    view: SubagentView,
    body: string,
    opts: {
      status?: string;
      receivedAt?: number;
      durationMs?: number;
      source?: 'output' | 'preview' | 'merge';
    } = {},
  ): boolean {
    const raw = body.trim();
    // stale 守卫必须先于空体分支：backfill 扫任意工具文本时，旧 run 的空终态信封
    // 也会走到这里；先收口会把新卡误标 canceled/failed。
    if (this.isStaleEnvelope(view, opts.receivedAt, opts.durationMs)) return false;
    if (!raw) {
      // 终态信封但无正文（空 <output>/<preview>、aborted 只剩壳）：仍必须收卡，
      // 否则卡会停在 in_progress 直到会话结算被标成 canceled（旧实现是无条件收口）。
      const status = opts.status !== undefined ? toolStatusFromEnvelope(opts.status) : undefined;
      if (status !== undefined) {
        view.confirmed = true;
        view.resultSettled = true;
        view.terminated = true;
        view.stream.close();
        this.emitSubagentCard(view, {
          status,
          background: false,
          receipt: false,
          transcript: [...view.stream.transcript],
        });
        return true;
      }
      return false;
    }
    if (raw.length <= view.resultLen) return false;
    view.confirmed = true;
    view.resultText = raw;
    view.resultLen = raw.length;
    view.resultSource = opts.source ?? 'output';
    view.resultSettled = true;
    view.terminated = true;
    view.stream.close();
    const status = toolStatusFromEnvelope(opts.status) ?? 'completed';
    this.emitSubagentCard(view, {
      status,
      background: false,
      receipt: false,
      transcript: [...view.stream.transcript],
    });
    return true;
  }

  /** wait/jobs 快照里的 task 作业 → 结果/模型回填。只回填，不结算 rail（419/363）。 */
  private applySubagentJobResult(view: SubagentView, job: Record<string, unknown>, receivedAt: number): void {
    const id = str(job.id) ?? str(job.jobId);
    if (!id || id !== view.id) return;
    const status = str(job.status);
    const durationMs = num(job.durationMs);
    if (status !== 'running') {
      const startedAt = view.startedAt ?? 0;
      if (durationMs === undefined) {
        // 无 duration：只做时间回退（job 到达早于 run 起点才拒绝），审计但不丢。
        if (receivedAt < startedAt) {
          ompAudit('protocol-mismatch', 'stale-job-result-unbounded', { id: view.id });
          return;
        }
      } else {
        // 同 `isStaleEnvelope`：区间重叠 ∨（时长相近 ∧ 已流逝明显不符）→ 旧 run 的结果。
        // 歧义不可消除（快照无绝对完成时刻），选择拒绝：错误结果写入是静默污染。
        const inferredStart = receivedAt - durationMs;
        const currentElapsed = Math.max(0, receivedAt - startedAt);
        for (const run of this.recentRuns.get(view.id) ?? []) {
          if (run.completedAt === undefined || run.completedAt > startedAt) continue;
          const oldDuration = run.completedAt - run.startedAt;
          const overlapsOldRun = inferredStart >= run.startedAt && inferredStart <= run.completedAt;
          const sameLengthButElapsedMismatch =
            Math.abs(oldDuration - durationMs) <= 5_000 && Math.abs(currentElapsed - durationMs) > 5_000;
          if (overlapsOldRun || sameLengthButElapsedMismatch) {
            ompAudit('protocol-mismatch', 'stale-job-result', { id: view.id, durationMs });
            return;
          }
        }
        if (receivedAt - durationMs < startedAt - 500) {
          ompAudit('protocol-mismatch', 'stale-job-result', { id: view.id, durationMs });
          return;
        }
      }
    }
    const model = str(job.resolvedModel) ?? str(job.resolvedModelIdentity);
    if (model) {
      view.model = model;
      view.modelSource = 'engine';
    }
    const text = str(job.resultText);
    if (text) {
      for (const env of parseTaskResultEnvelopes(text)) {
        if (env.id !== view.id) continue;
        this.applySubagentResult(view, env.output ?? '', {
          status: env.status,
          receivedAt,
          durationMs: env.durationMs ?? durationMs,
          source: env.source,
        });
      }
      return;
    }
    if (status === 'running') return;
    // 作业已终态但无正文：至少收口卡面（不伪造正文）。
    if (!view.terminated) {
      view.terminated = true;
      view.stream.close();
      this.emitSubagentCard(view, {
        status: toolStatusFromEnvelope(status) ?? 'completed',
        background: false,
        receipt: false,
        transcript: [...view.stream.transcript],
      });
    }
  }

  /** 扫任意工具文本里的 `<task-result>` 信封（wait / read agent:// / 后台注入）。 */
  private backfillSubagentResults(text: string, receivedAt: number): void {
    if (!text.includes('<task-result')) return;
    for (const env of parseTaskResultEnvelopes(text)) {
      const view = this.findViewByEngineId(env.id);
      if (!view) {
        if (!this.ambiguousIds.has(env.id)) {
          ompAudit('protocol-mismatch', 'task-result-unknown-id', { id: env.id });
        }
        continue;
      }
      // 空正文的终态信封也要走 apply（由内部空体分支收卡），不得跳过。
      this.applySubagentResult(view, env.output ?? '', {
        status: env.status,
        receivedAt,
        durationMs: env.durationMs,
        source: env.source,
      });
    }
  }

  /** `args.tasks[]` → 拆卡成员（id 先取 name，缺省用 slot:<i>，ack/lifecycle 再覆盖）。 */
  private dispatchMembersFromArgs(
    args: Record<string, unknown> | undefined,
  ): Array<{ id: string; title?: string; agent?: string; taskPrompt?: string }> {
    const tasks = args?.tasks;
    if (!Array.isArray(tasks) || tasks.length <= 1) return [];
    const out: Array<{ id: string; title?: string; agent?: string; taskPrompt?: string }> = [];
    tasks.forEach((entry, index) => {
      if (!isRecord(entry)) return;
      const name = str(entry.name);
      const id = name ?? str(entry.id) ?? `slot:${index}`;
      const agent = str(entry.agent);
      const taskPrompt = str(entry.task);
      out.push({
        id,
        ...(name ? { title: name } : {}),
        ...(agent ? { agent } : {}),
        ...(taskPrompt ? { taskPrompt } : {}),
      });
    });
    return out;
  }

  /** 取/建一个拆卡槽位视图（prebuild 时已建则复用）。 */
  private ensureSplitView(
    parentToolCallId: string,
    slotIndex: number,
    member: { id: string; title?: string; agent?: string; taskPrompt?: string },
  ): SubagentView {
    const cardId = this.splitCardId(parentToolCallId, slotIndex);
    const existing = this.subagents.get(cardId);
    if (existing) {
      if (existing.terminated) {
        // 槽位复用（ack 先于 lifecycle started）也是新 run：旧签名/旧行锁不得继承。
        existing._emitSig = undefined;
        existing.lineLockedToEngine = undefined;
      }
      if (existing.id !== member.id) this.setViewId(existing, member.id);
      if (existing.title === undefined && member.title !== undefined) existing.title = member.title;
      if (existing.agentType === undefined && member.agent !== undefined) existing.agentType = member.agent;
      if (existing.taskPrompt === undefined && member.taskPrompt !== undefined) {
        existing.taskPrompt = member.taskPrompt;
        existing.taskPromptTruncated = false;
      }
      return existing;
    }
    const turnId = this.activeTurn ? this.activeTurn.id : this.turnId;
    const ordinal = this.cardMemberSeq.get(cardId) ?? 0;
    this.cardMemberSeq.set(cardId, ordinal + 1);
    const view: SubagentView = {
      id: member.id,
      viewKey: cardId,
      cardId,
      splitCard: true,
      slotIndex,
      parentToolCallId,
      turnId,
      ...(member.title !== undefined ? { title: member.title } : {}),
      ...(member.agent !== undefined ? { agentType: member.agent } : {}),
      ...(member.taskPrompt !== undefined ? { taskPrompt: member.taskPrompt, taskPromptTruncated: false } : {}),
      startedAt: Date.now(),
      stream: new SubagentStream(
        { emit: (f) => this.onSubagentStream(cardId, f) },
        { seqBase: ordinal * 1_000_000 },
      ),
      line: '',
      confirmed: false,
      runEpoch: 1,
      resultLen: 0,
      terminated: false,
    };
    this.subagents.set(cardId, view);
    this.setViewId(view, member.id);
    return view;
  }

  /**
   * 子代理三档帧（`subagent_lifecycle` / `subagent_progress` / `subagent_event`）。
   *
   * 卡归属（契约 199「一次派发 = 一张卡」）：帧带 `parentToolCallId` → **归并**到发起它
   * 的 `task` 工具卡（同一 toolCallId）；拿不到父调用时才另开 `subagent:<id>` 卡。
   * **N>1 批量派发**（`args.tasks.length > 1`）走拆卡：每个槽位一张成员卡，
   * 槽位卡号 `subagent-card:<parent>:<slot>`，引擎 id 只作寻址/取消/rail 键。
   *
   * 终态二分：RPC 有**真终态事件**（`subagent_lifecycle` terminal + `agent_end{isTerminal}`
   * + `session_settled`）→ 运行期打 `background:true` 保持 in_progress，终态帧收卡
   * （绝不「永远转圈」；也绝不把无终态通道打 background）。
   */
  private onSubagentFrame(type: string, frame: OmpFrame): void {
    const payload = isRecord(frame.payload) ? frame.payload : undefined;
    if (!payload) {
      ompAudit('parse-error', `subagent-frame:${type}`, frame);
      return;
    }
    const progress = isRecord(payload.progress) ? payload.progress : undefined;
    const id = str(payload.id) ?? (progress ? str(progress.id) : undefined);
    if (!id) return;
    const view = this.resolveSubagentView(id, payload, progress);
    if (!view) return;
    if (type === 'subagent_lifecycle') {
      this.onSubagentLifecycle(view, str(payload.status), payload);
      return;
    }
    if (type === 'subagent_progress') {
      this.onSubagentProgress(view, progress);
      return;
    }
    const event = isRecord(payload.event) ? payload.event : undefined;
    if (event) this.onSubagentEvent(view, event);
  }

  /** 帧 → 视图：拆卡槽位优先（parent+index），其次 idIndex（无 parent 的 event 也能落对卡），
   *  最后才走旧 `ensureSubagent`。批量父调用下未匹配到槽位时**新建拆卡槽位**，
   *  绝不回退父卡（父卡已抑制，回退会造出用户不要的派发卡）。 */
  private resolveSubagentView(
    id: string,
    payload: Record<string, unknown>,
    progress: Record<string, unknown> | undefined,
  ): SubagentView | undefined {
    const parentToolCallId = str(payload.parentToolCallId);
    const index = num(payload.index) ?? (progress ? num(progress.index) : undefined);
    // settle 后、下一次 prompt 前：无 parent/index 的迟到子代理帧直接丢弃，
    // 否则 idIndex 已清理时会新建 `subagent:<id>` 幻影卡。
    if (this.sessionSettled && parentToolCallId === undefined && index === undefined) {
      ompAudit('protocol-mismatch', 'late-subagent-frame-after-settle', { id });
      return undefined;
    }
    const batchParent =
      parentToolCallId !== undefined && this.batchTaskParents.has(parentToolCallId)
        ? parentToolCallId
        : undefined;
    if (batchParent !== undefined) {
      if (index !== undefined) {
        const existing = this.subagents.get(this.splitCardId(batchParent, index));
        if (existing) {
          this.setViewId(existing, id);
          existing.confirmed = true;
          return this.fillSplitViewFromPayload(existing, payload);
        }
      }
      const byId = this.findViewByEngineId(id);
      if (byId?.splitCard) {
        byId.confirmed = true;
        return this.fillSplitViewFromPayload(byId, payload);
      }
      // 并发同 id 且没有 index：无法判定槽位，拒绝并审计。
      if (this.ambiguousIds.has(id) && index === undefined) {
        ompAudit('protocol-mismatch', 'subagent-frame-ambiguous', { id });
        return undefined;
      }
      const slot = index ?? this.nextSplitSlot(batchParent);
      const captured = captureTaskPrompt(payload.assignment) ?? captureTaskPrompt(payload.task);
      const view = this.ensureSplitView(batchParent, slot, {
        id,
        ...(str(payload.agent) !== undefined ? { agent: str(payload.agent)! } : {}),
        ...(captured !== undefined ? { taskPrompt: captured.taskPrompt } : {}),
      });
      view.confirmed = true;
      return this.fillSplitViewFromPayload(view, payload);
    }
    // 无 parent（或 parent 不在 batchTaskParents）的帧：先按 idIndex 找拆卡视图。
    const byId = this.findViewByEngineId(id);
    if (byId?.splitCard) {
      byId.confirmed = true;
      return this.fillSplitViewFromPayload(byId, payload);
    }
    // 并发同 id 且无 parent/index：拒绝猜测（绝不回退「同 parent 第一个未终结视图」）。
    if (this.ambiguousIds.has(id) && index === undefined) {
      ompAudit('protocol-mismatch', 'subagent-frame-ambiguous', { id });
      return undefined;
    }
    return this.ensureSubagent(id, payload);
  }

  /** 批量父调用下下一个空闲槽位（args 缺失/帧无 index 时的兜底）。 */
  private nextSplitSlot(parentToolCallId: string): number {
    let max = -1;
    for (const cardId of this.batchTaskMembers.get(parentToolCallId) ?? []) {
      const slot = this.subagents.get(cardId)?.slotIndex;
      if (slot !== undefined) max = Math.max(max, slot);
    }
    for (const view of this.subagents.values()) {
      if (view.parentToolCallId === parentToolCallId && view.slotIndex !== undefined) {
        max = Math.max(max, view.slotIndex);
      }
    }
    return max + 1;
  }

  /** 用帧补/覆盖拆卡视图的 run 元数据（新帧有值才写；rebuild 后新值必须能覆盖旧值）。 */
  private fillSplitViewFromPayload(view: SubagentView, payload: Record<string, unknown>): SubagentView {
    const title = subagentBackgroundTitle(payload);
    if (title !== undefined) view.title = title;
    const agent = str(payload.agent);
    if (agent !== undefined && (view.agentType === undefined || view.agentType === 'task')) view.agentType = agent;
    if (view.taskPrompt === undefined) {
      const captured = captureTaskPrompt(payload.assignment) ?? captureTaskPrompt(payload.task);
      if (captured) {
        view.taskPrompt = captured.taskPrompt;
        view.taskPromptTruncated = captured.taskPromptTruncated;
      }
    }
    const sessionFile = str(payload.sessionFile);
    if (sessionFile !== undefined) {
      view.sessionFile = sessionFile;
      this.subagentUsage.observe(sessionFile);
    }
    if (typeof payload.detached === 'boolean') view.detached = payload.detached;
    return view;
  }

  /** 取/建一个普通（非拆卡）子代理视图（幂等；卡 id 归并到父 task 工具卡）。
   *  普通路径保留「同卡多成员聚合」：viewKey = `${cardId}::${id}`。 */
  private ensureSubagent(id: string, payload: Record<string, unknown>): SubagentView {
    const parentToolCallId = str(payload.parentToolCallId);
    const existing = [...this.subagents.values()].find((v) => !v.splitCard && v.id === id);
    const incomingStatus = str(payload.status);
    const incomingTerminal =
      incomingStatus === 'completed' || incomingStatus === 'failed' || incomingStatus === 'aborted';
    // 引擎侧 id 是模型自选 name（**可重复**）：已终态的视图又收到 `started`，或**非终态**
    // 帧来自另一个父 task 调用 = 新一轮派发复用了同一个 id。必须丢弃旧视图重建 —— 否则
    // 新子代理的 progress 会被 `view.terminated` 整帧丢弃、卡停在旧状态，rail 也因
    // 旧任务已结算而不再上报。终态帧（迟到补发）不触发重建，照常走幂等收口。
    if (
      existing &&
      existing.terminated &&
      !incomingTerminal &&
      (incomingStatus === 'started' ||
        (parentToolCallId !== undefined && parentToolCallId !== existing.parentToolCallId))
    ) {
      const nextCardId = parentToolCallId ?? `subagent:${id}`;
      this.recordRecentRun(
        id,
        existing.startedAt ?? Date.now(),
        existing.stats?.totalDurationMs !== undefined
          ? (existing.startedAt ?? Date.now()) + existing.stats.totalDurationMs
          : Date.now(),
      );
      // 同卡重建才释放终态守卫；换父调用的新卡是新 id，旧卡终态保持。
      if (nextCardId === existing.cardId) this.settledTools.delete(existing.cardId);
      existing.stream.cancel();
      this.subagents.delete(existing.viewKey);
      if (this.idIndex.get(id) === existing.viewKey) this.idIndex.delete(id);
    } else if (existing) {
      if (existing.splitCard) return this.fillSplitViewFromPayload(existing, payload);
      // 后到的帧补建缺失字段（`lifecycle` 帧不带 `assignment`/`task`，任务书随
      // `progress` 帧才到）—— 有值才填，绝不用后到的空值把已有值顶掉。
      if (existing.taskPrompt === undefined) {
        const captured = captureTaskPrompt(payload.assignment) ?? captureTaskPrompt(payload.task);
        if (captured) {
          existing.taskPrompt = captured.taskPrompt;
          existing.taskPromptTruncated = captured.taskPromptTruncated;
        }
      }
      if (existing.agentType === undefined && str(payload.agent) !== undefined) existing.agentType = str(payload.agent)!;
      if (existing.sessionFile === undefined && str(payload.sessionFile) !== undefined) {
        existing.sessionFile = str(payload.sessionFile)!;
        this.subagentUsage.observe(existing.sessionFile);
      }
      // `detached` 只在帧上明确给出布尔值时更新（快照/终态帧可能缺省）；
      // title 同理「有值才填」，绝不用后到的空值顶掉已有标题。
      if (typeof payload.detached === 'boolean') existing.detached = payload.detached;
      if (existing.title === undefined) {
        const title = subagentBackgroundTitle(payload);
        if (title) existing.title = title;
      }
      existing.confirmed = true;
      return existing;
    }
    const turnId = this.activeTurn ? this.activeTurn.id : this.turnId;
    const cardId = parentToolCallId ?? `subagent:${id}`;
    const viewKey = this.viewKeyFor(cardId, id, false);
    // 批量派发一张卡聚合多个成员：给每个成员一段互不重叠的 seq（合并侧只认 seq 唯一）。
    // 分配器只增不回收 —— 同 id 终态后被新派发复用时也不会与存活兄弟撞段。
    const ordinal = this.cardMemberSeq.get(cardId) ?? 0;
    this.cardMemberSeq.set(cardId, ordinal + 1);
    const stream = new SubagentStream(
      { emit: (f) => this.onSubagentStream(viewKey, f) },
      { seqBase: ordinal * 1_000_000 },
    );
    const captured =
      captureTaskPrompt(payload.assignment) ?? captureTaskPrompt(payload.task);
    const title = subagentBackgroundTitle(payload);
    const view: SubagentView = {
      id,
      viewKey,
      cardId,
      ...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
      turnId,
      ...(str(payload.agent) !== undefined ? { agentType: str(payload.agent)! } : {}),
      ...(captured ? { taskPrompt: captured.taskPrompt, taskPromptTruncated: captured.taskPromptTruncated } : {}),
      ...(str(payload.sessionFile) !== undefined ? { sessionFile: str(payload.sessionFile)! } : {}),
      ...(typeof payload.detached === 'boolean' ? { detached: payload.detached } : {}),
      startedAt: Date.now(),
      ...(title !== undefined ? { title } : {}),
      stream,
      line: '',
      confirmed: true,
      resultLen: 0,
      terminated: false,
    };
    this.subagents.set(viewKey, view);
    this.setViewId(view, id);
    // 子代理转写文件 = 用量（全桶 + 按模型分账）的唯一来源（progress.tokens 不含 cacheRead）。
    this.subagentUsage.observe(view.sessionFile);
    return view;
  }

  private onSubagentLifecycle(
    view: SubagentView,
    status: string | undefined,
    detail?: Record<string, unknown>,
  ): void {
    const terminal = status === 'completed' || status === 'failed' || status === 'aborted';
    if (!terminal) {
      // 拆卡重试：同一槽位收到新的 started = 引擎内部重试/同名再派发。旧终态必须
      // 重置（含 settledTools 守卫），否则新 run 的 in_progress 被旧终态锁死。
      if (view.splitCard && view.terminated && status === 'started') {
        this.rebuildView(view);
        view.confirmed = true;
        if (detail) this.fillSplitViewFromPayload(view, detail);
      }
      // started：开卡。**只有引擎自报 `detached:true` 的派发才是后台任务** ——
      // 前台/阻塞式子代理卡照开，但不打 background、不上报 rail（旧实现无条件
      // `background:true`，把前台子代理误报成后台任务）。
      view.confirmed = true;
      this.emitSubagentCard(view, { status: 'in_progress', background: view.detached === true });
      this.ensureSubagentBackgroundTask(view);
      return;
    }
    view.terminated = true;
    const now = Date.now();
    this.recordRecentRun(
      view.id,
      view.startedAt ?? now,
      view.stats?.totalDurationMs !== undefined ? (view.startedAt ?? now) + view.stats.totalDurationMs : now,
    );
    const toolStatus: ToolCallStatus =
      status === 'failed' ? 'failed' : status === 'aborted' ? 'canceled' : 'completed';
    view.stream.close();
    // 批量派发（共享 cardId）里一个成员先终态时**不得收整张卡**：卡一旦收终态，
    // `SettledTools.guard` 会把后续帧锁回该终态，且 `background` 翻 false —— 存活
    // 成员的停止入口随之消失（2026-10-17 对抗审核 P1）。只有最后一个运行中的成员
    // 终态才收卡；中间终态保持 in_progress（detached 的继续保留 background）。
    // 拆卡路径每个 cardId 只有一个成员，siblingsRunning 恒 false。
    const siblingsRunning = [...this.subagents.values()].some(
      (v) => v !== view && v.cardId === view.cardId && !v.terminated,
    );
    this.emitSubagentCard(view, {
      status: siblingsRunning ? 'in_progress' : toolStatus,
      background: siblingsRunning ? view.detached === true : false,
      receipt: false,
      transcript: [...view.stream.transcript],
    });
    // 后台任务 rail 终态：只结算**确实上报过**的 detached 任务（幂等；迟到帧不复活）。
    this.settleSubagentBackgroundTask(view, status, detail);
    // 终态即结算：把该子代理已落盘的用量并进当前回合（幂等 offset，重复调用为空批）。
    this.harvestSubagentUsage();
  }

  private onSubagentProgress(view: SubagentView, progress: Record<string, unknown> | undefined): void {
    if (!progress) return;
    const status = str(progress.status);
    const terminalProgress = status === 'completed' || status === 'failed' || status === 'aborted';
    // 终态帧即使视图已因 `agent_end` 收口也必须放行：progress.status 是 rail 终态的
    // 合法证据之一（agent_end 本身没有成功/失败判据，不能替它下结论）。
    if (view.terminated && !terminalProgress) return;
    view.confirmed = true;
    const model = str(progress.resolvedModel) ?? str(progress.resolvedModelIdentity);
    if (model) {
      view.model = model;
      view.modelSource = 'engine';
    }
    // 卡面用量（progress 的 tokens 不含 cacheRead —— 仅展示，不参与入账；入账走转写文件）。
    const tokens = num(progress.tokens);
    const durationMs = num(progress.durationMs);
    const toolCount = num(progress.toolCount);
    if (tokens !== undefined || durationMs !== undefined || toolCount !== undefined) {
      view.stats = {
        ...(tokens !== undefined ? { totalTokens: tokens } : {}),
        ...(durationMs !== undefined ? { totalDurationMs: durationMs } : {}),
        ...(toolCount !== undefined ? { totalToolUseCount: toolCount } : {}),
      };
    }
    this.subagentUsage.observe(str(view.sessionFile) ?? str(progress.sessionFile));
    const intent = str(progress.lastIntent);
    if (intent) {
      view.lineLockedToEngine = true;
      // 与 SubagentStream.setLine 的 160 字截断保持同源：否则长 intent 会先发完整行、
      // 300ms 尾沿再发截断行，卡面仍会闪一下（`view.line` 是卡面真值，stream.line 是流真值）。
      const line = intent.slice(0, SUBAGENT_LINE_MAX);
      view.line = line;
      view.stream.setLine(line);
    } else if (view.line === '') {
      // lastIntent 缺席时，引擎原生 currentTool 只作**初始**兜底；一旦正文尾行
      // 出现（下方 delta 自动推导），正文就是更近的真值，不再用旧 recentTools 顶掉。
      const fallback = engineProgressLine(progress);
      if (fallback) {
        view.line = fallback.slice(0, SUBAGENT_LINE_MAX);
        view.stream.setLine(view.line);
      }
    }
    if (terminalProgress) {
      this.onSubagentLifecycle(view, status, progress);
      return;
    }
    // **签名去重**：omp 的 progress 峰值 ~60 帧/秒，逐帧 emitSubagentCard 会浪费资源。
    // 卡面签名相同只跳过卡帧，**后台 rail 仍要走自己的字段去重**（recentOutput/cost
    // 等不在卡面签名里，提前 return 会把 rail 的输入掐断）。
    const sig = this.subagentCardSig(view);
    if (sig !== view._emitSig) {
      view._emitSig = sig;
      this.emitSubagentCard(view, {
        status: 'in_progress',
        background: view.detached === true,
        ...(view.stats !== undefined ? { stats: view.stats } : {}),
      });
    }
    this.emitSubagentBackgroundProgress(view, progress);
  }

  /** 进度帧路径的卡面去重签名：覆盖 `emitSubagentCard` 在该路径会读到的视图字段。 */
  private subagentCardSig(view: SubagentView): string {
    return JSON.stringify({
      line: view.line,
      // durationMs 每帧重算（omp 约 6.7Hz）：按秒取整，避免签名帧帧不同导致去重失效；
      // 卡面仍用 view.stats 的精确值，只是最多滞后 1s。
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

  /** `subagent_event` = 子代理自己的 AgentSessionEvent（events 级订阅下的全量过程流）。 */
  private onSubagentEvent(view: SubagentView, event: Record<string, unknown>): void {
    if (view.terminated) return;
    view.confirmed = true;
    const eventType = str(event.type);
    switch (eventType) {
      case 'message_start':
      case 'message_update': {
        const inner = isRecord(event.assistantMessageEvent) ? event.assistantMessageEvent : undefined;
        const innerType = str(inner?.type);
        const delta = inner ? str(inner.delta) : undefined;
        // **只认正文 / 思考两类增量**。同一个 `assistantMessageEvent` 通道还会带
        // `toolcall_delta` —— 它的 `delta` 是**工具入参 JSON 的分片**（如
        // `{"command":"ls ...`），不是模型说的正文。旧实现「非 thinking 即正文」
        // 把它整段灌进转录：卡内过程流里每两个工具行之间夹一大段原始入参
        // （2026-10-18 用户实拍 `"cwd":…,"i":…}` 与 `{"command":…}`），进度行
        // 也被 JSON 末行污染。工具调用本身由 `tool_execution_start`（完整 args）
        // 建卡，这里无需也不得代劳。
        if (delta !== undefined) {
          // 引擎 intent 一旦出现过，行源就锁定为 intent（per-view 粘滞）：正文/思考
          // delta 必须关掉自动行推导，否则会与 `lastIntent` 交替覆盖、逐帧翻转。
          // 尚未收到过 intent 时保留共享件的正文尾行兜底（单一写者）。
          const lineOpt = view.lineLockedToEngine ? { line: false as const } : undefined;
          if (innerType === 'thinking_delta') view.stream.pushThink(delta, lineOpt);
          else if (innerType === 'text_delta') view.stream.pushText(delta, lineOpt);
        }
        return;
      }
      case 'tool_execution_start': {
        const toolCallId = str(event.toolCallId);
        const toolName = str(event.toolName);
        const args = isRecord(event.args) ? event.args : undefined;
        // 展示目标（命令/路径/pattern）与工具名分离：主对话卡面怎么读，子代理过程流
        // 就怎么读（ShellCard / Read / Grepped…）。旧实现只给工具名，于是 omp 的
        // 子代理转录长期是裸 `bash` / `read` 行（2026-10-19 用户实拍收口）。
        const target = toolName !== undefined ? ompToolTarget(toolName, args, this.opts.cwd) : undefined;
        const toolKind = toolName !== undefined ? ompToolKind(toolName) : undefined;
        // 工具调用打断正文：清掉尾缓冲，避免下一条正文从上一段末尾推导出陈旧行。
        view.stream.clearLineSource();
        view.stream.pushToolCall({
          ...(toolCallId !== undefined ? { toolCallId } : {}),
          ...(toolName !== undefined ? { toolName } : {}),
          ...(target !== undefined ? { text: target } : {}),
          ...(args !== undefined ? { input: JSON.stringify(args) } : {}),
          // `task` 不映射 'task'：转录条目没有任务书/结果结构，TaskCard 会成空卡；
          // 保留 ToolLine 的「Delegated」行更如实。
          ...(toolKind !== undefined && toolKind !== 'task' ? { toolKind } : {}),
        });
        return;
      }
      case 'tool_execution_end': {
        const toolCallId = str(event.toolCallId);
        const text = resultText(event.result);
        view.stream.pushToolResult({
          ...(toolCallId !== undefined ? { toolCallId } : {}),
          ...(str(event.toolName) !== undefined ? { toolName: str(event.toolName) } : {}),
          ...(text !== undefined ? { output: text } : {}),
          ok: event.isError !== true,
        });
        return;
      }
      case 'tool_execution_update': {
        // 子代理执行中的工具增量输出（长测试/构建）。主对话同一事件走 `onToolUpdate`
        // 增量回填；子代理此前落到 default 被丢弃，卡内只剩「运行中」。
        const toolCallId = str(event.toolCallId);
        const text = resultText(event.partialResult);
        if (toolCallId !== undefined && text !== undefined) {
          view.stream.patchTool(toolCallId, { output: text, streaming: true });
        }
        return;
      }
      case 'auto_compaction_start': {
        const text = 'Compacting context…';
        view.stream.setLine(text, { force: true });
        view.stream.pushNotice(text, 'info');
        return;
      }
      case 'auto_compaction_end': {
        const error = str(event.errorMessage);
        const text =
          event.skipped === true
            ? 'Context compaction skipped'
            : event.aborted === true
              ? 'Context compaction aborted'
              : error !== undefined
                ? `Context compaction failed: ${error}`
                : 'Context compacted';
        const level = event.skipped === true ? 'info' : event.aborted === true || error !== undefined ? 'warning' : 'info';
        view.stream.setLine(text, { force: true });
        view.stream.pushNotice(text, level);
        return;
      }
      case 'notice': {
        const message = str(event.message);
        if (message !== undefined) {
          const level = str(event.level);
          view.stream.pushNotice(
            message,
            level === 'error' ? 'error' : level === 'warning' ? 'warning' : 'info',
          );
        }
        return;
      }
      case 'agent_end': {
        if (event.isTerminal === true) {
          // `agent_end` **没有成功/失败判据**（wire 上只有 type/isTerminal/yielded）——
          // 不得据此结算 rail。真机实测它比 `subagent_lifecycle{status}` 早 ~4ms：
          // 抢先按 completed 结算会让随后到达的 failed/aborted 被注册表终态粘滞吞掉
          // （失败/被取消的子代理在 rail 上永久显示「已完成」）。rail 终态统一由
          // lifecycle / progress.status / async-result 信封裁决；三者都没来则
          // session_settled 如实标 lost。这里只收卡面（终态→终态允许纠正）。
          view.confirmed = true;
          view.terminated = true;
          const now = Date.now();
          this.recordRecentRun(
            view.id,
            view.startedAt ?? now,
            view.stats?.totalDurationMs !== undefined
              ? (view.startedAt ?? now) + view.stats.totalDurationMs
              : now,
          );
          view.stream.close();
          this.emitSubagentCard(view, { status: 'completed', background: false, receipt: false, transcript: [...view.stream.transcript] });
          this.harvestSubagentUsage();
        }
        return;
      }
      default:
        return;
    }
  }

  /** SubagentStream 出口：把（带进度行的）变化条目转成卡内容（进度行为空则沿用旧值）。 */
  private onSubagentStream(viewKey: string, frame: SubagentProgressFrame): void {
    const view = this.subagents.get(viewKey);
    if (!view) return;
    const hasTranscript = frame.transcript !== undefined && frame.transcript.length > 0;
    const lineChanged = frame.line !== '' && frame.line !== view.line;
    if (frame.line) view.line = frame.line;
    // `setLine` 的 300ms 尾沿定时器会在行未变时也回调一次；没有转录变化就跳过，
    // 否则卡帧会被这条定时器反复重发（进度帧自己的去重签名管不到 stream 出口）。
    const sig = this.subagentCardSig(view);
    if (!hasTranscript && !lineChanged && sig === view._emitSig) return;
    view._emitSig = sig;
    this.emitSubagentCard(view, {
      ...(view.terminated
        ? {}
        : { status: 'in_progress' as ToolCallStatus, background: view.detached === true }),
      ...(frame.transcript && frame.transcript.length > 0 ? { transcript: frame.transcript } : {}),
    });
  }

  // ---- 后台任务 rail（跨引擎统一模型；见 @shared/backgroundTask）

  /** 子代理 → rail 任务的上报键（卡 id 归并父调用，任务 id 仍按子代理独立）。 */
  private subagentLinkToolCallId(view: SubagentView): string | undefined {
    return view.cardId.startsWith('subagent:') ? undefined : view.cardId;
  }

  /**
   * 首次上报一个 detached 子代理（lifecycle started；若 started 帧缺失，progress
   * 帧到达时补建）。**只有 `detached === true` 才上报** —— 前台子代理不是后台任务。
   */
  private ensureSubagentBackgroundTask(view: SubagentView): void {
    if (view.detached !== true) return;
    const taskId = this.subagentTaskId(view);
    if (this.bgTaskSigs.has(taskId)) return;
    // 签名初始化为「空进度」——首条 progress 只要有字段就与它不同、必然上报一次。
    this.bgTaskSigs.set(taskId, '{}');
    const toolCallId = this.subagentLinkToolCallId(view);
    const detail: NonNullable<BackgroundTaskView['detail']> = {
      ...(view.agentType !== undefined ? { agentType: view.agentType } : {}),
      ...(view.model !== undefined ? { model: view.model } : {}),
    };
    this.emit({
      type: 'background.task.upsert',
      task: {
        id: taskId,
        engine: OMP_ENGINE_ID,
        kind: 'subagent',
        status: 'running',
        title: view.title ?? view.id,
        ...(view.startedAt !== undefined ? { startedAt: view.startedAt } : {}),
        updatedAt: Date.now(),
        cancellable: true,
        tracking: 'live',
        ...(toolCallId !== undefined ? { link: { toolCallId } } : {}),
        source: 'engine',
        ...(Object.keys(detail).length > 0 ? { detail } : {}),
      },
    });
  }

  /**
   * 子代理进度 → rail 合并帧。**只在字段变化时 emit**（注册表另有 200ms 节流，
   * 适配器侧先去重：omp 的 progress 峰值 ~60 帧/秒，逐帧上报纯属浪费）。
   */
  private emitSubagentBackgroundProgress(view: SubagentView, progress: Record<string, unknown>): void {
    if (view.detached !== true) return;
    // started 帧缺失时的补建（progress 先到）：先发 running，再按字段变化合并。
    this.ensureSubagentBackgroundTask(view);
    const taskId = this.subagentTaskId(view);
    if (!this.bgTaskSigs.has(taskId)) return;

    const progressText = engineProgressLine(progress)?.slice(0, SUBAGENT_LINE_MAX);
    const outputTail = outputTailLines(progress.recentOutput);
    const lastEvent = outputTail && outputTail.length > 0 ? outputTail[outputTail.length - 1] : undefined;
    const eventCount = num(progress.toolCount);
    const elapsedMs = num(progress.durationMs);
    const tokens = num(progress.tokens);
    const cost = num(progress.cost);
    const model = str(progress.resolvedModel) ?? str(progress.resolvedModelIdentity) ?? view.model;

    const fields = {
      progressText,
      eventCount,
      lastEvent,
      outputTail,
      elapsedMs,
      tokens,
      cost,
      toolCount: eventCount,
      model,
    };
    const sig = JSON.stringify(fields);
    if (this.bgTaskSigs.get(taskId) === sig) return;
    this.bgTaskSigs.set(taskId, sig);

    const detail: NonNullable<BackgroundTaskView['detail']> = {
      ...(view.agentType !== undefined ? { agentType: view.agentType } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(tokens !== undefined ? { tokens } : {}),
      ...(cost !== undefined ? { cost } : {}),
      ...(eventCount !== undefined ? { toolCount: eventCount } : {}),
    };
    const toolCallId = this.subagentLinkToolCallId(view);
    this.emit({
      type: 'background.task.upsert',
      task: {
        id: taskId,
        engine: OMP_ENGINE_ID,
        kind: 'subagent',
        status: 'running',
        title: view.title ?? view.id,
        ...(view.startedAt !== undefined ? { startedAt: view.startedAt } : {}),
        updatedAt: Date.now(),
        ...(progressText !== undefined ? { progressText } : {}),
        ...(eventCount !== undefined ? { eventCount } : {}),
        ...(lastEvent !== undefined ? { lastEvent } : {}),
        ...(outputTail !== undefined ? { outputTail } : {}),
        ...(elapsedMs !== undefined ? { elapsedMs } : {}),
        cancellable: true,
        tracking: 'live',
        ...(toolCallId !== undefined ? { link: { toolCallId } } : {}),
        source: 'engine',
        ...(Object.keys(detail).length > 0 ? { detail } : {}),
      },
    });
  }

  /** 子代理终态 → rail 结算（未上报过的任务整体空转，绝不凭空出账）。 */
  private settleSubagentBackgroundTask(
    view: SubagentView,
    rawStatus: string | undefined,
    detail?: Record<string, unknown>,
  ): void {
    if (view.detached !== true) return;
    const taskId = this.subagentTaskId(view);
    if (!this.bgTaskSigs.delete(taskId)) return;
    const error = errorTextOf(detail);
    const exitCode = detail ? num(detail.exitCode) : undefined;
    this.emit({
      type: 'background.task.settled',
      taskId,
      status: backgroundStatusFromTerminal(rawStatus),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(error !== undefined ? { error } : {}),
    });
  }

  /** 异步作业（bash/eval 等）首次上报：`type:'task'` 由子代理帧负责，这里不另建。 */
  private ensureAsyncBackgroundTask(
    jobId: string,
    type: string | undefined,
    ctx: { toolCallId?: string; title?: string },
  ): void {
    if (type === 'task') return;
    const taskId = this.asyncTaskId(jobId);
    if (this.bgAsyncTaskIds.has(taskId)) return;
    this.bgAsyncTaskIds.add(taskId);
    const kind: BackgroundTaskKind = type === 'bash' ? 'shell' : 'job';
    this.emit({
      type: 'background.task.upsert',
      task: {
        id: taskId,
        engine: OMP_ENGINE_ID,
        kind,
        status: 'running',
        title: ctx.title ?? type ?? jobId,
        startedAt: Date.now(),
        updatedAt: Date.now(),
        cancellable: false,
        tracking: 'live',
        ...(ctx.toolCallId !== undefined ? { link: { toolCallId: ctx.toolCallId } } : {}),
        source: 'engine',
      },
    });
  }

  /** 异步作业终态 → rail 结算（仅对上报过的任务；未上报整体空转）。 */
  private settleAsyncBackgroundTask(jobId: string, rawState: string | undefined): void {
    const taskId = this.asyncTaskId(jobId);
    if (!this.bgAsyncTaskIds.delete(taskId)) return;
    this.emit({ type: 'background.task.settled', taskId, status: backgroundStatusFromAsyncState(rawState) });
  }

  /**
   * `session_settled` / 引擎退出 / dispose：仍挂在 rail 上的 detached 子代理与异步作业
   * = **没有拿到终态证据**。如实标 `lost`（绝不伪造 completed），并同口径收口子代理卡
   * —— 只结算台账不收卡会让正文卡永久停在 in_progress + background（契约 210/212），
   * 也会成为桌面「原生 → 派生」回落的复活源。
   */
  private settleLostBackgroundTasks(reason?: string): void {
    const error = reason ?? L('会话已结算，任务结果未知', 'Session settled before the task reported a result');
    const lostViews: SubagentView[] = [];
    for (const view of this.subagents.values()) {
      // rail 结算与卡面收口**分离**：rail 对所有仍上报过的任务出账（含已回填结果、
      // 但 lifecycle 终态未到的），卡面只对未 terminated 的视图收口 —— 否则
      // resultSettled 的卡会被 canceled 覆盖产物，或 rail 永久 running（契约 419）。
      const taskId = this.subagentTaskId(view);
      const reported = this.bgTaskSigs.delete(taskId);
      if (reported) this.emit({ type: 'background.task.settled', taskId, status: 'lost', error });
      if (view.terminated) continue;
      // 四态：terminated 已由引擎收口 → 跳过；resultSettled 由信封收口 → 跳过；
      // 拆卡未确认/无结果 → canceled；普通路径保持 detached===true 原语义。
      const shouldSettle = view.splitCard ? !view.resultSettled : view.detached === true;
      if (!shouldSettle) continue;
      view.terminated = true;
      view.stream.close();
      lostViews.push(view);
    }
    for (const view of lostViews) {
      this.emitSubagentCard(view, {
        status: 'canceled',
        background: false,
        receipt: false,
        ...(view.resultText !== undefined
          ? { text: view.resultText }
          : {
              text: this.ambiguousIds.has(view.id)
                ? L(
                    '结果归属不明（同名子代理并发），未写入该卡',
                    'Result attribution ambiguous (same-name subagents); not written to this card',
                  )
                : error,
            }),
        transcript: [...view.stream.transcript],
      });
    }
    for (const taskId of [...this.bgAsyncTaskIds]) {
      this.bgAsyncTaskIds.delete(taskId);
      this.emit({ type: 'background.task.settled', taskId, status: 'lost', error });
    }
    if (lostViews.length > 0) this.harvestSubagentUsage();
  }

  /** 组装并下发一张子代理卡（`view.cardId`；`content.progress` 只在有值时建键 ——
   *  TaskCard 判据由 `toolKind === 'task'` 兜底，不依赖 progress 恒在）。
   *  普通路径一张卡聚合多个成员（旧语义保留）；拆卡路径每张卡一个成员。 */
  private emitSubagentCard(
    view: SubagentView,
    extra: {
      status?: ToolCallStatus;
      background?: boolean;
      receipt?: boolean;
      transcript?: readonly SubagentTranscriptEntry[];
      stats?: Record<string, unknown>;
      text?: string;
    },
  ): void {
    // 同一张卡可能聚合**批量派发**的多个子代理（普通路径，共享 parentToolCallId）；
    // 拆卡路径每张卡只有一个成员。取消按钮按 runningIds 寻址（终态的不列）。
    const cardViews = view.splitCard
      ? [view]
      : [...this.subagents.values()].filter((v) => v.cardId === view.cardId);
    // 未确认或仍为占位 id（slot:<i>）的拆卡视图不写寻址键：⤢/停止不能拿占位 id
    // 去拉转录或发取消；真实 id 到达后同一张卡自动补齐。
    const isRealId = (v: SubagentView): boolean =>
      !v.splitCard || (v.confirmed && !v.id.startsWith('slot:'));
    const runningIds = cardViews.filter((v) => !v.terminated && isRealId(v)).map((v) => v.id);
    const transcriptIds = cardViews.filter(isRealId).map((v) => v.id);
    const primarySessionFile = cardViews.find(isRealId)?.sessionFile;
    // 拆卡：标题 = 成员名；未确认/占位 id 时省略，让渲染层用 t('subagentTask') 兜底
    //（绝不把 slot:<i> 或合成卡号写进卡头）。普通路径标题由父 task 卡提供（不覆盖）。
    const splitTitle = view.splitCard
      ? (view.title ?? (view.id.startsWith('slot:') ? undefined : view.id))
      : undefined;
    const statsSource =
      view.stats ??
      (extra.stats
        ? {
            totalTokens: num(extra.stats.tokens),
            totalDurationMs: num(extra.stats.durationMs),
            totalToolUseCount: num(extra.stats.toolCount),
          }
        : undefined);
    const hasStats =
      statsSource !== undefined &&
      (statsSource.totalTokens !== undefined ||
        statsSource.totalDurationMs !== undefined ||
        statsSource.totalToolUseCount !== undefined);
    const subagent: NonNullable<ToolCallContent['subagent']> = {
      ...(view.agentType !== undefined ? { agentType: view.agentType } : {}),
      ...(runningIds.length > 0 ? { ids: runningIds } : {}),
      ...(transcriptIds.length > 0 ? { transcriptIds } : {}),
      ...(primarySessionFile !== undefined ? { sessionFile: primarySessionFile } : {}),
      ...(view.model !== undefined
        ? { model: view.model, modelSource: view.modelSource ?? ('engine' as const) }
        : {}),
      ...(hasStats
        ? {
            stats: {
              ...(statsSource.totalTokens !== undefined ? { totalTokens: statsSource.totalTokens } : {}),
              ...(statsSource.totalDurationMs !== undefined
                ? { totalDurationMs: statsSource.totalDurationMs }
                : {}),
              ...(statsSource.totalToolUseCount !== undefined
                ? { totalToolUseCount: statsSource.totalToolUseCount }
                : {}),
            },
          }
        : {}),
      ...(view.splitCard && view.runEpoch !== undefined ? { runEpoch: view.runEpoch } : {}),
      ...(view.resultSource !== undefined ? { resultSource: view.resultSource } : {}),
    };
    // 进度行随帧携带**当前真值**：空串会经渲染层浅合并把已有的行冲空，故有值才建键。
    const progress: NonNullable<ToolCallContent['progress']> = {
      ...(view.line ? { line: view.line } : {}),
      ...(extra.transcript && extra.transcript.length > 0 ? { transcript: [...extra.transcript] } : {}),
    };
    const hasProgress = Object.keys(progress).length > 0;
    const text = view.resultText ?? extra.text;
    const content = buildToolContent({
      ...(view.taskPrompt !== undefined ? { taskPrompt: view.taskPrompt } : {}),
      ...(view.taskPromptTruncated !== undefined ? { taskPromptTruncated: view.taskPromptTruncated } : {}),
      ...(Object.keys(subagent).length > 0 ? { subagent } : {}),
      // 拆卡每帧都带 progress（哪怕空对象）：rebuild 的 runEpoch 变化需要走
      // mergeToolContent 的 progress 分支才能立即清掉旧 run 的进度/转录。
      ...(hasProgress || view.splitCard ? { progress } : {}),
      ...(text !== undefined ? { text } : {}),
      ...(extra.background !== undefined ? { background: extra.background } : {}),
      ...(extra.receipt !== undefined ? { receipt: extra.receipt } : {}),
    });
    const card = buildToolCard(
      {
        turnId: view.turnId,
        toolCallId: view.cardId,
        toolKind: 'task',
        toolName: 'task',
        ...(splitTitle !== undefined ? { title: splitTitle } : {}),
        ...(extra.status !== undefined ? { status: extra.status } : {}),
        ...(content !== undefined ? { content } : {}),
      },
      { cwd: this.opts.cwd, settled: this.settledTools },
    );
    if (card) this.emit(card);
  }

  /** 收子代理用量增量并入当前回合账（`progress.tokens` 不含 cacheRead → 走转写全桶 +
   *  按模型分账；见 `./subagentUsage`）。幂等：offset 只前进，重复调用为空批。 */
  private harvestSubagentUsage(): void {
    const { samples, durationMs } = this.subagentUsage.harvest();
    for (const sample of samples) {
      this.turnUsage.add(sample.breakdown, {
        calls: sample.calls,
        ...(sample.model ? { model: sample.model } : {}),
      });
    }
    if (durationMs > 0) {
      this.emit({
        type: 'usage.subagent-duration',
        ...(this.activeTurn ? { turnId: this.activeTurn.id } : {}),
        durationMs,
      });
    }
  }

  // ---- 队列 / goal / 命令

  /**
   * `queue_update` = 引擎侧等待队列的**权威快照**（纯文本数组，无 id；32 报告 §24.3）。
   * CS 侧目前**没有**承载「引擎队列」的 `EngineEvent`（有各自的本地队列），故这里只做
   * 留痕 + 审计；不凭空造事件、也不把它当成本地队列的来源（红线 1：不静默吞、也不
   * 假装有面）。恢复/扣留走 `cancel()` 的 `abort_and_restore_queue` 通道。
   */
  private onQueueUpdate(frame: OmpFrame): void {
    const steering = Array.isArray(frame.steering) ? frame.steering.length : 0;
    const followUp = Array.isArray(frame.followUp) ? frame.followUp.length : 0;
    log.debug('engine.omp', 'queue_update', { steering, followUp });
  }

  /** `goal_updated`（含 pause/drop 的「前置 flush」帧）→ `goal.update`（`emitGoal` 去重）。 */
  private onGoalUpdated(frame: OmpFrame): void {
    const goal = isRecord(frame.goal) ? frame.goal : undefined;
    this.emitGoal(goalInfoFrom(goal));
  }

  /**
   * `todo_reminder`（有待办时的续跑提醒；32 报告 §26 真机实测）→ `plan.update`。
   *
   * **为什么计划轴走 todo**：RPC 面**完全不可达 plan**（32 报告 §06e 负验证三连：47 命令无
   * plan/goal、25 键无 plan 字段、`/plan` 落回普通 prompt）。已定决策 ⑤：`PLAN_MODE_SUPPORT`
   * 为 false（无 plan 模式），而 `plan.update` 仍按 **native** 表态 —— 承载它的是引擎自己的
   * 待办快照（与 omp ACP 的 `plan` 快照、dsh 的 `todo/write` 同一条「待办 → 计划行条」管道）。
   *
   * 回合归属：`todo_reminder` 会**自起**续跑回合（且不受 `goal.continuationModes` 闸门约束），
   * 故回合已在时按回合级投递；回合尚未开时如实投**会话级**卡（`turnId:0, sessionLevel:true`
   * ——「不属于任何对话回合」正是该形态的定义），**不**凭空开一个回合（开了没有 `agent_end`
   * 收口的回合会喂出假看门狗告警）。
   */
  private onTodoReminder(frame: OmpFrame): void {
    if (!Array.isArray(frame.todos)) return;
    const entries = mapOmpTodos(frame.todos) ?? [];
    if (this.activeTurn) this.emit({ type: 'plan.update', turnId: this.activeTurn.id, entries });
    else this.emit({ type: 'plan.update', turnId: 0, sessionLevel: true, entries });
  }

  /**
   * `command_output` = 内建斜杠命令的输出**独立侧信道**（不进 agent 消息管线、不进
   * transcript、不起回合；32 报告 §2A.2）。CS 用系统公告承载（turnId -1 哨兵），
   * 与模型正文物理分流 —— 不伪装成模型回复、也不静默丢弃。
   */
  private onCommandOutput(frame: OmpFrame): void {
    const text = str(frame.text);
    if (!text) return;
    this.emit({ type: 'system.notice', turnId: -1, text });
  }

  // ---- 回合收尾

  private onTurnEnd(frame: OmpFrame): void {
    const message = isRecord(frame.message) ? frame.message : undefined;
    if (!message || message.role !== 'assistant') return;
    // turn_end 重复末条 assistant（usage 与 message_end 相同）—— **不在这里再计一次**
    // （逐消息 usage 只在 message_end 入账；重复入账即双计）。
    const duration = num(message.duration);
    if (duration !== undefined) this.turnDurationObservedMs = duration;
  }

  private onAgentEnd(frame: OmpFrame): void {
    // `agent_end` 上只有 `awaitingAsyncWork`（wire events.ts:19-34 的 AgentEndEvent）；
    // `hasPendingAsyncWork` 是 **`get_state`** 的字段（state.ts:122-125），**不在**本帧上
    // —— 早先读 `frame.hasPendingAsyncWork` 是永假死条件，已移除（别把它读回来当补拉通道）。
    const awaiting = frame.awaitingAsyncWork === true;
    if (this.activeTurn) this.activeTurn.backgroundPending = awaiting;
    // 引擎自报的异步工作信号：把它接进共享账本（`agent_end` 的 awaitingAsyncWork /
    // `isTerminal` 是本引擎**结构化**的终态判据，优于 ACP 的回执文本嗅探）。
    // 合成 key 带**代级**：代内重复帧按同 key 幂等（不虚增），代间不撞 tombstone
    // （固定 key 会让第二轮起永远登记不上，见 `asyncGen`）。登记同时武装**绝对上界**
    // 定时器 —— 终态信号（`isTerminal` / `session_settled`）丢失时兜底收账（红线 2）。
    if (awaiting) this.registerAsyncWork();
    // `isTerminal` = 「没有 continuation / async delivery」，不是「后台作业已结束」：
    // 仍挂在 rail 上的异步作业（`bgAsyncTaskIds`）必须留账，否则计数与 rail 分叉。
    else if (frame.isTerminal === true) this.settleBackgroundJobs({ keepLiveAsyncJobs: true });
  }

  private onPromptResult(frame: OmpFrame): void {
    const id = str(frame.id);
    const pending = this.pendingPrompt;
    const turn = this.activeTurn;
    // 过滤「受理即欠」的迟到 prompt_result（被 remove 的排队 prompt 也会收到收据，
    // 32 报告 §4.4）：只认属于当前宿主 prompt 的那一条。
    if (!pending || (id !== undefined && id !== pending.id)) {
      log.debug('engine.omp', 'prompt_result for unknown prompt id', { id, status: str(frame.status) });
      return;
    }
    if (!turn) return;
    const status = str(frame.status) ?? 'completed';
    const error = isRecord(frame.error) ? frame.error : undefined;
    if (status === 'error' || error) {
      const message = (error ? str(error.message) : undefined) ?? this.turnFailure?.message ?? L('回合失败', 'Turn failed');
      // 引擎的结构化分类优先于本端的文本嗅探（omp wire `PromptError`）：
      //   · `retryable` = 「重提交可能成功」（omp 自己的重试已耗尽）—— 显式 false
      //     必须下传成 `transient:false`，否则 `cost_cap` 这类**终态**失败会被
      //     当瞬时错误自动重试，每轮立刻再被拒（重试风暴 + 用户看到假故障）；
      //   · `code`（如 `cost_cap`）与 `httpStatus` 直接进错误卡。
      // 缺省（旧引擎不带这些字段）沿用既有文本兜底，行为不变。
      const retryable = error && typeof error.retryable === 'boolean' ? error.retryable : undefined;
      const code = (error ? str(error.code) : undefined) ?? this.turnFailure?.code ?? 'omp-prompt-error';
      const httpStatus = (error ? num(error.httpStatus) : undefined) ?? this.turnFailure?.status;
      this.emitError('provider', message, code, httpStatus, retryable);
    }
    const sessionSettled = frame.sessionSettled !== false;
    const stopReason = status === 'aborted' ? 'cancelled' : status === 'error' ? 'error' : 'end_turn';
    this.settleTurn(stopReason, { backgroundPending: !sessionSettled || turn.backgroundPending });
    this.promptSettled = true;
  }

  private onSessionSettled(): void {
    this.sessionSettled = true;
    // `session_settled` = 引擎把后台任务一并算完的权威完结信号（32 报告 §24.7.2）：
    // 所有登记中的后台账在此清账（只向「少计」方向容错 —— 宁可提前消停，绝不挂整夜）。
    this.settleBackgroundJobs();
    // 仍挂在后台任务 rail 上的 detached 子代理 / 异步作业：没有终态证据 → 如实标 lost。
    this.settleLostBackgroundTasks();
    // 会话结算后拆卡台账清空（避免只增不减）；视图本身保留供迟到帧/历史寻址。
    // `batchTaskParents` **不清**：迟到的父 update/end 仍须被抑制，否则会造幻影派发卡；
    // 它只在 dispose 时随适配器一起清空（集合很小）。
    this.batchTaskMembers.clear();
    // 并发同 id 的歧义映射同步删除：settle 后迟到的 id-only 结果不得再落到
    // idIndex 最后一次指向的视图（那可能不是真正归属）。
    for (const id of this.ambiguousIds) this.idIndex.delete(id);
    this.ambiguousIds.clear();
    this.recentRuns.clear();
    this.resultScanLens.clear();
    const turn = this.activeTurn;
    if (!turn) return;
    // 宿主回合的终局已由 prompt_result 收口；到这里仍开着的是**引擎自发回合**
    // （异步子代理结果注入 / goal 续跑 / todo 提醒，无 prompt_result）。
    this.settleTurn(turn.host ? 'end_turn' : 'background', {
      backgroundPending: false,
      ...(turn.host ? {} : { backgroundKind: 'task' as const, showStats: true }),
    });
  }

  // ---- 压缩

  // ---- 引擎自动重试（`auto_retry_*` 帧）
  //
  // 投影为既有 `turn.retry.*` 事件并标 `source:'engine'`，渲染层复用客户端重试的
  // 倒计时/取消 UI。与客户端 `SessionManager.turnRetries` 的关键差异：
  //   · **不登记 SessionManager 重试链**：重试由引擎在回合内自跑，回合未终结，
  //     客户端重试只在适配器 emit `error`（回合真失败）后启动——天然互斥，无双横幅。
  //   · **取消通道不同**：SessionManager.cancelAutoRetry 只认自有 map；引擎重试的
  //     取消必须走 RPC `abort_retry`（见 cancelEngineRetry）。
  //   · **不模拟倒计时**：只在收到真实帧时投影（nextAt = now + delayMs 供前端
  //     本地外推），下一 attempt 到达时引擎会发新的 auto_retry_start。

  /** 在途引擎重试的 retryId（`abort_retry` 无参数——引擎级单飞，存它只为去重）。 */
  private engineRetryId: string | undefined;
  /** 最近一次 auto_retry_start 的 attempt（回合收尾结算 exhausted 时需要 ≥1）。 */
  private engineRetryAttempts = 0;

  private onAutoRetryStart(frame: OmpFrame): void {
    const turnId = this.ensureTurn(false);
    const attempt = num(frame.attempt) ?? 1;
    const maxAttempts = num(frame.maxAttempts) ?? 10;
    const delayMs = num(frame.delayMs) ?? 0;
    const message = str(frame.errorMessage) ?? '';
    const errorId = num(frame.errorId);
    const retryId = errorId !== undefined ? `omp-retry-${errorId}` : 'omp-retry';
    this.engineRetryId = retryId;
    this.engineRetryAttempts = attempt;
    this.emit({
      type: 'turn.retry.scheduled',
      turnId,
      retryId,
      attempt,
      maxAttempts,
      delayMs,
      nextAt: Date.now() + delayMs,
      message,
    });
  }

  private onAutoRetryEnd(frame: OmpFrame): void {
    // 无在途重试 = 已被 cancelEngineRetry / 回合收尾结清：迟到 end 不再二次出账。
    if (!this.engineRetryId) return;
    const retryId = this.engineRetryId;
    this.engineRetryId = undefined;
    this.engineRetryAttempts = 0;
    const attempts = num(frame.attempt) ?? 1;
    if (frame.success === true) {
      this.emit({ type: 'turn.retry.recovered', turnId: this.ensureTurn(false), retryId, attempts, source: 'engine' });
      return;
    }
    this.emit({
      type: 'turn.retry.exhausted',
      turnId: this.ensureTurn(false),
      retryId,
      attempts,
      message: str(frame.finalError) ?? L('引擎自动重试失败', 'Engine auto-retry failed'),
      source: 'engine',
    });
  }

  /**
   * 在途引擎重试的**唯一结清口**：先 emit `turn.retry.*`，再清 id/attempts。
   * 顺序要求（契约：turn.ended 之前结清，cancel 也在清 id 前发事件）——
   * 先清 id 再 emit 会让监视器看到「重试已消失但从未结算」。
   */
  private settleEngineRetry(stopReason: string): void {
    const retryId = this.engineRetryId;
    if (!retryId) return;
    const turnId = this.activeTurn?.id ?? this.turnId;
    const attempts = Math.max(1, this.engineRetryAttempts);
    if (stopReason === 'cancelled') {
      this.emit({ type: 'turn.retry.cancelled', turnId, retryId });
    } else if (stopReason === 'error') {
      this.emit({
        type: 'turn.retry.exhausted',
        turnId,
        retryId,
        attempts,
        message: L('引擎自动重试未能完成', 'Engine auto-retry did not complete'),
        source: 'engine',
      });
    } else {
      this.emit({ type: 'turn.retry.recovered', turnId, retryId, attempts, source: 'engine' });
    }
    this.engineRetryId = undefined;
    this.engineRetryAttempts = 0;
  }

  /** 取消引擎侧在途自动重试（渲染层取消按钮 → SessionManager.cancelAutoRetry 对
   *  引擎重试无效，由适配器自行提供 RPC 通道）。无在途重试时为 no-op。 */
  async cancelEngineRetry(): Promise<void> {
    if (!this.engineRetryId) return;
    // 先结清投影（清 id 前发 cancelled），再发协议 abort。
    this.settleEngineRetry('cancelled');
    await this.requireTransport()
      .request({ type: 'abort_retry' }, { timeoutMs: CONTROL_REQUEST_TIMEOUT_MS })
      .catch((err: unknown) => {
        log.warn('engine.omp', 'abort_retry failed', { error: String(err) });
      });
  }

  // ---- 审批 / 提问

  private onExtensionUiRequest(frame: OmpFrame): void {
    const id = str(frame.id);
    const method = str(frame.method);
    if (!id || !method) return;
    if (method === 'select') {
      const rawOptions = frame.options;
      if (!Array.isArray(rawOptions) || rawOptions.length === 0) {
        // 无选项的 select 无法呈现 —— 记账并显式取消（不静默悬挂）。
        ompAudit('protocol-mismatch', 'select-without-options', frame);
        this.respondUi(id, { cancelled: true });
        return;
      }
      // 审批与提问共用 select 传输：判定看**原始** options（先过滤再判会把畸形数组
      // 洗成合法审批 —— 必须 fail-closed）。`Other (type your own)` 等提问选项
      // 不以 `Approve ` 开头，绝不可当审批吞掉。
      if (isToolApprovalOptions(rawOptions)) {
        this.onApprovalRequest(id, rawOptions, frame);
        return;
      }
      const options = rawOptions.filter((o): o is string => typeof o === 'string');
      if (options.length === 0) {
        ompAudit('protocol-mismatch', 'select-without-options', frame);
        this.respondUi(id, { cancelled: true });
        return;
      }
      this.onSingleValueRequest(id, frame);
      return;
    }
    if (method === 'ask') {
      this.onAskRequest(id, frame);
      return;
    }
    if (method === 'confirm' || method === 'input' || method === 'editor') {
      this.onSingleValueRequest(id, frame);
      return;
    }
    if (method === 'cancel') {
      // 引擎自身超时/主动关框：撤销对应挂起卡（否则残留对话框）。
      const targetId = str(frame.targetId) ?? id;
      this.withdrawRequest(targetId);
      return;
    }
    if (method === 'notify') {
      // 引擎通告（fire-and-forget，无需应答）：折进会话系统公告，不进审批面。
      const message = str(frame.message);
      if (message) {
        if (str(frame.notifyType) === 'error') this.emitError('engine', message, 'omp-notify-error');
        else this.emit({ type: 'system.notice', turnId: -1, text: message });
      }
      return;
    }
    if (IGNORED_UI_METHODS.has(method)) return;
    // 未识别的交互帧：不处理会让引擎挂住 —— 记账后显式取消（绝不静默悬挂）。
    ompAudit('unknown-event', `extension_ui_request:${method}`, frame);
    this.respondUi(id, { cancelled: true });
  }

  /** 撤销某个挂起请求（引擎 `cancel{targetId}` / 回合取消共用）。命中即收口卡面。 */
  private withdrawRequest(requestId: string): void {
    if (this.pendingApprovals.delete(requestId)) {
      this.emit({ type: 'permission.resolved', requestId });
      this.turnWatchdog.resume();
      return;
    }
    const step = this.askSteps.get(requestId);
    if (step) {
      this.askSteps.delete(requestId);
      const flow = this.askFlows.get(step.uiId);
      if (flow) this.askFlows.delete(step.uiId);
      // 引擎侧取消 = 该卡已不可能再作答：registry 显式结清（未答 → cancelled）。
      this.questions.settle(requestId, 'cancelled');
      this.emit({ type: 'permission.resolved', requestId, ...(this.questionEcho(requestId) ?? {}) });
      this.turnWatchdog.resume();
      return;
    }
    // 富 ask 的引擎侧取消可能按**整单 uiId** 到达（逐问卡的 requestId 是 `${uiId}#${idx}`）：
    // 整单撤掉，并逐张结清在册卡（未答 → cancelled）。
    if (this.askFlows.has(requestId)) {
      this.askFlows.delete(requestId);
      for (const [stepId, stepInfo] of [...this.askSteps]) {
        if (stepInfo.uiId !== requestId) continue;
        this.askSteps.delete(stepId);
        this.questions.settle(stepId, 'cancelled');
        this.emit({ type: 'permission.resolved', requestId: stepId, ...(this.questionEcho(stepId) ?? {}) });
      }
      this.turnWatchdog.resume();
      return;
    }
    const single = this.pendingSingles.get(requestId);
    if (single) {
      this.pendingSingles.delete(requestId);
      this.questions.settle(requestId, 'cancelled');
      this.emit({ type: 'permission.resolved', requestId, ...(this.questionEcho(requestId) ?? {}) });
      this.turnWatchdog.resume();
    }
  }

  // ---- 审批

  /**
   * 审批卡。`title` 是**唯一**正文通道（无 `body`/`toolCallId`），按
   * `approvalTitle.ts` 解析 bash/edit/write 的结构化信息做标题与正文分级；
   * 未知工具（含 `mcp__…` 宿主工具）原样透传正文，绝不吞掉卡片。
   * 选项按引擎给的审批选项族**逐项**出卡（18.14 的 session 变体不丢、不改写）。
   *
   * 无人值守与 YOLO 直接回确切 `Approve`；YOLO 等待空闲重启期间也经此通道即时生效。
   */
  private onApprovalRequest(id: string, options: string[], frame: OmpFrame): void {
    const rawTitle = str(frame.title);
    // 解析失败（title 没有 `Allow tool: ` 前缀 = 协议漂移）也要出卡：正文退化为原始 title，
    // 绝不因为「解析不了」就把审批吞成无声。
    const descriptor = parseToolApprovalTitle(rawTitle) ?? unknownApproval(rawTitle);
    if (this.approvalMode.autoApproves(this.opts.unattended)) {
      log.info('engine.omp', 'auto-approving permission request', {
        requestId: id,
        tool: descriptor?.toolName ?? 'unknown',
        reason: this.opts.unattended ? 'unattended' : 'yolo',
      });
      this.respondUi(id, { value: TOOL_APPROVAL_APPROVE });
      return;
    }
    this.pendingApprovals.set(id, { kind: 'approval', options, descriptor });
    this.turnWatchdog.pause(); // 等用户输入：挂起计时，绝不火灾
    const turnId = this.activeTurn ? this.activeTurn.id : this.turnId;
    const body = approvalBody(descriptor);
    this.emit({
      type: 'permission.request',
      turnId,
      requestId: id,
      isQuestion: false,
      title: approvalTitle(descriptor),
      ...(body ? { body } : {}),
      options: approvalOptionViews(options),
    });
    this.emit({ type: 'session.status', status: 'awaiting' });
  }

  // ---- 富 ask 表单（`set_ask_dialog` 已开）

  /**
   * `extension_ui_request{method:"ask", questions:[...]}` —— 一帧整单。
   *
   * CS 的提问卡是**逐问一卡**（与旧 omp ACP 的 `q<N>` 逐问流程同构：`(n/N)` 进度、
   * `canBack` 回切、单选/多选/自由文本），但引擎要求的应答是**一次整单**
   * `answers[]`（长度与顺序必须与 questions 逐一对应，否则引擎抛错）。故本适配器：
   * 逐问出卡收集 → 最后一问答完一次性 `answers[]` 回包。
   *
   * 无人值守：全部按 `recommended`（越界退首项）自动作答，**不出卡**（防回合 abort）。
   */
  private onAskRequest(id: string, frame: OmpFrame): void {
    const { questions, dropped } = parseAskQuestions(frame);
    if (dropped > 0) ompAudit('parse-error', 'ask-question-dropped', { requestId: id, dropped });
    if (questions.length === 0) {
      // 无有效提问：引擎会因 answers 长度不符抛错 → 显式取消（ask 取消 = abort 该回合）。
      ompAudit('parse-error', 'ask-without-questions', frame);
      this.respondUi(id, { cancelled: true });
      return;
    }
    if (this.opts.unattended) {
      log.info('engine.omp', 'unattended: auto-answering ask form', {
        requestId: id,
        questions: questions.length,
      });
      this.respondUi(id, { answers: questions.map((question) => autoAnswerFor(question)) });
      return;
    }
    const flow: AskFlow = { uiId: id, questions, step: 0 };
    this.askFlows.set(id, flow);
    this.surfaceAskStep(flow, 0);
  }

  /** 逐问出卡（标题带 `(n/N)` 进度；第 2 问起 `canBack`）。 */
  private surfaceAskStep(flow: AskFlow, idx: number): void {
    const question = flow.questions[idx];
    if (!question) return;
    flow.step = idx;
    const requestId = askStepRequestId(flow.uiId, idx);
    const options: PermissionOptionView[] = question.options.map((option) => ({
      optionId: option.label,
      name: option.label,
      kind: 'allow_once',
    }));
    // 「跳过」必须是一个**显式选项**：`{cancelled:true}` 在 RPC 面 = abort 整回合
    // （10 号探针 §6），不能用来表达「这题不答」；跳过走空 `selectedOptions`。
    options.push({ optionId: SKIP_OPTION_ID, name: L('跳过', 'Skip'), kind: 'reject_once' });
    const turnId = this.activeTurn ? this.activeTurn.id : this.turnId;
    // 出卡即落 registry：待答状态单一真源；索引只回答「属于整单的第几问」。
    // 同一 pending 卡重复 open 幂等（不重置作答），结清后同 id 再开为新代。
    this.questions.open(requestId, {
      options,
      multi: question.multi,
      ...(question.header === undefined ? {} : { header: question.header }),
      flowId: flow.uiId,
      turnId,
    });
    this.askSteps.set(requestId, { kind: 'ask-step', uiId: flow.uiId, idx });
    const recommended = recommendedLabel(question);
    const bodyLines = [
      question.header ?? '',
      ...question.options
        .filter((option) => option.description)
        .map((option) => `• ${option.label} — ${option.description}`),
      recommended ? L(`推荐：${recommended}`, `Recommended: ${recommended}`) : '',
    ].filter((line) => line.length > 0);
    const prefix = flow.questions.length > 1 ? `(${idx + 1}/${flow.questions.length}) ` : '';
    this.turnWatchdog.pause();
    this.emit({
      type: 'permission.request',
      turnId,
      requestId,
      isQuestion: true,
      ...(question.multi ? { multiSelect: true } : {}),
      ...(idx > 0 ? { canBack: true } : {}),
      title: `${prefix}${question.question}`,
      ...(bodyLines.length > 0 ? { body: bodyLines.join('\n') } : {}),
      options,
    });
    this.emit({ type: 'session.status', status: 'awaiting' });
  }

  /**
   * 单问作答。作答与收卡结论都先落 `QuestionRegistry`（唯一写入口），再由账回带：
   *   · `__back__`（`ASK_BACK_OPTION_ID`）→ 回上一题（当前卡未答按取消收卡，同一
   *     requestId 重出前卡；首题没有上一题 → 按显式跳过兜底）；
   *   · 无选项无 note（UI 取消）→ 整单 `{cancelled:true}`（引擎 abort 该回合，与 Esc 同义）；
   *   · `skip` → 该问空 `selectedOptions`（账上记「空答案」的显式跳过，回合继续）；
   *   · note（自由文本）→ `customInput`（单选下 note 独占答案，见 `askForm.askAnswerFor`）。
   */
  private answerAskStep(
    pending: PendingQuestion,
    requestId: string,
    optionId: string | string[] | undefined,
    note: string | undefined,
  ): void {
    const flow = this.askFlows.get(pending.uiId);
    const state = this.questions.get(requestId);
    // 已结清 / flow 已撤：迟到或重复作答幂等丢弃（不重复回包、答案不回退 —— 契约 521）。
    if (!flow || state === undefined || state.status !== 'pending') {
      this.askSteps.delete(requestId);
      this.questions.settle(requestId, 'cancelled');
      return;
    }
    const noteText = note?.trim();
    const raw = Array.isArray(optionId) ? optionId.filter((o) => typeof o === 'string') : optionId;
    const selectedRaw: string[] = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
    const question = flow.questions[pending.idx];

    if (!noteText && selectedRaw.length === 1 && selectedRaw[0] === ASK_BACK_OPTION_ID) {
      if (pending.idx > 0) {
        // 回上一题：当前卡未答 → 取消口径收卡（裸 resolved），同一 requestId 重出前卡；
        // registry 重开为新代，旧答案不会串到新卡。
        this.questions.settle(requestId, 'cancelled');
        this.askSteps.delete(requestId);
        this.emit({ type: 'permission.resolved', requestId });
        this.surfaceAskStep(flow, pending.idx - 1);
        return;
      }
      // 首题没有上一题 —— 按「显式跳过」兜底（`__back__` 不是引擎选项，不能下发）。
      this.settleAskAnswer(requestId, { selected: [] });
      if (flow.questions.length > pending.idx + 1) this.surfaceAskStep(flow, pending.idx + 1);
      else this.finishAskFlow(flow);
      return;
    }

    if (!noteText && selectedRaw.length === 0) {
      // 取消 = abort 整回合：整单只发一帧 cancelled，并收口全部逐问卡（不留 pending）。
      this.questions.settle(requestId, 'cancelled');
      this.askSteps.delete(requestId);
      this.askFlows.delete(pending.uiId);
      this.respondUi(pending.uiId, { cancelled: true });
      this.emit({ type: 'permission.resolved', requestId });
      this.settleOpenQuestions('cancel');
      if (this.activeTurn) this.emit({ type: 'session.status', status: 'running' });
      return;
    }

    if (!question) {
      this.questions.settle(requestId, 'cancelled');
      this.askSteps.delete(requestId);
      return;
    }
    // `skip` 是适配器本地显式选项 —— 绝不能当引擎选项 label 下发；note 在单选下独占
    // 答案（`askAnswerFor` 同口径），多选允许选项叠加自由文本。
    const selected = selectedRaw.filter((id) => id !== SKIP_OPTION_ID);
    this.settleAskAnswer(requestId, {
      selected: noteText !== undefined && !question.multi ? [] : selected,
      ...(noteText === undefined ? {} : { custom: noteText }),
    });

    if (pending.idx + 1 < flow.questions.length) {
      this.surfaceAskStep(flow, pending.idx + 1);
      return;
    }
    this.finishAskFlow(flow);
  }

  /**
   * 单问作答落账 + 收卡：答案先写 registry（唯一写入口），收卡载荷由账回带。
   * 结论也由 registry 推导（空 selected 无 custom = `skipped`；否则 `answered`）——
   * 因此显式跳过会回带 `optionId:'skip'`，不会退化成「没答」。
   */
  private settleAskAnswer(requestId: string, answer: QuestionAnswerInput): void {
    this.questions.answer(requestId, answer);
    this.questions.settle(requestId, 'answered');
    this.askSteps.delete(requestId);
    this.emit({
      type: 'permission.resolved',
      requestId,
      ...(this.questionEcho(requestId) ?? {}),
    });
  }

  /**
   * 收齐作答：一次整单回包（`answers[]` 顺序与 questions 逐一对应，否则引擎抛错）。
   * 每问答案从 registry 的账推导（不另存一份作答表）：已答卡按最后写入的答案，
   * 显式跳过 = 空 `selectedOptions`，多选保留选项叠加的自由文本。
   */
  private finishAskFlow(flow: AskFlow): void {
    const answers = flow.questions.map((question, idx) => {
      const answer = this.questions.get(askStepRequestId(flow.uiId, idx))?.answer;
      return askAnswerFor(question, {
        options: answer === undefined ? [] : [...answer.selected],
        ...(answer?.custom === undefined ? {} : { note: answer.custom }),
      });
    });
    this.askFlows.delete(flow.uiId);
    this.respondUi(flow.uiId, { answers });
    if (this.activeTurn) this.emit({ type: 'session.status', status: 'running' });
  }

  /**
   * 从 registry 的作答账生成 `permission.resolved` 回带载荷（**唯一回带点**）。
   * - 有选项：单选回字符串 / 多选或多值回数组，原样给折叠层；
   * - 只有自定义文本：回 `note`（与既有 note 语义一致）；
   * - 显式跳过（空 selected、无 custom）：回 `optionId:'skip'` —— 这是「已跳过」的
   *   显式结论，不是「没答」；裸事件会被折叠层按未答=取消处理（契约 521）；
   * - 无答案（取消 / 终态收口）：不伪造载荷。
   */
  private questionEcho(requestId: string): { optionId?: string | string[]; note?: string } | undefined {
    const state = this.questions.get(requestId);
    const answer = state?.answer;
    if (state === undefined || answer === undefined) return undefined;
    if (answer.selected.length > 0) {
      const optionId =
        state.multi || answer.selected.length > 1 ? [...answer.selected] : answer.selected[0]!;
      return { optionId, ...(answer.custom === undefined ? {} : { note: answer.custom }) };
    }
    if (answer.custom !== undefined) return { note: answer.custom };
    return { optionId: SKIP_OPTION_ID };
  }

  /**
   * 回合终态 / 取消 / dispose / 换代 / 进程退出：仍 pending 的提问卡显式结清，绝不留
   * 悬空（已答卡按答案结算，未答按原因落 `skipped`/`cancelled`）。
   *
   * `askSteps` / `pendingSingles` / `askFlows` 不承载未答状态，随结清一并移除（迟到帧
   * 不会再路由到已撤的卡）。本方法**不发** `permission.resolved`：回合终态的未答卡由
   * 折叠层在 `turn.ended` 收口；需要卡面事件收口的出口（取消 / dispose / 换代 / 引擎
   * 退出）走 `withdrawPendingInputs`（先调本方法，再逐张回带答案）。
   */
  private settleOpenQuestions(reason: QuestionSettleReason): readonly QuestionState[] {
    const settled = this.questions.settleOpen(reason);
    // 索引清理按 registry 的**当前状态**而不是只按本次结清集：已答卡的索引也要掉，
    // 否则会留下一条能路由迟到作答的假 pending。
    for (const requestId of [...this.askSteps.keys()]) {
      if (this.questions.get(requestId)?.status !== 'pending') this.askSteps.delete(requestId);
    }
    for (const requestId of [...this.pendingSingles.keys()]) {
      if (this.questions.get(requestId)?.status !== 'pending') this.pendingSingles.delete(requestId);
    }
    for (const [uiId] of [...this.askFlows]) {
      const stillOpen = [...this.askSteps.values()].some((step) => step.uiId === uiId);
      if (!stillOpen) this.askFlows.delete(uiId);
    }
    if (settled.length > 0) {
      log.debug('engine.omp', 'settled open questions', {
        reason,
        count: settled.length,
        answered: settled.filter((state) => state.outcome === 'answered').length,
      });
    }
    return settled;
  }

  // ---- 单值帧（select 回退 / confirm / input / editor）

  /**
   * 单值交互帧 → 提问卡。回退路径（askDialog 关时的逐题 select + editor）也走这里：
   * 选项里的 `Other (type your own)` 选中后引擎会追发 `editor`，本适配器把 editor
   * 也当一张（无选项）提问卡，作答文本经 `value` 回填。
   * 无人值守：select 取首项、confirm 回 `confirmed:true`、input/editor **回取消**
   * （没有文本可自动编造 —— 红线：绝不替用户编造答案）。
   */
  private onSingleValueRequest(id: string, frame: OmpFrame): void {
    const question = parseGenericQuestion(frame);
    if (!question) {
      ompAudit('unknown-event', `extension_ui_request:${str(frame.method) ?? '?'}`, frame);
      this.respondUi(id, { cancelled: true });
      return;
    }
    if (this.opts.unattended) {
      this.respondUi(id, autoResponseFor(question));
      return;
    }
    this.turnWatchdog.pause();
    const options: PermissionOptionView[] =
      question.method === 'confirm'
        ? [
            { optionId: 'yes', name: L('是', 'Yes'), kind: 'allow_once' },
            { optionId: 'no', name: L('否', 'No'), kind: 'reject_once' },
          ]
        : question.options.map((label) => ({ optionId: label, name: label, kind: 'allow_once' }));
    const bodyParts = [
      question.message ?? '',
      question.placeholder ? L(`占位提示：${question.placeholder}`, `Placeholder: ${question.placeholder}`) : '',
      question.prefill ? L(`预填：${question.prefill}`, `Prefilled: ${question.prefill}`) : '',
    ].filter((part) => part.length > 0);
    const turnId = this.activeTurn ? this.activeTurn.id : this.turnId;
    // 出卡即落 registry：select 回退 / confirm / input / editor 与富 ask 同为提问面，
    // 待答状态单一真源（索引 `pendingSingles` 只存回包所需的协议原文）。
    this.questions.open(id, { options, turnId });
    this.pendingSingles.set(id, { question, uiId: id });
    this.emit({
      type: 'permission.request',
      turnId,
      requestId: id,
      isQuestion: true,
      title: question.title || defaultSingleTitle(question.method),
      ...(bodyParts.length > 0 ? { body: bodyParts.join('\n') } : {}),
      options,
    });
    this.emit({ type: 'session.status', status: 'awaiting' });
  }

  private answerSingleQuestion(
    requestId: string,
    pending: PendingSingle,
    optionId: string | string[] | undefined,
    note: string | undefined,
  ): void {
    const state = this.questions.get(requestId);
    // 已结清 / 未知：迟到或重复作答幂等丢弃（不重复回包、答案不回退 —— 契约 521）。
    if (state === undefined || state.status !== 'pending') {
      this.pendingSingles.delete(requestId);
      return;
    }
    this.pendingSingles.delete(requestId);
    const noteText = note?.trim();
    const selected = Array.isArray(optionId) ? optionId[0] : optionId;
    const response = singleValueResponse(pending.question, selected, noteText);
    if (response === undefined) {
      // 选项无法映射 → 引擎侧取消；未形成答案，registry 按取消口径收卡。
      this.questions.settle(requestId, 'cancelled');
      this.respondUi(pending.uiId, { cancelled: true });
      if (selected !== undefined) {
        ompAudit('protocol-mismatch', 'ui-option-unmapped', {
          requestId,
          method: pending.question.method,
          optionId: selected,
        });
      }
    } else {
      // 作答先落 registry（唯一写入口）：收卡载荷由账回带，答案不因收卡/终态丢失。
      this.questions.answer(requestId, {
        selected: selected === undefined ? [] : [selected],
        ...(noteText === undefined ? {} : { custom: noteText }),
      });
      this.questions.settle(requestId, 'answered');
      this.respondUi(pending.uiId, response);
    }
    // 已作答卡一律从 registry 回带；映射失败时保留既有的「尝试值原样回显」诊断行为。
    const echo: { optionId?: string | string[]; note?: string } | undefined =
      response === undefined
        ? {
            ...(selected === undefined ? {} : { optionId: selected }),
            ...(noteText === undefined ? {} : { note: noteText }),
          }
        : this.questionEcho(requestId);
    this.emit({ type: 'permission.resolved', requestId, ...(echo ?? {}) });
    if (this.activeTurn) this.emit({ type: 'session.status', status: 'running' });
  }

  // ---- 宿主工具（MCP）桥

  /**
   * 建桥（`OmpHostToolsBridge.connect`）+ 注册。任一失败**只记账不阻断启动**
   * —— 宿主工具是可选面，会话本体必须起来（红线 1 的记账半边照旧）。
   */
  private async setupHostTools(): Promise<void> {
    const specs = this.opts.hostMcpServers;
    if (!specs || specs.length === 0) return;
    this.hostTools = await OmpHostToolsBridge.connect(specs, {
      cwd: this.opts.cwd,
      audit: (kind, detail, raw) => ompAudit(kind, detail, raw),
      warn: (message, data) => log.warn('engine.omp', message, data ?? {}),
    }).catch((err: unknown) => {
      ompAudit('rejected-method', 'host-tools-bridge-connect-failed', String(err));
      return undefined;
    });
    await this.registerHostTools();
  }

  /**
   * 把桥的工具目录注册进引擎（`set_host_tools`）。
   *
   * **必须校验成功位**（11 号探针 V3/V5/V6/V7）：注册失败引擎不报错给模型，
   * 忽略 `success` 就把「注册被拒」读成「引擎支持」—— 宿主工具永不出现（红线 1 的
   * 教科书形态）。失败时**本地注册集必须作废**（引擎是整批原子 + 失败保留旧集，
   * 本地留着会出现「模型看得见的名字」与「引擎实际注册的名字」静默分叉）。
   */
  private async registerHostTools(): Promise<void> {
    const bridge = this.hostTools;
    if (!bridge) return;
    if (bridge.definitions.length === 0) return;
    const names = bridge.definitions.map((definition) => definition.name);
    try {
      const res = await this.requireTransport().request(
        { type: 'set_host_tools', tools: bridge.definitions },
        { timeoutMs: CONTROL_REQUEST_TIMEOUT_MS },
      );
      if (res.success !== true) {
        ompAudit('rejected-method', 'host-tools-register-rejected', {
          detail: str(res.error) ?? res,
          tools: names,
        });
        await this.closeHostTools();
        return;
      }
      log.info('engine.omp', 'host tools registered', { count: names.length });
    } catch (err) {
      ompAudit('rejected-method', 'host-tools-register-failed', String(err));
      await this.closeHostTools();
    }
  }

  /** 关闭桥（幂等）：在途调用已由 `settleHostCalls` 取消。 */
  private async closeHostTools(): Promise<void> {
    const bridge = this.hostTools;
    this.hostTools = undefined;
    await bridge?.close().catch(() => undefined);
  }

  private onHostToolCall(frame: OmpFrame): void {
    const callId = str(frame.id);
    const toolName = str(frame.toolName);
    if (!callId || !toolName) {
      ompAudit('parse-error', 'host_tool_call-incomplete', frame);
      return;
    }
    const pending: PendingHostCall = {
      callId,
      toolCallId: str(frame.toolCallId) ?? '',
      toolName,
      controller: new AbortController(),
      canceled: false,
    };
    this.pendingHostCalls.set(callId, pending);
    const args = isRecord(frame.arguments) ? frame.arguments : {};
    void this.executeHostCall(pending, args).catch((err: unknown) => {
      log.warn('engine.omp', 'host tool call failed', { toolName, detail: String(err) });
    });
  }

  private async executeHostCall(pending: PendingHostCall, args: Record<string, unknown>): Promise<void> {
    let outcome: HostToolCallOutcome;
    try {
      const bridge = this.hostTools;
      if (!bridge || !bridge.has(pending.toolName)) {
        outcome = {
          content: [
            {
              type: 'text',
              text: `Host tool "${pending.toolName}" is not registered (CyberSlots did not publish it)`,
            },
          ],
          isError: true,
        };
      } else {
        outcome = await bridge.call(pending.toolName, args, {
          signal: pending.controller.signal,
          // 进度 1:1 转 `host_tool_update`（11 号探针 V17）；取消/中止后**禁再发**
          // （引擎侧 cancel 与结果是互斥的）。
          onProgress: (partial) => {
            if (pending.canceled || pending.controller.signal.aborted) return;
            this.respondUiLike({
              type: 'host_tool_update',
              id: pending.callId,
              partialResult: {
                content: partial.content,
                ...(partial.details !== undefined ? { details: partial.details } : {}),
              },
            });
          },
        });
      }
    } catch (err) {
      if (pending.canceled || pending.controller.signal.aborted) return;
      outcome = {
        content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
        isError: true,
      };
    } finally {
      this.pendingHostCalls.delete(pending.callId);
    }
    if (pending.canceled || pending.controller.signal.aborted) return;
    this.sendHostToolResult(pending.callId, outcome);
  }

  /**
   * 回包形态（11 号探针 V13/V15/V16）：`result` 恒 `{content, details?}`，
   * **错误在帧级 `isError`**（塞进 result 会被引擎丢掉）。
   *
   * **按出站帧预算收敛**：`host_tool_result` 走 `respondUiLike` 裸发，超 `maxFrameBytes`
   * 时 `send()` 抛错被吞成 warn —— 引擎既收不到结果、又**无协议级超时**（32 报告
   * §4.4-14/§25 实测挂 12s 零帧），整个回合挂死。故超限时**收敛为一条显式错误通告**
   * （`isError:true`）并记账，绝不静默丢帧。
   */
  private sendHostToolResult(id: string, outcome: HostToolCallOutcome): void {
    const transport = this.transport;
    if (!transport) return;
    const budget = transport.maxOutboundBytes;
    const full: OmpFrame = {
      type: 'host_tool_result',
      id,
      result: {
        content: outcome.content,
        ...(outcome.details !== undefined ? { details: outcome.details } : {}),
      },
      ...(outcome.isError ? { isError: true } : {}),
    };
    // 预算未知（非真 OmpTransport）不臆断：按原样发（传输层自身的超限检查 + 新加的
    // 审计仍是兜底）——绝不在「无法判定」时把结果一律截断。
    if (!Number.isFinite(budget) || budget <= 0 || frameBytes(full) <= budget) {
      this.respondUiLike(full);
      return;
    }
    const bytes = frameBytes(full);
    ompAudit('protocol-mismatch', 'host-tool-result-over-limit', { id, bytes, limit: budget });
    log.warn('engine.omp', 'host tool result exceeded outbound frame budget — truncated', { id, bytes, limit: budget });
    this.respondUiLike({
      type: 'host_tool_result',
      id,
      result: {
        content: [
          {
            type: 'text',
            text: L(
              `宿主工具结果超过传输上限（${budget}B）已被截断；请缩小请求范围后重试`,
              `Host tool result exceeded the ${budget}B transport limit and was truncated; retry with a narrower request`,
            ),
          },
        ],
      },
      isError: true,
    });
  }

  /** 引擎取消某个在途宿主工具调用（`targetId` = `host_tool_call.id`）。cancel 后**禁再回包**。 */
  private onHostToolCancel(frame: OmpFrame): void {
    const targetId = str(frame.targetId);
    if (!targetId) return;
    const pending = this.pendingHostCalls.get(targetId);
    if (!pending) return;
    pending.canceled = true;
    pending.controller.abort(new Error(`host tool call ${targetId} cancelled by the engine`));
    this.pendingHostCalls.delete(targetId);
  }

  /**
   * 引擎请求宿主读/写一个 **URI scheme**（attachment / resource，wire frames.ts:270-291
   * `HostUriRequest{id,operation,url,content?}`）——引擎会等 `host_uri_result`。
   *
   * CS **不发布任何 URI scheme**（只发布 host tools，见 plan 决策 ④），故必须**显式回包**
   * `host_uri_result{isError:true}`：不回会让引擎永久悬挂等结果（协议级无超时兜底）。
   * 若未来接入 URI scheme，这里是**唯一**扩展点。
   */
  private onHostUriRequest(frame: OmpFrame): void {
    const id = str(frame.id);
    if (!id) {
      ompAudit('parse-error', 'host_uri_request-without-id', frame);
      return;
    }
    ompAudit('rejected-method', 'host-uri-scheme-unsupported', {
      operation: str(frame.operation) ?? '',
      url: str(frame.url) ?? '',
    });
    this.respondUiLike({
      type: 'host_uri_result',
      id,
      isError: true,
      error: 'Cyberslots publishes no URI schemes',
    });
  }

  // ---- 配置 / 通知 / 错误

  private onThinkingLevelChanged(frame: OmpFrame): void {
    const level = str(frame.thinkingLevel);
    if (!level) return;
    this.currentThinkingLevel = level;
    this.emit({
      type: 'thinking.update',
      current: level,
      available: this.modelEfforts ?? [],
      ...(this.currentModelId ? { model: this.currentModelId } : {}),
    });
  }

  private onConfigUpdate(frame: OmpFrame): void {
    // `config_update` 由 slash 命令（/model、/switch、/move）触发，载荷含完整 ModelInfo
    // + thinkingLevel（32 报告 §06i）。**不是** `set_thinking_level` 的回执。
    const model = isRecord(frame.model) ? frame.model : undefined;
    if (model) {
      this.applyModelInfo(model);
      const key = this.modelKeyOf(model);
      if (key) {
        this.currentModelId = key;
        this.emit({ type: 'models.update', current: key, available: this.modelValues });
        void this.refreshContextUsage('model-switch');
      }
    }
    const level = str(frame.thinkingLevel);
    if (level) {
      this.emit({
        type: 'thinking.update',
        current: level,
        available: this.modelEfforts ?? [],
        ...(this.currentModelId ? { model: this.currentModelId } : {}),
      });
    }
  }

  private onSessionInfoUpdate(frame: OmpFrame): void {
    const title = str(frame.title);
    if (title) this.emit({ type: 'session.meta', patch: { title } });
  }

  private onNotice(frame: OmpFrame): void {
    const level = str(frame.level) ?? 'info';
    const message = str(frame.message) ?? '';
    if (!message) return;
    if (level === 'error') {
      this.emitError('engine', message, 'omp-notice-error');
      return;
    }
    // info/warning：CS 无「引擎通告」专属事件，折进会话内系统公告（turnId -1 哨兵）。
    this.emit({ type: 'system.notice', turnId: -1, text: message });
  }

  private onExtensionError(frame: OmpFrame): void {
    const message = str(frame.message) ?? str(frame.error) ?? L('引擎扩展报错', 'Engine extension error');
    this.emitError('engine', message, 'omp-extension-error');
  }

  private onRpcFrameError(frame: OmpFrame): void {
    const message = str(frame.message) ?? str(frame.error) ?? L('RPC 帧错误', 'RPC frame error');
    // 协议级异常：记账 + 显式报错（红线 1），进错误链（回合仍由后续帧收尾）。
    ompAudit('protocol-mismatch', 'rpc_frame_error', frame);
    this.emitError('engine', message, 'omp-frame-error');
  }

  // ---------------------------------------------------------------- turn 状态机

  /** 确保有开放回合；无则按 `host` 语义开一个（自发回合 host=false）。返回 turnId。 */
  private ensureTurn(host: boolean): number {
    if (this.activeTurn) return this.activeTurn.id;
    return this.openTurn(host);
  }

  private openTurn(host: boolean): number {
    this.turnId += 1;
    const id = this.turnId;
    this.turnUsage.reset();
    this.turnTextBuffer = '';
    this.turnTextTail = '';
    this.turnTextSinceTool = '';
    this.turnToolCallIds.clear();
    this.textToolAnomaly = undefined;
    this.turnFailure = undefined;
    this.turnDurationObservedMs = undefined;
    this.activeTurn = { id, host, startedAt: Date.now(), backgroundPending: false };
    this.turnWatchdog.arm();
    this.emit({ type: 'turn.started', turnId: id });
    this.emit({ type: 'session.status', status: 'running' });
    return id;
  }

  /**
   * 致命失败「当正文流回」的兜底改判（红线 9）。RPC 的结构化信号（`stopReason:"error"` /
   * `errorId` 位掩码）**优先**，只有整段文本尾部命中失败签名 / 工具调用回执 dump 时才改判
   * （误伤代价仅一次自动重试）。**不发 `contextLost`** —— 引擎上下文完好。
   */
  private detectTurnTextFailure(stopReason: string): TurnFailure | undefined {
    // 只认引擎自称正常收尾：用户中止（cancelled）等已是非正常信号，重复改判会误报。
    if (stopReason !== 'end_turn' && stopReason !== 'background') return undefined;
    const head = this.turnTextBuffer.trim();
    const generation = GENERATION_FAILED_RE.exec(head);
    if (generation) {
      return { message: L('上游生成失败（模型未产出可用回复）', 'Upstream generation failed'), code: 'omp-generation-failed' };
    }
    // 伪工具转录（2026-10-18 事故）：模型把 `glob path=…` / `read "…"` 写成
    // ```cmd 围栏正文，整回合零真实 toolCall，却继续编造测试通过/提交 SHA。
    // 判据本体在 `../ompShared/textToolTranscriptGuard`（omp ACP 共用同一份）。
    // 只对宿主 prompt 回合判：引擎自发回合的正文可能夹带子代理输出，误伤面更大。
    if (this.activeTurn?.host) {
      const transcript = detectOmpTextToolTranscriptStall({
        textSinceLastTool: this.turnTextSinceTool,
        realToolCalls: this.turnToolCallIds.size,
        stopReason,
      });
      if (transcript) {
        this.textToolAnomaly = transcript;
        const claimCount = transcript.claims.commit + transcript.claims.tests + transcript.claims.typecheck;
        if (transcript.reason === 'no-real-tool-calls') {
          log.warn('engine.omp', 'text tool transcript detected in turn text', {
            turnId: this.activeTurn.id,
            blocks: transcript.blocks,
            chars: transcript.chars,
            claims: claimCount,
            realToolCalls: this.turnToolCallIds.size,
          });
          ompAudit('transcript-anomaly', 'text-tool-transcript', {
            blocks: transcript.blocks,
            chars: transcript.chars,
            claims: transcript.claims,
            realToolCalls: this.turnToolCallIds.size,
          });
          return {
            message: claimCount > 0
              ? L(
                  `模型把工具调用写成了文本，且没有真正执行（检测到 ${transcript.blocks} 处伪工具转录；其中 ${claimCount} 处声称测试/提交已完成，未证实）；将自动重试续跑一次。`,
                  `The model wrote tool calls as text without executing them (${transcript.blocks} pseudo tool transcripts; ${claimCount} claimed test/commit completion, unverified); retrying once automatically.`,
                )
              : L(
                  `模型把工具调用写成了文本，且没有真正执行（检测到 ${transcript.blocks} 处伪工具转录）；将自动重试续跑一次。`,
                  `The model wrote tool calls as text without executing them (${transcript.blocks} pseudo tool transcripts); retrying once automatically.`,
                ),
            code: 'omp-text-tool-transcript',
            transient: true,
            retryText: TEXT_TOOL_TRANSCRIPT_RETRY_TEXT,
            retryDisplayText: L('自动重试：纠正伪工具转录', 'Auto-retry: correcting pseudo tool transcript'),
            retryMaxAttempts: TEXT_TOOL_TRANSCRIPT_RETRY_MAX_ATTEMPTS,
          };
        }
        // 本回合做过真实工具：伪转录只是中途噪声，**不能整段重试**（会重做
        // 已完成的真实工作）；只记账，继续走后续失败判据。
        log.warn('engine.omp', 'pseudo tool transcript after real tool calls (audit only)', {
          turnId: this.activeTurn.id,
          blocks: transcript.blocks,
          chars: transcript.chars,
          realToolCalls: this.turnToolCallIds.size,
        });
        ompAudit('transcript-anomaly', 'text-tool-transcript-noise', {
          blocks: transcript.blocks,
          chars: transcript.chars,
          claims: transcript.claims,
          realToolCalls: this.turnToolCallIds.size,
        });
        this.textToolAnomaly = undefined;
      }
    }
    // 尾沿缓冲（非头截断缓冲）：dump 可达 3KB+ 且可跨帧投递。
    if (endsWithToolCallEcho(this.turnTextTail)) {
      return { message: L('引擎以工具调用回执收尾（疑似畸形调用被当正文）', 'Turn ended on a tool-call echo dump'), code: 'omp-tool-call-echo' };
    }
    return undefined;
  }

  private settleTurn(
    stopReason: string,
    extra: { backgroundPending?: boolean; backgroundKind?: 'compact' | 'goal-idle' | 'task'; showStats?: boolean },
  ): void {
    const turn = this.activeTurn;
    if (!turn) return;
    this.toolPlaceholders.close(turn.id);
    let finalStop = stopReason;
    // 结构化信号缺席时才做文本兜底改判；命中即补一条 provider error 并把回合改判为 error。
    if (!this.turnFailure) {
      const textFailure = this.detectTurnTextFailure(stopReason);
      if (textFailure) {
        this.turnFailure = textFailure;
        this.emitError('provider', textFailure.message, textFailure.code, textFailure.status, textFailure.transient, {
          text: textFailure.retryText,
          displayText: textFailure.retryDisplayText,
          maxAttempts: textFailure.retryMaxAttempts,
        });
        finalStop = 'error';
      }
    }
    this.activeTurn = undefined;
    this.turnWatchdog.disarm();
    // 回合终态出口：仍 pending 的提问卡已不可能再作答 —— 显式结清（未答按停因落
    // skipped/cancelled，已答按答案结算），绝不把 pending 留给下一回合（QuestionRegistry
    // 硬语义）。卡面由折叠层在 `turn.ended` 收口，这里不额外发 resolved 事件。
    this.settleOpenQuestions(
      finalStop === 'cancelled' ? 'cancel' : finalStop === 'error' ? 'error' : 'turn-end',
    );
    // 回合终结 ⇒ 引擎重试链必须先结清（emit 在 turn.ended 之前），再清投影态。
    this.settleEngineRetry(finalStop);
    this.currentMessageId = undefined;
    const usage = this.finishUsage();
    const durationMs = Date.now() - turn.startedAt;
    this.emit({
      type: 'turn.ended',
      turnId: turn.id,
      stopReason: finalStop,
      ...(usage ? { usage } : {}),
      durationMs,
      ...(this.turnDurationObservedMs !== undefined ? { apiDurationMs: this.turnDurationObservedMs } : {}),
      // 引擎自报的“还有后台工作”之外，再把共享账本的存活数并进来（红线 2：账本只增不减
      // 会挂整夜；这里让 turn.ended 的 backgroundPending 与账本同源）。
      ...(extra.backgroundPending || this.bgLedger.hasPending() ? { backgroundPending: true } : {}),
      ...(extra.backgroundKind ? { backgroundKind: extra.backgroundKind } : {}),
      ...(extra.showStats ? { showStats: true } : {}),
    });
    this.emit({ type: 'session.status', status: 'idle' });
    const pending = this.pendingPrompt;
    if (pending && pending.turnId === turn.id) {
      this.pendingPrompt = undefined;
      pending.resolve();
    }
    this.approvalMode.turnSettled();
    // 回合收尾后拉一次真实上下文水位（RPC 无事件通道）。
    void this.refreshContextUsage(undefined);
  }

  /** 结算行：上下文水位先入 `setContext`，`finish()` 才会带上 `contextUsed`/`contextMax`。 */
  private finishUsage(): UsageInfo | undefined {
    // 结算前**先收子代理增量**（omp 惯例，见 EngineAdapter.snapshotInFlightUsage 注释）：
    // 否则中断/后台回合的子代理 token 会整块漏账。
    this.harvestSubagentUsage();
    const used = this.lastUsage?.used;
    const max = this.engineContextWindow || this.fallbackContextWindow || undefined;
    this.turnUsage.setContext(used !== undefined || max !== undefined ? { used, max } : undefined);
    return this.turnUsage.finish();
  }

  // ---------------------------------------------------------------- 看门狗

  private onTurnWatchdogFire(min: number): void {
    if (!this.activeTurn) return;
    log.warn('engine.omp', 'turn watchdog fired — no protocol activity', {
      idleMin: min,
      turnId: this.activeTurn.id,
    });
    this.emit({
      type: 'error',
      turnId: this.activeTurn.id,
      source: 'client',
      message: L(
        `omp 回合无响应（${min} 分钟无活动），已发送中断信号`,
        `omp turn unresponsive (no activity for ${min} min) — interrupt sent`,
      ),
      code: 'watchdog-idle-timeout',
      transient: true,
    });
    void this.cancel().catch(() => undefined);
  }

  private onTurnWatchdogKill(): void {
    if (!this.activeTurn) return;
    log.warn('engine.omp', 'cancel failed to recover the turn — disposing engine');
    this.emit({
      type: 'error',
      turnId: this.activeTurn.id,
      source: 'client',
      message: L(
        'omp 中断无效，已结束引擎进程（下次发消息自动恢复会话）',
        'omp interrupt ineffective — engine disposed (session auto-resumes on next message)',
      ),
      code: 'watchdog-kill-escalated',
      transient: true,
    });
    // 强杀必须与 `handleExit` **同口径收口** —— 置 `suppressExitEmit` 后旧传输的 exit 回调
    // 被抑制，若这里不 reject / settle，`prompt()` 里的 `await settled` 永不兑现，
    // SessionManager 会在 `await adapter.prompt(...)` 上**永久悬挂**且没有 `turn.ended`
    // （红线：回合出口必须闭合）。先摘 pendingPrompt 再 settleTurn（settleTurn 对匹配
    // turnId 走 resolve，强杀语义要的正是 reject）。
    const pending = this.pendingPrompt;
    this.pendingPrompt = undefined;
    pending?.reject(new Error(L('omp 回合无响应，已结束引擎进程', 'omp turn unresponsive — engine disposed')));
    const transport = this.transport;
    this.transport = undefined;
    this.suppressExitEmit = true;
    this.withdrawPendingInputs('error');
    this.settleHostCalls();
    void this.closeHostTools();
    // 收口回合：settleTurn 内部会 disarm 看门狗 + 广播 `turn.ended` / `session.status idle`。
    this.settleTurn('error', { backgroundPending: false });
    void transport?.dispose(new Error('turn watchdog kill')).catch(() => undefined);
  }

  // ---------------------------------------------------------------- 进程退出

  private handleExit(exit: OmpExit): void {
    if (this.disposed || this.suppressExitEmit) return;
    log.warn('engine.omp', 'engine exited unexpectedly', { code: exit.code, signal: exit.signal ?? 'none' });
    // 引擎没了：挂起的审批/提问卡全部收口（否则卡面永远停在「等待作答」），
    // 在途宿主工具调用取消、桥关闭（11 号探针 V20：stdin 关闭即会话终止）。
    this.withdrawPendingInputs('cancel');
    this.settleHostCalls();
    void this.closeHostTools();
    // 后台任务 rail 与后台计数一起收口：引擎已死，rail 上的任务再也等不到终态；
    // 不发事件则双端会永久显示「后台运行中」，`canSuspendAdapter` 也永不成立。
    this.settleLostBackgroundTasks(
      L('引擎已退出，任务结果未知', 'Engine exited before the task reported a result'),
    );
    this.resetBackgroundLedger();

    // 拼接引擎 stderr 原文（如果有的话），让错误信息可诊断。
    const stderrText = exit.error instanceof Error ? exit.error.message : undefined;
    const fullMessage = stderrText && stderrText.length > 0
      ? `${L('omp 进程意外退出', 'omp process exited unexpectedly')} (code=${exit.code ?? 'null'} signal=${exit.signal ?? 'none'})\n${stderrText}`
      : `${L('omp 进程意外退出', 'omp process exited unexpectedly')} (code=${exit.code ?? 'null'} signal=${exit.signal ?? 'none'})`;

    this.emitError(
      'engine',
      fullMessage,
      'omp-exit',
    );
    this.emit({ type: 'session.status', status: 'error', detail: 'engine-exited' });
    const pending = this.pendingPrompt;
    this.pendingPrompt = undefined;
    this.activeTurn = undefined;
    this.turnWatchdog.disarm();
    pending?.reject(exit.error);
  }

  /** 换审批档重启：只在空闲期执行，按会话文件路径精确恢复。 */
  private async respawnForApproval(): Promise<PermissionMode> {
    this.withdrawPendingInputs('cancel');
    this.settleHostCalls();
    this.settleLostBackgroundTasks(
      L('引擎已重启，任务结果未知', 'Engine restarted before the task reported a result'),
    );
    this.resetBackgroundLedger();
    const old = this.transport;
    this.transport = undefined;
    this.suppressExitEmit = true;
    await old?.dispose(new Error('approval-mode respawn'));
    if (this.disposed) throw new Error('omp: adapter disposed');
    this.overrideResumePath = this.engineSessionId;
    this.approvalMode.noteSpawned(await this.spawnEngine());
    if (this.disposed) {
      await (this.transport as OmpTransport | undefined)?.dispose(new Error('omp: adapter disposed'));
      throw new Error('omp: adapter disposed');
    }
    this.suppressExitEmit = false;
    this.resetBackgroundLedger();
    await this.postSpawnHandshake();
    await this.registerHostTools();
    this.emitModes();
    if (this.currentModelId) {
      this.emit({ type: 'models.update', current: this.currentModelId, available: this.modelValues });
    }
    this.emit({ type: 'session.status', status: 'idle' });
    return this.approvalMode.spawned;
  }

  // ---------------------------------------------------------------- 辅助

  private async getState(timeoutMs?: number, transport?: OmpTransport): Promise<Record<string, unknown>> {
    const res = await (transport ?? this.requireTransport()).request(
      { type: 'get_state' },
      timeoutMs === undefined ? undefined : { timeoutMs },
    );
    if (res.success !== true || !isRecord(res.data)) {
      throw new Error(str(res.error) ?? L('omp get_state 失败', 'omp get_state failed'));
    }
    return res.data;
  }

  /**
   * 主动拉上下文水位并发 `usage.update`（RPC 无事件通道，见文件头）。失败静默降级。
   *
   * 返回**本次真读到的上下文占用**（`contextUsage.tokens`，不是 `lastUsage` 的兜底值）——
   * 压缩卡收尾用它当 after；读不到即 `undefined`，调用方必须按「无指标」退化，
   * 绝不拿上一次的旧读数冒充压缩后水位。
   */
  private async refreshContextUsage(
    origin: 'model-switch' | undefined,
    timeoutMs?: number,
  ): Promise<number | undefined> {
    const transport = this.transport;
    if (!transport || this.disposed) return undefined;
    const readSeq = ++this.contextUsageReadSeq;
    const reqOpts = timeoutMs === undefined ? undefined : { timeoutMs };
    let context: Record<string, unknown> | undefined;
    try {
      const res = await transport.request({ type: 'get_session_stats' }, reqOpts);
      context = isRecord(res.data) && isRecord(res.data.contextUsage) ? res.data.contextUsage : undefined;
    } catch (err: unknown) {
      if (this.transport !== transport || this.disposed) return undefined;
      // get_session_stats 老版本缺席 → 回落 get_state（Paseo ompGetStateFallback 同款）。
      // 两条都失败才是真异常：此时上下文水位将**静默缺失**（ContextRing 停摆却无解释）→
      // 记账（红线 1），绝不无声吞掉。仅 fallback 成功（老版本常态）时不记账，防刷屏。
      const state = await this.getState(timeoutMs, transport).catch((fallbackErr: unknown) => {
        if (this.transport === transport && !this.disposed) {
          ompAudit('protocol-mismatch', 'context-usage-unavailable', {
            primary: err instanceof Error ? err.message : String(err),
            fallback: fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
          });
        }
        return undefined;
      });
      context = state && isRecord(state.contextUsage) ? state.contextUsage : undefined;
    }
    if (!context || this.transport !== transport || this.disposed) return undefined;
    const tokens = num(context.tokens);
    // 较新成功读数已投影时才拦旧响应；旧响应仍可供压缩卡等调用方使用。
    if (readSeq < this.contextUsageAppliedSeq) return tokens;
    const window = num(context.contextWindow);
    if (window !== undefined && window > 0) this.engineContextWindow = window;
    const size = this.engineContextWindow || this.fallbackContextWindow || 0;
    if (tokens === undefined && size === 0) return undefined;
    this.contextUsageAppliedSeq = readSeq;
    this.lastUsage = { used: tokens ?? this.lastUsage?.used ?? 0, size };
    this.emit({
      type: 'usage.update',
      used: this.lastUsage.used,
      size,
      ...(origin ? { origin } : {}),
    });
    return tokens;
  }

  /** 拉模型目录（RPC `get_available_models`，实测 1.65MB / 7 片 v2 分片，异步、失败只记账）
   *  → `modelValues`（`provider/id` 形态，与 `setModel` 的入参同源）。 */
  private async refreshModelCatalog(): Promise<void> {
    if (this.directoryRefreshInFlight) return;
    this.directoryRefreshInFlight = true;
    try {
      const transport = this.transport;
      if (!transport || this.disposed) return;
      const res = await transport.request({ type: 'get_available_models' }, { timeoutMs: CATALOG_REQUEST_TIMEOUT_MS });
      if (res.success !== true) {
        ompAudit('rejected-method', 'get_available_models', str(res.error) ?? res);
        return;
      }
      const models = isRecord(res.data) && Array.isArray(res.data.models) ? res.data.models : [];
      const values: string[] = [];
      for (const m of models) {
        if (!isRecord(m)) continue;
        const provider = str(m.provider);
        const id = str(m.id);
        if (provider && id) values.push(`${provider}/${id}`);
        else if (id) values.push(id);
      }
      if (values.length > 0) {
        this.modelValues = values;
        if (this.currentModelId) {
          this.emit({ type: 'models.update', current: this.currentModelId, available: values });
        }
      }
    } catch (err) {
      ompAudit('parse-error', 'model-catalog-fetch-failed', String(err));
    } finally {
      this.directoryRefreshInFlight = false;
    }
  }

  /** 从 ModelInfo 归一模型键、思考值域与窗口（模型自报窗口优先覆盖兜底）。 */
  private applyModelInfo(model: Record<string, unknown> | undefined): void {
    if (!model) return;
    const key = this.modelKeyOf(model);
    if (key) this.currentModelId = key;
    const thinking = isRecord(model.thinking) ? model.thinking : undefined;
    const efforts =
      thinking && Array.isArray(thinking.efforts)
        ? thinking.efforts.filter((e): e is string => typeof e === 'string')
        : undefined;
    this.modelEfforts = efforts && efforts.length > 0 ? efforts : undefined;
    const window = num(model.contextWindow);
    if (window !== undefined && window > 0) this.engineContextWindow = window;
  }

  private modelKeyOf(model: Record<string, unknown>): string | undefined {
    const provider = str(model.provider);
    const id = str(model.id);
    if (provider && id) return `${provider}/${id}`;
    return id;
  }

  private emitModes(): void {
    this.emit({ type: 'modes.update', current: this.approvalMode.mode, available: AVAILABLE_MODES, planMode: false });
  }

  /** 发错误事件。`transient` 是**三态**：true = 显式可重试，false = 显式**不可**重试
   *  （引擎已判定的终态失败，如 `cost_cap`），undefined = 交给分类器的文本兜底。
   *  旧实现只透传 `true`，导致「显式不可重试」被降级成「没声明」→ 文本嗅探把终态
   *  失败当瞬时故障自动重试。 */
  private emitError(
    source: 'client' | 'engine' | 'provider',
    message: string,
    code?: string,
    status?: number,
    transient?: boolean,
    retry?: { text?: string; displayText?: string; maxAttempts?: number },
  ): void {
    this.emit({
      type: 'error',
      ...(this.activeTurn ? { turnId: this.activeTurn.id } : {}),
      source,
      message,
      ...(code ? { code } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(transient !== undefined ? { transient } : {}),
      ...(retry?.text ? { retryText: retry.text } : {}),
      ...(retry?.displayText ? { retryDisplayText: retry.displayText } : {}),
      ...(retry?.maxAttempts !== undefined ? { retryMaxAttempts: retry.maxAttempts } : {}),
    });
  }

  /** 发 `extension_ui_response`（四种应答形态：`value` / `confirmed` / `cancelled` / `answers`）。 */
  private respondUi(
    id: string,
    response:
      | { value?: string; cancelled?: boolean }
      | { confirmed?: boolean; cancelled?: boolean }
      | { answers: Array<{ id: string; selectedOptions: string[]; customInput?: string }> },
  ): void {
    this.respondUiLike({ type: 'extension_ui_response', id, ...response });
  }

  /** 裸发一帧（`host_tool_result` 等）；失败只记账不抛（链路错误由后续帧收口）。 */
  private respondUiLike(frame: OmpFrame): void {
    try {
      this.transport?.send(frame);
    } catch (err) {
      const type = str(frame.type) ?? '?';
      log.warn('engine.omp', 'outbound frame send failed', {
        type,
        id: str(frame.id) ?? '',
        detail: String(err),
      });
      // 出站帧发不出 = 引擎那个方向的通路断了（进程退出 / 超限）——**不能只留 warn**，
      // 否则「宿主结果没送到」在兼容诊断里不可见（红线 1）。已按预算收敛的
      // `host_tool_result` 不会走到这里；能走到这里的都是真·链路故障。
      ompAudit('protocol-mismatch', `outbound-send-failed:${type}`, { detail: String(err) });
    }
  }

  /** 请求成功位校验（失败只记账不抛）——用于非阻断的可选面（订阅 / 思考档）。 */
  private async requestQuiet(command: OmpFrame, label: string): Promise<void> {
    const transport = this.transport;
    if (!transport) return;
    try {
      const res = await transport.request(command, { timeoutMs: CONTROL_REQUEST_TIMEOUT_MS });
      if (res.success !== true) ompAudit('rejected-method', label, str(res.error) ?? res);
    } catch (err) {
      ompAudit('rejected-method', label, String(err));
    }
  }

  private requireTransport(): OmpTransport {
    if (!this.transport || this.disposed) throw new Error('omp: 引擎未启动或已销毁');
    return this.transport;
  }
}
