/**
 * scopedGrant —— 浏览器受限「本会话按源站允许」纯策略叶子（L0）。
 *
 * 硬约束（由 scripts/browser-arch-guard.mjs B2 守卫）：
 * - 零 electron / playwright-core / fs / L3 handler 依赖（含传递依赖）；
 * - 覆盖三类从「恒逐次审批」收敛到「按精确 http(s) origin 的本会话允许」的高频操作：
 *   1. `fill` / `fill_form` / `press_key` 敏感字段（`|sensitive:<origin>`，隔离于 `tool:fill`）；
 *   2. `downloads({ action: "read" })`（`|inspect:downloads_read:<downloadOrigin>`，绑定真实下载来源域）；
 *   3. `click(repeat > 1)`（`|write:click_repeat:<origin>`，隔离于 `tool:click`）。
 * - 任意不透明源（about:blank / data: / file: / null）、tainted / secret 租约、
 *   跨源 iframe（activeElement === "unknown"）或混含移焦+编辑多键序列一律返回 undefined（退回逐次审批）。
 */

import { L } from "../i18n";
import { isMixedFocusAndMutateKeySequence, parseKeySequence } from "./keyAlias";
import type { BrowserToolDef } from "./toolDefs";

export const SENSITIVE_ORIGIN_MARKER = "|sensitive:";
export const DOWNLOADS_READ_ORIGIN_MARKER = "|inspect:downloads_read:";
export const CLICK_REPEAT_ORIGIN_MARKER = "|write:click_repeat:";

/** 提取精确小写 `http:`/`https:` origin（含端口）；非 HTTP(S) 或 `"null"` 一律返回 undefined。 */
export function concreteHttpOriginOf(rawUrl: unknown): string | undefined {
  if (typeof rawUrl !== "string") return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (!parsed.origin || parsed.origin === "null") return undefined;
    return parsed.origin.toLowerCase();
  } catch {
    return undefined;
  }
}

export function isDownloadsReadCall(
  def: Pick<BrowserToolDef, "name">,
  args: Record<string, unknown>,
): boolean {
  return def.name === "downloads" && args.action === "read";
}

export function isRepeatedClickCall(
  def: Pick<BrowserToolDef, "name">,
  args: Record<string, unknown>,
): boolean {
  return def.name === "click" && typeof args.repeat === "number" && args.repeat > 1;
}

export function sensitiveOriginGrantKey(
  sessionId: string,
  origin: string | undefined,
): string | undefined {
  if (!sessionId || !origin) return undefined;
  return `${sessionId}${SENSITIVE_ORIGIN_MARKER}${origin}`;
}

export function downloadsReadOriginGrantKey(
  sessionId: string,
  origin: string | undefined,
): string | undefined {
  if (!sessionId || !origin) return undefined;
  return `${sessionId}${DOWNLOADS_READ_ORIGIN_MARKER}${origin}`;
}

export function repeatedClickOriginGrantKey(
  sessionId: string,
  origin: string | undefined,
): string | undefined {
  if (!sessionId || !origin) return undefined;
  return `${sessionId}${CLICK_REPEAT_ORIGIN_MARKER}${origin}`;
}

function extractVerifiedOriginAfterMarker(
  memKey: string | undefined,
  marker: string,
): string | undefined {
  if (!memKey) return undefined;
  const idx = memKey.indexOf(marker);
  if (idx <= 0) return undefined;
  return concreteHttpOriginOf(memKey.slice(idx + marker.length));
}

/** 根据结构化 def/args + 精确 origin 校验的 memKey 生成受限「本会话允许」按钮文案（绝不嗅探自由目录名）。 */
export function resolveScopedOptionLabel(
  def: Pick<BrowserToolDef, "name">,
  args: Record<string, unknown>,
  memKey: string | undefined,
): string | undefined {
  if (def.name === "fill" || def.name === "fill_form" || def.name === "press_key") {
    const origin = extractVerifiedOriginAfterMarker(memKey, SENSITIVE_ORIGIN_MARKER);
    if (!origin) return undefined;
    return L(
      `本会话允许在 ${origin} 输入敏感字段`,
      `Allow sensitive input on ${origin} for session`,
    );
  }
  if (isDownloadsReadCall(def, args)) {
    const origin = extractVerifiedOriginAfterMarker(memKey, DOWNLOADS_READ_ORIGIN_MARKER);
    if (!origin) return undefined;
    return L(
      `本会话允许读取 ${origin} 的下载内容（≤8KB 脱敏）`,
      `Allow reading downloaded text from ${origin} for session (<=8KB redacted)`,
    );
  }
  if (isRepeatedClickCall(def, args)) {
    const origin = extractVerifiedOriginAfterMarker(memKey, CLICK_REPEAT_ORIGIN_MARKER);
    if (!origin) return undefined;
    return L(
      `本会话允许在 ${origin} 连续重复点击`,
      `Allow repeated clicks on ${origin} for session`,
    );
  }
  return undefined;
}

/** `press_key` 若混含移焦+编辑键，禁发按域敏感记忆键（防起点非敏感、Tab 后落入跨源密码框绕过）。 */
export function isPressKeyEligibleForSensitiveSessionGrant(args: Record<string, unknown>): boolean {
  const rawKeys = typeof args.keys === "string" ? args.keys : "";
  if (!rawKeys) return false;
  const parsed = parseKeySequence(rawKeys);
  return parsed.ok && !isMixedFocusAndMutateKeySequence(parsed.keys);
}

export function shouldPinTargetBeforeApproval(
  tier: BrowserToolDef["tier"],
  toolName: string,
): boolean {
  return (
    tier !== "inspect" &&
    toolName !== "new_page" &&
    toolName !== "list_pages" &&
    toolName !== "get_capabilities" &&
    toolName !== "set_mock_enabled" &&
    toolName !== "clear_mocks"
  );
}

/**
 * 统一判定审批请求是否可免弹直通：
 * - `planMode` 恒禁止免弹直通；
 * - `sensitive` 不吃 `auto`/`yolo`/`devtoolsBypass`/`tool:fill`，仅吃专属 `|sensitive:<origin>` 记忆，
 *   或显式非 tainted 的 `allRemembered`（B）/ `automationBypass`（A）；
 * - `forcedApproval`（覆写文件 / 存储值 / 堆快照 / 高危 mock）恒禁止被 `allRemembered` 或 `automationBypass` 绕过。
 */
export function canBypassBrowserApproval(input: {
  devtoolsBypass: boolean;
  certAlreadyTrusted: boolean;
  forcedApproval: boolean;
  autoMode: boolean;
  requiresOriginGrant: boolean;
  certTrustCall: boolean;
  remembered: boolean;
  sensitive: boolean;
  planMode?: boolean;
  tainted?: boolean;
  allRemembered?: boolean;
  automationBypass?: boolean;
}): boolean {
  if (input.planMode === true || input.tainted === true) return false;
  if (input.sensitive) {
    return (
      !input.forcedApproval &&
      Boolean(input.remembered || input.allRemembered || input.automationBypass)
    );
  }
  return (
    input.devtoolsBypass ||
    input.certAlreadyTrusted ||
    (!input.forcedApproval &&
      ((input.autoMode && !input.requiresOriginGrant && !input.certTrustCall) ||
        input.remembered ||
        (!input.certTrustCall && (Boolean(input.allRemembered) || Boolean(input.automationBypass)))))
  );
}
