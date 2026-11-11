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
import { log } from '../../log/logger';
import { compatAudit } from '../compatAudit';
import type { EngineAdapter, EngineEventSink, InFlightUsageSnapshot } from '../EngineAdapter';
import { readCommandBody, skillReadInstruction, substituteArgs } from '../../slash/slashService';
import { buildToolCard, SettledTools } from '../toolCard';
import { ToolCardRegistry, type ToolCardPatch } from '../lifecycle/toolCardRegistry';
import {
  QuestionRegistry,
  type QuestionSettleReason,
} from '../lifecycle/questionRegistry';
import { TurnUsageAccumulator, bucketsToBreakdown, diffBreakdown } from '../turnUsage';
import { TurnWatchdog } from '../turnWatchdog';
import { readInlineImageCapped } from '../imageCap';
import { rememberPiCatalog, setPiCatalogAuthority } from './piCatalog';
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
  /** 解析后的 CLI 实际入口（目录缓存/探针共用身份键）。 */
  private cliIdentity = '';
  private thinkingLevel: PiThinkingLevel = 'off';
  private thinkingLevels: PiThinkingLevel[] = ['off'];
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
  /** 主工具卡状态机（内核件 `lifecycle/toolCardRegistry`）：开卡 upsert、终态只能 settle。
   *  pi 的终态帧是**补丁语义**（只带 status + 结果正文），开卡结构由渲染层折叠保活；
   *  registry 在这里保证「终态之后迟到的开卡/进度帧」不会把状态打回进行中，并为后续
   *  迁移保留结构合并能力（事件帧形状不变，expected 不变）。 */
  private readonly toolCards = new ToolCardRegistry();
  private readonly toolProgressAt = new Map<string, number>();
  private streamText = '';
  private streamThinking = '';
  private streamUsage: ReturnType<typeof bucketsToBreakdown> | undefined;
  private readonly pendingUi = new Map<string, PiPendingUi>();
  /** 提问卡状态机（内核件 `lifecycle/questionRegistry`）：开卡 / 作答 / 收卡唯一真源。
   *  pi 的扩展 UI 是**单对话框**，应答同步回写引擎、没有「按账重建整卡」的出口，
   *  故事件帧形状不变；registry 保证终态出口不擦答案、迟到作答幂等丢弃。 */
  private readonly questions = new QuestionRegistry();
  private readonly turnWatchdog: TurnWatchdog;
  /** 本回合是否已提示过「正文对不上」（一次/回合，防刷屏）。 */
  private streamRepairNoticed = false;
  /** 自动重试的「延迟期暂停」定时器：官方 `auto_retry_end` 只在重试**结束**后到达，
   *  只靠它恢复会让真正的重试 attempt 全程无超时保护 —— 故按 `auto_retry_start.delayMs`
   *  定时恢复（见 handleEvent）。 */
  private retryResumeTimer: ReturnType<typeof setTimeout> | undefined;
  /** 摘要/压缩重试的已提示指纹（同一 attempt+原因只提示一次，防刷屏）。 */
  private readonly summarizationRetrySeen = new Set<string>();
  /** 看门狗暂停的**原因集合**（UI / retry / compaction）。任一原因存在就不得 resume，
   *  最后一个原因结束才恢复 —— 三个来源互相独立，不能互相覆盖（R2 审查：compaction_end
   *  或 auto_retry_end 会在用户仍在作答时提前恢复超时强杀）。 */
  private readonly pauseReasons = new Set<'ui' | 'retry' | 'compaction'>();
  /** 首次命令目录拉取的落地信号（契约 203；失败也 resolve，消费方自带上限）。 */
  readonly commandsReady: Promise<void>;
  private markCommandsReady: (() => void) | undefined;
  /** 无原生撤回通道（`clear_queue` 是整队清空，不能按 id 撤单条）。 */
  private readonly modelSlugOf = (model: PiModel | undefined): string => piModelSlug(model);

  constructor(opts: PiAdapterOptions, emit: EngineEventSink) {
    this.opts = opts;
    this.emit = emit;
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
    this.toolCards.clear();
    this.emit({ type: 'session.status', status: 'starting' });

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
      this.emit({ type: 'session.meta', patch: { resumeDowngraded: true } });
      if (!this.opts.quietResumeFallback) {
        this.emit({
          type: 'error',
          source: 'engine',
          message: L(
            'Pi 分叉源会话文件不存在，已新建分支会话（历史上下文不在引擎侧）',
            'The Pi fork source session file is missing; started a fresh branch session (history context is not engine-side)',
          ),
          code: 'pi-fork-source-missing',
        });
      }
    }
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
    // 引擎权威初始档（`get_state.thinkingLevel`）：本地先对齐，避免「RPC 被拒后
    // 投影成 off」这类假值（拒绝只保留此前的权威档，不保留硬编码初值）。
    if (typeof state.thinkingLevel === 'string') {
      this.thinkingLevel = clampPiThinkingLevel(this.model, state.thinkingLevel);
    }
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
    const noteText = this.attachmentNotes(attachments, images.inlined);
    const message = noteText ? `${text}\n\n${noteText}` : text;
    this.startTurn(false);
    let response;
    try {
      response = await channel.request({ type: 'prompt', message, ...(images.blocks.length ? { images: images.blocks } : {}) }, { timeoutMs: PI_NO_TIMEOUT });
    } catch (err) {
      // 进程在受理前退出 / 传输层失败：消息可能已送达也可能没有。回合如实收尾
      // （error），但**向上抛**：SessionManager 据此保留一次性 contextSeed（与其它
      // 引擎同口径），用户重试时历史不丢。
      const error = err instanceof Error ? err : new Error(String(err));
      this.turnError = { message: error.message, code: 'pi-prompt-transport-failed', transient: true };
      this.finishTurn('error');
      await this.waitTurnDone();
      throw error;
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
      const res = await channel.request({ type: 'abort' }, { timeoutMs: 60_000 });
      if (!res.success) {
        // 引擎明确拒绝中止：**不能假装停了**。如实报错并终止进程（停止是用户
        // 的硬意图；继续跑且无 UI 信号比杀进程更糟）。
        compatAudit.record('pi', 'rejected-method', 'abort rejected', res.error);
        this.emit({
          type: 'error',
          turnId: this.turnId,
          source: 'engine',
          message: L(`Pi 拒绝了中止请求（${res.error ?? 'unknown'}），已终止引擎进程`, `Pi rejected the abort (${res.error ?? 'unknown'}); the engine process was terminated`),
          code: 'pi-abort-rejected',
        });
        this.finishTurn('cancelled');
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
      this.questions.answer(requestId, {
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
    this.emit({ type: 'permission.resolved', requestId, optionId, note: noteHasText ? rawNote : undefined });
    if (this.pendingUi.size === 0) this.resumeWatchdog('ui');
    if (this.turnActive) {
      this.emit({ type: 'session.status', status: 'running' });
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

  /** 本适配器的会话锚点跟随实际进程（fork 失败且无法回源时的唯一诚实出口）。 */
  private adoptSession(path: string): void {
    this.sessionFile = path;
    this.engineSessionId = path;
    this.emit({ type: 'session.meta', patch: { engineSessionId: path } });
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
      }
      // **上下文水位取 `estimatedTokensAfter`，不取 summarization 调用的 usage.totalTokens**。
      // 2026-10-26 真实 Pi 1.4 探针实证：estimatedTokensAfter:1492 / usage.totalTokens:1824
      // 是两回事 —— 后者是压缩这次模型调用自身的 token 量，不是压缩后的上下文占用；
      // 旧实现拿它当 contextUsed 会让占用环/压缩卡显示错误水位。压缩后
      // `get_session_stats.contextUsage.tokens` 为 null（refresh 不能自愈），故这里
      // 必须用回执里的权威值；旧版缺该字段时**不伪造**，保留原水位（显式未知）。
      const estimated = data?.estimatedTokensAfter;
      if (typeof estimated === 'number' && Number.isFinite(estimated) && estimated >= 0) {
        this.contextUsed = estimated;
      }
      await this.refreshSessionStats().catch(() => undefined);
      this.finishTurn('background', 'compact');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // 小会话无可压缩内容：官方精确错误 → **中性 noop**，不落红色错误卡、不冒认
      // 压缩成功。回合按正常 background/compact 收尾（无压缩成功卡/指标），调用方
      // 收到中性文案并降级为 info toast（renderer `isCompactTooSmallMessage`）。
      if (isPiCompactTooSmallError(message)) {
        this.finishTurn('background', 'compact');
        await this.waitTurnDone();
        throw new Error(L(COMPACT_TOO_SMALL_ZH, COMPACT_TOO_SMALL_EN));
      }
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
    this.toolCards.clear();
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
      // 引擎明确拒绝：留痕 + 用户可见（不把「发出去」当「已生效」）；不更新本地档。
      compatAudit.record('pi', 'rejected-method', 'set_thinking_level rejected', res.error);
      this.emit({
        type: 'system.notice',
        turnId: this.turnId,
        text: L(
          `Pi 思考档未生效（${level}：${res.error ?? 'rejected'}），沿用引擎当前档`,
          `Pi thinking level was not applied (${level}: ${res.error ?? 'rejected'}); the engine keeps its current level`,
        ),
      });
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
    this.streamRepairNoticed = false;
    this.summarizationRetrySeen.clear();
    this.settledTools.clear();
    this.toolCards.clear();
    // 新回合起点自愈：上一代/上一回合若留下挂起 UI 或暂停原因，先结算清空
    //（上一代属于被放弃的回合 → cancel，不是本轮 turn-end）。
    this.settlePendingUi('cancel');
    this.clearPauseReasons();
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
    this.clearRetryTimer();
    // 回合收尾（含 abort）：官方不发取消帧 → 本地逐条结算 UI 卡并清暂停原因，
    // 否则幽灵 pending 会让后续每个回合的看门狗永久暂停。
    this.settlePendingUi();
    this.clearPauseReasons();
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
    // 强杀**必须真的终止旧进程**：只把回合标 error 会让旧进程继续输出，迟到帧
    // 污染后续回合（SessionManager 的适配器重建不是必然路径）。terminate 会：
    // ① 立即停收新帧（disposed）；② kill 整棵进程树；③ 发 closed/engine-exited，
    // 让 SessionManager 丢弃死适配器、下次 prompt 走 resume 重建。
    this.turnError = { message: 'pi turn watchdog timeout', code: 'pi-watchdog', transient: true };
    this.finishTurn('error');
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
      this.emit({ type: 'session.status', status: 'closed', detail: 'engine-exited' });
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
      this.emit({ type: 'permission.resolved', requestId });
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

  private handleUiRequest(req: PiExtensionUIRequest): void {
    const requestId = req.id;
    switch (req.method) {
      case 'select':
      case 'confirm':
      case 'input':
      case 'editor': {
        // 同一 id 重发（扩展 upsert）时先撤旧计时器：否则旧 timeout 会把**新卡**
        // 当自己的到期结算掉（卡消失却仍有 resolved），并让新计时器成为幽灵。
        const prior = this.pendingUi.get(requestId);
        if (prior?.timer) clearTimeout(prior.timer);
        const pending: PiPendingUi = { method: req.method, requestId, options: req.options };
        this.pendingUi.set(requestId, pending);
        // 官方语义（rpc-extension-ui.md）：带 timeout 的 dialog 到期由**引擎**以默认值
        // resolve，不发任何取消帧。本端必须同步结算，否则卡片与 pause 永久悬挂。
        if (typeof req.timeout === 'number' && req.timeout > 0) {
          pending.timer = setTimeout(() => {
            pending.timer = undefined;
            if (!this.pendingUi.has(requestId)) return;
            this.pendingUi.delete(requestId);
            // 本地结算：卡片落「已跳过」（引擎侧已按默认值继续）。
            this.questions.settle(requestId, 'skipped');
            this.emit({ type: 'permission.resolved', requestId });
            if (this.pendingUi.size === 0) this.resumeWatchdog('ui');
            if (this.turnActive) {
              this.emit({ type: 'session.status', status: 'running' });
              this.turnWatchdog.feed();
            }
          }, req.timeout);
          pending.timer.unref?.();
        }
        const options =
          req.method === 'confirm'
            ? [
                { optionId: 'confirm', name: L('确认', 'Confirm'), kind: 'allow_once' },
                { optionId: 'cancel', name: L('取消', 'Cancel'), kind: 'reject_once' },
              ]
            : req.method === 'select'
              ? (req.options ?? []).map((o, i) => ({ optionId: o, name: o, kind: i === 0 ? 'allow_once' : 'reject_once' }))
              : // input/editor 没有预设选项：合成「提交」按钮会在空输入时把字面量
                // "submit" 回喂引擎。作答只走自由文本（note/prefill）。
                [];
        // 开卡单一真源：同一 pending 卡重发是幂等 upsert（不重置已落账作答）。
        this.questions.open(requestId, {
          options,
          turnId: this.turnId,
          ...(req.title ? { header: req.title } : {}),
        });
        this.emit({
          type: 'permission.request',
          turnId: this.turnId,
          requestId,
          isQuestion: true,
          title: req.title ?? req.method,
          body: req.message,
          // 原生形态不丢：`input` 的占位提示与 `editor` 的预填正文随卡下行
          //（渲染层提问卡的输入行据此显示/预填；缺省用客户端默认）。
          ...(req.placeholder ? { placeholder: req.placeholder } : {}),
          ...(req.prefill ? { prefill: req.prefill } : {}),
          options,
          origin: 'engine',
        });
        if (this.turnActive) this.emit({ type: 'session.status', status: 'awaiting' });
        this.pauseWatchdog('ui');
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
        this.clearRetryTimer();
        if (!this.turnActive) return;
        const stop = this.turnCancelRequested || aborted ? 'cancelled' : this.turnError ? 'error' : this.spontaneous ? 'background' : 'end_turn';
        this.finishTurn(stop, this.spontaneous && stop === 'background' ? 'task' : undefined);
        return;
      }
      case 'turn_start':
        // 重试 attempt 真正开始：只解除 retry 原因（UI/compaction 仍暂停）。
        this.resumeWatchdog('retry');
        this.turnWatchdog.feed();
        return;
      case 'turn_end': {
        // 迟到帧隔离：回合已收尾后到达的 toolResults 不得再 emit 工具卡。
        if (!this.turnActive) return;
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
        // 重试后的新响应开始 = 有真实进展：只解除 retry 原因（UI/compaction 仍暂停）。
        this.resumeWatchdog('retry');
        this.turnWatchdog.feed();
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
          this.pauseWatchdog('compaction');
        }
        return;
      }
      case 'compaction_end': {
        const aborted = frame.aborted === true;
        const errorMessage = typeof frame.errorMessage === 'string' ? frame.errorMessage : undefined;
        if (errorMessage) {
          // 自动压缩失败但引擎还会重试（willRetry）：先给可见进展提示，**不**发红错卡
          // （重试成功不会撤回已发出的 error）。只有最终失败才 emit error。
          if (frame.willRetry === true) {
            this.emit({
              type: 'system.notice',
              turnId: this.turnId,
              text: L(`Pi 压缩失败，将自动重试：${errorMessage}`, `Pi compaction failed and will retry: ${errorMessage}`),
            });
          } else {
            this.emit({
              type: 'error',
              turnId: this.turnId,
              source: 'provider',
              message: L(`Pi 压缩失败：${errorMessage}`, `Pi compaction failed: ${errorMessage}`),
              code: errorMessage,
            });
          }
        } else if (aborted) {
          this.emit({
            type: 'system.notice',
            turnId: this.turnId,
            text: L('Pi 上下文压缩已中止', 'Pi compaction was aborted'),
          });
        }
        this.resumeWatchdog('compaction');
        if (this.turnActive) {
          // 自动压缩（threshold/overflow）的摘要调用也烧 token：`result.usage` 必须
          // 入本回合账（manual 压缩走 compact() 自己的回合与响应 usage，跳过防双计）。
          const reason = typeof frame.reason === 'string' ? frame.reason : 'unknown';
          const result = isRecord(frame.result) ? frame.result : undefined;
          const usage = result?.usage as PiUsage | undefined;
          if (reason !== 'manual' && usage) {
            const buckets = piUsageBuckets(usage);
            if (buckets) {
              this.turnUsage.add(bucketsToBreakdown(buckets), { calls: 1, model: this.modelSlug || undefined });
              const totals = piUsageTotals(usage);
              if (totals) {
                // 用量计入本回合正确；**上下文水位**必须取 `estimatedTokensAfter`，
                // 不是 summarization 调用的 `usage.totalTokens`（后者是生成摘要消耗的 token，
                // 不等于压缩后的上下文占用；M7 Finding 1 / M11 defect 实证）。
                // estimatedTokensAfter 未就绪时保留原水位不伪造。
                const estimated = result?.estimatedTokensAfter;
                if (typeof estimated === 'number' && Number.isFinite(estimated) && estimated >= 0) {
                  this.contextUsed = estimated;
                }
              }
              const cost = piUsageCost(usage);
              if (cost !== undefined) this.sessionCostUsd += cost;
            }
          }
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
        // 只暂停**重试延迟窗**：官方 `auto_retry_end` 在重试真正跑完（成功/失败）
        // 后才到，若一直 pause，重试 attempt 卡死时永远等不到超时保护。
        this.clearRetryTimer();
        this.pauseWatchdog('retry');
        this.retryResumeTimer = setTimeout(() => {
          this.retryResumeTimer = undefined;
          if (this.disposed || !this.turnActive) return;
          this.resumeWatchdog('retry');
          this.turnWatchdog.feed();
        }, Math.max(0, delayMs) + 250);
        this.retryResumeTimer.unref?.();
        return;
      }
      case 'auto_retry_end': {
        const success = frame.success === true;
        const attempt = typeof frame.attempt === 'number' ? frame.attempt : 1;
        this.clearRetryTimer();
        if (success) {
          // 重试成功 = 之前的失败已被恢复：清掉「最终错误」，否则回合仍按 error 收尾
          // 且会把 529 的 error 事件发出去（用户看到「重试成功但红卡」）。
          this.turnError = undefined;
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
        this.resumeWatchdog('retry');
        this.turnWatchdog.feed();
        return;
      }
      case 'summarization_retry_scheduled': {
        // 契约 425：引擎内部自动重试必须有**用户可见**信号（第 n/m 次 + 原因），
        // 且同一 attempt 只提示一次（重试帧可能重复/密集到达）。
        const attempt = typeof frame.attempt === 'number' ? frame.attempt : 1;
        const maxAttempts = typeof frame.maxAttempts === 'number' ? frame.maxAttempts : attempt;
        const delayMs = typeof frame.delayMs === 'number' ? frame.delayMs : 0;
        // 官方 `summarization_retry_scheduled` 只有 attempt/maxAttempts/delayMs/errorMessage
        // （source/reason 在 `summarization_retry_attempt_start` 才出现）——文案不写 source，
        // 避免把 branchSummary 误标成「上下文压缩」。
        const message = typeof frame.errorMessage === 'string' ? frame.errorMessage : 'retry';
        const key = `${attempt}|${message}`;
        if (!this.summarizationRetrySeen.has(key)) {
          this.summarizationRetrySeen.add(key);
          this.emit({
            type: 'system.notice',
            turnId: this.turnId,
            text: L(
              `Pi 摘要重试 ${attempt}/${maxAttempts}：${message}（${Math.round(delayMs / 1000)}s 后）`,
              `Pi summarization retry ${attempt}/${maxAttempts}: ${message} (in ${Math.round(delayMs / 1000)}s)`,
            ),
          });
        }
        this.turnWatchdog.feed();
        return;
      }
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
    // 迟到帧隔离：回合已收尾（含看门狗强杀后的旧代帧）不得再写正文/用量。
    if (!this.turnActive) return;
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
    if (authoritative === seen) return;
    if (!authoritative.startsWith(seen)) {
      compatAudit.record('pi', 'protocol-mismatch', `${kind}-end-not-prefix`, {
        seen: seen.length,
        authoritative: authoritative.length,
      });
      if (!this.streamRepairNoticed) {
        this.streamRepairNoticed = true;
        this.emit({
          type: 'system.notice',
          turnId: this.turnId,
          text: L(
            'Pi 返回的正文与已显示内容不一致，已保留已显示内容（不拼接错字）',
            'Pi returned text that does not match what was shown; keeping the displayed text (no fabricated splice)',
          ),
        });
      }
      if (kind === 'text') this.streamText = authoritative;
      else this.streamThinking = authoritative;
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
    // 迟到帧隔离：回合已结束（或适配器已换代）后到达的 message_end 不得再记账。
    if (!this.turnActive) return;
    const role = message.role;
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
    } else {
      // 成功（或中止）的响应**取代**之前的失败：自动重试成功后不得再按原错误收尾。
      this.turnError = undefined;
      if (stopReason === 'aborted') this.turnCancelRequested = true;
    }
  }

  private messageModelSlug(message: Record<string, unknown>): string | undefined {
    const provider = typeof message.provider === 'string' ? message.provider : undefined;
    const model = typeof message.model === 'string' ? message.model : undefined;
    if (provider && model) return `${provider}/${model}`;
    return this.modelSlug || undefined;
  }

  /** `queue_update` 只作活性信号（真正的消费确认在 Pi 侧没有 per-message 信号，
   *  见 `steer()` 的说明）。**不做文本匹配**：官方在 `message_start` 前就移出队列，
   *  按文本推断会把「已消费」误判成「被丢弃」。 */
  private handleQueueUpdate(_frame: PiEventFrame): void {
    this.turnWatchdog.feed();
  }

  // ---------------------------------------------------------------- 工具卡

  private handleToolStart(frame: PiEventFrame): void {
    if (!this.turnActive) return;
    const id = typeof frame.toolCallId === 'string' ? frame.toolCallId : '';
    const name = typeof frame.toolName === 'string' ? frame.toolName : '';
    if (!id || !name) return;
    const args = isRecord(frame.args) ? frame.args : {};
    // 读取 parentToolCallId（codemode/deferred 嵌套调用）——官方 TUI 跳过嵌套事件
    const parentId = typeof frame.parentToolCallId === 'string' && frame.parentToolCallId.length > 0 
      ? frame.parentToolCallId 
      : undefined;
    this.emitToolStart(id, name, args, parentId);
    this.turnWatchdog.holdTool(id);
  }

  private emitToolStart(id: string, name: string, args: Record<string, unknown>, parentToolCallId?: string): void {
    this.toolArgs.set(id, args);
    const kind = piToolKind(name);
    const existing = this.toolCards.get(id);
    this.toolCards.upsert(id, existing?.turnId ?? this.turnId, {
      toolName: name,
      title: piToolTitle(name, args),
      toolKind: kind,
      status: 'in_progress',
      locations: piToolLocations(args),
      ...(this.toolStartContent(kind, args) === undefined
        ? {}
        : { content: this.toolStartContent(kind, args) }),
    });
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
        ...(parentToolCallId ? { parentToolCallId } : {}),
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
    if (!this.turnActive) return;
    const id = typeof frame.toolCallId === 'string' ? frame.toolCallId : '';
    if (!id) return;
    const now = Date.now();
    const last = this.toolProgressAt.get(id) ?? 0;
    if (now - last < TOOL_PROGRESS_MIN_INTERVAL_MS) return;
    this.toolProgressAt.set(id, now);
    const text = piToolResultText(frame.partialResult);
    if (!text) return;
    const name = typeof frame.toolName === 'string' ? frame.toolName : '';
    const existing = this.toolCards.get(id);
    this.toolCards.upsert(id, existing?.turnId ?? this.turnId, { content: { text } });
    const card = buildToolCard(
      {
        turnId: this.turnId,
        toolCallId: id,
        toolName: name || undefined,
        toolKind: piToolKind(name),
        status: 'in_progress',
        // 数据层不截断（契约 225）：工具进度正文原样下发，收缩交给渲染层折叠/滚动。
        content: { text },
      },
      { cwd: this.opts.cwd, settled: this.settledTools },
    );
    if (card) this.emit(card);
    this.turnWatchdog.feed();
  }

  private handleToolEnd(frame: PiEventFrame): void {
    if (!this.turnActive) return;
    const id = typeof frame.toolCallId === 'string' ? frame.toolCallId : '';
    if (!id) return;
    this.turnWatchdog.releaseTool(id);
    this.toolProgressAt.delete(id);
    const name = typeof frame.toolName === 'string' ? frame.toolName : '';
    const isError = frame.isError === true;
    const text = piToolResultText(frame.result);
    this.settleToolCard(id, piToolStatus(isError), text);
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

  /** 终态登记：只记状态与结果正文（事件帧仍是补丁语义，形状不变）。 */
  private settleToolCard(id: string, status: NonNullable<ToolCardPatch['status']>, text: string | undefined): void {
    const patch: ToolCardPatch = { status, ...(text ? { content: { text } } : {}) };
    const existing = this.toolCards.get(id);
    if (existing === undefined) this.toolCards.openAndSettle(id, this.turnId, patch);
    else this.toolCards.settle(id, existing.turnId, patch);
  }

  private settleToolFromResult(result: unknown): void {
    if (!isRecord(result)) return;
    const id = typeof result.toolCallId === 'string' ? result.toolCallId : '';
    if (!id) return;
    this.turnWatchdog.releaseTool(id);
    const name = typeof result.toolName === 'string' ? result.toolName : '';
    const text = piToolResultText(result);
    this.settleToolCard(id, piToolStatus(result.isError === true), text);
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
  private collectImages(attachments?: string[]): {
    blocks: Array<{ type: 'image'; data: string; mimeType: string }>;
    /** **逐项**记录成功内联的路径（不是计数：混合附件按数量切片会把中间的
     *  失败项错算成已内联、把后面的成功图片错列进未内联清单）。 */
    inlined: Set<string>;
  } {
    const blocks: Array<{ type: 'image'; data: string; mimeType: string }> = [];
    const inlined = new Set<string>();
    for (const path of attachments ?? []) {
      const img = readInlineImageCapped(path);
      if (img) {
        blocks.push({ type: 'image', data: img.data, mimeType: img.mediaType });
        inlined.add(path);
      }
    }
    return { blocks, inlined };
  }

  /** 未内联的附件以路径告知模型（Pi 的 read 工具能读绝对路径；不静默丢附件）。
   *  **逐项**按路径集合取差集（图片读盘失败、非白名单格式、PDF 等文档都进清单）。 */
  private attachmentNotes(attachments: string[] | undefined, inlined: ReadonlySet<string>): string | undefined {
    const leftover = (attachments ?? []).filter((p) => !inlined.has(p));
    if (leftover.length === 0) return undefined;
    return L(
      `附件（未内联，可用 read 工具读取）：\n${leftover.map((p) => `- ${p}`).join('\n')}`,
      `Attachments (not inlined; readable with the read tool):\n${leftover.map((p) => `- ${p}`).join('\n')}`,
    );
  }

  // ---------------------------------------------------------------- 事件辅助

  /** 权限/计划轴的真实值域：Pi 只有一个中性档、没有 plan 模式（不随请求变化）。 */
  private emitModes(): void {
    this.emit({ type: 'modes.update', current: 'default', available: ['default'], planMode: false });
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
