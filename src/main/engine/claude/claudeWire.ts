/**
 * claudeWire — Claude Code CLI (`--input-format stream-json --output-format stream-json`)
 * 的纯协议常量、选项类型与无状态归一化函数（从 `ClaudeAdapter.ts` 拆出的最底层纯函数面）。
 */

import type { ChildProcessWithoutNullStreams } from 'node:child_process';

import type {
  MonitorTaskView,
  PermissionMode,
  PlanEntry,
  ResolvedSubagentDef,
  ReviewFinding,
  SubagentProgressEvent,
  ToolCallContent,
} from '@shared/types';
import { CLAUDE_EFFORTS } from '@shared/engineModelCatalog';
import { isBuiltinMcpTool } from '@shared/mcpToolName';
import { shellCommandTitle } from '@shared/shellCommand';
import { normalizeSkillProposals } from '@shared/skillProposal';
import { captureTaskPrompt } from '@shared/subagentTranscript';

import type { SteerCancelResult } from '../EngineAdapter';
import type { SubagentStream } from '../subagentStream';
import { buildToolContent } from '../toolCard';

/** stdout 行缓冲硬上限（沿用原 8MiB 阈值；帧器按 UTF-8 字节计量）：畸形/洪水输出的堆保护闸。 */
export const MAX_STDOUT_BUFFER_CHARS = 8 * 1024 * 1024;

/** 回合活性看门狗默认无活动分钟数（settings.engineTurnTimeoutMin 覆盖；0 = 关）。 */
export const TURN_WATCHDOG_DEFAULT_MIN = 30;
/** 看门狗火灾后的 interrupt 宽限：唤得回 result 正常收尾，唤不回杀进程树。 */
export const WATCHDOG_KILL_GRACE_MS = 15_000;
/** 挂起态用户停止后的 interrupt 宽限：2.1.274 真机现场中，主 result 已到且
 *  后台任务仍在时，点停止后适配器未观察到任何后续协议帧或回合收尾；超过 5s
 *  仍未收尾就杀进程树兑现明确的用户停止。 */
export const USER_STOP_KILL_GRACE_MS = 5_000;

/** 最后一个后台 Agent 收卡后，注入回合未跟随的兜底收回合窗口（静默判定）。 */
export const AGENT_SETTLE_FALLBACK_MS = 15_000;

/** 已发卡工具 id 台账上界（`tool_use_summary` 认领用）：长会话里只保留最近 N 个。 */
export const MAX_EMITTED_TOOL_IDS = 512;
/** 子代理内部 tool_use id 台账上界：只用于拒绝主会话认领其 task_started。 */
export const MAX_SUBAGENT_TOOL_IDS = 512;
/** 工具摘要去重台账上界（同一摘要重发不叠帧）。 */
export const MAX_TOOL_SUMMARIES = 64;

/** 待接续结果的兜底保鲜期：后台任务终态（task_notification）后 CLI 应自起注入回合认领。 */
export const BG_PENDING_TIMEOUT_MS = 30_000;

/** 待确认 steer 台账的上界（防引擎既不消费也不发终态时无界增长）。 */
export const MAX_PENDING_STEER_UUIDS = 64;

/** `cancel_async_message` 的 control_response 等待上限：超时按 `unknown` 收口。 */
export const STEER_CANCEL_RESPONSE_TIMEOUT_MS = 3_000;
/** 回执 `cancelled:false` 后的命运帧等待窗口：超时按 `unknown` 收口。 */
export const STEER_CANCEL_LIFECYCLE_TIMEOUT_MS = 2_500;

/** `system/init.tools` 的已知工具名（仅用于「上游新增工具」的运行时审计，未知工具仍走通用卡）。 */
export const KNOWN_CLAUDE_TOOLS: ReadonlySet<string> = new Set([
  'Agent', 'Task', 'Bash', 'ExitPlanMode', 'Edit', 'Read', 'Write', 'Glob', 'Grep',
  'TaskStop', 'ToolSearch', 'DeferredToolPlaceholder', 'ListMcpResources', 'RefreshMcpTools', 'Mcp', 'NotebookEdit',
  'ReadMcpResourceDir', 'ReadMcpResource', 'ReportFindings', 'TodoWrite',
  'WebFetch', 'WebSearch', 'AskUserQuestion', 'SendFeedback', 'ClaudeDesign',
  'Projects', 'EnterPlanMode', 'TaskCreate', 'TaskGet', 'TaskUpdate', 'TaskList',
  'Workflow', 'CronCreate', 'CronDelete', 'CronList', 'ScheduleWakeup',
  'RemoteTrigger', 'ShowOnboardingRolePicker', 'OfferChromeSetup',
  'ReadNotifications', 'Monitor', 'ProposeSkills', 'propose_skills', 'ProposeGoal', 'Artifact',
  'PushNotification', 'EnterWorktree', 'ExitWorktree', 'SendUserMessage', 'Brief',
  'ListAgents', 'TeamCreate', 'TeamDelete', 'KillShell', 'KillBash', 'MultiEdit',
  'NotebookRead', 'ListPeers', 'SendMessage', 'Skill', 'WaitForMcpServers',
  'BashOutput', 'PowerShell', 'REPL', 'ListMcpResourcesTool', 'ReadMcpResourceTool',
  'ReadMcpResourceDirTool', 'WebBrowser',
]);

/** `system/init.capabilities` 的已知协议能力位（新能力位只记账、不改变行为）。 */
export const KNOWN_CLAUDE_CAPABILITIES: ReadonlySet<string> = new Set([
  'interrupt_receipt_v1', 'interrupt_cancel_queued_v1', 'interrupt_send_now_v1',
  'msg_lifecycle_v1', 'request_marker_lists_v1', 'task_list_restore_v1',
  'task_list_restored_v1', 'mcp_read_resource_v1', 'mcp_tool_ui_meta_v1',
  'permission_exit_plan_mode_v2', 'register_repo_root_v1', 'transcript_v2',
  'session_envcap_v2', 'message_compose_v1', 'ui_surface_v1',
  'sdk_mcp_tools_list_changed', 'sdk_mcp_manifests',
  'interrupt_requeue_taken_v1', 'lifecycle_wakeup_source_v1', 'mcp_call_result_not_for_model_v1',
]);

/** `result.terminal_reason` 已知值（未知值只记账）。 */
export const KNOWN_TERMINAL_REASONS: ReadonlySet<string> = new Set([
  'completed', 'aborted_streaming', 'aborted_tools', 'max_turns', 'hook_stopped',
  'stop_hook_prevented', 'tool_deferred', 'tool_deferred_unavailable',
  'background_requested', 'blocking_limit', 'rapid_refill_breaker',
  'prompt_too_long', 'image_error', 'model_error', 'api_error',
  'malformed_tool_use_exhausted', 'budget_exhausted',
  'structured_output_retry_exhausted', 'turn_setup_failed',
]);

/** 连续 `system/api_error` 帧达到该数量时给用户一条「正在重试」公告。 */
export const API_ERROR_NOTICE_THRESHOLD = 3;

/** resume 后补拉上下文用量（get_context_usage 控制请求）的响应超时。 */
export const RESUME_USAGE_TIMEOUT_MS = 8_000;

/** 内部静默命令（`/effort`、`/goal clear`）的兜底超时。 */
export const INTERNAL_COMMAND_TIMEOUT_MS = 8_000;
/** 内部命令兜底超时后，迟到回执的吞帧宽限窗口（10 分钟）。 */
export const INTERNAL_COMMAND_STALE_GRACE_MS = 600_000;
/** 迟到本地命令回执的挂账上界。 */
export const MAX_STALE_INTERNAL_RESULTS = 4;

/** 同步子代理（Task）tool_result 到后、等 forward 转发的 text 停止多久才标 completed（去抖窗口）。 */
export const SUBAGENT_CLOSE_DELAY_MS = 500;
/** 子代理卡稳定行累积上限（展开看尾部输出）。 */
export const SUBAGENT_TAIL_MAX = 40;
/** 进度行计算窗口（只从正文缓冲尾部这一段取最后一行）。 */
export const SUBAGENT_PROGRESS_LINE_TAIL = 8 * 1024;
/** 每次 progress emit 携带的最近行数。 */
export const SUBAGENT_TAIL_EMIT = 20;
/** 子代理卡过程事件环形上限。 */
export const SUBAGENT_EVENTS_MAX = 200;
/** 每次 progress emit 携带的事件尾窗。 */
export const SUBAGENT_EVENTS_EMIT = 80;

/** 权限档（纯审批轴）→ Claude Code CLI --permission-mode。 */
export const MODE_MAP: Record<PermissionMode, string> = {
  default: 'default',
  auto: 'acceptEdits',
  yolo: 'bypassPermissions',
};

/** 实际下发给 CLI 的权限模式：plan 是独立开关，开启时引擎置 'plan'，权限档仅记账。 */
export function effectiveClaudeMode(mode: PermissionMode, plan: boolean): string {
  return plan ? 'plan' : (MODE_MAP[mode] ?? 'default');
}

/** 可选模型别名（`claude` 接受别名或全名；启动时静态下发填充选择器）。 */
export const CLAUDE_MODEL_SLUGS = ['default', 'sonnet', 'opus', 'haiku', 'fable'];

/** --effort 启动旗标的实际下发值：`xhigh` 在启动旗标恒钳到 `high`，精确档由首个回合 `/effort` 热切补齐。 */
export function claudeSpawnEffortLevel(effort: string | undefined): string | undefined {
  return effort === 'xhigh' ? 'high' : effort;
}

/** 从 `/effort` 回执文本解析引擎自报值域（`… Valid options are: low|medium|high|max`）。 */
export function parseEffortOptions(text: string): string[] {
  const m = /valid (?:options|values) are[:\s]+([^\n]+)/i.exec(text);
  if (!m) return [];
  const out: string[] = [];
  for (const raw of m[1]!.split(/[|,\s]+/)) {
    const value = raw.trim().toLowerCase().replace(/[.。;；]+$/, '');
    if (CLAUDE_EFFORTS.includes(value) && !out.includes(value)) out.push(value);
  }
  return out;
}

/** 请求档不在引擎自报值域内时的回落：取**不高于请求档**的最近档（全高则取最低）。 */
export function clampEffortToListed(requested: string, listed: string[]): string | undefined {
  if (!listed.length) return undefined;
  const rank = (l: string): number => CLAUDE_EFFORTS.indexOf(l);
  const asked = rank(requested);
  const sorted = [...listed].sort((a, b) => rank(a) - rank(b));
  if (asked < 0) return sorted[sorted.length - 1];
  for (let i = sorted.length - 1; i >= 0; i -= 1) {
    if (rank(sorted[i]!) <= asked) return sorted[i];
  }
  return sorted[0];
}

export interface ClaudeAdapterOptions {
  cwd: string;
  modelId?: string;
  permissionMode?: PermissionMode;
  /** 计划模式独立开关（与权限档正交）：plan 期间引擎置 'plan'，权限档仅记账，退出即恢复。 */
  planMode?: boolean;
  /** Resume an existing engine session (Claude session UUID). */
  resumeSessionId?: string;
  /** 空会话恢复失败静默降级（无客户端历史时）。 */
  quietResumeFallback?: boolean;
  /** Optional explicit path to claude CLI / cli.js (settings override). */
  cliEntry?: string;
  /** 自定义子代理角色（合并会话覆盖后的最终态）。空 = 完全不下发 initialize。 */
  subagentRoles?: ResolvedSubagentDef[];
  /** 引擎内置代理的引擎侧开关（settings.builtinAgentSwitches，形如 `claude:Explore`）。 */
  builtinAgentSwitches?: string[];
  /** 引擎内置代理的同名接管启用集（settings.builtinAgentTakeovers）。 */
  builtinAgentTakeovers?: string[];
  /** 允许 Claude 在会话中提议技能（settings.claudeSkillProposals）。 */
  skillProposals?: boolean;
  /** 多根工作区的其余根目录 → --add-dir 放行（首个根是进程 cwd）。 */
  extraDirs?: string[];
  /** effort（reasoning 深度）；空 = 引擎默认。 */
  effort?: string;
  /** 无人值守（赛马角色会话）：自动放行一切 can_use_tool（含 ExitPlanMode）。 */
  unattended?: boolean;
  /** 原生分叉：从此父会话 id 以 --fork-session 分叉（首个 prompt 处生新 id）。 */
  forkFromSessionId?: string;
  /** 额外 MCP 服务器配置文件路径 → --mcp-config。 */
  mcpConfigPath?: string;
  /** 会话 system prompt 追加内容 → --append-system-prompt。 */
  systemPrompt?: string;
  /** mcpConfigPath 物化时的合并 mcpServers key 列表（仅作日志结构化字段）。 */
  mcpServerNames?: string[];
  /** 回合活性看门狗（分钟）：连续无协议事件判僵死并中止；0 = 关，缺省 = 默认 30。 */
  turnTimeoutMin?: number;
  /** 构造期进程注入（测试/外部宿主接缝）。 */
  createProcess?: (options: {
    command: string;
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    shell: boolean;
  }) => ChildProcessWithoutNullStreams;
}

export interface PendingPermission {
  /** CLI control_request 的 request_id —— `control_cancel_request` 按它认领。 */
  cliRequestId: string;
  resolve: (decision: { behavior: 'allow' | 'deny'; message?: string; updatedInput?: unknown }) => void;
  toolName: string;
  input: unknown;
}

/** AskUserQuestion 提问流。 */
export interface PendingQuestionFlow {
  cliRequestId: string;
  input: unknown;
  questions: Array<{
    question: string;
    header?: string;
    multiSelect: boolean;
    options: Array<{ label: string; description?: string }>;
  }>;
  answers: Record<string, string>;
  uiId: string;
  turnId: number;
}

/** 一条在途的「撤回引导」请求（`cancel_async_message`）。 */
export interface PendingSteerCancel {
  messageId: string;
  uuid: string;
  requestId: string;
  resolve: (result: SteerCancelResult) => void;
  promise: Promise<SteerCancelResult>;
  timer: NodeJS.Timeout | undefined;
  phase: 'response' | 'lifecycle';
}

/** 子代理（Task 工具）卡状态。 */
export interface ClaudeSubagentCard {
  textBuf: string;
  thinkBuf: string;
  tail: string[];
  events: SubagentProgressEvent[];
  stream: SubagentStream;
  sawTextDelta?: boolean;
  sawThinkDelta?: boolean;
  model?: string;
  driftCheckedFor?: string;
  configured?: string;
  drift?: boolean;
  modelsUsed?: string[];
  agentType?: string;
  stats?: { totalTokens?: number; totalDurationMs?: number; totalToolUseCount?: number };
}

/** Monitor 工具卡台账条目。 */
export interface ClaudeMonitorCard {
  title: string;
  monitor: MonitorTaskView;
  taskId?: string;
  /** 真实事件计数（不受 50 条尾部窗口限制）。 */
  eventCount: number;
}

export function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}

export function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/** Claude 工具名 → 统一 toolKind（与 kimi/codex 同口径，供渲染层折叠分组）。 */
export function mapToolKind(name: string): string {
  if (isSkillProposalTool(name)) return 'skill_proposal';
  if (isReviewTool(name)) return 'review';
  if (isBuiltinMcpTool(name)) return 'other';
  const t = name.toLowerCase();
  if (t === 'bash' || t.includes('command') || t.includes('shell') || t.includes('exec')) return 'execute';
  if (t === 'edit' || t === 'write' || t === 'notebookedit' || t.includes('edit') || t.includes('write')) return 'edit';
  if (t === 'read' || t === 'notebookread' || t.includes('read')) return 'read';
  if (t === 'grep' || t === 'glob' || t.includes('search') || t.includes('find')) return 'search';
  if (t === 'webfetch' || t === 'websearch' || t.includes('web') || t.includes('fetch')) return 'fetch';
  if (t === 'task' || t.includes('agent')) return 'other';
  return 'other';
}

/** 子代理工具判定：line wire 上工具名可能是 Task 或 Agent。 */
export function isSubagentTool(name: string): boolean {
  return /^(task|agent)$/i.test(name);
}

/** 模型提议设定目标的工具（2.1.296 `ProposeGoal`）。 */
export function isGoalProposalTool(name: string): boolean {
  return /^propose_?goal$/i.test(name);
}

/** 代码评审结论工具（2.1.296 `ReportFindings`）。必须在 `mapToolKind` 的 `includes('find')` 之前判定。 */
export function isReviewTool(name: string): boolean {
  return /^report_?findings$/i.test(name);
}

/** 技能提案工具（2.1.296 `ProposeSkills` / `propose_skills`）。 */
export function isSkillProposalTool(name: string): boolean {
  return /^propose_?skills(?:tool)?$/i.test(name);
}

/** can_use_tool 审计摘要：只留条数/名称/类型，绝不带 skillMd/description/evidence。 */
export function summarizeProposalInput(input: unknown): Record<string, unknown> {
  const rec = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const list = Array.isArray(rec.proposals) ? rec.proposals.slice(0, 3) : [];
  const pick = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
  return {
    tool: 'propose_skills',
    proposalCount: Array.isArray(rec.proposals) ? rec.proposals.length : 0,
    names: list.map((p) => str(pick(p).name)).filter((v): v is string => !!v),
    kinds: list.map((p) => str(pick(p).kind)).filter((v): v is string => !!v),
  };
}

/** 从工具参数提取展示主体（命令行 / 文件路径 / 查询词）。 */
export function toolSubject(name: string, input: Record<string, unknown>): string | undefined {
  const kind = mapToolKind(name);
  if (isSubagentTool(name)) return str(input.description) ?? str(input.subagent_type);
  if (name.toLowerCase() === 'monitor') {
    return str(input.description) ?? str(input.command) ?? str((input.ws as Record<string, unknown> | undefined)?.url);
  }
  if (isGoalProposalTool(name)) return str(input.condition)?.trim();
  if (isReviewTool(name)) {
    const n = Array.isArray(input.findings) ? input.findings.length : 0;
    return n > 0 ? `${n} findings` : undefined;
  }
  if (isSkillProposalTool(name)) {
    const view = normalizeSkillProposals(input);
    if (!view) return undefined;
    return view.items.length > 1 ? `${view.items.length} skill proposals` : view.items[0]!.name;
  }
  if (kind === 'execute') return str(input.command) ?? str(input.cmd);
  return str(input.pattern) ?? str(input.query) ?? str(input.file_path) ?? str(input.path) ?? str(input.notebook_path) ?? str(input.url);
}

/** 剥终端色码（命令原文可能带 ANSI 转义）。 */
export function stripAnsi(s: string): string {
  return s.replace(/\u001b\[[0-9;]*m/g, '');
}

/** 后台任务公告标题（优先 description，缺失时退到剥包装/首行/60 字命令摘要）。 */
export function backgroundTaskTitle(name: string, input: Record<string, unknown>, cwd?: string): string | undefined {
  if (isSubagentTool(name)) return str(input.description) ?? str(input.subagent_type);
  const desc = str(input.description)?.trim();
  if (desc) return desc;
  const cmd = str(input.command) ?? str(input.cmd);
  if (!cmd) return undefined;
  const first = shellCommandTitle(stripAnsi(cmd), { cwd }).split(/\r?\n/, 1)[0]?.trim() ?? '';
  if (!first) return undefined;
  return first.length > 60 ? `${first.slice(0, 60)}…` : first;
}

/** ReportFindings 单条入参 → 归一化 `ReviewFinding`（不截断 `failure_scenario`）。 */
export function toReviewFinding(raw: unknown): ReviewFinding | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const file = str(r.file)?.trim();
  const summary = str(r.summary)?.trim();
  const failureScenario = (str(r.failure_scenario) ?? str(r.failureScenario))?.trim();
  if (!file || !summary || !failureScenario) return undefined;
  const line = num(r.line);
  const verdictRaw = str(r.verdict)?.toUpperCase();
  const outcomeRaw = str(r.outcome);
  const shortSummary = (str(r.short_summary) ?? str(r.shortSummary))?.trim();
  const category = str(r.category)?.trim();
  return {
    file,
    ...(line !== undefined && line > 0 ? { line: Math.round(line) } : {}),
    summary,
    ...(shortSummary ? { shortSummary } : {}),
    failureScenario,
    ...(category ? { category } : {}),
    ...(verdictRaw === 'CONFIRMED' || verdictRaw === 'PLAUSIBLE' ? { verdict: verdictRaw } : {}),
    ...(outcomeRaw === 'fixed' || outcomeRaw === 'skipped' || outcomeRaw === 'no_change_needed' ? { outcome: outcomeRaw } : {}),
  };
}

/** 工具参数 → 展示内容（edit 类提取 diff，bash 提取命令，Task/Agent 提取任务书）。 */
export function toolInputContent(
  name: string,
  input: Record<string, unknown>,
  capturePrompt: typeof captureTaskPrompt = captureTaskPrompt,
): ToolCallContent | undefined {
  if (isReviewTool(name)) {
    const raw = Array.isArray(input.findings) ? input.findings : [];
    const items = raw.map(toReviewFinding).filter((x): x is ReviewFinding => x !== undefined);
    const level = str(input.level)?.trim();
    if (!items.length && !level) return undefined;
    return buildToolContent({ findings: { ...(level ? { level } : {}), items } });
  }
  if (isSkillProposalTool(name)) {
    const view = normalizeSkillProposals(input);
    return view ? buildToolContent({ skillProposals: view }) : undefined;
  }
  if (isGoalProposalTool(name)) {
    const condition = str(input.condition)?.trim();
    return condition ? buildToolContent({ text: condition }) : undefined;
  }
  if (name.toLowerCase() === 'monitor') {
    const ws = input.ws as Record<string, unknown> | undefined;
    const kind = ws && typeof ws === 'object' ? 'ws' : 'command';
    const target = kind === 'ws' ? String(ws?.url ?? '') : String(input.command ?? '');
    const timeoutMs = num(input.timeout_ms) ?? 300_000;
    return buildToolContent({
      monitor: { kind, target, timeoutMs, startedAt: Date.now() },
      ...(kind === 'command' ? { command: target } : {}),
    });
  }
  const kind = mapToolKind(name);
  let diff: { path: string; oldText?: string; newText?: string } | undefined;
  let command: string | undefined;
  if (kind === 'edit') {
    const path = str(input.file_path) ?? str(input.path) ?? '';
    const oldText = str(input.old_string);
    const newText = str(input.new_string) ?? str(input.content);
    if (path && (oldText != null || newText != null)) diff = { path, oldText, newText };
  } else if (kind === 'execute') {
    command = str(input.command) ?? str(input.cmd);
  }
  const captured = isSubagentTool(name) ? capturePrompt(input.prompt) : undefined;
  const subagentType = isSubagentTool(name) ? str(input.subagent_type) : undefined;
  const content = buildToolContent({
    diff,
    command,
    ...(captured ?? {}),
    subagent: subagentType ? { agentType: subagentType } : undefined,
  });
  return content &&
    (content.text ||
      content.diff ||
      content.command ||
      content.taskPrompt ||
      content.subagent?.agentType ||
      content.findings ||
      content.skillProposals)
    ? content
    : undefined;
}

/** 滚动缓冲的最后一个非空行（进度行数据源，对齐 kimi/codex 子代理卡）。 */
export function lastLine(buf: string): string {
  const lines = buf.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const t = lines[i]!.trim();
    if (t) return t;
  }
  return '';
}

/** 卡片/结构化报告 → content.subagent 形状（未捕获字段省略，保持 payload 最小）。 */
export function toSubagentMeta(src: {
  model?: string;
  modelsUsed?: string[];
  agentType?: string;
  configured?: string;
  drift?: boolean;
  stats?: { totalTokens?: number; totalDurationMs?: number; totalToolUseCount?: number };
}): ToolCallContent['subagent'] {
  const out: NonNullable<ToolCallContent['subagent']> = {};
  if (src.model) out.model = src.model;
  if (src.modelsUsed?.length) out.modelsUsed = src.modelsUsed;
  if (src.configured && src.model) out.configured = src.configured;
  if (src.drift) out.drift = true;
  if (src.agentType) out.agentType = src.agentType;
  if (src.stats && (src.stats.totalTokens != null || src.stats.totalDurationMs != null || src.stats.totalToolUseCount != null)) {
    out.stats = src.stats;
  }
  return Object.keys(out).length ? out : undefined;
}

/** 从 tool_result block 或顶层 tool_use_result 中提取 Agent/Task 结构化报告。 */
export function extractAgentOutputMeta(
  block: Record<string, unknown>,
  structured?: unknown,
): {
  model?: string;
  modelsUsed?: string[];
  agentType?: string;
  outputFile?: string;
  canReadOutputFile?: boolean;
  status?: string;
  totalTokens?: number;
  totalDurationMs?: number;
  totalToolUseCount?: number;
} | undefined {
  const candidates: unknown[] = [structured];
  if (block.content !== undefined) candidates.push(block.content);
  candidates.push(block);
  for (const raw of candidates) {
    if (!raw) continue;
    let r = raw as Record<string, unknown>;
    if (Array.isArray(raw)) {
      const hit = raw.find((item) => item && typeof item === 'object' && !('type' in item));
      if (!hit) continue;
      r = hit as Record<string, unknown>;
    }
    if (typeof r !== 'object') continue;
    if (typeof r.content === 'string') {
      try {
        const parsed = JSON.parse(r.content) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object') r = parsed;
      } catch {
        /* 纯文本 tool_result，非结构化报告 */
      }
    }
    if (!('resolvedModel' in r) && !('modelsUsed' in r) && !('outputFile' in r) && !('totalToolUseCount' in r)) continue;
    const modelsUsed = Array.isArray(r.modelsUsed) ? r.modelsUsed.filter((m): m is string => typeof m === 'string') : undefined;
    return {
      ...(str(r.resolvedModel) ? { model: str(r.resolvedModel) } : {}),
      ...(modelsUsed?.length ? { modelsUsed } : {}),
      ...(str(r.agentType) ? { agentType: str(r.agentType) } : {}),
      ...(str(r.outputFile) ? { outputFile: str(r.outputFile) } : {}),
      ...(typeof r.canReadOutputFile === 'boolean' ? { canReadOutputFile: r.canReadOutputFile } : {}),
      ...(str(r.status) ? { status: str(r.status) } : {}),
      ...(num(r.totalTokens) != null ? { totalTokens: num(r.totalTokens) } : {}),
      ...(num(r.totalDurationMs) != null ? { totalDurationMs: num(r.totalDurationMs) } : {}),
      ...(num(r.totalToolUseCount) != null ? { totalToolUseCount: num(r.totalToolUseCount) } : {}),
    };
  }
  return undefined;
}

/** TodoWrite status → PlanEntry status。 */
export function normalizeTodoStatus(s: string): PlanEntry['status'] {
  if (s === 'in_progress') return 'in_progress';
  if (s === 'completed') return 'completed';
  return 'pending';
}

export function parseClaudeConfigCorruption(tail: string): { path: string } | undefined {
  const m =
    /Claude configuration file at (.+?) is corrupted: JSON Parse error/i.exec(tail) ??
    /Configuration error in (.+?): JSON Parse error/i.exec(tail);
  return m ? { path: m[1]!.trim() } : undefined;
}

export function classifyExit(tail: string): 'client' | 'engine' | 'provider' {
  const m = tail.toLowerCase();
  if (m.includes('unauthenticated') || m.includes('401') || m.includes('403') || m.includes('login')) return 'provider';
  if (m.includes('quota') || m.includes('rate limit') || m.includes('429') || m.includes('overloaded')) return 'provider';
  if (m.includes('spawn') || m.includes('enoent')) return 'client';
  return 'engine';
}

export function classifyResultError(msg: string): 'client' | 'engine' | 'provider' {
  const m = msg.toLowerCase();
  if (m.includes('auth') || m.includes('401') || m.includes('403') || m.includes('login') || m.includes('credit')) return 'provider';
  if (m.includes('quota') || m.includes('rate') || m.includes('429') || m.includes('overloaded') || m.includes('usage limit')) return 'provider';
  return 'engine';
}

/** Workflow 工具 `async_launched` 回执 → 子代理转录目录。 */
export function pickTranscriptDir(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const r = result as Record<string, unknown>;
  const direct = str(r.transcriptDir);
  if (direct) return direct;
  const c = r.content;
  if (c && typeof c === 'object') return str((c as Record<string, unknown>).transcriptDir);
  return undefined;
}

/** CLI stdout 使用 snake_case；历史 transcript/兼容事件使用 camelCase。 */
export function readCompactTokens(ev: Record<string, unknown>): { pre?: number; post?: number } {
  const wire = ev.compact_metadata as Record<string, unknown> | undefined;
  const legacy = ev.compactMetadata as Record<string, unknown> | undefined;
  const token = (v: unknown): number | undefined => {
    const n = num(v);
    return n != null && Number.isFinite(n) && n >= 0 ? n : undefined;
  };
  return {
    pre: token(wire?.pre_tokens) ?? token(legacy?.preTokens),
    post: token(wire?.post_tokens) ?? token(legacy?.postTokens),
  };
}

/** user 消息 content → 纯文本（Monitor 事件通道把通知包在 text 块里）。 */
export function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const raw of content) {
    if (!raw || typeof raw !== 'object') continue;
    const block = raw as Record<string, unknown>;
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

/** Monitor 通知正文 → 可展示的事件行（优先 `<event>` 标签，否则剥 wrapper 逐行提取）。 */
export function extractMonitorEventLines(text: string): string[] {
  if (!text) return [];
  const tagged: string[] = [];
  for (const m of text.matchAll(/<event\b[^>]*>([\s\S]*?)<\/event>/gi)) {
    const body = m[1]?.trim();
    if (body) tagged.push(body);
  }
  if (tagged.length) return tagged;
  return text
    .replace(/<\/?(?:system-reminder|task-notification|monitor-event|monitorEvent)[^>]*>/gi, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => /^Monitor event:\s*"([\s\S]*)"$/.exec(line)?.[1]?.trim() ?? line)
    .filter(Boolean);
}

/** 有界 Set 追加（超出上限逐出最旧项，保证 FIFO 内存有界）。 */
export function boundedSetAdd(set: Set<string>, id: string, max: number): void {
  set.add(id);
  while (set.size > max) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

/** 有界 Map 写入（超出上限逐出最旧键，保证 FIFO 内存有界）。 */
export function boundedMapSet<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}
