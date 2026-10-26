/** 审批前只读解析：目标选择、URL 基线与写屏障。 */

import type { Page } from "playwright-core";

import { describe, expect, it, vi } from "vitest";

import { FakePage } from "./__fixtures__/fakePage";
import type { BuiltinAgentTabTarget, BuiltinBrowserHostLike } from "./hostTypes";
import { newPageLedger } from "./pageIdentity";
import type { PageRef } from "./pageRef";
import {
  probeContextHost,
  probeSensitiveSelector,
  resolveProbePage,
  type ProbePageHost,
} from "./probePage";
import { UidRegistry } from "./snapshot";

function target(tabId: string, owner: "user" | "agent", active: boolean, url: string): BuiltinAgentTabTarget {
  return {
    targetId: `target-${tabId}`,
    tabId,
    epoch: 1,
    sessionId: "s1",
    webContentsId: 1,
    url,
    title: tabId,
    owner,
    active,
  };
}

function ref(): PageRef {
  return {
    page: undefined,
    creating: undefined,
    pageUrl: undefined,
    pageTitle: undefined,
    screenshot: undefined,
    screenshotAt: 0,
    origin: "builtin",
    ownsPage: false,
    appLabel: undefined,
    appConnId: undefined,
    appPages: new Set(),
    builtinPageMeta: new Map(),
    uidRegistry: new UidRegistry(),
    snapPage: undefined,
    lastSnapshotText: undefined,
    sensitiveUids: new Set(),
  };
}

function builtinHost(targets: BuiltinAgentTabTarget[], ready: boolean): BuiltinBrowserHostLike {
  return {
    mode: "builtin",
    running: true,
    setExitHook: () => undefined,
    ensure: async () => 0,
    stop: () => undefined,
    ensureAgentTab: async () => null,
    agentListTabs: () => targets,
    agentNewTab: async () => null,
    agentCloseTab: async () => false,
    closeAgentTabs: () => undefined,
    agentMountZeroBounds: () => undefined,
    agentSetBackgroundViewport: () => undefined,
    agentViewReady: () => ready,
    onAgentViewReady: () => () => undefined,
  };
}

function hostWith(host: BuiltinBrowserHostLike, pages: Page[] = []): ProbePageHost {
  const bucket = ref();
  return {
    host,
    pages: new Map(),
    ledger: newPageLedger("test"),
    refFor: () => bucket,
    context: () => ({ pages: () => pages }),
    syncBuiltinPage: vi.fn(async () => undefined),
    pageActionPending: (page) => (page as unknown as FakePage).tag === "blocked",
  };
}

describe("probePage 审批目标与基线", () => {
  it("面板隐藏时审批与只读解析都选 agent 后台页，不归域到用户活动 tab", async () => {
    const targets = [
      target("user", "user", true, "https://user.example/"),
      target("agent", "agent", false, "https://agent.example/"),
    ];
    const host = hostWith(builtinHost(targets, false));

    await expect(probeContextHost(host, "s1")).resolves.toBe("agent.example");
    await resolveProbePage(host, "s1");
    expect(host.syncBuiltinPage).toHaveBeenCalledWith("s1", expect.anything(), "target-agent");
  });

  it("桶已绑定用户 tab + 面板隐藏：审批与解析都改选 agent 页，不归域用户站点", async () => {
    const targets = [
      target("user", "user", true, "https://user.example/"),
      target("agent", "agent", false, "https://agent.example/"),
    ];
    const host = hostWith(builtinHost(targets, false));
    const bucket = ref();
    const userPage = new FakePage("user", { url: "https://user.example/" }) as unknown as Page;
    bucket.page = userPage;
    bucket.builtinPageMeta.set(userPage, {
      targetId: "target-user",
      tabId: "user",
      epoch: 1,
      owner: "user",
      active: true,
      url: "https://user.example/",
      title: "user",
    });
    host.pages.set("s1", bucket);

    await expect(probeContextHost(host, "s1")).resolves.toBe("agent.example");
    await expect(resolveProbePage(host, "s1")).resolves.toBeUndefined();
    expect(host.syncBuiltinPage).toHaveBeenCalledWith("s1", bucket, "target-agent");
  });

  it("managed 只读解析跳过仍在写屏障里的页面", async () => {
    const blocked = new FakePage("blocked") as unknown as Page;
    const available = new FakePage("available") as unknown as Page;
    const host = hostWith(builtinHost([], true), [blocked, available]);
    (host.host as { mode: string }).mode = "managed";

    await expect(resolveProbePage(host, "s1")).resolves.toBe(available);
  });

  it("同一 Page 跨导航后每次探测都刷新 URL 基线（变异点：只在首次写 Symbol → 新 URL 断言红）", async () => {
    const page = new FakePage("a", { url: "https://old.example/", goto: "navigate" });
    (page as unknown as { $eval: unknown }).$eval = async () => null;

    await probeSensitiveSelector(page as unknown as Page, "#field");
    expect((page as unknown as Record<symbol, unknown>)[Symbol.for("cs_probe_url")]).toBe("https://old.example/");
    await page.goto("https://new.example/");
    await probeSensitiveSelector(page as unknown as Page, "#field");
    expect((page as unknown as Record<symbol, unknown>)[Symbol.for("cs_probe_url")]).toBe("https://new.example/");
  });
});
