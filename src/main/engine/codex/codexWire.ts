/**
 * Codex app-server v2 protocol constants, shared state shapes, and pure wire/rollout helpers.
 */

import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { accessSync, constants as fsConstants } from 'node:fs';
import { open } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';

import type { PermissionMode, PlanEntry, ToolCallStatus, UsageInfo } from '@shared/types';
import { ensureZstdReady, zstdBackend, zstdDecompressFrame } from '../codec/zstdFrames';
import type { SubagentStream } from '../subagentStream';
import { breakdownOf, diffBreakdown, usageFromBreakdown, type UsageBreakdown } from '../turnUsage';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import { errorMessage } from './rpc';

export type CodexJson = Record<string, unknown>;

export const INIT_TIMEOUT_MS = 30_000;

/** 进度行计算窗口（从正文缓冲末尾取最近 8KB 扫描最后一行，避免 O(n²) 扫描全文）。 */
export const SUBAGENT_PROGRESS_LINE_TAIL = 8 * 1024;

/** 已知且刻意不渲染的通知 — 不进兼容审计。 */
export const KNOWN_IGNORED_NOTIFICATIONS = new Set([
  'thread/started',
  'mcpServer/startupStatus/updated',
  'thread/status/changed',
  'account/rateLimits/updated',
  'remoteControl/status/changed',
  'item/reasoning/summaryPartAdded',
  'item/commandExecution/terminalInteraction',
  'skills/changed',
  'thread/readState/changed',
  'thread/closed',
  'thread/queue/changed',
]);

/** 已知且刻意不渲染的 item 类型（由 delta 通知覆盖 / 无展示面）。 */
export const KNOWN_IGNORED_ITEMS = new Set([
  'userMessage',
  'agentMessage',
  'reasoning',
  'imageView',
  'hookPrompt',
  'sleep',
  'functionCallOutput',
  'dynamicToolCall',
  'enteredReviewMode',
  'exitedReviewMode',
]);

/** 本程序打开 `-c features.default_mode_request_user_input=true` 时 codex 的例行提示。 */
export const UNDER_DEV_FEATURES_RE = /under-development features enabled/i;

/** 引擎告警去重表上限（同一会话每条只报一次）。 */
export const SURFACED_WARNING_MAX = 32;

/** `thread/settings/update` 的超时（用户切模型交互动作，不挂 30s 握手超时）。 */
export const SETTINGS_TIMEOUT_MS = 5_000;

/** 0.165 起 model 不存在 = 终态（codex-rs #56445）。 */
export const MODEL_NOT_FOUND_ERROR_INFO = 'modelNotFound';

/** v1 专有协作工具。 */
export const V1_ONLY_COLLAB_TOOLS = new Set(['send_input', 'resume_agent', 'close_agent']);
/** v2 专有协作工具。 */
export const V2_ONLY_COLLAB_TOOLS = new Set(['send_message', 'followup_task', 'list_agents', 'interrupt_agent']);

/** codex 默认角色哨兵（caller 未指定 agent_type 时填此值，不渲染为徽标）。 */
export const DEFAULT_AGENT_ROLE = 'default';

/** 子代理 rollout 取证的单次读取字节上限（4 MiB）。 */
export const SUBAGENT_ROLLOUT_READ_MAX_BYTES = 4 * 1024 * 1024;
/** 单次 read 分片大小。 */
export const SUBAGENT_ROLLOUT_CHUNK_BYTES = 256 * 1024;
/** 压缩 rollout（`.jsonl.zst`）读取压缩字节上限。 */
export const SUBAGENT_ROLLOUT_ZSTD_MAX_BYTES = 4 * 1024 * 1024;

/** codex ≥0.163 的不完整响应终态错误文案（codex-rs #53451）。 */
export const INCOMPLETE_RESPONSE_RE = /incomplete response returned/i;

/** `thread/list` 元数据拉取超时（非关键路径）。 */
export const SUBAGENT_META_TIMEOUT_MS = 8000;
export const SUBAGENT_META_PAGE_SIZE = 50;
export const SUBAGENT_META_MAX_PAGES = 4;

/** codex multi-agent v2 子代理线程 → 任务卡视图状态。 */
export interface SubagentCard {
  toolCallId: string;
  localTurnId: number;
  path: string;
  textBuf: string;
  thinkBuf: string;
  codexTurnId?: string;
  usageBaseline?: UsageBreakdown;
  usageAccum?: UsageBreakdown;
  apiCalls: number;
  configuredModel?: string;
  driftNoted?: boolean;
  taskPromptFrozen?: boolean;
  model?: string;
  modelSource?: 'engine' | 'inherited' | 'configured';
  role?: string;
  taskPromptSent?: boolean;
  taskPromptAuthoritative?: boolean;
  stream: SubagentStream;
}

/** 一帧已解析的引擎入站消息（app-server JSON-RPC）。 */
export interface CodexInboundFrame {
  method: string;
  params?: Record<string, unknown>;
  id?: number | string;
}

export interface CodexAdapterOptions {
  cwd: string;
  modelId?: string;
  permissionMode?: PermissionMode;
  planMode?: boolean;
  resumeThreadId?: string;
  forkFromThreadId?: string;
  forkFromLastTurnId?: string;
  quietResumeFallback?: boolean;
  turnTimeoutMin?: number;
  unattended?: boolean;
  cliEntry?: string;
  configOverrideArgs?: string[];
  extraWritableRoots?: string[];
  availableModels?: string[];
  modelInputModalities?: string[];
  subagentRoleModels?: Record<string, string>;
  createProcess?: (options: {
    command: string;
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    shell: boolean;
  }) => ChildProcessWithoutNullStreams;
}

export interface PendingApproval {
  resolve: (decision: string) => void;
}

export interface PendingQuestion {
  questionId: string;
  question: string;
  header?: string;
  options: Array<{ label: string; description?: string }>;
}

export interface PendingQuestionFlow {
  resolve: (result: unknown) => void;
  questions: PendingQuestion[];
  answers: Record<string, { answers: string[] }>;
  uiId: string;
  turnId: number;
}

/** 引擎错误对象 → 语言无关错误码（`codexErrorInfo` 原文）。 */
export function codexErrorCode(err: CodexJson | undefined): string | undefined {
  const info = err?.codexErrorInfo;
  return typeof info === 'string' && info ? info : undefined;
}

/** thread 级 token 快照（`total` / `last`）→ 归一三元组。 */
export function toBreakdown(raw: CodexJson | undefined): UsageBreakdown | undefined {
  if (!raw) return undefined;
  return {
    inputTokens: Number(raw.inputTokens ?? 0),
    cachedInputTokens: Number(raw.cachedInputTokens ?? 0),
    outputTokens: Number(raw.outputTokens ?? 0),
  };
}

export function mapItemStatus(s: string): ToolCallStatus {
  switch (s) {
    case 'inProgress':
      return 'in_progress';
    case 'completed':
      return 'completed';
    case 'failed':
    case 'declined':
      return 'failed';
    default:
      return 'pending';
  }
}

/** 缓冲区末尾的最后一行非空文本（子代理卡进度行）。 */
export function lastLine(buf: string): string {
  const lines = buf.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (line) return line;
  }
  return '';
}

/** 子线程 user 消息 → 纯文本（未知形态返回空串，宁缺勿造）。 */
export function codexUserMessageText(item: CodexJson): string {
  const parts: string[] = [];
  const push = (v: unknown): void => {
    if (typeof v === 'string' && v.trim()) parts.push(v);
  };
  push(item.text);
  if (typeof item.content === 'string') push(item.content);
  const content = item.content;
  if (Array.isArray(content)) {
    for (const block of content as CodexJson[]) {
      if (!block) continue;
      push(block.text);
    }
  }
  const fragments = item.fragments;
  if (Array.isArray(fragments)) {
    for (const f of fragments as CodexJson[]) {
      if (!f) continue;
      push(f.text);
    }
  }
  return parts.join('\n').trim();
}

/** 代理路径 → 显示名（/root/audit_xxx → audit_xxx；空路径给通用名）。 */
export function agentDisplayName(path: string): string {
  return path.split('/').filter(Boolean).pop() ?? (path || L('子代理', 'subagent'));
}

/** 读 rollout 的行前缀（流式分片，命中可认领 NEW_TASK 行即提前停止）。 */
export async function readRolloutHead(path: string): Promise<string | undefined> {
  const handle = await open(path, 'r');
  try {
    const decoder = new StringDecoder('utf8');
    const lines: string[] = [];
    let carry = '';
    let total = 0;
    const buf = Buffer.allocUnsafe(SUBAGENT_ROLLOUT_CHUNK_BYTES);
    while (total < SUBAGENT_ROLLOUT_READ_MAX_BYTES) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, total);
      if (bytesRead <= 0) break;
      total += bytesRead;
      const chunk = carry + decoder.write(buf.subarray(0, bytesRead));
      const lastNl = chunk.lastIndexOf('\n');
      if (lastNl < 0) {
        carry = chunk;
        continue;
      }
      const head = chunk.slice(0, lastNl + 1);
      carry = chunk.slice(lastNl + 1);
      lines.push(head);
      if (hasClaimableNewTask(head)) break;
    }
    if (carry) lines.push(carry);
    if (!lines.length) return undefined;
    return lines.join('');
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** 读 rollout 文本（plain 流式 / `.jsonl.zst` 解压两条路）。 */
export async function readRolloutText(path: string): Promise<string | undefined> {
  if (path.toLowerCase().endsWith('.zst')) return readRolloutZstd(path);
  try {
    return await readRolloutHead(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') throw err;
    return readRolloutZstd(`${path}.zst`).catch(() => undefined);
  }
}

/** 读压缩 rollout（`.jsonl.zst`）并解压为文本。 */
export async function readRolloutZstd(path: string): Promise<string | undefined> {
  if (zstdBackend() === 'none') {
    log.debug('engine.codex', 'compressed rollout read skipped (no zstd backend)', { path });
    return undefined;
  }
  const ready = await ensureZstdReady().then(
    () => true,
    (err) => {
      log.debug('engine.codex', 'zstd backend not ready for compressed rollout read', {
        path,
        reason: errorMessage(err),
      });
      return false;
    },
  );
  if (!ready) return undefined;
  const handle = await open(path, 'r');
  try {
    const { size } = await handle.stat();
    if (size > SUBAGENT_ROLLOUT_ZSTD_MAX_BYTES) {
      log.debug('engine.codex', 'compressed rollout over read cap (degraded)', { path, size });
      return undefined;
    }
    const buf = await handle.readFile();
    const plain = zstdDecompressFrame(buf);
    return plain.toString('utf8', 0, Math.min(plain.length, SUBAGENT_ROLLOUT_READ_MAX_BYTES));
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** 该段文本里是否已出现可被认领的 NEW_TASK 行（早退判据与 extractSubagentTaskPrompt 同源）。 */
export function hasClaimableNewTask(text: string): boolean {
  if (!text.includes('"response_item"') || !text.includes('"agent_message"')) return false;
  for (const line of text.split('\n')) {
    if (!line || line.charCodeAt(0) !== 0x7b) continue;
    if (!line.includes('Message Type: NEW_TASK')) continue;
    let rec: unknown;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isAgentMessageRecord(rec)) continue;
    return true;
  }
  return false;
}

/** `response_item` + `payload.type === 'agent_message'` 的结构判定。 */
export function isAgentMessageRecord(rec: unknown): boolean {
  if (!rec || typeof rec !== 'object') return false;
  const r = rec as { type?: unknown; payload?: unknown };
  if (r.type !== 'response_item') return false;
  const p = r.payload as { type?: unknown; content?: unknown } | undefined;
  if (!p || p.type !== 'agent_message') return false;
  const blocks = Array.isArray(p.content) ? p.content : undefined;
  if (!blocks) return typeof p.content === 'string';
  return blocks.some((b) => {
    const t = (b as { text?: unknown } | undefined)?.text;
    return typeof t === 'string' && /^\s*Message Type:\s*NEW_TASK\b/.test(t);
  });
}

/** 图片附件只有在路径可读时才走 localImage（不可读降级为路径注记，契约 465）。 */
export function isReadableFile(path: string): boolean {
  try {
    accessSync(path, fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/** 装配 prompt / steer 的输入块（图片白名单 + 可读检查 + 空文本过滤）。 */
export function buildPromptInput(text: string, attachments?: string[]): CodexJson[] {
  const input: CodexJson[] = [];
  if (text.trim()) input.push({ type: 'text', text });
  for (const path of attachments ?? []) {
    if (/\.(png|jpe?g|gif|webp)$/i.test(path) && isReadableFile(path)) {
      input.push({ type: 'localImage', path });
    } else {
      input.push({ type: 'text', text: `[附件] ${path}` });
    }
  }
  return input;
}

export function classifyError(err: unknown): 'client' | 'engine' | 'provider' {
  const msg = errorMessage(err).toLowerCase();
  if (msg.includes('auth') || msg.includes('401')) return 'provider';
  if (msg.includes('timeout') || msg.includes('spawn')) return 'client';
  return 'engine';
}

export function buildPlanEntries(raw: unknown): PlanEntry[] {
  const list = Array.isArray(raw) ? raw : [];
  const entries: PlanEntry[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const p = item as CodexJson;
    const rawStatus = p.status;
    const status: PlanEntry['status'] =
      rawStatus === 'completed' || rawStatus === 'in_progress' || rawStatus === 'pending'
        ? rawStatus
        : rawStatus === 'inProgress'
          ? 'in_progress'
          : 'pending';
    entries.push({ content: String(p.step ?? ''), status });
  }
  return entries;
}

/** 由 `total` 差值与引擎单次快照（`last`）构造结算行。 */
export function settleUsageFromSnapshots(
  latestTotalUsage: UsageBreakdown | undefined,
  lastTurnUsage: UsageInfo | undefined,
  baseline: UsageBreakdown | undefined,
  apiCalls: number,
): UsageInfo | undefined {
  const extras = {
    apiCalls: apiCalls || undefined,
    contextUsed: lastTurnUsage?.contextUsed,
    contextMax: lastTurnUsage?.contextMax,
  };
  if (latestTotalUsage && baseline) {
    return usageFromBreakdown(diffBreakdown(latestTotalUsage, baseline), extras);
  }
  if (!lastTurnUsage) return undefined;
  return usageFromBreakdown(
    breakdownOf(lastTurnUsage.inputTokens ?? 0, lastTurnUsage.cachedInputTokens ?? 0, lastTurnUsage.outputTokens ?? 0),
    extras,
  );
}

/** 压缩中的回合账守卫（BP-ENG-008）：压缩后真值未到则保留压缩前水位。 */
export function applyCompactContextGuard(
  usage: UsageInfo | undefined,
  compactBeforeUsed: number | undefined,
): UsageInfo | undefined {
  if (compactBeforeUsed == null) return usage;
  return { ...(usage ?? {}), contextUsed: compactBeforeUsed };
}
