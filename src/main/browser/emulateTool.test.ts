import { afterEach, describe, expect, it, vi } from "vitest";
import type { CDPSession, Page } from "playwright-core";

import { setMainLang } from "../i18n";

import {
  EMULATE_TOOL_DEF,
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

  it("EMULATE_TOOL_DEF 全部属性无数组 type 且 reset 校验/摘要/重置生效（含后台虚拟视口保护与 isLandscape 清理）", async () => {
    const props = (EMULATE_TOOL_DEF.inputSchema.properties ?? {}) as Record<string, { type?: unknown; oneOf?: unknown }>;
    for (const [k, def] of Object.entries(props)) {
      expect(Array.isArray(def.type), `property ${k} must not use array type`).toBe(false);
      if (def.type !== undefined) {
        expect(typeof def.type, `property ${k} must use string type`).toBe("string");
      } else {
        expect(Array.isArray(def.oneOf), `property ${k} without type must use oneOf`).toBe(true);
      }
    }

    expect(validateEmulateArgs({ reset: "all" })).toContain("非空");
    expect(validateEmulateArgs({ reset: [123] })).toContain("geolocation");
    expect(validateEmulateArgs({ reset: [] })).toContain("非空");
    expect(validateEmulateArgs({ reset: ["badKey"] })).toContain("geolocation");
    expect(validateEmulateArgs({ reset: ["geolocation", "viewport"] })).toBeUndefined();
    expect(validateEmulateArgs({ reset: ["all"] })).toBeUndefined();
    expect(summarizeEmulateArgs({ reset: ["geolocation", "viewport"] })).toContain(
      "reset=[geolocation,viewport]",
    );

    const ref = makeRef();
    const { host, page, cdpCalls, applyBuiltinBackgroundViewport, clearViewportOverride } = harness({
      background: true,
    });
    await runEmulateTool(host, "s1", ref, page, {
      colorScheme: "dark",
      networkConditions: "Slow 3G",
      cpuThrottlingRate: 4,
      geolocation: { latitude: 31.23, longitude: 121.47 },
      userAgent: "CustomAgent/1.0",
      extraHttpHeaders: { "X-Test": "1" },
      viewport: { width: 390, height: 844, hasTouch: true, isLandscape: true },
    });
    expect(ref.emulation?.isLandscape).toBe(true);

    // reset: ["viewport"] 必须同时清理 isLandscape，避免状态残留
    cdpCalls.length = 0;
    const cleared = await runEmulateTool(host, "s1", ref, page, {
      reset: ["geolocation", "userAgent", "extraHttpHeaders", "viewport"],
    });
    expect(cleared.isError).toBeUndefined();
    expect(cdpCalls).toContainEqual({ method: "Emulation.clearGeolocationOverride", params: undefined });
    expect(cdpCalls).toContainEqual({ method: "Emulation.setUserAgentOverride", params: { userAgent: "" } });
    expect(cdpCalls).toContainEqual({ method: "Network.setExtraHTTPHeaders", params: { headers: {} } });
    expect(clearViewportOverride).toHaveBeenCalledTimes(1);
    expect(applyBuiltinBackgroundViewport).toHaveBeenCalledWith("s1", ref, page);
    expect(ref.emulation?.geolocation).toBeUndefined();
    expect(ref.emulation?.viewport).toBeUndefined();
    expect(ref.emulation?.isLandscape).toBeUndefined();
    // 媒体与节流未被单独 reset 清掉，直到 reset: ["all"]
    expect(ref.emulation?.colorScheme).toBe("dark");

    cdpCalls.length = 0;
    await runEmulateTool(host, "s1", ref, page, { reset: ["all"] });
    expect(cdpCalls).toContainEqual({ method: "Emulation.setEmulatedMedia", params: { features: [] } });
    expect(cdpCalls).toContainEqual({
      method: "Network.emulateNetworkConditions",
      params: NETWORK_PRESETS["No emulation"],
    });
    expect(cdpCalls).toContainEqual({ method: "Emulation.setCPUThrottlingRate", params: { rate: 1 } });
    expect(cdpCalls).toContainEqual({
      method: "Emulation.setTouchEmulationEnabled",
      params: { enabled: false, maxTouchPoints: 1 },
    });
    expect(ref.emulation).toEqual({});

    // 同次传入 reset + 新设置时，显式传入字段优先于 reset
    await runEmulateTool(host, "s1", ref, page, { isLandscape: true, viewport: { width: 800, height: 600 } });
    await runEmulateTool(host, "s1", ref, page, {
      reset: ["all"],
      colorScheme: "light",
      viewport: { width: 390, height: 844 },
    });
    expect(ref.emulation?.colorScheme).toBe("light");
    expect(ref.emulation?.viewport).toEqual({ width: 390, height: 844 });
    expect(ref.emulation?.isLandscape).toBeUndefined();
    expect(ref.emulation?.cpuThrottlingRate).toBeUndefined();

    // 后台页 { reset: ["all"], isLandscape: true } 仍可按默认后台视口尺寸应用方向
    cdpCalls.length = 0;
    const resetWithLandscape = await runEmulateTool(host, "s1", ref, page, {
      reset: ["all"],
      isLandscape: true,
    });
    expect(resetWithLandscape.isError).toBeUndefined();
    expect(ref.emulation?.isLandscape).toBe(true);
    expect(ref.emulation?.viewport).toBeUndefined();
  });

  afterEach(() => {
    setMainLang("zh");
  });

  it("emulateFocus 发送单次 Emulation.setFocusEmulationEnabled、正确维护 state 并双语回执", async () => {
    const ref = makeRef();
    const { host, page, cdpCalls } = harness();
    expect(validateEmulateArgs({ emulateFocus: "yes" })).toBe("emulateFocus 需为布尔值");
    expect(validateEmulateArgs({ emulateFocus: true })).toBeUndefined();
    expect(summarizeEmulateArgs({ emulateFocus: true })).toContain("focus=true");

    const resOn = await runEmulateTool(host, "s1", ref, page, { emulateFocus: true });
    expect(cdpCalls.filter((c) => c.method === "Emulation.setFocusEmulationEnabled")).toEqual([
      { method: "Emulation.setFocusEmulationEnabled", params: { enabled: true } },
    ]);
    expect(resOn.content[0]).toEqual({ type: "text", text: "已应用仿真设置：emulateFocus=true" });
    expect(ref.emulation?.emulateFocus).toBe(true);

    setMainLang("en");
    expect(validateEmulateArgs({ emulateFocus: "yes" })).toBe("emulateFocus must be a boolean");
    cdpCalls.length = 0;
    const resOff = await runEmulateTool(host, "s1", ref, page, { emulateFocus: false });
    expect(cdpCalls.filter((c) => c.method === "Emulation.setFocusEmulationEnabled")).toEqual([
      { method: "Emulation.setFocusEmulationEnabled", params: { enabled: false } },
    ]);
    expect(resOff.content[0]).toEqual({ type: "text", text: "Applied emulation settings: emulateFocus=false" });
    expect(ref.emulation?.emulateFocus).toBeUndefined();
  });
});
