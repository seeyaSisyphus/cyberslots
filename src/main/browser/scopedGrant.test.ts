import type { Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";

import { buildBrowserApprovalPolicy } from "./policyGate";
import {
  canBypassBrowserApproval,
  concreteHttpOriginOf,
  downloadsReadOriginGrantKey,
  repeatedClickOriginGrantKey,
  resolveScopedOptionLabel,
  sensitiveOriginGrantKey,
} from "./scopedGrant";
import { resolveScopedApprovalMemKey, resolveSensitiveOriginMemKey } from "./scopedGrantResolver";
import { toolDef } from "./policy";

function fakePage(url: string, activeState: Record<string, unknown> = { state: "ok", editable: true, attrs: { type: "password" } }): Page {
  return {
    url: () => url,
    isClosed: () => false,
    evaluate: vi.fn(async () => activeState),
  } as unknown as Page;
}

describe("scopedGrant — origin-scoped allow_session grants", () => {
  it("concreteHttpOriginOf accepts only exact http(s) origins and rejects opaque/null schemes", () => {
    expect(concreteHttpOriginOf("https://App.Example:8443/login?a=1")).toBe("https://app.example:8443");
    expect(concreteHttpOriginOf("http://localhost:5173/")).toBe("http://localhost:5173");
    expect(concreteHttpOriginOf("about:blank")).toBeUndefined();
    expect(concreteHttpOriginOf("data:text/html,hi")).toBeUndefined();
    expect(concreteHttpOriginOf("file:///tmp/a.html")).toBeUndefined();
    expect(concreteHttpOriginOf("not-a-url")).toBeUndefined();
  });

  it("downloads(read) resolves memKey from the real download source origin, never the tab host, and sets grantOnAllow=false", async () => {
    const dlDef = toolDef("downloads")!;
    const host = {
      agentDownloadSnapshot: vi.fn(async () => [
        {
          id: "dl-9",
          name: "export.csv",
          state: "completed" as const,
          receivedBytes: 12,
          totalBytes: 12,
          startedAt: 1,
          landed: true,
          redactedUrl: "https://cdn.other.example:9000/export.csv",
          host: "cdn.other.example",
        },
      ]),
    };

    const key = await resolveScopedApprovalMemKey({
      host: host as never,
      sessionId: "s1",
      def: dlDef,
      args: { action: "read", id: "dl-9" },
      tainted: false,
      sensitive: false,
      defaultMemKey: undefined,
      resolveProbePage: async () => fakePage("https://app.example/page"),
    });
    expect(key).toBe(downloadsReadOriginGrantKey("s1", "https://cdn.other.example:9000"));

    const pol = buildBrowserApprovalPolicy(dlDef, { action: "read", id: "dl-9" }, key, "session");
    expect(pol.hideSessionOption).toBe(false);
    expect(pol.grantOnAllow).toBe(false);
    expect(pol.options.map((o) => o.optionId)).toEqual(["allow", "allow_session", "reject"]);
    expect(pol.options[1]?.name).toContain("https://cdn.other.example:9000");

    // Non-HTTP download URL fails closed to per-call (undefined)
    const opaqueHost = {
      agentDownloadSnapshot: vi.fn(async () => [
        {
          id: "dl-blob",
          name: "blob.txt",
          state: "completed" as const,
          receivedBytes: 5,
          totalBytes: 5,
          startedAt: 1,
          landed: true,
          redactedUrl: "blob:https://app.example/123",
          host: "",
        },
      ]),
    };
    const opaqueKey = await resolveScopedApprovalMemKey({
      host: opaqueHost as never,
      sessionId: "s1",
      def: dlDef,
      args: { action: "read", id: "dl-blob" },
      tainted: false,
      sensitive: false,
      defaultMemKey: undefined,
      resolveProbePage: async () => fakePage("https://app.example/page"),
    });
    expect(opaqueKey).toBeUndefined();
  });

  it("sensitive press_key denies session grant for unknown cross-origin iframes and mixed focus+mutate sequences", async () => {
    const pressDef = toolDef("press_key")!;

    expect(
      await resolveSensitiveOriginMemKey({
        sessionId: "s1",
        def: pressDef,
        args: { keys: "a" },
        page: fakePage("https://app.example/pay", { state: "unknown" }),
        tainted: false,
      }),
    ).toBeUndefined();

    expect(
      await resolveSensitiveOriginMemKey({
        sessionId: "s1",
        def: pressDef,
        args: { keys: "Tab a" },
        page: fakePage("https://app.example/login"),
        tainted: false,
      }),
    ).toBeUndefined();

    expect(
      await resolveSensitiveOriginMemKey({
        sessionId: "s1",
        def: pressDef,
        args: { keys: "a" },
        page: fakePage("https://app.example/login"),
        tainted: true,
      }),
    ).toBeUndefined();

    const okKey = await resolveSensitiveOriginMemKey({
      sessionId: "s1",
      def: pressDef,
      args: { keys: "a" },
      page: fakePage("https://app.example/login"),
      tainted: false,
    });
    expect(okKey).toBe(sensitiveOriginGrantKey("s1", "https://app.example"));
    expect(resolveScopedOptionLabel(pressDef, { keys: "a" }, okKey)).toContain("https://app.example");

    // Probe exception fails closed to undefined
    const throwingPage = {
      url: () => "https://app.example/login",
      isClosed: () => false,
      evaluate: vi.fn(async () => {
        throw new Error("Execution context destroyed");
      }),
    } as unknown as Page;
    expect(
      await resolveSensitiveOriginMemKey({
        sessionId: "s1",
        def: pressDef,
        args: { keys: "a" },
        page: throwingPage,
        tainted: false,
      }),
    ).toBeUndefined();

    // fill_form containing >> child-frame chain rejects origin grant
    const fillFormDef = toolDef("fill_form")!;
    expect(
      await resolveSensitiveOriginMemKey({
        sessionId: "s1",
        def: fillFormDef,
        args: { fields: [{ selector: "iframe#evil >> input[type=password]", value: "x" }] },
        page: fakePage("https://app.example/login"),
        tainted: false,
      }),
    ).toBeUndefined();

    // download snapshot two-arg originTabKey + throwing snapshot fails closed
    const dlDef = toolDef("downloads")!;
    const tabKeySpy = vi.fn(async (_sid: string, _tabKey?: string) => [
      { id: "dl-2", redactedUrl: "https://files.example/a.csv" },
    ]);
    expect(
      await resolveScopedApprovalMemKey({
        host: { agentDownloadSnapshot: tabKeySpy } as never,
        sessionId: "s1",
        def: dlDef,
        args: { action: "read", id: "dl-2" },
        tainted: false,
        sensitive: false,
        defaultMemKey: undefined,
        originTabKey: "7:tab-9",
        resolveProbePage: async () => undefined,
      }),
    ).toBe(downloadsReadOriginGrantKey("s1", "https://files.example"));
    expect(tabKeySpy).toHaveBeenCalledWith("s1", "7:tab-9");

    expect(
      await resolveScopedApprovalMemKey({
        host: { agentDownloadSnapshot: vi.fn(async () => { throw new Error("boom"); }) } as never,
        sessionId: "s1",
        def: dlDef,
        args: { action: "read", id: "dl-2" },
        tainted: false,
        sensitive: false,
        defaultMemKey: undefined,
        resolveProbePage: async () => undefined,
      }),
    ).toBeUndefined();
  });

  it("click(repeat>1) scopes memKey separately from tool:click and fails closed on opaque origin", async () => {
    const clickDef = toolDef("click")!;
    const key = await resolveScopedApprovalMemKey({
      host: {} as never,
      sessionId: "s1",
      def: clickDef,
      args: { uid: 3, repeat: 4 },
      tainted: false,
      sensitive: false,
      defaultMemKey: "s1|tool:click",
      resolveProbePage: async () => fakePage("https://app.example/list"),
    });
    expect(key).toBe(repeatedClickOriginGrantKey("s1", "https://app.example"));
    expect(resolveScopedOptionLabel(clickDef, { uid: 3, repeat: 4 }, key)).toContain("https://app.example");

    const opaque = await resolveScopedApprovalMemKey({
      host: {} as never,
      sessionId: "s1",
      def: clickDef,
      args: { uid: 3, repeat: 4 },
      tainted: false,
      sensitive: false,
      defaultMemKey: "s1|tool:click",
      resolveProbePage: async () => fakePage("about:blank"),
    });
    expect(opaque).toBeUndefined();
  });

  it("canBypassBrowserApproval allows sensitive bypass only when dedicated origin grant is remembered", () => {
    expect(
      canBypassBrowserApproval({
        devtoolsBypass: true,
        certAlreadyTrusted: true,
        forcedApproval: false,
        autoMode: true,
        requiresOriginGrant: false,
        certTrustCall: false,
        remembered: false,
        sensitive: true,
      }),
    ).toBe(false);
    expect(
      canBypassBrowserApproval({
        devtoolsBypass: false,
        certAlreadyTrusted: false,
        forcedApproval: false,
        autoMode: false,
        requiresOriginGrant: false,
        certTrustCall: false,
        remembered: true,
        sensitive: true,
      }),
    ).toBe(true);
  });
});
