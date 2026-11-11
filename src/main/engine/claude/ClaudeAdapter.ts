/**
 * ClaudeAdapter — drives one persistent `claude` child process in
 * bidirectional stream-json mode over stdio and translates its NDJSON
 * event stream into engine-agnostic `EngineEvent`s.
 *
 * 与 headless 引擎（每回合一进程）不同：Claude Code 的
 * `--input-format stream-json --output-format stream-json` 是「常驻进程 +
 * 多回合」模型，一个进程活到会话关闭，逐条 user 消息驱动一个回合，
 * 每回合以一条 `result` 事件收尾。协议要点（scripts/probe-claude.mjs 实测，
 * CLI 2.1.220 校对）：
 *
 *   spawn:  claude -p --input-format stream-json --output-format stream-json
 *           --include-partial-messages --verbose
 *           --permission-prompt-tool stdio --model <m> [--permission-mode <pm>]
 *           [--resume <sessionId>] [--add-dir <root>...]
 *
 *   下行事件（stdout NDJSON）：
 *     system/init         → session_id / model / tools / slash_commands / permissionMode
 *                           （只随回合到达；空闲期收到的 init = 后台代理完成时
 *                            CLI 自起的「注入回合」开始，见 handleSystem）
 *     stream_event        → Anthropic SSE 原始块（content_block_delta 的
 *                           text_delta / thinking_delta / input_json_delta）
 *     assistant / user    → 完整消息块（tool_use / tool_result / text / thinking）
 *     control_request(can_use_tool) → 权限询问，须回 control_response(allow/deny)
 *     system/task_started      → 后台 Agent 启动（task_id + tool_use_id）
 *     system/task_notification → 后台 Agent 终态（status/output_file/summary 全文）
 *     result              → 回合终态（usage / total_cost_usd / is_error）
 *
 *   后台 Agent（工具名 Agent，2.1.220 实测 scripts/probe-claude-subagents.mjs）：
 *   tool_use 后 CLI 立即回一条占位 tool_result（"Async agent launched..."），
 *   主回合 result 照常到达（CLI 不扣留）——但仍有后台 Agent 在跑时本适配器
 *   **挂起回合收尾**（不发 turn.ended、保持 running、result 用量累积）：subagent
 *   没执行完不算一轮结束。agent 运行期内部事件以 parent_tool_use_id 转发进来
 *  （只投父卡进度行、不进主时间线）；完成时 task_notification 带 summary 收卡，
 *   随后 CLI 自起注入回合播报（其 init 发生在挂起回合内，不另起回合），最后一个
 *   result（或异常静默的兜底定时器）才真正收尾，统计行为全程总账。
 *   注入回合独立建模（idle init → background/task 回合）仅作安全网：回合因
 *   error/cancel 提前收尾后，迟到的 agent 完成播报仍有自己的时间线段。
 *
 *   上行（stdin NDJSON）：
 *     user message        → {type:'user', message:{role,content:[...]}}
 *     control_request      → interrupt / set_permission_mode / set_model
 *     control_response      → 对 can_use_tool 的授权裁决
 *
 * 认证真源是 CLI 自身（OAuth token / ANTHROPIC_API_KEY），本适配器不感知。
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { open } from 'node:fs/promises';

import type {
  GoalControlAction,
  GoalInfo,
  MonitorTaskView,
  PermissionMode,
  PermissionOptionView,
  PlanEntry,
  ResolvedSubagentDef,
  ReviewFinding,
  SubagentProgressEvent,
  ToolCallContent,
  UsageInfo,
  WorkflowRunView,
} from '@shared/types';
import { ASK_BACK_OPTION_ID } from '@shared/types';
import { normalizeErrorRaw } from '@shared/errorDetail';
import { captureTaskPrompt } from '@shared/subagentTranscript';
import { subagentDefsKey } from '@shared/subagentCapabilities';
import { builtinAgentEnvOverrides, builtinAgentSwitchKey, engineBuiltinAgent, engineBuiltinAgents } from '@shared/subagentPresets';
import { shellCommandTitle } from '@shared/shellCommand';
import { truncateOneLine } from '@shared/text';
import { normalizeSkillProposals } from '@shared/skillProposal';
import { settleWorkflowView } from '@shared/workflowSettle';
import { CLAUDE_EFFORTS } from '@shared/engineModelCatalog';
import type { EngineAdapter, EngineEventSink, InFlightUsageSnapshot, SteerCancelResult } from '../EngineAdapter';
import {
  buildToolCard,
  buildToolContent,
  syntheticCardId,
  type ToolCardFrame,
  type ToolCardOpts,
  type ToolUpsertEvent,
} from '../toolCard';
import { ToolCardRegistry, type ToolCardPatch } from '../lifecycle/toolCardRegistry';
import {
  QuestionRegistry,
  type QuestionSettleReason,
} from '../lifecycle/questionRegistry';
import {
  isWorkflowToolName,
  mapWorkflowAgentState,
  workflowViewClone,
  workflowViewRecount,
  workflowViewStart,
  workflowViewUpsertAgent,
} from '../workflowView';
import { parseContextOverflowError } from '../contextOverflowError';
import { SubagentStream, type SubagentProgressFrame } from '../subagentStream';
import { BackgroundLedger } from '../backgroundLedger';
import { approxUsage, bucketsToBreakdown, feedUsage, isZeroBreakdown, TurnUsageAccumulator, type UsageBreakdown } from '../turnUsage';
import { readInlineImage } from '../attachments';
import { L } from '../../i18n';
import { killEngineTree } from '../killTree';
import { compatAudit } from '../compatAudit';
import { createStdioLineReader } from '../stdioLines';
import { log } from '../../log/logger';
import { canonicalPathKey } from '../../util/pathIdentity';
import { formatCompactionTitle } from '../compactionFormat';
import { claudeModelBaseId, claudeSpawnEnvWithBuiltinSwitches, claudeSubagentModelOverridesAll, claudeSupportsForwardSubagentText, claudeSupportsGoalCommand, readClaudeEnv, readClaudeModelSlugs, resolveClaudeActualModelId, resolveClaudeCli, resolveClaudeCustomModelId } from './resolveClaude';
import { claudeModelWindows } from './modelWindows';
import { absorbResultDelta, callMatchKey, collectUsageEntries, computeTurnUsage, mergeWindowUsage, readModelBreakdown, type ModelUsageMap } from './resultUsage';
import { extractResultText } from './resultText';

/** stdout 行缓冲硬上限（沿用原 8MiB 阈值；帧器按 UTF-8 字节计量）：畸形/洪水输出的堆保护闸。 */
const MAX_STDOUT_BUFFER_CHARS = 8 * 1024 * 1024;

/** 回合活性看门狗默认无活动分钟数（settings.engineTurnTimeoutMin 覆盖；0 = 关）。 */
const TURN_WATCHDOG_DEFAULT_MIN = 30;
/** 看门狗火灾后的 interrupt 宽限：唤得回 result 正常收尾，唤不回杀进程树。 */
const WATCHDOG_KILL_GRACE_MS = 15_000;
/** 挂起态用户停止后的 interrupt 宽限：2.1.274 真机现场中，主 result 已到且
 *  后台任务仍在时，点停止后适配器未观察到任何后续协议帧或回合收尾；日志无法
 *  区分 CLI 未消费 interrupt 与收到后无法中止已完成主回合的后台任务。超过 5s
 *  仍未收尾就杀进程树兑现明确的用户停止。正常收尾应早于 UI 的 15s 未确认提示。 */
const USER_STOP_KILL_GRACE_MS = 5_000;

/** 最后一个后台 Agent 收卡后，注入回合未跟随的兜底收回合窗口（静默判定）。 */
const AGENT_SETTLE_FALLBACK_MS = 15_000;

/** 已发卡工具 id 台账上界（`tool_use_summary` 认领用）：长会话里只保留最近 N 个，
 *  防无界增长；更早的摘要帧按「无命中」丢弃（宁可少挂一行，绝不新建卡）。 */
const MAX_EMITTED_TOOL_IDS = 512;
/** 子代理内部 tool_use id 台账上界：只用于拒绝主会话认领其 task_started，
 *  终态帧紧随 tool_use 到达，最近 N 个足够覆盖在途窗口。 */
const MAX_SUBAGENT_TOOL_IDS = 512;
/** 工具摘要去重台账上界（同一摘要重发不叠帧）。 */
const MAX_TOOL_SUMMARIES = 64;

/** 待接续结果的兜底保鲜期：后台任务终态（task_notification）后 CLI 应自起注入
 *  回合认领（pending 随之消费）；超时无人认领（结果注入丢失/CLI 未自起）
 *  则清零并广播 timeout —— 防 pending 泄漏让会话永远等不到 drain
 * （对齐 KimiKapAdapter 的 BG_PENDING_TIMEOUT_MS）。 */
const BG_PENDING_TIMEOUT_MS = 30_000;

/** 待确认 steer 台账的上界（防引擎既不消费也不发终态时无界增长；
 *  超限丢最旧，被丢者由 SessionManager 的 60s 兜底回显收口 —— 消息不丢）。 */
const MAX_PENDING_STEER_UUIDS = 64;

/** `cancel_async_message` 的 control_response 等待上限：正常回执应在毫秒级到达；
 *  超时 = 协议面不可判定（旧 CLI 不认识该 subtype / 帧丢失），如实返回 `unknown`。 */
const STEER_CANCEL_RESPONSE_TIMEOUT_MS = 3_000;
/** 回执 `cancelled:false` 后的命运帧等待窗口（`command_lifecycle` 的 started /
 *  cancelled 是「已被消费 / 已被撤销」的权威判决）：给引擎一个事件边界的时间，
 *  超时按 `unknown` 收口（**保留台账**，后续命运帧仍会走 handleCommandLifecycle）。 */
const STEER_CANCEL_LIFECYCLE_TIMEOUT_MS = 2_500;

/** `system/init.tools` 的已知工具名（2.1.296 `sdk-tools.d.ts` + 兼容别名）。
 *  `ToolSearch` / `DeferredToolPlaceholder` 是 2.1.311 init 实测新增（d.ts 不含，
 *  ToolSearch 在自定义网关下随工具搜索默认开启），同样只登记、不改变行为。
 *  仅用于「上游新增工具」的运行时审计：未知工具仍走通用卡，**不阻断**。
 *  新增工具是上游的常规演进，这里刻意只记账、不改变行为 —— 是否值得专属卡
 *  由维护者看过 `compat-audit.jsonl` 后决定（契约 282 的「先证明再表态」）。 */
const KNOWN_CLAUDE_TOOLS: ReadonlySet<string> = new Set([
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

/** `system/init.capabilities` 的已知协议能力位（2.1.296 native binary 提取）。
 *  新能力位只记账、不改变行为；具体消费点按需接入（如 interrupt_receipt_v1）。 */
const KNOWN_CLAUDE_CAPABILITIES: ReadonlySet<string> = new Set([
  'interrupt_receipt_v1', 'interrupt_cancel_queued_v1', 'interrupt_send_now_v1',
  'msg_lifecycle_v1', 'request_marker_lists_v1', 'task_list_restore_v1',
  'task_list_restored_v1', 'mcp_read_resource_v1', 'mcp_tool_ui_meta_v1',
  'permission_exit_plan_mode_v2', 'register_repo_root_v1', 'transcript_v2',
  'session_envcap_v2', 'message_compose_v1', 'ui_surface_v1',
  'sdk_mcp_tools_list_changed', 'sdk_mcp_manifests',
  // 2.1.311 实测新增（相对 2.1.296 已知集），一律只记账、不改变行为（契约 282）：
  // · interrupt_requeue_taken_v1 —— 中断后已取走的排队消息重新入队；撤回仍按
  //   command_lifecycle 收口，不据此改写取消语义；
  // · lifecycle_wakeup_source_v1 —— 命令生命周期唤醒来源；现有消费只认 request id；
  // · mcp_call_result_not_for_model_v1 —— MCP 结果不交给模型的 UI 面；工具结果仍按
  //   content 归一，不再细分。
  'interrupt_requeue_taken_v1', 'lifecycle_wakeup_source_v1', 'mcp_call_result_not_for_model_v1',
]);

/** `result.terminal_reason` 已知值（2.1.296 生产端枚举；正常回合为 `completed`）。
 *  未知值只记账 —— 上游会扩这个集合，未知值仍按普通成功/失败收尾。 */
const KNOWN_TERMINAL_REASONS: ReadonlySet<string> = new Set([
  'completed', 'aborted_streaming', 'aborted_tools', 'max_turns', 'hook_stopped',
  'stop_hook_prevented', 'tool_deferred', 'tool_deferred_unavailable',
  'background_requested', 'blocking_limit', 'rapid_refill_breaker',
  'prompt_too_long', 'image_error', 'model_error', 'api_error',
  'malformed_tool_use_exhausted', 'budget_exhausted',
  'structured_output_retry_exhausted', 'turn_setup_failed',
]);

/** 连续 `system/api_error` 帧达到该数量时给用户一条「正在重试」公告。
 *  低于阈值保持静默：重试退避是正常路径，逐帧公告会污染正文。 */
const API_ERROR_NOTICE_THRESHOLD = 3;

/** resume 后补拉上下文用量（get_context_usage 控制请求）的响应超时：
 *  到点无回执静默放弃（用量环靠 SessionManager 种子兜底），绝不阻塞 resume。 */
const RESUME_USAGE_TIMEOUT_MS = 8_000;

/** 内部静默命令（`/effort`、`/goal clear`）的兜底超时：到点视为已投递并放行正文
 *  回合（旧版 CLI 无此命令时不能永远挂起）。 */
const INTERNAL_COMMAND_TIMEOUT_MS = 8_000;
/** 上述兜底超时后，迟到回执的**吞帧宽限窗口**：窗口内、且帧签名确证为本地命令
 *  结果的 result 一律吞掉，绝不当作回合收尾（否则产出无 usage 的幽灵统计行）。
 *  取 10 分钟（2026-10-20 由 60s 放宽）：CLI 冷启动/大历史 resume 可能远超 60s 不读
 *  stdin —— 实测会话 66fc3856 turn 6（omp-rpc → claude 原生交接后的首回合），CLI 消化
 *  3.3MB 合成交接 transcript 约 70s，`/effort` 回执在 8s 兜底超时后 **62.1s** 才到，
 *  刚越过 60s 窗口 ⇒ 挂账已被 prune ⇒ 漏吞落出 `durationMs:29` 的幽灵统计行（界面
 *  「0s」）。放宽不增加误吞风险：CLI 按 FIFO 消费队列，迟到回执必然先于真回合的模型
 *  产出到达，而吞帧签名（非 error + `num_turns=0` + usage 四桶全零 + 本回合零活动）
 *  结构上排除真回合。窗口**有界**（绝不无限期吞帧），超窗照旧作废。 */
const INTERNAL_COMMAND_STALE_GRACE_MS = 600_000;
/** 迟到本地命令回执的挂账上界（防引擎既不回执也不结束时无界增长）。 */
const MAX_STALE_INTERNAL_RESULTS = 4;

/** 权限档（纯审批轴）→ Claude Code CLI --permission-mode：
 *   default→default（逐次审批）、auto→acceptEdits（自动接受编辑，仍走
 *   can_use_tool 便于台账）、yolo→bypassPermissions（完全放行）。 */
const MODE_MAP: Record<PermissionMode, string> = {
  default: 'default',
  auto: 'acceptEdits',
  yolo: 'bypassPermissions',
};

/** 实际下发给 CLI 的权限模式：plan 是独立开关，开启时引擎置 'plan'
 * （只读规划），权限档仅记账；关闭即恢复已记档（两轴正交）。 */
export function effectiveClaudeMode(mode: PermissionMode, plan: boolean): string {
  return plan ? 'plan' : (MODE_MAP[mode] ?? 'default');
}

/** 可选模型别名（`claude` 接受别名或全名；启动时静态下发填充选择器）。
 *  custom 槽位是否可用取决于 ANTHROPIC_CUSTOM_MODEL_OPTION，见 readClaudeModelSlugs。 */
export const CLAUDE_MODEL_SLUGS = ['default', 'sonnet', 'opus', 'haiku', 'fable'];

/** --effort 启动旗标的实际下发值：`xhigh` 是较新档位，旧版 CLI 的 argParser
 *  对未知档直接抛 InvalidArgumentError（**进程起不来**）—— 旗标恒钳到引擎
 *  自身的降级目标 `high`（引擎对不支持 xhigh 的模型也这么钳），精确档由首个
 *  回合的 /effort 热切补齐（applyEffort，两版本都安全）。 */
export function claudeSpawnEffortLevel(effort: string | undefined): string | undefined {
  return effort === 'xhigh' ? 'high' : effort;
}

/** 从 `/effort` 回执文本解析引擎自报值域（`… Valid options are: low|medium|high|max`）。
 *  没有任何"值域/合法值"信号时返回 []（= 不回填，视为已生效）。 */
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
  /** 自定义子代理角色（合并会话覆盖后的最终态）。空 = 完全不下发 initialize。 */
  subagentRoles?: ResolvedSubagentDef[];
  /** 引擎内置代理的引擎侧开关（settings.builtinAgentSwitches，形如 `claude:Explore`）：
   *  spawn 时经受控 env 注入（见 builtinAgentEnvOverrides）；变更走与子代理角色同一套
   *  「回合边界换进程」生效路径 —— 未启动的会话在 spawn 时读最新值。 */
  builtinAgentSwitches?: string[];
  /** 引擎内置代理的同名接管启用集（settings.builtinAgentTakeovers）：把来源角色的
   *  定义与模型顶到引擎原生 agent 名上注册（见 ENGINE_BUILTIN_AGENTS[*].takeover）。 */
  builtinAgentTakeovers?: string[];
  /** 允许 Claude 在会话中提议技能（settings.claudeSkillProposals）：spawn 时
   *  经受控 env 注入 ProposeSkills 开关；仅对新会话/应用重启生效（已有 adapter 不热切）。 */
  skillProposals?: boolean;

  cliEntry?: string;
  /** 多根工作区的其余根目录 → --add-dir 放行（首个根是进程 cwd）。 */
  extraDirs?: string[];
  /** effort（reasoning 深度）；空 = 引擎默认。 */
  effort?: string;
  /** 无人值守（赛马角色会话）：自动放行一切 can_use_tool（含 ExitPlanMode），
   *  防因无人应答权限/计划审批而死锁。交互会话的 ExitPlanMode 恒走计划审批门
   *  （auto/yolo 也不例外 —— yolo 是工具权限档，不是计划工作流审批）。 */
  unattended?: boolean;
  /** 原生分叉：从此父会话 id 以 --fork-session 分叉（首个 prompt 处生新 id）。 */
  forkFromSessionId?: string;
  /** 额外 MCP 服务器配置文件路径 → --mcp-config（claude 自身的 ~/.claude MCP 仍自动加载）。 */
  mcpConfigPath?: string;
  /** 会话 system prompt 追加内容 → --append-system-prompt（browser/computer MCP
   *  工具使用提示；追加到 claude 默认 system prompt，不覆盖）。空 = 不注入。 */
  systemPrompt?: string;
  /** mcpConfigPath 物化时的合并 mcpServers key 列表（SessionManager 计算，免回读临时文件）；
   *  undefined = 原样透传用户配置（内容未知）— 仅作 'engine spawned' 日志的结构化字段。 */
  mcpServerNames?: string[];
  /** 回合活性看门狗（分钟）：连续无协议事件判僵死并中止；0 = 关，缺省 = 默认 30。 */
  turnTimeoutMin?: number;
  /** 构造期进程注入（测试/外部宿主接缝，与 createTransport/createProcess 同构）。
   *  缺省 = 真实 spawn。注入方必须返回与真实子进程同形的 ChildProcessWithoutNullStreams；
   *  适配器仍按原顺序跑 init/control_request 握手（不跳过协议）。 */
  createProcess?: (options: {
    command: string;
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    shell: boolean;
  }) => ChildProcessWithoutNullStreams;
}

interface PendingPermission {
  /** CLI control_request 的 request_id —— `control_cancel_request` 按它认领。 */
  cliRequestId: string;
  resolve: (decision: { behavior: 'allow' | 'deny'; message?: string; updatedInput?: unknown }) => void;
  toolName: string;
  input: unknown;
}

/** AskUserQuestion 提问流：一次工具调用可携 1-4 个子问题，逐问出卡收集，
 *  答案收齐后 allow + updatedInput.answers 注入放行（答案原文喂回模型）。
 *  对齐 KimiKapAdapter 的 QuestionFlow。 */
interface PendingQuestionFlow {
  /** CLI control_request 的 request_id（最终 control_response 用）。 */
  cliRequestId: string;
  /** 原始工具输入（questions 全量）— 放行时合并 answers 回注。 */
  input: unknown;
  questions: Array<{
    question: string;
    header?: string;
    multiSelect: boolean;
    options: Array<{ label: string; description?: string }>;
  }>;
  /** 已收集答案（question 文本 → label 或自定义文本）。 */
  answers: Record<string, string>;
  /** 卡片 requestId 前缀（子问题卡 = `${uiId}#${idx}`）。 */
  uiId: string;
  /** 该 flow 开启时的本地回合 id —— registry 的「跨回合不串」判据。 */
  turnId: number;
}

/**
 * 提问流聚合（**纯协议面**）：只记 flow 的原始输入 / 已收答案 / 卡片序号索引。
 * 待答、作答、结清状态全部归 `QuestionRegistry` —— 这里不存第二份「未答状态」。
 * 对外保留 Map 形状（`size`/迭代/`clear`），旧内部单测用 `clear()` 模拟应答清账时
 * 会走 registry 的 `settleOpen`，不会再留下一份可漂移的 pending 账。
 */
class ClaudeQuestionFlows {
  private readonly flows = new Map<string, PendingQuestionFlow>();

  constructor(private readonly registry: QuestionRegistry) {}

  /** 仍有 pending 提问卡的 flow 数（状态真源在 registry）。 */
  get size(): number {
    return this.registry.pendingCount();
  }

  get(uiId: string): PendingQuestionFlow | undefined {
    return this.flows.get(uiId);
  }

  set(uiId: string, flow: PendingQuestionFlow): this {
    this.flows.set(uiId, flow);
    return this;
  }

  delete(uiId: string): boolean {
    return this.flows.delete(uiId);
  }

  values(): IterableIterator<PendingQuestionFlow> {
    return this.flows.values();
  }

  entries(): IterableIterator<[string, PendingQuestionFlow]> {
    return this.flows.entries();
  }

  [Symbol.iterator](): IterableIterator<[string, PendingQuestionFlow]> {
    return this.flows.entries();
  }

  /** 整批作废：先按原因结清 registry（未答 cancelled，已答按答案结算），再丢聚合。 */
  clear(reason: QuestionSettleReason = 'cancel'): void {
    this.flows.clear();
    this.registry.settleOpen(reason);
  }

  /** 只丢聚合（registry 已由调用方逐张结清）：不触发二次结算。 */
  deleteAll(): void {
    this.flows.clear();
  }
}

/**
 * 子问题卡索引（requestId `${uiId}#${idx}` → 所属 flow + 序号）。
 *
 * **待答/作答/结清状态归 `QuestionRegistry`**，这里只回答「这张卡属于哪个 flow 的
 * 第几问」；`size` 与 `delete` 都落到 registry（settle），不再有第二份可漂移的
 * pending 映射（与 kimi `KimiQuestionSteps` 同构）。
 */
class ClaudeQuestionSteps {
  private readonly index = new Map<string, { flow: PendingQuestionFlow; idx: number }>();

  constructor(private readonly registry: QuestionRegistry) {}

  get size(): number {
    return this.registry.pendingCount();
  }

  get(requestId: string): { flow: PendingQuestionFlow; idx: number } | undefined {
    return this.index.get(requestId);
  }

  keys(): IterableIterator<string> {
    return this.index.keys();
  }

  entries(): IterableIterator<[string, { flow: PendingQuestionFlow; idx: number }]> {
    return this.index.entries();
  }

  [Symbol.iterator](): IterableIterator<[string, { flow: PendingQuestionFlow; idx: number }]> {
    return this.index.entries();
  }

  /** 出卡：绑定 flow 序号 + 在 registry 开卡（同一 pending 卡重复绑定幂等）。 */
  bind(
    requestId: string,
    flow: PendingQuestionFlow,
    idx: number,
    options: readonly PermissionOptionView[],
  ): void {
    const q = flow.questions[idx]!;
    this.registry.open(requestId, {
      options,
      multi: q.multiSelect,
      ...(q.header === undefined ? {} : { header: q.header }),
      flowId: flow.uiId,
      turnId: flow.turnId,
    });
    this.index.set(requestId, { flow, idx });
  }

  /** 收卡：注销索引 + 结清（已答卡按答案结算 —— 答案不因收卡丢失）。 */
  delete(requestId: string): boolean {
    this.index.delete(requestId);
    return this.registry.settle(requestId, 'cancelled') !== undefined;
  }

  /** 只注销索引（作答已显式 settle 过；重复 settle 幂等，这里避免误传口径）。 */
  drop(requestId: string): void {
    this.index.delete(requestId);
  }

  /** 某 flow 的其余在册卡整批注销并结清（跳过/取消 = 整单放弃）。 */
  clearFlow(flow: PendingQuestionFlow): void {
    for (const [requestId, step] of [...this.index]) {
      if (step.flow !== flow) continue;
      this.index.delete(requestId);
      this.registry.settle(requestId, 'cancelled');
    }
  }

  /** 整批结清（会话终态）：未答 cancelled，已答按答案结算。 */
  clear(reason: QuestionSettleReason = 'cancel'): void {
    this.index.clear();
    this.registry.settleOpen(reason);
  }

  /** 引擎换代 / 适配器重启：索引与状态整代作废（旧代答案不会串到新卡）。 */
  reset(): void {
    this.index.clear();
    this.registry.clear();
  }
}

/** 一条在途的「撤回引导」请求（`cancel_async_message`）。
 *
 *  两段式等待（协议事实）：
 *   ① `control_response` 的 `{cancelled:boolean}` —— true 即撤销成功；
 *   ② `cancelled:false` = 命令已不在队列（可能刚被 started 消费），CLI 不再给
 *      更细的原因 ⇒ 转入命运帧窗口，等 `command_lifecycle{started|cancelled}` 定案。
 *
 *  以 uuid 为键（与 `pendingSteerUuids` 同键）：同一队列项的重复点击复用同一条
 *  在途请求，不重复发 control_request。 */
interface PendingSteerCancel {
  messageId: string;
  uuid: string;
  requestId: string;
  resolve: (result: SteerCancelResult) => void;
  promise: Promise<SteerCancelResult>;
  timer: NodeJS.Timeout | undefined;
  /** `response` = 等 control_response；`lifecycle` = 等命运帧判决。 */
  phase: 'response' | 'lifecycle';
}

export class ClaudeAdapter implements EngineAdapter {
  private child: ChildProcessWithoutNullStreams | undefined;
  private subagentDefs: ResolvedSubagentDef[] = [];
  /** 引擎内置代理开关（spawn 时注入受控 env；与子代理角色同指纹参与换进程判定）。 */
  private builtinSwitches: string[] = [];
  /** 引擎内置代理的同名接管启用集（initialize.agents 里改用原生 agent 名注册）。 */
  private takeovers: string[] = [];
  /** 设置页 ProposeSkills 开关（spawn 时注入受控 env；仅新进程生效）。 */
  private skillProposals = false;
  private pendingAgentsKey: string | undefined;
  private appliedAgentsKey: string | undefined;
  /** 待确认的 agents initialize 请求 id；超时按 fire-and-forget 收敛。 */
  private readonly agentInitRequests = new Set<string>();
  private agentInitAckTimer: NodeJS.Timeout | undefined;
  /** 上面那条兜底定时器所服务的请求 id（每代至多一条，`syncAgentsInit` 换代时重挂）。
   *  回执到达时据此判定「该撤的是不是自己那条」—— 只按「有定时器就撤」会误撤
   *  后续请求的兜底（见 `handleControlResponse`）。 */
  private agentInitAckFor: string | undefined;
  /** resume 后补拉上下文用量（get_context_usage）的在途请求：每代 spawn 至多一条，
   *  control_response 到达或超时结清；进程代际更替（重 spawn）时旧请求即时作废。 */
  private resumeUsageRequest: { requestId: string; timer: NodeJS.Timeout } | undefined;
  /** output_file 增量轮询器（异步子代理）。 */
  private readonly outputPollers = new Map<string, { path: string; offset: number; timer: NodeJS.Timeout }>();

  private sessionId = '';
  private turnId = 0;
  private disposed = false;
  private promptActive = false;
  private mode: PermissionMode;
  private plan: boolean;
  private modelId: string;
  /** init 事件里引擎解析出的后端实际模型全名（代理场景下是上游名，官方是
   *  具体型号）；随 turn.ended 下发，供用量统计按真实模型名聚合（'sonnet'
   *  别名仅保留在选择器与 spawn 下发，不污染聚合）。 */
  private resolvedModel: string | undefined;
  private effort: string | undefined;
  /** 已通过 /effort 斜杠命令生效的思考档（避免重复下发）。 */
  private appliedEffort: string | undefined;
  /** 已被引擎接受的最新权限档（set_permission_mode 回执为准）：被拒时回滚用。 */
  private appliedMode: { mode: PermissionMode; plan: boolean };
  /** 在途的 set_permission_mode 请求（requestId → 发起时的档位），回执核对用。 */
  private readonly pendingModePushes = new Map<string, { mode: PermissionMode; plan: boolean }>();
  /** 已因引擎值域不足而回落的请求档（防每回合重发同一条必被拒的 /effort）。 */
  private readonly effortFallbacks = new Set<string>();
  /** 内部静默命令（如 /effort）进行中：此时抑制一切 UI 事件，
   *  下一条 result 典现它而不当作真回合收尾。 */
  private internalCommandDone: ((resultText?: string) => void) | undefined;
  /** 兜底超时后**仍在等回执**的内部命令条数（带失效时刻）：超时放行正文回合时
   *  登记，之后到达的本地命令 result 据此吞掉 —— 不登记的话，那条 result 会落进
   *  `handleResult` 的正常收尾路径，产出一条无 usage 的幽灵 turn_end
   *  （2026-10-03 实测：`/effort` 回执迟到 2.2s ⇒ 120ms 的假统计行 + 紧接真回合）。
   *  只装「已超时放行」的账，未超时的仍走 `internalCommandDone` 单槽快路径。 */
  private staleInternalResults: number[] = [];
  private readonly stdoutReader = createStdioLineReader({
    maxBufferedBytes: MAX_STDOUT_BUFFER_CHARS,
    onOverflow: () => compatAudit.record('claude', 'parse-error', 'stdout-buffer-overflow'),
    onLine: (raw) => {
      const line = raw.trim();
      if (line) this.handleLine(line);
    },
  });
  private readonly stderrTail: string[] = [];
  /** 本回合结束的 resolve（result 事件到达时兑现）。 */
  private turnDone: (() => void) | undefined;
  /** 活性看门狗计时器：回合内任何协议事件到达即重排；连续超时零事件才火灾。 */
  private turnWatchdog: NodeJS.Timeout | undefined;
  /** 等待用户输入（提问卡/权限卡/计划审批）中：协议事件不再重排看门狗（对齐 TurnWatchdog.pause）。 */
  private watchdogPaused = false;
  /** 看门狗火灾后的 interrupt 宽限计时（唤不回即杀进程树）。 */
  private watchdogKillTimer: NodeJS.Timeout | undefined;
  /** 本进程死于看门狗强杀：exit 走静默收尾（火灾时已报错，不重复）。 */
  private watchdogKilling = false;
  /** 挂起态用户停止后的杀树宽限计时（见 cancel()/armStopKillFallback）。 */
  private stopKillTimer: NodeJS.Timeout | undefined;
  /** 本进程为兑现用户停止被强杀：exit 按 interrupted 静默收尾（不弹意外退出错误）。 */
  private stopKilling = false;
  /** compact() 触发的 /compact 回合标记 — 见 prompt() 的 compactPromptActive。 */
  private compactTurnActive = false;
  /** 当前回合是否为 /compact 命令回合（含用户手输）：background 收尾 + 进度提示。 */
  private compactPromptActive = false;
  /** compact 回合内 compacting 提示只发一次。 */
  private compactStatusSeen = false;
  /** compact 卡是否已被正常结果（compact_boundary/result）收尾。
   *  false + compactStatusSeen = 「卡开着但没等到结果」——回合收尾时要兜底关掉，
   *  否则压缩失败（如上游 400 超窗）会让卡片永远停在「正在压缩上下文…」
   *  （2026-09-30 事故：手机端一直显示压缩中，落库卡在 in_progress，
   *  直到应用重启才被加载期收敛成 canceled）。 */
  private compactCardSettled = true;
  /** 手动压缩卡的合成 id —— **跨适配器代唯一**（见 toolCard.syntheticCardId），
   *  且按回合键控：四帧（in_progress / failed / completed / finishTurn 兜底）共享
   *  同一 id 配对，换回合即自动重新取号。
   *  为什么不能用 `compact-<turnId>`：适配器代每次唤醒重建、局部 turnId 从 1 重计，
   *  而消息折叠只按 toolCallId 认卡（跨回合配对是刻意契约）—— 撞号会把新压缩
   *  并进几天前的旧卡（2026-10-02 实测事故）。
   *  **按回合键控而非依赖收尾复位**：finishTurn 有无回合早退分支，靠「轮末清空」
   *  在早退路径上会漏清、把 id 泄漏给下一回合（键控让这条路径不存在）。 */
  private compactCardId: { turnId: number; id: string } | undefined;
  /** 引擎**自动**压缩卡（普通回合内触发，无配对回合边界）的合成 id —— 同回合内
   *  复用（compact_boundary 与 compact_result 双至仍并一张卡），按回合键控。 */
  private autoCompactCardId: { turnId: number; id: string } | undefined;
  /** result.modelUsage 里的 contextWindow（usage.update 的 size 来源，2.1.x 实测携带）。 */
  private lastContextSize = 0;
  /** 最近一次主线程 API 调用的上下文占用（assistant 消息 usage 的
   *  input + cache_read + cache_creation）。Claude Code 的 result.usage 是
   *  回合内多次 API 调用的累计值，不能当上下文占用；必须取最后一次
   *  assistant 消息的单次 usage（2.1.220 源码验证，状态栏同口径）。 */
  private lastApiInputTokens = 0;
  /** 回合用量账（挂起池 + 结算行 + 在途快照的唯一实现，见 `../turnUsage`）。
   *  claude 的账**只走挂起池**：普通回合的 result 用量与挂起期的 result 用量
   *  进同一个池，靠池的「并入即清空」保证跨回合残留不可能发生 —— 这正是
   *  「快照严禁读 lastUsage」那条约束的结构化写法（池空 ⟺ 无可信在途量）。 */
  private readonly turnUsage = new TurnUsageAccumulator();
  /** 回合内逐 API 调用的**模型归属**（`callMatchKey(帧 model)` → 去重 `message.id`）。
   *  用途：回合账按模型分账后的**请求数** —— `result.modelUsage` 只给 token 与费用，
   *  不给逐模型调用次数；而每条完整 assistant 帧带 `message.id`，一次 API 调用会产出
   *  **多条帧**（thinking 块一条、tool_use 块一条，`message.id` 相同，2026-09-20 实测
   *  2.1.274：主线程 2 次调用 = 2 个 id 出现在 3 条帧里；子代理 3 次调用 = 3 个 id 出现在
   *  5 条帧里），按 id 去重即真实调用次数。清账与 `turnUsage` 同点（回合收尾 / dispose）。 */
  private readonly apiCallIdsByModel = new Map<string, Set<string>>();
  /** 上一帧 result 的 `modelUsage` 快照（模型名 → 已归一三元组）—— 该字段是**会话累计**
   *  口径，见 `handleResult` 的差分注释；按帧差分即得逐回合增量。
   *  **跨进程重建保留**：`--resume` 下 CLI 会按历史播种累计值，旧快照正是差分基线；
   *  真·零起跑的新代由 `diffCumulative` 的回退判据整份计入。 */
  private lastModelUsage = new Map<string, UsageBreakdown>();
  /** resume 首帧基线是否已处理：新适配器/新进程的第一次 `result.modelUsage`
   *  可能是**整段会话历史累计**。若没有内部命令先种基线，首个真回合必须只取
   *  本回合逐调用帧的真实量，否则整段历史会被当成本回合账重复计入。
   *  首个带 `modelUsage` 的 result 处理后置真；空 modelUsage 的终态帧不抢占。 */
  private resumeBaselineConsumed = false;
  /** `{}` + result.usage 的协议矛盾每代只审计一次（compat-audit 只按指纹落盘样本，
   *  计数仍会涨；常态降级不该把诊断面刷成增长信号）。 */
  private deltaEmptyUsageAudited = false;
  /** 已随前面的 result 报出去的逐模型调用数 —— 挂起期（后台子代理等待）一个回合会有
   *  **多条 result**，逐模型计数必须报**增量**：`apiCallIdsByModel` 是本回合累计集，
   *  每条 result 都报累计值的话，挂起池相加会把调用次数重复计（`apiCalls` 虚高）。 */
  private readonly apiCallsReportedByModel = new Map<string, number>();
  /** 已喂进 `turnUsage` 在途槽的帧身份（`message.id`；无 id 时用「模型+四元组」指纹）。
   *  一次 API 调用产出**多条帧**（thinking/text/tool_use 共用同一份 usage），不去重
   *  会把同一次调用累加数倍（实测 587 个 id 里 488 个出现多次）。清账与 `turnUsage`
   *  同点（回合收尾 / dispose）。 */
  private readonly inFlightFrameIds = new Set<string>();
  /** 待应答的 can_use_tool 权限请求（requestId → pending）。 */
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  /** AskUserQuestion 提问卡**状态机**（内核件 `lifecycle/questionRegistry`）：
   *  作答/结清/跨代语义全归它，提问流与卡片索引只是协议聚合（无第二份未答状态）。 */
  private readonly questions = new QuestionRegistry();
  /** AskUserQuestion 提问流聚合（uiId → flow）：只承载协议输入与已收答案。 */
  private readonly questionFlows = new ClaudeQuestionFlows(this.questions);
  /** 子问题卡 requestId（`${uiId}#${idx}`）→ 所属流 + 序号（纯索引，状态在 registry）。 */
  private readonly questionSteps = new ClaudeQuestionSteps(this.questions);
  /** **在途前台工具账**：tool_use 入账、其 tool_result 出账（回合起点 `prompt()` 清空）。
   *  唯一用途是**回合活性判据** —— 兜底收回合（armAgentSettleFallback）据此区分
   *  「引擎真消停」与「前台工具正在长执行」（后者零协议帧，与前者在事件流上同形）。
   *  ⚠ 生命周期守卫，勿当展示缓存删。子代理转发的内部工具调用在 emitToolUse 的
   *  `if (subagentId)` 早退处返回（不到入账点），故本账只含主线程工具。 */
  private readonly toolCallSeen = new Set<string>();
  /** 工具卡生命周期内核：claude 这边只接 **tool_use 开卡 / tool_result 终态** 主生命周期
   *  （见 `openToolCard` / `settleToolCard`）。registry 是「终态只能 merge」的结构性保证；
   *  其余标题/元数据/进度补丁帧保持原有构造路径（它们是**补丁语义**，不走 registry 发帧）。
   *  生命周期与 `toolCallSeen` 同点清空（spawn / reset / prompt 起点 / dispose）。 */
  private readonly toolCards = new ToolCardRegistry();
  /** 本代**已发过工具卡**的主线程 tool_use_id（有界 FIFO）：`tool_use_summary` 只许
   *  认领这些 id。对未知 id 发 `tool.upsert` 会在 fold 里**新建**一张 pending 卡
   *  （标题 = UUID、永久转圈）—— 宁可丢弃摘要，绝不凭空造卡。 */
  private readonly emittedToolIds = new Set<string>();
  /** 子代理转发的内部 tool_use_id（`parent_tool_use_id` 非空，有界 FIFO）：主会话
   *  **不得**认领这些 id 的 task_started —— 其终态 task_notification 只投递给子代理，
   *  父会话永远等不到；认领会挂起回合并在消息库留下永不收敛的
   *  `{background:true}` 占位卡（2026-10-20 僵尸后台卡事故）。 */
  private readonly subagentToolUseIds = new Set<string>();
  /** 逐工具已上报的 elapsed（整秒）：`heartbeat` / 重复帧同值不重绘。 */
  private readonly toolProgressSeen = new Map<string, number>();
  /** 已上报 retry 微标的卡 id：后续不带 `subagent_retry` 的进度帧要**显式清键**
   *  （content 是浅合并，缺键不会移除旧值；重试恢复后徽标会永久滞留）。 */
  private readonly retryToolUses = new Set<string>();
  /** 已消费的工具摘要指纹（`toolId\0summary`）：引擎重发不叠帧。 */
  private readonly toolSummarySeen = new Set<string>();
  /** **在途 LLM 请求**：CLI 发 `system/status{requesting}` 置位，响应进度帧
   *  （stream_event / assistant / user / result）到达清零。**system 帧一律不清** ——
   *  `system/api_error` 是非 status 帧，重试退避期必须保持让位（否则退避静默 >15s
   *  照旧误收尾，2026-09-26 真机实证）。判据语义：请求周期已开始、响应尚未开始
   *  （TTFT 窗口），这正是 lastActivityAt 覆盖不到的那段静默。 */
  private requestInFlight = false;
  /** 连续 `system/api_error` 帧计数（响应进度帧清零；阈值见 API_ERROR_NOTICE_THRESHOLD）。 */
  private consecutiveApiErrors = 0;
  /** 已出过自动压缩失败卡的回合号（防同回合重复帧叠卡；按 turnId 键控，
   *  注入回合也能正确重新出卡）。 */
  private autoCompactFailureTurnId: number | undefined;
  /** 本回合是否已发过 api_retry 重试公告（防同一回合多次重试刷屏）。 */
  private apiRetryNoticeSent = false;
  /** 本回合是否收到 `system/turn_preempted`（快速追问抢占）；result 收尾时消费一次。 */
  private preemptedTurn = false;
  /** reset 后的旧会话 id：在后续 init/result 回填新 id 前，忽略携带旧 id 的迟到帧，
   *  防止 `captureSession` 把刚换掉的会话号回滚（并产生幽灵回合）。 */
  private resetPendingOldSessionId: string | undefined;
  /** 已记账的 init 面漂移指纹（同一适配器代内去重，避免每回合 init 刷屏）。 */
  private readonly surfaceDriftSeen = new Set<string>();
  /** 在途 interrupt 请求 id（`interrupt_receipt_v1` 回执解析/诊断用）。 */
  private readonly pendingInterruptIds = new Set<string>();
  /** Claude 2.1.x Task* 清单（跨回合持久；引擎不推快照，客户端增量聚合）。 */
  private readonly taskEntries = new Map<string, PlanEntry>();
  /** TaskCreate tool_use_id → 暂存（引擎分配的数字 id 在 tool_result 文本里）。 */
  private readonly pendingTaskCreates = new Map<string, { subject: string; description?: string }>();
  /** Task* 工具调用 id — 其 tool_use/tool_result 不出工具卡（已投射计划面板）。 */
  private readonly taskToolCalls = new Set<string>();
  /** 子代理（Task/Agent 工具）卡状态：parent_tool_use_id（= Task/Agent 的 tool_use id）→ 进度/摘要缓冲。 */
  private readonly subagentCards = new Map<string, ClaudeSubagentCard>();
  /** Monitor 工具卡台账（tool_use_id → 标题 + 监控视图）：tool_progress 更新、
   *  tool_result 收卡、reset/dispose 取消共用。 */
  private readonly monitorCards = new Map<
    string,
    {
      title: string;
      monitor: MonitorTaskView;
      taskId?: string;
      /** **真实**事件计数（不受 50 条尾部窗口限制）：卡面「N 事件」不能随窗口饱和。 */
      eventCount: number;
    }
  >();
  /** Monitor 的 task_id → tool_use_id（dispatch 回执/ task_started 登记，task_notification 反查）。 */
  private readonly monitorTaskIdToToolUse = new Map<string, string>();
  /** 后台异步子代理登记（2.1.220 实测协议）：system/task_started 的 tool_use_id 集
   *  + task_id → tool_use_id 反查。此类 Agent 调用的 tool_result 是立即返回的
   *  「Async agent launched」派发回执（不是完成）；真实完成走 system/task_notification
   *  （status=completed/failed/stopped + summary 全文），随后 CLI 自起注入回合汇报。 */
  private readonly asyncTaskIds = new Set<string>();
  private readonly taskIdToToolUse = new Map<string, string>();
  /** 已由 task_notification 收卡删卡、但 AgentOutput 尚未到达的子代理 tool_use_id
   *  → 收卡那一刻的 subagent 元数据（供迟到报告逐字段合并，缺失维度不被清空）。
   *  实测 2.1.259（第三方端点）：通知先到、Agent 工具自身的 tool_result 后到，而
   *  resolvedModel / agentType / stats 只在这份结构化报告里 —— 卡已不在时靠这份
   *  小台账兜接，否则模型徽标与真实 token 统计会永久缺失（通知自带的 usage 恒 0）。
   *  迟到报告可能只带部分字段（如仅 resolvedModel），故必须保底旧值再覆盖。
   *  保留策略：命中即删、上限 64 逐出最旧；**跨回合保留**（迟到报告可能落在通知
   *  引发的注入回合里，按回合清空会误丢），仅在会话销毁与进程收敛两处生命周期清空。 */
  private readonly closedSubagentToolUses = new Map<string, ToolCallContent['subagent']>();
  /** 动态工作流（Workflow 工具）卡：tool_use_id → 聚合视图。 */
  private readonly workflowViews = new Map<string, WorkflowRunView>();
  /** 携带池：不属于任何在途回合的用量。两个来源：
   *  ① workflow 成员调用数估算（终态喂入，只喂 calls 不喂 token —— 成员 token
   *     已含在进程级 `result.modelUsage`，随后续 result 差分收账）；
   *  ② 被吞掉的内部命令 result 的逐 result 增量（迟到 title call 等，token 只能
   *     从这里落账，见 `absorbResultDelta`）。
   *  由 `takeBackgroundUsage()` 交 SessionManager 冲进兜底台账。 */
  private readonly backgroundUsage = new TurnUsageAccumulator();
  /** 携带池同行的 **workflow run 墙钟**（ms；引擎 `usage.duration_ms` 真值，与卡面
   *  「总耗时」同源）：终态喂 calls 时同批累计，`takeBackgroundUsage()` 一并带出
   *  （台账行 `genMs`）。成员 token 由进程级 modelUsage 差分收进回合账、其父级
   *  llmMs 不含该工具区间 —— 时长只经本条道落账，两通道不双计。 */
  private backgroundDurationMs = 0;
  /** 后台工作流任务：task_id → tool_use_id。 */
  private readonly workflowTaskIdToToolUse = new Map<string, string>();
  /** tool_use_id → task_id（收尾/清理用）。 */
  private readonly workflowToolUseToTaskId = new Map<string, string>();
  /** 最近一次 task_started 的 workflow tool_use_id。
   *  workflow_agent 快照未携带 task_id（2.1.220 实测），v1 用它归属当前活动工作流。 */
  private activeWorkflowToolUseId: string | undefined;
  /** 注入回合（后台子代理完成通知驱动的引擎自发迷你回合）进行中：空闲期收到的
   *  system/init 即其开始（init 只随回合到达，启动/重连无 prompt 不会自发 init
   *  —— scripts/_probe-init-timing.mjs 实测）。建模为独立 background 回合：正文
   *  与统计行进新时间线段，不再粘到上一回合的统计行之后。 */
  private injectedTurnActive = false;
  /** 回合挂起（后台 Agent 仍在跑）期间到达的 result 用量/耗时累积 —— 真正收尾时
   *  合并进唯一的 turn_end 统计行（主线程派发 + 各注入回合播报的总账）。 */
  private heldDurationMs = 0;
  /** 主回合 result 已到但后台 Agent 仍在跑 = 回合挂起中（等 task_notification
   *  + 注入回合播报完毕才真正 turn.ended）。 */
  private turnHeld = false;
  /** 最后一条协议事件时刻（agentSettleTimer 的静默判定用）。 */
  private lastActivityAt = 0;
  /** 最后一个后台 Agent 收卡后注入回合未跟随（异常静默）的兜底收回合定时器。 */
  private agentSettleTimer: NodeJS.Timeout | undefined;
  /** 引擎后台任务挂起账本（精确链路：tool_use 嗅探 started + task_notification
   *  terminated + 注入回合消费 pending）：alive=存活任务数，pending=已完成但结果
   *  接续回合尚未开始的任务数 —— 事件契约与「消停」延迟语义见 types.ts 的
   *  background.status / turn.ended.backgroundPending。
   *
   *  计数、key 去重/幂等、tombstone、pending TTL 定时器与广播快照全部收敛在共享件
   *  `../backgroundLedger`（同一套算术在 codex / KAP / opencode 各写了一遍）。
   *  `retiredMax` 用缺省值（**开 tombstone**）：claude 的终态来自**嗅探**，锚不实
   *  —— 结果可能早已随原调用前台返回，`running` 回执此刻才到，重申就是假账。 */
  private readonly bg = new BackgroundLedger(
    {
      emit: (s) => this.emit({ type: 'background.status', ...s }),
      log: (message, fields) => log.info('engine.claude', message, { sessionId: this.sessionId, ...fields }),
    },
    { pendingChannel: true, pendingTtlMs: BG_PENDING_TIMEOUT_MS },
  );
  /** **由嗅探认定为后台**的 tool_use_id（Bash/Agent 的 `run_in_background` 嗅探）。
   *  这是**分类**台账（活到卡收完，供收卡路径分流），与账本的「存活」计数生命周期
   *  不同：任务可能已终态出位而卡还没收。清除点只有引擎 exit/restart 的扫卡。 */
  private readonly bgSniffedToolUses = new Set<string>();
  /** **真·后台任务**登记（tool_use_id）：只有登记过的 task_notification 才允许动
   *  挂起账本、才广播 terminated（→「后台任务已完成」公告）。
   *
   *  缘由（2.1.259 真机实测）：CLI 的 v2 task 系统给**任何跑得够久的工具调用**都发
   *  task_started/task_notification —— 前台 Bash 跑满数秒即发一条
   *  `{task_type:'local_bash', is_backgrounded:false}`，每次前台 Agent 派发必发
   *  `{task_type:'local_agent', is_backgrounded:false}`。旧实现无条件把这些通知当
   *  后台终态处理：一条会话实测 144 条假「后台任务已完成」公告，且每次通知都
   *  每次通知都让 pending +1 —— 日志里 171 次兜底超时复位、13 次完成语义被推迟。
   *  两条来源共同登记（缺一不可）：① tool 入参 run_in_background===true 的嗅探
   *  （已上线且实测可靠的信号）；② task_started 的 is_backgrounded===true（引擎
   *  自陈；即便某版本恒 false，也由 ① 兜住，不会漏计真后台任务）。 */
  private readonly bgTaskToolUses = new Set<string>();
  /** 已计数任务的展示标题（tool_use_id → title）— terminated 快照带 title 用。
   *  取值优先引擎人写 description（见 backgroundTaskTitle），命令原文只作截断回退 ——
   *  公告取的就是它，整条管道进会话流即源于此处取值不当。 */
  private readonly bgTaskTitles = new Map<string, string>();
  /** 后台 **Bash** 派发回执已收（task_notification 先于 tool_result 到达的乱序保护）：
   *  卡已按通知的真 summary 收掉，迟到的回执不得再把它改写成派发文案。
   *  与 closedSubagentToolUses 同款有界台账（超过上限丢最旧）。 */
  private readonly bgReceiptTombstones = new Set<string>();
  /** 同步子代理收卡去抖：tool_result 已到、但 forward 转发的 text 可能仍在异步
   *  flush —— 延迟一个 flush 窗口再标 completed（text 到达去抖重置），避免
   *  「子代理刚创建就 Done、text 还在流」。多并发子代理各自一槽（早先单槽实现
   *  会互相顶掉定时器，导致先到的卡永远漏标 completed）。 */
  private readonly pendingClose = new Map<string, { isError: boolean; summary: string | undefined; turnId: number; timer: NodeJS.Timeout; meta?: ToolCallContent["subagent"] }>();
  /** 本回合累计输出字符数（result 无 usage 时兜底估算）。 */
  private turnOutputChars = 0;
  private lastUsage: UsageInfo | undefined;
  private started = false;
  /** interrupt 落在 turn 未开跑的空窗：记账，回合一开立即补发。 */
  private cancelRequested = false;
  /** 引擎自报的协议能力位（`system/init.capabilities` 字符串数组）。
   *  **feature-detect 而非版本嗅探**（上游源码注释原文：`Protocol capabilities this CLI
   *  supports, so SDK consumers can feature-detect instead of version-sniffing`）。
   *  本适配器只消费与本端行为相关的一条：`msg_lifecycle_v1`（排队命令命运帧）。
   *  每帧 init 覆盖（「newest frame wins」），旧 CLI 不带该字段 = 空集 = 走旧路径。 */
  private engineCapabilities = new Set<string>();
  /** 待确认的原生 steer（uuid → { 渲染层队列项 id, 是否已发过确认 }）。
   *
   *  claude 的 steer 是「把第二条 user 消息写进 stdin」：CLI 立刻回一条
   *  `command_lifecycle{state:'queued'}`，真正**被当前回合消费**时才发 `started`
   *  （探针实测：工具执行中写入 → queued → started（工具结束的边界）→ completed
   *  （本回合 result 之前）⇒ 单 result、确为同回合插话）。
   *
   *  故 `started` 就是「模型真的会看到这条输入」的确认锚点（对齐 codex 的
   *  `steer.confirmed` 语义）：命中即发 `steer.confirmed`。
   *
   *  **`confirmed` 位与台账寿命**（对抗评审 D1）：`started` 不是终态 —— 上游明载
   *  `cancelled` 覆盖「consumed into a turn that was aborted (interrupt) or died on a
   *  hard failure」⇒ `started → cancelled` 是合法序列。若在 `started` 就删台账，后续
   *  那条 `cancelled` 会撞上「非本端 uuid」早退被无声丢弃，已发出的「已送达」宣称
   *  就成了**不可撤回**的谎言。故条目保留 `confirmed` 位直到终态帧才清。 */
  private readonly pendingSteerUuids = new Map<string, { messageId: string; confirmed: boolean; cancelPending?: boolean }>();
  /** 在途的撤回请求（uuid → 等待器）。`cancelPending` 位由 `cancelSteer` 在**发请求前**
   *  置位（prewait）：`command_lifecycle{started}` 先于 control_response 到达时，
   *  据此立即判定「已进入当前回合」并兑现等待器，不必干等回执超时。 */
  private readonly pendingSteerCancels = new Map<string, PendingSteerCancel>();
  /** 是否已发出模型/模式列表（避免重复）。 */
  private announcedMeta = false;
  /** 新会话由我方生成确定性 session-id（传 --session-id）；续接/分叉不置。 */
  private ownSessionId = false;
  /** MCP 服务器失败提示只发一次（init 每回合重发，防刷屏）。 */
  private mcpFailureReported = false;
  /** Goal 状态快照（本地持有，CLI 无回放面）。null = 无 goal。 */
  private goal: GoalInfo | null = null;
  /** goal 计时：goalAccumMs 存已累计 active 时长，goalResumedAt 为本轮 active 起点（0 = 非 active）。 */
  private goalAccumMs = 0;
  private goalResumedAt = 0;
  /** pause 标记：下个续跑回合 init 到达时 interrupt 掐断。 */
  private goalPauseRequested = false;
  /** 连续 pause interrupt 次数（防死循环：连续 3 次仍自起 → 升级 clear）。 */
  private goalInterruptCount = 0;
  /** goal 用量本地累计（回合 usage 叠加，非引擎原生口径，仅作见）。 */
  private goalTokensAccum = 0;
  /** goal 完成推断定时器：注入回合收尾后若 goal 仍 active 且一段时间无新 init 到达，
   *  推断 Stop hook 判断已完成，emit goal complete（看门狗兜底，优先结构化信号）。 */
  private goalCompletionTimer: NodeJS.Timeout | undefined;
  /** /goal 首回合待认领：命令已发 stdin、回合 init 未到。期间 prompt() 串行等待
   * （防 stream-json stdin 交错污染）；init 认领或 8s 超时/dispose 时清除。 */
  private goalCommandPending = false;
  /** goal 首回合认领等待链：init 落定（true）/ 超时或 dispose（false）兑现。 */
  private goalCommandWaiters: Array<(claimed: boolean) => void> = [];
  /** stop-hook-error 公告节流：每个 goal 生命周期只公告一次（setGoal/resume 复位）。 */
  private goalHookWarned = false;
  /** Stop hook 在本 goal 生命周期内报过错：完成推断看门狗的「无续跑 = 判完成」
   *  前提不再成立（没续跑是评估挂了，不是判 yes）—— 超时落 blocked 而非 complete。
   *  续跑 init 到达（机制仍工作）与 setGoal/resume/dispose 时复位。 */
  private goalHookBroken = false;
  /** pause 防死循环升级 clear 的延迟落笔标记：interrupt 掐掉当前续跑回合，
   *  待其收尾、引擎空闲后由 finishTurn 补发 /goal clear（此刻写 stdin 不与
   *  任何回合交错；控制面 clear 亦会复位本标记）。 */
  private goalEscalationClear = false;
  /** 升级 clear 时被清掉的目标原文：落笔前区分「旧目标的续跑帧」（必须忽略，
   *  否则 GoalBar 闪回）与「真正的新目标」（模型提议/另一客户端设置 —— 应作废
   *  这次延迟清除，不能把新目标一并清掉）。 */
  private goalEscalationObjective: string | undefined;
  /** 本端已清除、但引擎尚未确认（`active_goal:null` 未到）的目标原文。
   *  清除后引擎续跑回合的 Stop-hook 评估仍可能推同目标的非空 active_goal：
   *  不拦会把 GoalBar 重新点亮，随后的 null 还会被误报成「目标已达成」。 */
  private clearedGoalObjective: string | undefined;
  /** 引擎**权威 goal 面**（`active_goal` 顶层帧）已到达：为真时关闭本地
   *  「30s 无续跑推断完成」——完成/清除一律以引擎推送为准。未到达（旧 CLI /
   *  引擎未启用该帧）保留原推断兜底，绝不因为「没收到」而让 GoalBar 消失。
   *  **stop-hook 故障路径仍保留推断**（见 finishTurn 的 `goalHookBroken` 分支）：
   *  续跑机制本身挂了时引擎不会再推 active_goal，不能把状态永远钉在 active。 */
  private goalAuthority = false;
  /** 引擎空闲等待链：setGoal/controlGoal（斜杠命令写 stdin 面）等待
   *  prompt/注入/goal 首回合/内部命令全部落定再动笔 —— 与 prompt() 的
   *  串行化同一互斥约定（stream-json stdin 交错两条 user 消息会污染回合）。
   *  finishTurn / sendInternalCommand / settleGoalCommand / dispose 兑现。 */
  private engineIdleWaiters: Array<() => void> = [];
  /** stdin 写互斥：waitEngineQuiesce 通过后才持有；prompt/setGoal/controlGoal
   *  写入 user/斜杠命令后释放，之后由 promptActive/goalCommandPending/
   *  internalCommandDone 等状态继续挡住后来者（防并发调用同时通过空闲检查）。 */
  private engineStdinBusy = false;

  constructor(
    private readonly opts: ClaudeAdapterOptions,
    private readonly emit: EngineEventSink,
  ) {
    this.mode = opts.permissionMode ?? 'default';
    this.plan = opts.planMode === true;
    this.modelId = opts.modelId || 'default';
    this.effort = opts.effort || undefined;
    // opts.effort 随 --effort 启动旗标生效（若有），视为已生效初值。
    this.appliedEffort = claudeSpawnEffortLevel(opts.effort || undefined);
    this.appliedMode = { mode: this.mode, plan: this.plan };
    // 会话 id 优先级：续接（resume）> 父会话（fork）> 新建。
    // 新会话我方预生成确定性 UUID 传 --session-id，使 engineSessionId 即使
    // 首回合未完成也可持久化/续接（scripts/probe-claude-features.mjs 实测采纳）。
      this.subagentDefs = opts.subagentRoles ?? [];
      this.builtinSwitches = [...(opts.builtinAgentSwitches ?? [])].sort();
      this.takeovers = [...(opts.builtinAgentTakeovers ?? [])].sort();
      this.skillProposals = opts.skillProposals === true;
      this.appliedAgentsKey = this.subagentDefs.length || this.builtinSwitches.length ? undefined : '';
      // 全局 env 覆盖逐角色配置的冲突检测：settings.env 优先级高于进程 env，
      // 与 CLI 实际解析顺序一致。truthy 即生效，不在此处假设 'inherit' 例外。
      // 版本门：2.1.251 起该变量降级为「仅默认」（角色 model: 优先），不再构成
      // 覆盖冲突 —— 仅旧语义（claudeSubagentModelOverridesAll）才报警告。
      const override = readClaudeEnv()['CLAUDE_CODE_SUBAGENT_MODEL'];
      if (override && claudeSubagentModelOverridesAll(opts.cliEntry) && this.subagentDefs.some((d) => d.model)) {
        this.emit({ type: 'subagents.conflict', env: 'CLAUDE_CODE_SUBAGENT_MODEL', active: true });
      }

    if (!opts.resumeSessionId) this.resumeBaselineConsumed = true;
    if (opts.resumeSessionId) {
      this.sessionId = opts.resumeSessionId;
    } else if (opts.forkFromSessionId) {
      this.sessionId = ''; // 分叉新 id 由首个 result 回填
    } else {
      this.sessionId = randomUUID();
      this.ownSessionId = true;
    }
    // 版本门：/goal 斜杠命令（含 Stop hook 续跑语义）仅 2.1.0+ 版本支持。
    // 旧版本将实例方法置 undefined 遮蔽原型实现；能力快照（!!adapter.setGoal）自动 false，
    // UI 走「不支持」提示路径，不误报能力。探测失败默认放行（不剥夺能力）。
    if (!claudeSupportsGoalCommand(opts.cliEntry)) {
      this.setGoal = undefined as unknown as ClaudeAdapter['setGoal'];
      this.controlGoal = undefined as unknown as ClaudeAdapter['controlGoal'];
    }
  }

  // ------------------------------------------------------------ lifecycle

  async start(): Promise<{ engineSessionId: string }> {
    this.emit({ type: 'session.status', status: 'starting' });
    this.spawnProcess();
    // 常驻进程 spawn 后立即 idle；session_id 由首个 init 事件回填。
    // 静态下发模型/权限模式列表（Claude 无独立的运行时枚举事件）。
    this.announceMeta();
    // goal 内存态无回放面：重建/续接时主动冲残留 GoalBar（防旧快照悬空）。
    this.emit({ type: 'goal.update', goal: null });
    this.emit({ type: 'session.status', status: 'idle' });
    this.started = true;
    return { engineSessionId: this.sessionId };
  }

  private announceMeta(): void {
    if (this.announcedMeta) return;
    this.announcedMeta = true;
    this.emit({ type: 'models.update', current: this.modelId, available: readClaudeModelSlugs() });
    this.emit({ type: 'modes.update', current: this.mode, available: ['default', 'auto', 'yolo'], planMode: this.plan });
  }


  /** 进程退出处理（原为 spawn 内联闭包；抽出以便单测覆盖「resume 目标缺失」分支）。
   *  调用方已做 disposed / child 代次守卫。 */
  private handleProcessExit(code: number | null, signal: string | null): void {
      if (this.disposed) return;
      // 进程代际终结（用户停止 / 看门狗强杀 / 意外退出 / resume 降级重开）：提问卡
      // 已不可能再作答 —— 先按答案回带逐张收卡，再整代作废（换代不串、不留 pending）。
      this.abandonOpenQuestions('cancel');
      // 进程退出 = 其后台子代理全部陪葬（claude 侧 registerCleanup 会 kill 掉
      // 异步 agent）—— 开着的子代理卡永远等不到终态事件，统一标 canceled。
      this.cancelOpenSubagentCards();
      // 进程退出同样终结在途 workflow（看门狗/意外退出/resume 降级共用此路径）：
      // 卡收 canceled + 账本归零广播。finishTurn('interrupted') 的归零因 hasBackgroundPending()
      // 已假不会二次广播；dispose 路径已有自身收敛（cancelOpenWorkflowCards），无需改。
      this.cancelOpenWorkflowCards();
      this.resetBackgroundLedger('spawn');
      // 用户停止强杀的预期退出（挂起态 interrupt 无响应 → cancel() 宽限杀树）：
      // 按 interrupted 静默收尾 —— 不弹「意外退出」错误；后台任务已随进程陪葬，
      // finishTurn 的 interrupted 分支负责把挂起账本归零并广播。
      // 必须先于 watchdogKilling 判定：两者可能交叠（停止宽限与看门狗火灾抢跑），
      // 用户停止语义优先，且交叠时把 watchdogKilling 一并消费 —— 否则它会残留
      // 到下一代，让后续真实意外退出被静默改判成看门狗强杀。
      if (this.stopKilling) {
        this.stopKilling = false;
        this.watchdogKilling = false;
        this.child = undefined;
        log.warn('engine.claude', 'engine killed to honor user stop', { code, signal: signal ?? 'none' });
        this.finishTurn('interrupted');
        return;
      }
      // 看门狗强杀的预期退出：火灾时已向用户报错，这里静默收尾回合；
      // child 置空，下次 prompt() 按 --resume 自动重开（上下文不丢）。
      if (this.watchdogKilling) {
        this.watchdogKilling = false;
        this.child = undefined;
        log.warn('engine.claude', 'engine killed by turn watchdog', { code, signal: signal ?? 'none' });
        this.finishTurn('error');
        return;
      }
      // resume 目标在引擎侧不存在：CLI 报 `No conversation found with session ID: <id>`
      // 后 1.2-1.5s 退出。**这与「进程意外退出」是两类事**：
      //  · 根因是 id 从未落盘（claude 的 sessionId 由我方预生成，CLI 只有处理过消息才写
      //    transcript）—— 重试同一个 id 必然再死，故绝不能落进下面的通用重试链；
      //  · 换新 id 重开是**唯一正确出路**，且引擎侧此刻是白纸 → 主进程必须补种历史
      //    （由 resumeDowngraded 旗标触发，见 SessionManager 的同名处理）。
      // 此处**不设 quietResumeFallback 门槛**：那个门槛是「零消息会话才静默」的旧口径，
      // 而真机事故里恰恰是「降级自己产生的失败回合消息」把门槛永久关掉 → 死循环 20 分钟
      //（2026-09-26）。有无本地历史只决定**要不要补种**，不决定该不该降级。
      if (
        this.opts.resumeSessionId &&
        !this.promptActive &&
        code !== 0 &&
        this.stderrTail.some((l) => l.includes('No conversation found'))
      ) {
        const quiet = this.opts.quietResumeFallback === true; // 零消息会话：静默无感
        log.warn('engine.claude', 'resume target missing, falling back to a fresh session', {
          staleSessionId: this.sessionId,
          code,
          signal: signal ?? 'none',
          quiet,
        });
        this.sessionId = randomUUID();
        this.ownSessionId = true;
        this.stderrTail.length = 0;
        this.child = undefined;
        this.spawnProcess();
        // 新 engineSessionId 回填 meta 并落盘 —— 否则下次唤醒仍 resume 失效旧 id。
        // resumeDowngraded 是**瞬态旗标**（不进 SessionMeta 持久化）：主进程据此知道
        // 「这次降级丢了引擎侧上下文，本地有历史就要补种」，无历史的空会话不置位。
        this.emit({
          type: 'session.meta',
          patch: { engineSessionId: this.sessionId, ...(quiet ? {} : { resumeDowngraded: true }) },
        });
        if (!quiet) {
          this.emit({
            type: 'error',
            source: 'engine',
            // transient:false 是最强保险（分类第一优先级、语言无关）；code 再兜一层
            // （命中 NEVER_RETRY_RE 的 not found）。两条一起，确保不排必死重试链。
            transient: false,
            code: 'conversation not found',
            message: L(
              `引擎端找不到本会话的记录（可能从未落盘或已被清理），已按新会话继续，历史将从本地重播。`,
              `The engine has no record of this session (never persisted or since removed). Continuing in a fresh session; history will be replayed from local storage.`,
            ),
          });
        }
        return;
      }
      log.warn('engine.claude', 'engine exited unexpectedly', {
        code,
        signal: signal ?? 'none',
        pid: this.child?.pid,
        promptActive: this.promptActive,
        stderrTail: this.stderrTail.slice(-8).join(' | '),
      });
      // 进程意外退出：结束进行中的回合（含注入回合），避免 UI 永久转圈。
      if (this.promptActive || this.injectedTurnActive) {
        const tail = this.stderrTail.slice(-8).join('\n');
        this.emit({
          type: 'error',
          source: classifyExit(tail),
          // 语言无关的分类输入（同 codex 的进程退出分支）。
          code: 'process exited unexpectedly',
          message: `${L('claude 进程意外退出', 'claude process exited unexpectedly')} (code=${code} signal=${signal ?? 'none'})\n${tail}`.trim(),
        });
        this.finishTurn('error');
      } else {
        // 首个 prompt 前退出：start() 是乐观返回，promptActive=false 不会进上面的
        // 分支；若 stderr 明确是 ~/.claude.json 损坏，必须补一张标准错误卡，
        // 否则用户只看到 session.status=error、没有任何原因。
        const fullTail = this.stderrTail.join('\n');
        const config = parseClaudeConfigCorruption(fullTail);
        if (config) {
          const raw = normalizeErrorRaw(fullTail);
          this.emit({
            type: 'error',
            source: 'engine',
            code: 'claude.config.corrupt',
            message: L(
              `Claude Code 读取配置失败：${config.path} JSON 解析错误`,
              `Claude Code failed to read config: ${config.path} JSON parse error`,
            ),
            detail: {
              source: 'engine',
              cause: 'engine-config',
              impact: 'blocking',
              phase: 'config',
              configStage: 'parse',
              evidence: { sourceId: 'claude.state', locator: 'file', displayPath: config.path },
              code: 'claude.config.corrupt',
              ...(raw ? { raw } : {}),
            },
          });
        }
      }
    this.emit({ type: 'session.status', status: 'error', detail: 'engine-exited' });
    this.child = undefined;
  }

  private spawnProcess(): void {
    const args = this.buildSpawnArgs();
    const spec = resolveClaudeCli(args, this.opts.cliEntry);
    // 内置代理开关最后合入（见 claudeSpawnEnvWithBuiltinSwitches）：只覆盖台账登记的
    // 受控变量（用户自己配的同名变量在 settings.json 里仍由 CLI 后读、优先级更高）。
    const spawnEnv = claudeSpawnEnvWithBuiltinSwitches(spec, this.builtinSwitches, this.skillProposals);
    // 构造期进程接缝：注入方拿到的启动面与真实 spawn 完全同源（同一 spec/env），
    // 仍由本适配器按原顺序驱动 init/control_request 握手；缺省 = 真实 spawn。
    const child = this.opts.createProcess
      ? this.opts.createProcess({
          command: spec.command,
          args: spec.args,
          cwd: this.opts.cwd,
          env: spawnEnv,
          shell: spec.shell ?? false,
        })
      : (spawn(spec.command, spec.args, {
          cwd: this.opts.cwd,
          shell: spec.shell ?? false,
          env: spawnEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true, // 防止 Windows 下闪出 cmd 控制台窗口
        }) as ChildProcessWithoutNullStreams);
    this.child = child;
    // spawn 旗标已携带 --effort（buildSpawnArgs，this.effort 非空时）：新进程的
    // 生效档 = 旗标钳位后的档（xhigh→high），记账同步 —— 防（重）spawn 后记账滞留旧值，导致
    // prompt() 漏发（respawn 丢运行时 /effort）或多发（setModel 重置后旗标已应用）。
    this.appliedEffort = claudeSpawnEffortLevel(this.effort);
    // 新进程**不清差分基线**：CLI 在 `--resume` 下会把 `result.modelUsage`
    // 按会话历史播种（实测 2.1.296 + 本机 relay），保留上一代快照才能正确差分；
    // 若真是从零起跑的新进程，`diffCumulative` 的「input+output 同时回退」
    // 重置判据会整份计入本代。首帧历史累计的兜底见 `handleResult`。
    // （重）spawn = 新事件代际：旧进程的后台任务全部陪葬（exit 时已收卡），
    // 账本归零并广播 reset 自愈渲染层（对齐 kimi 两通道的启动归零语义）。
    this.resetBackgroundLedger();
    // （重）spawn = 新事件代际：上一代的排队命令全部随进程消失，待确认 steer
    // 永不兑现（新代的 command_lifecycle 不会带旧 uuid）—— 清账，防 uuid 台账
    // 跨代堆积；`SessionManager` 的 60s 兜底负责如实回显 + 记 steer-unconfirmed。
    // 在途撤回请求同代际作废（旧进程不会再有 control_response），先以 'unknown'
    // 兑现等待器再清台账，避免 UI 的撤回按钮永远转圈。
    this.clearPendingSteerCancels();
    this.pendingSteerUuids.clear();
    // interrupt 回执台账同代际作废（旧进程不会再有回执；有界但没必要跨代保留）。
    this.pendingInterruptIds.clear();
    // Monitor 的 task_id 映射同代际作废（旧进程的 task 不会再有通知）。
    this.monitorTaskIdToToolUse.clear();
    // 能力位同代际作废：新进程的 init 会重新自报（旧代的值不可外推到新 CLI）。
    this.engineCapabilities.clear();
    // 内部命令挂账同代际作废：旧进程的迟到回执随进程消失，挂账留着只会吞掉
    // 新代第一条合法的零用量终态帧（跨代不认账）。
    this.staleInternalResults.length = 0;
    // 工具进度/摘要台账同代际作废：旧进程的 tool_use_id 不会出现在新代线网上，
    // 留着只会让迟到摘要命中一个已不存在的卡 id。
    this.emittedToolIds.clear();
    this.subagentToolUseIds.clear();
    this.toolProgressSeen.clear();
    this.toolSummarySeen.clear();
    this.retryToolUses.clear();
    // 新进程代际的 tool_use_id 空间与旧代无关：工具卡状态机随代作废。
    this.toolCards.clear();
    // goal 权威面按进程代际重新学习：新 CLI 可能升/降级（旧版不推 active_goal），
    // 不能把上一代的能力结论外推。
    this.goalAuthority = false;
    // 清除意图不跨进程代际：新进程可能根本不知道旧 goal（resume 失败/已清），
    // 留着会永久压制同文本目标。
    this.clearedGoalObjective = undefined;
    // 同理复位「用户停止杀树」标记：上一代 exit 已消费（或 dispose 竞态被守卫
    // 吞掉）—— 绝不带进新进程的退出判定，防真实意外退出被静默改判。
    this.stopKilling = false;
    this.watchdogKilling = false;
    log.info('engine.claude', 'engine spawned', {
      command: spec.command,
      args: spec.args.join(' '),
      cwd: this.opts.cwd,
      pid: child.pid,
      resumed: !!this.opts.resumeSessionId && !this.ownSessionId,
      // 合并物化配置（--mcp-config）的 server 名走结构化短字段；透传用户配置时缺省省略。
      mcpServers: this.opts.mcpServerNames,
    });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => this.onStdout(d));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d: string) => {
      for (const line of d.split(/\r?\n/)) {
        if (!line.trim()) continue;
        this.stderrTail.push(line);
        if (this.stderrTail.length > 60) this.stderrTail.shift();
      }
    });
    child.on('error', (err) => {
      if (this.disposed || this.child !== child) return;
      log.error('engine.claude', 'engine spawn failed', { command: spec.command }, err);
      this.emit({ type: 'error', source: 'client', message: `${L('无法启动 claude CLI', 'Failed to launch the claude CLI')}: ${err.message}` });
      this.emit({ type: 'session.status', status: 'error', detail: 'spawn-failed' });
    });
    child.on('exit', (code, signal) => {
      if (this.disposed || this.child !== child) return;
      this.handleProcessExit(code, signal);
    });
      // 每次（重）spawn 后立刻下发 agents initialize：start()/quiet-fallback/
      // prompt 边界重启三条路径统一在此覆盖，不能只挂在 prompt() 的 spawn 分支。
      this.syncAgentsInit();
      // resume 路径（含看门狗杀树后的 --resume 重开、fork）补拉一次真实上下文用量，
      // 让 ContextRing 不等首个回合结束即有读数；全新会话不拉（见方法注释）。
      this.pullContextUsageOnResume();
    }

  private buildSpawnArgs(): string[] {
    const args = [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--include-partial-messages',
      '--verbose',
      '--permission-prompt-tool', 'stdio',
      // 子代理（Task）的文本/思考/工具以带 parent_tool_use_id 的消息转发，
      // 使子代理执行过程实时可见。2.1.197 实测无此 flag（unknown option），
      // 旧版本剥掉后仍可正常对话，仅过程流退化为 tool_result/终态。
    ];
      if (claudeSupportsForwardSubagentText(this.opts.cliEntry)) args.push('--forward-subagent-text');
    const model = this.resolveModelId();
    if (model) args.push('--model', model);
    args.push('--permission-mode', effectiveClaudeMode(this.mode, this.plan));
    // 免审模式的**运行时可达性**：--permission-mode 只定初始档，而运行期
    // set_permission_mode(bypassPermissions) 要求会话启动时 bypass 可用
    // （claude-code src/utils/permissions/permissionSetup.ts：
    //  permissionMode==='bypassPermissions' || allowDangerouslySkipPermissions）。
    // 不带此旗标时「先 default 跑、再热切 yolo」会被引擎拒绝（print.ts
    //  handleSetPermissionMode：session was not launched with
    //  --dangerously-skip-permissions）。该旗标只授予"可切换"，初始档仍由
    // --permission-mode 决定，不改变默认安全姿态。
    args.push('--allow-dangerously-skip-permissions');
    const spawnEffort = claudeSpawnEffortLevel(this.effort);
    if (spawnEffort) args.push('--effort', spawnEffort);
    // 额外 MCP 服务器（claude 自身的 ~/.claude MCP 无论如何都自动加载）。
    if (this.opts.mcpConfigPath) args.push('--mcp-config', this.opts.mcpConfigPath);
    // 工具使用提示追加进 system prompt（追加语义，不覆盖 claude 默认 system）。
    if (this.opts.systemPrompt) args.push('--append-system-prompt', this.opts.systemPrompt);
    // 会话接续三选一：
    //  分叉：--resume <父> --fork-session（首个 result 回填新 id）；
    //  新建：--session-id <我方 UUID>（确定性会话号）；
    //  续接：--resume <已有 id>。
    if (this.opts.forkFromSessionId) {
      args.push('--resume', this.opts.forkFromSessionId, '--fork-session');
    } else if (this.ownSessionId && this.sessionId) {
      args.push('--session-id', this.sessionId);
    } else if (this.sessionId) {
      args.push('--resume', this.sessionId);
    }
    // 多根工作区：其余根目录并入允许访问范围（首个根是进程 cwd）。
    for (const dir of this.opts.extraDirs ?? []) args.push('--add-dir', dir);
    return args;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.turnWatchdog) clearTimeout(this.turnWatchdog);
    if (this.watchdogKillTimer) clearTimeout(this.watchdogKillTimer);
      // 携带池残留审计：workflow 成员调用数估算是 calls-only（零 token、有 apiCalls），
      // isEmpty() 含 calls 判定故可直用 —— 残留意味着终态后未被 SessionManager 取走。
      if (!this.backgroundUsage.isEmpty()) {
        const leftover = this.backgroundUsage.finish();
        this.backgroundUsage.reset();
        this.backgroundDurationMs = 0;
        const calls = leftover?.apiCalls ?? 0;
        const tokens = leftover?.totalTokens ?? 0;
        compatAudit.record('claude', 'usage-dropped', `background usage dropped at dispose: apiCalls=${calls} tokens=${tokens}`);
        log.warn('claude', 'background usage dropped at dispose (not flushed to ledger)', { apiCalls: calls, tokens });
      }
      if (this.agentInitAckTimer) clearTimeout(this.agentInitAckTimer);
      this.agentInitAckTimer = undefined;
      this.agentInitRequests.clear();
      this.clearResumeUsageRequest();
      this.stopAllOutputPollers();

    // 清空待应答权限（拒绝，避免引擎侧永久挂起）。
    for (const [id, pending] of this.pendingPermissions) {
      pending.resolve({ behavior: 'deny', message: 'session disposed' });
      this.pendingPermissions.delete(id);
    }
    // 提问流同样清账（未收齐的 AskUserQuestion 一律拒绝放行）。
    for (const [, flow] of this.questionFlows) {
      this.respondPermission(flow.cliRequestId, { behavior: 'deny', message: 'session disposed' });
    }
    // dispose 出口：未答问题显式结清（cancelled），不留 pending；随后整代作废。
    this.questions.settleOpen('dispose');
    this.questionFlows.deleteAll();
    this.questionSteps.reset();
    // 待确认 steer 清账（会话销毁）：不发确认 —— 引擎已随会话消失，那条 steer
    // 永远不会被消费。`SessionManager` 的 60s 兜底会照常回显并记 steer-unconfirmed。
    // 在途撤回请求同样作废（等待器以 'unknown' 收口）。
    this.clearPendingSteerCancels();
    this.pendingSteerUuids.clear();
    if (this.turnDone) {
      this.turnDone();
      this.turnDone = undefined;
    }
    // 兼现挂起的内部命令等待（如 /effort 未回 result 就 dispose）。
    if (this.internalCommandDone) {
      this.internalCommandDone();
      this.internalCommandDone = undefined;
    }
    this.settleGoalCommand(false);
    for (const card of this.subagentCards.values()) {
      // 会话销毁路径不 emit（对齐「不广播」口径），只停掉转录尾沿与进度行定时器
      // （`cancel` 而非 `close`：不补发尾条）。
      card.stream.cancel();
    }
    this.subagentCards.clear();
    // Monitor 卡同组清（dispose 不广播；账本随后 quietReset）。
    this.monitorCards.clear();
    this.monitorTaskIdToToolUse.clear();
    this.asyncTaskIds.clear();
    this.taskIdToToolUse.clear();
    this.closedSubagentToolUses.clear();
    // 回合活性账同组清（卫生闭环）：dispose 后新回合由 prompt() 起点重清，
    // 但残留会让「本进程代级已死」的旧账被下一代的兜底守卫读到。
    this.toolCallSeen.clear();
    this.emittedToolIds.clear();
    this.subagentToolUseIds.clear();
    this.toolProgressSeen.clear();
    this.toolSummarySeen.clear();
    this.retryToolUses.clear();
    // 会话销毁：工具卡状态机同组作废（dispose 不广播收卡，与 subagent/monitor 同口径）。
    this.toolCards.clear();
    this.requestInFlight = false;
    // 内部命令挂账同组清（会话销毁后不存在「迟到回执」这回事）。
    this.staleInternalResults.length = 0;
    this.cancelOpenWorkflowCards();
    for (const pc of this.pendingClose.values()) clearTimeout(pc.timer);
    this.pendingClose.clear();
    if (this.agentSettleTimer) clearTimeout(this.agentSettleTimer);
    this.agentSettleTimer = undefined;
    if (this.stopKillTimer) clearTimeout(this.stopKillTimer);
    this.stopKillTimer = undefined;
    this.stopKilling = false;
    clearTimeout(this.goalCompletionTimer);
    this.goalCompletionTimer = undefined;
    // goal 内存态清零（dispose = 会话销毁，不 emit null —— 会话已消失，渲染层不关心）。
    this.goal = null;
    this.goalAccumMs = 0;
    this.goalResumedAt = 0;
    this.goalTokensAccum = 0;
    this.goalPauseRequested = false;
    this.goalInterruptCount = 0;
    this.goalHookWarned = false;
    this.goalHookBroken = false;
    // 后台挂起账本清账（不广播 —— 会话已销毁，无需自愈渲染层）。
    this.bg.quietReset();
    this.bgSniffedToolUses.clear();
    this.bgTaskTitles.clear();
    this.bgTaskToolUses.clear();
    this.turnUsage.reset();
    this.apiCallIdsByModel.clear();
    this.apiCallsReportedByModel.clear();
    this.inFlightFrameIds.clear();
    this.heldDurationMs = 0;
    this.turnHeld = false;
    this.injectedTurnActive = false;
    this.goalEscalationClear = false;
    this.goalEscalationObjective = undefined;
    this.clearedGoalObjective = undefined;
    this.engineStdinBusy = false;
    // 兑现互斥等待链（等待方复查 disposed 自行抛出，不再滞留）。
    this.settleEngineIdleWaiters();
    if (this.child) killEngineTree(this.child);
    this.child = undefined;
  }

  // ------------------------------------------------------------- actions

  async prompt(text: string, attachments?: string[], effort?: string): Promise<void> {
    if (this.disposed) throw new Error('claude session disposed');
    // 并发防护：stream-json stdin 交错两条 user 消息会污染进行中的回合。
    // promptActive 直接拒绝（自动化安全门已有同语义）；注入回合 / goal 首回合 /
    // 内部斜杠命令则串行等待。waitEngineQuiesce(true) 每次醒来都会重查
    // promptActive —— 等待期间若已有别的 prompt 开跑，仍按在途回合拒绝。
    if (this.promptActive) throw new Error(L('回合进行中，无法发送', 'Turn in flight — cannot send'));
    await this.waitEngineQuiesce(true);
      // 回合边界重启：子代理角色配置变更必须换进程（协议无 set_agents）。
      // 先摘引用再杀旧进程，旧 exit 凭 this.child !== child 守卫静默忽略。
      this.restartForPendingAgents();

    try {
      if (!this.child) this.spawnProcess();
      // effort 热切：Claude 的思考档是运行时斜杠命令 `/effort <level>`
      // （非 control 协议，非 spawn 旗标 —— scripts/probe-claude-effort.mjs 实测）。
      // 仅在与已生效档不同时，先发一条内部静默 /effort 回合再跑正文。
      if (effort && CLAUDE_EFFORTS.includes(effort) && effort !== this.appliedEffort) {
        await this.applyEffort(effort);
      }

      // /compact 命令回合（compact() 触发或用户手输）：标 background 收尾，
      // 不按普通回合语义处理；引擎 auto-compact 在普通回合内部发生，不走这里。
      this.compactPromptActive = this.compactTurnActive || /^\/compact(?:\s|$)/.test(text.trim());
      this.compactStatusSeen = false;
      // 压缩卡 id 按回合键控惰性取号（见 compactCardIdFor）—— 此处不预取，
      // 避免与 ++turnId 的先后顺序耦合。
      const turnId = ++this.turnId;
      this.promptActive = true;
      // 每回合重置本回合级状态：重试公告、连续失败计数、抢占标记都只属于当前回合；
      // 自动压缩失败卡按 turnId 键控（turnId 已递增，无需手动清）。
      this.apiRetryNoticeSent = false;
      this.consecutiveApiErrors = 0;
      this.preemptedTurn = false;
      // 新回合开跑：goal 完成推断窗口作废（引擎在活动，不是静默完成）。
      clearTimeout(this.goalCompletionTimer);
      this.goalCompletionTimer = undefined;
      this.turnOutputChars = 0;
      this.toolCallSeen.clear();
      // 新回合开跑：工具卡状态机只服务**本回合主线程**的 tool_use/tool_result 配对；
      // 上一回合的后台卡若在后续回合迟到收尾，`settleToolCard` 走 openAndSettle 单帧
      // 兜底（不丢卡），这里清空只防跨回合 id 空间与台账无界增长。
      this.toolCards.clear();
      this.retryToolUses.clear();
      // 与 dispose 的卫生口径对齐（实际不可达：挂起态起点前必经 result 帧，
      // 而 result 在 handleLine 已清零；此处只是不留跨回合残值）。
      this.requestInFlight = false;
      this.emit({ type: 'turn.started', turnId });
      this.emit({ type: 'session.status', status: 'running' });

      // 组装 user 消息内容块：文本 + 附件（图片走 image 块，其余走文本引用）。
      const content = this.buildUserContent(text, attachments);
      this.send({ type: 'user', message: { role: 'user', content } });

      // 若在 turn 开跑前用户已点停止，立刻补发 interrupt。
      if (this.cancelRequested) {
        this.cancelRequested = false;
        this.sendInterrupt();
      }
    } finally {
      // 释放 stdin 写互斥：此后 promptActive=true 会继续挡住其他 writer。
      this.releaseEngineStdin();
    }

    await new Promise<void>((resolve) => {
      this.turnDone = () => {
        this.turnDone = undefined;
        this.promptActive = false;
        if (!this.disposed) this.emit({ type: 'session.status', status: 'idle' });
        resolve();
      };
      // 活性看门狗：非固定 deadline——任何协议事件都在 handleLine 重排计时，
      // 连续 N 分钟（settings.engineTurnTimeoutMin，0 = 关）零事件才火灾。活跃长回合不触发。
      this.watchdogPaused = false; // 新回合解除上一回合可能残留的等待挂起
      this.armTurnWatchdog();
    });
  }

  /** 组装 Anthropic content blocks：文本 + 原生 image 块（base64）。
   *  协议事实（探针实测 CLI 2.1.220）：stream-json 输入接受
   *  {type:image, source:{type:base64, media_type, data}}，图片直接进模型
   *  上下文 —— 零工具往返、任何权限模式可用（工作区外的粘贴临时文件不再
   *  触发 Read 审批）；空 text 块 + 图片块亦被正常接受。
   *  非图片附件保持路径引用（引擎 Read 工具按需读取）；白名单外格式
   * （bmp 等）与读取失败的图片同样退化为路径引用，不污染会话历史。 */
  private buildUserContent(text: string, attachments?: string[]): Array<Record<string, unknown>> {
    const blocks: Array<Record<string, unknown>> = [];
    const pathRefs: string[] = [];
    const images: Array<Record<string, unknown>> = [];
    for (const path of attachments ?? []) {
      const img = readInlineImage(path);
      if (img) {
        images.push({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } });
      } else {
        pathRefs.push(path);
      }
    }
    let body = text;
    if (pathRefs.length) {
      // 契约 465：非图片/读不出的附件统一用 `[附件] <path>` 逐行注记，与 codex /
      // opencode / SessionManager goal 通道同格式（不再自造「附件路径：」标题，
      // 双端折叠与迁移脚本只认这一种注记）。
      const notes = pathRefs.map((path) => `[附件] ${path}`).join('\n');
      body = body.trim() ? `${body}\n${notes}` : notes;
    }
    // 空 text 块有毒（kimi ACP 实测 Internal error、codex 上游 400）：正文为空白
    // 且无图片可发时才补一个文本块，保证 content 非空。
    if (body.trim() || images.length === 0) blocks.push({ type: 'text', text: body });
    blocks.push(...images);
    return blocks;
  }

  async cancel(): Promise<void> {
    // 取消出口：先把挂起的提问卡显式结清（未答 cancelled、已答按答案回带）并给引擎
    // 回 deny，再 abort —— AskUserQuestion 等不到 control_response 会把回合拖住。
    this.cancelOpenQuestions();
    if (!this.promptActive) {
      // 注入回合进行中：直接发 interrupt 打断（不留账到下个回合）。
      if (this.injectedTurnActive) {
        this.sendInterrupt();
        return;
      }
      // 空窗期点停止：记账，下个回合一开跑立即补发 interrupt。
      this.cancelRequested = true;
      return;
    }
    this.sendInterrupt();
    // 挂起态（主 result 已到、后台任务未消停）实测停止后适配器观察到零协议帧、
    // 零回合收尾（2.1.274 真机）；现有证据不能区分 interrupt 未被 CLI 消费，还是
    // CLI 无法用它中止已完成主回合后继续运行的后台任务。用户停止语义优先：
    // 短宽限内没有收尾就杀进程树。
    // 证据边界：本次真机只覆盖 held 态（主 result 已到）；主 result 未到但
    // asyncTaskIds 非空等形态不在本升级通道内（interrupt 对活跃回合本就有效）。
    if (this.turnHeld) this.armStopKillFallback();
  }

  /** 发一条内部静默 `/effort <level>` 回合热切思考档：
   *  不发 turn.started/turn.ended，不泄露其 text/thinking（internalCommandDone
   *  置位期间流事件均被 handleStreamEvent/handleMessage 抑制），
   *  等到其 result 到达即兼现。失败（超时/进程死）不阻断正文，
   *  只是档位未切换。
   *
   *  **超时放行 ≠ 回执作废**：CLI 忙（大 fork 交接/首帧慢）时 `/effort` 的 result
   *  会晚于兜底超时到达，此时单槽已被清空，那条 result 会落进 `handleResult` 的
   *  正常收尾路径 —— 产出一条无 usage 的幽灵 turn_end（实测 120ms 假统计行，
   *  紧接真回合继续跑，用户看到「刚提问就冒出复制按钮+时长」）。故超时改走
   *  `expireInternalCommand`：登记一条**带失效时刻的挂账**，由 `handleResult`
   *  按帧签名吞掉那条迟到回执。 */
  private async applyEffort(effort: string): Promise<void> {
    if (!this.child || this.disposed) return;
    this.appliedEffort = effort;
    this.effort = effort;
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = (resultText?: string): void => {
        if (settled) return;
        settled = true;
        this.internalCommandDone = undefined;
        resolve();
        // /effort 也是斜杠 user 消息：完成时唤醒 stdin 互斥等待者（与
        // sendInternalCommand 对齐；否则等 /effort 的人要拖到整个回合结束）。
        this.settleEngineIdleWaiters();
        if (resultText) this.reconcileEffort(effort, resultText);
      };
      this.internalCommandDone = done;
      this.send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: `/effort ${effort}` }] } });
      // 斜杠命令很快回 result，兜底防旧版无此命令时永远挂起。
      const timer = setTimeout(() => {
        this.expireInternalCommand();
        done();
      }, INTERNAL_COMMAND_TIMEOUT_MS);
      timer.unref?.();
    });
  }

  /** 内部命令兜底超时：放行正文回合的同时，为**可能迟到的回执**登记挂账
   *  （见 `staleInternalResults`）。只增不减地记时刻，由 `consumeStaleInternalResult`
   *  按序消费、`pruneStaleInternalResults` 按窗口淘汰。 */
  private expireInternalCommand(): void {
    const now = Date.now();
    this.pruneStaleInternalResults(now);
    this.staleInternalResults.push(now);
    // 上界保护：引擎既不回执也不结束时的无界增长闸（丢最旧 —— 最旧的早已超窗）。
    while (this.staleInternalResults.length > MAX_STALE_INTERNAL_RESULTS) this.staleInternalResults.shift();
    log.debug('engine.claude', 'internal command ack timed out; late result will be swallowed', {
      pending: this.staleInternalResults.length,
    });
  }

  /** 淘汰超出吞帧宽限的挂账（到点即作废，绝不无限期吞帧）。 */
  private pruneStaleInternalResults(now: number): void {
    if (this.staleInternalResults.length === 0) return;
    this.staleInternalResults = this.staleInternalResults.filter(
      (at) => now - at <= INTERNAL_COMMAND_STALE_GRACE_MS,
    );
  }

  /** 该 result 是否为**本地命令回执**（`/effort`、`/goal clear` 等斜杠命令在 CLI
   *  侧就地执行，不产生模型调用）。签名（全部成立才算）：
   *    · 未报错；· `num_turns` 为 0 或缺席；· usage 四桶全零；
   *    · **本回合零活动**（无工具调用、无逐调用帧、无输出字符、无在途请求）。
   *
   *  为什么必须要求「零 token 零轮次」：真回合**必然**至少一次模型调用，哪怕
   *  上游只回空正文，`result.usage` 也会带 token、`num_turns` 也 ≥1。反过来说，
   *  零轮次零 token 的 result 结构上不可能是真回合收尾 —— 吞掉它只会让一个
   *  「什么都没干」的回合不产出统计行，**只向「少计」方向容错**。
   *
   *  签名**不看 `modelUsage`**：它是**会话历史累计**口径（resume 代际从磁盘历史
   *  播种，2.1.296 探针实测 `/effort` 回执必带非空全量），与「本次执行有没有调
   *  模型」无关 —— 拿它当真回合证据会让 resume 代际的迟到回执 100% 漏吞，产出
   *  复制上一轮用量的幽灵统计行（2026-10-11 会话 4b65b7f5，51ms / ↑7.65M 假行）。
   *  本次执行无模型调用的证据只看逐次口径：`num_turns` + `usage` 四桶。
   *
   *  为什么还要「本回合零活动」这道保险：吞掉**真**回合的 result 会让 `turnDone`
   *  永不兑现，回合一直挂到看门狗（默认 30 分钟）—— 那比多一条假统计行严重得多。
   *  本地斜杠命令不产生任何模型活动，而真回合只要跑起来就必然留下痕迹（工具调用 /
   *  逐调用帧 / 输出字符 / requesting）。CLI 按 FIFO 消费队列，迟到回执必然先于
   *  真回合的模型产出到达，故这道保险不会挡住本修复要吞的那一帧。
   *  宁可漏吞（退回多一条假统计行的旧观感），绝不误吞（挂死回合）。
   *
   *  另要求**确有挂账**（刚发生过内部命令超时），避免误吞引擎将来可能出现的
   *  其它零用量终态帧。 */
  private isStaleInternalCommandResult(ev: Record<string, unknown>): boolean {
    // 先按宽限窗口淘汰：超窗的挂账**即刻作废**，绝不无限期吞帧。
    this.pruneStaleInternalResults(Date.now());
    if (this.staleInternalResults.length === 0) return false;
    if (ev.is_error === true) return false;
    // 本回合已有真实活动 ⇒ 这是真回合的收尾帧，绝不吞（吞了回合挂死）。
    if (this.turnOutputChars > 0 || this.toolCallSeen.size > 0 || this.apiCallIdsByModel.size > 0) return false;
    if (this.requestInFlight) return false;
    const u = (ev.usage ?? {}) as Record<string, unknown>;
    const tokens =
      (num(u.input_tokens) ?? 0) + (num(u.cache_read_input_tokens) ?? 0)
      + (num(u.cache_creation_input_tokens) ?? 0) + (num(u.output_tokens) ?? 0);
    if (tokens > 0) return false;
    return (num(ev.num_turns) ?? 0) === 0;
  }

  /** 内部命令回执（`/effort` 等）的 `modelUsage` 只种**差分基线**、不产生任何
   *  回合账：它是会话历史累计口径（见 isStaleInternalCommandResult），不种会让
   *  resume 代际的首个真回合把整段历史差分成本回合（实测 e7194b17 tid=6 一记
   *  64.4M 上行 / 53 次调用）。迟到吞帧与准时兼现两条路径共用。 */
  private seedModelUsageBaseline(ev: Record<string, unknown>): void {
    const modelUsage = (ev.modelUsage ?? {}) as ModelUsageMap;
    let seeded = false;
    for (const [id, mu] of Object.entries(modelUsage)) {
      this.lastModelUsage.set(id, readModelBreakdown(mu));
      seeded = true;
    }
    // 累计快照已经是权威水位：后续 result 缺增量时按它差分是安全的，
    // 不再需要 resume 首帧的「零账 + 帧流」兜底。
    if (seeded) this.resumeBaselineConsumed = true;
  }



  /** 消费一条挂账（按序，FIFO —— 超时是按发生顺序登记的）。 */
  private consumeStaleInternalResult(now: number): void {
    this.pruneStaleInternalResults(now);
    this.staleInternalResults.shift();
  }

  /** `/effort <level>` 回执核对（杜绝"切了档其实没生效"的静默失败）：
   *  旧版 CLI 没有 xhigh 等新档时会把命令判为非法并回
   *  `Invalid argument: …. Valid options are: low|medium|high|max` —— 此时按引擎
   *  自报值域取「不高于请求档的最近档」回落一次并公告；回执无值域信号 = 视为
   *  已生效。回落档记入 effortFallbacks，防每回合重发必被拒的命令。 */
  private reconcileEffort(requested: string, resultText: string): void {
    if (this.effortFallbacks.has(requested)) return;
    const listed = parseEffortOptions(resultText);
    if (!listed.length || listed.includes(requested)) return;
    const fallback = clampEffortToListed(requested, listed);
    this.effortFallbacks.add(requested);
    compatAudit.record('claude', 'rejected-method', `effort:${requested}`, { requested, listed, fallback });
    log.warn('engine.claude', 'effort level rejected by engine, clamping', { requested, listed, fallback });
    this.emit({
      type: 'system.notice',
      turnId: -1,
      text: fallback
        ? L(
            `当前 Claude Code 版本/模型不接受思考档 ${requested}，已按 ${fallback} 运行`,
            `This Claude Code version/model does not accept effort "${requested}"; running at "${fallback}"`,
          )
        : L(
            `当前 Claude Code 版本不支持思考档 ${requested}，已按引擎默认档运行`,
            `This Claude Code version does not support effort "${requested}"; using the engine default`,
          ),
    });
    if (fallback && fallback !== requested && this.child && !this.disposed) void this.applyEffort(fallback);
  }

  /** 发 interrupt，并**连带撤销本端排队中的 steer**（对抗评审 D3）。
   *
   *  为什么必须带 `cancel_queued:true`：已写进 stdin 的 steer 会留在 CLI 的命令队列里，
   *  用户点停止后它仍会在下一个边界被消费 —— 纯文本回合形态下引擎会**自起一个新回合**
   *  去答它（探针实测帧序 `result → started → init`），用户看到的就是「点了停止它又跑起来
   *  了」。`userStopLatch` 只拦渲染层的队列派发，拦不住已注入引擎的这条。
   *
   *  回执形状已实测（scripts/probe-claude-steer.mjs Q4）：
   *  `{"subtype":"success","response":{"still_queued":[],"cancelled":["<uuid>"]}}`。
   *  被撤的命令会收到 `command_lifecycle{state:'cancelled'}`。
   *
   *  仅在**确有**排队 steer 时带该字段：无 steer 时保持裸 interrupt 的原语义
   *  （`cancel_queued` 会把队列里引擎自排的命令一并扫掉，不该在无必要时扩大影响面）。
   *
   *  ⚠ 这里**刻意不清台账**：引擎随后会为被扫掉的命令回 `command_lifecycle{cancelled}`，
   *  而 `handleCommandLifecycle` 正是靠台账里那条（`confirmed` 位）判断要不要发
   *  「先前已确认、现被撤销」的公告。先清台账会让撤销通知失去依据（用户明明被
   *  告知过「已送达」，停止后却查不到这条被撤回）。台账由终态帧 / dispose /
   *  换代 spawn / MAX_PENDING_STEER_UUIDS 上界四重收口，不会泄漏。 */
  private sendInterrupt(): void {
    const cancelQueued = this.pendingSteerUuids.size > 0;
    const requestId = `int-${randomUUID().slice(0, 8)}`;
    this.pendingInterruptIds.add(requestId);
    // 旧 CLI 不回 interrupt 回执；台账必须有界（停止是低频动作，8 条足够）。
    while (this.pendingInterruptIds.size > 8) {
      const oldest = this.pendingInterruptIds.values().next().value;
      if (oldest === undefined) break;
      this.pendingInterruptIds.delete(oldest);
    }
    this.send({
      type: 'control_request',
      request_id: requestId,
      request: cancelQueued ? { subtype: 'interrupt', cancel_queued: true } : { subtype: 'interrupt' },
    });
    if (cancelQueued) {
      log.info('engine.claude', 'interrupt cancels queued steers', { count: this.pendingSteerUuids.size });
    }
  }

  /** 挂起态用户停止的杀树宽限（见 cancel()）：宽限到点仍在挂起就杀进程树
   *  （后台任务随进程陪葬，下次发消息 --resume 自动恢复）；任何正常收尾都会
   *  在 finishTurn 撤掉本计时器，进程退出由 handleProcessExit 的 stopKilling
   *  分支按 interrupted 收尾。 */
  private armStopKillFallback(): void {
    if (this.stopKillTimer || this.stopKilling) return; // 幂等：未到点不重排；已杀过不再排
    this.stopKillTimer = setTimeout(() => {
      this.stopKillTimer = undefined;
      // 宽限内已收尾 / 已销毁 → 无事可做。
      if (this.disposed || !this.turnHeld || !this.promptActive || !this.child) return;
      // killEngineTree 是异步派单：在 exit 到达前，禁止后台 drain 兜底先收回合，
      // 否则用户可在旧 child 仍存在时起新 prompt，旧 child 的 exit 会误收新回合。
      if (this.agentSettleTimer) {
        clearTimeout(this.agentSettleTimer);
        this.agentSettleTimer = undefined;
      }
      log.warn('engine.claude', 'user stop unanswered on held turn — killing engine tree', {
        turnId: this.turnId,
        pid: this.child.pid,
      });
      this.stopKilling = true;
      killEngineTree(this.child);
    }, USER_STOP_KILL_GRACE_MS);
    this.stopKillTimer.unref?.();
  }

  async setModel(modelId: string): Promise<void> {
    this.modelId = modelId;
    // 2.1.251 起 /effort 按模型持久化、切模型时 CLI 恢复该模型已存档位（changelog
    // 实锤）—— appliedEffort 记账随之失真。会话配过 effort 时使记账失效，下个
    // 回合边界经 prompt() 重发 /effort 对齐用户所选（stream-json 无 effort 观测
    // 面，属防御性重发；旧版无持久化语义，重发幂等无害）。
    if (this.effort) this.appliedEffort = undefined;
    this.emit({ type: 'models.update', current: modelId, available: readClaudeModelSlugs() });
    // 运行中热切：发 control_request(set_model)；未起进程则下次 spawn 生效。
    if (this.child) {
      this.send({
        type: 'control_request',
        request_id: `model-${randomUUID().slice(0, 8)}`,
        request: { subtype: 'set_model', model: this.resolveModelId() },
      });
    }
  }

  /** 实际下发给 CLI 的模型值：custom 槽位解析为 ANTHROPIC_CUSTOM_MODEL_OPTION。 */
  private resolveModelId(): string | undefined {
    if (this.modelId === 'custom') return resolveClaudeCustomModelId();
    return this.modelId && this.modelId !== 'default' ? this.modelId : undefined;
  }

  async setMode(mode: PermissionMode): Promise<void> {
    this.mode = mode;
    this.emit({ type: 'modes.update', current: mode, available: ['default', 'auto', 'yolo'], planMode: this.plan });
    this.pushPermissionMode();
  }

  /** 计划模式独立开关：进 plan 引擎置 'plan'（权限档仅记账）；退 plan
   *  恢复已记权限档 —— 修复单枚举时代「退 plan 丢 yolo」。 */
  async setPlanMode(active: boolean): Promise<void> {
    this.plan = active;
    this.emit({ type: 'modes.update', current: this.mode, available: ['default', 'auto', 'yolo'], planMode: active });
    this.pushPermissionMode();
  }

  /** 下发当前生效的 CLI 权限模式（setMode/setPlanMode 共用）：plan 期间引擎
   *  保持 'plan'，权限档仅记账；进程未起则下次 spawn 经 buildSpawnArgs 生效。 */
  private pushPermissionMode(): void {
    if (!this.child) return;
    const requestId = `mode-${randomUUID().slice(0, 8)}`;
    this.pendingModePushes.set(requestId, { mode: this.mode, plan: this.plan });
    this.send({
      type: 'control_request',
      request_id: requestId,
      request: { subtype: 'set_permission_mode', mode: effectiveClaudeMode(this.mode, this.plan) },
    });
  }

  /** SessionManager 在设置/会话覆盖变更后调用：只记账，真正下发发生在
   *  下一个回合边界（或下一次 spawn）。defs 已是合并后的最终态。 */
  setSubagentModels(defs: ResolvedSubagentDef[]): void {
    const next = this.agentsKey(defs);
    this.subagentDefs = defs;
    this.pendingAgentsKey = next;
    if (next === this.appliedAgentsKey) return;
    // 全局 env 覆盖仍压过逐角色配置（仅 <2.1.251 旧语义；2.1.251 起该变量仅作
    // 默认、角色 model: 优先，不再构成覆盖冲突）：冲突提示按最新 defs 重算。
    const override = readClaudeEnv()['CLAUDE_CODE_SUBAGENT_MODEL'];
    this.emit({
      type: 'subagents.conflict',
      env: 'CLAUDE_CODE_SUBAGENT_MODEL',
      active: claudeSubagentModelOverridesAll(this.opts.cliEntry) && !!override && defs.some((d) => d.model),
    });
    this.emit({ type: 'subagents.update', applied: false, key: next });
    log.info('engine.claude', 'subagent models staged', { roles: defs.length, pending: next !== this.appliedAgentsKey });
  }

  /** 引擎内置代理开关的 env 指纹（只含台账登记的受控变量；空 = 不注入）。 */
  private builtinEnvKey(): string {
    const env = builtinAgentEnvOverrides('claude', this.builtinSwitches);
    return Object.keys(env)
      .sort()
      .map((k) => k + '=' + env[k])
      .join(',');
  }

  /** 同名接管指纹（启用的原生 agent 名，排序后拼串；空 = 不接管）。 */
  private builtinTakeoverKey(): string {
    if (!this.takeovers.length) return '';
    const native = engineBuiltinAgents('claude')
      .filter((a) => a.takeover && this.takeovers.includes(builtinAgentSwitchKey('claude', a.id)))
      .map((a) => a.id)
      .sort();
    return native.join(',');
  }

  /** 换进程指纹 = 子代理角色表 ⊕ 内置代理 env 开关 ⊕ 同名接管：任一变化都要重 spawn
   *  （角色表经 initialize 帧、env 经进程环境、接管经 initialize 的原生名注册，
   *  三者都只在 spawn 时生效）。
   *  **零配置必须仍是空串**（ctor 的 appliedAgentsKey='' 与「无待生效」同义）——
   *  给空表拼上后缀会让每个零配置会话在首条 prompt 上白换一次进程（实测回归）。 */
  private agentsKey(defs: ResolvedSubagentDef[]): string {
    const env = this.builtinEnvKey();
    const takeover = this.builtinTakeoverKey();
    const base = subagentDefsKey(defs);
    const extra = [env ? 'env:' + env : '', takeover ? 'takeover:' + takeover : ''].filter(Boolean).join('|');
    return extra ? base + '|' + extra : base;
  }

  /** 同名接管变更（把「深度探索」顶到原生 Explore 槽位）：只记账 + 广播待生效，
   *  换进程与重新下发 initialize.agents 发生在下一条 prompt 的回合边界。 */
  setBuiltinAgentTakeovers(keys: string[] | undefined): void {
    const next = [...(keys ?? [])].sort();
    if (next.join(',') === this.takeovers.join(',')) return;
    this.takeovers = next;
    const key = this.agentsKey(this.subagentDefs);
    this.pendingAgentsKey = key;
    this.emit({ type: 'subagents.update', applied: false, key });
    log.info('engine.claude', 'builtin agent takeovers staged', { takeovers: this.builtinTakeoverKey() || '(none)' });
  }

  /** 引擎内置代理开关变更（如「让内置 Explore 跟随主模型」）：只记账 + 广播待生效，
   *  真正换进程发生在下一条 prompt 的回合边界（同 setSubagentModels 语义）。 */
  setBuiltinAgentSwitches(switches: string[] | undefined): void {
    const next = [...(switches ?? [])].sort();
    if (next.join(',') === this.builtinSwitches.join(',')) return;
    this.builtinSwitches = next;
    const key = this.agentsKey(this.subagentDefs);
    this.pendingAgentsKey = key;
    this.emit({ type: 'subagents.update', applied: false, key });
    log.info('engine.claude', 'builtin agent switches staged', {
      switches: next.join(',') || '(none)',
      env: this.builtinEnvKey() || '(none)',
    });
  }

  /** 子代理**实际模型**与「本应用配置的意图」对账（不一致只进兼容性审计，不打断会话）。
   *  只对**本应用为该角色钉过模型**的卡判：引擎内置代理（Explore/Plan 等）不受本应用
   *  管辖，其固定槽位（如 Explore 的 opus 槽）是引擎语义而不是漂移；`inherit` 同样不判
   *  —— 跟随主模型本就随会话变化。指纹含角色与两侧模型，compatAudit 自带按指纹聚合。 */
  private auditSubagentModelDrift(toolUseId: string, card: ClaudeSubagentCard): void {
    if (!card.model || !card.agentType || card.driftCheckedFor === card.model) return;
    const intent = this.subagentIntentModel(card.agentType);
    if (!intent || intent === 'inherit') return;
    card.driftCheckedFor = card.model;
    card.configured = intent;
    const expected = claudeModelBaseId(resolveClaudeActualModelId(intent));
    const actual = claudeModelBaseId(card.model);
    if (!expected || !actual || expected === actual) return;
    card.drift = true;
    const detail = `${card.agentType}: 配置 ${intent} → ${expected}，引擎回报 ${card.model}`;
    log.warn('engine.claude', 'subagent model drift', { slug: card.agentType, intent, expected, actual: card.model });
    compatAudit.record('claude', 'model-drift', detail, { slug: card.agentType, intent, expected, actual: card.model });
    // 卡面同屏对账：不等收卡，立即补一张元数据帧（不带 status，不二次收敛卡片状态）。
    const meta = this.subagentCardMeta(card);
    if (!meta) return;
    const frame = buildToolCard({ turnId: this.turnId, toolCallId: toolUseId, content: buildToolContent({ subagent: meta }) });
    if (frame) this.emit(frame);
  }

  /** 单条角色定义 → initialize.agents 的 agent 对象（model 'inherit' 省略）。 */
  private agentDefinition(def: ResolvedSubagentDef): Record<string, unknown> {
    const agent: Record<string, unknown> = { description: def.description, prompt: def.prompt ?? '' };
    const model = def.model && def.model !== 'inherit'
      ? (def.model === 'custom' ? resolveClaudeCustomModelId() : def.model)
      : undefined;
    if (model) agent.model = model;
    if (def.tools?.length) agent.tools = def.tools;
    return agent;
  }

  /** 启用的同名接管 → 原生 agent 名 ↦ 来源角色定义。
   *  来源角色缺失时**不接管**（宁可不生效，也不凭空造定义）；这一情形在设置页有明确
   *  提示（接管开关依赖「深度探索」角色存在），并在日志留痕便于排查。 */
  private takeoverBindings(): Map<string, ResolvedSubagentDef> {
    const out = new Map<string, ResolvedSubagentDef>();
    if (!this.takeovers.length) return out;
    for (const agent of engineBuiltinAgents('claude')) {
      const src = agent.takeover?.appRoleSlug;
      if (!src || !this.takeovers.includes(builtinAgentSwitchKey('claude', agent.id))) continue;
      const def = this.subagentDefs.find((d) => d.slug === src);
      if (!def) {
        log.warn('engine.claude', 'builtin agent takeover skipped: source role missing', { agent: agent.id, role: src });
        continue;
      }
      out.set(agent.id, def);
    }
    return out;
  }

  /** 该 agentType 对应的「本应用配置的模型」：先按角色 slug 直查；同名接管下任务卡的
   *  agentType 是**引擎原生名**（Explore），此时意图来自被接管的来源角色 —— 这条映射
   *  让接管具备自证能力：接管没生效（被策略压过等）时照样会被对账标出。 */
  private subagentIntentModel(agentType: string): string | undefined {
    const direct = this.subagentDefs.find((d) => d.slug === agentType)?.model;
    if (direct) return direct;
    const agent = engineBuiltinAgent('claude', agentType);
    const takeover = agent?.takeover;
    if (!agent || !takeover || !this.takeovers.includes(builtinAgentSwitchKey('claude', agent.id))) return undefined;
    return this.subagentDefs.find((d) => d.slug === takeover.appRoleSlug)?.model;
  }

  /** 把最终 defs 转成 Claude initialize.agents 帧（model 'inherit' 省略）。
   *
   *  **同名接管**：CLI 的 agent 注册表按名覆盖，且内置解析分支只对 source==='built-in'
   *  生效 —— 同名注册后内置 Explore 的 opus cap 失效、实际跑我们给的 model
   *  （真机实测 2.1.274）。被接管的来源角色**不再另注册近名 slug**，避免
   *  Explore/explorer 两套并存让模型随机二选一。 */
  private buildAgentsPayload(): Record<string, Record<string, unknown>> {
    const agents: Record<string, Record<string, unknown>> = {};
    const takenOver = this.takeoverBindings();
    const superseded = new Set([...takenOver.values()].map((d) => d.slug));
    for (const def of this.subagentDefs) {
      if (superseded.has(def.slug)) continue;
      agents[def.slug] = this.agentDefinition(def);
    }
    for (const [nativeId, def] of takenOver) agents[nativeId] = this.agentDefinition(def);
    return agents;
  }

  /** spawn 后把当前 defs 下发（空 defs 也把 applied 指纹推进，零配置零帧）。 */
  private syncAgentsInit(): void {
    if (!this.child) return;
    const key = this.agentsKey(this.subagentDefs);
    this.appliedAgentsKey = key;
    if (!this.subagentDefs.length) return;
    const requestId = `agents-init-${randomUUID().slice(0, 8)}`;
    this.agentInitRequests.add(requestId);
    this.send({
      type: 'control_request',
      request_id: requestId,
      request: { subtype: 'initialize', agents: this.buildAgentsPayload() },
    });
    log.info('engine.claude', 'subagent initialize sent', { requestId, roles: this.subagentDefs.length });
    // fire-and-forget 兜底：5s 无 control_response 视为已投递（最坏等于没配，
    // 绝不能挂起 UI 的待生效标记）。回执到达时由 `handleControlResponse` 按
    // `agentInitAckFor` 撤掉本定时器 —— 不撤会让成功 ack 被随后的超时假降级覆盖。
    this.agentInitAckTimer?.unref?.();
    clearTimeout(this.agentInitAckTimer);
    this.agentInitAckFor = requestId;
    this.agentInitAckTimer = setTimeout(() => {
      this.agentInitAckTimer = undefined;
      this.agentInitAckFor = undefined;
      this.agentInitRequests.delete(requestId);
      this.emit({ type: 'subagents.update', applied: true, key, degraded: true });
      log.warn('engine.claude', 'subagent initialize ack timeout (treated as delivered)', { requestId });
    }, 5000);
    this.agentInitAckTimer.unref?.();
  }

  /** resume（--resume / --fork-session）spawn 后主动补拉一次真实上下文用量：
   *  恢复既有会话时引擎不会自推 usage.update，ContextRing 要等首个回合结束才显示；
   *  get_context_usage 是 Claude SDK 控制协议原生通道，与 /context 命令同一条
   *  数据路径（collectContextData，claude-code src/cli/print.ts）。控制请求由 CLI
   *  的 stdin 循环在回合外独立处理，且 resume 的历史消息在循环启动前已装载，
   *  故与 syncAgentsInit 同款「spawn 即写」即可，无需等 init（init 只随回合到达）。
   *  全新会话（--session-id 首次实例化）不拉 —— 避免把系统提示词等初始占用显示出来。
   *  失败/超时/字段缺失一律静默降级（log.debug），绝不影响 resume 主流程。 */
  private pullContextUsageOnResume(): void {
    // 进程代际更替：旧请求永不回执，立即结清（防残留定时器误清新一代的登记）。
    this.clearResumeUsageRequest();
    if (!this.child || this.disposed) return;
    // 与 buildSpawnArgs 同口径：仅 --resume（含 --fork-session）路径的 spawn 才补拉。
    const resuming = !!this.opts.forkFromSessionId || (!!this.sessionId && !this.ownSessionId);
    if (!resuming) return;
    const requestId = `ctx-usage-${randomUUID().slice(0, 8)}`;
    const timer = setTimeout(() => {
      this.resumeUsageRequest = undefined;
      log.debug('engine.claude', 'get_context_usage timed out on resume — degraded silently', { requestId });
    }, RESUME_USAGE_TIMEOUT_MS);
    timer.unref?.();
    this.resumeUsageRequest = { requestId, timer };
    this.send({ type: 'control_request', request_id: requestId, request: { subtype: 'get_context_usage' } });
  }

  /** get_context_usage 回执 → usage.update（引擎新鲜帧，不标 origin ——
   *  'resume-seed' 是 SessionManager 种子兜底帧的专属标记）。
   *  size 口径：claude-code 里 maxTokens === rawMaxTokens ===
   *  getContextWindowForModel(model)（analyzeContext.ts，percentage 同对值），
   *  与本适配器 lastContextSize 取自 result.modelUsage.contextWindow 的口径一致
   *  = 模型上下文窗口真值（200k/1M）；maxTokens 缺席时回退 rawMaxTokens。 */
  private handleContextUsageResponse(requestId: string, response: Record<string, unknown> | undefined): void {
    // 迟到/重复/非本代回执：静默忽略。
    if (this.resumeUsageRequest?.requestId !== requestId) return;
    this.clearResumeUsageRequest();
    if (response?.subtype !== 'success') {
      log.debug('engine.claude', 'get_context_usage rejected on resume', { requestId, error: String(response?.error ?? response?.subtype ?? '') });
      return;
    }
    const data = response.response as Record<string, unknown> | undefined;
    const used = num(data?.totalTokens);
    const size = num(data?.maxTokens) ?? num(data?.rawMaxTokens);
    if (used == null || size == null || size <= 0) {
      log.debug('engine.claude', 'get_context_usage response missing token fields on resume', { requestId });
      return;
    }
    this.lastContextSize = size;
    this.emit({ type: 'usage.update', used, size });
  }

  private clearResumeUsageRequest(): void {
    if (!this.resumeUsageRequest) return;
    clearTimeout(this.resumeUsageRequest.timer);
    this.resumeUsageRequest = undefined;
  }

  /** prompt 回合边界：defs 指纹与已下发不一致时换进程重发。 */
  private restartForPendingAgents(): void {
    if (!this.child) return;
    const key = this.agentsKey(this.subagentDefs);
    if (this.appliedAgentsKey === key) return;
    // 旧进程陪葬 = 其后台任务全部终止：开着的子代理卡先收 canceled，
    // 随后 spawnProcess 的 resetBackgroundLedger 再归零账本。
    this.cancelOpenSubagentCards();
    this.stopAllOutputPollers();
    const old = this.child;
    this.child = undefined;
    this.emit({ type: 'session.status', status: 'starting' });
    log.info('engine.claude', 'restarting engine to apply subagent models', { pid: old.pid, roles: this.subagentDefs.length });
    killEngineTree(old);
  }

  /** initialize 的 control_response：成功/失败都清待生效；失败给降级公告。 */
  private handleControlResponse(ev: Record<string, unknown>): void {
    const response = ev.response as Record<string, unknown> | undefined;
    const requestId = String(response?.request_id ?? ev.request_id ?? '');
    // 撤回引导回执（csc-*）：`{cancelled:boolean}` 决定撤销成功与否；false 时转
    // 命运帧窗口继续判定（见 handleSteerCancelResponse）。
    if (requestId.startsWith('csc-')) {
      this.handleSteerCancelResponse(requestId, response);
      return;
    }
    if (requestId.startsWith('mode-')) {
      this.handleModeResponse(requestId, response);
      return;
    }
    // interrupt 回执（int-*）：有响应与无响应必须可区分（「停止无效」类事故的
    // 诊断面）。记录 subtype 而不预设 success，避免把拒绝回执也记成已接受。
    // `interrupt_receipt_v1`：新 CLI 的 success payload 带 still_queued / cancelled；
    // 旧 CLI 只回空 success —— 两种形态都收，不把缺字段当失败。
    if (requestId.startsWith('int-')) {
      this.pendingInterruptIds.delete(requestId);
      const payload = (response?.response ?? {}) as Record<string, unknown>;
      const stillQueued = Array.isArray(payload.still_queued) ? payload.still_queued.map(String) : [];
      const cancelled = Array.isArray(payload.cancelled) ? payload.cancelled.map(String) : [];
      log.info('engine.claude', 'interrupt response', {
        requestId,
        subtype: String(response?.subtype ?? ''),
        stillQueued: stillQueued.length,
        cancelled: cancelled.length,
      });
      // still_queued 非空 = 停止后仍有排队消息会继续跑（用户可见的「点了停止又跑起来」）。
      // 只留痕、不在这里清 steer 台账 —— 终态仍由 command_lifecycle 收口，先清会让
      // 「先前已确认、现被撤销」的公告失去依据。
      if (stillQueued.length) {
        compatAudit.record('claude', 'unknown-event', `interrupt.still_queued:${stillQueued.length}`, { stillQueued });
      }
      return;
    }
    // resume 补拉的 get_context_usage 回执（ctx-usage-*）。
    if (requestId.startsWith('ctx-usage-')) {
      this.handleContextUsageResponse(requestId, response);
      return;
    }
    if (!requestId.startsWith('agents-init-')) return;
    if (!this.agentInitRequests.delete(requestId)) return;
    // 回执已到 → **必须撤掉 5s 兜底定时器**。不撤的话，成功回执 3s 后那个定时器
    // 照常火灾，再发一条 `degraded: true` 的 subagents.update，把刚刚拿到的
    // ack 证据档覆盖成 assumed（契约里这两档语义不同：ack = 引擎回执、
    // assumed = 只算已投递）。实测日志：19:08:27.817 acknowledged → 19:08:31.448
    // ack timeout。只撤**本请求**那条（换代时新请求会重挂定时器，误撤会让它失去兜底）。
    if (this.agentInitAckFor === requestId) {
      this.agentInitAckTimer?.unref?.();
      clearTimeout(this.agentInitAckTimer);
      this.agentInitAckTimer = undefined;
      this.agentInitAckFor = undefined;
    }
    const ok = response?.subtype === 'success';
    const key = this.appliedAgentsKey ?? this.agentsKey(this.subagentDefs);
    log[ok ? 'info' : 'warn']('engine.claude', ok ? 'subagent initialize acknowledged' : 'subagent initialize rejected', { requestId, subtype: String(response?.subtype ?? '') });
    this.emit({ type: 'subagents.update', applied: true, key, degraded: !ok });
    if (!ok) {
      this.emit({
        type: 'system.notice',
        turnId: -1,
        text: L('当前 Claude Code 版本不支持子代理角色配置，已按主线程模型继续运行', 'This Claude Code version does not support subagent role configuration; continuing with main-thread models'),
      });
    }
  }

  /** `system/init` 运行时面审计（契约 282：上游新增能力必须可见）。
   *  只记 compat-audit，不改变行为；同一适配器代内按指纹去重。 */
  private auditInitSurface(ev: Record<string, unknown>): void {
    for (const raw of Array.isArray(ev.tools) ? ev.tools : []) {
      const name = typeof raw === 'string' ? raw : str((raw as Record<string, unknown> | null)?.name);
      // MCP 工具（mcp__<server>__<tool>）是用户配置/会话动态项，不是上游新增内置工具；
      // 本应用自己还会注入 browser/computer 的 MCP server —— 逐工具报会永久误报。
      if (!name || name.startsWith('mcp__')) continue;
      if (!KNOWN_CLAUDE_TOOLS.has(name)) this.recordSurfaceDrift(`init.tools:+${name}`);
    }
    for (const raw of Array.isArray(ev.capabilities) ? ev.capabilities : []) {
      const cap = String(raw ?? '');
      if (cap && !KNOWN_CLAUDE_CAPABILITIES.has(cap)) this.recordSurfaceDrift(`init.capabilities:+${cap}`);
    }
    const reportedMode = str(ev.permissionMode);
    const expectedMode = effectiveClaudeMode(this.mode, this.plan);
    // 模式热切在途时不比：this.mode 已乐观更新，回执/init 可能仍报旧档（瞬时漂移）。
    if (reportedMode && this.pendingModePushes.size === 0 && reportedMode !== expectedMode) {
      this.recordSurfaceDrift(`init.permissionMode:${reportedMode}!=${expectedMode}`);
    }
    // cwd 变化通常意味着模型调用了 EnterWorktree/ExitWorktree：本适配器只留痕，
    // 会话工作区重绑定由编排层处理（变更台账/文件归属不能只跟 spawn cwd）。
    // 比较走物理身份键（realpath 解软链/真实大小写 + Windows 形态大小写折叠）——
    // 裸字符串比较会在软链/大小写/跨平台路径形态下每回合误报。
    const reportedCwd = str(ev.cwd);
    if (reportedCwd && this.opts.cwd && canonicalPathKey(reportedCwd) !== canonicalPathKey(this.opts.cwd)) {
      this.recordSurfaceDrift(`init.cwd:${reportedCwd}`);
    }
  }

  private recordSurfaceDrift(detail: string): void {
    if (this.surfaceDriftSeen.has(detail)) return;
    this.surfaceDriftSeen.add(detail);
    // 复用 unknown-event 通道：不扩公共 CompatAuditKind，诊断卡按 detail 前缀区分。
    compatAudit.record('claude', 'unknown-event', `surface:${detail}`);
    log.info('engine.claude', 'init surface drift', { detail });
  }

  /** 引擎撤回在途 control_request（权限/提问卡）。
   *
   *  上游 `control_cancel_request` 按 request_id 撤回；被撤回的请求**不应再回**
   *  `control_response`（引擎已不再等待）。这里只收 UI 卡并清账，避免
   *  「引擎已经放弃，用户还在看一张永远点不动的审批卡」。 */
  private handleControlCancelRequest(ev: Record<string, unknown>): void {
    const requestId = String(ev.request_id ?? ev.requestId ?? '');
    if (!requestId) {
      compatAudit.record('claude', 'parse-error', 'control_cancel_request:missing-request_id', ev);
      return;
    }
    let closed = false;
    for (const [uiId, pending] of [...this.pendingPermissions]) {
      if (pending.cliRequestId !== requestId) continue;
      this.pendingPermissions.delete(uiId);
      this.emit({ type: 'permission.resolved', requestId: uiId });
      closed = true;
    }
    for (const [uiId, flow] of [...this.questionFlows]) {
      if (flow.cliRequestId !== requestId) continue;
      this.questionFlows.delete(uiId);
      for (const [stepId, step] of [...this.questionSteps]) {
        if (step.flow !== flow) continue;
        // 引擎撤回 = 取消口径；已答卡按答案结算并由 echo 回带（答案不因收卡丢）。
        this.questionSteps.delete(stepId);
        this.emit({
          type: 'permission.resolved',
          requestId: stepId,
          ...(this.questionEcho(stepId) ?? {}),
        });
      }
      closed = true;
    }
    if (closed) {
      // 只有全部卡都收完才恢复看门狗；并行工具调用可能还有别的卡在等用户。
      if (this.pendingPermissions.size === 0 && this.questionFlows.size === 0) {
        this.resumeTurnWatchdog();
      }
      this.emitStatusAfterAnswer();
      log.info('engine.claude', 'control request cancelled by engine', { requestId });
    } else {
      // detail 必须稳定：request_id 每次唯一，写进指纹会让 compat-audit 无界增长。
      compatAudit.record('claude', 'unknown-event', 'control_cancel_request:untracked', { requestId, frame: ev });
    }
  }

  /** `conversation_reset`：/clear、plan-mode exit 带清空、fresh-session、onboarding。
   *
   *  **关键协议事实（2.1.296 探针实测）**：`new_conversation_id` 是**新 transcript 的
   *  conversation id**，不是 CLI 的 `session_id`。`/clear` 帧序为
   *  `conversation_reset{session_id:旧, new_conversation_id:A}` → `system/init{session_id:B}`
   *  → `result{session_id:B}`，且 A ≠ B。因此绝不能把 A 写进 `sessionId`/`engineSessionId`
   *  —— 那会让下一次 `--resume A` 指向一个不存在的 CLI 会话。
   *
   *  本适配器负责：换一个**可重开的空白会话号**（进程若在 B 到达前死掉，重 spawn 走
   *  `--session-id` 新开而不是 `--resume` 旧上下文）、清掉旧会话的回合/后台/审批/
   *  计划/用量状态、恢复看门狗。真正的 `sessionId` 由随后的 init/result 回填。
   *  消息库的清空需要上层消费专用 reset 事件（本适配器不直接碰消息库）。 */
  private handleConversationReset(ev: Record<string, unknown>): void {
    const newConversationId = str(ev.new_conversation_id);
    if (!newConversationId) {
      compatAudit.record('claude', 'parse-error', 'conversation_reset:missing-new-conversation-id', ev);
      return;
    }
    const oldId = this.sessionId;
    const trigger = str(ev.trigger);
    const at = str(ev.timestamp);
    // 不用 A 当 resume 锚点：换一个本端生成的新会话号，保证重 spawn 是「新开空白」
    // 而不是「resume 旧会话」。B 到达后 captureSession 会覆盖它。
    this.sessionId = randomUUID();
    this.ownSessionId = true;
    // B 到达前忽略旧会话的迟到帧（内部命令/旧回合 result），防止会话号被回滚。
    this.resetPendingOldSessionId = oldId || undefined;
    this.resolvedModel = undefined;
    this.lastContextSize = 0;
    this.lastApiInputTokens = 0;
    // 有在途回合时保留本回合账：reset 的 result 是零 usage，清了会让已消耗 token
    // 整笔消失；无在途回合才清。`lastModelUsage` 是进程累计基线，保留给
    // `diffCumulative` 的回绕判据（/clear 后 CLI 归零也能正确处理）。
    const activeTurn = this.promptActive || this.injectedTurnActive;
    if (!activeTurn) {
      this.lastUsage = undefined;
      this.turnUsage.reset();
      this.apiCallIdsByModel.clear();
      this.apiCallsReportedByModel.clear();
      this.inFlightFrameIds.clear();
    }
    this.clearPendingSteerCancels();
    this.pendingSteerUuids.clear();
    this.pendingInterruptIds.clear();
    this.requestInFlight = false;
    this.cancelRequested = false;
    this.consecutiveApiErrors = 0;
    this.apiRetryNoticeSent = false;
    // 手动 /compact 进行中被 reset：旧卡不能永远停在「正在压缩」——收 canceled。
    if (this.compactStatusSeen && !this.compactCardSettled) {
      // 未接入（第一刀只管 tool_use/tool_result 主生命周期；压缩卡是合成卡，单独收口）。
      const card = buildToolCard(
        {
          turnId: this.turnId,
          toolCallId: this.compactCardIdFor(),
          title: L('压缩已中止', 'Compaction cancelled'),
          toolKind: 'compact',
          status: 'canceled',
        },
        { cwd: this.opts.cwd, cleanTitle: 'execute-only' },
      );
      if (card) this.emit(card);
    }
    this.compactStatusSeen = false;
    this.compactCardSettled = true;
    this.autoCompactFailureTurnId = undefined;
    this.preemptedTurn = false;
    // 旧会话的后台/子代理/工作流随 /clear 被 CLI 中止，不会再有终态通知：
    // 收卡 + 归零账本，否则徽标滞留、挂起回合等不到 result（只剩看门狗）。
    this.cancelOpenSubagentCards();
    this.cancelOpenWorkflowCards();
    this.stopAllOutputPollers();
    this.resetBackgroundLedger('interrupted');
    this.clearResumeUsageRequest();
    if (this.agentSettleTimer) {
      clearTimeout(this.agentSettleTimer);
      this.agentSettleTimer = undefined;
    }
    if (this.stopKillTimer) {
      clearTimeout(this.stopKillTimer);
      this.stopKillTimer = undefined;
    }
    if (this.watchdogKillTimer) {
      clearTimeout(this.watchdogKillTimer);
      this.watchdogKillTimer = undefined;
    }
    this.stopKilling = false;
    this.toolCallSeen.clear();
    // 进度/摘要台账随对话作废：新会话的 tool_use_id 空间与旧会话无关。
    this.emittedToolIds.clear();
    this.subagentToolUseIds.clear();
    this.toolProgressSeen.clear();
    this.toolSummarySeen.clear();
    this.retryToolUses.clear();
    // 新会话的 tool_use_id 空间与旧会话无关：工具卡状态机随 /clear 作废。
    this.toolCards.clear();
    this.turnHeld = false;
    if (!activeTurn) this.heldDurationMs = 0;
    this.staleInternalResults.length = 0;
    if (this.internalCommandDone) {
      const done = this.internalCommandDone;
      this.internalCommandDone = undefined;
      done('');
    }
    this.settleGoalCommand(false);
    // 旧会话的待办/计划/审批/提问全部作废（新会话从空白开始）。
    const hadPlan = this.taskEntries.size > 0;
    this.taskEntries.clear();
    this.pendingTaskCreates.clear();
    this.taskToolCalls.clear();
    if (hadPlan) this.emitTasksPlan(this.turnId);
    this.goal = null;
    this.goalTokensAccum = 0;
    this.goalAccumMs = 0;
    this.goalResumedAt = 0;
    this.goalPauseRequested = false;
    this.goalInterruptCount = 0;
    this.goalHookWarned = false;
    this.goalHookBroken = false;
    this.goalEscalationClear = false;
    this.goalEscalationObjective = undefined;
    this.clearedGoalObjective = undefined;
    this.emit({ type: 'goal.update', goal: null });
    for (const uiId of this.pendingPermissions.keys()) {
      this.emit({ type: 'permission.resolved', requestId: uiId });
    }
    this.pendingPermissions.clear();
    // 换代（/clear、fresh-session 等）：旧会话的提问卡整代作废 —— 未答 cancelled、
    // 已答按答案回带（逐张 resolved），随后 registry 一并清空，旧答案绝不串到新会话。
    this.abandonOpenQuestions('cancel');
    // 上下文占用立即归零：/clear 的 result 是零 usage，不会走 usage.update 的正常
    // 分支；不主动发的话，双端 ContextRing 会一直停在清空前的读数（可能误弹「已满」）。
    this.emit({ type: 'usage.update', used: 0, size: 0 });
    // 让上层清掉持久化的旧 engineSessionId：B 到达前不要用旧 id resume；
    // 后续 init/result 会以 B 重新写回。不要在这里写 A（conversation id ≠ session id）。
    this.emit({ type: 'session.meta', patch: { engineSessionId: undefined } });
    // 看门狗此前可能因权限/提问卡处于 pause；卡已收，必须恢复计时。
    this.resumeTurnWatchdog();
    this.emitStatusAfterAnswer();
    this.emit({
      type: 'system.notice',
      turnId: -1,
      text: L(`对话已重置（${trigger ?? 'unknown'}）`, `Conversation reset (${trigger ?? 'unknown'})`),
    });
    log.info('engine.claude', 'conversation reset', {
      oldId,
      newConversationId,
      respawnSessionId: this.sessionId,
      trigger,
      at,
    });
  }

  /** set_permission_mode 回执：被拒（组织策略禁用 bypass / 企业设置 disableBypass、
   *  或旧版无免审旗标）时引擎**不会**切换档位 —— 回滚界面档位到上一次已接受值
   *  并公告原因，杜绝「点了 yolo 其实还在 default」的静默失败。 */
  private handleModeResponse(requestId: string, response: Record<string, unknown> | undefined): void {
    const pending = this.pendingModePushes.get(requestId);
    if (!pending) return;
    this.pendingModePushes.delete(requestId);
    if (response?.subtype === 'success') {
      this.appliedMode = pending;
      return;
    }
    const reason = String(response?.error ?? response?.subtype ?? 'unknown');
    compatAudit.record('claude', 'rejected-method', 'set_permission_mode', { reason });
    log.warn('engine.claude', 'permission mode switch rejected by engine', { requestId, reason });
    const prev = this.appliedMode;
    this.mode = prev.mode;
    this.plan = prev.plan;
    this.emit({ type: 'modes.update', current: this.mode, available: ['default', 'auto', 'yolo'], planMode: this.plan });
    this.emit({
      type: 'system.notice',
      turnId: -1,
      text: L(
        `引擎拒绝切换权限模式（${reason}），已回退为 ${prev.mode}`,
        `Engine rejected the permission mode switch (${reason}); reverted to ${prev.mode}`,
      ),
    });
  }


  /** 上下文压缩：走 Claude 原生 /compact 斜杠命令（stream-json 输入实测
   *  2.1.220 识别并执行压缩；回合以 background 收尾）。 */
  async compact(): Promise<void> {
    this.compactTurnActive = true;
    try {
      await this.prompt('/compact');
    } finally {
      this.compactTurnActive = false;
    }
  }

  // ------------------------------------------------------------------ goal

  /** Goal 模式：发 `/goal <objective>` 静默命令，进入 Stop hook 续跑模式。
   *  复用 internalCommandDone 通道（与 /effort 同款），不泄露流式输出。
   *  Replace 语义对齐 codex/kimi：先 clear 旧 goal、再 set 新 goal。
   *  不强停进行中回合（对齐 codex/kimi：setGoal 是线程级元数据操作，与回合正交）。 */
  async setGoal(objective: string): Promise<void> {
    const text = objective.trim();
    if (!text) throw new Error(L('goal 目标不能为空', 'Goal objective must not be empty'));
    if (this.disposed) throw new Error('claude session disposed');
    // stdin 互斥：等 prompt/注入/goal 首回合/内部命令全部落定再动笔 ——
    // /goal 斜杠命令是 user 消息，回合进行中交错写出会污染回合（prompt()
    // 同款约定；「不强停进行中回合」语义保留：等待 ≠ 打断）。
    await this.waitEngineQuiesce();
    try {
      // 旧 goal 的完成推断看门狗随 replace 一并作废：定时器回调只看
      // status==='active'，不校验 objective —— 残留 timer 会在窗口剩余时间内
      // 把新 goal 误判 complete/blocked（代际污染）。
      clearTimeout(this.goalCompletionTimer);
      this.goalCompletionTimer = undefined;
      this.goalEscalationClear = false;
      this.goalEscalationObjective = undefined;
      // replace 语义：先 clear（emit null），再 set 新目标。
      if (this.goal) {
        // 旧目标随 replace 一并清除：引擎确认前，同目标的残响帧不得复活它。
        this.clearedGoalObjective = this.goal.objective;
        this.goal = null;
        this.goalAccumMs = 0;
        this.goalResumedAt = 0;
        this.goalTokensAccum = 0;
        this.goalPauseRequested = false;
        this.goalInterruptCount = 0;
        // 静默发送 /goal clear（2.1.234 二进制文案实锤清空语法是 /goal clear；
        // 无参 /goal 只是查询，不清空）。clear 回合无正文诉求，走静默通道。
        await this.sendInternalCommand('/goal clear');
      }
      // 建立新 goal 快照（本地持有，CLI 无推送面）。
      // **显式清掉上一代的轮次/原因**：目标文本相同（编辑后重发）时渲染层按
      // objective 相等做快照合并（chatStore 的 sameGoal），缺键会把旧值原样带进
      // 新 goal（「第 7 轮」「上次未达成」串台）。
      this.goal = {
        objective: text,
        status: 'active',
        tokensUsed: 0,
        timeUsedSeconds: 0,
        roundsStarted: undefined,
        lastReason: undefined,
      };
      // 新目标是本端主动建立的：旧目标的清除意图到此为止，引擎回显必须能更新它。
      this.clearedGoalObjective = undefined;
      this.goalAccumMs = 0;
      this.goalResumedAt = Date.now();
      this.goalTokensAccum = 0;
      this.goalPauseRequested = false;
      this.goalInterruptCount = 0;
      this.goalHookWarned = false;
      this.goalHookBroken = false;
      this.emitGoalUpdate();
      // /goal 设置回合是真实工作回合（设完立即开工产出回答，2.1.234 实测）——
      // 不能走 internalCommandDone 静默通道（会吞掉首回合正文与 turn 生命周期，
      // 表现为「发出后无响应、无执行中状态、无停止按钮」）。标 goalCommandPending，
      // 其 init 到达时按注入回合开回合（正文流式可见、running/停止按钮生效）；
      // prompt() 在落定前串行等待，防 stdin 交错。
      this.goalCommandPending = true;
      this.send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: `/goal ${text}` }] } });
    } finally {
      // 释放 stdin 写权：goalCommandPending 已置位，后来者会继续等待。
      this.releaseEngineStdin();
    }
    const claimed = await new Promise<boolean>((resolve) => {
      this.goalCommandWaiters.push(resolve);
      // 兜底：init 始终不到（进程异常/旧版不消费 /goal）→ 8s 超时按失败公告。
      const timer = setTimeout(() => this.settleGoalCommand(false), 8_000);
      timer.unref?.();
    });
    if (!claimed && this.goal?.status === 'active' && this.goal.objective === text) {
      const msg = L('目标命令未被引擎消费（8s 无回合开始）', 'Goal command was not consumed by the engine (no turn started within 8s)');
      compatAudit.record('claude', 'rejected-method', '/goal set', msg);
      log.warn('engine.claude', '/goal command not claimed by a turn');
      this.goal = { ...this.goal, status: 'blocked' };
      this.emitGoalUpdate();
      this.emit({
        type: 'system.notice',
        turnId: -1,
        text: L(
          `⚠ 设置目标失败：${msg}。请检查 claude CLI 版本是否支持 /goal 命令。`,
          `⚠ Failed to set goal: ${msg}. Please check if your claude CLI version supports the /goal command.`,
        ),
      });
    }
  }

  /** Goal 控制：pause（本地标记，续跑 init 起点 interrupt）/ resume / clear。 */
  async controlGoal(action: GoalControlAction): Promise<void> {
    if (!this.goal) return;
    if (action === 'pause') {
      // pause = 本地置标记：下个 goal 续跑 init 到达时 interrupt 掐断。
      // 生效延迟到下个续跑 init 起点（GoalBar tooltip 可注明）。
      this.goalPauseRequested = true;
      this.goalInterruptCount = 0;
      // 暂停时完成推断看门狗作废：回调只认 active，留着不 fire，但 resume 会
      // 把 status 拉回 active、旧 timer 复活误判 —— 所有 goal 状态迁移统一清。
      clearTimeout(this.goalCompletionTimer);
      this.goalCompletionTimer = undefined;
      this.stopGoalClock();
      this.goal = { ...this.goal, status: 'paused', timeUsedSeconds: this.goalTimeSeconds() };
      this.emitGoalUpdate();
      return;
    }
    if (action === 'resume') {
      this.goalPauseRequested = false;
      this.goalInterruptCount = 0;
      this.goalHookWarned = false;
      this.goalHookBroken = false;
      // 暂停前武装的旧看门狗作废（见 pause 注释）；后续回合 result 重新武装。
      clearTimeout(this.goalCompletionTimer);
      this.goalCompletionTimer = undefined;
      this.goal = { ...this.goal, status: 'active' };
      this.goalResumedAt = Date.now();
      this.emitGoalUpdate();
      return;
    }
    // clear
    // 本地**立即**清空并广播 null（不等引擎回执）。但引擎侧的 goal 仍在，直到
    // `/goal clear` 落地；这中间续跑回合的 Stop-hook 评估可能再推同目标的
    // active_goal —— 记下清除意图，让 handleActiveGoal 忽略它（否则 GoalBar 闪回，
    // 随后的 null 还会被当成「达成」公告）。
    this.clearedGoalObjective = this.goal.objective;
    this.goal = null;
    this.goalAccumMs = 0;
    this.goalResumedAt = 0;
    this.goalTokensAccum = 0;
    this.goalPauseRequested = false;
    this.goalInterruptCount = 0;
    clearTimeout(this.goalCompletionTimer);
    this.goalCompletionTimer = undefined;
    this.goalEscalationClear = false;
    this.goalEscalationObjective = undefined;
    this.emitGoalUpdate();
    // 通知 CLI 清空 goal（2.1.234 实锤语法 /goal clear；无参 /goal 只是查询）。
    // /goal clear 同为 user 消息：等引擎空闲再写 stdin（prompt() 同款互斥），
    // 防「先停再清」路径 interrupt 尚未收尾时交错污染旧回合。
    try {
      await this.waitEngineQuiesce();
      try {
        await this.sendInternalCommand('/goal clear');
      } finally {
        this.releaseEngineStdin();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      compatAudit.record('claude', 'rejected-method', '/goal clear', msg);
    }
  }

  /** goal 计时停止（pause/clear）。 */
  private stopGoalClock(): void {
    this.goalAccumMs += this.goalResumedAt ? Date.now() - this.goalResumedAt : 0;
    this.goalResumedAt = 0;
  }

  /** goal 已用秒数（累计 + 本轮活跃时长）。 */
  private goalTimeSeconds(): number {
    const ms = this.goalAccumMs + (this.goalResumedAt ? Date.now() - this.goalResumedAt : 0);
    return Math.round(ms / 1000);
  }

  /** 发 goal.update 事件（goal 状态变更时调用）。 */
  private emitGoalUpdate(): void {
    if (this.disposed) return;
    this.emit({ type: 'goal.update', goal: this.goal ? { ...this.goal } : null });
  }

  /** 引擎权威 goal 状态（2.1.296 `active_goal`）—— 单一真源接入点。
   *
   *  协议事实（本机 2.1.296 二进制 schema 原文）：
   *  `{type:'active_goal', value:{condition, iterations, set_at, tokens_at_start,
   *    last_reason?}|null, uuid, session_id}`；
   *  语义：Stop hook 每次评估后推送 —— 未达成 = 非空（iterations + last_reason），
   *  达成/清除 = null。首帧到达即证明本 CLI 有该面 → 关闭本地完成推断。
   *
   *  **不覆写 objective 之外的用户意图**：status 仍尊重本地 pause（引擎没有 paused
   *  状态位，暂停是客户端 interrupt 机制）。 */
  private handleActiveGoal(ev: Record<string, unknown>): void {
    // reset 后旧会话的迟到 active_goal：与 result 同口径吞掉（否则 /clear 之后
    // 旧会话的 goal 帧会把 GoalBar 重新点亮，用户以为清空没生效）。
    const sid = str(ev.session_id);
    if (sid && this.resetPendingOldSessionId && sid === this.resetPendingOldSessionId) {
      log.info('engine.claude', 'ignoring late active_goal from reset conversation', { sessionId: sid });
      return;
    }
    this.captureSession(ev.session_id);
    this.goalAuthority = true;
    // `value` 是协议必填键（可为 null）。**缺键 ≠ null**：缺键是畸形帧，若按 null
    // 处理会把活跃 goal 误判成「已达成」—— 必须显式区分。
    if (!('value' in ev)) {
      compatAudit.record('claude', 'parse-error', 'active_goal:missing-value', ev);
      return;
    }
    const raw = ev.value;
    if (raw == null) {
      this.handleAuthoritativeGoalCleared();
      return;
    }
    if (typeof raw !== 'object') {
      compatAudit.record('claude', 'parse-error', 'active_goal:bad-value', ev);
      return;
    }
    const value = raw as Record<string, unknown>;
    const condition = str(value.condition)?.trim();
    if (!condition) {
      compatAudit.record('claude', 'parse-error', 'active_goal:missing-condition', ev);
      return;
    }
    // 本端刚清除、引擎尚未确认：同目标的续跑帧是残响（见 clearedGoalObjective）。
    // 换了目标 = 真正的新 goal，清除意图作废。
    if (this.clearedGoalObjective !== undefined) {
      if (condition === this.clearedGoalObjective) return;
      this.clearedGoalObjective = undefined;
    }
    // 暂停死循环已升级为「清空」、正在等回合收尾补发 /goal clear：
    //  · 同一目标的续跑帧 = 旧 goal 残响 → 忽略（不得让 GoalBar 闪回）；
    //  · 换了目标 = 真正的新 goal（模型提议/另一客户端）→ 作废这次延迟清除，
    //    否则 finishTurn 的 /goal clear 会把刚建立的新目标一并清掉。
    if (this.goalEscalationClear) {
      if (condition === this.goalEscalationObjective) return;
      this.goalEscalationClear = false;
      this.goalEscalationObjective = undefined;
    }
    // 新 goal（模型提议 / 另一客户端设置 / 本端 setGoal 的引擎回显）：本地账从零起。
    // objective 变了就是另一个 goal（replace 语义），绝不继承旧轮次与用量。
    const isNew = !this.goal || this.goal.status === 'complete' || this.goal.objective !== condition;
    if (isNew) {
      this.goalTokensAccum = 0;
      this.goalAccumMs = 0;
      this.goalResumedAt = Date.now();
      this.goalPauseRequested = false;
      this.goalInterruptCount = 0;
      this.goalHookWarned = false;
      this.goalHookBroken = false;
      // 上一代 goal 的「暂停死循环升级 clear」延迟落笔不得误伤新目标。
      this.goalEscalationClear = false;
      this.goalEscalationObjective = undefined;
    } else if (!this.goalPauseRequested && !this.goalResumedAt) {
      // 同目标重新活跃（blocked 被引擎续跑帧救回 / resume 后首帧）：重启计时基线
      // （暂停期不计入）。判据看 **pause 意图**而非当前 status —— blocked 同样
      // 停过表，只看 'active' 会让复活后的计时永久冻结。
      this.goalResumedAt = Date.now();
    }
    // 引擎仍在续跑：本地完成推断窗口作废（权威面在场时不靠静默猜）。
    clearTimeout(this.goalCompletionTimer);
    this.goalCompletionTimer = undefined;
    const iterations = num(value.iterations);
    const lastReason = str(value.last_reason)?.trim() || undefined;
    this.goal = {
      // 换目标 = 另一份 goal 快照：**不得**从旧 goal 浅拷贝（roundsStarted /
      // maxGoalRounds / tokenBudget / createdAtMs 会整批串到新目标上，UI 从
      // 「第 7 轮」起跳）。同目标续跑才保留旧字段，并且 roundsStarted 仍以引擎
      // 本帧自报为准（缺失才沿用上一帧读数）。
      ...(isNew ? {} : (this.goal ?? {})),
      objective: condition,
      status: this.goalPauseRequested ? 'paused' : 'active',
      tokensUsed: this.goalTokensAccum,
      timeUsedSeconds: this.goalTimeSeconds(),
      roundsStarted: iterations ?? (isNew ? undefined : this.goal?.roundsStarted),
      // 显式写入（含 undefined）：渲染层 `{...prev, ...next}` 合并时才能清掉
      // 上一帧的旧原因，而不是让它永久残留。
      lastReason,
    };
    this.emitGoalUpdate();
  }

  /** `active_goal.value = null`：达成（发 complete 快照，公告/通知由 SessionManager
   *  统一承载）。**本端 clear 不会走到这里产生误报**：`controlGoal('clear')` 已同步
   *  把本地 goal 置空并广播 null，引擎随后的 null 在 `had` 为空时直接早退。 */
  private handleAuthoritativeGoalCleared(): void {
    clearTimeout(this.goalCompletionTimer);
    this.goalCompletionTimer = undefined;
    // 引擎已确认清除：清除意图到此为止（后续同文本目标必须能正常建立）。
    this.clearedGoalObjective = undefined;
    const had = this.goal;
    if (!had) return;
    this.stopGoalClock();
    // 幂等：complete 帧之后再来的 null 不重复发。
    if (had.status === 'complete') return;
    this.goal = {
      ...had,
      status: 'complete',
      tokensUsed: this.goalTokensAccum,
      timeUsedSeconds: this.goalTimeSeconds(),
      lastReason: undefined,
    };
    this.emitGoalUpdate();
  }

  /** 兑现 goal 首回合认领等待链：init 落定（true）/ 8s 超时或 dispose（false）。
   *  认领失败时空窗期停止记账（cancelRequested）一并作废 —— 该 stop 语义
   *  已由「goal 降级 blocked」兑现，残账会让下一普通回合一开跑就被补发
   *  interrupt 误杀。 */
  private settleGoalCommand(claimed: boolean): void {
    if (!this.goalCommandPending && this.goalCommandWaiters.length === 0) return;
    this.goalCommandPending = false;
    if (!claimed) this.cancelRequested = false;
    const waiters = this.goalCommandWaiters;
    this.goalCommandWaiters = [];
    for (const w of waiters) w(claimed);
    this.settleEngineIdleWaiters();
  }

  /** 等待引擎完全空闲并**预留** stdin 写权。
   *
   *  仅检查空闲不够：两个并发 setGoal 可能都在对方写入 goalCommandPending
   *  之前通过检查，随后同时写 `/goal`（实测两条 user 消息都落进 stdin）。
   *  因此通过检查时必须同步置 engineStdinBusy；调用方写完并设置好后续状态
   * （promptActive / goalCommandPending / internalCommandDone）后 release。
   *
   *  promptMode=true 时每次醒来重查 promptActive：等待期间若已有别的 prompt
   *  开跑，prompt 仍按「回合进行中」拒绝，不自动排到该回合之后。 */
  private async waitEngineQuiesce(promptMode = false): Promise<void> {
    for (;;) {
      if (this.disposed) throw new Error('claude session disposed');
      if (promptMode && this.promptActive) throw new Error(L('回合进行中，无法发送', 'Turn in flight — cannot send'));
      if (!this.engineStdinBusy && !this.promptActive && !this.injectedTurnActive && !this.goalCommandPending && !this.internalCommandDone) {
        this.engineStdinBusy = true;
        return;
      }
      await new Promise<void>((resolve) => this.engineIdleWaiters.push(resolve));
    }
  }

  /** 释放 stdin 写权并唤醒等待者（等待方在循环里复查完整条件）。 */
  private releaseEngineStdin(): void {
    if (!this.engineStdinBusy) return;
    this.engineStdinBusy = false;
    this.settleEngineIdleWaiters();
  }

  /** 唤醒所有等待引擎空闲的调用方（回合/命令收尾点调用，等待方循环复查条件）。 */
  private settleEngineIdleWaiters(): void {
    const ws = this.engineIdleWaiters;
    this.engineIdleWaiters = [];
    for (const w of ws) w();
  }

  /** 内部静默命令（通用版，对齐 applyEffort）：发斜杠命令回合，
   *  不泄露流式输出，等 result 到达兑现（8s 超时防旧版悬挂）。 */
  private sendInternalCommand(cmd: string): Promise<void> {
    if (!this.child || this.disposed) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        this.internalCommandDone = undefined;
        resolve();
        this.settleEngineIdleWaiters();
      };
      this.internalCommandDone = done;
      this.send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: cmd }] } });
      // 与 applyEffort 同款：超时放行的同时登记挂账，吞掉随后迟到的本地命令
      // result（不登记就会产出幽灵 turn_end，见 staleInternalResults）。
      const timer = setTimeout(() => {
        this.expireInternalCommand();
        done();
      }, INTERNAL_COMMAND_TIMEOUT_MS);
      timer.unref?.();
    });
  }

  /** goal 续跑 init 处理：pause 标记 → interrupt 掐断（防死循环：3 次后升级 clear）。
   *  **paused 状态同样要进来**：暂停是客户端 interrupt 机制（引擎没有 paused 状态位），
   *  若只在 active 时调用，「暂停」就只剩 UI 标签、引擎照旧自起续跑（旧实现的死路）。 */
  private handleGoalContinuationInit(): void {
    if (!this.goal || this.goal.status === 'complete') return; // 已 clear/complete，当普通注入回合
    // 新续跑 init 到达：清完成推断定时器（引擎还在跑，尚未完成）；
    // 续跑真的发生 = Stop hook 机制仍在工作，复位故障记账。
    clearTimeout(this.goalCompletionTimer);
    this.goalCompletionTimer = undefined;
    this.goalHookBroken = false;
    // 续跑真的发生 = 机制仍在工作：blocked 标签作废、回到 active；暂停意图仍优先
    //（暂停期的续跑会走下面的 interrupt 掐断，不能把状态翻回 active）。
    if (!this.goalPauseRequested) {
      if (!this.goalResumedAt) this.goalResumedAt = Date.now();
    }
    // 续跑 init 到达：更新 goal 用量快照（本地累计）。
    this.goal = {
      ...this.goal,
      ...(this.goalPauseRequested ? {} : { status: 'active' as const }),
      tokensUsed: this.goalTokensAccum,
      timeUsedSeconds: this.goalTimeSeconds(),
    };
    this.emitGoalUpdate();
    if (this.goalPauseRequested) {
      this.goalInterruptCount++;
      if (this.goalInterruptCount >= 3) {
        // 防死循环：连续 3 次 interrupt 仍自起 → 升级 clear goal + 系统公告。
        log.warn('engine.claude', 'goal pause interrupt loop — escalating to clear', { count: this.goalInterruptCount });
        this.goalEscalationObjective = this.goal.objective;
        this.clearedGoalObjective = this.goal.objective;
        this.goal = null;
        this.goalAccumMs = 0;
        this.goalResumedAt = 0;
        this.goalPauseRequested = false;
        this.goalInterruptCount = 0;
        this.emitGoalUpdate();
        this.emit({
          type: 'system.notice',
          turnId: -1,
          text: L(
            '⚠ 暂停无法生效，已自动清空目标（引擎 Stop hook 持续续跑）。',
            '⚠ Pause could not take effect — goal has been cleared (engine Stop hook kept restarting).',
          ),
        });
        // 发 /goal clear 让 CLI 侧也感知（尽力而为）—— 但此刻续跑回合刚起，
        // 直接写 stdin 会与该回合交错污染（prompt() 同款互斥约定）：先 interrupt
        // 掐掉本轮，标记延迟落笔，等回合收尾、引擎空闲后由 finishTurn 补发。
        this.sendInterrupt();
        this.goalEscalationClear = true;
      } else {
        // 掐断本轮续跑回合。
        this.sendInterrupt();
      }
    }
  }

  answerPermission(requestId: string, optionId?: string | string[], note?: string): void {
    // 用户应答 = 离开等待态：恢复看门狗计时（多问流程的 back/next 分支会
    // 再次 surfaceQuestionStep → 再次 pause，净效果仍暂停；terminal 分支则恢复）。
    this.resumeTurnWatchdog();
    // AskUserQuestion 子问题卡 → 提问流记账（选项 label 或 note 原文）。
    // 待答状态以 registry 为准：已结清（回合终态/取消/dispose 已收口）的迟到作答
    // 幂等丢弃 —— 不重复 POST、答案不回退（契约 521 / QuestionRegistry 硬语义）。
    const step = this.questionSteps.get(requestId);
    if (step) {
      if (this.questions.get(requestId)?.status !== 'pending') return;
      this.answerQuestionStep(step, optionId, note);
      return;
    }
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) return;
    this.pendingPermissions.delete(requestId);
    // optionId 语义：allow_once/allow_always → allow；其余/undefined → deny。
    // deny 附 note（计划批注驳回）→ 原文作 deny message 喂回模型 —— 等同
    // Claude Code 原生「拒绝并附反馈」，模型在回合内直接按反馈修订。
    const allow = optionId === 'allow' || optionId === 'allow_once' || optionId === 'allow_always';
    pending.resolve(
      allow
        ? { behavior: 'allow', updatedInput: pending.input }
        : {
            behavior: 'deny',
            message:
              note?.trim() ||
              (optionId === undefined ? L('用户取消', 'User cancelled') : L('用户拒绝', 'User rejected')),
          },
    );
    this.emit({ type: 'permission.resolved', requestId, optionId, note: note?.trim() });
    // 无论回合是否已收尾都要把状态从 awaiting 拉回来 —— 只认 promptActive
    // 会在 CLI 已先发 result 收尾（AskUserQuestion 等交互工具）时永久卡「等待操作」。
    this.emitStatusAfterAnswer();
  }

  /** 用户应答权限/提问后回落会话状态：回合在跑（含注入回合）回 running，否则 idle。 */
  private emitStatusAfterAnswer(): void {
    if (this.promptActive || this.injectedTurnActive) {
      this.emit({ type: 'session.status', status: 'running' });
    } else if (!this.disposed) {
      this.emit({ type: 'session.status', status: 'idle' });
    }
  }

  // ------------------------------------------------------- stream parsing

  private onStdout(chunk: string): void {
    this.stdoutReader.push(chunk);
  }

  /** 公开 stdout 行入口：真实 spawn 与回放/测试共用同一解析器（不另造第二套语义）。 */
  ingestStreamLine(line: string): void {
    this.handleLine(line);
  }

  private handleLine(line: string): void {
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line) as Record<string, unknown>;
    } catch {
      // 非 JSON（banner/日志）忽略；以 { 开头却解不动 = 畸形帧，留账。
      if (line.startsWith('{')) compatAudit.record('claude', 'parse-error', 'stdout-malformed-json', line);
      return;
    }
    // 用户停止或看门狗已升级为杀树：killEngineTree 是异步派单，exit 到达前仍可能有已排队
    // 的 task_notification / result。不可再让旧代事件收尾回合或开启注入回合；否则
    // 可能在 child 真正退出前放行新 prompt，随后旧 exit 会错收新回合。
    if (this.stopKilling || this.watchdogKilling) return;
    // 协议活性：任何成功解析的事件都重置回合看门狗（含 control_response 回执）。
    this.lastActivityAt = Date.now();
    this.armTurnWatchdog();
    const type = String(ev.type ?? '');
    // 在途 LLM 请求清零：只认**响应进度帧**。system 帧一律不清 —— 重试退避期的
    // `system/api_error` 若清零，退避静默 >15s 就会让兜底误收尾（2026-09-26
    // 真机实证：1dc760a8 火灾前 4 条 api_error，每次到达都在推迟火灾）。
    // 请求成功 → 首个响应帧（stream_event/assistant）清零；最终失败 → result 清零。
    if (type === 'stream_event' || type === 'assistant' || type === 'user' || type === 'result') {
      this.requestInFlight = false;
      // 成功响应进度帧到达 = 上一段 api_error 重试退避结束；连续计数清零。
      this.consecutiveApiErrors = 0;
    }
    switch (type) {
      case 'system':
        this.handleSystem(ev);
        return;
      // 排队命令命运帧（`msg_lifecycle_v1`）：本端用它判定 steer 是否真被当前回合消费。
      // 上游把它列为**顶层 type**（探针实测 2.1.287：`{"type":"command_lifecycle",
      // "command_uuid":…,"state":"queued|started|completed|cancelled|discarded|refused"}`）。
      // 兼容 `system/command_lifecycle` 信封：上游同一语义在别处曾用 system 子类型承载，
      // 两种都收，避免信封形态差异把确认锚点整条吞掉（吞掉的后果是 steer 永远等 60s 超时）。
      case 'command_lifecycle':
        this.handleCommandLifecycle(ev);
        return;
      // 引擎权威 goal 状态（2.1.296 顶层 `active_goal`）：value 非空 = 引擎侧 goal
      // 仍活跃（iterations / tokens_at_start / last_reason 均为引擎事实），null =
      // 已达成或被清除。首帧到达后关闭本地完成推断（见 goalAuthority）。
      case 'active_goal':
        this.handleActiveGoal(ev);
        return;
      case 'workflow_agent':
        this.handleWorkflowAgent(ev);
        return;
      // 工具执行进度（2.1.296 顶层 `tool_progress`）：`elapsed_time_seconds` 是引擎自报
      // 的当前执行时长，`subagent_retry` 是子代理模型调用的重试状态。只做「进行中卡面
      // 的被动元数据」，绝不改状态、绝不为未知 id 建卡（见 handler 注释）。
      case 'tool_progress':
        this.handleToolProgress(ev);
        return;
      // 一批工具调用的一行模型摘要（顶层 `tool_use_summary`）：挂在
      // `preceding_tool_use_ids` 命中的最后一条工具卡上，供折叠组头展示。
      case 'tool_use_summary':
        this.handleToolUseSummary(ev);
        return;
      case 'stream_event':
        this.handleStreamEvent(ev.event as Record<string, unknown> | undefined, str(ev.parent_tool_use_id) || undefined);
        return;
      case 'assistant':
      case 'user':
        // Monitor 事件通道：排队 user 消息（monitorEvent / <task-notification>）
        // 只更新监控卡事件尾部，不当作普通用户消息/回合输入。
        if (type === 'user' && this.handleMonitorUserEvent(ev)) return;
        // parent_tool_use_id 非空 = 子代理（Task）转发的消息，工具标题加前缀区分。
          this.handleMessage(type, ev.message as Record<string, unknown> | undefined, str(ev.parent_tool_use_id), ev.tool_use_result);
        return;
      // 引擎撤回一条在途 control_request（权限/提问卡）：必须收卡，否则 UI 永远挂着。
      // 上游语义：control_cancel_request 按 request_id 撤回；被撤回的请求不应再回
      // control_response（引擎已不再等待）。
      case 'control_cancel_request':
        this.handleControlCancelRequest(ev);
        return;
      // /clear、plan-mode exit 带清空、fresh-session、onboarding：CLI 换了一个新会话 id。
      // 协议明确要求消费端「mount a fresh transcript under new_conversation_id and
      // reset any cached session title」；本适配器负责更新会话号与清本地回合态，
      // 消息库的清空由上层消费 session.meta 的 engineSessionId 变更（见交付说明）。
      case 'conversation_reset':
        this.handleConversationReset(ev);
        return;
      case 'control_request':
        this.handleControlRequest(ev);
        return;
      case 'control_response':
          this.handleControlResponse(ev);
          return;
      case 'result':
        this.handleResult(ev);
        return;
      default:
        compatAudit.record('claude', 'unknown-event', `type:${type}`, ev);
        return;
    }
  }

  /** 排队命令命运帧（`msg_lifecycle_v1`）→ steer 确认。
   *
   *  只认本端**投过**的 uuid（`pendingSteerUuids`）：同一通道也会承载引擎自排的命令
   *  （cron 触发、自动续跑、task 通知），把它们当成本端 steer 的确认会张冠李戴。
   *
   *  状态语义（上游 schema 原文 + 本机探针实测）：
   *   · `queued`    —— 进入命令队列（仅记账，不确认）。
   *   · `started`   —— **被回合消费**（`when it drains into a turn`）＝ 确认锚点。
   *     工具执行中投的 steer 在**下一工具边界** started（实测：工具 sleep 25 结束处，
   *     紧随其 tool_result），此刻模型下一条请求就会带上它 ⇒ 发 `steer.confirmed`。
   *   · `completed` —— 消费它的**那个回合**收尾了。**不是确认锚点**，且上游明载
   *     「Known gap: folds consumed by turns ending via max_turns / hook_stopped /
   *     tool_deferred / background_requested report 'completed' even though their
   *     content may only be answered on continuation/resume」—— 即 `completed`
   *     并不保证内容已被模型看到。故**未见过 started 的 completed 绝不发确认**
   *     （那会是假确认），只清账并让 `SessionManager` 的 60s 兜底走如实的
   *     `steer-unconfirmed` 回显。
   *   · `cancelled` —— 被撤。上游明载它覆盖「consumed into a turn that was aborted
   *     (interrupt) or died on a hard failure」⇒ **`started → cancelled` 是合法序列**
   *     （对抗评审 D1）：已确认过的 steer 若随后被撤，说明那条输入其实没进模型，
   *     必须**撤销**先前「已送达」的宣称，而不是静默吞掉。
   *   · `discarded` / `refused` —— 会话结束丢弃 / 被接收侧策略拒收（未进队列）。同 cancelled。
   *
   *  ⚠ **started 之后不得立即删台账**（D1）：`started` 非终态，删了后续 `cancelled`
   *  会撞上「非本端 uuid」早退而无声丢弃，确认变成**不可撤回**的谎言。故台账条目
   *  保留 `confirmed` 位直到**终态**（completed/cancelled/discarded/refused）才清。 */
  private handleCommandLifecycle(ev: Record<string, unknown>): void {
    // 会话号捕获（顶层信封不走 handleSystem，见 handleLine 的 case 注释）：
    // 与其它帧同口径，缺了它会让「首个帧恰是命运帧」时漏掉会话号回填。
    this.captureSession(ev.session_id);
    const uuid = str(ev.command_uuid);
    const state = String(ev.state ?? '');
    if (!uuid || !state) return;
    const entry = this.pendingSteerUuids.get(uuid);
    // 非本端投递的命令（引擎自排）：只记日志，绝不冒充确认。
    if (!entry) return;
    const { messageId } = entry;
    switch (state) {
      case 'started': {
        // 确认锚点：此刻起模型的下一次请求必然带上这条输入。
        // **台账保留**（只翻 confirmed 位）—— 等终态帧来清（见方法头 D1 注释）。
        // 幂等：同一 uuid 的重复 started（重连重放/上游重发）不得二次确认 ——
        // 渲染层据此把队列项移出并回显，重复帧会造重复回显。
        if (entry.confirmed) return;
        entry.confirmed = true;
        // 撤回请求在途时引擎说已 started ⇒ 已进入当前回合，撤回失败。立即兑现
        // 等待器（'consumed'），不让用户干等 control_response / 命运帧超时；
        // 之后若回执 cancelled:false 到达，记录已不在，自然忽略。
        if (entry.cancelPending) this.settleSteerCancel(uuid, 'consumed');
        // turnId 归属（对抗评审 D3）：本端仍在跑回合（promptActive）⇒ 确认属于当前
        // 回合，按当前号归属；否则 = 纯文本竞态（result 已收尾、引擎正要另起回合答它），
        // 此刻 this.turnId 还是**上一个**回合 —— 发 0 哨兵让渲染层的 fold 回填按
        // 实际承载它的那个回合归属（messageFold 只回填 -1/0，写死旧号不会被纠正）。
        const turnId = this.promptActive ? this.turnId : 0;
        this.emit({ type: 'steer.confirmed', turnId, messageId });
        log.info('engine.claude', 'steer consumed by the running turn', { messageId, uuid, turnId });
        return;
      }
      case 'cancelled':
      case 'discarded':
      case 'refused':
        this.pendingSteerUuids.delete(uuid);
        compatAudit.record('claude', 'rejected-method', 'steer:command_lifecycle', `state=${state}`);
        if (entry.confirmed) {
          // **撤销已发出的确认**（D1）：先前已告诉用户「已送达」（渲染层据此把队列项
          // 移出并画了气泡），此刻引擎明说这条被撤/随中止回合死掉 = 模型没看到。
          // 无法收回已画的气泡（消息仍在对话流里），故如实公告 + 留审计，绝不静默。
          log.warn('engine.claude', 'steer confirmed earlier was revoked by engine', { messageId, uuid, state });
          this.emit({
            type: 'system.notice',
            turnId: -1,
            text: L(
              '已注入的引导随后被引擎撤销（回合被中止或命令被取消），模型可能没有看到这条输入',
              'A steer that was already injected was later revoked by the engine (turn aborted or command cancelled) — the model may not have seen it',
            ),
          });
        } else {
          log.warn('engine.claude', 'steer never reached the model', { messageId, uuid, state });
          if (entry.cancelPending) {
            // 用户主动撤回在途：命运帧 cancelled 正是**撤回成功**路径（prewait
            // 窗口或 cancelled:false 后的判决）。此时再发「未送达…请重新发送」
            // 会误导用户重发一条刚刚撤回成功的内容，故只发 steer.cancelled。
            log.info('engine.claude', 'steer cancellation confirmed by command_lifecycle', {
              messageId,
              uuid,
              state,
            });
          } else {
            // **未确认即被撤**：引擎在 t≈0 就明说这条不会进模型，但本端对
            // `SessionManager` 只有「确认 / 60s 超时兜底」两条路 —— 那条兜底会照常
            // 回显 user.echo，渲染层据此把队列项移出（chatStore 的 user.echo 分支），
            // 于是这段文字**既没送达、也不在队列里**（对抗评审 D2 点名的静默丢失）。
            // 故除对话流公告外，还发 `steer.cancelled`（渲染层清 steering、保留队列项，
            // 让用户可重试/继续排队），避免这段输入彻底消失。
            this.emit({
              type: 'system.notice',
              turnId: -1,
              text: L(
                '这条引导未送达引擎（命令被取消或被拒），模型没有看到它，请重新发送',
                'This steer was not delivered (the command was cancelled or refused) — the model never saw it; please send it again',
              ),
            });
          }
          // 「引导中可撤回」的可观测面：未确认的条目被引擎撤销 ⇒ 通知渲染层清掉
          // steering 标记、**保留队列项在原位置**（之后按普通排队项派发）。与
          // `cancelSteer` 返回 'cancelled' 的显式转发（reason:'user'）幂等；
          // 引擎自行撤销（interrupt / 会话收尾丢弃）时这是唯一通知。
          this.emit({ type: 'steer.cancelled', messageId, reason: entry.cancelPending ? 'user' : 'engine' });
          // 撤回请求在途（cancelled:false 后的命运帧窗口）→ 命运帧给出权威判决。
          if (entry.cancelPending) this.settleSteerCancel(uuid, 'cancelled');
        }
        return;
      case 'completed':
        // 终态清账。**仅在已见过 started 时才算确认**（D2）：未见过 started 的
        // completed 按上游「Known gap」可能根本没被模型看到 —— 不冒充已送达，
        // 交给 SessionManager 的 60s 兜底如实回显 + 记 steer-unconfirmed。
        this.pendingSteerUuids.delete(uuid);
        // 撤回请求在途：命令已终态 ⇒ 无法再撤回（没有命运帧会再来）。按「已被消费/
        // 已不可撤回」收口，避免调用方一直等到超时。
        if (entry.cancelPending) this.settleSteerCancel(uuid, 'consumed');
        if (entry.confirmed) {
          log.info('engine.claude', 'steer turn completed', { messageId, uuid });
        } else {
          log.warn('engine.claude', 'steer completed without a started frame — not confirming (content may be unanswered)', {
            messageId,
            uuid,
          });
        }
        return;
      default:
        // queued 及其它未知态：不确认（等待 started / 终态）。
        return;
    }
  }

  /** 用户中止回合：未消费的 steer 在唯一 `turn.ended` 前逐条结算（契约 504）。
   *
   *  只结算**未确认**条目：已 started 的条目内容可能已进模型，撤销由引擎随后回的
   *  `command_lifecycle{cancelled}` 承担（那里会公告并给出 `steer.cancelled`）。
   *  已删除的 uuid 会让那条迟到命运帧走「非本端投递」早退 —— 不会双发。 */
  private cancelUnconsumedSteers(): void {
    for (const [uuid, entry] of [...this.pendingSteerUuids]) {
      if (entry.confirmed) continue;
      this.pendingSteerUuids.delete(uuid);
      // 撤回 waiter 在途：回合中止即命令已不可撤回，先兑现等待器（事件只发一条）。
      if (entry.cancelPending) this.settleSteerCancel(uuid, 'cancelled');
      this.emit({ type: 'steer.cancelled', messageId: entry.messageId, reason: 'engine' });
      log.info('engine.claude', 'steer cancelled by aborted turn', { messageId: entry.messageId, uuid });
    }
  }

  /** 原生回合内插话（steer）—— 把第二条 user 消息写进 stream-json stdin。
   *
   *  **与 prompt() 的关键差异**：不碰 `promptActive` / `engineStdinBusy`，不建回合、
   *  不 await 回合收尾。steer 属于**当前**回合：它消费在当前回合的工具边界，
   *  若按 prompt 的互斥走会直接抛「回合进行中」或被排到回合之后（那就退化成排队了）。
   *
   *  协议面（本机 2.1.287 探针 scripts/probe-claude-steer.mjs 实测）：
   *   · 上行 user 消息带 `uuid` ⇒ CLI 发 `command_lifecycle` 命运帧（不带 uuid 则
   *     一条都不发 —— 上游明写 `Commands enqueued without a uuid emit no lifecycle
   *     events`），故 uuid 是确认锚点的**必要条件**，必须随消息下发。
   *   · 工具执行中投递 → 同回合内 `started` → 单条 result（真插话，本路径的正例）。
   *   · 纯文本回合（无工具）投递 → 首回合 result 先到，随后 `started` + **新 init**
   *     = 引擎**另起一个回合**答它（上游文档明载的例外；探针实测帧序：
   *     `result` → `command_lifecycle:started` → `system/init`）。本端把这条 init
   *     按既有的「注入回合」语义吸收（`beginInjectedTurn`：独立时间线段、正文可见），
   *     故内容不丢、观感正常，只是**不在**用户点引导的那个回合里答。
   *     **刻意不在这里发 `interrupt{cancel_queued:true}` 去撤它**：写入时刻无法预知
   *     它会折进在飞回合还是另起回合，而 `cancel_queued` 是「扫掉当前队列里的一切」，
   *     事后补发会连坐用户刚发的新提问。代价仅是「多一条回复」，远小于误杀。
   *     （用户主动**停止**时的连带撤销另走 `sendInterrupt` 的 cancel_queued，那里
   *     用户意图明确且无新提问风险 —— 见 D3。）
   *
   *  返回 true = 已写进 CLI 命令队列（**不代表模型已看到** —— 后者由
   *  `steer.confirmed` 事件承载，`steerConfirmable = true`）。 */
  async steer(text: string, attachments?: string[], messageId?: string): Promise<boolean> {
    if (this.disposed) return false;
    if (!this.child) return false;
    // 无在途回合：没有可注入的对象。返回 false 让 SessionManager 走排队降级
    // （渲染层把队列项留在原地，等回合结束后正常派发）——比在这里凭空起一个
    // 无主回合干净（对齐 codex「无 activeTurnId 即 false」的口径）。
    if (!this.promptActive && !this.injectedTurnActive) return false;
    // 旧 CLI 无命运帧能力：投出去也拿不到 `started` 确认，只能靠 60s 超时兜底
    // 冒充已送达。既然「确认」正是本次对接的价值，无此能力时如实返回 false，
    // 让调用方走既有 FIFO 排队降级（如实提示「本轮结束后自动发送」）。
    if (!this.engineCapabilities.has('msg_lifecycle_v1')) return false;
    const uuid = randomUUID();
    if (messageId) {
      this.pendingSteerUuids.set(uuid, { messageId, confirmed: false });
      // 上界（对齐 opencode 的 MAX_PENDING_STEER_ACKS）：引擎既不消费也不发终态的
      // 病态/老版本情形下，台账不得无界增长。超限丢**最旧**（Map 保持插入序）——
      // 只影响「迟迟不确认」的老 steer，被丢的那条仍由 SessionManager 的 60s 兜底
      // 回显 + steer-unconfirmed 审计收口，消息不丢。
      while (this.pendingSteerUuids.size > MAX_PENDING_STEER_UUIDS) {
        const oldest = this.pendingSteerUuids.keys().next().value;
        if (oldest === undefined) break;
        this.pendingSteerUuids.delete(oldest);
      }
    }
    // `send()` 的返回值**必须消费**：写入失败（管道已断/进程刚死）时如实返回 false，
    // 并撤回台账 —— 否则会谎报「已注入」（渲染层把队列项留在「引导中」，实际什么都没发）
    // 且留下一条永不兑现的待确认项（对抗评审实证：旧实现对抛错的 stdin.write 报 true）。
    const written = this.send({
      type: 'user',
      message: { role: 'user', content: this.buildUserContent(text, attachments) },
      uuid,
    });
    if (!written) {
      if (messageId) this.pendingSteerUuids.delete(uuid);
      log.warn('engine.claude', 'steer write failed — engine stdin unavailable', { messageId, uuid });
      return false;
    }
    log.info('engine.claude', 'steer injected into the in-flight turn', {
      messageId,
      uuid,
      turnId: this.turnId,
      injectedTurn: this.injectedTurnActive,
    });
    return true;
  }

  /** steer 返回 true 后引擎会异步 emit `steer.confirmed`（见 handleCommandLifecycle）。 */
  readonly steerConfirmable = true;

  // ------------------------------------------------- 撤回引导（cancel steer）

  /** 撤回一条**已被引擎受理、尚未被当前回合消费**的 steer（「引导中」撤回）。
   *
   *  协议面：`control_request{subtype:'cancel_async_message', message_uuid}`，
   *  回执 `control_response.response.cancelled:boolean`。**只对排队未 started 的
   *  命令有效** —— 已折入回合/已 started 后引擎回 `false`。
   *
   *  ⚠ **绝不用 `interrupt{cancel_queued:true}` 代替**：那是「中止当前回合并扫掉
   *  队列里的一切」，用户只想撤一条引导，不能连坐整个回合（以及别的排队项）。
   *
   *  返回值语义（见 `SteerCancelResult`）：
   *   · `'cancelled'`   —— 引擎确认撤销；台账已删，并 emit `steer.cancelled(reason:'user')`；
   *   · `'consumed'`    —— 已 started（进入当前回合）、引擎回 `cancelled:false` 后命运帧
   *                        判 started，或本端已无该条登记（已过终态/从未投递）——
   *                        **无法撤回**；台账在需要时保留（确认/回显仍按原链路收口）；
   *   · `'unsupported'` —— 该引擎没有撤回通道（本适配器恒不返回，保留给跨引擎契约）；
   *   · `'unknown'`     —— 协议错误/超时，无法判定（不假装成功）。
   */
  async cancelSteer(messageId: string): Promise<SteerCancelResult> {
    if (this.disposed) return 'unknown';
    // 按 messageId 反查 uuid（渲染层队列项 id 与 uuid 一一对应）。
    let uuid: string | undefined;
    let entry: { messageId: string; confirmed: boolean; cancelPending?: boolean } | undefined;
    for (const [u, e] of this.pendingSteerUuids) {
      if (e.messageId === messageId) {
        uuid = u;
        entry = e;
        break;
      }
    }
    if (!uuid || !entry) {
      // 无登记 = 已过终态（completed/cancelled 清账）或从未投递 —— 两种情形都**无法
      // 再撤回**。如实报 'consumed'（渲染层据此提示「已进入当前回合，无法撤回」），
      // 不谎报 'cancelled'、也不静默成功。刻意不用 'unsupported'：该值的语义是
      // 「引擎没有撤回通道」，而本引擎有（能力位 steerCancel=true）。
      log.warn('engine.claude', 'cancelSteer: no pending steer registered for messageId', { messageId });
      return 'consumed';
    }
    // const 别名：闭包（定时器）里使用 `let` 会被 TS 放宽回 `string | undefined`。
    const steerUuid = uuid;
    if (entry.confirmed) {
      // 已见过 started = 已进入当前回合（模型的下一次请求会带上它），撤回已无意义。
      log.info('engine.claude', 'cancelSteer: steer already consumed by the running turn', { messageId, uuid: steerUuid });
      return 'consumed';
    }
    // 双击幂等：同一 uuid 已有在途撤回请求 → 复用同一条 promise，不重复下发。
    const inFlight = this.pendingSteerCancels.get(steerUuid);
    if (inFlight) return inFlight.promise;
    if (!this.child) {
      log.warn('engine.claude', 'cancelSteer: engine stdin unavailable', { messageId, uuid: steerUuid });
      return 'unknown';
    }
    const requestId = `csc-${randomUUID().slice(0, 8)}`;
    let resolveFn!: (result: SteerCancelResult) => void;
    const promise = new Promise<SteerCancelResult>((resolve) => {
      resolveFn = resolve;
    });
    const rec: PendingSteerCancel = {
      messageId,
      uuid: steerUuid,
      requestId,
      resolve: resolveFn,
      promise,
      phase: 'response',
      timer: undefined,
    };
    // prewait 标记：**发请求前**置位。若 `command_lifecycle{started|cancelled}` 先于
    // control_response 到达，handleCommandLifecycle 据此立即兑现等待器，不必干等超时。
    entry.cancelPending = true;
    this.pendingSteerCancels.set(steerUuid, rec);
    rec.timer = setTimeout(() => {
      log.warn('engine.claude', 'cancelSteer: no control_response — result unknown', {
        messageId,
        uuid: steerUuid,
        requestId,
      });
      // 保留 pendingSteerUuids 台账（后续命运帧仍可能到达并走 handleCommandLifecycle），
      // 只收口等待器 —— UI 不能永远转圈。
      this.settleSteerCancel(steerUuid, 'unknown');
    }, STEER_CANCEL_RESPONSE_TIMEOUT_MS);
    const written = this.send({
      type: 'control_request',
      request_id: requestId,
      request: { subtype: 'cancel_async_message', message_uuid: steerUuid },
    });
    if (!written) {
      log.warn('engine.claude', 'cancelSteer: write failed — engine stdin unavailable', { messageId, uuid: steerUuid });
      this.settleSteerCancel(steerUuid, 'unknown');
    }
    return promise;
  }

  /** 兑现一条在途撤回请求（幂等）：清定时器与 prewait 标记、resolve 等待器。
   *  **不删 `pendingSteerUuids` 条目** —— 条目寿命由命运帧/终态帧统一收口；
   *  撤回成功路径由 `handleSteerCancelResponse` 显式删除。 */
  private settleSteerCancel(uuid: string, result: SteerCancelResult): void {
    const rec = this.pendingSteerCancels.get(uuid);
    if (!rec) return;
    this.pendingSteerCancels.delete(uuid);
    if (rec.timer) clearTimeout(rec.timer);
    rec.timer = undefined;
    const entry = this.pendingSteerUuids.get(uuid);
    if (entry) entry.cancelPending = false;
    rec.resolve(result);
  }

  /** `control_response`（csc-*）：`{cancelled:boolean}` 判定撤回结果。
   *
   *  · true  → 引擎已把命令移出队列：删台账 + `steer.cancelled(reason:'user')`；
   *  · false → 命令已不在队列（多半刚被 started 消费）。台账已 confirmed 或已清，
   *            直接 `'consumed'`；否则转入命运帧窗口等 started/cancelled 定案；
   *  · 其它/畸形 → `'unknown'`（不猜、不假装成功）。 */
  private handleSteerCancelResponse(requestId: string, response: Record<string, unknown> | undefined): void {
    const rec = [...this.pendingSteerCancels.values()].find((r) => r.requestId === requestId);
    // 已由命运帧先兑现（prewait 窗口）或会话代际更替：迟到回执忽略。
    if (!rec) return;
    const uuid = rec.uuid;
    const payload = (response?.response ?? {}) as Record<string, unknown>;
    // 容错两种信封：`{response:{cancelled}}`（与 interrupt 回执同构）与顶层 `{cancelled}`。
    const rawCancelled = payload.cancelled ?? response?.cancelled;
    const cancelled = typeof rawCancelled === 'boolean' ? rawCancelled : undefined;
    if (cancelled === undefined) {
      compatAudit.record('claude', 'protocol-mismatch', 'cancel_async_message', response ?? {});
      log.warn('engine.claude', 'cancelSteer: response carries no cancelled flag', { messageId: rec.messageId, requestId });
      this.settleSteerCancel(uuid, 'unknown');
      return;
    }
    if (cancelled) {
      this.pendingSteerUuids.delete(uuid);
      this.emit({ type: 'steer.cancelled', messageId: rec.messageId, reason: 'user' });
      log.info('engine.claude', 'steer cancelled by user', { messageId: rec.messageId, uuid });
      this.settleSteerCancel(uuid, 'cancelled');
      return;
    }
    // cancelled:false = 命令已不在队列（通常是被 started 消费）。
    const entry = this.pendingSteerUuids.get(uuid);
    if (!entry || entry.confirmed) {
      log.info('engine.claude', 'cancelSteer: command already left the queue', {
        messageId: rec.messageId,
        uuid,
        confirmed: !!entry?.confirmed,
      });
      this.settleSteerCancel(uuid, 'consumed');
      return;
    }
    // 命运帧窗口：引擎没给原因，等 command_lifecycle 的 started（consumed）/
    // cancelled（cancelled）判决。超时 'unknown' 且保留台账（后续事件仍会收口）。
    rec.phase = 'lifecycle';
    if (rec.timer) clearTimeout(rec.timer);
    rec.timer = setTimeout(() => {
      log.warn('engine.claude', 'cancelSteer: no command_lifecycle verdict — result unknown', {
        messageId: rec.messageId,
        uuid,
      });
      this.settleSteerCancel(uuid, 'unknown');
    }, STEER_CANCEL_LIFECYCLE_TIMEOUT_MS);
  }

  /** 会话代际更替 / reset / dispose：在途撤回请求全部作废（旧进程不会再有回执），
   *  以 `'unknown'` 兑现等待器 —— 绝不让 UI 的撤回按钮永远转圈。 */
  private clearPendingSteerCancels(): void {
    for (const uuid of [...this.pendingSteerCancels.keys()]) this.settleSteerCancel(uuid, 'unknown');
  }

  // ------------------------------------------------- tool progress / summary

  /** `tool_progress` → 进行中卡面的 elapsed / 子代理重试微标。
   *
   *  上游 schema（2.1.296 二进制）：
   *  `{type, tool_use_id, tool_name, parent_tool_use_id|null, elapsed_time_seconds:int,
   *    task_id?, heartbeat?, subagent_type?, subagent_retry?{agent_id, attempt,
   *    max_retries, retry_delay_ms, error_status, error_category}}`
   *
   *  三条纪律：
   *  ① **未知 id 一律丢弃** —— `tool.upsert` 对未知 toolCallId 会在 fold 里新建一张
   *     pending 卡（标题=UUID、永久转圈），这比没有进度糟得多；
   *  ② **不改 status / title** —— 进度帧只有 elapsed，状态仍由 tool_use/tool_result 决定；
   *  ③ **同值不重绘** —— `heartbeat` 与重复帧只喂活性（handleLine 已刷新 lastActivityAt），
   *     不产生新 UI 帧（长工具里每秒一条重复 upsert 会让消息库反复落盘）。
   *
   *  路由：`parent_tool_use_id` 非空 = 子代理内部工具，elapsed 不属于父卡（父卡的
   *  耗时语义是子代理整体），只把 `subagent_retry` 投到父卡；主线程工具才更新 elapsed。 */
  private handleToolProgress(ev: Record<string, unknown>): void {
    const toolUseId = str(ev.tool_use_id);
    const parentId = str(ev.parent_tool_use_id);
    const retryRaw = ev.subagent_retry as Record<string, unknown> | undefined;
    const retry =
      retryRaw && typeof retryRaw === 'object'
        ? {
            attempt: num(retryRaw.attempt) ?? 0,
            maxRetries: num(retryRaw.max_retries) ?? 0,
            ...(num(retryRaw.retry_delay_ms) !== undefined ? { delayMs: num(retryRaw.retry_delay_ms) } : {}),
          }
        : undefined;

    // 子代理内部工具：只投重试微标（elapsed 是内部某次工具调用的，不是父卡的）。
    if (parentId) {
      if (retry) {
        if (this.subagentCards.has(parentId)) this.emitToolRetry(parentId, retry);
      } else {
        this.clearToolRetry(parentId);
      }
      return;
    }
    if (!toolUseId) return;
    // 未知 / 已结束的工具：丢弃（见纪律①；toolCallSeen 在 tool_result 出账）。
    // 后台任务例外：`prompt()` 起点会清空 toolCallSeen，但后台 Bash/Agent 仍在新回合里
    // 跑（账本 bgTaskToolUses 持有到终态），它们的进度必须继续更新。
    if (!this.toolCallSeen.has(toolUseId) && !this.bgTaskToolUses.has(toolUseId)) {
      // 子代理卡本身的重试（无 parent 但有 retry）：仍可投到自己的卡上；恢复帧同理清掉。
      if (retry) {
        if (this.subagentCards.has(toolUseId)) this.emitToolRetry(toolUseId, retry);
      } else if (this.subagentCards.has(toolUseId)) {
        this.clearToolRetry(toolUseId);
      }
      return;
    }

    const seconds = num(ev.elapsed_time_seconds);
    // Sanity 上限（24h）：畸形/溢出帧不该把卡面撑成天文数字；超限视同缺席。
    const elapsedSec =
      seconds != null && Number.isFinite(seconds) && seconds >= 0 && seconds <= 86_400
        ? Math.floor(seconds)
        : undefined;
    const prev = this.toolProgressSeen.get(toolUseId);
    // 用「不等」而不是「差 ≥1」：引擎重发更小值（计数器回退/换代）时也要纠正显示，
    // 否则卡面会永远停在旧读数上；同值（heartbeat / 重复帧）仍然不重绘。
    const elapsedChanged = elapsedSec !== undefined && elapsedSec !== prev;
    if (elapsedChanged) this.toolProgressSeen.set(toolUseId, elapsedSec);
    // 本帧不带 subagent_retry = 重试已恢复：显式写 `retry: undefined` 清键
    //（内容浅合并不会自动移除旧键，否则徽标会挂到任务结束）。
    const clearedRetry = retry ? false : this.retryToolUses.delete(toolUseId);
    if (retry) this.retryToolUses.add(toolUseId);
    if (!elapsedChanged && !retry && !clearedRetry) return;
    // 后台卡标记：outputDuration 只对未带 background 的过程帧推进调用边界
    //（后台任务不阻塞下一次 LLM 调用；漏标会把下一段输出时长算短、Rate 虚高）。
    const isBg = this.bgTaskToolUses.has(toolUseId) || this.bgSniffedToolUses.has(toolUseId);
    const card = buildToolCard({
      turnId: this.turnId,
      toolCallId: toolUseId,
      content: {
        ...(elapsedChanged ? { elapsedMs: elapsedSec * 1000 } : {}),
        ...(retry ? { retry } : {}),
        ...(clearedRetry ? { retry: undefined } : {}),
        ...(isBg ? { background: true } : {}),
      },
    });
    if (card) this.emit(card);
  }

  /** 子代理重试微标：中性呈现（重试 ≠ 失败，不借用错误色）。 */
  private emitToolRetry(toolCallId: string, retry: NonNullable<ToolCallContent['retry']>): void {
    this.retryToolUses.add(toolCallId);
    const isBg = this.bgTaskToolUses.has(toolCallId) || this.bgSniffedToolUses.has(toolCallId);
    const card = buildToolCard({
      turnId: this.turnId,
      toolCallId,
      content: buildToolContent({ retry, ...(isBg ? { background: true } : {}) }),
    });
    if (card) this.emit(card);
  }

  /** 重试已恢复：显式清掉卡上的 retry 键（content 浅合并不移除缺键）。 */
  private clearToolRetry(toolCallId: string): void {
    if (!this.retryToolUses.delete(toolCallId)) return;
    const isBg = this.bgTaskToolUses.has(toolCallId) || this.bgSniffedToolUses.has(toolCallId);
    const card = buildToolCard({
      turnId: this.turnId,
      toolCallId,
      content: { retry: undefined, ...(isBg ? { background: true } : {}) },
    });
    if (card) this.emit(card);
  }

  /** `tool_use_summary` → 一批工具调用的一行模型摘要，挂到命中集合的**最后一条**卡上。
   *
   *  上游 schema：`{type, summary, preceding_tool_use_ids[], uuid, session_id, timestamp?}`。
   *  - 只认本代**真发过卡**的 id（`emittedToolIds`）：对未知 id 发 upsert 会造卡；
   *  - 同一 (id, summary) 只消费一次（引擎重发不叠帧）；
   *  - 摘要**不覆盖** `content.text`（结果正文），只写 `groupSummary` 供折叠组头读。 */
  private handleToolUseSummary(ev: Record<string, unknown>): void {
    const summary = str(ev.summary)?.trim();
    if (!summary) return;
    const ids = Array.isArray(ev.preceding_tool_use_ids)
      ? (ev.preceding_tool_use_ids as unknown[]).map((v) => String(v))
      : [];
    // 从后往前取第一条本端发过卡的 id：摘要是对「这一批」的总结，挂最后一条最自然
    // （组头按组内最后一个非空 groupSummary 取值，见 @shared/turnFold）。
    let target: string | undefined;
    for (let i = ids.length - 1; i >= 0; i -= 1) {
      if (this.emittedToolIds.has(ids[i]!)) {
        target = ids[i];
        break;
      }
    }
    if (!target) return;
    const key = `${target}\u0000${summary}`;
    if (this.toolSummarySeen.has(key)) return;
    this.toolSummarySeen.add(key);
    if (this.toolSummarySeen.size > MAX_TOOL_SUMMARIES) {
      const oldest = this.toolSummarySeen.values().next().value;
      if (oldest !== undefined) this.toolSummarySeen.delete(oldest);
    }
    const card = buildToolCard({
      turnId: this.turnId,
      toolCallId: target,
      content: buildToolContent({ groupSummary: summary }),
    });
    if (card) this.emit(card);
  }

  private handleSystem(ev: Record<string, unknown>): void {
    const subtype = String(ev.subtype ?? '');
    // `system/command_lifecycle` 信封兼容（见 handleLine 的 case 注释）：同一处理点。
    // 会话号捕获**先于**分流（与下面的通用路径同口径）：命运帧同样带 session_id，
    // 在早退前吞掉它会让「本代首个帧恰是命运帧」的极窄时序漏掉会话号回填。
    this.captureSession(ev.session_id);
    if (subtype === 'command_lifecycle') {
      this.handleCommandLifecycle(ev);
      return;
    }
    // `system/active_goal` 信封兼容（上游同一语义在不同通道曾用 system 子类型承载，
    // 与 command_lifecycle 同款防御）：两种信封都收，避免权威状态整条被吞。
    if (subtype === 'active_goal') {
      this.handleActiveGoal(ev);
      return;
    }
    // 请求失败重试退避帧：2.1.296 stream-json 的线上帧是 `system/api_retry`
    // （attempt / max_retries / retry_delay_ms / error_status / error），`api_error`
    // 是旧版/REPL 内部帧 —— 两种都收，避免把旧版兼容写成死代码。
    if (subtype === 'api_retry' || subtype === 'api_error') {
      const attempt = num(ev.attempt);
      this.consecutiveApiErrors =
        attempt !== undefined && attempt > 0
          ? Math.max(this.consecutiveApiErrors + 1, attempt)
          : this.consecutiveApiErrors + 1;
      const rawErr = ev.error;
      const errText =
        typeof rawErr === 'string'
          ? rawErr
          : rawErr && typeof rawErr === 'object'
            ? String((rawErr as Record<string, unknown>).message ?? JSON.stringify(rawErr))
            : String(ev.message ?? '');
      log.warn('engine.claude', 'api retry frame', {
        subtype,
        count: this.consecutiveApiErrors,
        attempt,
        maxRetries: num(ev.max_retries),
        retryDelayMs: num(ev.retry_delay_ms),
        errorStatus: num(ev.error_status),
        error: errText.slice(0, 200),
      });
      if (!this.apiRetryNoticeSent && this.consecutiveApiErrors >= API_ERROR_NOTICE_THRESHOLD) {
        this.apiRetryNoticeSent = true;
        this.emit({
          type: 'system.notice',
          turnId: this.turnId,
          text: L('引擎连续请求失败，正在自动重试…', 'The engine is retrying after repeated request failures…'),
        });
      }
      return;
    }
    // 快速追问抢占（需 initialize 声明 rapidFollowupPreempt 才会收到；本端暂未声明，
    // 但上游/未来开关打开时不能把它当未知帧丢掉）：记下本回合被抢占，result 收尾
    // 时按 interrupted 归类，避免把「被新消息顶掉」显示成正常完成。
    if (subtype === 'turn_preempted') {
      this.preemptedTurn = true;
      log.info('engine.claude', 'turn preempted by rapid follow-up', {
        turnId: this.turnId,
        reason: String(ev.reason ?? ''),
        preemptedBy: String(ev.preempted_by_uuid ?? ''),
        preemptedCount: Array.isArray(ev.preempted_message_uuids) ? ev.preempted_message_uuids.length : 0,
      });
      return;
    }
    // 在途 LLM 请求置位：CLI 发出新请求时的单发帧（探针实测：`requesting` 只在
    // 请求开始出现，无配对结束帧 —— 结束靠 handleLine 的响应进度帧清零）。
    // 语义是「请求周期已开始、响应尚未开始」= TTFT 窗口，这段静默 lastActivityAt
    // 看不见（它只知道最后一帧在何时），兜底会把它误判成引擎消停。
    // 刻意挂在 compact 分支之外：压缩回合的请求同样在途。
    if (subtype === 'status' && ev.status === 'requesting') this.requestInFlight = true;
    if (subtype === 'init') {
      // 协议能力位（见 engineCapabilities 字段注释）：每帧覆盖，缺字段 = 空集。
      // 旧 CLI 不认这两条路径，故一律以「本帧自报」为准，绝不按版本号猜。
      this.engineCapabilities = new Set(
        (Array.isArray(ev.capabilities) ? (ev.capabilities as unknown[]) : [])
          .map((c) => String(c))
          .filter((c) => c.length > 0),
      );
      // 运行时面审计：init 是 CLI 自报的**运行时功能清单**（tools / capabilities /
      // permissionMode / cwd）。上游新增工具或能力位时这里第一时间留痕，不必等
      // 用户报「某个新功能没反应」。只记账、不改变行为（未知工具仍走通用卡）。
      this.auditInitSurface(ev);
      // 后台子代理完成通知会驱动 CLI 自起一个迷你回合汇报（2.1.220 实测：
      // task_notification 后紧跟新 init → 主线程 commentary → result）。init 只在
      // 回合首到达（启动/重连后无 prompt 不会自发 init —— _probe-init-timing.mjs
      // 实测 15s 空等零事件），故空闲期（非 prompt 回合、非内部静默命令）且已有过
      // 真实回合（turnId>0，排掉极个别版本可能的启动 init）的 init = 注入回合开始。
      if (!this.promptActive && !this.internalCommandDone && !this.injectedTurnActive && (this.turnId > 0 || this.goalCommandPending)) {
        // /goal 首回合（goalCommandPending，turnId 可能仍为 0）：认领兑现等待链，
        // 同样按注入回合开回合 —— 首回合是真实工作回合（正文流式可见）。
        this.settleGoalCommand(true);
        // goal 活跃时：idle init = goal 续跑回合开始 → 先处理 pause/防死循环逻辑，再开回合。
        // pending>0 的 init 是后台任务完成后的汇报注入回合（task_notification 驱动，
        // beginInjectedTurn 会认领 pending）—— 不是 goal 续跑：不据此复位 stop-hook
        // 故障记账（否则坏 hook 会被无关汇报回合误清，看门狗误判 complete）、
        // 也不对它做 pause 掐断（掐掉的是汇报回合，续跑暂停顺延到下一轮）。
        if (this.goal && this.bg.pending === 0) this.handleGoalContinuationInit();
        this.beginInjectedTurn();
      } else if (this.turnHeld) {
        // 挂起回合内的 init = 注入接续回合开始（其播报合并进主回合收尾、不另起
        // 回合 —— 见文件头「注入回合」段）：同样认领一个待接续结果（pending 消费）。
        this.settleBackgroundOnContinuation();
      }
      // 会话已实例化：后续重 spawn（进程死后重起）改走 --resume，
      // 否则再传同一 --session-id 会报「会话已存在」。
      this.ownSessionId = false;
      // 捕获后端实际模型全名（仅用于统计聚合，不覆写 this.modelId — 见下方注释）。
      // 只在有值时更新：个别 init 不带 model 时保留上次捕获，避免清空。
      const resolved = str(ev.model);
      if (resolved) this.resolvedModel = resolved;
      // MCP 健康回显：连接失败（mcp_servers failed）与配置无效被跳过
      //（mcp_server_errors，2.1.219+）合并发一次非致命提示。
      this.reportMcpStatus(ev.mcp_servers, ev.mcp_server_errors);
      // slash_commands 由 init 携带（每回合重发，去重交给渲染层）。
      // 过滤 TUI 专属命令（headless 下无效/有害的交互式入口，2.1.220 实测清单）：
      //   color/theme/config → 交互式设置面板；heapdump → 写诊断快照文件；
      //   team-onboarding → 交互式引导；__ 前缀 → CLI 内部命令（如 __remote-workflow）。
      // clear/model/compact/effort 等 headless 实测有效，保留。
      const TUI_ONLY = new Set(['color', 'theme', 'config', 'heapdump', 'team-onboarding']);
      const cmds = [
        ...(Array.isArray(ev.slash_commands) ? (ev.slash_commands as unknown[]) : []),
        ...(Array.isArray(ev.skills) ? (ev.skills as unknown[]) : []),
      ]
        .map((c) => String(c))
        .filter((n) => !TUI_ONLY.has(n) && !n.startsWith('__'));
      const unique = [...new Set(cmds)];
      if (unique.length) {
        this.emit({
          type: 'commands.update',
          commands: unique.map((name) => ({ name })),
        });
      }
      // 注：不用 init.model 覆写 this.modelId — init.model 是引擎解析出的
      // 后端模型全名（代理场景下可能是 minimax/kimi 等上游名），而非
      // 用户选的别名；覆写会把选择器当前值冲成列表外的陆生值。
      // 模型选择以 start() 静态下发 + setModel() 用户显选为准。
    }
    // 引擎自动压缩失败（普通回合内，compactPromptActive=false）：旧实现只在手输
    // /compact 分支处理 compact_result:failed，自动压缩失败会静默退化成「没发生压缩」。
    // 这里补一条失败卡 + 真实占用回灌；同回合只出一次（上游可能重复发 status）。
    if (!this.compactPromptActive && subtype === 'status' && ev.compact_result === 'failed') {
      if (this.autoCompactFailureTurnId !== this.turnId) {
        this.autoCompactFailureTurnId = this.turnId;
        // 未接入（第一刀只管 tool_use/tool_result 主生命周期；自动压缩卡是合成卡，单独收口）。
        const card = buildToolCard(
          {
            turnId: this.turnId,
            toolCallId: this.autoCompactCardIdFor(),
            title: L('自动压缩失败', 'Auto-compaction failed'),
            toolKind: 'compact',
            status: 'failed',
          },
          { cwd: this.opts.cwd, cleanTitle: 'execute-only' },
        );
        if (card) this.emit(card);
        const errText = String(ev.compact_error ?? '');
        const overflow = parseContextOverflowError(errText);
        if (overflow?.used !== undefined) {
          this.lastApiInputTokens = overflow.used;
          this.emit({ type: 'usage.update', used: overflow.used, size: 0 });
        }
        log.warn('engine.claude', 'auto compact failed — card settled as failed', {
          turnId: this.turnId,
          used: overflow?.used,
          max: overflow?.max,
          error: errText.slice(0, 160),
        });
      }
      return;
    }
    if (subtype === 'status' && this.compactPromptActive) {
      // /compact 回合的进度反馈：compacting → 提示一次；compact_result:failed →
      // 失败收尾（见下分支）。引擎 auto-compact 在普通回合内部发生
      // （compactPromptActive=false），其 status 一律静默，不污染正文与赛马 transcript。
      if (ev.status === 'compacting' && !this.compactStatusSeen) {
        this.compactStatusSeen = true;
        this.compactCardSettled = false;
        // 未接入（第一刀只管 tool_use/tool_result 主生命周期；手动压缩卡是合成卡，单独收口）。
        const card = buildToolCard(
          {
            turnId: this.turnId,
            toolCallId: this.compactCardIdFor(),
            title: L('正在压缩上下文…', 'Compacting context…'),
            toolKind: 'compact',
            status: 'in_progress',
          },
          { cwd: this.opts.cwd, cleanTitle: 'execute-only' },
        );
        if (card) this.emit(card);
      } else if (ev.compact_result === 'failed') {
        // 手输 /compact 失败在 stdout 上的唯一结构化信号（CLI 2.1.274 实测帧序：
        // status{compacting} → status{status:null, compact_result:'failed',
        // compact_error:'…'} → init → synthetic assistant → result{subtype:'success'}）。
        // 此前这帧被整帧吞掉，而引擎失败后照发 success result、回合正常闭合 ——
        // 卡片只能靠 finishTurn 兜底收成 canceled「未发生压缩」（语义错配），
        // 占用环也拿不到拒收文案里的真值（2026-10-01 事故：上游 400 超窗，
        // 用户连点三次压缩全部无反馈）。在此直收 failed 并回灌，finishTurn 兜底
        // 经 compactCardSettled 让位。刻意不发 error 事件：回合本身没报错，
        // turnError 会悬挂到下一回合并误派失败通知（turnRetry 契约）。
        this.compactCardSettled = true;
        // 未接入（同上：压缩卡自身四帧配对，不属 tool_use/tool_result 主生命周期）。
        const card = buildToolCard(
          {
            turnId: this.turnId,
            toolCallId: this.compactCardIdFor(),
            title: L('上下文压缩失败', 'Context compaction failed'),
            toolKind: 'compact',
            status: 'failed',
          },
          { cwd: this.opts.cwd, cleanTitle: 'execute-only' },
        );
        if (card) this.emit(card);
        // 拒收文案里的 token 数是这份路由下唯一可信的上下文真值（同会话两条
        // 路由实测差 1.86×）→ 回灌占用环，驱动双端超窗行条与「上下文已满」闸门。
        // size 交 0、窗口由 SessionManager 补齐 —— 与 provider error 收口同口径，
        // 绝不拿上游文案里的 max 改本会话窗口。lastApiInputTokens 同步真值，
        // 防 result 帧的 usage 兜底把压缩前的陈旧读数再顶回来。
        const errText = String(ev.compact_error ?? '');
        const overflow = parseContextOverflowError(errText);
        if (overflow?.used !== undefined) {
          this.lastApiInputTokens = overflow.used;
          this.emit({ type: 'usage.update', used: overflow.used, size: 0 });
        }
        log.warn('engine.claude', 'manual /compact failed — card settled as failed, true usage fed back', {
          turnId: this.turnId,
          used: overflow?.used,
          max: overflow?.max,
          error: errText.slice(0, 160),
        });
      }
      return;
    }
    if ((subtype === 'compact_boundary' || subtype === 'compact_result') && this.compactPromptActive) {
      // stream-json 与 transcript 的字段命名不同，统一归一化后展示与回灌。
      const { pre, post } = readCompactTokens(ev);
      let title = L('已压缩上下文', 'Context compacted');
      if (pre != null && post != null) {
        const t = formatCompactionTitle(pre, post, this.lastContextSize || undefined, false);
        title = L(t.zh, t.en);
      }
      // 未接入（同上：压缩卡自身四帧配对，不属 tool_use/tool_result 主生命周期）。
      const card = buildToolCard(
        {
          turnId: this.turnId,
          toolCallId: this.compactCardIdFor(),
          title,
          toolKind: 'compact',
          status: 'completed',
        },
        { cwd: this.opts.cwd, cleanTitle: 'execute-only' },
      );
      if (card) this.emit(card);
      // 卡已由真实结果收尾 → finishTurn 的兜底不得再覆盖它（同一 toolCallId
      // 的 upsert 会把「已压缩上下文 N→M」顶成「压缩失败」）。
      this.compactCardSettled = true;
      // 同源把压缩后占用刷回应用层（见 applyCompactTokens）。
      this.applyCompactTokens(post);
      return;
    }
    // 引擎 auto-compact（内部阈值，普通回合内发生）：留一条完成态工具行作解释
    //（result usage 随后骤降，ContextRing 不会降得莫名其妙）。只发 completed ——
    // in_progress 会进 trackTurnText 重置分支污染赛马 transcript，text.delta
    // 同理；进行中状态一律静默。
    if (!this.compactPromptActive && (subtype === 'compact_boundary' || subtype === 'compact_result')) {
      const { pre, post } = readCompactTokens(ev);
      let title = L('已自动压缩上下文', 'Context auto-compacted');
      if (pre != null && post != null) {
        const t = formatCompactionTitle(pre, post, this.lastContextSize || undefined, true);
        title = L(t.zh, t.en);
      }
      // 未接入（同上：自动压缩卡单帧全量，不属 tool_use/tool_result 主生命周期）。
      const card = buildToolCard(
        {
          turnId: this.turnId,
          toolCallId: this.autoCompactCardIdFor(),
          title,
          toolKind: 'compact',
          status: 'completed',
        },
        { cwd: this.opts.cwd, cleanTitle: 'execute-only' },
      );
      if (card) this.emit(card);
      // 同源把压缩后占用刷回应用层（见 applyCompactTokens）。
      this.applyCompactTokens(post);
      return;
    }
    if (subtype === 'task_started') {
      const toolUseId = str(ev.tool_use_id);
      const taskId = str(ev.task_id);
      // **主会话只认领主线程自己发起的 task**（workflow / monitor / 普通后台统一闸门）。
      // 子代理内部工具的 task_started 也会被转发到父流（`parent_task_id` 在场；
      // launcher 是 workflow 内部 agent 时该字段缺席），但它的终态 task_notification
      // 只投递给子代理 —— 父会话若把它记进 asyncTaskIds / bgTaskToolUses 并建占位卡，
      // 就永远等不到终态：回合挂起泄漏 + 消息库留下只有 call ID 的
      // `{background:true}` pending 卡（移动端 BackgroundRail 从消息流派生 → 永久
      // 显示「后台任务 (N)」）。2026-10-20 事故：workflow 子代理的
      // 「Sparse clone beaker / DeepChat」两条后台命令。
      // 判据：`parent_task_id` 是引擎自陈的子任务（CLI 2.1.296 二进制 schema 原文：
      // "task_id of the subagent (local_agent) task whose agent launched this
      // subagent, shell, monitor or workflow task. Absent when the launcher is the
      // main thread, has no task_id of its own (a teammate, an agent inside a
      // workflow), or is no longer tracked."）；缺席时用 subagentToolUseIds 兜底 ——
      // 子代理转发的 tool_use（parent_tool_use_id 非空）在 emitToolUse 登记，
      // 登记，主线程工具不会进该集合。刻意**不要求**「主线程 tool_use 必须已发卡」：
      // 引擎对缺 tool_use 帧的旧形态仍按容错登记（usageSplit 的在途用量用例即此形态），
      // 不能因噎废食。
      if (str(ev.parent_task_id) || (toolUseId && this.subagentToolUseIds.has(toolUseId))) return;
      // 动态工作流（Workflow 工具）：是独立后台任务，不挂起主回合（asyncTaskIds 通道刻意不动）；
      // 但生命周期必须登记共享后台账本——活性守卫/双端徽标/延迟完成的唯一数据源（契约 199）。
      // 普通后台 Agent 沿用旧 asyncTaskIds 挂起语义。
      const workflowName = str(ev.workflow_name);
      if ((workflowName != null && workflowName !== '') || str(ev.task_type) === 'local_workflow') {
        this.handleWorkflowTaskStarted(ev);
        return;
      }
      // 后台异步子代理登记：tool_use_id ↔ task_id 映射。其 tool_result 是立即返回的
      // 「Async agent launched」派发回执（不是完成），真实完成走 task_notification。
      // Monitor：环境观察型后台任务，**不挂起主回合**（asyncTaskIds 只给需要等待
      // 结果的子代理通道；Monitor 默认 5 分钟、上限 30 分钟、persistent 型跑到
      // 会话结束，挂起主回合会让统计行/置闲被压整段监控期，且终局不一定发
      // task_notification）。task_type/shell_kind 或已建 Monitor 卡都能认。
      const monitorTaskType = str(ev.task_type) ?? '';
      const isMonitorTask =
        (toolUseId != null && this.monitorCards.has(toolUseId)) ||
        // 覆盖 monitor_mcp / monitor_ws / local_monitor 等命名族。
        /(^|_)monitor/i.test(monitorTaskType) ||
        str(ev.shell_kind) === 'monitor';
      if (isMonitorTask) {
        if (toolUseId && taskId) {
          this.monitorTaskIdToToolUse.set(taskId, toolUseId);
          const entry = this.monitorCards.get(toolUseId);
          if (entry) entry.taskId = taskId;
        }
        return;
      }
      // ⚠ 判据：只有引擎**显式自陈前台**（`is_backgrounded === false`）才不收
      //（2026-09-26 真机实证收窄）。为什么必须收窄：CLI 的 v2 task 系统给**任何跑得
      // 够久的工具调用**都发 task_started —— 前台调用照发。本机实测帧
      //（`.dev/probe-subagent-usage/stream.jsonl`，2.1.274）：
      //   tool_use Agent{run_in_background:false} → task_started{is_backgrounded:false}
      // 旧实现**无条件**把 tool_use_id 收进本集合，于是前台 Agent 也命中
      // emitToolResult 的异步派发支路（打 `background:true`、卡保持 in_progress 不
      // 收敛、播「已在后台运行…」），且 handleResult 会**误挂起主回合**
      //（`asyncTaskIds.size > 0` 就是挂起判据）—— 「后台」微标与回合滞留同时出现，
      // 而两者都不是引擎事实。生产实证：结果先于通知到达时命中（同一 tool_use_id
      // 的同步结果被当派发回执处理），卡随即挂上永不自清的「后台」标。
      //
      // 为什么是「仅排除显式 false」而不是「只收 true」：`is_backgrounded` 是**较新
      // 才有的字段** —— 旧 CLI（本项目基线 2.1.220）的 task_started 不带它，只收
      // `=== true` 会让那些版本的**真后台** Agent 既不挂起回合也不挂标（静默退化）。
      // 缺字段 = 无从判断 → 沿用旧行为（收）；只有引擎明确说「前台」才不收。
      const isForeground = ev.is_backgrounded === false;
      if (toolUseId && !isForeground) this.asyncTaskIds.add(toolUseId);
      if (toolUseId && taskId) this.taskIdToToolUse.set(taskId, toolUseId);
      // 真·后台任务登记（动挂起账本 + 播「后台任务已完成」公告）：只认引擎**自陈**
      // 的 true。刻意比上面更严 —— 该集合驱动用户可见的公告，缺字段时按「少计」
      // 方向容错（本文件字段注释记载的 144 条假公告事故就是这么来的）；而
      // asyncTaskIds 只影响回合挂起时机，宽一点不会产生错误文案。
      if (toolUseId && ev.is_backgrounded === true) this.bgTaskToolUses.add(toolUseId);
      // CLI **自动后台化**的命令卡（入参没写 run_in_background，是引擎自己决定后台跑）：
      // 此前这张卡在运行期没有任何后台标记，用户看不出命令已在后台执行。引擎自陈
      // is_backgrounded=true 即知真相 —— 此刻如实挂标；收卡走下面的通用收卡
      //（完成时才回来的真 tool_result），由它显式翻回 false，绝不留下滞留徽标。
      // 已嗅探（入参 run_in_background）的卡不走这里：它们的派发回执支路自带标。
      if (
        toolUseId &&
        ev.is_backgrounded === true &&
        str(ev.task_type) === 'local_bash' &&
        !this.bgSniffedToolUses.has(toolUseId)
      ) {
        // 可读名：`task_started.description` 是引擎人写字段（Bash 的 description，
        // 如「Sparse clone beaker」）。仅在**主会话尚无该工具卡**时采用 —— 有卡时
        // 卡面标题按契约 199 保持命令展示标签，不被公告名覆盖；无卡时若不带标题，
        // 消息库（messageFold）会回落到 toolCallId，UI 就显示成 `call_00_…`。
        // 单行化/截断复用 @shared/text.truncateOneLine（契约 200 单源）。
        const description = str(ev.description);
        const mark = buildToolCard({
          turnId: this.turnId,
          toolCallId: toolUseId,
          ...(description && !this.emittedToolIds.has(toolUseId)
            ? { title: truncateOneLine(description, 60) }
            : {}),
          content: buildToolContent({ background: true }),
        });
        if (mark) this.emit(mark);
      }
      return;
    }
    if (subtype === 'task_progress') {
      this.handleWorkflowTaskProgress(ev);
      return;
    }
    if (subtype === 'task_notification') {
      if (this.isWorkflowTask(ev)) {
        this.handleWorkflowTaskNotification(ev);
        return;
      }
      this.handleTaskNotification(ev);
      return;
    }
    // task_updated / background_tasks_changed：进度已由
    // parent_tool_use_id 转发事件覆盖（更细），这些快照类事件无增量价值，忽略。
    if (subtype === 'notification') {
      // goal 自动续跑由 Stop hook 评估驱动；hook 报错 = 续跑机制失效（评估小模型
      // 不被代理支持 / 用户自配 Stop hook 故障都会走这个通知）。goal 活跃期每个
      // 生命周期公告一次（setGoal/resume 复位节流标记），并留 compat 账。
      if (ev.key === 'stop-hook-error' && this.goal?.status === 'active') {
        // 机制性故障记账（不受公告节流影响）：完成推断看门狗据此改判 blocked。
        this.goalHookBroken = true;
        if (this.goalHookWarned) return;
        this.goalHookWarned = true;
        log.warn('engine.claude', 'stop hook error while goal active — continuation may not work');
        this.emit({
          type: 'system.notice',
          turnId: -1,
          text: L(
            '⚠ 引擎 Stop hook 报错，目标的自动续跑可能失效（常见于评估小模型不被当前代理支持）。',
            '⚠ Engine Stop hook error — automatic goal continuation may not work (often the evaluator model is unsupported by the proxy).',
          ),
        });
      }
      return;
    }
    // system/status / thinking_tokens 等 — 无 UI 影响。
  }

  /** compact_boundary 到达时把压缩后的占用回灌到应用层 ContextRing。
   *  post 存在 → used=postTokens（真实压缩后读数）；post 缺失（CLI 旧版本 /
   *  反向代理剥掉 compactMetadata）→ used=0 兜底 —— 宁可 ContextRing 短暂
   *  显 0（真实占用未知，下一条 assistant message.usage 自然覆盖），也不
   *  残留压缩前的高位假红（2026-08-13 实测：代理剥 metadata 时旧实现不发
   *  usage.update，圆环一直红到下一条 assistant 消息到达才刷新）。
   *
   *  更早期路径只把 postTokens 拿来做文案，没回灌 lastApiInputTokens 也没
   *  发 usage.update —— /compact 回合 result.usage 全 0 又被 usageAllZero
   *  兜底跳过 —— chatStore.ui.usage.used 永远停在压缩前的高位，下一回合
   *  发送即误弹「上下文已满」。 */
  /** 主进程解析到的窗口下发（见 `EngineAdapter.setContextWindow`）：只在引擎自报
   *  `result.modelUsage.contextWindow` 缺席时兜底 —— 协议里一旦实报，其后的
   *  `reportedCw > 0` 赋值会照常覆盖本值（引擎优先级更高）。 */
  setContextWindow(size: number): void {
    if (size > 0) this.lastContextSize = size;
  }

  /** 本回合自动压缩卡 id（同回合复用；换回合重新取号）。 */
  private autoCompactCardIdFor(): string {
    const turnId = this.turnId;
    if (this.autoCompactCardId?.turnId !== turnId) {
      this.autoCompactCardId = { turnId, id: syntheticCardId('auto-compact') };
    }
    return this.autoCompactCardId.id;
  }

  /** 本回合压缩卡 id（四帧同 id 配对；换回合重新取号）。 */
  private compactCardIdFor(): string {
    const turnId = this.turnId;
    if (this.compactCardId?.turnId !== turnId) {
      this.compactCardId = { turnId, id: syntheticCardId('compact') };
    }
    return this.compactCardId.id;
  }

  private applyCompactTokens(post: number | undefined): void {
    const used = post != null && post >= 0 ? post : 0;
    // 缺失时归零：下一条 assistant message.usage 覆盖前绝不残留压缩前的
    // 高位读数 —— 那是 Composer.ctxFull 误判的直接来源。
    this.lastApiInputTokens = used;
    // **无条件发**（含 size=0 的窗口未知情形）：这一条是压缩后占用的**唯一**可信
    // 读数，漏发就会「压缩卡片已显示释放，占用指示却停在压缩前的高位」。
    // 窗口未知时 size 交 0，由 `SessionManager` 用本会话已知窗口补齐
    // （`resolveModelContextWindow` / 切模型同步的那份）—— 那里是唯一知道窗口的层。
    // 反例（2026-09-20 实测）：反向代理剥掉 result.modelUsage → lastContextSize
    // 恒 0 → 旧实现的 `if (lastContextSize > 0)` 把这条更新整个吞掉，手机端
    // 压缩后用量不刷新；而同一段注释明写「宁可短暂显 0 也不残留压缩前的高位」，
    // 即该 guard 与它自己的意图相反。
    this.emit({
      type: 'usage.update',
      used,
      size: this.lastContextSize,
    });
  }

  /** 注入回合（后台子代理完成通知驱动的引擎自发迷你回合）开始：建模为独立回合
   *  —— 正文/统计行进新时间线段（不再粘到上一回合统计行之后）；status=running
   *  同时挡住发送框与 prompt()（防 stream-json stdin 交错污染进行中的回合）。 */
  private beginInjectedTurn(): void {
    this.injectedTurnActive = true;
    // 注入回合也是独立回合：重试公告/连续失败计数/抢占标记按回合复位
    // （否则后台汇报回合的连续失败永远不会再公告）。
    this.apiRetryNoticeSent = false;
    this.consecutiveApiErrors = 0;
    this.preemptedTurn = false;
    // 注入回合开始 = 接续回合到达：认领一个待接续结果（pending −1 护 0）；
    // 无 pending 可领时把存活账清零收账 —— 注入回合本身就是完成信号。
    this.settleBackgroundOnContinuation();
    const turnId = ++this.turnId;
    this.emit({ type: 'turn.started', turnId });
    this.emit({ type: 'session.status', status: 'running' });
    // 回合开跑前用户已点停止（goal 首回合认领前的空窗）：补发 interrupt（对齐 prompt()）。
    if (this.cancelRequested) {
      this.cancelRequested = false;
      this.sendInterrupt();
    }
  }

  /** 后台子代理终态（2.1.220 实测：status=completed/failed/stopped，summary =
   *  子代理最终报告全文，output_file 落盘完整输出）——此刻才真正收卡。
   *  这是异步 Agent 卡唯一的正常完成通道（其 tool_result 只是派发回执）。 */
  private handleTaskNotification(ev: Record<string, unknown>): void {
    const taskId = str(ev.task_id);
    // Monitor 的终态先于子代理逻辑认领：它走独立 task_id 映射，且不能落入
    // 子代理收卡/公告路径（Monitor 是环境观察，不是子代理）。
    const monitorToolUseId =
      str(ev.tool_use_id) ?? (taskId ? this.monitorTaskIdToToolUse.get(taskId) : undefined);
    const monitorEntry = monitorToolUseId ? this.monitorCards.get(monitorToolUseId) : undefined;
    if (monitorEntry && monitorToolUseId) {
      if (taskId) this.monitorTaskIdToToolUse.delete(taskId);
      else if (monitorEntry.taskId) this.monitorTaskIdToToolUse.delete(monitorEntry.taskId);
      this.monitorCards.delete(monitorToolUseId);
      this.bgSniffedToolUses.delete(monitorToolUseId);
      this.bgTaskToolUses.delete(monitorToolUseId);
      this.bgTaskTitles.delete(monitorToolUseId);
      this.asyncTaskIds.delete(monitorToolUseId);
      this.stopOutputPolling(monitorToolUseId);
      // 终态可能**早于**派发回执（task_notification → tool_result）：登记 tombstone，
      // 让迟到的回执被 emitToolResult 的回执支路吞掉，不把 canceled/failed 翻成 completed。
      this.bgReceiptTombstones.add(monitorToolUseId);
      if (this.bgReceiptTombstones.size > 64) {
        const oldest = this.bgReceiptTombstones.values().next().value;
        if (oldest !== undefined) this.bgReceiptTombstones.delete(oldest);
      }
      const statusRaw = str(ev.status);
      const stopped = statusRaw === 'stopped';
      const failed = statusRaw === 'failed';
      const summary = str(ev.summary) ?? '';
      const lines = summary.split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean);
      if (lines.length) monitorEntry.eventCount += lines.length;
      const events = [...(monitorEntry.monitor.events ?? []), ...lines].slice(-50);
      // 终态耗时在**主进程**定格（远端投影不再拿手机时钟减 startedAt）。
      const elapsedMs =
        monitorEntry.monitor.elapsedMs ??
        (monitorEntry.monitor.startedAt !== undefined
          ? Math.max(0, Date.now() - monitorEntry.monitor.startedAt)
          : undefined);
      const updated: MonitorTaskView = {
        ...monitorEntry.monitor,
        ...(elapsedMs !== undefined ? { elapsedMs } : {}),
        ...(lines.length
          ? { eventCount: monitorEntry.eventCount, lastEvent: events.at(-1), events }
          : { eventCount: monitorEntry.eventCount }),
      };
      // Monitor 已真实运行到终态：completed/failed/stopped 都走 settle（终止快照），
      // 卡面再按 stopped→canceled、failed→failed 区分；revoke 只留给「根本没跑起来」。
      this.bg.settle({
        key: monitorToolUseId,
        title: monitorEntry.title,
        onUnderflow: 'ignore',
        // Monitor 终态不会自起接续回合：不进 pending（否则完成语义空等 30s）。
        expectContinuation: false,
      });
      // 未接入（第一刀只管 tool_use/tool_result 主生命周期；Monitor 终态走独立 task 台账）。
      const card = buildToolCard(
        {
          turnId: this.turnId,
          toolCallId: monitorToolUseId,
          title: monitorEntry.title,
          toolKind: 'other',
          toolName: 'Monitor',
          status: stopped ? 'canceled' : failed ? 'failed' : 'completed',
          content: buildToolContent({
            monitor: updated,
            // 事件帧挂过 background:true，终态必须显式翻回（浅合并不会自动清）。
            background: false,
            ...(summary ? { text: summary } : {}),
          }),
        },
        { cwd: this.opts.cwd, cleanTitle: 'execute-only' },
      );
      if (card) this.emit(card);
      return;
    }
    const toolUseId = str(ev.tool_use_id) ?? (taskId ? this.taskIdToToolUse.get(taskId) : undefined);
    if (!toolUseId) return;
    // 先清异步登记（即使卡片已不在）—— 否则挂起的回合会永远等一个不会再来的终态。
    this.asyncTaskIds.delete(toolUseId);
    if (taskId) this.taskIdToToolUse.delete(taskId);
    // 终态入账（alive −1 护 0、pending +1、广播 terminated 快照）**只对真·
    // 后台任务开放**：前台工具调用（跑够久/每次前台 Agent 都会发通知）照旧走下面
    // 的收卡路径，但绝不动挂起账本、也不发「后台任务已完成」公告。
    const wasBackground = this.bgTaskToolUses.delete(toolUseId);
    if (wasBackground) this.onTaskTerminated(toolUseId);
    // ↓ 以下三行**不在**上面的 if 里（无条件执行）：标题映射无条件清理（必须排在
    // onTaskTerminated 之后 —— 它内部先取标题再从 map 里删）；前台长命令与被打断的
    // 前台 Agent 走不到后台终态分支，不在这里删就永不释放（登记侧已按
    // isSubagentTool || run_in_background 收窄过一轮）。
    this.bgTaskTitles.delete(toolUseId);
    this.stopOutputPolling(toolUseId);
    const card = this.subagentCards.get(toolUseId);
    if (card) {
        const pc = this.pendingClose.get(toolUseId);
        if (pc) {
          clearTimeout(pc.timer);
          this.pendingClose.delete(toolUseId);
        }
        const usage = ev.usage as Record<string, unknown> | undefined;
        if (usage) {
          const totalTokens = num(usage.total_tokens);
          const toolUses = num(usage.tool_uses);
          const durationMs = num(usage.duration_ms);
          if (totalTokens != null || toolUses != null || durationMs != null) {
            card.stats = {
              totalTokens: totalTokens ?? card.stats?.totalTokens,
              totalToolUseCount: toolUses ?? card.stats?.totalToolUseCount,
              totalDurationMs: durationMs ?? card.stats?.totalDurationMs,
            };
          }
        }
        const meta = this.subagentCardMeta(card);
        // 终态前 `close()`：先兑现转录尾沿（最后一段正文可能还在节流窗口里）再停表。
        card.stream.close();
        // 记下「已收卡、AgentOutput 未到」+ 当前元数据：迟到的 tool_result 据此
        // 逐字段合并补挂（只带部分字段的报告不会把已有统计清空）。
        this.closedSubagentToolUses.set(toolUseId, meta);
        if (this.closedSubagentToolUses.size > 64) {
          const oldest = this.closedSubagentToolUses.keys().next().value;
          if (oldest !== undefined) this.closedSubagentToolUses.delete(oldest);
        }
        this.subagentCards.delete(toolUseId);
        // **嗅探登记过的**后台 Agent（入参带 run_in_background）同时占着
        // bgSniffedToolUses —— 只有它需要在收卡时清账：① 不清集合，迟到的 AgentOutput
        // tool_result 会命中派发回执支路，在已收的卡上重发「已在后台运行…」并把真
        // summary 顶掉；② 不清集合，引擎 exit/restart 的扫卡还会把 completed 翻成
        // canceled。tombstone 同步登记，让迟到回执在派发支路命中即 return（其 meta
        // 补挂在更早的 closedSubagentToolUses 分支已兑现）。
        // 兼容路径（只发 task_started(is_backgrounded)、入参无 run_in_background）的
        // Agent **不在此列**：它从不走派发回执支路，迟到的 AgentOutput 照旧走通用收卡
        // （既有行为，勿动）。
        if (this.bgSniffedToolUses.delete(toolUseId)) this.bgReceiptTombstones.add(toolUseId);
        const status = str(ev.status);
        // 结果正文（随交接带走的那一份）：引擎 summary 优先，缺则回退卡内正文缓冲。
        // 不计大小全文保留（用户 2026-09-23 明确要求）：子代理结果是下游 AI 的行动
        // 依据，截断即无据可依 —— 此为「数据层不截断」；显示层折叠不在此列。
        const engineSummary = str(ev.summary);
        const fallback = card.textBuf.trim();
        const summary = engineSummary ? engineSummary : fallback ? fallback : undefined;
        // 未接入（异步子代理终态跨回合到达，registry turnId 归属开卡回合；第一刀不含）。
        const closed = buildToolCard({
          turnId: this.turnId,
          toolCallId: toolUseId,
          status: status === 'completed' ? 'completed' : status === 'failed' ? 'failed' : 'canceled',
          // 后台/派发回执标记显式翻回（渲染层 content 浅合并，只发 text 会让已完成的卡
          // 永远挂着 in background / dispatched 徽标）。
          content: buildToolContent({
            background: false,
            receipt: false,
            text: summary,
            subagent: meta,
          }),
        });
        if (closed) this.emit(closed);
      } else if (this.bgSniffedToolUses.delete(toolUseId)) {
        // 后台 **Bash**（非子代理）卡的真终态收卡 —— 这张卡没有 subagentCard，
        // 派发侧刻意让它保持 in_progress（emitToolResult 的 bgSniffedToolUses 支路），
        // 且 turn.ended 兜底显式豁免 background 卡提前收敛（chatStore.ts:5958）；
        // 不在这里收，卡会永远转圈。命中集合与派发侧同源（bgSniffedToolUses）。
        // 刻意不覆盖「CLI 自动后台化」形态（只发 task_started(is_backgrounded)、入参
        // 无 run_in_background）：那种命令的 tool_result 在**完成时**才回来且带真实
        // 输出，走通用收卡才是对的 —— 别把这条分支当漏洞补。
        this.bgReceiptTombstones.add(toolUseId);
        if (this.bgReceiptTombstones.size > 64) {
          const oldest = this.bgReceiptTombstones.values().next().value;
          if (oldest !== undefined) this.bgReceiptTombstones.delete(oldest);
        }
        const status = str(ev.status);
        const summary = str(ev.summary);
        // 未接入（后台命令终态由 task_notification 台账驱动；第一刀不含）。
        const closed = buildToolCard({
          turnId: this.turnId,
          toolCallId: toolUseId,
          status: status === 'completed' ? 'completed' : status === 'failed' ? 'failed' : 'canceled',
          // 标记必须显式翻回：渲染层的三帧合并是**浅合并**（content 字段逐键覆盖），
          // 只发 text 会让已完成的卡永远挂着 in background / dispatched 徽标
          //（omp 的 applySubagentResult 用 `receipt: false` 翻回，是同款先例）。
          // 无 summary 也要发 content，否则翻不回来。
          content: buildToolContent({
            background: false,
            receipt: false,
            // 不计大小全文保留（用户 2026-09-23 明确要求）：结果是下游 AI 的行动
            // 依据，截断即无据可依 —— 「数据层不截断」，显示层折叠不在此列。
            text: summary ? summary : undefined,
          }),
        });
        if (closed) this.emit(closed);
        this.bgReceiptTombstones.add(toolUseId);
      }
    // 最后一个后台 Agent 收卡：注入回合的 init 通常百毫秒内跟随（实测）；若异常
    // 静默（CLI 未播报）则兜底收回合，防挂起的回合永久转圈。仅挂起态（主 result
    // 已到）才 arm —— 主回合仍在跑时的静默是长工具调用，绝不能兜底收尾。
    // 注：无关的 task_notification（如子代理内部任务）也可能走到这里并 arm ——
    // 定时器触发时会再次校验 turnHeld/promptActive/asyncTaskIds，属既有通用兜底；
    // 本适配器的子代理 task_started 闸门只让该路径成为确定可达，不改变其语义。
    if (this.asyncTaskIds.size === 0 && this.turnHeld) this.armAgentSettleFallback();
  }

  /** Monitor 事件通道：2.1.296 以排队 user 消息投递事件。
   *
   *  线网形态（2.1.296 包源核对）：
   *  `{mode:'task-notification', monitorEvent:{watchId,kind}, value:{taskId,summary,body}}`
   *  —— `summary` 形如 `Monitor event: "<事件原文>"`，`body` 把事件包在 `<event>` 里。
   *  不同消费端对 `monitorEvent`/`value` 的保留位置不一致（顶层 / message 内），故三处都认；
   *  正文也可能只出现在 `message.content`（`<task-notification>` 包裹）。
   *
   *  **只认监控标记**：普通子代理完成通知同样是 `<task-notification>` user 消息，
   *  不能把它误认成监控事件（否则会挂到唯一在跑的 Monitor 卡上）。
   *  只更新对应 Monitor 卡的有界事件尾部，不把它当普通用户消息/回合输入。 */
  private handleMonitorUserEvent(ev: Record<string, unknown>): boolean {
    const message = ev.message as Record<string, unknown> | undefined;
    const value =
      (ev.value as Record<string, unknown> | undefined) ??
      (message?.value as Record<string, unknown> | undefined);
    const structured =
      (ev.monitorEvent as Record<string, unknown> | undefined) ??
      (message?.monitorEvent as Record<string, unknown> | undefined) ??
      (value?.monitorEvent as Record<string, unknown> | undefined);
    const contentText = extractMessageText(message?.content);
    const bodyText = str(value?.body) ?? '';
    const summaryText = str(value?.summary) ?? '';
    // 判据：结构化 monitorEvent，或正文带监控事件标记（`Monitor event:` / `<event>`）。
    if (!structured && !/Monitor event:|<event\b/i.test(`${contentText}\n${bodyText}\n${summaryText}`)) {
      return false;
    }

    const watchId =
      str(structured?.watchId) ??
      str(structured?.watch_id) ??
      str(structured?.taskId) ??
      str(structured?.task_id) ??
      str(value?.taskId) ??
      str(value?.task_id);
    let toolUseId = watchId ? this.monitorTaskIdToToolUse.get(watchId) : undefined;
    // **仅线网完全不带 id** 时才允许按「唯一在跑」归属：带 id 但映射已随终态删除
    // （A 结束、B 仍在跑）时按唯一性兜底会把 A 的迟到事件挂到 B 的卡上。
    if (!toolUseId && !watchId && this.monitorCards.size === 1) {
      toolUseId = this.monitorCards.keys().next().value;
    }
    const entry = toolUseId ? this.monitorCards.get(toolUseId) : undefined;
    if (!entry || !toolUseId) {
      // 事件早于 dispatch 回执/映射登记，或不属于本端监控：留稳定指纹，不造卡。
      compatAudit.record('claude', 'unknown-event', 'monitorEvent:unmapped', ev);
      return true;
    }

    // 三个来源取第一个能解析出事件行的（body 优先：它是单条事件的原始正文）。
    let lines: string[] = [];
    for (const candidate of [bodyText, contentText, summaryText]) {
      lines = extractMonitorEventLines(candidate);
      if (lines.length) break;
    }
    if (lines.length) {
      entry.eventCount += lines.length;
      const events = [...(entry.monitor.events ?? []), ...lines].slice(-50);
      entry.monitor = {
        ...entry.monitor,
        eventCount: entry.eventCount,
        lastEvent: events.at(-1),
        events,
      };
      const card = buildToolCard(
        {
          turnId: this.turnId,
          toolCallId: toolUseId,
          title: entry.title,
          toolKind: 'other',
          toolName: 'Monitor',
          // **不带 status**：卡已 in_progress，重复带 in_progress 会让 SessionManager
          // 把它当成「新工具开始」清空 turnText（监控事件很频繁，正文会被截碎）；
          // 后台标记让 outputDuration 不把事件帧当 LLM 调用边界。
          content: buildToolContent({ monitor: entry.monitor, background: true }),
        },
        { cwd: this.opts.cwd, cleanTitle: 'execute-only' },
      );
      if (card) this.emit(card);
    }
    return true;
  }

  /** task_notification 是否属于动态工作流（Workflow 工具）。 */
  private isWorkflowTask(ev: Record<string, unknown>): boolean {
    const taskId = str(ev.task_id);
    const toolUseId = str(ev.tool_use_id);
    return (
      (!!taskId && this.workflowTaskIdToToolUse.has(taskId)) ||
      (!!toolUseId && this.workflowToolUseToTaskId.has(toolUseId))
    );
  }

  /** system/task_started（local_workflow）→ 关联后台工作流并开/刷 WorkflowCard。 */
  private handleWorkflowTaskStarted(ev: Record<string, unknown>): void {
    const taskId = str(ev.task_id);
    const toolUseId = str(ev.tool_use_id);
    if (!taskId || !toolUseId) return;
    this.workflowTaskIdToToolUse.set(taskId, toolUseId);
    this.workflowToolUseToTaskId.set(toolUseId, taskId);
    // workflow_agent 快照不携带 task_id（2.1.220 实测），用最近活动工作流归属。
    this.activeWorkflowToolUseId = toolUseId;
    // 真名在脚本首行 `meta.name`，引擎经 `workflow_name` 下发（见 ensureWorkflowView 注释）：
    // 它在场即**权威**、覆盖 tool_use 阶段播下的占位名；缺席（旧 CLI / 快照回放）退化为
    // 普通补位，不得把入参真名冲成兜底串。
    const workflowName = str(ev.workflow_name);
    const view = this.ensureWorkflowView(
      toolUseId,
      workflowName || 'workflow',
      str(ev.description),
      { authoritative: workflowName !== undefined },
    );
    view.taskId = taskId;
    view.status = 'in_progress';
    // 登记共享后台账本：活性守卫/双端徽标/延迟完成只认账本（契约 199）；
    // 2026-10-08 真机事故——workflow 未入账，主对话回 idle 后被空闲回收树杀，13 个子代理结果丢失。
    this.bg.register(toolUseId, { title: view.name });
    this.emitWorkflow(toolUseId);
  }

  /** system/task_progress → 聚合后台工作流 token/工具/耗时 + **内嵌** workflow_progress[]。
   *
   *  ⚠ 事件形状演进（2026-10-03 CLI 2.1.287 真机实测）：workflow 的 phase/agent 快照
   *  **不再作为顶层 `workflow_agent` 帧**发出，而是内嵌在 `task_progress.workflow_progress[]`
   *  数组里（元素 `{type:'workflow_phase'|'workflow_agent', ...}`，字段与旧顶层帧一致）。
   *  旧实现只认顶层 `workflow_agent`（见 handleWorkflowAgent）→ 在 2.1.287 上 `view.phases`
   *  永远为空，WorkflowCard 只剩卡头+用量行。此处按 `type` 分派消费内嵌数组；顶层帧路径
   *  保留（2.1.220 及更早仍走顶层，两路幂等 upsert 同一 view，重复到达不会双计）。 */
  private handleWorkflowTaskProgress(ev: Record<string, unknown>): void {
    const taskId = str(ev.task_id);
    const toolUseId = taskId ? this.workflowTaskIdToToolUse.get(taskId) : undefined;
    if (!toolUseId) return;
    const view = this.workflowViews.get(toolUseId);
    if (!view) return;
    const usage = (ev.usage ?? {}) as Record<string, unknown>;
    const totalTokens = num(usage.total_tokens) ?? 0;
    const toolUses = num(usage.tool_uses) ?? 0;
    const durationMs = num(usage.duration_ms) ?? 0;
    if (totalTokens > 0 || toolUses > 0 || durationMs > 0) {
      view.usage = { totalTokens, toolUses, durationMs };
    }
    // 内嵌 workflow_progress[]（2.1.287+）：逐条按 type 分派（phase 先建组、agent 后归位）。
    const progress = ev.workflow_progress;
    if (Array.isArray(progress)) {
      for (const raw of progress) {
        const entry = raw as Record<string, unknown>;
        const t = str(entry.type);
        if (t === 'workflow_phase') this.ensureWorkflowPhase(view, entry);
        else if (t === 'workflow_agent') this.applyWorkflowAgentEntry(view, entry);
      }
    }
    this.emitWorkflow(toolUseId);
  }

  /** 顶层 workflow_agent 事件 → upsert 一个子代理成员并刷新卡。 */
  private handleWorkflowAgent(ev: Record<string, unknown>): void {
    const toolUseId =
      this.activeWorkflowToolUseId ??
      (this.workflowViews.size === 1 ? (this.workflowViews.keys().next().value as string | undefined) : undefined);
    if (!toolUseId) return;
    const view = this.workflowViews.get(toolUseId);
    if (!view) return;
    this.applyWorkflowAgentEntry(view, ev);
    this.emitWorkflow(toolUseId);
  }

  /** 确保某个 phase 分组存在（供内嵌 `workflow_phase` 条目建空组）。
   *  以**稳定身份键**（phaseTitle；无 title 时用确定性 `Phase N`）查重，**绝不按数组下标
   *  直接索引** —— CLI 的 `index` 是 1-based 而 `view.phases` 是 0-based，`phases[index]`
   *  会错位/越界；且键必须与创建路径同口径，否则每帧 upsert 会重复新建分组。 */
  private ensureWorkflowPhase(view: WorkflowRunView, entry: Record<string, unknown>): void {
    const rawTitle = str(entry.title) || str(entry.phaseTitle);
    const phaseIndex = num(entry.index) ?? num(entry.phaseIndex);
    if (!rawTitle && phaseIndex == null) return;
    const title = rawTitle || `Phase ${phaseIndex}`;
    if (view.phases.some((p) => p.title === title)) return;
    view.phases.push({ title, agents: [] });
  }

  /** 把一个 workflow_agent 条目 upsert 进 view（顶层帧与内嵌数组共用，字段口径一致）。 */
  private applyWorkflowAgentEntry(view: WorkflowRunView, ev: Record<string, unknown>): void {
    const agentId = str(ev.agentId) ?? str(ev.agent_id);
    if (!agentId) return;
    const phaseIndex = num(ev.phaseIndex);
    const phaseTitle = str(ev.phaseTitle);
    const label = str(ev.label) || agentId;
    // 按稳定身份键查找分组（phaseTitle；无 title 时退确定性 `Phase N`），**不按数组下标
    // 索引** —— 与 `ensureWorkflowPhase` 同口径，既避 1-based/0-based 错位，又保证每帧
    // upsert 不重复建组。
    const title = phaseTitle || (phaseIndex != null ? `Phase ${phaseIndex}` : undefined);
    let phase = title ? view.phases.find((p) => p.title === title) : undefined;
    if (!phase) {
      phase = { title: title || `Phase ${view.phases.length + 1}`, agents: [] };
      view.phases.push(phase);
    }
    // isolation 只认白名单两值，其它（含 undefined / 未知值）一律归一为 undefined。
    const rawIsolation = str(ev.isolation);
    const isolation =
      rawIsolation === 'worktree' || rawIsolation === 'remote' ? rawIsolation : undefined;
    const patch: WorkflowRunView['phases'][number]['agents'][number] = {
      id: agentId,
      label,
      phaseIndex,
      phaseTitle: phaseTitle || undefined,
      state: mapWorkflowAgentState(str(ev.state)),
      model: str(ev.model) || undefined,
      attempt: num(ev.attempt),
      lastToolName: str(ev.lastToolName) || undefined,
      lastToolSummary: str(ev.lastToolSummary) || undefined,
      promptPreview: str(ev.promptPreview) || undefined,
      resultPreview: str(ev.resultPreview) || undefined,
      tokens: num(ev.tokens),
      toolCalls: num(ev.toolCalls),
      durationMs: num(ev.durationMs),
      agentType: str(ev.agentType) || undefined,
      isolation,
      startedAt: num(ev.startedAt),
      lastProgressAt: num(ev.lastProgressAt),
      cached: ev.cached === true ? true : undefined,
      error: str(ev.error) || undefined,
      blocked: ev.blocked === true ? true : undefined,
    };
    workflowViewUpsertAgent(phase, patch);
    workflowViewRecount(view);
  }

  /** system/task_notification（workflow）→ WorkflowCard 终态收尾。 */
  private handleWorkflowTaskNotification(ev: Record<string, unknown>): void {
    const taskId = str(ev.task_id);
    const toolUseId =
      str(ev.tool_use_id) ||
      (taskId ? this.workflowTaskIdToToolUse.get(taskId) : undefined) ||
      this.activeWorkflowToolUseId;
    if (!toolUseId) return;
    const view = this.workflowViews.get(toolUseId);
    if (!view) return;
    const statusRaw = str(ev.status);
    const terminal = statusRaw === 'completed' ? 'completed' : statusRaw === 'failed' ? 'failed' : 'canceled';
    // **成员结局必须与 run 状态同帧落定**：通知只给 run 级结局，取消/中止时在途成员
    // 不会再有 `workflow_agent` 终态帧。只改 run 状态会留下「卡头已取消、成员行永久
    // 转圈」的卡（用户 2026-10-21 实拍：audit:core-failure 取消后仍 running，双端转圈）。
    // 结局映射走 `@shared/workflowSettle` —— 与 DSH `run-end`、中止折叠同一份真源。
    Object.assign(view, settleWorkflowView(view, terminal));
    view.summary = str(ev.summary) || view.summary;
    if (view.status === 'failed') view.error = view.summary || view.error || 'workflow failed';
    this.emitWorkflow(toolUseId);
    // 结算后台账本（keyed：未存活即整体空转，不影响其他在途后台任务）。
    this.bg.settle({ key: toolUseId, title: view.name, onUnderflow: 'ignore' });
    this.feedWorkflowCalls(view);
    this.cleanupWorkflow(toolUseId);
  }

  /** 取/建 workflow 视图并写入名字与描述。
   *
   *  `opts.authoritative` = 名字来自**引擎下发的权威源**（`task_started.workflow_name`，
   *  即脚本首行 `meta.name`，CLI 2.1.292 schema 自证 `meta.name from the workflow script`），
   *  命中时**覆盖**既有名。为什么必须能覆盖：真实 `Workflow` 调用入参**不带** `name`
   *  （本机 34 次真实调用零命中，真名只在脚本 `meta` 里），tool_use 阶段只能播占位名；
   *  旧实现无条件「只在空时写入」⇒ 占位名永久占位、真名被丢 —— 本机消息库 58 张 claude
   *  workflow 卡 100% 显示 "Workflow" 的真因（dsh 侧 `run-start` 无条件覆盖故一直正确）。
   *  非权威源（tool_use 的 `input.name` / 缺省占位）仍只在无名时补位，绝不反向冲掉真名。 */
  private ensureWorkflowView(
    toolUseId: string,
    name: string,
    description?: string,
    opts?: { authoritative?: boolean },
  ): WorkflowRunView {
    let view = this.workflowViews.get(toolUseId);
    if (!view) {
      view = workflowViewStart(name, description);
      this.workflowViews.set(toolUseId, view);
    } else if (name && (opts?.authoritative || !view.name)) {
      view.name = name;
    }
    if (description && !view.description) view.description = description;
    return view;
  }

  private emitWorkflow(toolUseId: string): void {
    const view = this.workflowViews.get(toolUseId);
    if (!view) return;
    // 未接入（Workflow 卡按视图全量重绘，不属 tool_use/tool_result 主生命周期）。
    const card = buildToolCard(
      {
        turnId: this.turnId,
        toolCallId: toolUseId,
        title: view.name,
        toolKind: 'workflow',
        toolName: 'Workflow',
        status: view.status,
        content: buildToolContent({ workflow: workflowViewClone(view) }),
      },
      { cwd: this.opts.cwd, cleanTitle: 'execute-only' },
    );
    if (card) this.emit(card);
  }

  private cleanupWorkflow(toolUseId: string): void {
    const taskId = this.workflowToolUseToTaskId.get(toolUseId);
    if (taskId) this.workflowTaskIdToToolUse.delete(taskId);
    this.workflowToolUseToTaskId.delete(toolUseId);
    if (this.activeWorkflowToolUseId === toolUseId) this.activeWorkflowToolUseId = undefined;
    this.workflowViews.delete(toolUseId);
  }

  /** 全部后台 Agent 收卡后的兜底收回合：静默满窗才真正收尾；注入回合活动
   *  中（事件持续到达）或有待应答的权限/提问卡时重排让位，等其 result 正常
   *  收尾 / 用户应答清账。 */
  private armAgentSettleFallback(): void {
    if (this.agentSettleTimer) clearTimeout(this.agentSettleTimer);
    this.agentSettleTimer = setTimeout(() => {
      this.agentSettleTimer = undefined;
      if (!this.turnHeld || !this.promptActive || this.asyncTaskIds.size > 0) return;
      // 待应答的权限/提问卡在场：强制收回合会把挂起中的 AskUserQuestion 卡标
      // __cancelled__（渲染层对 turn.ended 未应答卡一律收口）—— 让位，重排轮询
      // 等应答清账后自然恢复兜底判定。必须重排后再 return：只 return 不重排，
      // 清账后没人再触发兜底，回合永久悬挂。
      if (this.pendingPermissions.size > 0 || this.questionFlows.size > 0) {
        this.armAgentSettleFallback();
        return;
      }
      // 在途工作让位（两条与「静默」正交的活性判据 —— 它们覆盖的静默窗里
      // lastActivityAt 恒不更新，与「引擎真消停」在事件流上完全同形）：
      //   · toolCallSeen：前台工具正在长执行（2026-09-26 用户实报：扫全库的
      //     node -e 跑 22s，静默窗内被误判消停，输入框假空闲、后续 127 条消息
      //     全挂错 turnId、4.56M token 未入账）；
      //   · requestInFlight：LLM 请求已发出、响应未开始（慢 TTFT / api_error
      //     重试退避）。4 次真机误收尾里 3 次属此列，toolCallSeen 对它们无效。
      // 两者都是「重排+return」自续轮询（同权限卡让位模式）：清账后下一轮
      // 自然恢复判定，收尾延迟上界 = 最后活动后 15s(相位) + 15s(静默窗)。
      if (this.toolCallSeen.size > 0 || this.requestInFlight) {
        this.armAgentSettleFallback();
        return;
      }
      if (Date.now() - this.lastActivityAt < AGENT_SETTLE_FALLBACK_MS) {
        this.armAgentSettleFallback();
        return;
      }
      log.warn('engine.claude', 'background agents settled but no injected turn followed — finishing turn', {
        turnId: this.turnId,
      });
      const merged = this.mergeHeldUsage(undefined, undefined);
      this.finishTurn('end_turn', undefined, merged.usage ?? this.lastUsage, merged.durationMs);
    }, AGENT_SETTLE_FALLBACK_MS);
    this.agentSettleTimer.unref?.();
  }

  /** 一次 result 的用量推进挂起池：三桶相加、缓存归一、调用计数、**按模型分账**
   *  都交给共享件（`inputTokens` 已含缓存，故按**已归一**语义入池，见 turnUsage 的
   *  `normalizeBreakdown` 注释：归一不对加法成立）。
   *
   *  分账走 `feedUsage`：带 `byModel` 的回合（主线程 + 子代理）逐段入池，
   *  段 `calls` 之和与行级 `apiCalls` 的差额补一次「只计数」的喂 —— 段与总量
   *  都不为分段让步。 */
  private holdResultUsage(usage: UsageInfo | undefined): void {
    feedUsage(this.turnUsage, usage, { mode: 'hold' });
  }

  /** 挂起期 result 的用量/耗时累积（真正收尾时 mergeHeldUsage 合并成一行统计）。 */
  private accumulateHeldResult(usage: UsageInfo, durationMs: number | undefined): void {
    this.holdResultUsage(usage);
    this.heldDurationMs += durationMs ?? 0;
  }

  /** 合并挂起期累积用量进本次收尾 result（并入即清空 —— 挂起池不可能跨回合残留）。 */
  private mergeHeldUsage(usage: UsageInfo | undefined, durationMs: number | undefined): { usage: UsageInfo | undefined; durationMs: number | undefined } {
    const d = this.heldDurationMs;
    this.heldDurationMs = 0;
    this.holdResultUsage(usage);
    const merged = this.turnUsage.finish();
    const totalDuration = (durationMs ?? 0) + d;
    return { usage: merged, durationMs: totalDuration > 0 ? totalDuration : undefined };
  }

  // -------------------------------------------------- 后台任务挂起账本
  // tool_use 嗅探 started + task_notification terminated + 注入回合消费 pending；
  // 「消停」判定与完成语义延迟的契约见 types.ts background.status / turn.ended.backgroundPending。

  /** 后台任务启动嗅探（started 支路）：主线程 Bash / Agent（Task）工具入参
   *  run_in_background===true → 登记 +1 并广播快照。协议事实以本机包源为准
   * （2.1.220 sdk-tools.d.ts：BashInput/AgentInput 均有 run_in_background）。
   *  AgentInput 文档称「缺省即后台」——省略该参的隐式异步派发刻意不计：误计
   *  同步执行会永久泄漏存活数（同步收卡走 tool_result，永无 task_notification），
   *  其终态走 onTaskTerminated 的幽灵补偿（pending 照 +1），语义仍闭合。
   *  按 toolUseId 去重（防御同一 tool_use 块重复到达）。 */
  private sniffBackgroundToolUse(id: string, name: string, input: Record<string, unknown>, title: string): void {
    // Monitor 是长驻观察：无论前台阻塞还是后台派发，都按真后台任务入账 ——
    // 否则主回合结束后账本归零，空闲回收会把仍在盯的引擎进程杀掉。
    const isMonitor = name.toLowerCase() === 'monitor';
    if (!isMonitor && input.run_in_background !== true) return;
    if (!isMonitor && !/^bash$/i.test(name) && !isSubagentTool(name)) return;
    // 去重（同 tool_use 块重复到达）+ 计数 + started 快照由账本一体完成。
    if (!this.bg.register(id, { title })) return;
    // 下面两张表是 claude 私有的**分类**台账，与账本的「存活」生命周期不同：
    // bgSniffedToolUses 标记「本 tool_use 由嗅探认定为后台」（收卡路径据此分流，
    // 活到卡收完）；bgTaskToolUses 标记「真·后台任务」（只有它允许动账本 + 播公告）。
    this.bgSniffedToolUses.add(id);
    this.bgTaskToolUses.add(id);
    this.bgTaskTitles.set(id, title);
    log.info('engine.claude', 'background task start sniffed from tool args', { alive: this.bg.alive, toolUseId: id, monitor: isMonitor || undefined });
  }

  /** 后台任务终态（task_notification = terminated 支路）：账本按 `'compensate'` 档
   *  减记 —— 隐式后台派发 / 嵌套子代理的任务未嗅探到 started，`alive` 已为 0 也
   *  照加 pending 并广播，否则这次完成永远等不到接续（比提前报喜更糟）。
   *  标题在 `settle` 前取出（`bgTaskTitles` 是 claude 私有的公告名表）。 */
  private onTaskTerminated(toolUseId: string): void {
    const title = this.bgTaskTitles.get(toolUseId);
    this.bgTaskTitles.delete(toolUseId);
    this.bg.settle({ title, onUnderflow: 'compensate' });
  }

  /** 注入/接续回合开始 = 认领一个待接续结果；无可领时把存活账清零收账 ——
   *  CLI 只在后台任务有终局后才自起注入回合，其到来本身就是完成信号
   *  （顺带收掉嗅探漏计/多任务残账）。两个调用点：空闲 init 起的独立注入回合
   *  （beginInjectedTurn）与挂起回合内的 init（合并播报，不另起回合）。
   *  归零补发 `reset` 的理由（徽章不滞留、不能用 terminated 重复播公告）见共享件。 */
  private settleBackgroundOnContinuation(): void {
    this.bg.settleOnContinuation();
  }

  /** 账本归零并广播 reset 自愈渲染层：引擎（重）spawn 新事件代级，或用户中止
   *  收尾（被打断回合里的后台任务随引擎回合陪葬，永等不到 task_notification）。 */
  private resetBackgroundLedger(reason: 'spawn' | 'interrupted' = 'spawn'): void {
    const had = this.bg.hasPending();
    this.bg.rollback();
    // 账本之外的 claude 私有台账：公告名表与真·后台登记集随代级一并清。
    this.bgTaskTitles.clear();
    this.bgTaskToolUses.clear();
    if (had) log.info('engine.claude', 'background ledger reset', { reason });
  }

  /** 回合收尾快照：引擎侧仍有未完结的后台工作（存活 / 已完成待接续）。
   *  **Monitor 只计「引擎活性」不计「回合未消停」**：长驻观察可跑 30 分钟（persistent
   *  型到会话结束），若按普通后台任务挂起回合完成语义，统计行/完成通知/队列派发
   *  会被整段监控期压住。它仍占 `alive` —— SessionManager 的 canSuspendAdapter
   *  据此保住引擎进程，监控不会被空闲回收杀掉。 */
  private hasBackgroundPending(): boolean {
    if (this.bg.pending > 0) return true;
    let aliveMonitors = 0;
    for (const id of this.monitorCards.keys()) {
      if (this.bg.isAlive(id)) aliveMonitors += 1;
    }
    return this.bg.alive > aliveMonitors;
  }

  /** 进程退出时收敛仍开着的子代理卡与后台命令卡（后台任务随引擎进程陪葬，
   *  永无终态事件）。 */
  private cancelOpenSubagentCards(): void {
    // Monitor 与子代理同属「会话终止时收卡」的生命周期；放在同一个出口避免漏接。
    this.cancelOpenMonitorCards();
    for (const [id, card] of this.subagentCards) {
      // 卡要收 canceled 了：先兑现尾条（`close`），再停表。
      card.stream.close();
      // 未接入（会话终止兜底收卡走 cancel 路径；第一刀不含 sweepOpen 收尾）。
      const closed = buildToolCard({
        turnId: this.turnId,
        toolCallId: id,
        status: 'canceled',
        content: buildToolContent({ background: false }),
      });
      if (closed) this.emit(closed);
    }
    this.subagentCards.clear();
    // 后台**命令**卡（派发侧刻意保持 in_progress）同样要收：turn.ended 兜底显式
    // 豁免 background 卡、账本 reset 又只清计数不收卡 —— 这里不收就永久转圈。
    // 覆盖两种陪葬路径（child exit / restartForPendingAgents）。
    for (const id of this.bgSniffedToolUses) {
      // 未接入（会话终止兜底收卡走 cancel 路径；第一刀不含 sweepOpen 收尾）。
      const closed = buildToolCard({
        turnId: this.turnId,
        toolCallId: id,
        status: 'canceled',
        content: buildToolContent({ background: false, receipt: false }),
      });
      if (closed) this.emit(closed);
    }
    this.bgSniffedToolUses.clear();
    this.bgTaskTitles.clear();
    this.bgReceiptTombstones.clear();
    for (const pc of this.pendingClose.values()) clearTimeout(pc.timer);
    this.pendingClose.clear();
    this.asyncTaskIds.clear();
    this.taskIdToToolUse.clear();
    this.closedSubagentToolUses.clear();
  }

  /** reset/dispose/进程退出：收掉仍开着的 Monitor 卡并结清账本（长驻观察随会话终止）。 */
  private cancelOpenMonitorCards(): void {
    for (const [id, entry] of this.monitorCards) {
      this.bgSniffedToolUses.delete(id);
      this.bgTaskToolUses.delete(id);
      this.bgTaskTitles.delete(id);
      // 取消 = 任务没跑完，用 revoke（不发「已完成」公告）减记存活数；
      // 不在这里 settle：调用方随后会 resetBackgroundLedger/quietReset 归零，
      // 逐卡 settle 会发 terminated，造成「取消也播报后台任务已完成」的假报喜。
      this.bg.revoke(id);
      const elapsedMs =
        entry.monitor.elapsedMs ??
        (entry.monitor.startedAt !== undefined ? Math.max(0, Date.now() - entry.monitor.startedAt) : undefined);
      const monitor = elapsedMs !== undefined ? { ...entry.monitor, elapsedMs } : entry.monitor;
      // 未接入（会话终止兜底收卡走 cancel 路径；第一刀不含 sweepOpen 收尾）。
      const card = buildToolCard(
        {
          turnId: this.turnId,
          toolCallId: id,
          title: entry.title,
          toolKind: 'other',
          toolName: 'Monitor',
          status: 'canceled',
          content: buildToolContent({ monitor, background: false }),
        },
        { cwd: this.opts.cwd, cleanTitle: 'execute-only' },
      );
      if (card) this.emit(card);
    }
    this.monitorCards.clear();
    this.monitorTaskIdToToolUse.clear();
  }

  /** 进程退出/会话关闭时把未收尾的 WorkflowCard 收为 canceled。 */
  private cancelOpenWorkflowCards(): void {
    for (const [id, view] of this.workflowViews) {
      // 与通知/拒绝路径同一份收口真源：只改 run 状态会留下「已取消 + 成员行永久
      // 转圈」的卡。进程退出/`/clear` 后通常不会再有 turn.ended 兜底，只能靠下一次
      // 加载期收敛 —— 而那张卡在重开前一直是转的（用户 2026-10-21 报障的同型形态）。
      Object.assign(view, settleWorkflowView(view, 'canceled'));
      this.emitWorkflow(id);
    }
    this.workflowViews.clear();
    this.workflowTaskIdToToolUse.clear();
    this.workflowToolUseToTaskId.clear();
    this.activeWorkflowToolUseId = undefined;
  }

  /** init 的 MCP 健康回显（2.1.251 本机实测，scripts/_probe-mcp-err 形态）：
   *  mcp_servers = [{name,status}] —— 连接失败 status='failed'；
   *  mcp_server_errors = [{name,type:'invalid_config',message}]（2.1.219+）——
   *  --mcp-config 里配置校验不过关被整体跳过的条目：不进 mcp_servers，不看它
   *  就无声消失。两类合并发一次非致命 error 提示（mcpFailureReported 节流，
   *  init 每回合重发防刷屏）；已连接服务器的 mcp__ 工具直接能用。 */
  private reportMcpStatus(rawServers: unknown, rawErrors: unknown): void {
    if (this.mcpFailureReported) return;
    const failed = (Array.isArray(rawServers) ? (rawServers as Array<Record<string, unknown>>) : [])
      .filter((s) => String(s.status ?? '') === 'failed')
      .map((s) => String(s.name ?? '?'));
    const invalid = (Array.isArray(rawErrors) ? (rawErrors as Array<Record<string, unknown>>) : [])
      .map((e) => String(e.name ?? '?'));
    if (!failed.length && !invalid.length) return;
    this.mcpFailureReported = true;
    const parts: string[] = [];
    if (failed.length) parts.push(L(`连接失败：${failed.join('、')}`, `connection failed: ${failed.join(', ')}`));
    if (invalid.length) parts.push(L(`配置无效被跳过：${invalid.join('、')}`, `skipped (invalid config): ${invalid.join(', ')}`));
    this.emit({
      type: 'error',
      source: 'client',
      message: L(
        `MCP 服务器${parts.join('；')}（不影响其余功能，检查其命令/环境后重开会话）。`,
        `MCP server ${parts.join('; ')} (other features unaffected — check its command/env, then reopen the session).`,
      ),
    });
  }

  /** stream_event：Anthropic SSE 原始块。只取增量 delta 做流式展示（子代理转发的
   *  delta 聚到对应 Task 卡进度行，不进主正文流），
   *  完整块（assistant/user）另走 handleMessage（工具调用/最终文本）。
   *  另从 message_start/message_delta 提取单次 usage（ContextRing 口径，见下）。 */
  private handleStreamEvent(event: Record<string, unknown> | undefined, subagentId?: string): void {
    if (!event) return;
    // 内部 /effort 等静默命令进行中：不泄露其流式输出。
    if (this.internalCommandDone) return;
    const turnId = this.turnId;
    const etype = String(event.type ?? '');
    // 单次上下文占用提取：官方 API 的 usage 在 message_start（message_delta 只补
    // output）；MiniMax 等 Anthropic 兼容端点相反 —— message_start 恒 0，全部 usage
    // 在流末 message_delta（2026-08-19 实测。此形态下 CLI 转发的 assistant 快照
    // usage 恒 0，只认快照会让 lastApiInputTokens 永不更新，result 兜底成回合
    // 累计值把 ContextRing 撑到 180% 假红）。两处都取、>0 才更新，天然兼容两种
    // 端点；子代理调用是独立上下文，不混入主线程占用。
    if (!subagentId && (etype === 'message_start' || etype === 'message_delta')) {
      const su = (etype === 'message_start'
        ? (event.message as Record<string, unknown> | undefined)?.usage
        : event.usage) as Record<string, unknown> | undefined;
      const input = num(su?.input_tokens) ?? 0;
      const cacheRead = num(su?.cache_read_input_tokens) ?? 0;
      const cacheCreate = num(su?.cache_creation_input_tokens) ?? 0;
      if (input + cacheRead + cacheCreate > 0) {
        this.lastApiInputTokens = input + cacheRead + cacheCreate;
      }
    }
    if (etype !== 'content_block_delta') return; // start/stop/message_* 由完整块覆盖
    const delta = event.delta as Record<string, unknown> | undefined;
    if (!delta) return;
    const dtype = String(delta.type ?? '');
    if (dtype === 'text_delta') {
      const text = String(delta.text ?? '');
      if (text) {
        this.turnOutputChars += text.length;
          if (subagentId) {
            this.markSubagentDelta(subagentId, 'text');
            this.pushSubagentLine(subagentId, text, false, 'text', { kind: 'text', title: text.slice(0, 200), ts: Date.now() });
            // `line: false`：行进度的行源是本适配器自己的 textBuf/thinkBuf（text 全文
            // 累积、think 小窗，见 pushSubagentLine），不是共享件那份共用尾缓冲 ——
            // 关掉自动行推导，行只由 pushSubagentLine 的 setLine 下发。
            this.subagentStream(subagentId)?.pushText(text, { line: false });
          } else this.emit({ type: 'text.delta', turnId, text });
      }
    } else if (dtype === 'thinking_delta') {
      const text = String(delta.thinking ?? '');
      if (text) {
          if (subagentId) {
            this.markSubagentDelta(subagentId, 'think');
            this.pushSubagentLine(subagentId, text, false, 'think', { kind: 'think', title: text.slice(0, 200), ts: Date.now() });
            this.subagentStream(subagentId)?.pushThink(text, { line: false });
          } else this.emit({ type: 'thinking.delta', turnId, text });
      }
    }
    // input_json_delta（工具参数流）不逐字渲染 — 等 assistant 完整块的 tool_use。
  }

  /** 完整消息块：assistant 的 tool_use / 最终 text；user 的 tool_result。
   *  subagentId 非空 = 子代理（Task）转发，工具标题加 ↳ 前缀区分。 */
  private handleMessage(role: string, message: Record<string, unknown> | undefined, subagentId?: string, structuredToolUseResult?: unknown): void {
    if (!message) return;
    // 内部静默命令进行中：不泄露其工具/文本块。
    if (this.internalCommandDone) return;
    // 逐调用计数（见 apiCallIdsByModel 注释）：主线程与子代理转发帧**同样计入** ——
    // 子代理那几次调用同样是本回合真实发生的计费请求。在过滤/分流**之前**收集：
    // 下面的分支只取「主线程 usage」或「子代理模型」，两条路都拿不到完整调用面。
    if (role === 'assistant') {
      const msgId = str(message.id);
      const frameModel = str(message.model);
      // `model: "<synthetic>"` 是 CLI 本地合成帧（斜杠命令就地回显 / 中断通告），
      // 不是一次真实 API 调用（零 usage、零计费）：登记它会虚增逐调用计数（幽灵
      // apiCalls=1），更会撑破 `isStaleInternalCommandResult` 的「本回合零活动」
      // 判据 —— 迟到回执的随行回显总比其 result 早一拍到（2026-10-15 探针实捕
      // 帧序 assistant<"synthetic"> → result{num_turns:0}），吞帧守卫被自家回显
      // 毒化漏吞，产出复制全会话历史用量的 0.1s 幽灵统计行（会话 287ddc51 turn 3）。
      if (msgId && frameModel && frameModel !== '<synthetic>') {
        const base = callMatchKey(frameModel);
        let ids = this.apiCallIdsByModel.get(base);
        if (!ids) {
          ids = new Set();
          this.apiCallIdsByModel.set(base, ids);
        }
        ids.add(msgId);
      }
    }
    // 主线程 assistant 完整消息携带本次 API 调用的单次 usage：
    // result.usage 是回合累计，不能用于 ContextRing 的 used。
    if (role === 'assistant' && !subagentId) {
      const mu = (message.usage ?? {}) as Record<string, unknown>;
      const input = num(mu.input_tokens) ?? 0;
      const cacheRead = num(mu.cache_read_input_tokens) ?? 0;
      const cacheCreate = num(mu.cache_creation_input_tokens) ?? 0;
      const output = num(mu.output_tokens) ?? 0;
      if (input + cacheRead + cacheCreate + output > 0) {
        this.lastApiInputTokens = input + cacheRead + cacheCreate;
      }
    }
    // **在途记账**（回合中途被杀的账源，见 `turnUsage` 的 `addInFlight` 注释）：
    // claude 的 `result` 帧只在回合正常收尾时到达，而检查点扫描每 30s 取一次快照 ——
    // 此前 `turnUsage` 只由 `result` 喂，中途快照恒 null，进程被杀则该回合消耗整笔丢失
    // （2026-09-26 实测三回合 1.35 亿上行 token 无账）。
    //
    // 去重是**必须**的：同一次 API 调用的 thinking/text/tool_use 多块共用同一份
    // usage，实测 587 个 message.id 里 488 个出现多次 —— 按帧直接累加会翻数倍。
    // 用 `message.id` 作幂等键；无 id 的帧（罕见）按「模型+四元组」指纹兜底。
    // 主线程与子代理转发帧**都喂**：子代理那几次调用同样是本回合真实发生的计费请求
    // （与 `apiCallIdsByModel` 的收集范围一致）。
    if (role === 'assistant') {
      const mu = (message.usage ?? {}) as Record<string, unknown>;
      const input = num(mu.input_tokens) ?? 0;
      const cacheRead = num(mu.cache_read_input_tokens) ?? 0;
      const cacheCreate = num(mu.cache_creation_input_tokens) ?? 0;
      const output = num(mu.output_tokens) ?? 0;
      if (input + cacheRead + cacheCreate + output > 0) {
        // 指纹**只用帧自带字段**（模型名取 `message.model` 的**原值**，不回落
        // `this.resolvedModel`）—— 后者是随 init 变化的可变状态：同一批 id-less 帧
        // 若跨一次模型切换，前后两次算出的指纹会不同 → 同一次调用被计两遍。
        // 实测 1641 帧里 id 缺失为 0（该兜底目前是死路），此处按「不引入双计」写。
        const model = str(message.model) || '';
        const dedupeKey = str(message.id) || `${model}|${input}|${cacheRead}|${cacheCreate}|${output}`;
        if (!this.inFlightFrameIds.has(dedupeKey)) {
          this.inFlightFrameIds.add(dedupeKey);
          this.turnUsage.addInFlight(bucketsToBreakdown({ input, cacheRead, cacheWrite: cacheCreate, output }), {
            calls: 1,
            ...(model ? { model } : {}),
          });
        }
      }
    }
    // 子代理实时模型：转发消息自带 message.model（真机实测 `stealth/union-alpha`），
    // 比收卡时 tool_use_result.resolvedModel 早得多 —— 卡还在跑就能点亮模型徽标，
    // 不必等结束（旧实现运行中只有类别徽标，右侧模型位看着像空的）。
    // 增量帧不带 status：元数据帧不二次收敛卡片状态（同迟到报告先例）。
    if (role === 'assistant' && subagentId) {
      const model = str(message.model);
      const card = this.subagentCards.get(subagentId);
      if (model && card && !card.model) {
        card.model = model;
        this.auditSubagentModelDrift(subagentId, card);
        const metaFrame = buildToolCard({
          turnId: this.turnId,
          toolCallId: subagentId,
          content: buildToolContent({ subagent: this.subagentCardMeta(card) }),
        });
        if (metaFrame) this.emit(metaFrame);
      }
    }
    const turnId = this.turnId;
    const content = message.content;
    if (!Array.isArray(content)) return;
    for (const block of content as Array<Record<string, unknown>>) {
      const btype = String(block.type ?? '');
      if (btype === 'tool_use') {
        this.emitToolUse(block, turnId, subagentId);
      } else if (btype === 'tool_result') {
          this.emitToolResult(block, turnId, subagentId, structuredToolUseResult);
      } else if (btype === 'text' && role === 'assistant') {
        // 主线程：流式 delta 已逐字推送，完整 text 块不重复 emit（防双显）。
        // 子代理（Task）：CLI 2.1.x 的 --forward-subagent-text 以「完整 assistant
        // 消息」转发子代理正文（非 stream_event delta），必须在此驱动卡内进度行
        // 并累积摘要缓冲 —— 否则子代理正文被写死缓冲、永不显示（回归锚点）。
        if (subagentId) {
          // 双通道并存的 CLI 版本：delta 已逐字送达同一份正文，完整块再推一次会让
          // 展开区正文翻倍（对齐主线程「完整 text 块不重复 emit」防双显）；未见
          // delta 时完整块仍是唯一来源（2.1.x --forward-subagent-text 回归锚点）。
          if (!this.subagentCards.get(subagentId)?.sawTextDelta) {
            const text = String(block.text ?? '');
            this.pushSubagentLine(subagentId, text, false, 'text', { kind: 'text', title: text.slice(0, 200), ts: Date.now() });
            this.subagentStream(subagentId)?.pushText(text, { line: false });
          }
        }
        // plan 模式的计划不经正文：写计划文件后由 ExitPlanMode 呈现，宿主侧
        // 注入 input.plan → emitToolUse 投 plan.document；最终文本只是普通回复。
        return;
      } else if (btype === 'thinking') {
        // 子代理 thinking 块（同一 flag 转发 "text and thinking blocks"）——
        // 主线程思考已由 stream_event thinking_delta 推送，这里只处理子代理。
        // 子代理 thinking 同 text：delta 已送达时完整块跳过（防展开区翻倍）。
        if (subagentId && !this.subagentCards.get(subagentId)?.sawThinkDelta) {
          const thinking = String(block.thinking ?? '');
          if (thinking) {
            this.pushSubagentLine(subagentId, thinking, false, 'think', { kind: 'think', title: thinking.slice(0, 200), ts: Date.now() });
            this.subagentStream(subagentId)?.pushThink(thinking, { line: false });
          }
        }
        return;
      }
    }
  }

  /** 登记子代理内部 tool_use id（有界 FIFO）：task_started 认领闸门的负向判据。 */
  private rememberSubagentToolUse(id: string): void {
    if (!id) return;
    this.subagentToolUseIds.add(id);
    while (this.subagentToolUseIds.size > MAX_SUBAGENT_TOOL_IDS) {
      const oldest = this.subagentToolUseIds.values().next().value;
      if (oldest === undefined) break;
      this.subagentToolUseIds.delete(oldest);
    }
  }

  /** tool_use 开卡：先经 registry 建卡/合并，再由 registry 的当前状态构造事件帧。
   *
   *  claude 的 `tool.upsert` 事件是**补丁语义**（expected 逐帧记录：终态帧只回本帧
   *  新增的 `status`/`text` 等，开卡时的 diff/任务书由 messageFold 合并保活），所以
   *  只有开卡帧能整卡发出；终态帧的构造见 `settleToolCard`。 */
  private openToolCard(frame: ToolCardFrame, opts: ToolCardOpts): ToolUpsertEvent | undefined {
    if (!frame.toolCallId) return buildToolCard(frame, opts);
    const state = this.toolCards.upsert(frame.toolCallId, frame.turnId, {
      toolName: frame.toolName,
      toolKind: frame.toolKind,
      title: frame.title,
      status: frame.status,
      content: frame.content,
      locations: frame.locations,
    });
    return buildToolCard(
      {
        turnId: state.turnId,
        toolCallId: state.toolCallId,
        ...(state.toolName === undefined ? {} : { toolName: state.toolName }),
        ...(state.toolKind === undefined ? {} : { toolKind: state.toolKind }),
        ...(state.title === undefined ? {} : { title: state.title }),
        // 开卡帧必带 status；用 registry 归一化后的值（缺省 in_progress）。
        status: state.status,
        ...(state.content === undefined ? {} : { content: state.content }),
        ...(state.locations === undefined ? {} : { locations: state.locations }),
      },
      opts,
    );
  }

  /** tool_result 终态：经 registry.settle 合并后再发帧。
   *
   *  **不改事件形状**：终态帧仍只携带 `status` + 本帧 content 补丁（claude 的
   *  渲染层靠 messageFold 合并开卡结构）。这里用 settle 前后状态做**结构守卫**：
   *  正常 merge 下开卡 content 键一个不少（lost 恒为空），发射帧与迁移前逐字段等价；
   *  若 registry 的 merge 退化成「整卡重建」，把丢失的开卡键并回本帧补发，卡片不再
   *  静默丢 diff / 任务书（正是本内核要防的事故形态）。
   *
   *  跨回合/跨代迟到终态（开卡帧已随 `clear()` 作废）：显式走 `openAndSettle` 单帧
   *  全量，保持迁移前「终态帧可自成一卡」的行为，不因内核接入丢卡。 */
  private settleToolCard(
    frame: Pick<ToolCardFrame, 'turnId' | 'toolCallId'>,
    patch: ToolCardPatch,
    opts: ToolCardOpts,
  ): ToolUpsertEvent | undefined {
    if (!frame.toolCallId) return buildToolCard(frame, opts);
    const existing = this.toolCards.get(frame.toolCallId);
    if (existing === undefined) {
      const state = this.toolCards.openAndSettle(frame.toolCallId, frame.turnId, patch);
      return buildToolCard(
        {
          turnId: frame.turnId,
          toolCallId: frame.toolCallId,
          status: state.status,
          ...(state.content === undefined ? {} : { content: state.content }),
        },
        opts,
      );
    }
    const before = existing.content;
    // 卡片属于开卡回合：后台任务可能在后续回合收尾，registry 不允许跨回合写。
    const state = this.toolCards.settle(frame.toolCallId, existing.turnId, patch);
    const lost = lostToolContentKeys(before, state.content);
    let content = patch.content;
    if (lost !== undefined) {
      // 只可能在 registry merge 退化时命中（正常 merge 不丢键）：留痕并把结构补回本帧。
      log.warn('engine.claude', 'tool card settle lost open structure — repaired in frame', {
        toolCallId: frame.toolCallId,
        keys: Object.keys(lost).join(','),
      });
      content = { ...lost, ...patch.content };
    }
    return buildToolCard(
      {
        // 事件 turnId 保持本帧的回合号（registry 内部归属开卡回合，二者可不同 ——
        // 后台任务卡在后续回合收尾时既有行为就是发当前回合）。
        turnId: frame.turnId,
        toolCallId: frame.toolCallId,
        status: state.status,
        ...(content === undefined ? {} : { content }),
      },
      opts,
    );
  }

  private emitToolUse(block: Record<string, unknown>, turnId: number, subagentId?: string): void {
    const id = String(block.id ?? '');
    if (subagentId) this.rememberSubagentToolUse(id);
    const name = String(block.name ?? '');
    const input = (block.input ?? {}) as Record<string, unknown>;
    const kind = mapToolKind(name);
    const subject = toolSubject(name, input);
    // 计划类投射仅认主线程（子代理转发的 ExitPlanMode/TodoWrite 不进计划面板）。
    if (!subagentId) {
      // ExitPlanMode 工具 = 计划提交 → 投 plan.document（计划文档通道，与 codex 原生
      // Plan item 同构），**不投 plan.update**：待办槽唯一语义是「引擎原生原子任务
      // 清单」，把计划正文按行正则拆成 entries 会让整篇方案文档冒充待办（事故实测：
      // 36 行计划被拆成 36 条全 pending 的「待办 0/36」散文卡；且全 pending 永不满足
      // planVisibility 的全完成自隐条件，长期挂在输入框上方、新回合反复弹出）。
      // 交互会话下计划全文另经 permission.request(planReview).body 落同文 planDoc 卡
      // （chatStore 按文本去重，不会双卡）；无人值守（赛马）会话自动批准、不挂审批卡，
      // 这条 plan.document 是该场景下计划唯一的可见通道。
      if (name === 'ExitPlanMode' || name === 'exit_plan_mode') {
        // 双键容忍与审批门同源（control_request 侧读 plan ?? planText）：任一键
        // 拿不到就会让无人值守会话的计划彻底失明（该场景没有审批卡兜底）。
        const planText = String(input.plan ?? input.planText ?? '');
        if (planText) this.emit({ type: 'plan.document', turnId, text: planText });
      }
      // TodoWrite 工具 = 任务清单 → plan.update（与 kimi/codex 的 plan 观感对齐）。
      // （2.1.x 旧版工具；当前 CLI 已被下方 Task* 工具族取代，保留兼容旧版。）
      if ((name === 'TodoWrite' || name === 'todo_write') && Array.isArray(input.todos)) {
        const entries = (input.todos as Array<Record<string, unknown>>).map((td) => ({
          content: String(td.content ?? td.activeForm ?? ''),
          status: normalizeTodoStatus(String(td.status ?? 'pending')),
        }));
        if (entries.length) this.emit({ type: 'plan.update', turnId, entries });
      }
    }
    // Claude 2.1.220 实测：TodoWrite 已从工具表移除，任务清单改由 Task* 工具族
    // 增量维护（TaskCreate {subject,description} / TaskUpdate {taskId,status|
    // deleted} / TaskList / TaskGet）——跨回合持久、免权限、主/子代理共享同一
    // 编号空间，引擎不推快照（子代理转发的消息同样进这里，不可按 subagentId
    // 过滤）。聚合投射计划面板，工具卡不再出（对齐 kimi/codex 的 plan 观感）。
    if (name === 'TaskCreate' || name === 'TaskUpdate' || name === 'TaskGet' || name === 'TaskList') {
      this.handleTaskToolUse(id, name, input, turnId);
      return;
    }
    // 动态工作流（Workflow 工具）：开一张聚合卡；真实运行生命周期由
    // task_started / task_progress / workflow_agent / task_notification 驱动。
    if (!subagentId && isWorkflowToolName(name)) {
      this.ensureWorkflowView(id, str(input.name) || 'Workflow', str(input.description));
      this.emitWorkflow(id);
      return;
    }
    // 命令类卡标题走 @shared/shellCommand 展示标签（剥 shell 包装 / 引擎自加的
    // `cd <cwd>;` 前缀）—— 全仓既有契约（tool.upsert.title = 显示标签），此前
    // 本适配器是唯一漏接的（codex / kimi / omp / KAP / dsh 均已接入）。卡面标题
    // 现由 buildToolCard 按 `cleanTitle: 'execute-only'` 就地清洗；baseTitle 仍
    // 在此预计算 —— 后台公告（bgTaskTitles / started 快照 / 子代理进度行）要的是
    // 同一份清洗结果，不走卡片构造。
    const baseTitle =
      kind === 'execute' && subject ? (shellCommandTitle(subject, { cwd: this.opts.cwd }) || subject) : (subject ?? name);
    // 子代理（Task/Agent）转发的内部工具调用：只投父卡进度行，不进主时间线 ——
    // 主正文流式输出途中每个转发工具卡都会 endStreaming 劈开段落、且回合结束后
    // 仍在旧回合统计行后长尾堆积（多后台 subagent 事故实测）；嵌套子代理（转发
    // 的 Task/Agent）同理只留一行进度，其内部事件不再展开。
      if (subagentId) {
        const detail = JSON.stringify(input).slice(0, 300);
        this.pushSubagentLine(subagentId, `↳ ${baseTitle}`, true, 'tool', { kind: 'tool_call', title: baseTitle, detail, ts: Date.now() });
        // 过程流：工具名 + 入参原文（旧实现只留 300 字摘要，展开区看不出调了什么）。
        // 入参**不计大小全文**交给共享件（旧口径 truncateMiddle 到 2000 已废 ——
        // 2026-09-23 用户要求数据层去截断；共享件本就不截工具文本）。
        this.subagentStream(subagentId)?.pushToolCall({
          toolCallId: id,
          toolName: name,
          input: JSON.stringify(input),
          toolKind: kind,
        });
        return;
      }

    // 后台任务标题登记：嗅探（run_in_background）与 task_started is_backgrounded
    // 两条登记路径共用同一数据源。只记「必有终态通知」的调用 —— 短前台 Bash
    // 永无 task_notification，登记了无从清理（见 handleTaskNotification 的无条件
    // 清理）；Agent 每次派发必发通知，故一并登记（前台同步 Agent 被打断的漏清理
    // 由子代理收卡点兜住）。
    const isMonitor = name.toLowerCase() === 'monitor';
    const bgTitle =
      isSubagentTool(name) || input.run_in_background === true || isMonitor
        ? (backgroundTaskTitle(name, input, this.opts.cwd) ?? baseTitle)
        : undefined;
    if (bgTitle) this.bgTaskTitles.set(id, bgTitle);
    // 后台任务启动嗅探（Bash/Agent 入参 run_in_background===true → started 入账；
    // Monitor 是长驻观察，无论前台阻塞还是后台派发都按真后台任务入账，防空闲回收误杀）。
    this.sniffBackgroundToolUse(id, name, input, bgTitle ?? baseTitle);
    this.toolCallSeen.add(id);
    const cardContent = toolInputContent(name, input);
    if (isMonitor && cardContent?.monitor) {
      this.monitorCards.set(id, { title: bgTitle ?? baseTitle, monitor: cardContent.monitor, eventCount: 0 });
    }
    // `tool_use_summary` 的认领台账：只记**真发过卡**的主线程工具（本函数下方早退的
    // Task*/Workflow/子代理内部调用都不到这里）。有界 FIFO —— 长会话里旧 id 被挤出后，
    // 迟到摘要按「无命中」丢弃（宁可少一行，绝不凭空造卡）。
    this.emittedToolIds.add(id);
    while (this.emittedToolIds.size > MAX_EMITTED_TOOL_IDS) {
      const oldest = this.emittedToolIds.values().next().value;
      if (oldest === undefined) break;
      this.emittedToolIds.delete(oldest);
    }
    // 主线程 Task/Agent 工具 = 子代理：登记卡片（后续 parent_tool_use_id 转发
    // 事件聚到这张卡）。注意 2.1.220 线网上工具名可能是 Agent 或 Task（取决于
    // 模型/代理翻译；init 工具表里的 canonical 名是 Task）——两者都认。
    const subagent = isSubagentTool(name);
    if (subagent) {
      const subCard = this.subagentCard(id);
      // 角色名在 tool_use 入参里就有（subagent_type = 引擎侧 agent 名）：开卡即登记，
      // 卡面类别与「配置值 vs 实际值」对账都不必等终态报告里的 agentType（迟到报告
      // 可能只带 resolvedModel 不带 agentType，那条路会漏判）。
      const type = str(input.subagent_type);
      if (type && !subCard.agentType) subCard.agentType = type;
    }
    // 标题传**原始**主体（未清洗）：展示清洗由 buildToolCard 按 `execute-only`
    // 策略就地执行一次 —— 传已清洗过的 baseTitle 会被二次清洗（嵌套 shell 包装
    // 会被剥第二层，与迁移前不等价）。
    const card = this.openToolCard(
      {
        turnId,
        toolCallId: id,
        title: subject ?? name,
        // 子代理卡 toolKind='task'（对齐 kimi/codex 子代理卡口径：TaskCard 渲染、
        // 生命周期由引擎事件驱动 —— 异步卡的真实终态走 task_notification）。
        toolKind: subagent ? 'task' : kind,
        toolName: name,
        status: 'in_progress',
        content: cardContent,
        locations: kind === 'read' && subject ? [subject] : undefined,
      },
      { cwd: this.opts.cwd, cleanTitle: 'execute-only' },
    );
    if (card) this.emit(card);
  }

  /** Task* 工具（2.1.x 任务清单）：不出工具卡，聚合维护 taskEntries 投射 plan.update。 */
  private handleTaskToolUse(id: string, name: string, input: Record<string, unknown>, turnId: number): void {
    this.taskToolCalls.add(id); // tool_result 处跳过工具卡并做结果合并
    if (name === 'TaskCreate') {
      // 引擎分配的数字 id 只出现在 tool_result 文本（"Task #N created successfully"）。
      this.pendingTaskCreates.set(id, { subject: String(input.subject ?? ''), description: str(input.description) });
      return;
    }
    if (name === 'TaskUpdate') {
      const taskId = str(input.taskId);
      if (!taskId) return;
      const status = str(input.status);
      const subject = str(input.subject);
      if (status === 'deleted') {
        this.taskEntries.delete(taskId);
      } else {
        const prev = this.taskEntries.get(taskId);
        this.taskEntries.set(taskId, {
          content: subject ?? prev?.content ?? `#${taskId}`,
          status: status ? normalizeTodoStatus(status) : prev?.status ?? 'pending',
        });
      }
      this.emitTasksPlan(turnId);
    }
    // TaskGet / TaskList：此处只抑制工具卡；TaskList 的快照合并在 tool_result 做。
  }

  /** Task* 的 tool_result：TaskCreate 回填引擎分配 id；TaskList 文本快照作清单真源。 */
  private applyTaskResult(toolUseId: string, content: string, turnId: number): void {
    const created = this.pendingTaskCreates.get(toolUseId);
    if (created) {
      this.pendingTaskCreates.delete(toolUseId);
      // "Task #N created successfully: <subject>" — 数字 id 只在这份文本里。
      const m = /#(\d+)/.exec(content);
      if (m?.[1]) {
        this.taskEntries.set(m[1], { content: created.subject || `#${m[1]}`, status: 'pending' });
        this.emitTasksPlan(turnId);
      }
      return;
    }
    // TaskList 结果逐行 "#N [status] subject"（实测 2.1.220）——全量快照，
    // 覆盖增量视图（含会话恢复后旧任务的回填与 deleted 的权威清理）。
    const lines = [...content.matchAll(/^\s*#(\d+)\s+\[(pending|in_progress|completed)\]\s+(.+)$/gm)];
    if (lines.length) {
      this.taskEntries.clear();
      for (const m of lines) {
        this.taskEntries.set(m[1]!, { content: m[3]!.trim(), status: normalizeTodoStatus(m[2]!) });
      }
      this.emitTasksPlan(turnId);
    }
  }

  /** 当前 Task* 清单（数字 id 升序）→ plan.update。 */
  private emitTasksPlan(turnId: number): void {
    const entries = [...this.taskEntries.entries()]
      .sort((a, b) => Number(a[0]) - Number(b[0]))
      .map(([, e]) => e);
    this.emit({ type: 'plan.update', turnId, entries });
  }

  private emitToolResult(block: Record<string, unknown>, turnId: number, subagentId?: string, structuredToolUseResult?: unknown): void {
    const id = String(block.tool_use_id ?? '');
    // **必须在一切早退分支之前出账**（含下方 Task* / Workflow / 子代理 / 回执 /
    // tombstone 各支路，它们同样 return）：放任何分支之后都会让该 id 永久滞留
    // 在途账 → 兜底守卫永久让位 → 回合收尾悬挂（契约 203 锚点钉死）。
    // **无条件删**（不带 `if (id)`）：入账点 emitToolUse 对畸形空 id 也会
    // `add('')`（那里无 `!id` 守卫），加了条件就会漏删 `''` 而永久泄漏。
    // 与入账点严格配对（那里同样在一切早退之后、无条件执行）。
    this.toolCallSeen.delete(id);
    // 进度元数据随工具结束作废：elapsed 只在进行中有语义（终态不保留假精度），
    // 重试微标同理（任务已结束，不该继续挂着 retry N/M）。
    this.toolProgressSeen.delete(id);
    this.retryToolUses.delete(id);
    if (!id) return;
    const isError = block.is_error === true;
    const content = extractResultText(block.content);
    // Task* 工具：已投射计划面板，不出发卡；成功结果合并进清单（主/子代理共享
    // 同一编号空间，子代理转发的同样合并 —— 必须在下方 subagentId 拦截之前）。
    if (this.taskToolCalls.delete(id)) {
      if (!isError && content) this.applyTaskResult(id, content, turnId);
      else this.pendingTaskCreates.delete(id);
      return;
    }
    // Workflow 工具的 tool_result 只是“已启动/被拒”回执；成功启动后真实终态走
    // task_notification。被拒/失败时立即把 WorkflowCard 收为 failed。
    if (this.workflowViews.has(id)) {
      if (isError) {
        const view = this.workflowViews.get(id)!;
        // 同一收口真源：拒绝/失败也是 run 终态，残留成员必须一起落定（0 成员时无操作）。
        Object.assign(view, settleWorkflowView(view, 'failed'));
        view.error = content || view.error || 'workflow rejected';
        this.emitWorkflow(id);
        this.cleanupWorkflow(id);
        // 派发被拒：回滚账本登记（未登记天然空转；已登记发 reset，不播假喜报——契约 199 不变量）。
        this.bg.revoke(id);
        return;
      }
      // 成功启动回执（status='async_launched'）：携带 **transcriptDir**（子代理逐字转录的绝对
      // 目录，引擎下发、不自行推导 —— runId ≠ task_id，推导必错）。子代理执行过程查看靠它寻址
      // `agent-<agentId>.jsonl`。结构优先从 tool_use_result 取，回执正文有 `Transcript dir: <path>`
      // 时作兜底（旧 CLI / 结构化字段缺失）。
      const view = this.workflowViews.get(id);
      if (view && !view.transcriptDir) {
        const dir =
          pickTranscriptDir(structuredToolUseResult) ??
          (content ?? '').match(/Transcript dir:\s*(\S+)/)?.[1];
        if (dir) {
          view.transcriptDir = dir;
          this.emitWorkflow(id);
        }
      }
      return;
    }
    // 子代理内部工具的转发结果：其工具调用只投了父卡进度行、主时间线无卡，跳过。
      if (subagentId) {
        // 内部工具结果不再丢弃：作为 tool_result 事件进入父卡时间序，detail 截断 300 字符。
        if (content) {
          this.pushSubagentLine(subagentId, `↳ ${content.slice(0, 120)}`, true, 'tool', { kind: 'tool_result', title: content.slice(0, 120), detail: content.slice(0, 300), ts: Date.now() });
          // 过程流：完整结果（远大于摘要的 120/300）—— 展开区才是真正读得到的地方。
          // 结果**不计大小全文**交给共享件（旧口径 truncateMiddle 到 4000 已废 ——
          // 2026-09-23 用户要求数据层去截断）。
          this.subagentStream(subagentId)?.pushToolResult({
            toolCallId: id,
            output: content,
            ok: !isError,
          });
        }
        return;
      }
      // Monitor 工具：2.1.296 的 tool_result 是**派发回执**（MonitorOutput
      // `{taskId, timeoutMs, persistent?}` / 文本 `Monitor started (task …)`），
      // 不是终态；真实事件走 user 消息的 monitorEvent，终态走 task_notification。
      // 旧版/前台形态没有 taskId 时才按终态处理。
      const monitorEntry = this.monitorCards.get(id);
      if (monitorEntry) {
        const structured = (structuredToolUseResult ?? {}) as Record<string, unknown>;
        const taskId =
          str(structured.taskId) ??
          str(structured.task_id) ??
          /Monitor started \(task ([^,)]+)/.exec(content ?? '')?.[1];
        const isDispatchReceipt = taskId != null || /Monitor started \(task /.test(content ?? '');
        if (isDispatchReceipt && !isError) {
          if (taskId) {
            monitorEntry.taskId = taskId;
            this.monitorTaskIdToToolUse.set(taskId, id);
          }
          const timeoutMs = num(structured.timeoutMs) ?? num(structured.timeout_ms);
          if (timeoutMs != null) monitorEntry.monitor = { ...monitorEntry.monitor, timeoutMs };
          // 回执文本不是监控事件：保持 in_progress、不 settle、不切事件。
          return;
        }
        this.monitorCards.delete(id);
        this.bgSniffedToolUses.delete(id);
        this.bgTaskToolUses.delete(id);
        this.bgTaskTitles.delete(id);
        if (taskId) this.monitorTaskIdToToolUse.delete(taskId);
        // 旧形态终态结果可能不带 taskId：用回执/ task_started 登记过的 id 一并清。
        else if (monitorEntry.taskId) this.monitorTaskIdToToolUse.delete(monitorEntry.taskId);
        const exitCode = num(structured.exitCode) ?? num(structured.exit_code);
        const timedOut =
          structured.timedOut === true ||
          structured.timed_out === true ||
          /timed?\s*out|timeout/i.test(content ?? '');
        const lines = (content ?? '').split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean);
        if (lines.length) monitorEntry.eventCount += lines.length;
        const updated: MonitorTaskView = {
          ...monitorEntry.monitor,
          ...(lines.length
            ? { eventCount: monitorEntry.eventCount, lastEvent: lines.at(-1), events: lines.slice(-50) }
            : { eventCount: monitorEntry.eventCount }),
          ...(exitCode !== undefined ? { exitCode } : {}),
          ...(timedOut ? { timedOut: true } : {}),
        };
        if (isError) {
          this.bg.revoke(id);
        } else {
          this.bg.settle({
            key: id,
            title: monitorEntry.title,
            onUnderflow: 'ignore',
            expectContinuation: false,
          });
        }
        // 未接入（Monitor 终态走独立 task 台账；第一刀不含）。
        const card = buildToolCard(
          {
            turnId,
            toolCallId: id,
            title: monitorEntry.title,
            toolKind: 'other',
            toolName: 'Monitor',
            status: isError ? 'failed' : 'completed',
            content: buildToolContent({ monitor: updated, background: false, text: content }),
          },
          { cwd: this.opts.cwd, cleanTitle: 'execute-only' },
        );
        if (card) this.emit(card);
        return;
      }
      if (isError && this.bgSniffedToolUses.delete(id)) {
        this.bgTaskTitles.delete(id);
        this.bgTaskToolUses.delete(id);
        // `revoke` = 出位 + 地板减一 + 广播 **reset**：任务**根本没跑起来**
        // （派发被拒/失败），播 terminated 会假报喜「后台任务已完成」
        // （chatStore.ts:4642-4658）。账本在类型上就不给 revoke 播公告的能力。
        this.bg.revoke(id);
        log.info('engine.claude', 'sniffed background launch rejected/failed  start rolled back', { alive: this.bg.alive, toolUseId: id });
      }
    // 子代理（Task/Agent）卡收结果。
    const subCard = this.subagentCards.get(id);
    if (subCard) {
        // 结构化 AgentOutput：模型/统计/outputFile 从 block 顶层、content 对象或
        // user 消息顶层 tool_use_result 三处兜底提取。
        const meta = extractAgentOutputMeta(block, structuredToolUseResult);
        if (meta) {
          if (meta.model) subCard.model = meta.model;
          if (meta.modelsUsed?.length) subCard.modelsUsed = meta.modelsUsed;
          if (meta.agentType) subCard.agentType = meta.agentType;
          // 元数据齐了就对账（模型可能先到、角色后到，故两处都调，方法内部按模型值幂等）。
          if (meta.totalTokens != null || meta.totalDurationMs != null || meta.totalToolUseCount != null) {
            subCard.stats = {
              totalTokens: meta.totalTokens,
              totalDurationMs: meta.totalDurationMs,
              totalToolUseCount: meta.totalToolUseCount,
            };
          }
        }
      this.auditSubagentModelDrift(id, subCard);
      // 后台异步 Agent：task_started 登记过（**未显式自陈前台**，见该分支的收窄判据
      // —— 注意这与 bgTaskToolUses 的「只认 === true」不同源：缺字段的旧 CLI 进本集合
      // 但不进账本）、或回执文本为「Async agent launched successfully」（2.1.220 实测
      // 模板前缀）= 派发成功而非完成 —— 卡保持 in_progress，真实完成走
      // system/task_notification。回执文本是引擎内部元数据（模板明确禁止引用），不作卡片摘要。
      //
      // 文本前缀那条兜底必须留着（它是「某版本对真后台 Agent 漏发 is_backgrounded」
      // 这一协议退化的唯一通道），但**不得压过结构化证据**：`toolUseResult` 是引擎对
      // 本次结果的直接分类（本机全库实测两种互斥形态，无一例外）——
      //   后台派发回执：`{isAsync:true, status:'async_launched', agentId, outputFile}`（256 例）
      //   前台同步结果：`{status:'completed', agentId, resolvedModel, totalTokens, …}`（148 例，恒无 isAsync）
      // 故「结构化非 async + 终态 status + 带子代理结果字段」= 前台同步结果的确证，
      // 此时即便文本恰好命中前缀也走同步收卡（否则卡会永远停在 in_progress + 挂「后台」标）。
      // `agentId` 单飞子句刻意留宽（语料里 149/149 同步结果都带 status，该子句零样本）：
      // 它是「结果字段在场即非回执」的兜底，误判还需 task_started 同时漏登记（双重退化）。
      // `status:'async_launched'` 单列排除：它是异步派发的**自身**标记，出现即不当同步结果。
      const structured = (structuredToolUseResult ?? {}) as Record<string, unknown>;
      const structuredStatus = typeof structured.status === 'string' ? structured.status : '';
      const structuredSyncResult =
        structured.isAsync !== true &&
        structuredStatus !== 'async_launched' &&
        (structuredStatus === 'completed' ||
          structuredStatus === 'failed' ||
          Object.prototype.hasOwnProperty.call(structured, 'agentId'));
      const explicitAsyncReceipt =
        !structuredSyncResult && (content ?? '').startsWith('Async agent launched successfully');
      if (this.asyncTaskIds.has(id) || explicitAsyncReceipt) {
        this.asyncTaskIds.add(id);
        // 显式异步回执 = 「这确实是后台任务」的确证，补登记进后台账本：这条兼容路径
        // 下（没收到 task_started、入参也没带 run_in_background）若不登记，随后的
        // task_notification 会被新门控挡在账本外（pending / 完成语义退化）。
        // 只认这句回执文本：按 asyncTaskIds.has(id) 登记会把前台 Agent 重新算进
        // 后台账本 —— 本批修的正是它。
        if (explicitAsyncReceipt) this.bgTaskToolUses.add(id);
          if (meta?.outputFile && meta.canReadOutputFile !== false) this.startOutputPolling(id, meta.outputFile);
        // 跨引擎通用 background 标记：渲染层 turn.ended 兜底凭它不提前收敛卡片
        //（与下方 progress upsert 并存，mergeToolContent 是 spread 合并不互冲）。
        const dispatch = buildToolCard({
          turnId,
          toolCallId: id,
          content: buildToolContent({ background: true }),
        });
        if (dispatch) this.emit(dispatch);
        this.pushSubagentLine(id, L('已在后台运行，完成后自动汇报…', 'Running in background — will report back on completion…'), true, 'tool');
        return;
      }
      // 同步子代理收卡（旧协议路径）：结果文本优先；引擎不提供结果摘要时回退
      // 子代理正文缓冲（textBuf 尾部），避免正文累积后随卡片删除而永久丢失。
      // 收卡前 `close()`：先兑现转录尾沿（最后一段正文可能还在节流窗口里）再停表。
      subCard.stream.close();
      this.subagentCards.delete(id);
      // 结果正文在此**一次性**取定（不计大小全文）—— scheduleSubagentClose 会把
      // 这一份存进 pendingClose 并可能重发，故出口处必须原样，不得再动它。
      // 不计大小全文保留（用户 2026-09-23 明确要求）：子代理结果是下游 AI 的行动
      // 依据，截断即无据可依 —— 「数据层不截断」，显示层折叠不在此列。
      const fallback = subCard.textBuf.trim();
      const summary = content ? content : fallback ? fallback : undefined;
        const cardMeta = this.subagentCardMeta(subCard);
        this.scheduleSubagentClose(id, isError, summary, turnId, cardMeta);
      return;
    }
    // 后台子代理的 AgentOutput 迟到补挂：卡已被 task_notification 收走（见
    // closedSubagentToolUses 注释），但模型/统计只在这份 tool_result 里。用**不带
    // status** 的增量 upsert 补挂 —— 带 status 会把已收的卡再收敛一次、与 omp 徽标
    // 契约（04-203 §2.3「严禁携带 status」）相悖。
    if (this.closedSubagentToolUses.has(id)) {
      const prior = this.closedSubagentToolUses.get(id);
      this.closedSubagentToolUses.delete(id);
      const late = extractAgentOutputMeta(block, structuredToolUseResult);
      // 逐字段合并：迟到报告只带部分维度时沿用收卡时的值；显式 0 是有效值
      // （`!== undefined` 判定，不被真假值滤掉），真实统计得以覆盖通知里的 0。
      const pick = <T>(next: T | undefined, prev: T | undefined): T | undefined => (next !== undefined ? next : prev);
      const stats = {
        totalTokens: pick(late?.totalTokens, prior?.stats?.totalTokens),
        totalDurationMs: pick(late?.totalDurationMs, prior?.stats?.totalDurationMs),
        totalToolUseCount: pick(late?.totalToolUseCount, prior?.stats?.totalToolUseCount),
      };
      const sub = toSubagentMeta({
        model: pick(late?.model, prior?.model),
        modelsUsed: pick(late?.modelsUsed?.length ? late.modelsUsed : undefined, prior?.modelsUsed),
        agentType: pick(late?.agentType, prior?.agentType),
        stats,
      });
      if (sub) {
        const lateFrame = buildToolCard({ turnId, toolCallId: id, content: buildToolContent({ subagent: sub }) });
        if (lateFrame) this.emit(lateFrame);
      }
    }
    // 后台 Bash 的**派发回执**：这条 tool_result 只是「命令已在后台起跑」的受理
    // 回执，不是执行结果 —— 卡保持 in_progress（不带 status），真终态由
    // task_notification 收（handleTaskNotification 的 bgSniffedToolUses 支路），
    // 期间靠 content.background 豁免 turn.ended 的兜底收敛（chatStore.ts:5958）。
    // tombstone 命中 = 通知先到并已按真 summary 收卡（乱序）：回执既不能再发派发帧，
    // 也不能落到下面的通用收卡把真 summary 覆盖成回执文案 —— 命中即整体跳过。
    if (this.bgSniffedToolUses.has(id) || this.bgReceiptTombstones.has(id)) {
      if (!this.bgReceiptTombstones.has(id)) {
        const receipt = buildToolCard({
          turnId,
          toolCallId: id,
          content: buildToolContent({
            background: true,
            receipt: true,
            text: L('已在后台运行，完成后自动汇报…', 'Running in background — will report back on completion…'),
          }),
        });
        if (receipt) this.emit(receipt);
      }
      return;
    }
    // 普通工具收卡：即时标终态。经 registry.settle 合并（终态只能补键，不能重建）。
    const status = isError ? 'failed' : 'completed';
    const done = this.settleToolCard(
      { turnId, toolCallId: id },
      {
        status,
        content: buildToolContent({
          // 显式翻回 background：CLI 自动后台化的命令卡在 task_started 挂过该标，
          // 完成时不翻回就会永远挂着 in background（同本文件其余收卡路径的纪律）。
          background: false,
          // 不计大小全文保留（用户 2026-09-23 明确要求）：工具/子代理结果是下游 AI 的
          // 行动依据，截断即无据可依 —— 「数据层不截断」，显示层折叠不在此列。
          text: content ? content : undefined,
        }),
      },
      {},
    );
    if (done) this.emit(done);
  }

  /** 同步子代理（Task）收卡的延迟兑现：等 forward 转发的 text 停止一个 flush 窗口
   *  后再标 completed（pushSubagentLine 里 text 到达会去抖重置）。多并发子代理
   *  各自一槽，互不顶掉。 */
  private scheduleSubagentClose(id: string, isError: boolean, summary: string | undefined, turnId: number, meta?: ToolCallContent['subagent']): void {
    const prev = this.pendingClose.get(id);
    if (prev) clearTimeout(prev.timer);
    const timer = setTimeout(() => {
      this.pendingClose.delete(id);
      // summary / meta 两侧都缺时，原实现建的是 `content: {}`（键恒在）——
      // 逐字等价保留，不让 buildToolContent 的「无内容即 undefined」改事件形状。
      // summary 由调用点（emitToolResult 收卡支路）**已经**取定全文（不计大小、
      // 不截断，见该处注释），这里原样落盘 —— 任何二次加工都会让下游 AI 无据可依。
      const payload = buildToolContent({
        text: summary,
        subagent: meta,
      }) ?? {};
      // 未接入（同步子代理收卡是延迟兑现的终态；第一刀只接通用 tool_result 终态）。
      const closed = buildToolCard({
        turnId,
        toolCallId: id,
        status: isError ? 'failed' : 'completed',
        content: payload,
      });
      if (closed) this.emit(closed);
    }, SUBAGENT_CLOSE_DELAY_MS);
    timer.unref?.();
      this.pendingClose.set(id, { isError, summary, turnId, timer, meta });
  }

  /** 子代理（Task）卡登记（幂等）：Task tool_use 到来即开卡；转发事件防御性补开。 */
  private subagentCard(taskToolUseId: string): ClaudeSubagentCard {
    let card = this.subagentCards.get(taskToolUseId);
    if (card) return card;
    card = {
      textBuf: '', thinkBuf: '', tail: [], events: [],
      // 过程流：条目 / seq / 环形窗口 / 尾沿节流 / 进度行节流全由共享件独占
      // （正文 delta 合并 300ms 下发，结构事件与终态先冲刷尾条；卡终态时 close）。
      stream: new SubagentStream({ emit: (frame) => this.emitSubagentFrame(taskToolUseId, frame) }),
    };
    this.subagentCards.set(taskToolUseId, card);
    return card;
  }

  /** 子代理过程流句柄（未登记 id —— 嵌套子代理等 —— 返回 undefined，事件直接丢弃）。 */
  private subagentStream(subagentId: string): SubagentStream | undefined {
    return this.subagentCards.get(subagentId)?.stream;
  }

  /** 子代理活动 → 卡内进度行（节流 300ms 对齐 kimi/codex 子代理卡；force=工具行立发）。
   *  text/think 分缓冲累积取尾行；tool 直接成行。每行同时累积进 tail（展开看尾部输出）。
   *  只投已登记的主时间线子代理卡：未登记 id（嵌套子代理等）直接丢弃 —— 卡都没建
   *  就发进度会在渲染层造出无标题幽灵卡（toolCallId 当标题的新时间线块）。 */
  private pushSubagentLine(
    taskToolUseId: string,
    text: string,
    force: boolean,
    source: "text" | "think" | "tool",
    event?: SubagentProgressEvent,
  ): void {
    const card = this.subagentCards.get(taskToolUseId);
    if (!card) return;
    let line: string;
    if (source === "tool") {
      line = text;
    } else {
      // text 缓冲同时是**收卡摘要兜底**（引擎不给 tool_result 正文时用它），故不计
      // 大小**全文累积**（用户 2026-09-23 明确要求：子代理结果是下游 AI 的行动依据，
      // 截断即无据可依）—— 「数据层不截断」，显示层折叠不在此列。进度行另取尾部
      // 窗口算（见 SUBAGENT_PROGRESS_LINE_TAIL，那是计算窗口不是截断）。
      // think 只服务进度行，仍走过程流的小窗。
      if (source === "text") {
        card.textBuf += text;
        line = lastLine(card.textBuf.slice(-SUBAGENT_PROGRESS_LINE_TAIL));
      } else {
        card.thinkBuf = (card.thinkBuf + text).slice(-1000);
        line = lastLine(card.thinkBuf);
      }
      if (!line) return;
    }
    if (card.tail[card.tail.length - 1] !== line) {
      card.tail.push(line);
      if (card.tail.length > SUBAGENT_TAIL_MAX) card.tail.shift();
    }
    if (event) {
      card.events.push(event);
      if (card.events.length > SUBAGENT_EVENTS_MAX) card.events.splice(0, card.events.length - SUBAGENT_EVENTS_MAX);
    }
    if (!force) {
      const pc = this.pendingClose.get(taskToolUseId);
      if (pc) this.scheduleSubagentClose(taskToolUseId, pc.isError, pc.summary, pc.turnId, pc.meta);
    }
    // 行的节流与下发交给共享件（300ms 窗口，与转录尾沿同一常量口径）——帧内容
    // 仍由本适配器组装（tail/events/subagent 是 claude 卡特有的载荷）。
    card.stream.setLine(line, { force });
  }

  /** 流式 delta 到达标记（仅 handleStreamEvent 用）：完整块与 delta 双通道并存的
   *  CLI 版本下跳过重复的完整块 —— 同一份正文绝不下发两次。 */
  private markSubagentDelta(taskToolUseId: string, kind: 'text' | 'think'): void {
    const card = this.subagentCards.get(taskToolUseId);
    if (!card) return;
    if (kind === 'text') card.sawTextDelta = true;
    else card.sawThinkDelta = true;
  }

  /** 过程流帧 → 卡内 progress upsert（共享件只给 `{ line, transcript? }`，
   *  claude 的进度帧还带 tail/events/subagent，故在此按帧种类补齐载荷）。
   *  进度行恒取共享件当前行（空串会把卡内实时进度行冲成空白 —— 渲染层 progress
   *  是浅合并覆盖语义）；卡已收/已清理时静默（无主 upsert 会在时间线造幽灵卡）。 */
  private emitSubagentFrame(taskToolUseId: string, frame: SubagentProgressFrame): void {
    const card = this.subagentCards.get(taskToolUseId);
    if (!card) return;
    const built = buildToolCard({
      turnId: this.turnId,
      toolCallId: taskToolUseId,
      content: buildToolContent({
        // 转录帧沿用「行 + 条目」形状；行进帧补上本卡的 tail/events 与元数据
        // （未捕获任何元数据时不显式写 `subagent: undefined`，浅合并会擦掉已有徽标）。
        progress: frame.transcript
          ? frame
          : { ...frame, tail: card.tail.slice(-SUBAGENT_TAIL_EMIT), events: card.events.slice(-SUBAGENT_EVENTS_EMIT) },
        subagent: frame.transcript ? undefined : this.subagentCardMeta(card),
      }),
    });
    if (built) this.emit(built);
  }

  /** 卡片已捕获的实际模型/统计（未捕获字段省略，保持 payload 最小）。 */
  private subagentCardMeta(card: ClaudeSubagentCard): ToolCallContent["subagent"] {
    return toSubagentMeta(card);
  }


  /** 异步子代理 output_file 增量轮询：每秒按 offset 读新增内容并入卡片。 */
  private startOutputPolling(toolUseId: string, path: string): void {
    this.stopOutputPolling(toolUseId);
    const poller = { path, offset: 0, timer: setInterval(() => void this.pollOutputFile(toolUseId), 1000) };
    poller.timer.unref?.();
    this.outputPollers.set(toolUseId, poller);
    log.info('engine.claude', 'subagent output polling started', { toolUseId, path });
    void this.pollOutputFile(toolUseId);
  }

  private async pollOutputFile(toolUseId: string): Promise<void> {
    const poller = this.outputPollers.get(toolUseId);
    if (!poller || this.disposed) return;
    try {
      const handle = await open(poller.path, 'r');
      try {
        const stat = await handle.stat();
        if (stat.size <= poller.offset) return;
        const size = Math.min(stat.size - poller.offset, 256 * 1024);
        const buf = Buffer.alloc(size);
        const { bytesRead } = await handle.read(buf, 0, size, poller.offset);
        if (bytesRead <= 0) return;
        poller.offset += bytesRead;
        const text = buf.toString('utf8', 0, bytesRead);
        const lines = text.split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean);
        for (const line of lines) {
          this.pushSubagentLine(toolUseId, line, false, 'text', { kind: 'text', title: line.slice(0, 200), ts: Date.now() });
        }
      } finally {
        await handle.close();
      }
    } catch {
      /* 文件尚未出现/已删除：下一拍继续；终态或 dispose 会清掉 poller */
    }
  }

  private stopOutputPolling(toolUseId: string): void {
    const poller = this.outputPollers.get(toolUseId);
    if (!poller) return;
    clearInterval(poller.timer);
    this.outputPollers.delete(toolUseId);
    log.info('engine.claude', 'subagent output polling stopped', { toolUseId });
  }

  private stopAllOutputPollers(): void {
    for (const id of [...this.outputPollers.keys()]) this.stopOutputPolling(id);
  }

  /** control_request(can_use_tool)：权限询问。
   *  优先级：
   *   - unattended(赛马) → 一律自动放行（防无人值守死锁）；
   *   - ExitPlanMode（任意交互权限档）→ 弹「计划审批」卡（允许=批准并执行）；
   *   - default → 弹普通权限卡；
   *   - auto/yolo(交互) → 普通工具自动放行（acceptEdits / bypassPermissions）。 */
  private handleControlRequest(ev: Record<string, unknown>): void {
    const request = ev.request as Record<string, unknown> | undefined;
    const requestId = String(ev.request_id ?? '');
    if (!request) {
      compatAudit.record('claude', 'unknown-event', 'control_request:?', ev);
      return;
    }
    const subtype = String(request.subtype ?? '');
    // 用户对话框（2.1.296）：`ProposeGoal` 的一键批准**不走** can_use_tool，
    // 而是 `{subtype:'request_user_dialog', dialog_kind:'goal_proposal',
    // payload:{condition}, tool_use_id}`（二进制 Query 的 onUserDialog 通道）。
    // 旧实现只认 can_use_tool → 模型提议被静默挂起，直到引擎 park 超时按默认值
    // 拒绝（用户永远看不到审批卡）。
    if (subtype === 'request_user_dialog') {
      this.handleUserDialog(requestId, request);
      return;
    }
    if (subtype !== 'can_use_tool') {
      // 其他 server→client 控制请求 — 留账（不猜回包形状：错误回包比延迟更危险）。
      compatAudit.record('claude', 'unknown-event', `control_request:${subtype || '?'}`, ev);
      return;
    }
    const toolName = String(request.tool_name ?? '');
    const input = request.input;
    const isExitPlan = /^exit_?plan_?mode$/i.test(toolName);
    // ProposeSkills 防御性放行：headless（`-p`）实测走普通 tool_use、CLI 自产
    // tool_result（"Shown N skill proposal(s)… do not wait…"），**不发** can_use_tool；
    // 若某版本改走审批通道，也绝不能 park 成权限卡（用户看不到提案、回合卡死）——
    // 直接 allow 并留审计，审核动作交给卡内的保存入口。
    if (isSkillProposalTool(toolName)) {
      // 审计只记摘要：request 里含 proposals[].skillMd / description / evidence 全文，
      // 直接落 compat-audit.jsonl 会违反「日志不记正文」纪律。
      compatAudit.record('claude', 'protocol-mismatch', 'can_use_tool:propose_skills', summarizeProposalInput(input));
      this.respondPermission(requestId, { behavior: 'allow', updatedInput: input });
      return;
    }
    // AskUserQuestion = 模型结构化提问（1-4 问，选项 2-4 个 + Other 自定义）：
    // 交互模式（含 yolo）一律出提问卡 —— 提问不是权限门，bypassPermissions 的
    // CLI 也照常发 can_use_tool（探针实测）；yolo 自动放行会让模型收到空答案
    //（「用户没有回答问题」事故根因）。逐问收集后 allow + updatedInput.answers
    // 注入 —— 答案原文（选项 label 或自定义文本）喂回模型。
    // 仅无人值守（赛马）自动空答放行（不造假答案、防死锁）。
    if (toolName === 'AskUserQuestion') {
      if (this.opts.unattended) {
        this.respondPermission(requestId, { behavior: 'allow', updatedInput: input });
        return;
      }
      this.surfaceQuestionFlow(requestId, input);
      return;
    }
    // ProposeGoal = 模型提议设定会话目标（2.1.296 工具，condition ≤500 字）。
    // 工作流决策门：**不随 auto/yolo 自动放行**（同 ExitPlanMode）—— 目标决定
    // 后续所有回合的收敛条件，不能混进「工具权限档」；否则模型可在用户不知情时
    // 改变整个会话的终止条件。无人值守（赛马）直接拒绝：自动设定目标会让
    // 无人监管的回合无限自驱。
    if (isGoalProposalTool(toolName)) {
      const condition =
        input && typeof input === 'object' ? str((input as Record<string, unknown>).condition)?.trim() : undefined;
      if (this.opts.unattended) {
        this.respondPermission(requestId, {
          behavior: 'deny',
          message: L('无人值守会话不允许设定目标', 'Goal proposals are not allowed in unattended sessions'),
        });
        return;
      }
      this.surfacePermission(
        requestId,
        toolName,
        input,
        L('模型提议设定目标', 'Model proposed a goal'),
        condition ? { body: condition } : undefined,
      );
      return;
    }
    // 无人值守（赛马）：普通工具与计划审批都自动放行，防死锁。
    if (this.opts.unattended) {
      this.respondPermission(requestId, { behavior: 'allow', updatedInput: input });
      return;
    }
    // ExitPlanMode = 计划审批门，不随 auto/yolo 自动放行 —— yolo 管的是
    // 文件/命令权限，不是「计划是否可以进入执行」这一工作流决策。
    // 弹专门卡并附计划全文（允许=批准并执行；拒绝=继续停在 plan）。
    if (isExitPlan) {
      const plan =
        input && typeof input === 'object'
          ? (str((input as Record<string, unknown>).plan) ?? str((input as Record<string, unknown>).planText))
          : undefined;
      this.surfacePermission(requestId, toolName, input, L('批准计划并开始执行？', 'Approve the plan and start executing?'), {
        body: plan,
        planReview: true,
      });
      return;
    }
    // 非 default（auto/yolo 交互）：普通工具自动放行
    //（plan 开启时只读工具无写入风险 / acceptEdits 编辑自动接受）。
    if (this.mode !== 'default') {
      this.respondPermission(requestId, { behavior: 'allow', updatedInput: input });
      return;
    }
    // default 交互：弹普通权限卡。
    this.surfacePermission(requestId, toolName, input, L(`请求使用工具：${toolName}`, `Requesting tool: ${toolName}`));
  }

  /** `request_user_dialog`（引擎 UI 对话框转发）——目前只认 `goal_proposal`。
   *
   *  协议事实（2.1.296 二进制）：工具的 `call()` 直接 `k(pte,…)` 弹 UI，SDK/桥接侧
   *  以 `control_request{subtype:'request_user_dialog', dialog_kind:'goal_proposal',
   *  payload:{condition}}` 下发；回包 `response` 即 dialog 结果
   *  `{approved:boolean, explicit?:boolean}`（`explicit` 只标注「用户明确拒绝」）。
   *
   *  未知 dialog_kind **不回包**：各 kind 的结果 schema 不同，猜错形状比延迟更危险；
   *  引擎有 park deadline，会按安全默认值自行收口。 */
  private handleUserDialog(requestId: string, request: Record<string, unknown>): void {
    const kind = String(request.dialog_kind ?? '');
    if (kind !== 'goal_proposal') {
      // 未知 dialog 不能只记审计就 return —— CLI 会一直等 control_response，
      // 回合永久挂起（与 can_use_tool 同级风险）。安全默认 = 明确拒绝；若载荷
      // 形似技能提案，只记摘要（不带 skillMd/description/evidence 正文）。
      const payload = request.payload as Record<string, unknown> | undefined;
      compatAudit.record(
        'claude',
        'unknown-event',
        `control_request:dialog:${kind || '?'}`,
        payload && Array.isArray(payload.proposals) ? summarizeProposalInput(payload) : { dialogKind: kind },
      );
      this.respondUserDialog(requestId, { approved: false, explicit: true });
      return;
    }
    const payload = request.payload as Record<string, unknown> | undefined;
    const condition = str(payload?.condition)?.trim();
    if (!condition) {
      compatAudit.record('claude', 'parse-error', 'request_user_dialog:goal_proposal:missing-condition', request);
      this.respondUserDialog(requestId, { approved: false, explicit: true });
      return;
    }
    // 无人值守（赛马）：自动设定目标会让无人监管的回合无限自驱 → 明确拒绝。
    if (this.opts.unattended) {
      this.respondUserDialog(requestId, { approved: false, explicit: true });
      return;
    }
    const uiId = randomUUID();
    this.pendingPermissions.set(uiId, {
      cliRequestId: requestId,
      resolve: (decision) => {
        const approved = decision.behavior === 'allow';
        if (approved) {
          // 用户明确批准了新目标：此前的清除意图/延迟清除一律作废（否则同文本
          // 目标会被 tombstone 挡掉，或 finishTurn 的 /goal clear 把新目标清掉）。
          this.clearedGoalObjective = undefined;
          this.goalEscalationClear = false;
          this.goalEscalationObjective = undefined;
        }
        this.respondUserDialog(requestId, approved ? { approved: true } : { approved: false, explicit: true });
      },
      toolName: 'ProposeGoal',
      input: payload,
    });
    this.emitApprovalCard(uiId, L('模型提议设定目标', 'Model proposed a goal'), condition);
  }

  /** 回 `request_user_dialog` 的结果（信封与权限回执同构，`response` 换成 dialog 结果）。 */
  private respondUserDialog(requestId: string, response: Record<string, unknown>): void {
    this.send({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
  }

  /** 推一条 permission.request 并挂起等用户裁决。 */
  private surfacePermission(
    requestId: string,
    toolName: string,
    input: unknown,
    title: string,
    enrich?: { body?: string; planReview?: boolean },
  ): void {
    const uiId = randomUUID();
    this.pendingPermissions.set(uiId, {
      cliRequestId: requestId,
      resolve: (decision) => this.respondPermission(requestId, decision),
      toolName,
      input,
    });
    this.emitApprovalCard(uiId, title, enrich?.body, enrich?.planReview === true);
  }

  /** 权限/对话框卡的统一发射点（allow_once / reject_once + awaiting + 看门狗暂停）。 */
  private emitApprovalCard(uiId: string, title: string, body?: string, planReview = false): void {
    const options: PermissionOptionView[] = [
      { optionId: 'allow_once', name: L('允许', 'Allow'), kind: 'allow_once' },
      { optionId: 'reject_once', name: L('拒绝', 'Reject'), kind: 'reject_once' },
    ];
    this.emit({
      type: 'permission.request',
      turnId: this.turnId,
      requestId: uiId,
      isQuestion: false,
      title,
      body,
      planReview,
      options,
    });
    this.emit({ type: 'session.status', status: 'awaiting' });
    this.pauseTurnWatchdog();
  }

  private respondPermission(requestId: string, decision: { behavior: 'allow' | 'deny'; message?: string; updatedInput?: unknown }): void {
    this.send({
      type: 'control_response',
      response: { subtype: 'success', request_id: requestId, response: decision },
    });
  }

  // ------------------------------------------------------ AskUserQuestion

  /** AskUserQuestion → 逐问出提问卡。结构不符（旧版/异常输入）退回普通权限卡兜底。 */
  private surfaceQuestionFlow(cliRequestId: string, input: unknown): void {
    const raw = input && typeof input === 'object' ? (input as Record<string, unknown>).questions : undefined;
    const questions: PendingQuestionFlow['questions'] = [];
    for (const item of (Array.isArray(raw) ? raw : []).slice(0, 4)) {
      const q = item as Record<string, unknown>;
      const options = (Array.isArray(q.options) ? q.options : [])
        .slice(0, 4)
        .map((o) => {
          const opt = o as Record<string, unknown>;
          return { label: String(opt.label ?? ''), description: opt.description == null ? undefined : String(opt.description) };
        })
        .filter((o) => !!o.label);
      const question = String(q.question ?? '');
      if (!question || options.length < 2) continue;
      questions.push({
        question,
        header: q.header == null ? undefined : String(q.header),
        multiSelect: q.multiSelect === true,
        options,
      });
    }
    if (questions.length === 0) {
      this.surfacePermission(cliRequestId, 'AskUserQuestion', input, L('模型提问', 'Model question'));
      return;
    }
    const flow: PendingQuestionFlow = {
      cliRequestId,
      input,
      questions,
      answers: {},
      uiId: randomUUID(),
      turnId: this.turnId,
    };
    this.questionFlows.set(flow.uiId, flow);
    this.surfaceQuestionStep(flow, 0);
  }

  /** 逐问出卡：子问题 idx → 一张 ask_user 卡（多问时标题带 (n/N) 进度）。 */
  private surfaceQuestionStep(flow: PendingQuestionFlow, idx: number): void {
    const q = flow.questions[idx]!;
    const requestId = `${flow.uiId}#${idx}`;
    const options: PermissionOptionView[] = q.options.map((o) => ({ optionId: o.label, name: o.label, kind: 'allow_once' }));
    options.push({ optionId: 'skip', name: L('跳过', 'Skip'), kind: 'reject_once' });
    // 待答状态归 registry（questionSteps 只是卡 → flow/序号的索引）。必须在 emit
    // 之前开卡：同步订阅者可能在 permission.request 回调里立即作答。
    this.questionSteps.bind(requestId, flow, idx, options);
    const prefix = flow.questions.length > 1 ? `(${idx + 1}/${flow.questions.length}) ` : '';
    // header + 选项说明进富正文区（对照 KAP question 的 header/body 展示）。
    const detail = [q.header ?? '', ...q.options.filter((o) => o.description).map((o) => `• ${o.label} — ${o.description}`)]
      .filter(Boolean)
      .join('\n');
    this.emit({
      type: 'permission.request',
      turnId: this.turnId,
      requestId,
      isQuestion: true,
      // 多选题（multiSelect）标记给渲染层：出复选卡，确认回 optionId 数组。
      multiSelect: q.multiSelect,
      // 多问流程第 2 题起可回上一题（前端出回切按钮，应答 __back__）。
      canBack: idx > 0,
      title: `${prefix}${q.question}`,
      body: detail || undefined,
      options,
    });
    this.emit({ type: 'session.status', status: 'awaiting' });
    this.pauseTurnWatchdog();
  }

  /**
   * 从 registry 的作答账生成 `permission.resolved` 回带载荷（唯一回带点）。
   * - 有选项：单选回字符串 / 多选回数组，原样给折叠层；
   * - 只有自定义文本：回 `note`（与 claude「Other: 原文」既有语义一致）；
   * - 显式跳过（空 selected、无 custom）：回 `optionId:'skip'` —— 这是「已跳过」的
   *   显式结论，不是「没答」；裸事件会被折叠层按未答=取消处理（契约 521）；
   * - 无答案（取消/终态收口）：不伪造载荷。
   */
  private questionEcho(requestId: string): { optionId?: string | string[]; note?: string } | undefined {
    const state = this.questions.get(requestId);
    const answer = state?.answer;
    if (state === undefined || answer === undefined) return undefined;
    if (answer.selected.length > 0) {
      const optionId =
        state.multi || answer.selected.length > 1 ? [...answer.selected] : answer.selected[0]!;
      return {
        optionId,
        ...(answer.custom === undefined ? {} : { note: answer.custom }),
      };
    }
    if (answer.custom !== undefined) return { note: answer.custom };
    return { optionId: 'skip' };
  }

  /** 回合终态 / 取消 / dispose / 换代：仍 pending 的问题显式结清，绝不留悬空。 */
  private settleOpenQuestions(reason: QuestionSettleReason): void {
    const settled = this.questions.settleOpen(reason);
    if (settled.length === 0) return;
    const closed = new Set(settled.map((state) => state.requestId));
    for (const requestId of [...this.questionSteps.keys()]) {
      if (closed.has(requestId)) this.questionSteps.drop(requestId);
    }
    // 没有在册步骤的 flow 聚合也一并移除（它不承载未答状态，只是协议数据）。
    for (const [uiId, flow] of [...this.questionFlows]) {
      const still = [...this.questionSteps.entries()].some(([, step]) => step.flow === flow);
      if (!still) this.questionFlows.delete(uiId);
    }
    log.debug('engine.claude', 'settled open questions', {
      reason,
      count: settled.length,
      answered: settled.filter((state) => state.outcome === 'answered').length,
    });
  }

  /** 取消出口：结清提问卡、逐张回带 resolved，并给引擎回 deny 解除 control_request。 */
  private cancelOpenQuestions(): void {
    const open = this.questions.pendingIds();
    if (open.length === 0) return;
    this.questions.settleOpen('cancel');
    for (const requestId of open) {
      this.emit({
        type: 'permission.resolved',
        requestId,
        ...(this.questionEcho(requestId) ?? {}),
      });
    }
    for (const [, flow] of [...this.questionFlows]) {
      this.respondPermission(flow.cliRequestId, {
        behavior: 'deny',
        message: L('用户取消', 'User cancelled'),
      });
    }
    this.questionFlows.deleteAll();
    this.questionSteps.reset();
    log.debug('engine.claude', 'cancelled open questions', { count: open.length });
    // 提问卡是看门狗暂停的原因之一：没有别的审批卡挂着就恢复计时（中断若无效，
    // 看门狗仍是最后一道收尾保险）。
    if (this.pendingPermissions.size === 0) this.resumeTurnWatchdog();
    // 卡已收：把会话状态从 awaiting 拉回（cancel 后可能没有 result 帧再更新状态）。
    this.emitStatusAfterAnswer();
  }

  /**
   * 引擎换代 / 进程代际终结：提问卡已不可能再作答 —— 逐张按答案回带 resolved 后
   * 整代作废（registry.clear），旧代答案不会串到新卡（QuestionRegistry 跨代不串）。
   */
  private abandonOpenQuestions(reason: QuestionSettleReason): void {
    const open = this.questions.pendingIds();
    if (open.length > 0) {
      this.questions.settleOpen(reason);
      for (const requestId of open) {
        this.emit({
          type: 'permission.resolved',
          requestId,
          ...(this.questionEcho(requestId) ?? {}),
        });
      }
      log.debug('engine.claude', 'abandoned open questions', { reason, count: open.length });
    }
    this.questionFlows.deleteAll();
    this.questionSteps.reset();
  }

  /** 单问作答：选项 label 或 note 原文**先落 QuestionRegistry**（唯一作答写入口）；
   *  跳过/取消 = 整单拒绝（CLI 无部分作答语义，对齐 TUI Esc 取消）；收齐后
   *  allow + answers 注入放行。收卡载荷一律由 registry 推导回带（跳过 = 'skip'）。 */
  private answerQuestionStep(step: { flow: PendingQuestionFlow; idx: number }, optionId?: string | string[], note?: string): void {
    const { flow, idx } = step;
    const requestId = `${flow.uiId}#${idx}`;
    const noteText = note?.trim();
    // 回上一题：收掉当前卡（未答 → 取消口径，裸 resolved），同一 requestId 重出
    // 前一题的卡；引擎侧不感知，flow 挂起等改答。首题收到回切按取消兜底。
    if (!noteText && optionId === ASK_BACK_OPTION_ID) {
      if (idx > 0) {
        this.questionSteps.delete(requestId);
        this.emit({ type: 'permission.resolved', requestId });
        this.surfaceQuestionStep(flow, idx - 1);
        return;
      }
      optionId = undefined;
    }
    if (!noteText && (!optionId || optionId === 'skip')) {
      // 跳过 = 空 selected 的显式答案（收卡回带 `optionId:'skip'`，折叠层不会把它
      // 误判成「未答=取消」）；取消 = 无答案，裸 resolved 由折叠层收口。
      if (optionId === 'skip') this.questions.answer(requestId, { selected: [] });
      this.questions.settle(requestId, optionId === 'skip' ? 'skipped' : 'cancelled');
      const echo = this.questionEcho(requestId);
      // 多问流程在第 N 问放弃：整单（含未出卡步骤）一并作废。
      this.questionSteps.clearFlow(flow);
      this.questionFlows.delete(flow.uiId);
      this.respondPermission(flow.cliRequestId, {
        behavior: 'deny',
        message: optionId === 'skip' ? L('用户跳过', 'User skipped') : L('用户取消', 'User cancelled'),
      });
      this.emit({ type: 'permission.resolved', requestId, ...(echo ?? {}) });
      if (this.promptActive) {
        this.emit({ type: 'session.status', status: 'running' });
      } else if (!this.disposed) {
        this.emit({ type: 'session.status', status: 'idle' });
      }
      return;
    }
    // 作答先落 registry：收卡结论与回带载荷都从账上推导（答案不会因后续出口丢失）。
    const selected = typeof optionId === 'string' ? [optionId] : Array.isArray(optionId) ? [...optionId] : [];
    this.questions.answer(requestId, {
      selected,
      ...(noteText === undefined ? {} : { custom: noteText }),
    });
    this.questions.settle(requestId, 'answered');
    this.questionSteps.drop(requestId);
    // 多选：选项 label 集 join 成单值（claude answers 是 question→string 形态）。
    flow.answers[flow.questions[idx]!.question] = noteText ?? (Array.isArray(optionId) ? optionId.join(', ') : String(optionId));
    this.emit({ type: 'permission.resolved', requestId, ...(this.questionEcho(requestId) ?? {}) });
    if (idx + 1 < flow.questions.length) {
      this.surfaceQuestionStep(flow, idx + 1);
      return;
    }
    // 收齐 → allow + updatedInput.answers 注入（答案原文喂回模型）。
    this.questionFlows.delete(flow.uiId);
    const input = flow.input && typeof flow.input === 'object' ? (flow.input as Record<string, unknown>) : {};
    this.respondPermission(flow.cliRequestId, { behavior: 'allow', updatedInput: { ...input, answers: flow.answers } });
    this.emitStatusAfterAnswer();
  }

  private handleResult(ev: Record<string, unknown>): void {
    this.captureSession(ev.session_id);
    // reset 后旧会话的迟到 result：一律吞掉，不推进新会话回合（否则会提前
    // finishTurn 并让真正的 B result 被早退分支丢弃）。
    const resultSessionId = str(ev.session_id);
    if (resultSessionId && this.resetPendingOldSessionId && resultSessionId === this.resetPendingOldSessionId) {
      // `/clear` 前的调用可能只在这条迟到 result 的增量里陈述；吞帧但把账转存。
      absorbResultDelta(ev, this.backgroundUsage);
      this.seedModelUsageBaseline(ev);
      log.info('engine.claude', 'ignoring late result from reset conversation', { sessionId: resultSessionId });
      return;
    }
    // 内部静默命令（/effort 等）的 result：兼现其等待，不当真回合收尾（不发
    // turn.ended）；历史累计 modelUsage 只种差分基线（见 seedModelUsageBaseline）。
    if (this.internalCommandDone) {
      absorbResultDelta(ev, this.backgroundUsage);
      this.seedModelUsageBaseline(ev);
      this.internalCommandDone(String(ev.result ?? ''));
      return;
    }
    // **迟到回执吞帧**（幽灵 turn_end 根治）：内部命令的兜底超时已放行正文回合，
    // 那条 result 此刻才到 —— 它属于本地斜杠命令而非模型回合，落进下面任何收尾
    // 路径都会产出一条假统计行（实测 51ms「0.1s」行复制上一轮用量 + 紧接真回合）。
    // 判据见 isStaleInternalCommandResult：零轮次零 token（modelUsage 是历史累计
    // 口径，不作判据，只种基线）。
    // 注意位置：必须在 `internalCommandDone` 快路径**之后**（未超时的正常兼现优先），
    // 且在 `goalCommandPending` 认领与任何 emit 之前（彻底不产生任何 UI 痕迹）。
    if (this.isStaleInternalCommandResult(ev)) {
      this.consumeStaleInternalResult(Date.now());
      absorbResultDelta(ev, this.backgroundUsage);
      this.seedModelUsageBaseline(ev);
      log.info('engine.claude', 'swallowed late internal-command result (not a real turn end)', {
        turnId: this.turnId,
        result: String(ev.result ?? '').slice(0, 120),
      });
      return;
    }
    // /goal 首回合 result 先于 init 认领到达的极端时序：认领防 8s 超时误报失败。
    if (this.goalCommandPending) this.settleGoalCommand(true);
    const turnId = this.turnId;
    const isError = ev.is_error === true;
    const subtype = String(ev.subtype ?? '');
    // 快速追问抢占：turn_preempted 帧先于本回合 result 到达；消费一次即清，
    // 避免挂起回合的后续 result 被误标。
    const preempted = this.preemptedTurn;
    this.preemptedTurn = false;
    // terminal_reason 是 result 的终态原因（aborted_streaming / aborted_tools 等）；
    // 未知值只记账 —— 上游会扩集合，未知值仍按普通成功/失败收尾。
    const terminalReason = str(ev.terminal_reason);
    if (terminalReason && !KNOWN_TERMINAL_REASONS.has(terminalReason)) {
      compatAudit.record('claude', 'unknown-event', `terminal_reason:${terminalReason}`, ev);
    }
    if (isError) {
      const msg = String(ev.result ?? ev.error ?? subtype ?? L('运行失败', 'Run failed'));
      // interrupt 产生的 error_during_execution 不当真错报（用户主动中断）。
      if (subtype !== 'error_during_execution') {
        this.emit({ type: 'error', turnId, source: classifyResultError(msg), message: msg });
      }
    }
    const u = (ev.usage ?? {}) as Record<string, unknown>;
    // 累计帧（本 result）已汇报本回合到此刻的账 → **清在途槽**，否则 `snapshot()`
    // 会把同一批调用算两遍（在途槽存的是「尚未汇报」的帧，见 `turnUsage` 的
    // `addInFlight`）。放在这里而非更晚：本帧之后新到的帧才是新的「在途」。
    //
    // **仅当本 result 真带 usage 时才清**：清槽的语义是「这批调用已由累计帧汇报」，
    // 而 usage 缺失/全零的终态 result（error/interrupt 类）**什么都没汇报** ——
    // 此时清槽会毁掉帧流这份**唯一**的真实消耗记录，随后 `finishTurn` 回落到
    // `lastUsage`（**上一个回合**的值）并顶掉检查点行（2026-09-26 Kimi K3 审阅点名）。
    // 判据与下游「usable」同口径：四元组有任一分量 > 0 才算真汇报。
    const resultHasUsage =
      (num(u.input_tokens) ?? 0) + (num(u.cache_read_input_tokens) ?? 0) + (num(u.cache_creation_input_tokens) ?? 0) + (num(u.output_tokens) ?? 0) > 0;
    // Anthropic 的 input_tokens 不含缓存（cache_read / cache_creation 单列）：
    // 三桶相加才是总上行，`cachedInputTokens` 子集只含 cache_read（creation 是写入
    // 不是命中）—— 归一与 `totalTokens` 重算都收敛在共享件里。
    const cacheRead = num(u.cache_read_input_tokens) ?? 0;
    const totalInput = (num(u.input_tokens) ?? 0) + cacheRead + (num(u.cache_creation_input_tokens) ?? 0);
    const output = num(u.output_tokens) ?? 0;
    // contextWindow 来自 result.modelUsage（2.1.x 实测携带）；缺失时沿用上次的值。
    // 没有它 size=0 会让 ContextRing 永远失效。
    const modelUsage = (ev.modelUsage ?? {}) as ModelUsageMap;
    // 2.1.311 起 result 另有**逐 result 增量**（二进制 schema 原文：本进程自上一个
    // result 以来各模型用量与费用；对话内对 results 求和，不要拿累计 modelUsage
    // 相减）。**在场判定必须用 `in`**：`{}` 是「本 result 没有计数」，字段缺席才是
    // 「不支持 / 非 stream-json / 错误 result」—— 后者仍走下面的累计差分兜底（契约 218）。
    const hasUsageDelta = 'model_usage_since_last_result' in ev;
    const rawDelta = hasUsageDelta ? ev.model_usage_since_last_result : undefined;
    const usageDelta = (rawDelta && typeof rawDelta === 'object' ? rawDelta : {}) as ModelUsageMap;
    const hasCumulativeModelUsage = Object.keys(modelUsage).length > 0;
    // 按实际模型 id 登记习得窗口表 —— 切模型时主进程用它即时同步 ContextRing
    // 窗口（含 1M beta 的真实生效值），不必等下个回合。
    // 增量与累计同形（都带 contextWindow）；代理剥掉累计时增量是唯一窗口来源。
    claudeModelWindows().record(modelUsage);
    if (hasUsageDelta) claudeModelWindows().record(usageDelta);
    // 主模型条目优先：modelUsage 还会携带子代理/次级模型条目（窗口往往更小），
    // 旧「末位 wins」会把 ContextRing 打成子代理窗口（实测：主模型
    // deepseek-flash[1M]=1000k 被后置的 union-alpha[262k]=200k 覆盖）。
    // 键带变体后缀（[1M] 等）按基础 id 比对；匹配候选 = 别名解析值 + init 实报的
    // 后端模型全名（default 槽位未配置映射时后者兜底）；都不中才回退末位值。
    const mainBases = new Set(
      [
        this.modelId === 'custom' ? resolveClaudeCustomModelId() : resolveClaudeActualModelId(this.modelId),
        this.resolvedModel,
      ]
        .filter((v): v is string => !!v)
        .map(callMatchKey),
    );
    // 回合用量 = **Σ modelUsage 各模型条目**（含子代理与次级模型），逐条目按模型名分账。
    //
    // num_turns = 本回合 agentic 轮数（≈ 主线程真实 API 调用次数，**逐 result 口径**：
    // 挂起期每条 result 各带自己的轮数，池里相加即全程总轮数）。
    // 为什么不能用 `result.usage`：2026-09-20 实测（2.1.274，
    // scripts/probe-claude-subagent-usage.mjs）——`result.usage` **只含主线程调用**
    // （主 2 次调用 in+cr 39321 / out 171，与 `modelUsage[主模型]` 逐字段相同），
    // 子代理那 3 次调用（in+cr 38646 / out 526）另立一条；若沿用 result.usage，
    // 整个子代理消耗在回合行/会话累计/全局统计里**整笔消失**
    // （用户报的「用了 k3 256k，总计里查无此模型」根因）。
    //
    // 定义成 Σ 条目还有一层安全：**无论 CLI 以后是否把子代理并进 result.usage 都不会双计**
    // —— 本路径从不把 result.usage 与条目相加。条目为空（反向代理把 modelUsage 剥掉）
    // 才退回 `result.usage`（口径 = 仅主线程，即本次修复之前的行为）。
    const numTurns = num(ev.num_turns) || 0;
    // resume 代际首个**带累计 modelUsage** 的 result 之前，一律按「基线未立」处理：
    // 即使增量已合成过水位（代理剥累计），也不能拿它去差分后续累计 —— 那会把
    // resume 带回来的整段历史记成本回合。累计快照一到（或内部命令种基线）即置真。
    const resumeBaselinePending = !hasUsageDelta && !this.resumeBaselineConsumed;
    // ⚠ 必须在清在途槽**之前**取：resume 首帧结算要以逐调用帧的真实量为权威，
    // 清槽后再 peek 恒为 undefined，会静默退回 result.usage（仅主线程）并漏掉
    // 子代理/次级模型。这个顺序是 token 账正确性的一部分，不是可选优化。
    const resumeInFlight = resumeBaselinePending ? this.turnUsage.peekInFlight() : undefined;
    // 增量 `{}` 时仍可能已有逐调用帧（子代理 / 迟到 title call）：清槽前留一份。
    const deltaInFlight = hasUsageDelta ? this.turnUsage.peekInFlight() : undefined;
    // `modelUsage` 是进程累计（契约 218）；增量在场时仅推进基线，算术收敛到叶子模块。
    const { entries, emptyDeltaWithUsage } = collectUsageEntries({
      modelUsage,
      usageDelta,
      hasDelta: hasUsageDelta,
      baseline: this.lastModelUsage,
      resumeBaselinePending,
      resultHasUsage,
    });
    // 增量 `{}` 但已有逐调用帧时，结算会采帧流（见 computeTurnUsage 的兜底出口）——
    // 那也是一次「已汇报」，必须同点清槽，否则挂起态快照对帧 + held 双计。
    const deltaFramesFallback = hasUsageDelta && entries.length === 0 && !!deltaInFlight && !isZeroBreakdown(deltaInFlight.total);
    // 增量非空也算「已汇报」：否则在途帧与 delta 会在挂起快照里双计。
    if (resultHasUsage || entries.length > 0 || deltaFramesFallback) {
      this.turnUsage.clearInFlight();
      this.inFlightFrameIds.clear();
    }
    // `{}` 却带着 result.usage / 报称有轮次却没有账 = 协议自相矛盾：每个适配器代
    // 只留一条，否则常态降级会把 compat-audit 的计数指纹刷成增长信号。
    const missingUsageEvidence = emptyDeltaWithUsage || (hasUsageDelta && entries.length === 0 && numTurns > 0);
    if (missingUsageEvidence && !this.deltaEmptyUsageAudited) {
      this.deltaEmptyUsageAudited = true;
      compatAudit.record('claude', 'protocol-mismatch', 'usage:delta-empty-with-result-usage', { turnId, numTurns, modelKeys: Object.keys(modelUsage).length, deltaKeys: Object.keys(usageDelta).length });
    }
    if (hasUsageDelta && hasCumulativeModelUsage) this.resumeBaselineConsumed = true;
    // 契约 218：`modelUsage` 是进程累计，字段缺席时由叶子模块按帧差分；
    // 增量在场时直接采增量（实测 2.1.311 两轮：turn1 190/3/7296，turn2 累计
    // 394/6/14592 而增量为 204/3/7296）。Σ 条目结构保留 —— 子代理是另外的条目。
    // 主模型条目排前 + 同名按字面序：同 base 多条（主/子模型名只差变体后缀，实测
    // `k3-256k[1m]` vs `k3-256k[1M]`）时**只有首条**带调用次数 —— 渲染层按归一模型名
    // 合桶，故同模型多条最终仍是一行，调用次数落在主模型条目上不丢。
    entries.sort((a, b) => {
      const am = mainBases.has(callMatchKey(a.model)) ? 0 : 1;
      const bm = mainBases.has(callMatchKey(b.model)) ? 0 : 1;
      if (am !== bm) return am - bm;
      return a.model < b.model ? -1 : a.model > b.model ? 1 : 0;
    });
    // 逐模型调用数报**增量**（见 apiCallsReportedByModel）：本回合累计集减去已报出的
    // 部分。单条 result 的普通回合增量 = 全部；挂起期多条 result 各报自己那段。
    const callsDelta = new Map<string, number>();
    let callsDeltaTotal = 0;
    for (const [base, ids] of this.apiCallIdsByModel) {
      const prev = this.apiCallsReportedByModel.get(base) ?? 0;
      const delta = ids.size - prev;
      if (delta <= 0) continue;
      callsDelta.set(base, delta);
      callsDeltaTotal += delta;
      this.apiCallsReportedByModel.set(base, ids.size);
    }
    const segs: Array<{ model: string; breakdown: UsageBreakdown; calls?: number }> = [];
    const claimedCallsBase = new Set<string>();
    for (const e of entries) {
      const base = callMatchKey(e.model);
      let calls: number | undefined;
      if (!claimedCallsBase.has(base)) {
        claimedCallsBase.add(base);
        calls = callsDelta.get(base);
      }
      segs.push(calls != null ? { ...e, calls } : e);
    }
    // 逐调用帧**完全缺席**时（CLI 不转发子代理帧 / 帧无 message.id）回退 num_turns：
    // 认得出主模型就落在它头上，认不出（本机解析不到模型 id）落首条 —— 与「整份
    // apiCalls 记在回合行」的历史口径一致；挂起期多条 result 各落自己的轮数，相加即全程。
    if (callsDeltaTotal === 0 && numTurns && segs.length && segs.every((s) => s.calls == null)) {
      (segs.find((s) => mainBases.has(callMatchKey(s.model))) ?? segs[0]!).calls = numTurns;
    }
    // 请求数取「num_turns 与帧去重增量」的**较大者**：两者都是真实信号，
    // 谁覆盖谁（CLI 版本差异）都不会重复计数，也不会因缺一路而少计。
    const apiCalls = Math.max(numTurns, callsDeltaTotal);
    const windowUsage = mergeWindowUsage(modelUsage, usageDelta, hasUsageDelta);
    const { usage, reportedCw } = computeTurnUsage({
      entries,
      segs,
      apiCalls,
      numTurns,
      totalInput,
      cacheRead,
      output,
      resumeBaselinePending,
      hasCumulativeUsage: hasCumulativeModelUsage,
      resumeInFlight,
      deltaInFlight,
      hasDelta: hasUsageDelta,
      windowUsage,
      mainBases,
      mainModelFallback: this.resolvedModel || entries[0]?.model || this.modelId,
    });
    // 累计快照已立水位：后续缺增量的 result 可安全差分（resume 守卫到此为止）。
    if (resumeBaselinePending && hasCumulativeModelUsage) this.resumeBaselineConsumed = true;
    if (reportedCw > 0) this.lastContextSize = reportedCw;
    // compact 失败（"Not enough messages to compact."）的 result usage 全 0：
    // 发 used=0 会把 ContextRing 瞬显成空窗，跳过这次更新保持旧读数。
    // 增量有量但既无 result.usage 也无逐调用帧时，仍无「最后一次请求」读数：
    // 同样跳过（宁可这一拍不刷新，也不把环打成 0）。
    const hasMainContext = totalInput + output > 0 || this.lastApiInputTokens > 0;
    if (hasMainContext && (typeof ev.total_cost_usd === 'number' || this.lastContextSize > 0)) {
      // 成本走 usage.update（与其他引擎口径一致；ContextRing/用量统计用）。
      // used 用最后一次 assistant 消息的单次 API usage；无 assistant usage
      // 时才退回 result 累计值（仅兜底，可能被工具循环放大）。
      // ⚠ 兜底值刻意用 `totalInput`（= result.usage，**仅主线程**）而**不是** `usage`：
      // 回合账已改为 Σ modelUsage（含子代理），拿它当「上下文占用」会把子代理的
      // 上行也算进当前窗口占用 —— ContextRing 的 used 语义是「最后一次请求的上下文」。
      this.emit({
        type: 'usage.update',
        used: this.lastApiInputTokens > 0 ? this.lastApiInputTokens : totalInput,
        size: this.lastContextSize,
        costUsd: typeof ev.total_cost_usd === 'number' ? ev.total_cost_usd : undefined,
      });
    }
    this.lastUsage = usage;
    // goal 活跃时：累计本回合 token 用量（本地账，非引擎原生口径）。
    if (this.goal?.status === 'active' && (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) > 0) {
      this.goalTokensAccum += (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
    }
    const durationMs = num(ev.duration_ms);
    // 后台异步 Agent 仍在跑：回合不判终 —— 2.1.220 实测主线程 result 在 Agent 运行
    // 期照常到达（CLI 不扣留），但此刻收尾会让「等 subagent 汇总」的回合提前出现
    // 统计行/会话置闲。挂起（不发 turn.ended、保持 running），用量累积进 heldUsage；
    // 等全部 task_notification 收卡 + 注入回合播报完毕（或兜底定时器），最后一个
    // result 才真正收尾，统计行是整个等待过程的总账。
    if (!isError && this.promptActive && this.asyncTaskIds.size > 0) {
      this.turnHeld = true;
      this.accumulateHeldResult(usage, durationMs);
      return;
    }
    // 注：claude 的 result 一律走 finishTurn —— 不按 stop_reason（tool_deferred/
    // tool_use）提前 return（防死锁）。
    // 注意：turn_preempted 按协议应呈现为「被后续消息取代」而不是 interrupted
    // （运行中的 shell 命令只是转后台、不被杀）。抢占回合的 result 也带 aborted_*
    // （协议原文），故优先判定 preempted，避免触发 userStopLatch/取消重试等副作用。
    if (preempted) {
      log.info('engine.claude', 'turn ended after rapid-followup preemption', { turnId, terminalReason });
    }
    const aborted = terminalReason === 'aborted_streaming' || terminalReason === 'aborted_tools';
    const stopReason = preempted
      ? 'end_turn'
      : aborted
        ? 'interrupted'
        : isError
          ? subtype === 'error_during_execution'
            ? 'interrupted'
            : 'error'
          : this.compactPromptActive || this.injectedTurnActive
            ? 'background'
            : 'end_turn';
    const merged = this.mergeHeldUsage(usage, durationMs);
    this.finishTurn(stopReason, undefined, merged.usage, merged.durationMs);
  }

  /** （重）武装回合活性看门狗：清零重排；无进行中回合（含注入回合）、等待用户输入中或超时为 0 则不排。 */
  private armTurnWatchdog(): void {
    if (this.turnWatchdog) clearTimeout(this.turnWatchdog);
    this.turnWatchdog = undefined;
    if (!this.turnDone && !this.injectedTurnActive) return;
    // 等用户输入期间（提问卡/权限卡/计划审批）：迟到协议事件不重启倒计时，
    // 否则一条杂讯就会把「等用户」重新变成「N 分钟判僵死」（对齐 TurnWatchdog.feed 的 paused 空转）。
    if (this.watchdogPaused) return;
    const min = this.opts.turnTimeoutMin ?? TURN_WATCHDOG_DEFAULT_MIN;
    if (min <= 0) return; // 0 = 关闭看门狗
    this.turnWatchdog = setTimeout(() => this.onTurnWatchdogFire(min), min * 60_000);
    this.turnWatchdog.unref?.();
  }

  /** 等待用户输入（AskUserQuestion/权限卡/计划审批）时暂停计时：清表不撤防，
   *  等用户期间零事件不算超时、绝不火灾（对齐 TurnWatchdog.pause）。 */
  private pauseTurnWatchdog(): void {
    this.watchdogPaused = true;
    if (this.turnWatchdog) clearTimeout(this.turnWatchdog);
    if (this.watchdogKillTimer) clearTimeout(this.watchdogKillTimer);
    this.turnWatchdog = undefined;
    this.watchdogKillTimer = undefined;
  }

  /** 用户应答后恢复计时：解除挂起，复用 armTurnWatchdog 从零重排（内部判 turnDone/min<=0）。 */
  private resumeTurnWatchdog(): void {
    this.watchdogPaused = false;
    this.armTurnWatchdog();
  }

  /** 看门狗火灾 = 引擎连续 min 分钟零协议输出（真僵死；活跃长回合不会到这）。
   *  先 interrupt 唤回 —— 卡死的 MCP 工具/长命令可被打断让 result 正常收尾（'interrupted'）；
   *  宽限内唤不回先公告强杀再杀进程树，exit 收尾，下次提问 --resume 重开。 */
  private onTurnWatchdogFire(min: number): void {
    if (!this.turnDone && !this.injectedTurnActive) return;
    log.warn('engine.claude', 'turn watchdog fired — no protocol activity', {
      idleMin: min,
      turnId: this.turnId,
      pid: this.child?.pid,
    });
    this.emit({
      type: 'error',
      turnId: this.turnId,
      source: 'client',
      message: L(`claude 回合无响应（${min} 分钟无活动），已发送中断信号`, `claude turn unresponsive (no activity for ${min} min) — interrupt sent`),
      // 看门狗中止 ≠ 用户主动停止（文案含「中断」会命中 NEVER_RETRY）：显式声明瞬时。
      code: 'watchdog-idle-timeout',
      transient: true,
    });
    this.sendInterrupt();
    this.watchdogKillTimer = setTimeout(() => {
      this.watchdogKillTimer = undefined;
      if ((!this.turnDone && !this.injectedTurnActive) || !this.child) return;
      // 用户停止已接管（cancel() 宽限杀树）：不再重复杀、不重复报错。
      if (this.stopKilling) return;
      log.warn('engine.claude', 'interrupt failed to recover the turn — killing engine tree', { pid: this.child.pid });
      this.emit({
        type: 'error',
        turnId: this.turnId,
        source: 'client',
        message: L('claude 中断无效，已强制结束引擎进程（下次发消息自动恢复会话）', 'claude interrupt ineffective — engine killed (session auto-resumes on next message)'),
        code: 'watchdog-kill-escalated',
        transient: true,
      });
      this.watchdogKilling = true;
      killEngineTree(this.child);
    }, WATCHDOG_KILL_GRACE_MS);
    this.watchdogKillTimer.unref?.();
  }

  /** 在途用量快照（error 收尾兜底 / 退出冲账 / 周期检查点）—— `acc + 挂起池
   *  + 在途帧流槽` 三槽之和（`turnUsage.snapshot()` 的口径）。普通回合中途
   *  帧流槽非空（逐 assistant 帧喂入、`message.id` 去重，见 handleResult 的
   *  `addInFlight`）→ 快照有真实数据，是进程被杀时该回合的**唯一**账源
   *  （2026-09-26 修复；此前仅 result 喂账、中途快照恒 null）；挂起期（异步
   *  任务窗口）另含池累计（`accumulateHeldResult` 逐笔进池，与
   *  `mergeHeldUsage` 的合并**同源**：同一份 `TurnUsageAccumulator`）。
   *  三槽皆空才返回 null。严禁改读 `lastUsage` —— 它是跨回合残留值，
   *  会把上一回合用量记到本回合。纯只读。 */
  snapshotInFlightUsage(): InFlightUsageSnapshot | null {
    return this.turnUsage.snapshot();
  }

  /** 携带池取走并清空（workflow 成员调用数/墙钟 + 内部命令回执的 token 增量），
   *  交 SessionManager 冲进兜底台账 —— 取出即清，各轮冲账是互不重叠的增量。 */
  takeBackgroundUsage(): UsageInfo | undefined {
    const u = this.backgroundUsage.finish();
    const durationMs = this.backgroundDurationMs;
    this.backgroundUsage.reset();
    this.backgroundDurationMs = 0;
    // 时长随本批调用数同批带出（台账行 `genMs`）；空池连时长一起丢（时长只向
    // 有量批次归属）。
    if (!u) return undefined;
    return durationMs > 0 ? { ...u, durationMs } : u;
  }

  /** workflow 终态入账（契约 213）：成员调用数按引擎快照的逐成员 `toolCalls` 估算
   *  （`1 + toolCalls`，与「无逐调用信号引擎」同口径、标 estimated）。**只喂 calls
   *  不喂 token**：成员 token 已含在 CLI 进程级 `result.modelUsage` 累计里，会随后续
   *  result 差分收账（2026-10-09 真实会话对账实证：完成态 run 的 k3-256k 成员
   *  1.41M+0.35M ≈ 面板 1.78M 逐位吻合）——再喂必双计（契约 213：无法分辨引擎已折
   *  子集时只向少计方向容错）。calls 协议无真值（成员 assistant 帧不上父流、
   *  `workflow_agent` 快照无调用数），不估算则数百成员的调用在统计里整笔消失
   *  （2026-10-09 用户报障：39 成员 / 4438 toolCalls 的 run，API 调用数仅 870）。 */
  private feedWorkflowCalls(view: WorkflowRunView): void {
    // run 墙钟（引擎 `usage.duration_ms`，与卡面「总耗时」同值同源）随本批入池 ——
    // 拿不到真值（引擎未回报）则不加，只向少计容错。
    const runMs = view.usage?.durationMs ?? 0;
    if (runMs > 0) this.backgroundDurationMs += runMs;
    let perAgent = 0;
    for (const phase of view.phases) {
      for (const a of phase.agents) {
        const toolCalls = a.toolCalls ?? 0;
        if (toolCalls <= 0 && !(a.tokens ?? 0)) continue; // 无消耗证据的成员不臆造
        const calls = 1 + toolCalls;
        this.backgroundUsage.add(undefined, { calls, callsEstimated: true, model: a.model || undefined });
        perAgent += calls;
      }
    }
    if (perAgent > 0) return;
    // 旧形态 CLI（无逐成员快照，如 2.1.220 的顶层帧期）：整场 `tool_uses` 是引擎真值，
    // 成员数与模型归属不可得 —— 按原值计入（放弃逐成员 +1，只向少计方向容错）。
    const toolUses = view.usage?.toolUses ?? 0;
    if (toolUses > 0) this.backgroundUsage.add(undefined, { calls: toolUses, callsEstimated: true });
  }

  /** 统一的回合收尾：看门狗清理 + turn.ended + 兑现等待方。
   *  覆盖三种回合：prompt 回合（turnDone 兑现 + status idle）、/compact 回合
   * （backgroundKind='compact'）、注入回合（backgroundKind='task' + showStats，
   *  收尾后放行串行等待的 prompt）。 */
  private finishTurn(stopReason: string, startedAt?: number, usage?: UsageInfo, durationMs?: number): void {
    // 用户中止收尾：挂起账本就地归零 —— 被打断回合里的后台任务随回合陪葬，永
    // 等不到 task_notification；不清则 turn.ended 永背 backgroundPending、
    // 「后台运行中」徽章与主进程镜像永久滞留（plan 审批中点中止事故锚点）。
    // reset 快照先于 turn.ended 广播：渲染层徽章同步熄灭、镜像归零后再收尾。
    // 用户停止/中断：Monitor 卡随回合终止（后台观察任务随引擎回合陪葬）。
    if (stopReason === 'interrupted' && this.monitorCards.size > 0) this.cancelOpenMonitorCards();
    if (stopReason === 'interrupted' && this.hasBackgroundPending()) this.resetBackgroundLedger('interrupted');
    if (this.turnWatchdog) {
      clearTimeout(this.turnWatchdog);
      this.turnWatchdog = undefined;
    }
    if (this.watchdogKillTimer) {
      clearTimeout(this.watchdogKillTimer);
      this.watchdogKillTimer = undefined;
    }
    if (this.agentSettleTimer) {
      clearTimeout(this.agentSettleTimer);
      this.agentSettleTimer = undefined;
    }
    if (this.stopKillTimer) {
      clearTimeout(this.stopKillTimer);
      this.stopKillTimer = undefined;
    }
    // 收尾即清挂起账本（用户中止 / 看门狗 / compact 等非 result 收尾路径靠这里兜底；
    // result 路径已由 mergeHeldUsage 的 finish() 并入并清空）。
    // **在途槽必须先读后清**：`reset()` 会归零帧流在途量，而下面要用它作终态兜底
    // （非 result 收尾路径上 `usage` 参数为空，帧流是**唯一**的本回合账源）。
    const inFlightAtFinish = this.turnUsage.snapshot() ?? undefined;
    this.turnUsage.reset();
    this.apiCallIdsByModel.clear();
    this.apiCallsReportedByModel.clear();
    this.inFlightFrameIds.clear();
    // 回合收尾后不存在「进行中的工具」：elapsed 台账清零（迟到的 tool_progress 会被
    // toolCallSeen 判为已结束而丢弃，这里只是不留跨回合残值）。
    this.toolProgressSeen.clear();
    this.heldDurationMs = 0;
    this.turnHeld = false;
    // 回合终态出口：仍 pending 的提问卡已不可能再作答 —— 显式结清（未答 skipped、
    // 已答按答案结算），绝不把 pending 留给下一回合（QuestionRegistry 硬语义）。
    this.settleOpenQuestions('turn-end');
    // 无进行中回合（含注入回合）—— 已被 dispose/cancel 兑现过，勿重复收尾。
    if (!this.promptActive && !this.turnDone && !this.injectedTurnActive) return;
    const injected = this.injectedTurnActive;
    const compacting = this.compactPromptActive;
    this.injectedTurnActive = false;
    // compact 卡的兜底收尾：卡开着却没等到 compact_boundary/result —— 引擎不会
    // 再发任何东西，卡片会永远停在「正在压缩上下文…」（2026-09-30 事故：上游
    // 400 超窗 → 压缩回合 error 收尾，手机端一直显示压缩中，落库 in_progress
    // 直到应用重启才被加载期收敛）。两种收尾：回合报错 → failed（红）；回合正常
    // 结束却没有压缩结果（引擎侧「消息不足」类）→ canceled（灰，语义是没压成）。
    // 唯一 toolCallId 的 upsert 会覆盖 in_progress 那一帧，故必须在 finishTurn
    // 而不是更早 —— 此刻才能确定本回合不会再有 compact_boundary。
    if (compacting && this.compactStatusSeen && !this.compactCardSettled) {
      this.compactCardSettled = true;
      const failed = stopReason === 'error';
      // 未接入（压缩卡兜底收尾，不属 tool_use/tool_result 主生命周期）。
      const card = buildToolCard(
        {
          turnId: this.turnId,
          toolCallId: this.compactCardIdFor(),
          title: failed ? L('上下文压缩失败', 'Context compaction failed') : L('未发生压缩', 'No compaction happened'),
          toolKind: 'compact',
          status: failed ? 'failed' : 'canceled',
        },
        { cwd: this.opts.cwd, cleanTitle: 'execute-only' },
      );
      if (card) this.emit(card);
    }
    // 终态用量：**在途槽优先于 `lastUsage` 兜底**。
    //
    // `lastUsage` 是上一个已汇报回合的值（`result` 帧里赋值），在「回合中途被杀」
    // 这类路径上它属于**别的回合** —— 用它兜底会把上一回合的用量再写一遍，且
    // `usageCheckpointLedger` 按 `turn:<id>` 去重，这条错值会**顶掉** 30s 扫描刚
    // 记下的正确检查点行（2026-09-26 审阅实证：`stopReason: 'error'` 的
    // `finishTurn('error')` 正是本修复要救的路径，却把新数据丢掉并毁掉旧行）。
    // 帧流在途槽是**本回合**的真实消耗，权威性高于跨回合的 `lastUsage`。
    //
    // **零值 usage 视同缺席**：`mergeHeldUsage` 在空账时返回的是 `{inputTokens:0,
    // outputTokens:0}`（`usageFromBreakdown` 的零值编码，对象非空但无数据）——
    // 它非 null，会在 `??` 链里**赢过**在途槽，把本回合真实消耗挡掉
    // （2026-09-26 Kimi K3 审阅点名；实测 error 收尾写成 0/0）。
    const usageHasData = (x: UsageInfo | undefined): x is UsageInfo =>
      x != null && (x.inputTokens ?? 0) + (x.outputTokens ?? 0) + (x.cachedInputTokens ?? 0) > 0;
    // 契约 504：用户中止回合时，未消费的 steer 必须在唯一 turn.ended **之前**逐条
    // 结算。只靠 interrupt{cancel_queued} 的回声不够 —— 命运帧可能晚于 result 到达，
    // 渲染层的「引导中」就得等 60s 超时兜底（会把未送达冒充成已送达）。
    if (stopReason === 'interrupted') this.cancelUnconsumedSteers();
    const finalUsage =
      (usageHasData(usage) ? usage : undefined) ??
      inFlightAtFinish ??
      (usageHasData(this.lastUsage) ? this.lastUsage : undefined) ??
      (this.turnOutputChars ? approxUsage(this.turnOutputChars) : undefined);
    this.emit({
      type: 'turn.ended',
      turnId: this.turnId,
      stopReason,
      // compact 回合收尾时该标记仍为 true（下方才重置）→ 渲染层据此补发队列。
      // 注入回合 + goal 活跃续跑：不置 backgroundKind（引擎还会自起下一轮，不补发队列）；
      // 注入回合 + goal 已 pause/clear/complete 或普通注入回合：置 'task' 或 'goal-idle'
      // 让渲染层补发排队消息（引擎不再自起）。
      backgroundKind: this.compactPromptActive
        ? 'compact'
        : injected
          ? this.goal?.status === 'active'
            ? undefined           // goal 活跃续跑，引擎还会自起，不补发队列
            : this.goal != null
              ? 'goal-idle'       // goal 存在但非 active（paused/complete/…），防滞留
              : 'task'            // 普通注入回合
          : undefined,
      // 注入回合的主线程汇报（子代理结论汇总）是用户可见回答 —— 出统计行
      // （对齐 goal 续跑口径），否则正文没有复制/token 行。
      showStats: injected ? true : undefined,
      // 「消停」快照：仍有未完结后台工作（存活/已完成待接续）→ 完成语义延迟到 drain。
      backgroundPending: this.hasBackgroundPending(),
      usage: finalUsage,
      durationMs: durationMs ?? (startedAt ? Date.now() - startedAt : undefined),
      resolvedModel: this.resolvedModel,
    });
    this.compactPromptActive = false;
    // 注入回合没有 prompt() 的 turnDone 回调（status idle 与队列放行在此补齐）。
    if (injected && !this.disposed) this.emit({ type: 'session.status', status: 'idle' });
    if (this.turnDone) this.turnDone();
    // goal 完成推断：任何干净收尾的回合（prompt/注入，含 goal 首回合；排除
    // compact 命令回合与 error/interrupted —— 命令回合不触发 Stop hook 评估）
    // 后 goal 仍 active → 可能是 Stop hook 判完成后不再自起（CLI 不推 goal
    // 完成事件）。武装一段静默窗口（30s，与 INIT_TIMEOUT_MS 级别相当）：
    // 新 init 到达（下一轮续跑）或新 prompt 回合开跑清定时器；超时无活动推断完成。
    //
    // **权威面优先**：`active_goal` 已到达时完成/清除由引擎 null 帧直接兑现，
    // 不再靠静默猜（否则每轮都要多等 30s 才消失）。唯一例外是 Stop hook 本身
    // 报错（goalHookBroken）：此时引擎不会再推 active_goal，必须保留推断把
    // 状态落到 blocked，不能永远钉在 active。
    const goalInference = !this.goalAuthority || this.goalHookBroken;
    if (goalInference && !compacting && stopReason !== 'error' && stopReason !== 'interrupted' && this.goal?.status === 'active' && !this.disposed) {
      clearTimeout(this.goalCompletionTimer);
      this.goalCompletionTimer = setTimeout(() => {
        this.goalCompletionTimer = undefined;
        if (this.goal?.status !== 'active' || this.disposed) return;
        // Stop hook 报过错：「无续跑」是评估挂了而非判完成 —— 落 blocked（诚实
        // 停在中途），绝不误报 complete；公告说明后续动作（清除后可普通消息推进）。
        if (this.goalHookBroken) {
          log.warn('engine.claude', 'goal stalled — stop hook broken, marking blocked (not complete)', {
            objective: this.goal.objective,
            tokensAccum: this.goalTokensAccum,
          });
          this.stopGoalClock();
          this.goal = {
            ...this.goal,
            status: 'blocked',
            tokensUsed: this.goalTokensAccum,
            timeUsedSeconds: this.goalTimeSeconds(),
          };
          this.emitGoalUpdate();
          this.emit({
            type: 'system.notice',
            turnId: -1,
            text: L(
              '⚠ 目标停在中途（非完成）：Stop hook 报错导致自动续跑失效。可清除目标后以普通消息继续推进。',
              '⚠ Goal stalled mid-way (not complete): Stop hook error disabled automatic continuation. Clear the goal and continue with a normal message.',
            ),
          });
          return;
        }
        // 推断完成：Stop hook 判 yes → 引擎不再自起。
        log.info('engine.claude', 'goal inferred complete (no continuation turn within window)', {
          objective: this.goal.objective,
          tokensAccum: this.goalTokensAccum,
        });
        this.stopGoalClock();
        this.goal = {
          ...this.goal,
          status: 'complete',
          tokensUsed: this.goalTokensAccum,
          timeUsedSeconds: this.goalTimeSeconds(),
        };
        this.emitGoalUpdate();
      }, 30_000);
      this.goalCompletionTimer.unref?.();
    } else if (this.goalCompletionTimer) {
      // 非 goal 续跑回合（或 goal 已非 active）：清推断定时器。
      clearTimeout(this.goalCompletionTimer);
      this.goalCompletionTimer = undefined;
    }
    // 回合已收尾、引擎空闲：兑现 setGoal/controlGoal 的互斥等待，并补发
    // pause 防死循环升级 clear 的延迟落笔（此刻写 stdin 不与任何回合交错）。
    this.settleEngineIdleWaiters();
    if (this.goalEscalationClear) {
      this.goalEscalationClear = false;
      this.goalEscalationObjective = undefined;
      void this.sendInternalCommand('/goal clear').catch(() => undefined);
    }
  }

  /** 首次拿到 session_id 时回填 engineSessionId（供续接与持久化）。 */
  private captureSession(raw: unknown): void {
    const sid = typeof raw === 'string' && raw ? raw : undefined;
    // reset 后旧会话的迟到帧不得回滚会话号；等新 id（B）到达才清守卫。
    if (sid && this.resetPendingOldSessionId) {
      if (sid === this.resetPendingOldSessionId) return;
      this.resetPendingOldSessionId = undefined;
    }
    if (sid && sid !== this.sessionId) {
      this.sessionId = sid;
      // 引擎已实例化该会话：后续重 spawn 必须 --resume，不能再传 --session-id
      // （同一 id 再传 --session-id 会被 CLI 判「会话已存在」）。
      this.ownSessionId = false;
      // fork 首个新 id 回填后，后续重 spawn 必须 --resume 新 id；继续带
      // --fork-session 会再次从父会话分叉并丢掉分支自身回合（适配器实例内
      // 重 spawn 的路径 SessionManager 的 engine-exited 重建覆盖不到）。
      if (this.opts.forkFromSessionId && sid !== this.opts.forkFromSessionId) {
        this.opts.forkFromSessionId = undefined;
      }
      this.emit({ type: 'session.meta', patch: { engineSessionId: sid } });
    }
  }

  /** 写一帧到 stdin。返回 **false = 这一帧没有被交给引擎**（进程已不在 / 已销毁 /
   *  写入同步抛错，如管道已断）。
   *
   *  为什么要有返回值（对抗评审实证）：旧实现把 `stdin.write` 的异常吞在空 catch 里，
   *  调用方无从区分「写出去了」与「写失败了」—— `steer()` 因此会在**管道已断**时
   *  照常返回 true（谎报已注入）并留下一条永不兑现的待确认台账。多数调用方确实
   *  不关心（回合收尾由 exit 事件兜底），但**需要如实回报成功与否的调用方**
   *  （steer）必须能看见失败。 */
  private send(obj: Record<string, unknown>): boolean {
    if (!this.child || this.disposed) return false;
    try {
      this.child.stdin.write(JSON.stringify(obj) + '\n');
      return true;
    } catch {
      /* child gone — exit 事件会收尾回合 */
      return false;
    }
  }
}

// ------------------------------------------------------------------ utils

/** Claude 工具名 → 统一 toolKind（与 kimi/codex 同口径，供渲染层折叠分组）。 */
function mapToolKind(name: string): string {
  // 技能提案同样必须先于通用词表：它要在渲染层分派到专属审核卡，不能被归成 other。
  if (isSkillProposalTool(name)) return 'skill_proposal';
  // 评审结论必须先于 `includes('find')` 判定：`reportfindings` 含 "find"，
  // 否则会被归成 search，既误导折叠分组也丢失专属卡分派。
  if (isReviewTool(name)) return 'review';
  const t = name.toLowerCase();
  if (t === 'bash' || t.includes('command') || t.includes('shell') || t.includes('exec')) return 'execute';
  if (t === 'edit' || t === 'write' || t === 'notebookedit' || t.includes('edit') || t.includes('write')) return 'edit';
  if (t === 'read' || t === 'notebookread' || t.includes('read')) return 'read';
  if (t === 'grep' || t === 'glob' || t.includes('search') || t.includes('find')) return 'search';
  if (t === 'webfetch' || t === 'websearch' || t.includes('web') || t.includes('fetch')) return 'fetch';
  if (t === 'task' || t.includes('agent')) return 'other';
  return 'other';
}

/** 子代理工具判定：2.1.220 线网上工具名可能是 Task 或 Agent（取决于模型/代理
 *  翻译；init 工具表里的 canonical 名是 Task，旧源码里 Agent 为正名 Task 为别名）。 */
function isSubagentTool(name: string): boolean {
  return /^(task|agent)$/i.test(name);
}

/** 模型提议设定目标的工具（2.1.296 `ProposeGoal`，别名形态一并认）。 */
function isGoalProposalTool(name: string): boolean {
  return /^propose_?goal$/i.test(name);
}

/** 代码评审结论工具（2.1.296 `ReportFindings`，别名形态一并认）。
 *  必须在 `mapToolKind` 的 `includes('find')` 之前判定 —— 否则会被误判成 search。 */
function isReviewTool(name: string): boolean {
  return /^report_?findings$/i.test(name);
}

/** 技能提案工具（2.1.296）：线网工具名 `propose_skills`，SDK 类型名 `ProposeSkills`
 *  （`ProposeSkillsTool` 形态一并认）。 */
function isSkillProposalTool(name: string): boolean {
  return /^propose_?skills(?:tool)?$/i.test(name);
}

/** can_use_tool 审计摘要：只留条数/名称/类型，绝不带 skillMd/description/evidence。 */
function summarizeProposalInput(input: unknown): Record<string, unknown> {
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
function toolSubject(name: string, input: Record<string, unknown>): string | undefined {
  const kind = mapToolKind(name);
  // Task/Agent（子代理）：标题取任务描述，退而取代理类型（否则满屏都是工具名）。
  if (isSubagentTool(name)) return str(input.description) ?? str(input.subagent_type);
  // Monitor：标题取引擎下发的人类可读描述（缺失时退回命令/WS 地址）。
  if (name.toLowerCase() === 'monitor') {
    return str(input.description) ?? str(input.command) ?? str((input.ws as Record<string, unknown> | undefined)?.url);
  }
  // ProposeGoal：标题取目标条件（否则只显示工具名，用户看不出提议了什么）。
  if (isGoalProposalTool(name)) return str(input.condition)?.trim();
  // ReportFindings：标题取条数（卡头另有专属文案；此处是通用行/折叠组的兜底）。
  if (isReviewTool(name)) {
    const n = Array.isArray(input.findings) ? input.findings.length : 0;
    return n > 0 ? `${n} findings` : undefined;
  }
  // ProposeSkills：多条取条数，单条取技能名（专属卡另有卡头；此处是通用行兜底）。
  if (isSkillProposalTool(name)) {
    const view = normalizeSkillProposals(input);
    if (!view) return undefined;
    return view.items.length > 1 ? `${view.items.length} skill proposals` : view.items[0]!.name;
  }
  if (kind === 'execute') return str(input.command) ?? str(input.cmd);
  return str(input.pattern) ?? str(input.query) ?? str(input.file_path) ?? str(input.path) ?? str(input.notebook_path) ?? str(input.url);
}

/** 剥终端色码（命令原文可能带 ANSI 转义）。 */
function stripAnsi(s: string): string {
  return s.replace(/\[[0-9;]*m/g, '');
}

/** 后台任务**公告标题**（bgTaskTitles 数据源，terminated 快照带它进会话流）：
 *  优先引擎人写的 description（BashInput.description 模板明确要求写「命令在做什么」），
 *  缺失时退到「剥包装 + 剥 cd 前缀 + 取首行 + 截 60 字」的命令展示标签。
 *  与卡面标题（toolSubject / shellCommandTitle 的命令口径）刻意分离：公告是给人读的
 *  一句话，整条管道（重定向 / sed 去色 / grep 过滤）不该排进会话流。 */
function backgroundTaskTitle(name: string, input: Record<string, unknown>, cwd?: string): string | undefined {
  if (isSubagentTool(name)) return str(input.description) ?? str(input.subagent_type);
  const desc = str(input.description)?.trim();
  if (desc) return desc;
  const cmd = str(input.command) ?? str(input.cmd);
  if (!cmd) return undefined;
  const first = shellCommandTitle(stripAnsi(cmd), { cwd }).split(/\r?\n/, 1)[0]?.trim() ?? '';
  if (!first) return undefined;
  return first.length > 60 ? `${first.slice(0, 60)}…` : first;
}

/** ReportFindings 单条入参 → 归一化 `ReviewFinding`（防御式：缺关键字段即丢弃；
 *  不截断 `failure_scenario`，契约 225）。 */
function toReviewFinding(raw: unknown): ReviewFinding | undefined {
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

/** settle 前后的 content 差：只取「开卡已有、终态后消失」的键 —— 正常 merge 恒为空。
 *  claude 的终态帧是补丁语义，若 registry 的 merge 退化成整卡重建，这些键就是被冲掉的
 *  开卡结构（diff / command / 任务书…），由 `settleToolCard` 并回终态帧补发。 */
function lostToolContentKeys(
  before: ToolCallContent | undefined,
  after: ToolCallContent | undefined,
): ToolCallContent | undefined {
  if (before === undefined) return undefined;
  const lost: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(before)) {
    if (value === undefined) continue;
    if ((after as Record<string, unknown> | undefined)?.[key] === undefined) lost[key] = value;
  }
  return Object.keys(lost).length > 0 ? (lost as unknown as ToolCallContent) : undefined;
}

/** 工具参数 → 展示内容（edit 类提取 diff，bash 提取命令，Task/Agent 提取任务书）。
 *  组装一律走共享件 buildToolContent：有值才建键（浅合并不会被显式 undefined 擦键）、
 *  diff 两侧有正文时自动补算 +N/−N。 */
function toolInputContent(name: string, input: Record<string, unknown>): ToolCallContent | undefined {
  // ReportFindings：结构化评审条目（专属 ReviewCard 渲染）；引擎原文仍由
  // tool_result 的 text 承载，二者并存不互相覆盖。
  if (isReviewTool(name)) {
    const raw = Array.isArray(input.findings) ? input.findings : [];
    const items = raw.map(toReviewFinding).filter((x): x is ReviewFinding => x !== undefined);
    const level = str(input.level)?.trim();
    if (!items.length && !level) return undefined;
    return buildToolContent({ findings: { ...(level ? { level } : {}), items } });
  }
  // ProposeSkills：结构化技能提案（专属审核卡渲染；skillMd 全文保留、不截断）。
  // CLI 的 tool_result 只是固定回执文本，不承载提案正文 —— 数据面只能从这里来。
  if (isSkillProposalTool(name)) {
    const view = normalizeSkillProposals(input);
    return view ? buildToolContent({ skillProposals: view }) : undefined;
  }
  // ProposeGoal：条件原文作为卡片正文（审批卡之外留一份可回看的记录）。
  if (isGoalProposalTool(name)) {
    const condition = str(input.condition)?.trim();
    return condition ? buildToolContent({ text: condition }) : undefined;
  }
  // Monitor：长驻观察的命令/WS + 超时；事件由 tool_result 与 tool_progress 补充。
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
    // 只存命令原文：展开区由 ShellCard 的 Command 段呈现（可展开性由 command 保证），
    // 不再预置 text —— 否则进行中的卡展开后命令会重复出现两段。
    // 结果到达后 text 写输出，与 command 并存。
    command = str(input.command) ?? str(input.cmd);
  }
  // Task/Agent（子代理）派发入参 prompt = 该卡自己的**真实任务书**（标题只取
  // 了 description；prompt 才是完整任务书）。只在本卡自己的入参上捕获 ——
  // 子代理内部转发的调用走上方 subagentId 分支，永不进这里，故不存在把父
  // 任务书复制到子调用上的路径。
  const captured = isSubagentTool(name) ? captureTaskPrompt(input.prompt) : undefined;
  const subagentType = isSubagentTool(name) ? str(input.subagent_type) : undefined;
  const content = buildToolContent({
    diff,
    command,
    ...(captured ?? {}),
    subagent: subagentType ? { agentType: subagentType } : undefined,
  });
  // 白名单守卫：只带 command（命令卡原文）的 content 必须放行，否则命令卡的 command
  // 会被这里丢掉（Bash 卡不再预置 text 预览后就只剩 command）。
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

/** 同步子代理（Task）tool_result 到后、等 forward 转发的 text 停止多久才标 completed（去抖窗口）。 */
const SUBAGENT_CLOSE_DELAY_MS = 500;
/** 子代理卡稳定行累积上限（展开看尾部输出）。 */
const SUBAGENT_TAIL_MAX = 40;
/** 进度行只从正文缓冲的**尾部**这一段里取最后一行。
 *  textBuf 已改为**全文累积**（结果是下游 AI 的行动依据，不截断），而 `lastLine`
 *  是 `split` 全量 → 每个 delta 都扫全缓冲会退化成 O(n²)（10MB 级子代理正文足以
 *  卡住主进程）。进度行只关心最新一行，取尾部窗口即可 —— 这是「计算窗口」，不是
 *  截断：结果正文仍取 textBuf 全文。 */
const SUBAGENT_PROGRESS_LINE_TAIL = 8 * 1024;
/** 每次 progress emit 携带的最近行数（防 payload 膨胀；渲染层只看尾部）。 */
const SUBAGENT_TAIL_EMIT = 20;

/** 子代理卡过程事件环形上限（防 payload 膨胀）。 */
const SUBAGENT_EVENTS_MAX = 200;
/** 每次 progress emit 携带的事件尾窗。 */
const SUBAGENT_EVENTS_EMIT = 80;
/** 子代理工具入参 / 工具结果的截断上限（展开区可读即可，全量会撑爆落盘）。
 *  **由本适配器自己截断**：共享件不截工具文本（各家上限不同，claude 口径 = 4000，
 *  与 codex 的 2000 / KAP 的 2000+4000 并不一致，不能统一）。 */

/** 子代理（Task 工具）卡状态。 */
interface ClaudeSubagentCard {
  /** 完整 text 块累计  进度行数据源 + 收卡摘要兜底（收卡优先用 tool_result 文本）。
   *  **不计大小全文累积**（2026-09-23 用户要求：结果是下游 AI 的行动依据，截断即
   *  无据可依）；进度行另取尾部窗口算，见 SUBAGENT_PROGRESS_LINE_TAIL。 */
  textBuf: string;
  /** thinking 累计  进度行数据源（滚动窗取尾行）。 */
  thinkBuf: string;
  /** 稳定行累积  展开看尾部输出（连续相同行去重，对齐 codex 子代理卡口径）。 */
  tail: string[];
  /** 时间序过程事件（text/think/tool_call/tool_result）。 */
  events: SubagentProgressEvent[];
  /** 子代理自己的过程流（展开后按主对话同款管线渲染）。条目 / 游标 / 环形窗口 /
   *  尾沿节流与进度行节流全在共享件里（`subagentStream.ts`）：本适配器只留
   *  「行源 = textBuf/thinkBuf 尾行」与「帧怎么建卡」两件协议知识。 */
  stream: SubagentStream;
  /** 流式 delta 已送达标记：完整块与 delta 双通道并存的 CLI 版本防正文翻倍。 */
  sawTextDelta?: boolean;
  sawThinkDelta?: boolean;
  /** 异步/同步终态报告里的实际模型与统计。 */
  model?: string;
  /** 已对账过的模型值（同一模型只判一次；迟到的终态报告给出不同模型时会再判一次，
   *  防「先到的增量帧恰好一致就永久放行」漏掉终态的真漂移）。 */
  driftCheckedFor?: string;
  /** 本应用为该角色配置的模型（对账命中/未命中都记，供卡面「配置 → 实际」同屏）。 */
  configured?: string;
  /** 配置值被改写（实际模型 ≠ 配置模型）：卡面警示。 */
  drift?: boolean;
  modelsUsed?: string[];
  agentType?: string;
  stats?: { totalTokens?: number; totalDurationMs?: number; totalToolUseCount?: number };
}

/** 滚动缓冲的最后一个非空行（进度行数据源，对齐 kimi/codex 子代理卡）。 */
function lastLine(buf: string): string {
  const lines = buf.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const t = lines[i]!.trim();
    if (t) return t;
  }
  return '';
}

/** tool_result content 可能是字符串或块数组 — 抽出文本。 */

/** 卡片/结构化报告 → content.subagent 形状（未捕获字段省略，保持 payload 最小）。
 *  收卡路径与「AgentOutput 迟到补挂」路径共用，避免两处口径漂移。 */
function toSubagentMeta(src: {
  model?: string;
  modelsUsed?: string[];
  agentType?: string;
  configured?: string;
  drift?: boolean;
  stats?: { totalTokens?: number; totalDurationMs?: number; totalToolUseCount?: number };
}): ToolCallContent["subagent"] {
  const out: NonNullable<ToolCallContent["subagent"]> = {};
  if (src.model) out.model = src.model;
  if (src.modelsUsed?.length) out.modelsUsed = src.modelsUsed;
  // 对账字段只在**确实配过模型**时下发（无配置可对账的引擎内置代理不带噪声）。
  if (src.configured && src.model) out.configured = src.configured;
  if (src.drift) out.drift = true;
  if (src.agentType) out.agentType = src.agentType;
  if (src.stats && (src.stats.totalTokens != null || src.stats.totalDurationMs != null || src.stats.totalToolUseCount != null)) {
    out.stats = src.stats;
  }
  return Object.keys(out).length ? out : undefined;
}

/** 从 tool_result block 或顶层 tool_use_result 中提取 Agent/Task 结构化报告。
 * 新 CLI 把 AgentOutput 放在 user 消息顶层的 tool_use_result；旧 CLI 可能把
 * 对象整体放进 block.content。三处候选都扫一遍，能拿到多少算多少。 */
function extractAgentOutputMeta(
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
function normalizeTodoStatus(s: string): PlanEntry['status'] {
  if (s === 'in_progress') return 'in_progress';
  if (s === 'completed') return 'completed';
  return 'pending';
}

function parseClaudeConfigCorruption(tail: string): { path: string } | undefined {
  const m =
    /Claude configuration file at (.+?) is corrupted: JSON Parse error/i.exec(tail) ??
    /Configuration error in (.+?): JSON Parse error/i.exec(tail);
  return m ? { path: m[1]!.trim() } : undefined;
}

function classifyExit(tail: string): 'client' | 'engine' | 'provider' {
  const m = tail.toLowerCase();
  if (m.includes('unauthenticated') || m.includes('401') || m.includes('403') || m.includes('login')) return 'provider';
  if (m.includes('quota') || m.includes('rate limit') || m.includes('429') || m.includes('overloaded')) return 'provider';
  if (m.includes('spawn') || m.includes('enoent')) return 'client';
  return 'engine';
}

function classifyResultError(msg: string): 'client' | 'engine' | 'provider' {
  const m = msg.toLowerCase();
  if (m.includes('auth') || m.includes('401') || m.includes('403') || m.includes('login') || m.includes('credit')) return 'provider';
  if (m.includes('quota') || m.includes('rate') || m.includes('429') || m.includes('overloaded') || m.includes('usage limit')) return 'provider';
  return 'engine';
}

/** Workflow 工具 `async_launched` 回执 → 子代理转录目录（绝对路径，引擎下发）。
 *  结构优先 `tool_use_result.transcriptDir`，兼容 `content` 内嵌对象与 `runId` 兜底推导禁用
 *  （runId ≠ task_id，本端不推导）。取不到返回 undefined（该卡无执行过程入口）。 */
function pickTranscriptDir(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const r = result as Record<string, unknown>;
  const direct = str(r.transcriptDir);
  if (direct) return direct;
  const c = r.content;
  if (c && typeof c === 'object') return str((c as Record<string, unknown>).transcriptDir);
  return undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}
/** CLI stdout 使用 snake_case；历史 transcript/兼容事件使用 camelCase。
 *  两条压缩路径共用解析，不能拿 transcript 形状假定 wire 形状。 */
function readCompactTokens(ev: Record<string, unknown>): { pre?: number; post?: number } {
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

/**
 * 模型身份比对键（帧自报 model ↔ result.modelUsage 键 ↔ 主模型候选 三方对齐）。
 *
 * 为什么需要它：帧自报模型实测可能带前缀（`stealth/union-alpha`），而
 * `result.modelUsage` 的键是裸模型名（大小写还可能不同 —— 实测 `k3-256k[1m]` /
 * `k3-256k[1M]` 分列两条）。两侧不按同一口径归一会让**主模型条目认不出来**：
 *   · 逐模型调用次数静默落空（该模型 requests 计 0，token 与行级 apiCalls 不受影响）；
 *   · ContextRing 窗口退回「末位 wins」，被后置的子代理窗口覆盖（见 handleResult 注释）。
 * 与统计侧 `normalizeModelName` 同款思路（那边还会解析 claude 别名槽位，这里不需要
 * —— 本函数的入参都是引擎已解析过的实际模型名）。
 *
 * 网关分段必须**斜杠与冒号都剥**（2026-09-28 实测事故：claude result.modelUsage
 * 的键是 `wb/g:deepseek-flash[1M]`，帧自报是裸名 `deepseek-flash`。旧实现只剥
 * 斜杠前缀 → 键算成 `g:deepseek-flash` ≠ `deepseek-flash`，调用次数认领落空 →
 * 统计侧「残差归行模型」把次数全补给裸名行，token/费用留在 `wb/g:` 行 ——
 * 按模型表撕成「一行 0 次有费用、一行有次数 0 token」。分段剥离的真源在
 * `@shared/modelName` 的 `stripGatewaySegments`，与 `normalizeModelName` 同判据）。
 */
function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/** user 消息 content → 纯文本（Monitor 事件通道把通知包在 text 块里）。 */
function extractMessageText(content: unknown): string {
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

/** Monitor 通知正文 → 可展示的事件行（不改写事件正文）。
 *  1. 优先取 `<event …>正文</event>`：2.1.296 把每条事件包在 event 标签里；
 *  2. 否则剥 wrapper 标签后逐行；`Monitor event: "…"` 摘要行解引号取原文。 */
function extractMonitorEventLines(text: string): string[] {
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
