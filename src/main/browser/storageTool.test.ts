import type { Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";

vi.mock("../log/logger", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { WebBrowserService } from "../webbrowser/WebBrowserService";
import { FakePage } from "./__fixtures__/fakePage";
import type { PageRef } from "./pageRef";
import { runStorageTool, type StorageToolHost } from "./storageTool";

function hostWith(wb: WebBrowserService | undefined): StorageToolHost {
  return {
    builtinWebBrowser: () => wb,
    builtinTabIdForPage: async () => "tab-1",
  };
}

function pageAndRef(): { page: Page; ref: PageRef } {
  const page = new FakePage("storage") as unknown as Page;
  return { page, ref: { page } as PageRef };
}

describe("runStorageTool 生产出口", () => {
  it("非 builtin 宿主明确拒绝，不读取快照", async () => {
    const { page, ref } = pageAndRef();
    const result = await runStorageTool(hostWith(undefined), "s1", ref, page, {});
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ text: "数据采集工具仅在 builtin 浏览器模式可用" });
  });

  it("快照不可用保留既有兜底文案", async () => {
    const { page, ref } = pageAndRef();
    const agentStorageSnapshot = vi.fn(async () => null);
    const wb = { agentStorageSnapshot } as unknown as WebBrowserService;
    const result = await runStorageTool(hostWith(wb), "s1", ref, page, { values: true, keys: ["token"] });
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ text: "localStorage 不可用（非 http(s) 页或 CDP DOMStorage 域失败）" });
    expect(agentStorageSnapshot).toHaveBeenCalledWith("s1", "tab-1", true, ["token"]);
  });

  it("成功快照按 values 口径整形并传递过滤后的 keys", async () => {
    const { page, ref } = pageAndRef();
    const agentStorageSnapshot = vi.fn(async () => ({
      origin: "https://example.com",
      entries: [["token", "secret", 6], ["theme", "dark", 4]] as Array<[string, string, number]>,
    }));
    const wb = { agentStorageSnapshot } as unknown as WebBrowserService;
    const result = await runStorageTool(hostWith(wb), "s1", ref, page, {
      values: false,
      keys: [" token ", "", "theme"],
    });
    expect(result.isError).toBeUndefined();
    expect(agentStorageSnapshot).toHaveBeenCalledWith("s1", "tab-1", false, ["token", "theme"]);
    const first = result.content[0];
    const payload = JSON.parse(first?.type === "text" ? first.text : "{}") as {
      values: boolean;
      entries: Array<Record<string, unknown>>;
    };
    expect(payload.values).toBe(false);
    expect(payload.entries).toEqual([
      { key: "token", chars: 6 },
      { key: "theme", chars: 4 },
    ]);
  });

  it("keys 非数组：忽略过滤条件，不把标量当键数组传给宿主", async () => {
    // 变异点：把 `Array.isArray(args.keys)` 守卫改成直接透传 → 宿主收到字符串 "token"，
    // 本用例对第 4 个实参 undefined 的断言红。
    const { page, ref } = pageAndRef();
    const agentStorageSnapshot = vi.fn(
      async (
        _sessionId: string,
        _tabId: string,
        _values: boolean,
        _keys?: string[],
      ) => ({
        origin: "https://example.com",
        entries: [] as Array<[string, string, number]>,
      }),
    );
    const wb = { agentStorageSnapshot } as unknown as WebBrowserService;
    const result = await runStorageTool(hostWith(wb), "s1", ref, page, {
      values: false,
      keys: "token",
    });
    expect(result.isError).toBeUndefined();
    expect(agentStorageSnapshot).toHaveBeenCalledTimes(1);
    expect(agentStorageSnapshot.mock.calls[0]![3]).toBeUndefined();
  });

  it("agentStorageSnapshot 抛错：收敛为 localStorage 不可用兜底，不向外抛", async () => {
    // 变异点：去掉 `.catch(() => null)` → runStorageTool reject，本用例红。
    const { page, ref } = pageAndRef();
    const agentStorageSnapshot = vi.fn(async () => {
      throw new Error("cdp down");
    });
    const wb = { agentStorageSnapshot } as unknown as WebBrowserService;
    const result = await runStorageTool(hostWith(wb), "s1", ref, page, { values: true });
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({
      text: "localStorage 不可用（非 http(s) 页或 CDP DOMStorage 域失败）",
    });
    expect(agentStorageSnapshot).toHaveBeenCalledTimes(1);
  });

  it("wb 存在但 tabId undefined：拒绝且不读快照", async () => {
    // 变异点：去掉 `!tabId` 守卫 → 会带着 undefined tabId 读快照并返回成功，本用例红。
    const { page, ref } = pageAndRef();
    const agentStorageSnapshot = vi.fn(async () => ({
      origin: "https://example.com",
      entries: [] as Array<[string, string, number]>,
    }));
    const wb = { agentStorageSnapshot } as unknown as WebBrowserService;
    const tabId = vi.fn(async () => undefined as string | undefined);
    const host: StorageToolHost = {
      builtinWebBrowser: () => wb,
      builtinTabIdForPage: tabId,
    };
    const result = await runStorageTool(host, "s1", ref, page, {});
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({
      text: "数据采集工具仅在 builtin 浏览器模式可用",
    });
    expect(tabId).toHaveBeenCalledTimes(1);
    expect(agentStorageSnapshot).not.toHaveBeenCalled();
  });
});
