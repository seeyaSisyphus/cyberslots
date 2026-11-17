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
import type { PageRef } from "./pageRef";
import { runClearConsoleTool, runConsoleErrorsTool, runConsoleTool, type ConsoleToolHost } from "./consoleTool";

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

function pageAndRef(): { page: Page; ref: PageRef } {
  const page = new FakePage("console") as unknown as Page;
  return { page, ref: {} as PageRef };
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
    const payload = JSON.parse(text) as { count: number; entries: string[] };
    expect(payload.count).toBe(1);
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
      items: Array<{ text: string; ts: number }>;
    };
    expect(parsed.count).toBe(1);
    expect(parsed.entries).toEqual(["new err"]);
    expect(parsed.items).toEqual([{ text: "new err", ts: 300 }]);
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
