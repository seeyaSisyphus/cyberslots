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
import type { PageRef } from "./pageRef";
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

function pageAndRef(): { page: Page; ref: PageRef } {
  const page = new FakePage("network") as unknown as Page;
  return { page, ref: {} as PageRef };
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
    const payload = JSON.parse(text) as { count: number; entries: string[] };
    expect(payload.count).toBe(1);
    expect(payload.entries).toEqual(["net boom"]);
    expect(spillSpy).not.toHaveBeenCalled();
  });
});
