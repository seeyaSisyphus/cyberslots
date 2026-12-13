/**
 * CodexAdapter — drives one `codex app-server` child process (JSON-RPC
 * v2 thread/turn/item surface, verified against codex CLI 0.145.0 docs)
 * and translates its event stream into engine-agnostic `EngineEvent`s.
 *
 * 模型与凭据完全委托 codex 自身：CLI 直连用户 ~/.codex 的登录/端点配置，
 * 本程序只做进程级参数覆盖（MCP 注入、catalog 补丁、developer_instructions）。
 */

import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type {
  ErrorRetryRateLimitPolicy,
  GoalControlAction,
  PermissionMode,
  PlanEntry,
  ResolvedSubagentDef,
  UsageInfo,
} from '@shared/types';
import type {
  Compactable,
  DialectCensusAware,
  DocumentCapable,
  EngineAdapter,
  ForkSourceable,
  Goalable,
  InFlightUsageSnapshot,
  RateLimitPolicyAware,
  SkillPromptable,
  Steerable,
  SubagentConfigurable,
  TelemetryReadable,
} from '../EngineAdapter';
import type { DialectCensusSnapshot } from '../ir/dialectCatalog';
import { subagentDefsKey } from '@shared/subagentCapabilities';
import { captureTaskPrompt } from '@shared/subagentTranscript';
import {
  EngineSessionPipeline,
  TurnLifecycleKernel,
  TurnSettlementController,
  type EmittedEventSink,
} from '../ir';
import { DEFAULT_CODEX_FALLBACK_PROFILE } from '../plugins/codex.plugin';
import type { ToolCardController } from '../lifecycle/toolCardController';
import type { CumulativeUsageSnapshot } from '../turnUsage';
import { L } from '../../i18n';
import { killEngineTree, awaitEngineTreeExit } from '../killTree';
import { EngineStartError } from '../engineError';
import { mcpServerNamesFromCodexArgs } from '../mcpServerNames';
import { codexSpawnError, spawnCodexProcess } from './codexSpawnError';
import { tomlScalar } from '../../extension/mcpProjection';
import { DEFAULT_TURN_WATCHDOG_MIN, TurnWatchdog } from '../turnWatchdog';
import { compatAudit } from '../compatAudit';
import { log } from '../../log/logger';
import { withTimeout } from '../../util/async';
import { errorMessage, forkThreadWithRecovery, NdjsonRpc, RpcError, timeoutMsg } from './rpc';
import { codexSpawnEnv, resolveCodexCli } from './resolveCodex';
import {
  buildPromptInput,
  classifyError,
  INIT_TIMEOUT_MS,
  SETTINGS_TIMEOUT_MS,
  type CodexAdapterOptions,
  type CodexInboundFrame,
  type CodexJson,
} from './codexWire';
import { CodexSubagents } from './codexSubagents';
import { CodexInteractions } from './codexInteractions';
import { decodeCodexServerRequest } from './dialect';
import { CodexTurnStream } from './codexTurnStream';

export type { CodexAdapterOptions, CodexInboundFrame } from './codexWire';

type Json = CodexJson;

/** permissionMode（审批轴）× planMode（读写轴）→ codex approvalPolicy + sandbox。
 *  两轴正交：approvalPolicy 只随权限档（default=on-request，其余 never）；
 *  sandbox 由 plan 与档位合成 —— plan 一律 read-only（优先于 yolo），
 *  否则 yolo=danger-full-access、其余 workspace-write。 */
export function resolvePolicies(mode: PermissionMode, plan: boolean): { approvalPolicy: string; sandbox: string } {
  return {
    approvalPolicy: mode === 'default' ? 'on-request' : 'never',
    sandbox: plan ? 'read-only' : mode === 'yolo' ? 'danger-full-access' : 'workspace-write',
  };
}

/** planMode × 当前模型/effort → turn/start 的 collaborationMode（codex 原生协作模式，
 *  app-server 协议 ≤0.144 起、Plan item 与 item/plan/delta ≤0.93 起，支持窗口内无需版本门）。
 *  developerInstructions: null = codex 内置预设（plan.md 指导模型产出 <proposed_plan>；
 *  default.md 显式宣告 plan 指令失效）。协作模式是线程 sticky 设置：plan→default
 *  必须显式下发才能退出，故非 plan 也照常发送（default 预设仅 19 行模式说明，
 *  与 codex TUI 常态一致；config 级 developer_instructions 注入与其叠加不互斥）。
 *  协作模式的 reasoning_effort 优先于 turn/start 顶层 effort 参数 —— 必须随 settings 下发；
 *  注意 settings 是从 codex_protocol::config_types 直接复用的结构体（**snake_case**，
 *  serde 无 rename/alias：Rust 结构体、生成物 schema/typescript/Settings.ts 与
 *  python SDK 的 Settings 类三方同证）。历史上这里写 camelCase 被 serde 静默忽略
 *  → reasoning_effort=null，而协作模式整体优先于顶层 effort，等于 codex 思考档
 *  从未生效（2026-09-16 修复）。
 *  settings.model 为协议必填：modelId 为空（未选模型且 ~/.codex 无默认）返回 undefined，
 *  原生 Plan 通道不开，退回 read-only 沙盒合成形态。 */
export function collaborationModeParam(modelId: string, plan: boolean, effort?: string): Json | undefined {
  if (!modelId) return undefined;
  return {
    mode: plan ? 'plan' : 'default',
    settings: {
      model: modelId,
      reasoning_effort: effort ?? null,
      developer_instructions: null,
    },
  };
}

/** SandboxMode（kebab-case，thread/start 的 `sandbox` 字段）→ SandboxPolicy
 *  的 serde tag（camelCase，thread/settings/update 的 `sandboxPolicy.type`）。
 *  两套命名是 codex 协议的地面真值（app-server-protocol v2 permissions.rs），
 *  混用会反序列化失败被静默吞掉 — 模式热切等于没同步。 */
const SANDBOX_POLICY_TAG: Record<string, string> = {
  'workspace-write': 'workspaceWrite',
  'read-only': 'readOnly',
  'danger-full-access': 'dangerFullAccess',
};

/** Codex 协议档单源在 `plugins/codex.plugin.ts`（适配器直跑与真实插件路径共用）。 */
export { DEFAULT_CODEX_FALLBACK_PROFILE } from '../plugins/codex.plugin';

export class CodexAdapter
  implements
    EngineAdapter,
    SubagentConfigurable,
    ForkSourceable,
    Compactable,
    SkillPromptable,
    Steerable,
    DocumentCapable,
    Goalable,
    TelemetryReadable,
    DialectCensusAware,
    RateLimitPolicyAware
{
  /** steer 被 RPC 接受后，引擎会在真正消费该输入（drain pending input 并产出
   *  userMessage item）时异步确认 —— SessionManager 据此延迟 user.echo。 */
  readonly steerConfirmable = true;
  /** codex model_catalog_json 的输入模态自动识别。当前 codex adapter 还没有
   *  原生文档 part（nativeDocumentExtensions 未声明），所以本方法只供未来
   *  扩展与策略模块统一使用；实际发送仍会走本地文本提取。 */
  modelDocumentExtensions(): ReadonlySet<string> | undefined {
    const modalities = this.opts.modelInputModalities;
    if (!modalities) return undefined;
    const lower = modalities.map((v) => v.toLowerCase());
    if (lower.some((v) => ['pdf', 'document', 'file', 'attachment'].includes(v))) {
      return new Set(['.pdf', '.docx', '.xlsx']);
    }
    return new Set();
  }

  private child: ChildProcessWithoutNullStreams | undefined;
  private rpc: NdjsonRpc | undefined;
  /** spawn 'error' 的原始错误：统一由 start() 抛 EngineStartError，避免适配器卡 + 兜底卡双卡。 */
  private spawnError: Error | undefined;
  private threadId = '';
  private activeCodexTurnId = '';
  private disposed = false;
  private modelId: string;
  private mode: PermissionMode;
  private rateLimitPolicyGetter: (() => ErrorRetryRateLimitPolicy) | undefined;

  setRateLimitPolicyGetter(getter: () => ErrorRetryRateLimitPolicy): void {
    this.rateLimitPolicyGetter = getter;
  }
  private plan: boolean;
  /** 活性看门狗：回合内连续 N 分钟零协议事件判僵死（interrupt 唤回→杀树）。 */
  private readonly turnWatchdog: TurnWatchdog;
  /** 本进程死于看门狗强杀：exit 走静默收尾（火灾时已报错，不重复）。 */
  private watchdogKilling = false;
  private readonly turnSettlement: TurnSettlementController;
  private get turnId(): number {
    return this.turnSettlement.turnId;
  }
  private get cancelRequested(): boolean {
    return this.turnSettlement.isCancelRequested();
  }
  private readonly stderrTail: string[] = [];
  /** 看门狗中止标记（契约 349）在 turnStream 中维护；此处保留薄转发属性供单测桩读/写。 */
  private get turnApiCalls(): number {
    return this.turnStream.turnApiCalls;
  }
  private set turnApiCalls(v: number) {
    this.turnStream.turnApiCalls = v;
  }
  private get lastTurnUsage(): UsageInfo | undefined {
    return this.turnStream.lastTurnUsage;
  }
  private set lastTurnUsage(v: UsageInfo | undefined) {
    this.turnStream.lastTurnUsage = v;
  }
  private get latestTotalUsage(): CumulativeUsageSnapshot | undefined {
    return this.turnStream.latestTotalUsage;
  }
  private set latestTotalUsage(v: CumulativeUsageSnapshot | undefined) {
    this.turnStream.latestTotalUsage = v;
  }
  private get turnUsageBaseline(): CumulativeUsageSnapshot | undefined {
    return this.turnStream.turnUsageBaseline;
  }
  private set turnUsageBaseline(v: CumulativeUsageSnapshot | undefined) {
    this.turnStream.turnUsageBaseline = v;
  }
  private get watchdogFiredTurnId(): number | undefined {
    return this.turnStream.watchdogFiredTurnId;
  }
  private set watchdogFiredTurnId(v: number | undefined) {
    this.turnStream.watchdogFiredTurnId = v;
  }
  /** 统一会话管线 + 生命周期内核 + 主工具卡/压缩卡控制器（开卡 `'snapshot'`、终态 `'patch'`）。 */
  private readonly pipeline: EngineSessionPipeline;
  private readonly kernel: TurnLifecycleKernel;
  private readonly toolCards: ToolCardController;
  private readonly subagents: CodexSubagents;
  private readonly interactions: CodexInteractions;
  private readonly turnStream: CodexTurnStream;

  constructor(
    private readonly opts: CodexAdapterOptions,
    emit: EmittedEventSink,
  ) {
    this.pipeline = new EngineSessionPipeline({
      engine: 'codex',
      sessionId: opts.resumeThreadId ?? opts.forkFromThreadId ?? `codex:${opts.cwd}`,
      emit,
      profile: opts.protocolProfile ?? DEFAULT_CODEX_FALLBACK_PROFILE,
      toolCardOptions: {
        getCwd: () => this.opts.cwd,
        cleanTitle: 'execute-only',
      },
    });
    this.kernel = this.pipeline.turnKernel;
    this.toolCards = this.kernel.toolCards;
    this.turnSettlement = this.pipeline.settlement;
    this.modelId = opts.modelId ?? '';
    this.mode = opts.permissionMode ?? 'default';
    this.plan = opts.planMode === true;
    this.turnWatchdog = new TurnWatchdog(
      () => this.opts.turnTimeoutMin ?? DEFAULT_TURN_WATCHDOG_MIN,
      (min) => this.onTurnWatchdogFire(min),
      () => this.onTurnWatchdogKill(),
    );
    this.subagents = new CodexSubagents(
      {
        emitFrame: (frame) => this.kernel.applyIntent(frame),
        toolCards: this.toolCards,
        emitBackgroundStatus: (s) => this.kernel.applyIntent({ kind: 'background.status', ...s }),
        emitTaskCardOpen: (card) => {
          this.toolCards.emitOpen(
            {
              turnId: card.turnId,
              toolCallId: card.toolCallId,
              mode: 'patch',
              title: card.title,
              toolName: 'subagent',
              toolKind: 'task',
              status: 'in_progress',
              content: card.content,
            },
            { cwd: this.opts.cwd, cleanTitle: 'execute-only' },
          );
        },
        captureTaskPrompt: (raw) => captureTaskPrompt(raw),
        getCwd: () => this.opts.cwd,
        getThreadId: () => this.threadId,
        getTurnId: () => this.turnId,
        getModelId: () => this.modelId,
        isDisposed: () => this.disposed,
        requireRpc: () => this.requireRpc(),
        usageProfile: this.pipeline.profile.usage,
        backgroundProfile: this.pipeline.profile.background,
        subagentCardProfile: this.pipeline.profile.subagentCard,
      },
      opts.subagentRoleModels,
    );
    this.interactions = new CodexInteractions({
      kernel: this.kernel,
      // K6 单一权威账：直接用 pipeline 的提问内核，绝不再 private new 第二个。
      questionKernel: this.pipeline.question,
      getTurnId: () => this.turnId,
      isTurnRunning: () => this.turnSettlement.isTurnActive(),
      isDisposed: () => this.disposed,
      isUnattended: () => Boolean(this.opts.unattended),
      feedWatchdog: () => this.turnWatchdog.feed(),
      pauseWatchdog: () => this.turnWatchdog.pause(),
      resumeWatchdog: () => this.turnWatchdog.resume(),
      subagentTagForThread: (threadId) => this.subagents.subagentTagForThread(threadId),
      busyAdd: (key) => this.turnStream.busyAdd(key),
      busyRemove: (key) => this.turnStream.busyRemove(key),
      settleQuestionsOnTurnEnd: (opts) => this.pipeline.settleQuestionsOnTurnEnd(opts),
    });
    this.turnStream = new CodexTurnStream(
      {
        kernel: this.kernel,
        applyDecodeResult: (result) => this.pipeline.applyDecodeResult(result),
        turnSettlement: this.turnSettlement,
        usageProfile: this.pipeline.profile.usage,
        compactionProfile: this.pipeline.profile.compaction,
        retryProfile: this.pipeline.profile.retry,
        emitPlanUpdate: (turnId, entries: PlanEntry[]) => this.kernel.applyIntent({ kind: 'plan.update', turnId, entries }),
        emitPlanDocument: (turnId, text) => this.kernel.applyIntent({ kind: 'plan.document', turnId, text }),
        emitUsageUpdate: (used, size) => this.kernel.applyIntent({ kind: 'usage.update', used, size }),
        emitGoalUpdate: (goal) => this.kernel.applyIntent({ kind: 'goal.update', goal }),
        steerKernel: this.pipeline.steer,
        emitModels: () => this.emitModels(),
        getCwd: () => this.opts.cwd,
        getThreadId: () => this.threadId,
        getTurnId: () => this.turnId,
        getModelId: () => this.modelId,
        setModelId: (model) => {
          this.modelId = model;
        },
        getActiveCodexTurnId: () => this.activeCodexTurnId,
        setActiveCodexTurnId: (id) => {
          this.activeCodexTurnId = id;
        },
        isDisposed: () => this.disposed,
        flushPendingCancel: () => this.flushPendingCancel(),
        feedWatchdog: () => this.turnWatchdog.feed(),
        holdTool: (id) => this.turnWatchdog.holdTool(id),
        releaseTool: (id) => this.turnWatchdog.releaseTool(id),
        getRateLimitPolicy: () => this.rateLimitPolicyGetter?.() ?? 'delay',
        abortBlockedRetry: async (turnId, opts) => {
          const childAtStart = this.child;
          const isTargetActive = (): boolean =>
            !this.disposed && this.turnStream.hasActiveLocalTurn(turnId) && this.child === childAtStart;
          if (!isTargetActive()) return;
          if (opts?.escalate) {
            if (childAtStart) {
              this.watchdogKilling = true;
              killEngineTree(childAtStart);
            }
            return;
          }
          try {
            await this.cancel();
          } catch (err) {
            // P1-1 代际复核：await 期间若旧回合已结束或已进入新回合，只记录日志，绝不误杀新回合进程。
            if (!isTargetActive()) {
              log.debug('engine.codex', 'ignored stale abortBlockedRetry failure after turn advanced', {
                turnId,
                error: errorMessage(err),
              });
              throw err;
            }
            log.warn('engine.codex', 'cancel blocked retry failed; force-stopping codex process', {
              turnId,
              error: errorMessage(err),
            });
            if (childAtStart) {
              this.watchdogKilling = true;
              killEngineTree(childAtStart);
            }
            throw err;
          }
        },
      },
      this.toolCards,
      this.subagents,
      this.interactions,
    );
  }

  // ------------------------------------------------------------ lifecycle

  async start(): Promise<{ engineSessionId: string }> {
    this.kernel.setStatus('starting');
    this.resetBackgroundLedger();
    this.toolCards.clear();
    this.interactions.clearQuestionsOnStart();
    const spec = resolveCodexCli(
      [
        ...(this.opts.configOverrideArgs ?? []),
        '-c',
        'features.default_mode_request_user_input=true',
        ...this.writableRootsArgs(),
        'app-server',
      ],
      this.opts.cliEntry,
    );
    const child = (this.child = this.opts.createProcess
      ? this.opts.createProcess({
          command: spec.command,
          args: spec.args,
          cwd: this.opts.cwd,
          env: codexSpawnEnv(spec.managedRoot, spec.command),
          shell: spec.shell ?? false,
        })
      : spawnCodexProcess(spec, this.opts.cwd));
    log.info('engine.codex', 'engine spawned', {
      command: spec.command,
      args: spec.args.join(' '),
      cwd: this.opts.cwd,
      pid: child.pid,
      resumed: !!this.opts.resumeThreadId,
      mcpServers: mcpServerNamesFromCodexArgs(spec.args),
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d: string) => {
      for (const line of d.split(/\r?\n/)) {
        if (!line.trim()) continue;
        this.stderrTail.push(line);
        if (this.stderrTail.length > 60) this.stderrTail.shift();
      }
    });
    child.on('exit', (code, signal) => {
      this.rpc?.close('engine exited');
      if (this.disposed) return;
      this.interactions.settleOpenQuestions('cancel', { resolveFlows: false });
      if (this.watchdogKilling) {
        this.watchdogKilling = false;
        this.child = undefined;
        log.warn('engine.codex', 'engine killed by turn watchdog', { code, signal: signal ?? 'none', pid: child.pid });
        this.settleOpenTurnsOnExit();
        return;
      }
      log.warn('engine.codex', 'engine exited unexpectedly', {
        code,
        signal: signal ?? 'none',
        pid: child.pid,
        stderrTail: this.stderrTail.slice(-8).join(' | '),
      });
      this.kernel.applyIntent({
        kind: 'error',
        source: 'engine',
        code: 'process exited unexpectedly',
        message: `${L('codex 进程意外退出', 'codex process exited unexpectedly')} (code=${code} signal=${signal ?? 'none'})\n${this.stderrTail.slice(-8).join('\n')}`,
      });
      this.settleOpenTurnsOnExit();
    });
    child.on('error', (err) => {
      if (this.disposed) return;
      log.error('engine.codex', 'engine spawn failed', { command: spec.command }, err);
      this.spawnError = err;
      this.rpc?.close('spawn failed');
      this.kernel.setStatus('error', 'spawn-failed');
    });

    this.rpc = new NdjsonRpc(
      child.stdin,
      child.stdout,
      this.onNotification.bind(this),
      this.onServerRequest.bind(this),
    );
    if (this.spawnError) {
      throw codexSpawnError(this.spawnError, spec.command, spec.args);
    }

    try {
      await withTimeout(
        this.rpc.request('initialize', {
          clientInfo: { name: 'cyberslots', title: 'CyberSlots', version: '0.1.0' },
          capabilities: { experimentalApi: true },
        }),
        INIT_TIMEOUT_MS,
        timeoutMsg('codex initialize', INIT_TIMEOUT_MS),
      );
    } catch (err) {
      const spawnError = this.spawnError as Error | undefined;
      if (spawnError) {
        throw codexSpawnError(spawnError, spec.command, spec.args);
      }
      throw err;
    }
    this.rpc.notify('initialized');

    const policies = resolvePolicies(this.mode, this.plan);
    const threadParams: Json = {
      cwd: this.opts.cwd,
      approvalPolicy: policies.approvalPolicy,
      sandbox: policies.sandbox,
    };
    const extraRoots = this.opts.extraWritableRoots ?? [];
    if (extraRoots.length) threadParams.runtimeWorkspaceRoots = [this.opts.cwd, ...extraRoots];
    if (this.modelId) threadParams.model = this.modelId;

    const thread = this.opts.resumeThreadId
      ? await this.openResume(this.opts.resumeThreadId, threadParams)
      : this.opts.forkFromThreadId
        ? await this.openFork(this.opts.forkFromThreadId, this.opts.forkFromLastTurnId, threadParams)
        : await this.openThread('thread/start', threadParams);
    this.threadId = thread;

    this.emitModels();
    this.kernel.applyIntent({ kind: 'modes.update', current: this.mode, available: ['default', 'auto', 'yolo'], planMode: this.plan });
    this.kernel.setStatus('idle');
    return { engineSessionId: this.threadId };
  }

  private writableRootsArgs(): string[] {
    const roots = this.opts.extraWritableRoots ?? [];
    if (!roots.length) return [];
    return ['-c', `sandbox_workspace_write.writable_roots=[${roots.map((r) => tomlScalar(r)).join(',')}]`];
  }

  private captureThreadModel(res: Json): void {
    if (this.modelId) return;
    const raw = res.model;
    if (typeof raw === 'string' && raw.trim()) {
      this.modelId = raw.trim();
    }
  }

  private async openFork(sourceThreadId: string, lastTurnId: string | undefined, threadParams: Json): Promise<string> {
    try {
      return await forkThreadWithRecovery(
        this.requireRpc(),
        sourceThreadId,
        lastTurnId,
        threadParams,
        INIT_TIMEOUT_MS,
        (res) => this.captureThreadModel(res),
      );
    } catch (err) {
      const reason = errorMessage(err);
      log.warn('engine.codex', 'lazy fork failed — falling back to a fresh thread with seeded history', {
        sourceThreadId,
        lastTurnId,
        reason,
      });
      this.kernel.applyIntent({
        kind: 'error',
        source: 'engine',
        transient: false,
        code: 'fork source not found',
        message: L(
          `无法从主对话分叉（引擎侧源记录不可用），已新建独立会话并把本地历史重播为上下文。`,
          `Could not fork from the main conversation (the engine-side source is unavailable). Started an independent session with local history replayed as context.`,
        ),
      });
      const started = await this.openThread('thread/start', threadParams);
      this.kernel.applyIntent({ kind: 'session.meta', patch: { resumeDowngraded: true } });
      return started;
    }
  }

  private async openResume(threadId: string, threadParams: Json): Promise<string> {
    const capture: { thread?: Json } = {};
    const id = await this.openThread('thread/resume', { threadId, excludeTurns: true, ...threadParams }, capture);
    const historyMode = capture.thread?.historyMode == null ? '' : String(capture.thread.historyMode);
    if (historyMode !== 'legacy' || id !== threadId) return id;
    try {
      await withTimeout(
        this.requireRpc().request('thread/resume', { threadId: id, ...threadParams }),
        INIT_TIMEOUT_MS,
        timeoutMsg('thread/resume', INIT_TIMEOUT_MS),
      );
      log.info('engine.codex', 'legacy thread resumed with full history for usage replay', { threadId: id });
    } catch (err) {
      log.warn('engine.codex', 'legacy thread usage replay resume failed', { threadId: id, reason: errorMessage(err) });
    }
    return id;
  }

  private async openThread(method: string, params: Json, capture?: { thread?: Json }): Promise<string> {
    try {
      const res = await withTimeout(this.rpc!.request<Json>(method, params), INIT_TIMEOUT_MS, timeoutMsg(method, INIT_TIMEOUT_MS));
      const thread = res.thread as Json | undefined;
      if (capture) capture.thread = thread;
      const id = String(thread?.id ?? '');
      if (!id) throw new Error(L(`${method} 未返回 thread id`, `${method} returned no thread id`));
      this.captureThreadModel(res);
      return id;
    } catch (err) {
      if (method === 'thread/resume') {
        const noRollout = /no rollout found/i.test(errorMessage(err));
        if (noRollout) {
          log.info('engine.codex', 'thread/resume: no rollout (zero-turn thread), starting fresh', {
            resumeThreadId: params.threadId as string | undefined,
          });
        }
        if (!this.opts.quietResumeFallback && !noRollout) {
          this.kernel.applyIntent({
            kind: 'error',
            source: 'engine',
            message: `${L('线程恢复失败，已新建线程继续', 'Thread resume failed — started a new thread to continue')}: ${errorMessage(err)}`,
          });
        }
        const { threadId: _drop, excludeTurns: _dropExclude, ...rest } = params;
        return this.openThread('thread/start', rest);
      }
      if (method === 'thread/start' && /No models are available/i.test(errorMessage(err))) {
        throw new EngineStartError(
          {
            source: 'engine',
            cause: 'engine-config',
            impact: 'blocking',
            phase: 'handshake',
            code: 'codex.no-models',
          },
          L('Codex 无法创建会话：没有可用模型', 'Codex could not create a session: no models available'),
        );
      }
      throw err;
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.turnWatchdog.disarm();
    this.subagents.dispose();
    // 开放提问由 pipeline.dispose 统一按 dispose 结清（K6 发裸 resolved）；本地
    // flow/step 视图清理由 interactions.dispose 跟随其后 —— 顺序反了会先 reset
    // K6 账本，让 dispose 结算变成空操作。
    this.pipeline.dispose({ settleOpenTurn: false });
    this.interactions.dispose();
    this.rpc?.close('disposed');
    const child = this.child;
    if (child) {
      killEngineTree(child);
      await awaitEngineTreeExit(child);
    }
    this.child = undefined;
    this.rpc = undefined;
  }

  // ------------------------------------------------ external frame ingress

  bindThread(threadId: string): void {
    const id = threadId.trim();
    if (!id) throw new Error('CodexAdapter.bindThread: threadId must not be empty');
    this.threadId = id;
  }

  ingestEngineFrame(frame: CodexInboundFrame): Promise<unknown> | void {
    if (this.disposed) return;
    const params: Json = frame.params ?? {};
    if (frame.id !== undefined) return this.onServerRequest(frame.method, params, frame.id);
    this.onNotification(frame.method, params);
  }

  // ------------------------------------------------------------- actions

  async prompt(text: string, attachments?: string[], effort?: string): Promise<void> {
    await this.runTurn(buildPromptInput(text, attachments), effort);
  }

  async promptSkill(name: string, path: string, args: string): Promise<void> {
    const input: Json[] = [
      { type: 'skill', name, path },
      { type: 'text', text: args ? `${name} ${args}` : `${name}` },
    ];
    await this.runTurn(input, undefined);
  }

  private async runTurn(input: Json[], effort?: string): Promise<void> {
    const rpc = this.requireRpc();
    this.toolCards.clear();
    this.turnStream.resetTurnCounters();
    this.turnSettlement.submit({
      kind: 'turn.settlement',
      op: 'prompt-dispatched',
      origin: 'user',
      preemptSpontaneous: false,
    });
    const turnId = this.turnId;
    this.kernel.beginPrompt({ turnId, emitFrames: false });
    this.subagents.settleBackgroundLedgerOnTurnStart();

    const policies = resolvePolicies(this.mode, this.plan);
    const params: Json = {
      threadId: this.threadId,
      input,
      approvalPolicy: policies.approvalPolicy,
    };
    if (this.modelId) params.model = this.modelId;
    if (effort) params.effort = effort;
    const collaborationMode = collaborationModeParam(this.modelId, this.plan, effort);
    if (collaborationMode) params.collaborationMode = collaborationMode;

    try {
      const done = this.turnSettlement.createPromptWaiter();
      this.turnWatchdog.arm();
      const res = await rpc.request<Json>('turn/start', params);
      const turn = res.turn as Json | undefined;
      this.activeCodexTurnId = String(turn?.id ?? '');
      this.turnStream.bindPromptCodexTurn(this.activeCodexTurnId, turnId);
      this.flushPendingCancel();
      await done;
    } catch (err) {
      this.kernel.applyIntent({ kind: 'error', turnId, source: classifyError(err), message: errorMessage(err) });
      this.turnSettlement.submit({
        kind: 'turn.settlement',
        op: 'turn-finished',
        turnId,
        stopReason: 'error',
        backgroundPending: this.subagents.hasPendingBackground(),
        emitIdle: false,
      });
    } finally {
      this.turnWatchdog.disarm();
      this.turnSettlement.resolvePromptWaiter();
      this.activeCodexTurnId = '';
      if (this.kernel.shouldEmitIdleOnFinally(this.disposed, this.turnSettlement.isTurnActive())) {
        this.kernel.setStatus('idle');
      }
    }
  }

  private settleOpenTurnsOnExit(): void {
    this.turnStream.resetOnExit();
    this.resetBackgroundLedger();
    for (let n = 0; n < 8 && this.turnSettlement.isTurnActive(); n += 1) {
      this.turnSettlement.submit({
        kind: 'turn.settlement',
        op: 'turn-finished',
        stopReason: 'error',
        backgroundPending: this.subagents.hasPendingBackground(),
        emitIdle: false,
      });
    }
    this.kernel.setStatus('error', 'engine-exited');
  }

  private onTurnWatchdogFire(min: number): void {
    if (!this.turnSettlement.isTurnActive()) return;
    log.warn('engine.codex', 'turn watchdog fired — no protocol activity', { idleMin: min, turnId: this.turnId, pid: this.child?.pid });
    this.kernel.applyIntent({
      kind: 'error',
      turnId: this.turnId,
      source: 'client',
      message: L(`codex 回合无响应（${min} 分钟无活动），已发送中断信号`, `codex turn unresponsive (no activity for ${min} min) — interrupt sent`),
      code: 'watchdog-idle-timeout',
      transient: true,
    });
    this.watchdogFiredTurnId = this.turnId;
    void this.cancel().catch(() => undefined);
  }

  private onTurnWatchdogKill(): void {
    if (!this.turnSettlement.isTurnActive() || !this.child) return;
    log.warn('engine.codex', 'interrupt failed to recover the turn — killing engine tree', { pid: this.child.pid });
    this.kernel.applyIntent({
      kind: 'error',
      turnId: this.turnId,
      source: 'client',
      message: L('codex 中断无效，已强制结束引擎进程（下次发消息自动恢复会话）', 'codex interrupt ineffective — engine killed (session auto-resumes on next message)'),
      code: 'watchdog-kill-escalated',
      transient: true,
    });
    this.watchdogKilling = true;
    killEngineTree(this.child);
  }

  async cancel(): Promise<void> {
    for (const requestId of this.interactions.pendingCancelIds()) this.answerPermission(requestId);
    this.subagents.interruptSubagents();
    if (!this.activeCodexTurnId) {
      if (this.turnSettlement.isTurnActive()) {
        this.turnSettlement.submit({ kind: 'turn.settlement', op: 'cancel-requested' });
      }
      return;
    }
    await this.requireRpc().request('turn/interrupt', {
      threadId: this.threadId,
      turnId: this.activeCodexTurnId,
    });
  }

  private flushPendingCancel(): void {
    if (!this.cancelRequested || !this.activeCodexTurnId) return;
    this.turnSettlement.submit({ kind: 'turn.settlement', op: 'cancel-cleared' });
    void this.cancel().catch((err) => {
      this.kernel.applyIntent({ kind: 'error', source: 'engine', message: `${L('中止失败：', 'Cancel failed: ')}${errorMessage(err)}` });
    });
  }

  setSubagentModels(defs: ResolvedSubagentDef[]): void {
    const key = subagentDefsKey(defs);
    this.kernel.applyIntent({ kind: 'subagents.update', applied: false, key });
  }

  async setModel(modelId: string): Promise<void> {
    this.modelId = modelId;
    this.emitModels();
    if (!this.threadId) return;
    const collaborationMode = collaborationModeParam(modelId, this.plan);
    try {
      await withTimeout(
        this.requireRpc().request('thread/settings/update', {
          threadId: this.threadId,
          model: modelId,
          ...(collaborationMode ? { collaborationMode } : {}),
        }),
        SETTINGS_TIMEOUT_MS,
        timeoutMsg('thread/settings/update', SETTINGS_TIMEOUT_MS),
      );
    } catch (err) {
      log.debug('engine.codex', 'thread model hot-switch not applied (next turn will carry it)', {
        modelId,
        reason: errorMessage(err),
      });
    }
  }

  async setMode(mode: PermissionMode): Promise<void> {
    this.mode = mode;
    await this.syncThreadPolicies();
    this.kernel.applyIntent({ kind: 'modes.update', current: mode, available: ['default', 'auto', 'yolo'], planMode: this.plan });
  }

  async setPlanMode(active: boolean): Promise<void> {
    this.plan = active;
    await this.syncThreadPolicies();
    this.kernel.applyIntent({ kind: 'modes.update', current: this.mode, available: ['default', 'auto', 'yolo'], planMode: active });
  }

  private async syncThreadPolicies(): Promise<void> {
    const policies = resolvePolicies(this.mode, this.plan);
    const sandboxPolicy: Json = { type: SANDBOX_POLICY_TAG[policies.sandbox] ?? policies.sandbox };
    const roots = this.opts.extraWritableRoots ?? [];
    if (policies.sandbox === 'workspace-write' && roots.length) sandboxPolicy.writableRoots = roots;
    const collaborationMode = collaborationModeParam(this.modelId, this.plan);
    try {
      await this.requireRpc().request('thread/settings/update', {
        threadId: this.threadId,
        approvalPolicy: policies.approvalPolicy,
        sandboxPolicy,
        ...(collaborationMode ? { collaborationMode } : {}),
      });
    } catch (err) {
      if (!(err instanceof RpcError && err.code === -32601)) {
        compatAudit.record('codex', 'rejected-method', 'thread/settings/update', errorMessage(err));
      }
    }
  }

  answerPermission(requestId: string, optionId?: string | string[], note?: string): void {
    this.turnWatchdog.resume();
    const noteText = note?.trim();
    this.interactions.answerPermission(requestId, optionId, noteText);
  }

  async forkSource(): Promise<{ threadId: string; lastTurnId?: string } | null> {
    const threadId = this.threadId;
    if (!threadId) return null;
    let lastTurnId: string | undefined;
    try {
      const res = await withTimeout(
        this.requireRpc().request<Json>('thread/turns/list', { threadId, limit: 20, sortDirection: 'desc' }),
        INIT_TIMEOUT_MS,
        timeoutMsg('thread/turns/list', INIT_TIMEOUT_MS),
      );
      const turns = Array.isArray(res?.data) ? (res.data as Json[]) : [];
      const anchor = turns.find((t) => String(t.status ?? '') !== 'inProgress');
      if (anchor?.id) lastTurnId = String(anchor.id);
    } catch (err) {
      log.warn('engine.codex', 'fork source anchor unavailable — will fork whole thread', {
        threadId,
        reason: errorMessage(err),
      });
    }
    return { threadId, lastTurnId };
  }

  async compact(): Promise<void> {
    try {
      await this.requireRpc().request('thread/compact/start', { threadId: this.threadId });
      this.turnStream.markCompactRequested();
    } catch (err) {
      this.kernel.applyIntent({ kind: 'error', source: classifyError(err), message: `${L('压缩失败：', 'Compaction failed: ')}${errorMessage(err)}` });
      throw err;
    }
  }

  async steer(text: string, attachments?: string[], messageId?: string): Promise<boolean> {
    if (!this.activeCodexTurnId) return false;
    try {
      const input = buildPromptInput(text, attachments);
      if (messageId) {
        this.pipeline.steer.registerPending({ messageId, turnId: this.turnId });
      }
      await this.requireRpc().request('turn/steer', {
        threadId: this.threadId,
        expectedTurnId: this.activeCodexTurnId,
        clientUserMessageId: messageId ?? null,
        input,
      });
      return true;
    } catch (err) {
      if (messageId) this.pipeline.steer.forget(messageId);
      if (!(err instanceof RpcError && err.code === -32601) && !/not[ _-]?steerable/i.test(errorMessage(err))) {
        compatAudit.record('codex', 'rejected-method', 'turn/steer', errorMessage(err));
      }
      log.warn('engine.codex', 'turn/steer rejected', {
        threadId: this.threadId,
        turnId: this.activeCodexTurnId,
        error: errorMessage(err),
      });
      return false;
    }
  }

  readonly supportsLiveGoalEdit = true;

  async setGoal(objective: string): Promise<void> {
    const rpc = this.requireRpc();
    this.turnStream.replacingGoal = true;
    try {
      await rpc.request('thread/goal/clear', { threadId: this.threadId }).catch((err) => {
        compatAudit.record('codex', 'rejected-method', 'thread/goal/clear', errorMessage(err));
      });
      const res = await rpc.request<Json>('thread/goal/set', {
        threadId: this.threadId,
        objective,
        status: 'active',
      });
      this.turnStream.emitGoal((res.goal as Json | undefined) ?? null);
    } finally {
      this.turnStream.replacingGoal = false;
    }
  }

  async controlGoal(action: GoalControlAction): Promise<void> {
    const rpc = this.requireRpc();
    if (action === 'clear') {
      await rpc.request('thread/goal/clear', { threadId: this.threadId });
      this.turnStream.lastGoal = null;
      this.kernel.applyIntent({ kind: 'goal.update', goal: null });
      return;
    }
    const res = await rpc.request<Json>('thread/goal/set', {
      threadId: this.threadId,
      status: action === 'pause' ? 'paused' : 'active',
    });
    this.turnStream.emitGoal((res.goal as Json | undefined) ?? null);
  }

  snapshotInFlightUsage(turnId?: number): InFlightUsageSnapshot | null {
    return this.turnStream.snapshotInFlightUsage(turnId);
  }

  takeBackgroundUsage(): UsageInfo | undefined {
    return this.subagents.takeBackgroundUsage();
  }

  // ----------------------------------------- delegated entry points (test bridges)

  getDialectCensus(): DialectCensusSnapshot {
    return this.turnStream.census.snapshot();
  }

  private onNotification(method: string, params: Json): void {
    this.turnStream.onNotification(method, params);
  }

  private onServerRequest(method: string, params: Json, rpcRequestId?: number | string): Promise<unknown> {
    const outcome = decodeCodexServerRequest(method, params, this.turnStream.census);
    this.pipeline.applyDecodeResult(outcome.result);
    return this.interactions.handleDecodedServerRequest(outcome.request, rpcRequestId);
  }
  private ensureSubagentMeta(thread: string): void {
    this.subagents.ensureSubagentMeta(thread);
  }

  private resetBackgroundLedger(): void {
    this.subagents.resetBackgroundLedger();
  }

  private emitModels(): void {
    const base = this.opts.availableModels ?? [];
    const available = this.modelId && !base.includes(this.modelId) ? [this.modelId, ...base] : base;
    this.kernel.applyIntent({
      kind: 'models.update',
      current: this.modelId,
      available,
    });
  }

  private requireRpc(): NdjsonRpc {
    if (!this.rpc || this.disposed) throw new Error('Codex session is not running');
    return this.rpc;
  }
}


