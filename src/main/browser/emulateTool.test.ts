import { describe, expect, it, vi } from "vitest";
import type { CDPSession, Page } from "playwright-core";

import {
  NETWORK_PRESETS,
  runEmulateTool,
  summarizeEmulateArgs,
  validateEmulateArgs,
  type EmulateToolHost,
} from "./emulateTool";
import type { PageRef } from "./pageRef";
import { UidRegistry } from "./snapshot";

function makeRef(): PageRef {
  return {
    page: undefined,
    creating: undefined,
    pageUrl: undefined,
    pageTitle: undefined,
    screenshot: undefined,
    screenshotAt: 0,
    origin: "browser",
    ownsPage: true,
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

describe("emulateTool — validate & privacy summarize", () => {
  it("参数校验拒绝空入参与非法区间，放行合法 reset(null) 与仿真参数", () => {
    expect(validateEmulateArgs({})).toContain("至少");
    expect(validateEmulateArgs({ colorScheme: "sepia" })).toContain("colorScheme");
    expect(validateEmulateArgs({ networkConditions: "2G" })).toContain("networkConditions");
    expect(validateEmulateArgs({ cpuThrottlingRate: 0.5 })).toContain("cpuThrottlingRate");
    expect(validateEmulateArgs({ cpuThrottlingRate: 21 })).toContain("cpuThrottlingRate");
    expect(validateEmulateArgs({ geolocation: { latitude: 95, longitude: 0 } })).toContain("latitude");
    expect(validateEmulateArgs({ geolocation: { latitude: 0, longitude: -181 } })).toContain("longitude");
    expect(validateEmulateArgs({ extraHttpHeaders: { "X-Bad\nName": "1" } })).toContain("extraHttpHeaders");
    expect(validateEmulateArgs({ userAgent: "bad\r\nagent" })).toContain("userAgent");
    expect(validateEmulateArgs({ hasTouch: true, viewport: { width: 390, height: 844, hasTouch: false } })).toContain("冲突");

    expect(validateEmulateArgs({ geolocation: null, viewport: null })).toBeUndefined();
    expect(validateEmulateArgs({ networkConditions: "none", cpuThrottlingRate: 4 })).toBeUndefined();
  });

  it("summarizeEmulateArgs 仅记 header 键名，绝不泄漏 Authorization 等 header 值", () => {
    const s = summarizeEmulateArgs({
      extraHttpHeaders: { Authorization: "Bearer super-secret-token", "X-Env": "staging" },
      colorScheme: "dark",
    });
    expect(s).toContain("Authorization");
    expect(s).toContain("X-Env");
    expect(s).not.toContain("super-secret-token");
    expect(s).not.toContain("staging");
  });
});

describe("emulateTool — execution", () => {
  function harness(opts?: { background?: boolean }) {
    const cdpCalls: Array<{ method: string; params: unknown }> = [];
    const cdp = {
      send: vi.fn(async (method: string, params?: unknown) => {
        cdpCalls.push({ method, params });
        return {};
      }),
    } as unknown as CDPSession;
    const setPageViewport = vi.fn(async () => undefined);
    const applyBuiltinBackgroundViewport = vi.fn();
    const clearViewportOverride = vi.fn();
    const host: EmulateToolHost = {
      cdpSession: async () => cdp,
      setPageViewport,
      isBackgroundAgentPage: () => opts?.background === true,
      applyBuiltinBackgroundViewport,
      clearViewportOverride,
    };
    const page = {
      viewportSize: () => ({ width: 800, height: 600 }),
    } as unknown as Page;
    return { cdpCalls, host, page, setPageViewport, applyBuiltinBackgroundViewport, clearViewportOverride };
  }

  it("媒体特性跨调用增量合并，'auto' 精确清除单项而不误伤其他媒体特性", async () => {
    const ref = makeRef();
    const { host, page, cdpCalls } = harness();

    await runEmulateTool(host, "s1", ref, page, { colorScheme: "dark" });
    await runEmulateTool(host, "s1", ref, page, { prefersReducedMotion: "reduce" });
    expect(cdpCalls.at(-1)).toEqual({
      method: "Emulation.setEmulatedMedia",
      params: {
        features: [
          { name: "prefers-color-scheme", value: "dark" },
          { name: "prefers-reduced-motion", value: "reduce" },
        ],
      },
    });

    await runEmulateTool(host, "s1", ref, page, { colorScheme: "auto" });
    expect(cdpCalls.at(-1)).toEqual({
      method: "Emulation.setEmulatedMedia",
      params: {
        features: [{ name: "prefers-reduced-motion", value: "reduce" }],
      },
    });
  });

  it("网络节流 preset / CPU / geo / headers（值不入回执）/ touch / orientation 全链路下发", async () => {
    const ref = makeRef();
    const { host, page, cdpCalls, setPageViewport } = harness();

    const r = await runEmulateTool(host, "s1", ref, page, {
      networkConditions: "Slow 3G",
      cpuThrottlingRate: 4,
      geolocation: { latitude: 31.23, longitude: 121.47 },
      extraHttpHeaders: { "X-Secret": "top-secret-value" },
      viewport: { width: 390, height: 844, deviceScaleFactor: 2, mobile: true, hasTouch: true, isLandscape: true },
    });

    expect(r.isError).toBeUndefined();
    const text = r.content[0]?.type === "text" ? r.content[0].text : "";
    expect(text).not.toContain("top-secret-value");
    expect(text).toContain("X-Secret");
    expect(setPageViewport).toHaveBeenCalledWith("s1", ref, page, {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    expect(cdpCalls).toContainEqual({
      method: "Network.emulateNetworkConditions",
      params: NETWORK_PRESETS["Slow 3G"],
    });
    expect(cdpCalls).toContainEqual({
      method: "Emulation.setCPUThrottlingRate",
      params: { rate: 4 },
    });
    expect(cdpCalls).toContainEqual({
      method: "Emulation.setGeolocationOverride",
      params: { latitude: 31.23, longitude: 121.47, accuracy: 100 },
    });
    expect(cdpCalls).toContainEqual({
      method: "Emulation.setTouchEmulationEnabled",
      params: { enabled: true, maxTouchPoints: 5 },
    });
    expect(cdpCalls).toContainEqual({
      method: "Emulation.setDeviceMetricsOverride",
      params: expect.objectContaining({
        screenOrientation: { type: "landscapePrimary", angle: 90 },
      }),
    });
  });

  it("内置后台 0x0 标签页传 viewport=null 必须恢复后台虚拟视口，禁止清成 0x0 黑屏", async () => {
    const ref = makeRef();
    const { host, page, cdpCalls, applyBuiltinBackgroundViewport, clearViewportOverride } = harness({
      background: true,
    });

    await runEmulateTool(host, "s1", ref, page, { viewport: null });

    expect(clearViewportOverride).toHaveBeenCalledTimes(1);
    expect(applyBuiltinBackgroundViewport).toHaveBeenCalledWith("s1", ref, page);
    expect(cdpCalls.some((c) => c.method === "Emulation.clearDeviceMetricsOverride")).toBe(false);
  });

  it("emulateFocus 发送 Emulation.setFocusEmulationEnabled 并记录到 state", async () => {
    const ref = makeRef();
    const { host, page, cdpCalls } = harness();
    expect(validateEmulateArgs({ emulateFocus: "yes" })).toContain("布尔");
    expect(validateEmulateArgs({ emulateFocus: true })).toBeUndefined();
    expect(summarizeEmulateArgs({ emulateFocus: true })).toContain("focus=true");

    await runEmulateTool(host, "s1", ref, page, { emulateFocus: true });
    expect(cdpCalls).toContainEqual({
      method: "Emulation.setFocusEmulationEnabled",
      params: { enabled: true },
    });
    expect(ref.emulation?.emulateFocus).toBe(true);
  });
});
