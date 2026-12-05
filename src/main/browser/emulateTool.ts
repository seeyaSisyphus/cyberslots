/**
 * emulateTool —— `emulate` 工具实现（多维浏览器仿真：媒体特性 / 网络节流 / CPU 降速 /
 * 地理定位 / User-Agent / Extra HTTP Headers / 视口与触控方向）。
 * 兼顾 Playwright 受管与接管模式，以及内置浏览器后台 0×0 标签页保护。
 */

import type { CDPSession, Page } from "playwright-core";
import { isPlainRecord } from "@shared/jsonNarrow";
import { WEB_AGENT_DEFAULT_VIEWPORT } from "@shared/webBrowser";
import { L } from "../i18n";
import { formatPageTargetTag } from "./actionTargetEcho";
import type { PageRef } from "./pageRef";
import { getPinnedPageViewport, setPinnedPageViewport } from "./pageRuntime";
import type { BrowserToolDef } from "./policy";
import { PAGE_ID_GUARD_PROP } from "./policyCoreSchemas";
import { textResult, type PageToolResult } from "./toolResult";

export type ColorSchemeMode = "dark" | "light" | "auto";
export type ForcedColorsMode = "active" | "none" | "auto";
export type ContrastMode = "more" | "less" | "custom" | "no-preference" | "auto";
export type ReducedMotionMode = "reduce" | "no-preference" | "auto";
export type NetworkPresetName =
  | "No emulation"
  | "Offline"
  | "Slow 3G"
  | "Fast 3G"
  | "Slow 4G"
  | "Fast 4G";

export interface EmulationState {
  colorScheme?: "dark" | "light";
  forcedColors?: "active" | "none";
  prefersContrast?: "more" | "less" | "custom" | "no-preference";
  prefersReducedMotion?: "reduce" | "no-preference";
  networkConditions?: NetworkPresetName;
  cpuThrottlingRate?: number;
  hasTouch?: boolean;
  isLandscape?: boolean;
  geolocation?: { latitude: number; longitude: number; accuracy?: number };
  userAgent?: string;
  extraHttpHeaderNames?: string[];
  viewport?: { width: number; height: number; deviceScaleFactor?: number; mobile?: boolean };
  emulateFocus?: boolean;
}

export interface NetworkPresetConfig {
  offline: boolean;
  latency: number;
  downloadThroughput: number;
  uploadThroughput: number;
  connectionType?: "none" | "cellular3g" | "cellular4g";
}

export const NETWORK_PRESETS: Readonly<Record<NetworkPresetName, NetworkPresetConfig>> = {
  "No emulation": {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  },
  Offline: {
    offline: true,
    latency: 0,
    downloadThroughput: 0,
    uploadThroughput: 0,
    connectionType: "none",
  },
  "Slow 3G": {
    offline: false,
    latency: 2000,
    downloadThroughput: 50_000,
    uploadThroughput: 50_000,
    connectionType: "cellular3g",
  },
  "Fast 3G": {
    offline: false,
    latency: 563,
    downloadThroughput: 180_000,
    uploadThroughput: 84_375,
    connectionType: "cellular3g",
  },
  "Slow 4G": {
    offline: false,
    latency: 150,
    downloadThroughput: 400_000,
    uploadThroughput: 150_000,
    connectionType: "cellular4g",
  },
  "Fast 4G": {
    offline: false,
    latency: 40,
    downloadThroughput: 1_125_000,
    uploadThroughput: 375_000,
    connectionType: "cellular4g",
  },
};

const COLOR_SCHEMES = new Set(["dark", "light", "auto"]);
const FORCED_COLORS = new Set(["active", "none", "auto"]);
const CONTRAST_MODES = new Set(["more", "less", "custom", "no-preference", "auto"]);
const REDUCED_MOTION_MODES = new Set(["reduce", "no-preference", "auto"]);

export function normalizeNetworkPreset(value: unknown): NetworkPresetName | undefined {
  if (typeof value !== "string") return undefined;
  if (value === "none") return "No emulation";
  if (Object.prototype.hasOwnProperty.call(NETWORK_PRESETS, value)) {
    return value as NetworkPresetName;
  }
  return undefined;
}

export const EMULATE_TOOL_DEF: BrowserToolDef = {
  name: "emulate",
  tier: "write",
  description:
    "Emulate CSS media features, network/CPU throttling, geolocation, userAgent, headers, viewport, touch, or orientation; use reset to clear overrides.",
  inputSchema: {
    type: "object",
    properties: {
      pageId: PAGE_ID_GUARD_PROP,
      colorScheme: {
        type: "string",
        enum: ["dark", "light", "auto"],
        description: "'auto' resets.",
      },
      forcedColors: {
        type: "string",
        enum: ["active", "none", "auto"],
        description: "'auto' resets.",
      },
      prefersContrast: {
        type: "string",
        enum: ["more", "less", "custom", "no-preference", "auto"],
        description: "'auto' resets.",
      },
      prefersReducedMotion: {
        type: "string",
        enum: ["reduce", "no-preference", "auto"],
        description: "'auto' resets.",
      },
      networkConditions: {
        type: "string",
        enum: ["No emulation", "Offline", "Slow 3G", "Fast 3G", "Slow 4G", "Fast 4G", "none"],
        description: "Network preset ('none' resets).",
      },
      cpuThrottlingRate: {
        type: "number",
        description: "1..20 (1 resets).",
      },
      geolocation: {
        type: "object",
        properties: {
          latitude: { type: "number" },
          longitude: { type: "number" },
          accuracy: { type: "number" },
        },
        required: ["latitude", "longitude"],
        additionalProperties: false,
      },
      userAgent: {
        type: "string",
      },
      extraHttpHeaders: {
        oneOf: [{ type: "object", additionalProperties: { type: "string" } }],
        description: 'Extra request headers {"Name":"value"}.',
      },
      viewport: {
        type: "object",
        properties: {
          width: { type: "integer" },
          height: { type: "integer" },
          deviceScaleFactor: { type: "number" },
          mobile: { type: "boolean" },
          hasTouch: { type: "boolean" },
          isLandscape: { type: "boolean" },
        },
        required: ["width", "height"],
        additionalProperties: false,
      },
      hasTouch: {
        type: "boolean",
      },
      isLandscape: {
        type: "boolean",
      },
      reset: {
        type: "array",
        items: {
          type: "string",
          enum: ["geolocation", "userAgent", "extraHttpHeaders", "viewport", "all"],
        },
        description: "Clear specified overrides.",
      },
      emulateFocus: {
        type: "boolean",
        description: "Force focused page (default false).",
      },
    },
    additionalProperties: false,
  },
};

const EMULATE_KEYS = [
  "colorScheme",
  "forcedColors",
  "prefersContrast",
  "prefersReducedMotion",
  "networkConditions",
  "cpuThrottlingRate",
  "geolocation",
  "userAgent",
  "extraHttpHeaders",
  "viewport",
  "hasTouch",
  "isLandscape",
  "reset",
  "emulateFocus",
] as const;

const RESETTABLE_KEYS = new Set([
  "geolocation",
  "userAgent",
  "extraHttpHeaders",
  "viewport",
  "all",
]);

function validateViewportArg(vp: unknown): string | undefined {
  if (vp === undefined || vp === null) return undefined;
  if (!isPlainRecord(vp)) return L("viewport 需为对象或 null", "viewport must be an object or null");
  if (
    typeof vp.width !== "number" ||
    !Number.isInteger(vp.width) ||
    vp.width < 1 ||
    vp.width > 4096 ||
    typeof vp.height !== "number" ||
    !Number.isInteger(vp.height) ||
    vp.height < 1 ||
    vp.height > 4096
  ) {
    return L("viewport width/height 需为 1-4096 的整数", "viewport width/height must be integers between 1 and 4096");
  }
  if (
    vp.deviceScaleFactor !== undefined &&
    (typeof vp.deviceScaleFactor !== "number" ||
      !Number.isFinite(vp.deviceScaleFactor) ||
      vp.deviceScaleFactor < 0.25 ||
      vp.deviceScaleFactor > 4)
  ) {
    return L("deviceScaleFactor 需在 0.25-4 之间", "deviceScaleFactor must be between 0.25 and 4");
  }
  if (vp.mobile !== undefined && typeof vp.mobile !== "boolean") return L("mobile 需为布尔值", "mobile must be a boolean");
  if (vp.hasTouch !== undefined && typeof vp.hasTouch !== "boolean") return L("hasTouch 需为布尔值", "hasTouch must be a boolean");
  if (vp.isLandscape !== undefined && typeof vp.isLandscape !== "boolean") {
    return L("isLandscape 需为布尔值", "isLandscape must be a boolean");
  }
  return undefined;
}

function validateGeoAndHeaders(args: Record<string, unknown>): string | undefined {
  if (args.geolocation !== undefined && args.geolocation !== null) {
    if (!isPlainRecord(args.geolocation)) return L("geolocation 需为对象或 null", "geolocation must be an object or null");
    const { latitude, longitude, accuracy } = args.geolocation;
    if (
      typeof latitude !== "number" ||
      !Number.isFinite(latitude) ||
      latitude < -90 ||
      latitude > 90
    ) {
      return L("geolocation.latitude 需在 -90 到 90 之间", "geolocation.latitude must be between -90 and 90");
    }
    if (
      typeof longitude !== "number" ||
      !Number.isFinite(longitude) ||
      longitude < -180 ||
      longitude > 180
    ) {
      return L("geolocation.longitude 需在 -180 到 180 之间", "geolocation.longitude must be between -180 and 180");
    }
    if (
      accuracy !== undefined &&
      (typeof accuracy !== "number" || !Number.isFinite(accuracy) || accuracy < 0)
    ) {
      return L("geolocation.accuracy 需为非负有限数字", "geolocation.accuracy must be a non-negative finite number");
    }
  }
  if (args.userAgent !== undefined && args.userAgent !== null) {
    if (typeof args.userAgent !== "string") return L("userAgent 需为字符串或 null", "userAgent must be a string or null");
    if (/[\r\n]/.test(args.userAgent) || args.userAgent.length > 1024) {
      return L("userAgent 不允许换行或超过 1024 字符", "userAgent must not contain newlines or exceed 1024 characters");
    }
  }
  if (args.extraHttpHeaders !== undefined && args.extraHttpHeaders !== null) {
    if (!isPlainRecord(args.extraHttpHeaders))
      return L("extraHttpHeaders 需为键值对象或 null", "extraHttpHeaders must be a key-value object or null");
    for (const [k, v] of Object.entries(args.extraHttpHeaders)) {
      if (!k || /[\r\n:]/.test(k) || typeof v !== "string" || /[\r\n]/.test(v)) {
        return L(
          "extraHttpHeaders 键名与值必须为合法单行字符串",
          "extraHttpHeaders keys and values must be valid single-line strings",
        );
      }
    }
  }
  return undefined;
}

export function validateEmulateArgs(args: Record<string, unknown>): string | undefined {
  const hasAny = EMULATE_KEYS.some((k) => args[k] !== undefined);
  if (!hasAny) return L("emulate 至少需要提供一个仿真参数", "emulate requires at least one parameter");

  if (args.colorScheme !== undefined && !COLOR_SCHEMES.has(String(args.colorScheme))) {
    return L("colorScheme 需为 dark/light/auto", "colorScheme must be dark/light/auto");
  }
  if (args.forcedColors !== undefined && !FORCED_COLORS.has(String(args.forcedColors))) {
    return L("forcedColors 需为 active/none/auto", "forcedColors must be active/none/auto");
  }
  if (args.prefersContrast !== undefined && !CONTRAST_MODES.has(String(args.prefersContrast))) {
    return L(
      "prefersContrast 需为 more/less/custom/no-preference/auto",
      "prefersContrast must be more/less/custom/no-preference/auto",
    );
  }
  if (
    args.prefersReducedMotion !== undefined &&
    !REDUCED_MOTION_MODES.has(String(args.prefersReducedMotion))
  ) {
    return L("prefersReducedMotion 需为 reduce/no-preference/auto", "prefersReducedMotion must be reduce/no-preference/auto");
  }
  if (
    args.networkConditions !== undefined &&
    normalizeNetworkPreset(args.networkConditions) === undefined
  ) {
    return L(
      "networkConditions 不受支持（支持 No emulation/Offline/Slow 3G/Fast 3G/Slow 4G/Fast 4G/none）",
      "Unsupported networkConditions (expected No emulation/Offline/Slow 3G/Fast 3G/Slow 4G/Fast 4G/none)",
    );
  }
  if (
    args.cpuThrottlingRate !== undefined &&
    (typeof args.cpuThrottlingRate !== "number" ||
      !Number.isFinite(args.cpuThrottlingRate) ||
      args.cpuThrottlingRate < 1 ||
      args.cpuThrottlingRate > 20)
  ) {
    return L("cpuThrottlingRate 需在 1-20 之间", "cpuThrottlingRate must be between 1 and 20");
  }
  if (args.hasTouch !== undefined && typeof args.hasTouch !== "boolean") {
    return L("hasTouch 需为布尔值", "hasTouch must be a boolean");
  }
  if (args.isLandscape !== undefined && typeof args.isLandscape !== "boolean") {
    return L("isLandscape 需为布尔值", "isLandscape must be a boolean");
  }
  if (args.emulateFocus !== undefined && typeof args.emulateFocus !== "boolean") {
    return L("emulateFocus 需为布尔值", "emulateFocus must be a boolean");
  }
  const vpErr = validateViewportArg(args.viewport);
  if (vpErr) return vpErr;
  if (isPlainRecord(args.viewport)) {
    if (
      args.hasTouch !== undefined &&
      args.viewport.hasTouch !== undefined &&
      args.hasTouch !== args.viewport.hasTouch
    ) {
      return L("top-level hasTouch 与 viewport.hasTouch 冲突", "top-level hasTouch conflicts with viewport.hasTouch");
    }
    if (
      args.isLandscape !== undefined &&
      args.viewport.isLandscape !== undefined &&
      args.isLandscape !== args.viewport.isLandscape
    ) {
      return L(
        "top-level isLandscape 与 viewport.isLandscape 冲突",
        "top-level isLandscape conflicts with viewport.isLandscape",
      );
    }
  }
  if (args.reset !== undefined) {
    if (!Array.isArray(args.reset) || args.reset.length === 0) {
      return L("reset 需为非空数组", "reset must be a non-empty array");
    }
    for (const key of args.reset) {
      if (typeof key !== "string" || !RESETTABLE_KEYS.has(key)) {
        return L(
          "reset 仅支持 geolocation/userAgent/extraHttpHeaders/viewport/all",
          "reset only supports geolocation/userAgent/extraHttpHeaders/viewport/all",
        );
      }
    }
  }
  return validateGeoAndHeaders(args);
}

export function summarizeEmulateArgs(args: Record<string, unknown>): string {
  const parts: string[] = [];
  if (args.colorScheme !== undefined) parts.push(`color=${String(args.colorScheme)}`);
  if (args.forcedColors !== undefined) parts.push(`forcedColors=${String(args.forcedColors)}`);
  if (args.prefersContrast !== undefined) parts.push(`contrast=${String(args.prefersContrast)}`);
  if (args.prefersReducedMotion !== undefined) {
    parts.push(`motion=${String(args.prefersReducedMotion)}`);
  }
  if (args.networkConditions !== undefined) parts.push(`net=${String(args.networkConditions)}`);
  if (args.cpuThrottlingRate !== undefined) parts.push(`cpu=${String(args.cpuThrottlingRate)}x`);
  if (args.geolocation !== undefined) {
    parts.push(args.geolocation === null ? "geo=clear" : "geo=set");
  }
  if (args.userAgent !== undefined) {
    parts.push(args.userAgent ? "ua=override" : "ua=clear");
  }
  if (args.extraHttpHeaders !== undefined) {
    const names = isPlainRecord(args.extraHttpHeaders)
      ? Object.keys(args.extraHttpHeaders)
      : [];
    parts.push(names.length > 0 ? `headers=[${names.join(",")}]` : "headers=clear");
  }
  if (args.viewport !== undefined) {
    parts.push(
      isPlainRecord(args.viewport)
        ? `vp=${String(args.viewport.width)}x${String(args.viewport.height)}`
        : "vp=clear",
    );
  }
  if (args.hasTouch !== undefined) parts.push(`touch=${String(args.hasTouch)}`);
  if (args.isLandscape !== undefined) parts.push(`landscape=${String(args.isLandscape)}`);
  if (Array.isArray(args.reset) && args.reset.length > 0) {
    parts.push(`reset=[${args.reset.map(String).join(",")}]`);
  }
  if (args.emulateFocus !== undefined) parts.push(`focus=${String(args.emulateFocus)}`);
  return parts.join(" ");
}

export interface EmulateToolHost {
  cdpSession: (ref: PageRef, page: Page) => Promise<CDPSession>;
  setPageViewport: (
    sessionId: string,
    ref: PageRef,
    page: Page,
    opts: { width: number; height: number; deviceScaleFactor?: number; mobile?: boolean },
  ) => Promise<void>;
  isBackgroundAgentPage: (sessionId: string, ref: PageRef, page: Page) => boolean;
  applyBuiltinBackgroundViewport: (sessionId: string, ref: PageRef, page: Page) => void;
  clearViewportOverride?: (sessionId: string, ref: PageRef, page: Page) => boolean | void | Promise<boolean | void>;
  pageId?: string;
  pageTitle?: string;
}

function buildMediaFeatures(state: EmulationState): Array<{ name: string; value: string }> {
  const features: Array<{ name: string; value: string }> = [];
  if (state.colorScheme) features.push({ name: "prefers-color-scheme", value: state.colorScheme });
  if (state.forcedColors) features.push({ name: "forced-colors", value: state.forcedColors });
  if (state.prefersContrast) features.push({ name: "prefers-contrast", value: state.prefersContrast });
  if (state.prefersReducedMotion) {
    features.push({ name: "prefers-reduced-motion", value: state.prefersReducedMotion });
  }
  return features;
}

export async function runEmulateTool(
  h: EmulateToolHost,
  sessionId: string,
  ref: PageRef,
  page: Page,
  args: Record<string, unknown>,
): Promise<PageToolResult> {
  const cdp = await h.cdpSession(ref, page);
  const state: EmulationState = (ref.emulation ??= {});
  const applied: string[] = [];
  const resetSet = new Set(Array.isArray(args.reset) ? args.reset.map(String) : []);
  const resetAll = resetSet.has("all");

  // 1) CSS Media Features（按属性增量合并，'auto' 或 reset:['all'] 清除对应项）
  let mediaDirty = false;
  if (args.colorScheme !== undefined) {
    if (args.colorScheme === "auto") delete state.colorScheme;
    else state.colorScheme = args.colorScheme as "dark" | "light";
    mediaDirty = true;
    applied.push(`colorScheme=${String(args.colorScheme)}`);
  } else if (resetAll && state.colorScheme !== undefined) {
    delete state.colorScheme;
    mediaDirty = true;
    applied.push("colorScheme=auto");
  }
  if (args.forcedColors !== undefined) {
    if (args.forcedColors === "auto") delete state.forcedColors;
    else state.forcedColors = args.forcedColors as "active" | "none";
    mediaDirty = true;
    applied.push(`forcedColors=${String(args.forcedColors)}`);
  } else if (resetAll && state.forcedColors !== undefined) {
    delete state.forcedColors;
    mediaDirty = true;
    applied.push("forcedColors=auto");
  }
  if (args.prefersContrast !== undefined) {
    if (args.prefersContrast === "auto") delete state.prefersContrast;
    else {
      state.prefersContrast = args.prefersContrast as
        | "more"
        | "less"
        | "custom"
        | "no-preference";
    }
    mediaDirty = true;
    applied.push(`prefersContrast=${String(args.prefersContrast)}`);
  } else if (resetAll && state.prefersContrast !== undefined) {
    delete state.prefersContrast;
    mediaDirty = true;
    applied.push("prefersContrast=auto");
  }
  if (args.prefersReducedMotion !== undefined) {
    if (args.prefersReducedMotion === "auto") delete state.prefersReducedMotion;
    else state.prefersReducedMotion = args.prefersReducedMotion as "reduce" | "no-preference";
    mediaDirty = true;
    applied.push(`prefersReducedMotion=${String(args.prefersReducedMotion)}`);
  } else if (resetAll && state.prefersReducedMotion !== undefined) {
    delete state.prefersReducedMotion;
    mediaDirty = true;
    applied.push("prefersReducedMotion=auto");
  }
  if (mediaDirty) {
    await cdp.send("Emulation.setEmulatedMedia", {
      features: buildMediaFeatures(state),
    });
  }

  // 2) Network Conditions
  if (args.networkConditions !== undefined || (resetAll && state.networkConditions !== undefined)) {
    const presetName =
      args.networkConditions !== undefined
        ? normalizeNetworkPreset(args.networkConditions)!
        : "No emulation";
    const preset = NETWORK_PRESETS[presetName];
    await cdp.send("Network.enable").catch(() => undefined);
    await cdp.send("Network.emulateNetworkConditions", preset);
    if (presetName === "No emulation") delete state.networkConditions;
    else state.networkConditions = presetName;
    applied.push(`networkConditions=${presetName}`);
  }

  // 3) CPU Throttling
  if (typeof args.cpuThrottlingRate === "number" || (resetAll && state.cpuThrottlingRate !== undefined)) {
    const rate = typeof args.cpuThrottlingRate === "number" ? args.cpuThrottlingRate : 1;
    await cdp.send("Emulation.setCPUThrottlingRate", { rate });
    if (rate === 1) delete state.cpuThrottlingRate;
    else state.cpuThrottlingRate = rate;
    applied.push(`cpuThrottlingRate=${rate}`);
  }

  // 4) Geolocation
  if (args.geolocation === null || (args.geolocation === undefined && (resetAll || resetSet.has("geolocation")))) {
    await cdp.send("Emulation.clearGeolocationOverride");
    delete state.geolocation;
    applied.push("geolocation=cleared");
  } else if (args.geolocation !== undefined) {
    const g = args.geolocation as { latitude: number; longitude: number; accuracy?: number };
    const geo = {
      latitude: g.latitude,
      longitude: g.longitude,
      accuracy: g.accuracy ?? 100,
    };
    await cdp.send("Emulation.setGeolocationOverride", geo);
    state.geolocation = geo;
    applied.push(`geolocation=(${geo.latitude}, ${geo.longitude})`);
  }

  // 5) User-Agent
  if (args.userAgent !== undefined || resetAll || resetSet.has("userAgent")) {
    const ua = typeof args.userAgent === "string" ? args.userAgent : "";
    await cdp.send("Emulation.setUserAgentOverride", { userAgent: ua });
    if (!ua) {
      delete state.userAgent;
      applied.push("userAgent=cleared");
    } else {
      state.userAgent = ua;
      applied.push("userAgent=overridden");
    }
  }

  // 6) Extra HTTP Headers（回执与日志仅记录 header 名，绝不回显/落盘 header 值）
  if (args.extraHttpHeaders !== undefined || resetAll || resetSet.has("extraHttpHeaders")) {
    const headers = isPlainRecord(args.extraHttpHeaders)
      ? (args.extraHttpHeaders as Record<string, string>)
      : {};
    await cdp.send("Network.enable").catch(() => undefined);
    await cdp.send("Network.setExtraHTTPHeaders", { headers });
    const names = Object.keys(headers);
    if (names.length === 0) {
      delete state.extraHttpHeaderNames;
      applied.push("extraHttpHeaders=cleared");
    } else {
      state.extraHttpHeaderNames = names;
      applied.push(`extraHttpHeaders=[${names.join(", ")}]`);
    }
  }

  // 7) Viewport / Touch / Landscape Orientation
  const vpRaw = args.viewport;
  const effectiveTouch =
    isPlainRecord(vpRaw) && typeof vpRaw.hasTouch === "boolean"
      ? vpRaw.hasTouch
      : typeof args.hasTouch === "boolean"
        ? args.hasTouch
        : resetAll && state.hasTouch !== undefined
          ? false
          : undefined;
  const effectiveLandscape =
    isPlainRecord(vpRaw) && typeof vpRaw.isLandscape === "boolean"
      ? vpRaw.isLandscape
      : typeof args.isLandscape === "boolean"
        ? args.isLandscape
        : undefined;

  if (vpRaw === null || (vpRaw === undefined && (resetAll || resetSet.has("viewport")))) {
    setPinnedPageViewport(ref, page, undefined);
    delete state.isLandscape;
    const handled = await h.clearViewportOverride?.(sessionId, ref, page);
    if (h.isBackgroundAgentPage(sessionId, ref, page)) {
      // 内置后台 0×0 标签页清除手动视口后必须恢复后台虚拟视口，避免回退成 0×0 假黑屏。
      h.applyBuiltinBackgroundViewport(sessionId, ref, page);
    } else if (handled !== true) {
      await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => undefined);
    }
    applied.push("viewport=cleared");
  } else if (isPlainRecord(vpRaw)) {
    const vpOpts = {
      width: vpRaw.width as number,
      height: vpRaw.height as number,
      ...(typeof vpRaw.deviceScaleFactor === "number"
        ? { deviceScaleFactor: vpRaw.deviceScaleFactor }
        : {}),
      ...(typeof vpRaw.mobile === "boolean" ? { mobile: vpRaw.mobile } : {}),
    };
    delete state.isLandscape;
    await h.setPageViewport(sessionId, ref, page, vpOpts);
    setPinnedPageViewport(ref, page, vpOpts);
    applied.push(`viewport=${vpOpts.width}x${vpOpts.height}`);
  }

  if (effectiveTouch !== undefined) {
    await cdp.send("Emulation.setTouchEmulationEnabled", {
      enabled: effectiveTouch,
      maxTouchPoints: effectiveTouch ? 5 : 1,
    });
    if (!effectiveTouch && resetAll && args.hasTouch === undefined && !isPlainRecord(vpRaw)) {
      delete state.hasTouch;
    } else {
      state.hasTouch = effectiveTouch;
    }
    applied.push(`hasTouch=${effectiveTouch}`);
  }

  if (effectiveLandscape !== undefined) {
    const orientation = effectiveLandscape
      ? ({ type: "landscapePrimary", angle: 90 } as const)
      : ({ type: "portraitPrimary", angle: 0 } as const);
    const vpSize = page.viewportSize?.();
    const pinnedVp = getPinnedPageViewport(ref, page);
    const size =
      (vpSize && vpSize.width > 0 && vpSize.height > 0 ? vpSize : undefined) ??
      pinnedVp ??
      (h.isBackgroundAgentPage(sessionId, ref, page) ? WEB_AGENT_DEFAULT_VIEWPORT : undefined);
    if (size && size.width > 0 && size.height > 0) {
      const ok = await cdp
        .send("Emulation.setDeviceMetricsOverride", {
          width: size.width,
          height: size.height,
          deviceScaleFactor: pinnedVp?.deviceScaleFactor ?? 1,
          mobile: pinnedVp?.mobile ?? false,
          screenOrientation: orientation,
        })
        .then(() => true)
        .catch(() => false);
      if (ok) {
        state.isLandscape = effectiveLandscape;
        applied.push(`isLandscape=${effectiveLandscape}`);
      }
    }
    if (applied.length === 0) {
      return textResult(
        L("当前页视口尺寸未知，无法单独应用 isLandscape", "Current page viewport size is unknown; cannot apply isLandscape alone"),
        true,
      );
    }
  }

  if (typeof args.emulateFocus === "boolean") {
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: args.emulateFocus });
    if (args.emulateFocus) state.emulateFocus = true;
    else delete state.emulateFocus;
    applied.push(`emulateFocus=${args.emulateFocus}`);
  } else if (resetAll && state.emulateFocus !== undefined) {
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: false });
    delete state.emulateFocus;
    applied.push("emulateFocus=false");
  }

  const targetTag =
    h.pageId !== undefined || h.pageTitle !== undefined
      ? formatPageTargetTag(page, h.pageId, h.pageTitle)
      : "";
  return textResult(
    L(`已应用仿真设置：${applied.join("、")}`, `Applied emulation settings: ${applied.join(", ")}`) +
      targetTag,
  );
}
