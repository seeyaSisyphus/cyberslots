/**
 * PiTransport — Pi RPC（`pi --mode rpc`）的 stdio JSONL 传输层。
 *
 * 只做四件事：spawn、**严格 LF** 切帧、按 `id` 关联请求/响应、把每一帧交给 tap。
 * 不解释任何引擎语义（`agent_settled` / `disposition` / 扩展 UI 全在 `PiAdapter`）。
 *
 * 与 omp 的 `rpcTransport` **刻意不共用**：omp 的传输层硬性要求 v2 协商
 * （`ready` → `negotiate_protocol{2}` → `set_event_filter{delta}` → `rpc_chunk`
 * 分片重组），而 Pi RPC 面**没有** `ready` / `negotiate` / `rpc_chunk`（1.6.0 同）——
 * 套用会把「没有协商」误判成「引擎起不来」。两条协议只在「LF 切行」这一层相同，
 * 那一层已经提取为共享件 `../stdioLines`，这里直接复用。
 *
 * 三条硬约束（照 1.4.0 文档 `rpc.md` 的 Framing / Shutdown 段）：
 *   1. **只按 LF 切帧**（`\r` 由本层剥掉）；不得用 Node `readline`（它会把
 *      `U+2028`/`U+2029` 也当行边界，而它们在 JSON 字符串里合法）。
 *   2. **持续读 stdout**：客户端停读会把引擎卡在 backpressure 上；本层在整个
 *      生命周期（含 dispose 的优雅退出窗口）保持读取。
 *   3. **关 stdin = 有序退出请求**；仍要处理信号与意外退出。
 *
 * pending 终态纪律（红线 2）：所有挂起请求在 **进程退出 / dispose / 超时** 三条路径
 * 上都必须兑现（reject），绝不留下「只能靠重启清账」的等待者。长阻塞命令
 * （prompt / compact）用 `NO_TIMEOUT` 显式声明无超时，仍受退出/dispose 兜底。
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { basename } from 'node:path';

import { log } from '../../log/logger';
import { compatAudit } from '../compatAudit';
import { awaitEngineTreeExit, killEngineTree } from '../killTree';
import {
  managedChildPathHint,
  registerDarwinManagedChild,
  unregisterDarwinManagedChild,
} from '../../platform/processOwnership';
import { isolateLinuxChildProcess } from '../../platform/linuxChildIsolation';
import { createStdioLineReader } from '../stdioLines';
import { isPiResponse, parsePiFrame, type PiExtensionUIResponse, type PiFrame, type PiResponseFrame } from './piProtocol';

/** 控制面短命令默认超时（get_state / set_model / get_commands 等）。 */
export const PI_CONTROL_TIMEOUT_MS = 30_000;
/** 无超时哨兵（长阻塞命令：prompt 的响应在回合被受理时即回，compact 要等压缩完成）。 */
export const PI_NO_TIMEOUT = null;
/** 入站残 buffer 上限（无换行的半帧）：64MiB —— 工具结果可能很大，超过即协议异常。 */
const MAX_BUFFERED_BYTES = 64 * 1024 * 1024;
/** stderr 尾部留痕行数（意外退出诊断）。 */
const STDERR_TAIL_LINES = 60;
/** 关 stdin 后的优雅退出窗口。 */
const GRACEFUL_EXIT_MS = 4_000;
/** SIGTERM 后等退出的窗口。 */
const SIGTERM_GRACE_MS = 2_000;

export interface PiExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  error: Error;
}

/** 一条 stdin 命令（`type` 必填；`id` 由 `request` 分配）。 */
export type PiCommand = { type: string } & Record<string, unknown>;

/** 需要脱敏取值的启动参数（值是正文/路径/秘密，绝不落日志）。 */
const REDACTED_ARG_FLAGS = new Set([
  '--append-system-prompt',
  '--session',
  '--session-dir',
  '--extension',
]);

/**
 * 启动参数的**脱敏摘要**（日志规范：只记摘要，禁正文/payload）。
 *
 * 为什么单列纯函数：`--append-system-prompt` 的取值是完整系统提示词正文，
 * `--session/--session-dir` 是用户绝对路径 —— 直接 `args.join(' ')` 会把正文与
 * 路径落盘（R2 审查发现）。这里只给「参数名 / 计数 / 正文长度 / 会话文件名基名」，
 * 值本身一律不出现；单测直接钉死「摘要里不含正文与完整路径」。
 */
export function summarizeSpawnArgs(args: readonly string[]): {
  argCount: number;
  flags: string[];
  /** 系统提示词正文长度（只给长度，不给内容）。 */
  promptChars?: number;
  /** 会话文件基名（只给基名，不给目录）。 */
  sessionFile?: string;
  redactedValues: number;
} {
  const flags: string[] = [];
  let promptChars: number | undefined;
  let sessionFile: string | undefined;
  let redactedValues = 0;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg.startsWith('--')) {
      flags.push(arg);
      continue;
    }
    const prev = args[i - 1];
    if (!prev || !REDACTED_ARG_FLAGS.has(prev)) continue;
    redactedValues += 1;
    if (prev === '--append-system-prompt') promptChars = arg.length;
    else if (prev === '--session') sessionFile = basename(arg);
  }
  return { argCount: args.length, flags, redactedValues, ...(promptChars !== undefined ? { promptChars } : {}), ...(sessionFile ? { sessionFile } : {}) };
}

export interface PiTransportOptions {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** 帧 tap：**start() 之前**由适配器注册，启动期帧不丢。 */
  onFrame: (frame: PiFrame) => void;
  /** 进程退出通知（含 dispose 主动退出）。 */
  onExit: (exit: PiExit) => void;
}

interface PendingRequest {
  resolve: (frame: PiResponseFrame) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout | null;
  command: string;
}

/** 传输接缝（测试注入假通道；生产实现是 `PiProcessTransport`）。 */
export interface PiChannel {
  /** 发一条不需要响应的帧（扩展 UI 应答 / 后续可能的通知型命令）。 */
  write(frame: PiCommand | PiExtensionUIResponse): void;
  /** 发一条命令并等它的 `response`（按 id 关联）。 */
  request(command: PiCommand, opts?: { timeoutMs?: number | null }): Promise<PiResponseFrame>;
  dispose(reason?: Error): Promise<void>;
  readonly exited: boolean;
  readonly stderrTail: string;
  readonly pid: number | undefined;
}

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

export class PiProcessTransport implements PiChannel {
  private child: ChildProcessWithoutNullStreams | undefined;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly options: PiTransportOptions;
  private readonly stderrLines: string[] = [];
  private nextId = 0;
  private disposed = false;
  private exitedFlag = false;
  private readonly reader = createStdioLineReader({
    maxBufferedBytes: MAX_BUFFERED_BYTES,
    onOverflow: (bytes) => {
      compatAudit.record('pi', 'protocol-mismatch', 'inbound-buffer-over-limit-without-newline', { bytes });
    },
    onLine: (line) => this.handleLine(line),
  });

  constructor(options: PiTransportOptions) {
    this.options = options;
  }

  get exited(): boolean {
    return this.exitedFlag;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  get stderrTail(): string {
    return this.stderrLines.slice(-STDERR_TAIL_LINES).join('\n');
  }

  /** spawn 子进程。Pi 没有握手帧，spawn 成功即「可发命令」。 */
  start(): void {
    const { command, args, cwd, env } = this.options;
    // **永不 shell**：Windows 的 .cmd/.ps1 入口已在 resolvePi 里解析成
    // 「node + cli.js」（参数边界由 argv 数组保证，契约 408）。这里再加一道断言，
    // 防止将来有人把 shell 选项带回来。
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
    });
    this.child = child;
    const childPid = child.pid;
    if (childPid && process.platform === 'darwin') {
      registerDarwinManagedChild({
        pid: childPid,
        pathHint: managedChildPathHint(command, args, 'pi'),
        kind: 'pi',
      });
    }
    if (childPid) {
      void isolateLinuxChildProcess({ pid: childPid, kind: 'engine-session', tag: 'pi' });
    }
    log.info('engine.pi', 'engine spawned', {
      // 只记摘要：命令基名 + 参数名/计数 + 正文长度 + 会话文件基名（不含正文与完整路径）。
      command: basename(command),
      cwd,
      pid: childPid,
      ...summarizeSpawnArgs(args),
    });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.reader.push(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => this.handleStderr(chunk));
    child.on('error', (err: Error) => this.handleExit(null, null, err, childPid));
    child.on('exit', (code, signal) => this.handleExit(code, signal, undefined, childPid));
    child.stdin.on('error', (err: Error) => {
      // EPIPE 是「进程已死」的常见伴随信号：终态由 exit 统一结算，这里只留痕。
      log.warn('engine.pi', 'stdin error', { message: err.message });
    });
  }

  write(frame: PiCommand | PiExtensionUIResponse): void {
    void this.writeFrame(frame);
  }

  /** 写一帧并**尊重 stdin backpressure**（大图/长 prompt 可能超过管道缓冲）。
   *  Pi 文档要求客户端在写命令时遵守背压；不等待 drain 会把数据堆在用户态缓冲，
   *  进程被卡住时既看不出「没发出去」也无从限流。 */
  private async writeFrame(frame: PiCommand | PiExtensionUIResponse): Promise<void> {
    const child = this.child;
    if (!child || this.exitedFlag || this.disposed) return;
    try {
      const flushed = child.stdin.write(`${JSON.stringify(frame)}\n`);
      if (!flushed) {
        await new Promise<void>((resolve) => {
          const done = (): void => {
            child.stdin.off('drain', done);
            child.stdin.off('close', done);
            resolve();
          };
          child.stdin.once('drain', done);
          child.stdin.once('close', done);
        });
      }
    } catch (err) {
      compatAudit.record('pi', 'protocol-mismatch', 'stdin-write-failed', {
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  request(command: PiCommand, opts?: { timeoutMs?: number | null }): Promise<PiResponseFrame> {
    if (!this.child || this.exitedFlag) {
      return Promise.reject(this.exitError());
    }
    this.nextId += 1;
    const id = `cs-${this.nextId}`;
    const wire = { ...command, id };
    const timeoutMs = opts?.timeoutMs === undefined ? PI_CONTROL_TIMEOUT_MS : opts.timeoutMs;
    return new Promise<PiResponseFrame>((resolve, reject) => {
      let timer: NodeJS.Timeout | null = null;
      if (timeoutMs !== PI_NO_TIMEOUT) {
        timer = setTimeout(() => {
          this.pending.delete(id);
          // 超时也必须从台账里消失（红线 2：账本只增不减 = 死锁温床）。
          compatAudit.record('pi', 'protocol-mismatch', `request-timeout:${command.type}`, { id, timeoutMs });
          reject(new Error(`pi: ${command.type} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }
      this.pending.set(id, { resolve, reject, timer, command: command.type });
      void this.writeFrame(wire);
    });
  }

  async dispose(reason?: Error): Promise<void> {
    if (this.disposed) {
      if (this.child) await awaitEngineTreeExit(this.child, SIGTERM_GRACE_MS + 1_000);
      return;
    }
    this.disposed = true;
    this.failPending(reason ?? new Error('pi transport disposed'));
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
      log.warn('engine.pi', 'graceful stdin-close exit timed out — killing tree', { pid: child.pid });
      killEngineTree(child);
    }
    await awaitEngineTreeExit(child, SIGTERM_GRACE_MS + 1_000);
    if (child.pid) unregisterDarwinManagedChild(child.pid);
  }

  // -------------------------------------------------------------- 内部

  private handleLine(line: string): void {
    const { frame, error, skip } = parsePiFrame(line);
    if (skip) return;
    if (error || !frame) {
      compatAudit.record('pi', 'protocol-mismatch', error ?? 'unparsable-frame', line.slice(0, 500));
      return;
    }
    if (isPiResponse(frame)) {
      const id = frame.id;
      if (typeof id === 'string' && this.pending.has(id)) {
        const pending = this.pending.get(id) as PendingRequest;
        this.pending.delete(id);
        if (pending.timer) clearTimeout(pending.timer);
        pending.resolve(frame);
        return;
      }
      // 无主响应（1.4.0 的 parse 失败响应没有 id）：照常进 tap，由适配器留痕。
    }
    this.options.onFrame(frame);
  }

  private handleStderr(chunk: string): void {
    for (const line of chunk.split('\n')) {
      if (!line.trim()) continue;
      this.stderrLines.push(line);
      if (this.stderrLines.length > STDERR_TAIL_LINES * 4) this.stderrLines.splice(0, this.stderrLines.length - STDERR_TAIL_LINES * 2);
    }
  }

  private handleExit(code: number | null, signal: NodeJS.Signals | null, error?: Error, pid?: number): void {
    if (this.exitedFlag) return;
    this.exitedFlag = true;
    const targetPid = pid ?? this.child?.pid;
    if (targetPid) unregisterDarwinManagedChild(targetPid);
    const exit: PiExit = { code, signal, error: error ?? this.exitError(code, signal) };
    this.failPending(exit.error);
    this.options.onExit(exit);
  }

  private exitError(code?: number | null, signal?: NodeJS.Signals | null): Error {
    const detail = code !== undefined ? `code=${code ?? 'null'} signal=${signal ?? 'null'}` : 'process not running';
    const tail = this.stderrTail;
    return new Error(`pi process exited (${detail})${tail ? `\n${tail}` : ''}`);
  }

  private failPending(error: Error): void {
    for (const [, pending] of this.pending) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}

/** 生产通道工厂：spawn 并返回已启动的传输实例（测试注入假通道时替换它）。 */
export function createPiProcessChannel(options: PiTransportOptions): PiChannel {
  const transport = new PiProcessTransport(options);
  transport.start();
  return transport;
}
