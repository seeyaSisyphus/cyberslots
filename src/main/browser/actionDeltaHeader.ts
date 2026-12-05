/**
 * actionDeltaHeader —— 动作后增量状态头与 diff 快照摘要（契约 197/448）。
 *
 * - URL 经 `redactUrlForTool` 脱敏，绝不暴露宿主机磁盘 `savePath`（契约 197）。
 * - `computeSnapshotDiff` 用于 `includeSnapshot: "diff"`，显著降低回归交互步 token 消耗。
 */

import { cutText } from "@shared/text";
import { sanitizeTargetUrl } from "./actionTargetEcho";

export interface ActionDeltaInput {
  prevUrl?: string;
  curUrl?: string;
  consoleErrorsDelta?: number;
  netErrorsDelta?: number;
  urlChanged?: boolean;
  dialogTypes?: readonly string[];
}

export function formatActionDeltaHeader(input: ActionDeltaInput): string {
  const parts: string[] = [];
  if (input.curUrl) {
    const safeUrl = cutText(sanitizeTargetUrl(input.curUrl), 160);
    if (input.prevUrl && input.prevUrl !== input.curUrl) {
      parts.push(`url->${safeUrl}`);
    } else if (input.urlChanged) {
      parts.push(`url=${safeUrl}`);
    }
  }
  if (typeof input.consoleErrorsDelta === "number" && input.consoleErrorsDelta > 0) {
    parts.push(`consoleErrors=+${input.consoleErrorsDelta}`);
  }
  if (typeof input.netErrorsDelta === "number" && input.netErrorsDelta > 0) {
    parts.push(`netErrors=+${input.netErrorsDelta}`);
  }
  if (input.dialogTypes && input.dialogTypes.length > 0) {
    parts.push(`dialogs=${input.dialogTypes.join(",")}`);
  }
  return parts.length > 0 ? `[delta] ${parts.join(" ")}` : "";
}

function extractBodyLines(snapshotText: string): { headers: string[]; lines: string[] } {
  const headers: string[] = [];
  const lines: string[] = [];
  for (const raw of snapshotText.split("\n")) {
    const trimmed = raw.trimEnd();
    if (!trimmed) continue;
    if (trimmed.startsWith("# ") || trimmed.startsWith("page_info:")) {
      headers.push(trimmed);
    } else {
      lines.push(trimmed);
    }
  }
  return { headers, lines };
}

function uidOfLine(line: string): number | undefined {
  const m = /^\s*uid=(\d+)\b/.exec(line);
  return m ? Number(m[1]) : undefined;
}

export function computeSnapshotDiff(
  prevSnapshotText: string | undefined,
  nextSnapshotText: string,
  opts?: { maxLines?: number; maxChars?: number },
): string {
  if (!prevSnapshotText) return nextSnapshotText;
  const maxLines = opts?.maxLines ?? 80;
  const maxChars = opts?.maxChars ?? 12_000;
  const prev = extractBodyLines(prevSnapshotText);
  const next = extractBodyLines(nextSnapshotText);

  const prevSet = new Set(prev.lines);
  const nextSet = new Set(next.lines);
  const prevByUid = new Map<number, string>();
  for (const line of prev.lines) {
    const u = uidOfLine(line);
    if (u !== undefined) prevByUid.set(u, line);
  }
  const nextUids = new Set<number>();
  const changed: string[] = [];
  const added: string[] = [];
  for (const line of next.lines) {
    const u = uidOfLine(line);
    if (u !== undefined) nextUids.add(u);
    if (prevSet.has(line)) continue;
    if (u !== undefined && prevByUid.has(u)) {
      changed.push(`~ ${line.trim()}`);
    } else {
      added.push(`+ ${line.trim()}`);
    }
  }
  const removed: string[] = [];
  for (const line of prev.lines) {
    if (nextSet.has(line)) continue;
    const u = uidOfLine(line);
    if (u !== undefined && nextUids.has(u)) continue;
    removed.push(`- ${line.trim()}`);
  }

  const headerText = next.headers.join("\n");
  if (changed.length === 0 && added.length === 0 && removed.length === 0) {
    return `${headerText ? `${headerText}\n` : ""}[diff] unchanged (${next.lines.length} nodes)`;
  }

  const summary = `[diff] +${added.length} -${removed.length} ~${changed.length} (total ${next.lines.length} nodes)`;
  const diffLines = [...changed, ...added, ...removed].slice(0, maxLines);
  const totalChanges = changed.length + added.length + removed.length;
  const overflowNote =
    totalChanges > diffLines.length
      ? `\n... (${totalChanges - diffLines.length} more changes omitted)`
      : "";
  const combined = `${headerText ? `${headerText}\n` : ""}${summary}\n${diffLines.join("\n")}${overflowNote}`;
  return cutText(combined, maxChars);
}

export function isIncludeSnapshotRequested(val: unknown): boolean {
  return val === true || val === "diff";
}
