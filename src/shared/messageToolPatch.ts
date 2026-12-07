/**
 * messageToolPatch — `tool_call` 消息的增量 patch 编解码与轻量结构等价判据（纯函数，零平台依赖）。
 *
 * 背景（2026-11-27 Windows 长会话实测）：进行中的子代理工具卡单张可达 560–590 KB
 * （主要为 `content.progress.transcript` 与 `taskPrompt` / `text`），每次 progress/subagent
 * 刷新走整卡 `put` 会导致 journal 秒破 1 MB、进而每 0.8s 触发一次 58 MB 全量快照重写。
 *
 * 本模块提供 `diffToolCall` / `applyToolCallPatch` 互逆原语：
 *  - 仅在 `tool_call` 携带 `progress` / `subagent` / `taskPrompt` 且标识字段不变时启用；
 *  - 未变更的大字段（`taskPrompt` / `text` / 既有未改 transcript 条目 / `tail` 前缀）完全省略；
 *  - 单条 transcript 的 `text` / `output` 后缀增长进一步降级为 `transcriptAppend` 增量；
 *  - 遇未知顶层键或未知 progress 键变化、非单调/重复 seq 冲突等边界一律返回 undefined 回退全量 `put`，
 *    确保任何字段都不会被静默丢失。
 */

import type {
  PlanEntry,
  SubagentProgressEvent,
  SubagentTranscriptEntry,
  ToolCallContent,
  ToolCallStatus,
  UnifiedMessage,
} from './types';

export type ToolCallMessage = Extract<UnifiedMessage, { kind: 'tool_call' }>;
export type ToolProgress = NonNullable<ToolCallContent['progress']>;

export interface ToolTranscriptAppend {
  seq: number;
  field: 'text' | 'output';
  delta: string;
}

export interface ToolProgressPatch {
  line?: string;
  unsetLine?: true;
  activity?: ToolProgress['activity'];
  unsetActivity?: true;
  tail?: string[];
  unsetTail?: true;
  tailDrop?: number;
  tailAppend?: string[];
  events?: SubagentProgressEvent[];
  unsetEvents?: true;
  eventsDrop?: number;
  eventsAppend?: SubagentProgressEvent[];
  transcript?: SubagentTranscriptEntry[];
  unsetTranscript?: true;
  transcriptDrop?: number;
  transcriptUpsert?: SubagentTranscriptEntry[];
  transcriptAppend?: ToolTranscriptAppend[];
  transcriptRef?: string;
  unsetTranscriptRef?: true;
  transcriptCount?: number;
  unsetTranscriptCount?: true;
}

export type ToolCallUnsetField = 'toolName' | 'locations' | 'durationMs';

export interface ToolCallPatch {
  title?: string;
  toolKind?: string;
  toolName?: string;
  status?: ToolCallStatus;
  locations?: string[];
  durationMs?: number;
  unsetFields?: ToolCallUnsetField[];
  contentSet?: Partial<Omit<ToolCallContent, 'progress'>>;
  contentUnset?: string[];
  progress?: ToolProgressPatch;
  replaceProgress?: ToolProgress;
  unsetProgress?: true;
}

const KNOWN_TOOL_KEYS = new Set([
  'kind',
  'id',
  'turnId',
  'toolCallId',
  'createdAt',
  'title',
  'toolKind',
  'toolName',
  'status',
  'locations',
  'durationMs',
  'content',
]);

const KNOWN_PROGRESS_KEYS = new Set([
  'line',
  'tail',
  'events',
  'transcript',
  'transcriptRef',
  'transcriptCount',
  'activity',
]);

/** 有界深相等（JSON 值安全口径：同 key 下 undefined 与缺键视作等价，与 JSON.stringify 对齐）。 */
export function valuesEqual(a: unknown, b: unknown, depth = 0): boolean {
  if (Object.is(a, b)) return true;
  if (depth >= 6 || typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) {
    return false;
  }
  const aArr = Array.isArray(a);
  const bArr = Array.isArray(b);
  if (aArr || bArr) {
    if (!aArr || !bArr || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!valuesEqual(a[i], b[i], depth + 1)) return false;
    }
    return true;
  }
  const aRec = a as Record<string, unknown>;
  const bRec = b as Record<string, unknown>;
  for (const k of Object.keys(aRec)) {
    if (!valuesEqual(aRec[k], bRec[k], depth + 1)) return false;
  }
  for (const k of Object.keys(bRec)) {
    if (!(k in aRec) && bRec[k] !== undefined) return false;
  }
  return true;
}

/** 扁平记录值浅相等（transcript 条目 / progress event / activity 等纯原始值字段对象）。 */
export function shallowObjectEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  const aRec = a as Record<string, unknown>;
  const bRec = b as Record<string, unknown>;
  for (const k of Object.keys(aRec)) {
    if (!Object.is(aRec[k], bRec[k])) return false;
  }
  for (const k of Object.keys(bRec)) {
    if (!(k in aRec) && bRec[k] !== undefined) return false;
  }
  return true;
}

export function stringArrayEqual(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function planEntriesEqual(a: readonly PlanEntry[], b: readonly PlanEntry[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const ae = a[i]!;
    const be = b[i]!;
    if (ae.content !== be.content || ae.status !== be.status || ae.priority !== be.priority) return false;
  }
  return true;
}

function transcriptEntryFieldAppend(
  oldEntry: SubagentTranscriptEntry,
  nextEntry: SubagentTranscriptEntry,
): ToolTranscriptAppend | undefined {
  const oRec = oldEntry as unknown as Record<string, unknown>;
  const nRec = nextEntry as unknown as Record<string, unknown>;
  let diffKey: string | undefined;
  for (const k of Object.keys(oRec)) {
    if (!Object.is(oRec[k], nRec[k])) {
      if (diffKey !== undefined) return undefined;
      diffKey = k;
    }
  }
  for (const k of Object.keys(nRec)) {
    if (!(k in oRec) && nRec[k] !== undefined) {
      if (diffKey !== undefined) return undefined;
      diffKey = k;
    }
  }
  if (diffKey !== 'text' && diffKey !== 'output') return undefined;
  const ov = oRec[diffKey];
  const nv = nRec[diffKey];
  if (typeof ov !== 'string' || typeof nv !== 'string') return undefined;
  if (nv.length <= ov.length || !nv.startsWith(ov)) return undefined;
  return { seq: nextEntry.seq, field: diffKey, delta: nv.slice(ov.length) };
}

type SlidingArrayDiff<T> =
  | { kind: 'same' }
  | { kind: 'unset' }
  | { kind: 'replace'; value: T[] }
  | { kind: 'delta'; drop: number; append: T[] };

function diffSlidingArray<T>(
  oldArr: readonly T[] | undefined,
  nextArr: readonly T[] | undefined,
  eq: (a: T, b: T) => boolean,
): SlidingArrayDiff<T> {
  if (oldArr === nextArr) return { kind: 'same' };
  if (nextArr === undefined) return { kind: 'unset' };
  if (!oldArr || oldArr.length === 0 || nextArr.length === 0) {
    return { kind: 'replace', value: [...nextArr] };
  }
  // 快路径：drop = 0（绝大多数流式追加场景）。
  if (nextArr.length >= oldArr.length) {
    let prefixMatch = true;
    for (let i = 0; i < oldArr.length; i++) {
      if (!eq(oldArr[i]!, nextArr[i]!)) {
        prefixMatch = false;
        break;
      }
    }
    if (prefixMatch) {
      if (nextArr.length === oldArr.length) return { kind: 'same' };
      return { kind: 'delta', drop: 0, append: nextArr.slice(oldArr.length) };
    }
  }
  // 环形窗口前移：寻找最小 drop 使 oldArr[drop..] 与 nextArr 前缀重合。
  for (let drop = 1; drop < oldArr.length; drop++) {
    const keep = oldArr.length - drop;
    if (nextArr.length < keep) continue;
    let match = true;
    for (let i = 0; i < keep; i++) {
      if (!eq(oldArr[drop + i]!, nextArr[i]!)) {
        match = false;
        break;
      }
    }
    if (match) {
      return { kind: 'delta', drop, append: nextArr.slice(keep) };
    }
  }
  return { kind: 'replace', value: [...nextArr] };
}

type TranscriptDiff =
  | { kind: 'same' }
  | { kind: 'unset' }
  | { kind: 'replace'; value: SubagentTranscriptEntry[] }
  | { kind: 'delta'; drop: number; upsert: SubagentTranscriptEntry[]; append: ToolTranscriptAppend[] };

function diffTranscript(
  oldT: readonly SubagentTranscriptEntry[] | undefined,
  nextT: readonly SubagentTranscriptEntry[] | undefined,
): TranscriptDiff {
  if (oldT === nextT) return { kind: 'same' };
  if (nextT === undefined) return { kind: 'unset' };
  if (!oldT || oldT.length === 0 || nextT.length === 0) {
    return { kind: 'replace', value: [...nextT] };
  }
  const firstSeq = nextT[0]!.seq;
  let drop = -1;
  for (let d = 0; d < oldT.length; d++) {
    if (oldT[d]!.seq === firstSeq) {
      drop = d;
      break;
    }
  }
  if (drop < 0) return { kind: 'replace', value: [...nextT] };
  const keep = oldT.length - drop;
  if (nextT.length < keep) return { kind: 'replace', value: [...nextT] };

  const upsert: SubagentTranscriptEntry[] = [];
  const append: ToolTranscriptAppend[] = [];
  let monotonic = true;
  let prevSeq = -Infinity;

  for (let i = 0; i < keep; i++) {
    const oe = oldT[drop + i]!;
    const ne = nextT[i]!;
    if (oe.seq !== ne.seq) return { kind: 'replace', value: [...nextT] };
    if (ne.seq <= prevSeq) monotonic = false;
    prevSeq = ne.seq;
    if (oe === ne) continue;
    const fieldAppend = transcriptEntryFieldAppend(oe, ne);
    if (fieldAppend) {
      append.push(fieldAppend);
      continue;
    }
    if (shallowObjectEqual(oe, ne)) continue;
    upsert.push(ne);
  }

  let seenSeqs: Set<number> | undefined;
  const ensureSeen = (upto: number): Set<number> => {
    if (!seenSeqs) {
      seenSeqs = new Set<number>();
      for (let j = 0; j < upto; j++) seenSeqs.add(nextT[j]!.seq);
    }
    return seenSeqs;
  };
  if (!monotonic && (upsert.length > 0 || append.length > 0 || nextT.length > keep)) {
    // 非单调转录先验证保留段无重复 seq，避免按 seq upsert 错命中。
    const seen = ensureSeen(keep);
    if (seen.size !== keep) return { kind: 'replace', value: [...nextT] };
  }

  for (let i = keep; i < nextT.length; i++) {
    const ne = nextT[i]!;
    if (monotonic && ne.seq > prevSeq) {
      prevSeq = ne.seq;
    } else {
      const seen = ensureSeen(i);
      if (seen.has(ne.seq)) return { kind: 'replace', value: [...nextT] };
      seen.add(ne.seq);
      monotonic = false;
    }
    upsert.push(ne);
  }

  if (drop === 0 && upsert.length === 0 && append.length === 0) return { kind: 'same' };
  return { kind: 'delta', drop, upsert, append };
}

function diffToolProgress(
  oldP: ToolProgress,
  nextP: ToolProgress,
): { ok: false } | { ok: true; patch: ToolProgressPatch | undefined } {
  const oRec = oldP as Record<string, unknown>;
  const nRec = nextP as Record<string, unknown>;
  for (const k of Object.keys(oRec)) {
    if (!KNOWN_PROGRESS_KEYS.has(k) && !Object.is(oRec[k], nRec[k])) return { ok: false };
  }
  for (const k of Object.keys(nRec)) {
    if (!KNOWN_PROGRESS_KEYS.has(k) && !Object.is(oRec[k], nRec[k])) return { ok: false };
  }

  const patch: ToolProgressPatch = {};
  let hasChange = false;

  if (oldP.line !== nextP.line) {
    hasChange = true;
    if (nextP.line === undefined) patch.unsetLine = true;
    else patch.line = nextP.line;
  }

  if (!shallowObjectEqual(oldP.activity, nextP.activity)) {
    hasChange = true;
    if (nextP.activity === undefined) patch.unsetActivity = true;
    else patch.activity = nextP.activity;
  }

  const tailDiff = diffSlidingArray(oldP.tail, nextP.tail, (a, b) => a === b);
  if (tailDiff.kind === 'unset') {
    hasChange = true;
    patch.unsetTail = true;
  } else if (tailDiff.kind === 'replace') {
    hasChange = true;
    patch.tail = tailDiff.value;
  } else if (tailDiff.kind === 'delta') {
    hasChange = true;
    if (tailDiff.drop > 0) patch.tailDrop = tailDiff.drop;
    if (tailDiff.append.length > 0) patch.tailAppend = tailDiff.append;
  }

  const eventsDiff = diffSlidingArray(oldP.events, nextP.events, shallowObjectEqual);
  if (eventsDiff.kind === 'unset') {
    hasChange = true;
    patch.unsetEvents = true;
  } else if (eventsDiff.kind === 'replace') {
    hasChange = true;
    patch.events = eventsDiff.value;
  } else if (eventsDiff.kind === 'delta') {
    hasChange = true;
    if (eventsDiff.drop > 0) patch.eventsDrop = eventsDiff.drop;
    if (eventsDiff.append.length > 0) patch.eventsAppend = eventsDiff.append;
  }

  const trDiff = diffTranscript(oldP.transcript, nextP.transcript);
  if (trDiff.kind === 'unset') {
    hasChange = true;
    patch.unsetTranscript = true;
  } else if (trDiff.kind === 'replace') {
    hasChange = true;
    patch.transcript = trDiff.value;
  } else if (trDiff.kind === 'delta') {
    hasChange = true;
    if (trDiff.drop > 0) patch.transcriptDrop = trDiff.drop;
    if (trDiff.upsert.length > 0) patch.transcriptUpsert = trDiff.upsert;
    if (trDiff.append.length > 0) patch.transcriptAppend = trDiff.append;
  }

  if (oldP.transcriptRef !== nextP.transcriptRef) {
    hasChange = true;
    if (nextP.transcriptRef === undefined) patch.unsetTranscriptRef = true;
    else patch.transcriptRef = nextP.transcriptRef;
  }

  if (oldP.transcriptCount !== nextP.transcriptCount) {
    hasChange = true;
    if (nextP.transcriptCount === undefined) patch.unsetTranscriptCount = true;
    else patch.transcriptCount = nextP.transcriptCount;
  }

  return { ok: true, patch: hasChange ? patch : undefined };
}

/** 推导 `tool_call` 增量 patch；不符合条件、存在未知键变化或无实质差异时返回 undefined（回退全量 put）。 */
export function diffToolCall(old: UnifiedMessage, next: UnifiedMessage): ToolCallPatch | undefined {
  if (old.kind !== 'tool_call' || next.kind !== 'tool_call') return undefined;
  const oldContent = old.content;
  const nextContent = next.content;
  if (oldContent === undefined || nextContent === undefined) return undefined;
  if (
    oldContent.progress === undefined &&
    nextContent.progress === undefined &&
    oldContent.subagent === undefined &&
    nextContent.subagent === undefined &&
    oldContent.taskPrompt === undefined
  ) {
    return undefined;
  }
  if (
    old.id !== next.id ||
    old.turnId !== next.turnId ||
    old.toolCallId !== next.toolCallId ||
    old.createdAt !== next.createdAt
  ) {
    return undefined;
  }

  const oTop = old as unknown as Record<string, unknown>;
  const nTop = next as unknown as Record<string, unknown>;
  for (const k of Object.keys(oTop)) {
    if (!KNOWN_TOOL_KEYS.has(k) && !Object.is(oTop[k], nTop[k])) return undefined;
  }
  for (const k of Object.keys(nTop)) {
    if (!KNOWN_TOOL_KEYS.has(k) && !Object.is(oTop[k], nTop[k])) return undefined;
  }

  const patch: ToolCallPatch = {};
  const unsetFields: ToolCallUnsetField[] = [];
  let hasChange = false;

  if (old.title !== next.title) {
    patch.title = next.title;
    hasChange = true;
  }
  if (old.toolKind !== next.toolKind) {
    patch.toolKind = next.toolKind;
    hasChange = true;
  }
  if (old.toolName !== next.toolName) {
    hasChange = true;
    if (next.toolName === undefined) unsetFields.push('toolName');
    else patch.toolName = next.toolName;
  }
  if (old.status !== next.status) {
    patch.status = next.status;
    hasChange = true;
  }
  if (!stringArrayEqual(old.locations, next.locations)) {
    hasChange = true;
    if (next.locations === undefined) unsetFields.push('locations');
    else patch.locations = next.locations;
  }
  if (old.durationMs !== next.durationMs) {
    hasChange = true;
    if (next.durationMs === undefined) unsetFields.push('durationMs');
    else patch.durationMs = next.durationMs;
  }
  if (unsetFields.length > 0) patch.unsetFields = unsetFields;

  if (oldContent !== nextContent) {
    const oRec = oldContent as Record<string, unknown>;
    const nRec = nextContent as Record<string, unknown>;
    const contentSet: Record<string, unknown> = {};
    const contentUnset: string[] = [];
    let hasContentSet = false;

    for (const k of Object.keys(nRec)) {
      if (k === 'progress') continue;
      const ov = oRec[k];
      const nv = nRec[k];
      if (ov === nv) continue;
      if (nv === undefined) {
        if (ov !== undefined) contentUnset.push(k);
        continue;
      }
      if (!valuesEqual(ov, nv)) {
        contentSet[k] = nv;
        hasContentSet = true;
      }
    }
    for (const k of Object.keys(oRec)) {
      if (k === 'progress' || k in nRec) continue;
      if (oRec[k] !== undefined) contentUnset.push(k);
    }
    if (hasContentSet) {
      patch.contentSet = contentSet as Partial<Omit<ToolCallContent, 'progress'>>;
      hasChange = true;
    }
    if (contentUnset.length > 0) {
      patch.contentUnset = contentUnset;
      hasChange = true;
    }

    const oldP = oldContent.progress;
    const nextP = nextContent.progress;
    if (oldP !== nextP) {
      if (nextP === undefined) {
        patch.unsetProgress = true;
        hasChange = true;
      } else if (oldP === undefined) {
        patch.replaceProgress = nextP;
        hasChange = true;
      } else {
        const res = diffToolProgress(oldP, nextP);
        if (!res.ok) return undefined;
        if (res.patch) {
          patch.progress = res.patch;
          hasChange = true;
        }
      }
    }
  }

  return hasChange ? patch : undefined;
}

function findTranscriptIndexBySeq(arr: readonly SubagentTranscriptEntry[], seq: number): number {
  for (let i = arr.length - 1; i >= 0; i--) {
    if (arr[i]!.seq === seq) return i;
  }
  return -1;
}

function applyProgressPatch(
  prev: ToolProgress | undefined,
  patch: ToolProgressPatch,
  strict: boolean,
): ToolProgress {
  const out: ToolProgress = { ...(prev ?? {}) };

  if (patch.unsetLine) delete out.line;
  else if (patch.line !== undefined) out.line = patch.line;

  if (patch.unsetActivity) delete out.activity;
  else if (patch.activity !== undefined) out.activity = patch.activity;

  if (patch.unsetTail) {
    delete out.tail;
  } else if (patch.tail !== undefined) {
    out.tail = patch.tail;
  } else if (patch.tailDrop || patch.tailAppend?.length) {
    const base = (prev?.tail ?? []).slice(patch.tailDrop ?? 0);
    if (patch.tailAppend?.length) base.push(...patch.tailAppend);
    out.tail = base;
  }

  if (patch.unsetEvents) {
    delete out.events;
  } else if (patch.events !== undefined) {
    out.events = patch.events;
  } else if (patch.eventsDrop || patch.eventsAppend?.length) {
    const base = (prev?.events ?? []).slice(patch.eventsDrop ?? 0);
    if (patch.eventsAppend?.length) base.push(...patch.eventsAppend);
    out.events = base;
  }

  if (patch.unsetTranscript) {
    delete out.transcript;
  } else if (patch.transcript !== undefined) {
    out.transcript = patch.transcript;
  } else if (
    patch.transcriptDrop ||
    patch.transcriptUpsert?.length ||
    patch.transcriptAppend?.length
  ) {
    const arr = (prev?.transcript ?? []).slice(patch.transcriptDrop ?? 0);
    const totalMut = (patch.transcriptUpsert?.length ?? 0) + (patch.transcriptAppend?.length ?? 0);
    let seqMap: Map<number, number> | undefined;
    if (totalMut > 8) {
      seqMap = new Map<number, number>();
      for (let i = 0; i < arr.length; i++) seqMap.set(arr[i]!.seq, i);
    }
    const indexOfSeq = (seq: number): number =>
      seqMap ? (seqMap.get(seq) ?? -1) : findTranscriptIndexBySeq(arr, seq);

    if (patch.transcriptUpsert?.length) {
      for (const entry of patch.transcriptUpsert) {
        const idx = indexOfSeq(entry.seq);
        if (idx >= 0) {
          arr[idx] = entry;
        } else {
          if (seqMap) seqMap.set(entry.seq, arr.length);
          arr.push(entry);
        }
      }
    }
    if (patch.transcriptAppend?.length) {
      for (const app of patch.transcriptAppend) {
        const idx = indexOfSeq(app.seq);
        if (idx < 0) {
          if (strict) throw new Error(`applyOps: patchTool transcript seq ${app.seq} not found`);
          continue;
        }
        const cur = arr[idx]!;
        const existing = cur[app.field];
        if (typeof existing !== 'string') {
          if (strict) throw new Error(`applyOps: patchTool transcript seq ${app.seq} field "${app.field}" is not string`);
          continue;
        }
        arr[idx] = { ...cur, [app.field]: existing + app.delta };
      }
    }
    out.transcript = arr;
  }

  if (patch.unsetTranscriptRef) delete out.transcriptRef;
  else if (patch.transcriptRef !== undefined) out.transcriptRef = patch.transcriptRef;

  if (patch.unsetTranscriptCount) delete out.transcriptCount;
  else if (patch.transcriptCount !== undefined) out.transcriptCount = patch.transcriptCount;

  return out;
}

/** 将 `ToolCallPatch` 不可变地应用到已有 `tool_call` 消息。 */
export function applyToolCallPatch(
  old: ToolCallMessage,
  patch: ToolCallPatch,
  strict: boolean,
): ToolCallMessage {
  const next: ToolCallMessage = { ...old };
  if (patch.title !== undefined) next.title = patch.title;
  if (patch.toolKind !== undefined) next.toolKind = patch.toolKind;
  if (patch.toolName !== undefined) next.toolName = patch.toolName;
  if (patch.status !== undefined) next.status = patch.status;
  if (patch.locations !== undefined) next.locations = patch.locations;
  if (patch.durationMs !== undefined) next.durationMs = patch.durationMs;
  if (patch.unsetFields?.length) {
    for (const field of patch.unsetFields) delete next[field];
  }

  const contentChanged =
    patch.contentSet !== undefined ||
    (patch.contentUnset !== undefined && patch.contentUnset.length > 0) ||
    patch.progress !== undefined ||
    patch.replaceProgress !== undefined ||
    patch.unsetProgress === true;

  if (contentChanged) {
    const content: ToolCallContent = { ...(old.content ?? {}) };
    if (patch.contentSet) {
      Object.assign(content, patch.contentSet);
    }
    if (patch.contentUnset?.length) {
      const rec = content as Record<string, unknown>;
      for (const k of patch.contentUnset) delete rec[k];
    }
    if (patch.unsetProgress) {
      delete content.progress;
    } else if (patch.replaceProgress !== undefined) {
      content.progress = patch.replaceProgress;
    } else if (patch.progress !== undefined) {
      content.progress = applyProgressPatch(old.content?.progress, patch.progress, strict);
    }
    next.content = content;
  }

  return next;
}
