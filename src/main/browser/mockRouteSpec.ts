import type { Page, Route } from "playwright-core";

import { pathBaseName } from "@shared/remote";
import { maskSensitiveInlineText } from "@shared/sensitiveText";
import { cutText } from "@shared/text";
import { redactTextUrls, redactUrlForTool } from "../util/urlRedact";
import { L } from "../i18n";
import {
  firstValidationError,
  optionalBooleanArg,
  optionalFiniteRangeArg,
  optionalIntRangeArg,
} from "./argValidation";
import {
  MOCK_UNMATCHED_POLICIES,
  type MockUnmatchedPolicy,
} from "./mockSafety";
import {
  extractContinueHeaderNames,
  formatContinueHeadersDisclosure,
  hasContinueHeadersArg,
  MOCK_CONFLICT_POLICIES,
  parseContinueHeaders,
  validateJsonBodyIfApplicable,
  validateJsonBufferIfApplicable,
  type MockConflictPolicy,
} from "./mockContinueHeaders";

export const MOCK_ROUTE_LIMITS = {
  bodyMaxBytes: 1024 * 1024,
  sessionBodyMaxBytes: 8 * 1024 * 1024,
  holdMaxPending: 32,
  holdTimeoutMs: 30_000,
  delayMaxMs: 30_000,
  maxPerSession: 50,
  sequenceMaxLength: 10,
  batchMaxLength: 20,
  timesMax: 1_000,
  hitHistoryMax: 200,
  headerMaxCount: 20,
  headerValueMaxChars: 4_096,
  headerTotalMaxChars: 8_192,
  urlPatternMaxChars: 2_048,
  /** pattern 被 `*` 切出的非空字面量段上限：匹配成本 O(段数 × URL 长度) 的硬上界。 */
  patternSegmentMax: 32,
  requestBodyMaxChars: 4_096,
  ruleIdMaxChars: 64,
  /** fetchReal 真实响应上限（content-length 超限直接拒，避免主进程按体积驻留内存）。 */
  fetchRealMaxBytes: 8 * 1024 * 1024,
  fetchRealTimeoutMs: 10_000,
  routeInstallTimeoutMs: 5_000,
  unrouteTimeoutMs: 2_000,
  /** 清理前排空在途 handler 的等待上限（避免「fetch 已发 + 原请求被放行」双发真实请求）。 */
  drainTimeoutMs: 2_000,
} as const;

export const MOCK_ABORT_REASONS = [
  "aborted",
  "accessdenied",
  "addressunreachable",
  "blockedbyclient",
  "blockedbyresponse",
  "connectionaborted",
  "connectionclosed",
  "connectionfailed",
  "connectionrefused",
  "connectionreset",
  "internetdisconnected",
  "namenotresolved",
  "timedout",
  "failed",
] as const;

/** HTTP 方法白名单（policy 的 schema enum 与解析共用这一份，契约：单一真源）。 */
export const MOCK_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;
const MOCK_METHOD_SET: ReadonlySet<string> = new Set(MOCK_METHODS);

export type MockAbortReason = (typeof MOCK_ABORT_REASONS)[number];
export type MockToolName = "mock_route" | "list_mocks" | "clear_mocks" | "set_mock_enabled";

export interface MockResponseStep {
  statusCode?: number;
  headers: Record<string, string>;
  body?: string;
  bodyBase64?: string;
  bodyPath?: string;
  delayMs: number;
  hold?: boolean;
  fail?: MockAbortReason;
}

export interface MockRequestMatch {
  method?: string;
  headers: Record<string, string>;
  body?: string;
  bodyContains?: string;
  resourceType?: string;
}

export interface MockRouteConfig {
  match: MockRequestMatch;
  steps: MockResponseStep[];
  times?: number;
  fetchReal: boolean;
  priority?: number;
  continueHeaders?: Record<string, string>;
}

export interface MockRouteEntry {
  id: string;
  page: Page;
  pageId?: string;
  scope?: "page" | "session";
  /** 全会话共享单调递增注册序号（来自 SessionBucket.mockRegistry，守确定性 LIFO 排序）。 */
  createdSeq?: number;
  urlPattern: string;
  /** URL 判定（唯一真源：Playwright 侧 dispatcher 只做「全匹配」谓词，判定都在这里）。 */
  matcher: (url: URL) => boolean;
  config: MockRouteConfig;
  active: boolean;
  enabled: boolean;
  hitCount: number;
  lastHitAt?: number;
  sequenceIndex: number;
  remainingTimes?: number;
  hitWaiters?: Set<(reason: "hit" | "disabled" | "closed" | "replaced") => void>;
  pendingHolds?: Set<(deliverMock: boolean) => void>;
  bodyBytes?: number;
}

export interface MockRequestHit {
  ruleId: string;
  pageId?: string;
  method: string;
  url: string;
  ts: number;
  hitCount: number;
  stepIndex: number;
}

/** 每页一个 dispatcher：一条 route + 活规则数组（见 docs 注释与 spec §2）。 */
export interface MockPageRuntime {
  target: (url: URL) => boolean;
  handler: (route: Route) => Promise<void>;
  inFlight: number;
}

export interface ParsedMockRoute {
  ruleId?: string;
  pageId?: string;
  scope: "page" | "session";
  waitForHit: boolean;
  timeoutMs?: number;
  unmatchedPolicy?: MockUnmatchedPolicy;
  conflictPolicy?: MockConflictPolicy;
  policyOnly?: boolean;
  urlPattern: string;
  matcher: (url: URL) => boolean;
  config: MockRouteConfig;
}

export interface MockRequestLike {
  method: string;
  headers: Record<string, string>;
  postData: string;
  resourceType: string;
}

type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };
type HeaderResult = ParseResult<Record<string, string>>;
type StepResult = ParseResult<MockResponseStep>;

export function isMockToolName(name: string): name is MockToolName {
  return name === "mock_route" || name === "list_mocks" || name === "clear_mocks" || name === "set_mock_enabled";
}

function redactMockQueryKeySensitive(key: string): boolean {
  try {
    const decoded = decodeURIComponent(key);
    return redactUrlForTool(`http://pattern.invalid/?${encodeURIComponent(decoded)}=PROBE`).includes("=***");
  } catch {
    return redactUrlForTool(`http://pattern.invalid/?${encodeURIComponent(key)}=PROBE`).includes("=***");
  }
}

export function formatMockPattern(pattern: string, maxChars = 160): string {
  const trimmed = pattern.trim();
  let redacted: string | undefined;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      // eslint-disable-next-line no-new
      new URL(trimmed);
      redacted = redactUrlForTool(pattern);
    } catch {
      redacted = undefined;
    }
  }
  if (redacted === undefined) {
    const clean = pattern.replace(/[\u0000-\u001f\u007f]/g, "");
    const hashIdx = clean.indexOf("#");
    const noHash = hashIdx >= 0 ? clean.slice(0, hashIdx) : clean;
    const qIdx = noHash.indexOf("?");
    const rawPath = qIdx >= 0 ? noHash.slice(0, qIdx) : noHash;
    const safePath = rawPath.replace(/^((?:https?:)?\/\/|\*:\/\/)[^/@]+@/, "$1");
    if (qIdx >= 0) {
      const qs = noHash.slice(qIdx + 1);
      const maskedQs = qs
        .split("&")
        .map((part) => {
          if (!part) return part;
          const eq = part.indexOf("=");
          const k = eq >= 0 ? part.slice(0, eq) : part;
          if (k && redactMockQueryKeySensitive(k)) {
            return `${k}=***`;
          }
          return part;
        })
        .join("&");
      redacted = `${safePath}?${maskedQs}`;
    } else {
      redacted = safePath;
    }
  }
  const text = redactTextUrls(maskSensitiveInlineText(redacted), "full");
  // 截断必须留痕：上限 2048 的 pattern 只露前 160 字符却无省略号时，审批面与
  // list_mocks 都会让调用方以为这就是完整规则（静默失真）。
  return text.length > maxChars ? `${cutText(text, maxChars)}…` : text;
}

/** 规则是否在任一响应步骤里写入 `Set-Cookie`（单步或 sequence 步）。 */
export function mockRouteSetsCookieHeader(args: Record<string, unknown>): boolean {
  if (Array.isArray(args.batch)) {
    return args.batch.some((entry) => !!entry && typeof entry === "object" && !Array.isArray(entry) && mockRouteSetsCookieHeader(entry as Record<string, unknown>));
  }
  const steps = Array.isArray(args.sequence) ? args.sequence : [args];
  return steps.some((step) => {
    if (!step || typeof step !== "object" || Array.isArray(step)) return false;
    const headers = (step as Record<string, unknown>).headers;
    if (!headers || typeof headers !== "object" || Array.isArray(headers)) return false;
    return Object.keys(headers).some((key) => key.toLowerCase() === "set-cookie");
  });
}

/** 递归提取单条、sequence 或 batch 中的全部 `bodyPath` 文件 basename（绝不回显完整绝对路径）。 */
export function extractMockBodyPathBasenames(args: Record<string, unknown>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const collect = (node: unknown): void => {
    if (!node || typeof node !== "object" || Array.isArray(node)) return;
    const obj = node as Record<string, unknown>;
    if (typeof obj.bodyPath === "string" && obj.bodyPath.trim()) {
      const base = pathBaseName(obj.bodyPath.trim()) || "(file)";
      if (!seen.has(base)) {
        seen.add(base);
        out.push(base);
      }
    }
    if (Array.isArray(obj.sequence)) {
      for (const step of obj.sequence) collect(step);
    }
    if (Array.isArray(obj.batch)) {
      for (const entry of obj.batch) collect(entry);
    }
  };
  collect(args);
  return out;
}

/** 规则是否在顶层、sequence 或 batch 任意步骤中包含 `bodyPath`（本地文件内容外发给页面）。 */
export function mockRouteHasBodyPath(args: Record<string, unknown>): boolean {
  return extractMockBodyPathBasenames(args).length > 0;
}

/**
 * `mock_route` 中**任何档位都必须逐次审批**的子能力（默认档本就审批，此判定
 * 只影响免审批档 auto/yolo 是否直通）：
 *
 * - `fetchReal`：Playwright 的 `route.fetch()` 由主进程按浏览器 Cookie 重放真实
 *   请求（Node http/https，不受 CORS/SameSite/第三方 Cookie 限制），
 *   `route.fulfill()` 又会自动补 `access-control-allow-origin` +
 *   `access-control-allow-credentials`（coreBundle 13395-13409），于是页面 JS
 *   能读到**跨域真实响应** —— 这是 `evaluate_script` / `navigate_page` 不可达的
 *   数据外带路径（含 HttpOnly / SameSite=Strict 凭据）。
 * - `set-cookie` 响应头：`fulfill` 可直接写入 HttpOnly 与同站兄弟域 Cookie，
 *   `document.cookie` 做不到（会话污染 / session fixation）。
 * - `continueHeaders`：向真实后端转发请求并注入请求头。
 * - `bodyPath`（顶层 / `sequence` / `batch`）：读取本地文件并作为响应正文交给页面，
 *   在 `auto`/`yolo` 下同样必须逐次审批，防止免审批将工作区/下载文件内容外发给页面。
 */
export function mockRouteRequiresApprovalAnyTier(args: Record<string, unknown>): boolean {
  const batchFetchReal = Array.isArray(args.batch) && args.batch.some((entry) => !!entry && typeof entry === "object" && !Array.isArray(entry) && (entry as Record<string, unknown>).fetchReal === true);
  return (
    args.fetchReal === true ||
    batchFetchReal ||
    mockRouteSetsCookieHeader(args) ||
    hasContinueHeadersArg(args) ||
    mockRouteHasBodyPath(args)
  );
}

type MatchTarget = "pathname" | "pathQuery" | "href" | "originPath";

interface CompiledPattern {
  target: MatchTarget;
  test: (text: string) => boolean;
}

/** 不同 pattern 形态对应的比较基准（spec §1.1；请求 URL 不带 fragment）。 */
function targetText(url: URL, target: MatchTarget): string {
  if (target === "pathname") return url.pathname;
  if (target === "pathQuery") return `${url.pathname}${url.search}`;
  if (target === "originPath") return `${url.origin}${url.pathname}`;
  return `${url.origin}${url.pathname}${url.search}`;
}

/**
 * 通配符匹配（**无回溯**）：`*` 匹配任意长度的任意字符（含 `/`），连续的 `*` 等价于一个。
 *
 * 成本上界：段数（≤ patternSegmentMax）× URL 长度，全部是原生 `indexOf` 扫描，
 * 游标单调递增不重叠 —— 不存在灾难性回溯。历史实现把 glob 编译成
 * `[^/]*` / `.*` 的 RegExp，`/a*a*a*a*b` 一类平坦量词链在非命中串上是
 * 多项式级爆炸（实测 200 字符 60s 未返回），故彻底删除该路径（契约 282 实测）。
 */
function matchSegments(
  segments: readonly string[],
  starStart: boolean,
  starEnd: boolean,
  text: string,
): boolean {
  if (segments.length === 0) return true;
  let cursor = 0;
  let index = 0;
  if (!starStart) {
    const head = segments[0]!;
    if (!text.startsWith(head)) return false;
    cursor = head.length;
    index = 1;
  }
  for (; index < segments.length; index++) {
    const segment = segments[index]!;
    const isLast = index === segments.length - 1;
    if (isLast && starEnd) return text.indexOf(segment, cursor) >= 0;
    if (isLast) {
      // 末段必须**贴住串尾**：取最左出现的 indexOf 是不够的（`*/users` 对
      // `https://h/api/users/list/users` 会先命中中间的 users 然后判否）。
      const start = text.length - segment.length;
      return start >= cursor && text.endsWith(segment);
    }
    const found = text.indexOf(segment, cursor);
    if (found < 0) return false;
    cursor = found + segment.length;
  }
  // 循环跑完说明最后一段已被上面的 isLast 分支处理（含尾段无通配时的精确收尾）；
  // 只有「单段且非 * 开头」会走到这里 —— 它必须精确等于整串。
  return starEnd || cursor === text.length;
}

function compileGlob(pattern: string, target: MatchTarget): CompiledPattern {
  const segments = pattern.split("*").filter((part) => part.length > 0);
  if (segments.length > MOCK_ROUTE_LIMITS.patternSegmentMax) {
    throw new Error("too many wildcard segments");
  }
  const starStart = pattern.startsWith("*");
  const starEnd = pattern.endsWith("*");
  return { target, test: (text) => matchSegments(segments, starStart, starEnd, text) };
}

/**
 * urlPattern 文法（注册期判定，顺序即优先级）：
 * 1. 以 `/` 开头 → 路径模式（含 `?` 时连 query 一起比；按 WHATWG URL 归一）；
 * 2. 可解析为 http(s) 绝对 URL → 按绝对 URL 比（去 hash，含 query）；
 * 3. 以 `*` 开头 → 含 `?` 时按 `origin + pathname + search`（不含 hash）glob，否则按 `origin + pathname` glob；
 * 4. 其余一律报错（例：`example.com/api`、`api*`）—— 避免「注册成功但永不命中」。
 *
 * 不再支持 `/regex/flags`：`/api/i` 现在就是路径 `/api/i`（任意用户正则进入主进程
 * RegExp 必然可构造 ReDoS，实测 `/((a+))+$/i` 对 27 字符耗时 5.9s）。
 */
function compilePattern(pattern: string): CompiledPattern {
  if (pattern.startsWith("/")) {
    let normalized: URL;
    try {
      // 用 WHATWG URL 归一而不是 encodeURI：pathname 的百分号编码集与浏览器一致
      // （`[`/`]`/`|` 保持字面量，`{`/`}`/空格/非 ASCII 编码），encodeURI 会把
      // `[`/`]`/`|` 也编码，导致 `/api/[id]` 这类模式注册成功但永不命中。
      normalized = new URL(pattern, "http://pattern.invalid");
    } catch {
      throw new Error("invalid path pattern");
    }
    const path = `${normalized.pathname}${normalized.search}`;
    return compileGlob(path, normalized.search ? "pathQuery" : "pathname");
  }
  let parsed: URL | undefined;
  try {
    parsed = new URL(pattern);
  } catch {
    parsed = undefined;
  }
  if (parsed) {
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("only http(s) patterns");
    }
    parsed.hash = "";
    return compileGlob(parsed.href, "href");
  }
  if (!pattern.startsWith("*")) throw new Error("pattern must be absolute URL, path, or wildcard");
  return compileGlob(pattern, pattern.includes("?") ? "href" : "originPath");
}

function patternMatcher(compiled: CompiledPattern): (url: URL) => boolean {
  return (url) => {
    try {
      return compiled.test(targetText(url, compiled.target));
    } catch {
      return false;
    }
  };
}

function parseHeaders(raw: unknown, label: string): HeaderResult {
  const value = raw === undefined ? {} : raw;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, error: L(`${label} 必须是字符串键值对象`, `${label} must be a string key-value object`) };
  }
  const entries = Object.entries(value);
  if (entries.length > MOCK_ROUTE_LIMITS.headerMaxCount) {
    return { ok: false, error: L(`${label} 不得超过 ${MOCK_ROUTE_LIMITS.headerMaxCount} 项`, `${label} must not exceed ${MOCK_ROUTE_LIMITS.headerMaxCount} entries`) };
  }
  const headers: Record<string, string> = {};
  const seen = new Set<string>();
  let totalChars = 0;
  for (const [key, item] of entries) {
    const normalized = key.toLowerCase();
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(key) || ["__proto__", "prototype", "constructor"].includes(normalized) || seen.has(normalized)) {
      return { ok: false, error: L(`${label} 含非法或大小写重复的头名：${key}`, `${label} contains an invalid or duplicate header name: ${key}`) };
    }
    if (typeof item !== "string" || /[\x00-\x08\x0a-\x1f\x7f]/.test(item)) {
      return { ok: false, error: L(`${label} 必须是无控制字符的字符串键值`, `${label} must contain string values without control characters`) };
    }
    seen.add(normalized);
    if (item.length > MOCK_ROUTE_LIMITS.headerValueMaxChars) {
      return { ok: false, error: L(`${label} 单值不得超过 ${MOCK_ROUTE_LIMITS.headerValueMaxChars} 字符`, `${label} header value must not exceed ${MOCK_ROUTE_LIMITS.headerValueMaxChars} chars`) };
    }
    totalChars += key.length + item.length;
    headers[key] = item;
  }
  if (totalChars > MOCK_ROUTE_LIMITS.headerTotalMaxChars) {
    return { ok: false, error: L(`${label} 键值总长不得超过 ${MOCK_ROUTE_LIMITS.headerTotalMaxChars} 字符`, `${label} total header length must not exceed ${MOCK_ROUTE_LIMITS.headerTotalMaxChars} chars`) };
  }
  return { ok: true, value: headers };
}

const MOCK_RESPONSE_STEP_KEYS = new Set(["statusCode", "headers", "body", "bodyBase64", "bodyPath", "delayMs", "hold", "fail"]);
const MOCK_ROUTE_ARG_KEYS = new Set([
  "pageId",
  "ruleId", "urlPattern", "method", "requestHeaders", "requestBody", "requestBodyContains", "resourceType",
  "statusCode", "headers", "body", "bodyBase64", "bodyPath", "delayMs", "hold", "fail", "fetchReal", "times", "sequence",
  "scope", "waitForHit", "timeoutMs", "batch", "priority", "unmatchedPolicy", "conflictPolicy", "continueHeaders",
]);

function unknownKey(args: Record<string, unknown>, allowed: ReadonlySet<string>): string | undefined {
  return Object.keys(args).find((key) => !allowed.has(key));
}

function parseBase64(value: unknown): ParseResult<string> {
  if (typeof value !== "string") return { ok: false, error: L("bodyBase64 必须是合法的 base64 字符串", "bodyBase64 must be a valid base64 string") };
  const normalized = value.replace(/\s/g, "").replace(/^data:[^,]*;base64,/i, "");
  if (normalized.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)) {
    return { ok: false, error: L("bodyBase64 必须是合法的 base64 字符串", "bodyBase64 must be a valid base64 string") };
  }
  const bytes = Buffer.from(normalized, "base64");
  if (bytes.length > MOCK_ROUTE_LIMITS.bodyMaxBytes) {
    return { ok: false, error: L(`二进制 body 不得超过 ${MOCK_ROUTE_LIMITS.bodyMaxBytes} 字节`, `Binary body must not exceed ${MOCK_ROUTE_LIMITS.bodyMaxBytes} bytes`) };
  }
  return { ok: true, value: normalized };
}

function parseResponseStep(raw: unknown): StepResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: L("响应步骤必须是对象", "Response step must be an object") };
  const args = raw as Record<string, unknown>;
  const unknown = unknownKey(args, MOCK_RESPONSE_STEP_KEYS);
  if (unknown) return { ok: false, error: L(`未知响应步骤参数：${unknown}`, `Unknown response step parameter: ${unknown}`) };
  const statusCode = args.statusCode;
  const rawDelayMs = args.delayMs === undefined ? 0 : args.delayMs;
  const stepNumErr = firstValidationError(
    optionalIntRangeArg("mock_route", "statusCode", statusCode, 200, 599),
    optionalIntRangeArg("mock_route", "delayMs", rawDelayMs, 0, MOCK_ROUTE_LIMITS.delayMaxMs),
    optionalBooleanArg("mock_route", "hold", args.hold),
  );
  if (stepNumErr) return { ok: false, error: stepNumErr };
  const delayMs = typeof rawDelayMs === "number" ? rawDelayMs : 0;
  const body = args.body;
  if (body !== undefined && (typeof body !== "string" || Buffer.byteLength(body, "utf8") > MOCK_ROUTE_LIMITS.bodyMaxBytes)) {
    return { ok: false, error: L(`body 必须是字符串且 UTF-8 不得超过 ${MOCK_ROUTE_LIMITS.bodyMaxBytes} 字节`, `body must be a string and UTF-8 size must not exceed ${MOCK_ROUTE_LIMITS.bodyMaxBytes} bytes`) };
  }
  let bodyPath: string | undefined;
  if (args.bodyPath !== undefined) {
    if (
      typeof args.bodyPath !== "string" ||
      !args.bodyPath.trim() ||
      args.bodyPath.includes("\0") ||
      /^(?:file|https?):/i.test(args.bodyPath.trim())
    ) {
      return { ok: false, error: L("bodyPath 必须是合法的本地文件路径字符串（不含 URL 协议头）", "bodyPath must be a valid local file path without URL scheme") };
    }
    bodyPath = args.bodyPath.trim();
  }
  const bodySourceCount =
    (body !== undefined ? 1 : 0) +
    (args.bodyBase64 !== undefined ? 1 : 0) +
    (bodyPath !== undefined ? 1 : 0);
  if (bodySourceCount > 1) return { ok: false, error: L("body、bodyBase64 与 bodyPath 互斥", "body, bodyBase64, and bodyPath are mutually exclusive") };
  let bodyBase64: string | undefined;
  if (args.bodyBase64 !== undefined) {
    const parsed = parseBase64(args.bodyBase64);
    if (!parsed.ok) return parsed;
    bodyBase64 = parsed.value;
  }
  const parsedHeaders = parseHeaders(args.headers, "headers");
  if (!parsedHeaders.ok) return parsedHeaders;
  const jsonBodyErr =
    typeof body === "string"
      ? validateJsonBodyIfApplicable(parsedHeaders.value, body)
      : bodyBase64 !== undefined
        ? validateJsonBufferIfApplicable(parsedHeaders.value, Buffer.from(bodyBase64, "base64"))
        : undefined;
  if (jsonBodyErr) return { ok: false, error: jsonBodyErr };
  let fail: MockAbortReason | undefined;
  if (args.fail !== undefined) {
    if (typeof args.fail !== "string" || !(MOCK_ABORT_REASONS as readonly string[]).includes(args.fail)) {
      return { ok: false, error: L(`fail 必须是以下值之一：${MOCK_ABORT_REASONS.join(", ")}`, `fail must be one of: ${MOCK_ABORT_REASONS.join(", ")}`) };
    }
    fail = args.fail as MockAbortReason;
    const hasResponse = Object.hasOwn(args, "statusCode") || Object.keys(parsedHeaders.value).length > 0 ||
      (typeof body === "string" && body.length > 0) || (bodyBase64?.length ?? 0) > 0 || !!bodyPath || delayMs > 0;
    if (hasResponse) return { ok: false, error: L("fail 不能与响应字段同时提供", "fail cannot be combined with response fields") };
  }
  return {
    ok: true,
    value: {
      ...(typeof statusCode === "number" ? { statusCode } : {}),
      headers: parsedHeaders.value,
      ...(typeof body === "string" ? { body } : {}),
      ...(bodyBase64 !== undefined ? { bodyBase64 } : {}),
      ...(bodyPath !== undefined ? { bodyPath } : {}),
      delayMs,
      ...(args.hold === true ? { hold: true } : {}),
      ...(fail ? { fail } : {}),
    },
  };
}

function parseRuleId(raw: unknown, required: boolean): ParseResult<string | undefined> {
  if (raw === undefined && !required) return { ok: true, value: undefined };
  if (typeof raw !== "string" || !new RegExp(`^[A-Za-z0-9_-]{1,${MOCK_ROUTE_LIMITS.ruleIdMaxChars}}$`).test(raw)) {
    return {
      ok: false,
      error: L(
        `ruleId 必须是 1-${MOCK_ROUTE_LIMITS.ruleIdMaxChars} 位字母、数字、下划线或连字符`,
        `ruleId must be 1-${MOCK_ROUTE_LIMITS.ruleIdMaxChars} letters, digits, underscores, or hyphens`,
      ),
    };
  }
  return { ok: true, value: raw };
}

function parseOptionalPageId(raw: unknown, toolName: string): ParseResult<string | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== "string" || !raw.trim()) {
    return {
      ok: false,
      error: L(`${toolName} 的 pageId 需为非空字符串`, `${toolName} pageId must be a non-empty string`),
    };
  }
  return { ok: true, value: raw.trim() };
}

export function parseMockRouteArgs(args: Record<string, unknown>): ParseResult<ParsedMockRoute> {
  const unknown = unknownKey(args, MOCK_ROUTE_ARG_KEYS);
  if (unknown) return { ok: false, error: L(`未知 mock_route 参数：${unknown}`, `Unknown mock_route parameter: ${unknown}`) };
  if (args.batch !== undefined) return { ok: false, error: L("batch 必须由 mock_route 批量入口解析", "batch must be parsed via mock_route batch entry") };
  const parsedPageId = parseOptionalPageId(args.pageId, "mock_route");
  if (!parsedPageId.ok) return parsedPageId;
  let unmatchedPolicy: MockUnmatchedPolicy | undefined;
  if (args.unmatchedPolicy !== undefined) {
    if (
      typeof args.unmatchedPolicy !== "string" ||
      !(MOCK_UNMATCHED_POLICIES as readonly string[]).includes(args.unmatchedPolicy)
    ) {
      return {
        ok: false,
        error: L(
          `unmatchedPolicy 必须是 ${MOCK_UNMATCHED_POLICIES.join("/")} 之一`,
          `unmatchedPolicy must be one of: ${MOCK_UNMATCHED_POLICIES.join("/")}`,
        ),
      };
    }
    unmatchedPolicy = args.unmatchedPolicy as MockUnmatchedPolicy;
  }
  let conflictPolicy: MockConflictPolicy | undefined;
  if (args.conflictPolicy !== undefined) {
    if (
      typeof args.conflictPolicy !== "string" ||
      !(MOCK_CONFLICT_POLICIES as readonly string[]).includes(args.conflictPolicy)
    ) {
      return {
        ok: false,
        error: L(
          `conflictPolicy 必须是 ${MOCK_CONFLICT_POLICIES.join("/")} 之一`,
          `conflictPolicy must be one of: ${MOCK_CONFLICT_POLICIES.join("/")}`,
        ),
      };
    }
    conflictPolicy = args.conflictPolicy as MockConflictPolicy;
  }
  let continueHeaders: Record<string, string> | undefined;
  if (args.continueHeaders !== undefined) {
    const parsedContinue = parseContinueHeaders(args.continueHeaders);
    if (!parsedContinue.ok) return parsedContinue;
    const conflictFields = ["statusCode", "headers", "body", "bodyBase64", "bodyPath", "hold", "fail", "sequence"]
      .filter((key) => Object.hasOwn(args, key) && args[key] !== undefined);
    if (args.fetchReal === true) conflictFields.push("fetchReal");
    if (conflictFields.length > 0) {
      return {
        ok: false,
        error: L(
          `continueHeaders 不能与响应改写字段同时提供：${conflictFields.join(", ")}`,
          `continueHeaders cannot be combined with response fields: ${conflictFields.join(", ")}`,
        ),
      };
    }
    continueHeaders = parsedContinue.value;
  }
  const urlPattern = typeof args.urlPattern === "string" ? args.urlPattern.trim() : "";
  if (!urlPattern) {
    if (
      unmatchedPolicy !== undefined &&
      Object.entries(args).every(([k, v]) => k === "unmatchedPolicy" || k === "pageId" || v === undefined)
    ) {
      return {
        ok: true,
        value: {
          ...(parsedPageId.value ? { pageId: parsedPageId.value } : {}),
          scope: parsedPageId.value ? "page" : "session",
          waitForHit: false,
          unmatchedPolicy,
          policyOnly: true,
          urlPattern: "",
          matcher: () => false,
          config: { match: { headers: {} }, steps: [], fetchReal: false },
        },
      };
    }
    return { ok: false, error: L("mock_route 需要非空 urlPattern 参数", "mock_route requires a non-empty urlPattern") };
  }
  if (urlPattern.length > MOCK_ROUTE_LIMITS.urlPatternMaxChars) {
    return { ok: false, error: L(`urlPattern 不得超过 ${MOCK_ROUTE_LIMITS.urlPatternMaxChars} 字符`, `urlPattern must not exceed ${MOCK_ROUTE_LIMITS.urlPatternMaxChars} chars`) };
  }
  const parsedRuleId = parseRuleId(args.ruleId, false);
  if (!parsedRuleId.ok) return parsedRuleId;

  let method: string | undefined;
  if (args.method !== undefined) {
    if (typeof args.method !== "string" || !MOCK_METHOD_SET.has(args.method.toUpperCase())) {
      return { ok: false, error: L(`method 必须是 ${MOCK_METHODS.join("/")} 之一`, `method must be one of ${MOCK_METHODS.join("/")}`) };
    }
    method = args.method.toUpperCase();
  }
  const requestHeaders = parseHeaders(args.requestHeaders, "requestHeaders");
  if (!requestHeaders.ok) return requestHeaders;
  if (args.requestBody !== undefined && args.requestBodyContains !== undefined) {
    return { ok: false, error: L("requestBody 与 requestBodyContains 互斥", "requestBody and requestBodyContains are mutually exclusive") };
  }
  for (const key of ["requestBody", "requestBodyContains"] as const) {
    const value = args[key];
    if (value !== undefined && (typeof value !== "string" || value.length > MOCK_ROUTE_LIMITS.requestBodyMaxChars)) {
      return { ok: false, error: L(`${key} 必须是字符串且不得超过 ${MOCK_ROUTE_LIMITS.requestBodyMaxChars} 字符`, `${key} must be a string and at most ${MOCK_ROUTE_LIMITS.requestBodyMaxChars} chars`) };
    }
  }
  if (args.resourceType !== undefined && (typeof args.resourceType !== "string" || !args.resourceType.trim() || args.resourceType.trim().length > 32)) {
    return { ok: false, error: L("resourceType 必须是 1-32 位非空字符串", "resourceType must be a non-empty string (1-32 chars)") };
  }

  const sequence = args.sequence;
  if (sequence !== undefined && (!Array.isArray(sequence) || sequence.length === 0 || sequence.length > MOCK_ROUTE_LIMITS.sequenceMaxLength)) {
    return { ok: false, error: L(`sequence 必须是 1-${MOCK_ROUTE_LIMITS.sequenceMaxLength} 个响应步骤`, `sequence must contain 1-${MOCK_ROUTE_LIMITS.sequenceMaxLength} response steps`) };
  }
  if (sequence !== undefined && ["statusCode", "headers", "body", "bodyBase64", "bodyPath", "delayMs", "hold", "fail"].some((key) => Object.hasOwn(args, key))) {
    return { ok: false, error: L("sequence 不能与单步响应字段同时提供", "sequence cannot be combined with single-step response fields") };
  }
  const stepInputs = sequence ?? [Object.fromEntries(Object.entries(args).filter(([key]) => MOCK_RESPONSE_STEP_KEYS.has(key)))];
  const steps: MockResponseStep[] = [];
  for (const rawStep of stepInputs) {
    const step = parseResponseStep(rawStep);
    if (!step.ok) return step;
    steps.push(step.value);
  }
  const optErr = firstValidationError(
    optionalIntRangeArg("mock_route", "times", args.times, 1, MOCK_ROUTE_LIMITS.timesMax),
    optionalIntRangeArg("mock_route", "priority", args.priority, -100, 100),
    optionalBooleanArg("mock_route", "fetchReal", args.fetchReal),
    optionalBooleanArg("mock_route", "waitForHit", args.waitForHit),
    optionalFiniteRangeArg("mock_route", "timeoutMs", args.timeoutMs, 1, 60_000),
  );
  if (optErr) return { ok: false, error: optErr };
  const fetchReal = args.fetchReal === true;
  if (fetchReal && steps.some((step) => step.fail)) return { ok: false, error: L("fetchReal 不能与 fail 同时提供", "fetchReal cannot be combined with fail") };
  let scope: "page" | "session" = "page";
  if (args.scope !== undefined) {
    if (args.scope !== "page" && args.scope !== "session") {
      return { ok: false, error: L("scope 必须是 'page' 或 'session'", "scope must be 'page' or 'session'") };
    }
    scope = args.scope;
  }
  const maxConfigChars = MOCK_ROUTE_LIMITS.bodyMaxBytes * 2 + 16_384;
  if (JSON.stringify(args).length > maxConfigChars) {
    return { ok: false, error: L(`Mock 配置总大小不得超过 ${maxConfigChars} 字符，请减少步骤或正文`, `Total mock config size must not exceed ${maxConfigChars} chars; reduce steps or body`) };
  }

  let compiled: CompiledPattern;
  try {
    compiled = compilePattern(urlPattern);
  } catch (error) {
    const segments = error instanceof Error && error.message === "too many wildcard segments";
    return {
      ok: false,
      error: segments
        ? L(`urlPattern 通配符段数不得超过 ${MOCK_ROUTE_LIMITS.patternSegmentMax}`, `urlPattern wildcard segments must not exceed ${MOCK_ROUTE_LIMITS.patternSegmentMax}`)
        : L(
            "urlPattern 无效：请写完整 http(s) URL、以 / 开头的路径，或以 * 开头的通配符（不再支持 /正则/flags）",
            "Invalid urlPattern: use a full http(s) URL, a path starting with /, or a wildcard starting with * (/regex/flags is no longer supported)",
          ),
    };
  }
  return {
    ok: true,
    value: {
      ...(parsedRuleId.value ? { ruleId: parsedRuleId.value } : {}),
      ...(parsedPageId.value ? { pageId: parsedPageId.value } : {}),
      scope,
      waitForHit: args.waitForHit === true,
      ...(typeof args.timeoutMs === "number" ? { timeoutMs: Math.round(args.timeoutMs) } : {}),
      ...(unmatchedPolicy ? { unmatchedPolicy } : {}),
      ...(conflictPolicy ? { conflictPolicy } : {}),
      urlPattern,
      matcher: patternMatcher(compiled),
      config: {
        match: {
          ...(method ? { method } : {}),
          headers: requestHeaders.value,
          ...(typeof args.requestBody === "string" ? { body: args.requestBody } : {}),
          ...(typeof args.requestBodyContains === "string" ? { bodyContains: args.requestBodyContains } : {}),
          ...(typeof args.resourceType === "string" ? { resourceType: args.resourceType.trim().toLowerCase() } : {}),
        },
        steps,
        ...(typeof args.times === "number" ? { times: args.times } : {}),
        ...(typeof args.priority === "number" ? { priority: args.priority } : {}),
        ...(continueHeaders ? { continueHeaders } : {}),
        fetchReal,
      },
    },
  };
}

export function validateMockRouteArgs(args: Record<string, unknown>): string | undefined {
  if (args.batch !== undefined) {
    const topLevelRuleField = Object.entries(args).find(([key, v]) => key !== "batch" && key !== "pageId" && v !== undefined)?.[0];
    if (topLevelRuleField) {
      return L(
        `batch 不能与顶层规则字段同时提供：${topLevelRuleField}（请将 scope / times / priority 等字段写入 batch 数组的每条规则对象内）`,
        `batch cannot be combined with top-level rule field: ${topLevelRuleField} (move scope/times/priority inside each batch rule item)`,
      );
    }
    const topPageId = parseOptionalPageId(args.pageId, "mock_route");
    if (!topPageId.ok) return topPageId.error;
    if (!Array.isArray(args.batch) || args.batch.length === 0 || args.batch.length > MOCK_ROUTE_LIMITS.batchMaxLength) {
      return L(`batch 必须是 1-${MOCK_ROUTE_LIMITS.batchMaxLength} 个 Mock 配置`, `batch must contain 1-${MOCK_ROUTE_LIMITS.batchMaxLength} mock configs`);
    }
    const ids = new Set<string>();
    for (let i = 0; i < args.batch.length; i++) {
      const entry = args.batch[i];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return L(`batch[${i}] 必须是对象`, `batch[${i}] must be an object`);
      const raw = entry as Record<string, unknown>;
      if (raw.batch !== undefined) return L(`batch[${i}] 不能嵌套 batch`, `batch[${i}] cannot nest batch`);
      if (raw.pageId !== undefined) {
        return L(
          `batch[${i}] 不能单独指定 pageId（请在顶层传入 pageId）`,
          `batch[${i}] cannot specify pageId (pass pageId at the top level)`,
        );
      }
      if (raw.waitForHit === true) {
        return L(
          `batch[${i}] 不支持 waitForHit（会持会话锁，请注册后单独操作）`,
          `batch[${i}] does not support waitForHit (it holds the session lock; register then wait separately)`,
        );
      }
      const parsed = parseMockRouteArgs(raw);
      if (!parsed.ok) return L(`batch[${i}]：${parsed.error}`, `batch[${i}]: ${parsed.error}`);
      if (parsed.value.policyOnly) {
        return L(
          `batch[${i}] 需要 urlPattern（仅设 unmatchedPolicy 请直接顶层传入，勿放进 batch）`,
          `batch[${i}] requires urlPattern (pass unmatchedPolicy at top level instead of inside batch)`,
        );
      }
      const id = parsed.value.ruleId;
      if (id && ids.has(id)) return L(`batch 中 ruleId 重复：${id}`, `Duplicate ruleId in batch: ${id}`);
      if (id) ids.add(id);
    }
    const maxConfigChars = MOCK_ROUTE_LIMITS.bodyMaxBytes * 2 + 16_384;
    if (JSON.stringify(args).length > maxConfigChars) {
      return L(`Mock 批量配置总大小不得超过 ${maxConfigChars} 字符`, `Total batch mock config size must not exceed ${maxConfigChars} chars`);
    }
    return undefined;
  }
  const parsed = parseMockRouteArgs(args);
  return parsed.ok ? undefined : parsed.error;
}

export function validateMockEnabledArgs(args: Record<string, unknown>): string | undefined {
  const unknown = unknownKey(args, new Set(["pageId", "ruleId", "enabled", "releasePending"]));
  if (unknown) return L(`未知 set_mock_enabled 参数：${unknown}`, `Unknown set_mock_enabled parameter: ${unknown}`);
  const pid = parseOptionalPageId(args.pageId, "set_mock_enabled");
  if (!pid.ok) return pid.error;
  const id = parseRuleId(args.ruleId, true);
  if (!id.ok) return id.error;
  if (args.enabled === undefined && args.releasePending !== true) return L("需要 enabled（布尔）或 releasePending=true", "Requires enabled (boolean) or releasePending=true");
  return firstValidationError(
    optionalBooleanArg("set_mock_enabled", "enabled", args.enabled),
    optionalBooleanArg("set_mock_enabled", "releasePending", args.releasePending),
  );
}

export function validateMockListArgs(args: Record<string, unknown>): string | undefined {
  const unknown = unknownKey(args, new Set(["pageId"]));
  if (unknown) return L(`未知 list_mocks 参数：${unknown}`, `Unknown list_mocks parameter: ${unknown}`);
  const pid = parseOptionalPageId(args.pageId, "list_mocks");
  return pid.ok ? undefined : pid.error;
}

export function validateMockClearArgs(args: Record<string, unknown>): string | undefined {
  const unknown = unknownKey(args, new Set(["pageId", "ruleId"]));
  if (unknown) return L(`未知 clear_mocks 参数：${unknown}`, `Unknown clear_mocks parameter: ${unknown}`);
  const pid = parseOptionalPageId(args.pageId, "clear_mocks");
  if (!pid.ok) return pid.error;
  const id = parseRuleId(args.ruleId, false);
  return id.ok ? undefined : id.error;
}

/**
 * Mock 规则匹配具体度分值（纯函数）：
 * 请求体 > 请求头 > HTTP 方法 > resourceType > 精确 URL/查询串 > 通配符。
 * dispatchRoute 按 (priority DESC, specificity DESC, 注册序 DESC) 排序，确保高优先级恒先命中，
 * 同优先级下具体条件恒优先于通用规则，同等条件保持后注册优先（LIFO）。
 */
export function mockRuleSpecificity(
  spec: { urlPattern: string; config?: { match: MockRequestMatch }; match?: MockRequestMatch },
): number {
  const match = spec.config?.match ?? spec.match;
  let score = 0;
  if (match) {
    if (match.body !== undefined) score += 400;
    if (match.bodyContains !== undefined) score += 300;
    const headerCount = Object.keys(match.headers).length;
    if (headerCount > 0) score += headerCount * 100;
    if (match.method !== undefined) score += 50;
    if (match.resourceType !== undefined) score += 40;
  }
  const pattern = spec.urlPattern.trim();
  if (/^\*+$/.test(pattern)) {
    score -= 10;
  } else {
    if (!pattern.includes("*")) score += 20;
    if (pattern.includes("?")) score += 10;
    if (/^https?:\/\//i.test(pattern)) score += 5;
  }
  return score;
}

export function matchesMockRequest(match: MockRequestMatch, request: MockRequestLike): boolean {
  if (match.method && request.method.toUpperCase() !== match.method) return false;
  if (match.resourceType && request.resourceType.toLowerCase() !== match.resourceType) return false;
  const actualHeaders = Object.fromEntries(Object.entries(request.headers).map(([key, value]) => [key.toLowerCase(), value]));
  for (const [key, value] of Object.entries(match.headers)) {
    if (actualHeaders[key.toLowerCase()] !== value) return false;
  }
  if (match.body !== undefined && request.postData !== match.body) return false;
  if (match.bodyContains !== undefined && !request.postData.includes(match.bodyContains)) return false;
  return true;
}

export function mockResponseBodyBytes(step: MockResponseStep): number {
  return step.bodyBase64 !== undefined
    ? Buffer.from(step.bodyBase64, "base64").length
    : Buffer.byteLength(step.body ?? "", "utf8");
}

function implicitMockGuardSummary(args: Record<string, unknown>): string {
  if (Array.isArray(args.batch)) {
    let finalPolicy: string | undefined;
    let explicit = false;
    for (const raw of args.batch) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const value = (raw as Record<string, unknown>).unmatchedPolicy;
      if (value !== undefined) {
        finalPolicy = String(value);
        explicit = true;
      } else if (finalPolicy === undefined && !explicit) {
        finalPolicy = "block-writes";
      }
    }
    if (explicit) {
      return L(
        `；最终 unmatchedPolicy=${finalPolicy ?? "passthrough"}（显式策略）`,
        `; final unmatchedPolicy=${finalPolicy ?? "passthrough"} (explicit policy)`,
      );
    }
    return finalPolicy
      ? L(
          "；未传 unmatchedPolicy：隐式 block-writes（未命中写请求默认以 499 本地阻断）",
          "; unmatchedPolicy omitted: implicit block-writes (unmatched write requests are blocked locally with 499 by default)",
        )
      : "";
  }
  return typeof args.urlPattern === "string" && args.unmatchedPolicy === undefined
    ? L(
        "；未传 unmatchedPolicy：隐式 block-writes（未命中写请求默认以 499 本地阻断）",
        "; unmatchedPolicy omitted: implicit block-writes (unmatched write requests are blocked locally with 499 by default)",
      )
    : "";
}

function formatMockScopeLabel(scope: "page" | "session", pageId?: string): string {
  if (scope === "session") {
    return L("（会话级 scope=session）", " (session scope)");
  }
  return pageId
    ? L(`（页级 pageId=${pageId}）`, ` (page scope pageId=${pageId})`)
    : L("（页级 scope=page）", " (page scope)");
}

export function summarizeMockRouteArgs(args: Record<string, unknown>): string {
  const targetPageId = typeof args.pageId === "string" && args.pageId.trim() ? args.pageId.trim() : undefined;
  if (Array.isArray(args.batch)) {
    const perPatternMax = args.batch.length > 5 ? 40 : 80;
    let hasSession = false;
    let hasPage = false;
    const details = args.batch.map((raw, index) => {
      const entry = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
      if (entry.scope === "session") hasSession = true;
      else hasPage = true;
      if (typeof entry.unmatchedPolicy === "string" && typeof entry.urlPattern !== "string") {
        return `#${index + 1} unmatchedPolicy=${entry.unmatchedPolicy}`;
      }
      const method = typeof entry.method === "string" ? `${entry.method.toUpperCase()} ` : "";
      const pattern = formatMockPattern(typeof entry.urlPattern === "string" ? entry.urlPattern : L("(无效规则)", "(invalid rule)"), perPatternMax);
      const hasSeqHold = Array.isArray(entry.sequence) && entry.sequence.some((s) => !!s && typeof s === "object" && (s as Record<string, unknown>).hold === true);
      const continueNames = extractContinueHeaderNames(entry.continueHeaders);
      const flags = [
        entry.scope === "session" ? "session" : targetPageId ? `page:${targetPageId}` : "",
        entry.fetchReal === true ? "fetchReal" : "",
        continueNames.length > 0 ? `continueHeaders(${continueNames.join(",")})` : "",
        mockRouteSetsCookieHeader(entry) ? "Set-Cookie" : "",
        entry.hold === true || hasSeqHold ? "hold" : "",
      ].filter(Boolean).join("/");
      return `#${index + 1} ${method}${pattern}${flags ? L(`（${flags}）`, ` (${flags})`) : ""}`;
    }).join(L("；", "; "));
    const batchScopeLabel =
      hasSession && hasPage
        ? targetPageId
          ? L(`（混合页级 pageId=${targetPageId}+会话级）`, ` (mixed pageId=${targetPageId}+session)`)
          : L("（混合页级+会话级）", " (mixed page+session)")
        : hasSession
          ? formatMockScopeLabel("session")
          : formatMockScopeLabel("page", targetPageId);
    return L(
      `批量注册 ${args.batch.length} 个 Mock 规则${batchScopeLabel}（一次审批）：${details}${implicitMockGuardSummary(args)}`,
      `Batch register ${args.batch.length} mock rules${batchScopeLabel} (single approval): ${details}${implicitMockGuardSummary(args)}`,
    );
  }
  if (typeof args.unmatchedPolicy === "string" && typeof args.urlPattern !== "string") {
    const policyScope = targetPageId
      ? formatMockScopeLabel("page", targetPageId)
      : formatMockScopeLabel("session");
    return L(
      `设置 Mock 未命中防护策略${policyScope}：unmatchedPolicy=${args.unmatchedPolicy}`,
      `Set mock unmatched guard${policyScope}: unmatchedPolicy=${args.unmatchedPolicy}`,
    );
  }
  const singleScope = formatMockScopeLabel(args.scope === "session" ? "session" : "page", targetPageId);
  const raw = typeof args.urlPattern === "string" ? args.urlPattern : L("(无效规则)", "(invalid rule)");
  const pattern = formatMockPattern(raw);
  const method = typeof args.method === "string" ? `${args.method.toUpperCase()} ` : "";
  const real = args.fetchReal === true
    ? L("，真实响应改写（每次命中重发一次真实请求）", ", fetchReal rewrite (replays real request per hit)")
    : "";
  if (args.continueHeaders !== undefined && args.continueHeaders !== null) {
    const names = extractContinueHeaderNames(args.continueHeaders);
    return L(
      `拦截 ${method}${pattern}${singleScope} → ${formatContinueHeadersDisclosure(names)}${implicitMockGuardSummary(args)}`,
      `Mock ${method}${pattern}${singleScope} -> ${formatContinueHeadersDisclosure(names)}${implicitMockGuardSummary(args)}`,
    );
  }
  if (Array.isArray(args.sequence)) {
    const fails = args.sequence.filter((step) => !!step && typeof step === "object" && "fail" in step).length;
    const failText = fails > 0 ? L(`，其中 ${fails} 步为失败`, `, ${fails} fail step(s)`) : "";
    return L(
      `拦截 ${method}${pattern}${singleScope} → ${args.sequence.length} 步响应${failText}${real}${implicitMockGuardSummary(args)}`,
      `Mock ${method}${pattern}${singleScope} -> ${args.sequence.length} sequence steps${failText}${real}${implicitMockGuardSummary(args)}`,
    );
  }
  if (typeof args.fail === "string") {
    return L(
      `拦截 ${method}${pattern}${singleScope} → 失败 ${args.fail}${implicitMockGuardSummary(args)}`,
      `Mock ${method}${pattern}${singleScope} -> fail ${args.fail}${implicitMockGuardSummary(args)}`,
    );
  }
  const headerEntries = args.headers && typeof args.headers === "object" && !Array.isArray(args.headers)
    ? Object.entries(args.headers as Record<string, unknown>)
    : [];
  const rawType = headerEntries.find(([key]) => key.toLowerCase() === "content-type")?.[1];
  const contentType = typeof rawType === "string" ? rawType.toLowerCase() : "";
  const status = typeof args.statusCode === "number"
    ? String(args.statusCode)
    : args.fetchReal === true
      ? L("真实状态", "real status")
      : "200";
  const bodyChars = typeof args.body === "string"
    ? L(`${args.body.length} 字符`, `${args.body.length} chars`)
    : typeof args.bodyBase64 === "string"
      ? L(`base64 ${args.bodyBase64.length} 字符`, `base64 ${args.bodyBase64.length} chars`)
      : typeof args.bodyPath === "string"
        ? L(`文件 ${pathBaseName(args.bodyPath)}`, `file ${pathBaseName(args.bodyPath)}`)
        : args.fetchReal === true
          ? L("真实正文", "real body")
          : L("0 字符", "0 chars");
  const scriptable = /html|javascript|ecmascript/.test(contentType)
    ? L("，正文可被页面当脚本执行", ", body executable as page script")
    : "";
  const headerNames = headerEntries.map(([key]) => key);
  const headers = headerNames.length > 0
    ? L("，headers: ", ", headers: ") + `${headerNames.slice(0, 5).join(",")}${headerNames.length > 5 ? "…" : ""}`
    : "";
  const delay = typeof args.delayMs === "number" && args.delayMs > 0
    ? L(`，延迟 ${args.delayMs}ms`, `, delay ${args.delayMs}ms`)
    : "";
  return L(
    `拦截 ${method}${pattern}${singleScope} → ${status}（body ${bodyChars}${scriptable}${headers}${delay}${real}）${implicitMockGuardSummary(args)}`,
    `Mock ${method}${pattern}${singleScope} -> ${status} (body ${bodyChars}${scriptable}${headers}${delay}${real})${implicitMockGuardSummary(args)}`,
  );
}

export function mockRouteGateReason(args: Record<string, unknown>): string {
  if (Array.isArray(args.batch)) {
    const entries = args.batch.filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === "object" && !Array.isArray(entry));
    const realItems: string[] = [];
    const cookieNums: string[] = [];
    const continueItems: string[] = [];
    const bodyPathItems: string[] = [];
    entries.forEach((entry, idx) => {
      if (entry.fetchReal === true) {
        const method = typeof entry.method === "string" ? entry.method.toUpperCase() : L("(任意方法)", "(any method)");
        const times = typeof entry.times === "number" ? L(`共 ${entry.times} 次`, `${entry.times}x`) : L("不限次", "unlimited");
        realItems.push(L(`第 ${idx + 1} 条(${method}/${times})`, `#${idx + 1}(${method}/${times})`));
      }
      if (mockRouteSetsCookieHeader(entry)) {
        cookieNums.push(L(`第 ${idx + 1} 条`, `#${idx + 1}`));
      }
      if (entry.continueHeaders !== undefined && entry.continueHeaders !== null) {
        const names = extractContinueHeaderNames(entry.continueHeaders);
        continueItems.push(
          L(
            `第 ${idx + 1} 条([${names.join(", ")}])`,
            `#${idx + 1}([${names.join(", ")}])`,
          ),
        );
      }
      const entryFiles = extractMockBodyPathBasenames(entry);
      if (entryFiles.length > 0) {
        bodyPathItems.push(
          L(
            `第 ${idx + 1} 条(${entryFiles.join(", ")})`,
            `#${idx + 1}(${entryFiles.join(", ")})`,
          ),
        );
      }
    });
    const clauses: string[] = [];
    if (realItems.length > 0) {
      clauses.push(
        L(
          `${realItems.join("、")} 使用 fetchReal 携带浏览器 Cookie 向真实服务器重发请求并回传真实正文`,
          `${realItems.join(", ")} use fetchReal to replay requests with browser cookies and return the real response`,
        ),
      );
    }
    if (cookieNums.length > 0) {
      clauses.push(
        L(
          `${cookieNums.join("、")} 会写入 Set-Cookie（可覆盖真实站点的 Cookie，含 HttpOnly）`,
          `${cookieNums.join(", ")} set Set-Cookie (can overwrite real site cookies including HttpOnly)`,
        ),
      );
    }
    if (continueItems.length > 0) {
      clauses.push(
        L(
          `${continueItems.join("、")} 使用 continueHeaders 向真实后端转发请求并注入请求头（仅显示头名，不回显值）`,
          `${continueItems.join(", ")} use continueHeaders to forward requests to real backend with injected headers (header names only, values hidden)`,
        ),
      );
    }
    if (bodyPathItems.length > 0) {
      clauses.push(
        L(
          `${bodyPathItems.join("、")} 使用 bodyPath 读取本地文件并作为页面响应外发`,
          `${bodyPathItems.join(", ")} use bodyPath to read local files and deliver them as page responses`,
        ),
      );
    }
    if (clauses.length > 0) {
      return L(
        `批量 Mock 中 ${clauses.join("；")}；必须逐次审批${implicitMockGuardSummary(args)}`,
        `In batch mock: ${clauses.join("; ")}; requires per-call approval${implicitMockGuardSummary(args)}`,
      );
    }
    return L(
      `批量拦截并改写网络响应必须经用户逐次审批${implicitMockGuardSummary(args)}`,
      `Batch intercepting and modifying network responses requires per-call approval${implicitMockGuardSummary(args)}`,
    );
  }
  if (args.continueHeaders !== undefined && args.continueHeaders !== null) {
    const names = extractContinueHeaderNames(args.continueHeaders);
    return L(
      `拦截网络请求并注入请求头必须经用户逐次审批；${formatContinueHeadersDisclosure(names)}${implicitMockGuardSummary(args)}`,
      `Intercepting requests to inject headers requires per-call approval; ${formatContinueHeadersDisclosure(names)}${implicitMockGuardSummary(args)}`,
    );
  }
  if (args.fetchReal === true) {
    const method = typeof args.method === "string" ? args.method.toUpperCase() : L("(页面的任意方法)", "(any page method)");
    const times = typeof args.times === "number" ? L(`${args.times} 次`, `${args.times} time(s)`) : L("不限次数", "unlimited");
    return L(
      `拦截并改写网络响应必须经用户逐次审批；fetchReal 将携带浏览器 Cookie 向真实服务器重发 ${method} 请求（${times}）并回传真实正文${implicitMockGuardSummary(args)}`,
      `Intercepting and modifying network responses requires per-call approval; fetchReal replays ${method} requests (${times}) with browser cookies and returns the real response${implicitMockGuardSummary(args)}`,
    );
  }
  if (mockRouteSetsCookieHeader(args)) {
    return L(
      `拦截并改写网络响应必须经用户逐次审批；响应头会写入 Set-Cookie（可覆盖真实站点的 Cookie，含 HttpOnly）${implicitMockGuardSummary(args)}`,
      `Intercepting and modifying network responses requires per-call approval; response headers write Set-Cookie (can overwrite real site cookies including HttpOnly)${implicitMockGuardSummary(args)}`,
    );
  }
  const bodyPathFiles = extractMockBodyPathBasenames(args);
  if (bodyPathFiles.length > 0) {
    return L(
      `拦截并改写网络响应必须经用户逐次审批；bodyPath 将读取本地文件（${bodyPathFiles.join(", ")}）并作为页面响应外发${implicitMockGuardSummary(args)}`,
      `Intercepting and modifying network responses requires per-call approval; bodyPath reads local file(s) (${bodyPathFiles.join(", ")}) and delivers them as page responses${implicitMockGuardSummary(args)}`,
    );
  }
  return L(
    `拦截并改写网络响应必须经用户逐次审批${implicitMockGuardSummary(args)}`,
    `Intercepting and modifying network responses requires per-call approval${implicitMockGuardSummary(args)}`,
  );
}
