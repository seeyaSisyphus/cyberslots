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
import { log } from '../log/logger';
import { writeFileAtomicSync } from '../util/atomicFile';
import { claudeProjectSlug } from './codec/claudeCodec';
import { decodeDshFrames, dshSessionDir } from './codec/dshCodec';
import { DEFAULT_MAX_IMAGES } from './codec/inlineImages';
import { ompSessionFileName, ompSessionSlug, uuidv7At } from './codec/ompCodec';
import { isSubagentCard } from './codec/subagentCard';
import { zstdBackend } from './codec/zstdFrames';
import { codexHomeDir } from './codex/codexHome';
import { dshHome } from './dsh/resolveDsh';
import { prepareHandoverDocuments } from './handoverDocuments';
import {
  SEED_ABSOLUTE_MAX_CHARS,
  SEED_MAX_CHARS,
  SEED_RESERVE_RATIO,
  SEED_TIGHT_RATIO,
  estimateSeedTokens,
  serializeHistoryFitted,
  serializeHistoryWithStats,
  type SeedStats,
} from './historySeed';
import { resolveOmpResumeTarget } from './omp/resumeTarget';
import { ompSessionStorage } from './ompShared/ompHome';
import type { HistoryImageOutcome } from './visionBridge';

const SUMMARY_OPEN_TAG = '<compaction_summary>';
const SUMMARY_CLOSE_TAG = '</compaction_summary>';
const SUMMARY_ID_PREFIX = 'compact-summary-';
/** 压缩摘要里文档正文附录的独立预算（每份 / 合计）。
 *
 *  这个附录**不经过** `serializeHistoryFitted`（它不能参与整轮省略），但会整段随
 *  摘要交付，仍须有硬上限：一份 120k 的提取正文单是附录就会吃掉大量上下文。文档是
 *  补充证据，故只给 4k/份、8k 合计，超出如实截断/未提取。
 *
 *  **总摘要仍压在 `SEED_MAX_CHARS`（40k）地板内**：有附录时对话 digest 的预算会
 *  让出附录的实际长度（提取预算上界即这 8k；见同步核心），否则 fork/重播种子自己
 *  的 40k fitter 会把整条摘要省略或硬截断。 */
export const DIGEST_DOCUMENT_MAX_CHARS = 4_000;
export const DIGEST_DOCUMENTS_TOTAL_CHARS = 8_000;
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

/**
 * 把历史里**前任交接留下的** `<compaction_summary>` 块抽出来，作为摘要的独立前段。
 *
 * 多跳交接（A→B，B 再次压缩）时，A 的摘要只是一条普通 user 消息；若让它跟着
 * `serializeHistoryFitted` 走，B 的 40k fitter 会把最早轮次（正是 A 的摘要）整轮省略，
 * 上一跳的文档正文随之消失。抽出后作为不参与省略的前段，正文原样保留；源消息里
 * 去掉块本身（避免既留在 transcript 又被前段重复一份）。
 */
function pullChainedSummaries(messages: ReadonlyArray<UnifiedMessage>): {
  messages: UnifiedMessage[];
  section: string;
} {
  const bodies: string[] = [];
  const out = messages.map((m) => {
    if (m.kind !== 'user' && m.kind !== 'text') return m;
    if (!m.text.includes(SUMMARY_OPEN_TAG)) return m;
    let rest = m.text;
    for (;;) {
      const open = rest.indexOf(SUMMARY_OPEN_TAG);
      if (open < 0) break;
      const close = rest.indexOf(SUMMARY_CLOSE_TAG, open + SUMMARY_OPEN_TAG.length);
      if (close < 0) break;
      const body = rest.slice(open + SUMMARY_OPEN_TAG.length, close).trim();
      if (body && !bodies.includes(body)) bodies.push(body);
      rest = `${rest.slice(0, open)}\n${rest.slice(close + SUMMARY_CLOSE_TAG.length)}`;
    }
    const cleaned = rest.trim();
    if (cleaned === m.text.trim()) return m;
    return { ...m, text: cleaned || '（此前压缩摘要正文见下）' };
  });
  return {
    messages: out,
    section: bodies.length ? `此前压缩摘要（随交接继承，原文保留）：\n${bodies.join('\n\n')}` : '',
  };
}

/** 无原生摘要可读时（如远端引擎或原生文件已被清理），将压缩前历史浓缩为有界纯正文摘要（剥离原始工具大输出）。 */
function buildPreCompactionDigest(
  preHistory: ReadonlyArray<UnifiedMessage>,
  budgetChars = SEED_MAX_CHARS,
): string {
  const cleaned = stripCompactionCards(preHistory);
  const chained = pullChainedSummaries(cleaned);
  // 继承摘要不参与 fitter 的整轮省略：先从预算里让出它的长度，再序列化本轮增量。
  const fittedBudget = Math.max(1, budgetChars - (chained.section ? chained.section.length + 2 : 0));
  const fitted = serializeHistoryFitted(chained.messages, undefined, fittedBudget).text;
  const openTag = '<history>\n';
  const closeTag = '\n</history>';
  const start = fitted.indexOf(openTag);
  const end = start >= 0 ? fitted.lastIndexOf(closeTag) : -1;
  const body = start >= 0 && end > start ? fitted.slice(start + openTag.length, end).trim() : fitted.trim();
  return [chained.section, body].filter(Boolean).join('\n\n');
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

/** 最后一条「已成功完成」压缩卡的下标；-1 = 本历史里没有压缩边界。 */
function lastCompletedCompactionIndex(history: ReadonlyArray<UnifiedMessage>): number {
  for (let i = history.length - 1; i >= 0; i--) {
    if (isCompletedCompactionMessage(history[i]!)) return i;
  }
  return -1;
}

/** 同步核心的调用方输入：原生摘要预读结果 + 压缩前文档附录。 */
export interface ResolveCompactedHistoryOptions {
  /** `undefined` = 本函数自行读原生摘要；`null` = 调用方已确认没有；
   *  对象 = 调用方已读到（异步版用一次读取同时决定「是否兑现文档」与切片，避免二次扫盘）。 */
  nativeHit?: NativeCompactionExtract | null;
  /** 压缩前文档正文附录（异步版提取）。**独立于对话摘要的整轮省略**：随摘要消息
   *  一起交付，但不参与 `serializeHistoryFitted` 的省略/截断 —— 否则最早一轮的 PDF
   *  会随该轮被省略而再次丢失（正是本缺陷要根除的形态）。有附录时对话 digest 的
   *  预算会让出附录的实际长度（提取预算上界为 `DIGEST_DOCUMENTS_TOTAL_CHARS`），
   *  整条摘要仍压在 40k 地板内。 */
  preCompactionDocuments?: string;
}

/**
 * 同步版压缩边界解析（**不碰文档正文**）。
 *
 * 两条用途：① `planSwitchMeasurement` 的同步预检（不能 await pdfjs，只承诺「文本
 * 种子字符数的下界」，真实交付量由交接侧按实际种子长度补判，契约 469）；② 异步版
 * 在兑现完压缩前文档后的最终组装（此时 `options.nativeHit` 已传，不再二次扫盘）。
 * 需要**真实交付**的普通调用点必须用下面的异步 `resolveCompactedHistory`。
 */
export function resolveCompactedHistorySync(
  meta: Pick<SessionMeta, 'id' | 'engine' | 'engineSessionId' | 'cwd' | 'parentId'>,
  history: UnifiedMessage[],
  lookupSession?: SessionMetaLookup,
  options?: ResolveCompactedHistoryOptions,
): CompactedHistoryResult {
  if (history.length === 0) return { messages: history, compacted: false, droppedMessages: 0 };

  const lastCompactIdx = lastCompletedCompactionIndex(history);

  let cutIdx = -1;
  let postSliceStart = -1;
  let nativeHit: NativeCompactionExtract | undefined;

  if (lastCompactIdx >= 0) {
    cutIdx = lastCompactIdx;
    postSliceStart = lastCompactIdx + 1;
    nativeHit =
      options?.nativeHit === undefined
        ? findSummaryAcrossAncestors(meta, lookupSession)
        : (options.nativeHit ?? undefined);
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
  // 有文档附录时，把对话 digest 的预算收紧**附录的实际长度**：摘要消息整体仍不超过
  // `SEED_MAX_CHARS` 地板，否则 fork / 重播种子自己的 40k fitter 会把这条摘要整轮
  // 省略或硬截断。文档附录在 fitter 之外单独拼接，永不参与整轮省略 —— 否则最早
  // 一轮的 PDF 会随该轮被省略而再次丢失（缺陷 2026-10-30 的核心形态）。
  const documentAppendix = options?.preCompactionDocuments;
  const editedFiles = collectEditedFiles(preHistory);
  const intro = '以下是本会话此前多轮对话的上下文压缩摘要（压缩前的原始工具输出与逐轮细节已由原会话压缩归并，请结合此摘要及后续增量对话继续工作）：';
  const editedSection = editedFiles.length
    ? `此前已改动的文件（磁盘上即当前状态）：\n${editedFiles.slice(0, 40).join('\n')}`
    : '';
  // **整条摘要消息**（intro / 改动清单 / 标签 / 正文 / 文档附录 / 继承摘要）都要压在
  // 40k 地板内，否则 fork / 重播种子自己的 fitter 会把它整轮省略或硬截断。这里把
  // 固定开销与文档附录先让出来，剩下的才是对话 digest 的预算。
  const summaryOverhead =
    intro.length + (editedSection ? editedSection.length + 2 : 0) + SUMMARY_OPEN_TAG.length + SUMMARY_CLOSE_TAG.length + 8;
  let summaryBody: string;
  if (nativeHit?.summary) {
    summaryBody = nativeHit.summary; // 原生摘要优先：不白跑 digest 序列化
  } else {
    const digestBody = buildPreCompactionDigest(
      preHistory,
      Math.max(1, SEED_MAX_CHARS - (documentAppendix?.length ?? 0) - summaryOverhead),
    );
    summaryBody = documentAppendix ? `${digestBody}\n\n${documentAppendix}` : digestBody;
  }

  const summarySections = [
    intro,
    ...(editedSection ? [editedSection] : []),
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
    id: `${SUMMARY_ID_PREFIX}${anchor.id}`,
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

export interface ResolveCompactedHistoryRequest {
  /** false = 只要压缩切片，不兑现文档（调用方稍后会自己解析）。缺省 true。 */
  withDocuments?: boolean;
}

/**
 * 解析会话用于切引擎 / 分叉 / 重播补种的**有效上下文历史**（真实交付口径）。
 *  - 若存在已完成压缩（IR 压缩完成卡，或 DSH 等原生日志含 `compaction/summary`），
 *    把最近一次压缩边界之前的消息归并为一条结构化压缩摘要问答对，后面紧接压缩后的全部增量消息；
 *  - 若从未压缩，原样返回 `history`（零拷贝）。
 *
 * 与 `resolveCompactedHistorySync` 的唯一差别：命中 **digest** 兜底摘要时，先把压缩前
 * 历史里的文档附件兑现成正文，再生成摘要。否则压缩边界会把带 attachments 的原始 user
 * 消息整段替换成摘要，调用方随后的 `prepareHandoverDocuments` 只能看到压缩后的增量 ——
 * 压缩前那份 PDF 永远补不回来（2026-10-30 缺陷：压缩后 fork / 切引擎 / resume 降级时
 * 模型「忽然读不到 PDF」）。
 *
 * 三条约束：
 *  - **原生摘要可用时不做任何文档提取**（白付 pdfjs，且原生摘要本来就不来自这批消息）；
 *  - 文档正文**不进 fitter**：它作为摘要正文的独立附录拼接，永不参与整轮省略/尾部
 *    截断（否则最早一轮的 PDF 会随该轮被省略而再次丢失）。附录自身有 4k/份、8k
 *    合计的预算，超出由提取器写明截断/未提取，绝不静默；
 *  - 只改压缩前那一段。压缩后的增量原样交给各通道（协议级原生文件块仍然有效；
 *    压缩前文档以文本附录交付，不再保留原生文件块 —— 摘要只承载正文，不重复承载文件）。
 *
 * `withDocuments=false` 是给**协议级延迟注入**的：切引擎那一刻的切片只用于估算，
 * 真正注入会在运行时从原始历史重新解析；此时不解析文档，避免同一份 PDF 付两遍。
 */

export async function resolveCompactedHistory(
  meta: Pick<SessionMeta, 'id' | 'engine' | 'engineSessionId' | 'cwd' | 'parentId'>,
  history: UnifiedMessage[],
  lookupSession?: SessionMetaLookup,
  request?: ResolveCompactedHistoryRequest,
): Promise<CompactedHistoryResult> {
  if (request?.withDocuments === false) return resolveCompactedHistorySync(meta, history, lookupSession);
  const cutIdx = lastCompletedCompactionIndex(history);
  if (cutIdx <= 0) return resolveCompactedHistorySync(meta, history, lookupSession);
  // 原生摘要优先：命中即走同步解析（不做文档提取，也不读 preHistory 的附件）。
  // 这一次读取的结果同时交给同步核心，避免同一份原生转录被扫两遍。
  const nativeHit = findSummaryAcrossAncestors(meta, lookupSession) ?? null;
  if (nativeHit?.summary) return resolveCompactedHistorySync(meta, history, lookupSession, { nativeHit });
  const preHistory = history.slice(0, cutIdx);
  // **收集模式**：只拿文档附录，不改写 preHistory 消息 —— 改在最早一轮 user 上会跟着
  // 该轮一起被 fitter 省略，正是要根除的丢失形态。
  const prepared = await prepareHandoverDocuments(preHistory, new Set(), {
    maxCharsPerDocument: DIGEST_DOCUMENT_MAX_CHARS,
    maxTotalChars: DIGEST_DOCUMENTS_TOTAL_CHARS,
    collectDocumentText: true,
  });
  if (!prepared.documentText) return resolveCompactedHistorySync(meta, history, lookupSession, { nativeHit });
  log.info('documents', 'pre-compaction digest documents prepared', {
    sessionId: meta.id,
    engine: meta.engine,
    extracted: prepared.extracted,
    failed: prepared.failed,
    skipped: prepared.skipped,
    documentChars: prepared.documentChars,
    perDocumentMax: DIGEST_DOCUMENT_MAX_CHARS,
    totalMax: DIGEST_DOCUMENTS_TOTAL_CHARS,
  });
  return resolveCompactedHistorySync(meta, history, lookupSession, {
    nativeHit,
    preCompactionDocuments: prepared.documentText,
  });
}

/**
 * 把「压缩摘要」这一轮从待 budget 的历史里拆出来。
 *
 * 摘要由 `resolveCompactedHistory` 生成，id 前缀固定 `compact-summary-`；它后面可能
 * 跟一条助手确认（同属该摘要轮）。摘要轮是压缩前历史的**唯一**载体，绝不能被
 * `serializeHistoryFitted` 的整轮省略/尾部截断带走。
 */
function splitLeadingCompactionSummary(
  messages: ReadonlyArray<UnifiedMessage>,
): { pinned: UnifiedMessage[]; rest: UnifiedMessage[] } | undefined {
  const first = messages[0];
  if (!first || first.kind !== 'user' || !first.id.startsWith(SUMMARY_ID_PREFIX)) return undefined;
  let end = 1;
  while (end < messages.length && messages[end]!.kind !== 'user') end++;
  return { pinned: messages.slice(0, end), rest: messages.slice(end) };
}

/**
 * 交付用种子序列化：**压缩摘要轮不参与预算裁剪**，其余历史按剩余预算正常 fit。
 *
 * 为什么不能只靠 `serializeHistoryFitted`：40k 地板下摘要（≤40k）+ 任意增量轮必然
 * 超预算，fitter 会从最早的轮次开始整轮省略 —— 摘要正好是第一轮，于是「压缩后的
 * fork/重播把整段压缩前历史丢掉」（2026-10-30 审核实证：summary 40k + 8 轮增量 →
 * droppedTurns=1、PDF 附录消失）。摘要轮必须先钉住，再拿剩余预算装增量。
 *
 * 没有摘要轮（未压缩 / 全量档 / 原生摘要不是本地摘要轮）时逐字退化为
 * `serializeHistoryFitted`，行为不变。
 */
export function serializeHandoverHistory(
  messages: UnifiedMessage[],
  imageDescs: ReadonlyMap<string, HistoryImageOutcome> | undefined,
  budgetChars: number,
): SeedStats {
  const split = splitLeadingCompactionSummary(messages);
  if (!split) return serializeHistoryFitted(messages, imageDescs, budgetChars);
  const pinned = serializeHistoryWithStats(split.pinned, imageDescs, { budget: 'full' });
  const restBudget = Math.max(1, budgetChars - pinned.text.length);
  const rest: SeedStats = split.rest.length
    ? serializeHistoryFitted(split.rest, imageDescs, restBudget)
    : { text: '', turns: 0, droppedTurns: 0, truncated: false, keptToolOutputs: 0, droppedToolOutputs: 0, keptSubagentOutputs: 0 };
  return {
    text: [pinned.text, rest.text].filter(Boolean).join('\n\n'),
    turns: pinned.turns + rest.turns,
    droppedTurns: rest.droppedTurns,
    truncated: rest.truncated,
    keptToolOutputs: pinned.keptToolOutputs + rest.keptToolOutputs,
    droppedToolOutputs: pinned.droppedToolOutputs + rest.droppedToolOutputs,
    keptSubagentOutputs: pinned.keptSubagentOutputs + rest.keptSubagentOutputs,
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

  // 预检保持同步（契约 469）：这里刻意用**不含文档正文**的同步切片，量到的是文本
  // 种子字符数的下界；真实交接生成种子后还有一次「按实际长度补判」。
  const resolved = resolveCompactedHistorySync(srcMeta, history, lookupSession);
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
