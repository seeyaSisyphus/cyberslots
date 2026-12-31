import type { Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";

import { GrantMemory } from "../infra/approvalGate";
import {
  BROWSER_LOCAL_DEV_WHITELIST_PRESET,
  browserAllWriteGrantKey,
  canAllowSessionAllForBrowserRequest,
  doesAutomationCoverOrigin,
  isBrowserAutomationActive,
  originMatchesAutoWhitelist,
} from "./browserAutoPolicy";
import { toolDef } from "./policy";
import { canBypassBrowserApproval } from "./scopedGrant";
import {
  isAutoOrAllBypassStillValid,
  resolveAutomationAndAllBypass,
} from "./scopedGrantResolver";

function fakePage(url: string): Page {
  return {
    url: () => url,
    isClosed: () => false,
    frames: () => [{ url: () => url }],
    mainFrame: () => ({ $: async () => ({}) }),
    evaluate: vi.fn(async () => ({ state: "ok", editable: true, attrs: { type: "password" } })),
  } as unknown as Page;
}

describe("browserAutoPolicy — A+B full automation rules", () => {
  it("originMatchesAutoWhitelist enforces exact scheme, host/DNS boundary, and port", () => {
    expect(originMatchesAutoWhitelist("http://localhost:5173", BROWSER_LOCAL_DEV_WHITELIST_PRESET)).toBe(true);
    expect(originMatchesAutoWhitelist("http://127.0.0.1:80", BROWSER_LOCAL_DEV_WHITELIST_PRESET)).toBe(true);
    expect(originMatchesAutoWhitelist("http://[::1]:3000", BROWSER_LOCAL_DEV_WHITELIST_PRESET)).toBe(true);
    expect(originMatchesAutoWhitelist("https://localhost:5173", BROWSER_LOCAL_DEV_WHITELIST_PRESET)).toBe(false);
    expect(originMatchesAutoWhitelist("http://localhost.evil:5173", BROWSER_LOCAL_DEV_WHITELIST_PRESET)).toBe(false);

    // DNS label boundary for wildcard host
    expect(originMatchesAutoWhitelist("https://app.internal:8443", ["https://*.internal:*"])).toBe(true);
    expect(originMatchesAutoWhitelist("https://evilinternal:8443", ["https://*.internal:*"])).toBe(false);
    expect(originMatchesAutoWhitelist("https://internal:8443", ["https://*.internal:*"])).toBe(false);

    // Default ports & explicit port mismatch
    expect(originMatchesAutoWhitelist("https://dev.example", ["https://dev.example:443"])).toBe(true);
    expect(originMatchesAutoWhitelist("https://dev.example:8443", ["https://dev.example"])).toBe(false);

    // Reject bare hostnames, bare IPv6, wildcards, and invalid ports
    expect(originMatchesAutoWhitelist("http://localhost:5173", ["localhost"])).toBe(false);
    expect(originMatchesAutoWhitelist("http://[::1]:5173", ["::1"])).toBe(false);
    expect(originMatchesAutoWhitelist("https://any.example", ["*"])).toBe(false);
    expect(originMatchesAutoWhitelist("https://any.example", ["https://*:*"])).toBe(false);
    expect(originMatchesAutoWhitelist("http://localhost:99999", ["http://localhost:99999"])).toBe(false);
    expect(originMatchesAutoWhitelist("about:blank", BROWSER_LOCAL_DEV_WHITELIST_PRESET)).toBe(false);
  });

  it("isBrowserAutomationActive and doesAutomationCoverOrigin only activate in yolo && !planMode", () => {
    expect(isBrowserAutomationActive({ automationLevel: "off" }, "yolo", false)).toBe(false);
    expect(isBrowserAutomationActive({ automationLevel: "whitelist" }, "auto", false)).toBe(false);
    expect(isBrowserAutomationActive({ automationLevel: "all" }, "default", false)).toBe(false);
    expect(isBrowserAutomationActive({ automationLevel: "all" }, "yolo", true)).toBe(false);
    expect(isBrowserAutomationActive({ automationLevel: "whitelist" }, "yolo", false)).toBe(true);
    expect(isBrowserAutomationActive({ automationLevel: "all" }, "yolo", false)).toBe(true);

    expect(
      doesAutomationCoverOrigin(
        { automationLevel: "whitelist", automationWhitelist: [...BROWSER_LOCAL_DEV_WHITELIST_PRESET] },
        "yolo",
        false,
        "http://localhost:3000",
      ),
    ).toBe(true);
    expect(
      doesAutomationCoverOrigin(
        { automationLevel: "whitelist", automationWhitelist: [...BROWSER_LOCAL_DEV_WHITELIST_PRESET] },
        "yolo",
        false,
        "https://prod.example",
      ),
    ).toBe(false);
    expect(doesAutomationCoverOrigin({ automationLevel: "all" }, "yolo", false, "https://prod.example")).toBe(true);
    expect(doesAutomationCoverOrigin({ automationLevel: "all" }, "yolo", true, "https://prod.example")).toBe(false);
  });

  it("canAllowSessionAllForBrowserRequest and canBypassBrowserApproval enforce hard floor", () => {
    expect(canAllowSessionAllForBrowserRequest({ forcedApproval: false, tainted: false, planMode: false })).toBe(true);
    expect(canAllowSessionAllForBrowserRequest({ forcedApproval: true, tainted: false, planMode: false })).toBe(false);
    expect(canAllowSessionAllForBrowserRequest({ forcedApproval: false, tainted: true, planMode: false })).toBe(false);
    expect(canAllowSessionAllForBrowserRequest({ forcedApproval: false, tainted: false, planMode: true })).toBe(false);

    const base = {
      devtoolsBypass: false,
      certAlreadyTrusted: false,
      forcedApproval: false,
      autoMode: true,
      requiresOriginGrant: true,
      certTrustCall: false,
      remembered: false,
      sensitive: false,
      allRemembered: true,
      automationBypass: false,
    };
    expect(canBypassBrowserApproval(base)).toBe(true);
    expect(canBypassBrowserApproval({ ...base, planMode: true })).toBe(false);
    expect(canBypassBrowserApproval({ ...base, tainted: true })).toBe(false);
    expect(canBypassBrowserApproval({ ...base, forcedApproval: true })).toBe(false);
    expect(canBypassBrowserApproval({ ...base, certTrustCall: true })).toBe(false);
    expect(canBypassBrowserApproval({ ...base, sensitive: true, forcedApproval: true })).toBe(false);
    expect(canBypassBrowserApproval({ ...base, sensitive: true })).toBe(true);
  });

  it("resolveAutomationAndAllBypass checks destination URL on navigate, download origin on downloads(read), and main-origin on sensitive fill_form", async () => {
    const grants = new GrantMemory();
    const bu = {
      automationLevel: "whitelist" as const,
      automationWhitelist: ["http://localhost:*"],
    };

    // navigate_page checks args.url, NOT current page origin
    const navEvil = await resolveAutomationAndAllBypass({
      host: {} as never,
      sessionId: "s1",
      def: toolDef("navigate_page")!,
      args: { url: "https://evil.example/login" },
      browserUse: bu,
      permissionMode: "yolo",
      planMode: false,
      tainted: false,
      forcedApproval: false,
      certTrustCall: false,
      sensitive: false,
      grants,
      page: fakePage("http://localhost:3000/"),
    });
    expect(navEvil.automationBypass).toBe(false);

    const navLocal = await resolveAutomationAndAllBypass({
      host: {} as never,
      sessionId: "s1",
      def: toolDef("navigate_page")!,
      args: { url: "http://localhost:5173/home" },
      browserUse: bu,
      permissionMode: "yolo",
      planMode: false,
      tainted: false,
      forcedApproval: false,
      certTrustCall: false,
      sensitive: false,
      grants,
      page: fakePage("https://evil.example/"),
    });
    expect(navLocal.automationBypass).toBe(true);
    expect(navLocal.bypass?.targetOrigin).toBe("http://localhost:5173");

    // downloads(read) checks download record redactedUrl origin
    const dlHost = {
      agentDownloadSnapshot: vi.fn(async () => [
        { id: "dl-1", redactedUrl: "https://cdn.other.example/export.csv" },
      ]),
    };
    const dlDenied = await resolveAutomationAndAllBypass({
      host: dlHost as never,
      sessionId: "s1",
      def: toolDef("downloads")!,
      args: { action: "read", id: "dl-1" },
      browserUse: bu,
      permissionMode: "yolo",
      planMode: false,
      tainted: false,
      forcedApproval: false,
      certTrustCall: false,
      sensitive: false,
      grants,
      page: fakePage("http://localhost:3000/"),
    });
    expect(dlDenied.automationBypass).toBe(false);

    // sensitive fill_form with >> cross-origin frame selector denied in whitelist mode
    const crossFrameFill = await resolveAutomationAndAllBypass({
      host: {} as never,
      sessionId: "s1",
      def: toolDef("fill_form")!,
      args: { fields: [{ selector: "iframe#pay >> input[type=password]", value: "x" }] },
      browserUse: bu,
      permissionMode: "yolo",
      planMode: false,
      tainted: false,
      forcedApproval: false,
      certTrustCall: false,
      sensitive: true,
      grants,
      page: fakePage("http://localhost:3000/checkout"),
    });
    expect(crossFrameFill.automationBypass).toBe(false);

    // allow_session_all bypasses until revoked or entering planMode/tainted
    const allKey = browserAllWriteGrantKey("s1")!;
    grants.addPinned(allKey);
    const allBypass = await resolveAutomationAndAllBypass({
      host: dlHost as never,
      sessionId: "s1",
      def: toolDef("downloads")!,
      args: { action: "read", id: "dl-1" },
      browserUse: { automationLevel: "off", automationWhitelist: [] },
      permissionMode: "default",
      planMode: false,
      tainted: false,
      forcedApproval: false,
      certTrustCall: false,
      sensitive: false,
      grants,
      page: fakePage("https://any.example/"),
    });
    expect(allBypass.allRemembered).toBe(true);
    expect(
      isAutoOrAllBypassStillValid({
        bypass: allBypass.bypass!,
        sessionId: "s1",
        browserUse: { automationLevel: "off", automationWhitelist: [] },
        permissionMode: "default",
        planMode: false,
        tainted: false,
        grants,
      }),
    ).toBe(true);
    expect(
      isAutoOrAllBypassStillValid({
        bypass: allBypass.bypass!,
        sessionId: "s1",
        browserUse: { automationLevel: "off", automationWhitelist: [] },
        permissionMode: "default",
        planMode: true,
        tainted: false,
        grants,
      }),
    ).toBe(false);
    grants.deleteSession("s1");
    expect(
      isAutoOrAllBypassStillValid({
        bypass: allBypass.bypass!,
        sessionId: "s1",
        browserUse: { automationLevel: "off", automationWhitelist: [] },
        permissionMode: "default",
        planMode: false,
        tainted: false,
        grants,
      }),
    ).toBe(false);
  });
});
