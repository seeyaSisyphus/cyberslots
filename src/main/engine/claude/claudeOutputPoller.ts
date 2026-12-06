/**
 * claudeOutputPoller — Claude Code 旧版 CLI `.output` 增量文件有状态轮询器。
 *
 * 设计约束（防 2026-12-06 V8 堆 OOM 重演）：
 *  1) 仅用于无 `--forward-subagent-text` 的旧版 CLI 回退；现代 CLI（>= 2.1.220）不启动本轮询器。
 *  2) 单飞锁（`inFlight`）+ 代际令牌（`generation` / `stopped`）：定时器重入不重叠读盘，
 *     停表/重开后滞后异步 resolve 一律作废。
 *  3) 流式 `StringDecoder('utf8')` + `carry` 行缓冲 + 单行字符上限与 `discardUntilNewline`
 *     跳过恢复：多字节 UTF-8 跨块不碎，单行超大 base64/载荷跳过后仍可从下一行恢复。
 *  4) JSONL 模式锁定与白名单解析：路径为 `.jsonl` 或首次遇到合法 JSON 行后立即锁定为 `jsonl` 模式，
 *     任何 JSON 数组/原始字面量/非 `assistant` 记录/截断碎片均不可回落为纯文本泄漏；只放行
 *     `type === 'assistant'` 的 `text`/`tool_use` 块。
 *  5) 检测 `stat.size < offset`、inode 变化或同 inode 尾部锚点（`tailAnchor`）失配自动回卷；
 *     支持 `stop(flush)` 同步冲刷及 `stopAndDrain()` 排空停表时刻为止全部未读 EOF 字节。
 */

import { open } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';

import { detachDisplayText } from '@shared/text';

import { log } from '../../log/logger';
import {
  extractPolledJsonlRecords,
  isNoisyOutputText,
  parsePolledJsonlLine,
  type PolledOutputRecord,
} from './dialect/polledOutput';

export const OUTPUT_POLL_INTERVAL_MS = 1_000;
export const OUTPUT_POLL_CHUNK_BYTES = 256 * 1024;
export const OUTPUT_POLL_MAX_LINE_CHARS = 256 * 1024;
export const OUTPUT_POLL_MAX_ASSISTANT_LINE_CHARS = 16 * 1024 * 1024;
const TAIL_ANCHOR_BYTES = 32;

export type { PolledOutputRecord };
export { extractPolledJsonlRecords };

export interface ClaudeOutputPollerCallbacks {
  isDisposed: () => boolean;
  onRecord: (toolUseId: string, record: PolledOutputRecord) => void;
  /** 文件因截断/轮转/锚点失配从 offset 0 重读前触发（通知消费侧清掉旧文件残留缓存）。 */
  onReset?: (toolUseId: string) => void;
}

interface PollerEntry {
  generation: number;
  path: string;
  offset: number;
  ino?: number;
  tailAnchor?: Buffer;
  mode?: 'jsonl' | 'text';
  hasEmitted: boolean;
  decoder: StringDecoder;
  carry: string;
  discardUntilNewline: boolean;
  stopped: boolean;
  timer?: NodeJS.Timeout;
  inFlight?: Promise<void>;
}

function isJsonlPath(filePath: string): boolean {
  return filePath.trim().toLowerCase().endsWith('.jsonl');
}

/** 根据 JSONL 行头判断是否为合法 assistant 记录（避免误丢弃超 256KiB 合法子代理结论，契约 154/225）。 */
function isAssistantJsonlCandidate(linePrefix: string): boolean {
  const head = linePrefix.length > 2048 ? linePrefix.slice(0, 2048) : linePrefix;
  const typeMatch = /"type"\s*:\s*"([^"]+)"/.exec(head);
  if (typeMatch) return typeMatch[1] === 'assistant';
  return /"role"\s*:\s*"assistant"/.test(head);
}

function exceedsPollLineCap(combinedLen: number, prefixSource: string): boolean {
  if (combinedLen <= OUTPUT_POLL_MAX_LINE_CHARS) return false;
  if (isAssistantJsonlCandidate(prefixSource)) return combinedLen > OUTPUT_POLL_MAX_ASSISTANT_LINE_CHARS;
  return true;
}

export class ClaudeOutputPoller {
  private readonly entries = new Map<string, PollerEntry>();
  private generationSeq = 0;

  constructor(private readonly cb: ClaudeOutputPollerCallbacks) {}

  get size(): number {
    return this.entries.size;
  }

  has(toolUseId: string): boolean {
    return this.entries.has(toolUseId);
  }

  start(toolUseId: string, path: string): void {
    this.stop(toolUseId, false);
    const entry: PollerEntry = {
      generation: ++this.generationSeq,
      path,
      offset: 0,
      mode: isJsonlPath(path) ? 'jsonl' : undefined,
      hasEmitted: false,
      decoder: new StringDecoder('utf8'),
      carry: '',
      discardUntilNewline: false,
      stopped: false,
    };
    const timer = setInterval(() => void this.pollOnce(toolUseId), OUTPUT_POLL_INTERVAL_MS);
    timer.unref?.();
    entry.timer = timer;
    this.entries.set(toolUseId, entry);
    log.info('engine.claude', 'subagent output polling started', { toolUseId, path });
    void this.pollOnce(toolUseId);
  }

  pollOnce(toolUseId: string): Promise<void> {
    const entry = this.entries.get(toolUseId);
    if (!entry || entry.stopped || this.cb.isDisposed()) return Promise.resolve();
    if (entry.inFlight) return entry.inFlight;
    const gen = entry.generation;
    const run = this.readAvailableChunks(toolUseId, entry, gen, OUTPUT_POLL_CHUNK_BYTES * 4, false).finally(() => {
      if (entry.inFlight === run) entry.inFlight = undefined;
    });
    entry.inFlight = run;
    return run;
  }

  stop(toolUseId: string, flushBuffered = false): void {
    const entry = this.entries.get(toolUseId);
    if (!entry) return;
    entry.stopped = true;
    entry.generation = ++this.generationSeq;
    if (entry.timer) clearInterval(entry.timer);
    entry.timer = undefined;
    this.entries.delete(toolUseId);
    if (flushBuffered && !this.cb.isDisposed()) {
      this.flushBufferedTail(toolUseId, entry);
    } else {
      entry.carry = '';
      entry.tailAnchor = undefined;
      entry.decoder.end();
    }
    log.info('engine.claude', 'subagent output polling stopped', { toolUseId });
  }

  stopAll(flushBuffered = false): void {
    for (const id of [...this.entries.keys()]) this.stop(id, flushBuffered);
  }

  /** 等在途读盘结束并将停表时刻磁盘上的全部未读 EOF 字节与 carry 排空，再销毁 poller。 */
  async stopAndDrain(toolUseId: string): Promise<void> {
    const entry = this.entries.get(toolUseId);
    if (!entry) return;
    if (entry.timer) {
      clearInterval(entry.timer);
      entry.timer = undefined;
    }
    if (entry.inFlight) {
      try {
        await entry.inFlight;
      } catch {
        /* 读盘异常已吞，继续核验代际后排空 */
      }
    }
    if (this.entries.get(toolUseId) !== entry || entry.stopped) return;
    const gen = entry.generation;
    if (!this.cb.isDisposed()) {
      await this.readAvailableChunks(toolUseId, entry, gen, Number.POSITIVE_INFINITY, true);
    }
    if (this.entries.get(toolUseId) !== entry || entry.stopped) return;
    entry.stopped = true;
    entry.generation = ++this.generationSeq;
    this.entries.delete(toolUseId);
    if (!this.cb.isDisposed()) {
      this.flushBufferedTail(toolUseId, entry);
    } else {
      entry.carry = '';
      entry.decoder.end();
    }
    entry.tailAnchor = undefined;
    log.info('engine.claude', 'subagent output polling stopped', { toolUseId });
  }

  private isEntryLive(toolUseId: string, entry: PollerEntry, gen: number): boolean {
    return !entry.stopped && entry.generation === gen && this.entries.get(toolUseId) === entry && !this.cb.isDisposed();
  }

  private resetEntryCursor(toolUseId: string, entry: PollerEntry, ino: number | undefined): void {
    const hadEmitted = entry.hasEmitted;
    entry.offset = 0;
    entry.ino = ino;
    entry.tailAnchor = undefined;
    entry.mode = isJsonlPath(entry.path) ? 'jsonl' : undefined;
    entry.hasEmitted = false;
    entry.decoder = new StringDecoder('utf8');
    entry.carry = '';
    entry.discardUntilNewline = false;
    if (hadEmitted) this.cb.onReset?.(toolUseId);
  }

  private async readAvailableChunks(
    toolUseId: string,
    entry: PollerEntry,
    gen: number,
    byteBudget: number,
    drainSnapshotEof: boolean,
  ): Promise<void> {
    if (!this.isEntryLive(toolUseId, entry, gen)) return;
    try {
      const handle = await open(entry.path, 'r');
      try {
        let verifiedAnchor = false;
        let snapshotEnd: number | undefined;
        let remaining = byteBudget;
        while (remaining > 0 && this.isEntryLive(toolUseId, entry, gen)) {
          const stat = await handle.stat();
          if (!this.isEntryLive(toolUseId, entry, gen)) return;
          const ino = typeof stat.ino === 'number' && Number.isFinite(stat.ino) ? stat.ino : undefined;
          if (stat.size < entry.offset || (entry.ino !== undefined && ino !== undefined && ino !== entry.ino)) {
            this.resetEntryCursor(toolUseId, entry, ino);
            snapshotEnd = undefined;
            verifiedAnchor = true;
          } else if (!verifiedAnchor && entry.offset > 0 && entry.tailAnchor && entry.tailAnchor.length > 0) {
            const anchorLen = entry.tailAnchor.length;
            const probe = Buffer.alloc(anchorLen);
            const { bytesRead: anchorRead } = await handle.read(probe, 0, anchorLen, entry.offset - anchorLen);
            if (!this.isEntryLive(toolUseId, entry, gen)) return;
            if (anchorRead < anchorLen || Buffer.compare(probe, entry.tailAnchor) !== 0) {
              this.resetEntryCursor(toolUseId, entry, ino);
              snapshotEnd = undefined;
            }
            verifiedAnchor = true;
          }
          entry.ino = ino;
          if (drainSnapshotEof && snapshotEnd === undefined) {
            snapshotEnd = stat.size;
          }
          const readableLimit = snapshotEnd !== undefined ? Math.min(stat.size, snapshotEnd) : stat.size;
          if (readableLimit <= entry.offset) break;
          const toRead = Math.min(readableLimit - entry.offset, OUTPUT_POLL_CHUNK_BYTES, remaining);
          if (toRead <= 0) break;
          const buf = Buffer.alloc(toRead);
          const { bytesRead } = await handle.read(buf, 0, toRead, entry.offset);
          if (!this.isEntryLive(toolUseId, entry, gen) || bytesRead <= 0) break;
          entry.offset += bytesRead;
          remaining -= bytesRead;
          const chunkSlice = bytesRead === toRead ? buf : buf.subarray(0, bytesRead);
          this.updateTailAnchor(entry, chunkSlice);
          const chunkText = entry.decoder.write(chunkSlice);
          if (chunkText) this.consumeDecodedText(toolUseId, entry, chunkText);
          if (bytesRead < toRead) break;
        }
      } finally {
        await handle.close();
      }
    } catch {
      /* 文件尚未出现/已删除/轮转中：等待下拍或停表 */
    }
  }

  private updateTailAnchor(entry: PollerEntry, chunkSlice: Buffer): void {
    if (chunkSlice.length >= TAIL_ANCHOR_BYTES) {
      entry.tailAnchor = Buffer.from(chunkSlice.subarray(chunkSlice.length - TAIL_ANCHOR_BYTES));
    } else if (entry.tailAnchor && entry.tailAnchor.length > 0) {
      const combined = Buffer.concat([entry.tailAnchor, chunkSlice]);
      entry.tailAnchor =
        combined.length > TAIL_ANCHOR_BYTES ? combined.subarray(combined.length - TAIL_ANCHOR_BYTES) : combined;
    } else {
      entry.tailAnchor = Buffer.from(chunkSlice);
    }
  }

  private consumeDecodedText(toolUseId: string, entry: PollerEntry, chunkText: string): void {
    let pos = 0;
    while (pos < chunkText.length) {
      if (entry.stopped || this.cb.isDisposed()) return;
      const nlIdx = chunkText.indexOf('\n', pos);
      if (nlIdx === -1) {
        const rem = chunkText.slice(pos);
        if (!entry.discardUntilNewline) {
          const totalLen = entry.carry.length + rem.length;
          if (exceedsPollLineCap(totalLen, entry.carry || rem)) {
            entry.carry = '';
            entry.discardUntilNewline = true;
            log.warn('engine.claude', 'subagent output poll oversized line discarded', { toolUseId });
          } else {
            entry.carry += rem;
          }
        }
        break;
      }
      const segment = chunkText.slice(pos, nlIdx);
      pos = nlIdx + 1;
      if (entry.discardUntilNewline) {
        entry.discardUntilNewline = false;
        entry.carry = '';
        continue;
      }
      if (exceedsPollLineCap(entry.carry.length + segment.length, entry.carry || segment)) {
        entry.carry = '';
        log.warn('engine.claude', 'subagent output poll oversized line discarded', { toolUseId });
        continue;
      }
      const line = entry.carry ? entry.carry + segment : segment;
      entry.carry = '';
      this.emitParsedLine(toolUseId, entry, line, false);
    }
  }

  private flushBufferedTail(toolUseId: string, entry: PollerEntry): void {
    const rem = entry.decoder.end();
    if (rem && !entry.discardUntilNewline) {
      if (!exceedsPollLineCap(entry.carry.length + rem.length, entry.carry || rem)) {
        entry.carry += rem;
      } else {
        entry.carry = '';
        entry.discardUntilNewline = true;
      }
    }
    if (!entry.discardUntilNewline && entry.carry) {
      const tail = entry.carry;
      entry.carry = '';
      this.emitParsedLine(toolUseId, entry, tail, true);
    }
    entry.carry = '';
  }

  private emitParsedLine(toolUseId: string, entry: PollerEntry, rawLine: string, allowDuringStop: boolean): void {
    if (this.cb.isDisposed() || (!allowDuringStop && entry.stopped)) return;
    const trimmedEnd = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const trimmed = trimmedEnd.trim();
    if (!trimmed) return;
    const structuredCandidate = entry.mode === 'jsonl' || trimmed.startsWith('{') || trimmed.startsWith('[');
    const jsonOutcome = structuredCandidate
      ? parsePolledJsonlLine(trimmed)
      : entry.mode === undefined
        ? parsePolledJsonlLine(trimmed)
        : undefined;
    if (jsonOutcome && (structuredCandidate || jsonOutcome.parsedJson)) {
      if (jsonOutcome.parsedJson) entry.mode = 'jsonl';
      for (const rec of jsonOutcome.records) {
        if (this.cb.isDisposed() || (!allowDuringStop && entry.stopped)) return;
        entry.hasEmitted = true;
        this.cb.onRecord(toolUseId, rec);
      }
      return;
    }
    if (isNoisyOutputText(trimmedEnd)) return;
    entry.mode = 'text';
    entry.hasEmitted = true;
    this.cb.onRecord(toolUseId, { kind: 'text', text: detachDisplayText(trimmedEnd) });
  }
}
