/**
 * childToolTranscript — 把子会话的 `tool.upsert` 事件透传进 XAgent 子代理转录流。
 *
 * 从 `ChildRunner` 拆出以控制主 runner 的分支密度，同时完整保留编辑工具所需的
 * `locations` / `diff` / `patch` / `changeKind` / `additions` / `deletions`：
 *   - 仅当 `diff` 含至少一侧正文（`oldText` / `newText`）时才下发 `diff` 对象，
 *     只有路径时降为 `locations`（避免 `EditCard` 被无正文 `diff` 遮盖 `text`）。
 *   - 同工具在途增量补全编辑字段或标题时通过 `patchTool` 就地刷新；无变化的心跳不重发。
 */

import { pickStructuredEditPayload, type SubagentEditMetadata } from '@shared/subagentEditExtract';
import type { EngineEvent } from '@shared/types';
import type { XAgentSubagentStream } from './ports';

export type ChildToolUpsertEvent = Extract<EngineEvent, { type: 'tool.upsert' }>;

export interface SeenChildToolState {
  settled: boolean;
  hasTitle: boolean;
  title?: string;
  toolName?: string;
  inputArg?: string;
  toolKind?: string;
  locations?: string[];
  editSig: string;
}

export type ChildToolEditPayload = SubagentEditMetadata;

export function extractChildToolEditPayload(event: ChildToolUpsertEvent): ChildToolEditPayload {
  const c = event.content;
  return pickStructuredEditPayload({
    locations: event.locations,
    diff: c?.diff,
    patch: c?.patch,
    changeKind: c?.changeKind,
    additions: c?.additions,
    deletions: c?.deletions,
  });
}

function resolveDisplayAndInput(event: ChildToolUpsertEvent): {
  explicitTitle: string | undefined;
  inputArg: string | undefined;
} {
  return {
    explicitTitle: event.title || undefined,
    inputArg: event.content?.command ?? event.content?.diff?.path ?? event.locations?.[0],
  };
}

export function forwardChildToolUpsert(
  stream: XAgentSubagentStream,
  seenTools: Map<string, SeenChildToolState>,
  event: ChildToolUpsertEvent,
  onNewTool: () => void,
): void {
  const { explicitTitle, inputArg } = resolveDisplayAndInput(event);
  const editPayload = extractChildToolEditPayload(event);
  const terminal = event.status === 'completed' || event.status === 'failed' || event.status === 'canceled';
  const ok = event.status !== 'failed' && event.status !== 'canceled';

  const seen = seenTools.get(event.toolCallId);
  if (!seen) {
    onNewTool();
    const initialTitle = explicitTitle ?? (event.toolName || undefined);
    const editSig = JSON.stringify(editPayload);
    seenTools.set(event.toolCallId, {
      settled: terminal,
      hasTitle: explicitTitle !== undefined,
      title: initialTitle,
      toolName: event.toolName,
      inputArg,
      toolKind: event.toolKind,
      locations: editPayload.locations,
      editSig,
    });
    stream.pushToolCall({
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      text: initialTitle ?? event.toolCallId,
      input: inputArg,
      toolKind: event.toolKind,
      ...editPayload,
    });
    if (terminal) {
      stream.pushToolResult({
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        ...(initialTitle !== undefined ? { text: initialTitle } : {}),
        output: event.content?.text,
        ok,
        ...editPayload,
      });
    }
    return;
  }

  if (seen.settled) return;

  // mode:'patch' 更新/终态帧常省略 title 或只带 toolName（如 pi / antigravity）；
  // 已有显式 title 时不得被 bare toolName 覆写，只有此前无标题（曾退化为 toolCallId）才允许用 toolName 补位。
  const patchTitle = explicitTitle ?? (!seen.hasTitle && event.toolName ? event.toolName : undefined);
  const nextHasTitle = seen.hasTitle || explicitTitle !== undefined;
  const nextTitle = patchTitle ?? seen.title;
  const nextToolName = event.toolName ?? seen.toolName;
  const nextInputArg = inputArg ?? seen.inputArg;
  const incomingKind = event.toolKind;
  const nextToolKind =
    incomingKind && incomingKind !== 'other'
      ? incomingKind
      : seen.toolKind && seen.toolKind !== 'other'
        ? seen.toolKind
        : (incomingKind ?? seen.toolKind);

  const effectiveEditPayload: ChildToolEditPayload =
    seen.locations &&
    editPayload.locations &&
    seen.locations.length > editPayload.locations.length &&
    editPayload.patch === undefined
      ? { ...editPayload, locations: seen.locations }
      : editPayload;
  const nextLocations = effectiveEditPayload.locations ?? seen.locations;
  const editSig = JSON.stringify(effectiveEditPayload);

  const titleChanged = nextTitle !== seen.title;
  const nameChanged = nextToolName !== seen.toolName;
  const inputChanged = nextInputArg !== seen.inputArg;
  const kindChanged = nextToolKind !== seen.toolKind;
  const headerChanged = titleChanged || nameChanged || inputChanged || kindChanged;
  const editChanged = seen.editSig !== editSig;

  if ((!terminal && (headerChanged || editChanged)) || (terminal && headerChanged)) {
    stream.patchTool?.(event.toolCallId, {
      ...(nameChanged && nextToolName !== undefined ? { toolName: nextToolName } : {}),
      ...(titleChanged && patchTitle !== undefined ? { text: patchTitle } : {}),
      ...(inputChanged && nextInputArg !== undefined ? { input: nextInputArg } : {}),
      ...(kindChanged && nextToolKind !== undefined ? { toolKind: nextToolKind } : {}),
      ...effectiveEditPayload,
    });
    seen.hasTitle = nextHasTitle;
    seen.title = nextTitle;
    seen.toolName = nextToolName;
    seen.inputArg = nextInputArg;
    seen.toolKind = nextToolKind;
    seen.locations = nextLocations;
    seen.editSig = editSig;
  }

  if (terminal) {
    seen.settled = true;
    stream.pushToolResult({
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      ...(patchTitle !== undefined ? { text: patchTitle } : {}),
      output: event.content?.text,
      ok,
      ...effectiveEditPayload,
    });
  }
}
