/**
 * messageStoreRecovery — 会话快照与 journal 的共享只读恢复核、启动事实扫描与磁盘戳辅助。
 *
 * 供 `MessageStore.buildLoadedState` 与异步非驻留冷读（`readMessagesColdAsync`）共用同一份
 * 严格重放 + 损坏留证 + reconcile 逻辑，杜绝平行实现导致语义分叉。
 * 本模块仅使用 fs/promises 与 createReadStream（零同步 fs 调用）。
 */

import { createReadStream } from 'node:fs';
import { appendFile, open, readFile, stat } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';

import type { SessionMessagesTailResult } from '@shared/ipc';
import { applyOps, applyOpsTolerant, type MessageOp } from '@shared/messageOps';
import { sliceRecentTurns } from '@shared/turnSlice';
import type { UnifiedMessage } from '@shared/types';

import { log } from '../log/logger';
import { retainCorruptCopy } from '../util/atomicFile';
import {
  normalizeKeepTurns,
  scanReverseSnapshotObjectsRawAsync,
  scanTailMessagesFromSnapshotRawAsync,
  snapshotPrefixMayHaveApprovalAsync,
  TAIL_DIRECT_READ_BYTES,
  TAIL_READ_WINDOWS,
} from './messageTailReader';
import { projectMessagesForDesktop } from './transcriptSidecar';
import { formatFileStamp, type FileStatStamp } from './sidecarCommon';
export { formatFileStamp, type FileStatStamp };

export interface MessageStartupFacts {
  hasHistory: boolean;
  maxTurnId: number;
  message?: UnifiedMessage;
  degraded?: boolean;
}

export type MessageLoadReconcile = (messages: UnifiedMessage[], sessionId: string) => UnifiedMessage[];

export interface RawSnapshotAndJournal {
  snapRaw: string | undefined;
  jrnRaw: string | undefined;
  snapReadErr: unknown;
  jrnReadErr: unknown;
  snapMtimeMs: number;
  latestMtimeMs: number;
  snapStamp: string | undefined;
  jrnStamp: string | undefined;
}

export interface RecoveryResult {
  messages: UnifiedMessage[];
  snapshotBytes: number;
  journalBytes: number;
  snapshotCorrupt: boolean;
  replayedJournal: boolean;
  reconciled: boolean;
  reconciledClean: boolean;
  badTail: boolean;
}

const TAIL_SCAN_MAX_BYTES = 4 * 1024 * 1024;
const TAIL_SCAN_MAX_MESSAGES = 256;
const MAX_TAIL_JOURNAL_REPLAY_BYTES = 1 * 1024 * 1024;
const JOURNAL_FACTS_TAIL_BYTES = 1 * 1024 * 1024;
export const STREAMING_COLD_READ_THRESHOLD_BYTES = 2 * 1024 * 1024;
export const STREAMING_CHUNK_BYTES = 128 * 1024;

function isJsonWsByte(b: number): boolean {
  return b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;
}

/**
 * 在 raw Buffer 中沿 JSON 字符串内部高速前跳（底层 C++ `Buffer.indexOf(0x22)`）：
 * - 若 `escaped` 为真，仅消费当前被转义字节并返回下一步位置；
 * - 否则直接跳至下一个 `"`，通过向前计数连续 `\\`（下界钳到 `i`，保证已消费的转义不重复计入）
 *   判断该 `"` 是否未转义；
 * - 若当前块余段无 `"`，检查块尾连续 `\\` 奇偶性以维护跨块转义状态。
 */
function scanJsonStringChunk(
  buf: Buffer,
  i: number,
  escaped: boolean,
): { nextI: number; inString: boolean; escaped: boolean } {
  if (escaped) return { nextI: i, inString: true, escaped: false };
  const q = buf.indexOf(0x22, i);
  if (q === -1) {
    let bs = 0;
    for (let k = buf.length - 1; k >= i && buf[k] === 0x5c; k -= 1) bs += 1;
    return { nextI: buf.length - 1, inString: true, escaped: (bs & 1) === 1 };
  }
  let bs = 0;
  for (let k = q - 1; k >= i && buf[k] === 0x5c; k -= 1) bs += 1;
  return { nextI: q, inString: (bs & 1) === 1, escaped: false };
}

/** 合并快照与非空 journal 的最新磁盘 mtime（任一文件发生非 ENOENT stat 异常时返 Date.now() 防错误跳过）。 */
export function latestMtimeFromStats(
  snap: { mtimeMs: number; size: number } | null | undefined,
  jrn: { mtimeMs: number; size: number } | null | undefined,
): number | undefined {
  if (snap === undefined || jrn === undefined) return Date.now();
  const snapMs = snap ? snap.mtimeMs : 0;
  const jrnMs = jrn && jrn.size > 0 ? jrn.mtimeMs : 0;
  const latest = Math.max(snapMs, jrnMs);
  return latest > 0 ? latest : undefined;
}

/** 合并快照与非空 journal 的冷态完整磁盘内容戳（与 `readMessagesStampAsync` 严格同口径）。 */
export function diskFullStampFromStats(
  snap: FileStatStamp | null | undefined,
  jrn: FileStatStamp | null | undefined,
): string | undefined {
  if (snap === undefined || jrn === undefined) return undefined;
  const snapStamp = snap === null ? '0' : formatFileStamp(snap);
  const jrnStamp = jrn === null || jrn.size === 0 ? '0' : formatFileStamp(jrn);
  return jrnStamp === '0' ? snapStamp : `${snapStamp}|${jrnStamp}`;
}

/** Windows 下 journal 追加的瞬时占用错误（杀软/索引器持句柄）：退避重试。 */
const APPEND_RETRY_DELAYS_MS = [60, 180, 450, 1000];

export async function appendJournalFileWithRetry(file: string, lines: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await appendFile(file, lines, 'utf8');
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const retriable =
        process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY');
      if (!retriable || attempt >= APPEND_RETRY_DELAYS_MS.length) throw err;
      await new Promise<void>((resolve) => setTimeout(resolve, APPEND_RETRY_DELAYS_MS[attempt]!));
    }
  }
}

export interface FlushableSessionLike {
  rev: number;
  chain: Promise<void>;
  snapInFlight: boolean;
  pendingOps: readonly unknown[];
  journalResetPending?: boolean;
}

export function collectFlushPassChains<T extends FlushableSessionLike>(
  states: Iterable<T>,
  pendingEvict: Iterable<T>,
  dirtyDrainPromise: Promise<void> | null,
  settledChains: WeakSet<Promise<void>>,
): {
  captured: Map<T, Promise<void>>;
  chainEntries: Array<{ st?: T; revAtCapture?: number; promise: Promise<void> }>;
} {
  const captured = new Map<T, Promise<void>>();
  const chainEntries: Array<{ st?: T; revAtCapture?: number; promise: Promise<void> }> = [];
  for (const list of [states, pendingEvict]) {
    for (const st of list) {
      captured.set(st, st.chain);
      if (!settledChains.has(st.chain)) {
        chainEntries.push({ st, revAtCapture: st.rev, promise: st.chain });
      }
    }
  }
  if (dirtyDrainPromise && !settledChains.has(dirtyDrainPromise)) {
    chainEntries.push({ promise: dirtyDrainPromise });
  }
  return { captured, chainEntries };
}

export function isAnyStateBusyForFlush<T extends FlushableSessionLike>(
  states: Iterable<T>,
  captured: ReadonlyMap<T, Promise<void>>,
  failedStateRev: ReadonlyMap<T, number>,
): boolean {
  for (const st of states) {
    if (st.snapInFlight || captured.get(st) !== st.chain) return true;
    if ((st.pendingOps.length > 0 || st.journalResetPending) && failedStateRev.get(st) !== st.rev) {
      return true;
    }
  }
  return false;
}

/**
 * 面向大快照（>2 MiB）的 raw `Buffer` 128 KiB（`STREAMING_CHUNK_BYTES`）流式对象扫描内核：
 * 逐块扫描顶层 JSON 对象字节区间，严禁拼无界 JS 整包字符串。
 * 语法异常或非数组时严格返回 `snapshotCorrupt: true`，与 `JSON.parse` 语义一致。
 */
export async function streamSnapshotMessagesAsync(
  snapFile: string,
  onMessage: (msg: UnifiedMessage) => void,
): Promise<{
  snapshotBytes: number;
  snapshotCorrupt: boolean;
  readErr?: unknown;
}> {
  let snapshotBytes = 0;
  let state: 'start' | 'after-open' | 'after-comma' | 'in-obj' | 'after-obj' | 'done' = 'start';
  let arrayClosed = false;
  let depth = 0;
  let inString = false;
  let escaped = false;
  let objChunks: Buffer[] = [];
  let objChunkLen = 0;
  let bomChecked = false;
  let bomSkip: number[] = [];

  try {
    for await (const rawChunk of createReadStream(snapFile, {
      highWaterMark: STREAMING_CHUNK_BYTES,
    })) {
      let buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      snapshotBytes += buf.length;
      if (!bomChecked) {
        for (let k = 0; k < buf.length && bomSkip.length < 3; k += 1) {
          bomSkip.push(buf[k]!);
        }
        if (bomSkip.length === 3) {
          bomChecked = true;
          if (bomSkip[0] === 0xef && bomSkip[1] === 0xbb && bomSkip[2] === 0xbf) {
            const consumedPrev = snapshotBytes - buf.length;
            const drop = 3 - consumedPrev;
            if (drop > 0) buf = buf.subarray(drop);
          }
        } else if (bomSkip.length > 0 && bomSkip[0] !== 0xef) {
          bomChecked = true;
        } else if (bomSkip.length === 2 && bomSkip[1] !== 0xbb) {
          bomChecked = true;
        } else {
          // Wait for remaining BOM bytes in next chunk (tiny file edge case)
          continue;
        }
      }
      let objSliceStart = state === 'in-obj' ? 0 : -1;
      for (let i = 0; i < buf.length; i += 1) {
        if (state === 'in-obj') {
          if (inString) {
            const scanned = scanJsonStringChunk(buf, i, escaped);
            i = scanned.nextI;
            inString = scanned.inString;
            escaped = scanned.escaped;
            continue;
          }
          const b = buf[i]!;
          if (b === 0x22) {
            inString = true;
          } else if (b === 0x7b) {
            depth += 1;
          } else if (b === 0x7d) {
            depth -= 1;
            if (depth === 0) {
              let jsonStr: string;
              if (objChunks.length === 0) {
                jsonStr = buf.toString('utf8', objSliceStart, i + 1);
              } else {
                const part = buf.subarray(objSliceStart, i + 1);
                objChunks.push(part);
                objChunkLen += part.length;
                jsonStr = Buffer.concat(objChunks, objChunkLen).toString('utf8');
                objChunks = [];
                objChunkLen = 0;
              }
              objSliceStart = -1;
              try {
                onMessage(JSON.parse(jsonStr) as UnifiedMessage);
              } catch {
                return { snapshotBytes, snapshotCorrupt: true };
              }
              state = 'after-obj';
            }
          }
          continue;
        }
        const b = buf[i]!;

        if (isJsonWsByte(b)) continue;
        if (state === 'start') {
          if (b !== 0x5b) return { snapshotBytes, snapshotCorrupt: true }; // '['
          state = 'after-open';
        } else if (state === 'after-open') {
          if (b === 0x5d) {
            // ']'
            state = 'done';
            arrayClosed = true;
          } else if (b === 0x7b) {
            // '{'
            state = 'in-obj';
            depth = 1;
            inString = false;
            escaped = false;
            objChunks = [];
            objChunkLen = 0;
            objSliceStart = i;
          } else {
            return { snapshotBytes, snapshotCorrupt: true };
          }
        } else if (state === 'after-comma') {
          if (b === 0x7b) {
            state = 'in-obj';
            depth = 1;
            inString = false;
            escaped = false;
            objChunks = [];
            objChunkLen = 0;
            objSliceStart = i;
          } else {
            return { snapshotBytes, snapshotCorrupt: true };
          }
        } else if (state === 'after-obj') {
          if (b === 0x2c) {
            state = 'after-comma';
          } else if (b === 0x5d) {
            state = 'done';
            arrayClosed = true;
          } else {
            return { snapshotBytes, snapshotCorrupt: true };
          }
        } else {
          return { snapshotBytes, snapshotCorrupt: true };
        }
      }
      if (state === 'in-obj' && objSliceStart >= 0) {
        const part = Buffer.from(buf.subarray(objSliceStart));
        objChunks.push(part);
        objChunkLen += part.length;
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { snapshotBytes: 0, snapshotCorrupt: false };
    }
    return { snapshotBytes, snapshotCorrupt: true, readErr: err };
  }

  if (!arrayClosed) {
    return { snapshotBytes, snapshotCorrupt: true };
  }
  return { snapshotBytes, snapshotCorrupt: false };
}

/** 面向超大快照（>2 MiB）的流式数组解析器（复用 raw Buffer 128 KiB `STREAMING_CHUNK_BYTES` 扫描内核）。 */
export async function readSnapshotMessagesStreamingAsync(snapFile: string): Promise<{
  messages: UnifiedMessage[];
  snapshotBytes: number;
  snapshotCorrupt: boolean;
  readErr?: unknown;
}> {
  const messages: UnifiedMessage[] = [];
  const res = await streamSnapshotMessagesAsync(snapFile, (msg) => messages.push(msg));
  return res.snapshotCorrupt || res.readErr !== undefined
    ? { messages: [], snapshotBytes: res.snapshotBytes, snapshotCorrupt: true, readErr: res.readErr }
    : { messages, snapshotBytes: res.snapshotBytes, snapshotCorrupt: false };
}

export interface SnapshotWindowIndexEntry {
  start: number;
  end: number;
  id: string;
}

/**
 * 4 门控通过后的轻量窗口索引 + 定向字节切片读取器（51 MB 快照堆峰 < 4 MiB）：
 * 单遍 raw `Buffer` 128 KiB（`STREAMING_CHUNK_BYTES`）扫描顶层 `{start, end, id}`（严格 `depth === 1` 的顶层 `"id"` 键），
 * 仅对目标窗口 `[startIdx, startIdx + limit)` 与 `refreshIds` 定向 `fh.read + JSON.parse`。
 */
export async function sliceSnapshotWindowAsync(
  snapFile: string,
  opts: {
    offset?: number;
    limit: number;
    beforeId?: string;
    refreshIds?: readonly string[];
  },
): Promise<{ total: number; items: UnifiedMessage[]; refreshed: UnifiedMessage[]; remainingRefreshIds: string[] } | null> {
  const index: SnapshotWindowIndexEntry[] = [];
  let fileOffset = 0;
  let state: 'start' | 'after-open' | 'after-comma' | 'in-obj' | 'after-obj' | 'done' = 'start';
  let arrayClosed = false;
  let depth = 0;
  let arrayDepth = 0;
  let inString = false;
  let escaped = false;
  let objStart = -1;
  let curId = '';
  let strBuf: number[] = [];
  let expectingKey = false;
  let lastKey = '';
  let expectingIdValue = false;
  let capturingId = false;
  let bomChecked = false;
  let bomSkip: number[] = [];

  try {
    for await (const rawChunk of createReadStream(snapFile, { highWaterMark: STREAMING_CHUNK_BYTES })) {
      let buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      let chunkBase = fileOffset;
      fileOffset += buf.length;
      if (!bomChecked) {
        for (let k = 0; k < buf.length && bomSkip.length < 3; k += 1) bomSkip.push(buf[k]!);
        if (bomSkip.length === 3) {
          bomChecked = true;
          if (bomSkip[0] === 0xef && bomSkip[1] === 0xbb && bomSkip[2] === 0xbf) {
            const drop = 3 - chunkBase;
            if (drop > 0) {
              buf = buf.subarray(drop);
              chunkBase += drop;
            }
          }
        } else if (bomSkip.length > 0 && bomSkip[0] !== 0xef) {
          bomChecked = true;
        } else if (bomSkip.length === 2 && bomSkip[1] !== 0xbb) {
          bomChecked = true;
        } else {
          continue;
        }
      }
      for (let i = 0; i < buf.length; i += 1) {
        if (state === 'in-obj' && inString && !expectingKey && !capturingId) {
          const scanned = scanJsonStringChunk(buf, i, escaped);
          i = scanned.nextI;
          inString = scanned.inString;
          escaped = scanned.escaped;
          continue;
        }
        const b = buf[i]!;
        if (state === 'in-obj') {
          if (inString) {
            if (escaped) {
              if (expectingKey || capturingId) {
                if (strBuf.length >= (capturingId ? 1024 : 128)) return null;
                strBuf.push(0x5c, b);
              }
              escaped = false;
            } else if (b === 0x5c) {
              escaped = true;
            } else if (b === 0x22) {
              inString = false;
              if (expectingKey) {
                lastKey = Buffer.from(strBuf).toString('utf8');
                expectingKey = false;
                strBuf = [];
              } else if (capturingId) {
                try {
                  curId = JSON.parse(`"${Buffer.from(strBuf).toString('utf8')}"`) as string;
                } catch {
                  curId = Buffer.from(strBuf).toString('utf8');
                }
                capturingId = false;
                strBuf = [];
              }
            } else if (expectingKey || capturingId) {
              if (strBuf.length >= (capturingId ? 1024 : 128)) return null;
              strBuf.push(b);
            }
            continue;
          }
          if (b === 0x22) {
            inString = true;
            if (depth === 1 && arrayDepth === 0 && expectingIdValue) {
              capturingId = true;
              expectingIdValue = false;
              strBuf = [];
            } else if (depth === 1 && arrayDepth === 0 && expectingKey) {
              strBuf = [];
            }
          } else if (b === 0x5b) {
            if (depth === 1) arrayDepth += 1;
            expectingKey = false;
            expectingIdValue = false;
          } else if (b === 0x5d) {
            if (depth === 1 && arrayDepth > 0) arrayDepth -= 1;
            expectingKey = false;
            expectingIdValue = false;
          } else if (b === 0x7b) {
            depth += 1;
            expectingKey = false;
            expectingIdValue = false;
          } else if (b === 0x7d) {
            depth -= 1;
            expectingKey = false;
            expectingIdValue = false;
            if (depth === 0) {
              index.push({ start: objStart, end: chunkBase + i + 1, id: curId });
              objStart = -1;
              curId = '';
              arrayDepth = 0;
              state = 'after-obj';
            }
          } else if (depth === 1 && arrayDepth === 0 && b === 0x3a) {
            // ':'
            if (lastKey === 'id' && !curId) expectingIdValue = true;
            lastKey = '';
          } else if (depth === 1 && arrayDepth === 0 && b === 0x2c) {
            // ','
            expectingKey = true;
            expectingIdValue = false;
            lastKey = '';
          } else if (depth === 1 && arrayDepth === 0 && !isJsonWsByte(b)) {
            expectingIdValue = false;
          }
          continue;
        }
        if (isJsonWsByte(b)) continue;
        if (state === 'start') {
          if (b !== 0x5b) return null;
          state = 'after-open';
        } else if (state === 'after-open') {
          if (b === 0x5d) {
            state = 'done';
            arrayClosed = true;
          } else if (b === 0x7b) {
            state = 'in-obj';
            depth = 1;
            inString = false;
            escaped = false;
            objStart = chunkBase + i;
            curId = '';
            expectingKey = true;
            expectingIdValue = false;
            lastKey = '';
          } else return null;
        } else if (state === 'after-comma') {
          if (b === 0x7b) {
            state = 'in-obj';
            depth = 1;
            inString = false;
            escaped = false;
            objStart = chunkBase + i;
            curId = '';
            expectingKey = true;
            expectingIdValue = false;
            lastKey = '';
          } else return null;
        } else if (state === 'after-obj') {
          if (b === 0x2c) state = 'after-comma';
          else if (b === 0x5d) {
            state = 'done';
            arrayClosed = true;
          } else return null;
        } else return null;
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { total: 0, items: [], refreshed: [], remainingRefreshIds: [] };
    }
    return null;
  }
  if (!arrayClosed) return null;

  const total = index.length;
  let endIdx = total;
  if (opts.beforeId) {
    const pos = index.findIndex((e) => e.id === opts.beforeId);
    if (pos < 0) return null;
    endIdx = pos;
  } else if (opts.offset !== undefined && opts.offset > 0) {
    endIdx = Math.max(0, total - opts.offset);
  }
  const safeLimit = Math.max(0, opts.limit);
  const startIdx = Math.max(0, endIdx - safeLimit);
  const targetEntries = index.slice(startIdx, endIdx);

  const tailIds = new Set<string>();
  for (const e of targetEntries) if (e.id) tailIds.add(e.id);
  const byId = new Map<string, SnapshotWindowIndexEntry>();
  for (const e of index) if (e.id && !tailIds.has(e.id)) byId.set(e.id, e);
  const refreshTargets: SnapshotWindowIndexEntry[] = [];
  const remainingRefreshIds: string[] = [];
  if (opts.refreshIds?.length) {
    const seenRefresh = new Set<string>();
    for (const id of opts.refreshIds) {
      if (seenRefresh.has(id) || tailIds.has(id)) continue;
      seenRefresh.add(id);
      const hit = byId.get(id);
      if (hit) refreshTargets.push(hit);
      // 缺失/已删 ID 静默跳过，绝不塞入 remainingRefreshIds。
    }
  }

  let fh: Awaited<ReturnType<typeof open>>;
  try {
    fh = await open(snapFile, 'r');
  } catch {
    return null;
  }
  try {
    const readEntry = async (entry: SnapshotWindowIndexEntry): Promise<UnifiedMessage | null> => {
      const len = entry.end - entry.start;
      const buf = Buffer.allocUnsafe(len);
      let got = 0;
      while (got < len) {
        const { bytesRead } = await fh.read(buf, got, len - got, entry.start + got);
        if (bytesRead <= 0) break;
        got += bytesRead;
      }
      if (got !== len) return null;
      return JSON.parse(buf.toString('utf8')) as UnifiedMessage;
    };
    const items: UnifiedMessage[] = [];
    for (const e of targetEntries) {
      const parsed = await readEntry(e);
      if (!parsed) return null;
      items.push(parsed);
    }
    const refreshed: UnifiedMessage[] = [];
    for (const e of refreshTargets) {
      const parsed = await readEntry(e);
      if (!parsed) return null;
      refreshed.push(parsed);
    }
    return { total, items, refreshed, remainingRefreshIds };
  } catch {
    return null;
  } finally {
    await fh.close().catch(() => undefined);
  }
}

/**
 * 唯一共享异步恢复核（供 `MessageStore.stateAsync(retainEvidence: true)` 与 `readColdRecoveryAsync(retainEvidence: false)` 同源消费）：
 * ≤2 MiB 走 `readRawSnapshotAndJournalAsync` + `replaySnapshotAndJournal`，
 * >2 MiB 自动切 raw `Buffer` 128 KiB（`STREAMING_CHUNK_BYTES`）流式对象解析并共用同一套 journal 重放 + reconcile 逻辑。
 */
export async function recoverSnapshotAndJournalAsync(opts: {
  sessionId: string;
  snapFile: string;
  jrnFile: string;
  reconcile?: MessageLoadReconcile;
  retainEvidence?: boolean;
}): Promise<
  RecoveryResult & {
    snapStamp: string | undefined;
    jrnStamp: string | undefined;
    snapMtimeMs: number;
    latestMtimeMs: number;
    degraded: boolean;
    /** 快照或 journal 存在非 ENOENT 的 IO 读错（供调用方区分坏尾自愈与 IO/快照损坏）。 */
    ioErr: boolean;
  }
> {
  const retainEvidence = opts.retainEvidence !== false;
  const [snapMeta, jrnMeta] = await Promise.all([
    computeFileStampAsync(opts.snapFile),
    computeFileStampAsync(opts.jrnFile, { emptyAsZero: true }),
  ]);

  if (snapMeta.size <= STREAMING_COLD_READ_THRESHOLD_BYTES) {
    const raw = await readRawSnapshotAndJournalAsync(opts.snapFile, opts.jrnFile);
    const rec = replaySnapshotAndJournal({
      sessionId: opts.sessionId,
      snapFile: opts.snapFile,
      jrnFile: opts.jrnFile,
      snapRaw: raw.snapRaw,
      jrnRaw: raw.jrnRaw,
      snapReadErr: raw.snapReadErr,
      jrnReadErr: raw.jrnReadErr,
      reconcile: opts.reconcile,
      retainEvidence,
    });
    const ioErr = raw.snapReadErr !== undefined || raw.jrnReadErr !== undefined;
    return {
      ...rec,
      snapStamp: raw.snapStamp,
      jrnStamp: raw.jrnStamp,
      snapMtimeMs: raw.snapMtimeMs,
      latestMtimeMs: raw.latestMtimeMs,
      degraded: ioErr || rec.snapshotCorrupt || rec.badTail,
      ioErr,
    };
  }

  const [streamed, jrnRes] = await Promise.all([
    readSnapshotMessagesStreamingAsync(opts.snapFile),
    readFile(opts.jrnFile, 'utf8').then(
      (raw) => ({ raw, err: undefined as unknown }),
      (err) => ({
        raw: undefined as string | undefined,
        err: (err as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : err,
      }),
    ),
  ]);

  let messages = streamed.messages;
  const snapshotCorrupt = streamed.snapshotCorrupt || streamed.readErr !== undefined;
  if (snapshotCorrupt && retainEvidence) retainCorruptCopy(opts.snapFile);
  let replayedJournal = false;
  let badTail = false;
  let journalBytes = 0;
  if (jrnRes.err === undefined && jrnRes.raw !== undefined) {
    const parsed = parseJournalOps(jrnRes.raw);
    badTail = parsed.badTail;
    if (parsed.ops.length > 0) {
      replayedJournal = true;
      journalBytes = Buffer.byteLength(jrnRes.raw, 'utf8');
      if (snapshotCorrupt) {
        messages = applyOpsTolerant(messages, parsed.ops, () => 'append');
      } else {
        try {
          messages = applyOps(messages, parsed.ops);
        } catch {
          badTail = true;
        }
      }
    }
    if (badTail && retainEvidence) retainCorruptCopy(opts.jrnFile);
  }
  let reconciled = false;
  if (opts.reconcile) {
    try {
      const next = opts.reconcile(messages, opts.sessionId);
      if (next !== messages) {
        messages = next;
        reconciled = true;
      }
    } catch (err) {
      log.error('messageStore', 'cold load reconcile failed', { sessionId: opts.sessionId }, err);
    }
  }
  const reconciledClean = !snapshotCorrupt && !badTail && !replayedJournal && !reconciled && jrnRes.err === undefined;
  const ioErr = jrnRes.err !== undefined;
  return {
    messages,
    snapshotBytes: streamed.snapshotBytes,
    journalBytes,
    snapshotCorrupt,
    replayedJournal,
    reconciled,
    reconciledClean,
    badTail,
    snapStamp: snapMeta.stamp,
    jrnStamp: jrnMeta.stamp,
    snapMtimeMs: snapMeta.mtimeMs,
    latestMtimeMs: Math.max(snapMeta.mtimeMs, jrnMeta.size > 0 ? jrnMeta.mtimeMs : 0),
    degraded: snapshotCorrupt || ioErr || badTail,
    ioErr,
  };
}

/** 纯只读冷恢复核：委托共享 `recoverSnapshotAndJournalAsync`（`retainEvidence: false`）。 */
export async function readColdRecoveryAsync(opts: {
  sessionId: string;
  snapFile: string;
  jrnFile: string;
  reconcile?: MessageLoadReconcile;
}): Promise<{
  messages: UnifiedMessage[];
  snapStamp: string | undefined;
  jrnStamp: string | undefined;
  snapMtimeMs: number;
  latestMtimeMs: number;
  degraded: boolean;
  reconciledClean: boolean;
}> {
  const res = await recoverSnapshotAndJournalAsync({ ...opts, retainEvidence: false });
  return {
    messages: res.messages,
    snapStamp: res.snapStamp,
    jrnStamp: res.jrnStamp,
    snapMtimeMs: res.snapMtimeMs,
    latestMtimeMs: res.latestMtimeMs,
    degraded: res.degraded,
    reconciledClean: res.reconciledClean,
  };
}

function quoteEscaped(raw: string, at: number): boolean {
  let slashes = 0;
  for (let i = at - 1; i >= 0 && raw[i] === '\\'; i--) slashes++;
  return slashes % 2 === 1;
}

export async function computeFileStampAsync(
  file: string,
  opts?: { emptyAsZero?: boolean },
): Promise<{ stamp: string | undefined; mtimeMs: number; size: number }> {
  try {
    const s = await stat(file);
    const mtimeMs = Number(s.mtimeMs);
    const size = Number(s.size);
    if (opts?.emptyAsZero && size === 0) return { stamp: '0', mtimeMs, size: 0 };
    return {
      stamp: formatFileStamp({ mtimeMs, size, ino: String(s.ino) }),
      mtimeMs,
      size,
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { stamp: '0', mtimeMs: 0, size: 0 };
    return { stamp: undefined, mtimeMs: 0, size: 0 };
  }
}

export async function readRawSnapshotAndJournalAsync(
  snapFile: string,
  jrnFile: string,
): Promise<RawSnapshotAndJournal> {
  const [snapRes, jrnRes, snapMeta, jrnMeta] = await Promise.all([
    readFile(snapFile, 'utf8').then(
      (raw) => ({ raw, err: undefined as unknown }),
      (err) => ({
        raw: undefined as string | undefined,
        err: (err as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : err,
      }),
    ),
    readFile(jrnFile, 'utf8').then(
      (raw) => ({ raw, err: undefined as unknown }),
      (err) => ({
        raw: undefined as string | undefined,
        err: (err as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : err,
      }),
    ),
    computeFileStampAsync(snapFile),
    computeFileStampAsync(jrnFile, { emptyAsZero: true }),
  ]);
  return {
    snapRaw: snapRes.raw,
    jrnRaw: jrnRes.raw,
    snapReadErr: snapRes.err,
    jrnReadErr: jrnRes.err,
    snapMtimeMs: snapMeta.mtimeMs,
    latestMtimeMs: Math.max(snapMeta.mtimeMs, jrnMeta.size > 0 ? jrnMeta.mtimeMs : 0),
    snapStamp: snapMeta.stamp,
    jrnStamp: jrnMeta.stamp,
  };
}

export function parseJournalOps(jrnRaw: string): { ops: MessageOp[]; badTail: boolean; hasLines: boolean } {
  let badTail = false;
  let hasLines = false;
  const lines = jrnRaw.split('\n');
  const ops: MessageOp[] = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    hasLines = true;
    try {
      ops.push(JSON.parse(t) as MessageOp);
    } catch {
      badTail = true;
      break;
    }
  }
  return { ops, badTail, hasLines };
}

/**
 * 唯一共享恢复纯核：解析快照 JSON → 重放 journal → 统一 reconcile。
 * `retainEvidence: false` 供纯只读冷读在需要避免副作用时跳过 `.corrupt-*` 复制；
 * 权威加载（buildLoadedState）传 `retainEvidence: true` 保持完整损坏留证语义。
 */
export function replaySnapshotAndJournal(opts: {
  sessionId: string;
  snapFile: string;
  jrnFile: string;
  snapRaw: string | undefined;
  jrnRaw: string | undefined;
  snapReadErr?: unknown;
  jrnReadErr?: unknown;
  reconcile?: MessageLoadReconcile;
  retainEvidence?: boolean;
}): RecoveryResult {
  const { sessionId, snapFile, jrnFile, snapRaw, jrnRaw, snapReadErr, jrnReadErr, reconcile } = opts;
  const retainEvidence = opts.retainEvidence !== false;
  let messages: UnifiedMessage[] = [];
  let snapshotCorrupt = false;
  let snapshotBytes = 0;

  if (snapReadErr !== undefined) {
    snapshotCorrupt = true;
    log.error('messageStore', 'snapshot corrupt, keep evidence and replay journal', { sessionId }, snapReadErr);
    if (retainEvidence) retainCorruptCopy(snapFile);
  } else if (snapRaw !== undefined) {
    try {
      snapshotBytes = Buffer.byteLength(snapRaw, 'utf8');
      const parsed = JSON.parse(snapRaw) as unknown;
      if (Array.isArray(parsed)) {
        messages = parsed as UnifiedMessage[];
      } else {
        snapshotCorrupt = true;
        log.error('messageStore', 'snapshot non-array json, keep evidence and replay journal', { sessionId });
        if (retainEvidence) retainCorruptCopy(snapFile);
      }
    } catch (err) {
      snapshotCorrupt = true;
      log.error('messageStore', 'snapshot corrupt, keep evidence and replay journal', { sessionId }, err);
      if (retainEvidence) retainCorruptCopy(snapFile);
    }
  }

  let replayedJournal = false;
  let badTail = false;
  let journalBytes = 0;
  if (jrnReadErr !== undefined) {
    log.error('messageStore', 'journal read failed', { sessionId }, jrnReadErr);
  } else if (jrnRaw !== undefined) {
    const parsed = parseJournalOps(jrnRaw);
    badTail = parsed.badTail;
    if (parsed.ops.length > 0) {
      replayedJournal = true;
      journalBytes = Buffer.byteLength(jrnRaw, 'utf8');
      if (snapshotCorrupt) {
        messages = applyOpsTolerant(messages, parsed.ops, (op) => {
          log.warn('messageStore', 'snapshot lost journal anchor; salvaging complete message', {
            sessionId,
            messageId: op.id,
            afterId: op.afterId,
          });
          return 'append';
        });
      } else {
        try {
          messages = applyOps(messages, parsed.ops);
        } catch (err) {
          badTail = true;
          log.error('messageStore', 'journal strict replay failed; keep snapshot only', { sessionId }, err);
        }
      }
    }
    if (badTail) {
      log.warn('messageStore', 'journal has corrupt tail/anchor; evidence retained', { sessionId });
      if (retainEvidence) retainCorruptCopy(jrnFile);
    }
  }

  let reconciled = false;
  if (reconcile) {
    try {
      const next = reconcile(messages, sessionId);
      if (next !== messages) {
        messages = next;
        reconciled = true;
      }
    } catch (err) {
      log.error('messageStore', 'load reconcile failed', { sessionId }, err);
    }
  }

  const reconciledClean = !snapshotCorrupt && !badTail && !replayedJournal && !reconciled && jrnReadErr === undefined;
  return {
    messages,
    snapshotBytes,
    journalBytes,
    snapshotCorrupt,
    replayedJournal,
    reconciled,
    reconciledClean,
    badTail,
  };
}

/** 只认对象数组；倒扫时跳过字符串内的括号，损坏或超预算一律按无候选降级。 */
export function findLastMessageInSnapshot(
  raw: string,
  accept: (message: UnifiedMessage) => boolean,
): UnifiedMessage | undefined {
  const floor = Math.max(0, raw.length - TAIL_SCAN_MAX_BYTES);
  let candidates = 0;
  let end = raw.length - 1;
  while (end >= floor && raw.charCodeAt(end) <= 32) end--;
  if (raw[end] === ']') end--;
  while (end >= floor) {
    while (end >= floor && raw.charCodeAt(end) <= 32) end--;
    if (end < floor || raw[end] === ']') return undefined;
    if (raw[end] !== '}') return undefined;
    let depth = 0;
    let inString = false;
    let start = -1;
    for (let i = end; i >= floor; i--) {
      const ch = raw[i];
      if (ch === '"' && !quoteEscaped(raw, i)) {
        inString = !inString;
        continue;
      }
      if (inString) continue;
      if (ch === '}') depth++;
      else if (ch === '{') {
        depth--;
        if (depth === 0) {
          start = i;
          break;
        }
      }
    }
    if (start < floor || ++candidates > TAIL_SCAN_MAX_MESSAGES) return undefined;
    let message: UnifiedMessage;
    try {
      message = JSON.parse(raw.slice(start, end + 1)) as UnifiedMessage;
    } catch {
      return undefined;
    }
    if (accept(message)) return message;
    end = start - 1;
    while (end >= floor && raw.charCodeAt(end) <= 32) end--;
    if (raw[end] === ',') end--;
  }
  return undefined;
}

export function factsFromMessages(
  messages: readonly UnifiedMessage[],
  accept: (message: UnifiedMessage) => boolean,
): MessageStartupFacts {
  let maxTurnId = 0;
  for (const message of messages) if (message.turnId > maxTurnId) maxTurnId = message.turnId;
  return { hasHistory: messages.length > 0, maxTurnId, message: messages.findLast(accept) };
}

export function maxTurnIdIn(text: string, current: number): number {
  let max = current;
  for (const match of text.matchAll(/"turnId"\s*:\s*(\d+)/g)) {
    const turnId = Number(match[1]);
    if (Number.isSafeInteger(turnId) && turnId <= 10_000_000 && turnId > max) max = turnId;
  }
  return max;
}

export async function scanSnapshotFacts(
  file: string,
  accept: (message: UnifiedMessage) => boolean,
): Promise<MessageStartupFacts> {
  let hasHistory = false;
  let maxTurnId = 0;
  let lastAccepted: UnifiedMessage | undefined;
  let fileSize = 0;
  let tailStartOffset = 0;
  let carry = '';
  try {
    const s = await stat(file);
    fileSize = s.size;
    tailStartOffset = Math.max(0, fileSize - TAIL_SCAN_MAX_BYTES);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { hasHistory: false, maxTurnId: 0 };
    log.warn('messageStore', 'startup snapshot stat failed', { file }, err);
    return { hasHistory: true, maxTurnId: 0, degraded: true };
  }
  // 单遍 raw Buffer 128 KiB（STREAMING_CHUNK_BYTES）扫描（StringDecoder 防止跨块多字节 UTF-8 拆分）。
  let seen = 0;
  const decoder = new StringDecoder('utf8');
  try {
    for await (const rawChunk of createReadStream(file, { highWaterMark: STREAMING_CHUNK_BYTES })) {
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      seen += buf.length;
      if (!hasHistory && buf.indexOf(0x7b) >= 0) hasHistory = true;
      const chunkText = decoder.write(buf);
      maxTurnId = maxTurnIdIn(carry + chunkText, maxTurnId);
      carry = (carry + chunkText).slice(-32);
    }
    const tailText = decoder.end();
    if (tailText) maxTurnId = maxTurnIdIn(carry + tailText, maxTurnId);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { hasHistory: false, maxTurnId: 0 };
    log.warn('messageStore', 'startup snapshot read failed', { file }, err);
    return { hasHistory: true, maxTurnId: 0, degraded: true };
  }
  if (hasHistory && seen > 0) {
    const tail = await scanSnapshotTailSatisfying(
      file,
      (reversed) => {
        for (let i = 0; i < reversed.length; i += 1) {
          if (accept(reversed[i]!)) return true;
        }
        return false;
      },
      { maxBytes: Math.min(TAIL_SCAN_MAX_BYTES, fileSize - tailStartOffset || fileSize), maxMessages: TAIL_SCAN_MAX_MESSAGES },
    );
    if (tail) {
      lastAccepted = tail.messages.findLast(accept);
    }
  }
  return { hasHistory, maxTurnId, message: lastAccepted };
}

export async function scanJournalFacts(
  file: string,
  accept: (message: UnifiedMessage) => boolean,
): Promise<MessageStartupFacts & { blockFallback?: boolean; removedIds?: ReadonlySet<string> }> {
  let fileSize: number;
  try {
    fileSize = (await stat(file)).size;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { hasHistory: false, maxTurnId: 0 };
    log.warn('messageStore', 'startup journal stat failed', { file }, err);
    return { hasHistory: true, maxTurnId: 0, degraded: true };
  }
  if (fileSize <= 0) return { hasHistory: false, maxTurnId: 0 };
  // 流式统计 maxTurnId 与 hasHistory（避免超大 journal readFile 打爆堆），同时仅对有界尾窗解析 op。
  let hasHistory = false;
  let maxTurnId = 0;
  let carry = '';
  const decoder = new StringDecoder('utf8');
  try {
    for await (const rawChunk of createReadStream(file, { highWaterMark: STREAMING_CHUNK_BYTES })) {
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      const text = decoder.write(buf);
      if (!hasHistory && text.trim().length > 0) hasHistory = true;
      maxTurnId = maxTurnIdIn(carry + text, maxTurnId);
      carry = (carry + text).slice(-32);
    }
    const tailText = decoder.end();
    if (tailText) {
      if (!hasHistory && tailText.trim().length > 0) hasHistory = true;
      maxTurnId = maxTurnIdIn(carry + tailText, maxTurnId);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { hasHistory: false, maxTurnId: 0 };
    log.warn('messageStore', 'startup journal read failed', { file }, err);
    return { hasHistory: true, maxTurnId: 0, degraded: true };
  }
  let rawTail = '';
  const readLen = Math.min(fileSize, JOURNAL_FACTS_TAIL_BYTES);
  const offset = fileSize - readLen;
  let fh: Awaited<ReturnType<typeof open>> | undefined;
  try {
    fh = await open(file, 'r');
    const buf = Buffer.allocUnsafe(readLen);
    let got = 0;
    while (got < readLen) {
      const { bytesRead } = await fh.read(buf, got, readLen - got, offset + got);
      if (bytesRead <= 0) break;
      got += bytesRead;
    }
    let start = 0;
    if (offset > 0) {
      while (start < got && start < 4 && (buf[start]! & 0xc0) === 0x80) start += 1;
    }
    rawTail = buf.toString('utf8', start, got);
    if (offset > 0) {
      const firstNl = rawTail.indexOf('\n');
      if (firstNl >= 0) rawTail = rawTail.slice(firstNl + 1);
    }
  } catch (err) {
    log.warn('messageStore', 'startup journal tail read failed', { file }, err);
    return { hasHistory: true, maxTurnId, degraded: true };
  } finally {
    await fh?.close().catch(() => undefined);
  }
  const lines = rawTail.split('\n');
  const removedIds = new Set<string>();
  let blockFallback = false;
  let message: UnifiedMessage | undefined;
  for (let i = lines.length - 1, scanned = 0; i >= 0 && scanned < TAIL_SCAN_MAX_MESSAGES; i--, scanned++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    let op: MessageOp;
    try {
      op = JSON.parse(line) as MessageOp;
    } catch {
      break;
    }
    if (op.op === 'remove') {
      removedIds.add(op.id);
      continue;
    }
    if (op.op === 'truncate') {
      blockFallback = true;
      break;
    }
    if (op.op === 'put' && !removedIds.has(op.id) && accept(op.msg)) {
      message = op.msg;
      break;
    }
  }
  return { hasHistory, maxTurnId, message, blockFallback, removedIds };
}

/**
 * 检查 journal 全部操作是否可安全局部应用到原始快照尾窗 `tailMessages` 上。
 * 遇 `truncate` / 损坏尾 / 锚点落窗外一律返回 null，由调用方回退精确冷读核。
 */
export function tryReplayJournalOnTailWindow(
  tailMessages: readonly UnifiedMessage[],
  isFullStart: boolean,
  ops: readonly MessageOp[],
): UnifiedMessage[] | null {
  if (ops.length === 0) return tailMessages.slice();
  const knownIds = new Set(tailMessages.map((m) => m.id));
  for (const op of ops) {
    if (op.op === 'truncate') return null;
    if (op.op === 'remove') {
      if (!isFullStart && !knownIds.has(op.id)) return null;
      knownIds.delete(op.id);
      continue;
    }
    if (op.op === 'appendText' || op.op === 'patchTool') {
      if (!knownIds.has(op.id)) return null;
      continue;
    }
    if (op.op === 'put') {
      if (op.afterId === null) {
        if (!knownIds.has(op.id) && !isFullStart) return null;
      } else if (!knownIds.has(op.afterId)) {
        return null;
      }
      knownIds.add(op.id);
      continue;
    }
    return null;
  }
  try {
    return applyOps(tailMessages.slice(), [...ops]);
  } catch {
    return null;
  }
}

function countContentTurnsLocal(messages: readonly UnifiedMessage[]): number {
  let turns = 0;
  let hasContent = false;
  for (const m of messages) {
    if (m.kind === 'turn_end') {
      if (hasContent) {
        turns += 1;
        hasContent = false;
      }
    } else {
      hasContent = true;
    }
  }
  if (hasContent) turns += 1;
  return turns;
}

/**
 * 非空 journal 场景下的异步尾部局部读取：小 journal 且不含 truncate/损坏时，
 * 按渐进窗口（512 KiB → 3 MiB → 10 MiB）扫描快照尾段并在尾窗上局部重放 journal + reconcile，
 * 避免动辄数十 MB 的大会话仅因存在少量 journal 就退化为整文件 readFile + JSON.parse。
 * 无法安全局部重放时返回 null，由调用方回退非驻留 `readMessagesColdAsync`。
 */
export async function readRecentTurnsWithJournalAsync(
  snapFile: string,
  jrnFile: string,
  maxTurns: number,
  reconcile?: (messages: UnifiedMessage[]) => UnifiedMessage[],
): Promise<SessionMessagesTailResult | null> {
  const keepTurns = normalizeKeepTurns(maxTurns);
  let jrnRaw: string;
  try {
    const js = await stat(jrnFile);
    if (js.size > MAX_TAIL_JOURNAL_REPLAY_BYTES) return null;
    jrnRaw = await readFile(jrnFile, 'utf8');
  } catch {
    return null;
  }
  const parsedJrn = parseJournalOps(jrnRaw);
  if (parsedJrn.badTail) return null;
  if (parsedJrn.ops.some((op) => op.op === 'truncate')) return null;

  const finalize = (
    base: UnifiedMessage[],
    isFullFile: boolean,
    hasEarlierBeforeBoundary: boolean,
  ): SessionMessagesTailResult | null => {
    const replayed = tryReplayJournalOnTailWindow(base, isFullFile, parsedJrn.ops);
    if (!replayed) return null;
    const unrepairedIds = reconcile
      ? new Set(replayed.filter((m) => m.kind === 'turn_end' && !m.usageRepaired).map((m) => m.id))
      : undefined;
    const reconciled = reconcile ? reconcile(replayed) : replayed;
    if (
      !isFullFile &&
      reconcile &&
      hasEarlierBeforeBoundary &&
      (countContentTurnsLocal(reconciled) < keepTurns ||
        reconciled.some((m) => m.kind === 'turn_end' && Boolean(m.usageRepaired) && unrepairedIds!.has(m.id)))
    ) {
      return null;
    }
    const sliced = sliceRecentTurns(reconciled, keepTurns);
    if (isFullFile) {
      return {
        messages: projectMessagesForDesktop(sliced.messages),
        omittedTurns: sliced.omittedTurns,
        hasEarlier: sliced.omittedTurns > 0,
        complete: sliced.omittedCount === 0,
      };
    }
    return {
      messages: projectMessagesForDesktop(sliced.messages),
      omittedTurns: null,
      hasEarlier: hasEarlierBeforeBoundary || sliced.omittedTurns > 0,
      complete: false,
    };
  };

  let fh: Awaited<ReturnType<typeof open>>;
  try {
    fh = await open(snapFile, 'r');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return finalize([], true, false);
    return null;
  }
  try {
    const { size } = await fh.stat();
    if (size <= 0) return finalize([], true, false);
    const readRange = async (offset: number, length: number, midFile: boolean): Promise<string> => {
      const buf = Buffer.allocUnsafe(length);
      let total = 0;
      while (total < length) {
        const { bytesRead } = await fh.read(buf, total, length - total, offset + total);
        if (bytesRead <= 0) break;
        total += bytesRead;
      }
      let start = 0;
      if (midFile) {
        while (start < total && start < 4 && (buf[start]! & 0xc0) === 0x80) start += 1;
      }
      const text = buf.toString('utf8', start, total);
      return !midFile && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    };
    if (size <= TAIL_DIRECT_READ_BYTES) {
      const raw = await readRange(0, size, false);
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return null;
      }
      return Array.isArray(parsed) ? finalize(parsed as UnifiedMessage[], true, false) : null;
    }
    for (const windowBytes of TAIL_READ_WINDOWS) {
      const readLen = Math.min(size, windowBytes);
      const outcome = await scanTailMessagesFromSnapshotRawAsync(fh, size, readLen, keepTurns);
      if (outcome.status === 'invalid') return null;
      if (outcome.status === 'reached-start') return finalize(outcome.messages, true, false);
      if (outcome.status === 'satisfied') {
        const boundaryOffset = outcome.boundaryByteOffset ?? Math.max(0, size - readLen);
        if (
          outcome.hasEarlierBeforeBoundary &&
          (await snapshotPrefixMayHaveApprovalAsync(fh, size, boundaryOffset, ''))
        ) {
          return null;
        }
        const res = finalize(outcome.messages, false, outcome.hasEarlierBeforeBoundary);
        if (res) return res;
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    await fh.close().catch(() => undefined);
  }
}

export interface ColdDigestScanHost {
  readonly states: ReadonlyMap<string, unknown>;
  readonly pendingEvict: ReadonlyMap<string, unknown>;
  readonly deleting: ReadonlySet<string>;
  readonly deleteGen: ReadonlyMap<string, number>;
  readonly stateGen: ReadonlyMap<string, number>;
  snapshotFile(sessionId: string): string;
  journalFile(sessionId: string): string;
}

export async function scanColdDigestTail(
  host: ColdDigestScanHost,
  sessionId: string,
  isSatisfied: (reversed: readonly UnifiedMessage[], sawUser: boolean) => boolean,
): Promise<{ messages: UnifiedMessage[]; stamp: string } | null> {
  if (host.states.has(sessionId) || host.pendingEvict.has(sessionId) || host.deleting.has(sessionId)) return null;
  const delGenAtStart = host.deleteGen.get(sessionId) ?? 0;
  const stateGenAtStart = host.stateGen.get(sessionId) ?? 0;
  const [snapMeta, jrnMeta] = await Promise.all([
    computeFileStampAsync(host.snapshotFile(sessionId)),
    computeFileStampAsync(host.journalFile(sessionId), { emptyAsZero: true }),
  ]);
  if (jrnMeta.stamp !== '0' || snapMeta.stamp === undefined) return null;
  if (snapMeta.stamp === '0') return { messages: [], stamp: '0' };
  const scan = await scanSnapshotTailSatisfying(host.snapshotFile(sessionId), isSatisfied);
  if (!scan) return null;
  const [postSnap, postJrn] = await Promise.all([
    computeFileStampAsync(host.snapshotFile(sessionId)),
    computeFileStampAsync(host.journalFile(sessionId), { emptyAsZero: true }),
  ]);
  if (
    host.deleting.has(sessionId) ||
    (host.deleteGen.get(sessionId) ?? 0) !== delGenAtStart ||
    host.states.has(sessionId) ||
    host.pendingEvict.has(sessionId) ||
    (host.stateGen.get(sessionId) ?? 0) !== stateGenAtStart ||
    postSnap.stamp !== snapMeta.stamp ||
    postJrn.stamp !== '0'
  ) {
    return null;
  }
  return { messages: scan.messages, stamp: snapMeta.stamp };
}

/**
 * 反向有界扫描无 journal 大快照的尾部消息（供 `session.digests` 等冷投影使用）。
 * 只有当 `isSatisfied(reversedNewestFirst)` 返回 true 或完整抵达数组开头 `[` 时才返回正序消息切片；
 * 一旦超出字节/条数硬预算或遇到格式损坏，一律返回 `null` 由调用方回退精确冷读核（绝不误报空 plan）。
 */
export async function scanSnapshotTailSatisfying(
  file: string,
  isSatisfied: (reversed: readonly UnifiedMessage[], sawUser: boolean) => boolean,
  opts?: { maxBytes?: number; maxMessages?: number },
): Promise<{ messages: UnifiedMessage[]; reachedStart: boolean } | null> {
  const maxBytes = opts?.maxBytes ?? TAIL_SCAN_MAX_BYTES;
  const maxMessages = opts?.maxMessages ?? 1024;
  let fh: Awaited<ReturnType<typeof open>>;
  try {
    fh = await open(file, 'r');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { messages: [], reachedStart: true };
    return null;
  }
  try {
    const { size } = await fh.stat();
    if (size <= 0) return { messages: [], reachedStart: true };
    const reversed: UnifiedMessage[] = [];
    let sawUser = false;
    const status = await scanReverseSnapshotObjectsRawAsync(fh, size, maxBytes, (msg) => {
      reversed.push(msg);
      if (msg.kind === 'user') sawUser = true;
      if (isSatisfied(reversed, sawUser)) return 'stop';
      if (reversed.length >= maxMessages) return 'stop';
      return 'continue';
    });
    if (status === 'reached-start') return { messages: reversed.reverse(), reachedStart: true };
    if (status === 'stopped' && isSatisfied(reversed, sawUser)) {
      return { messages: reversed.reverse(), reachedStart: false };
    }
    return null;
  } catch {
    return null;
  } finally {
    await fh.close().catch(() => undefined);
  }
}
