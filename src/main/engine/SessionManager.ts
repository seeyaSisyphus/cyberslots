/**
 * SessionManager — owns every live engine session: creates adapters,
 * routes their events to the renderer, persists session metadata, and
 * guarantees no orphan child processes on shutdown.
 */

import { app } from 'electron';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { mkdir as mkdirAsync, stat as statAsync } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { WebContents } from 'electron';

import type { AppSettings, ChatSelection, CronRailDecision, CronRailState, EngineEvent, EngineEventEnvelope, EngineId, KimiCatalogModel, EngineSwitchFit, EngineSwitchHandover, EngineSwitchHandoverMode, EngineSwitchOptions, EngineSwitchPlan, EngineUsageRow, GoalControlAction, GoalInfo, McpServerEntry, ModelUsageRow, PermissionMode, PricingCurrency, PricingEntry, PromptDeliveryResult, ResolvedSubagentDef, SessionMeta, SessionUsageCost, SessionWorktree, ShadowRefusal, SlashCommandInfo, SubagentApplyStatus, TurnUsageCost, TurnUsageCostRequest, UnifiedMessage, UsageBucket, UsageModelSegment, UsageStatsQuery, UsageStatsResult, WebDebugCard, WorkspaceInfo,
  WorkflowAgentTranscript,
  SubagentTranscriptEntry,
  ToolCallContent,
  TowerSnapshot,
  TowerBranchList,
  TowerInboxView,
} from '@shared/types';
import {
  AUTOMATED_PROMPT_BLOCKED,
  ENGINE_LABELS,
  LEGACY_ENGINE_ID_OMP_RPC,
  OMP_BASE_EFFORTS,
  planModeSupported,
} from '@shared/types';
import {
  inheritPermissionMode,
  isPermissionModeSupported,
  normalizePermissionMode,
  permissionModesFor,
} from '@shared/permissionModes';
import { hoistLateQuestionPreamble } from '@shared/messageOrder';
import { isVirtualPath } from '@shared/virtualPath';
import { SUBAGENT_CAPABLE_ENGINES, isValidSubagentModel, subagentCapability } from '@shared/subagentCapabilities';
import { BUILTIN_SUBAGENT_ROLES, mergedSubagentRoles } from '@shared/subagentPresets';
import { isInheritedTurnEnd, normalizeTurnUsage, summarizeMessages } from '@shared/usageSummary';
import { stripModelVariantSuffix } from '@shared/modelName';
import { computeFamilyTimestamps } from '@shared/sessionFamily';
import { sessionPolicyFor, type SessionPolicy } from '@shared/sessionPolicy';
import { isEngineBookkeepingText, isFenceOnlyText } from '@shared/mdFence';
import { stripSelectionEnvelope } from '@shared/selectionChips';
import { SIDECHAT_GUARD, sidechatIsolation } from '@shared/sidechat';
import { isLegacyShadowRefusalNote } from '@shared/shadowGitNotice';
import { raceOutcome, type RaceGroup, type RaceOutcome } from '@shared/race';
import { rewriteRaceResultReportDelivery, type RaceResultReportInput } from '@shared/raceResultReport';
import { isImplausibleContextUsed, usageSeedFromMessages } from '@shared/usageSeed';
import { healWorkflowCardMessage } from '@shared/workflowSettle';
import { stripEchoedCommand } from '@shared/shellCommand';
import type { CancelSessionResult, SearchHit, SessionChangeDiff, SessionChangeEntry, SessionRevertResult, SessionSearchRequest, SessionWorkspaceUpdateRequest, SessionWorkspaceUpdateResult, ShadowMaintResult, UndoPreview, WorktreeDeletePrecheck, WorktreeManageCheckout, WorktreeManageList, WorktreeManageRemoveCheckoutResult, WorktreeMergeApplyResult, WorktreeMergeFinalizeEntry, WorktreeMergeFinalizeRequest, WorktreeMergeFinalizeResult, WorktreeMergePrecheck, WorktreeMigrateRequest, WorktreeMigrateResult, WorktreePendingSummary, WorktreeQuickCommitResult, WorkspaceCreateRequest, WorkspaceCreateResult } from '@shared/ipc';
import type { SessionCreateRequest } from '@shared/ipc';
import type { SessionRaceResultPatchRequest } from '@shared/ipc';
import { IPC } from '@shared/ipc';
import type { McpServer, McpServerStdio } from '@agentclientprotocol/sdk';
import type { EngineAdapter, SteerCancelResult } from './EngineAdapter';import { KimiKapAdapter } from './kimi/KimiKapAdapter';
import type { KapServerHost } from './kimi/KapServerHost';
import { CodexAdapter } from './codex/CodexAdapter';
import { codexDirectCatalogArgs } from './codex/directExposureCatalog';
import { ChangeTracker } from './changeTracker';
import { RemoteQueueAckTracker } from './session/remoteQueueAckTracker';
import { TurnClock } from './session/turnClock';
import { SteerEchoTracker } from './session/steerEchoTracker';
import { ShadowGitGuard } from './session/shadowGitGuard';
import { maxTurnIdWithFallback, runUsageSeedOnStart } from './session/usageSeedStart';
import { BackgroundTaskRegistry } from './backgroundTaskRegistry';
import type { BackgroundTaskSnapshot } from '@shared/backgroundTask';
import { attributionWindowKind, commandMayWrite, editReceiptFor, shellNamedPaths } from './fileMutationRisk';
import { TurnOutputDurationTracker } from './outputDuration';
import { compatAudit } from './compatAudit';
import { auditAdapterCapabilities } from './engineCapabilityAudit';
import { capabilityOf, isFrozenEngine, projectSessionCapabilities } from '@shared/engineCapabilities';
import { readTowerSnapshot } from '../tower/towerSnapshot';
import { readTowerInbox } from '../tower/towerInbox';
import { readTowerBranches } from '../tower/towerBranches';
import { MessageStore, type MessageStartupFacts } from './messageStore';
import type { FoldCtx } from '@shared/messageFold';
import type { MessageOp } from '@shared/messageOps';
import { log } from '../log/logger';
import { writeJsonAtomicSync, writeJsonAtomic } from '../util/atomicFile';
import { entryCurrency, estimateRowCost, estimateRowCostUsd, findPricingWithGatewayFallback, pricingTable } from '../usage/pricing';
import { UsageLedger, usageRowFpVariants, type LedgerEngineId, type UsageRow } from '../usage/usageLedger';
import { dropPhantomCheckpointRows, type AuthoritativeRow } from '../usage/phantomCheckpointRows';
import { UsageGroupBuckets } from '../usage/usageGrouping';
import type { DirectUsageRecorder } from '../usage/directUsage';
import { OpencodeAdapter } from './opencode/OpencodeAdapter';
import { fetchOmpCatalogCached } from './ompShared/resolveOmp';
import { reconcileOmpToolPlaceholderHistory } from './ompShared/toolPlaceholder';
import { isModelNotFoundError, pickReplacementModel } from './modelHeal';
import { attributeStartupError } from './engineError';
import { redactErrorRaw } from '@shared/errorDetail';
import { OmpAdapter, OMP_GOAL_OVERLAY_YAML } from './omp/OmpAdapter';
import { resolveOmpResumeTarget, sameOmpSessionRef } from './omp/resumeTarget';
import type { HostMcpServerSpec } from './omp/hostToolsBridge';
import { PiAdapter } from './pi/PiAdapter';
import { piEffortsForModel } from './pi/piCatalog';
import { mergePiMcpServers, piMcpConfigFromAcp, piMcpServersFromRegistry } from './pi/piMcp';
import { piSessionsDir } from './pi/resolvePi';
import { AntigravityAdapter } from './antigravity/AntigravityAdapter';
import { ClaudeAdapter } from './claude/ClaudeAdapter';
import { baselineSnapshots, cumulativeRowView, diffLedgerRows, repairCumulativeClaudeUsage } from './claude/cumulativeUsageRepair';
import { repairUsageInputNormalization } from './usageInputNormalization';
import { resolveClaudeActualModelId } from './claude/resolveClaude';
import type { OpencodeServerHost } from './opencode/OpencodeServerHost';
import type { OpencodeEventHub } from './opencode/OpencodeEventHub';
import { buildOpencodeSubagentConfig } from './opencode/subagentConfig';
import { DshAdapter } from './dsh/DshAdapter';
import type { DshServerHost } from './dsh/DshServerHost';
import type { DshCatalogService } from './dsh/DshCatalog';
import { kimiHomeDir, readCodexConfig } from '../config/engineConfigs';
import type { SettingsStore } from '../config/settings';
import { L } from '../i18n';
import { dirKey, trustService, UntrustedWorkspaceError } from '../trust/trustService';
import { mapRootToWorktree, mapWorktreeToRoot, sharesWorktree, uniqueWorktreeEntries, WorktreeError, worktreeService } from '../worktree/WorktreeService';
import { notifyWithSession } from '../notify';
import { isNativeSlashText, planPromptDispatch, routeSlashPrompt, skillReadInstruction } from '../slash/slashService';
import { mergeMcpServerMaps, McpProjectionError, registryAcpServers, registryClaudeServers, registryCodexArgs, tomlScalar } from '../extension/mcpProjection';
import { codexDeveloperInstructionsArgs, mcpInjectedToolHint } from './mcpToolHints';
import { buildInitialContextSeed, mergeSystemPrompt } from './systemPromptSeed';
import { joinSeed, rebindNote, warningNote, withWorkspaceFacts, workspaceChangeNote, workspaceFactsText, worktreeMigrateNote } from './workspaceFacts';
import {
  canonicalWorkspaceFolders,
  canonicalWorkspaceRoot,
  findWorkspacesByFingerprint,
  isSameWorkspacePath,
  normalizeWorkspacePath,
  workspaceDisplayName,
  workspacePathKey,
} from '../workspace/workspacePaths';
import { resolveWorkspaceName } from '@shared/workspaceName';
import { isAbsolutePath, isPathWithin } from '../util/pathFlavor';
import { assertAutomatedPromptAllowed, automatedPromptBlockingStatus, type PromptOrigin } from './automatedPromptGuard';
import { collectImagePaths, degradeOnDeadline, throwIfAborted, transcribeForModel, transcribeHistoryImages, type DescribeImageOptions, type HistoryImageOutcome, type VisionTranscribeResult } from './visionBridge';
import { inlineImageMime } from './attachments';
import { documentExtension, enrichTextWithDocuments } from './documents';
import { prepareHandoverDocuments } from './handoverDocuments';
import { isDocumentNativeForced, resolveNativeDocumentExtensions } from './documentPolicy';
import { documentFailureCache } from './documentFailureCache';
import { classifyTurnError, retryDelayMs, TURN_RETRY_TEXT } from './turnRetry';
import { CONTEXT_OVERFLOW_CODE, parseContextOverflowError } from './contextOverflowError';
import { catalogEntryBySlug, resolveModelContextWindow } from './modelContextWindow';
import { isLegacyContextOverflowNote } from '@shared/contextWindowNotice';
import { isLegacyStrippedNote } from '@shared/legacyNotes';
import { isCompactionFailureText } from '@shared/compaction';
import { effectiveVisionDeadlineMs, isVisionTarget } from '@shared/vision';
import { cleanGoalObjective, formatGoalDuration } from '@shared/goal';
import { advanceGoalClock, type GoalClock } from '@shared/goalDuration';
import { BG_NOTICE_MAX_NAMES, bgNoticeRender, bgNoticeSeparator, type BgDoneNotice } from '@shared/bgNotice';
import { formatEngineSwitchTitle, formatEngineSwitchDetail, fullHandoverBlocked, useNativeHandover, type EngineSwitchDividerMode } from '@shared/engineSwitch';
import { estimateSeedTokens, handoverSeedBudget, replaySeedBudget, serializeHistoryWithStats, textSeedFits, type SeedStats } from './historySeed';
import { estimateNativeTranscriptTokens, findClaudeTranscript, planSwitchMeasurement, prepareFileLevelFork, resolveCompactedHistory, serializeHandoverHistory } from './compactionHistory';
import { CWD_BOUND_SESSION_ENGINES, cwdBoundResumeBlocked } from './sessionCwdBinding';
import { codecFor, NativeInjectFailure, type NativeCodec, type NativeCodecContext, type NativeCodecStats } from './codec';
import { readWorkflowAgentTranscript } from './claude/workflowTranscript';
import { readOmpSubagentTranscriptFile, OMP_SUBAGENT_TRANSCRIPT_MAX_ENTRIES } from './omp/subagentTranscript';
import { buildDshTranscript } from './dsh/dshTranscript';
import { SharedHistoryImageCache } from './session/HistoryImageCache';
import { prepareRaceHandover, raceHandoverMetaFields, raceSeedWithInitial } from './session/raceHandover';
import { sliceInheritedHistory } from '@shared/raceContext';

/** dsh 子代理转录的快照消息窗口。服务端缺省 50 条，实测会让 55/104 个 workflow 成员
 *  丢掉派发任务书（任务书在子会话首条，窗口只截尾部）；500 条实测 104/104 取全。
 *  该值是**消息**条数而非字节数，单条消息体量仍可能很大，故下面另有尾部条数封顶。 */
const DSH_TRANSCRIPT_MAX_MESSAGES = 500;
/** dsh 转录下发的条目上限（与 claude 侧 `TAIL_ENTRIES` 同口径）。超出只回尾部并标
 *  `tooLarge` —— 模态每 3s 重拉一次，无上限的载荷会把几 MB 结构反复过 IPC。 */
const DSH_TRANSCRIPT_TAIL_ENTRIES = 400;

/** **首条手输 `/命令` 复核**等「首次命令目录落地」的上限（ms；U1T-1 收口，契约 203）。
 *
 *  为什么要有上限：`EngineAdapter.commandsReady` 是适配器 best-effort 拉取的一次性
 *  信号（dsh 的 `commands/list` 发射后不管，最坏要等一个控制面超时 15s）。命令目录
 *  缺席绝不该把首条消息无限期挂住 —— 超限即按「本端尚未拿到注册表」的既有口径回落
 *  文本投递（与复核仍未命中同一出口，语义不变、只少了那次等待）。
 *
 *  取值口径：必须够覆盖「宿主已就绪、目录帧在途」的正常冷启动往返（实测同一宿主的
 *  建会话 + 目录 RPC 在百毫秒级），又必须显著小于控制面超时 —— 1500ms 给足一个数量级
 *  余量，超限时用户只多等这一下、不会误判为卡死。 */
const COMMAND_CATALOG_READY_CAP_MS = 1_500;

/** 上限计时器（`awaitFirstCommandCatalog` 的兜底；unref 不拖住进程退出）。 */
function commandCatalogReadyCap(): Promise<void> {
  return new Promise<void>((resolve) => {
    const t = setTimeout(resolve, COMMAND_CATALOG_READY_CAP_MS);
    if (typeof t.unref === 'function') t.unref();
  });
}

/**
 * **等首次命令目录落地**（U1T-1 收口，契约 203）—— 首条手输 `/命令` 的复核闸门。
 * 传入的是 `ensureRuntime` 的 promise（调用方本就要 `await` 它），故这里顺带把
 * runtime 失败也吞掉 —— 与既有「让下方原有 `await runtime` 按原语义抛错」的分工一致。
 *
 * 缺陷形态：`startInner` 里那次 `refreshCommands()` 是发射后不管的（U1 收口：
 * 不阻断 `session.status idle`），于是 `await runtime` 只保证「适配器建好了」，
 * **不保证目录已到**。目录迟到于 runtime 时，复核读到的 `runtimeSnaps.commands`
 * 仍是空 → 引擎注册表命令落回普通文本投递（用户以为命令执行了，实际只发给模型）。
 *
 * 等待对象是**适配器自报的一次性信号** `EngineAdapter.commandsReady`（缺席 =
 * 该引擎没有这种异步目录，立即放行）。等待有上限 `COMMAND_CATALOG_READY_CAP_MS`：
 * 目录是 best-effort 面，慢/挂住的引擎、或启动失败（适配器从未建出 → 无人兑现）
 * 都由上限兑现，出口与「复核仍未命中」同一支（回落文本投递），语义不变。
 */
async function awaitFirstCommandCatalog(s: LiveSession, runtime: Promise<void>): Promise<void> {
  try {
    await runtime;
  } catch {
    return; // 启动失败：下方原有 `await runtime` 按原语义抛错，此处不抢口径
  }
  const ready = s.adapter?.commandsReady;
  if (!ready) return; // 该引擎没有这种异步目录面（或本端不认这一面）→ 不付等待代价
  await Promise.race([ready, commandCatalogReadyCap()]);
}

interface LiveSession {
  meta: SessionMeta;
  adapter: EngineAdapter | undefined;
  /** **运行时世代号**（可选，缺省 0）：唯一推进点 = `close()` —— 关闭/删除/回退/
   *  原地换引擎共用的复位口。spawn 类操作（startRuntimeInner / rehomeRuntime）
   *  开工取号、赋值/回写前比对，变了就地自毁：摘 `s.adapter` 引用这一既有判据
   *  覆盖不到「close 落在 adapter 尚未赋值（或调用方已先清空）的窗口」——close
   *  见 undefined 为 no-op，随后引用又被赋回去 → 复位会话被复活 + 引擎进程
   *  孤儿化 + 状态可卡 starting（2026-10-09 对抗审核实证）。 */
  runtimeGen?: number;
  /** 后台启动中的 promise — prompt 等路径据此汇合，避免重复 spawn。 */
  starting?: Promise<void>;
  /** 用户 setModel 在途的期望模型 — 引擎启动完成时回推的「启动时模型」
   *  快照不得覆盖它，否则进入对话后快速改模型会被旧快照重置。 */
  desiredModel?: string;
  /** adapter 最近一次真实使用时间（spawn/prompt/事件），空闲 LRU 淘汰依据。 */
  adapterLastUsedAt: number;
  /** 引擎后台任务账本快照（background.status 镜像）：alive/pending 未归零
   *  的会话即使 meta 已 idle 也不能挂起 adapter —— 挂起会杀掉仍在运行或
   *  待接续的后台任务，破坏完成语义。 */
  bgAlive: number;
  bgPending: number;
  /** 跨引擎后台任务台账（`background.task.*` 事件写入）。懒建：只有真的收到
   *  台账帧的会话才有；`close()` 销毁时 `dispose()` 清定时器并丢弃台账。
   *  与 bgAlive/bgPending（旧式计数镜像）**各自独立**，互不推导。 */
  bgTasks?: BackgroundTaskRegistry;
}

/** 切引擎交接的**瞬时回执**：forkToEngineInner 写入，首条 prompt **投递成功即清**
 *（与 contextSeed 同一时刻，但不共用条件 —— 原生档没有种子），会话删除 /
 *  disposeAll 时清。刻意**不放** SessionMeta（它会
 *  整表落 sessions.json —— 真实种子统计没有必要持久化），也**不改** forkToEngine
 *  的返回形状（SessionMeta 被 IPC/RPC 契约锁定）。只有 cron 运行台账需要它：
 *  无人值守场景里台账是唯一披露面，而轮内硬截断（truncated）无法从 plan 推算。
 *
 *  **两个时刻**（时序对消费方有语义）：文件级原生档 / 文本档在 fork 时就写**实测**回执；
 *  协议级档（opencode）fork 时只能写一份**预置**回执（轮数取预检真值、seedChars 0、
 *  native:true —— cron 台账在 fork 返回后立刻取它，缺席会落 plan 推算分支并算出
 *  estTokens=0 的假账），注入有结果后被真 stats 覆盖；注入没走成则整条撤掉
 *（回执缺席 = 回落自身推算，此刻 contextSeed 已是真值）。 */
export interface EngineHandoverReceipt {
  /** 本次交接实际使用的档位（值域见 @shared/types 的 EngineSwitchHandoverMode）。
   *  keep-prose 档下 `turns` 仍是**实带轮数**（该档正文全留，正常 = 历史总轮数）、
   *  `droppedTurns` 只反映「正文自身超预算」那层回落、`truncated` 照旧单独披露；
   *  真正的取舍在「工具输出留了几条」。 */
  mode: EngineSwitchHandoverMode;
  /** **实带**轮数（= SeedStats.turns − SeedStats.droppedTurns；后者是历史口径的
   *  总轮数，别混用）。实测值，非按 plan 推算。 */
  turns: number;
  /** 整轮省略数（**不**反映轮内尾部截断）。 */
  droppedTurns: number;
  /** 轮内尾部硬截断：单轮超长时 droppedTurns 可为 0 而本值为真。 */
  truncated: boolean;
  /** 真实种子字符数（含视觉转写）；estTokens 由调用方按此换算。
   *  **原生档例外**：该值是「产物串」的字符数，与文本种子**不同质**，按 1 token/字符
   *  换算成 token 会离谱夸大。两种原生产物形态都如此：
   *  · 文本 JSONL 档（claude / codex / omp）：是落盘 JSONL 的字符数，含 base64 图片
   *    （一张 4MB 截图 ≈ 5.6M 字符；真实图片 token 按尺寸计，约 1–2k）；
   *  · 二进制帧档（**dsh**）：产物是 zstd 帧拼接，`artifact` 由 base64 承载 → 该值是
   *    **base64 串的字符数**（既不是 JSONL 字符数，也不是 token；真字节数看
   *    `stats.extra.diskBytes`）。
   *  消费方见 `native` 为真时**不得**把它当 token 估算，改用 nativeStats 的件数披露。 */
  seedChars: number;
  /** 是否走原生 transcript 交接（codec）：为真时 seedChars 不可用于 token 换算。 */
  native: boolean;
  /** 原生档的结构件数（文本档缺省）：台账/公告据此如实披露交接了什么。 */
  nativeStats?: { toolCalls: number; images: number; imagesSkipped: number };
  /** keep-prose 档的真实取舍（2026-09-27 补）：保留完整输出的工具调用条数 / 只剩标题行
   *  的条数 / 其中子代理与任务卡结论条数（豁免切点、永远保留）。
   *  **为什么必须有**：该档 `droppedTurns` 正常为 0，没有这三个数，无人值守场景（cron）
   *  裁掉上千条工具输出在台账上完全不可见 —— 那正是本仓库定义的「静默的有损交接」。
   *  非 keep-prose 档缺席。 */
  keptToolOutputs?: number;
  droppedToolOutputs?: number;
  keptSubagentOutputs?: number;
}

/**
 * 会话 meta 的**广播**投影：剥掉 contextSeed 与协议级交接待注入标记。
 *
 * 为什么只剥广播、不剥落盘：contextSeed 是一次性的上下文种子，重启后新会话的
 * 首条 prompt 仍要靠它重播（投递成功才清），`sessions.json` 是它的持久化真源 ——
 * 剥了落盘等于重启后丢上下文。而广播只是渲染层刷新侧栏/运行态的视图，渲染层与
 * 手机端**从不消费**该字段（grep 复核：src/renderer/** 与 mobile/** 无读取；
 * 远程旁路早已走 settingsProjection 的 toSessionSummary 剥离口径），单条种子却
 * 可达 1.2M 字符（SEED_ABSOLUTE_MAX_CHARS）—— 每次会话元数据变更整表搬运纯属
 * 白烧 IPC。
 *
 * `nativeHandoverPending` 一并剥掉（**明确排除**，不是漏掉）：它同样是「重启后仍要
 * 生效」的一次性内部标记（落盘不可剥），但纯属主进程与 codec 之间的状态 ——
 * 两端渲染层不消费（交接进度由切换分割线/公告文本承担），下发只会暴露一个引擎
 * 内部概念。远程侧另走 toSessionSummary 白名单，天然不含它（见其注释）。
 */
export function projectMetasForBroadcast(metas: SessionMeta[]): SessionMeta[] {
  return metas.map((m) => {
    // 绝大多数会话这些字段皆无：原引用直出（避免每次广播整表深拷贝）。
    if (
      m.contextSeed === undefined &&
      m.nativeHandoverPending === undefined &&
      m.forkPendingFromId === undefined &&
      m.forkPendingLastTurnId === undefined
    ) {
      return m;
    }
    const copy: SessionMeta = { ...m };
    delete copy.contextSeed;
    delete copy.nativeHandoverPending;
    // 惰性分叉的两个待就标记同理：**落盘不可剥**（重启后仍要分叉），但纯属主进程与
    // 适配器之间的状态 —— 两端渲染层不消费，下发只会暴露引擎内部概念。
    delete copy.forkPendingFromId;
    delete copy.forkPendingLastTurnId;
    return copy;
  });
}


/** browser use 工具服务提供方契约（由 src/main/browser/BrowserService 实现，
 *  settings.browserUse 开时经 setBrowserTools 注入；engine 侧只做纯新增接线，
 *  flag 关闭即回到注入前的行为）。 */
export interface BrowserToolProvider {
  /** ACP（kimi/omp）每会话 MCP 注册（stdio，env 携带 sessionId 供审批路由）。 */
  acpMcpServers(sessionId: string): McpServerStdio[];
  /** claude --mcp-config 合并配置（与用户 claudeMcpConfig 叠加，按会话物化）。 */
  claudeMcpConfigPath(sessionId: string): string;
  /** codex `-c mcp_servers.*` 配置覆盖参数。 */
  codexConfigArgs(sessionId: string): string[];
  /** 无 MCP 接线面的引擎（opencode / antigravity / kimi-KAP）降级记录。 */
  logDegraded(engine: EngineId): void;
  /** 会话创建时后台预热（仅 browser 实现；引擎 spawn 期间并行拉 Chrome）。 */
  prewarm?(): void;
  /** 会话关闭时按会话回收资源（browser 标签页 / computer 占用 / 授权记忆）。幂等。 */
  releaseSession?(sessionId: string): Promise<void>;
  /** 回合结束释放 write 占用（仅 computer 实现；占用者是该会话才动，保留授权记忆）。 */
  releaseOwnerForSession?(sessionId: string): void;
  /** 回合结束强清该会话仍悬挂的工具执行指示（browser/computer 都实现）。
   *  底层 CDP/UIA promise 可能永不返回；停止/回合结束必须让边缘光熄灭。 */
  turnEnded?(sessionId: string): void;
}

/** computer use 工具服务提供方契约（由 src/main/computer/ComputerService 实现，
 *  settings.computerUse 开时经 setComputerTools 注入）。形状与 BrowserToolProvider
 *  相同；两个服务可独立/同时开启，引擎侧并列注入。 */
export type ComputerToolProvider = BrowserToolProvider;

/** 视觉 MCP 工具服务提供方契约（src/main/vision/VisionService 实现，
 *  settings.vision.enabled 开时经 setVisionTools 注入）。除 browser/computer
 *  同款 MCP 注册面外，还提供主进程直调的转写核心 —— 自动转写不 spawn 子进程。 */
export interface VisionToolProvider extends BrowserToolProvider {
  describeImagePath(path: string, opts?: DescribeImageOptions): Promise<string>;
}

interface PendingTurnRetry {
  retryId: string;
  /** 触发重试链的失败回合（会话全局号）。 */
  failedTurnId: number;
  /** 当前要执行的是第几次重试（1-based；attempt-1 = 已重试次数）。 */
  attempt: number;
  maxAttempts: number;
  phase: 'waiting' | 'running';
  /** 重试 prompt 已派发后，实际新回合的会话全局号。 */
  activeTurnId?: number;
  message: string;
  /** 产出点指定的纠正提示（缺省 = 固定「继续」；见 EngineEvent.error.retryText）。 */
  retryText?: string;
  /** 纠正提示在用户气泡中的短标签。 */
  retryDisplayText?: string;
  timer?: ReturnType<typeof setTimeout>;
}

/** 每会话最近一次 error 事件（turn.ended(error) 时作为重试判定输入）。 */
interface TurnErrorEntry {
  turnId: number;
  source: 'client' | 'engine' | 'provider';
  message: string;
  quotaExhausted?: boolean;
  code?: string;
  transient?: boolean;
  /** 自动重试的纠正提示与气泡短标签（见 EngineEvent.error）。 */
  retryText?: string;
  retryDisplayText?: string;
  retryMaxAttempts?: number;
}

/** 挂起 → 立刻重 spawn 的串行等待上限：超时兜底放行，绝不把发送悬挂住。 */
const ADAPTER_DISPOSE_WAIT_MS = 10_000;

/** 会话工作目录缺失（被删除/重命名/盘符离线）时 spawn 前的类型化错误。
 *  不查直接 spawn 的话 libuv 会把 uv_cwd 的 ENOENT 报成可执行文件缺失
 *  （`spawn ... ENOENT` + `ACP connection closed`），把「目录没了」误导成
 *  「CLI 没装」。message 是人话+路径（无技术前缀），渲染层错误卡原文直出。 */
export class WorkspaceMissingError extends Error {
  constructor(
    readonly cwd: string,
    /** file = 路径存在但不是目录（被文件顶替）。 */
    readonly reason: 'missing' | 'file',
  ) {
    super(
      reason === 'file'
        ? L(
            `工作目录路径被文件占用（不是文件夹）：${cwd}`,
            `Working directory path is occupied by a file (not a folder): ${cwd}`,
          )
        : L(
            `工作目录不存在（可能已删除或移动）：${cwd}`,
            `Working directory does not exist (deleted or moved?): ${cwd}`,
          ),
    );
    this.name = 'WorkspaceMissingError';
  }
}

/** spawn 前的工作目录预检（会话级、全引擎统一闸口）：目录没了必须立刻报
 *  准确的错，而不是让各引擎的 spawn 各自演出误导性的 ENOENT 变体。
 *  只拦「目录明确不在 / 被文件顶替」；EACCES、死网络盘超时等无法判定的
 *  一律放行 —— spawn 自己会失败并报真实原因（异步探测，不用 statSync：
 *  死网络盘上同步 stat 会冻结整个主进程）。 */
async function assertSpawnCwd(cwd: string): Promise<void> {
  let st: Stats;
  try {
    st = await statAsync(cwd);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new WorkspaceMissingError(cwd, 'missing');
    return; // 无法判定：交给 spawn 报真实原因
  }
  if (!st.isDirectory()) throw new WorkspaceMissingError(cwd, 'file');
}

/** task 卡子代理完整历史的增量缓存条目。`nextSeq` 是累计解析条目数（不是保留数组
 *  长度）——尾部修剪后新条目的 seq 仍不会与保留条目撞号。 */
interface SubagentTranscriptCacheEntry {
  fromByte: number;
  nextSeq: number;
  entries: SubagentTranscriptEntry[];
  taskPrompt?: string;
  nextByte?: number;
  source: 'file' | 'rpc-fallback';
  /** 本缓存实际读取的转写文件（后续增量续读同一文件）。 */
  sessionFile?: string;
}

/** 完整历史缓存的目标上限（只服务当前打开的大窗/抽屉）。 */
const SUBAGENT_TRANSCRIPT_CACHE_MAX = 8;

export class SessionManager {
  private readonly sessions = new Map<string, LiveSession>();
  /** task 卡子代理完整历史缓存（键 = sessionId|messageId|agentId；最多 8 个目标）。
   *  直接读文件为主：保存增量游标与累计条目；会话关闭即清。 */
  private readonly subagentTranscriptCache = new Map<string, SubagentTranscriptCacheEntry>();
  /** 同一目标的并发读取串行化：桌面 IPC 与手机 RPC 可能同时打开同一张卡，
   *  「读 → await IO → 追加」必须串行，否则两个并发轮询会把同一段新增字节各追加一次。 */
  private readonly subagentTranscriptChain = new Map<string, Promise<unknown>>();
  /** forkToEngine 同键在途 promise —— 双击/超时重试只汇合到同一次切换，
   *  不会为每个重复请求各自创建一个新引擎分支。 */
  private readonly forkEngineInflight = new Map<string, Promise<SessionMeta>>();
  /** 切引擎交接的瞬时回执（键 = fork 产物会话 id；见 EngineHandoverReceipt）。
   *  生命周期与 meta.contextSeed 一致：forkToEngineInner 写入 → 首条 prompt 投递
   *  成功随种子一起清 / 会话删除清 / disposeAll 清。 */
  private readonly handoverReceipts = new Map<string, EngineHandoverReceipt>();
  /** 各会话活跃 goal 状态（goal.update 事件维护）— 见 onEngineEvent。
   *  存状态而非布尔：cancel 联动暂停只对未终结的活跃态生效（blocked/complete
   *  已终结，再 pause 会把终态改回 paused）；挂起闸门沿用「非 complete 即占用」。 */
  private readonly goalStatus = new Map<string, GoalInfo['status']>();
  /** 各会话 goal 的**计时台账**（`advanceGoalClock` 状态），与两端 GoalBar/Pill 同源。
   *  存在理由是完成公告要与显示**同口径**（活跃耗时，暂停/中断不计入）—— 公告只在
   *  complete 那一刻算一次，若那时才起表就拿不到「此前暂停了多久」，故全程维护。
   *  goal 清空/会话关闭时删除（见 clearGoalTracking）。 */
  private readonly goalClocks = new Map<string, GoalClock>();
  /** 本轮计时台账（跨端乱序/单调性语义见 session/turnClock.ts）。 */
  private readonly turnClock: TurnClock;
  private readonly goalDispatchInFlight = new Set<string>();
  /** Goal 完成公告暂存（回合在跑时挂起，turn.ended 后补插 —— 公告排在最终输出
   *  之后；与旧渲染层 pendingGoalDone 同语义，权威迁移后由主进程承载）。 */
  private readonly pendingGoalDoneMsg = new Map<string, UnifiedMessage>();
  /** 后台任务完成公告合并窗（同轮多条同时收尾合成一条，防会话流刷屏）。 */
  private readonly bgNoticeBuf = new Map<string, { names: string[]; count: number; timer: ReturnType<typeof setTimeout> }>();
  private target: WebContents | undefined;
  /** 逐会话文件编辑台账 + 回退能力（变更面板接受/拒绝）。 */
  private readonly changes = new ChangeTracker();
  /** 内部事件订阅（赛马编排器观察 turn.ended 等，与 renderer 转发并行）。 */
  private readonly localListeners = new Map<string, Set<(event: EngineEvent) => void>>();
  /** 会话元数据变更监听（托盘菜单刷新等低频主进程观察者）。 */
  private readonly metaListeners = new Set<() => void>();
  /** 主进程侧「当前回合助手正文」缓冲（供赛马角色产物交接；renderer
   *  持久化有防抖延迟，主进程不能依赖磁盘文件的即时性）。 */
  private readonly turnText = new Map<string, string>();
  private readonly turnOpen = new Set<string>();
  /** 每会话 LLM 输出流耗时跟踪器（t/s 分母：只累计 text/thinking delta
   *  区间，不把首 token 等待 / 工具执行 / 审批等待算进去）。 */
  private readonly turnOutputDuration = new Map<string, TurnOutputDurationTracker>();
    /** 懒重置标记：新回合开始时不立刻清空上回合产物，等本回合真正
     *  产出新内容（正文/工具活动）才清 —— 防无产出的自发回合（auto-
     *  compact 等）把赛马刚拿到的 transcript 产物摧毁成空串。 */
  private readonly turnFresh = new Set<string>();
  /** 回合内「工具前正文」暂存：工具启动会清空 turnText（收敛为最后一段
   *  连续正文）；若回合止于工具、没有再产出收尾总结，turnText 为空 ≠
   *  本回合无产出 —— transcript 回落此段，避免慢热/截断收尾的回合被
   *  赛马误判「未产出内容」。 */
  private readonly turnFallback = new Map<string, string>();
  /** 本回合计划文档全文（plan.document 通道，**权威**）：codex 原生 Plan item
   *  在协议层就声明 item/plan/delta 拼接 ≠ 完成态、以 item/completed 为权威，
   *  claude ExitPlanMode / opencode plan_exit 同属「一次性提交全文」。
   *  故它与流式正文**不可拼接**（拼接会把计划尾部与正文残片粘成一份不存在的
   *  文档 —— 2026-09-25 实测：plan 后一个 '已完成。' 的 text.delta 被追加进
   *  计划末尾）。transcript 对它是**整体替换**语义：有它就以它为准（正文只是
   *  提交计划后的一句寒暄），无它才走原有的正文/暂存回落链。 */
  private readonly turnPlanDoc = new Map<string, string>();
  /** 会话实时运行摘要（最新输出/当前工具/深度思考片段，供桌面萌宠等实时看板消费）。 */
  private readonly liveSnippets = new Map<string, string>();
  private readonly liveActivityListeners = new Set<(sessionId: string, snippet: string) => void>();
  private lastLiveSnippetEmit = 0;
  /** 每会话在途的「回合末改动扫描」链（scanTurnEnd 串行化 + 等待句柄）：
   *  shell 写文件没有 fileChange 事件，归属靠回合末影子快照 diff（有耗时），
   *  changesDigest 先等它落地，否则审计会拿到「改动尚未归档」的空摘要。 */
  private readonly scanSettle = new Map<string, Promise<void>>();
  /** 当前适配器代的 turnId 偏移：会话全局回合号 = base + 适配器局部号。
   *  各适配器的回合计数器都从 1 重启（切引擎/重启/resume 换实例即撞号），
   *  而渲染层按 turnId 折叠「已完成回合」——撞号会把进行中回合的过程块
   *  折进历史回合的 Worked 行（执行中界面全空、Working 指示被误抑制）。
   *  故每次 adapter 重建都以「会话历史最大回合号」为底续号（startRuntime）。 */
  private readonly turnIdBase = new Map<string, number>();
  /** 本进程已发出的最大会话全局回合号（重映射时同步推进，供续号取底）。 */
  private readonly maxSessionTurnId = new Map<string, number>();
  /** 「未入账后台用量」冲账的**单调时间戳**水位（每会话）。
   *  冲账行刻意不带 turnId（见 `flushBackgroundUsage`），其台账 merge 键退化为
   *  `legacy:${ts}|…` —— 同毫秒两次冲账会互相覆盖，故保证 ts 严格递增。 */
  private readonly bgFlushTs = new Map<string, number>();
  /** 完成语义延迟登记：turn.ended 时 backgroundPending=true（引擎后台任务
   *  存活或待接续）的会话未「消停」——不盖 completedAt、不发完成通知，等
   *  drain 统一实现（路径 A = 无挂起回合收尾；路径 B = background.status
   *  alive/pending 双归零且无活跃回合）。随会话删除清理。 */
  private readonly deferredCompletion = new Set<string>();
  private readonly steerEcho: SteerEchoTracker;
  /** 显式 `cancelSteer` 在途的 (sessionId\0messageId) → 是否已由 adapter 自发
   *  emit 并下发过 `steer.cancelled`。adapter 成功路径会在 Promise 兑现前同步
   *  emit 一帧，cancelSteer 又会按返回值 forward 一帧（契约要求 reason:'user'）；
   *  两者只能出一帧：事件先到就以事件为准，否则由显式路径补发。用「在途集合」
   *  而非时间窗去重：同一队列项撤回后可以再次 steer/再次撤回，时间窗会误吞后续帧。 */
  private readonly steerCancelInFlight = new Map<string, { forwarded: boolean; refs: number }>();

  /** 提问 mark 快照的等待上限：影子 git 在同 root 多会话争用时可能排队
   *  数秒到数分钟，而 mark 只是「回退到此提问」的还原点、不是消息投递的
   *  前置条件。超时丢弃本次 mark（undo 自动降级为仅移除消息），prompt 照常
   *  下发，避免发送/回退路径被 ShadowGit 拖死。 */
  private readonly MARK_PROMPT_TIMEOUT_MS = 8_000;

  /** 已被 undo 移除的提问 id（sessionId → Set<messageId>）。在途 markPrompt
   *  快照完成时据此丢弃迟到 mark，防止「发送被取消后立即回退该提问」竞态
   *  把指向已删消息的孤儿 mark 写进台账。随会话删除清理。 */
  private readonly retiredPromptMarks = new Map<string, Set<string>>();

  /** 正在执行「回退到某个提问」的会话：事务期间拒绝新的 prompt/steer，
   *  避免渲染层切走后再切回时并发投递与消息截断/文件还原互相踩踏。 */
  private readonly undoingSessions = new Set<string>();

  /** 远程控制 runtime 快照（sessionId → 引擎喂过的 models/thinking/modes 最新值）。
   *  主进程自留一份，RemoteService 在手机打开会话时据此水合 available 列表 ——
   *  否则引擎 init 早于远程启用的事件只存在于渲染层内存，手机端永远只见 current。 */
  private readonly runtimeSnaps = new Map<
    string,
    {
      models?: { current: string; available: string[] };
      thinking?: { current: string; available: string[]; model?: string };
      modes?: { current: PermissionMode; available: PermissionMode[]; planMode: boolean };
      commands?: SlashCommandInfo[];
    }
  >();

  /** 远程读取 runtime 快照；会话不存在返回 undefined（随删除清理）。 */
  remoteRuntimeSnapshot(sessionId: string):
    | {
        models?: { current: string; available: string[] };
        thinking?: { current: string; available: string[]; model?: string };
        modes?: { current: PermissionMode; available: PermissionMode[]; planMode: boolean };
        commands?: SlashCommandInfo[];
      }
    | undefined {
    if (!this.sessions.has(sessionId)) return undefined;
    return this.runtimeSnaps.get(sessionId);
  }

  /** 远程读取后台任务计数（bgAlive/bgPending）—— 与桌面 chatStore 的 bgPending
   *  同源（background.status 事件在此镜像，见 handleEngineEvent），手机端徽标/
   *  输入占位据此投影；会话不存在返回 undefined（随删除清理）。 */
  remoteBackgroundCounts(sessionId: string): { alive: number; pending: number } | undefined {
    const rec = this.sessions.get(sessionId);
    if (!rec) return undefined;
    return { alive: rec.bgAlive ?? 0, pending: rec.bgPending ?? 0 };
  }

  /** 跨引擎后台任务台账快照（`background.task.*` 的权威全量视图）。
   *  会话不存在返回 null（随删除清理）；会话存在但从未收到台账帧时懒建空台账
   *  并返回空快照 —— 冷启动/重连补拉与 `background.tasks` 事件同形，消费端
   *  无需区分「没收到事件」与「确实没有任务」。 */
  backgroundTasksSnapshot(sessionId: string): BackgroundTaskSnapshot | null {
    return this.bgTasksFor(sessionId)?.snapshot() ?? null;
  }

  /** 懒建会话级后台任务台账。emit 回调只走 `forward`（合批 + 远程旁路），
   *  **不**回灌 `onEngineEvent` —— 台账快照不是引擎事件，不应再进折叠/通知链。 */
  private bgTasksFor(sessionId: string): BackgroundTaskRegistry | undefined {
    const rec = this.sessions.get(sessionId);
    if (!rec) return undefined;
    if (!rec.bgTasks) {
      // 已关闭的会话不再建台账：close() 已 dispose，迟到的引擎帧不得把 rail
      // 复活。undo/重启路径会先把 status 改回 starting，故不影响重新开跑。
      if (rec.meta.status === 'closed') return undefined;
      rec.bgTasks = new BackgroundTaskRegistry(sessionId, (snapshot) => {
        this.forward(sessionId, { type: 'background.tasks', snapshot });
      });
    }
    return rec.bgTasks;
  }

  /** 远程摘要签名：驻留会话用 store rev（内存权威，快照有滞后）；未驻留用文件
   *  mtimeMs:size（淘汰必先快照 = 磁盘完整）。比整读+JSON.parse 便宜几个量级；
   *  文件不存在返回 '0'（空会话），读取异常返回 undefined（调用方按无签名处理）。 */
  messageStampForRemote(sessionId: string): string | undefined {
    if (this.messageStore.isResident(sessionId)) {
      return `r${this.messageStore.revOf(sessionId)}`;
    }
    try {
      const f = this.messagesFile(sessionId);
      if (!existsSync(f)) return '0';
      const st = statSync(f);
      return `${Math.floor(st.mtimeMs)}:${st.size}`;
    } catch {
      return undefined;
    }
  }

  private noteRuntimeSnap(
    sessionId: string,
    patch: Partial<NonNullable<ReturnType<SessionManager['remoteRuntimeSnapshot']>>>,
  ): void {
    const cur = this.runtimeSnaps.get(sessionId) ?? {};
    this.runtimeSnaps.set(sessionId, { ...cur, ...patch });
  }

  /** kimi KAP 目录（server 级共享缓存，见 `KapServerHost.fetchModelCatalog`）。
   *  远端目录水合**一次调用**同时取展示名与思考档位（手机端不持引擎目录）；
   *  桌面侧不经过这里 —— 它消费会话事件里的 `models.update.catalog` 载荷。 */
  kimiCatalog(): Promise<KimiCatalogModel[]> {
    return this.kapHost.fetchModelCatalog();
  }

  /** 引擎运行时目录 → 指定模型的思考档位值域与默认档（远程手机端选择器
   *  水合用）。opencode = /config/providers 的 reasoning variants 键名；
   *  dsh = session/modelCatalog 的 reasoning.efforts；omp = 模型目录 thinking[]
   *  （off/auto + 精细档，与桌面 effort.ts 的 omp 值域同口径）。目录拉取失败/模型
   *  无声明/引擎不适用 → undefined（手机端选择器保持隐藏）。 */
  async engineEffortsFor(engine: EngineId, modelId: string): Promise<{ efforts: string[]; defaultEffort?: string } | undefined> {
    if (!modelId) return undefined;
    try {
      if (engine === 'omp') {
        // omp（oh-my-pi RPC 壳）的 thinking[] 是模型相关的：切模型后必须按新模型
        // 水合，否则手机端只剩基础两档且下发 auto（引擎侧精细档丢失，与桌面所见即
        // 所得脱节）。
        const entry = (await fetchOmpCatalogCached()).models.find((m) => m.slug === modelId);
        if (entry?.reasoning === false) return undefined; // 非思考模型无档位面
        const efforts = entry?.efforts?.length ? [...OMP_BASE_EFFORTS, ...entry.efforts] : [...OMP_BASE_EFFORTS];
        return { efforts, defaultEffort: efforts[efforts.length - 1] };
      }
      if (engine === 'opencode') {
        const entry = (await this.opencodeHost.getCatalog(false)).models.find((m) => m.slug === modelId);
        return entry?.efforts?.length ? { efforts: entry.efforts, defaultEffort: entry.defaultEffort } : undefined;
      }
      if (engine === 'dsh') {
        const entry = (await this.dshCatalog.get(false)).models.find((m) => m.slug === modelId);
        return entry?.efforts?.length ? { efforts: entry.efforts, defaultEffort: entry.defaultEffort } : undefined;
      }
      if (engine === 'pi') {
        // Pi 目录只来自活会话（`get_available_models` → 进程级缓存）。缓存未就绪
        // 返回 undefined（手机端用静态超集兜底），不编造档位。
        return piEffortsForModel(modelId);
      }
    } catch {
      /* 目录不可得静默（引擎未装/未启用等）：与 codex/kimi 分支同口径 */
    }
    return undefined;
  }

  /** 历史图片转写结果缓存（sessionId → path → outcome）。
   *  引擎切换/fork 的种子序列化 + 模型切换补注共用：同一会话多次重建或
   *  多次补注不重复转写同一张图；随会话删除清理。undo 不再在事务内转写，
   *  下一条 prompt 的 buildHistoryImageNote 会走此缓存补注。内容变化由
   *  VisionService 侧按 mtime+size 指纹兜底（缓存键含文件指纹，变脸即失效），
   *  本层只做会话内引用去重。 */
  private readonly historyImages = new SharedHistoryImageCache();
  /** 已「以文本形式进入引擎侧会话」的图片路径（sessionId → Set<path>）：
   *  发送时被转写（prompt/steer/command）、种子转写（fork/切引擎）、补注
   *  转写三类来源统一登记 —— 补注只对「未以文本进过引擎」的历史图片生效，
   *  防重复转写/重复注入；随会话删除清理。 */
  private readonly textedImages = new Map<string, Set<string>>();

  /** 逐 token IPC 合批（P0）：每帧（16ms）最多一次 webContents.send，
   *  多会话并发时把 IPC 唤醒从 N×token 频率降到 ~60 次/秒。 */
  private batchQueue: EngineEventEnvelope[] = [];

  /** 远程控制事件旁路（docs/远程控制实施规格.md §4.6）：flushBatch 取出批次后、
   *  target 检查之前调用 —— 窗口 reload/托盘隐藏时远程仍能收到事件（审批不漏）。 */
  private engineEventTap?: (batch: EngineEventEnvelope[]) => void;

  /** 注册远程控制事件旁路回调（RemoteService；undefined = 取消）。 */
  setEngineEventTap(cb: ((batch: EngineEventEnvelope[]) => void) | undefined): void {
    this.engineEventTap = cb;
  }

  /** 会话是否有主进程来源的投递在途（cron/赛马/远端发送等 dispatching 计数 >0）。
   *  远程 session.send 的 busy 预检用，避免投递窗口内重复插入消息。 */
  isDispatching(sessionId: string): boolean {
    return (this.dispatchingCount.get(sessionId) ?? 0) > 0;
  }

  /** 会话是否正在执行「回退到某个提问」事务（undo-to-prompt）。 */
  isUndoing(sessionId: string): boolean {
    return this.undoingSessions.has(sessionId);
  }
  private batchTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly BATCH_WINDOW_MS = 16;

  /** 冷启动并发软限（P2）：同时 spawn+握手最多 2 个引擎（不限制已运行
   *  总数，赛马等并行场景只是排队逐个拉起，避免 N 个 CLI 同时冷启动
   *  抢 CPU/内存峰值）。 */
  private readonly MAX_CONCURRENT_SPAWNS = 2;
  private activeSpawns = 0;
  private spawnQueue: Array<() => void> = [];

  /** 空闲 adapter 常驻上限：用户浏览过的会话只保留最近 6 个引擎进程，
   *  更早的 idle 会话挂起（dispose adapter，但保留 engineSessionId + 磁盘
   *  消息）。下次发送/预热时懒唤醒并按原会话续接，上下文不丢。 */
  private readonly MAX_RESIDENT_ADAPTERS = 6;
  /** idle 超过该时长即使未超上限也挂起，避免整天不用的引擎白占内存。 */
  private readonly ADAPTER_IDLE_TTL_MS = 10 * 60 * 1000;
  /** 空闲扫描周期：低频兜底，正常路径由「adapter 就绪/会话回 idle」即时触发。 */
  private readonly ADAPTER_SWEEP_INTERVAL_MS = 30 * 1000;
  private idleAdapterSweep: ReturnType<typeof setInterval> | null = null;

  /** 在途用量检查点周期：纯闪退兜底（强杀最多丢最后一个间隔），低频且仅在
   *  快照值有变化时写盘。 */
  private readonly USAGE_CHECKPOINT_SWEEP_MS = 30 * 1000;
  private usageCheckpointSweep: ReturnType<typeof setInterval> | null = null;

  /** 消息文件异步写串行链（sessionId → promise）：保顺序、防并发覆盖。 */
  /** 会话消息的主进程权威存储（内存 + journal + 快照）：引擎事件在 forward() 里
   *  折叠落库，渲染层只是同一份折叠的展示侧、永不落盘——渲染层卡顿/崩溃不再
   *  影响数据安全（2026-09-20 渲染层冻结 33 分钟致磁盘停更事故的根治）。 */
  private readonly messageStore = new MessageStore(
    // 与 `metaFile` 同因：目录**构造期**捕获（此处是惰性闭包，首次调用发生在
    // 构造函数体之后，届时 `this.userDataDir` 已落定）。写成现取
    // `app.getPath('userData')` 会让迟到写落到别的用例目录 —— 本套件
    // `messageStore.test.ts` 的 `managers[]` + `flushMessageWrites()` 收尾
    // 正是为对抗这个形态（见该文件头注释的 A/B 撞车实录）。
    () => join(this.userDataDir, 'messages'),
    // 会话创建时刻经闭包从 sessions 现取（meta 已在构造期 loadPersistedMetas 落定）：
    // 它是「哪些行是 fork/换引擎继承来的」判据（见 `@shared/usageSummary`）。
    (messages, sessionId) => reconcileLoadedMessages(messages, this.sessions.get(sessionId)?.meta.createdAt, this.raceById),
    // 常驻预算淘汰的忙碌保护：在跑回合 / 在途投递 / 隔离区写操作 / 后台任务账本
    // 非零的会话绝不可被淘汰（淘汰是「先快照再摘表」，撞上在写的会话会丢数据）。
    // 宁可暂时超预算，也不许淘汰在跑会话。
    (sessionId) => this.isMessageResidentProtected(sessionId),
  );

  /** 会话消息常驻淘汰的保护判据（与 canSuspendAdapter 同源但更宽：已挂起 adapter
   *  的会话仍可能有在途写链，同样不许淘汰）。 */
  private isMessageResidentProtected(sessionId: string): boolean {
    const s = this.sessions.get(sessionId);
    if (!s) return false; // 已删会话：允许淘汰（写链自持引用，删表不影响在途落盘）
    if (s.adapter || s.starting) return true;
    if (s.meta.status === 'running' || s.meta.status === 'awaiting' || s.meta.status === 'starting') return true;
    if (this.dispatchingCount.has(sessionId)) return true;
    if (this.pendingDispatchAborts.has(sessionId)) return true;
    if (this.steerEcho.hasPending(sessionId)) return true;
    if (this.historyVisionSkips.has(sessionId)) return true;
    if (this.undoingSessions.has(sessionId)) return true;
    if (this.turnOpen.has(sessionId)) return true;
    if (this.worktreeOpsBusy.has(sessionId)) return true;
    if (this.seedInflight.has(sessionId)) return true;
    if (this.goalStatus.get(sessionId) && this.goalStatus.get(sessionId) !== 'complete') return true;
    if ((s.bgAlive ?? 0) > 0 || (s.bgPending ?? 0) > 0) return true;
    return false;
  }
  /** modes.update 折叠需要「事件生效前的 planMode」：meta 分支先更新会丢旧值，
   *  在该分支先 stash 到这里，foldCtxFor 消费后清除。 */
  private readonly foldPrevPlanMode = new Map<string, boolean>();
  /** 已删除会话的用量台账（删除时沉淀 turn_end 行，统计叠加 — 不受会话删除影响）。 */
  private readonly usageLedger: UsageLedger;
  /** 已回退回合的用量台账（undo 截断消息前沉淀，统计叠加 — 回退不缩水）。 */
  private readonly usageRollbackLedger: UsageLedger;
  /** 在途回合兜底台账（error/background 收尾终账、退出冲账、周期检查点）。
   *  渲染层对 error/background（无 showStats）不出 turn_end 统计行 —— 这三类
   *  已烧掉的 token 否则永不入账；聚合按 ${sessionId}:turn:${turnId} 去重补缺，
   *  消息文件正式行优先。 */
  private readonly usageCheckpointLedger: UsageLedger;
  /** 在途兜底记账：sessionId → 当前回合（引擎 / 模型 / 上次写入指纹）。
   *  turn.started 登记、turn.ended 收口；周期 sweep 与 disposeAll 冲账据此抓
   *  adapter 的 snapshotInFlightUsage 快照。 */
  private readonly inFlightTurn = new Map<
    string,
    { turnId: number; engine: EngineId; model: string; lastWritten?: { calls: number; input: number; output: number; cached: number } }
  >();
  /** 每会话最近一次 error 事件（turn.ended(error) 时作为重试判定输入）。 */
  private readonly turnError = new Map<string, TurnErrorEntry>();
  /** 每会话进行中的回合级自动重试。 */
  private readonly turnRetries = new Map<string, PendingTurnRetry>();
  /** 重试协调器自己发出的 prompt 标记（避免 prompt() 入口把重试当成新消息取消）。 */
  private readonly retryPromptMarkers = new Map<string, string>();
  /** sessions.json 异步写串行链。 */
  private metaWriteChain: Promise<void> = Promise.resolve();
  private persistMetasTimer: ReturnType<typeof setTimeout> | null = null;
  /** 本实例的数据目录（构造期取一次，与上方三个 UsageLedger 同源）。
   *
   *  为什么必须**构造期**取而不是写盘时现取：`persistMetas()` 是 200ms 防抖、
   *  `persistUsageRowCacheNow()` 更是 2s 防抖 —— 定时器回调里再 `app.getPath()`
   *  拿到的是**回调执行那一刻**的目录。生产里 `resolveUserDataDir()` 只在
   *  app ready 前 `setPath` 一次，二者恒等；但测试用可变的模块级 `state.dir`
   *  切目录，于是上一个管理器的迟到定时器会把**它的**会话表写进**下一个用例**的
   *  目录（实测：B 用例的 sessions.json 里只有 A 的会话 → 读回 undefined 断言失败；
   *  且 rename 落在 afterEach 删目录之后 → ENOENT 噪音）。这属「用例间经真实 FS
   *  串味」，与被测逻辑无关；构造期捕获让实例只写自己的目录，结构上不可能串味。 */
  private readonly userDataDir: string;
  /** 挂起（改子代理配置 / 空闲收口）后尚未死透的 dispose：下次 spawn 前串行等，
   *  防旧进程残留状态锁把新进程打崩（见 awaitAdapterDisposal）。 */
  private readonly adapterDisposals = new Map<string, Promise<void>>();
  /** 最近一次 usage.update 的 {used,size} 快照 —— 切模型即时同步窗口
   *  （syncContextWindowForModel）的数据源；会话删除时清理。 */
  private readonly lastUsageSnapshot = new Map<string, { used: number; size: number }>();
  /** usageSnapshotFor 的种子记忆化（键 = messageStampForRemote，见该方法注释）：
   *  没有它，手机端每次 session.digests 都会把全部可见会话的历史整份重读。
   *  **只存消息派生量 used**（`undefined` = 无 turn_end）：窗口 size 每次现算，
   *  因为它会被不改消息的路径独立改写（见 usageSnapshotFor 注释）。 */
  private readonly usageSeedCache = new Map<string, { stamp: string; used: number | undefined }>();
  /** 本回合带着种子发出、且**尚未判定**是否该保留它（见 promptInner 的种子存活标记）。
   *  由 onEngineEvent 的 turn.ended(error) 分支置位 → 清种子那一步据此跳过。 */
  private readonly seedPreserve = new Set<string>();
  /** 上面那轮的**失败判定结果**：turn.ended(error) 置入，promptInner 消费后即删。
   *  与 seedPreserve 分开的理由见 promptInner 的注释（不能拿「标记还在」当「失败了」）。 */
  private readonly seedErroredTurns = new Set<string>();
  /** 在途的补种 promise（键 = 会话 id）。**反应式降级**（adapter 发现 resume 目标缺失）
   *  触发补种时，窗口未知要异步解析目录（最长 2.5s）—— 而用户看到错误卡后往往**立刻**
   *  重发，那一发会落在补种完成之前 → 投出一条没有种子的裸消息（无声失忆）。
   *  promptInner 拼种子前 await 它，保证「说好要重播」的那一发真的带上了历史。 */
  private readonly seedInflight = new Map<string, Promise<unknown>>();
  /** 共享 server 引擎「改不了」不做缓存：归属随时可能翻转（用户先改设置、之后
   *  才开 kimi 会话触发 adopt；或外部实例被停掉后自有 server 接管），缓存会留下
   *  永不消散的假「未应用」/ 漏报。判据见 subagentApplyDegradedFor。 */

  constructor(
    private readonly settings: SettingsStore,
    private readonly opencodeHost: OpencodeServerHost,
    private readonly opencodeHub: OpencodeEventHub,
    private readonly kapHost: KapServerHost,
    private readonly dshHost: DshServerHost,
    private readonly dshCatalog: DshCatalogService,
    private readonly directUsage: DirectUsageRecorder,
  ) {
    this.userDataDir = app.getPath('userData');
    // 本轮计时的活跃态判定必须晚绑定：sessions 表与 dispatching 状态都在构造后填充。
    this.turnClock = new TurnClock({
      isActiveTurn: (sessionId) => {
        const s = this.sessions.get(sessionId);
        return !!s && (s.meta.status === 'running' || s.meta.status === 'awaiting' || this.isDispatching(sessionId));
      },
      now: () => Date.now(),
      newId: () => randomUUID(),
    });
    // 回执台账的 host 全部晚绑定：attach() 在构造之后才设置 target，forward 也
    // 会被测试替换（usageSeed/modelHeal/turnRetry 共 6 处 spy）。
    this.remoteQueueAck = new RemoteQueueAckTracker({
      isTargetUsable: () => !!this.target && !this.target.isDestroyed(),
      send: (sessionId, event) => this.forward(sessionId, event),
    });
    // steer 待回显台账的 host 全部晚绑定：sessions 表在构造后填充，forward 也
    // 会被测试替换；审计走注入回调，模块不持有 compatAudit 单例。
    this.steerEcho = new SteerEchoTracker({
      hasSession: (sessionId) => this.sessions.has(sessionId),
      engineOf: (sessionId) => this.sessions.get(sessionId)?.meta.engine,
      forward: (sessionId, event) => this.forward(sessionId, event),
      recordAudit: (engine, kind, detail, raw) => compatAudit.record(engine, kind, detail, raw),
    });
    this.usageLedger = new UsageLedger(join(this.userDataDir, 'usage-ledger.json'));
    this.usageRollbackLedger = new UsageLedger(join(this.userDataDir, 'usage-rollback-ledger.json'));
    this.usageCheckpointLedger = new UsageLedger(join(this.userDataDir, 'usage-checkpoint-ledger.json'));
    this.loadPersistedMetas();
    this.loadUsageRowCache();
    this.scheduleWarmupUsageRowCache();
    this.idleAdapterSweep = setInterval(() => {
      this.sweepIdleAdapters();
      // 常驻预算兜底（放在 sweepIdleAdapters 之外：它内部有 idle.length===0 早退，
      // 而绝大多数无 adapter 的会话恰恰不在 idle 里 —— 放里面等于永不执行）。
      // 用**收敛式**闸：读路径只淘汰干净会话后，脏会话全靠这里回收，而旧版
      // 每 tick 只淘汰 1 个 → 积压可停留数百 MB～GB（审核主要项 M1）。
      void this.messageStore.enforceResidentCapFully().catch(() => undefined);
    }, this.ADAPTER_SWEEP_INTERVAL_MS);
    this.idleAdapterSweep.unref?.();
    this.usageCheckpointSweep = setInterval(() => this.sweepUsageCheckpoints(), this.USAGE_CHECKPOINT_SWEEP_MS);
    this.usageCheckpointSweep.unref?.();
    // kimi 引擎原生信任桥（KAP REST）：trustService 统一卡口经此读写 kimi home
    // 的 workspace-trust 记录（ACP 每次新进程启动读同一记录，两个通道一并覆盖）。
    trustService.setKimiTrustBridge({
      check: (cwd) => this.kimiTrustCheck(cwd),
      confirm: (cwd) => this.kimiTrustConfirm(cwd),
    });
    this.sweepWorktreeWorkspaceEntities();
    // 影子 git 判拒/维护的 host 全部晚绑定：sessions 表在构造后填充，forward 也会
    // 被测试替换；userDataDir 现取，与旧实现 marker 路径语义一致。
    this.shadowGuard = new ShadowGitGuard({
      listSessions: () => [...this.sessions.values()].map((s) => ({ id: s.meta.id, cwd: s.meta.cwd })),
      forward: (sessionId, event) => this.forward(sessionId, event),
      sweepShadow: (liveRoots) => this.changes.sweepShadow(liveRoots),
      gcShadow: (root, keepSessionIds) => this.changes.gcShadow(root, keepSessionIds),
      userDataDir: () => app.getPath('userData'),
    });
    // 影子 git 容量闸门：阈值同步 + 判拒会话公告（防整盘 cwd 把 userData 所在盘塞满）。
    // settings 无订阅机制，阈值运行期改动最迟下次启动生效。
    this.changes.setLimits(this.settings.get().shadowGit);
    this.changes.onShadowRefused = (root, refusal) => this.shadowGuard.publishRefusal(root, refusal);
    this.changes.onShadowRecovered = (root) => this.shadowGuard.clearRefusal(root);
  }

  /** 生命周期策略唯一入口：按 raceId/sidechat 改变语义的判断一律经此，禁止内联散落。
   *  语义见 `@shared/sessionPolicy`；赛马业务（结果卡/家族写入/用量归并计算）不走这里。 */
  private policyOf(meta: Pick<SessionMeta, 'raceId' | 'sidechat'>): SessionPolicy {
    return sessionPolicyFor(meta);
  }

  /** 共享 server 引擎的全局子代理配置接线（组合根调用一次，早于任何 spawn）。
   *  host 每次 spawn/PATCH 现取配置，不持有「打开设置页那一刻」的旧快照。
   *  放在组合根而非构造函数：单测以 `{}` 桩替 host，构造期触达会崩。 */
  attachHostConfigProviders(): void {
    this.opencodeHost.setSubagentConfigProvider(() => this.opencodeSubagentConfig());
    this.kapHost.setSecondaryModelProvider(() => this.kimiSecondaryModelConfig(this.settings.get()));
    // kimi 复用外部实例 / 自有进程接管时立刻刷新「配置能否写入」的展示：
    // 「先改设置、后开 kimi 会话触发 adopt」这条时序原先会静默丢提示。
    // （守卫：单测以 {} 桩替 host，接线不触达即可。）
    if (typeof this.kapHost.onServerOwnershipChange === 'function') {
      this.kapHost.onServerOwnershipChange(() => this.notifySubagentApply('kimi'));
    }
  }

  /** 启动清扫：旧版本曾把隔离会话的 worktree 检出路径（userData/worktrees/...）
   *  持久化为工作区实体且只增不减。此类实体指向随合流销毁的临时检出，对用户
   *  无意义，按路径特征整体移除；绑定会话保留自己的 workspaceRoots 快照继续
   *  工作（同 workspaceRemove 语义）。 */
  private sweepWorktreeWorkspaceEntities(): void {
    const settings = this.settings.get();
    // 容错 ?? []：测试夹具与历史 settings.json 可能不带 workspaces 字段。
    const workspaces = settings.workspaces ?? [];
    if (workspaces.length === 0) return;
    const wtRoot = workspacePathKey(join(app.getPath('userData'), 'worktrees')) + '/';
    const kept = workspaces.filter((w) => !w.folders.some((f) => workspacePathKey(f).startsWith(wtRoot)));
    if (kept.length === workspaces.length) return;
    log.info('workspace', 'swept worktree-checkout workspace entities', { removed: workspaces.length - kept.length });
    this.settings.set({ workspaces: kept });
  }

  /** 启动期残留自动 stash 扫描（只读）：崩溃/强杀/断电若落在自动 stash 通道的
   *  push 与 apply 之间，用户未提交改动只在 stash 里、工作树已干净、且用户不会
   *  收到任何提示 —— 一个 `git stash clear` 即永久丢失。这里扫各隔离会话源仓库，
   *  对命中 marker 的残留条目落系统公告 + 通知中心（铃铛角标，不只藏会话流）+
   *  恢复指引（绝不自动 pop：可能误并进已变化的源目录）。 */
  async sweepStashResidues(): Promise<void> {
    const roots = [...this.sessions.values()]
      .flatMap((s) => (s.meta.worktree ? uniqueWorktreeEntries(s.meta.worktree).map((e) => e.repoRoot) : []))
      .filter((r): r is string => !!r);
    if (roots.length === 0) return;
    const residues = await worktreeService.stashResidues(roots).catch((err) => {
      log.warn('worktree', 'stash residue scan failed', undefined, err instanceof Error ? err : undefined);
      return null;
    });
    if (residues === null) return; // 扫描整体失败：已记日志（不误报为「无残留」）
    if (residues.length === 0) return;
    const total = residues.reduce((n, r) => n + r.entries.length, 0);
    const lines = residues.map((r) => `${r.repoRoot}: ${r.entries.map((e) => e.hash.slice(0, 12)).join(', ')}`).join('\n');
    const text = L(
      `⚠ 检测到 ${total} 条上次合流未完成的临时暂存（你的未提交改动仍完整保存在 git stash 中，未被丢弃）：\n${lines}\n请回电脑端在对应源目录执行 git stash pop 恢复。`,
      `⚠ Found ${total} leftover temporary stash(es) from an unfinished merge — your uncommitted changes are fully preserved in git stash and were NOT discarded:\n${lines}\nRun git stash pop in the corresponding source folder to restore.`,
    );
    // 公告落在与残留仓库真实相关的会话（而非任意一个隔离会话）。
    const residueRoots = new Set(residues.map((r) => r.repoRoot));
    const host = [...this.sessions.values()].find(
      (s) => s.meta.worktree && uniqueWorktreeEntries(s.meta.worktree).some((e) => residueRoots.has(e.repoRoot)),
    );
    if (host) {
      await this.appendSystemNote(host.meta.id, { kind: 'system', id: randomUUID(), turnId: -1, text, createdAt: Date.now() }).catch(() => undefined);
    }
    // 通知中心兜底（不只依赖用户恰好打开那个会话）：铃铛角标 + 失焦悬浮窗。
    notifyWithSession({ kind: 'error', title: L('未提交改动残留', 'Leftover uncommitted changes'), body: text, sessionId: host?.meta.id });
    log.warn('worktree', 'leftover auto-stash residues found on startup', { repos: residues.length, entries: total });
  }

  /** 启动期孤儿隔离检出扫描（契约 367，只读 + 通知中心点名，**绝不自动删**）：
   *  会话台账丢失 / 会话被删后，userData/worktrees 下的检出目录可能已无任何
   *  会话引用 —— 但任务分支仍保留在源仓库，内容未丢失。这里逐条点名（路径 +
   *  归属会话标题/ID，归属来自契约 365 的检出锚点文件）交用户处置。
   *  孤儿没有宿主会话，**不发系统公告进会话流**（塞进无关会话会误导）。 */
  async sweepOrphanedCheckouts(): Promise<void> {
    const referenced = [...this.sessions.values()].flatMap((s) => (s.meta.worktree ? uniqueWorktreeEntries(s.meta.worktree).map((e) => e.path) : []));
    const orphans = await worktreeService.findOrphanedCheckouts(referenced).catch((err) => {
      log.warn('worktree', 'orphan checkout sweep failed', undefined, err instanceof Error ? err : undefined);
      return null;
    });
    if (orphans === null) return; // 扫描整体失败：已记日志（不误报为「无孤儿」）
    if (orphans.length === 0) return;
    // 归属展示：锚点会话仍在台账 → 标题（更易认）；已随台账消失 → 会话 ID。
    const lines = orphans
      .map((o) => {
        if (!o.owner) return o.path;
        const ownerLabel = this.sessions.get(o.owner.sessionId)?.meta.title ?? o.owner.sessionId;
        return `${o.path}（${L('归属会话', 'owner session')}：${ownerLabel}）`;
      })
      .join('\n');
    const text = L(
      `检测到 ${orphans.length} 个已失联会话遗留的隔离检出目录（原始分支仍保留在源仓库，未丢失）：\n${lines}\n可在 设置 → Worktree 隔离 中查看与清理，确认无用后也可手动删除目录。`,
      `Found ${orphans.length} isolated checkout folder(s) left behind by lost sessions (their branches are still kept in the source repos — nothing was lost):\n${lines}\nReview and clean them up in Settings → Worktree isolation, or delete the folders manually once you confirm they are no longer needed.`,
    );
    // 通知中心（铃铛角标 + 失焦悬浮窗）；比 error 轻的 taskComplete 级 —— 内容未丢失。
    notifyWithSession({ kind: 'taskComplete', title: L('遗留隔离检出', 'Orphaned isolated checkouts'), body: text });
    log.warn('worktree', 'orphaned checkouts found on startup', { count: orphans.length });
  }

  // ---------------------------------------------------------- workspaceTrust（kimi 桥）

  private async kimiTrustApi<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const home = kimiHomeDir();
    const info = await this.kapHost.ensure(home);
    const res = await fetch(`${info.origin}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${info.token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const env = (await res.json()) as { code: number; msg?: string; data?: T };
    if (!res.ok || env.code !== 0) {
      throw new Error(`KAP ${method} ${path} → ${res.status}/${env.code}${env.msg ? ` ${env.msg}` : ''}`);
    }
    return env.data as T;
  }

  private async kimiTrustCheck(cwd: string): Promise<boolean | undefined> {
    const list = await this.kimiTrustApi<{ items?: Array<{ id: string; root: string }> }>('GET', '/workspaces');
    const key = dirKey(cwd);
    const hit = (list.items ?? []).find((w) => dirKey(w.root) === key);
    // 未注册过的目录不可能有信任记录；check 不做注册副作用
    if (!hit) return false;
    const t = await this.kimiTrustApi<{ trusted: boolean }>('GET', `/workspaces/${encodeURIComponent(hit.id)}/trust`);
    return !!t?.trusted;
  }

  private async kimiTrustConfirm(cwd: string): Promise<void> {
    const key = dirKey(cwd);
    const list = await this.kimiTrustApi<{ items?: Array<{ id: string; root: string }> }>('GET', '/workspaces');
    const hit = (list.items ?? []).find((w) => dirKey(w.root) === key);
    const id = hit?.id ?? (await this.kimiTrustApi<{ id: string }>('POST', '/workspaces', { root: cwd })).id;
    await this.kimiTrustApi('POST', `/workspaces/${encodeURIComponent(id)}/trust`);
  }

  /** Renderer webContents that receives engine events. */
  attach(target: WebContents): void {
    this.target = target;
  }

  /** browser use 工具服务提供方（可选；flag 开时由 index.ts 注入）。 */
  private browserTools: BrowserToolProvider | undefined;
  /** computer use 工具服务提供方（可选；flag 开时由 index.ts 注入）。 */
  private computerTools: ComputerToolProvider | undefined;
  /** 视觉 MCP 工具服务提供方（可选；settings.vision.enabled 开时由 index.ts 注入）。 */
  private visionTools: VisionToolProvider | undefined;
  /** 工具服务层审批应答拦截器（requestId 前缀 `browser:`/`computer:` 路由，不进引擎）。 */
  private permissionInterceptor: ((requestId: string, optionId?: string) => boolean) | undefined;

  setBrowserTools(provider: BrowserToolProvider | undefined): void {
    this.browserTools = provider;
  }

  setComputerTools(provider: ComputerToolProvider | undefined): void {
    this.computerTools = provider;
  }

  setVisionTools(provider: VisionToolProvider | undefined): void {
    this.visionTools = provider;
  }

  /** 按宿主会话查其发起的全部赛马的角色会话 id（sessionUsageCost 赛马归并用）。
   *  注入而非直接依赖 RaceManager —— 依赖方向是 RaceManager → SessionManager，
   *  反向直接引用会成环；index.ts 在两者都构造完成后装配。 */
  private raceRoleSessionsOf: (parentSessionId: string) => string[] = () => [];

  setRaceRoleSessionsResolver(resolver: (parentSessionId: string) => string[]): void {
    this.raceRoleSessionsOf = resolver;
  }

  /** 按 raceId 取赛马权威终局态（加载期收敛对齐赛马结果卡用）。
   *  与 {@link setRaceRoleSessionsResolver} 同因注入：依赖方向是
   *  RaceManager → SessionManager，反向直接引用会成环。惰性求值（每次收敛
   *  现调），RaceManager 侧是纯内存查表，无额外读盘。 */
  private raceById: (raceId: string) => RaceGroup | undefined = () => undefined;

  setRaceLookup(lookup: (raceId: string) => RaceGroup | undefined): void {
    this.raceById = lookup;
  }

  /** 该会话名下是否有**进行中**的赛马（宿主归档闸口用）。同因注入：
   *  依赖方向是 RaceManager → SessionManager，反向直接引用会成环。
   *  惰性求值（每次归档现调），RaceManager 侧是纯内存查表。 */
  private raceActiveForHost: (sessionId: string) => boolean = () => false;

  setRaceActiveResolver(resolver: (sessionId: string) => boolean): void {
    this.raceActiveForHost = resolver;
  }

  /** 视觉 MCP 匹配用的模型 ID：claude 引擎把别名槽位（sonnet/haiku 等）解析为
   *  实际模型名（ANTHROPIC_DEFAULT_*_MODEL）—— 名单按实际模型名精确匹配，
   *  不解析别名永远匹配不上；其余引擎原样返回。 */
  private visionModelId(engine: EngineId, modelId: string): string {
    return engine === 'claude' ? resolveClaudeActualModelId(modelId) : modelId;
  }

  /** 该引擎在视觉名单里配置的失败策略（无条目 = note）。 */
  private visionOnError(engine: EngineId): 'note' | 'block' {
    return this.settings.get().vision.targets.find((t) => t.engine === engine)?.onError ?? 'note';
  }

  /** 文档附件处理计划：nativeExtensions = 可直接走引擎原生通道的扩展名；
   *  forcedExtractExtensions = 引擎本可原生发送、但被用户配置/模型能力/
   *  失败负缓存判定为本地提取的扩展名 —— 这类附件提取后必须从附件列表
   *  移除，避免一边抽文本一边又把不支持的二进制原样塞给引擎。 */
  private documentPlan(s: LiveSession): {
    nativeExtensions: Set<string>;
    forcedExtractExtensions: Set<string>;
  } {
    const engineNative = s.adapter?.nativeDocumentExtensions;
    if (!engineNative?.size) return { nativeExtensions: new Set(), forcedExtractExtensions: new Set() };
    const nativeExtensions = resolveNativeDocumentExtensions({
      engine: s.meta.engine,
      modelId: s.meta.modelId || '',
      engineNativeExtensions: engineNative,
      modelDocumentExtensions: s.adapter?.modelDocumentExtensions?.(),
      settings: this.settings.get().documentAttachments,
    });
    const forcedExtractExtensions = new Set([...engineNative].filter((ext) => !nativeExtensions.has(ext)));
    return { nativeExtensions, forcedExtractExtensions };
  }

  /** 过滤掉「本可原生发送、但策略判定改本地提取」的文档附件。 */
  private withoutForcedExtractedDocuments(
    attachments: string[] | undefined,
    forcedExtractExtensions: ReadonlySet<string>,
  ): string[] | undefined {
    const rest = (attachments ?? []).filter((p) => !forcedExtractExtensions.has(documentExtension(p)));
    return rest.length ? rest : undefined;
  }

  /** 视觉转写发送等待上限兜底：超限解析为 fallback()（惰性 —— 降级文案/策略
   *  在触发时才计算；fallback 抛错（block 策略）转为 rejection 向上传播）。
   *  始终 race（不提前 return fallback）：p 已完成时立即取 p 的结果；
   *  ms<=0 时 setTimeout(0) 只给 p 一个微任务窗口，p 仍 pending 才降级。 */
  private withVisionDeadline<T>(sessionId: string, deadlineAt: number, p: Promise<T>, fallback: () => T, signal?: AbortSignal): Promise<T> {
    const ms = Math.max(0, deadlineAt - Date.now());
    let timer: ReturnType<typeof setTimeout> | undefined;
    const task = signal ? this.abortable(signal, p) : p;
    return Promise.race([
      task,
      new Promise<T>((resolve, reject) => {
        timer = setTimeout(() => {
          log.warn('vision', 'vision transcription deadline exceeded, degrading', { sessionId });
          try {
            resolve(fallback());
          } catch (err) {
            reject(err);
          }
        }, ms);
      }),
    ]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
  }

  /** 历史图片补注等待：用户点「跳过历史转写」只中止历史批，返回 undefined
   *  让 prompt 继续投递；总停止（promptSignal）或真实失败仍向上抛。 */
  private async withHistoryVisionDeadline(
    sessionId: string,
    deadlineAt: number,
    p: Promise<string | undefined>,
    promptSignal: AbortSignal,
    historySignal: AbortSignal,
    historySkipSignal: AbortSignal,
  ): Promise<string | undefined> {
    try {
      return await this.withVisionDeadline(sessionId, deadlineAt, p, () => undefined, historySignal);
    } catch (err) {
      if (historySkipSignal.aborted && !promptSignal.aborted) {
        log.info('vision', 'history image transcription skipped by user', { sessionId });
        return undefined;
      }
      throw err;
    }
  }

  /** 视觉转写进度跟踪器：当条消息图片与历史补注图片两批合计，经
   *  vision.progress 事件推给渲染层做状态提示（用户知情）。close() 幂等；
   *  关闭后忽略迟到 tick（deadline 降级后后台转写仍可能陆续完成）。
   *  delta(batchId) 是流式转写文本通道：上报第 N 张图已累计的完整快照，
   *  150ms 节流（前沿 + 尾沿），图序跨批全局化（batch 基值 = 先登记各批
   *  total 之和）；文本正文只进瞬态事件，不落盘不进日志。 */
  private visionProgressTracker(sessionId: string): {
    track: (batchId: string) => (done: number, total: number) => void;
    delta: (batchId: string) => (imageIndex: number, text: string) => void;
    skip: (batchId: string) => void;
    close: () => void;
  } {
    const batches = new Map<string, { done: number; total: number }>();
    const skipped = new Set<string>();
    let open = false;
    let closed = false;
    let lastDeltaFlush = 0;
    let pendingDelta: { imageIndex: number; text: string } | null = null;
    let deltaTimer: ReturnType<typeof setTimeout> | undefined;
    const snapshot = (): {
      done: number;
      total: number;
      currentDone: number;
      currentTotal: number;
      historyDone: number;
      historyTotal: number;
    } => {
      const cur = batches.get('current');
      const hist = batches.get('history');
      return {
        done: (cur?.done ?? 0) + (hist?.done ?? 0),
        total: (cur?.total ?? 0) + (hist?.total ?? 0),
        currentDone: cur?.done ?? 0,
        currentTotal: cur?.total ?? 0,
        historyDone: hist?.done ?? 0,
        historyTotal: hist?.total ?? 0,
      };
    };
    const forwardProgress = (extra?: { imageIndex?: number; text?: string }): void => {
      if (closed || !open) return;
      this.forward(sessionId, {
        type: 'vision.progress',
        active: true,
        ...snapshot(),
        ...(extra ?? {}),
      });
    };
    const batchBase = (batchId: string): number => {
      let base = 0;
      for (const [id, b] of batches) {
        if (id === batchId) break;
        base += b.total;
      }
      return base;
    };
    const flushDelta = (): void => {
      deltaTimer = undefined;
      if (!pendingDelta) return;
      const extra = pendingDelta;
      pendingDelta = null;
      if (closed || !open) return;
      lastDeltaFlush = Date.now();
      forwardProgress({ imageIndex: extra.imageIndex, text: extra.text });
    };
    return {
      track: (batchId) => (done, total) => {
        if (closed || total <= 0 || skipped.has(batchId)) return;
        batches.set(batchId, { done, total });
        open = true;
        forwardProgress();
      },
      delta: (batchId) => (imageIndex, text) => {
        if (closed || !open || !text || skipped.has(batchId)) return;
        pendingDelta = { imageIndex: batchBase(batchId) + imageIndex, text };
        const elapsed = Date.now() - lastDeltaFlush;
        if (elapsed >= 150) flushDelta();
        else if (!deltaTimer) deltaTimer = setTimeout(flushDelta, 150 - elapsed);
      },
      skip: (batchId) => {
        if (closed) return;
        skipped.add(batchId);
        const had = batches.delete(batchId);
        if (!had) return;
        if (batches.size === 0) {
          open = false;
          pendingDelta = null;
          if (deltaTimer) {
            clearTimeout(deltaTimer);
            deltaTimer = undefined;
          }
          this.forward(sessionId, { type: 'vision.progress', active: false, done: 0, total: 0 });
          return;
        }
        forwardProgress();
      },
      close: () => {
        closed = true;
        if (deltaTimer) {
          clearTimeout(deltaTimer);
          deltaTimer = undefined;
        }
        pendingDelta = null;
        if (open) this.forward(sessionId, { type: 'vision.progress', active: false, done: 0, total: 0 });
      },
    };
  }

  /** 转写结果的用户可见留痕（用户知情）：deadline 降级 / 部分失败都在会话里
   *  落一条 system 公告 —— 用户消息气泡仍显示原图，不提示的话用户无从得知
   *  模型实际没收到图片内容。 */
  private announceVisionOutcome(sessionId: string, vt: VisionTranscribeResult | null): void {
    if (!vt) return;
    if (vt.degraded) {
      this.forward(sessionId, {
        type: 'system.notice',
        turnId: -1,
        text: L(
          `⚠ 视觉转写超过发送等待上限，${vt.failed} 张图片未携带内容（正文已附注）。可在设置 → 视觉 MCP 调大「发送等待上限」。`,
          `⚠ Vision transcription exceeded the send deadline — ${vt.failed} image(s) sent without content (noted inline). Raise the send deadline in Settings → Vision MCP.`,
        ),
      });
    } else if (vt.failed > 0) {
      this.forward(sessionId, {
        type: 'system.notice',
        turnId: -1,
        text: L(
          `⚠ ${vt.failed} 张图片转写失败，失败图片未携带内容（正文已附注原因）。`,
          `⚠ ${vt.failed} image(s) failed transcription and were sent without content (reason noted inline).`,
        ),
      });
    }
  }

  // -------------------------------------------------- 历史图片转写助手

  /** 转写会话历史里的图片附件（供 serializeHistory 种子增强 + 模型切换补注
   *  共用）：命中配置才转写（不命中返回空 map，种子维持旧行为零网络）；
   *  结果按会话缓存（path → outcome），重复重建不重复消费视觉配额。 */
  private async transcribeHistoryImagesFor(
    sessionId: string,
    engine: EngineId,
    modelId: string,
    history: UnifiedMessage[],
    onProgress?: (done: number, total: number) => void,
    onDelta?: (imageIndex: number, accumulated: string) => void,
    signal?: AbortSignal,
  ): Promise<Map<string, HistoryImageOutcome>> {
    const cfg = this.settings.get().vision;
    if (!cfg.enabled || !this.visionTools) return new Map();
    const visionTools = this.visionTools;
    const paths = collectImagePaths(history);
    if (!paths.length) return new Map();
    return this.historyImages.resolve(sessionId, paths, (missing) =>
      transcribeHistoryImages(cfg, engine, modelId, missing, visionTools, onProgress, onDelta, signal),
    );
  }

  /**
   * 模型切换 / 续接后的历史图片补注：当前引擎+模型命中纯文本名单，而历史
   * 里存在「未以文本进过引擎侧」的图片（当初多模态模型直发的原图 / 视觉
   * 开关关闭期发的原图 / 重启后 textedImages 失忆）—— 引擎侧历史无法改写
   * （同一 engineSessionId 回放原始图片 part），把这些图片批量转写为文字
   * 描述，作为一次性前缀注入下一条 prompt，让纯文本模型能读到历史图片。
   * 转写成功即登记 textedImages —— 该图从此在引擎侧有文本，不再重复补注；
   * 失败不登记（下次 prompt 自然重试，vision 瞬时故障自愈）。
   * 返回注入文本；无图/未命中/无待补图片/全部已转写 → undefined。
   */
  private async buildHistoryImageNote(
    sessionId: string,
    excludePaths?: readonly string[],
    onProgress?: (done: number, total: number) => void,
    onDelta?: (imageIndex: number, accumulated: string) => void,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const s = this.sessions.get(sessionId);
    if (!s) return undefined;
    // 空 modelId 不拦（空名单 = 不生效；名单非空时空串模型也永不命中 matchVisionModel；
    // 命中判定交给 transcribeHistoryImages 内部 isVisionTarget 统一处理）。
    const history = this.getMessages(sessionId);
    const excludeSet = excludePaths?.length ? new Set(excludePaths) : undefined;
    const paths = collectImagePaths(history).filter((p) => !this.textedImages.get(sessionId)?.has(p) && !excludeSet?.has(p));
    if (!paths.length) return undefined;
    const descs = await this.transcribeHistoryImagesFor(sessionId, s.meta.engine, this.visionModelId(s.meta.engine, s.meta.modelId), history, onProgress, onDelta, signal);
    const blocks: string[] = [];
    const done: string[] = [];
    for (const p of paths) {
      const d = descs.get(p);
      if (!d) continue;
      const name = p.split(/[\\/]/).pop() || p;
      if (d.ok) {
        blocks.push(`【图片 ${blocks.length + 1}（${name}）】\n${d.text ?? ''}`);
        done.push(p);
      } else {
        blocks.push(`【图片 ${blocks.length + 1}（${name}，转写失败）】${d.error ?? '未知错误'}`);
      }
    }
    if (!blocks.length) return undefined;
    if (done.length) {
      const set = this.textedImages.get(sessionId) ?? new Set<string>();
      for (const p of done) set.add(p);
      this.textedImages.set(sessionId, set);
    }
    return [
      '【历史图片转写】以下为本会话历史消息中曾附带的图片内容（已由视觉模型转写为文字；',
      '这些图片未随本条消息重新发送，供你了解历史上下文用）：',
      ...blocks,
    ].join('\n');
  }

  setPermissionInterceptor(fn: ((requestId: string, optionId?: string) => boolean) | undefined): void {
    this.permissionInterceptor = fn;
  }

  /** 全量会话列表（含 sidechat/赛马角色会话）。按家族时间戳降序：子分支的活动
   *  在排序期冒泡到根（computeFamilyTimestamps，宇宙取全量会话），父级自身
   *  updatedAt 保持真实 —— 展示时间与排序解耦。 */
  list(): SessionMeta[] {
    const metas = [...this.sessions.values()].map((s) => s.meta);
    const familyTimes = computeFamilyTimestamps(metas);
    return metas.sort((a, b) => (familyTimes.get(b.id) ?? b.updatedAt) - (familyTimes.get(a.id) ?? a.updatedAt));
  }

  /** 广播口径的会话列表（剥掉 contextSeed；落盘不受影响 —— 见
   *  projectMetasForBroadcast 里「为什么只剥广播不剥落盘」）。 */
  listForBroadcast(): SessionMeta[] {
    return projectMetasForBroadcast(this.list());
  }

  /** 切引擎交接的瞬时回执（只读；缺席 = undefined，调用方回落自身推算）。
   *  返回浅拷贝，防调用方改到内部台账。 */
  handoverReceipt(sessionId: string): EngineHandoverReceipt | undefined {
    const r = this.handoverReceipts.get(sessionId);
    return r ? { ...r } : undefined;
  }

  /** 快照保留期结束或赛事清理时释放跨角色共享的图片转写缓存。 */
  releaseRaceContext(raceId: string): void {
    this.historyImages.delete(`race:${raceId}`);
  }

  /** 赛马完整历史的交接准备：复用切引擎的窗口与 codec 流程，不创建额外交付会话。 */
  async prepareRaceContextHandover(
    snapshot: import('@shared/raceContext').RaceContextSnapshot,
    engine: EngineId,
    modelId: string,
    cwd: string,
    agentPreset?: string,
  ): Promise<import('@shared/raceContext').RaceSessionHandover> {
    // 赛马角色的交接与 fork/切引擎同一缺口：宿主历史里的 PDF 不能只带路径。
    // 赛马的原生档只接文件级 codec（无文档文件块），故一律本地提取文本。
    const prepared = await prepareHandoverDocuments(snapshot.messages, new Set());
    const preparedSnapshot = prepared.messages === snapshot.messages
      ? snapshot
      : { ...snapshot, messages: prepared.messages };
    const plan = await prepareRaceHandover(preparedSnapshot, engine, modelId, cwd, agentPreset, {
      resolveWindow: (target, model) => this.forkWindowFor(target, model),
      isVisionBridged: (target, model) => isVisionTarget(this.settings.get().vision, target, this.visionModelId(target, model)),
      transcribe: (key, target, model, messages) => this.transcribeHistoryImagesFor(key, target, this.visionModelId(target, model), messages),
      encodeNative: (codec, dir, model, history, preset) => this.nativeHandover(codec, dir, model, history, preset),
    });
    // **落库/UI 用原始快照**：提取正文只该进 seed / 原生产物（`plan.handover`）。
    // 若把 prepared 消息落库，会有两处后果：
    //   ① 角色会话的用户气泡里出现一整段 `【附件 N…】` 提取正文（UI 污染）；
    //   ② 协议级目标（opencode 的 native-pending）注入时从库里读回这份已富化消息，
    //      attachments 仍在 → 再提取一遍，同一段内容在引擎历史里出现两次。
    return plan.messages === snapshot.messages ? plan : { ...plan, messages: snapshot.messages };
  }

  async create(req: SessionCreateRequest): Promise<SessionMeta> {
    return this.createInner(req);
  }

  /** 主进程赛马角色专用：快照不进入 SessionCreateRequest/IPC，渲染层无法伪造历史。 */
  async createRaceRole(req: SessionCreateRequest, snapshot?: import('@shared/raceContext').RaceContextSnapshot): Promise<SessionMeta> {
    return this.createInner(req, snapshot);
  }

  private async createInner(req: SessionCreateRequest, contextSnapshot?: import('@shared/raceContext').RaceContextSnapshot): Promise<SessionMeta> {
    const id = randomUUID();
    const settings = this.settings.get();
    const workspace = req.workspaceId ? settings.workspaces.find((w) => w.id === req.workspaceId) : undefined;
    // Workspace sessions run in the first root. Extra roots reach engines
    // through two channels: a one-shot context prefix (认知，所有引擎) +
    // per-engine native 硬放行 (claude --add-dir / codex writable_roots /
    // omp --add-dir / opencode 会话级权限预放行；kimi acp 无任何原生
    // 通道 — 已验证 CLI/ACP 均不收多根参数，仅剩提示注入).
    // 路径表示归一（正反斜杠 / 尾斜杠）：cwd 是项目分组键（project.list、
    // 桌面侧栏、手机端会话列表）的字符串来源，表示差异会拆出两个同名分组。
    const cwd = normalizeWorkspacePath(workspace?.folders[0] ?? req.cwd ?? '');
    // workspaceTrust 卡口：引擎进程/会话创建前。未信任抛 UntrustedWorkspaceError，
    // 渲染层识别前缀弹确认框（chat 会话 cwd='' 不进此门；antigravity 由
    // trustService 豁免）。
    if (cwd && !(await trustService.isTrusted(req.engine, cwd)).trusted) {
      // 设置开启自动信任：静默落信任（含引擎原生传播），不打断流程。
      if (settings.workspaceAutoTrust) await trustService.confirm(req.engine, cwd);
      else throw new UntrustedWorkspaceError(req.engine, cwd);
    }
    // 隔离 worktree：信任门之后（源目录已信任）、meta 落盘之前。
    // 创建失败抛类型化错误 —— 会话不建、已建检出回滚、不留空目录。
    // chat 模式（cwd=''）不进入；cwd/workspaceRoots 随后映射为 worktree 路径。
    // new = 从源检出 HEAD 建任务分支（混合工作区部分隔离：非 git 目录直通）。
    let worktreeMeta: SessionWorktree | undefined;
    let worktreeWarnings: string[] = [];
    let effectiveCwd = cwd;
    let effectiveRoots = workspace ? [...workspace.folders] : cwd ? [cwd] : undefined;
    if (req.worktree?.mode === 'new' && cwd) {
      const created = await worktreeService.create(workspace ? workspace.folders : [cwd], req.engine);
      worktreeMeta = created.worktree;
      worktreeWarnings = created.warnings;
      effectiveCwd = mapRootToWorktree(created.worktree, cwd);
      effectiveRoots = effectiveRoots?.map((r) => mapRootToWorktree(created.worktree, r));
      // 归属锚点（契约 365）：台账丢失后磁盘检出可反查会话；best-effort 不阻断创建。
      await worktreeService.markOwnership(worktreeMeta, { sessionId: id, engine: req.engine }).catch((err) => {
        log.warn('worktree', 'ownership mark failed on create', { sessionId: id }, err instanceof Error ? err : undefined);
      });
    }
    const modelId = req.modelId ?? settings.engineDefaults?.[req.engine]?.modelId ?? (req.engine === 'antigravity' ? settings.antigravityDefaultModel : '') ?? '';
    const agentPreset = req.engine === 'dsh' ? (req.agentPreset || settings.engineDefaults?.dsh?.agentPreset || undefined) : undefined;
    const sessionCwd = effectiveCwd || this.makeScratchDir(id);
    // 赛马快照必须在最终 cwd/model 就位后才编码：chat 的 scratch 路径与引擎默认模型
    // 只有这里才知道，提前在 RaceManager 准备会让原生会话头与实际运行参数分叉。
    const handover = contextSnapshot
      ? await this.prepareRaceContextHandover(contextSnapshot, req.engine, modelId, sessionCwd, agentPreset)
      : undefined;
    const initialContextSeed = buildInitialContextSeed(
      workspace ? { name: workspace.name, folders: effectiveRoots ?? workspace.folders } : undefined,
      settings.engineDefaults,
      req.engine,
    );
    const meta: SessionMeta = {
      id,
      engine: req.engine,
      title: req.title ?? L('新会话', 'New chat'),
      cwd: sessionCwd,
      chatMode: cwd ? 'work' : 'chat',
      workspaceId: workspace?.id,
      // 会话级目录快照：工作区会话初始 = 实体定义；普通项目 = [cwd]。
      // worktree 会话 = 映射后的隔离检出路径（源目录身份在 meta.worktree）。
      workspaceRoots: effectiveRoots,
      worktree: worktreeMeta,
      raceId: req.raceId,
      // 赛马角色会话的宿主挂接：角色会话在数据上仍是独立会话（引擎/模型/
      // 权限各自独立），但它是宿主对话的**家族成员** —— 宿主行的排序靠
      // 排序期家族时间戳冒泡带动（computeFamilyTimestamps，宇宙取全量会话）。
      // 不写这一环，赛马跑得再久宿主对话的 updatedAt 也不动，按更新时间
      // 排序时用户根本找不到自己刚发起的赛马（2026-09-25 用户实证）。
      // 注意：只挂 family 关系，绝不物理改写宿主 updatedAt（红线见契约 22）。
      parentId: req.raceId ? req.parentSessionId : undefined,
      // 初始 contextSeed：多根工作区提示 +（仅无真 system 注入面的引擎）每引擎
      // 系统提示词降级前缀。claude/omp/codex 有真注入面（buildAdapter 里走
      // --append-system-prompt / developer_instructions），这里不重复塞。
      // 系统提示词置最前（权重最高）；首条用户消息注入后即清空。
      // worktree 会话必须喂映射后的隔离路径——否则 AI 会看到源目录路径并
      // 可能直接读写源目录，隔离形同虚设。
      ...raceHandoverMetaFields(handover, initialContextSeed, req.engine),
      // 新会话默认模型优先级：请求显式指定 → 本程序每引擎默认 → antigravity
      // 旧字段回退 → 空（引擎自身配置默认）。历史会话不经过 create，不受影响。
      modelId,
      // 思考深度同 modelId 回退链：请求显式指定 → 设置里每引擎默认思考深度。
      // 桌面渲染层建会话时已自行注入（chatStore.createSession），这里兜底的是
      // 不经渲染层的远端路径（手机 session.create）——否则 opencode 这类只在
      // prompt 期收 effort 的引擎会一直「跟随默认」跑引擎侧档位。
      // antigravity 冻结：远端行为保持现状，不套用该兜底。
      effort: req.effort || (req.engine === 'antigravity' ? undefined : settings.engineDefaults?.[req.engine]?.effort) || undefined,
      // antigravity headless 无法交互式审批 → 默认自动放行（否则工作区外读写/shell 均被软拒）。
      // 其余引擎的候选档必须经权限能力真源收敛：全局 defaultPermissionMode=auto/yolo
      // 时，Pi（无权限面）只能是 default，否则 adapter 启动前会投影出不可用的档。
      permissionMode: normalizePermissionMode(
        req.engine,
        req.permissionMode ?? (req.engine === 'antigravity' ? 'auto' : settings.defaultPermissionMode),
      ),
      // dsh 会话按 preset 分档：minimal 未挂载 plan-mode，恒不进 Plan；
      // 其余档位尊重请求/全局默认的 Plan 开关（dsh 的 /plan 通道已接通，见
      // DshAdapter.setPlanMode）。非 dsh 引擎按矩阵判定。
      planMode: planModeSupported(req.engine, agentPreset)
        ? (req.planMode ?? settings.defaultPlanMode)
        : false,
      // dsh agent preset 回退链（同 modelId/effort 口径）：请求显式 → 每引擎默认
      // → undefined（由 dsh 侧 roster 默认兜底）。**不硬编码 'standard'** —— 否则
      // dsh 改默认时本程序会钉死旧值。非 dsh 引擎恒 undefined。
      agentPreset,
      status: 'starting',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      pinned: false,
      locked: false,
    };
    this.sessions.set(id, { meta, adapter: undefined, adapterLastUsedAt: Date.now(), bgAlive: 0, bgPending: 0 });
    // 文本交接已把成功转写注入 contextSeed；首条任务不得再为同一批历史图片转写一次。
    if (handover?.textedImages?.length) this.textedImages.set(id, new Set(handover.textedImages));
    this.persistMetas();
    log.info('session', 'session created', {
      sessionId: id,
      engine: meta.engine,
      chatMode: meta.chatMode,
      cwd: meta.cwd,
      workspaceId: meta.workspaceId,
      raceId: meta.raceId,
      worktree: meta.worktree?.branch,
      modelId: meta.modelId || undefined,
      effort: meta.effort,
      permissionMode: meta.permissionMode,
    });
    // G9 提示落首条系统消息：子模块/嵌套仓库内容未随隔离检出包含。
    if (worktreeWarnings.length > 0) {
      const note: UnifiedMessage = {
        kind: 'system',
        id: randomUUID(),
        turnId: -1,
        text: worktreeWarnings.map((w) => `⚠ ${w}`).join('\n'),
        createdAt: Date.now(),
      };
      await this.saveMessages(id, [note]);
    }

    // 不等引擎起完 — 立刻返回 meta 让 UI 秒跳新会话，进程后台启动，
    // 状态由 session.status 事件推进（starting → idle / error）。
    const live = this.sessions.get(id)!;
    if (handover) await this.saveMessages(id, handover.messages);
    void this.trackStarting(live, this.startRuntime(live)).catch(() => undefined);
    return meta;
  }

  /** prompt 投递在途计数（同会话可能并发：cron 与用户同时发送等）——
   *  0↔1 跳变时才推事件，防并发路数互相提前清除。 */
  private readonly dispatchingCount = new Map<string, number>();

  /** worktree 写操作（合流/迁移）占用中的会话——执行期 prompt/steer 拒绝、
   *  cron 视忙排队、共享同一检出的其它会话写操作与提问同拒。防止 AI 回合
   *  在检出里写文件撞上 cleanup 强删（未提交工作丢失），及双端同时触发的
   *  重入（双重 cleanup/双重热重启）。 */
  private readonly worktreeOpsBusy = new Set<string>();

  /** 尚未真正交到引擎的投递取消控制器（sessionId → controllers）。
   *  prompt 的视觉转写/引擎启动/斜杠路由展开、steer 的视觉转写都属于
   *  「投递在途」——用户点输入框中止时这些阶段没有引擎回合可 interrupt
   * （或 interrupt 波及不到转写本身），必须由本表直接叫停；
   *  一旦内容已发给 adapter（markPromptDispatched / steer 出口）即摘除，
   *  交回 adapter.cancel 的回合中断路径。 */
  private readonly pendingDispatchAborts = new Map<string, Set<AbortController>>();

  /** 历史图片补注的独立取消控制器（sessionId → controllers）。
   *  与 prompt 总停止分离：用户可只跳过历史图片转写，本次附件转写与
   *  后续 prompt 投递照常继续。 */
  private readonly historyVisionSkips = new Map<string, Set<AbortController>>();

  /** 用户中止待盖章账本（sessionId）：cancel() 真正把中断发给 adapter 时记账，
   *  该回合的 turn.ended 到达时统一打 userStopped 标记并消账。引擎未必把中止
   *  收尾映射为 cancelled/interrupted（claude 在异步子代理挂起窗/注入回合被
   *  interrupt 会按 end_turn/background 收尾），且手机端 RPC 中止不进渲染层
   *  stopRequested 账本 —— 队列扣留必须以本盖章为准。turn.started 清陈旧账
   * （空窗停止/回合已自然结束才记账的竞态），防误伤后续正常回合。 */
  private readonly userStopPending = new Set<string>();

  private dispatchingBegin(sessionId: string): void {
    const n = (this.dispatchingCount.get(sessionId) ?? 0) + 1;
    this.dispatchingCount.set(sessionId, n);
    // 本轮计时：投递在途即开表（与渲染层 stampTurnStart 的 sending/dispatching
    // 分支同口径）——用户发出后手机端立刻能看到时长在走，而不是等引擎回 running。
    this.stampTurnClock(sessionId);
    if (n === 1) this.forward(sessionId, { type: 'session.dispatching', active: true });
  }

  private dispatchingEnd(sessionId: string): void {
    const n = (this.dispatchingCount.get(sessionId) ?? 0) - 1;
    if (n <= 0) {
      this.dispatchingCount.delete(sessionId);
      this.forward(sessionId, { type: 'session.dispatching', active: false });
      // 投递收口而引擎仍未回运行态（启动失败/被中止的投递窗口）→ 计时一并收表；
      // 真在跑的回合由 status 分支兜住（running/awaiting 时起点已盖过，此处不清）。
      const s = this.sessions.get(sessionId);
      if (!s || (s.meta.status !== 'running' && s.meta.status !== 'awaiting')) this.clearTurnClock(sessionId);
    } else {
      this.dispatchingCount.set(sessionId, n);
    }
  }

  /** 在途投递的**判别元数据**（ctrl → 这条投递是谁）：`aborting pending
   *  dispatch(es)` 只记 count 时，排查「幽灵提问」只能靠 mark 时间戳反推是
   *  哪条消息被中止（2026-10-01 实测：判定窗口仅 617ms）。带上 userMessageId
   *  后，一次中止能直接点名到具体消息。 */
  private readonly pendingDispatchMeta = new Map<AbortController, { userMessageId?: string; kind: 'prompt' | 'steer' | 'goal' }>();

  private trackPendingDispatchAbort(sessionId: string, ctrl: AbortController, meta?: { userMessageId?: string; kind: 'prompt' | 'steer' | 'goal' }): void {
    let set = this.pendingDispatchAborts.get(sessionId);
    if (!set) {
      set = new Set();
      this.pendingDispatchAborts.set(sessionId, set);
    }
    set.add(ctrl);
    if (meta) this.pendingDispatchMeta.set(ctrl, meta);
  }

  private untrackPendingDispatchAbort(sessionId: string, ctrl: AbortController): void {
    this.pendingDispatchMeta.delete(ctrl);
    const set = this.pendingDispatchAborts.get(sessionId);
    if (!set) return;
    set.delete(ctrl);
    if (set.size === 0) this.pendingDispatchAborts.delete(sessionId);
  }

  /** 叫停该会话所有「尚未交到引擎」的投递（prompt/steer 的转写期）；
   *  返回是否确有在途投递。 */
  private abortPendingDispatches(sessionId: string): boolean {
    const set = this.pendingDispatchAborts.get(sessionId);
    if (!set?.size) return false;
    log.info('session', 'aborting pending dispatch(es)', {
      sessionId,
      count: set.size,
      // 被叫停的具体消息（判别幽灵气泡的关键：哪条、什么来源）。
      targets: [...set]
        .map((c) => this.pendingDispatchMeta.get(c))
        .filter((m): m is { userMessageId?: string; kind: 'prompt' | 'steer' | 'goal' } => !!m)
        .map((m) => ({ id: m.userMessageId, kind: m.kind })),
    });
    for (const ctrl of set) ctrl.abort();
    return true;
  }

  /** best-effort 提问 mark 快照：独立超时 + 会话删除/undo 后丢弃迟到结果。
   *  markPrompt 失败（影子 git 不可用）保持原语义：吞掉，不阻断 prompt。 */
  private markPromptBestEffort(
    sessionId: string,
    root: string,
    messageId: string,
    signal: AbortSignal,
    shareRunningTurn = false,
  ): Promise<void> {
    const deadline = new AbortController();
    const guard = AbortSignal.any([signal, deadline.signal]);
    const mark = this.changes
      .markPrompt(sessionId, root, messageId, {
        signal: guard,
        isMessageAlive: () => !this.retiredPromptMarks.get(sessionId)?.has(messageId),
        shareRunningTurn,
      })
      .catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        log.warn('changes', 'prompt mark snapshot timed out — undo for this question degrades to message-only', {
          sessionId,
          messageId,
          timeoutMs: this.MARK_PROMPT_TIMEOUT_MS,
        });
        deadline.abort();
        resolve();
      }, this.MARK_PROMPT_TIMEOUT_MS);
    });
    return Promise.race([mark, timeout]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
  }

  private trackHistoryVisionSkip(sessionId: string, ctrl: AbortController): void {
    let set = this.historyVisionSkips.get(sessionId);
    if (!set) {
      set = new Set();
      this.historyVisionSkips.set(sessionId, set);
    }
    set.add(ctrl);
  }

  private untrackHistoryVisionSkip(sessionId: string, ctrl: AbortController): void {
    const set = this.historyVisionSkips.get(sessionId);
    if (!set) return;
    set.delete(ctrl);
    if (set.size === 0) this.historyVisionSkips.delete(sessionId);
  }

  /** 仅跳过历史图片转写：本次附件转写继续，prompt 照常投递。
   *  无在途历史转写时静默幂等（按钮只会在有历史批时出现）。 */
  async skipHistoryVision(sessionId: string): Promise<void> {
    const set = this.historyVisionSkips.get(sessionId);
    if (!set?.size) return;
    log.info('vision', 'history image transcription skip requested', { sessionId, count: set.size });
    for (const ctrl of set) ctrl.abort();
  }

  /** 等待一个可中止的 promise：signal 一旦触发立即 reject，调用方据
   *  signal.aborted 识别为「用户停止」而非引擎/网络错误。 */
  private abortable<T>(signal: AbortSignal, p: Promise<T>): Promise<T> {
    if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'));
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => {
        reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      void p.then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  }

  // ---------------------------------------------------------- turn retry

  private retryEnabledFor(s: LiveSession): boolean {
    if (!this.settings.get().errorRetry.enabled) return false;
    if (!this.policyOf(s.meta).retryable) return false;
    if (s.meta.archived) return false;
    return true;
  }

  private emitRetryEvent(sessionId: string, event: EngineEvent): void {
    const meta = this.sessions.get(sessionId)?.meta;
    if (meta) this.maybeNotify(meta, event);
    this.emitLocal(sessionId, event);
    this.forward(sessionId, event);
  }

  /** 清掉定时器与登记态；emit=true 时同步一条 turn.retry.cancelled 给渲染层。 */
  private cancelTurnRetry(sessionId: string, reason: 'user-cancel' | 'superseded' | 'closed' | 'engine-resumed', emit = true): void {
    const retry = this.turnRetries.get(sessionId);
    if (!retry) return;
    if (retry.timer) clearTimeout(retry.timer);
    this.turnRetries.delete(sessionId);
    log.info('session', 'turn retry cancelled', { sessionId, retryId: retry.retryId, reason, attempt: retry.attempt });
    if (emit) {
      this.emitRetryEvent(sessionId, { type: 'turn.retry.cancelled', turnId: retry.failedTurnId, retryId: retry.retryId });
    }
  }

  /** 渲染层「取消自动重试」按钮：waiting 只清定时器；running 顺带中断当前重试回合。 */
  cancelAutoRetry(sessionId: string): void {
    const retry = this.turnRetries.get(sessionId);
    if (!retry) {
      // 无客户端重试链：可能是引擎在自己 agent loop 内跑自动重试（omp），
      // 取消须走引擎通道（`abort_retry`）；无该能力或无在途重试时天然 no-op。
      const adapter = this.sessions.get(sessionId)?.adapter;
      if (adapter?.cancelEngineRetry) {
        void adapter.cancelEngineRetry().catch((err) => {
          log.warn('session', 'cancel engine auto-retry failed', { sessionId }, err);
        });
      }
      return;
    }
    const interruptRunning = retry.phase === 'running';
    this.cancelTurnRetry(sessionId, 'user-cancel');
    if (interruptRunning) {
      const adapter = this.sessions.get(sessionId)?.adapter;
      if (adapter) {
        void adapter.cancel().catch((err) => {
          log.warn('session', 'cancel running auto-retry turn failed', { sessionId }, err);
        });
      }
    }
  }

  private retrySettings(): AppSettings['errorRetry'] {
    return this.settings.get().errorRetry;
  }

  private takeTurnError(sessionId: string): TurnErrorEntry | undefined {
    const err = this.turnError.get(sessionId);
    if (err) this.turnError.delete(sessionId);
    return err;
  }

  private startTurnRetry(sessionId: string, failedTurnId: number, error: TurnErrorEntry): void {
    const cfg = this.retrySettings();
    const retryId = randomUUID();
    const retry: PendingTurnRetry = {
      retryId,
      failedTurnId,
      attempt: 1,
      // 产出点可收紧上限（如伪工具转录已污染上下文，只值得再试一次）；全局仍是天花板。
      maxAttempts: Math.max(1, Math.min(cfg.maxAttempts, error.retryMaxAttempts ?? cfg.maxAttempts)),
      phase: 'waiting',
      message: error.message,
      ...(error.retryText ? { retryText: error.retryText } : {}),
      ...(error.retryDisplayText ? { retryDisplayText: error.retryDisplayText } : {}),
    };
    this.turnRetries.set(sessionId, retry);
    const delayMs = retryDelayMs(retry.attempt, cfg.initialDelayMs, cfg.maxDelayMs, cfg.jitterRatio);
    const nextAt = Date.now() + delayMs;
    retry.timer = setTimeout(() => {
      if (this.turnRetries.get(sessionId)?.retryId === retryId) void this.fireTurnRetry(sessionId);
    }, delayMs);
    log.info('session', 'turn retry scheduled', {
      sessionId,
      retryId,
      failedTurnId,
      attempt: retry.attempt,
      maxAttempts: retry.maxAttempts,
      delayMs,
      message: error.message,
    });
    this.emitRetryEvent(sessionId, {
      type: 'turn.retry.scheduled',
      turnId: failedTurnId,
      retryId,
      attempt: retry.attempt,
      maxAttempts: retry.maxAttempts,
      delayMs,
      nextAt,
      message: error.message,
    });
  }

  /** 重试回合再次失败：耗尽则收尾，否则递增退避后调度下一次。 */
  private retryAttemptFailed(
    sessionId: string,
    error: {
      source: 'client' | 'engine' | 'provider';
      message: string;
      quotaExhausted?: boolean;
      retryText?: string;
      retryDisplayText?: string;
      retryMaxAttempts?: number;
    },
    retryable: boolean,
  ): void {
    const retry = this.turnRetries.get(sessionId);
    if (!retry) return;
    const exhausted = !retryable || retry.attempt >= retry.maxAttempts;
    if (exhausted) {
      const attempts = retry.attempt;
      const retryId = retry.retryId;
      const failedTurnId = retry.failedTurnId;
      if (retry.timer) clearTimeout(retry.timer);
      this.turnRetries.delete(sessionId);
      log.warn('session', 'turn retry exhausted', { sessionId, retryId, attempts, message: error.message });
      this.emitRetryEvent(sessionId, {
        type: 'turn.retry.exhausted',
        turnId: failedTurnId,
        retryId,
        attempts,
        message: error.message,
      });
      return;
    }
    const cfg = this.retrySettings();
    retry.attempt += 1;
    retry.phase = 'waiting';
    retry.activeTurnId = undefined;
    retry.message = error.message;
    // 后续失败若没带纠正提示，保留触发本链时的提示（不会把纠正文案洗成空）。
    if (error.retryText !== undefined) retry.retryText = error.retryText;
    if (error.retryDisplayText !== undefined) retry.retryDisplayText = error.retryDisplayText;
    if (error.retryMaxAttempts !== undefined) {
      retry.maxAttempts = Math.max(1, Math.min(retry.maxAttempts, error.retryMaxAttempts));
    }
    const delayMs = retryDelayMs(retry.attempt, cfg.initialDelayMs, cfg.maxDelayMs, cfg.jitterRatio);
    const nextAt = Date.now() + delayMs;
    if (retry.timer) clearTimeout(retry.timer);
    retry.timer = setTimeout(() => {
      if (this.turnRetries.get(sessionId)?.retryId === retry.retryId) void this.fireTurnRetry(sessionId);
    }, delayMs);
    log.info('session', 'turn retry scheduled after failed attempt', {
      sessionId,
      retryId: retry.retryId,
      attempt: retry.attempt,
      maxAttempts: retry.maxAttempts,
      delayMs,
      message: error.message,
    });
    this.emitRetryEvent(sessionId, {
      type: 'turn.retry.scheduled',
      turnId: retry.failedTurnId,
      retryId: retry.retryId,
      attempt: retry.attempt,
      maxAttempts: retry.maxAttempts,
      delayMs,
      nextAt,
      message: error.message,
    });
  }

  private async fireTurnRetry(sessionId: string): Promise<void> {
    const retry = this.turnRetries.get(sessionId);
    if (!retry || retry.phase !== 'waiting') return;
    const s = this.sessions.get(sessionId);
    if (!s) {
      this.cancelTurnRetry(sessionId, 'closed', false);
      return;
    }
    if (!this.policyOf(s.meta).retryable || s.meta.archived) {
      this.cancelTurnRetry(sessionId, 'superseded');
      return;
    }
    // 引擎自己先动起来了（goal/后台续跑/用户手动发送）→ 不抢跑，撤销本次重试。
    if (s.meta.status === 'running' || s.meta.status === 'starting' || s.meta.status === 'awaiting') {
      this.cancelTurnRetry(sessionId, 'engine-resumed');
      return;
    }
    retry.phase = 'running';
    retry.activeTurnId = undefined;
    this.emitRetryEvent(sessionId, {
      type: 'turn.retry.started',
      turnId: retry.failedTurnId,
      retryId: retry.retryId,
      attempt: retry.attempt,
    });
    const marker = retry.retryId;
    this.retryPromptMarkers.set(sessionId, marker);
    try {
      // 产出点可带纠正提示（如伪工具转录：重发「继续」只会重复犯错）。引擎收到的是
      // 完整指令；用户气泡用短标签，避免长指令污染可见消息（契约 297 的显示/投递分离）。
      const retryText = retry.retryText?.trim() || TURN_RETRY_TEXT;
      await this.prompt(
        sessionId,
        retryText,
        undefined,
        undefined,
        undefined,
        'auto',
        retry.retryDisplayText ? { displayText: retry.retryDisplayText } : undefined,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // 回合事件路径（turn.ended）已把重试链推进到下一步/耗尽/恢复，这里只是补漏。
      if (this.turnRetries.get(sessionId)?.retryId !== marker) return;
      if (msg.includes(AUTOMATED_PROMPT_BLOCKED) || msg.includes('superseded') || /cancel|interrupt/i.test(msg)) {
        this.cancelTurnRetry(sessionId, 'superseded');
        return;
      }
      const decision = classifyTurnError('client', msg, { quotaExhausted: false });
      this.retryAttemptFailed(
        sessionId,
        { source: 'client', message: msg },
        decision.retryable,
      );
    } finally {
      if (this.retryPromptMarkers.get(sessionId) === marker) this.retryPromptMarkers.delete(sessionId);
    }
  }

  /** turn.ended 到达时推进重试状态机；只补发 retry 事件，不拦截原事件。 */
  private handleTurnEndedRetry(sessionId: string, event: Extract<EngineEvent, { type: 'turn.ended' }>): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    // 用户中止的回合不进自动重试：cancel() 已清链，这里拦的是中止后引擎仍以
    // error 收尾（interrupt 与收尾竞态误判）而触发的新链起跑。
    if (event.userStopped === true) {
      if (event.stopReason !== 'error') this.turnError.delete(sessionId);
      this.cancelTurnRetry(sessionId, 'user-cancel');
      return;
    }
    if (!this.retryEnabledFor(s)) {
      if (event.stopReason !== 'error') this.turnError.delete(sessionId);
      return;
    }
    const pending = this.turnRetries.get(sessionId);
    if (event.stopReason !== 'error') this.turnError.delete(sessionId);
    if (event.stopReason === 'error') {
      const err = this.takeTurnError(sessionId) ?? {
        turnId: event.turnId,
        source: 'provider' as const,
        message: '',
      };
      const quota = event.quotaExhausted === true || err.quotaExhausted === true;
      if (quota) {
        this.cancelTurnRetry(sessionId, 'superseded', pending !== undefined);
        return;
      }
      const decision = classifyTurnError(err.source, err.message, {
        code: err.code,
        transient: err.transient,
        quotaExhausted: quota,
      });
      if (pending) {
        // waiting 阶段重试尚未派发，任何错误回合都与本链无关（引擎自发/后台
        // 回合），不推进该链；running 阶段只认本链认领过的回合。
        if (pending.phase === 'waiting') return;
        if (pending.activeTurnId !== undefined && pending.activeTurnId !== event.turnId) return;
        this.retryAttemptFailed(sessionId, err, decision.retryable);
      } else if (decision.retryable && event.backgroundPending !== true) {
        this.startTurnRetry(sessionId, event.turnId, err);
      }
      return;
    }
    if (!pending) return;
    // waiting 阶段重试尚未派发：到来的回合（引擎自发/后台）与本链无关，
    // 既不判 recovered 也不判 user-cancel，保持原状态等定时器点火。
    if (pending.phase === 'waiting') return;
    // 重试回合尚未真正 turn.started（dispatch 即失败的异常路径）时也接受收尾。
    if (pending.activeTurnId !== undefined && pending.activeTurnId !== event.turnId) return;
    if (event.stopReason === 'end_turn' || event.stopReason === 'background') {
      const retryId = pending.retryId;
      const failedTurnId = pending.failedTurnId;
      const attempts = pending.attempt;
      if (pending.timer) clearTimeout(pending.timer);
      this.turnRetries.delete(sessionId);
      log.info('session', 'turn retry recovered', { sessionId, retryId, attempts });
      this.emitRetryEvent(sessionId, { type: 'turn.retry.recovered', turnId: failedTurnId, retryId, attempts });
    } else if (event.stopReason === 'cancelled' || event.stopReason === 'interrupted') {
      this.cancelTurnRetry(sessionId, 'user-cancel');
    }
  }

  /** 投递在途事件包装：cron/赛马/回退重放等主进程来源的 prompt 没有渲染层
   *  sending 标记 —— 收到消息到真正下发引擎之间隔着引擎启动与视觉转写
   *（数十秒），期间会话状态一片死寂（用户实测「还以为没触发 agent」）。
   *  进入即置位、任何出口（成功下发/报错/提前 return）清除。
   *  ack='dispatch' 只让调用方在 markDispatched 提前返回；完整回合仍由原 continuation
   *  持有，dispatching 与 abort 台账也仍等它收尾，绝不随提前返回一起结算。 */
  async prompt(
    sessionId: string,
    text: string,
    attachments?: string[],
    effort?: string,
    userMessageId?: string,
    origin: PromptOrigin = 'user',
    /** 渲染层组装的完整用户消息字段（选区魔法贴/网页调试卡/赛马结果卡）——主进程据此把
     *  用户消息落库（渲染层不再负责落盘）。 */
    userMsgExtras?: { selections?: ChatSelection[]; webDebugCard?: WebDebugCard; raceResult?: Extract<UnifiedMessage, { kind: 'user' }>['raceResult']; displayText?: string },
    ack?: 'dispatch',
  ): Promise<PromptDeliveryResult> {
    if (this.undoingSessions.has(sessionId)) {
      throw new Error(L('会话正在回退，请稍候再发送', 'Session is being rolled back — please wait'));
    }
    // worktree 合流/迁移占用期拒绝：AI 回合往检出写文件会撞上 cleanup 强删
    // （未提交工作丢失）。渲染层/手机端看到 dispatching 忙碌信号会自动排队，
    // 此处是 16ms 竞态与程序化调用方的兜底拦截。
    if (this.worktreeOpBlocking(sessionId)) {
      throw new Error(L('会话正在合流/迁移隔离区，完成后再发送', 'Session is merging/migrating its isolated checkout — send again once finished'));
    }
    // 任何非「重试协调器自己发出」的新 prompt 都视为用户/外部接管：撤销等待中的自动重试。
    if (!this.retryPromptMarkers.has(sessionId)) this.cancelTurnRetry(sessionId, 'superseded');
    const live = this.sessions.get(sessionId);
    // 已归档会话只读：用户侧输入全部拦截；cron/auto 等自动化来源仍可运行。
    if (live?.meta.archived && origin === 'user') {
      throw new Error(L('已归档不能继续输入，若需要输入请还原归档', 'This chat is archived — restore it before sending messages'));
    }
    const ctrl = new AbortController();
    this.trackPendingDispatchAbort(sessionId, ctrl, { userMessageId, kind: 'prompt' });
    const historySkip = new AbortController();
    this.trackHistoryVisionSkip(sessionId, historySkip);
    this.dispatchingBegin(sessionId);
    let dispatched = false;
    let notifyDispatchAck: (() => void) | undefined;
    // 投递阶段账本：中止分支要靠它区分「从未落库」与「已落库未送达」两种子形态
    //（此前两者在日志里完全同形，判别只能靠 changes 台账反推）。
    let persisted = false;
    let phase: 'runtime' | 'marking' | 'vision' | 'history' | 'appended' = 'runtime';
    const dispatchState = {
      markPersisted: (): void => {
        persisted = true;
        phase = 'appended';
      },
      setPhase: (next: 'marking' | 'vision' | 'history'): void => {
        if (!persisted) phase = next;
      },
    };
    const markDispatched = (): void => {
      // 已交到引擎：后续「停止」走各 adapter 的回合中断，不再 abort 本信号；
      // 否则 cancel() 会误把下一次 prompt 或正常收尾当成投递期取消吞掉。
      dispatched = true;
      this.untrackPendingDispatchAbort(sessionId, ctrl);
      notifyDispatchAck?.();
    };
    const run = async (): Promise<PromptDeliveryResult> => {
      let result: PromptDeliveryResult = { delivered: true };
      try {
        await this.promptInner(sessionId, text, attachments, effort, userMessageId, origin, ctrl.signal, markDispatched, historySkip.signal, userMsgExtras, dispatchState);
      } catch (err) {
        // 投递期被用户中止 = 预期取消：不再把 rejection 抛给渲染层记 error。
        if (ctrl.signal.aborted && !dispatched) {
          // 引擎**必然没收到**这条消息（markDispatched 未执行 ⟹ adapter.prompt 未被
          // 调用）。已落库的要回滚 —— 否则库里留下一条「发了没人理」的提问：气泡
          // 是真的、undo 也能成功，但回合永远不会开始，且没有任何 turn.ended/错误
          // 提示。回滚语义与 setGoal 失败回滚同款（见 setGoalInner 的 catch）。
          let rolledBack = false;
          if (persisted && userMessageId) {
            try {
              rolledBack = this.messageStore.remove(sessionId, userMessageId);
            } catch (e) {
              log.warn('session', 'rollback of aborted prompt message failed', { sessionId, userMessageId }, e instanceof Error ? e : undefined);
            }
          }
          log.info('session', 'prompt dispatch cancelled before reaching engine', {
            sessionId,
            userMessageId,
            persisted,
            rolledBack,
            phase,
            origin,
          });
          // 如实告知渲染层（乐观气泡的唯一收敛信号）：撤气泡 + 内容回填输入框。
          // 不带 messageId 时（cron/race 等主进程来源，无渲染层乐观气泡）事件仍是
          // 有效信号，渲染层按 id 找不到即幂等跳过。
          this.forward(sessionId, {
            type: 'session.dispatchAborted',
            ...(userMessageId ? { messageId: userMessageId } : {}),
            origin,
            persisted,
            phase,
          });
          // 如实回报调用方（程序化来源据此记账，不再假报成功；IPC 侧忽略返回值，
          // 渲染层的收敛走上面的 session.dispatchAborted 事件）。
          result = { delivered: false, reason: 'aborted', persisted, phase };
        } else {
          throw err;
        }
      } finally {
        this.untrackPendingDispatchAbort(sessionId, ctrl);
        this.untrackHistoryVisionSkip(sessionId, historySkip);
        this.dispatchingEnd(sessionId);
      }
      return result;
    };
    if (ack !== 'dispatch') return run();
    return new Promise<PromptDeliveryResult>((resolve, reject) => {
      let settled = false;
      notifyDispatchAck = () => {
        if (settled) return;
        settled = true;
        resolve({ delivered: true });
      };
      void run().then(
        (result) => {
          if (settled) return;
          settled = true;
          resolve(result);
        },
        (err: unknown) => {
          if (!settled) {
            settled = true;
            reject(err);
            return;
          }
          // 提前 ack 已不可翻案；后续错误只留痕，原 continuation 的 finally 已照常清理。
          log.error('session', 'prompt failed after dispatch acknowledgement', { sessionId, userMessageId, origin }, err);
        },
      );
    });
  }

  /** 自动发送门：running/awaiting 拒绝，并记录结构化日志（不落消息正文）。 */
  private guardAutomatedPrompt(s: LiveSession, origin: PromptOrigin): void {
    try {
      assertAutomatedPromptAllowed(s.meta.status, origin);
    } catch (err) {
      log.info('session', 'automated prompt blocked by delivery guard', {
        sessionId: s.meta.id,
        status: s.meta.status,
      });
      throw err;
    }
  }

  private async promptInner(
    sessionId: string,
    text: string,
    attachments: string[] | undefined,
    effort: string | undefined,
    userMessageId: string | undefined,
    origin: PromptOrigin,
    signal: AbortSignal,
    markDispatched: () => void,
    historySkipSignal: AbortSignal,
    userMsgExtras?: {
      selections?: ChatSelection[];
      webDebugCard?: WebDebugCard;
      raceResult?: Extract<UnifiedMessage, { kind: 'user' }>['raceResult'];
      displayText?: string;
    },
    /** 投递阶段账本（由 prompt() 持有）：落库点回报「已落库」、各等待段回报阶段，
     *  供中止分支区分「从未落库」与「已落库未送达」。 */
    dispatchState?: { markPersisted: () => void; setPhase: (p: 'marking' | 'vision' | 'history') => void },
  ): Promise<void> {
    throwIfAborted(signal);
    const historySignal = AbortSignal.any([signal, historySkipSignal]);
    const s = this.require(sessionId);
    this.guardAutomatedPrompt(s, origin);
    /** 用户消息落库（幂等按 id）：引擎就绪（含信任闸）后、真正下发前。
     *  渲染层乐观气泡只是视图，磁盘权威在这里。
     *
     *  **text 取显示文本**：`text` 是引擎下发文本（选区信封 + 只读护栏等机器
     *  前缀全在里面），落库的必须是用户真正打的那段 —— 否则气泡把信封渲染成
     *  用户自己说的话，undo/重发还会在它前面再拼一遍信封（双份快照）。
     *  缺省（主进程来源：cron/race/远程）无机器前缀，text 即显示文本。 */
    const displayText = userMsgExtras?.displayText ?? text;
    const appendUser = (): void => {
      this.appendUserMessageFromPrompt(sessionId, {
        userMessageId,
        text: displayText,
        attachments,
        selections: userMsgExtras?.selections,
        webDebugCard: userMsgExtras?.webDebugCard,
        raceResult: userMsgExtras?.raceResult,
      });
      // 落库已发生（或该来源本就不带 id = 无需落库）：回报阶段，中止分支据此
      // 决定是否回滚（不带 id 的来源没有可回滚的库记录，persisted 语义仍如实）。
      if (userMessageId) dispatchState?.markPersisted();
    };
    // 用户一发消息就算续跑：被打断标记即清，跨 slash/正常分支都走这里。
    if (s.meta.interrupted) {
      s.meta.interrupted = undefined;
      this.persistMetas();
      this.forward(sessionId, { type: 'session.meta', patch: { interrupted: undefined } });
    }
    // 逐提问快照（AI 未动手，race-free）——「回退到此提问」的还原点；
    // 与引擎启动并行，且带独立超时：影子 git 慢/卡时丢弃 mark，不拖慢投递
    //（该提问的 undo 自动降级为消息级回退）。
    const marking = userMessageId && s.meta.cwd
      ? this.markPromptBestEffort(sessionId, s.meta.cwd, userMessageId, signal)
      : undefined;
    // 并行启动引擎 + 斜杠路由解析（command/skill 分支仍等引擎就绪后执行）；
    // 图片转写随后与引擎启动并行 —— 带图首条消息不再「先等引擎再等转写」。
    // 两个等待都可在投递期被停止键打断（无需等 spawn/握手或路由解析完成）。
    const runtime = this.abortable(signal, this.ensureRuntime(s));
    // 工作区事实（发送时现算的只读投影）与原生斜杠判定 —— 必须在路由解析前算好：
    // 有事实/种子时技能与本地命令改客户端全文展开（原生 args 不能承载上下文）。
    const nativeSlash = isNativeSlashText(s.meta.engine, text, this.runtimeSnaps.get(sessionId)?.commands);
    const wt = s.meta.worktree;
    const roots = this.effectiveWorkspaceRoots(s.meta);
    // 隔离会话只投**映射后**的检出路径（旧快照是源目录，直传泄露；契约 369/47）。
    const mapped = wt?.entries?.length ? roots.map((r) => mapRootToWorktree(wt, r)) : roots;
    const facts = nativeSlash ? undefined : workspaceFactsText(s.meta, mapped, s.meta.contextSeed);
    const expandForFacts = !!s.meta.contextSeed || !!facts;
    // 斜杠路由带上该会话的引擎命令清单（runtimeSnaps 由 commands.update 事件喂值）：
    // dsh 这类「命令真源在引擎注册表、本地无命令文件」的引擎，路由必须靠它才能把
    // 引擎命令派发到 command() 而不是当文本发给模型（见 slashService.routeSlashPrompt）。
    const routePromise = text.startsWith('/')
      ? routeSlashPrompt(s.meta.cwd, s.meta.engine, text, this.runtimeSnaps.get(sessionId)?.commands, { expandForFacts }).catch(() => null)
      : Promise.resolve(null);
    let route = await this.abortable(signal, routePromise);
    // **首条手输斜杠命令的路由窗口**（U1 收口，契约 203）：上面这次求值用的是**此刻**
    // 的 runtimeSnaps，而冷启动首条消息时引擎刚建会话、`commands.update` 尚未到达
    // （runtimeSnaps.commands 为空）→ 引擎注册表命令会落到「未命中 → 原样透传」，
    // 被当普通文本发给模型（用户以为命令执行了，实际是假成功）。
    // 修法：首轮未命中且文本确是斜杠命令时，等 runtime 就绪后用**导入后**的快照复核
    // 一次 —— followSnapshot / commands/change / eventsReset 三条补拉都会在此之前把
    // 目录喂进 runtimeSnaps。本地文件型路由仍与 runtime 并行（复核只在首轮未命中时
    // 付一次代价）；runtime 失败在此吞掉，让下方原有 `await runtime` 按原语义抛错。
    //
    // **窗口收口（U1T-1）**：只等 runtime 还不够 —— `startInner` 的那次目录拉取是
    // **发射后不管**的（不阻断会话就绪），「适配器建好」不再蕴含「目录已到」。目录
    // 迟到于 runtime 时，复核仍会读到空清单、命令照样落回文本投递。故这里额外等
    // 适配器自报的**首次目录落地信号**（`EngineAdapter.commandsReady`，带短上限
    // `COMMAND_CATALOG_READY_CAP_MS`）—— 等的是事实（目录落地），不是又一段睡眠。
    // **复核触发面（对抗审核 major 收口）**：不能只看「首轮没路由」—— 首轮用空快照
    // 求值时，同名**通用技能**（`.agents/skills/<name>/SKILL.md`，`visible()` 对 dsh 放行
    // `engine==='generic'`）会命中 skill 分支、返回非 null 的「请读取技能文件…」**文本**
    // 路由，于是复核被跳过、注册表永远赢不了（热态能赢、冷态不能，正是这条漏接）。
    // 故：首轮没路由 **或** 首轮命中的不是 command 型路由时都要复核；command 型路由
    // **不复核** —— 本地文件型命令优先是 `routeSlashPrompt` 的既定语义，且它已直达
    // `adapter.command`，复核只会白付一次目录扫描。
    // 仅对有命令目录面的引擎放宽（无目录面的引擎注册表项无从产生，多等一次上限纯属
    // 浪费；契约 311：判据走能力面单一真源，不按引擎名硬编码）。
    const registryFace = capabilityOf(s.meta.engine, 'commandCatalog')?.state !== 'unsupported';
    if (text.startsWith('/') && (!route || (registryFace && route.type !== 'command'))) {
      await this.abortable(signal, awaitFirstCommandCatalog(s, runtime)).catch(() => undefined);
      route = await this.abortable(
        signal,
        routeSlashPrompt(s.meta.cwd, s.meta.engine, text, this.runtimeSnaps.get(sessionId)?.commands, { expandForFacts }).catch(() => null),
      );
    }
    // Fallback-fork branches carry the parent history as a one-shot prefix.
    let engineText = text;
    let seedAttached = false;
    // 当条消息的图片转写（prompt/command/skill 共用同一套配置判定）。
    const visionCfg = () => this.settings.get().vision;
    // 转写进度跟踪（vision.progress 事件 → 渲染层「正在转写图片」状态提示）；
    // 当条消息与历史补注两批合计；各分支出口必须 tracker.close()（finally 兜底）。
    const tracker = this.visionProgressTracker(sessionId);
    // 用户点「跳过历史转写」→ 立即从进度事件里摘除历史批，界面停止显示
    // 历史转写与跳过按钮；迟到 tick 由 tracker.skipped 兜底忽略。
    const skipHistoryProgress = (): void => tracker.skip('history');
    if (historySkipSignal.aborted) skipHistoryProgress();
    else historySkipSignal.addEventListener('abort', skipHistoryProgress, { once: true });
    const transcribeAttachments = async (baseText: string): Promise<VisionTranscribeResult | null> => {
      if (!attachments?.length) return null;
      // 引擎原生支持哪些文档扩展名，要等 adapter 建出来才知道（KAP/ACP 同属
      // kimi 引擎但能力不同）。这里与 runtime 汇合后再取能力快照：原生能直接
      // 收的文档不重复抽文本，其余 PDF/Word/Excel 再做本地提取 + 图片视觉转写。
      const plan = await this.abortable(
        signal,
        runtime.then(() => this.documentPlan(s)),
      );
      const doc = await enrichTextWithDocuments(
        baseText,
        attachments,
        signal,
        plan.nativeExtensions,
        plan.forcedExtractExtensions,
      );
      const remaining = this.withoutForcedExtractedDocuments(attachments, plan.forcedExtractExtensions);
      if (!this.visionTools || !visionCfg().enabled) {
        return { text: doc.text, attachments: remaining, transcribed: false, failed: 0 };
      }
      const vt = await transcribeForModel(visionCfg(), s.meta.engine, this.visionModelId(s.meta.engine, s.meta.modelId || ''), doc.text, remaining, this.visionTools, tracker.track('current'), tracker.delta('current'), signal);
      // 转写成功（图片已转为文本进引擎）→ 登记 textedImages，历史补注不再重复处理。
      if (vt.transcribed) {
        const set = this.textedImages.get(sessionId) ?? new Set<string>();
        for (const p of attachments ?? []) set.add(p);
        this.textedImages.set(sessionId, set);
      }
      return vt;
    };
    // 视觉转写发送等待上限（当条转写 + 历史补注共享同一截止线）——
    // 视觉 API 不可达时 fetch 超时 + 重试 + limiter 排队可叠加到数分钟，
    // 此处加会话级兜底：超限按 degradeOnDeadline 降级（移除图片 + 正文附注 +
    // 会话内公告；block 策略抛错阻止发送），**不再把原图塞给纯文本模型**
    //（命中名单即用户声明的纯文本后端，原图只会被拒收/挂起/API 重试）。
    // 生效值 = max(deadlineMs, 2×timeoutMs)（effectiveVisionDeadlineMs），
    // 保证「单次超时 + 重试 1 次」的完整重试链总能跑完。
    // 截止线在引擎启动完成后才起算（await runtime 后赋值）：引擎 spawn/握手
    // 可能数十秒，若从 prompt 开始起算会把 deadline 吃掉，使早已完成的
    // 转写也被降级丢弃。
    // 若补种正在途中（反应式降级刚触发、窗口还在异步解析）→ 等它就位再拼，否则这一发
    // 会是没有种子的裸消息（用户看到错误卡后立刻重发的场景，见 seedInflight 注释）。
    // **必须在下面的 `if (s.meta.contextSeed)` 之前** —— 补种未完成时那个字段还是空的，
    // 放在分支里等于永远等不到（审核 M2 的原始形态）。
    const pendingSeedWrite = this.seedInflight.get(s.meta.id);
    if (pendingSeedWrite) await pendingSeedWrite;
    if (s.meta.contextSeed) {
      // **预投递闸门**（S6）：种子按「生成那一刻的窗口」算过预算，但发出去之前模型可能
      // 已被切成小窗（1M 窗口生成的 500k 种子 + 切到 128k 模型 = 必然超窗）。超窗的后果
      // 不是「截断」而是**整条请求发不出去**，比丢历史更糟 —— 故按**当前**预算重生成收窄。
      //
      // **只对「降级补种」种子生效，绝不碰「切引擎交接」种子**（2026-09-26 审核阻断）：
      // 交接种子是用户在预检框里显式选定、并由分割线/回执/台账如实披露过口径的
      //（`handoverSeedBudget` 用 0.75 余量、全量档甚至不限）；而新建的交接会话此刻
      // `contextWindow` 未写、内存快照为空 → 闸门会算出 40k 地板，把 100k 的交接种子
      // 静默砍成 35k —— 那正是「静默的有损交接」本身。
      // 判据**两条并集**：① 内存回执存在（进程内、精确）；② 持久化标记
      // `contextSeedIsHandover`（跨重启/首发失败后种子被保留的两种情形 —— 回执不落盘，
      // 单靠①会在「fork 后首发前重启」时失效，审核第二轮指出的残余）。
      if (!this.handoverReceipts.has(s.meta.id) && s.meta.contextSeedIsHandover !== true) {
        const budgetNow = this.replaySeedBudgetForSync(s.meta.id);
        if (s.meta.contextSeed.length > budgetNow) {
          // 收窄重生成也必须走文档兑现：否则刚从 PDF 提取出来的正文会在投递前被
          // 替换回「只有路径」（含文档正文让种子更容易越过预算，这条反而更常触发）。
          const shrunkHistory = (await prepareHandoverDocuments(this.getMessages(s.meta.id), new Set())).messages;
          const shrunk = serializeHandoverHistory(shrunkHistory, undefined, budgetNow);
          log.warn('session', 'contextSeed exceeds current window budget — regenerating narrower', {
            sessionId: s.meta.id,
            seedChars: s.meta.contextSeed.length,
            budget: budgetNow,
          });
          const prevSeedLen = s.meta.contextSeed.length;
          s.meta.contextSeed = shrunk.text;
          // 种子被收窄 = 实际交付量变了：branchSeedTokens 必须同批跟随，否则
          // 首回合前行条仍按收窄前的量报超窗（假超窗），且 usageSeedCache 会
          // 命中旧种子（缓存键只含消息戳，不含 branchSeedTokens）。
          // **保留原生部分**：imported-unverified 的 branchSeedTokens 是 E+S 上界，
          // 收窄只能改文本种子那部分（S），不能把 E（目标引擎可能已收到的原生历史）
          // 一起抹掉 —— 否则行条从「可能超窗」变「不超窗」，下一条请求仍可能 400。
          if (s.meta.branchSeedTokens !== undefined) {
            const prevBranch = s.meta.branchSeedTokens;
            const nativePart = Math.max(0, prevBranch - prevSeedLen);
            s.meta.branchSeedTokens = nativePart + estimateSeedTokens(shrunk.text.length);
            this.usageSeedCache.delete(s.meta.id);
            // seedUsageOnStart 在注入失败后写过一帧「收窄前」的 lastUsageSnapshot；
            // usageSnapshotFor 优先返回它（size>0 即短路），不同步的话行条会一直按
            // 旧 used 报假超窗。只改**种子派生**快照（used 恰等于旧 branchSeedTokens），
            // 引擎实报快照（used 不等）不得覆盖。
            const snap = this.lastUsageSnapshot.get(s.meta.id);
            if (snap && snap.used === prevBranch) {
              const size = s.meta.contextWindow && s.meta.contextWindow > 0 ? s.meta.contextWindow : snap.size;
              this.lastUsageSnapshot.set(s.meta.id, { used: s.meta.branchSeedTokens, size });
              if (size > 0) {
                this.forward(s.meta.id, {
                  type: 'usage.update',
                  used: s.meta.branchSeedTokens,
                  size,
                  origin: 'resume-seed',
                });
              }
            }
          }
          this.persistMetas();
        }
      }
    }
    // seed × 路由 × 原生斜杠的取舍收在纯函数里（本文件零新增分支；冻结引擎 seed 优先）。
    const plan = planPromptDispatch({ engine: s.meta.engine, seed: s.meta.contextSeed, route, text, nativeSlash });
    seedAttached = plan.seedAttached;
    engineText = plan.engineText;
    route = plan.route;
    if (route) {
      // 发送侧斜杠路由：引擎不解析斜杠文本时客户端补齐执行语义
      //（opencode 命令/技能走原生端点；codex 技能原生注入；
      //  codex/antigravity 展开模板/技能文本）。
      if (route.type === 'command') {
        // 能力判定**必须等适配器就绪**：冷启动首条消息时 s.adapter 尚未建出，提前判
        // 会把引擎命令静默降级成普通文本下发（dsh 的 commands/execute 通道正靠这里
        // 选中 —— 它没有「引擎自己解析斜杠」的兜底，见 dsh/protocol.ts 文件头）。
        await runtime;
        if (s.adapter?.command) {
          // 斜杠命令带图同样走转写：描述并入 arguments 文本、图片从附件移除
          // （纯文本模型收到原图 part 读不了；命令端点无独立图片通道）。
          try {
            // 用户消息落库紧随「引擎就绪（含信任闸）」：与旧渲染层「发送即落盘、
            // 投递中止也保留」同语义（置于 throwIfAborted 之前）。
            appendUser();
            await this.abortable(signal, marking ?? Promise.resolve());
            throwIfAborted(signal);
            const deadlineAt = Date.now() + effectiveVisionDeadlineMs(visionCfg());
            // 先本轮、后历史：命令带图的转写顺序与普通 prompt 一致，
            // 「跳过历史转写」只会在本轮图片完成后出现。
            const fallbackAttachments = this.withoutForcedExtractedDocuments(
              attachments,
              this.documentPlan(s).forcedExtractExtensions,
            );
            const tx = await this.withVisionDeadline(
              sessionId,
              deadlineAt,
              transcribeAttachments(route.args),
              () => degradeOnDeadline(route.args, fallbackAttachments, this.visionOnError(s.meta.engine)),
              signal,
            );
            if (tx?.degraded) tracker.skip('current'); // 降级=本轮已收尾，进入历史阶段
            throwIfAborted(signal);
            const historyNote = this.visionTools && visionCfg().enabled
              ? await this.withHistoryVisionDeadline(sessionId, deadlineAt, this.buildHistoryImageNote(sessionId, attachments, tracker.track('history'), tracker.delta('history'), historySignal), signal, historySignal, historySkipSignal)
              : undefined;
            throwIfAborted(signal);
            this.announceVisionOutcome(sessionId, tx);
            const argsText = [historyNote, tx?.text ?? route.args].filter(Boolean).join('\n\n');
            this.guardAutomatedPrompt(s, origin);
            markDispatched();
            await s.adapter.command(route.name, argsText, tx ? tx.attachments : attachments, route.path, route.skill, effort);
            this.touch(s.meta);
            return;
          } finally {
            tracker.close();
          }
        }
        // 适配器无 command 面（理论兜底）：不消耗 route，落回下方普通文本投递。
      }
      if (route.type === 'skill') {
        if (s.adapter?.promptSkill) {
          // promptSkill 无附件参数：转写描述并入 args 文本（技能模板
          // 展开进 $ARGUMENTS 前保证模型读到图片内容）。
          try {
            await runtime;
            appendUser();
            await this.abortable(signal, marking ?? Promise.resolve());
            throwIfAborted(signal);
            const deadlineAt = Date.now() + effectiveVisionDeadlineMs(visionCfg());
            // 先本轮、后历史：技能带图的转写顺序与普通 prompt 一致。
            const fallbackAttachments = this.withoutForcedExtractedDocuments(
              attachments,
              this.documentPlan(s).forcedExtractExtensions,
            );
            const tx = await this.withVisionDeadline(
              sessionId,
              deadlineAt,
              transcribeAttachments(route.args ?? ''),
              () => degradeOnDeadline(route.args ?? '', fallbackAttachments, this.visionOnError(s.meta.engine)),
              signal,
            );
            if (tx?.degraded) tracker.skip('current'); // 降级=本轮已收尾，进入历史阶段
            throwIfAborted(signal);
            const historyNote = this.visionTools && visionCfg().enabled
              ? await this.withHistoryVisionDeadline(sessionId, deadlineAt, this.buildHistoryImageNote(sessionId, attachments, tracker.track('history'), tracker.delta('history'), historySignal), signal, historySignal, historySkipSignal)
              : undefined;
            throwIfAborted(signal);
            this.announceVisionOutcome(sessionId, tx);
            const argsText = [historyNote, tx?.text ?? route.args ?? ''].filter(Boolean).join('\n\n');
            this.guardAutomatedPrompt(s, origin);
            markDispatched();
            await s.adapter.promptSkill(route.name, route.path, argsText);
            this.touch(s.meta);
            return;
          } finally {
            tracker.close();
          }
        }
        // 无原生注入面的引擎（理论兜底 — 目前仅 codex 返回 skill 路由且
        // CodexAdapter 已实现 promptSkill）：退回「读技能文件」文本展开。
        engineText = skillReadInstruction(route.path, route.args);
      }
    }
    // 附件预处理：先做本地文档文本提取（PDF/Word/Excel），命中视觉配置时再
    // 把图片交给视觉模型转写为文字描述。文档提取不依赖任何后端能力，所有
    // 引擎/模型都能因此读到文档文字；图片描述注入消息文本、图片路径从附件
    // 移除（纯文本模型不吃图片块，会拒/污染会话）。
    // 预处理任务与引擎启动并行；历史图片补注（模型切换/续接场景）同批并行。
    const visionTask = attachments?.length ? transcribeAttachments(engineText) : undefined;
    // 引擎启动失败会从 await runtime 提前抛出，此后后台转写 promise 不再
    // 被 await —— 预挂 catch 防 unhandled rejection（正常路径的 race 不受影响）。
    visionTask?.catch(() => undefined);
    let engineAttachments = attachments;
    let visionTranscribed = false;
    let historyNote: string | undefined;
    try {
      await runtime;
      appendUser();
      dispatchState?.setPhase('marking');
      await this.abortable(signal, marking ?? Promise.resolve());
      throwIfAborted(signal);
      const deadlineAt = Date.now() + effectiveVisionDeadlineMs(visionCfg());
      this.touch(s.meta);
      if (visionTask) {
        dispatchState?.setPhase('vision');
        // attachments 非空时 transcribeAttachments 必然返回结果（null 仅用于
        // 无附件分支；此处 if 已保证 visionTask 存在）。
        const fallbackAttachments = this.withoutForcedExtractedDocuments(
          attachments,
          this.documentPlan(s).forcedExtractExtensions,
        );
        const vt = (await this.withVisionDeadline(
          sessionId,
          deadlineAt,
          visionTask,
          () => degradeOnDeadline(engineText, fallbackAttachments, this.visionOnError(s.meta.engine)),
          signal,
        ))!;
        if (vt.degraded) tracker.skip('current'); // 降级=本轮已收尾，进入历史阶段
        throwIfAborted(signal);
        engineText = vt.text;
        engineAttachments = vt.attachments;
        visionTranscribed = vt.transcribed;
        this.announceVisionOutcome(sessionId, vt);
        if (vt.transcribed) {
          const set = this.textedImages.get(sessionId) ?? new Set<string>();
          for (const p of attachments ?? []) set.add(p);
          this.textedImages.set(sessionId, set);
        }
      }
      // 历史图片补注前缀（模型切换/续接场景）：模型侧历史无法改写，把未以
      // 文本进过引擎的历史图片转写为描述，随本条消息注入，让纯文本模型
      // 能读到历史图片内容（如截图里的任务图）。
      // 顺序固定：本轮图片全部转写完成后才开始历史批 ——「跳过历史转写」
      // 只可能出现在本轮完成之后，不会误伤本轮图片。
      if (this.visionTools && visionCfg().enabled) {
        dispatchState?.setPhase('history');
        const historyTask = this.buildHistoryImageNote(
          sessionId,
          attachments,
          tracker.track('history'),
          tracker.delta('history'),
          historySignal,
        );
        historyNote = await this.withHistoryVisionDeadline(sessionId, deadlineAt, historyTask, signal, historySignal, historySkipSignal);
      }
      throwIfAborted(signal);
      if (historyNote) {
        // native 斜杠：note 前置会让 `/` 不在行首，引擎不再展开命令（Pi/claude/kimi/omp
        // 都要求命令在首行）→ 追加到命令之后；非斜杠文本维持前置（上下文权重最高）。
        engineText =
          nativeSlash && text.trimStart().startsWith('/')
            ? `${engineText}\n\n${historyNote}`
            : `${historyNote}\n\n${engineText}`;
      }
      // 事实块最后前置：视觉转写/历史补注的 base 不含它（不把根清单发给视觉模型）。
      engineText = withWorkspaceFacts(engineText, facts);
    } finally {
      tracker.close();
    }
    const promptStart = Date.now();
    log.info('session', 'prompt dispatched', {
      sessionId,
      engine: s.meta.engine,
      // 当前生效模型（models.update 事件持续回填）；空串 = 引擎默认模型。
      modelId: s.meta.modelId || 'engine-default',
      chars: engineText.length,
      attachments: engineAttachments?.length ?? 0,
      visionTranscribed,
      // 渲染层下发的就是界面显示档（含未显选时的默认档，所见即所得）；
      // undefined = 该引擎/模型无档位面（antigravity/目录未就绪）→ 跟随引擎当前档。
      effort: effort ?? 'engine-current',
      // 折叠技能/模板命令也记 true（plan.expanded）。
      slashCommand: plan.expanded,
      historyNote: !!historyNote,
    });
    try {
      // 写入引擎前的最后一次安全门复验：视觉转写/引擎启动可能耗时数十秒，
      // 期间会话可能已进入 running/awaiting；自动发送必须按最新状态拒绝。
      this.guardAutomatedPrompt(s, origin);
      markDispatched();
      // **种子存活标记**（S6）：有些引擎的 provider 错误**不抛出** —— 它们 catch 吞错、
      // 发一条 error 事件与 turn.ended(error) 后**正常返回**（omp 实测如此）。此时下面
      // 「投递成功即清种子」会照常执行，而这一轮其实失败了 → 种子在最需要它的时刻被销毁，
      // 用户重发时已无历史可播。故先挂标记，由 onEngineEvent 的 turn.ended 分支在
      // 「本回合以 error 收尾」时置 preserve（见该处注释），这里据此保留种子。
      if (seedAttached) this.seedPreserve.add(s.meta.id);
      await s.adapter?.prompt(engineText, engineAttachments, effort);
      // Clear the one-shot seed only after a successful dispatch: when the
      // adapter throws (rpc closed / disposed / busy), the message never
      // reached the engine and the seed must survive for the retry.
      // 另加「回合以 error 收尾」这一路（见上）：那种情况下消息**已送达**但没跑成，
      // 种子留着让下一条消息仍能带上历史，否则就是无声失忆。
      // **只认「本回合真的报过 error」**，不认「标记还在」—— 后者在「适配器 resolve 了
      // 但一个 turn.ended 都没发」的静默路径上会把种子永久留住（一次性种子语义被破坏，
      // 且每条消息都重复附带全量历史）。故用「回合开始时的回合号 + 该回合是否报错」判定。
      const erred = this.seedErroredTurns.delete(s.meta.id);
      this.seedPreserve.delete(s.meta.id);
      if (seedAttached && !erred) {
        s.meta.contextSeed = undefined;
        // 交接种子的持久化标记与种子同生共死（否则重启后闸门会误豁免一条降级补种种子）。
        s.meta.contextSeedIsHandover = undefined;
        if (s.meta.raceHandoverReceipt?.pending) {
          s.meta.raceHandoverReceipt = { ...s.meta.raceHandoverReceipt, pending: undefined };
          this.forward(s.meta.id, { type: 'session.meta', patch: { raceHandoverReceipt: s.meta.raceHandoverReceipt } });
        }
        this.persistMetas();
      }
      // 交接回执与种子同生命周期：**种子真正消费后才清**。刻意放在 seedAttached 之外 ——
      // 原生 transcript 交接没有 contextSeed（seedAttached 恒 false），挂在种子上
      // 会让回执滞留到会话删除；投递失败时两者都要留着等重试（上面 if 同理）。
      // 原生斜杠/注册表命令轮 seed 未投递 → 回执保留（清了会「UI 有历史、引擎空」）。
      if (!s.meta.contextSeed) this.handoverReceipts.delete(s.meta.id);
      log.info('session', 'prompt turn completed', { sessionId, ms: Date.now() - promptStart });
    } catch (err) {
      // 原生文档发送失败的自动纠偏：错误明确指向「不支持该文档类型」时记负缓存，
      // 下次同一 engine+model+extension 直接改本地提取。
      if (engineAttachments?.length) {
        documentFailureCache.rememberFromError(
          s.meta.engine,
          s.meta.modelId || 'engine-default',
          engineAttachments,
          err,
        );
      }
      log.error('session', 'prompt turn failed', { sessionId, ms: Date.now() - promptStart }, err);
      // 抛错路径也要清种子存活标记（审核次要项④）：不清会残留到下一个 turn.ended，
      // 期间把一个**无关的**失败回合误判成「带种子失败」而白留种子。种子本身在抛错时
      // 按既有语义**保留**（消息没送达，留着等重试）。
      this.seedPreserve.delete(s.meta.id);
      this.seedErroredTurns.delete(s.meta.id);
      throw err;
    }
    this.touch(s.meta);
  }

  /** Lazily revive the engine process for sessions closed by app restart. */
  private async ensureRuntime(s: LiveSession): Promise<void> {
    this.noteAdapterUse(s); // 本次请求把该会话推到空闲 LRU 最近端
    if (s.starting) await s.starting; // 后台启动进行中 — 汇合而非重复 spawn
    if (s.adapter) return;
    // 登记 in-flight — 并发调用（如快速连点的 warmUp 与 prompt）汇合到
    // 同一次启动，否则会并行 spawn 两个引擎，adapter 互覆 → 孤儿进程
    // + 两路状态事件打架（会话卡在 starting 转圈）。
    await this.trackStarting(s, this.startRuntime(s));
  }

  /** Spawn + 握手；create（后台）与 ensureRuntime（懒唤醒）共用。
   *  失败时广播 error 事件并抛出，adapter 清空以便下次重试。 */
  private noteAdapterUse(s: LiveSession): void {
    s.adapterLastUsedAt = Date.now();
  }

  /** Registers an in-flight startRuntime promise; only the registrar's own
   *  generation clears the slot, so a stale finally cannot wipe the next
   *  generation's registration (close() -> immediate prompt() re-entry). */
  private trackStarting(s: LiveSession, p: Promise<void>): Promise<void> {
    const tracked = p.finally(() => {
      if (s.starting === tracked) s.starting = undefined;
    });
    s.starting = tracked;
    return tracked;
  }

  /** 冷启动最小间隔（ms）：重连/批量唤醒时摊开 spawn+握手，避免瞬时资源风暴。 */
  private static readonly SPAWN_MIN_GAP_MS = 800;
  /** 上一次真正开始 spawn 的时刻（节流用）。 */
  private lastSpawnAt = 0;

  private async startRuntime(s: LiveSession): Promise<void> {
    const startTs = Date.now();
    this.noteAdapterUse(s);
    // 隔离 worktree 恢复保障（WT-11）：路径丢失按分支同路径重建（cwd 不变，
    // 引擎 resume 不受影响）；源仓库/分支没了抛类型化错误，绝不静默回主仓库。
    if (s.meta.worktree) {
      await worktreeService.ensureAlive(s.meta.worktree);
      // 归属锚点补标（契约 365）：重建检出会把锚点随 admin 目录一起抹掉；
      // 未重建时 markOwnership 幂等跳过。best-effort 不阻断启动。
      await worktreeService.markOwnership(s.meta.worktree, { sessionId: s.meta.id, engine: s.meta.engine }).catch((err) => {
        log.warn('worktree', 'ownership re-mark failed', { sessionId: s.meta.id }, err instanceof Error ? err : undefined);
      });
    }
    // 工作目录预检（spawn 前，全引擎统一）：目录被删/被改名/盘符离线时，
    // libuv 会把 uv_cwd 的 ENOENT 报成 CLI 缺失（`spawn ... ENOENT` +
    // `ACP connection closed`）——把「目录没了」误导成「引擎没装」。这里
    // 提前给出准确的类型化错误（自管 scratch 目录不报错，按 id 重建自愈）。
    try {
      await this.ensureWorkspaceDirReady(s.meta);
    } catch (err) {
      this.flushBackgroundUsage(s.meta.id, s.adapter);
      s.adapter = undefined;
      // close()/undo/delete 可与异步探测交错（inner catch 的同款竞态契约）：
      // 回退事务中静默收尾（error 红卡会污染已回退干净的会话）；已删除的
      // 会话无宿主直接放行。其余情况给出准确错误（侧栏 error 态 + 错误卡）。
      if (this.sessions.get(s.meta.id) === s && !this.undoingSessions.has(s.meta.id)) {
        this.reportRuntimeStartFailure(s.meta, Date.now() - startTs, err, 'preflight');
      }
      throw err;
    }
    // workspaceTrust 第二道卡：create 之前存在的历史会话懒唤醒也在这里拦
    //（omp/opencode 项目代码在引擎启动时执行，spawn 前必须过信任门）。
    // 自管 scratch 目录（纯聊天会话）不属于用户工作区 —— 不进信任门。
    if (s.meta.cwd && !this.isScratchChatDir(s.meta) && !(await trustService.isTrusted(s.meta.engine, s.meta.cwd)).trusted) {
      if (this.settings.get().workspaceAutoTrust) await trustService.confirm(s.meta.engine, s.meta.cwd);
      else throw new UntrustedWorkspaceError(s.meta.engine, s.meta.cwd);
    }
    // 冷启动并发软限：只约束 spawn+握手并发，不限制已运行引擎总数。
    if (this.activeSpawns >= this.MAX_CONCURRENT_SPAWNS) {
      await new Promise<void>((resolve) => this.spawnQueue.push(resolve));
    }
    // 冷启动节流：重连/批量唤醒时摊开 spawn，避免瞬时资源打满把主进程拖到未响应。
    const gapMs = this.lastSpawnAt + SessionManager.SPAWN_MIN_GAP_MS - Date.now();
    if (gapMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, gapMs));
    this.lastSpawnAt = Date.now();
    this.activeSpawns += 1;
    try {
      await this.startRuntimeInner(s);
    } finally {
      this.activeSpawns -= 1;
      this.spawnQueue.shift()?.();
    }
  }

  /** @param healBudget 本次启动链上还剩几次「模型失效自愈」机会。用**参数**而非
   *  LiveSession 上的持久旗标：旗标一旦置位就永不复位，用户之后再改坏 models.yml
   *  时自愈会静默失效（2026-10-17 对抗审核）。参数随递归递减 → 同一条链上最多
   *  重试一次，且每次全新启动（prompt/undo 触发）都自带一次新预算。 */
  private async startRuntimeInner(s: LiveSession, healBudget = 1): Promise<void> {
    const wasResume = !!s.meta.engineSessionId;
    const priorEngineSessionId = s.meta.engineSessionId;
    const startTs = Date.now();
    // 本 spawn 的世代号（见 LiveSession.runtimeGen）：收尾回写前逐处比对。
    const genAtStart = s.runtimeGen ?? 0;
    // buildAdapter 也会抛（dsh 协议版本闸口、host ensure 失败等）：与 start()
    // 纳入同一 try 做 error 收尾 —— 否则会话永远停在 starting、无日志无错误卡。
    let adapter: EngineAdapter | undefined;
    try {
      // 上一次挂起（改子代理配置 / 空闲收口）的 dispose 可能还没死透 —— 必须
      // 串行等待，否则热重启会撞旧进程残留的状态文件锁（codex sqlite state）。
      await this.awaitAdapterDisposal(s.meta.id);
      // **claude 毒 id 预检**（2026-09-26 真机事故）：claude 的 engineSessionId 是
      // 我方**预生成**的 UUID，而 CLI 只有真正处理过消息才落盘 transcript —— 若某次
      // 降级换上 id 后 10 分钟内没有 prompt 送达就被 idle-sweep 回收，文件从未创建。
      // 此后每次唤醒都拿这个不存在的 id 去 `--resume`，CLI 1.4s 秒退、engine-exited
      // 只摘 adapter 不清 id → 无限循环（实测 20 分钟，靠手机端每次打开会话的 warmUp
      // 反复驱动）。
      // 为什么既有「resume 静默降级补种」（见下方 pendingSeed 段）救不了：claude 的
      // `start()` 是**乐观返回**（spawn 后立即回 id，不等握手），降级发生在 1.4s 后的
      // exit 回调里，那时补种判定早已跑完 → `prior !== new` 恒不成立。
      // 故在**这里**做存在性预检：只清 `engineSessionId`、**保留局部 priorEngineSessionId**
      // ——于是 wasResume 仍为真、补种分支自然命中，历史照常重播，一次自愈。
      // 跳过两种「id 尚不该存在」的形态：fork 待分支（id 由 --fork-session 惰性建立）、
      // 协议级待注入（transcript 由 codec 预写）。
      if (
        s.meta.engine === 'claude' &&
        s.meta.engineSessionId &&
        !s.meta.forkPendingFromId &&
        !s.meta.nativeHandoverPending &&
        !findClaudeTranscript(s.meta.engineSessionId)
      ) {
        log.warn('session', 'resume target transcript missing — starting fresh with seeded history', {
          sessionId: s.meta.id,
          staleEngineSessionId: s.meta.engineSessionId,
        });
        s.meta.engineSessionId = undefined;
      }
      const startupFacts = await this.messageStore.readStartupFactsAsync(
        s.meta.id,
        (candidate) => usageSeedFromMessages([candidate], s.meta.contextWindow) !== null,
      );
      adapter = await this.buildAdapter(s.meta, s.meta.engineSessionId, startupFacts);
      // ★ 复位竞态闸口（2026-10-09 对抗审核实证）：close 落在**本行之上**（buildAdapter
      // 在途）时，close 见到的 s.adapter 还是 undefined（摘引用对它 no-op），而此后
      // 会把引用赋回去 + 写 starting / engineSessionId —— 已复位会话被复活、引擎进程
      // 孤儿化（下方 `s.adapter !== adapter` 判据只在 close 晚于赋值时才成立）。
      // 世代号变了就地自毁：不赋值、不 spawn、不回写（状态保留 close 写的 closed）。
      if ((s.runtimeGen ?? 0) !== genAtStart) {
        log.info('session', 'engine runtime start raced reset, disposing', {
          sessionId: s.meta.id,
          engine: s.meta.engine,
        });
        await adapter.dispose().catch(() => undefined);
        return;
      }
      s.adapter = adapter;
      // 新适配器代：局部 turnId 从 1 重计 → 以会话已知最大回合号续号。
      this.turnIdBase.set(s.meta.id, this.sessionMaxTurnId(s.meta.id, startupFacts));
      // ★ 冷启动窗口下发（2026-09-27 实测事故）：适配器是**每次唤醒重建**的（空闲
      // 收口 idle-sweep / 崩溃热重启），而窗口字段（claude `lastContextSize`、dsh
      // `contextMax`）是实例内存、重建即归零。零值窗口只在引擎自报后才被填上 ——
      // 但压缩卡片文案是在 `compact_boundary` 处理器里**当场**用该字段算的，比
      // 引擎自报（以及 SessionManager 的 size=0 补齐回灌）早一个事件：
      // 实测 f47c3a47 空闲收口后重唤醒 → 立刻 /compact，卡片退化成
      // 「1020k → 10.0k tokens · 释放 1010k」，百分比整块消失；占用环随后自愈，
      // 只有这张卡永久缺百分比。
      // 故在**任何 prompt/compact 可下达之前**（start() 之后就有下达通道）把主进程
      // 已知窗口推给新实例。取值与 `replaySeedBudgetForSync` **同一表达式**（内存
      // 快照 → 持久化 meta），不新增第二份口径；幂等，且引擎自报仍照常覆盖
      // （claude `reportedCw > 0` 优先，见其 setContextWindow 注释）。
      const knownWindow = this.lastUsageSnapshot.get(s.meta.id)?.size || s.meta.contextWindow;
      if (knownWindow && knownWindow > 0) adapter.setContextWindow?.(knownWindow);
      // 能力快照：单一真源 = `@shared/engineCapabilities` 的三态声明 ⊕ 实例实况
      //（同一引擎不同通道能力不同，如 kimi KAP/ACP；旧 CLI 的构造期版本门摘方法
      // 也在实例实况里体现）— UI 据此显隐 goal/steer 等控件。
      // 语义 =「声明可用（native|emulated）∧ 该实例确有实现路径」：声明 unsupported
      // 的位恒 false，声明 native/emulated 但被版本门摘掉的位也恒 false（实况 ⊆ 声明）。
      s.meta.capabilities = projectSessionCapabilities(s.meta.engine, (member) =>
        !!(adapter as unknown as Record<string, unknown>)[member],
      );
      // 声明 ↔ 实况一致性审计（生产只落 compat-audit + 告警，**绝不阻断**会话：
      // 见 engineCapabilityAudit 的纪律注释）。构造期已跑完版本门，此处即最终实况。
      auditAdapterCapabilities(s.meta.engine, adapter);
      // 预热/唤醒的状态过渡只持久化，不刷 updatedAt — 否则选中即预热
      // 会把会话顶到侧栏顶部，快速连点时列表顺序乱跳。
      s.meta.status = 'starting';
      this.persistMetas();
      this.forward(s.meta.id, { type: 'session.status', status: 'starting' });
      this.forward(s.meta.id, {
        type: 'session.meta',
        patch: { capabilities: s.meta.capabilities },
      });
      const { engineSessionId } = await adapter.start();
      // close() detached us mid-start: the session was closed/reset while
      // the engine handshake was in flight. Writing back engineSessionId /
      // status would resurrect it (undo silently failing) and leak the
      // engine process -- self-destruct instead.
      if (s.adapter !== adapter) {
        log.info('session', 'engine runtime start raced close, disposing', { sessionId: s.meta.id, engine: s.meta.engine });
        await adapter.dispose().catch(() => undefined);
        return;
      }
      s.meta.engineSessionId = engineSessionId;
      // 惰性分叉已实例化 → 清待就标记（否则下次唤醒会**再分叉一次**：分支自己的
      // 历史被复制到第三个线程，内容翻倍且越走越偏）。codex 的惰性档在本进程
      // `thread/fork` 成功后由 start() 回填新线程 id，正好在这里收口；claude 的
      // 惰性档首个 prompt 才回 id（start 返回空串），由下方 session.meta 分支清理
      //（两处判据一致：拿到 engineSessionId 且有待就标记）。
      if (engineSessionId && s.meta.forkPendingFromId) {
        s.meta.forkPendingFromId = undefined;
        s.meta.forkPendingLastTurnId = undefined;
      }
      // cwd 绑死引擎的会话存储锚点：本次建链时的 cwd。合流回源/迁移换目录后
      // 与 meta.cwd 失配 → buildAdapter 据此跳过必败的 resume。
      if (CWD_BOUND_SESSION_ENGINES.has(s.meta.engine)) s.meta.engineSessionCwd = s.meta.cwd;
      // ★ 协议级原生交接的**延迟注入**（为只有 inject 没有 encode 的 codec 准备）：
      // 「引擎会话已建好（上面拿到 engineSessionId）+ 首条 prompt 还没派发」正是
      // 注入的唯一窗口 —— 契约见 SessionMeta.nativeHandoverPending。
      // 注意：必须在下面「静默降级补种」之前跑完（注入失败会写 contextSeed，
      // 那条分支会看到 pendingSeed 从而不重复灌）。
      await this.injectPendingNativeHandover(s, adapter);
      // 恢复静默降级兜底：adapter 内部 resume 失败（或被 cwd 失配跳过）会自降级
      // 新建引擎会话并返回全新 id（kimi KAP/ACP openSession catch 兜底、omp/dsh
      // 同族）——此刻上一轮 prompt 早已清掉 contextSeed，引擎侧又是白纸，用户
      // 感知即「突然失忆」。命中判定（曾 resume + id 变了 + 本地有历史 + 非分支
      // 会话）就把当前历史序列化进 contextSeed，下一条 prompt 自动附带重播。
      // 已有种子本就是这次的全量历史（startsWith 命中，重复重启/重入）不重复灌；
      // 只是合流/迁移一句话注记（或旧版 note-only 残留）则前置全量历史、注记
      // 保留在尾部。
      // 分支会话（parentId/chained）此前一律不补种 —— 它们 fork 时已带 contextSeed，
      // 再灌会双份。但**原生 transcript 交接**的分支（codec：种子不在 meta 里，直接
      // 写引擎原生会话文件）与「种子已被首条 prompt 清空」的后续降级都**没有待注入
      // 种子**：此刻引擎侧白纸、本地却有完整历史，不补就是无声失忆（分割线还宣称
      // 「原生交接 N 轮」）。故放开为「无待注入种子时，分支会话同样补」。
      const pendingSeed = s.meta.contextSeed;
      // 「分支会话」判据必须排除赛马角色会话：角色会话自 2026-09-25 起带
      // parentId（宿主家族挂接，供排序期家族冒泡），但它**不是 fork 分支**
      // —— 它的 contextSeed 是引擎初始化种子而非继承历史，不适用「分支已带
      // 种子、再灌即双份」的豁免。漏排会让角色会话在种子未消费时丢掉补种。
      const isForkBranch = (!!s.meta.parentId && !s.meta.raceId) || !!s.meta.chained;
      // 同一会话的**两种表示**：omp 的 resume 主锚是会话文件路径，而原生交接
      // 落盘的是 codec 合成的引擎会话 id（适配器恢复后回报路径）。直接 !== 会把
      // **成功**的恢复误判成降级 —— 既弹假警报「未能恢复自己的会话记录」，又把
      // 整份历史重播进已恢复的会话（2026-10-17 实测：125k 字符种子叠在 838k 字符
      // 原生转录上 → 上下文翻倍超窗）。判据见 `sameOmpSessionRef`。
      const continuedSession =
        !!priorEngineSessionId &&
        (priorEngineSessionId === engineSessionId ||
          (s.meta.engine === 'omp' && sameOmpSessionRef(s.meta.cwd, priorEngineSessionId, engineSessionId)));
      if (
        wasResume &&
        priorEngineSessionId &&
        !continuedSession &&
        (!pendingSeed || !isForkBranch) &&
        startupFacts.hasHistory
      ) {
        // 序列化与预算口径收在 seedHistoryFor（**单一实现**：协议级注入失败回落
        // 也走同一句 —— 两处必须给同一份历史完整度）。
        // await：该方法现为 async（窗口可能要异步解析），且下面要拿它的真账做披露。
        const seeded = await this.seedHistoryFor(s.meta.id);
        if (seeded.wrote) {
          log.warn('session', 'engine resume silently downgraded to a fresh session — history serialized into contextSeed', {
            sessionId: s.meta.id,
            engine: s.meta.engine,
            priorEngineSessionId,
            engineSessionId,
            contextSeedChars: s.meta.contextSeed?.length ?? 0,
            budget: seeded.budget,
          });
          // **降级不静默**：引擎侧上下文确实丢了，必须让用户知道丢了什么、还剩什么。
          // 走既有 appendSystemNote（→ noteAppended → 手机端 refetch），双端零新 UI。
          await this.announceSeedDowngrade(s.meta.id, s.meta.engine, seeded.stats, seeded.budget);
        }
      }
      // 收尾段还有两次 await（原生交接注入 / 降级补种）—— 复位可能落在其中：状态
      // 回写前再比对一次世代号，已复位会话不得被标成 idle（close 已置 closed、适配器
      // 也已由 close dispose，此处只负责不回写）。
      if ((s.runtimeGen ?? 0) !== genAtStart) {
        log.info('session', 'engine runtime start raced reset, skipping status writeback', {
          sessionId: s.meta.id,
          engine: s.meta.engine,
        });
        return;
      }
      s.meta.status = 'idle';
      this.persistMetas();
      log.info('session', 'engine runtime ready', {
        sessionId: s.meta.id,
        engine: s.meta.engine,
        engineSessionId,
        resumed: wasResume,
        ms: Date.now() - startTs,
      });
      void this.seedUsageOnStart(s, startupFacts).catch((err) => {
        log.warn('session', 'usage seed on start failed', { sessionId: s.meta.id }, err);
      });
      this.forward(s.meta.id, { type: 'session.status', status: 'idle' });
      // 新 adapter 常驻后立即做一次 LRU 收口：一次浏览大量会话时不用
      // 等 30s 周期扫描，超出上限的旧 idle 进程当场释放。
      this.sweepIdleAdapters();
    } catch (err) {
      // close() detached us mid-start（失败版，成功路径见上方自毁检查）：
      // 典型 = starting 窗口点回退 → undo 的 close dispose 了在途握手的
      // adapter → 迟到的启动失败。此刻 undo 已完成（消息截断、engineSessionId
      // 清空），回写 error 状态 + 红错会污染已回退干净的会话 — 静默收尾，
      // 下次 prompt 走全新启动。
      // 世代号判据同时覆盖「close 落在 buildAdapter 窗口、且 buildAdapter 直接
      // 抛错」的序：那时 adapter 尚未赋值，引用判据看不见 close，红错照样会写。
      if ((s.runtimeGen ?? 0) !== genAtStart || (adapter !== undefined && s.adapter !== adapter)) {
        log.info('session', 'engine runtime start raced close, late failure dropped', {
          sessionId: s.meta.id,
          engine: s.meta.engine,
          ms: Date.now() - startTs,
        });
        if (adapter) await adapter.dispose().catch(() => undefined);
        return;
      }
      // ★ 模型失效自愈（2026-10-17）：`models.yml` 改过之后，会话落盘的 modelId 可能
      //   变成不存在的 slug，omp 家族启动必失败（引擎原文 `Model "…" not found` → exit 1）
      //   —— 过去只能手改模型，9 个会话同时中招。此处按引擎原文判据回退到「引擎默认
      //   模型 → 目录首项」并**只重试一次**；改写全程留痕，模型选择器随事件同步。
      if (healBudget > 0) {
        const healed = await this.healUnavailableModel(s, err, genAtStart);
        // heal 内部拉目录是 await（冷缓存上限 15s）：close/undo 可能落在其中。递归会
        // **重新取世代号**（入口闸口届时恒等失效）→ 继续收尾（含失败上报）前必须复检，
        // 已复位会话不得被标 error / 被复活（2026-10-17 对抗审核实证）。
        if ((s.runtimeGen ?? 0) !== genAtStart || this.sessions.get(s.meta.id) !== s) {
          log.info('session', 'model heal raced close, late failure dropped', {
            sessionId: s.meta.id,
            engine: s.meta.engine,
          });
          if (adapter) await adapter.dispose().catch(() => undefined);
          return;
        }
        if (healed) {
          this.flushBackgroundUsage(s.meta.id, adapter ?? s.adapter);
          s.adapter = undefined;
          if (adapter) await adapter.dispose().catch(() => undefined);
          // dispose 同样是 await：同一个竞态窗口。递归前最后一次复检（中间无 await，
          // close 插不进来）。
          if ((s.runtimeGen ?? 0) !== genAtStart || this.sessions.get(s.meta.id) !== s) {
            log.info('session', 'model heal retry raced close, dropped', {
              sessionId: s.meta.id,
              engine: s.meta.engine,
            });
            return;
          }
          return this.startRuntimeInner(s, healBudget - 1);
        }
      }
      this.flushBackgroundUsage(s.meta.id, adapter ?? s.adapter);
      s.adapter = undefined;
      this.reportRuntimeStartFailure(s.meta, Date.now() - startTs, err, adapter ? 'start' : 'build');
      if (adapter) await adapter.dispose().catch(() => undefined);
      throw err;
    }
  }

  /** 运行时启动失败的统一收尾（inner catch 与 spawn 前置闸口共用）：
   *  error 状态 + 日志 + 渲染层双事件。归因走 `attributeStartupError()`，
   *  不再硬编码 source:'client'。 */
  private reportRuntimeStartFailure(
    meta: SessionMeta,
    ms: number,
    err: unknown,
    stage: 'preflight' | 'build' | 'start' | 'unknown',
  ): void {
    meta.status = 'error';
    this.persistMetas();
    this.forward(meta.id, { type: 'session.status', status: 'error' });
    const attribution = attributeStartupError(err, stage);
    const stack = err instanceof Error && err.stack ? redactErrorRaw(err.stack).slice(0, 4_000) : undefined;
    log.error('session', 'engine runtime start failed', {
      sessionId: meta.id,
      engine: meta.engine,
      ms,
      cause: attribution.detail.cause,
      impact: attribution.detail.impact,
      phase: attribution.detail.phase,
      code: attribution.detail.code,
      errorName: err instanceof Error ? err.name : typeof err,
      message: attribution.message,
      ...(stack ? { stack } : {}),
    });
    this.forward(meta.id, {
      type: 'error',
      source: attribution.detail.source ?? 'client',
      message: attribution.message,
      detail: attribution.detail,
      transient: false,
    });
  }

  /**
   * 模型失效自愈（2026-10-17 实机事故后的产品级修复；判据见 `./modelHeal`）。
   *
   * 只在**引擎原文**明确说 `Model "…" not found` 时生效，且只对 omp
   * （同一目录、同一错误格式，目录可离线拉取）。其它引擎维持原有失败语义，不猜。
   *
   * @param genAtStart 本次启动取的世代号：目录拉取是 await，回来时要确认会话没被
   *                  close/undo/delete（写 meta / 下发事件都不得落在已复位会话上）。
   * @returns true = 已改写 `meta.modelId`（调用方重试一次），false = 不能自愈。
   */
  private async healUnavailableModel(s: LiveSession, err: unknown, genAtStart: number): Promise<boolean> {
    const engine = s.meta.engine;
    if (engine !== 'omp') return false;
    // 用户 setModel 在途（desiredModel）：显式选择优先，别和用户抢。启动失败若正是
    // 他刚选的模型，等这条链失败收尾后由下一次启动带新预算再自愈。
    if (s.desiredModel) return false;
    const msg = err instanceof Error ? err.message : String(err);
    if (!isModelNotFoundError(msg)) return false;
    try {
      // **强制重拉**：本次事故就是 provider 前缀整族改名（`wb/global:*` → `wb/g:*`），
      // 进程级缓存可能是改名**之前**水合的 —— 那时缓存里每个 slug 都已不存在，
      // 用缓存挑「替代模型」等于把唯一一次重试浪费在另一个死 slug 上。
      const catalog = await fetchOmpCatalogCached(true);
      if ((s.runtimeGen ?? 0) !== genAtStart || this.sessions.get(s.meta.id) !== s) return false;
      const slugs = (catalog?.models ?? []).map((m) => m.slug);
      const preferred = this.settings.get().engineDefaults?.[engine]?.modelId;
      const next = pickReplacementModel(s.meta.modelId, preferred, slugs);
      if (!next) return false;
      log.warn('session', 'model unavailable → healed to fallback', {
        sessionId: s.meta.id,
        engine,
        from: s.meta.modelId,
        to: next,
      });
      // 走统一事件入口（与适配器真实事件同一条路径）：meta 回写、runtimeSnap、
      // 上下文窗口同步、双端广播都在 onEngineEvent 里，不另开旁路 —— 否则手机端
      // 快照会短暂停在死模型上（2026-10-17 对抗审核次要项）。
      this.onEngineEvent(s.meta.id, { type: 'models.update', current: next, available: slugs });
      this.persistMetas();
      return true;
    } catch (e) {
      log.warn('session', 'model heal skipped: catalog unavailable', { sessionId: s.meta.id, engine }, e);
      return false;
    }
  }

  /** cwd 绑死引擎：用户显式换 cwd 前若 engineSessionCwd 缺省，先钉在旧 cwd 上 ——
   *  否则 `cwdBoundResumeBlocked` 会放行 resume，适配器的 location 对账会把
   *  meta.cwd 倒回引擎旧目录（用户显式切换被静默覆盖）。 */
  private pinEngineSessionCwd(s: LiveSession): void {
    if (CWD_BOUND_SESSION_ENGINES.has(s.meta.engine) && !s.meta.engineSessionCwd) {
      s.meta.engineSessionCwd = s.meta.cwd;
    }
  }

  /** 会话是否运行在应用自管的 scratch 目录（纯聊天会话；含其 fork 继承父会话
   *  scratch 目录的情况）。这类目录不属于用户工作区：不进信任门、缺失可原地重建。 */
  private isScratchChatDir(meta: SessionMeta): boolean {
    if (meta.chatMode === 'work' || !meta.cwd) return false;
    return workspacePathKey(meta.cwd).startsWith(`${workspacePathKey(this.scratchRoot())}/`);
  }

  /** spawn 前工作目录预检（全引擎统一闸口）：
   *  - 自管 scratch 目录（纯聊天）缺失 → 按原路径重建（cwd 不变，resume 锚点
   *    不受影响；内容本就是可再生的会话沙箱），信任门随后跳过（非用户工作区）。
   *  - 用户工作目录缺失/被文件顶替 → 抛 WorkspaceMissingError（人话+路径）。
   *  探测走异步 stat（死网络盘上不冻结主进程）；无法判定（EACCES/超时）放行。 */
  private async ensureWorkspaceDirReady(meta: SessionMeta): Promise<void> {
    if (meta.chatMode !== 'work' && (!meta.cwd || this.isScratchChatDir(meta))) {
      const dir = meta.cwd || this.scratchDirOf(meta.id);
      try {
        await mkdirAsync(dir, { recursive: true });
        meta.cwd = dir;
      } catch (err) {
        // 同名文件占位（recursive mkdir 仅在路径上有非目录时抛 EEXIST）：
        // 归一为类型化错误（与用户工作目录「被文件顶替」同一心智）。
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new WorkspaceMissingError(dir, 'file');
        // 其余重建失败（userData 盘不可写等）原样上抛 —— 与目录缺失是两回事。
        log.warn('session', 'scratch dir recreate failed', { sessionId: meta.id }, err instanceof Error ? err : undefined);
        throw err;
      }
      return;
    }
    if (meta.cwd) await assertSpawnCwd(meta.cwd);
  }

  /** 判断一个已存在的 adapter 是否可以安全挂起。只挂起完全空闲的会话：
   *  running/starting/awaiting、在途投递、活跃 goal、后台任务账本非零、
   *  赛马角色与 sidechat 分支都不在候选内。挂起只 dispose 进程，保留
   *  engineSessionId 与磁盘历史，下次发送会懒唤醒并续接。 */
  private canSuspendAdapter(s: LiveSession): boolean {
    if (!s.adapter || s.starting) return false;
    if (s.meta.status !== 'idle') return false;
    const id = s.meta.id;
    if (!this.policyOf(s.meta).suspendable) return false;
    if (this.dispatchingCount.has(id)) return false;
    if (this.pendingDispatchAborts.has(id)) return false;
    if (this.steerEcho.hasPending(id)) return false;
    if (this.historyVisionSkips.has(id)) return false;
    if (this.undoingSessions.has(id)) return false;
    if (this.turnOpen.has(id)) return false;
    if (this.goalStatus.get(id) && this.goalStatus.get(id) !== 'complete') return false;
    if (s.bgAlive > 0 || s.bgPending > 0) return false;
    return true;
  }

  /** 空闲 adapter 的 LRU + TTL 收口。候选按最近使用时间从旧到新排序：
   *  先挂起超过 TTL 的，再挂起超出常驻上限的最旧若干。dispose 前先摘
   *  adapter 引用（与 close 同规则：dispose 迟到事件不得回写状态）。 */
  private sweepIdleAdapters(): void {
    const now = Date.now();
    const idle = [...this.sessions.values()]
      .filter((s) => this.canSuspendAdapter(s))
      .sort((a, b) => a.adapterLastUsedAt - b.adapterLastUsedAt);
    if (idle.length === 0) return;

    const expired = idle.filter((s) => now - s.adapterLastUsedAt >= this.ADAPTER_IDLE_TTL_MS);
    // 以「最终常驻不超过 MAX_RESIDENT_ADAPTERS」为目标取最旧 N 个，再与
    // TTL 到期集合取并集 —— 防止 expired 恰好在排序中段时多挂/漏挂。
    const totalToSuspend = Math.max(0, idle.length - this.MAX_RESIDENT_ADAPTERS);
    const overCap = idle.slice(0, totalToSuspend);
    const selected = new Set([...expired, ...overCap]);
    for (const s of selected) {
      this.suspendAdapter(s, 'idle-sweep');
    }
  }

  /** 挂起单个会话的引擎进程（dispose adapter，保留 engineSessionId 与磁盘历史，
   *  下次发送懒唤醒并按原会话续接）。调用方必须已确认 canSuspendAdapter。
   *  摘引用先于 dispose（同 close 规则）：dispose 的迟到事件不得回写状态。 */
  private suspendAdapter(s: LiveSession, reason: string): void {
    const adapter = s.adapter;
    if (!adapter) return;
    // 挂起 = 该 adapter 即将 dispose，池随对象消失。**池非空恰出现在「看起来空闲」
    // 的状态**（回合已收尾、账本或已归零、status=idle：前台子代理从不 bg.register，
    // 后台卡也可能先 settle 而子代理仍在产帧）—— 故不能只靠 canSuspendAdapter 的
    // bgAlive/bgPending 守卫来间接保护它，必须在这里显式冲账。
    this.flushBackgroundUsage(s.meta.id, adapter);
    s.adapter = undefined;
    log.info('session', 'suspending engine adapter', {
      sessionId: s.meta.id,
      engine: s.meta.engine,
      reason,
      engineSessionId: s.meta.engineSessionId,
    });
    // dispose 只是派单（Windows taskkill / POSIX 信号返回时进程通常还没死）。
    // 旧行为是 10 分钟 TTL 后挂起，几乎不会撞上；新特性把挂起提前到「改设置
    // 即刻」，用户完全可能改完立刻发消息 —— 登记在案，让下一次 spawn 串行等。
    const id = s.meta.id;
    const done = adapter.dispose().catch((err) => {
      log.warn('session', 'engine adapter dispose failed', { sessionId: id, engine: s.meta.engine }, err);
    });
    const tracked = done.then(() => {
      if (this.adapterDisposals.get(id) === tracked) this.adapterDisposals.delete(id);
    });
    this.adapterDisposals.set(id, tracked);
    // 消息库同步淘汰（淘汰必先快照，messageStore 内部保证）：挂起即长期空闲，
    // 内存驻留失去意义；下次任何读取按磁盘快照+journal 懒加载回来。
    void this.messageStore.evict(id);
  }

  /** 下一次 spawn 前等上一次挂起的 dispose 真正落地（超时兜底，绝不悬挂）。 */
  private async awaitAdapterDisposal(sessionId: string): Promise<void> {
    const pending = this.adapterDisposals.get(sessionId);
    if (!pending) return;
    await Promise.race([pending, new Promise<void>((r) => setTimeout(r, ADAPTER_DISPOSE_WAIT_MS))]);
  }

  /** 引擎 → 待生效的子代理配置变更（会话级：codex/omp）。
   *  spawn 级配置（--config / -c agents.*）只在进程启动时读入，所以「让改动
   *  生效」= 让当前进程结束：空闲时立即挂起（下次发送懒唤醒，原生续接不丢
   *  上下文），在执行中则留着，等该引擎回到空闲再挂起。 */
  private readonly subagentApplyPending = new Map<EngineId, Set<string>>();

  /** 共享 server 引擎（opencode/kimi）的待生效标记：全局作用域，改一份影响该
   *  引擎全部会话，所以要等**该引擎任一会话都不在跑**才允许重启 server。 */
  private readonly sharedSubagentApplyPending = new Set<EngineId>();
  /** 各引擎最近一次下发的证据档（ack = 引擎回执 / assumed = 只算已投递）。
   *  由适配器的 subagents.update 事件写入（SSOT 在主进程），随 apply 状态一起推送。 */
  private readonly subagentEvidence = new Map<EngineId, 'ack' | 'assumed'>();

  /** 标记子代理配置「待生效」。两处调用：设置变更（全局角色表）与会话覆盖变更。
   *  hotApply 引擎（claude）不入队 —— 它回合边界自会下发。 */
  private markSubagentApplyPending(engine: EngineId, onlySessionId?: string): void {
    const cap = subagentCapability(engine);
    if (!cap || cap.hotApply) return; // claude：回合边界下发，无可等待窗口
    if (cap.scope === 'global') {
      // 共享 server：不是挂起某个会话，而是等全引擎空闲后重启 server。
      this.sharedSubagentApplyPending.add(engine);
      this.flushSharedSubagentApply(engine);
      return;
    }
    let set = this.subagentApplyPending.get(engine);
    if (!set) {
      set = new Set();
      this.subagentApplyPending.set(engine, set);
    }
    // 只指定单会话（会话级覆盖）时只盯它；全局角色表变更盯该引擎全部会话。
    // 赛马角色 / sidechat 分支恒不可挂起（canSuspendAdapter 明拒）：收进待生效集
    // 只会让 pending 永不归零（设置页永远挂着「N 个对话」、完成反馈永不触发），
    // 而它们的进程本就不该为配置变更被杀 —— 留给自身生命周期自然读新配置。
    for (const [id, s] of this.sessions) {
      if (s.meta.engine !== engine) continue;
      if (!this.policyOf(s.meta).suspendable) continue;
      if (onlySessionId && id !== onlySessionId) continue;
      set.add(id);
    }
    this.flushSubagentApplyPending(engine);
  }

  /** 该引擎是否所有会话都可安全停 engine（共享 server 重启的前置条件）。 */
  private engineFullyIdle(engine: EngineId): boolean {
    return this.engineBusySessions(engine) === 0;
  }

  /** 该引擎当前「挡着共享 server 换代」的会话数（一条真源：既做换代判据，
   *  也做 UI 报数）。启动窗口（adapter 尚未赋值，如 kimi 在 buildAdapter 里先
   *  ensure() KAP server）必须算忙 —— 否则会把正在握手的 server 停掉，把启动
   *  打成「KAP unavailable」并让该会话永久降级到 ACP。无 adapter 的（未启动/
   *  已挂起）不阻塞：它们的下次 spawn 天然读新配置。 */
  private engineBusySessions(engine: EngineId): number {
    let busy = 0;
    for (const s of this.sessions.values()) {
      if (s.meta.engine !== engine) continue;
      // 进程已退出（closed）：早已不在跑，不挡换代（stop 对已停的 host 是幂等空操作）。
      if (s.meta.status === 'closed') continue;
      if (s.starting || s.meta.status === 'starting') {
        busy++;
        continue;
      }
      if (s.adapter && !this.canSuspendAdapter(s)) busy++;
    }
    return busy;
  }

  /** 共享 server 引擎：全引擎空闲时重启 server 让新配置生效（引擎侧会话
   *  持久化 + adapter 懒重连，重启无损）。忙则留待 idle 事件再试。 */
  private flushSharedSubagentApply(engine: EngineId): void {
    if (!this.sharedSubagentApplyPending.has(engine)) return;
    if (!this.engineFullyIdle(engine)) {
      this.notifySubagentApply(engine);
      return;
    }
    // kimi 复用用户自跑的 web 实例时：进程不归我们杀、配置也写不进去
    //（patchSecondaryModel 对外部实例直接跳过）。此时绝不能报「已生效」——
    // 清掉排队标记并转 degraded，渲染层改提示「外部实例接管中，未应用」。
    if (engine === 'kimi' && this.kapHost.adoptedExternal) {
      this.sharedSubagentApplyPending.delete(engine);
      log.warn('session', 'kimi subagent config not applied (external kimi web adopted)');
      this.notifySubagentApply(engine); // degraded 由实时判据给出
      return;
    }
    this.sharedSubagentApplyPending.delete(engine);
    // 让 host 换代重启（下次 ensure 用新配置起进程）。异常不阻塞设置保存。
    try {
      if (engine === 'opencode') this.opencodeHost.stop();
      else if (engine === 'kimi') this.kapHost.stop();
    } catch (err) {
      log.warn('session', 'shared engine restart for subagent config failed', { engine }, err);
    }
    // 注：kimi 挂连中的 WS adapter 会在 ~1s 退避后重连到新端口（KimiKapAdapter 的
    // close→ensure→游标续订路径）；窗口内恰好发 prompt 会打向已死 origin，靠
    // turnRetry 瞬时重试自愈 —— 已知窗口，不为此把 idle 会话一并挂起。
    log.info('session', 'shared engine restarted for subagent config', { engine });
    this.notifySubagentApply(engine);
  }

  /** 尽力让待生效配置落地：能挂起的立刻挂起，剩下的留到空闲（sweep / 回合收尾
   *  会再次调用）。挂起是幂等且可重复的 —— 挂起后会话不再计入待生效。 */
  private flushSubagentApplyPending(engine: EngineId): void {
    const set = this.subagentApplyPending.get(engine);
    if (!set) return;
    for (const id of [...set]) {
      const s = this.sessions.get(id);
      if (!s) {
        set.delete(id);
        continue;
      }
      // 无 adapter（未启动/已挂起）或引擎进程已退出（closed）= 本就不在跑：
      // 下次启动天然读新配置，直接摘掉，别让它把 pending 永远顶在那儿。
      if (!s.adapter || s.meta.status === 'closed') {
        set.delete(id);
        continue;
      }
      // 有进程但此刻不可安全挂起（回合在跑 / 后台子代理在跑 / 等审批）→ 留着。
      if (!this.canSuspendAdapter(s)) continue;
      this.suspendAdapter(s, 'subagent-config-change');
      set.delete(id);
    }
    if (set.size === 0) this.subagentApplyPending.delete(engine);
    this.notifySubagentApply(engine);
  }

  /** 生效进度推送出口（注册见 index.ts：同时转发渲染层与在线手机端）。
   *  pending=0 表示该引擎已无待生效会话（已挂起 / 已重启 / 本就空闲）。 */
  onSubagentApplyStatus: ((status: SubagentApplyStatus) => void) | undefined;

  /** 该引擎此刻是否「改得动但写不进对方进程」/「想清除但清不掉」：
   *
   *  - `external`：kimi 复用用户自跑的 web 实例，且确实配了统一子代理模型
   *    （inherit 时没有要写的东西，不算降级）。
   *  - `residual`：本应用想要「跟随引擎默认」（未配），但引擎侧**仍残留**统一模型。
   *    成因是引擎硬限制（POST /config 是 deepMerge，实测无任何 payload 能删掉
   *    `[secondary_model]`，而 `default_model` 单独存在即构成隐式池）—— 一旦写过
   *    就回不去。此时子代理仍绑定残留模型，UI 绝不能显示「跟随引擎默认」了事。 */
  private subagentApplyDegradedFor(engine: EngineId): 'external' | 'residual' | undefined {
    if (engine !== 'kimi') return undefined;
    if (this.kimiSecondaryModelConfig(this.settings.get()) !== undefined) {
      return this.kapHost.adoptedExternal === true ? 'external' : undefined;
    }
    return this.kapHost.hasResidualSecondary === true ? 'residual' : undefined;
  }

  /** 单引擎生效状态的唯一计算点（推送与快照共用：分两处各算一套必然漂移）。 */
  private computeSubagentApplyStatus(engine: EngineId): SubagentApplyStatus {
    let pending: number;
    if (subagentCapability(engine)?.scope === 'global') {
      // 共享 server：报「还有几个会话在跑」——它们空闲后才会重启 server。
      pending = 0;
      // 与 engineFullyIdle 同源：启动窗口也算「挡着换代」，否则会显示「已生效」
      // 而实际还在等该会话起来。
      if (this.sharedSubagentApplyPending.has(engine)) pending = this.engineBusySessions(engine);
    } else {
      pending = this.subagentApplyPending.get(engine)?.size ?? 0;
    }
    const evidence = this.subagentEvidence.get(engine);
    const degraded = this.subagentApplyDegradedFor(engine);
    return {
      engine,
      pending,
      // degraded 保持布尔（既有线协议形状不变）；成因另附，旧端忽略即可。
      degraded: degraded !== undefined,
      ...(degraded ? { degradedReason: degraded } : {}),
      ...(evidence ? { evidence } : {}),
    };
  }

  private notifySubagentApply(engine: EngineId): void {
    try {
      this.onSubagentApplyStatus?.(this.computeSubagentApplyStatus(engine));
    } catch (err) {
      log.warn('session', 'subagent apply status push failed', { engine }, err);
    }
  }

  /** 全量快照：**每个有子代理能力的引擎都出条目**（含 pending=0 的）。
   *  与 pushSubagentApplyStatus 的区别是语义而非范围 —— 那个是给同进程渲染层
   *  重载用的增量回放（只枚举非零项，天然不会残留），而远程客户端要的是「整表
   *  替换」：断线期间已归零的引擎必须由快照里的 0 项清掉，否则设置页会一直挂着
   *  永不收敛的假排队。 */
  subagentApplyStatusSnapshot(): SubagentApplyStatus[] {
    return SUBAGENT_CAPABLE_ENGINES.map((engine) => this.computeSubagentApplyStatus(engine));
  }

  /** 某会话此刻是否仍挡着「它自己的改动」生效（会话级引擎：codex/omp）。
   *  与引擎级 pending 计数分开：A 空闲即挂起落地后，B 仍在跑的排队不该把
   *  「A 的改动已生效」说成等待。 */
  subagentApplyPendingFor(engine: EngineId, sessionId: string): boolean {
    return this.subagentApplyPending.get(engine)?.has(sessionId) === true;
  }

  /** 渲染层重载（窗口重开 / did-finish-load）后回放待生效状态：pending 是主进程
   *  内存态，不主动推就永远看不到 —— 状态行会凭空消失，而且真正落地时的
   *  「已生效」反馈也会因渲染层以为 was=0 而丢掉。 */
  pushSubagentApplyStatus(): void {
    // 「当前确实未应用」的引擎也要回放（外部实例可能是在改设置之后才接管的）。
    const degradedNow = (['kimi'] as EngineId[]).filter((e) => this.subagentApplyDegradedFor(e));
    const engines = new Set<EngineId>([
      ...this.subagentApplyPending.keys(),
      ...this.sharedSubagentApplyPending,
      ...degradedNow,
      ...this.subagentEvidence.keys(),
    ]);
    for (const engine of engines) this.notifySubagentApply(engine);
  }

  /** 引擎回到空闲 / 回合收尾时的统一收口：会话级挂起 + 共享 server 重启
   *  + 排队中的引擎 CLI 升级（用户点了升级但当时有对话在跑）。 */
  private flushEngineSubagentApply(engine: EngineId): void {
    if (this.sharedSubagentApplyPending.has(engine)) this.flushSharedSubagentApply(engine);
    else this.flushSubagentApplyPending(engine);
    // 引擎 CLI 升级的排队收口：与本钩子同源（会话转 idle / 后台账本归零），
    // 因为「何时可以停引擎进程」正是同一个判据（engineCliUpdateBlockers === 0）。
    // 依赖由组合根注入（engine 层不反向依赖 ipc/组合根）。
    this.onEngineIdleForCliUpdate?.(engine);
  }

  /** 引擎 CLI 升级的排队收口钩子（组合根接线：flushQueuedEngineCliUpdate）。
   *  未接线时（单测/未启用）静默跳过。 */
  onEngineIdleForCliUpdate: ((engine: EngineId) => void) | undefined;

  /** 会话关闭/删除：从待生效集合摘除（进程都没了，无需再挂起），防 pending 计数虚高
   *  （设置页「N 个对话执行结束后自动生效」会一直挂着不收敛）。 */
  private pruneSubagentApplyPending(sessionId: string): void {
    for (const [engine, set] of this.subagentApplyPending) {
      if (!set.delete(sessionId)) continue;
      if (set.size === 0) this.subagentApplyPending.delete(engine);
      this.notifySubagentApply(engine);
    }
  }

  /**
   * 单独取消**运行中的后台子代理**（不打断主回合；只对实现了 `cancelSubagent` 的
   * 适配器可用）。
   *
   * 为什么不在 `cancel()` 里做：主停止是「停本回合」，后台子代理按引擎设计跨回合
   * 存活；把两者绑在一起会让「中止后后台结果自动接上」这条能力消失。逐子代理取消
   * 是独立动作（卡上 `content.subagent.ids` 的来源见适配器）。
   *
   * 引擎对已结束/未知 id 返回 no-op 成功（不是错误）：调用方按「已结束」提示。
   * 批量卡一次取消一批，单个失败不拖累其余 id，三类计数如实回传。
   */
  async cancelSubagents(
    sessionId: string,
    subagentIds: string[],
  ): Promise<{ cancelled: number; noop: number; failed: number }> {
    const s = this.require(sessionId);
    const adapter = s.adapter;
    if (!adapter?.cancelSubagent) {
      throw new Error(L('该引擎不支持单独取消子代理', 'This engine does not support cancelling a subagent'));
    }
    const ids = [...new Set(subagentIds.filter((id) => typeof id === 'string' && id.length > 0))];
    let cancelled = 0;
    let noop = 0;
    let failed = 0;
    for (const id of ids) {
      try {
        if (await adapter.cancelSubagent(id)) cancelled += 1;
        else noop += 1;
      } catch (err) {
        failed += 1;
        log.warn('session', 'subagent cancel failed', { sessionId, subagentId: id }, err);
      }
    }
    log.info('session', 'subagent cancel requested', { sessionId, ids: ids.length, cancelled, noop, failed });
    return { cancelled, noop, failed };
  }

  async cancel(sessionId: string): Promise<CancelSessionResult> {
    log.info('session', 'turn cancel requested', { sessionId });
    const s = this.require(sessionId);
    this.cancelTurnRetry(sessionId, 'user-cancel');
    let goalPauseFailed = false;
    // 投递期点停止：先把还在视觉转写/引擎启动/斜杠路由展开里的 prompt
    // 或还在转写图片的 steer 叫停。此时尚无引擎回合（prompt）时，
    // adapter.cancel 只会空跑甚至给下一回合留一个「空窗期取消」账
    // （claude 等），所以有在途投递且无活跃回合时消费掉本次停止即可。
    const pendingAborted = this.abortPendingDispatches(sessionId);
    const activeTurn = s.meta.status === 'running' || s.meta.status === 'awaiting';
    // goal 首回合命令在途（goalDispatchInFlight 且尚未被 abort）时，session
    // status 还是 idle：此时点停止同样要 pause goal，否则 init 到了只 interrupt
    // 第一个回合、goal 本体仍 active，Stop hook 可能继续自起续跑。
    const goalCommandInFlight = !pendingAborted && this.goalDispatchInFlight.has(sessionId);
    // 官方 codex 客户端行为（TUI pause_active_goal_for_interrupt）：中断时
    // 有活跃 goal 一并暂停 —— 否则 codex 回合中断后 idle 会立刻自动重启
    // goal 续跑，「停止」看起来无效。（kimi 引擎中断会自己 pauseOnInterrupt，
    // 多发一次 pause 无害且幂等。）
    if ((activeTurn || goalCommandInFlight) && this.goalStatus.get(sessionId) === 'active' && s.adapter?.controlGoal) {
      // pause 失败/超时都不能拖住停止 —— 引擎卡死时停止按钮必须照样可用，
      // 3s 上限后照常 interrupt（暂停失败的最坏结果是续跑再起，再点一次即可）。
      let pauseRejected = false;
      const pause = s.adapter.controlGoal('pause').catch((err) => {
        pauseRejected = true;
        log.warn('session', 'goal pause on cancel failed', { sessionId, error: String(err) });
      });
      const settled = await Promise.race([
        pause.then(
          () => 'ok' as const,
          () => 'err' as const,
        ),
        new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 3000)),
      ]);
      // 超时 = 未确认暂停成功（引擎卡在 goal 续跑里），照算软失败并回传 UI；
      // reject 由 pauseRejected 捕获，同样不能静默。
      goalPauseFailed = pauseRejected || settled === 'timeout';
    }
    if (activeTurn || !pendingAborted) {
      // 中断将真正发往引擎：记账待盖章。该回合的 turn.ended 无论被引擎按什么
      // stopReason 收尾（claude 挂起窗/注入回合被 interrupt 会按 end_turn/
      // background 收尾），都统一打 userStopped —— 渲染层队列扣留以此为据，
      // 手机端 RPC 中止（不进渲染层 stopRequested 账本）由此获得同语义。
      this.userStopPending.add(sessionId);
      await s.adapter?.cancel();
    } else {
      log.info('session', 'turn cancel consumed by pending dispatch', { sessionId });
    }
    // 停止按钮按下即收口工具执行指示：不等引擎 turn.ended 事件，避免底层
    // 工具调用悬挂时黄框一直呼吸。占用释放同回合语义（幂等）。
    this.browserTools?.turnEnded?.(sessionId);
    this.computerTools?.turnEnded?.(sessionId);
    this.computerTools?.releaseOwnerForSession?.(sessionId);
    return { goalPauseFailed: goalPauseFailed || undefined };
  }

  /** 预热：选中会话时提前唤醒引擎（已在跑则无操作），
   *  使模型/思考深度/命令等 models.update 事件即时就绪。
   *  启动失败不抛（仅预热，错误已通过 session.status 事件传给 UI）。 */
  async warmUp(sessionId: string): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (!s || s.adapter) return;
    await this.ensureRuntime(s).catch(() => undefined);
  }

  /** 会话是否仍存在（含重启后懒恢复的「已持久化待唤醒」状态）。 */
  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  /** O(1) 元数据读取：高频赛马投影/派发不得用 list() 触发全量家族排序。 */
  metaOf(sessionId: string): SessionMeta | undefined {
    return this.sessions.get(sessionId)?.meta;
  }

  /** 会话是否已归档（归档 = 只读查看态，定时任务应暂停调度）。 */
  isArchived(sessionId: string): boolean {
    return !!this.sessions.get(sessionId)?.meta.archived;
  }

  /** 会话是否正在接收/执行消息 — cron 任务在对话里继续时跳过忙会话，
   *  避免并发插话打断正在进行的回合。worktree 合流/迁移占用同视忙
   *  （cron 改走排队队列，占用结束出队）。 */
  isSessionBusy(sessionId: string): boolean {
    const s = this.sessions.get(sessionId);
    if (!s) return false;
    return s.meta.status === 'running' || s.meta.status === 'awaiting' || s.meta.status === 'starting' || this.worktreeOpsBusy.has(sessionId);
  }

  /** 自动发送会被安全门拦截的当前状态（running/awaiting；否则 null）。
   *  供赛马等主进程编排方在回显/提示前预检，避免先回显后被 prompt 拒绝。 */
  automatedPromptBlockingStatus(sessionId: string): 'running' | 'awaiting' | null {
    return automatedPromptBlockingStatus(this.sessions.get(sessionId)?.meta.status);
  }

  /**
   * Sidechat: fork an existing session into an independent branch.
   * Preferred path is the engine's native session/fork; kimi CLI 0.29.1
   * rejects it (-32601, scripts/probe-fork.mjs), so we fall back to a
   * fresh engine session seeded with the serialized parent history on
   * first prompt. Either way the full parent context is preserved (native
   * engineSessionId or contextSeed) and the folded history is copied into
   * the branch's message store so it survives restarts — but the branch
   * records forkSeedCount so SideChatPanel can hide that inherited history
   * and only render questions asked inside the branch (§4.8).
   */
  async fork(sessionId: string, opts?: { sidechat?: boolean }): Promise<SessionMeta> {
    const src = this.require(sessionId);
    await this.ensureRuntime(src);
    const id = randomUUID();
    const history = freezeTurnModelSnapshots(this.getMessages(sessionId), src.meta.modelId);
    // worktree 会话的 fork = 开新方向（用户决策 2026-09-06）：前置解析新检出与翻译后 cwd，
    // 以便文件级原生分叉（claude / omp）直接落到目标目录对应的存储分区。
    let forkedWorktree: SessionWorktree | undefined;
    let forkedWarnings: string[] = [];
    let cwd = src.meta.cwd;
    let workspaceRoots = src.meta.workspaceRoots;
    if (src.meta.worktree) {
      const fk = await worktreeService.forkFrom(src.meta.worktree, src.meta.engine);
      forkedWorktree = fk.worktree;
      forkedWarnings = fk.warnings;
      await worktreeService.markOwnership(forkedWorktree, { sessionId: id, engine: src.meta.engine }).catch((err) => {
        log.warn('worktree', 'ownership mark failed on fork', { sessionId: id }, err instanceof Error ? err : undefined);
      });
      const translate = (p: string): string => fk.pathMap.find((m) => isSameWorkspacePath(m.from, p))?.to ?? p;
      cwd = translate(cwd);
      workspaceRoots = workspaceRoots?.map(translate);
    }
    const fileFork = prepareFileLevelFork(src.meta, cwd, this.usageSnapshotFor(sessionId));
    const hasFileFork = !!(fileFork.engineSessionId || fileFork.forkPendingFromId);
    // **cwd 变更的分支不得走源进程内的 clone**：Pi 的 clone 继承源会话头里的 cwd，
    // 分支 UI 显示 B 而 read/bash/edit/write 仍在 A（worktree 隔离与归属双破坏）。
    // 对 cwd 绑定引擎改用惰性分叉（`forkSource()` → 分支首启 `--fork`），官方
    // `SessionManager.forkFrom` 以**目标 cwd** 重建会话头（session-manager.ts）。
    // 无 forkSource 时落到 useSeed 分支（B 里新建会话 + 历史种子），同样安全。
    const cwdChanged = !isSameWorkspacePath(cwd, src.meta.cwd);
    const preferLazyFork = cwdChanged && CWD_BOUND_SESSION_ENGINES.has(src.meta.engine);
    const native =
      !fileFork.parentOverflowing && !hasFileFork && !preferLazyFork && src.adapter?.fork
        ? await src.adapter.fork()
        : null;
    const lazyFork =
      !fileFork.parentOverflowing && !hasFileFork && !native && src.adapter?.forkSource
        ? await src.adapter.forkSource()
        : null;
    const useSeed = !(native || hasFileFork || lazyFork);
    const effectiveHistory = useSeed
      ? (await resolveCompactedHistory(src.meta, history, (sid) => this.sessions.get(sid)?.meta)).messages
      : history;
    const seedImages = useSeed
      ? await this.transcribeHistoryImagesFor(id, src.meta.engine, this.visionModelId(src.meta.engine, src.meta.modelId), effectiveHistory)
      : undefined;
    if (seedImages?.size) {
      const ok = [...seedImages].filter(([, d]) => d.ok).map(([p]) => p);
      if (ok.length) this.textedImages.set(id, new Set(ok));
    }
    const forkWindow = useSeed ? await this.forkWindowFor(src.meta.engine, src.meta.modelId, src.meta.contextWindow) : undefined;
    const forkBudget = useSeed ? handoverSeedBudget(forkWindow) : 0;
    // 种子里的文档附件不能只剩路径（模型读不到 PDF 内容，2026-10-29 实证）：
    // 同引擎 fork 的种子没有文件块通道 → 一律本地提取文本注入（发送侧同一实现）。
    const forkSeedHistory = useSeed
      ? (await prepareHandoverDocuments(effectiveHistory, new Set())).messages
      : effectiveHistory;
    const forkSeed = useSeed ? serializeHandoverHistory(forkSeedHistory, seedImages, forkBudget) : undefined;
    const forkAnchor = [...history].reverse().find((m) => m.kind === 'user') as
      | { id: string; text: string }
      | undefined;
    const meta: SessionMeta = {
      // Explicit field whitelist (was: ...src.meta spread, which leaked
      // archived/unread/raceId/capabilities/kimiChannel onto the branch).
      id,
      engine: src.meta.engine,
      cwd,
      chatMode: src.meta.chatMode,
      workspaceId: src.meta.workspaceId,
      workspaceRoots,
      // 隔离身份：fork（含 sidechat）一律新建独立检出（上文 forkFrom）。
      worktree: forkedWorktree ?? src.meta.worktree,
      modelId: src.meta.modelId,
      effort: src.meta.effort,
      // dsh agent preset 沿源会话（同引擎 fork/sidechat 的分支跑同一模式）。
      // 漏登记则分支丢 preset → 降级为种子重放时会落 dsh roster 默认，
      // 与源会话实跑不同模式（主路径靠适配器响应回写自愈，但种子路径不会）。
      agentPreset: src.meta.agentPreset,
        subagentOverrides: src.meta.subagentOverrides,

      // fork 沿源会话引擎：权限档也要经能力真源收敛（旧盘 Pi 会话可能残留
      // auto/yolo，直接复制会让分支在 adapter 启动前继续投影出不可用的档）。
      permissionMode: normalizePermissionMode(src.meta.engine, src.meta.permissionMode),
      planMode: planModeSupported(src.meta.engine, src.meta.agentPreset) ? src.meta.planMode : false,
      engineSessionId: fileFork.engineSessionId ?? native?.engineSessionId, // undefined → fresh session on revive
      forkPendingFromId: fileFork.forkPendingFromId ?? lazyFork?.threadId,
      forkPendingLastTurnId: lazyFork?.lastTurnId,
      title: `⑂ ${src.meta.title.replace(/^⑂ /, '')}`,
      parentId: src.meta.id,
      sidechat: opts?.sidechat || undefined, // 临时分支：不入侧栏，只活在 SideChatPanel
      chained: undefined, // 分支不折叠父会话（区别于 forkToEngine）
      // 原生分叉（native 或 claudeFork）无需重放种子；否则注入历史。
      // 装得下 → 全量档（信息无损）；装不下 → keep-prose（正文全留 + 子代理结论全留）。
      contextSeed: forkSeed?.text,
      // 交接标记（供预投递闸门豁免判据）**无条件**置位 —— 与切引擎的 keep-prose 档同口径
      //（见 forkToEngineInner 里的同名字段）。判据从「裁过东西」改成「有种子」是必需的：
      // fork 的种子同样是按窗口预算（handoverSeedBudget）算出来的，而闸门豁免只认
      //「内存回执 ∪ 该标记」，fork 这条路**从不写回执**——于是
      //   · 只被尾部硬截断（droppedTurns/droppedToolOutputs 均为 0，地板本身超预算）、或
      //   · 无损但长度落在 (replaySeedBudget, handoverSeedBudget] 区间
      // 的 fork 种子会在首发时被闸门按半窗预算**静默**收窄，而 fork 没有分割线、没有回执
      // 台账，收窄了用户与日志都看不到（正是用户口径要根除的「静默有损」）。
      ...(forkSeed?.text ? { contextSeedIsHandover: true, branchSeedTokens: estimateSeedTokens(forkSeed.text.length) } : {}),
      forkSeedCount: history.length, // 面板隐藏这段继承历史，仅显示分支内新问答
      forkAnchorId: forkAnchor?.id,
      forkAnchorText: forkAnchor?.text.replace(/\s+/g, ' ').trim().slice(0, 60) || undefined,
      // 上下文窗口：fork 不换引擎不换模型 → 父会话已解析过的窗口即分支最佳已知值，
      // 直接继承（否则分支无环，2026-10-02 报障）。父值缺失时用本次种子预算解析到的
      // 窗口补齐；两者皆无 = 诚实未知（首回合引擎实报会经 usage.update 回填）。
      contextWindow: src.meta.contextWindow ?? forkWindow,
      status: 'closed', // revived lazily on first prompt
      createdAt: Date.now(),
      updatedAt: Date.now(),
      pinned: false,
      locked: false,
    };
    this.sessions.set(id, { meta, adapter: undefined, adapterLastUsedAt: Date.now(), bgAlive: 0, bgPending: 0 });
    // sidechat 分支初始化（plan 隔离 + 引擎默认思考档）在分支落表后立即统一落定：
    // 桌面 openSidechat 与手机 sidechat.open 只消费返回的 meta，不再各自补写。
    // 普通 fork 不走这里，行为不变。
    const result = opts?.sidechat ? await this.applySidechatDefaults(meta) : meta;
    this.persistMetas();
    await this.saveMessages(id, history);
    if (forkedWarnings.length > 0) {
      const note: UnifiedMessage = {
        kind: 'system',
        id: randomUUID(),
        turnId: -1,
        text: forkedWarnings.map((w) => `⚠ ${w}`).join('\n'),
        createdAt: Date.now(),
      };
      await this.appendSystemNote(id, note);
    }
    log.info('session', 'session forked', {
      sessionId: id,
      parentId: src.meta.id,
      engine: meta.engine,
      nativeFork: !!native || fileFork.ompForkFile,
      claudeFork: fileFork.claudeForkKind,
      lazyFork: lazyFork ? lazyFork.threadId : false,
      historyMessages: history.length,
      worktreeFork: forkedWorktree?.branch,
    });
    return result;
  }

  /**
   * sidechat 分支初始化（**唯一真源**）：plan 隔离 + 引擎默认思考档。
   *
   * 桌面 `openSidechat` 与手机 `sidechat.open` 都只经 `fork({sidechat:true})`
   * 建分支 —— 初始化必须在这里一次做完，两端只消费返回值。旧实现两处各抄一份
   * （且手机端还是 fork 之后补写），新增引擎/默认档时必然漂移。
   *
   * @returns 生效后的 meta（planMode / effort 为最终值）。
   */
  private async applySidechatDefaults(meta: SessionMeta): Promise<SessionMeta> {
    // codex：分支以 plan 模式硬隔离（其余引擎的 guard/none 形态见 @shared/sidechat）。
    // setPlanMode 内部按 planModeSupported 收敛并落盘，返回值即生效值。
    if (sidechatIsolation(meta.engine) === 'plan') {
      meta.planMode = await this.setPlanMode(meta.id, true);
    }
    // 分支思考档：本程序每引擎默认优先（与 create 同链）；未配置默认则沿用
    // fork 继承的父会话已选档（不动 meta，走引擎默认解析链）。
    const defaultEffort = this.settings.get().engineDefaults?.[meta.engine]?.effort;
    if (defaultEffort) this.setEffort(meta.id, defaultEffort);
    // 以会话表里的权威 meta 收口：将来 setPlanMode / setEffort 若改为返回新
    // 对象，这里也不会把旧值漏给调用端。
    return this.sessions.get(meta.id)?.meta ?? meta;
  }

  /**
   * “换引擎继续聊”入口：同会话同目标引擎的并发请求汇合到同一个 promise。
   * 渲染层已有点击单飞锁，这里兜底覆盖双击、IPC 超时重试以及未来其他调用方。
   */
  async forkToEngine(
    sessionId: string,
    engine: SessionMeta['engine'],
    opts?: EngineSwitchOptions,
  ): Promise<SessionMeta> {
    // 单飞键必须把交接档位**逐档**算进去：同一次点击的重复请求汇合，但「全量」、
    // 「只带最近 N 轮」与「正文全留」是三次不同的用户决策，绝不能互相吞掉对方的结果
    //（此前 keep-prose 被折叠进 'full' 键：并发的两个档会有一个拿到另一个档的产物，
    // 调用方以为切的是自己选的档，台账还会把别人的 mode 记成自己的）。
    const ho = opts?.handover;
    const hoKey = ho?.mode ?? 'full';
    const key = `${sessionId}->${engine}:${opts?.modelId ?? ''}:${opts?.effort ?? ''}:${opts?.agentPreset ?? ''}:${hoKey}`;
    const inflight = this.forkEngineInflight.get(key);
    if (inflight) return inflight;
    const task = this.forkToEngineInner(sessionId, engine, opts);
    this.forkEngineInflight.set(key, task);
    try {
      return await task;
    } finally {
      if (this.forkEngineInflight.get(key) === task) this.forkEngineInflight.delete(key);
    }
  }

  /**
   * 切引擎的目标模型/思考档/preset 解析 —— **唯一真源**：`planEngineSwitch`（预检）
   * 与 `forkToEngineInner`（真切）必须完全同链，否则预检量的是 A 模型的窗口、
   * 实际切到 B 模型，闸门形同虚设。链同 create 的默认链（settings.engineDefaults）：
   * opts 显式值 > 目标引擎配置默认（仅真正换引擎时）> 当前会话值（同引擎续聊）。
   *
   * 历史注记：omp 与已退役的 ACP 壳曾共用同一目录/同一套 slug，切到空默认的
   * 同族目标时会沿用源会话模型（否则 `--model` 缺失 → 原生交接转录里
   * `unknown/unknown` → 恢复直接退出）。正名后家族只剩 omp 一个成员，该分支
   * 不再有跨引擎场景；同引擎续聊仍沿用 `src.meta.modelId`。
   */
  private resolveSwitchTarget(
    src: { meta: SessionMeta },
    engine: SessionMeta['engine'],
    opts?: EngineSwitchOptions,
  ): {
    engineChanged: boolean;
    targetModel: string;
    targetEffort: string | undefined;
    targetPreset: string | undefined;
    targetPermissionMode: PermissionMode;
  } {
    const engineChanged = engine !== src.meta.engine;
    const defaults = this.settings.get().engineDefaults?.[engine];
    const defaultsModel = opts?.modelId || (defaults?.modelId ?? '');
    const defaultsEffort = opts?.effort !== undefined ? (opts.effort || undefined) : (defaults?.effort || undefined);
    // preset 仅 dsh 有概念：非 dsh 目标恒 undefined —— 否则 dsh→claude 会把
    // agentPreset 残带进 claude 的 meta 并随投影外泄。同引擎腿沿源会话值
    // （与 modelId/effort 同构）：不沿则 dsh→dsh 的 fork 会先降档到 codec 的
    // minimal 兜底、再靠响应回写翻正（结果对但过程有噪声）。
    const targetPreset =
      engine !== 'dsh'
        ? undefined
        : opts?.agentPreset ||
          (engineChanged ? defaults?.agentPreset || undefined : src.meta.agentPreset) ||
          undefined;
    return {
      engineChanged,
      targetModel: opts?.modelId || (engineChanged ? defaultsModel : src.meta.modelId),
      targetEffort: opts?.effort !== undefined ? (opts.effort || undefined) : (engineChanged ? defaultsEffort : src.meta.effort),
      targetPreset,
      // 含源引擎无审批轴时的全局默认回落（@shared/permissionModes.inheritPermissionMode）。
      targetPermissionMode:
        engine === 'antigravity'
          ? normalizePermissionMode(engine, 'auto')
          : inheritPermissionMode(src.meta.engine, src.meta.permissionMode, engine, this.settings.get().defaultPermissionMode),
    };
  }

  /**
   * 切引擎预检（纯测量）：**不建会话、不建 worktree、不写盘、不改 meta** ——
   * 「拒绝/让用户决策」必须发生在任何副作用之前，所以双端先问这里再动手。
   *
   * seedChars 是**下界估算**：这里刻意不跑视觉转写（昂贵、且转写描述会再加
   * 字符），真切的种子只会 ≥ 这个值；tight 阈值（SEED_TIGHT_RATIO）因此留了
   * 余量。窗口解析：目录 → 同 engine+model 的已学 meta；两者都没有才 tier
   * 'unknown'（契约：不猜值）——unknown 不拦切换。tier 是**测量**：原生交接可用
   *（nativeCapable）时按原生转录估算给 ok/over；交互是否拦截由
   *  `@shared/engineSwitch.fullHandoverBlocked` 决定（仅原生估算 > 模型窗口时放行，
   *  切后由目标会话行条兜底，契约 272），cron 仍按 over 降级/失败。
   */
  async planEngineSwitch(
    sessionId: string,
    engine: SessionMeta['engine'],
    opts?: EngineSwitchOptions,
    /** 要不要算「正文全留」档的取舍（`EngineSwitchPlan.keepProseFit`）：**双端决策框要，
     *  内部调用不要**。它是 over 档唯一的重活（逐条量工具输出 + 一次真渲染，大历史实测
     *  数十到数百毫秒且占主进程），而 fork 侧与 cron 只用到 window/tier/turns/estTokens
     *  —— 顺手算一遍等于白付一次整份序列化的钱（fork 内再调一次）。
     *  它**只服务双端决策框**：台账/回执/公告读的都是 fork 时的真种子统计，与这里无关
     *  （cron 台账读 `handoverReceipt`，不是 plan）。 */
    needProseFit = true,
  ): Promise<EngineSwitchPlan> {
    const src = this.require(sessionId);
    const history = freezeTurnModelSnapshots(this.getMessages(sessionId), src.meta.modelId);
    const { targetModel } = this.resolveSwitchTarget(src, engine, opts);
    const resolvedWindow = targetModel
      ? await resolveModelContextWindow(engine, targetModel, { opencodeHost: this.opencodeHost, dshCatalog: this.dshCatalog })
      : undefined;
    const window = resolvedWindow && resolvedWindow > 0 ? resolvedWindow : this.knownContextWindowFor(engine, targetModel);
    const nativeCapable = this.nativeHandoverCapable(engine, targetModel, history);
    const targetModelIssue = targetModel ? await this.targetModelIssueFor(engine, targetModel) : undefined;
    const { plan, effectiveHistory } = planSwitchMeasurement({
      srcMeta: src.meta,
      history,
      engine,
      targetModel,
      window,
      nativeCapable,
      targetModelIssue,
      lookupSession: (sid) => this.sessions.get(sid)?.meta,
    });
    return needProseFit && plan.tier === 'over'
      ? { ...plan, ...this.keepProseFitFor(plan, effectiveHistory, engine) }
      : plan;
  }

  /** 同 engine+model 的**已学窗口**（会话 meta 由引擎回合实报回填）。取最近更新的
   *  一条；目录未声明窗口的引擎（dsh）与目录残缺的引擎（opencode）靠它补分母。
   *  只做精确 modelId 匹配：短名/前缀差异交给目录的唯后缀兜底，避免把不同模型
   *  的窗口张冠李戴（契约：不猜值）。 */
  private knownContextWindowFor(
    engine: SessionMeta['engine'],
    modelId: string,
    /** 排除某会话（切模型桥接必须排除**自己**：setModel 已把 meta.modelId 改成
     *  新模型，而 meta.contextWindow 还是旧模型的值 —— 不排除就会把旧窗口当成
     *  新模型的「已学窗口」返回，A3 行条不消失 / 切小窗漏报超窗）。 */
    excludeSessionId?: string,
  ): number | undefined {
    if (!modelId) return undefined;
    let best: { win: number; at: number } | undefined;
    for (const s of this.sessions.values()) {
      if (excludeSessionId && s.meta.id === excludeSessionId) continue;
      if (s.meta.engine !== engine || s.meta.modelId !== modelId) continue;
      const win = s.meta.contextWindow;
      if (!win || win <= 0) continue;
      const at = s.meta.updatedAt ?? 0;
      if (!best || at > best.at) best = { win, at };
    }
    return best?.win;
  }

  /** 目标引擎当前是否具备**可用**的原生交接 codec。判据与
   *  `forkToEngineInner` 的 nativeCodec 前置逐条同源：非视觉桥目标、有历史、
   *  codec 存在且 available() 放行。`available()` 自身可能触发版本/存储闸门，
   *  但都是缓存过的轻量判定；这里不 encode、不落盘。 */
  private nativeHandoverCapable(
    engine: SessionMeta['engine'],
    targetModel: string,
    history: UnifiedMessage[],
  ): boolean {
    if (!history.length || !targetModel) return false;
    if (isVisionTarget(this.settings.get().vision, engine, this.visionModelId(engine, targetModel))) return false;
    const codec = codecFor(engine);
    if (!codec) return false;
    try {
      return !codec.available || codec.available();
    } catch {
      return false;
    }
  }

  /** 目标模型是否明确不可用（目录已就绪但无此模型）。只对目录型引擎做判定：
   *  `not-in-catalog` = 阻断并提示换模型；`window-not-declared` = 目录认得模型但
   *  没给窗口（keep-prose 可走保守预算）；`catalog-unavailable` = 目录失败/未就绪
   *  （维持既有 unknown 语义，不阻断）。 */
  private async targetModelIssueFor(
    engine: SessionMeta['engine'],
    modelId: string,
  ): Promise<EngineSwitchPlan['targetModelIssue']> {
    if (!modelId) return undefined;
    if (engine === 'opencode') {
      const catalog = this.opencodeHost?.getCatalog ? await this.opencodeHost.getCatalog(false) : undefined;
      if (!catalog || catalog.models.length === 0) return 'catalog-unavailable';
      const hit = catalogEntryBySlug(catalog.models, modelId, (m) => m.slug);
      if (!hit) return catalog.settled === false || catalog.error ? 'catalog-unavailable' : 'not-in-catalog';
      return hit.entry.contextWindow === undefined ? 'window-not-declared' : undefined;
    }
    if (engine === 'dsh') {
      const catalog = this.dshCatalog?.get ? await this.dshCatalog.get(false) : undefined;
      if (!catalog || catalog.models.length === 0) return 'catalog-unavailable';
      const hit = catalogEntryBySlug(catalog.models, modelId, (m) => m.slug);
      if (!hit) return catalog.error ? 'catalog-unavailable' : 'not-in-catalog';
      // dsh 目录不声明 contextWindow（窗口由会话内 request/context 学得），
      // 命中模型即视为可用；窗口缺失由 knownContextWindowFor / 40k 保守预算接住。
      return undefined;
    }
    return undefined;
  }

  /** over 档的出路测算：给出「正文全留、工具输出按预算回填」档的确切取舍
   *（保留几条完整输出、丢掉几条、是否另有整轮省略/硬截断）。
   *
   *  **单一真源**：forkToEngineInner 的 keep-prose 档用**同一个函数、同一个预算**
   *  （handoverSeedBudget(plan.window)）生成种子 —— 框里显示的数字即切完真正带过去的量。
   *  窗口未知（或窗口 ≤0）时预算回落 `SEED_MAX_CHARS`（40k 声明地板），该档仍然
   *  可用；`EngineSwitchFit.budgetChars` 如实带出这个地板值，双端必须披露
   *  「这是保守声明预算，不是目标窗口容量」—— 不再以「窗口未知」为由静默抽走
   *  唯一的有损出路。
   *
   *  **一处已知且必须披露的偏离**：预检不跑历史图片转写（转写要网络、要钱，而预检
   *  必须能在用户确认前随意调用），fork 侧会把转写描述真写进种子 —— 两者共用同一个
   *  预算，故**含图会话**的 keptToolOutputs 只是上界（实际 ≤ 它）。这一层由
   *  `EngineSwitchFit.historyImagesBridged` 带出去，双端据此加一句披露；不含图转写的
   *  会话两条路径逐字符相同。 */
  private keepProseFitFor(plan: EngineSwitchPlan, history: UnifiedMessage[], engine: SessionMeta['engine']): { keepProseFit?: EngineSwitchFit } {
    if (plan.tier !== 'over') return {};
    const budget = handoverSeedBudget(plan.window);
    const fit = serializeHandoverHistory(history, undefined, budget);
    return {
      keepProseFit: {
        seedChars: fit.text.length,
        budgetChars: budget,
        keptToolOutputs: fit.keptToolOutputs,
        droppedToolOutputs: fit.droppedToolOutputs,
        droppedTurns: fit.droppedTurns,
        truncated: fit.truncated,
        keptSubagentOutputs: fit.keptSubagentOutputs,
        // 与 fork 侧逐字同源的三项前置（`transcribeHistoryImagesFor` 的 `cfg.enabled &&
        // visionTools` + 它内部 `transcribeHistoryImages` 的 `isVisionTarget`）：只在
        // 真会走转写时提示「数字是上界」。漏掉 isVisionTarget 那一项，就会对「视觉没配
        // 到目标引擎/模型」的会话刷一句假免责 —— 而切完分割线报的正是框里那个数，用户
        // 读到的是一句自相矛盾的声明。
        historyImagesBridged:
          !!this.visionTools &&
          isVisionTarget(this.settings.get().vision, engine, this.visionModelId(engine, plan.targetModelId)) &&
          collectImagePaths(history).length > 0,
      },
    };
  }

  /**
   * 原生交接（最高保真档）：把统一消息日志（IR）经目标引擎的 codec 合成为
   * **该引擎自己的**会话文件（claude → `~/.claude/projects/<slug>/<id>.jsonl`；
   * codex → `<CODEX_HOME>/sessions/<Y>/<M>/<D>/rollout-<ts>-<id>.jsonl`），让新
   * 会话首条 prompt 的 resume 把历史当**自己的真回合**读（真工具配对、真图片块），
   * 取代「压成一段纯文本种子」。格式可行性由各引擎的探针实测
   *（claude: scripts/probe-claude-transcript-synth.mjs；codex: .dev/probe-codex-synth.mjs）。
   *
   * **引擎差异全在 codec 里**，本方法只跑同一条流程：
   *   可用性闸门 → 仲裁引擎侧 id（codec 自持的查重）→ encode → materialize 落盘。
   * 因此「哪些引擎能原生交接、各自边界如何」由 `codecFor` 注册表 + 各 codec 的
   * `capability` 决定，本方法不认识任何具体格式。
   *
   * 返回 undefined = **没有**走原生档（闸门不放行 / id 仲裁失败 / 编码抛错 /
   * 写盘失败），调用方一律回落文本种子。失败必须留痕：compatAudit（降级记账）+
   * log.warn —— 「禁静默吞错」是硬契约，用户可见披露另由分割线承担
   *（文案随 native 统计与 `capability.images` 变化）。
   *
   * 产物路径与同引擎 fork 同源（claude 走 `claudeProjectSlug`、codex 走 sessions
   * 分区）：两处若分叉，resume 会找不到文件而**静默开新会话**（适配器对 resume
   * 目标缺失只 log.warn），历史看着像凭空丢了 —— 故路径规则只在各 codec 里写一次。
   */
  private nativeHandover(
    codec: NativeCodec,
    cwd: string,
    model: string,
    history: UnifiedMessage[],
    agentPreset?: string,
  ): { engineSessionId: string; chars: number; path: string; stats: NativeCodecStats } | undefined {
    if (codec.available && !codec.available()) {
      // 能力闸门关（CLI 版本不在本程序支持的区间时才会走到）：不留静默 —— 记账 + 告警。
      // 记账带**具体原因**（dsh 的协议/存储两道版本闸门各有下限，见 resolveDsh）：
      // 一律同一句话会让「协议够但存储格式不够」这种最容易被误判成 bug 的情形查不动。
      const reason = codec.unavailableReason?.() ?? 'native transcript handover not supported by this CLI/build';
      compatAudit.record(codec.engine, 'rejected-method', `native transcript handover not supported by this CLI/build: ${reason}`);
      log.warn('session', 'native transcript handover unsupported, falling back to text seed', {
        engine: codec.engine,
        cwd,
        reason,
        note: codec.capability.note,
      });
      return undefined;
    }
    // 新会话的引擎侧 id 由 codec 仲裁（缺省实现 = 随机 UUID）：它既是 resume 的
    // 目标，也是产物文件名的主键 —— 两者不同源就 resume 不到（引擎不接受「指定
    // id 但文件叫别的」）。codex 一侧还要查它自己的线程索引，避免产物被静默忽略。
    // 本方法只服务**文件级** codec（有 encode + materialize）。协议级（只有 inject）
    // 不走这里：它没有产物，且引擎会话此刻还不存在 → 由 forkToEngineInner 落
    // `nativeHandoverPending` 标记、startRuntimeInner 的 injectPendingNativeHandover
    // 在会话建好后注入。缺 encode/materialize 都视为调用方传错了 codec。
    if (!codec.encode || !codec.materialize) {
      throw new Error(`codec ${codec.engine} is protocol-level (no encode/materialize) — use the pending-inject path`);
    }
    const ctx: NativeCodecContext = {
      sessionId: randomUUID(),
      cwd,
      model,
      // agent preset（仅 dsh 消费）：写进会话 header 的创建事实，必须与适配器
      // `session/create` 请求同源 —— 否则引擎按 header 收编、与请求值冲突。
      agentPreset,
      // 一次交接共用一个时间基准：**omp 的会话 id 前 48bit 必须等于产物文件名里的
      // 毫秒时间戳**（探针实测的合成范式）。三处调用（newSessionId / encode /
      // materialize）各自 Date.now() 会跨毫秒 → 不变量破裂。claude/codex 不受影响
      // （它们各自的时间戳语义不变，只是从「每次取当前毫秒」变成「整次交接同一毫秒」）。
      now: Date.now(),
    };
    try {
      if (codec.newSessionId) ctx.sessionId = codec.newSessionId(ctx);
      const { artifact, stats } = codec.encode(history, ctx);
      const path = codec.materialize(artifact, ctx);
      // 披露口径与文本种子**同单位**（字符数）：回执的 seedChars 被 cron 台账按
      // 1 token/字符换算，两档换单位会让台账数字悄悄变味。注意 `artifact` 对**二进制
      // 产物**的引擎（dsh）是 base64 承载的帧串 → 这里量到的是 base64 长度（虚高 1/3，
      // 且不是 JSONL 字符数）；真字节数由 codec 在 `stats.extra.diskBytes` 里另报。
      const chars = artifact.length;
      log.info('session', 'native session artifact synthesized', {
        engine: codec.engine,
        engineSessionId: ctx.sessionId,
        path,
        chars,
        turns: stats.turns,
        toolCalls: stats.toolCalls,
        images: stats.images,
        imagesSkipped: stats.imagesSkipped,
        skipped: stats.skipped,
        // 引擎特有的补充披露（如 codex 的 threadIdIndex / historyMode）原样透传。
        ...(stats.extra ?? {}),
      });
      return { engineSessionId: ctx.sessionId, chars, path, stats };
    } catch (err) {
      // CompatAuditKind 只有四档（unknown-event/rejected-method/parse-error/model-drift）：
      // 本地「合成/落盘失败」最贴近 parse-error（我方解析/编码链路出错），不新增枚举。
      compatAudit.record(codec.engine, 'parse-error', `native handover failed: ${err instanceof Error ? err.message : String(err)}`);
      log.warn('session', 'native transcript handover failed, falling back to text seed', {
        engine: codec.engine,
        cwd,
        engineSessionId: ctx.sessionId,
      }, err);
      return undefined;
    }
  }

  /**
   * **协议级**原生交接的延迟注入（只有 `inject` 没有 `encode` 的 codec）。
   *
   * 为什么是延迟的：协议级把历史注入一个**已存在**的引擎会话 —— 切引擎那一刻会话
   * 还没建（id 由适配器建会话时给），所以 fork 只能落一个持久化标记
   *（`SessionMeta.nativeHandoverPending`），等这里（引擎会话已建好、首条 prompt 还
   * 没派发）再注入。**本方法就是那个唯一窗口**，幂等：标记先清后注入（注入失败也不
   * 会重试 —— 回落文本种子是终态，重试会两面都灌）。
   *
   * 失败一律回落文本种子（走既有机制：与下面「静默降级补种」同一函数与预算
   * `replaySeedBudget`）——**不静默**：compatAudit + log.warn + 会话内公告。
   * 注意本档在 fork 时**没跑历史图片转写**（与文件级原生档一致：转写只在文本档有
   * 意义），故回落种子不含图片描述文字，与「resume 静默降级补种」同款。
   *
   * **当前唯一在册的协议级 codec 是 opencode**（v2 `POST /api/experimental/session/import`，
   * 2026-09-30 接入）：它正是「omp → opencode」切引擎报障依赖的注入通道，本路径在
   * 真机可达。骨架同时由 `SessionManager.nativeInject.test.ts`（假协议级 codec）锁住 ——
   * 保留它是为了「文件级 codec 之外还有一条延迟注入路线」这条能力不被无声删掉，
   * 将来若有引擎提供结构化导入面可直接接上。
   */
  private async injectPendingNativeHandover(s: LiveSession, adapter: EngineAdapter): Promise<void> {
    const engine = s.meta.nativeHandoverPending;
    if (!engine) return;
    const sessionId = s.meta.id;
    // 一次性标记：**先清**再干活（无论成败都不再重试 —— 见方法注释），清完落盘。
    s.meta.nativeHandoverPending = undefined;
    this.persistMetas();
    // 标记与当前引擎不一致（引擎被换成别的/旧数据残留）：陈旧标记不能再注入，但也
    // **不能只丢不管** —— 目标会话此刻是白纸，丢完不补种就是「历史凭空消失且无留痕」。
    // 记账 + 补种，与其它回落分支同一口径（静默的假无损正是这一波要根除的问题）。
    if (engine !== s.meta.engine) {
      log.warn('session', 'stale native handover pending marker dropped', { sessionId, pendingEngine: engine, engine: s.meta.engine });
      compatAudit.record(
        engine,
        'rejected-method',
        `stale native handover marker dropped (session engine is now ${s.meta.engine}) — falling back to text seed`,
      );
      this.dropPendingHandoverReceipt(sessionId);
      await this.seedHistoryFor(sessionId);
      return;
    }
    const codec = codecFor(engine);
    if (!codec?.inject || codec.encode) {
      // 注册表契约变了（或该引擎现在没有协议级 codec）：不静默 —— 记账 + 告警 + 补种。
      compatAudit.record(engine, 'rejected-method', 'protocol-level native injection unavailable for this engine');
      log.warn('session', 'native injection pending but no protocol-level codec — falling back to text seed', {
        sessionId,
        engine,
      });
      this.dropPendingHandoverReceipt(sessionId);
      await this.seedHistoryFor(sessionId);
      return;
    }
    // codec 自带的可用性闸门（与文件级 nativeHandover 同一口径）：闸门关 = 本环境
    // 下这条路没被实证可用 → 不注入、记账、回落种子。**闸门在 codec 手里，调用方
    // 不能替它判** —— 「适配器有没有 transport」是另一件事（下一道闸门）。
    if (codec.available && !codec.available()) {
      compatAudit.record(engine, 'rejected-method', 'protocol-level native injection not supported in this environment');
      log.warn('session', 'native injection pending but codec availability gate is closed — falling back to text seed', {
        sessionId,
        engine,
        note: codec.capability.note,
      });
      this.dropPendingHandoverReceipt(sessionId);
      await this.seedHistoryFor(sessionId);
      return;
    }
    const engineSessionId = s.meta.engineSessionId;
    if (!engineSessionId) {
      // 走到这里说明适配器 `start()` 没给出引擎会话 id（异常契约）：没有注入目标
      // —— 按失败处理（不猜一个 id 去写）。
      compatAudit.record(engine, 'rejected-method', 'adapter returned no engine session id for injection');
      log.warn('session', 'native injection skipped: no engine session id — falling back to text seed', { sessionId, engine });
      this.dropPendingHandoverReceipt(sessionId);
      await this.seedHistoryFor(sessionId);
      return;
    }
    const history = this.getMessages(sessionId);
    if (!history.length) {
      // 无历史可注（fork 后被 undo 清空等）：与其它回落分支同口径撤掉预置回执 ——
      // 否则台账会留下「走了原生交接」的账，而事实上什么都没交接。
      log.info('session', 'native injection skipped: no history to inject', { sessionId, engine });
      this.dropPendingHandoverReceipt(sessionId);
      // fork/undo 到空：交接回执、占用与继承边界全部失效。尤其 forkSeedCount 不能留下，
      // 否则后续新消息也会被 sliceInheritedHistory 当作种子继续隐藏。
      s.meta.branchSeedTokens = undefined;
      s.meta.forkSeedCount = undefined;
      s.meta.raceHandoverReceipt = undefined;
      this.usageSeedCache.delete(sessionId);
      this.persistMetas();
      this.forward(sessionId, { type: 'session.meta', patch: { forkSeedCount: undefined, raceHandoverReceipt: undefined } });
      return;
    }
    // transport = 适配器提供的**不透明**句柄（各 codec 自知其形状）。缺席 = 该适配器
    // 没有协议级注入面 → 按失败处理（不猜、不降级成别的通道）。
    const transport = adapter.nativeInjectTransport?.();
    if (transport === undefined) {
      compatAudit.record(engine, 'rejected-method', 'adapter provides no native inject transport');
      log.warn('session', 'native injection skipped: adapter has no inject transport — falling back to text seed', { sessionId, engine });
      this.dropPendingHandoverReceipt(sessionId);
      await this.seedHistoryFor(sessionId);
      return;
    }
    try {
      // 协议级注入同样只认冻结快照，不得在延迟窗口借宿主 parentId 再压缩一次。
      const effective = s.meta.raceHandoverReceipt
        ? history
        : (await resolveCompactedHistory(s.meta, history, (sid) => this.sessions.get(sid)?.meta)).messages;
      // 目标运行时此刻已就绪 → 用**与发送侧同一条**能力判定（documentPlan：引擎
      // 协议能力 × 用户策略 × 模型模态 × 失败负缓存）：能原生收的文档读成 base64
      // 交给 codec 内联，收不了的本地提取文本注入正文。绝不把历史 PDF 只留成路径。
      //
      // **模型元数据未知时不赌原生**：opencode 的目录可能尚未就绪（残余集 / settled:false），
      // 此时模型是否支持 pdf 无从得知 —— 内联进 import 后引擎会按模型能力把媒体换成
      // 「Cannot read ... does not support pdf input」，等于把 2026-10-29 的事故固化进历史。
      // 宁可走本地提取（内容照样送达），也不赌一个查不到的模型。
      const docPlan = this.documentPlan(s);
      const modelDocs = s.adapter?.modelDocumentExtensions?.();
      // 用户显式选「原生」时尊重其决定（他知道自己的模型）；auto 档在元数据缺失时才保守。
      const docSettings = this.settings.get().documentAttachments;
      const userForcedNative = docSettings
        ? isDocumentNativeForced(s.meta.engine, s.meta.modelId || '', docSettings)
        : false;
      const nativeForHandover =
        modelDocs === undefined && !userForcedNative ? new Set<string>() : docPlan.nativeExtensions;
      const prepared = await prepareHandoverDocuments(effective, nativeForHandover);
      const ctx: NativeCodecContext & { transport: unknown } = {
        sessionId: engineSessionId,
        cwd: s.meta.cwd,
        model: s.meta.modelId,
        now: Date.now(),
        transport,
        handoverDocuments: prepared.inline,
      };
      const stats = await codec.inject(prepared.messages, ctx);
      // 成功回执（与文件级同口径：cron 台账据此如实披露交接了什么）。协议级没有
      // 「产物字符数」可言 → seedChars 记 0，且 native:true 已声明该值不可用于
      // token 换算（cron 见 native 即跳过 estTokens，见 CronService）。
      if (s.meta.raceHandoverReceipt) {
        s.meta.raceHandoverReceipt = { ...s.meta.raceHandoverReceipt, channel: 'native', turns: stats.turns, chars: 0, droppedTurns: 0, truncated: false, pending: undefined };
        this.persistMetas();
        this.forward(sessionId, { type: 'session.meta', patch: { raceHandoverReceipt: s.meta.raceHandoverReceipt } });
      }
      this.handoverReceipts.set(sessionId, {
        mode: 'full',
        turns: stats.turns,
        droppedTurns: 0,
        truncated: false,
        seedChars: 0,
        native: true,
        nativeStats: { toolCalls: stats.toolCalls, images: stats.images, imagesSkipped: stats.imagesSkipped },
      });
      log.info('session', 'native injection into engine session completed', {
        sessionId,
        engine,
        engineSessionId: ctx.sessionId,
        turns: stats.turns,
        toolCalls: stats.toolCalls,
        images: stats.images,
        imagesSkipped: stats.imagesSkipped,
        skipped: stats.skipped,
        ...(stats.extra ?? {}),
      });
      // 分割线在 fork 时只能写「待注入」（那一刻还不知道轮数）—— 这里把真账**写回
      // 那条分割线的 `detail`**（诚实回执契约），**不在正文流再刷一条小作文**：
      // 契约 310 明确要求交接明细只进 ⓘ 弹层，正文流重复刷屏正是它要根除的形态。
      const capImages = codec.capability.images;
      // 图片子句按**该引擎声明的能力**分两支（能力是唯一开关，不按引擎名硬编码）：
      //   · images:true：报「N 张图片」，**没能内联**的那部分（超张数/超字节/坏字节）
      //     另加「、M 张未内联」—— 两个数字同源于 images/imagesSkipped；
      //   · images:false：图片**没有**内联（退化为路径文本，信息不丢），但用户仍有权
      //     知道这次有多少张图没进上下文 → 只报「K 张图片未内联（退化为路径）」，
      //     不报「0 张图片」（那会被读成「这次一张图都没有」）。
      // 出现在哪一支**完全由 capability 决定**：当前注册表五个引擎都声明 true
      //（claude/codex/omp/dsh/opencode 各有探针），下一支只剩「格式里装不下图」的
      // 未来引擎与测试里的假 codec 会走到 —— 它必须在（能力驱动的意思就是不该删）。
      // 两支的 K=0 都不拼这一句（避免被读成「这个格式装不下图」的自白，那是 capability.note 的事）。
      const notInlinedZh = !capImages && stats.imagesSkipped ? `、${stats.imagesSkipped} 张图片未内联（退化为路径）` : '';
      const notInlinedEn = !capImages && stats.imagesSkipped ? `, ${stats.imagesSkipped} images not inlined (fell back to paths)` : '';
      const nativeDetailZh = capImages
        ? `${stats.toolCalls} 次工具调用、${stats.images} 张图片${stats.imagesSkipped ? `、${stats.imagesSkipped} 张未内联` : ''}`
        : `${stats.toolCalls} 次工具调用${notInlinedZh}`;
      const nativeDetailEn = capImages
        ? `${stats.toolCalls} tool calls, ${stats.images} images${stats.imagesSkipped ? `, ${stats.imagesSkipped} not inlined` : ''}`
        : `${stats.toolCalls} tool calls${notInlinedEn}`;
      const doneDetailZh = formatEngineSwitchDetail({
        mode: 'pending-inject',
        lang: 'zh',
        turns: stats.turns,
        nativeDetail: nativeDetailZh,
        completed: true,
      });
      const doneDetailEn = formatEngineSwitchDetail({
        mode: 'pending-inject',
        lang: 'en',
        turns: stats.turns,
        nativeDetail: nativeDetailEn,
        completed: true,
      });
      // 有分割线就回填（切引擎分支）；没有的（赛马建会话的 native-pending 通道）
      // 才退回正文流公告 —— 那是**唯一**的呈现面，不能静默。
      const patched = this.patchDividerDetail(sessionId, L(doneDetailZh, doneDetailEn));
      if (!patched) {
        await this.appendSystemNote(sessionId, {
          kind: 'system',
          id: randomUUID(),
          turnId: -1,
          text: L(
            `✓ 原生注入完成：${stats.turns} 轮（${nativeDetailZh}）。`,
            `✓ Native injection complete: ${stats.turns} turns (${nativeDetailEn}).`,
          ),
          createdAt: Date.now(),
        });
      }
    } catch (err) {
      // 回落文本种子 + 留痕（**不静默**）。CompatAuditKind 四档里最贴近 parse-error
      //（我方注入链路出错），与 nativeHandover 的失败分支同一口径。
      // 失败阶段决定 branchSeedTokens 的口径：只有「原生导入确实没发生」才把种子量
      // 写回；回读失败时目标引擎**可能已收到**那份历史（客户端无法区分），按上界取和。
      // session-destroyed（删占位成功、import 失败）留下的是**已删除**的会话 id：
      // 下一次 prompt 会 POST 到不存在的会话（404 被吞、回合挂到看门狗）→ 清 id 并
      // 关闭会话，让下次启动建新会话并投递种子。
      const phase = err instanceof NativeInjectFailure ? err.phase : 'imported-unverified';
      compatAudit.record(engine, 'parse-error', `native injection failed: ${err instanceof Error ? err.message : String(err)}`);
      log.warn('session', 'native injection failed, falling back to text seed', { sessionId, engine, phase }, err);
      this.dropPendingHandoverReceipt(sessionId);
      // session-destroyed 的收尾必须**先于**回落种子的 await：磁盘/消息库写失败
      // 不能让「清 id + 关闭」被跳过（否则下一次 prompt POST 到已删会话）。
      if (phase === 'session-destroyed') {
        s.meta.engineSessionId = undefined;
        this.persistMetas();
        await this.close(sessionId);
      }
      await this.seedHistoryFor(sessionId, { branchSeed: phase === 'imported-unverified' ? 'add' : undefined });
      await this.appendSystemNote(sessionId, {
        kind: 'system',
        id: randomUUID(),
        turnId: -1,
        text: L(
          '⚠ 原生注入未能核实（回读超时或不通过）：已回落为文本种子交接（历史仍会作为一条消息带给目标引擎，结构保真度较低）。注意：目标引擎**可能已收到**那份合成历史（真实失败与「写进去了但读不到」无法在客户端区分）——若发现上下文重复，可回退本次切换。',
          '⚠ Native injection could not be verified (read-back timed out or mismatched): fell back to a text-seed handover (history is still delivered as one message, with lower structural fidelity). Note: the target engine **may already have received** the synthesized history (a real failure and a "written but unreadable" case are indistinguishable client-side) — if you see duplicated context, revert this switch.',
        ),
        createdAt: Date.now(),
      });
    }
  }

  /**
   * 撤掉 fork 时为协议级交接预写的回执（见 `forkToEngineInner` 的 pendingInject 分支）。
   *
   * 为什么是「撤」而不是「改成文本账」：那份回执此刻为真的只有「排定了原生注入」这一句；
   * 任何回落分支都意味着注入**没有发生**，留着 `native:true` 的回执等于宣称走了原生档
   * —— 与事实（回落文本种子）相反。撤掉后回执缺席，消费方回落自身推算（此刻
   * `contextSeed` 已由 `seedHistoryFor` 写好，那才是真值）。
   * cron 台账在 `forkToEngine` 返回后**立刻**取过回执并落账，撤掉不影响已落的账
   *（那一笔账的语义是「排定了原生交接」，由 pending 回执如实表达；注入结果只能靠
   * 会话内公告与日志披露 —— cron 无法等到首条 prompt 投递之后）。
   */
  private dropPendingHandoverReceipt(sessionId: string): void {
    this.handoverReceipts.delete(sessionId);
  }

  /**
   * 「引擎侧上下文降级 → 本地历史重播」的**如实披露**（双端同达：走 appendSystemNote →
   * noteAppended → 手机端 refetch）。
   *
   * 为什么必须说：降级本身是自愈（好），但用户看到的表象是「AI 突然不记得前面聊过什么」
   * ——不披露就变成「无声失忆」，而本仓库的成文原则是「静默的有损交接必须根除」。
   * 数字全部来自 `SeedStats` 真账（不编）：带了几轮、其中几轮完整、子代理结论几条、
   * 早期工具输出裁了多少、是否另有截断；并说明「磁盘文件不受影响」以免用户以为代码丢了。
   */
  private async announceSeedDowngrade(
    sessionId: string,
    engine: SessionMeta['engine'],
    stats: SeedStats | undefined,
    budget: number | undefined,
  ): Promise<void> {
    if (!stats) return;
    const kept = Math.max(0, stats.turns - stats.droppedTurns);
    const label = ENGINE_LABELS[engine] ?? engine;
    const zh =
      `⚠ ${label} 未能恢复自己的会话记录，已按新会话继续，并把本地历史重播为上下文：` +
      `${kept}/${stats.turns} 轮完整带上（提问与回答原文、${stats.keptSubagentOutputs} 条子代理结论、` +
      `最近 ${stats.keptToolOutputs} 条工具输出原文）` +
      (stats.droppedToolOutputs > 0 ? `；较早的 ${stats.droppedToolOutputs} 条工具输出只留标题行` : '') +
      (stats.droppedTurns > 0 ? `；最早 ${stats.droppedTurns} 轮只保留提问清单` : '') +
      (stats.truncated ? '；另有尾部截断' : '') +
      `（预算 ${budget ?? 0} 字符）。磁盘上的文件是当前真实状态、不受影响；` +
      `若回答显得「失忆」，缺的是早期工具输出的原文，可在本机重新查看或让它重新读取文件。`;
    const en =
      `⚠ ${label} could not restore its own session; continuing in a fresh one with local history replayed as context: ` +
      `${kept}/${stats.turns} turns carried in full (questions and answers verbatim, ${stats.keptSubagentOutputs} subagent conclusions, ` +
      `the latest ${stats.keptToolOutputs} tool outputs)` +
      (stats.droppedToolOutputs > 0 ? `; the earlier ${stats.droppedToolOutputs} tool outputs kept only as headlines` : '') +
      (stats.droppedTurns > 0 ? `; the earliest ${stats.droppedTurns} turns reduced to their question list` : '') +
      (stats.truncated ? '; plus a tail truncation' : '') +
      ` (budget ${budget ?? 0} chars). Files on disk are unaffected and current; ` +
      `if answers look amnesiac, what is missing is the raw text of early tool outputs.`;
    await this.appendSystemNote(sessionId, {
      kind: 'system',
      id: randomUUID(),
      turnId: -1,
      text: L(zh, en),
      createdAt: Date.now(),
    });
  }

  /**
   * 「丢上下文→重播」的**窗口感知预算**（同步两源版）：内存快照 → 持久化
   * `meta.contextWindow` → 缺省（`replaySeedBudget(undefined)` = 40k 地板）。
   *
   * 为什么要有它（2026-09-26 事故）：预算 = 窗口的一半，而窗口此前只从**运行时内存**
   * `lastUsageSnapshot` 取 —— 重启即空 → 实测 22 次降级里 16 次的种子字符精确贴着
   * 40000（全量 3.37M 的 1.2%）。加上持久化层后，重启后的首个回合就能按真实窗口给。
   * 需要目录解析（第三源）时用 async 版 `replaySeedBudgetFor`。
   */
  private replaySeedBudgetForSync(sessionId: string): number {
    const s = this.sessions.get(sessionId);
    const window = this.lastUsageSnapshot.get(sessionId)?.size || s?.meta.contextWindow;
    return replaySeedBudget(window);
  }

  /** 同上，但**多一路目录解析**（`resolveModelContextWindow`，带 2.5s 超时）——用于
   *  async 上下文（补种、undo）。超时/失败即回落同步两源，绝不阻塞主流程超过 2.5s。 */
  private async replaySeedBudgetFor(sessionId: string): Promise<number> {
    const sync = this.replaySeedBudgetForSync(sessionId);
    const s = this.sessions.get(sessionId);
    // 已知窗口（内存或持久化）就不再花那 2.5s —— 目录值不会更可信。
    if (!s || (this.lastUsageSnapshot.get(sessionId)?.size ?? 0) > 0 || (s.meta.contextWindow ?? 0) > 0) return sync;
    // 记下请求时的模型：解析返回后据此判「期间是否切了模型」（见下方回写守卫）。
    const modelAtRequest = s.meta.modelId;
    const size = await Promise.race([
      resolveModelContextWindow(s.meta.engine, s.meta.modelId, {
        opencodeHost: this.opencodeHost,
        dshCatalog: this.dshCatalog,
      }),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 2_500)),
    ]).catch(() => undefined);
    // **解析到就回写持久化**（2026-09-26 审核主要项）：不回写的话，同步预算（预投递闸门
    // 用的那两源）永远看不到这个窗口 → 刚按 500k 生成的种子会在投递前被闸门按 40k 地板
    // 砍回去，「窗口感知预算」在最后一刻自我作废。变更守卫防 churn。
    // **另核 modelId 未变**（审核新3）：解析在途（≤2.5s）用户切了模型时，写进去的是旧模型
    // 的窗口；与 syncContextWindowForModel 的 A→B→A 守卫同款（下个 usage.update 也会自愈，
    // 但期间按错窗口算种子预算不该发生）。
    if (size && size > 0 && s.meta.modelId === modelAtRequest && s.meta.contextWindow !== size) {
      s.meta.contextWindow = size;
      this.persistMetas();
    }
    return replaySeedBudget(size);
  }

  /** fork 的**窗口解析**（决策 B，2026-09-27；2026-10-02 改为返回窗口本身而非预算）：
   *  **优先持久化窗口** → 目录解析（带超时） → undefined（诚实未知）。
   *
   *  为什么返回窗口而不是预算：窗口既要算种子预算（`handoverSeedBudget(窗口)`），
   *  又要落新会话 `meta.contextWindow`（否则分支无上下文环，2026-10-02 报障）。
   *  若只返回预算，调用方为拿窗口得再解析一次（最坏多付 2.5s）。
   *
   *  为什么要「持久化优先」：opencode/dsh 的窗口来自运行时目录服务（`getCatalog`/`get`），
   *  服务未起或模型不在目录时都返回空目录 —— 此时只要该会话**历史上成功解析过一次**
   *  （值已落 `meta.contextWindow`），就不该白白落 40k 地板（「一次成功，长期受益」）。
   *  目录解析失败会留痕（区分「目录空」与「模型未命中」），这是排查「为何落 40k」的唯一线索。 */
  private async forkWindowFor(engine: SessionMeta['engine'], modelId: string, persisted?: number): Promise<number | undefined> {
    if (persisted && persisted > 0) return persisted;
    const size = await Promise.race([
      resolveModelContextWindow(engine, modelId, { opencodeHost: this.opencodeHost, dshCatalog: this.dshCatalog }),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 2_500)),
    ]).catch(() => undefined);
    if (!size || size <= 0) {
      // 留痕：fork 落 40k 地板的原因（目录空 / 模型未命中 / 解析超时），供后续归因。
      log.warn('session', 'fork window unresolved — seed budget falls back to the 40k floor', {
        engine,
        modelId,
        persistedWindow: persisted ?? null,
      });
      return undefined;
    }
    return size;
  }

  /**
   * 后台把「按路径渲染」的种子升级为「含文档提取正文」的版本。
   *
   * 服务两条**不该同步等待解析**的路径：`session.contextLost`（事件是同步 void）与
   * undo（回退 ack 不能被 pdfjs 解析拖慢）。先落旧口径种子保证有历史可播，再在后台
   * 补文档正文。**只在种子仍未被消费**（`contextSeed === expectedSeed`）时替换 ——
   * 否则会覆盖用户已发出的内容。
   */
  private async upgradeSeedWithDocuments(sessionId: string, expectedSeed: string): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (!s || s.meta.contextSeed !== expectedSeed) return;
    const history = this.getMessages(sessionId);
    const prepared = await prepareHandoverDocuments(history, new Set());
    if (prepared.messages === history) return; // 没有需要兑现的文档附件
    if (s.meta.contextSeed !== expectedSeed) return; // 解析期间种子已被消费/改写
    const nextSeed = serializeHandoverHistory(
      prepared.messages,
      undefined,
      this.replaySeedBudgetForSync(sessionId),
    ).text;
    s.meta.contextSeed = nextSeed;
    // 种子变长 = 实际交付量变了：branchSeedTokens 与用量缓存必须同批跟随
    //（与预投递收窄路径 :2452 的口径一致；1 字符 ≈ 1 token）。
    const delta = nextSeed.length - expectedSeed.length;
    if (s.meta.branchSeedTokens !== undefined && delta > 0) s.meta.branchSeedTokens += delta;
    this.usageSeedCache.delete(sessionId);
    this.persistMetas();
    log.info('session', 'context-lost seed upgraded with document text', {
      sessionId,
      chars: nextSeed.length,
    });
  }

  /**
   * 把「种子文档升级」登记为 `seedInflight`：紧接着的 prompt 会 await 它（M2 的
   * 「错误卡后立刻重发」机制），避免旧（只有路径）种子先被用掉、升级结果又因
   * 种子不等被丢弃。已有在途补种时**串行接在其后**，不覆盖前一个 waiter。
   */
  private queueSeedDocumentUpgrade(sessionId: string, expectedSeed: string): void {
    const prev = this.seedInflight.get(sessionId);
    const task = (prev ?? Promise.resolve())
      .then(() => this.upgradeSeedWithDocuments(sessionId, expectedSeed))
      .catch((err) => {
        log.warn('session', 'seed document upgrade failed', {
          sessionId,
          message: err instanceof Error ? err.message : String(err),
        });
      });
    this.seedInflight.set(sessionId, task);
    void task.finally(() => {
      if (this.seedInflight.get(sessionId) === task) this.seedInflight.delete(sessionId);
    });
  }

  /**
   * 把本会话当前历史序列化进 `contextSeed`（下一条 prompt 自动附带重播）。
   *
   * **单一实现**：本方法被多处消费 —— ① 协议级原生注入失败的回落（见
   * injectPendingNativeHandover）；② `startRuntimeInner` 里「resume 被静默降级成
   * 新会话」的补种；③ adapter 反应式降级（`resumeDowngraded` 旗标）。各处必须是同一
   * 句话、同一预算，否则同一件事会出现两种历史完整度。
   *
   * 预算 = 本会话已知窗口的一半（`replaySeedBudget`，可投递性优先：种子是作为
   * **一条消息**塞给引擎的，超出窗口就根本发不出去）；窗口来源见 replaySeedBudgetFor。
   * 序列化档用 **keep-prose**（正文与工具标题行全留、只按预算裁早期工具输出、子代理
   * 结论永远保留）—— 实测同一预算下它比旧的分层压缩档强得多：40k 时旧档只带 1/22 条
   * 用户提问，600k 时旧档因尾部截断砍掉头部省略摘要只剩 11/22，而 keep-prose 在
   * 545k 就保住 **22/22** 且不截断。
   *
   * 已有种子则把历史**前置**（尾部注记保留）；已是这次的全量历史（startsWith 命中，
   * 重复重启/重入）不重复灌。返回是否真的写了种子 + 本次真账（供公告披露）。
   */
  private async seedHistoryFor(
    sessionId: string,
    opts?: { branchSeed?: 'replace' | 'add' },
  ): Promise<{ wrote: boolean; stats?: SeedStats; budget?: number }> {
    const s = this.sessions.get(sessionId);
    if (!s) return { wrote: false };
    const budget = await this.replaySeedBudgetFor(sessionId);
    // 赛马快照在发令时已按宿主压缩边界解析过，角色继承的是冻结有效历史；
    // 不得再借 parentId 对同一份历史做第二次压缩切片。
    const effective = s.meta.raceHandoverReceipt
      ? this.getMessages(sessionId)
      : (await resolveCompactedHistory(s.meta, this.getMessages(sessionId), (sid) => this.sessions.get(sid)?.meta)).messages;
    // 降级/重播种子同样不能把文档只留成路径（与交接侧同一兜底实现）。
    const seedHistory = (await prepareHandoverDocuments(effective, new Set())).messages;
    const stats = serializeHandoverHistory(seedHistory, undefined, budget);
    const seed = stats.text;
    const existing = s.meta.contextSeed;
    const raceHandover = !!s.meta.raceHandoverReceipt;
    // 已有一份未消费的交接种子时，降级 resume 仍应重播它，而不是再追加一份不同预算的历史。
    if (raceHandover && existing && s.meta.contextSeedIsHandover) return { wrote: false, stats, budget };
    if (!raceHandover && existing?.startsWith(seed)) return { wrote: false, stats, budget };
    if (raceHandover) {
      // 任何已有赛马种子（含 undo/contextLost 留下的无标记种子）都必须重建，
      // 不能继续叠加历史。系统提示仍按 create 的同一来源保持在最前。
      s.meta.contextSeed = raceSeedWithInitial(s.meta, seed, this.settings.get(), this.effectiveWorkspaceRoots(s.meta));
      s.meta.contextSeedIsHandover = true;
    } else {
      s.meta.contextSeed = existing ? `${seed}\n\n${existing}` : seed;
    }
    // 交接量种子必须跟着**实际**交付量走：协议级原生注入失败后这里回落到
    // replaySeedBudget 的文本种子，而 fork 时写的 branchSeedTokens 还是原生转录估算
    // → 首回合前行条按假数字报超窗/漏报。'add' = 目标引擎**可能已收到**原生历史
    // （回读失败客户端无法区分），按「两份都可能在场」取上界（宁可多报，不漏报）。
    // 量的是**实际写入的 contextSeed**（含 existing 前缀），不是新生成的 seed 片段。
    if (s.meta.branchSeedTokens !== undefined) {
      const actualSeedChars = s.meta.contextSeed.length;
      s.meta.branchSeedTokens =
        opts?.branchSeed === 'add'
          ? s.meta.branchSeedTokens + estimateSeedTokens(actualSeedChars)
          : estimateSeedTokens(actualSeedChars);
      this.usageSeedCache.delete(sessionId);
    }
    if (s.meta.raceHandoverReceipt) {
      s.meta.raceHandoverReceipt = {
        ...s.meta.raceHandoverReceipt,
        channel: 'text',
        turns: Math.max(0, stats.turns - stats.droppedTurns),
        chars: s.meta.contextSeed.length,
        droppedTurns: stats.droppedTurns,
        truncated: stats.truncated,
        droppedToolOutputs: stats.droppedToolOutputs,
        keptToolOutputs: stats.keptToolOutputs,
        keptSubagentOutputs: stats.keptSubagentOutputs,
        // 文本种子只有随真实 prompt 成功投递后才能转为完成态。
        pending: true,
      };
      this.forward(sessionId, { type: 'session.meta', patch: { raceHandoverReceipt: s.meta.raceHandoverReceipt } });
    }
    this.persistMetas();
    return { wrote: true, stats, budget };
  }

  /**
   * “换引擎继续聊”：分支到另一个引擎（引擎侧无法跨引擎迁移会话 —— 文本档走
   * contextSeed 前缀注入，原生档写目标引擎自己的会话文件/协议注入）。数据上是
   * 新会话（干净的分支模型，父会话原生上下文完整保留可无损回切），视觉上接管父会话：
   * 沿用原标题、chained 标记让侧栏折叠链上祖先、消息流末尾追加切换分割线。
   */
  private async forkToEngineInner(
    sessionId: string,
    engine: SessionMeta['engine'],
    opts?: EngineSwitchOptions,
  ): Promise<SessionMeta> {
    const src = this.require(sessionId);
    const history = freezeTurnModelSnapshots(this.getMessages(sessionId), src.meta.modelId);
    // 目标引擎的新会话默认（同 create 的默认链 settings.engineDefaults，与
    // planEngineSwitch 共用 resolveSwitchTarget 单一真源）。
    const { engineChanged, targetModel, targetEffort, targetPreset, targetPermissionMode } = this.resolveSwitchTarget(src, engine, opts);
    // 交接档位（缺省 = 全量，信息无损）与预检结果。预检必须在**任何副作用之前**
    // （worktreeService.forkFrom / sessions.set / 引擎侧建会话）算出来，否则
    // 「装不下就拒绝」会留下半个切换。
    const handover: EngineSwitchHandover = opts?.handover ?? { mode: 'full' };
    // needProseFit=false：fork 只用到 window/tier/turns/estTokens，「正文全留」档的
    // 取舍测算（大历史上的重活）在这里是纯浪费 —— 决策框那一次已经算过了。
    const plan = await this.planEngineSwitch(sessionId, engine, opts, false);
    // 目录已就绪且明确没有目标模型：这不是「装不下」，换档位也救不了 —— 必须在
    // 任何副作用之前给出可行动错误，而不是让用户在三档选择里反复试错。
    if (plan.targetModelIssue === 'not-in-catalog') {
      throw new Error(
        L(
          `目标模型 ${plan.targetModelId} 不在 ${ENGINE_LABELS[engine]} 的模型目录里；请先在设置中更换目标模型再切换。`,
          `Target model ${plan.targetModelId} is not in ${ENGINE_LABELS[engine]}'s catalog; choose an available model in Settings before switching.`,
        ),
      );
    }
    if (fullHandoverBlocked(plan, handover.mode)) {
      // 全量档被拒的两种形态：① 非原生目标 + 文本种子装不下（既有语义，逐字不变）；
      // ② 原生目标但估算落在 (0.75W, W] 预留带 —— 切过去行条不会出现（used ≤ size），
      // 静默放行会重演「切后活跃上下文逼近窗口、压缩被上游 400」的事故，故仍交
      // 「正文全留」框。**超过窗口本身**的原生超窗不走这里：切过去后由行条兜底
      // （契约 272，用户口径「先切过去、rail 提示换大模型」）。
      const target = `${ENGINE_LABELS[engine]}·${plan.targetModelId}`;
      throw new Error(
        plan.window
          ? plan.nativeCapable === true
            ? L(
                `原生转录估算 ≈${plan.estTokens} tokens，已进入 ${target} 窗口 ≈${plan.window} tokens 的预留带（系统提示/工具定义/输出需要余量）；切过去不会出现超窗行条，请改选「正文全留」或换更大窗口的模型。`,
                `Native transcript estimate ≈${plan.estTokens} tokens is inside the reserve band of ${target}'s ≈${plan.window}-token window (system prompt / tool definitions / output need headroom); switching would show no overflow rail — choose "keep all prose" or a larger-window model.`,
              )
            : L(
              // 建议里**不再**出现「先压缩本会话再切」：种子是从 IR 消息日志全量重建的
              // （压缩只改引擎侧会话文件、不改 IR 历史），压缩对交接量毫无作用 ——
              // 这条建议曾把用户支去做一件不会改变结果的事。真正的出路是本轮新增的
              // 「正文全留」档（只裁早期工具输出的原文，见 serializeHistoryFitted）。
              `上下文全量交接装不下目标窗口：历史 ${plan.turns} 轮 ≈${plan.estTokens} 字符（按 1 字符≈1 token 保守估算），${target} 的窗口 ≈${plan.window} tokens。请改选「正文全留（只裁早期工具输出）」再切换。`,
              `Full-context handover does not fit the target window: ${plan.turns} turns ≈${plan.estTokens} characters (conservative 1 char ≈ 1 token) vs ${target} window ≈${plan.window} tokens. Choose "keep all prose (trims early tool output)".`,
            )
          : L(
              // 窗口未知时仍给「正文全留」：它的预算回落到 40k 声明地板（预算真源
              // 见 historySeed.handoverSeedBudget），比只剩取消多一条真实可走的出路；
              // 框里会披露「这是保守预算，不是目标窗口容量」。
              `历史过大，无法整体交接：${plan.turns} 轮 ≈${plan.estTokens} 字符（按 1 字符≈1 token 保守估算），且 ${target} 的窗口未知（引擎未上报）。请改选「正文全留（按保守 40k 字符预算）」或换窗口更大的引擎/模型后重试。`,
              `History too large to hand over in full: ${plan.turns} turns ≈${plan.estTokens} characters (conservative 1 char ≈ 1 token), and the ${target} window is unknown (never reported). Choose "keep all prose (conservative 40k-character budget)" or switch to an engine/model with a larger window.`,
            ),
      );
    }
    // 空白会话（一条消息都没有）：原地换引擎 — 无历史可保、无上下文可迁，
    // fork 只会留下一个毫无意义的空祖先（侧栏 ⎇ 噪音）；等价于新会话页
    // 重选引擎：不产生分支链、不写切换分割线；contextSeed（多根工作区提示）
    // 保留继续待注入。await close 防竞态：fire-and-forget 的 dispose 回调会
    // 把随后懒唤醒的新 adapter 置空造成孤儿进程。
    if (history.length === 0) {
      await this.close(sessionId);
      src.meta.engine = engine;
      src.meta.engineSessionId = undefined;
      src.meta.engineSessionCwd = undefined;
      if (engineChanged || opts?.modelId || opts?.effort !== undefined) {
        src.meta.modelId = targetModel;
        // 旧引擎的思考深度档不再适用（各引擎档位值域/默认链不同）→ 换用目标
        // 引擎配置默认（未配置则清除，回落目标引擎默认解析链）。
        src.meta.effort = targetEffort;
      }
      // preset 单独判：同引擎仅改 preset（空 dsh 会话换模式）时上面两个 guard
      // 都落空，但 preset 仍须落 meta —— 故用独立的 `!== undefined` 判据
      //（与 effort 同构）。非 dsh 目标由 resolveSwitchTarget 恒给 undefined。
      if (engineChanged || opts?.agentPreset !== undefined) {
        src.meta.agentPreset = targetPreset;
        // 原地换 preset 也要重算 Plan 闸口：standard→minimal 后 meta 若留着
        // planMode:true，窗口期内折叠层会把 minimal 的普通长正文提升成 planDoc 卡
        //（按钮已按新 preset 隐藏，但态本身是错的）。
        src.meta.planMode = src.meta.planMode === true && planModeSupported(engine, targetPreset);
      }
      // 目标权限档（resolveSwitchTarget 单一真源）。
      src.meta.permissionMode = targetPermissionMode;
      // 上下文窗口**必须随引擎一起换**：旧引擎的窗口对新引擎是错的 —— 留着不只是
      // 显示错，还会被 `replaySeedBudgetFor` / `startRuntimeInner` 的 knownWindow
      // 拿去给新引擎算种子预算，旁路 40k 地板保护。解析到就写目标窗口，解析不到
      // （目录未就绪 / 引擎不报）**显式清除**（留旧值比未知更危险）。
      if (plan.window && plan.window > 0) src.meta.contextWindow = plan.window;
      else delete src.meta.contextWindow;
      // 原地换引擎后，旧引擎喂过的模型/思考/模式快照全部失效；清掉后
      // buildRuntimeView 才会以新引擎 + 新模型重新兜底，而不是继续显示旧引擎残留。
      // 仅真正换引擎时清/推；切到同一引擎不丢已水合的目录/模式信息。
      if (engineChanged || opts?.modelId || opts?.effort !== undefined || opts?.agentPreset !== undefined) {
        this.runtimeSnaps.delete(src.meta.id);
        this.persistMetas();
        // 同步通知渲染层与远程旁路：engine/modelId/effort/agentPreset 已变，RemoteService
        // 据此清掉自己的 runtime 缓存并立即重推，手机端不用回首页再进才能刷新。
        // contextWindow 一并下发（含清除语义：undefined 经 structured clone 保留，
        // 渲染层 `{ ...m, ...patch }` 会把旧值覆盖为 undefined）。
        this.forward(src.meta.id, {
          type: 'session.meta',
          patch: {
            engine: src.meta.engine,
            modelId: src.meta.modelId,
            effort: src.meta.effort,
            permissionMode: src.meta.permissionMode,
            planMode: src.meta.planMode,
            agentPreset: src.meta.agentPreset,
            contextWindow: src.meta.contextWindow,
          },
        });
      } else {
        this.persistMetas();
      }
      log.info('session', 'empty session engine switched in place', { sessionId, engine });
      return src.meta;
    }
    // 提前判定「协议级延迟注入」：这档此刻的切片只用于估算，真正注入会在运行时
    // 从原始历史重建 → 不要在切引擎时为同一份 PDF 白付一次 pdfjs。
    const visionBridged = isVisionTarget(this.settings.get().vision, engine, this.visionModelId(engine, targetModel));
    const nativeCodec = useNativeHandover(plan, {
      mode: handover.mode,
      visionBridged,
      hasHistory: history.length > 0,
    })
      ? codecFor(engine)
      : undefined;
    const pendingInject = nativeCodec && !nativeCodec.encode ? nativeCodec.engine : undefined;
    const handoverHistory = (
      await resolveCompactedHistory(src.meta, history, (sid) => this.sessions.get(sid)?.meta, {
        withDocuments: !pendingInject,
      })
    ).messages;
    const id = randomUUID();
    // worktree 会话换引擎 = 带着全部代码走（用户决策 2026-09-06）：从父任务分支
    // 实时 tip 建独立检出（含未提交改动携带），任意对话不共用 worktree —— 后续
    // 合流/清理/归档都无需引用计数（共享判定仅为旧数据兜底）。
    let forkedWorktree: SessionWorktree | undefined;
    let forkedWarnings: string[] = [];
    let cwd = src.meta.cwd;
    let workspaceRoots = src.meta.workspaceRoots;
    if (src.meta.worktree) {
      const fk = await worktreeService.forkFrom(src.meta.worktree, engine);
      forkedWorktree = fk.worktree;
      forkedWarnings = fk.warnings;
      // 归属锚点（契约 365）：换引擎 fork 的新检出标新会话 + 目标引擎；best-effort。
      await worktreeService.markOwnership(forkedWorktree, { sessionId: id, engine }).catch((err) => {
        log.warn('worktree', 'ownership mark failed on engine fork', { sessionId: id }, err instanceof Error ? err : undefined);
      });
      const translate = (p: string): string => fk.pathMap.find((m) => isSameWorkspacePath(m.from, p))?.to ?? p;
      cwd = translate(cwd);
      workspaceRoots = workspaceRoots?.map(translate);
    }
    // 目标引擎 + 目标模型（切引擎用目标默认模型；同引擎续聊沿用当前模型）
    // 判定是否命中视觉配置 —— 命中则把历史图片转写为文字描述注入种子，
    // 让纯文本目标模型能看到历史里的图；转写成功的登记 textedImages。
    const targetModelId = targetModel;
    // 交接口径：全量（缺省，信息无损）或 keep-prose（装不下时，正文全留 + 子代理结论全留）。
    // ★ 原生交接（有 codec 的目标引擎 + 全量档）：历史不再压成一段纯
    // 文本种子，而是合成为该引擎自己的会话文件 —— 两个前提缺一不可：
    //   · 目标引擎在 codec 注册表里（`codecFor`；目前**文件级** claude / codex / omp / dsh
    //     + **协议级** opencode —— 其余引擎没有 codec，行为**完全不变**，仍走文本
    //     种子，不为它们写占位 codec）；
    //   · 全量档（有损档 keep-prose 没有「保留真结构」的诉求：它只裁**工具输出的原文**，
    //     正文与工具标题行全在，原生产物对它没有额外价值；且该档按输出切点重排，
    //     逐条重编码原生产物的成本与收益不成比例，v1 不做）。
    // 原生档**不注入 contextSeed**（否则历史进两遍：原生产物一遍 + 种子一遍），
    // 也**不跑历史图片转写**（图片原样内联，转写纯属浪费一次视觉调用）。
    // 视觉桥名单（settings.vision.targets，单一真源 @shared/vision 的 isVisionTarget）：
    // 用户在名单里声明「这个引擎+模型看不了图，请把图转写成文字」。原生档内联的是
    // **真图片块** —— 与这条声明直接冲突（且文本档正好是走转写的那档），故命中即
    // 不用原生档，回落文本种子（转写描述）。
    // （`visionBridged` / `nativeCodec` / `pendingInject` 已在解析前算好：协议级延迟注入
    //  那档不能为估算白解析文档，见上方注释。）
    // 两条互斥的原生路线（见 NativeCodec 注释）：
    //   · 文件级（有 encode）：此刻就能合成产物 + 预置 engineSessionId；
    //   · 协议级（只有 inject）：历史要注入一个**已存在**的引擎会话，而会话此刻还
    //     没建（id 由适配器建会话时给）→ 现在只落一个**持久化待注入标记**，等
    //     startRuntimeInner 建好会话后注入（`injectPendingNativeHandover`）。
    // 文档附件兑现（2026-10-29 缺口）：协议级注入留到运行时建好后再处理 —— 那时
    // 才拿得到目标模型的文档能力（`documentPlan`），能原生收就内联、不能就提取；
    // 文件级 codec / 文本种子没有文件块通道 → 此刻一律本地提取文本注入正文，
    // 绝不把历史里的 PDF 只留成一条路径。
    const preparedHandover = pendingInject
      ? undefined
      : await prepareHandoverDocuments(handoverHistory, new Set());
    const handoverForEncoding = preparedHandover?.messages ?? handoverHistory;
    const native =
      nativeCodec?.encode
        ? this.nativeHandover(nativeCodec, cwd, targetModelId, handoverForEncoding, targetPreset)
        : undefined;
    // 「历史已由原生承载（或已排定注入）」：种子/图片转写/披露口径三处共用同一判据。
    const nativeish = !!native || !!pendingInject;
    // 预检放行了原生档，但真正 encode/materialize 失败（版本/后端/写盘竞态）：
    // 此时**不能**默默回落到全量文本种子 —— 那条路正是 1.2M 绝对闸门要拦的
    // 「一条塞不下的消息」。只有文本种子本身装得下时才允许回落。
    if (handover.mode === 'full' && plan.nativeCapable && !nativeish) {
      // 回落的是**文本种子**，所以必须按文本种子的字符量判（`plan.seedChars` 是
      // 不含图片转写的下界；`plan.estTokens` 在原生 over 下已被覆写成原生 token
      // 估算，拿它判会严重低估文本种子）。早闸在这里只是为了「明显装不下时不白跑
      // 一次图片转写」；含图历史在真种子生成后还有一次按实际长度的补判。
      if (!textSeedFits(plan.window, plan.seedChars)) {
        throw new Error(
          L(
            '原生交接失败，且全量文本种子超过可投递上限；请改选「正文全留」后重试。',
            'Native handover failed and the full text seed exceeds the deliverability ceiling; choose "keep all prose" and retry.',
          ),
        );
      }
    }
    const seedImages = nativeish
      ? undefined
      : await this.transcribeHistoryImagesFor(id, engine, this.visionModelId(engine, targetModelId), handoverHistory);
    if (seedImages?.size) {
      const ok = [...seedImages].filter(([, d]) => d.ok).map(([p]) => p);
      if (ok.length) this.textedImages.set(id, new Set(ok));
    }
    // keep-prose 档：正文全留、工具输出按预算从新往旧回填。预算与预检**同源**
    //（handoverSeedBudget(plan.window) + serializeHistoryFitted）—— 若这里另写一份，
    // 「框里说保留 24 轮、实际带过去 12 轮」这类漂移会立刻发生。窗口未知时该函数
    // 回落缺省预算（宁可少带也不发不出去），且 precheck 不会把这一档提供给用户。
    const seed = nativeish
      ? undefined
      : handover.mode === 'keep-prose'
        ? serializeHandoverHistory(handoverForEncoding, seedImages, handoverSeedBudget(plan.window))
        : serializeHistoryWithStats(handoverForEncoding, seedImages, { budget: 'full' });
    // 披露口径（分割线/回执/日志共用的数）：原生档取编码统计与**产物串**字符数
    //（文本引擎 = JSONL 字符数；dsh = base64 帧串字符数），文本档取种子统计与种子字符数
    // —— 两档都必须如实（说错数字比不说更糟）。单位是「字符数」（回执的 seedChars
    // 会被 cron 台账按 1 token/字符换算），但原生档已用 `native:true` 声明该值不可用于
    // token 换算（见 EngineHandoverReceipt.seedChars 的三种形态）。
    const seedText = seed?.text ?? '';
    // 早闸用 `plan.seedChars` 量的是**不含文档提取/图片转写**的下界（异步解析发生在
    // 预检之后）；压缩前文档兑现进摘要同样会让真种子变长。全量档一律按**实际**种子
    // 长度补判 —— `contextSeedIsHandover` 会让预投递闸门整支豁免，放过去就是一条
    // 必然发不出去的种子（契约 469）。
    if (handover.mode === 'full' && !nativeish && !textSeedFits(plan.window, seedText.length)) {
      // 这道闸只能在 worktree 已 fork、文档已提取之后才命中（预检量的是不含文档的
      // 下界）。拒绝前必须回收刚建出的检出，否则留下无人认领的孤儿分支/目录
      //（契约 369/370；用户看到的是「切换失败」但磁盘上多了一份检出）。
      if (forkedWorktree) {
        await worktreeService.cleanup(forkedWorktree).catch((err) => {
          log.warn('worktree', 'cleanup after rejected full handover failed', { sessionId, engine }, err);
        });
      }
      throw new Error(
        L(
          '全量交接的文本种子（含图历史 / 压缩摘要 / 文档提取正文）超过可投递上限；请改选「正文全留」后重试。',
          'The full-context text seed (image-bearing history / compaction summary / extracted document text) exceeds the deliverability ceiling; choose "keep all prose" and retry.',
        ),
      );
    }
    const carriedChars = native ? native.chars : seedText.length;
    // 文本档的**实带轮数**（历史口径总轮数 − 整轮省略数）：回执、分割线、公告三处
    // 共用同一表达式 —— 各写一遍就会出现「分割线说 31 轮、台账说 25 轮」这种账目分叉。
    const seedCarriedTurns = Math.max(0, (seed?.turns ?? 0) - (seed?.droppedTurns ?? 0));
    const keptOut = seed?.keptToolOutputs ?? 0;
    const droppedOut = seed?.droppedToolOutputs ?? 0;
    const keptSub = seed?.keptSubagentOutputs ?? 0;
    // 交接量（token 估算）——**先算**：既进 meta.branchSeedTokens（首回合前的占用种子），
    // 又是切换分割线 detail 的字符数（下方 actualChars 与之同源，勿各算一遍）。
    // 原生档取预检的 IR 估算（产物真值只有字节数），文本档取种子字符数（1 token/字符）。
    const handoverTokens = nativeish ? estimateNativeTranscriptTokens(handoverForEncoding, engine) : estimateSeedTokens(seedText.length);
    const meta: SessionMeta = {
      // Explicit field whitelist (was: ...src.meta spread -- same leak as fork()).
      id,
      engine,
      cwd,
      chatMode: src.meta.chatMode,
      workspaceId: src.meta.workspaceId,
      workspaceRoots,
      // 隔离身份：换引擎同样新建独立检出（forkFrom，携带全部代码）。
      worktree: forkedWorktree ?? src.meta.worktree,
      // 文件级原生档：**预置**引擎侧 id = 合成 transcript 的文件名 —— 首条 prompt 的
      // `--resume` 直接命中它（文本档与协议级档保持 undefined，由引擎自己回填：
      // 协议级要等会话建好才知道 id，见 nativeHandoverPending）。
      engineSessionId: native?.engineSessionId,
      title: src.meta.title.replace(/^[⑂⇄] /, ''), // 视觉连续：沿用原标题，不加分支前缀
      parentId: src.meta.id,
      chained: true, // 侧栏把父会话折叠进本分支（同一条对话只显示最新叶子）
      // 原生档不建 contextSeed 键（历史已由 transcript 原生承载，再注入即双重）：
      // 与其余「无种子会话」形状一致（projectMetasForBroadcast 按 undefined 判等）。
      ...(seedText ? { contextSeed: seedText } : {}),
      // 交接种子的**持久化标记**（与上面那份种子同生共死）：让预投递闸门的豁免在
      // 重启后依然成立（回执只在内存里，见 SessionMeta.contextSeedIsHandover 注释）。
      ...(seedText ? { contextSeedIsHandover: true } : {}),
      // 协议级档：本刻拿不到 engineSessionId，落持久化待注入标记（重启后仍生效）。
      ...(pendingInject ? { nativeHandoverPending: pendingInject } : {}),
      // 切到不同引擎时重置模型（否则沿用上一个引擎的模型名）；空串 = 目标引擎用其默认。
      modelId: targetModel,
        subagentOverrides: engineChanged ? undefined : src.meta.subagentOverrides,

      // effort 同 modelId：切引擎时丢弃旧引擎档，改接目标引擎配置默认
      //（未配置则清除，回落目标引擎默认解析链）。
      effort: targetEffort,
      // dsh agent preset：由 resolveSwitchTarget 单一真源解析（非 dsh 目标恒
      // undefined，故切到 claude 等不会残带）。
      agentPreset: targetPreset,
      permissionMode: targetPermissionMode,
      planMode: planModeSupported(engine, targetPreset) ? src.meta.planMode : false,
      // 上下文窗口：目标引擎 + 目标模型（切换后）的窗口 —— 分支会话没有它就没有
      // 上下文环（2026-10-02 报障）。解析不到（目录未就绪 / 引擎不报）保持诚实
      // 未知，首回合引擎实报会经 usage.update 回填（勿猜值）。
      ...(plan.window && plan.window > 0 ? { contextWindow: plan.window } : {}),
      // 首回合前的占用种子：**交接量**而非父会话读数（父的 contextUsed 是旧引擎
      // 旧窗口的读数，keep-prose 档裁过历史后可能远大于新窗口 → 假超窗）。
      // 首个 turn.ended 清除，此后尾扫拿到分支自己的真实读数。
      branchSeedTokens: handoverTokens,
      status: 'closed',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      pinned: false,
      locked: false,
    };
    this.sessions.set(id, { meta, adapter: undefined, adapterLastUsedAt: Date.now(), bgAlive: 0, bgPending: 0 });
    // 交接瞬时回执：把**真实**种子统计（含轮内截断）留给 cron 台账 —— 见
    // EngineHandoverReceipt（不进 SessionMeta、不改 IPC/RPC 返回形状）。键是新
    // 会话 id；首条 prompt **投递成功即清**（见 promptInner，与种子同一时刻，
    // 但独立于 seedAttached —— 原生档没有种子），会话删除 / disposeAll 也清。
    // 协议级档在 fork 时写一份**区间正确**的预置回执（注入还没发生，但 cron 台账
    // 在 forkToEngine 返回后**立刻**读回执）；注入有结果时由
    // injectPendingNativeHandover 用真 stats 覆盖它。回执缺席时 cron 台账会回落
    // plan 推算分支，而那条分支的 estTokens = estimateSeedTokens(0) = 0（协议级没有
    // 种子）→ 台账会写出「全量交接 N 轮 ≈0 tokens」这种自相矛盾的半真账。
    if (pendingInject) {
      this.handoverReceipts.set(id, {
        mode: handover.mode,
        // 轮数取**预检真值**（全量档 = 历史轮数）：注入完成后会被真 stats 覆盖，
        // 此刻它是唯一有依据的数字（协议级只在全量档下构造，见上面 nativeCodec
        // 的构造条件）。
        turns: plan.turns,
        droppedTurns: 0,
        truncated: false,
        // 协议级没有「产物字符数」可言 → 0；native:true 声明该值不可用于 token 换算
        //（cron 见 native 即**不写 estTokens**，见 CronService）。
        seedChars: 0,
        native: true,
        // 件数此刻不可知（toolCalls/images 由注入结果给）→ 留给覆盖，不猜 0 也不编。
      });
    } else {
      this.handoverReceipts.set(id, {
        mode: handover.mode,
        // SeedStats.turns 是**历史口径**总轮数（含被省略的），台账/公告要的是实带
        // 轮数 → 减掉整轮省略数（轮内截断不改轮数，另由 truncated 披露）。
        // 原生档：轮数取编码统计（真写进行里的用户回合数），无省略/无截断概念
        //（整份历史都编码进了文件），seedChars 报**产物串**的字符数（文本引擎 = 落盘
        // JSONL；dsh = base64 帧串而非 JSONL，且该串是 base64，真字节数另在日志的
        // `stats.extra.diskBytes`；cron 台账按 1 token/字符 换算，故换单位会让台账数字
        // 悄悄变味 —— 这也是必须带 native:true 的原因）。
        turns: native ? native.stats.turns : seedCarriedTurns,
        droppedTurns: native ? 0 : (seed?.droppedTurns ?? 0),
        truncated: native ? false : (seed?.truncated ?? false),
        seedChars: carriedChars,
        // keep-prose 的真实取舍（2026-09-27）：该档 `droppedTurns` 正常为 0，没有这三个数
        // 台账上就看不到「裁掉了多少工具输出」—— 无人值守场景（cron）唯一披露面。
        ...(handover.mode === 'keep-prose' && !native
          ? { keptToolOutputs: keptOut, droppedToolOutputs: droppedOut, keptSubagentOutputs: keptSub }
          : {}),
        // 原生档必须标记：seedChars 在此是**产物串**（含 base64）的字符数，消费方不得当 token 用。
        native: !!native,
        ...(native
          ? {
              nativeStats: {
                toolCalls: native.stats.toolCalls,
                images: native.stats.images,
                imagesSkipped: native.stats.imagesSkipped,
              },
            }
          : {}),
      });
    }
    this.persistMetas();
    // 聊天区呈现为原地换引擎：历史原样带入 + 一条切换分割线。分割线是**诚实
    // 回执**（契约）：必须说清这次到底带了多少轮、约多少 token，有损档必须披露
    // 省略了多少轮 —— 静默的有损交接是这次改造要根除的问题。
    // 原生档同口径：报轮数 + 工具调用数 + 内联图片数（**与文本档文案可区分**，
    // 用户一眼能看出这次走的是原生交接还是文本种子）。原生档不报 token 估算：
    // 真值是文件字节，换算成 token 只是估算，不如直接报结构件数有意义。
    // 原生档（含协议级待注入档）没有文本种子：token 估算取**预检测量值**（取 0 会得到
    // 「本次交接 ≈0 tokens」这种自相矛盾的句子）。注意该值来自纯文本测量（预检不跑图片
    // 转写、也不含 codec 内联的 base64 图片）→ 图片多的会话会**低估**真实占用；文案用
    // 「≈」表述。该值只进**文本档**的分割线 detail —— 原生/协议级的 detail 报的是轮数与
    // 结构件数、不报 token（产物真值只有字节数，换算成 token 只是估算）。
    const actualChars = handoverTokens; // 与 meta.branchSeedTokens 同源（上方已算）
    // 轮内硬截断（保底轮次仍超预算）必须与整轮省略分开披露：droppedTurns 不反映它，
    // 只报轮数会让「仅带最近 N 轮」看起来一字未少。子句**不在本文件拼装** —— 由
    // `@shared/engineSwitch` 的 formatEngineSwitchDetail 依下方传入的 `truncated`
    // 旗标产出（2026-10-09 核实：本地曾有一对同名死变量，实为重构遗留，勿再就地拼）。
    const skippedImagesZh = native && native.stats.imagesSkipped ? `、${native.stats.imagesSkipped} 张未内联` : '';
    const skippedImagesEn = native && native.stats.imagesSkipped ? `, ${native.stats.imagesSkipped} not inlined` : '';
    // 图片子句按**该引擎声明的能力**出现：没有图片能力的格式不报「0 张图片」
    //（那会被读成「这次一张图都没有」，真相是「这个格式装不下图」），但仍要报
    //「K 张图片未内联（退化为路径）」—— 否则用户会以为历史里的图一声不响地没了。
    // 能力是唯一开关，**不按引擎名硬编码**：声明 images:true（当前注册表五个引擎皆是）
    // 走上一支「N 张图片 [+ M 张未内联]」；false 走下一支。上个分支的措辞**不得**在
    // images:true 时出现（否则「引擎装了图」被说成「未内联」），反之亦然。
    const capImages = nativeCodec?.capability.images ?? false;
    const notInlinedZh =
      !capImages && native?.stats.imagesSkipped ? `、${native.stats.imagesSkipped} 张图片未内联（退化为路径）` : '';
    const notInlinedEn =
      !capImages && native?.stats.imagesSkipped ? `, ${native.stats.imagesSkipped} images not inlined (fell back to paths)` : '';
    const nativeDetailZh = native
      ? capImages
        ? `${native.stats.toolCalls} 次工具调用、${native.stats.images} 张图片${skippedImagesZh}`
        : `${native.stats.toolCalls} 次工具调用${notInlinedZh}`
      : '';
    const nativeDetailEn = native
      ? capImages
        ? `${native.stats.toolCalls} tool calls, ${native.stats.images} images${skippedImagesEn}`
        : `${native.stats.toolCalls} tool calls${notInlinedEn}`
      : '';
    const handoverMode: EngineSwitchDividerMode = native
      ? 'native'
      : pendingInject
        ? 'pending-inject'
        : handover.mode;
    const titleZh = formatEngineSwitchTitle(ENGINE_LABELS[src.meta.engine], ENGINE_LABELS[engine], handoverMode, 'zh');
    const titleEn = formatEngineSwitchTitle(ENGINE_LABELS[src.meta.engine], ENGINE_LABELS[engine], handoverMode, 'en');
    const detailZh = formatEngineSwitchDetail({
      mode: handoverMode,
      lang: 'zh',
      turns: native ? native.stats.turns : seedCarriedTurns,
      droppedTurns: seed?.droppedTurns ?? 0,
      chars: actualChars,
      keptToolOutputs: keptOut,
      droppedToolOutputs: droppedOut,
      keptSubagents: keptSub,
      truncated: seed?.truncated ?? false,
      nativeDetail: nativeDetailZh,
    });
    const detailEn = formatEngineSwitchDetail({
      mode: handoverMode,
      lang: 'en',
      turns: native ? native.stats.turns : seedCarriedTurns,
      droppedTurns: seed?.droppedTurns ?? 0,
      chars: actualChars,
      keptToolOutputs: keptOut,
      droppedToolOutputs: droppedOut,
      keptSubagents: keptSub,
      truncated: seed?.truncated ?? false,
      nativeDetail: nativeDetailEn,
    });
    const divider: UnifiedMessage = {
      kind: 'system',
      id: randomUUID(),
      turnId: -1,
      text: L(titleZh, titleEn),
      detail: L(detailZh, detailEn),
      createdAt: Date.now(),
    };
    await this.saveMessages(id, [...history, divider]);
    // fork 警告透出（同 fork() 口径）：降级 fork（契约 369，父分支丢失未携带）/
    // 依赖清单漂移等必须在新会话消息流可见，不能静默吞掉。
    if (forkedWarnings.length > 0) {
      const note: UnifiedMessage = {
        kind: 'system',
        id: randomUUID(),
        turnId: -1,
        text: forkedWarnings.map((w) => `⚠ ${w}`).join('\n'),
        createdAt: Date.now(),
      };
      await this.appendSystemNote(id, note);
    }
    // **不再发「上下文已接近目标引擎窗口上限 / 建议压缩」公告**（2026-10-01 用户裁定）。
    // 该公告的唯一触发条件是 tier='tight'，而 tight 的语义恰恰是「全量装得下」= **无损**
    // 交接 —— 用户原话：「这种原生交接，上下文只是占用较大，也没超，无损切换的，就不需要
    // 那段上下文接近的提示了吧？」。三条理由：①无损交接没有需要用户补救的损失；
    // ②它报的占比是对**原始窗口**的占用，而判 tier 用的是扣除引擎开销预留后的**可用窗口**
    //（真机实测：公告显示 ≈63%，可用窗口口径已 ≈84%），同一件事在公告里读起来比实际宽松
    // 一大截，是误导而非提示；③原生档的 token 数还只是预检的 **IR 估算**（产物真值只有
    // 字节数），拿它去喊「接近上限」本就不实。占用情况用户随时能在目标会话的上下文环 /
    // 占用卡里看到，不需要一次性的告警。`tier='tight'` 仍保留在契约里作为测量分级，
    // 只是不再驱动任何用户可见提示（`SEED_TIGHT_RATIO` 的注释同步）。
    log.info('session', 'session forked to engine', {
      sessionId: id,
      parentId: src.meta.id,
      fromEngine: src.meta.engine,
      toEngine: engine,
      historyMessages: history.length,
      handoverMode: handover.mode,
      // 交接实现类别：排障时先看这个 —— native-transcript = 合成了目标引擎自己的
      // 原生会话文件（引擎见 toEngine）；native-pending-inject = 协议级 codec，
      // 注入排在引擎会话建好之后（结果另有 injectPendingNativeHandover 的日志）；
      // text-seed = 回落/该引擎无 codec 时的文本种子。
      handoverKind: native ? 'native-transcript' : pendingInject ? 'native-pending-inject' : 'text-seed',
      nativeCodec: nativeCodec?.engine,
      // 协议级档取预检真值（与预置回执同源）：它没有种子，落到 seed 分支会打出
      // 「handoverTurns: 0」这种与回执自相矛盾的假账。
      handoverTurns: native
        ? native.stats.turns
        : pendingInject
          ? plan.turns
          : seedCarriedTurns,
      // keep-prose 的真实取舍（排障时要能一眼看出「丢了几条输出」，光看轮数是 0 损失）。
      ...(handover.mode === 'keep-prose' && !native && !pendingInject
        ? { keptToolOutputs: keptOut, droppedToolOutputs: droppedOut, keptSubagentOutputs: keptSub }
        : {}),
      engineSessionId: native?.engineSessionId,
      toolCalls: native?.stats.toolCalls,
      images: native?.stats.images,
      imagesSkipped: native?.stats.imagesSkipped,
      droppedTurns: native ? 0 : (seed?.droppedTurns ?? 0),
      truncated: native ? false : (seed?.truncated ?? false),
      carriedChars,
      tier: plan.tier,
    });
    return meta;
  }

  async compact(sessionId: string): Promise<void> {
    const s = this.require(sessionId);
    // 能力声明前置拒绝（**在 ensureRuntime 之前**）：不支持的引擎不为此冷启动
    // 一个引擎进程。声明来源 = descriptor（单一真源），与快照同层；
    // 实例版本门（如未来某引擎旧版摘 compact）仍由下面的 adapter 检查兜底。
    if (capabilityOf(s.meta.engine, 'compact')?.state === 'unsupported') {
      throw new Error(L(`引擎 ${s.meta.engine} 不支持上下文压缩`, `Engine ${s.meta.engine} does not support context compaction`));
    }
    // **在途互斥（主进程权威）**：压缩是长动作（180s 量级），且**未必是回合** ——
    // dsh 走 `commands/execute` 的阻塞式 `/compact`，全程不置 session.status，
    // 故 UI 侧的 `busy` 挡不住连点。渲染层的在途闩只在组件挂载期有效（切会话
    // 重挂载即丢），故必须在此兜底。与远端路径 `rpcHandler.sessionCompact` 的
    // `compactingSessions` 守卫**同口径**（2026-10-01：桌面 IPC 路径此前漏配，
    // 用户连点第二次命中引擎 "this process has an active compaction" 拒绝）。
    // 抛错文案**原样上抛**（chatStore.compactSession 剥壳后落对话流），
    // 与「引擎不支持」同一条显性通道，不静默吞。
    if (this.compactingSessions.has(sessionId)) {
      throw new Error(L('压缩已在进行中，请等它完成', 'A compaction is already in progress — wait for it to finish'));
    }
    this.compactingSessions.add(sessionId);
    try {
      await this.ensureRuntime(s);
      if (!s.adapter?.compact) throw new Error(L(`引擎 ${s.meta.engine} 不支持上下文压缩`, `Engine ${s.meta.engine} does not support context compaction`));
      log.info('session', 'context compaction requested', { sessionId, engine: s.meta.engine });
      await s.adapter.compact();
    } finally {
      this.compactingSessions.delete(sessionId);
    }
  }

  /** 压缩在途的会话集（主进程权威，跨渲染层重挂载存活）。 */
  private readonly compactingSessions = new Set<string>();

  /** 变更面板的路径闸口：只接受会话工作区根内的绝对路径（changeTracker 读盘
   *  不做边界校验；相对路径按宿主 cwd 展开会误放行，先拒绝 —— 契约 362）。 */
  private changePathInsideSession(meta: SessionMeta, path: string): boolean {
    if (!path || !isAbsolutePath(path)) return false;
    const roots = this.effectiveWorkspaceRoots(meta);
    return roots.some((root) => isPathWithin(path, root));
  }

  /** 本会话 AI 编辑过的文件清单（含 +/- 与变更类型）。
   *  主对话会同时归并已挂接的赛马 Builder 会话变更（见 linkChanges）。 */
  changesList(sessionId: string): Promise<SessionChangeEntry[]> {
    const s = this.sessions.get(sessionId);
    return s ? this.changes.listMerged(sessionId, s.meta.cwd) : Promise.resolve([]);
  }

  /** 单文件编辑前/后内容（diff 视图）。主对话入口会解析到实际归属会话。 */
  changesDiff(sessionId: string, path: string): Promise<SessionChangeDiff> {
    const s = this.sessions.get(sessionId);
    if (!s || !this.changePathInsideSession(s.meta, path)) {
      return Promise.resolve({ path, before: null, after: null });
    }
    return this.changes.diffMerged(sessionId, s.meta.cwd, path);
  }

  /** 回退（默认只撤销实际归属会话的改动；force = 整文件恢复到基线）；path 省略 = 全部。
   *  已归档会话是只读查看态：不允许回退文件。 */
  changesRevert(sessionId: string, path?: string, force?: boolean): Promise<SessionRevertResult> {
    const s = this.sessions.get(sessionId);
    if (s?.meta.archived) {
      return Promise.reject(new Error(L('已归档会话不能回退变更', 'Archived sessions cannot revert file changes')));
    }
    if (!s || (path && !this.changePathInsideSession(s.meta, path))) {
      return Promise.resolve({ reverted: [], conflicts: [] });
    }
    return this.changes.revertMerged(sessionId, s.meta.cwd, path, force);
  }

  /** 接受（保留改动、标记已接受）；path 省略 = 全部。主对话入口会落到实际归属会话。 */
  async changesAccept(sessionId: string, path?: string): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    if (path && !this.changePathInsideSession(s.meta, path)) return;
    await this.changes.acceptMerged(sessionId, s.meta.cwd, path);
  }

  /** 变更面板「撤销回退」入口的可用性（上次回退的反悔快照文件清单）。 */
  changesRevertSafety(sessionId: string): { files: string[]; ts: number } | null {
    return this.sessions.has(sessionId) ? this.changes.revertSafety(sessionId) : null;
  }

  /** 撤销上次回退：恢复回退前内容并重新挂账（单槽消费）。已归档会话只读，不可撤销回退。 */
  async changesUndoRevert(sessionId: string): Promise<string[]> {
    const s = this.sessions.get(sessionId);
    if (s?.meta.archived) {
      throw new Error(L('已归档会话不能撤销回退', 'Archived sessions cannot undo a revert'));
    }
    return s ? this.changes.undoLastRevert(sessionId, s.meta.cwd) : Promise.resolve([]);
  }

  /** 把赛马 Builder 会话挂到主对话的变更台账（同 cwd 才挂接；幂等）。
   *  挂接后主对话的变更面板直接复用 Builder 台账：查询/diff/接受/回退都
   *  解析回 Builder，不在主对话复制第二份 touched/turns。 */
  linkChanges(hostSessionId: string, builderSessionId: string): void {
    const host = this.sessions.get(hostSessionId);
    const builder = this.sessions.get(builderSessionId);
    if (!host || !builder || !host.meta.cwd || !builder.meta.cwd) return;
    if (!isSameWorkspacePath(host.meta.cwd, builder.meta.cwd)) {
      log.warn('changes', 'race builder cwd differs from host; skip change linking', {
        hostSessionId,
        builderSessionId,
        hostCwd: host.meta.cwd,
        builderCwd: builder.meta.cwd,
      });
      return;
    }
    this.changes.link(hostSessionId, builderSessionId, builder.meta.cwd);
  }

  /** 补齐历史赛马角色会话的宿主家族挂接（幂等；旧数据迁移用）。
   *
   *  2026-09-25 之前的赛马角色会话落盘时没有 parentId —— 于是「按更新时间
   *  排序」时角色会话的活动顶不起宿主行（用户实证：宿主显示 13:41，同名
   *  下角色会话已到 21:47）。挂接只写 family 关系，绝不物理改写宿主
   *  updatedAt（红线见契约 22「会话展示时间与家族排序键解耦」）。
   *
   *  调用方在启动时传入 raceId → 宿主会话 id 的投影；只对**尚无 parentId**
   *  的角色会话落值，已有挂接（或角色会话/宿主已被删）一律跳过，重复启动
   *  无副作用。
   */
  linkRaceRoleFamilies(hostOfRace: (raceId: string) => string | undefined): void {
    let linked = 0;
    for (const s of this.sessions.values()) {
      const raceId = s.meta.raceId;
      if (!this.policyOf(s.meta).familyLinked || s.meta.parentId) continue;
      const hostSessionId = hostOfRace(raceId!);
      // 宿主缺失（总控台直发 / 宿主已删）→ 不挂家族边，保持原行为。
      if (!hostSessionId || !this.sessions.has(hostSessionId)) continue;
      s.meta.parentId = hostSessionId;
      linked += 1;
    }
    if (linked > 0) {
      this.persistMetas();
      log.info('session', 'backfilled race role family links', { linked });
    }
  }

  /** 回退到某提问将撤销的本会话文件清单 + 未归属变更计数；null = 该提问无快照（旧消息/cron 注入）。
   *  已归档会话只读：不提供回退预览。 */
  undoPreview(sessionId: string, messageId: string): Promise<UndoPreview | null> {
    const s = this.sessions.get(sessionId);
    if (s?.meta.archived) return Promise.resolve(null);
    return s ? this.changes.undoPreview(sessionId, s.meta.cwd, messageId) : Promise.resolve(null);
  }

  /**
   * 回退到某个提问：还原文件 → 截断消息（先全量备份）→ 重置引擎
   * 上下文（下次 prompt 以截断后历史作 contextSeed 新建引擎会话）。
   * 返回被移除的提问内容供输入框回填。
   */
  async undoToMessage(
    sessionId: string,
    messageId: string,
  ): Promise<{ text: string; attachments?: string[]; selections?: ChatSelection[]; sentAsGoal?: boolean }> {
    const s = this.require(sessionId);
    if (s.meta.archived) {
      throw new Error(L('已归档会话不能回退提问', 'Archived sessions cannot undo a prompt'));
    }
    if (s.meta.status === 'running' || s.meta.status === 'awaiting') {
      throw new Error(L('会话进行中，无法回退', 'Session is busy — cannot undo'));
    }
    // 投递在途（prompt 已收下、尚未交到引擎）期间拒绝回退：此刻消息可能还没落库
    //（appendUser 在 await runtime 之后），回退要么找不到它、要么与紧随其后的
    // 落库写入打架。手机端 RPC 侧早有同款守卫（rpcHandler 的 sessionUndo），
    // 桌面此前漏了 —— 双端口径必须一致（2026-10-01 幽灵提问事故的守卫面收口）。
    if (this.isDispatching(sessionId)) {
      throw new Error(L('会话正在投递消息，请稍候再回退', 'Session is dispatching a message — try again shortly'));
    }
    if (this.undoingSessions.has(sessionId)) {
      throw new Error(L('会话正在回退，请勿重复操作', 'Session is already being rolled back'));
    }
    this.undoingSessions.add(sessionId);
    try {
      const messages = this.getMessages(sessionId);
      const idx = messages.findIndex((m) => m.kind === 'user' && m.id === messageId);
      if (idx < 0) throw new Error(L('未找到该提问', 'Question message not found'));
      const target = messages[idx] as Extract<UnifiedMessage, { kind: 'user' }>;

      // 先标记将被移除的提问：此刻仍在途的 markPrompt 快照完成后必须丢弃，
      // 不能补记指向已删消息的孤儿 mark（发送取消→立即回退的实测竞态）。
      let retired = this.retiredPromptMarks.get(sessionId);
      if (!retired) {
        retired = new Set();
        this.retiredPromptMarks.set(sessionId, retired);
      }
      for (const m of messages.slice(idx)) {
        if (m.kind === 'user') retired.add(m.id);
      }

      // 1. 磁盘文件还原到该提问发送前的快照（无快照 = 仅移除消息）；
      //    顺手清掉该提问可能已写入的 mark（在途快照由上面的 retired 集合拦截）。
      await this.changes.undoRevert(sessionId, s.meta.cwd, messageId);
      await this.changes.dropMark(sessionId, messageId).catch(() => undefined);

      // 2. 截断消息；先全量备份（数据安全底线：保留最近一次回退前的历史）。
      try {
        writeFileSync(this.messagesFile(sessionId).replace(/\.json$/, '.undo-bak.json'), JSON.stringify(messages), 'utf8');
      } catch {
        /* best effort */
      }
      // 回退用量沉淀：把将被截断移除的回合统计行以 merge 模式写入回退台账。
      // 提问次数 / 请求次数 / token / 费用均不随消息截断丢失；与删除台账分离，
      // 会话仍存活时 usageStats 也会叠加回退台账。
      const removedUsageRows = SessionManager.extractUsageRows(messages, s.meta.modelId, idx, s.meta.engine, s.meta.createdAt);
      if (removedUsageRows.length > 0) {
        await this.usageRollbackLedger.append(sessionId, s.meta.engine, removedUsageRows, { merge: true });
        // 卫生清理：本次回退覆盖到的回合若残留作废检查点（同 turnId），顺手
        // 移除 —— 回退台账行已接管其统计，扫描顺序也保证不双计，这里只防残行
        // 常年滞留台账文件。error 回合的检查点行不在 removedUsageRows 内，保留。
        await this.usageCheckpointLedger.removeTurns(
          sessionId,
          removedUsageRows.map((r) => r.turnId).filter((t): t is number => t !== undefined),
        );
      }
      const truncated = messages.slice(0, idx);
      // 文件写链完成前后都可能被 usageStats 读到：缓存立即失效，跨来源按
      // turnId 去重兜底写链窗口，避免旧行与回退台账短暂双计。
      this.usageRowCache.delete(sessionId);
      // 必须 await：远程回退（手机端）以本方法返回为「桌面已回退成功」的 ack，
      // 写链未落盘就返回会让手机的对账拉取读到旧尾部、把已回退消息合并回来。
      // 按会话串行的写链也保证先前排队的渲染层旧列表回写先于本次截断落盘。
      await this.saveMessages(sessionId, truncated);
      // 通知渲染层截断内存列表（手机远程回退不经渲染层，否则渲染层常驻的
      // 回退前完整历史会随下一条消息的防抖落盘覆盖回磁盘，已回退消息复活）。
      // 桌面本地回退已自行截断，收到本事件按 messageId 找不到即幂等跳过。
      //
      // 时序红线：本通知必须晚于所有**已产出**的信封 —— 合批积压里可能躺着
      // 指向被截断消息的 ops（如 turn_end 统计行、user.echo 原位替换），晚到会
      // 把刚截掉的提问/回复按 id 拼回视图尾部，用户随后在幽灵气泡上点回退即
      // 报「未找到该提问」（2026-09-23 实测）。先同步冲刷在途合批再发通知。
      this.flushBatchNow();
      // 广播留痕（此前发送侧与接收侧**两侧全无日志**）：判别「另一端回退后本端
      // 幽灵」时，`removedIds` 与后续 journal 的 put 取交集即可确定性地判断
      // 视图是否被迟到信封拼回（成因②/c 的现场证据）。上限 20 条防爆。
      const removedIds = messages.slice(idx).map((m) => m.id);
      log.info('session', 'messages truncated broadcast', {
        sessionId,
        messageId,
        kept: truncated.length,
        removedCount: removedIds.length,
        removedIds: removedIds.slice(0, 20),
        delivered: !!(this.target && !this.target.isDestroyed()),
      });
      if (this.target && !this.target.isDestroyed()) {
        try {
          this.target.send(IPC.sessionMessagesTruncated, { sessionId, messageId });
        } catch {
          /* 渲染帧失效：磁盘已截断，下次水合读到的就是新内容 */
        }
      }

      // 3. 重置引擎绑定 — 引擎侧历史无法截断（codex/kimi 无 rollback API），
      //    统一换新会话 + contextSeed 重播，三引擎行为一致。
      await this.close(sessionId);
      s.meta.engineSessionId = undefined;
      s.meta.engineSessionCwd = undefined;
      // goal 随引擎会话一起消亡（codex/kimi 的 goal 绑定 engineSessionId，上面已重置）：
      // 清本地台账并向渲染层/移动端投影 clear（双端同语义），否则 GoalBar 幽灵常驻、
      // canSuspendAdapter / cancel 的 goal 判定对着一个引擎已不存在的目标误判。
      this.goalClocks.delete(sessionId);
      if (this.goalStatus.delete(sessionId)) {
        this.forward(sessionId, { type: 'goal.update', goal: null });
      }
      // 引擎会话已换新：旧会话里「图片已以文本进过引擎」的登记不再成立，必须
      // 清掉 —— 下一条 prompt 的 buildHistoryImageNote 才会把截断后历史里的
      // 图片描述补注进新会话（走缓存/截止线/进度/跳过按钮）。
      this.textedImages.delete(sessionId);
      // 回退事务到此必须同步收尾，不能再做任何网络/视觉转写：历史图片描述
      // 留给下一条 prompt 的 buildHistoryImageNote —— 那条路径已有发送截止线、
      // 进度提示和「跳过历史转写」按钮；这里若逐张转写，视觉端点慢/挂起时
      // 会把「回退一个提问」拖成数分钟到十几分钟（用户实测）。
      // 种子因此按路径文本渲染历史图片（旧有零网络降级行为），下条消息会补注。
      // 预算 = 本会话已知窗口的一半：回退后重播的是「用户显式保留的那部分历史」，
      // 不该再被静默裁到 40k（比旧行为完整），但也不能超过引擎一次能吞下的量。
      // 文档附件不能在回退事务里同步解析（pdfjs 解析大 PDF 会拖慢手机端 ack，
      // 违反上面「回退不收网络/视觉重活」的红线）：先按路径文本落种子（旧口径），
      // 再把「含提取正文」的升级登记进 seedInflight —— 下一条消息发送前会等它。
      const replaySeed =
        truncated.length > 0
          ? serializeHandoverHistory(truncated, undefined, this.replaySeedBudgetForSync(sessionId)).text
          : undefined;
      s.meta.contextSeed = replaySeed;
      if (replaySeed) this.queueSeedDocumentUpgrade(sessionId, replaySeed);
      // undo 后的种子是 **replay 口径**（不是切引擎交接），必须摘掉交接标记 —— 否则
      // 交接会话在首发前 undo，残留的 true 会让**之后**的降级补种种子继承豁免，绕过闸门
      // 的「切小窗防超窗」保护（审核第三轮次要项①）。
      s.meta.contextSeedIsHandover = undefined;
      this.persistMetas();
      log.info('session', 'undo to message completed', {
        sessionId,
        messageId,
        keptMessages: truncated.length,
        removedMessages: messages.length - idx,
        contextSeedChars: s.meta.contextSeed?.length ?? 0,
      });

      // selections 快照一并返回：回填输入框时按标记原位重建选区/批注胶囊，
      // 否则魔法贴退化为纯文本、发送时不再携带快照内容。
      // sentAsGoal 一并返回：goal 提问回退后重发必须仍走 setGoal（goal 编辑语义），
      // 否则退化为普通消息（队列项编辑路径的 item.goal 是同口径对照）。
      return { text: target.text, attachments: target.attachments, selections: target.selections, sentAsGoal: target.sentAsGoal };
    } finally {
      this.undoingSessions.delete(sessionId);
    }
  }

  /** Steer the running turn; false = not supported / not steerable (re-queue). */
  async steer(sessionId: string, text: string, attachments?: string[], messageId?: string, displayText?: string): Promise<boolean> {
    if (this.undoingSessions.has(sessionId)) return false;
    // worktree 占用期返回 false：渲染层把该条留在队列/改排队，占用结束自动出队。
    if (this.worktreeOpBlocking(sessionId)) return false;
    const ctrl = new AbortController();
    this.trackPendingDispatchAbort(sessionId, ctrl, { userMessageId: messageId, kind: 'steer' });
    let dispatched = false;
    const markDispatched = (): void => {
      // 已交到 adapter.steer：后续停止走 adapter.cancel 的回合中断。
      dispatched = true;
      this.untrackPendingDispatchAbort(sessionId, ctrl);
    };
    try {
      return await this.steerInner(sessionId, text, attachments, messageId, ctrl.signal, markDispatched, displayText);
    } catch (err) {
      // 视觉转写期被中止 = 用户停止：按不可注入返回 false，渲染层把该条
      // steer 留在队列/改为排队，不把 AbortError 当引擎故障上报。
      if (ctrl.signal.aborted && !dispatched) return false;
      throw err;
    } finally {
      this.untrackPendingDispatchAbort(sessionId, ctrl);
    }
  }

  /** 撤回一条已被引擎受理、尚未消费的 steer（「引导中」撤回）。
   *
   * 契约（与渲染层 chatStore.cancelSteer 对齐）：
   *   · 无 `adapter.cancelSteer` → `'unsupported'`（能力面 steerCancel 的 unsupported 引擎）；
   *   · adapter 返回 `'cancelled'` → 清 SteerEchoTracker 待回显登记（不再补发
   *     user.echo）+ forward `steer.cancelled`（reason:'user'）+ 返回 `'cancelled'`；
   *   · adapter 返回 `'consumed'` → **不清登记**（等 steer.confirmed / 60s 兜底），
   *     返回 `'consumed'`；渲染层保持 steering 等确认事件移除，并提示「已进入当前回合」；
   *   · adapter 自行 emit `steer.cancelled`（reason:'engine'）→ 由 onEngineEvent
   *     清登记并 forward；若显式 cancelSteer 在途，则以先到的事件帧为准，
   *     本方法不再重复 forward（同一撤回只出一帧）。
   */
  async cancelSteer(sessionId: string, messageId: string): Promise<SteerCancelResult> {
    const s = this.require(sessionId);
    const adapter = s.adapter;
    // 适配器缺席 = 会话已关闭/尚未运行（'unknown'，让 UI 如实提示并回拉快照）；
    // 只有适配器存在但没有撤回通道时才是 'unsupported'。
    if (!adapter) return 'unknown';
    if (!adapter.cancelSteer) return 'unsupported';
    let result: SteerCancelResult;
    // 在途标记必须先于 adapter 调用：adapter 可能在 Promise 兑现前同步 emit
    // `steer.cancelled`，forward 据此记录「事件已下发」，避免下面重复 forward。
    // 并发撤回同一 messageId 复用同一 marker（引用计数），否则后一次覆盖前一次
    // 会让先到者在 finally 后重复 forward，同一撤回出两帧。
    const inFlightKey = this.steerCancelKey(sessionId, messageId);
    const marker = this.steerCancelInFlight.get(inFlightKey) ?? { forwarded: false, refs: 0 };
    marker.refs += 1;
    this.steerCancelInFlight.set(inFlightKey, marker);
    try {
      result = await adapter.cancelSteer(messageId);
    } catch (err) {
      log.warn('session', 'cancelSteer failed', { sessionId, messageId }, err);
      return 'unknown';
    } finally {
      marker.refs -= 1;
      if (marker.refs <= 0) this.steerCancelInFlight.delete(inFlightKey);
    }
    if (result === 'cancelled') {
      // 已撤销：清待回显登记（该 steer 不会再有 user.echo），并如实通知渲染层
      // 清 steering 标记、**保留队列项在原位置**（之后按普通排队项派发）。
      // adapter 已自行 emit 并下发过同一撤回时不再重复（同一撤回只出一帧）。
      this.cancelPendingSteerEcho(sessionId, messageId);
      if (!marker.forwarded) this.forward(sessionId, { type: 'steer.cancelled', messageId, reason: 'user' });
    }
    // 'consumed'：保留待回显登记 —— 由 steer.confirmed 或 60s 兜底收口
    // （契约要求不静默删除、不假装成功；渲染层据返回值提示「已进入当前回合」）。
    return result;
  }

  private async steerInner(
    sessionId: string,
    text: string,
    attachments: string[] | undefined,
    messageId: string | undefined,
    signal: AbortSignal,
    markDispatched: () => void,
    displayText?: string,
  ): Promise<boolean> {
    throwIfAborted(signal);
    const s = this.require(sessionId);
    if (!s.adapter?.steer) return false;
    const confirmable = !!s.adapter.steerConfirmable && !!messageId;
    // 回显文本 = 用户气泡口径（渲染层给的显示文本；缺省退化为原样 —— 远程
    // 直发等无信封来源）。**下发文本**仍用 sendText（信封 + 文档提取 + 转写）。
    const echoText = displayText ?? text;
    // 与 prompt 同一条自动转写链路：命中配置的图片附件先转写再注入。
    // 与 prompt 同规的发送等待上限兜底（此前 steer 无 deadline，视觉端点
    // 卡死时注入会挂到 fetch 超时×2 + 限流排队，数分钟无响应）+ 进度提示。
    let sendText = text;
    let sendAttachments = attachments;
    // 与 prompt 同一顺序：先本地提取文档文本（跳过引擎原生可收的扩展名），
    // 再做图片视觉转写。
    if (attachments?.length) {
      const plan = this.documentPlan(s);
      const doc = await this.abortable(
        signal,
        enrichTextWithDocuments(text, attachments, signal, plan.nativeExtensions, plan.forcedExtractExtensions),
      );
      sendText = doc.text;
      sendAttachments = this.withoutForcedExtractedDocuments(attachments, plan.forcedExtractExtensions);
    }
    if (this.visionTools && this.settings.get().vision.enabled && sendAttachments?.length) {
      const cfg = this.settings.get().vision;
      const tracker = this.visionProgressTracker(sessionId);
      const deadlineAt = Date.now() + effectiveVisionDeadlineMs(cfg);
      try {
        const vt = await this.withVisionDeadline(
          sessionId,
          deadlineAt,
          transcribeForModel(
            cfg,
            s.meta.engine,
            this.visionModelId(s.meta.engine, s.meta.modelId || ''),
            sendText,
            sendAttachments,
            this.visionTools,
            tracker.track('current'),
            tracker.delta('current'),
            signal,
          ),
          () => degradeOnDeadline(sendText, sendAttachments, this.visionOnError(s.meta.engine)),
          signal,
        );
        throwIfAborted(signal);
        this.announceVisionOutcome(sessionId, vt);
        sendText = vt.text;
        sendAttachments = vt.attachments;
        if (vt.transcribed) {
          // 图片已转文本进引擎 → 登记 textedImages（历史补注不再重复处理）。
          const set = this.textedImages.get(sessionId) ?? new Set<string>();
          for (const p of attachments ?? []) set.add(p);
          for (const p of sendAttachments ?? []) set.add(p);
          this.textedImages.set(sessionId, set);
        }
      } finally {
        tracker.close();
      }
    }
    let ok = false;
    throwIfAborted(signal);
    if (confirmable) {
      // 预登记：引擎的 userMessage item 通知可能早于 turn/steer 响应恢复
      // 到达（同一 JSONL chunk 内先于 await 恢复被处理），晚登记会错过确认。
      this.trackPendingSteerEcho(sessionId, messageId!, echoText, sendAttachments);
    }
    try {
      // 与普通提问同语义：注入前先拍「该提问发送前」的快照，作为回退还原点。
      // 快照失败/超时（引擎正在写盘/影子 git 不可用）不影响注入，undo 自动
      // 降级为「无快照」消息级回退——最坏情况与旧行为一致，不会更糟。
      if (messageId && s.meta.cwd) {
        // steer 注入运行中的回合：mark 与当前回合共享 turnSeq（回退时按回合
        // 选择会包含 steer 之前的部分 —— 已知限制，与既有 ts 行为一致）。
        await this.abortable(signal, this.markPromptBestEffort(sessionId, s.meta.cwd, messageId, signal, true));
      }
      throwIfAborted(signal);
      markDispatched();
      ok = await s.adapter.steer(sendText, sendAttachments, messageId);
    } finally {
      // 注入失败/被拒（含抛错）时清理孤儿快照标记，避免台账堆积。
      if (!ok && messageId) {
        await this.changes.dropMark(sessionId, messageId).catch(() => undefined);
        if (confirmable) this.cancelPendingSteerEcho(sessionId, messageId);
      }
    }
    if (!ok) return false;
    if (!confirmable) {
      // kimi 等无确认能力的引擎：接受即视为已注入，立即回显（原行为）。
      this.forward(sessionId, { type: 'user.echo', turnId: 0, text: echoText, attachments: sendAttachments, messageId });
    }
    return true;
  }

  /** 登记待确认的 steer 回显（实现与超时兜底语义见
   *  session/steerEchoTracker.ts）。 */
  private trackPendingSteerEcho(
    sessionId: string,
    messageId: string,
    text: string,
    attachments?: string[],
  ): void {
    this.steerEcho.track(sessionId, messageId, text, attachments);
  }

  /** 取消登记（注入被拒/会话关闭）：不回显、只清定时器。 */
  private cancelPendingSteerEcho(sessionId: string, messageId: string): void {
    this.steerEcho.cancel(sessionId, messageId);
  }

  /** 确认/超时路径统一出口（审计与回显语义见 session/steerEchoTracker.ts）。 */
  private flushPendingSteerEcho(sessionId: string, messageId: string, turnId = 0, confirmed = false): void {
    this.steerEcho.flush(sessionId, messageId, turnId, confirmed);
  }

  private clearPendingSteerEcho(sessionId: string): void {
    this.steerEcho.clear(sessionId);
  }

  /** Engine-native goal (codex thread/goal 或 kimi KAP goal_objective)。
   *  Throws for adapters without a goal API（UI 已按能力快照隐藏入口）。
   *  goal API 只有 objective 文本、无附件载体：命中视觉名单的图片先转写为
   *  文字注入（与 prompt 通道同策略/同发送上限）；剩余附件（未命中名单的
   *  图片 + 非图片文件）退化为路径附注，goal 续跑回合可读路径
   * （view_image 类工具）——此前渲染层静默丢弃附件，图片发不出去。 */
  async setGoal(sessionId: string, objective: string, attachments?: string[], userMessageId?: string): Promise<void> {
    const s = this.require(sessionId);
    if (s.meta.archived) {
      throw new Error(L('已归档不能继续输入，若需要输入请还原归档', 'This chat is archived — restore it before setting goals'));
    }
    // 全程在途：冷启动 start() 会推 goal.update null 冲残留，此标记让
    // onEngineEvent 抑制该 null，保护渲染层乐观 GoalBar。必须在 ensureRuntime
    // 之前置位（start() 发生在 ensureRuntime 内部，晚置位等于没保护）。
    this.goalDispatchInFlight.add(sessionId);
    const ctrl = new AbortController();
    this.trackPendingDispatchAbort(sessionId, ctrl, { userMessageId, kind: 'goal' });
    this.dispatchingBegin(sessionId);
    const markDispatched = (): void => {
      // 已交到 adapter：后续「停止」走 adapter.cancel / goal pause 路径，
      // 不再 abort 本次投递。
      this.untrackPendingDispatchAbort(sessionId, ctrl);
    };
    try {
      await this.setGoalInner(s, sessionId, objective, attachments, ctrl.signal, markDispatched, userMessageId);
    } finally {
      this.untrackPendingDispatchAbort(sessionId, ctrl);
      this.dispatchingEnd(sessionId);
      this.goalDispatchInFlight.delete(sessionId);
    }
  }

  private async setGoalInner(
    s: LiveSession,
    sessionId: string,
    objective: string,
    attachments: string[] | undefined,
    signal: AbortSignal,
    markDispatched: () => void,
    userMessageId?: string,
  ): Promise<void> {
    throwIfAborted(signal);
    await this.abortable(signal, this.ensureRuntime(s));
    throwIfAborted(signal);
    if (!s.adapter?.setGoal) throw new Error(L(`引擎 ${s.meta.engine} 不支持原生 Goal`, `Engine ${s.meta.engine} does not support native Goal`));
    // 「Sent as goal」用户消息落库（引擎 goal 通道不产出用户消息；渲染层乐观气泡
    // 只是视图，磁盘权威在这里）。失败/投递期中止时回滚该条 —— 与渲染层撤回同语义。
    if (userMessageId) {
      this.appendUserMessageFromPrompt(sessionId, { userMessageId, text: objective, attachments, sentAsGoal: true });
    }
    try {
    let text = objective;
    let rest = attachments;
    // goal 通道同样先做本地文档文本提取（跳过引擎原生可收的扩展名）；
    // 无附件/无文档时零开销透传。预处理与 prompt 通道一样可被停止键打断。
    if (attachments?.length) {
      const plan = await this.abortable(signal, Promise.resolve(this.documentPlan(s)));
      text = (
        await this.abortable(
          signal,
          enrichTextWithDocuments(
            objective,
            attachments,
            signal,
            plan.nativeExtensions,
            plan.forcedExtractExtensions,
          ),
        )
      ).text;
      rest = this.withoutForcedExtractedDocuments(attachments, plan.forcedExtractExtensions);
    }
    if (this.visionTools && this.settings.get().vision.enabled && rest?.length) {
      const cfg = this.settings.get().vision;
      const tracker = this.visionProgressTracker(sessionId);
      try {
        // 截止线在引擎就绪后起算（同 prompt 通道：spawn/握手不吃 deadline）。
        const deadlineAt = Date.now() + effectiveVisionDeadlineMs(cfg);
        const vt = await this.withVisionDeadline(
          sessionId,
          deadlineAt,
          this.abortable(signal, transcribeForModel(cfg, s.meta.engine, this.visionModelId(s.meta.engine, s.meta.modelId || ''), text, rest, this.visionTools, tracker.track('current'), tracker.delta('current'))),
          () => degradeOnDeadline(text, rest, this.visionOnError(s.meta.engine)),
          signal,
        );
        throwIfAborted(signal);
        this.announceVisionOutcome(sessionId, vt);
        // 转写成功 → 登记 textedImages，历史补注不再重复处理（同 prompt 通道）。
        if (vt.transcribed) {
          const set = this.textedImages.get(sessionId) ?? new Set<string>();
          for (const p of attachments ?? []) set.add(p);
          for (const p of rest ?? []) set.add(p);
          this.textedImages.set(sessionId, set);
        }
        text = vt.text;
        rest = vt.attachments;
      } finally {
        tracker.close();
      }
    }
    if (rest?.length) {
      text = [text, ...rest.map((p) => (inlineImageMime(p) ? `[图片] ${p}` : `[附件] ${p}`))].filter(Boolean).join('\n');
    }
    throwIfAborted(signal);
    markDispatched();
    await s.adapter.setGoal(text);
    } catch (err) {
      // 落库已发生但投递失败：回滚该条用户消息（渲染层乐观气泡同语义撤回）。
      if (userMessageId) this.messageStore.remove(sessionId, userMessageId);
      throw err;
    }
  }

  async controlGoal(sessionId: string, action: GoalControlAction): Promise<void> {
    const s = this.require(sessionId);
    await this.ensureRuntime(s);
    if (!s.adapter?.controlGoal) throw new Error(L(`引擎 ${s.meta.engine} 不支持原生 Goal`, `Engine ${s.meta.engine} does not support native Goal`));
    await s.adapter.controlGoal(action);
  }

  /** 原生 swarm 模式开关（kimi KAP）。无原生面的引擎 UI 不渲染该控件
   *  （capabilities.swarm 门控），正常不会走到这。 */
  async setSwarm(sessionId: string, active: boolean): Promise<void> {
    const s = this.require(sessionId);
    await this.ensureRuntime(s);
    if (!s.adapter?.setSwarm) throw new Error(L(`引擎 ${s.meta.engine} 不支持原生 Swarm`, `Engine ${s.meta.engine} does not support native Swarm`));
    await s.adapter.setSwarm(active);
  }

  /** 原生塔模式开关（kimi KAP）。无原生面的引擎 UI 不渲染该控件与行条
   *  （capabilities.tower 门控）。
   *
   *  **错误必须原样上抛**（不包不改）：塔是**工作区级单例**，enter() 的四种失败
   *  （实验开关未开 / 特性未装配 / 非主 agent / 别的忙会话持有）都要如实到 UI，
   *  由 store 回滚开关并按类型化特征展示原因 —— 吞错就是「界面说开了、引擎没开」。
   *
   *  成功后立刻重读一次快照：塔可能**已存在**（同一工作区之前开过），此时
   *  `state.json` 里已有 mission/roster，行条不该等下一个 Tower* 工具调用才出数据。 */
  async setTower(sessionId: string, active: boolean, base?: string): Promise<void> {
    const s = this.require(sessionId);
    await this.ensureRuntime(s);
    if (!s.adapter?.setTower) throw new Error(L(`引擎 ${s.meta.engine} 不支持原生塔模式`, `Engine ${s.meta.engine} does not support native tower mode`));
    // ⚠ 开塔前置校验（**必须在调引擎之前**，见 assertTowerBaseSafe 的注释）：
    // 引擎对「base 分支不存在」不是报错而是**静默切走用户主检出并提交其未提交改动**。
    if (active) await assertTowerBaseSafe(s.meta.cwd, base);
    await s.adapter.setTower(active, base);
    void this.refreshTowerSnapshot(sessionId).catch(() => undefined);
  }

  // ---------------------------------------------------------------- 本轮计时

  /** 本轮执行已流逝毫秒 + 回合身份（实现与跨端乱序/单调性语义见
   *  session/turnClock.ts）。无活跃回合返回 undefined。 */
  turnElapsedFor(sessionId: string): { id: string; ms: number } | undefined {
    return this.turnClock.elapsed(sessionId);
  }

  /** 空闲→忙碌跳变盖章（已忙碌不重盖，语义见 session/turnClock.ts）。 */
  private stampTurnClock(sessionId: string): void {
    this.turnClock.stamp(sessionId);
  }

  /** 回表（非运行态 / 回合收尾，语义见 session/turnClock.ts）。 */
  private clearTurnClock(sessionId: string): void {
    this.turnClock.clear(sessionId);
  }

  // ---------------------------------------------------------------- 塔（Tower）

  /** 会话级塔快照缓存（进程内瞬态，不落盘）。
   *  与影子 git 判拒同教训：**状态类数据必须有一条补拉通道**，否则切会话/
   *  冷启动/重连后行条与看板丢失。 */
  private readonly towerSnapshots = new Map<string, TowerSnapshot>();
  /** 在途重读（单飞：塔一次动作可能连发多个 Tower* 结果，避免并发读盘风暴）。 */
  private readonly towerSnapshotInFlight = new Map<string, Promise<TowerSnapshot>>();
  /** 在途重读期间到达过「手动刷新」请求 —— 合并到那一次读盘上，但仍要推帧。
   *  不这样做的话：用户点刷新的那一刻恰好有自动重读在飞（单飞把它吞掉），
   *  推送就被去重逻辑吃掉，远端年龄不动（「点了没反应」）。 */
  private readonly towerSnapshotForce = new Set<string>();

  /** 会话所属仓库的塔快照（null = 从未读过 / 会话不存在）。渲染层行条与手机端
   *  runtime 投影的同一真源。 */
  towerSnapshotFor(sessionId: string): TowerSnapshot | null {
    return this.towerSnapshots.get(sessionId) ?? null;
  }

  /** 塔的实时在跑成员数（补拉用）。与 bg / shadowRefusal 同教训：**状态类数据必须
   *  有补拉通道**，否则手机冷启动/重连后「N 在跑」显示 0，直到计数下次变化才修正
   *  （而塔的成员可能整段运行期不再变化 —— 那就是持续的错误读数）。
   *  真源是适配器台账，故走 adapter 的可选方法；无该面返回 undefined（不编造 0）。 */
  towerRunningFor(sessionId: string): number | undefined {
    const rec = this.sessions.get(sessionId);
    return rec?.adapter?.towerRunningCount?.();
  }

  /** 塔基准分支候选（开塔弹层下拉的数据源）。
   *
   *  **只读**：不碰适配器、不碰引擎会话，只对该会话的 `cwd` 跑纯查询 git 子命令
   *  （见 `towerBranches` 模块头注释）。故**无需 ensureRuntime** —— 开塔弹层要在
   *  用户点开关之前就把候选摆出来，此时引擎进程可能还没起（拉起来只为读分支名
   *  是纯粹的浪费，且会让弹层多等几秒）。
   *
   *  会话不存在时给 `error` 而不是空列表：谎报「这个仓库没有分支」会让用户去
   *  查仓库，而真实原因是会话已经不在了。 */
  async towerBranchesFor(sessionId: string): Promise<TowerBranchList> {
    const s = this.sessions.get(sessionId);
    if (!s) return { ok: false, reason: 'error', current: null, branches: [] };
    return readTowerBranches(s.meta.cwd);
  }

  /** 读该会话所属仓库的塔收件箱（只读；见 `towerInbox` 模块头注释）。
   *
   *  **无需 ensureRuntime**（与 `towerBranchesFor` 同因）：纯读盘，不碰适配器、
   *  不碰引擎会话 —— 用户点开收件箱时引擎可能还没起，拉起来只为读几个 md 是浪费。
   *
   *  会话不存在时给 `unreadable` 而不是空列表：谎报「没有消息」会让用户以为塔
   *  什么都没收到，而真实原因是会话已经不在了。 */
  async towerInboxFor(sessionId: string): Promise<TowerInboxView> {
    const s = this.sessions.get(sessionId);
    if (!s) return { ok: false, reason: 'unreadable', messages: [], omitted: 0 };
    return readTowerInbox(s.meta.cwd);
  }

  /** 主动把在跑成员数推给渲染层（IPC 补拉通道调用；见 towerRunningFor 的注释）。 */
  pushTowerMemberCount(sessionId: string): void {
    const running = this.towerRunningFor(sessionId);
    if (running === undefined) return;
    this.forward(sessionId, { type: 'tower.members', running, total: running });
  }

  /**
   * 重读塔快照并推送（幂等、单飞、永不抛错）。
   *
   * 触发点：
   *   · 会话水合 / 切会话（渲染层补拉走 towerSnapshotFor）
   *   · `tower.update` 变 true
   *   · **任意 `Tower*` 工具结果到达**（塔每次动作都会重写 state.json，而那个
   *     调用我们已经看得见 —— 这就是免费的失效信号，不需要文件监听）
   *   · 用户手动刷新（远端 `session.towerSnapshot`，见 `force`）
   *
   * `force` = 即使内容无实质变化也推一帧。**只有手动刷新该用它**：
   * 自动触发点靠去重降噪，而手动刷新必须让消费端拿到新 `readAt` —— 远端没有
   * IPC 返回值那种本地回写通道，不推帧就等于「用户点了刷新，年龄却不动」。
   */
  async refreshTowerSnapshot(
    sessionId: string,
    opts?: { force?: boolean },
  ): Promise<TowerSnapshot | null> {
    const s = this.sessions.get(sessionId);
    if (!s) return null;
    // 先登记再判单飞：在途期间到达的手动刷新也要兑现「必须推帧」。
    if (opts?.force) this.towerSnapshotForce.add(sessionId);
    const existing = this.towerSnapshotInFlight.get(sessionId);
    if (existing) return existing;
    // ⚠ 归属校验必须拿**引擎会话 id**（`session_<uuid>`），不是应用会话 id。
    // 引擎 `store.adopt(this.sessionCtx.sessionId)` 写进 `state.json.sessionId` 的是
    // **KAP 会话 id**（`sessionLifecycleService.createSessionId() = 'session_' + randomUUID()`），
    // 而 `s.meta.id` 是本程序的 `randomUUID()`（无前缀）—— 两者永不可能相等，
    // 传错会让每次读取恒返 `owned-by-other-session`，看板 100% 不可用**且显示假文案**
    //（「塔属于另一个会话」）。本机 sessions.json 实证：
    //   id=6af8211c-…  ⇄  engineSessionId=session_361b3804-…
    // 引擎尚未建会话时 engineSessionId 为空 → 传 undefined（归属校验按「无主」放行，
    // 不会误判成别人的塔）。
    const ownerId = s.meta.engineSessionId || undefined;
    const run = readTowerSnapshot(s.meta.cwd, ownerId)
      .catch((err): TowerSnapshot => {
        log.warn('tower', 'snapshot read failed', { sessionId }, err instanceof Error ? err : undefined);
        return {
          status: 'unreadable',
          missions: [],
          roster: [],
          reviewGate: [],
          inboxCount: 0,
          findingsCount: 0,
          readAt: Date.now(),
        };
      })
      .then((snap) => {
        this.towerSnapshotInFlight.delete(sessionId);
        // 取走并清除「手动刷新」登记（一次读盘只兑现一次）。
        const force = this.towerSnapshotForce.delete(sessionId);
        // 会话可能在读盘期间被删 —— 丢弃结果，不往已消失的会话推事件。
        if (!this.sessions.has(sessionId)) return snap;
        const prev = this.towerSnapshots.get(sessionId);
        this.towerSnapshots.set(sessionId, snap);
        // 只在**实质变化**时推送（readAt 每次都变，不能进比较）；
        // 手动刷新例外 —— 它要的就是新 readAt（见方法的 `force` 说明）。
        if (force || !prev || towerSnapshotChanged(prev, snap)) {
          this.forward(sessionId, { type: 'tower.snapshot', snapshot: snap });
        }
        return snap;
      });
    this.towerSnapshotInFlight.set(sessionId, run);
    return run;
  }

  /** 会话删除时清缓存（防进程内无界增长 + 防 id 复用时串数据）。 */
  private dropTowerSnapshot(sessionId: string): void {
    this.towerSnapshots.delete(sessionId);
    this.towerSnapshotInFlight.delete(sessionId);
    this.towerSnapshotForce.delete(sessionId);
  }

  async setModel(sessionId: string, modelId: string): Promise<void> {
    const s = this.require(sessionId);
    const prev = s.meta.modelId;
    s.desiredModel = modelId; // 登记在等待之前 — 启动快照不得覆盖用户选择
    try {
      if (s.starting) await s.starting; // 后台启动中 — 等握手完再下发
      await s.adapter?.setModel(modelId);
      s.meta.modelId = modelId;
    } catch (err) {
      s.meta.modelId = prev; // 下发失败恢复原值（引擎实际状态未变）
      throw err;
    } finally {
      if (s.desiredModel === modelId) s.desiredModel = undefined;
    }
    // 适配器空闲挂起/未启动时不会有任何 models.update 发出（乐观回发只挂在
    // adapter.setModel 尾部），事件喂的两层快照（runtimeSnaps / 远端
    // runtimeCache）停留在旧模型、且在 buildRuntimeView 里优先级高于 meta —
    // 手机端切模型「点了没反应」，回首页再进要靠 warmUp 重启引擎才恢复
    // （2026-10-01 实测）。成功路径与 setEffort 同形：补快照 + 广播 meta
    // 补丁，不依赖乐观更新的消费端（手机 runtime 投影）即时对齐；失败路径
    // 引擎状态未变、两层快照本就是旧值，无需回滚。
    const knownModels = this.runtimeSnaps.get(sessionId)?.models;
    this.noteRuntimeSnap(sessionId, {
      models: { current: modelId, available: knownModels?.available ?? [] },
    });
    this.forward(sessionId, { type: 'session.meta', patch: { modelId } });
    this.persistMetas();
    // 切模型即时同步窗口（契约 285）：适配器空闲挂起/未启动时不会有 models.update，
    // 手机端行条会停在旧窗口（桌面另有本地 syncUsageContextWindow，会假绿）。
    this.syncContextWindowForModel(sessionId, modelId);
  }

  /** KAP 会话锁接管：仅在用户确认另一个 Kimi Code 进程已退出时调用。
   *  适配器自己会拒绝「本会话正在跑回合」的接管；引擎错误原样上抛。 */
  async takeoverSession(sessionId: string): Promise<void> {
    const s = this.require(sessionId);
    if (s.starting) await s.starting;
    if (!s.adapter) await this.ensureRuntime(s);
    if (!s.adapter?.takeoverSession) {
      throw new Error(L('当前引擎不支持会话接管', 'This engine does not support session takeover'));
    }
    await s.adapter.takeoverSession();
  }

  /** KAP 会话重载：重读 config / 插件 / 技能 / 子代理目录；引擎忙碌时回 40901，
   *  由调用方决定排队或提示。 */
  async reloadSession(sessionId: string): Promise<void> {
    const s = this.require(sessionId);
    if (s.starting) await s.starting;
    if (!s.adapter) await this.ensureRuntime(s);
    if (!s.adapter?.reloadSession) {
      throw new Error(L('当前引擎不支持会话重载', 'This engine does not support session reload'));
    }
    await s.adapter.reloadSession();
  }

  /** 子代理模型会话覆盖：写 meta 并持久化，随后通知活跃 adapter（claude 会在
   *  下一条消息回合边界重启生效）。模型值 'inherit' 会压过全局具体模型。 */
  async setSubagentModel(sessionId: string, engine: EngineId, slug: string, model: string): Promise<void> {
    const s = this.require(sessionId);
    if (subagentCapability(engine)?.scope === 'global') throw new Error(L('该引擎的子代理模型为全局作用域，请在设置页修改', 'This engine uses global subagent models  edit them in Settings'));
    if (s.starting) await s.starting;
    // 准入必须按**合并后**的角色表（内置 ⊕ 已存）：UI 列的行来自 mergedSubagentRoles，
    // 内置角色（omp scout/task 等）未存过也应该可点 —— 只比对已存表会让首次覆盖
    // 恒定抛「角色不存在」，入口给了却永远拒绝。
    const roles = mergedSubagentRoles(engine, this.settings.get().subagentRoles?.[engine]);
    if (!roles.some((r) => r.slug === slug)) throw new Error(L('子代理角色不存在：' + slug, 'Subagent role not found: ' + slug));
    // 模型值同样准入：claude 的 'default' 等主模型专有槽位对 AgentDefinition 非法
    // （桌面选择器已排除，手机端会把 default 端上来）→ 一旦落进 meta，该会话的
    // initialize.agents 整帧可能被 CLI 拒（所有角色覆盖一起失效），必须挡在入口。
    if (!isValidSubagentModel(engine, model)) throw new Error(L('子代理模型不合法：' + model, 'Invalid subagent model: ' + model));
    const prev = s.meta.subagentOverrides?.[engine]?.[slug];
    const engineOverrides = { ...(s.meta.subagentOverrides?.[engine] ?? {}) };
    engineOverrides[slug] = model;
    s.meta.subagentOverrides = { ...(s.meta.subagentOverrides ?? {}), [engine]: engineOverrides };
    this.forward(sessionId, { type: 'session.meta', patch: { subagentOverrides: s.meta.subagentOverrides } });
    this.persistMetas();
    const defs = this.resolveSubagentDefs(s.meta);
    await s.adapter?.setSubagentModels?.(defs);
    // codex/omp 无热下发：标记待生效 → 空闲即挂起该会话进程，忙则等收尾。
    this.markSubagentApplyPending(engine, sessionId);
    log.info('session', 'subagent model set', { sessionId, engine, slug, model, prev });
  }

  /** settings.subagentRoles 变更后刷新活跃会话的 adapter（defs 已是合并态）。
   *  changed 只含**内容真的变了**的引擎（调用方用 changedSubagentRoleEngines 求差）；
   *  缺省 = 全部引擎（兼容未传参的调用方）。手机端每次提交都带全量表，无差别入队会把
   *  没改的引擎也挂起一次（白给冷启动，共享 server 还会被无谓重启）。 */
  refreshSubagentRoles(changed?: EngineId[]): void {
    const engines = new Set<EngineId>(changed ?? [...this.sessions.values()].map((s) => s.meta.engine));
    for (const [sessionId, s] of this.sessions) {
      if (!engines.has(s.meta.engine)) continue;
      if (!s.adapter?.setSubagentModels) continue;
      s.adapter.setSubagentModels(this.resolveSubagentDefs(s.meta));
      log.info('session', 'subagent roles refreshed', { sessionId, engine: s.meta.engine });
    }
    // spawn 级配置（codex/omp）要挂起进程才生效：逐个引擎入队，空闲即挂起。
    for (const engine of engines) this.markSubagentApplyPending(engine);
  }

  /** 引擎内置代理覆盖变更（进程级 env 开关 + 同名接管，如 claude「Explore 跟随主模型」）：与
   *  refreshSubagentRoles 同一套生效路径 —— 活跃会话只记账待生效，换进程发生在
   *  下一条 prompt 的回合边界；未启动的会话在 spawn 时读取最新设置。
   *  只对**涉及开关的引擎**刷新（本应用目前只有 claude 登记了可改写的内置策略）。 */
  refreshBuiltinAgentOverrides(changed?: EngineId[]): void {
    const settings = this.settings.get();
    const engines = new Set<EngineId>(changed ?? [...this.sessions.values()].map((s) => s.meta.engine));
    for (const [sessionId, s] of this.sessions) {
      if (!engines.has(s.meta.engine)) continue;
      s.adapter?.setBuiltinAgentSwitches?.(settings.builtinAgentSwitches);
      s.adapter?.setBuiltinAgentTakeovers?.(settings.builtinAgentTakeovers);
      if (s.adapter?.setBuiltinAgentSwitches || s.adapter?.setBuiltinAgentTakeovers) {
        log.info('session', 'builtin agent overrides refreshed', { sessionId, engine: s.meta.engine });
      }
    }
    for (const engine of engines) this.markSubagentApplyPending(engine);
  }

  /** 外部入口：请求某引擎的子代理配置落地。kimi 统一子代理模型这类 host 级配置
   *  没有「角色表内容比对」可比（改的是 server PATCH 参数），由设置写入路径显式请求；
   *  空闲即换代重启，忙则排队等收尾。 */
  requestSubagentApply(engine: EngineId): void {
    this.markSubagentApplyPending(engine);
  }

  /** 引擎 CLI 升级的忙闸：该引擎此刻挡着「停进程」的会话数。
   *  与 `engineBusySessions` 同源 —— 那个是共享 server 换代的内部判据，这里是
   *  给 engineCliUpdate 用的公开读数（0 = 可安全停全部进程装新版本）。 */
  engineCliUpdateBlockers(engine: EngineId): number {
    return this.engineBusySessions(engine);
  }

  /** 引擎 CLI 升级：停掉该引擎全部进程并**等死透**。
   *  Windows 上引擎进程持有 exe 句柄时 npm 写不进去（EBUSY/EPERM），故必须先停；
   *  `awaitEngineTreeExit` 是既有契约（dispose 只是异步派单，不等就会撞上残留状态锁）。
   *  调用方必须先确认 `engineCliUpdateBlockers(engine) === 0`。 */
  async stopEngineForCliUpdate(engine: EngineId): Promise<void> {
    const pending: Array<Promise<void>> = [];
    for (const s of this.sessions.values()) {
      if (s.meta.engine !== engine) continue;
      // 共享 server 引擎（opencode/kimi/dsh）：进程归 host 管，不是会话级 adapter。
      if (s.adapter) {
        const adapter = s.adapter;
        s.adapter = undefined; // 摘引用先于 dispose（迟到事件不得回写状态）
        pending.push(
          adapter.dispose().catch((err) => {
            log.warn('session', 'adapter dispose failed for CLI update', { sessionId: s.meta.id, engine }, err);
          }),
        );
      }
    }
    try {
      if (engine === 'opencode') this.opencodeHost.stop();
      else if (engine === 'kimi') this.kapHost.stop();
      else if (engine === 'dsh') this.dshHost.stop();
    } catch (err) {
      log.warn('session', 'shared engine stop failed for CLI update', { engine }, err);
    }
    await Promise.all(pending);
    // 共享 server 的 stop 是同步派单：给它一个短窗口让 taskkill 真正落地，
    // 否则 npm 可能仍撞上未退出的旧进程（Windows 文件锁）。
    await new Promise<void>((r) => setTimeout(r, 400));
    log.info('session', 'engine stopped for CLI update', { engine, sessions: pending.length });
  }

  /** kimi KAP 统一子代理模型  host ensure 参数（全局作用域、server 重启生效）。
   *
   *  这里给的是**语义态**，不是最终 wire 形态：wire 由 KapServerHost.patchSecondaryModel
   *  按 server 现状自适应补全（引擎的 POST /config 是 deepMerge 语义，只覆盖不删除，
   *  写错形态会留下非法配置）。 */
  private kimiSecondaryModelConfig(settings: AppSettings): { key: string; payload: Record<string, unknown> } | undefined {
    const cfg = settings.kimiSubagentModel;
    if (!cfg || !cfg.model || cfg.model === 'inherit') return undefined;
    const key = JSON.stringify(cfg);
    // force **必须显式下发**（true 与 false 都要）：缺键 = deepMerge 不动旧值，
    // 于是关掉「强制覆盖」后引擎侧 force 仍为 true —— 开关显示已关、子代理却
    // 继续被强制钉住（显示≠实际，2026-10-04 实测确认）。
    // models 池刻意**不在此处写**：引擎明确拒绝 force 与 models 并存
    // （FORCE_EXCLUDES_MODELS），无脑写池会让「强制覆盖」永久不可达。
    const payload: Record<string, unknown> = { default_model: cfg.model, force: cfg.force === true };
    return { key, payload };
  }

  /** codex 子代理角色 -> 临时 role toml + -c agents.*.config_file 覆盖。
   *  文件按内容指纹写 userData/codex-agents（绝对路径，永不改写用户 ~/.codex）。
   *  角色清单走 resolveSubagentDefs（内置 ⊕ 已存 ⊕ 会话覆盖）——codex 是 spawn 级
   *  配置，只读全局表会让会话级覆盖永远到不了引擎。 */
  private codexSubagentOverrideArgs(meta: SessionMeta): string[] {
    const defs = this.resolveSubagentDefs(meta);
    const args: string[] = [];
    if (!defs.length) return args;
    const dir = join(app.getPath('userData'), 'codex-agents');
    mkdirSync(dir, { recursive: true });
    for (const def of defs) {
      const isBuiltin = (BUILTIN_SUBAGENT_ROLES.codex ?? []).some((b) => b.slug === def.slug);
      const slug = isBuiltin ? def.slug : 'cs-' + def.slug;
      const lines = [
        'name = ' + tomlScalar(slug),
        // description 是 codex 角色文件的**必填**字段（实测 0.152.1：只有 name 的文件
        // 会被判 malformed 并整体丢弃 —— "agent role `x` must define a description"）。
        // 权威描述由 sanitizeSubagentRoles 保证非空，这里再做一道兜底，避免任何旧数据/
        // 直编 settings.json 造出「静默失效」的角色。
        'description = ' + tomlScalar(def.description || def.slug),
      ];
      // defs 已按「确有增量」过滤（见 resolveSubagentDefs）：这里要么带 model、
      // 要么带 prompt，绝不会拿空壳覆盖 codex 原生角色指令。
      if (def.model && def.model !== 'inherit') lines.push('model = ' + tomlScalar(def.model));
      if (def.prompt) lines.push('developer_instructions = ' + tomlScalar(def.prompt));
      const key = createHash('sha1').update(lines.join('\n')).digest('hex').slice(0, 12);
      const file = join(dir, slug + '-' + key + '.toml');
      writeFileSync(file, lines.join('\n'), 'utf8');
      args.push('-c', 'agents.' + slug + '.config_file=' + tomlScalar(file));
    }
    return args;
  }

  /** omp 子代理模型覆盖 -> 临时 config overlay（JSON 是 YAML 子集）。
   *  只投影非 inherit 模型到 task.agentModelOverrides；文件按指纹复用。 */
  private ompSubagentConfigFile(meta: SessionMeta): string | undefined {
    const defs = this.resolveSubagentDefs(meta);
    const overrides: Record<string, string> = {};
    for (const def of defs) {
      if (def.model && def.model !== 'inherit') overrides[def.slug] = def.model;
    }
    if (!Object.keys(overrides).length) return undefined;
    const content = JSON.stringify({ task: { agentModelOverrides: overrides } }, null, 2);
    const key = createHash('sha1').update(content).digest('hex').slice(0, 12);
    const dir = join(app.getPath('userData'), 'omp-agents');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, key + '.json');
    writeFileSync(file, content, 'utf8');
    return file;
  }

  /** opencode 全局角色表  OPENCODE_CONFIG_CONTENT。共享 server 是全局作用域，
   *  因此这里忽略会话覆盖；空表返回 undefined（零注入）。
   *  形状构建（canonical `agents` + `system` + `permissions`）收在
   *  `./opencode/subagentConfig`（纯函数，单测直接钉）。 */
  private opencodeSubagentConfig(): { content: string; key: string } | undefined {
    return buildOpencodeSubagentConfig(this.settings.get().subagentRoles?.opencode ?? []);
  }

  /** ACP 形态的 MCP server 规格 → host-tools 桥规格（两形状逐字同源：stdio =
   *  name/command/args/env[{name,value}]，http/sse = name/url/headers[{name,value}]）。
   *  `type:'acp'`（ACP 独有的第三种传输）→ undefined（调用方留痕跳过）。 */
  private acpServerToHostSpec(server: McpServer): HostMcpServerSpec | undefined {
    // 判别式在 ACP 联合里不对称：http/sse 带 `type`，stdio **不带**（故用 `in` 收窄）。
    if ('type' in server && server.type === 'http') return { name: server.name, type: 'http', url: server.url, headers: server.headers };
    if ('type' in server && server.type === 'sse') return { name: server.name, type: 'sse', url: server.url, headers: server.headers };
    if ('command' in server) return { name: server.name, command: server.command, args: server.args, env: server.env };
    return undefined;
  }

  /** omp 的 spawn 级 `--config` overlay 清单（RPC 面的配置只有这一条通道）：
   *   · **goal 续跑 overlay（必需）**：`goal.continuationModes:["rpc"]` —— 默认
   *     `interactive` 下 goal create/resume 后引擎**一动不动**（raw/26 实测 0 次
   *     `agent_start`）。内容恒定，物化一次即可（定文件名，不逐会话生成）。
   *   · 子代理模型覆盖：与旧 omp 的 `task.agentModelOverrides` 同源，直接复用
   *     `ompSubagentConfigFile`（同一二进制读同一份配置面）。 */
  private ompConfigFiles(meta: SessionMeta): string[] {
    const dir = join(this.userDataDir, 'omp');
    mkdirSync(dir, { recursive: true });
    const goalFile = join(dir, 'goal-continuation.yml');
    // 原子写（tmp + rename）：引擎在别的进程读它，半截文件 = 配置解析失败。
    const tmp = `${goalFile}.tmp-${process.pid}`;
    try {
      writeFileSync(tmp, OMP_GOAL_OVERLAY_YAML, 'utf8');
      renameSync(tmp, goalFile);
    } catch (err) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        /* 清理尽力而为：原错才是要抛/要记的那个 */
      }
      log.warn('session', 'omp goal overlay materialize failed', { file: goalFile }, err);
      return [];
    }
    const files = [goalFile];
    const subagent = this.ompSubagentConfigFile(meta);
    if (subagent) files.push(subagent);
    return files;
  }

  /** 全局角色表 ⊕ 会话覆盖 ⊖ 最终下发 defs（model='inherit' 折叠为 undefined）。
   *  角色清单取 mergedSubagentRoles（内置 ⊕ 已存）——与 UI 同源：内置角色即便从没
   *  在设置页存过也会出现在列表里，其会话级覆盖必须能一路走到引擎（否则面板可点、
   *  defs 里却查无此角色，覆盖静默失效）。
   *  **未改动的内置角色除外**：它们本来就不在旧 defs 里（旧实现只看已存表），
   *  纳入会凭空产生非空指纹 —— codex/claude 的 `subagents.update` 会把「零配置」
   *  误报成「有改动待生效」，codex 还会拿空 description/prompt 写壳覆盖原生角色。
   *  即：只有「非内置」或「确有 model/prompt 增量」的角色才下发。 */
  private resolveSubagentDefs(meta: SessionMeta): ResolvedSubagentDef[] {
    const engine = meta.engine;
    const roles = mergedSubagentRoles(engine, this.settings.get().subagentRoles?.[engine]);
    const overrides = subagentCapability(engine)?.scope === 'global' ? {} : (meta.subagentOverrides?.[engine] ?? {});
    const builtins = BUILTIN_SUBAGENT_ROLES[engine] ?? [];
    return roles.flatMap((role) => {
      const model = overrides[role.slug] ?? role.model;
      const effective = model && model !== 'inherit' ? model : undefined;
      if (builtins.some((b) => b.slug === role.slug) && !effective && !role.prompt) return [];
      return [
        {
          slug: role.slug,
          description: role.description,
          prompt: role.prompt,
          ...(role.tools?.length ? { tools: role.tools } : {}),
          ...(effective ? { model: effective } : {}),
        },
      ];
    });
  }

  /** 持久化会话级思考深度（渲染层 picker/新建默认写入；null = 清除，
   *  回落到引擎默认解析链）。只改 meta，不碰引擎 —— 生效值由 renderer
   *  在下一条 prompt 显式下发。 */
  setEffort(sessionId: string, effort: string | null): void {
    const s = this.require(sessionId);
    const next = effort?.trim() ? effort : undefined;
    if (s.meta.effort === next) return;
    s.meta.effort = next;
    this.forward(sessionId, { type: 'session.meta', patch: { effort: next } });
    this.persistMetas();
    log.info('session', 'session effort set', { sessionId, effort: next });
  }

  /** 权限档写入口。值域由 `@shared/permissionModes` 单一真源判定 —— 即便 adapter
   *  尚未启动（无 setMode 可调）也不得把不支持的档写进 meta：否则手机端在会话
   *  启动前就能发起 setMode，adapter 启动后再报错/回弹（M6 审查）。 */
  async setMode(sessionId: string, mode: PermissionMode): Promise<PermissionMode> {
    const s = this.require(sessionId);
    if (!isPermissionModeSupported(s.meta.engine, mode)) {
      const available = permissionModesFor(s.meta.engine).join('/');
      throw new Error(
        L(
          `${ENGINE_LABELS[s.meta.engine]} 不支持权限模式 ${mode}（可用：${available}）`,
          `${ENGINE_LABELS[s.meta.engine]} does not support permission mode "${mode}" (available: ${available})`,
        ),
      );
    }
    if (s.starting) await s.starting;
    await s.adapter?.setMode(mode);
    s.meta.permissionMode = mode;
    this.persistMetas();
    return mode;
  }

  /** 计划模式独立开关：与 setMode 的权限轴解耦 —— 进/出 plan 不动
   *  meta.permissionMode，修复单枚举时代「退 plan 丢 yolo」（2026-08-07）。 */
  async setPlanMode(sessionId: string, active: boolean): Promise<boolean> {
    const s = this.require(sessionId);
    if (s.starting) await s.starting;
    // dsh + minimal 收落 false（minimal 未挂载 plan-mode）：请求 true 也只回落
    // false（UI 已禁用开关，这里是旧会话/外部 IPC 的兜底），并让适配器复位权限断言。
    const effective = active && planModeSupported(s.meta.engine, s.meta.agentPreset);
    await s.adapter?.setPlanMode(effective);
    s.meta.planMode = effective;
    this.persistMetas();
    return effective;
  }

  answerPermission(sessionId: string, requestId: string, optionId?: string | string[], note?: string): void {
    // 工具服务层（browser use）审批应答按 requestId 前缀路由，不进引擎通道。
    //（数组只会来自引擎提问卡；拦截器恒单值 — 防御性取首项。）
    if (this.permissionInterceptor?.(requestId, Array.isArray(optionId) ? optionId[0] : optionId)) return;
    // 原文留档：`cleanNote` 只做空值判定（纯空白不算回答），**落库值用原文** ——
    // 与移动端/桌面提交值、PiAdapter 的 `extension_ui_response.value` 同源，首尾
    // 空白与 editor 多行正文不得被二次裁剪（回显、回灌模型读的都是这一份）。
    const cleanNote = note?.trim();
    if (cleanNote || optionId !== undefined) {
      try {
        // 走 messageStore.patch 按 id 原位更新 —— **不再** `getMessages → map →
        // saveMessages` 读-改-写全量替换：那是「读快照 + 整包覆写」，窗口内并发
        // 折叠（引擎事件在主进程同步 fold 落库）产出的新消息会被整包覆盖抹掉
        //（2026-10-01 审核发现的竞态；patch 只动目标那一条，与并发 fold 安全共存）。
        const ids = this.getMessages(sessionId)
          .filter((m) => m.kind === 'ask_user' && m.requestId === requestId)
          .map((m) => m.id);
        for (const id of ids) {
          this.messageStore.patch(sessionId, id, (m) =>
            m.kind !== 'ask_user' || m.requestId !== requestId
              ? m
              : {
                  ...m,
                  answeredNote: cleanNote ? note : m.answeredNote,
                  answeredOptionId:
                    (Array.isArray(optionId) ? optionId[0] : optionId) ??
                    (cleanNote ? (m.answeredOptionId && m.answeredOptionId !== '__cancelled__' ? m.answeredOptionId : '__note__') : '__cancelled__'),
                  answeredOptionIds: Array.isArray(optionId) ? optionId : m.answeredOptionIds,
                  resolvedAt: Date.now(),
                },
          );
        }
      } catch {
        /* best effort */
      }
    }
    this.require(sessionId).adapter?.answerPermission(requestId, optionId, note);
  }

  /** Push a user-message echo to the renderer for prompts sent from main (cron/race/remote).
   *  messageId 可选：远端发送传与 prompt(...) 相同的 id，使 user.echo 落盘后
   *  undo-to-prompt 链路完整（cron/race 老调用方不传，行为不变）。
   *  sentAsGoal：远程 goal 提交（session.goalSet）的目标内容回显 —— 引擎 goal
   *  通道不产出用户消息，不落 echo 的话目标文本在两端消息流里都不可见。 */
  announceUser(sessionId: string, text: string, attachments?: string[], messageId?: string, opts?: { sentAsGoal?: boolean }): void {
    this.forward(sessionId, { type: 'user.echo', turnId: 0, text, attachments, ...(messageId ? { messageId } : {}), ...(opts?.sentAsGoal ? { sentAsGoal: true } : {}) });
  }

  /** 渲染层来源提问的用户消息落库（主进程权威消息库的职责）——仅当携带
   *  userMessageId 时追加（缺 id = 主进程来源 prompt，已由 announceUser 的
   *  user.echo 折叠落库，追加会双写）；store.append 按 id 幂等，远端「回显 +
   *  prompt 双通道同 id 到达」合法。时机：引擎就绪（含信任闸）之后、真正下发
   *  之前——与旧渲染层「发送即落盘、投递中止也保留」语义对齐。 */
  private appendUserMessageFromPrompt(
    sessionId: string,
    opts: {
      userMessageId?: string;
      text: string;
      attachments?: string[];
      selections?: ChatSelection[];
      webDebugCard?: WebDebugCard;
      raceResult?: Extract<UnifiedMessage, { kind: 'user' }>['raceResult'];
      sentAsGoal?: boolean;
    },
  ): void {
    if (!opts.userMessageId) return;
    try {
      this.messageStore.append(sessionId, {
        kind: 'user',
        id: opts.userMessageId,
        turnId: -1, // 回合号哨兵：turn.started 折叠时回填真实回合号
        text: opts.text,
        attachments: opts.attachments,
        selections: opts.selections,
        webDebugCard: opts.webDebugCard,
        raceResult: opts.raceResult,
        sentAsGoal: opts.sentAsGoal || undefined,
        createdAt: Date.now(),
      });
      // 落库留痕（debug 级，避开热路径噪音）：排查「幽灵提问」时要能确定性地回答
      // 「这条 id 到底进没进库」——旧实现成功路径零日志，只能靠 changes 台账反推，
      // 而 mark 是 best-effort（8s 超时/影子判拒时会缺失），反推链会断。
      log.debug('session', 'user message persisted', {
        sessionId,
        userMessageId: opts.userMessageId,
        via: opts.sentAsGoal ? 'goal' : 'prompt',
      });
    } catch (err) {
      log.error('session', 'append user message failed', { sessionId }, err);
    }
  }

  /** 定时任务在绑定会话忙碌时改为插入渲染层排队队列（与用户手打排队同一
   *  FIFO，回合结束自动出队发送；渲染层 outbox 落盘，应用重启不丢）。 */
  enqueueCron(sessionId: string, text: string, attachments: string[] | undefined, taskName: string): void {
    this.forward(sessionId, { type: 'cron.enqueue', text, attachments, taskName });
  }

  /** 远程队列回执台账（opId → 待命 Promise；ack 语义红线见 session/remoteQueueAckTracker）。 */
  private readonly remoteQueueAck: RemoteQueueAckTracker;

  /** 渲染层回执入口（remote:queue-op-ack IPC）→ RemoteQueueAckTracker.ack。 */
  ackRemoteQueueOp(opId: string, ok: boolean): void {
    this.remoteQueueAck.ack(opId, ok);
  }

  /** 转发远程队列指令并等待渲染层应用回执（语义见 session/remoteQueueAckTracker）。 */
  private forwardRemoteQueueOp(
    sessionId: string,
    event: Extract<EngineEvent, { type: 'remote.enqueue' | 'remote.steer' | 'remote.remove' | 'remote.move' }>,
  ): Promise<boolean> {
    return this.remoteQueueAck.forward(sessionId, event);
  }

  /** 合批被丢弃时立即失败其中的远程队列操作（语义见 session/remoteQueueAckTracker）。 */
  private failDroppedRemoteOps(batch: EngineEventEnvelope[]): void {
    this.remoteQueueAck.failDropped(batch);
  }

  /** 手机端在会话忙碌时排队（session.enqueue RPC）：折进渲染层同一 outbox FIFO
   *  —— 桌面队列是唯一权威（桌面上可见、outbox.json 落盘、回合结束自动派发），
   *  手机端只做镜像展示，不重复派发。缺省 source = 用户手打。clientId = 手机端
   *  镜像 id，桌面沿用同一 id，后续 steer/remove/move 转发按 id 精确命中。
   *  返回 Promise：渲染层应用成功才 resolve（RPC 的 ok 才可信）。 */
  enqueueRemote(sessionId: string, text: string, attachments?: string[], clientId?: string, goal?: boolean): Promise<boolean> {
    return this.forwardRemoteQueueOp(sessionId, { type: 'remote.enqueue', text, attachments, clientId, ...(goal ? { goal: true } : {}) });
  }

  /** 手机端引导已委托桌面的排队消息（session.steerQueued RPC）：转发渲染层，
   *  由 chatStore 按 id 命中队列项后走桌面 steerQueued 全语义（steering 标记 /
   *  user.echo 确认移除 / 不可注入降级队首）。text 仅为兼容旧镜像的回退匹配键。
   *  未命中队列项时渲染层回执 ok=false（reject），RPC 层转错误让手机端对账。 */
  steerRemoteQueued(sessionId: string, id: string, text: string): Promise<boolean> {
    return this.forwardRemoteQueueOp(sessionId, { type: 'remote.steer', id, text });
  }

  /** 手机端删除排队项（session.removeQueued RPC）：转发渲染层按 id 出队
   *  （幂等：未命中视为已删，回执 ok）。 */
  removeRemoteQueued(sessionId: string, id: string): Promise<boolean> {
    return this.forwardRemoteQueueOp(sessionId, { type: 'remote.remove', id });
  }

  /** 手机端拖拽排序（session.moveQueued RPC）：转发渲染层按 id 移到同序位。 */
  moveRemoteQueued(sessionId: string, id: string, to: number): Promise<boolean> {
    return this.forwardRemoteQueueOp(sessionId, { type: 'remote.move', id, to });
  }

  rename(sessionId: string, title: string): void {
    const s = this.require(sessionId);
    s.meta.title = title;
    this.persistMetas();
  }

  markRead(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    const wasUnread = !!s.meta.unread;
    const wasInterrupted = !!s.meta.interrupted;
    if (!wasUnread && !wasInterrupted) return;
    s.meta.unread = false;
    s.meta.interrupted = undefined;
    this.persistMetas();
    this.forward(sessionId, {
      type: 'session.meta',
      patch: { unread: false, interrupted: undefined },
    });
  }

  /** 归档/还原 — 只改展示态，不碰引擎进程与消息数据（区别于删除）。 */
  setArchived(sessionId: string, archived: boolean): void {
    const s = this.require(sessionId);
    // 锁定对话不可归档：主进程兜底，必须显式解锁后才允许归档。
    if (archived && s.meta.locked) {
      throw new Error(L('对话已锁定，请先解锁后再归档', 'This chat is locked — unlock it before archiving'));
    }
    // 赛马角色会话不可归档（主进程兜底，双端拉平）：角色会话由赛马编排器驱动，
    // 归档会把它从编排器的可达面里摘出去而**不停止赛马**（赛马 prompt 走
    // origin='auto'，归档只拦 user），导致阶段链拿到一个已归档/已删的会话；
    // 归档页又不按 raceId 过滤 → 用户能接着把它删掉 → 编排器 runTurn 等不到
    // turn.ended 而永久悬挂（仅 race.cancel 可解）。渲染层入口已不显示该会话，
    // 这里防的是 RPC/新入口绕过。角色会话随其赛马收官自然结束，不需归档。
    if (archived && !this.policyOf(s.meta).archivable) {
      throw new Error(L('赛马角色会话不可归档（随赛马收官自动结束）', 'Race role sessions cannot be archived (they end with the race)'));
    }
    // 执行中/审批挂起中不可归档：`awaiting` 尤其关键 —— 它表示引擎正等用户
    // 应答，此刻归档不会停住引擎，随后删除会让等在 turn.ended 上的调用方
    // （赛马 runTurn / 重试链）永远等不到终态。渲染层已拦 running/starting，
    // 这里补齐 awaiting 并作为主进程兜底。
    if (archived && (s.meta.status === 'running' || s.meta.status === 'starting' || s.meta.status === 'awaiting')) {
      throw new Error(L('会话执行中或等待应答，结束后才能归档', 'Finish the running turn (or answer the pending prompt) before archiving'));
    }
    // 名下有**进行中**赛马的宿主不可归档（主进程兜底）：赛马照跑而宿主从侧栏
    // 消失，结果卡回流无处可见、用户也找不到入口处理。渲染层三处（ChatView /
    // Sidebar / chatStore）与手机 RPC 都拦了，唯独桌面 IPC 直通本方法 —— 这里
    // 补上，防未来新入口绕过（经注入回调查，避免与 RaceManager 成环）。
    if (archived && this.raceActiveForHost(sessionId)) {
      throw new Error(L('名下赛马进行中，结束后才能归档', 'A race under this session is running — finish it before archiving'));
    }
    s.meta.archived = archived;
    s.meta.archivedAt = archived ? Date.now() : undefined;
    if (archived) {
      s.meta.unread = false;
      this.cancelTurnRetry(sessionId, 'closed', false);
    }
    this.persistMetas();
    this.forward(sessionId, { type: 'session.meta', patch: { archived, archivedAt: s.meta.archivedAt, unread: s.meta.unread } });
    // KAP 引擎侧归档后本地取消归档：必须让引擎侧会话也 restore 并重置适配器
    // 终态闩锁，否则 WS 事件会被永久丢弃。删除不可恢复，故只在 unarchive 路径。
    if (!archived && s.adapter?.restoreSession) {
      void s.adapter.restoreSession().catch((err) => {
        log.warn('session', 'kimi session restore after unarchive failed', {
          sessionId,
          detail: err instanceof Error ? err.message : String(err),
        });
      });
    }
  }

  /** 置顶/取消置顶 — 只改展示态（侧栏「置顶对话」分组），不碰引擎进程。 */
  setPinned(sessionId: string, pinned: boolean): void {
    const s = this.require(sessionId);
    s.meta.pinned = pinned;
    this.persistMetas();
    this.forward(sessionId, { type: 'session.meta', patch: { pinned } });
  }

  /** 锁定/解锁对话 — 只改展示态；锁定时禁止归档，必须解锁后才能归档。 */
  setLocked(sessionId: string, locked: boolean): void {
    const s = this.require(sessionId);
    s.meta.locked = locked;
    this.persistMetas();
    this.forward(sessionId, { type: 'session.meta', patch: { locked } });
  }

  /** 「定时任务去向」rail：fork / 切引擎产出新会话时写入一次性快照
   *  （成员资格冻结，行内容对这批 id 实时读取）；不碰引擎进程。 */
  setCronRail(sessionId: string, rail: CronRailState): void {
    const s = this.require(sessionId);
    s.meta.cronRail = rail;
    this.persistMetas();
    this.forward(sessionId, { type: 'session.meta', patch: { cronRail: rail } });
  }

  /** rail 表态落定（decision 写入后永久消失，不再因源会话变化重新点亮）。 */
  resolveCronRail(sessionId: string, decision: CronRailDecision): void {
    const s = this.require(sessionId);
    const rail = s.meta.cronRail;
    if (!rail) return;
    const next: CronRailState = { ...rail, decision, at: Date.now() };
    s.meta.cronRail = next;
    this.persistMetas();
    this.forward(sessionId, { type: 'session.meta', patch: { cronRail: next } });
  }

  // ---------------------------------------------------------- session workspace

  /** 会话当前生效的根目录（优先会话快照；旧数据回退工作区实体定义）。 */
  private effectiveWorkspaceRoots(meta: SessionMeta): string[] {
    if (meta.workspaceRoots?.length) return [...meta.workspaceRoots];
    const ws = meta.workspaceId
      ? this.settings.get().workspaces.find((w) => w.id === meta.workspaceId)
      : undefined;
    if (ws?.folders.length) return [...ws.folders];
    return meta.cwd ? [meta.cwd] : [];
  }

  /** 创建命名工作区。同集合已存在 → 复用（不产生重复实体）。 */
  async workspaceCreate(req: WorkspaceCreateRequest): Promise<WorkspaceCreateResult> {
    const roots = canonicalWorkspaceFolders(req.folders);
    if (roots.length < 2) {
      throw new Error(L('工作区至少需要 2 个目录', 'A workspace needs at least 2 folders'));
    }
    const settings = this.settings.get();
    const matches = findWorkspacesByFingerprint(settings.workspaces, roots);
    if (matches.length > 0) {
      const workspace = [...matches].sort((a, b) => b.createdAt - a.createdAt)[0]!;
      return { workspace, settings, reused: true };
    }
    const workspace: WorkspaceInfo = {
      id: randomUUID(),
      name: resolveWorkspaceName(req.name, roots),
      folders: roots,
      createdAt: Date.now(),
    };
    const next = this.settings.set({ workspaces: [...settings.workspaces, workspace] });
    log.info('workspace', 'workspace created', { workspaceId: workspace.id, folders: workspace.folders });
    return { workspace, settings: next, reused: false };
  }

  /** 工作区创建后只允许重命名；目录集合通过会话 slot 增删产生。 */
  async workspaceRename(id: string, name: string): Promise<WorkspaceCreateResult> {
    const settings = this.settings.get();
    const current = settings.workspaces.find((w) => w.id === id);
    if (!current) throw new Error(L('工作区不存在或已被移除', 'Workspace not found'));
    const workspace: WorkspaceInfo = { ...current, name: name.trim() || current.name };
    const next = this.settings.set({
      workspaces: settings.workspaces.map((w) => (w.id === id ? workspace : w)),
    });
    return { workspace, settings: next, reused: false };
  }

  /** 从侧栏移除工作区实体。绑定会话保留自己的 workspaceRoots 快照继续工作。 */
  workspaceRemove(id: string): AppSettings {
    const settings = this.settings.get();
    return this.settings.set({ workspaces: settings.workspaces.filter((w) => w.id !== id) });
  }

  /**
   * 会话级工作区变更（唯一入口）：
   * - members = 完整目录集合 → 增删目录；单目录自动恢复为普通项目。
   * - activeCwd = 切换本会话 active cwd。
   * - 集合指纹命中已有工作区 → 自动绑定；命中多个 → 返回 ambiguous 让 UI 选择。
   * - 只影响本会话，工作区实体仅在不存在时创建，绝不修改。
   */
  async sessionWorkspaceUpdate(req: SessionWorkspaceUpdateRequest): Promise<SessionWorkspaceUpdateResult> {
    const s = this.require(req.sessionId);
    if (s.meta.chatMode !== 'work') {
      throw new Error(L('纯聊天会话不能添加项目', 'Chat sessions cannot join a workspace'));
    }
    if (s.meta.status === 'running' || s.meta.status === 'awaiting' || s.meta.status === 'starting' || (this.dispatchingCount.get(s.meta.id) ?? 0) > 0) {
      throw new Error(L('会话执行中，结束后才能调整工作区', 'Finish the current turn before changing the workspace'));
    }
    const settings = this.settings.get();
    const currentRoots = this.effectiveWorkspaceRoots(s.meta);
    const setChanged = req.members !== undefined;
    let members = req.members
      ? canonicalWorkspaceFolders(req.members)
      : currentRoots.length
        ? currentRoots
        : canonicalWorkspaceFolders([s.meta.cwd]);
    if (members.length === 0) {
      throw new Error(L('至少需要一个工作区目录', 'At least one workspace folder is required'));
    }

    // 先确定 active cwd：显式指定 > 当前 cwd 仍在集合内 > 成员首项。
    let activeCwd: string;
    if (req.activeCwd) {
      const wanted = canonicalWorkspaceRoot(req.activeCwd);
      activeCwd = members.find((m) => isSameWorkspacePath(m, wanted)) ?? wanted;
      if (!members.some((m) => isSameWorkspacePath(m, activeCwd))) {
        throw new Error(L('目标 active 目录不在当前工作区内', 'The active folder is not part of this workspace'));
      }
    } else {
      activeCwd = members.find((m) => isSameWorkspacePath(m, s.meta.cwd)) ?? members[0]!;
    }

    const activeChanged = !isSameWorkspacePath(activeCwd, s.meta.cwd);

    // 无实际变化（重复点击 active / 提交相同目录集）→ 不重绑、不重启引擎。
    const added = members.filter((m) => !currentRoots.some((r) => isSameWorkspacePath(r, m)));
    const removed = currentRoots.filter((r) => !members.some((m) => isSameWorkspacePath(m, r)));
    const orderChanged = setChanged && members.some((m, i) => !isSameWorkspacePath(m, currentRoots[i] ?? ''));
    if (!activeChanged && added.length === 0 && removed.length === 0 && !orderChanged) {
      return { meta: { ...s.meta }, settings };
    }

    // G7：隔离会话的 worktree 根不可移除/换回主仓库（移除语义属合流回源
    // finalize 的地界，这里焊死）；新增外部根走下方信任门 + 自动隔离。
    if (s.meta.worktree && removed.length > 0) {
      throw new Error(L('隔离会话不能移除 worktree 目录', 'Isolated sessions cannot remove worktree folders'));
    }

    // 安全门先于任何写操作：新增根 / 切到未信任根都必须先过 workspaceTrust
    //（approval never 之后这是扩大工具读写边界的最后一道确认）。未确认时
    // 不创建工作区实体，取消信任不会留下空壳。
    const trustTargets: string[] = [];
    for (const m of members) {
      if (!currentRoots.some((r) => isSameWorkspacePath(r, m))) trustTargets.push(m);
    }
    if (activeChanged && !trustTargets.some((r) => isSameWorkspacePath(r, activeCwd))) {
      trustTargets.push(activeCwd);
    }
    for (const root of trustTargets) {
      const chk = await trustService.isTrusted(s.meta.engine, root);
      if (!chk.trusted) {
        if (settings.workspaceAutoTrust) {
          await trustService.confirm(s.meta.engine, root);
        } else {
          return { meta: { ...s.meta }, settings, untrusted: { engine: s.meta.engine, cwd: root } };
        }
      }
    }

    // WT 中途加入：隔离会话新增的 git 目录自动为其建同分支隔离检出
    // （保持会话「全部 git 根都隔离」语义）；新增目录全非 git → 直通。
    // 在 meta 落账前完成，create 失败整体中止不留半成品。
    let midJoinWarnings: string[] = [];
    if (s.meta.worktree && added.length > 0) {
      try {
        const ext = await worktreeService.create(added, s.meta.engine, s.meta.worktree.branch);
        s.meta.worktree.entries.push(...ext.worktree.entries);
        members = members.map((m) => mapRootToWorktree(ext.worktree, m));
        if (added.some((m) => isSameWorkspacePath(m, activeCwd))) {
          activeCwd = mapRootToWorktree(ext.worktree, activeCwd);
        }
        midJoinWarnings = ext.warnings;
        log.info('worktree', 'mid-session folders isolated', { sessionId: s.meta.id, branch: s.meta.worktree.branch, added: added.length, entries: ext.worktree.entries.length });
      } catch (err) {
        if (!(err instanceof WorktreeError && err.code === 'NOT_GIT')) throw err;
        midJoinWarnings = [
          L(`以下目录不在 git 仓库内，未做隔离（改动将直写源目录）：\n${added.join('\n')}`, `Not in git repositories, changes go straight to the source folders:\n${added.join('\n')}`),
        ];
      }
    }

    // 解析目标工作区：>1 目录才可能是工作区；1 个目录恢复普通项目。
    // 仅切换 active（members 未传）时保持当前工作区绑定，不重查指纹。
    // 工作区实体永远按用户侧源目录建账：隔离会话的 members 已改写为
    // worktree 检出路径，指纹查找/新建实体前统一反映射回源目录（非隔离
    // 会话与直通目录恒等），严禁把临时检出路径持久化进工作区实体。
    const wt = s.meta.worktree;
    const entityMembers = wt ? members.map((m) => mapWorktreeToRoot(wt, m)) : members;
    let workspaceId: string | undefined;
    let nextSettings = settings;
    let workspaceName: string | undefined;
    if (entityMembers.length > 1 && setChanged) {
      const matches = findWorkspacesByFingerprint(settings.workspaces, entityMembers);
      if (matches.length > 1 && !req.workspaceId) {
        return { meta: { ...s.meta }, settings, ambiguous: matches };
      }
      const selected = req.workspaceId
        ? matches.find((w) => w.id === req.workspaceId)
        : matches[0];
      if (req.workspaceId && !selected) {
        throw new Error(L('所选工作区不存在或目录集合已变化', 'The selected workspace no longer matches this folder set'));
      }
      if (selected) {
        workspaceId = selected.id;
        workspaceName = selected.name;
      } else {
        const created: WorkspaceInfo = {
          id: randomUUID(),
          name: workspaceDisplayName(entityMembers),
          folders: entityMembers,
          createdAt: Date.now(),
        };
        nextSettings = this.settings.set({ workspaces: [...settings.workspaces, created] });
        workspaceId = created.id;
        workspaceName = created.name;
        log.info('workspace', 'workspace created from session', {
          sessionId: s.meta.id,
          workspaceId: created.id,
          folders: entityMembers,
        });
      }
    } else if (members.length > 1) {
      workspaceId = s.meta.workspaceId;
      workspaceName = workspaceId
        ? settings.workspaces.find((w) => w.id === workspaceId)?.name
        : undefined;
    }
    const prevWorkspaceId = s.meta.workspaceId;
    const prevCwd = s.meta.cwd;
    s.meta.workspaceId = workspaceId;
    s.meta.workspaceRoots = members;
    this.pinEngineSessionCwd(s);
    s.meta.cwd = activeCwd;
    s.meta.chatMode = 'work';
    this.persistMetas();
    this.forward(s.meta.id, {
      type: 'session.meta',
      patch: {
        cwd: activeCwd,
        workspaceId,
        workspaceRoots: members,
        chatMode: 'work',
      },
    });

    // 只给本会话注入一次性目录公告（实体编辑不再有广播通道）。
    // label 走共享真源（与实体落库、手机端预览同一答案）——严禁在此内联再抄 basename 版。
    // 公告下沉 workspaceFacts：冻结引擎保留旧根清单逐字，其余引擎只写增量。
    s.meta.contextSeed = joinSeed(
      s.meta.contextSeed,
      workspaceChangeNote({
        label: workspaceName,
        fallbackLabel: workspaceDisplayName(members),
        activeCwd,
        roots: members,
        added,
        removed,
        activeChanged,
        includeRoots: isFrozenEngine(s.meta.engine),
      }),
      warningNote(midJoinWarnings),
    );
    this.persistMetas();

    log.info('session', 'session workspace updated', {
      sessionId: s.meta.id,
      workspaceId: s.meta.workspaceId,
      prevWorkspaceId,
      prevCwd,
      cwd: s.meta.cwd,
      roots: s.meta.workspaceRoots,
      added,
      removed,
    });

    // 引擎 cwd / --add-dir / writable_roots 都是 spawn 时定死的：
    // 有运行中 adapter 就热重启并以原生 session 续接，权限与 cwd 立即生效。
    // 纯 slot 顺序变化不影响引擎权限，不重启。
    if (s.adapter && (activeChanged || added.length > 0 || removed.length > 0)) {
      const adapter = s.adapter;
      s.adapter = undefined;
      const restarting = this.trackStarting(s, this.rehomeRuntime(s, adapter));
      void restarting.catch(() => undefined);
    }

    return { meta: { ...s.meta }, settings: nextSettings };
  }

  /** 会话工作区变化后的引擎热重启：dispose 旧进程 → 以 engineSessionId 续接。 */
  private async rehomeRuntime(s: LiveSession, adapter: EngineAdapter | undefined): Promise<void> {
    // 同 startRuntimeInner：换目录热重启也是一次 spawn —— 复位（close）落在
    // dispose 窗口内时，随后 startRuntime 会把已复位会话重新拉起来（调用方已先清
    // s.adapter，close 的摘引用判据对它同样是 no-op）。取号 + 重启前复检。
    const genAtStart = s.runtimeGen ?? 0;
    s.meta.status = 'starting';
    this.persistMetas();
    this.forward(s.meta.id, { type: 'session.status', status: 'starting' });
    // 热重启 = 旧适配器即将消失：先冲掉它携带的未入账用量（后台子代理的账），
    // 否则换目录/工作区变更会把这批量一起丢掉。
    // **必须把 adapter 显式传进去**：三个调用点都在调用前已 `s.adapter = undefined`，
    // 只读 `s.adapter` 的版本会恒空转（等于没接），随后 dispose 带走整笔。
    this.flushBackgroundUsage(s.meta.id, adapter);
    await adapter?.dispose().catch(() => undefined);
    if ((s.runtimeGen ?? 0) !== genAtStart) {
      log.info('session', 'engine rehome raced reset, skipping restart', {
        sessionId: s.meta.id,
        engine: s.meta.engine,
      });
      return;
    }
    await this.startRuntime(s);
  }

  async close(sessionId: string): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    // 会话世代号推进（见 LiveSession.runtimeGen）：在途 spawn 据此在赋值/回写前
    // 自毁。必须放在最前 —— 晚于任何 await 都会留下「close 已发生、spawn 仍按
    // 旧号收尾」的缝（本函数的摘引用判据覆盖不到 dispose await 之前的那段窗口）。
    s.runtimeGen = (s.runtimeGen ?? 0) + 1;
    this.clearPendingSteerEcho(sessionId);
    this.cancelTurnRetry(sessionId, 'closed', false);
    // 关闭/删除/回退重开会话时，投递在途的 prompt 也不能再落到旧 adapter。
    this.abortPendingDispatches(sessionId);
    this.clearSubagentTranscriptCache(sessionId);
    this.goalDispatchInFlight.delete(sessionId);
    const hadAdapter = !!s.adapter;
    // Detach BEFORE dispose: an in-flight startRuntime checks this reference
    // after adapter.start() resolves and self-destructs instead of writing
    // engineSessionId/status back over the closed/reset session (undo/fork
    // during the startup window used to silently fail + orphan the engine).
    const adapter = s.adapter;
    // 关闭前**最后一道冲账**：此后该适配器再不会产出任何回合，携带池里的量
    // （后台子代理在父回合收尾后产出的账）若不带出去就永久消失。
    this.flushBackgroundUsage(sessionId);
    s.adapter = undefined;
    await adapter?.dispose().catch(() => undefined);
    // 工具服务层按会话回收：browser 关该会话标签页并清授权记忆，computer 释放
    // write 独占，vision 清本会话物化的 claude-mcp 输入源文件；fire-and-forget
    // （三者实现幂等且不 reject），delete() 经 close 覆盖。
    void this.browserTools?.releaseSession?.(sessionId)?.catch(() => undefined);
    void this.computerTools?.releaseSession?.(sessionId)?.catch(() => undefined);
    void this.visionTools?.releaseSession?.(sessionId)?.catch(() => undefined);
    // 该会话物化的 claude --mcp-config 已无引用，随会话清理（防长期堆积）。
    try {
      rmSync(join(app.getPath('userData'), 'claude-mcp', `claude-mcp-${sessionId}.json`), { force: true });
    } catch {
      /* 忽略 */
    }
    s.meta.status = 'closed';
    // 会话销毁：后台任务台账先**广播空快照**再丢弃（dispose 静默不 emit —— 不发
    // reset 的话 close/undo 后桌面 `ui.backgroundTasks` 与手机 runtime 缓存会永久
    // 保留幽灵任务，因为会话仍存活、消费端没有任何清账信号）。`bgTasksFor` 见
    // closed 不再新建，迟到帧不得把 rail 复活。
    s.bgTasks?.reset();
    s.bgTasks?.dispose();
    s.bgTasks = undefined;
    // 引擎既已销毁，其后台任务计数也必须归零：adapter 被摘引用后不会再发
    // background.status，唯一的复位点是下次 spawn 的 reset 快照 —— 不归零则
    // 侧栏「后台运行中」徽标与队列放行判据（canDispatchQueuedNow 看 bgPending）
    // 会被一个已不存在的后台任务长期挡住。用 'reset' 而非 'timeout'：渲染层对
    // reset 刻意不踢派发队列（同引擎重启口径），回退/关闭后不替用户自动发队列。
    if (s.bgAlive > 0 || s.bgPending > 0) {
      s.bgAlive = 0;
      s.bgPending = 0;
      this.forward(sessionId, { type: 'background.status', change: 'reset', alive: 0, pending: 0 });
    }
    // 引擎已死：跨回合在跑的后台子卡/进行态工具卡永远等不到终态事件（会话销毁
    // 路径刻意不 emit —— 各适配器 dispose 口径一致）。消息库同步淘汰 → 下次读取
    // 按磁盘重载并跑**加载期收敛**（reconcilePersistedMessages，终态收敛的唯一
    // 真源），把残留进行态收成 canceled 并随下次快照落盘：桌面/手机/磁盘三方
    // 同口径，不再由渲染层水合时按会话状态自行编造终态（那会把「后台仍在跑、
    // 会话恰好 idle」误判成「进程已死」）。
    // await 是必须的：写链先落地，否则会与随后的 delete() 抢同一个 rename 目标
    // （已删文件被复活成孤儿，成因同 MessageStore.delete 的注释）。
    await this.messageStore.evict(sessionId).catch(() => undefined);
    this.pruneSubagentApplyPending(sessionId);
    log.info('session', 'session closed', { sessionId, engine: s.meta.engine, engineWasRunning: hadAdapter });
    this.persistMetas();
  }

  async delete(sessionId: string, opts?: { worktreeForce?: boolean }): Promise<void> {
    if (!this.sessions.has(sessionId)) return; // 防重复删除：不重入清理（避免误抹台账）
    const deletedMeta = this.sessions.get(sessionId)!.meta;
    // worktree 末引用清理闸口（G2）：最后一个引用该 worktree 的会话被删时才联动
    // 清理（换引擎/sidechat 分支共享同一检出，引用计数按路径判重；fork 是独立
    // 检出各占各的引用）；有未提交改动须渲染层预检弹窗确认后 force 重试 ——
    // 此处类型化错误是防御兜底。
    const wt = deletedMeta.worktree;
    const wtLastRef = !!wt && ![...this.sessions.values()].some((x) => x.meta.id !== sessionId && sharesWorktree(x.meta.worktree, wt));
    // sidechat 阅后即焚没有确认框链路：渲染层已带 worktreeForce，主进程同口径放行。
    if (wt && wtLastRef && !opts?.worktreeForce && !deletedMeta.sidechat) {
      const pre = await worktreeService.precheckDelete(wt);
      if (pre.dirty) {
        throw new WorktreeError('CONFIRM_REQUIRED', `${pre.entries.reduce((n, e) => n + e.dirtyFiles.length, 0)} dirty file(s)`);
      }
    }
    const engine = deletedMeta.engine;
    const modelId = deletedMeta.modelId;
    await this.close(sessionId);
    this.sessions.delete(sessionId);
    this.turnClock.forgetSession(sessionId);
    this.goalStatus.delete(sessionId);
    this.goalClocks.delete(sessionId);
    this.goalDispatchInFlight.delete(sessionId);
    this.handoverReceipts.delete(sessionId);
    this.changes.clear(sessionId);
    // 最后一个使用该 cwd 的会话被删 → 影子仓库整体销毁（其快照对象已无任何
    // 台账引用，留着只是垃圾）。归档会话仍占引用（可还原、可回退）。
    const deletedCwd = deletedMeta.cwd;
    if (deletedCwd && ![...this.sessions.values()].some((x) => x.meta.cwd === deletedCwd)) {
      void this.changes.destroyRoot(deletedCwd).catch(() => undefined);
    }
    // 会话自管产物清理（挂 delete，**不挂 close** —— close 是 undo/换引擎的重启
    // 路径，会话仍存活、产物还被历史消息引用着；见下方 browser-payloads 说明）。
    this.removeSessionArtifacts(deletedMeta);
    this.localListeners.delete(sessionId);
    this.turnText.delete(sessionId);
    // 同族回合缓冲一并清（漏删会让残留产物在本会话 id 下阴魂不散）：
    // turnFallback / turnPlanDoc 是 transcript 的两个回落源，turnFresh 是懒重置标记。
    this.turnFallback.delete(sessionId);
    this.turnPlanDoc.delete(sessionId);
    this.turnFresh.delete(sessionId);
    this.lastUsageSnapshot.delete(sessionId);
    this.usageSeedCache.delete(sessionId); // 种子记忆化：随会话一并清（防残留旧种子）
    this.liveSnippets.delete(sessionId);
    this.turnOpen.delete(sessionId);
    this.turnOutputDuration.delete(sessionId);
    this.turnIdBase.delete(sessionId);
    this.maxSessionTurnId.delete(sessionId);
    this.bgFlushTs.delete(sessionId);
    this.deferredCompletion.delete(sessionId);
    this.historyImages.delete(sessionId);
    this.textedImages.delete(sessionId);
    this.retiredPromptMarks.delete(sessionId);
    this.pendingDispatchAborts.delete(sessionId);
    this.userStopPending.delete(sessionId);
    // 种子存活标记与在途补种：随会话删除一并清（否则每删一个会话泄漏两条目，
    // 进程级、量小但不该留）。审核次要项④。
    this.seedPreserve.delete(sessionId);
    this.seedErroredTurns.delete(sessionId);
    this.seedInflight.delete(sessionId);
    // 塔快照缓存：随会话删除一并清（进程级 Map，不清则每删一个会话泄漏一条目；
    // 且会话 id 若被复用会把上一个会话的塔看板串过来）。
    this.dropTowerSnapshot(sessionId);
    this.historyVisionSkips.delete(sessionId);
    this.runtimeSnaps.delete(sessionId);
    this.persistMetas();
    // 删除消息文件（快照 + journal + undo 备份）经 messageStore：内部先等在途
    // 写链落地再删，rename 不会把已删文件「复活」成孤儿。
    // 用量沉淀：先把本会话 turn_end 用量行存入独立台账（不受会话删除
    // 影响，usageStats 叠加台账 — 归档/删除统一保留已发生消耗），再删文件。
    // 会话已从 `sessions` 摘除（见上），继承行判据只能走显式传参。
    const rows = this.usageRows(sessionId, modelId, engine, deletedMeta.createdAt);
    this.usageRowCache.delete(sessionId);
    this.schedulePersistUsageRowCache();
    this.dropSearchIndex(sessionId);
    if (rows.length > 0) {
      await this.usageLedger.append(sessionId, engine, rows);
      // 卫生清理：被删消息文件覆盖到的回合若残留作废检查点（同 turnId），
      // 顺手移除 —— 删除台账行已接管其统计，扫描顺序也保证不双计。error 回合
      // 的检查点行不在 rows 内，保留（已发生的用量不因删除而抹掉）。
      await this.usageCheckpointLedger.removeTurns(
        sessionId,
        rows.map((r) => r.turnId).filter((t): t is number => t !== undefined),
      );
    }
    await this.messageStore.delete(sessionId);
    // worktree 末引用清理（G2）：脏阻断已在上方闸口通过（或 force 确认）；
    // 分支有新增提交时 cleanup 保留分支只删检出。失败只记日志 —— 会话已删，
    // 检出残留由用户手动清或下次启动状态可见，不回滚删除本身。
    if (wt && wtLastRef) {
      await worktreeService.cleanup(wt).catch((err) => {
        log.warn('worktree', 'worktree cleanup failed', { sessionId, branch: wt.branch }, err instanceof Error ? err : undefined);
      });
    }
    log.info('session', 'session deleted', { sessionId, engine });
  }

  /** worktree 删除预检（渲染层确认框数据源）；非 worktree 会话 = null。 */
  async worktreeDeletePrecheck(sessionId: string): Promise<WorktreeDeletePrecheck | null> {
    const wt = this.sessions.get(sessionId)?.meta.worktree;
    return wt ? worktreeService.precheckDelete(wt) : null;
  }

  /** worktree 实时分支（头部 chip）；读失败/非 worktree 回落 meta 记录值或 null。 */
  async worktreeCurrentBranch(sessionId: string): Promise<string | null> {
    const wt = this.sessions.get(sessionId)?.meta.worktree;
    if (!wt) return null;
    return (await worktreeService.currentBranch(wt)) ?? wt.branch;
  }

  // ------------------------------------------------------------ worktree 合流 / 迁移

  /** worktree 操作的忙闸（合流/迁移都改文件基座，执行中会话禁止）。 */
  private assertIdleForWorktreeOps(s: LiveSession, actionZh: string, actionEn: string): void {
    if (s.meta.status === 'running' || s.meta.status === 'awaiting' || s.meta.status === 'starting' || (this.dispatchingCount.get(s.meta.id) ?? 0) > 0) {
      throw new Error(L(`会话执行中，结束后才能${actionZh}`, `Finish the current turn before ${actionEn}`));
    }
  }

  /** worktree 写操作占用闸：忙闸（本会话无回合）之上再加三道防线——
   *  1. 同会话重入拒绝（双端同时触发 finalize 会双重 cleanup + 双重热重启）；
   *  2. 共享同一检出的其它会话有回合/在途投递/占用时拒绝（fork/换引擎分支
   *     共享检出：AI 正解冲突时被另一会话 quickCommit 半成品、mergeAbort
   *     丢弃解冲突进度，或撞 cleanup 强删）；
   *  3. 执行全程挂占用标记 + dispatching 忙碌信号（渲染层/手机端新消息自动
   *     排队而非直发；prompt/steer 与 cron 的 isSessionBusy 同查此标记）。 */
  private async runWorktreeOp<T>(s: LiveSession, actionZh: string, actionEn: string, fn: () => Promise<T>): Promise<T> {
    if (this.worktreeOpsBusy.has(s.meta.id)) {
      throw new Error(L(`会话正在${actionZh}，请勿重复触发`, `Session is already ${actionEn} — wait for it to finish`));
    }
    const wt = s.meta.worktree;
    if (wt) {
      for (const x of this.sessions.values()) {
        if (x.meta.id === s.meta.id || !sharesWorktree(x.meta.worktree, wt)) continue;
        if (
          x.meta.status === 'running' ||
          x.meta.status === 'awaiting' ||
          x.meta.status === 'starting' ||
          (this.dispatchingCount.get(x.meta.id) ?? 0) > 0 ||
          this.worktreeOpsBusy.has(x.meta.id)
        ) {
          throw new Error(L(`另一会话正在共享的隔离区内执行，结束后才能${actionZh}`, `Another session sharing this isolated checkout is busy — finish it before ${actionEn}`));
        }
      }
    }
    this.worktreeOpsBusy.add(s.meta.id);
    // dispatching 信号让渲染层/手机端把会话显示为忙碌（新消息进排队队列，
    // 占用结束后由 dispatching=false 踢出队），而非直发撞上文件基座变更。
    this.dispatchingBegin(s.meta.id);
    try {
      return await fn();
    } finally {
      this.dispatchingEnd(s.meta.id);
      this.worktreeOpsBusy.delete(s.meta.id);
    }
  }

  /** 本会话或共享同一检出的会话是否有 worktree 写操作占用（prompt/steer 拦截用）。 */
  private worktreeOpBlocking(sessionId: string): boolean {
    if (this.worktreeOpsBusy.has(sessionId)) return true;
    const wt = this.sessions.get(sessionId)?.meta.worktree;
    if (!wt) return false;
    for (const x of this.sessions.values()) {
      if (x.meta.id !== sessionId && this.worktreeOpsBusy.has(x.meta.id) && sharesWorktree(x.meta.worktree, wt)) return true;
    }
    return false;
  }

  /** 合流预检（只读）；非 worktree 会话 = null。 */
  async worktreeMergePrecheck(sessionId: string): Promise<WorktreeMergePrecheck | null> {
    const wt = this.sessions.get(sessionId)?.meta.worktree;
    return wt ? worktreeService.mergePrecheck(wt) : null;
  }

  /** 全部未归档 worktree 会话的轻量待合流汇总（侧栏/手机端「仅看待合流」筛选
   *  数据源）。按需调用、无常驻轮询；单会话探测失败跳过不拖垮整表。 */
  async worktreePendingSummary(): Promise<WorktreePendingSummary> {
    const out: WorktreePendingSummary = {};
    const targets = [...this.sessions.values()].filter((s) => s.meta.worktree && !s.meta.archived);
    await Promise.all(
      targets.map(async (s) => {
        try {
          out[s.meta.id] = await worktreeService.pendingSummary(s.meta.worktree!);
        } catch { /* 单会话探测失败视为无数据（筛选按无待合流处理） */ }
      }),
    );
    return out;
  }

  // ------------------------------------------------------------ 隔离工作区管理界面（契约 370）

  /** 管理列表（设置页「Worktree 隔离」管理视图数据源）：WorktreeService 全量
   *  探测 + 会话台账反查组装归属四态真源（session 字段；WorktreeService 不碰
   *  sessions）。会话命中优先级 = 台账 entries 路径命中（当前事实）→ 归属锚点
   *  sessionId（契约 365）。遗留分支的仓库集合 = 台账全部 worktree 条目
   *  repoRoot ∪ 检出扫描解析出的 repoRoot（检出侧 worktree list 首行，源目录
   *  已删也能解析）。 */
  async worktreeManageList(): Promise<WorktreeManageList> {
    const probes = await worktreeService.manageScanCheckouts();
    const byPath = new Map<string, LiveSession>();
    const repoRoots = new Set<string>();
    for (const s of this.sessions.values()) {
      if (!s.meta.worktree) continue;
      for (const e of uniqueWorktreeEntries(s.meta.worktree)) {
        byPath.set(workspacePathKey(e.path), s);
        repoRoots.add(e.repoRoot);
      }
    }
    const checkouts: WorktreeManageCheckout[] = probes.map((p) => {
      if (p.repoRoot) repoRoots.add(p.repoRoot);
      const s = byPath.get(workspacePathKey(p.path)) ?? (p.owner ? this.sessions.get(p.owner.sessionId) : undefined);
      return {
        ...p,
        session: s ? { id: s.meta.id, title: s.meta.title, archived: !!s.meta.archived, busy: this.manageBusyOf(s.meta.id) } : null,
      };
    });
    const branches = await worktreeService.manageScanBranches([...repoRoots]);
    return { checkouts, branches };
  }

  /** 管理视图的会话忙判据：与 assertIdleForWorktreeOps 同口径（回合状态 +
   *  在途投递 + worktree 写操作占用），只是只读不抛错。 */
  private manageBusyOf(sessionId: string): boolean {
    return this.isSessionBusy(sessionId) || (this.dispatchingCount.get(sessionId) ?? 0) > 0;
  }

  /** 管理界面删除检出（契约 370 三段式闸：忙禁用 → 脏 force → 分支保留语义）。
   *  会话引用判定（含归档）在编排层：忙会话引用拒绝（错误文案指明正被使用）；
   *  空闲会话引用只删检出**绝不删分支**（会话走 ensureAlive 自愈）；无引用
   *  （孤儿）由 WorktreeService 按 cleanup 语义处置分支。 */
  async worktreeManageRemoveCheckout(req: { path: string; force?: boolean }): Promise<WorktreeManageRemoveCheckoutResult> {
    const key = workspacePathKey(req.path);
    let holder: LiveSession | undefined;
    for (const s of this.sessions.values()) {
      if (!s.meta.worktree) continue;
      if (uniqueWorktreeEntries(s.meta.worktree).some((e) => workspacePathKey(e.path) === key)) {
        holder = s;
        break;
      }
    }
    if (holder && this.manageBusyOf(holder.meta.id)) {
      throw new Error(L(`检出正被会话「${holder.meta.title}」使用（执行中），结束后才能删除`, `Checkout is in use by session "${holder.meta.title}" (running) — finish it before deleting`));
    }
    return worktreeService.manageRemoveCheckout(req.path, { force: req.force, keepBranch: !!holder });
  }

  /** 管理界面删除遗留任务分支（挂检出拒绝 / 未合入 force 闸在 WorktreeService）。 */
  async worktreeManageDeleteBranch(req: { repoRoot: string; branch: string; force?: boolean }): Promise<void> {
    return worktreeService.manageDeleteBranch(req.repoRoot, req.branch, req.force);
  }

  /** 程序化快速提交（合流面板/手机抽屉「立即提交」）：固定纯 git 路径，不经引擎。
   *  闸口同其它合流写操作（忙闸）；标题强制单行非空。有真实提交时落系统公告
   *  （消息流可见的检查点，与 finalize 公告同通道）。 */
  async worktreeQuickCommit(req: { sessionId: string; title: string }): Promise<WorktreeQuickCommitResult> {
    const s = this.require(req.sessionId);
    const wt = s.meta.worktree;
    if (!wt) throw new WorktreeError('MERGE_FAILED', 'not a worktree session');
    this.assertIdleForWorktreeOps(s, '提交', 'committing');
    const title = req.title.replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!title) throw new WorktreeError('MERGE_FAILED', L('提交标题不能为空', 'commit title must not be empty'));
    const entries = await this.runWorktreeOp(s, '提交', 'committing', () => worktreeService.quickCommit(wt, title));
    const ok = entries.every((r) => r.status === 'done' || r.status === 'noop');
    const committed = entries.filter((r) => r.status === 'done');
    if (committed.length > 0) {
      const summary = committed.map((r) => `${r.branch}@${r.hash}`).join(', ');
      const note: UnifiedMessage = {
        kind: 'system',
        id: randomUUID(),
        turnId: -1,
        text: L(`📌 已在隔离区提交「${title}」（${summary}）。`, `📌 Committed in the isolated checkout: "${title}" (${summary}).`),
        createdAt: Date.now(),
      };
      await this.appendSystemNote(s.meta.id, note);
    }
    log.info('worktree', 'quick commit via panel', { sessionId: s.meta.id, ok, entries: entries.map((r) => r.status).join(',') });
    return { entries, ok };
  }

  /** 合流第一步：worktree 内 merge 基分支（检出丢失先按分支重建）。 */
  async worktreeMergeApply(sessionId: string): Promise<WorktreeMergeApplyResult> {
    const s = this.require(sessionId);
    if (!s.meta.worktree) throw new WorktreeError('MERGE_FAILED', 'not a worktree session');
    this.assertIdleForWorktreeOps(s, '合并', 'merging');
    return this.runWorktreeOp(s, '合并', 'merging', async () => {
      await worktreeService.ensureAlive(s.meta.worktree!);
      // 归属锚点补标（契约 365）：ensureAlive 重建会抹掉锚点；best-effort 不阻断合流。
      await worktreeService.markOwnership(s.meta.worktree!, { sessionId: s.meta.id, engine: s.meta.engine }).catch((err) => {
        log.warn('worktree', 'ownership re-mark failed on merge apply', { sessionId: s.meta.id }, err instanceof Error ? err : undefined);
      });
      return worktreeService.mergeApply(s.meta.worktree!);
    });
  }

  /** 冲突态中止（merge --abort）。 */
  async worktreeMergeAbort(sessionId: string): Promise<void> {
    const s = this.require(sessionId);
    if (!s.meta.worktree) return;
    this.assertIdleForWorktreeOps(s, '中止合并', 'aborting the merge');
    await this.runWorktreeOp(s, '中止合并', 'aborting the merge', () => worktreeService.mergeAbort(s.meta.worktree!));
  }

  /**
   * 合流收尾编排：逐仓 ff 基分支（原子）→ 全部成功且 cleanup → 删检出 +
   * 删任务分支（内容已含入基线才删）→ returnToSource → 会话反映射回源目录
   * 热重启。cleanup 与 returnToSource 必须同真（检出删了会话无处工作）；
   * 非末引用（fork/换引擎分支仍共享隔离区）禁止清理。
   */
  async worktreeMergeFinalize(req: WorktreeMergeFinalizeRequest): Promise<WorktreeMergeFinalizeResult> {
    const s = this.require(req.sessionId);
    const wt = s.meta.worktree;
    if (!wt) throw new WorktreeError('MERGE_FAILED', 'not a worktree session');
    this.assertIdleForWorktreeOps(s, '合并', 'merging');
    if (req.cleanup !== req.returnToSource) {
      throw new WorktreeError('MERGE_FAILED', L('清理与回源必须同时选择', 'cleanup and returnToSource must be paired'));
    }
    if (req.cleanup) {
      const lastRef = ![...this.sessions.values()].some((x) => x.meta.id !== s.meta.id && sharesWorktree(x.meta.worktree, wt));
      if (!lastRef) {
        throw new WorktreeError('MERGE_FAILED', L('fork/换引擎分支仍在共享该隔离区，不能清理（可保留隔离区合并）', 'Branched sessions still share this isolated checkout; merge without cleanup'));
      }
    }
    return this.runWorktreeOp(s, '合并', 'merging', async () => {
      await worktreeService.ensureAlive(wt);
      // 归属锚点补标（契约 365）：ensureAlive 重建会抹掉锚点；best-effort 不阻断合流。
      await worktreeService.markOwnership(wt, { sessionId: s.meta.id, engine: s.meta.engine }).catch((err) => {
        log.warn('worktree', 'ownership re-mark failed on merge finalize', { sessionId: s.meta.id }, err instanceof Error ? err : undefined);
      });
      const rows: WorktreeMergeFinalizeEntry[] = [];
      const tips = new Map<string, string>();
      for (const e of uniqueWorktreeEntries(wt)) {
        try {
          const fin = await worktreeService.mergeFinalizeEntry(e);
          tips.set(e.path, fin.tip);
          rows.push({
            sourceRepo: e.sourceRepo,
            branch: e.branch,
            status: 'done',
            baseTip: fin.tip,
            ...(fin.autoStashed?.length ? { autoStashCount: fin.autoStashed.length } : {}),
          });
        } catch (err) {
          rows.push({ sourceRepo: e.sourceRepo, branch: e.branch, status: 'error', error: err instanceof Error ? err.message : String(err) });
        }
      }
      const ok = rows.every((r) => r.status === 'done');
      let returned = false;
      // 自动 stash 披露口径：只要本次触发了临时收起，无论 cleanup 与否都必须如实告知
      // 用户「源目录改动被临时动过」（cleanup=false 时下面没有「已合并」总结公告）。
      const stashedTotal = rows.reduce((n, r) => n + (r.autoStashCount ?? 0), 0);
      const stashNote =
        stashedTotal > 0
          ? L(
              `\nℹ 源目录 ${stashedTotal} 个未提交改动已临时收起，合流后已自动恢复。`,
              `\nℹ ${stashedTotal} uncommitted change(s) in the source checkout were temporarily stashed and restored after the merge.`,
            )
          : '';
      if (ok && req.cleanup) {
        const kept: string[] = [];
        for (const e of uniqueWorktreeEntries(wt)) {
          const r = await worktreeService.mergeCleanupEntry(e, tips.get(e.path)!).catch((err) => {
            log.warn('worktree', 'merge cleanup entry failed', { branch: e.branch, path: e.path }, err instanceof Error ? err : undefined);
            return 'failed' as const;
          });
          if (r === 'kept') kept.push(e.path);
        }
        const summary = rows.map((r) => `${r.branch} → ${r.baseTip?.slice(0, 8)}`).join(', ');
        // kept：检出在 finalize 与 cleanup 之间被塞了未提交改动（外部终端/另一实例），
        // 绝不强删——公告点名保留路径（此时分支也随检出保留，公告不提清理）。
        const text =
          kept.length > 0
            ? L(
                `✅ 隔离区改动已合并回源仓库（${summary}）。\n⚠ 检出仍有未提交改动，已保留未删：${kept.join('、')}`,
                `✅ Merged back to the source repo (${summary}).\n⚠ Checkout(s) had uncommitted changes and were preserved: ${kept.join(', ')}`,
              ) + stashNote
            : L(
                `✅ 隔离区改动已合并回源仓库（${summary}），隔离检出与任务分支已清理。`,
                `✅ Merged back to the source repo (${summary}); isolated checkout and task branch cleaned up.`,
              ) + stashNote;
        const note: UnifiedMessage = {
          kind: 'system',
          id: randomUUID(),
          turnId: -1,
          text,
          createdAt: Date.now(),
        };
        await this.appendSystemNote(s.meta.id, note);
      } else if (ok && stashedTotal > 0) {
        // 保留隔离区合并（cleanup=false）：无总结公告，但自动 stash 处置仍须披露。
        const note: UnifiedMessage = {
          kind: 'system',
          id: randomUUID(),
          turnId: -1,
          text: stashNote.trimStart(),
          createdAt: Date.now(),
        };
        await this.appendSystemNote(s.meta.id, note);
      }
      if (ok && req.returnToSource) {
        await this.rebindFromWorktree(s, wt);
        returned = true;
      }
      log.info('worktree', 'merge finalized', { sessionId: s.meta.id, ok, cleanup: req.cleanup, returned, entries: rows.map((r) => r.status).join(',') });
      return { entries: rows, ok, returned };
    });
  }

  /** 合流后会话回源：反映射 cwd/workspaceRoots、清 worktree 身份、公告 + 热重启。 */
  private async rebindFromWorktree(s: LiveSession, wt: SessionWorktree): Promise<void> {
    this.pinEngineSessionCwd(s);
    s.meta.cwd = mapWorktreeToRoot(wt, s.meta.cwd);
    if (s.meta.workspaceRoots) s.meta.workspaceRoots = s.meta.workspaceRoots.map((r) => mapWorktreeToRoot(wt, r));
    s.meta.worktree = undefined;
    this.persistMetas();
    this.forward(s.meta.id, {
      type: 'session.meta',
      patch: { cwd: s.meta.cwd, workspaceRoots: s.meta.workspaceRoots, worktree: undefined },
    });
    s.meta.contextSeed = joinSeed(s.meta.contextSeed, rebindNote(s.meta.cwd));
    this.persistMetas();
    if (s.adapter) {
      const adapter = s.adapter;
      s.adapter = undefined;
      void this.trackStarting(s, this.rehomeRuntime(s, adapter)).catch(() => undefined);
    }
  }

  /**
   * 中途迁移（WT-43）：普通 work 会话 → 隔离会话。建检出（混合模式部分隔离）
   * →（可选）携带源仓未提交改动 → meta 反映射 + 公告 + 热重启。
   * 携带失败全回滚（删检出删分支），会话维持原样。
   */
  async worktreeMigrate(req: WorktreeMigrateRequest): Promise<WorktreeMigrateResult> {
    const s = this.require(req.sessionId);
    if (s.meta.chatMode !== 'work') throw new Error(L('纯聊天会话不能迁移到隔离区', 'Chat sessions cannot migrate to an isolated worktree'));
    if (s.meta.worktree) throw new Error(L('本会话已是隔离会话', 'This session is already isolated'));
    if (!this.policyOf(s.meta).worktreeMigratable) throw new Error(L('赛马角色会话不支持隔离迁移', 'Race role sessions cannot migrate to an isolated worktree'));
    this.assertIdleForWorktreeOps(s, '迁移到隔离区', 'migrating to an isolated worktree');
    return this.runWorktreeOp(s, '迁移到隔离区', 'migrating to an isolated worktree', async () => {
      const roots = this.effectiveWorkspaceRoots(s.meta);
      if (roots.length === 0) throw new WorktreeError('NOT_GIT', s.meta.cwd);
      const created = await worktreeService.create(roots, s.meta.engine);
      const warnings = [...created.warnings];
      if (req.carryChanges) {
        try {
          const carried = await worktreeService.carryChanges(created.worktree.entries);
          warnings.push(...carried.warnings);
        } catch (err) {
          // 携带失败全回滚：删检出删分支（无提交，cleanup 语义刚好覆盖），会话不动。
          await worktreeService.cleanup(created.worktree).catch(() => undefined);
          throw err;
        }
      }
      // 归属锚点（契约 365）：迁移成功后标新检出（先于 meta 反映射；best-effort）。
      await worktreeService.markOwnership(created.worktree, { sessionId: s.meta.id, engine: s.meta.engine }).catch((err) => {
        log.warn('worktree', 'ownership mark failed on migrate', { sessionId: s.meta.id }, err instanceof Error ? err : undefined);
      });
      this.pinEngineSessionCwd(s);
      s.meta.cwd = mapRootToWorktree(created.worktree, s.meta.cwd);
      if (s.meta.workspaceRoots) s.meta.workspaceRoots = s.meta.workspaceRoots.map((r) => mapRootToWorktree(created.worktree, r));
      s.meta.worktree = created.worktree;
      this.persistMetas();
      this.forward(s.meta.id, {
        type: 'session.meta',
        patch: { cwd: s.meta.cwd, workspaceRoots: s.meta.workspaceRoots, worktree: created.worktree },
      });
      // 公告下沉 workspaceFacts（契约 202；冻结保留根清单，其余只说增量）。
      s.meta.contextSeed = joinSeed(
        s.meta.contextSeed,
        worktreeMigrateNote(created.worktree.branch, s.meta.cwd, s.meta.workspaceRoots, isFrozenEngine(s.meta.engine)),
      );
      this.persistMetas();
      if (warnings.length > 0) {
        const note: UnifiedMessage = {
          kind: 'system',
          id: randomUUID(),
          turnId: -1,
          text: warnings.map((w) => `⚠ ${w}`).join('\n'),
          createdAt: Date.now(),
        };
        await this.appendSystemNote(s.meta.id, note);
      }
      log.info('worktree', 'session migrated to worktree', { sessionId: s.meta.id, branch: created.worktree.branch, carried: req.carryChanges, warnings: warnings.length });
      if (s.adapter) {
        const adapter = s.adapter;
        s.adapter = undefined;
        void this.trackStarting(s, this.rehomeRuntime(s, adapter)).catch(() => undefined);
      }
      return { meta: { ...s.meta }, warnings };
    });
  }

  /** 会话级系统公告落账（system 消息追加，不入回合统计）+ 同步渲染层内存
   *  （markPlanImplemented 同模式：直写磁盘不通知的话，打开中的会话看不到这条
   *  公告，且渲染层下一次防抖落盘会用旧内存把磁盘上的公告盖掉）。 */
  /** 系统公告统一投递：主进程权威库落账 + 回声同步渲染层视图（按 id 去重）。
   *  替代旧「渲染层本地插入 + 防抖落盘」——渲染层健康状况不再影响公告落盘。 */
  private deliverSessionSystemNote(sessionId: string, note: UnifiedMessage): void {
    this.messageStore.append(sessionId, note);
    this.messageStore.flush(sessionId);
    this.forward(sessionId, { type: 'session.noteAppended', message: note });
  }

  /** Goal 完成公告：构建系统消息；回合在跑则暂存（turn.ended 补插，公告排在
   *  最终输出之后），空闲立即投递。仅「本地经历过进行中」的 goal 才公告
   *  （wasActive 口径与桌面通知一致）。 */
  private announceGoalDone(sessionId: string, objective: string, timeUsedSeconds: number): void {
    const lang = this.settings.get().language === 'en' ? 'en' : 'zh';
    const doneMsg: UnifiedMessage = {
      kind: 'system',
      id: randomUUID(),
      turnId: -1,
      text:
        lang === 'zh'
          ? `🎯 Goal「${objective}」执行完成 · 用时 ${formatGoalDuration(timeUsedSeconds, 'zh')}`
          : `🎯 Goal "${objective}" completed · took ${formatGoalDuration(timeUsedSeconds, 'en')}`,
      createdAt: Date.now(),
    };
    const status = this.sessions.get(sessionId)?.meta.status;
    if (status === 'running' || status === 'awaiting') {
      this.pendingGoalDoneMsg.set(sessionId, doneMsg);
      return;
    }
    this.deliverSessionSystemNote(sessionId, doneMsg);
  }

  /** 后台任务完成收进合并窗（同轮多条到点合成一条公告）。 */
  private queueBgNotice(sessionId: string, name?: string): void {
    const prev = this.bgNoticeBuf.get(sessionId);
    if (prev) clearTimeout(prev.timer);
    const names = [...(prev?.names ?? []), ...(name ? [name] : [])];
    const count = (prev?.count ?? 0) + 1;
    const timer = setTimeout(() => this.flushBgNotice(sessionId), 1200);
    timer.unref?.();
    this.bgNoticeBuf.set(sessionId, { names, count, timer });
  }

  /** 兑现合并窗口：按条数与有无任务名选文案（四键文案与桌面 shell.ts 同文 ——
   *  落盘 text 是回退；双端 UI 按结构化 notice 载荷以本端 locale 重渲染）。 */
  private flushBgNotice(sessionId: string): void {
    const buf = this.bgNoticeBuf.get(sessionId);
    if (!buf) return;
    clearTimeout(buf.timer);
    this.bgNoticeBuf.delete(sessionId);
    if (!this.sessions.has(sessionId)) return; // 会话已删：不投递（防 ghost）
    const lang = this.settings.get().language === 'en' ? 'en' : 'zh';
    const r = bgNoticeRender({ names: buf.names, count: buf.count }, bgNoticeSeparator(lang));
    const text =
      lang === 'zh'
        ? r.key === 'bgNoticeDone' ? `后台任务已完成：${r.params.name}，结果将在本轮结束后自动接续。`
          : r.key === 'bgNoticeDoneUnnamed' ? '后台任务已完成，结果将在本轮结束后自动接续。'
          : r.key === 'bgNoticeDoneMany' ? `后台任务已完成：${r.params.names}（共 ${r.params.count} 个），结果将在本轮结束后自动接续。`
          : `${r.params.count} 个后台任务已完成，结果将在本轮结束后自动接续。`
        : r.key === 'bgNoticeDone' ? `Background task finished: ${r.params.name}; its result will continue in a follow-up turn.`
          : r.key === 'bgNoticeDoneUnnamed' ? 'Background task finished; its result will continue in a follow-up turn.'
          : r.key === 'bgNoticeDoneMany' ? `Background tasks finished: ${r.params.names} (${r.params.count} total); their results will continue in a follow-up turn.`
          : `${r.params.count} background tasks finished; their results will continue in a follow-up turn.`;
    const notice: BgDoneNotice = { type: 'bgDone', names: buf.names.slice(0, BG_NOTICE_MAX_NAMES), count: buf.count };
    this.deliverSessionSystemNote(sessionId, { kind: 'system', id: randomUUID(), turnId: -1, text, notice, createdAt: Date.now() });
  }

  private async appendSystemNote(sessionId: string, note: UnifiedMessage): Promise<void> {
    this.deliverSessionSystemNote(sessionId, note);
    await this.messageStore.whenIdle(sessionId);
  }

  /**
   * 把 `detail` 原位写回本会话**最后一条切换分割线**（`⇄ …` 系统消息），并同步
   * 渲染层内存。当前唯一消费方：协议级原生注入结算后回填真账（契约 310 —— 明细
   * 只进 ⓘ 弹层，正文流不再追加「✓ 原生注入完成」小作文）。
   *
   * **为什么按「最后一条 ⇄」定位而不是记 id**：`forkToEngineInner` 一定是**新建
   * 会话**并把分割线追加在复制来的历史**末尾**（同会话内不会有第二条切换分割线：
   * 再切一次又是新会话），故「最后一条 ⇄」就是这次交接写的那条，跨重启同样成立
   * （注入窗口可能横跨进程重启），也不需要为此往 `SessionMeta` 里塞一个只读一次
   * 的内部字段。
   *
   * 为什么必须走 `messageStore.patch` 而不是 `getMessages → map → saveMessages`：
   * 后者是「读快照 + 整包覆写」，窗口内并发折叠出来的消息会被整包抹掉（同
   * `markPlanImplemented` 的教训，2026-10-01 竞态）。patch 只动目标那一条。
   *
   * 返回被改写后的消息；没有分割线（赛马建会话的通道）→ undefined，调用方退回
   * 正文流公告（那才是它唯一的呈现面，绝不静默丢账）。
   */
  private patchDividerDetail(sessionId: string, detail: string): UnifiedMessage | undefined {
    const messages = this.messageStore.get(sessionId);
    const before = messages.findLast(
      (m): m is Extract<UnifiedMessage, { kind: 'system' }> => m.kind === 'system' && m.text.startsWith('⇄ '),
    );
    if (!before) return undefined;
    const next: UnifiedMessage = { ...before, detail };
    if (!this.messageStore.patch(sessionId, before.id, () => next)) return undefined;
    this.messageStore.flush(sessionId);
    const idx = messages.findIndex((m) => m.id === before.id);
    this.forwardPatchedMessage(sessionId, next, idx > 0 ? messages[idx - 1]!.id : null);
    return next;
  }

  /**
   * 把「主进程已改写库内容」这件事送到渲染层：**只带 ops**（`put` 原位替换），
   * 不走 `forward`（那会再折叠一次 —— 库里的对象就是本次要下发的那一个，折叠必然
   * 返回「无变化」= 零 ops，视图永远停在旧 detail）。
   *
   * `afterId` 只在视图尚未水合（找不到该 id）时作为插入锚点用；正常已水合的会话
   * 走 `put` 的「同 id 原位替换」分支，位置与条数都不变。
   */
  private forwardPatchedMessage(sessionId: string, message: UnifiedMessage, afterId: string | null): void {
    this.batchQueue.push({
      sessionId,
      event: { type: 'session.noteAppended', message },
      ts: Date.now(),
      ops: [{ op: 'put', id: message.id, afterId, msg: message }],
    });
    if (!this.batchTimer) this.batchTimer = setTimeout(() => this.flushBatch(), this.BATCH_WINDOW_MS);
  }

  /** 渲染层直发系统公告的 IPC 入口（自动切号等）：统一走 appendSystemNote
   *  落盘 + noteAppended 回声，手机端经 remoteService invalidate 重拉可见。 */
  async appendSystemText(sessionId: string, text: string): Promise<void> {
    const s = this.require(sessionId);
    const note: UnifiedMessage = { kind: 'system', id: randomUUID(), turnId: -1, text, createdAt: Date.now() };
    await this.appendSystemNote(s.meta.id, note);
  }

  private seedUsageOnStart(s: LiveSession, startupFacts?: MessageStartupFacts): Promise<void> {
    return runUsageSeedOnStart({
      getContextWindow: () => s.meta.contextWindow,
      getBranchSeedTokens: () => s.meta.branchSeedTokens,
      getSnapshot: () => this.lastUsageSnapshot.get(s.meta.id),
      isCurrent: () => this.sessions.get(s.meta.id) === s,
      getRuntimeGen: () => s.runtimeGen,
      findLastMessage: (accept) => startupFacts
        ? Promise.resolve(startupFacts.message)
        : this.messageStore.readStartupFactsAsync(s.meta.id, accept).then((facts) => facts.message),
      emit: (used, size) => this.onEngineEvent(s.meta.id, { type: 'usage.update', used, size, origin: 'resume-seed' }),
    });
  }

  /** 远端 buildRuntimeView 的 usage 回落（与 bg / shadowRefusal 同构）：事件缓存
   *  缺失（引擎自手机连上以来未启动过）时从消息库种子推导，保证手机端冷连接
   *  即见上下文占用。在册快照（size>0）优先 —— 它是本进程内的更新读数。
   *
   *  **种子必须按 stamp 记忆化**：`usageSeedFromMessages` 只是尾扫（很便宜），
   *  贵的是它前面的 `getMessages` —— 那会触发 messageStore 的懒加载
   *  （readFileSync + JSON.parse 整份历史进堆）。而 `buildRuntimeView` 是
   *  **每个可见会话**都调一次的路径，且它在 `sessionDigests` 的 digestCache
   *  判断**之前**执行（缓存保护不到它）→ 手机端每次 digests 都把全部可见会话的
   *  历史重读一遍：实测 137 个会话 / 458MB → 单次 2.7 秒（read 1649ms + parse
   *  1080ms）、主线程纯同步冻结（533 个 digests 窗口内其他日志行数 = 0，最长
   *  冻结 15.8s）、今天累计 1550 秒；而 messageStore 的驻留预算是 16 个 / 160MB，
   *  加载完立刻被淘汰 → **下次再从磁盘整份重读**，驻留收益为零（实测首调
   *  2916ms vs 后续 2738ms，毫无加速）。
   *
   *  记忆化键取 `messageStampForRemote`（已驻留用内存 rev、未驻留用磁盘
   *  `mtime:size`，本来就便宜）：会话内容一变 stamp 就变，缓存自然失效 ——
   *  与 `usageRowCache` / `digestCache` 同一套新鲜度口径。
   *
   *  **两条形态边界（改前请读）**：
   *  - 驻留↔未驻留切换时 stamp 会换形态（`r5` ↔ `1712345:6789`），缓存**误失效**
   *    一次 → 该会话重付一次加载。这是**性能回退，不是正确性问题**（字符串不等
   *    就不会复用），可接受。
   *  - 未驻留分支用 `mtime:size`：写盘走 `writeFileAtomic`（tmp + rename），
   *    内容变必然更新 mtime，故不会「内容变了 stamp 不变」→ 不会读到旧种子。
   *
   *  **为什么不改用 `messageStore.diskStamp()`（恒为磁盘 `m<mtime>:<size>`）当键**：
   *  那样确实能免掉驻留翻转带来的重复加载（`diskStamp` 的注释正是为这种抖动写的），
   *  但它对**驻留中**的会话不安全 —— 快照只在淘汰/压缩时才重写，驻留期的追加只进
   *  journal，故磁盘戳**不随内容变化**；而 `used` 取自最后一条 `turn_end.contextUsed`，
   *  驻留期新落一条 turn_end 后磁盘戳可能纹丝不动 → 缓存会返回**过期用量**。
   *  「快照永远最新」是**未驻留态**的不变量（淘汰必先快照），不是全局不变量。
   *  想拿这份收益，正确做法是按 `usageRowCache` 的双形键（冷态条目存磁盘戳、
   *  驻留态条目存 r 形戳，各自判新鲜），而不是把键统一成磁盘戳。 */
  usageSnapshotFor(sessionId: string): { used: number; size: number } | undefined {
    const live = this.lastUsageSnapshot.get(sessionId);
    if (live && live.size > 0) return live;
    const s = this.sessions.get(sessionId);
    const meta = s?.meta;
    if (!meta) return undefined;
    const stamp = this.messageStampForRemote(sessionId) ?? `${meta.updatedAt}`;
    const hit = this.usageSeedCache.get(sessionId);
    let used: number | undefined;
    if (hit && hit.stamp === stamp) {
      used = hit.used;
    } else {
      used = usageSeedFromMessages(this.getMessages(sessionId), meta.contextWindow, meta.branchSeedTokens)?.used;
      this.usageSeedCache.set(sessionId, { stamp, used });
      // 上限兜底（会话很多时按插入序淘汰最旧）：与 digestCache 同量级即可。
      if (this.usageSeedCache.size > 256) {
        const oldest = this.usageSeedCache.keys().next().value;
        if (oldest) this.usageSeedCache.delete(oldest);
      }
    }
    // **size 每次现算，不进缓存**：它取自 `meta.contextWindow`，而窗口会被
    // `replaySeedBudgetFor`（直接写 meta.contextWindow）/ `syncContextWindowForModel`
    // / `usage.update` 独立改写 —— 这些路径都**不动消息**，故消息戳变不了。
    // 把 size 并进缓存会让「窗口已换、消息未变」的会话把旧窗口（常见是 0）冻结住，
    // 消费端（rpcHandler 把 size<=0 折成 undefined）表现为上下文环亮不起来。
    // 只缓存 used 还顺带省掉一次加载：窗口变化时无需重读消息。
    if (used === undefined) return undefined;
    return { used, size: meta.contextWindow && meta.contextWindow > 0 ? meta.contextWindow : 0 };
  }

  /** 切模型后把上下文窗口即时同步到双端：目录/习得值已知且与当前缓存不同
   *  时，合成一帧带 origin:'model-switch' 的 usage.update（标记为桥接帧，
   *  非引擎实时上报）。窗口真值仍以引擎下个回合上报为准，此处只是切换瞬间的桥接。
   *
   *  **超窗提示不在这里落消息**：`used > size` 是**派生状态**（随模型窗口/压缩
   *  实时翻转），双端由输入框上方行条按同一判据呈现（`@shared/contextWindowNotice`
   *  的 `isContextOverflow`）—— 切回大窗口即同帧消失。旧实现在这里 `appendSystemNote`
   *  把警告永久写进消息流，用户换回大模型后那行「已超过新模型窗口」仍横在历史里
   *  （2026-09-30 用户报障），历史残留由加载期收敛剥离。 */
  private syncContextWindowForModel(sessionId: string, modelId: string): void {
    // 没有实时快照也要继续：切引擎分支在首回合前只有 branchSeedTokens 种子，
    // 引擎未启动/空闲挂起时不会发 models.update。用种子量当 used 发一帧桥接，
    // 手机端行条才能在一个桥接帧内随新窗口消失（契约 285）。
    const cached = this.lastUsageSnapshot.get(sessionId) ?? this.seedSnapshotForBridge(sessionId);
    const s = this.sessions.get(sessionId);
    if (!s) return;
    const engine = s.meta.engine;
    void resolveModelContextWindow(engine, modelId, {
      opencodeHost: this.opencodeHost,
      dshCatalog: this.dshCatalog,
    })
      .then((resolved) => {
        // 契约 285：目录未声明窗口（dsh / opencode 目录残缺）→ 回退同 engine+model
        // 的已学窗口（与 planEngineSwitch 同一真源），否则手机端永远停在旧窗口。
        // 0 与 undefined 同义（未知）—— 不能只用 `??`，目录实现可能回 0。
        // 必须排除**当前会话**：它的 meta.modelId 已被 setModel 改成新模型，但
        // meta.contextWindow 还是旧模型的窗口，不排除会把旧窗口当新模型的已学值。
        const size = resolved && resolved > 0 ? resolved : this.knownContextWindowFor(engine, modelId, sessionId);
        if (!size || size <= 0) return;
        // 先把窗口下发给适配器（`EngineAdapter.setContextWindow`，可选成员）：
        // 引擎自报窗口缺席时（反向代理剥掉 modelUsage / request-context）适配器
        // 恒不知窗口，于是它自己的 usage.update 只能发 size=0、压缩卡片算不出百分比。
        // **必须在下面那些快照守卫之前** —— 那几处 `cur.size === size` 早退会让
        // 重复调用不再下发，而适配器可能是在其后才重建的。
        this.sessions.get(sessionId)?.adapter?.setContextWindow?.(size);
        const live = this.sessions.get(sessionId);
        // 解析期间会话被删 / 又切到别的模型 → 丢弃过期结果，防 A→B→A 竞态
        // 把 A 的窗口贴到 B。
        if (!live || live.meta.modelId !== modelId) return;
        const cur = this.lastUsageSnapshot.get(sessionId) ?? cached;
        // 窗口落盘（变更守卫）：内存快照重启即空，而种子预算 = 窗口的一半 —— 不落盘
        // 就会在重启后恒落 40k 地板（2026-09-26 事故：22 次降级里 16 次贴着 40000）。
        if (live.meta.contextWindow !== size) {
          live.meta.contextWindow = size;
          this.persistMetas();
        }
        if (!cur || cur.size === size) return;
        this.lastUsageSnapshot.set(sessionId, { ...cur, size });
        this.forward(sessionId, { type: 'usage.update', used: cur.used, size, origin: 'model-switch' });
      })
      .catch((err) => log.warn('session', 'context window sync failed', { sessionId, modelId }, err instanceof Error ? err : undefined));
  }

  /** 切模型桥接的 used 兜底：**不读消息库**（usageSnapshotFor 的懒加载在大历史上
   *  实测 2.7s/458MB，切模型不能变成一次同步整库加载）。只认交接分支的占用种子。 */
  private seedSnapshotForBridge(sessionId: string): { used: number; size: number } | undefined {
    const seed = this.sessions.get(sessionId)?.meta.branchSeedTokens;
    return seed && seed > 0 ? { used: seed, size: 0 } : undefined;
  }

  // ------------------------------------------------------- shadow-git 维护

  /** 影子 git 判拒状态 + 容量维护（判拒去重、单飞、7 天 gc 节流与 marker 语义
   *  见 session/shadowGitGuard.ts）。判拒是**工作区级能力状态**，不是对话事件 ——
   *  只广播瞬态事件，绝不写进消息流。 */
  private readonly shadowGuard: ShadowGitGuard;

  /** 会话所属工作区的判拒状态（null = 未拒用 / 尚未探测）。渲染层行条与手机端
   *  runtime 投影的同一真源：进程内记忆，重启后首次快照探测时重新学习。 */
  shadowRefusalFor(sessionId: string): ShadowRefusal | null {
    const cwd = this.sessions.get(sessionId)?.meta.cwd;
    if (!cwd) return null;
    return this.shadowGuard.refusalForCwd(cwd);
  }

  shadowMaintenance(mode: 'startup' | 'clean' | 'gc'): Promise<ShadowMaintResult> {
    return this.shadowGuard.maintenance(mode);
  }

  // -------------------------------------------------- message persistence

  /** 会话工作目录（VisionService 等工具服务解析模型传来的相对路径用）。 */
  cwdOf(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.meta.cwd || undefined;
  }

  /**
   * 会话「额外工作区根」（多根会话中除 cwd 外的其余根）—— 斜线命令扫描用。
   * 判据与引擎 spawn 侧完全同源（`effectiveWorkspaceRoots` 去掉与 cwd 同路径
   * 者），避免「引擎按 A 放行、菜单按 B 扫描」的静默分裂：引擎真的从额外根
   * 加载了技能，菜单就必须能扫到并回贴来源，否则技能会被误标成「引擎」。
   */
  extraRootsOf(sessionId: string): string[] {
    const meta = this.sessions.get(sessionId)?.meta;
    if (!meta?.cwd) return [];
    return this.effectiveWorkspaceRoots(meta).filter((f) => !isSameWorkspacePath(f, meta.cwd));
  }

  /** 会话消息读取统一走 messageStore（内存权威；懒加载磁盘快照+journal）。
   *  孤儿态收敛在 store 加载期完成（读路径不再回写磁盘）：执行中/后台未结
   *  会话始终驻留内存，天然跳过收敛——与旧「busy 时不收敛」同语义。 */
  getMessages(sessionId: string): UnifiedMessage[] {
    return this.messageStore.get(sessionId);
  }

  /** Workflow 子代理执行过程：按 (messageId, agentId) 读该 agent 的逐字转录。
   *  读盘 + 尾部窗口 + 路径校验全在 `workflowTranscript`（纯函数可单测）；此处只做
   *  「从消息库取卡 → 拿 transcriptDir → 委托读取」三件事，任何失败都降级为带标记的空结果。
   *
   *  **两条引擎通路**（`transcriptDir` 是 Claude Code 专有字段，dsh 从不下发）：
   *   · Claude：卡面携引擎下发的绝对转录目录 → 读 `agent-<id>.jsonl`；
   *   · dsh：`agentId` 就是**子会话 id**（`tool-workflow/agent-start` 的 `childId`），
   *     过程数据在子会话自己的日志里 → 经官方 `session/follow` 的 subagent 地址读开流快照，
   *     由 `buildDshTranscript` 翻成同一套转录 IR。
   *  两条路都失败时同样降级为 `unavailable`（渲染层文案已改为引擎中性表述）。 */
  async workflowAgentTranscript(
    sessionId: string,
    messageId: string,
    agentId: string,
  ): Promise<WorkflowAgentTranscript> {
    const card = this.messageStore
      .get(sessionId)
      .find((m): m is Extract<UnifiedMessage, { kind: 'tool_call' }> => m.kind === 'tool_call' && m.id === messageId);
    const dir = card?.content?.workflow?.transcriptDir;
    if (dir) return readWorkflowAgentTranscript(dir, agentId);
    const sub = card?.content?.subagent;
    // task 卡即使暂时没有 transcriptIds/sessionFile（老卡或刚恢复），也要走 task 分支：
    // 用 get_subagents 解析当前运行中成员。空 subagent 对象仍可能对应一张 task 卡。
    if (card && sub) {
      return this.taskSubagentTranscript(sessionId, messageId, card, agentId, sub);
    }
    return this.dshWorkflowAgentTranscript(sessionId, agentId);
  }

  /**
   * task 卡子代理完整历史：**直接读转写文件为主**（增量、4MB/20000 条有界），
   * 文件不可读时用引擎 `get_subagent_messages` 做一次性兜底（结果进缓存，不重复打 RPC）。
   *
   * 并发：桌面 IPC 与手机 RPC 可能同时打开同一张卡；同一 key 的「读 → await IO →
   * 追加」通过 per-key promise 链串行化，缓存写入一律**构造新数组整体替换**，绝不
   * 原地 push（否则两个并发轮询会把同一段新增字节各追加一次）。
   */
  private async taskSubagentTranscript(
    sessionId: string,
    messageId: string,
    card: Extract<UnifiedMessage, { kind: 'tool_call' }>,
    requestedAgentId: string,
    sub: NonNullable<ToolCallContent['subagent']>,
  ): Promise<WorkflowAgentTranscript> {
    const ids = sub.transcriptIds ?? [];
    const primaryId = ids[0];
    let agentId: string | undefined = ids.includes(requestedAgentId) ? requestedAgentId : primaryId;
    // sessionFile 只与 transcriptIds[0] 同源；请求非主成员时优先按同一目录派生
    // `<agentId>.jsonl`（omp 子代理转写与父会话同目录，文件名 = 引擎 id；读盘仍走
    // readOmpSubagentTranscriptFile 的父会话目录/realpath 安全校验）。派生不到再让
    // RPC 按 id 解析，避免「标题是 A、内容是 B」。
    let sessionFile: string | undefined = agentId !== undefined && agentId === primaryId ? sub.sessionFile : undefined;
    if (sessionFile === undefined && sub.sessionFile !== undefined && agentId !== undefined) {
      const derived = join(dirname(sub.sessionFile), `${agentId}.jsonl`);
      if (existsSync(derived)) sessionFile = derived;
    }
    if (agentId === undefined && sessionFile === undefined) {
      const s = this.sessions.get(sessionId);
      const adapter = s?.adapter;
      if (adapter?.listSubagents) {
        const list = await adapter.listSubagents().catch(() => []);
        // 普通路径的 card.toolCallId 就是引擎父 task 调用；拆卡路径的合成卡号不会命中
        // （拆卡卡始终有 transcriptIds，此分支不可达）。
        const match = list.find((item) => item.parentToolCallId === card.toolCallId);
        if (match) {
          agentId = match.id;
          sessionFile = match.sessionFile;
        }
      }
    }
    if (agentId === undefined && sessionFile === undefined) {
      return { entries: [], unavailable: true, source: 'file' };
    }
    // 拆卡重试（runEpoch）隔离完整历史缓存：同一 messageId/agentId 的新 run 从 0 读，
    // 不沿用上一轮 run 的 fromByte/entries。文件同路径时仍可能读到旧 run 条目（协议
    // 无 run id 可判），已在验收中如实标注。
    const runEpoch = sub.runEpoch ?? 0;
    const key = `${sessionId}|${messageId}|${agentId ?? 'session-file'}|${runEpoch}`;
    const prev = this.subagentTranscriptChain.get(key) ?? Promise.resolve();
    const task = prev
      .catch(() => undefined)
      .then(() => this.readTaskSubagentTranscriptInner(sessionId, card, key, agentId, sessionFile));
    this.subagentTranscriptChain.set(key, task);
    try {
      return await task;
    } finally {
      if (this.subagentTranscriptChain.get(key) === task) this.subagentTranscriptChain.delete(key);
    }
  }

  private async readTaskSubagentTranscriptInner(
    sessionId: string,
    card: Extract<UnifiedMessage, { kind: 'tool_call' }>,
    key: string,
    agentId: string | undefined,
    sessionFile: string | undefined,
  ): Promise<WorkflowAgentTranscript> {
    const s = this.sessions.get(sessionId);
    const parentSessionFile = s?.meta.engineSessionId;
    const cwd = s?.meta.cwd;
    const cached = this.subagentTranscriptCache.get(key);
    const fileToRead = sessionFile ?? cached?.sessionFile;
    // 旧版批量卡：卡级 taskPrompt 是 last-writer（可能属于另一个成员）。非主成员必须
    // 优先用其转写文件/RPC 里的任务书，卡级值只作最后兜底（否则抽屉标题是 A、内容是 B）。
    const legacyIds = card.content?.subagent?.transcriptIds ?? [];
    const legacyNonPrimary = legacyIds.length > 1 && agentId !== legacyIds[0];

    if (fileToRead !== undefined && parentSessionFile !== undefined) {
      const fromByte = cached?.source === 'file' ? cached.fromByte : 0;
      const seqBase = cached?.source === 'file' ? cached.nextSeq : 0;
      const fileRead = await readOmpSubagentTranscriptFile(fileToRead, {
        parentSessionFile,
        ...(cwd !== undefined ? { cwd } : {}),
        fromByte,
        seqBase,
      });
      if (!fileRead.unavailable && !fileRead.missing) {
        // 写时复制：绝不原地 push 缓存数组（并发轮询会重复追加）。
        const base = fileRead.reset || cached?.source !== 'file' ? [] : cached.entries;
        const merged = base.concat(fileRead.entries);
        const entries =
          merged.length > OMP_SUBAGENT_TRANSCRIPT_MAX_ENTRIES
            ? merged.slice(merged.length - OMP_SUBAGENT_TRANSCRIPT_MAX_ENTRIES)
            : merged;
        const nextSeq =
          fileRead.nextSeq ?? (fileRead.entries.at(-1)?.seq ?? (cached?.nextSeq ?? 0) - 1) + 1;
        const taskPrompt = legacyNonPrimary
          ? (fileRead.taskPrompt ?? cached?.taskPrompt)
          : (card.content?.taskPrompt ?? fileRead.taskPrompt ?? cached?.taskPrompt);
        this.cacheSubagentTranscript(key, {
          fromByte: fileRead.nextByte ?? fromByte,
          nextSeq,
          entries,
          ...(taskPrompt !== undefined ? { taskPrompt } : {}),
          ...(fileRead.nextByte !== undefined ? { nextByte: fileRead.nextByte } : {}),
          source: 'file',
          sessionFile: fileToRead,
        });
        return {
          entries,
          ...(taskPrompt !== undefined ? { taskPrompt } : {}),
          ...(fileRead.nextByte !== undefined ? { nextByte: fileRead.nextByte } : {}),
          ...(fileRead.reset ? { reset: true } : {}),
          ...(fileRead.tooLarge || entries.length < merged.length ? { tooLarge: true } : {}),
          source: 'file',
        };
      }
      if (fileRead.missing && cached) {
        return {
          entries: cached.entries,
          ...(cached.taskPrompt !== undefined ? { taskPrompt: cached.taskPrompt } : {}),
          missing: true,
          source: cached.source,
        };
      }
    }

    // 文件不可读：RPC 兜底只打一次。已有兜底缓存时直接返回，避免 3s 轮询反复
    // 触发 from-0 全量读（修订 N2）。
    if (cached?.source === 'rpc-fallback') {
      return {
        entries: cached.entries,
        ...(cached.taskPrompt !== undefined ? { taskPrompt: cached.taskPrompt } : {}),
        ...(cached.nextByte !== undefined ? { nextByte: cached.nextByte } : {}),
        source: 'rpc-fallback',
      };
    }
    const adapter = s?.adapter;
    if (adapter?.readSubagentTranscript) {
      const rpc = await adapter
        .readSubagentTranscript({
          ...(agentId !== undefined ? { subagentId: agentId } : {}),
          ...(fileToRead !== undefined ? { sessionFile: fileToRead } : {}),
        })
        .catch(() => undefined);
      if (rpc && !rpc.unavailable) {
        const nextSeq = rpc.nextSeq ?? (rpc.entries.at(-1)?.seq ?? -1) + 1;
        const taskPrompt = legacyNonPrimary
          ? (rpc.taskPrompt ?? cached?.taskPrompt)
          : (card.content?.taskPrompt ?? rpc.taskPrompt);
        this.cacheSubagentTranscript(key, {
          fromByte: 0,
          nextSeq,
          entries: rpc.entries,
          ...(taskPrompt !== undefined ? { taskPrompt } : {}),
          ...(rpc.nextByte !== undefined ? { nextByte: rpc.nextByte } : {}),
          source: 'rpc-fallback',
          sessionFile: fileToRead,
        });
        return {
          ...rpc,
          ...(taskPrompt !== undefined ? { taskPrompt } : {}),
          source: 'rpc-fallback',
        };
      }
    }
    if (cached) {
      return {
        entries: cached.entries,
        ...(cached.taskPrompt !== undefined ? { taskPrompt: cached.taskPrompt } : {}),
        unavailable: true,
        source: cached.source,
      };
    }
    return { entries: [], unavailable: true, source: 'file' };
  }

  private cacheSubagentTranscript(key: string, entry: SubagentTranscriptCacheEntry): void {
    // 重新插入到 Map 末尾（LRU 语义）。
    this.subagentTranscriptCache.delete(key);
    this.subagentTranscriptCache.set(key, entry);
    while (this.subagentTranscriptCache.size > SUBAGENT_TRANSCRIPT_CACHE_MAX) {
      const oldest = this.subagentTranscriptCache.keys().next();
      if (oldest.done) break;
      this.subagentTranscriptCache.delete(oldest.value);
    }
  }

  private clearSubagentTranscriptCache(sessionId: string): void {
    const prefix = `${sessionId}|`;
    for (const key of [...this.subagentTranscriptCache.keys()]) {
      if (key.startsWith(prefix)) this.subagentTranscriptCache.delete(key);
    }
    for (const key of [...this.subagentTranscriptChain.keys()]) {
      if (key.startsWith(prefix)) this.subagentTranscriptChain.delete(key);
    }
  }

  /**
   * dsh 引擎的 Workflow 子代理转录：读子会话的开流快照。
   *
   * `parentSessionId` 必须传**引擎侧**会话 id（`meta.engineSessionId`）—— 服务端按
   * `header.parentSession` 校验地址归属，传 cyberslots 的会话 id 必被拒（实测拒绝会以
   * `streamError` 下发，本方法降级为 `unavailable`）。
   *
   * `mode` 传 `'unknown'`：该值让服务端**跳过** mode 比对。workflow 成员实测恒为
   * `one-shot`，但本程序不据此假定（引擎改版换 mode 时，传死值会整片读不到）。
   *
   * 窗口取 `DSH_TRANSCRIPT_MAX_MESSAGES`：服务端缺省只给尾部 50 条消息，而子代理跑满
   * 50 条后**派发任务书就被切在窗口外**（实测 104 个成员里 55 个因此丢任务书，且服务端
   * 只回一个 `hasMore` 布尔，读侧无从补齐）。抬高到该值后实测 104/104 都能取到任务书。
   *
   * 全程不抛：非 dsh 会话 / 引擎未起 / 读超时 / 地址被拒，一律 `unavailable`。
   */
  private async dshWorkflowAgentTranscript(
    sessionId: string,
    agentId: string,
  ): Promise<WorkflowAgentTranscript> {
    const s = this.sessions.get(sessionId);
    if (s?.meta.engine !== 'dsh') return { entries: [], unavailable: true };
    const parentEngineId = s.meta.engineSessionId;
    if (!parentEngineId) return { entries: [], unavailable: true };
    const snap = await this.dshHost
      .readSubagentSnapshot(parentEngineId, agentId, 'unknown', 15_000, DSH_TRANSCRIPT_MAX_MESSAGES)
      .catch(() => null);
    if (!snap) return { entries: [], unavailable: true };
    const built = buildDshTranscript(snap.events);
    // 尾部窗口封顶（与 claude 侧 `TAIL_ENTRIES` 同口径、同理由：单帧经 IPC 下发，
    // 无上限的窗口会把几 MB 的结构每 3s 重发一次）。截断**如实标注**，绝不静默。
    const clipped = built.entries.length > DSH_TRANSCRIPT_TAIL_ENTRIES
      ? built.entries.slice(-DSH_TRANSCRIPT_TAIL_ENTRIES)
      : built.entries;
    const truncated = snap.hasMore || clipped.length < built.entries.length;
    // 读到空 = 该子代理没有可展示的过程（典型：首个模型调用前就被取消）。如实报
    // `unavailable` 而非回一个**无任何标记**的空结果 —— 后者在渲染层与「渲染挂了」
    // 无法区分（模态会是一张没有任何说明的空白）。
    if (clipped.length === 0 && built.taskPrompt === undefined) {
      return { entries: [], unavailable: true };
    }
    return {
      entries: clipped,
      ...(built.taskPrompt === undefined ? {} : { taskPrompt: built.taskPrompt }),
      ...(truncated ? { tooLarge: true } : {}),
    };
  }

  /** 远程（手机端）标记计划消息「已实施」：主进程直写后立即同步渲染层内存
   * （sessionPlanImplemented 推送），渲染层视图经推送按 id 定格。 */
  async markPlanImplemented(sessionId: string, messageId: string): Promise<boolean> {
    const changed = this.messageStore.patch(sessionId, messageId, (m) =>
      m.kind === 'text' && !m.planImplemented ? { ...m, planImplemented: true } : m,
    );
    if (!changed) return false;
    this.messageStore.flush(sessionId);
    // 保持旧可观测契约：「await 返回 ⇒ .json 快照文件已含该标记」（直写点即时快照）。
    // awaitFresh：在飞快照闸不能把这句 await 变成空操作 —— 必须等链排空并确保
    // 本 patch 已进快照（详见 messageStore.snapshot 的 opts 说明）。
    await this.messageStore.snapshot(sessionId, { awaitFresh: true });
    if (this.target && !this.target.isDestroyed()) {
      try {
        this.target.send(IPC.sessionPlanImplemented, { sessionId, messageId });
      } catch {
        /* 渲染帧失效：磁盘已是新值，下次水合读到的就是新内容 */
      }
    }
    return true;
  }

  /** 就地改写落库的赛马结果卡（交付态翻案：人工放行）。
   *
   *  为什么必须由主进程做：卡片此前只在**渲染层视图**里被"合并"改写（旧
   *  `chatStore.sendRaceResult` 的合并分支），落库的仍是「未交付」——渲染层一
   *  重启就从磁盘水合回旧态，导出/搜索/换引擎历史种子也读到自相矛盾的正文
   *  （2026-09-30 用户报障「人工放行后顶部赛马卡还显示未交付」）。消息库是
   *  唯一权威，翻案必须在权威侧发生。
   *
   *  同 raceId 多张卡（视图冷时走过 append 路径）一并去重：只留与权威终局态
   *  一致的那张、删其余**user 卡**（绝不碰 turn_end / 助手正文）。
   *
   *  返回值：true = 确有该 raceId 的卡且已改写；false = 无卡（首次交付，调用方
   *  走正常落库路径）。**不依赖会话空闲** —— 纯元数据直写，宿主在跑也能改。 */
  async patchRaceResultCard(req: SessionRaceResultPatchRequest): Promise<boolean> {
    const { sessionId, raceId, delivery } = req;
    const report: RaceResultReportInput = {
      // prompt 不在改写输入里（卡片正文的【任务】段要逐字节保留），仅在
      // 需要重建整篇时用（本方法只重写交付段，故取卡上已有的值）。
      prompt: '',
      finalPlan: delivery.finalPlan,
      version: delivery.version,
      delivered: delivery.delivered,
      overridden: delivery.overridden,
      auditPassed: delivery.auditPassed,
      repairRound: delivery.repairRound,
    };
    const cards = this.messageStore
      .get(sessionId)
      .map((m, index) => ({ m, index }))
      .filter((x) => x.m.kind === 'user' && x.m.raceResult?.raceId === raceId);
    if (cards.length === 0) return false;
    // 保留哪张：优先与权威终局态已一致的那张（若有多张一致则取最后一张，
    // 与"后来者取代先前者"的时序直觉一致）；都不一致时取最后一张（它是
    // 最近一次交付的产物），其余删除。
    const consistent = cards.filter((x) => sameDelivery(x.m, delivery));
    const keep = (consistent.length > 0 ? consistent[consistent.length - 1] : cards[cards.length - 1])!;
    const removedIds: string[] = [];
    for (const c of cards) {
      if (c.m.id === keep.m.id) continue;
      if (this.messageStore.remove(sessionId, c.m.id)) removedIds.push(c.m.id);
    }
    const prev = keep.m as Extract<UnifiedMessage, { kind: 'user' }>;
    const next: Extract<UnifiedMessage, { kind: 'user' }> = {
      ...prev,
      text: rewriteRaceResultReportDelivery(prev.text, report, req.lang ?? 'zh'),
      raceResult: { ...prev.raceResult!, ...delivery },
    };
    // createdAt 刻意不动：卡片位置/时序是历史事实，翻案不该让它跳到末尾。
    this.messageStore.patch(sessionId, prev.id, () => next);
    this.messageStore.flush(sessionId);
    // 保持旧可观测契约：「await 返回 ⇒ .json 快照已含该变更」（同 markPlanImplemented）。
    await this.messageStore.snapshot(sessionId, { awaitFresh: true });
    if (this.target && !this.target.isDestroyed()) {
      try {
        this.target.send(IPC.sessionRaceResultPatched, { sessionId, message: next, removedIds });
      } catch {
        /* 渲染帧失效：磁盘已是新值，下次水合读到的就是新内容 */
      }
    }
    log.info('session', 'race result card patched', { sessionId, raceId, removed: removedIds.length });
    return true;
  }

  /** 整包替换（fork/切引擎历史复制、undo 截断后的整体写）。增量期内仍保留
   *  该 facade：读改写的直写点经 getMessages 读内存、此处整体落快照。 */
  saveMessages(sessionId: string, messages: UnifiedMessage[]): Promise<void> {
    this.messageStore.replaceAll(sessionId, messages);
    // turn_end 抽取行直接基于内存中的 messages 增量更新，避免随后重新读盘解析；
    // 缓存键 = store rev（内容版本）+ 真实变更墙钟（mtimeMs，供时间短路）。
    try {
      const meta = this.sessions.get(sessionId)?.meta;
      const rows = SessionManager.extractUsageRows(messages, meta?.modelId, 0, meta?.engine, meta?.createdAt);
      this.usageRowCache.set(sessionId, {
        mtimeMs: this.messageStore.mutatedAtOfIfResident(sessionId) ?? this.diskMtimeMs(sessionId),
        // 本代号：该行就是本进程从当前内存内容算出的（与 usageRows miss 路径对称）。
        gen: this.usageRowCacheGen,
        stamp: this.messageStore.stamp(sessionId),
        diskStamp: this.messageStore.diskStamp(sessionId),
        resident: this.messageStore.isResident(sessionId),
        fallbackModel: meta?.modelId,
        fallbackEngine: meta?.engine,
        rows,
      });
      this.schedulePersistUsageRowCache();
    } catch {
      this.usageRowCache.delete(sessionId);
    }
    this.dropSearchIndex(sessionId);
    return this.messageStore.whenIdle(sessionId);
  }

  async flushMessageWrites(sessionId?: string): Promise<void> {
    if (sessionId) {
      this.messageStore.flush(sessionId);
      await this.messageStore.whenIdle(sessionId);
    } else {
      await this.messageStore.flushAll();
    }
  }

  /** 磁盘快照 mtime（未驻留会话的内容戳依据；缺失返回 0 = 永不复用旧缓存）。 */
  private diskMtimeMs(sessionId: string): number {
    try {
      return statSync(this.messagesFile(sessionId)).mtimeMs;
    } catch {
      return 0;
    }
  }

  private messagesFile(sessionId: string): string {
    // 构造期捕获的目录（与 `metaFile` / messageStore 同源）：本函数被 3s 防抖的
    // `warmupUsageRowCache` 与异步写链调用，现取目录同样会让迟到写串到别的用例。
    return join(this.userDataDir, 'messages', `${sessionId}.json`);
  }
  /** 搜索让位间隔：每解析 N 个会话 yield 一次事件循环，防止冷启全库检索冻住主进程。 */
  private static readonly SEARCH_YIELD_EVERY = 8;
  // -------------------------------------------------------- global search
  // -------------------------------------------------------- global search

  /** 跨会话全文搜索：先匹配标题，再按家族时间戳降序扫描消息文件匹配内容。
   *  async 带让位（每 SEARCH_YIELD_EVERY 个冷会话解析后 setImmediate 一次），
   *  冷启全库检索不再阻塞主进程事件循环；索引缓存命中路径零 IO 直出。 */
  async search(req: SessionSearchRequest): Promise<SearchHit[]> {
    const q = req.query.trim().toLowerCase();
    if (!q) return [];
    const limit = req.limit ?? 50;
    const hits: SearchHit[] = [];
    const scope = req.sessionIds ? new Set(req.sessionIds) : undefined;
    const allMetas = [...this.sessions.values()].map((s) => s.meta);
    const familyTimes = computeFamilyTimestamps(allMetas);
    const sorted = (scope ? allMetas.filter((meta) => scope.has(meta.id)) : allMetas).sort(
      (a, b) => (familyTimes.get(b.id) ?? b.updatedAt) - (familyTimes.get(a.id) ?? a.updatedAt),
    );
    for (const meta of sorted) {
      if (hits.length >= limit) break;
      if (meta.title && meta.title.toLowerCase().includes(q)) {
        hits.push({ sessionId: meta.id, kind: 'title', snippet: meta.title });
      }
    }
    let parsedSinceYield = 0;
    for (const meta of sorted) {
      if (hits.length >= limit) break;
      const resident = this.messageStore.isResident(meta.id);
      let stamp = 0;
      let source: UnifiedMessage[] | undefined;
      if (resident) {
        stamp = this.messageStore.revOf(meta.id);
        source = this.messageStore.get(meta.id);
      } else {
        const f = this.messagesFile(meta.id);
        try {
          stamp = statSync(f).mtimeMs;
        } catch {
          continue;
        }
      }
      let entries: Array<{ messageId: string; kind: string; text: string; lowerText: string }>;
      const cached = this.searchIndexCache.get(meta.id);
      if (cached && cached.mtimeMs === stamp) {
        entries = cached.entries;
        this.searchIndexCache.delete(meta.id);
        cached.at = Date.now();
        this.searchIndexCache.set(meta.id, cached);
      } else {
        try {
          const disk = source ?? (JSON.parse(readFileSync(this.messagesFile(meta.id), 'utf8')) as UnifiedMessage[]);
          const unscoped = source ? disk : disk.filter((m) => !(m.kind === 'system' && isLegacyStrippedNote(m.text)));
          // 赛马角色复制来的宿主历史不是另一份独立对话，搜索只索引角色新产出。
          const messages = meta.raceId ? sliceInheritedHistory(unscoped, meta.forkSeedCount) : unscoped;
          entries = [];
          let bytes = 0;
          for (const msg of messages) {
            const text = this.extractSearchText(msg);
            if (!text) continue;
            const lowerText = text.toLowerCase();
            bytes += (text.length + lowerText.length) * 2;
            entries.push({ messageId: msg.id, kind: msg.kind, text, lowerText });
          }
          const prev = this.searchIndexCache.get(meta.id);
          if (prev) this._searchIndexBytesTotal -= prev.bytes;
          this._searchIndexBytesTotal += bytes;
          this.searchIndexCache.delete(meta.id);
          this.searchIndexCache.set(meta.id, { mtimeMs: stamp, at: Date.now(), bytes, entries });
          this.pruneSearchIndex();
          parsedSinceYield += 1;
          if (parsedSinceYield >= SessionManager.SEARCH_YIELD_EVERY) {
            parsedSinceYield = 0;
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
        } catch {
          continue;
        }
      }
      for (const entry of entries) {
        if (hits.length >= limit) break;
        const idx = entry.lowerText.indexOf(q);
        if (idx < 0) continue;
        const start = Math.max(0, idx - 45);
        const end = Math.min(entry.text.length, idx + q.length + 45);
        let snippet = '';
        if (start > 0) snippet += '…';
        snippet += entry.text.slice(start, end);
        if (end < entry.text.length) snippet += '…';
        hits.push({ sessionId: meta.id, messageId: entry.messageId, kind: 'content', snippet, msgKind: entry.kind });
      }
    }
    return hits;
  }

  /** 从 UnifiedMessage 提取可搜索文本。 */
  private extractSearchText(msg: UnifiedMessage): string | undefined {
    switch (msg.kind) {
      case 'user': return msg.text;
      case 'text': return msg.text;
      case 'thinking': return msg.text;
      case 'error': return msg.message;
      case 'system': return msg.text;
      case 'tool_call': return msg.title;
      case 'ask_user': return msg.question;
      default: return undefined;
    }
  }

  // -------------------------------------------------------- usage stats

  /** 模型名归一（聚合 key）：claude 别名槽位（sonnet/opus/haiku/fable/default/custom）
   *  解析为实际后端模型（读 ~/.claude/settings.json env，非别名原样返回）——不限引擎
   *  （引擎切换/分叉后 claude 时期写入的行挂在当前引擎下）；全引擎统一去
   *  `provider/modelID` 前缀（opencode/omp 的 slug 及 kimi 等透传上游名）；剥离方括号
   *  后缀（上下文窗口/档位标记，如 `deepseek-v4-pro[1M]`、`minimax-m3[1m]`）；最终转小写
   *  （`MiniMax-M3`/`minimax-m3` 合桶）。
   *
   *  **冒号前缀**（`wb:global:deepseek-v4.1-flash`、`deepseek:deepseek-flash`、
   *  `openrouter/qwen/qwen3.8-27b:free`）同样剥掉 —— 那是 cc-switch 生成目录里的
   *  供应商分段，不是模型身份的一部分。不剥的后果是**按模型明细整行消失**：
   *  费率表按裸模型名建键，查不到费率的段 `costUsd = 0`，而 `ownUsageCost` 的
   *  byModel 只收 `costUsd > 0` 的桶 → 该模型在面板里连行都没有（2026-09-25 用户
   *  实测：会话 2.66 亿 token 里 2.17 亿的 `wb:global:…` 整段不见，只剩 k3 与
   *  deepseek-flash 两行）。与 `modelContextWindow` 的冒号后缀兜底同一判据
   *  （那边从目录侧、这边从用量侧），两处必须同口径。 */
  static normalizeModelName(model: string): string {
    let name = model.trim();
    if (!name) return '';
    // claude 别名槽位（sonnet/opus/haiku/fable/default/custom）→ 实际后端模型。
    // 不限引擎：引擎切换/分叉后，claude 时期写入的行挂在 codex/opencode 等当前
    // 引擎下（usageRows 按会话当前引擎归一），别名解析须对全引擎生效。
    // resolveClaudeActualModelId 对非别名原样返回，套用安全。
    name = resolveClaudeActualModelId(name.toLowerCase());
    // 去 provider 前缀（`deepseek/deepseek-v4-flash` → `deepseek-v4-flash`），全引擎生效。
    const slash = name.indexOf('/');
    if (slash >= 0 && slash < name.length - 1) name = name.slice(slash + 1);
    // 去冒号前缀（`wb:global:deepseek-v4.1-flash` → `deepseek-v4.1-flash`）：那是
    // cc-switch 生成目录里的**供应商/账号分段**（`wb:` / `global:` / `deepseek:`）。
    // 只剥**左侧**连续的无数字段，遇到第一个含数字的段即停 —— 模型名必带版本号，
    // 而供应商名是裸词。两条反例都对得上：`deepseek:deepseek-flash`（全段无数字）
    // 剥到只剩末段 `deepseek-flash`；`qwen3.8-27b:free`（首段就有数字）原样保留，
    // 不把 `:free` 这类**变体后缀**当供应商切掉。 */
    if (name.includes(':')) {
      const parts = name.split(':');
      let i = 0;
      while (i < parts.length - 1 && !/\d/.test(parts[i]!)) i++;
      if (i > 0) name = parts.slice(i).join(':');
    }
    // 剥掉 `[...]`（含内容）、收尾去空格并转小写；剥空则回落空串（= 引擎默认桶）。
    name = name.replace(/\[[^\]]*\]/g, '').trim().toLowerCase();
    return name;
  }

  /** turn_end 抽取行缓存 — 内容版本（store rev）+ fallback model/engine 命中直接
   *  复用；mtimeMs 存内容最后变更的真实墙钟（usageStats 时间短路与持久化台账用）。 */
  /** 用量行缓存的口径版本：行内容由消息文件内容 + **本版本**共同决定，落盘缓存
   *  必须带上它。口径修复（如 claude 累计行还原，2026-09-24）会让旧缓存整份失效，
   *  而 mtime/rev 命中的旧条目**永远不会**被重算 —— 不升版本就会拿着未修复的行
   *  继续聚合（用户看到的数字纹丝不动）。任何改变行抽取口径的改动都必须 +1。
   *  v4：`normalizeModelName` 新增冒号前缀剥离（`wb:global:…` 这类供应商分段）——
   *  行内 `model` 字段随之变化，缓存里的旧名会让明细继续漏行。
   *  v5：`UsageRow` 新增 `display` 字段（忠实显示名，与计费键 `model` 分离）——
   *  旧缓存条目没有它，命中后明细会继续显示归一裸名（用户裁决要显示原样名）。 */
  private static readonly USAGE_ROW_CACHE_VERSION = 6;
  /** 本实例（= 本进程）的代际号：`stamp` 的 `r<rev>` 是**进程内**计数器（每次加载
   *  从 0 / revFloor 起算），跨进程不可比 —— 上一进程写下的 `r0` 在重启后必然等于
   *  新进程刚加载时的 `r0`，会把重启前的旧行当新行返回（实测持久化文件 842 条里
   *  576 条是 `r0`）。条目因此必须带代际号，只有本代算出的 `r<rev>` 才允许参与
   *  比对；跨代条目按不新鲜处理（重算一次，绝不返回旧行）。 */
  private readonly usageRowCacheGen = randomUUID();
  private readonly usageRowCache = new Map<
    string,
    {
      mtimeMs: number;
      /** 算出该条目的**进程代际号**（见 `usageRowCacheGen`）；旧版文件无此字段。 */
      gen?: string;
      /** 驻留态内容戳（r<rev>）。 */
      stamp?: string;
      /** 写入时的磁盘快照戳（m<mtime>:<size>）—— 冷态查询的命中依据。 */
      diskStamp?: string;
      /** 写入时的驻留态（决定用哪个戳比对）。 */
      resident?: boolean;
      fallbackModel?: string | undefined;
      fallbackEngine?: LedgerEngineId | undefined;
      /** 继承行判据的输入（删除路径显式传、其余回读 meta）—— 必须进缓存键：
       *  同一会话在「存活」与「删除中」两种取值下产出的行集不同。 */
      sessionCreatedAt?: number | undefined;
      rows: UsageRow[];
    }
  >();
  private persistUsageCacheTimer: NodeJS.Timeout | null = null;
  private persistUsageCacheChain: Promise<void> = Promise.resolve();
  private warmupUsageRowCacheTimer: NodeJS.Timeout | null = null;

  private loadUsageRowCache(): void {
    const file = join(this.userDataDir, 'usage-row-cache.json');
    if (!existsSync(file)) return;
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as {
        version?: number;
        entries?: Record<string, {
          mtimeMs: number;
          gen?: string;
          stamp?: string;
          diskStamp?: string;
          resident?: boolean;
          fallbackModel?: string | undefined;
          fallbackEngine?: LedgerEngineId | undefined;
          rows: UsageRow[];
        }>;
      };
      // 版本不符（口径修复后）= 整份弃用，等 warmup/访问按新口径重算。
      if (raw?.version !== SessionManager.USAGE_ROW_CACHE_VERSION) {
        log.info('session', 'usage row cache version mismatch, discarded', { found: raw?.version });
        return;
      }
      if (raw.entries && typeof raw.entries === 'object') {
        for (const [sid, item] of Object.entries(raw.entries)) {
          if (item && typeof item.mtimeMs === 'number' && Array.isArray(item.rows)) {
            this.usageRowCache.set(sid, item);
          }
        }
      }
      log.info('session', 'loaded usage row cache', { entries: this.usageRowCache.size });
    } catch (err) {
      log.warn('session', 'failed to load usage row cache', undefined, err);
    }
  }
  private schedulePersistUsageRowCache(): void {
    if (this.persistUsageCacheTimer) return;
    this.persistUsageCacheTimer = setTimeout(() => {
      this.persistUsageCacheTimer = null;
      void this.persistUsageRowCacheNow();
    }, 2000);
    this.persistUsageCacheTimer.unref?.();
  }

  private async persistUsageRowCacheNow(): Promise<void> {
    if (this.persistUsageCacheTimer) {
      clearTimeout(this.persistUsageCacheTimer);
      this.persistUsageCacheTimer = null;
    }
    // 与 `metaFile` 同因：2s 防抖的回调里现取目录会让迟到写落到别的用例目录。
    const file = join(this.userDataDir, 'usage-row-cache.json');
    const entries: Record<string, {
      mtimeMs: number;
      gen?: string;
      stamp?: string;
      diskStamp?: string;
      resident?: boolean;
      fallbackModel?: string;
      fallbackEngine?: LedgerEngineId;
      rows: UsageRow[];
    }> = {};
    for (const [sid, val] of this.usageRowCache.entries()) {
      entries[sid] = val;
    }
    const obj = { version: SessionManager.USAGE_ROW_CACHE_VERSION, entries };
    const run = async (): Promise<void> => {
      try {
        await writeJsonAtomic(file, obj);
      } catch (err) {
        log.warn('session', 'failed to persist usage row cache', undefined, err);
      }
    };
    this.persistUsageCacheChain = this.persistUsageCacheChain.then(run, run);
    return this.persistUsageCacheChain;
  }

  private scheduleWarmupUsageRowCache(): void {
    this.warmupUsageRowCacheTimer = setTimeout(() => {
      this.warmupUsageRowCacheTimer = null;
      void this.warmupUsageRowCache();
    }, 3000);
    this.warmupUsageRowCacheTimer.unref?.();
  }

  /** 启动预热**最近 K 个**会话的用量行缓存（其余按需惰性计算）。
   *
   *  为什么不再全量：全量预热会经 `usageRows` 把每个会话整份历史 JSON.parse 进
   *  堆且永久常驻 —— 本机 514 会话 / 1283MB 快照实测 2GB 堆，74 分钟即 OOM。
   *  预热的意义只是「首屏用量面板不卡」，故只覆盖最近活跃的 K 个；冷会话在
   *  首次被查询时按需计算（`usageRows` 自带懒计算路径）。
   *  每个会话处理完立即淘汰常驻（非保护者），把峰值压在「单会话大小 × 常数」。 */
  private async warmupUsageRowCache(): Promise<void> {
    const WARMUP_SESSIONS = 48;
    const targets = [...this.sessions.values()]
      .sort((a, b) => (b.meta.updatedAt ?? 0) - (a.meta.updatedAt ?? 0))
      .slice(0, WARMUP_SESSIONS);
    let checked = 0;
    let loaded = 0;
    for (const s of targets) {
      const id = s.meta.id;
      const f = this.messagesFile(id);
      let mtimeMs = 0;
      try {
        mtimeMs = statSync(f).mtimeMs;
      } catch {
        continue;
      }
      const hit = this.usageRowCache.get(id);
      const stale =
        !hit ||
        hit.fallbackModel !== s.meta.modelId ||
        hit.fallbackEngine !== s.meta.engine ||
        // 冷态缓存用磁盘 mtime 判新鲜；驻留态用内存墙钟（与写入侧同源）。
        (hit.resident === false ? hit.mtimeMs !== mtimeMs : false);
      if (stale) {
        this.usageRows(id, s.meta.modelId, s.meta.engine);
        loaded++;
      }
      // 预热完即淘汰（非保护者）：内存恒定，且下次真正需要时按需重算。
      this.messageStore.evictIfIdle(id);
      checked++;
      if (checked % 8 === 0) {
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, 10);
        await promise;
      }
    }
    if (loaded > 0) {
      log.info('session', 'warmup usage row cache completed', { checked, loaded, candidates: targets.length });
      await this.persistUsageRowCacheNow();
    }
  }
  /** 全文搜索纯文本索引缓存：key = sessionId，缓存 mtime + 预提小写文本条目。
   *  命中时 0 磁盘 IO、0 JSON.parse，纯内存检索毫秒级返回，彻底根除搜索卡顿。 */
  private readonly searchIndexCache = new Map<string, {
    mtimeMs: number;
    at: number;
    bytes: number;
    entries: Array<{ messageId: string; kind: string; text: string; lowerText: string }>;
  }>();
 // 运行中的索引字节总数（与 Map 内各条目 sum(bytes) 同源同值，供 prune 免重算）
 private _searchIndexBytesTotal = 0;

  /** 搜索索引预算（双闸）：全文索引是**派生缓存**，无落盘义务，可随时重建。
   *  按字节设主闸 —— 本机全库可索引文本 413.6M 字符（thinking 独占 367M），
   *  只按会话数封顶挡不住「一个大会话几十 MB × 12」这种形态。 */
  private static readonly SEARCH_INDEX_MAX_SESSIONS = 512;
  private static readonly SEARCH_INDEX_MAX_BYTES = 64 * 1024 * 1024;

  /** 索引预算闸：用插入序做 LRU（淘汰从队头、刷新移到尾部），O(1)。 */
  private dropSearchIndex(sessionId: string): void {
    const v = this.searchIndexCache.get(sessionId);
    if (v) {
      this._searchIndexBytesTotal -= v.bytes;
      this.searchIndexCache.delete(sessionId);
    }
  }
  private pruneSearchIndex(): void {
    while (
      this.searchIndexCache.size > SessionManager.SEARCH_INDEX_MAX_SESSIONS ||
      this._searchIndexBytesTotal > SessionManager.SEARCH_INDEX_MAX_BYTES
    ) {
      if (this.searchIndexCache.size === 0) break;
      // 取最旧（头部）、删头、更新计数器；Map 保持插入序 => O(1)
      const oldest = this.searchIndexCache.keys().next().value;
      if (!oldest) break;
      const oldEntry = this.searchIndexCache.get(oldest)!;
      this._searchIndexBytesTotal -= oldEntry.bytes;
      this.searchIndexCache.delete(oldest);
    }
  }

  /** 单个会话累计估算费用（会话顶栏「本对话累计用量」）：
   *  = 会话自身消耗（ownUsageCost）+ 赛马归并 —— 本对话作为宿主发起的全部
   *  赛马的角色会话消耗。归并是展示层口径：角色会话的 turn_end 行仍只归
   *  各角色会话，全局 usageStats 按会话各自聚合、不受影响、绝不双计。
   *  赛马份单列返回（out.race），渲染层把 calls/token 并进面板合计、费用
   *  拆行展示；角色会话自身（meta.raceId 有值）不做归并，天然不递归。 */
  sessionUsageCost(sessionId: string): SessionUsageCost {
    const own = this.ownUsageCost(sessionId);
    const out: SessionUsageCost = own?.cost ?? {
      costUsd: 0,
      costPartial: false,
      byModel: [],
      ledger: { calls: 0, input: 0, output: 0, cached: 0, genMs: 0, toolCalls: 0, rateMs: 0, rateOutput: 0 },
      race: { sessions: 0, calls: 0, input: 0, output: 0, cached: 0, costUsd: 0, costPartial: false, genMs: 0 },
    };
    const meta = this.sessions.get(sessionId)?.meta;
    if (!meta || this.policyOf(meta).usageRollupExcluded) return out;
    const modelMap = new Map(
      out.byModel.map((m) => [
        m.model.toLowerCase(),
        {
          ...m,
          priced: m.unpriced !== true,
          hasUnpriced: m.unpriced === true,
          costPartial: m.costPartial === true,
        },
      ]),
    );
    const seen = new Set<string>();
    for (const roleId of this.raceRoleSessionsOf(sessionId)) {
      if (!roleId || roleId === sessionId || seen.has(roleId)) continue;
      seen.add(roleId);
      const sub = this.ownUsageCost(roleId);
      // 角色会话已删：其用量已沉淀删除台账（usageStats 仍计），此处不归并 ——
      // 与 sessionUsageCost 一贯不含删除台账的口径保持一致。
      if (!sub) continue;
      out.race.sessions += 1;
      out.race.calls += sub.rows.calls;
      out.race.input += sub.rows.input;
      out.race.output += sub.rows.output;
      out.race.cached += sub.rows.cached;
      out.race.genMs += sub.genMs;
      out.race.rateMs = (out.race.rateMs ?? 0) + sub.rateMs;
      out.race.rateOutput = (out.race.rateOutput ?? 0) + sub.rateOutput;
      out.race.costUsd += sub.cost.costUsd;
      out.race.costPartial = out.race.costPartial || sub.cost.costPartial;
      out.costUsd += sub.cost.costUsd;
      out.costPartial = out.costPartial || sub.cost.costPartial;
      for (const mb of sub.cost.byModel) {
        const key = mb.model.toLowerCase();
        const cur = modelMap.get(key) ?? { model: mb.model, costUsd: 0, input: 0, output: 0, cached: 0, priced: false, hasUnpriced: false, costPartial: false };
        cur.costUsd += mb.costUsd;
        cur.input += mb.input;
        cur.output += mb.output;
        cur.cached += mb.cached;
        if (mb.unpriced === true) cur.hasUnpriced = true;
        else cur.priced = true;
        if (mb.costPartial === true) cur.costPartial = true;
        modelMap.set(key, cur);
      }
    }
    if (out.race.sessions > 0) {
      // 与 ownUsageCost 同口径：未命中费率的模型也出行（费用 0），只按费用+token 排序。
      out.byModel = [...modelMap.values()]
        // 显式剥离内部态并重新构造：spread 残留会让「宿主无价 + 角色有价」的
        // 同一行永远带着 `unpriced: true`（有钱的行显示成「—」）。反向
        // 「宿主有价 + 角色无价」则必须补 `costPartial`（金额为下限，不能谎报确定值）。
        .map(({ priced, hasUnpriced, costPartial, unpriced: _unpriced, ...m }) => {
          const partial = costPartial || (priced && hasUnpriced);
          return {
            ...m,
            ...(priced ? {} : { unpriced: true as const }),
            ...(partial ? { costPartial: true as const } : {}),
          };
        })
        .sort((a, b) => (b.costUsd - a.costUsd) || (b.input + b.output - (a.input + a.output)));
    }
    return out;
  }

  /** 单会话自身消耗（不含赛马归并）：
   *  与该会话 usageRows 完全同口径；**fork 复制来的历史 turn_end 行按继承行剔除**
   *  （`isInheritedTurnEnd`：`createdAt` 早于本会话创建时刻的行归原会话，否则同一批
   *  API 调用会在父子两会话各计一次 —— 判据见 `extractUsageRows` 的
   *  `sessionCreatedAt`）。同会话内**切引擎**的回合 `createdAt` 晚于会话创建时刻，
   *  故仍全部计入，切换引擎不会丢失历史费用。
   *  另叠加本会话的台账兜底行（回退台账 + 在途检查点台账 —— 中断/已回退
   *  回合无 turn_end 行，消息文件口径看不到，但消耗真实发生），去重口径与
   *  usageStats 一致：消息文件行先占 turnId 键，台账行同号让位（正常收尾
   *  回合的检查点残行不双计）；回退台账先于检查点扫描。台账行 token/请求
   *  合计单列返回（out.ledger），渲染层并入面板数字；费用直接并入总额。
   *  rows = 消息文件行 + 台账行的全部 token/请求合计（赛马归并的展示口径）。 */
  private ownUsageCost(sessionId: string): {
    cost: SessionUsageCost;
    rows: { calls: number; input: number; output: number; cached: number };
    genMs: number;
    rateMs: number;
    rateOutput: number;
  } | null {
    const meta = this.sessions.get(sessionId)?.meta;
    if (!meta) return null;
    const cnyRate = this.settings.get().cnyRate;
    const out: SessionUsageCost = {
      costUsd: 0,
      costPartial: false,
      byModel: [],
      ledger: { calls: 0, input: 0, output: 0, cached: 0, genMs: 0, toolCalls: 0, rateMs: 0, rateOutput: 0 },
      race: { sessions: 0, calls: 0, input: 0, output: 0, cached: 0, costUsd: 0, costPartial: false, genMs: 0 },
    };
    const rows = { calls: 0, input: 0, output: 0, cached: 0 };
    const bucketsForModel = new UsageGroupBuckets(this.settings.get().usageGrouping?.enabled === true);
    const liveRows = this.usageRows(sessionId, meta.modelId, meta.engine);
    const pricingTbl = pricingTable();
    /** 一行 → 合计 + 按模型桶（段级唯一算术来自 `priceRowSegments`：无分段的行
     *  退化为整行一段，行为与逐行写法逐字段一致）。
     *  桶身份/显示名由 `usageGrouping` 单点解析：关闭 = 段 `display` 大小写折叠
     *  （历史口径），开启 = 渠道+家族（窗口/思考档不进显示名）。
     *  费用按段 `model`（归一裸名）查费率，二者在 `rowSegments` 已分离。 */
    const accumRow = (r: UsageRow): void => {
      for (const s of SessionManager.priceRowSegments(r, cnyRate, pricingTbl)) {
        out.costUsd += s.costUsd;
        if (s.input + s.output + s.cached > 0 && !s.pricing) out.costPartial = true;
        bucketsForModel.add(s);
      }
    };
    for (const r of liveRows) {
      rows.calls += r.calls;
      rows.input += r.input;
      rows.output += r.output;
      rows.cached += r.cached;
      accumRow(r);
    }
    // 台账兜底行：回退（已截断回合）+ 检查点（中断/在途）。同 turnId 的
    // 消息文件行已正式入账，台账残行让位；跨台账间同号（回退清理窗口）
    // 回退行先占键，与 usageStats 扫描顺序一致。
    const seenTurnIds = new Set(liveRows.map((r) => r.turnId).filter((t): t is number => t !== undefined));
    // 存量幻影行排除（见 `usage/phantomCheckpointRows`）：只对**检查点**台账应用 ——
    // 回退台账是已截断回合的唯一存证，排除它会真丢账。权威来源集惰性构建一次。
    const phantomBase = this.usageCheckpointLedger.entries().some((e) => e.sessionId === sessionId)
      ? this.authoritativeRowsFor(sessionId)
      : [];
    for (const ledger of [this.usageRollbackLedger, this.usageCheckpointLedger]) {
      for (const e of ledger.entries()) {
        if (e.sessionId !== sessionId) continue;
        // 台账的 claude 累计行先还原成逐回合增量（与 usageStats 同单点）——
        // 否则检查点/回退行会把整个会话历史重复计一遍。
        const repairedRows = this.repairLedgerRows(sessionId, e.engine, e.rows);
        const ledgerRows =
          ledger === this.usageCheckpointLedger
            ? dropPhantomCheckpointRows(repairedRows, phantomBase)
            : repairedRows;
        for (const r0 of ledgerRows) {
          if (r0.turnId !== undefined) {
            if (seenTurnIds.has(r0.turnId)) continue;
            seenTurnIds.add(r0.turnId);
          }
          // 台账行是落账时刻冻结的模型名（可能带 provider 前缀/旧别名），
          // 与 usageStats 同样读时重归一再查费率（分账段同理，见 rowSegments）。
          out.ledger.calls += r0.calls;
          out.ledger.input += r0.input;
          out.ledger.output += r0.output;
          out.ledger.cached += r0.cached;
          out.ledger.genMs += r0.genMs ?? 0;
          const ms = Math.max(0, r0.outputDurationMs ?? 0);
          if (ms > 0 && r0.output > 0) {
            out.ledger.rateMs! += ms;
            out.ledger.rateOutput! += r0.output;
          }
          // 子会话工具调用次数（dsh 补读行）：同一让位口径，只作面板统计列。
          out.ledger.toolCalls += r0.toolCalls ?? 0;
          rows.calls += r0.calls;
          rows.input += r0.input;
          rows.output += r0.output;
          rows.cached += r0.cached;
          accumRow(r0);
        }
      }
    }
    for (const v of bucketsForModel.rows()) {
      // 未命中费率的模型**照常出行**（费用 0）—— 用户裁决「只要用了该模型就显示
      // 出来，就算没有费率」。此前 `costUsd > 0` 的过滤让这类模型整行消失，看起来
      // 像「没统计到」（2026-09-25 实测：`wb:global:…` 2.17 亿 token 整段不见）。
      // 费用是否为下限由面板的 `costPartial` 提示承担，不靠隐藏行。
      // `unpriced` 让渲染层把这类行的金额显示成「—」而非 `¥0`（后者读起来像免费）。
      out.byModel.push({
        model: v.model,
        costUsd: v.costUsd,
        input: v.inputTokens,
        output: v.outputTokens,
        cached: v.cachedTokens,
        ...(v.priced ? {} : { unpriced: true }),
        ...(v.costPartial ? { costPartial: true } : {}),
      });
    }
    // 排序：有费用的按费用降序在前，无费率的按 token 量排在后面（两者都保留）。
    out.byModel.sort((a, b) => (b.costUsd - a.costUsd) || (b.input + b.output - (a.input + a.output)));
    // 消息取 messageStore 既有驻留（上方 usageRows 已走同一条读路径，零新增加载）。
    let summary = { genMs: 0, rateMs: 0, rateOutput: 0 };
    try {
      summary = summarizeMessages(this.getMessages(sessionId).filter((m) => !isInheritedTurnEnd(m, meta.createdAt)));
    } catch {
      summary = { genMs: 0, rateMs: 0, rateOutput: 0 };
    }
    return {
      cost: out,
      rows,
      genMs: summary.genMs + out.ledger.genMs,
      rateMs: summary.rateMs + out.ledger.rateMs!,
      rateOutput: summary.rateOutput + out.ledger.rateOutput!,
    };
  }

  /** 单条回答（turn_end 统计行）费用估算：渲染层传当前消息快照批量计算，
   *  因此新回合无需等消息文件落盘，历史行也能按当前费率表即时重算。
   *  返回命中费率条目的原币金额（国际模型 USD / 国内模型 CNY）；
   *  未匹配费率的行不返回（该条统计行不显示费用）。
   *
   *  按模型分账：`usage.byModel` 存在时**逐段各查各的费率**（子代理模型有它自己的价），
   *  币种一致按原币求和；同回合混合币种（CNY 模型 + USD 模型）折算成 USD 呈现
   *  —— 单栏原币金额无法表达两种币，折算比挑一种更诚实。全部段都未命中费率才不返回
   *  （与旧行为一致：该行不显示费用）。 */
  turnUsageCosts(sessionId: string, turns: TurnUsageCostRequest[]): TurnUsageCost[] {
    const meta = this.sessions.get(sessionId)?.meta;
    if (!meta || !Array.isArray(turns) || turns.length === 0) return [];
    const out: TurnUsageCost[] = [];
    const cnyRate = this.settings.get().cnyRate;
    const table = pricingTable();
    for (const turn of turns) {
      if (!turn || typeof turn.messageId !== 'string') continue;
      const u = normalizeTurnUsage(turn.usage);
      if (!u || u.input + u.output + u.cached <= 0) continue;
      const model = SessionManager.normalizeModelName(turn.resolvedModel || turn.modelId || meta.modelId || '');
      // 段走**与统计侧同一条** `rowSegments`（含归一与**残差归行模型**）：codex 之类
      // 只给「具名子代理」段的引擎，Σ段 < 回合总量 —— 主线程那部分若不在气泡里计费，
      // 单回合费用会漏计（且子代理模型未命中费率时整条气泡都不显示，比改动前更差）。
      // 合成一条 UsageRow 只为复用那一个实现（`rowSegments` 不读 ts）。
      const segs = SessionManager.rowSegments({
        ts: turn.createdAt,
        calls: u.calls,
        input: u.input,
        output: u.output,
        cached: u.cached,
        contextUsed: u.contextUsed,
        model,
        byModel: turn.usage?.byModel,
      });
      let nativeSum = 0;
      let usdSum = 0;
      let currency: PricingCurrency | undefined;
      let mixed = false;
      let priced = false;
      for (const s of segs) {
        const entry = findPricingWithGatewayFallback(s.model, table);
        if (!entry) continue;
        priced = true;
        const cur = entryCurrency(entry);
        nativeSum += estimateRowCost(entry, turn.createdAt, s.input, s.output, s.cached, s.contextUsed);
        usdSum += estimateRowCostUsd(entry, turn.createdAt, s.input, s.output, s.cached, cnyRate, s.contextUsed);
        if (currency === undefined) currency = cur;
        else if (currency !== cur) mixed = true;
      }
      if (!priced) continue;
      out.push({
        messageId: turn.messageId,
        cost: mixed ? usdSum : nativeSum,
        currency: mixed ? 'usd' : (currency ?? 'usd'),
      });
    }
    return out;
  }

  /** 聚合各会话消息文件里的 turn_end 用量（含统一折算 USD 的费用估算）：requests 口径为
   *  真实 API 调用次数（usage.apiCalls 累加，缺失时按 1 回合兜底）；questions 口径为
   *  该时间段内发起的提问次数（按回合最早用户消息 createdAt 入桶）。
   *  已删除会话与已回退回合分别从独立台账叠加（delete/undo 时沉淀），
   *  归档/删除/回退统一保留已发生的提问、请求、token 与费用。
   *  跨度 ≤24h 按小时桶（起点对齐），否则按本地日历天分桶，空桶补零。
   *  字符数估算行（usage.approx，kimi ACP 降级 / claude 兜底）不参与统计；
   *  kimi KAP 通道有 turn.step.completed 真实 usage，照常计入。 */
  usageStats(query: UsageStatsQuery): UsageStatsResult {
    const HOUR = 3_600_000;
    const DAY = 24 * HOUR;
    const endTs = query.endTs;
    const startTs = Math.min(query.startTs, endTs);
    const hourly = endTs - startTs <= DAY;

    const bucketStarts: number[] = [];
    if (hourly) {
      const count = Math.max(1, Math.ceil((endTs - startTs) / HOUR));
      for (let i = 0; i < count; i++) bucketStarts.push(startTs + i * HOUR);
    } else {
      const first = new Date(startTs);
      first.setHours(0, 0, 0, 0);
      for (const d = new Date(first); d.getTime() <= endTs; d.setDate(d.getDate() + 1)) {
        bucketStarts.push(d.getTime());
      }
    }
    const buckets: UsageBucket[] = bucketStarts.map((ts) => ({
      ts,
      questions: 0,
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      costUsd: 0,
    }));
    // 天桶索引表：按本地午夜时刻反查（不用除法 — 避开 DST 时差）。
    const dayIndex = new Map<number, number>();
    if (!hourly) bucketStarts.forEach((ts, i) => dayIndex.set(ts, i));

    const totals = {
      questions: 0,
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      costPartial: false,
    };
    // 人民币原价模型折算 USD 的汇率（与设置页/用量页共用；主进程即时读设置）。
    const cnyRate = this.settings.get().cnyRate;
    // 费率表一次性获取，避免在 accum 紧密循环中被重复调用数千次
    const pricingTbl = pricingTable();
    // 按模型聚合：关闭时 = display 大小写折叠（历史口径）；开启时 = 渠道+家族
    // （同一物理模型的不同窗口/写法/引擎来源合成一行）。
    const bucketsForModel = new UsageGroupBuckets(this.settings.get().usageGrouping?.enabled === true);
    // 按引擎聚合（活会话行挂会话引擎，台账行自带引擎）。
    const byEngineMap = new Map<EngineId, EngineUsageRow>();
    // 跨来源去重：undo 写链窗口内，消息文件旧行可能与回退台账同回合并存。
    const seenRows = new Set<string>();
    /** 存活会话**自有**行的指纹集 —— 已删会话的沉淀行与之逐字段相同 = 同一批
     *  API 调用的副本，只计一次。
     *
     *  来历：删除路径曾把 fork 复制来的**继承行**一并沉淀（继承行判据在删除路径
     *  取不到 `createdAt`，见 `usageRows` 的 `sessionCreatedAt`），而全局统计按
     *  `${sessionId}:turn:${turnId}` 去重 —— 副本换了会话 id 就认不出来。修复已
     *  阻断新增，但**已沉淀的行留在台账里**，故读取期按指纹对账（非破坏性、
     *  自愈；不改写用户数据）。指纹含 `ts`（毫秒级落盘时刻），两次独立回合撞同
     *  一毫秒的概率可忽略。
     *  注：本集只收**自有**行（继承行已被 `extractUsageRows` 剔除），故「已删会话
     *  的沉淀 vs 存活会话的继承行」这类单计场景不会被误杀。 */
    const liveRowFp = new Set<string>();
    /** 内容身份指纹集（表示无关，见 `usage/usageLedger` 的 `usageRowFpVariants`）——
     *  为什么需要变体：`input` 有「不含缓存」与「含缓存」两种历史表示，
     *  副本对账不能因表示差异失配（详见该函数注释）。 */
    const rowFpVariants = usageRowFpVariants;
    /** 内容身份闸：同一批 API 调用的副本只计一次。
     *
     *  场景（实测归属，见 `.dev/review-brief.md`）：fork 把父会话的 `turn_end` 连
     *  `createdAt` 一起复制 → 同一行的副本散落在「存活会话自有行」「已删会话沉淀」
     *  「回退台账」「检查点台账」之间。全局去重键是 `${sessionId}:turn:${turnId}`，
     *  副本换了会话 id 就认不出来（实测 `del → del` 一类 14.4e9 token 双计）。
     *  `ts` 是毫秒级落盘时刻，两次独立回合撞同一毫秒的概率可忽略，故指纹相同
     *  即同一次调用。扫描顺序把消息行排在台账前 → 消息行优先。 */
    const seenContent = new Set<string>();
    /** 返回 true = 该内容已计过，调用方应跳过（任一表示命中即算同一批调用）。 */
    const isDuplicate = (r: { ts: number; turnId?: number; input: number; output: number; cached: number }): boolean => {
      const keys = rowFpVariants(r);
      if (keys.some((k) => seenContent.has(k))) return true;
      for (const k of keys) seenContent.add(k);
      return false;
    };

    const bucketIndex = (ts: number): number | undefined => {
      if (hourly) {
        const idx = Math.floor((ts - startTs) / HOUR);
        return idx >= 0 && idx < buckets.length ? idx : undefined;
      }
      const d = new Date(ts);
      d.setHours(0, 0, 0, 0);
      return dayIndex.get(d.getTime());
    };

    const accum = (r: UsageRow, engine: LedgerEngineId): void => {
      // 请求/token/费用沿用 turn_end 时刻入桶；提问次数按提问消息发起时刻
      // 独立入桶 —— 因此提问落在所选区间但回合在区间外结束时，提问仍计入。
      const rowInRange = r.ts >= startTs && r.ts <= endTs;
      const questionCount = r.questions ?? 1; // 旧台账无提问字段：按 1 次兜底
      const questionTs = r.questionTs ?? r.ts;
      const questionInRange = questionCount > 0 && questionTs >= startTs && questionTs <= endTs;
      if (!rowInRange && !questionInRange) return;

      if (questionInRange) {
        totals.questions += questionCount;
        const qIdx = bucketIndex(questionTs);
        const qb = qIdx !== undefined ? buckets[qIdx] : undefined;
        if (qb) qb.questions += questionCount;
      }
      if (!rowInRange) return;

      const idx = bucketIndex(r.ts);
      const b = idx !== undefined ? buckets[idx] : undefined;
      if (!b) return;
      // 费用估算（官方 pay-as-you-go 名义价，统一折算 USD 汇总；
      // deepseek 含高峰/错峰分段，CNY 原价条目按设置汇率折算）。
      // 有实际用量但未匹配费率的**段** → costPartial 标记（合计为下限）。
      //
      // 按模型分账：费用与 byModel 桶都逐段走（子代理模型各有各的费率）——
      // 无 `byModel` 的行退化为整行一段（老数据零变化）。总量/时间桶/引擎桶
      // 仍按行计入（各段之和 ≡ 行总量，两种写法同值）。
      let cost = 0;
      const pricedSegs = SessionManager.priceRowSegments(r, cnyRate, pricingTbl);
      for (const s of pricedSegs) {
        cost += s.costUsd;
        if (s.input + s.output + s.cached > 0 && !s.pricing) totals.costPartial = true;
        // 桶身份/显示名/费率三态由 `usageGrouping` 单点解析（关闭 = 历史口径的
        // display 大小写折叠；开启 = 渠道+家族）。未命中费率的段**照常出行**
        // （costUsd=0），费用为下限由 totals.costPartial 提示。
        bucketsForModel.add(s);
      }
      b.requests += r.calls;
      b.inputTokens += r.input;
      b.outputTokens += r.output;
      b.cachedTokens += r.cached;
      b.costUsd += cost;
      totals.requests += r.calls;
      totals.inputTokens += r.input;
      totals.outputTokens += r.output;
      totals.cachedTokens += r.cached;
      totals.costUsd += cost;
      if (engine !== 'vision' && engine !== 'titlegen') {
        let eb = byEngineMap.get(engine);
        if (!eb) {
          eb = { engine, requests: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 };
          byEngineMap.set(engine, eb);
        }
        eb.requests += r.calls;
        eb.inputTokens += r.input;
        eb.outputTokens += r.output;
        eb.cachedTokens += r.cached;
        eb.costUsd += cost;
      }
    };
    /** 同 session + turnId 只计一次；旧台账行无 turnId 时保持原行为。 */
    const accumUnique = (r: UsageRow, engine: LedgerEngineId, sessionId: string): void => {
      if (r.turnId !== undefined) {
        const dedupeKey = `${sessionId}:turn:${r.turnId}`;
        if (seenRows.has(dedupeKey)) return;
        seenRows.add(dedupeKey);
      }
      accum(r, engine);
    };

    // 活会话（含已归档）：消息文件 turn_end 行。
    // 每行优先采用回合结束时真实落盘的 engine 快照，回退会话 meta.engine。
    // 彻底解决切换引擎后早期回合在原引擎用量页丢失、被错误归入新引擎的问题。
    for (const s of this.sessions.values()) {
      // 时间短路：当查询带 startTs 时，若会话最后修改时间早于 startTs，
      // 绝无可能产生在 [startTs, endTs] 区间内的提问或完成回合，立即短路跳过。
      if (startTs > 0) {
        // 缓存的 mtimeMs 只在**条目新鲜**时可信：陈旧条目的 mtimeMs 是它**上一次
        // 计算时刻**，内容可能在那之后又变过 —— 直接信它会把「今天有新回合」的
        // 会话整会话跳过，而且跳过就不会重算，条目永远陈旧（实测 fae979da：条目
        // mtimeMs = 10-08 20:31，盘上 10-09 有 5 个回合 / 18.6M input，旧判据下
        // 全局「当天」少算这一整个会话）。
        const cached = this.usageRowCache.get(s.meta.id);
        let mtimeMs = cached && this.usageRowCacheFresh(s.meta.id, cached) ? cached.mtimeMs : undefined;
        // 陈旧/缺失时取**当下真值**：驻留取内存墙钟（不触发加载），冷态取磁盘 mtime。
        if (mtimeMs === undefined) mtimeMs = this.messageStore.mutatedAtOfIfResident(s.meta.id);
        if (mtimeMs === undefined) {
          try {
            mtimeMs = statSync(this.messagesFile(s.meta.id)).mtimeMs;
          } catch {
            continue;
          }
        }
        if (mtimeMs < startTs) continue;
      }

      for (const r of this.usageRows(s.meta.id, s.meta.modelId, s.meta.engine)) {
        const rowEngine = r.engine || s.meta.engine;
        // 先登记指纹（不受 engine 筛选影响：它是**内容身份**，与视图筛选无关），
        // 再按筛选入账 —— 否则按引擎筛选时台账副本会漏掉对账而双计。
        for (const k of rowFpVariants(r)) liveRowFp.add(k);
        // 消息行先扫：占内容键（**在 engine 筛选之前** —— 内容身份与视图筛选无关，
        // 否则按引擎筛选时台账副本会漏掉对账而双计）。
        for (const k of rowFpVariants(r)) seenContent.add(k);
        if (query.engine && rowEngine !== query.engine) continue;
        accumUnique(r, rowEngine, s.meta.id);
      }
    }
    // 已回退回合：回退台账叠加（undo 截断消息前沉淀，不受回退缩水影响）。
    // 台账行是回退时刻冻结的模型名，读时重归一，与活会话同一口径合桶。
    for (const e of this.usageRollbackLedger.entries()) {
      for (const r of this.repairLedgerRows(e.sessionId, e.engine, e.rows)) {
        if (startTs > 0 && r.ts < startTs && (r.questionTs ?? r.ts) < startTs) continue;
        if (isDuplicate(r)) continue;
        const rowEngine = r.engine || e.engine;
        if (query.engine && rowEngine !== query.engine) continue;
        accumUnique({ ...r, model: SessionManager.normalizeModelName(r.model) }, rowEngine, e.sessionId);
      }
    }
    // 已删除会话：用量台账叠加（删除时沉淀，不受会话删除影响）。
    // 台账行是删除时刻冻结的模型名（可能归一规则上线前的旧名/别名），
    // 读时重归一，与活会话同一口径合桶。
    for (const e of this.usageLedger.entries()) {
      if (this.sessions.has(e.sessionId)) continue; // 防御：同名会话复活不重复计
      for (const r of e.rows) {
        if (startTs > 0 && r.ts < startTs && (r.questionTs ?? r.ts) < startTs) continue;
        // 副本对账：与存活会话自有行（或更早扫过的任何来源）逐字段相同 = 同一次
        // 调用的历史副本，跳过。
        if (rowFpVariants(r).some((k) => liveRowFp.has(k)) || isDuplicate(r)) continue;
        const rowEngine = r.engine || e.engine;
        if (query.engine && rowEngine !== query.engine) continue;
        accumUnique({ ...r, model: SessionManager.normalizeModelName(r.model) }, rowEngine, e.sessionId);
      }
    }
    // 直连 API 调用（视觉转写/标题生成）台账叠加：计入时间桶/总量/按模型，
    // 不进按引擎聚合（accum 内按源标识排除）；按引擎筛选时整体跳过。
    // 读时重归一模型名，与其它来源合桶。
    if (!query.engine) {
      for (const e of this.directUsage.entries()) {
        for (const r of e.rows) {
          if (startTs > 0 && r.ts < startTs && (r.questionTs ?? r.ts) < startTs) continue;
          accumUnique({ ...r, model: SessionManager.normalizeModelName(r.model) }, e.engine, e.sessionId);
        }
      }
    }
    // 在途回合兜底台账：error/background 收尾终账、退出冲账、周期检查点。
    // **必须保持在扫描链最后** —— 消息文件/回退/删除行先入 seenRows 占据
    // ${sessionId}:turn:${turnId}，残存的同回合作废检查点才不会复活双计
    // （删除/回退后尤其如此）。会话存活是常态，不加删除台账那种 sessions.has
    // 守卫。读时重归一模型名，与其它来源同口径合桶。
    for (const e of this.usageCheckpointLedger.entries()) {
      // 存量幻影行排除（见 `usage/phantomCheckpointRows`）：omp 后台自发回合曾把
      // 上一回合的账重复落成多行副本。**只排除不改写**（保内容指纹对账不失配），
      // 且只对本台账应用 —— 回退/删除台账是各自回合的唯一存证，绝不可排。
      const ckRows = dropPhantomCheckpointRows(
        this.repairLedgerRows(e.sessionId, e.engine, e.rows),
        this.authoritativeRowsFor(e.sessionId),
      );
      for (const r of ckRows) {
        if (startTs > 0 && r.ts < startTs && (r.questionTs ?? r.ts) < startTs) continue;
        if (isDuplicate(r)) continue;
        const rowEngine = r.engine || e.engine;
        if (query.engine && rowEngine !== query.engine) continue;
        accumUnique({ ...r, model: SessionManager.normalizeModelName(r.model) }, rowEngine, e.sessionId);
      }
    }
    totals.totalTokens = totals.inputTokens + totals.outputTokens;
    const byModel: ModelUsageRow[] = bucketsForModel
      .rows()
      .map((r) => ({
        model: r.model,
        requests: r.requests,
        inputTokens: r.inputTokens,
        outputTokens: r.outputTokens,
        cachedTokens: r.cachedTokens,
        costUsd: r.costUsd,
        ...(r.pricing ? { pricing: r.pricing } : {}),
        ...(r.unpriced !== undefined ? { unpriced: r.unpriced } : {}),
        ...(r.costPartial !== undefined ? { costPartial: r.costPartial } : {}),
      }))
      .sort((a, b) => b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens));
    const byEngine = [...byEngineMap.values()].sort(
      (a, b) => b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens),
    );
    return { bucketMs: hourly ? HOUR : DAY, buckets, totals, byModel, byEngine };
  }
  /** 从消息数组抽取 turn_end 用量行（含提问时刻/回合号）。
   *  live usageRows 与 undo 回退台账共用，保证回退保留口径与正常统计一致。
   *  fromIndex 仅回退提取用：只收 fromIndex 起被截断移除的 turn_end，
   *  但提问/工具调用映射仍看全量消息，避免 steer 等半回合截断丢提问时刻。 */
  /**
   * 行 → **按模型分账的归集段**（唯一实现，usageStats / ownUsageCost / 单回合费用共用）。
   *
   *   · 无 `byModel` 的行 = 整行一段（老数据与单模型回合**零变化**：段模型 = 行模型、
   *     `calls` = 行调用数）；
   *   · 有分段则逐段取用，段模型名与行模型同口径读时归一（台账是冻结值）；
   *   · `contextUsed` 只挂在与行模型同名的段上 —— 上下文分档按「该模型这次请求」判，
   *     子代理段的请求上下文无从得知，不臆造（不挂 = 走费率条目的基准/错峰档）。
   *
   *  **两个模型名字段，职责分离（勿合并）**：
   *   · `model` = **计费键**：`normalizeModelName` 归一后的裸名（去 provider 前缀、
   *     剥 `[1M]` 变体后缀、解析 claude 别名）—— 只有它查得到费率表；
   *   · `display` = **忠实显示名**：引擎上报的原样名字（`wb:global:deepseek-v4.1-flash`
   *     这类带供应商分段与窗口标记的形态，与模型选择器里看到的一致），仅剥
   *     `[1M]`/`[262k]` 变体后缀（那不是身份的一部分，见 stripModelVariantSuffix）。
   *  聚合桶按 `display` 分（用户要求：用了哪个模型就显示哪个名字，不替用户合并）；
   *  费率按 `model` 查。合并字段会让「显示忠实」与「查得到价」二选一，故分开。
   */
  private static rowSegments(row: UsageRow): Array<{ model: string; display: string; input: number; output: number; cached: number; calls?: number; contextUsed?: number }> {
    // 读时归一在**这里**（台账行是落账时刻冻结的模型名：可能带 provider 前缀/旧别名/
    // 变体后缀）—— `normalizeModelName` 幂等，对已归一的活会话行零影响。
    const mainModel = SessionManager.normalizeModelName(row.model);
    // 行级显示名：优先抽取时留下的原样名（`display`），缺省回落 `model`（旧数据/
    // 台账行未记 display）—— 台账行落账时冻结的 `model` 已归一，此时 display 也归一，
    // 与历史行为一致（旧行本来就显示归一名）。
    // **剥窗口/档位变体后缀**（`[1M]` / `[262k]`）：那不是模型身份的一部分，只是
    // CLI 对变体加的标记；用户裁决「Claude code 里模型 id 是带 1M 的，显示到用户
    // 界面的不带 1M」。**供应商分段保留**（`wb:global:` 不剥，见 stripModelVariantSuffix）。
    // 读时剥 = 旧台账/旧 usage-row-cache 里的 `[1M]` 一并归一（幂等），故无需升
    // USAGE_ROW_CACHE_VERSION —— 升版本会整份弃缓存，而本改动对已剥过的行零影响。
    const mainDisplay = stripModelVariantSuffix(row.display || row.model);
    // **坏上下文水位读侧过滤**（opencode 回归期 60f389c37 把会话累计计费量当水位写进
    // 台账，实测 15.5M~45.1M；见 `@shared/usageSeed` 判据）：命中即视同「未知」，
    // `selectContextTier` 返回 undefined → 自然回落基准/错峰档。**只读侧过滤、绝不
    // 回写台账行**（契约 216：台账落账值冻结）。台账行不带窗口，故只传绝对值下限。
    const contextUsed = isImplausibleContextUsed(row.contextUsed) ? undefined : row.contextUsed;
    const segs = row.byModel;
    if (!segs?.length) {
      return [{ model: mainModel, display: mainDisplay, input: row.input, output: row.output, cached: row.cached, calls: row.calls, contextUsed }];
    }
    const out = segs.map((s) => {
      const model = SessionManager.normalizeModelName(s.model);
      return {
        model,
        // 分段展示名同口径剥变体后缀（`k3-256k[1M]` → `k3-256k`）——与行级
        // `mainDisplay` 一致，否则同一模型在行级与分段级显示成两个名字。
        display: stripModelVariantSuffix(s.model),
        input: s.inputTokens,
        output: s.outputTokens,
        cached: s.cachedInputTokens ?? 0,
        ...(s.calls != null ? { calls: s.calls } : {}),
        ...(model === mainModel ? { contextUsed } : {}),
      };
    });
    // **残差归行模型**：引擎可能只对「部分调用」知道模型名（opencode 子会话偶尔不自报、
    // claude 的 modelUsage 被反向代理剥掉一部分、codex/KAP 的子代理线程不带模型名）。
    // 未归属的那部分 token 必须仍出现在按模型表里 —— 归到**行模型**（= 该回合的模型
    // 快照，也就是本次分账之前的归属口径），于是「Σ各模型 ≡ 总量表」恒成立，
    // 两张表不会互相矛盾。段之和**超过**行总量（引擎口径打架）时一个字段都不补：
    // 总量表为准，绝不造负数段或凭空加数。
    const sum = out.reduce((a, s) => ({ i: a.i + s.input, o: a.o + s.output, c: a.c + s.cached, n: a.n + (s.calls ?? 0) }), { i: 0, o: 0, c: 0, n: 0 });
    const ri = row.input - sum.i;
    const ro = row.output - sum.o;
    const rc = row.cached - sum.c;
    const restCalls = row.calls - sum.n;
    // 请求数残差**单独成立**：引擎可能只对部分调用报了 token（或纯 calls 条目 —— 有
    // 调用无 token 时 `modelSegments` 会把该段丢成零值段），只按 token 残差判会把这些
    // 调用永远漏在按模型请求数之外。
    if (ri > 0 || ro > 0 || rc > 0 || restCalls > 0) {
      // 残差的**展示名**（2026-09-28 用户报障「一个没次数一个没费用」）：残差与
      // 「同归一裸名的段」是**同一物理模型**（同计费键），必须落进同一个展示桶 ——
      // 否则撕成两行。事故形态：claude 逐调用帧自报裸名 `deepseek-flash`、
      // `result.modelUsage` 键带网关分段 `wb/g:deepseek-flash[1M]`；检查点/回退
      // 台账行**不存 display**（写侧只冻结归一后的 `model`），行级名退化成裸名 →
      // 残差 432 次调用另立 `deepseek-flash` 桶（0 token、无费率 = 没费用），
      // token/费用留在 `wb/g:deepseek-flash` 桶（次数少 432 = 次数不全）。
      // 判据只看**行有没有自己的 display**：没有（台账行）→ 随同名段（段名才是
      // 该行真实的引擎上报名）；有（活会话行，`row.display` 是引擎上报原样名）→
      // 行名优先，保住「供应商分段差异各占一行」的既定语义（用户裁决「不剥离
      // 供应商名字」），免得把 `workbuddy/…` 行与裸名段误并。无同名段（codex 只给
      // 具名子代理段、残差归主线程模型）时两种口径都回落行级名。
      const restDisplay = row.display
        ? mainDisplay
        : (out.find((s) => s.model === mainModel)?.display ?? mainDisplay);
      out.push({
        model: mainModel,
        display: restDisplay,
        input: Math.max(0, ri),
        output: Math.max(0, ro),
        cached: Math.max(0, rc),
        ...(restCalls > 0 ? { calls: restCalls } : {}),
        contextUsed,
      });
    }
    return out;
  }

  /** 段级计费（USD 口径）—— `usageStats` 与 `ownUsageCost` 共用的唯一算术：
   *  各段**各查各的费率**（子代理模型有自己的价），未命中费率的段 costUsd=0 且
   *  不挂 pricing（调用侧据此标 costPartial / 不显示该段费率详情）。
   *  查费率一律用 `model`（归一裸名），`display` 只随行下传供展示 —— 二者
   *  在 `rowSegments` 里已分离，此处**不得**改用 display 查价（带 `[1M]` /
   *  供应商分段的原样名查不到费率）。 */
  private static priceRowSegments(
    row: UsageRow,
    cnyRate: number,
    table: readonly PricingEntry[],
  ): Array<{ model: string; display: string; input: number; output: number; cached: number; calls?: number; costUsd: number; pricing?: PricingEntry }> {
    return SessionManager.rowSegments(row).map((s) => {
      if (s.input + s.output + s.cached <= 0) return { ...s, costUsd: 0 };
      const entry = findPricingWithGatewayFallback(s.model, table);
      if (!entry) return { ...s, costUsd: 0 };
      return { ...s, costUsd: estimateRowCostUsd(entry, row.ts, s.input, s.output, s.cached, cnyRate, s.contextUsed), pricing: entry };
    });
  }

  private static extractUsageRows(
    messages: readonly UnifiedMessage[],
    fallbackModel?: string,
    fromIndex = 0,
    fallbackEngine?: LedgerEngineId,
    /** 本会话创建时刻：早于它的 turn_end = fork/换引擎**继承来的历史行**，
     *  不计入（否则同一批 API 调用在原会话与本会话各计一次 —— 用户裁决
     *  「fork 会话，原会话的 token 消耗不计入新对话，不然会重复」）。
     *  见 `@shared/usageSummary` 的 `isInheritedTurnEnd`。 */
    sessionCreatedAt?: number,
  ): UsageRow[] {
    // 工具调用消息按 turnId 计数 —— 存量 omp 行无逐调用信号时
    // normalizeTurnUsage 用 1 + 工具调用数回填 calls（与运行时估算同口径）。
    const toolCallsByTurn = new Map<number, number>();
    // 提问发起时刻：每个回合取最早一条用户消息（steer 补充消息不顶掉原始提问）。
    const questionByTurn = new Map<number, { id: string; createdAt: number }>();
    // 主进程 user.echo（远程直发 / cron / race）在 turn.started 前以 turnId=0
    // 落盘；旧文件可能没被回填成真实回合号。这里收集这些“无主提问”，在扫描
    // turn_end 时按“上一个 turn_end 之后、本 turn_end 之前”的最近一条兜底归属，
    // 避免手机端直发提问在用量统计里被漏计。
    const orphanUsers: Array<{ id: string; createdAt: number; index: number }> = [];
    let lastTurnEndBeforeStart = -1;
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]!;
      if (m.kind === 'tool_call') {
        toolCallsByTurn.set(m.turnId, (toolCallsByTurn.get(m.turnId) ?? 0) + 1);
      } else if (m.kind === 'user') {
        if (m.turnId > 0) {
          const prev = questionByTurn.get(m.turnId);
          if (prev === undefined || m.createdAt < prev.createdAt) {
            questionByTurn.set(m.turnId, { id: m.id, createdAt: m.createdAt });
          }
        } else {
          orphanUsers.push({ id: m.id, createdAt: m.createdAt, index: i });
        }
      } else if (m.kind === 'turn_end' && i < fromIndex) {
        lastTurnEndBeforeStart = i;
      }
    }
    let orphanCursor = 0;
    let lastTurnEndIndex = lastTurnEndBeforeStart;
    return messages.flatMap((m, index) => {
      if (index < fromIndex || m.kind !== 'turn_end') return [];
      // 任何 turn_end（即使 approx 不产出统计行）都构成回合边界，先推进，
      // 防止无主提问被错误归属到下一个可统计回合。
      const previousTurnEndIndex = lastTurnEndIndex;
      lastTurnEndIndex = index;
      // 继承行（早于本会话创建）：构成边界但不入账 —— 它的消耗归属原会话。
      if (isInheritedTurnEnd(m, sessionCreatedAt)) return [];
      // 归一口径（approx 剔除 / omp·antigravity 原始语义修正 / calls 兜底）
      // 收敛在 src/shared/usageSummary.ts —— 会话顶栏累计同口径 SSOT。
      const u = normalizeTurnUsage(m.usage, toolCallsByTurn.get(m.turnId) ?? 0);
      if (!u) return [];
      // 模型名：优先回合实际后端模型（claude 的 init.model 快照），回退选择器
      // 快照/会话 meta；归一 = claude 别名解析 + 全引擎去 provider 前缀 +
      // 剥方括号 + 转小写（见 normalizeModelName），两者皆空 = 引擎默认。
      // `display` 保留**归一前**的原样名（引擎上报形态，与模型选择器所见一致）：
      // 归一结果只作计费键，展示走 display（用户裁决：不剥离供应商名）。
      const rawModel = m.resolvedModel || m.modelId || fallbackModel || '';
      const model = SessionManager.normalizeModelName(rawModel);
      let question = questionByTurn.get(m.turnId);
      if (!question) {
        while (orphanCursor < orphanUsers.length && orphanUsers[orphanCursor]!.index < previousTurnEndIndex) orphanCursor++;
        const cand = orphanUsers[orphanCursor];
        if (cand && cand.index > previousTurnEndIndex && cand.index < index) {
          orphanCursor++;
          question = { id: cand.id, createdAt: cand.createdAt };
        }
      }
      // 按模型分账原样带上（模型名读时随 `model` 一同归一 —— 台账是落账时刻的冻结值）。
      const byModel = m.usage?.byModel?.length ? m.usage.byModel.map((s) => ({ ...s })) : undefined;
      return [
        {
          ts: m.createdAt,
          turnId: m.turnId,
          calls: u.calls,
          input: u.input,
          output: u.output,
          cached: u.cached,
          contextUsed: u.contextUsed,
          model,
          ...(rawModel ? { display: rawModel } : {}),
          engine: (m.engine as LedgerEngineId) || fallbackEngine,
          questionTs: question?.createdAt,
          questionId: question?.id,
          questions: question ? 1 : 0,
          // 值已过累计口径修复（见 `claude/cumulativeUsageRepair`）：台账读侧据此
          // 跳过二次差分（否则增量会被当成累计再差一次）。
          ...(m.usageRepaired ? { usageRepaired: true as const } : {}),
          ...(byModel ? { byModel } : {}),
          outputDurationMs: m.outputDurationMs,
          // 派生模型流生成时长随行带出（= turn_end.subagentDurationMs 原值）：undo/删除
          // 沉淀台账后 LLM 耗时的派生流段不丢，存量回算的 accounted 也由此求和。
          // 纯数据列 —— 不进 merge 键/内容指纹（否则历史副本双计）。
          ...(m.subagentDurationMs !== undefined && m.subagentDurationMs > 0
            ? { genMs: Math.max(0, m.subagentDurationMs) }
            : {}),
        },
      ];
    });
  }

  /** 会话的**权威来源行**（幻影检查点行判据的比对基）：消息文件 `turn_end` ∪
   *  回退台账 ∪ 删除台账。
   *
   *  **必须含回退/删除台账**（不只是消息文件）：否则用户日后 undo 或删除该会话时，
   *  真实行沉降到回退/删除台账、消息文件证据消失，幻影行会死灰复燃重新入统
   *  （见 `usage/phantomCheckpointRows` 的判据注释）。检查点台账自身**不**入集 ——
   *  它是被检验的一方，拿它当自己的比对基等于自证。
   *
   *  惰性构建（仅该会话有检查点条目时才调），且只在两处消费点各建一次。 */
  private authoritativeRowsFor(sessionId: string): AuthoritativeRow[] {
    const out: AuthoritativeRow[] = [];
    const push = (r: {
      turnId?: number;
      input?: number;
      output?: number;
      cached?: number;
      calls?: number;
      contextUsed?: number;
    }): void => {
      out.push({
        turnId: r.turnId,
        input: r.input ?? 0,
        output: r.output ?? 0,
        cached: r.cached ?? 0,
        calls: r.calls ?? 0,
        contextUsed: r.contextUsed,
      });
    };
    try {
      const meta = this.sessions.get(sessionId)?.meta;
      for (const r of this.usageRows(sessionId, meta?.modelId, meta?.engine)) push(r);
    } catch {
      // 消息库读取失败：退回「只有台账证据」——判据自然不命中，只影响存量排除，
      // 不影响主统计（宁可少排不可误排）。
    }
    for (const ledger of [this.usageRollbackLedger, this.usageLedger]) {
      for (const e of ledger.entries()) {
        if (e.sessionId !== sessionId) continue;
        // 台账行是冻结值，与 usageStats 同口径先做 claude 累计还原（不还原的话
        // 权威行的值与被检行不同源，判据会失配）。
        for (const r of this.repairLedgerRows(sessionId, e.engine, e.rows)) push(r);
      }
    }
    return out;
  }

  /** 台账里的 claude 累计行 → 逐回合增量（单点，读侧与写侧共用）。
   *
   *  检查点 / 回退台账记的是**回合中途的累计快照**，正确基线是前驱回合的累计值
   *  （常在消息文件里），故必须与消息行**同链**差分 —— 台账单独处理会把整个
   *  会话历史重复计一遍（实测 +8.6 亿）。基线取自消息行的 `usageCumulative`
   *  留档（见 `claude/cumulativeUsageRepair` 的 `baselineSnapshots`）。
   *  非 claude / 非累计行原样返回。 */
  private repairLedgerRows(sessionId: string, engine: LedgerEngineId, rows: readonly UsageRow[]): UsageRow[] {
    if (engine !== 'claude' || !rows.some((r) => r.byModel?.length && !r.usageRepaired)) return rows as UsageRow[];
    try {
      // 链 = 消息行的**原始累计快照**（`baselineSnapshots`）∪ 本批未修复台账行。
      // 台账行必须与消息行同链：检查点/回退行记的是回合中途的累计快照，其正确
      // 基线是**同一条累计流的前驱回合**，而前驱常常只存在于消息文件里（回合正常
      // 收尾）。反向同理 —— 被 undo 截断的回合只存在于台账里，消息行的差分也
      // 需要它。会话已删（消息文件不存在）时链自然只剩台账行自身（删除台账是
      // 全量沉淀，自成完整链）。
      // 基线必须带「继承/自有」标记（`sessionCreatedAt`）：fork 子的自有回合紧跟
      // 继承回合（实测 efd856bf 继承 1–20 / 自有 21–32），拿父会话的累计值当基线
      // 会把自有回合的独立计数夹成 0 —— 与消息链同一处判据（见
      // `claude/cumulativeUsageRepair` 的 `diffLedgerRows`）。
      const chain = [
        ...baselineSnapshots(this.messageStore.get(sessionId), this.sessions.get(sessionId)?.meta.createdAt),
      ];
      for (const r of rows) {
        if (r.byModel?.length && !r.usageRepaired && r.turnId !== undefined) {
          chain.push(cumulativeRowView(r.turnId, r.input, r.output, r.byModel));
        }
      }
      if (!chain.length) return rows as UsageRow[];
      return diffLedgerRows(rows, chain) as UsageRow[];
    } catch {
      return rows as UsageRow[];
    }
  }

  /** 缓存条目的**内容新鲜度**（行命中与「缓存的 mtimeMs 是否可信」共用同一判据）：
   *  - 驻留：条目必须由**本代**（本进程）算出，且 `r<rev>` 与当前内容戳一致。
   *    只看 `stamp === r<rev>` 不够 —— rev 是进程内计数器，重启后从 0 起算，
   *    上一进程的 `r0` 会与新进程刚加载时的 `r0` 撞上 → 旧行被当新行返回
   *    （见 `usageRowCacheGen`）。
   *  - 未驻留：磁盘戳 `m<mtime>:<size>` 一致 —— 它是**内容戳**而非计数器，跨进程
   *    仍然有效，故重启后冷会话照旧直接命中（不必重算）。
   *  旧版文件（无 `gen`）一律按跨代处理：宁可重算一次，绝不返回旧行。 */
  private usageRowCacheFresh(
    sessionId: string,
    hit: { resident?: boolean; gen?: string; stamp?: string; diskStamp?: string },
  ): boolean {
    if (this.messageStore.isResident(sessionId)) {
      return (
        hit.resident === true &&
        hit.gen === this.usageRowCacheGen &&
        hit.stamp !== undefined &&
        hit.stamp === this.messageStore.stamp(sessionId)
      );
    }
    return hit.diskStamp !== undefined && hit.diskStamp === this.messageStore.diskStamp(sessionId);
  }

  private usageRows(
    sessionId: string,
    fallbackModel?: string,
    fallbackEngine?: LedgerEngineId,
    /** 本会话创建时刻（继承行判据）。**删除路径必须显式传入**：该路径已先执行
     *  `this.sessions.delete(sessionId)`，回读恒为 undefined → `isInheritedTurnEnd`
     *  对每行都返回 false，继承行过滤静默失效并沉淀进全局台账（实测 46 条目 /
     *  770 行 / 5.37e9 token 与存活会话逐指纹重复）。其余调用点缺省回读 meta。 */
    sessionCreatedAt?: number,
  ): UsageRow[] {
    // 缓存键按驻留态分别取用（**绝不在此调用会触发加载的 revOf** —— 一次缓存
    // 比对把整份历史 JSON.parse 进堆并永久常驻，正是 2026-09-29 主进程 OOM 的成因）：
    //  - 驻留：内存权威，键 = r<rev>（rev 经 revFloor 保单调）**且必须本代算出**；
    //  - 未驻留：磁盘快照完整（淘汰必先快照），键 = m<mtime>:<size>。
    // 冷态必须比对**写入时记录的磁盘戳**：只比当前驻留态戳的话，冷会话每次判 miss
    // 并重新加载，加载又挤掉别人 → 形成「每次查询全量重解析」的抖动（用量面板
    // 跨多会话聚合时尤甚）。磁盘戳未变 ⇒ 快照未变 ⇒ 缓存行仍然有效。
    const hit = this.usageRowCache.get(sessionId);
    if (
      hit &&
      this.usageRowCacheFresh(sessionId, hit) &&
      hit.fallbackModel === fallbackModel &&
      hit.fallbackEngine === fallbackEngine &&
      hit.sessionCreatedAt === sessionCreatedAt
    ) {
      return hit.rows;
    }
    let rows: UsageRow[] = [];
    try {
      rows = SessionManager.extractUsageRows(
        this.messageStore.get(sessionId),
        fallbackModel,
        0,
        fallbackEngine,
        sessionCreatedAt ?? this.sessions.get(sessionId)?.meta.createdAt,
      );
    } catch {
      rows = [];
    }
    this.usageRowCache.set(sessionId, {
      // 驻留态：内存墙钟（快照有滞后）；冷态：磁盘 mtime（与 stamp 同源，保证
      // 下次 warmup 能命中而不是恒 miss）。
      mtimeMs: this.messageStore.mutatedAtOfIfResident(sessionId) ?? this.diskMtimeMs(sessionId),
      // 本代号随条目落盘：跨代（重启后）的 r<rev> 不可比，见 `usageRowCacheFresh`。
      gen: this.usageRowCacheGen,
      stamp: this.messageStore.stamp(sessionId),
      // 同时记磁盘戳：冷态查询据此直接命中，不必把会话重新拉进内存。
      diskStamp: this.messageStore.diskStamp(sessionId),
      resident: this.messageStore.isResident(sessionId),
      fallbackModel,
      fallbackEngine,
      sessionCreatedAt,
      rows,
    });
    this.schedulePersistUsageRowCache();
    return rows;
  }

  /** Kill every child process — called on app quit (anti-orphan). */
  async disposeAll(): Promise<void> {
    if (this.idleAdapterSweep) {
      clearInterval(this.idleAdapterSweep);
      this.idleAdapterSweep = null;
    }
    if (this.usageCheckpointSweep) {
      clearInterval(this.usageCheckpointSweep);
      this.usageCheckpointSweep = null;
    }
    if (this.warmupUsageRowCacheTimer) {
      clearTimeout(this.warmupUsageRowCacheTimer);
      this.warmupUsageRowCacheTimer = null;
    }
    this.turnRetries.clear();
    this.retryPromptMarkers.clear();
    this.turnError.clear();
    this.handoverReceipts.clear(); // 交接瞬时回执：进程级出口一并清（不落盘）
    // 优雅退出冲账：适配器树杀之前抓所有在途回合快照入兜底台账（append 进
    // writeChain，由下方 flush 落盘 —— prod 路径 before-quit 会 await 本方法）。
    for (const [sessionId, inflight] of this.inFlightTurn) {
      const snap = this.sessions.get(sessionId)?.adapter?.snapshotInFlightUsage?.();
      if (!snap || snap.inputTokens + snap.outputTokens + snap.cachedInputTokens === 0) continue;
      // 分账必须一并带上（`snap.byModel`）：否则退出冲账这条**同 turnId 覆盖式**写入
      // 会把周期 sweep 已落盘的带分账行整行冲掉（`mergeUsageRows` 同键取新值），
      // 在途多模型回合（主线程 + 子代理）在退出路径上退化成「整笔归主模型」。
      const row = this.checkpointRow(inflight.turnId, inflight.model, snap.apiCalls || 1, snap.inputTokens, snap.outputTokens, snap.cachedInputTokens, snap.contextUsed, Date.now(), inflight.engine, snap.byModel, snap.durationMs, snap.toolCalls);
      void this.usageCheckpointLedger.append(sessionId, inflight.engine, [row], { merge: true });
    }
    this.inFlightTurn.clear();
    // 进程退出：各会话后台任务台账连同节流定时器一并丢弃（定时器已 unref，
    // 这里只是让退出路径不留悬挂引用）。
    for (const s of this.sessions.values()) {
      s.bgTasks?.dispose();
      s.bgTasks = undefined;
    }
    this.turnClock.clearAll();
    // 合批队列尾部事件直接冲刷；防抖元数据改为强制落盘。
    this.flushBatch();
    if (this.persistMetasTimer) {
      clearTimeout(this.persistMetasTimer);
      this.persistMetasTimer = null;
    }
    const live = [...this.sessions.values()].filter((s) => s.adapter).length;
    log.info('session', 'disposeAll: killing engine processes', { live, total: this.sessions.size });
    // 退出前先把各适配器携带的未入账用量冲进兜底台账 —— dispose 之后携带池随
    // 对象消失，这是**最后一道**冲账口（此后写盘 flush 才把台账落稳）。
    for (const sessionId of this.sessions.keys()) this.flushBackgroundUsage(sessionId);
    const results = await Promise.allSettled([...this.sessions.values()].map((s) => s.adapter?.dispose()));
    const failed = results.filter((r) => r.status === 'rejected');
    if (failed.length) log.warn('session', 'disposeAll: some engines failed to dispose', { failed: failed.length });
    // 等消息库（journal 冲刷 + 写链）、两份用量台账与 sessions.json 全部写盘完成，
    // 避免退出丢尾部数据。
    await this.messageStore.flushAll();
    await this.usageLedger.flush();
    await this.usageRollbackLedger.flush();
    await this.usageCheckpointLedger.flush();
    await this.persistUsageRowCacheNow();
    await this.persistMetasNow();
  }

  // ---------------------------------------------------------------- private

  private async buildAdapter(meta: SessionMeta, resumeSessionId?: string, startupFacts?: MessageStartupFacts): Promise<EngineAdapter> {
    const settings = this.settings.get();
    // 引擎级系统提示词（设置-引擎-新会话默认）：claude/omp 走 --append-system-prompt、
    // codex 合并进 developer_instructions；kimi/opencode 无真注入面 → 已随 create()
    // 拼进 contextSeed（buildInitialContextSeed），这里不重复。读当前 settings 而非
    // 建会快照 — 会话懒唤醒/重启时新设置自然生效。
    const engineSysPrompt = settings.engineDefaults?.[meta.engine]?.systemPrompt;
    // browser use 工具服务：flag + provider 双门（flag 关掉后新会话即不注册 MCP）。
    const browserTools = settings.browserUse.enabled ? this.browserTools : undefined;
    // computer use 工具服务：同双门；与 browser 独立/可同时开启，引擎侧并列注入。
    const computerTools = settings.computerUse ? this.computerTools : undefined;
    // 视觉 MCP 工具服务：三门（settings.vision.enabled + 引擎在 targets 名单且
    // 模型名单非空 + provider）—— 空名单 = 不生效（不选就是没有），既不挂载 MCP 也不自动转写。
    const visionTools =
      settings.vision.enabled && settings.vision.targets.some((t) => t.engine === meta.engine && t.models.length > 0)
        ? this.visionTools
        : undefined;
    // ACP（kimi/omp）mcpServers：各 provider 输出并列 concat；全空保持
    // undefined（等于注入前行为，适配器对 undefined/[] 语义可能不同）。
    const acpMcpServers = [
      ...(browserTools?.acpMcpServers(meta.id) ?? []),
      ...(computerTools?.acpMcpServers(meta.id) ?? []),
      ...(visionTools?.acpMcpServers(meta.id) ?? []),
    ];
    // 统一扩展管理：MCP 注册表按引擎启用位投影（settings.mcpManager flag 关闭
    // 即回到注入前行为）；注册表源与内置 browser/computer 源在投影层 concat。
    const mcpEntries = settings.mcpManager ? settings.mcpServers : [];
    // cwd 绑死会话存储的引擎（dsh/omp/opencode，名单见 sessionCwdBinding）：
    // engineSessionCwd 与当前 cwd 失配 = 会话刚被合流回源/迁移换目录，resume
    // 必败（dsh session/conflict 永久卡死、omp/opencode 按 cwd 分目录找不到）
    // ——跳过 resume 直接新建，历史由 contextSeed 重播兜底。
    const effectiveResumeSessionId = cwdBoundResumeBlocked(meta, resumeSessionId) ? undefined : resumeSessionId;
    const quietResumeFallback = effectiveResumeSessionId
      ? !(startupFacts ?? await this.messageStore.readStartupFactsAsync(meta.id, () => false)).hasHistory
      : undefined;
    // 多根工作区的其余根目录（提示注入只解决「认知」，有访问控制的
    // 引擎还需原生硬放行）。以会话级 workspaceRoots 快照为准 —— 会话
    // 可单独增删目录，不能反查工作区实体；热重启后立即按新集合生效。
    const sessionRoots = this.effectiveWorkspaceRoots(meta);
    const extraRoots = sessionRoots.filter((f) => !isSameWorkspacePath(f, meta.cwd));
    if (meta.engine === 'kimi') {
      // 不设 KIMI_CODE_HOME → kimi 直接用用户自己的 ~/.kimi-code 配置。
      // 多根工作区：kimi 无原生多根通道 — 仅靠 contextSeed 提示注入，
      // 好在 kimi 的文件工具允许绝对路径访问工作区外目录。
      const kimiOpts = {
        cwd: meta.cwd,
        modelId: meta.modelId,
        permissionMode: meta.permissionMode,
        planMode: meta.planMode,
        resumeSessionId,
        quietResumeFallback,
        // 赛马角色会话无人值守：自动批准权限请求，防死锁（对齐 claude unattended）。
        unattended: this.policyOf(meta).unattended,
        // 回合活性看门狗分钟数（0 = 关，全引擎统一设置）。
        turnTimeoutMin: settings.engineTurnTimeoutMin,
      };
      const sink = (event: EngineEvent): void => this.onEngineEvent(meta.id, event);
      // kimi 只有一个通道：KAP（kimi web REST+WS，goal/steer/fork/真实 usage 全原生）。
      // 原 ACP 兜底通道已废弃删除 —— 两条通道背后是两代引擎、会话存储不互通，
      // 跨通道 resume 必丢上下文，且 ACP 的能力面是 KAP 的真子集。
      // KAP 起不来 = 会话起不来：**显式抛错**（不再静默降级），由
      // startRuntimeInner 的 catch 收尾成会话级 error，用户可见可自救。
      await this.kapHost.ensure();
      // KAP 通道无 MCP 接线面（REST /sessions schema 未验证）→ 降级记录。
      browserTools?.logDegraded('kimi');
      computerTools?.logDegraded('kimi');
      visionTools?.logDegraded('kimi');
      this.logRegistryDegraded('kimi', mcpEntries);
      return new KimiKapAdapter({ ...kimiOpts, host: this.kapHost }, sink);
    }
    if (meta.engine === 'codex') {
      // 不加任何模型侧 `-c` 覆盖，codex 完全按用户 ~/.codex 配置/登录直连。
      let availableModels: string[] = [];
      const codexCfg = readCodexConfig();
      // 模型候选 = model_catalog_json 目录（slug 即 model 参数），无目录
      // 时退回配置默认模型；配置默认模型不在目录里时也补进候选。
      const catalog = codexCfg.catalogModels ?? [];
      if (catalog.length) availableModels = catalog.map((m) => m.slug);
      else if (codexCfg.model) availableModels = [codexCfg.model];
      if (codexCfg.model && !availableModels.includes(codexCfg.model)) availableModels.unshift(codexCfg.model);
      // 未显式选模型时加载 ~/.codex/config.toml 的默认 model —
      // UI 与实际生效模型一致，且下发值等于 codex 自身默认，不改变行为。
      const configuredModelId = meta.modelId || codexCfg.model || '';
      const codexModelInputModalities = codexCfg.catalogModels?.find((m) => m.slug === configuredModelId)?.inputModalities;
      // codexConfigArgs 真实注入 browser/computer MCP → 会话 system prompt 注入
      // 工具使用提示（-c developer_instructions=，AGENTS.md 独立通道不受影响）。
      const toolHint = mcpInjectedToolHint({
        browser: !!browserTools,
        computer: !!computerTools,
        vision: !!visionTools,
      });
      // MCP 注入面（browser/computer/注册表）存在时追加 catalog 补丁：codex 0.146+
      // 默认 tool_search 延迟发现 MCP 工具，三方代理/模型链路不兼容；
      // supports_search_tool=false 让 core 改走 Direct 前置暴露（见 directExposureCatalog）。
      const mcpOverrideArgs = [
        ...(browserTools?.codexConfigArgs(meta.id) ?? []),
        ...(computerTools?.codexConfigArgs(meta.id) ?? []),
        ...(visionTools?.codexConfigArgs(meta.id) ?? []),
        // MCP 注册表 codex 启用项（长度超限显式报错降级，见 registryCodexArgsSafe）。
        ...this.registryCodexArgsSafe(mcpEntries),
      ];
      browserTools?.prewarm?.();
      return new CodexAdapter(
        {
          cwd: meta.cwd,
          modelId: configuredModelId,
          permissionMode: meta.permissionMode,
          planMode: meta.planMode,
          resumeThreadId: resumeSessionId,
          quietResumeFallback,
          // 惰性分叉（sidechat/分支）：本进程首启时执行 thread/fork —— fork 出的线程
          // 其 rollout writer 归执行进程，必须由分支自己建（见 CodexAdapter.forkSource）。
          // 与 resumeThreadId 互斥（分支此刻无 engineSessionId）。
          forkFromThreadId: resumeSessionId ? undefined : meta.forkPendingFromId,
          forkFromLastTurnId: resumeSessionId ? undefined : meta.forkPendingLastTurnId,
          // 赛马角色会话无人值守（对齐 claude unattended）。
          unattended: this.policyOf(meta).unattended,
          configOverrideArgs: [
            ...mcpOverrideArgs,
            ...(mcpOverrideArgs.length ? codexDirectCatalogArgs(codexCfg, app.getPath('userData')) : []),
            ...codexDeveloperInstructionsArgs(codexCfg, mergeSystemPrompt(engineSysPrompt, toolHint) ?? ''),
              ...this.codexSubagentOverrideArgs(meta),

          ],
          // 其余根目录并入 workspace-write 沙盒可写根（codex 是唯一有
          // OS 沙盒会硬拦写的引擎）。
          extraWritableRoots: extraRoots,
          availableModels,
          // 角色 → 配置模型（供卡面在引擎未自报模型时按角色收敛推断 + 漂移对账）。
          subagentRoleModels: Object.fromEntries(
            this.resolveSubagentDefs(meta).filter((d) => d.model).map((d) => [d.slug, d.model as string]),
          ),
          modelInputModalities: codexModelInputModalities,
          // 回合活性看门狗分钟数（0 = 关，全引擎统一设置）。
          turnTimeoutMin: settings.engineTurnTimeoutMin,
        },
        (event: EngineEvent) => this.onEngineEvent(meta.id, event),
      );
    }
    if (meta.engine === 'opencode') {
      // 共享单例 serve（按 x-opencode-directory 头路由多目录）；
      // 模型/凭据完全委托 opencode 自身配置。
      // opencode 为共享 server 进程：无 per-session MCP 注入面（全局配置只读
      // 政策不改写）→ 浏览器/桌面工具对该引擎降级关闭。
      browserTools?.logDegraded('opencode');
      computerTools?.logDegraded('opencode');
      visionTools?.logDegraded('opencode');
      return new OpencodeAdapter(
        {
          cwd: meta.cwd,
          modelId: meta.modelId,
          permissionMode: meta.permissionMode,
          planMode: meta.planMode,
          resumeSessionId: effectiveResumeSessionId,
          quietResumeFallback,
          // 赛马角色会话无人值守（对齐 claude unattended）。
          unattended: this.policyOf(meta).unattended,
          // 回合活性看门狗分钟数（0 = 关，全引擎统一设置）。
          turnTimeoutMin: settings.engineTurnTimeoutMin,
          // opencode 引擎侧无多根概念 — 其余根目录经会话级
          // external_directory 规则预放行，免逐次弹权限卡。
          extraDirs: extraRoots,
            // opencode 为共享 server，角色配置经 OPENCODE_CONFIG_CONTENT 全局注入；
            // 指纹变化由 SessionManager 在该引擎全部空闲时重启 server 生效
            //（host 内不再自动硬杀，避免打断在途回合）。
            subagentConfig: this.opencodeSubagentConfig(),

        },
        this.opencodeHost,
        this.opencodeHub,
        (event: EngineEvent) => this.onEngineEvent(meta.id, event),
      );
    }
    if (meta.engine === 'dsh') {
      // 共享单例 `dsh web`（host 级单进程多会话，懒启动 ensure 驱动）；
      // 模型/凭据完全委托 DSH 自身配置。dsh 的**官方 web 接口无 per-session
      // MCP 注入面**（唯一的 MCP 通道是 ACP 的 newSession.mcpServers 与 profile
      // 里的全局 mcp-client 插件，均非本程序可用的 per-session 通道）→
      // 浏览器/桌面/视觉工具对该引擎降级关闭。dsh 上游提供官方接口后再接。
      browserTools?.logDegraded('dsh');
      computerTools?.logDegraded('dsh');
      visionTools?.logDegraded('dsh');
      // dsh 专用解析输入（CLI 路径/源码树）随会话构建注入 —— 设置变更后
      // 下次 ensure 按 inputKey 自动换代重启共享 server（host 内建逻辑）。
      await this.dshHost.ensure({ cliPath: settings.dshCliPath, sourceDir: settings.dshSourceDir });
      return new DshAdapter(
        {
          cwd: meta.cwd,
          // cyberslots 会话 id 预分配为 DSH sessionId（新建/重启续接同一路径）。
          sessionId: meta.id,
          modelId: meta.modelId,
          effort: meta.effort,
          permissionMode: meta.permissionMode,
          // dsh agent preset：meta → 适配器的唯一通路（漏了适配器永远拿不到值）。
          // meta 缺省时留 undefined，由适配器不带该字段请求 → dsh 侧默认兜底。
          agentPreset: meta.agentPreset,
          // 初始 Plan 态：新建/恢复时若 meta 为 true，适配器 start() 发 `/plan`
          // 把引擎侧拉进计划态（漏传则 UI 显示 plan、模型实际不在计划态）。
          planMode: meta.planMode,
          resumeSessionId: effectiveResumeSessionId,
          quietResumeFallback,
          // 赛马角色会话无人值守（对齐 claude unattended）。
          unattended: this.policyOf(meta).unattended,
          // 回合活性看门狗分钟数（0 = 关，全引擎统一设置）。
          turnTimeoutMin: settings.engineTurnTimeoutMin,
        },
        this.dshHost,
        (event: EngineEvent) => this.onEngineEvent(meta.id, event),
        this.dshCatalog,
      );
    }
    if (meta.engine === 'pi') {
      // 常驻 `pi --mode rpc` 子进程（严格 LF JSONL；无握手帧）。模型/凭据完全委托
      // Pi 自身（`~/.pi/agent`，本程序只读不写）；会话文件落**本程序** userData
      // （`--session-dir`），不污染用户终端里的 pi 会话。
      //
      // MCP：Pi 1.4.0 有原生 MCP（@earendil-works/pi-mcp + codemode），配置面是用户
      // 全局 `~/.pi/agent/mcp.json` 或项目 `.pi/mcp.json`（需 project trust，且会在
      // 用户仓库落文件）——两条都越过「不写用户领地」。故走**官方扩展 API**
      // `pi.registerMcpServer`（per-session、不保存），扩展文件由适配器生成并用
      // `--extension` 加载；**不注入任何审批扩展**（Pi 核心没有权限面）。
      const toolHint = mcpInjectedToolHint({
        browser: !!browserTools,
        computer: !!computerTools,
        vision: !!visionTools,
      });
      const builtinMcp = [
        ...(browserTools?.acpMcpServers(meta.id) ?? []),
        ...(computerTools?.acpMcpServers(meta.id) ?? []),
        ...(visionTools?.acpMcpServers(meta.id) ?? []),
      ].flatMap((server) => {
        const config = piMcpConfigFromAcp(server);
        if (!config) {
          // SSE / 畸形条目：逐条跳过并留痕（不猜传输，猜错 = 工具静默不可用）。
          log.warn('extension.mcp', 'mcp server has unsupported transport for pi, skipped', {
            sessionId: meta.id,
            name: server.name,
          });
          return [];
        }
        return [{ name: server.name, config }];
      });
      const mcpServers = mergePiMcpServers(builtinMcp, piMcpServersFromRegistry(mcpEntries));
      browserTools?.prewarm?.();
      return new PiAdapter(
        {
          cwd: meta.cwd,
          modelId: meta.modelId,
          effort: meta.effort,
          permissionMode: meta.permissionMode,
          planMode: meta.planMode,
          // resume 主锚 = **会话文件绝对路径**（适配器 get_state 取得）：换 cwd 后
          // 路径仍可打开，但会话内工具会按文件头里的旧 cwd 运行 —— 故 pi 登记为
          // cwd 绑定引擎（`CWD_BOUND_SESSION_ENGINES`），换目录时由上层跳过 resume
          // 并改走 contextSeed 重播。
          resumeSessionId: effectiveResumeSessionId,
          // 惰性分叉：分支首启 `--fork <源会话路径>` 建新会话，源进程不被切走。
          forkFromSessionPath: effectiveResumeSessionId ? undefined : meta.forkPendingFromId,
          quietResumeFallback,
          // 真注入面（`--append-system-prompt`）—— 故 `CONTEXT_SEED_SYSTEM_PROMPT_ENGINES`
          // 不收 pi（收了会双份重复）。
          systemPrompt: mergeSystemPrompt(engineSysPrompt, toolHint),
          sessionDir: piSessionsDir(this.userDataDir),
          cliPath: settings.piCliPath || undefined,
          extensionDir: join(this.userDataDir, 'pi-extensions'),
          mcpServers: mcpServers.length ? mcpServers : undefined,
          // Pi 无审批面：该值不改变适配器行为（保留统一构造签名）。
          unattended: this.policyOf(meta).unattended,
          turnTimeoutMin: settings.engineTurnTimeoutMin,
        },
        (event: EngineEvent) => this.onEngineEvent(meta.id, event),
      );
    }
    if (meta.engine === 'omp') {
      // 「Oh My Pi」= oh-my-pi 的唯一接入形态（`omp --mode rpc-ui`）：独立进程、
      // 独立会话（CS 消息库按 sessionId 键控）。MCP 不走 ACP 的 `mcpServers` 字段
      //（RPC 面没有它）→ 走 **host tools 桥**：用**同一份** server 规格来源（内置
      // browser/computer/vision 的 acpMcpServers + 注册表 registryAcpServers）交给
      // 适配器，由它在进程内 listTools → `set_host_tools` 注册 →
      // `host_tool_call/update/result/cancel` 直连。
      const hostMcpServers: HostMcpServerSpec[] = [
        ...acpMcpServers,
        ...registryAcpServers(mcpEntries, 'omp'),
      ].flatMap((server) => {
        const spec = this.acpServerToHostSpec(server);
        if (!spec) {
          // ACP 独有的 `type:'acp'` 传输（本程序不产）：**显式跳过并留痕**，
          // 绝不猜成 http（猜错 = 桥静默连不上，用户以为 MCP 已挂）。
          log.warn('extension.mcp', 'mcp server has unsupported transport for omp host tools, skipped', {
            sessionId: meta.id,
            name: server.name,
          });
        }
        return spec ? [spec] : [];
      });
      const toolHint = mcpInjectedToolHint({
        browser: !!browserTools,
        computer: !!computerTools,
        vision: !!visionTools,
      });
      browserTools?.prewarm?.();
      return new OmpAdapter(
        {
          cwd: meta.cwd,
          modelId: meta.modelId,
          permissionMode: meta.permissionMode,
          // resume 主锚 = **会话文件绝对路径**：适配器自持的路径原样续接；原生交接
          // （换引擎 fork）给的是 codec 产出的引擎会话 **id** → 先解回它的会话文件路径
          // （见 resumeTarget 头注释），否则 `--session` 缺席、历史在 `nativeish`
          // 已跳过 contextSeed 的情况下**静默丢失**。
          resumeSessionId: resolveOmpResumeTarget(meta.cwd, effectiveResumeSessionId),
          // 真注入面（`--append-system-prompt`）—— 故 `CONTEXT_SEED_SYSTEM_PROMPT_ENGINES`
          // 不收 omp（收了会双份重复）。
          systemPrompt: mergeSystemPrompt(engineSysPrompt, toolHint),
          // 其余工作区根走 omp 原生 multi-root（spawn 级 `--add-dir`，与旧 omp 同）。
          extraDirs: extraRoots,
          // 赛马角色会话无人值守（审批/提问自动应答，对齐 claude/旧 omp）。
          unattended: this.policyOf(meta).unattended,
          // `--config` overlay：goal 续跑（必需）+ 子代理模型覆盖（T2）—— 见该方法注释。
          configFiles: this.ompConfigFiles(meta),
          hostMcpServers: hostMcpServers.length ? hostMcpServers : undefined,
          // 回合活性看门狗分钟数（0 = 关，全引擎统一设置）。
          turnTimeoutMin: settings.engineTurnTimeoutMin,
        },
        (event: EngineEvent) => this.onEngineEvent(meta.id, event),
      );
    }
    if (meta.engine === 'antigravity') {
      // headless `agy -p --output-format stream-json`，每回合一个进程。
      // agy 无已知 MCP 配置面（文档未捕获）→ 浏览器/桌面工具降级关闭。
      browserTools?.logDegraded('antigravity');
      computerTools?.logDegraded('antigravity');
      visionTools?.logDegraded('antigravity');
      // 账号切换由 agyAccounts 覆写 keyring 完成，本适配器无需感知——
      // 下一个 prompt 进程自然以新账号启动（实时读 keyring）。
      return new AntigravityAdapter(
        {
          cwd: meta.cwd,
          // 未显式选模型时回落设置里的 agy 默认模型（仍为空则适配器用内置默认）。
          // 读当前 settings 而非建会时快照 — 改默认后懒唤醒/重启自然生效。
          modelId: meta.modelId || settings.antigravityDefaultModel || '',
          permissionMode: meta.permissionMode,
          planMode: meta.planMode,
          resumeSessionId,
          // 工作态会话：把项目根传给适配器，首个 prompt 注入工作目录上下文
          // （headless agent 不把进程 cwd 当「工作区」自述，不告知就说“未设置工作区”）。
          quietResumeFallback,
          workDir: meta.chatMode === 'work' ? meta.cwd : undefined,
        },
        (event: EngineEvent) => this.onEngineEvent(meta.id, event),
      );
    }
    if (meta.engine === 'claude') {
      // 常驻 `claude -p --input-format stream-json --output-format stream-json`
      // 子进程（双向 stream-json）。模型/凭据完全委托 claude 自身
      // （OAuth token / ANTHROPIC_API_KEY）。多根工作区的其余
      // 根目录经 --add-dir 放行（首个根是进程 cwd）。
      // claudeMergedMcpConfigPath 真实注入 browser/computer MCP → 会话 system
      // prompt 注入工具使用提示（--append-system-prompt，追加不覆盖默认 system）。
      const toolHint = mcpInjectedToolHint({
        browser: !!browserTools,
        computer: !!computerTools,
        vision: !!visionTools,
      });
      // 物化合并 mcp 配置（path + server 名列表；名列表只作 'engine spawned' 日志字段）。
      const claudeMcp = this.claudeMergedMcpConfigPath(meta.id, browserTools, computerTools, visionTools, mcpEntries);
      browserTools?.prewarm?.();
      return new ClaudeAdapter(
        {
          cwd: meta.cwd,
          modelId: meta.modelId,
          permissionMode: meta.permissionMode,
          planMode: meta.planMode,
          resumeSessionId,
          quietResumeFallback,
          extraDirs: extraRoots,
          // 赛马角色会话（meta.raceId）无人值守：自动放行权限/计划审批，防死锁。
          unattended: this.policyOf(meta).unattended,
            // 子代理角色（全局会话覆盖后的最终态）；空数组/undefined = 完全不下发。
            subagentRoles: this.resolveSubagentDefs(meta),
            // 引擎内置代理的引擎侧开关（进程级 env；空 = 照引擎原样，不注入任何变量）。
            builtinAgentSwitches: this.settings.get().builtinAgentSwitches,
            builtinAgentTakeovers: this.settings.get().builtinAgentTakeovers,
            skillProposals: this.settings.get().claudeSkillProposals === true,
          // claude 原生分叉：首个 prompt 以 --fork-session 从此父 id 分支。
          forkFromSessionId: meta.forkPendingFromId,
          // 额外 MCP 服务器配置（可选；~/.claude MCP 仍自动加载）。browser/computer
          // use 任一开时改为注入「用户配置 + 各受管工具 server」的三方合并文件
          // （--mcp-config 只收一个文件；按会话物化，sessionId 烘进文件名防共享覆写）。
          mcpConfigPath: claudeMcp.path,
          mcpServerNames: claudeMcp.serverNames,
          systemPrompt: mergeSystemPrompt(engineSysPrompt, toolHint),
          // 自定义启动命令/路径（空 = 自动探测）— 支持完整路径或 PATH 命令名（如 cc）。
          cliEntry: settings.claudeCliPath || undefined,
          // 回合活性看门狗分钟数（0 = 关）——读当前 settings，新会话/懒唤醒自然生效。
          turnTimeoutMin: settings.engineTurnTimeoutMin,
        },
        (event: EngineEvent) => this.onEngineEvent(meta.id, event),
      );
    }
    throw new Error(L(`未知引擎: ${meta.engine}`, `Unknown engine: ${meta.engine}`));
  }

  /** claude --mcp-config 只收一个文件：N 源 key 级合并后按会话物化 ——
   *  ① 用户 claudeMcpConfig 遗留文件（只读保留，不自动迁移/下线）；
   *  ② browser/computer 内置工具服务（各自文件已含 ① 的合并结果，深比较去重）；
   *  ②' 视觉 MCP 内置工具服务（同 browser/computer 机制）；
   *  ③ MCP 注册表 claude 启用项（settings.mcpServers，mcpManager flag 门控）。
   *  同名 server 命名空间前缀防冲突（mergeMcpServerMaps：先源优先，后源改名
   *  origin__name 并记 warn）。三源全空 = 原样透传用户配置路径（注入前行为）。
   *  按会话物化：sessionId 烘进文件名，防共享覆写。
   *  返回值附带合并 mcpServers 的 key 列表（'engine spawned' 日志结构化字段用，
   *  免适配器回读临时文件）；透传用户配置时 serverNames=undefined（内容未知）。 */
  private claudeMergedMcpConfigPath(
    sessionId: string,
    browserTools: BrowserToolProvider | undefined,
    computerTools: ComputerToolProvider | undefined,
    visionTools: VisionToolProvider | undefined,
    mcpEntries: McpServerEntry[],
  ): { path: string | undefined; serverNames: string[] | undefined } {
    const legacyPath = this.settings.get().claudeMcpConfig || undefined;
    const registryServers = registryClaudeServers(mcpEntries);
    const haveRegistry = Object.keys(registryServers).length > 0;
    if (!browserTools && !computerTools && !visionTools && !haveRegistry) {
      return { path: legacyPath, serverNames: undefined };
    }
    const sources: Array<{ origin: string; servers: Record<string, unknown> }> = [];
    // 无内置 provider 时 ① 需显式读入（有 provider 时其文件已含 ①，去重即可）。
    if (!browserTools && !computerTools && !visionTools && legacyPath) {
      const legacy = readMcpServersFile(legacyPath, sessionId);
      if (legacy) sources.push({ origin: 'user', servers: legacy });
    }
    for (const [origin, provider] of [
      ['browser', browserTools],
      ['computer', computerTools],
      ['vision', visionTools],
    ] as const) {
      if (!provider) continue;
      try {
        const file = provider.claudeMcpConfigPath(sessionId);
        const parsed = JSON.parse(readFileSync(file, 'utf8')) as { mcpServers?: Record<string, unknown> };
        sources.push({ origin, servers: parsed.mcpServers ?? {} });
      } catch (err) {
        log.warn('session', 'tool-provider claude mcp config merge failed', { sessionId, origin }, err);
      }
    }
    if (haveRegistry) sources.push({ origin: 'ext', servers: registryServers });
    const { merged, renames } = mergeMcpServerMaps(sources);
    for (const r of renames) {
      log.warn('extension.mcp', 'mcp server name conflict renamed', { from: r.from, to: r.to, origin: r.origin, sessionId });
    }
    const dir = join(app.getPath('userData'), 'claude-mcp');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `claude-mcp-${sessionId}.json`);
    writeJsonAtomicSync(file, { mcpServers: merged });
    return { path: file, serverNames: Object.keys(merged) };
  }

  /** 注册表 → codex `-c mcp_servers.*` 投影：长度超预算显式报错降级（记 error
   *  后跳过注册表投影，会话创建不受影响；绝不静默截断）。sse 等引擎不支持
   *  的 transport 逐条跳过并记 warn。 */
  private registryCodexArgsSafe(entries: McpServerEntry[]): string[] {
    if (!entries.length) return [];
    try {
      const { args, skipped } = registryCodexArgs(entries);
      for (const s of skipped) {
        log.warn('extension.mcp', 'mcp server skipped for codex', { name: s.name, reason: s.reason });
      }
      return args;
    } catch (err) {
      if (err instanceof McpProjectionError) {
        log.error('extension.mcp', 'registry codex mcp args exceed budget, degraded off', { detail: err.message });
        return [];
      }
      throw err;
    }
  }

  /** 注册表条目在无注入面通道（kimi-KAP）的降级记录 —— 与内置 provider 的
   *  logDegraded 同一语义：降级不是报错，只留痕。 */
  private logRegistryDegraded(engine: EngineId, entries: McpServerEntry[]): void {
    const count = entries.filter((e) => e.engines.kimi).length;
    if (count > 0) {
      log.info('extension.mcp', 'engine MCP surface not wired on this channel, registry MCP servers degraded off', { engine, count });
    }
  }

  /** 注入成功会话的一次性工具使用提示：仅 kimi ACP 使用（0.34.0 无 system
   *  prompt 注入面 —— newSession 不读 system_prompt，profile 无配置通道），
   *  走 contextSeed 拼接兜底；claude/omp/codex 改走 system prompt 注入
   *  （mcpToolHints，见各自 buildAdapter 分支）。仅新会话（无消息历史）
   *  追加；已有 seed（fork/undo 历史重放、多根工作区提示）用 \n\n 拼接不覆盖。
   *  meta 变更由 startRuntimeInner 随后的 persistMetas 随车落盘。 */
  private seedMcpToolHint(
    meta: SessionMeta,
    browserTools: BrowserToolProvider | undefined,
    computerTools: ComputerToolProvider | undefined,
    visionTools: VisionToolProvider | undefined,
  ): void {
    const hint = mcpInjectedToolHint({
      browser: !!browserTools,
      computer: !!computerTools,
      vision: !!visionTools,
    });
    if (!hint) return;
    if (this.getMessages(meta.id).length > 0) return;
    meta.contextSeed = meta.contextSeed ? `${meta.contextSeed}\n\n${hint}` : hint;
  }

  /** 适配器局部回合号 → 会话全局回合号（同一适配器代内 base 恒定、局部号
   *  单调递增 → 全局号单调）。turnId<=0 为「无回合」哨兵
   *  （system / 无回合 error / steer·cron 的 user.echo），原样透传。 */
  private withSessionTurnId(sessionId: string, event: EngineEvent): EngineEvent {
    const raw = (event as { turnId?: number }).turnId;
    if (typeof raw !== 'number' || raw <= 0) return event;
    const base = this.turnIdBase.get(sessionId) ?? 0;
    const mapped = base + raw;
    if (mapped > (this.maxSessionTurnId.get(sessionId) ?? 0)) this.maxSessionTurnId.set(sessionId, mapped);
    // 只在变体本就有 turnId 时到达（raw 取自事件自身）；联合 spread 加不了
    // 成员未声明的属性，这里收窄回 EngineEvent。
    return { ...event, turnId: mapped } as EngineEvent;
  }

  /** LLM 输出流耗时（t/s 分母）跟踪：在 turn.ended 上补 outputDurationMs。
   *  tracker 只累计 text/thinking delta 区间，并在新工具卡 / 新审批 /
   *  plan / usage 边界关闭当前输出段 —— 首 token 等待、工具执行与审批
   *  等待都不会进入分母。 */
  private trackTurnOutputDuration(sessionId: string, event: EngineEvent): EngineEvent {
    let tracker = this.turnOutputDuration.get(sessionId);
    if (!tracker) {
      tracker = new TurnOutputDurationTracker();
      this.turnOutputDuration.set(sessionId, tracker);
    }
    // Handle subagent duration events from opencode v2 before main observe()
    if (event.type === 'usage.subagent-duration') {
      tracker.observeUsageSubagentDuration(event as Extract<EngineEvent, { type: 'usage.subagent-duration' }>);
      return event;
    }
    const enriched = tracker.observe(event);
    if (event.type === 'turn.ended') this.turnOutputDuration.delete(sessionId);
    return enriched;
  }

  private sessionMaxTurnId(sessionId: string, startupFacts: MessageStartupFacts): number {
    let max = maxTurnIdWithFallback(
      startupFacts,
      Math.max(this.maxSessionTurnId.get(sessionId) ?? 0, startupFacts.maxTurnId),
      () => this.getMessages(sessionId),
    );
    // 崩溃检查点与 undo 台账都参与取大，防新回合复用历史行号。
    for (const e of [...this.usageCheckpointLedger.entries(), ...this.usageRollbackLedger.entries()]) {
      if (e.sessionId !== sessionId) continue;
      for (const r of e.rows) if (r.turnId !== undefined && r.turnId > max) max = r.turnId;
    }
    return max;
  }

  // ------------------------------------------------ 在途兜底记账（checkpoint ledger）

  /** 构造兜底台账行。questions 显式 0 —— 聚合侧 `r.questions ?? 1` 会把缺省
   *  当 1 次提问，漏写会虚增提问数（提问口径仍由消息文件统计，台账只补缺）。
   *
   *  `turnId` 允许 `undefined` = **不归属任何回合**的账（引擎已发生但发生在回合之外，
   *  如 opencode v2 后台子代理）。这不是新形态：`UsageRow.turnId` 本就可选
   *  （「旧台账可能缺省」），此时台账 merge 键退化为内容键 `legacy:`（见
   *  `usageLedger.usageRowKey`）。**刻意不借真实回合号** —— 见 `flushBackgroundUsage`。 */
  private checkpointRow(
    turnId: number | undefined,
    model: string,
    calls: number,
    input: number,
    output: number,
    cached: number,
    contextUsed: number | undefined,
    ts = Date.now(),
    engine?: LedgerEngineId,
    /** 按模型分账（多模型回合才有；各段之和 ≡ 上面三个总量参数）。 */
    byModel?: UsageModelSegment[],
    /** 随本批 token 同批入账的派生模型流生成时长（ms）：异步子代理批次才有。
     *  刻意只作数据列 —— 严禁进 merge 键/内容指纹（否则历史副本双计）。 */
    genMs?: number,
    /** 本行内**子会话**工具调用次数（dsh 子代理/workflow 成员补读）。同样只作数据列，
     *  严禁进 merge 键/内容指纹。 */
    toolCalls?: number,
    outputDurationMs?: number,
  ): UsageRow {
    return {
      ts,
      turnId,
      calls,
      input,
      output,
      cached,
      contextUsed,
      model,
      engine,
      questions: 0,
      // 写路径产出的 claude 台账行是**逐回合增量**（claude 的 `turn.ended.usage`
      // 经 `ClaudeAdapter` 逐帧 `diffCumulative`，已是增量口径）—— 必须打标，
      // 否则 `repairLedgerRows` 的读侧修复会把它当**累计快照**再差一遍并固化错值
      // （实测合成序列 −42.9%；与消息行同一个 P0，见 `claude/cumulativeUsageRepair`）。
      ...(engine === 'claude' ? { usageRepaired: true as const } : {}),
      ...(byModel?.length ? { byModel: byModel.map((s) => ({ ...s })) } : {}),
      ...(genMs !== undefined && genMs > 0 ? { genMs } : {}),
      ...(toolCalls !== undefined && toolCalls > 0 ? { toolCalls } : {}),
      outputDurationMs,
    };
  }

  /**
   * **冲账**：把「引擎已发生、但不属于任何在途回合」的用量落成兜底台账行。
   *
   * 场景（opencode v2 后台子代理，真机实测）：父回合 `session.execution.succeeded`
   * 之后子代理才产出 `session.step.ended`，回合账已被 `finish()` 取空 —— 旧实现
   * 当场丢弃（只有一行 `log.warn`），十万级 token 直接蒸发。适配器现改为**携带**
   * （`EngineAdapter.takeBackgroundUsage`），由本方法在三个时点冲账：
   *   ① `background.status` 归零（子代理终态，主路径）；
   *   ② `turn.ended`（兜住「账本未归零但引擎已不再产出」的残量）；
   *   ③ 会话 `close()` 前（此后永无回合，最后一道闸）。
   * 故**不依赖用户再发下一轮**，也不会挪用下一回合的行。
   *
   * **为什么刻意不带 `turnId`**：那是**全局回合号**空间，真实回合的号由
   * `withSessionTurnId`（`turnIdBase + 适配器局部号`）分配，同一适配器代内会继续
   * 往后取号。若在这里借号（如 `max+1`），下一个真实回合就可能撞上同一个号，而
   * 台账 merge 键恰是 `turn:${turnId}`（`usageLedger.usageRowKey`）→ 后写覆盖先写，
   * 两笔账静默并成一笔（正是要避免的丢账）。无 turnId 是台账既有合法形态，
   * 退化为内容键，而下面保证 `ts` 单调唯一 → 既能入统、又永不与真实回合互踩。
   *
   * 记账身份与守卫：聚合侧按 `usageRowFpVariants`（含 `ts`）做跨来源去重，唯一 `ts`
   * 即唯一身份；幻影行守卫 `isPhantomCheckpointRow` 判据 2（需同 turnId 权威行）
   * 与判据 3（需「更早且五元组全等」）都不会命中本行；即便理论命中，方向也是少计。
   */
  private flushBackgroundUsage(sessionId: string, adapterOverride?: EngineAdapter): void {
    const s = this.sessions.get(sessionId);
    // **必须支持显式传入 adapter**：热重启/挂起/引擎退出这几条路都在调用前就把
    // `s.adapter` 摘掉了（随后 dispose）—— 只读 `s.adapter` 会让冲账**静默空转**，
    // 紧接着 dispose 把携带池一起带走（= 真丢账，且这次连审计都不会有）。
    const adapter = adapterOverride ?? s?.adapter;
    const u = adapter?.takeBackgroundUsage?.();
    if (!s || !u) return;
    const input = u.inputTokens ?? 0;
    const output = u.outputTokens ?? 0;
    const cached = u.cachedInputTokens ?? 0;
    // calls 缺省（旧适配器）才按「有 token ⇒ ≥1 次调用」兜底；显式 0 必须保留为 0 ——
    // 时长行（dsh：成员用量已在 agent-end 入账，run-end 只剩 run 墙钟）没有任何调用。
    const calls = u.apiCalls ?? (input + output + cached > 0 ? 1 : 0);
    // calls-only 行（claude workflow 成员调用数估算：token 已由引擎进程级累计帧收账，
    // 携带池只补 calls）同样要落账 —— 零 token 不是「无数据」。**时长行**（只有
    // `durationMs`）同样放行，否则「LLM 耗时」会整段丢失（只影响分母，不进分子）。
    if (!input && !output && !cached && !calls && !(u.durationMs ?? 0)) return;
    // 严格单调：同毫秒两次冲账在 `legacy:` 内容键上会互相覆盖。
    const ts = Math.max(Date.now(), (this.bgFlushTs.get(sessionId) ?? 0) + 1);
    this.bgFlushTs.set(sessionId, ts);
    // 模型取**子代理自报**（分账段的第一段）；无自报则回落会话模型 —— 只是费率兜底，
    // 不改变量。`contextUsed` 留空：那是**本会话**窗口口径，子代理跑在自己的会话里，
    // 拿它的上下文冒充会污染分档计费。
    const model = u.byModel?.[0]?.model ?? s.meta.modelId ?? '';
    const row = this.checkpointRow(
      undefined,
      model,
      calls,
      input,
      output,
      cached,
      undefined,
      ts,
      s.meta.engine,
      u.byModel,
      // 时长随 token 同批入账（契约 412）：携带池里的批次时长只走台账这条道。
      u.durationMs,
      // 子会话工具调用次数同批落账（只作统计列；缺省 = 引擎未提供）。
      u.toolCalls,
    );
    void this.usageCheckpointLedger.append(sessionId, s.meta.engine, [row], { merge: true });
    log.info('session', 'background usage flushed to checkpoint ledger', {
      sessionId,
      engine: s.meta.engine,
      model,
      input,
      output,
      cached,
      calls: u.apiCalls ?? 0,
      genMs: u.durationMs ?? 0,
    });
  }

  /** 引擎事件中枢的兜底记账钩子（onEngineEvent 在 withSessionTurnId 之后调用 ——
   *  event.turnId 已是会话全局号，与渲染层 turn_end 行同空间，去重键天然对齐）。
   *
   *  - turn.started：登记在途回合（周期 sweep / 退出冲账据此抓快照）；
   *  - turn.ended：镜像渲染层 chatStore 的统计行生成条件 —— error/background
   *    （无 showStats）渲染层不出 turn_end，这里终账：event.usage 有真数据用之
   *    （approx 字符估算视同无数据），否则适配器 snapshotInFlightUsage 兜底，
   *    皆空则保留既有周期检查点行；其余 stopReason 渲染层会出正式统计行，这里
   *    只清理该回合的在途检查点（聚合侧去重是双保险）。 */
  private trackUsageCheckpoint(sessionId: string, event: EngineEvent): void {
    if (event.type !== 'turn.started' && event.type !== 'turn.ended') return;
    const s = this.sessions.get(sessionId);
    if (!s) return;
    // 回合收尾是**第二道冲账口**（主路径在 background.status 归零、最后一道在
    // close()）：兜住「后台账本未归零但引擎已不再产出」的残量，确保不因时序漏账。
    if (event.type === 'turn.ended') this.flushBackgroundUsage(sessionId);
    if (event.type === 'turn.started') {
      // turnId<=0 是「无回合」哨兵（system / steer·cron 的 user.echo），不登记。
      if (event.turnId > 0) {
        this.inFlightTurn.set(sessionId, { turnId: event.turnId, engine: s.meta.engine, model: s.meta.modelId || '' });
      }
      return;
    }
    // turn.ended：与 chatStore「error/background 且无 showStats 跳过统计行」逐字
    // 镜像（两处互为锚点，改动需同步）。
    const lossy = (event.stopReason === 'error' || event.stopReason === 'background') && event.showStats !== true;
    if (!lossy) {
      // 正常收尾：渲染层会出正式 turn_end 行 → 作废该回合的检查点残行。
      void this.usageCheckpointLedger.removeTurns(sessionId, [event.turnId]);
      this.inFlightTurn.delete(sessionId);
      return;
    }
    // turnId<=0 无法归属回合（引擎死亡等哨兵收尾），不记账。
    if (event.turnId <= 0) return;
    // lossy 终账。在途登记缺失（如主进程起动晚于回合起跑）→ 用事件合成，别漏账。
    const inflight = this.inFlightTurn.get(sessionId) ?? { turnId: event.turnId, engine: s.meta.engine, model: s.meta.modelId || '' };
    const u = event.usage;
    const usable = u != null && u.approx !== true && (u.inputTokens ?? 0) + (u.outputTokens ?? 0) + (u.cachedInputTokens ?? 0) > 0;
    let row: UsageRow | null = null;
    if (usable && u) {
      row = this.checkpointRow(inflight.turnId, event.resolvedModel || inflight.model, u.apiCalls || 1, u.inputTokens ?? 0, u.outputTokens ?? 0, u.cachedInputTokens ?? 0, u.contextUsed, Date.now(), inflight.engine, u.byModel, u.durationMs, u.toolCalls, event.outputDurationMs);
    } else {
      const snap = s.adapter?.snapshotInFlightUsage?.();
      if (snap && snap.inputTokens + snap.outputTokens + snap.cachedInputTokens > 0) {
        row = this.checkpointRow(inflight.turnId, inflight.model, snap.apiCalls || 1, snap.inputTokens, snap.outputTokens, snap.cachedInputTokens, snap.contextUsed, Date.now(), inflight.engine, snap.byModel, snap.durationMs, snap.toolCalls, event.outputDurationMs);
      }
    }
    // row 为 null = 事件与快照皆无真数据 → 保留既有检查点行（它是最好数据），
    // 不写也不删。
    if (row) void this.usageCheckpointLedger.append(sessionId, inflight.engine, [row], { merge: true });
    this.inFlightTurn.delete(sessionId);
  }

  /** 周期检查点（纯闪退兜底）：在途回合快照值有变化才 merge 写盘；同回合键
   *  覆盖为最新累计值（非增量，永不叠加），强杀最多丢最后一个间隔。 */
  private sweepUsageCheckpoints(): void {
    // 携带池也吃这道闪退兜底：它**不属于任何在途回合**（恰在回合收尾之后产生），
    // 故不能挂在下面的 `inFlightTurn` 上 —— 独立扫一遍有 adapter 的会话。
    // 池空时是一次纯函数调用（takeBackgroundUsage 返回 undefined），零成本；
    // 池非空则落成一行（每轮至多一行，且各轮是**互不重叠的增量**，不会双计）。
    for (const [sessionId, s] of this.sessions) {
      if (s.adapter) this.flushBackgroundUsage(sessionId);
    }
    if (this.inFlightTurn.size === 0) return;
    for (const [sessionId, inflight] of this.inFlightTurn) {
      const snap = this.sessions.get(sessionId)?.adapter?.snapshotInFlightUsage?.();
      if (!snap || snap.inputTokens + snap.outputTokens + snap.cachedInputTokens === 0) continue;
      const last = inflight.lastWritten;
      if (last && last.calls === snap.apiCalls && last.input === snap.inputTokens && last.output === snap.outputTokens && last.cached === snap.cachedInputTokens) continue;
      const row = this.checkpointRow(inflight.turnId, inflight.model, snap.apiCalls || 1, snap.inputTokens, snap.outputTokens, snap.cachedInputTokens, snap.contextUsed, Date.now(), inflight.engine, snap.byModel, snap.durationMs, snap.toolCalls);
      void this.usageCheckpointLedger.append(sessionId, inflight.engine, [row], { merge: true });
      inflight.lastWritten = { calls: snap.apiCalls, input: snap.inputTokens, output: snap.outputTokens, cached: snap.cachedInputTokens };
    }
  }

  private onEngineEvent(sessionId: string, event: EngineEvent): void {
    // 跨引擎后台任务台账帧（`background.task.*`）：只喂会话级注册表，由其合并/
    // 节流后经 `background.tasks` 全量快照广播。**必须在折叠之前 return** ——
    // 台账帧不产消息、不落盘、不参与回合计时/通知，进 messageStore fold 只会
    // 让消息库收到一堆 default 分支的空转。settled 未找到任务时注册表静默忽略
    //（迟到帧不得复活已结算任务），这里同样不报错。
    if (
      event.type === 'background.task.upsert' ||
      event.type === 'background.task.settled' ||
      event.type === 'background.task.lost' ||
      event.type === 'background.task.reset'
    ) {
      const registry = this.bgTasksFor(sessionId);
      if (registry) {
        if (event.type === 'background.task.upsert') {
          registry.upsert(event.task);
        } else if (event.type === 'background.task.settled') {
          registry.settle(event.taskId, {
            status: event.status,
            exitCode: event.exitCode,
            error: event.error,
            timedOut: event.timedOut,
            endedAt: event.endedAt,
          });
        } else if (event.type === 'background.task.lost') {
          registry.markLost(event.reason);
        } else {
          registry.reset();
        }
      }
      return;
    }
    event = this.withSessionTurnId(sessionId, event);
    // t/s 分母：先按事件流计算 LLM 实际输出耗时，再让 turn.ended 带下去。
    event = this.trackTurnOutputDuration(sessionId, event);
    // 在途兜底记账（error/background 收尾终账 / 正常收尾清理检查点残行）。
    this.trackUsageCheckpoint(sessionId, event);
    const s = this.sessions.get(sessionId);
    if (s) {
      // 引擎有事件产出即视为近期使用；后台任务状态等周期性事件也会因此
      // 让会话保持常驻，避免账本非零窗口内被 sweep 误杀。
      if (s.adapter) this.noteAdapterUse(s);
      // 下发证据档（**主进程 SSOT**）：applied 且非 degraded = 引擎回执（ack）；
      // 回执超时/被拒（degraded）= assumed，只算已投递。变更即推送，桌面与手机读同一份，
      // 避免各端自行推导「是否真生效」而分叉（投递 ≠ 生效）。
      if (event.type === 'subagents.update' && event.applied) {
        const evidence = event.degraded === true ? 'assumed' : 'ack';
        if (this.subagentEvidence.get(s.meta.engine) !== evidence) {
          this.subagentEvidence.set(s.meta.engine, evidence);
          this.notifySubagentApply(s.meta.engine);
        }
      }
      if (event.type === 'session.status') {
        s.meta.status = event.status;
        // 本轮计时（手机端顶栏胶囊时长基准）：running/awaiting = 开跑盖章（已盖
        // 不重盖）；回到非运行态 = 收表。镜像桌面渲染层 chatStore 的同一对分支，
        // 覆盖引擎自发回合（goal 续跑/background）——那类起跑没有 dispatching 标记。
        if (event.status === 'running' || event.status === 'awaiting') this.stampTurnClock(sessionId);
        else if (event.status === 'idle' || event.status === 'error' || event.status === 'closed') this.clearTurnClock(sessionId);
        // Engine process died unexpectedly (kimi/codex/omp ACP adapters emit
        // detail 'engine-exited'): drop the dead adapter so the next prompt /
        // warmUp goes through ensureRuntime -> fresh startRuntime -> resume
        // via the persisted engineSessionId. Previously the dead adapter
        // lingered and every prompt failed with 'rpc closed' until app restart.
        if (event.detail === 'engine-exited') {
          // 引擎进程已死，但**它已经发生**的账还在适配器的携带池里（后台子代理在
          // 父回合收尾后产出的用量）—— 丢掉这个对象前先冲账，否则「引擎崩了」
          // 会连带把这笔真实消耗一起抹掉。
          this.flushBackgroundUsage(s.meta.id, s.adapter);
          s.adapter = undefined;
          // 适配器正常退出路径会自己发 lost/reset（见 OmpAdapter.handleExit）；
          // 这里再对台账做一次兜底：进程被外部杀掉 / 适配器没来得及收口时，rail
          // 上的活跃任务不可能再等到终态，必须如实标 lost，否则双端永久「后台运行中」。
          s.bgTasks?.markLost(L('引擎已退出，任务结果未知', 'Engine exited before the task reported a result'));
        }
        // 仅真正开跑才刷 updatedAt — 预热/唤醒的状态过渡不该改变
        // 侧栏排序（与 renderer 侧同规则）。子分支开跑时家族冒泡在排序期
        // 生效（list() 内 computeFamilyTimestamps），父级自身时间不动。
        if (event.status === 'running') s.meta.updatedAt = Date.now();
        // 持久化运行态：崩溃/重启后 loadPersistedMetas 才能据此识别
        // 「上次仍在执行/待回答」并标记未读（否则中断的任务无痕）。
        this.persistMetas();
        // 回到 idle 时立即收口一次：常驻引擎进程数不随浏览会话数线性增长。
        if (event.status === 'idle') this.sweepIdleAdapters();
        // 回合收尾 = 引擎空闲 → 尝试让待生效的子代理配置落地（排队的那批）。
        if (event.status === 'idle' || event.status === 'closed') this.flushEngineSubagentApply(s.meta.engine);
      } else if (event.type === 'session.meta') {
        // 适配器回填的元数据（如 antigravity 首个 prompt 后的 conversation_id、
        // opencode 服务端会话重建后的新 id）必须合并进 meta 并落盘 —— 否则
        // 重启后 resumeSessionId 为空，续接断链（上下文丢失）。
        // **瞬态旗标先摘出来**：resumeDowngraded 不属于 SessionMeta，落盘/广播都不该带它
        //（见 EngineEvent 的 session.meta 定义）。它的唯一作用是触发下面的补种。
        const { resumeDowngraded, ...metaPatch } = event.patch;
        // 广播出去的那份也要摘干净：下面的 `forward(sessionId, event)` 走的是**原始
        // event**，不换掉的话渲染层的内存 meta 副本会留下 resumeDowngraded:true 直到
        // 下次全量刷新（落盘已是干净的 —— persist 的是摘后 meta）。审核次要项②。
        event = { ...event, patch: metaPatch };
        const prevCwd = s.meta.cwd;
        Object.assign(s.meta, metaPatch);
        // **引擎把会话搬到新目录**（opencode `session_move` / worktree 工具）：
        //  - 旧变更台账的影子仓库基线属于旧根，跨根复用会让 list/diff/revert 失效
        //    → rebindRoot：丢弃旧根台账；回合中移动时在新根重建基线/pending，移动后的
        //    编辑仍可归属/回退（旧根改动不再出现在本会话台账）；
        //  - engineSessionCwd 是 cwd 绑死引擎的 resume 锚点，必须跟新目录（否则重启后
        //    `cwdBoundResumeBlocked` 误判失配、直接新建会话丢上下文）；
        //  - 旧 worktree 归属若已不覆盖新 cwd，摘掉（侧栏分组不再指向旧检出）；
        //  - 如实公告，用户知道会话已不在原目录。
        if (metaPatch.cwd && !isSameWorkspacePath(prevCwd, s.meta.cwd)) {
          const running = s.meta.status === 'running' || s.meta.status === 'awaiting';
          void this.changes
            .rebindRoot(s.meta.id, s.meta.cwd, running)
            .catch((err) => log.warn('session', 'change ledger rebind failed after cwd move', { sessionId: s.meta.id }, err));
          if (CWD_BOUND_SESSION_ENGINES.has(s.meta.engine) && metaPatch.engineSessionCwd === undefined) {
            s.meta.engineSessionCwd = s.meta.cwd;
          }
          let detachedWorktree = false;
          if (s.meta.worktree) {
            const cwdKey = workspacePathKey(s.meta.cwd);
            const stillInside = uniqueWorktreeEntries(s.meta.worktree).some((entry) => {
              const rootKey = workspacePathKey(entry.path);
              return cwdKey === rootKey || cwdKey.startsWith(`${rootKey}/`);
            });
            if (!stillInside) {
              s.meta.worktree = undefined;
              detachedWorktree = true;
            }
          }
          this.deliverSessionSystemNote(s.meta.id, {
            kind: 'system',
            id: randomUUID(),
            turnId: -1,
            text: detachedWorktree
              ? L(
                  `引擎已将本会话的工作目录切换到：${s.meta.cwd}（已脱离原 worktree，未自动合流；变更记录已切换到新目录）`,
                  `The engine moved this session's working directory to: ${s.meta.cwd} (detached from the previous worktree without merging; change history now tracks the new directory)`,
                )
              : L(
                  `引擎已将本会话的工作目录切换到：${s.meta.cwd}（变更记录已切换到新目录）`,
                  `The engine moved this session's working directory to: ${s.meta.cwd} (change history now tracks the new directory)`,
                ),
            createdAt: Date.now(),
          });
          log.info('session', 'engine moved session working directory', {
            sessionId: s.meta.id,
            engine: s.meta.engine,
            prevCwd,
            cwd: s.meta.cwd,
          });
        }
        // claude 原生分叉已实例化（拿到新 engineSessionId）→ 清分叉待就标记，
        // 否则重启/唤醒会对已分支的会话再次 --fork-session（重复分叉）。
        if (s.meta.forkPendingFromId && metaPatch.engineSessionId) {
          s.meta.forkPendingFromId = undefined;
          s.meta.forkPendingLastTurnId = undefined;
        }
        // **resume 降级补种（反应式兜底）**：adapter 发现 resume 目标缺失、已换新会话 id，
        // 此刻引擎侧是白纸而本地有历史 —— 不补就是无声失忆（且失败回合的种子清空逻辑会
        // 把仅存的 contextSeed 一并销毁）。与 startRuntimeInner 的「预检降级」共用同一个
        // seedHistoryFor（**单一实现**：两处必须给同一份历史完整度）。
        // 空会话（无本地历史）不补：引擎侧本就白纸，补种无意义。
        if (resumeDowngraded && this.getMessages(s.meta.id).length > 0) {
          // 登记在途 promise：用户常在错误卡后**立刻**重发，那一发必须等种子就位
          //（见 seedInflight 注释）。promise 自身吞错，避免 unhandled rejection。
          const inflight = this.seedHistoryFor(s.meta.id).catch(() => undefined);
          this.seedInflight.set(s.meta.id, inflight);
          void inflight.finally(() => {
            if (this.seedInflight.get(s.meta.id) === inflight) this.seedInflight.delete(s.meta.id);
          });
          log.warn('session', 'engine resume downgraded mid-flight — history serialized into contextSeed', {
            sessionId: s.meta.id,
            engine: s.meta.engine,
            engineSessionId: s.meta.engineSessionId,
          });
        }
        this.persistMetas();
      } else if (event.type === 'models.update') {
        if (s.desiredModel) {
          // 用户 setModel 在途：启动/引擎侧回推的旧模型快照不能覆盖刚选的
          // 目标。current 对外显示期望值，available 照常吸收（列表要就绪）。
          s.meta.modelId = s.desiredModel;
          event = { ...event, current: s.desiredModel };
        } else {
          s.meta.modelId = event.current;
        }
        // 空值域按无更新处理（omp setModel 乐观回发不带模型值域）：保留上一次
        // 已知列表，否则远端 runtime 快照被空数组覆盖，手机端模型列表塌缩。
        const knownModels = this.runtimeSnaps.get(sessionId)?.models;
        const prevModel = knownModels?.current;
        this.noteRuntimeSnap(sessionId, {
          models: {
            current: event.current,
            available: event.available.length ? event.available : (knownModels?.available ?? []),
          },
        });
        // 切模型即时同步上下文窗口（桌面 ContextRing 与手机占用卡共用此数据源）：
        // 各引擎 setModel 都不发 usage，窗口要等下个回合才回推——期间占比停在旧
        // 模型窗口（短→长切换的体感就是「没更新」）。仅模型真实变化时同步：
        // init/respawn 的同模型 announceMeta 不重贴，更不拿目录/习得值覆盖引擎
        // 已实报的窗口。
        if (event.current && event.current !== prevModel) this.syncContextWindowForModel(sessionId, event.current);
      } else if (event.type === 'usage.update') {
        // **窗口补齐**：引擎可能报不出窗口（claude 反向代理剥掉 result.modelUsage、
        // dsh 的 contextMax 未就绪、压缩回灌时适配器只知 used）。size=0 沿下游走会
        // 污染读数（chatStore 原样存 size，桌面环因此空窗）。本层是唯一知道窗口的
        // 地方（`resolveModelContextWindow` / 切模型同步的那份），故分两路：
        //   ① 引擎报了窗口 → 照用；
        //   ② 没报但本会话已知窗口 → **改写事件**补齐（同上方 models.update 的
        //      desiredModel 改写；改写后 forward 才带得出去）。
        // 都拿不到窗口（本会话从未解析过）= 与旧行为一致地**整条不发**，只记下 used
        // 并异步解析一次窗口 —— 解析到会经 syncContextWindowForModel 用 `cur.used`
        // 补发一条带窗口的快照（即压缩后的 used 仍能到达 UI，只是晚一个来回）。
        //
        // 具体修复（2026-09-20 手机端实测）：claude 的压缩回灌是「压缩后占用的唯一
        // 可信读数」，此前因 lastContextSize 恒 0 被适配器整条吞掉 → 压缩卡片已显示
        // 释放、占用指示却停在压缩前的高位。
        const knownUsage = this.lastUsageSnapshot.get(sessionId);
        if (event.size <= 0 && knownUsage && knownUsage.size > 0) {
          event = { ...event, size: knownUsage.size };
          // 顺手把窗口补给适配器：适配器重建（engine-exited → 热重启）后自己的窗口
          // 归零，而**这条路径不会再触发 syncContextWindowForModel**（它挂在「模型变化」
          // 与「窗口完全未知」两处，此时快照已知）→ 不补就永远等不到窗口，
          // 压缩卡片百分比会一直缺到下次切模型/引擎自报。幂等，代价可忽略。
          this.sessions.get(sessionId)?.adapter?.setContextWindow?.(knownUsage.size);
        }
        if (event.size > 0) {
          this.lastUsageSnapshot.set(sessionId, { used: event.used, size: event.size });
          // 分支占用种子退役：本会话已实报**真实**上下文占用，`branchSeedTokens`
          // （交接量估算）完成使命 —— 不清会持续盖住尾扫的真实读数。
          // **必须排除合成种子帧**（`origin:'resume-seed'`）：`seedUsageOnStart` 播的
          // 那一帧 used 正是 branchSeedTokens、且会流经本处理器 —— 不排除会让种子帧
          // **当场退役掉生成它自己的标记**并落盘，于是「首开分支看一眼 → 重启」后保护
          // 失效、假超窗复活（2026-10-03 评审主要项 M1）。适配器实报帧一律**不带 origin**
          //（claude/codex/dsh/kimi/omp/opencode 发射点均无 origin），故「无 origin = 引擎真值」。
          const retireBranchSeed =
            s.meta.branchSeedTokens !== undefined &&
            event.origin !== 'resume-seed' &&
            // 原生斜杠 / 注册表命令轮：seed 仍 pending 且本条**未投递**它 —— 提前退役会让
            // 下一条普通消息送 seed 时行条不报占用（潜在超窗无预警，04-268 同源）。
            !(s.meta.contextSeed && !this.seedPreserve.has(sessionId));
          if (retireBranchSeed) {
            s.meta.branchSeedTokens = undefined;
            this.usageSeedCache.delete(sessionId);
          }
          // 窗口只认引擎实报；resume-seed 是陈旧派生读数，不得回写持久化真值。
          const windowChanged = event.origin !== 'resume-seed' && s.meta.contextWindow !== event.size;
          if (windowChanged) s.meta.contextWindow = event.size;
          if (windowChanged || retireBranchSeed) this.persistMetas();
        } else {
          this.lastUsageSnapshot.set(sessionId, { used: event.used, size: 0 });
          this.syncContextWindowForModel(sessionId, s.meta.modelId);
          return; // 不把 size=0 的帧放进 renderer / 远端（旧行为即如此）
        }
      } else if (event.type === 'thinking.update') {
        this.noteRuntimeSnap(sessionId, {
          thinking: { current: event.current, available: event.available, model: event.model },
        });
      } else if (event.type === 'modes.update' && event.current) {
        // 折叠的 plan→build 跳变判定需要旧 planMode：先 stash 再更新（forward
        // 的 foldCtxFor 消费）。
        this.foldPrevPlanMode.set(sessionId, s.meta.planMode === true);
        s.meta.permissionMode = event.current;
        const nextPlanMode = event.planMode === true && planModeSupported(s.meta.engine, s.meta.agentPreset);
        // **态变化即落盘**：dsh 的退 plan 全靠这条路（exit_plan_mode 审批通过 →
        // 引擎 append plan/mode:false → 仅此处回流 meta）。不落盘则崩溃后盘上仍是
        // true，重启会经旧盘闸口保留、start() 再发一次 `/plan` —— 把用户已退出的
        // 计划态悄悄复活。persistMetas 是 200ms 防抖，只在真变化时调。
        if (nextPlanMode !== s.meta.planMode) this.persistMetas();
        s.meta.planMode = nextPlanMode;
        this.noteRuntimeSnap(sessionId, { modes: { current: event.current, available: event.available, planMode: event.planMode } });
      } else if (event.type === 'commands.update') {
        this.noteRuntimeSnap(sessionId, { commands: event.commands });
      } else if (event.type === 'turn.ended') {
        // 用户中止盖章（cancel() 已把中断发给引擎时记过账）：覆盖引擎 stopReason
        // 分类不全的场景，渲染层据 userStopped 扣留等待队列/标取消工具卡。
        if (this.userStopPending.delete(sessionId)) {
          // 留痕：盖章与引擎 stopReason 的对照是队列扣留类问题的排障锚点。
          log.info('session', 'turn ended stamped userStopped', { sessionId, turnId: event.turnId, stopReason: event.stopReason });
          event = { ...event, userStopped: true };
        }
        this.handleTurnEndedRetry(sessionId, event);
        // **种子存活判定**（S6）：本回合以 error 收尾 → 标记保留 contextSeed，供
        // promptInner 的「投递成功即清种子」跳过（那种失败是「消息送达但没跑成」，
        // 销毁种子等于把用户仅存的历史一起丢掉）。
        // 时序：适配器事件经同步 sink 直调 onEngineEvent，**先于** `await prompt()` 返回，
        // 故此处置位一定能被 promptInner 读到（真机实测 omp 吞错路径即此形态）。
        if (event.stopReason === 'error' && this.seedPreserve.has(sessionId)) {
          this.seedErroredTurns.add(sessionId); // 本回合失败 → promptInner 据此保留种子
          log.warn('session', 'turn ended with error while carrying contextSeed — seed preserved for the next send', {
            sessionId,
            turnId: event.turnId,
            seedChars: this.sessions.get(sessionId)?.meta.contextSeed?.length ?? 0,
          });
        } else {
          this.seedPreserve.delete(sessionId);
        }
        // 错误回合仍在自动重试链中（waiting/running）不点亮未读；
        // 重试耗尽（turnRetries 已清）或不可重试错误才正常标未读。
        if (event.stopReason === 'error' && this.turnRetries.has(sessionId)) s.meta.unread = false;
        else s.meta.unread = true;
        if (event.backgroundPending === true) {
          // 回合收尾时后台工作未完结（存活或待接续）→ 会话未「消停」：完成
          // 盖章与报喜延迟到 drain 统一实现（路径 A 见下方 else、路径 B 见
          // background.status 分支）；未读/冒泡/扫尾/写占用释放照常。
          this.deferredCompletion.add(s.meta.id);
          log.info('session', 'turn ended with background pending; completion deferred', { sessionId: s.meta.id });
        } else {
          // drain 路径 A：曾挂起的会话迎来无挂起回合收尾 = 已消停，清延迟
          // 标记；盖章与通知不另加文案 —— 正常路径本身就是报喜。
          if (this.deferredCompletion.delete(s.meta.id)) {
            log.info('session', 'deferred completion realized on plain turn end', { sessionId: s.meta.id });
            // 收尾的是引擎自发回合（stopReason='background'）时，maybeNotify 的
            // 既有排除会把报喜吞掉，而此刻正是挂起链 drain 的实现点 ——
            // backgroundKind 有值（task/goal-idle/compact，引擎不再自起）时在
            // 此直接补报喜；未置 = goal 活跃续跑（引擎还会自起），安静收敛，
            // goal 有独立的完成通知。
            const prefs = this.settings.get().notifications;
            if (
              event.stopReason === 'background' &&
              event.backgroundKind &&
              event.userStopped !== true &&
              prefs.taskComplete &&
              !s.meta.title.startsWith('⏰')
            ) {
              this.notifyTaskComplete(s.meta);
            }
          }
          // 完成时刻独立盖章 — 总控台「最近完成」列按它定序（updatedAt 在
          // 回合开跑时也会刷新，表达不了完成顺序）。
          s.meta.completedAt = Date.now();
        }
        s.meta.updatedAt = Date.now(); // 真实活动 — 回合完成刷新排序时间（家族冒泡在排序期推导）
        this.persistMetas();
        // 本轮计时收表：回合收尾即回表 —— status 兜底只覆盖会回非运行态的收尾，
        // 而 `stopReason='background'`（回合挂起、引擎侧仍在跑后台任务）刻意**不**
        // 落 idle（见下方 deferredCompletion），不在这里收表胶囊会一直显示时长。
        this.clearTurnClock(sessionId);
        // 回合已结束（turn.ended 同步到达）：先闭合 pending 的 turnSeq 借用资格，
        // 再排队 scanTurnEnd（扫描可能在大根上耗时数秒，期间的 markPrompt 不得
        // 复用这个已结束回合的序号）。
        this.changes.noteTurnEnded(s.meta.id);
        // shell 命令产生的文件改动没有 fileChange 事件 → 回合结束快照 diff 扫尾登记。
        // 串行化进 scanSettle 链：changesDigest（赛马审计）会等它落地再取摘要。
        this.scanSettle.set(
          s.meta.id,
          (this.scanSettle.get(s.meta.id) ?? Promise.resolve())
            .then(() => this.changes.scanTurnEnd(s.meta.id, s.meta.cwd))
            .catch((err) => log.warn('session', 'turn-end change scan failed', { sessionId: s.meta.id }, err)),
        );
        // 桌面控制 write 占用随回合结束释放：防干扰穿透不跨回合悬挂（TTL/审批暂停语义不变）。
        this.computerTools?.releaseOwnerForSession?.(s.meta.id);
        // 边缘光账本同回合收口：即使某个工具 promise 已悬挂，停止后黄色呼吸
        // 效果也必须立刻熄灭（僵尸执行晚到的 finally 由 generation 作废）。
        this.browserTools?.turnEnded?.(s.meta.id);
        this.computerTools?.turnEnded?.(s.meta.id);
      } else if (event.type === 'turn.started') {
        this.turnError.delete(sessionId);
        // 中止盖章账本的陈旧清理：新回合开跑说明被中止的回合已经收尾（或中止
        // 落在空窗根本没产生回合），残留记账不能误盖这个新回合的收尾。
        this.userStopPending.delete(sessionId);
        const retry = this.turnRetries.get(sessionId);
        if (retry?.phase === 'running' && retry.activeTurnId === undefined) retry.activeTurnId = event.turnId;
        // AI 尚未动手：首个回合拍基线影子快照（含用户未提交手改）。
        void this.changes.onTurnStart(s.meta.id, s.meta.cwd);
      } else if (event.type === 'background.status') {
        // 主进程镜像后台任务账本 —— idle 挂起判定必须避开仍在跑/待接续的会话。
        s.bgAlive = event.alive;
        s.bgPending = event.pending;
        // **冲账主路径**：账本归零 = 引擎侧后台工作已收口（子代理终态/注入丢失兜底），
        // 此刻把适配器携带的未入账用量落成台账行。刻意排在 deferredCompletion 之前：
        // 冲账与「完成语义是否收敛」无关，任何归零（含 reset 自愈）都该冲。
        if (event.alive === 0 && event.pending === 0) this.flushBackgroundUsage(sessionId);
        // drain 路径 B（无回合 drain）：alive/pending 双归零且当前无活跃回合
        // （turnOpen 由 trackTurnText 按 turn.started/ended 维护，可复用）时，
        // 把挂起期间延迟的完成语义统一实现 —— 补盖章 + 复用任务完成通知报喜。
        // reset（引擎重启计数自愈）不触发：延迟标记随下个无挂起回合收尾
        // （路径 A）自然收敛。delete 放条件最后：回合进行中归零不清标记，
        // 留给该回合收尾走路径 A。
        if (
          event.change !== 'reset' &&
          event.alive === 0 &&
          event.pending === 0 &&
          !this.turnOpen.has(sessionId) &&
          this.deferredCompletion.delete(sessionId)
        ) {
          log.info('session', 'background drained; deferred completion realized', { sessionId, change: event.change });
          s.meta.completedAt = Date.now();
          this.persistMetas();
          const prefs = this.settings.get().notifications;
          if (prefs.taskComplete && !s.meta.title.startsWith('⏰')) this.notifyTaskComplete(s.meta);
        }
        // 后台任务完成且本会话仍有活跃回合 → 公告结果将自动接续（合并窗防刷屏；
        // 无活跃回合时接续回合即刻自起，任务完成通知由 drain 统一发）。
        // 从渲染层迁入主进程：公告落盘不再依赖渲染层在不在场/卡不卡。
        if (event.change === 'terminated' && (s.meta.status === 'running' || s.meta.status === 'starting')) {
          this.queueBgNotice(sessionId, event.title?.trim() || undefined);
        }
        // 后台账本刚归零 = 该会话重新可挂起：排队中的子代理配置此刻才真正落地
        //（只靠 session.status 收尾会让「等后台子代理跑完」的改动一直挂着不生效）。
        if (event.alive === 0 && event.pending === 0) this.flushEngineSubagentApply(s.meta.engine);
        // 后台账本刚归零且会话 idle：立刻收口，不等 30s 周期扫描。
        if (event.alive === 0 && event.pending === 0 && s.meta.status === 'idle') this.sweepIdleAdapters();
      } else if (event.type === 'goal.update') {
        // goal 投递在途期间引擎 start() 冲残留会推一次 null：不转发渲染层，
        // 否则渲染层乐观 GoalBar 被清成空窗。
        if (!event.goal && this.goalDispatchInFlight.has(sessionId)) return;
        // 跟踪活跃 goal：① 完成桌面通知仅发给「本会话真实经历过进行中」的
        // goal（resume 快照重放引擎 DB 里的 complete 残留行不重复通知）；
        // ② cancel 时联动暂停（见 cancel()）。
        const wasActive = this.goalStatus.get(sessionId) === 'active';
        if (event.goal?.status) this.goalStatus.set(sessionId, event.goal.status); else this.goalStatus.delete(sessionId);
        if (event.goal) {
          event.goal = {
            ...event.goal,
            objective: cleanGoalObjective(event.goal.objective),
          };
        }
        // 全程推进计时台账（与两端显示同源）—— 必须在 complete 判断**之前**，
        // 这样 complete 帧携的仍是「进 complete 那一刻」的活跃读数。
        const tick = advanceGoalClock(this.goalClocks.get(sessionId), event.goal ?? { status: 'unknown' });
        if (event.goal) {
          if (tick.clock) this.goalClocks.set(sessionId, tick.clock);
          else this.goalClocks.delete(sessionId); // 该引擎无绝对锚点 → 不记
        } else {
          this.goalClocks.delete(sessionId);
        }
        if (event.goal?.status === 'complete' && wasActive) {
          this.notifyGoalComplete(s.meta, event.goal.objective);
          // 消息流公告（权威迁移后主进程承载：渲染层乐观插入已撤，此处统一落账+回声）。
          // 耗时口径按序取（用户口径：**与显示一致，暂停/中断不计入**）：
          //   ① 台账读数 —— dsh 等走此路（暂停感知；靠全程维护才拿得到暂停额）；
          //   ② 引擎自报 timeUsedSeconds —— 台账未建立时的兜底（无绝对锚点的引擎）；
          //   ③ 0 —— 最后兜底。
          const elapsed = tick.seconds ?? event.goal.timeUsedSeconds;
          this.announceGoalDone(sessionId, event.goal.objective, elapsed);
        }
      } else if (event.type === 'steer.confirmed') {
        // 引擎确认已真正消费该 steer：此刻补发 user.echo（turnId 已映射为
        // 会话全局号），确认事件本身不转发渲染层。
        // `confirmed = true`：这是真确认，不走超时兜底的审计。
        this.flushPendingSteerEcho(sessionId, event.messageId, event.turnId, true);
        return;
      } else if (event.type === 'steer.cancelled') {
        // 引擎自行撤销（claude 的 command_lifecycle cancelled/discarded/refused、
        // opencode 的 session.inbox.cancelled 等）：清待回显登记（不再补发 user.echo）。
        // 事件**照常下发渲染层**（清 steering 标记、保留队列项），故不 return ——
        // 走函数末尾的统一 forward。与 cancelSteer 返回 'cancelled' 的显式转发幂等。
        this.cancelPendingSteerEcho(sessionId, event.messageId);
      } else if (event.type === 'tool.upsert') {
        // 只有可能写文件的 shell/execute 工具才打开「无事件归因」窗口；编辑类
        // 工具走 noteEdit 的路径直报（E2），子代理任务由子会话台账归因 ——
        // 给它们开窗口只会把回合内的并发外部写入误挂到本对话。
        const rawKind = event.toolKind ?? '';
        const eventKind = rawKind.toLowerCase();
        const kind: 'shell' | 'edit' | 'task' | 'other' = ['execute', 'shell', 'bash', 'command'].includes(eventKind)
          ? 'shell'
          : ['edit', 'write', 'delete', 'move'].includes(eventKind)
            ? 'edit'
            : eventKind === 'task'
              ? 'task'
              : 'other';
        // 窗口类型由 fileMutationRisk 单一真源判定：未知 toolKind 但靠工具名/
        // 标题识别为写类的工具（mcp__shell__bash / apply_patch…）同样按 shell
        // 开窗 —— 在调用侧把它们映射成 'other' 会让 noteFileCapable 只记状态、
        // 不开窗，写入从此既进不了清单也进不了审计轨。
        const windowKind = attributionWindowKind(event);
        if (windowKind === 'shell') {
          const command = event.content?.command;
          if (command) {
            // 纯读命令（ls/cat/git status…）不开窗口：否则回合内并发的外部
            // 写入会被工具时间窗误挂到本会话。可能写的命令再解析具名路径（E3）。
            if (commandMayWrite(command)) {
              this.changes.noteFileCapable(s.meta.id, event.toolCallId, event.status, windowKind);
              // 按 toolCallId 登记：终态帧通常不带 command（Claude/Kimi/opencode），
              // 失败时只能凭 id 精确撤销这份 E3 证据（见 noteToolTerminal）。
              this.changes.noteShellPaths(s.meta.id, shellNamedPaths(command), s.meta.cwd, {
                toolCallId: event.toolCallId,
              });
            }
          } else {
            this.changes.noteFileCapable(s.meta.id, event.toolCallId, event.status, windowKind);
          }
        }
        // 文件编辑事件 → 标记本会话编辑过该文件（供变更面板过滤）。
        const editish =
          kind === 'edit' ||
          /^(writing|editing|creating|deleting|moving|\u4fee\u6539|\u521b\u5efa|\u5220\u9664|\u5199\u5165)/i.test(event.title ?? '');
        const editPaths = new Set<string>(event.locations ?? []);
        if (event.content?.diff?.path) editPaths.add(event.content.diff.path);
        const terminalBad = event.status === 'failed' || event.status === 'canceled';
        // 内容不可见的成功写者：子代理任务与「没有任何路径的编辑」可能改写
        // 任意文件 → 整回合的 E2 回执链都不可信（预测-实际校验退化为 unknown）。
        if (!terminalBad && (kind === 'task' || (editish && editPaths.size === 0))) {
          this.changes.noteOpaqueWrite(s.meta.id);
        }
        // 终态失败也要上报：in_progress 阶段的直报是乐观的，工具最终失败时
        // ChangeTracker 必须凭 toolCallId 回收那份归属（否则同回合的并发外部
        // 写入会被当成 E2 铁证错挂进回合/回退轨）。
        if (editish) {
          // 内容回执只由 content.diff 构造；ChangeTracker 只会把它绑定到
          // 规范路径相同的 noteEdit，locations 里的其它路径不会误绑。
          const receipt = editReceiptFor(event);
          for (const p of editPaths) {
            // omp 等引擎的内部 URL scheme（agent:// / pr:// / conflict:// …）
            // 不是磁盘文件，不进变更台账。
            if (isVirtualPath(p)) continue;
            this.changes.noteEdit(s.meta.id, p, s.meta.cwd, {
              toolCallId: event.toolCallId,
              status: event.status,
              ...(receipt ? { receipt } : {}),
            });
          }
        }
        // 终态收口必须与 toolKind/toolName/title/command **完全无关**：Claude 的
        // 通用收卡终态帧与 Kimi 的 tool.result 只带 toolCallId/status/text，上面
        // 所有门都会整段跳过。不在这里无条件收口，in_progress 登记的 shell 窗口/
        // 具名路径与 E2 乐观归属会永久残留（失败命令点名的文件以 E3 错挂清单）。
        if (event.status === 'completed' || event.status === 'failed' || event.status === 'canceled') {
          this.changes.noteToolTerminal(s.meta.id, event.toolCallId, event.status);
        }
      } else if (event.type === 'session.contextLost') {
        // 引擎侧上下文已不可信（omp 上游「会话已在用」假回合 / 同族静默降级）：
        // 把当前消息历史序列化进 contextSeed，下一条 prompt 自动附带历史重播
        // （promptInner 前缀注入，成功后清空、失败保留 —— 复用既有种子机制）。
        // 不转发渲染层：用户可见提示由伴随的 error 事件承载。
        if (!s.meta.contextSeed && this.getMessages(s.meta.id).length > 0) {
          // 预算同 resume 降级补种：引擎侧上下文已不可信，本地历史是唯一真源，
          // 但要先保证这条种子**发得出去**（≤ 已知窗口的一半）。
          // 同步两源版预算（onEngineEvent 是同步 void，不能 await 目录解析）；
          // 序列化档同补种（keep-prose：同预算下保住全部提问与回答正文）。
          const seed = serializeHandoverHistory(
            this.getMessages(s.meta.id),
            undefined,
            this.replaySeedBudgetForSync(s.meta.id),
          ).text;
          s.meta.contextSeed = seed;
          this.persistMetas();
          // 文档附件在这条**同步**路径里没法当场 await 解析（onEngineEvent 是 void）：
          // 先按路径文本落种子（旧行为），再后台就地升级成「含提取正文」的版本，
          // 并登记进 seedInflight（紧接着的 prompt 会等它，种子被消费则升级自行放弃）。
          this.queueSeedDocumentUpgrade(s.meta.id, seed);
          log.warn('session', 'engine context lost — history serialized into contextSeed', {
            sessionId,
            engine: s.meta.engine,
            reason: event.reason,
            contextSeedChars: seed.length,
            transcript: event.transcript,
          });
        }
        // 远程旁路：contextLost 按设计不 forward 渲染层，但不 tap 会让
        // approvalTracker 漏清理该会话残留审批（规格 §4.6 #1）。
        this.engineEventTap?.([{ sessionId, event, ts: Date.now() }]);
        return;
      }
      if (event.type === 'error') {
        // 上游拒收「请求超出窗口」时，文案里的 token 数是**这份路由下唯一可信的
        // 上下文真值**——引擎自报 usage 可能是另一条路由的读数（2026-09-30 实测
        // 同会话两条路由差 1.86×：环上 602.4k/60%，协议直连路由判 1,121,198 → 400）。
        // 回灌占用环：`used > size` 是双端超窗行条与输入框「上下文已满」闸门的
        // 唯一判据（`@shared/contextWindowNotice`），故两端无需任何新增 UI。
        // 所有引擎的错误都从这里过，故只在这一处收口（跨引擎同口径）。
        const overflow = parseContextOverflowError(event.message);
        if (overflow?.used !== undefined) {
          log.warn('session', 'provider rejected request over context window — true size fed back to usage ring', {
            sessionId,
            engine: s.meta.engine,
            used: overflow.used,
            max: overflow.max,
            requested: overflow.requested,
          });
          // size 交 0：窗口真值由本层补齐（`usage.update` 分支：已知快照 → 同帧补齐；
          // 未知 → 异步解析后再下发），绝不拿上游文案里的 max 去改本会话窗口
          // —— 那是「这家上游怎么算」，与引擎/目录给的窗口不是一回事。
          // 边界（审核记录）：窗口**解析不出来**时这条读数到不了任何端（size=0 的帧
          // 不下发）—— 面窄（目录完全未知的自定义模型），代价是那一档仍显示旧读数。
          //
          // **刻意不打 origin**：这一帧是真实发生的拒收（不是切模型的窗口桥接帧），
          // 应与其它引擎上传的 usage 同待遇（参与 ContextRing 与超窗判定）。
          this.onEngineEvent(sessionId, { type: 'usage.update', used: overflow.used, size: 0 });
        }
        this.turnError.set(sessionId, {
          turnId: event.turnId ?? 0,
          source: event.source,
          message: event.message,
          quotaExhausted: event.quotaExhausted,
          // 语言无关的分类输入原样带下去（message 是本地化后的，正则表却只有
          // 一套文本 → 不带上就会中英文判定相反，见 turnRetry 的注释）。
          // 超窗已由上面的解析坐实 → 盖语言无关的码，中英文界面判定一致且绝不重试
          // （重试等于把同一份超大请求原样再发一遍，白烧一份上行）。
          code: overflow ? CONTEXT_OVERFLOW_CODE : event.code,
          transient: event.transient,
          // 纠正重试字段原样带下去（超窗时无意义，但保留产出点声明不影响分类）。
          retryText: event.retryText,
          retryDisplayText: event.retryDisplayText,
          retryMaxAttempts: event.retryMaxAttempts,
        });
        // 引擎/供应商侧错误全量留痕（UI 通知可能关闭或被错过）。
        log.warn('session', 'engine error event', {
          sessionId,
          engine: s.meta.engine,
          source: event.source,
          quotaExhausted: event.quotaExhausted,
          message: event.message,
        });
      }
      this.maybeNotify(s.meta, event);
    }
    this.trackTurnText(sessionId, event);
    this.emitLocal(sessionId, event);
    this.forward(sessionId, event);
  }

  /** Goal 完成通知（聚焦与否都入中心；OS toast 由中心判失焦）— 调用方已判过「曾活跃」。 */
  private notifyGoalComplete(meta: SessionMeta, objective: string): void {
    // sidechat 分支不发系统通知（见 maybeNotify 头注释）。
    if (meta.sidechat) return;
    const prefs = this.settings.get().notifications;
    if (!prefs.taskComplete) return;
    notifyWithSession({
      title: L(`Goal 执行完成：${meta.title}`, `Goal completed: ${meta.title}`),
      body: cleanGoalObjective(objective).slice(0, 100),
      sessionId: meta.id,
      kind: 'goal',
    });
  }

  /** 「任务完成」通知统一出口：turn.ended 正常路径与后台 drain（路径 B）
   *  共用 —— 先落库通知中心（永不丢），失焦弹窗由中心判定。 */
  private notifyTaskComplete(meta: SessionMeta): void {
    // 同 maybeNotify：sidechat 分支不发系统通知（含延迟完成 drain 报喜路径）。
    if (meta.sidechat) return;
    notifyWithSession({
      title: L(`任务完成：${meta.title}`, `Task done: ${meta.title}`),
      body: L('点击查看结果', 'Click to view the result'),
      sessionId: meta.id,
      kind: 'taskComplete',
    });
  }

  /** 事件通知：先落库通知中心（永不丢），OS toast 仅失焦时由中心补弹。 */
  private maybeNotify(meta: SessionMeta, event: EngineEvent): void {
    // sidechat 分支不进系统通知：它是用户正在右侧面板里交互的临时只读分支，
    // 完成/报错/提问都就地呈现（面板内有结果流与 PermissionSheet），系统
    // 通知的点击跳转还会把分支当主对话打开，语义完全错误 —— 全部抑制。
    if (meta.sidechat) return;
    const prefs = this.settings.get().notifications;
    if (event.type === 'turn.ended' && prefs.taskComplete && !meta.title.startsWith('⏰')) {
      // 只在真正正常完成时提醒 — 出错/手动停止的回合不算「任务完成」，
      // 否则关了报错通知的用户还会收到伪装成完成的弹窗。引擎自发回合
      // （goal continuation / compact）也不算：goal 有自己的完成通知。
      // userStopped = 主进程对 cancel 的盖章（引擎 stopReason 分类不全时兜底）。
      if (
        event.stopReason === 'error' ||
        event.stopReason === 'cancelled' ||
        event.stopReason === 'interrupted' ||
        event.stopReason === 'background' ||
        event.userStopped === true
      )
        return;
      // 后台挂起（backgroundPending）的回合未「消停」：报喜延迟到 drain
      // 统一实现 —— 路径 A 由后续无挂起回合收尾走本路径，路径 B 见
      // background.status 分支。
      if (event.backgroundPending === true) return;
      this.notifyTaskComplete(meta);
    } else if (event.type === 'permission.request' && prefs.question) {
      notifyWithSession({
        title: L(`需要你的确认：${meta.title}`, `Needs your confirmation: ${meta.title}`),
        body: event.title,
        sessionId: meta.id,
        kind: 'question',
        requestId: event.requestId,
      });
    } else if (event.type === 'error' && prefs.error) {
      // 自动重试链中的中间错误不再逐次弹窗；耗尽时由 turn.retry.exhausted 统一通知。
      if (!this.turnRetries.has(meta.id)) {
        notifyWithSession({
          title: L(`出错了：${meta.title}`, `Error: ${meta.title}`),
          body: event.message.slice(0, 120),
          sessionId: meta.id,
          kind: 'error',
        });
      }
    } else if (event.type === 'turn.retry.exhausted' && prefs.error) {
      notifyWithSession({
        title: L(`自动重试失败：${meta.title}`, `Auto-retry failed: ${meta.title}`),
        body: `${event.attempts} 次自动重试后仍失败：${event.message}`.slice(0, 180),
        sessionId: meta.id,
        kind: 'error',
      });
    }
  }

  /** 事件折叠上下文：从会话 record 构建。aborted 仅 turn.ended 有意义
   *  （用户中止盖章优先，其次 stopReason 黑名单口径——与旧渲染层公式同口径，
   *  stopRequested 渲染层账本对应主进程 cancel() 的 userStopped 盖章）。 */
  private foldCtxFor(sessionId: string, event: EngineEvent): FoldCtx {
    const meta = this.sessions.get(sessionId)?.meta;
    let planMode = meta?.planMode;
    if (event.type === 'modes.update') {
      // 折叠需要「事件生效前」的 planMode 判定 plan→build 跳变：meta 分支已先
      // 更新，用 onEngineEvent 里 stash 的旧值（消费即清）。
      planMode = this.foldPrevPlanMode.get(sessionId) ?? planMode;
      this.foldPrevPlanMode.delete(sessionId);
    }
    return {
      engine: meta?.engine,
      modelId: meta?.modelId || undefined,
      agentPreset: meta?.agentPreset,
      planMode,
      lang: this.settings.get().language === 'en' ? 'en' : 'zh',
      aborted:
        event.type === 'turn.ended'
          ? event.userStopped === true || (event.stopReason !== 'end_turn' && event.stopReason !== 'background')
          : undefined,
    };
  }

  /** 显式撤回在途时的 `steer.cancelled` 跟踪键。 */
  private steerCancelKey(sessionId: string, messageId: string): string {
    return `${sessionId}\u0000${messageId}`;
  }

  private forward(sessionId: string, event: EngineEvent): void {
    // 显式 cancelSteer 在途：adapter 成功路径同步 emit 的帧先到这里并照常下发，
    // 同时记下「已下发」——cancelSteer 拿到 'cancelled' 后不再重复 forward，
    // 保证同一撤回只出一帧（事件先到以事件为准，含 reason）。
    if (event.type === 'steer.cancelled') {
      const marker = this.steerCancelInFlight.get(this.steerCancelKey(sessionId, event.messageId));
      if (marker) marker.forwarded = true;
    }
    // 塔的失效信号：**任意 Tower* 工具调用到达即重读快照**（塔每次动作都会重写
    // `.tower/comms/`，而那个调用我们已经看得见 —— 免费的失效信号，无需文件监听）。
    // 刻意在折叠**之前**触发且不阻塞：读盘是异步的，事件流照常走。
    if (isTowerToolEvent(event)) {
      void this.refreshTowerSnapshot(sessionId).catch(() => undefined);
    }
    // 塔开关翻转：开启时立即拉一次（塔可能**已存在**，mission 数据不该等下一个
    // Tower* 调用才出现）；关闭时清缓存（行条按 active=false 自行消失，留着旧
    // 快照会让下次开塔瞬间闪一帧陈旧看板）。
    if (event.type === 'tower.update') {
      if (event.active) void this.refreshTowerSnapshot(sessionId).catch(() => undefined);
      else this.dropTowerSnapshot(sessionId);
    }
    // 主进程权威折叠与落盘（messageStore）：渲染层只是同一份折叠的展示侧，
    // 它的健康状况从此与数据安全无关。ops 随信封下发，渲染层应用 ops 更新视图
    //（不再自行折叠/落盘）。会话已删除（竞态迟到事件）不折叠——防 ghost 重建。
    let ops: MessageOp[] | undefined;
    if (this.sessions.has(sessionId)) {
      try {
        ops = this.messageStore.fold(sessionId, event, this.foldCtxFor(sessionId, event));
      } catch (err) {
        log.error('session', 'message fold failed', { sessionId, type: event.type }, err);
      }
    }
    const envelope: EngineEventEnvelope = { sessionId, event, ts: Date.now(), ...(ops?.length ? { ops } : {}) };
    this.batchQueue.push(envelope);
    if (event.type === 'turn.ended') {
      // 暂存的 Goal 完成公告在回合收尾后补插 —— 排在最终输出（turn_end 统计行）之后。
      const goalDone = this.pendingGoalDoneMsg.get(sessionId);
      if (goalDone) {
        this.pendingGoalDoneMsg.delete(sessionId);
        this.messageStore.append(sessionId, goalDone);
        this.batchQueue.push({ sessionId, event: { type: 'session.noteAppended', message: goalDone }, ts: Date.now() });
      }
      // 回合边界：journal 强刷 + 全量快照（流式期只有 KB 级 append，快照每回合
      // 一次——磁盘 .json 始终与内存相差最多一个回合），并带对账 digest 给渲染层。
      this.messageStore.flush(sessionId);
      void this.messageStore.snapshot(sessionId);
      envelope.digest = this.messageStore.digestOf(sessionId);
    }
    if (!this.batchTimer) {
      this.batchTimer = setTimeout(() => this.flushBatch(), this.BATCH_WINDOW_MS);
    }
  }

  /** 立即冲刷在途合批（不等 16ms 窗口到点）：用于「必须排在某个 IPC 之前」的
   *  信封序场景。语义与窗口到点完全一致（含远程旁路与失效目标兜底），只是把
   *  时序决定权从定时器收回到调用方。 */
  private flushBatchNow(): void {
    if (this.batchTimer) {
      clearTimeout(this.batchTimer);
      this.batchTimer = null;
    }
    this.flushBatch();
  }

  /** 合批窗口到点：一次性把积压事件发给渲染层；目标销毁/退出时清空。 */
  private flushBatch(): void {
    this.batchTimer = null;
    const batch = this.batchQueue;
    this.batchQueue = [];
    // 远程旁路先于 target 检查（规格 §4.6 #1）：窗口 reload/未就绪时事件不再丢，
    // 托盘隐藏（target 仍在）时远程审批照常可达。
    if (batch.length > 0) this.engineEventTap?.(batch);
    if (!this.target || this.target.isDestroyed()) {
      // 渲染帧没了 = 本批永远不会被应用：远程队列操作立即回执失败，
      // RPC 层转错误码让手机端走本机兜底，不制造「已加入队列」假象。
      this.failDroppedRemoteOps(batch);
      return;
    }
    if (batch.length === 0) return;
    // isDestroyed=false 但 render frame 已被回收（关窗/reload 竞态）时
    // Electron 的 send 会抛 "Render frame was disposed"——尽力而为，吞掉即可。
    try {
      this.target.send(IPC.engineEvent, batch);
    } catch {
      /* 渲染层帧已失效，本批丢弃（远程旁路已兜底）；队列操作同样快速失败 */
      this.failDroppedRemoteOps(batch);
    }
  }

  /** 会话元数据变更监听（返回取消函数）；persistMetas 完成时触发。 */
  onMetasChanged(listener: () => void): () => void {
    this.metaListeners.add(listener);
    return () => this.metaListeners.delete(listener);
  }

  /** 立即广播台账变更（不等 persistMetas 的 200ms 防抖落盘）。
   *  远程新建会话等跨端动作需要桌面侧栏/托盘立即出现新会话，后续防抖落盘
   *  完成时还会再触发一次 onMetasChanged，监听方按全量列表幂等应用。 */
  notifyMetasChanged(): void {
    this.emitMetasChanged();
  }

  private emitMetasChanged(): void {
    for (const listener of [...this.metaListeners]) {
      try {
        listener();
      } catch {
        /* 单个监听器异常隔离 */
      }
    }
  }

  /** 内部订阅某会话的引擎事件（返回取消函数）；赛马编排器据此观察
   *  turn.ended 推进阶段，与 renderer 事件转发互不影响。 */
  subscribe(sessionId: string, cb: (event: EngineEvent) => void): () => void {
    let set = this.localListeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.localListeners.set(sessionId, set);
    }
    set.add(cb);
    return () => {
      const cur = this.localListeners.get(sessionId);
      if (!cur) return;
      cur.delete(cb);
      if (cur.size === 0) this.localListeners.delete(sessionId);
    };
  }

  private emitLocal(sessionId: string, event: EngineEvent): void {
    const set = this.localListeners.get(sessionId);
    if (!set) return;
    for (const cb of [...set]) {
      try {
        cb(event);
      } catch {
        /* 单个监听器异常隔离，不影响其它订阅与 renderer 转发 */
      }
    }
  }

  /** 本回合正文重置点（turnText/fallback/计划文档一并清）。懒重置与工具重置
   *  共用：三处缓冲必须同口径，否则会留下半清的缓冲（正文清了、暂存还在 →
   *  transcript 把上回合产物当本回合回落交出）。
   *
   *  `keepPlanDoc`：迟到正文帧的模糊窗口（回合**已收尾**后又收到慢热引擎的收尾
   *  flush，见 RaceOrchestrator 的空产物宽限复读）—— 此时不适用「新回合作废旧
   *  产物」的口径：迟到帧是**片段**，而已收尾回合的计划文档是**完整权威产物**，
   *  清掉会让赛马把刚交卷的方案读成空/残片（即本字段要修的那类事故）。
   *  真·新回合（见过 turn.started）走全清。 */
  private resetTurnText(sessionId: string, opts?: { keepPlanDoc?: boolean }): void {
    this.turnText.set(sessionId, '');
    this.turnFallback.delete(sessionId);
    if (!opts?.keepPlanDoc) this.turnPlanDoc.delete(sessionId);
  }

  private trackTurnText(sessionId: string, event: EngineEvent): void {
    if (event.type === 'turn.started') {
      // 懒重置：先只打标记，等本回合真产出内容时才清空上回合正文，
      // 防无产出的自发回合把刚拿到的产物摧毁成空串。
      this.turnFresh.add(sessionId);
      this.turnOpen.add(sessionId);
      this.liveSnippets.delete(sessionId);
    } else if (event.type === 'text.delta') {
      // 本回合真产出 → 上回合产物与暂存一并作废（懒重置点）。
      if (this.turnFresh.delete(sessionId)) {
        this.resetTurnText(sessionId);
      }
      // 走到这里而 turnOpen 不在 = 本帧没见 turn.started，两种来源不可区分：
      // ①引擎漏发回合头（幽灵新回合）；②回合**已收尾**后的迟到 flush（慢热引擎的
      // 收尾 flush 可能晚于交卷判定，见 RaceOrchestrator 的空产物宽限复读）。
      // 后果不对称，故一律保留计划文档：保留至多让上回合方案多活一拍（幽灵回合，
      // 三家引擎实测都在回合开启点同步发 turn.started，触发需引擎自身 bug）；
      // 清掉则会把刚交卷的方案变成空/残片 —— 正是本字段要修的那类事故。
      // 不变式：turnFresh ⊆ turnOpen（同增于 turn.started；turnOpen 只在
      // turn.ended 与 turnFresh 同删）→ 此处 turnFresh 必已不在，恒为「保留」。
      // 留一条 debug 便于事后从「交接了旧方案」反查幽灵回合。
      if (!this.turnOpen.has(sessionId)) {
        if (this.turnPlanDoc.has(sessionId)) {
          log.debug('session', 'text.delta without turn.started; keeping prior turn plan document', { sessionId });
        }
        this.resetTurnText(sessionId, { keepPlanDoc: true });
        this.turnOpen.add(sessionId);
      }
      const full = (this.turnText.get(sessionId) ?? '') + event.text;
      this.turnText.set(sessionId, full);
      const snip = formatLiveTextSnippet(full);
      if (snip) {
        this.liveSnippets.set(sessionId, snip);
        this.emitLiveSnippet(sessionId, snip);
      }
    } else if (event.type === 'tool.upsert') {
      // 新工具活动开始 → 之前的正文只是过程叙述（“我先看一下…”），
      // 非最终产物；清空使 transcript 收敛为「最后一段连续正文」
      // （plan/答案主体），赛马产物交接不再被探索独白稀释。
      // 仅在回合进行中且新工具启动时重置（completed 等尾部状态更新不重置）。
      if (
        this.turnOpen.has(sessionId) &&
        (event.status === 'pending' || event.status === 'in_progress') &&
        event.toolKind !== 'compact'
      ) {
        const toolSnip = formatToolUpsert(event);
        if (toolSnip) {
          this.liveSnippets.set(sessionId, toolSnip);
          this.emitLiveSnippet(sessionId, toolSnip);
        }
        // 本回合尚无正文（工具先行）→ turnText 是上回合遗留：直接清掉，
        // 不得入暂存（否则上回合产物会伪装成本回合产出被回落采用）。
        if (this.turnFresh.delete(sessionId)) {
          this.resetTurnText(sessionId);
        } else {
          // 清空前暂存非空正文：回合若止于工具、无收尾总结，transcript 仍有
          // 本回合真实产出可回落（慢热选手被误判「未产出」的主要源头）。
          const prev = (this.turnText.get(sessionId) ?? '').trim();
          if (prev) this.turnFallback.set(sessionId, prev);
          this.turnText.set(sessionId, '');
        }
      }
    } else if (event.type === 'plan.document') {
      // 计划文档（codex 原生 Plan item / claude ExitPlanMode / opencode plan_exit /
      // kimi plan_review）**是**本回合的助手正文，只是不经 text.delta 流送达 ——
      // 它是这些引擎计划模式下「方案」的**唯一**通道（正文流只剩过程叙述），
      // 故必须进 transcript，否则交付出空串、赛马把已交卷的选手误判成
      // 「未产出内容」（2026-09-25 实测：codex 选手交出 3895 字方案、
      // turn_end=end_turn、usage 正常，赛马仍报「选手 A 未产出内容」）。
      //
      // **存独立字段 turnPlanDoc，不并入 turnText、不与正文流拼接**：计划全文是
      // 引擎声明的**权威**全文（codex 协议明示 item/plan/delta 拼接 ≠ 完成态、
      // 以 item/completed 为准，见 CodexAdapter 的 item/plan/delta 吞掉注释），
      // 而正文流在计划提交后通常只剩一句寒暄/过程叙述 —— 拼接会产出一份**不存在
      // 的文档**（实测：plan 之后一个 '已完成。' 的 text.delta 被追加进计划末尾）。
      // transcript() 见 turnPlanDoc 即整体采用（优先级高于 turnText/turnFallback）。
      // 同回合重出计划取最新全文，与消息折叠 collapsePlanDocsPerTurn 的单卡口径一致。
      // 不做 text.delta 那种 `!turnOpen` 补重置：本分支是**覆盖**语义，即便漏接
      // turn.started 也只会把上回合计划换成新计划，不会把上回合正文粘进来。
      if (this.turnFresh.delete(sessionId)) {
        this.resetTurnText(sessionId);
      }
      if (!this.turnOpen.has(sessionId)) this.turnOpen.add(sessionId);
      this.turnPlanDoc.set(sessionId, event.text);
      const snip = formatLiveTextSnippet(event.text);
      if (snip) {
        this.liveSnippets.set(sessionId, snip);
        this.emitLiveSnippet(sessionId, snip);
      }
    } else if (event.type === 'thinking.delta') {
      if (!this.turnText.get(sessionId)?.trim()) {
        const thinkSnip = formatLiveTextSnippet(event.text);
        if (thinkSnip) {
          const snip = `思考中: ${thinkSnip}`;
          this.liveSnippets.set(sessionId, snip);
          this.emitLiveSnippet(sessionId, snip);
        }
      }
    } else if (event.type === 'turn.ended') {
      this.turnOpen.delete(sessionId);
      this.turnFresh.delete(sessionId);
      this.liveSnippets.delete(sessionId);
      // 收尾正文为空但暂存非空 → transcript 将回落暂存段；每回合仅此
      // 时点留痕一次（摘要计数，正文不入日志）。
      const fallback = (this.turnFallback.get(sessionId) ?? '').trim();
      if (!(this.turnText.get(sessionId) ?? '').trim() && fallback) {
        log.debug('session', 'turn ended without closing text; transcript falls back to pre-tool segment', {
          sessionId,
          fallbackChars: fallback.length,
        });
      }
    }
  }

  /** 最新一个回合的助手正文（赛马角色间产物交接用）。优先「最后一段
   *  连续正文」；但当工具前暂存段显著更长时说明真正的产物在工具之前、
   *  收尾只是一句总结（裁判调 xd://propose 提交方案的典型模式），此时
   *  取暂存段。回合止于工具而无收尾正文时同样回落暂存段。
   *
   *  本回合若有计划文档（plan.document）则**以它为准**，整体采用、不与正文
   *  拼接 —— 那是引擎声明的权威全文（见 turnPlanDoc），计划提交后的正文流
   *  通常只剩一句寒暄/过程叙述，拼进来只会得到一份不存在的文档。 */
  transcript(sessionId: string): string {
    const final = (this.turnText.get(sessionId) ?? '').trim();
    const fallback = (this.turnFallback.get(sessionId) ?? '').trim();
    const planDoc = (this.turnPlanDoc.get(sessionId) ?? '').trim();
    // 引擎内部记账（omp 自动压缩的摘要器信封）与裸围栏碎片都不是本回合产物：
    // 前者交接给赛马会让选手把「分析这段对话」的记账当方案读（实测 8118 字符），
    // 后者是流式残片。判据与对话流过滤同源（@shared/mdFence）。
    const usable = (s: string): string =>
      s && !isEngineBookkeepingText(s) && !isFenceOnlyText(s) ? s : '';
    const p = usable(planDoc);
    if (p) return p;
    const f = usable(final);
    const b = usable(fallback);
    if (!f) return b;
    if (!b) return f;
    // 暂存段（工具前完整正文）比收尾段长 3 倍以上 → 收尾段只是一句
    // 工具后总结（"已完成。…"），真正产物在工具之前。
    if (b.length > f.length * 3) return b;
    return f;
  }

  /** 会话实时运行摘要（优先内存 liveSnippets，回退到最近 assistant 文本消息）。 */
  getLiveSnippet(sessionId: string): string | undefined {
    const live = this.liveSnippets.get(sessionId);
    if (live) return live;
    try {
      const meta = this.sessions.get(sessionId)?.meta;
      const all = this.getMessages(sessionId);
      // 赛马角色的宿主副本不是实时活动；SideChat 既有摘要行为保持不变。
      const msgs = meta?.raceId ? sliceInheritedHistory(all, meta.forkSeedCount) : all;
      for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i];
        // 记账信封 / 围栏碎片都不是「助手正在说什么」—— 回退取它们会让
        // 会话列表把引擎内部记账显示成实时活动（同 @shared/mdFence 判据）。
        if (m && m.kind === 'text' && m.text.trim() && !isEngineBookkeepingText(m.text) && !isFenceOnlyText(m.text)) {
          const snip = formatLiveTextSnippet(m.text);
          if (snip) return snip;
        }
      }
    } catch {
      // ignore
    }
    return undefined;
  }

  /** 监听会话实时输出变动（萌宠等气泡订阅）。 */
  onLiveActivity(listener: (sessionId: string, snippet: string) => void): () => void {
    this.liveActivityListeners.add(listener);
    return () => this.liveActivityListeners.delete(listener);
  }

  private emitLiveSnippet(sessionId: string, snippet: string): void {
    const now = Date.now();
    if (now - this.lastLiveSnippetEmit < 150) return;
    this.lastLiveSnippetEmit = now;
    for (const listener of this.liveActivityListeners) {
      try {
        listener(sessionId, snippet);
      } catch {
        // ignore
      }
    }
  }

  /** 赛马交接/计时用的引擎身份（引擎 id + 引擎侧会话 id）；会话不存在 → undefined。 */
  engineRef(sessionId: string): { engine: EngineId; engineSessionId?: string } | undefined {
    const m = this.sessions.get(sessionId)?.meta;
    return m ? { engine: m.engine, engineSessionId: m.engineSessionId } : undefined;
  }

  /** 赛马费用估算用的会话模型名（用户选择值，可能为 claude 别名槽位，
   *  调用方须经 SessionManager.normalizeModelName 归一）；会话不存在 → undefined。 */
  sessionModelOf(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.meta.modelId;
  }

  /** Builder 改动的文本摘要（供审计角色对照 diff）；无改动返回空串，
   *  占位文案由调用方（auditPrompt）决定。先等在途的回合末改动扫描落地：
   *  shell 写文件无 fileChange 事件，归属靠影子快照 diff（有耗时），不等
   *  就会拿到「改动尚未归档」的空摘要（2026-08-08 审计误判 FAIL 的根因）。 */
  async changesDigest(sessionId: string): Promise<string> {
    await (this.scanSettle.get(sessionId) ?? Promise.resolve()).catch(() => {});
    // 审计摘要只取 Builder 自己的台账 —— 若 Builder 会话后来又被当作其它
    // 赛马的宿主，归并视图会混入嵌套赛马的改动，污染审计输入。
    //
    // 取数走 auditList（宽召回）而非 list（保守）：共享 cwd 下 Builder 的写入
    // 常被并发会话的台账先持有，保守口径恒不认领 → 摘要残缺 → 审计对缺失主体
    // 的证据判 FAIL，修复回环空转至配额耗尽（2026-08-19 事故：四轮摘要恒为
    // 2 个文件而实际写了 +791 行）。审计要「全」，回退要「准」，两条轨分账。
    const s = this.sessions.get(sessionId);
    if (!s) return '';
    const { entries, widened } = await this.changes.auditList(sessionId, s.meta.cwd);
    if (!entries.length) return '';
    const body = entries
      .map((c) => `${c.status === 'accepted' ? '✓' : c.status === 'added' ? 'A' : c.status === 'deleted' ? 'D' : 'M'} ${c.path} (+${c.adds}/-${c.dels})${c.status === 'accepted' ? ' [已接受]' : ''}`)
      .join('\n');
    if (!widened) return body;
    // 宽召回会夹带「本会话工具窗口内、但归属被别会话台账持有」的文件 —— 可能是
    // 并行会话的写入。如实标注条数，交审计员对照方案核实归属，而不是让摘要冒充铁证。
    // 措辞必须说清 widened 是**补入**条数（清单总行数 ≥ widened）：写成「以上共 N 项」
    // 会与可见行数矛盾，误导审计员低估证据规模。
    return `${body}\n\n${L(
      `（注：以上清单中有 ${widened} 项是按「本会话各回合写窗口内的全部变化」补入的，归属存疑，可能属于并行会话的写入；请对照最终方案核实归属，勿据此直接判「越权写入」）`,
      `(Note: ${widened} entr${widened === 1 ? 'y' : 'ies'} in the list above ${widened === 1 ? 'was' : 'were'} added from all write windows of this session's turns; ${widened === 1 ? 'its attribution is' : 'their attributions are'} uncertain and may belong to parallel sessions. Verify ownership against the final plan rather than judging "unauthorized writes" from this digest alone.)`,
    )}`;
  }

  private require(sessionId: string): LiveSession {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`unknown session: ${sessionId}`);
    return s;
  }

  /** 刷新该会话自身的 updatedAt 后落盘 —— 仅限真实对话活动（prompt 派发、
   *  回合开跑/结束）调用；置顶/锁定/归档/已读/重命名/模型/思考/权限/工作区/
   *  切引擎等展示态与配置操作一律直接 persistMetas()，绝不刷「最近活动时间」。
   *  只刷本体：fork / 切引擎子分支的活动不再沿 parentId 链物理改写祖先的
   *  updatedAt —— 「最近活动时间」属于真实发生对话的那个会话，父卡片不该
   *  显示「刚刚」（旧实现整链覆写导致父卡时间失真并顶到「已完成」列首）。
   *  排序期的家族冒泡（computeFamilyTimestamps，list() / search() / 托盘）
   *  负责让有新进展的分支所在整棵树浮到顶层，父级自身时间保持真实。
   *  渲染层 chatStore 同规则镜像。 */
  private touch(meta: SessionMeta): void {
    meta.updatedAt = Date.now();
    this.persistMetas();
  }

  /** 纯聊天会话的 scratch 目录根（应用自管，非用户工作区）。 */
  private scratchRoot(): string {
    return join(app.getPath('userData'), 'scratch');
  }

  /**
   * 会话删除时清理其自管产物（仅 `delete()` 调用；**不可**挂 `close()`）：
   *
   *  · `scratch/<id>/`（纯聊天会话 cwd）—— 判据与影子 git 同款：**该 cwd 无其他
   *    存活会话引用**才删。fork / sidechat / 换引擎分支都继承父 cwd
   *    （见 fork 的 `cwd = src.meta.cwd`），删父会话时分支可能仍在用同一目录；
   *    归档会话也占引用（setArchived 只改 meta、会话仍在 sessions 里）。
   *    路径比较一律走 `workspacePathKey` 归一（Windows 大小写/斜杠差异会让裸
   *    `===` 漏判，同 isScratchChatDir 的既有写法）。
   *  · `browser-payloads/<sid>/`（browser 大载荷落盘）—— **必须挂 delete 而非
   *    close**：其绝对路径被写进工具结果正文（BrowserService.spillPayloadResult），
   *    随消息历史持久化；undo 走 close 且消息仍在，删了会让用户回看历史时指向
   *    不存在的文件。目录名用 BrowserService 同款 sanitize 规则（两边必须同源，
   *    否则永远删不到）。
   *
   * 失败一律只记日志：会话已删，产物残留不该回滚删除本身。
   */
  private removeSessionArtifacts(meta: SessionMeta): void {
    // scratch：cwd 末引用判定（chat 模式才有 scratch；work 模式 cwd 是用户目录，
    // 绝不能碰）。
    // 不变量：会话一旦被 `setSessionWorkspace` 加根就会转成 chatMode='work'
    //（见该方法），从而脱离 scratch 管辖 —— 所以「别人把 scratch/<A> 加为额外根」
    // 这种理论共享面不存在，只需比对 meta.cwd 一个维度。
    const cwd = meta.cwd;
    if (cwd && this.isScratchChatDir(meta) && ![...this.sessions.values()].some((x) => x.meta.cwd && workspacePathKey(x.meta.cwd) === workspacePathKey(cwd))) {
      try {
        rmSync(cwd, { recursive: true, force: true });
        log.info('session', 'scratch dir removed (last session of cwd deleted)', { sessionId: meta.id, cwd });
      } catch (err) {
        log.warn('session', 'scratch dir removal failed', { sessionId: meta.id, cwd }, err instanceof Error ? err : undefined);
      }
    }
    // browser 大载荷目录（sanitize 规则与 BrowserService.spillPayload 同源）。
    try {
      const dir = join(app.getPath('userData'), 'browser-payloads', meta.id.replace(/[^A-Za-z0-9_-]/g, '_') || 'anon');
      rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      log.warn('session', 'browser payload dir removal failed', { sessionId: meta.id }, err instanceof Error ? err : undefined);
    }
  }

  private scratchDirOf(id: string): string {
    return join(this.scratchRoot(), id);
  }

  private makeScratchDir(id: string): string {
    const dir = this.scratchDirOf(id);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  private get metaFile(): string {
    return join(this.userDataDir, 'sessions.json');
  }

  /** sessions.json 防抖 + 异步原子写：状态变更频繁但无需每次同步阻塞
   *  事件循环；退出时由 disposeAll 强制 flush。 */
  private persistMetas(): void {
    if (this.persistMetasTimer) return;
    this.persistMetasTimer = setTimeout(() => {
      this.persistMetasTimer = null;
      void this.persistMetasNow();
    }, 200);
  }

  private persistMetasNow(): Promise<void> {
    const file = this.metaFile;
    const run = async (): Promise<void> => {
      try {
        await writeJsonAtomic(file, this.list());
      } catch (err) {
        log.error('session', 'persist sessions.json failed', { count: this.sessions.size }, err);
      }
    };
    const next = this.metaWriteChain.then(run, run);
    this.metaWriteChain = next;
    next.finally(() => this.emitMetasChanged()).catch(() => {});
    return next;
  }

  private loadPersistedMetas(): void {
    try {
      if (!existsSync(this.metaFile)) return;
      const metas = JSON.parse(readFileSync(this.metaFile, 'utf8')) as SessionMeta[];
      let engineMigrated = false;
      let permissionModeMigrated = false;
      for (const meta of metas) {
        // 引擎正名迁移（幂等）：旧 id `omp-rpc` → `omp`（2026-10-21）。
        // 必须先于 planModeSupported：omp 无 plan 轴（PLAN_MODE_SUPPORT=false）。
        // **保留 engineSessionId**：两条协议壳跑的是同一个 omp 二进制，旧 ACP 会话 id
        // 就是 omp 会话文件 UUID（`_<id>.jsonl`，见 ompCodec / ompSessionStorage）。
        // `resolveOmpResumeTarget` 会把它解回会话文件续接；解不出（布局未证实/
        // 文件已删/cwd 失配）时 wasResume 仍为真，startRuntimeInner 的「resume 静默
        // 降级」分支把本地历史写进 contextSeed —— 两条路都不会无声失忆。
        // 若在这里删掉，wasResume/priorEngineSessionId 双双为空，降级补种永不触发：
        // 升级后首启是空白引擎会话、历史不重播（UI 却仍显示历史）→ 模型静默失忆。
        if ((meta.engine as string) === LEGACY_ENGINE_ID_OMP_RPC) {
          meta.engine = 'omp';
          // 会话级子代理模型覆盖按引擎键存放（读取端一律取
          // subagentOverrides[meta.engine]，见本文件 5881 / remoteService 1469）。
          // 只改 engine 不搬键 = 升级后静默回落 inherit，用户配置丢失。
          // 合并口径：旧键（RPC 时代）在后覆盖，ACP 时代独有的 slug 原样保留。
          const overrides = meta.subagentOverrides as unknown as
            | Record<string, Record<string, string> | undefined>
            | undefined;
          const legacyOverrides = overrides?.[LEGACY_ENGINE_ID_OMP_RPC];
          if (overrides && legacyOverrides && typeof legacyOverrides === 'object') {
            const targetOverrides = overrides.omp;
            overrides.omp = {
              ...(targetOverrides && typeof targetOverrides === 'object' ? targetOverrides : {}),
              ...legacyOverrides,
            };
            delete overrides[LEGACY_ENGINE_ID_OMP_RPC];
          }
          engineMigrated = true;
        }
        // 更早的 ACP 会话（id 本来就是 `omp`，无需改名）会带着 ACP 时代的能力快照：
        // goal 与 steer 两位置 false（RPC 面两者都是 native → true）。留着会让广播 UI
        // 在首启刷新前显示陈旧能力；清掉后回落引擎能力表（capabilities 在
        // startRuntimeInner 首次启动时按实例实况重算）。
        if (meta.engine === 'omp' && meta.capabilities && !meta.capabilities.goal && !meta.capabilities.steer) {
          delete meta.capabilities;
          engineMigrated = true;
        }
        // 旧数据迁移：单枚举时代的 permissionMode:'plan' → default 权限 + planMode:true。
        if ((meta.permissionMode as string) === 'plan') {
          meta.permissionMode = 'default';
          meta.planMode = true;
        }
        // 权限档迁移：旧全局默认（auto/yolo）可能给 Pi 留下其不支持的档 —— Pi 核心
        // 没有权限面，值域只有 default。载入即收敛并落盘，否则重启后 adapter 未启动
        // 的窗口期会继续把不可用档投影给双端（M6 审查：手机端可发起不支持的 setMode）。
        const normalizedPermissionMode = normalizePermissionMode(meta.engine, meta.permissionMode);
        if (normalizedPermissionMode !== meta.permissionMode) {
          meta.permissionMode = normalizedPermissionMode;
          permissionModeMigrated = true;
        }
        meta.planMode = meta.planMode === true && planModeSupported(meta.engine, meta.agentPreset);
        // 旧数据迁移：锁定字段缺省 = 未锁定。
        meta.locked = meta.locked === true;
        // 旧数据迁移：无会话级目录快照时，从工作区实体 / cwd 回填。
        if (meta.chatMode === 'work' && !meta.workspaceRoots?.length) {
          const ws = meta.workspaceId
            ? this.settings.get().workspaces.find((w) => w.id === meta.workspaceId)
            : undefined;
          meta.workspaceRoots = ws?.folders.length
            ? [...ws.folders]
            : meta.cwd
              ? [meta.cwd]
              : undefined;
        }
        // Engine processes did not survive the restart — mark closed until resumed.
        // 上次仍在执行/待回答的会话 = 被重启打断：置未读，让侧栏有醒目
        // 提示，用户不会把半截任务误当已完成。
        const wasActive =
          meta.status === 'running' || meta.status === 'awaiting' || meta.status === 'starting';
        const alreadyRead = meta.unread === false;
        this.sessions.set(meta.id, {
          // 重启前仍活跃的会话 = 被打断：置 closed + 未读 + interrupted 标记，
          // 总控台/侧栏据此展示「被打断」；用户续跑（prompt）时清除。
          meta: {
            ...meta,
            status: 'closed',
            unread: meta.unread || wasActive,
            // 兼容旧版已读状态：已读会话不应再保留被打断标记。
            interrupted: wasActive
              ? { at: meta.updatedAt || Date.now() }
              : alreadyRead
                ? undefined
                : meta.interrupted,
          },
          adapter: undefined,
          adapterLastUsedAt: 0,
          bgAlive: 0,
          bgPending: 0,
        });
      }
      if (engineMigrated || permissionModeMigrated) this.persistMetas();
      log.info('session', 'persisted sessions restored', { count: this.sessions.size });
    } catch (err) {
      log.error('session', 'load sessions.json failed', undefined, err);
    }
  }
}

/**
 * 收敛上次运行遗留的“进行中”状态：app 退出/崩溃时，引擎进程被杀，
 * 持久化历史里的 tool_call 转圈、待处理授权、进行中计划项永远不会再有
 * 后续事件，重启后必须按终态渲染，否则界面永远停在加载中。
 */

/** 加载期整理的**唯一入口**（消息库注入此函数，见 `MessageStore` 的
 *  `MessageLoadReconcile`）：把各格历史收敛按固定次序串起来 —— 每格无命中时
 *  原样返回，任一格有改动即标脏、随下次快照落地（读路径不回写磁盘）。
 *
 *  次序有依赖：用量口径修复必须最先跑（它改写的是随后所有统计的输入）。 */
function reconcileLoadedMessages(
  messages: UnifiedMessage[],
  sessionCreatedAt?: number,
  raceById?: (raceId: string) => RaceGroup | undefined,
): UnifiedMessage[] {
  const repaired = repairCumulativeClaudeUsage(messages, sessionCreatedAt);
  // 次序：累计修复（claude 的累计↔增量）**先**跑 —— 它会重算总量与逐段值，
  // 若先做上行归一，它的 Σ段 判据会看到被改写过的输入。上行口径修复排在其后，
  // 判据对「累计修复写出的 total 陈旧」形态（B 类）正是为此而设。
  const normalized = repairUsageInputNormalization(repaired);
  const reconciled = reconcilePersistedMessages(reconcileOmpToolPlaceholderHistory(normalized));
  // 赛马结果卡交付态对齐排最后：它依赖前面几格已把消息结构收敛稳定
  //（早跑的话后续格再改 text 会让「交付段已最新」的判定失效，白标一次脏）。
  return raceById ? healRaceResultCards(reconciled, raceById) : reconciled;
}

/** 卡片现有交付字段是否已与目标一致（去重与改写判定共用）。 */
function sameDelivery(
  m: UnifiedMessage,
  d: { delivered: boolean; overridden?: boolean; auditPassed: boolean; repairRound: number; version: number },
): boolean {
  const r = m.kind === 'user' ? m.raceResult : undefined;
  if (!r) return false;
  return (
    !!r.delivered === d.delivered &&
    !!r.overridden === !!d.overridden &&
    !!r.auditPassed === d.auditPassed &&
    r.repairRound === d.repairRound &&
    r.version === d.version
  );
}

/** 赛马权威终局态 → 卡片交付字段（**判据只走 `raceOutcome`**，不直读
 *  `delivered`/`outcome` 原始字段：旧盘数据无 `outcome`，直读会走错回落分支）。
 *  权威缺某项（如中止于审计前没有 `audit`）时保留卡上原值，不凭空造。 */
function raceDeliveryFromAuthority(
  g: RaceGroup,
  outcome: RaceOutcome,
  fallback: { auditPassed: boolean; repairRound: number; version: number; finalPlan: string },
): { delivered: boolean; overridden?: boolean; auditPassed: boolean; repairRound: number; version: number; finalPlan: string } {
  return {
    delivered: outcome === 'delivered' || outcome === 'overridden',
    overridden: outcome === 'overridden' ? true : undefined,
    auditPassed: g.audit ? g.audit.passed : fallback.auditPassed,
    repairRound: typeof g.repairRound === 'number' ? g.repairRound : fallback.repairRound,
    version: g.finalPlanVersion || fallback.version,
    finalPlan: g.finalPlan || fallback.finalPlan,
  };
}

/**
 * 加载期收敛：赛马结果卡的交付态对齐 + 同 raceId 去重。
 *
 * 为什么必须收敛历史：卡片此前只在**渲染层视图**里被"合并"改写（人工放行后
 * 视图对了、落库仍是「未交付」），渲染层一重启就水合回旧态；视图冷时还会走
 * append 落出**第二张同 raceId 的卡**（本机实证：宿主 `1dc760a8-…` 里同一
 * raceId 并列两张）。消息库是权威真源，渲染层不做视图层改判（契约 210），
 * 故一律在加载期就地收敛，结果标脏随下次快照落盘（读路径不回写磁盘）。
 *
 * 只删/改 **user 卡**，绝不碰 `turn_end`、助手正文或任何其它消息。
 * 幂等：跑第二遍时卡片已与权威一致、交付段已是最新 → 原样返回不标脏。
 * 权威缺失（races.json 已清 / 跨机中继拿不到）→ 视为 unknown：不改、不标脏，
 * 下次加载仍可补（**不缓存 negative 结果**）。
 */
function healRaceResultCards(
  messages: UnifiedMessage[],
  raceById: (raceId: string) => RaceGroup | undefined,
): UnifiedMessage[] {
  const byRace = new Map<string, number[]>();
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    const raceId = m.kind === 'user' ? m.raceResult?.raceId : undefined;
    if (!raceId) continue;
    const arr = byRace.get(raceId);
    if (arr) arr.push(i);
    else byRace.set(raceId, [i]);
  }
  if (byRace.size === 0) return messages;

  const drop = new Set<number>();
  const replace = new Map<number, UnifiedMessage>();
  for (const [raceId, idxs] of byRace) {
    const g = raceById(raceId);
    if (!g) continue; // 权威缺失：unknown，不改不标脏
    const outcome = raceOutcome(g);
    if (!outcome) continue; // 未终结：不该有终局交付态，不动
    const lastIdx = idxs[idxs.length - 1]!;
    const last = messages[lastIdx]! as Extract<UnifiedMessage, { kind: 'user' }>;
    const target = raceDeliveryFromAuthority(g, outcome, {
      auditPassed: last.raceResult!.auditPassed,
      repairRound: last.raceResult!.repairRound,
      version: last.raceResult!.version,
      finalPlan: last.raceResult!.finalPlan,
    });
    // 保留哪张：与权威态一致的**最后一张**（多张一致时取最近）；都不一致时
    // 取最后一张 —— 它是最近一次交付的产物，其余属被取代的历史卡。
    const consistent = idxs.filter((i) => sameDelivery(messages[i]!, target));
    const keep = consistent.length > 0 ? consistent[consistent.length - 1]! : lastIdx;
    for (const i of idxs) if (i !== keep) drop.add(i);
    const card = messages[keep]! as Extract<UnifiedMessage, { kind: 'user' }>;
    const text = rewriteRaceResultReportDelivery(card.text, { prompt: '', ...target });
    if (!sameDelivery(card, target) || text !== card.text) {
      replace.set(keep, { ...card, raceResult: { ...card.raceResult!, ...target }, text });
    }
  }
  if (drop.size === 0 && replace.size === 0) return messages;
  const out: UnifiedMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (drop.has(i)) continue;
    out.push(replace.get(i) ?? messages[i]!);
  }
  return out;
}

function reconcilePersistedMessages(messages: UnifiedMessage[]): UnifiedMessage[] {  let changed = false;
  const out: UnifiedMessage[] = [];
  for (const m of messages) {
    // 影子 git 判拒的历史系统公告剥离（旧实现把它写进消息流，且去重集合是
    // 进程内的，每次启动重刷一遍 —— 本机实测单会话最多堆 4 条）。判拒现在由
    // 工作区级状态面表达（渲染层行条 / 手机端 pill），历史行必须清掉。
    if (m.kind === 'system' && isLegacyShadowRefusalNote(m.text)) {
      changed = true;
      continue;
    }
    // 切模型超窗公告的历史剥离（同一形态的历史事故，2026-09-30 收口）：超窗是
    // 派生状态（随模型窗口/压缩实时翻转），现由输入框上方行条按 `isContextOverflow`
    // 呈现 —— 旧实现写进消息流的那些行会让用户换回大模型后仍看到「已超过新模型窗口」。
    // 只清历史、不新增；幂等（判据只认开头，剥完再跑不再命中）。
    if (m.kind === 'system' && isLegacyContextOverflowNote(m.text)) {
      changed = true;
      continue;
    }
    // 历史误写入消息流的**瞬态 UI 反馈**公告剥离（2026-10-01 收口，契约 306）：
    // 文件链接解析/打开失败 + 切引擎 / 压缩 / 中止 / 回退 / 切模型 / 子代理角色 /
    // Goal 操作 / 导出回执等「只对刚刚那一次点击有意义」的句子，现归属全局 Toast
    //（showToast），历史行必须清掉，否则翻旧对话是一串与上下文无关的报错。
    // 判据只认精确前缀（@shared/legacyNotes 单一真源），用户正文里引用这些句子
    // 不受影响；会话事实类公告（赛马交付 / 自动切号 / 上下文降级披露）刻意不在
    // 清单内，见该模块的保留面说明。search 的磁盘直读路径用同一判据过滤（剥离
    // 只标脏不等写盘，残留行会留在文件里）。
    if (m.kind === 'system' && isLegacyStrippedNote(m.text)) {
      changed = true;
      continue;
    }
    out.push(m);
  }
  const healed = out.map((m) => {
    // opencode 回归期（60f389c37）落盘的坏上下文水位：把「会话生命周期累计计费量」
    // 写进了 `turn_end.usage.contextUsed`（实测 15.5M~45.1M，窗口仅 1M）——那会被
    // 种子尾扫（`usageSeedFromMessages`）当水位贴回上下文环，造成「45.15M 已超出
    // 1M 窗口」假超窗。**只清历史、不新增**（契约 306），按**引擎定点**（仅
    // opencode）+ 双条件判据（`@shared/usageSeed` 单一真源）。幂等：清完
    // `contextUsed` 为 undefined，不再命中。
    //
    // 「turn_end 必带 engine」是**本机普查结论**（2026-10-04 扫 693 份消息文件
    // 的 4,831 条 turn_end 全部带 engine），**非永久不变量** —— 故收敛不独赖它：
    // 读侧还有两道**无引擎判定**的兜底（`usageSeedFromMessages` 尾扫跳过、
    // `rowSegments` 绝对值过滤），engine 字段缺失的历史脏行对环与计价依然被拦。
    if (
      m.kind === 'turn_end' &&
      m.engine === 'opencode' &&
      isImplausibleContextUsed(m.usage?.contextUsed, m.usage?.contextMax)
    ) {
      changed = true;
      return { ...m, usage: { ...m.usage, contextUsed: undefined, contextMax: undefined } };
    }
    if (m.kind === 'tool_call' && (m.status === 'pending' || m.status === 'in_progress' || m.status === 'proposed')) {
      changed = true;
      // 被重启打断 ≠ 工具真的报错：用 canceled 与 failed 区分（灰色而非红色）。
      // proposed（omp 两阶段编辑预览待确认）重启后同样永无后续 → 收敛。
      // 工作流卡的聚合视图必须**同批**收口：只改卡状态会留下「已取消 + 成员行永久
      // 转圈」的卡（成员结局只写在视图里，双端成员行都读它）。
      const canceled = { ...m, status: 'canceled' as const };
      return healWorkflowCardMessage(canceled) ?? canceled;
    }
    // 工作流卡的历史分叉：消息已是终态、聚合视图却仍停在途 / 成员仍 running（claude
    // `task_notification` 旧实现只写 run 状态、不落定在途成员）。判据与结局映射全在
    // `@shared/workflowSettle`（与 DSH `run-end`、中止折叠同一份真源），幂等 ——
    // 已干净的卡原样返回；后台工作流在 run 期间消息状态恒为在途，故不会误伤（契约 434）。
    if (m.kind === 'tool_call') {
      const healed = healWorkflowCardMessage(m);
      if (healed) {
        changed = true;
        return healed;
      }
    }
    if ((m.kind === 'permission' || m.kind === 'ask_user') && m.answeredOptionId === undefined) {
      changed = true;
      return { ...m, answeredOptionId: '__cancelled__' };
    }
    if (m.kind === 'plan' && m.entries.some((e) => e.status === 'in_progress')) {
      changed = true;
      return {
        ...m,
        entries: m.entries.map((e) => (e.status === 'in_progress' ? { ...e, status: 'pending' as const } : e)),
      };
    }
    if ((m.kind === 'text' || m.kind === 'thinking') && m.streaming) {
      changed = true;
      return { ...m, streaming: false };
    }
    // 用户气泡正文里残留的**引擎信封**剥离（选区/批注魔法贴序列化块 + sidechat
    // 只读护栏）：迁移前的落库口径把引擎下发文本当成了显示文本，气泡因此把整段
    // `用户引用了以下代码选区…` 渲染成用户自己说的话，undo/重发还会在它前面再拼
    // 一遍信封（双份快照）。消息库是权威真源、渲染层不做视图层改判（契约 210），
    // 故只在加载期就地收敛。判据零启发式（开头逐字节命中 + 与已登记快照重新序列化
    // 逐字节相等），命中不了原样返回。幂等：剥完再跑开头已不是信封。
    if (m.kind === 'user') {
      const stripped = stripUserDisplayPrefix(m.text, m.selections);
      if (stripped !== m.text) {
        changed = true;
        return { ...m, text: stripped };
      }
    }
    // 老命令卡的历史回显剥离（就地收敛，与适配器的新数据口径同源同函数）。
    if (m.kind === 'tool_call' && m.toolKind === 'execute') {
      const healed = healLegacyCommandEcho(m);
      if (healed) {
        changed = true;
        return healed;
      }
    }
    // 误标为成功的**压缩失败卡**改判（加载期收敛，契约 278「历史坏数据一律走加载期
    // 收敛」）。omp 适配器修复前把引擎的 `Compaction failed: …` 回执硬编码成
    // `status:'completed'`，落库即「失败的卡装着成功的状态」。
    // 判据用**失败签名**（`isCompactionFailureText`）而非「标题不可解析」：后者集合更大，
    // 会把「修复前 catch-all 在合法成功回执 `Compaction complete.` 上写下的卡」一起翻红，
    // 等于用一次假失败替换掉原来的假成功。旧实现的 catch-all 把**整段缓冲**当标题，
    // 故历史失败卡带 `Compaction failed:` 前缀，签名可命中。
    // 只翻 status、**不改标题** —— 标题就是引擎原文，正是卡片失败分支要铺的「原因行」。
    // 幂等：翻过之后状态已是 failed，不再命中。空标题卡不判定（无从判断，交通用收敛）。
    if (m.kind === 'tool_call' && m.toolKind === 'compact' && m.status === 'completed' && isCompactionFailureText(m.title)) {
      changed = true;
      return { ...m, status: 'failed' as const };
    }
    return m;
  });
  const hoisted = hoistLateQuestionPreamble(healed);
  const merged = mergeSplitSegments(hoisted);
  return changed || hoisted !== healed || merged.length !== hoisted.length ? merged : messages;
}

/** 用户消息正文里**引擎前缀**的剥离（加载期收敛的一格）。
 *
 *  两类前缀都只在「发送那一刻随请求下发」的意义上存在，落库后毫无价值：
 *  ① 选区/批注魔法贴的序列化信封（`serializeSelections` 产出）——判据是
 *     「开头逐字节命中 + 与消息自带的 selections 重新序列化逐字节相等」；
 *  ② sidechat 只读护栏（`SIDECHAT_GUARD`，渲染层为 kimi/opencode 分支逐条前置）——
 *     判据是开头逐字节命中（只有该分支的提问会带它）。
 *  两条判据都零启发式、命中不了原样返回；**顺序固定**：先剥护栏（它在最外层），
 *  再剥信封。幂等：剥完再跑开头已不是任一前缀。
 *  与发送侧同源：渲染层 `sendPromptTo` 的 `enginePrefix` + 信封拼装顺序一致。 */
function stripUserDisplayPrefix(text: string, selections?: ChatSelection[]): string {
  let out = text;
  const guardPrefix = `${SIDECHAT_GUARD}\n\n`;
  if (out.startsWith(guardPrefix)) out = out.slice(guardPrefix.length);
  return stripSelectionEnvelope(out, selections);
}

/** 老命令卡的**历史回显**剥离（加载期收敛的一格，与适配器新数据口径同源同函数）。
 *
 *  成因：omp 的 ACP mapper 把「回显段 + 真实结果」两段合进 `content`，适配器旧版
 *  原样拼进 `content.text` —— 展开区因此把命令行排了三遍（卡面 title、COMMAND 段、
 *  输出头部）。适配器已在新数据入口剥掉（ACP 时代为 `OmpAdapter.mapToolContent`；omp 面走共享的
 *  `stripEchoedCommand`），但**已落盘的
 *  历史行**只有走这条加载期收敛才会消失：消息库是权威真源，渲染层不做视图层改判
 *  （契约 210）。本机实测 14612 行（逐字节无损、0 残留空正文、0 非幂等；omp 独占，
 *  claude/codex/kimi/dsh/opencode 零命中）。
 *
 *  判据沿用 `stripEchoedCommand`（逐字节相等 + 换行边界，无启发式）：
 *  候选优先 content.command（首帧登记的命令原文），其次 title —— 老数据里相当一部分
 *  卡没有 command 键（首帧未落该字段），而 title 此时正是引擎原始命令行；
 *  两者都拿不到（或都不命中）即原样返回，绝不猜。
 *  幂等：剥完再跑一次必然无命中（回显段已不在头部）。 */
function healLegacyCommandEcho(m: Extract<UnifiedMessage, { kind: 'tool_call' }>): UnifiedMessage | undefined {
  const text = m.content?.text;
  if (!text) return undefined;
  const candidates = [m.content?.command, m.title].filter((c): c is string => !!c);
  if (candidates.length === 0) return undefined;
  for (const command of candidates) {
    const stripped = stripEchoedCommand(text, command);
    if (stripped !== text) return { ...m, content: { ...m.content, text: stripped } };
  }
  return undefined;
}

/** 相邻同 turn 的 text/thinking 碎段并回一条 —— 渲染层 foldMessage 曾在工具/
 *  计划就地刷新时误收尾流式段（kimi 对运行中工具高频推 tool_call_update 触发），
 *  把一条回复切成几十条碎消息（正文中字被劈开）。正常流程下同 turn 相邻同种段
 *  只可能来自该 bug（段间必隔其它消息），合并无损。 */
function mergeSplitSegments(messages: UnifiedMessage[]): UnifiedMessage[] {
  const out: UnifiedMessage[] = [];
  for (const m of messages) {
    const last = out[out.length - 1];
    if (
      last?.kind === 'text' &&
      m.kind === 'text' &&
      last.turnId === m.turnId &&
      !last.streaming &&
      !m.streaming &&
      !!last.planDoc === !!m.planDoc
    ) {
      out[out.length - 1] = { ...last, text: last.text + m.text };
    } else if (
      last?.kind === 'thinking' &&
      m.kind === 'thinking' &&
      last.turnId === m.turnId &&
      !last.streaming &&
      !m.streaming
    ) {
      out[out.length - 1] = { ...last, text: last.text + m.text, durationMs: m.durationMs ?? last.durationMs };
    } else {
      out.push(m);
    }
  }
  return out;
}

// ------------------------------------------------------------ history seed
//
// 跨引擎切换 / fork 降级 / 回退重播的上下文种子序列化已抽到 historySeed.ts
// （纯函数，可单测）；本文件只保留会话侧接线：转写历史图片（transcribe
// HistoryImages）→ serializeHistory 注入描述 → 写入 contextSeed。
// 接线点：forkToEngine（引擎切换）、fork（降级重放）、undoRevert（回退重播）。

/** fork / 切引擎复制历史前，给缺模型快照的旧 turn_end 行冻结复制时刻的模型：
 *  否则这些行在分支会话里会回退到分支当前模型 —— 后续再切模型/引擎时，
 *  旧历史费用会被错误归到新模型。新数据带 resolvedModel/modelId 快照，原样不动。 */
function freezeTurnModelSnapshots(history: UnifiedMessage[], fallbackModel: string): UnifiedMessage[] {
  if (!fallbackModel) return history;
  return history.map((m) =>
    m.kind === 'turn_end' && !m.resolvedModel && !m.modelId ? { ...m, modelId: fallbackModel } : m,
  );
}

/** 读取 claude --mcp-config JSON 文件的 mcpServers map（遗留合并源；解析失败
 *  记 warn 并返回 undefined，不阻塞会话创建）。 */
function readMcpServersFile(path: string, sessionId: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { mcpServers?: Record<string, unknown> };
    return parsed.mcpServers ?? {};
  } catch (err) {
    log.warn('extension.mcp', 'user claudeMcpConfig parse failed, skipped', { path, sessionId }, err);
    return undefined;
  }
}

function formatToolUpsert(event: Extract<EngineEvent, { type: 'tool.upsert' }>): string {
  if (event.title?.trim()) {
    const t = event.title.trim();
    return t.length > 36 ? `${t.slice(0, 36)}…` : t;
  }
  const name = event.toolName || event.toolKind;
  if (name) {
    if (name === 'bash') return '正在执行终端命令…';
    if (name === 'edit' || name === 'write') return '正在编辑文件…';
    if (name === 'read') return '正在读取代码文件…';
    if (name.includes('browser')) return '正在操作浏览器…';
    if (name.includes('computer')) return '正在操作桌面界面…';
    return `正在调用工具: ${name}`;
  }
  return '正在执行工具调度…';
}

function formatLiveTextSnippet(raw: string, maxLen = 60): string {
  if (!raw) return '';
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('```') && !l.startsWith('---'));
  if (lines.length === 0) return '';
  const tail = lines[lines.length - 1] ?? '';
  const cleaned = tail.replace(/^#+\s*/, '').replace(/[*_`~>]/g, '').trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned;
}

/**
 * 开塔前置校验 —— **防止引擎静默改写用户主检出**。
 *
 * 引擎 `AgentTowerService.prepareUserBase` 对「base 分支不存在」的处理不是报错，
 * 而是 `git checkout -b <base>` **切走用户当前主检出**，再把检出里所有未提交改动
 * `commitPaths` 成一个 commit（`towerService.ts:391-410` 的 `createBaseBranch`）。
 * 更狠的是 `store.ensureRepository`：目录**根本不是 git 仓库**时会 `git init`
 * 并把所有文件提交（`store.ts:281-299`）。
 *
 * 这与本仓「主仓工作树零接触原则」（AGENTS.md：隔离检出必须落盘在源码仓库之外、
 * 绝不污染用户主工作树）**直接冲突**。引擎侧唯一的校验 `assertLocalBaseBranch`
 * 只在「塔已存在且 base 相同」时才调用（`towerService.ts:367-370`），**首次开塔
 * 完全不校验** —— 故这道闸门必须由我们在下发之前把住。
 *
 * 校验两条（都只读 git，不碰工作树）：
 *   ① 该目录是 git 仓库内 —— 否则拒绝（引擎会 git init + 全量提交）。
 *   ② base 分支在本地**已存在** —— 否则拒绝并引导用户先建分支。
 *      分支存在时引擎走 `store.init()` 分支，**不切检出、不提交任何东西**。
 *
 * 未提交改动**不阻断**（分支存在时引擎不会碰它）—— 只在拒绝时作为原因提示的一部分。
 */
async function assertTowerBaseSafe(cwd: string, base: string | undefined): Promise<void> {
  const want = (base ?? '').trim();
  const run = async (args: string[]): Promise<{ ok: boolean; out: string }> => {
    try {
      const { stdout } = await promisify(execFile)('git', ['-C', cwd, ...args], {
        timeout: 8000,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      });
      return { ok: true, out: String(stdout).trim() };
    } catch (err) {
      return { ok: false, out: err instanceof Error ? err.message : String(err) };
    }
  };

  const inside = await run(['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.out !== 'true') {
    throw new Error(
      L(
        '此目录不是 git 仓库：塔需要 git 工作树（每个任务一个独立检出）。引擎会在非仓库目录上自动 git init 并提交全部文件，本程序拒绝这样做 —— 请先在此目录执行 git init 并提交，或改用已有的 git 仓库。',
        'This directory is not a git repository: the tower needs a git work tree (one checkout per mission). The engine would git init it and commit everything, which this app refuses to trigger — run git init and commit first, or use an existing repo.',
      ),
    );
  }

  // 不给 base = 引擎用当前分支（已存在）→ 安全，无需校验。
  if (!want) return;

  const exists = await run(['show-ref', '--verify', '--quiet', `refs/heads/${want}`]);
  if (!exists.ok) {
    // 分支名**先截断再进文案**：这条闸门是最后一道，base 的值理论上已由下拉限定在
    // 本地分支集合内，但**不能假定**它 —— 主进程是权威边界，仍要防「漏网的长串」
    // 把提示撑爆（历史上草稿经 IME 串进自由文本框，整段正文成了分支名）。
    const shown = want.length > 60 ? `${want.slice(0, 60)}…` : want;
    throw new Error(
      L(
        `基准分支「${shown}」在本地不存在。塔不会自动建它 —— 引擎会切换你的主检出到新分支、并把当前所有未提交改动提交进去（本程序拒绝触发这种改写）。请先创建该分支（git branch <名字>），或在开塔弹层里改选一个已存在的分支。`,
        `Base branch "${shown}" does not exist locally. The tower will not create it — the engine would switch your main checkout to a new branch and commit all your uncommitted changes into it (this app refuses to trigger that rewrite). Create the branch first (git branch <name>), or pick an existing one in the tower dialog.`,
      ),
    );
  }
}

/**
 * 塔快照是否**实质变化**（决定要不要往渲染层推事件）。
 *
 * `readAt` 每次都变，**必须排除**在比较之外 —— 否则每次重读都算「变化」，
 * 会把行条/看板刷成噪声，也会让用户的关闭记忆反复失效。
 * 其余字段全量比较（塔的看板是低频数据，全量比较的代价可忽略，换来的是不漏更新）。
 */
function towerSnapshotChanged(a: TowerSnapshot, b: TowerSnapshot): boolean {
  // **全量比较、只挖掉 readAt**。刻意不逐字段手写：手写清单会与类型漂移 ——
  // 2026-10-04 对抗评审实测踩中（reviewGate 漏比 `merge`、mission 漏比 `title`/
  // `kind`/`branch`/`worktree`，而这些**都是 UI 会渲染的字段**）→ 塔只改了合并判定
  // 或任务标题时，看板**静默不刷新**，用户看到的是过期状态。
  // 塔看板是低频数据，序列化整份的代价可忽略；换来的是「新增字段自动纳入比较」。
  const strip = (s: TowerSnapshot): string => {
    const { readAt: _ignored, ...rest } = s;
    return JSON.stringify(rest);
  };
  return strip(a) !== strip(b);
}

/**
 * 该引擎事件是否是「塔刚写过磁盘」的信号（→ 需要重读快照）。
 *
 * 塔的每一个动作（`TowerInit/Plan/Spawn/Merge/Teardown/Send/Inbox/Finding/
 * Review/Mission`）都会重写 `state.json` 或追加 comms 文件，而**这些调用在
 * 消息流里完全可见** —— 所以失效信号是免费的，不需要文件监听（比 watcher
 * 简单一个数量级，且语义更准：不是「猜文件变了」，是「知道塔刚写过」）。
 *
 * **两帧都认**（`tool.call.started` 与 `tool.result`）—— 实测（对抗评审 F2）：
 * kimi 适配器原本只在 started 卡上写 `toolName`，而引擎在**执行之前**就派发 started
 *（`toolExecutorService.ts:434` vs `439`），故只认 started 会读到一个**动作前**的
 * state.json，且 result 帧不再触发 → 看板恒滞后一次塔动作（TowerInit 之后仍显
 * 「尚未初始化」）。修法：适配器 started 记名、result 复挂（`towerToolNames`），
 * 本函数两帧都命中；结果帧才是写盘之后的权威失效点。
 *
 * 重复触发不成问题：单飞 + `towerSnapshotChanged` 实质变化去重已足够。
 */
function isTowerToolEvent(event: EngineEvent): boolean {
  if (event.type !== 'tool.upsert') return false;
  const name = event.toolName ?? '';
  return /^Tower[A-Z]/.test(name);
}

