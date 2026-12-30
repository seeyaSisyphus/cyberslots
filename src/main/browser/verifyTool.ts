/**
 * verifyTool —— `verify_page` 声明式批量状态断言与多视口回归矩阵工具（tier: "read"）。
 *
 * 支持 13 类 DOM / URL / 视口 / 运行时干净度断言 + 有界重试轮询（timeoutMs/pollMs）+
 * 响应式 matrix（严格禁止在 builtin user tab 上更改用户窗口视口）。
 */

import type { CDPSession, Page } from "playwright-core";

import { cutText } from "@shared/text";
import { countCurrentDocumentErrors } from "../util/documentEvidence";
import { redactUrlForTool } from "../util/urlRedact";
import { sanitizeTargetTitle } from "./actionTargetEcho";
import type { WebBrowserService } from "../webbrowser/WebBrowserService";
import { BUDGET } from "./budget";
import { resolveUidObjectId, SnapshotTargetStaleError } from "./browserDomTools";
import { probePageEnvironment } from "./pageEnvironment";
import { invokePageFn } from "./pageEval";
import type { PageRuntimeSession } from "./pageRuntimeSession";
import { getPinnedPageViewport } from "./pageRuntime";
import type { PayloadSpiller } from "./payloadSpill";
import type { PwDebugCollectorLike } from "./pwDebugCollector";
import { textResult, type PageToolResult } from "./toolResult";
import { L } from "../i18n";
import {
  VERIFY_DEFAULT_POLL_MS,
  VERIFY_DEFAULT_TIMEOUT_MS,
} from "./toolDefs/extendedToolDefs";
import {
  summarizeVerifyPageArgs,
  validateVerifyPageArgs,
  type VerifyCheckKind,
} from "./toolArgSpecs/verifyArgs";
export { VERIFY_PAGE_TOOL_DEF } from "./toolDefs";
export { summarizeVerifyPageArgs, validateVerifyPageArgs, type VerifyCheckKind };

const DEFAULT_TIMEOUT_MS = VERIFY_DEFAULT_TIMEOUT_MS;
const DEFAULT_POLL_MS = VERIFY_DEFAULT_POLL_MS;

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
  errorCode?: "SNAPSHOT_STALE";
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
  cdpSession(ref: PageRuntimeSession, page: Page): Promise<CDPSession>;
  builtinWebBrowser(): WebBrowserService | undefined;
  builtinTabIdForPage(sessionId: string, ref: PageRuntimeSession, page: Page): Promise<string | undefined>;
  readonly pwDebug?: PwDebugCollectorLike;
  setPageViewport(
    sessionId: string,
    ref: PageRuntimeSession,
    page: Page,
    opts: { width: number; height: number; deviceScaleFactor?: number; mobile?: boolean },
  ): Promise<void>;
  clearViewportOverride?: (sessionId: string, ref: PageRuntimeSession, page: Page) => boolean | void | Promise<boolean | void>;
  isBackgroundAgentPage?: (sessionId: string, ref: PageRuntimeSession, page: Page) => boolean;
  applyBuiltinBackgroundViewport?: (sessionId: string, ref: PageRuntimeSession, page: Page) => void;
  isUserTab?: (ref: PageRuntimeSession, page: Page) => boolean;
  resolveSourceAttribution?: (
    page: Page,
    selector?: string,
    uid?: number,
  ) => Promise<VerifySourceAttribution | undefined>;
  recentFailureContext?: (sessionId: string) => unknown;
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

type RuntimeErrorsCountResult =
  | { unavailable: false; consoleErrors: number; networkErrors: number }
  | { unavailable: true; reason: string };

async function readRuntimeErrorsCount(
  host: VerifyToolHost,
  sessionId: string,
  ref: PageRuntimeSession,
  page: Page,
): Promise<RuntimeErrorsCountResult> {
  try {
    const wb = host.builtinWebBrowser();
    const tabId = wb ? await host.builtinTabIdForPage(sessionId, ref, page) : undefined;
    if (wb && tabId) {
      const snap = await wb.agentDebugSnapshot(sessionId, tabId);
      if (!snap) {
        return {
          unavailable: true,
          reason: L("调试快照不可用（页签可能已回收或受保护）", "Debug snapshot unavailable (tab may be recycled or tainted)"),
        };
      }
      return {
        unavailable: false,
        consoleErrors: countCurrentDocumentErrors(snap.consoleErrorEntries, snap.consoleErrors, snap.navigationId),
        networkErrors: countCurrentDocumentErrors(snap.netErrorEntries, snap.netErrors, snap.navigationId),
      };
    }
    if (!wb && host.pwDebug) {
      const [conSnap, netSnap] = await Promise.all([
        host.pwDebug.consoleSnapshot(page),
        host.pwDebug.networkSnapshot(page),
      ]);
      if (!conSnap || !netSnap) {
        return {
          unavailable: true,
          reason: L("调试快照不可用（页面采集器未就绪或已关闭）", "Debug snapshot unavailable (collector not ready or page closed)"),
        };
      }
      return {
        unavailable: false,
        consoleErrors: countCurrentDocumentErrors(conSnap.consoleErrorEntries, conSnap.consoleErrors, conSnap.navigationId),
        networkErrors: countCurrentDocumentErrors(netSnap.netErrorEntries, netSnap.netErrors, netSnap.navigationId),
      };
    }
    return {
      unavailable: true,
      reason: L("当前宿主未提供运行时错误采集器", "No runtime error collector is available for this host"),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      unavailable: true,
      reason: L(`读取运行时错误证据失败：${msg}`, `Failed to read runtime error evidence: ${msg}`),
    };
  }
}

interface DomCheckEvalResult {
  passed: boolean;
  actual?: unknown;
  expected?: unknown;
  reason?: string;
  errorCode?: "SNAPSHOT_STALE";
}

async function evaluateUidCheck(
  cdp: CDPSession,
  ref: PageRuntimeSession,
  spec: VerifyCheckSpec,
): Promise<DomCheckEvalResult> {
  const uid = spec.uid!;
  let objectId: string;
  try {
    objectId = await resolveUidObjectId(ref, cdp, uid);
  } catch (err) {
    if (err instanceof SnapshotTargetStaleError) {
      return { passed: false, errorCode: "SNAPSHOT_STALE", reason: err.message };
    }
    return {
      passed: false,
      reason: L(`uid=${uid} 节点解析失败`, `Failed to resolve node for uid=${uid}`),
    };
  }

  const uidMsgs = {
    detached: L("元素已脱离文档", "Element detached from document"),
    unsupportedKind: L("uid 不支持断言类型：", "Unsupported assertion kind for uid: "),
  };

  try {
    const res = (await cdp.send("Runtime.callFunctionOn", {
      objectId,
      arguments: [{ value: spec }, { value: uidMsgs }],
      functionDeclaration: `function (spec, msgs) {
        msgs = msgs || {};
        var node = this;
        var el = node && node.nodeType === 3 ? node.parentElement : (node && node.nodeType === 1 ? node : null);
        if (!el || el.isConnected === false) {
          if (spec.kind === "element_hidden" || spec.kind === "text_absent") return { passed: true, actual: "detached" };
          return { passed: false, reason: msgs.detached || "Element detached" };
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
        return { passed: false, reason: (msgs.unsupportedKind || "Unsupported assertion kind: ") + String(spec.kind) };
      }`,
      returnByValue: true,
    })) as { result?: { value?: DomCheckEvalResult } };
    return res.result?.value ?? {
      passed: false,
      reason: L(`uid=${uid} 断言求值失败`, `Failed to evaluate assertion for uid=${uid}`),
    };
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
  const batchMsgs = {
    selNotFound: L("未找到选择器「{sel}」", 'Selector not found: "{sel}"'),
    unknownKind: L("未知断言类型：", "Unknown assertion kind: "),
  };
  try {
    const raw = (await invokePageFn<Array<DomCheckEvalResult & { index: number }>>(
      page,
      `({ batch, msgs }) => {
      msgs = msgs || {};
      // Single-pass root collector: visits each element and open shadowRoot ONCE (O(N)),
      // avoiding O(N*depth) repeated querySelectorAll on every ancestor.
      // Semantics: main document + open shadow roots (does not pierce iframe documents).
      const collectDeepRoots = (root) => {
        const roots = [];
        const stack = [root];
        while (stack.length > 0) {
          const cur = stack.pop();
          if (!cur) continue;
          roots.push(cur);
          const all = cur.querySelectorAll ? cur.querySelectorAll("*") : [];
          for (let i = 0; i < all.length; i++) {
            const el = all[i];
            if (el && el.shadowRoot) stack.push(el.shadowRoot);
          }
        }
        return roots;
      };

      const parseSelectorError = (err) => ({
        __csInvalidSelector: true,
        message: err && err.message ? String(err.message) : String(err),
      });

      const findAllDeep = (root, query, limit = 200) => {
        const hits = [];
        const seen = new Set();
        const roots = collectDeepRoots(root);
        for (let r = 0; r < roots.length && hits.length < limit; r++) {
          let list;
          try {
            list = roots[r].querySelectorAll(query);
          } catch (err) {
            throw parseSelectorError(err);
          }
          for (let i = 0; i < list.length && hits.length < limit; i++) {
            const el = list[i];
            if (!seen.has(el)) {
              seen.add(el);
              hits.push(el);
            }
          }
        }
        return hits;
      };

      const countAllDeep = (root, query) => {
        const seen = new Set();
        const roots = collectDeepRoots(root);
        for (let r = 0; r < roots.length; r++) {
          let list;
          try {
            list = roots[r].querySelectorAll(query);
          } catch (err) {
            throw parseSelectorError(err);
          }
          for (let i = 0; i < list.length; i++) {
            seen.add(list[i]);
          }
        }
        return seen.size;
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
            const actualCount = spec.selector ? countAllDeep(document, spec.selector) : 0;
            return {
              index,
              passed: actualCount === spec.count,
              expected: spec.count,
              actual: actualCount,
            };
          }

          if (spec.kind === "text_present" || spec.kind === "text_absent") {
            const wantText = spec.text || "";
            let textContent = "";
            if (spec.selector) {
              const first = findAllDeep(document, spec.selector, 1)[0];
              if (!first) {
                if (spec.kind === "text_absent") return { index, passed: true, actual: "selector_not_found" };
                return { index, passed: false, reason: (msgs.selNotFound || "Selector not found: {sel}").replace("{sel}", spec.selector) };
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
            return { index, passed: false, reason: (msgs.selNotFound || "Selector not found: {sel}").replace("{sel}", spec.selector ?? "") };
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
          return { index, passed: false, reason: (msgs.unknownKind || "Unknown assertion kind: ") + spec.kind };
        } catch (err) {
          if (err && typeof err === "object" && err.__csInvalidSelector) {
            return {
              index,
              passed: false,
              reason: "invalid_selector: " + (err.message || "Invalid CSS selector"),
            };
          }
          return { index, passed: false, reason: err instanceof Error ? err.message : String(err) };
        }
      });
    }`,
      { batch: items, msgs: batchMsgs },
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
  ref: PageRuntimeSession,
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
      if (errorCounts?.unavailable) {
        outcomes[i] = {
          index: i,
          kind: spec.kind,
          passed: false,
          expected: 0,
          actual: "evidence_unavailable",
          reason: `evidence_unavailable: ${errorCounts.reason}`,
          ...(spec.message ? { message: spec.message } : {}),
        };
      } else {
        const count = errorCounts?.consoleErrors ?? 0;
        outcomes[i] = {
          index: i,
          kind: spec.kind,
          passed: count === 0,
          expected: 0,
          actual: count,
          ...(count > 0
            ? {
                reason: L(
                  `当前文档存在 ${count} 条 console 错误`,
                  `Current document has ${count} console error(s)`,
                ),
              }
            : {}),
          ...(spec.message ? { message: spec.message } : {}),
        };
      }
    } else if (spec.kind === "network_clean") {
      if (errorCounts?.unavailable) {
        outcomes[i] = {
          index: i,
          kind: spec.kind,
          passed: false,
          expected: 0,
          actual: "evidence_unavailable",
          reason: `evidence_unavailable: ${errorCounts.reason}`,
          ...(spec.message ? { message: spec.message } : {}),
        };
      } else {
        const count = errorCounts?.networkErrors ?? 0;
        outcomes[i] = {
          index: i,
          kind: spec.kind,
          passed: count === 0,
          expected: 0,
          actual: count,
          ...(count > 0
            ? {
                reason: L(
                  `当前文档存在 ${count} 条 4xx/5xx/失败网络请求`,
                  `Current document has ${count} 4xx/5xx/failed network request(s)`,
                ),
              }
            : {}),
          ...(spec.message ? { message: spec.message } : {}),
        };
      }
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
      ...(res.errorCode ? { errorCode: res.errorCode } : {}),
      ...(spec.message ? { message: spec.message } : {}),
    };
  }

  for (const { index, spec } of domSelectorItems) {
    const res = selMap.get(index) ?? { passed: false, reason: L("未采集到 DOM 结果", "No DOM result collected") };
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

  return outcomes.map((item, idx) =>
    item ?? { index: idx, kind: checks[idx]!.kind, passed: false, reason: L("未执行", "Not executed") },
  );
}

async function runWithPolling(
  host: VerifyToolHost,
  sessionId: string,
  ref: PageRuntimeSession,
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
    if (out.passed || out.errorCode === "SNAPSHOT_STALE") continue;
    const spec = checks[i]!;
    if (!spec.selector && typeof spec.uid !== "number") continue;
    const attr = await host.resolveSourceAttribution(page, spec.selector, spec.uid).catch(() => undefined);
    if (attr?.componentName) out.componentName = cutText(attr.componentName, 80);
    if (attr?.sourceFile) out.sourceFile = cutText(attr.sourceFile, 160);
  }
}

function isUserInteractiveTab(host: VerifyToolHost, ref: PageRuntimeSession, page: Page): boolean {
  if (host.isUserTab?.(ref, page)) return true;
  if (ref.bucket.origin === "builtin" && ref.bucket.builtinPageMeta.get(page)?.owner === "user") return true;
  return false;
}

async function readVerifyViewportEvidence(
  page: Page,
  ref: PageRuntimeSession,
): Promise<{ width: number; height: number; deviceScaleFactor?: number; mobile?: boolean } | undefined> {
  const env = await probePageEnvironment(page);
  const vp = page.viewportSize?.();
  const pinnedVp = getPinnedPageViewport(ref, page);
  const width = env?.innerWidth ?? vp?.width ?? pinnedVp?.width;
  const height = env?.innerHeight ?? vp?.height ?? pinnedVp?.height;
  if (typeof width !== "number" || typeof height !== "number" || width <= 0 || height <= 0) {
    return undefined;
  }
  const dsf = env?.devicePixelRatio ?? pinnedVp?.deviceScaleFactor;
  const mobile = pinnedVp?.mobile;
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
  ref: PageRuntimeSession,
  page: Page,
  args: Record<string, unknown>,
  opts?: { pageId?: string },
): Promise<PageToolResult> {
  const err = validateVerifyPageArgs(args);
  if (err) return textResult(err, true);

  const checks = args.checks as VerifyCheckSpec[];
  const timeoutMs = typeof args.timeoutMs === "number" ? args.timeoutMs : DEFAULT_TIMEOUT_MS;
  const pollMs = typeof args.pollMs === "number" ? args.pollMs : DEFAULT_POLL_MS;
  const matrix = Array.isArray(args.matrix) ? (args.matrix as VerifyMatrixViewport[]) : undefined;

  if (matrix && matrix.length > 0 && isUserInteractiveTab(host, ref, page)) {
    return textResult(
      L(
        "FORBIDDEN_USER_TAB_MATRIX: verify_page matrix 会修改页面视口尺寸，严禁直接在用户标签页（owner=user）上执行；请先通过 new_page(isolatedContext=...) 或 agent 标签页执行响应式验证",
        "FORBIDDEN_USER_TAB_MATRIX: verify_page matrix changes the page viewport size and is forbidden on user tabs (owner=user); run responsive verification via new_page(isolatedContext=...) or an agent tab first",
      ),
      true,
    );
  }

  const startedAt = Date.now();

  if (!matrix || matrix.length === 0) {
    const results = await runWithPolling(host, sessionId, ref, page, checks, timeoutMs, pollMs);
    const passed = results.every((r) => r.passed);
    if (!passed) await enrichFailedAttribution(host, page, checks, results);
    const viewport = await readVerifyViewportEvidence(page, ref);
    const title = sanitizeTargetTitle(ref.pageTitle);
    const payload = {
      ...(opts?.pageId ? { pageId: opts.pageId } : {}),
      ...(title ? { title } : {}),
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
      (await host.payloadSpill?.spillPayloadResult(sessionId, "verify_page", text, BUDGET.evalResultMaxChars, {
        pageId: opts?.pageId,
      })) ?? text,
    );
  }

  const rawPrevVp = getPinnedPageViewport(ref, page);
  const prevEmulationViewport = rawPrevVp ? { ...rawPrevVp } : undefined;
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
      } else if (ref.bucket.origin === "builtin") {
        const handled = await host.clearViewportOverride?.(sessionId, ref, page);
        if (host.isBackgroundAgentPage?.(sessionId, ref, page)) {
          host.applyBuiltinBackgroundViewport?.(sessionId, ref, page);
        } else if (handled !== true) {
          const cdp = await host.cdpSession(ref, page).catch(() => undefined);
          await cdp?.send("Emulation.clearDeviceMetricsOverride").catch(() => undefined);
        }
      } else if (prevPageSize && prevPageSize.width > 0 && prevPageSize.height > 0) {
        await host.setPageViewport(sessionId, ref, page, prevPageSize);
      } else {
        const handled = await host.clearViewportOverride?.(sessionId, ref, page);
        if (handled !== true) {
          const cdp = await host.cdpSession(ref, page).catch(() => undefined);
          await cdp?.send("Emulation.clearDeviceMetricsOverride").catch(() => undefined);
        }
      }
    } catch {
      // 恢复原始视口尽力而为。
    }
  }

  const overallPassed = matrixResults.every((m) => m.passed);
  const title = sanitizeTargetTitle(ref.pageTitle);
  const payload = {
    ...(opts?.pageId ? { pageId: opts.pageId } : {}),
    ...(title ? { title } : {}),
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
    (await host.payloadSpill?.spillPayloadResult(sessionId, "verify_page", text, BUDGET.evalResultMaxChars, {
      pageId: opts?.pageId,
    })) ?? text,
  );
}
