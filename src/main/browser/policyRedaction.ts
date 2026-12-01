/**
 * browser use 数据出口脱敏与敏感字段识别 —— 纯函数、无 electron/playwright 依赖。
 *
 * 从 policy.ts 拆出：负责敏感目标识别（password/支付控件）、localStorage 敏感键名/掩码、
 * 请求/响应头脱敏、错误摘要脱敏与 postData 结构化+行内兜底脱敏。
 */

import { maskSensitiveInlineText } from "@shared/sensitiveText";
import { truncateMain } from "../i18n";
import { redactTextUrls } from "../util/urlRedact";
import { BUDGET } from "./budget";

const SENSITIVE_RE =
  /pass(word)?|pwd|cvv|cvc|cc[-_]|credit|card|pay(ment)?|alipay|wechat|银行|支付|密码/i;

/** type 目标是否 password/支付类字段（审批卡片高亮警示用）。
 *  输入为目标元素的属性快照（type/name/id/autocomplete/aria-label/placeholder）。 */
export function isSensitiveTarget(
  attrs: Record<string, string | null | undefined>,
): boolean {
  if ((attrs.type ?? "").toLowerCase() === "password") return true;
  return ["name", "id", "autocomplete", "aria-label", "placeholder"].some((k) =>
    SENSITIVE_RE.test(attrs[k] ?? ""),
  );
}

/** localStorage 敏感键名（扩展版）：命中即自动掩码，作为 key-first 梯度的二级兜底。 */
const SENSITIVE_KEY_RE =
  /token|auth|secret|session|key|password|passwd|pwd|credential|cookie|jwt|api[_-]?key|access[_-]?token|refresh[_-]?token|card|cc[-_]|cvv|cvc|iban|account|pay(ment)?/i;

export function isSensitiveStorageKey(key: string): boolean {
  return SENSITIVE_KEY_RE.test(key);
}

/** 敏感头名的**段**判据（按 `-` / `_` 切段后任一段命中）：
 *  `Authorization` / `Cookie` / `Set-Cookie` / `X-Api-Key` / `Proxy-Authorization` /
 *  `X-Auth-Token` / `X-CSRF-Token` / `X-Amz-Security-Token` / `X-Goog-Api-Key` …
 *
 *  ⚠ 只收「整段」形态：`Accept` / `Content-Type` / `Referer` / `X-Request-Id` 这些
 *  普通头里没有任何一段命中，因此不会被误伤。 */
const SENSITIVE_HEADER_SEGMENTS = new Set([
  "authorization",
  "auth",
  "cookie",
  "cookies",
  "token",
  "secret",
  "session",
  "key",
  "apikey",
  "password",
  "passwd",
  "pwd",
  "credential",
  "jwt",
  "csrf",
  "xsrf",
  "signature",
]);

/** 粘连形态兜底（`SetCookie` / `XApiKey` / `AuthToken` 这类没有分隔符的头名）。 */
const SENSITIVE_HEADER_SUBSTR_RE =
  /authorization|cookie|token|secret|credential|password|passwd|api[-_]?key|apikey|session[-_]?id|csrf|xsrf|jwt/i;

/** 名字里带敏感词但**不是凭据**的标准头：CORS 的 allow-credentials 只是布尔开关，
 *  整值打码会把普通响应头误伤成 `***`（信噪比下降且与真实脱敏混淆）。 */
const NON_SECRET_HEADER_NAMES = new Set(["access-control-allow-credentials"]);

/** 头名是否属于「值恒为凭据」的敏感头（get_network 出口打码判据）。 */
export function isSensitiveHeaderName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (NON_SECRET_HEADER_NAMES.has(lower)) return false;
  const segments = lower.split(/[^a-z0-9]+/).filter(Boolean);
  if (segments.some((s) => SENSITIVE_HEADER_SEGMENTS.has(s))) return true;
  return SENSITIVE_HEADER_SUBSTR_RE.test(lower);
}

/** 请求/响应头脱敏（get_network 出口的单一真源）：
 *  - 敏感头名**整值**打码（Authorization / Cookie / Set-Cookie / X-Api-Key /
 *    Proxy-Authorization / X-Auth-Token / X-CSRF-Token …）；
 *  - 其余头的值仍过一遍行内密钥掩码 + URL 敏感 query 脱敏 —— 凭据经常藏在
 *    自定义头（`X-Note: Authorization: Bearer …`）或 Referer 的 query 里，
 *    只按头名白名单会整条漏出；
 *  - 普通值（`application/json`、通配 `Accept`、`req-1`）原样保留，不误伤。 */
export function redactHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers ?? {})) {
    out[k] = isSensitiveHeaderName(k)
      ? "***"
      : typeof v === "string"
        ? redactTextUrls(maskSensitiveInlineText(v), "full")
        : "***";
  }
  return out;
}

/** 错误摘要出口：先做行内敏感掩码，再剥 URL query/hash，最后堆栈截断。 */
export function redactErrorEntry(
  text: string,
  max = BUDGET.errorEntryMaxChars,
): string {
  return truncateMain(redactTextUrls(maskSensitiveInlineText(text), "error"), max);
}

/** localStorage value 自动掩码：保留长度 + 首四位（key-first 梯度的二级兜底）。 */
export function maskSensitiveStorageValue(key: string, value: string): string {
  if (!isSensitiveStorageKey(key)) return value;
  if (!value) return value;
  const prefix = value.slice(0, 4);
  return `${prefix}${"*".repeat(Math.max(0, value.length - prefix.length))}`;
}

/** urlencoded/JSON 常见敏感键值打码 + 行内凭据兜底（get_network postData 的脱敏）。 */
export function redactPostDataLike(
  text: string | undefined,
): string | undefined {
  if (typeof text !== "string" || !text) return text;
  return redactTextUrls(
    maskSensitiveInlineText(redactStructuredPostData(text) ?? text),
    "full",
  );
}

/** postData 结构化分支：按键名打码（识别不出结构返回 undefined，交给行内兜底）。 */
function redactStructuredPostData(text: string): string | undefined {
  const mask = (key: string, value: unknown): string =>
    isSensitiveStorageKey(key) ? "***" : String(value);
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object") {
      const walk = (v: unknown): unknown => {
        if (Array.isArray(v)) return v.map(walk);
        if (v && typeof v === "object") {
          const out: Record<string, unknown> = {};
          for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
            out[k] =
              (typeof val === "string" ||
                typeof val === "number" ||
                typeof val === "boolean") &&
              isSensitiveStorageKey(k)
                ? mask(k, val)
                : walk(val);
          }
          return out;
        }
        return v;
      };
      return JSON.stringify(walk(parsed));
    }
  } catch {
    /* 非 JSON 走 urlencoded */
  }
  if (/\s/.test(text) || /^\s*[\[{]/.test(text) || !text.includes("=")) return undefined;
  try {
    const params = new URLSearchParams(text);
    let changed = false;
    for (const key of [...params.keys()]) {
      if (/["'{}:]/.test(key)) return undefined;
      const v = params.get(key) ?? "";
      if (isSensitiveStorageKey(key)) {
        params.set(key, mask(key, v));
        changed = true;
      }
    }
    if (changed) return params.toString();
  } catch {
    /* 原样返回 */
  }
  return undefined;
}
