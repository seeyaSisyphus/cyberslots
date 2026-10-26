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
import { L } from '../../i18n';
import { log } from '../../log/logger';
import { compatAudit } from '../compatAudit';
import type { EngineAdapter, EngineEventSink, InFlightUsageSnapshot } from '../EngineAdapter';
import { skillReadInstruction } from '../../slash/slashService';
import { buildToolCard, SettledTools } from '../toolCard';
import { TurnUsageAccumulator, bucketsToBreakdown, diffBreakdown } from '../turnUsage';
import { TurnWatchdog } from '../turnWatchdog';
import { readInlineImageCapped } from '../imageCap';
import { rememberPiCatalog } from './piCatalog';
import {
  clampPiThinkingLevel,
  isPiExtensionUIRequest,
  isPiResponse,
  piAssistantText,
  piAssistantThinking,
  piModelSlug,
  piThinkingLevels,
  piToolCalls,
  piToolDiff,
  piToolKind,
  piToolLocations,
  piToolResultText,
  piToolStatus,
  piToolTitle,
  piToolWriteContent,
  piUsageBuckets,
  piUsageCost,
  piUsageTotals,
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
import { PI_NO_TIMEOUT, createPiProcessChannel, type PiChannel, type PiTransportOptions } from './PiTransport';
import {
  PI_MCP_ENV,
  assertPiProtocolVersion,
  piSpawnEnv,
  probePiVersion,
  resolvePiCli,
  writePiMcpExtension,
  type PiMcpServerSpec,
} from './resolvePi';

/** 卡片标题/工具进度文本的显示上限（**只用于工具卡**；数据层不截断）。 */
const TOOL_PROGRESS_CHARS = 8_000;
/** 工具进度帧最小间隔（同一 toolCallId）。 */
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
  /** 测试注入：CLI 解析（默认 `resolvePiCli`，会读文件系统与系统 Node）。 */
  resolveSpawn?: (args: string[], cliPath?: string) => { command: string; args: string[] };
}

/** 本端对 Pi 的会话级思考档台账（`thinking.update` 的 `model` 字段用同一 slug）。 */
interface PiPendingUi {
  method: PiExtensionUIRequest['method'];
  requestId: string;
  options?: string[];
}

export class PiAdapter implements EngineAdapter {
  private readonly opts: PiAdapterOptions;
  private readonly emit: EngineEventSink;
  private channel: PiChannel | undefined;
  private started = false;
  private disposed = false;
  private engineSessionId = '';
  private sessionFile: string | undefined;
  private model: PiModel | undefined;
  private modelSlug = '';
  private catalog: PiModel[] = [];
  private thinkingLevel: PiThinkingLevel = 'off';
  private thinkingLevels: PiThinkingLevel[] = ['off'];
  private mode: PermissionMode;
  private planMode: boolean;
  private contextMax = 0;
  private contextUsed = 0;
  private sessionCostUsd = 0;
  private readonly turnUsage = new TurnUsageAccumulator();
  private turnId = 0;
  private turnActive = false;
  private turnDone: (() => void) | undefined;
  private turnStartAt = 0;
  private turnCancelRequested = false;
  private turnError: { message: string; code?: string; transient?: boolean } | undefined;
  private spontaneous = false;
  private readonly toolArgs = new Map<string, Record<string, unknown>>();
  private readonly settledTools = new SettledTools();
  private readonly toolProgressAt = new Map<string, number>();
  private streamText = '';
  private streamThinking = '';
  private streamUsage: ReturnType<typeof bucketsToBreakdown> | undefined;
  private readonly pendingUi = new Map<string, PiPendingUi>();
  /** 已受理、尚未被引擎消费的 steer（messageId → 文本）。用于 `steer.confirmed`：
   *  Pi 没有「按 id 确认消费」的事件，但被消费的 steer 会以**用户消息**进入会话，
   *  且 `queue_update` 的 steering 队列同步缩短 —— 两者合起来可判定。 */
  private readonly pendingSteer = new Map<string, { messageId: string; text: string }>();
  private readonly turnWatchdog: TurnWatchdog;
  /** 首次命令目录拉取的落地信号（契约 203；失败也 resolve，消费方自带上限）。 */
  readonly commandsReady: Promise<void>;
  private markCommandsReady: (() => void) | undefined;
  /** `steerConfirmable`：本端确会发 `steer.confirmed`（真正消费时才回显）。 */
  readonly steerConfirmable = true;
  /** 无原生撤回通道（`clear_queue` 是整队清空，不能按 id 撤单条）。 */
  private readonly modelSlugOf = (model: PiModel | undefined): string => piModelSlug(model);

  constructor(opts: PiAdapterOptions, emit: EngineEventSink) {
    this.opts = opts;
    this.emit = emit;
    this.mode = opts.permissionMode;
    this.planMode = !!opts.planMode;
    this.turnWatchdog = new TurnWatchdog(
      () => this.opts.turnTimeoutMin,
      (min) => this.onWatchdogFire(min),
      () => this.onWatchdogKill(),
    );
    this.commandsReady = new Promise<void>((resolve) => {
      this.markCommandsReady = resolve;
    });
  }

  // ---------------------------------------------------------------- 生命周期

  async start(): Promise<{ engineSessionId: string }> {
    if (this.started) return { engineSessionId: this.engineSessionId };
    this.emit({ type: 'session.status', status: 'starting' });

    const probe = this.opts.probeVersion ?? probePiVersion;
    assertPiProtocolVersion(probe(this.opts.cliPath));

    const resumePath = this.opts.resumeSessionId?.trim();
    const canResume = !!resumePath && existsSync(resumePath);
    const forkFrom = this.opts.forkFromSessionPath?.trim();
    const canFork = !canResume && !!forkFrom && existsSync(forkFrom);
    if (resumePath && !canResume) {
      // 恢复目标不存在（宿主数据目录被清/迁移）：**新建会话并如实告知**。
      // 不静默续接一个同 id 的新会话 —— 上层会误以为上下文还在。
      log.warn('engine.pi', 'resume target missing — starting a fresh session', { resumePath });
      this.emit({ type: 'session.meta', patch: { resumeDowngraded: true } });
      if (!this.opts.quietResumeFallback) {
        this.emit({
          type: 'error',
          source: 'engine',
          message: L(
            '会话恢复失败，已新建 Pi 会话继续（历史上下文不在引擎侧）',
            'Session resume failed — started a fresh Pi session (history context is not engine-side)',
          ),
          code: 'pi-resume-missing',
        });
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
        this.emit({
          type: 'system.notice',
          turnId: 0,
          text: L(
            'Pi 工具服务注入失败，本会话的浏览器/电脑控制工具不可用',
            'Failed to inject Pi tool servers — browser/computer tools are unavailable in this session',
          ),
        });
      }
    }

    const resolveSpawn = this.opts.resolveSpawn ?? resolvePiCli;
    const spec = resolveSpawn(args, this.opts.cliPath);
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
    this.sessionFile = typeof state.sessionFile === 'string' ? state.sessionFile : undefined;
    this.engineSessionId = this.sessionFile ?? (typeof state.sessionId === 'string' ? state.sessionId : '');
    if (!this.engineSessionId) {
      throw new Error(L('Pi 会话未返回 id（协议异常）', 'Pi did not return a session id (protocol error)'));
    }

    // 模型/档位：CLI 参数已在 spawn 时给出期望值；这里以 `get_state` 的**实况**为准，
    // 再按需下发（会话级，不写全局）。`--model` 未命中时 Pi 会回退默认模型 ——
    // 如实投影到 `models.update`，不假装选上了。
    if (state.model) this.model = state.model;
    this.modelSlug = this.modelSlugOf(this.model);
    if (this.opts.modelId && this.opts.modelId !== this.modelSlug) {
      await this.applyModel(this.opts.modelId).catch((err) => {
        // 明确失败要可见（模型写错 / 未配置凭据）；不阻断启动（会话可用默认模型）。
        this.emit({
          type: 'error',
          source: 'provider',
          message: L(`Pi 模型切换失败：${String(err)}`, `Pi model switch failed: ${String(err)}`),
          code: 'pi-set-model-failed',
        });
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
    this.emit({
      type: 'models.update',
      current: this.modelSlug,
      available: this.catalog.map((m) => piModelSlug(m)).filter(Boolean),
    });
    this.emit({ type: 'session.status', status: 'idle' });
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
    const noteText = this.attachmentNotes(attachments, images.count);
    const message = noteText ? `${text}\n\n${noteText}` : text;
    this.startTurn(false);
    let response;
    try {
      response = await channel.request({ type: 'prompt', message, ...(images.blocks.length ? { images: images.blocks } : {}) }, { timeoutMs: PI_NO_TIMEOUT });
    } catch (err) {
      // 进程在受理前退出 / 传输层失败：消息可能已送达也可能没有。回合已由
      // `handleExit` 收尾（idempotent）；这里**不抛**，避免上层把已送达的消息重发。
      this.failTurn(err instanceof Error ? err : new Error(String(err)));
      await this.waitTurnDone();
      return;
    }
    if (!response.success) {
      const detail = response.error ?? 'prompt rejected';
      // 回合以 error 收尾（`finishTurn` 统一发 error 事件，`code` 供自动重试分类）；
      // 随后抛出让上层按「未送达」处理（保留 contextSeed 供重试）。
      this.turnError = { message: detail, code: 'pi-prompt-rejected' };
      this.finishTurn('error');
      await this.waitTurnDone();
      throw new Error(detail);
    }
    const disposition = piPromptDisposition(response.data);
    if (disposition === 'handled') {
      // 扩展命令/输入处理器消费了这条 prompt：**没有 run 会启动**，不得等 settled
      //（否则幽灵回合挂到看门狗）。立即以正常回合收尾。
      this.finishTurn('end_turn');
    }
    await this.waitTurnDone();
  }

  async cancel(): Promise<void> {
    const channel = this.channel;
    if (!channel || this.disposed) return;
    this.turnCancelRequested = true;
    try {
      // `abort` 的响应在会话真正 idle 后才回（官方语义）；`agent_settled{aborted}`
      // 与之同批到达，故这里不额外等。
      await channel.request({ type: 'abort' }, { timeoutMs: 60_000 });
    } catch (err) {
      compatAudit.record('pi', 'protocol-mismatch', 'abort-failed', {
        message: err instanceof Error ? err.message : String(err),
      });
      // 传输层失败 = 进程可能已死：按回合失败收尾，避免 UI 永久 running。
      this.failTurn(err instanceof Error ? err : new Error(String(err)));
    }
  }

  /** 引擎内自动重试的取消（Pi `abort_retry`）。 */
  async cancelEngineRetry(): Promise<void> {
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

  /** Pi 核心**没有权限面**（无逐工具审批、无沙盒档位）。这里只记本地档位并投影
   *  `modes.update`（UI 的权限选择器仍在，实际约束靠 pi 自身；不伪造审批事件）。 */
  async setMode(mode: PermissionMode): Promise<void> {
    this.mode = mode;
    this.emitModes();
  }

  /** Pi 无原生 Plan 模式（核心无 plan 通道）。保留本地位只为 UI 一致。 */
  async setPlanMode(active: boolean): Promise<void> {
    this.planMode = active;
    this.emitModes();
  }

  /** 扩展 UI 应答（`select`/`confirm`/`input`/`editor`）。
   *
   *  **取消 ≠ 作答**：`cancelled` 只在调用方明确取消时发送；这里对未知 requestId
   *  只留痕不猜（不向引擎发一条错 id 的应答）。
   *
   *  `note`（自由文本）：`select`/`input`/`editor` 原样作为 `value` 回喂；
   *  `confirm` 只能回布尔 —— note 非空时按「肯定词」判定，判不出则 `confirmed:false`
   *  并留痕（如实，不假装消费了自由文本）。 */
  answerPermission(requestId: string, optionId?: string | string[], note?: string): void {
    const pending = this.pendingUi.get(requestId);
    if (!pending) {
      compatAudit.record('pi', 'protocol-mismatch', 'answer-unknown-request', { requestId });
      return;
    }
    this.pendingUi.delete(requestId);
    const noteText = typeof note === 'string' ? note.trim() : '';
    const option = Array.isArray(optionId) ? optionId[0] : optionId;
    let response: PiExtensionUIResponse;
    if (pending.method === 'confirm') {
      const value = noteText ? /^(y|yes|ok|true|confirm|允许|是|确定)/i.test(noteText) : option === 'confirm' || option === 'allow';
      response = { type: 'extension_ui_response', id: requestId, confirmed: value };
    } else {
      const value = noteText || option || '';
      if (!value) {
        // 空作答 = 取消（Pi 对 select/input/editor 的取消语义就是 undefined）。
        response = { type: 'extension_ui_response', id: requestId, cancelled: true };
      } else {
        response = { type: 'extension_ui_response', id: requestId, value };
      }
    }
    this.requireChannel().write(response);
    this.emit({ type: 'permission.resolved', requestId, optionId, note: noteText || undefined });
    if (this.turnActive) this.emit({ type: 'session.status', status: 'running' });
  }

  /** 原生分叉（sidechat）：Pi 的 `clone` 把**当前进程**切到新会话，故这里
   *  「clone → 取新路径 → switch_session 切回源」两步完成，源会话进程不受影响。
   *  返回新会话文件路径（分支适配器用 `--session <path>` 续接）。 */
  async fork(): Promise<{ engineSessionId: string } | null> {
    const channel = this.requireChannel();
    if (this.turnActive) return null;
    const sourcePath = this.sessionFile;
    if (!sourcePath) return null;
    try {
      const res = await channel.request({ type: 'clone' }, { timeoutMs: 60_000 });
      if (!res.success) {
        compatAudit.record('pi', 'rejected-method', 'clone rejected', res.error);
        return null;
      }
      const data = res.data as { cancelled?: boolean } | undefined;
      if (data?.cancelled) return null;
      const state = await this.getState();
      const clonePath = typeof state.sessionFile === 'string' ? state.sessionFile : undefined;
      if (!clonePath || clonePath === sourcePath) return null;
      try {
        await channel.request({ type: 'switch_session', sessionPath: sourcePath }, { timeoutMs: 60_000 });
      } catch (err) {
        // 切不回去：进程**真的**停在新会话上 —— 如实跟随现实（改本适配器锚点），
        // 而不是继续声称自己在源会话（那会把后续回合写进分支）。
        log.error('engine.pi', 'switch back after clone failed — following the clone', { sourcePath, clonePath }, err instanceof Error ? err : undefined);
        this.sessionFile = clonePath;
        this.engineSessionId = clonePath;
        this.emit({ type: 'session.meta', patch: { engineSessionId: clonePath } });
        return null;
      }
      return { engineSessionId: clonePath };
    } catch (err) {
      compatAudit.record('pi', 'protocol-mismatch', 'fork failed', {
        message: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  /** 惰性分叉源（`fork()` 已实现，本方法只在 clone 被拒时作为兜底 —— 分支首启
   *  用 `--fork <path>` 建新会话，不碰源进程）。 */
  async forkSource(): Promise<{ threadId: string; lastTurnId?: string } | null> {
    return this.sessionFile ? { threadId: this.sessionFile } : null;
  }

  /** 原生压缩（`compact`）。RPC 响应在压缩真正完成后才回；本方法以
   *  `stopReason:'background' + backgroundKind:'compact'` 的**自发回合**收尾，
   *  渲染层据此补发排队消息（不置 backgroundKind 会让压缩回合被当普通回合）。 */
  async compact(): Promise<void> {
    const channel = this.requireChannel();
    if (this.turnActive) {
      throw new Error(L('Pi 引擎正忙（回合进行中）', 'Pi engine is busy (a turn is already running)'));
    }
    this.startTurn(true);
    try {
      const res = await channel.request({ type: 'compact' }, { timeoutMs: PI_NO_TIMEOUT });
      if (!res.success) throw new Error(res.error ?? 'compact failed');
      const data = res.data as { tokensBefore?: number; estimatedTokensAfter?: number; usage?: PiUsage } | undefined;
      const usage = data?.usage;
      const buckets = piUsageBuckets(usage);
      if (buckets) {
        const b = bucketsToBreakdown(buckets);
        this.turnUsage.add(b, { calls: 1, model: this.modelSlug });
        this.contextUsed = piUsageTotals(usage)?.total ?? this.contextUsed;
      }
      await this.refreshSessionStats().catch(() => undefined);
      this.finishTurn('background', 'compact');
    } catch (err) {
      this.failTurn(err instanceof Error ? err : new Error(String(err)));
      this.emit({
        type: 'error',
        source: 'engine',
        message: L(`Pi 压缩失败：${String(err)}`, `Pi compaction failed: ${String(err)}`),
        code: 'pi-compact-failed',
      });
      await this.waitTurnDone();
      throw err;
    }
  }

  /** 原生命令回合（`/name args`）：Pi 在 `prompt` 内展开 prompt 模板与技能命令
   *  （`docs/rpc-commands.md#prompt` 的 Input expansion）。 */
  async command(name: string, args: string, _attachments?: string[], _path?: string, _isSkill?: boolean, effort?: string): Promise<void> {
    const line = `/${name}${args ? ` ${args}` : ''}`;
    await this.prompt(line, undefined, effort);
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

  /** 引导注入（Pi `steer`）：仅在有在途回合时可用；`disposition` 只表示
   *  「已入队/已被处理器消费」，不保证一定被 LLM 消费 —— 真正的消费确认经
   *  `queue_update` + 用户消息到达后发 `steer.confirmed`。
   *
   *  **刻意不用 `follow_up`**：它是「等 agent 结束后再投递」的引擎侧排队，而
   *  CyberSlots 的发送队列（outbox）已经是回合结束派发的**唯一权威**。两套队列并存
   *  会让同一条排队消息被投递两次（客户端出队 + 引擎队列），故 Pi 侧的
   *  follow_up 通道保留不用（不是「没有能力」，是不引入第二个队列真源）。 */
  async steer(text: string, attachments?: string[], messageId?: string): Promise<boolean> {
    const channel = this.channel;
    if (!channel || !this.turnActive) return false;
    const images = this.collectImages(attachments);
    const noteText = this.attachmentNotes(attachments, images.count);
    const message = noteText ? `${text}\n\n${noteText}` : text;
    const res = await channel.request(
      { type: 'steer', message, ...(images.blocks.length ? { images: images.blocks } : {}) },
      { timeoutMs: 30_000 },
    );
    if (!res.success) {
      compatAudit.record('pi', 'rejected-method', 'steer rejected', res.error);
      return false;
    }
    const disposition = (res.data as { disposition?: string } | undefined)?.disposition;
    if (disposition === 'handled') {
      // 已被输入处理器消费：立即回显（不会再以用户消息出现）。
      if (messageId) this.emit({ type: 'steer.confirmed', turnId: this.turnId, messageId });
      return true;
    }
    // 台账键 = messageId（同文本连发两条 steer 时不会互相覆盖）；缺 id 时退回文本。
    if (messageId) this.pendingSteer.set(messageId, { messageId, text });
    return true;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.turnWatchdog.disarm();
    const channel = this.channel;
    this.channel = undefined;
    this.pendingUi.clear();
    this.pendingSteer.clear();
    // 未完成回合的账必须收尾（红线 2：终态减记）。
    this.failTurn(new Error('pi adapter disposed'));
    if (channel) await channel.dispose();
    this.emit({ type: 'session.status', status: 'closed', detail: 'disposed' });
  }

  setContextWindow(size: number): void {
    if (size > 0) this.contextMax = size;
  }

  snapshotInFlightUsage(): InFlightUsageSnapshot | null {
    return this.turnUsage.snapshot();
  }

  // ---------------------------------------------------------------- 启动辅助

  private buildArgs(resumePath: string | undefined, forkFrom: string | undefined): string[] {
    const args = ['--mode', 'rpc', '--session-dir', this.opts.sessionDir];
    if (resumePath) args.push('--session', resumePath);
    else if (forkFrom) args.push('--fork', forkFrom);
    const model = this.opts.modelId?.trim();
    if (model) args.push('--model', model);
    // 用户口径「默认 max」：未显式给档位时以 max 起跑（Pi 按模型 clamp）。
    args.push('--thinking', this.opts.effort?.trim() || 'max');
    if (this.opts.systemPrompt?.trim()) args.push('--append-system-prompt', this.opts.systemPrompt);
    return args;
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
    this.catalog = models.filter((m) => typeof m?.id === 'string' && typeof m?.provider === 'string');
    // 进程级目录缓存：主进程在没有活会话时（手机档位水合 / 模型展示名 / 历史预算）
    // 需要它；空目录不写（避免把一次失败探针当成「没有模型」）。
    if (this.catalog.length > 0) rememberPiCatalog(this.catalog);
    // 当前模型对象以目录里的完整定义为准（`get_state.model` 可能是精简形态）。
    const current = this.catalog.find((m) => piModelSlug(m) === this.modelSlug);
    if (current) this.model = current;
    if (!this.modelSlug && this.catalog.length > 0) {
      this.modelSlug = piModelSlug(this.catalog[0]);
      this.model = this.catalog[0];
    }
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
    this.emit({ type: 'models.update', current: this.modelSlug, available: this.catalog.map((m) => piModelSlug(m)).filter(Boolean) });
    this.emitThinking();
    // 切模型后的窗口桥接帧（origin 标 model-switch，与其它引擎同口径）。
    this.emit({ type: 'usage.update', used: this.contextUsed, size: this.contextMax, origin: 'model-switch' });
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
      compatAudit.record('pi', 'rejected-method', 'set_thinking_level rejected', res.error);
      return;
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
      this.emit({ type: 'commands.update', commands: list });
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
    this.emit({
      type: 'usage.update',
      used: this.contextUsed,
      size: this.contextMax,
      ...(this.sessionCostUsd > 0 ? { costUsd: this.sessionCostUsd } : {}),
    });
  }

  // ---------------------------------------------------------------- 回合状态机

  private startTurn(spontaneous: boolean): void {
    this.turnId += 1;
    this.turnActive = true;
    this.turnDone = undefined;
    this.turnStartAt = Date.now();
    this.turnCancelRequested = false;
    this.turnError = undefined;
    this.spontaneous = spontaneous;
    this.streamText = '';
    this.streamThinking = '';
    this.streamUsage = undefined;
    this.turnUsage.reset();
    this.settledTools.clear();
    this.toolArgs.clear();
    this.toolProgressAt.clear();
    this.emit({ type: 'turn.started', turnId: this.turnId });
    this.emit({ type: 'session.status', status: 'running' });
    this.turnWatchdog.arm();
  }

  /** 等待回合收尾（prompt/compact 的 resolve 语义）。 */
  private waitTurnDone(): Promise<void> {
    if (!this.turnActive) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.turnDone = resolve;
    });
  }

  /** 回合以错误收尾（幂等：重复调用只生效一次）。 */
  private failTurn(error: Error): void {
    if (!this.turnActive) return;
    this.turnError = { message: error.message };
    this.finishTurn('error');
  }

  private finishTurn(stopReason: string, backgroundKind?: 'compact' | 'goal-idle' | 'task'): void {
    if (!this.turnActive) return;
    const done = this.turnDone;
    this.turnDone = undefined;
    this.turnActive = false;
    this.turnWatchdog.disarm();
    const turnId = this.turnId;
    // 上下文水位只存不参与算术；出口前同步一次（与 dsh 同口径），否则 turn.ended
    // 的 usage 缺 contextUsed/contextMax（压缩卡片算不出百分比）。
    this.turnUsage.setContext({ used: this.contextUsed || undefined, max: this.contextMax || undefined });
    const usage = this.turnUsage.finish();
    const error = this.turnError;
    this.turnError = undefined;
    if (error) {
      this.emit({
        type: 'error',
        turnId,
        source: 'provider',
        // 引擎原文放 `code`（语言无关，供自动重试分类）；`message` 按界面语言本地化。
        message: L(`Pi 引擎错误：${error.message}`, `Pi engine error: ${error.message}`),
        code: error.code ?? error.message,
        transient: error.transient,
      });
    }
    this.emit({
      type: 'turn.ended',
      turnId,
      stopReason,
      usage,
      durationMs: this.turnStartAt ? Date.now() - this.turnStartAt : undefined,
      ...(backgroundKind ? { backgroundKind } : {}),
      ...(backgroundKind === 'compact' ? {} : {}),
    });
    this.emit({ type: 'session.status', status: 'idle' });
    this.spontaneous = false;
    this.streamText = '';
    this.streamThinking = '';
    this.streamUsage = undefined;
    done?.();
    // 回合结束后同步一次上下文水位（压缩/溢出恢复会改 contextUsage）。
    void this.refreshSessionStats().catch(() => undefined);
  }

  /** 引擎侧无在途回合却自起 run（扩展 sendUserMessage / follow-up）：按后台回合
   *  承载，不丢转录（`agent_settled` 收尾时标 `background/task`）。 */
  private ensureSpontaneousTurn(): void {
    if (this.turnActive) return;
    this.startTurn(true);
    this.emit({
      type: 'system.notice',
      turnId: this.turnId,
      text: L('Pi 引擎自行开始了工作', 'Pi started work on its own'),
    });
  }

  private handleExit(error: Error): void {
    if (this.disposed) return;
    this.emit({ type: 'session.status', status: 'closed', detail: 'engine-exited' });
    if (this.turnActive) {
      this.turnError = { message: error.message, code: 'pi-process-exited', transient: true };
      this.finishTurn('error');
    }
  }

  private onWatchdogFire(min: number): void {
    if (!this.turnActive) return;
    this.emit({
      type: 'system.notice',
      turnId: this.turnId,
      text: L(
        `Pi 回合超过 ${min} 分钟无进展，已请求中断`,
        `Pi turn made no progress for ${min} minutes — requesting abort`,
      ),
    });
    void this.channel?.request({ type: 'abort' }, { timeoutMs: 30_000 }).catch(() => undefined);
  }

  private onWatchdogKill(): void {
    if (!this.turnActive) return;
    // 强杀由 SessionManager 的适配器重建路径兜底；这里只把回合如实收尾。
    this.turnError = { message: 'pi turn watchdog timeout', code: 'pi-watchdog', transient: true };
    this.finishTurn('error');
  }

  // ---------------------------------------------------------------- 事件投影

  private handleFrame(frame: PiFrame): void {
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

  private handleUiRequest(req: PiExtensionUIRequest): void {
    const requestId = req.id;
    switch (req.method) {
      case 'select':
      case 'confirm':
      case 'input':
      case 'editor': {
        this.pendingUi.set(requestId, { method: req.method, requestId, options: req.options });
        const options =
          req.method === 'confirm'
            ? [
                { optionId: 'confirm', name: L('确认', 'Confirm'), kind: 'allow_once' },
                { optionId: 'cancel', name: L('取消', 'Cancel'), kind: 'reject_once' },
              ]
            : req.method === 'select'
              ? (req.options ?? []).map((o, i) => ({ optionId: o, name: o, kind: i === 0 ? 'allow_once' : 'reject_once' }))
              : [{ optionId: 'submit', name: L('提交', 'Submit'), kind: 'allow_once' }];
        this.emit({
          type: 'permission.request',
          turnId: this.turnId,
          requestId,
          isQuestion: true,
          title: req.title ?? req.method,
          body: req.message,
          options,
          origin: 'engine',
        });
        if (this.turnActive) this.emit({ type: 'session.status', status: 'awaiting' });
        this.turnWatchdog.pause();
        return;
      }
      case 'notify': {
        this.emit({
          type: 'system.notice',
          turnId: this.turnId,
          text: req.message ?? '',
        });
        return;
      }
      case 'setStatus':
      case 'setWidget':
      case 'setTitle':
      case 'set_editor_text':
        // 终端展示面（标题/状态栏/编辑器预填）在桌面客户端没有对应落点：**不伪造**
        // 成对话内容；只留 debug 日志便于诊断扩展行为。
        log.debug('engine.pi', 'extension ui display request ignored', { method: req.method });
        return;
      default:
        compatAudit.record('pi', 'unknown-event', `extension-ui:${String((req as { method?: string }).method)}`);
    }
  }

  private handleEvent(frame: PiEventFrame): void {
    switch (frame.type) {
      case 'agent_start':
        this.ensureSpontaneousTurn();
        this.turnWatchdog.feed();
        return;
      case 'agent_end': {
        // 不是终点：自动重试 / 溢出恢复 / 压缩 / 排队输入都可能继续。
        const willRetry = frame.willRetry === true;
        if (willRetry && this.turnActive) {
          this.emit({
            type: 'system.notice',
            turnId: this.turnId,
            text: L('Pi 将自动重试本次调用', 'Pi will retry this call automatically'),
          });
        }
        this.turnWatchdog.feed();
        return;
      }
      case 'agent_settled': {
        const aborted = frame.aborted === true;
        if (!this.turnActive) return;
        const stop = this.turnCancelRequested || aborted ? 'cancelled' : this.turnError ? 'error' : this.spontaneous ? 'background' : 'end_turn';
        this.finishTurn(stop, this.spontaneous && stop === 'background' ? 'task' : undefined);
        return;
      }
      case 'turn_start':
        this.turnWatchdog.feed();
        return;
      case 'turn_end': {
        // 单次 assistant 响应收尾：工具结果若没走 tool_execution_end（异常路径），
        // 这里补齐终态卡，防卡片永久 in_progress。
        const results = frame.toolResults;
        if (Array.isArray(results)) {
          for (const r of results) this.settleToolFromResult(r);
        }
        this.turnWatchdog.feed();
        return;
      }
      case 'message_start': {
        const message = frame.message;
        if (isRecord(message) && message.role === 'assistant') {
          this.streamText = '';
          this.streamThinking = '';
          this.streamUsage = undefined;
        }
        return;
      }
      case 'message_update':
        this.handleMessageUpdate(frame);
        return;
      case 'message_end':
        this.handleMessageEnd(frame.message);
        return;
      case 'tool_execution_start':
        this.handleToolStart(frame);
        return;
      case 'tool_execution_update':
        this.handleToolUpdate(frame);
        return;
      case 'tool_execution_end':
        this.handleToolEnd(frame);
        return;
      case 'queue_update':
        this.handleQueueUpdate(frame);
        return;
      case 'thinking_level_changed': {
        const level = frame.level;
        if (typeof level === 'string') {
          this.thinkingLevel = level as PiThinkingLevel;
          this.emitThinking();
        }
        return;
      }
      case 'compaction_start': {
        const reason = typeof frame.reason === 'string' ? frame.reason : 'unknown';
        if (this.turnActive) {
          this.emit({
            type: 'system.notice',
            turnId: this.turnId,
            text: L(`Pi 正在压缩上下文（${reason}）`, `Pi is compacting context (${reason})`),
          });
          this.turnWatchdog.pause();
        }
        return;
      }
      case 'compaction_end': {
        const aborted = frame.aborted === true;
        const errorMessage = typeof frame.errorMessage === 'string' ? frame.errorMessage : undefined;
        if (errorMessage) {
          this.emit({
            type: 'error',
            turnId: this.turnId,
            source: 'provider',
            message: L(`Pi 压缩失败：${errorMessage}`, `Pi compaction failed: ${errorMessage}`),
            code: errorMessage,
          });
        } else if (aborted) {
          this.emit({
            type: 'system.notice',
            turnId: this.turnId,
            text: L('Pi 上下文压缩已中止', 'Pi compaction was aborted'),
          });
        }
        if (this.turnActive) {
          this.turnWatchdog.resume();
          this.turnWatchdog.feed();
          void this.refreshSessionStats().catch(() => undefined);
        }
        return;
      }
      case 'auto_retry_start': {
        const attempt = typeof frame.attempt === 'number' ? frame.attempt : 1;
        const maxAttempts = typeof frame.maxAttempts === 'number' ? frame.maxAttempts : attempt;
        const delayMs = typeof frame.delayMs === 'number' ? frame.delayMs : 0;
        const message = typeof frame.errorMessage === 'string' ? frame.errorMessage : 'retry';
        this.emit({
          type: 'turn.retry.scheduled',
          turnId: this.turnId,
          retryId: `pi-retry-${this.turnId}`,
          attempt,
          maxAttempts,
          delayMs,
          nextAt: Date.now() + delayMs,
          message,
        });
        this.turnWatchdog.pause();
        return;
      }
      case 'auto_retry_end': {
        const success = frame.success === true;
        const attempt = typeof frame.attempt === 'number' ? frame.attempt : 1;
        if (success) {
          this.emit({ type: 'turn.retry.recovered', turnId: this.turnId, retryId: `pi-retry-${this.turnId}`, attempts: attempt });
        } else {
          const finalError = typeof frame.finalError === 'string' ? frame.finalError : undefined;
          this.emit({
            type: 'turn.retry.exhausted',
            turnId: this.turnId,
            retryId: `pi-retry-${this.turnId}`,
            attempts: attempt,
            message: finalError,
          });
        }
        this.turnWatchdog.resume();
        this.turnWatchdog.feed();
        return;
      }
      case 'summarization_retry_scheduled':
      case 'summarization_retry_attempt_start':
      case 'summarization_retry_finished':
        this.turnWatchdog.feed();
        return;
      case 'entry_appended':
      case 'session_info_changed':
      case 'bash_execution_update':
        // 扩展自定义条目 / 会话名 / RPC bash 输出：本端无对应落点（不是对话内容）。
        return;
      case 'extension_error': {
        const detail = typeof frame.error === 'string' ? frame.error : 'extension error';
        const ext = typeof frame.extensionPath === 'string' ? frame.extensionPath : undefined;
        compatAudit.record('pi', 'unknown-event', `extension-error:${frame.event ?? 'unknown'}`, detail);
        this.emit({
          type: 'system.notice',
          turnId: this.turnId,
          text: L(`Pi 扩展报错（${ext ?? 'unknown'}）：${detail}`, `Pi extension error (${ext ?? 'unknown'}): ${detail}`),
        });
        return;
      }
      default:
        compatAudit.record('pi', 'unknown-event', `event:${frame.type}`);
    }
  }

  private handleMessageUpdate(frame: PiEventFrame): void {
    const usage = frame.usage as PiUsage | undefined;
    const buckets = piUsageBuckets(usage);
    if (buckets) {
      const breakdown = bucketsToBreakdown(buckets);
      const delta = this.streamUsage ? diffBreakdown(breakdown, this.streamUsage) : breakdown;
      this.streamUsage = breakdown;
      if (delta.inputTokens || delta.outputTokens) {
        this.turnUsage.addInFlight(delta, { model: this.modelSlug || undefined });
      }
    }
    const event = frame.assistantMessageEvent;
    if (!isRecord(event)) return;
    const type = event.type;
    if (type === 'text_delta' && typeof event.delta === 'string' && event.delta) {
      this.streamText += event.delta;
      this.emit({ type: 'text.delta', turnId: this.turnId, text: event.delta });
      this.turnWatchdog.feed();
      return;
    }
    if (type === 'thinking_delta' && typeof event.delta === 'string' && event.delta) {
      this.streamThinking += event.delta;
      this.emit({ type: 'thinking.delta', turnId: this.turnId, text: event.delta });
      this.turnWatchdog.feed();
      return;
    }
    if (type === 'text_end' && typeof event.content === 'string') {
      this.repairStream('text', event.content);
      return;
    }
    if (type === 'thinking_end' && typeof event.content === 'string') {
      this.repairStream('thinking', event.content);
      return;
    }
    if (type === 'error') {
      // provider 流错误：真正的收尾仍由 message_end/agent_settled 决定（可能重试）。
      this.turnWatchdog.feed();
    }
  }

  /** 权威全文到达时补发缺口（漏收 delta / 顺序错乱时的自愈；只发后缀，不重发全文）。 */
  private repairStream(kind: 'text' | 'thinking', authoritative: string): void {
    const seen = kind === 'text' ? this.streamText : this.streamThinking;
    if (authoritative === seen) return;
    if (!authoritative.startsWith(seen)) {
      // 对不上前缀：不猜（乱序拼接会产出错字）；以权威全文为准，只补「权威比已见长」的尾巴。
      if (authoritative.length > seen.length) {
        const tail = authoritative.slice(seen.length);
        if (kind === 'text') this.streamText = authoritative;
        else this.streamThinking = authoritative;
        this.emit({ type: kind === 'text' ? 'text.delta' : 'thinking.delta', turnId: this.turnId, text: tail });
      } else {
        compatAudit.record('pi', 'protocol-mismatch', `${kind}-end-not-prefix`, { seen: seen.length, authoritative: authoritative.length });
      }
      return;
    }
    const tail = authoritative.slice(seen.length);
    if (!tail) return;
    if (kind === 'text') this.streamText = authoritative;
    else this.streamThinking = authoritative;
    this.emit({ type: kind === 'text' ? 'text.delta' : 'thinking.delta', turnId: this.turnId, text: tail });
  }

  private handleMessageEnd(message: unknown): void {
    if (!isRecord(message)) return;
    const role = message.role;
    if (role === 'user') {
      this.handleUserMessage(message);
      return;
    }
    if (role !== 'assistant') return;
    const usage = message.usage as PiUsage | undefined;
    const buckets = piUsageBuckets(usage);
    const breakdown = buckets ? bucketsToBreakdown(buckets) : undefined;
    const hasUsage = !!buckets && !!breakdown && (breakdown.inputTokens > 0 || breakdown.outputTokens > 0);
    const messageModel = this.messageModelSlug(message);
    if (hasUsage && breakdown) {
      this.turnUsage.add(breakdown, { calls: 1, model: messageModel });
      this.turnUsage.clearInFlight();
      this.streamUsage = undefined;
      const totals = piUsageTotals(usage);
      if (totals) this.contextUsed = totals.total;
      const cost = piUsageCost(usage);
      if (cost !== undefined) this.sessionCostUsd += cost;
      this.emit({
        type: 'usage.update',
        used: this.contextUsed,
        size: this.contextMax,
        ...(this.sessionCostUsd > 0 ? { costUsd: this.sessionCostUsd } : {}),
      });
    }
    // 权威全文补缺口（delta-only wire 可能丢帧）。
    const text = piAssistantText(message);
    const thinking = piAssistantThinking(message);
    if (text) this.repairStream('text', text);
    if (thinking) this.repairStream('thinking', thinking);
    // 工具调用块若没走 tool_execution_start（异常/无执行），也补一张卡（终态未知）。
    for (const call of piToolCalls(message)) {
      if (this.toolArgs.has(call.id)) continue;
      this.emitToolStart(call.id, call.name, call.args);
    }
    const stopReason = typeof message.stopReason === 'string' ? message.stopReason : undefined;
    if (stopReason === 'error') {
      const detail = typeof message.errorMessage === 'string' && message.errorMessage ? message.errorMessage : 'provider error';
      this.turnError = { message: detail, code: typeof message.rawStopReason === 'string' ? message.rawStopReason : undefined };
    } else if (stopReason === 'aborted') {
      this.turnCancelRequested = true;
    }
  }

  private messageModelSlug(message: Record<string, unknown>): string | undefined {
    const provider = typeof message.provider === 'string' ? message.provider : undefined;
    const model = typeof message.model === 'string' ? message.model : undefined;
    if (provider && model) return `${provider}/${model}`;
    return this.modelSlug || undefined;
  }

  /** 被消费的 steer 会以用户消息进入会话（Pi 没有按 id 的确认事件）：
   *  按文本匹配已受理台账 → 发 `steer.confirmed`（延迟回显，与官方客户端同观感）。 */
  private handleUserMessage(message: Record<string, unknown>): void {
    if (this.pendingSteer.size === 0) return;
    const text = piAssistantText(message).trim();
    if (!text) return;
    for (const [key, entry] of this.pendingSteer) {
      if (text === entry.text.trim() || text.startsWith(entry.text.trim())) {
        this.pendingSteer.delete(key);
        this.emit({ type: 'steer.confirmed', turnId: this.turnId, messageId: entry.messageId });
        return;
      }
    }
  }

  /** `queue_update` 是**当前队列全量**：已不在 steering 队列里的条目要么被消费
   *  （用户消息路径确认），要么被引擎丢弃（如 abort 后 clear_queue）—— 后者发
   *  `steer.cancelled{reason:'engine'}` 让渲染层把队列项还原为普通排队项。 */
  private handleQueueUpdate(frame: PiEventFrame): void {
    if (this.pendingSteer.size === 0) return;
    const steering = Array.isArray(frame.steering) ? frame.steering.filter((s): s is string => typeof s === 'string') : [];
    for (const [key, entry] of this.pendingSteer) {
      if (!steering.some((s) => s.trim() === entry.text.trim())) {
        this.pendingSteer.delete(key);
        this.emit({ type: 'steer.cancelled', messageId: entry.messageId, reason: 'engine' });
      }
    }
  }

  // ---------------------------------------------------------------- 工具卡

  private handleToolStart(frame: PiEventFrame): void {
    const id = typeof frame.toolCallId === 'string' ? frame.toolCallId : '';
    const name = typeof frame.toolName === 'string' ? frame.toolName : '';
    if (!id || !name) return;
    const args = isRecord(frame.args) ? frame.args : {};
    this.emitToolStart(id, name, args);
    this.turnWatchdog.holdTool(id);
  }

  private emitToolStart(id: string, name: string, args: Record<string, unknown>): void {
    this.toolArgs.set(id, args);
    const kind = piToolKind(name);
    const card = buildToolCard(
      {
        turnId: this.turnId,
        toolCallId: id,
        toolName: name,
        title: piToolTitle(name, args),
        toolKind: kind,
        status: 'in_progress',
        locations: piToolLocations(args),
        content: this.toolStartContent(kind, args),
      },
      { cwd: this.opts.cwd, settled: this.settledTools },
    );
    if (card) this.emit(card);
  }

  private toolStartContent(kind: string, args: Record<string, unknown>): Parameters<typeof buildToolCard>[0]['content'] {
    if (kind === 'execute') {
      const command = typeof args.command === 'string' ? args.command : undefined;
      return command ? { command } : undefined;
    }
    if (kind === 'edit') {
      const diff = piToolDiff(args);
      const written = piToolWriteContent(args);
      const path = typeof args.path === 'string' ? args.path : undefined;
      if (diff && path) return { diff: { path, oldText: diff.oldText, newText: diff.newText } };
      if (written !== undefined && path) return { diff: { path, newText: written } };
    }
    return undefined;
  }

  private handleToolUpdate(frame: PiEventFrame): void {
    const id = typeof frame.toolCallId === 'string' ? frame.toolCallId : '';
    if (!id) return;
    const now = Date.now();
    const last = this.toolProgressAt.get(id) ?? 0;
    if (now - last < TOOL_PROGRESS_MIN_INTERVAL_MS) return;
    this.toolProgressAt.set(id, now);
    const text = piToolResultText(frame.partialResult);
    if (!text) return;
    const name = typeof frame.toolName === 'string' ? frame.toolName : '';
    const card = buildToolCard(
      {
        turnId: this.turnId,
        toolCallId: id,
        toolName: name || undefined,
        toolKind: piToolKind(name),
        status: 'in_progress',
        content: { text: text.length > TOOL_PROGRESS_CHARS ? text.slice(0, TOOL_PROGRESS_CHARS) : text },
      },
      { cwd: this.opts.cwd, settled: this.settledTools },
    );
    if (card) this.emit(card);
    this.turnWatchdog.feed();
  }

  private handleToolEnd(frame: PiEventFrame): void {
    const id = typeof frame.toolCallId === 'string' ? frame.toolCallId : '';
    if (!id) return;
    this.turnWatchdog.releaseTool(id);
    this.toolProgressAt.delete(id);
    const name = typeof frame.toolName === 'string' ? frame.toolName : '';
    const isError = frame.isError === true;
    const text = piToolResultText(frame.result);
    const card = buildToolCard(
      {
        turnId: this.turnId,
        toolCallId: id,
        toolName: name || undefined,
        toolKind: piToolKind(name),
        status: piToolStatus(isError),
        content: text ? { text } : undefined,
      },
      { cwd: this.opts.cwd, settled: this.settledTools },
    );
    if (card) this.emit(card);
    this.turnWatchdog.feed();
  }

  private settleToolFromResult(result: unknown): void {
    if (!isRecord(result)) return;
    const id = typeof result.toolCallId === 'string' ? result.toolCallId : '';
    if (!id) return;
    this.turnWatchdog.releaseTool(id);
    const name = typeof result.toolName === 'string' ? result.toolName : '';
    const text = piToolResultText(result);
    const card = buildToolCard(
      {
        turnId: this.turnId,
        toolCallId: id,
        toolName: name || undefined,
        toolKind: piToolKind(name),
        status: piToolStatus(result.isError === true),
        content: text ? { text } : undefined,
      },
      { cwd: this.opts.cwd, settled: this.settledTools },
    );
    if (card) this.emit(card);
  }

  // ---------------------------------------------------------------- 附件

  /** 图片内联（Pi `ImageContent`：`{type:'image', data, mimeType}`）。
   *  非白名单格式 / 读盘失败不丢信息 —— 退化为路径引用文本（见 attachmentNotes）。 */
  private collectImages(attachments?: string[]): { blocks: Array<{ type: 'image'; data: string; mimeType: string }>; count: number } {
    const blocks: Array<{ type: 'image'; data: string; mimeType: string }> = [];
    for (const path of attachments ?? []) {
      const img = readInlineImageCapped(path);
      if (img) blocks.push({ type: 'image', data: img.data, mimeType: img.mediaType });
    }
    return { blocks, count: blocks.length };
  }

  /** 未内联的附件以路径告知模型（Pi 的 read 工具能读绝对路径；不静默丢附件）。 */
  private attachmentNotes(attachments: string[] | undefined, inlined: number): string | undefined {
    const list = attachments ?? [];
    if (list.length === 0) return undefined;
    if (list.length === inlined) return undefined;
    const leftover = list.slice(inlined);
    return L(
      `附件（未内联，可用 read 工具读取）：\n${leftover.map((p) => `- ${p}`).join('\n')}`,
      `Attachments (not inlined; readable with the read tool):\n${leftover.map((p) => `- ${p}`).join('\n')}`,
    );
  }

  // ---------------------------------------------------------------- 事件辅助

  private emitModes(): void {
    this.emit({ type: 'modes.update', current: this.mode, available: ['default', 'auto', 'yolo'], planMode: this.planMode });
  }

  private emitThinking(): void {
    this.emit({
      type: 'thinking.update',
      current: this.thinkingLevel,
      available: [...this.thinkingLevels],
      ...(this.modelSlug ? { model: this.modelSlug } : {}),
    });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `prompt` 响应的 `data.disposition`（1.4.0：`started` / `queued` / `handled`）。 */
function piPromptDisposition(data: unknown): 'started' | 'queued' | 'handled' | undefined {
  if (!isRecord(data)) return undefined;
  const d = data.disposition;
  return d === 'started' || d === 'queued' || d === 'handled' ? d : undefined;
}
