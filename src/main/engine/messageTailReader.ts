/**
 * messageTailReader — 大快照文件的异步尾部局部切片读取器。
 *
 * 背景：总控台实况视图每张卡片只展示最近 2 轮对话（`sliceRecentTurns(messages, 2)`），
 * 若冷会话动辄 10–75 MiB 却每次整包 `readFile + JSON.parse` 并入主进程 `MessageStore.states`，
 * 不仅 IPC 耗时达秒级，还会反复顶穿 160 MiB 常驻帽触发淘汰抖动。
 *
 * 本模块只对「未驻留且无待重放 journal」的冷会话生效：
 * - 小快照（≤ 512 KiB）一次异步读完并精确计算 `omittedTurns`；
 * - 大快照从文件尾按渐进窗口（512 KiB → 3 MiB → 10 MiB）异步逆向扫描完整 JSON 对象，
 *   收齐最近 `maxTurns` 个有内容回合及前驱 `turn_end` 边界即停，绝不读入全文件、绝不污染常驻缓存；
 * - 超出最大窗口或遇到损坏格式时返回 `null`，由调用方无缝回退完整 `stateAsync` 路径。
 */

import { open } from 'node:fs/promises';

import type { SessionMessagesTailResult } from '@shared/ipc';
import { sliceRecentTurns } from '@shared/turnSlice';
import type { UnifiedMessage } from '@shared/types';

import { log } from '../log/logger';
import { projectMessagesForDesktop } from './transcriptSidecar';

/** 直接整文件读取并计算精确 omittedTurns 的体量上限（512 KiB）。 */
export const TAIL_DIRECT_READ_BYTES = 512 * 1024;
/** 大快照从文件尾渐进扩窗读取梯度（512 KiB → 3 MiB → 10 MiB）。 */
export const TAIL_READ_WINDOWS = [512 * 1024, 3 * 1024 * 1024, 10 * 1024 * 1024] as const;

const EMPTY_TAIL_RESULT: SessionMessagesTailResult = {
  messages: [],
  omittedTurns: 0,
  hasEarlier: false,
  complete: true,
};

function quoteEscaped(raw: string, at: number): boolean {
  let slashes = 0;
  for (let i = at - 1; i >= 0 && raw[i] === '\\'; i--) slashes += 1;
  return slashes % 2 === 1;
}

async function readExactRange(
  fh: Awaited<ReturnType<typeof open>>,
  offset: number,
  length: number,
): Promise<{ buf: Buffer; bytesRead: number }> {
  const buf = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const { bytesRead } = await fh.read(buf, totalRead, length - totalRead, offset + totalRead);
    if (bytesRead <= 0) break;
    totalRead += bytesRead;
  }
  return { buf, bytesRead: totalRead };
}

function decodeTailChunkUtf8(buf: Buffer, bytesRead: number, startsMidFile: boolean): string {
  let start = 0;
  if (startsMidFile) {
    // 若 seek 落在 UTF-8 多字节字符中间，跳过最多 3 个续字节（0b10xxxxxx）对齐字符边界。
    while (start < bytesRead && start < 4 && (buf[start]! & 0xc0) === 0x80) {
      start += 1;
    }
  }
  const decoded = buf.toString('utf8', start, bytesRead);
  return !startsMidFile && decoded.charCodeAt(0) === 0xfeff ? decoded.slice(1) : decoded;
}

function finalizeFromFullMessages(
  parsed: UnifiedMessage[],
  keepTurns: number,
  reconcile?: (messages: UnifiedMessage[]) => UnifiedMessage[],
): SessionMessagesTailResult {
  const reconciled = reconcile ? reconcile(parsed) : parsed;
  const sliced = sliceRecentTurns(reconciled, keepTurns);
  return {
    messages: projectMessagesForDesktop(sliced.messages),
    omittedTurns: sliced.omittedTurns,
    hasEarlier: sliced.omittedTurns > 0,
    complete: sliced.omittedCount === 0,
  };
}

interface ReverseScanOutcome {
  status: 'satisfied' | 'reached-start' | 'need-more' | 'invalid';
  messages: UnifiedMessage[];
  /** 是否已确认在 `messages` 之前还存在更早消息（用于大文件局部扫描的 hasEarlier 判定）。 */
  hasEarlierBeforeBoundary: boolean;
}

/** 尾部增量加载允许的最大单次请求轮数上限（支持长会话在实况卡内持续上滑展开）。 */
export const MAX_TAIL_KEEP_TURNS = 10_000;

/** 规范化尾部读取轮数：非法值或 `< 1` 的正小数一律回落默认 2，并封顶 MAX_TAIL_KEEP_TURNS 防极端整数越界。 */
export function normalizeKeepTurns(maxTurns = 2): number {
  const floored = Number.isFinite(maxTurns) ? Math.floor(maxTurns) : 2;
  return floored >= 1 ? Math.min(floored, MAX_TAIL_KEEP_TURNS) : 2;
}

function countContentTurns(messages: readonly UnifiedMessage[]): number {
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
 * 从快照 JSON 数组尾部逆向抽取最近 `keepTurns` 个有内容回合的消息对象。
 * 遇到紧邻保留窗口之前的那条 `turn_end` 即确认最老保留回合完整，无需再向前扫描。
 */
export function scanTailMessagesFromSnapshotText(raw: string, keepTurns: number): ReverseScanOutcome {
  const safeKeepTurns = normalizeKeepTurns(keepTurns);
  let end = raw.length - 1;
  while (end >= 0 && raw.charCodeAt(end) <= 32) end -= 1;
  if (end < 0 || raw[end] !== ']') {
    return { status: 'invalid', messages: [], hasEarlierBeforeBoundary: false };
  }
  end -= 1;
  while (end >= 0 && raw.charCodeAt(end) <= 32) end -= 1;
  if (end < 0) {
    return { status: 'need-more', messages: [], hasEarlierBeforeBoundary: false };
  }
  if (raw[end] === '[') {
    return { status: 'reached-start', messages: [], hasEarlierBeforeBoundary: false };
  }

  const reversed: UnifiedMessage[] = [];
  let contentTurns = 0;
  let currentSegHasContent = false;

  while (end >= 0) {
    while (end >= 0 && raw.charCodeAt(end) <= 32) end -= 1;
    if (end < 0) {
      return { status: 'need-more', messages: [], hasEarlierBeforeBoundary: false };
    }
    if (raw[end] === '[') {
      return { status: 'reached-start', messages: reversed.reverse(), hasEarlierBeforeBoundary: false };
    }
    if (raw[end] !== '}') {
      return { status: 'need-more', messages: [], hasEarlierBeforeBoundary: false };
    }

    let depth = 0;
    let inString = false;
    let start = -1;
    for (let i = end; i >= 0; i--) {
      const ch = raw[i];
      if (ch === '"' && !quoteEscaped(raw, i)) {
        inString = !inString;
        continue;
      }
      if (inString) continue;
      if (ch === '}') {
        depth += 1;
      } else if (ch === '{') {
        depth -= 1;
        if (depth === 0) {
          start = i;
          break;
        }
      }
    }
    if (start < 0) {
      return { status: 'need-more', messages: [], hasEarlierBeforeBoundary: false };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.slice(start, end + 1));
    } catch {
      return { status: 'invalid', messages: [], hasEarlierBeforeBoundary: false };
    }
    if (!parsed || typeof parsed !== 'object' || typeof (parsed as { kind?: unknown }).kind !== 'string') {
      return { status: 'invalid', messages: [], hasEarlierBeforeBoundary: false };
    }
    const msg = parsed as UnifiedMessage;

    if (msg.kind === 'turn_end') {
      if (currentSegHasContent) {
        contentTurns += 1;
        currentSegHasContent = false;
        if (contentTurns >= safeKeepTurns) {
          // 当前 msg 是被省略的更早回合的收尾 turn_end：保留窗口已完整闭合，立即停扫。
          return {
            status: 'satisfied',
            messages: reversed.reverse(),
            hasEarlierBeforeBoundary: true,
          };
        }
      }
      reversed.push(msg);
    } else {
      currentSegHasContent = true;
      reversed.push(msg);
    }

    end = start - 1;
    while (end >= 0 && raw.charCodeAt(end) <= 32) end -= 1;
    if (end < 0) {
      return { status: 'need-more', messages: [], hasEarlierBeforeBoundary: false };
    }
    if (raw[end] === ',') {
      end -= 1;
      continue;
    }
    if (raw[end] === '[') {
      return { status: 'reached-start', messages: reversed.reverse(), hasEarlierBeforeBoundary: false };
    }
    return { status: 'invalid', messages: [], hasEarlierBeforeBoundary: false };
  }

  return { status: 'need-more', messages: [], hasEarlierBeforeBoundary: false };
}

/**
 * 异步局部读取冷快照文件末尾最近 `maxTurns` 个回合。
 * - 文件不存在或为空：返回空结果；
 * - 命中局部窗口：只读取文件尾部的少量字节，绝不触发全量 JSON.parse；
 * - 损坏、非数组或单/双轮体量超过最大窗口：返回 `null` 由调用方回退 `stateAsync`。
 */
export async function readRecentTurnsFromSnapshotFile(
  file: string,
  maxTurns: number,
  reconcile?: (messages: UnifiedMessage[]) => UnifiedMessage[],
  opts?: {
    directReadBytes?: number;
    readWindows?: readonly number[];
  },
): Promise<SessionMessagesTailResult | null> {
  const keepTurns = normalizeKeepTurns(maxTurns);
  const directReadBytes = opts?.directReadBytes ?? TAIL_DIRECT_READ_BYTES;
  const readWindows = opts?.readWindows ?? TAIL_READ_WINDOWS;

  let fh: Awaited<ReturnType<typeof open>>;
  try {
    fh = await open(file, 'r');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return EMPTY_TAIL_RESULT;
    log.warn('messageStore', 'tail snapshot open failed', { file }, err);
    return null;
  }

  try {
    const { size } = await fh.stat();
    if (size <= 0) return EMPTY_TAIL_RESULT;

    if (size <= directReadBytes) {
      const { buf, bytesRead } = await readExactRange(fh, 0, size);
      const raw = decodeTailChunkUtf8(buf, bytesRead, false);
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return null;
      }
      if (!Array.isArray(parsed)) return null;
      return finalizeFromFullMessages(parsed as UnifiedMessage[], keepTurns, reconcile);
    }

    for (const windowBytes of readWindows) {
      const readLen = Math.min(size, windowBytes);
      const offset = size - readLen;
      const isFullFile = offset === 0;
      const { buf, bytesRead } = await readExactRange(fh, offset, readLen);
      const raw = decodeTailChunkUtf8(buf, bytesRead, !isFullFile);

      if (isFullFile) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          return null;
        }
        if (!Array.isArray(parsed)) return null;
        return finalizeFromFullMessages(parsed as UnifiedMessage[], keepTurns, reconcile);
      }

      const outcome = scanTailMessagesFromSnapshotText(raw, keepTurns);
      if (outcome.status === 'invalid') return null;
      if (outcome.status === 'reached-start') {
        return finalizeFromFullMessages(outcome.messages, keepTurns, reconcile);
      }
      if (outcome.status === 'satisfied') {
        const unrepairedTurnEndIds = reconcile
          ? new Set(
              outcome.messages
                .filter((m) => m.kind === 'turn_end' && !m.usageRepaired)
                .map((m) => m.id),
            )
          : undefined;
        const reconciled = reconcile ? reconcile(outcome.messages) : outcome.messages;
        if (
          reconcile &&
          outcome.hasEarlierBeforeBoundary &&
          (countContentTurns(reconciled) < keepTurns ||
            reconciled.some(
              (m) => m.kind === 'turn_end' && Boolean(m.usageRepaired) && unrepairedTurnEndIds!.has(m.id),
            ))
        ) {
          return null;
        }
        const sliced = sliceRecentTurns(reconciled, keepTurns);
        return {
          messages: projectMessagesForDesktop(sliced.messages),
          omittedTurns: null,
          hasEarlier: outcome.hasEarlierBeforeBoundary || sliced.omittedTurns > 0,
          complete: false,
        };
      }
    }

    // 超出最大尾部窗口（极端超大单轮）：回退完整 stateAsync 路径。
    return null;
  } catch (err) {
    log.warn('messageStore', 'tail snapshot read failed', { file }, err);
    return null;
  } finally {
    await fh.close().catch(() => undefined);
  }
}
