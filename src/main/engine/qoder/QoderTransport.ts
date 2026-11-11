/**
 * QoderTransport — `qodercli --acp` 的 stdio JSON-RPC 通道（NDJSON 帧）。
 * 每行一条 JSON-RPC 2.0 消息：本模块只做「写请求 / 收消息 / 关联回执 / 取消待回执」，
 * 协议语义在 `QoderAdapter`。
 *
 * 进程壳（spawn / stdio / stderr 环 / 整树清理）已下沉到 `../acp/acpProcess`；这里
 * 保留 qoder 方言：显式 `detached:false`（只杀直接子进程）、8MiB 行缓冲溢出杀树、
 * 进程退出时按 exit 拒绝 pending（基座只发 onExit，不碰协议层）。
 */

import { log } from '../../log/logger';
import { spawnAcpProcess } from '../acp/acpProcess';
import { createStdioLineReader } from '../stdioLines';
import type { JsonRpcError, JsonRpcMessage, JsonRpcRequest } from './qoderProtocol';
import { isResponse } from './qoderProtocol';

/** stdout 行缓冲硬上限（8MiB）；普通请求兜底 30s，`session/prompt` 传 0 = 不设超时。 */
const MAX_STDOUT_BUFFER_CHARS = 8 * 1024 * 1024;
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
  const pending = new Map<string, Pending>();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let nextId = 1;
  let disposed = false;
  let exited = false;

  /** 取出并清掉一个待回执（响应/超时/退出共用，顺带清定时器）。 */
  const take = (key: string): Pending | undefined => {
    const p = pending.get(key);
    if (!p) return undefined;
    pending.delete(key);
    if (p.timer) clearTimeout(p.timer);
    return p;
  };
  const rejectAll = (err: Error): void => {
    for (const key of [...pending.keys()]) take(key)?.reject(err);
  };

  const proc = spawnAcpProcess({
    command: opts.command,
    args: opts.args,
    cwd: opts.cwd,
    env: opts.env,
    shell: opts.shell === true,
    // qodercli 现状：不独立进程组，只杀直接子进程（不改 AG 的 detached 口径）。
    detached: false,
    treeKillGroup: false,
    logScope: 'engine.qoder',
    onExit: (info) => {
      if (exited) return;
      exited = true;
      const reason = info.error
        ? `spawn failed: ${info.error.message}`
        : `qodercli exited (code=${String(info.code)})`;
      rejectAll(new QoderTransportError(reason));
      opts.onExit({ code: info.code, signal: info.signal, stderrTail: [...info.stderrTail], ...(info.error ? { error: info.error } : {}) });
    },
  });
  const writer = proc.writable.getWriter();
  const write = (msg: unknown): void => {
    if (!disposed && !exited) {
      void writer
        .write(encoder.encode(`${JSON.stringify(msg)}\n`))
        .catch((err) => log.warn('engine.qoder', 'stdin write failed', {}, err instanceof Error ? err : undefined));
    }
  };

  const reader = createStdioLineReader({
    maxBufferedBytes: MAX_STDOUT_BUFFER_CHARS,
    onOverflow: () => {
      log.warn('engine.qoder', 'stdout buffer overflow — killing engine', {});
      void proc.dispose();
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
      if (!isResponse(msg)) return opts.onMessage(msg);
      const key = String(msg.id);
      const p = take(key);
      if (!p) return void log.debug('engine.qoder', 'late JSON-RPC response dropped', { id: key });
      if (msg.error) p.reject(new QoderTransportError(msg.error.message, msg.error.code));
      else p.resolve(msg.result);
    },
  });
  void (async () => {
    // 不用 `for await (… of ReadableStream)`：test tsconfig 的 lib 没有 DOM 的
    // asyncIterator 声明（node 配置能过、tests 配置报 TS2504）。显式 reader 循环两种
    // 配置都成立，语义相同（读到 done 为止，chunk 走同一个行读器）。
    const streamReader = proc.readable.getReader();
    try {
      for (;;) {
        const { done, value } = await streamReader.read();
        if (done) break;
        if (value) reader.push(decoder.decode(value, { stream: true }));
      }
    } catch (err) {
      log.warn('engine.qoder', 'stdout read failed', {}, err instanceof Error ? err : undefined);
    }
  })();

  const request = (method: string, params: unknown, reqOpts?: QoderRequestOptions): Promise<unknown> => {
    if (disposed || exited) return Promise.reject(new QoderTransportError('qodercli is not running'));
    const id = nextId++;
    const msg: JsonRpcRequest = { jsonrpc: '2.0', id, method, params };
    const timeoutMs = reqOpts?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    return new Promise<unknown>((resolve, reject) => {
      const p: Pending = { resolve, reject };
      if (timeoutMs > 0) {
        p.timer = setTimeout(() => take(String(id))?.reject(new QoderTransportError(`request timeout: ${method}`)), timeoutMs);
        p.timer.unref?.();
      }
      pending.set(String(id), p);
      write(msg);
    });
  };

  return {
    pid: proc.pid,
    request,
    notify: (method, params) => write({ jsonrpc: '2.0', method, params }),
    respond: (id, result) => write({ jsonrpc: '2.0', id, result }),
    respondError: (id, code, message) => write({ jsonrpc: '2.0', id, error: { code, message } as JsonRpcError }),
    async dispose() {
      if (disposed) return;
      disposed = true;
      rejectAll(new QoderTransportError('qodercli disposed'));
      await proc.dispose();
    },
  };
}
