/**
 * actionEvidence —— 动作前后同步不可变证据基线与增量比对（D8：仅 `import type` 自 webbrowser）。
 *
 * 解决两个时序陷阱：
 * 1. managed `BrowserService.onPageGone` 早于 `ActionScope.onGone` 触发 `pwDebug.detach(page)`：
 *    由 `ActionEvidenceTracker.onPageClosing(page, pwDebug)` 在 `detach` 前 1 行同步拍下终态。
 * 2. builtin 跨进程导航销毁旧 `Page` 时会删 `ref.builtinPageMeta.get(page)`：
 *    基线固化 `{ epoch, tabId }`，后置读取绝不回头读已失效的 `builtinPageMeta`。
 */

import type { Page } from "playwright-core";

import type { WebEvidenceProjection } from "../util/evidenceProjection";
import { formatActionDeltaHeader } from "./actionDeltaHeader";
import type { BrowserHostLike } from "./hostTypes";
import { isBuiltinHost } from "./hostTypes";
import type { PageRef } from "./pageRef";
import type { PwDebugCollector } from "./pwDebugCollector";
import type { PageToolResult } from "./toolResult";

export type EvidenceGapReason = "collector-unavailable" | "cleared" | "evicted" | "page-closed";

export interface BuiltinEvidenceKey {
  readonly epoch: number;
  readonly tabId: string;
}

/** 不可变基线（零原始 URL / secret / 响应正文）。 */
export interface ActionEvidenceBaseline {
  readonly source: "managed" | "builtin";
  readonly capturedAt: number;
  readonly captureReady: boolean;
  readonly captureEpoch: number;
  readonly documentSeq: number;
  readonly consoleClearVersion: number;
  readonly consoleEvictedSeq: number;
  readonly consoleCount: number;
  readonly consoleFingerprints: ReadonlySet<string>;
  readonly networkClearVersion: number;
  readonly netSeq: number;
  readonly netEvictedSeq: number;
  readonly inflightIds: ReadonlyMap<string, { ts: number; hop: number; urlHash: string }>;
  readonly knownNetErrorKeys: ReadonlySet<string>;
  readonly builtinKey?: BuiltinEvidenceKey;
}

export interface ActionEvidenceDiff {
  readonly consoleErrorsDelta: number;
  readonly netErrorsDelta: number;
  readonly complete: boolean;
  readonly gaps: readonly EvidenceGapReason[];
}

function netErrorKey(item: WebEvidenceProjection["network"][number]): string {
  // 按 (id, hop, urlHash) 去重：同一请求跳先 4xx/5xx 在途、后触发 loadingFailed 只计 1 次。
  return `${item.id}:${item.hop}:${item.urlHash}`;
}

export function captureEvidenceBaseline(
  proj: WebEvidenceProjection,
  builtinKey?: BuiltinEvidenceKey,
): ActionEvidenceBaseline {
  const inflightIds = new Map<string, { ts: number; hop: number; urlHash: string }>();
  const knownNetErrorKeys = new Set<string>();
  for (const item of proj.network) {
    if (!item.terminal) {
      inflightIds.set(item.id, { ts: item.ts, hop: item.hop, urlHash: item.urlHash });
    }
    if (item.isError) {
      knownNetErrorKeys.add(netErrorKey(item));
    }
  }
  const consoleFingerprints = new Set<string>();
  for (const item of proj.consoleErrors) {
    consoleFingerprints.add(`${item.seq}:${item.fingerprint}`);
  }
  return {
    source: proj.source,
    capturedAt: proj.capturedAt,
    captureReady: proj.captureReady,
    captureEpoch: proj.captureEpoch,
    documentSeq: proj.documentSeq,
    consoleClearVersion: proj.consoleClearVersion,
    consoleEvictedSeq: proj.consoleEvictedSeq,
    consoleCount: proj.consoleErrors.length,
    consoleFingerprints,
    networkClearVersion: proj.networkClearVersion,
    netSeq: proj.netSeq,
    netEvictedSeq: proj.netEvictedSeq,
    inflightIds,
    knownNetErrorKeys,
    ...(builtinKey ? { builtinKey } : {}),
  };
}

function minInflightTs(baseline: ActionEvidenceBaseline): number {
  let min = Infinity;
  for (const v of baseline.inflightIds.values()) {
    if (v.ts < min) min = v.ts;
  }
  return min;
}

export function diffActionEvidence(
  baseline: ActionEvidenceBaseline,
  post: WebEvidenceProjection | undefined,
  opts?: { pageClosed?: boolean },
): ActionEvidenceDiff {
  const gaps = new Set<EvidenceGapReason>();
  if (opts?.pageClosed) gaps.add("page-closed");
  if (!post) {
    gaps.add(opts?.pageClosed ? "page-closed" : "collector-unavailable");
    return { consoleErrorsDelta: 0, netErrorsDelta: 0, complete: false, gaps: [...gaps] };
  }

  if (!baseline.captureReady || !post.captureReady || post.captureEpoch !== baseline.captureEpoch) {
    gaps.add("collector-unavailable");
  }

  // console clear / eviction 检查
  if (post.consoleClearVersion !== baseline.consoleClearVersion) {
    const cutoff = post.consoleLastPartialClearCutoff;
    if (cutoff === undefined || cutoff >= baseline.capturedAt) {
      gaps.add("cleared");
    }
  }
  if (post.consoleEvictedSeq > baseline.consoleEvictedSeq) {
    gaps.add("evicted");
  }

  // network clear 检查：以 clearVersion 变化 + 基线在途 ID 存活检查为主判据，cutoff 作保守降级
  const postIds = new Set(post.network.map((item) => item.id));
  if (post.networkClearVersion !== baseline.networkClearVersion) {
    const cutoff = post.networkLastPartialClearCutoff;
    const inflightMissing = [...baseline.inflightIds.keys()].some((id) => !postIds.has(id));
    const minInflight = minInflightTs(baseline);
    if (
      cutoff === undefined ||
      inflightMissing ||
      cutoff >= baseline.capturedAt ||
      (Number.isFinite(minInflight) && cutoff >= minInflight)
    ) {
      gaps.add("cleared");
    }
  }
  if (post.netEvictedSeq > baseline.netEvictedSeq) {
    gaps.add("evicted");
  }

  let consoleErrorsDelta = 0;
  for (const item of post.consoleErrors) {
    if (!baseline.consoleFingerprints.has(`${item.seq}:${item.fingerprint}`)) {
      consoleErrorsDelta += 1;
    }
  }

  let netErrorsDelta = 0;
  for (const item of post.network) {
    if (!item.isError || item.aborted) continue;
    if (!baseline.knownNetErrorKeys.has(netErrorKey(item))) {
      netErrorsDelta += 1;
    }
  }

  return {
    consoleErrorsDelta,
    netErrorsDelta,
    complete: gaps.size === 0,
    gaps: [...gaps],
  };
}

export interface ActiveEvidenceHandle {
  readonly sessionId: string;
  readonly page: Page;
  readonly baseline: ActionEvidenceBaseline;
  closed: boolean;
  terminalProjection?: WebEvidenceProjection;
}

/**
 * 活跃动作证据跟踪器（由 `BrowserService` 持有唯一实例，零改动 `PwDebugCollector` 反向耦合）。
 * 在 `onPageGone` 调用 `pwDebug.detach(page)` 之前执行 `onPageClosing(page, pwDebug)`。
 */
export class ActionEvidenceTracker {
  private readonly activeByPage = new Map<Page, Set<ActiveEvidenceHandle>>();

  begin(
    sessionId: string,
    page: Page,
    ref: PageRef,
    host: BrowserHostLike,
    pwDebug: PwDebugCollector,
  ): ActiveEvidenceHandle | undefined {
    let proj: WebEvidenceProjection | undefined;
    let builtinKey: BuiltinEvidenceKey | undefined;
    if (isBuiltinHost(host)) {
      const meta = ref.builtinPageMeta.get(page);
      if (!meta || !host.agentEvidenceProjection) return undefined;
      builtinKey = { epoch: meta.epoch, tabId: meta.tabId };
      proj = host.agentEvidenceProjection(sessionId, meta.epoch, meta.tabId);
    } else {
      proj = pwDebug.evidenceProjection(page);
    }
    if (!proj) return undefined;
    const handle: ActiveEvidenceHandle = {
      sessionId,
      page,
      baseline: captureEvidenceBaseline(proj, builtinKey),
      closed: false,
    };
    let set = this.activeByPage.get(page);
    if (!set) {
      set = new Set();
      this.activeByPage.set(page, set);
    }
    set.add(handle);
    return handle;
  }

  /** 必须在 `pwDebug.detach(page)` 之前调用，同步快照关闭前的终态证据。 */
  onPageClosing(
    page: Page,
    pwDebug: PwDebugCollector,
    opts?: { markClosed?: boolean },
  ): void {
    const handles = this.activeByPage.get(page);
    if (!handles || handles.size === 0) return;
    const managedSnap = pwDebug.evidenceProjection(page);
    const markClosed = opts?.markClosed !== false;
    for (const handle of handles) {
      if (markClosed) handle.closed = true;
      if (handle.baseline.source === "managed" && managedSnap) {
        handle.terminalProjection = managedSnap;
      }
    }
  }

  /** builtin 跨进程导航在算出 `stillLiveTab` 后补标关闭态，避免误报 `page-closed`。 */
  markPageClosedIfGone(page: Page, stillLiveTab: boolean): void {
    if (stillLiveTab) return;
    const handles = this.activeByPage.get(page);
    if (!handles || handles.size === 0) return;
    for (const handle of handles) handle.closed = true;
  }

  finish(
    handle: ActiveEvidenceHandle | undefined,
    host: BrowserHostLike,
    pwDebug: PwDebugCollector,
  ): ActionEvidenceDiff | undefined {
    if (!handle) return undefined;
    const set = this.activeByPage.get(handle.page);
    if (set) {
      set.delete(handle);
      if (set.size === 0) this.activeByPage.delete(handle.page);
    }
    let post: WebEvidenceProjection | undefined = handle.terminalProjection;
    if (!post) {
      if (isBuiltinHost(host) && handle.baseline.builtinKey) {
        post = host.agentEvidenceProjection?.(
          handle.sessionId,
          handle.baseline.builtinKey.epoch,
          handle.baseline.builtinKey.tabId,
        );
      } else if (!handle.closed) {
        post = pwDebug.evidenceProjection(handle.page);
      }
    }
    return diffActionEvidence(handle.baseline, post, { pageClosed: handle.closed });
  }
}

/** 将动作证据差分压成紧凑单行摘要（复用 `formatActionDeltaHeader`；仅在新增错误或存在缺口时输出）。 */
export function formatEvidenceDeltaSuffix(diff: ActionEvidenceDiff | undefined): string {
  if (!diff) return "";
  const header = formatActionDeltaHeader({
    consoleErrorsDelta: diff.consoleErrorsDelta,
    netErrorsDelta: diff.netErrorsDelta,
  });
  if (diff.complete) return header;
  const gapTag = `evidenceGaps=${diff.gaps.join(",")}`;
  return header ? `${header} ${gapTag}` : `[delta] ${gapTag}`;
}

/** 仅向纯文本写操作成功回执尾部追加证据差分（绝不污染 JSON 载荷）。 */
export function appendEvidenceDeltaToResult(
  result: PageToolResult,
  diff: ActionEvidenceDiff | undefined,
  isWrite: boolean,
): PageToolResult {
  if (!isWrite) return result;
  const suffix = formatEvidenceDeltaSuffix(diff);
  if (!suffix) return result;
  const first = result.content[0];
  if (!first || first.type !== "text") return result;
  const trimmed = first.text.trimStart();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return result;
  return {
    ...result,
    content: [
      { ...first, text: `${first.text}\n${suffix}` },
      ...result.content.slice(1),
    ],
  };
}
