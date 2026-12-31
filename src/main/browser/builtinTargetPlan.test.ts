import { describe, expect, it } from "vitest";

import {
  builtinUrlHealthFields,
  formatBuiltinNewPageError,
  isBlankBuiltinUrl,
  planBuiltinTarget,
  prefersAgentTabOnFirstBind,
  sameBuiltinTargetIdentity,
} from "./builtinTargetPlan";
import type { BuiltinAgentTabTarget } from "./hostTypes";
import type { BuiltinPageMeta } from "./pageRef";

function makeTarget(
  overrides: Partial<BuiltinAgentTabTarget> = {},
): BuiltinAgentTabTarget {
  return {
    epoch: overrides.epoch ?? 1,
    tabId: overrides.tabId ?? "t1",
    targetId: overrides.targetId ?? "tgt-1",
    sessionId: overrides.sessionId ?? "s1",
    webContentsId: overrides.webContentsId ?? 1,
    url: overrides.url ?? "https://user.example.com/app",
    title: overrides.title ?? "User",
    owner: overrides.owner ?? "user",
    active: overrides.active ?? true,
    ...(overrides.visible !== undefined ? { visible: overrides.visible } : {}),
    ...(overrides.frozen !== undefined ? { frozen: overrides.frozen } : {}),
    ...(overrides.ready !== undefined ? { ready: overrides.ready } : {}),
  };
}

function makeMeta(
  overrides: Partial<BuiltinPageMeta> & Pick<BuiltinPageMeta, "tabId" | "targetId" | "owner" | "url">,
): BuiltinPageMeta {
  return {
    epoch: overrides.epoch ?? 1,
    tabId: overrides.tabId,
    targetId: overrides.targetId,
    owner: overrides.owner,
    active: overrides.active ?? true,
    url: overrides.url,
    title: overrides.title ?? overrides.tabId,
  };
}

describe("builtinTargetPlan", () => {
  it("recognizes blank builtin URLs and first-bind agent preferences", () => {
    expect(isBlankBuiltinUrl("")).toBe(true);
    expect(isBlankBuiltinUrl("about:blank")).toBe(true);
    expect(isBlankBuiltinUrl("chrome://newtab/")).toBe(true);
    expect(isBlankBuiltinUrl("edge://newtab/")).toBe(true);
    expect(isBlankBuiltinUrl("https://example.com")).toBe(false);

    expect(prefersAgentTabOnFirstBind("navigate_page")).toBe(true);
    expect(prefersAgentTabOnFirstBind("set_viewport")).toBe(true);
    expect(prefersAgentTabOnFirstBind("emulate")).toBe(true);
    expect(prefersAgentTabOnFirstBind("mock_route")).toBe(true);
    expect(prefersAgentTabOnFirstBind("verify_page", { matrix: [{ width: 390, height: 844 }] })).toBe(true);
    expect(prefersAgentTabOnFirstBind("verify_page", { matrix: [] })).toBe(false);
    expect(prefersAgentTabOnFirstBind("snapshot")).toBe(false);
    expect(prefersAgentTabOnFirstBind("click")).toBe(false);
  });

  it("sameBuiltinTargetIdentity requires epoch + tabId + targetId + origin match", () => {
    const base = {
      epoch: 1,
      tabId: "t1",
      targetId: "tgt-1",
      owner: "agent" as const,
      origin: "https://a.test",
      url: "https://a.test/1",
    };
    expect(sameBuiltinTargetIdentity(base, { ...base, url: "https://a.test/2" })).toBe(true);
    expect(sameBuiltinTargetIdentity(base, { ...base, tabId: "t2" })).toBe(false);
    expect(sameBuiltinTargetIdentity(base, { ...base, targetId: "tgt-2" })).toBe(false);
    expect(sameBuiltinTargetIdentity(base, { ...base, epoch: 2 })).toBe(false);
    expect(sameBuiltinTargetIdentity(base, { ...base, origin: "https://b.test" })).toBe(false);
  });

  it("agentTabs=true, viewReady=true, unbound: env/nav/blank -> agent tab; non-blank user + read -> user tab", () => {
    const userTab = makeTarget();
    const agentTab = makeTarget({
      tabId: "agent-1",
      targetId: "tgt-agent",
      url: "https://agent.example.com",
      owner: "agent",
      active: false,
    });

    expect(
      planBuiltinTarget({
        agentTabs: true,
        viewReady: true,
        toolName: "navigate_page",
        targets: [userTab],
      }),
    ).toEqual({ kind: "createAgent" });

    expect(
      planBuiltinTarget({
        agentTabs: true,
        viewReady: true,
        toolName: "verify_page",
        args: { matrix: [{ width: 390, height: 844 }] },
        targets: [userTab, agentTab],
      }),
    ).toMatchObject({ kind: "existing", reuseBound: false, target: { tabId: "agent-1" } });

    expect(
      planBuiltinTarget({
        agentTabs: true,
        viewReady: true,
        toolName: "snapshot",
        targets: [userTab],
      }),
    ).toMatchObject({ kind: "existing", reuseBound: false, target: { tabId: "t1", owner: "user" } });

    expect(
      planBuiltinTarget({
        agentTabs: true,
        viewReady: true,
        toolName: "snapshot",
        targets: [makeTarget({ url: "about:blank" })],
      }),
    ).toEqual({ kind: "createAgent" });

    expect(
      planBuiltinTarget({
        agentTabs: true,
        viewReady: true,
        toolName: "snapshot",
        targets: [agentTab, makeTarget({ active: false })].map((t) =>
          t.owner === "agent" ? { ...t, active: true } : t,
        ),
      }),
    ).toMatchObject({ kind: "existing", reuseBound: false, target: { tabId: "agent-1", owner: "agent" } });
  });

  it("bound session sticks across tools, respects userTabExplicit vs userDeactivated, and replans on collapse/gone", () => {
    const agentTab = makeTarget({
      tabId: "agent-1",
      targetId: "tgt-agent",
      url: "https://agent.test/home",
      owner: "agent",
      active: false,
    });
    const activeUser = makeTarget({ tabId: "user-1", targetId: "tgt-user", active: true });

    // Bound to agent tab -> snapshot & click stick to agent tab even while user tab is active
    expect(
      planBuiltinTarget({
        agentTabs: true,
        viewReady: true,
        toolName: "snapshot",
        targets: [activeUser, agentTab],
        boundMeta: makeMeta({ tabId: "agent-1", targetId: "tgt-agent", owner: "agent", active: false, url: "https://agent.test/home" }),
        boundUrl: "https://agent.test/next",
      }),
    ).toMatchObject({
      kind: "existing",
      reuseBound: true,
      target: { tabId: "agent-1", url: "https://agent.test/next" },
    });

    // Auto-bound user tab stays sticky while still active, but replans if user switched tab
    expect(
      planBuiltinTarget({
        agentTabs: true,
        viewReady: true,
        toolName: "click",
        targets: [activeUser],
        boundMeta: makeMeta({ tabId: "user-1", targetId: "tgt-user", owner: "user", url: "https://user.example.com/app" }),
      }),
    ).toMatchObject({ kind: "existing", reuseBound: true, target: { tabId: "user-1" } });

    const otherUserActive = makeTarget({ tabId: "user-2", targetId: "tgt-u2", url: "https://other.test" });
    expect(
      planBuiltinTarget({
        agentTabs: true,
        viewReady: true,
        toolName: "click",
        targets: [{ ...activeUser, active: false }, otherUserActive],
        boundMeta: makeMeta({ tabId: "user-1", targetId: "tgt-user", owner: "user", url: "https://user.example.com/app" }),
        userTabExplicit: false,
      }),
    ).toMatchObject({ kind: "existing", reuseBound: false, target: { tabId: "user-2" } });

    // Explicit user tab stays pinned when panel collapses; non-explicit downgrades to agent tab with carryUrl
    expect(
      planBuiltinTarget({
        agentTabs: true,
        viewReady: false,
        targets: [activeUser, agentTab],
        boundMeta: makeMeta({ tabId: "user-1", targetId: "tgt-user", owner: "user", url: "https://user.example.com/app" }),
        userTabExplicit: true,
      }),
    ).toMatchObject({ kind: "existing", reuseBound: true, target: { tabId: "user-1" } });

    expect(
      planBuiltinTarget({
        agentTabs: true,
        viewReady: false,
        targets: [activeUser, agentTab],
        boundMeta: makeMeta({ tabId: "user-1", targetId: "tgt-user", owner: "user", url: "https://user.example.com/app" }),
        boundUrl: "https://user.example.com/page2",
        userTabExplicit: false,
      }),
    ).toMatchObject({
      kind: "existing",
      reuseBound: false,
      target: { tabId: "agent-1" },
      carryUrl: "https://user.example.com/page2",
    });

    // Agent tab closed or turnEnded (agentGone / agentTabClosed) -> NEVER hijacks bystander user tab, routes to existingAgent or createAgent
    expect(
      planBuiltinTarget({
        agentTabs: true,
        viewReady: true,
        toolName: "click",
        targets: [activeUser],
        boundMeta: makeMeta({ tabId: "agent-gone", targetId: "tgt-gone", owner: "agent", active: false, url: "https://a.test" }),
      }),
    ).toEqual({ kind: "createAgent" });

    expect(
      planBuiltinTarget({
        agentTabs: true,
        viewReady: true,
        toolName: "click",
        targets: [activeUser],
        agentTabClosed: true,
      }),
    ).toEqual({ kind: "createAgent" });

    expect(
      planBuiltinTarget({
        agentTabs: true,
        viewReady: true,
        toolName: "click",
        targets: [activeUser, agentTab],
        agentTabClosed: true,
      }),
    ).toMatchObject({ kind: "existing", reuseBound: false, target: { tabId: "agent-1", owner: "agent" } });

    // targets=[] transient (e.g. group destroyed before Page.isClosed flips) -> never reuses stale boundMeta
    expect(
      planBuiltinTarget({
        agentTabs: true,
        viewReady: true,
        toolName: "get_console",
        targets: [],
        boundMeta: makeMeta({ tabId: "agent-1", targetId: "tgt-agent", owner: "agent", active: false, url: "https://agent.test/home" }),
      }),
    ).toEqual({ kind: "createAgent" });

    // backgroundMode === "reuse" never returns createAgent and never falls back to user tab after agent tab closed
    expect(
      planBuiltinTarget({
        agentTabs: true,
        viewReady: false,
        targets: [],
        backgroundMode: "reuse",
      }),
    ).toEqual({ kind: "none" });

    expect(
      planBuiltinTarget({
        agentTabs: true,
        viewReady: true,
        targets: [activeUser],
        agentTabClosed: true,
        backgroundMode: "reuse",
      }),
    ).toEqual({ kind: "none" });
  });

  it("agentTabs=false preserves legacy single-page flow", () => {
    expect(
      planBuiltinTarget({
        agentTabs: false,
        viewReady: true,
        toolName: "navigate_page",
        targets: [makeTarget()],
      }),
    ).toMatchObject({ kind: "existing", reuseBound: false, target: { tabId: "t1", owner: "user" } });

    expect(
      planBuiltinTarget({
        agentTabs: false,
        viewReady: true,
        targets: [],
      }),
    ).toEqual({ kind: "legacyVisible" });
  });

  it("reload / go_back / go_forward 无活动页时绝不静默新建 about:blank（返回 none），有活页时照常复用", () => {
    const activeUser = makeTarget({ tabId: "user-1", targetId: "tgt-user", owner: "user", active: true, url: "https://user.example.com/app" });
    const blankUser = makeTarget({ tabId: "user-blank", targetId: "tgt-blank", owner: "user", active: true, url: "about:blank" });
    const agentTab = makeTarget({ tabId: "agent-1", targetId: "tgt-agent", owner: "agent", active: false, url: "https://agent.example.com/list" });

    for (const toolName of ["reload", "go_back", "go_forward"] as const) {
      expect(
        planBuiltinTarget({
          agentTabs: true,
          viewReady: false,
          toolName,
          targets: [],
        }),
      ).toEqual({ kind: "none" });

      expect(
        planBuiltinTarget({
          agentTabs: true,
          viewReady: true,
          toolName,
          targets: [blankUser],
        }),
      ).toEqual({ kind: "none" });

      expect(
        planBuiltinTarget({
          agentTabs: true,
          viewReady: true,
          toolName,
          targets: [activeUser],
          agentTabClosed: true,
        }),
      ).toEqual({ kind: "none" });

      expect(
        planBuiltinTarget({
          agentTabs: true,
          viewReady: false,
          toolName,
          targets: [agentTab],
          boundMeta: makeMeta({ tabId: "agent-1", targetId: "tgt-agent", owner: "agent", active: false, url: "https://agent.example.com/list" }),
        }),
      ).toMatchObject({ kind: "existing", reuseBound: true, target: { tabId: "agent-1" } });
    }
  });

  it("quota 已满但真实失败为视图/初始化时保留精确错误（变异点：remaining<=0 抢先归类 TAB_LIMIT → 红）", () => {
    const base = {
      current: 20,
      limit: 20,
      remaining: 0,
      agentCount: 2,
      userCount: 18,
    };
    expect(formatBuiltinNewPageError({
      ...base,
      lastFailure: { reason: "view-unavailable", current: 20, limit: 20, agentCount: 2, userCount: 18 },
    })).toContain("VIEW_UNAVAILABLE");
    expect(formatBuiltinNewPageError({
      ...base,
      lastFailure: { reason: "init-failed", current: 20, limit: 20, agentCount: 2, userCount: 18 },
    })).toContain("TAB_INIT_FAILED");
    expect(formatBuiltinNewPageError({
      ...base,
      lastFailure: { reason: "tab-limit", current: 20, limit: 20, agentCount: 2, userCount: 18 },
    })).toContain("TAB_LIMIT_REACHED");
  });

  it("N-04: builtinUrlHealthFields 仅在 chrome-error:// 降级页透出 lastValidUrl，避免 healthy 的 about:blank/{html} 误报旧站 URL", () => {
    expect(builtinUrlHealthFields("about:blank", "http://127.0.0.1:9999/solid", (u) => u)).toEqual({});
    expect(builtinUrlHealthFields("chrome-error://chromewebdata/", "http://127.0.0.1:9999/solid", (u) => u)).toEqual({
      degraded: true,
      lastValidUrl: "http://127.0.0.1:9999/solid",
    });
  });
});
