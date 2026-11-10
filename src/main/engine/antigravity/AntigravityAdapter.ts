import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';

import type {
  ClientSideConnection,
  ContentBlock,
  CreateElicitationRequest,
  CreateElicitationResponse,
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
import { ASK_BACK_OPTION_ID, type PermissionMode, type PermissionOptionView, type ToolCallContent } from '@shared/types';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import { withDeadline } from '../../util/async';
import { compatAudit } from '../compatAudit';
import type { EngineAdapter, EngineEventSink, InFlightUsageSnapshot } from '../EngineAdapter';
import { readInlineImageCapped } from '../imageCap';
import { buildToolCard, buildToolContent, SettledTools } from '../toolCard';
import { estimateApiCalls, feedUsage, TurnUsageAccumulator, usageFromBreakdown } from '../turnUsage';
import { DEFAULT_TURN_WATCHDOG_MIN, TurnWatchdog } from '../turnWatchdog';
import {
  createAntigravityAcpProcess,
  type AntigravityAcpProcess,
  type AntigravityAcpProcessOptions,
} from './AntigravityAcpProcess';
import {
  acpCommandCatalog,
  acpCumulativeBreakdown as acpPromptUsageBreakdown,
  acpPermissionOptions,
  acpPlanEntries,
  acpText,
  acpToolContent,
  acpToolKind,
  acpToolLocations,
  acpToolStatus,
  acpUsageUpdate,
  antigravityArg,
  configOption,
  configValues,
  resolveAntigravityModelId,
  sessionUpdateOf,
} from './antigravityAcp';
import { elicitationValue, parseElicitationForm, type ElicitationForm } from './antigravityElicitation';
import {
  antigravityCliLogDir,
  antigravityFailureError,
  antigravityFailureLogMark,
  antigravityTerminalFailure,
  parseAntigravityFailureLog,
  readAntigravityFailureLog,
  type AntigravityFailureLogMark,
} from './antigravityFailure';
import { isAntigravityAuthRequired, isRecord, num, parseAntigravityInitialize, str } from './antigravityProtocol';
import { antigravityQuotaNotice, classifyAntigravityAccountError } from './antigravityQuota';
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
  answers: Record<string, string | number | boolean | string[]>;
  resolve: (response: CreateElicitationResponse) => void;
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
  private models: string[] = [];
  private model: string;
  private configOptions: SessionConfigOption[] = [];
  private permissionMode: PermissionMode;
  private planActive: boolean;
  private contextUsed = 0;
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
  private readonly turnToolCallIds = new Set<string>();
  private readonly turnWatchdog: TurnWatchdog;
  private readonly settledTools = new SettledTools();
  private readonly toolArgs = new Map<string, Record<string, unknown>>();
  private readonly planTextByTool = new Map<string, string>();
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  private readonly pendingElicitations = new Map<string, PendingElicitation>();
  /** 当前回合是否为适配器接管的自起接续回合（无 session/prompt 在途，靠静默收口）。 */
  private selfResumed = false;
  private selfResumedTimer: NodeJS.Timeout | undefined;
  /** 自起回合内尚未终态的工具；静默收口前必须清空，避免长命令执行中被误判结束。 */
  private readonly liveToolIds = new Set<string>();
  private elicitationCounter = 0;
  private replaySuppression = 0;
  private markCommandsReady: (() => void) | undefined;

  constructor(
    private readonly opts: AntigravityAdapterOptions,
    private readonly emit: EngineEventSink,
  ) {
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

    const args = [...(this.opts.acpArgs ?? ['acp'])];
    for (const dir of this.opts.extraDirs ?? []) args.push('--add-dir', dir);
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
      const initialize = await withDeadline(this.connection().initialize({
        protocolVersion: 1,
        clientInfo: { name: 'CyberSlots', version: '0.1.0' },
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          elicitation: { form: {} },
        },
      }), 30_000, () => new Error('Antigravity ACP initialize timed out'));
      if (initialize.protocolVersion !== 1) {
        compatAudit.record('antigravity', 'protocol-mismatch', 'unsupported ACP protocol', initialize.protocolVersion);
        throw new Error(L(`不支持的 Antigravity ACP 协议版本：${initialize.protocolVersion}`, `Unsupported Antigravity ACP protocol version: ${initialize.protocolVersion}`));
      }
      this.initializeSystemPrompt = parseAntigravityInitialize(initialize).capabilities.systemPromptAppend;
      const session = await this.openSession();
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

  private sessionParams(): { cwd: string; mcpServers: McpServer[]; additionalDirectories?: string[]; _meta?: { antigravity: { systemPrompt: { append: string } } } } {
    const systemPrompt = this.opts.systemPrompt?.trim();
    return {
      cwd: this.opts.cwd,
      mcpServers: this.opts.mcpServers ?? [],
      ...(this.opts.extraDirs?.length ? { additionalDirectories: this.opts.extraDirs } : {}),
      ...(this.initializeSystemPrompt && systemPrompt ? { _meta: { antigravity: { systemPrompt: { append: systemPrompt } } } } : {}),
    };
  }

  private async openSession(): Promise<AntigravitySessionState> {
    if (!this.opts.resumeSessionId) return this.connection().newSession(this.sessionParams());
    try {
      this.replaySuppression += 1;
      try {
        return await this.connection().loadSession({ ...this.sessionParams(), sessionId: this.opts.resumeSessionId });
      } finally {
        this.replaySuppression -= 1;
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (isAntigravityAuthRequired(error) || classifyAntigravityAccountError(detail) !== 'unavailable') throw error;
      compatAudit.record('antigravity', 'rejected-method', 'session/load failed; starting a fresh session', detail);
      const session = await this.connection().newSession(this.sessionParams());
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
    }
  }

  private applySessionState(session: AntigravitySessionState, fallbackId?: string): void {
    const id = str(session.sessionId) ?? fallbackId;
    if (!id) throw new Error(L('Antigravity 未返回会话 id', 'Antigravity did not return a session id'));
    this.sessionId = id;
    this.configOptions = session.configOptions ?? [];
    const modelOption = configOption(this.configOptions, 'model');
    // 模型身份以 configOptions.model 的 canonical 基名为准；availableModels 是
    // 「基名 × 思考深度」的展示矩阵，不能直接当模型列表（否则每档都成一行）。
    const configModelIds = configValues(modelOption);
    const advertisedIds = (session.models?.availableModels ?? []).map((model) => model.modelId).filter(Boolean);
    this.models = configModelIds.length
      ? [...configModelIds]
      : [...new Set(advertisedIds.map((id) => antigravityCanonicalModelId(id, advertisedIds)))];
    if (session.models) this.model = session.models.currentModelId || this.model;
    const thoughtOption = configOption(this.configOptions, 'thought_level');
    this.model = resolveAntigravityModelId(
      typeof modelOption?.currentValue === 'string' ? modelOption.currentValue : undefined,
      typeof thoughtOption?.currentValue === 'string' ? thoughtOption.currentValue : undefined,
      this.models,
      this.model,
    );
    if (this.model && !this.models.includes(this.model)) this.models.push(this.model);
    const modeOption = configOption(this.configOptions, 'mode');
    const currentMode = typeof modeOption?.currentValue === 'string' ? modeOption.currentValue : session.modes?.currentModeId;
    if (currentMode === 'plan') this.planActive = true;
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
    // 用户新消息优先于自起接续回合：先收口合成回合（无 PromptResponse 可等），再正常起新回合。
    if (this.turnActive && this.selfResumed) this.finishTurn('background');
    if (this.turnActive) throw new Error(L('Antigravity 引擎正忙（回合进行中）', 'Antigravity is busy (a turn is already running)'));
    if (effort) await this.applyEffort(effort);
    const blocks = this.promptBlocks(text, attachments);
    this.startTurn();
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
    const blocks: ContentBlock[] = [];
    if (text.trim()) blocks.push({ type: 'text', text });
    for (const path of attachments ?? []) {
      const image = readInlineImageCapped(path);
      if (image) blocks.push({ type: 'image', data: image.data, mimeType: image.mediaType });
      else blocks.push({ type: 'resource_link', uri: pathToFileURL(path).href, name: basename(path) });
    }
    if (!blocks.length) throw new Error(L('不能向 Antigravity 发送空内容', 'Cannot send an empty prompt to Antigravity'));
    return blocks;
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
        // agy 1.5.3 不发 usage_update（ACP 标准里的 used/size），但 PromptResponse.usage
        // 是**逐回合**值（ACP schema：「Token usage for this prompt turn」）。2026-11-09
        // 同进程三轮实测：inputTokens 7009 → 12153 → 12235，第三轮只加 82（≈ 新增的
        // 62 字符），而不是首轮+次轮的累计值；第二轮 12153 = 首轮上下文 7009 + 新增
        // 20k 字符（5144 token）。故每轮**整份**入账，绝不做进程累计差分 —— 差分会把
        // 第 2 轮起重复携带的上下文系统性漏记（12153 只记成 5144）。
        // inputTokens 同时也是本回合上下文占用；窗口上限仍拿不到，等 agy 补 size。
        const promptInput = isRecord(response.usage) ? num(response.usage.inputTokens) : undefined;
        if (promptInput !== undefined && promptInput > 0) this.contextUsed = Math.round(promptInput);
        const promptUsage = acpPromptUsageBreakdown(response);
        if (promptUsage) {
          feedUsage(
            this.turnUsage,
            usageFromBreakdown(promptUsage, { apiCalls: estimateApiCalls(this.turnToolCallIds.size), apiCallsEstimated: true }),
            { model: this.model || undefined },
          );
        }
        switch (response.stopReason) {
          case 'end_turn':
            // agy 的硬额度通知可能伪装成正常助手文本 + end_turn（实测 2026-11-10）。
            // 必须转成 quota error，恢复器才有机会坐实 /usage 并串行切号。
            const quotaNotice = antigravityQuotaNotice(this.turnTextTail);
            if (quotaNotice) {
              compatAudit.record('antigravity', 'protocol-mismatch', 'quota notice returned as assistant text', this.model);
              // 只分类官方通知子串：前置正文里的 403/ToS 不得熔断切号，也不进入错误日志。
              this.turnError = this.classifyTurnError(quotaNotice);
              this.finishTurn('error');
              return;
            }
            if (/Individual quota reached/i.test(this.turnTextTail)) {
              compatAudit.record('antigravity', 'protocol-mismatch', 'unrecognized quota notice suffix', this.turnTextTail.length);
            }
            if (antigravityTerminalFailure(this.turnTextTail)) {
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
            this.finishTurn('end_turn');
            return;
          case 'cancelled':
            this.finishTurn('cancelled');
            return;
          case 'max_tokens':
            this.turnError = { message: L('Antigravity 达到最大输出 token 上限', 'Antigravity reached the output token limit'), code: 'antigravity-max-tokens' };
            this.finishTurn('error');
            return;
          case 'max_turn_requests':
            this.turnError = { message: L('Antigravity 达到最大工具请求次数', 'Antigravity reached the tool request limit'), code: 'antigravity-max-turn-requests' };
            this.finishTurn('error');
            return;
          case 'refusal':
            this.turnError = { message: L('Antigravity 模型拒绝了本次请求', 'Antigravity model refused the request'), code: 'antigravity-refusal' };
            this.finishTurn('error');
            return;
          default:
            compatAudit.record('antigravity', 'unknown-event', 'unknown prompt stopReason', response.stopReason);
            this.turnError = { message: L(`Antigravity 返回未知停止原因：${response.stopReason}`, `Antigravity returned an unknown stop reason: ${response.stopReason}`), code: 'antigravity-stop-unknown' };
            this.finishTurn('error');
            return;
        }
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

  private classifyTurnError(detail: string): { message: string; code?: string; transient?: boolean; quotaExhausted?: boolean } {
    if (isAntigravityAuthRequired({ code: -32000, message: detail })) {
      return { message: L('Antigravity 登录已失效，请重新运行 agy acp --login', 'Antigravity authentication expired; run agy acp --login again'), code: 'antigravity-auth-required' };
    }
    if (classifyAntigravityAccountError(detail) === 'restricted') {
      return { message: L(`Antigravity 账号已被限制，自动切换链已停止：${detail}`, `Antigravity account is restricted; automatic switching stopped: ${detail}`), code: 'antigravity-account-restricted', transient: false };
    }
    if (/resource_exhausted|resource has been exhausted|quota|usage limit/i.test(detail)) {
      return {
        message: L(`Antigravity 当前账号或模型通道额度已耗尽：${detail}`, `Antigravity quota is exhausted for the current account or model channel: ${detail}`),
        code: 'antigravity-quota-exhausted',
        quotaExhausted: true,
      };
    }
    if (/rate limit|429/i.test(detail)) {
      return { message: L(`Antigravity 请求频率暂时受限：${detail}`, `Antigravity rate limit is transient: ${detail}`), code: 'antigravity-transient', transient: true };
    }
    if (/ACP connection closed|process exited|Unexpected end of JSON input/i.test(detail)) {
      return { message: L(`Antigravity ACP 进程意外退出：${detail}`, `Antigravity ACP process exited unexpectedly: ${detail}`), code: 'antigravity-process-exited', transient: true };
    }
    if (/overloaded|high traffic|503|529|timeout|timed out|ECONNRESET|ENOTFOUND|network/i.test(detail)) {
      return { message: L(`Antigravity 服务暂时不可用：${detail}`, `Antigravity is temporarily unavailable: ${detail}`), code: 'antigravity-transient', transient: true };
    }
    return { message: L(`Antigravity 回合失败：${detail}`, `Antigravity turn failed: ${detail}`), code: 'antigravity-turn-failed' };
  }

  async cancel(): Promise<void> {
    if (!this.turnActive) return;
    this.cancelPendingRequests();
    await this.connection().cancel({ sessionId: this.sessionId });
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
    if (!configOption(this.configOptions, 'mode')) {
      compatAudit.record('antigravity', 'rejected-method', 'session mode config is unavailable');
      if (required) throw new Error(L('当前 Antigravity 会话未提供权限模式配置', 'This Antigravity session does not provide a permission mode config'));
      this.announceModes();
      return;
    }
    const value = this.planActive ? 'plan' : this.permissionMode === 'default' ? 'default' : 'accept-edits';
    const response = await this.connection().setSessionConfigOption({ sessionId: this.sessionId, configId: 'mode', value });
    this.configOptions = response.configOptions;
    this.announceModes();
  }

  private emitRunningWhenAnswersSettled(): void {
    if (!this.turnActive || this.pendingPermissions.size > 0 || this.pendingElicitations.size > 0) return;
    this.emit({ type: 'session.status', status: 'running' });
  }

  answerPermission(requestId: string, optionId?: string | string[], note?: string): void {
    this.turnWatchdog.resume();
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
    if (optionId === ASK_BACK_OPTION_ID && elicitation.index > 0) {
      elicitation.index -= 1;
      this.presentElicitationField(elicitation);
      return;
    }
    const field = elicitation.form.fields[elicitation.index];
    if (!field) {
      elicitation.resolve({ action: 'cancel' });
      this.pendingElicitations.delete(elicitationId);
      this.emit({ type: 'permission.resolved', requestId });
      this.emitRunningWhenAnswersSettled();
      return;
    }
    const value = elicitationValue(field, optionId, note);
    if (value !== undefined) elicitation.answers[field.key] = value;
    this.emit({ type: 'permission.resolved', requestId, ...(optionId !== undefined ? { optionId } : {}), ...(note !== undefined ? { note } : {}) });
    if (optionId === undefined && note === undefined) {
      elicitation.resolve({ action: 'cancel' });
      this.pendingElicitations.delete(elicitationId);
      this.emitRunningWhenAnswersSettled();
      return;
    }
    elicitation.index += 1;
    if (elicitation.index >= elicitation.form.fields.length) {
      elicitation.resolve({ action: 'accept', content: elicitation.answers });
      this.pendingElicitations.delete(elicitationId);
      this.emitRunningWhenAnswersSettled();
      return;
    }
    this.presentElicitationField(elicitation);
  }

  setContextWindow(size: number): void {
    if (size > 0) {
      this.contextSize = size;
      this.emitUsageUpdate();
    }
  }

  /** 在途用量快照（close/delete 前冲账与周期检查点共用）。与 finishTurn 同源
   *  累计器，不消费任何槽；零累计返回 null。 */
  snapshotInFlightUsage(): InFlightUsageSnapshot | null {
    return this.turnUsage.snapshot();
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    // 先按取消结清在途回合（与 dsh/omp/kimi 的 dispose 同口径）：进程销毁后的
    // exit 回调会把残留回合判成 error，用户看到的却是「停止」——语义不一致。
    if (this.turnActive) this.finishTurn('cancelled');
    this.disposed = true;
    this.turnWatchdog.disarm();
    this.cancelPendingRequests();
    const process = this.process;
    this.process = undefined;
    await process?.dispose();
  }

  private startTurn(): void {
    this.clearSelfResumed();
    this.turnId += 1;
    this.turnActive = true;
    this.turnStartAt = Date.now();
    this.turnTextTail = '';
    this.turnFailureLogMark = antigravityFailureLogMark(antigravityCliLogDir(this.opts.env), this.process?.pid);
    this.turnError = undefined;
    this.turnResponse = undefined;
    this.turnUsage.reset();
    this.turnToolCallIds.clear();
    this.settledTools.clear();
    this.toolArgs.clear();
    this.planTextByTool.clear();
    this.emit({ type: 'turn.started', turnId: this.turnId });
    this.emit({ type: 'session.status', status: 'running' });
    this.turnWatchdog.arm();
  }

  private clearSelfResumed(): void {
    this.selfResumed = false;
    this.liveToolIds.clear();
    if (this.selfResumedTimer) clearTimeout(this.selfResumedTimer);
    this.selfResumedTimer = undefined;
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
    if (this.selfResumedTimer) clearTimeout(this.selfResumedTimer);
    const timer = setTimeout(() => {
      if (!this.turnActive || !this.selfResumed) return;
      if (this.pendingPermissions.size > 0 || this.pendingElicitations.size > 0 || this.liveToolIds.size > 0) {
        this.armSelfResumedQuiet();
        return;
      }
      log.info('engine.antigravity', 'self-resumed turn settled after quiet window', { turnId: this.turnId });
      this.finishTurn('background');
    }, this.opts.selfResumedQuietMs ?? SELF_RESUMED_QUIET_MS);
    timer.unref?.();
    this.selfResumedTimer = timer;
  }

  private finishTurn(stopReason: string): void {
    if (!this.turnActive) return;
    this.turnActive = false;
    this.turnResponse = undefined;
    this.turnWatchdog.disarm();
    this.cancelPendingRequests();
    const turnId = this.turnId;
    const selfResumed = this.selfResumed;
    this.clearSelfResumed();
    const error = this.turnError;
    this.turnError = undefined;
    this.turnUsage.setContext({ used: this.contextUsed || undefined, max: this.contextSize || undefined });
    const usage = this.turnUsage.finish();
    // 窗口未知时 SessionManager 会丢弃 size=0 的帧（不误报百分比）；一旦未来
    // agy 补 usage_update.size 或外部 setContextWindow，这里就能直接点亮窗口环。
    this.emitUsageUpdate();
    if (error) {
      this.emit({
        type: 'error',
        turnId,
        source: 'provider',
        message: error.message,
        code: error.code ?? error.message,
        ...(error.transient !== undefined ? { transient: error.transient } : {}),
        ...(error.quotaExhausted ? { quotaExhausted: true } : {}),
      });
    }
    this.emit({
      type: 'turn.ended',
      turnId,
      stopReason,
      // 自起接续回合按引擎自起回合的统一口径收尾（background/task），与其他引擎的后台接续一致。
      ...(selfResumed && stopReason === 'background' ? { backgroundKind: 'task' as const, backgroundPending: false } : {}),
      ...(error?.quotaExhausted ? { quotaExhausted: true } : {}),
      ...(usage ? { usage } : {}),
      durationMs: this.turnStartAt ? Date.now() - this.turnStartAt : undefined,
      resolvedModel: this.model || undefined,
    });
    this.emit({ type: 'session.status', status: 'idle' });
  }

  private onSessionUpdate(params: SessionNotification): void {
    if (this.disposed || (params.sessionId && params.sessionId !== this.sessionId)) return;
    const update = sessionUpdateOf(params);
    if (!update) {
      compatAudit.record('antigravity', 'parse-error', 'session/update without update');
      return;
    }
    this.turnWatchdog.feed();
    const kind = str(update.sessionUpdate);
    if (this.replaySuppression > 0 && kind !== 'config_option_update' && kind !== 'available_commands_update' && kind !== 'usage_update' && kind !== 'session_info_update') return;
    if (!this.turnActive && kind && SELF_RESUME_UPDATE_KINDS.has(kind)) this.adoptSelfResumedTurn(kind);
    if (this.selfResumed) this.armSelfResumedQuiet();
    switch (kind) {
      case 'agent_message_chunk': {
        const text = acpText(update.content);
        if (text) {
          this.turnTextTail = (this.turnTextTail + text).slice(-2048);
          this.emit({ type: 'text.delta', turnId: this.turnId, text });
        }
        return;
      }
      case 'agent_thought_chunk': {
        const text = acpText(update.content);
        if (text) this.emit({ type: 'thinking.delta', turnId: this.turnId, text });
        return;
      }
      case 'user_message_chunk':
        return;
      case 'tool_call':
        this.upsertTool(update, false);
        return;
      case 'tool_call_update':
        this.upsertTool(update, true);
        return;
      case 'plan':
      case 'plan_update': {
        const entries = acpPlanEntries(update.entries);
        if (entries.length) this.emit({ type: 'plan.update', turnId: this.turnId, entries });
        return;
      }
      case 'plan_removed':
        this.emit({ type: 'plan.update', turnId: this.turnId, entries: [] });
        return;
      case 'available_commands_update':
        this.emit({ type: 'commands.update', commands: acpCommandCatalog(update) });
        this.markCommandsReady?.();
        return;
      case 'current_mode_update':
        this.announceModes();
        return;
      case 'config_option_update': {
        this.configOptions = Array.isArray(update.configOptions) ? update.configOptions as SessionConfigOption[] : [];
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
        return;
      }
      case 'usage_update': {
        const usage = acpUsageUpdate(update);
        if (!usage) return;
        this.contextUsed = usage.used;
        if (usage.size > 0) this.contextSize = usage.size;
        if (usage.costUsd !== undefined) this.costUsd = usage.costUsd;
        this.emitUsageUpdate();
        return;
      }
      case 'session_info_update': {
        const title = str(update.title);
        if (title) this.emit({ type: 'session.meta', patch: { title } });
        return;
      }
      default:
        compatAudit.record('antigravity', 'unknown-event', `session-update:${kind ?? 'missing'}`, update);
    }
  }

  private emitUsageUpdate(): void {
    this.emit({
      type: 'usage.update',
      used: this.contextUsed,
      size: this.contextSize,
      ...(this.costUsd > 0 ? { costUsd: this.costUsd } : {}),
    });
  }

  private upsertTool(update: Record<string, unknown>, isUpdate: boolean, extraContent?: Parameters<typeof buildToolContent>[0]): void {
    const id = str(update.toolCallId);
    if (!id) {
      compatAudit.record('antigravity', 'parse-error', 'tool update without toolCallId');
      return;
    }
    if (this.turnActive) this.turnToolCallIds.add(id);
    const rawInput = isRecord(update.rawInput)
      ? { ...(this.toolArgs.get(id) ?? {}), ...update.rawInput }
      : this.toolArgs.get(id);
    if (rawInput) this.toolArgs.set(id, rawInput);
    const status = acpToolStatus(update.status) ?? (isUpdate ? undefined : 'in_progress');
    const kind = acpToolKind(update.kind, rawInput, str(update.title));
    const contentInput = { ...acpToolContent(update, rawInput), ...extraContent };
    const subagent = kind === 'task' ? this.subagentView(rawInput, update, status) : undefined;
    if (subagent) contentInput.subagent = subagent;
    const content = buildToolContent(contentInput);
    const planText = rawInput ? str(rawInput.plan) ?? str(rawInput.planText) : undefined;
    if (planText && !isUpdate) {
      this.planTextByTool.set(id, planText);
      this.emit({ type: 'plan.document', turnId: this.turnId, text: planText });
    }
    const card = buildToolCard({
      turnId: this.turnId,
      toolCallId: id,
      toolName: str(rawInput?.name) ?? str(rawInput?.toolName) ?? str(update.title),
      title: str(update.title) ?? id,
      toolKind: kind,
      status,
      ...(content ? { content } : {}),
      ...(acpToolLocations(update) ? { locations: acpToolLocations(update) } : {}),
    }, { cwd: this.opts.cwd, settled: this.settledTools, cleanTitle: 'execute-only' });
    if (card) this.emit(card);
    if (status === 'in_progress' || status === 'pending') {
      this.turnWatchdog.holdTool(id);
      if (this.selfResumed) this.liveToolIds.add(id);
    } else if (status === 'completed' || status === 'failed' || status === 'canceled') {
      this.turnWatchdog.releaseTool(id);
      this.liveToolIds.delete(id);
      this.toolArgs.delete(id);
    }
  }

  private subagentView(
    rawInput: Record<string, unknown> | undefined,
    update: Record<string, unknown>,
    status: string | undefined,
  ): NonNullable<ToolCallContent['subagent']> | undefined {
    const agentType = antigravityArg(rawInput, 'subagent_type', 'type_name', 'role');
    const output = isRecord(update.rawOutput) ? update.rawOutput : undefined;
    const childId = antigravityArg(output, 'conversation_id', 'conversationId');
    if (!agentType && !childId) return undefined;
    return {
      ...(agentType ? { agentType } : {}),
      ...(status === 'in_progress' || status === 'pending' ? { ids: childId ? [childId] : [] } : {}),
    };
  }

  private async onPermissionRequest(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    const options = acpPermissionOptions(params.options);
    const requestId = str(params.toolCall.toolCallId) ?? `permission-${randomUUID()}`;
    const rawInput = isRecord(params.toolCall.rawInput) ? params.toolCall.rawInput : undefined;
    const title = str(params.toolCall.title) ?? L('需要授权', 'Permission required');
    const body = str(rawInput?.CommandLine) ?? str(rawInput?.command) ?? str(rawInput?.description);
    const planText = this.planTextByTool.get(requestId);
    if (!this.turnActive) this.adoptSelfResumedTurn('permission');
    if (!this.turnActive) {
      compatAudit.record('antigravity', 'protocol-mismatch', 'permission request outside turn', title);
      return { outcome: { outcome: 'cancelled' } };
    }
    if (this.opts.unattended || this.permissionMode === 'yolo') {
      const allow = options.find((option) => option.kind.startsWith('allow')) ?? options[0];
      if (allow) {
        log.info('engine.antigravity', 'permission auto-approved', { title, option: allow.optionId, unattended: this.opts.unattended === true });
        return { outcome: { outcome: 'selected', optionId: allow.optionId } };
      }
      compatAudit.record('antigravity', 'protocol-mismatch', 'permission request without allow option', title);
      return { outcome: { outcome: 'cancelled' } };
    }
    if (!options.length) {
      compatAudit.record('antigravity', 'protocol-mismatch', 'permission request without options', title);
      this.emit({
        type: 'system.notice',
        turnId: this.turnId,
        text: L(`Antigravity 审批请求没有可选项，已取消：${title}`, `Antigravity permission request had no options and was cancelled: ${title}`),
      });
      return { outcome: { outcome: 'cancelled' } };
    }
    const response = new Promise<RequestPermissionResponse>((resolve) => {
      this.pendingPermissions.set(requestId, { requestId, resolve });
    });
    this.turnWatchdog.pause();
    this.emit({
      type: 'permission.request',
      turnId: this.turnId,
      requestId,
      isQuestion: false,
      title,
      ...(planText ?? body ? { body: planText ?? body } : {}),
      toolCallId: requestId,
      ...(planText ? { planReview: true } : {}),
      options,
    });
    this.emit({ type: 'session.status', status: 'awaiting' });
    return response;
  }

  private async onElicitation(params: CreateElicitationRequest): Promise<CreateElicitationResponse> {
    const form = parseElicitationForm(params);
    if (form && !this.turnActive) this.adoptSelfResumedTurn('elicitation');
    if (!form || !this.turnActive) {
      compatAudit.record('antigravity', 'protocol-mismatch', 'unsupported elicitation payload', params);
      return { action: 'cancel' };
    }
    if (this.opts.unattended) return { action: 'cancel' };
    const id = `elicitation-${++this.elicitationCounter}`;
    const response = new Promise<CreateElicitationResponse>((resolve) => {
      this.pendingElicitations.set(id, { id, form, index: 0, answers: {}, resolve });
    });
    this.turnWatchdog.pause();
    this.presentElicitationField(this.pendingElicitations.get(id)!);
    return response;
  }

  private presentElicitationField(pending: PendingElicitation): void {
    const field = pending.form.fields[pending.index];
    if (!field) {
      pending.resolve({ action: 'cancel' });
      this.pendingElicitations.delete(pending.id);
      this.emitRunningWhenAnswersSettled();
      return;
    }
    const requestId = `${pending.id}:${pending.index}`;
    const options: PermissionOptionView[] = [
      ...field.options,
      { optionId: 'skip', name: L('跳过', 'Skip'), kind: 'reject_once' },
    ];
    this.emit({
      type: 'permission.request',
      turnId: this.turnId,
      requestId,
      isQuestion: true,
      multiSelect: field.multiSelect || undefined,
      canBack: pending.index > 0,
      title: pending.form.fields.length > 1 ? `(${pending.index + 1}/${pending.form.fields.length}) ${field.title}` : field.title,
      ...(pending.form.body || field.description ? { body: [pending.form.body, field.description].filter(Boolean).join('\n\n') } : {}),
      ...(field.prefill !== undefined ? { prefill: field.prefill } : {}),
      options,
    });
    this.emit({ type: 'session.status', status: 'awaiting' });
  }

  private cancelPendingRequests(): void {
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
  }

  private onProcessExit(info: { code: number | null; signal: NodeJS.Signals | null; stderrTail: readonly string[]; error?: Error }): void {
    if (this.disposed) return;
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
