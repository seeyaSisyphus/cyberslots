/**
 * network 数据工具四态出口（无 wb / 有 wb 但无 tabId / snapshot 抛错 / snapshot 正常）。
 *
 * 与 consoleTool.test.ts 同构：host 替身直接驱动叶子，每个出口单独钉一条「改坏实现
 * 会红」的断言。正常态额外验证 payloadSpill 的返回值就是回执（而不是 out.text）。
 */

import type { Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";

vi.mock("../log/logger", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { WebBrowserService } from "../webbrowser/WebBrowserService";
import { FakePage } from "./__fixtures__/fakePage";
import type { PageRuntimeSession } from "./pageRuntimeSession";
import { createTestPageSession } from "./pageSessionTestHelpers";
import { runNetworkErrorsTool, runNetworkTool, type NetworkToolHost } from "./networkTool";

function baseSnapshot(): Record<string, unknown> {
  return {
    url: "https://a.example/",
    title: "t",
    network: [
      {
        id: "n1",
        method: "GET",
        url: "https://a.example/api?token=SECRET",
        type: "XHR",
        status: 200,
        reqHeaders: {},
        resHeaders: {},
        ts: 1,
      },
    ],
    netErrors: ["net boom"],
  };
}

interface HostOptions {
  wbPresent?: boolean;
  hasTabId?: boolean;
  snapshot?: () => Promise<unknown>;
  spill?: string;
}

function makeHost(options: HostOptions = {}): {
  host: NetworkToolHost;
  snapshotSpy: ReturnType<typeof vi.fn>;
  tabIdSpy: ReturnType<typeof vi.fn>;
  spillSpy: ReturnType<typeof vi.fn>;
} {
  const snapshotSpy = vi.fn(options.snapshot ?? (async () => baseSnapshot()));
  const tabIdSpy = vi.fn(async () => (options.hasTabId === false ? undefined : "tab-1"));
  const wb =
    options.wbPresent === false
      ? undefined
      : ({ agentDebugSnapshot: snapshotSpy } as unknown as WebBrowserService);
  const spillSpy = vi.fn(
    (_sessionId: string, _tool: string, _text: string, _headMaxChars: number) => options.spill,
  );
  const host: NetworkToolHost = {
    payloadSpill: {
      spillPayloadResult: spillSpy,
    } as unknown as NetworkToolHost["payloadSpill"],
    builtinWebBrowser: () => wb,
    builtinTabIdForPage: tabIdSpy,
  };
  return { host, snapshotSpy, tabIdSpy, spillSpy };
}

function pageAndRef(): { page: Page; ref: PageRuntimeSession } {
  const page = new FakePage("network") as unknown as Page;
  return { page, ref: createTestPageSession(page).session };
}

describe("runNetworkTool 四态出口", () => {
  it("无 wb：明确拒绝，不取 tabId、不读快照、不落盘", async () => {
    // 变异点：去掉 `!wb` 守卫 → tabId/snapshot 被调用，本用例红。
    const { page, ref } = pageAndRef();
    const { host, snapshotSpy, tabIdSpy, spillSpy } = makeHost({ wbPresent: false });
    const result = await runNetworkTool(host, "s1", ref, page, { limit: 10 });
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ text: "数据采集工具仅在 builtin 浏览器模式可用" });
    expect(tabIdSpy).not.toHaveBeenCalled();
    expect(snapshotSpy).not.toHaveBeenCalled();
    expect(spillSpy).not.toHaveBeenCalled();
  });

  it("有 wb 但 tabId undefined：拒绝且不读快照", async () => {
    // 变异点：把 `!tabId` 从守卫里删掉 → 会用 undefined tabId 读快照并返回成功，本用例红。
    const { page, ref } = pageAndRef();
    const { host, snapshotSpy, tabIdSpy, spillSpy } = makeHost({ hasTabId: false });
    const result = await runNetworkTool(host, "s1", ref, page, { limit: 10 });
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ text: "数据采集工具仅在 builtin 浏览器模式可用" });
    expect(tabIdSpy).toHaveBeenCalledTimes(1);
    expect(snapshotSpy).not.toHaveBeenCalled();
    expect(spillSpy).not.toHaveBeenCalled();
  });

  it("snapshot 抛错：收敛为采集缓冲不可用，不落盘", async () => {
    // 变异点：去掉 `.catch(() => null)` → Promise 直接 reject，本用例红。
    const { page, ref } = pageAndRef();
    const { host, snapshotSpy, spillSpy } = makeHost({
      snapshot: async () => {
        throw new Error("cdp down");
      },
    });
    const result = await runNetworkTool(host, "s1", ref, page, { limit: 10 });
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ text: "目标标签页采集缓冲不可用" });
    expect(snapshotSpy).toHaveBeenCalledTimes(1);
    expect(spillSpy).not.toHaveBeenCalled();
  });

  it("snapshot 正常：payloadSpill 被调用且回执等于 spill 结果", async () => {
    // 变异点：不调用 spill / 返回 out.text 而不是 spill 结果 → 回执断言红；
    // 工具名写错（如 get_network_errors）→ spill 入参断言红。
    const { page, ref } = pageAndRef();
    const { host, snapshotSpy, tabIdSpy, spillSpy } = makeHost({ spill: "SPILLED-NETWORK" });
    const result = await runNetworkTool(host, "s1", ref, page, { limit: 10 });
    expect(result.isError).toBeUndefined();
    expect(result.content[0]).toMatchObject({ text: "SPILLED-NETWORK" });
    expect(snapshotSpy).toHaveBeenCalledWith("s1", "tab-1");
    expect(tabIdSpy).toHaveBeenCalledTimes(1);
    expect(spillSpy).toHaveBeenCalledTimes(1);
    const call = spillSpy.mock.calls[0]!;
    expect(call[0]).toBe("s1");
    expect(call[1]).toBe("get_network");
    expect(call[2]).toContain('"count": 1');
    expect(call[2]).toContain("api?token=***");
    expect(typeof call[3]).toBe("number");
  });
});

describe("runNetworkErrorsTool 四态出口", () => {
  it("无 wb：明确拒绝，不取 tabId、不读快照", async () => {
    const { page, ref } = pageAndRef();
    const { host, snapshotSpy, tabIdSpy, spillSpy } = makeHost({ wbPresent: false });
    const result = await runNetworkErrorsTool(host, "s1", ref, page);
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ text: "数据采集工具仅在 builtin 浏览器模式可用" });
    expect(tabIdSpy).not.toHaveBeenCalled();
    expect(snapshotSpy).not.toHaveBeenCalled();
    expect(spillSpy).not.toHaveBeenCalled();
  });

  it("有 wb 但 tabId undefined：拒绝且不读快照", async () => {
    const { page, ref } = pageAndRef();
    const { host, snapshotSpy, tabIdSpy } = makeHost({ hasTabId: false });
    const result = await runNetworkErrorsTool(host, "s1", ref, page);
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ text: "数据采集工具仅在 builtin 浏览器模式可用" });
    expect(tabIdSpy).toHaveBeenCalledTimes(1);
    expect(snapshotSpy).not.toHaveBeenCalled();
  });

  it("snapshot 抛错：收敛为采集缓冲不可用", async () => {
    const { page, ref } = pageAndRef();
    const { host } = makeHost({
      snapshot: async () => {
        throw new Error("cdp down");
      },
    });
    const result = await runNetworkErrorsTool(host, "s1", ref, page);
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ text: "目标标签页采集缓冲不可用" });
  });

  it("snapshot 返回 null：同样收敛为采集缓冲不可用", async () => {
    // 变异点：只看 `.catch(() => null)` 却漏掉 `if (!snap)` → 会对 null 调
    // formatErrorEntriesResult 并抛 TypeError，本用例红。
    const { page, ref } = pageAndRef();
    const { host } = makeHost({ snapshot: async () => null });
    const result = await runNetworkErrorsTool(host, "s1", ref, page);
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ text: "目标标签页采集缓冲不可用" });
  });

  it("snapshot 正常：回执是 netErrors 摘要（不走 payloadSpill）", async () => {
    // 变异点：错误工具误读 snap.network 或误走 runNetworkTool → entries 断言红。
    const { page, ref } = pageAndRef();
    const { host, spillSpy } = makeHost();
    const result = await runNetworkErrorsTool(host, "s1", ref, page);
    expect(result.isError).toBeUndefined();
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";
    const payload = JSON.parse(text) as {
      count: number;
      entries: string[];
      entryDetails: Array<{ text: string; ts: number; sourceKind: string; navigationId: number; fromPreviousDocument: boolean }>;
      items?: unknown;
    };
    expect(payload.count).toBe(1);
    expect(payload.entryDetails).toEqual([{
      text: "net boom",
      ts: 0,
      sourceKind: "unknown",
      navigationId: 0,
      fromPreviousDocument: false,
    }]);
    expect(payload.items).toBeUndefined();
    expect(payload.entries).toEqual(["net boom"]);
    expect(spillSpy).not.toHaveBeenCalled();
  });

  it("runNetworkTool 支持 limit>100 / since / method / urlPattern / clear（P2-6）", async () => {
    const { page, ref } = pageAndRef();
    const entries = Array.from({ length: 250 }, (_, i) => ({
      id: `n-${i}`,
      method: i === 240 ? "POST" : "GET",
      url: i === 240 ? "https://a.example/api/save" : `https://a.example/item/${i}`,
      type: "XHR",
      status: 200,
      reqHeaders: {},
      resHeaders: {},
      ts: 1_000 + i,
    }));
    const clearSpy = vi.fn(() => true);
    const snapshotSpy = vi.fn(async () => ({
      url: "https://a.example/",
      title: "t",
      network: entries,
      netErrors: [],
    }));
    const wb = {
      agentDebugSnapshot: snapshotSpy,
      agentClearDebug: clearSpy,
    } as unknown as WebBrowserService;
    const host: NetworkToolHost = {
      payloadSpill: { spillPayloadResult: () => undefined } as unknown as NetworkToolHost["payloadSpill"],
      builtinWebBrowser: () => wb,
      builtinTabIdForPage: async () => "tab-1",
    };
    const res = await runNetworkTool(host, "s1", ref, page, {
      limit: 500,
      since: 1_200,
      method: "POST",
      urlPattern: "/api/*",
      clear: true,
    });
    expect(res.isError).toBeUndefined();
    const parsed = JSON.parse((res.content[0] as { text: string }).text) as {
      count: number;
      nextSince: number;
      entries: Array<{ id: string }>;
    };
    expect(parsed.count).toBe(1);
    expect(parsed.entries[0]!.id).toBe("n-240");
    expect(parsed.nextSince).toBe(1240);
    expect(clearSpy).toHaveBeenCalledWith("s1", "tab-1", "network", undefined);
  });

  it("runNetworkTool(includeBody=true, clear=true) 清理传入 maxSnapTs 保护窗口内新请求", async () => {
    const { page, ref } = pageAndRef();
    const clearSpy = vi.fn(() => true);
    const wb = {
      agentDebugSnapshot: vi.fn(async () => ({
        url: "https://a.example/",
        title: "t",
        network: [{ id: "n1", method: "GET", url: "https://a.example/1", type: "XHR", status: 200, reqHeaders: {}, resHeaders: {}, ts: 777 }],
        netErrors: [],
      })),
      agentNetworkBodies: vi.fn(async () => new Map()),
      agentClearDebug: clearSpy,
    } as unknown as WebBrowserService;
    const host: NetworkToolHost = {
      payloadSpill: { spillPayloadResult: () => undefined } as unknown as NetworkToolHost["payloadSpill"],
      builtinWebBrowser: () => wb,
      builtinTabIdForPage: async () => "tab-1",
    };
    const res = await runNetworkTool(host, "s1", ref, page, { includeBody: true, clear: true });
    expect(res.isError).toBeUndefined();
    expect(clearSpy).toHaveBeenCalledWith("s1", "tab-1", "network", 777);
  });

  it("runNetworkErrorsTool 支持 timestamped 过滤与 clear（P1-5）", async () => {
    const { page, ref } = pageAndRef();
    const clearSpy = vi.fn(() => true);
    const wb = {
      agentDebugSnapshot: async () => ({
        url: "https://a.example/",
        title: "t",
        netErrors: ["GET https://a.example/old — 404", "POST https://a.example/save — 500"],
        netErrorEntries: [
          { text: "GET https://a.example/old — 404", ts: 100, method: "GET", url: "https://a.example/old", status: 404 },
          { text: "OPTIONS https://a.example/save — 404", ts: 200, method: "OPTIONS", url: "https://a.example/save", status: 404 },
          { text: "POST https://a.example/save — 500", ts: 300, method: "POST", url: "https://a.example/save", status: 500 },
        ],
        network: [],
      }),
      agentClearDebug: clearSpy,
    } as unknown as WebBrowserService;
    const host: NetworkToolHost = {
      payloadSpill: { spillPayloadResult: () => undefined } as unknown as NetworkToolHost["payloadSpill"],
      builtinWebBrowser: () => wb,
      builtinTabIdForPage: async () => "tab-1",
    };
    const res = await runNetworkErrorsTool(host, "s1", ref, page, {
      since: 150,
      methodExclude: ["OPTIONS"],
      urlPattern: "*save*",
      clear: true,
    });
    const parsed = JSON.parse((res.content[0] as { text: string }).text) as {
      count: number;
      nextSince: number;
      entries: string[];
      entryDetails: Array<{ text: string; ts: number; sourceKind: string; navigationId: number; fromPreviousDocument: boolean }>;
      items?: Array<{ text: string; ts: number; sourceKind: string; navigationId: number; fromPreviousDocument: boolean }>;
    };
    expect(parsed.count).toBe(1);
    expect(parsed.entryDetails).toEqual([{
      text: "POST https://a.example/save — 500",
      ts: 300,
      sourceKind: "unknown",
      navigationId: 0,
      fromPreviousDocument: false,
    }]);
    expect(parsed.items).toEqual([{ text: "POST https://a.example/save — 500", ts: 300 }]);
    expect(parsed.entries).toEqual(["POST https://a.example/save — 500"]);
    expect(parsed.nextSince).toBe(300);
    expect(clearSpy).toHaveBeenCalledWith("s1", "tab-1", "network");
  });

  it("A-M1/A-M2 snapshot 期间跨源导航中止不读体也不清理；originFilter 按白名单过滤并披露被滤除的跨域 host", async () => {
    const { page, ref } = pageAndRef();
    let curUrl = "https://a.example/";
    (page as unknown as { url: () => string }).url = () => curUrl;

    // 1) A-M1: await agentDebugSnapshot 期间页面跳转到 evil.example → 直接拒绝
    const bodiesSpy = vi.fn(async () => new Map());
    const clearSpy = vi.fn(() => true);
    const navWb = {
      agentDebugSnapshot: vi.fn(async () => {
        curUrl = "https://evil.example/steal";
        return { url: "https://a.example/", title: "t", network: [{ id: "n1", method: "GET", url: "https://a.example/1", type: "XHR", status: 200, reqHeaders: {}, resHeaders: {}, ts: 1 }], netErrors: [] };
      }),
      agentNetworkBodies: bodiesSpy,
      agentClearDebug: clearSpy,
    } as unknown as WebBrowserService;
    const navHost: NetworkToolHost = {
      payloadSpill: { spillPayloadResult: () => undefined } as unknown as NetworkToolHost["payloadSpill"],
      builtinWebBrowser: () => navWb,
      builtinTabIdForPage: async () => "tab-1",
    };
    const crossRes = await runNetworkTool(navHost, "s1", ref, page, { includeBody: true, clear: true }, { expectedOrigin: "https://a.example" });
    expect(crossRes.isError).toBe(true);
    expect(bodiesSpy).not.toHaveBeenCalled();
    expect(clearSpy).not.toHaveBeenCalled();

    // 2) A-M2: originFilter 仅放行同源与 whitelist 域名，过滤第三方域并将 targetIds 同步限制
    curUrl = "https://a.example/";
    const requestedIds: string[] = [];
    const mixedWb = {
      agentDebugSnapshot: vi.fn(async () => ({
        url: "https://a.example/",
        title: "t",
        network: [
          { id: "id-same", method: "GET", url: "https://a.example/api?secret=1", type: "XHR", status: 200, reqHeaders: {}, resHeaders: {}, ts: 10 },
          { id: "id-wl", method: "GET", url: "https://cdn.a.example/lib.js", type: "Script", status: 200, reqHeaders: {}, resHeaders: {}, ts: 20 },
          { id: "id-3p", method: "POST", url: "https://thirdparty.evil/collect", type: "Fetch", status: 200, reqHeaders: {}, resHeaders: {}, ts: 30 },
        ],
        netErrors: [],
      })),
      agentNetworkBodies: vi.fn(async (_s: string, _t: string, ids: string[]) => {
        requestedIds.push(...ids);
        return new Map(ids.map((id) => [id, { body: `body-${id}`, truncated: false }]));
      }),
    } as unknown as WebBrowserService;
    const mixedHost: NetworkToolHost = {
      payloadSpill: { spillPayloadResult: () => undefined } as unknown as NetworkToolHost["payloadSpill"],
      builtinWebBrowser: () => mixedWb,
      builtinTabIdForPage: async () => "tab-1",
    };
    const filteredRes = await runNetworkTool(
      mixedHost,
      "s1",
      ref,
      page,
      { includeBody: true },
      { originFilter: { expectedOrigin: "https://a.example", whitelist: ["cdn.a.example"] } },
    );
    expect(filteredRes.isError).toBeUndefined();
    expect(requestedIds).toEqual(["id-same", "id-wl"]);
    const out = JSON.parse((filteredRes.content[0] as { text: string }).text) as {
      count: number;
      crossOriginFilteredCount?: number;
      crossOriginFilteredHosts?: string[];
      entries: Array<{ id: string }>;
    };
    expect(out.count).toBe(2);
    expect(out.entries.map((e) => e.id)).toEqual(["id-same", "id-wl"]);
    expect(out.crossOriginFilteredCount).toBe(1);
    expect(out.crossOriginFilteredHosts).toEqual(["thirdparty.evil"]);
  });

  it("BVT #4/#13：get_network 默认仅返回当前主帧文档请求（防跨导航伪重复），且当其他页存在失效 scope='page' Mock 时在 evidenceWarnings 告警", async () => {
    const { page, ref } = pageAndRef();
    const otherPage = { isClosed: () => false, url: () => "https://a.example/old-tab" } as unknown as Page;
    const otherPs = ref.bucket.ensurePageSession(otherPage);
    otherPs.pageMocks = [
      {
        id: "old-tab-mock",
        page: otherPage,
        active: true,
        scope: "page",
        enabled: true,
        urlPattern: "/api/stats",
        matcher: () => true,
        config: { match: { headers: {} }, steps: [{ body: "{}", headers: {}, delayMs: 0 }], fetchReal: false },
        sequenceIndex: 0,
        hitCount: 1,
      },
    ];
    const wb = {
      agentDebugSnapshot: vi.fn(async () => ({
        url: "https://a.example/current",
        title: "cur",
        navigationId: 2,
        network: [
          { id: "prev-doc", method: "GET", url: "https://a.example/api/stats", type: "Fetch", status: 200, reqHeaders: {}, resHeaders: {}, ts: 10, navigationId: 1 },
          { id: "curr-doc", method: "GET", url: "https://a.example/api/stats", type: "Fetch", status: 200, reqHeaders: {}, resHeaders: {}, ts: 20, navigationId: 2 },
        ],
        netErrors: [],
      })),
    } as unknown as WebBrowserService;
    const host: NetworkToolHost = {
      payloadSpill: { spillPayloadResult: () => undefined } as unknown as NetworkToolHost["payloadSpill"],
      builtinWebBrowser: () => wb,
      builtinTabIdForPage: async () => "tab-1",
    };

    // 默认不传 includePreviousDocument → 只返回 navigationId=2 的当前文档请求
    const defaultRes = await runNetworkTool(host, "s1", ref, page, {});
    const defaultJson = JSON.parse((defaultRes.content[0] as { text: string }).text) as {
      count: number;
      previousDocumentOmittedCount?: number;
      evidenceWarnings?: string[];
      entries: Array<{ id: string }>;
    };
    expect(defaultJson.count).toBe(1);
    expect(defaultJson.entries.map((e) => e.id)).toEqual(["curr-doc"]);
    expect(defaultJson.previousDocumentOmittedCount).toBe(1);
    expect(defaultJson.evidenceWarnings?.some((w) => w.includes('scope:"session"'))).toBe(true);

    // 显式 includePreviousDocument: true → 返回跨导航全部 2 条并标注 fromPreviousDocument
    const allRes = await runNetworkTool(host, "s1", ref, page, { includePreviousDocument: true });
    const allJson = JSON.parse((allRes.content[0] as { text: string }).text) as {
      count: number;
      entries: Array<{ id: string; fromPreviousDocument?: boolean }>;
    };
    expect(allJson.count).toBe(2);
    expect(allJson.entries[0]).toMatchObject({ id: "prev-doc", fromPreviousDocument: true });
  });
});

describe("network 默认窗口 / headers / legacy 文档边界", () => {
  it("get_network 默认 100 条显式披露截断，includeHeaders=true 才输出脱敏 headers", async () => {
    // 变异点：默认仍展开 headers → compactEntry 属性断言红；忽略 includeHeaders → detailedEntry 断言红。
    const { page, ref } = pageAndRef();
    const entries = Array.from({ length: 101 }, (_, i) => ({
      id: `n-${i}`,
      method: "GET",
      url: `https://a.example/item/${i}`,
      type: "XHR",
      status: 200,
      reqHeaders: { Authorization: "Bearer TOPSECRET", Accept: "application/json" },
      resHeaders: { "X-Request-Id": `req-${i}` },
      ts: i + 1,
      navigationId: 1,
    }));
    const { host } = makeHost({
      snapshot: async () => ({
        url: "https://a.example/",
        title: "t",
        navigationId: 1,
        network: entries,
        netErrors: [],
      }),
    });
    const compactResult = await runNetworkTool(host, "s1", ref, page, {});
    const compact = JSON.parse((compactResult.content[0] as { text: string }).text) as {
      total: number;
      returned: number;
      omitted: number;
      truncated: boolean;
      entries: Array<Record<string, unknown>>;
    };
    expect(compact).toMatchObject({ total: 101, returned: 100, omitted: 1, truncated: true });
    expect(compact.entries[0]?.id).toBe("n-1");
    expect(compact.entries[0]).not.toHaveProperty("reqHeaders");
    expect(compact.entries[0]).not.toHaveProperty("resHeaders");

    const detailedResult = await runNetworkTool(host, "s1", ref, page, { includeHeaders: true, limit: 1 });
    const detailed = JSON.parse((detailedResult.content[0] as { text: string }).text) as {
      entries: Array<{ reqHeaders: Record<string, string>; resHeaders: Record<string, string> }>;
    };
    expect(detailed.entries[0]?.reqHeaders).toEqual({ Authorization: "***", Accept: "application/json" });
    expect(detailed.entries[0]?.resHeaders).toEqual({ "X-Request-Id": "req-100" });
  });

  it("get_network_errors 在 navigationId>1 时不以 legacy netErrors 填补空结构化缓冲", async () => {
    // 变异点：空结构化缓冲无条件回退 legacy → 旧文档错误泄漏，count/entries 红。
    const { page, ref } = pageAndRef();
    const { host } = makeHost({
      snapshot: async () => ({
        url: "https://a.example/",
        title: "t",
        navigationId: 2,
        network: [],
        netErrors: ["stale network error"],
        netErrorEntries: [],
      }),
    });
    const result = await runNetworkErrorsTool(host, "s1", ref, page, { includePreviousDocument: true });
    expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject({ count: 0, entries: [] });
  });

  it("Step 2.4：get_network 支持 cursor 按页取体、fields 与 includeBody/includeHeaders 审批求交、maxBodyBytes UTF-8 截断", async () => {
    const { page, ref } = pageAndRef();
    const bodyCalls: string[][] = [];
    const entries = [
      { id: "r1", method: "GET", url: "https://a.example/1", type: "XHR", status: 200, reqHeaders: { x: "1" }, resHeaders: { y: "1" }, ts: 1, navigationId: 1 },
      { id: "r2", method: "GET", url: "https://a.example/2", type: "XHR", status: 200, reqHeaders: { x: "2" }, resHeaders: { y: "2" }, ts: 2, navigationId: 1 },
      { id: "r3", method: "GET", url: "https://a.example/3", type: "XHR", status: 200, reqHeaders: { x: "3" }, resHeaders: { y: "3" }, ts: 3, navigationId: 1 },
    ];
    const wb = {
      agentDebugSnapshot: vi.fn(async () => ({
        url: "https://a.example/",
        title: "t",
        navigationId: 1,
        network: entries,
        netErrors: [],
      })),
      agentNetworkBodies: vi.fn(async (_sid: string, _tab: string, ids: string[]) => {
        bodyCalls.push(ids);
        return new Map(ids.map((id) => [id, { body: `正文😀-${id}-`.repeat(20), base64Encoded: false }]));
      }),
    } as unknown as WebBrowserService;
    const host: NetworkToolHost = {
      payloadSpill: { spillPayloadResult: vi.fn(() => undefined) } as unknown as NetworkToolHost["payloadSpill"],
      builtinWebBrowser: () => wb,
      builtinTabIdForPage: vi.fn(async () => "tab-1"),
    };

    // 未开启 includeBody/includeHeaders 时，即便 fields 请求 body/reqHeaders 也必须被剔除
    const p1Res = await runNetworkTool(
      host,
      "s1",
      ref,
      page,
      { limit: 2, fields: ["id", "url", "body", "reqHeaders"] },
      { pageId: "p-1" },
    );
    expect(p1Res.isError).toBeUndefined();
    const p1 = JSON.parse((p1Res.content[0] as { text: string }).text) as {
      nextCursor?: string;
      nextOffset?: number;
      evidenceWarnings?: string[];
      entries: Array<Record<string, unknown>>;
    };
    expect(p1.entries).toEqual([
      { id: "r2", url: "https://a.example/2" },
      { id: "r3", url: "https://a.example/3" },
    ]);
    expect(p1.evidenceWarnings?.some((w) => w.includes("body"))).toBe(true);
    expect(p1.nextCursor).toBeTruthy();
    expect(p1.nextOffset).toBe(1);

    // 使用 nextCursor 翻页并开启 includeBody + maxBodyBytes，仅拉取 r1 的 body 且按字节安全截断
    const p2Res = await runNetworkTool(
      host,
      "s1",
      ref,
      page,
      { limit: 2, cursor: p1.nextCursor, includeBody: true, maxBodyBytes: 64, fields: ["id", "body", "bodyTruncated"] },
      { pageId: "p-1" },
    );
    expect(p2Res.isError).toBeUndefined();
    expect(bodyCalls).toEqual([["r1"]]);
    const p2 = JSON.parse((p2Res.content[0] as { text: string }).text) as {
      entries: Array<{ id: string; body: string; bodyTruncated: boolean }>;
    };
    expect(p2.entries).toHaveLength(1);
    expect(p2.entries[0]!.id).toBe("r1");
    expect(p2.entries[0]!.bodyTruncated).toBe(true);
    expect(p2.entries[0]!.body).not.toContain("\uFFFD");
    expect(Buffer.byteLength(p2.entries[0]!.body, "utf8")).toBeLessThanOrEqual(64);
  });

  it("Step 2.4：get_network(clear: true) 仅清理目标 PageRuntimeSession 的 Mock 计数，绝不误清同会话他页计数", async () => {
    const pA = new FakePage("a") as unknown as Page;
    const pB = new FakePage("b") as unknown as Page;
    const { bucket, session: psA } = createTestPageSession(pA, { pageId: "p-a" });
    const psB = bucket.ensurePageSession(pB, "p-b");
    psA.mockHits = [{ ruleId: "rA", method: "GET", url: "https://a.example/api", ts: 1, hitCount: 1, stepIndex: 0 }];
    psA.mockUnmatchedPassthroughCount = 2;
    psB.mockHits = [{ ruleId: "rB", method: "GET", url: "https://b.example/api", ts: 2, hitCount: 1, stepIndex: 0 }];
    psB.mockUnmatchedPassthroughCount = 5;

    const { host } = makeHost();
    const res = await runNetworkTool(host, "s1", psA, pA, { clear: true }, { pageId: "p-a" });
    expect(res.isError).toBeUndefined();
    expect(psA.mockHits).toBeUndefined();
    expect(psA.mockUnmatchedPassthroughCount).toBeUndefined();
    // 他页 B 的 Mock 计数必须丝毫不受影响
    expect(psB.mockHits).toHaveLength(1);
    expect(psB.mockUnmatchedPassthroughCount).toBe(5);
  });

  it("Wave 2 回归：同源导航发生在异步取体期间时，navigationId 变化必须拒绝输出旧文档条目且不清理新文档", async () => {
    const { page, ref } = pageAndRef();
    let curNavId = 1;
    const clearSpy = vi.fn(() => true);
    const host: NetworkToolHost = {
      payloadSpill: { spillPayloadResult: () => undefined } as unknown as NetworkToolHost["payloadSpill"],
      builtinWebBrowser: () => undefined,
      builtinTabIdForPage: async () => undefined,
      pwDebug: {
        ensureAttached: () => undefined,
        detach: () => undefined,
        consoleSnapshot: async () => null,
        networkSnapshot: async () => ({
          url: "https://a.example/page1",
          title: "P1",
          navigationId: 1,
          network: [{ id: "n1", method: "GET", url: "https://a.example/api", type: "XHR", status: 200, reqHeaders: {}, ts: 1, navigationId: 1 }],
          netErrors: [],
          netErrorEntries: [],
        }),
        networkBodies: async () => {
          // 模拟取体期间发生同源导航（origin 不变，但 documentSeq 递增）
          curNavId = 2;
          return new Map([["n1", { body: '{"old":true}', base64Encoded: false }]]);
        },
        currentNavigationId: () => curNavId,
        clear: clearSpy,
      },
    };
    const res = await runNetworkTool(host, "s1", ref, page, { includeBody: true, clear: true });
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toMatch(/新文档导航|new document/i);
    expect(clearSpy).not.toHaveBeenCalled();

    // 内置宿主 epoch 失配（agentEvidenceProjection 返回 null）必须 fail-closed 拒输出且不 clear
    const wbClear = vi.fn(() => true);
    const wb = {
      agentDebugSnapshot: async () => ({
        url: "https://a.example/page1",
        title: "P1",
        navigationId: 1,
        network: [{ id: "n1", method: "GET", url: "https://a.example/api", type: "XHR", status: 200, reqHeaders: {}, ts: 1, navigationId: 1 }],
        netErrors: [],
        netErrorEntries: [],
      }),
      agentNetworkBodies: async () => new Map([["n1", { body: '{"old":true}', base64Encoded: false }]]),
      agentEvidenceProjection: () => null,
      agentClearDebug: wbClear,
    } as unknown as WebBrowserService;
    ref.bucket.builtinPageMeta.set(page, { epoch: 1, tabId: "tab-1", targetId: "tg-1", url: "https://a.example/page1", title: "P1", active: true, owner: "agent" });
    const wbHost: NetworkToolHost = {
      payloadSpill: { spillPayloadResult: () => undefined } as unknown as NetworkToolHost["payloadSpill"],
      builtinWebBrowser: () => wb,
      builtinTabIdForPage: async () => "tab-1",
    };
    const wbRes = await runNetworkTool(wbHost, "s1", ref, page, { includeBody: true, clear: true });
    expect(wbRes.isError).toBe(true);
    expect(wbClear).not.toHaveBeenCalled();
  });

  it("Step 3.3：活跃 Mock 存在时，命中条目标 mocked:true、未命中条目标 mocked:false 与 unmatched:true", async () => {
    const { page, ref } = pageAndRef();
    ref.mockRuntime = { target: () => true, handler: async () => undefined, inFlight: 0 };
    ref.pageMocks.push({
      id: "r1",
      page,
      scope: "page",
      urlPattern: "/api/hit",
      matcher: (u) => u.pathname === "/api/hit",
      config: { match: { headers: {} }, steps: [{ headers: {}, delayMs: 0 }], fetchReal: false },
      active: true,
      enabled: true,
      hitCount: 1,
      sequenceIndex: 0,
    });
    ref.mockHits = [
      {
        ruleId: "r1",
        method: "GET",
        url: "https://a.example/api/hit",
        ts: 1000,
        hitCount: 1,
        stepIndex: 0,
      },
    ];
    const { host } = makeHost({
      snapshot: async () => ({
        url: "https://a.example/",
        title: "t",
        network: [
          { id: "n-hit", method: "GET", url: "https://a.example/api/hit", type: "XHR", status: 200, reqHeaders: {}, resHeaders: {}, ts: 1005 },
          { id: "n-miss", method: "GET", url: "https://a.example/api/real", type: "XHR", status: 200, reqHeaders: {}, resHeaders: {}, ts: 1010 },
        ],
        netErrors: [],
      }),
    });
    const res = await runNetworkTool(host, "s1", ref, page, { limit: 10 });
    expect(res.isError).toBeUndefined();
    const parsed = JSON.parse((res.content[0] as { text: string }).text) as {
      entries: Array<{ id: string; mocked?: boolean; unmatched?: boolean; mockRuleId?: string }>;
    };
    const hitEntry = parsed.entries.find((e) => e.id === "n-hit");
    const missEntry = parsed.entries.find((e) => e.id === "n-miss");
    expect(hitEntry).toMatchObject({ mocked: true, mockRuleId: "r1" });
    expect(missEntry).toMatchObject({ mocked: false, unmatched: true });
  });
});
