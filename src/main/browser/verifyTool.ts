/**
 * verifyTool —— `verify_page` 声明式批量状态断言与多视口回归矩阵工具（tier: "read"）。
 *
 * 支持 13 类 DOM / URL / 视口 / 运行时干净度断言 + 有界重试轮询（timeoutMs/pollMs）+
 * 响应式 matrix（严格禁止在 builtin user tab 上更改用户窗口视口）。
 */

import type { CDPSession, Page } from "playwright-core";

import { isPlainRecord } from "@shared/jsonNarrow";
import { cutText } from "@shared/text";
import { countCurrentDocumentErrors } from "../util/documentEvidence";
import { redactUrlForTool } from "../util/urlRedact";
import type { WebBrowserService } from "../webbrowser/WebBrowserService";
import { BUDGET } from "./budget";
import { probePageEnvironment } from "./pageEnvironment";
import type { PageRef } from "./pageRef";
import type { PayloadSpiller } from "./payloadSpill";
import type { BrowserToolDef } from "./policy";
import type { PwDebugCollectorLike } from "./pwDebugCollector";
import { textResult, type PageToolResult } from "./toolResult";

export type VerifyCheckKind =
  | "element_visible"
  | "element_hidden"
  | "text_present"
  | "text_absent"
  | "url_matches"
  | "value_equals"
  | "attribute_equals"
  | "count_equals"
  | "css_equals"
  | "box_in_viewport"
  | "no_horizontal_overflow"
  | "console_clean"
  | "network_clean";

export interface VerifyCheckSpec {
  kind: VerifyCheckKind;
  selector?: string;
  uid?: number;
  text?: string;
  pattern?: string;
  value?: string | boolean | null;
  attribute?: string;
  count?: number;
  property?: string;
  tolerancePx?: number;
  message?: string;
}

export interface VerifyMatrixViewport {
  width: number;
  height: number;
  deviceScaleFactor?: number;
  mobile?: boolean;
  name?: string;
}

export interface VerifyCheckOutcome {
  index: number;
  kind: VerifyCheckKind;
  passed: boolean;
  target?: string;
  expected?: unknown;
  actual?: unknown;
  reason?: string;
  message?: string;
  componentName?: string;
  sourceFile?: string;
}

export interface VerifySourceAttribution {
  componentName?: string;
  sourceFile?: string;
}

export interface VerifyToolHost {
  readonly payloadSpill?: PayloadSpiller;
  cdpSession(ref: PageRef, page: Page): Promise<CDPSession>;
  builtinWebBrowser(): WebBrowserService | undefined;
  builtinTabIdForPage(sessionId: string, ref: PageRef, page: Page): Promise<string | undefined>;
  readonly pwDebug?: PwDebugCollectorLike;
  setPageViewport(
    sessionId: string,
    ref: PageRef,
    page: Page,
    opts: { width: number; height: number; deviceScaleFactor?: number; mobile?: boolean },
  ): Promise<void>;
  clearViewportOverride?: (sessionId: string, ref: PageRef, page: Page) => void;
  isBackgroundAgentPage?: (sessionId: string, ref: PageRef, page: Page) => boolean;
  applyBuiltinBackgroundViewport?: (sessionId: string, ref: PageRef, page: Page) => void;
  isUserTab?: (ref: PageRef, page: Page) => boolean;
  resolveSourceAttribution?: (
    page: Page,
    selector?: string,
    uid?: number,
  ) => Promise<VerifySourceAttribution | undefined>;
  recentFailureContext?: (sessionId: string) => unknown;
}

const VALID_KINDS: ReadonlySet<string> = new Set<VerifyCheckKind>([
  "element_visible",
  "element_hidden",
  "text_present",
  "text_absent",
  "url_matches",
  "value_equals",
  "attribute_equals",
  "count_equals",
  "css_equals",
  "box_in_viewport",
  "no_horizontal_overflow",
  "console_clean",
  "network_clean",
]);

const TOP_ARG_KEYS = new Set(["checks", "timeoutMs", "pollMs", "matrix"]);
const CHECK_ITEM_KEYS = new Set([
  "kind",
  "selector",
  "uid",
  "text",
  "pattern",
  "value",
  "attribute",
  "count",
  "property",
  "tolerancePx",
  "message",
]);
const MATRIX_ITEM_KEYS = new Set(["width", "height", "deviceScaleFactor", "mobile", "name"]);

const MAX_CHECKS = 30;
const MAX_MATRIX_VIEWPORTS = 6;
const DEFAULT_TIMEOUT_MS = 2_000;
const MAX_TIMEOUT_MS = 15_000;
const DEFAULT_POLL_MS = 150;
const MIN_POLL_MS = 50;
const MAX_POLL_MS = 1_000;

export const VERIFY_PAGE_TOOL_DEF: BrowserToolDef = {
  name: "verify_page",
  tier: "read",
  description:
    "Batch declarative assertions (visible/text/url/value/attr/count/CSS/viewport/overflow/console/network) with settle polling and optional viewport matrix (agent tabs only).",
  inputSchema: {
    type: "object",
    properties: {
      checks: {
        type: "array",
        minItems: 1,
        maxItems: MAX_CHECKS,
        description: "Assertions (all must pass).",
        items: {
          type: "object",
          properties: {
            kind: {
              type: "string",
              enum: [...VALID_KINDS],

            },
            selector: { type: "string", description: "CSS selector (pierces open shadow DOM)." },
            uid: { type: "integer", minimum: 1, description: "Snapshot uid (single-element checks)." },
            text: { type: "string", description: "Text for text_present/text_absent." },
            pattern: { type: "string", description: "URL substring or /regex/flags." },
            value: {
              description: "Expected value.",
              oneOf: [{ type: "string" }, { type: "boolean" }, { type: "null" }],
            },
            attribute: { type: "string", description: "Attribute name." },
            count: { type: "integer", minimum: 0, description: "Expected count." },
            property: { type: "string", description: "CSS property name." },
            tolerancePx: { type: "number", minimum: 0, description: "Overflow slack px (default 1)." },
            message: { type: "string", description: "Optional label." },
          },
          required: ["kind"],
        },
      },
      timeoutMs: {
        type: "integer",
        minimum: 0,
        maximum: MAX_TIMEOUT_MS,
        description: `Settle timeout ms (default ${DEFAULT_TIMEOUT_MS}, max ${MAX_TIMEOUT_MS}).`,
      },
      pollMs: {
        type: "integer",
        minimum: MIN_POLL_MS,
        maximum: MAX_POLL_MS,
        description: `Poll interval ms (default ${DEFAULT_POLL_MS}).`,
      },
      matrix: {
        type: "array",
        minItems: 1,
        maxItems: MAX_MATRIX_VIEWPORTS,
        description: "Viewport matrix (agent tabs only).",
        items: {
          type: "object",
          properties: {
            name: { type: "string" },
            width: { type: "integer", minimum: 200, maximum: 4096 },
            height: { type: "integer", minimum: 200, maximum: 4096 },
            deviceScaleFactor: { type: "number", minimum: 0.5, maximum: 4 },
            mobile: { type: "boolean" },
          },
          required: ["width", "height"],
        },
      },
    },
    required: ["checks"],
  },
};

function hasTarget(item: Record<string, unknown>): boolean {
  return (
    (typeof item.selector === "string" && item.selector.trim().length > 0) ||
    (typeof item.uid === "number" && Number.isInteger(item.uid) && item.uid >= 1)
  );
}

function validateCheckItem(raw: unknown, index: number): string | undefined {
  if (!isPlainRecord(raw)) return `verify_page checks[${index}] 需为对象`;
  const unknown = Object.keys(raw).find((k) => !CHECK_ITEM_KEYS.has(k));
  if (unknown) return `verify_page checks[${index}] 不支持字段：${unknown}`;

  if (typeof raw.kind !== "string" || !VALID_KINDS.has(raw.kind)) {
    return `verify_page checks[${index}].kind 非法`;
  }
  const kind = raw.kind as VerifyCheckKind;
  if (raw.uid !== undefined && (typeof raw.uid !== "number" || !Number.isInteger(raw.uid) || raw.uid < 1)) {
    return `verify_page checks[${index}].uid 需为正整数`;
  }
  if (raw.selector !== undefined && (typeof raw.selector !== "string" || !raw.selector.trim())) {
    return `verify_page checks[${index}].selector 需为非空字符串`;
  }
  if (raw.selector !== undefined && raw.uid !== undefined) {
    return `verify_page checks[${index}] 的 selector 与 uid 不能同时指定`;
  }
  if (raw.message !== undefined && typeof raw.message !== "string") {
    return `verify_page checks[${index}].message 需为字符串`;
  }

  switch (kind) {
    case "element_visible":
    case "element_hidden":
    case "box_in_viewport":
      if (!hasTarget(raw)) return `verify_page checks[${index}] (${kind}) 需要 selector 或 uid`;
      break;
    case "text_present":
    case "text_absent":
      if (typeof raw.text !== "string" || raw.text.length === 0) {
        return `verify_page checks[${index}] (${kind}) 需要非空 text`;
      }
      break;
    case "url_matches":
      if (typeof raw.pattern !== "string" || !raw.pattern.trim()) {
        return `verify_page checks[${index}] (url_matches) 需要非空 pattern`;
      }
      break;
    case "value_equals":
      if (!hasTarget(raw)) return `verify_page checks[${index}] (value_equals) 需要 selector 或 uid`;
      if (typeof raw.value !== "string" && typeof raw.value !== "boolean") {
        return `verify_page checks[${index}] (value_equals) 需要字符串或布尔 value`;
      }
      break;
    case "attribute_equals":
      if (!hasTarget(raw)) return `verify_page checks[${index}] (attribute_equals) 需要 selector 或 uid`;
      if (typeof raw.attribute !== "string" || !raw.attribute.trim()) {
        return `verify_page checks[${index}] (attribute_equals) 需要非空 attribute`;
      }
      if (raw.value !== undefined && typeof raw.value !== "string" && typeof raw.value !== "boolean" && raw.value !== null) {
        return `verify_page checks[${index}] (attribute_equals) 的 value 需为 string | boolean | null`;
      }
      break;
    case "count_equals":
      if (typeof raw.selector !== "string" || !raw.selector.trim()) {
        return `verify_page checks[${index}] (count_equals) 需要非空 selector`;
      }
      if (typeof raw.count !== "number" || !Number.isInteger(raw.count) || raw.count < 0) {
        return `verify_page checks[${index}] (count_equals) 的 count 需为非负整数`;
      }
      break;
    case "css_equals":
      if (!hasTarget(raw)) return `verify_page checks[${index}] (css_equals) 需要 selector 或 uid`;
      if (typeof raw.property !== "string" || !raw.property.trim()) {
        return `verify_page checks[${index}] (css_equals) 需要非空 property`;
      }
      if (typeof raw.value !== "string") {
        return `verify_page checks[${index}] (css_equals) 需要字符串 value`;
      }
      break;
    case "no_horizontal_overflow":
      if (raw.tolerancePx !== undefined && (typeof raw.tolerancePx !== "number" || !Number.isFinite(raw.tolerancePx) || raw.tolerancePx < 0)) {
        return `verify_page checks[${index}].tolerancePx 需为非负数字`;
      }
      break;
    case "console_clean":
    case "network_clean":
      break;
  }
  return undefined;
}

export function validateVerifyPageArgs(args: Record<string, unknown>): string | undefined {
  const unknown = Object.keys(args).find((k) => !TOP_ARG_KEYS.has(k));
  if (unknown) return `verify_page 不支持参数：${unknown}`;

  if (!Array.isArray(args.checks) || args.checks.length === 0) {
    return "verify_page 需要非空 checks 数组";
  }
  if (args.checks.length > MAX_CHECKS) {
    return `verify_page checks 最多支持 ${MAX_CHECKS} 项`;
  }
  for (let i = 0; i < args.checks.length; i++) {
    const err = validateCheckItem(args.checks[i], i);
    if (err) return err;
  }

  if (args.timeoutMs !== undefined) {
    if (typeof args.timeoutMs !== "number" || !Number.isInteger(args.timeoutMs) || args.timeoutMs < 0 || args.timeoutMs > MAX_TIMEOUT_MS) {
      return `verify_page timeoutMs 需为 0-${MAX_TIMEOUT_MS} 的整数`;
    }
  }
  if (args.pollMs !== undefined) {
    if (typeof args.pollMs !== "number" || !Number.isInteger(args.pollMs) || args.pollMs < MIN_POLL_MS || args.pollMs > MAX_POLL_MS) {
      return `verify_page pollMs 需为 ${MIN_POLL_MS}-${MAX_POLL_MS} 的整数`;
    }
  }

  if (args.matrix !== undefined) {
    if (!Array.isArray(args.matrix) || args.matrix.length === 0) {
      return "verify_page matrix 需为非空数组";
    }
    if (args.matrix.length > MAX_MATRIX_VIEWPORTS) {
      return `verify_page matrix 最多支持 ${MAX_MATRIX_VIEWPORTS} 个视口`;
    }
    for (let i = 0; i < args.matrix.length; i++) {
      const vp = args.matrix[i];
      if (!isPlainRecord(vp)) return `verify_page matrix[${i}] 需为对象`;
      const unk = Object.keys(vp).find((k) => !MATRIX_ITEM_KEYS.has(k));
      if (unk) return `verify_page matrix[${i}] 不支持字段：${unk}`;
      if (typeof vp.width !== "number" || !Number.isInteger(vp.width) || vp.width < 200 || vp.width > 4096) {
        return `verify_page matrix[${i}].width 需为 200-4096 整数`;
      }
      if (typeof vp.height !== "number" || !Number.isInteger(vp.height) || vp.height < 200 || vp.height > 4096) {
        return `verify_page matrix[${i}].height 需为 200-4096 整数`;
      }
      if (vp.deviceScaleFactor !== undefined && (typeof vp.deviceScaleFactor !== "number" || !Number.isFinite(vp.deviceScaleFactor) || vp.deviceScaleFactor < 0.5 || vp.deviceScaleFactor > 4)) {
        return `verify_page matrix[${i}].deviceScaleFactor 需为 0.5-4`;
      }
      if (vp.mobile !== undefined && typeof vp.mobile !== "boolean") {
        return `verify_page matrix[${i}].mobile 需为布尔值`;
      }
      if (vp.name !== undefined && typeof vp.name !== "string") {
        return `verify_page matrix[${i}].name 需为字符串`;
      }
    }
  }
  return undefined;
}

export function summarizeVerifyPageArgs(args: Record<string, unknown>): string {
  const checks = Array.isArray(args.checks) ? args.checks : [];
  const kinds = [...new Set(checks.map((c) => (isPlainRecord(c) && typeof c.kind === "string" ? c.kind : "")).filter(Boolean))];
  const matrixLen = Array.isArray(args.matrix) ? args.matrix.length : 0;
  const suffix = matrixLen > 0 ? `，matrix=${matrixLen}` : "";
  return `断言验证（${checks.length} 项：${kinds.slice(0, 4).join(", ")}${kinds.length > 4 ? "…" : ""}${suffix}）`;
}

function matchUrlPattern(rawUrl: string, pattern: string): boolean {
  const regexMatch = pattern.match(/^\/(.+)\/([dgimsuvy]*)$/);
  if (regexMatch) {
    try {
      const re = new RegExp(regexMatch[1]!, regexMatch[2]);
      return re.test(rawUrl);
    } catch {
      return rawUrl.includes(pattern);
    }
  }
  if (rawUrl.includes(pattern)) return true;
  if (pattern.includes("*")) {
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    try {
      return new RegExp(`^${escaped}$`).test(rawUrl);
    } catch {
      return false;
    }
  }
  return false;
}

async function readRuntimeErrorsCount(
  host: VerifyToolHost,
  sessionId: string,
  ref: PageRef,
  page: Page,
): Promise<{ consoleErrors: number; networkErrors: number }> {
  try {
    const wb = host.builtinWebBrowser();
    const tabId = wb ? await host.builtinTabIdForPage(sessionId, ref, page) : undefined;
    if (wb && tabId) {
      const snap = await wb.agentDebugSnapshot(sessionId, tabId).catch(() => null);
      if (snap) {
        return {
          consoleErrors: countCurrentDocumentErrors(snap.consoleErrorEntries, snap.consoleErrors, snap.navigationId),
          networkErrors: countCurrentDocumentErrors(snap.netErrorEntries, snap.netErrors, snap.navigationId),
        };
      }
    } else if (!wb && host.pwDebug) {
      const [conSnap, netSnap] = await Promise.all([
        host.pwDebug.consoleSnapshot(page).catch(() => null),
        host.pwDebug.networkSnapshot(page).catch(() => null),
      ]);
      return {
        consoleErrors: conSnap ? countCurrentDocumentErrors(conSnap.consoleErrorEntries, conSnap.consoleErrors, conSnap.navigationId) : 0,
        networkErrors: netSnap ? countCurrentDocumentErrors(netSnap.netErrorEntries, netSnap.netErrors, netSnap.navigationId) : 0,
      };
    }
  } catch {
    // 采集读取失败时视为 0 并交由 DOM 断言独立判定。
  }
  return { consoleErrors: 0, networkErrors: 0 };
}

interface DomCheckEvalResult {
  passed: boolean;
  actual?: unknown;
  expected?: unknown;
  reason?: string;
}

async function evaluateUidCheck(
  cdp: CDPSession,
  ref: PageRef,
  spec: VerifyCheckSpec,
): Promise<DomCheckEvalResult> {
  const uid = spec.uid!;
  const key = ref.uidRegistry.resolve(uid);
  if (!key) {
    if (spec.kind === "element_hidden" || spec.kind === "text_absent") {
      return { passed: true, actual: "not_present" };
    }
    return { passed: false, reason: `uid=${uid} 不在最近一次 snapshot 中` };
  }
  const backendNodeId = Number(key.slice(key.lastIndexOf("_") + 1));
  if (!Number.isInteger(backendNodeId) || backendNodeId <= 0) {
    return { passed: false, reason: `uid=${uid} 节点编号无效` };
  }
  const resolved = (await cdp.send("DOM.resolveNode", { backendNodeId }).catch(() => ({}))) as {
    object?: { objectId?: string };
  };
  const objectId = resolved.object?.objectId;
  if (!objectId) {
    if (spec.kind === "element_hidden" || spec.kind === "text_absent") {
      return { passed: true, actual: "detached" };
    }
    return { passed: false, reason: `uid=${uid} 对应元素已脱离文档` };
  }

  try {
    const res = (await cdp.send("Runtime.callFunctionOn", {
      objectId,
      arguments: [{ value: spec }],
      functionDeclaration: `function (spec) {
        var node = this;
        var el = node && node.nodeType === 3 ? node.parentElement : (node && node.nodeType === 1 ? node : null);
        if (!el || el.isConnected === false) {
          if (spec.kind === "element_hidden" || spec.kind === "text_absent") return { passed: true, actual: "detached" };
          return { passed: false, reason: "元素已脱离文档" };
        }
        var win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
        var st = win.getComputedStyle ? win.getComputedStyle(el) : null;
        var rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
        var isVis = Boolean(
          st && st.display !== "none" && st.visibility !== "hidden" && Number(st.opacity) !== 0 && rect && rect.width > 0 && rect.height > 0
        );
        if (spec.kind === "element_visible") return { passed: isVis, expected: true, actual: isVis };
        if (spec.kind === "element_hidden") return { passed: !isVis, expected: false, actual: isVis };
        if (spec.kind === "box_in_viewport") {
          var vw = win.innerWidth || 0;
          var vh = win.innerHeight || 0;
          var inVp = Boolean(rect && rect.width > 0 && rect.height > 0 && rect.left >= 0 && rect.top >= 0 && rect.right <= vw && rect.bottom <= vh);
          return { passed: inVp, expected: { vw: vw, vh: vh }, actual: rect ? { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom } : null };
        }
        if (spec.kind === "text_present" || spec.kind === "text_absent") {
          var txt = el.textContent || "";
          var hit = txt.indexOf(spec.text || "") !== -1;
          return spec.kind === "text_present"
            ? { passed: hit, expected: spec.text, actual: hit ? spec.text : txt.slice(0, 120) }
            : { passed: !hit, expected: "absent", actual: hit ? spec.text : "absent" };
        }
        if (spec.kind === "value_equals") {
          var actualVal = (el.type === "checkbox" || el.type === "radio") ? Boolean(el.checked) : String(el.value !== undefined ? el.value : (el.textContent || ""));
          return { passed: actualVal === spec.value, expected: spec.value, actual: actualVal };
        }
        if (spec.kind === "attribute_equals") {
          var attr = el.getAttribute ? el.getAttribute(spec.attribute) : null;
          var want = spec.value === undefined ? "" : spec.value;
          var okAttr = typeof want === "boolean" ? (want ? attr !== null : attr === null) : attr === want;
          return { passed: okAttr, expected: want, actual: attr };
        }
        if (spec.kind === "css_equals") {
          var propVal = st ? st.getPropertyValue(spec.property) : "";
          var trimmed = propVal ? propVal.trim() : "";
          return { passed: trimmed === String(spec.value || "").trim(), expected: spec.value, actual: trimmed };
        }
        return { passed: false, reason: "uid 不支持断言类型：" + String(spec.kind) };
      }`,
      returnByValue: true,
    })) as { result?: { value?: DomCheckEvalResult } };
    return res.result?.value ?? { passed: false, reason: `uid=${uid} 断言求值失败` };
  } finally {
    await cdp.send("Runtime.releaseObject", { objectId }).catch(() => undefined);
  }
}

async function evaluateSelectorCheckBatch(
  page: Page,
  items: ReadonlyArray<{ index: number; spec: VerifyCheckSpec }>,
): Promise<Map<number, DomCheckEvalResult>> {
  const out = new Map<number, DomCheckEvalResult>();
  if (items.length === 0) return out;
  try {
    const raw = (await page.evaluate(
      `((batch) => {
      const findAllDeep = (root, query, limit = 200) => {
        const hits = [];
        const seen = new Set();
        const collect = (nodeRoot) => {
          try {
            nodeRoot.querySelectorAll(query).forEach((el) => {
              if (!seen.has(el) && hits.length < limit) {
                seen.add(el);
                hits.push(el);
              }
            });
          } catch {
            return;
          }
          const children = nodeRoot.children;
          if (!children) return;
          for (let i = 0; i < children.length && hits.length < limit; i++) {
            const child = children[i];
            if (child && child.shadowRoot) collect(child.shadowRoot);
            if (child) collect(child);
          }
        };
        collect(root);
        return hits;
      };

      const isVisible = (el) => {
        const st = window.getComputedStyle ? window.getComputedStyle(el) : null;
        if (!st || st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return Boolean(r && r.width > 0 && r.height > 0);
      };

      return batch.map(({ index, spec }) => {
        try {
          if (spec.kind === "no_horizontal_overflow") {
            const tol = typeof spec.tolerancePx === "number" ? spec.tolerancePx : 1;
            const docEl = document.documentElement;
            const sw = docEl ? docEl.scrollWidth : 0;
            const vw = window.innerWidth || (docEl ? docEl.clientWidth : 0);
            const overflow = Math.max(0, sw - vw);
            return {
              index,
              passed: overflow <= tol,
              expected: "scrollWidth <= innerWidth + " + tol,
              actual: { scrollWidth: sw, innerWidth: vw, overflowPx: overflow },
            };
          }

          if (spec.kind === "count_equals") {
            const matches = spec.selector ? findAllDeep(document, spec.selector, 500) : [];
            return {
              index,
              passed: matches.length === spec.count,
              expected: spec.count,
              actual: matches.length,
            };
          }

          if (spec.kind === "text_present" || spec.kind === "text_absent") {
            const wantText = spec.text || "";
            let textContent = "";
            if (spec.selector) {
              const first = findAllDeep(document, spec.selector, 1)[0];
              if (!first) {
                if (spec.kind === "text_absent") return { index, passed: true, actual: "selector_not_found" };
                return { index, passed: false, reason: "未找到选择器「" + spec.selector + "」" };
              }
              textContent = first.innerText ?? first.textContent ?? "";
            } else {
              textContent = document.body?.innerText ?? document.documentElement?.textContent ?? "";
            }
            const present = textContent.includes(wantText);
            return spec.kind === "text_present"
              ? { index, passed: present, expected: wantText, actual: present ? wantText : textContent.slice(0, 120) }
              : { index, passed: !present, expected: "absent", actual: present ? wantText : "absent" };
          }

          const el = spec.selector ? findAllDeep(document, spec.selector, 1)[0] : undefined;
          if (!el) {
            if (spec.kind === "element_hidden") return { index, passed: true, actual: "not_found" };
            return { index, passed: false, reason: "未找到选择器「" + (spec.selector ?? "") + "」" };
          }

          if (spec.kind === "element_visible") {
            const vis = isVisible(el);
            return { index, passed: vis, expected: true, actual: vis };
          }
          if (spec.kind === "element_hidden") {
            const vis = isVisible(el);
            return { index, passed: !vis, expected: false, actual: vis };
          }
          if (spec.kind === "box_in_viewport") {
            const r = el.getBoundingClientRect();
            const vw = window.innerWidth || 0;
            const vh = window.innerHeight || 0;
            const inVp = Boolean(r && r.width > 0 && r.height > 0 && r.left >= 0 && r.top >= 0 && r.right <= vw && r.bottom <= vh);
            return {
              index,
              passed: inVp,
              expected: { vw, vh },
              actual: { left: r.left, top: r.top, right: r.right, bottom: r.bottom },
            };
          }
          if (spec.kind === "value_equals") {
            const actualVal =
              el.type === "checkbox" || el.type === "radio"
                ? Boolean(el.checked)
                : String(el.value !== undefined ? el.value : el.textContent ?? "");
            return { index, passed: actualVal === spec.value, expected: spec.value, actual: actualVal };
          }
          if (spec.kind === "attribute_equals") {
            const attrVal = el.getAttribute(spec.attribute);
            const want = spec.value === undefined ? "" : spec.value;
            const okAttr = typeof want === "boolean" ? (want ? attrVal !== null : attrVal === null) : attrVal === want;
            return { index, passed: okAttr, expected: want, actual: attrVal };
          }
          if (spec.kind === "css_equals") {
            const st = window.getComputedStyle(el);
            const propVal = st.getPropertyValue(spec.property).trim();
            return {
              index,
              passed: propVal === String(spec.value ?? "").trim(),
              expected: spec.value,
              actual: propVal,
            };
          }
          return { index, passed: false, reason: "未知断言类型：" + spec.kind };
        } catch (err) {
          return { index, passed: false, reason: err instanceof Error ? err.message : String(err) };
        }
      });
    })`,
      items,
    )) as Array<DomCheckEvalResult & { index: number }>;

    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (item && typeof item.index === "number") {
          out.set(item.index, {
            passed: item.passed === true,
            ...(item.expected !== undefined ? { expected: item.expected } : {}),
            ...(item.actual !== undefined ? { actual: item.actual } : {}),
            ...(item.reason ? { reason: item.reason } : {}),
          });
        }
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    for (const item of items) {
      out.set(item.index, { passed: false, reason: msg });
    }
  }
  return out;
}

async function runSingleAssertionPass(
  host: VerifyToolHost,
  sessionId: string,
  ref: PageRef,
  page: Page,
  checks: readonly VerifyCheckSpec[],
): Promise<VerifyCheckOutcome[]> {
  const outcomes: Array<VerifyCheckOutcome | undefined> = new Array(checks.length);

  const needErrors = checks.some((c) => c.kind === "console_clean" || c.kind === "network_clean");
  const errorCounts = needErrors ? await readRuntimeErrorsCount(host, sessionId, ref, page) : undefined;

  const domSelectorItems: Array<{ index: number; spec: VerifyCheckSpec }> = [];
  const uidItems: Array<{ index: number; spec: VerifyCheckSpec }> = [];

  for (let i = 0; i < checks.length; i++) {
    const spec = checks[i]!;
    if (spec.kind === "url_matches") {
      const currentUrl = redactUrlForTool(page.url());
      const passed = matchUrlPattern(currentUrl, spec.pattern!);
      outcomes[i] = {
        index: i,
        kind: spec.kind,
        passed,
        target: currentUrl,
        expected: spec.pattern,
        actual: currentUrl,
        ...(spec.message ? { message: spec.message } : {}),
      };
    } else if (spec.kind === "console_clean") {
      const count = errorCounts?.consoleErrors ?? 0;
      outcomes[i] = {
        index: i,
        kind: spec.kind,
        passed: count === 0,
        expected: 0,
        actual: count,
        ...(count > 0 ? { reason: `当前文档存在 ${count} 条 console 错误` } : {}),
        ...(spec.message ? { message: spec.message } : {}),
      };
    } else if (spec.kind === "network_clean") {
      const count = errorCounts?.networkErrors ?? 0;
      outcomes[i] = {
        index: i,
        kind: spec.kind,
        passed: count === 0,
        expected: 0,
        actual: count,
        ...(count > 0 ? { reason: `当前文档存在 ${count} 条 4xx/5xx/失败网络请求` } : {}),
        ...(spec.message ? { message: spec.message } : {}),
      };
    } else if (typeof spec.uid === "number") {
      uidItems.push({ index: i, spec });
    } else {
      domSelectorItems.push({ index: i, spec });
    }
  }

  const [selMap] = await Promise.all([
    evaluateSelectorCheckBatch(page, domSelectorItems),
  ]);

  let cdp: CDPSession | undefined;
  if (uidItems.length > 0) {
    cdp = await host.cdpSession(ref, page);
  }
  for (const { index, spec } of uidItems) {
    const res = await evaluateUidCheck(cdp!, ref, spec);
    outcomes[index] = {
      index,
      kind: spec.kind,
      passed: res.passed,
      target: `uid=${spec.uid}`,
      ...(res.expected !== undefined ? { expected: res.expected } : {}),
      ...(res.actual !== undefined ? { actual: res.actual } : {}),
      ...(res.reason ? { reason: res.reason } : {}),
      ...(spec.message ? { message: spec.message } : {}),
    };
  }

  for (const { index, spec } of domSelectorItems) {
    const res = selMap.get(index) ?? { passed: false, reason: "未采集到 DOM 结果" };
    outcomes[index] = {
      index,
      kind: spec.kind,
      passed: res.passed,
      ...(spec.selector ? { target: spec.selector } : {}),
      ...(res.expected !== undefined ? { expected: res.expected } : {}),
      ...(res.actual !== undefined ? { actual: res.actual } : {}),
      ...(res.reason ? { reason: res.reason } : {}),
      ...(spec.message ? { message: spec.message } : {}),
    };
  }

  return outcomes.map((item, idx) => item ?? { index: idx, kind: checks[idx]!.kind, passed: false, reason: "未执行" });
}

async function runWithPolling(
  host: VerifyToolHost,
  sessionId: string,
  ref: PageRef,
  page: Page,
  checks: readonly VerifyCheckSpec[],
  timeoutMs: number,
  pollMs: number,
): Promise<VerifyCheckOutcome[]> {
  const deadline = Date.now() + timeoutMs;
  let results = await runSingleAssertionPass(host, sessionId, ref, page, checks);
  while (results.some((r) => !r.passed)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((r) => setTimeout(r, Math.min(pollMs, remaining)));
    results = await runSingleAssertionPass(host, sessionId, ref, page, checks);
  }
  return results;
}

async function enrichFailedAttribution(
  host: VerifyToolHost,
  page: Page,
  checks: readonly VerifyCheckSpec[],
  outcomes: VerifyCheckOutcome[],
): Promise<void> {
  if (!host.resolveSourceAttribution) return;
  for (let i = 0; i < outcomes.length; i++) {
    const out = outcomes[i]!;
    if (out.passed) continue;
    const spec = checks[i]!;
    if (!spec.selector && typeof spec.uid !== "number") continue;
    const attr = await host.resolveSourceAttribution(page, spec.selector, spec.uid).catch(() => undefined);
    if (attr?.componentName) out.componentName = cutText(attr.componentName, 80);
    if (attr?.sourceFile) out.sourceFile = cutText(attr.sourceFile, 160);
  }
}

function isUserInteractiveTab(host: VerifyToolHost, ref: PageRef, page: Page): boolean {
  if (host.isUserTab?.(ref, page)) return true;
  if (ref.origin === "builtin" && ref.builtinPageMeta.get(page)?.owner === "user") return true;
  return false;
}

async function readVerifyViewportEvidence(
  page: Page,
  ref: PageRef,
): Promise<{ width: number; height: number; deviceScaleFactor?: number; mobile?: boolean } | undefined> {
  const env = await probePageEnvironment(page);
  const vp = page.viewportSize?.();
  const width = env?.innerWidth ?? vp?.width ?? ref.emulation?.viewport?.width;
  const height = env?.innerHeight ?? vp?.height ?? ref.emulation?.viewport?.height;
  if (typeof width !== "number" || typeof height !== "number" || width <= 0 || height <= 0) {
    return undefined;
  }
  const dsf = env?.devicePixelRatio ?? ref.emulation?.viewport?.deviceScaleFactor;
  const mobile = ref.emulation?.viewport?.mobile;
  return {
    width,
    height,
    ...(typeof dsf === "number" ? { deviceScaleFactor: dsf } : {}),
    ...(typeof mobile === "boolean" ? { mobile } : {}),
  };
}

export async function runVerifyPageTool(
  host: VerifyToolHost,
  sessionId: string,
  ref: PageRef,
  page: Page,
  args: Record<string, unknown>,
): Promise<PageToolResult> {
  const err = validateVerifyPageArgs(args);
  if (err) return textResult(err, true);

  const checks = args.checks as VerifyCheckSpec[];
  const timeoutMs = typeof args.timeoutMs === "number" ? args.timeoutMs : DEFAULT_TIMEOUT_MS;
  const pollMs = typeof args.pollMs === "number" ? args.pollMs : DEFAULT_POLL_MS;
  const matrix = Array.isArray(args.matrix) ? (args.matrix as VerifyMatrixViewport[]) : undefined;

  if (matrix && matrix.length > 0 && isUserInteractiveTab(host, ref, page)) {
    return textResult(
      "FORBIDDEN_USER_TAB_MATRIX: verify_page matrix 会修改页面视口尺寸，严禁直接在用户标签页（owner=user）上执行；请先通过 new_page(isolatedContext=...) 或 agent 标签页执行响应式验证",
      true,
    );
  }

  const startedAt = Date.now();

  if (!matrix || matrix.length === 0) {
    const results = await runWithPolling(host, sessionId, ref, page, checks, timeoutMs, pollMs);
    const passed = results.every((r) => r.passed);
    if (!passed) await enrichFailedAttribution(host, page, checks, results);
    const viewport = await readVerifyViewportEvidence(page, ref);
    const payload = {
      passed,
      passedCount: results.filter((r) => r.passed).length,
      failedCount: results.filter((r) => !r.passed).length,
      totalChecks: results.length,
      durationMs: Date.now() - startedAt,
      url: redactUrlForTool(page.url()),
      ...(viewport ? { viewport } : {}),
      results,
      ...(!passed && host.recentFailureContext ? { recentActions: host.recentFailureContext(sessionId) } : {}),
    };
    const text = JSON.stringify(payload, null, 2);
    return textResult(
      host.payloadSpill?.spillPayloadResult(sessionId, "verify_page", text, BUDGET.evalResultMaxChars) ?? text,
    );
  }

  const prevEmulationViewport = ref.emulation?.viewport ? { ...ref.emulation.viewport } : undefined;
  const prevPageSize = page.viewportSize?.();
  const matrixResults: Array<{
    viewport: { width: number; height: number; name?: string; mobile?: boolean; deviceScaleFactor?: number };
    passed: boolean;
    passedCount: number;
    failedCount: number;
    results: VerifyCheckOutcome[];
  }> = [];

  try {
    for (const vp of matrix) {
      await host.setPageViewport(sessionId, ref, page, {
        width: vp.width,
        height: vp.height,
        ...(vp.deviceScaleFactor !== undefined ? { deviceScaleFactor: vp.deviceScaleFactor } : {}),
        ...(vp.mobile !== undefined ? { mobile: vp.mobile } : {}),
      });
      await page
        .evaluate(
          "(() => new Promise((r) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => r()) : r())))()",
        )
        .catch(() => undefined);
      const results = await runWithPolling(host, sessionId, ref, page, checks, timeoutMs, pollMs);
      const vpPassed = results.every((r) => r.passed);
      if (!vpPassed) await enrichFailedAttribution(host, page, checks, results);
      matrixResults.push({
        viewport: {
          width: vp.width,
          height: vp.height,
          ...(vp.name ? { name: vp.name } : {}),
          ...(vp.mobile !== undefined ? { mobile: vp.mobile } : {}),
          ...(vp.deviceScaleFactor !== undefined ? { deviceScaleFactor: vp.deviceScaleFactor } : {}),
        },
        passed: vpPassed,
        passedCount: results.filter((r) => r.passed).length,
        failedCount: results.filter((r) => !r.passed).length,
        results,
      });
    }
  } finally {
    try {
      if (prevEmulationViewport) {
        await host.setPageViewport(sessionId, ref, page, prevEmulationViewport);
      } else if (ref.origin === "builtin") {
        host.clearViewportOverride?.(sessionId, ref, page);
        if (host.isBackgroundAgentPage?.(sessionId, ref, page)) {
          host.applyBuiltinBackgroundViewport?.(sessionId, ref, page);
        } else {
          const cdp = await host.cdpSession(ref, page).catch(() => undefined);
          await cdp?.send("Emulation.clearDeviceMetricsOverride").catch(() => undefined);
        }
      } else if (prevPageSize && prevPageSize.width > 0 && prevPageSize.height > 0) {
        await host.setPageViewport(sessionId, ref, page, prevPageSize);
      } else {
        host.clearViewportOverride?.(sessionId, ref, page);
      }
    } catch {
      // 恢复原始视口尽力而为。
    }
  }

  const overallPassed = matrixResults.every((m) => m.passed);
  const payload = {
    passed: overallPassed,
    viewportsTested: matrixResults.length,
    failedViewports: matrixResults.filter((m) => !m.passed).length,
    durationMs: Date.now() - startedAt,
    url: redactUrlForTool(page.url()),
    matrixResults,
    ...(!overallPassed && host.recentFailureContext ? { recentActions: host.recentFailureContext(sessionId) } : {}),
  };
  const text = JSON.stringify(payload, null, 2);
  return textResult(
    host.payloadSpill?.spillPayloadResult(sessionId, "verify_page", text, BUDGET.evalResultMaxChars) ?? text,
  );
}
