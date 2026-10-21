/**
 * OMP 子代理转录解析与安全读文件（主进程唯一实现）。
 *
 * ## 数据源
 * OMP 的子代理跑在独立会话里，转写是标准 session JSONL：`{type:"message", timestamp,
 * message:{role,content,...}}`。assistant 的 content 块是 `text` / `thinking` / `toolCall`；
 * 工具结果是独立的 `role:"toolResult"` 消息。与增量采集（`OmpRpcSubagentUsage`）同一格式，
 * 但这里面向「按需回看完整历史」，不设 2000 条 live 环形窗口。
 *
 * ## 有界
 * 首次读取只取文件尾部 `OMP_SUBAGENT_TRANSCRIPT_MAX_BYTES`；增量读取从调用方给的
 * `fromByte` 续读。条目超过 `OMP_SUBAGENT_TRANSCRIPT_MAX_ENTRIES` 时保留尾部并置
 * `tooLarge`。`nextSeq` 是**累计解析条目数**（不是保留数组长度）——缓存修剪后新条目
 * 的 seq 仍不会与保留条目撞号。
 *
 * ## 安全
 * `sessionFile` 是引擎下发的绝对路径，不能自证。只允许读取父会话文件所在目录或其
 * artifacts 目录（父会话文件去掉 `.jsonl` 后缀）内的 regular `.jsonl` 文件；realpath
 * 后做平台感知的前缀校验（Windows 大小写不敏感）。锚不可得时直接 unavailable，不读文件。
 */
import { realpath } from 'node:fs/promises';
import * as path from 'node:path';

import { ompToolKind, ompToolTarget } from '@shared/ompTool';
import type { SubagentTranscriptEntry, WorkflowAgentTranscript } from '@shared/types';

import { readRange, statSafe } from '../ompShared/subagentUsage';

/** 首次读取的尾部字节窗口。 */
export const OMP_SUBAGENT_TRANSCRIPT_MAX_BYTES = 4 * 1024 * 1024;
/** 单次返回的条目上限（超出保留尾部并标 tooLarge）。 */
export const OMP_SUBAGENT_TRANSCRIPT_MAX_ENTRIES = 20_000;

export interface OmpSubagentTranscriptParse {
  taskPrompt?: string;
  entries: SubagentTranscriptEntry[];
  /** 累计解析条目数（下一次增量读取的 seqBase）。 */
  nextSeq: number;
  /** 是否因条目上限丢弃了头部。 */
  truncated: boolean;
}

export interface OmpSubagentTranscriptReadOptions {
  /** 父会话文件绝对路径（`meta.engineSessionId`），安全锚。 */
  parentSessionFile?: string;
  /** 工具展示目标清洗用（shell 命令剥包装）。 */
  cwd?: string;
  /** 增量读取起点（绝对文件偏移）。 */
  fromByte?: number;
  /** 本次解析的 seq 起始偏移。 */
  seqBase?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return String(value);
  }
}

/** 消息正文：string 或 text block 数组（图片块忽略）。 */
function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function timestampOf(entry: Record<string, unknown>, message: Record<string, unknown>): number {
  const iso = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : Number.NaN;
  if (Number.isFinite(iso)) return iso;
  const ms = typeof message.timestamp === 'number' ? message.timestamp : Number.NaN;
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * 把 OMP session entries 解析成子代理转录条目。纯函数、无 IO。
 *
 * `seqBase` 是**累计已解析条目数**：增量读取时调用方必须传上次返回的 `nextSeq`，
 * 不能用保留数组长度（尾部修剪后会导致 seq 与保留条目撞号）。
 */
export function parseOmpSubagentEntries(
  rawEntries: readonly unknown[],
  opts: { cwd?: string; seqBase?: number } = {},
): OmpSubagentTranscriptParse {
  const out: SubagentTranscriptEntry[] = [];
  let seq = Math.max(0, Math.trunc(opts.seqBase ?? 0));
  let taskPrompt: string | undefined;

  for (const raw of rawEntries) {
    if (!isRecord(raw) || raw.type !== 'message') continue;
    const message = isRecord(raw.message) ? raw.message : undefined;
    if (!message) continue;
    const role = typeof message.role === 'string' ? message.role : '';
    const ts = timestampOf(raw, message);

    if (role === 'user') {
      // 首条 user 文本 = 派发任务书；转录视图会把它作为流首 user 气泡单独注入，
      // 因此这里不再产出 user 条目（避免同一任务书出现两次）。
      if (taskPrompt === undefined) {
        const text = messageText(message.content);
        if (text.trim()) taskPrompt = text;
      }
      continue;
    }

    if (role === 'assistant') {
      const blocks = Array.isArray(message.content) ? message.content : [];
      for (const block of blocks) {
        if (!isRecord(block)) continue;
        if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          out.push({ seq: seq++, kind: 'text', text: block.text, ts });
        } else if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) {
          out.push({ seq: seq++, kind: 'think', text: block.thinking, ts });
        } else if (block.type === 'toolCall' && typeof block.id === 'string' && typeof block.name === 'string') {
          const args = isRecord(block.arguments) ? block.arguments : undefined;
          const target = ompToolTarget(block.name, args, opts.cwd);
          const toolKind = ompToolKind(block.name);
          out.push({
            seq: seq++,
            kind: 'tool_call',
            text: target ?? block.name,
            toolName: block.name,
            ...(toolKind !== undefined ? { toolKind } : {}),
            input: safeJson(block.arguments),
            toolCallId: block.id,
            ts,
          });
        }
      }
      continue;
    }

    if (role === 'toolResult') {
      const toolCallId = str(message.toolCallId);
      const output = messageText(message.content);
      out.push({
        seq: seq++,
        kind: 'tool_result',
        ...(toolCallId !== undefined ? { toolCallId } : {}),
        ...(output ? { output } : {}),
        ok: message.isError !== true,
        ts,
      });
    }
  }

  let truncated = false;
  let retained = out;
  if (out.length > OMP_SUBAGENT_TRANSCRIPT_MAX_ENTRIES) {
    truncated = true;
    retained = out.slice(out.length - OMP_SUBAGENT_TRANSCRIPT_MAX_ENTRIES);
  }
  return {
    ...(taskPrompt !== undefined ? { taskPrompt } : {}),
    entries: retained,
    nextSeq: seq,
    truncated,
  };
}

/** 平台感知的「candidate 是否位于 root 内」判定（纯函数，供单测）。 */
export function isPathWithin(root: string, candidate: string): boolean {
  const win = process.platform === 'win32';
  const rootResolved = path.resolve(root);
  const candidateResolved = path.resolve(candidate);
  const rootCmp = win ? rootResolved.toLowerCase() : rootResolved;
  const candidateCmp = win ? candidateResolved.toLowerCase() : candidateResolved;
  const rel = path.relative(rootCmp, candidateCmp);
  if (rel === '') return true;
  if (path.isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith(`..${path.sep}`);
}

/**
 * 解析并校验转写路径。返回 realpath；任何一步失败返回 undefined（调用方降级为
 * unavailable，绝不读锚外文件）。
 */
export async function resolveOmpSubagentTranscriptPath(
  sessionFile: string,
  parentSessionFile: string | undefined,
): Promise<string | undefined> {
  if (!parentSessionFile || !path.isAbsolute(sessionFile)) return undefined;
  if (!sessionFile.toLowerCase().endsWith('.jsonl')) return undefined;
  const realCandidate = await realpath(sessionFile).catch(() => undefined);
  if (!realCandidate) return undefined;
  const roots = [path.dirname(parentSessionFile), parentSessionFile.replace(/\.jsonl$/i, '')];
  for (const root of roots) {
    const realRoot = await realpath(root).catch(() => undefined);
    if (realRoot && isPathWithin(realRoot, realCandidate)) return realCandidate;
  }
  return undefined;
}

/**
 * 直接读子代理转写文件（增量、有界）。任何失败都降级为带标记的结果，绝不抛。
 *
 * `nextByte` 是**绝对文件偏移**（窗口起点 + 已消费完整行字节），调用方下次原样传回
 * `fromByte` 即可续读。`reset:true` = 文件被重写（压缩）导致 `fromByte > size`，
 * 调用方必须清空累计后从头重读。
 */
export async function readOmpSubagentTranscriptFile(
  sessionFile: string,
  opts: OmpSubagentTranscriptReadOptions = {},
): Promise<WorkflowAgentTranscript> {
  const resolved = await resolveOmpSubagentTranscriptPath(sessionFile, opts.parentSessionFile);
  if (!resolved) return { entries: [], unavailable: true, source: 'file' };
  const stat = statSafe(resolved);
  if (!stat) return { entries: [], missing: true, source: 'file' };

  const requested = Math.max(0, Math.trunc(opts.fromByte ?? 0));
  const reset = requested > stat.size;
  // 首次读取取尾部窗口；增量读取从 fromByte 续读，但单次仍受 4MB 窗口约束。
  const start = reset
    ? Math.max(0, stat.size - OMP_SUBAGENT_TRANSCRIPT_MAX_BYTES)
    : Math.max(0, Math.min(requested, stat.size));
  const tailStart = Math.max(start, stat.size - OMP_SUBAGENT_TRANSCRIPT_MAX_BYTES);
  const readStart = reset ? start : Math.max(start, tailStart);
  const chunk = readRange(resolved, readStart, stat.size);
  if (!chunk) return { entries: [], unavailable: true, source: 'file' };

  let text = chunk.text;
  // 只有「窗口起点落在行中段」时才丢首行：首次读尾部窗口（requested=0 且 readStart>0）、
  // 增量跨度超过 4MB 被截到尾部、或 reset 后只读尾部。增量从 nextByte（行边界）续读时
  // 绝不能丢首行 —— 那会把本次唯一的新行整条扔掉。
  const dropPartialFirstLine =
    readStart > 0 && (requested === 0 || reset || readStart > requested);
  if (dropPartialFirstLine) {
    const nl = text.indexOf('\n');
    if (nl < 0) {
      return {
        entries: [],
        tooLarge: true,
        nextByte: readStart,
        ...(reset ? { reset: true } : {}),
        source: 'file',
      };
    }
    text = text.slice(nl + 1);
  }
  // 只消费完整行；末尾半行留给下次。
  const lastNl = text.lastIndexOf('\n');
  // 丢弃了头部（首次读尾部窗口 / 增量跨度超过 4MB / reset 后只读尾部）→ tooLarge。
  // 注意：增量零推进（fromByte === size）或只有半行时，readStart 虽然 > 0，但**没有**
  // 丢任何内容 —— 绝不能误报 tooLarge（否则运行中的大窗会一直挂着假的截断提示）。
  const droppedHead = readStart > requested || (reset && readStart > 0);
  if (lastNl < 0) {
    return {
      entries: [],
      ...(droppedHead ? { tooLarge: true } : {}),
      nextByte: readStart,
      ...(reset ? { reset: true } : {}),
      source: 'file',
    };
  }
  const complete = text.slice(0, lastNl + 1);
  const nextByte = readStart + Buffer.byteLength(complete, 'utf8');

  const parsed = parseOmpSubagentEntries(parseJsonLines(complete), {
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    ...(opts.seqBase !== undefined ? { seqBase: opts.seqBase } : {}),
  });
  return {
    entries: parsed.entries,
    ...(parsed.taskPrompt !== undefined ? { taskPrompt: parsed.taskPrompt } : {}),
    nextByte,
    nextSeq: parsed.nextSeq,
    ...(reset ? { reset: true } : {}),
    ...(parsed.truncated || droppedHead ? { tooLarge: true } : {}),
    source: 'file',
  };
}

/** JSONL 文本 → 已解析对象数组（坏行静默跳过；调用方已裁到完整行）。 */
function parseJsonLines(text: string): unknown[] {
  const out: unknown[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed) as unknown);
    } catch {
      // 运行中半行/坏行：跳过这一行，不连累整份读取。
    }
  }
  return out;
}
