/**
 * browserAutoPolicy —— 浏览器 A + B 全自动免批纯策略叶子（L0）。
 *
 * 硬约束（由 scripts/browser-arch-guard.mjs B2 守卫）：
 * - 零 electron / playwright-core / fs / L3 handler 依赖（含传递依赖）；
 * - A（设置级持久化 `browserUse.automationLevel`）：仅在 `permissionMode === "yolo" && !planMode`
 *   生效；白名单采用精确 `scheme + host + effectivePort` 匹配（支持显式 `:port` 通配 `http://localhost:*`
 *   与 DNS 标签边界 `https://*.internal[:port|*]`），绝不复用 hostname-only 的 `navWhitelist`；
 * - B（会话级临时 `allow_session_all`）：键 `${sessionId}|browser:write`，仅纯内存且免 FIFO 淘汰；
 * - 不可关闭硬底线（A/B 均不得绕过）：`planMode`、`forcedApproval`（覆写文件 / 存储值 / 堆快照 / 高危 mock）、
 *   `tainted` / `cs-secret://` 租约、`fsGuard deny`、路径越界与符号链接逃逸、用户日常标签页保护。
 */

import {
  BROWSER_LOCAL_DEV_WHITELIST_PRESET,
  type BrowserAutomationLevel,
  type BrowserUseSettings,
  type PermissionMode,
} from "@shared/types";

import { concreteHttpOriginOf } from "./scopedGrant";

export { BROWSER_LOCAL_DEV_WHITELIST_PRESET, type BrowserAutomationLevel };
export const BROWSER_AUTOMATION_LEVELS = ["off", "whitelist", "all"] as const;

export const BROWSER_ALL_WRITE_SUFFIX = "|browser:write";

/** 会话级 `allow_session_all` 置顶记忆键（与 `computer:write` 隔离，带 `${sessionId}|` 前缀随会话清理）。 */
export function browserAllWriteGrantKey(sessionId: string): string | undefined {
  if (!sessionId) return undefined;
  return `${sessionId}${BROWSER_ALL_WRITE_SUFFIX}`;
}

function defaultPortForProtocol(protocol: string): string {
  return protocol === "https:" ? "443" : "80";
}

function parseOriginParts(raw: string): { scheme: string; host: string; port: string } | undefined {
  const origin = concreteHttpOriginOf(raw);
  if (!origin) return undefined;
  try {
    const parsed = new URL(origin);
    return {
      scheme: parsed.protocol,
      host: parsed.hostname.toLowerCase(),
      port: parsed.port || defaultPortForProtocol(parsed.protocol),
    };
  } catch {
    return undefined;
  }
}

function parsePatternParts(
  rawPattern: string,
): { scheme: string; hostPattern: string; portPattern: string } | undefined {
  const trimmed = rawPattern.trim().toLowerCase();
  if (!trimmed) return undefined;
  const schemeMatch = /^(https?):\/\/([^/?#]+)$/.exec(trimmed);
  if (!schemeMatch) return undefined;
  const scheme = `${schemeMatch[1]}:`;
  const authority = schemeMatch[2]!;
  let hostPattern: string;
  let portPattern: string;
  if (authority.startsWith("[")) {
    const closeIdx = authority.indexOf("]");
    if (closeIdx <= 1) return undefined;
    hostPattern = authority.slice(0, closeIdx + 1);
    const rest = authority.slice(closeIdx + 1);
    if (!rest) {
      portPattern = defaultPortForProtocol(scheme);
    } else if (rest === ":*") {
      portPattern = "*";
    } else if (/^:\d{1,5}$/.test(rest)) {
      portPattern = rest.slice(1);
    } else {
      return undefined;
    }
  } else {
    const colonIdx = authority.indexOf(":");
    if (colonIdx === -1) {
      hostPattern = authority;
      portPattern = defaultPortForProtocol(scheme);
    } else if (authority.indexOf(":", colonIdx + 1) !== -1) {
      // 未加方括号的裸 IPv6 地址（如 ::1）一律拒绝，防畸形匹配。
      return undefined;
    } else {
      hostPattern = authority.slice(0, colonIdx);
      const portRaw = authority.slice(colonIdx + 1);
      if (portRaw === "*") portPattern = "*";
      else if (/^\d{1,5}$/.test(portRaw)) portPattern = portRaw;
      else return undefined;
    }
  }
  if (!hostPattern || hostPattern === "*" || hostPattern.includes("*.") && !/^\*\.[a-z0-9.-]+$/.test(hostPattern)) {
    return undefined;
  }
  if (portPattern !== "*") {
    const n = Number(portPattern);
    if (!Number.isInteger(n) || n < 1 || n > 65535) return undefined;
  }
  return { scheme, hostPattern, portPattern };
}

/** 严格精确源站白名单匹配（协议 + 主机/DNS 子域边界 + 有效端口或显式 `:*`）。 */
export function originMatchesAutoWhitelist(
  rawOrigin: string | undefined,
  whitelist: readonly string[] | undefined,
): boolean {
  if (!rawOrigin || !whitelist?.length) return false;
  const target = parseOriginParts(rawOrigin);
  if (!target) return false;
  for (const rawEntry of whitelist) {
    if (typeof rawEntry !== "string") continue;
    const pat = parsePatternParts(rawEntry);
    if (!pat) continue;
    if (pat.scheme !== target.scheme) continue;
    if (pat.portPattern !== "*" && pat.portPattern !== target.port) continue;
    if (pat.hostPattern.startsWith("*.")) {
      const suffix = pat.hostPattern.slice(1); // 保留前导 `.`，强制 DNS 标签边界
      if (target.host.endsWith(suffix) && target.host.length > suffix.length) return true;
    } else if (target.host === pat.hostPattern) {
      return true;
    }
  }
  return false;
}

/** A（设置级全自动）是否满足启用前置条件（严格仅限 yolo 且非 planMode）。 */
export function isBrowserAutomationActive(
  browserUse: Pick<BrowserUseSettings, "automationLevel"> | undefined,
  mode: PermissionMode | undefined,
  planMode: boolean | undefined,
): boolean {
  if (planMode === true || mode !== "yolo") return false;
  const level = browserUse?.automationLevel ?? "off";
  return level === "whitelist" || level === "all";
}

/** 判断 A 是否覆盖给定目标源站（`"all"` 在 yolo && !plan 下全覆盖；`"whitelist"` 须精确命中源站）。 */
export function doesAutomationCoverOrigin(
  browserUse: Pick<BrowserUseSettings, "automationLevel" | "automationWhitelist"> | undefined,
  mode: PermissionMode | undefined,
  planMode: boolean | undefined,
  targetOrigin: string | undefined,
): boolean {
  if (!isBrowserAutomationActive(browserUse, mode, planMode)) return false;
  if (browserUse?.automationLevel === "all") return true;
  return originMatchesAutoWhitelist(targetOrigin, browserUse?.automationWhitelist);
}

/** 判断本审批卡是否允许提供并签发 B（`allow_session_all`）：硬底线 / 强制逐次 / tainted / planMode 一律禁发。 */
export function canAllowSessionAllForBrowserRequest(input: {
  forcedApproval: boolean;
  tainted: boolean;
  planMode: boolean;
}): boolean {
  return !input.forcedApproval && !input.tainted && !input.planMode;
}
