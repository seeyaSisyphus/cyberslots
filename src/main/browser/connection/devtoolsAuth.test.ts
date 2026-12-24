import { EventEmitter } from "node:events";
import { createServer } from "node:http";

import { describe, expect, it, vi } from "vitest";
import WebSocket from "ws";

vi.mock("playwright-core", () => ({
  chromium: { connectOverCDP: vi.fn() },
}));

import { chromium } from "playwright-core";
import {
  connectOverCdpForHost,
  createManagedCdpTransport,
  DevToolsAuthTokenStore,
  extractAuthTokenFromRawHeaders,
  validateDevToolsWsPath,
  type EverydayCdpHostLike,
} from "./devtoolsAuth";

class FakeSocket extends EventEmitter {
  readyState: number = WebSocket.CONNECTING;
  readonly sent: string[] = [];
  closed = false;
  terminated = false;
  send(data: string, cb: (err?: Error) => void): void {
    this.sent.push(data);
    cb();
  }
  close(): void {
    this.closed = true;
    this.readyState = WebSocket.CLOSED;
  }
  terminate(): void {
    this.terminated = true;
    this.readyState = WebSocket.CLOSED;
  }
}

describe("devtoolsAuth", () => {
  it("validates wsPath strictly and rejects conflicting duplicate auth headers", () => {
    expect(validateDevToolsWsPath("/devtools/browser/abc-123")).toBe("/devtools/browser/abc-123");
    expect(validateDevToolsWsPath("/devtools/browser/../x")).toBeUndefined();
    expect(validateDevToolsWsPath("/devtools/browser/a?b=1")).toBeUndefined();
    expect(validateDevToolsWsPath("/devtools/browser/a#b")).toBeUndefined();
    expect(validateDevToolsWsPath("ws://127.0.0.1:9222/devtools/browser/a")).toBeUndefined();

    expect(extractAuthTokenFromRawHeaders(["X-DevTools-Auth-Token", "tok-1"])).toBe("tok-1");
    expect(
      extractAuthTokenFromRawHeaders(["x-devtools-auth-token", "tok-1", "X-DevTools-Auth-Token", "tok-2"]),
    ).toBeUndefined();
  });

  it("uses tombstone seq so stale attempts cannot resurrect a deleted token", () => {
    const store = new DevToolsAuthTokenStore();
    const seq0 = store.seqOf(9222, "/devtools/browser/a");
    expect(store.commitIfCurrent(9222, "/devtools/browser/a", "fresh-1", seq0)).toBe(true);
    expect(store.peek(9222, "/devtools/browser/a")).toBe("fresh-1");

    const staleSeq = store.seqOf(9222, "/devtools/browser/a");
    expect(store.compareAndDelete(9222, "/devtools/browser/a", "fresh-1")).toBe(true);
    expect(store.peek(9222, "/devtools/browser/a")).toBeUndefined();
    expect(store.commitIfCurrent(9222, "/devtools/browser/a", "resurrected", staleSeq)).toBe(false);
    expect(store.peek(9222, "/devtools/browser/a")).toBeUndefined();
  });

  it("flushes buffered FIFO messages/close once and ignores undefined resets", async () => {
    const ws = new FakeSocket();
    ws.readyState = WebSocket.OPEN;
    const transport = createManagedCdpTransport(ws);
    const events: string[] = [];

    ws.emit("message", JSON.stringify({ id: 1 }));
    ws.emit("message", JSON.stringify({ id: 2 }));
    ws.emit("close", 1000, Buffer.from("bye"));

    transport.onmessage = (m) => events.push(`msg:${(m as { id: number }).id}`);
    transport.onclose = (r) => events.push(`close:${r ?? ""}`);
    // Simulate Playwright CRConnection._onClose clearing handlers to undefined
    transport.onmessage = undefined;
    transport.onclose = undefined;

    await Promise.resolve();
    expect(events).toEqual(["msg:1", "msg:2", "close:bye"]);
    expect(() => transport.send({ id: 3 })).toThrow();
  });

  it("commits token only on open, retries once on 403 without leaking token, and passes positive timeout", async () => {
    const store = new DevToolsAuthTokenStore();
    store.commitIfCurrent(9222, "/devtools/browser/u", "SECRET_TOKEN_XYZ", 0);

    const sockets: FakeSocket[] = [];
    const seenHeaders: Array<Record<string, string> | undefined> = [];
    const host: EverydayCdpHostLike = {
      mode: "everyday",
      running: true,
      setExitHook: vi.fn(),
      ensure: async () => 9222,
      stop: vi.fn(),
      getAttachCandidate: () => ({ port: 9222, wsPath: "/devtools/browser/u", profileDir: "/p", label: "Chrome" }),
      getTokenStore: () => store,
      registerActiveSocket: () => () => undefined,
      getLifecycleGeneration: () => 1,
    };

    const connectSpy = vi.mocked(chromium.connectOverCDP);
    connectSpy.mockClear();
    connectSpy.mockResolvedValue({ isConnected: () => true } as never);

    await connectOverCdpForHost(host, 9222, 5_000, {
      createSocket: (_url, opts) => {
        const s = new FakeSocket();
        sockets.push(s);
        seenHeaders.push(opts.headers as Record<string, string> | undefined);
        expect(opts.followRedirects).toBe(false);
        expect(opts.handshakeTimeout).toBeGreaterThan(0);
        queueMicrotask(() => {
          if (sockets.length === 1) {
            const res = { statusCode: 403, resume: vi.fn() };
            s.emit("unexpected-response", {}, res);
          } else {
            s.emit("upgrade", { rawHeaders: ["X-DevTools-Auth-Token", "NEW_TOKEN_999"] });
            // Before 'open', token must NOT be committed yet
            expect(store.peek(9222, "/devtools/browser/u")).toBeUndefined();
            s.readyState = WebSocket.OPEN;
            s.emit("open");
          }
        });
        return s as unknown as WebSocket;
      },
    });

    expect(seenHeaders[0]).toEqual({ "x-devtools-auth-token": "SECRET_TOKEN_XYZ" });
    expect(seenHeaders[1]).toBeUndefined();
    expect(store.peek(9222, "/devtools/browser/u")).toBe("NEW_TOKEN_999");
    expect(connectSpy).toHaveBeenCalledTimes(1);
    const callArgs = connectSpy.mock.calls[0] as unknown as [unknown, { timeout?: number }?];
    expect(callArgs[1]?.timeout).toBeGreaterThan(0);
  });

  it("rejects strict wsPath bypasses and keeps tombstone seq immune to 16-slot eviction", () => {
    for (const bad of [
      "/devtools/browser/%2e%2e/foo",
      "/devtools/browser/a%3ftoken=1",
      "/devtools/browser/a\x01b",
      "/devtools/browser/a\x7fb",
      "/devtools/browserfoo",
      "/devtools/browser//a",
      "/devtools/browser/a/b/c",
    ]) {
      expect(validateDevToolsWsPath(bad)).toBeUndefined();
    }

    const store = new DevToolsAuthTokenStore();
    const baseSeq = store.seqOf(9222, "/devtools/browser/victim");
    const unrelatedSeq = store.seqOf(9229, "/devtools/browser/unrelated");
    expect(store.commitIfCurrent(9222, "/devtools/browser/victim", "old-tok", baseSeq)).toBe(true);
    expect(store.compareAndDelete(9222, "/devtools/browser/victim", "old-tok")).toBe(true);
    // Strict CAS: deleting victim must NOT block unrelated in-flight handshake A (baseSeq still 0),
    // and mismatched larger expectedSeq must be rejected!
    expect(store.commitIfCurrent(9229, "/devtools/browser/unrelated", "ok-unrelated", unrelatedSeq)).toBe(true);
    expect(store.commitIfCurrent(9229, "/devtools/browser/unrelated", "bad-future", 999)).toBe(false);
    expect(store.peek(9229, "/devtools/browser/unrelated")).toBe("ok-unrelated");
    for (let i = 0; i < 20; i++) {
      const p = 9300 + i;
      const wp = `/devtools/browser/other-${i}`;
      expect(store.commitIfCurrent(p, wp, `t-${i}`, store.seqOf(p, wp))).toBe(true);
    }
    // Even after 16-slot LRU eviction, stale baseSeq (0) must NOT resurrect the deleted token
    expect(store.commitIfCurrent(9222, "/devtools/browser/victim", "revived", baseSeq)).toBe(false);
    expect(store.peek(9222, "/devtools/browser/victim")).toBeUndefined();
  });

  it("handles real ws HTTP 403 and 302 unexpected-response without uncaught error crash", async () => {
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown): void => { uncaught.push(err); };
    process.on("uncaughtException", onUncaught);
    let nextStatus = 403;
    const server = createServer((_req, res) => {
      res.writeHead(nextStatus, nextStatus === 302 ? { location: "http://127.0.0.1:1/evil" } : {});
      res.end("secret-body-must-not-leak");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const store = new DevToolsAuthTokenStore();
    const host: EverydayCdpHostLike = {
      mode: "everyday",
      running: true,
      setExitHook: vi.fn(),
      ensure: async () => port,
      stop: vi.fn(),
      getAttachCandidate: () => ({ port, wsPath: "/devtools/browser/real", profileDir: "/p", label: "Chrome" }),
      getTokenStore: () => store,
      registerActiveSocket: () => () => undefined,
      getLifecycleGeneration: () => 1,
    };
    try {
      await expect(connectOverCdpForHost(host, port, 2_000)).rejects.toThrow(/403/);
      nextStatus = 302;
      await expect(connectOverCdpForHost(host, port, 2_000)).rejects.toThrow(/302/);
      await new Promise((r) => setTimeout(r, 30));
      expect(uncaught).toEqual([]);
    } finally {
      process.off("uncaughtException", onUncaught);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("closes socket on draining close(), sync ws.send throw, and respects isAttemptCurrent on 403/IPv6 fallback", async () => {
    const ws = new FakeSocket();
    ws.readyState = WebSocket.OPEN;
    const transport = createManagedCdpTransport(ws);
    const seen: string[] = [];
    ws.emit("message", JSON.stringify({ id: 1 }));
    ws.emit("message", JSON.stringify({ id: 2 }));
    transport.onmessage = (m) => {
      seen.push(`m:${(m as { id: number }).id}`);
      transport.close();
    };
    transport.onclose = () => seen.push("closed");
    await Promise.resolve();
    expect(seen).toEqual(["m:1", "closed"]);

    const throwWs = new FakeSocket();
    throwWs.readyState = WebSocket.OPEN;
    throwWs.send = () => {
      throw new Error("sync send boom");
    };
    const throwTransport = createManagedCdpTransport(throwWs);
    expect(() => throwTransport.send({ id: 9 })).toThrow(/sync send boom/);
    expect(throwWs.closed || throwWs.terminated).toBe(true);

    // Abort lifecycle during first 403 -> must NOT mutate tokenStore or dial a second socket
    const store = new DevToolsAuthTokenStore();
    store.commitIfCurrent(9222, "/devtools/browser/stop", "CACHED_TOK", 0);
    let gen = 1;
    let dialCount = 0;
    const host: EverydayCdpHostLike = {
      mode: "everyday",
      running: true,
      setExitHook: vi.fn(),
      ensure: async () => 9222,
      stop: vi.fn(),
      getAttachCandidate: () => ({ port: 9222, wsPath: "/devtools/browser/stop", profileDir: "/p", label: "Chrome" }),
      getTokenStore: () => store,
      registerActiveSocket: () => () => undefined,
      getLifecycleGeneration: () => gen,
    };
    await expect(
      connectOverCdpForHost(host, 9222, 2_000, {
        createSocket: () => {
          dialCount += 1;
          const s = new FakeSocket();
          queueMicrotask(() => {
            gen = 2;
            const res = { statusCode: 403, resume: vi.fn() };
            s.emit("unexpected-response", {}, res);
          });
          return s as unknown as WebSocket;
        },
      }),
    ).rejects.toThrow();
    expect(dialCount).toBe(1);
    expect(store.peek(9222, "/devtools/browser/stop")).toBe("CACHED_TOK");
  });
});
