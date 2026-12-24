/**
 * DshServerHost — 懒启动的单例 `dsh web`（deepseek-harness web profile）宿主。
 *
 * 全部 dsh 会话共享一个 server 进程（dsh web 本身即单 host 多 session 设计）。
 * 生命周期模式沿用 KapServerHost/OpencodeServerHost：starting promise 去重、
 * exit 自清理、退出树杀、父死看门狗、换代等旧进程退出 + onExit 通知 + 懒重启。
 *
 * 0.1.5-rc.1 协议实读的关键事实（rc8 与 0.1.2 旧面均已不存在）：
 * - 就绪信号 = stdout 的 `dsh web: http://127.0.0.1:<port>/?token=<t>` 行
 *  （官方契约：Loader 全量落位后才打印；supervisor 见到该行即可 RPC）。
 *   host.describe 已移除，不再有任何无认证探针 —— 外来实例（用户自跑的
 *   dsh web）因拿不到每进程一换的 token 无法认证，收养逻辑随之移除，
 *   一律自选空闲端口托管 spawn。
 * - 认证 = token 换 dsh-auth Cookie（GET /?token=<t> → 303 + Set-Cookie），
 *   此后全部 POST 与 WS upgrade 带 Cookie（401），Host 头 loopback 过 403 栅栏。
 * - 单条 WS `/api/remote.mux` 多路复用逻辑流：`$events`（宿主广播 + 审批/提问
 *   瀑布 + ready 帧的 clientId —— 应答瀑布的 `$events/result` 必带）与每会话
 *   一条 `session/follow`（快照 + 无缝事件；开流带 assistantStream:true 才收
 *   进程内 assistant-stream 实时帧，服务端心跳 2s 且客户端须回 pong —— ws 库
 *   协议层自动回）。断线同代退避重连、重开全部
 *   逻辑流；服务端开 $events 时先重投未决瀑布，故 WS close 即广播
 *   eventsReset 让 adapter 清掉旧 eventId 的挂起卡（重投以新 eventId 重建）。
 *
 * 协议解析全部在 protocol.ts；解析失败 / 未知帧在这里记 compatAudit。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import WebSocket from 'ws';
import { parseDshJsonUnknown } from './dialect/wireParse';

import { harnessEngineEnv } from '../../devHarness';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import { maskSensitiveInlineText, redactTextUrls } from '../../util/urlRedact';
import { prepareCliSpawnSpec } from '../../platform/cliExecutable';
import { spawnParentWatchdog as spawnDshParentWatchdog } from '../../platform/parentWatchdog';
import { identity as readProcessIdentity } from '../../platform/processIdentity';
import {
  managedChildPathHint,
  registerDarwinManagedChild,
  unregisterDarwinManagedChild,
} from '../../platform/processOwnership';
import { isolateLinuxChildProcess } from '../../platform/linuxChildIsolation';
import { findFreePort } from '../../util/net';
import { compatAudit } from '../compatAudit';
import { reportProtocolIssue } from '../ir';
import { awaitEngineTreeExit, killEngineTree } from '../killTree';
import { EngineStartError } from '../engineError';
import { DshHostRegistry } from './dshHostRegistry';
import { writeDshMcpBridgeFiles } from './dshMcpBridgeScript';
import { DSH_MCP_BRIDGE_VERSION, DSH_MCP_HEALTH_ENDPOINT, parseDshMcpHealthResponse } from './dshMcpConfig';
import {
  DSH_EVENTS_ENDPOINT,
  DSH_EVENTS_OPEN_PAYLOAD,
  DSH_EVENTS_RESULT_ENDPOINT,
  DSH_EVENTS_STREAM_ID,
  DSH_FOLLOW_ENDPOINT,
  DSH_REMOTE_MUX_PATH,
  buildStreamCancel,
  buildStreamOpen,
  dshRpc,
  eventsResultArgs,
  exchangeAuthToken,
  followOpenPayload,
  followStreamId,
  normalizeEventsItem,
  normalizeFollowItem,
  parseStreamMessage,
  subagentFollowOpenPayload,
  subagentFollowStreamId,
  type DshConnection,
  type DshNormalizedEvent,
  type DshSubagentAddressMode,
} from './protocol';
import {
  assertDshProtocolVersion,
  isDshLaunchAvailable,
  resolveDshLaunch,
  assertDshNodeRuntime,
  warmDshProbe,
  type DshResolveInput,
} from './resolveDsh';

// 源码树形态冷启动 = tsx 全量编译依赖树，首跑实测可超 30s（缓存热后 ~10-20s）；
// 适配器外层 DSH_START_DEADLINE_MS 相应放宽，二者保持 ready < start deadline。
const READY_TIMEOUT_MS = 75_000;
/** WS 断线重连退避（同代 server 内）；有订阅者时才重连。 */
const WS_RECONNECT_MIN_MS = 1_000;
const WS_RECONNECT_MAX_MS = 10_000;
/** Windows DeepSeek Harness 桌面端自动更新器只等目标进程退出约 10s；
 *  仅当无活跃订阅者（会话/子代理/目录在途读）时 4s 自动释放（对齐 TaroBird 423108ad）。 */
const DESKTOP_IDLE_RELEASE_MS = 4_000;

/** 已就绪 server 的连接信息 — adapter 据此发 RPC。 */
export interface DshServerInfo {
  /** http://127.0.0.1:PORT（无尾斜杠）。 */
  origin: string;
  /** server 代次 — 进程更替 +1，adapter 据此判断连接失效。 */
  gen: number;
}

/** 会话事件监听器（入参已按 sessionId 归属过滤；eventsReset/streamError 可广播）。 */
export type DshMuxListener = (event: DshNormalizedEvent) => void;

/**
 * 一路 follow 的目标：普通会话，或**子代理子会话**（官方 openChild 同款通道 ——
 * 子会话的投影基线 + durable 事件 + assistant 实时帧全在其上，见
 * `subagentFollowOpenPayload`）。同一代 WS 上多路复用（streamId 分域）。
 */
type DshFollowTarget =
  | { kind: 'session'; sessionId: string }
  | { kind: 'subagent'; parentSessionId: string; childId: string; mode: DshSubagentAddressMode; maxMessages?: number };

/** 台账键：会话 = sessionId 原文（保持既有语义），子代理分域前缀防碰撞。 */
const followKey = (t: DshFollowTarget): string => (t.kind === 'session' ? t.sessionId : `sub:${t.childId}`);
/** 事件标签（`normalizeFollowItem` 的 sessionId 位）：子流用 childId，如实归属。 */
const followLabel = (t: DshFollowTarget): string => (t.kind === 'session' ? t.sessionId : t.childId);

function isDshStderrRootLine(line: string): boolean {
  return /^\s*(?:Error:|error:|YAMLException)|EACCES|ENOTDIR|failed to (?:parse|read|load|apply) overlay/.test(line);
}

/** 把 dsh stderr 压成「根因首行 + 末 6 行栈尾」；纯函数，便于单测。 */
export function formatDshStderrTail(lines: readonly string[]): string {
  const tail = lines.slice(-6);
  const head = lines.find(isDshStderrRootLine);
  return head && !tail.includes(head) ? [head, ...tail].join('\n') : tail.join('\n');
}

/** 只读 wire tap：宿主 ws 的每一帧（已 JSON.parse）原样透传，采集方据此落夹具。
 *  生产不设置 → 零行为变化；实现方**不得**改帧、不得抛错（宿主侧还有 try 兜底）。 */
export interface DshWireTap {
  onOutbound?: (frame: unknown) => void;
  onInbound?: (frame: unknown) => void;
}

/**
 * 给已建的 ws 挂只读 tap：包一层 `send` 记出站，另加一个 `message` 监听记入站。
 * 与适配器/宿主原有监听并存（EventEmitter 多监听器语义），不改收发行为。
 * 返回解绑函数（重连换代时由调用方清理）。
 */
export function attachDshWireTap(
  socket: { send(data: unknown, ...rest: unknown[]): unknown; on(event: string, fn: (...args: unknown[]) => void): unknown },
  tap: DshWireTap,
): () => void {
  const originalSend = socket.send.bind(socket);
  const patchedSend = (data: unknown, ...rest: unknown[]): unknown => {
    try {
      if (typeof data === 'string') tap.onOutbound?.(parseDshJsonUnknown(data));
    } catch {
      /* 采集旁路：坏帧/抛错都不许影响发送 */
    }
    return originalSend(data, ...rest);
  };
  socket.send = patchedSend;
  const onMessage = (data: unknown): void => {
    try {
      const text =
        typeof data === 'string' ? data : Buffer.isBuffer(data) ? data.toString('utf8') : undefined;
      if (text !== undefined) tap.onInbound?.(parseDshJsonUnknown(text));
    } catch {
      /* 同上 */
    }
  };
  socket.on('message', onMessage);
  return () => {
    socket.send = originalSend;
  };
}

/** 内部哨兵错误：本次启动已被调用方显式 stop() 取代，不应再进入 overlay 降级重试。 */
class DshHostSupersededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DshHostSupersededError';
  }
}

/** 内部哨兵错误：环境/端口类致命错误（与 overlay 无关），不应被降级链吞掉或重试 4 次。 */
class DshFatalStartError extends Error {
  constructor(readonly causeError: unknown) {
    super(causeError instanceof Error ? causeError.message : String(causeError));
    this.name = 'DshFatalStartError';
  }
}

class DshMcpUnavailableError extends Error {
  constructor() {
    super('dsh shared MCP gateway/token unavailable for this spawn attempt');
    this.name = 'DshMcpUnavailableError';
  }
}

class DshReadyStartError extends EngineStartError {
  constructor(message: string, readonly diagnostic: string) {
    super(
      {
        source: 'engine',
        cause: 'engine',
        impact: 'blocking',
        phase: 'ready',
        code: 'engine.startup',
      },
      message,
    );
  }
}

function isDshOverlayDiagnostic(diagnostic: string): boolean {
  return /(?:unknown|unrecognized|unexpected|unsupported)[^\n]*--patch\b/i.test(diagnostic)
    || /\bfailed to (?:parse|read|load|apply)\b[^\n]*\boverlay\b/i.test(diagnostic)
    || /\bcs-(?:presets|mcp)\.patch\.yml\b/i.test(diagnostic);
}

function isDshOverlayRejection(err: unknown): boolean {
  if (!(err instanceof EngineStartError) || err.detail.phase !== 'ready') return false;
  return isDshOverlayDiagnostic(err instanceof DshReadyStartError ? err.diagnostic : err.fullMessage);
}

export class DshServerHost {
  private child: ChildProcess | undefined;
  private info: DshServerInfo | undefined;
  /** 本代认证 Cookie（dsh-auth-*；随 server 换代重换）。 */
  private cookie = '';
  private generation = 0;
  private starting: Promise<DshServerInfo> | undefined;
  private startingStopEpoch = -1;
  private watchdog: ChildProcess | undefined;
  private watchdogRespawnTimer: NodeJS.Timeout | undefined;
  private retiring: ChildProcess | undefined;
  private registryChild: ChildProcess | undefined;
  private unregisterRegistry: (() => void) | undefined;
  private readonly stderrTail: string[] = [];
  private stderrPending = '';
  private stderrRootLine = '';
  private stderrOverlayLine = '';
  private readonly exitListeners = new Set<() => void>();
  private readonly hostRetiredListeners = new Set<(retiredGen: number) => void>();
  private stopEpoch = 0;
  private holdsDesktopInstallation = false;
  private desktopHolds = 0;
  private desktopIdleTimer: NodeJS.Timeout | undefined;
  private readonly desktopIdleReleaseMs: number;
  private mcpBridgeReady = false;
  private mcpBridgeProvider: ((upcomingGen: number) => Promise<boolean>) | undefined;

  /** 本次 ensure 用的解析输入（CLI/源码树变化 → 换代重启）。 */
  private inputKey = '';
  private input: DshResolveInput = {};

  // WS 枢纽状态（单连接多逻辑流）
  private ws: WebSocket | undefined;
  /** 只读 wire tap（运行期采集；默认无 → 零行为变化）。 */
  private wireTap: DshWireTap | undefined;
  private wsGen = -1;
  private wsBackoff = WS_RECONNECT_MIN_MS;
  private wsRetry: NodeJS.Timeout | undefined;
  /** follow 订阅的权威台账：followKey → 目标 + 监听器集合（会话与子代理两条域共用）。 */
  private readonly followListeners = new Map<string, { target: DshFollowTarget; listeners: Set<DshMuxListener> }>();
  /** 本代 WS 上已开 follow 流的 streamId → 目标。 */
  private readonly followStreams = new Map<string, DshFollowTarget>();
  /** 未决瀑布 eventId → sessionId（cancel 帧无归属字段，靠它回填）。 */
  private readonly waterfallSessions = new Map<string, string>();
  /** 本代 $events 的 clientId（ready 帧到达后才有；应答瀑布必带）。 */
  private eventsClientId = '';
  private readonly catalogSignalListeners = new Set<(event: string) => void>();
  /** 命令注册表变更（`commands/change`，宿主级无参）订阅者：每个在线会话的命令目录
   *  消费方各拉自己那份 `commands/list`。与目录信号分开成一路 —— 命令注册表变更**不**该
   *  触发模型目录重拉（两者失效面不同）。 */
  private readonly commandSignalListeners = new Set<() => void>();
  /** 插件配置/组合变更（`plugin-manager/changed`，宿主级无 sessionId —— 改动影响
   *  该 profile 的全部会话）订阅者：每个在线会话的适配器据此做**一次性**提示并
   *  复读已选组合包的加载状态（见 DshAdapter 的插件状态回声）。 */
  private readonly pluginSignalListeners = new Set<(reason: string) => void>();

  constructor(
    input: DshResolveInput = {},
    private readonly registry?: DshHostRegistry,
    options?: { warmProbe?: boolean; desktopIdleReleaseMs?: number },
  ) {
    this.input = input;
    this.inputKey = keyOf(input);
    this.desktopIdleReleaseMs = options?.desktopIdleReleaseMs ?? DESKTOP_IDLE_RELEASE_MS;
    // 启动即预热版本探测（异步、失败静默）：跨引擎交接的**同步**可用性闸门要求
    // 「已探到版本」，不预热的话进程内首次切到 dsh 会白降级成文本种子（见 warmDshProbe）。
    // 组合根（src/main/index.ts）在启动时就构造本 host，故这一次覆盖首个交接时机。
    if (options?.warmProbe !== false) warmDshProbe(input);
  }

  get running(): boolean {
    return !!this.info;
  }

  get gen(): number {
    return this.generation;
  }

  get origin(): string {
    return this.info?.origin ?? '';
  }

  /** 设置只读 wire tap（采集用）。可在启动后任意时刻调用；下一次建连生效。 */
  setWireTap(tap: DshWireTap | undefined): void {
    this.wireTap = tap;
  }

  /** 当前连接事实（origin + 认证 Cookie）；未就绪返回 undefined。 */
  conn(): DshConnection | undefined {
    return this.info && this.cookie ? { origin: this.info.origin, cookie: this.cookie } : undefined;
  }

  /** 当前代次 DSH Cordis MCP 桥接插件是否已通过 `csMcp/health` 握手就绪。 */
  isMcpBridgeReady(): boolean {
    return this.mcpBridgeReady;
  }

  /** 注册共享 MCP 网关就绪与代次 token 签发器（由组合根注入）。 */
  setMcpBridgeProvider(provider: ((upcomingGen: number) => Promise<boolean>) | undefined): void {
    this.mcpBridgeProvider = provider;
  }

  /** server 进程/连接更替时的通知（adapter 据此推 error 态 / 结束在途回合）。 */
  onExit(fn: () => void): () => void {
    this.exitListeners.add(fn);
    return () => this.exitListeners.delete(fn);
  }

  /** 宿主代次退役回调（入参为刚退役的 generation，供共享 MCP 路由即时失效旧代 token）。 */
  onHostRetired(fn: (retiredGen: number) => void): () => void {
    this.hostRetiredListeners.add(fn);
    return () => this.hostRetiredListeners.delete(fn);
  }

  /**
   * 取得桌面内置运行时的活动租约（引用计数），防止空闲释放计时器在尚未挂上
   * follow 订阅的启动/恢复/目录在途 RPC 期间停掉宿主。返回幂等释放函数。
   */
  acquireDesktopHold(): () => void {
    this.desktopHolds += 1;
    this.clearDesktopIdleTimer();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.desktopHolds = Math.max(0, this.desktopHolds - 1);
      if (this.desktopHolds === 0) this.scheduleDesktopIdleRelease();
    };
  }

  /** 确保 server 可用（幂等；并发汇合）。解析输入变化时换代重启。
   *  调用方传入的 DshResolveInput 必须完整且同源（见 resolveDsh.dshResolveInput），
   *  否则 keyOf 抖动会在启动窗口内重启宿主并清空刚就绪的连接。 */
  ensure(input?: DshResolveInput): Promise<DshServerInfo> {
    let inputChanged = false;
    if (input) {
      this.input = input;
      const key = keyOf(this.input);
      if (key !== this.inputKey) {
        this.inputKey = key;
        inputChanged = true;
        this.stop();
      }
    }
    if (this.info) {
      // 自有子进程：进程活着即可（exit 回调已负责清理）。
      if (this.child) {
        this.scheduleDesktopIdleRelease();
        return Promise.resolve(this.info);
      }
      this.reset();
      return this.ensure();
    }
    this.clearDesktopIdleTimer();
    const needsRestart = inputChanged || this.startingStopEpoch !== this.stopEpoch;
    if (this.starting && !needsRestart) return this.starting;
    const attemptStopEpoch = this.stopEpoch;
    const startInput: DshResolveInput = { ...this.input };
    const prior = this.starting;
    const next = (async () => {
      if (prior) await prior.catch(() => undefined);
      if (this.stopEpoch !== attemptStopEpoch) {
        throw new DshHostSupersededError('dsh host stopped during startup');
      }
      if (this.info && this.child) return this.info;
      await this.awaitRetirement();
      if (this.stopEpoch !== attemptStopEpoch) {
        throw new DshHostSupersededError('dsh host stopped during startup');
      }
      return this.start(attemptStopEpoch, startInput);
    })();
    this.starting = next;
    this.startingStopEpoch = attemptStopEpoch;
    const clearStarting = (): void => {
      if (this.starting === next) {
        this.starting = undefined;
        this.startingStopEpoch = -1;
        this.scheduleDesktopIdleRelease();
      }
    };
    void next.then(clearStarting, clearStarting);
    return next;
  }

  private async writePresetPatch(input: DshResolveInput = this.input): Promise<string | undefined> {
    const dir = input.presetPatchDir?.trim();
    if (!dir) return undefined;
    try {
      await mkdir(dir, { recursive: true });
      const path = join(dir, 'cs-presets.patch.yml');
      await writeFile(path, DSH_READ_ONLY_PATCH_YAML, 'utf8');
      return path;
    } catch (err) {
      log.warn('dsh.host', 'failed to write read-only preset patch file', { reason: err instanceof Error ? err.name : 'unknown' });
      return undefined;
    }
  }

  private async writeMcpPatch(input: DshResolveInput = this.input): Promise<string | undefined> {
    if (!this.mcpBridgeProvider) return undefined;
    const dir = input.presetPatchDir?.trim();
    if (!dir) return undefined;
    try {
      const { patchPath } = await writeDshMcpBridgeFiles(dir);
      return patchPath;
    } catch (err) {
      log.warn('dsh.host', 'failed to write MCP bridge overlay files', {
        reason: err instanceof Error ? err.name : 'unknown',
      });
      return undefined;
    }
  }

  private async verifyMcpBridgeHealth(origin: string, cookie: string, hostGen: number): Promise<boolean> {
    const call = await dshRpc({ origin, cookie }, DSH_MCP_HEALTH_ENDPOINT, { hostGen }, 5_000).catch(() => undefined);
    const parsed = call?.ok ? parseDshMcpHealthResponse(call.value) : undefined;
    const ready = Boolean(
      parsed?.ok &&
        parsed.matched &&
        parsed.bridgeVersion === DSH_MCP_BRIDGE_VERSION &&
        parsed.hostGen === hostGen,
    );
    if (!ready) {
      const detail = !call
        ? 'rpc-exception'
        : !call.ok
          ? ('transport' in call ? call.transport : `${call.error.code}: ${call.error.message}`)
          : !parsed
            ? 'malformed-response'
            : parsed.bridgeVersion !== DSH_MCP_BRIDGE_VERSION
              ? `bridge-version-mismatch:${parsed.bridgeVersion}`
              : parsed.hostGen !== hostGen
                ? `host-gen-mismatch:${parsed.hostGen}`
                : 'unmatched-or-not-ok';
      compatAudit.record('dsh', 'rejected-method', DSH_MCP_HEALTH_ENDPOINT, detail);
      log.warn('dsh.host', 'dsh MCP bridge health handshake failed; MCP disabled for this host gen', {
        hostGen,
        detail,
      });
    }
    return ready;
  }

  private async start(
    attemptStopEpoch = this.stopEpoch,
    startInput: DshResolveInput = this.input,
  ): Promise<DshServerInfo> {
    const assertNotStopped = (): void => {
      if (this.stopEpoch !== attemptStopEpoch) {
        throw new DshHostSupersededError('dsh host stopped during startup');
      }
    };
    await this.reclaimOrphanedServers(true);
    assertNotStopped();
    const launchAvailable = await isDshLaunchAvailable(startInput);
    assertNotStopped();
    if (!launchAvailable) {
      log.debug('dsh.host', 'dsh CLI not found; skipping server spawn', {
        cliPath: startInput.cliPath || undefined,
        sourceDir: startInput.sourceDir || undefined,
      });
      throw new EngineStartError(
        {
          source: 'client',
          cause: 'environment',
          impact: 'blocking',
          phase: 'spawn',
          code: 'cli.not-found',
        },
        L(
          '未找到 dsh CLI。请安装 dsh，或在设置中配置 CLI 路径 / 源码目录。',
          'dsh CLI not found. Install dsh or configure the CLI path / source dir in Settings.',
        ),
      );
    }
    // 协议版本闸口：0.1.3-alpha.1 起会话流换面（assistant-stream 实时帧、
    // assistant/message settlement、斜杠错误码、submittedAttachments）——
    // 更旧的 server 会在 follow 与 commands 上直接失败，提前给可读错误。
    await assertDshProtocolVersion(startInput);
    assertNotStopped();
    const [patchPath, mcpPatchPath] = await Promise.all([
      this.writePresetPatch(startInput),
      this.writeMcpPatch(startInput),
    ]);
    assertNotStopped();
    return this.spawnWithOverlayFallback(patchPath, mcpPatchPath, attemptStopEpoch, startInput);
  }

  /**
   * 拆分只读预设 overlay 与 MCP 桥接 overlay 的降级链（Blocker 6）：
   *   1. 优先双 `--patch` 共挂；
   *   2. 双挂失败先摘除 preset patch 保 MCP 桥接（只读 sidechat 仍由 `/permission read-only` 兜底 fail-closed）；
   *   3. MCP 桥接本身失败再回退为仅 preset（或无 patch）启动，明确置 `mcpBridgeReady = false` 不伪称可用。
   * 仅明确的 --patch / overlay 拒绝记兼容降级；MCP 准备失败只摘除 MCP；普通启动失败直接透出。
   */
  private async spawnWithOverlayFallback(
    patchPath: string | undefined,
    mcpPatchPath: string | undefined,
    attemptStopEpoch = this.stopEpoch,
    startInput: DshResolveInput = this.input,
  ): Promise<DshServerInfo> {
    const ensureNotStopped = async (): Promise<void> => {
      if (this.stopEpoch !== attemptStopEpoch) {
        throw new DshHostSupersededError('dsh host stopped during startup');
      }
      await this.awaitRetirement();
      if (this.stopEpoch !== attemptStopEpoch) {
        throw new DshHostSupersededError('dsh host stopped during startup');
      }
    };
    const unwrapFatal = (err: unknown): never => {
      if (err instanceof DshFatalStartError) throw err.causeError;
      throw err;
    };
    if (!patchPath && !mcpPatchPath) {
      try {
        return await this.spawnOnce([], false, attemptStopEpoch, startInput);
      } catch (err) {
        return unwrapFatal(err);
      }
    }
    if (patchPath && mcpPatchPath) {
      try {
        return await this.spawnOnce(['--patch', patchPath, '--patch', mcpPatchPath], true, attemptStopEpoch, startInput);
      } catch (err) {
        if (err instanceof DshHostSupersededError) throw err;
        if (err instanceof DshFatalStartError) throw err.causeError;
        if (err instanceof DshMcpUnavailableError) {
          mcpPatchPath = undefined;
          this.mcpBridgeReady = false;
          log.warn('dsh.host', 'dsh MCP bridge unavailable; starting without MCP overlay', { mcpUnavailable: true });
        } else {
          if (!isDshOverlayRejection(err)) throw err;
          compatAudit.record('dsh', 'rejected-method', 'preset-patch-overlay', err instanceof Error ? err.name : 'unknown');
          log.warn('dsh.host', 'dsh web failed with preset + MCP overlays; retrying with MCP overlay only', {
            overlayFailed: true,
          });
        }
      }
    }
    if (mcpPatchPath) {
      await ensureNotStopped();
      try {
        return await this.spawnOnce(['--patch', mcpPatchPath], true, attemptStopEpoch, startInput);
      } catch (err) {
        if (err instanceof DshHostSupersededError) throw err;
        if (err instanceof DshFatalStartError) throw err.causeError;
        if (err instanceof DshMcpUnavailableError) {
          mcpPatchPath = undefined;
          this.mcpBridgeReady = false;
          log.warn('dsh.host', 'dsh MCP bridge unavailable; starting without MCP overlay', { mcpUnavailable: true });
        } else {
          if (!isDshOverlayRejection(err)) throw err;
          compatAudit.record('dsh', 'rejected-method', 'mcp-bridge-overlay', err instanceof Error ? err.name : 'unknown');
          log.warn('dsh.host', 'dsh web failed with MCP bridge overlay; retrying without MCP overlay', {
            mcpOverlayFailed: true,
          });
        }
      }
    }
    if (patchPath) {
      await ensureNotStopped();
      try {
        return await this.spawnOnce(['--patch', patchPath], false, attemptStopEpoch, startInput);
      } catch (err) {
        if (err instanceof DshHostSupersededError) throw err;
        if (err instanceof DshFatalStartError) throw err.causeError;
        if (!isDshOverlayRejection(err)) throw err;
        compatAudit.record('dsh', 'rejected-method', 'preset-patch-overlay', err instanceof Error ? err.name : 'unknown');
        log.warn('dsh.host', 'dsh web failed with read-only preset overlay; restarting without patch', {
          overlayFailed: true,
        });
      }
    }
    await ensureNotStopped();
    try {
      return await this.spawnOnce([], false, attemptStopEpoch, startInput);
    } catch (err) {
      return unwrapFatal(err);
    }
  }

  private async spawnOnce(
    extraLauncherArgs: string[],
    expectMcpBridge = false,
    attemptStopEpoch = this.stopEpoch,
    startInput: DshResolveInput = this.input,
  ): Promise<DshServerInfo> {
    const attemptGen = this.generation + 1;
    let preparedTokenGen: number | undefined;
    let child: ChildProcess | undefined;
    try {
      if (this.stopEpoch !== attemptStopEpoch) {
        throw new DshHostSupersededError('dsh host stopped before spawn');
      }
      if (expectMcpBridge && this.mcpBridgeProvider) {
        let prepared: boolean;
        try {
          prepared = await this.mcpBridgeProvider(attemptGen);
        } catch {
          throw new DshMcpUnavailableError();
        }
        if (this.stopEpoch !== attemptStopEpoch) {
          if (prepared) preparedTokenGen = attemptGen;
          throw new DshHostSupersededError('dsh host stopped during MCP bridge preparation');
        }
        if (!prepared) {
          throw new DshMcpUnavailableError();
        }
        preparedTokenGen = attemptGen;
      }
      // 托管 spawn：显式传自选空闲端口（不抢默认 3080），--no-open 免弹浏览器。
      let port: number;
      try {
        port = await findFreePort();
      } catch (err) {
        throw new DshFatalStartError(err);
      }
      if (this.stopEpoch !== attemptStopEpoch) {
        throw new DshHostSupersededError('dsh host stopped before spawn');
      }
      const spec = resolveDshLaunch(startInput, ['web', ...extraLauncherArgs, '--port', String(port), '--no-open']);
      // 源码树形态：系统 Node 版本闸口（0.2.1-rc.2 起 engines >=24.9；不达标抛可读错）。
      if (spec.requiresNodeCheck) {
        try {
          await assertDshNodeRuntime(spec.command, spec.env);
        } catch (err) {
          throw new DshFatalStartError(err);
        }
      }
      if (this.stopEpoch !== attemptStopEpoch) {
        throw new DshHostSupersededError('dsh host stopped before spawn');
      }
      if (this.generation + 1 !== attemptGen) {
        throw new Error('dsh host generation changed before spawn');
      }
      const baseEnv = harnessEngineEnv('dsh', spec.env ?? process.env);
      const childEnv = expectMcpBridge ? { ...baseEnv, CS_DSH_MCP_HOST_GEN: String(attemptGen) } : baseEnv;
      const spawnSpec = prepareCliSpawnSpec(spec);
      const spawned = spawn(spawnSpec.command, spawnSpec.args, {
        cwd: spawnSpec.cwd,
        shell: spawnSpec.shell ?? false,
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: childEnv,
      });
      child = spawned;
      this.child = spawned;
      this.holdsDesktopInstallation = spec.installType === 'bundled';
      const childPid = spawned.pid;
      if (childPid) {
        registerDarwinManagedChild({
          pid: childPid,
          pathHint: managedChildPathHint(spec.command, spec.args, 'dsh'),
          kind: 'dsh-server',
        });
      }
      if (childPid) {
        void isolateLinuxChildProcess({ pid: childPid, kind: 'engine-host', tag: 'dsh' });
      }
      if (childPid) {
        this.attachWatchdog(spawned);
      }
      this.stderrTail.length = 0;
      this.stderrPending = '';
      this.stderrRootLine = '';
      this.stderrOverlayLine = '';
      log.info('dsh.host', 'dsh web spawned', { command: spec.label, port, pid: childPid });

      spawned.stderr!.setEncoding('utf8');
      spawned.stderr!.on('data', (d: string) => this.appendStderrChunk(d));
      spawned.once('error', () => {
        if (childPid) unregisterDarwinManagedChild(childPid);
      });
      spawned.once('exit', (code) => {
        if (childPid) unregisterDarwinManagedChild(childPid);
        if (this.registryChild === spawned) {
          this.unregisterRegistry?.();
          this.unregisterRegistry = undefined;
          this.registryChild = undefined;
        }
        log.warn('dsh.host', 'dsh web exited', { code, stderrTail: this.stderrHeadTail().replace(/\n/g, ' | ') });
        if (this.child === spawned) {
          if (this.info) {
            this.reset();
          } else {
            this.stopWatchdog();
            this.clearDesktopIdleTimer();
            this.holdsDesktopInstallation = false;
            this.child = undefined;
            this.cookie = '';
            this.mcpBridgeReady = false;
          }
        }
      });
      const ready = this.waitReadyLine(spawned);
      void ready.catch(() => undefined);
      if (this.registry && spawned.pid) {
        try {
          const unregister = await this.registry.register(spawned.pid, port);
          if (spawned.exitCode !== null || spawned.signalCode !== null) {
            unregister();
          } else if (this.stopEpoch !== attemptStopEpoch || this.child !== spawned) {
            spawned.once('exit', () => unregister());
          } else {
            this.registryChild = spawned;
            this.unregisterRegistry = unregister;
          }
        } catch (err) {
          log.warn('dsh.host', 'dsh host registration failed', { pid: spawned.pid }, err);
        }
      }
      if (this.stopEpoch !== attemptStopEpoch) {
        throw new DshHostSupersededError('dsh host stopped during registration');
      }

      // 就绪 = stdout 出现 `dsh web: <authenticatedUrl>` 行（官方契约）→ 取 token
      // 换 Cookie。认证落位即就绪（provider 注册滞后由 llm/adapters-updated 信号补）。
      const origin = `http://127.0.0.1:${port}`;
      const token = await ready;
      if (this.stopEpoch !== attemptStopEpoch) {
        throw new DshHostSupersededError('dsh host stopped while waiting for ready line');
      }
      const cookie = await this.exchangeCookie(origin, token, () => this.stopEpoch !== attemptStopEpoch || this.child !== spawned);
      if (this.stopEpoch !== attemptStopEpoch) {
        throw new DshHostSupersededError('dsh host stopped during auth handshake');
      }
      if (this.child !== spawned || this.generation + 1 !== attemptGen) {
        throw new Error('dsh web exited during auth handshake');
      }
      const bridgeReady = expectMcpBridge
        ? await this.verifyMcpBridgeHealth(origin, cookie, attemptGen)
        : false;
      if (this.stopEpoch !== attemptStopEpoch) {
        throw new DshHostSupersededError('dsh host stopped during MCP bridge handshake');
      }
      if (this.child !== spawned || this.generation + 1 !== attemptGen) {
        throw new Error('dsh web exited during MCP bridge handshake');
      }
      this.generation = attemptGen;
      this.cookie = cookie;
      this.mcpBridgeReady = bridgeReady;
      this.info = { origin, gen: attemptGen };
      log.info('dsh.host', 'dsh web ready', { origin, gen: this.generation, mcpBridgeReady: this.mcpBridgeReady });
      this.openWs(); // 有订阅者时随就绪开流（懒订阅发生在 server 未起时）
      return this.info;
    } catch (err) {
      if (child) {
        if (this.child === child) {
          this.child = undefined;
          this.holdsDesktopInstallation = false;
          this.clearDesktopIdleTimer();
        }
        this.stopWatchdog();
        this.retire(child);
      }
      if (preparedTokenGen !== undefined && this.info?.gen !== preparedTokenGen) {
        this.notifyHostRetired(preparedTokenGen);
      }
      if (this.stopEpoch !== attemptStopEpoch && !(err instanceof DshHostSupersededError)) {
        throw new DshHostSupersededError('dsh host stopped during startup');
      }
      throw err;
    }
  }

  private appendStderrLine(line: string): void {
    if (!line.trim()) return;
    if (!this.stderrRootLine && isDshStderrRootLine(line)) this.stderrRootLine = line;
    if (!this.stderrOverlayLine && isDshOverlayDiagnostic(line)) this.stderrOverlayLine = line;
    this.stderrTail.push(line);
    if (this.stderrTail.length > 40) this.stderrTail.shift();
  }

  private appendStderrChunk(chunk: string): void {
    const lines = `${this.stderrPending}${chunk}`.split(/\r?\n/);
    this.stderrPending = lines.pop() ?? '';
    for (const line of lines) this.appendStderrLine(line);
  }

  private flushStderr(): void {
    const pending = this.stderrPending;
    this.stderrPending = '';
    if (pending) this.appendStderrLine(pending);
  }

  private stderrDiagnosticLines(): string[] {
    return [...new Set([this.stderrRootLine, this.stderrOverlayLine, ...this.stderrTail].filter(Boolean))];
  }

  /** 失败正文：保留根因首行 + 末 6 行栈尾，避免长 Node stack 把 `failed to parse overlay` 丢掉。 */
  private stderrHeadTail(): string {
    return formatDshStderrTail(this.stderrDiagnosticLines());
  }

  /** 等 stdout 就绪行并取 token；close 后 stderr 已排空，再构造提前退出错误。 */
  private waitReadyLine(child: ChildProcess): Promise<string> {
    return new Promise((resolve, reject) => {
      const deadline = Date.now() + READY_TIMEOUT_MS;
      let buf = '';
      let settled = false;
      const timer = setInterval(() => {
        if (Date.now() > deadline) fail(L('dsh web 启动超时', 'dsh web startup timed out'));
      }, 500);
      timer.unref?.();
      const fail = (msg: string): void => {
        if (settled) return;
        settled = true;
        clearInterval(timer);
        reject(new DshReadyStartError(`${msg}\n${this.stderrHeadTail()}`, this.stderrDiagnosticLines().join('\n')));
      };
      const onError = (err: Error): void => {
        if (settled) return;
        settled = true;
        clearInterval(timer);
        reject(
          new EngineStartError(
            {
              source: 'client',
              cause: 'environment',
              impact: 'blocking',
              phase: 'spawn',
              code: err.message.includes('EACCES') ? 'cli.not-executable' : 'cli.not-found',
            },
            L(`无法启动 dsh CLI：${err.message}`, `Failed to launch the dsh CLI: ${err.message}`),
          ),
        );
      };
      child.once('error', onError);
      const onData = (d: string): void => {
        // 就绪后保持消费（排水）：stdout 无消费者时 pipe 缓冲积满会卡住子进程。
        if (settled) return;
        buf += d;
        const m = /^dsh web: (\S+)/m.exec(buf);
        if (!m) return;
        settled = true;
        clearInterval(timer);
        buf = '';
        let token: string | null = null;
        try {
          token = new URL(m[1]!).searchParams.get('token');
        } catch {
          token = null;
        }
        if (!token) {
          reject(new Error(L('dsh web 就绪行缺少 token（协议漂移？）', 'dsh web ready line carries no token (protocol drift?)')));
          return;
        }
        resolve(token);
      };
      child.stdout!.setEncoding('utf8');
      child.stdout!.on('data', onData);
      child.once('close', () => {
        this.flushStderr();
        fail(L('dsh web 提前退出', 'dsh web exited early'));
      });
    });
  }

  /** token 换 Cookie（小幅重试：就绪行刚打印时 / 路由挂载竟态的兜底）。 */
  private async exchangeCookie(origin: string, token: string, shouldAbort?: () => boolean): Promise<string> {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (shouldAbort?.()) {
        throw new Error('dsh web auth exchange aborted');
      }
      const cookie = await exchangeAuthToken(origin, token);
      if (shouldAbort?.()) {
        throw new Error('dsh web auth exchange aborted');
      }
      if (cookie) return cookie;
      await new Promise((r) => setTimeout(r, 300));
    }
    throw new Error(L('dsh web 认证交换失败（token 换 Cookie 未获 303）', 'dsh web auth exchange failed (token exchange did not return a cookie)'));
  }

  // ------------------------------------------------------------- WS 枢纽

  /**
   * 订阅本会话的归一化事件（follow 流；按 sessionId 过滤）。惰性开 WS，同代
   * 共享一条；断线在同代内自动退避重连（重开全部逻辑流：$events 重投未决
   * 瀑布、follow 以快照续传）。返回退订函数。
   */
  subscribeSession(sessionId: string, listener: DshMuxListener): () => void {
    return this.subscribeTarget({ kind: 'session', sessionId }, listener);
  }

  /**
   * 订阅一个**子代理子会话**（官方 openChild 同款通道）：打开快照即携子会话投影
   * （modelSelection 权威路由 / tokenUsage / turnOutline），随后实时续传 durable
   * 事件与 assistant 增量帧 —— 子代理**运行中**的模型/过程/用量全来自这里。
   *
   * 与 `subscribeSession` 同一条 WS、同一套生命周期（惰性开、断线重连重开、
   * 无订阅者时关 WS 收尾）。服务端会校验 child 是本 parent 的 `origin:'subagent'`
   * 子会话；拒绝以流错误（`streamError`）下发，调用方据此收掉该子流。
   */
  subscribeSubagent(
    parentSessionId: string,
    childId: string,
    mode: DshSubagentAddressMode,
    listener: DshMuxListener,
    maxMessages?: number,
  ): () => void {
    return this.subscribeTarget(
      { kind: 'subagent', parentSessionId, childId, mode, ...(maxMessages === undefined ? {} : { maxMessages }) },
      listener,
    );
  }

  /**
   * 读一次子代理子会话的**开流快照**（`subscribeSubagent` 的只读用法：打开快照即携
   * 最近窗口的历史事件），拿到首个 `followSnapshot` 帧后**立即退订**并返回
   * `{cursor, events}`。
   *
   * 为什么读完就退订：`subscribeTarget` 的收尾（关逻辑流 + 无订阅者时关 WS）只在
   * 监听器清零时触发。本方法的调用方（事后回看子代理过程）只要那批历史事件、不需要
   * 续传，留着订阅就是白养一条常驻 follow 流并让共享 WS 永不收尾。
   *
   * 失败一律以 `null` 表达、**绝不外抛**：这是**读**路径，调用方本就有降级面
   * （读不到 = 卡面显示「未获得执行过程」），把可预期的读失败变成异常只会把降级
   * 变成事故。超时、`streamError`（服务端拒了这条地址 / 通道级错误）、以及任何
   * **先于快照**到达的帧（断线广播 `eventsReset` 等）都按「读不到」处理。
   *
   * 复用共享通道的固有语义：同一 childId 若已有在开的 follow 流（适配器的实时流），
   * 复用不会重发快照（`openFollow` 幂等跳过），此时本方法只能等下一条帧 —— 等不到
   * 就是 `null`。
   */
  async readSubagentSnapshot(
    parentSessionId: string,
    childId: string,
    mode: DshSubagentAddressMode,
    timeoutMs = 15_000,
    maxMessages?: number,
  ): Promise<{ cursor: number; events: DshNormalizedEvent[]; hasMore: boolean } | null> {
    // **读路径也必须自己拉起 server**：本方法的调用方是「用户点开某个子代理看过程」，
    // 与 buildAdapter 不同 —— 冷启动窗口内（源码树形态 ensure 实测可超 30s）卡面已经
    // 可从磁盘恢复并渲染，此时 info 为空。旧实现直接返回 null，而终态成员的模态**不再
    // 轮询**（ExecTranscriptModalHost 只对 live 续排）→ 用户看到一次「读取失败」就永久
    // 停在那里，只能关窗重开。这里 await ensure 把那一窗口变成一次真实的等待。
    // ensure 失败（无 CLI / 启动超时）仍走下面的降级，绝不外抛。
    await this.ensure().catch(() => undefined);
    // 宿主未就绪 / 已 stop 的等价判据（本类没有 disposed 标志位：`stop()` 与子进程
    // 退出的 `reset()` 都只清 info）。此时订阅只会挂进台账而开不出 WS（`openWs` 无
    // info 即返回），白等一个超时窗口，直接按读不到返回。
    if (!this.info) return null;
    return new Promise((resolve) => {
      // **单次结算闸**：超时之后迟到的快照、结算之后紧随的 streamError，都必须被它
      // 挡掉 —— 否则会出现「已退订却又去 resolve 第二次」的账（Promise 只认首次，
      // 但重复退订 / 重复留痕会破坏「退订恰好一次」这条不变量）。
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      // 退订句柄先占位再回填：settle 的**每条**路径都要能退订，包括订阅返回之前就到
      // 达的极早帧（当前实现不会同步回调，但不把正确性押在这个前提上）。
      let unsubscribe: () => void = () => {};
      const settle = (value: { cursor: number; events: DshNormalizedEvent[]; hasMore: boolean } | null): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        // 退订必须发生在每条出口上（resolve / 超时 / 错误）：漏一次就把这条 follow 流
        // 连同共享 WS 永久挂在台账里 —— 宿主进程内再无第二处能收回它。
        unsubscribe();
        resolve(value);
      };
      const off = this.subscribeSubagent(parentSessionId, childId, mode, (event) => {
        if (settled) return;
        if (event.kind === 'followSnapshot') {
          // `hasMore` 原样带出（缺省 = 服务端没声明截断）：调用方据此如实标 tooLarge，
          // 丢掉它会把「只看到尾部」伪装成「这就是全部」。
          settle({ cursor: event.cursor, events: event.events, hasMore: event.hasMore === true });
          return;
        }
        // 首帧不是快照 = 本次读没有数据面：地址被拒（非本 parent 的子会话 / 子会话
        // 不在）属协议级降级，与适配器实时流同款留痕，便于诊断面板看见漂移。
        if (event.kind === 'streamError') {
          log.warn('dsh.host', 'subagent snapshot read rejected', { childId, message: event.message });
          compatAudit.record('dsh', 'rejected-method', 'session/follow(subagent)', event.message);
        }
        settle(null);
      }, maxMessages);
      unsubscribe = off;
      // 订阅返回前就已结算（当前实现不会同步回调）：迟到的句柄就地退订 —— 上面那次
      // settle 退的是占位空函数，不退这一下，这条流会永远留在台账里。
      if (settled) off();
      timer = setTimeout(() => {
        log.warn('dsh.host', 'subagent snapshot read timed out', { childId, timeoutMs });
        settle(null);
      }, timeoutMs);
      timer.unref?.();
    });
  }

  private subscribeTarget(target: DshFollowTarget, listener: DshMuxListener): () => void {
    const key = followKey(target);
    let reg = this.followListeners.get(key);
    if (!reg) this.followListeners.set(key, (reg = { target, listeners: new Set() }));
    reg.listeners.add(listener);
    this.clearDesktopIdleTimer();
    this.openWs();
    // WS 已在开：直接补开本目标的 follow 流（onOpen 重开路径只覆盖既有台账）。
    if (this.ws && this.wsGen === this.generation && this.ws.readyState === WebSocket.OPEN) {
      this.openFollow(target);
    }
    return () => {
      const r = this.followListeners.get(key);
      if (!r) return;
      r.listeners.delete(listener);
      if (r.listeners.size === 0) {
        this.followListeners.delete(key);
        this.closeFollow(target);
      }
      // 无任何订阅者（会话/子代理流 + 目录/命令信号）= 无活面：关 WS，下个会话来了重开。
      if (!this.hasLiveSubscribers()) this.closeWs();
      if (this.followListeners.size === 0) this.scheduleDesktopIdleRelease();
    };
  }

  /**
   * 订阅宿主级目录失效信号（llm/adapters-updated / settings/document-updated，
   * 经 $events emit 转发）。provider 注册落位晚于就绪（实测 ~2s），目录消费方
   * 靠此信号重拉而非轮询（dsh 官方 UI 同）。返回退订函数。
   */
  onCatalogSignal(fn: (event: string) => void): () => void {
    this.catalogSignalListeners.add(fn);
    this.openWs();
    return () => {
      this.catalogSignalListeners.delete(fn);
      if (!this.hasLiveSubscribers()) this.closeWs();
    };
  }

  /**
   * 订阅**命令注册表变更**信号（`commands/change`，宿主级无参 emit；插件注册/注销
   * 斜杠命令时广播）。返回退订函数。
   *
   * 为什么不并进 `onCatalogSignal`：模型目录与命令注册表是两个失效面 —— 并成一路会
   * 让每次插件装卸都白拉一次模型目录（`session/modelCatalog` 是重活）。
   */
  onCommandsChanged(fn: () => void): () => void {
    this.commandSignalListeners.add(fn);
    this.openWs();
    return () => {
      this.commandSignalListeners.delete(fn);
      if (!this.hasLiveSubscribers()) this.closeWs();
    };
  }

  /**
   * 订阅**插件配置/组合变更**信号（`plugin-manager/changed`，宿主级 emit；管理器
   * 每次包/组合操作收尾都发）。返回退订函数。`reason` 只作归因，消费方不得据此
   * 反推「是否真变更」。
   *
   * 为什么独立成一路：命令注册表与插件拓扑是两个面 —— 插件装卸**可能**顺带改命令
   * 目录（另有 commands/change 那条信号负责），但「已配置插件加载失败」只有这条路
   * 能触发复读（契约 311：能力/状态判定不得靠本地硬编码分支）。
   */
  onPluginsChanged(fn: (reason: string) => void): () => void {
    this.pluginSignalListeners.add(fn);
    this.openWs();
    return () => {
      this.pluginSignalListeners.delete(fn);
      if (!this.hasLiveSubscribers()) this.closeWs();
    };
  }

  /** WS 是否仍有活订阅面（follow 流 / 目录信号 / 命令信号 / 插件信号任一）。关 WS 与
   *  退避重连共用此判据 —— 漏算任一路会让「还有订阅者却关了 WS」（信号永久收不到）。 */
  private hasLiveSubscribers(): boolean {
    return (
      this.followListeners.size > 0 ||
      this.catalogSignalListeners.size > 0 ||
      this.commandSignalListeners.size > 0 ||
      this.pluginSignalListeners.size > 0
    );
  }

  /**
   * 应答一个未决瀑布（approval/question）：POST /api/$events/result，
   * clientId 用本代 ready 帧值。WS 断开/换代中无 clientId —— 直接失败
   * （服务端幂等无视迟到应答；重连后瀑布会以新 eventId 重投）。
   */
  async respondEvent(eventId: string, outcome: Record<string, unknown>): Promise<{ ok: boolean; reason?: string }> {
    const conn = this.conn();
    const clientId = this.eventsClientId;
    if (!conn || !clientId) return { ok: false, reason: 'events stream not ready' };
    const call = await dshRpc(conn, DSH_EVENTS_RESULT_ENDPOINT, eventsResultArgs(clientId, eventId, outcome));
    if (!call.ok) {
      return { ok: false, reason: 'transport' in call ? call.transport : `${call.error.code}: ${call.error.message}` };
    }
    this.waterfallSessions.delete(eventId);
    return { ok: true };
  }

  private openWs(): void {
    if (!this.info) return;
    if (!this.hasLiveSubscribers()) return;
    if (this.ws && this.wsGen === this.generation) return;
    if (this.wsRetry) {
      clearTimeout(this.wsRetry);
      this.wsRetry = undefined;
    }
    const gen = this.generation;
    const url = `${this.info.origin.replace(/^http/, 'ws')}${DSH_REMOTE_MUX_PATH}`;
    const ws = new WebSocket(url, { headers: { Cookie: this.cookie } });
    this.ws = ws;
    this.wsGen = gen;
    if (this.wireTap) attachDshWireTap(ws as unknown as Parameters<typeof attachDshWireTap>[0], this.wireTap);
    ws.on('open', () => {
      this.wsBackoff = WS_RECONNECT_MIN_MS;
      this.eventsClientId = '';
      this.followStreams.clear();
      log.info('dsh.host', 'remote mux connected', { gen, url });
      // 先开 $events（宿主广播 + 瀑布；服务端先重投未决瀑布再发 ready），
      // 再按台账重开全部 follow（会话流与子代理流同一循环 —— 这是「断线后子代理
      // 过程流不断档」的关键：重开后快照续传 + 调用方的 seq 去重台账接上）。
      ws.send(buildStreamOpen(DSH_EVENTS_STREAM_ID, DSH_EVENTS_ENDPOINT, DSH_EVENTS_OPEN_PAYLOAD));
      for (const reg of this.followListeners.values()) this.openFollow(reg.target);
    });
    ws.on('message', (data: WebSocket.RawData) => {
      if (typeof data !== 'string' && !Buffer.isBuffer(data)) return; // 协议只发文本帧
      const text = Buffer.isBuffer(data) ? data.toString('utf8') : data;
      const msg = parseStreamMessage(text);
      if (!msg) {
        compatAudit.record('dsh', 'parse-error', 'mux:frame', text.slice(0, 500));
        return;
      }
      if (msg.type === 'error' || msg.type === 'end') {
        // 逻辑流终结：error = 业务失败（session-not-found 等）；end 对
        // follow/$events 都是异常（它们只在取消时结束）——按流错误上抛。
        const message = msg.type === 'error' ? `${msg.code}: ${msg.message}` : 'stream ended unexpectedly';
        if (msg.streamId === DSH_EVENTS_STREAM_ID) {
          log.warn('dsh.host', '$events stream terminated', { message });
          for (const reg of this.followListeners.values()) for (const fn of [...reg.listeners]) fn({ kind: 'streamError', message });
          return;
        }
        const target = this.followStreams.get(msg.streamId);
        this.followStreams.delete(msg.streamId);
        const sessionId = target ? followLabel(target) : undefined;
        log.warn('dsh.host', 'follow stream terminated', { sessionId, kind: target?.kind, message });
        this.deliver(target, { kind: 'streamError', sessionId, message });
        return;
      }
      if (msg.streamId === DSH_EVENTS_STREAM_ID) {
        this.handleEventsItem(msg.value);
        return;
      }
      const target = this.followStreams.get(msg.streamId);
      if (!target) return; // 迟到帧（已退订）
      let event: DshNormalizedEvent | null;
      try {
        event = normalizeFollowItem(followLabel(target), msg.value);
      } catch {
        compatAudit.record('dsh', 'parse-error', 'follow:item', text.slice(0, 500));
        return;
      }
      if (!event) return; // 已知静默帧
      if (event.kind === 'unknown') {
        reportProtocolIssue({ kind: 'unknown', engine: 'dsh', detail: event.frameType, raw: event.raw });
        return;
      }
      this.deliver(target, event);
    });
    ws.on('close', (code: number, reasonBuf: Buffer) => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      this.wsGen = -1;
      this.eventsClientId = '';
      this.followStreams.clear();
      this.waterfallSessions.clear();
      // 旧 eventId 全废：清未决瀑布卡，重连后服务端以新 eventId 重投。
      for (const reg of this.followListeners.values()) for (const fn of [...reg.listeners]) fn({ kind: 'eventsReset' });
      // 同代内断线：有订阅者才退避重连（server 换代由 ensure/subscribe 路径重开）。
      if (this.hasLiveSubscribers() && this.info && this.generation === gen) {
        const wait = this.wsBackoff;
        this.wsBackoff = Math.min(this.wsBackoff * 2, WS_RECONNECT_MAX_MS);
        const rawReason = Buffer.isBuffer(reasonBuf) ? reasonBuf.toString('utf8') : String(reasonBuf ?? '');
        const reason = maskSensitiveInlineText(redactTextUrls(rawReason, 'full'))
          .replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ')
          .trim()
          .slice(0, 200);
        log.warn('dsh.host', 'remote mux closed; reconnecting', {
          gen,
          waitMs: wait,
          code,
          ...(reason ? { reason } : {}),
        });
        this.wsRetry = setTimeout(() => {
          this.wsRetry = undefined;
          this.openWs();
        }, wait);
        this.wsRetry.unref?.();
      }
    });
    ws.on('error', (err) => {
      // close 事件随后必达，重连逻辑集中在 close 里；这里只留摘要。
      log.warn('dsh.host', 'remote mux socket error', { gen, message: err.message });
    });
  }

  private closeWs(): void {
    if (this.wsRetry) {
      clearTimeout(this.wsRetry);
      this.wsRetry = undefined;
    }
    const ws = this.ws;
    this.ws = undefined;
    this.wsGen = -1;
    this.eventsClientId = '';
    this.followStreams.clear();
    this.waterfallSessions.clear();
    if (ws) {
      try {
        ws.removeAllListeners();
        // ws 在 CONNECTING 阶段调用 close()/terminate() 会异步触发 'error'（WebSocket was closed
        // before the connection was established）；先挂空监听吞掉关闭期预期错误，杜绝 uncaughtException。
        ws.on('error', () => undefined);
        if (ws.readyState === WebSocket.CONNECTING) {
          ws.terminate();
        } else {
          ws.close();
        }
      } catch {
        /* best effort */
      }
    }
  }

  /** 开一条 follow 逻辑流（会话或子代理子会话；幂等：同目标已在开则跳过）。 */
  private openFollow(target: DshFollowTarget): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const streamId = target.kind === 'session' ? followStreamId(target.sessionId) : subagentFollowStreamId(target.childId);
    if (this.followStreams.get(streamId)) return;
    this.followStreams.set(streamId, target);
    const payload = target.kind === 'session'
      ? followOpenPayload(target.sessionId)
      : subagentFollowOpenPayload(target.parentSessionId, target.childId, target.mode, target.maxMessages);
    this.ws.send(buildStreamOpen(streamId, DSH_FOLLOW_ENDPOINT, payload));
  }

  private closeFollow(target: DshFollowTarget): void {
    const streamId = target.kind === 'session' ? followStreamId(target.sessionId) : subagentFollowStreamId(target.childId);
    if (!this.followStreams.delete(streamId)) return;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(buildStreamCancel(streamId));
      } catch {
        /* best effort */
      }
    }
  }

  /** $events item 分派：ready 收 clientId；目录/命令注册表/插件配置信号 → 各路监听器；瀑布/
   *  撤回/agent 错误 → 按会话路由。 */
  private handleEventsItem(value: unknown): void {
    let item: ReturnType<typeof normalizeEventsItem>;
    try {
      item = normalizeEventsItem(value);
    } catch {
      compatAudit.record('dsh', 'parse-error', 'events:item', JSON.stringify(value)?.slice(0, 500) ?? '');
      return;
    }
    if (!item) return; // 已知静默 emit
    switch (item.kind) {
      case 'ready':
        this.eventsClientId = item.clientId;
        log.info('dsh.host', 'events stream ready', { clientId: item.clientId, home: item.home });
        return;
      case 'catalogSignal':
        for (const fn of [...this.catalogSignalListeners]) fn(item.event);
        return;
      case 'commandsChange':
        // 宿主级无参帧：向全部在线会话广播（各自重拉自己那份 commands/list）。
        for (const fn of [...this.commandSignalListeners]) fn();
        return;
      case 'pluginsChange':
        // 宿主级（profile 级）帧：向全部在线会话广播 —— 已存在的 Agent 组成稳定
        //（新会话才用新定义），故各会话各自提示并复读加载状态。
        for (const fn of [...this.pluginSignalListeners]) fn(item.reason);
        return;
      case 'approvalRequested':
      case 'questionRequested':
        this.waterfallSessions.set(item.eventId, item.sessionId);
        this.deliver({ kind: 'session', sessionId: item.sessionId }, item);
        return;
      case 'waterfallCancelled': {
        const sessionId = this.waterfallSessions.get(item.eventId);
        this.waterfallSessions.delete(item.eventId);
        if (sessionId) this.deliver({ kind: 'session', sessionId }, { ...item, sessionId });
        return;
      }
      case 'agentError':
        log.warn('dsh.host', 'agent error frame', { sessionId: item.sessionId, message: item.message });
        this.deliver({ kind: 'session', sessionId: item.sessionId }, item);
        return;
      case 'unknown':
        reportProtocolIssue({ kind: 'unknown', engine: 'dsh', detail: item.frameType, raw: item.raw });
        return;
      default:
        return;
    }
  }

  /** 按 sessionId 投递（无订阅者 = 非本客户端会话/已退订，丢弃）。 */
  private deliver(target: DshFollowTarget | undefined, event: DshNormalizedEvent): void {
    if (!target) return;
    const reg = this.followListeners.get(followKey(target));
    if (!reg) return;
    for (const fn of [...reg.listeners]) fn(event);
  }

  // ------------------------------------------------------------ lifecycle

  private notifyHostRetired(retiredGen: number): void {
    if (!this.hostRetiredListeners) return;
    for (const fn of [...this.hostRetiredListeners]) fn(retiredGen);
  }

  private clearDesktopIdleTimer(): void {
    if (!this.desktopIdleTimer) return;
    clearTimeout(this.desktopIdleTimer);
    this.desktopIdleTimer = undefined;
  }

  private scheduleDesktopIdleRelease(): void {
    this.clearDesktopIdleTimer();
    if (
      !this.holdsDesktopInstallation ||
      !this.child ||
      !this.info ||
      this.starting ||
      this.desktopHolds > 0 ||
      this.followListeners.size > 0
    ) {
      return;
    }
    this.desktopIdleTimer = setTimeout(() => {
      this.desktopIdleTimer = undefined;
      if (
        !this.holdsDesktopInstallation ||
        !this.child ||
        !this.info ||
        this.starting ||
        this.desktopHolds > 0 ||
        this.followListeners.size > 0
      ) {
        return;
      }
      log.info('dsh.host', 'releasing idle DeepSeek Harness Desktop runtime for updates', { gen: this.generation });
      this.stop();
    }, this.desktopIdleReleaseMs);
    this.desktopIdleTimer.unref?.();
  }

  private reset(): void {
    const retiredGen = this.generation;
    this.clearDesktopIdleTimer();
    this.holdsDesktopInstallation = false;
    this.stopWatchdog();
    this.child = undefined;
    this.info = undefined;
    this.cookie = '';
    this.mcpBridgeReady = false;
    this.generation++;
    this.closeWs();
    this.notifyHostRetired(retiredGen);
    for (const fn of [...this.exitListeners]) fn();
  }

  private attachWatchdog(child: ChildProcess, retryCount = 0): void {
    const serverPid = child.pid;
    if (!serverPid) return;
    if (this.watchdogRespawnTimer) {
      clearTimeout(this.watchdogRespawnTimer);
      this.watchdogRespawnTimer = undefined;
    }
    const resolveWatchdogIdentity = async (): Promise<string | undefined> => {
      const first = await readProcessIdentity(serverPid);
      if (first) return first;
      if (process.platform === 'darwin') {
        await new Promise((r) => setTimeout(r, 40));
        return readProcessIdentity(serverPid);
      }
      return undefined;
    };
    const backoffMs = [1_000, 3_000, 10_000] as const;
    const healthyUptimeMs = 30_000;
    void resolveWatchdogIdentity()
      .then((id) => {
        if (this.child !== child || !child.pid) return;
        if (!id && process.platform === 'darwin') {
          log.warn('dsh.host', 'dsh parent watchdog skipped on darwin: server identity unavailable', { pid: serverPid });
          return;
        }
        let watchdog: ChildProcess;
        try {
          watchdog = spawnDshParentWatchdog(child.pid, process.pid, id ? { serverIdentity: id } : undefined);
        } catch (err) {
          log.error('dsh.host', 'dsh parent watchdog failed to spawn', { pid: child.pid }, err);
          return;
        }
        this.watchdog = watchdog;
        const startedAt = Date.now();
        let stderrTail = '';
        watchdog.stderr?.on?.('data', (chunk: Buffer | string) => {
          stderrTail = (stderrTail + String(chunk)).slice(-512);
        });
        watchdog.once('error', (err) => {
          if (this.watchdog !== watchdog) return;
          this.watchdog = undefined;
          log.error('dsh.host', 'dsh parent watchdog failed', { pid: child.pid }, err);
        });
        watchdog.once('exit', (code, signal) => {
          if (this.watchdog !== watchdog) return;
          this.watchdog = undefined;
          if (this.child !== child || !child.pid) return;
          const nextAttempt = Date.now() - startedAt >= healthyUptimeMs ? 0 : retryCount;
          const delayMs = backoffMs[nextAttempt];
          log.warn('dsh.host', 'dsh parent watchdog exited; crash protection lost', {
            pid: child.pid,
            code: code ?? undefined,
            signal: signal ?? undefined,
            stderr: stderrTail.trim() || undefined,
            attempt: nextAttempt + 1,
            willRetry: delayMs !== undefined,
          });
          if (delayMs === undefined) return;
          this.watchdogRespawnTimer = setTimeout(() => {
            this.watchdogRespawnTimer = undefined;
            if (this.child !== child || !child.pid || this.watchdog) return;
            this.attachWatchdog(child, nextAttempt + 1);
          }, delayMs);
          this.watchdogRespawnTimer.unref?.();
        });
      })
      .catch((err) => {
        log.error('dsh.host', 'dsh parent watchdog identity probe failed', { pid: serverPid }, err);
      });
  }

  private stopWatchdog(): void {
    if (this.watchdogRespawnTimer) {
      clearTimeout(this.watchdogRespawnTimer);
      this.watchdogRespawnTimer = undefined;
    }
    const watchdog = this.watchdog;
    this.watchdog = undefined;
    if (watchdog) killEngineTree(watchdog, { group: process.platform !== 'win32' });
  }

  private retire(child: ChildProcess): void {
    this.retiring = child;
    killEngineTree(child, { group: process.platform !== 'win32' });
  }

  private async awaitRetirement(): Promise<void> {
    const child = this.retiring;
    if (!child) return;
    if (child.exitCode === null && child.signalCode === null) await awaitEngineTreeExit(child, 10_000);
    if (child.exitCode === null && child.signalCode === null) {
      throw new Error(L(
        '旧 dsh 进程尚未退出，已阻止新进程同时接管会话；请重试',
        'The previous dsh process is still running; a concurrent replacement was blocked. Please retry',
      ));
    }
    if (this.retiring === child) this.retiring = undefined;
  }

  async reclaimOrphanedServers(strict = false): Promise<number> {
    if (!this.registry) return 0;
    try {
      const result = await this.registry.sweep();
      if (result.failed > 0) log.warn('dsh.host', 'dsh orphan sweep completed with failures', { reclaimed: result.reclaimed, failed: result.failed });
      if (strict && (result.blocked ?? 0) > 0) {
        throw new Error(L(
          '旧 dsh 进程未能安全回收，已阻止新进程同时接管会话；请查看日志后重试',
          'A previous dsh process could not be reclaimed safely; a concurrent replacement was blocked. Check the logs and retry',
        ));
      }
      return result.reclaimed;
    } catch (err) {
      log.warn('dsh.host', 'dsh orphan sweep failed', undefined, err);
      if (strict) throw err;
      return 0;
    }
  }

  stop(): void {
    this.clearDesktopIdleTimer();
    this.stopEpoch++;
    const child = this.child;
    if (child) this.retiring = child;
    try {
      this.reset();
    } finally {
      if (child) this.retire(child);
    }
  }
}

function keyOf(input: DshResolveInput): string {
  return `${input.cliPath ?? ''}|${input.sourceDir ?? ''}|${input.presetPatchDir ?? ''}`;
}

/** Sidechat 只读预设 overlay 内容：新增/锁定 read-only 预设为 sandbox read-only + approval never（保留其余预设）。 */
export const DSH_READ_ONLY_PATCH_YAML = `- id: permission
  name: '@deepseek-ai/dsh-permission-presets'
  config:
    presets:
      read-only:
        sandbox: read-only
        approval: never
      workspace-write:
        sandbox: workspace-write
        approval: ask
      danger-full-access:
        sandbox: danger-full-access
        approval: never
`;
