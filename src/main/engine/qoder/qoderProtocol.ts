/**
 * qoderProtocol — Qoder CLI 的 ACP（Agent Client Protocol）线网归一。
 *
 * 本文件只做**纯函数**：帧形状归一、工具词表映射、用量/计划/命令投影。
 * 不认识进程、不持有状态（状态机在 `QoderAdapter`，传输在 `QoderTransport`）。
 *
 * 协议事实来源（2026-11-04 实测）：
 *   · `qodercli --acp` 的 `initialize` 响应：
 *     `protocolVersion=1`、`agentInfo={name:'qoder-cli',version:'1.1.82'}`、
 *     `agentCapabilities.loadSession=true`、
 *     `sessionCapabilities={fork,list,resume,close,delete,additionalDirectories}`、
 *     `promptCapabilities={image,embeddedContext}`、`mcpCapabilities={http,sse}`；
 *   · 未登录时 `session/new` 返回 JSON-RPC error `-32000 Authentication required`；
 *   · 官方文档 <https://docs.qoder.com/cli/acp>：`qoder --acp` 起 ACP server，
 *     登录态与 CLI 共用（`qoder login`），也可用 `QODER_PERSONAL_ACCESS_TOKEN`。
 *
 * 为什么走 ACP 而不是 stream-json：ACP 是 Qoder 官方文档给出的集成面，且
 * `session/new` 自带 models/modes/configOptions、`PromptResponse.usage` 自带
 * 回合用量、`session/update` 自带工具/计划/命令/用量帧 —— 不需要自建 Claude
 * 协议壳，也不与 `ClaudeAdapter` 的 6800 行实现重复。
 */

import { pathToFileURL } from 'node:url';

import type {
  PermissionOptionView,
  PlanEntry,
  SlashCommandInfo,
  ToolCallStatus,
  UsageInfo,
} from '@shared/types';
import { captureTaskPrompt } from '@shared/subagentTranscript';

import { bucketsToBreakdown, usageFromBreakdown } from '../turnUsage';

// ---------------------------------------------------------------- JSON-RPC

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number | string;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export type JsonRpcResponse =
  | { jsonrpc: '2.0'; id: number | string; result?: unknown; error?: JsonRpcError }
  | { jsonrpc: '2.0'; id: null; result?: unknown; error?: JsonRpcError };

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

export function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

export function isResponse(m: JsonRpcMessage): m is JsonRpcResponse {
  return 'id' in m && !('method' in m);
}

export function isRequest(m: JsonRpcMessage): m is JsonRpcRequest {
  return 'method' in m && 'id' in m;
}

export function isNotification(m: JsonRpcMessage): m is JsonRpcNotification {
  return 'method' in m && !('id' in m);
}

// ---------------------------------------------------------------- 内容块

export type AcpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'resource_link'; uri: string; name?: string; mimeType?: string; size?: number }
  | { type: 'resource'; resource: { uri: string; mimeType?: string; text?: string; blob?: string } }
  | { type: string; [k: string]: unknown };

/** 从 ACP 内容块取可显示文本；非文本块返回 undefined（不伪造正文）。 */
export function contentText(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (!isRecord(content)) return undefined;
  if (content.type === 'text') return str(content.text);
  if (content.type === 'resource' && isRecord(content.resource)) {
    return str(content.resource.text);
  }
  return undefined;
}

/** 把用户文本 + 附件路径转成 ACP prompt 内容块。图片走 image（base64），
 *  其余附件走 resource_link（ACP 基线能力；模型能否读由引擎决定）。 */
export function promptBlocks(
  text: string,
  images: ReadonlyArray<{ data: string; mimeType: string }>,
  attachments: ReadonlyArray<{ path: string; name: string }>,
): AcpContentBlock[] {
  const blocks: AcpContentBlock[] = [];
  if (text) blocks.push({ type: 'text', text });
  for (const img of images) blocks.push({ type: 'image', data: img.data, mimeType: img.mimeType });
  for (const a of attachments) {
    blocks.push({ type: 'resource_link', uri: pathToFileURL(a.path).href, name: a.name });
  }
  return blocks;
}

// ---------------------------------------------------------------- 工具卡

/** ACP ToolKind → 本端 toolKind（渲染层按后者选图标/卡型）。
 *  只做词表映射；未知值落 `other`（不猜成 execute）。
 *
 *  **Qoder 1.1.82 实测**：Read / Edit / Search 的 ACP `kind` 恒为 `other`，
 *  真正的工具类型只在 `name` 前缀里（`Read <path>` / `Edit <path>` /
 *  `Search <pattern>`）。只认 `kind` 会让编辑卡退化成活动组里的普通行
 *  （diff 明明在 `content` 里却不渲染，2026-11-04 用户报障）。故 `kind`
 *  落 `other` 时再按 `name` 词表兜底；仍未知则保持 `other`。 */
export function toolKind(kind: unknown, name?: string): string {
  const mapped = kindToolKind(kind);
  if (mapped !== 'other') return mapped;
  return toolKindFromName(name);
}

function kindToolKind(kind: unknown): string {
  switch (kind) {
    case 'read':
      return 'read';
    case 'edit':
      return 'edit';
    case 'delete':
      return 'edit';
    case 'move':
      return 'edit';
    case 'search':
      return 'read';
    case 'execute':
      return 'execute';
    case 'think':
      return 'think';
    case 'fetch':
      return 'read';
    case 'switch_mode':
      return 'other';
    default:
      return 'other';
  }
}

/** `name` 形如 `"Edit /path"` / `"Read /path"` / `"Search pattern"`。
 *  映射口径与上面的 `kindToolKind` 保持一致：search/fetch 归 read（ACP 词表
 *  里它们本就是读类），write/delete/move 归 edit（渲染层只认 `edit` 卡型）。 */
function toolKindFromName(name: string | undefined): string {
  const head = (name ?? '').trim().split(/\s+/, 1)[0]?.toLowerCase();
  switch (head) {
    case 'read':
      return 'read';
    case 'edit':
    case 'write':
    case 'patch':
    case 'modify':
    case 'notebookedit':
    case 'delete':
    case 'move':
      return 'edit';
    case 'search':
    case 'grep':
    case 'glob':
    case 'find':
    case 'fetch':
    case 'webfetch':
      return 'read';
    case 'bash':
    case 'shell':
    case 'execute':
    case 'run':
      return 'execute';
    case 'think':
      return 'think';
    default:
      return 'other';
  }
}

/** ACP ToolCallStatus → 本端 ToolCallStatus（缺省 undefined = 本帧不改状态）。 */
export function toolStatus(status: unknown): ToolCallStatus | undefined {
  switch (status) {
    case 'pending':
      return 'pending';
    case 'in_progress':
      return 'in_progress';
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    default:
      return undefined;
  }
}

export function toolLocations(update: Record<string, unknown>): string[] | undefined {
  const locs = update.locations;
  if (!Array.isArray(locs)) return undefined;
  const out = locs
    .map((l) => (isRecord(l) ? str(l.path) : undefined))
    .filter((p): p is string => !!p);
  return out.length ? out : undefined;
}

/** 工具入参里的「标题主体」——只做显示层的短标签，不参与状态判定。 */
export function toolSubject(title: string | undefined, rawInput: Record<string, unknown> | undefined): string | undefined {
  const input = rawInput ?? {};
  const first = (keys: string[]): string | undefined => {
    for (const k of keys) {
      const v = input[k];
      if (typeof v === 'string' && v.trim()) return v;
    }
    return undefined;
  };
  return (
    first(['command', 'file_path', 'path', 'pattern', 'url', 'query', 'description', 'prompt']) ??
    title
  );
}

/** ACP 工具内容数组 → 本端卡内容（diff 优先、文本合并；终端 id 不伪造输出）。 */
export function toolContent(
  update: Record<string, unknown>,
  rawInput: Record<string, unknown> | undefined,
): {
  text?: string;
  diff?: { path: string; oldText?: string; newText?: string };
  command?: string;
  exitCode?: number;
  matches?: number;
  changeKind?: 'add' | 'modify' | 'delete';
  taskPrompt?: string;
  taskPromptTruncated?: boolean;
} {
  const out: ReturnType<typeof toolContent> = {};
  const content = Array.isArray(update.content) ? update.content : [];
  const texts: string[] = [];
  for (const item of content) {
    if (!isRecord(item)) continue;
    if (item.type === 'content') {
      const t = contentText(item.content);
      if (t) texts.push(t);
    } else if (item.type === 'diff') {
      const path = str(item.path);
      if (path) {
        out.diff = {
          path,
          ...(str(item.oldText) !== undefined ? { oldText: str(item.oldText) } : {}),
          ...(str(item.newText) !== undefined ? { newText: str(item.newText) } : {}),
        };
      }
    } else if (item.type === 'terminal') {
      // ACP terminal 内容只有 terminalId；输出在 client 侧（本端未实现 terminal
      // 能力，故不伪造 stdout）。保留一行占位说明，避免卡面空白。
      texts.push(`terminal ${str(item.terminalId) ?? ''}`.trim());
    }
  }
  if (texts.length) out.text = texts.join('\n');
  const input = rawInput ?? {};
  const command = str(input.command);
  if (command) out.command = command;
  const rawOutput = isRecord(update.rawOutput) ? update.rawOutput : undefined;
  const exitCode = num(input.exitCode) ?? num(rawOutput?.exitCode) ?? num(update.exitCode);
  if (exitCode !== undefined) out.exitCode = exitCode;
  const matches = num(input.matches) ?? num(rawOutput?.matches) ?? num(update.matches);
  if (matches !== undefined) out.matches = matches;
  // Write/Edit 的变更性质：由工具名/入参推断（ACP 的 diff 内容不区分新增/修改）。
  if (typeof input.content === 'string' && !('old_string' in input)) out.changeKind = 'add';
  else if ('old_string' in input || 'new_string' in input) out.changeKind = 'modify';
  // 任务书统一走 @shared/subagentTranscript 的捕获器（不自己 trim/截断）——
  // 与 claude/codex/omp/dsh 同一口径，门禁的 subagentCardFields 证据也认它。
  const captured = captureTaskPrompt(input.prompt);
  if (captured) {
    out.taskPrompt = captured.taskPrompt;
    if (captured.taskPromptTruncated) out.taskPromptTruncated = true;
  }
  return out;
}

/** ACP `plan` update → PlanEntry[]（只认引擎原生原子任务清单）。 */
export function planEntries(entries: unknown): PlanEntry[] {
  if (!Array.isArray(entries)) return [];
  const out: PlanEntry[] = [];
  for (const e of entries) {
    if (!isRecord(e)) continue;
    const content = str(e.content);
    if (!content) continue;
    const status = e.status;
    out.push({
      content,
      status: status === 'completed' ? 'completed' : status === 'in_progress' ? 'in_progress' : 'pending',
    });
  }
  return out;
}

/** ACP `available_commands_update` → 命令目录。 */
export function commandCatalog(update: Record<string, unknown>): SlashCommandInfo[] {
  const list = update.availableCommands;
  if (!Array.isArray(list)) return [];
  const out: SlashCommandInfo[] = [];
  for (const c of list) {
    if (!isRecord(c)) continue;
    const name = str(c.name);
    if (!name) continue;
    const hint = isRecord(c.input) ? str(c.input.hint) : undefined;
    out.push({
      name,
      ...(str(c.description) !== undefined ? { description: str(c.description) } : {}),
      ...(hint !== undefined ? { hint } : {}),
    });
  }
  return out;
}

/** ACP `session/request_permission` 的选项 → 本端审批卡选项。 */
export function permissionOptions(options: unknown): PermissionOptionView[] {
  if (!Array.isArray(options)) return [];
  const out: PermissionOptionView[] = [];
  for (const o of options) {
    if (!isRecord(o)) continue;
    const optionId = str(o.optionId);
    const name = str(o.name);
    if (!optionId || !name) continue;
    out.push({
      optionId,
      name,
      kind: str(o.kind) ?? 'allow_once',
      ...(str(o.description) !== undefined ? { description: str(o.description) } : {}),
    });
  }
  return out;
}

/** ACP `usage_update` → 上下文水位 / 会话累计费用（**不是**回合 token 账）。 */
export function usageUpdate(update: Record<string, unknown>): { used: number; size: number; costUsd?: number } | undefined {
  const used = num(update.used);
  const size = num(update.size);
  if (used === undefined && size === undefined) return undefined;
  const cost = isRecord(update.cost) ? num(update.cost.amount) : undefined;
  const currency = isRecord(update.cost) ? str(update.cost.currency) : undefined;
  return {
    used: Math.max(0, Math.round(used ?? 0)),
    size: Math.max(0, Math.round(size ?? 0)),
    // 只把 USD 当 costUsd；credits/其他币种不冒充美元（宁可缺省，不谎报）。
    ...(cost !== undefined && (!currency || currency === 'USD') ? { costUsd: cost } : {}),
  };
}

/**
 * ACP `PromptResponse.usage` → 本端 UsageInfo。
 *
 * 口径：ACP 的 `inputTokens` 与 `cachedReadTokens`/`cachedWriteTokens` 并列；
 * `totalTokens` 若 ≈ input+output+cached 说明 input **不含**缓存，若 ≈ input+output
 * 说明 input **已含**缓存 —— 用 `totalTokens` 做一次可证伪的判别，避免双计。
 * 无 `totalTokens` 时按 Anthropic 口径（input 不含缓存）处理。
 */
export function turnUsage(res: Record<string, unknown>): UsageInfo | undefined {
  const u = isRecord(res.usage) ? res.usage : undefined;
  if (!u) return undefined;
  const input = Math.max(0, Math.round(num(u.inputTokens) ?? 0));
  const output = Math.max(0, Math.round(num(u.outputTokens) ?? 0));
  const cacheRead = Math.max(0, Math.round(num(u.cachedReadTokens) ?? 0));
  const cacheWrite = Math.max(0, Math.round(num(u.cachedWriteTokens) ?? 0));
  const total = num(u.totalTokens);
  const cached = cacheRead + cacheWrite;
  // 只认「total 恰好等于三桶之和」为 input 不含缓存；容差放到 2% 会把小样本
  // （input 12 / cached 2 / total 17）误判成不含缓存 → 双计。
  const excludesCache = total === undefined || Math.abs(total - (input + output + cached)) <= 1;
  const rawInput = excludesCache ? input : Math.max(0, input - cached);
  const breakdown = bucketsToBreakdown({ input: rawInput, cacheRead, cacheWrite, output });
  return usageFromBreakdown(breakdown, { apiCalls: 1 });
}

/** 从错误对象取「认证要求」信号（Qoder ACP 未登录时 -32000 Authentication required）。 */
export function isAuthRequiredError(err: { code?: number; message?: string } | undefined): boolean {
  if (!err) return false;
  return err.code === -32000 && /auth/i.test(err.message ?? '');
}
