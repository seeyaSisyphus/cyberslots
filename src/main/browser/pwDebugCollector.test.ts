import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { build } from "esbuild";
import { describe, expect, it, vi } from "vitest";
import type { Frame, Page } from "playwright-core";

import { FakePage } from "./__fixtures__/fakePage";
import { PwDebugCollector } from "./pwDebugCollector";
import { runClearConsoleTool, runConsoleErrorsTool, runConsoleTool, type ConsoleToolHost } from "./consoleTool";
import { runNetworkErrorsTool, runNetworkTool, type NetworkToolHost } from "./networkTool";
import { filterNetworkEntries, formatNetworkResult } from "./dataTools";
import type { PageRuntimeSession } from "./pageRuntimeSession";
import { createTestPageSession } from "./pageSessionTestHelpers";

function fakeRef(page: Page): PageRuntimeSession {
  return createTestPageSession(page, { pageUrl: page.url(), pageTitle: "Test" }).session;
}

function fakeReq(opts: {
  url: string;
  method?: string;
  type?: string;
  headers?: Record<string, string>;
  postData?: string | null;
  failure?: { errorText: string } | null;
  frame?: Frame;
}) {
  return {
    url: () => opts.url,
    method: () => opts.method ?? "GET",
    resourceType: () => opts.type ?? "xhr",
    headers: () => opts.headers ?? {},
    postData: () => opts.postData ?? null,
    failure: () => opts.failure ?? null,
    frame: () => opts.frame,
  };
}

function textOf(res: { content: Array<{ type: string; text?: string }> }): string {
  return res.content[0]?.text ?? "";
}

describe("PwDebugCollector — Playwright 数据采集与脱敏（Deliverable 5）", () => {
  it("采集 console / assert / pageerror，并剥离 location URL 中的敏感查询串", async () => {
    const collector = new PwDebugCollector();
    const page = new FakePage("dbg", { url: "https://app.example/home" });
    collector.ensureAttached(page as unknown as Page);

    page.emitTestEvent("console", {
      type: () => "log",
      text: () => "boot ok",
      location: () => ({ url: "https://app.example/main.js?token=secret123" }),
    });
    page.emitTestEvent("console", {
      type: () => "warning",
      text: () => "deprecated api",
      location: () => ({ url: "" }),
    });
    page.emitTestEvent("console", {
      type: () => "assert",
      text: () => "assertion failed",
      location: () => ({ url: "https://app.example/app.js" }),
    });
    page.emitTestEvent("pageerror", new Error("Uncaught boom"));

    const snap = await collector.consoleSnapshot(page as unknown as Page);
    expect(snap).not.toBeNull();
    expect(snap!.console.map((e) => e.level)).toEqual(["log", "warn", "error", "error"]);
    expect(snap!.console[0]!.source).toContain("token=***");
    expect(snap!.console[0]!.source).not.toContain("secret123");
    expect(snap!.consoleErrors.length).toBe(2);
    expect(snap!.consoleErrors[0]).toContain("assertion failed");
    expect(snap!.consoleErrors[1]).toContain("Uncaught boom");
  });

  it("网络请求全链路：request/response/4xx/requestfailed + resourceTypes 过滤 + body 现取与二进制/失败分类", async () => {
    const collector = new PwDebugCollector();
    const page = new FakePage("net", { url: "https://api.example/page" });
    collector.ensureAttached(page as unknown as Page);

    const req1 = fakeReq({
      url: "https://api.example/v1/users?token=abc",
      method: "POST",
      type: "xhr",
      headers: { authorization: "Bearer raw-jwt", "x-req": "1" },
      postData: '{"password":"pw"}',
    });
    const req2 = fakeReq({ url: "https://api.example/static/logo.png", method: "GET", type: "image" });
    const req3 = fakeReq({ url: "https://api.example/v1/broken", method: "GET", type: "fetch" });
    const req4 = fakeReq({
      url: "https://api.example/v1/offline?secret=z",
      method: "DELETE",
      type: "fetch",
      failure: { errorText: "net::ERR_CONNECTION_REFUSED" },
    });

    page.emitTestEvent("request", req1);
    page.emitTestEvent("response", {
      request: () => req1,
      url: () => req1.url(),
      status: () => 200,
      headers: () => ({ "content-type": "application/json", "set-cookie": "sid=secret" }),
      body: async () => Buffer.from('{"ok":true,"api_key":"sk-secret123456"}'),
    });

    page.emitTestEvent("request", req2);
    page.emitTestEvent("response", {
      request: () => req2,
      url: () => req2.url(),
      status: () => 200,
      headers: () => ({ "content-type": "image/png" }),
      body: async () => Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    });

    page.emitTestEvent("request", req3);
    page.emitTestEvent("response", {
      request: () => req3,
      url: () => req3.url(),
      status: () => 502,
      headers: () => ({ "content-type": "text/plain" }),
      body: async () => Buffer.from("Bad Gateway"),
    });

    page.emitTestEvent("request", req4);
    page.emitTestEvent("requestfailed", req4);

    const snap = await collector.networkSnapshot(page as unknown as Page);
    expect(snap!.network).toHaveLength(4);
    expect(snap!.netErrors).toHaveLength(2);
    expect(snap!.netErrors[0]).toContain("502");
    expect(snap!.netErrors[1]).toContain("ERR_CONNECTION_REFUSED");
    expect(snap!.netErrors[1]).not.toContain("secret=z");

    const xhrOnly = filterNetworkEntries(snap!.network, { resourceTypes: ["XHR", "fetch"] });
    expect(xhrOnly.map((e) => e.type)).toEqual(["xhr", "fetch", "fetch"]);

    const bodies = await collector.networkBodies(
      page as unknown as Page,
      snap!.network.map((e) => e.id),
    );
    const id1 = snap!.network[0]!.id;
    const id2 = snap!.network[1]!.id;
    const id4 = snap!.network[3]!.id;
    expect(bodies.get(id1)).toEqual({
      body: '{"ok":true,"api_key":"sk-s***********"}',
      base64Encoded: false,
    });
    expect(bodies.get(id2)).toMatchObject({ code: "type-unsupported" });
    expect(bodies.get(id4)).toMatchObject({ code: "request-failed" });
  });

  it("consoleTool / networkTool 在非 builtin 模式下经 pwDebug 正常读取、过滤与按截止 ts 清理", async () => {
    const collector = new PwDebugCollector();
    const page = new FakePage("pw", { url: "https://managed.example/dash" });
    const ref = fakeRef(page as unknown as Page);
    collector.ensureAttached(page as unknown as Page);

    page.emitTestEvent("console", { type: () => "error", text: () => "err-1", location: () => ({}) });
    const req = fakeReq({ url: "https://managed.example/api/data", method: "GET", type: "fetch" });
    page.emitTestEvent("request", req);
    page.emitTestEvent("response", {
      request: () => req,
      url: () => req.url(),
      status: () => 200,
      headers: () => ({ "content-type": "application/json" }),
      body: async () => Buffer.from('{"hello":"world"}'),
    });

    const host: ConsoleToolHost & NetworkToolHost = {
      payloadSpill: { spillPayloadResult: () => null } as never,
      pwDebug: collector,
      builtinWebBrowser: () => undefined,
      builtinTabIdForPage: vi.fn(async () => undefined),
    };

    const conRes = await runConsoleTool(host, "s1", ref, page as unknown as Page, {});
    expect(conRes.isError).toBeUndefined();
    expect(JSON.parse(textOf(conRes))).toMatchObject({ count: 1 });

    const conErrRes = await runConsoleErrorsTool(host, "s1", ref, page as unknown as Page, {});
    expect(JSON.parse(textOf(conErrRes))).toMatchObject({ count: 1, entries: ["err-1"], entryDetails: [{ text: "err-1" }] });

    const netRes = await runNetworkTool(host, "s1", ref, page as unknown as Page, {
      resourceTypes: ["fetch"],
      includeBody: true,
    });
    const parsedNet = JSON.parse(textOf(netRes)) as { count: number; entries: Array<{ body?: string }> };
    expect(parsedNet.count).toBe(1);
    expect(parsedNet.entries[0]!.body).toBe('{"hello":"world"}');

    const netErrRes = await runNetworkErrorsTool(host, "s1", ref, page as unknown as Page, {});
    expect(JSON.parse(textOf(netErrRes)).count).toBe(0);

    const cleared = await runClearConsoleTool(host, "s1", ref, page as unknown as Page, { target: "all" });
    expect(JSON.parse(textOf(cleared))).toMatchObject({ cleared: true, target: "all" });
    expect(JSON.parse(textOf(await runConsoleTool(host, "s1", ref, page as unknown as Page, {}))).count).toBe(0);
    expect(JSON.parse(textOf(await runNetworkTool(host, "s1", ref, page as unknown as Page, {}))).count).toBe(0);
  });

  it("networkBodies 超时触发熔断并将后续待取项标为 circuit-open，不阻塞全批", async () => {
    vi.useFakeTimers();
    try {
      const collector = new PwDebugCollector();
      const page = new FakePage("pw", { url: "https://managed.example/" });
      collector.ensureAttached(page as unknown as Page);

      const ids: string[] = [];
      for (let i = 0; i < 6; i++) {
        const req = fakeReq({ url: `https://managed.example/api/r${i}`, method: "GET", type: "fetch" });
        page.emitTestEvent("request", req);
        page.emitTestEvent("response", {
          request: () => req,
          url: () => req.url(),
          status: () => 200,
          headers: () => ({ "content-type": "application/json" }),
          body: () => new Promise<Buffer>(() => {}),
        });
      }
      const snap = await collector.networkSnapshot(page as unknown as Page);
      for (const e of snap!.network) ids.push(e.id);

      const pending = collector.networkBodies(page as unknown as Page, ids);
      await vi.advanceTimersByTimeAsync(3_500);
      const bodies = await pending;
      const codes = [...bodies.values()].map((v) => ("code" in v ? v.code : undefined));
      expect(codes).toContain("timeout");
      expect(codes).toContain("circuit-open");
    } finally {
      vi.useRealTimers();
    }
  });

  it("捕获 Playwright req.timing() 分阶段耗时与 WebSocket Text/Binary/Close 帧流", async () => {
    const collector = new PwDebugCollector();
    const page = new FakePage("ws", { url: "https://ws.example/" });
    collector.ensureAttached(page as unknown as Page);

    // 1) HTTP timing()
    const timedReq = Object.assign(
      fakeReq({ url: "https://ws.example/api/info", method: "GET", type: "fetch" }),
      {
        timing: () => ({
          startTime: 1000,
          domainLookupStart: 2,
          domainLookupEnd: 10,
          connectStart: 10,
          secureConnectionStart: 25,
          connectEnd: 55,
          requestStart: 56,
          responseStart: 120,
          responseEnd: 145,
        }),
      },
    );
    page.emitTestEvent("request", timedReq);
    page.emitTestEvent("response", {
      request: () => timedReq,
      url: () => timedReq.url(),
      status: () => 200,
      headers: () => ({ "content-type": "application/json" }),
      body: async () => Buffer.from("{}"),
    });
    page.emitTestEvent("requestfinished", timedReq);

    // 2) WebSocket 帧捕获
    const fakeWs = new (await import("node:events")).EventEmitter() as import("node:events").EventEmitter & { url: () => string };
    fakeWs.url = () => "wss://ws.example/live?token=SECRET";
    page.emitTestEvent("websocket", fakeWs);
    fakeWs.emit("framesent", { payload: '{"hello":"world","token":"RAW"}' });
    fakeWs.emit("framereceived", { payload: Buffer.from([1, 2, 3]) });
    fakeWs.emit("close");

    const snap = await collector.networkSnapshot(page as unknown as Page);
    const httpEntry = snap!.network.find((e) => e.url.includes("/api/info"))!;
    const wsEntry = snap!.network.find((e) => e.type === "WebSocket")!;
    expect(snap!.timings?.[httpEntry.id]).toEqual({
      dnsMs: 8,
      tcpMs: 15,
      tlsMs: 30,
      waitTtfbMs: 64,
      downloadMs: 25,
      totalMs: 145,
    });
    expect(wsEntry.method).toBe("WS");
    expect(wsEntry.status).toBe(101);

    const bodies = await collector.networkBodies(page as unknown as Page, [wsEntry.id]);
    const wsBody = bodies.get(wsEntry.id);
    expect(wsBody && "body" in wsBody ? wsBody.body : "").toContain("[sent] Text");
    expect(wsBody && "body" in wsBody ? wsBody.body : "").toContain("[received] Binary");
    expect(wsBody && "body" in wsBody ? wsBody.body : "").toContain("[closed]");

    const formatted = JSON.parse(formatNetworkResult(snap!, 20, true, bodies).text) as {
      entries: Array<{ id: string; timings?: unknown; body?: string; wsFrameCount?: number }>;
    };
    const fHttp = formatted.entries.find((e) => e.id === httpEntry.id);
    const fWs = formatted.entries.find((e) => e.id === wsEntry.id);
    expect(fHttp?.timings).toMatchObject({ dnsMs: 8, tlsMs: 30, totalMs: 145 });
    expect(fWs?.wsFrameCount).toBe(2);
    expect(fWs?.body).not.toContain("RAW");
  });

  it("B1/m1: 超 512KiB WS 帧先全量脱敏再裁尾；非 WS 正文伪造帧行不误记 wsFrameCount", async () => {
    const collector = new PwDebugCollector();
    const page = new FakePage("ws-b1");
    collector.ensureAttached(page as unknown as Page);
    const { EventEmitter } = await import("node:events");

    const ws = new EventEmitter() as import("node:events").EventEmitter & { url: () => string };
    ws.url = () => "wss://ws.example/stream";
    page.emitTestEvent("websocket", ws);
    // 密钥位于帧头部（远在 512KiB 尾切片之前），若先裁尾再脱敏，前缀键名被切掉后会直接泄漏 secret
    const bigPayload = `{"authorization":"Bearer TOP_SECRET_KEY_XYZ","pad":"${"A".repeat(540 * 1024)}"}`;
    ws.emit("framesent", { payload: bigPayload });

    const req = fakeReq({ url: "https://api.example/forged", method: "GET", type: "xhr" });
    page.emitTestEvent("request", req);
    page.emitTestEvent("response", {
      request: () => req,
      url: () => req.url(),
      status: () => 200,
      headers: () => ({ "content-type": "text/plain" }),
      body: async () => Buffer.from("hello\n[received] forged\n[sent] fake\n"),
    });
    page.emitTestEvent("requestfinished", req);

    const snap = await collector.networkSnapshot(page as unknown as Page);
    const wsEntry = snap!.network.find((e) => e.type === "WebSocket")!;
    const httpEntry = snap!.network.find((e) => e.url.includes("/forged"))!;
    const bodies = await collector.networkBodies(page as unknown as Page, [wsEntry.id, httpEntry.id]);
    const wsOutcome = bodies.get(wsEntry.id);
    expect(wsOutcome && "body" in wsOutcome ? wsOutcome.body : "").not.toContain("TOP_SECRET_KEY_XYZ");
    expect(wsEntry.bodyTruncated).toBe(true);

    const formatted = JSON.parse(formatNetworkResult(snap!, 10, true, bodies).text) as {
      entries: Array<{ id: string; wsFrameCount?: number; bodyTruncated?: boolean }>;
    };
    expect(formatted.entries.find((e) => e.id === httpEntry.id)?.wsFrameCount).toBeUndefined();
    expect(formatted.entries.find((e) => e.id === wsEntry.id)?.wsFrameCount).toBe(1);
    expect(formatted.entries.find((e) => e.id === wsEntry.id)?.bodyTruncated).toBe(true);
  });

  it("M8/M11: clear 后晚到事件不得复活已清空条目；detach 后卸除 WS 监听", async () => {
    const collector = new PwDebugCollector();
    const page = new FakePage("ws-life");
    collector.ensureAttached(page as unknown as Page);
    const { EventEmitter } = await import("node:events");

    const inflightReq = fakeReq({ url: "https://api.example/late", method: "GET", type: "xhr" });
    page.emitTestEvent("request", inflightReq);
    expect(collector.clear(page as unknown as Page, "network")).toBe(true);

    page.emitTestEvent("response", {
      request: () => inflightReq,
      url: () => inflightReq.url(),
      status: () => 200,
      headers: () => ({ "content-type": "application/json" }),
      body: async () => Buffer.from("{}"),
    });
    page.emitTestEvent("requestfinished", inflightReq);
    page.emitTestEvent("requestfailed", inflightReq);

    const afterClear = await collector.networkSnapshot(page as unknown as Page);
    expect(afterClear?.network).toEqual([]);
    expect(afterClear?.netErrors).toEqual([]);

    const ws = new EventEmitter() as import("node:events").EventEmitter & { url: () => string };
    ws.url = () => "wss://ws.example/detach";
    page.emitTestEvent("websocket", ws);
    expect(ws.listenerCount("framesent")).toBe(1);

    collector.detach(page as unknown as Page);
    expect(ws.listenerCount("framesent")).toBe(0);
    expect(ws.listenerCount("framereceived")).toBe(0);
    expect(ws.listenerCount("close")).toBe(0);
    expect((collector as unknown as { buckets: WeakMap<object, unknown> }).buckets.has(page)).toBe(false);
    ws.emit("framesent", { payload: "after-detach" });
    expect((await collector.networkSnapshot(page as unknown as Page))?.network).toEqual([]);
  });

  it("M10: 多 WS 总内存预算超过 8MiB 时淘汰较早 WS 流并保留最新流", async () => {
    const collector = new PwDebugCollector();
    const page = new FakePage("ws-budget");
    collector.ensureAttached(page as unknown as Page);
    const { EventEmitter } = await import("node:events");

    const sockets: Array<import("node:events").EventEmitter & { url: () => string }> = [];
    const chunk = "x".repeat(500 * 1024);
    for (let i = 0; i < 18; i++) {
      const ws = new EventEmitter() as import("node:events").EventEmitter & { url: () => string };
      ws.url = () => `wss://ws.example/s/${i}`;
      page.emitTestEvent("websocket", ws);
      ws.emit("framesent", { payload: `${i}:${chunk}` });
      sockets.push(ws);
    }

    const snap = await collector.networkSnapshot(page as unknown as Page);
    const first = snap!.network[0]!;
    const last = snap!.network[snap!.network.length - 1]!;
    expect(first.bodyTruncated).toBe(true);

    const bodies = await collector.networkBodies(page as unknown as Page, [first.id, last.id]);
    expect(bodies.get(first.id)).toMatchObject({ code: "body-dropped" });
    const lastBody = bodies.get(last.id);
    expect(lastBody && "body" in lastBody ? lastBody.body : "").toContain("17:");
  });

  it("B2/B-m3/B-m4 截断先脱敏、WS 淘汰保留累计 capturedFrames、无响应体已结束请求报 body-dropped", async () => {
    const collector = new PwDebugCollector();
    const page = new FakePage("b2-m3-m4");
    collector.ensureAttached(page as unknown as Page);
    const { EventEmitter } = await import("node:events");

    // 1) B2: 超长 console/pageerror/postData/body 在截断前脱敏
    page.emitTestEvent("console", {
      type: () => "log",
      text: () => `${"a".repeat(600)} {"access_token":"SECRET_CONSOLE_TAIL`,
      location: () => ({ url: "https://a.example/app.js", lineNumber: 1, columnNumber: 1 }),
    });
    const con = await collector.consoleSnapshot(page as unknown as Page);
    expect(con?.console.some((c) => c.text.includes("SECRET_CONSOLE_TAIL"))).toBe(false);

    const postReq = fakeReq({
      url: "https://a.example/post",
      method: "POST",
      postData: `{"token":"SECRET_POST_VAL${"p".repeat(5000)}`,
    });
    page.emitTestEvent("request", postReq);
    // 2) B-m4: 无 response 即 requestfinished → body-dropped 而非 still-loading
    const finishedNoRes = fakeReq({ url: "https://a.example/empty204", method: "POST" });
    page.emitTestEvent("request", finishedNoRes);
    page.emitTestEvent("requestfinished", finishedNoRes);
    // response body 超上限前先脱敏
    page.emitTestEvent("response", {
      request: () => postReq,
      status: () => 200,
      headers: () => ({ "content-type": "application/json" }),
      text: async () => `{"secret":"SECRET_BODY_VAL${"b".repeat(8000)}`,
    });
    await new Promise((r) => setTimeout(r, 15));

    const snap = await collector.networkSnapshot(page as unknown as Page);
    const postEntry = snap!.network.find((e) => e.url.endsWith("/post"))!;
    expect(postEntry.postData).not.toContain("SECRET_POST_VAL");
    const noResEntry = snap!.network.find((e) => e.url.endsWith("/empty204"))!;
    const out = await collector.networkBodies(page as unknown as Page, [postEntry.id, noResEntry.id]);
    const postOut = out.get(postEntry.id);
    expect(postOut && "body" in postOut ? postOut.body : "").not.toContain("SECRET_BODY_VAL");
    expect(out.get(noResEntry.id)).toMatchObject({ code: "body-dropped" });

    // 3) B-m3: WS 淘汰后继续收帧 → wsCapturedFrameCount 保持累计
    const ws = new EventEmitter() as import("node:events").EventEmitter & { url: () => string };
    ws.url = () => "wss://ws.example/cumul";
    page.emitTestEvent("websocket", ws);
    for (let i = 0; i < 3; i++) ws.emit("framesent", { payload: `keep-${i}-${"k".repeat(200 * 1024)}` });
    for (let i = 0; i < 18; i++) {
      const filler = new EventEmitter() as import("node:events").EventEmitter & { url: () => string };
      filler.url = () => `wss://ws.example/fill/${i}`;
      page.emitTestEvent("websocket", filler);
      filler.emit("framesent", { payload: "f".repeat(500 * 1024) });
    }
    ws.emit("framereceived", { payload: "after-evict" });
    const wsSnap = await collector.networkSnapshot(page as unknown as Page);
    const wsEntry = wsSnap!.network.find((e) => e.url === "wss://ws.example/cumul")!;
    const wsBodies = await collector.networkBodies(page as unknown as Page, [wsEntry.id]);
    const wsRes = wsBodies.get(wsEntry.id);
    expect(wsRes && "wsCapturedFrameCount" in wsRes ? wsRes.wsCapturedFrameCount : 0).toBe(4);
    expect(wsRes && "wsTruncated" in wsRes ? wsRes.wsTruncated : false).toBe(true);
  });
});


describe("PwDebugCollector 文档代次", () => {
  it("主 frame 导航递增 navigationId，子 frame 不递增；console 默认当前文档、network 保留历史", async () => {
    const collector = new PwDebugCollector();
    const page = new FakePage("docs", { url: "https://a.example/one" });
    collector.ensureAttached(page as unknown as Page);
    page.emitTestEvent("console", { type: () => "error", text: () => "old-error", location: () => ({}) });
    const oldReq = fakeReq({ url: "https://a.example/api/old" });
    page.emitTestEvent("request", oldReq);
    page.emitTestEvent("request", fakeReq({ url: "https://a.example/two", type: "document", frame: page.mainFrame() }));
    page.emitNavigate("https://a.example/two");
    page.emitTestEvent("console", { type: () => "error", text: () => "new-error", location: () => ({}) });
    const newReq = fakeReq({ url: "https://a.example/api/new" });
    page.emitTestEvent("request", newReq);

    const consoleSnap = await collector.consoleSnapshot(page as unknown as Page);
    expect(consoleSnap!.navigationId).toBe(2);
    expect(consoleSnap!.console.map((entry) => (entry as typeof entry & { navigationId?: number }).navigationId)).toEqual([1, 2]);
    const networkSnap = await collector.networkSnapshot(page as unknown as Page);
    expect(networkSnap!.network.map((entry) => (entry as typeof entry & { navigationId?: number }).navigationId)).toEqual([1, 2, 2]);

    const host: ConsoleToolHost = {
      payloadSpill: { spillPayloadResult: (_sid, _tool, text) => text },
      pwDebug: collector,
      builtinWebBrowser: () => undefined,
      builtinTabIdForPage: async () => undefined,
    };
    const ref = fakeRef(page as unknown as Page);
    const current = await runConsoleTool(host, "s1", ref, page as unknown as Page, {});
    expect(textOf(current)).toContain("new-error");
    expect(textOf(current)).not.toContain("old-error");
    expect(textOf(current)).toContain("previousDocumentOmittedCount");
    const history = await runConsoleTool(host, "s1", ref, page as unknown as Page, { includePreviousDocument: true });
    expect(textOf(history)).toContain("old-error");
    expect(textOf(history)).toContain("fromPreviousDocument");
  });

  it("same-document 导航不推进代次，迟到的旧请求错误仍归属请求文档", async () => {
    const collector = new PwDebugCollector();
    const page = new FakePage("docs-race", { url: "https://a.example/one" });
    collector.ensureAttached(page as unknown as Page);
    const slow = fakeReq({ url: "https://a.example/api/slow" });
    page.emitTestEvent("request", slow);
    page.emitTestEvent("request", fakeReq({ url: "https://a.example/two", type: "document", frame: page.mainFrame() }));
    page.emitNavigate("https://a.example/two");
    page.emitTestEvent("response", {
      request: () => slow,
      url: () => slow.url(),
      status: () => 500,
      headers: () => ({}),
    });
    page.emitNavigate("https://a.example/two#route");
    page.emitTestEvent("console", { type: () => "error", text: () => "current-route-error", location: () => ({}) });

    const net = await collector.networkSnapshot(page as unknown as Page);
    expect(net!.navigationId).toBe(2);
    expect(net!.netErrorEntries.map((entry) => entry.navigationId)).toEqual([1]);
    const con = await collector.consoleSnapshot(page as unknown as Page);
    expect(con!.console.at(-1)).toMatchObject({ navigationId: 2, text: "current-route-error" });
  });

  it("reclaimMemory：warn 回收 WS 帧与旧文档 Response 并保留当前文档；severe 全清响应并裁剪 console", async () => {
    const collector = new PwDebugCollector();
    const page = new FakePage("reclaim", { url: "https://a.example/one" });
    collector.ensureAttached(page as unknown as Page);
    const { EventEmitter } = await import("node:events");

    const oldReq = fakeReq({ url: "https://a.example/api/old", type: "xhr" });
    page.emitTestEvent("request", oldReq);
    page.emitTestEvent("response", {
      request: () => oldReq,
      url: () => oldReq.url(),
      status: () => 200,
      headers: () => ({ "content-type": "application/json" }),
      body: async () => Buffer.from('{"doc":1}'),
    });
    page.emitTestEvent("requestfinished", oldReq);

    const ws = new EventEmitter() as import("node:events").EventEmitter & { url: () => string };
    ws.url = () => "wss://a.example/live";
    page.emitTestEvent("websocket", ws);
    ws.emit("framesent", { payload: "hello-ws" });

    page.emitTestEvent("request", fakeReq({ url: "https://a.example/two", type: "document", frame: page.mainFrame() }));
    page.emitNavigate("https://a.example/two");

    const currReq = fakeReq({ url: "https://a.example/api/curr", type: "xhr" });
    page.emitTestEvent("request", currReq);
    page.emitTestEvent("response", {
      request: () => currReq,
      url: () => currReq.url(),
      status: () => 200,
      headers: () => ({ "content-type": "application/json" }),
      body: async () => Buffer.from('{"doc":2}'),
    });
    page.emitTestEvent("requestfinished", currReq);

    for (let i = 0; i < 80; i++) {
      page.emitTestEvent("console", { type: () => "log", text: () => `line-${i}`, location: () => ({}) });
    }

    const warnRes = collector.reclaimMemory(false);
    expect(warnRes.pagesTouched).toBe(1);
    expect(warnRes.reclaimedWsBytes).toBeGreaterThan(0);
    expect(warnRes.droppedResponses).toBe(1);

    const snap = await collector.networkSnapshot(page as unknown as Page);
    const oldEntry = snap!.network.find((e) => e.url.endsWith("/api/old"))!;
    const currEntry = snap!.network.find((e) => e.url.endsWith("/api/curr"))!;
    const wsEntry = snap!.network.find((e) => e.type === "WebSocket")!;
    const bodiesWarn = await collector.networkBodies(page as unknown as Page, [oldEntry.id, currEntry.id, wsEntry.id]);
    expect(bodiesWarn.get(oldEntry.id)).toMatchObject({ code: "body-dropped" });
    expect(bodiesWarn.get(currEntry.id)).toEqual({ body: '{"doc":2}', base64Encoded: false });
    expect(bodiesWarn.get(wsEntry.id)).toMatchObject({ code: "body-dropped" });

    const severeRes = collector.reclaimMemory(true);
    expect(severeRes.droppedResponses).toBe(1);
    const bodiesSevere = await collector.networkBodies(page as unknown as Page, [currEntry.id]);
    expect(bodiesSevere.get(currEntry.id)).toMatchObject({ code: "body-dropped" });
    const conSnap = await collector.consoleSnapshot(page as unknown as Page);
    expect(conSnap!.console).toHaveLength(50);
  });

  it("PwDebugCollector 在真实 --expose-gc V8 堆下释放 2MB console 与 postData 父串引用", async () => {
    const bundled = await build({
      stdin: {
        contents: `
          import v8 from 'node:v8';
          import { EventEmitter } from 'node:events';
          import { PwDebugCollector } from './src/main/browser/pwDebugCollector.ts';
          const emitter = new EventEmitter();
          const page = Object.assign(emitter, {
            isClosed: () => false,
            url: () => 'https://a.example/',
            title: async () => 'T',
            mainFrame: () => ({}),
          });
          const collector = new PwDebugCollector();
          collector.ensureAttached(page);
          for (let i = 0; i < 60; i++) {
            const big = 'msg-' + i + '-' + (String(i % 10) + 'Q').repeat(1_000_000);
            emitter.emit('console', {
              type: () => (i % 2 === 0 ? 'error' : 'log'),
              text: () => big,
              location: () => ({ url: 'https://a.example/app.js', lineNumber: 1, columnNumber: 1 }),
            });
            emitter.emit('request', {
              url: () => 'https://a.example/post/' + i,
              method: () => 'POST',
              resourceType: () => 'xhr',
              headers: () => ({}),
              postData: () => big,
              frame: () => null,
            });
          }
          const conSnap = await collector.consoleSnapshot(page);
          const netSnap = await collector.networkSnapshot(page);
          global.gc();
          global.gc();
          const lo = v8.getHeapSpaceStatistics().find((s) => s.space_name === 'large_object_space')?.space_used_size ?? 0;
          process.stdout.write(JSON.stringify({
            heapMb: process.memoryUsage().heapUsed / 1048576,
            loMb: lo / 1048576,
            conCount: conSnap?.console.length ?? 0,
            netCount: netSnap?.network.length ?? 0,
          }));
        `,
        resolveDir: process.cwd(),
        loader: "ts",
      },
      bundle: true,
      platform: "node",
      format: "esm",
      write: false,
      alias: { "@shared": resolve(process.cwd(), "src/shared") },
      plugins: [
        {
          name: "stub-electron",
          setup(build) {
            build.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "electron-stub" }));
            build.onLoad({ filter: /.*/, namespace: "electron-stub" }, () => ({
              contents: "export const app = { getPath: () => '/tmp' };",
              loader: "js",
            }));
          },
        },
      ],
    });
    const raw = execFileSync(process.execPath, ["--expose-gc", "--input-type=module"], {
      input: bundled.outputFiles[0]!.text,
      encoding: "utf8",
    });
    const stats = JSON.parse(raw) as { heapMb: number; loMb: number; conCount: number; netCount: number };
    expect(stats.conCount).toBe(60);
    expect(stats.netCount).toBe(60);
    expect(stats.loMb).toBeLessThan(20);
    expect(stats.heapMb).toBeLessThan(40);
  });

  it("超长 JSON postData 仍掩码 card/cvv/iban/account/payment 扩展敏感键名且限制超大 data: source 长度", async () => {
    const collector = new PwDebugCollector();
    const page = new FakePage("extra-redact", { url: "https://a.example/pay" });
    collector.ensureAttached(page as unknown as Page);

    const hugePost = JSON.stringify({
      card_number: "4111222233334444",
      cvv: 987,
      iban: "DE89370400440532013000",
      account: "9876543210",
      payment_id: "pay_secret_xyz",
      pad: "p".repeat(80_000),
    });
    const req = fakeReq({ url: "https://a.example/api/pay", method: "POST", type: "xhr", postData: hugePost });
    page.emitTestEvent("request", req);
    page.emitTestEvent("console", {
      type: () => "log",
      text: () => "hi",
      location: () => ({ url: `data:text/javascript,${"z".repeat(5_000)}`, lineNumber: 0, columnNumber: 0 }),
    });

    const netSnap = await collector.networkSnapshot(page as unknown as Page);
    const pd = netSnap!.network[0]?.postData ?? "";
    expect(pd.length).toBeLessThanOrEqual(8192);
    expect(pd).not.toContain("4111222233334444");
    expect(pd).not.toContain("987");
    expect(pd).not.toContain("DE89370400440532013000");
    expect(pd).not.toContain("9876543210");
    expect(pd).not.toContain("pay_secret_xyz");

    const conSnap = await collector.consoleSnapshot(page as unknown as Page);
    expect(conSnap!.console[0]?.source?.length).toBeLessThanOrEqual(520);
  });

  it("reclaimMemory warn 档保留当前文档 WebSocket 流（≤2MiB），仅清理旧文档流", async () => {
    const collector = new PwDebugCollector();
    const page = new FakePage("ws-warn", { url: "https://a.example/one" });
    collector.ensureAttached(page as unknown as Page);
    const { EventEmitter } = await import("node:events");

    const oldWs = new EventEmitter() as import("node:events").EventEmitter & { url: () => string };
    oldWs.url = () => "wss://a.example/old";
    page.emitTestEvent("websocket", oldWs);
    oldWs.emit("framesent", { payload: "old-frame" });

    page.emitTestEvent("request", fakeReq({ url: "https://a.example/two", type: "document", frame: page.mainFrame() }));
    page.emitNavigate("https://a.example/two");

    const currWs = new EventEmitter() as import("node:events").EventEmitter & { url: () => string };
    currWs.url = () => "wss://a.example/curr";
    page.emitTestEvent("websocket", currWs);
    currWs.emit("framesent", { payload: "curr-frame" });

    collector.reclaimMemory(false);
    const snap = await collector.networkSnapshot(page as unknown as Page);
    const oldEntry = snap!.network.find((e) => e.url.endsWith("/old"))!;
    const currEntry = snap!.network.find((e) => e.url.endsWith("/curr"))!;
    const bodies = await collector.networkBodies(page as unknown as Page, [oldEntry.id, currEntry.id]);
    expect(bodies.get(oldEntry.id)).toMatchObject({ code: "body-dropped" });
    expect(bodies.get(currEntry.id)).toMatchObject({ body: expect.stringContaining("curr-frame") });
  });

  it("P2-5 / P3-1：advanceSyntheticDocumentSeq 推进 navigationId，且 console 超过 300 条记录 consoleLogEvictedSeq", async () => {
    const page = new FakePage("syn-doc", { url: "https://a.example/" });
    const collector = new PwDebugCollector();
    collector.ensureAttached(page as unknown as Page);
    const seq1 = collector.currentNavigationId(page as unknown as Page);
    const seq2 = collector.advanceSyntheticDocumentSeq(page as unknown as Page);
    expect(seq2).toBe((seq1 ?? 0) + 1);

    for (let i = 0; i < 310; i++) {
      page.emitTestEvent("console", {
        type: () => "log",
        text: () => `BUFLOG-${i}`,
        location: () => ({ url: "https://a.example/", lineNumber: 0, columnNumber: 0 }),
      });
    }
    const snap = await collector.consoleSnapshot(page as unknown as Page);
    expect(snap!.console).toHaveLength(300);
    expect(snap!.consoleLogEvictedSeq).toBe(10);
    expect(snap!.consoleBufferCap).toBe(300);
    expect(snap!.console[0]?.text).toBe("BUFLOG-10");

    // P2-2：全量 clear 后 consoleLogEvictedSeq 复位，不再报陈旧淘汰计数
    collector.clear(page as unknown as Page, "console");
    const afterClear = await collector.consoleSnapshot(page as unknown as Page);
    expect(afterClear!.console).toHaveLength(0);
    expect(afterClear!.consoleLogEvictedSeq).toBeUndefined();
  });
});
