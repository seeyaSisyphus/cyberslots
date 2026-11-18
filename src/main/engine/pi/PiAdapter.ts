/**
 * PiAdapter — Pi（`@earendil-works/pi-coding-agent`）的 `EngineAdapter` 实现。
 *
 * 分层：本文件只做**生命周期 + 事件投影**；wire 类型与归一在 `./piProtocol`，
 * 传输与请求关联在 `./PiTransport`，CLI/版本/MCP 注入在 `./resolvePi`。
 * 协议帧类型不泄漏到 `SessionManager`（后者只认 `EngineEvent`）。
 *
 * 回合边界（1.4.0 官方语义，写错会静默提前收尾）：
 *   · `prompt` 的 `response` 只表示**被受理**（`data.disposition`：
 *     `started` / `queued` / `handled`），不是回合结束；
 *   · `agent_end` 只是**一次低层 run** 结束 —— 自动重试、溢出恢复、压缩、
 *     steer/follow-up 之后还会继续；
 *   · 唯一的静止边界是 `agent_settled{aborted}`。`prompt()` 只等它。
 *   · `turn_start` / `turn_end` 是**单次 assistant 响应**（含其工具循环），
 *     不是用户回合 —— 本适配器不把它们当回合边界。
 *
 * 用量口径：每条 assistant 消息的 `usage` 是**该次调用**的量（不是会话累计），
 * 故逐条 `add` 即回合总量；`message_update.usage` 是该响应的累计值，用于在途
 * 快照（差分后进 inFlight 槽，`message_end` 时清槽，绝不双计）。
 *
 * 无原生面（如实缺席，不做 no-op 冒充）：权限/计划/子代理/后台任务/goal/swarm/
 * tower/上下文丢失事件/原生文档附件/历史注入。模型与思考档切换走 1.4.0 的
 * **会话级** `set_model` / `set_thinking_level`（默认 `persist:false`，不写用户
 * 全局设置；`set_auto_compaction` / `set_auto_retry` 会写全局，**禁止调用**）。
 */

import { existsSync, mkdirSync } from 'node:fs';

import type { PermissionMode } from '@shared/types';
import { COMPACT_TOO_SMALL_EN, COMPACT_TOO_SMALL_ZH, isPiCompactTooSmallError } from '@shared/compaction';
import { L } from '../../i18n';
import { buildPiUiCard } from './piUiCard';
import { buildPiLaunchArgs } from './piAdapterInputs';
import { log } from '../../log/logger';
import { compatAudit } from '../compatAudit';
import type {
  CancelableEngineRetry,
  CommandCatalogAware,
  Compactable,
  ContextWindowAware,
  DialectCensusAware,
  EngineAdapter,
  ForkSourceable,
  Forkable,
  InFlightUsageSnapshot,
  SkillPromptable,
  Steerable,
  SteerBoundaryNotifying,
  TelemetryReadable,
} from '../EngineAdapter';
import { readInlineImageCapped } from '../imageCap';
import { readCommandBody, skillReadInstruction, substituteArgs } from '../../slash/slashService';
import {
  DEFAULT_QUESTION_KERNEL_PROFILE,
  DialectCensusTracker,
  EngineSessionPipeline,
  createLegacyKernelModes,
  defineProtocolProfile,
  type CompactionKernelController,
  type DialectCensusSnapshot,
  type EmittedEventSink,
  type ProtocolProfile,
  type ResolvedProtocolProfile,
  type RetryKernelController,
  type SubagentCardKernelController,
  type TurnLifecycleKernel,
  type TurnSettlementController,
} from '../ir';
import type { ToolCardController } from '../lifecycle/toolCardController';
import {
  QuestionFlowController,
  type QuestionSettleReason,
} from '../lifecycle/questionFlowController';
import { TurnUsageAccumulator, bucketsToBreakdown, diffBreakdown } from '../turnUsage';
import { TurnWatchdog } from '../turnWatchdog';
import { rememberPiCatalog, setPiCatalogAuthority } from './piCatalog';
import {
  clampPiThinkingLevel,
  extractPiToolEndInput,
  isAllowedPiModel,
  isPiExtensionUIRequest,
  isPiResponse,
  piModelSlug,
  piPromptDisposition,
  piThinkingLevels,
  piUsageBuckets,
  parsePiModelSlug,
  type PiEventFrame,
  type PiExtensionUIRequest,
  type PiExtensionUIResponse,
  type PiFrame,
  type PiModel,
  type PiSessionState,
  type PiSessionStats,
  type PiThinkingLevel,
  type PiUsage,
} from './piProtocol';
import {
  decodePiCommandsFrame,
  decodePiErrorFrame,
  decodePiEventInbound,
  decodePiModesFrame,
  decodePiModelsFrame,
  decodePiNoticeFrame,
  decodePiPermissionResolvedFrame,
  decodePiSessionMetaFrame,
  decodePiSessionStatusFrame,
  decodePiStreamDeltaFrame,
  decodePiThinkingFrame,
  decodePiToolEndFrame,
  decodePiToolStartFrame,
  decodePiToolUpdateFrame,
  decodePiUiInbound,
  decodePiUsageFrame,
  type PiDecodedEventInbound,
} from './piWireDecoder';
import { PI_NO_TIMEOUT, createPiProcessChannel, type PiChannel, type PiTransportOptions } from './PiTransport';
import { inlinePiImages, piAttachmentLeftover, type PiInlineResult } from './piAttachments';
import { decidePiStreamRepair } from './piStreamRepair';
import { piMessageUsage } from './piTurnAccounting';
import {
  PI_MCP_ENV,
  assertPiProtocolVersion,
  piSpawnEnv,
  piCliIdentity,
  probePiVersion,
  resolvePiCli,
  writePiMcpExtension,
  type PiMcpServerSpec,
} from './resolvePi';

/** 工具进度帧最小间隔（同一 toolCallId）。**只限频率、不截断数据**（契约 225）。 */
const TOOL_PROGRESS_MIN_INTERVAL_MS = 200;

export interface PiAdapterOptions {
  cwd: string;
  /** `provider/modelId`（本端 slug）；空 = 用 Pi 自己的默认模型。 */
  modelId?: string;
  /** 思考档；空 = 默认 `max`（模型不支持时由 Pi/本端向下收敛）。 */
  effort?: string;
  permissionMode: PermissionMode;
  planMode?: boolean;
  /** 恢复目标 = **会话文件绝对路径**（`get_state.sessionFile`）。 */
  resumeSessionId?: string;
  /** 惰性分叉源（`forkSource()` 的 threadId）：分支首启用 `--fork <path>` 建新会话，
   *  不打断源会话进程。与 `resumeSessionId` 互斥。 */
  forkFromSessionPath?: string;
  quietResumeFallback?: boolean;
  /** 引擎级系统提示词（`--append-system-prompt`，真注入面）。 */
  systemPrompt?: string;
  /** 本程序自持的会话目录（`--session-dir`，最高优先级）。 */
  sessionDir: string;
  cliPath?: string;
  /** 扩展文件落盘目录（默认与会话目录同级）。 */
  extensionDir?: string;
  /** per-session MCP 服务器（经官方扩展 API `pi.registerMcpServer` 注入）。 */
  mcpServers?: PiMcpServerSpec[];
  /** 赛马/无人值守：Pi 无审批面，此值不改变行为（保留以对齐统一构造签名）。 */
  unattended?: boolean;
  turnTimeoutMin: number;
  /** 测试注入：替换真实子进程通道。 */
  createChannel?: (options: PiTransportOptions) => PiChannel;
  /** 测试注入：版本探测（默认走 `probePiVersion`，会 spawn `pi --version`）。 */
  probeVersion?: (cliPath?: string) => string | undefined;
  /** 测试注入：CLI 解析（默认 `resolvePiCli`，会读文件系统与系统 Node）。
   *  返回形态恒为「node + cli.js / 原生二进制」，**不经 shell**（契约 408）。 */
  resolveSpawn?: (args: string[], cliPath?: string) => { command: string; args: string[]; entry?: string };
  protocolProfile?: ResolvedProtocolProfile;
}

/** 本端对 Pi 的会话级思考档台账（`thinking.update` 的 `model` 字段用同一 slug）。 */
interface PiPendingUi {
  method: PiExtensionUIRequest['method'];
  requestId: string;
  options?: string[];
  /** 引擎声明的 timeout（ms）：到期由引擎按默认值 resolve、**不发取消帧** ——
   *  本端必须同步本地结算（删 pending + 发 permission.resolved），否则卡片悬挂、
   *  看门狗永久 pause、迟到作答还会回喂一个已不存在的引擎请求。 */
  timer?: ReturnType<typeof setTimeout>;
}

const DEFAULT_PI_FALLBACK_PROFILE: ProtocolProfile = defineProtocolProfile({
  kernels: createLegacyKernelModes({
    background: 'authoritative',
    turnSettlement: 'authoritative',
    usage: 'authoritative',
    compaction: 'authoritative',
    retry: 'authoritative',
    question: 'authoritative',
    subagentCard: 'authoritative',
  }),
  background: {
    keyed: false,
    pendingChannel: false,
    pendingTtlMs: 0,
    retiredMax: 64,
    underflowPolicy: 'ignore',
    exemptTaskKinds: [],
    survivableAcrossTurnKinds: [],
    scenarioLifecycle: 'unsupported',
  },
  turnSettlement: {
    quietWindowMs: 2_000,
    selfResumedQuietMs: 0,
    noOpVerifyMs: 45_000,
    supportsSpontaneousTurns: true,
    spontaneousStopReason: 'background',
    continuationFlagMode: 'spontaneous',
    supportsNoOpReplayGuard: false,
    watchdogKillStopReason: 'error',
    settleOpenQuestionsOnTurnEnd: false,
    spontaneousShowStats: false,
    keepDurationKey: true,
    keepUsageKey: true,
  },
  usage: {
    accountingSource: 'delta',
    rawInputIncludesCache: false,
    foldSubagentIntoParent: false,
    allowApproxFallback: false,
    contextResetOnCompaction: true,
    supportsNegativeResetDetection: false,
  },
  compaction: {
    mode: 'control-rpc',
    autoTriggersSpontaneousTurn: false,
    noopMeansCancel: true,
    requiresProjectionRefreshAfter: false,
    emitsCard: false,
  },
  retry: {
    ownership: 'engine-frames',
    maxEngineAttempts: 3,
    supportsCancelRetry: true,
    retryableStopReasons: ['error'],
    emitsRetryFrames: true,
    noticeMode: 'none',
    settleOpenOnTurnEnd: false,
    defaultMaxAttempts: 3,
    requireActiveOnEnd: false,
    emitsCancelOnAbort: false,
  },
  question: {
    ...DEFAULT_QUESTION_KERNEL_PROFILE,
  },
  subagentCard: {
    cardMode: 'snapshot',
    closeDebounceMs: 0,
    splitCardsSupported: false,
    supportsCards: false,
  },
});

export class PiAdapter
  implements
    EngineAdapter,
    CancelableEngineRetry,
    Forkable,
    ForkSourceable,
    Compactable,
    CommandCatalogAware,
    SkillPromptable,
    Steerable,
    SteerBoundaryNotifying,
    TelemetryReadable,
    ContextWindowAware,
    DialectCensusAware
{
  private readonly opts: PiAdapterOptions;
  private readonly pipeline: EngineSessionPipeline;
  private readonly kernel: TurnLifecycleKernel;
  private channel: PiChannel | undefined;
  private started = false;
  private disposed = false;
  private engineSessionId = '';
  private sessionFile: string | undefined;
  private sessionFilePersisted = false;
  private model: PiModel | undefined;
  private modelSlug = '';
  private catalog: PiModel[] = [];
  /** 解析后的 CLI 实际入口（目录缓存/探针共用身份键）。 */
  private cliIdentity = '';
  private thinkingLevel: PiThinkingLevel = 'off';
  private thinkingLevels: PiThinkingLevel[] = ['off'];
  private contextMax = 0;
  private contextUsed = 0;
  private sessionCostUsd = 0;
  private readonly turnUsage: TurnUsageAccumulator;
  private readonly compaction: CompactionKernelController;
  private readonly retryKernel: RetryKernelController;
  private readonly turnSettlement: TurnSettlementController;
  private turnError: { message: string; code?: string; transient?: boolean } | undefined;
  private get turnId(): number {
    return this.turnSettlement.turnId;
  }
  private get turnActive(): boolean {
    return this.turnSettlement.isTurnActive();
  }
  private get turnStartAt(): number {
    return this.turnSettlement.startedAtMs;
  }
  private get turnCancelRequested(): boolean {
    return this.turnSettlement.isCancelRequested();
  }
  private get spontaneous(): boolean {
    return this.turnSettlement.isSpontaneous();
  }
  private readonly toolArgs = new Map<string, Record<string, unknown>>();
  /** 主工具卡控制器（经 TurnLifecycleKernel 驱动，开卡与终态均传显式 mode）。 */
  private readonly toolCards: ToolCardController;
  readonly dialectCensus = new DialectCensusTracker('pi');
  private readonly toolProgressAt = new Map<string, number>();
  private streamText = '';
  private streamThinking = '';
  private streamUsage: ReturnType<typeof bucketsToBreakdown> | undefined;
  private readonly pendingUi = new Map<string, PiPendingUi>();
  /** 提问卡控制器（内核件 `lifecycle/questionFlowController`）：开卡 / 作答 / 收卡唯一真源。
   *  pi 的扩展 UI 是单对话框，应答同步回写引擎，控制器保证终态出口不擦答案。 */
  private readonly questions: QuestionFlowController<never>;
  /** Pi 无原生子代理卡片（`supportsCards: false`），由共享内核统一显式宣告能力缺失。 */
  private readonly subagentCards: SubagentCardKernelController;
  private readonly turnWatchdog: TurnWatchdog;
  /** 本回合是否已提示过「正文对不上」（一次/回合，防刷屏）。 */
  private streamRepairNoticed = false;
  /** 手动 compact RPC 在途期间阻断中间 agent_settled 误收口压缩回合。 */
  private compactInFlight = false;
  /** 自动重试的「延迟期暂停」定时器：官方 `auto_retry_end` 只在重试**结束**后到达，
   *  只靠它恢复会让真正的重试 attempt 全程无超时保护 —— 故按 `auto_retry_start.delayMs`
   *  定时恢复（见 handleEvent）。 */
  private retryResumeTimer: ReturnType<typeof setTimeout> | undefined;
  /** 看门狗暂停的**原因集合**（UI / retry / compaction）。任一原因存在就不得 resume，
   *  最后一个原因结束才恢复 —— 三个来源互相独立，不能互相覆盖（R2 审查：compaction_end
   *  或 auto_retry_end 会在用户仍在作答时提前恢复超时强杀）。 */
  private readonly pauseReasons = new Set<'ui' | 'retry' | 'compaction'>();
  /** 首次命令目录拉取的落地信号（契约 203；失败也 resolve，消费方自带上限）。 */
  readonly commandsReady: Promise<void>;
  private markCommandsReady: (() => void) | undefined;
  private steerBoundaryListener: (() => void) | undefined;
  /** 无原生撤回通道（`clear_queue` 是整队清空，不能按 id 撤单条）。 */
  private readonly modelSlugOf = (model: PiModel | undefined): string => piModelSlug(model);

  private static nextKernelSeq = 0;

  constructor(opts: PiAdapterOptions, emit: EmittedEventSink) {
    this.opts = opts;
    this.pipeline = new EngineSessionPipeline({
      engine: 'pi',
      sessionId: opts.resumeSessionId ?? `pi:${opts.cwd}#${++PiAdapter.nextKernelSeq}`,
      emit,
      profile: opts.protocolProfile ?? DEFAULT_PI_FALLBACK_PROFILE,
      toolCardOptions: {
        getCwd: () => this.opts.cwd,
        settledGuard: true,
      },
    });
    this.turnUsage = new TurnUsageAccumulator({ profile: this.pipeline.profile.usage });
    this.kernel = this.pipeline.turnKernel;
    this.toolCards = this.pipeline.turnKernel.toolCards;
    this.turnSettlement = this.pipeline.settlement;
    this.compaction = this.pipeline.compaction;
    this.retryKernel = this.pipeline.retry;
    this.questions = new QuestionFlowController<never>({
      profile: this.pipeline.profile.question,
    });
    this.subagentCards = this.pipeline.subagentCard;
    this.turnWatchdog = new TurnWatchdog(
      () => this.opts.turnTimeoutMin,
      (min) => this.onWatchdogFire(min),
      () => this.onWatchdogKill(),
    );
    this.commandsReady = new Promise<void>((resolve) => {
      this.markCommandsReady = resolve;
    });
  }

  setSteerBoundaryListener(listener?: () => void): void {
    this.steerBoundaryListener = listener;
  }

  // ---------------------------------------------------------------- 生命周期

  async start(): Promise<{ engineSessionId: string }> {
    if (this.started) return { engineSessionId: this.engineSessionId };
    this.toolCards.clear({ keepSettled: true });
    this.kernel.applyIntent(decodePiSessionStatusFrame('starting'));

    const probe = this.opts.probeVersion ?? probePiVersion;
    assertPiProtocolVersion(probe(this.opts.cliPath));

    const resumePath = this.opts.resumeSessionId?.trim();
    const canResume = !!resumePath && existsSync(resumePath);
    const forkFrom = this.opts.forkFromSessionPath?.trim();
    const canFork = !canResume && !!forkFrom && existsSync(forkFrom);
    if (forkFrom && !canFork) {
      // 惰性分叉源缺失（外部删/移）：分支无法原生续接历史。如实告知并让上层补种
      // （resumeDowngraded 是 SessionManager 的补种信号）；不静默新建。
      log.warn('engine.pi', 'fork source missing — starting a fresh branch session', { forkFrom });
      this.kernel.applyIntent(decodePiSessionMetaFrame({ resumeDowngraded: true }));
      if (!this.opts.quietResumeFallback) {
        this.kernel.applyIntent(
          decodePiErrorFrame({
            source: 'engine',
            message: L(
              'Pi 分叉源会话文件不存在，已新建分支会话（历史上下文不在引擎侧）',
              'The Pi fork source session file is missing; started a fresh branch session (history context is not engine-side)',
            ),
            code: 'pi-fork-source-missing',
          }),
        );
      }
    }
    if (resumePath && !canResume) {
      // 恢复目标不存在（宿主数据目录被清/迁移）：**新建会话并如实告知**。
      // 不静默续接一个同 id 的新会话 —— 上层会误以为上下文还在。
      log.warn('engine.pi', 'resume target missing — starting a fresh session', { resumePath });
      this.kernel.applyIntent(decodePiSessionMetaFrame({ resumeDowngraded: true }));
      if (!this.opts.quietResumeFallback) {
        this.kernel.applyIntent(
          decodePiErrorFrame({
            source: 'engine',
            message: L(
              '会话恢复失败，已新建 Pi 会话继续（历史上下文不在引擎侧）',
              'Session resume failed — started a fresh Pi session (history context is not engine-side)',
            ),
            code: 'pi-resume-missing',
          }),
        );
      }
    }

    // 会话目录由本程序自持：首次启动时创建（Pi 会在其中按项目分目录落 .jsonl）。
    try {
      mkdirSync(this.opts.sessionDir, { recursive: true });
    } catch (err) {
      throw new Error(
        L(
          `无法创建 Pi 会话目录：${this.opts.sessionDir}（${String(err)}）`,
          `Cannot create the Pi session directory: ${this.opts.sessionDir} (${String(err)})`,
        ),
      );
    }
    const args = this.buildArgs(canResume ? resumePath : undefined, canFork ? forkFrom : undefined);
    const env = piSpawnEnv();
    const mcp = this.opts.mcpServers ?? [];
    if (mcp.length > 0) {
      const dir = this.opts.extensionDir ?? this.opts.sessionDir;
      try {
        const path = writePiMcpExtension(dir);
        args.push('--extension', path);
        env[PI_MCP_ENV] = JSON.stringify(Object.fromEntries(mcp.map((s) => [s.name, s.config])));
      } catch (err) {
        // 注入失败**不阻断会话**（工具面缺失 ≠ 引擎不可用），但必须留痕 + 用户可见。
        compatAudit.record('pi', 'protocol-mismatch', 'mcp-inject-failed', err instanceof Error ? err.message : String(err));
        this.kernel.applyIntent(
          decodePiNoticeFrame(
            0,
            L(
              'Pi 工具服务注入失败，本会话的浏览器/电脑控制工具不可用',
              'Failed to inject Pi tool servers — browser/computer tools are unavailable in this session',
            ),
          ),
        );
      }
    }

    const resolveSpawn = this.opts.resolveSpawn ?? resolvePiCli;
    const spec = resolveSpawn(args, this.opts.cliPath);
    // 与探针/快照共用同一 CLI 身份键：优先 resolver 产出的实际入口。
    this.cliIdentity = spec.entry ?? (piCliIdentity(this.opts.cliPath) || this.opts.cliPath?.trim() || spec.command);
    // 同步交接无 identity 读取的权威路径：本次启动就是「当前 CLI」，不必等
    // refreshModels 迟到写入（探针已设的权威不被旧 CLI 的启动拉回）。
    setPiCatalogAuthority(this.cliIdentity, 'adapter');
    const create = this.opts.createChannel ?? createPiProcessChannel;
    this.channel = create({
      command: spec.command,
      args: spec.args,
      cwd: this.opts.cwd,
      env,
      onFrame: (frame) => this.handleFrame(frame),
      onExit: (exit) => this.handleExit(exit.error),
    });
    this.started = true;

    const state = await this.getState();
    this.sessionFile = typeof state.sessionFile === 'string' && state.sessionFile ? state.sessionFile : undefined;
    const rawId = this.sessionFile ?? (typeof state.sessionId === 'string' ? state.sessionId : '');
    if (!rawId) {
      throw new Error(L('Pi 会话未返回 id（协议异常）', 'Pi did not return a session id (protocol error)'));
    }
    this.sessionFilePersisted = !!this.sessionFile && existsSync(this.sessionFile);
    // Pi CLI 延后到首条用户/助手消息落盘时才创建 `.jsonl`；未落盘前不得向上层暴露
    // `engineSessionId`，否则重启 / 休眠唤醒会误以为已有引擎侧会话并报错 `pi-resume-missing`。
    this.engineSessionId = this.sessionFilePersisted ? this.sessionFile! : '';

    // 模型/档位：CLI 参数已在 spawn 时给出期望值；这里以 `get_state` 的**实况**为准，
    // 再按需下发（会话级，不写全局）。`--model` 未命中时 Pi 会回退默认模型 ——
    // 如实投影到 `models.update`，不假装选上了。
    if (state.model) this.model = state.model;
    this.modelSlug = this.modelSlugOf(this.model);
    // 引擎权威初始档（`get_state.thinkingLevel`）：本地先对齐，避免「RPC 被拒后
    // 投影成 off」这类假值（拒绝只保留此前的权威档，不保留硬编码初值）。
    if (typeof state.thinkingLevel === 'string') {
      this.thinkingLevel = clampPiThinkingLevel(this.model, state.thinkingLevel);
    }
    if (this.opts.modelId && this.opts.modelId !== this.modelSlug) {
      await this.applyModel(this.opts.modelId).catch((err) => {
        // 明确失败要可见（模型写错 / 未配置凭据）；不阻断启动（会话可用默认模型）。
        this.kernel.applyIntent(
          decodePiErrorFrame({
            message: L(`Pi 模型切换失败：${String(err)}`, `Pi model switch failed: ${String(err)}`),
            code: 'pi-set-model-failed',
          }),
        );
      });
    }
    await this.refreshThinkingLevels().catch(() => undefined);
    const desired = this.opts.effort?.trim();
    const target = clampPiThinkingLevel(this.model, desired || undefined);
    if (target !== this.thinkingLevel) {
      await this.setThinkingLevel(target).catch(() => undefined);
    }
    this.emitThinking();
    this.emitModes();
    await this.refreshModels().catch(() => undefined);
    void this.refreshCommands().catch(() => undefined);
    await this.refreshSessionStats().catch(() => undefined);
    this.kernel.applyIntent(
      decodePiModelsFrame(
        this.modelSlug,
        this.catalog.map((m) => piModelSlug(m)).filter(Boolean),
      ),
    );
    this.syncPersistedSessionFile(false);
    this.kernel.applyIntent(decodePiSessionStatusFrame('idle'));
    return { engineSessionId: this.engineSessionId };
  }

  async prompt(text: string, attachments?: string[], effort?: string): Promise<void> {
    const channel = this.requireChannel();
    if (this.turnActive) {
      throw new Error(L('Pi 引擎正忙（回合进行中）', 'Pi engine is busy (a turn is already running)'));
    }
    if (effort && effort !== this.thinkingLevel) {
      // 每条 prompt 携带当前界面档（所见即所得）：档位变化经会话级 RPC 生效。
      await this.setThinkingLevel(clampPiThinkingLevel(this.model, effort)).catch(() => undefined);
    }
    const images = this.collectImages(attachments);
    const noteText = this.attachmentNotes(attachments, images.inlined);
    const message = noteText ? `${text}\n\n${noteText}` : text;
    this.startTurn(false);
    try {
      let response;
      try {
        response = await channel.request({ type: 'prompt', message, ...(images.blocks.length ? { images: images.blocks } : {}) }, { timeoutMs: PI_NO_TIMEOUT });
      } catch (err) {
        // 进程在受理前退出 / 传输层失败：消息可能已送达也可能没有。回合如实收尾
        // （error），但**向上抛**：SessionManager 据此保留一次性 contextSeed（与其它
        // 引擎同口径），用户重试时历史不丢。
        const error = err instanceof Error ? err : new Error(String(err));
        this.turnError = { message: error.message, code: 'pi-prompt-transport-failed', transient: true };
        this.settleCurrentTurn('error');
        await this.waitTurnDone();
        throw error;
      }
      if (!response.success) {
        const detail = response.error ?? 'prompt rejected';
        // 回合以 error 收尾（`finishTurn` 统一发 error 事件，`code` 供自动重试分类）；
        // 随后抛出让上层按「未送达」处理（保留 contextSeed 供重试）。
        this.turnError = { message: detail, code: 'pi-prompt-rejected' };
        this.settleCurrentTurn('error');
        await this.waitTurnDone();
        throw new Error(detail);
      }
      const disposition = piPromptDisposition(response.data);
      if (disposition === 'handled') {
        // 扩展命令/输入处理器消费了这条 prompt：**没有 run 会启动**，不得等 settled
        //（否则幽灵回合挂到看门狗）。立即以正常回合收尾。
        this.settleCurrentTurn('end_turn');
      }
      await this.waitTurnDone();
    } finally {
      this.syncPersistedSessionFile(true);
    }
  }

  async cancel(): Promise<void> {
    const channel = this.channel;
    if (!channel || this.disposed) return;
    this.turnSettlement.submit({ kind: 'turn.settlement', op: 'cancel-requested' });
    try {
      // `abort` 的响应在会话真正 idle 后才回（官方语义）；`agent_settled{aborted}`
      // 与之同批到达，故这里不额外等。
      const res = await channel.request({ type: 'abort' }, { timeoutMs: 60_000 });
      if (!res.success) {
        // 引擎明确拒绝中止：**不能假装停了**。如实报错并终止进程（停止是用户
        // 的硬意图；继续跑且无 UI 信号比杀进程更糟）。
        compatAudit.record('pi', 'rejected-method', 'abort rejected', res.error);
        this.kernel.applyIntent(
          decodePiErrorFrame({
            turnId: this.turnId,
            source: 'engine',
            message: L(`Pi 拒绝了中止请求（${res.error ?? 'unknown'}），已终止引擎进程`, `Pi rejected the abort (${res.error ?? 'unknown'}); the engine process was terminated`),
            code: 'pi-abort-rejected',
          }),
        );
        this.settleCurrentTurn('cancelled');
        await this.terminate();
      }
    } catch (err) {
      compatAudit.record('pi', 'protocol-mismatch', 'abort-failed', {
        message: err instanceof Error ? err.message : String(err),
      });
      // 传输层失败 = 进程可能已死：按回合失败收尾，并终止残留进程。
      this.failTurn(err instanceof Error ? err : new Error(String(err)));
      await this.terminate();
    }
  }

  /** 引擎内自动重试的取消（Pi `abort_retry`）。 */
  async cancelEngineRetry(): Promise<void> {
    this.retryKernel.submit({ kind: 'retry.control', op: 'cancel', turnId: this.turnId });
    try {
      await this.requireChannel().request({ type: 'abort_retry' }, { timeoutMs: 15_000 });
    } catch (err) {
      compatAudit.record('pi', 'protocol-mismatch', 'abort-retry-failed', {
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async setModel(modelId: string): Promise<void> {
    if (!modelId || modelId === this.modelSlug) return;
    await this.applyModel(modelId);
  }

  /** Pi 核心**没有权限面**（无逐工具审批、无沙箱档位）。
   *
   *  **不伪造生效**：只接受中性档 `default`；`auto`/`yolo` 显式拒绝（调用方拿到
   *  真实错误，而不是本地布尔 + `modes.update` 谎报「已自动放行」）。`modes.update`
   *  的值域恒为 `['default']`，UI 据此不会渲染出假的权限选择。 */
  async setMode(mode: PermissionMode): Promise<void> {
    if (mode !== 'default') {
      throw new Error(
        L(
          `Pi 核心没有权限模式（无逐工具审批/沙箱档位），只支持 default；收到 ${mode}`,
          `Pi has no permission modes (no per-tool approvals or sandbox levels); only "default" is supported (got ${mode})`,
        ),
      );
    }
    this.emitModes();
  }

  /** Pi 无原生 Plan 模式（核心无 plan 通道）：请求 true 显式失败，绝不本地记 true。 */
  async setPlanMode(active: boolean): Promise<void> {
    if (active) {
      throw new Error(L('Pi 核心没有计划模式（无 plan 通道）', 'Pi has no plan mode (no plan channel)'));
    }
    this.emitModes();
  }

  /** 扩展 UI 应答（`select`/`confirm`/`input`/`editor`）。
   *
   *  **取消 ≠ 作答**：`cancelled` 只在调用方明确取消时发送；这里对未知 requestId
   *  只留痕不猜（不向引擎发一条错 id 的应答）。
   *
   *  `note`（自由文本）：`select`/`input`/`editor` **原值**作为 `value` 回喂 ——
   *  不 trim：`editor` 可能是多行/带缩进的正文，裁首尾空白即改写用户输入（"原值
   *  提交"）。空白判定另用 trim 副本：无正文时才回落到 option / 取消。
   *  `confirm` 只能回布尔 —— note 有正文时按「肯定词」判定（**单独**用 trim +
   *  小写副本匹配），判不出则 `confirmed:false` 并留痕（如实，不假装消费了
   *  自由文本）。 */
  answerPermission(requestId: string, optionId?: string | string[], note?: string): void {
    const pending = this.pendingUi.get(requestId);
    if (!pending) {
      compatAudit.record('pi', 'protocol-mismatch', 'answer-unknown-request', { requestId });
      return;
    }
    if (pending.timer) clearTimeout(pending.timer);
    this.pendingUi.delete(requestId);
    const rawNote = note ?? '';
    // 只用于「有没有正文」与 confirm 的肯定词识别；回喂值一律用原文。
    const noteHasText = rawNote.trim().length > 0;
    const option = Array.isArray(optionId) ? optionId[0] : optionId;
    // 作答回带单一真源：先落账、再由账收卡（settle 永不擦答案）。空作答 = 取消
    //（Pi 对 select/input/editor 的取消语义），不落空答案，避免被结算成「显式跳过」。
    const selected = Array.isArray(optionId) ? optionId : option ? [option] : [];
    const hasAnswer = selected.length > 0 || noteHasText;
    if (hasAnswer) {
      this.questions.answerPending(requestId, {
        selected,
        ...(noteHasText ? { custom: rawNote } : {}),
      });
    }
    this.questions.settle(requestId, hasAnswer ? 'answered' : 'cancelled');
    let response: PiExtensionUIResponse;
    if (pending.method === 'confirm') {
      const value = noteHasText
        ? /^(y|yes|ok|true|confirm|允许|是|确定)/.test(rawNote.trim().toLowerCase())
        : option === 'confirm' || option === 'allow';
      response = { type: 'extension_ui_response', id: requestId, confirmed: value };
    } else {
      const value = noteHasText ? rawNote : option || '';
      if (!value) {
        // 空作答 = 取消（Pi 对 select/input/editor 的取消语义就是 undefined）。
        response = { type: 'extension_ui_response', id: requestId, cancelled: true };
      } else {
        response = { type: 'extension_ui_response', id: requestId, value };
      }
    }
    this.requireChannel().write(response);
    this.kernel.applyIntent(decodePiPermissionResolvedFrame(requestId, optionId, noteHasText ? rawNote : undefined));
    if (this.pendingUi.size === 0) this.resumeWatchdog('ui');
    if (this.turnActive) {
      this.kernel.applyIntent(decodePiSessionStatusFrame('running'));
      this.turnWatchdog.feed();
    }
  }

  /** 原生分叉（sidechat）：Pi 的 `clone` 把**当前进程**切到新会话，故这里
   *  「clone → 取新路径 → switch_session 切回源」两步完成，源会话进程不受影响。
   *
   *  **回执不可信**：官方 `rpc-mode.ts` 的 clone/switch 在**后续步骤失败**时仍可能
   *  回 `success:false`（此时会话已经 apply），`cancelled` 也只描述扩展是否取消。
   *  故每个出口都以 `get_state.sessionFile` 权威核实：
   *    · 能读到且等于源 → 保留源锚点；
   *    · 能读到但不等于源 → **如实跟随实际会话**（改锚点 + `session.meta`）；
   *    · 读不到（get_state 持续失败）→ **terminate**（禁止后续 prompt），
   *      绝不保留可能错误的锚点。
   *
   *  返回新会话文件路径（分支适配器用 `--session <path>` 续接）。 */
  async fork(): Promise<{ engineSessionId: string } | null> {
    const channel = this.requireChannel();
    if (this.turnActive) return null;
    const sourcePath = this.sessionFile;
    if (!sourcePath) return null;
    try {
      const res = await channel.request({ type: 'clone' }, { timeoutMs: 60_000 });
      if (!res.success) {
        // 可能已 apply（官方在后续 replacement 失败时仍回 success:false）→ 核实。
        compatAudit.record('pi', 'rejected-method', 'clone rejected', res.error);
        await this.reconcileSession();
        return null;
      }
      if ((res.data as { cancelled?: boolean } | undefined)?.cancelled) {
        // 扩展取消：官方不 rebind；仍核实一次（防止扩展在取消前已改动状态）。
        await this.reconcileSession();
        return null;
      }
      const clonePath = await this.currentSessionFile();
      if (!clonePath || clonePath === sourcePath) {
        // 拿不到新路径 / clone 未生效：切回源并核实；核不了就 terminate。
        await this.restoreSourceOrTerminate(sourcePath);
        return null;
      }
      // 切回源：回执成功与否都不作判据，只认随后的 get_state。
      await this.switchToSession(sourcePath);
      const actual = await this.currentSessionFile();
      if (actual === undefined) {
        compatAudit.record('pi', 'protocol-mismatch', 'fork-state-unreadable', { sourcePath });
        await this.terminate();
        return null;
      }
      if (actual !== sourcePath) {
        compatAudit.record('pi', 'protocol-mismatch', 'fork-source-not-restored', { sourcePath, actual });
        this.adoptSession(actual);
        return null;
      }
      return { engineSessionId: clonePath };
    } catch (err) {
      compatAudit.record('pi', 'protocol-mismatch', 'fork failed', {
        message: err instanceof Error ? err.message : String(err),
      });
      await this.restoreSourceOrTerminate(sourcePath);
      return null;
    }
  }

  /** 权威读取当前会话文件（`get_state.sessionFile`）。失败返回 undefined（不猜）。 */
  private async currentSessionFile(): Promise<string | undefined> {
    try {
      const state = await this.getState();
      return typeof state.sessionFile === 'string' && state.sessionFile ? state.sessionFile : undefined;
    } catch {
      return undefined;
    }
  }

  /** `switch_session` → 回执成功且未被扩展取消（**仅作见**，调用方必须再核实）。 */
  private async switchToSession(sessionPath: string): Promise<boolean> {
    try {
      const res = await this.requireChannel().request({ type: 'switch_session', sessionPath }, { timeoutMs: 60_000 });
      if (!res.success) {
        compatAudit.record('pi', 'rejected-method', 'switch_session rejected', res.error);
        return false;
      }
      return (res.data as { cancelled?: boolean } | undefined)?.cancelled !== true;
    } catch (err) {
      compatAudit.record('pi', 'protocol-mismatch', 'switch_session failed', {
        message: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  /** 核实锚点与真实进程一致；读不到权威状态 → terminate（禁止继续写错线程）。 */
  private async reconcileSession(): Promise<void> {
    const actual = await this.currentSessionFile();
    if (actual === undefined) {
      compatAudit.record('pi', 'protocol-mismatch', 'fork-state-unreadable');
      await this.terminate();
      return;
    }
    if (actual !== this.sessionFile) this.adoptSession(actual);
  }

  /** 尽力切回源并核实；无法核实（get_state 持续失败）→ terminate。 */
  private async restoreSourceOrTerminate(sourcePath: string): Promise<void> {
    await this.switchToSession(sourcePath);
    const actual = await this.currentSessionFile();
    if (actual === undefined) {
      compatAudit.record('pi', 'protocol-mismatch', 'fork-state-unreadable', { sourcePath });
      await this.terminate();
      return;
    }
    if (actual !== this.sessionFile) {
      compatAudit.record('pi', 'protocol-mismatch', 'fork-source-not-restored', { sourcePath, actual });
      this.adoptSession(actual);
    }
  }

  /** Pi CLI 延后到首条用户/助手消息才创建 `.jsonl`；未落盘前不暴露可恢复 id，
   *  落盘后立刻补发 `session.meta` 让上层持久化真实文件锚点。 */
  private syncPersistedSessionFile(emitMeta: boolean): void {
    if (this.disposed || this.sessionFilePersisted || !this.sessionFile) return;
    if (!existsSync(this.sessionFile)) return;
    this.sessionFilePersisted = true;
    this.engineSessionId = this.sessionFile;
    if (emitMeta) {
      this.kernel.applyIntent(decodePiSessionMetaFrame({ engineSessionId: this.sessionFile }));
    }
  }

  /** 本适配器的会话锚点跟随实际进程（fork 失败且无法回源时的唯一诚实出口）。 */
  private adoptSession(path: string): void {
    this.sessionFile = path;
    this.sessionFilePersisted = existsSync(path);
    this.engineSessionId = this.sessionFilePersisted ? path : '';
    this.kernel.applyIntent(decodePiSessionMetaFrame({ engineSessionId: this.engineSessionId }));
  }

  /** 惰性分叉源（`fork()` 已实现，本方法只在 clone 被拒时作为兜底 —— 分支首启
   *  用 `--fork <path>` 建新会话，不碰源进程）。未落盘文件不可作为分叉源。 */
  async forkSource(): Promise<{ threadId: string; lastTurnId?: string } | null> {
    this.syncPersistedSessionFile(true);
    return this.sessionFile && this.sessionFilePersisted ? { threadId: this.sessionFile } : null;
  }

  /** 原生压缩（`compact`）。RPC 响应在压缩真正完成后才回；本方法以
   *  `stopReason:'background' + backgroundKind:'compact'` 的**自发回合**收尾，
   *  渲染层据此补发排队消息（不置 backgroundKind 会让压缩回合被当普通回合）。 */
  async compact(): Promise<void> {
    const channel = this.requireChannel();
    if (this.turnActive) {
      throw new Error(L('Pi 引擎正忙（回合进行中）', 'Pi engine is busy (a turn is already running)'));
    }
    this.startTurn(true, { origin: 'compaction', backgroundKind: 'compact' });
    this.compaction.submit({ kind: 'compaction.signal', phase: 'started', isAuto: false, turnId: this.turnId });
    this.compactInFlight = true;
    try {
      const res = await channel.request({ type: 'compact' }, { timeoutMs: PI_NO_TIMEOUT });
      if (!res.success) throw new Error(res.error ?? 'compact failed');
      const data = res.data as { tokensBefore?: number; estimatedTokensAfter?: number; usage?: PiUsage } | undefined;
      const usage = data?.usage;
      const buckets = piUsageBuckets(usage);
      if (buckets) {
        const b = bucketsToBreakdown(buckets);
        this.turnUsage.add(b, { calls: 1, model: this.modelSlug });
      }
      // **上下文水位取 `estimatedTokensAfter`，不取 summarization 调用的 usage.totalTokens**。
      // 2026-10-26 真实 Pi 1.4 探针实证：estimatedTokensAfter:1492 / usage.totalTokens:1824
      // 是两回事 —— 后者是压缩这次模型调用自身的 token 量，不是压缩后的上下文占用；
      // 旧实现拿它当 contextUsed 会让占用环/压缩卡显示错误水位。压缩后
      // `get_session_stats.contextUsage.tokens` 为 null（refresh 不能自愈），故这里
      // 必须用回执里的权威值；旧版缺该字段时**不伪造**，保留原水位（显式未知）。
      const estimated = data?.estimatedTokensAfter;
      const validAfter = typeof estimated === 'number' && Number.isFinite(estimated) && estimated >= 0 ? estimated : undefined;
      const settled = this.compaction.submit({
        kind: 'compaction.signal',
        phase: 'completed',
        isAuto: false,
        turnId: this.turnId,
        ...(data?.tokensBefore !== undefined ? { tokensBefore: data.tokensBefore } : {}),
        ...(validAfter !== undefined ? { tokensAfter: validAfter } : {}),
      });
      if (settled.contextResetUsed !== undefined) {
        this.contextUsed = settled.contextResetUsed;
      }
      await this.refreshSessionStats().catch(() => undefined);
      this.settleCurrentTurn('background', 'compact');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // 小会话无可压缩内容：官方精确错误 → **中性 noop**，不落红色错误卡、不冒认
      // 压缩成功。回合按正常 background/compact 收尾（无压缩成功卡/指标），调用方
      // 收到中性文案并降级为 info toast（renderer `isCompactTooSmallMessage`）。
      if (isPiCompactTooSmallError(message)) {
        const noop = this.compaction.submit({ kind: 'compaction.signal', phase: 'noop', isAuto: false, turnId: this.turnId });
        if (noop.noopCanceled) {
          this.settleCurrentTurn('background', 'compact');
          await this.waitTurnDone();
          throw new Error(L(COMPACT_TOO_SMALL_ZH, COMPACT_TOO_SMALL_EN));
        }
      }
      this.compaction.submit({ kind: 'compaction.signal', phase: 'failed', isAuto: false, turnId: this.turnId, reason: message });
      this.failTurn(err instanceof Error ? err : new Error(String(err)));
      this.kernel.applyIntent(
        decodePiErrorFrame({
          source: 'engine',
          message: L(`Pi 压缩失败：${String(err)}`, `Pi compaction failed: ${String(err)}`),
          code: 'pi-compact-failed',
        }),
      );
      await this.waitTurnDone();
      throw err;
    } finally {
      this.compactInFlight = false;
      this.syncPersistedSessionFile(true);
    }
  }

  /** 原生命令回合（`/name args`）。
   *
   *  两条通道（由路由层按「引擎自己的命令 vs 应用扫描项」分流）：
   *   · 引擎目录里有该命令（Pi 自己加载的模板/技能）→ `/name args` 原样透传，
   *     由 Pi 在 `prompt` 内展开（`docs/rpc-commands.md#prompt` 的 Input expansion）；
   *   · 应用扫描项（Pi 目录里没有，`path` 指向模板文件）→ 客户端按 `path` 读模板、
   *     `$ARGUMENTS` 代入后作为普通 prompt 发送；**附件随 prompt 一起下发**（图片
   *     内联 / 其余路径注记），不再丢弃。 */
  async command(name: string, args: string, attachments?: string[], path?: string, isSkill?: boolean, effort?: string): Promise<void> {
    const nativeName = isSkill ? `skill:${name}` : name;
    const known = await this.refreshCommands().catch(() => [] as string[]);
    if (known.includes(nativeName)) {
      await this.prompt(`/${nativeName}${args ? ` ${args}` : ''}`, attachments, effort);
      return;
    }
    if (path) {
      const body = await readCommandBody(path).catch(() => undefined);
      if (body !== undefined) {
        await this.prompt(substituteArgs(body, args), attachments, effort);
        return;
      }
    }
    await this.prompt(`/${nativeName}${args ? ` ${args}` : ''}`, attachments, effort);
  }

  /** 原生技能注入：Pi 的 `/skill:<name>` 由引擎展开（若该技能已加载）。目录里没有
   *  该技能时**退回「读技能文件」文本展开**（如实降级，不静默发一条无效斜杠）。 */
  async promptSkill(name: string, path: string, args: string): Promise<void> {
    const available = await this.refreshCommands().catch(() => [] as string[]);
    if (available.includes(`skill:${name}`)) {
      await this.prompt(`/skill:${name}${args ? ` ${args}` : ''}`);
      return;
    }
    await this.prompt(skillReadInstruction(path, args));
  }

  /** 引导注入（Pi `steer`）：仅在有在途回合时可用。
   *
   *  **不伪造 `steer.confirmed`**（契约 446）：1.4.0 的 steer 不回声任何 per-message
   *  id，且官方在 `message_start` 之前就先把该文本移出队列并发 `queue_update`
   *  （`core/agent-session.ts` 的 `_handleAgentEvent`）—— 文本匹配永远晚一拍，会把
   *  「已消费」误判成「被丢弃」。故本适配器**不设** `steerConfirmable`：
   *  SessionManager 在 steer 受理后立即回显（诚实降级，能力面 `steerAck` 登记为
   *  emulated），不承诺「引擎已消费」。
   *
   *  **刻意不用 `follow_up`**：它是「等 agent 结束后再投递」的引擎侧排队，而
   *  CyberSlots 的发送队列（outbox）已经是回合结束派发的**唯一权威**。两套队列并存
   *  会让同一条排队消息被投递两次（客户端出队 + 引擎队列），故 Pi 侧的
   *  follow_up 通道保留不用（不是「没有能力」，是不引入第二个队列真源）。
   *
   *  `messageId` 仍接收（接口对齐），但**不参与任何确认判定**。 */
  async steer(text: string, attachments?: string[], _messageId?: string): Promise<boolean> {
    const channel = this.channel;
    if (!channel || !this.turnActive) return false;
    const images = this.collectImages(attachments);
    const noteText = this.attachmentNotes(attachments, images.inlined);
    const message = noteText ? `${text}\n\n${noteText}` : text;
    const res = await channel.request(
      { type: 'steer', message, ...(images.blocks.length ? { images: images.blocks } : {}) },
      { timeoutMs: 30_000 },
    );
    if (!res.success) {
      compatAudit.record('pi', 'rejected-method', 'steer rejected', res.error);
      return false;
    }
    // `handled` / `queued` 都只代表「已受理」；消费确认在 Pi 侧没有可靠信号。
    return true;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.turnWatchdog.disarm();
    const channel = this.channel;
    this.channel = undefined;
    this.settlePendingUi('dispose');
    this.pauseReasons.clear();
    this.clearRetryTimer();
    this.toolCards.clear({ keepSettled: true });
    // 未完成回合的账必须收尾（红线 2：终态减记；不发 error 帧，也不覆写 closed 为 idle）。
    this.settleCurrentTurn('cancelled', undefined, false);
    if (channel) await channel.dispose();
    this.kernel.applyIntent(decodePiSessionStatusFrame('closed', 'disposed'));
    this.pipeline.dispose({ settleOpenTurn: false, sweepReason: false, clearToolCards: false });
  }

  setContextWindow(size: number): void {
    if (size > 0) this.contextMax = size;
  }

  snapshotInFlightUsage(): InFlightUsageSnapshot | null {
    return this.turnUsage.snapshot();
  }

  // ---------------------------------------------------------------- 启动辅助

  private buildArgs(resumePath: string | undefined, forkFrom: string | undefined): string[] {
    // 启动参数映射下沉为纯函数（`piAdapterInputs.buildPiLaunchArgs`）：resume 优先于 fork、
    // 思考档缺省 max、system-prompt 只传原文都在那里单测。
    return buildPiLaunchArgs({
      sessionDir: this.opts.sessionDir,
      ...(this.opts.modelId === undefined ? {} : { modelId: this.opts.modelId }),
      ...(this.opts.effort === undefined ? {} : { effort: this.opts.effort }),
      ...(this.opts.systemPrompt === undefined ? {} : { systemPrompt: this.opts.systemPrompt }),
      ...(resumePath === undefined ? {} : { resumePath }),
      ...(forkFrom === undefined ? {} : { forkFrom }),
    });
  }

  private requireChannel(): PiChannel {
    if (!this.channel || this.disposed) throw new Error(L('Pi 引擎未启动', 'Pi engine is not running'));
    return this.channel;
  }

  private async getState(): Promise<PiSessionState> {
    const res = await this.requireChannel().request({ type: 'get_state' }, { timeoutMs: 30_000 });
    if (!res.success) throw new Error(res.error ?? 'get_state failed');
    return (res.data ?? {}) as PiSessionState;
  }

  private async refreshModels(): Promise<void> {
    const res = await this.requireChannel().request({ type: 'get_available_models' }, { timeoutMs: 30_000 });
    if (!res.success) {
      compatAudit.record('pi', 'rejected-method', 'get_available_models failed', res.error);
      return;
    }
    const models = (res.data as { models?: PiModel[] } | undefined)?.models;
    if (!Array.isArray(models)) {
      compatAudit.record('pi', 'protocol-mismatch', 'get_available_models malformed');
      return;
    }
    this.catalog = models.filter(isAllowedPiModel);
    // 进程级目录缓存：主进程在没有活会话时（手机档位水合 / 模型展示名 / 历史预算）
    // 需要它；空目录不写（避免把一次失败探针当成「没有模型」）。
    if (this.catalog.length > 0) rememberPiCatalog(this.catalog, this.cliIdentity);
    // 当前模型对象以目录里的完整定义为准（`get_state.model` 可能是精简形态）。
    const current = this.catalog.find((m) => piModelSlug(m) === this.modelSlug);
    if (current) this.model = current;
    // `get_state.model` 缺失时**不得**把目录首项冒充为当前模型（UI 会显示一个并未
    // 选中的模型）；保持空串，等引擎自报或显式 set_model。
    if (this.model?.contextWindow && this.model.contextWindow > 0) this.contextMax = this.model.contextWindow;
  }

  private async applyModel(slug: string): Promise<void> {
    const parsed = parsePiModelSlug(slug);
    if (!parsed) throw new Error(L(`模型 id 需为 provider/model：${slug}`, `Model id must be provider/model: ${slug}`));
    const res = await this.requireChannel().request(
      { type: 'set_model', provider: parsed.provider, modelId: parsed.modelId },
      { timeoutMs: 30_000 },
    );
    if (!res.success) throw new Error(res.error ?? `set_model failed: ${slug}`);
    const model = (res.data ?? undefined) as PiModel | undefined;
    if (model?.id) this.model = model;
    else this.model = this.catalog.find((m) => piModelSlug(m) === slug) ?? this.model;
    this.modelSlug = this.modelSlugOf(this.model) || slug;
    if (this.model?.contextWindow && this.model.contextWindow > 0) this.contextMax = this.model.contextWindow;
    await this.refreshThinkingLevels().catch(() => undefined);
    const target = clampPiThinkingLevel(this.model, this.thinkingLevel);
    await this.setThinkingLevel(target).catch(() => undefined);
    this.kernel.applyIntent(
      decodePiModelsFrame(
        this.modelSlug,
        this.catalog.map((m) => piModelSlug(m)).filter(Boolean),
      ),
    );
    this.emitThinking();
    // 切模型后的窗口桥接帧（origin 标 model-switch，与其它引擎同口径）。
    this.kernel.applyIntent(decodePiUsageFrame(this.contextUsed, this.contextMax, undefined, 'model-switch'));
  }

  private async refreshThinkingLevels(): Promise<void> {
    const res = await this.requireChannel().request({ type: 'get_available_thinking_levels' }, { timeoutMs: 30_000 });
    if (!res.success) {
      compatAudit.record('pi', 'rejected-method', 'get_available_thinking_levels failed', res.error);
      this.thinkingLevels = piThinkingLevels(this.model);
      return;
    }
    const levels = (res.data as { levels?: string[] } | undefined)?.levels;
    if (!Array.isArray(levels) || levels.length === 0) {
      compatAudit.record('pi', 'protocol-mismatch', 'get_available_thinking_levels malformed');
      this.thinkingLevels = piThinkingLevels(this.model);
      return;
    }
    // 引擎权威值域优先；仍按模型映射过滤（防旧版回全量档）。
    const supported = new Set(piThinkingLevels(this.model));
    this.thinkingLevels = levels.filter((l): l is PiThinkingLevel => supported.has(l as PiThinkingLevel));
    if (this.thinkingLevels.length === 0) this.thinkingLevels = piThinkingLevels(this.model);
  }

  private async setThinkingLevel(level: PiThinkingLevel): Promise<void> {
    const res = await this.requireChannel().request({ type: 'set_thinking_level', level }, { timeoutMs: 30_000 });
    if (!res.success) {
      // 引擎明确拒绝：留痕 + 用户可见（不把「发出去」当「已生效」）；不更新本地档。
      compatAudit.record('pi', 'rejected-method', 'set_thinking_level rejected', res.error);
      this.kernel.applyIntent(
        decodePiNoticeFrame(
          this.turnId,
          L(
            `Pi 思考档未生效（${level}：${res.error ?? 'rejected'}），沿用引擎当前档`,
            `Pi thinking level was not applied (${level}: ${res.error ?? 'rejected'}); the engine keeps its current level`,
          ),
        ),
      );
      throw new Error(res.error ?? 'set_thinking_level rejected');
    }
    this.thinkingLevel = level;
    this.emitThinking();
  }

  /** 命令目录（`get_commands`）→ `commands.update`。返回命令名清单（`promptSkill`
   *  据此判断技能是否已由引擎加载）。失败保留旧目录并留痕（best-effort 面）。 */
  private async refreshCommands(): Promise<string[]> {
    const channel = this.channel;
    if (!channel) return [];
    try {
      const res = await channel.request({ type: 'get_commands' }, { timeoutMs: 20_000 });
      if (!res.success) {
        compatAudit.record('pi', 'rejected-method', 'get_commands failed', res.error);
        return [];
      }
      const commands = (res.data as { commands?: Array<{ name?: string; description?: string; source?: string }> } | undefined)?.commands;
      if (!Array.isArray(commands)) {
        compatAudit.record('pi', 'protocol-mismatch', 'get_commands malformed');
        return [];
      }
      const list = commands
        .filter((c) => typeof c?.name === 'string' && c.name.length > 0)
        .map((c) => ({ name: c.name as string, description: typeof c.description === 'string' ? c.description : undefined }));
      this.kernel.applyIntent(decodePiCommandsFrame(list));
      return list.map((c) => c.name);
    } finally {
      const mark = this.markCommandsReady;
      this.markCommandsReady = undefined;
      mark?.();
    }
  }

  private async refreshSessionStats(): Promise<void> {
    const res = await this.requireChannel().request({ type: 'get_session_stats' }, { timeoutMs: 20_000 });
    if (!res.success) {
      compatAudit.record('pi', 'rejected-method', 'get_session_stats failed', res.error);
      return;
    }
    const stats = (res.data ?? {}) as PiSessionStats;
    const usage = stats.contextUsage;
    if (usage && typeof usage.contextWindow === 'number' && usage.contextWindow > 0) this.contextMax = usage.contextWindow;
    if (usage && typeof usage.tokens === 'number' && usage.tokens >= 0) this.contextUsed = usage.tokens;
    if (typeof stats.cost === 'number' && Number.isFinite(stats.cost)) this.sessionCostUsd = stats.cost;
    this.kernel.applyIntent(decodePiUsageFrame(this.contextUsed, this.contextMax, this.sessionCostUsd));
  }

  // ---------------------------------------------------------------- 回合状态机

  private startTurn(
    spontaneous: boolean,
    opts?: { origin?: 'background' | 'compaction'; backgroundKind?: 'compact' | 'goal-idle' | 'task' },
  ): void {
    this.turnError = undefined;
    this.streamText = '';
    this.streamThinking = '';
    this.streamUsage = undefined;
    this.turnUsage.reset();
    this.streamRepairNoticed = false;
    this.retryKernel.submit({ kind: 'retry.control', op: 'turn-started', clearActive: true });
    this.toolCards.clear();
    this.settlePendingUi('cancel');
    this.clearPauseReasons();
    this.toolArgs.clear();
    this.toolProgressAt.clear();
    if (spontaneous) {
      this.turnSettlement.submit({
        kind: 'turn.settlement',
        op: 'spontaneous-started',
        origin: opts?.origin ?? 'background',
        ...(opts?.backgroundKind ? { backgroundKind: opts.backgroundKind } : {}),
      });
    } else {
      this.turnSettlement.submit({
        kind: 'turn.settlement',
        op: 'prompt-dispatched',
        emitFrames: false,
        keepDurationKey: true,
      });
      this.kernel.beginPrompt({ turnId: this.turnId });
    }
    this.turnWatchdog.arm();
  }

  /** 等待回合收尾（prompt/compact 的 resolve 语义）。 */
  private waitTurnDone(): Promise<void> {
    if (!this.turnActive) return Promise.resolve();
    return this.turnSettlement.createPromptWaiter();
  }

  /** 回合以错误收尾（幂等：重复调用只生效一次）。 */
  private failTurn(error: Error): void {
    if (!this.turnActive) return;
    this.turnError = { message: error.message };
    this.settleCurrentTurn('error');
  }

  private settleCurrentTurn(
    stopReason: string,
    backgroundKind?: 'compact' | 'goal-idle' | 'task',
    emitIdle = true,
  ): void {
    if (!this.turnActive) return;
    this.turnWatchdog.disarm();
    this.clearRetryTimer();
    this.settlePendingUi();
    this.clearPauseReasons();
    this.turnUsage.setContext({ used: this.contextUsed || undefined, max: this.contextMax || undefined });
    const usage = this.turnUsage.finish();
    const error = this.turnError;
    this.turnError = undefined;
    this.turnSettlement.submit({
      kind: 'turn.settlement',
      op: 'turn-finished',
      stopReason,
      ...(backgroundKind === undefined ? {} : { backgroundKind }),
      showStats: false,
      usage,
      ...(error
        ? {
            errorMessage: L(`Pi 引擎错误：${error.message}`, `Pi engine error: ${error.message}`),
            errorCode: error.code ?? error.message,
            errorTransient: error.transient,
          }
        : {}),
      emitIdle,
    });
    this.streamText = '';
    this.streamThinking = '';
    this.streamUsage = undefined;
    void this.refreshSessionStats().catch(() => undefined);
  }

  /** 引擎侧无在途回合却自起 run（扩展 sendUserMessage / follow-up）：按后台回合
   *  承载，不丢转录（`agent_settled` 收尾时标 `background/task`）。 */
  private ensureSpontaneousTurn(): void {
    if (this.turnActive) return;
    this.startTurn(true);
    this.kernel.applyIntent(decodePiNoticeFrame(this.turnId, L('Pi 引擎自行开始了工作', 'Pi started work on its own')));
  }

  private handleExit(error: Error): void {
    if (this.disposed) return;
    this.kernel.applyIntent(decodePiSessionStatusFrame('closed', 'engine-exited'));
    if (this.turnActive) {
      this.turnError = { message: error.message, code: 'pi-process-exited', transient: true };
      this.settleCurrentTurn('error', undefined, false);
    }
  }

  private onWatchdogFire(min: number): void {
    if (!this.turnActive) return;
    this.kernel.applyIntent(
      decodePiNoticeFrame(
        this.turnId,
        L(
          `Pi 回合超过 ${min} 分钟无进展，已请求中断`,
          `Pi turn made no progress for ${min} minutes — requesting abort`,
        ),
      ),
    );
    void this.channel?.request({ type: 'abort' }, { timeoutMs: 30_000 }).catch(() => undefined);
  }

  private onWatchdogKill(): void {
    if (!this.turnActive) return;
    // 强杀**必须真的终止旧进程**：只把回合标 error 会让旧进程继续输出，迟到帧
    // 污染后续回合（SessionManager 的适配器重建不是必然路径）。terminate 会：
    // ① 立即停收新帧（disposed）；② kill 整棵进程树；③ 发 closed/engine-exited，
    // 让 SessionManager 丢弃死适配器、下次 prompt 走 resume 重建。
    this.turnError = { message: 'pi turn watchdog timeout', code: 'pi-watchdog', transient: true };
    this.settleCurrentTurn('error');
    void this.terminate();
  }

  /** 终止旧进程并让上层丢弃本适配器（迟到的旧代帧由 `disposed` 闸门丢弃）。 */
  private async terminate(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.turnWatchdog.disarm();
    this.clearRetryTimer();
    this.settlePendingUi('cancel');
    this.pauseReasons.clear();
    const channel = this.channel;
    this.channel = undefined;
    try {
      await channel?.dispose();
    } finally {
      this.kernel.applyIntent(decodePiSessionStatusFrame('closed', 'engine-exited'));
      this.pipeline.dispose({ settleOpenTurn: false, sweepReason: false, clearToolCards: false });
    }
  }

  private clearRetryTimer(): void {
    if (this.retryResumeTimer) {
      clearTimeout(this.retryResumeTimer);
      this.retryResumeTimer = undefined;
    }
  }

  private pauseWatchdog(reason: 'ui' | 'retry' | 'compaction'): void {
    this.pauseReasons.add(reason);
    this.turnWatchdog.pause();
  }

  /** 只解除**本原因**；仍有其它原因时保持暂停（最后原因结束才恢复）。 */
  private resumeWatchdog(reason: 'ui' | 'retry' | 'compaction'): void {
    this.pauseReasons.delete(reason);
    if (this.pauseReasons.size === 0) this.turnWatchdog.resume();
  }

  private clearPauseReasons(): void {
    this.pauseReasons.clear();
    this.turnWatchdog.resume();
  }

  /**
   * **本地结算全部挂起 UI**（回合收尾 / abort / dispose / terminate）。
   *
   * 官方 `rpc-mode.ts` 在 dialog 的 `signal` 被 abort 时直接 `resolve(defaultValue)`，
   * **不发任何帧** —— 只删本地条目会让卡片悬挂、`pauseReasons` 残留，下一回合的新卡
   * 永远等不到 `pendingUi.size===0`，看门狗从此永久暂停。故这里逐条清 timer +
   * `permission.resolved`，再释放 UI 原因。
   */
  private settlePendingUi(reason: QuestionSettleReason = 'turn-end'): void {
    // 提问账先按出口原因收口：turn-end/error → 未答落 skipped，cancel/dispose →
    // cancelled；已答卡按答案结算为 answered（答案不因终态出口丢失）。
    this.questions.settleOpen(reason);
    if (this.pendingUi.size === 0) return;
    for (const [requestId, pending] of this.pendingUi) {
      if (pending.timer) clearTimeout(pending.timer);
      this.kernel.applyIntent(decodePiPermissionResolvedFrame(requestId));
    }
    this.pendingUi.clear();
    this.resumeWatchdog('ui');
  }

  // ---------------------------------------------------------------- 事件投影

  private handleFrame(frame: PiFrame): void {
    // 旧代隔离：terminate/dispose 之后到达的帧一律丢弃（进程树可能尚未死透，
    // 迟到 delta/工具帧不得写进已结束或新回合）。
    if (this.disposed) return;
    if (isPiResponse(frame)) {
      // 无主响应（无 id 的 parse 失败帧 / 迟到的已超时响应）：留痕不崩。
      compatAudit.record('pi', 'protocol-mismatch', `unsolicited-response:${frame.command}`, frame.error);
      return;
    }
    if (isPiExtensionUIRequest(frame)) {
      this.handleUiRequest(frame);
      return;
    }
    this.handleEvent(frame);
  }

  getDialectCensus(): DialectCensusSnapshot {
    return this.dialectCensus.snapshot();
  }

  private handleUiRequest(req: PiExtensionUIRequest): void {
    const decoded = decodePiUiInbound(req, { census: this.dialectCensus });
    this.kernel.applyDecodeResult(decoded.result);
    const e = decoded.event;
    switch (e.kind) {
      case 'prompt': {
        const requestId = e.requestId;
        const prior = this.pendingUi.get(requestId);
        if (prior?.timer) clearTimeout(prior.timer);
        const pending: PiPendingUi = { method: e.method, requestId, options: e.options };
        this.pendingUi.set(requestId, pending);
        if (e.timeout !== undefined) {
          pending.timer = setTimeout(() => {
            pending.timer = undefined;
            if (!this.pendingUi.has(requestId)) return;
            this.pendingUi.delete(requestId);
            this.questions.settle(requestId, 'skipped');
            this.kernel.applyIntent(decodePiPermissionResolvedFrame(requestId));
            if (this.pendingUi.size === 0) this.resumeWatchdog('ui');
            if (this.turnActive) {
              this.kernel.applyIntent(decodePiSessionStatusFrame('running'));
              this.turnWatchdog.feed();
            }
          }, e.timeout);
          pending.timer.unref?.();
        }
        const card = buildPiUiCard(e.req, this.turnId)!;
        this.questions.openQuestion(requestId, {
          options: card.options,
          turnId: this.turnId,
          ...(e.title ? { header: e.title } : {}),
        });
        this.kernel.applyIntent(card.frame);
        if (this.turnActive) this.kernel.applyIntent(decodePiSessionStatusFrame('awaiting'));
        this.pauseWatchdog('ui');
        return;
      }
      case 'notify':
        this.kernel.applyIntent(decodePiNoticeFrame(this.turnId, e.message));
        return;
      case 'ignored':
        log.debug('engine.pi', 'extension ui display request ignored', { method: e.method });
        return;
      default:
        return;
    }
  }

  private handleEvent(frame: PiEventFrame): void {
    const decoded = decodePiEventInbound(frame, { census: this.dialectCensus, fallbackModel: this.modelSlug || undefined });
    this.kernel.applyDecodeResult(decoded.result);
    const e = decoded.event;
    switch (e.kind) {
      case 'agent_start':
        this.ensureSpontaneousTurn();
        this.turnWatchdog.feed();
        return;
      case 'agent_end':
        if (e.willRetry && this.turnActive) {
          this.kernel.applyIntent(
            decodePiNoticeFrame(this.turnId, L('Pi 将自动重试本次调用', 'Pi will retry this call automatically')),
          );
        }
        this.turnWatchdog.feed();
        return;
      case 'agent_settled':
        this.clearRetryTimer();
        this.syncPersistedSessionFile(true);
        if (this.compactInFlight || !this.turnActive) return;
        this.settleCurrentTurn(
          this.turnCancelRequested || e.aborted ? 'cancelled' : this.turnError ? 'error' : this.spontaneous ? 'background' : 'end_turn',
          this.spontaneous && !(this.turnCancelRequested || e.aborted || this.turnError) ? 'task' : undefined,
        );
        return;
      case 'turn_start':
        this.resumeWatchdog('retry');
        this.turnWatchdog.feed();
        return;
      case 'turn_end':
        if (!this.turnActive) return;
        for (const r of e.toolResults) this.settleToolFromResult(r);
        this.turnWatchdog.feed();
        this.steerBoundaryListener?.();
        return;
      case 'message_start':
        this.syncPersistedSessionFile(true);
        this.resumeWatchdog('retry');
        this.turnWatchdog.feed();
        if (e.role === 'assistant') {
          this.streamText = '';
          this.streamThinking = '';
          this.streamUsage = undefined;
        } else if (this.turnActive && e.role === 'user') {
          this.steerBoundaryListener?.();
        }
        return;
      case 'message_update':
        this.handleMessageUpdate(e);
        return;
      case 'message_end':
        this.handleMessageEnd(e);
        return;
      case 'tool_execution_start':
        this.handleToolStart(e);
        return;
      case 'tool_execution_update':
        this.handleToolUpdate(e);
        return;
      case 'tool_execution_end':
        this.handleToolEnd(e);
        return;
      case 'queue_update':
        this.turnWatchdog.feed();
        return;
      case 'thinking_level_changed':
        if (e.level !== undefined) {
          this.thinkingLevel = e.level as PiThinkingLevel;
          this.emitThinking();
        }
        return;
      case 'compaction_start':
        if (this.turnActive) {
          this.compaction.submit({
            kind: 'compaction.signal',
            phase: 'started',
            isAuto: e.reason !== 'manual',
            turnId: this.turnId,
          });
          this.kernel.applyIntent(
            decodePiNoticeFrame(this.turnId, L(`Pi 正在压缩上下文（${e.reason}）`, `Pi is compacting context (${e.reason})`)),
          );
          this.pauseWatchdog('compaction');
        }
        return;
      case 'compaction_end': {
        const isAuto = e.reason !== 'manual';
        if (e.errorMessage) {
          this.compaction.submit({ kind: 'compaction.signal', phase: 'failed', isAuto, turnId: this.turnId, reason: e.errorMessage });
          if (e.willRetry) {
            this.kernel.applyIntent(
              decodePiNoticeFrame(
                this.turnId,
                L(`Pi 压缩失败，将自动重试：${e.errorMessage}`, `Pi compaction failed and will retry: ${e.errorMessage}`),
              ),
            );
          } else {
            this.kernel.applyIntent(
              decodePiErrorFrame({
                turnId: this.turnId,
                message: L(`Pi 压缩失败：${e.errorMessage}`, `Pi compaction failed: ${e.errorMessage}`),
                code: e.errorMessage,
              }),
            );
          }
        } else if (e.aborted) {
          this.compaction.submit({ kind: 'compaction.signal', phase: 'canceled', isAuto, turnId: this.turnId });
          this.kernel.applyIntent(
            decodePiNoticeFrame(this.turnId, L('Pi 上下文压缩已中止', 'Pi compaction was aborted')),
          );
        } else {
          const validAfter =
            e.usageTotals && typeof e.estimatedTokensAfter === 'number' && Number.isFinite(e.estimatedTokensAfter) && e.estimatedTokensAfter >= 0
              ? e.estimatedTokensAfter
              : undefined;
          const settled = this.compaction.submit({
            kind: 'compaction.signal',
            phase: 'completed',
            isAuto,
            turnId: this.turnId,
            ...(validAfter !== undefined ? { tokensAfter: validAfter } : {}),
          });
          if (this.turnActive && isAuto && e.usageBuckets && settled.contextResetUsed !== undefined) {
            this.contextUsed = settled.contextResetUsed;
          }
        }
        this.resumeWatchdog('compaction');
        if (this.turnActive) {
          if (e.reason !== 'manual' && e.usageBuckets) {
            this.turnUsage.add(bucketsToBreakdown(e.usageBuckets), { calls: 1, model: this.modelSlug || undefined });
            if (e.usageCost !== undefined) this.sessionCostUsd += e.usageCost;
          }
          this.turnWatchdog.feed();
          void this.refreshSessionStats().catch(() => undefined);
        }
        return;
      }
      case 'auto_retry_start': {
        this.retryKernel.submit({
          kind: 'retry.signal',
          phase: 'scheduled',
          turnId: this.turnId,
          retryId: `pi-retry-${this.turnId}`,
          attempt: e.attempt,
          maxAttempts: e.maxAttempts,
          delayMs: e.delayMs,
          message: e.message,
          source: 'engine',
        });
        this.clearRetryTimer();
        this.pauseWatchdog('retry');
        this.retryResumeTimer = setTimeout(() => {
          this.retryResumeTimer = undefined;
          if (this.disposed || !this.turnActive) return;
          this.resumeWatchdog('retry');
          this.turnWatchdog.feed();
        }, Math.max(0, e.delayMs) + 250);
        this.retryResumeTimer.unref?.();
        return;
      }
      case 'auto_retry_end':
        this.clearRetryTimer();
        if (e.success) {
          this.turnError = undefined;
          this.retryKernel.submit({
            kind: 'retry.signal',
            phase: 'recovered',
            turnId: this.turnId,
            retryId: `pi-retry-${this.turnId}`,
            attempt: e.attempt,
            source: 'engine',
          });
        } else {
          this.retryKernel.submit({
            kind: 'retry.signal',
            phase: 'exhausted',
            turnId: this.turnId,
            retryId: `pi-retry-${this.turnId}`,
            attempt: e.attempt,
            ...(e.finalError !== undefined ? { message: e.finalError } : {}),
            source: 'engine',
          });
        }
        this.resumeWatchdog('retry');
        this.turnWatchdog.feed();
        return;
      case 'summarization_retry_scheduled': {
        this.retryKernel.submit({
          kind: 'retry.signal',
          phase: 'scheduled',
          turnId: this.turnId,
          noticeOnly: true,
          noticeKey: `summarization:${e.attempt}|${e.message}`,
          noticeText: L(
            `Pi 摘要重试 ${e.attempt}/${e.maxAttempts}：${e.message}（${Math.round(e.delayMs / 1000)}s 后）`,
            `Pi summarization retry ${e.attempt}/${e.maxAttempts}: ${e.message} (in ${Math.round(e.delayMs / 1000)}s)`,
          ),
        });
        this.turnWatchdog.feed();
        return;
      }
      case 'summarization_retry_attempt_start':
      case 'summarization_retry_finished':
        this.turnWatchdog.feed();
        return;
      case 'extension_error':
        this.kernel.applyIntent(
          decodePiNoticeFrame(
            this.turnId,
            L(`Pi 扩展报错（${e.extensionPath ?? 'unknown'}）：${e.detail}`, `Pi extension error (${e.extensionPath ?? 'unknown'}): ${e.detail}`),
          ),
        );
        return;
      default:
        return;
    }
  }

  private handleMessageUpdate(e: Extract<PiDecodedEventInbound, { kind: 'message_update' }>): void {
    if (!this.turnActive) return;
    if (e.usageBuckets) {
      const breakdown = bucketsToBreakdown(e.usageBuckets);
      const delta = this.streamUsage ? diffBreakdown(breakdown, this.streamUsage) : breakdown;
      this.streamUsage = breakdown;
      if (delta.inputTokens || delta.outputTokens) {
        this.turnUsage.addInFlight(delta, { model: this.modelSlug || undefined });
      }
    }
    if (e.deltaKind === 'text' && e.content) {
      this.streamText += e.content;
      this.kernel.applyIntent(decodePiStreamDeltaFrame(this.turnId, 'text', e.content));
      this.turnWatchdog.feed();
      return;
    }
    if (e.deltaKind === 'thinking' && e.content) {
      this.streamThinking += e.content;
      this.kernel.applyIntent(decodePiStreamDeltaFrame(this.turnId, 'thinking', e.content));
      this.turnWatchdog.feed();
      return;
    }
    if (e.deltaKind === 'text_end' && e.content !== undefined) {
      this.repairStream('text', e.content);
      return;
    }
    if (e.deltaKind === 'thinking_end' && e.content !== undefined) {
      this.repairStream('thinking', e.content);
      return;
    }
    if (e.deltaKind === 'error') {
      this.turnWatchdog.feed();
    }
  }
  /** 权威全文到达时补发缺口（漏收 delta 时的自愈；**只发确定的前缀后缀**）。
   *
   *  权威全文不以已见文本为前缀 = 两段内容对不上（乱序/丢帧/上游改语义）。此时
   *  **绝不**按已见长度切一段后缀拼上去 —— `abc` + `xyz123` 会拼成 `abc123`
   *  （错字且不可回溯）。
   *
   *  **诚实降级（不承诺修正）**：本端没有「替换整段正文」的事件通道，无法把已显示
   *  的错文本换成权威全文；这里只留痕 + 一次可见提示（保留已显示内容），并停止追加。
   *  真正的修正需要引擎侧重发或协议提供替换语义。 */
  private repairStream(kind: 'text' | 'thinking', authoritative: string): void {
    const seen = kind === 'text' ? this.streamText : this.streamThinking;
    // 判定（相等 / 非前缀 / 只补尾巴）落在 piStreamRepair.ts —— 「不拼接错字」那条
    // 反例在那边有对应用例，适配器只负责留痕与落状态。
    const decision = decidePiStreamRepair(seen, authoritative);
    if (decision.kind === 'noop') return;
    if (decision.kind === 'mismatch') {
      compatAudit.record('pi', 'protocol-mismatch', `${kind}-end-not-prefix`, {
        seen: decision.seenLength,
        authoritative: decision.authoritativeLength,
      });
      if (!this.streamRepairNoticed) {
        this.streamRepairNoticed = true;
        this.kernel.applyIntent(
          decodePiNoticeFrame(
            this.turnId,
            L(
              'Pi 返回的正文与已显示内容不一致，已保留已显示内容（不拼接错字）',
              'Pi returned text that does not match what was shown; keeping the displayed text (no fabricated splice)',
            ),
          ),
        );
      }
      if (kind === 'text') this.streamText = authoritative;
      else this.streamThinking = authoritative;
      return;
    }
    if (kind === 'text') this.streamText = authoritative;
    else this.streamThinking = authoritative;
    this.kernel.applyIntent(decodePiStreamDeltaFrame(this.turnId, kind, decision.tail));
  }

  private handleMessageEnd(e: Extract<PiDecodedEventInbound, { kind: 'message_end' }>): void {
    this.syncPersistedSessionFile(true);
    if (!this.turnActive || !e.isAssistant) return;
    const accounted = piMessageUsage(
      e.usageBuckets
        ? {
            input: e.usageBuckets.input,
            output: e.usageBuckets.output,
            cacheRead: e.usageBuckets.cacheRead,
            cacheWrite: e.usageBuckets.cacheWrite,
            totalTokens: e.usageTotals?.total,
            cost: e.usageCost !== undefined ? { total: e.usageCost } : undefined,
          }
        : undefined,
    );
    if (accounted.countable && accounted.breakdown) {
      this.turnUsage.add(accounted.breakdown, { calls: 1, model: e.messageModel });
      this.turnUsage.clearInFlight();
      this.streamUsage = undefined;
      if (accounted.totals) this.contextUsed = accounted.totals.total;
      if (accounted.costUsd !== undefined) this.sessionCostUsd += accounted.costUsd;
      this.kernel.applyIntent(decodePiUsageFrame(this.contextUsed, this.contextMax, this.sessionCostUsd));
    }
    if (e.text) this.repairStream('text', e.text);
    if (e.thinking) this.repairStream('thinking', e.thinking);
    for (const call of e.toolCalls) {
      if (this.toolArgs.has(call.id)) continue;
      this.emitToolStart(call.id, call.name, call.args);
    }
    if (e.stopReason === 'error') {
      this.turnError = { message: e.errorMessage ?? 'provider error', code: e.rawStopReason };
    } else {
      this.turnError = undefined;
      if (e.stopReason === 'aborted') this.turnSettlement.submit({ kind: 'turn.settlement', op: 'cancel-requested' });
    }
  }

  private handleToolStart(e: Extract<PiDecodedEventInbound, { kind: 'tool_execution_start' }>): void {
    if (!this.turnActive || !e.toolCallId || !e.toolName) return;
    this.emitToolStart(e.toolCallId, e.toolName, e.args, e.parentToolCallId);
    this.turnWatchdog.holdTool(e.toolCallId);
  }

  private emitToolStart(id: string, name: string, args: Record<string, unknown>, _parentToolCallId?: string): void {
    this.toolArgs.set(id, args);
    this.kernel.applyIntent(decodePiToolStartFrame({ turnId: this.turnId, toolCallId: id, toolName: name, args }));
  }

  private handleToolUpdate(e: Extract<PiDecodedEventInbound, { kind: 'tool_execution_update' }>): void {
    if (!this.turnActive || !e.toolCallId) return;
    const now = Date.now();
    const last = this.toolProgressAt.get(e.toolCallId) ?? 0;
    if (now - last < TOOL_PROGRESS_MIN_INTERVAL_MS) return;
    this.toolProgressAt.set(e.toolCallId, now);
    const updateFrame = decodePiToolUpdateFrame({
      turnId: this.turnId,
      toolCallId: e.toolCallId,
      toolName: e.toolName,
      partialResult: e.partialResult,
    });
    if (!updateFrame) return;
    this.kernel.applyIntent(updateFrame);
    this.turnWatchdog.feed();
  }

  private handleToolEnd(e: Extract<PiDecodedEventInbound, { kind: 'tool_execution_end' }>): void {
    if (!this.turnActive || !e.toolCallId) return;
    this.turnWatchdog.releaseTool(e.toolCallId);
    this.toolProgressAt.delete(e.toolCallId);
    this.kernel.applyIntent(
      decodePiToolEndFrame({
        turnId: this.turnId,
        toolCallId: e.toolCallId,
        toolName: e.toolName,
        isError: e.isError,
        result: e.result,
      }),
    );
    this.turnWatchdog.feed();
  }
  private settleToolFromResult(result: unknown): void {
    const endInput = extractPiToolEndInput(result);
    if (!endInput) return;
    this.turnWatchdog.releaseTool(endInput.toolCallId);
    this.kernel.applyIntent(
      decodePiToolEndFrame({
        turnId: this.turnId,
        ...endInput,
      }),
    );
  }

  // ---------------------------------------------------------------- 附件

  /** 图片内联（Pi `ImageContent`：`{type:'image', data, mimeType}`）。
   *  非白名单格式 / 读盘失败不丢信息 —— 退化为路径引用文本（见 attachmentNotes）。 */
  private collectImages(attachments?: string[]): PiInlineResult {
    return inlinePiImages(attachments, readInlineImageCapped);
  }

  /** 未内联的附件以路径告知模型（Pi 的 read 工具能读绝对路径；不静默丢附件）。
   *  **逐项**按路径集合取差集（图片读盘失败、非白名单格式、PDF 等文档都进清单）——
   *  配对规则落在 `piAttachments.ts`，那里钉住了「按数量切片会错列成功项」的反例。 */
  private attachmentNotes(attachments: string[] | undefined, inlined: ReadonlySet<string>): string | undefined {
    const leftover = piAttachmentLeftover(attachments, inlined);
    if (leftover.length === 0) return undefined;
    return L(
      `附件（未内联，可用 read 工具读取）：\n${leftover.map((p) => `- ${p}`).join('\n')}`,
      `Attachments (not inlined; readable with the read tool):\n${leftover.map((p) => `- ${p}`).join('\n')}`,
    );
  }

  // ---------------------------------------------------------------- 事件辅助

  /** 权限/计划轴的真实值域：Pi 只有一个中性档、没有 plan 模式（不随请求变化）。 */
  private emitModes(): void {
    this.kernel.applyIntent(decodePiModesFrame());
  }

  private emitThinking(): void {
    this.kernel.applyIntent(decodePiThinkingFrame(this.thinkingLevel, [...this.thinkingLevels], this.modelSlug));
  }
}
