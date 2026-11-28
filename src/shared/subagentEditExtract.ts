/**
 * subagentEditExtract — 子代理转录工具条目的结构化编辑元数据抽取（双端唯一真源）。
 *
 * 职责：把引擎落在 `SubagentTranscriptEntry` 上的结构化字段（`diff` / `patch` / `locations` /
 * `changeKind` / `additions` / `deletions`）与各引擎工具入参 JSON（`input`）归一化为
 * `EditCard` 消费的同一形状，使：
 *   1) XAgent / 适配器显式上报的结构化 diff 直接透传；
 *   2) 既有只落了 `input` JSON 的实时与历史转录（Claude Edit/Write/MultiEdit、
 *      Antigravity edit_file/write_file/replace_file_content/multi_replace_file_content/write_to_file、
 *      OMP edit/write、DSH edit/write/str_replace_editor/apply_patch、Kimi StrReplaceFile/WriteFile）
 *      在渲染还原时无损补出 `diff` / `patch` / `locations`，自动产出 `+N −N` 与 hunk 折叠 diff。
 *
 * 契约约束：
 *   - 契约 110：严禁兜底伪造 `changeKind: 'modify'`；仅在引擎显式上报时保留。
 *   - R2 边界：本文件只依赖 `@shared/*` 纯逻辑，不触 react / DOM / node。
 */

import { asRecord } from './jsonNarrow';
import { buildRows, foldRows } from './diffRows';
import type { SubagentTranscriptEntry } from './domain/engine';
import { isVirtualPath } from './virtualPath';

export interface SubagentEditMetadata {
  locations?: string[];
  diff?: { path: string; oldText?: string; newText?: string };
  patch?: string;
  changeKind?: 'add' | 'modify' | 'delete';
  additions?: number;
  deletions?: number;
}

export type SubagentEditSource = Pick<
  SubagentTranscriptEntry,
  'text' | 'input' | 'toolKind' | 'toolName' | 'locations' | 'diff' | 'patch' | 'changeKind' | 'additions' | 'deletions'
>;

const EDIT_TOOL_NAMES = new Set([
  'edit',
  'write',
  'patch',
  'multiedit',
  'notebookedit',
  'notebook_edit',
  'apply_patch',
  'str_replace_editor',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'edit_file',
  'write_file',
  'writefile',
  'strreplacefile',
  'create_file',
  'delete_file',
  'sed_file',
]);

const BARE_EDIT_NAMES = new Set([
  ...EDIT_TOOL_NAMES,
  'modify',
  'file',
  'files',
  'tool',
]);

const EDIT_PATH_KEYS = [
  'file_path',
  'path',
  'TargetFile',
  'Path',
  'notebook_path',
  'target_file',
  'AbsolutePath',
  'filePath',
  'file',
] as const;

const OLD_TEXT_KEYS = ['old_string', 'oldText', 'old_text', 'old_str', 'Target', 'TargetContent', 'old'] as const;
const NEW_TEXT_KEYS = ['new_string', 'newText', 'new_text', 'new_str', 'Replacement', 'ReplacementContent', 'new'] as const;
const WRITE_TEXT_KEYS = ['content', 'Content', 'CodeContent', 'file_text'] as const;
const MAX_PATCH_CHUNKS = 50;

/** 从带编辑动作前缀的标题剥除前缀本身（双端共用，防止 `Edited ` / `Wrote ` 等漏进文件路径）。 */
export const EDIT_VERB_PREFIX_RE =
  /^(?:edit(?:ed)?|write|wrote|written|patch(?:ed)?|modif(?:y|ied)|created?|updated?|deleted?)(?:\s*:\s*|\s+)/i;

/** 判定是否为 `str_replace_editor view` 只读命令（历史转录可能曾标成 `toolKind: 'edit'`）。 */
export function isStrReplaceViewCommand(toolName: string | undefined, input: string | undefined): boolean {
  return (toolName ?? '').trim().toLowerCase() === 'str_replace_editor' && parseInputRecord(input)?.command === 'view';
}

/** 判定条目是否属于编辑工具（优先相信非 `other` 的显式 `toolKind`；`str_replace_editor view` 例外视为只读）。 */
export function isEditLikeTool(
  entry: Pick<SubagentTranscriptEntry, 'toolKind' | 'toolName' | 'input' | 'diff' | 'patch'>,
): boolean {
  if (isStrReplaceViewCommand(entry.toolName, entry.input)) return false;
  const name = (entry.toolName ?? '').trim().toLowerCase();
  if (entry.toolKind === 'edit' || entry.toolKind === 'write') return true;
  if (entry.toolKind && entry.toolKind !== 'other') return false;
  if (entry.diff != null || entry.patch != null) return true;
  if (!name || name.includes('todo')) return false;
  return EDIT_TOOL_NAMES.has(name);
}

const STATUS_WORD_RE = /^(?:failed|succeeded|error|done|ok|completed|canceled|cancelled|pending|running|skipped|aborted|unknown)$/i;

/** 从带动作前缀的标题（如 `Edit src/a.ts` / `Edited src/a.ts`）剥出可信文件路径。 */
export function stripEditVerbPrefix(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const m = EDIT_VERB_PREFIX_RE.exec(trimmed);
  const candidate = (m ? trimmed.slice(m[0].length) : trimmed).trim();
  if (!candidate || BARE_EDIT_NAMES.has(candidate.toLowerCase())) return undefined;
  const hasSpace = /\s/.test(candidate);
  if (/[\\/]/.test(candidate)) {
    if (!hasSpace) return candidate;
    if (m !== null && /^(?:[A-Za-z]:[\\/]|[\\/.])/.test(candidate) && !/\s(?:failed|succeeded|error|done)$/i.test(candidate)) {
      return candidate;
    }
    return undefined;
  }
  if (
    !hasSpace &&
    /^[^\s]+(?:\.[A-Za-z0-9]{1,16})?$/.test(candidate) &&
    (candidate.includes('.') || (m !== null && !STATUS_WORD_RE.test(candidate)))
  ) {
    return candidate;
  }
  return undefined;
}

function firstStringProp(rec: Record<string, unknown>, keys: readonly string[], allowEmpty = false): string | undefined {
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === 'string' && (allowEmpty || val.length > 0)) return val;
  }
  return undefined;
}

function validLocations(raw: readonly string[] | undefined): string[] | undefined {
  if (!raw?.length) return undefined;
  const out = raw.filter((p) => typeof p === 'string' && p.trim().length > 0 && !isVirtualPath(p));
  return out.length > 0 ? out : undefined;
}

function parseInputRecord(raw: string | undefined): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return undefined;
  try {
    return asRecord(JSON.parse(trimmed));
  } catch {
    return undefined;
  }
}

interface EditChunk {
  oldText?: string;
  newText?: string;
  startLine?: number;
}

function collectChunks(obj: Record<string, unknown>): EditChunk[] | undefined {
  const rawList = Array.isArray(obj.edits)
    ? obj.edits
    : Array.isArray(obj.ReplacementChunks)
      ? obj.ReplacementChunks
      : undefined;
  if (!rawList?.length) return undefined;
  const chunks: EditChunk[] = [];
  for (const item of rawList) {
    const rec = asRecord(item);
    if (!rec) continue;
    const oldText = firstStringProp(rec, OLD_TEXT_KEYS, true);
    const newText = firstStringProp(rec, NEW_TEXT_KEYS, true);
    if (oldText === undefined && newText === undefined) continue;
    const rawStart = typeof rec.StartLine === 'number' && Number.isFinite(rec.StartLine) ? rec.StartLine : undefined;
    chunks.push({ oldText, newText, ...(rawStart !== undefined ? { startLine: rawStart } : {}) });
    if (chunks.length >= MAX_PATCH_CHUNKS) break;
  }
  return chunks.length > 0 ? chunks : undefined;
}

function synthesizePatchFromChunks(chunks: readonly EditChunk[]): string | undefined {
  const out: string[] = [];
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i]!;
    const header = chunk.startLine !== undefined ? `@@ -${chunk.startLine} +${chunk.startLine} @@` : `@@ chunk ${i + 1}/${chunks.length} @@`;
    out.push(header);
    const segments = foldRows(buildRows(chunk.oldText ?? null, chunk.newText ?? null), 3);
    for (const seg of segments) {
      if (seg.t === 'gap') {
        out.push('@@ ... @@');
        continue;
      }
      for (const r of seg.rows) {
        const prefix = r.t === 'add' ? '+' : r.t === 'del' ? '-' : ' ';
        out.push(`${prefix}${r.text}`);
      }
    }
  }
  return out.length > 0 ? out.join('\n') : undefined;
}

function parseBeginPatchText(raw: string): { locations?: string[]; patch?: string } {
  const locations: string[] = [];
  const patchLines: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line === '*** Begin Patch' || line === '*** End Patch' || line === '*** End of File') continue;
    const fileMatch = /^\*\*\* (?:Add|Update|Delete) File:\s*(.+)$/.exec(line);
    if (fileMatch?.[1]) {
      const p = fileMatch[1].trim();
      if (p && !isVirtualPath(p) && !locations.includes(p)) locations.push(p);
      patchLines.push(`@@ ${p} @@`);
      continue;
    }
    const moveMatch = /^\*\*\* Move to:\s*(.+)$/.exec(line);
    if (moveMatch?.[1]) {
      const p = moveMatch[1].trim();
      if (p && !isVirtualPath(p) && !locations.includes(p)) locations.push(p);
      patchLines.push(`@@ -> ${p} @@`);
      continue;
    }
    if (line.startsWith('@@') || line.startsWith('+') || line.startsWith('-') || line.startsWith(' ')) {
      patchLines.push(line);
    }
  }
  return {
    ...(locations.length > 0 ? { locations } : {}),
    ...(patchLines.length > 0 ? { patch: patchLines.join('\n') } : {}),
  };
}

function extractFromInput(
  entry: SubagentEditSource,
  existingPath: string | undefined,
): { path?: string; locations?: string[]; diff?: SubagentEditMetadata['diff']; patch?: string; multiChunk?: boolean } {
  const obj = parseInputRecord(entry.input);
  if (!obj) {
    if (typeof entry.input === 'string' && entry.input.includes('*** Begin Patch')) {
      const parsed = parseBeginPatchText(entry.input);
      return {
        path: parsed.locations?.[0] ?? existingPath,
        ...(parsed.locations ? { locations: parsed.locations } : {}),
        ...(parsed.patch ? { patch: parsed.patch } : {}),
        multiChunk: (parsed.locations?.length ?? 0) > 1,
      };
    }
    return {};
  }
  if (obj.command === 'view') return {};

  const rawPath = firstStringProp(obj, EDIT_PATH_KEYS);
  const path = (rawPath && !isVirtualPath(rawPath) ? rawPath : undefined) ?? existingPath;

  const beginPatchRaw =
    typeof obj.patch === 'string' && obj.patch.includes('*** Begin Patch')
      ? obj.patch
      : typeof obj.input === 'string' && obj.input.includes('*** Begin Patch')
        ? obj.input
        : undefined;
  if (beginPatchRaw !== undefined) {
    const parsed = parseBeginPatchText(beginPatchRaw);
    return {
      path: path ?? parsed.locations?.[0],
      ...(parsed.locations ? { locations: parsed.locations } : {}),
      ...(parsed.patch ? { patch: parsed.patch } : {}),
      multiChunk: (parsed.locations?.length ?? 0) > 1,
    };
  }
  if (typeof obj.patch === 'string' && obj.patch.trim()) {
    return { path, patch: obj.patch };
  }

  const chunks = collectChunks(obj);
  if (chunks) {
    if (chunks.length === 1 && path) {
      const only = chunks[0]!;
      return {
        path,
        diff: {
          path,
          ...(only.oldText !== undefined ? { oldText: only.oldText } : {}),
          ...(only.newText !== undefined ? { newText: only.newText } : {}),
        },
      };
    }
    const patch = synthesizePatchFromChunks(chunks);
    return { path, ...(patch ? { patch } : {}), multiChunk: true };
  }

  const nestedEdit = asRecord(obj.edit);
  const oldText =
    firstStringProp(obj, OLD_TEXT_KEYS, true) ??
    (nestedEdit ? firstStringProp(nestedEdit, OLD_TEXT_KEYS, true) : undefined);
  const newText =
    firstStringProp(obj, NEW_TEXT_KEYS, true) ??
    (nestedEdit ? firstStringProp(nestedEdit, NEW_TEXT_KEYS, true) : undefined);
  if (path && (oldText !== undefined || newText !== undefined)) {
    return {
      path,
      diff: {
        path,
        ...(oldText !== undefined ? { oldText } : {}),
        ...(newText !== undefined ? { newText } : {}),
      },
    };
  }

  const writeText = firstStringProp(obj, WRITE_TEXT_KEYS, true);
  if (path && writeText !== undefined) {
    return { path, diff: { path, newText: writeText } };
  }

  return { path };
}

export interface StructuredEditInput {
  locations?: readonly string[];
  diff?: { path: string; oldText?: string; newText?: string };
  patch?: string;
  changeKind?: unknown;
  additions?: unknown;
  deletions?: unknown;
}

/** 从工具结构化字段（事件/视图/内容）抽取编辑载荷，剔除虚拟路径与无正文空 diff。 */
export function pickStructuredEditPayload(source: StructuredEditInput): SubagentEditMetadata {
  const locations = validLocations(source.locations);
  const diff =
    source.diff?.path &&
    !isVirtualPath(source.diff.path) &&
    (source.diff.oldText !== undefined || source.diff.newText !== undefined)
      ? {
          path: source.diff.path,
          ...(source.diff.oldText !== undefined ? { oldText: source.diff.oldText } : {}),
          ...(source.diff.newText !== undefined ? { newText: source.diff.newText } : {}),
        }
      : undefined;
  const patch = typeof source.patch === 'string' && source.patch.trim() ? source.patch : undefined;
  const changeKind =
    source.changeKind === 'add' || source.changeKind === 'modify' || source.changeKind === 'delete'
      ? source.changeKind
      : undefined;
  const additions =
    typeof source.additions === 'number' && Number.isFinite(source.additions) && source.additions >= 0
      ? source.additions
      : undefined;
  const deletions =
    typeof source.deletions === 'number' && Number.isFinite(source.deletions) && source.deletions >= 0
      ? source.deletions
      : undefined;
  const fallbackLoc =
    !locations && source.diff?.path && !isVirtualPath(source.diff.path) ? [source.diff.path] : undefined;
  const resolvedLocations = locations ?? fallbackLoc;
  return {
    ...(resolvedLocations?.length ? { locations: resolvedLocations } : {}),
    ...(diff ? { diff } : {}),
    ...(patch ? { patch } : {}),
    ...(changeKind ? { changeKind } : {}),
    ...(additions !== undefined ? { additions } : {}),
    ...(deletions !== undefined ? { deletions } : {}),
  };
}

/** 从子代理转录条目中抽取并归一化编辑卡所需的全部结构化字段。 */
export function extractSubagentEditMeta(entry: SubagentEditSource): SubagentEditMetadata {
  const picked = pickStructuredEditPayload({
    locations: entry.locations,
    diff: entry.diff,
    patch: entry.patch,
    changeKind: entry.changeKind,
    additions: entry.additions,
    deletions: entry.deletions,
  });

  if (!isEditLikeTool(entry)) {
    return picked;
  }

  const rawTextPath = entry.text ? stripEditVerbPrefix(entry.text) : undefined;
  const safeTextPath = rawTextPath && !isVirtualPath(rawTextPath) ? rawTextPath : undefined;
  const explicitPath =
    picked.locations?.[0] ??
    (entry.diff?.path && !isVirtualPath(entry.diff.path) ? entry.diff.path : undefined);

  const needInputParse =
    picked.patch === undefined ||
    explicitPath === undefined ||
    (typeof entry.input === 'string' && entry.input.includes('*** Begin Patch'));
  const fromInput = needInputParse
    ? extractFromInput(entry, explicitPath ?? safeTextPath)
    : {};

  const preferInputPatch =
    picked.diff === undefined ||
    fromInput.multiChunk === true ||
    (picked.locations?.length ?? 0) > 1 ||
    (fromInput.locations?.length ?? 0) > 1;
  const diff = picked.diff ?? fromInput.diff;
  const patch = picked.patch ?? (preferInputPatch ? fromInput.patch : undefined);
  const explicitEntryLocs = validLocations(entry.locations);
  const fallbackPath = explicitPath ?? fromInput.path ?? safeTextPath;
  const locations =
    (fromInput.locations && fromInput.locations.length > (explicitEntryLocs?.length ?? picked.locations?.length ?? 0)
      ? fromInput.locations
      : undefined) ??
    explicitEntryLocs ??
    picked.locations ??
    fromInput.locations ??
    (diff?.path ? [diff.path] : fallbackPath ? [fallbackPath] : undefined);

  return {
    ...(locations?.length ? { locations } : {}),
    ...(diff ? { diff } : {}),
    ...(patch ? { patch } : {}),
    ...(picked.changeKind ? { changeKind: picked.changeKind } : {}),
    ...(picked.additions !== undefined ? { additions: picked.additions } : {}),
    ...(picked.deletions !== undefined ? { deletions: picked.deletions } : {}),
  };
}
