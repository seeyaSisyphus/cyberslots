import { createHash } from "node:crypto";

import type { Page } from "playwright-core";

import { withTimeout } from "../util/async";
import { maskSensitiveInlineText, redactTextUrls } from "../util/urlRedact";
import { sanitizeTargetTitle, sanitizeTargetUrl } from "./actionTargetEcho";
import { invokePageFn } from "./pageEval";
import { isDegradedScreenshotUrl } from "./screenshotProvenance";
import type { PageToolResult } from "./toolResult";

export interface PageEnvironment {
  pageVisible?: boolean;
  documentVisible?: boolean;
  tabVisible?: boolean;
  innerWidth?: number;
  innerHeight?: number;
  devicePixelRatio?: number;
  readyState?: string;
  zeroViewport?: boolean;
  url?: string;
  title?: string;
  pageId?: string;
  navigationId?: number;
  degraded?: boolean;
  domNodeCount?: number;
  bodyTextLength?: number;
  domSignature?: string;
  domSignatureComplete?: boolean;
  domSignatureTruncated?: boolean;
}

export interface ProbePageEnvOptions {
  timeoutMs?: number;
  pageId?: string;
  navigationId?: number;
  tabVisible?: boolean;
}

/** 采集页面视觉与文档活性摘要，供截图/报错/导航验证统一溯源。 */
export const PAGE_ENV_PROBE_SCRIPT = `() => {
          const domNodeCount = document.getElementsByTagName("*").length;
          const bodyTextLength = (document.body?.innerText || "").trim().length;
          const docTitle = document.title || "";
          const href = location.href || "";
          const viewportW = window.innerWidth || 0;
          const viewportH = window.innerHeight || 0;
          let visualNodeCount = 0;
          let visualTextLength = 0;
          let visualChars = 0;
          let visualHash = 2166136261;
          let charsTruncated = false;
          const root = document.body || document.documentElement;
          const walker = root && typeof document.createTreeWalker === "function"
            ? document.createTreeWalker(root, 4, null)
            : null;
          let visited = 0;
          let textNode = walker ? walker.nextNode() : null;
          while (textNode && visited < 4000) {
            visited++;
            const text = (textNode.nodeValue || "").trim();
            if (text) {
              const parent = textNode.parentElement;
              const st = parent && typeof window.getComputedStyle === "function" ? window.getComputedStyle(parent) : null;
              if (!st || (st.display !== "none" && st.visibility !== "hidden")) {
                const range = document.createRange();
                range.selectNodeContents(textNode);
                const rects = typeof range.getClientRects === "function" ? Array.from(range.getClientRects()) : [];
                const intersects = rects.some((r) => r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < viewportH && r.left < viewportW);
                if (intersects) {
                  visualNodeCount++;
                  visualTextLength += text.length;
                  for (let j = 0; j < text.length; j++) {
                    if (visualChars >= 4000) {
                      charsTruncated = true;
                      break;
                    }
                    visualHash = Math.imul(visualHash ^ text.charCodeAt(j), 16777619);
                    visualChars++;
                  }
                }
                if (typeof range.detach === "function") range.detach();
              }
            }
            textNode = walker.nextNode();
          }
          const nodesTruncated = textNode !== null;
          const domSignature = visualNodeCount + ":" + visualTextLength + ":" + (visualHash >>> 0).toString(16);
          const domSignatureTruncated = nodesTruncated || charsTruncated;
          const domSignatureComplete = !domSignatureTruncated;
          return {
            pageVisible: document.visibilityState === "visible",
            documentVisible: document.visibilityState === "visible",
            innerWidth: window.innerWidth,
            innerHeight: window.innerHeight,
            devicePixelRatio: window.devicePixelRatio,
            readyState: document.readyState,
            url: href,
            title: docTitle,
            domNodeCount,
            bodyTextLength,
            domSignature,
            domSignatureComplete,
            domSignatureTruncated,
          };
        }`;

export async function probePageEnvironment(
  page: Page,
  optsOrTimeout: number | ProbePageEnvOptions = 350,
): Promise<PageEnvironment | undefined> {
  const opts: ProbePageEnvOptions =
    typeof optsOrTimeout === "number" ? { timeoutMs: optsOrTimeout } : optsOrTimeout;
  const timeoutMs = opts.timeoutMs ?? 350;
  try {
    const value = (await withTimeout(
      invokePageFn(page, PAGE_ENV_PROBE_SCRIPT),
      timeoutMs,
      "page environment probe timed out",
    )) as Partial<PageEnvironment> | undefined;
    if (!value || typeof value !== "object") return undefined;
    const innerWidth = finiteNonNegative(value.innerWidth);
    const innerHeight = finiteNonNegative(value.innerHeight);
    const rawUrl =
      typeof value.url === "string"
        ? value.url
        : typeof page.url === "function"
          ? page.url()
          : "";
    const redactedUrl = rawUrl ? sanitizeTargetUrl(rawUrl) : "";
    const degraded = rawUrl ? isDegradedScreenshotUrl(rawUrl) : false;
    const rawSig = typeof value.domSignature === "string" ? value.domSignature : "";
    const cleanSigBase = rawSig ? maskSensitiveInlineText(redactTextUrls(rawSig, "full")) : "";
    const urlHash = redactedUrl
      ? createHash("sha256").update(redactedUrl).digest("hex").slice(0, 12)
      : "";
    const domSignature = cleanSigBase
      ? (urlHash ? `${cleanSigBase}:${urlHash}` : cleanSigBase).slice(0, 180)
      : undefined;
    return {
      ...(typeof value.pageVisible === "boolean" ? { pageVisible: value.pageVisible } : {}),
      ...(typeof value.documentVisible === "boolean" ? { documentVisible: value.documentVisible } : {}),
      ...(typeof opts.tabVisible === "boolean" ? { tabVisible: opts.tabVisible } : {}),
      ...(innerWidth !== undefined ? { innerWidth } : {}),
      ...(innerHeight !== undefined ? { innerHeight } : {}),
      ...(typeof value.devicePixelRatio === "number" && Number.isFinite(value.devicePixelRatio)
        ? { devicePixelRatio: value.devicePixelRatio }
        : {}),
      ...(typeof value.readyState === "string" ? { readyState: value.readyState.slice(0, 32) } : {}),
      ...(innerWidth === 0 || innerHeight === 0 ? { zeroViewport: true } : {}),
      ...(redactedUrl ? { url: redactedUrl } : {}),
      ...(sanitizeTargetTitle(value.title) ? { title: sanitizeTargetTitle(value.title) } : {}),
      ...(opts.pageId ? { pageId: opts.pageId } : {}),
      ...(typeof opts.navigationId === "number" ? { navigationId: opts.navigationId } : {}),
      ...(degraded ? { degraded: true } : {}),
      ...(typeof value.domNodeCount === "number" && Number.isFinite(value.domNodeCount)
        ? { domNodeCount: value.domNodeCount }
        : {}),
      ...(typeof value.bodyTextLength === "number" && Number.isFinite(value.bodyTextLength)
        ? { bodyTextLength: value.bodyTextLength }
        : {}),
      ...(domSignature ? { domSignature, domSignatureComplete: value.domSignatureComplete !== false } : {}),
      ...(value.domSignatureTruncated === true ? { domSignatureTruncated: true } : {}),
    };
  } catch {
    return undefined;
  }
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function pageEnvironmentNote(env: PageEnvironment): string {
  return `[env] ${JSON.stringify(env)}`;
}

const SKIP_ERROR_ENV_PROBE = new WeakSet<PageToolResult>();
const SKIP_ERROR_CODE_SET = new Set([
  "EVAL_TIMEOUT",
  "DEGRADED_PAGE",
  "ORIGIN_MISMATCH",
  "CAPTURE_TIMEOUT",
  "HOST_LOCKED",
  "TARGET_MISMATCH",
  "SCREENSHOT_DOCUMENT_CHANGED",
  "OUTCOME_UNKNOWN",
  "PAGE_TARGET_MISMATCH",
  "PAGE_UNAVAILABLE",
  "PAGE_STALE",
  "PAGE_RESET",
  "POLICY_DENIED",
  "CERTIFICATE_FINGERPRINT_MISMATCH",
  "CERTIFICATE_ERROR_NOT_FOUND",
]);

/** 标记该错误回执严禁再注入实时页面探针（如源站漂移、审批目标变更、会话失效、对话框暂停或超时已自探）。 */
export function markSkipErrorEnvProbe(result: PageToolResult): PageToolResult {
  SKIP_ERROR_ENV_PROBE.add(result);
  return result;
}

export interface AppendErrorEnvOptions {
  skip?: boolean;
  pageId?: string;
}

export async function appendEnvironmentToErrorResult(
  result: PageToolResult,
  page: Page | undefined,
  opts?: AppendErrorEnvOptions,
): Promise<PageToolResult> {
  if (opts?.skip || SKIP_ERROR_ENV_PROBE.has(result) || !result.isError || !page || page.isClosed()) {
    return result;
  }
  const firstTextItem = result.content.find((item) => item.type === "text");
  if (firstTextItem && firstTextItem.type === "text") {
    const trimmed = firstTextItem.text.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const rec = parsed as Record<string, unknown>;
          if ("env" in rec && rec.env !== undefined) return result;
          if (typeof rec.errorCode === "string" && SKIP_ERROR_CODE_SET.has(rec.errorCode)) {
            return result;
          }
        }
      } catch {
        /* ignore */
      }
    }
  }
  const env = await probePageEnvironment(page, opts?.pageId ? { pageId: opts.pageId } : 350);
  if (!env) return result;
  let attached = false;
  const content = result.content.map((item) => {
    if (attached || item.type !== "text") return item;
    attached = true;
    const text = item.text.trim();
    if (text.startsWith("{") && text.endsWith("}")) {
      try {
        const parsed = JSON.parse(text) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const rec = parsed as Record<string, unknown>;
          if ("env" in rec && rec.env !== undefined) return item;
          return { ...item, text: JSON.stringify({ ...rec, env }, null, 2) };
        }
      } catch {
        /* 非 JSON 文本走统一后缀 */
      }
    }
    return { ...item, text: `${item.text}\n${pageEnvironmentNote(env)}` };
  });
  return { ...result, content };
}
