/**
 * 引擎原生会话转录读取与文件级分叉提取器（纯文件系统叶子，无 electron 依赖）。
 */

import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import type { SessionMeta } from '@shared/types';
import { writeFileAtomicSync } from '../util/atomicFile';
import { isPathWithinPhysical } from '../util/pathIdentity';
import { claudeProjectSlug } from './codec/claudeCodec';
import { decodeDshFrames, dshSessionDir } from './codec/dshCodec';
import { ompSessionFileName, ompSessionSlug, uuidv7At } from './codec/ompCodec';
import { zstdBackend } from './codec/zstdFrames';
import { claudeConfigDir } from './claude/claudeHome';
import { codexHomeDir } from './codex/codexHome';
import { dshHome } from './dsh/resolveDsh';
import { resolveOmpResumeTarget } from './omp/resumeTarget';
import { ompSessionStorage } from './ompShared/ompHome';
import type { FileLevelForkResult, NativeCompactionExtract, RemoveTranscriptResult } from './plugins/types';

export type { FileLevelForkResult, NativeCompactionExtract, RemoveTranscriptResult };

export const SUMMARY_OPEN_TAG = '<compaction_summary>';
export const SUMMARY_CLOSE_TAG = '</compaction_summary>';
const MAX_CODEX_SCAN_FILES = 512;
const DSH_NOTE_PREFIXES = [
  '【计划】',
  '【权限】',
  '【AI 提问】',
  '【错误】',
  '【子代理】',
  '[Plan]',
  '[Permission]',
  '[AI Question]',
  '[Error]',
  '[Subagent]',
];

/** 从跨引擎交接生成的首条用户消息中提取内嵌 `<compaction_summary>` 正文（多跳交接透传）。 */
export function extractEmbeddedCompactionSummary(text: string): string | undefined {
  const open = text.indexOf(SUMMARY_OPEN_TAG);
  if (open < 0) return undefined;
  const close = text.indexOf(SUMMARY_CLOSE_TAG, open + SUMMARY_OPEN_TAG.length);
  if (close < 0) return undefined;
  const body = text.slice(open + SUMMARY_OPEN_TAG.length, close).trim();
  return body || undefined;
}

/** 在 `$CLAUDE_CONFIG_DIR/projects/<slug>/`（缺省 `~/.claude/projects/<slug>/`）下定位 claude 会话的 transcript 文件路径。 */
export function findClaudeTranscript(sessionId: string, cwd?: string): string | undefined {
  if (!sessionId || !/^[A-Za-z0-9_-]+$/.test(sessionId)) return undefined;
  try {
    const root = join(claudeConfigDir(), 'projects');
    if (cwd) {
      const direct = join(root, claudeProjectSlug(cwd), `${sessionId}.jsonl`);
      if (existsSync(direct)) return direct;
    }
    for (const dir of readdirSync(root)) {
      const src = join(root, dir, `${sessionId}.jsonl`);
      if (existsSync(src)) return src;
    }
  } catch {
    /* 目录不存在 / 无权限 —— 视同找不到 */
  }
  return undefined;
}

/** 复制 claude 原生 transcript 到全新会话 id。 */
export function forkClaudeTranscript(parentEngineSessionId: string, targetCwd?: string): string | undefined {
  try {
    const src = findClaudeTranscript(parentEngineSessionId);
    if (!src) return undefined;
    const lines = readCompleteJsonlLines(src);
    if (lines.length === 0) return undefined;
    const newId = randomUUID();
    const outDir = targetCwd
      ? join(claudeConfigDir(), 'projects', claudeProjectSlug(targetCwd))
      : dirname(src);
    mkdirSync(outDir, { recursive: true });
    const rewritten = targetCwd
      ? lines.map((line) => {
          try {
            const obj = JSON.parse(line) as Record<string, unknown>;
            if (typeof obj.cwd === 'string') obj.cwd = targetCwd;
            return JSON.stringify(obj);
          } catch {
            return line;
          }
        })
      : lines;
    writeFileAtomicSync(join(outDir, `${newId}.jsonl`), `${rewritten.join('\n')}\n`);
    return newId;
  } catch {
    return undefined;
  }
}

/** 校验 omp 会话文件真实存在、非空且首行为合法 `type:'session'` JSONL 头（契约 604，仅读首行避免同步吞下数十 MB 转录）。 */
export function isValidOmpSessionFile(file: string | undefined): boolean {
  if (!file) return false;
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const chunks: Buffer[] = [];
    const buf = Buffer.alloc(8192);
    let total = 0;
    while (total < 65_536) {
      const bytesRead = readSync(fd, buf, 0, buf.length, total);
      if (bytesRead <= 0) break;
      const slice = buf.subarray(0, bytesRead);
      const nl = slice.indexOf(0x0a);
      if (nl >= 0) {
        chunks.push(Buffer.from(slice.subarray(0, nl)));
        break;
      }
      chunks.push(Buffer.from(slice));
      total += bytesRead;
    }
    const firstLine = Buffer.concat(chunks).toString('utf8').replace(/\r$/, '').trim();
    if (!firstLine) return false;
    const header = JSON.parse(firstLine) as Record<string, unknown>;
    return header.type === 'session';
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore close failure */
      }
    }
  }
}

/** 异步静默删除本应用分叉创建的 omp `.jsonl` 副本（回滚/清理叶子，不阻塞事件循环）。 */
export async function removeOmpForkFile(file: string): Promise<RemoveTranscriptResult> {
  try {
    await rm(file, { force: true });
    return { status: 'removed' };
  } catch (error) {
    return { status: 'failed', error };
  }
}

/** 同步判定不再被其他会话共享的 sidechat 专属 omp `.jsonl` 路径并异步删除（纯叶子，不引 logger / electron；由 omp.plugin 按引擎分发）。 */
export function removeUnsharedSidechatOmpTranscript(
  meta: Pick<SessionMeta, 'id' | 'sidechat' | 'engine' | 'cwd' | 'engineSessionId'>,
  allSessions: Iterable<{ meta: Pick<SessionMeta, 'id' | 'engine' | 'cwd' | 'engineSessionId'> }>,
): Promise<RemoveTranscriptResult> {
  if (!meta.sidechat || !meta.engineSessionId) {
    return Promise.resolve({ status: 'skipped' });
  }
  const target = resolveOmpResumeTarget(meta.cwd, meta.engineSessionId);
  const storage = ompSessionStorage();
  if (!target || !storage.verified || !isPathWithinPhysical(target, storage.sessionsRoot)) {
    return Promise.resolve({ status: 'skipped' });
  }
  for (const s of allSessions) {
    const other = s.meta;
    if (other.id === meta.id || other.engine !== meta.engine || !other.engineSessionId) continue;
    if (resolveOmpResumeTarget(other.cwd, other.engineSessionId) === target) {
      return Promise.resolve({ status: 'skipped' });
    }
  }
  return removeOmpForkFile(target);
}

export interface ForkOmpTranscriptOptions {
  /** 源会话忙态或发生中断收敛时，在副本上沿活跃分支回退至最后闭合回合边界（绝不改写源或拷贝悬空 toolCall）。 */
  trimToClosedTurn?: boolean;
}

function trimOmpLinesToClosedTurn(lines: string[]): string[] | undefined {
  if (lines.length <= 1) return undefined;
  const headerLine = lines[0]!;
  const entries: Record<string, unknown>[] = [];
  const rawByObj = new Map<Record<string, unknown>, string>();
  const titleLines: string[] = [];
  for (let i = 1; i < lines.length; i++) {
    const raw = lines[i]!;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (obj.type === 'title') {
      titleLines.push(raw);
      continue;
    }
    entries.push(obj);
    rawByObj.set(obj, raw);
  }
  const active = activePiFamilyBranch(entries);
  if (active.length === 0) return undefined;

  const toolResultIds = new Set<string>();
  for (const obj of active) {
    if (obj.type !== 'message') continue;
    const msg = obj.message as Record<string, unknown> | undefined;
    if (msg?.role === 'toolResult' && typeof msg.toolCallId === 'string' && msg.toolCallId) {
      toolResultIds.add(msg.toolCallId);
    }
  }

  const openToolCalls = new Set<string>();
  let awaitingAssistant = false;
  let lastClosedIdx = -1;
  for (let i = 0; i < active.length; i++) {
    const obj = active[i]!;
    if (obj.type !== 'message') {
      if (openToolCalls.size === 0 && !awaitingAssistant) lastClosedIdx = i;
      continue;
    }
    const msg = obj.message as Record<string, unknown> | undefined;
    const role = msg?.role;
    if (role === 'user') {
      if (msg?.attribution !== 'agent') awaitingAssistant = true;
      continue;
    }
    if (role === 'toolResult') {
      if (typeof msg?.toolCallId === 'string') openToolCalls.delete(msg.toolCallId);
      continue;
    }
    if (role === 'assistant') {
      const content = Array.isArray(msg?.content) ? msg.content : [];
      let hasUnpaired = false;
      let hasAnyToolCall = false;
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        const rec = block as Record<string, unknown>;
        if (rec.type === 'toolCall') {
          hasAnyToolCall = true;
          if (typeof rec.id === 'string' && rec.id) {
            if (!toolResultIds.has(rec.id)) hasUnpaired = true;
            openToolCalls.add(rec.id);
          }
        }
      }
      if (hasUnpaired) break;
      const stopReason = typeof msg?.stopReason === 'string' ? msg.stopReason : undefined;
      if (stopReason === 'toolUse' || (hasAnyToolCall && stopReason === undefined)) {
        awaitingAssistant = true;
        continue;
      }
      if (openToolCalls.size === 0) {
        awaitingAssistant = false;
        lastClosedIdx = i;
      }
    }
  }

  if (lastClosedIdx < 0) return undefined;
  if (lastClosedIdx === active.length - 1 && openToolCalls.size === 0 && !awaitingAssistant) {
    return lines;
  }
  const kept = active
    .slice(0, lastClosedIdx + 1)
    .map((obj) => rawByObj.get(obj))
    .filter((l): l is string => l !== undefined);
  return kept.length > 0 ? [headerLine, ...titleLines, ...kept] : undefined;
}

/** 复制 omp 原生会话 `.jsonl` 到全新会话文件。 */
export function forkOmpTranscript(
  parentCwd: string,
  targetCwd: string,
  parentEngineSessionId: string,
  opts?: ForkOmpTranscriptOptions,
): string | undefined {
  try {
    const srcFile = resolveOmpResumeTarget(parentCwd, parentEngineSessionId);
    if (!srcFile) return undefined;
    const storage = ompSessionStorage();
    if (!storage.verified) return undefined;
    const rawLines = readCompleteJsonlLines(srcFile);
    if (rawLines.length === 0) return undefined;
    const lines = opts?.trimToClosedTurn ? trimOmpLinesToClosedTurn(rawLines) : rawLines;
    if (!lines || lines.length === 0) return undefined;
    const header = JSON.parse(lines[0]!) as Record<string, unknown>;
    if (header.type !== 'session') return undefined;
    const now = Date.now();
    const newId = uuidv7At(now);
    const nextHeader = JSON.stringify({
      ...header,
      id: newId,
      timestamp: new Date(now).toISOString(),
      cwd: targetCwd,
    });
    const outDir = join(storage.sessionsRoot, ompSessionSlug(targetCwd, homedir(), tmpdir()));
    mkdirSync(outDir, { recursive: true });
    const outFile = join(outDir, ompSessionFileName(newId, now));
    writeFileAtomicSync(outFile, `${[nextHeader, ...lines.slice(1)].join('\n')}\n`);
    return outFile;
  } catch {
    return undefined;
  }
}

function readCompleteJsonlLines(file: string): string[] {
  const raw = readFileSync(file, 'utf8');
  if (!raw) return [];
  return raw
    .split(/\r?\n/)
    .slice(0, -1)
    .filter((l) => l.trim().length > 0);
}

function extractTextFromBlocks(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if ((rec.type === 'text' || rec.type === 'input_text' || rec.type === 'output_text') && typeof rec.text === 'string') {
      if (rec.text.trim()) parts.push(rec.text.trim());
    }
  }
  return parts.join('\n\n').trim();
}

function isClaudeRealUserPrompt(obj: Record<string, unknown>): boolean {
  if (obj.type !== 'user' || obj.isCompactSummary === true || obj.isMeta === true) return false;
  const msg = obj.message as Record<string, unknown> | undefined;
  const content = msg?.content;
  if (Array.isArray(content) && content.some((b) => b && typeof b === 'object' && (b as Record<string, unknown>).type === 'tool_result')) {
    return false;
  }
  const text = extractTextFromBlocks(content);
  if (text.startsWith('<local-command-') || text.startsWith('<command-name>')) return false;
  return text.length > 0 || (Array.isArray(content) && content.length > 0);
}

export function readClaudeCompaction(sessionId: string, cwd: string): NativeCompactionExtract | undefined {
  try {
    const file = findClaudeTranscript(sessionId, cwd);
    if (!file) return undefined;
    const lines = readCompleteJsonlLines(file);
    let lastSummaryIdx = -1;
    let lastSummary = '';
    let firstUserText = '';
    for (let i = 0; i < lines.length; i++) {
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(lines[i]!) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (!firstUserText && obj.type === 'user') {
        const msg = obj.message as Record<string, unknown> | undefined;
        firstUserText = extractTextFromBlocks(msg?.content);
      }
      if (obj.isCompactSummary === true) {
        const msg = obj.message as Record<string, unknown> | undefined;
        const text = extractTextFromBlocks(msg?.content);
        if (text) {
          lastSummaryIdx = i;
          lastSummary = text;
        }
      }
    }
    if (lastSummaryIdx >= 0 && lastSummary) {
      let postUserTurns = 0;
      for (let i = lastSummaryIdx + 1; i < lines.length; i++) {
        try {
          const obj = JSON.parse(lines[i]!) as Record<string, unknown>;
          if (isClaudeRealUserPrompt(obj)) postUserTurns++;
        } catch {
          /* ignore malformed tail line */
        }
      }
      return { summary: lastSummary, postUserTurns, nativeCompacted: true };
    }
    const embedded = firstUserText ? extractEmbeddedCompactionSummary(firstUserText) : undefined;
    return embedded ? { summary: embedded, postUserTurns: 0, nativeCompacted: false } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 沿当前活跃叶节点的 `parentId` 链回溯，排除 Pi/omp 分支式 JSONL 中已废弃分支的条目。
 *
 * 兼容真实协议与存量简化样本：
 *  - 跳过 `type: 'session'` 头与 OMP 定宽 `type: 'title'` 槽（二者无 `id`）；
 *  - 仅把同时具备 `id` 与 `'parentId' in obj`（含根分叉 `parentId: null`）的条目视为树节点，
 *    尾部无 `parentId` 的 `custom` / `session_info` / `label` 等辅助条目不覆盖活跃叶，也不迫使退回全文件；
 *  - 若条目携带 `activeLeafId`（OMP 非活跃分支延迟账单/后台回执），优先按其指向维护真实活跃叶；
 *  - 若整份文件无任何树节点（老式无 `parentId` 线性测试桩），原样回落平铺数组。
 */
function activePiFamilyBranch(parsed: Record<string, unknown>[]): Record<string, unknown>[] {
  const byId = new Map<string, Record<string, unknown>>();
  let leaf: Record<string, unknown> | undefined;
  let treeCount = 0;
  for (const obj of parsed) {
    if (obj.type === 'session' || obj.type === 'title') continue;
    const hasId = typeof obj.id === 'string' && obj.id.length > 0;
    const isTreeNode =
      hasId &&
      'parentId' in obj &&
      (obj.parentId === null || typeof obj.parentId === 'string');
    if (isTreeNode) {
      byId.set(obj.id as string, obj);
      treeCount++;
    }
    if ('activeLeafId' in obj) {
      if (typeof obj.activeLeafId === 'string' && obj.activeLeafId) {
        leaf = byId.get(obj.activeLeafId) ?? leaf;
      } else if (obj.activeLeafId === null) {
        leaf = undefined;
      }
    } else if (isTreeNode) {
      leaf = obj;
    }
  }
  if (treeCount === 0) return parsed;
  if (!leaf) return [];
  const chain: Record<string, unknown>[] = [];
  const visited = new Set<string>();
  let cur: Record<string, unknown> | undefined = leaf;
  while (cur) {
    const id = typeof cur.id === 'string' ? cur.id : '';
    if (id) {
      if (visited.has(id)) break;
      visited.add(id);
    }
    chain.push(cur);
    const pid = typeof cur.parentId === 'string' ? cur.parentId : '';
    if (!pid) break;
    cur = byId.get(pid);
  }
  chain.reverse();
  return chain;
}

/** Pi 与 oh-my-pi 同源 v3 JSONL 的压缩摘要解析（共用同一套 `type:'compaction'` 边界读取）。 */
function readPiFamilyCompactionFile(file: string): NativeCompactionExtract | undefined {
  try {
    const lines = readCompleteJsonlLines(file);
    const parsed: Record<string, unknown>[] = [];
    for (const line of lines) {
      try {
        parsed.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        /* ignore */
      }
    }
    const active = activePiFamilyBranch(parsed);
    let lastCompactIdx = -1;
    let summary = '';
    let firstKeptId = '';
    let firstUserText = '';
    for (let i = 0; i < active.length; i++) {
      const obj = active[i]!;
      if (!firstUserText && obj.type === 'message') {
        const msg = obj.message as Record<string, unknown> | undefined;
        if (msg?.role === 'user') firstUserText = extractTextFromBlocks(msg.content);
      }
      if (obj.type === 'compaction' && typeof obj.summary === 'string' && obj.summary.trim()) {
        lastCompactIdx = i;
        summary = obj.summary.trim();
        firstKeptId = typeof obj.firstKeptEntryId === 'string' ? obj.firstKeptEntryId : '';
      }
    }
    if (lastCompactIdx >= 0 && summary) {
      let startIdx = lastCompactIdx + 1;
      if (firstKeptId) {
        const hit = active.findIndex((e) => e.id === firstKeptId);
        if (hit >= 0) startIdx = hit;
      }
      let postUserTurns = 0;
      for (let i = startIdx; i < active.length; i++) {
        const obj = active[i]!;
        if (obj.type !== 'message') continue;
        const msg = obj.message as Record<string, unknown> | undefined;
        if (msg?.role === 'user' && msg.attribution !== 'agent') postUserTurns++;
      }
      return { summary, postUserTurns, nativeCompacted: true };
    }
    const embedded = firstUserText ? extractEmbeddedCompactionSummary(firstUserText) : undefined;
    return embedded ? { summary: embedded, postUserTurns: 0, nativeCompacted: false } : undefined;
  } catch {
    return undefined;
  }
}

export function readOmpCompaction(cwd: string, engineSessionId: string): NativeCompactionExtract | undefined {
  try {
    const file = resolveOmpResumeTarget(cwd, engineSessionId);
    return file ? readPiFamilyCompactionFile(file) : undefined;
  } catch {
    return undefined;
  }
}

export function readPiCompaction(engineSessionId: string): NativeCompactionExtract | undefined {
  const file = engineSessionId.trim();
  if (!file) return undefined;
  return readPiFamilyCompactionFile(file);
}

function findCodexRolloutFile(threadId: string): string | undefined {
  if (!threadId || !/^[A-Za-z0-9_-]+$/.test(threadId)) return undefined;
  const suffix = `-${threadId}.jsonl`;
  const exact = `${threadId}.jsonl`;
  const sessionsRoot = join(codexHomeDir(), 'sessions');
  if (!existsSync(sessionsRoot)) return undefined;
  let scanned = 0;
  const stack: string[] = [sessionsRoot];
  while (stack.length > 0 && scanned < MAX_CODEX_SCAN_FILES) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile()) {
        scanned++;
        if (ent.name === exact || ent.name.endsWith(suffix)) return full;
      }
    }
  }
  return undefined;
}

export function readCodexCompaction(threadId: string): NativeCompactionExtract | undefined {
  try {
    const file = findCodexRolloutFile(threadId);
    if (!file) return undefined;
    const lines = readCompleteJsonlLines(file);
    let lastIdx = -1;
    let summary = '';
    let firstUserText = '';
    for (let i = 0; i < lines.length; i++) {
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(lines[i]!) as Record<string, unknown>;
      } catch {
        continue;
      }
      const payload = obj.payload as Record<string, unknown> | undefined;
      if (!firstUserText && obj.type === 'response_item' && payload?.type === 'message' && payload.role === 'user') {
        firstUserText = extractTextFromBlocks(payload.content);
      }
      if (obj.type === 'compacted' && payload) {
        const direct = typeof payload.message === 'string' ? payload.message.trim() : '';
        const fromHist = !direct && Array.isArray(payload.replacement_history)
          ? payload.replacement_history
              .map((item) => {
                if (!item || typeof item !== 'object') return '';
                return extractTextFromBlocks((item as Record<string, unknown>).content);
              })
              .filter(Boolean)
              .join('\n\n')
              .trim()
          : '';
        const text = direct || fromHist;
        if (text) {
          lastIdx = i;
          summary = text;
        }
      }
    }
    if (lastIdx >= 0 && summary) {
      let postUserTurns = 0;
      for (let i = lastIdx + 1; i < lines.length; i++) {
        try {
          const obj = JSON.parse(lines[i]!) as Record<string, unknown>;
          const payload = obj.payload as Record<string, unknown> | undefined;
          if (obj.type === 'response_item' && payload?.type === 'message' && payload.role === 'user') {
            const text = extractTextFromBlocks(payload.content);
            if (!DSH_NOTE_PREFIXES.some((p) => text.startsWith(p))) postUserTurns++;
          }
        } catch {
          /* ignore */
        }
      }
      return { summary, postUserTurns, nativeCompacted: true };
    }
    const embedded = firstUserText ? extractEmbeddedCompactionSummary(firstUserText) : undefined;
    return embedded ? { summary: embedded, postUserTurns: 0, nativeCompacted: false } : undefined;
  } catch {
    return undefined;
  }
}

function findDshLogFile(cwd: string, sessionId: string): { file: string; zstd: boolean } | undefined {
  if (!cwd || !sessionId) return undefined;
  try {
    const dir = dshSessionDir(dshHome(), cwd, sessionId);
    if (!existsSync(dir)) return undefined;
    const names = readdirSync(dir);
    let best: { ver: number; file: string; zstd: boolean } | undefined;
    for (const name of names) {
      const m = /^session\.v(\d+)\.jsonl(\.zstd)?$/.exec(name);
      if (!m) continue;
      const ver = Number(m[1]);
      if (!Number.isFinite(ver)) continue;
      if (!best || ver > best.ver) {
        best = { ver, file: join(dir, name), zstd: Boolean(m[2]) };
      }
    }
    return best ? { file: best.file, zstd: best.zstd } : undefined;
  } catch {
    return undefined;
  }
}

export function readDshCompaction(cwd: string, sessionId: string): NativeCompactionExtract | undefined {
  try {
    const found = findDshLogFile(cwd, sessionId);
    if (!found) return undefined;
    if (found.zstd && zstdBackend() === 'none') return undefined;
    const rawLines = found.zstd
      ? decodeDshFrames(readFileSync(found.file))
      : readCompleteJsonlLines(found.file);
    let lastSummaryIdx = -1;
    let summary = '';
    let firstUserText = '';
    for (let i = 0; i < rawLines.length; i++) {
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(rawLines[i]!) as Record<string, unknown>;
      } catch {
        continue;
      }
      const data = obj.data as Record<string, unknown> | undefined;
      if (!firstUserText && obj.type === 'user/message' && data) {
        firstUserText = extractTextFromBlocks(data.content);
      }
      if (obj.type === 'compaction/summary' && data) {
        const text = extractTextFromBlocks(data.summary);
        if (text) {
          lastSummaryIdx = i;
          summary = text;
        }
      }
    }
    if (lastSummaryIdx >= 0 && summary) {
      let postUserTurns = 0;
      for (let i = lastSummaryIdx + 1; i < rawLines.length; i++) {
        try {
          const obj = JSON.parse(rawLines[i]!) as Record<string, unknown>;
          const data = obj.data as Record<string, unknown> | undefined;
          if (obj.type !== 'user/message' || !data) continue;
          const src = data.source as Record<string, unknown> | undefined;
          if (src?.kind !== 'user') continue;
          const text = extractTextFromBlocks(data.content);
          if (!DSH_NOTE_PREFIXES.some((p) => text.startsWith(p))) postUserTurns++;
        } catch {
          /* ignore */
        }
      }
      return { summary, postUserTurns, nativeCompacted: true };
    }
    const embedded = firstUserText ? extractEmbeddedCompactionSummary(firstUserText) : undefined;
    return embedded ? { summary: embedded, postUserTurns: 0, nativeCompacted: false } : undefined;
  } catch {
    return undefined;
  }
}
