import { randomUUID } from 'node:crypto';

import type {
  ClientSideConnection,
  ContentBlock,
  CreateElicitationRequest,
  CreateElicitationResponse,
  ElicitationContentValue,
  LoadSessionResponse,
  McpServer,
  NewSessionResponse,
  PromptResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionNotification,
} from '@agentclientprotocol/sdk';

import { antigravityCanonicalModelId, antigravityEffortFromModelId } from '@shared/antigravity';
import type { BackgroundTaskStatus, BackgroundTaskView } from '@shared/backgroundTask';
import { shellCommandTitle } from '@shared/shellCommand';
import { ASK_BACK_OPTION_ID, type PermissionMode, type ToolCallContent, type ToolCallStatus, type UsageInfo } from '@shared/types';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import { withDeadline } from '../../util/async';
import { sdkChannelFromConnection, type AcpChannel } from '../acp/acpChannel';
import { acpInitialize, acpOpenSession } from '../acp/acpHandshake';
import { compatAudit } from '../compatAudit';
import type { EngineAdapter, EngineEventSink } from '../EngineAdapter';
import { BackgroundLedger } from '../backgroundLedger';
import { isTerminal, ToolCardRegistry, type ToolCardState } from '../lifecycle/toolCardRegistry';
import { QuestionRegistry, type QuestionSettleReason } from '../lifecycle/questionRegistry';
import { buildToolCard, buildToolContent, SettledTools, type ToolCardFrame } from '../toolCard';
import { feedUsage, TurnUsageAccumulator } from '../turnUsage';
import { DEFAULT_TURN_WATCHDOG_MIN, TurnWatchdog } from '../turnWatchdog';
import {
  createAntigravityAcpProcess,
  type AntigravityAcpProcess,
  type AntigravityAcpProcessOptions,
} from './AntigravityAcpProcess';
import {
  acpConfigValues as configValues,
  acpPermissionOptions,
  acpText,
  acpToolStatus,
  configOption,
  sessionUpdateOf,
} from '../acp/acpWire';
import { planAcpPermission } from '../acp/acpPermission';
import { acpSessionUpdateKind, dispatchAcpSessionUpdate } from '../acp/acpSession';
import {
  acpToolOutputText,
  resolveAntigravityModelId,
} from './antigravityAcp';
import {
  antigravityBackgroundTaskId,
  parseAntigravityTaskCompletion,
  parseAntigravityTaskWaitInput,
  type AntigravityTaskCompletion,
  type AntigravityTaskWaitInput,
} from './antigravityBackgroundTask';
import {
  parseAntigravitySubagentMessage,
  type AntigravitySubagentMessage,
} from './antigravityContinuation';
import { buildElicitationStep, parseElicitationForm, type ElicitationForm } from './antigravityElicitation';
import {
  antigravityCliLogDir,
  antigravityFailureError,
  antigravityFailureLogMark,
  antigravityTerminalFailure,
  parseAntigravityFailureLog,
  readAntigravityFailureLog,
  type AntigravityFailureLogMark,
} from './antigravityFailure';
import { isAntigravityAuthRequired, isRecord, parseAntigravityInitialize, str } from './antigravityProtocol';
import { antigravityQuotaNotice, classifyAntigravityAccountError } from './antigravityQuota';
import {
  classifyAntigravityTurnError,
  type AntigravityTurnError,
} from './antigravityTurnError';
import { decidePromptStop } from './antigravityStopPolicy';
import { buildAntigravityToolPatch } from './antigravityToolPatch';
import { buildPromptTurnUsage } from './antigravityPromptUsage';
import { finishAntigravityTurn } from './antigravityTurnFinish';
import { SelfResumedQuiet } from './antigravitySelfResumedQuiet';
import { resolveSessionState } from './antigravitySessionState';
import { buildPromptBlocks, buildSessionParams, type AntigravitySessionParams } from './antigravitySessionInput';
import {
  elicitationAnswersOf,
  subagentViewOf,
  toolCardFrameOf,
} from './antigravityToolViews';
import { AntigravityTranscriptWatcher, DEFAULT_TRANSCRIPT_POLL_MS } from './antigravityTranscriptWatch';
import {
  AntigravitySubagentController,
  DEFAULT_SUBAGENT_BIND_TIMEOUT_MS,
} from './antigravitySubagentController';
import {
  ANTIGRAVITY_ACP_VERIFIED_VERSION,
  antigravityVersionAtLeast,
  probeAntigravityVersion,
  resolveAntigravityCli,
  type AntigravitySpawnSpec,
} from './resolveAntigravity';

/** agy 自起接续回合的静默收口窗口。
 *  agy 把长命令转后台后会先以 `end_turn` 结束本轮 prompt，待后台任务完成再被系统消息
 *  唤醒、**在没有任何 session/prompt 在途时**继续推送 session/update 与审批请求（2026-11-10
 *  实测：typecheck 转后台后桌面回合 12:37 就收口，agy 又自跑了十几分钟，期间的文本/工具
 *  全部被丢、写工具审批被取消 → 表现为「执行到 typecheck 就断开」）。这类回合没有
 *  PromptResponse 作结束信号，只能以「静默 + 无在途工具/审批」判定收口；为避免用户在任务
 *  实际完成后过度空等，默认取 30 秒，即使偶发思考过长误切成两段也只是多一对 turn.started/ended。 */
export const SELF_RESUMED_QUIET_MS = 30_000;

/** 值得接管成自起回合的 session/update 种类（排除配置/用量/标题等元信息帧）。 */
const SELF_RESUME_UPDATE_KINDS: ReadonlySet<string> = new Set([
  'agent_message_chunk',
  'agent_thought_chunk',
  'tool_call',
  'tool_call_update',
  'plan',
  'plan_update',
]);

interface PendingPermission {
  requestId: string;
  resolve: (response: RequestPermissionResponse) => void;
}

interface PendingElicitation {
  id: string;
  form: ElicitationForm;
  index: number;
  resolve: (response: CreateElicitationResponse) => void;
}

interface BackgroundCommandMeta {
  /** 发起该命令的工具调用 id。**可能缺席**：后台回执只由转录/回执文本观察到时没有 callId，
   *  此时只有账本条目、没有可回填的工具卡（消费点均已按缺席处理）。 */
  callId?: string;
  ledgerKey: string;
  taskId?: string;
  title: string;
  command?: string;
}

type AntigravitySessionState = NewSessionResponse | (LoadSessionResponse & Partial<NewSessionResponse>);

export interface AntigravityAdapterOptions {
  cwd: string;
  modelId?: string;
  effort?: string;
  permissionMode?: PermissionMode;
  planMode?: boolean;
  resumeSessionId?: string;
  quietResumeFallback?: boolean;
  extraDirs?: string[];
  mcpServers?: McpServer[];
  systemPrompt?: string;
  contextWindow?: number;
  cliPath?: string;
  acpArgs?: string[];
  accountSlot?: 1 | 2 | 3 | 4;
  credentialIsolated?: boolean;
  env?: NodeJS.ProcessEnv;
  unattended?: boolean;
  turnTimeoutMin?: number;
  /** 自起接续回合的静默收口窗口（毫秒，默认 {@link SELF_RESUMED_QUIET_MS}）；测试用。 */
  selfResumedQuietMs?: number;
  /** 本地转录轮询与非 yolo 交互挂起阈值（毫秒）；测试用。 */
  transcriptPollMs?: number;
  /** 空 ACP 回执等待原生派发证据的有界窗口（毫秒）；测试用。 */
  subagentDispatchBindTimeoutMs?: number;
  interactionStallMs?: number;
  probeVersion?: (explicitPath?: string) => string | undefined;
  resolveSpawn?: (args: string[], explicitPath?: string) => AntigravitySpawnSpec;
  createProcess?: (options: AntigravityAcpProcessOptions) => AntigravityAcpProcess;
}

export class AntigravityAdapter implements EngineAdapter {
  readonly commandsReady: Promise<void>;

  private process: AntigravityAcpProcess | undefined;
  private sessionId: string;
  private started = false;
  private disposed = false;
  private initializeSystemPrompt = false;
  private nativeResumeSessions = false;
  private nativeCloseSessions = false;
  private models: string[] = [];
  private model: string;
  private configOptions: SessionConfigOption[] = [];
  private permissionMode: PermissionMode;
  private planActive: boolean;
  private contextUsed = 0;
  private turnUsageUpdateSeen = false;
  private contextSize: number;
  private costUsd = 0;
  private turnId = 0;
  private turnActive = false;
  private turnResponse: Promise<PromptResponse> | undefined;
  private turnStartAt = 0;
  private turnTextTail = '';
  private turnFailureLogMark: AntigravityFailureLogMark | undefined;
  private turnError: { message: string; code?: string; transient?: boolean; quotaExhausted?: boolean } | undefined;
  private readonly turnUsage = new TurnUsageAccumulator();
  /** 异步子代理与后台命令的父进程活性账，与卡片的 detached 表达分离。 */
  private readonly background: BackgroundLedger;
  private readonly subagents: AntigravitySubagentController;
  /** agy 后台命令账（task-<n> 与未拿到 taskId 的回合末 in_progress 命令卡双向索引）。 */
  private readonly backgroundCommandsByTask = new Map<string, BackgroundCommandMeta>();
  private readonly backgroundCommandsByCall = new Map<string, BackgroundCommandMeta>();
  private readonly unlinkedBackgroundCommands: BackgroundCommandMeta[] = [];
  private readonly backgroundTaskDetailIds = new Set<string>();
  private readonly settledTaskIds = new Set<string>();
  private readonly turnToolCallIds = new Set<string>();
  private readonly turnWatchdog: TurnWatchdog;
  private readonly settledTools = new SettledTools();
  /** 工具卡生命周期内核：只接 ACP `tool_call` / `tool_call_update` 的**主工具卡**路径
   *  （开卡/进度走 upsert，终态走 settle；跨回合迟到终态走 openAndSettle 单帧兜底）。
   *  antigravity 的帧是**逐帧重建**的（content 由当前 update + 累积 rawInput 重算），终态帧
   *  会丢掉只在开卡帧声明的结构（子代理运行中 ids 与历史 transcriptIds 都由输出认领）；
   *  registry 让终态帧改由合并态重建，开卡结构在结构上不可能缺。清账点与 `settledTools`
   *  同处（start / 回合起点 / dispose）。 */
  private readonly toolCards = new ToolCardRegistry();
  private readonly toolArgs = new Map<string, Record<string, unknown>>();
  private readonly planTextByTool = new Map<string, string>();
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  private readonly pendingElicitations = new Map<string, PendingElicitation>();
  /** 提问卡生命周期内核：`PendingElicitation` 只保留协议聚合（flow → 表单/当前题/回包 resolve），
   *  「哪张卡待答、答案是什么、按什么结论收卡」全部归 registry —— 整单回包由 registry 账推导，
   *  收卡（回切/跳过/取消/回合终态/dispose）永不擦答案。清账点：start / dispose。 */
  private readonly questions = new QuestionRegistry();
  /** 当前回合是否为适配器接管的自起接续回合（无 session/prompt 在途，靠静默收口）。 */
  private selfResumed = false;
  private readonly selfResumedQuiet: SelfResumedQuiet;
  /** 自起回合内尚未终态的工具；静默收口前必须清空，避免长命令执行中被误判结束。 */
  private readonly liveToolIds = new Set<string>();
  private elicitationCounter = 0;
  private replaySuppression = 0;
  private suppressIdleUpdates = false;
  private spawnedSkipPermissions = false;
  private pendingPermissionRespawn = false;
  private needsTranscriptCursorSync = false;
  private respawning = false;
  private activeAcpArgs: string[] = [];
  private readonly transcriptWatcher: AntigravityTranscriptWatcher;
  private markCommandsReady: (() => void) | undefined;

  constructor(
    private readonly opts: AntigravityAdapterOptions,
    private readonly emit: EngineEventSink,
  ) {
    this.selfResumedQuiet = new SelfResumedQuiet(opts.selfResumedQuietMs ?? SELF_RESUMED_QUIET_MS);
    this.background = new BackgroundLedger(
      { emit: (status) => this.emit({ type: 'background.status', ...status }) },
      { pendingChannel: true, pendingTtlMs: 30_000 },
    );
    this.transcriptWatcher = new AntigravityTranscriptWatcher(
      {
        sessionId: () => this.sessionId,
        cwd: opts.cwd,
        acpArgs: () => this.activeAcpArgs,
        ...(opts.env ? { env: opts.env } : {}),
        skipPermissions: () => this.spawnedSkipPermissions,
        isBusyOnAcp: () =>
          this.disposed ||
          !this.started ||
          this.respawning ||
          (this.turnActive && !this.transcriptWatcher.isProjectingTurn),
        hasBackgroundPending: () => this.background.hasPending(),
        isSubagentMessageConsumed: (childId) => this.subagents.isCompletionHandled(childId),
        onTaskCompletion: (task) => this.settleBackgroundTask(task, false),
        onSubagentMessage: (msg) => this.settleSubagentCompletion(msg, false),
        onOpenTurn: () => this.adoptTranscriptTurn(),
        onThinking: (text) => {
          this.turnWatchdog.feed();
          this.emit({ type: 'thinking.delta', turnId: this.turnId, text });
        },
        onText: (text) => {
          this.turnWatchdog.feed();
          this.turnTextTail = (this.turnTextTail + text).slice(-2048);
          this.emit({ type: 'text.delta', turnId: this.turnId, text });
        },
        onToolCall: (update, isUpdate) => {
          this.turnWatchdog.feed();
          this.upsertTool(update, isUpdate);
        },
        onTurnComplete: (summary) => this.finishTranscriptTurn(summary),
        onInteractionStall: () => {
          void this.runInteractionContinuationPrompt();
        },
        onBackgroundTaskStarted: (taskId) => this.linkUnlinkedBackgroundTask(taskId),
      },
      {
        ...(opts.transcriptPollMs === undefined ? {} : { pollMs: opts.transcriptPollMs }),
        ...(opts.interactionStallMs === undefined ? {} : { stallMs: opts.interactionStallMs }),
      },
    );
    this.subagents = new AntigravitySubagentController(() => ({
      background: this.background,
      transcript: this.transcriptWatcher,
      upsertTool: (update, isUpdate, extraContent, forcedStatus) => this.upsertTool(update, isUpdate, extraContent, forcedStatus),
      canWatch: () => !this.disposed && this.started && !this.turnActive && this.background.hasPending(),
      isDisposed: () => this.disposed,
      pollMs: this.opts.transcriptPollMs ?? DEFAULT_TRANSCRIPT_POLL_MS,
      bindTimeoutMs: this.opts.subagentDispatchBindTimeoutMs ?? DEFAULT_SUBAGENT_BIND_TIMEOUT_MS,
    }));
    this.sessionId = opts.resumeSessionId ?? '';
    this.model = opts.modelId ?? '';
    this.permissionMode = opts.permissionMode ?? 'default';
    this.planActive = opts.planMode === true;
    this.contextSize = opts.contextWindow ?? 0;
    this.turnWatchdog = new TurnWatchdog(
      () => this.opts.turnTimeoutMin || DEFAULT_TURN_WATCHDOG_MIN,
      (minutes) => this.onWatchdogFire(minutes),
      () => this.onWatchdogKill(),
    );
    this.commandsReady = new Promise<void>((resolve) => {
      this.markCommandsReady = resolve;
    });
  }

  private connection(): ClientSideConnection {
    if (!this.process || this.disposed) throw new Error(L('Antigravity ACP 进程尚未启动', 'Antigravity ACP is not running'));
    return this.process.connection;
  }

  async start(): Promise<{ engineSessionId: string }> {
    if (this.disposed) throw new Error(L('Antigravity 适配器已释放', 'Antigravity adapter has been disposed'));
    if (this.started) return { engineSessionId: this.sessionId };
    // 新进程/新会话起点清工具卡状态机（对齐 claude/kimi/codex/dsh 的 start() 清账点；
    // 跨代迟到终态走 openAndSettle 单帧兜底，不因清账丢卡）。
    this.toolCards.clear();
    this.questions.clear();
    this.emit({ type: 'session.status', status: 'starting' });
    if (this.opts.credentialIsolated === false) {
      const message = L('当前 agy 使用系统共享凭据，备用槽不是已验证的独立账号，已阻止启动以避免串号', 'This agy profile shares OS credentials. The backup slot is not a verified independent account; startup was blocked to prevent account confusion');
      this.emit({ type: 'error', source: 'provider', message, code: 'antigravity-account-unverified' });
      this.emit({ type: 'session.status', status: 'error', detail: 'account-unverified' });
      throw new Error(message);
    }
    const version = (this.opts.probeVersion ?? probeAntigravityVersion)(this.opts.cliPath);
    if (!antigravityVersionAtLeast(version, ANTIGRAVITY_ACP_VERIFIED_VERSION)) {
      const message = L(
        `Antigravity CLI 版本过低（${version ?? '未知'}），本适配器要求 >= ${ANTIGRAVITY_ACP_VERIFIED_VERSION}；请运行 agy update`,
        `Antigravity CLI is too old (${version ?? 'unknown'}); this adapter requires >= ${ANTIGRAVITY_ACP_VERIFIED_VERSION}. Run agy update`,
      );
      this.emit({ type: 'error', source: 'engine', message, code: 'antigravity-version-too-old' });
      this.emit({ type: 'session.status', status: 'error', detail: 'version-too-old' });
      throw new Error(message);
    }

    const args = this.buildAcpArgs();
    this.activeAcpArgs = args;
    this.spawnedSkipPermissions = args.includes('--dangerously-skip-permissions');
    const spec = (this.opts.resolveSpawn ?? resolveAntigravityCli)(args, this.opts.cliPath);
    try {
      this.process = (this.opts.createProcess ?? createAntigravityAcpProcess)({
        command: spec.command,
        args: spec.args,
        cwd: this.opts.cwd,
        env: this.opts.env,
        ...(spec.shell ? { shell: true } : {}),
        handlers: {
          sessionUpdate: async (params) => this.onSessionUpdate(params),
          requestPermission: async (params) => this.onPermissionRequest(params),
          createElicitation: async (params) => this.onElicitation(params),
        },
        onExit: (info) => this.onProcessExit(info),
      });
    } catch (error) {
      const message = L(
        `无法启动 agy ACP：${error instanceof Error ? error.message : String(error)}`,
        `Failed to launch agy ACP: ${error instanceof Error ? error.message : String(error)}`,
      );
      this.emit({ type: 'error', source: 'client', message, code: 'antigravity-spawn-failed' });
      this.emit({ type: 'session.status', status: 'error', detail: 'spawn-failed' });
      throw new Error(message);
    }

    log.info('engine.antigravity', 'ACP process spawned', {
      command: spec.label,
      cwd: this.opts.cwd,
      pid: this.process.pid,
      resumed: Boolean(this.opts.resumeSessionId),
    });

    try {
      // 测试注入的假进程只给 `connection`：握手/开会话只用到 request，client 处理器
      // 在进程工厂构造时已固定，从连接收一个只读通道即可。
      const channel = this.process?.channel ?? sdkChannelFromConnection(this.connection());
      const initialize = await acpInitialize(channel, {
        clientInfo: { name: 'CyberSlots', version: '0.1.0' },
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          elicitation: true,
        },
        timeoutMs: 30_000,
        timeoutError: () => new Error('Antigravity ACP initialize timed out'),
        expectedProtocolVersion: 1,
        onProtocolMismatch: (actual) => {
          compatAudit.record('antigravity', 'protocol-mismatch', 'unsupported ACP protocol', actual);
          return new Error(L(`不支持的 Antigravity ACP 协议版本：${String(actual)}`, `Unsupported Antigravity ACP protocol version: ${String(actual)}`));
        },
      });
      this.applyInitializeCapabilities(initialize.raw);
      const session = await this.openSession(channel);
      this.applySessionState(session, this.opts.resumeSessionId);
      const requestedModel = antigravityCanonicalModelId(this.opts.modelId ?? '', this.models);
      if (requestedModel && requestedModel !== this.model) await this.setModel(requestedModel);
      // 旧会话把深度编码在 modelId 里（`…-high`）；未显式存 effort 时按后缀补齐。
      const requestedEffort = this.opts.effort ?? antigravityEffortFromModelId(this.opts.modelId ?? '', this.models);
      if (requestedEffort) await this.applyEffort(requestedEffort);
      await this.applyMode();
      this.started = true;
      this.emitUsageUpdate();
      this.emit({ type: 'session.status', status: 'idle' });
      const commandTimer = setTimeout(() => this.markCommandsReady?.(), 5_000);
      commandTimer.unref?.();
      return { engineSessionId: this.sessionId };
    } catch (error) {
      const auth = isAntigravityAuthRequired(error);
      const detail = error instanceof Error ? error.message : String(error);
      const restricted = classifyAntigravityAccountError(detail) === 'restricted';
      const stderr = this.process?.stderrTail.slice(-8).join('\n');
      const authHint = this.opts.accountSlot && this.opts.accountSlot > 1
        ? L(`请在设置 → Antigravity → 账号 ${this.opts.accountSlot} 完成隔离账号登录`, `Sign in to isolated account ${this.opts.accountSlot} under Settings → Antigravity`)
        : L('请先运行 agy acp --login 完成官方登录', 'Run agy acp --login to sign in');
      const message = auth
        ? L(`Antigravity CLI 未登录：${authHint}，然后重试`, `Antigravity CLI is not signed in. ${authHint}, then retry`)
        : L(`Antigravity ACP 启动失败：${detail}${stderr ? `\n${stderr}` : ''}`, `Failed to start Antigravity ACP: ${detail}${stderr ? `\n${stderr}` : ''}`);
      compatAudit.record('antigravity', auth || restricted ? 'rejected-method' : 'protocol-mismatch', auth ? 'authentication required' : restricted ? 'account restricted' : 'ACP start failed', detail);
      this.emit({
        type: 'error',
        source: auth || restricted ? 'provider' : 'engine',
        message,
        code: auth ? 'antigravity-auth-required' : restricted ? 'antigravity-account-restricted' : 'antigravity-start-failed',
      });
      this.emit({ type: 'session.status', status: 'error', detail: auth ? 'auth-required' : restricted ? 'account-restricted' : 'start-failed' });
      await this.dispose();
      throw new Error(message);
    }
  }

  private sessionParams(): AntigravitySessionParams {
    // 纯构造下沉（`antigravitySessionInput.buildSessionParams`）：`_meta` 只在
    // 「初始化 prompt + 配置了 systemPrompt」时出现，多写会让引擎把首轮当带附加指令。
    return buildSessionParams(
      {
        cwd: this.opts.cwd,
        ...(this.opts.mcpServers === undefined ? {} : { mcpServers: this.opts.mcpServers }),
        ...(this.opts.extraDirs === undefined ? {} : { extraDirs: this.opts.extraDirs }),
        ...(this.opts.systemPrompt === undefined ? {} : { systemPrompt: this.opts.systemPrompt }),
      },
      this.initializeSystemPrompt,
    );
  }

  private applyInitializeCapabilities(raw: unknown): void {
    const capabilities = parseAntigravityInitialize(raw).capabilities;
    this.initializeSystemPrompt = capabilities.systemPromptAppend;
    this.nativeResumeSessions = capabilities.sessions.resume;
    this.nativeCloseSessions = capabilities.sessions.close;
  }

  private async openSession(channel: AcpChannel): Promise<AntigravitySessionState> {
    return acpOpenSession<AntigravitySessionState>(channel, {
      params: this.sessionParams(),
      resumeSessionId: this.opts.resumeSessionId,
      preferNativeResume: this.nativeResumeSessions,
      shouldFallback: (error) => {
        const detail = error instanceof Error ? error.message : String(error);
        return !isAntigravityAuthRequired(error) && classifyAntigravityAccountError(detail) === 'unavailable';
      },
      onResumeStart: () => {
        this.replaySuppression += 1;
      },
      onResumeEnd: () => {
        this.replaySuppression -= 1;
        this.suppressIdleUpdates = true;
      },
      onFallback: async (error, createFresh) => {
        const detail = error instanceof Error ? error.message : String(error);
        compatAudit.record('antigravity', 'rejected-method', 'session/resume|load failed; starting a fresh session', detail);
        const session = await createFresh();
        this.suppressIdleUpdates = false;
        this.emit({ type: 'session.meta', patch: { resumeDowngraded: true } });
        if (!this.opts.quietResumeFallback) {
          this.emit({
            type: 'error',
            source: 'engine',
            message: L('Antigravity 会话恢复失败，已新建会话继续（本地历史将按既有种子路径交接）', 'Antigravity session resume failed; started a fresh session (local history follows the existing seed path)'),
            code: 'antigravity-resume-missing',
          });
        }
        return session;
      },
    });
  }

  private applySessionState(session: AntigravitySessionState, fallbackId?: string): void {
    // 投影解析下沉为纯函数（`antigravitySessionState`）：模型基名列表优先取
    // `configOptions.model` 的枚举值、plan 粘性只置真 —— 都在那里有单测。
    const resolved = resolveSessionState({
      session,
      ...(fallbackId === undefined ? {} : { fallbackId }),
      currentModel: this.model,
      currentPlanActive: this.planActive,
    });
    this.sessionId = resolved.sessionId;
    this.configOptions = resolved.configOptions;
    this.models = resolved.models;
    this.model = resolved.model;
    this.planActive = resolved.planActive;
    this.announceModels();
    this.announceThinking();
    this.announceModes();
  }

  private announceModels(): void {
    this.emit({
      type: 'models.update',
      current: this.model,
      available: this.models.length ? [...this.models] : this.model ? [this.model] : [],
    });
  }

  private announceThinking(): void {
    const option = configOption(this.configOptions, 'thought_level');
    const available = configValues(option);
    if (!available.length) return;
    this.emit({
      type: 'thinking.update',
      current: typeof option?.currentValue === 'string' ? option.currentValue : '',
      available,
      model: this.model || undefined,
    });
  }

  private announceModes(): void {
    this.emit({
      type: 'modes.update',
      current: this.permissionMode,
      available: configOption(this.configOptions, 'mode') ? ['default', 'auto', 'yolo'] : [],
      planMode: this.planActive,
    });
  }

  async prompt(text: string, attachments?: string[], effort?: string): Promise<void> {
    // 用户新消息优先于自起接续回合：先停转录尾随并收口合成回合，再正常起新回合。
    if (this.turnActive && this.selfResumed) this.finishTurn('background');
    if (this.turnActive) throw new Error(L('Antigravity 引擎正忙（回合进行中）', 'Antigravity is busy (a turn is already running)'));
    this.subagents.detachUnbound();
    this.transcriptWatcher.stop();
    const wantSkipPermissions = this.permissionMode === 'yolo' || this.opts.unattended === true;
    if (
      this.pendingPermissionRespawn ||
      (!this.opts.resolveSpawn &&
        !this.opts.unattended &&
        wantSkipPermissions !== this.spawnedSkipPermissions &&
        Boolean(this.sessionId))
    ) {
      await this.respawnForPermissions();
    } else if (this.needsTranscriptCursorSync) {
      await this.syncTranscriptCursorBeforePrompt();
    }
    if (effort) await this.applyEffort(effort);
    const blocks = this.promptBlocks(text, attachments);
    this.suppressIdleUpdates = false;
    this.startTurn();
    this.transcriptWatcher.markPromptTurnStart();
    const response = this.connection().prompt({ sessionId: this.sessionId, prompt: blocks });
    this.turnResponse = response;
    await this.awaitTurn(response);
  }

  async steer(text: string, attachments?: string[], _messageId?: string): Promise<boolean> {
    if (!this.turnActive) return false;
    if (this.selfResumed) {
      // 自起回合没有在途 prompt 可接力：收口后返回 false，由调用方按普通消息排队/重发。
      this.finishTurn('background');
      return false;
    }
    this.turnTextTail = '';
    const blocks = this.promptBlocks(text, attachments);
    const response = this.connection().prompt({ sessionId: this.sessionId, prompt: blocks });
    this.turnResponse = response;
    void response.catch((error: unknown) => {
      if (this.turnResponse !== response) return;
      const detail = error instanceof Error ? error.message : String(error);
      this.turnError = this.classifyTurnError(detail);
    });
    return true;
  }

  private promptBlocks(text: string, attachments?: string[]): ContentBlock[] {
    // 图片读取用默认实现（真实 `readInlineImageCapped`），单测另注入桩。
    return buildPromptBlocks({
      text,
      ...(attachments === undefined ? {} : { attachments }),
    });
  }

  private async awaitTurn(initial: Promise<PromptResponse>): Promise<void> {
    let current = initial;
    for (;;) {
      try {
        const response = await current;
        if (this.turnResponse !== current) {
          if (!this.turnResponse) return;
          current = this.turnResponse;
          continue;
        }
        // agy 1.5.5 及以前不发 usage_update；PromptResponse.usage 仍逐回合入账，不做进程累计差分。
        // agy 1.5.8 起 usage_update.used/size 才是当前上下文水位：多模型调用的回合里
        // inputTokens 是累计输入（实测 edit 为 28457），不能覆盖最后的 used（14578）。
        const turnUsage = buildPromptTurnUsage(response, this.turnToolCallIds.size);
        if (!this.turnUsageUpdateSeen && turnUsage.contextUsed !== undefined) {
          this.contextUsed = turnUsage.contextUsed;
        }
        if (turnUsage.usage) {
          feedUsage(this.turnUsage, turnUsage.usage, { model: this.model || undefined });
        }
        // 停止原因判定已下沉为纯函数（`antigravityStopPolicy`）：顺序语义（配额伪装 >
        // 终止通知 > 正常结束）与用户可见文案都在那里单测，这里只执行副作用。
        const decision = decidePromptStop({
          stopReason: response.stopReason,
          tail: this.turnTextTail,
          quotaNotice: antigravityQuotaNotice(this.turnTextTail) ?? undefined,
          terminalFailure: antigravityTerminalFailure(this.turnTextTail),
        });
        if (decision.kind === 'end') {
          if (decision.unrecognizedQuota) {
            compatAudit.record('antigravity', 'protocol-mismatch', 'unrecognized quota notice suffix', this.turnTextTail.length);
          }
          const runningTaskIds = this.transcriptWatcher.collectTurnEndRunningTaskIds();
          this.subagents.bindFromTranscript();
          this.subagents.scheduleBinding();
          this.promoteOpenExecuteToolsAtTurnEnd(runningTaskIds);
          this.finishTurn(this.selfResumed ? 'background' : 'end_turn');
          return;
        }
        if (decision.kind === 'cancelled') {
          this.finishTurn('cancelled');
          return;
        }
        if (decision.kind === 'quota') {
          // 硬额度通知伪装成正常助手文本 + end_turn（实测 2026-11-10）：必须转成 quota
          // error，恢复器才有机会坐实 /usage 并串行切号。只分类官方通知子串 ——
          // 前置正文里的 403/ToS 不得熔断切号，也不进入错误日志。
          compatAudit.record('antigravity', 'protocol-mismatch', 'quota notice returned as assistant text', this.model);
          this.turnError = this.classifyTurnError(decision.notice);
          this.finishTurn('error');
          return;
        }
        if (decision.kind === 'terminal') {
          let detail = this.turnFailureLogMark ? readAntigravityFailureLog(this.turnFailureLogMark) : undefined;
          if (!detail && this.turnFailureLogMark) {
            // agy 的 errorreport 与 ACP 终态几乎同帧；给日志落盘一个短窗口后重读一次。
            await new Promise((resolve) => setTimeout(resolve, 30));
            detail = readAntigravityFailureLog(this.turnFailureLogMark);
          }
          // stderr 是 60 行环形缓冲，不能靠长度索引；只扫描最近行，且解析器只认白名单错误。
          detail ??= parseAntigravityFailureLog((this.process?.stderrTail ?? []).slice(-12).join('\n'));
          compatAudit.record('antigravity', 'protocol-mismatch', 'agent terminated notice', detail?.kind ?? 'unknown');
          this.turnError = antigravityFailureError(detail);
          this.finishTurn('error');
          return;
        }
        if (decision.kind === 'unknown') {
          compatAudit.record('antigravity', 'unknown-event', 'unknown prompt stopReason', decision.stopReason);
          // 字面量保持紧贴 `code:`：`turnRetry.engineCodes` 靠 `code: '<id>'` 扫描冻结表，
          // 写成三元会让该码从表里消失（进而触发「表里残留」假红）。
          this.turnError = {
            message: L(
              `Antigravity 返回未知停止原因：${decision.stopReason}`,
              `Antigravity returned an unknown stop reason: ${decision.stopReason}`,
            ),
            code: 'antigravity-stop-unknown',
          };
          this.finishTurn('error');
          return;
        }
        this.turnError = { message: decision.message, code: decision.code };
        this.finishTurn('error');
        return;
      } catch (error) {
        if (this.turnResponse !== current) {
          if (!this.turnResponse) return;
          current = this.turnResponse;
          continue;
        }
        const detail = error instanceof Error ? error.message : String(error);
        this.turnError = this.classifyTurnError(detail);
        await this.process?.connection.cancel({ sessionId: this.sessionId }).catch(() => undefined);
        this.finishTurn('error');
        return;
      }
    }
  }

  private classifyTurnError(detail: string): AntigravityTurnError {
    return classifyAntigravityTurnError(detail);
  }

  async cancel(): Promise<void> {
    if (!this.turnActive) return;
    this.cancelPendingRequests('cancel');
    await this.connection().cancel({ sessionId: this.sessionId });
    this.subagents.interrupt();
    if (this.background.hasPending()) this.background.rollback();
    else this.background.quietReset();
    // 自起回合没有 PromptResponse(cancelled) 收尾，取消即就地结算。
    if (this.selfResumed) this.finishTurn('cancelled');
  }

  async setModel(modelId: string): Promise<void> {
    const requested = antigravityCanonicalModelId(modelId, this.models);
    if (!requested) return;
    const legacyEffort = antigravityEffortFromModelId(modelId, this.models);
    if (requested === this.model) {
      if (legacyEffort) await this.applyEffort(legacyEffort);
      return;
    }
    try {
      await this.connection().unstable_setSessionModel({ sessionId: this.sessionId, modelId: requested });
    } catch (error) {
      compatAudit.record('antigravity', 'rejected-method', 'session/set_model failed', error instanceof Error ? error.message : String(error));
      throw error;
    }
    this.model = requested;
    if (!this.models.includes(requested)) this.models.push(requested);
    if (legacyEffort) await this.applyEffort(legacyEffort);
    if (this.opts.systemPrompt?.trim() && this.initializeSystemPrompt) {
      this.replaySuppression += 1;
      try {
        const session = await this.connection().loadSession({ ...this.sessionParams(), sessionId: this.sessionId });
        this.configOptions = session.configOptions ?? this.configOptions;
      } finally {
        this.replaySuppression -= 1;
        this.suppressIdleUpdates = true;
      }
    }
    this.announceModels();
    this.announceThinking();
  }

  /** 思考档切换：**仅在当前会话真的暴露了该档位时**下发。
   *  模型不支持目标档位（或整个会话没有 thought_level 配置）时静默跳过 ——
   *  `prompt(..., effort)` / 旧 modelId 的档位后缀 / 启动参数都可能带来一个
   *  当前模型不支持的档位，把 setSessionConfigOption 的拒绝抛给用户会让整个
   *  回合（甚至 start）失败，而档位只是偏好。 */
  private async applyEffort(effort: string): Promise<void> {
    const option = configOption(this.configOptions, 'thought_level');
    const available = configValues(option);
    if (!option || !available.includes(effort)) {
      log.debug('engine.antigravity', 'thought_level unavailable; effort skipped', { effort, available, model: this.model });
      return;
    }
    const response = await this.connection().setSessionConfigOption({ sessionId: this.sessionId, configId: 'thought_level', value: effort });
    this.configOptions = response.configOptions;
    this.announceThinking();
  }

  async setMode(mode: PermissionMode): Promise<void> {
    const previous = this.permissionMode;
    this.permissionMode = mode;
    try {
      await this.applyMode(true);
      if (this.spawnedSkipPermissions && !this.opts.unattended && mode !== 'yolo') {
        if (this.turnActive) this.pendingPermissionRespawn = true;
        else if (this.started && this.sessionId) await this.respawnForPermissions();
      } else if (mode === 'yolo') {
        this.pendingPermissionRespawn = false;
      }
    } catch (error) {
      this.permissionMode = previous;
      this.announceModes();
      throw error;
    }
  }

  async setPlanMode(active: boolean): Promise<void> {
    const previous = this.planActive;
    this.planActive = active;
    try {
      await this.applyMode(true);
    } catch (error) {
      this.planActive = previous;
      this.announceModes();
      throw error;
    }
  }

  private async applyMode(required = false): Promise<void> {
    const modeOption = configOption(this.configOptions, 'mode');
    if (!modeOption) {
      compatAudit.record('antigravity', 'rejected-method', 'session mode config is unavailable');
      if (required) throw new Error(L('当前 Antigravity 会话未提供权限模式配置', 'This Antigravity session does not provide a permission mode config'));
      this.announceModes();
      return;
    }
    const available = configValues(modeOption);
    const autoValue = available.includes('auto') ? 'auto' : 'accept-edits';
    const value = this.planActive ? 'plan' : this.permissionMode === 'default' ? 'default' : autoValue;
    const response = await this.connection().setSessionConfigOption({ sessionId: this.sessionId, configId: 'mode', value });
    this.configOptions = response.configOptions;
    this.announceModes();
  }

  private emitRunningWhenAnswersSettled(): void {
    if (!this.turnActive || this.pendingPermissions.size > 0 || this.questions.pendingCount() > 0) return;
    // 只有真实结清全部待答审批/提问卡后才恢复看门狗：多问换题期、无效 requestId 或尚有并发卡时保持暂停。
    this.turnWatchdog.resume();
    this.emit({ type: 'session.status', status: 'running' });
  }

  answerPermission(requestId: string, optionId?: string | string[], note?: string): void {
    const permission = this.pendingPermissions.get(requestId);
    if (permission) {
      this.pendingPermissions.delete(requestId);
      const selected = Array.isArray(optionId) ? optionId[0] : optionId;
      permission.resolve({
        outcome: selected !== undefined ? { outcome: 'selected', optionId: selected } : { outcome: 'cancelled' },
      });
      this.emit({ type: 'permission.resolved', requestId, ...(optionId !== undefined ? { optionId } : {}), ...(note !== undefined ? { note } : {}) });
      this.emitRunningWhenAnswersSettled();
      return;
    }
    const [elicitationId = ''] = requestId.split(':');
    const elicitation = this.pendingElicitations.get(elicitationId);
    if (!elicitation) return;
    // 迟到的旧题作答（回切后 UI 仍可能提交上一张卡）：不是当前题就幂等丢弃，
    // 绝不能让旧卡的答案落到当前题上（迁移前会把旧值算到当前字段）。
    if (requestId !== `${elicitation.id}:${elicitation.index}`) return;
    if (optionId === ASK_BACK_OPTION_ID && elicitation.index > 0) {
      // 回上一题：当前题按「取消」结清但**不**上抛 resolved（事件形状与迁移前一致），
      // 上一题由 present 重开新代（旧答案不串到新代）。
      this.questions.settle(requestId, 'cancelled');
      elicitation.index -= 1;
      this.presentElicitationField(elicitation);
      return;
    }
    const field = elicitation.form.fields[elicitation.index];
    if (!field) {
      this.questions.settle(requestId, 'cancelled');
      elicitation.resolve({ action: 'cancel' });
      this.pendingElicitations.delete(elicitationId);
      this.emit({ type: 'permission.resolved', requestId });
      this.emitRunningWhenAnswersSettled();
      return;
    }
    if (optionId === undefined && note === undefined) {
      // 整单取消（用户关掉提问）：该题按取消结清后裸收卡（折叠层读作未答）。
      this.questions.settle(requestId, 'cancelled');
      this.emit({ type: 'permission.resolved', requestId });
      elicitation.resolve({ action: 'cancel' });
      this.pendingElicitations.delete(elicitationId);
      this.emitRunningWhenAnswersSettled();
      return;
    }
    this.questions.answer(requestId, {
      selected: Array.isArray(optionId) ? optionId : optionId !== undefined ? [optionId] : [],
      ...(note !== undefined ? { custom: note } : {}),
    });
    this.questions.settle(requestId, 'answered');
    this.emit({ type: 'permission.resolved', requestId, ...(optionId !== undefined ? { optionId } : {}), ...(note !== undefined ? { note } : {}) });
    elicitation.index += 1;
    if (elicitation.index >= elicitation.form.fields.length) {
      elicitation.resolve({ action: 'accept', content: this.elicitationAnswers(elicitation) });
      this.pendingElicitations.delete(elicitationId);
      this.emitRunningWhenAnswersSettled();
      return;
    }
    this.presentElicitationField(elicitation);
  }

  /** 整单回包：按表单字段顺序从 registry 账推导（答案唯一真源，收卡不擦答案）。
   *  `skip` 显式跳过的字段沿用迁移前语义（选项值原样回喂）。 */
  private elicitationAnswers(pending: PendingElicitation): Record<string, ElicitationContentValue> {
    return elicitationAnswersOf(pending, (requestId, index) => this.questions.get(`${requestId}:${index}`)?.answer);
  }

  setContextWindow(size: number): void {
    if (size > 0) {
      this.contextSize = size;
      this.emitUsageUpdate();
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.subagents.dispose();
    this.transcriptWatcher.stop();
    if (this.background.hasPending()) this.background.rollback();
    this.clearBackgroundCommandTracking();
    const hadPending = this.pendingPermissions.size > 0 || this.pendingElicitations.size > 0;
    // 先按 dispose 取消全部在途提问/审批（按 cancelled 结清，而不是被 finishTurn 当成 turn-end/skipped）。
    this.cancelPendingRequests('dispose');
    // 再按取消结清在途回合（与 dsh/omp/kimi 的 dispose 同口径）：进程销毁后的
    // exit 回调会把残留回合判成 error，用户看到的却是「停止」——语义不一致。
    if (this.turnActive) this.finishTurn('cancelled');
    // 释放即作废本代工具卡账（本回合已在上一条收口；此后只可能是迟到帧兜底）。
    this.toolCards.clear();
    this.questions.clear();
    this.turnWatchdog.disarm();
    // 若刚才结清了 ACP 挂起请求，让 SDK 的 cancel 回包异步写入微任务排干，避免立刻 stdin.end() 触发 WRITE_AFTER_END。
    if (hadPending) await new Promise<void>((resolve) => setImmediate(resolve));
    const process = this.process;
    this.process = undefined;
    if (process && this.nativeCloseSessions && this.sessionId && typeof process.connection.closeSession === 'function') {
      try {
        await withDeadline(
          process.connection.closeSession({ sessionId: this.sessionId }),
          1_000,
          () => new Error('Antigravity session/close timed out'),
        );
      } catch (error) {
        log.debug('engine.antigravity', 'session close skipped', {
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }
    await process?.dispose();
  }

  private startTurn(): void {
    this.clearSelfResumed();
    // 新回合认领此前全部已完成的待接续通知（单次回合可能合并消费多个并发后台结果）；alive>0 的未完成任务继续保留活性账。
    while (this.background.pending > 0) this.background.settleOnContinuation();
    this.turnId += 1;
    this.turnActive = true;
    this.turnStartAt = Date.now();
    this.turnTextTail = '';
    this.turnFailureLogMark = antigravityFailureLogMark(antigravityCliLogDir(this.opts.env), this.process?.pid);
    this.turnError = undefined;
    this.turnResponse = undefined;
    this.turnUsage.reset();
    this.turnUsageUpdateSeen = false;
    this.turnToolCallIds.clear();
    this.settledTools.clear();
    // 新回合起点清工具卡状态机（含 prompt 起点与自起接续回合）：上一回合的卡若在
    // 本回合迟到收尾，终态路径走 openAndSettle 单帧兜底，不因清账丢卡。
    this.toolCards.clear();
    this.toolArgs.clear();
    this.planTextByTool.clear();
    this.emit({ type: 'turn.started', turnId: this.turnId });
    this.emit({ type: 'session.status', status: 'running' });
    this.turnWatchdog.arm();
  }

  private clearSelfResumed(): void {
    this.selfResumed = false;
    this.liveToolIds.clear();
    this.selfResumedQuiet.clear();
  }

  /** agy 在无 prompt 在途时自行推送内容（后台任务完成唤醒后的接续）：开一个合成回合承接，
   *  使文本/工具/审批像普通回合一样可见、可审批、可取消，而不是被丢弃或被「回合外审批」取消。 */
  private adoptSelfResumedTurn(reason: string): void {
    if (this.disposed || this.turnActive || this.replaySuppression > 0 || !this.started) return;
    log.info('engine.antigravity', 'self-resumed turn adopted', { reason, nextTurnId: this.turnId + 1 });
    this.startTurn();
    this.selfResumed = true;
    this.armSelfResumedQuiet();
  }

  private armSelfResumedQuiet(): void {
    // 静默窗口计时器下沉为 `SelfResumedQuiet`：到点仍有挂账就重计，安静够久才以
    // background 收尾（重计/清除语义都有单测）。
    this.selfResumedQuiet.arm(
      () =>
        this.pendingPermissions.size > 0 ||
        this.pendingElicitations.size > 0 ||
        this.liveToolIds.size > 0,
      () => {
        log.info('engine.antigravity', 'self-resumed turn settled after quiet window', { turnId: this.turnId });
        this.finishTurn('background');
      },
    );
  }

  private finishTurn(stopReason: string): void {
    if (!this.turnActive) return;
    // 状态清理必须在任何广播之前（finisher 约定：调用方先切换状态再收尾）。
    this.turnActive = false;
    this.turnResponse = undefined;
    this.turnWatchdog.disarm();
    this.subagents.scheduleBinding();
    const turnId = this.turnId;
    const selfResumed = this.selfResumed;
    this.clearSelfResumed();
    const error = this.turnError;
    this.turnError = undefined;
    this.turnUsage.setContext({ used: this.contextUsed || undefined, max: this.contextSize || undefined });
    const usage = this.turnUsage.finish();
    // 收尾顺序下沉为可测编排（`antigravityTurnFinish`）：
    // cancelPending → usage 广播 → [error] → turn.ended → idle。
    finishAntigravityTurn(
      {
        turnId,
        stopReason,
        selfResumed,
        backgroundPending: this.background.hasPending() || this.subagents.hasBindingPending,
        ...(error === undefined ? {} : { error }),
        ...(usage === undefined ? {} : { usage }),
        durationMs: this.turnStartAt ? Date.now() - this.turnStartAt : undefined,
        resolvedModel: this.model || undefined,
      },
      {
        cancelPending: () => this.cancelPendingRequests('turn-end'),
        emitUsageUpdate: () => this.emitUsageUpdate(),
        emit: (event) => this.emit(event),
      },
    );
    if (!this.disposed && this.started && !this.turnActive && this.background.hasPending()
      && !this.subagents.hasBindingPending) {
      this.transcriptWatcher.startWatching();
    }
  }

  private onSessionUpdate(params: SessionNotification): void {
    if (this.disposed || (params.sessionId && params.sessionId !== this.sessionId)) return;
    const update = sessionUpdateOf(params);
    if (!update) {
      compatAudit.record('antigravity', 'parse-error', 'session/update without update');
      return;
    }
    this.turnWatchdog.feed();
    const kind = acpSessionUpdateKind(update);
    const isMetaUpdate =
      kind === 'config_option_update' ||
      kind === 'available_commands_update' ||
      kind === 'current_mode_update' ||
      kind === 'usage_update' ||
      kind === 'session_info_update';
    if (
      (this.replaySuppression > 0 ||
        (this.suppressIdleUpdates && !this.turnActive && !this.background.hasPending())) &&
      !isMetaUpdate
    ) {
      return;
    }
    // 完成通知可能走 user 或 agent chunk。必须先于通用自起识别处理：先关原工具卡，
    // 再由 onUserMessage 决定是否开合成回合，避免 startTurn 清卡后生成丢失命令信息的重复卡。
    const completionText = kind === 'user_message_chunk' || kind === 'agent_message_chunk'
      ? acpText(update.content)
      : undefined;
    if (
      completionText !== undefined &&
      (parseAntigravityTaskCompletion(completionText) || parseAntigravitySubagentMessage(completionText))
    ) {
      this.onUserMessage(completionText);
      return;
    }
    if (!this.turnActive && kind && SELF_RESUME_UPDATE_KINDS.has(kind)) this.adoptSelfResumedTurn(kind);
    if (this.selfResumed) this.armSelfResumedQuiet();
    dispatchAcpSessionUpdate(update, {
      planWithPriority: true,
      onAgentText: (text) => {
        this.turnTextTail = (this.turnTextTail + text).slice(-2048);
        this.emit({ type: 'text.delta', turnId: this.turnId, text });
      },
      onAgentThought: (text) => this.emit({ type: 'thinking.delta', turnId: this.turnId, text }),
      onUserText: (text) => this.onUserMessage(text),
      onToolCall: (frame, isUpdate) => this.upsertTool(frame, isUpdate),
      onPlan: (entries) => {
        if (entries.length) this.emit({ type: 'plan.update', turnId: this.turnId, entries });
      },
      onPlanUpdate: (entries) => {
        if (entries.length) this.emit({ type: 'plan.update', turnId: this.turnId, entries });
      },
      onPlanRemoved: () => this.emit({ type: 'plan.update', turnId: this.turnId, entries: [] }),
      onCommands: (commands) => {
        this.emit({ type: 'commands.update', commands });
        this.markCommandsReady?.();
      },
      onCurrentMode: () => this.announceModes(),
      onConfigOptions: (raw) => {
        this.configOptions = Array.isArray(raw) ? raw as SessionConfigOption[] : [];
        const modelOption = configOption(this.configOptions, 'model');
        const thoughtOption = configOption(this.configOptions, 'thought_level');
        this.model = resolveAntigravityModelId(
          typeof modelOption?.currentValue === 'string' ? modelOption.currentValue : undefined,
          typeof thoughtOption?.currentValue === 'string' ? thoughtOption.currentValue : undefined,
          this.models,
          this.model,
        );
        this.announceModels();
        this.announceThinking();
        this.announceModes();
      },
      onUsage: (usage) => {
        // 会话初始化可能补发 used=0 的空水位；非空 prompt 的上下文必大于 0，
        // 空帧不能阻断旧协议用 PromptResponse.inputTokens 回退。
        if (this.turnActive && usage.used > 0) this.turnUsageUpdateSeen = true;
        this.contextUsed = usage.used;
        if (usage.size > 0) this.contextSize = usage.size;
        if (usage.costUsd !== undefined) this.costUsd = usage.costUsd;
        this.emitUsageUpdate();
      },
      onSessionInfo: (title) => {
        if (title) this.emit({ type: 'session.meta', patch: { title } });
      },
      onUnknown: (unknownKind, raw) =>
        compatAudit.record('antigravity', 'unknown-event', `session-update:${unknownKind ?? 'missing'}`, raw),
    });
  }

  private onUserMessage(text: string): void {
    const waiting = parseAntigravityTaskWaitInput(text);
    if (waiting) {
      this.markBackgroundTaskWaiting(waiting);
      return;
    }
    const task = parseAntigravityTaskCompletion(text);
    if (task) {
      this.settleBackgroundTask(task, true);
      return;
    }
    const message = parseAntigravitySubagentMessage(text);
    if (!message) return;
    this.settleSubagentCompletion(message, true);
  }

  private markBackgroundTaskWaiting(waiting: AntigravityTaskWaitInput): void {
    if (this.settledTaskIds.has(waiting.taskId)) return;
    const meta = this.backgroundCommandsByTask.get(waiting.taskId) ?? this.unlinkedBackgroundCommands[0];
    if (!meta) this.background.register(waiting.taskId, { title: waiting.taskId });
    this.upsertBackgroundTaskDetail(
      waiting.taskId,
      meta ?? { callId: waiting.taskId, ledgerKey: waiting.taskId, taskId: waiting.taskId, title: waiting.taskId },
      'waiting',
      waiting.text,
    );
  }

  private settleBackgroundTask(task: AntigravityTaskCompletion, adoptOverAcp: boolean): void {
    if (this.settledTaskIds.has(task.taskId)) return;
    let meta = this.backgroundCommandsByTask.get(task.taskId);
    if (!meta && this.unlinkedBackgroundCommands.length > 0) {
      meta = this.unlinkedBackgroundCommands.shift();
    }
    if (meta) {
      this.removeBackgroundCommandMeta(meta);
      this.upsertTool(
        {
          toolCallId: meta.callId,
          kind: 'execute',
          title: meta.title,
          status: task.exitCode === 0 || task.exitCode === undefined ? 'completed' : 'failed',
          ...(meta.command ? { rawInput: { CommandLine: meta.command } } : {}),
          ...(task.output
            ? { content: [{ type: 'content', content: { type: 'text', text: task.output } }] }
            : {}),
        },
        true,
        {
          background: false,
          ...(task.exitCode === undefined ? {} : { exitCode: task.exitCode }),
        },
      );
    }
    const settled = this.background.settle({
      key: meta ? meta.ledgerKey : task.taskId,
      onUnderflow: 'compensate',
      expectContinuation: true,
    });
    this.settledTaskIds.add(task.taskId);
    if (this.settledTaskIds.size > 128) {
      const oldest = this.settledTaskIds.values().next().value;
      if (oldest !== undefined) this.settledTaskIds.delete(oldest);
    }
    if (!settled) return;
    this.settleBackgroundTaskDetail(
      meta?.ledgerKey ?? task.taskId,
      task.exitCode === 0 || task.exitCode === undefined ? 'completed' : 'failed',
      task.exitCode,
    );
    log.info('engine.antigravity', 'background command completion received', {
      taskId: task.taskId,
      turnActive: this.turnActive,
      exitCode: task.exitCode,
      via: adoptOverAcp ? 'acp' : 'transcript',
    });
    if (adoptOverAcp) this.continueBackgroundTurn('background-task');
  }

  private settleSubagentCompletion(message: AntigravitySubagentMessage, adoptOverAcp: boolean): void {
    if (!this.subagents.complete(message)) return;
    log.info('engine.antigravity', 'subagent completion received', {
      childId: message.childId,
      turnActive: this.turnActive,
      via: adoptOverAcp ? 'acp' : 'transcript',
    });
    if (adoptOverAcp) this.continueBackgroundTurn('subagent');
  }

  private continueBackgroundTurn(reason: string): void {
    // 子代理/后台命令在父回合内回消息时，当前回合就是接续，不必另起一回合；
    // 父回合已结束时，才由 agy 的自起内容帧开启合成接续回合。
    if (this.turnActive) {
      while (this.background.pending > 0) this.background.settleOnContinuation();
      return;
    }
    this.adoptSelfResumedTurn(reason);
  }

  private emitUsageUpdate(): void {
    this.emit({
      type: 'usage.update',
      used: this.contextUsed,
      size: this.contextSize,
      ...(this.costUsd > 0 ? { costUsd: this.costUsd } : {}),
    });
  }

  private upsertTool(update: Record<string, unknown>, isUpdate: boolean, extraContent?: Parameters<typeof buildToolContent>[0], forcedStatus?: ToolCallStatus): void {
    const id = str(update.toolCallId);
    if (!id) {
      compatAudit.record('antigravity', 'parse-error', 'tool update without toolCallId');
      return;
    }
    if (this.turnActive) this.turnToolCallIds.add(id);
    // 入参累积留在适配器（有状态）；补丁构造下沉为纯函数（`antigravityToolPatch`）。
    let rawInput = this.toolArgs.get(id);
    if (isRecord(update.rawInput)) {
      rawInput = { ...(rawInput ?? {}), ...update.rawInput };
      this.toolArgs.set(id, rawInput);
    }
    const incomingStatus = acpToolStatus(update.status);
    const trackedBgCmd = this.backgroundCommandsByCall.get(id);
    let mergedExtra = extraContent;
    if (trackedBgCmd && isTerminal(incomingStatus)) {
      this.removeBackgroundCommandMeta(trackedBgCmd);
      this.background.settle({
        key: trackedBgCmd.ledgerKey,
        onUnderflow: 'ignore',
        expectContinuation: false,
      });
      mergedExtra = { background: false, ...extraContent };
    }
    const existing = this.toolCards.get(id);
    const built = buildAntigravityToolPatch({
      id,
      update,
      isUpdate,
      hasExisting: existing !== undefined,
      ...(rawInput === undefined ? {} : { rawInput }),
      ...(mergedExtra === undefined ? {} : { extraContent: mergedExtra }),
      subagentOf: (input, up, status) => this.subagentView(input, up, status),
    });
    if (built.planText !== undefined && !isUpdate) {
      this.planTextByTool.set(id, built.planText);
      this.emit({ type: 'plan.document', turnId: this.turnId, text: built.planText });
    }
    const { status: builtStatus, kind, content, toolName, title, locations, patch } = built;
    const status = forcedStatus ?? builtStatus;
    if (forcedStatus) patch.status = forcedStatus;
    if (isTerminal(status)) {
      // 终态：registry 逐键/浅合并后**按合并态整卡重建**。antigravity 的终态帧只带本帧
      // 声明的字段，开卡结构（子代理 ids、command、diff、locations）由 registry 保活；
      // 未开卡（跨回合/跨代迟到终态）显式 openAndSettle 单帧兜底，保持「终态可自成一卡」。
      const state: ToolCardState = existing === undefined
        ? this.toolCards.openAndSettle(id, this.turnId, patch)
        : this.toolCards.settle(id, existing.turnId, patch);
      const card = buildToolCard(this.toolCardFrame(state, this.turnId), {
        cwd: this.opts.cwd,
        settled: this.settledTools,
        cleanTitle: 'execute-only',
      });
      if (card) this.emit(card);
    } else {
      // 开卡 / 进度：只把本帧声明写进状态机，事件帧保持既有补丁形状（不回吐整卡，
      // 避免过程帧把上一帧正文重复撑大；结构完整性只在终态帧兑现）。
      this.toolCards.upsert(id, existing?.turnId ?? this.turnId, patch);
      const card = buildToolCard({
        turnId: this.turnId,
        toolCallId: id,
        toolName,
        title: patch.title ?? existing?.title ?? title,
        toolKind: patch.toolKind ?? existing?.toolKind ?? kind,
        status,
        ...(content === undefined ? {} : { content }),
        ...(locations === undefined ? {} : { locations }),
      }, { cwd: this.opts.cwd, settled: this.settledTools, cleanTitle: 'execute-only' });
      if (card) this.emit(card);
    }
    const effectiveTitle = patch.title ?? existing?.title ?? title;
    this.subagents.dispatch(update, rawInput, status, effectiveTitle, mergedExtra?.receipt === false);
    if (this.selfResumed) this.subagents.scheduleBinding();
    this.trackBackgroundCommand(update, status, effectiveTitle);
    if (status === 'in_progress' || status === 'pending') {
      this.turnWatchdog.holdTool(id);
      if (this.selfResumed) {
        if (this.subagents.isBindingPending(id)) this.liveToolIds.delete(id);
        else this.liveToolIds.add(id);
      }
    } else if (status === 'completed' || status === 'failed' || status === 'canceled') {
      this.turnWatchdog.releaseTool(id);
      this.liveToolIds.delete(id);
      this.toolArgs.delete(id);
    }
  }

  private upsertBackgroundTaskDetail(
    taskId: string,
    meta: BackgroundCommandMeta,
    status: BackgroundTaskStatus,
    progressText?: string,
  ): void {
    const now = Date.now();
    const task: BackgroundTaskView = {
      id: taskId,
      engine: 'antigravity',
      kind: 'shell',
      status,
      title: shellCommandTitle(meta.command ?? meta.title),
      startedAt: now,
      updatedAt: now,
      ...(progressText ? { progressText } : {}),
      cancellable: false,
      tracking: 'live',
      link: { toolCallId: meta.callId },
      source: 'engine',
    };
    this.backgroundTaskDetailIds.add(taskId);
    this.emit({ type: 'background.task.upsert', task });
  }

  private settleBackgroundTaskDetail(taskId: string, status: BackgroundTaskStatus, exitCode?: number): void {
    if (!this.backgroundTaskDetailIds.delete(taskId)) return;
    this.emit({
      type: 'background.task.settled',
      taskId,
      status,
      ...(exitCode === undefined ? {} : { exitCode }),
      endedAt: Date.now(),
    });
  }

  private trackBackgroundCommand(
    update: Record<string, unknown>,
    status: string | undefined,
    title: string,
  ): void {
    const taskId = antigravityBackgroundTaskId(acpToolOutputText(update) ?? '');
    if (!taskId) return;
    const callId = str(update.toolCallId);
    if (status === 'failed' || status === 'canceled') {
      this.background.revoke(taskId);
      this.settleBackgroundTaskDetail(taskId, 'canceled');
      const existing = this.backgroundCommandsByTask.get(taskId);
      if (existing) this.removeBackgroundCommandMeta(existing);
      return;
    }
    if (this.settledTaskIds.has(taskId)) return;
    const existingByTask = this.backgroundCommandsByTask.get(taskId);
    if (existingByTask && existingByTask.ledgerKey !== taskId) return;
    const command = callId
      ? str(this.toolArgs.get(callId)?.CommandLine) ?? str(this.toolArgs.get(callId)?.command)
      : undefined;
    const meta: BackgroundCommandMeta = existingByTask ?? {
      callId,
      ledgerKey: taskId,
      taskId,
      title,
      ...(command ? { command } : {}),
    };
    if (callId && !existingByTask) {
      const prior = this.backgroundCommandsByCall.get(callId);
      if (prior) {
        this.removeBackgroundCommandMeta(prior);
        this.background.revoke(prior.ledgerKey);
        this.settleBackgroundTaskDetail(prior.ledgerKey, 'canceled');
      }
      this.backgroundCommandsByTask.set(taskId, meta);
      this.backgroundCommandsByCall.set(callId, meta);
    }
    this.background.register(taskId, { title });
    this.upsertBackgroundTaskDetail(taskId, meta, 'running');
  }

  /** 将竞态晚到落盘的 `task-<n>` 回填绑定到已晋升的未关联后台命令卡，保持原 `call:<toolCallId>` 账本键唯一。 */
  private linkUnlinkedBackgroundTask(taskId: string): void {
    if (this.backgroundCommandsByTask.has(taskId) || this.settledTaskIds.has(taskId)) return;
    const meta = this.unlinkedBackgroundCommands.shift();
    if (!meta) return;
    meta.taskId = taskId;
    this.backgroundCommandsByTask.set(taskId, meta);
  }

  /** agy >= 1.5.1 在命令超 WaitMsBeforeAsync 转后台时不会在 ACP 发后台文本，
   *  只把命令卡留在 in_progress 即返回 end_turn：在此统一晋升为 background 并入账。 */
  private promoteOpenExecuteToolsAtTurnEnd(runningTaskIds: readonly string[]): void {
    const availableTaskIds = runningTaskIds.filter((taskId) => !this.backgroundCommandsByTask.has(taskId));
    for (const id of this.turnToolCallIds) {
      const state = this.toolCards.get(id);
      if (!state || state.terminal || state.toolKind !== 'execute' || this.backgroundCommandsByCall.has(id)) {
        continue;
      }
      const title = state.title ?? id;
      const command = state.content?.command;
      const taskId = availableTaskIds.shift();
      const ledgerKey = taskId ?? `call:${id}`;
      const meta: BackgroundCommandMeta = {
        callId: id,
        ledgerKey,
        ...(taskId ? { taskId } : {}),
        title,
        ...(command ? { command } : {}),
      };
      this.backgroundCommandsByCall.set(id, meta);
      if (taskId) this.backgroundCommandsByTask.set(taskId, meta);
      else this.unlinkedBackgroundCommands.push(meta);
      this.upsertTool({ toolCallId: id, status: state.status }, true, { background: true });
      this.background.register(ledgerKey, { title });
      this.upsertBackgroundTaskDetail(ledgerKey, meta, 'running');
    }
  }

  private removeBackgroundCommandMeta(meta: BackgroundCommandMeta): void {
    if (meta.callId) this.backgroundCommandsByCall.delete(meta.callId);
    if (meta.taskId) this.backgroundCommandsByTask.delete(meta.taskId);
    const idx = this.unlinkedBackgroundCommands.indexOf(meta);
    if (idx >= 0) this.unlinkedBackgroundCommands.splice(idx, 1);
  }

  private clearBackgroundCommandTracking(): void {
    if (this.backgroundTaskDetailIds.size > 0) this.emit({ type: 'background.task.reset' });
    this.backgroundTaskDetailIds.clear();
    this.backgroundCommandsByTask.clear();
    this.backgroundCommandsByCall.clear();
    this.unlinkedBackgroundCommands.length = 0;
    this.settledTaskIds.clear();
  }

  private buildAcpArgs(): string[] {
    const args = [...(this.opts.acpArgs ?? ['acp'])];
    for (const dir of this.opts.extraDirs ?? []) args.push('--add-dir', dir);
    if ((this.permissionMode === 'yolo' || this.opts.unattended === true) && !args.includes('--dangerously-skip-permissions')) {
      args.push('--dangerously-skip-permissions');
    }
    return args;
  }

  private adoptTranscriptTurn(): void {
    if (this.disposed || this.turnActive || !this.started) return;
    log.info('engine.antigravity', 'self-resumed turn adopted', {
      reason: 'transcript',
      nextTurnId: this.turnId + 1,
    });
    this.startTurn();
    this.selfResumed = true;
  }

  private finishTranscriptTurn(summary: {
    contextUsed?: number;
    usage?: UsageInfo;
    tailText: string;
  }): void {
    this.needsTranscriptCursorSync = true;
    if (!this.turnUsageUpdateSeen && summary.contextUsed !== undefined) {
      this.contextUsed = summary.contextUsed;
    }
    if (summary.usage) {
      feedUsage(this.turnUsage, summary.usage, { model: this.model || undefined });
    }
    const decision = decidePromptStop({
      stopReason: 'end_turn',
      tail: summary.tailText,
      quotaNotice: antigravityQuotaNotice(summary.tailText) ?? undefined,
      terminalFailure: antigravityTerminalFailure(summary.tailText),
    });
    if (decision.kind === 'quota') {
      compatAudit.record('antigravity', 'protocol-mismatch', 'quota notice returned as assistant text', this.model);
      this.turnError = this.classifyTurnError(decision.notice);
      this.finishTurn('error');
      return;
    }
    if (decision.kind === 'terminal') {
      const detail = this.turnFailureLogMark ? readAntigravityFailureLog(this.turnFailureLogMark) : undefined;
      compatAudit.record('antigravity', 'protocol-mismatch', 'agent terminated notice', detail?.kind ?? 'unknown');
      this.turnError = antigravityFailureError(detail);
      this.finishTurn('error');
      return;
    }
    this.promoteOpenExecuteToolsAtTurnEnd([]);
    this.finishTurn('background');
  }

  private async runInteractionContinuationPrompt(): Promise<void> {
    if (this.disposed || !this.started || this.turnActive || !this.sessionId) return;
    log.info('engine.antigravity', 'attaching continuation prompt for stalled interaction', {
      nextTurnId: this.turnId + 1,
    });
    this.suppressIdleUpdates = false;
    this.startTurn();
    this.selfResumed = true;
    this.transcriptWatcher.markPromptTurnStart();
    const response = this.connection().prompt({
      sessionId: this.sessionId,
      prompt: [{ type: 'text', text: 'Continue.' }],
    });
    this.turnResponse = response;
    await this.awaitTurn(response);
  }

  private async syncTranscriptCursorBeforePrompt(): Promise<void> {
    this.needsTranscriptCursorSync = false;
    if (!this.sessionId || !this.process || this.disposed) return;
    this.replaySuppression += 1;
    try {
      const session = await this.connection().loadSession({
        ...this.sessionParams(),
        sessionId: this.sessionId,
      });
      this.configOptions = session.configOptions ?? this.configOptions;
    } catch (error) {
      log.debug('engine.antigravity', 'transcript cursor sync loadSession skipped', {
        detail: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.replaySuppression -= 1;
      this.suppressIdleUpdates = true;
    }
  }

  private async respawnForPermissions(): Promise<void> {
    if (this.disposed || !this.sessionId || this.respawning) return;
    this.pendingPermissionRespawn = false;
    this.needsTranscriptCursorSync = false;
    this.respawning = true;
    const previousProcess = this.process;
    this.process = undefined;
    this.subagents.interrupt();
    if (this.background.hasPending()) this.background.rollback();
    else this.background.quietReset();
    try {
      await previousProcess?.dispose();
      const args = this.buildAcpArgs();
      this.activeAcpArgs = args;
      this.spawnedSkipPermissions = args.includes('--dangerously-skip-permissions');
      const spec = (this.opts.resolveSpawn ?? resolveAntigravityCli)(args, this.opts.cliPath);
      this.process = (this.opts.createProcess ?? createAntigravityAcpProcess)({
        command: spec.command,
        args: spec.args,
        cwd: this.opts.cwd,
        env: this.opts.env,
        ...(spec.shell ? { shell: true } : {}),
        handlers: {
          sessionUpdate: async (params) => this.onSessionUpdate(params),
          requestPermission: async (params) => this.onPermissionRequest(params),
          createElicitation: async (params) => this.onElicitation(params),
        },
        onExit: (info) => this.onProcessExit(info),
      });
      const channel = this.process.channel ?? sdkChannelFromConnection(this.connection());
      const initialize = await acpInitialize(channel, {
        clientInfo: { name: 'CyberSlots', version: '0.1.0' },
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          elicitation: true,
        },
        timeoutMs: 30_000,
        timeoutError: () => new Error('Antigravity ACP initialize timed out'),
        expectedProtocolVersion: 1,
        onProtocolMismatch: (actual) =>
          new Error(L(`不支持的 Antigravity ACP 协议版本：${String(actual)}`, `Unsupported Antigravity ACP protocol version: ${String(actual)}`)),
      });
      this.applyInitializeCapabilities(initialize.raw);
      this.replaySuppression += 1;
      try {
        const session = await this.connection().loadSession({
          ...this.sessionParams(),
          sessionId: this.sessionId,
        });
        this.applySessionState(session, this.sessionId);
      } finally {
        this.replaySuppression -= 1;
        this.suppressIdleUpdates = true;
      }
      if (this.model) await this.setModel(this.model);
      if (this.opts.effort) await this.applyEffort(this.opts.effort);
      await this.applyMode();
    } finally {
      this.respawning = false;
    }
  }

  /** registry 状态 → 完整结构帧（终态 / openAndSettle 兜底用）。 */
  private toolCardFrame(state: ToolCardState, turnId: number): ToolCardFrame {
    return toolCardFrameOf(state, turnId);
  }

  private subagentView(
    rawInput: Record<string, unknown> | undefined,
    update: Record<string, unknown>,
    status: string | undefined,
  ): NonNullable<ToolCallContent['subagent']> | undefined {
    return subagentViewOf(rawInput, update, status);
  }

  private async onPermissionRequest(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    const options = acpPermissionOptions(params.options);
    const requestId = str(params.toolCall.toolCallId) ?? `permission-${randomUUID()}`;
    const rawInput = isRecord(params.toolCall.rawInput) ? params.toolCall.rawInput : undefined;
    const title = str(params.toolCall.title) ?? L('需要授权', 'Permission required');
    const body = str(rawInput?.CommandLine) ?? str(rawInput?.command) ?? str(rawInput?.description);
    const planText = this.planTextByTool.get(requestId);
    if (!this.turnActive) this.adoptSelfResumedTurn('permission');
    const decision = planAcpPermission({
      requestId,
      options,
      title,
      ...(body !== undefined ? { body } : {}),
      ...(planText !== undefined ? { planText } : {}),
      toolCallId: requestId,
      turnActive: this.turnActive,
      autoApprove: this.opts.unattended === true || this.permissionMode === 'yolo',
    });
    if (decision.action === 'cancel') {
      if (decision.reason === 'outside-turn') {
        compatAudit.record('antigravity', 'protocol-mismatch', 'permission request outside turn', title);
        return { outcome: { outcome: 'cancelled' } };
      }
      if (decision.reason === 'auto-no-allow') {
        compatAudit.record('antigravity', 'protocol-mismatch', 'permission request without allow option', title);
        return { outcome: { outcome: 'cancelled' } };
      }
      compatAudit.record('antigravity', 'protocol-mismatch', 'permission request without options', title);
      this.emit({
        type: 'system.notice',
        turnId: this.turnId,
        text: L(`Antigravity 审批请求没有可选项，已取消：${title}`, `Antigravity permission request had no options and was cancelled: ${title}`),
      });
      return { outcome: { outcome: 'cancelled' } };
    }
    if (decision.action === 'auto') {
      log.info('engine.antigravity', 'permission auto-approved', { title, option: decision.optionId, unattended: this.opts.unattended === true });
      return { outcome: { outcome: 'selected', optionId: decision.optionId } };
    }
    const response = new Promise<RequestPermissionResponse>((resolve) => {
      this.pendingPermissions.set(requestId, { requestId, resolve });
    });
    this.turnWatchdog.pause();
    this.emit({
      type: 'permission.request',
      turnId: this.turnId,
      requestId: decision.requestId,
      isQuestion: false,
      title: decision.title,
      ...(decision.planText ?? decision.body ? { body: decision.planText ?? decision.body } : {}),
      toolCallId: decision.toolCallId ?? decision.requestId,
      ...(decision.planText ? { planReview: true } : {}),
      options: decision.options,
    });
    this.emit({ type: 'session.status', status: 'awaiting' });
    return response;
  }

  private async onElicitation(params: CreateElicitationRequest): Promise<CreateElicitationResponse> {
    const form = parseElicitationForm(params);
    if (!form) {
      compatAudit.record('antigravity', 'protocol-mismatch', 'unsupported elicitation payload', params);
      return { action: 'cancel' };
    }
    // 无人值守必须先于自起回合拦截：否则会在取消前白开一个合成 turn 并留到静默超时。
    if (this.opts.unattended) return { action: 'cancel' };
    if (!this.turnActive) this.adoptSelfResumedTurn('elicitation');
    if (!this.turnActive) {
      compatAudit.record('antigravity', 'protocol-mismatch', 'unsupported elicitation payload', params);
      return { action: 'cancel' };
    }
    const id = `elicitation-${++this.elicitationCounter}`;
    const response = new Promise<CreateElicitationResponse>((resolve) => {
      this.pendingElicitations.set(id, { id, form, index: 0, resolve });
    });
    this.turnWatchdog.pause();
    this.presentElicitationField(this.pendingElicitations.get(id)!);
    return response;
  }

  private presentElicitationField(pending: PendingElicitation): void {
    // 载荷构造下沉为纯函数（`antigravityElicitation.buildElicitationStep`），
    // 这里只做三件有状态的事：越界取消整单、registry 入账、广播。
    const step = buildElicitationStep({
      flowId: pending.id,
      form: pending.form,
      index: pending.index,
      turnId: this.turnId,
    });
    if (step.kind === 'exhausted') {
      pending.resolve({ action: 'cancel' });
      this.pendingElicitations.delete(pending.id);
      this.emitRunningWhenAnswersSettled();
      return;
    }
    // 开卡入 registry（唯一待答/作答真源）：回切到已结清的题会开新代并丢弃旧答案。
    this.questions.open(step.requestId, {
      options: step.options,
      multi: step.multi,
      flowId: pending.id,
      turnId: this.turnId,
      header: pending.form.title,
    });
    this.emit(step.event);
    this.emit({ type: 'session.status', status: 'awaiting' });
  }

  private cancelPendingRequests(reason: QuestionSettleReason = 'cancel'): void {
    for (const [requestId, pending] of this.pendingPermissions) {
      pending.resolve({ outcome: { outcome: 'cancelled' } });
      this.emit({ type: 'permission.resolved', requestId });
    }
    this.pendingPermissions.clear();
    for (const [id, pending] of this.pendingElicitations) {
      pending.resolve({ action: 'cancel' });
      this.emit({ type: 'permission.resolved', requestId: `${id}:${pending.index}` });
    }
    this.pendingElicitations.clear();
    // 未答提问按出口语义显式结清（回合终态 → skipped，取消/dispose → cancelled），不留 pending。
    this.questions.settleOpen(reason);
  }

  private onProcessExit(info: { code: number | null; signal: NodeJS.Signals | null; stderrTail: readonly string[]; error?: Error }): void {
    if (this.disposed || this.respawning) return;
    this.transcriptWatcher.stop();
    this.subagents.interrupt();
    if (this.background.hasPending()) this.background.rollback();
    else this.background.quietReset();
    this.clearBackgroundCommandTracking();
    const process = this.process;
    this.process = undefined;
    void process?.dispose();
    log.warn('engine.antigravity', 'ACP process exited', { code: info.code, signal: info.signal, stderrTail: info.stderrTail.slice(-8) });
    this.emit({ type: 'session.status', status: 'closed', detail: 'engine-exited' });
    if (!this.turnActive) return;
    this.turnError = {
      message: info.error?.message
        ? L(`Antigravity ACP 进程异常退出：${info.error.message}`, `Antigravity ACP process exited: ${info.error.message}`)
        : L(`Antigravity ACP 进程意外退出（code=${String(info.code)}）`, `Antigravity ACP process exited unexpectedly (code=${String(info.code)})`),
      code: 'antigravity-process-exited',
      transient: true,
    };
    this.finishTurn('error');
  }

  private onWatchdogFire(minutes: number): void {
    if (!this.turnActive) return;
    this.emit({
      type: 'system.notice',
      turnId: this.turnId,
      text: L(`Antigravity 回合超过 ${minutes} 分钟无进展，已请求中断`, `Antigravity turn made no progress for ${minutes} minutes — requesting cancellation`),
    });
    void this.connection().cancel({ sessionId: this.sessionId }).catch((error) => {
      compatAudit.record('antigravity', 'rejected-method', 'watchdog session/cancel failed', error instanceof Error ? error.message : String(error));
    });
  }

  private onWatchdogKill(): void {
    if (!this.turnActive) return;
    this.turnError = { message: L('Antigravity 回合看门狗超时，已终止进程', 'Antigravity turn watchdog timed out; process terminated'), code: 'antigravity-watchdog', transient: true };
    const process = this.process;
    this.process = undefined;
    void process?.dispose();
    this.finishTurn('error');
  }
}
