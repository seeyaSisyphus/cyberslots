import { afterEach, describe, expect, it, vi } from "vitest";

import { FakePage } from "./__fixtures__/fakePage";
import {
  gotoResolvingLostLifecycle,
  historyNavResolvingLostLifecycle,
  reloadResolvingLostLifecycle,
} from "./navProbe";

afterEach(() => {
  vi.useRealTimers();
});

function readyPage(url: string): FakePage {
  return new FakePage("network-idle", {
    url,
    evaluate: () => ({ href: url, rs: "complete", ageMs: 0 }),
  });
}

async function expectNoReadyStateEarlyReturn(
  page: FakePage,
  start: (setResolver: (resolve: () => void) => void) => Promise<void>,
): Promise<void> {
  vi.useFakeTimers();
  let resolveNavigation!: () => void;
  let settled = false;
  const pending = start((resolve) => { resolveNavigation = resolve; }).then(
    () => { settled = true; },
    () => { settled = true; },
  );
  await vi.advanceTimersByTimeAsync(4_000);
  // 变异点：networkidle 被 readyState=complete 探针提前放行 → settled=true，本断言红。
  expect(settled).toBe(false);
  resolveNavigation();
  await pending;
  expect(settled).toBe(true);
}

describe("networkidle 不被 DOM readyState 冒充", () => {
  it("goto 等真实 Playwright networkidle settle", async () => {
    const page = readyPage("https://a.example/target");
    await expectNoReadyStateEarlyReturn(page, (setResolver) => {
      page.goto = vi.fn(() => new Promise<void>((r) => { setResolver(r); }));
      return gotoResolvingLostLifecycle(page as never, "https://a.example/target", 30_000, "networkidle");
    });
  });

  it("reload 等真实 Playwright networkidle settle", async () => {
    const page = readyPage("https://a.example/current");
    await expectNoReadyStateEarlyReturn(page, (setResolver) => {
      page.reload = vi.fn(() => new Promise<void>((r) => { setResolver(r); }));
      return reloadResolvingLostLifecycle(page as never, 30_000, "networkidle");
    });
  });

  it("history 等真实 Playwright networkidle settle", async () => {
    const page = readyPage("https://a.example/current");
    await expectNoReadyStateEarlyReturn(page, (setResolver) => {
      page.goBack = vi.fn(() => new Promise<null>((r) => { setResolver(() => r(null)); }));
      return historyNavResolvingLostLifecycle(page as never, "back", 30_000, "networkidle");
    });
  });

  it("PR-08：networkidle 超时但文档已提交且 loaded 时返回结构化 partial 成功（绝不伪装 networkidle 达成）", async () => {
    const { tryBuildNetworkIdlePartialResult } = await import("./navProbe");
    const page = new FakePage("network-idle-partial", {
      url: "https://a.example/target",
      evaluate: () => ({ readyState: "complete", title: "Loaded" }),
    });
    const timeoutErr = new Error('page.goto: Timeout 30000ms exceeded. waiting until "networkidle"');
    const partial = await tryBuildNetworkIdlePartialResult(
      page as never,
      "networkidle",
      timeoutErr,
      30_000,
      { pageId: "p-1", requestedUrl: "https://a.example/target" },
    );
    expect(partial?.isError).toBeUndefined();
    const parsed = JSON.parse(partial?.content[0]?.type === "text" ? partial.content[0].text : "{}") as Record<string, unknown>;
    expect(parsed).toMatchObject({
      ok: true,
      partial: true,
      waitUntil: "networkidle",
      networkIdleTimedOut: true,
      readyState: "complete",
      pageId: "p-1",
    });

    const errPage = new FakePage("network-idle-err", {
      url: "chrome-error://chromewebdata/",
      evaluate: () => ({ readyState: "complete", title: "" }),
    });
    await expect(
      tryBuildNetworkIdlePartialResult(errPage as never, "networkidle", timeoutErr, 30_000, { requestedUrl: "https://a.example/target" }),
    ).resolves.toBeUndefined();

    await expect(
      tryBuildNetworkIdlePartialResult(page as never, "domcontentloaded", timeoutErr, 30_000),
    ).resolves.toBeUndefined();

    // P1-1：未提交导航（URL 未变化且非目标页 / reload 未推进 loaderId / HTML 注入超时 / AbortError）绝不误报 partial 成功
    await expect(
      tryBuildNetworkIdlePartialResult(page as never, "networkidle", timeoutErr, 30_000, {
        source: "goto",
        preNavUrl: "https://a.example/target",
        requestedUrl: "https://new.example/next",
      }),
    ).resolves.toBeUndefined();
    const htmlTimeoutErr = new Error("Timed out injecting static HTML");
    await expect(
      tryBuildNetworkIdlePartialResult(page as never, "networkidle", htmlTimeoutErr, 30_000, {
        source: "html" as never,
      }),
    ).resolves.toBeUndefined();
    const abortErr = Object.assign(new Error("timeout aborted"), { name: "AbortError" });
    await expect(
      tryBuildNetworkIdlePartialResult(page as never, "networkidle", abortErr, 30_000, {
        source: "goto",
        requestedUrl: "https://a.example/target",
      }),
    ).resolves.toBeUndefined();
    const sameLoaderCdp = { send: vi.fn(async () => ({ frameTree: { frame: { loaderId: "L-1" } } })) };
    await expect(
      tryBuildNetworkIdlePartialResult(page as never, "networkidle", timeoutErr, 30_000, {
        source: "reload",
        preNavLoaderId: "L-1",
        getCdp: async () => sameLoaderCdp as never,
      }),
    ).resolves.toBeUndefined();
    const blankPage = new FakePage("blank", {
      url: "about:blank",
      evaluate: () => ({ readyState: "complete", title: "" }),
    });
    await expect(
      tryBuildNetworkIdlePartialResult(blankPage as never, "networkidle", timeoutErr, 30_000, { source: "reload" }),
    ).resolves.toBeUndefined();
  });
});
