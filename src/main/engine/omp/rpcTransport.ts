/**
 * rpcTransport — 「Oh My Pi」引擎（`omp`）的 stdio JSONL-RPC 传输层。
 *
 * 对应 `omp --mode rpc-ui` 子进程：一行一帧（NDJSON），宿主发命令、引擎回
 * `response`（按 `id` 关联）与事件帧。本层只做**传输/协议**，不解释引擎语义
 * （语义映射全在 `OmpAdapter`）。
 *
 * RPC 协议硬约束（32 报告 §A1/§A5 真机实测，实施必须遵守）：
 *   · **协商 v2**：`ready.supportedProtocolVersions` 含 2 时发 `negotiate_protocol{2}`
 *     并要求回执 `data.protocolVersion === 2`；**不支持 2 直接抛错**（v1 事件路径会
 *     渐进 elide 大条目、响应路径超限直接报错 —— 有损，不可用）。
 *   · **`set_event_filter{messageUpdates:"delta"}`**：不勾则每回合 stdio 多一个数量级
 *     字节（full 139 帧 227KB vs delta 77 帧 12KB ≈ 18.4×）。
 *   · **入站物理帧自限 1MiB**（`ready.maxFrameBytes`）；**v2 `rpc_chunk` 严格重组**
 *     （256KiB/片、64MiB 上限、index 连续、累计字节与声明一致、UTF-8 fatal 解码）。
 *   · **关 stdin 后仍持续读 stdout**：spool 未排空会把进程退出拖住（实测暂停读
 *     5s 不退出、恢复读 102ms 退出）—— 故 stdout 读取器在整个生命周期（含 dispose
 *     的优雅退出窗口）**保持挂接**，绝不在关 stdin 时停读。
 *   · **id 关联请求**：`response` 帧按 `id` 兑现挂起请求；**无主的 `response` 帧
 *     照常进 tap** —— 这正是「在途被拒 prompt 双 response（先 error 后 success）」
 *     的观测面（首个 response 兑现请求，第二个成为事件，适配器据此以 `prompt_result`
 *     为终局信号，见 32 报告 §A2/M9）。
 *
 * 探针同类实现：`.dev/omp-protocol-research/probes/lib/rpc-client.mjs`（真机验证过的
 * 同款传输语义）；Paseo 见：`paseo/.../providers/jsonl-rpc-process.ts` +
 * `jsonl-frame-decoder.ts`（生产级 RPC 客户端，本实现与其帧重组/超时/退出语义一致）。
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

import { isPlainRecord as isRecord, optStr as readStr } from '@shared/jsonNarrow';
import { log } from '../../log/logger';
import { killEngineTree, awaitEngineTreeExit } from '../killTree';
import {
  managedChildPathHint,
  registerDarwinManagedChild,
  trackAppChildPid,
  unregisterDarwinManagedChild,
  untrackAppChildPid,
} from '../../platform/processOwnership';
import { isolateLinuxChildProcess } from '../../platform/linuxChildIsolation';
import { createStdioLineReader } from '../stdioLines';
import { ompAudit } from './identity';

/** 一帧 RPC JSON 对象。 */
export type OmpFrame = Record<string, unknown>;

/** ready 等待默认超时：冷启动（bun + 22MB cli.js + provider 网络发现）实测 1.4–1.8s，留足余量。 */
const DEFAULT_READY_TIMEOUT_MS = 45_000;
/** 控制面短命令默认超时（negotiate / get_state / set_model 等）。 */
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
/** 入站物理帧上限兜底（`ready.maxFrameBytes` 缺席时用；实测恒为 1MiB）。 */
const DEFAULT_MAX_FRAME_BYTES = 1024 * 1024;
/** v2 逻辑帧重组上限。 */
const MAX_REASSEMBLED_BYTES = 64 * 1024 * 1024;
/** v2 分片载荷上限（二进制字节）。 */
const CHUNK_BYTES = 256 * 1024;
/** 分片载荷 base64 字符上限（= ceil(CHUNK_BYTES/3)*4）。 */
const CHUNK_BASE64_CHARS = Math.ceil(CHUNK_BYTES / 3) * 4;
/** 单次逻辑帧的最大分片数。 */
const MAX_CHUNKS = Math.ceil(MAX_REASSEMBLED_BYTES / CHUNK_BYTES);
/**
 * 入站**进度帧**背压上限（与入站物理帧上限同口径 1MiB）。
 *
 * 2026-12-14 事故：omp 19.4.4 的 bash 工具把每次 fork 累积进 `details.trace.units[]` 并随
 * `tool_execution_update` 全量重发 —— fork 密集脚本下单帧 2.9MB、约 180 帧/s，主进程
 * JSON.parse + 下游分发跟不上到达速率，stdout 积压约 14s 后 omp 自己的 128MiB 输出
 * spool 超限，引擎主动 exit 1（两次退出均如此）。
 * 只丢**进度帧**：它是可由 `tool_execution_end` 重建的中间态（终态帧不丢、正文不丢），
 * 与 v1 那种静默 elide 消息正文的本质区别就在于终态语义不变。判型只看帧头，误判宁可放行。
 */
const MAX_PROGRESS_FRAME_BYTES = 1024 * 1024;
/** 丢弃日志节流：风暴期间 180 帧/s，逐帧记日志本身就会成为新的阻塞源。 */
const PROGRESS_DROP_LOG_INTERVAL_MS = 5_000;

/** stderr 尾部留痕行数（意外退出诊断）。 */
const STDERR_TAIL_LINES = 60;
/** 优雅退出窗口（关 stdin 后等进程自行退出）。 */
const GRACEFUL_EXIT_MS = 4_000;
/** SIGTERM 后等退出的窗口。 */
const SIGTERM_GRACE_MS = 2_000;

/**
 * 无超时哨兵：供阻塞型命令（长 LLM 回合 / compact）等待到响应、进程退出或 dispose。
 * 与 Paseo `JSONL_RPC_NO_TIMEOUT` 同义。
 */
export const OMP_NO_TIMEOUT = null;

export interface OmpExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  error: Error;
}

export interface OmpTransportOptions {
  command: string;
  args: string[];
  shell?: boolean;
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** 帧 tap：**在 start() 之前**由适配器注册，故启动期帧（ready 后续的
   *  session_info_update / notice 等）不丢。 */
  onFrame: (frame: OmpFrame) => void;
  /** 进程退出通知（含 dispose 主动退出）。 */
  onExit: (exit: OmpExit) => void;
  readyTimeoutMs?: number;
  requestTimeoutMs?: number;
}

interface PendingRequest {
  resolve: (frame: OmpFrame) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout | null;
  command: string;
}

interface ChunkAssembly {
  chunkId: string;
  count: number;
  byteLength: number;
  parts: Array<Buffer | undefined>;
  nextIndex: number;
  bytes: number;
}

function readInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
}

/** 等待子进程退出（真退出，不靠 `child.killed` —— 那只是「信号已发出」）。 */
function waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = (exited: boolean): void => {
      clearTimeout(timer);
      child.removeListener('exit', onExit);
      resolve(exited);
    };
    const onExit = (): void => done(true);
    const timer = setTimeout(() => done(false), timeoutMs);
    timer.unref?.();
    child.once('exit', onExit);
  });
}

export type OmpTransportLike = Pick<
  OmpTransport,
  'start' | 'request' | 'send' | 'dispose' | 'newId' | 'maxOutboundBytes' | 'pid' | 'stderrTail' | 'isExited'
>;

export type OmpTransportFactory = (options: OmpTransportOptions) => OmpTransportLike;

export function createOmpTransport(options: OmpTransportOptions, factory?: OmpTransportFactory): OmpTransportLike {
  return factory ? factory(options) : new OmpTransport(options);
}

/**
 * 一个 `omp --mode rpc-ui` 传输会话。一实例 = 一子进程（CS 1:1 会话模型；
 * 审批档等进程级 flag 变化只能换进程，由适配器负责重建，见 `OmpAdapter.setMode`）。
 */
export class OmpTransport {
  private child: ChildProcessWithoutNullStreams | undefined;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly options: OmpTransportOptions;
  private assembly: ChunkAssembly | undefined;
  private nextId = 0;
  private disposed = false;
  private exited = false;
  private readyFrame: OmpFrame | undefined;
  private readyWaiter: (() => void) | undefined;
  private readyRejecter: ((error: Error) => void) | undefined;
  private readyTimer: NodeJS.Timeout | undefined;
  private readonly stderrLines: string[] = [];
  private maxFrameBytes = DEFAULT_MAX_FRAME_BYTES;
  private readonly readerOpts = {
    maxBufferedBytes: DEFAULT_MAX_FRAME_BYTES,
    onOverflow: (bytes: number) => {
      ompAudit('protocol-mismatch', 'inbound-buffer-over-limit-without-newline', { bytes });
      this.assembly = undefined; // 残 buffer 已由帧器丢弃；分片重组复位留 omp 侧。
    },
    onLine: (line: string) => this.handleStdoutLine(line),
  };
  private readonly reader = createStdioLineReader(this.readerOpts);
  private readonly requestTimeoutMs: number;

  constructor(options: OmpTransportOptions) {
    this.options = options;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  /** 出站帧字节上限（`ready.maxFrameBytes`，实测 1MiB）—— 适配器据此收敛大载荷，
   *  避免 `send()` 超限抛错后载荷被静默丢弃（大截图 base64 极易超）。 */
  get maxOutboundBytes(): number {
    return this.maxFrameBytes;
  }

  /** 子进程 pid（诊断用）。 */
  get pid(): number | undefined {
    return this.child?.pid;
  }

  /** stderr 尾部（意外退出时进日志/错误文本）。 */
  get stderrTail(): string {
    return this.stderrLines.slice(-STDERR_TAIL_LINES).join('\n');
  }

  get isExited(): boolean {
    return this.exited;
  }

  /** 分配一个出站请求 id（适配器需在响应前拿到 id 关联 prompt_result 时用）。 */
  newId(): string {
    this.nextId += 1;
    return `p${this.nextId}`;
  }

  /**
   * spawn + 握手。返回后传输已就绪（v2 已协商、delta 过滤已设）。
   *
   * 握手失败一律**抛错**（不吞）：
   *   · 等 `ready` 超时 / 进程未起 → 抛（附 stderr 尾部）；
   *   · `supportedProtocolVersions` **不含 2** → 抛「协议版本不支持」；
   *   · `negotiate_protocol{2}` 回执非 `data.protocolVersion === 2` → 抛；
   *   · `set_event_filter` 回执 `success !== true` → 抛。
   */
  async start(): Promise<void> {
    const { command, args, shell, cwd, env, readyTimeoutMs } = this.options;
    const child = spawn(command, args, {
      ...(shell ? { shell: true } : {}),
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    const childPid = child.pid;
    if (childPid) trackAppChildPid(childPid);
    if (childPid) {
      registerDarwinManagedChild({
        pid: childPid,
        pathHint: managedChildPathHint(command, args, 'omp'),
        kind: 'omp',
      });
    }
    if (childPid) {
      void isolateLinuxChildProcess({ pid: childPid, kind: 'engine-session', tag: 'omp' });
    }
    log.info('engine.omp', 'engine spawned', {
      command,
      args: args.join(' '),
      cwd,
      pid: childPid,
    });

    child.stdout.setEncoding('utf8');
    // 读取器**全程挂接**（含 dispose 的优雅退出窗口）—— 关 stdin 后仍要排空 stdout，
    // 否则 spool 未清空会把进程退出拖住（32 报告 §A1）。
    child.stdout.on('data', (data: string) => this.handleStdoutChunk(data));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (data: string) => this.handleStderrChunk(data));
    child.on('error', (err: Error) => this.handleProcessError(err, childPid));
    child.on('exit', (code, signal) => this.handleProcessExit(code, signal, childPid));

    await this.waitReady(readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS);

    const ready = this.readyFrame ?? {};
    if (!this.supportsProtocolV2(ready)) {
      throw new Error(
        `omp: 引擎不支持 RPC 协议 v2（ready=${JSON.stringify(ready)}）—— v1 有大帧有损 elide，拒绝降级`,
      );
    }
    const negotiated = await this.request({ type: 'negotiate_protocol', protocolVersion: 2 });
    const negotiatedVersion = readInt(isRecord(negotiated.data) ? negotiated.data.protocolVersion : undefined);
    if (negotiated.success !== true || negotiatedVersion !== 2) {
      throw new Error(`omp: negotiate_protocol v2 失败（${JSON.stringify(negotiated)}）`);
    }
    const filter = await this.request({ type: 'set_event_filter', events: null, messageUpdates: 'delta' });
    if (filter.success !== true) {
      throw new Error(`omp: set_event_filter(delta) 失败（${JSON.stringify(filter)}）`);
    }
  }

  /** `ready` 帧是否声明支持 v2 且帧上限符合预期。 */
  private supportsProtocolV2(ready: OmpFrame): boolean {
    const versions = ready.supportedProtocolVersions;
    if (!Array.isArray(versions) || !versions.includes(2)) return false;
    const maxFrame = readInt(ready.maxFrameBytes);
    const maxReassembled = readInt(ready.maxReassembledFrameBytes);
    // 上限缺失不阻断（只在能读到且不等于预期时报不符），但读到就必须一致 —— 不符即
    // 上游改了传输参数，属协议漂移，记账后仍放行握手（帧解码按实读值走）。
    if (maxFrame !== undefined && maxFrame !== DEFAULT_MAX_FRAME_BYTES) {
      ompAudit('protocol-mismatch', 'ready-maxFrameBytes-unexpected', { maxFrameBytes: maxFrame });
    }
    if (maxReassembled !== undefined && maxReassembled !== MAX_REASSEMBLED_BYTES) {
      ompAudit('protocol-mismatch', 'ready-maxReassembledFrameBytes-unexpected', { maxReassembled });
    }
    return true;
  }

  /**
   * 发出一条命令并等其 `response` 帧。**`success:false` 不 reject** —— 本引擎把
   * 失败当数据（双 response / 拒收回执都是正常形态），由调用方判 `success`。
   * 只有超时或进程退出才 reject。
   */
  request(command: OmpFrame, opts?: { timeoutMs?: number | null }): Promise<OmpFrame> {
    const timeoutMs = opts?.timeoutMs === undefined ? this.requestTimeoutMs : opts.timeoutMs;
    const id = readStr(command.id) ?? this.newId();
    const frame: OmpFrame = { ...command, id };
    return new Promise<OmpFrame>((resolve, reject) => {
      if (this.disposed || this.exited) {
        reject(this.exitError());
        return;
      }
      let timer: NodeJS.Timeout | null = null;
      if (timeoutMs != null && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`omp: 请求 ${String(command.type)} 超时（${timeoutMs}ms）`));
        }, timeoutMs);
        timer.unref?.();
      }
      this.pending.set(id, { resolve, reject, timer, command: String(command.type) });
      try {
        this.send(frame);
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** 裸发一帧（fire-and-forget；如 `extension_ui_response`）。 */
  send(frame: OmpFrame): void {
    const child = this.child;
    if (!child || this.disposed || this.exited) {
      throw this.exitError();
    }
    if (child.stdin.destroyed || !child.stdin.writable) {
      throw new Error('omp: stdin 不可写（进程可能已退出）');
    }
    const line = `${JSON.stringify(frame)}\n`;
    const bytes = Buffer.byteLength(line, 'utf8');
    if (bytes > this.maxFrameBytes) {
      // 出站帧**不分片**（32 报告 §A1：分片只走入站响应/事件）；超限即协议不可达，
      // 显式报错而非静默截断（红线 8 / 1）。
      throw new Error(
        `omp: 出站帧 ${bytes}B 超过 maxFrameBytes=${this.maxFrameBytes}（入站不分片，须自行收敛载荷）`,
      );
    }
    child.stdin.write(line);
  }

  /**
   * 序列等死透：关 stdin（协议规定的最优雅退出）→ 等优雅窗口 → 树杀 → 等真退出。
   * 与 `dispose()` 的差别：这里**不**把 exited 当成功条件（`killTree` 派单后仍要
   * 等 `exit` 事件），且**不**用 `child.killed` 判死（只表示信号已发出）。
   */
  async dispose(reason?: Error): Promise<void> {
    if (this.disposed) {
      if (this.child) await awaitEngineTreeExit(this.child, SIGTERM_GRACE_MS + 1_000);
      return;
    }
    this.disposed = true;
    const error = reason ?? new Error('omp transport disposed');
    this.failReady(error);
    this.failPending(error);
    const child = this.child;
    this.child = undefined;
    if (!child) return;
    try {
      child.stdin.end();
    } catch {
      /* 清理竞态：忽略 */
    }
    const exited = await waitForExit(child, GRACEFUL_EXIT_MS);
    if (!exited) {
      log.warn('engine.omp', 'graceful stdin-close exit timed out — killing tree', { pid: child.pid });
      killEngineTree(child);
    }
    await awaitEngineTreeExit(child, SIGTERM_GRACE_MS + 1_000);
    if (child.pid) {
      untrackAppChildPid(child.pid);
      unregisterDarwinManagedChild(child.pid);
    }
  }

  // -------------------------------------------------------------- 内部实现

  private waitReady(timeoutMs: number): Promise<void> {
    if (this.readyFrame) return Promise.resolve();
    if (this.exited) return Promise.reject(this.exitError());
    return new Promise<void>((resolve, reject) => {
      this.readyWaiter = resolve;
      this.readyRejecter = reject;
      this.readyTimer = setTimeout(() => {
        const error = new Error(
          `omp: 等待 ready 超时（${timeoutMs}ms）\n${this.stderrTail}`.trim(),
        );
        this.failReady(error);
      }, timeoutMs);
      this.readyTimer.unref?.();
    });
  }

  private failReady(error: Error): void {
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = undefined;
    }
    const rejecter = this.readyRejecter;
    this.readyRejecter = undefined;
    this.readyWaiter = undefined;
    if (rejecter) rejecter(error);
  }

  private handleStdoutChunk(chunk: string): void {
    this.reader.push(chunk);
  }

  /** 单行处理：CR 剥离 / 空行 / 物理帧上限仍在 omp 侧（帧器只管切行）。 */
  private handleStdoutLine(raw: string): void {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (!line.trim()) return;
    const bytes = Buffer.byteLength(line, 'utf8');
    if (bytes > this.maxFrameBytes) {
      ompAudit('protocol-mismatch', 'inbound-line-over-limit', { bytes });
      return;
    }
    this.consumeLine(line);
  }

  private droppedProgressFrames = 0;
  private lastProgressDropLogAt = 0;

  /** 超大进度帧背压：true = 已丢弃（不 parse、不 dispatch），false = 照常走主链路。 */
  private shouldDropOversizedProgressFrame(text: string, bytes: number): boolean {
    if (bytes <= MAX_PROGRESS_FRAME_BYTES) return false;
    if (!/"type"\s*:\s*"tool_execution_update"/.test(text.slice(0, 256))) return false;
    this.droppedProgressFrames += 1;
    const now = Date.now();
    if (now - this.lastProgressDropLogAt >= PROGRESS_DROP_LOG_INTERVAL_MS) {
      this.lastProgressDropLogAt = now;
      log.warn('engine.omp', 'oversized tool progress frame dropped (backpressure)', {
        bytes,
        droppedTotal: this.droppedProgressFrames,
      });
    }
    return true;
  }

  private consumeLine(line: string): void {
    if (this.shouldDropOversizedProgressFrame(line, Buffer.byteLength(line, 'utf8'))) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      ompAudit('parse-error', 'invalid-json-frame', line.slice(0, 400));
      return;
    }
    if (!isRecord(parsed)) return;
    if (parsed.type === 'rpc_chunk') {
      this.consumeChunk(parsed);
      return;
    }
    this.dispatchInbound(parsed);
  }

  /** v2 分片重组：严格校验 index 连续 / 声明一致 / 累计字节 / UTF-8 fatal / JSON。 */
  private consumeChunk(frame: OmpFrame): void {
    const chunkId = readStr(frame.chunkId);
    const index = readInt(frame.index);
    const count = readInt(frame.count);
    const byteLength = readInt(frame.byteLength);
    const data = typeof frame.data === 'string' ? frame.data : undefined;
    const headerValid =
      chunkId !== undefined &&
      chunkId.length <= 128 &&
      index !== undefined &&
      index >= 0 &&
      count !== undefined &&
      count >= 2 &&
      count <= MAX_CHUNKS &&
      index < count &&
      byteLength !== undefined &&
      byteLength >= this.maxFrameBytes &&
      byteLength <= MAX_REASSEMBLED_BYTES &&
      data !== undefined &&
      data.length > 0 &&
      data.length <= CHUNK_BASE64_CHARS;
    if (!headerValid) {
      ompAudit('protocol-mismatch', 'invalid-rpc-chunk-header', {
        chunkId,
        index,
        count,
        byteLength,
        dataChars: data?.length,
      });
      this.assembly = undefined;
      return;
    }
    const bytes = Buffer.from(data!, 'base64');
    if (bytes.byteLength === 0 || bytes.byteLength > CHUNK_BYTES || bytes.toString('base64') !== data) {
      ompAudit('protocol-mismatch', 'invalid-rpc-chunk-payload', { chunkId, index });
      this.assembly = undefined;
      return;
    }
    if (!this.assembly) {
      if (index !== 0) {
        ompAudit('protocol-mismatch', 'out-of-order-chunk-start', { chunkId, index });
        return;
      }
      this.assembly = {
        chunkId: chunkId!,
        count: count!,
        byteLength: byteLength!,
        parts: new Array<Buffer | undefined>(count!).fill(undefined),
        nextIndex: 0,
        bytes: 0,
      };
    }
    const assembly = this.assembly;
    if (
      assembly.chunkId !== chunkId ||
      assembly.count !== count ||
      assembly.byteLength !== byteLength ||
      assembly.nextIndex !== index
    ) {
      ompAudit('protocol-mismatch', 'out-of-order-chunk', {
        expectedIndex: assembly.nextIndex,
        index,
      });
      this.assembly = undefined;
      return;
    }
    assembly.parts[index] = bytes;
    assembly.nextIndex += 1;
    assembly.bytes += bytes.byteLength;
    if (assembly.bytes > assembly.byteLength) {
      ompAudit('protocol-mismatch', 'chunk-length-mismatch', { declared: assembly.byteLength, got: assembly.bytes });
      this.assembly = undefined;
      return;
    }
    if (assembly.nextIndex < assembly.count) return;
    this.assembly = undefined;
    if (assembly.bytes !== assembly.byteLength) {
      ompAudit('protocol-mismatch', 'chunk-length-mismatch', {
        declared: assembly.byteLength,
        got: assembly.bytes,
      });
      return;
    }
    const joined = Buffer.concat(assembly.parts.filter((p): p is Buffer => p !== undefined));
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(joined);
    } catch (err) {
      ompAudit('parse-error', 'chunk-utf8-decode-failed', String(err));
      return;
    }
    if (this.shouldDropOversizedProgressFrame(text, joined.byteLength)) return;
    try {
      const parsed: unknown = JSON.parse(text);
      if (isRecord(parsed)) this.dispatchInbound(parsed);
      else ompAudit('parse-error', 'chunk-payload-not-object', text.slice(0, 200));
    } catch (err) {
      ompAudit('parse-error', 'chunk-payload-invalid-json', String(err));
    }
  }

  /** 路由：有主 `response` 兑现挂起请求；其余（含无主 response）进 tap。 */
  private dispatchInbound(frame: OmpFrame): void {
    if (frame.type === 'ready' && !this.readyFrame) {
      this.readyFrame = frame;
      const maxFrame = isRecord(frame) ? readInt(frame.maxFrameBytes) : undefined;
      if (maxFrame !== undefined && maxFrame > 0) this.maxFrameBytes = this.readerOpts.maxBufferedBytes = maxFrame;
      if (this.readyTimer) {
        clearTimeout(this.readyTimer);
        this.readyTimer = undefined;
      }
      const resolveReady = this.readyWaiter;
      this.readyWaiter = undefined;
      this.readyRejecter = undefined;
      resolveReady?.();
    }
    if (frame.type === 'response') {
      const id = readStr(frame.id);
      if (id) {
        const pending = this.pending.get(id);
        if (pending) {
          if (pending.timer) clearTimeout(pending.timer);
          this.pending.delete(id);
          pending.resolve(frame);
          return;
        }
      }
    }
    try {
      this.options.onFrame(frame);
    } catch (err) {
      log.error('engine.omp', 'frame tap threw', undefined, err);
    }
  }

  private handleStderrChunk(chunk: string): void {
    for (const line of chunk.split(/\r?\n/)) {
      if (!line.trim()) continue;
      this.stderrLines.push(line);
      if (this.stderrLines.length > STDERR_TAIL_LINES) this.stderrLines.shift();
    }
  }

  private handleProcessError(err: Error, pid?: number): void {
    const targetPid = pid ?? this.child?.pid;
    if (targetPid) {
      untrackAppChildPid(targetPid);
      unregisterDarwinManagedChild(targetPid);
    }
    if (this.disposed) return;
    log.error('engine.omp', 'engine spawn failed', { command: this.options.command }, err);
    this.failReady(err);
    this.failPending(err);
  }

  private handleProcessExit(code: number | null, signal: NodeJS.Signals | null, pid?: number): void {
    this.exited = true;
    const targetPid = pid ?? this.child?.pid;
    if (targetPid) {
      untrackAppChildPid(targetPid);
      unregisterDarwinManagedChild(targetPid);
    }
    const error = new Error(
      `omp: 进程已退出（code=${code ?? 'null'} signal=${signal ?? 'null'}）\n${this.stderrTail}`.trim(),
    );
    this.failReady(error);
    this.failPending(error);
    if (!this.disposed) {
      log.warn('engine.omp', 'engine exited', { code, signal: signal ?? 'none', pid: targetPid });
    }
    try {
      this.options.onExit({ code, signal, error });
    } catch (err) {
      log.error('engine.omp', 'exit tap threw', undefined, err);
    }
  }

  private failPending(error: Error): void {
    for (const pending of this.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private exitError(): Error {
    return new Error(`omp: 传输已关闭\n${this.stderrTail}`.trim());
  }
}
