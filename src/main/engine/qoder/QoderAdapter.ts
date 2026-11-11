/**
 * QoderAdapter — Qoder CLI（`qodercli --acp`）的 `EngineAdapter` 实现。
 *
 * 分层：本文件只做**生命周期 + 事件投影**；wire 归一在 `qoderProtocol`，
 * NDJSON JSON-RPC 传输在 `QoderTransport`，CLI 定位/版本在 `resolveQoder`。
 * 协议帧类型不泄漏到 `SessionManager`（后者只认 `EngineEvent`）。
 *
 * 为什么走 ACP：Qoder 官方文档（docs.qoder.com/cli/acp）把 `qoder --acp` 定为
 * 编辑器集成面；ACP 自带 `session/new` 的 models/modes/configOptions、
 * `PromptResponse.usage` 的回合用量、`session/update` 的工具/计划/命令/水位帧、
 * `session/request_permission` 审批面 —— 不需要另起一套 stream-json 协议壳。
 *
 * 如实缺席（ACP 0.23 协议没有，不是「本端没接」）：
 *   · goal / swarm / tower：ACP 无对应方法；
 *   · steer / steerCancel：ACP 无「注入在途回合」与按 id 撤回的通道（prompt 是整回合）；
 *   · compact：ACP 无压缩端点（Qoder 的自动压缩在引擎内部）；
 *   · 子代理过程流/后台任务台账：ACP 没有 `task_started` / `parent_tool_use_id` /
 *     `task_notification` 帧，只有工具卡本身（Task 工具的结果经 tool_call_update）；
 *   · 原生文档附件：ACP `promptCapabilities` 只有 image / embeddedContext，
 *     文档走本地文本提取后以 resource_link 发送；
 *   · 自由文本提问：ACP 0.23 只有 `session/request_permission`（选选项），
 *     没有 elicitation / AskUserQuestion 表单通道。
 *
 * 认证：ACP 与 CLI 共用登录态；未登录时 `session/new` 返回 -32000。本适配器
 * **不伪造成功**：把「请先 qoder login」作为可见错误抛出，用户登录后重试即可。
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

import type { McpServer } from '@agentclientprotocol/sdk';
import { normalizeErrorRaw, type ErrorRawDetail } from '@shared/errorDetail';
import type { PermissionMode, PermissionOptionView, ToolCallContent } from '@shared/types';
import { captureTaskPrompt } from '@shared/subagentTranscript';
import { QODER_DEFAULT_CONTEXT_WINDOW, qoderContextWindowFromModelId } from '@shared/qoderModel';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import { acpInitialize, acpOpenSession } from '../acp/acpHandshake';
import { compatAudit } from '../compatAudit';
import type { EngineAdapter, EngineEventSink } from '../EngineAdapter';
import { readInlineImageCapped } from '../imageCap';
import { buildToolCard, buildToolContent, SettledTools } from '../toolCard';
import {
  ToolCardRegistry,
  type ToolCardPatch,
  type ToolCardState,
} from '../lifecycle/toolCardRegistry';
import { feedUsage, TurnUsageAccumulator } from '../turnUsage';
import { TurnWatchdog } from '../turnWatchdog';
import {
  acpPermissionOptions,
  acpPlanEntries as planEntries,
  acpToolLocations as toolLocations,
  acpToolStatus as toolStatus,
} from '../acp/acpWire';
import { planAcpPermission } from '../acp/acpPermission';
import { dispatchAcpSessionUpdate } from '../acp/acpSession';
import {
  isAuthRequiredError,
  isRecord,
  promptBlocks,
  str,
  toolContent,
  toolKind,
  toolSubject,
  turnUsage,
  type JsonRpcMessage,
  type JsonRpcRequest,
} from './qoderProtocol';
import { createQoderProcessChannel, QoderTransportError, type QoderChannel, type QoderTransportOptions } from './QoderTransport';
import {
  probeQoderVersion,
  qoderCliIdentity,
  qoderVersionAtLeast,
  QODER_MIN_VERSION,
  resolveQoderCli,
  type QoderSpawnSpec,
} from './resolveQoder';

const TURN_WATCHDOG_DEFAULT_MIN = 30;
/** ACP 通道的默认上下文窗口（用户确认：ACP 默认按 1M 档位启动；引擎若自报
 *  `usage_update.size` 则以自报值覆盖）。 */
const QODER_ACP_DEFAULT_CONTEXT_WINDOW = QODER_DEFAULT_CONTEXT_WINDOW;
const CANCEL_RESPONSE_GRACE_MS = 10_000;
/** BYOK 回合排队提示：30s 无任何产出 → 首次可见公告，之后按
 *  30s → 60s → 120s → 300s（之后每 300s）续报已等待时长。 */
const QODER_QUEUE_NOTICE_MS = 30_000;
const QODER_QUEUE_NOTICE_DELAYS_MS = [QODER_QUEUE_NOTICE_MS, 60_000, 120_000, 300_000];
/** BYOK 排队在**同一回合内**最多再重试几次（与 OpenCode 的引擎内重试同形）。
 *  hub 每次 hold 到 300s 才回 429，真正生效的是下面 2 小时的墙钟预算（约 24 次）；
 *  120 只是防永久 429 的硬上限。用户随时可以手动停止。 */
const QODER_QUEUE_MAX_RETRIES = 120;
/** 单个回合允许的排队总墙钟预算（默认 2 小时）。 */
const QODER_QUEUE_MAX_WAIT_MS = 2 * 60 * 60_000;
/** BYOK 上游瞬时故障（504/502/503/Internal server error）的同回合重试次数。 */
const QODER_TRANSIENT_MAX_RETRIES = 3;
/** 排队重试间隔。
 *
 * 2026-11-11 实测修正：原值 1s 假设「hub 会 hold 满 300s 才回 429」，但
 *   ① hub 的 hold 时长可配（本机 900s），
 *   ② 重试**会新建一轮 turn**（只发一句「继续」），
 * 于是 1s 间隔 = 每秒丢一次队列位置：服务端看到的是「不断出现的新请求」，
 * 永远排不到队首。留 60s 让一次 hold 真正跑起来。 */
const QODER_QUEUE_RETRY_DELAY_MS = 60_000;
/** 适配器是否在**同一回合内**自己重试「队列类」错误。
 *
 * 2026-11-11 结论：**关闭**。ACP 没有「恢复上一 turn」的原语，重试只能新建一轮
 * 并只发一句「继续」（见下方 requestBlocks 替换），服务端看到的是不断出现的
 * 新请求 —— 队列位置每次归零。正确做法是让单次 `session/prompt`
 * （timeoutMs:0）吃满网关的 hold（本机 900s），到期由网关回 429 再收尾。 */
const QODER_QUEUE_RETRY_IN_ADAPTER = false;
/** 自定义/BYOK provider 的 `~/.qoder/settings.json` 类型值。 */
const BYOK_PROVIDER_TYPES = new Set(['openai-compatible', 'anthropic-compatible']);
/** 已知官方内置 provider 命名空间（settings 不可读时的兜底排除表）。
 *  官方目录的 modelId 实测均无 `/`（`auto` / `ultimate` / `smodel`…），本表只防
 *  未来官方带命名空间的 id 被误判成 BYOK；**不能**把 `qoder-hub` 放进来。 */
const OFFICIAL_PROVIDER_PREFIXES = new Set(['qoder', 'qoder-cli']);

/** qodercli 在 provider 失败时，会先把错误正文作为 `agent_message_chunk` 发一次，
 *  再抛 JSON-RPC 错误。若直接投影成 text.delta，友善错误卡上方会多出一条
 *  `[Error] You've reached your usage limit...` 的“正文”。这里只识别已知的
 *  provider 错误前缀，缓冲到回合收尾：错误回合丢弃，成功回合原样补发。 */
const QODER_PROVIDER_ERROR_PREFIXES = [
  "[Error] You've reached your usage limit",
  '[Error] You’ve reached your usage limit',
  '[Error] Internal server error',
  '[Error] Sorry, something went wrong',
  // hub 的排队/限流错误经 qodercli 包装后的正文（native 通道最常见）：
  //   `[Error] Chat Completions 流内错误: upstream queue busy for this model; retry in 300s`
  '[Error] Chat Completions 流内错误',
  '[Error] Chat Completions stream error',
  'Chat Completions 流内错误',
  'Chat Completions stream error',
  "You've reached your usage limit",
  'You’ve reached your usage limit',
  'Internal server error.',
  'Sorry, something went wrong.',
];

/** true = 这段文本可能是 provider 错误正文（或它的一个分片）。 */
function isQoderProviderErrorText(text: string): boolean {
  const t = text.trimStart().toLowerCase();
  if (!t) return false;
  return QODER_PROVIDER_ERROR_PREFIXES.some((prefix) => {
    const p = prefix.toLowerCase();
    return p.startsWith(t) || t.startsWith(p);
  });
}

/** 已知 qodercli provider 错误正文的完整块（可重复出现，也可能与真实正文同帧）。
 *  只剥离开头的错误块，绝不吞掉后面的真实回答。 */
const QODER_PROVIDER_ERROR_BLOCK_RE =
  /^\s*(?:\[Error\]\s*)?(?:You['’]ve reached your usage limit[\s\S]*?(?:\[Upgrade Now\]\([^)]*\)|(?:resources|plan)\.)|Internal server error\.?(?:\s*Report Issue\s*\(input \/feedback\))?|Sorry, something went wrong\.?(?:\s*Please try again\.?)?(?:\s*Report Issue\s*\(input \/feedback\))?|Chat Completions (?:流内错误|stream error)[：:]?[^\n]*)\s*/i;

/** 循环剥离开头的 provider 错误块；返回剩余真实正文（可能为空）。 */
function stripLeadingProviderErrorBlocks(text: string): string {
  let out = text;
  for (let i = 0; i < 8; i += 1) {
    const next = out.replace(QODER_PROVIDER_ERROR_BLOCK_RE, '');
    if (next === out) break;
    out = next;
  }
  return out;
}

/** hub 的排队/限流错误（native 通道）——**不是**额度耗尽，必须在同一回合内继续等：
 *   - `upstream queue busy for this model; retry in 300s`（hold 预算耗尽）
 *   - `upstream queue wait exceeded hard budget; ticket preserved for 300s`
 *   - `upstream rate limit reached for this model; retry in 60s`（旧文案）
 *  qodercli 会把它们包成 `Chat Completions 流内错误: …` 并抛 JSON-RPC 500，
 *  所以只能按正文特征判定，不能依赖错误码。 */
const QODER_QUEUE_LIKE_RE =
  /upstream queue busy|queue busy for this model|upstream queue wait exceeded|upstream rate limit|rate limit reached for this model|retry in \d+s|排队中/i;

/** 从 settings 的 `providers` 收集自定义 provider id（只读键名与 `type`，
 *  apiKey / baseUrl 一律不碰、不记日志）。 */
export function parseQoderByokProviderIds(raw: unknown): string[] {
  if (!isRecord(raw)) return [];
  const providers = raw.providers;
  if (!isRecord(providers)) return [];
  const ids: string[] = [];
  for (const [id, value] of Object.entries(providers)) {
    if (!id.trim() || !isRecord(value)) continue;
    const type = typeof value.type === 'string' ? value.type.trim().toLowerCase() : '';
    if (BYOK_PROVIDER_TYPES.has(type)) ids.push(id);
  }
  return ids;
}

/** 进程内只读一次：settings 是用户配置，运行期改动由重启会话生效。
 *  `readable` 区分「读成功且没有自定义 provider」与「读不到」（后者才走兜底）。 */
let byokSettingsCache: { ids: string[]; readable: boolean } | undefined;

function readQoderByokSettings(): { ids: string[]; readable: boolean } {
  if (byokSettingsCache) return byokSettingsCache;
  try {
    const raw = readFileSync(join(homedir(), '.qoder', 'settings.json'), 'utf8');
    byokSettingsCache = { ids: parseQoderByokProviderIds(JSON.parse(raw) as unknown), readable: true };
  } catch {
    byokSettingsCache = { ids: [], readable: false };
  }
  return byokSettingsCache;
}

/** 模型是否来自自定义/BYOK provider。
 *
 *  优先用 `~/.qoder/settings.json` 的 provider 类型表（`openai-compatible` /
 *  `anthropic-compatible`）；读不到时退回「modelId 含 `/` 且前缀不是官方内置
 *  provider」——官方目录 modelId 实测无 `/`，故不会把官方模型误判成 BYOK。 */
export function qoderIsByokModel(modelId: string, providerIds?: readonly string[]): boolean {
  const id = modelId.trim();
  const slash = id.indexOf('/');
  if (slash <= 0) return false;
  const prefix = id.slice(0, slash);
  if (providerIds) return providerIds.includes(prefix);
  const settings = readQoderByokSettings();
  if (settings.readable) return settings.ids.includes(prefix);
  return !OFFICIAL_PROVIDER_PREFIXES.has(prefix.toLowerCase());
}

export interface QoderAdapterOptions {
  cwd: string;
  /** 模型 id（ACP `session/set_model` 的 modelId）；空 = 引擎默认。 */
  modelId?: string;
  /** 思考档（ACP configOptions 的 reasoning_effort；只在支持该面的模型上出现）。 */
  effort?: string;
  permissionMode: PermissionMode;
  planMode?: boolean;
  /** 恢复目标 = ACP sessionId（`session/load`）。 */
  resumeSessionId?: string;
  /** 惰性分叉源：先 load 父会话再 `session/fork`，分支首启即原生分支。 */
  forkFromSessionId?: string;
  quietResumeFallback?: boolean;
  /** 多根工作区：ACP `additionalDirectories`（Qoder 自报支持）。 */
  extraDirs?: string[];
  /** per-session MCP 服务器（ACP `session/new` 的 mcpServers）。 */
  mcpServers?: McpServer[];
  /** 赛马/无人值守：spawn 时直接 bypass 权限，防审批死锁。 */
  unattended?: boolean;
  /** 上下文窗口（ACP 只能经 spawn `--context-window` 指定；缺省 1M）。 */
  contextWindow?: number;
  turnTimeoutMin: number;
  /** 测试注入：cancel 等引擎确认的宽限（缺省 10s）。 */
  cancelGraceMs?: number;
  cliPath?: string;
  /** 测试注入：替换真实子进程通道。 */
  createChannel?: (options: QoderTransportOptions) => QoderChannel;
  /** 测试注入：版本探测。 */
  probeVersion?: (cliPath?: string) => string | undefined;
  /** 测试注入：CLI 解析。 */
  resolveSpawn?: (args: string[], cliPath?: string) => QoderSpawnSpec;
  /** 测试注入：自定义/BYOK 模型判定（缺省读 `~/.qoder/settings.json` 的 provider 类型）。 */
  isByokModel?: (modelId: string) => boolean;
  /** 测试注入：自定义 provider id 表（缺省读 `~/.qoder/settings.json`）。 */
  byokProviderIds?: string[];
  /** 排队重试总墙钟预算（毫秒，默认 2 小时）。 */
  queueMaxWaitMs?: number;
  /** BYOK 瞬时 5xx 的同回合重试次数（默认 3）。 */
  queueTransientMaxRetries?: number;
  /** 测试注入：BYOK 排队最大重试次数（缺省 120，通常由 queueMaxWaitMs 先触发）。 */
  queueMaxRetries?: number;
  /** 测试注入：排队重试间隔（缺省 1000ms）。 */
  queueRetryDelayMs?: number;
}

interface PendingPermission {
  jsonRpcId: number | string;
  requestId: string;
  options: PermissionOptionView[];
  isQuestion: boolean;
}

interface SessionConfigOption {
  id: string;
  name: string;
  category?: string;
  type: 'select' | 'boolean';
  currentValue?: string | boolean;
  values?: string[];
}

export class QoderAdapter implements EngineAdapter {
  private readonly opts: QoderAdapterOptions;
  private readonly emit: EngineEventSink;
  private channel: QoderChannel | undefined;
  private started = false;
  private disposed = false;
  private sessionId = '';
  private cliIdentity = '';
  private model = '';
  private modelsAuthoritative = false;
  private models: string[] = [];
  private modes: Array<{ id: string; name: string }> = [];
  private currentModeId = '';
  private configOptions: SessionConfigOption[] = [];
  private permissionMode: PermissionMode;
  private planActive: boolean;
  private contextUsed = 0;
  private contextSize = QODER_ACP_DEFAULT_CONTEXT_WINDOW;
  private costUsd = 0;
  private readonly turnUsage = new TurnUsageAccumulator();
  private turnId = 0;
  private turnActive = false;
  private turnDone: (() => void) | undefined;
  private turnStartAt = 0;
  private turnCancelRequested = false;
  private turnError:
    | {
        message: string;
        code?: string;
        transient?: boolean;
        quotaExhausted?: boolean;
        retryMaxAttempts?: number;
        retryDelayMs?: number;
        retryText?: string;
        retryDisplayText?: string;
        raw?: ErrorRawDetail;
      }
    | undefined;
  /** BYOK 回合排队公告定时器（首个产出帧 / 回合结束 / 取消 / 释放即清）。 */
  private queueNoticeTimer: ReturnType<typeof setTimeout> | undefined;
  /** qodercli 先以 agent_message_chunk 下发的 provider 错误正文；命中后先压住，
   *  等回合收尾再决定丢弃（error）还是补发（end_turn），避免 transcript 里多一条
   *  `[Error] You've reached your usage limit...`。 */
  private pendingProviderError = '';
  /** 当前回合内已进行的排队重试次数（用于 30s 公告文案与恢复提示）。 */
  private queueAttempt = 0;
  private readonly toolArgs = new Map<string, Record<string, unknown>>();
  /** 主工具卡状态机（内核件 `lifecycle/toolCardRegistry`）：开卡 upsert、终态只能 settle。
   *  qoder 的 `upsertTool` 每帧用「本帧 update + 累积 rawInput」重算整卡 —— 终态帧若只带
   *  本帧字段就会丢开卡结构；registry 保证终态合并后结构不丢。 */
  private readonly toolCards = new ToolCardRegistry();
  private readonly settledTools = new SettledTools();
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  private readonly planTextByTool = new Map<string, string>();
  private readonly turnWatchdog: TurnWatchdog;
  /** 首次命令目录落地的信号（契约 203；失败也 resolve，消费方自带上限）。 */
  readonly commandsReady: Promise<void>;
  private markCommandsReady: (() => void) | undefined;

  constructor(opts: QoderAdapterOptions, emit: EngineEventSink) {
    this.opts = opts;
    this.emit = emit;
    this.permissionMode = opts.permissionMode;
    this.planActive = opts.planMode === true;
    // 请求的模型先作为投影初值；session/new 的 models 到达后以引擎权威值覆盖。
    this.model = opts.modelId ?? '';
    this.turnWatchdog = new TurnWatchdog(
      () => this.opts.turnTimeoutMin || TURN_WATCHDOG_DEFAULT_MIN,
      (min) => this.onWatchdogFire(min),
      () => this.onWatchdogKill(),
    );
    this.commandsReady = new Promise<void>((resolve) => {
      this.markCommandsReady = resolve;
    });
  }

  // ---------------------------------------------------------------- 生命周期

  async start(): Promise<{ engineSessionId: string }> {
    if (this.disposed) throw new Error(L('Qoder 适配器已释放', 'Qoder adapter has been disposed'));
    if (this.started) return { engineSessionId: this.sessionId };
    this.emit({ type: 'session.status', status: 'starting' });

    const probe = this.opts.probeVersion ?? probeQoderVersion;
    const version = probe(this.opts.cliPath);
    if (!qoderVersionAtLeast(version, QODER_MIN_VERSION)) {
      const message = L(
        `Qoder CLI 版本过低（${version ?? '未知'}），本适配器要求 >= ${QODER_MIN_VERSION}；请运行 qodercli update`,
        `Qoder CLI is too old (${version ?? 'unknown'}); this adapter requires >= ${QODER_MIN_VERSION}. Run qodercli update`,
      );
      this.emit({ type: 'error', source: 'engine', message, code: 'qoder-version-too-old' });
      this.emit({ type: 'session.status', status: 'error', detail: 'version-too-old' });
      throw new Error(message);
    }

    const args = ['--acp'];
    // ACP 没有运行中改窗口的方法（实测 configOptions 无 context_window、
    // session/set_config_option 也拒绝），只能在 spawn 时指定；默认 1M。
    const contextWindow = this.opts.contextWindow ?? qoderContextWindowFromModelId(this.opts.modelId) ?? QODER_ACP_DEFAULT_CONTEXT_WINDOW;
    this.contextSize = contextWindow;
    args.push('--context-window', String(contextWindow));
    // 权限档先经 CLI 旗标落一次（ACP 的 session/new 只给引擎默认档；若引擎不暴露
    // modes，后续 set_mode 无从下发，旗标是唯一可靠通道）。
    // 无人值守（赛马）会话：spawn 即 bypass 审批，避免引擎停在等授权上。
    args.push('--permission-mode', this.opts.unattended && !this.planActive ? 'bypass_permissions' : cliPermissionMode(this.planActive, this.permissionMode));
    const resolveSpawn = this.opts.resolveSpawn ?? resolveQoderCli;
    const spec = resolveSpawn(args, this.opts.cliPath);
    this.cliIdentity = spec.entry ?? qoderCliIdentity(this.opts.cliPath) ?? spec.command;
    const create = this.opts.createChannel ?? createQoderProcessChannel;
    try {
      this.channel = create({
        command: spec.command,
        args: spec.args,
        cwd: this.opts.cwd,
        env: process.env,
        ...(spec.shell ? { shell: true } : {}),
        onMessage: (msg) => this.handleMessage(msg),
        onExit: (info) => this.handleExit(info),
      });
    } catch (err) {
      const message = L(
        `无法启动 qodercli：${err instanceof Error ? err.message : String(err)}`,
        `Failed to launch qodercli: ${err instanceof Error ? err.message : String(err)}`,
      );
      this.emit({ type: 'error', source: 'client', message, code: 'qoder-spawn-failed' });
      this.emit({ type: 'session.status', status: 'error', detail: 'spawn-failed' });
      throw new Error(message);
    }
    log.info('engine.qoder', 'engine spawned', {
      command: spec.command,
      args: spec.args.join(' '),
      cwd: this.opts.cwd,
      pid: this.channel.pid,
      resumed: !!this.opts.resumeSessionId,
      forkFrom: this.opts.forkFromSessionId,
    });

    try {
      await acpInitialize(this.requireChannel(), {
        clientCapabilities: {
          // 本端不提供 fs/terminal 反向能力：不谎报，agent 就不会把文件 I/O 推给客户端。
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        timeoutError: () => new QoderTransportError('request timeout: initialize'),
        // qoder 的回落语义：应答 protocolVersion 非数字按 1（不是协议错误）。
        protocolVersionFallback: 1,
        expectedProtocolVersion: 1,
        onProtocolMismatch: (actual) => {
          compatAudit.record('qoder', 'protocol-mismatch', 'unsupported-protocol-version', actual);
          return new Error(L(`Qoder ACP 协议版本不支持：${String(actual)}`, `Unsupported Qoder ACP protocol version: ${String(actual)}`));
        },
      });

      const sessionParams = this.sessionParams();
      if (this.opts.forkFromSessionId) {
        await this.startForked(this.opts.forkFromSessionId, sessionParams);
      } else if (this.opts.resumeSessionId) {
        await this.startResumed(this.opts.resumeSessionId, sessionParams);
      } else {
        await this.startFresh(sessionParams);
      }
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      const auth = isAuthRequiredError(e as { code?: number; message?: string });
      const message = auth
        ? L(
            'Qoder CLI 未登录：请先在终端运行 `qoder login`（或设置 QODER_PERSONAL_ACCESS_TOKEN），然后重试',
            'Qoder CLI is not signed in. Run `qoder login` in a terminal (or set QODER_PERSONAL_ACCESS_TOKEN), then retry',
          )
        : L(`Qoder CLI 启动失败：${e.message}`, `Failed to start Qoder CLI: ${e.message}`);
      this.emit({
        type: 'error',
        source: auth ? 'provider' : 'engine',
        message,
        code: auth ? 'qoder-auth-required' : 'qoder-start-failed',
      });
      this.emit({ type: 'session.status', status: 'error', detail: auth ? 'auth-required' : 'start-failed' });
      await this.terminate();
      throw new Error(message);
    }

    // 初始权限档：session/new 只给引擎默认档；用户创建时选的 auto/yolo 必须显式下发。
    // （default + 引擎当前也是 default 时 applyMode 内部直接返回，不产生多余 RPC。）
    if (!this.opts.unattended && this.modes.length > 0 && (this.permissionMode !== 'default' || this.planActive)) {
      await this.applyMode().catch((err) => {
        this.emit({
          type: 'error',
          source: 'engine',
          message: L(`Qoder 权限档下发失败：${String(err)}`, `Failed to apply the Qoder permission mode: ${String(err)}`),
          code: 'qoder-set-mode-failed',
        });
      });
    }
    if (this.opts.modelId && (!this.modelsAuthoritative || this.opts.modelId !== this.model)) {
      await this.setModel(this.opts.modelId).catch((err) => {
        this.emit({
          type: 'error',
          source: 'provider',
          message: L(`Qoder 模型切换失败：${String(err)}`, `Qoder model switch failed: ${String(err)}`),
          code: 'qoder-set-model-failed',
        });
      });
    }
    if (this.opts.planMode && this.modes.length > 0) {
      await this.setPlanMode(true).catch((err) => {
        this.emit({
          type: 'error',
          source: 'engine',
          message: L(`Qoder 计划模式开启失败：${String(err)}`, `Failed to enable Qoder plan mode: ${String(err)}`),
          code: 'qoder-set-plan-failed',
        });
      });
    }
    if (this.opts.effort) {
      await this.applyEffort(this.opts.effort).catch(() => undefined);
    }

    this.started = true;
    // ACP 的短回合不保证发 usage_update；先把 spawn 时确定的窗口投影给 ContextRing
    //（引擎后续自报 size 会覆盖）。
    this.emitUsageUpdate();
    this.emit({ type: 'session.status', status: 'idle' });
    return { engineSessionId: this.sessionId };
  }

  private sessionParams(): Record<string, unknown> {
    return {
      cwd: this.opts.cwd,
      mcpServers: this.opts.mcpServers ?? [],
      ...(this.opts.extraDirs?.length ? { additionalDirectories: this.opts.extraDirs } : {}),
    };
  }

  private async startFresh(params: Record<string, unknown>): Promise<void> {
    this.applySessionState(await acpOpenSession(this.requireChannel(), { params }), undefined);
  }

  private async startResumed(sessionId: string, params: Record<string, unknown>): Promise<void> {
    let resumeError: unknown;
    const res = await acpOpenSession(this.requireChannel(), {
      params,
      resumeSessionId: sessionId,
      shouldFallback: (err) => !isAuthRequiredError(err as { code?: number; message?: string }),
      onFallback: (err, createFresh) => {
        resumeError = err;
        log.warn('engine.qoder', 'resume target missing — starting a fresh session', {
          sessionId,
          message: err instanceof Error ? err.message : String(err),
        });
        return createFresh();
      },
    });
    this.applySessionState(res, resumeError ? undefined : sessionId);
    if (resumeError) {
      // 恢复失败：**新建会话并如实告知**（不静默续接一个同 id 的新会话）。
      this.emitFreshFallback('qoder-resume-missing', () =>
        L(
          'Qoder 会话恢复失败，已新建会话继续（历史上下文不在引擎侧）',
          'Qoder session resume failed — started a fresh session (history context is not engine-side)',
        ),
      );
    }
  }

  /** 降级新建后的统一告知：resumeDowngraded + 可见错误（顺序与旧实现一致）。 */
  private emitFreshFallback(code: string, message: () => string): void {
    this.emit({ type: 'session.meta', patch: { resumeDowngraded: true } });
    if (!this.opts.quietResumeFallback) this.emit({ type: 'error', source: 'engine', message: message(), code });
  }

  private async startForked(parentId: string, params: Record<string, unknown>): Promise<void> {
    try {
      await this.request('session/load', { ...params, sessionId: parentId });
      const res = await this.request('session/fork', { ...params, sessionId: parentId });
      const rec = isRecord(res) ? res : {};
      const forkedId = str(rec.sessionId);
      if (!forkedId) throw new Error('session/fork returned no sessionId');
      // session/fork 通常只回新 id（不带 models/modes）；再 load 一次拿全量会话状态。
      try {
        const loaded = await this.request('session/load', { ...params, sessionId: forkedId });
        this.applySessionState(loaded, forkedId);
      } catch {
        this.applySessionState(rec, forkedId);
      }
      return;
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      if (isAuthRequiredError(e as { code?: number; message?: string })) throw e;
      compatAudit.record('qoder', 'rejected-method', 'session/fork failed; falling back to fresh session', e.message);
      log.warn('engine.qoder', 'fork source unavailable — starting a fresh branch', { parentId, message: e.message });
    }
    this.applySessionState(await this.request('session/new', params), undefined);
    this.emitFreshFallback('qoder-fork-missing', () =>
      L(
        'Qoder 原生分叉失败，已新建分支会话（历史上下文不在引擎侧）',
        'Qoder native fork failed — started a fresh branch session (history context is not engine-side)',
      ),
    );
  }

  /** `session/new` / `session/load` / `session/fork` 的结果归一。 */
  private applySessionState(res: unknown, fallbackSessionId: string | undefined): void {
    const rec = isRecord(res) ? res : {};
    const id = str(rec.sessionId) ?? fallbackSessionId;
    if (!id) throw new Error(L('Qoder 会话未返回 id（协议异常）', 'Qoder did not return a session id (protocol error)'));
    this.sessionId = id;

    const models = isRecord(rec.models) ? rec.models : undefined;
    if (models) {
      this.modelsAuthoritative = true;
      this.model = str(models.currentModelId) ?? '';
      const list = Array.isArray(models.availableModels) ? models.availableModels : [];
      this.models = list
        .map((m) => (isRecord(m) ? str(m.modelId) : undefined))
        .filter((m): m is string => !!m);
    }
    const modes = isRecord(rec.modes) ? rec.modes : undefined;
    if (modes) {
      this.currentModeId = str(modes.currentModeId) ?? '';
      const list = Array.isArray(modes.availableModes) ? modes.availableModes : [];
      this.modes = list
        .map((m) => (isRecord(m) ? { id: str(m.id) ?? '', name: str(m.name) ?? str(m.id) ?? '' } : undefined))
        .filter((m): m is { id: string; name: string } => !!m && !!m.id);
    }
    this.configOptions = parseConfigOptions(rec.configOptions);
    // 会话实际落在 plan 档时同步本地状态（resume 进计划态不能显示成非计划）。
    if (this.currentModeId) {
      if (this.currentModeId === this.planModeId()) {
        this.planActive = true;
      } else {
        this.planActive = false;
        const mapped = permissionForModeId(this.currentModeId);
        if (mapped) this.permissionMode = mapped;
      }
    }
    this.announceModels();
    this.announceModes();
    this.announceThinking();
    // 命令目录：ACP 的 `available_commands_update` 是异步推送（实测在 session/new
    // 响应后同批到达）；这里只挂一个有界兜底，**不能**用微任务抢跑 —— 抢跑会让
    // 首条 `/命令` 复核看到空目录而把原生命令当普通文本发出去。
    const timer = setTimeout(() => this.markCommandsReady?.(), 5_000);
    timer.unref?.();
  }

  private announceModels(): void {
    this.emit({ type: 'models.update', current: this.model, available: this.models.length ? [...this.models] : this.model ? [this.model] : [] });
  }

  private announceModes(): void {
    const available = this.permissionModesFromAcp();
    this.emit({
      type: 'modes.update',
      current: this.permissionMode,
      available: available.length ? available : [this.permissionMode],
      planMode: this.planActive,
    });
  }


  /** 思考档值域（ACP `reasoning_effort` 配置项，只有支持推理的模型才会出现）。
   *  模型不支持时**不发射**（选择器隐藏），绝不伪造档位。 */
  private announceThinking(): void {
    const opt = this.thinkingOption();
    if (!opt || !opt.values?.length) return;
    this.emit({
      type: 'thinking.update',
      current: typeof opt.currentValue === 'string' ? opt.currentValue : '',
      available: [...opt.values],
      model: this.model || undefined,
    });
  }


  // ---------------------------------------------------------------- 回合

  async prompt(text: string, attachments?: string[], effort?: string): Promise<void> {
    const ch = this.requireChannel();
    if (this.turnActive) {
      throw new Error(L('Qoder 引擎正忙（回合进行中）', 'Qoder engine is busy (a turn is already running)'));
    }
    if (effort) await this.applyEffort(effort).catch(() => undefined);

    const images: Array<{ data: string; mimeType: string }> = [];
    const links: Array<{ path: string; name: string }> = [];
    for (const path of attachments ?? []) {
      const img = readInlineImageCapped(path);
      if (img) images.push({ data: img.data, mimeType: img.mediaType });
      else links.push({ path, name: basename(path) });
    }
    const blocks = promptBlocks(text, images, links);
    if (blocks.length === 0) {
      throw new Error(L('Qoder 拒绝发送空内容', 'Qoder refuses to send empty content'));
    }
    this.startTurn();
    let requestBlocks = blocks;
    let queueAttempt = 0;
    let transientAttempt = 0;
    // 排队预算的计时起点是**本次排队片段**的第一次失败，不是回合起点：
    // 一个已经跑了 2 小时的正常回合，不该因为「回合太老」而连一次排队重试都不给
    // （实测 2026-11-05 20:17：回合跑了 2h02m 后遇到上游排队，直接被判死）。
    let queueEpisodeStart: number | undefined;
    const maxQueueRetries = Math.max(0, this.opts.queueMaxRetries ?? QODER_QUEUE_MAX_RETRIES);
    const maxQueueWaitMs = Math.max(0, this.opts.queueMaxWaitMs ?? QODER_QUEUE_MAX_WAIT_MS);
    const maxTransientRetries = Math.max(
      0,
      this.opts.queueTransientMaxRetries ?? QODER_TRANSIENT_MAX_RETRIES,
    );
    const queueRetryDelayMs = Math.max(0, this.opts.queueRetryDelayMs ?? QODER_QUEUE_RETRY_DELAY_MS);
    while (true) {
      try {
        const res = await ch.request('session/prompt', { sessionId: this.sessionId, prompt: requestBlocks }, { timeoutMs: 0 });
        const rec = isRecord(res) ? res : {};
        const usage = turnUsage(rec);
        if (usage) feedUsage(this.turnUsage, usage);
        // 上游已放行并产出：本次排队片段结束，预算与次数重新起算。
        queueEpisodeStart = undefined;
        const stop = str(rec.stopReason) ?? 'end_turn';
        if (stop === 'cancelled') {
          this.finishTurn('cancelled');
        } else if (stop === 'end_turn') {
          this.finishTurn('end_turn');
        } else if (stop === 'max_tokens') {
          this.turnError = {
            message: L('Qoder 回合达到模型输出上限', 'Qoder turn reached the model output limit'),
            code: 'qoder-max-tokens',
          };
          this.finishTurn('error');
        } else {
          this.turnError = {
            message: L(`Qoder 回合异常结束：${stop}`, `Qoder turn ended abnormally: ${stop}`),
            code: `qoder-stop-${stop}`,
          };
          this.finishTurn('error');
        }
        break;
      } catch (err) {
        // 回合已被 cancel()/进程退出收尾：transport 的待回执拒绝是预期噪音，
        // 不得再抛给 SessionManager（否则用户点停止/引擎崩溃会看到重复失败）。
        if (this.disposed || !this.turnActive) return;
        const e = err instanceof Error ? err : new Error(String(err));
        // Qoder CLI 把「本地 BYOK 上游排队/限流」与「官方账号额度耗尽」都报成同一句
        // `You've reached your usage limit…`（ACP 一律 JSON-RPC 500）。两者处置相反：
        // BYOK 在同一回合内继续重试（OpenCode 的引擎内重试同形）；官方额度耗尽停链。
        const raw = String(e.message ?? '');
        const quotaLike = /usage limit|quota|credit|billing|upgrade your subscription|额度|用量|配额|订阅/i.test(raw);
        // BYOK 的 5xx/504 常是上游首 token 超时或瞬时故障：与排队同形，
        // 都应在同一 turn 内重试，而不是把整轮判死（一次 504 曾烧掉 52 分钟）。
        // 连接被对端关闭（网关重启/网络抖动/长流被中间设备掐断）与 5xx 同属瞬时故障：
        // 不重试就会把一次可恢复的断连判成整轮失败（实测网关重启一次烧掉 38 分钟的回合）。
        const transientLike = /internal server error|first token timeout|upstream timeout|bad gateway|service unavailable|socket connection was closed|socket hang up|other side closed|fetch failed|ECONNRESET|ECONNREFUSED|EPIPE|\b50[234]\b/i.test(raw);
        // hub 排队/限流文案与"额度耗尽"必须分开：前者继续等，后者停链。
        const queueLike = QODER_QUEUE_LIKE_RE.test(raw);
        const byok = this.isByokModel(this.model || this.opts.modelId || '');
        if (queueLike || transientLike) queueEpisodeStart ??= Date.now();
        const withinQueueBudget = Date.now() - (queueEpisodeStart ?? Date.now()) < maxQueueWaitMs;
        const canRetryQueue = QODER_QUEUE_RETRY_IN_ADAPTER
          && (queueLike || quotaLike) && byok
          && queueAttempt < maxQueueRetries && withinQueueBudget;
        const canRetryTransient = !queueLike && !quotaLike && transientLike && byok && transientAttempt < maxTransientRetries;
        if (canRetryQueue || canRetryTransient) {
          if (canRetryQueue) queueAttempt += 1;
          else transientAttempt += 1;
          this.queueAttempt = queueAttempt;
          // 2026-11-11：不再 pauseWatchdog()。原实现只 pause 从不 resume
          // （resume 仅在权限应答里调用），第一次重试就让它对本回合永久失效。
          // 队列类错误已不在适配器内重试，剩下的瞬时重试 < 30 分钟看门狗窗。
          this.emit({
            type: 'system.notice',
            turnId: this.turnId,
            text: canRetryQueue
              ? L(
                  `上游仍在排队，正在进行第 ${queueAttempt} 次自动重试…`,
                  `Upstream is still queued; automatic retry #${queueAttempt} is running…`,
                )
              : L(
                  `上游瞬时故障，正在进行第 ${transientAttempt}/${maxTransientRetries} 次自动重试…`,
                  `Upstream transient failure; automatic retry ${transientAttempt}/${maxTransientRetries} is running…`,
                ),
          });
          // 错误正文帧会清掉 30s 公告定时器；重试尝试重新挂上。
          this.armQueueNotice();
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, queueRetryDelayMs);
            t.unref?.();
          });
          if (this.disposed || !this.turnActive) return;
          // CLI 会话已有原始用户消息与附件；重试只补一句继续，避免重复提交。
          requestBlocks = promptBlocks('继续', [], []);
          continue;
        }
        if ((queueLike || quotaLike) && byok) {
          const budgetMin = Math.max(1, Math.round(maxQueueWaitMs / 60_000));
          this.turnError = {
            message: !withinQueueBudget
              ? L(
                  `上游排队超过 ${budgetMin} 分钟仍无容量；可稍后重试或换模型`,
                  `Upstream stayed queued for more than ${budgetMin} minutes; retry later or switch models.`,
                )
              : queueAttempt > 0
                ? L(
                    `上游排队重试 ${queueAttempt} 次仍未成功；可稍后手动重试`,
                    `Upstream queue did not clear after ${queueAttempt} automatic retries; retry manually later.`,
                  )
                : L(
                    '上游排队未放行（网关已等到本次上限）；可稍后手动重试或换模型',
                    'Upstream queue never released within this attempt; retry later or switch models.',
                  ),
            code: 'qoder-upstream-queue',
            transient: false,
            raw: normalizeErrorRaw(raw),
          };
        } else if (quotaLike) {
          this.turnError = {
            message: L(
              'Qoder 账号额度已用完，请升级套餐或更换账号',
              'Qoder account quota is exhausted. Upgrade your plan or switch accounts.',
            ),
            code: 'qoder-quota-exhausted',
            transient: false,
            quotaExhausted: true,
            raw: normalizeErrorRaw(raw),
          };
        } else {
          // 请求失败 = 消息未被受理（保留 contextSeed 供上层重试），但回合仍如实收尾。
          this.turnError = {
            message: e.message,
            code: e instanceof QoderTransportError ? `qoder-rpc-${e.code ?? 'error'}` : 'qoder-prompt-failed',
            transient: true,
          };
        }
        this.finishTurn('error');
        await this.waitTurnDone();
        throw e;
      }
    }
    await this.waitTurnDone();
  }

  async cancel(): Promise<void> {
    const ch = this.channel;
    if (!ch || this.disposed || !this.turnActive || this.turnCancelRequested) return;
    this.turnCancelRequested = true;
    // 用户已停止：排队公告不再有意义（定时器必须在收尾前清掉，防取消后补发）。
    this.clearQueueNotice();
    this.queueAttempt = 0;
    // ACP 要求：取消时对所有挂起的 request_permission 回 cancelled。
    this.cancelPendingPermissions();
    ch.notify('session/cancel', { sessionId: this.sessionId });
    // 引擎应回 PromptResponse{stopReason:'cancelled'}；给它一个宽限，唤不回就杀树兑现用户停止。
    const timer = new Promise<void>((resolve) => {
      const t = setTimeout(resolve, this.opts.cancelGraceMs ?? CANCEL_RESPONSE_GRACE_MS);
      t.unref?.();
    });
    await Promise.race([this.waitTurnDone(), timer]);
    if (!this.turnActive) return;
    this.turnError = {
      message: L('Qoder 未在宽限内确认中止，已终止引擎进程', 'Qoder did not acknowledge the cancel in time; the engine process was terminated'),
      code: 'qoder-cancel-timeout',
    };
    this.finishTurn('cancelled');
    await this.terminate();
  }

  async setModel(modelId: string): Promise<void> {
    if (!modelId || modelId === this.model) return;
    const ch = this.requireChannel();
    try {
      await ch.request('session/set_model', { sessionId: this.sessionId, modelId });
    } catch (err) {
      const opt = this.modelOption();
      if (!opt) throw err;
      // 兼容只暴露 configOptions 的 ACP 实现：走 session/set_config_option。
      await ch.request('session/set_config_option', { sessionId: this.sessionId, configId: opt.id, value: modelId });
      opt.currentValue = modelId;
    }
    this.model = modelId;
    if (!this.models.includes(modelId)) this.models.push(modelId);
    // 200K/400K/1M 变体自带窗口：切模型后同步 ContextRing（引擎自报仍可覆盖）。
    const variantWindow = qoderContextWindowFromModelId(modelId);
    if (variantWindow) {
      this.contextSize = variantWindow;
      this.emitUsageUpdate();
    }
    this.announceModels();
    this.announceThinking();
  }

  async setMode(mode: PermissionMode): Promise<void> {
    const previous = this.permissionMode;
    this.permissionMode = mode;
    try {
      await this.applyMode();
    } catch (err) {
      this.permissionMode = previous;
      throw err;
    }
  }

  async setPlanMode(active: boolean): Promise<void> {
    if (active && !this.planModeId()) {
      throw new Error(
        L('Qoder 会话模式清单没有 plan 档（ACP 未暴露计划模式）', 'Qoder session modes do not include a plan mode (ACP does not expose it)'),
      );
    }
    const previous = this.planActive;
    this.planActive = active;
    try {
      await this.applyMode();
    } catch (err) {
      this.planActive = previous;
      throw err;
    }
  }

  private async applyMode(): Promise<void> {
    const target = this.planActive ? this.planModeId() : this.modeIdForPermission(this.permissionMode);
    if (!target) {
      throw new Error(
        L(`Qoder 没有可用的权限模式（${this.permissionMode}）`, `Qoder has no matching permission mode (${this.permissionMode})`),
      );
    }
    if (target === this.currentModeId) {
      this.announceModes();
      return;
    }
    const ch = this.requireChannel();
    await ch.request('session/set_mode', { sessionId: this.sessionId, modeId: target });
    this.currentModeId = target;
    this.announceModes();
  }


  answerPermission(requestId: string, optionId?: string | string[], note?: string): void {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) {
      compatAudit.record('qoder', 'protocol-mismatch', 'answer-permission-unknown-request', requestId);
      return;
    }
    this.pendingPermissions.delete(requestId);
    const selected = Array.isArray(optionId) ? optionId[0] : optionId;
    const chosen = selected ? pending.options.find((o) => o.optionId === selected) : undefined;
    // ACP 的 permission 应答只有「选中某个 optionId / cancelled」两态；自由文本
    // 没有承载位（askUserFreeText 面因此为 unsupported）。note 有值但无可选项时
    // 按取消处理，并留痕 —— 绝不伪造「已把自由文本发给引擎」。
    if (note && !chosen) {
      compatAudit.record('qoder', 'protocol-mismatch', 'permission-free-text-unsupported', { requestId, noteChars: note.length });
    }
    try {
      if (chosen) {
        this.channel?.respond(pending.jsonRpcId, { outcome: { outcome: 'selected', optionId: chosen.optionId } });
      } else {
        this.channel?.respond(pending.jsonRpcId, { outcome: { outcome: 'cancelled' } });
      }
    } catch (err) {
      log.warn('engine.qoder', 'permission response write failed', { requestId }, err instanceof Error ? err : undefined);
    }
    this.emit({
      type: 'permission.resolved',
      requestId,
      ...(chosen ? { optionId: chosen.optionId } : {}),
      ...(note ? { note } : {}),
    });
    // 可能同时挂着多张审批卡：只有全部结算完才恢复看门狗。
    if (this.pendingPermissions.size === 0) this.resumeWatchdog();
  }

  async fork(): Promise<{ engineSessionId: string } | null> {
    if (!this.sessionId || !this.channel || this.disposed) return null;
    try {
      const res = await this.request('session/fork', {
        sessionId: this.sessionId,
        cwd: this.opts.cwd,
        mcpServers: this.opts.mcpServers ?? [],
        ...(this.opts.extraDirs?.length ? { additionalDirectories: this.opts.extraDirs } : {}),
      });
      const id = isRecord(res) ? str(res.sessionId) : undefined;
      return id ? { engineSessionId: id } : null;
    } catch (err) {
      compatAudit.record('qoder', 'rejected-method', 'session/fork rejected', err instanceof Error ? err.message : String(err));
      return null;
    }
  }

  setContextWindow(size: number): void {
    if (!(size > 0)) return;
    // 主进程只在「模型真的换了 / 尚无已知窗口」时下发；它比 spawn 时的旧窗口新，
    // 故直接覆盖（引擎后续 usage_update.size 仍可再覆盖）。
    this.contextSize = size;
    this.emitUsageUpdate();
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    // 先按取消结清在途回合（与 antigravity/dsh/omp/kimi 的 dispose 同口径）：
    // rehome 在 retire 窗口内仍会正常广播这条终态（契约 210），换目录/合流不会
    // 让旧回合无终态悬挂；close 路径由 SessionManager 的事件世代闸门丢弃。
    if (this.turnActive) this.finishTurn('cancelled');
    this.disposed = true;
    this.clearQueueNotice();
    this.turnWatchdog.disarm();
    this.cancelPendingPermissions();
    this.toolCards.clear();
    await this.channel?.dispose();
    this.channel = undefined;
    this.emit({ type: 'session.status', status: 'closed', detail: 'engine-exited' });
  }

  // ---------------------------------------------------------------- 传输/请求

  private requireChannel(): QoderChannel {
    if (!this.channel) throw new Error(L('Qoder 引擎尚未启动', 'Qoder engine is not running'));
    return this.channel;
  }

  private request(method: string, params: unknown, timeoutMs = 30_000): Promise<unknown> {
    return this.requireChannel().request(method, params, { timeoutMs });
  }

  // ---------------------------------------------------------------- 帧处理

  private handleMessage(msg: JsonRpcMessage): void {
    if (this.disposed) return;
    if ('method' in msg) {
      if ('id' in msg) this.handleAgentRequest(msg as JsonRpcRequest);
      else this.handleNotification(msg.method, msg.params);
    }
  }

  private handleNotification(method: string, params: unknown): void {
    if (method !== 'session/update') {
      compatAudit.record('qoder', 'unknown-event', `notification:${method}`);
      return;
    }
    const rec = isRecord(params) ? params : {};
    const sessionId = str(rec.sessionId);
    if (sessionId && sessionId !== this.sessionId) {
      // 同一 ACP 进程可承载多个 session（fork）；别的会话的帧不得写进本会话。
      return;
    }
    const update = isRecord(rec.update) ? rec.update : undefined;
    if (!update) {
      compatAudit.record('qoder', 'parse-error', 'session/update without update');
      return;
    }
    this.turnWatchdog.feed();
    this.handleUpdate(update);
  }

  private handleUpdate(update: Record<string, unknown>): void {
    dispatchAcpSessionUpdate(update, {
      // qoder 既有口径：只认 {type:'text'}，不把 resource 正文灌进消息流。
      textOnlyBlocks: true,
      // 内容类帧一到达就停掉 BYOK 排队公告计时器（空 chunk / 无 used+size 的 usage 也算）。
      onActivity: () => this.clearQueueNotice(),
      onAgentText: (text) => this.pushAgentText(text),
      onAgentThought: (text) => this.emit({ type: 'thinking.delta', turnId: this.turnId, text }),
      onToolCall: (frame, isUpdate) => this.upsertTool(frame, isUpdate),
      onPlan: (entries) => {
        if (entries.length) this.emit({ type: 'plan.update', turnId: this.turnId, entries });
      },
      onCommands: (commands) => {
        this.emit({ type: 'commands.update', commands });
        this.markCommandsReady?.();
      },
      onCurrentMode: (frame) => {
        const id = str(frame.currentModeId);
        if (id) {
          this.currentModeId = id;
          if (id === this.planModeId()) {
            this.planActive = true;
          } else {
            this.planActive = false;
            const mapped = permissionForModeId(id);
            if (mapped) this.permissionMode = mapped;
          }
        }
        this.announceModes();
      },
      onConfigOptions: (raw) => {
        this.configOptions = parseConfigOptions(raw);
        const modelOpt = this.modelOption();
        if (modelOpt && typeof modelOpt.currentValue === 'string' && modelOpt.currentValue) {
          this.model = modelOpt.currentValue;
        }
        this.announceModels();
        this.announceThinking();
      },
      onUsage: (usage) => {
        this.contextUsed = usage.used;
        if (usage.size > 0) this.contextSize = usage.size;
        if (usage.costUsd !== undefined) this.costUsd = usage.costUsd;
        this.emitUsageUpdate();
      },
      // ACP 的 session_info_update 对 qoder 不投标题（既有行为：静默忽略）。
      onSessionInfo: () => undefined,
      onUnknown: (kind, frame) =>
        compatAudit.record('qoder', 'unknown-event', `session-update:${kind ?? 'missing'}`, frame),
    });
  }

  private emitUsageUpdate(): void {
    this.emit({
      type: 'usage.update',
      used: this.contextUsed,
      size: this.contextSize,
      ...(this.costUsd > 0 ? { costUsd: this.costUsd } : {}),
    });
  }

  private upsertTool(update: Record<string, unknown>, isUpdate: boolean): void {
    const id = str(update.toolCallId);
    if (!id) {
      compatAudit.record('qoder', 'parse-error', 'tool update without toolCallId');
      return;
    }
    const rawInput = isRecord(update.rawInput)
      ? { ...(this.toolArgs.get(id) ?? {}), ...update.rawInput }
      : this.toolArgs.get(id);
    if (rawInput) this.toolArgs.set(id, rawInput);

    const status = toolStatus(update.status) ?? (isUpdate ? undefined : 'in_progress');
    // Qoder 的 ACP `kind` 实测恒为 `other`（Read/Edit/Search 都一样）；工具类型在
    // `name` 前缀里（`Edit <path>`），必须一起传下去，否则编辑卡退化成普通行。
    const kind = toolKind(update.kind, str(update.name) ?? str(update.title));
    const title = str(update.title) ?? str(update.name) ?? toolSubject(undefined, rawInput) ?? id;
    const contentInput = toolContent(update, rawInput);
    // 任务书走共享捕获器（与 claude/codex/omp/dsh 同口径；不自己 trim/截断）。
    const captured = captureTaskPrompt(rawInput?.prompt);
    if (captured) {
      contentInput.taskPrompt = captured.taskPrompt;
      if (captured.taskPromptTruncated) contentInput.taskPromptTruncated = true;
    }
    let content = buildToolContent(contentInput);
    const subagent = this.subagentView(rawInput, update, status);
    if (subagent) content = { ...(content ?? {}), subagent };

    // 计划文档：ExitPlanMode 的入参 plan/planText（ACP 把它作为普通工具调用转发）。
    const planText = rawInput ? str(rawInput.plan) ?? str(rawInput.planText) : undefined;
    if (planText && !isUpdate) {
      this.planTextByTool.set(id, planText);
      this.emit({ type: 'plan.document', turnId: this.turnId, text: planText });
    }
    // 原生待办清单：TodoWrite 的 todos 数组（ACP 无独立 plan 帧时仍能投影）。
    if (rawInput && Array.isArray(rawInput.todos)) {
      const entries = planEntries(rawInput.todos.map((td) => {
        const r = isRecord(td) ? td : {};
        return { content: str(r.content) ?? str(r.activeForm) ?? '', status: r.status };
      }));
      if (entries.length) this.emit({ type: 'plan.update', turnId: this.turnId, entries });
    }

    // 终态 = 只能 merge：开卡结构（command/diff/taskPrompt）由 registry 逐键保留，
    // 终态帧只声明本帧新增字段也不会丢（`upsertTool` 的整卡重算只负责渲染，不负责保活）。
    const toolName = str(update.name) ?? str(update.title);
    const locations = toolLocations(update);
    const patch: ToolCardPatch = {
      ...(toolName === undefined ? {} : { toolName }),
      title,
      ...(kind === undefined ? {} : { toolKind: subagent ? 'task' : kind }),
      ...(status === undefined ? {} : { status }),
      ...(content === undefined ? {} : { content }),
      ...(locations === undefined ? {} : { locations }),
    };
    const existing = this.toolCards.get(id);
    const terminal = status === 'completed' || status === 'failed' || status === 'canceled';
    const state: ToolCardState = terminal
      ? existing === undefined
        ? this.toolCards.openAndSettle(id, this.turnId, { ...patch, status })
        : this.toolCards.settle(id, existing.turnId, { ...patch, status })
      : this.toolCards.upsert(id, existing?.turnId ?? this.turnId, patch);
    const card = buildToolCard(
      {
        turnId: this.turnId,
        toolCallId: id,
        ...(state.toolName === undefined ? {} : { toolName: state.toolName }),
        ...(state.title === undefined ? {} : { title: state.title }),
        ...(state.toolKind === undefined ? {} : { toolKind: state.toolKind }),
        status: state.status,
        ...(state.content === undefined ? {} : { content: state.content }),
        ...(state.locations === undefined ? {} : { locations: state.locations }),
      },
      { cwd: this.opts.cwd, settled: this.settledTools, cleanTitle: 'execute-only' },
    );
    if (card) this.emit(card);
    if (status === 'in_progress' || status === 'pending') this.turnWatchdog.holdTool(id);
    else if (status === 'completed' || status === 'failed' || status === 'canceled') {
      this.turnWatchdog.releaseTool(id);
      this.toolArgs.delete(id);
    }
  }

  private subagentView(
    rawInput: Record<string, unknown> | undefined,
    update: Record<string, unknown>,
    status: string | undefined,
  ): NonNullable<ToolCallContent['subagent']> | undefined {
    if (!rawInput) return undefined;
    // 只认 Task/Agent 形态：subagent_type，或「prompt + description」同时在场。
    // **不得**把 run_in_background 当判据 —— 后台 Bash 也有该字段，会被误开成子代理卡。
    const isTask =
      rawInput.subagent_type !== undefined ||
      (typeof rawInput.prompt === 'string' && typeof rawInput.description === 'string');
    if (!isTask) return undefined;
    const agentType = str(rawInput.subagent_type);
    // ACP 的 tool_call_update 没有逐子代理用量契约（rawOutput 是引擎自由形态）——
    // 不把偶发字段当 stats 产出（能力表 stats=unsupported，如实不产）。
    return {
      ...(agentType ? { agentType } : {}),
      ...(status === 'in_progress' || status === 'pending' ? { ids: [] } : {}),
    };
  }

  private handleAgentRequest(msg: JsonRpcRequest): void {
    if (msg.method === 'session/request_permission') {
      this.handlePermissionRequest(msg);
      return;
    }
    // 本端 initialize 时声明了 fs/terminal 均不可用；agent 若仍反向请求，明确拒绝
    // （不静默挂起，也不伪造文件内容）。
    this.channel?.respondError(msg.id, -32601, `Method not supported by this client: ${msg.method}`);
    compatAudit.record('qoder', 'rejected-method', `client-request:${msg.method}`);
  }

  private handlePermissionRequest(msg: JsonRpcRequest): void {
    // 引擎已在跑工具（只是等授权）：排队公告不再成立。
    this.clearQueueNotice();
    const params = isRecord(msg.params) ? msg.params : {};
    const toolCall = isRecord(params.toolCall) ? params.toolCall : {};
    const options = acpPermissionOptions(params.options);
    const requestId = String(msg.id);
    const toolCallId = str(toolCall.toolCallId);
    const title = str(toolCall.title) ?? str(toolCall.name) ?? L('需要授权', 'Permission required');
    const rawInput = isRecord(toolCall.rawInput) ? toolCall.rawInput : undefined;
    const planText = toolCallId ? this.planTextByTool.get(toolCallId) : undefined;
    const body =
      planText ??
      (rawInput ? str(rawInput.command) ?? str(rawInput.description) : undefined) ??
      str(toolCall.contentText);
    const decision = planAcpPermission({
      requestId,
      options,
      title,
      ...(body !== undefined ? { body } : {}),
      ...(planText !== undefined ? { planText } : {}),
      ...(toolCallId ? { toolCallId } : {}),
      turnActive: this.turnActive,
      autoApprove: this.opts.unattended === true,
    });
    if (decision.action === 'cancel') {
      // 回合已收尾 / 无选项：没有承载它的回合，直接 cancelled，不建无人能结算的卡。
      if (decision.reason === 'outside-turn') {
        this.channel?.respond(msg.id, { outcome: { outcome: 'cancelled' } });
        compatAudit.record('qoder', 'protocol-mismatch', 'permission request outside turn', title);
        return;
      }
      if (decision.reason === 'auto-no-allow') {
        this.channel?.respond(msg.id, { outcome: { outcome: 'cancelled' } });
        log.info('engine.qoder', 'permission auto-approved (unattended)', { title, option: undefined });
        return;
      }
      this.channel?.respond(msg.id, { outcome: { outcome: 'cancelled' } });
      compatAudit.record('qoder', 'protocol-mismatch', 'permission request without options', title);
      this.emit({
        type: 'system.notice',
        turnId: this.turnId,
        text: L(`Qoder 审批请求没有可选项，已取消：${title}`, `Qoder permission request had no options and was cancelled: ${title}`),
      });
      return;
    }
    if (decision.action === 'auto') {
      this.channel?.respond(msg.id, { outcome: { outcome: 'selected', optionId: decision.optionId } });
      log.info('engine.qoder', 'permission auto-approved (unattended)', { title, option: decision.optionId });
      return;
    }
    this.pendingPermissions.set(decision.requestId, {
      jsonRpcId: msg.id,
      requestId: decision.requestId,
      options: decision.options,
      isQuestion: false,
    });
    this.pauseWatchdog();
    this.emit({
      type: 'permission.request',
      turnId: this.turnId,
      requestId: decision.requestId,
      isQuestion: false,
      title: decision.title,
      ...(decision.planText ?? decision.body ? { body: decision.planText ?? decision.body } : {}),
      ...(decision.toolCallId ? { toolCallId: decision.toolCallId } : {}),
      ...(decision.planText ? { planReview: true } : {}),
      options: decision.options,
    });
  }

  private cancelPendingPermissions(): void {
    if (this.pendingPermissions.size === 0) return;
    for (const [requestId, p] of this.pendingPermissions) {
      try {
        this.channel?.respond(p.jsonRpcId, { outcome: { outcome: 'cancelled' } });
      } catch {
        /* channel may already be dead */
      }
      this.emit({ type: 'permission.resolved', requestId });
    }
    this.pendingPermissions.clear();
    this.resumeWatchdog();
  }

  private handleExit(info: { code: number | null; signal: NodeJS.Signals | null; stderrTail: string[]; error?: Error }): void {
    if (this.disposed) return;
    this.channel = undefined;
    log.warn('engine.qoder', 'engine exited', {
      code: info.code,
      signal: info.signal,
      stderrTail: info.stderrTail.slice(-8),
    });
    this.cancelPendingPermissions();
    this.emit({ type: 'session.status', status: 'closed', detail: 'engine-exited' });
    if (!this.turnActive) return;
    this.turnError = {
      message: info.error?.message
        ? L(`Qoder 进程异常退出：${info.error.message}`, `Qoder process exited: ${info.error.message}`)
        : L(`Qoder 进程意外退出（code=${String(info.code)}）`, `Qoder process exited unexpectedly (code=${String(info.code)})`),
      code: 'qoder-process-exited',
      transient: true,
    };
    this.finishTurn('error');
  }

  // ---------------------------------------------------------------- 回合状态机

  private startTurn(): void {
    this.turnId += 1;
    this.turnActive = true;
    this.turnDone = undefined;
    this.turnStartAt = Date.now();
    this.turnCancelRequested = false;
    this.turnError = undefined;
    this.pendingProviderError = '';
    this.queueAttempt = 0;
    this.turnUsage.reset();
    this.settledTools.clear();
    this.toolArgs.clear();
    // 新回合起点：主工具卡状态机只服务本回合（跨回合迟到终态走 openAndSettle 兜底）。
    this.toolCards.clear();
    this.planTextByTool.clear();
    this.emit({ type: 'turn.started', turnId: this.turnId });
    this.emit({ type: 'session.status', status: 'running' });
    this.turnWatchdog.arm();
    this.armQueueNotice();
  }

  private waitTurnDone(): Promise<void> {
    if (!this.turnActive) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.turnDone = resolve;
    });
  }

  /** 当前模型是否来自自定义/BYOK provider（测试可注入判定）。 */
  private isByokModel(modelId: string): boolean {
    if (this.opts.isByokModel) return this.opts.isByokModel(modelId);
    return qoderIsByokModel(modelId, this.opts.byokProviderIds);
  }

  /** BYOK 回合排队公告：首个内容/工具/usage 帧即清。
   *
   *  hub 单次 hold 到 300s 才回 429，只发一条 30s 公告会让用户以为卡死；
   *  这里按 30s → 60s → 120s → 300s（之后每 300s）递进续报已等待时长。
   *  文案不写"约 N 秒后重试"——真实预算由 hub 决定，写死只会误导。 */
  private armQueueNotice(): void {
    this.clearQueueNotice();
    if (!this.isByokModel(this.model || this.opts.modelId || '')) return;
    const startedAt = this.turnStartAt;
    let step = 0;
    const tick = (): void => {
      this.queueNoticeTimer = undefined;
      if (!this.turnActive || this.disposed) return;
      const waited = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
      this.emit({
        type: 'system.notice',
        turnId: this.turnId,
        text: this.queueAttempt > 0
          ? L(
              `上游仍在排队（已等待 ${waited} 秒），正在进行第 ${this.queueAttempt} 次自动重试…`,
              `Upstream is still queued (${waited}s elapsed); automatic retry #${this.queueAttempt} is running…`,
            )
          : L(
              `上游模型排队中（已等待 ${waited} 秒），会自动重试，可随时停止`,
              `Upstream model is queued (${waited}s elapsed); it retries automatically. You can stop at any time.`,
            ),
      });
      step += 1;
      const next = QODER_QUEUE_NOTICE_DELAYS_MS[Math.min(step, QODER_QUEUE_NOTICE_DELAYS_MS.length - 1)];
      const t = setTimeout(tick, next);
      t.unref?.();
      this.queueNoticeTimer = t;
    };
    const timer = setTimeout(tick, QODER_QUEUE_NOTICE_DELAYS_MS[0]);
    timer.unref?.();
    this.queueNoticeTimer = timer;
  }

  private clearQueueNotice(): void {
    if (this.queueNoticeTimer) clearTimeout(this.queueNoticeTimer);
    this.queueNoticeTimer = undefined;
  }

  /** agent_message_chunk 的统一出口：provider 错误正文先缓冲，避免写进 transcript。
   *
   *  qodercli 有两种形态：
   *   1. 纯错误正文单独成帧（旧逻辑已覆盖）；
   *   2. 错误正文与真实回答拼在同一个 delta/同一段文本里
   *      （实测：`[Error] You've reached ... Upgrade Now](url)` + 正常回答）。
   *  因此不能只判断"整段是否以错误开头"，必须把开头的错误块剥掉、只下发剩余正文。
   */
  private pushAgentText(text: string): void {
    if (this.pendingProviderError) {
      this.pendingProviderError += text;
      const rest = stripLeadingProviderErrorBlocks(this.pendingProviderError);
      if (rest === this.pendingProviderError) {
        // 不是已知错误块：说明是误判（真实正文恰好以 [Error] 开头），原样补发。
        this.pendingProviderError = '';
        this.emit({ type: 'text.delta', turnId: this.turnId, text: rest });
        return;
      }
      if (!rest) return; // 目前只有错误块，继续等后续分片。
      this.pendingProviderError = '';
      this.emit({ type: 'text.delta', turnId: this.turnId, text: rest });
      return;
    }
    const rest = stripLeadingProviderErrorBlocks(text);
    if (rest !== text) {
      if (rest) this.emit({ type: 'text.delta', turnId: this.turnId, text: rest });
      else this.pendingProviderError = text; // 可能是不完整的错误块，先压住。
      return;
    }
    if (isQoderProviderErrorText(text)) {
      this.pendingProviderError = text;
      return;
    }
    this.emit({ type: 'text.delta', turnId: this.turnId, text });
  }

  /** 成功回合只补发"错误块之后"的真实正文；错误回合直接丢弃。 */
  private flushPendingProviderError(): void {
    const text = this.pendingProviderError;
    this.pendingProviderError = '';
    if (!text) return;
    const rest = stripLeadingProviderErrorBlocks(text);
    if (rest && rest !== text) this.emit({ type: 'text.delta', turnId: this.turnId, text: rest });
  }

  private finishTurn(stopReason: string): void {
    if (!this.turnActive) return;
    // 成功回合才把缓冲的可疑正文补发；错误/取消回合直接丢弃，避免在错误卡上方
    // 再出现一条 qodercli 的 `[Error] ...` 原始正文。
    if (stopReason === 'end_turn' && !this.turnError) {
      this.flushPendingProviderError();
    }
    this.pendingProviderError = '';
    if (stopReason === 'end_turn' && this.queueAttempt > 0) {
      this.emit({
        type: 'system.notice',
        turnId: this.turnId,
        text: L('上游已恢复，自动重试成功', 'Upstream recovered; the automatic retry succeeded.'),
      });
    }
    this.queueAttempt = 0;
    const done = this.turnDone;
    this.turnDone = undefined;
    this.turnActive = false;
    this.turnWatchdog.disarm();
    this.clearQueueNotice();
    this.cancelPendingPermissions();
    const turnId = this.turnId;
    this.turnUsage.setContext({ used: this.contextUsed || undefined, max: this.contextSize || undefined });
    const usage = this.turnUsage.finish();
    const error = this.turnError;
    this.turnError = undefined;
    if (error) {
      // 新分类的文案已是完整用户可读句（含「排队」「额度」语义），不再套引擎前缀 ——
      // 双重前缀会把「上游排队」读成引擎故障。
      const noPrefix = error.code === 'qoder-upstream-queue' || error.code === 'qoder-quota-exhausted';
      this.emit({
        type: 'error',
        turnId,
        source: 'provider',
        message: noPrefix ? error.message : L(`Qoder 引擎错误：${error.message}`, `Qoder engine error: ${error.message}`),
        code: error.code ?? error.message,
        ...(error.transient !== undefined ? { transient: error.transient } : {}),
        ...(error.quotaExhausted !== undefined ? { quotaExhausted: error.quotaExhausted } : {}),
        ...(error.retryMaxAttempts !== undefined ? { retryMaxAttempts: error.retryMaxAttempts } : {}),
        ...(error.retryDelayMs !== undefined ? { retryDelayMs: error.retryDelayMs } : {}),
        ...(error.retryText !== undefined ? { retryText: error.retryText } : {}),
        ...(error.retryDisplayText !== undefined ? { retryDisplayText: error.retryDisplayText } : {}),
        ...(error.raw !== undefined ? { raw: error.raw } : {}),
      });
    }
    this.emit({
      type: 'turn.ended',
      turnId,
      stopReason,
      ...(error?.quotaExhausted ? { quotaExhausted: true } : {}),
      usage,
      durationMs: this.turnStartAt ? Date.now() - this.turnStartAt : undefined,
    });
    this.emit({ type: 'session.status', status: 'idle' });
    done?.();
  }

  private onWatchdogFire(min: number): void {
    if (!this.turnActive) return;
    this.emit({
      type: 'system.notice',
      turnId: this.turnId,
      text: L(
        `Qoder 回合超过 ${min} 分钟无进展，已请求中断`,
        `Qoder turn made no progress for ${min} minutes — requesting cancellation`,
      ),
    });
    this.channel?.notify('session/cancel', { sessionId: this.sessionId });
  }

  private onWatchdogKill(): void {
    if (!this.turnActive) return;
    this.turnError = { message: 'qoder turn watchdog timeout', code: 'qoder-watchdog', transient: true };
    this.finishTurn('error');
    void this.terminate();
  }

  private pauseWatchdog(): void {
    this.turnWatchdog.pause();
  }

  private resumeWatchdog(): void {
    this.turnWatchdog.resume();
  }

  private async terminate(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.clearQueueNotice();
    this.turnWatchdog.disarm();
    this.cancelPendingPermissions();
    const ch = this.channel;
    this.channel = undefined;
    try {
      await ch?.dispose();
    } finally {
      this.emit({ type: 'session.status', status: 'closed', detail: 'engine-exited' });
    }
  }

  // ---------------------------------------------------------------- 模式/配置

  private modeIdForPermission(mode: PermissionMode): string | undefined {
    const candidates =
      mode === 'yolo'
        ? ['bypass_permissions', 'bypassPermissions', 'yolo', 'dangerous']
        : mode === 'auto'
          ? ['auto', 'accept_edits', 'acceptEdits', 'dont_ask', 'dontAsk']
          : ['default', 'ask', 'manual', 'normal'];
    for (const c of candidates) {
      const found = this.modes.find((m) => m.id === c);
      if (found) return found.id;
    }
    // 没有精确命中时：auto 可接受第一个非 plan 的「非 default」档；default 可接受
    // 第一个非 plan 档（ACP 实现可能只给一个中性档）。
    const nonPlan = this.modes.filter((m) => !/plan/i.test(m.id) && !/plan/i.test(m.name));
    if (mode === 'default') return nonPlan[0]?.id;
    return undefined;
  }

  private planModeId(): string | undefined {
    return this.modes.find((m) => m.id === 'plan' || /plan/i.test(m.name))?.id;
  }

  private permissionModesFromAcp(): PermissionMode[] {
    const out: PermissionMode[] = [];
    for (const m of this.modes) {
      if (this.planModeId() === m.id) continue;
      const mapped = permissionForModeId(m.id);
      if (mapped && !out.includes(mapped)) out.push(mapped);
    }
    return out;
  }



  private async applyEffort(effort: string): Promise<void> {
    const opt = this.thinkingOption();
    if (!opt || !opt.values?.includes(effort)) return; // 无该值域 = 不下发（不伪造生效）
    if (opt.currentValue === effort) return;
    const ch = this.requireChannel();
    await ch.request('session/set_config_option', { sessionId: this.sessionId, configId: opt.id, value: effort });
    opt.currentValue = effort;
    this.announceThinking();
  }

  private thinkingOption(): SessionConfigOption | undefined {
    return this.configOptions.find(
      (o) =>
        o.type === 'select' &&
        (o.category === 'thought_level' ||
          o.id === 'reasoning_effort' ||
          /thought|reasoning|effort/i.test(o.id) ||
          /thought|reasoning|effort/i.test(o.name)),
    );
  }

  private modelOption(): SessionConfigOption | undefined {
    return this.configOptions.find(
      (o) => o.type === 'select' && (o.category === 'model' || /model/i.test(o.id) || /model/i.test(o.name)),
    );
  }
}

// ---------------------------------------------------------------- 纯辅助

/** app 权限档 × plan 开关 → qodercli `--permission-mode` 值（与 ACP mode id 同词表）。 */
function cliPermissionMode(planActive: boolean, mode: PermissionMode): string {
  if (planActive) return 'plan';
  if (mode === 'yolo') return 'bypass_permissions';
  if (mode === 'auto') return 'auto';
  return 'default';
}

function permissionForModeId(id: string): PermissionMode | undefined {
  const s = id.toLowerCase();
  if (/plan/.test(s)) return undefined;
  if (/bypass|yolo|danger/.test(s)) return 'yolo';
  if (/auto|accept|dont.?ask|allow/.test(s)) return 'auto';
  if (/default|ask|manual|normal/.test(s)) return 'default';
  return undefined;
}

function parseConfigOptions(raw: unknown): SessionConfigOption[] {
  if (!Array.isArray(raw)) return [];
  const out: SessionConfigOption[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id = str(item.id);
    const name = str(item.name);
    if (!id || !name) continue;
    const type = item.type === 'boolean' ? 'boolean' : 'select';
    const category = str(item.category);
    if (type === 'boolean') {
      out.push({
        id,
        name,
        type,
        ...(category ? { category } : {}),
        currentValue: item.currentValue === true,
      });
      continue;
    }
    const values = selectValues(item.options);
    out.push({
      id,
      name,
      type,
      ...(category ? { category } : {}),
      ...(typeof item.currentValue === 'string' ? { currentValue: item.currentValue } : {}),
      ...(values.length ? { values } : {}),
    });
  }
  return out;
}

function selectValues(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    // 分组形态 { group, name, options: [...] }；平铺形态 { value, name }。
    if (Array.isArray(item.options)) {
      for (const sub of item.options) {
        if (isRecord(sub) && typeof sub.value === 'string') out.push(sub.value);
      }
    } else if (typeof item.value === 'string') {
      out.push(item.value);
    }
  }
  return out;
}

/** 给测试用的内部状态投影（不参与生产路径）。 */
export const __qoderAdapterInternals = {
  parseConfigOptions,
  permissionForModeId,
};
