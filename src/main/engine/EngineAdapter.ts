/**
 * EngineAdapter — the seam that keeps the app engine-agnostic.
 *
 * One adapter instance == one live engine session (child process or
 * thread). KimiAdapter speaks ACP; CodexAdapter (phase 6) will speak
 * app-server JSON-RPC. Both translate into `EngineEvent`s.
 *
 * 契约 486 / Stage 4：主接口只保留生命周期与投递必需的 8 个核心成员；
 * 全部可选能力已拆分到下方独立 facet 接口，按实际能力按需实现，通过
 * `FacetedEngineAdapter` 与运行时窄化守卫消费。
 */

import type { ErrorRetryRateLimitPolicy, GoalControlAction, PermissionMode, ResolvedSubagentDef, SteerCancelResult, UsageInfo, WorkflowAgentTranscript } from '@shared/types';
import type { ReadOnlyEnforcement } from '@shared/engines/manifest';
import type { DialectCensusSnapshot } from './ir/dialectCatalog';
import type { UsageInFlightSnapshot } from './ir/usageKernel';
import type { SteerTurnTopology } from '@shared/steerPolicy';
import type { ModelSwitchEffect } from '@shared/modelSwitchEffect';

/** `cancelSteer` 的结果（定义在 `@shared/types`，此处再导出以保持适配器层的公共面）。
 *  · `cancelled`   —— 引擎已撤销，该输入不会再进入当前回合；
 *  · `consumed`    —— 已被当前回合消费（或引擎已无法再定位），撤回失败；
 *  · `unsupported` —— 该引擎没有撤回通道；
 *  · `unknown`     —— 协议错误/超时等无法判定。 */
export type { SteerCancelResult } from '@shared/types';

/** 在途回合用量快照的返回形状（唯一真源在 `ir/usageKernel.ts` 的 `UsageInFlightSnapshot`）。 */
export type InFlightUsageSnapshot = UsageInFlightSnapshot;

/** 权限/提问应答的结构化回执（用于 opencode 表单异步 HTTP 提交等需要按结果门控落库的引擎）。 */
export interface PermissionAnswerOutcome {
  ok: boolean;
  ignored?: boolean;
  error?: unknown;
}

/** 适配器核心必选面（8 个成员）：生命周期、投递、模型/模式切换、审批回执。 */
export interface EngineAdapter {
  /** Spawn/connect and create the underlying engine session. */
  start(): Promise<{ engineSessionId: string }>;
  /** Send a user prompt; resolves when the turn ends. */
  prompt(text: string, attachments?: string[], effort?: string): Promise<void>;
  /** Interrupt the active turn. */
  cancel(): Promise<void>;
  /** 返回当次实际生效时机；未返回时由会话层按引擎默认能力解释。 */
  setModel(modelId: string): Promise<ModelSwitchEffect | void>;
  setMode(mode: PermissionMode): Promise<void>;
  /** 计划模式独立开关（与 setMode 的权限轴正交）：实现方把两轴映射到引擎
   *  原生能力；原生单枚举的引擎（claude / kimi ACP）由适配器记住权限档、
   *  退出 plan 时恢复断言，不得把权限档覆写为手动。 */
  setPlanMode(active: boolean): Promise<void>;
  /** Answer a pending permission / ask-user request. note = ask_user 的自定义
   *  文本回答。哪些引擎消费 note = 能力面 `askUserFreeText`（单一真源
   *  `@shared/engineCapabilities`；桌面 PermissionSheet 据此决定出不出自定义
   *  回答输入行）。optionId 数组 = 多选提问的选项集（多选提问卡确认时传入）。 */
  answerPermission(
    requestId: string,
    optionId?: string | string[],
    note?: string,
  ): void | boolean | PermissionAnswerOutcome | Promise<PermissionAnswerOutcome | boolean | void>;
  /** Kill the engine process and release resources.
   *
   *  **dispose 仍会做内部结算**（结清挂起 UI、给未完成回合补终态），逐引擎实际
   *  产出（2026-11 生命周期矩阵核对，改动实现时同步更新本清单）：
   *   · `dsh` / `omp` / `antigravity` / `pi` —— 未完成回合补发 `turn.ended`
   *     （`pi` 另先发 `error` adapter disposed）；
   *   · `kimi` / `claude` / `codex` / `opencode` —— 只做内部清理，不广播业务终态。
   *  这些帧只服务适配器自身状态机，**不是业务终态**：消费方（SessionManager）在
   *  适配器换代时推进事件世代，旧代 sink 发出的帧在入口丢弃，不得折叠、广播、
   *  进不变量观测或触发自动重试。 */
  dispose(): Promise<void>;
}

// ------------------------------------------------------------------ 独立 Facet 接口（契约 486）

/**
 * 只读执行策略生效证明 facet（契约 486 独立可选 facet，不得平铺进核心 8 成员）。
 * 只读 sidechat 适配器必须实现；缺失或断言失败时宿主 fail-closed 阻断 prompt 投递。
 */
export interface ReadOnlyAttestation {
  /** 生效的强制面类型（与 manifest.readOnlySpec.enforcement 对齐）。 */
  readonly enforcement: ReadOnlyEnforcement;
  /** 断言是否确认当前适配器处于只读锁定态。 */
  readonly active: boolean;
  /** 运行时实际工具能力（如 Pi 回落全关工具时为 'tools-disabled'）。 */
  readonly toolMode?: 'read-only-tools' | 'tools-disabled' | 'unknown';
  /** 诊断摘要（不含敏感内容 / 完整路径）。 */
  readonly detail?: string;
}

export interface ReadOnlyAttestable {
  /** 校验原生只读围栏已生效；未生效 / 漂移时抛出错误（fail-closed）。 */
  assertReadOnlyEnforced(): Promise<ReadOnlyAttestation>;
}


/**
 * 取消引擎侧在途自动重试（omp `abort_retry`）。引擎在自己 agent loop 内
 * 跑重试时，SessionManager 的 `turnRetries` 无对应条目，取消按钮须走此通道。
 * 无在途重试时为 no-op。
 */
export interface CancelableEngineRetry {
  cancelEngineRetry(): Promise<void>;
}

/** 子代理角色、内置代理开关与按名接管配置 facet。 */
export interface SubagentConfigurable {
  /** 更新子代理角色下发（合并后的最终态）；缺省 = 引擎不支持逐角色配置。 */
  setSubagentModels?(defs: ResolvedSubagentDef[]): void;
  /** 更新「引擎内置代理的引擎侧开关」（进程级注入，如 claude 让内置 Explore 跟随
   *  主模型）；缺省 = 该引擎没有可改写的内置代理策略。只记账 + 标记待生效，
   *  真正的换进程发生在回合边界（与 setSubagentModels 同一套路径）。 */
  setBuiltinAgentSwitches?(switches: string[] | undefined): void;
  /** 更新「引擎内置代理的同名接管」（把本应用角色的定义与模型顶到原生 agent 名上
   *  注册，如 claude 的 Explore）；缺省 = 该引擎不支持按名覆盖内置定义。 */
  setBuiltinAgentTakeovers?(keys: string[] | undefined): void;
}

/**
 * 原生会话分叉 facet（sidechat）。
 * Engines without native fork omit it; implementations return null when the
 * CLI rejects the method (client then falls back to history replay).
 */
export interface Forkable {
  fork(): Promise<{ engineSessionId: string } | null>;
}

/** 会话接管 / 重载 / 归档恢复运维操作 facet（KAP 专属或同类协议）。 */
export interface SessionLifecycleFacet {
  /**
   * 接管一个**用户已确认持有者进程已退出**的会话锁（KAP `POST :takeover`）。
   * 会话级操作；引擎错误必须原样上抛（UI 据此展示占用/失败原因），不得吞成
   * 成功。服务端不做 liveness 检查 —— 对端仍活着时接管会让两边历史交错，
   * 调用方必须先经确认弹层。
   */
  takeoverSession?(): Promise<void>;
  /**
   * 重载会话（KAP `POST :reload`）：重新读取配置/插件/工作区并 close+resume。
   * 会话级操作；忙时引擎回 40901（有 agent loop/压缩在跑），调用方排队重试，
   * 适配器不得自动重试或吞错。
   */
  reloadSession?(): Promise<void>;
  /**
   * 恢复被引擎侧归档的会话（KAP `POST :restore`）：本地取消归档时调用，
   * 让引擎侧会话重新可见并重新挂 WS。删除不可恢复。
   */
  restoreSession?(): Promise<void>;
}

/**
 * **惰性分叉源采集**（不执行 fork）：返回「从哪个线程分叉 + 分叉到哪个回合」。
 * 供引擎把 fork 的**执行**推迟到分支自己的进程（codex：fork 出的线程其 rollout
 * writer 归**执行 fork 的进程**，父进程代劳会让分支永远 resume 不上 —— 2026-10-07
 * 真机事故）。SessionManager.fork 在父进程调用它落 `forkPendingFromId` /
 * `forkPendingLastTurnId`，thread/fork 由分支首启执行。
 *
 * 与 `fork()` 互斥：实现 `fork()` 的引擎不需要本方法（立即建分支即可）；
 * 返回 null = 源不可采集（父线程未就绪），调用方回落历史种子重放。
 */
export interface ForkSourceable {
  forkSource(): Promise<{ threadId: string; lastTurnId?: string } | null>;
}

/** 上下文压缩 / 摘要 facet。 */
export interface Compactable {
  /** Compact/summarize the conversation context. */
  compact(): Promise<void>;
}

/**
 * 原生斜杠命令回合与命令目录就绪 facet（opencode POST /session/{id}/command；dsh `commands/execute`）。
 * 仅引擎侧不解析 prompt 文本里的斜杠、但提供专用命令端点/命令注册表时实现；
 * 由 SessionManager.prompt 的发送侧斜杠路由调度（能力面
 * `engineCapabilities.nativeSlashCommand` 单一真源）。
 */
export interface CommandCatalogAware {
  /** path/isSkill 仅 opencode 兜底用：服务端清单缺项时客户端读源文件展开
   * （命令模板代入 / 技能全文+base dir 提示），其余适配器忽略。
   * effort = 该会话当前思考档（同 prompt 下发值）：命令回合也是完整回合，
   * 支持思考档的引擎需在命令载荷里同样携带（opencode → body.variant）。 */
  command?(name: string, args: string, attachments?: string[], path?: string, isSkill?: boolean, effort?: string): Promise<void>;
  /**
   * **首次命令目录落地**信号（可选；缺席 = 该引擎的目录不来自「发射后不管」的异步
   * 拉取，或由 `start()` 同步带出，调用方无需等待）。
   *
   * 为什么需要：`nativeSlashCommand` 引擎的命令目录可能是 best-effort 的异步拉取
   * （dsh 的 `commands/list` 就是发射后不管，见 DshAdapter.startInner —— 它不阻断
   * `session.status idle`）。于是「adapter 就绪」不再蕴含「目录已到」，
   * `SessionManager.promptInner` 的**首条手输 `/命令` 复核**（契约 203）只等 runtime
   * 就会在「目录迟到于 runtime」时复核到空清单 → 命令原文落回普通文本投递给模型
   * （用户以为命令执行了，实际只是发了一段文本）。
   *
   * **契约**（消费方 `SessionManager` 依赖，实现方必须满足）：
   *  · 一次性：首次拉取**settle**（成功/失败/畸形/抛错/会话销毁换代丢弃）即
   *    resolve 并**永不重置** —— 消费方只拿它闭合冷启动那一个窗口；
   *  · 永不 reject（失败也 resolve：目录是 best-effort 面，异常在适配器内已归一）；
   *  · 消费方**必须自带上限**（`COMMAND_CATALOG_READY_CAP_MS`）—— 本信号可能因
   *    引擎慢而久等，命令目录缺席不该把首条消息无限期挂住。
   */
  readonly commandsReady?: Promise<void>;
}

/**
 * 原生技能注入回合 facet（codex app-server v2 turn/start 的 {type:'skill'} 输入
 * 项 — core 直读 SKILL.md 全文注入，与 TUI $mention 等效）。仅引擎协议
 * 原生支持时实现；缺省时由路由层退回「读技能文件」文本展开。
 */
export interface SkillPromptable {
  promptSkill(name: string, path: string, args: string): Promise<void>;
}

/**
 * 飞行中引导输入（turn steer）facet（codex turn/steer 等）。
 */
export interface Steerable {
  /**
   * Inject user input into the in-flight turn. Returns false when there is no
   * steerable active turn. messageId 会透传为引擎侧 client_user_message_id。
   */
  steer(text: string, attachments?: string[], messageId?: string): Promise<boolean>;
  /**
   * steer 返回 true 后引擎会异步 emit `steer.confirmed`（真正消费该输入时）。
   * 无逐条确认回声的引擎由 SessionManager 在工具终态与下段新输出之间（无新输出则
   * turn_end 后）回显；可确认引擎按协议拓扑在 turn.ended 前取消或进入有界交接窗口。
   * 任何引擎都不得在该 turn.ended 后投送新正文/思考/新工具帧；既有工具终态除外。
   */
  readonly steerConfirmable?: boolean;
  /** 协议证据优先；该声明只用于 turn.ended 空窗的取消/交接裁决。 */
  readonly steerTurnTopology?: SteerTurnTopology;
  readonly steerHandoffTimeoutMs?: number;
}

/**
 * 撤回一条**已被引擎受理、尚未被消费**的 steer（「引导中」撤回）facet。
 *
 * 返回 `SteerCancelResult`（见 `@shared/types`）：
 *  · `'cancelled'` —— 引擎确认撤销，该输入不会再进入当前回合；
 *  · `'consumed'`  —— 已被当前回合消费，撤回失败（调用方如实提示「已进入当前回合，
 *                     无法撤回」，不得静默删除队列项）；
 *  · `'unsupported'` —— 无撤回通道（能力面 `steerCancel` = unsupported）；
 *  · `'unknown'`   —— 协议错误/超时等无法判定。
 *
 * messageId 与 `steer()` 的 messageId 同源（渲染层队列项 id）。实现方可在成功时
 * 自行 emit `steer.cancelled`（reason:'engine'）；SessionManager 对返回
 * `'cancelled'` 的路径也会统一发 `steer.cancelled`（reason:'user'），两者幂等。
 */
export interface SteerCancellable {
  cancelSteer(messageId: string): Promise<SteerCancelResult>;
}

/** 原生文档附件与模型文档输入能力识别 facet。 */
export interface DocumentCapable {
  /**
   * 适配器协议层能作为「原生文档附件」发送的扩展名（小写、含点）。
   * 注意：这只表示客户端/引擎通道能把该文件打包发送，不代表后端 LLM
   * 一定理解该类型；模型层能力需要另行声明。在集合里的文档不做事先
   * 本地文本提取，其余文档扩展名由 SessionManager 预先提取文本注入。
   * 省略 = 全部提取。
   */
  readonly nativeDocumentExtensions?: ReadonlySet<string>;
  /**
   * 当前模型的文档输入能力自动识别结果（小写扩展名集合）。返回 undefined =
   * 没有可靠元数据；返回空集合 = 元数据明确表示不支持文档输入。
   * 只描述 LLM 能力层，最终能否原生发送仍由 nativeDocumentExtensions 决定。
   */
  modelDocumentExtensions?(): ReadonlySet<string> | undefined;
}

/** Engine-native goal surface facet (codex thread/goal/* etc.). */
export interface Goalable {
  setGoal(objective: string): Promise<void>;
  controlGoal?(action: GoalControlAction): Promise<void>;
  /**
   * 中途替换 goal（live edit）：busy 时 setGoal 立即生效 —— 不打断在跑回合、
   * 回合结束后引擎按新目标续跑。codex 的 thread/goal/* 是线程级元数据 RPC、
   * kimi 的 profile goal_control:'edit' 为原地改写目标（均与活跃回合正交），
   * claude setGoal 等引擎静默、重启式 —— 缺省不支持（UI 在 busy 时隐藏
   * 编辑入口，goal 提交退回 FIFO 队列）。
   */
  readonly supportsLiveGoalEdit?: boolean;
}

/** Engine-native swarm mode toggle facet (kimi KAP agent_config.swarm_mode). */
export interface Swarmable {
  setSwarm(active: boolean): Promise<void>;
}

/**
 * Engine-native tower mode facet (kimi KAP `agent_config.tower_mode` / `tower_base`).
 *
 * 塔按**引擎对话隔离**：每个会话使用独立的 missions、comms 与 worktree；
 * 普通 fork 和切引擎不迁移塔。故 `setTower` **必须让引擎错误原样上抛**（不得吞错）。
 */
export interface Towerable {
  setTower(active: boolean, base?: string): Promise<void>;
  /** 塔的实时在跑成员数（补拉通道；见 SessionManager.towerRunningFor）。 */
  towerRunningCount?(): number;
}

/** 在途回合用量快照与后台消费型用量收回 facet。 */
export interface TelemetryReadable {
  /**
   * 在途回合用量快照（error/background 收尾终账兜底、优雅退出冲账、周期检查点；
   * 见 SessionManager.trackUsageCheckpoint）。必须与该适配器 finishTurn 构造
   * UsageInfo 的口径逐字段一致；纯只读——不得清空/消费任何累计槽；无可靠中途
   * 累计时返回 null。
   */
  snapshotInFlightUsage?(turnId?: number): InFlightUsageSnapshot | null;
  /**
   * **取出并清空**「引擎已发生、但不属于任何在途回合」的用量（可选）。
   * 与 `snapshotInFlightUsage` 的关键差异：本方法是**消费型**（取出即清空，
   * 幂等：取后再取为 `undefined`），快照是纯只读。
   */
  takeBackgroundUsage?(): UsageInfo | undefined;
}

/**
 * 主进程解析到的**上下文窗口**（tokens）下发 facet（claude/dsh 反向代理剥字段兜底）。
 */
export interface ContextWindowAware {
  setContextWindow(size: number): void;
}

/** 运行中子代理列表、逐子代理取消与 RPC 转录回看 facet。 */
export interface SubagentInspectable {
  /** 单独取消一个**运行中**的子代理（可选）；返回 true = 确实在运行并已中止。 */
  cancelSubagent?(subagentId: string): Promise<boolean>;
  /** 读取一个子代理的完整转录（可选；主进程只在直接读转写文件失败时一次性兜底）。 */
  readSubagentTranscript?(
    ref: { subagentId?: string; sessionFile?: string },
    fromByte?: number,
  ): Promise<WorkflowAgentTranscript>;
  /** 运行中子代理快照（可选；用于卡上没有 transcriptIds 时解析当前成员）。 */
  listSubagents?(): Promise<Array<{ id: string; parentToolCallId?: string; sessionFile?: string }>>;
}

/**
 * **协议级**原生交接的通道句柄 facet（当前无实现方，见 SessionManager.injectPendingNativeHandover）。
 */
export interface NativeInjectable {
  nativeInjectTransport(): unknown;
}

/**
 * 原生「继续生成」facet（契约 486：新增能力走独立 facet，不再平铺主接口）。
 *
 * 语义 = 向引擎发**空 content** 的 prompt，续跑上一回合失败且可续的请求
 * （dsh 0.2.2-rc.1 的 `conversationContinuation` 投影）。调用方在返回 false 时
 * 回落「发送文本『继续』」的通用路径 —— 故不支持该协议的引擎不实现本 facet，
 * 无需在 UI 侧按引擎名分支。
 */
export interface Continuable {
  /** @returns true = 已受理并起跑；false = 当前不可续跑（不产生任何回合）。 */
  continueTurn(): Promise<boolean>;
}

/**
 * 提示前预处理 facet（契约 486）：在持久化用户消息前先完成慢预处理（如转录游标同步与档位切换）并抑制残帧抢占 dispatchOwner。
 */
export interface PromptPreparable {
  preparePrompt(effort?: string, token?: string): Promise<void>;
  cancelPreparedPrompt?(token?: string): void;
}
/** 非逐条确认引擎的干净切段边界通知 facet（契约 486）：step / turn / 非助手 message 边界就绪时通知宿主放行排队的 steer 气泡，避免在流式句子中间切段。 */
export interface SteerBoundaryNotifying {
  setSteerBoundaryListener(listener?: () => void): void;
}

/** 方言入站帧普查导出 facet（供 FlightRecorder / 回归测试只读读取帧分类与字段快照）。 */
export interface DialectCensusAware {
  getDialectCensus(): DialectCensusSnapshot;
}

/** 会话级思考档位覆盖同步 facet（契约 486）：用户在会话层面变更或清回「跟随默认」时
 *  即时通知常驻适配器同步其本地档位缓存，使「清除覆盖」与内部无参 prompt（重试/压缩/队列）解耦。 */
export interface EffortSyncable {
  setEffort(effort: string | undefined): void;
}

/** 429 自动重试策略同步 facet：引擎侧 retry 入口可实时读取 `rateLimitPolicy`（`'delay' | 'never'`）。 */
export interface RateLimitPolicyAware {
  setRateLimitPolicyGetter(getter: () => ErrorRetryRateLimitPolicy): void;
}

/**
 * 集中总闸阻断引擎重试时的严格强停 facet（不得吞错 resolve，须校验回合代际，
 * 必要时强停引擎/共享 server 并静默结清目标回合，绝不二次投影退出错误）。
 */
export interface BlockedRetryAbortable {
  abortBlockedRetry(turnId: number, opts?: { escalate?: boolean }): Promise<void>;
}
export type EngineAdapterFacets = Partial<
  CancelableEngineRetry &
    SubagentConfigurable &
    Forkable &
    SessionLifecycleFacet &
    ForkSourceable &
    Compactable &
    CommandCatalogAware &
    SkillPromptable &
    Steerable &
    SteerCancellable &
    DocumentCapable &
    Goalable &
    Swarmable &
    Towerable &
    TelemetryReadable &
    ContextWindowAware &
    SubagentInspectable &
    NativeInjectable &
    Continuable &
    PromptPreparable &
    SteerBoundaryNotifying &
    DialectCensusAware &
    EffortSyncable &
    RateLimitPolicyAware &
    BlockedRetryAbortable &
    ReadOnlyAttestable
>;
/** 宿主持有的适配器完整句柄（核心必选面 + 可选能力 facets）。 */
export type FacetedEngineAdapter = EngineAdapter & EngineAdapterFacets;

function hasMethod<K extends keyof EngineAdapterFacets>(
  adapter: FacetedEngineAdapter | undefined,
  key: K,
): adapter is FacetedEngineAdapter & Required<Pick<EngineAdapterFacets, K>> {
  return adapter != null && typeof adapter[key] === 'function';
}

function hasAnyMethod<K extends keyof EngineAdapterFacets>(
  adapter: FacetedEngineAdapter | undefined,
  keys: readonly K[],
): adapter is FacetedEngineAdapter & Pick<EngineAdapterFacets, K> {
  return adapter != null && keys.some((k) => typeof adapter[k] === 'function');
}

function hasAnyMember<K extends keyof EngineAdapterFacets>(
  adapter: FacetedEngineAdapter | undefined,
  keys: readonly K[],
): adapter is FacetedEngineAdapter & Pick<EngineAdapterFacets, K> {
  return adapter != null && keys.some((k) => adapter[k] !== undefined);
}

export function asCancelableEngineRetry(adapter: FacetedEngineAdapter | undefined): CancelableEngineRetry | undefined {
  return hasMethod(adapter, 'cancelEngineRetry') ? adapter : undefined;
}

export function asSubagentConfigurable(adapter: FacetedEngineAdapter | undefined): SubagentConfigurable | undefined {
  return hasAnyMethod(adapter, ['setSubagentModels', 'setBuiltinAgentSwitches', 'setBuiltinAgentTakeovers'])
    ? adapter
    : undefined;
}

export function asForkable(adapter: FacetedEngineAdapter | undefined): Forkable | undefined {
  return hasMethod(adapter, 'fork') ? adapter : undefined;
}

export function asSessionLifecycleFacet(adapter: FacetedEngineAdapter | undefined): SessionLifecycleFacet | undefined {
  return hasAnyMethod(adapter, ['takeoverSession', 'reloadSession', 'restoreSession']) ? adapter : undefined;
}

export function asForkSourceable(adapter: FacetedEngineAdapter | undefined): ForkSourceable | undefined {
  return hasMethod(adapter, 'forkSource') ? adapter : undefined;
}

export function asCompactable(adapter: FacetedEngineAdapter | undefined): Compactable | undefined {
  return hasMethod(adapter, 'compact') ? adapter : undefined;
}

export function asCommandCatalogAware(adapter: FacetedEngineAdapter | undefined): CommandCatalogAware | undefined {
  return hasAnyMember(adapter, ['command', 'commandsReady']) ? adapter : undefined;
}

export function asSkillPromptable(adapter: FacetedEngineAdapter | undefined): SkillPromptable | undefined {
  return hasMethod(adapter, 'promptSkill') ? adapter : undefined;
}

export function asSteerable(adapter: FacetedEngineAdapter | undefined): Steerable | undefined {
  return hasMethod(adapter, 'steer') ? adapter : undefined;
}

export function asSteerCancellable(adapter: FacetedEngineAdapter | undefined): SteerCancellable | undefined {
  return hasMethod(adapter, 'cancelSteer') ? adapter : undefined;
}

export function asDocumentCapable(adapter: FacetedEngineAdapter | undefined): DocumentCapable | undefined {
  return hasAnyMember(adapter, ['nativeDocumentExtensions', 'modelDocumentExtensions']) ? adapter : undefined;
}

export function asGoalable(adapter: FacetedEngineAdapter | undefined): Goalable | undefined {
  return hasMethod(adapter, 'setGoal') ? adapter : undefined;
}

export function asSwarmable(adapter: FacetedEngineAdapter | undefined): Swarmable | undefined {
  return hasMethod(adapter, 'setSwarm') ? adapter : undefined;
}

export function asTowerable(adapter: FacetedEngineAdapter | undefined): Towerable | undefined {
  return hasMethod(adapter, 'setTower') ? adapter : undefined;
}

export function asTelemetryReadable(adapter: FacetedEngineAdapter | undefined): TelemetryReadable | undefined {
  return hasAnyMethod(adapter, ['snapshotInFlightUsage', 'takeBackgroundUsage']) ? adapter : undefined;
}

export function asContextWindowAware(adapter: FacetedEngineAdapter | undefined): ContextWindowAware | undefined {
  return hasMethod(adapter, 'setContextWindow') ? adapter : undefined;
}

export function asSubagentInspectable(adapter: FacetedEngineAdapter | undefined): SubagentInspectable | undefined {
  return hasAnyMethod(adapter, ['cancelSubagent', 'readSubagentTranscript', 'listSubagents']) ? adapter : undefined;
}

export function asNativeInjectable(adapter: FacetedEngineAdapter | undefined): NativeInjectable | undefined {
  return hasMethod(adapter, 'nativeInjectTransport') ? adapter : undefined;
}

export function asContinuable(adapter: FacetedEngineAdapter | undefined): Continuable | undefined {
  return hasMethod(adapter, 'continueTurn') ? adapter : undefined;
}

export function asPromptPreparable(adapter: FacetedEngineAdapter | undefined): PromptPreparable | undefined {
  return hasMethod(adapter, 'preparePrompt') ? adapter : undefined;
}

export function asSteerBoundaryNotifying(adapter: FacetedEngineAdapter | undefined): SteerBoundaryNotifying | undefined {
  return hasMethod(adapter, 'setSteerBoundaryListener') ? adapter : undefined;
}

export function asDialectCensusAware(adapter: FacetedEngineAdapter | undefined): DialectCensusAware | undefined {
  return hasMethod(adapter, 'getDialectCensus') ? adapter : undefined;
}

export function asEffortSyncable(adapter: FacetedEngineAdapter | undefined): EffortSyncable | undefined {
  return hasMethod(adapter, 'setEffort') ? adapter : undefined;
}

export function asRateLimitPolicyAware(adapter: FacetedEngineAdapter | undefined): RateLimitPolicyAware | undefined {
  return hasMethod(adapter, 'setRateLimitPolicyGetter') ? adapter : undefined;
}

export function asBlockedRetryAbortable(adapter: FacetedEngineAdapter | undefined): BlockedRetryAbortable | undefined {
  return hasMethod(adapter, 'abortBlockedRetry') ? adapter : undefined;
}

export function asReadOnlyAttestable(adapter: FacetedEngineAdapter | undefined): ReadOnlyAttestable | undefined {
  return hasMethod(adapter, 'assertReadOnlyEnforced') ? adapter : undefined;
}
