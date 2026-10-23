/**
 * compactionHistory — 多轮已压缩会话的切引擎交接、同引擎文件级分叉与窗口估算。
 *
 * 背景：
 *   1. 原会话在引擎内多次执行 `/compact`（或自动压缩）后，引擎自身的活跃上下文仅包含
 *      「最近一次压缩摘要 + 压缩边界之后的增量轮次」，因此原会话在 1M 窗口内正常运行；
 *      但本程序 `MessageStore` 为保留前端完整阅读历史，持久化了从第 1 轮起的全部原始
 *      `UnifiedMessage[]`（含不截断的工具大输出，契约 225）。若切引擎 / 降级建种子直接
 *      按第 1 轮原始全量重建，会把早已被压缩释放的数百万字符重新灌入新引擎活跃上下文，
 *      直接超出目标 1M 窗口，且因活跃上下文已超限，连新会话内的 `/compact` 请求本身也会
 *      被上游以 HTTP 400 超窗拒绝。
 *   2. OMP 同引擎 `fork()` 此前无 `adapter.fork` 实现，退回从原始全量 IR 重建文本种子；
 *      补齐与 `forkClaudeTranscript` 同范式的 `forkOmpTranscript` 后，直接复制原生会话
 *      `.jsonl`（重写首行新会话头与目标 cwd），原封保留其中的 `type:'compaction'` 条目。
 *   3. `NativeCodec` 交接在目标窗口已知时同样受模型上下文窗口约束：用按字符类别与内联图片
 *      校准的 `estimateNativeTranscriptTokens` 参与预检闸门与 `branchSeedTokens`，既消除
 *      `1 字符 = 1 token` 对英文代码的 3–4 倍虚报超窗，又在真实超窗时准确拦截并引导进入
 *      `keep-prose`（正文全留、只裁早期工具输出）。
 *
 * 铁律：UI 消息库（`MessageStore`）始终保留全量原始历史供用户上翻查阅；本模块的切片仅作用于
 * 交付给目标引擎的上下文（`NativeCodec` / `contextSeed`）。
 */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { isCompactionFailureText, isCompactionNotice } from '@shared/compaction';
import { isContextOverflow } from '@shared/contextWindowNotice';
import type { EngineId, EngineSwitchPlan, SessionMeta, UnifiedMessage } from '@shared/types';
import { writeFileAtomicSync } from '../util/atomicFile';
import { claudeProjectSlug } from './codec/claudeCodec';
import { decodeDshFrames, dshSessionDir } from './codec/dshCodec';
import { DEFAULT_MAX_IMAGES } from './codec/inlineImages';
import { ompSessionFileName, ompSessionSlug, uuidv7At } from './codec/ompCodec';
import { isSubagentCard } from './codec/subagentCard';
import { zstdBackend } from './codec/zstdFrames';
import { codexHomeDir } from './codex/codexHome';
import { dshHome } from './dsh/resolveDsh';
import {
  SEED_ABSOLUTE_MAX_CHARS,
  SEED_MAX_CHARS,
  SEED_RESERVE_RATIO,
  SEED_TIGHT_RATIO,
  estimateSeedTokens,
  serializeHistoryFitted,
  serializeHistoryWithStats,
} from './historySeed';
import { resolveOmpResumeTarget } from './omp/resumeTarget';
import { ompSessionStorage } from './ompShared/ompHome';

const SUMMARY_OPEN_TAG = '<compaction_summary>';
const SUMMARY_CLOSE_TAG = '</compaction_summary>';
const MAX_ANCESTOR_HOPS = 16;
const MAX_CODEX_SCAN_FILES = 512;
const DSH_NOTE_PREFIXES = ['【计划】', '【权限】', '【AI 提问】', '【错误】', '【子代理】'];

/** 从引擎原生会话存储提取出的最近一次压缩摘要。 */
export interface NativeCompactionExtract {
  /** 压缩摘要正文。 */
  summary: string;
  /** 原生会话里位于最后一次压缩之后的真实用户提问轮数。 */
  postUserTurns: number;
  /** true = 该引擎自身原生压缩条目；false = 跨引擎交接继承的 `<compaction_summary>` 块。 */
  nativeCompacted: boolean;
}

/** `resolveCompactedHistory` 的输出。 */
export interface CompactedHistoryResult {
  /** 交付给目标引擎的有效上下文消息序列（未发生压缩时返回原数组引用）。 */
  messages: UnifiedMessage[];
  /** 是否命中了压缩边界并完成了切片归并。 */
  compacted: boolean;
  /** 被归并进压缩摘要的早期 IR 消息条数。 */
  droppedMessages: number;
  /** 摘要来源：`native` = 原引擎/祖先原生会话摘要；`digest` = 本地受限正文摘要兜底。 */
  summarySource?: 'native' | 'digest';
}

export type SessionMetaLookup = (sessionId: string) => SessionMeta | undefined;

/** 判定一条 IR 消息是否为**已成功完成**的上下文压缩边界卡（排除失败/取消卡，契约 349）。 */
export function isCompletedCompactionMessage(m: UnifiedMessage): boolean {
  if (m.kind === 'tool_call' && m.toolKind === 'compact') {
    return m.status === 'completed' && !isCompactionFailureText(m.title);
  }
  if (m.kind === 'text' && isCompactionNotice(m.text)) {
    return !isCompactionFailureText(m.text);
  }
  return false;
}

/** 从跨引擎交接生成的首条用户消息中提取内嵌 `<compaction_summary>` 正文（多跳交接透传）。 */
export function extractEmbeddedCompactionSummary(text: string): string | undefined {
  const open = text.indexOf(SUMMARY_OPEN_TAG);
  if (open < 0) return undefined;
  const close = text.indexOf(SUMMARY_CLOSE_TAG, open + SUMMARY_OPEN_TAG.length);
  if (close < 0) return undefined;
  const body = text.slice(open + SUMMARY_OPEN_TAG.length, close).trim();
  return body || undefined;
}

// ────────────────────── Claude / OMP 文件定位与原生分叉 ──────────────────────

/** 在 `~/.claude/projects/<slug>/` 下定位 claude 会话的 transcript 文件路径。
 *  给 `cwd` 时先按精确 slug O(1) 命中，未命中再扫描全部子目录（claude `--resume` 跨目录查找）。 */
export function findClaudeTranscript(sessionId: string, cwd?: string): string | undefined {
  if (!sessionId || !/^[A-Za-z0-9_-]+$/.test(sessionId)) return undefined;
  try {
    const root = join(homedir(), '.claude', 'projects');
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

/** 复制 claude 原生 transcript 到全新会话 id（精确分叉点，保留原文件内 `compact_boundary` 与压缩摘要）。
 *  给 `targetCwd`（如 worktree 分叉后的新目录）时落到目标 slug 目录并同步行内 `cwd`。 */
export function forkClaudeTranscript(parentEngineSessionId: string, targetCwd?: string): string | undefined {
  try {
    const src = findClaudeTranscript(parentEngineSessionId);
    if (!src) return undefined;
    const lines = readCompleteJsonlLines(src);
    if (lines.length === 0) return undefined;
    const newId = randomUUID();
    const outDir = targetCwd
      ? join(homedir(), '.claude', 'projects', claudeProjectSlug(targetCwd))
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

/** 复制 omp 原生会话 `.jsonl` 到全新会话文件（重写首行 `session` 头的 UUIDv7、时间戳与目标 `cwd`，
 *  完整保留原会话中的 `type:'compaction'` 压缩条目、工具配对与内容寻址图片引用）。
 *  返回新会话文件绝对路径（即 `OmpAdapter` 的主 `engineSessionId` 形态）。 */
export function forkOmpTranscript(
  parentCwd: string,
  targetCwd: string,
  parentEngineSessionId: string,
): string | undefined {
  try {
    const srcFile = resolveOmpResumeTarget(parentCwd, parentEngineSessionId);
    if (!srcFile) return undefined;
    const storage = ompSessionStorage();
    if (!storage.verified) return undefined;
    const lines = readCompleteJsonlLines(srcFile);
    if (lines.length === 0) return undefined;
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
  // split(/\r?\n/) 在末尾带换行时末项为 ""，末尾缺换行时末项是并发写盘的半截行 —— 统一剥除末项最安全。
  return raw
    .split(/\r?\n/)
    .slice(0, -1)
    .filter((l) => l.trim().length > 0);
}

// ────────────────────── 四引擎原生会话压缩摘要读取 ──────────────────────

/** 各引擎原生存储压缩摘要读取器：查表而非 engine 字面量比较（新增引擎在此加一行；契约 311/450）。 */
const NATIVE_COMPACTION_READERS: Partial<Record<EngineId, (sid: string, cwd: string) => NativeCompactionExtract | undefined>> = {
  claude: (sid, cwd) => readClaudeCompaction(sid, cwd),
  omp: (sid, cwd) => readOmpCompaction(cwd, sid),
  codex: (sid) => readCodexCompaction(sid),
  dsh: (sid, cwd) => readDshCompaction(cwd, sid),
};

/** 引擎自有的图片张数预算覆盖（缺省走 DEFAULT_MAX_IMAGES）：omp 未知 provider 整请求 5 张。 */
const MAX_IMAGES_BY_ENGINE: Partial<Record<EngineId, number>> = { omp: 5 };

/** 从源会话的引擎原生存储读取最近一次压缩摘要（不存在或不支持时返回 undefined，不抛错）。 */
export function readNativeCompactionSummary(
  meta: Pick<SessionMeta, 'engine' | 'engineSessionId' | 'cwd'>,
): NativeCompactionExtract | undefined {
  const sid = meta.engineSessionId;
  if (!sid) return undefined;
  const read = NATIVE_COMPACTION_READERS[meta.engine];
  return read ? read(sid, meta.cwd) : undefined;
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

function readClaudeCompaction(sessionId: string, cwd: string): NativeCompactionExtract | undefined {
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

function readOmpCompaction(cwd: string, engineSessionId: string): NativeCompactionExtract | undefined {
  try {
    const file = resolveOmpResumeTarget(cwd, engineSessionId);
    if (!file) return undefined;
    const lines = readCompleteJsonlLines(file);
    const parsed: Record<string, unknown>[] = [];
    for (const line of lines) {
      try {
        parsed.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        /* ignore */
      }
    }
    let lastCompactIdx = -1;
    let summary = '';
    let firstKeptId = '';
    let firstUserText = '';
    for (let i = 0; i < parsed.length; i++) {
      const obj = parsed[i]!;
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
        const hit = parsed.findIndex((e) => e.id === firstKeptId);
        if (hit >= 0) startIdx = hit;
      }
      let postUserTurns = 0;
      for (let i = startIdx; i < parsed.length; i++) {
        const obj = parsed[i]!;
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
    // 升序入栈 ⇒ pop 时按日期降序先扫最新目录。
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

function readCodexCompaction(threadId: string): NativeCompactionExtract | undefined {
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

function readDshCompaction(cwd: string, sessionId: string): NativeCompactionExtract | undefined {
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

// ────────────────────── IR 压缩边界解析与摘要归并 ──────────────────────

function collectEditedFiles(messages: ReadonlyArray<UnifiedMessage>): string[] {
  const edited = new Set<string>();
  for (const m of messages) {
    if (m.kind !== 'tool_call') continue;
    const editish = m.content?.changeKind !== undefined || m.content?.additions !== undefined || m.toolKind === 'edit';
    if (editish) {
      for (const loc of m.locations ?? []) edited.add(loc);
    }
  }
  return [...edited];
}

function stripCompactionCards(messages: ReadonlyArray<UnifiedMessage>): UnifiedMessage[] {
  return messages.filter(
    (m) => !(m.kind === 'tool_call' && m.toolKind === 'compact') && !(m.kind === 'text' && isCompactionNotice(m.text)),
  );
}

/** 无原生摘要可读时（如远端引擎或原生文件已被清理），将压缩前历史浓缩为有界纯正文摘要（剥离原始工具大输出）。 */
function buildPreCompactionDigest(preHistory: ReadonlyArray<UnifiedMessage>): string {
  const cleaned = stripCompactionCards(preHistory);
  const fitted = serializeHistoryFitted(cleaned, undefined, SEED_MAX_CHARS).text;
  const openTag = '<history>\n';
  const closeTag = '\n</history>';
  const start = fitted.indexOf(openTag);
  const end = start >= 0 ? fitted.lastIndexOf(closeTag) : -1;
  return start >= 0 && end > start ? fitted.slice(start + openTag.length, end).trim() : fitted.trim();
}

function findSummaryAcrossAncestors(
  meta: Pick<SessionMeta, 'engine' | 'engineSessionId' | 'cwd' | 'parentId'>,
  lookupSession?: SessionMetaLookup,
): NativeCompactionExtract | undefined {
  const own = readNativeCompactionSummary(meta);
  if (own?.summary) return own;
  if (!lookupSession || !meta.parentId) return undefined;
  const visited = new Set<string>();
  let curId: string | undefined = meta.parentId;
  for (let hop = 0; hop < MAX_ANCESTOR_HOPS && curId; hop++) {
    if (visited.has(curId)) break;
    visited.add(curId);
    const parent = lookupSession(curId);
    if (!parent) break;
    const hit = readNativeCompactionSummary(parent);
    if (hit?.summary) return { summary: hit.summary, postUserTurns: 0, nativeCompacted: false };
    curId = parent.parentId;
  }
  return undefined;
}

function sliceIndexForTrailingUserTurns(history: ReadonlyArray<UnifiedMessage>, keepUserTurns: number): number {
  if (keepUserTurns <= 0) return history.length;
  let seen = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i]!.kind === 'user') {
      seen++;
      if (seen === keepUserTurns) return i;
    }
  }
  return 0;
}

/**
 * 解析会话用于切引擎 / 分叉补种的**有效上下文历史**：
 *  - 若存在已完成压缩（IR 压缩完成卡，或 DSH 等原生日志含 `compaction/summary`），
 *    把最近一次压缩边界之前的消息归并为一条结构化压缩摘要问答对，后面紧接压缩后的全部增量消息；
 *  - 若从未压缩，原样返回 `history`（零拷贝）。
 */
export function resolveCompactedHistory(
  meta: Pick<SessionMeta, 'id' | 'engine' | 'engineSessionId' | 'cwd' | 'parentId'>,
  history: UnifiedMessage[],
  lookupSession?: SessionMetaLookup,
): CompactedHistoryResult {
  if (history.length === 0) return { messages: history, compacted: false, droppedMessages: 0 };

  let lastCompactIdx = -1;
  for (let i = history.length - 1; i >= 0; i--) {
    if (isCompletedCompactionMessage(history[i]!)) {
      lastCompactIdx = i;
      break;
    }
  }

  let cutIdx = -1;
  let postSliceStart = -1;
  let nativeHit: NativeCompactionExtract | undefined;

  if (lastCompactIdx >= 0) {
    cutIdx = lastCompactIdx;
    postSliceStart = lastCompactIdx + 1;
    nativeHit = findSummaryAcrossAncestors(meta, lookupSession);
  } else {
    // 兼容存量未落 IR 压缩卡但原生会话已压缩的场景（典型如 DSH `/compact`，含跨引擎延迟注入继承链）。
    let unmarkedHit = readNativeCompactionSummary(meta);
    let addedAfterSwitch = 0;
    if ((!unmarkedHit || !unmarkedHit.nativeCompacted) && meta.parentId && lookupSession) {
      let lastSwitchIdx = -1;
      for (let i = history.length - 1; i >= 0; i--) {
        const m = history[i]!;
        if (m.kind === 'system' && m.text.startsWith('⇄ ')) {
          lastSwitchIdx = i;
          break;
        }
      }
      if (lastSwitchIdx >= 0) {
        for (let i = lastSwitchIdx + 1; i < history.length; i++) {
          if (history[i]!.kind === 'user') addedAfterSwitch++;
        }
      }
      const parent = lookupSession(meta.parentId);
      const parentHit = parent ? readNativeCompactionSummary(parent) : undefined;
      if (parentHit?.nativeCompacted && parentHit.summary) unmarkedHit = parentHit;
    }
    if (unmarkedHit?.nativeCompacted && unmarkedHit.summary) {
      const idx = sliceIndexForTrailingUserTurns(history, unmarkedHit.postUserTurns + addedAfterSwitch);
      if (idx > 0) {
        cutIdx = idx;
        postSliceStart = idx;
        nativeHit = unmarkedHit;
      }
    }
  }

  if (cutIdx <= 0) {
    return { messages: history, compacted: false, droppedMessages: 0 };
  }

  const preHistory = history.slice(0, cutIdx);
  const hasSubstantive = preHistory.some(
    (m) =>
      m.kind === 'user' ||
      m.kind === 'text' ||
      (m.kind === 'tool_call' && m.toolKind !== 'think' && m.toolKind !== 'compact'),
  );
  if (!hasSubstantive) {
    return { messages: history, compacted: false, droppedMessages: 0 };
  }

  const postHistory = stripCompactionCards(history.slice(postSliceStart));
  const summarySource: 'native' | 'digest' = nativeHit?.summary ? 'native' : 'digest';
  const summaryBody = nativeHit?.summary ?? buildPreCompactionDigest(preHistory);
  const editedFiles = collectEditedFiles(preHistory);

  const summarySections = [
    '以下是本会话此前多轮对话的上下文压缩摘要（压缩前的原始工具输出与逐轮细节已由原会话压缩归并，请结合此摘要及后续增量对话继续工作）：',
    ...(editedFiles.length > 0
      ? [`此前已改动的文件（磁盘上即当前状态）：\n${editedFiles.slice(0, 40).join('\n')}`]
      : []),
    `${SUMMARY_OPEN_TAG}\n${summaryBody}\n${SUMMARY_CLOSE_TAG}`,
  ];

  const anchor = history[Math.min(cutIdx, history.length - 1)]!;
  const firstPost = postHistory.find(
    (m) =>
      m.kind !== 'thinking' &&
      m.kind !== 'turn_end' &&
      m.kind !== 'system' &&
      !(m.kind === 'tool_call' && (m.toolKind === 'think' || m.toolKind === 'compact')),
  );
  const baseTurnId = firstPost?.turnId ?? anchor.turnId ?? 0;
  const baseTs = anchor.createdAt ?? 1;

  const summaryUser: UnifiedMessage = {
    kind: 'user',
    id: `compact-summary-${anchor.id}`,
    turnId: baseTurnId,
    text: summarySections.join('\n\n'),
    createdAt: baseTs,
  };

  // 若增量消息为空或以新一轮 user 开头，补一条轻量助手确认以保持严格 user→assistant 交替（兼容五引擎 codec 表头/回合不变量）；
  // 若自动压缩发生在回合中途（增量消息以 tool_call / text 开头），则直接由 summaryUser 衔接该回合的助手动作。
  const needsAck = !firstPost || firstPost.kind === 'user';
  const prefix: UnifiedMessage[] = needsAck
    ? [
        summaryUser,
        {
          kind: 'text',
          id: `compact-ack-${anchor.id}`,
          turnId: baseTurnId,
          text: '已了解此前上下文压缩摘要，继续接续后续工作。',
          streaming: false,
          createdAt: baseTs + 1,
        },
      ]
    : [summaryUser];

  return {
    messages: [...prefix, ...postHistory],
    compacted: true,
    droppedMessages: preHistory.length,
    summarySource,
  };
}

// ────────────────────── 原生转录上下文 Token 估算 ──────────────────────

const ASCII_TOKENS_PER_CHAR = 1 / 3.2;
const NON_ASCII_TOKENS_PER_CHAR = 0.9;
const TOKENS_PER_INLINED_IMAGE = 1_600;

function countTextTokens(text: string): number {
  if (!text) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) < 0x80) ascii++;
    else nonAscii++;
  }
  return ascii * ASCII_TOKENS_PER_CHAR + nonAscii * NON_ASCII_TOKENS_PER_CHAR;
}

/**
 * 估算 `NativeCodec` 写入目标引擎后实际进入模型上下文的 token 数：
 *  - 只统计五个 `NativeCodec` 真正编码进模型上下文的字段（排除 `thinking` / `turn_end` / `system` / `compact` 卡）；
 *  - 区分 ASCII 代码文本（~3.2 字符/token）与非 ASCII 中文文本（~0.9 token/字符），并计入内联图片开销。
 */
export function estimateNativeTranscriptTokens(
  messages: ReadonlyArray<UnifiedMessage>,
  engine?: EngineId,
): number {
  if (messages.length === 0) return 0;
  const maxImages = (engine ? MAX_IMAGES_BY_ENGINE[engine] : undefined) ?? DEFAULT_MAX_IMAGES;
  let lastPlanId: string | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.kind === 'plan') {
      lastPlanId = messages[i]!.id;
      break;
    }
  }
  let total = 0;
  let inlinedImages = 0;
  for (const m of messages) {
    switch (m.kind) {
      case 'user': {
        total += countTextTokens(m.text) + 8;
        for (const att of m.attachments ?? []) {
          if (inlinedImages < maxImages) {
            inlinedImages++;
            total += TOKENS_PER_INLINED_IMAGE;
          } else {
            total += countTextTokens(att) + 4;
          }
        }
        break;
      }
      case 'text':
        total += countTextTokens(m.text) + 8;
        break;
      case 'tool_call': {
        if (m.toolKind === 'think' || m.toolKind === 'compact') break;
        if (isSubagentCard(m)) {
          total +=
            countTextTokens(m.title) +
            countTextTokens(m.content?.taskPrompt ?? '') +
            countTextTokens(m.content?.text ?? '') +
            24;
        } else {
          const out = m.content?.patch ?? m.content?.text ?? '';
          total +=
            countTextTokens(m.title) +
            countTextTokens(m.content?.command ?? '') +
            countTextTokens(out) +
            20;
        }
        break;
      }
      case 'plan':
        if (m.id === lastPlanId) {
          for (const e of m.entries) total += countTextTokens(e.content) + 4;
        }
        break;
      case 'permission':
        total += countTextTokens(m.title) + 12;
        break;
      case 'ask_user':
        total += countTextTokens(m.question) + countTextTokens(m.answeredNote ?? '') + 16;
        break;
      case 'error':
        total += countTextTokens(m.message) + 12;
        break;
      default:
        break;
    }
  }
  return Math.ceil(total);
}

// ────────────────────── 切引擎预检分级与同引擎文件级分叉决策 ──────────────────────

export interface SwitchMeasurementInput {
  srcMeta: Pick<SessionMeta, 'id' | 'engine' | 'engineSessionId' | 'cwd' | 'parentId'>;
  history: UnifiedMessage[];
  engine: EngineId;
  targetModel: string;
  window: number | undefined;
  nativeCapable: boolean;
  targetModelIssue: EngineSwitchPlan['targetModelIssue'];
  lookupSession?: SessionMetaLookup;
}

export interface SwitchMeasurementResult {
  plan: EngineSwitchPlan;
  effectiveHistory: UnifiedMessage[];
  compacted: boolean;
  nativeEstTokens: number;
}

/** 切引擎纯测量（统一承接压缩历史切片 + 文本种子与原生转录双通道窗口判定）。 */
export function planSwitchMeasurement(input: SwitchMeasurementInput): SwitchMeasurementResult {
  const { srcMeta, history, engine, targetModel, window, nativeCapable, targetModelIssue, lookupSession } = input;
  if (!history.length) {
    return {
      plan: {
        tier: 'ok',
        seedChars: 0,
        estTokens: 0,
        turns: 0,
        targetModelId: targetModel,
        ...(nativeCapable ? { nativeCapable: true } : {}),
        ...(targetModelIssue ? { targetModelIssue } : {}),
        ...(window && window > 0 ? { window, ratio: 0 } : {}),
      },
      effectiveHistory: history,
      compacted: false,
      nativeEstTokens: 0,
    };
  }

  const resolved = resolveCompactedHistory(srcMeta, history, lookupSession);
  const effectiveHistory = resolved.messages;
  const measured = serializeHistoryWithStats(effectiveHistory, undefined, { budget: 'full' });
  const seedChars = effectiveHistory.length ? measured.text.length : 0;
  const textEstTokens = estimateSeedTokens(seedChars);
  const nativeEstTokens = nativeCapable ? estimateNativeTranscriptTokens(effectiveHistory, engine) : 0;

  const base = {
    seedChars,
    estTokens: textEstTokens,
    turns: measured.turns,
    targetModelId: targetModel,
    ...(nativeCapable ? { nativeCapable: true } : {}),
    ...(targetModelIssue ? { targetModelIssue } : {}),
  };

  if (nativeCapable) {
    if (!window || window <= 0) {
      return { plan: { tier: 'ok', ...base }, effectiveHistory, compacted: resolved.compacted, nativeEstTokens };
    }
    const usable = window * (1 - SEED_RESERVE_RATIO);
    const over = nativeEstTokens > usable;
    return {
      plan: {
        tier: over ? 'over' : 'ok',
        ...base,
        ...(over ? { estTokens: nativeEstTokens } : {}),
        window,
        ratio: nativeEstTokens / window,
      },
      effectiveHistory,
      compacted: resolved.compacted,
      nativeEstTokens,
    };
  }

  if (seedChars > SEED_ABSOLUTE_MAX_CHARS) {
    return {
      plan: {
        tier: 'over',
        ...base,
        ...(window && window > 0 ? { window, ratio: textEstTokens / window } : {}),
      },
      effectiveHistory,
      compacted: resolved.compacted,
      nativeEstTokens: 0,
    };
  }
  if (!window || window <= 0) {
    return { plan: { tier: 'unknown', ...base }, effectiveHistory, compacted: resolved.compacted, nativeEstTokens: 0 };
  }
  const usable = window * (1 - SEED_RESERVE_RATIO);
  const ratio = textEstTokens / window;
  const tier = textEstTokens <= usable * SEED_TIGHT_RATIO ? 'ok' : textEstTokens <= usable ? 'tight' : 'over';
  return {
    plan: { tier, ...base, window, ratio },
    effectiveHistory,
    compacted: resolved.compacted,
    nativeEstTokens: 0,
  };
}

type FileForkHandler = (meta: Pick<SessionMeta, 'cwd'>, sid: string, targetCwd: string) => FileLevelForkResult | undefined;

/** 同引擎文件级分叉策略表（查表而非 engine 字面量比较；契约 311/450）：返回 undefined = 本引擎无文件级结果，走兜底。 */
const FILE_FORK_HANDLERS: Partial<Record<EngineId, FileForkHandler>> = {
  claude: (meta, sid, targetCwd) => {
    const copied = forkClaudeTranscript(sid, targetCwd !== meta.cwd ? targetCwd : undefined);
    return copied
      ? { parentOverflowing: false, engineSessionId: copied, claudeForkKind: 'file', ompForkFile: false }
      : { parentOverflowing: false, forkPendingFromId: sid, claudeForkKind: 'lazy', ompForkFile: false };
  },
  omp: (meta, sid, targetCwd) => {
    const copied = forkOmpTranscript(meta.cwd, targetCwd, sid);
    return copied ? { parentOverflowing: false, engineSessionId: copied, claudeForkKind: false, ompForkFile: true } : undefined;
  },
};

export interface FileLevelForkResult {
  parentOverflowing: boolean;
  engineSessionId?: string;
  forkPendingFromId?: string;
  claudeForkKind: 'file' | 'lazy' | false;
  ompForkFile: boolean;
}

/** 同引擎分叉的文件级前置（claude / omp 原生转录复制；若父会话自身已超窗则让位给 fitted 种子自愈）。 */
export function prepareFileLevelFork(
  srcMeta: Pick<SessionMeta, 'engine' | 'engineSessionId' | 'cwd'>,
  targetCwd: string,
  parentUsage: { used: number; size: number } | undefined,
): FileLevelForkResult {
  if (parentUsage && isContextOverflow(parentUsage.used, parentUsage.size)) {
    return { parentOverflowing: true, claudeForkKind: false, ompForkFile: false };
  }
  const sid = srcMeta.engineSessionId;
  const forked = sid ? FILE_FORK_HANDLERS[srcMeta.engine]?.(srcMeta, sid, targetCwd) : undefined;
  if (forked) return forked;
  return { parentOverflowing: false, claudeForkKind: false, ompForkFile: false };
}
