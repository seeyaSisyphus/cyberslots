/**
 * Shared domain model — the engine-agnostic language spoken between
 * main process (engine adapters), preload bridge, and renderer UI.
 *
 * Everything the UI renders is a `UnifiedEvent` stream materialized
 * into `UnifiedMessage`s per session. Engine adapters (kimi/ACP,
 * codex/app-server) translate their native protocols into this model
 * and nothing engine-specific leaks past this file.
 */

import type { RaceAdoptStrategy, RacePreJudgeMode } from './race';
import type { STTSettings } from './stt';
import type { WebBrowserSettings, WebRecordingStep } from './webBrowser';
import type { ErrorDetail, ErrorRawDetail } from './errorDetail';
import type { SubagentActivity } from './subagentLiveness';
import type { BackgroundTaskSnapshot, BackgroundTaskStatus, BackgroundTaskView } from './backgroundTask';
import type { SkillProposalsView } from './skillProposal';

// ---------------------------------------------------------------- engines

// `omp` =「Oh My Pi」（协议壳 `omp --mode rpc-ui`），是 oh-my-pi 唯一的接入形态。
// id 永久稳定（进会话元数据/设置/赛马角色/远端协议）。2026-10-21 由 `omp-rpc` 正名而来
// —— 旧值只作为**存量数据/旧客户端**的兼容别名存在（`LEGACY_ENGINE_ID_OMP_RPC`），
// 新代码一律不再产出。
export type EngineId = 'kimi' | 'codex' | 'opencode' | 'omp' | 'antigravity' | 'claude' | 'dsh' | 'pi';

/** Codex multi-agent 运行时版本（resolveCodexMultiAgentVersion 的三态结果）。 */
export type CodexMultiAgentVersion = 'v2' | 'v1' | 'off';

/** 自定义子代理角色定义（跨引擎通用；prompt 对 kimi 等无定义层的引擎忽略）。 */
export interface SubagentRole {
  /** agent 键名；claude Task subagent_type / codex agent role 等。 */
  slug: string;
  displayName: string;
  icon?: string;
  /** 何时使用 —— 会进入主模型工具目录（Claude AgentDefinition.description）。 */
  description: string;
  prompt: string;
  /** 工具白名单；空/缺省 = 继承父线程全部工具。 */
  tools?: string[];
  /** 'inherit' 或引擎模型值域内的别名/ID。 */
  model: string;
}

/** 合并会话覆盖后的最终下发形态。model=undefined 表示 inherit。 */
export interface ResolvedSubagentDef {
  slug: string;
  description: string;
  prompt?: string;
  tools?: string[];
  model?: string;
}

/** 子代理配置的「生效进度」投影（主进程 → 渲染层）。
 *  codex/omp（spawn 级配置）改动后要挂起引擎进程才会生效：空闲即挂起（静默），
 *  在执行中则排队等收尾。渲染层据此显示一行状态，不做状态机、不给用户选择。
 *  hotApply 引擎（claude 回合边界自会下发）不入此通道；全局作用域引擎（opencode/kimi）等该引擎全部空闲后重启共享 server。 */
export interface SubagentApplyStatus {
  engine: EngineId;
  /** 仍在执行中、挂起后尚未让配置生效的会话数。0 = 已生效。 */
  pending: number;
  /** 共享 server 引擎「写不进对方进程」/「清不掉残留」时：
   *  pending 已清零但**并未应用**，渲染层据此改提示、且绝不弹「已生效」。 */
  degraded?: boolean;
  /** 降级成因（两端据此给不同文案，绝不笼统说「未应用」）：
   *  - external：kimi 复用了用户自跑的 web 实例，配置根本写不进去；
   *  - residual：用户改回「跟随引擎默认」，但引擎侧残留的 [secondary_model] 删不掉
   *    （POST /config 是 merge 语义），子代理仍绑定残留模型 —— 显示≠实际的现场。 */
  degradedReason?: 'external' | 'residual';
  /** 最近一次下发的证据档（ack = 引擎回执 / assumed = 未回执或被拒，只算已投递）：
   *  两端据此区分「确认生效」与「按投递处理」，绝不把投递当生效。 */
  evidence?: 'ack' | 'assumed';
}

/** 子代理过程流的一段（子代理自己的「对话」，展开后按主对话同款管线渲染）。
 *  与 SubagentProgressEvent 的区别：这条带**内容负载**（思考/正文全文、工具入参、
 *  工具结果），能还原成 UnifiedMessage 子集喂 buildStream/foldFinishedTurns；
 *  SubagentProgressEvent 只是卡面进度行摘要（仍是 progress.line 的数据源）。
 *
 *  seq 单调递增：适配层每次 emit 带的是**增量**（同 seq 反复出现 = 同一段的
 *  累加/更新），渲染层 foldMessage 按 seq 合并去重 —— 避免每次全量重发整个
 *  转录（那是 O(n²) 的 IPC 与落盘开销）。 */
export interface SubagentTranscriptEntry {
  /** 单调递增序号，同一段的更新复用同一 seq。批量派发的一张卡内，各成员用互不重叠
   *  的 seq 段（适配器按成员序号分配 `seqBase`），合并侧只认 seq 唯一性。 */
  seq: number;
  /** `notice` = 子代理自身压缩/告警等系统行（不是模型正文，渲染层不得并入相邻气泡）。 */
  kind: 'text' | 'think' | 'tool_call' | 'tool_result' | 'notice';
  /** text/think = 正文全文（适配层每次发该条目**当前完整正文**，非 delta ——
   *  渲染层整体替换，丢帧不会永久损坏文本）；tool_call = **展示目标**（命令原文 /
   *  文件路径 / 搜索 pattern；缺省退到工具名，见 `subagentTranscript.titleOf`）。 */
  text?: string;
  /** tool_call 的入参 JSON 原文（截断见各适配层）。 */
  input?: string;
  /** tool_result 的结果正文。 */
  output?: string;
  /** tool_call/tool_result 的引擎侧调用 id —— 与 tool_result 配对成完整工具卡。 */
  toolCallId?: string;
  /** tool_call 的工具类别（映射 ToolCallContent.toolKind 的同一枚举口径）。 */
  toolKind?: string;
  /** tool_call 的**引擎原始工具名**（`bash` / `read` / `grep`…）。渲染层据它选动词与
   *  卡片形态；`text` 承载展示目标（命令 / 路径），两者不可互相顶替。
   *  旧数据无此字段时由 `text` 兜底（历史 omp 曾把二者混用）。 */
  toolName?: string;
  /** tool_call 的执行中增量输出标记：true 时即使已有 `output` 也仍是进行中；
   *  终态 `tool_result` 到达或转录关闭（`closed`）后按结果判 completed/failed。 */
  streaming?: boolean;
  /** `notice` 条目的严重级别（渲染层用于着色/图标；缺省 info）。 */
  noticeLevel?: 'info' | 'warning' | 'error';
  ok?: boolean;
  ts: number;
}

/** 子代理任务卡的过程事件（主进程环形缓冲，随 progress 下发）。 */
export interface SubagentProgressEvent {
  kind: 'text' | 'think' | 'tool_call' | 'tool_result';
  title: string;
  detail?: string;
  ts: number;
}


/** Omp 运行时扩展 provider 名单 —— 命中表示引擎启动后才被发现、目录默认不展示；
 *  选到该 provider 的模型时引擎需 respawn 去 --no-extensions。详见 §4.17。 */
export const OMP_RUNTIME_PROVIDERS: readonly string[] = ['codebuddy'];

/** oh-my-pi 的基础思考档 —— 精细档由模型目录 thinking[] 扩展（值域随模型变化）。
 *  桌面 effort 解析、远端目录水合、手机端兜底共用此单一真源。 */
export const OMP_BASE_EFFORTS: string[] = ['off', 'auto'];

/** 引擎展示名 — renderer 徽标与主进程系统公告共用（单一真源，勿在别处再定义）。 */
export const ENGINE_LABELS: Record<EngineId, string> = {
  codex: 'Codex',
  kimi: 'Kimi Code',
  opencode: 'opencode',
  omp: 'Oh My Pi',
  antigravity: 'Antigravity',
  claude: 'Claude Code',
  dsh: 'DeepSeek Harness',
  pi: 'Pi',
};

/** 引擎短名（空间敏感位：移动端网格、赛马发令角色行、紧凑徽标等）。
 *  仅 dsh 精简为 DSH，其余引擎本身较短（≤11字符）保持不变。 */
export const ENGINE_SHORT_LABELS: Record<EngineId, string> = {
  codex: 'Codex',
  kimi: 'Kimi Code',
  opencode: 'opencode',
  // 空间敏感位也给全名「Oh My Pi」（8 字符，放得下）；品牌名不缩写。
  omp: 'Oh My Pi',
  antigravity: 'Antigravity',
  claude: 'Claude Code',
  dsh: 'DSH',
  pi: 'Pi',
};

/** 已退役的引擎 id：2026-10-21 引擎正名 `omp-rpc` → `omp`（oh-my-pi 只剩一条协议壳）。
 *  **只用于兼容存量数据与旧客户端载荷**（会话元数据/设置/定时任务/赛马/远端协议），
 *  新代码一律用 {@link EngineId} 产出。 */
export const LEGACY_ENGINE_ID_OMP_RPC = 'omp-rpc';

/** 退役的**持久化/协议键名**（JSON 字段，不是引擎 id —— 旧键是驼峰形态）：
 *  `omp-rpc` 时代的隐藏模型黑名单与其增量补丁键，仅用于兼容旧设置文件/旧手机端。 */
export const LEGACY_OMP_RPC_HIDDEN_MODELS_KEY = 'ompRpcHiddenModels';
export const LEGACY_OMP_RPC_HIDDEN_MODELS_DELTA_KEY = 'ompRpcHiddenModelsDelta';

/** 引擎 id 归一：退役 id → 当前 id；**其余原样返回**（不做白名单校验）。
 *  用于「后面还有校验/已知合法」的边界（如 RPC 入参的 `as EngineId` 位置），
 *  保证旧客户端载荷不会在深水区才炸。 */
export function coerceEngineId(value: string): EngineId {
  return (value === LEGACY_ENGINE_ID_OMP_RPC ? 'omp' : value) as EngineId;
}

/** 引擎 id 归一 + 校验（兼容边界唯一入口）：旧 id → 当前 id；非法值返回 undefined。
 *  存量文件由各自迁移处理（sessions/settings/cron/races）；此函数给**外部载荷**
 *  （旧手机端 PWA、手编 IPC/RPC 请求）兜底 —— 升级后旧键不得静默落空。 */
export function normalizeEngineId(value: unknown): EngineId | undefined {
  if (typeof value !== 'string') return undefined;
  const id = coerceEngineId(value);
  return Object.hasOwn(ENGINE_LABELS, id) ? id : undefined;
}

/** 引擎展示名（**别名安全**）：先把退役 id 归一为当前 id 再查表，未知 id 原样返回。
 *
 *  为什么需要：手机 PWA 与桌面宿主是**两套独立部署物**（滚动升级）。新手机端先上线、
 *  桌面宿主仍是旧版时，宿主仍会发 `omp-rpc`；直接 `ENGINE_LABELS[id]` 会落空成原始
 *  字符串（选引擎条显示 "omp-rpc"）、`EngineIcon` 也没有字形（图标消失）。这里只做
 *  **展示层**归一 —— wire 上的 id 仍用宿主给的原值，新建会话/切引擎不受影响。 */
export function engineDisplayLabel(id: string, opts?: { short?: boolean }): string {
  const key = coerceEngineId(id);
  return opts?.short ? ENGINE_SHORT_LABELS[key] ?? key : ENGINE_LABELS[key] ?? key;
}

/** 获取引擎展示名：opts.short 为 true 时取短名（DSH），默认取全称（DeepSeek Harness）。 */
export function engineLabel(id: EngineId, opts?: { short?: boolean }): string {
  return engineDisplayLabel(id, opts);
}

/** browser/computer 工具（每会话 MCP 注入）的引擎支持矩阵 —— 与主进程
 *  SessionManager.buildAdapter 的 logDegraded 分支保持同步：kimi 走唯一的 KAP
 *  通道，无注入面；opencode/antigravity/dsh 亦无注入面。
 *  注意：此矩阵只管 cyberslots 自家工具的挂载——引擎自身配置文件
 * （mcp.json / ~/.codex / opencode.json）里的 MCP 由引擎自己加载，不受影响。 */
export type McpToolSupport = 'supported' | 'unsupported';
export const MCP_TOOL_SUPPORT: Record<EngineId, McpToolSupport> = {
  codex: 'supported',
  kimi: 'unsupported',
  opencode: 'unsupported',
  // omp 走 **host tools 桥**（`set_host_tools` 注册 + 进程内 `host_tool_call`
  // 直连，见 `src/main/engine/omp/hostToolsBridge.ts`）——RPC 面没有 ACP 的
  // `mcpServers` 字段，注入面换桥但**支持**。
  'omp': 'supported',
  antigravity: 'unsupported',
  claude: 'supported',
  dsh: 'unsupported',
  // Pi 核心**有** MCP（1.4.0 起 `@earendil-works/pi-mcp` + codemode）：配置面是
  // `~/.pi/agent/mcp.json`（用户全局，本程序不写）与项目 `.pi/mcp.json`（需 project
  // trust）。本程序走**官方扩展 API** `pi.registerMcpServer` 做 per-session 注入
  // （扩展文件由 `src/main/engine/pi/resolvePi.ts` 生成，经 `--extension` 加载）——
  // 不写用户全局配置、不在用户仓库落文件、也不注入任何审批扩展。
  pi: 'supported',
};

/** 引擎是否支持 Plan 模式独立开关。dsh 行恒 false —— 它只表示「不看 preset 的
 *  最小保证」，实际可用性由 {@link planModeSupported} 按 preset 细化（见该函数）。
 *  主进程与渲染层共用此矩阵做创建/恢复/UI 闸口。
 *
 *  ⚠ 两表语义不得互并：dsh 行恒 false 是「不看 preset 的最小保证」；UI 的**轴
 *  可见性**（该引擎有没有 Plan 轴）用 {@link planModeEngineSupported}（dsh 恒 true
 *  特判），**实例可用性**（当前 preset 下能不能开）才用 {@link planModeSupported}。 */
export const PLAN_MODE_SUPPORT: Record<EngineId, boolean> = {
  codex: true,
  kimi: true,
  opencode: true,
  // omp **无 plan 模式**（用户裁决 ⑤）：RPC 面没有 plan 通道，计划轴整体走 todo 轴
  //（`plan.update` 仍按 native 表态，见 `@shared/engineCapabilities`）。引擎级不支持 →
  // UI Plan 入口隐藏（不是置灰）。
  'omp': false,
  antigravity: true,
  claude: true,
  dsh: false,
  // Pi 核心没有 plan 模式（无 plan 通道、无只读沙箱）：Plan 轴整体隐藏（不是置灰）。
  pi: false,
};

/**
 * 按会话实际形态判定 Plan 开关是否可用 —— dsh 下收看 preset，其余引擎恒用矩阵。
 *
 * 为什么 dsh 要按 preset 分档：dsh 的 plan 模式是 `plan-mode` 插件提供的
 *（standard / ptc / cordis 挂载，`minimal` 未挂载 ——
 * `packages/bundle/web-app/presets/*.patch.yml`）。`minimal` 会话切 plan 是
 * 命令未注册的死路径，故 UI 不给按钮；其余档位 plan 走 `/plan` + `exit_plan_mode`
 * 的 user-questions 审批，链路可用。
 *
 * @param engine 会话引擎。
 * @param agentPreset dsh 会话的 agent preset。两种缺省形态统一按「dsh web 默认
 *  standard」判支持：① 历史会话未存此字段；② 未显式指定且引擎默认也未设
 *  （SessionManager 不钉死 standard，留由 dsh roster 兜底，而 web 默认即 standard）。
 *  只有显式落到 `minimal` 才判不支持。**必填**（可显式传 `undefined`）：漏传会让
 *  dsh minimal 会话静默按 standard 判支持（漏闸），故由类型层强制调用方表态。
 *  引擎级轴可见性（不看 preset）请用 {@link planModeEngineSupported}。 */
export function planModeSupported(engine: EngineId, agentPreset: string | undefined): boolean {
  if (engine !== 'dsh') return PLAN_MODE_SUPPORT[engine];
  return agentPreset !== 'minimal';
}

/**
 * 引擎是否**设有 Plan 轴**（引擎级轴可见性，不看会话 preset）。
 *
 *  - dsh 恒 true：standard / ptc / cordis 都挂载了 plan-mode，只有 `minimal` 没有 ——
 *    这与改动前单参调用 `planModeSupported('dsh') === true` 逐字等价；
 *  - 其余引擎查 {@link PLAN_MODE_SUPPORT}（如 omp = false → UI Plan 入口整条隐藏）。
 *
 *  ⚠ 严禁写成 `return PLAN_MODE_SUPPORT[engine]`：该表 dsh 行恒 false，是「最小保证」
 *  语义；误用会把 dsh 全部会话的 Plan 行从可见翻成隐藏（行为变更）。
 *  实例可用性（当前 preset 能否开）走 {@link planModeSupported}。 */
export function planModeEngineSupported(engine: EngineId): boolean {
  return engine === 'dsh' ? true : PLAN_MODE_SUPPORT[engine];
}

/** Session permission mode — 纯审批轴；plan 已拆为独立开关 SessionMeta.planMode（两轴正交，修复进/出 plan 丢权限档）。 */
export type PermissionMode = 'default' | 'auto' | 'yolo';

export type SessionStatus =
  | 'starting' // engine process/session being created
  | 'idle' // ready, no active turn
  | 'running' // turn in flight
  | 'awaiting' // blocked on permission / ask-user answer
  | 'error'
  | 'closed';

/** 消息来源：user = 用户在界面主动发送；auto = 定时/赛马/自动续跑等程序代发。
 *  自动来源在会话 running/awaiting 时会被主进程安全门拦截，避免并发打断或
 *  在审批弹窗上替用户回车。 */
export type PromptOrigin = 'user' | 'auto';

/** `SessionManager.prompt()` 的投递结果。
 *
 *  为什么需要它（2026-10-01 幽灵提问 + cron 假成功事故）：投递期被中止时
 *  `prompt()` 曾静默 resolve —— 调用方一律以为「发出去了」。程序化调用方
 *  （cron / 赛马 / 自动续跑）据此记 `lastResult='ok'` 并发成功通知，而引擎
 *  根本没跑；渲染层则留下一条永不收敛的乐观气泡。
 *
 *  语义：`delivered === false` 表示**引擎必然没收到**这条消息（`adapter.prompt`
 *  未被调用）。此时若 `persisted === true`，主进程已把该条用户消息回滚出库
 *  （与 setGoal 失败回滚同语义），调用方不应再把它当作已发生的提问。 */
export interface PromptDeliveryResult {
  /** 是否已交到引擎（`adapter.prompt/command/promptSkill` 被调用）。 */
  delivered: boolean;
  /** 未送达的原因（delivered=true 时缺省）。 */
  reason?: 'aborted' | 'superseded';
  /** 中止时该条用户消息是否曾落库（落库即回滚，供调用方如实记账）。 */
  persisted?: boolean;
  /** 中止发生的阶段（判别用）。 */
  phase?: 'runtime' | 'marking' | 'vision' | 'history' | 'appended';
}

/** 自动发送被安全门拦截的错误哨兵（嵌在 Error.message 里，主/渲染层据此识别）。 */
export const AUTOMATED_PROMPT_BLOCKED = 'AUTOMATED_PROMPT_BLOCKED';

export interface ModelInfo {
  /** Alias used to select the model (config.toml alias / catalog id). */
  id: string;
  name: string;
  provider: string;
  engine: EngineId;
  maxContextSize?: number;
  /** Thinking/reasoning levels this model supports (empty = none). */
  thinkingLevels?: string[];
}

/** 会话级能力快照 — 由主进程在 adapter 构建后按可选方法存在性计算
 *（单一真源 = EngineAdapter 接口），经 session.meta patch 推给 UI 做
 * 控件显隐。同一引擎不同通道能力可不同（kimi KAP 有 goal/steer，
 * ACP 没有），所以挂在会话而非引擎 id 上。 */
export interface SessionCapabilities {
  goal: boolean;
  steer: boolean;
  fork: boolean;
  compact: boolean;
  /** 引擎原生 swarm 模式开关（kimi KAP swarm_mode）；无原生面的引擎不渲染
   *  该控件（委派交由模型自主决策）。旧快照缺此字段 = 不支持。 */
  swarm?: boolean;
  /** 中途替换 goal（busy 时编辑立即生效、不打断在跑回合）：单一真源 = adapter
   *  supportsLiveGoalEdit（codex）。不支持的引擎 busy 时隐藏 goal 编辑入口，
   *  goal 提交退回 FIFO 队列。旧快照缺此字段 = 不支持。 */
  goalLiveEdit?: boolean;
  /** 引擎原生塔模式开关（kimi KAP tower_mode）；无原生面的引擎不渲染该控件。
   *  **注意**：引擎侧另有 `KIMI_CODE_EXPERIMENTAL_TOWER` 实验开关（默认关），
   *  能力快照只表达「协议面存在」，不代表用户已打开实验开关 —— 后者由
   *  setTower 的失败文案如实透出（见 TowerErrorKind）。旧快照缺此字段 = 不支持。 */
  tower?: boolean;
  /** 「引导中可撤回」：引擎提供按 messageId 撤销**已受理、尚未消费** steer 的通道
   *  （claude / opencode / dsh）。仅该位为 true 的会话在引导中的队列行显示撤回图标；
   *  旧快照缺此字段 = 不支持（不显示撤回入口，行为与旧版一致）。 */
  steerCancel?: boolean;
}

/**
 * `EngineAdapter.cancelSteer` 的结果。
 *
 *  · `cancelled`   —— 引擎已撤销，该输入不会再进入当前回合；
 *  · `consumed`    —— 已被当前回合消费（或引擎已无法再定位），撤回失败；
 *  · `unsupported` —— 该引擎没有撤回通道（能力面 `steerCancel` = unsupported）；
 *  · `unknown`     —— 协议错误/超时等无法判定，调用方按失败如实提示。
 */
export type SteerCancelResult = 'cancelled' | 'consumed' | 'unsupported' | 'unknown';

/** 单仓库 worktree 身份条目（会话级隔离检出的最小事实集）。
 *  身份以创建时记录为准：分支后被切走、worktree 后被外部删除都不回写本结构
 *  （展示层读实时分支，恢复走 ensureAlive 按 branch/path 重建）。 */
export interface WorktreeEntry {
  /** 用户侧源目录（canonical，创建时选择的项目/工作区目录）。 */
  sourceRepo: string;
  /** git 主工作区根 —— 侧栏分组键；源本身是 linked worktree 时仍归组到主仓库。 */
  repoRoot: string;
  /** 该仓库实际建出的分支名（会话级同名，撞名仓库自动 -2/-3 后缀）。 */
  branch: string;
  /** worktree 检出绝对路径（默认在 userData/worktrees 下）。 */
  path: string;
  /** 本程序创建并托管：删除最后一个引用会话时联动清理。 */
  managed: boolean;
  /** 创建时基准 commit（orphan 空仓库为 ''）；删除清理据此判分支有无新增提交。 */
  baseCommit: string;
  /** 合流目标分支（创建时源仓 HEAD 所在分支名；同时双写仓内 git config
   *  branch.<branch>.base 防台账丢失）。旧数据缺省 = 合流预检时回落
   *  仓内 config → 源仓当前检出分支。 */
  baseBranch?: string;
  /** 源目录相对 repoRoot 的相对路径（正斜杠；子目录项目映射进 worktree 内同位置）。 */
  relCwd?: string;
}

/** 会话级 worktree 身份：branch = 会话任务分支名（跨仓库同名，chip 显示用），
 *  entries 逐仓库一条（单目录项目 = 1 条；同仓多目录去重后共享一条）。 */
export interface SessionWorktree {
  branch: string;
  entries: WorktreeEntry[];
}

export interface SessionMeta {
  /** App-level id (stable across engine restarts). */
  id: string;
  engine: EngineId;
  /** Engine-native id: ACP sessionId / codex threadId. */
  engineSessionId?: string;
  /** engineSessionId 建立时的 cwd（仅 cwd 绑死会话存储的引擎维护：dsh/omp/opencode）。
   *  与 meta.cwd 失配 = 会话已被合流回源/迁移换目录，resume 必败应跳过重开。 */
  engineSessionCwd?: string;
  title: string;
  /** Working directory ('' = pure-chat mode, no workspace bound). */
  cwd: string;
  chatMode: 'chat' | 'work';
  modelId: string;
  /** 会话级思考深度（用户显式选择/本程序新会话默认；undefined = 跟随
   *  引擎配置/目录默认解析链）。与 renderer `efforts` 内存态同源，持久化
   *  到 sessions.json，重启后据此回填 —— codex 引擎会话档不跨进程保留。 */
  effort?: string;
  /** 权限档（审批轴）。`PermissionMode` 是统一枚举，但**每引擎可用值域不同**
   *  （Pi 核心无权限面，只有 default）—— 创建/恢复/投影一律经
   *  `@shared/permissionModes` 的纯函数收敛，禁止在消费点写 engine 特判。 */
  permissionMode: PermissionMode;
  /** 计划模式独立开关 — 与 permissionMode 正交（进/出 plan 不再改权限档）。 */
  planMode: boolean;
  /** dsh 会话的 agent preset（仅 dsh 消费）。创建时定，之后不可改 —— dsh 引擎侧
   *  在会话跑过首个回合后即锁死（agent-preset/locked）。缺省 = 跟随
   *  settings.engineDefaults.dsh.agentPreset，两者皆空则由 dsh 侧默认兜底。
   *  由 session/create 响应回写为服务端实际解析值，保证 UI 显示 = 实跑值。 */
  agentPreset?: string;
  status: SessionStatus;
  createdAt: number;
  /** 最近一次真实活动时刻（回合开跑/收尾/元数据变更只刷本会话自身；
   *  fork/切引擎子分支的活动不物理改写祖先 —— 家族冒泡只发生在排序期，
   *  见 `@shared/sessionFamily`）。展示时间与排序解耦：卡片显示本体时间，
   *  排序用家族时间戳。 */
  updatedAt: number;
  /** 最近一个回合的完成时刻（turn.ended 盖章）— 总控台「最近完成」列
   *  的排序/时间展示专用。updatedAt 会被已读/改名/切模型等展示态操作刷新，
   *  不能表达「完成顺序」；缺省（旧数据/从未跑完）回落 updatedAt。 */
  completedAt?: number;
  pinned: boolean;
  /** 锁定对话：锁定时禁止归档，必须解锁后才能归档（防止重要对话被误归档/删除）。 */
  locked?: boolean;
  /** Set when this session was forked off another one. */
  parentId?: string;
  /** Sidechat 临时分支标记：不入侧栏，只活在主对话右侧 SideChatPanel；
   *  关 tab 即删（阅后即焚）。持久化到 sessions.json，重启后仍不入侧栏。 */
  sidechat?: boolean;
  /** 赛马角色会话标记：所属 RaceGroup id。侧栏隐藏，仅从宿主对话的
   *  赛马菜单进入赛马视图查看（赛马寄生于发起它的对话）。 */
  raceId?: string;
  /** Sidebar grouping: id of the WorkspaceInfo this session belongs to. */
  /**
   * 本会话生效的工作区根目录（slot 顺序）—— 与 WorkspaceInfo.folders 解耦，
   * 会话可单独增删目录不改工作区实体。普通项目会话 = [cwd]；旧数据缺省时
   * 读取端回退 workspace.folders。详见 §4.1「会话级工作区」。 */
  workspaceRoots?: string[];
  workspaceId?: string;
  /** 隔离 worktree 身份（创建期定死，new/existing 两种模式）：cwd/workspaceRoots 已
   *  映射为 worktree 路径；fork = 从父分支实时 tip 新建独立检出（开新方向），
   *  换引擎/sidechat 原样继承（同任务接力/同现场内问答，共享目录不新建）。 */
  worktree?: SessionWorktree;
  /** 会话级子代理模型覆盖：engine → (roleSlug → model)。缺省 = 跟随全局角色表。 */
  subagentOverrides?: Partial<Record<EngineId, Record<string, string>>>;

  /** Marks sessions that finished a turn while not being viewed. */
  unread?: boolean;
  /** 归档：不在侧栏展示，从「已归档」入口查看/还原；与删除（discard）不同，数据全保留。 */
  archived?: boolean;
  /** 归档发生的时间戳（ms）；用于归档列表中按归档时间排序。 */
  archivedAt?: number;
  /**
   * Fallback-fork context: serialized parent history injected before the
   * first prompt when the engine has no native session/fork. Cleared after use.
   */
  contextSeed?: string;
  /**
   * 本会话**已知的**模型上下文窗口（token），随 usage.update / 切模型同步写入。
   *
   * 为什么必须落盘（2026-09-26 事故）：`SessionManager.lastUsageSnapshot` 是运行时内存
   * Map，重启即空；而「丢上下文→重播」的种子预算 = 窗口的一半（`replaySeedBudget`），
   * 窗口缺失就恒落 40k 地板 —— 实测 22 次降级里 16 次的种子字符精确贴着 40000。
   * 落盘后重启首回合即有窗口，种子能按真实窗口给（1M 窗口 → 500k，而非 40k）。
   */
  contextWindow?: number;
  /**
   * 本会话的 `contextSeed` 是**切引擎交接种子**（用户在预检框里显式选定档位、并由分割线/
   * 回执/cron 台账如实披露过口径）。
   *
   * 为什么需要这个持久化标记（2026-09-26 审核）：预投递闸门会按「当前预算」收窄超预算的
   * 种子（防超窗发不出去），而闸门原本靠**内存里的交接回执**豁免交接种子 —— 回执不落盘，
   * 于是「fork 后、首发 prompt 前重启」或「首发回合失败但种子被保留」两种情况下豁免失效，
   * 闸门会把 100k 的交接种子砍到 40k 地板，而分割线/回执/台账照旧宣称「全量交接」。
   * 该标记随种子一起写、在种子真正投递成功时清除（与回执同生命周期）。
   */
  /** true = 本会话的 `contextSeed` 是「按目标窗口算过预算」的交接/分支种子（切引擎
   *  keep-prose 档、或 fork 的 fitted 种子）——预投递闸门据此**整支豁免**，不再按
   *  「当前窗口的一半」重新收窄：那会把已经算好并（切引擎路上）披露过的量静默砍小。
   *  回执只活在内存，故该标记必须落盘，否则「fork/切换后首发前重启」时豁免失效。 */
  contextSeedIsHandover?: boolean;
  /**
   * Sidechat 分支起始时从父会话继承的历史条数。上下文仍完整保留
   * （native engineSessionId 或 contextSeed），此计数仅供 SideChatPanel
   * 隐藏这段继承历史——分支面板只显示分支内新产生的问答，不重复渲染主对话。
   */
  forkSeedCount?: number;
  /**
   * **切引擎交接**产生新会话时，本次交接实际搬过去的历史量（token 估算，与切换
   * 分割线披露的 `≈N tokens` 同源，见 SessionManager 的 `actualTokens`）。
   *
   * 为什么需要它（2026-10-02 用户报障「切引擎后没有上下文窗口」的配套修复）：
   * 分支新会话的消息库 = 父历史（`saveMessages(id, history)`），故「免跑回合即显
   * 上下文用量」的种子尾扫（`usageSeedFromMessages`）会把**父会话最后一次
   * `turn_end.contextUsed`** 当成新会话占用 —— 而那是旧引擎旧窗口的读数。同引擎
   * fork 时它恰好正确（同一份转录），但**切引擎**尤其 keep-prose 档（历史被裁到
   * `handoverSeedBudget(window)`）时，父读数可能远大于新窗口 → 补上窗口后立即
   * 假报超窗（`ContextOverflowRail` / `ContextOverflowPill` 只看 `used>size`，
   * 不认 origin）。故切引擎分支在首回合前用**交接量**而非父读数当 used。
   *
   * 生命周期：fork 时写入 → **引擎首个带窗口（size>0）的实报 `usage.update` 清除**
   *（此后尾扫拿到分支自己的真实读数）。注意合成种子帧（`origin:'resume-seed'`，其 used
   *  正是本字段、会流经 usage.update 处理器）**不得**触发清除 —— 否则种子帧会退役掉
   *  生成它自己的标记，「首开分支 → 重启」后假超窗复活。重启持久（内存帧会随重启
   *  复活父读数，故必须落盘）。同引擎**文件级** fork 不写；走种子档的 fork 会写
   *  （= 种子字符数，供首回合前的占用环）。
   */
  branchSeedTokens?: number;
  /**
   * Fork 锚点：分叉时种子历史中最后一条 user 消息的 id 与摘要文本。
   * 供 SideChatPanel seam 行展示分叉位置、Tab tooltip 区分多分支、
   * 以及「在主对话中定位」跳转。fork() 时一次性计算，不随后续变化。
   */
  forkAnchorId?: string;
  forkAnchorText?: string;
  /**
   * 引擎切换分支（forkToEngine 产物）：数据上仍是新会话（干净的分支模型，
   * 父会话原生上下文完整保留可无损回切），但视觉上接管父会话 —— 侧栏沿
   * parentId 链折叠，同一条对话永远只显示链上最新叶子。
   */
  chained?: boolean;
  /** fork / 切引擎产生新会话时的「定时任务去向」rail（一次性；见 CronRailState）。 */
  cronRail?: CronRailState;
  /**
   * 原生分叉待就：新会话首个 prompt 时从父会话分叉出独立副本（引擎侧真分支，
   * 无需重放历史）。分叉实例化后由主进程清空。两个通道共用本字段：
   *
   *   · **claude**：`--resume <此 id> --fork-session`（转录复制失败时的惰性档）。
   *   · **codex**：分支**自己的进程**首次启动时执行 `thread/fork`（见
   *     `forkPendingLastTurnId` 与 CodexAdapter.forkFromThreadId）。
   *     父进程执行会让分支永远 resume 不上（fork 的 rollout writer 归执行进程，
   *     2026-10-07 真机事故），故必须延迟到分支进程。
   */
  forkPendingFromId?: string;
  /**
   * codex 惰性分叉的**回合锚点**：`thread/fork` 的 `lastTurnId`（fork 到该回合
   * 含为止）。父会话回合进行中时必须有值 —— 缺省的全量 fork 会把**半截在途回合**
   * 也复制进分支（用户会看到分支里凭空多出一段没答完的话）。
   * 分叉实例化后与 `forkPendingFromId` 一起清空。
   * **不进广播/远程投影**（纯主进程与 codec 之间的状态，见 projectMetasForBroadcast）。
   */
  forkPendingLastTurnId?: string;
  /**
   * **协议级原生交接待注入**（跨引擎切换，只有 `inject` 没有 `encode` 的 codec）：
   * 协议级 codec 把历史注入一个**已存在**的引擎侧会话，所以切引擎时拿不到
   * `engineSessionId`（会话尚未建），只能先落这个标记：等 `startRuntimeInner`
   * 让引擎建好会话（id 由适配器回填）之后、首条 prompt 派发之前，才把本会话历史
   * 经 codec 注入进去。成功/失败都**立即清标记**（一次性待办），失败回落文本种子。
   *
   * 值 = 目标引擎 id（= `meta.engine`，冗余存一份是为了「引擎被换掉后标记自动作废」：
   * 注入前会核对 `nativeHandoverPending === engine`，不一致即视为陈旧标记丢弃）。
   *
   * **持久化**：与 contextSeed 同理 —— 用户可能在注入发生前关掉应用，重启后标记
   * 仍要生效（否则历史静默丢失）。**不进广播/远程投影**（见
   * `SessionManager.projectMetasForBroadcast` 与 `remote/settingsProjection` 的注释）：
   * 纯主进程内部状态，两端渲染层都不消费。
   */
  nativeHandoverPending?: EngineId;
  /** 能力快照（启动过一次后才有）；缺省时 UI 按引擎 id 兼容兑底。 */
  capabilities?: SessionCapabilities;
  /** Codex 会话实际/预测生效的 multi-agent 版本（v2/v1/off）。
   *  首条 prompt 前由渲染层按 config+model 预测；CodexAdapter 观察到
   *  v1/v2 专有协作工具后回填实际值，供后续回合与重启后粘性使用。 */
  codexMultiAgentVersion?: CodexMultiAgentVersion;
  /** kimi 会话实际走的通道：kap（kimi web REST+WS，全能力）/
   *  acp（stdio，窄面兜底）。会话粒度一选定终身 — 两侧引擎代际
   *  不同（v1/v2），跨通道 resume 不保证成功。 */
  /** @deprecated 已无消费方：kimi 只有 KAP 一个通道，通道选择概念已废弃。
   *  保留此注释位置以便旧 sessions.json 的残留键被识别为「历史字段」。 */
  /** 上次运行被打断（重启前仍 running/awaiting/starting 的会话）。
   *  由 loadPersistedMetas 打标，prompt() 续跑时清除；
   *  `at` = 打断时刻，UI 用它展示「进行到哪一步」的相对时间。 */
  interrupted?: { at: number };
}

// ---------------------------------------------------------- message model

export type ToolCallStatus = 'pending' | 'in_progress' | 'completed' | 'failed' | 'canceled' | 'proposed';

/** 代码评审单条结论（claude `ReportFindings`；字段名归一为 camelCase，引擎原文的
 *  `short_summary` / `failure_scenario` 由适配器映射）。 */
export interface ReviewFinding {
  /** 仓库相对路径（引擎原文，不重写）。 */
  file: string;
  /** 1-based 行号；引擎未给则缺省。 */
  line?: number;
  /** 一句话缺陷陈述。 */
  summary: string;
  /** ≤60 字符的紧凑标签（引擎自报；缺失时消费端回落 summary）。 */
  shortSummary?: string;
  /** 具体输入/状态 → 错误输出（数据层不截断，契约 225）。 */
  failureScenario: string;
  /** 缺陷类别原文（correctness / simplification / efficiency / test-coverage …）。 */
  category?: string;
  /** 验证状态（**不是**严重度；数组顺序才是严重度降序）。 */
  verdict?: 'CONFIRMED' | 'PLAUSIBLE';
  /** 修复后重报时的处置结果（首次报告缺省）。 */
  outcome?: 'fixed' | 'skipped' | 'no_change_needed';
}

/** 一次评审调用的结构化结论。`level` 是引擎自报档位原文，不翻译。 */
export interface ReviewFindings {
  level?: string;
  /** 按引擎上报顺序（= 严重度降序）；**不合并**多次调用的结果。 */
  items: ReviewFinding[];
}

/** Claude Code `Monitor` 工具（2.1.296）的监控任务视图。
 *  引擎侧一个工具调用盯一条命令（每行 stdout 一个事件）或一个 WebSocket
 *  （每个文本帧一个事件），到期/退出/断连结束。适配器只做投影与有界聚合，
 *  不伪造事件。 */
export interface MonitorTaskView {
  /** 监控对象类型。 */
  kind: 'command' | 'ws';
  /** 命令行原文或 WebSocket URL。 */
  target: string;
  /** 引擎下发的超时（ms）。 */
  timeoutMs: number;
  /** 开卡时刻（epoch ms，本地计时兜底）。 */
  startedAt?: number;
  /** 已运行时长（引擎自报优先，缺失时由 startedAt 推算）。 */
  elapsedMs?: number;
  /** 已收到的事件数（stdout 行 / WS 文本帧）。 */
  eventCount?: number;
  /** 最后一条事件原文（折叠态一行摘要）。 */
  lastEvent?: string;
  /** 有界事件尾部（最近 N 条，仅供展开区）。 */
  events?: string[];
  /** 命令退出码（命令型）。 */
  exitCode?: number;
  /** 是否因 `timeout_ms` 到期结束。 */
  timedOut?: boolean;
}

export interface ToolCallContent {
  /** Best-effort textual output/diff preview extracted from the engine. */
  text?: string;
  /** Structured diff, when the tool edited a file. */
  diff?: { path: string; oldText?: string; newText?: string };
  /** Unified diff patch text (opencode edit/write metadata; omp hashline/ast_edit). */
  patch?: string;
  /** 编辑完成后的行数变更统计（+N / -N 徽章）。 */
  additions?: number;
  deletions?: number;
  /** 文件变更性质 — A（新增）/ M（修改）/ D（删除）徽章。 */
  changeKind?: 'add' | 'modify' | 'delete';
  /** grep/glob 等搜索类工具的命中数（"N results"）。 */
  matches?: number;
  /** shell 退出码（非 0 显示 Exit N）。 */
  exitCode?: number;
  /** 命令卡的**原始命令行**（引擎上报原文，未清洗）：卡面 title 走的是展示标签
   *  （剥 shell 包装 / 引擎自加的 cd 前缀，见 @shared/shellCommand），展开区显示这
   *  份原文 —— 包装层被剥掉不等于信息丢失，需要看「到底怎么执行的」时以它为准。
   *  仅命令类卡（toolKind execute）产出。 */
  command?: string;
  /** 该工具**当前已执行**的时长（引擎自报，claude `tool_progress.elapsed_time_seconds`
   *  的毫秒形态）。只在进行中有意义：终态不保留 —— 最后一帧的秒值可能早于真实结束，
   *  当作精确耗时会造假精度（终态耗时另有 `UnifiedMessage.durationMs`）。 */
  elapsedMs?: number;
  /** 子代理模型调用的重试微标（claude `tool_progress.subagent_retry`）：
   *  `attempt`/`maxRetries` 为引擎自报，`delayMs` 是本轮退避。中性色呈现 ——
   *  重试是瞬时状态，不是失败（不得借用错误色，契约 81）。 */
  retry?: { attempt: number; maxRetries: number; delayMs?: number };
  /** 引擎对**一批**工具调用生成的一行摘要（claude `tool_use_summary.summary`）：
   *  挂在 `preceding_tool_use_ids` 命中的**最后一条**工具消息上，供折叠工具组头展示。
   *  模型原文，不翻译、不覆盖 `text`（结果正文）。 */
  groupSummary?: string;
  /** 子代理（task）进度流：最新进度行 + 尾部输出 + 过程事件（卡内滚动/时间序）。 */
  progress?: {
    /** 最新进度行。**可选**：适配层允许只带过程流（`transcript`）而不带行 —— 空串会经
     *  渲染层 `{...prev.progress, ...next.progress}` 浅合并把上一帧已有的行冲空，故
     *  「本帧没有行」只能以**不建键**表达（消费端一律 `progress?.line` 可选链）。 */
    line?: string;
    tail?: string[];
    events?: SubagentProgressEvent[];
    /** 子代理自己的过程流（展开后按主对话同款渲染管线还原）。适配层只传**发生
     *  变化的条目**（其内容是这一刻的完整正文，非增量 delta），渲染层 foldMessage
     *  按 seq 定位并整体替换 —— 只发变化项 + 幂等替换，天然抗丢帧。 */
    transcript?: SubagentTranscriptEntry[];
    /** 子代理**存活信号**（omp：主进程采集器 tail 子代理转写文件的真实写入得出）。
     *  整对象随帧覆盖（每帧给最新快照）；判据与文案见 `@shared/subagentLiveness`。 */
    activity?: SubagentActivity;
  };
  /** 子代理实际模型与执行统计（claude Task/Agent、kimi KAP、codex）。 */
  subagent?: {
    model?: string;
    /** 模型来源：engine = 引擎自报（权威，claude 的 resolvedModel / codex spawn item 的 model）；
     *  inherited = 引擎未报，按引擎语义（子代理继承主模型）推断；
     *  configured = 引擎未报，但该子代理**绑定了角色**且本应用为该角色配过模型 → 按角色配置推断
     *  （codex 的 agents.<role> 角色模型；比「继承主模型」更准，但仍非实测）。
     *  三者都必须与权威值区分渲染，不得伪装成实测值。 */
    modelSource?: 'engine' | 'inherited' | 'configured';
    modelsUsed?: string[];
    /** 本应用为该角色配置的模型（仅在本应用确实钉过模型时带）：与 model 同屏即为
     *  「我配的 → 实际跑的」对账，配了却被改写时由 drift 标记。 */
    configured?: string;
    /** 配置值被引擎/网关改写（实际模型 ≠ 配置模型）：卡面以警示样式呈现并提示双方取值。 */
    drift?: boolean;
    agentType?: string;
    /** 引擎侧子代理 id（用于**单独取消**；不是展示字段，卡面严禁渲染）。
     *  一次派发可能包含多个子代理（批量 task），故为数组；只列**仍在运行**的。
     *  只有提供取消通道的适配器才写（omp 写 job/subagent id），其余引擎缺省
     *  → 大窗不显示停止按钮（能力由数据在场判定，不按引擎名硬编码）。 */
    ids?: string[];
    /** 该卡聚合的全部子代理引擎 id（含已终态成员；按成员创建顺序）。完整历史按
     *  `transcriptIds[0]` 寻址；与 `ids`（仅运行中、供取消）分离。 */
    transcriptIds?: string[];
    /** 主成员（`transcriptIds[0]`）的转写文件绝对路径。**内部字段**：只供主进程
     *  直接读文件兜底，投影层（`toRemoteMessageBody`）必须剥除，绝不进 RPC。 */
    sessionFile?: string;
    stats?: { totalTokens?: number; totalDurationMs?: number; totalToolUseCount?: number };
    /** 拆卡重试代次（仅「一次派发 N>1 个子代理 → 每成员一张卡」的拆卡路径写）。
     *  同一张成员卡被引擎内部重试/同名再派发复用时自增；`@shared/messageFold`
     *  据此重置上一轮 run 的 transcript / text / 进度与用量字段，避免新旧过程串台。
     *  普通路径（一张卡聚合多个成员）**不写**：同卡多成员共享 transcript，
     *  逐成员 epoch 会把兄弟成员的过程反复清空。 */
    runEpoch?: number;
    /** 结果正文来源：output = `<output>` 全文；preview = `<preview full-output>` 预览
     *  （全文在成员转录里）；merge = `<merge-summary>`；job = 作业快照 resultText。
     *  卡面对 preview 显示中性「预览」标注，避免把截断预览当全文。 */
    resultSource?: 'output' | 'preview' | 'merge';
  };
  /** 子代理免审批标记（仅 omp headless 子代理强制 yolo 时置位）——
   *  其他引擎的子代理走同一审批通道，不置此标，TaskCard 不显该标。 */
  autoApproved?: boolean;
  /** 后台子代理标记（跨引擎通用）：子代理跨回合在引擎侧后台运行，
   *  主回合 turn.ended 兜底不得提前收敛为完成 —— 真实终态由引擎后续事件
   *  驱动（omp 逐 agent 回执、claude task_notification、kimi KAP
   *  subagent.completed、codex 子线程 turn/completed）。 */
  background?: boolean;
  /** 跟踪能力（跨引擎通用）：本应用**会不会**收到该子代理的终态事件。
   *  缺省 = 'live'（凡打 background 的生产者都保证有后续终态事件，见上）；
   *  'detached' = 引擎协议面没有逐任务终态事件（如 antigravity headless 的
   *  invoke_subagent），本应用只能确认「已派发」—— 卡面据此渲染中性微标，
   *  绝不让它看起来「会等到结果」。与 receipt 正交：receipt 说这段文字是什么，
   *  本字段说这个任务能不能被跟踪。 */
  bgTracking?: 'live' | 'detached';
  /** 兜底收尾标记（跨引擎通用，**不是引擎事实**）：回合结束时本应用按「回合结束」把
   *  这张卡收敛成完成（引擎自始至终没给终态），卡面据此如实说明「可能仍在引擎侧继续」。
   *  仅由 @shared/messageFold 的 turn.ended 兜底支路写入；任何后续引擎帧到达即擦除。 */
  bgFallbackSettled?: boolean;
  /** 派发回执标记（跨引擎通用）：卡上 text 是后台派发的回执而非执行结果
   *  （后台 Agent/task 调用立即返回的 ack），UI 以「派发回执」标签正名。
   *  仅打此标不打 background 的情形 = 引擎无后续终态事件，「派发即完成」
   *  即该卡终态（opencode / omp 单发 task）。 */
  receipt?: boolean;
  /** 后台任务**等待卡**标记（当前 KAP）：该卡是引擎「等后台任务」工具调用
   *  （description 形如 `Waiting up to 300s for task <id>`），承载的是等待进度行，
   *  不是子代理执行 —— 它因带 progress 行而套用子代理 TaskCard 外观（两端
   *  isTaskTool 的 `|| progress` 支路），UI 据此把卡头图标从子代理星环换成沙漏，
   *  避免与真正的子代理卡混淆。等待的后台任务本身可能是 shell 命令也可能是
   *  子代理，此标只描述「这张卡在等」，不描述被等者是谁。 */
  bgWait?: boolean;
  /** 子代理**任务书**（引擎线网上的真实派发入参，非卡上回执/结果文案）：
   *  Claude Task/Agent 的 input.prompt、omp 单发 task 与 fanout 各槽位的 task、
   *  opencode / Kimi ACP 的 input.prompt、KAP 的 agent_call display.prompt。
   *  任务卡展开时「任务 / Task」标签下展示的就是这段派发任务书本身。
   *  经 `@shared/subagentTranscript` 的 `captureTaskPrompt` 统一捕获 ——
   *  非字面字符串（结构化对象）或空串一律不产出该字段。 */
  taskPrompt?: string;
  /** 引擎**未下发**任务书时的显式中性占位（只在收卡时仍为空才置位，与 taskPrompt 互斥）：
   *  卡面渲染「引擎未下发任务书」，避免空白被误读成界面丢了内容。 */
  taskPromptMissing?: boolean;
  /** 任务书**在来源处**就已被截断的如实标记（例如 codex 只下发 preview 的兜底路径）。
   *  **本产品的数据层不再截断**（`captureTaskPrompt` 恒全文 —— 2026-09-23 用户要求
   *  整体去截断），故该标记置位的唯一来源是「引擎给的本来就是残片」，不是我们切的。
   *  消费端据此提示「已截断」，绝不靠正文里的省略号反推。 */
  taskPromptTruncated?: boolean;
  /** 代码评审结论（claude `ReportFindings`）：结构化条目供专属评审卡渲染；
   *  引擎原文仍保留在 `text`（tool_result 全文）作为兜底。 */
  findings?: ReviewFindings;
  /** 技能提案（claude `ProposeSkills`）：结构化条目供专属审核卡渲染；
   *  `skillMd` 全文保留、**不截断**（契约 225），保存链路据此产出 canonical SKILL.md。
   *  引擎原文仍保留在 `text`（CLI 自产 tool_result 的固定文本）。 */
  skillProposals?: SkillProposalsView;
  /** Claude Code Workflow / 动态工作流聚合视图。 */
  workflow?: WorkflowRunView;
  /** Claude Code Monitor 工具的监控任务视图（命令/WS 长驻观察）。 */
  monitor?: MonitorTaskView;
  /** 工具输出图片（generate_image / inspect_image）：data URI 或文件路径。 */
  images?: string[];
}

/** Claude Code Workflow 的一个子代理成员状态。 */
export type WorkflowAgentState = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';

/** Claude Code Workflow 的一个子代理成员（来自 `workflow_agent` 快照）。 */
export interface WorkflowAgentView {
  id: string;
  label: string;
  phaseIndex?: number;
  phaseTitle?: string;
  state: WorkflowAgentState;
  model?: string;
  attempt?: number;
  lastToolName?: string;
  lastToolSummary?: string;
  promptPreview?: string;
  resultPreview?: string;
  tokens?: number;
  toolCalls?: number;
  durationMs?: number;
  /** 子代理类型（CLI `workflow_agent` 快照下发）。 */
  agentType?: string;
  /** 隔离方式：'worktree'（独立检出）/ 'remote'（远端）。其它值归一为 undefined。 */
  isolation?: 'worktree' | 'remote';
  /** 该成员启动时刻（epoch ms，CLI `workflow_agent` 快照下发）。 */
  startedAt?: number;
  /** 最近一次进度更新时刻（epoch ms，CLI `workflow_agent` 快照下发）。 */
  lastProgressAt?: number;
  /** 是否命中缓存（未真正执行，CLI `workflow_agent` 快照下发）。 */
  cached?: boolean;
  /** 失败原因（CLI `workflow_agent` 快照下发）。 */
  error?: string;
  /** 是否被阻塞等待（CLI `workflow_agent` 快照下发）。 */
  blocked?: boolean;
}

/** WorkflowCard 的一个阶段分组。 */
export interface WorkflowPhaseView {
  title: string;
  agents: WorkflowAgentView[];
}

/** Claude Code Workflow 的后台运行聚合视图（toolKind='workflow' 卡）。 */
export interface WorkflowRunView {
  /** 后台任务 id（task_started 后才有）。 */
  taskId?: string;
  name: string;
  description?: string;
  status: ToolCallStatus;
  phases: WorkflowPhaseView[];
  agentsTotal: number;
  agentsDone: number;
  usage?: {
    totalTokens: number;
    toolUses: number;
    durationMs: number;
  };
  summary?: string;
  error?: string;
  /** 子代理逐字转录目录（引擎在 Workflow 工具 `async_launched` 回执里下发，绝对路径）。
   *  **仅供主进程读取用**（`agent-<agentId>.jsonl` 寻址）；投影层（`toRemoteWorkflowView`）
   *  必须**剥除**该字段（同 `engineSessionId` / `contextSeed` 的「内部路径永不进 RPC」口径）。 */
  transcriptDir?: string;
}

/** 子代理转录读取结果（主进程 `workflowTranscript` 产出，经 IPC/RPC 下发）。
 *  数据层不截断（契约 225）；`entries` 已按尾部窗口收缩（显示层口径，非内容刀口）。
 *  task 卡复用同一形状：直接读文件为主、引擎 `get_subagent_messages` 为一次性兜底。 */
export interface WorkflowAgentTranscript {
  entries: SubagentTranscriptEntry[];
  /** 派发任务书原文（首条 user 文本）。 */
  taskPrompt?: string;
  /** 转录文件不存在（引擎已清理 / 老 run 无此目录）。 */
  missing?: boolean;
  /** 无可读转录目录（回执未带 transcriptDir / agentId 非法）。 */
  unavailable?: boolean;
  /** 超字节/条目上限，只回了尾部窗口。 */
  tooLarge?: boolean;
  /** 下一次增量读取的**绝对文件偏移**（直接读文件通道；缺省 = 不可增量/已到末尾）。 */
  nextByte?: number;
  /** 累计解析条目数（下一次增量读取的 seqBase；不是当前返回数组长度）。 */
  nextSeq?: number;
  /** 文件被重写（压缩等）导致 `fromByte > size`：调用方必须清空本地累计后重读。 */
  reset?: boolean;
  /** 本次结果的来源：file = 主进程直接读转写文件（可增量轮询）；
   *  rpc-fallback = 文件不可读时的一次性引擎兜底（不应被反复轮询）。 */
  source?: 'file' | 'rpc-fallback';
}

// ---------------------------------------------------------------- kimi 塔（Tower）

/**
 * 塔的快照层 —— 只读投影 `.tower/comms/state.json`（kimi 塔模式的磁盘协议）。
 *
 * **为什么存在**：塔的 mission / roster / 评审数据**不经 KAP 协议外发**（KAP 只有
 * `tower_mode` 一个布尔），要展示看板只能读盘。磁盘格式是引擎私有实现，故本投影
 * 只暴露**稳定契约字段**，并把「读不到 / 版本不符 / 归属他会话」如实表达为 status，
 * 绝不显示半张表、绝不猜。
 *
 * **红线**（源自主进程只读读取器的契约）：不含任何绝对路径；`worktree` 只给相对名；
 * 不解析 `MISSIONS.md` / `missions/*.md` / `activity.log`（非权威源且写入非原子）。
 */
export interface TowerSnapshot {
  /** 读取状态。ok = 有数据；其余为降级原因（UI 据此给不同文案）。 */
  status: 'ok' | 'not-initialized' | 'owned-by-other-session' | 'version-mismatch' | 'malformed' | 'unreadable';
  /** 基准分支（所有 mission 从这里 fork 并 merge 回去）。status !== 'ok' 时缺席。 */
  base?: string;
  /** `'branch'` | `'pr'` | 未知字符串 —— 按未知枚举处理（源码里 'pr' 无写入方）。 */
  mode?: string;
  /** 塔创建时刻（ISO 8601）。 */
  createdAt?: string;
  /** 任务清单（顺序即塔的规划顺序）。 */
  missions: TowerMissionView[];
  /** 成员名册（快照态；实时状态另经子代理事件补）。 */
  roster: TowerRosterView[];
  /** 未合并分支的评审闸门（每个 target 取轮次最新的一条）。 */
  reviewGate: TowerReviewGateView[];
  /** inbox 消息**总数** —— 不是「未读数」。塔自身的已读水位线在引擎侧不可得
   *  （caller 名 `tower` 不在 roster，markInboxRead 静默返回），故「未读」在语义上
   *  无法计算；文案必须写「N 条消息」，写「未读」即为造假。 */
  inboxCount: number;
  /** findings 文件数（findings 只写不读，引擎侧无消费路径）。 */
  findingsCount: number;
  /** 快照读取时刻（epoch ms）—— 供 UI 标注新鲜度（快照层只在塔动作时变化）。 */
  readAt: number;
}

/**
 * 塔基准分支的**候选集**（只读列举该工作目录所在仓库的本地分支）。
 *
 * **为什么存在**：开塔弹层原先要用户手打 base。base 是 git 引用，手打有两种坏结局
 * —— 拼错（引擎对不存在的 base 会 `git checkout -b` 切走用户主检出并提交其未提交
 * 改动）与串味（草稿经 IME 被带进那个自由文本框）。下拉把合法取值集合直接摆出来，
 * 从构造上消灭这两种输入。
 *
 * **红线**：
 *   · 只含**本地分支**（`refs/heads/`）—— 远程跟踪引用与标签不是合法 base，引擎
 *     `assertLocalBaseBranch` 明确拒收，摆出来只会让用户选中后被拒。
 *   · 分支名**原样透出**，不排序、不裁剪、不做大小写归一（重排会让「我明明建了
 *     这个分支」变成「列表里找不到」）。
 *   · 失败态**必须区分**（见 `reason`）：谎报空列表会让用户以为仓库干净而去别处找原因。
 */
export interface TowerBranchList {
  /** 列举是否成功。false 时 `branches` 恒空，UI 按 `reason` 给不同指引。 */
  ok: boolean;
  /** 失败原因（`ok: true` 时缺席）。
   *  · `not-a-repo`  —— 不是 git 工作树（塔需要 git；引擎会 git init + 全量提交，
   *    本程序拒绝触发，故开塔本就会失败，这里提前如实告知）。
   *  · `unavailable` —— git 本身跑不起来（未安装 / 超时）。**绝不与「没有分支」
   *    混为一谈**。
   *  · `error`       —— 查询本身失败（权限等），文案兜底用。 */
  reason?: 'not-a-repo' | 'unavailable' | 'error';
  /** 当前检出的分支；`null` = **游离 HEAD**（不在任何分支上）。
   *  游离 HEAD 时引擎无法自行推断 base（会抛「cannot determine the base branch
   *  from a detached HEAD」），故 UI 必须要求**显式选择**、不能留空默认。 */
  current: string | null;
  /** 本地分支名（原样，未排序）。 */
  branches: string[];
}

/**
 * 塔收件箱的一条消息（`.tower/comms/inbox/*.md` 的只读投影）。
 *
 * **它是什么**：塔的内部协议通信 —— `TowerSend` 投递给某个 roster 成员 / `tower`
 * （控制塔）/ `all`（广播），由 `TowerInbox` 读取。内容形如「scope 已批」「评审
 * clean，可合流」「调研小结」。引擎把 `.tower/comms/` 永久保留作 **audit trail**，
 * 本投影就是那条审计轨迹的读取面（在此之前 UI 只显示条数、没有任何读取入口）。
 *
 * **只读红线**：本投影只 `readFile`，**绝不写、绝不标记已读**。引擎的已读水位线
 * 只由 `TowerInbox` 工具推进；本程序代读若顺手标已读，会让 worker 的「未读未清
 * 不得 completed」闸门被绕过 —— 那是协议正确性问题，不是 UI 细节。
 */
export interface TowerInboxMessage {
  /** 文件名（不含目录）—— 排序与定位的稳定键。 */
  file: string;
  /** 发件人（roster 名 / `tower`）。frontmatter 缺失时给 `—`。 */
  from: string;
  /** 收件人（roster 名 / `tower` / `all`）。 */
  to: string;
  subject: string;
  /** 发送时刻 ISO 8601（frontmatter `sent_at`；缺失回落文件 mtime）。 */
  sentAt: string;
  /** 正文（frontmatter 之后的部分，原样）。 */
  body: string;
}

/** 塔收件箱视图。 */
export interface TowerInboxView {
  /** 读取是否成功。false 时 `messages` 恒空，按 `reason` 给文案。 */
  ok: boolean;
  /** 失败原因（`ok: true` 时缺席）。
   *  · `not-initialized` —— 该仓库还没开过塔（没有 inbox 目录）。
   *  · `unreadable`      —— 目录存在但读不动（权限/磁盘）。**绝不与「没有消息」
   *    混为一谈**：谎报空收件箱会让用户以为塔什么都没收到。 */
  reason?: 'not-initialized' | 'unreadable';
  /** 消息列表，**最新在前**。 */
  messages: TowerInboxMessage[];
  /** 因上限被省略的条数（0 = 全量展示）。**如实标注**，绝不静默截断。 */
  omitted: number;
}

/** 塔的一个 mission（`.tower/comms/state.json` 的 `missions[]` 投影）。 */
export interface TowerMissionView {
  id: string;
  title: string;
  /** `'build'` | `'survey'` | 未知。survey = 只读调研（零 diff 收尾、无需评审）。 */
  kind: string;
  /** 7 值枚举之一或未知：planned / active / completed / blocked / paused / merged / abandoned。
   *  **注意 completed 不是终态** —— 非 clean 的评审会把它翻回 active；只有 merged / abandoned 是终态。 */
  status: string;
  branch: string;
  /** worktree **相对名**（如 `wt-1`），不是路径。绝对路径 = repoRoot/.tower/worktrees/<此值>，
   *  但本程序**不解析、不 stat**（teardown 会删目录却不清字段，字段可能悬空）。 */
  worktree: string;
  /** 归属成员名（roster name）。 */
  owner?: string;
  deps: string[];
  /** 已完成任务数（只算 done）。 */
  tasksDone: number;
  tasksTotal: number;
  /** 被显式丢弃的任务数（dropped，需带 reason）。 */
  tasksDropped: number;
  /** 首个 blocker 原文（多条时 UI 显示 +N）。 */
  blocker?: string;
  blockerCount: number;
}

/** 塔名册条目（`roster.agents[]` 投影）。 */
export interface TowerRosterView {
  name: string;
  /** `'worker'` | `'reviewer'` | 未知。 */
  kind: string;
  missionId?: string;
  /** reviewer 的被审分支。 */
  reviewTarget?: string;
  /** 是否已记录死亡。 */
  died: boolean;
  /** 「被用户手动停止」—— **唯一判据**是 `deathReason === 'Aborted by the user'`，
   *  **不是** `deathStatus === 'killed'`（会话关闭同样是 killed，但 reason 不同）。
   *  该区别决定 UI 文案：用户停止 = 「死得其所，别复活」；意外死亡 = 「先诊断」。 */
  stoppedByUser: boolean;
  deathStatus?: string;
}

/** 评审闸门条目（reviews/ 目录按 target 聚合的最新一轮）。 */
export interface TowerReviewGateView {
  target: string;
  /** 轮次（同一 reviewer 对同一 target 的序号，引擎侧上限 5）。 */
  round: number;
  /** `'clean'` | `'p1-Nitems'` | `'p2-Nitems'` | 未知。 */
  status: string;
  /** `'merge'` | `'fix-then-merge'` | `'hold'` | 未知。 */
  merge: string;
}

/**
 * 文件选区引用 —— 「添加到对话」卡片背后真正的 payload。
 * 卡片上只显示 `{EXT} 文件名#L起-止`；发送时把快照文本+出处
 * 序列化成结构化块注入 prompt。
 */
export interface CodeSelection {
  id: string;
  /** 绝对路径 —— 模型可用工具继续读该文件拿上下文。 */
  path: string;
  fileName: string;
  /** 扩展名（小写无点）→ 卡片徽标 + 代码块语言标识。 */
  ext: string;
  /** 1-based，含首尾。 */
  startLine: number;
  endLine: number;
  /** 点击「添加到对话」那一刻的文本快照：AI/用户随后改动文件
   *  都不影响这条引用（否则卡片行号会与发送内容错位）。 */
  text: string;
}

/** 终端选区引用 —— 与 CodeSelection 同级的「添加到对话」载荷。
 *  终端内容没有文件/行号，只携带 tab 来源（cwd）与文本快照。 */
export interface TerminalSelection {
  id: string;
  /** 终端 tab id（追溯来源）。 */
  termId: string;
  /** 终端 cwd —— 卡片/提示里展示来源。 */
  cwd: string;
  /** 终端标签（cwd 基名），复用选区卡片的文件名位。 */
  fileName: string;
  /** 选中文本快照（终端输出）。 */
  text: string;
}

/** 内置浏览器批注引用：从批注卡「发送到对话」进入输入框，发送后渲染为魔法贴。 */
export interface AnnotationSelection {
  id: string;
  kind: 'annotation';
  instruction: string;
  selector?: string;
  componentPath?: string;
  componentSource?: string;
  url: string;
  box?: { x: number; y: number; width: number; height: number };
  /** 元素裁剪图附件路径（有截图时随消息附件发送）。 */
  attachmentPath?: string;
  /** 多图附件：操作录制交付的逐步裁图（首图与 attachmentPath 同源，随消息一起发送）。 */
  attachmentPaths?: string[];
  /**
   * 操作录制引用：携带步骤全量结构化载荷。
   *
   * **必须有**：录制消息体（`<browser-recording>` 块）只能由步骤序列重新生成——
   * 若只留 instruction/url（AnnotationSelection 的既有字段），发送时步骤全丢，
   * 录制的语义就没了（`serializeAnnotationSelection` 只够表达单条批注）。
   * 类型来自 webBrowser（该模块零依赖，不会形成循环）。
   */
  recording?: WebRecordingStep[];
}

/** 赛马环节产物引用：方案/反驳/审计/初审等快照进入输入框，发送后渲染为魔法贴。
 *  artifactKind 词汇表仅桌面本地使用；RPC 侧另有 RemoteRaceArtifactKind
 * （'preJudgeDetail' 对应此处 'preJudge'）—— 两侧独立演化，跨侧使用必须显式映射。 */
export interface RaceArtifactSelection {
  id: string;
  kind: 'race_artifact';
  raceId: string;
  artifactKind: 'finalPlan' | 'planA' | 'planB' | 'planC' | 'rebuttalA' | 'rebuttalB' | 'rebuttalC' | 'preJudge' | 'audit';
  title: string;
  roleLabel?: string;
  text: string;
}

/** 输入框/历史气泡里可挂载的选区引用：文件选区、终端选区、浏览器批注或赛马产物。 */
export type ChatSelection = CodeSelection | TerminalSelection | AnnotationSelection | RaceArtifactSelection;

/** 排队待发送的消息（渲染层 outbox）：回合结束后自动补发；
 *  经 userData/outbox.json 持久化，应用重启不丢失。 */
export interface QueuedMessage {
  id: string;
  text: string;
  attachments?: string[];
  /** 随消息排队的选区引用（发送时与正文一起序列化）。 */
  selections?: ChatSelection[];
  /** 已成功注入引擎、等待真正消费确认（codex steer.confirmed → user.echo）。
   *  期间不参与自动派发、按钮禁用，避免同一消息被二次发送。 */
  steering?: boolean;
  /** steer IPC 是否已被引擎受理（`sessionSteer` 回执成功）。
   *  `false` = 仍在途/尚未受理：此时引擎侧还没有可撤回的实体，UI 只显示
   *  spinner、不显示撤回入口；受理成功置 `true`。缺省（旧 outbox/旧事件）按
   *  「已受理」处理，与既有 `steering` 语义兼容。 */
  steerAcked?: boolean;
  /** 来源标记：'cron' = 定时任务在会话忙碌时插入（队列项显示 ⏰ 角标）；
   *  'auto' = 程序代发的自动续跑等被安全门转入排队；缺省 = 用户手打。 */
  source?: 'cron' | 'auto';
    /** 该队列项按 Goal 提交（而不是普通对话回合）。 */
    goal?: boolean;
  /** source='cron' 时的任务名（角标 chip / tooltip 展示）。 */
  cronTaskName?: string;
}

/** AI diff 行批注（变更面板 / DiffView 内添加，可一键发回 agent）。
 *  按 sessionId 分组存于渲染层 chatStore 并 localStorage 持久化。 */
export interface DiffComment {
  id: string;
  /** 所属变更文件的路径（与 SessionChangeEntry.path 同口径）。 */
  path: string;
  /** 批注锚定的新文件行号（1-based；0 = 文件级批注）。 */
  line: number;
  /** 批注正文。 */
  body: string;
  createdAt: number;
  /** 已作为 prompt 发给 agent 的时刻；缺省 = 未发送。 */
  sentAt?: number;
}

/** 内置浏览器调试数据外发在对话区的「魔法贴」元数据。
 *  完整 raw 报告仍在 msg.text（发给 agent 的上下文），UI 用本卡摘要展示，
 *  原文折叠在卡内；不影响引擎/持久化语义。 */
export interface WebDebugCard {
  kind: 'console' | 'network' | 'storage' | 'mixed';
  /** 用户附加提示词（为空 = 直接发调试报告）。 */
  prompt?: string;
  /** 来源页面 URL。 */
  url: string;
  /** 发送条数。 */
  n: number;
  /** 卡内摘要行（最多 3 条，由发送方生成）。 */
  summary?: string[];
}

/** One rendered item in the conversation stream. */
export type UnifiedMessage =
  | {
      kind: 'user';
      id: string;
      turnId: number;
      text: string;
      attachments?: string[];
      /** 随这条提问发送的选区引用（气泡里显示为卡片；
       *  发送时已序列化进 prompt，此处仅供 UI 回显）。 */
      selections?: ChatSelection[];
      createdAt: number;
      steer?: boolean;
      /** 该条提问是作为 Goal 发送的（气泡下方标注 Sent as goal）。 */
      sentAsGoal?: boolean;
      /** 内置浏览器调试数据魔法贴（raw 报告在 text；UI 摘要展示）。 */
      webDebugCard?: WebDebugCard;
      /** 赛马结果汇报：UI 渲染为可折叠卡片（最终方案 + 执行结果），
       *  text 字段含完整汇报文本（发给引擎作 AI 上下文，使后续提问能基于赛马结果回答）。 */
      raceResult?: {
        raceId: string;
        prompt: string;
        finalPlan: string;
        version: number;
        delivered: boolean;
        /** 审计未通过但用户人工放行交付（UI 显示「人工放行」而非普通已交付）。 */
        overridden?: boolean;
        auditPassed: boolean;
        repairRound: number;
      };
    }
  | {
      kind: 'text';
      id: string;
      turnId: number;
      text: string;
      streaming: boolean;
      createdAt: number;
      /** 引擎侧 assistant 消息 id（omp message_start/update 的帧顶层 id）。
       *  自动重试会换新 id：折叠层据此切段，避免失败尝试的半截正文与重试正文
       *  粘在同一段气泡里。缺省 = 引擎不提供（按同段续写处理）。 */
      messageId?: string;
      planDoc?: boolean;
      /** planDoc 卡的「按此计划实施」已点过 — 一次性按钮，点击后永久隐藏（随消息持久化）。 */
      planImplemented?: boolean;
      /** plan_exit question 的 requestId（opencode 实验计划模式）——「按此计划实施」
       *  按钮据此答 Yes 触发 opencode 原生 plan→build 切换。 */
      planExitRequestId?: string;
    }
  | {
      kind: 'thinking';
      id: string;
      turnId: number;
      text: string;
      streaming: boolean;
      createdAt: number;
      durationMs?: number;
      /** 同 text.messageId：引擎侧消息 id，变化即切段。 */
      messageId?: string;
    }
  | {
      kind: 'tool_call';
      id: string;
      turnId: number;
      toolCallId: string;
      title: string;
      toolKind: string; // read | edit | search | execute | fetch | think | skill_proposal | other (ACP tool kinds)
      /** 引擎原始工具名（read/grep/glob/bash…），用于 Explored 明细行动词。 */
      toolName?: string;
      status: ToolCallStatus;
      content?: ToolCallContent;
      locations?: string[];
      /** 工具执行耗时（首个 upsert → 终态 status；由渲染层定格）。
       *  并发工具按各卡分别计时，会话聚合相加（与 Claude Code 展示口径一致）。 */
      durationMs?: number;
      createdAt: number;
    }
  | {
      kind: 'plan';
      id: string;
      turnId: number;
      entries: PlanEntry[];
      createdAt: number;
      /** 会话级待办卡（sessionLevel plan.update 落地，turnId=0）：不属于任何
       *  对话回合，不进消息流渲染，只作输入框上方 PlanWidget 的数据源。 */
      sessionLevel?: boolean;
    }
  | {
      kind: 'permission';
      id: string;
      turnId: number;
      requestId: string;
      title: string;
      /** 富确认正文（plan_review 计划全文 / goal_start objective / 长命令），
       *  卡内滚动展示；缺省 = 纯标题卡。 */
      body?: string;
      toolCallId?: string;
      planReview?: boolean;
      options: PermissionOptionView[];
      /** 请求来源（'browser' = 工具服务层出口钩子审批，缺省 = 引擎原生）。 */
      origin?: 'engine' | 'browser' | 'computer';
      /** origin='browser' 时的动作回放/外发知悉信息。 */
      browserAction?: BrowserActionPreview;
      /** origin='computer' 时的动作回放/外发知悉信息。 */
      computerAction?: ComputerActionPreview;
      /** Filled once answered — UI locks the card. */
      answeredOptionId?: string;
      /** 用户在审批/提问卡输入框里的自定义回答/批注原文。 */
      answeredNote?: string;
      /** 审批作答时刻（会话用量里的独立审批等待计时用）。 */
      resolvedAt?: number;
      createdAt: number;
    }
  | {
      kind: 'ask_user';
      id: string;
      turnId: number;
      requestId: string;
      question: string;
      /** 问题补充正文（KAP question 的 header/body）。 */
      body?: string;
      /** 扩展 UI `input` 的占位提示（Pi）；缺省 = 客户端默认文案。 */
      placeholder?: string;
      /** 扩展 UI `editor` 的预填正文（Pi）；缺省 = 空。 */
      prefill?: string;
      options: PermissionOptionView[];
      answeredOptionId?: string;
      /** 多选题（模型经 multiSelect/multiple/multi_select 声明）：
       *  卡片出复选框，确认后按数组作答；answeredOptionIds 为选项 id 集，
       *  answeredOptionId 同时落首项（仅作未答哨兵）。 */
      multiSelect?: boolean;
      answeredOptionIds?: string[];
      /** 多问流程中可回上一题（卡片头部出「上一题」按钮，点击回 __back__）。 */
      canBack?: boolean;
      /** 引擎声明的计划评审意图（dsh `intent.kind === 'plan-review'`）——纯呈现位：
       *  两端据此挂批注 UI / 升格大抽屉；**不**参与 planDoc 正文卡合成（见 permission.request
       *  同名字段的说明）。旧消息缺省 = 非计划评审。 */
      planReviewIntent?: boolean;
      /** 用户在提问卡输入框里的自定义回答原文（Other: …），仅增不改。 */
      answeredNote?: string;
      /** 提问作答时刻（会话用量里的独立提问等待计时用）。 */
      resolvedAt?: number;
      createdAt: number;
    }
  | {
      kind: 'error';
      id: string;
      turnId: number;
      message: string;
      createdAt: number;
      /** 分层诊断信息（来源/错误码/HTTP 状态/脱敏原文摘录）。旧消息与无诊断信息的
       *  错误缺省 —— 卡面据此决定是否渲染徽标、meta 行与「查看原文」入口。
       *  形状单一真源在 `@shared/errorDetail`。 */
      detail?: ErrorDetail;
      /** 回合级自动重试状态（由 turn.retry.* 事件回填；旧消息缺省）。 */
      retry?: {
        attempt?: number;
        maxAttempts?: number;
        /** 下次尝试的墙钟时刻（waiting 阶段倒计时用）。 */
        nextAt?: number;
        exhausted?: boolean;
        recovered?: boolean;
        cancelled?: boolean;
      };
    }
  | {
      kind: 'system';
      id: string;
      turnId: number;
      text: string;
      createdAt: number;
      /** 结构化系统提示（可选）：`text` 是**合成时那一刻**的定型文案，用于旧端/旧
       *  记录的兼容回退；`notice` 承载机器可读的语义，让每个客户端按**自己的 locale**
       *  渲染同一件事（桌面/手机语言相互独立，落盘定型文案会让手机看到桌面语言）。
       *  渲染方：有 notice 用 notice，没有才用 text。当前唯一形态：
       *  bgDone = 后台任务完成公告（names 为引擎给的任务名，最多 3 个）。 */
      notice?: { type: 'bgDone'; names: string[]; count: number };
      /** 切换引擎等系统分割线的明细说明（点击或悬停 ⓘ 弹出查看）。 */
      detail?: string;
    }
  | {
      kind: 'turn_end';
      id: string;
      turnId: number;
      stopReason: string;
      /** 回合收尾时引擎侧是否仍有未完结的后台工作（后台任务存活/待接续）。
       *  与 `backgroundKind` 一起持久化，供双端折叠层精确识别「整条自动接续
       *  任务链是否真正完成」——缺省（旧消息）= 引擎未上报，按无挂起处理。 */
      backgroundPending?: boolean;
      /** background 回合细分：'task' / 'goal-idle' = 引擎不会再自起下一轮；
       *  'compact' = 压缩回合；缺省 = goal 活跃续跑。 */
      backgroundKind?: 'compact' | 'goal-idle' | 'task';
      /** 主进程权威用户停止盖章（与 EngineEvent.userStopped 同义）。stopReason
       *  在注入回合可能退化为 end_turn/background，折叠层必须认这个字段。 */
      userStopped?: boolean;
      usage?: UsageInfo;
      durationMs?: number;
      /** 纯 API/模型耗时（墙钟 − 工具执行 − 审批等待）；旧口径，保留给会话耗时类指标。 */
      apiDurationMs?: number;
      /** LLM 实际输出流的耗时（首 token → 末 token，多段求和；不含首 token
       *  等待 / 工具执行 / 审批等待）。t/s 优先用此值；0 = 本回合存在不可测
       *  输出区间，双端不得回退墙钟冒算；旧消息缺省才退回 apiDurationMs / durationMs。 */
      outputDurationMs?: number;
      /** 本回合**派生模型流**（异步子代理等）的实测生成/墙钟时长合计（ms；
       *  只服务 LLM 耗时展示，可能含 TTFT 与工具区间，严禁充当纯输出速率分母）。
       *  面板 LLM 行（genMs）= llmMs + 本字段；存在派生 token 但没有同集合的
       *  纯输出区间时 outputDurationMs=0，分子分母一起退出速率样本。
       *  缺省 = 本回合无派生流时长（无子代理 / 引擎无真值来源，只向少计容错）。 */
      subagentDurationMs?: number;
      /** 回合结束时刻的引擎/模型快照 —— 回答信息 tooltip 用；旧消息文件
       *  无此字段，UI 回退显示会话当前值。 */
      engine?: EngineId;
      modelId?: string;
      /** 引擎解析出的后端实际模型全名（claude 用 init.model：代理场景下是
       *  minimax/kimi 等上游名，官方则是具体型号）。聚合按模型名时优先用它
       *  —— 否则 claude 的 'sonnet' 别名会一直落成别名而非真实模型。 */
      resolvedModel?: string;
      /** 思考深度（回合发送时的生效档）快照 —— 回答信息 tooltip 用；旧消息
       *  无此字段，UI 回退重算会话当前生效档。 */
      effort?: string;
      /** 本行 `usage` 已被**累计口径修复**改写（见
       *  `main/engine/claude/cumulativeUsageRepair`）—— 只对「曾以进程累计快照
       *  落盘」的 claude 行打标。修复后行值是**逐回合增量**，与其它增量行无法
       *  从数值上区分，故必须显式标记：否则修复会被反复重放（把增量当累计再差
       *  一次），且加载期重跑无法自证幂等。 */
      usageRepaired?: true;
      /** 修复前的**原始累计快照**（仅 `usageRepaired` 行有）：台账行（检查点/回退）
       *  记的是同一条累计流的中途快照，差分基线要的就是这个值。见
       *  `claude/cumulativeUsageRepair` 的 `diffLedgerRows`。 */
      usageCumulative?: UsageInfo;
      /** 本行 `usage.inputTokens` 已被**上行口径归一修复**改写（见
       *  `main/engine/usageInputNormalization`）—— 只对「当年按引擎原始值透传
       *  （input 不含缓存）」的 omp 旧行、以及「读侧累计修复写出 total 陈旧」的
       *  claude 行打标。修复后行值与其它已归一的行无法从数值上区分，标记是幂等的
       *  唯一自证；与 `usageRepaired` 相互独立（改的是不同维度，可同行并存）。 */
      usageInputRepaired?: true;
      createdAt: number;
    };

export interface PlanEntry {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
  priority?: string;
}

export interface PermissionOptionView {
  optionId: string;
  name: string;
  kind: string; // allow_once | allow_always | reject_once | reject_always
}

/** 提问卡「回上一题」的保留 optionId（跨 IPC/适配器的魔数单点定义）：
 *  多问流程最终提交前可回切修改答案；适配器收到后重出前一题的卡。 */
export const ASK_BACK_OPTION_ID = '__back__';

// -------------------------------------------------- browser / computer use

/** 工具服务层动作分级（以服务层 schema 元数据声明，不做 toolName 字符串匹配）：
 *  read = 只读（screenshot / listTabs）——按当前 PermissionMode 放行；
 *  navigate = 导航单列（改变页面状态且有钓鱼风险）——域名白名单内按
 *  PermissionMode 放行，白名单外强制审批；
 *  write = 写动作（click / type / scroll / eval）——必须走审批。 */
export type BrowserToolTier = 'read' | 'navigate' | 'inspect' | 'write';

/** 数据采集工具读取策略（settings.browserUse.devToolsReadPolicy）：
 *  ask = inspect 档逐次审批（可经「本会话允许该域」手工记域）；
 *  session = 首次审批后同 host 本会话免批（localStorage values 除外）；
 *  off = inspect 档工具不进 MCP 清单，引擎不可见（最小暴露面）。 */
export type DevtoolsReadPolicy = 'ask' | 'session' | 'off';

/** browser use 设置组（settings.browserUse）。 */
export interface BrowserUseSettings {
  /** 全局开关（默认关）。 */
  enabled: boolean;
  /** 宿主模式。 */
  mode: BrowserUseMode;
  /** 会话创建时后台预热受管 Chrome。 */
  warmStart: boolean;
  /** navigate 域名白名单。 */
  navWhitelist: string[];
  /** 数据采集域名白名单：命中站点的 get_network / get_storage 免审批
   *  （含 includeBody / values 深读档，用户预授权）；get_console 不参与。 */
  devtoolsWhitelist: string[];
  /** builtin 多页签能力开关：关闭 = 恢复 new_page 拒绝分支。 */
  agentTabs: boolean;
  /** 数据采集工具读取策略。 */
  devtoolsReadPolicy: DevtoolsReadPolicy;
}

/** 浏览器工具审批卡片上的动作回放/知悉信息（origin='browser' 时随
 *  permission.request 下发）。 */
export interface BrowserActionPreview {
  tool: string;
  tier: BrowserToolTier;
  /** 人类可读动作摘要（选择器/坐标/目标 URL 等；输入文本只给长度，绝不带内容）。 */
  summary: string;
  selector?: string;
  x?: number;
  y?: number;
  /** type 目标为 password/支付类字段时置 true —— 审批卡片高亮警示。 */
  sensitive?: boolean;
  /** 审批时刻抓取的当前页截图（压缩 jpeg data URL）—— 卡片动作回放用。 */
  previewImage?: string;
  /** 截图/结果外发知悉：将捕获什么、发往哪个模型端点。 */
  outbound?: { captures: string; endpoint: string };
  /** inspect 档数据访问卡：目标 tab + 数据类别 + 预算/键名预览（只名不值）。 */
  dataAccess?: {
    category: 'console' | 'network' | 'localStorage';
    title: string;
    url: string;
    /** 预计读取条数（console/network 的 limit；localStorage 为键数）。 */
    count?: number;
    /** localStorage 键名 chips（只名不值）。 */
    keys?: string[];
    /** true = get_storage(values=true)，恒审批且不提供「本会话允许」。 */
    values?: boolean;
    /** true = get_network(includeBody=true)：恒审批不吃直通档，但提供
     *  「本会话允许所有 network」（session 记忆键 inspect:get_network_body:host）。 */
    includeBody?: boolean;
  };
}

/** 受管浏览器动作历史记录（摘要-only：动作类型、目标选择器/坐标、耗时、
 *  成功否；绝不携带输入文本/截图/DOM payload）。 */
export interface BrowserActionRecord {
  /** 触发动作的会话（全局单例服务跨会话共享，面板按此过滤）。 */
  sessionId?: string;
  id: string;
  tool: string;
  tier: BrowserToolTier;
  /** 人类可读动作摘要（输入文本只给长度，绝不带内容）。 */
  summary: string;
  at: number;
  durationMs?: number;
  ok: boolean;
  error?: string;
}

export type BrowserServiceStatus = 'off' | 'starting' | 'running' | 'error';

/** browser use 宿主模式：managed = 受管 Chrome（独立 profile，隔离）；
 *  everyday = 日常浏览器（附加正在运行的 Chrome/Edge，或以真实 profile 启动，
 *  共享登录态与已开标签页）；builtin = 内置浏览器（agent 操作调用方会话内置
 *  浏览器的活动标签页，CDP 桥平移，用户可实时观看）。 */
export type BrowserUseMode = 'managed' | 'everyday' | 'builtin';

/** Computer use 操作模式（settings.computerUseMode）：
 *  foreground = 激活目标窗口 + 真实键鼠注入（现状默认）；
 *  background = 不移动鼠标、不抢占焦点：UIA 模式级联 + PostMessage 窗口消息投递。 */
export type ComputerUseMode = 'foreground' | 'background';

/** 屏幕边缘发光指示范围（settings.controlGlow）：browser / computer use 工具执行
 *  期间程序窗口四周的品牌色脉冲光晕（渲染层 ControlGlow 覆盖层）。
 *  off = 完全关闭；browser = 仅浏览器控制时点亮；computer = 仅桌面控制时点亮（默认）；
 *  both = 两种控制源都点亮。 */
export type ControlGlowScope = 'off' | 'browser' | 'computer' | 'both';

/** 桌面萌宠显示模式（settings.pet）：
 *  overlay = 覆盖模式：置顶，可盖在其他程序之上（默认，保持现有行为）；
 *  desktop = 桌面模式：不置顶，只出现在桌面、被打开的程序自然遮挡；
 *  off = 关闭萌宠（不创建、不显示）。 */
export type PetMode = 'overlay' | 'desktop' | 'off';

/** 桌面萌宠运行状态心境。 */
export type PetMood =
  | 'idle'
  | 'running'
  | 'analyzing'
  | 'awaiting'
  | 'completed'
  | 'error'
  | 'dragging';

/** 桌面萌宠多任务并发项（供抽屉展开列表点选）。 */
export interface PetTaskItem {
  id: string; // sessionId
  title: string;
  kind: 'working' | 'awaiting' | 'error';
  body: string;
}

/** 桌面萌宠气泡提示载荷。 */
export interface PetBubblePayload {
  id: string;
  kind: 'info' | 'working' | 'analyzing' | 'awaiting' | 'completed' | 'error';
  title: string;
  body?: string;
  sessionId?: string;
  requestId?: string;
  duration?: number;
  /** 多任务并发时的完整活跃任务列表（供展开抽屉展示）。 */
  tasks?: PetTaskItem[];
}

/** 渲染层「浏览器」面板状态快照（browserGetState 返回 / browserEvent 全量推送）。 */
export interface BrowserPanelState {
  /** 当前宿主模式（面板据此提示「日常浏览器」语义）。 */
  mode?: BrowserUseMode;
  /** 最近活动的页面所属会话（pageTitle/pageUrl/screenshot 均来自该会话的标签页；
   *  面板 actions 按会话过滤，页面信息可能来自其他会话 —— 渲染层据此打标签）。 */
  focusSessionId?: string;
  status: BrowserServiceStatus;
  pageTitle?: string;
  pageUrl?: string;
  /** 最近一张截图（压缩 jpeg data URL）；无 = 尚未截图。 */
  screenshot?: string;
  actions: BrowserActionRecord[];
  /** 工具正在执行中（边缘发光提示用）：execute 进入 true、结束回 false。 */
  acting?: boolean;
  /** 正在观测该画面流的手机设备数（>0 时面板展示「手机观测中」知悉徽标）。 */
  remoteObservers?: number;
  error?: string;
}

// -------------------------------------------------- computer use

/** Computer use 工具分级：read = 截图/桌面控件树（只读，按 PermissionMode 放行）；
 *  write = 键鼠注入/启动应用/快捷键等改变系统状态的动作 —— 必须走审批；
 *  锁屏状态下 write 一律拒绝（SendInput 在 Winlogon 安全桌面下静默丢失）。 */
export type ComputerToolTier = 'read' | 'write';

/** Computer use 审批卡片动作回放/知悉信息（origin='computer' 时随
 *  permission.request 下发）。 */
export interface ComputerActionPreview {
  tool: string;
  tier: ComputerToolTier;
  /** 人类可读动作摘要（坐标/元素名/目标应用；输入文本只给长度，绝不带内容）。 */
  summary: string;
  x?: number;
  y?: number;
  /** 目标元素所在窗口/应用名（审批知悉用）。 */
  targetApp?: string;
  /** 审批时刻抓取的屏幕截图（压缩 jpeg data URL）—— 卡片动作回放用。 */
  previewImage?: string;
  /** 截图外发知悉：将捕获什么、发往哪个模型端点。 */
  outbound?: { captures: string; endpoint: string };
}

/** 受管桌面动作历史记录（摘要-only，同 browser 侧规范）。 */
export interface ComputerActionRecord {
  /** 触发动作的会话（全局单例服务跨会话共享，面板按此过滤）。 */
  sessionId?: string;
  id: string;
  tool: string;
  tier: ComputerToolTier;
  summary: string;
  at: number;
  durationMs?: number;
  ok: boolean;
  error?: string;
}

export type ComputerServiceStatus = 'off' | 'starting' | 'running' | 'error';

/** 远程用户触控注入动作（browser/computer 共用；坐标已换算为目标空间：
 *  browser = CSS 视口像素，computer = 桌面物理像素）。用户亲自操作通道：
 *  不产生审批，审计只记摘要（文本只记长度）。 */
export type RemoteInputAction =
  | { kind: 'click' | 'rightClick'; x: number; y: number }
  | { kind: 'wheel'; x: number; y: number; deltaY: number }
  | { kind: 'key'; key: string }
  | { kind: 'text'; text: string };

/** 渲染层「电脑」面板状态快照（computerGetState 返回 / computerEvent 全量推送）。 */
export interface ComputerPanelState {
  /** 当前占用电脑控制的会话（write 独占：首个写动作获取，空闲超时/会话关闭释放）；无 = 空闲。 */
  ownerSessionId?: string;
  /** 占用空闲释放时间戳（ms）；无 = 不过期。 */
  ownerExpiresAt?: number;
  status: ComputerServiceStatus;
  /** 当前 Windows 会话是否锁屏（锁屏下 write 工具直接拒绝）。 */
  locked: boolean;
  /** 最近一张屏幕截图（压缩 jpeg data URL）；无 = 尚未截图。 */
  screenshot?: string;
  actions: ComputerActionRecord[];
  /** 工具正在执行中（边缘发光提示用）：execute 进入 true、结束回 false。 */
  acting?: boolean;
  /** 正在观测该画面流的手机设备数（>0 时面板展示「手机观测中」知悉徽标）。 */
  remoteObservers?: number;
  error?: string;
}
/** 审批弹窗危险脚本/命令的 AI 意图与风险解读结果。 */
export interface ScriptExplanation {
  /** 脚本意图的精炼通俗总结（1-2 句话）。 */
  summary: string;
  /** 风险评级：low = 只读/查询/常规构建，medium = 常规文件写入/普通配置变更，high = 递归删除/终止进程/外联下载执行/修改系统关键配置。 */
  riskLevel: 'low' | 'medium' | 'high';
  /** 关键操作特征或潜在风险要点（如：“递归删除目标目录”、“终止指定 PID 进程”）。 */
  risks?: string[];
}


/** 敏感目录权限控制表规则。pattern 支持绝对路径前缀与 `*`/`**` glob
 *  （正斜杠、Windows 盘符大小写不敏感）；匹配语义见 shared/fsGuard.ts。 */
export interface FsGuardRule {
  id: string;
  pattern: string;
  /** 管控动作：edit = 编辑/覆写；delete = 删除。 */
  ops: Array<'edit' | 'delete'>;
  /** deny = 直接拒绝；approve = 强制人工审批（无视自动审批模式）。 */
  effect: 'deny' | 'approve';
}

/**
 * 影子 git 拒用原因：drive-root = cwd 是盘根；too-large = 工作树超阈值；
 * repo-too-large = 影子仓库自身超上限；scan-timeout = 规模扫描**未在时限内走完**
 * （瞬时，见 ShadowGit.assessRoot —— 与 too-large 的后果完全不同：不销毁仓库、
 * 不停用回退能力，冷却后自动重扫）。
 *
 * 放 `@shared` 是因为它同时是**展示面**的输入（双端行条文案由
 * `@shared/shadowGitNotice` 从它派生），而不仅是主进程内部结构。
 */
export interface ShadowRefusal {
  /** `scan-timeout` = 规模扫描未在时限内走完（**不是**真超限，见 ShadowGit.assessRoot）：
   *  它与 too-large 的后果完全不同 —— 不得销毁仓库、不得停用回退能力。 */
  reason: 'drive-root' | 'too-large' | 'repo-too-large' | 'scan-timeout';
  /** 判拒时观测到的规模（drive-root 无）。 */
  files?: number;
  bytes?: number;
}

/**
 * 硬件高负载提醒阈值（settings.deviceMonitor，设置页「通用」）。
 * 判定真源在 `@shared/deviceMetrics`（`deviceMonitorConfigFromUser` 派生回差带）。
 */
export interface DeviceMonitorSettings {
  /** CPU / 内存触发提醒的占用百分比（默认 90）。 */
  thresholdPercent: number;
  /** 任一项持续超阈值多久才提醒（秒，默认 15）。 */
  minDurationSec: number;
}

/** 影子 git 容量闸门（防整盘/超大 cwd 把 userData 所在盘塞满）。 */
export interface ShadowGitSettings {
  /** 单 root 工作树文件数上限，超出拒用影子 git（默认 200_000）。 */
  maxFiles: number;
  /** 单 root 工作树字节上限，超出拒用影子 git（默认 4GB）。 */
  maxBytes: number;
  /** userData 所在盘最小空闲字节，低于则跳过快照（默认 1.5GB）。 */
  minFreeBytes: number;
  /** 单影子仓库体积上限，超出转拒绝态（默认 2GB）。 */
  maxRepoBytes: number;
  /** 允许盘根 cwd（E:\ 等）启用影子 git（默认 false = 盘根直接拒用）。 */
  allowDriveRoot: boolean;
}

/**
 * 单回合用量的**按模型分账**段（一个模型一段）。
 *
 * 存在理由（2026-09-20 真机实测坐实）：一个回合可能对**多个模型**发生 API 调用 ——
 * 子代理（Task/Agent）默认跑子代理模型、引擎内部还有次级模型调用。而回合统计行
 * 只有**一个** `model` 字段（turn_end 快照的会话模型），于是「谁烧的 token」
 * 在统计里必定被记到主模型名下（claude：`result.usage` 只含主线程调用，
 * 子代理用量在 `result.modelUsage` 的**另一模型条目**里 —— 实测 2 次主调用
 * 39321 tokens 与 3 次子代理调用 38646 tokens 分列两条，`result.usage` 恒等于
 * 前者）。段就是把这笔账带上模型名，让统计侧按真模型归集与计费。
 *
 * 契约：
 *   · **各段之和 ≡ 所属回合的总量**（不含段的行 = 老数据，按整行归主模型）；
 *   · `model` 是**引擎自报**的原始模型名（可能带 provider 前缀/变体后缀/大小写
 *     差异），统计侧读时归一合桶 —— 与 `UsageRow.model` 同一口径，不许在此归一；
 *   · `calls` 缺省 = 引擎未给逐模型调用信号（不臆造，统计侧该段请求数按缺省处理）。
 */
export interface UsageModelSegment {
  model: string;
  inputTokens: number;
  outputTokens: number;
  /** 命中 provider 缓存的上行子集（`inputTokens` 的子集）。 */
  cachedInputTokens?: number;
  /** 该模型在本回合内的 API 调用次数（引擎逐调用信号；缺省 = 未上报）。 */
  calls?: number;
}

export interface UsageInfo {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  /** Tokens served from provider prompt cache (subset of inputTokens). */
  cachedInputTokens?: number;
  /** 本回合内实际发生的 API 调用次数（工具循环逐次计数）。缺省 = 引擎
   *  无逐调用信号（omp / 老数据），统计侧按 1 回合兜底。 */
  apiCalls?: number;
  /** true = apiCalls 是工具循环估算值（omp ACP 无逐 API 调用信号，按
   *  1 + 回合内去重工具调用数估算），统计侧照常计入但标 estimatedCalls。 */
  apiCallsEstimated?: boolean;
  contextUsed?: number;
  contextMax?: number;
  /** 按模型分账（多模型回合才有；各段之和 ≡ 本回合总量）。缺省 = 该回合只对
   *  一个模型发生调用，整行即该模型（老数据同款）。 */
  byModel?: UsageModelSegment[];
  /** 字符数估算值（kimi ACP 不推 usage 时的兜底），UI 带 ~ 标注。 */
  approx?: boolean;
  /** 本批次用量对应的**派生流生成时长**（ms；omp 异步子代理转写时间戳实测 /
   *  workflow 成员步长 / dsh run 墙钟）。仅用于 lossy/后台批次随台账行落账
   * （→ `UsageRow.genMs`），正常回合的派生流时长走 `turn_end.subagentDurationMs`
   *  消息字段 —— 双通道按收尾形态互斥，不双计（契约 412）。缺省 = 无真值。 */
  durationMs?: number;
  /** 本回合/本批次内**子会话**发生的工具调用次数（dsh 子代理/workflow 成员补读：
   *  父侧无对应帧，只能从子会话 `sessionStats.toolCalls` 取）。只作统计列，
   *  不参与 token 与费用算术；缺省 = 引擎未提供（不填 0 冒充「测到了」）。 */
  toolCalls?: number;
}

// ---------------------------------------------------------- usage stats

/** 用量统计查询（渲染层 → 主进程；时间为毫秒时间戳）。 */
export interface UsageStatsQuery {
  startTs: number;
  endTs: number;
  /** 省略 = 全部引擎。 */
  engine?: EngineId;
}

/** 单个时间桶的用量聚合（跨度 ≤24h 按小时桶，否则按本地日历天）。 */
export interface UsageBucket {
  /** 桶起始时刻（ms）。 */
  ts: number;
  /** 该桶内发起的提问次数（按提问消息 createdAt 聚合；旧台账无提问时刻时
   *  按 turn_end 时刻兜底）。 */
  questions: number;
  requests: number;
  /** 上行 token 总量（含缓存命中部分，语义同 UsageInfo.inputTokens）。 */
  inputTokens: number;
  outputTokens: number;
  /** 命中 provider 缓存的上行子集。 */
  cachedTokens: number;
  /** 估算费用（USD，官方 pay-as-you-go 名义价；未匹配费率的模型不计）。 */
  costUsd: number;
}

/** 单个模型名的聚合用量（跨引擎合并：不同引擎同名模型归到同一行）。 */
export interface ModelUsageRow {
  /** 模型名（turn_end 快照 modelId；空串 = 引擎默认模型）。 */
  model: string;
  requests: number;
  /** 上行 token 总量（含缓存命中子集，语义同 UsageInfo.inputTokens）。 */
  inputTokens: number;
  outputTokens: number;
  /** 命中 provider 缓存的上行子集。 */
  cachedTokens: number;
  /** 估算费用（USD，官方 pay-as-you-go 名义价）。 */
  costUsd: number;
  /** 费用计算实际命中的费率条目（按模型聚合行；用于悬浮展示费率详情。
   *  未匹配费率 = undefined，此时该行费用未计入。 */
  pricing?: PricingEntry;
  /** 「自动合并」开启时才写：整组没有任何命中费率的段 → 金额显示「—」
   *  （不是 ¥0，后者读成免费）。关闭时该字段缺省，渲染层回退 `!pricing` 判据。 */
  unpriced?: boolean;
  /** 「自动合并」开启时才写：组内「有价 + 有 token 的无价」混存 → 金额为下限，
   *  渲染层加 `≥` 前缀。零 token 段不参与（与 usageStats 既有守卫同口径）。 */
  costPartial?: boolean;
}

/** 单个引擎的聚合用量（用量统计按引擎分类消耗）。 */
export interface EngineUsageRow {
  engine: EngineId;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  /** 估算费用（USD）。 */
  costUsd: number;
}

export interface UsageStatsResult {
  bucketMs: number;
  buckets: UsageBucket[];
  totals: {
    /** 选中时间段内发起的提问次数（按提问消息 createdAt 聚合）。 */
    questions: number;
    requests: number;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    totalTokens: number;
    /** 估算费用合计（USD，官方 pay-as-you-go 名义价折算，含高峰/错峰分段）。 */
    costUsd: number;
    /** true = 范围内有实际 token 用量但未匹配到费率的模型（费用为下限）。 */
    costPartial: boolean;
  };
  /** 按模型名聚合（跨引擎同名合并，按总 token 降序）。 */
  byModel: ModelUsageRow[];
  /** 按引擎聚合（按总 token 降序；engine 筛选时只含该引擎）。 */
  byEngine: EngineUsageRow[];
}

/** 单个会话的累计估算费用（会话顶栏「本对话累计用量」用）。
 *  主进程按该会话消息文件里的全部 turn_end 行计算 —— fork / 切引擎会把
 *  完整历史复制进新会话消息文件，因此历史费用随消息历史自然保留。
 *  台账兜底回合（中断/在途检查点、已回退回合）无 turn_end 行，消息文件
 *  口径看不到，但费用已并入 costUsd —— 它们同样是本对话内真实发生的消耗。
 *  赛马角色会话的消耗按宿主对话展示层归并（race 字段），全局统计不受影响。 */
export interface SessionUsageCost {
  /** 累计估算费用（USD；CNY 原价条目已按 settings.cnyRate 折算）。 */
  costUsd: number;
  /** true = 历史里有实际 token 用量但未匹配到费率的模型（费用为下限）。 */
  costPartial: boolean;
  /** 按模型聚合的费用明细（costUsd > 0 的模型）。 */
  byModel: SessionModelCost[];
  /** 台账兜底回合的用量合计（费用已含在 costUsd / byModel 内，勿重复计价）。
   *  渲染层把它并进请求次数 / token 合计，面板口径即与全局统计对齐。
   *  `genMs` = 台账行携带的派生流生成时长合计；`rateMs` / `rateOutput` 是
   *  有可信输出时长的速率样本（旧快照缺省，消费端按 genMs 兼容回退）。 */
  ledger: { calls: number; input: number; output: number; cached: number; genMs: number; toolCalls: number; rateMs?: number; rateOutput?: number };
  /** 赛马归并：本对话作为宿主发起的全部赛马的角色会话消耗合计（展示层归并，
   *  全局用量统计按会话各自聚合、不受影响）。其 costUsd 已并入上方总额与
   *  byModel；渲染层把 calls/token 并进面板合计，并把 costUsd 拆行展示。
   *  `genMs` = 角色会话 LLM 耗时；`rateMs` / `rateOutput` 是纯输出速率样本。 */
  race: { sessions: number; calls: number; input: number; output: number; cached: number; costUsd: number; costPartial: boolean; genMs: number; rateMs?: number; rateOutput?: number };
  /** **legacy-only**（ACP 时代 omp 会话的存量回算）：当前主进程不再产出
   *  （omp ACP 已移除，omp 走实时采集），仅旧快照可能携带该字段。
   *  语义保留仅为旧数据可读：只进速率分母、不进分子；新快照恒 undefined。 */
  backfillGenMs?: number;
}

/** 单个模型在该会话中的累计费用。 */
export interface SessionModelCost {
  model: string;
  costUsd: number;
  input: number;
  output: number;
  cached: number;
  /** true = 该模型未匹配到费率（有实际用量但算不出价）。渲染层据此显示
   *  「—」而不是 `¥0` —— 后者会被读成「这个模型免费」，而事实是价目未知。
   *  面板整体的 `costPartial` 是这些行的汇总提示。 */
  unpriced?: boolean;
  /** true = 该行「有价 + 无价」混存（自动合并把多个来源并进一行时才可能）：
   *  金额是下限，渲染层加 `≥` 前缀。关闭自动合并时缺省。 */
  costPartial?: boolean;
}

/** 用量统计「按渠道自动合并模型」（设置 → 费率）。
 *
 *  v1 只落总开关：渠道/家族规则是 `main/usage/usageGrouping` 的内置常量。
 *  自定义规则与编辑器在后续批次落（届时需要 sanitize + 正则预算）。
 *  默认关 —— 关闭时 `usageStats` / `sessionUsageCost` 的输出与历史逐字段一致。 */
export interface UsageGroupingSettings {
  enabled: boolean;
}

/** 单条回答（turn_end 统计行）的费用计算请求。渲染层把当前消息里的
 *  回合快照交给主进程，按当前生效费率表计算，避免依赖消息文件落盘时序。 */
export interface TurnUsageCostRequest {
  /** turn_end 消息 id（结果按它回填）。 */
  messageId: string;
  /** 回合结束时刻（错峰计费按该时刻判断窗口）。 */
  createdAt: number;
  usage?: UsageInfo;
  /** turn_end 上的引擎/模型快照；缺省由主进程用会话当前模型兜底。 */
  modelId?: string;
  resolvedModel?: string;
}

/** 单条回答的估算费用（按命中费率条目的原币返回：¥ = CNY，$ = USD）。 */
export interface TurnUsageCost {
  messageId: string;
  /** 原币金额（单位与 currency 一致）。 */
  cost: number;
  /** 费率条目原币。 */
  currency: PricingCurrency;
}

// -------------------------------------------------------- model pricing

/** 费率币种：国际模型官网标价 USD；国内模型官网标价 CNY（人民币）。 */
export type PricingCurrency = 'usd' | 'cny';

/** 单档费率（数值单位由所在 PricingEntry.currency 决定；1M tokens）。 */
export interface PricingTier {
  input: number;
  output: number;
  /** 缓存命中价；未知 = 0（该部分不计费，估算略偏低）。 */
  cacheRead: number;
}

/** 按上下文长度分档的费率（如 MiniMax-M3 ≤512K / 512K~1M 不同价）。
 *  max = 上下文上限（tokens，含）；缺省 = 无上限。
 *  多档按 max 升序排列，上一档 max 自动成为下一档下限。 */
export interface PricingContextTier extends PricingTier {
  max?: number;
}

/** 错峰时段窗口：UTC 小时 [start, end)；start > end = 跨午夜环绕（如 22→6）。 */
export interface OffpeakWindow {
  start: number;
  end: number;
}

/** 错峰窗口的编辑/展示时区。数值存储恒为 UTC；timezone 决定设置页
 *  编辑框与悬浮提示按哪个时区显示（beijing = 北京时间 UTC+8）。
 *  **同时决定「哪一天」的判定口径** —— 非工作日日历按该时区的本地日切分
 *  （见 @shared/offpeakWindow 的 isNonWorkday）：窗口小时恒为 UTC 绝对时刻，
 *  但「今天是周几 / 是不是节假日」必须按用户所在时区算。
 *
 *  **因此 timezone 是计费语义输入而非纯展示项**，必须参与费率指纹
 *  （见 pricingFingerprint），否则「仅时区不同」的两条费率会被判成同一费率、
 *  「官方值 vs 用户值」冲突提示随之失明。 */
export type OffpeakTimezone = 'utc' | 'beijing';

/** 法定节假日日历：DeepSeek 等「非工作日全天谷价」费率的判定依据。
 *
 *  `days` 只收录**与周末规则不同**的例外日（'YYYY-MM-DD' → 是否休息）：
 *   - `true`  = 法定放假日（落在周一~周五的那些，如国庆 10-01~10-07 里的工作日）；
 *   - `false` = 调休补班日（落在周六/周日的那些，如 2026-10-10 周六上班）；
 *  未收录的日期按周末规则判（周六/周日休，其余上班）。
 *  数据来自国务院办公厅年度通知的开放镜像，**缺失年份按「只认周末」降级**。 */
export interface HolidayCalendar {
  days: Record<string, boolean>;
}

/** 非工作日日历的获取状态（设置页费率面板展示 + 降级提示）。
 *  数据源为第三方开放镜像而非官方 API，故「拿不到」是常态分支，
 *  必须显式告知用户当前判定依据，不得静默按高峰计费。 */
export interface HolidayCalendarStatus {
  /** 已收录的年份 → 该年例外日计数（offDays = 法定放假、workDays = 调休补班）。
   *  只列**确实有例外日数据**的年份（空年份不入册，防「years 在册但 days 为空」
   *  的谎报 —— 那会让 UI 显示「已收录」而实际已降级）。 */
  years: Array<{ year: number; offDays: number; workDays: number }>;
  /** 最近一次成功落盘时刻（ms）；0 = 从未成功（全程降级为周末规则）。 */
  updatedAt: number;
  /** 数据来源：holiday-cn 主源 / timor 备用源 / cache 仅缓存 / mixed 混源 / none 无数据。 */
  source: 'holiday-cn' | 'timor' | 'cache' | 'mixed' | 'none';
  /** 当前年份是否已有数据（false = 降级为只认周末，UI 必须出提示）。
   *  **判定 = 该年确有 ≥1 条例外日**，不是「years 里有这个年份」。 */
  currentYearReady: boolean;
  /** 计费实际会用到的历史年份是否齐全（缺口年份数组，升序）。
   *  非空 = 这些年的法定节假日会被按高峰计价（历史回合重算会偏高），
   *  UI 应提示并可一键补齐。 */
  missingYears: number[];
  /** 最近一次失败摘要（已脱敏，仅状态码/错误类型）。 */
  lastError?: string;
  /** 是否正在刷新。 */
  refreshing: boolean;
}

/** 单个模型的费率条目。数值按官方计价币种存储：国际模型 USD，
 *  国内官网人民币模型 CNY（设置页原币展示/编辑，估算时统一折算 USD）。 */
export interface PricingEntry extends PricingTier {
  /** 匹配键：归一后模型名（小写、无 provider 前缀、无方括号后缀）。 */
  model: string;
  /** 本条目数值币种；缺省/undefined = usd（兼容旧 settings 与 models.dev 缓存）。 */
  currency?: PricingCurrency;
  /** 按上下文长度分档：请求 contextUsed 已知且命中某档时优先于本层基准价；
   *  未知/未命中时回退本层基准三值。与基准同币种。 */
  contextTiers?: PricingContextTier[];
  /** 错峰档（多窗口单档）：当前 UTC 时刻命中任一窗口时用此价，
   *  其余时间用本层基准价（本层三值 = 高峰价）。与基准同币种。
   *  windows 数值恒为 UTC；timezone 仅影响编辑/展示时区。
   *  模型同时有 contextTiers 与 offpeak 时，contextTiers 优先。
   *
   *  workdaysOnly = 「非工作日全天谷价」（DeepSeek 官方口径：北京时间周一至周五
   *  09:00–12:00、14:00–18:00 为高峰，其余时段含周末与法定节假日全天为谷价）。
   *  开启后 windows 语义收窄为「工作日内的谷价时段」，非工作日不受窗口约束；
   *  关闭时 windows 覆盖一周七天（旧行为，存量条目不带该字段即走此分支）。
   *  非工作日 = 法定节假日或周末，**按法定工作日口径**（调休补班的周六/周日
   *  算工作日，故高峰照常生效），日期按 timezone 的本地日切分。 */
  offpeak?: PricingTier & { windows: OffpeakWindow[]; timezone?: OffpeakTimezone; workdaysOnly?: boolean };
  /** 用户「忽略同步」指纹：与官方当前值指纹一致时不提示更新
   *  （官方值再变 → 指纹不同 → 重新提示）。 */
  ignoredSyncFp?: string;
}

/** 官方最新值（内置 ← 在线合成）：供设置页冲突提示 / 一键同步。
 *  数值币种以 currency 为准（原币）。 */
export interface PricingOfficial {
  input: number;
  output: number;
  cacheRead: number;
  contextTiers?: PricingContextTier[];
  offpeak?: PricingTier & { windows: OffpeakWindow[]; timezone?: OffpeakTimezone; workdaysOnly?: boolean };
  /** 官方原币。 */
  currency: PricingCurrency;
  /** 该官方值的来源。 */
  origin: 'builtin' | 'online';
  /** 官方值指纹（与用户值/忽略指纹比对）。 */
  fp: string;
}

/** 设置页费率表行：生效条目 + 来源标记（user > online > builtin）。
 *  source=user 时附带官方最新值与用户值指纹，冲突时渲染层出黄标提示。 */
export type PricingSourceEntry = PricingEntry & {
  source: 'builtin' | 'online' | 'user';
  official?: PricingOfficial;
  /** 用户当前值指纹（仅 source=user；与 official.fp 不等 = 有差异）。 */
  userFp?: string;
};

// -------------------------------------------------------- provider quota

export type QuotaProviderId = 'kimi' | 'minimax' | 'deepseek';

/** Token Plan 单个时间窗（kimi / minimax coding plan）。 */
export interface QuotaTierInfo {
  name: 'five_hour' | 'weekly';
  /** 已用百分比 0–100。 */
  utilization: number;
  /** 窗口重置时刻（ms）；缺省 = 接口未给。 */
  resetsAt?: number;
}

/** 单个供应商的余量/余额查询结果。只返回本地引擎配置里探测到
 *  apiKey 的供应商；key 本身只在主进程使用，从不跨进 renderer。 */
export interface ProviderQuotaInfo {
  provider: QuotaProviderId;
  ok: boolean;
  error?: string;
  /** kimi/minimax token plan 时间窗。 */
  tiers?: QuotaTierInfo[];
  /** deepseek 账户余额（按币种）。 */
  balances?: Array<{ currency: string; amount: number }>;
  queriedAt: number;
}

/** Engine-native goal snapshot (codex thread/goal; kimi ACP has no goal surface). */
export interface GoalInfo {
  objective: string;
  status: 'active' | 'paused' | 'blocked' | 'usageLimited' | 'budgetLimited' | 'complete';
  tokensUsed: number;
  timeUsedSeconds: number;
  tokenBudget?: number;
  /** 已消耗的续跑轮次 / 轮次上限。**dsh 与 claude 提供**（dsh 的 goal 是引擎侧
   *  自动续跑，轮次即「自起了几轮」；claude 来自 2.1.296 `active_goal.iterations`）。
   *  codex/kimi/agy 无此概念 → 缺省。
   *  与 tokensUsed 的取舍：dsh 不给 token 计量却给轮次，故 dsh 的进度条语义
   *  走轮次而非 token（见 GoalBar 的计数 tip）。 */
  roundsStarted?: number;
  maxGoalRounds?: number;
  /** 最近一次 goal 评估**未通过**的原因（引擎原文）。**仅 claude 提供**
   *  （2.1.296 `active_goal.last_reason`：Stop hook 每次评估后推送，未达成时带原因）。
   *  只在 status='active' 时有意义；达成/清除后缺省。UI 按需揭示（GoalBar/Pill
   *  的第二行），不得据此推断 blocked —— 它表达「还在推进，上次没过」，不是终态。 */
  lastReason?: string;
  /** goal 的**绝对创建时刻**（ms epoch）。**仅 dsh 提供**。
   *  用途：dsh 不给 `timeUsedSeconds`（恒 0），渲染层只能自走表；而走表基线放在
   *  组件内会在重挂载（手机重进会话 / 桌面切回 / 重载）时归零 → 耗时"重新从 0 计"。
   *  有绝对锚点即可算 `now - createdAtMs`，跨重载稳定。 */
  createdAtMs?: number;
  /** 最近一次 goal **mutation** 时刻（ms epoch：create/edit/pause/resume/complete/block）。
   *  **仅 dsh 提供**。与 createdAtMs 配合做**暂停感知**计时：暂停期不产生 mutation，
   *  故 `updatedAtMs − createdAtMs` 天然排除暂停时长（活跃时再加 `now − updatedAtMs`）。
   *  只用 createdAt 会把暂停期间也算进去（暂停 1 小时 → 计时虚增 1 小时）。
   *  口径与算法见 `@shared/goalDuration`。 */
  updatedAtMs?: number;
}

export type GoalControlAction = 'pause' | 'resume' | 'clear';

// ------------------------------------------------------------ 切引擎上下文交接

/** 切引擎的上下文交接模式（**统一策略：能无损则无损，装不下则 keep-prose**）。
 *  - full：全量重放（缺省，信息无损 —— IR 全量文本化后注入目标引擎）；
 *  - keep-prose：**唯一的有损档**（装不下时用）。正文与每条工具调用的标题行全留、
 *    子代理/任务卡结论**豁免切点永远保留**，只把**工具输出正文**按目标可用窗口从新往旧
 *    回填（切点由 serializeHistoryFitted 自动算出；丢的是早期「那一步的原文」，命令行、
 *    改了哪些文件、±行数都还在）。
 *
 *  2026-09-27 用户口径：各位置（切引擎 / 自动任务 / fork）策略一律如此；原先的
 *  `{ mode:'recent'; turns }`（只带最近 N 轮）**已删除** —— 它会整轮丢弃正文，与本口径冲突。 */
export type EngineSwitchHandover = { mode: 'full' } | { mode: 'keep-prose' };

/** 交接口径的**值域**（单一真源）：`EngineSwitchHandover`、会话切换回执
 *  （`EngineHandoverReceipt`）、cron 运行台账（`CronRunItem.handover`）与手机端协议
 *  镜像四处共用。分开各写一份的后果是加档只加一半 —— 台账收到 'keep-prose' 却按
 *  'full' 展示、手机端旧枚举把真档位当脏值丢掉，这类分叉在产物里只表现为「数字对不上」。
 *  **历史值 `'recent'`**：旧持久化台账里可能仍有（`cron-runs.json`），展示侧须有「旧档」
 *  兜底文案，不得让它落进 else 被报成 keep-prose。 */
export type EngineSwitchHandoverMode = 'full' | 'keep-prose';

/** 「正文全留、工具输出按预算回填」档的预检测算（EngineSwitchPlan.keepProseFit）。
 *  **与实际生成的种子同源**：预检与 fork 都调 serializeHistoryFitted、同一个预算
 *  （handoverSeedBudget(目标窗口)），所以框里显示的数字就是切完真正带过去的量 ——
 *  两处各算一次正是「预检说装得下、实际发不出去」的成因。 */
export interface EngineSwitchFit {
  /** 该档种子字符数（≈ 上行 token 上界，同 1 token/字符口径）。 */
  seedChars: number;
  /** 该档实际使用的字符预算（= 目标窗口可用部分；窗口未知时为 40k 声明地板）。
   *  UI 必须在窗口未知时披露「这是保守声明值，不是目标窗口容量」。 */
  budgetChars: number;
  /** 保留完整输出 / 只剩标题行（+ 改动标记）的工具调用条数。只数实际渲染的轮次。 */
  keptToolOutputs: number;
  droppedToolOutputs: number;
  /** 连正文都被整轮省略的轮数（这一档的定义是正文全留，故正常为 0；
   *  仅在正文本身超预算时才 > 0）。 */
  droppedTurns: number;
  /** 其中**子代理/任务卡**的输出（豁免切点、永远保留）张数 —— keptToolOutputs 的子集。
   *  单列是因为它是本档「信息密度最高的那部分一定在场」的凭据：用户据此判断这次
   *  交接有没有把「另一条会话的结论」带过去。 */
  keptSubagentOutputs: number;
  /** 本会话历史含图片且会走视觉桥转写 —— 此时上面这组数字是**上界**，不是恒等值。
   *
   *  为什么会有差：预检**刻意不跑转写**（纯测量：零网络、零副作用、可在用户确认前
   *  随意调用），而 fork 会把转写描述真写进种子，两者共用同一个预算 —— 多出来的
   *  描述文本会把切点往前推，**实际保留的工具输出只会 ≤ keptToolOutputs**（回执、
   *  分割线、公告报的是切完的真值，所以会出现「框里说 5 条、分割线说 3 条」）。
   *  不含图片转写的会话（本字段 false）两条路径逐字符相同，数字恒等。
   *  true 时**双端文案必须披露这一层**，否则框里那个数会被当成承诺。 */
  historyImagesBridged: boolean;
  /** 轮内尾部硬截断（正文自身超窗的极端情形）。 */
  truncated: boolean;
}

/** 切引擎调用选项（桌面 IPC 与 cron 共用）。handover 缺省 = full。 */
export interface EngineSwitchOptions {
  modelId?: string;
  effort?: string;
  /** 目标为 dsh 时的 agent preset（如 'standard'/'minimal'）。缺省 → 目标引擎
   *  配置默认（跨引擎）或源会话值（同引擎续聊）→ 再由 dsh 侧默认兜底。 */
  agentPreset?: string;
  handover?: EngineSwitchHandover;
}

/** 切引擎预检结果：纯测量，无任何副作用（不建会话、不建 worktree、不写盘）。
 *  双端据此决定「直接切 / 切后提示 / 先让用户决策」—— 测量与决策分离，
 *  保证「不替用户做有损选择」且拒绝永远发生在产生副作用之前。 */
export interface EngineSwitchPlan {
  /** 测量值：ok=装得下或可走原生交接；tight=文本种子装得下但占比偏高；
   *  over=装不下**可用窗口**（窗口扣除引擎开销预留，见 SEED_RESERVE_RATIO）；
   *  unknown=窗口未知且无原生交接。over 是否拦交互见
   *  `@shared/engineSwitch.fullHandoverBlocked`（原生 > 模型窗口时放行，行条兜底，
   *  契约 272），cron 仍按 over 降级/失败。 */
  tier: 'ok' | 'tight' | 'over' | 'unknown';
  /** 全量种子的字符数（未截断、未注入目标引擎）。 */
  seedChars: number;
  /** 上行估算：文本档=字符上界（1:1 保守）；原生 over=native 转录 token 估算。
   *  只用于闸门，不低估。 */
  estTokens: number;
  /** 目标模型上下文窗口（token）；解析不到时缺省（契约：不猜值）。 */
  window?: number;
  /** 本次要交接的历史轮数（全量口径）。 */
  turns: number;
  /** 目标引擎在该会话将采用的模型 id（按引擎默认链解析后；用于文案与换模型建议）。 */
  targetModelId: string;
  /** estTokens / window（window 已知时）；供双端文案直接使用。 */
  ratio?: number;
  /** 目标引擎是否有可用的**原生交接** codec。true 时全量档不经过文本种子，
   *  `SEED_ABSOLUTE_MAX_CHARS` 的文本上限不适用；交互是否拦截见
   *  `fullHandoverBlocked`（仅原生估算 > 模型窗口时放行），cron 仍按 over 降级/失败。 */
  nativeCapable?: boolean;
  /** 目标模型解析问题（只报**已确认**的成因，不猜值）：
   *  · not-in-catalog：目录已就绪且明确没有该模型 → 目标模型不可用，阻断切换；
   *  · window-not-declared：目录认得模型但没有声明窗口（可走 keep-prose 保守预算）；
   *  · catalog-unavailable：目录拉取失败/未就绪，无法确认（维持既有 unknown 语义）。 */
  targetModelIssue?: 'not-in-catalog' | 'window-not-declared' | 'catalog-unavailable';
  /** over 档的出路测算（keep-prose 档的真实取舍）。窗口已知时按可用窗口预算；
   *  窗口未知时按 `handoverSeedBudget(undefined)` 的 40k 声明地板预算，并由
   *  `budgetChars` + `window` 缺失双端如实披露「这不是目标窗口容量」。 */
  keepProseFit?: EngineSwitchFit;
}


// ------------------------------------------------------------ event model
// Adapters emit these; the renderer store folds them into UnifiedMessages.

export type EngineEvent =
  | { type: 'session.status'; status: SessionStatus; detail?: string }
  /** **瞬态**降级旗标（不进 SessionMeta 持久化、不落 sessions.json）：adapter 在
   *  resume 目标缺失时换新会话 id，主进程据此知道「引擎侧上下文丢了、本地有历史就要
   *  补种」（见 SessionManager 摘出该字段后调 seedHistoryFor）。刻意不复用
   *  `engineSessionId` 变更来推断：fork 回填、opencode 重建 id 等也会改该字段，那些
   *  情形**不该**补种（分支已带种子），混用会双份灌历史。 */
  | { type: 'session.meta'; patch: Partial<SessionMeta> & { resumeDowngraded?: boolean } }
  | { type: 'turn.started'; turnId: number }
  /** Echo of a user prompt injected outside the renderer (remote direct send /
   *  cron runs / steer). messageId 与主进程 changeTracker 的 undo 快照共用
   *  （steer / 远程直发才有）。 */
  | { type: 'user.echo'; turnId: number; text: string; attachments?: string[]; messageId?: string; sentAsGoal?: boolean }
  /** 引擎确认已真正消费一次 steer 注入（codex：pending input 被 drain 并产出
   *  匹配 client_user_message_id 的 userMessage item）。此前 steer 只是被 RPC
   *  接受、尚未发给 LLM —— 消费方（SessionManager）应借此延迟 user.echo，
   *  与官方客户端「先 pending、等 LLM 空闲点再发出」的观感对齐。 */
  | { type: 'steer.confirmed'; turnId: number; messageId: string }
  /** 一条已被引擎受理、尚未被消费的 steer 被撤销（用户撤回成功 / 引擎自行丢弃）。
   *  消费方把队列项的 `steering` 标记清掉并**保留该项在原位置**（之后按普通排队项
   *  在当前回合结束后派发）；不弹输入框、不删除队列项。reason='user' = 用户撤回
   *  成功（SessionManager.cancelSteer），'engine' = 引擎自行撤销（如 claude 的
   *  command_lifecycle cancelled/discarded/refused、opencode 的 session.inbox.cancelled）。 */
  | { type: 'steer.cancelled'; messageId: string; reason: 'user' | 'engine' }
  /** 主进程发起的会话内系统公告（无引擎事件源，如 MCP 注入面降级提示）——
   *  渲染层折叠为 kind:'system' 消息（turnId -1 无回合哨兵），与 announceSystem 同形。 */
  | { type: 'system.notice'; turnId: number; text: string }
  /** 主进程直写磁盘的会话公告同步（合流提交/合流回源/迁移隔离区的落账 note）——
   *  磁盘已含此消息，渲染层只同步内存展示（按 id 去重）且不再落盘；
   *  与 markPlanImplemented 的 sessionPlanImplemented 同模式：主进程直写磁盘必须
   *  同步渲染层内存，否则打开中的会话看不到，且下次防抖落盘会用旧内存把它盖掉。 */
  | { type: 'session.noteAppended'; message: UnifiedMessage }
  /** 投递期中止（用户点停止 / 会话关闭 / 回退重置引擎）：该 prompt 尚未交到
   *  adapter（`markDispatched()` 未执行），引擎**必然没收到**这条消息。
   *
   *  为什么必须有这条事件（2026-10-01 幽灵提问事故）：主进程落库点在
   *  `await runtime`（引擎冷启，实测可达 8s+）**之后**，投递期被中止时
   *  `appendUser()` 从未执行，而 `prompt()` 的取消分支又静默 resolve ——
   *  渲染层无从得知「这条没发出去」，乐观气泡永驻成幽灵，用户点它的回退入口
   *  即报「未找到该提问」（库里根本没有该 id）。
   *
   *  `persisted` 区分两种子形态（两者此前在日志里完全同形）：
   *   - `false`：消息从未落库（中止发生在 `await runtime`/路由解析期）→
   *     主进程已确认库中无此条，渲染层须撤下气泡并把内容回填输入框；
   *   - `true`：消息已落库但未送达引擎（中止发生在落库之后、`markDispatched()`
   *     之前的 marking/视觉转写/历史补注期）→ 主进程已回滚该条（与 setGoal
   *     失败回滚同语义），渲染层同样撤气泡并回填。 */
  | {
      type: 'session.dispatchAborted';
      messageId?: string;
      origin: PromptOrigin;
      /** 该条用户消息是否曾在权威消息库中落库（回滚前的状态）。 */
      persisted: boolean;
      /** 中止发生的阶段（判别用；'appended' = 已落库）。 */
      phase: 'runtime' | 'marking' | 'vision' | 'history' | 'appended';
    }
  /** 视觉转写进度（瞬态状态提示，不进消息流、不落盘）——active=true 期间渲染层
   *  在流末尾显示「正在转写图片 done/total」；active=false 清除。done/total 为
   *  当条消息图片与历史补注图片两批的合计；转写开始（done=0）即推首帧。
   *  currentDone/currentTotal、historyDone/historyTotal 为两批各自进度：
   *  渲染层据此区分「正在转写本次图片」与
   *  「本次已完成，正在转写历史图片」，并在历史批进行时提供跳过按钮。
   *  text/imageIndex：流式转写时视觉模型输出的实时快照（第 imageIndex 张图
   *  已累计的完整文本，0 基），渲染层滚动预览（用户知情）；节流推送。 */
  | {
      type: 'vision.progress';
      active: boolean;
      done: number;
      total: number;
      currentDone?: number;
      currentTotal?: number;
      historyDone?: number;
      historyTotal?: number;
      imageIndex?: number;
      text?: string;
    }
  /** 主进程侧 prompt 投递在途（cron/赛马/回退重放等非渲染层来源）——收到消息到
   *  真正下发引擎之间可能隔着引擎启动与视觉转写（数十秒），期间渲染层据此把
   *  会话显示为「执行中」（与发送在途 sending 同语义但来源在主进程；两个来源
   *  独立置位/清除，互不干扰）。 */
  | { type: 'session.dispatching'; active: boolean }
  /** 影子 git 容量闸门判拒（工作区级能力状态：该 root 的改动回退底座失效）。
   *  **不是对话事件** —— 渲染层折成输入框上方行条（与「N 个文件变更」同区），
   *  绝不写进消息流；null 语义不在此表达（判拒只在探测命中时下发一次，
   *  进程重启后由首次快照探测重新学习）。 */
  /** `null` = **已恢复**（仅瞬时判据 scan-timeout 会在冷却重扫成功后发）：
   *  渲染层据此撤下陈旧的行条/pill —— 少了这一路，提示会永久停在
   *  「稍后自动恢复」这句不再为真的话上（2026-09-29 审核 A1/B3）。 */
  | { type: 'session.shadowRefusal'; refusal: ShadowRefusal | null }
  /** 塔（Tower）只读快照（kimi 塔模式的 `.tower/comms/state.json` 投影）。
   *  **会话级状态类推送**：只在快照实质变化时下发（readAt 不参与比较），
   *  渲染层行条/看板据此渲染；切会话/冷启动/重连走 `tower:snapshot` 补拉
   *  （与 session.shadowRefusal 同教训：缺补拉通道即丢行条）。 */
  | { type: 'tower.snapshot'; snapshot: TowerSnapshot }
  /** 定时任务在绑定会话忙碌时插入排队队列（主进程 → 渲染层指令）——
   *  渲染层折进 outbox（source:'cron' 角标），与用户手打排队同一 FIFO，
   *  当前回合结束后自动出队作为新一轮发送；队列经 outbox.json 落盘不丢。 */
  | { type: 'cron.enqueue'; text: string; attachments?: string[]; taskName?: string }
  | { type: 'remote.enqueue'; text: string; attachments?: string[]; clientId?: string; goal?: boolean; opId?: string }
  /** 手机端引导已委托桌面的排队消息（session.steerQueued RPC 转发，主进程 →
   *  渲染层指令）——渲染层按 id 命中队列项后走 steerQueued 全语义（steering
   *  标记 / user.echo 确认移除 / 不可注入降级队首）。手机入队时已把镜像 id 经
   *  clientId 传给桌面（两端同 id）；text 仅为兼容旧镜像的回退匹配键。
   *  opId：远程 ack 回环关联 id（渲染层应用后经 remote:queue-op-ack 回执）。 */
  | { type: 'remote.steer'; id: string; text: string; opId?: string }
  /** 手机端删除排队项（session.removeQueued RPC 转发）——按 id 出队桌面队列；
   *  未命中（本机项桌面本无对应）静默忽略（幂等：不存在即视为已删）。 */
  | { type: 'remote.remove'; id: string; opId?: string }
  /** 手机端拖拽排序（session.moveQueued RPC 转发）——按 id 移到同序位。 */
  | { type: 'remote.move'; id: string; to: number; opId?: string }
  | { type: 'text.delta'; turnId: number; text: string; messageId?: string }
  | { type: 'thinking.delta'; turnId: number; text: string; durationMs?: number; messageId?: string }
  /** 把已落地的思考段改判为**正文**（omp `ThinkingContent.narration`：模型在工具调用
   *  之间写给用户的答复，上游以 signed thinking 块返回，语义是「当正文显示」）。
   *
   *  为什么必须单开一条事件：流式期宿主拿不到该标志（RPC delta 过滤剥掉
   *  `assistantMessageEvent.partial`），只有 `message_end` 的完整 message 带；而此时
   *  正文早已按 `thinking.delta` 落进消息列表。`text` = 该块全文，折叠层按「思考段
   *  文本的**后缀**」命中并切分；命中不了就原样返回 —— 宁可不动，绝不把推理内容
   *  错当正文塞给用户。 */
  | { type: 'thinking.promote'; turnId: number; text: string; messageId?: string }
  | {
      type: 'tool.upsert';
      turnId: number;
      toolCallId: string;
      title?: string;
      toolKind?: string;
      toolName?: string;
      status?: ToolCallStatus;
      content?: ToolCallContent;
      locations?: string[];
    }
  /** sessionLevel：会话级待办回填（引擎持久待办的启动同步，如 opencode resume
   *  GET /session/:id/todo）——不属于任何对话回合，渲染层不落内联卡片。 */
  | { type: 'plan.update'; turnId: number; entries: PlanEntry[]; sessionLevel?: boolean }
  /** 原生计划通道投递的计划文档 —— 渲染层据此落 PlanDoc 正文卡。
   *  opencode（plan_exit 拦截）：questionRequestId 携带挂起的 plan_exit 提问，
   *  「按此计划实施」按钮据此答 Yes（opencode 内部切 build agent + 注入实施 prompt）。
   *  codex（collaborationMode plan 原生 Plan item）：无 plan_exit 提问，
   *  questionRequestId 缺省 —— 按钮走「退 plan + 发实施指令」通用路径。
   *  claude（ExitPlanMode 的 input.plan）：同样无挂起提问、缺省 questionRequestId
   *  （交互会话另有 permission.request.planReview.body 落同文卡，按文本去重）。 */
  | { type: 'plan.document'; turnId: number; text: string; questionRequestId?: string }
  | {
      type: 'permission.request';
      turnId: number;
      requestId: string;
      isQuestion: boolean;
      /** 多选提问（模型经引擎协议声明）— 提问卡出复选框，应答回 optionId 数组。 */
      multiSelect?: boolean;
      /** 多问流程中可回上一题（卡片出回切按钮，应答为保留选项 __back__）。 */
      canBack?: boolean;
      title: string;
      /** 富确认正文（计划全文/objective/长命令），可选。 */
      body?: string;
      /** 引擎扩展 UI `input` 的输入占位提示（Pi `extension_ui_request.placeholder`）。
       *  仅 `askUserFreeText` 原生引擎会带；缺省 = 客户端默认文案。 */
      placeholder?: string;
      /** 引擎扩展 UI `editor` 的预填正文（Pi `extension_ui_request.prefill`）——
       *  提问卡自定义回答行的初始值；缺省 = 空。 */
      prefill?: string;
      /** plan_review（退出计划模式评审）标记 — 渲染层据此把 body 落成
       *  planDoc 正文卡（审批卡作答后会被过滤，计划需另有留痕）。 */
      planReview?: boolean;
      /** 引擎声明的「计划评审意图」（dsh 的 `intent.kind === 'plan-review'`）。
       *
       *  **与 planReview 的区别（勿合并）**：planReview 会让 messageFold 额外合成一条
       *  planDoc 正文卡（配合右侧预览面板的实施按钮）；dsh 没有 planExitRequestId 通道，
       *  合成正文卡会造出「按下去不生效」的假实施按钮，故 dsh **刻意不置 planReview**。
       *  但 dsh 的计划评审提问卡需要被两端识别为「计划评审面」（挂批注 UI / 升格大抽屉），
       *  于是单列本信号 —— 纯呈现位，不参与任何正文卡合成。 */
      planReviewIntent?: boolean;
      toolCallId?: string;
      options: PermissionOptionView[];
      /** 请求来源：缺省 = 引擎原生审批；'browser' = 工具服务层（browser use）
       *  出口钩子发起的审批 —— 应答由主进程按 requestId 前缀路由，不进引擎。 */
      origin?: 'engine' | 'browser' | 'computer';
      /** origin='browser' 时的动作回放/外发知悉信息（审批卡片增强展示）。 */
      browserAction?: BrowserActionPreview;
      /** origin='computer' 时的动作回放/外发知悉信息。 */
      computerAction?: ComputerActionPreview;
    }
  | { type: 'permission.resolved'; requestId: string; optionId?: string | string[]; note?: string }
  | { type: 'commands.update'; commands: SlashCommandInfo[] }
  | {
      type: 'models.update';
      current: string;
      available: string[];
      /** kimi KAP 目录的权威元数据（`GET /models` 的 display_name / 思考档位 /
       *  窗口 / 退役迁移）。**加法字段**：旧 CLI 不发、消费端缺省即回落既有
       *  来源（config.toml 别名表），故可用性以「条目是否存在」为准，不设版本闸。 */
      catalog?: KimiCatalogModel[];
    }
  /** 子代理模型配置下发状态：key 为当前 defs 指纹；degraded = 旧 CLI 拒绝 initialize。 */
  | { type: 'subagents.update'; applied: boolean; key?: string; degraded?: boolean }
  /** 检测到全局 env 覆盖逐角色配置（如 CLAUDE_CODE_SUBAGENT_MODEL）；仅 CLI <2.1.251 旧语义下可能 active（2.1.251 起该变量仅作子代理默认模型，角色 model: 优先，不再构成覆盖冲突 —— 适配层按版本门控不再上报）。 */
  | { type: 'subagents.conflict'; env?: string; active: boolean }

  | { type: 'modes.update'; current: PermissionMode; available: PermissionMode[]; planMode: boolean }
  /** omp ACP 推送的 thinking 配置选项值域（精细档动态扩展）。model = 该值域
   *  所属模型 —— omp 的 thinking[] 随模型变化，且切模型后引擎不保证回推
   *  config_option_update：消费方按 model 比对丢弃旧模型的陈旧值域，避免
   *  界面档位与下发值停留在上一个模型。 */
  | { type: 'thinking.update'; current: string; available: string[]; model?: string }
  /** origin 语义：'model-switch' = 切模型后的窗口桥接帧；'resume-seed' = 恢复会话
   *  时从本地消息库推导的种子帧（最后一条 turn_end 的 contextUsed）。两者都是
   *  非实时读数，只用于刷新占比，不代表引擎在本回合的真实上报。 */
  | { type: 'usage.update'; used: number; size: number; costUsd?: number; origin?: 'model-switch' | 'resume-seed' }
  /** Opencode v2 subagent output duration for fairer t/s denominator (2026-10-15).
   *  Emitted at each step boundary to track cumulative subagent generation time. */
  | { type: 'usage.subagent-duration'; turnId?: number; durationMs: number }
  /** 引擎原生 swarm 模式状态（kimi KAP；开关回声与引擎自发退出同源）。 */
  | { type: 'swarm.update'; active: boolean }
  /** 引擎原生塔模式状态（kimi KAP；开关回声与引擎自发退出同源）。
   *  塔是**工作区级单例**（一个 repo 一个塔，归属记在 .tower/comms/state.json 的
   *  sessionId），故「另一会话已持有」是高频失败态 —— 见 setTower 的错误分流。 */
  | { type: 'tower.update'; active: boolean }
  /** 塔的实时成员台账（kimi 适配器按 `subagent.spawned/…` 生命周期维护）。
   *  **这是「N 在跑」的唯一真源** —— 不用卡标题字面量判（标题经主进程 `L()`
   *  本地化，渲染层按中文/英文字面量匹配会在另一种语言下恒为 0，等于撒谎）。
   *  语言无关、且比消息流更准（不受回合折叠影响）。 */
  | { type: 'tower.members'; running: number; total: number }
  /** Engine-side goal state changed (null = cleared/none). */
  | { type: 'goal.update'; goal: GoalInfo | null }
  /** 引擎后台任务计数快照（kimi KAP 精确事件 / kimi ACP 嗅探降级）：计数每次
   *  变化时推送，渲染层据此显示「后台运行中」派生态、主进程据此实现被延迟的
   *  完成语义。change = 本次变化来源（started/terminated=任务生命周期，
   *  timeout=待接续超时兜底清零，reset=引擎启动归零自愈）；alive = 存活后台
   *  任务数，pending = 已完成但结果接续回合尚未开始的任务数。 */
  | { type: 'background.status'; change: 'started' | 'terminated' | 'timeout' | 'reset'; alive: number; pending: number; title?: string }
  /** 跨引擎后台任务台账（主进程 `BackgroundTaskRegistry` 的增量帧 / 快照）。
   *  `background.task.*` 是**单任务**增量：upsert 合并、settled 结算、lost 为
   *  引擎连接丢失时全量标失联、reset 为会话重置清空；`background.tasks` 是
   *  权威全量快照（切会话/重连补拉同形）。消费端以 `revision` 单调递增与
   *  `structuralRevision`（仅在任务集合/状态变化时递增）区分「进度刷新」与
   *  「结构变化」，后者才允许触发整树重建。 */
  | { type: 'background.task.upsert'; task: BackgroundTaskView }
  | {
      type: 'background.task.settled';
      taskId: string;
      status: BackgroundTaskStatus;
      exitCode?: number;
      error?: string;
      timedOut?: boolean;
      endedAt?: number;
    }
  | { type: 'background.task.lost'; reason?: string }
  | { type: 'background.task.reset' }
  | { type: 'background.tasks'; snapshot: BackgroundTaskSnapshot }
  | {
      type: 'turn.ended';
      turnId: number;
      stopReason: string;
      usage?: UsageInfo;
      durationMs?: number;
      apiDurationMs?: number;
      outputDurationMs?: number;
      /** 本回合派生模型流（异步子代理等）的实测生成时长合计（ms）——由主进程
       *  outputDuration tracker 在收尾时从 `usage.subagent-duration` 累计额透出；
       *  lossy 回合（无 turn_end 行）该字段随事件落地即弃，时长由台账行
       *  `genMs` 承载（契约 412）。 */
      subagentDurationMs?: number;
      /** 引擎解析出的后端实际模型全名（claude 用 init.model）；用于 turn_end
       *  快照，让按模型聚合落到真实模型名而非 'sonnet' 别名。 */
      resolvedModel?: string;
      /** 引擎自发回合（stopReason='background'）中、仍属用户可见回答的那些
       *  （如 goal 续跑）标为 true：渲染层依旧不派发队列/不触压缩（保护不变），
       *  但依然生成 turn_end 统计行（复制回答 + token）。compaction 等不置。 */
      showStats?: boolean;
      /** background 回合细分。渲染层据此在回合结束时补发排队消息：
       *  'compact' = 压缩回合；'goal-idle' = goal 已不活跃（完成/清除/暂停）
       *  的续跑回合 —— 这两种引擎都不会再自起下一轮，不补发队列会滞留；
       *  'task' = 引擎一次性自发工作（异步任务结果注入），同样没有下一轮；
       *  未置 = 引擎会自起下一轮（goal 活跃续跑），保持不派发。 */
      backgroundKind?: 'compact' | 'goal-idle' | 'task';
      /** 回合收尾时引擎侧仍有未完结的后台工作（后台任务存活、或已完成但
       *  结果接续回合尚未开始）——true = 本会话未「消停」：主进程据此延迟
       *  完成语义（任务完成通知 / completedAt 盖章，drain 时统一实现），
       *  渲染层据此扣留排队消息，赛马编排器据此不推进阶段。
       *  缺省 = 无后台挂起（未实现的引擎保持现状行为）。 */
      backgroundPending?: boolean;
      /** 本回合的失败已坐实为额度耗尽（引擎在发 turn.ended 前完成核实，
       *  不再靠事后异步补报）——赛马编排器据此不盲目自动重试（重试必
       *  再撞同一账号），把复活交给切号后的补跑；普通会话的
       *  quotaExhausted error 分支不受影响。 */
      quotaExhausted?: boolean;
      /** 用户主动中止盖章（主进程 SessionManager.cancel 统一打点，与引擎
       *  stopReason 分类解耦）：手机端 RPC 中止不进渲染层 stopRequested 账本，
       *  且引擎未必把中止收尾映射为 cancelled/interrupted（claude 在异步子代理
       *  挂起窗/注入回合被 interrupt 会按 end_turn/background 收尾）——渲染层
       *  据此扣留等待队列、把回合工具卡标取消，与桌面停止按钮同语义。 */
      userStopped?: boolean;
    }
    | {
        type: 'turn.retry.scheduled';
        turnId: number;
        retryId: string;
        attempt: number;
        maxAttempts: number;
        delayMs: number;
        nextAt: number;
        message: string;
      }
    | { type: 'turn.retry.started'; turnId: number; retryId: string; attempt: number; maxAttempts?: number; phase?: 'waiting' | 'running'; message?: string; source?: 'client' | 'engine' | 'provider' }
    | { type: 'turn.retry.recovered'; turnId: number; retryId: string; attempts?: number; source?: 'client' | 'engine' | 'provider' }
    | { type: 'turn.retry.exhausted'; turnId: number; retryId: string; attempts: number; message?: string; source?: 'client' | 'engine' | 'provider' }
    | { type: 'turn.retry.cancelled'; turnId: number; retryId: string }
  | { type: 'error'; turnId?: number; message: string; source: 'client' | 'engine' | 'provider'; quotaExhausted?: boolean;
      /** 标准错误事实（cause/impact/phase/evidence/messageKey）。新适配器优先填它；
       *  旧适配器仍可只填 source/code/status/raw，fold 会兜底归一。 */
      detail?: ErrorDetail;
      /** **语言无关**的英文原文或引擎错误码。自动重试分类只看它，`message` 降级为兜底。
       *  缘由：`message` 经 `L(zh,en)` 本地化后才喂重试正则，同一故障在中英文界面下
       *  判定相反 —— 例如 codex 进程退出，中文 `进程意外退出` 不含英文特征词
       *  `process exited`，也不含中文表里的 `进程退出` 子串 → 中文界面不重试、
       *  英文界面重试。产出点若握有原文/错误码，一律放这里。 */
      code?: string;
      /** 产出点**显式声明**的瞬时性（看门狗中止、共享 server 崩溃等应可自动重试）。
       *  分类器优先信它：这类文案里必然带「中断/interrupt」，会命中 NEVER_RETRY 表
       *  （而多份代码注释明写「看门狗中止 ≠ 用户主动停止，应可自动重试」）。
       *  显式声明即真值 —— 文本嗅探只是没有声明时的兜底。 */
      transient?: boolean;
      /** HTTP 状态码（provider 错误体常带）。归一在 `@shared/errorDetail.normalizeErrorStatus`。 */
      status?: number;
      /** provider 原始响应体（**适配层出口必须已归一：脱敏 + 截断**，见 `@shared/errorDetail`）。
       *  卡面「查看原文」展开区的数据源；绝大多数引擎错误没有它。
       *  接受两种形态：结构化 `ErrorRawDetail`（保住 `chars`/`truncated`，推荐）或裸字符串
       *  （由 fold 兜底归一）。若只收裸字符串，fold 的二次归一会把截断标记洗掉、
       *  卡面谎报「原文完整」；若只收结构化，则绕过适配层的调用方无法透传。 */
      raw?: ErrorRawDetail | string;
      /** 坐实耗尽的账号邮箱与最长重置秒数（probe 坐实耗尽时随事件下发）——
       *  渲染层无需再为拿 resetTime/邮箱补一次真实 Google 查询。仅
       *  quotaExhausted=true 时可能出现；缺省即退回现状（无字段不解读）。 */
      quotaEmail?: string; quotaResetsInSeconds?: number;
      /** 自动重试时发给引擎的**纠正提示**（缺省 = 固定「继续」）。仅 `transient` 可重试
       *  错误消费：某些形态（如 omp 把工具调用写成文本）重发一句「继续」只会重复犯错，
       *  需要点名「不要输出伪转录、改用真实工具」。 */
      retryText?: string;
      /** 纠正重试在用户气泡中的短标签（缺省 = `retryText` 原文）——长指令不应污染
       *  用户可见气泡；引擎收到的仍是 `retryText`。 */
      retryDisplayText?: string;
      /** 本错误自动重试的次数上限（与全局 `errorRetry.maxAttempts` 取较小者）。
       *  缺省 = 沿用全局；用于「已污染上下文、只值得再试一次」的形态。 */
      retryMaxAttempts?: number }
  /** 引擎侧对话上下文已不可信（典型信号：上游把「会话已在用」冲突以正常文本
   *  流回、或 adapter 静默降级新建了引擎会话）——主进程据此把当前消息历史
   *  序列化进 contextSeed，下一条 prompt 自动附带历史重播种子。仅主进程消费，
   *  渲染层不渲染本事件（用户可见提示由伴随的 error 事件承载）。 */
  | { type: 'session.contextLost'; turnId?: number; reason: 'provider-session-conflict' | string; transcript: string };

export interface SlashCommandInfo {
  name: string;
  description?: string;
  hint?: string;
  /** 该命令是否声明接受附件（dsh 描述符 `input.attachments === true`）。
   *  **缺省/false = 不接受**（引擎侧会把带附件的调用结算成错误结果）——
   *  派发前据此拒绝带附件的调用并如实报错，而不是白读一遍图再被引擎拒。
   *  并非所有引擎都会填：缺省只代表「本端没读到该声明」，不代表引擎没有该能力。 */
  attachments?: boolean;
}

/** Envelope pushed main → renderer. */
export interface EngineEventEnvelope {
  sessionId: string;
  event: EngineEvent;
  ts: number;
  /** 主进程权威折叠（messageStore）对本事件产出的消息变更 ops —— 渲染层
   *  据此增量更新消息视图（不再自行折叠/落盘）。缺省 = 消息列表无变化。 */
  ops?: import('./messageOps').MessageOp[];
  /** turn.ended 专属：主进程消息库的对账摘要（count:lastId:totalChars）。
   *  渲染层应用 ops 后比对，不一致即重新水合自愈。 */
  digest?: string;
}

// ------------------------------------------------------------ compat audit

/** 引擎兼容性审计事件分类：降级对用户静默，对维护者全记账。
 *  unknown-event = 引擎发来不认识的事件/通知（可能是新增能力）；
 *  rejected-method = 我方调用被引擎拒绝（Method not found 等，可能被砍）；
 *  parse-error = 协议流里解析失败的报文（格式漂移信号）；
 *  protocol-mismatch = 响应形状与预期协议不符（典型：v2 对未注册路径回
 *    **SPA HTML + 200**，若当「空数据」吞掉就会把「协议错配」伪装成
 *    「引擎没数据」——红线 #1 禁静默吞错）；
 *  deprecated-event = 收到**已废弃**事件（典型：opencode v2 的 `session.idle`
 *    仅存 schema 定义、全仓无发布点）。收到即说明引擎协议回退或版本不符。 */
export type CompatAuditKind =
  | 'unknown-event'
  | 'rejected-method'
  | 'parse-error'
  | 'protocol-mismatch'
  | 'deprecated-event'
  /** 子代理实际模型 ≠ 本应用配置的模型（配置值被引擎/网关改写）。
   *  只对**本应用钉过模型的角色**判（引擎内置代理的固定槽位属引擎语义，不算漂移）。 */
  | 'model-drift'
  /** **已发生但不属于任何回合的用量被丢弃**（典型：opencode v2 后台子代理在父回合
   *  收尾后才产出用量帧）。正常路径由适配器携带 + `SessionManager` 冲进兜底台账
   *  （见 `EngineAdapter.takeBackgroundUsage`）；本项只在**没接上那条路**时记录
   *  （适配器带着未冲账的残量被 dispose），让「少了一截」在诊断面板上可见。 */
  | 'usage-dropped'
  /** **引导（steer）未被引擎确认**：引擎接受了注入，但确认超时窗口内没有回执，
   *  本应用按「已送达」回显（否则队列项会永久卡在「引导中」）—— 模型可能并未看到
   *  这条输入。只记在兼容性诊断里，用户侧观感不变；用它区分「真确认」与「超时兜底」。 */
  | 'steer-unconfirmed'
  /** **模型把工具调用写成了文本**（omp ` ```cmd ` 伪转录）：不是协议解析失败，
   *  而是模型行为异常 / 未真实执行。独立成类，避免诊断面板把它误读成 parse-error。 */
  | 'transcript-anomaly';

/** 同一指纹（kind + detail）的聚合条目 — 原始报文样本落磘 JSONL，
 *  内存只留计数，防高频未知事件刷爆。 */
export interface CompatAuditEntry {
  kind: CompatAuditKind;
  /** 指纹明细：事件名 / 方法名 / 解析场景。 */
  detail: string;
  count: number;
  firstTs: number;
  lastTs: number;
}

/** compat:audit-get 返回体，也是 compat:audit 推送体。 */
export interface CompatAuditSnapshot {
  engines: Partial<Record<EngineId, CompatAuditEntry[]>>;
  /** JSONL 审计日志绝对路径（UI「打开日志位置」用）。 */
  logFile: string;
}

// ----------------------------------------------------- extension registry

/** 统一扩展管理（skill / MCP）：应用内注册表为唯一事实源（SSOT），按会话
 *  创建时向各引擎投影注入；永不改写任何引擎 live 配置文件（codex.toml /
 *  opencode.json / ~/.claude.json 等保持只读政策）。 */

/** MCP server 传输方式判别联合 —— 杜绝「type=stdio 缺 command」到运行时才炸。 */
export type McpTransport =
  | { type: 'stdio'; command: string; args: string[]; env: Record<string, string> }
  | { type: 'sse'; url: string; headers: Record<string, string> }
  | { type: 'streamableHttp'; url: string; headers: Record<string, string> };

/** MCP 条目可投影的引擎（opencode/antigravity 无注入面，不入集；kimi 仅 ACP
 *  通道有注入面）。启用一律为 per-engine 显式布尔 —— 新引擎接入时存量条目
 *  默认不挂载，不静默扩权。 */
export type McpEngineId = 'codex' | 'kimi' | 'omp' | 'claude' | 'pi';
export type McpEngineFlags = Partial<Record<McpEngineId, boolean>>;

/** MCP tools/list 返回的工具摘要（连接测试成功后缓存到注册表条目）。
 *  inputSchema 原样保留（引擎注入与设置页展示共用）。 */
export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

/** MCP 连接测试结果（主进程直连 stdio/HTTP，不依赖任何引擎会话）。 */
export interface McpTestResult {
  ok: boolean;
  status: 'connected' | 'error' | 'disconnected' | 'timeout';
  /** 失败/超时的人类可读原因（不包含密钥与 env 值）。 */
  error?: string;
  /** 成功时 tools/list 的工具清单；失败为空数组。 */
  tools: McpToolInfo[];
  /** 测试耗时 ms。 */
  ms: number;
}

/** 主窗口尺寸/位置记忆（normal bounds；最大化/最小化不覆盖）。 */
export interface WindowBounds {
  x?: number;
  y?: number;
  width: number;
  height: number;
}

/** MCP 服务器注册表条目（settings.mcpServers）。连接规范与启用态分离：
 *  transport 是连接参数，engines 是「对哪些引擎启用」，启停不丢配置。 */
export interface McpServerEntry {
  id: string;
  name: string;
  transport: McpTransport;
  engines: McpEngineFlags;
  /** 内置条目标记（browser/computer 工具服务层收编）：仅数据与 UI 层 ——
   *  只读展示、不参与注册表投影计算（投影仍由 BrowserService/ComputerService
   *  原链路产生），browserUse/computerUse flag 是其启停的唯一事实源。
   *  持久化里的 builtin 条目不信任（migrate 剔除；读取时按 flag 现合成）。 */
  builtin?: 'browser' | 'computer' | 'vision';
  /** 工具级黑名单（字段先行；Phase 3 与工具清单缓存一起生效）。 */
  disabledTools?: string[];
  /** 最近一次连接测试状态（设置页测试按钮维护）。 */
  lastTestStatus?: McpTestResult['status'] | 'testing';
  /** 最近一次失败原因（人类可读，不含密钥/env 值）。 */
  lastTestError?: string;
  /** 最近一次测试完成时间（ms）。 */
  lastTestAt?: number;
  /** 最近一次成功测试缓存到的工具清单。 */
  tools?: McpToolInfo[];
}

/** 视觉 MCP 引擎目标：引擎 + 模型名单（设置页从该引擎 catalog 勾选；空名单 = 不生效，
 *  不选就是没有，而非全部模型）。
 *  全按用户配置执行：勾选引擎且名单非空 = 挂载 cyberslots-vision MCP + 允许自动转写；
 *  模型名单 = 自动转写白名单（MCP server 注入是引擎级，无法按模型区分）。 */
export interface VisionTarget {
  engine: EngineId;
  /** 勾选的目录模型 slug（运行时 matchVisionModel 精确匹配）。空数组 = 该目标不生效。 */
  models: string[];
  /** 转写失败策略：note = 图片退化为路径附注并提示（不污染会话）；
   *  block = 阻止该条消息发送（用户明确失败必须可见）。 */
  onError: 'note' | 'block';
}

/** 视觉 MCP（Vision Bridge）配置 —— 全按用户配置执行，不做模型能力自动猜测。 */
/** 文档附件处理模式：auto = 按引擎/模型能力自动判定；native = 强制走引擎
 *  原生附件通道；extract = 强制客户端本地提取文本后发送。 */
export type DocumentAttachmentMode = 'auto' | 'native' | 'extract';

/** 模型级文档附件覆盖：优先于自动识别与引擎通道默认值。 */
export interface DocumentModelOverride {
  engine: EngineId;
  /** 模型 slug 或通配模式（如 kimi-k3* / provider/model-*）。 */
  modelPattern: string;
  /** native = 强制不提取；extract = 强制本地提取。 */
  mode: 'native' | 'extract';
  /** 可选限定扩展名（小写、含点，如 ['.pdf','.docx']）；空 = 该引擎全部原生文档类型。 */
  extensions?: string[];
}

/** 文档附件处理配置。只有引擎协议层有原生文档通道的组合才需要这些开关：
 *  Kimi KAP（全部 Office/PDF 上传）与 opencode（PDF file part）。其余引擎
 *  当前只能发送路径，模型能力再强也会走本地文本提取。 */
export interface DocumentAttachmentSettings {
  /** Kimi KAP 通道默认策略（无模型级能力元数据，auto = 信任 KAP 原生上传）。 */
  kimiKap: DocumentAttachmentMode;
  /** opencode PDF 默认策略（auto = 有 catalog 能力元数据就自动判定，缺省信任原生）。 */
  opencodePdf: DocumentAttachmentMode;
  /** 模型级覆盖（按 engine + modelPattern 匹配，优先于上面两个默认值）。 */
  overrides: DocumentModelOverride[];
}

export interface VisionSettings {
  /** 总开关（默认关）：开 = 按 targets 挂载 MCP + 命中模型自动转写。 */
  enabled: boolean;
  /** OpenAI 兼容视觉端点（默认空 —— 必填，不写死任何厂商；自动补 /v1）。 */
  baseUrl: string;
  /** 视觉模型 API key（明文存本机 settings.json；留空回退环境变量 VISION_API_KEY）。 */
  apiKey: string;
  /** 视觉模型名（默认空 —— 必填，不写死任何厂商）。 */
  model: string;
  /** 图片转写提示词模板（发给视觉模型的指令）。 */
  prompt: string;
  /** 单次转写超时 ms（默认 30000）。 */
  timeoutMs: number;
  /** 会话级转写总超时 ms（默认 45000）：visionTask + historyNoteTask 共享截止线，
   *  超限后降级发送（多模态模型保留原图，文本模型保留原文），不阻塞用户。 */
  deadlineMs: number;
  /** 图片最长边压缩上限 px（默认 2048，超出先等比压缩再转写）。 */
  maxSide: number;
  /** 单次转写最大输出 token（默认 1024，范围 256–4096）。 */
  maxTokens: number;
  /** 全局并发转写上限（跨会话共享的信号量；默认 2，范围 1–8）。 */
  maxConcurrent: number;
  /** 问题感知转写（默认开）：检测用户文本里的视觉属性关键词（颜色/距离/
   *  对齐/布局/位置/尺寸），命中时改写转写 prompt 让它针对性输出量化描述。 */
  queryConditioned: boolean;
  /** 引擎目标表（自动转写按引擎 + 模型命中执行）。 */
  targets: VisionTarget[];
}

/** 设置页「测试连接」结果：用内置 1x1 图片真实走一遍端点/key/模型。 */
export interface VisionTestResult {
  ok: boolean;
  /** 成功/失败耗时 ms。 */
  ms?: number;
  /** 失败原因（不包含密钥）。 */
  error?: string;
}

/** skill 投影目标：引擎目录 + generic 跨引擎便捷项（~/.agents/skills，
 *  codex/kimi/opencode 加载、claude 不加载）。omp 聚合引擎无本引擎目录、
 *  generic 通道经 omp 聚合推送待实测 —— 暂不开放（UI 置灰）。 */
export type SkillTargetId = 'codex' | 'kimi' | 'claude' | 'opencode' | 'generic';
export type SkillEngineFlags = Partial<Record<SkillTargetId, boolean>>;

export type SkillProjectionMethod = 'symlink' | 'copy';

/** 单次投影的持久化记录 —— 清理以清单为准逐一校验后删除，不做全盘扫描猜测。 */
export interface SkillProjectionRecord {
  target: SkillTargetId;
  path: string;
  method: SkillProjectionMethod;
  /** 投影时刻的 contentHash（copy 模式漂移检测基准）。 */
  hash: string;
}

/** 托管 skill 注册表条目（settings.skills）：实体在 userData/skills/<name>/，
 *  启用 = 投影（symlink 优先、copy 回退）到目标目录；禁用 = 移除自己的投影。 */
export interface ManagedSkillEntry {
  id: string;
  name: string;
  description: string;
  engines: SkillEngineFlags;
  /** 托管目录内容 SHA-256（更新与漂移检测基准）。 */
  contentHash: string;
  installedAt: number;
  projections: SkillProjectionRecord[];
}

// ------------------------------------------------------------- settings

// 本程序只读取 CLI 自己的配置文件（~/.kimi-code、~/.codex），永不写入；
// key 绝不以明文跨进 renderer，只给 hasKey 标记。

export interface KimiConfigModel {
  alias: string;
  model: string;
  maxContextSize?: number;
  /** 思考深度面板值域（config.toml support_efforts 合成，对齐 kimi CLI
   *  buildThinkingOption：always_thinking 模型无 off 行；无档位声明或仅
   *  单值 = 无可选 → 缺省，控件隐藏）。 */
  efforts?: string[];
  /** 默认档（default_effort，overrides 优先）。 */
  defaultEffort?: string;
}

export interface KimiConfigProvider {
  id: string;
  /** kosong provider type：kimi / openai / openai_responses / anthropic … */
  type: string;
  baseUrl: string;
  hasKey: boolean;
  models: KimiConfigModel[];
}

/** kimi KAP 目录条目（`GET /api/v1/models` 的 `items[]`）。
 *
 *  **与 `KimiConfigModel` 的分工**：config.toml 是**用户别名表**（alias → 模型，
 *  别名可任意含空格/斜杠，只有用户声明过的模型才有条目）；本类型是**引擎权威
 *  目录**（引擎认识的全部模型，含 provider 默认项），`model` 是下发与计费键。
 *  两者按 id 各自命中：目录条目给「未在 config 里声明过」的模型补上展示名 /
 *  思考档位 / 上下文窗口；config 条目继续兜住用户自建别名。 */
export interface KimiCatalogModel {
  /** 下发/计费键（引擎 `modelCatalogItemSchema.model`）。**可能是 config.toml 的
   *  用户别名键**（`GLM 5.3` 这类可含空格、可无 `/` 前缀），故不能拿它的前缀当
   *  provider —— provider 只认下面的 `provider` 字段。 */
  model: string;
  /** 引擎权威 provider（`modelCatalogItemSchema.provider`，wire 上恒非空；旧 CLI
   *  未下发时缺省）。模型列表分组用它，手机端经 `models.providers` 消费。 */
  provider?: string;
  /** 引擎权威展示名；缺省 = 引擎未声明（消费端回落原始 id）。 */
  displayName?: string;
  maxContextSize?: number;
  /** 思考档位面板值域 —— 由 `@shared/kimiEfforts` 从引擎的
   *  `capabilities`/`support_efforts`/`default_effort` 合成，与 config.toml 侧
   *  同口径（含 `off` 行规则）；无档位面时缺省。 */
  efforts?: string[];
  /** 默认档（合成结果，恒在 efforts 值域内）。 */
  defaultEffort?: string;
  /** 退役迁移指引（引擎声明的替代模型与迁移说明）。**kimi-code 2.3.0 起正式下发**：
   *  字段存在即为引擎已支持；消费端按 2026-10-22 对接收口接线 UI（见 §4.26）。 */
  upgrade?: { model: string; migrationMarkdown: string; retirementAt?: string };
}

export interface KimiConfigSnapshot {
  home: string;
  configPath: string;
  exists: boolean;
  /** CLI 版本（npm 包 package.json 快路径，兜底 `kimi --version` 探测）。 */
  version?: string;
  defaultModel?: string;
  providers: KimiConfigProvider[];
  error?: string;
  /** KAP 通道（kimi web server）可用性探测：启动/设置页展示用。 */
  kap?: KapDetection;
}

/** KAP 通道静态探测结果（不 spawn，纯文件/注册表扫描）。 */
export interface KapDetection {
  /** kimi CLI 入口可定位（npm 全局安装）。 */
  installed: boolean;
  /** CLI 版本（package.json）。 */
  version?: string;
  /** 实例注册表里有活的 kimi web server（pid 存活）。 */
  running: boolean;
}

export interface CodexConfigProvider {
  id: string;
  name?: string;
  baseUrl: string;
  /** codex wire_api：responses（chat 已从 codex 移除，旧配置可能仍有） */
  wireApi: string;
  envKey?: string;
  /** env_key 在当前环境能解析到值。 */
  hasKey: boolean;
}

export interface CodexConfigSnapshot {
  home: string;
  configPath: string;
  exists: boolean;
  /** CLI 版本（npm 包 package.json 快路径，兜底 `codex --version` 探测）。 */
  version?: string;
  model?: string;
  reasoningEffort?: string;
  /** 配置里的 model_provider（未设 = 内置 openai）。 */
  activeProvider?: string;
  authMode: 'chatgpt' | 'apikey' | 'none';
  providers: CodexConfigProvider[];
  /** model_catalog_json 里声明的模型目录（存在且可解析时）。 */
  catalogModels?: CodexCatalogModel[];
  /** config.toml [features] multi_agent_v2（缺省 false；true = 全局强制 v2）。 */
  multiAgentV2?: boolean;
  /** config.toml [features] multi_agent（Collab，v1 工具面；缺省 true）。 */
  multiAgent?: boolean;
  /** config.toml [agents] enabled（缺省 true；false = 多代理整体关闭）。 */
  agentsEnabled?: boolean;
  /** config.toml 的 model_catalog_json 原始引用（相对路径相对 home 解析；
   *  directExposureCatalog 补丁用）。 */
  catalogRef?: string;
  error?: string;
}

/** codex model_catalog_json 的单个模型条目（只留 UI 需要的字段；
 *  slug 即 codex `model` 参数值）。 */
export interface CodexCatalogModel {
  slug: string;
  displayName?: string;
  contextWindow?: number;
  /** 输入模态：text / image … */
  inputModalities?: string[];
  /** 支持的思考深度档位（按 catalog 声明顺序）。 */
  efforts?: string[];
  defaultEffort?: string;
  /** 模型目录声明的新会话 multi-agent 版本：v2/v1/off（catalog 原值
   *  v1/v2/disabled 归一化后存储）。 */
  multiAgentVersion?: CodexMultiAgentVersion;
}

/** opencode `GET /config/providers` 归一化后的单个模型条目。
 *  slug = `providerID/modelID`（选择器/会话 modelId 的统一格式）；
 *  efforts 来自 reasoning variants 键名（如 none/high）。 */
export interface OpencodeModelEntry {
  slug: string;
  providerID: string;
  /** provider 展示名（选择器分组标题）。 */
  providerName: string;
  modelID: string;
  displayName?: string;
  contextWindow?: number;
  inputModalities?: string[];
  outputModalities?: string[];
  efforts?: string[];
  defaultEffort?: string;
  /** 能力标记（选择器详情面板）。 */
  toolCall?: boolean;
  reasoning?: boolean;
  attachment?: boolean;
  /** 单价 $/1M tokens（0/0 = 免费模型）。 */
  costInput?: number;
  costOutput?: number;
}

/** opencode catalog 拉取结果（opencodeCatalogGet IPC 返回体）。 */
export interface OpencodeCatalog {
  models: OpencodeModelEntry[];
  /** providerID → 默认 modelID（server 侧声明）。 */
  defaults: Record<string, string>;
  /**
   * 目录是否已「就绪」（= 用户配置的 provider 已全部注册完）。
   *
   * 引擎的 provider 注册分两阶段（内置 models.dev 在 `pre`、用户 provider 在 `post`），
   * 故 `/api/model` 会先给残缺集（仅内置 provider）再给完整集。`false` = **本次没读全**
   * （不是「引擎没有」），消费端**不得**据此短路后续拉取（契约 173），
   * 也**不得**据此判定用户选的模型非法。
   *
   * `undefined` = 未知（旧数据/未走就绪判据的调用方）——按「可用」处理以保兼容。
   */
  settled?: boolean;
  error?: string;
}

/** opencode CLI 只读快照（静态探测，不启动 server）。 */
export interface OpencodeConfigSnapshot {
  installed: boolean;
  version?: string;
  cliPath?: string;
  /** 全局 opencode.json（~/.config/opencode）存在性 — 仅展示，永不写入。 */
  configPath?: string;
  configExists?: boolean;
  error?: string;
}

/** DSH (deepseek-harness) 模型目录条目 —— 由 host 级 `session/modelCatalog`
 *  Remote（0.1.5-rc.1；旧名 llm.models 已移除）归一化而来。slug =
 *  `provider/model`（cyberslots modelId 编码，opencode/omp 先例）；
 *  reasoningEffort 走 SessionMeta.effort 独立轴。 */
export interface DshModelEntry {
  slug: string;
  provider: string;
  model: string;
  displayName?: string;
  contextWindow?: number;
  /** 该模型可用思考档（DeepSeek adapter：off/low/high/max）。 */
  efforts?: string[];
  /** 目录声明的默认思考档（deepseek-official 组有声明，my-gateway 组无）。 */
  defaultEffort?: string;
}

/** DSH agent preset 下拉项（`agentPresets/list` 的呈现面）。 */
export interface DshAgentPresetEntry {
  /** preset id —— 即 `session/create` 的 `agentPreset` 可接受值。 */
  id: string;
  /** 引擎给的展示名。**只有用户/插件自建 preset 才有** —— dsh 内置四档
   *  （standard/ptc/minimal/cordis）在自己的 patch.yml 里不写 name，文案在 dsh
   *  客户端包内、不进 roster。展示名一律走 `@shared/dshPresets`（内置档按 id 查
   *  本程序字典，自建档用此值，未知 id 回落 id），**不要就地 `label ?? id`**。 */
  label?: string;
  /** 引擎给的描述（同 label 的可选面）。 */
  description?: string;
  /** 引擎侧标记的默认项（本程序不据此选值：默认走 settings.engineDefaults）。 */
  isDefault?: true;
}

/** DSH 模型目录拉取结果（dshCatalogGet IPC 返回体）。 */
export interface DshCatalog {
  models: DshModelEntry[];
  /** agent preset 清单（`agentPresets/list`）。与模型目录**各自降级**：preset
   *  拉不到时为空数组 + `presetsDegraded` 说明，模型目录照常可用。 */
  presets: DshAgentPresetEntry[];
  /** preset 拉取失败原因（非空 = 清单可能不全，UI 可提示）。 */
  presetsDegraded?: string;
  /** 引擎侧默认路由（ModelCatalog.default）—— 会话无显式选择时的兜底盘。 */
  defaultSelection?: { provider: string; model: string; reasoningEffort?: string };
  error?: string;
}

/** DSH CLI 只读快照（静态探测，不进会话）。只读既有会话与凭据；仅为跨引擎交接
 *  写入本会话自己的新会话文件（见 `src/main/engine/codec/dshCodec`）。 */
export interface DshConfigSnapshot {
  installed: boolean;
  version?: string;
  cliPath?: string;
  /** 解析到的 DSH_HOME（env DSH_HOME > ~/.dsh）— 仅展示。 */
  home?: string;
  error?: string;
}

/** Pi 模型目录条目（`getPiCatalog()` 只读投影；真源是活会话 `get_available_models`）。 */
export interface PiConfigModelView {
  /** `provider/modelId`（本端模型标识）。 */
  slug: string;
  provider: string;
  modelID: string;
  displayName?: string;
  contextWindow?: number;
  reasoning?: boolean;
  /** 该模型支持的思考档（已按 thinkingLevelMap 过滤）。 */
  efforts: string[];
  /** 本端默认档（用户口径「默认 max」，不可用时向下收敛）。 */
  defaultEffort?: string;
}

/** Pi CLI 只读快照（目录/凭据由 Pi 管理；`models` 为进程内缓存，无会话时为空）。 */
export interface PiConfigSnapshot {
  installed: boolean;
  version?: string;
  cliPath?: string;
  error?: string;
  models?: PiConfigModelView[];
  /** 目录缓存 revision（每次写入递增；配置快照据此对账，防旧快照清空新目录）。 */
  modelsRevision?: number;
}

/** omp (oh-my-pi) `omp models --json` 归一化后的单个模型条目。
 *  slug = `provider/modelID`（spawn --model 参数值）；ACP 面思考档只有
 *  off/auto（probe-omp-findings §3），精细档经 spawn --thinking 承载。 */
export interface OmpModelEntry {
  slug: string;
  provider: string;
  /** provider 展示名（选择器分组标题）。 */
  providerName?: string;
  modelID: string;
  displayName?: string;
  contextWindow?: number;
  /** 思考能力标记（reasoning 模型 → effort 选项给 off/auto）。 */
  reasoning?: boolean;
  /** 思考档位（目录 thinking[] 实报，如 minimal/low/medium/high 或 high/max）；
   *  带模型 spawn 后 ACP configOptions 会动态扩展出这些档。 */
  efforts?: string[];
  /** 订阅/套餐类 provider（coding plan）标记，选择器角标。 */
  subscription?: boolean;
  /** 单价 $/1M tokens（0/0 = 免费模型）。 */
  costInput?: number;
  costOutput?: number;
}

/** omp 模型目录拉取结果（ompCatalogGet IPC 返回体）。
 *  无凭据时 models 为空（引擎默认兑底）— probe-omp-findings §4。 */
export interface OmpCatalog {
  models: OmpModelEntry[];
  error?: string;
}

/** omp CLI 只读快照（静态探测，不进会话）。永不写入 ~/.omp。 */
export interface OmpConfigSnapshot {
  installed: boolean;
  version?: string;
  cliPath?: string;
  /** ~/.omp/agent 存在性（已初始化/登录过的痕迹）— 仅展示。 */
  configPath?: string;
  configExists?: boolean;
  error?: string;
}

/** Antigravity CLI (`agy`) 只读快照（静态探测，不进会话）。永不写入。 */
export interface AntigravityConfigSnapshot {
  installed: boolean;
  version?: string;
  cliPath?: string;
  /** cockpit 账号池目录（~/.antigravity_cockpit/accounts）存在性 — 仅展示。 */
  configPath?: string;
  configExists?: boolean;
  error?: string;
}

/** `agy models` 两列文本解析后的单个模型条目（slug 即 --model 参数值）。 */
export interface AntigravityModelEntry {
  slug: string;
  displayName?: string;
  /** 思考档位（claude 系支持 low/medium/high；gemini flash slug 已含档位）。 */
  efforts?: string[];
}

export interface AntigravityCatalog {
  models: AntigravityModelEntry[];
  error?: string;
}

/** Claude Code CLI (`claude`) 只读快照（静态探测，不进会话）。永不写入 ~/.claude。
 *  认证真源是 CLI 自身（OAuth token / ANTHROPIC_API_KEY），本程序不管理凭据。 */
export interface ClaudeConfigSnapshot {
  installed: boolean;
  version?: string;
  cliPath?: string;
  /** 已登录（OAuth）或检测到 ANTHROPIC_API_KEY — 仅展示布尔态，绝不外泄凭据。 */
  loggedIn?: boolean;
  /** 认证方式：oauth（claude login）/ apikey（ANTHROPIC_API_KEY 环境变量）/ none。 */
  authMethod?: 'oauth' | 'apikey' | 'none';
  /** 第三方网关自定义模型映射（settings.json env 的 ANTHROPIC_MODEL /
   *  ANTHROPIC_DEFAULT_*_MODEL(_NAME)、ANTHROPIC_CUSTOM_MODEL_OPTION
   *  （下发模型 id，NAME 仅作展示名优先）
   *  推导）：别名（default/sonnet/opus/haiku/fable/custom）→ 自定义模型显示名。 */
  modelLabels?: Record<string, string>;
  /** 别名 → 解析后的实际下发模型 id（resolveClaudeActualModelId，未经 NAME 美化）。
   *  视觉 MCP 白名单等「按实际模型名识别」的场景用 —— 网关把 sonnet 重定向到
   *  deepseek-chat 时，运行时匹配的是 deepseek-chat 而非别名。 */
  actualModels?: Record<string, string>;
  error?: string;
}

/** 单个 Antigravity 账号（本程序导入池；凭据副本存 userData/agy-accounts.json）。 */
export interface AgyAccount {
  id: string;
  email: string;
  name?: string;
  lastUsed?: number;
  /** 导入时间戳。 */
  importedAt?: number;
}

/** 导入池快照 + 当前活动账号。accounts 仅含用户显式导入的账号 —
 *  未导入的 cockpit 账号本程序不列出、不切号、不查额度。 */
export interface AgyAccountsSnapshot {
  accounts: AgyAccount[];
  /** 当前 keyring/google_accounts 侧的活动邮箱。 */
  active?: string;
  /** cockpit 侧记录的当前账号 id（活动邮箱匹配不上时的回退）。 */
  cockpitCurrentId?: string;
  /** 额度耗尽冷却表：email → blockedUntil（ms 时间戳，纯内存不落盘）。
   *  仅探测/查询坐实 ≥99.95 耗尽才落入；到期惰性失效（渲染层按时间戳
   *  自行过滤），真实查询显示恢复即由主进程清除。选号第四道门槛与
   *  看板「冷却中」占位共用本通道。 */
  blocked?: Record<string, number>;
  error?: string;
}

/** 导入弹层里的 cockpit 候选账号（只读扫描，仅导入时用）。 */
export interface AgyImportCandidate {
  id: string;
  email: string;
  name?: string;
  /** 已在导入池中。 */
  imported: boolean;
  /** cockpit 账号文件里是否有 refresh_token（无则不可导入）。 */
  hasToken: boolean;
}

/** 单个「分组周额度」（Gemini 组 / Claude+GPT 组）。 */
export interface AgyQuotaGroup {
  group: string;
  /** 已用百分比 0–100。 */
  utilization: number;
  /** 距周额度重置的剩余秒数。 */
  resetsInSeconds?: number;
  /** 组内模型名（展示用）。 */
  models?: string[];
}

/** 单个账号的额度查询结果（走 cockpit 链路，与推理解耦）。 */
export interface AgyQuotaInfo {
  email: string;
  accountId: string;
  ok: boolean;
  error?: string;
  groups: AgyQuotaGroup[];
  queriedAt: number;
}

/** 「当前活动账号」的额度（用量小窗/大窗常显）。只查 keyring 侧活动账号，
 *  1 次网络往返，区别于 AgyQuotaInfo[]（扫全账号、切号弹窗用）。 */
export interface AgyActiveQuota {
  /** 当前活动邮箱（google_accounts.json active）；无则 undefined。 */
  email?: string;
  ok: boolean;
  error?: string;
  groups: AgyQuotaGroup[];
  queriedAt: number;
}

export type OmpModelFamily = 'claude' | 'gemini' | 'openai';

/**
 * omp 配额通道（分组/计费口径）：
 * - `claude` —— Claude & GPT 共享 3P 池（上游 scope `anthropic` / `openai` 两条 id
 *   值恒等，同属一个池；展示沿用既有 Claude 徽标）。
 * - `gemini` —— Gemini 主池（5h + 周）。
 * - `gemini-argon` —— **Gemini 4 Argon 独立周桶**（`gemini-argon-wtu-weekly`）。
 *   实测：跑一次 `google-antigravity/gemini-4-argon-*` 只扣这条桶，主池纹丝不动，
 *   故必须与 `gemini` 分开展示，严禁并桶/去重。
 */
export type OmpQuotaChannel = 'claude' | 'gemini' | 'gemini-argon';

/** omp (_omp/usage) 返回的单个时间窗额度条目（Claude / Gemini 等）。 */
export interface OmpQuotaWindow {
  /** 模型系列：'claude' | 'gemini' | 'openai'（旧版桌面投影可能仍带 'openai'）。 */
  family?: OmpModelFamily;
  /** 配额通道 —— 分组/计费身份；与 `windowId` 一起构成去重键。
   *  `family` 只是旧客户端兼容用的模型系列标签（共享池的 openai 投影也标 claude）。 */
  channel?: OmpQuotaChannel;
  /** "5h" | "daily" | "weekly" | … (来自 limit.window.id) */
  windowId: string;
  /** 人类可读标签，如 "Daily" / "Weekly" */
  windowLabel: string;
  /** 剩余比例 0–1；undefined = 接口未返回 */
  remainingFraction: number | undefined;
  /** 重置时刻 (ms epoch)；undefined = 接口未给 */
  resetsAt: number | undefined;
  /** ok / warning / exhausted */
  status: string;
}

/** omp 单个账号的额度余量（含 Claude / Gemini 系列时间窗）。 */
export interface OmpAccountQuota {
  /** 账号 email；undefined = 接口未返回 */
  email?: string;
  /** 各模型系列及时间窗余量。 */
  windows: OmpQuotaWindow[];
}

/** omp via `omp usage --json` 查到的全部 Google 账号额度余量。 */
export interface OmpQuota {
  ok: boolean;
  error?: string;
  /** 每个 google-antigravity 账号一条，顺序与 CLI 输出一致。 */
  accounts: OmpAccountQuota[];
  queriedAt: number;
}

export interface EngineConfigsSnapshot {
  kimi: KimiConfigSnapshot;
  codex: CodexConfigSnapshot;
  opencode: OpencodeConfigSnapshot;
  /** oh-my-pi 的只读快照（`omp models --json` / `omp usage --json` 等）。 */
  'omp': OmpConfigSnapshot;
  antigravity: AntigravityConfigSnapshot;
  claude: ClaudeConfigSnapshot;
  dsh: DshConfigSnapshot;
  pi: PiConfigSnapshot;
}

// ------------------------------------------------- 引擎 CLI 版本与升级

/** 引擎 CLI 相对「可升级」的状态。
 *  - `current` 已是最新；`ahead` 本机版本高于 registry latest（抢先/预发布通道，
 *    **绝不提示更新** —— 否则点完升级会得到「版本未变」的永久误报）；
 *  - `outdated` 落后且可升级；`not-installed` 未探到版本；
 *  - `delegated` 原生/PATH 安装且自带更新器没有 check-only 能力，或 check 失败/
 *    超时/不可解析 —— 不知道是否有新版，但用户可显式点击委托更新器检查并安装；
 *  - `unmanaged` 装在不归本程序管的位置（pnpm/nvm 等）或无法定位升级目标；
 *  - `unknown` 探测失败 / 离线（latest 拿不到）。
 *
 *  注：本功能**不纳入 dsh**（尚未发布稳定版 + 常以源码树形态运行，见
 *  `engineCliUpdate` 的 ENGINE_CLI_SPECS 注释），故无「源码运行」态。 */
export type EngineCliVersionState =
  | 'current'
  | 'ahead'
  | 'outdated'
  | 'delegated'
  | 'not-installed'
  | 'unmanaged'
  | 'unknown';

/** 安装渠道（决定「升级」是否可点，以及行内徽标文案）。 */
export type EngineCliChannel =
  | 'npm'
  | 'npm-bun'
  /** npm 包，但装在非 npm 全局根（pnpm global / nvm 等）。 */
  | 'npm-external'
  /** 经 PATH 解析到的裸命令名，锚不到具体安装。 */
  | 'path'
  | 'native'
  | 'unknown';

/** 单引擎 CLI 版本信息（设置页「引擎版本」Section 的一行）。 */
export interface EngineCliVersionInfo {
  engine: EngineId;
  /** 本机当前版本（来自 engineConfigs 快照；undefined = 未探到/未安装）。 */
  current?: string;
  /** 最新/目标版本：npm 形态来自 registry，原生/PATH 形态来自引擎自带更新器
   *  （离线/查询失败/更新器无 check 能力为 undefined）。 */
  latest?: string;
  state: EngineCliVersionState;
  channel: EngineCliChannel;
  /** 锚定到的 npm 包名（@scope/name）。 */
  package?: string;
  /** 锚定到的 npm prefix（node_modules 的父目录）—— 升级只动这一处。 */
  anchorRoot?: string;
  /** 触发锚定的那个绝对路径（展示用，让用户看清「升的是哪一份」）。 */
  anchorEntry?: string;
  /** 不可升级时的原因（i18n 文案，主进程已按当前语言生成）。 */
  reason?: string;
  /** 升级执行方式：npm 全局安装 / 引擎自带更新器（原生/PATH 安装）。 */
  updateMethod?: 'npm' | 'self';
  /** 将执行的升级命令（仅展示；执行时主进程重新解析）。 */
  updateCommand?: string;
  /** 该形态支持「可续传直连下载」（原生单 exe + 目标版本已知 + 官方 release
   *  提供 size/digest）。仅用于 UI 提示；真正走哪条通道由主进程按实测速度决定。 */
  resumable?: boolean;
}

/** 升级计划（确认弹窗展示用）。真正执行时主进程会重新解析一遍 ——
 *  **绝不信任渲染层回传的命令或包名**（防命令注入面扩大）。 */
export interface EngineCliUpdatePlan {
  engine: EngineId;
  /** 执行方式：npm 全局安装 / 引擎自带更新器。 */
  method: 'npm' | 'self';
  package?: string;
  from?: string;
  /** 目标版本；自带更新器没有 check 能力时为空（由更新器自行判断）。 */
  to?: string;
  /** npm `--prefix` 目标（= 锚定到的 npm 全局根）；self 形态为空。 */
  prefix?: string;
  /** 包根绝对路径（…/node_modules/<package>）；self 形态为空。 */
  packageRoot?: string;
  /** 将执行的命令（仅展示）。 */
  command: string;
}

/** 引擎 CLI 升级的阶段（主 → 渲染的进度推送用）。 */
export type EngineCliUpdatePhase =
  | 'preparing'
  | 'stopping'
  | 'downloading'
  | 'verifying'
  | 'installing'
  | 'done';

/**
 * 单次升级的实时进度。
 *
 * 字节/速度只在**能观测到**时出现：
 *   · 直连下载（`via: 'direct'`）—— 逐块精确；
 *   · 厂商自带更新器（`via: 'updater'`）—— 轮询它写盘的临时文件大小；
 *     omp 下载期间一行输出都没有，文件大小是唯一可信来源。
 * 观测不到时字段缺省，UI 走不确定态（不能编造百分比）。
 */
export interface EngineCliUpdateProgress {
  engine: EngineId;
  phase: EngineCliUpdatePhase;
  /** 下载通道：引擎自带更新器 / 本程序直连（可续传）。 */
  via?: 'updater' | 'direct';
  receivedBytes?: number;
  totalBytes?: number;
  bytesPerSec?: number;
  /** 预计剩余毫秒（速度样本不足时缺省）。 */
  etaMs?: number;
  /** 本次尝试开始时的续传起点（0 = 从零开始）。 */
  resumedFrom?: number;
  /** 本次升级开始时间（主进程用它标识代次；渲染层可据此忽略迟到的旧事件）。 */
  startedAt: number;
  updatedAt: number;
}

/** 引擎 CLI 升级结果（IPC 返回值）。
 *  `queued: true` = 该引擎当时有对话在跑，已**入队等空闲**（不是失败）。 */
export interface EngineCliUpdateResult {
  ok: boolean;
  engine: EngineId;
  from?: string;
  to?: string;
  /** 失败类别：busy 忙闸拒绝 / not-upgradable 位置不可升级 / not-outdated 已最新 /
   *  npm-failed npm 安装失败 / updater-failed 自带更新器失败 / updater-manual
   *  更新器要求手动升级 / version-unchanged 命令成功但版本未变（被别处遮蔽）/
   *  updater-timeout 更新器超时（含其自身硬上限）/ download-failed 直连下载失败 /
   *  cancelled 用户取消（已下载分片保留）。 */
  code?:
    | 'busy'
    | 'not-upgradable'
    | 'not-outdated'
    | 'npm-failed'
    | 'updater-failed'
    | 'updater-manual'
    | 'version-unchanged'
    | 'updater-timeout'
    | 'download-failed'
    | 'cancelled';
  /** 失败详情（npm/更新器输出末尾若干行，或主进程已本地化的原因）。 */
  message?: string;
  /** 已入队等空闲（引擎忙）。UI 显示「N 个对话结束后自动升级」并给取消入口。 */
  queued?: boolean;
  /** 入队时挡着的会话数。 */
  blockers?: number;
  /** 失败时仍可续传（分片已保留）：UI 给「继续下载」而不是只能重试。 */
  resumable?: boolean;
  /** 已落盘的续传字节数（失败时）。 */
  partialBytes?: number;
  /** 资产总字节数（失败时）。 */
  totalBytes?: number;
}

/** 「引擎版本」Section 的整表快照。 */
export interface EngineCliVersionsSnapshot {
  versions: EngineCliVersionInfo[];
  /** 正在升级中的引擎（并发保护 + 行内进度态）。 */
  updating: EngineId[];
  /** 排队等空闲的引擎（引擎忙，回合收尾后自动执行）。 */
  queued: EngineId[];
}

/** A named multi-folder workspace (sidebar top-level group). */
export interface WorkspaceInfo {
  id: string;
  name: string;
  /** Absolute folder paths; the first one is the engine cwd. */
  folders: string[];
  createdAt: number;
}

export interface NotificationSettings {
  /** Notify when a turn finishes while the window is unfocused. */
  taskComplete: boolean;
  /** Notify on permission / ask-user requests. */
  question: boolean;
  /** Notify on engine/provider errors. */
  error: boolean;
}

/** 回合级错误自动重试（客户端兜底）：引擎内部重试耗尽后，turn.ended(error)
 *  仍会以「继续」重试若干次。队列在重试耗尽后保持不动，绝不自动派发。 */
export interface ErrorRetrySettings {
  /** 总开关。 */
  enabled: boolean;
  /** 首错之后的额外重试次数。 */
  maxAttempts: number;
  /** 首次退避（ms）。 */
  initialDelayMs: number;
  /** 退避上限（ms）。 */
  maxDelayMs: number;
  /** 对称抖动比例（0–0.5）。 */
  jitterRatio: number;
}

/** 渲染层暂存的回合自动重试视图（turn.retry.* 事件驱动，纯内存）。 */
export interface TurnRetryViewState {
  retryId: string;
  /** 触发重试链的失败回合。 */
  turnId: number;
  attempt: number;
  maxAttempts: number;
  phase: 'waiting' | 'running' | 'exhausted';
  nextAt?: number;
  message: string;
}

/** 通知事件类别（NotificationSettings 开关逐项控制 + 通知中心/悬浮窗共用） */
export type NotificationKind = 'taskComplete' | 'question' | 'error' | 'goal' | 'cron';

/** 应用内通知中心条目（永不丢兜底通道）：事件无论如何落库
 *  notifications.json 并推送渲染层；失焦时另弹自绘悬浮窗（非 OS toast） */
export interface NotificationCenterItem {
  id: string;
  /** 关联会话 id（点击通知定位到该会话/执行现场用） */
  sessionId?: string;
  kind: NotificationKind;
  title: string;
  body: string;
  createdAt: number;
  read: boolean;
  /** 创建时主窗是否聚焦：聚焦期由渲染层 NotificationBanner 浮出气泡，
   *  失焦才弹自绘悬浮窗 */
  focusedAtCreate: boolean;
  /** question 类通知对应的 permission.request 的 requestId：审批/回答完成时
   *  按此精确置已读，避免同会话多张待审批卡互相误清。 */
  requestId?: string;
}

/** 赛马单角色默认（设置页配置，发起面板预填）：modelId/effort 空串 =
 *  跟随引擎默认模型 / 最大思考档。 */
export interface RaceRoleDefaultSetting {
  engine: EngineId;
  modelId: string;
  effort?: string;
}

/** 赛马默认配置：roles 键为角色 id（racerA/racerB/racerC/judge/builder/auditor）。 */
export interface RaceSettings {
  /** 默认启用第三选手（发起面板可临时开关；A/B 必选）。 */
  enableRacerC: boolean;
  /** 发令面板 AI 初审模式的默认选项（off = 纯人工）。 */
  defaultPreJudgeMode: RacePreJudgeMode;
  /** designate 模式下的默认采纳策略（发令面板预填）。 */
  defaultDesignateStrategy?: RaceAdoptStrategy;
  roles: Record<string, RaceRoleDefaultSetting>;
  /** [P1-1.3] Worktree 隔离赛跑（默认关）：开启且任务目录是 git 仓库时，选手/执行者
   *  各在独立 git worktree 写盘，评审/审计后可对胜者分支做合并预览与合入主线；
   *  非 git / git 不可用 / 关闭 → 双形态降级为现状（共用 cwd）。 */
  worktreeIsolation: boolean;
  /** [P1-1.4] Diff 评审闭环（默认关）：DiffView 增行级留言 gutter，审计/修复阶段可
   *  把留言汇总为一条结构化 prompt 回灌 Builder 阶段触发修复重跑。 */
  diffReview: boolean;
  /** [P3-3.1] Race Report 赛马总结报告（默认关）：对完赛赛马一键生成可归档 Markdown。 */
  raceReport: boolean;
  /** [P3-3.2] Race Snapshot + Replay（默认关）：阶段边界拍 shadowGit 快照 = 回滚点，
   *  支持拖动回放与任一点开窗续接；磁盘 7 天滚动清理。 */
  snapshotReplay: boolean;
  /** [P3-3.3] Unified Diff Arena 并列棋盘（默认关）：多选手对同一文件产出 unified diff
   *  并排对照（worktree 模式下取各选手分支改动；否则从产物提取文件级 diff 提示）。 */
  diffArena: boolean;
  /** [P3-3.4] 角色库 / 策略模板（默认关）：RoleTuneDialog 演进为可保存、可复用的角色
   *  策略模板（独立配置引擎/模型），一次配置多次发令。 */
  roleLibrary: boolean;
  /** [P3-3.5] 失败续跑可视化时间线（默认关）：把 interrupted 中断恢复做成时间线。 */
  resumeTimeline: boolean;
}

export type AppLanguage = 'zh' | 'en';

export type ThemeMode = 'light' | 'white' | 'dark' | 'system';

/** 桌面动效包（--motion-* 覆盖层，设置 → 通用 → 动效）：
 *  standard = 出厂节奏；snappy = 更短更利落；calm = 更慢更柔和；off = 只影响 UI 过渡，
 *  不关闭品牌拉霸/流光等「运行状态语义」动画。 */
export type MotionPack = 'standard' | 'snappy' | 'calm' | 'off';
/** system 解析后的实际外观值；'white' = 纯白中性浅色（与米色浅色并存，用户显式选择，
 *  system 只解析出 light/dark，永不到 white）。 */
export type ResolvedMode = 'light' | 'white' | 'dark';

/** 渲染进程推给主进程的已解析外观（原生标题栏/窗口底色联动）。 */
export interface WindowAppearance {
  mode: ResolvedMode;
}

/** 会话标题生成方式：program = 截取首条消息前 24 字；ai = 调用
 *  OpenAI 兼容接口生成短标题（失败自动回退截取式）。 */
export interface TitleGenSettings {
  mode: 'program' | 'ai';
  /** OpenAI 兼容 API base，如 https://api.openai.com/v1。 */
  baseUrl: string;
  /** 密钥随 settings 同步仅供设置页编辑；实际请求只在主进程发起。 */
  apiKey: string;
  /** 模型名，如 gpt-4o-mini。 */
  model: string;
}

/** 文件夹选择器起始位置：'home' = 主目录（~），'roots' = 此电脑根层
 *  （Windows 盘符列表 / posix `/`）。 */
export type FolderPickerStart = 'home' | 'roots';

export interface AppSettings {
  /** 明暗模式：浅色（米色护眼）/ 白色（纯白中性）/ 深色 / 跟随系统（只解析出浅色/深色）。 */
  themeMode: ThemeMode;
  /** 桌面动效包：standard（默认）/ snappy / calm / off。可选 = 旧配置升级时按 standard 处理。 */
  motionPack?: MotionPack;
  language: AppLanguage;
  /** 点击窗口关闭按钮时的行为（Windows）：'tray' = 缩到系统托盘（默认）/
   *  'quit' = 直接退出。非 Windows 平台不生效（保持直接关闭）。 */
  closeBehavior: 'quit' | 'tray';
  /** 文件夹选择器形态：'builtin'（应用内置，支持多选与购物车）/ 'native'（操作系统原生）。默认 'builtin'。 */
  folderPickerMode?: 'builtin' | 'native';
  /** 文件夹选择器起始位置。平台默认（Windows 'roots' 盘符列表，其余 'home' 主目录 ~）
   *  由主进程 migrate 在缺字段/脏值时回填（src/main/config/settings.ts 单一真源）。
   *  桌面内置选择器起点、原生对话框无记忆时的兜底、手机端浏览桌面目录的起点共用同一值。 */
  folderPickerStart: FolderPickerStart;
  defaultPermissionMode: PermissionMode;
  /** 新建会话的初始计划模式开关（true = Plan，false = Agent）—— 与
   *  SessionMeta.planMode 同构，随会话落盘。antigravity 无真 plan（适配器
   *  仅记账），后续移除该引擎，此处不做特判。 */
  defaultPlanMode: boolean;
  sendKey: 'enter' | 'ctrl-enter';
  /** 并行定时任务的派发并发窗口（同时在途目标数，1–20，缺省 5）；绑定目标
   *  总数不设限（串行/并行均不限），性能由该窗口保护。 */
  cronParallelConcurrency?: number;
  notifications: NotificationSettings;
  /** 回合级错误自动重试（无人值守档默认）。 */
  errorRetry: ErrorRetrySettings;
  /** 会话标题生成设置。 */
  titleGen: TitleGenSettings;
  workspaces: WorkspaceInfo[];
  /** 赛马默认配置（各角色引擎/模型/思考档 + 第三选手开关）。 */
  race: RaceSettings;
  /** opencode 隐藏模型黑名单（slug = providerID/modelID）。默认全显示，
   *  只影响本程序内的选择器/赛马配置展示 — 不写 opencode 配置文件。 */
  opencodeHiddenModels: string[];
  /** omp（「Oh My Pi」）隐藏模型黑名单（slug = provider/modelID）。
   *  默认全显示，只影响本程序内的选择器/赛马配置展示 — 不写 ~/.omp。
   *
   *  **两态语义**：`[]` = 「一个都不隐藏」≠「未配置」（与相邻 `builtinAgentSwitches`
   *  的「空 = 不注入」三态字段刻意相反，见 `@shared/remote` 的 `mergeHiddenModelsDelta`）。 */
  ompHiddenModels: string[];
  /** antigravity 新会话的默认模型 slug（空 = 用适配器内置默认 claude-sonnet-4-6）。
   *  仅作用于「未显式选模型」的新会话；已有会话与显式选择不受影响。 */
  antigravityDefaultModel?: string;
  /** antigravity 隐藏模型黑名单（slug）。默认全显示，只影响本程序内的
   *  模型选择器/赛马配置展示 — 不限制 agy 实际可用模型。 */
  antigravityHiddenModels: string[];
  /** 额度不足时自动切换 antigravity 账号（默认关）。开启后：回合结束
   *  后主动检测当前账号余量，低于阈值就换到有 buffer 的账号（普通会话
   *  静默换、赛马换后 raceResume）；真耗尽报错时作兜底。 */
  antigravityAutoSwitch: boolean;
  /** 自动切号 5 小时窗额度阈值（剩余百分比 0–100）。该窗剩余低于此值
   *  即视为不足；5 小时窗桶小消耗快、最多 5 小时自愈，阈值宜设较高提前预切。 */
  antigravityQuotaThreshold5h: number;
  /** 自动切号 7 天窗额度阈值（剩余百分比 0–100）。7 天窗桶大恢复慢，
   *  同样的剩余百分比可用时长远长于 5 小时窗，阈值宜设较低 —— 否则全池
   *  账号 7 天窗同时低于阈值时合格集合恒空，自动切彻底失效。
   *  挑目标账号时要求每个窗剩余都 ≥ 各自阈值（buffer 门槛防拖抽）。 */
  antigravityQuotaThreshold7d: number;
  /** 引擎选择列表的展示顺序（新建会话、侧栏快捷创建、切换引擎、
   *  赛马角色下拉统一生效）。缺失/非法项由读取端剔除并补全到末尾。 */
  engineOrder: EngineId[];
  /** Claude 额外 MCP 服务器配置文件路径（→ claude --mcp-config）。空 = 不传；
   *  无论如何 claude 自身的 ~/.claude MCP 仍自动加载，此项仅叠加额外服务器。 */
  claudeMcpConfig?: string;
  /** 允许 Claude 在会话中提议可复用技能（ProposeSkills）。默认关闭。
   *  开启后只在 spawn Claude Code 时注入上游要求的受控环境变量（不写 ~/.claude）；
   *  用户显式设置的同名 env 优先，仅对新会话/应用重启生效。 */
  claudeSkillProposals?: boolean;
  /** 打开未信任项目/工作区时自动信任（默认关 = 弹确认框询问）：开启后
   *  卡口静默写入信任记录并同步各引擎原生状态（kimi/codex/claude），不再打断。 */
  workspaceAutoTrust: boolean;
  /** worktree 合流的 AI 指令模板覆盖（空/缺省 = 内置模板）：
   *  commit = 脏阻断「让 AI 提交」；conflictResolve = 冲突「让 AI 解决」。
   *  占位符：commit 支持 {path}；conflictResolve 支持 {path}/{branch}/{baseBranch}/{files}。 */
  worktreePrompts?: { commit?: string; conflictResolve?: string };
  /** Claude 自定义启动命令/路径（空 = 自动探测 npm/native/PATH）。
   *  可填完整路径（cli.js/.cmd/.exe）或 PATH 上的命令名（如 cc）；
   *  不支持 shell 别名（Set-Alias/alias 非可执行文件，spawn 无法解析）。 */
  claudeCliPath?: string;
  /** DSH CLI 路径覆盖（空 = 自动探测 PATH 上的 dsh / 源码树）。 */
  dshCliPath?: string;
  /** Pi CLI 显式路径覆盖（空 = 自动解析：npm 全局包 → PATH）。 */
  piCliPath?: string;
  /** DSH 源码树目录（从源码运行的开发形态）：目录下存在 apps/cli/src/bin.ts 时
   *  经 `node --import tsx/esm <dir>/apps/cli/src/bin.ts --profile web` 启动。
   *  空 = 不使用源码树。 */
  dshSourceDir?: string;
  /** 回合活性看门狗（分钟，全引擎）：回合内连续 N 分钟零协议事件判僵死，
   *  先 interrupt/abort 唤回、唤不回杀进程（下次提问自动重开/续接，上下文不丢）。
   *  活跃长回合不触发（任何协议事件都重置计时）；0 = 关闭。默认 30。 */
  engineTurnTimeoutMin: number;
  /** Browser use 设置组（默认关）：受管 Chrome（独立 user-data-dir）+
   *  浏览器工具以 MCP server 形式喂给各引擎；UI 入口按 enabled 显隐。
   *  agentTabs / devtoolsReadPolicy 为 builtin 模式能力级开关。 */
  browserUse: BrowserUseSettings;
  /** Computer use 全局开关（默认关）：UIA 侧车 + SendInput 桌面操作 +
   *  桌面工具以 MCP server 形式喂给各引擎；写动作逐次审批、锁屏拒绝由该模块自带。 */
  computerUse: boolean;
  /** Computer use 操作模式：foreground = 激活窗口 + 真实键鼠注入（现状默认）；
   *  background = 不移动鼠标、不抢占焦点，经 UIA 模式与窗口消息投递动作。新会话生效。 */
  computerUseMode: ComputerUseMode;
  /** 屏幕边缘发光指示范围（默认 computer = 仅桌面控制时亮）：browser / computer use
   *  工具执行期间程序窗口四周的品牌色光晕，可按控制来源单独关闭。 */
  controlGlow: ControlGlowScope;
  /** 桌面萌宠显示模式（overlay 置顶覆盖 / desktop 仅桌面 / off 关闭）。 */
  pet: PetMode;
  /** 萌宠窗上次拖动/吸附的位置（绝对屏幕坐标；undefined = 用默认右下角）。 */
  petPos?: { x: number; y: number };
  /** 文档附件处理策略（能力判定 + 用户覆盖 + 失败负缓存）。 */
  documentAttachments: DocumentAttachmentSettings;
  /** 视觉 MCP（Vision Bridge）：给纯文本模型提供图片转写能力。启用后：
   *  勾选引擎的会话发图片附件时自动先经视觉模型（默认 MiniMax-M3）转写为
   *  文字描述再发给引擎；同时把 cyberslots-vision MCP server 注入勾选引擎
   *  供模型主动看图。baseUrl/apiKey 显式用户配置；apiKey 明文存本机
   *  settings.json（留空回退环境变量 MINIMAX_API_KEY）。全按用户配置执行。 */
  vision: VisionSettings;
  /** 内置浏览器（WebContentsView dock + 页面批注）设置组（§11 设置页「浏览器」分类）。 */
  browser: WebBrowserSettings;
  /** 敏感目录权限控制表：命中规则的编辑/删除按 effect 处理（deny 直接拒绝 /
   *  approve 强制人工审批）。作用于面板写文件、computer use 文件/Shell 工具
   *  与引擎审批请求中可解析出目标路径的编辑/删除。 */
  fsGuard: FsGuardRule[];
  /** 影子 git 容量闸门：cwd 为盘根或工作树超阈值时拒用影子 git（变更回退
   *  底座失效、任务照跑，会话内公告告知），防整盘 cwd 把 userData 所在盘塞满。 */
  shadowGit: ShadowGitSettings;
  /** 硬件高负载提醒阈值（CPU/内存占用百分比 + 持续秒数）；设置页「通用」可调。 */
  deviceMonitor: DeviceMonitorSettings;
  /** 每引擎新会话默认（模型/思考深度）。空字段 = 跟随引擎自身配置默认；
   *  只影响新建会话 —— 历史对话继续使用会话里已选过的配置。 */
  engineDefaults?: Partial<Record<EngineId, EngineDefaults>>;
  /** 子代理角色表（每引擎自定义 Task/SpawnAgent/task 角色）。 */
  subagentRoles: Partial<Record<EngineId, SubagentRole[]>>;
  /** kimi KAP 统一子代理模型（全局作用域；model='inherit' = 未启用）。 */
  kimiSubagentModel?: { model: string; force: boolean };
  /** 引擎内置代理的「引擎侧开关」启用集（键形如 `claude:Explore`，见
   *  `ENGINE_BUILTIN_AGENTS[*].escapeEnv`）：进程级 env 注入，只影响本应用启动的
   *  引擎进程，永不改写用户配置；空/缺省 = 一切照引擎原样。 */
  builtinAgentSwitches?: string[];
  /** 引擎内置代理的「同名接管」启用集（键形如 `claude:Explore`）：把来源角色的
   *  定义与模型顶到引擎原生 agent 名上注册（见 `ENGINE_BUILTIN_AGENTS[*].takeover`）。
   *  默认关闭；接管后引擎原护栏/隔离不再生效，代价在设置页逐条明示。 */
  builtinAgentTakeovers?: string[];

  /** MCP 服务器注册表（统一扩展管理 SSOT）：buildAdapter 每会话投影注入，
   *  注册表变更对进行中会话不生效（UI 明示「新会话生效」，不做热重载）；
   *  永不改写引擎配置文件。 */
  mcpServers: McpServerEntry[];
  /** 托管 skill 注册表（userData/skills/<name> + projections 投影清单）。 */
  skills: ManagedSkillEntry[];
  /** 用户自定义模型费率覆盖（费用估算最高优先级来源，覆盖内置表与
   *  models.dev 在线条目；设置页「费率」编辑，空 = 无覆盖）。
   *  每条自带 currency 原币，未填 = usd。 */
  userPricing: PricingEntry[];
  /** 用户排除的内置/在线模型费率 key（设置页删除来源行）：被排除行不参与
   *  费率表与费用估算；若同一模型存在用户自定义覆盖，则覆盖优先并复活。 */
  pricingExcluded: string[];
  /** 用量汇总显示币种（费率表本身按各行原币展示；汇总费用按此换算）。 */
  displayCurrency: 'usd' | 'cny';
  /** 人民币汇率：1 USD = N CNY（CNY 原币模型折算 USD 与汇总显示共用，默认 7.2）。 */
  cnyRate: number;
  /** 用量统计按渠道自动合并模型（设置 → 费率；默认关）。
   *  开启后 `usageStats` / `sessionUsageCost` 的 byModel 行按 channel+family 合并；
   *  关闭时输出与历史逐字段一致（不写 unpriced/costPartial 新字段）。 */
  usageGrouping: UsageGroupingSettings;
  /** MCP 管理器 feature flag（默认开）：关闭 = 注册表条目不参与投影
   *  （browser/computer 内置链路与 claudeMcpConfig 遗留合并不受影响）。 */
  mcpManager: boolean;
  /** skill 管理器 feature flag（默认开）：关闭 = 不执行投影/清理写操作，
   *  已存在的投影保持原状（回滚路径：开 flag 后一键清理）。 */
  skillManager: boolean;
  /** [P1-1.1] Quick Open 全局检索（默认关）：Ctrl/Cmd+P 弹层，fuse.js 模糊匹配
   *  会话标题/文件名/agent 名/命令；索引超限时 100ms 防抖 + 后台预建。关 flag 即回退现有面板。 */
  quickOpen: boolean;
  /** Quick Open 检索索引上限（会话/条目数）；超过该值索引后台预建 + 100ms 防抖。 */
  quickOpenIndexLimit: number;
  /** [P1-1.2] AI Vault 会话历史库 + 续跑（默认关）：后台 lazy 扫描 codex/claude/kimi/
   *  opencode 会话 jsonl → 本地索引，新增历史会话可检索命中并可一键续接；
   *  启动不被扫描阻塞；索引可增量重建；模块独立、关闭即退化。 */
  aiVault: boolean;
  /** [P2-2.1] Budget Guard 成本预算熔断（默认关）：赛事/Mission 级 USD 上限，超阈值热切
   *  降档（强制 plan），估算 ±20% 标注；可关闭，不影响未设限会话。 */
  budgetGuard: boolean;
  /** [P2-2.2] CyberSlots CLI 最小集（默认关）：`race start` / `session new` / `mission list` /
   *  `cron run` 等最小子命令经收件箱驱动主程序；GUI 行为不变，CLI 为可选入口整体可关。 */
  cliEnabled: boolean;
  /** [P2-2.3] 外部触发 external-job-mappers（默认关）：webhook / 文件 watch / 自定义 HTTP
   *  触发已配置赛马/Mission；严格鉴权、默认 dry-run，关闭即断网降级。 */
  externalTriggers: boolean;
  /** [P2-2.4] 通知聚合 / 未读中心（默认关）：任务类通知 + 完成/提问聚合页，点击定位会话；
   *  可关闭聚合只保留桌面通知。 */
  notifyCenter: boolean;
  /** [P2-2.5] Agent 状态感知 / AI 合成标题增强（默认关）：引擎不可实时感知时展示稳定状态
   *  摘要与工作指示（各引擎薄封装）；不改变引擎侧行为。 */
  agentStatus: boolean;
  /** 新用户首启引导已完成标记（默认 false）：启动后按「未完成 && 无任何历史
   *  会话」判定弹出欢迎层（引擎就绪检查 + 能力速览），完成/跳过即置 true
   *  永不再自动弹 —— 老用户升级必有会话，天然免打扰。「关于」页可重放。 */
  onboardingCompleted?: boolean;
  /** 程序日志保留时长（天）：早于该时长的 main-/renderer- 分片在启动与
   *  设置变更时自动清理，避免占用过多磁盘空间。默认 14，范围 1–365。 */
  logRetentionDays: number;
  /** AI 回答中代码块自动折叠的行数阈值：代码超过该行数时默认折叠；0 = 不折叠。默认 20。 */
  codeCollapseThreshold: number;
  /** HTML 实时预览总开关（默认 true）：AI 输出 html 代码块时渲染为沙箱预览，
   *  隔离于应用源（不透明源 + CSP 白名单），可随时切回源码。
   *  违规点：预览文档只经 cs-preview:// 协议（桌面）或 sandbox srcdoc（移动）喂入，
   *  永不加 allow-same-origin，永远读不到宿主 localStorage / window.cyberslots。 */
  htmlPreviewEnabled: boolean;
  /** 预览默认允许外部资源（https 图片/脚本/样式/请求，默认 false）。
   *  仅放行 https:，http:/局域网地址永不放行；检测到外链时卡片另有一次性放行入口。 */
  htmlPreviewExternalResources: boolean;
  /** 手机端整段加载延迟阈值（ms）：RTT <= 该值时进入会话一次性全量加载；默认 200，范围 50-2000。 */
  fullLoadRttMs?: number;
  /** 右侧辅助面板默认宽度（px）：设置页与面板左缘拖拽把手共用此值。默认 800，范围 200–1140（渲染层再按窗口宽动态钳制）。 */
  panelDefaultWidth: number;
  /** 打开文件预览/diff 时文件树收窄到的宽度（px）。默认 240，范围 180–320。 */
  treeMiniWidth: number;
  /** 远程控制（手机 PWA 经自建 relay 访问本机；docs/远程控制实施规格.md）。
   *  undefined = 从未启用。磁盘永不落明文 deviceToken / hostSecret：
   *  devices 只存 tokenHash，hostSecret 走 safeStorage 加密（hostSecretEncrypted）。 */
  remote?: RemoteSettings;
  /** 主窗口上次正常尺寸/位置（undefined = 首启用默认）。 */
  windowBounds?: WindowBounds;
  /** 全局界面缩放（Ctrl/Cmd +/-/0 调整；undefined = 100%）。 */
  zoomFactor?: number;
  /** 开机自启（仅打包后的 Windows/macOS/Linux 生效）。 */
  openAtLogin?: boolean;
  /** 系统右键菜单「通过 CyberSlots 打开」偏好状态（Windows 资源管理器 / Linux 文件管理器，
   *  真源分别是注册表与文件管理器动作文件；本字段只是用户意图，如实回显以实测状态为准）。 */
  contextMenuEnabled?: boolean;
  /** 语音转文字（STT / Voice Input）配置。 */
  stt?: STTSettings;
}

/** 引擎级新会话默认：模型 + 思考深度（本程序设置，不写各 CLI 配置文件）。 */
export interface EngineDefaults {
  modelId?: string;
  effort?: string;
  /** 引擎级系统提示词（追加语义；claude/omp 走 --append-system-prompt、
   *  codex 合并进 developer_instructions；kimi/opencode 无真注入面 → 降级
   *  首条用户消息拼接，恢复会话不重复）。 */
  systemPrompt?: string;
  /** dsh agent preset（standard/minimal/ptc/cordis…）。空 = 跟随 dsh 引擎默认。
   *  仅 dsh 消费；会话级可覆盖（SessionMeta.agentPreset）。 */
  agentPreset?: string;
}


/** 系统右键菜单「通过 CyberSlots 打开」状态（跨平台；后端由主进程按桌面环境选择）。 */
export interface ContextMenuStatus {
  /** 当前平台/桌面环境是否有集成的落点（Windows 资源管理器、Linux 文件管理器）。 */
  supported: boolean;
  /** 是否已注册（Windows = 注册表键在位；Linux = 文件管理器动作文件在位）。 */
  enabled: boolean;
  /** 注册物绑定的启动路径与当前运行路径是否失配（便携版换目录 / AppImage 升级改名 /
   *  参数被写改，如 `--no-sandbox` 丢失）。 */
  pathMismatch: boolean;
  /** 注册物里已绑定的命令（失配时提示用户）。 */
  registeredPath?: string;
  /** 当前程序可执行文件实际路径。 */
  currentPath: string;
  /** 查询失败（Windows 注册表被安全软件拦截 / Linux 配置文件不可读等）：enabled 是用户
   *  偏好回退值而非实测，状态未知。消费端必须据此提示，严禁把未知态谎报成「关」。 */
  queryFailed?: boolean;
  /** 当前平台标识（`process.platform`）：UI 按平台选文案提示。 */
  platform?: string;
  /** 生效后端的稳定 id（如 `linux-thunar` / `win32-registry`），日志与排查用。 */
  backendId?: string;
  /** 生效后端的本地化显示名（如「Thunar（XFCE）自定义动作」），用于「已接入 XXX」文案。 */
  backendLabel?: string;
  /** 有集成落点但当前不允许写（开发模式不污染用户配置）：开关应禁用并提示「打包版可用」。 */
  readOnly?: boolean;
}
// ------------------------------------------------------------ remote control

/** 已配对设备的对外视图（设置页/状态推送；永不携带 tokenHash）。 */
export interface PairedDevicePublic {
  deviceId: string;
  deviceName: string;
  pairedAt: number;
  lastSeenAt: number;
}

/** settings.json 内持久化形态；tokenHash 永不外传，明文 token 永不落盘。 */
export interface RemoteDeviceRecord extends PairedDevicePublic {
  /** sha256(deviceToken) hex */
  tokenHash: string;
}

/** 远程控制设置组（settings.remote）。 */
export interface RemoteSettings {
  enabled: boolean;
  /** 仅 wss://（生产）或 ws://（本机调试）；path 建议 /ws。 */
  relayUrl: string;
  /** 额外中继地址（多归 multi-homing）：桌面同时连接 relayUrl + 本列表全部地址；
   *  手机端经配对码/auth 响应获得候选列表，可手动切换（如家中局域网 relay / 外出 VPS relay）。 */
  relayExtraUrls?: string[];
  /** 应用内置局域网中继开关（本机腿；自签证书 + 内置 spawn relay.js，见 lanRelay.ts）。 */
  lanRelayEnabled?: boolean;
  /** 本机在 relay 侧的标识（首次启用 randomUUID()，非秘密；注册权在 hostSecret）。 */
  hostId: string;
  /** Electron safeStorage 加密后的 base64；解密失败 = 远程拒绝启用（fail closed）。 */
  hostSecretEncrypted: string;
  devices: RemoteDeviceRecord[];
  /** 设备信任窗口（小时）：距 lastSeenAt 超过该值后 device token 自动失效。 */
  deviceTrustHours: number;
  /** 手机端首选主题（dark 深色 | light 浅色纯白 | system 跟随系统；缺省 = dark）。 */
  mobileTheme?: 'dark' | 'light' | 'system';
  /** 手机端首选语言（zh 简体中文 | en English | auto 跟随系统/桌面；缺省 = zh）。 */
  mobileLanguage?: 'zh' | 'en' | 'auto';
  /** 手机画面观测的触控接管配置（口令只存 salt+hash；桌面设置页独占管理，远程
   *  settings.update 白名单不放行本组字段 —— 桌面是信任根）。 */
  screencastInput?: RemoteScreencastInputSettings;
}

/** 手机触控接管配置（settings.remote.screencastInput）。 */
export interface RemoteScreencastInputSettings {
  /** 触控接管总开关（缺省 true；false = 全源禁止 screencast.input）。 */
  enabled?: boolean;
  /** 口令盐（hex 16 字节）与 sha256(salt+pin) hex；二者同生同灭。 */
  pinSalt?: string;
  pinHash?: string;
  /** 放行有效期（分钟，固定窗口不滑动），5–480，缺省 30。 */
  ttlMin?: number;
  /** 日常浏览器（真实 profile）接管档位：off = 禁止；pin = 口令放行（缺省）。 */
  everyday?: 'off' | 'pin';
  /** 桌面键鼠接管档位：off = 禁止；pin = 口令放行（缺省）。 */
  computer?: 'off' | 'pin';
}

// ------------------------------------------------------------ cron tasks

export interface CronTask {
  id: string;
  name: string;
  /** Standard 5-field cron: `min hour day-of-month month day-of-week`.
   *  Legacy single-schedule field — new tasks use `crons` (crons[0] mirror). */
  cron: string;
  /**
   * 该任务的全部触发点（每个都是 5 段 cron，任一时间点命中即触发一次；
   * 创建/编辑时经可视化面板产出）。空时回落单个 `cron`（旧任务兼容）。
   */
  crons?: string[];
  prompt: string;
  engine: EngineId;
  /** Working directory ('' = headless chat session in a scratch dir). */
  cwd: string;
  /** 会话默认模型（'' = 跟随引擎默认模型）；可覆盖每引擎默认。 */
  modelId?: string;
  /** 会话思考深度（跟随该任务选定的引擎+模型思考档位；undefined = 跟随引擎当前档）。 */
  effort?: string;
  /** 绑定命名工作区（多根目录）；与 cwd 互斥，创建时按工作区首根解析。 */
  workspaceId?: string;
  /** 触发时随 prompt 附带的附件（绝对路径，含图片等；保存时已复制到
   *   userData/cron-attachments/<taskId>/ 下的持久副本）。 */
  attachments?: string[];
  /**
   * 绑定到的对话会话（会话内定时任务）。设置后触发时在「该对话」里继续
   * prompt，沿用该会话的引擎/模型/思考/工作目录（而非任务自身字段），
   * 上下文延续；无该字段 = 独立任务，每次新建无头会话。
   */
  sessionId?: string;
  /** 多绑对话（批量任务）；与旧 sessionId 单绑字段并存，读取时合并去重。 */
  sessionIds?: string[];
  /** 多目标依次执行；缺省 = 并行。 */
  serial?: boolean;
  /** 派发前把每个目标切到该引擎（lazy fork + 绑定自动迁移）；缺省 = 跟随各对话。 */
  switchEngine?: EngineId;
  /** dsh agent preset（standard/minimal/ptc/cordis…）。
   *  仅在选定 dsh 引擎时生效（独立任务 engine==='dsh' 或换引擎 switchEngine==='dsh'）；
   *  缺省 = 跟随 settings.engineDefaults.dsh.agentPreset 或 dsh 侧默认兜底。 */
  agentPreset?: string;
  /** 自动换引擎时的上下文交接策略（用户配置时选定，运行时不决策）：
   *  auto（缺省）= 全量装得下则全量，装不下走「正文全留」（keep-prose，保住正文与
   *  子代理结论，只裁早期工具输出的原文）并留账披露；
   *  full-or-fail = 全量装不下即判本次 item 失败（完整性优先）。
   *  **历史值 `{recent:N}`**（2026-09-27 删除）：旧任务文件里可能仍有，归一化时视为
   *  auto（不报错、不留痕在类型上），由 `CronService.load()` 记日志。 */
  handover?: 'auto' | 'full-or-fail';
  /** 串行时出错即停；缺省 = 跳过继续。 */
  stopOnError?: boolean;
  /**
   * 一次性任务：到该时刻（毫秒时间戳）触发一次后按 onceAfter 处理，与
   * crons 互斥 —— 设置后 cron/crons 存空串/空数组。已到期且 enabled 的
   * 任务在 tick 时立即补触发（应用关闭错过时刻的兜底）；绑定会话忙碌时
   * 插入其排队队列（入队即消耗，回合结束自动出队发送）；手动「立即运行」不消耗计划。
   */
  onceAt?: number;
  /**
   * 触发后的去向：disable=自动停用保留记录（默认）；delete=自动删除。
   * 一次性与「纯手动」（无 crons 无 onceAt）两种任务共用该字段 —— 手动任务
   * 由「立即运行」跑完一轮后按此处理（表单「执行后」对 kind !== 'repeat' 可见）。
   */
  onceAfter?: 'disable' | 'delete';
  enabled: boolean;
  /**
   * 绑定会话归档时自动暂停调度（不删除任务）。还原会话时仅恢复带此标记的
   * 任务；用户原本就关闭的任务保持关闭。
   */
  pausedByArchive?: boolean;
  createdAt: number;
  lastRunAt?: number;
  lastResult?: 'ok' | 'error';
  /** Session created by the most recent run — lets the user inspect output. */
  lastSessionId?: string;
}

// ------------------------------------------------------------ cron runs（多目标批量任务运行台账）

export type CronRunItemStatus = 'pending' | 'dispatching' | 'running' | 'done' | 'error' | 'skipped' | 'canceled';

export interface CronRunItem {
  /** 当前目标会话（lazy fork 后更新为新 id）。 */
  sessionId: string;
  /** fork 前的原 id。 */
  originSessionId?: string;
  status: CronRunItemStatus;
  /** 失败/跳过原因（摘要，不堆栈）。 */
  error?: string;
  /** 本次自动交接的实际口径（仅发生过换引擎的 item 写；运行台账披露用）。
   *  - `truncated` = 轮内尾部硬截断（保底轮次仍超预算），droppedTurns 不反映它；
   *  - 文本档写 `estTokens`（真实种子字符数按 1 token/字符 估算）；
   *  - **原生档**（`native: true`，codec 写引擎原生会话文件）**不写 `estTokens`**：
   *    其种子字符数含 base64 图片（一张 4MB 截图 ≈ 5.6M 字符），换算成 token 会夸大
   *    数个数量级，改以 `toolCalls`/`images`/`imagesSkipped` 如实披露。
   *  cron 无人值守，台账是唯一披露面，故与分割线同口径落账。 */
  handover?: {
    mode: EngineSwitchHandoverMode;
    turns: number;
    droppedTurns: number;
    estTokens?: number;
    window?: number;
    truncated?: boolean;
    native?: boolean;
    toolCalls?: number;
    images?: number;
    imagesSkipped?: number;
    /** keep-prose 档的真实取舍（2026-09-27 补）：保留完整输出的工具调用条数 /
     *  只剩标题行的条数 / 其中子代理与任务卡结论条数（豁免切点、永远保留）。
     *  **为什么必须有**：该档 `droppedTurns` 正常为 0，没有这三个数，无人值守场景
     *  裁掉上千条工具输出在台账上完全不可见 —— 那正是本仓库定义的「静默的有损交接」。
     *  非 keep-prose 档或缺省（兜底账路径）时缺席。 */
    keptToolOutputs?: number;
    droppedToolOutputs?: number;
    keptSubagentOutputs?: number;
  };
  startedAt?: number;
  endedAt?: number;
}

export interface CronRun {
  id: string;
  taskId: string;
  firedAt: number;
  trigger: 'schedule' | 'manual';
  /** partial = 有成功有失败；error = 全部失败。 */
  status: 'running' | 'done' | 'partial' | 'error' | 'canceled';
  /** 应用退出中断自愈标记（启动时 zombie 收敛打出）——总控台「中断恢复卡」入口凭它识别。 */
  interrupted?: boolean;
  items: CronRunItem[];
  endedAt?: number;
}

// ------------------------------------------------------------ cron rail

/** rail 表态动作：move=跟随迁移 / copy=复制一份 / keep=保持原样。 */
export type CronRailDecision = 'move' | 'copy' | 'keep';

/**
 * 「定时任务去向」rail：fork / 切引擎产生新会话时挂在子会话上的一次性状态。
 * taskIds 是创建那一刻的成员快照（之后新增的任务永不进入候选）；行内容对
 * 这批 id 实时读取（改名/停用/删除跟随）。用户表态（decision 落定）后
 * rail 永久消失，不再因源会话变化重新点亮。
 */
export interface CronRailState {
  /** 源会话（fork / 切引擎时的父会话）。 */
  from: string;
  /** 创建 rail 时源会话绑定任务的 id 快照（成员资格冻结）。 */
  taskIds: string[];
  /** 已表态；undefined = 未表态（rail 展示中）。 */
  decision?: CronRailDecision;
  /** 表态落定时间（ms）。 */
  at?: number;
}
