/**
 * evidenceProjection —— browser / webbrowser 共用的动作前后证据投影类型与纯辅助（遵守 D8）。
 *
 * 纪律：
 * - 零 Electron / Playwright / browser / webbrowser 依赖；
 * - 基线比对只保留标量、`urlHash`（12 hex）与 `errorTag`（`detachDisplayText`），绝不存原始 URL/secret。
 */

import { createHash } from "node:crypto";

import { maskSensitiveInlineText } from "@shared/sensitiveText";
import { cutDetachedText } from "@shared/text";
import { redactTextUrls } from "./urlRedact";

export interface WebEvidenceConsoleErrorItem {
  seq: number;
  ts: number;
  navigationId: number;
  fingerprint: string;
  source?: string;
}

export interface WebEvidenceNetItem {
  id: string;
  hop: number;
  ts: number;
  navigationId: number;
  method: string;
  urlHash: string;
  status?: number;
  terminal: boolean;
  aborted: boolean;
  isError: boolean;
  errorTag?: string;
  /** 仅用于动作后格式化摘要（已脱敏 + detach），不得存入基线。 */
  redactedUrl?: string;
}

export interface WebEvidenceProjection {
  readonly source: "managed" | "builtin";
  readonly capturedAt: number;
  readonly captureReady: boolean;
  readonly captureEpoch: number;
  readonly documentSeq: number;
  readonly consoleClearVersion: number;
  readonly consoleLastPartialClearCutoff: number | undefined;
  readonly consoleEvictedSeq: number;
  readonly networkClearVersion: number;
  readonly networkLastPartialClearCutoff: number | undefined;
  readonly netSeq: number;
  readonly netEvictedSeq: number;
  readonly consoleErrors: readonly WebEvidenceConsoleErrorItem[];
  readonly network: readonly WebEvidenceNetItem[];
}

export function hashEvidenceUrl(url: string): string {
  return createHash("sha1").update(url).digest("hex").slice(0, 12);
}

export function makeEvidenceErrorTag(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = maskSensitiveInlineText(redactTextUrls(raw, "error"));
  return cutDetachedText(cleaned, 120);
}

export function makeConsoleErrorFingerprint(source: string | undefined, text: string): string {
  return createHash("sha1")
    .update(`${source ?? ""}\u0000${text}`)
    .digest("hex")
    .slice(0, 12);
}

export function recordPartialClearCutoff(prev: number | undefined, cutoff: number): number {
  return prev === undefined ? cutoff : Math.max(prev, cutoff);
}
