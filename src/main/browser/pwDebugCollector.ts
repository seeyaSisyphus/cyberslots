/**
 * Playwright（managed / everyday / app）模式的调试数据采集器（Deliverable 5）。
 *
 * 与 builtin 模式的 WebBrowserService 调试缓冲（ConsoleBufferSnapshot / NetworkBufferSnapshot）
 * 对齐同一输出结构与脱敏边界，复用 `dataTools.ts` + `policy.ts` 的脱敏、过滤、切片与
 * payloadSpill 管线：
 *  - `console` / `consoleErrors`（最多 300 条全量 / 100 条带时间戳错误 / 20 条摘要）
 *  - `network` / `netErrors`（最多 1000 条网络请求 / 100 条带时间戳错误 / 20 条摘要）
 *  - `includeBody` 时惰性通过 `Response.body()` 现取正文（受单条 2s 超时 + 二进制/类型守卫约束）
 *
 * 隐私与生命周期边界：
 *  - 本模块不向日志写入任何响应正文、storage 值或未脱敏 URL；
 *  - `WeakMap<Page, PageDebugBucket>` + `close` 自动摘除监听，并在 `detachAll` 时清全量引用。
 */

import type { ConsoleMessage, Frame, Page, Request, Response, WebSocket } from "playwright-core";
import { fmtBytes, fmtSeconds } from "@shared/format";
import { maskSensitiveInlineText } from "@shared/sensitiveText";
import { cutDetachedText, cutTail, cutText, detachDisplayText } from "@shared/text";
import type { WebConsoleEntry, WebNetworkEntry } from "@shared/webBrowser";

import type { NetBodyFailure } from "../webbrowser/netBodyFetch";
import { decodeStrictUtf8Text, effectiveResponseMime } from "../util/responseBodyText";
import {
  hashEvidenceUrl,
  makeConsoleErrorFingerprint,
  makeEvidenceErrorTag,
  recordPartialClearCutoff,
  type WebEvidenceProjection,
} from "../util/evidenceProjection";
import { withDeadline } from "../util/async";
import type { DocumentScoped } from "../util/documentEvidence";
import { redactAndCutDetached, redactTextUrls, redactUrlForTool, stripUrlSensitive } from "../util/urlRedact";
import type {
  ConsoleBufferSnapshot,
  ErrorEntryInput,
  NetworkBodyOutcome,
  NetworkBufferSnapshot,
  NetworkRequestTiming,
} from "./dataTools";
import { BUDGET } from "./budget";
import { redactPostDataLike } from "./policyRedaction";
import { maskExtraSensitivePostKeys } from "./policyRedaction";
import { L } from "../i18n";

const NET_BODY_TIMEOUT_MS = 2_000;
const PW_TEXT_MIME_RE = /(json|text|html|xml|javascript|ecmascript|css|csv|graphql|yaml|x-www-form-urlencoded)/i;

function isTextMime(mime: string): boolean {
  return PW_TEXT_MIME_RE.test(mime);
}

function bodyFailureText(failure: NetBodyFailure): string {
  const clip = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 120);
  switch (failure.code) {
    case "entry-evicted":
      return L(
        "条目已滑出采集缓冲或页面已导航；需要正文请重新触发该请求",
        "Entry evicted from capture buffer or page navigated; re-trigger the request if body is needed",
      );
    case "still-loading":
      return L(
        "请求仍在加载（未收到 loadingFinished）；稍后重试",
        "Request is still loading (loadingFinished not received); retry later",
      );
    case "type-unsupported":
      return L("该请求类型不提供正文", "Response body is not available for this request type");
    case "binary":
      return L(
        `二进制响应（mime ${failure.detail ?? "unknown"}），正文不回传`,
        `Binary response (mime ${failure.detail ?? "unknown"}); body omitted`,
      );
    case "timeout":
      return L(
        `取正文超时（${NET_BODY_TIMEOUT_MS / 1000}s），已跳过该条`,
        `Fetching body timed out (${NET_BODY_TIMEOUT_MS / 1000}s); entry skipped`,
      );
    case "cdp-error":
      return L(
        `CDP 错误：${clip(maskSensitiveInlineText(redactTextUrls(failure.detail ?? "unknown", "error")))}`,
        `CDP error: ${clip(maskSensitiveInlineText(redactTextUrls(failure.detail ?? "unknown", "error")))}`,
      );
    case "request-failed":
      return L(
        `请求失败：${clip(maskSensitiveInlineText(redactTextUrls(failure.detail ?? "unknown", "error")))}`,
        `Request failed: ${clip(maskSensitiveInlineText(redactTextUrls(failure.detail ?? "unknown", "error")))}`,
      );
    default:
      return L("正文不可用", "Response body unavailable");
  }
}

const CONSOLE_LOG_CAP = 300;
const CONSOLE_ERROR_ENTRY_CAP = 100;
const CONSOLE_ERROR_SUMMARY_CAP = 20;
const CONSOLE_TEXT_MAX_CHARS = 1024;
const ERROR_TEXT_MAX_CHARS = 512;
const NET_LOG_CAP = 1000;
const NET_ERROR_ENTRY_CAP = 100;
const NET_ERROR_SUMMARY_CAP = 20;
const POST_DATA_MAX_CHARS = 8192;
const PW_WS_STREAM_MAX_BYTES = 512 * 1024;
const PW_WS_TOTAL_BYTES_BUDGET = 8 * 1024 * 1024;
const UNSUPPORTED_BODY_TYPES = new Set(["image", "font", "media", "preflight", "eventsource"]);

export interface PwConsoleSnapshot extends ConsoleBufferSnapshot {
  consoleErrors: string[];
  consoleErrorEntries: ErrorEntryInput[];
}

export interface PwNetworkSnapshot extends NetworkBufferSnapshot {
  netErrors: string[];
  netErrorEntries: ErrorEntryInput[];
}

export interface PwDebugCollectorLike {
  ensureAttached(page: Page): void;
  detach(page: Page): void;
  consoleSnapshot(page: Page): Promise<PwConsoleSnapshot | null>;
  networkSnapshot(page: Page): Promise<PwNetworkSnapshot | null>;
  networkBodies(page: Page, ids: readonly string[]): Promise<Map<string, NetworkBodyOutcome>>;
  clear(page: Page, target: "console" | "network" | "all", upToTs?: number): boolean;
  /** 同步读取当前已提交主帧文档代次（供异步取体 / SourceMap 等待后的同源跨导航复核）。 */
  currentNavigationId?(page: Page): number | undefined;
  /** 静态 HTML 注入（Page.setDocumentContent）成功后显式推进文档代次。 */
  advanceSyntheticDocumentSeq?(page: Page): number | undefined;
}

interface PwWsFrameRecord {
  text: string;
  bytes: number;
  isDataFrame: boolean;
}

interface PwWsStream {
  frames: PwWsFrameRecord[];
  totalBytes: number;
  capturedFrames: number;
  retainedDataFrames: number;
  truncated: boolean;
}

interface PageDebugBucket {
  documentSeq: number;
  pendingDocumentSeq?: number;
  pendingDocumentRequest?: Request;
  consoleLog: Array<DocumentScoped<WebConsoleEntry>>;
  consoleLogEvictedSeq?: number;
  consoleSeq: number;
  consoleErrorSeq: number;
  consoleClearVersion?: number;
  consoleLastPartialClearCutoff?: number;
  consoleEvictedSeq?: number;
  consoleErrors: string[];
  consoleErrorEntries: ErrorEntryInput[];
  netLog: Array<DocumentScoped<WebNetworkEntry>>;
  liveNet: Set<WebNetworkEntry>;
  netSeq: number;
  networkClearVersion?: number;
  networkLastPartialClearCutoff?: number;
  netEvictedSeq?: number;
  netAbortedIds?: Set<string>;
  netErrors: string[];
  netErrorEntries: ErrorEntryInput[];
  reqEntries: WeakMap<Request, DocumentScoped<WebNetworkEntry>>;
  responses: Map<string, Response>;
  finishedNet: Set<string>;
  netTimings: Map<string, NetworkRequestTiming>;
  wsStreams: Map<string, PwWsStream>;
  wsBodyBytes: number;
  wsClosed: Set<string>;
  wsOffs: Array<() => void>;
  detached: boolean;
  off: () => void;
}

function eventDocumentSeq(bucket: PageDebugBucket): number {
  return bucket.pendingDocumentSeq ?? bucket.documentSeq;
}

function safeInitiatorType(req: Request): "navigation" | "other" {
  try {
    if (typeof (req as { isNavigationRequest?: unknown }).isNavigationRequest === "function") {
      return req.isNavigationRequest() ? "navigation" : "other";
    }
  } catch {
    /* noop */
  }
  return req.resourceType() === "document" ? "navigation" : "other";
}

function reclassifyPendingDocument(bucket: PageDebugBucket): void {
  const pending = bucket.pendingDocumentSeq;
  if (pending === undefined) return;
  const unknown = (entry: { navigationId?: number }): void => {
    if (entry.navigationId === pending) entry.navigationId = 0;
  };
  for (const entry of bucket.consoleLog) unknown(entry);
  for (const entry of bucket.consoleErrorEntries) unknown(entry);
  for (const entry of bucket.netLog) unknown(entry);
  for (const entry of bucket.netErrorEntries) unknown(entry);
}

function round1Ms(n: number): number {
  return Math.round(n * 10) / 10;
}

function recordPwTiming(bucket: PageDebugBucket, id: string, req: Request): void {
  try {
    if (typeof req.timing !== "function") return;
    const t = req.timing();
    if (!t || typeof t !== "object") return;
    const out: NetworkRequestTiming = {};
    if (t.domainLookupStart >= 0 && t.domainLookupEnd >= t.domainLookupStart) {
      out.dnsMs = round1Ms(t.domainLookupEnd - t.domainLookupStart);
    }
    if (t.secureConnectionStart >= 0 && t.connectEnd >= t.secureConnectionStart) {
      out.tlsMs = round1Ms(t.connectEnd - t.secureConnectionStart);
    }
    if (t.connectStart >= 0 && t.connectEnd >= t.connectStart) {
      const tcpEnd = t.secureConnectionStart >= t.connectStart ? t.secureConnectionStart : t.connectEnd;
      out.tcpMs = round1Ms(Math.max(0, tcpEnd - t.connectStart));
    }
    if (t.requestStart >= 0 && t.responseStart >= t.requestStart) {
      out.waitTtfbMs = round1Ms(t.responseStart - t.requestStart);
    }
    if (t.responseStart >= 0 && t.responseEnd >= t.responseStart) {
      out.downloadMs = round1Ms(t.responseEnd - t.responseStart);
    }
    if (t.responseEnd >= 0) out.totalMs = round1Ms(t.responseEnd);
    if (Object.keys(out).length > 0) bucket.netTimings.set(id, out);
  } catch {
    /* ignore mock request without timing() */
  }
}

function trimMaskedTailUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return detachDisplayText(text);
  let lo = 0;
  let hi = Math.min(text.length, maxBytes);
  let best = "";
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = cutTail(text, mid);
    if (Buffer.byteLength(candidate, "utf8") <= maxBytes) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return detachDisplayText(best);
}

function formatPwWsPayload(dir: "sent" | "received", payload: string | Buffer): string {
  if (Buffer.isBuffer(payload)) {
    const b64 = payload.toString("base64");
    return `[${dir}] Binary ${fmtBytes(payload.byteLength)} (base64)\n${b64}`;
  }
  const str = String(payload ?? "");
  const rawBytes = Buffer.byteLength(str, "utf8");
  // 完整帧必须先脱敏再进滑窗切片，防止键名被切掉后泄漏完整凭据值
  const masked = maskSensitiveInlineText(redactTextUrls(str, "full"));
  return `[${dir}] Text ${fmtBytes(rawBytes)}\n${masked}`;
}

function deleteWsStream(bucket: PageDebugBucket, id: string): void {
  const st = bucket.wsStreams.get(id);
  if (!st) return;
  bucket.wsBodyBytes = Math.max(0, bucket.wsBodyBytes - st.totalBytes);
  bucket.wsStreams.delete(id);
}

function appendPwWsLine(
  bucket: PageDebugBucket,
  entry: WebNetworkEntry,
  line: string,
  isDataFrame: boolean,
): void {
  if (bucket.detached || !bucket.liveNet.has(entry)) return;
  let st = bucket.wsStreams.get(entry.id);
  if (!st) {
    st = { frames: [], totalBytes: 0, capturedFrames: 0, retainedDataFrames: 0, truncated: false };
    bucket.wsStreams.set(entry.id, st);
  }
  if (isDataFrame) st.capturedFrames++;

  let frameText = line;
  let bytes = Buffer.byteLength(frameText, "utf8");
  if (bytes + 1 > PW_WS_STREAM_MAX_BYTES) {
    frameText = trimMaskedTailUtf8(frameText, Math.max(0, PW_WS_STREAM_MAX_BYTES - 1));
    bytes = Buffer.byteLength(frameText, "utf8");
    st.truncated = true;
    entry.bodyTruncated = true;
  } else {
    frameText = detachDisplayText(frameText);
  }

  st.frames.push({ text: frameText, bytes, isDataFrame });
  st.totalBytes += bytes;
  if (isDataFrame) st.retainedDataFrames++;
  bucket.wsBodyBytes += bytes;

  while (st.totalBytes > PW_WS_STREAM_MAX_BYTES && st.frames.length > 1) {
    const gone = st.frames.shift()!;
    st.totalBytes = Math.max(0, st.totalBytes - gone.bytes);
    bucket.wsBodyBytes = Math.max(0, bucket.wsBodyBytes - gone.bytes);
    if (gone.isDataFrame) st.retainedDataFrames = Math.max(0, st.retainedDataFrames - 1);
    st.truncated = true;
    entry.bodyTruncated = true;
  }

  if (bucket.wsBodyBytes > PW_WS_TOTAL_BYTES_BUDGET) {
    for (const candidate of bucket.netLog) {
      if (bucket.wsBodyBytes <= PW_WS_TOTAL_BYTES_BUDGET) break;
      if (candidate.id === entry.id) continue;
      const other = bucket.wsStreams.get(candidate.id);
      if (!other || other.frames.length === 0) continue;
      bucket.wsBodyBytes = Math.max(0, bucket.wsBodyBytes - other.totalBytes);
      other.frames = [];
      other.totalBytes = 0;
      other.retainedDataFrames = 0;
      other.truncated = true;
      candidate.bodyTruncated = true;
    }
    while (bucket.wsBodyBytes > PW_WS_TOTAL_BYTES_BUDGET && st.frames.length > 1) {
      const gone = st.frames.shift()!;
      st.totalBytes = Math.max(0, st.totalBytes - gone.bytes);
      bucket.wsBodyBytes = Math.max(0, bucket.wsBodyBytes - gone.bytes);
      if (gone.isDataFrame) st.retainedDataFrames = Math.max(0, st.retainedDataFrames - 1);
      st.truncated = true;
      entry.bodyTruncated = true;
    }
  }
}

function pushBounded<T>(arr: T[], item: T, cap: number): number {
  arr.push(item);
  if (arr.length <= cap) return 0;
  const overflow = arr.length - cap;
  arr.splice(0, overflow);
  return overflow;
}

function mapConsoleLevel(rawType: string): WebConsoleEntry["level"] {
  const t = rawType.toLowerCase();
  if (t === "warning" || t === "warn") return "warn";
  if (t === "error" || t === "assert") return "error";
  if (t === "info") return "info";
  if (t === "debug" || t === "trace" || t === "timeend") return "debug";
  return "log";
}

function safeSyncHeaders(fn: () => Record<string, string>): Record<string, string> {
  try {
    const out = fn();
    return out && typeof out === "object" ? { ...out } : {};
  } catch {
    return {};
  }
}

function safePostData(req: Request): string | undefined {
  try {
    const raw = req.postData();
    if (typeof raw !== "string" || raw.length === 0) return undefined;
    // 先有界预截断并补齐扩展敏感键名掩码再切片剥离父串，避免超长载荷跳过 JSON 解析漏脱敏或 SlicedString 钉住大父串（B2）
    if (raw.length > POST_DATA_MAX_CHARS + 65_536) {
      const pre = cutText(raw, POST_DATA_MAX_CHARS + 65_536);
      return redactAndCutDetached(maskExtraSensitivePostKeys(pre), POST_DATA_MAX_CHARS, "full").text;
    }
    const masked = redactPostDataLike(raw) ?? raw;
    return cutDetachedText(masked, POST_DATA_MAX_CHARS);
  } catch {
    return undefined;
  }
}

function formatPageError(err: unknown): string {
  if (err instanceof Error) return err.stack || err.message || err.name;
  return String(err);
}

function safeHeaderLookup(headers: Record<string, string> | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
}

export class PwDebugCollector implements PwDebugCollectorLike {
  private readonly buckets = new WeakMap<Page, PageDebugBucket>();
  private readonly activePages = new Set<Page>();

  ensureAttached(page: Page): void {
    if (!page || (typeof page.isClosed === "function" && page.isClosed())) return;
    if (this.buckets.has(page)) return;

    const bucket: PageDebugBucket = {
      documentSeq: 1,
      consoleLog: [],
      consoleSeq: 0,
      consoleErrorSeq: 0,
      consoleErrors: [],
      consoleErrorEntries: [],
      netLog: [],
      liveNet: new Set(),
      netSeq: 0,
      netErrors: [],
      netErrorEntries: [],
      reqEntries: new WeakMap(),
      responses: new Map(),
      finishedNet: new Set(),
      netTimings: new Map(),
      wsStreams: new Map(),
      wsBodyBytes: 0,
      wsClosed: new Set(),
      wsOffs: [],
      detached: false,
      off: () => undefined,
    };

    const onFrameNavigated = (frame: Frame): void => {
      if (bucket.detached || frame !== page.mainFrame() || !bucket.pendingDocumentRequest) return;
      bucket.pendingDocumentRequest = undefined;
      bucket.documentSeq = bucket.pendingDocumentSeq ?? bucket.documentSeq + 1;
      bucket.pendingDocumentSeq = undefined;
    };

    const onConsole = (msg: ConsoleMessage): void => {
      if (bucket.detached) return;
      try {
        const level = mapConsoleLevel(msg.type());
        // 先有界预截断并脱敏再切片剥离父串：避免截去闭合引号后泄漏长秘密前缀或钉住父串（B2）
        const text = redactAndCutDetached(msg.text(), CONSOLE_TEXT_MAX_CHARS, "full").text;
        const loc = msg.location();
        const locUrl = loc?.url;
        const sourceLoc = locUrl
          ? cutDetachedText(
              typeof loc.lineNumber === "number"
                ? `${redactUrlForTool(locUrl)}:${loc.lineNumber + 1}:${(typeof loc.columnNumber === "number" ? loc.columnNumber : 0) + 1}`
                : redactUrlForTool(locUrl),
              512,
            )
          : undefined;
        const ts = Date.now();
        const logEvicted = pushBounded(
          bucket.consoleLog,
          {
            id: ++bucket.consoleSeq,
            level,
            text,
            ...(sourceLoc ? { source: sourceLoc } : {}),
            ts,
            navigationId: eventDocumentSeq(bucket),
          } as WebConsoleEntry & { navigationId?: number },
          CONSOLE_LOG_CAP,
        );
        if (logEvicted > 0) {
          bucket.consoleLogEvictedSeq = (bucket.consoleLogEvictedSeq ?? 0) + logEvicted;
        }
        if (level === "error") {
          const errText = cutDetachedText(text, ERROR_TEXT_MAX_CHARS);
          pushBounded(bucket.consoleErrors, errText, CONSOLE_ERROR_SUMMARY_CAP);
          const evicted = pushBounded(
            bucket.consoleErrorEntries,
            {
              seq: ++bucket.consoleErrorSeq,
              text: errText,
              ts,
              navigationId: eventDocumentSeq(bucket),
              ...(sourceLoc ? { source: sourceLoc } : {}),
            },
            CONSOLE_ERROR_ENTRY_CAP,
          );
          if (evicted > 0) {
            bucket.consoleEvictedSeq = (bucket.consoleEvictedSeq ?? 0) + evicted;
          }
        }
      } catch {
        /* 回调异常绝不阻断页面事件流 */
      }
    };

    const onPageError = (err: unknown): void => {
      if (bucket.detached) return;
      try {
        const raw = formatPageError(err);
        const text = redactAndCutDetached(raw, CONSOLE_TEXT_MAX_CHARS, "full").text;
        const errText = redactAndCutDetached(raw, ERROR_TEXT_MAX_CHARS, "error").text;
        const ts = Date.now();
        const logEvicted = pushBounded(
          bucket.consoleLog,
          { id: ++bucket.consoleSeq, level: "error", text, source: "pageerror", ts, navigationId: eventDocumentSeq(bucket) } as WebConsoleEntry & { navigationId?: number },
          CONSOLE_LOG_CAP,
        );
        if (logEvicted > 0) {
          bucket.consoleLogEvictedSeq = (bucket.consoleLogEvictedSeq ?? 0) + logEvicted;
        }
        pushBounded(bucket.consoleErrors, errText, CONSOLE_ERROR_SUMMARY_CAP);
        const evicted = pushBounded(
          bucket.consoleErrorEntries,
          { seq: ++bucket.consoleErrorSeq, text: errText, ts, navigationId: eventDocumentSeq(bucket), source: "pageerror" },
          CONSOLE_ERROR_ENTRY_CAP,
        );
        if (evicted > 0) {
          bucket.consoleEvictedSeq = (bucket.consoleEvictedSeq ?? 0) + evicted;
        }
      } catch {
        /* noop */
      }
    };

    const onRequest = (req: Request): void => {
      if (bucket.detached) return;
      try {
        if (req.resourceType() === "document" && req.frame() === page.mainFrame()) {
          reclassifyPendingDocument(bucket);
          bucket.pendingDocumentRequest = req;
          bucket.pendingDocumentSeq = bucket.documentSeq + 1;
        }
        const id = `pw-net-${++bucket.netSeq}`;
        const postData = safePostData(req);
        const entry: DocumentScoped<WebNetworkEntry> = {
          id,
          method: req.method() || "GET",
          url: req.url(),
          type: req.resourceType() || "other",
          reqHeaders: safeSyncHeaders(() => req.headers()),
          initiatorType: safeInitiatorType(req),
          ...(postData !== undefined ? { postData } : {}),
          ts: Date.now(),
          navigationId: eventDocumentSeq(bucket),
        };
        bucket.reqEntries.set(req, entry);
        this.pushNetEntry(bucket, entry);
      } catch {
        /* noop */
      }
    };

    const onResponse = (res: Response): void => {
      if (bucket.detached) return;
      try {
        const req = res.request();
        let entry = bucket.reqEntries.get(req);
        if (entry && !bucket.liveNet.has(entry)) return;
        const status = res.status();
        const resHeaders = safeSyncHeaders(() => res.headers());
        const now = Date.now();
        if (!entry) {
          entry = {
            id: `pw-net-${++bucket.netSeq}`,
            method: req.method() || "GET",
            url: res.url(),
            type: req.resourceType() || "other",
            status,
            reqHeaders: safeSyncHeaders(() => req.headers()),
            resHeaders,
            initiatorType: safeInitiatorType(req),
            partial: true,
            ts: now,
            navigationId: 0,
          } as DocumentScoped<WebNetworkEntry>;
          bucket.reqEntries.set(req, entry);
          this.pushNetEntry(bucket, entry);
        } else {
          entry.status = status;
          entry.resHeaders = resHeaders;
        }
        bucket.responses.set(entry.id, res);
        recordPwTiming(bucket, entry.id, req);
        if (status >= 400) {
          const cleanUrl = stripUrlSensitive(entry.url);
          const text = cutDetachedText(`${entry.method} ${status} ${cleanUrl}`, ERROR_TEXT_MAX_CHARS);
          pushBounded(bucket.netErrors, text, NET_ERROR_SUMMARY_CAP);
          pushBounded(
            bucket.netErrorEntries,
            {
              text,
              ts: now,
              method: entry.method,
              url: cleanUrl,
              status,
              ...(entry.initiatorType ? { initiatorType: entry.initiatorType } : {}),
              ...(entry.initiatorUrl ? { initiatorUrl: entry.initiatorUrl } : {}),
              navigationId: entry.navigationId ?? 0,
            },
            NET_ERROR_ENTRY_CAP,
          );
        }
      } catch {
        /* noop */
      }
    };

    const onRequestFailed = (req: Request): void => {
      if (bucket.detached) return;
      try {
        if (bucket.pendingDocumentRequest === req) {
          reclassifyPendingDocument(bucket);
          bucket.pendingDocumentRequest = undefined;
          bucket.pendingDocumentSeq = undefined;
        }
        const reason = req.failure()?.errorText || "request failed";
        const isAborted = reason === "net::ERR_ABORTED";
        const now = Date.now();
        let entry = bucket.reqEntries.get(req);
        if (entry && !bucket.liveNet.has(entry)) return;
        if (!entry) {
          entry = {
            id: `pw-net-${++bucket.netSeq}`,
            method: req.method() || "GET",
            url: req.url(),
            type: req.resourceType() || "other",
            error: reason,
            reqHeaders: safeSyncHeaders(() => req.headers()),
            initiatorType: safeInitiatorType(req),
            ts: now,
            navigationId: 0,
          } as DocumentScoped<WebNetworkEntry>;
          bucket.reqEntries.set(req, entry);
          this.pushNetEntry(bucket, entry);
        } else {
          entry.error = reason;
        }
        if (isAborted) {
          (bucket.netAbortedIds ??= new Set()).add(entry.id);
          // 与 builtin webSessionPartition.ts 对齐：net::ERR_ABORTED 不写入 netErrors / netErrorEntries。
          return;
        }
        const cleanUrl = stripUrlSensitive(entry.url);
        const text = cutDetachedText(`${entry.method} FAILED (${reason}) ${cleanUrl}`, ERROR_TEXT_MAX_CHARS);
        pushBounded(bucket.netErrors, text, NET_ERROR_SUMMARY_CAP);
        pushBounded(
          bucket.netErrorEntries,
          {
            text,
            ts: now,
            method: entry.method,
            url: cleanUrl,
            status: "FAILED",
            ...(entry.initiatorType ? { initiatorType: entry.initiatorType } : {}),
            ...(entry.initiatorUrl ? { initiatorUrl: entry.initiatorUrl } : {}),
            navigationId: entry.navigationId ?? 0,
          },
          NET_ERROR_ENTRY_CAP,
        );
      } catch {
        /* noop */
      }
    };

    const onRequestFinished = (req: Request): void => {
      if (bucket.detached) return;
      try {
        const entry = bucket.reqEntries.get(req);
        if (entry && bucket.liveNet.has(entry)) {
          bucket.finishedNet.add(entry.id);
          recordPwTiming(bucket, entry.id, req);
        }
      } catch {
        /* noop */
      }
    };

    const onWebSocket = (ws: WebSocket): void => {
      if (bucket.detached) return;
      try {
        const createdAt = Date.now();
        const entry: DocumentScoped<WebNetworkEntry> = {
          id: `pw-net-${++bucket.netSeq}`,
          method: "WS",
          url: ws.url(),
          type: "WebSocket",
          reqHeaders: {},
          ts: createdAt,
          navigationId: eventDocumentSeq(bucket),
        };
        this.pushNetEntry(bucket, entry);
        const onSent = (ev?: { payload?: string | Buffer }): void => {
          if (bucket.detached || !bucket.liveNet.has(entry)) return;
          if (entry.status === undefined) entry.status = 101;
          appendPwWsLine(bucket, entry, formatPwWsPayload("sent", ev?.payload ?? ""), true);
        };
        const onReceived = (ev?: { payload?: string | Buffer }): void => {
          if (bucket.detached || !bucket.liveNet.has(entry)) return;
          if (entry.status === undefined) entry.status = 101;
          appendPwWsLine(bucket, entry, formatPwWsPayload("received", ev?.payload ?? ""), true);
        };
        const onErr = (err?: string): void => {
          if (bucket.detached || !bucket.liveNet.has(entry)) return;
          const safeErr = maskSensitiveInlineText(redactTextUrls(String(err || "unknown"), "error"));
          appendPwWsLine(bucket, entry, `[frame error] ${safeErr}`, false);
        };
        const offWs = (): void => {
          ws.off?.("framesent", onSent);
          ws.off?.("framereceived", onReceived);
          ws.off?.("socketerror", onErr);
          ws.off?.("close", onClose);
        };
        const onClose = (): void => {
          offWs();
          const idx = bucket.wsOffs.indexOf(offWs);
          if (idx >= 0) bucket.wsOffs.splice(idx, 1);
          if (bucket.detached || !bucket.liveNet.has(entry)) return;
          bucket.wsClosed.add(entry.id);
          const sec = fmtSeconds(Math.max(0, Date.now() - createdAt) / 1000);
          appendPwWsLine(bucket, entry, `[closed] connection closed after ${sec}s`, false);
        };
        ws.on?.("framesent", onSent);
        ws.on?.("framereceived", onReceived);
        ws.on?.("socketerror", onErr);
        ws.on?.("close", onClose);
        bucket.wsOffs.push(offWs);
      } catch {
        /* noop */
      }
    };

    if (typeof page.on === "function") {
      page.on("framenavigated", onFrameNavigated);
      page.on("console", onConsole);
      page.on("pageerror", onPageError);
      page.on("request", onRequest);
      page.on("response", onResponse);
      page.on("requestfinished", onRequestFinished);
      page.on("requestfailed", onRequestFailed);
      page.on("websocket", onWebSocket);
    }

    bucket.off = () => {
      if (typeof page.off === "function") {
        page.off("framenavigated", onFrameNavigated);
        page.off("console", onConsole);
        page.off("pageerror", onPageError);
        page.off("request", onRequest);
        page.off("response", onResponse);
        page.off("requestfinished", onRequestFinished);
        page.off("requestfailed", onRequestFailed);
        page.off("websocket", onWebSocket);
      }
    };

    this.buckets.set(page, bucket);
    this.activePages.add(page);
  }

  private pushNetEntry(bucket: PageDebugBucket, entry: WebNetworkEntry): void {
    bucket.netLog.push(entry);
    bucket.liveNet.add(entry);
    while (bucket.netLog.length > NET_LOG_CAP) {
      const evicted = bucket.netLog.shift();
      if (evicted) {
        bucket.netEvictedSeq = (bucket.netEvictedSeq ?? 0) + 1;
        bucket.liveNet.delete(evicted);
        bucket.responses.delete(evicted.id);
        bucket.finishedNet.delete(evicted.id);
        bucket.netAbortedIds?.delete(evicted.id);
        bucket.netTimings.delete(evicted.id);
        deleteWsStream(bucket, evicted.id);
        bucket.wsClosed.delete(evicted.id);
      }
    }
  }

  detach(page: Page): void {
    const bucket = this.buckets.get(page);
    this.activePages.delete(page);
    if (!bucket) return;
    bucket.detached = true;
    bucket.off();
    for (const offWs of bucket.wsOffs) offWs();
    bucket.wsOffs.length = 0;
    bucket.netLog = [];
    bucket.liveNet.clear();
    bucket.consoleLog = [];
    bucket.consoleErrors = [];
    bucket.consoleErrorEntries = [];
    bucket.netErrors = [];
    bucket.netErrorEntries = [];
    bucket.responses.clear();
    bucket.finishedNet.clear();
    bucket.netTimings.clear();
    bucket.wsStreams.clear();
    bucket.wsBodyBytes = 0;
    bucket.wsClosed.clear();
    this.buckets.delete(page);
  }

  detachAll(): void {
    for (const page of [...this.activePages]) this.detach(page);
  }

  /** 静态 HTML 注入（Page.setDocumentContent）：支持两阶段 begin/commit/abort 对齐同步触发事件代次。 */
  advanceSyntheticDocumentSeq(page: Page, phase?: "begin" | "commit" | "abort"): number | undefined {
    if (!page || (typeof page.isClosed === "function" && page.isClosed())) return undefined;
    this.ensureAttached(page);
    const b = this.buckets.get(page);
    if (!b) return undefined;
    if (phase === "begin") {
      reclassifyPendingDocument(b);
      b.pendingDocumentRequest = undefined;
      b.pendingDocumentSeq = b.documentSeq + 1;
      return b.pendingDocumentSeq;
    }
    if (phase === "abort") {
      reclassifyPendingDocument(b);
      b.pendingDocumentRequest = undefined;
      b.pendingDocumentSeq = undefined;
      return b.documentSeq;
    }
    if (phase === "commit" && b.pendingDocumentSeq !== undefined) {
      b.documentSeq = b.pendingDocumentSeq;
      b.pendingDocumentRequest = undefined;
      b.pendingDocumentSeq = undefined;
    } else {
      reclassifyPendingDocument(b);
      b.pendingDocumentRequest = undefined;
      b.pendingDocumentSeq = undefined;
      b.documentSeq += 1;
    }
    const byId = new Map(b.netLog.map((e) => [e.id, e]));
    for (const id of [...b.responses.keys()]) {
      const entry = byId.get(id);
      if (!entry || (entry.navigationId !== undefined && entry.navigationId !== b.documentSeq)) {
        b.responses.delete(id);
      }
    }
    return b.documentSeq;
  }

  async consoleSnapshot(page: Page): Promise<PwConsoleSnapshot | null> {
    if (!page || (typeof page.isClosed === "function" && page.isClosed())) return null;
    this.ensureAttached(page);
    const b = this.buckets.get(page);
    if (!b) return null;
    const title = await page.title().catch(() => "");
    return {
      url: page.url(),
      title,
      navigationId: b.documentSeq,
      console: [...b.consoleLog],
      ...(b.consoleLogEvictedSeq ? { consoleLogEvictedSeq: b.consoleLogEvictedSeq, consoleBufferCap: CONSOLE_LOG_CAP } : {}),
      consoleErrors: [...b.consoleErrors],
      consoleErrorEntries: [...b.consoleErrorEntries],
    };
  }

  async networkSnapshot(page: Page): Promise<PwNetworkSnapshot | null> {
    if (!page || (typeof page.isClosed === "function" && page.isClosed())) return null;
    this.ensureAttached(page);
    const b = this.buckets.get(page);
    if (!b) return null;
    const title = await page.title().catch(() => "");
    const timings: Record<string, NetworkRequestTiming> = {};
    for (const e of b.netLog) {
      const t = b.netTimings.get(e.id);
      if (t) timings[e.id] = t;
    }
    return {
      url: page.url(),
      title,
      navigationId: b.documentSeq,
      network: b.netLog.map((e) => ({ ...e })),
      ...(b.netEvictedSeq ? { netEvictedSeq: b.netEvictedSeq, networkBufferCap: NET_LOG_CAP } : {}),
      netErrors: [...b.netErrors],
      netErrorEntries: [...b.netErrorEntries],
      ...(Object.keys(timings).length > 0 ? { timings } : {}),
    };
  }

  currentNavigationId(page: Page): number | undefined {
    return this.buckets.get(page)?.documentSeq;
  }

  async networkBodies(page: Page, ids: readonly string[]): Promise<Map<string, NetworkBodyOutcome>> {
    const out = new Map<string, NetworkBodyOutcome>();
    const b = this.buckets.get(page);
    if (!b || ids.length === 0) return out;
    const byId = new Map<string, WebNetworkEntry>(b.netLog.map((e) => [e.id, e]));
    const viaCdp: Array<{ id: string; entry: WebNetworkEntry; res: Response; mime: string }> = [];

    for (const id of ids) {
      const entry = byId.get(id);
      if (!entry) {
        out.set(id, { code: "entry-evicted", unavailable: bodyFailureText({ code: "entry-evicted" }) });
        continue;
      }
      if (entry.error) {
        out.set(id, {
          code: "request-failed",
          unavailable: bodyFailureText({ code: "request-failed", detail: entry.error }),
        });
        continue;
      }
      const wsStream = b.wsStreams.get(id);
      if (wsStream && wsStream.frames.length > 0) {
        out.set(id, {
          body: `${wsStream.frames.map((f) => f.text).join("\n")}\n`,
          base64Encoded: false,
          wsFrameCount: wsStream.retainedDataFrames,
          wsCapturedFrameCount: wsStream.capturedFrames,
          ...(wsStream.truncated ? { wsTruncated: true } : {}),
        });
        continue;
      }
      if (entry.type.toLowerCase() === "websocket") {
        out.set(
          id,
          entry.bodyTruncated
            ? {
                code: "body-dropped",
                unavailable: L(
                  "WebSocket 数据帧因正文预算已丢弃",
                  "WebSocket frames dropped due to body budget",
                ),
              }
            : b.wsClosed.has(id)
              ? {
                  code: "body-dropped",
                  unavailable: L(
                    "WebSocket 连接已关闭且未收发数据帧",
                    "WebSocket closed with no data frames exchanged",
                  ),
                }
              : {
                  code: "still-loading",
                  unavailable: L(
                    "WebSocket 连接尚未收发数据帧",
                    "WebSocket connection has not exchanged data frames yet",
                  ),
                },
        );
        continue;
      }
      if (UNSUPPORTED_BODY_TYPES.has(entry.type.toLowerCase())) {
        out.set(id, { code: "type-unsupported", unavailable: bodyFailureText({ code: "type-unsupported" }) });
        continue;
      }
      const mime = (safeHeaderLookup(entry.resHeaders, "content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      if (mime && !isTextMime(mime)) {
        out.set(id, { code: "binary", unavailable: bodyFailureText({ code: "binary", detail: mime }) });
        continue;
      }
      const res = b.responses.get(id);
      if (!res) {
        if (b.finishedNet.has(id)) {
          out.set(id, {
            code: "body-dropped",
            unavailable: L(
              "请求已完成但未收到可用响应正文",
              "Request finished but no usable response body was received",
            ),
          });
        } else {
          out.set(id, { code: "still-loading", unavailable: bodyFailureText({ code: "still-loading" }) });
        }
        continue;
      }
      viaCdp.push({ id, entry, res, mime });
    }

    const totalBudgetMs = 6_000;
    const deadlineAt = Date.now() + totalBudgetMs;
    let circuitOpen = false;
    let nextIdx = 0;

    const worker = async (): Promise<void> => {
      for (;;) {
        const idx = nextIdx++;
        if (idx >= viaCdp.length) return;
        const { id, res, mime } = viaCdp[idx]!;
        if (circuitOpen) {
          out.set(id, {
            code: "circuit-open",
            unavailable: L(
              "本次取正文已熔断，降低 limit 后重试",
              "Body fetch circuit-broken; lower limit and retry",
            ),
          });
          continue;
        }
        const remaining = deadlineAt - Date.now();
        if (remaining <= 0) {
          out.set(id, {
            code: "budget",
            unavailable: L(
              "本次取正文总预算用尽，降低 limit 后重试",
              "Total body fetch time budget exhausted; lower limit and retry",
            ),
          });
          continue;
        }
        try {
          const buf = await withDeadline(
            res.body(),
            Math.min(NET_BODY_TIMEOUT_MS, remaining),
            () => new Error("pw response.body timed out"),
          );
          if (!buf) {
            out.set(id, {
              code: "body-dropped",
              unavailable: L("响应正文为空", "Response body is empty"),
            });
            continue;
          }
          const cleanMime = effectiveResponseMime(mime);
          if (!cleanMime) {
            const decoded = decodeStrictUtf8Text(buf, false);
            if (decoded === null) {
              out.set(id, { code: "binary", unavailable: bodyFailureText({ code: "binary", detail: "application/octet-stream" }) });
              continue;
            }
            out.set(id, {
              body: redactAndCutDetached(decoded, BUDGET.networkBodyMaxChars * 4, "full").text,
              base64Encoded: false,
            });
            continue;
          }
          const str = buf.toString("utf8");
          // 先有界预截断并脱敏再切片剥离父串，避免长响应切掉闭合引号后漏出秘密前缀或钉住父串（B2）
          out.set(id, {
            body: redactAndCutDetached(str, BUDGET.networkBodyMaxChars * 4, "full").text,
            base64Encoded: false,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const timedOut = msg.includes("timed out");
          const code = timedOut ? ("timeout" as const) : ("cdp-error" as const);
          if (timedOut) circuitOpen = true;
          out.set(id, { code, unavailable: bodyFailureText({ code, detail: msg }) });
        }
      }
    };

    const workers = Math.min(4, viaCdp.length);
    await Promise.all(Array.from({ length: workers }, () => worker()));
    return out;
  }

  clear(page: Page, target: "console" | "network" | "all", upToTs?: number): boolean {
    const b = this.buckets.get(page);
    if (!b) {
      if (typeof page.isClosed === "function" && page.isClosed()) return false;
      this.ensureAttached(page);
      return true;
    }
    const cutoff = typeof upToTs === "number" && Number.isFinite(upToTs) ? upToTs : undefined;
    if (target === "console" || target === "all") {
      b.consoleClearVersion = (b.consoleClearVersion ?? 0) + 1;
      if (cutoff !== undefined) {
        b.consoleLastPartialClearCutoff = recordPartialClearCutoff(b.consoleLastPartialClearCutoff, cutoff);
        b.consoleLog = b.consoleLog.filter((e) => e.ts > cutoff);
        b.consoleErrorEntries = b.consoleErrorEntries.filter((e) => (e.ts ?? 0) > cutoff);
        b.consoleErrors = b.consoleErrorEntries.slice(-CONSOLE_ERROR_SUMMARY_CAP).map((e) => e.text);
      } else {
        b.consoleLastPartialClearCutoff = undefined;
        b.consoleLog = [];
        b.consoleLogEvictedSeq = 0;
        b.consoleErrors = [];
        b.consoleErrorEntries = [];
      }
    }
    if (target === "network" || target === "all") {
      b.networkClearVersion = (b.networkClearVersion ?? 0) + 1;
      if (cutoff !== undefined) {
        b.networkLastPartialClearCutoff = recordPartialClearCutoff(b.networkLastPartialClearCutoff, cutoff);
        const kept: WebNetworkEntry[] = [];
        for (const e of b.netLog) {
          if (e.ts > cutoff) kept.push(e);
          else {
            b.liveNet.delete(e);
            b.responses.delete(e.id);
            b.finishedNet.delete(e.id);
            b.netAbortedIds?.delete(e.id);
            b.netTimings.delete(e.id);
            deleteWsStream(b, e.id);
            b.wsClosed.delete(e.id);
          }
        }
        b.netLog = kept;
        b.netErrorEntries = b.netErrorEntries.filter((e) => (e.ts ?? 0) > cutoff);
        b.netErrors = b.netErrorEntries.slice(-NET_ERROR_SUMMARY_CAP).map((e) => e.text);
      } else {
        b.networkLastPartialClearCutoff = undefined;
        b.netLog = [];
        b.netEvictedSeq = 0;
        b.liveNet.clear();
        b.netErrors = [];
        b.netErrorEntries = [];
        b.responses.clear();
        b.finishedNet.clear();
        b.netAbortedIds?.clear();
        b.netTimings.clear();
        b.wsStreams.clear();
        b.wsBodyBytes = 0;
        b.wsClosed.clear();
      }
    }
    return true;
  }

  /** 同步构造当前页的归一化证据投影（供 `actionEvidence` 基线与 `onPageClosing` 终态快照）。 */
  evidenceProjection(page: Page): WebEvidenceProjection | undefined {
    const b = this.buckets.get(page);
    if (!b || b.detached) return undefined;
    return {
      source: "managed",
      capturedAt: Date.now(),
      captureReady: true,
      captureEpoch: 0,
      documentSeq: b.documentSeq,
      consoleClearVersion: b.consoleClearVersion ?? 0,
      consoleLastPartialClearCutoff: b.consoleLastPartialClearCutoff,
      consoleEvictedSeq: b.consoleEvictedSeq ?? 0,
      networkClearVersion: b.networkClearVersion ?? 0,
      networkLastPartialClearCutoff: b.networkLastPartialClearCutoff,
      netSeq: b.netSeq,
      netEvictedSeq: b.netEvictedSeq ?? 0,
      consoleErrors: b.consoleErrorEntries.map((e, idx) => ({
        seq: e.seq ?? idx + 1,
        ts: e.ts ?? 0,
        navigationId: e.navigationId ?? 0,
        fingerprint: makeConsoleErrorFingerprint(e.source, e.text),
        ...(e.source ? { source: cutDetachedText(e.source, 40) } : {}),
      })),
      network: b.netLog.map((e) => {
        const aborted = Boolean(b.netAbortedIds?.has(e.id));
        const finished = b.finishedNet.has(e.id);
        const errTag = makeEvidenceErrorTag(e.error);
        const hasHttpError = typeof e.status === "number" && e.status >= 400;
        const isError = !aborted && (Boolean(errTag) || hasHttpError);
        const terminal = finished || aborted || Boolean(errTag);
        return {
          id: e.id,
          hop: 0,
          ts: e.ts ?? 0,
          navigationId: e.navigationId ?? 0,
          method: e.method,
          urlHash: hashEvidenceUrl(e.url),
          ...(typeof e.status === "number" ? { status: e.status } : {}),
          terminal,
          aborted,
          isError,
          ...(errTag ? { errorTag: errTag } : {}),
          redactedUrl: cutDetachedText(redactUrlForTool(e.url), 160),
        };
      }),
    };
  }

  reclaimMemory(severe = false): { pagesTouched: number; reclaimedWsBytes: number; droppedResponses: number } {
    let pagesTouched = 0;
    let reclaimedWsBytes = 0;
    let droppedResponses = 0;
    const SEVERE_CONSOLE_KEEP = 50;
    for (const page of this.activePages) {
      const bucket = this.buckets.get(page);
      if (!bucket || bucket.detached) continue;
      let touched = false;
      if (bucket.wsStreams.size > 0) {
        const byId = new Map(bucket.netLog.map((e) => [e.id, e]));
        const clearAllWs = severe || bucket.wsBodyBytes > 2 * 1024 * 1024;
        for (const [id, st] of bucket.wsStreams) {
          if (st.frames.length === 0) continue;
          const entry = byId.get(id);
          const isOldDoc = !entry || (entry.navigationId !== undefined && entry.navigationId !== bucket.documentSeq);
          if (!clearAllWs && !isOldDoc) continue;
          reclaimedWsBytes += st.totalBytes;
          bucket.wsBodyBytes = Math.max(0, bucket.wsBodyBytes - st.totalBytes);
          st.frames = [];
          st.totalBytes = 0;
          st.retainedDataFrames = 0;
          st.truncated = true;
          if (entry) entry.bodyTruncated = true;
          touched = true;
        }
        if (clearAllWs) bucket.wsBodyBytes = 0;
      }
      if (bucket.responses.size > 0) {
        if (severe) {
          droppedResponses += bucket.responses.size;
          bucket.responses.clear();
          touched = true;
        } else {
          const byId = new Map(bucket.netLog.map((e) => [e.id, e]));
          for (const id of [...bucket.responses.keys()]) {
            const entry = byId.get(id);
            if (!entry || (entry.navigationId !== undefined && entry.navigationId !== bucket.documentSeq)) {
              bucket.responses.delete(id);
              droppedResponses++;
              touched = true;
            }
          }
        }
      }
      if (severe && bucket.consoleLog.length > SEVERE_CONSOLE_KEEP) {
        const dropCount = bucket.consoleLog.length - SEVERE_CONSOLE_KEEP;
        bucket.consoleLog.splice(0, dropCount);
        bucket.consoleLogEvictedSeq = (bucket.consoleLogEvictedSeq ?? 0) + dropCount;
        touched = true;
      }
      if (touched) pagesTouched++;
    }
    return { pagesTouched, reclaimedWsBytes, droppedResponses };
  }
}
