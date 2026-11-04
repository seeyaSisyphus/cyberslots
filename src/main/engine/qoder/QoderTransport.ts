/**
 * QoderTransport — `qodercli --acp` 的 stdio JSON-RPC 通道（NDJSON 帧）。
 *
 * ACP 的 stdio 传输是**逐行 JSON**（不是 LSP 的 Content-Length 头）：每行一条
 * JSON-RPC 2.0 消息。本模块只负责「写请求 / 收消息 / 关联回执 / 取消待回执」，
 * 协议语义在 `QoderAdapter`。
 *
 * 与其它引擎适配器的传输层同口径：
 *   · 不依赖 shell（契约 408：跨平台 spawn 不得拼 shell 字符串）；
 *   · stdout 行缓冲有硬上限（畸形/洪水输出的堆保护闸）；
 *   · dispose 必须 `killEngineTree` + `awaitEngineTreeExit` **串行等死透**
 *     （不能用 `child.killed` 判死）。
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

import { log } from '../../log/logger';
import { awaitEngineTreeExit, killEngineTree } from '../killTree';
import { createStdioLineReader } from '../stdioLines';
import type { JsonRpcError, JsonRpcMessage, JsonRpcRequest } from './qoderProtocol';
import { isResponse } from './qoderProtocol';

/** stdout 行缓冲硬上限（8MiB，与其它适配器一致）。 */
const MAX_STDOUT_BUFFER_CHARS = 8 * 1024 * 1024;
/** 普通请求的兜底超时；`session/prompt` 由调用方传 0（回合可长达数小时）。 */
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export interface QoderTransportOptions {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Windows `.cmd`/`.bat` 入口需要 cmd.exe；原生二进制不设。 */
  shell?: boolean;
  onMessage: (msg: JsonRpcMessage) => void;
  onExit: (info: { code: number | null; signal: NodeJS.Signals | null; stderrTail: string[]; error?: Error }) => void;
}

export interface QoderRequestOptions {
  /** 0 = 不设超时（回合请求）。缺省 30s。 */
  timeoutMs?: number;
}

export interface QoderChannel {
  readonly pid: number | undefined;
  request(method: string, params: unknown, opts?: QoderRequestOptions): Promise<unknown>;
  notify(method: string, params: unknown): void;
  /** 回执 agent 发来的 client 请求（session/request_permission 等）。 */
  respond(id: number | string, result: unknown): void;
  respondError(id: number | string, code: number, message: string): void;
  dispose(): Promise<void>;
}

export class QoderTransportError extends Error {
  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message);
    this.name = 'QoderTransportError';
  }
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer?: NodeJS.Timeout;
}

export function createQoderProcessChannel(opts: QoderTransportOptions): QoderChannel {
  const child: ChildProcessWithoutNullStreams = spawn(opts.command, opts.args, {
    cwd: opts.cwd,
    env: opts.env,
    shell: opts.shell === true,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  }) as ChildProcessWithoutNullStreams;

  const pending = new Map<string, Pending>();
  const stderrTail: string[] = [];
  let nextId = 1;
  let disposed = false;
  let exited = false;

  const rejectAll = (err: Error): void => {
    for (const [key, p] of pending) {
      pending.delete(key);
      if (p.timer) clearTimeout(p.timer);
      p.reject(err);
    }
  };

  const write = (msg: unknown): void => {
    if (disposed || exited) return;
    try {
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    } catch (err) {
      log.warn('engine.qoder', 'stdin write failed', {}, err instanceof Error ? err : undefined);
    }
  };

  const reader = createStdioLineReader({
    maxBufferedBytes: MAX_STDOUT_BUFFER_CHARS,
    onOverflow: () => {
      log.warn('engine.qoder', 'stdout buffer overflow — killing engine', {});
      killEngineTree(child);
    },
    onLine: (raw) => {
      const line = raw.trim();
      if (!line) return;
      let msg: JsonRpcMessage;
      try {
        msg = JSON.parse(line) as JsonRpcMessage;
      } catch (err) {
        log.warn('engine.qoder', 'malformed JSON-RPC line dropped', { chars: line.length }, err instanceof Error ? err : undefined);
        return;
      }
      if (isResponse(msg)) {
        const key = String(msg.id);
        const p = pending.get(key);
        if (p) {
          pending.delete(key);
          if (p.timer) clearTimeout(p.timer);
          if (msg.error) {
            p.reject(new QoderTransportError(msg.error.message, msg.error.code));
          } else {
            p.resolve(msg.result);
          }
          return;
        }
        // 迟到的已超时回执：只留痕，不崩、不猜。
        log.debug('engine.qoder', 'late JSON-RPC response dropped', { id: key });
        return;
      }
      opts.onMessage(msg);
    },
  });

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d: string) => reader.push(d));
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d: string) => {
    for (const line of d.split(/\r?\n/)) {
      if (!line.trim()) continue;
      stderrTail.push(line);
      if (stderrTail.length > 60) stderrTail.shift();
    }
  });
  child.on('error', (err) => {
    if (exited) return;
    exited = true;
    rejectAll(new QoderTransportError(`spawn failed: ${err.message}`));
    opts.onExit({ code: null, signal: null, stderrTail: [...stderrTail], error: err });
  });
  child.on('exit', (code, signal) => {
    if (exited) return;
    exited = true;
    rejectAll(new QoderTransportError(`qodercli exited (code=${String(code)})`));
    opts.onExit({ code, signal, stderrTail: [...stderrTail] });
  });

  const request = (method: string, params: unknown, reqOpts?: QoderRequestOptions): Promise<unknown> => {
    if (disposed || exited) return Promise.reject(new QoderTransportError('qodercli is not running'));
    const id = nextId++;
    const msg: JsonRpcRequest = { jsonrpc: '2.0', id, method, params };
    const timeoutMs = reqOpts?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    return new Promise<unknown>((resolve, reject) => {
      const p: Pending = { resolve, reject };
      if (timeoutMs > 0) {
        p.timer = setTimeout(() => {
          if (!pending.delete(String(id))) return;
          reject(new QoderTransportError(`request timeout: ${method}`));
        }, timeoutMs);
        p.timer.unref?.();
      }
      pending.set(String(id), p);
      write(msg);
    });
  };

  return {
    pid: child.pid,
    request,
    notify(method, params) {
      write({ jsonrpc: '2.0', method, params });
    },
    respond(id, result) {
      write({ jsonrpc: '2.0', id, result });
    },
    respondError(id, code, message) {
      const error: JsonRpcError = { code, message };
      write({ jsonrpc: '2.0', id, error });
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      rejectAll(new QoderTransportError('qodercli disposed'));
      try {
        child.stdin.end();
      } catch {
        /* already closed */
      }
      killEngineTree(child);
      await awaitEngineTreeExit(child);
    },
  };
}
