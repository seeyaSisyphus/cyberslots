/**
 * devtoolsAuth —— Chrome 144+/147+ 日常浏览器 CDP WebSocket 认证直连与传输接管。
 *
 * 关键约束：
 * - 跳过 `/json/version`（Chrome 144+/147+ 附着模式可能 404），直接以 `DevToolsActivePort`
 *   校验后的 `wsPath` 打开回环 WebSocket；
 * - 全程共享单一 `performance.now()` deadline；剩余 `<= 0` 直接拒绝（严禁传 `timeout: 0` 给
 *   Playwright `connectOverCDP` 或负数给 `ws` `handshakeTimeout`）；
 * - `followRedirects: false` + `maxPayload: 256 MiB`；`unexpected-response` 立即 `resume()` +
 *   `terminate()`，绝不读取/拼接响应体或把 token（含首 4 位）写入日志或错误文案；
 * - Token 仅在 WS `'open'` 且 `isAttemptCurrent()` 仍为真时按 seq CAS 写入；403 compare-and-delete
 *   保留 `seq` tombstone，防旧 attempt 复活已删 token；
 * - `ConnectOverCDPTransport` 使用 `'buffering' | 'draining' | 'live' | 'closed'` 单一 FIFO
 *   状态机，忽略 Playwright `_onClose` 的 `undefined` 重置，保证消息与关闭顺序且至多冲刷一次。
 */

import { chromium, type Browser, type ConnectOverCDPTransport } from "playwright-core";
import WebSocket from "ws";

import { L } from "../../i18n";
import { log } from "../../log/logger";
import type { BrowserHostLike } from "../hostTypes";

const MAX_WS_PAYLOAD_BYTES = 256 * 1024 * 1024;
const TOKEN_STORE_MAX_ENTRIES = 16;
const AUTH_HEADER_NAME = "x-devtools-auth-token";
const FALLBACK_NET_CODES = new Set(["ECONNREFUSED", "EADDRNOTAVAIL", "ENETUNREACH"]);

export interface EverydayAttachCandidate {
  port: number;
  wsPath?: string;
  profileDir: string;
  label: string;
}

export interface ClosableSocket {
  readonly readyState?: number;
  close(): void;
  terminate?(): void;
}

export interface EverydayCdpHostLike extends BrowserHostLike {
  getAttachCandidate(): EverydayAttachCandidate | undefined;
  getTokenStore(): DevToolsAuthTokenStore;
  registerActiveSocket(socket: ClosableSocket): () => void;
  getLifecycleGeneration(): number;
  cancelPendingAttach?(): void;
}

export function isEverydayCdpHost(host: BrowserHostLike): host is EverydayCdpHostLike {
  return (
    host.mode === "everyday" &&
    typeof (host as Partial<EverydayCdpHostLike>).getAttachCandidate === "function" &&
    typeof (host as Partial<EverydayCdpHostLike>).getTokenStore === "function" &&
    typeof (host as Partial<EverydayCdpHostLike>).registerActiveSocket === "function" &&
    typeof (host as Partial<EverydayCdpHostLike>).getLifecycleGeneration === "function"
  );
}

/** 零分支转发：`BrowserService.stop()` 同步前置段取消在途 Everyday 握手（不增加调用方分支数）。 */
export function cancelEverydayPendingAttach(host: BrowserHostLike): void {
  if (isEverydayCdpHost(host)) host.cancelPendingAttach?.();
}

/** 校验 `DevToolsActivePort` 第二行 `wsPath`（严格 `/devtools/browser` 或 `/devtools/browser/<id>`，禁编码/控制字符/穿越/多余段）。 */
export function validateDevToolsWsPath(raw: string): string | undefined {
  if (!raw) return undefined;
  if (!/^\/devtools\/browser(?:\/[A-Za-z0-9_-]+)?$/.test(raw)) return undefined;
  return raw;
}

interface TokenEntry {
  token: string;
  seq: number;
}

/**
 * 进程内轻量 token 缓存（上限 16，按插入顺序淘汰）：
 * - 活跃 token 与 per-key tombstone（`deletedSeq`，上限 64）分离：删除 B 不会抬高无关 key A 的水位；
 *   仅当 tombstone 自身被淘汰时才抬高 `evictedFloorSeq`，严格 `!==` CAS 防止旧 attempt 复活已删 token；
 * - 作用域：同实例断连重连复用（不承诺跨 Chrome 重启免授权）。
 */
const TOKEN_TOMBSTONE_MAX_ENTRIES = 64;

export class DevToolsAuthTokenStore {
  private readonly entries = new Map<string, TokenEntry>();
  private readonly deletedSeq = new Map<string, number>();
  private globalSeq = 0;
  private evictedFloorSeq = 0;

  private keyOf(port: number, wsPath: string): string {
    return `${port}:${wsPath}`;
  }

  private floorOf(key: string): number {
    return Math.max(this.deletedSeq.get(key) ?? 0, this.evictedFloorSeq);
  }

  private recordTombstone(key: string, seq: number): void {
    this.deletedSeq.delete(key);
    this.deletedSeq.set(key, seq);
    while (this.deletedSeq.size > TOKEN_TOMBSTONE_MAX_ENTRIES) {
      const oldest = this.deletedSeq.entries().next().value as [string, number] | undefined;
      if (!oldest) break;
      if (oldest[1] > this.evictedFloorSeq) this.evictedFloorSeq = oldest[1];
      this.deletedSeq.delete(oldest[0]);
    }
  }

  peek(port: number, wsPath: string): string | undefined {
    return this.entries.get(this.keyOf(port, wsPath))?.token;
  }

  seqOf(port: number, wsPath: string): number {
    const key = this.keyOf(port, wsPath);
    return this.entries.get(key)?.seq ?? this.floorOf(key);
  }

  commitIfCurrent(port: number, wsPath: string, token: string, expectedSeq: number): boolean {
    if (!token) return false;
    const key = this.keyOf(port, wsPath);
    const cur = this.entries.get(key);
    const curSeq = cur?.seq ?? this.floorOf(key);
    if (curSeq !== expectedSeq) return false;
    if (cur) {
      this.entries.delete(key);
    } else if (this.entries.size >= TOKEN_STORE_MAX_ENTRIES) {
      const oldest = this.entries.entries().next().value as [string, TokenEntry] | undefined;
      if (oldest) {
        this.recordTombstone(oldest[0], oldest[1].seq);
        this.entries.delete(oldest[0]);
      }
    }
    this.globalSeq += 1;
    this.deletedSeq.delete(key);
    this.entries.set(key, { token, seq: this.globalSeq });
    return true;
  }

  compareAndDelete(port: number, wsPath: string, expectedToken: string): boolean {
    const key = this.keyOf(port, wsPath);
    const cur = this.entries.get(key);
    if (!cur || cur.token !== expectedToken) return false;
    this.entries.delete(key);
    this.globalSeq += 1;
    this.recordTombstone(key, this.globalSeq);
    return true;
  }

  clear(): void {
    this.entries.clear();
    this.deletedSeq.clear();
    this.globalSeq += 1;
    this.evictedFloorSeq = this.globalSeq;
  }
}

/** 从 HTTP `rawHeaders` 提取 `x-devtools-auth-token`；出现重复且不一致的头时 fail-closed 返回 undefined。 */
export function extractAuthTokenFromRawHeaders(rawHeaders: readonly string[]): string | undefined {
  let found: string | undefined;
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const name = rawHeaders[i];
    const value = rawHeaders[i + 1];
    if (typeof name !== "string" || typeof value !== "string") continue;
    if (name.toLowerCase() !== AUTH_HEADER_NAME) continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    if (found !== undefined && found !== trimmed) return undefined;
    found = trimmed;
  }
  return found;
}

type TransportState = "buffering" | "draining" | "live" | "closed";
type QueuedEvent = { kind: "message"; data: object } | { kind: "close"; reason?: string };

/** 供测试直接校验接管状态机的最小 WebSocket 面。 */
export interface WsLike {
  readyState: number;
  send(data: string, cb: (err?: Error) => void): void;
  close(): void;
  terminate?(): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
}

/**
 * 将已处于 OPEN 态的 WebSocket 封装为 Playwright `ConnectOverCDPTransport`。
 * 单一 FIFO 状态机覆盖 `'buffering' | 'draining' | 'live' | 'closed'`。
 */
export function createManagedCdpTransport(
  ws: WsLike,
  onDispose?: () => void,
): ConnectOverCDPTransport & { isClosed(): boolean } {
  const WS_OPEN = WebSocket.OPEN;
  let state: TransportState = "buffering";
  let wsClosed = ws.readyState !== WS_OPEN;
  let consumerClosed = false;
  let closeNotified = false;
  let disposed = false;
  let onmessageFn: ((message: object) => void) | undefined;
  let oncloseFn: ((reason?: string) => void) | undefined;
  const queue: QueuedEvent[] = [];
  let flushScheduled = false;

  const disposeOnce = (): void => {
    if (disposed) return;
    disposed = true;
    onDispose?.();
  };

  if (wsClosed) {
    disposeOnce();
  }

  const deliverClose = (reason?: string): void => {
    if (closeNotified) return;
    closeNotified = true;
    state = "closed";
    try {
      oncloseFn?.(reason);
    } catch {
      /* 忽略消费者关闭回调异常 */
    }
  };

  const flush = (): void => {
    flushScheduled = false;
    if (state === "closed" || !onmessageFn || !oncloseFn) return;
    state = "draining";
    while (queue.length > 0) {
      if (closeNotified || consumerClosed) {
        if (!closeNotified) deliverClose("transport-closed");
        queue.length = 0;
        return;
      }
      const ev = queue.shift()!;
      if (ev.kind === "message") {
        try {
          onmessageFn(ev.data);
        } catch {
          /* 单帧消费异常不得中断排空或造成未捕获异常 */
        }
      } else {
        deliverClose(ev.reason);
        queue.length = 0;
        return;
      }
    }
    state = wsClosed ? "closed" : "live";
    if (wsClosed) deliverClose();
  };

  const scheduleFlushIfReady = (): void => {
    if (flushScheduled || state !== "buffering") return;
    if (!onmessageFn || !oncloseFn) return;
    flushScheduled = true;
    queueMicrotask(flush);
  };

  const enqueueOrEmitMessage = (raw: unknown): void => {
    let parsed: object;
    try {
      const text =
        typeof raw === "string"
          ? raw
          : Buffer.isBuffer(raw)
            ? raw.toString("utf8")
            : Array.isArray(raw)
              ? Buffer.concat(raw as Buffer[]).toString("utf8")
              : raw instanceof ArrayBuffer
                ? Buffer.from(raw).toString("utf8")
                : ArrayBuffer.isView(raw)
                  ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("utf8")
                  : String(raw ?? "");
      const val = JSON.parse(text) as unknown;
      if (!val || typeof val !== "object") return;
      parsed = val as object;
    } catch {
      return;
    }
    if (state === "closed" || closeNotified) return;
    if (state === "live") {
      try {
        onmessageFn?.(parsed);
      } catch {
        /* 单帧异常不崩传输层 */
      }
      return;
    }
    queue.push({ kind: "message", data: parsed });
  };

  const enqueueOrEmitClose = (reason?: string): void => {
    if (wsClosed) return;
    wsClosed = true;
    disposeOnce();
    if (state === "closed" || closeNotified) return;
    if (state === "live") {
      deliverClose(reason);
      return;
    }
    queue.push({ kind: "close", reason });
    scheduleFlushIfReady();
  };

  ws.on("message", (data: unknown) => enqueueOrEmitMessage(data));
  ws.on("close", (_code: unknown, reasonBuf: unknown) => {
    const reason = Buffer.isBuffer(reasonBuf)
      ? reasonBuf.toString("utf8")
      : typeof reasonBuf === "string"
        ? reasonBuf
        : undefined;
    enqueueOrEmitClose(reason);
  });
  ws.on("error", () => {
    enqueueOrEmitClose("websocket-error");
  });

  const closeSocket = (): void => {
    consumerClosed = true;
    const alreadyClosed = wsClosed;
    enqueueOrEmitClose("transport-closed");
    if (state === "draining") {
      deliverClose("transport-closed");
      queue.length = 0;
    }
    if (!alreadyClosed) {
      try {
        ws.close();
      } catch {
        try {
          ws.terminate?.();
        } catch {
          /* ignore */
        }
      }
    }
  };

  const transport: ConnectOverCDPTransport & { isClosed(): boolean } = {
    send(message: object): void {
      if (wsClosed || state === "closed" || ws.readyState !== WS_OPEN) {
        throw new Error(L("CDP WebSocket 已关闭", "CDP WebSocket is closed"));
      }
      const payload = JSON.stringify(message);
      try {
        ws.send(payload, (err?: Error) => {
          if (err) closeSocket();
        });
      } catch (err) {
        closeSocket();
        throw err;
      }
    },
    close(): void {
      closeSocket();
    },
    isClosed(): boolean {
      return wsClosed || state === "closed";
    },
    get onmessage(): ((message: object) => void) | undefined {
      return onmessageFn;
    },
    set onmessage(fn: ((message: object) => void) | undefined) {
      // 忽略 Playwright CRConnection._onClose 的 undefined 重置，避免丢弃待排空事件
      if (typeof fn !== "function") return;
      onmessageFn = fn;
      scheduleFlushIfReady();
    },
    get onclose(): ((reason?: string) => void) | undefined {
      return oncloseFn;
    },
    set onclose(fn: ((reason?: string) => void) | undefined) {
      if (typeof fn !== "function") return;
      oncloseFn = fn;
      scheduleFlushIfReady();
    },
  };
  return transport;
}

function remainingPositiveMs(deadline: number, label: string): number {
  const remaining = Math.ceil(deadline - performance.now());
  if (remaining <= 0) {
    throw new Error(label);
  }
  return remaining;
}

function isConnectFallbackError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && FALLBACK_NET_CODES.has(code);
}

class AuthRejectedError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number) {
    super(
      statusCode === 403
        ? L(
            "日常浏览器拒绝了 CDP 远程调试授权（HTTP 403），请在 Chrome 授权弹窗中允许后重试",
            "Everyday browser rejected CDP remote debugging authorization (HTTP 403); approve in Chrome and retry",
          )
        : L(
            `日常浏览器 CDP WebSocket 握手被拒绝（HTTP ${statusCode}）`,
            `Everyday browser CDP WebSocket handshake rejected (HTTP ${statusCode})`,
          ),
    );
    this.name = "AuthRejectedError";
    this.statusCode = statusCode;
  }
}

export interface OpenAuthWsDeps {
  createSocket?: (url: string, options: WebSocket.ClientOptions) => WebSocket;
}

function openSingleWs(
  url: string,
  headers: Record<string, string> | undefined,
  deadline: number,
  registerActiveSocket: (socket: ClosableSocket) => () => void,
  timeoutMessage: string,
  deps?: OpenAuthWsDeps,
): Promise<{
  ws: WebSocket;
  transport: ConnectOverCDPTransport & { isClosed(): boolean };
  pendingToken?: string;
  unregister: () => void;
}> {
  const handshakeTimeout = remainingPositiveMs(deadline, timeoutMessage);
  const ws = deps?.createSocket
    ? deps.createSocket(url, {
        headers,
        followRedirects: false,
        maxPayload: MAX_WS_PAYLOAD_BYTES,
        handshakeTimeout,
      })
    : new WebSocket(url, {
        headers,
        followRedirects: false,
        maxPayload: MAX_WS_PAYLOAD_BYTES,
        handshakeTimeout,
      });
  const unregister = registerActiveSocket(ws);
  let pendingToken: string | undefined;
  let settled = false;

  return new Promise((resolve, reject) => {
    const cleanupHandshakeListeners = (): void => {
      ws.off?.("upgrade", onUpgrade);
      ws.off?.("unexpected-response", onUnexpectedResponse);
      ws.off?.("open", onOpen);
      ws.off?.("error", onError);
      ws.off?.("close", onClose);
    };

    const terminateSafely = (): void => {
      // ws 在 CONNECTING 态 terminate() 会 nextTick emit('error')；cleanup 已摘 onError，必须先补吞错监听防主进程未捕获异常崩溃！
      ws.on?.("error", () => undefined);
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
    };

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanupHandshakeListeners();
      unregister();
      terminateSafely();
      reject(err);
    };

    const onUpgrade = (res: { rawHeaders?: string[] }): void => {
      const extracted = extractAuthTokenFromRawHeaders(res.rawHeaders ?? []);
      if (extracted) pendingToken = extracted;
    };

    const onUnexpectedResponse = (_req: unknown, res: { statusCode?: number; resume: () => void }): void => {
      const status = res.statusCode ?? 0;
      // 立即排空并销毁响应流，严禁读取/拼接响应体
      res.resume();
      fail(new AuthRejectedError(status));
    };

    const onOpen = (): void => {
      if (settled) return;
      settled = true;
      cleanupHandshakeListeners();
      if (ws.readyState !== WebSocket.OPEN) {
        unregister();
        terminateSafely();
        reject(new Error(L("CDP WebSocket 握手后未处于 OPEN 状态", "CDP WebSocket is not OPEN after handshake")));
        return;
      }
      // 在 'open' 同步帧立即挂载 message/close 缓冲监听，消除 await 续体丢帧与 socket 泄漏窗口
      const transport = createManagedCdpTransport(ws, unregister);
      resolve({ ws, transport, pendingToken, unregister });
    };

    const onError = (err: unknown): void => {
      fail(err instanceof Error ? err : new Error(String(err ?? "websocket error")));
    };

    const onClose = (): void => {
      fail(new Error(L("CDP WebSocket 在握手完成前已关闭", "CDP WebSocket closed before handshake completed")));
    };

    ws.once("upgrade", onUpgrade);
    ws.once("unexpected-response", onUnexpectedResponse);
    ws.once("open", onOpen);
    ws.once("error", onError);
    ws.once("close", onClose);
  });
}

function abandonedError(): Error {
  return new Error(
    L("日常浏览器宿主已停止（握手期间作废）", "Everyday browser host stopped (invalidated during handshake)"),
  );
}

async function openAuthenticatedTransport(
  candidate: EverydayAttachCandidate,
  tokenStore: DevToolsAuthTokenStore,
  deadline: number,
  registerActiveSocket: (socket: ClosableSocket) => () => void,
  isAttemptCurrent: () => boolean,
  deps?: OpenAuthWsDeps,
): Promise<ConnectOverCDPTransport & { isClosed(): boolean }> {
  const wsPath = validateDevToolsWsPath(candidate.wsPath ?? "");
  if (!wsPath) {
    throw new Error(L("无效的 DevToolsActivePort wsPath", "Invalid DevToolsActivePort wsPath"));
  }
  const timeoutMsg = L(
    `连接日常浏览器 CDP 端口 ${candidate.port} 超时`,
    `Timed out connecting to everyday browser CDP port ${candidate.port}`,
  );
  let hosts: ReadonlyArray<"127.0.0.1" | "[::1]"> = ["127.0.0.1", "[::1]"];
  let sentToken = tokenStore.peek(candidate.port, wsPath);
  let retriedAfter403 = false;

  for (;;) {
    if (!isAttemptCurrent()) throw abandonedError();
    const baseSeq = tokenStore.seqOf(candidate.port, wsPath);
    const headers = sentToken ? { [AUTH_HEADER_NAME]: sentToken } : undefined;
    let lastNetErr: unknown;
    let opened:
      | {
          ws: WebSocket;
          transport: ConnectOverCDPTransport & { isClosed(): boolean };
          pendingToken?: string;
          unregister: () => void;
        }
      | undefined;

    for (let i = 0; i < hosts.length; i++) {
      if (!isAttemptCurrent()) throw abandonedError();
      const host = hosts[i]!;
      const url = `ws://${host}:${candidate.port}${wsPath}`;
      try {
        opened = await openSingleWs(url, headers, deadline, registerActiveSocket, timeoutMsg, deps);
        break;
      } catch (err) {
        if (err instanceof AuthRejectedError) {
          if (!isAttemptCurrent()) throw abandonedError();
          if (err.statusCode === 403 && sentToken && !retriedAfter403) {
            retriedAfter403 = true;
            hosts = [host];
            tokenStore.compareAndDelete(candidate.port, wsPath, sentToken);
            sentToken = undefined;
            log.warn("browser.host", "everyday cdp token rejected (403); retrying without cached token", {
              port: candidate.port,
            });
            lastNetErr = undefined;
            break;
          }
          throw err;
        }
        if (i === 0 && isConnectFallbackError(err)) {
          lastNetErr = err;
          continue;
        }
        throw err;
      }
    }

    if (!opened) {
      if (lastNetErr !== undefined) throw lastNetErr;
      continue;
    }

    if (!isAttemptCurrent()) {
      opened.transport.close();
      throw abandonedError();
    }

    // 仅在 'open'（ws 已完成 Upgrade/Sec-WebSocket-Accept 校验）且代次未变时提交 token
    if (opened.pendingToken) {
      tokenStore.commitIfCurrent(candidate.port, wsPath, opened.pendingToken, baseSeq);
    }
    return opened.transport;
  }
}

/**
 * 统一 `BrowserService.ensurePw` 的连接入口（保持 `BrowserService.ts` 零额外分支）：
 * - Everyday 且带合法 `wsPath`：直连回环认证 WS 并通过 `ConnectOverCDPTransport` 接管；
 * - 其余宿主（managed / builtin / 无 wsPath 的 legacy everyday）：沿用 `http://127.0.0.1:${port}`。
 */
export async function connectOverCdpForHost(
  host: BrowserHostLike,
  port: number,
  fallbackTimeoutMs: number,
  deps?: OpenAuthWsDeps,
): Promise<Browser> {
  if (isEverydayCdpHost(host)) {
    const candidate = host.getAttachCandidate();
    if (candidate?.wsPath && candidate.port === port) {
      const deadline = performance.now() + fallbackTimeoutMs;
      const gen = host.getLifecycleGeneration();
      const timeoutMsg = L(
        `连接日常浏览器 CDP 端口 ${port} 超时`,
        `Timed out connecting to everyday browser CDP port ${port}`,
      );
      const transport = await openAuthenticatedTransport(
        candidate,
        host.getTokenStore(),
        deadline,
        (s) => host.registerActiveSocket(s),
        () => host.getLifecycleGeneration() === gen,
        deps,
      );
      try {
        const remaining = remainingPositiveMs(deadline, timeoutMsg);
        if (transport.isClosed()) {
          throw new Error(L("CDP 传输在移交 Playwright 前已关闭", "CDP transport closed before Playwright handoff"));
        }
        return await chromium.connectOverCDP(transport, { timeout: remaining });
      } catch (err) {
        transport.close();
        throw err;
      }
    }
  }
  return chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: fallbackTimeoutMs });
}
