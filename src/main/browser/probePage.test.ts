/** 审批前只读解析：目标选择、URL 基线与写屏障。 */

import type { Page } from "playwright-core";

import { describe, expect, it, vi } from "vitest";

import { FakePage } from "./__fixtures__/fakePage";
import type { BuiltinAgentTabTarget, BuiltinBrowserHostLike } from "./hostTypes";
import { newPageLedger } from "./pageIdentity";
import { createTestSessionBucket } from "./pageSessionTestHelpers";
import type { SessionBucket } from "./sessionBucket";
import {
  probeContextHost,
  probeInspectContext,
  probeSensitiveSelector,
  resolveProbePage,
  type ProbePageHost,
} from "./probePage";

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

function ref(): SessionBucket {
  return createTestSessionBucket({ origin: "builtin" });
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
    bucket.setActivePage(userPage);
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

  it("面板展开且无绑定时：navigate_page/matrix 归域或预期新建 agent tab，snapshot 才看用户活动 tab", async () => {
    const userOnly = [target("user", "user", true, "https://user.example/")];
    const hUserOnly = hostWith(builtinHost(userOnly, true));
    await expect(probeInspectContext(hUserOnly, "s1", "navigate_page", { url: "https://a.test" })).resolves.toMatchObject({
      hadPage: false,
      expectCreateAgent: true,
    });
    expect(hUserOnly.syncBuiltinPage).not.toHaveBeenCalled();

    const both = [
      target("user", "user", true, "https://user.example/"),
      target("agent", "agent", false, "https://agent.example/"),
    ];
    const hBoth = hostWith(builtinHost(both, true));
    await expect(
      probeInspectContext(hBoth, "s1", "verify_page", { checks: [], matrix: [{ width: 390, height: 844 }] }),
    ).resolves.toMatchObject({
      host: "agent.example",
      builtinTargetId: "target-agent",
      builtinTarget: { tabId: "agent", owner: "agent" },
    });
    await expect(probeInspectContext(hBoth, "s1", "snapshot", {})).resolves.toMatchObject({
      host: "user.example",
      builtinTargetId: "target-user",
      builtinTarget: { tabId: "user", owner: "user" },
    });
  });

  it("userTabExplicit=true 绑定用户 tab 后即使面板隐藏也保持 sticky，不降级切回 agent tab", async () => {
    const targets = [
      target("user", "user", true, "https://user.example/"),
      target("agent", "agent", false, "https://agent.example/"),
    ];
    const host = hostWith(builtinHost(targets, false));
    const bucket = ref();
    bucket.userTabExplicit = true;
    const userPage = new FakePage("user", { url: "https://user.example/" }) as unknown as Page;
    bucket.setActivePage(userPage);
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

    await expect(resolveProbePage(host, "s1")).resolves.toBe(userPage);
    await expect(probeInspectContext(host, "s1", "get_console", {})).resolves.toMatchObject({
      page: userPage,
      builtinTargetId: "target-user",
    });
  });

  it("agentTabs=true 时缺失 builtinPageMeta 或 targets=[] 瞬态不放行旧 ref.page，始终走 planBuiltinTarget 与身份校验", async () => {
    const targets = [
      target("user", "user", true, "https://user.example/"),
      target("agent", "agent", false, "https://agent.example/"),
    ];
    const host = hostWith(builtinHost(targets, false));
    const bucket = ref();
    const unverifiedPage = new FakePage("unverified", { url: "https://stale.example/" }) as unknown as Page;
    bucket.setActivePage(unverifiedPage);
    // 未登记 builtinPageMeta：禁止短路返回 unverifiedPage
    host.pages.set("s1", bucket);

    await expect(probeInspectContext(host, "s1", "get_console", {})).resolves.toMatchObject({
      host: "agent.example",
      builtinTargetId: "target-agent",
      builtinTarget: { tabId: "agent", owner: "agent", epoch: 1 },
    });
    await resolveProbePage(host, "s1", "get_console", {});
    expect(host.syncBuiltinPage).toHaveBeenCalledWith("s1", bucket, "target-agent");

    // 组销毁瞬态 targets=[] 且旧 page.isClosed() 尚未翻转：不得复用旧 boundMeta
    bucket.builtinPageMeta.set(unverifiedPage, {
      targetId: "target-agent",
      tabId: "agent",
      epoch: 1,
      owner: "agent",
      active: false,
      url: "https://agent.example/",
      title: "agent",
    });
    const emptyHost = hostWith(builtinHost([], true));
    emptyHost.pages.set("s1", bucket);
    await expect(probeInspectContext(emptyHost, "s1", "get_console", {})).resolves.toEqual({
      host: "",
      origin: "",
      hadPage: false,
      expectCreateAgent: true,
    });
    await expect(resolveProbePage(emptyHost, "s1", "get_console", {})).resolves.toBeUndefined();
  });

  it("P1-2：press_key 仅对会修改密码/敏感聚焦输入框的按键序列触发审批", async () => {
    const { probeActionSensitive, probeActiveElementSensitiveState } = await import("./probePage");
    const makeKeyPage = (payload: unknown) => {
      const p = new FakePage("k", {
        url: "https://a.example/",
        evaluate: () => payload,
      });
      return p as unknown as Page;
    };
    const bucket = ref();
    bucket.setActivePage(
      makeKeyPage({
        state: "ok",
        editable: true,
        attrs: { type: "password", name: "pwd", id: "pwd", autocomplete: "current-password", "aria-label": null, placeholder: null },
      }),
    );
    const h = hostWith(builtinHost([target("t", "agent", true, "https://a.example/")], true));
    h.pages.set("s1", bucket);
    const asHost = {
      ...h,
      probeSensitive: vi.fn(async () => false),
    };
    const def = { name: "press_key", tier: "write", description: "", inputSchema: { type: "object", properties: {} } } as const;

    await expect(probeActionSensitive(asHost, "s1", def, { keys: "a" })).resolves.toBe(true);
    await expect(probeActionSensitive(asHost, "s1", def, { keys: "KeyA" })).resolves.toBe(true);
    await expect(probeActionSensitive(asHost, "s1", def, { keys: "Control+KeyV" })).resolves.toBe(true);
    await expect(probeActionSensitive(asHost, "s1", def, { keys: "Backspace" })).resolves.toBe(true);
    await expect(probeActionSensitive(asHost, "s1", def, { keys: "Tab" })).resolves.toBe(false);
    await expect(probeActionSensitive(asHost, "s1", def, { keys: "Escape" })).resolves.toBe(false);

    // 非敏感输入框：普通按键放行，但移焦+编辑混合序列直接走审批（防 Tab 落入密码框绕过）
    bucket.setActivePage(
      makeKeyPage({
        state: "ok",
        editable: true,
        attrs: { type: "text", name: "q", id: "search", autocomplete: "off", "aria-label": null, placeholder: null },
      }),
    );
    await expect(probeActionSensitive(asHost, "s1", def, { keys: "a" })).resolves.toBe(false);
    await expect(probeActionSensitive(asHost, "s1", def, { keys: "Tab s e c" })).resolves.toBe(true);

    // 不可编辑按钮（即使 aria-label 含 password）不误报；跨源 iframe / 异常 fail-closed 为 unknown -> true
    bucket.setActivePage(makeKeyPage({ state: "ok", editable: false }));
    await expect(probeActionSensitive(asHost, "s1", def, { keys: "Space" })).resolves.toBe(false);
    const unknownPage = makeKeyPage({ state: "unknown" });
    await expect(probeActiveElementSensitiveState(unknownPage)).resolves.toBe("unknown");
    bucket.setActivePage(unknownPage);
    await expect(probeActionSensitive(asHost, "s1", def, { keys: "a" })).resolves.toBe(true);
  });
});
