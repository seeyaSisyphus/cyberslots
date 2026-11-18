import type { EngineId } from '@shared/types';
import { decodeResult, emptyDecodeResult, type WireDecodeResult } from './decoderContract';
import type { ProtocolIssue } from './protocolIssue';

export interface DialectHandledEntry {
  readonly route?: string;
  readonly note?: string;
}

export interface DialectFrameCatalogInit {
  readonly engine: EngineId;
  /** 已审阅并由适配器/内核消费的入站帧类型。 */
  readonly handled: readonly string[] | Readonly<Record<string, DialectHandledEntry | string>>;
  /** 已审阅且刻意忽略的入站帧类型 -> 忽略原因（必填非空字符串）。 */
  readonly ignored?: Readonly<Record<string, string>>;
  /** 产出 issue detail 时的前缀（如 `'sse:'` / `'kap:'` / `'event:'`）。 */
  readonly detailPrefix?: string;
}

export interface DialectFrameCatalog {
  readonly engine: EngineId;
  readonly detailPrefix: string;
  readonly handled: Readonly<Record<string, DialectHandledEntry>>;
  readonly ignored: Readonly<Record<string, string>>;
  classify(frameType: string): 'handled' | 'ignored' | 'unknown';
  isHandled(frameType: string): boolean;
  isIgnored(frameType: string): boolean;
  ignoreReason(frameType: string): string | undefined;
  listKnownTypes(): { readonly handled: readonly string[]; readonly ignored: readonly string[] };
}

export type InboundFrameClassification =
  | { readonly status: 'handled'; readonly type: string; readonly result: WireDecodeResult }
  | {
      readonly status: 'ignored';
      readonly type: string;
      readonly reason: string;
      readonly issue?: ProtocolIssue;
      readonly result: WireDecodeResult;
    }
  | {
      readonly status: 'unknown';
      readonly type: string;
      readonly issue: ProtocolIssue;
      readonly result: WireDecodeResult;
    };

export interface DialectFrameCensusEntry {
  readonly classification: 'handled' | 'ignored' | 'unknown';
  readonly count: number;
  readonly fields: readonly string[];
}

export interface DialectCensusSnapshot {
  readonly engine: EngineId;
  readonly totalFrames: number;
  readonly frames: Readonly<Record<string, DialectFrameCensusEntry>>;
}

export interface DialectCensusDiff {
  readonly engine: EngineId;
  readonly addedFrames: readonly string[];
  readonly removedFrames: readonly string[];
  readonly addedFields: Readonly<Record<string, readonly string[]>>;
  readonly removedFields: Readonly<Record<string, readonly string[]>>;
  readonly unclassifiedFrames: readonly string[];
}

export interface ClassifyInboundOptions {
  readonly detailPrefix?: string;
  /** 是否在 safe-ignore 命中时产出 `safe-ignore` ProtocolIssue。默认 true。 */
  readonly emitSafeIgnoreIssue?: boolean;
  /** 可选覆盖 issue.detail（不含 detailPrefix 逻辑，直接作为 detail）。 */
  readonly issueDetail?: string;
  /** 可选实时字段/帧类型采样器。 */
  readonly census?: DialectCensusTracker;
  /** 仅用于本次调用的额外 handled 帧集合。 */
  readonly extraHandled?: ReadonlySet<string>;
}

const MAX_CENSUS_FRAME_TYPES = 512;
const MAX_CENSUS_FIELDS_PER_FRAME = 128;
const NESTED_FIELD_CONTAINERS = ['params', 'data', 'update', 'properties', 'payload', 'message'] as const;

function normalizeHandled(
  input: DialectFrameCatalogInit['handled'],
): { map: Record<string, DialectHandledEntry>; set: Set<string> } {
  const map: Record<string, DialectHandledEntry> = {};
  const set = new Set<string>();
  if (Array.isArray(input)) {
    for (const key of input) {
      const normalized = String(key).trim();
      if (!normalized) continue;
      map[normalized] = Object.freeze({});
      set.add(normalized);
    }
    return { map, set };
  }
  for (const [key, entry] of Object.entries(input)) {
    const normalized = key.trim();
    if (!normalized) continue;
    if (typeof entry === 'string') {
      map[normalized] = Object.freeze({ note: entry });
    } else {
      map[normalized] = Object.freeze({ ...entry });
    }
    set.add(normalized);
  }
  return { map, set };
}

/**
 * 声明单个引擎的入站帧目录（handled / ignored + 理由），作为该方言的唯一帧分类真相源。
 */
export function defineDialectCatalog(init: DialectFrameCatalogInit): DialectFrameCatalog {
  const { map: handledMap, set: handledSet } = normalizeHandled(init.handled);
  const ignoredMap: Record<string, string> = {};
  for (const [key, reason] of Object.entries(init.ignored ?? {})) {
    const normalized = key.trim();
    const cleanReason = String(reason ?? '').trim();
    if (!normalized || !cleanReason) continue;
    if (handledSet.has(normalized)) {
      throw new Error(`DialectFrameCatalog(${init.engine}): frame "${normalized}" cannot be both handled and ignored`);
    }
    ignoredMap[normalized] = cleanReason;
  }

  const frozenHandled = Object.freeze(handledMap);
  const frozenIgnored = Object.freeze(ignoredMap);
  const detailPrefix = init.detailPrefix ?? '';

  return Object.freeze({
    engine: init.engine,
    detailPrefix,
    handled: frozenHandled,
    ignored: frozenIgnored,
    classify(frameType: string): 'handled' | 'ignored' | 'unknown' {
      if (handledSet.has(frameType)) return 'handled';
      if (Object.prototype.hasOwnProperty.call(frozenIgnored, frameType)) return 'ignored';
      return 'unknown';
    },
    isHandled(frameType: string): boolean {
      return handledSet.has(frameType);
    },
    isIgnored(frameType: string): boolean {
      return Object.prototype.hasOwnProperty.call(frozenIgnored, frameType);
    },
    ignoreReason(frameType: string): string | undefined {
      return Object.prototype.hasOwnProperty.call(frozenIgnored, frameType) ? frozenIgnored[frameType] : undefined;
    },
    listKnownTypes(): { readonly handled: readonly string[]; readonly ignored: readonly string[] } {
      return {
        handled: Object.keys(frozenHandled).sort(),
        ignored: Object.keys(frozenIgnored).sort(),
      };
    },
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function extractCensusFields(raw: unknown): string[] {
  if (!isPlainRecord(raw)) return [];
  const fields: string[] = [];
  for (const key of Object.keys(raw)) {
    if (fields.length >= MAX_CENSUS_FIELDS_PER_FRAME) break;
    fields.push(key);
  }
  for (const container of NESTED_FIELD_CONTAINERS) {
    if (fields.length >= MAX_CENSUS_FIELDS_PER_FRAME) break;
    const nested = raw[container];
    if (!isPlainRecord(nested)) continue;
    for (const subKey of Object.keys(nested)) {
      if (fields.length >= MAX_CENSUS_FIELDS_PER_FRAME) break;
      fields.push(`${container}.${subKey}`);
    }
  }
  return fields;
}

/**
 * 有界入站帧普查器（Census）：统计帧类型出现次数与出现过的字段集合，用于升级前后 diff。
 */
export class DialectCensusTracker {
  private totalFrames = 0;
  private readonly entries = new Map<
    string,
    { classification: 'handled' | 'ignored' | 'unknown'; count: number; fields: Set<string> }
  >();

  constructor(private readonly engine: EngineId) {}

  record(frameType: string, classification: 'handled' | 'ignored' | 'unknown', raw?: unknown): void {
    const key = frameType.trim() || '(missing)';
    this.totalFrames += 1;
    let entry = this.entries.get(key);
    if (!entry) {
      if (this.entries.size >= MAX_CENSUS_FRAME_TYPES) return;
      entry = { classification, count: 0, fields: new Set<string>() };
      this.entries.set(key, entry);
    } else if (classification !== entry.classification && entry.classification === 'unknown') {
      entry.classification = classification;
    }
    entry.count += 1;
    for (const field of extractCensusFields(raw)) {
      if (entry.fields.size >= MAX_CENSUS_FIELDS_PER_FRAME) break;
      entry.fields.add(field);
    }
  }

  snapshot(): DialectCensusSnapshot {
    const frames: Record<string, DialectFrameCensusEntry> = {};
    for (const frameType of [...this.entries.keys()].sort()) {
      const entry = this.entries.get(frameType)!;
      frames[frameType] = {
        classification: entry.classification,
        count: entry.count,
        fields: [...entry.fields].sort(),
      };
    }
    return {
      engine: this.engine,
      totalFrames: this.totalFrames,
      frames,
    };
  }

  reset(): void {
    this.totalFrames = 0;
    this.entries.clear();
  }
}

/**
 * 对单条入站帧执行统一分类、普查计数与 ProtocolIssue 构造（不改任何业务路由）。
 */
export function classifyInboundFrame(
  catalog: DialectFrameCatalog,
  frameType: string | undefined,
  raw?: unknown,
  options?: ClassifyInboundOptions,
): InboundFrameClassification {
  const normalizedType = typeof frameType === 'string' ? frameType.trim() : '';
  const prefix = options?.detailPrefix ?? catalog.detailPrefix;
  const detail = options?.issueDetail ?? `${prefix}${normalizedType || 'missing'}`;

  let status: 'handled' | 'ignored' | 'unknown' = 'unknown';
  if (normalizedType) {
    if (options?.extraHandled?.has(normalizedType)) {
      status = 'handled';
    } else {
      status = catalog.classify(normalizedType);
    }
  }

  options?.census?.record(normalizedType || 'missing', status, raw);

  if (status === 'handled') {
    return {
      status: 'handled',
      type: normalizedType,
      result: emptyDecodeResult(),
    };
  }

  if (status === 'ignored') {
    const reason = catalog.ignoreReason(normalizedType) ?? 'known-ignored';
    const emitSafeIgnore = options?.emitSafeIgnoreIssue !== false;
    const issue: ProtocolIssue | undefined = emitSafeIgnore
      ? {
          kind: 'safe-ignore',
          engine: catalog.engine,
          detail,
          severity: 'info',
        }
      : undefined;
    return {
      status: 'ignored',
      type: normalizedType,
      reason,
      ...(issue ? { issue } : {}),
      result: issue ? decodeResult([], [issue]) : emptyDecodeResult(),
    };
  }

  const issue: ProtocolIssue = {
    kind: 'unknown',
    engine: catalog.engine,
    detail,
    ...(raw !== undefined ? { raw } : {}),
    severity: 'warn',
  };
  return {
    status: 'unknown',
    type: normalizedType || 'missing',
    issue,
    result: decodeResult([], [issue]),
  };
}

/**
 * 对比基线与候选版本的入站帧 Census 快照，列出新增/删除帧、字段集合差异及未分类帧。
 */
export function diffDialectCensus(
  baseline: DialectCensusSnapshot,
  candidate: DialectCensusSnapshot,
  catalog?: DialectFrameCatalog,
): DialectCensusDiff {
  const baseKeys = new Set(Object.keys(baseline.frames));
  const candKeys = new Set(Object.keys(candidate.frames));

  const addedFrames = [...candKeys].filter((k) => !baseKeys.has(k)).sort();
  const removedFrames = [...baseKeys].filter((k) => !candKeys.has(k)).sort();
  const addedFields: Record<string, string[]> = {};
  const removedFields: Record<string, string[]> = {};
  const unclassifiedSet = new Set<string>();

  for (const frameType of [...candKeys].sort()) {
    const candEntry = candidate.frames[frameType]!;
    const catalogStatus = catalog ? catalog.classify(frameType) : candEntry.classification;
    if (catalogStatus === 'unknown') {
      unclassifiedSet.add(frameType);
    }
    const baseEntry = baseline.frames[frameType];
    if (!baseEntry) {
      if (candEntry.fields.length > 0) {
        addedFields[frameType] = [...candEntry.fields].sort();
      }
      continue;
    }
    const baseFieldSet = new Set(baseEntry.fields);
    const candFieldSet = new Set(candEntry.fields);
    const added = [...candFieldSet].filter((f) => !baseFieldSet.has(f)).sort();
    const removed = [...baseFieldSet].filter((f) => !candFieldSet.has(f)).sort();
    if (added.length > 0) addedFields[frameType] = added;
    if (removed.length > 0) removedFields[frameType] = removed;
  }

  return {
    engine: candidate.engine,
    addedFrames,
    removedFrames,
    addedFields,
    removedFields,
    unclassifiedFrames: [...unclassifiedSet].sort(),
  };
}
