/**
 * webEvidenceProjection —— builtin `WebTab` 归一化证据投影构造器（复导 `util/evidenceProjection` 纯原语）。
 */

import { cutDetachedText } from "@shared/text";
import type { WebNetworkEntry } from "@shared/webBrowser";
import {
  hashEvidenceUrl,
  makeConsoleErrorFingerprint,
  makeEvidenceErrorTag,
  recordPartialClearCutoff,
  type WebEvidenceConsoleErrorItem,
  type WebEvidenceNetItem,
  type WebEvidenceProjection,
} from "../util/evidenceProjection";
import { redactUrlForTool } from "../util/urlRedact";
import { finishedKey } from "./netCapture";

export {
  hashEvidenceUrl,
  makeConsoleErrorFingerprint,
  makeEvidenceErrorTag,
  recordPartialClearCutoff,
  type WebEvidenceConsoleErrorItem,
  type WebEvidenceNetItem,
  type WebEvidenceProjection,
};

export interface BuiltinEvidenceTabLike {
  captureReady: boolean;
  captureEpoch: number;
  debugDocumentSeq?: number;
  consoleClearVersion?: number;
  consoleLastPartialClearCutoff?: number;
  consoleEvictedSeq?: number;
  networkClearVersion?: number;
  networkLastPartialClearCutoff?: number;
  netSeq?: number;
  netEvictedSeq?: number;
  consoleErrorEntries?: ReadonlyArray<{ seq?: number; text: string; ts: number; navigationId?: number; source?: string }>;
  netLog: ReadonlyArray<WebNetworkEntry & { navigationId?: number }>;
  netFinished: ReadonlySet<string>;
  netHop: ReadonlyMap<string, number>;
  netAbortedIds?: ReadonlySet<string>;
}

/** 从 builtin `WebTab` 同步构造归一化证据投影（零副作用、零原 URL 泄漏到 fingerprint）。 */
export function buildBuiltinEvidenceProjection(tab: BuiltinEvidenceTabLike): WebEvidenceProjection {
  const consoleErrors: WebEvidenceConsoleErrorItem[] = (tab.consoleErrorEntries ?? []).map((e, idx) => ({
    seq: e.seq ?? idx + 1,
    ts: e.ts ?? 0,
    navigationId: e.navigationId ?? 0,
    fingerprint: makeConsoleErrorFingerprint(e.source, e.text),
    ...(e.source ? { source: cutDetachedText(e.source, 40) } : {}),
  }));
  const network: WebEvidenceNetItem[] = tab.netLog.map((e) => {
    const hop = tab.netHop.get(e.id) ?? 0;
    const finished = tab.netFinished.has(finishedKey(e.id, hop));
    const aborted = Boolean(tab.netAbortedIds?.has(finishedKey(e.id, hop)));
    const errTag = makeEvidenceErrorTag(e.error);
    const hasHttpError = typeof e.status === "number" && e.status >= 400;
    const isError = !aborted && (Boolean(errTag) || hasHttpError);
    const terminal = finished || aborted || Boolean(errTag);
    return {
      id: e.id,
      hop,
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
  });
  return {
    source: "builtin",
    capturedAt: Date.now(),
    captureReady: tab.captureReady,
    captureEpoch: tab.captureEpoch,
    documentSeq: tab.debugDocumentSeq ?? 0,
    consoleClearVersion: tab.consoleClearVersion ?? 0,
    consoleLastPartialClearCutoff: tab.consoleLastPartialClearCutoff,
    consoleEvictedSeq: tab.consoleEvictedSeq ?? 0,
    networkClearVersion: tab.networkClearVersion ?? 0,
    networkLastPartialClearCutoff: tab.networkLastPartialClearCutoff,
    netSeq: tab.netSeq ?? tab.netLog.length,
    netEvictedSeq: tab.netEvictedSeq ?? 0,
    consoleErrors,
    network,
  };
}
