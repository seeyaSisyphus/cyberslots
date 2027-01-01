/**
 * console 数据工具四态出口（无 wb / 有 wb 但无 tabId / snapshot 抛错 / snapshot 正常）。
 *
 * 这些用例从 BrowserService.test.ts 的端到端壳里下沉出来：host 替身直接驱动叶子，
 * 不再借 BrowserService 的审批/取页/会话锁，因此每一条都能单独钉住「改坏哪一处实现」。
 * 四个出口彼此不共享兜底文案：去掉任一守卫都会让对应用例红。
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
import { readRecentConsoleSummary, runClearConsoleTool, runConsoleErrorsTool, runConsoleTool, sampleBrowserDiagnostics, type ConsoleToolHost } from "./consoleTool";

function baseSnapshot(): Record<string, unknown> {
  return {
    url: "https://a.example/",
    title: "t",
    console: [{ id: 1, level: "error", text: "console boom", ts: 1 }],
    consoleErrors: ["console boom"],
  };
}

interface HostOptions {
  /** false = 非 builtin 宿主（builtinWebBrowser 返回 undefined）。 */
  wbPresent?: boolean;
  /** false = wb 存在但 builtinTabIdForPage 返回 undefined。 */
  hasTabId?: boolean;
  snapshot?: () => Promise<unknown>;
  /** payloadSpill 返回值（undefined = 未超阈值，走原样回执）。 */
  spill?: string;
}

function makeHost(options: HostOptions = {}): {
  host: ConsoleToolHost;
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
  const host: ConsoleToolHost = {
    payloadSpill: {
      spillPayloadResult: spillSpy,
    } as unknown as ConsoleToolHost["payloadSpill"],
    builtinWebBrowser: () => wb,
    builtinTabIdForPage: tabIdSpy,
  };
  return { host, snapshotSpy, tabIdSpy, spillSpy };
}

function pageAndRef(): { page: Page; ref: PageRuntimeSession } {
  const page = new FakePage("console") as unknown as Page;
  return { page, ref: createTestPageSession(page).session };
}

describe("runConsoleTool 四态出口", () => {
  it("无 wb：明确拒绝，不取 tabId、不读快照、不落盘", async () => {
    // 变异点：去掉 `!wb` 守卫 → tabId/snapshot 被调用，本用例红。
    const { page, ref } = pageAndRef();
    const { host, snapshotSpy, tabIdSpy, spillSpy } = makeHost({ wbPresent: false });
    const result = await runConsoleTool(host, "s1", ref, page, { limit: 10 });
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
    const result = await runConsoleTool(host, "s1", ref, page, { limit: 10 });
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
    const result = await runConsoleTool(host, "s1", ref, page, { limit: 10 });
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ text: "目标标签页采集缓冲不可用" });
    expect(snapshotSpy).toHaveBeenCalledTimes(1);
    expect(spillSpy).not.toHaveBeenCalled();
  });

  it("snapshot 正常：payloadSpill 被调用且回执等于 spill 结果", async () => {
    // 变异点：不调用 spill / 返回 out.text 而不是 spill 结果 → 回执断言红；
    // 工具名写错（如 get_console_errors）→ spill 入参断言红。
    const { page, ref } = pageAndRef();
    const { host, snapshotSpy, tabIdSpy, spillSpy } = makeHost({ spill: "SPILLED-CONSOLE" });
    const result = await runConsoleTool(host, "s1", ref, page, { limit: 10 });
    expect(result.isError).toBeUndefined();
    expect(result.content[0]).toMatchObject({ text: "SPILLED-CONSOLE" });
    expect(snapshotSpy).toHaveBeenCalledWith("s1", "tab-1");
    expect(tabIdSpy).toHaveBeenCalledTimes(1);
    expect(spillSpy).toHaveBeenCalledTimes(1);
    const call = spillSpy.mock.calls[0]!;
    expect(call[0]).toBe("s1");
    expect(call[1]).toBe("get_console");
    expect(call[2]).toContain('"count": 1');
    expect(call[2]).toContain("console boom");
    expect(typeof call[3]).toBe("number");
  });
});

describe("runConsoleErrorsTool 四态出口", () => {
  it("无 wb：明确拒绝，不取 tabId、不读快照", async () => {
    const { page, ref } = pageAndRef();
    const { host, snapshotSpy, tabIdSpy, spillSpy } = makeHost({ wbPresent: false });
    const result = await runConsoleErrorsTool(host, "s1", ref, page);
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ text: "数据采集工具仅在 builtin 浏览器模式可用" });
    expect(tabIdSpy).not.toHaveBeenCalled();
    expect(snapshotSpy).not.toHaveBeenCalled();
    expect(spillSpy).not.toHaveBeenCalled();
  });

  it("有 wb 但 tabId undefined：拒绝且不读快照", async () => {
    const { page, ref } = pageAndRef();
    const { host, snapshotSpy, tabIdSpy } = makeHost({ hasTabId: false });
    const result = await runConsoleErrorsTool(host, "s1", ref, page);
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
    const result = await runConsoleErrorsTool(host, "s1", ref, page);
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ text: "目标标签页采集缓冲不可用" });
  });

  it("snapshot 返回 null：同样收敛为采集缓冲不可用", async () => {
    // 变异点：只看 `.catch(() => null)` 却漏掉 `if (!snap)` → 会对 null 调
    // formatErrorEntriesResult 并抛 TypeError，本用例红。
    const { page, ref } = pageAndRef();
    const { host } = makeHost({ snapshot: async () => null });
    const result = await runConsoleErrorsTool(host, "s1", ref, page);
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ text: "目标标签页采集缓冲不可用" });
  });

  it("snapshot 正常：回执是 consoleErrors 摘要（不走 payloadSpill）", async () => {
    // 变异点：错误工具误读 snap.console 或误走 runConsoleTool → entries 断言红。
    const { page, ref } = pageAndRef();
    const { host, spillSpy } = makeHost();
    const result = await runConsoleErrorsTool(host, "s1", ref, page);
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
      text: "console boom",
      ts: 0,
      sourceKind: "unknown",
      navigationId: 0,
      fromPreviousDocument: false,
    }]);
    expect(payload.items).toBeUndefined();
    expect(payload.entries).toEqual(["console boom"]);
    expect(spillSpy).not.toHaveBeenCalled();
  });

  it("runConsoleErrorsTool 支持 since/clear 过滤与清空，runClearConsoleTool 支持复位调试缓冲（P1-5）", async () => {
    const { page, ref } = pageAndRef();
    const clearSpy = vi.fn(() => true);
    const wb = {
      agentDebugSnapshot: async () => ({
        url: "https://a.example/",
        title: "t",
        console: [
          { id: 1, level: "info", text: "ok", ts: 100 },
          { id: 2, level: "error", text: "new err", ts: 300 },
        ],
        consoleErrors: ["old err", "new err"],
        consoleErrorEntries: [
          { text: "old err", ts: 100 },
          { text: "new err", ts: 300 },
        ],
      }),
      agentClearDebug: clearSpy,
    } as unknown as WebBrowserService;
    const host: ConsoleToolHost = {
      payloadSpill: { spillPayloadResult: () => undefined } as unknown as ConsoleToolHost["payloadSpill"],
      builtinWebBrowser: () => wb,
      builtinTabIdForPage: async () => "tab-1",
    };
    const errRes = await runConsoleErrorsTool(host, "s1", ref, page, { since: 200, clear: true });
    const parsed = JSON.parse((errRes.content[0] as { text: string }).text) as {
      count: number;
      nextSince: number;
      entries: string[];
      entryDetails: Array<{ text: string; ts: number; sourceKind: string; navigationId: number; fromPreviousDocument: boolean }>;
      items?: Array<{ text: string; ts: number; sourceKind: string; navigationId: number; fromPreviousDocument: boolean }>;
    };
    expect(parsed.count).toBe(1);
    expect(parsed.entryDetails).toEqual([{
      text: "new err",
      ts: 300,
      sourceKind: "unknown",
      navigationId: 0,
      fromPreviousDocument: false,
    }]);
    expect(parsed.items).toEqual([{ text: "new err", ts: 300 }]);
    expect(parsed.entries).toEqual(["new err"]);
    expect(parsed.nextSince).toBe(300);
    expect(clearSpy).toHaveBeenCalledWith("s1", "tab-1", "console");

    ref.mockHits = [{ ruleId: "r1", method: "GET", url: "https://a.example/", ts: 1, hitCount: 1, stepIndex: 0 }];
    const cleared = await runClearConsoleTool(host, "s1", ref, page, { target: "all" });
    expect(cleared.isError).toBeUndefined();
    expect(clearSpy).toHaveBeenCalledWith("s1", "tab-1", "all");
    expect(ref.mockHits).toBeUndefined();
    expect(JSON.parse((cleared.content[0] as { text: string }).text).cleared).toBe(true);
  });

  it("runConsoleTool(resolveSourceMaps=true) 解析同源 SourceMap 并附加 mappedSource", async () => {
    const { page, ref } = pageAndRef();
    const evalSpy = vi.fn(async () => ({
      "https://a.example/app.js": {
        version: 3,
        sources: ["https://a.example/src/main.ts"],
        names: ["boom"],
        mappings: "AAAAA",
      },
    }));
    (page as unknown as { evaluate: typeof evalSpy }).evaluate = evalSpy;

    const wb = {
      agentDebugSnapshot: async () => ({
        url: "https://a.example/",
        title: "t",
        console: [
          {
            id: 1,
            level: "error",
            text: "Uncaught err",
            source: "https://a.example/app.js:1",
            ts: 50,
          },
        ],
        consoleErrors: ["Uncaught err"],
      }),
    } as unknown as WebBrowserService;

    const host: ConsoleToolHost = {
      payloadSpill: { spillPayloadResult: () => undefined } as unknown as ConsoleToolHost["payloadSpill"],
      builtinWebBrowser: () => wb,
      builtinTabIdForPage: async () => "tab-1",
    };
    const res = await runConsoleTool(host, "s1", ref, page, { resolveSourceMaps: true });
    expect(res.isError).toBeUndefined();
    const out = JSON.parse((res.content[0] as { text: string }).text);
    expect(out.entries[0]?.mappedSource).toBe("https://a.example/src/main.ts:1:1 (boom)");
    expect(evalSpy).toHaveBeenCalledTimes(1);
  });

  it("A-M1 snapshot 期间页面跨源切换时拦截并拒绝清理/回传", async () => {
    const { page, ref } = pageAndRef();
    let curUrl = "https://a.example/";
    (page as unknown as { url: () => string }).url = () => curUrl;
    const clearSpy = vi.fn(() => true);
    const wb = {
      agentDebugSnapshot: vi.fn(async () => {
        curUrl = "https://evil.example/";
        return baseSnapshot();
      }),
      agentClearDebug: clearSpy,
    } as unknown as WebBrowserService;
    const host: ConsoleToolHost = {
      payloadSpill: { spillPayloadResult: () => undefined } as unknown as ConsoleToolHost["payloadSpill"],
      builtinWebBrowser: () => wb,
      builtinTabIdForPage: async () => "tab-1",
    };
    const res = await runConsoleTool(host, "s1", ref, page, { clear: true }, { expectedOrigin: "https://a.example" });
    expect(res.isError).toBe(true);
    expect(clearSpy).not.toHaveBeenCalled();

    const errRes = await runConsoleErrorsTool(host, "s1", ref, page, { clear: true }, { expectedOrigin: "https://a.example" });
    expect(errRes.isError).toBe(true);
    expect(clearSpy).not.toHaveBeenCalled();
  });
});

describe("console 默认窗口与文档隔离", () => {
  it("get_console 默认 100 条时显式返回 total/returned/omitted/truncated", async () => {
    // 变异点：仍只返回 count、或默认 slice 静默截断 → 四个分页字段断言红。
    const { page, ref } = pageAndRef();
    const { host } = makeHost({
      snapshot: async () => ({
        url: "https://a.example/",
        title: "t",
        navigationId: 1,
        console: Array.from({ length: 101 }, (_, i) => ({ id: i, level: "info", text: `line-${i}`, ts: i + 1, navigationId: 1 })),
        consoleErrors: [],
      }),
    });
    const result = await runConsoleTool(host, "s1", ref, page, {});
    const payload = JSON.parse((result.content[0] as { text: string }).text) as {
      total: number;
      returned: number;
      omitted: number;
      truncated: boolean;
      entries: Array<{ id: number }>;
    };
    expect(payload).toMatchObject({ total: 101, returned: 100, omitted: 1, truncated: true });
    expect(payload.entries[0]?.id).toBe(1);
    expect(payload.entries.at(-1)?.id).toBe(100);

    const resolvedResult = await runConsoleTool(host, "s1", ref, page, { resolveSourceMaps: true });
    const resolved = JSON.parse((resolvedResult.content[0] as { text: string }).text) as {
      total: number;
      returned: number;
      omitted: number;
      truncated: boolean;
    };
    expect(resolved).toMatchObject({ total: 101, returned: 100, omitted: 1, truncated: true });
  });

  it("navigationId>1 且结构化错误缓冲为空时绝不回落 legacy consoleErrors", async () => {
    // 变异点：恢复 `entries?.length ? entries : consoleErrors` → stale legacy 会出现在当前文档，断言红。
    const { page, ref } = pageAndRef();
    let navigationId = 2;
    const { host } = makeHost({
      snapshot: async () => ({
        url: "https://a.example/",
        title: "t",
        navigationId,
        console: [],
        consoleErrors: ["stale legacy"],
        consoleErrorEntries: [],
      }),
    });
    const current = await runConsoleErrorsTool(host, "s1", ref, page, { includePreviousDocument: true });
    expect(JSON.parse((current.content[0] as { text: string }).text)).toMatchObject({ count: 0, entries: [] });

    navigationId = 1;
    const firstDocument = await runConsoleErrorsTool(host, "s1", ref, page, {});
    expect(JSON.parse((firstDocument.content[0] as { text: string }).text)).toMatchObject({ count: 1, entries: ["stale legacy"] });
  });

  it("readRecentConsoleSummary 只投影当前 navigationId，不混入上一文档错误", async () => {
    // 变异点：直接 snap.console.slice(-limit) → old document 也进入超时诊断，断言红。
    const { page, ref } = pageAndRef();
    const { host } = makeHost({
      snapshot: async () => ({
        url: "https://a.example/",
        title: "t",
        navigationId: 2,
        console: [
          { id: 1, level: "error", text: "old document", ts: 1, navigationId: 1 },
          { id: 2, level: "error", text: "current document", ts: 2, navigationId: 2 },
        ],
        consoleErrors: [],
      }),
    });
    const summary = await readRecentConsoleSummary(host, "s1", ref, page);
    expect(summary?.map((entry) => entry.text)).toEqual(["current document"]);
  });

  it("sampleBrowserDiagnostics 先过滤 level=error 再按 limit 切片，不被尾部 info 日志冲掉", async () => {
    const { page, ref } = pageAndRef();
    const { host } = makeHost({
      snapshot: async () => ({
        url: "https://a.example/",
        title: "t",
        navigationId: 1,
        console: [
          { id: 1, level: "error", text: "real error 1", ts: 1, navigationId: 1 },
          { id: 2, level: "error", text: "real error 2", ts: 2, navigationId: 1 },
          ...Array.from({ length: 10 }, (_, idx) => ({
            id: 3 + idx,
            level: "info" as const,
            text: `noise-${idx}`,
            ts: 3 + idx,
            navigationId: 1,
          })),
        ],
        consoleErrors: [],
      }),
    });
    const diag = await sampleBrowserDiagnostics(host, "s1", ref, page, 3);
    expect(diag?.recentConsoleErrors?.map((entry) => entry.text)).toEqual(["real error 1", "real error 2"]);
  });

  it("Step 2.4：get_console 支持 cursor 翻页、fields 白名单投影，且跨 navigationId/pageId 游标被拒", async () => {
    const { page, ref } = pageAndRef();
    let navId = 1;
    const { host } = makeHost({
      snapshot: async () => ({
        url: "https://a.example/app",
        title: "t",
        navigationId: navId,
        console: [
          { id: 1, level: "log", text: "m1", ts: 1, navigationId: 1 },
          { id: 2, level: "warn", text: "m2", ts: 2, navigationId: 1 },
          { id: 3, level: "error", text: "m3", ts: 3, navigationId: 1 },
          { id: 4, level: "info", text: "m4", ts: 4, navigationId: 1 },
        ],
        consoleErrors: [],
      }),
    });

    const p1Res = await runConsoleTool(
      host,
      "s1",
      ref,
      page,
      { limit: 2, fields: ["id", "text"] },
      { pageId: "p-1" },
    );
    expect(p1Res.isError).toBeUndefined();
    const p1 = JSON.parse((p1Res.content[0] as { text: string }).text) as {
      nextCursor?: string;
      nextOffset?: number;
      entries: Array<Record<string, unknown>>;
    };
    expect(p1.entries).toEqual([
      { id: 3, text: "m3" },
      { id: 4, text: "m4" },
    ]);
    expect(p1.nextCursor).toBeTruthy();
    expect(p1.nextOffset).toBe(2);

    const p2Res = await runConsoleTool(
      host,
      "s1",
      ref,
      page,
      { limit: 2, cursor: p1.nextCursor, fields: ["id", "level"] },
      { pageId: "p-1" },
    );
    expect(p2Res.isError).toBeUndefined();
    const p2 = JSON.parse((p2Res.content[0] as { text: string }).text) as {
      nextCursor?: string;
      nextOffset?: number;
      entries: Array<Record<string, unknown>>;
    };
    expect(p2.entries).toEqual([
      { id: 1, level: "log" },
      { id: 2, level: "warn" },
    ]);
    expect(p2.nextCursor).toBeUndefined();
    expect(p2.nextOffset).toBeUndefined();

    // 跨 navigationId 复投旧 cursor 必须报错 INVALID_CURSOR
    navId = 2;
    const staleRes = await runConsoleTool(
      host,
      "s1",
      ref,
      page,
      { limit: 2, cursor: p1.nextCursor },
      { pageId: "p-1" },
    );
    expect(staleRes.isError).toBe(true);
    expect(JSON.parse((staleRes.content[0] as { text: string }).text)).toMatchObject({
      errorCode: "INVALID_CURSOR",
      reason: "cursor-context-mismatch",
    });
  });

  it("Wave 2 回归：SourceMap 解析期间发生同源导航（navigationId 递增）时必须拒绝输出并跳过 clear", async () => {
    const { page, ref } = pageAndRef();
    let curNavId = 1;
    (page as unknown as { evaluate: (...a: unknown[]) => Promise<unknown> }).evaluate = async () => {
      curNavId = 2;
      return { ok: false };
    };
    const clearSpy = vi.fn(() => true);
    const host: ConsoleToolHost = {
      payloadSpill: { spillPayloadResult: () => undefined } as unknown as ConsoleToolHost["payloadSpill"],
      builtinWebBrowser: () => undefined,
      builtinTabIdForPage: async () => undefined,
      pwDebug: {
        ensureAttached: () => undefined,
        detach: () => undefined,
        consoleSnapshot: async () => ({
          url: "https://a.example/p1",
          title: "P1",
          navigationId: 1,
          console: [{ id: 1, level: "error", text: "boom", source: "https://a.example/app.js:1:1", ts: 1, navigationId: 1 }],
          consoleErrors: ["boom"],
          consoleErrorEntries: [{ text: "boom", ts: 1, navigationId: 1 }],
        }),
        networkSnapshot: async () => null,
        networkBodies: async () => new Map(),
        currentNavigationId: () => curNavId,
        clear: clearSpy,
      },
    };
    const res = await runConsoleTool(host, "s1", ref, page, { resolveSourceMaps: true, clear: true });
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toMatch(/新文档导航|new document/i);
    expect(clearSpy).not.toHaveBeenCalled();

    // 内置投影缺失时（epoch 失配返回 null）必须 fail-closed 拒输出且不 clear
    const wbClear = vi.fn(() => true);
    const wb = {
      agentDebugSnapshot: async () => ({
        url: "https://a.example/p1",
        title: "P1",
        navigationId: 1,
        console: [{ id: 1, level: "error", text: "boom", source: "https://a.example/app.js:1:1", ts: 1, navigationId: 1 }],
        consoleErrors: ["boom"],
        consoleErrorEntries: [{ text: "boom", ts: 1, navigationId: 1 }],
      }),
      agentEvidenceProjection: () => null,
      agentClearDebug: wbClear,
    } as unknown as WebBrowserService;
    ref.bucket.builtinPageMeta.set(page, { epoch: 1, tabId: "tab-1", targetId: "tg-1", url: "https://a.example/p1", title: "P1", active: true, owner: "agent" });
    const wbHost: ConsoleToolHost = {
      payloadSpill: { spillPayloadResult: () => undefined } as unknown as ConsoleToolHost["payloadSpill"],
      builtinWebBrowser: () => wb,
      builtinTabIdForPage: async () => "tab-1",
    };
    const wbRes = await runConsoleTool(wbHost, "s1", ref, page, { resolveSourceMaps: true, clear: true });
    expect(wbRes.isError).toBe(true);
    expect(wbClear).not.toHaveBeenCalled();
  });

  it("O-03: about:blank 注入文档在 get_console / get_console_errors 透出 documentUrl 与 contentHash，真实 URL 自动抑制", async () => {
    const { session: ref } = createTestPageSession(undefined, { origin: "builtin" });
    ref.syntheticDocumentUrl = "html-inject://abcdef012345";
    ref.syntheticDocumentHash = "abcdef012345";
    let currentUrl = "about:blank";
    const page = { url: () => currentUrl, isClosed: () => false } as unknown as Page;
    const host: ConsoleToolHost = {
      payloadSpill: { spillPayloadResult: () => undefined } as unknown as ConsoleToolHost["payloadSpill"],
      builtinWebBrowser: () => undefined,
      builtinTabIdForPage: async () => undefined,
      pwDebug: {
        ensureAttached: () => undefined,
        detach: () => undefined,
        consoleSnapshot: async () => ({
          url: currentUrl,
          title: "H1",
          navigationId: 4,
          console: [{ id: 1, level: "log", text: "ok", source: "console", ts: 1, navigationId: 4 }],
          consoleErrors: [],
          consoleErrorEntries: [],
        }),
        networkSnapshot: async () => null,
        networkBodies: async () => new Map(),
        clear: () => true,
      },
    };
    const rBlank = JSON.parse(((await runConsoleTool(host, "s1", ref, page, {})).content[0] as { text: string }).text);
    expect(rBlank).toMatchObject({
      url: "about:blank",
      documentUrl: "html-inject://abcdef012345",
      contentHash: "abcdef012345",
    });
    const rErrBlank = JSON.parse(((await runConsoleErrorsTool(host, "s1", ref, page, {})).content[0] as { text: string }).text);
    expect(rErrBlank).toMatchObject({
      url: "about:blank",
      documentUrl: "html-inject://abcdef012345",
      contentHash: "abcdef012345",
    });

    currentUrl = "https://real.example/";
    const rReal = JSON.parse(((await runConsoleTool(host, "s1", ref, page, {})).content[0] as { text: string }).text);
    expect(rReal.documentUrl).toBeUndefined();
    expect(rReal.contentHash).toBeUndefined();
  });
});
