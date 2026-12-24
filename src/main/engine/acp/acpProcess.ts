/**
 * ACP 子进程壳 —— 只做「spawn + stdio 字节流 + stderr 环 + 整树清理」。
 *
 * 协议栈（SDK `ClientSideConnection` / 手写 NDJSON）在 `acpChannel.ts`：
 * 这里不解析任何 JSON，只把 stdin/stdout 暴露为 WHATWG 流，让两家 ACP 引擎
 * 复用同一套 OS 生命周期口径（契约 173 的 stderr 尾巴、契约 200 的 `killTree`
 * 共享件、契约 408 的数组参数直传）。
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

import { log } from '../../log/logger';
import {
  managedChildPathHint,
  registerDarwinManagedChild,
  unregisterDarwinManagedChild,
} from '../../platform/processOwnership';
import { isolateLinuxChildProcess } from '../../platform/linuxChildIsolation';
import { awaitEngineTreeExit, killEngineTree } from '../killTree';

export interface AcpProcessExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderrTail: readonly string[];
  error?: Error;
}

/** 帧级观测（录制器专用接缝）：原样透传 NDJSON 分片，只读、不改收发行为。 */
export interface AcpFrameTap {
  onWrite?: (chunk: Uint8Array) => void;
  onRead?: (chunk: Uint8Array) => void;
}

export interface AcpProcessSpawnOptions {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  shell?: boolean;
  /** POSIX 上以独立进程组启动（默认非 win32）；与 `treeKillGroup` 配套。 */
  detached?: boolean;
  /** 整树杀是否按进程组（默认等于 `detached`，保持两家现状）。 */
  treeKillGroup?: boolean;
  tap?: AcpFrameTap;
  /** stderr 环形缓冲行数（默认 60，两家一致）。 */
  stderrTailLines?: number;
  onExit?: (info: AcpProcessExitInfo) => void;
  /** 进程级告警的日志 scope（如 `engine.antigravity`）。 */
  logScope?: string;
}

export interface AcpProcess {
  readonly pid: number | undefined;
  readonly stderrTail: readonly string[];
  /** 进程是否已退出或已释放（供温备池摘除与健康校验用）。 */
  readonly exited?: boolean;
  /** 写给引擎的 NDJSON 字节流（已挂 `tap.onWrite`）。 */
  readonly writable: WritableStream<Uint8Array>;
  /** 引擎回写的 NDJSON 字节流（已挂 `tap.onRead`）。 */
  readonly readable: ReadableStream<Uint8Array>;
  /** 运行期重绑退出回调（1:1 温备池移交/回收用）。 */
  setOnExit?(onExit: ((info: AcpProcessExitInfo) => void) | undefined): void;
  /** 清空 stderr 环形尾（按代际/复用清零，守契约 173）。 */
  clearStderrTail?(): void;
  dispose(): Promise<void>;
}

const DEFAULT_STDERR_TAIL_LINES = 60;

export function spawnAcpProcess(options: AcpProcessSpawnOptions): AcpProcess {
  const detached = options.detached ?? process.platform !== 'win32';
  const child: ChildProcessWithoutNullStreams = spawn(options.command, options.args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    shell: options.shell === true,
    detached,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  if (child.pid) {
    registerDarwinManagedChild({
      pid: child.pid,
      pathHint: managedChildPathHint(options.command, options.args, 'acp'),
      kind: 'acp',
    });
  }
  if (child.pid) {
    const tag = options.logScope?.replace(/^engine\./, '') || 'acp';
    void isolateLinuxChildProcess({ pid: child.pid, kind: 'engine-session', tag });
  }
  const stderrTail: string[] = [];
  const maxStderrLines = options.stderrTailLines ?? DEFAULT_STDERR_TAIL_LINES;
  let disposed = false;
  let exited = false;
  let currentOnExit = options.onExit;

  const output = new WritableStream<Uint8Array>({
    write(chunk) {
      options.tap?.onWrite?.(chunk);
      return new Promise<void>((resolve, reject) => {
        child.stdin.write(chunk, (error) => (error ? reject(error) : resolve()));
      });
    },
  });
  const input = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for await (const chunk of child.stdout) {
          options.tap?.onRead?.(new Uint8Array(chunk));
          controller.enqueue(new Uint8Array(chunk));
        }
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
  });

  const notifyExit = (info: AcpProcessExitInfo): void => {
    if (exited) return;
    exited = true;
    if (child.pid) unregisterDarwinManagedChild(child.pid);
    currentOnExit?.(info);
  };

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    for (const line of chunk.split(/\r?\n/)) {
      if (!line.trim()) continue;
      stderrTail.push(line);
      if (stderrTail.length > maxStderrLines) stderrTail.shift();
    }
  });
  child.on('error', (error) => {
    log.warn(options.logScope ?? 'engine.acp', 'ACP process error', { pid: child.pid }, error);
    notifyExit({ code: null, signal: null, stderrTail: [...stderrTail], error });
  });
  child.on('exit', (code, signal) => {
    notifyExit({ code, signal, stderrTail: [...stderrTail] });
  });

  return {
    pid: child.pid,
    stderrTail,
    get exited() {
      return exited || disposed;
    },
    writable: output,
    readable: input,
    setOnExit(onExit) {
      currentOnExit = onExit;
    },
    clearStderrTail() {
      stderrTail.length = 0;
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      try {
        child.stdin.end();
      } catch {
        // The process may already have closed its stdin.
      }
      killEngineTree(child, { group: options.treeKillGroup ?? detached });
      await awaitEngineTreeExit(child);
    },
  };
}
