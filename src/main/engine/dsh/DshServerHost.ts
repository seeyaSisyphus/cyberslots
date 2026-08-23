/**
 * DshServerHost — 懒启动的单例 `dsh web`（deepseek-harness web profile）宿主。
 *
 * 全部 dsh 会话共享一个 server 进程（dsh web 本身即单 host 多 session 设计）。
 * 生命周期模式沿用 KapServerHost/OpencodeServerHost：starting promise 去重、
 * exit 自清理、退出树杀、代际计数 + onExit 通知 + 懒重启。
 *
 * 发现优先于 spawn：用户自己跑着的 `dsh web` 实例（默认 3080 / 常见 3090 +
 * 可配置端口）经 host.describe 探测直接复用（external，绝不杀）；都不在才
 * 自选空闲端口托管 spawn（就绪 = host.describe 轮询可答，75s 超时——源码树
 * 形态 tsx 冷编译首跑可超 30s）。
 *
 * mux 事件枢纽：rc8 的 events.mux 是「全会话聚合」单连接（帧携 sessionId，
 * 开流即回放全部已附着会话的 subscribed + 挂起审批/提问），故整个 server
 * 代际共享一条下行 WS，适配器按 sessionId 订阅。协议解析全部在 protocol.ts；
 * 解析失败 / 未知帧在这里记 compatAudit。
 *
 * host 事件枢纽：events.host 是宿主级广播流（host/remote-event 转发 cordis
 * 事件）；取目录失效信号（onCatalogSignal）与 host/agent-error（按 sessionId
 * 路由回会话适配器，rc.1 新增帧）——rc8 起 provider 注册落位晚于就绪应答，
 * llm.models 首拉可能是残版，靠 llm/adapters-updated 宣告收敛后重拉，不轮询。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';

import WebSocket from 'ws';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import { compatAudit } from '../compatAudit';
import { killEngineTree } from '../killTree';
import {
  DSH_HOST_EVENTS_PATH,
  DSH_MUX_PATH,
  catalogSignalOf,
  normalizeHostFrame,
  normalizeMuxFrame,
  parseServerRequestFrame,
  probeHostDescribe,
  type DshNormalizedEvent,
} from './protocol';
import { resolveDshLaunch, assertDshNodeRuntime, type DshResolveInput } from './resolveDsh';

// 源码树形态冷启动 = tsx 全量编译依赖树，首跑实测可超 30s（缓存热后 ~10-20s）；
// 适配器外层 DSH_START_DEADLINE_MS 相应放宽，二者保持 ready < start deadline。
const READY_TIMEOUT_MS = 75_000;
/** 下行 WS（mux / host 事件）断线重连退避（同代 server 内）；有订阅者时才重连。 */
const WS_RECONNECT_MIN_MS = 1_000;
const WS_RECONNECT_MAX_MS = 10_000;

/** 已就绪 server 的连接信息 — adapter 据此发 RPC。 */
export interface DshServerInfo {
  /** http://127.0.0.1:PORT（无尾斜杠）。 */
  origin: string;
  /** server 代次 — 进程更替 +1，adapter 据此判断连接失效。 */
  gen: number;
}

/** mux 事件监听器（入参已按 sessionId 归属过滤，streamError 除外——它广播）。 */
export type DshMuxListener = (event: DshNormalizedEvent) => void;

export class DshServerHost {
  private child: ChildProcess | undefined;
  private info: DshServerInfo | undefined;
  /** 复用的外来实例（用户自己跑的 dsh web）— 不归我们杀。 */
  private external = false;
  private generation = 0;
  private starting: Promise<DshServerInfo> | undefined;
  private readonly stderrTail: string[] = [];
  private readonly exitListeners = new Set<() => void>();

  /** 本次 ensure 用的解析输入（端口/CLI/源码树变化 → 换代重启）。 */
  private inputKey = '';
  private input: DshResolveInput = {};
  private readonly extraPorts: number[] = [];

  // mux 枢纽状态
  private mux: WebSocket | undefined;
  private muxGen = -1;
  private muxBackoff = WS_RECONNECT_MIN_MS;
  private muxRetry: NodeJS.Timeout | undefined;
  private readonly muxListeners = new Map<string, Set<DshMuxListener>>();

  // host 事件枢纽状态（目录失效信号等宿主级广播；懒开，refcount 驱动）
  private hostEvents: WebSocket | undefined;
  private hostEventsGen = -1;
  private hostEventsBackoff = WS_RECONNECT_MIN_MS;
  private hostEventsRetry: NodeJS.Timeout | undefined;
  private readonly catalogSignalListeners = new Set<(event: string) => void>();

  constructor(
    input: DshResolveInput = {},
    /** 额外探测端口（设置项注入；默认 3080/3090 恒在候选里）。 */
    extraPorts: number[] = [],
  ) {
    this.input = input;
    this.extraPorts = extraPorts;
    this.inputKey = keyOf(input, extraPorts);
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

  /** server 进程/连接更替时的通知（adapter 据此推 error 态 / 结束在途回合）。 */
  onExit(fn: () => void): () => void {
    this.exitListeners.add(fn);
    return () => this.exitListeners.delete(fn);
  }

  /** 当前生效端口候选（可配置端口优先，默认 3080/3090 殿后）。 */
  private candidatePorts(): number[] {
    const out: number[] = [];
    for (const p of [...this.extraPorts, 3080, 3090]) {
      if (Number.isInteger(p) && p > 0 && p < 65536 && !out.includes(p)) out.push(p);
    }
    return out;
  }

  /** 确保 server 可用（幂等；并发汇合）。解析输入变化时换代重启。 */
  ensure(input?: DshResolveInput, extraPorts?: number[]): Promise<DshServerInfo> {
    if (input) {
      this.input = input;
      this.extraPorts.length = 0;
      if (extraPorts) this.extraPorts.push(...extraPorts);
      const key = keyOf(this.input, this.extraPorts);
      if (key !== this.inputKey) {
        this.inputKey = key;
        this.stop();
      }
    }
    if (this.info) {
      // 外来实例可能随时被用户停掉 — 轻量确认后返回（host.describe 轮询）。
      return this.confirmAlive().then((ok) => {
        if (ok && this.info) return this.info;
        this.reset();
        return this.ensure();
      });
    }
    if (this.starting) return this.starting;
    this.starting = this.start().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async confirmAlive(): Promise<boolean> {
    if (!this.info) return false;
    // 自有子进程：进程活着即可（exit 回调已负责清理）。
    if (!this.external) return !!this.child;
    return (await probeHostDescribe(this.info.origin)) !== null;
  }

  private async start(): Promise<DshServerInfo> {
    // 1) 先发现：复用已在跑的实例（含用户自己起的 dsh web）。
    const adopted = await this.tryAdopt();
    if (adopted) return adopted;

    // 2) 托管 spawn：显式传自选空闲端口（不抢默认 3080），--no-open 免弹浏览器。
    const port = await findFreePort();
    const spec = resolveDshLaunch(this.input, ['web', '--port', String(port), '--no-open']);
    // 源码树形态：系统 Node 版本闸口（rc8 要 ^22.19 || >=24；不达标抛可读错）。
    if (spec.requiresNodeCheck) await assertDshNodeRuntime(spec.command);
    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      shell: spec.shell ?? false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: spec.env ?? process.env,
    });
    this.child = child;
    this.external = false;
    this.stderrTail.length = 0;
    log.info('dsh.host', 'dsh web spawned', { command: spec.label, port, pid: child.pid });

    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (d: string) => {
      for (const line of d.split(/\r?\n/)) {
        if (!line.trim()) continue;
        this.stderrTail.push(line);
        if (this.stderrTail.length > 40) this.stderrTail.shift();
      }
    });
    child.once('exit', (code) => {
      log.warn('dsh.host', 'dsh web exited', { code, external: this.external, stderrTail: this.stderrTail.slice(-6).join(' | ') });
      if (this.child === child) this.reset();
    });

    // 就绪 = host.describe 轮询可答（30s 上限；stdout 形态不做契约依赖）。
    const origin = `http://127.0.0.1:${port}`;
    try {
      await this.waitReady(origin, child);
    } catch (err) {
      if (this.child === child) this.child = undefined;
      killEngineTree(child);
      throw err;
    }

    this.generation++;
    this.info = { origin, gen: this.generation };
    log.info('dsh.host', 'dsh web ready', { origin, external: this.external });
    this.openHostEvents(); // 有信号订阅者时随就绪开流（懒订阅发生在 server 未起时）
    return this.info;
  }

  /** 发现并验证一个已在跑的实例；成功则采纳（external，不归我们杀）。 */
  private async tryAdopt(): Promise<DshServerInfo | undefined> {
    for (const port of this.candidatePorts()) {
      const origin = `http://127.0.0.1:${port}`;
      const desc = await probeHostDescribe(origin);
      if (!desc) continue;
      // WSL 实例不收留：本程序只对接 Windows 原生 dsh，Windows 盘符 cwd 会被
      // WSL 侧绝对路径校验拒绝（session header cwd must be an absolute path）。
      if (process.platform === 'win32' && desc.cwd?.startsWith('/')) {
        log.warn('dsh.host', 'skip WSL-hosted dsh web', { origin, cwd: desc.cwd });
        continue;
      }
      this.generation++;
      this.info = { origin, gen: this.generation };
      this.external = true;
      this.child = undefined;
      log.info('dsh.host', 'adopted external dsh web', { origin, version: desc.version });
      this.openHostEvents();
      return this.info;
    }
    return undefined;
  }

  private async waitReady(origin: string, child: ChildProcess): Promise<void> {
    const deadline = Date.now() + READY_TIMEOUT_MS;
    let exited = false;
    child.once('exit', () => {
      exited = true;
    });
    for (;;) {
      if (exited) {
        throw new Error(`${L('dsh web 提前退出', 'dsh web exited early')}\n${this.stderrTail.slice(-6).join('\n')}`);
      }
      if (Date.now() > deadline) {
        throw new Error(`${L('dsh web 启动超时', 'dsh web startup timed out')}\n${this.stderrTail.slice(-6).join('\n')}`);
      }
      if ((await probeHostDescribe(origin)) !== null) return;
      await new Promise((r) => setTimeout(r, 300));
    }
  }

  // ------------------------------------------------------------- mux 枢纽

  /**
   * 订阅本会话的 mux 归一化事件（按 sessionId 过滤；streamError 广播给全部
   * 订阅者）。惰性开 WS，同代共享一条；断线在同代内自动退避重连（重连后
   * 挂起的 approval/question 帧由服务端开流回放兜底）。返回退订函数。
   */
  subscribeMux(sessionId: string, listener: DshMuxListener): () => void {
    let set = this.muxListeners.get(sessionId);
    if (!set) this.muxListeners.set(sessionId, (set = new Set()));
    set.add(listener);
    this.openMux();
    return () => {
      const s = this.muxListeners.get(sessionId);
      if (!s) return;
      s.delete(listener);
      if (s.size === 0) this.muxListeners.delete(sessionId);
      // 无订阅者 = 无活会话：关 WS，下个会话来了重开。
      if (this.muxListeners.size === 0) this.closeMux();
    };
  }

  private openMux(): void {
    if (!this.info) return;
    if (this.mux && this.muxGen === this.generation) return;
    if (this.muxRetry) {
      clearTimeout(this.muxRetry);
      this.muxRetry = undefined;
    }
    const gen = this.generation;
    const url = `${this.info.origin.replace(/^http/, 'ws')}${DSH_MUX_PATH}`;
    const ws = new WebSocket(url);
    this.mux = ws;
    this.muxGen = gen;
    ws.on('open', () => {
      this.muxBackoff = WS_RECONNECT_MIN_MS;
      log.info('dsh.host', 'mux connected', { gen, url });
    });
    ws.on('message', (data: WebSocket.RawData) => {
      if (typeof data !== 'string' && !Buffer.isBuffer(data)) return; // 协议只发文本帧
      const text = Buffer.isBuffer(data) ? data.toString('utf8') : data;
      const frame = parseServerRequestFrame(text);
      if (!frame) {
        compatAudit.record('dsh', 'parse-error', 'mux:frame', text.slice(0, 500));
        return;
      }
      let event: DshNormalizedEvent | null;
      try {
        event = normalizeMuxFrame(frame);
      } catch {
        compatAudit.record('dsh', 'parse-error', `mux:${frame.method}`, text.slice(0, 500));
        return;
      }
      if (!event) return; // 已知静默帧
      if (event.kind === 'unknown') {
        compatAudit.record('dsh', 'unknown-event', event.frameType, event.raw);
        return;
      }
      if (event.kind === 'streamError') {
        log.warn('dsh.host', 'mux stream error frame', { message: event.message });
        for (const set of this.muxListeners.values()) for (const fn of [...set]) fn(event);
        return;
      }
      const set = this.muxListeners.get(event.sessionId);
      if (!set) return; // 其他会话（他端创建的）的事件与本客户端无关
      for (const fn of [...set]) fn(event);
    });
    ws.on('close', () => {
      if (this.mux !== ws) return;
      this.mux = undefined;
      this.muxGen = -1;
      // 同代内断线：有订阅者才退避重连（server 换代由 ensure/subscribe 路径重开）。
      if (this.muxListeners.size > 0 && this.info && this.generation === gen) {
        const wait = this.muxBackoff;
        this.muxBackoff = Math.min(this.muxBackoff * 2, WS_RECONNECT_MAX_MS);
        log.warn('dsh.host', 'mux closed; reconnecting', { gen, waitMs: wait });
        this.muxRetry = setTimeout(() => {
          this.muxRetry = undefined;
          this.openMux();
        }, wait);
        this.muxRetry.unref?.();
      }
    });
    ws.on('error', (err) => {
      // close 事件随后必达，重连逻辑集中在 close 里；这里只留摘要。
      log.warn('dsh.host', 'mux socket error', { gen, message: err.message });
    });
  }

  private closeMux(): void {
    if (this.muxRetry) {
      clearTimeout(this.muxRetry);
      this.muxRetry = undefined;
    }
    const ws = this.mux;
    this.mux = undefined;
    this.muxGen = -1;
    if (ws) {
      try {
        ws.removeAllListeners();
        ws.close();
      } catch {
        /* best effort */
      }
    }
  }

  // ------------------------------------------------------- host 事件枢纽

  /**
   * 订阅宿主级目录失效信号（llm/adapters-updated / settings/document-updated，
   * 经 host/remote-event 转发）。rc8 的 provider 注册落位晚于 host.describe
   * 就绪（实测 ~2s），目录消费方靠此信号重拉而非轮询（dsh 官方 UI 同）。
   * 惰性开 host 事件 WS，refcount 归零关闭；断线同代退避重连。返回退订函数。
   */
  onCatalogSignal(fn: (event: string) => void): () => void {
    this.catalogSignalListeners.add(fn);
    this.openHostEvents();
    return () => {
      this.catalogSignalListeners.delete(fn);
      if (this.catalogSignalListeners.size === 0) this.closeHostEvents();
    };
  }

  private openHostEvents(): void {
    if (!this.info) return;
    if (this.catalogSignalListeners.size === 0) return;
    if (this.hostEvents && this.hostEventsGen === this.generation) return;
    if (this.hostEventsRetry) {
      clearTimeout(this.hostEventsRetry);
      this.hostEventsRetry = undefined;
    }
    const gen = this.generation;
    const url = `${this.info.origin.replace(/^http/, 'ws')}${DSH_HOST_EVENTS_PATH}`;
    const ws = new WebSocket(url);
    this.hostEvents = ws;
    this.hostEventsGen = gen;
    ws.on('open', () => {
      this.hostEventsBackoff = WS_RECONNECT_MIN_MS;
      log.info('dsh.host', 'host events connected', { gen });
    });
    ws.on('message', (data: WebSocket.RawData) => {
      if (typeof data !== 'string' && !Buffer.isBuffer(data)) return; // 协议只发文本帧
      const text = Buffer.isBuffer(data) ? data.toString('utf8') : data;
      const frame = parseServerRequestFrame(text);
      if (!frame) {
        compatAudit.record('dsh', 'parse-error', 'host:frame', text.slice(0, 500));
        return;
      }
      const signal = catalogSignalOf(frame);
      if (signal) {
        for (const fn of [...this.catalogSignalListeners]) fn(signal);
        return;
      }
      let event: DshNormalizedEvent | null;
      try {
        event = normalizeHostFrame(frame);
      } catch {
        compatAudit.record('dsh', 'parse-error', `host:${frame.method}`, text.slice(0, 500));
        return;
      }
      if (!event) return; // 已知静默帧（session-status 等高频广播）
      if (event.kind === 'unknown') {
        compatAudit.record('dsh', 'unknown-event', event.frameType, event.raw);
        return;
      }
      if (event.kind === 'streamError') log.warn('dsh.host', 'host events stream error frame', { message: event.message });
      if (event.kind === 'agentError') {
        // 无回合位置的活体失败（rc.1 新增 host/agent-error）：转投对应会话的
        // mux 监听器（无订阅者 = 非本客户端会话，丢弃）。
        log.warn('dsh.host', 'agent error frame', { sessionId: event.sessionId, message: event.message });
        const set = this.muxListeners.get(event.sessionId);
        for (const fn of [...(set ?? [])]) fn(event);
      }
    });
    ws.on('close', () => {
      if (this.hostEvents !== ws) return;
      this.hostEvents = undefined;
      this.hostEventsGen = -1;
      // 同代内断线：有订阅者才退避重连（server 换代由 reset→重订阅路径重开）。
      if (this.catalogSignalListeners.size > 0 && this.info && this.generation === gen) {
        const wait = this.hostEventsBackoff;
        this.hostEventsBackoff = Math.min(this.hostEventsBackoff * 2, WS_RECONNECT_MAX_MS);
        log.warn('dsh.host', 'host events closed; reconnecting', { gen, waitMs: wait });
        this.hostEventsRetry = setTimeout(() => {
          this.hostEventsRetry = undefined;
          this.openHostEvents();
        }, wait);
        this.hostEventsRetry.unref?.();
      }
    });
    ws.on('error', (err) => {
      // close 事件随后必达，重连逻辑集中在 close 里；这里只留摘要。
      log.warn('dsh.host', 'host events socket error', { gen, message: err.message });
    });
  }

  private closeHostEvents(): void {
    if (this.hostEventsRetry) {
      clearTimeout(this.hostEventsRetry);
      this.hostEventsRetry = undefined;
    }
    const ws = this.hostEvents;
    this.hostEvents = undefined;
    this.hostEventsGen = -1;
    if (ws) {
      try {
        ws.removeAllListeners();
        ws.close();
      } catch {
        /* best effort */
      }
    }
  }

  // ------------------------------------------------------------ lifecycle

  private reset(): void {
    this.child = undefined;
    this.info = undefined;
    this.external = false;
    this.generation++;
    this.closeMux();
    this.closeHostEvents();
    for (const fn of [...this.exitListeners]) fn();
  }

  stop(): void {
    const child = this.child;
    const external = this.external;
    this.reset();
    // 外来实例是用户的 — 只断开引用，绝不杀。
    if (child && !external) killEngineTree(child);
  }
}

function keyOf(input: DshResolveInput, extraPorts: number[]): string {
  return `${input.cliPath ?? ''}|${input.sourceDir ?? ''}|${extraPorts.join(',')}`;
}

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      srv.close(() => (port ? resolve(port) : reject(new Error('no free port'))));
    });
  });
}
