/**
 * diagnosticsTool —— Batch 3 进阶诊断工具（Deliverable 10）：
 *  1. `get_issues`：CDP `Audits` 域协议问题收集（Cookie / MixedContent / CORS / CSP / Deprecation 等）
 *  2. `memory_snapshot`：CDP `Performance.getMetrics` / GC 差值 / `HeapProfiler` 采样 / 受控 `.heapsnapshot` 落盘
 *  3. SourceMap v3（Base64-VLQ 零依赖解码）堆栈还原：供 `get_console` / `get_console_errors` 按需使用
 */

import { randomBytes } from "node:crypto";
import { chmodSync, createWriteStream, lstatSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { CDPSession, Page } from "playwright-core";

import { pathBaseName } from "@shared/remote";
import { cutText } from "@shared/text";
import { L } from "../i18n";
import { redactUrlForTool, stripUrlSensitive } from "../util/urlRedact";
import { sleep, withTimeout } from "../util/async";
import type { WebConsoleEntry } from "@shared/webBrowser";
import type { BrowserToolDef } from "./policy";
import { PAGE_ID_GUARD_PROP } from "./policyCoreSchemas";
import type { PageRef } from "./pageRef";
import { staleSessionText, textResult, type PageToolResult } from "./toolResult";

const MAX_HEAP_FILE_BYTES = 512 * 1024 * 1024;
const MAX_HEAP_BUFFERED_BYTES = 8 * 1024 * 1024;
const HEAP_STREAM_OP_TIMEOUT_MS = 10_000;
const SOURCEMAP_EVAL_TIMEOUT_MS = 12_000;

function raceAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
  msg = staleSessionText(),
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new Error(msg));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new Error(msg));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export interface CdpIssueEntry {
  code: string;
  severity: "error" | "warning" | "info";
  summary: string;
  url?: string;
  details?: Record<string, unknown>;
  count?: number;
  ts: number;
}

export interface CdpIssueCollectorState {
  cdp: CDPSession;
  entries: CdpIssueEntry[];
  off: () => void;
}

export const GET_ISSUES_TOOL_DEF: BrowserToolDef = {
  name: "get_issues",
  tier: "read",
  description:
    "Read DevTools Audits issues (Cookie, MixedContent, CORS, CSP, deprecations; URLs redacted).",
  inputSchema: {
    type: "object",
    properties: {
      pageId: PAGE_ID_GUARD_PROP,
      limit: { type: "integer", minimum: 1, maximum: 200, description: "Max issues (default 50)." },
      code: { type: "string", description: "Issue code filter (e.g. Cookie, CORS, CSP)." },
      clear: { type: "boolean", description: "Clear after reading (default false)." },
    },
  },
};

export const MEMORY_SNAPSHOT_TOOL_DEF: BrowserToolDef = {
  name: "memory_snapshot",
  tier: "inspect",
  description:
    "Inspect memory/DOM metrics ('metrics'), force GC ('gc'), sample V8 allocations ('sampling'), or export .heapsnapshot ('heap', per-call approval).",
  inputSchema: {
    type: "object",
    properties: {
      pageId: PAGE_ID_GUARD_PROP,
      mode: {
        type: "string",
        enum: ["metrics", "gc", "sampling", "heap"],
        description: "Mode: 'metrics' (default), 'gc', 'sampling', 'heap'.",
      },
      durationMs: {
        type: "integer",
        minimum: 0,
        maximum: 5000,
        description: "Sampling ms (default 1200).",
      },
      filePath: {
        type: "string",
        description: ".heapsnapshot output path (workspace/downloads/browser-payloads).",
      },
    },
  },
};

export function validateGetIssuesArgs(args: Record<string, unknown>): string | undefined {
  if (
    args.limit !== undefined &&
    (typeof args.limit !== "number" || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > 200)
  ) {
    return L("get_issues 的 limit 需为 1-200 的整数", "get_issues limit must be an integer between 1 and 200");
  }
  if (args.code !== undefined && typeof args.code !== "string") {
    return L("get_issues 的 code 需要字符串", "get_issues code must be a string");
  }
  if (args.clear !== undefined && typeof args.clear !== "boolean") {
    return L("get_issues 的 clear 需要布尔值", "get_issues clear must be a boolean");
  }
  return undefined;
}

export function validateMemorySnapshotArgs(args: Record<string, unknown>): string | undefined {
  if (
    args.mode !== undefined &&
    args.mode !== "metrics" &&
    args.mode !== "gc" &&
    args.mode !== "sampling" &&
    args.mode !== "heap"
  ) {
    return L(
      "memory_snapshot 的 mode 仅支持 metrics/gc/sampling/heap",
      "memory_snapshot mode only supports metrics/gc/sampling/heap",
    );
  }
  if (
    args.durationMs !== undefined &&
    (typeof args.durationMs !== "number" || !Number.isInteger(args.durationMs) || args.durationMs < 0 || args.durationMs > 5000)
  ) {
    return L("memory_snapshot 的 durationMs 需为 0-5000 的整数", "memory_snapshot durationMs must be an integer between 0 and 5000");
  }
  if (args.mode !== "heap" && args.filePath !== undefined) {
    return L("memory_snapshot 仅 mode='heap' 支持指定 filePath", "memory_snapshot only supports filePath when mode='heap'");
  }
  if (
    args.filePath !== undefined &&
    (typeof args.filePath !== "string" || !args.filePath.trim() || args.filePath.includes("\0"))
  ) {
    return L("memory_snapshot 的 filePath 需为非空合法路径", "memory_snapshot filePath must be a non-empty valid path");
  }
  return undefined;
}

export function summarizeMemoryArgs(args: Record<string, unknown>): string {
  const mode = typeof args.mode === "string" ? args.mode : "metrics";
  if (mode === "heap") {
    return typeof args.filePath === "string" && args.filePath.trim()
      ? L(`导出 V8 堆快照（file=${pathBaseName(args.filePath.trim())}）`, `Export V8 heap snapshot (file=${pathBaseName(args.filePath.trim())})`)
      : L("导出 V8 堆快照（heap）", "Export V8 heap snapshot (heap)");
  }
  return L(`检查页面内存与 DOM 指标（${mode}）`, `Inspect page memory & DOM metrics (${mode})`);
}

// ------------------------------------------------------------ Audits Issues

const ISSUE_BUFFER_CAP = 200;

export function normalizeInspectorIssue(raw: unknown): CdpIssueEntry {
  const issue = (raw && typeof raw === "object" ? raw : {}) as {
    code?: unknown;
    details?: Record<string, unknown>;
  };
  const code = typeof issue.code === "string" && issue.code ? issue.code : "UnknownIssue";
  const details = (issue.details && typeof issue.details === "object" ? issue.details : {}) as Record<string, unknown>;

  let rawUrl: string | undefined;
  const sub = Object.values(details).find((v) => v && typeof v === "object") as Record<string, unknown> | undefined;
  if (sub) {
    const req = sub.request as { url?: unknown } | undefined;
    const srcLoc = sub.sourceCodeLocation as { url?: unknown } | undefined;
    const candidate =
      (typeof req?.url === "string" && req.url) ||
      (typeof srcLoc?.url === "string" && srcLoc.url) ||
      (typeof sub.insecureURL === "string" && sub.insecureURL) ||
      (typeof sub.cookieUrl === "string" && sub.cookieUrl) ||
      undefined;
    if (candidate) rawUrl = candidate;
  }

  const safeDetails: Record<string, unknown> = {};
  if (sub) {
    if (typeof sub.violatedDirective === "string") safeDetails.violatedDirective = cutText(sub.violatedDirective, 200);
    if (typeof sub.blockedURL === "string") safeDetails.blockedURL = cutText(stripUrlSensitive(sub.blockedURL), 500);
    if (typeof sub.mixedContentType === "string") safeDetails.mixedContentType = sub.mixedContentType;
    if (typeof sub.resolutionStatus === "string") safeDetails.resolutionStatus = sub.resolutionStatus;
    if (Array.isArray(sub.cookieExclusionReasons)) safeDetails.cookieExclusionReasons = sub.cookieExclusionReasons;
    if (Array.isArray(sub.cookieWarningReasons)) safeDetails.cookieWarningReasons = sub.cookieWarningReasons;
    const cors = sub.corsErrorStatus as { corsError?: unknown } | undefined;
    if (typeof cors?.corsError === "string") safeDetails.corsError = cors.corsError;
    if (typeof sub.deprecationType === "string") safeDetails.deprecationType = sub.deprecationType;
  }

  const severity: CdpIssueEntry["severity"] =
    code === "DeprecationIssue" || code === "QuirksModeIssue"
      ? "warning"
      : code.includes("Info")
        ? "info"
        : "error";

  const detailDesc = Object.entries(safeDetails)
    .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(",") : String(v)}`)
    .join(" ");

  return {
    code,
    severity,
    summary: cutText(detailDesc ? `${code}: ${detailDesc}` : code, 400),
    ...(rawUrl ? { url: cutText(redactUrlForTool(rawUrl), 500) } : {}),
    ...(Object.keys(safeDetails).length > 0 ? { details: safeDetails } : {}),
    ts: Date.now(),
  };
}

export async function runGetIssuesTool(
  getCdp: (ref: PageRef, page: Page) => Promise<CDPSession>,
  ref: PageRef,
  page: Page,
  args: Record<string, unknown>,
  spillResult?: (tool: string, text: string) => string,
): Promise<PageToolResult> {
  const cdp = await getCdp(ref, page);
  let state = ref.cdpIssues;
  if (!state || state.cdp !== cdp) {
    state?.off();
    const entries: CdpIssueEntry[] = [];
    const handler = (ev: unknown): void => {
      const issue = (ev as { issue?: unknown })?.issue ?? ev;
      const entry = normalizeInspectorIssue(issue);
      const existing = entries.find(
        (it) => it.code === entry.code && it.summary === entry.summary && (it.url ?? "") === (entry.url ?? ""),
      );
      if (existing) {
        existing.count = (existing.count ?? 1) + 1;
        existing.ts = entry.ts;
        return;
      }
      entries.push(entry);
      if (entries.length > ISSUE_BUFFER_CAP) {
        entries.splice(0, entries.length - ISSUE_BUFFER_CAP);
      }
    };
    cdp.on?.("Audits.issueAdded", handler);
    state = {
      cdp,
      entries,
      off: () => cdp.off?.("Audits.issueAdded", handler),
    };
    ref.cdpIssues = state;
    await cdp.send("Audits.enable").catch(() => undefined);
    // Audits.enable 刚激活时给事件循环微小窗口接收初始重放 issues
    await sleep(20);
    if (ref.cdpIssues !== state) {
      return textResult(
        L("页面已切换或关闭，Audits 收集已重置", "Page switched or closed; Audits issue collection reset"),
        true,
      );
    }
  }

  const codeFilter = typeof args.code === "string" && args.code.trim() ? args.code.trim().toLowerCase() : undefined;
  const limit = typeof args.limit === "number" ? args.limit : 50;
  const filtered = codeFilter
    ? state.entries.filter((i) => i.code.toLowerCase().includes(codeFilter))
    : state.entries;
  const issues = filtered.slice(-limit);
  const totalBuffered = state.entries.length;
  if (args.clear === true) {
    state.entries.length = 0;
  }
  const text = JSON.stringify(
    {
      url: redactUrlForTool(page.url()),
      count: issues.length,
      totalBuffered: args.clear === true ? 0 : totalBuffered,
      issues,
    },
    null,
    2,
  );
  return textResult(spillResult ? spillResult("get_issues", text) : text);
}

export function disposeIssuesCollector(ref: PageRef): void {
  if (!ref.cdpIssues) return;
  ref.cdpIssues.off();
  ref.cdpIssues = undefined;
}

// ------------------------------------------------------------ Memory Snapshot & Metrics

function metricsArrayToRecord(metrics: Array<{ name?: string; value?: number }> | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of metrics ?? []) {
    if (typeof m?.name === "string" && typeof m.value === "number" && Number.isFinite(m.value)) {
      out[m.name] = m.value;
    }
  }
  return out;
}

interface HeapSamplingNode {
  callFrame?: { functionName?: string; url?: string; lineNumber?: number; columnNumber?: number };
  selfSize?: number;
  children?: HeapSamplingNode[];
}

export interface AllocationSiteSummary {
  functionName: string;
  url?: string;
  lineNumber: number;
  columnNumber: number;
  selfSizeBytes: number;
  totalSizeBytes: number;
}

export function summarizeSamplingProfile(head: HeapSamplingNode | undefined, limit = 20): AllocationSiteSummary[] {
  const bySite = new Map<string, AllocationSiteSummary>();
  const activeBranchKeys = new Set<string>();
  function walk(node: HeapSamplingNode | undefined): number {
    if (!node) return 0;
    const cf = node.callFrame;
    const fnName = cf?.functionName?.trim() || "(anonymous)";
    const rawUrl = cf?.url?.trim() || "";
    const line = typeof cf?.lineNumber === "number" ? cf.lineNumber + 1 : 0;
    const col = typeof cf?.columnNumber === "number" ? cf.columnNumber + 1 : 0;
    const redactedUrl = rawUrl ? redactUrlForTool(rawUrl) : undefined;
    const key = `${fnName}|${redactedUrl ?? ""}|${line}:${col}`;
    const alreadyInBranch = activeBranchKeys.has(key);
    activeBranchKeys.add(key);

    const selfSize = typeof node.selfSize === "number" ? node.selfSize : 0;
    let childrenTotal = 0;
    for (const child of node.children ?? []) {
      childrenTotal += walk(child);
    }
    if (!alreadyInBranch) activeBranchKeys.delete(key);

    const total = selfSize + childrenTotal;
    if (total > 0 && fnName !== "(root)") {
      const existing = bySite.get(key);
      if (existing) {
        existing.selfSizeBytes += selfSize;
        if (!alreadyInBranch) existing.totalSizeBytes += total;
      } else {
        bySite.set(key, {
          functionName: fnName,
          ...(redactedUrl ? { url: redactedUrl } : {}),
          lineNumber: line,
          columnNumber: col,
          selfSizeBytes: selfSize,
          totalSizeBytes: total,
        });
      }
    }
    return total;
  }
  walk(head);
  return [...bySite.values()]
    .sort((a, b) => b.totalSizeBytes - a.totalSizeBytes)
    .slice(0, limit);
}

async function readMemoryMetrics(cdp: CDPSession, page: Page): Promise<Record<string, number>> {
  await cdp.send("Performance.enable").catch(() => undefined);
  const res = (await cdp.send("Performance.getMetrics").catch(() => undefined)) as
    | { metrics?: Array<{ name?: string; value?: number }> }
    | undefined;
  const out = metricsArrayToRecord(res?.metrics);
  if (out.JSHeapUsedSize === undefined) {
    const fallback = (await page
      .evaluate(
        `(() => {
          const m = performance.memory;
          return {
            nodes: document.getElementsByTagName('*').length,
            ...(m ? { used: m.usedJSHeapSize, total: m.totalJSHeapSize, limit: m.jsHeapSizeLimit } : {}),
          };
        })()`,
      )
      .catch(() => null)) as { nodes?: number; used?: number; total?: number; limit?: number } | null;
    if (fallback?.used !== undefined) out.JSHeapUsedSize = fallback.used;
    if (fallback?.total !== undefined) out.JSHeapTotalSize = fallback.total;
    if (fallback?.nodes !== undefined && out.Nodes === undefined) out.Nodes = fallback.nodes;
  }
  return out;
}

export interface MemorySnapshotOptions {
  assertContext?: () => string | undefined;
  signal?: AbortSignal;
}

export async function runMemorySnapshotTool(
  getCdp: (ref: PageRef, page: Page) => Promise<CDPSession>,
  sessionId: string,
  ref: PageRef,
  page: Page,
  args: Record<string, unknown>,
  approvedSavePath?: string,
  defaultSaveDir?: string,
  opts?: MemorySnapshotOptions,
): Promise<PageToolResult> {
  const ctxErr = (): string | undefined => {
    if (opts?.signal?.aborted) return staleSessionText();
    return opts?.assertContext?.();
  };
  const preErr = ctxErr();
  if (preErr) return textResult(preErr, true);

  const mode =
    args.mode === "gc" || args.mode === "sampling" || args.mode === "heap" ? args.mode : "metrics";
  const cdp = await raceAbort(getCdp(ref, page), opts?.signal);
  const afterCdpErr = ctxErr();
  if (afterCdpErr) return textResult(afterCdpErr, true);

  if (mode === "metrics") {
    const metrics = await raceAbort(readMemoryMetrics(cdp, page), opts?.signal);
    const postErr = ctxErr();
    if (postErr) return textResult(postErr, true);
    return textResult(
      JSON.stringify(
        {
          mode: "metrics",
          url: redactUrlForTool(page.url()),
          metrics,
        },
        null,
        2,
      ),
    );
  }

  if (mode === "gc") {
    const before = await raceAbort(readMemoryMetrics(cdp, page), opts?.signal);
    const midErr1 = ctxErr();
    if (midErr1) return textResult(midErr1, true);
    await raceAbort(cdp.send("HeapProfiler.enable").catch(() => undefined), opts?.signal);
    await raceAbort(cdp.send("HeapProfiler.collectGarbage"), opts?.signal);
    const after = await raceAbort(readMemoryMetrics(cdp, page), opts?.signal);
    const postErr = ctxErr();
    if (postErr) return textResult(postErr, true);
    const freedBytes =
      typeof before.JSHeapUsedSize === "number" && typeof after.JSHeapUsedSize === "number"
        ? before.JSHeapUsedSize - after.JSHeapUsedSize
        : undefined;
    return textResult(
      JSON.stringify(
        {
          mode: "gc",
          url: redactUrlForTool(page.url()),
          before,
          after,
          ...(freedBytes !== undefined ? { freedBytes } : {}),
        },
        null,
        2,
      ),
    );
  }

  if (mode === "sampling") {
    const durationMs = typeof args.durationMs === "number" ? args.durationMs : 1200;
    await raceAbort(cdp.send("HeapProfiler.enable").catch(() => undefined), opts?.signal);
    const e1 = ctxErr();
    if (e1) return textResult(e1, true);
    await raceAbort(cdp.send("HeapProfiler.startSampling", { samplingInterval: 32768 }), opts?.signal);
    try {
      if (durationMs > 0) await raceAbort(sleep(durationMs), opts?.signal);
      const e2 = ctxErr();
      if (e2) {
        await cdp.send("HeapProfiler.stopSampling").catch(() => undefined);
        return textResult(e2, true);
      }
      const stopped = (await raceAbort(cdp.send("HeapProfiler.stopSampling"), opts?.signal)) as
        | { profile?: { head?: HeapSamplingNode } }
        | undefined;
      const postErr = ctxErr();
      if (postErr) return textResult(postErr, true);
      const topSites = summarizeSamplingProfile(stopped?.profile?.head, 20);
      return textResult(
        JSON.stringify(
          {
            mode: "sampling",
            url: redactUrlForTool(page.url()),
            durationMs,
            topAllocationSites: topSites,
          },
          null,
          2,
        ),
      );
    } catch (err) {
      await cdp.send("HeapProfiler.stopSampling").catch(() => undefined);
      if (opts?.signal?.aborted || ctxErr()) {
        return textResult(ctxErr() ?? staleSessionText(), true);
      }
      throw err;
    }
  }

  // mode === 'heap': 流式写临时文件后原子 rename，绝不把原始堆字符串塞回上下文
  const safeSid = sessionId.replace(/[^A-Za-z0-9_-]/g, "_") || "anon";
  const fallbackDir = defaultSaveDir ?? join(tmpdir(), "cyberslots-browser-heaps", safeSid);
  const usingAppOwnedDir = !approvedSavePath;
  const targetPath =
    approvedSavePath ??
    join(
      fallbackDir,
      `heap-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(2).toString("hex")}.heapsnapshot`,
    );
  const checkTargetPath = (): void => {
    try {
      const lst = lstatSync(targetPath);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        throw new Error(L("目标路径不是普通文件", "Target path is not a regular file"));
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    }
  };
  checkTargetPath();
  const targetDir = dirname(targetPath);
  if (usingAppOwnedDir) {
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(targetDir, 0o700);
    } catch {
      /* Windows 等不支持 POSIX mode 的平台静默跳过 */
    }
  } else {
    mkdirSync(targetDir, { recursive: true });
  }
  const tmpPath = join(
    targetDir,
    `.cs-heap-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}.tmp`,
  );
  const stream = createWriteStream(tmpPath, { encoding: "utf8", flags: "wx", mode: 0o600 });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    /* best-effort POSIX 0600 */
  }
  let streamErr: Error | undefined;
  let drainWait: Promise<void> | undefined;
  let queuedBytes = 0;
  stream.on("error", (err) => {
    streamErr = err instanceof Error ? err : new Error(String(err));
  });
  let chunkCount = 0;
  let bytes = 0;

  const onChunk = (ev: unknown): void => {
    if (streamErr || stream.destroyed || stream.closed) return;
    if (opts?.signal?.aborted) {
      streamErr = new Error(staleSessionText());
      return;
    }
    const chunk = (ev as { chunk?: string })?.chunk;
    if (typeof chunk === "string" && chunk.length > 0) {
      const chunkBytes = Buffer.byteLength(chunk, "utf8");
      if (bytes + chunkBytes > MAX_HEAP_FILE_BYTES) {
        const limitMb = Math.round(MAX_HEAP_FILE_BYTES / (1024 * 1024));
        streamErr = new Error(
          L(`堆快照超出 ${limitMb}MB 大小上限`, `Heap snapshot exceeded the ${limitMb}MB size limit`),
        );
        stream.destroy(streamErr);
        return;
      }
      chunkCount++;
      bytes += chunkBytes;
      if (drainWait) queuedBytes += chunkBytes;
      const writableLen = (stream as unknown as { writableLength?: number }).writableLength ?? 0;
      if (Math.max(writableLen, queuedBytes) > MAX_HEAP_BUFFERED_BYTES) {
        streamErr = new Error(
          L(
            "堆快照写入背压缓冲区超限，已中止以防内存堆积",
            "Heap snapshot write backpressure buffer limit exceeded; aborted to prevent memory buildup",
          ),
        );
        stream.destroy(streamErr);
        return;
      }
      if (!stream.write(chunk) && !drainWait) {
        drainWait = new Promise<void>((resolve) => {
          const done = (): void => {
            stream.off("drain", done);
            stream.off("error", done);
            stream.off("close", done);
            queuedBytes = 0;
            drainWait = undefined;
            resolve();
          };
          stream.once("drain", done);
          stream.once("error", done);
          stream.once("close", done);
        });
      }
    }
  };

  await raceAbort(cdp.send("HeapProfiler.enable").catch(() => undefined), opts?.signal);
  cdp.on?.("HeapProfiler.addHeapSnapshotChunk", onChunk);
  try {
    await raceAbort(
      withTimeout(
        cdp.send("HeapProfiler.takeHeapSnapshot", { reportProgress: false }),
        20_000,
        "HeapProfiler.takeHeapSnapshot timed out",
      ),
      opts?.signal,
    );
    const midErr = ctxErr();
    if (midErr) throw new Error(midErr);
    if (drainWait) {
      await raceAbort(
        withTimeout(
          drainWait,
          HEAP_STREAM_OP_TIMEOUT_MS,
          L("堆快照写入流 drain 超时", "Heap snapshot write stream drain timed out"),
        ),
        opts?.signal,
      );
    }
    if (streamErr || stream.errored || stream.destroyed || stream.closed) {
      throw (
        streamErr ??
        stream.errored ??
        new Error(L("堆快照写入流发生错误或已提前关闭", "Heap snapshot write stream errored or closed prematurely"))
      );
    }
    await raceAbort(
      withTimeout(
        new Promise<void>((resolve, reject) => {
          const onErr = (err: Error): void => reject(err);
          stream.once("error", onErr);
          stream.end(() => {
            stream.off("error", onErr);
            if (streamErr || stream.errored) reject(streamErr ?? stream.errored);
            else resolve();
          });
        }),
        HEAP_STREAM_OP_TIMEOUT_MS,
        L("堆快照写入流收口超时", "Heap snapshot write stream finalization timed out"),
      ),
      opts?.signal,
    );
    const finalErr = ctxErr();
    if (finalErr) throw new Error(finalErr);
    checkTargetPath();
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      /* best-effort POSIX 0600 */
    }
    renameSync(tmpPath, targetPath);
    return textResult(
      JSON.stringify({
        ok: true,
        mode: "heap",
        filePath: targetPath,
        chunkCount,
        bytes,
      }),
    );
  } catch (err) {
    if (!stream.closed) {
      await Promise.race([
        new Promise<void>((resolve) => {
          const done = (): void => resolve();
          stream.once("close", done);
          stream.destroy();
          if (stream.closed) {
            stream.off("close", done);
            resolve();
          }
        }),
        sleep(200),
      ]);
    }
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      /* noop */
    }
    return textResult(
      L(
        `堆快照导出失败：${err instanceof Error ? err.message : String(err)}`,
        `Heap snapshot export failed: ${err instanceof Error ? err.message : String(err)}`,
      ),
      true,
    );
  } finally {
    cdp.off?.("HeapProfiler.addHeapSnapshotChunk", onChunk);
  }
}

// ------------------------------------------------------------ SourceMap v3 Base64-VLQ 堆栈还原

const VLQ_BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const VLQ_CHAR_TO_VAL = new Map<string, number>([...VLQ_BASE64].map((c, i) => [c, i]));

export interface SourceMapV3 {
  version: number;
  sources: string[];
  sourceRoot?: string;
  names?: string[];
  mappings: string;
}

export interface OriginalPosition {
  source: string;
  line: number;
  column: number;
  name?: string;
}

function joinSourceRoot(root: string | undefined, src: string): string {
  if (!root || !root.trim()) return src;
  if (/^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(src)) return src;
  const r = root.endsWith("/") ? root : `${root}/`;
  return `${r}${src.replace(/^\.\//, "")}`;
}

function decodeVlqSegment(lineStr: string): number[] {
  const values: number[] = [];
  let i = 0;
  while (i < lineStr.length) {
    let result = 0;
    let shift = 0;
    let cont = true;
    while (cont && i < lineStr.length) {
      const digit = VLQ_CHAR_TO_VAL.get(lineStr[i++]!) ?? 0;
      cont = (digit & 32) !== 0;
      result += (digit & 31) << shift;
      shift += 5;
    }
    const neg = (result & 1) === 1;
    const mag = result >> 1;
    values.push(neg ? -mag : mag);
  }
  return values;
}

/** 根据 1-based line 与 1-based/0-based column 在 SourceMap v3 mappings 中还原原始文件位置。 */
export function resolveSourceMapPosition(
  map: SourceMapV3,
  targetLine1: number,
  targetCol1: number,
): OriginalPosition | null {
  if (
    !map ||
    map.version !== 3 ||
    typeof map.mappings !== "string" ||
    !Array.isArray(map.sources) ||
    targetLine1 < 1
  ) {
    return null;
  }
  const lines = map.mappings.split(";");
  if (targetLine1 > lines.length) return null;

  let srcIdx = 0;
  let srcLine = 0;
  let srcCol = 0;
  let nameIdx = 0;

  let best: OriginalPosition | null = null;
  const targetCol0 = Math.max(0, targetCol1 - 1);

  for (let l = 0; l < targetLine1; l++) {
    let genCol = 0;
    const rawLine = lines[l]!;
    if (!rawLine) continue;
    const segs = rawLine.split(",");
    for (const seg of segs) {
      if (!seg) continue;
      const fields = decodeVlqSegment(seg);
      if (fields.length === 0) continue;
      genCol += fields[0]!;
      let curBest: OriginalPosition | null = null;
      if (fields.length >= 4) {
        srcIdx += fields[1]!;
        srcLine += fields[2]!;
        srcCol += fields[3]!;
        if (fields.length >= 5) nameIdx += fields[4]!;
        const rawSource = map.sources[srcIdx];
        if (typeof rawSource === "string" && rawSource) {
          curBest = {
            source: joinSourceRoot(map.sourceRoot, rawSource),
            line: srcLine + 1,
            column: srcCol + 1,
            ...(fields.length >= 5 && Array.isArray(map.names) && typeof map.names[nameIdx] === "string"
              ? { name: map.names[nameIdx] }
              : {}),
          };
        }
      }
      if (l === targetLine1 - 1) {
        if (genCol <= targetCol0 && curBest) best = curBest;
        else if (genCol > targetCol0) break;
      }
    }
  }
  return best;
}

const FRAME_LOC_RE = /(https?:\/\/[^\s()]+?):(\d+):(\d+)/g;

export async function resolveConsoleSourceMaps(
  page: Page,
  entries: readonly WebConsoleEntry[],
  signal?: AbortSignal,
): Promise<Array<WebConsoleEntry & { mappedSource?: string; mappedStack?: string[] }>> {
  const scriptUrls = new Set<string>();
  for (const e of entries) {
    if (e.source && /^https?:\/\//i.test(e.source)) {
      scriptUrls.add(e.source.replace(/:\d+(?::\d+)?$/, ""));
    }
    let m: RegExpExecArray | null;
    FRAME_LOC_RE.lastIndex = 0;
    while ((m = FRAME_LOC_RE.exec(e.text)) !== null) {
      if (m[1]) scriptUrls.add(m[1]);
    }
  }
  if (scriptUrls.size === 0 || signal?.aborted) return entries.map((e) => ({ ...e }));

  // 安全：严格仅允许页面内同源 fetch（流式字节上限 + 超时 + 重定向终局同源校验）或内联 data:application/json;base64 sourceMap，限 10 个脚本 / 单图 2MB
  const rawMaps = (await raceAbort(
    withTimeout(
      page.evaluate(
        `(async (urls) => {
          const out = {};
          const origin = location.origin;
          const MAX_SCRIPT_BYTES = 4 * 1024 * 1024;
          const MAX_MAP_BYTES = 2 * 1024 * 1024;
          const MAX_INLINE_B64_CHARS = Math.ceil((MAX_MAP_BYTES * 4) / 3) + 16;
          const PER_FETCH_TIMEOUT_MS = 4000;
          const TOTAL_DEADLINE = Date.now() + 10000;
          const decoder = typeof TextDecoder === 'function' ? new TextDecoder('utf-8') : null;
          const fetchBounded = async (targetUrl, maxBytes) => {
            const rem = TOTAL_DEADLINE - Date.now();
            if (rem <= 0) return null;
            const hasAbort = typeof AbortController === 'function';
            const ctl = hasAbort ? new AbortController() : null;
            const timer = setTimeout(() => { try { ctl?.abort(); } catch {} }, Math.min(PER_FETCH_TIMEOUT_MS, rem));
            try {
              const res = await fetch(targetUrl, ctl ? { signal: ctl.signal } : undefined);
              if (!res || !res.ok) return null;
              if (typeof res.url === 'string' && res.url) {
                if (new URL(res.url).origin !== origin) {
                  try { await res.body?.cancel?.(); } catch {}
                  return null;
                }
              }
              const cl = Number(res.headers?.get?.('content-length') || '');
              if (Number.isFinite(cl) && cl > maxBytes) {
                try { await res.body?.cancel?.(); } catch {}
                return null;
              }
              if (res.body && typeof res.body.getReader === 'function') {
                const reader = res.body.getReader();
                const chunks = [];
                let total = 0;
                try {
                  while (true) {
                    if (Date.now() > TOTAL_DEADLINE) {
                      try { await reader.cancel(); } catch {}
                      return null;
                    }
                    const step = await reader.read();
                    if (!step || step.done) break;
                    const val = step.value;
                    const byteLen = val ? (val.byteLength ?? val.length ?? 0) : 0;
                    total += byteLen;
                    if (total > maxBytes) {
                      try { await reader.cancel(); } catch {}
                      return null;
                    }
                    if (val) chunks.push(val);
                  }
                } finally {
                  try { reader.releaseLock?.(); } catch {}
                }
                const merged = new Uint8Array(total);
                let off = 0;
                for (const c of chunks) {
                  merged.set(c, off);
                  off += c.byteLength ?? c.length ?? 0;
                }
                return decoder ? decoder.decode(merged) : String.fromCharCode(...merged);
              }
              const txt = await res.text();
              if (typeof txt !== 'string' || txt.length > maxBytes) return null;
              return txt;
            } catch {
              return null;
            } finally {
              clearTimeout(timer);
            }
          };
          for (const u of urls.slice(0, 10)) {
            if (Date.now() > TOTAL_DEADLINE) break;
            try {
              const parsed = new URL(u);
              if (parsed.origin !== origin) continue;
              const code = await fetchBounded(u, MAX_SCRIPT_BYTES);
              if (!code) continue;
              const trimmed = code.trimEnd();
              const lastNl = trimmed.lastIndexOf('\\n');
              const tailLine = lastNl >= 0 ? trimmed.slice(lastNl + 1) : trimmed;
              const smMatch = /^\\s*\\/\\/[#@]\\s*sourceMappingURL=([^\\s'"]+)\\s*$/.exec(tailLine);
              if (!smMatch) continue;
              const ref = smMatch[1];
              let mapJson = '';
              if (ref.startsWith('data:application/json') && ref.includes('base64,')) {
                const b64 = ref.split('base64,')[1] || '';
                if (!b64 || b64.length > MAX_INLINE_B64_CHARS) continue;
                const bin = atob(b64);
                if (bin.length > MAX_MAP_BYTES) continue;
                if (decoder) {
                  const arr = new Uint8Array(bin.length);
                  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
                  mapJson = decoder.decode(arr);
                } else {
                  mapJson = bin;
                }
              } else if (!ref.startsWith('data:')) {
                const resolved = new URL(ref, u);
                if (resolved.origin !== origin) continue;
                const fetched = await fetchBounded(resolved.href, MAX_MAP_BYTES);
                if (fetched) mapJson = fetched;
              }
              if (mapJson && mapJson.length <= MAX_MAP_BYTES) {
                out[u] = JSON.parse(mapJson);
              }
            } catch {}
          }
          return out;
        })(${JSON.stringify([...scriptUrls])})`,
      ),
      SOURCEMAP_EVAL_TIMEOUT_MS,
      "SourceMap evaluate timed out",
    ),
    signal,
  ).catch(() => ({}))) as Record<string, SourceMapV3>;

  return entries.map((e) => {
    const mappedStack: string[] = [];
    FRAME_LOC_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = FRAME_LOC_RE.exec(e.text)) !== null) {
      const map = rawMaps[m[1]!];
      if (!map) continue;
      const pos = resolveSourceMapPosition(map, Number(m[2]), Number(m[3]));
      if (pos) {
        mappedStack.push(`${pos.name ? `${pos.name}@` : ""}${redactUrlForTool(pos.source)}:${pos.line}:${pos.column}`);
      }
    }
    let mappedSource: string | undefined;
    if (e.source) {
      const locMatch = /^(https?:\/\/.+?):(\d+)(?::(\d+))?$/.exec(e.source);
      const srcMap = locMatch ? rawMaps[locMatch[1]!] : undefined;
      if (locMatch && srcMap) {
        const col = locMatch[3] ? Number(locMatch[3]) : 1;
        const pos = resolveSourceMapPosition(srcMap, Number(locMatch[2]), col);
        if (pos) {
          mappedSource = `${redactUrlForTool(pos.source)}:${pos.line}:${pos.column}${pos.name ? ` (${pos.name})` : ""}`;
        }
      }
    }
    return {
      ...e,
      ...(mappedSource ? { mappedSource } : {}),
      ...(mappedStack.length > 0 ? { mappedStack: mappedStack.slice(0, 8) } : {}),
    };
  });
}
