/**
 * piProtocol — Pi（`@earendil-works/pi-coding-agent` ≥ 1.4.0）RPC 协议的**纯归一层**。
 *
 * 分层纪律（本目录的存在理由）：
 *   · 本文件只做「wire 帧 → 本端归一形状」的**纯函数**变换，不碰进程、不碰事件总线、
 *     不 import Electron —— 协议帧类型**不外泄**给 `SessionManager`（后者只认
 *     `EngineEvent`）。
 *   · `PiTransport` 只做「一行一帧」的传输与请求关联；`PiAdapter` 只做生命周期与
 *     `EngineEvent` 投影。三层各自可单测。
 *
 * 协议事实来源（1.4.0 官方源树，只读）：
 *   · `packages/coding-agent/docs/rpc.md` / `rpc-commands.md` / `json.md` /
 *     `rpc-extension-ui.md`；
 *   · `packages/coding-agent/src/modes/rpc/rpc-types.ts`（wire 定义）；
 *   · `packages/ai/src/types.ts`（`Usage` / 消息内容块 / `Model`）。
 *
 * 三个最容易写错、且**写错不报错**的点（都在这里钉死）：
 *   1. `message_update` 是 **delta-only**（1.4.0 起剥掉了累计 `partial` 与整条
 *      `message`）；顶层 `usage` 是**当前 assistant 响应**的累计值，不是会话累计。
 *   2. `agent_end` **不是**回合终点（retry / overflow 恢复 / compaction 还会继续）；
 *      唯一的静止边界是 `agent_settled{aborted}`。
 *   3. `Usage` 的 `input` / `cacheRead` / `cacheWrite` **三桶互斥**
 *      （`calculateCost` 用 `input + cacheRead + cacheWrite` 作计费输入）→ 直接喂
 *      `bucketsToBreakdown`，不得先加一次再归一（归一对加法不成立）。
 */

import type { ToolCallStatus } from '@shared/types';

import type { RawTokenBuckets } from '../turnUsage';

// ---------------------------------------------------------------- 思考档

/** Pi 的 `ThinkingLevel`（1.4.0 起含 `max`；`xhigh`/`max` 是否可用由
 *  `model.thinkingLevelMap` 决定，`null` 标记不支持）。 */
export type PiThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** 由低到高的全序（与 Pi `EXTENDED_THINKING_LEVELS` 逐项一致）。 */
export const PI_THINKING_LEVELS: readonly PiThinkingLevel[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

/** 用户口径「默认 max」的落点：模型支持 max 就用 max，否则按全序**向下**取最高可用档
 *  （`xhigh` → `high` → …）。不支持的档下发会被 Pi **静默 clamp**（不报错），
 *  故默认值必须自己先按模型收敛，UI 与实际生效档位才一致。 */
export const PI_PREFERRED_THINKING_LEVEL: PiThinkingLevel = 'max';

// ---------------------------------------------------------------- wire 类型

/** `Usage`（pi-ai）：三桶互斥 + reasoning 是 output 的子集。 */
export interface PiUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens?: number;
  reasoning?: number;
  cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number };
}

/** `get_available_models` / `set_model` 返回的 `Model`（只取本端消费的字段）。 */
export interface PiModel {
  id?: string;
  name?: string;
  api?: string;
  provider?: string;
  baseUrl?: string;
  reasoning?: boolean;
  input?: string[];
  contextWindow?: number;
  maxTokens?: number;
  cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  /** 档位 → provider 值；`null` = 该档不支持。 */
  thinkingLevelMap?: Partial<Record<string, string | null>>;
}

/** `get_state` 的响应数据。 */
export interface PiSessionState {
  model?: PiModel;
  thinkingLevel?: string;
  isStreaming?: boolean;
  isCompacting?: boolean;
  sessionFile?: string;
  sessionId?: string;
  sessionName?: string;
  autoCompactionEnabled?: boolean;
  messageCount?: number;
  pendingMessageCount?: number;
}

/** `get_session_stats` 的响应数据（只取用量/上下文相关字段）。 */
export interface PiSessionStats {
  sessionFile?: string;
  sessionId?: string;
  tokens?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number };
  cost?: number;
  contextUsage?: { tokens?: number | null; contextWindow?: number; percent?: number | null };
}

/** 命令响应。`id` 由请求侧给出（1.4.0 的未知命令/解析失败响应**可能缺 id**，
 *  传输层必须以超时兜底而不是无限等）。 */
export interface PiResponseFrame {
  type: 'response';
  id?: string;
  command: string;
  success: boolean;
  data?: unknown;
  error?: string;
}

/** 扩展 UI 请求（dialogs 需回 `extension_ui_response`；fire-and-forget 不需要）。 */
export interface PiExtensionUIRequest {
  type: 'extension_ui_request';
  id: string;
  method: 'select' | 'confirm' | 'input' | 'editor' | 'notify' | 'setStatus' | 'setWidget' | 'setTitle' | 'set_editor_text';
  title?: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
  notifyType?: 'info' | 'warning' | 'error';
  statusKey?: string;
  statusText?: string;
  widgetKey?: string;
  widgetLines?: string[];
  widgetPlacement?: 'aboveEditor' | 'belowEditor';
  text?: string;
  timeout?: number;
}

/** 会话事件帧（`JsonAgentSessionEvent` 的松散形态：本端只读自己认识的字段，
 *  未知事件照常进 tap 由适配器记账 —— 上游加事件不得让本端崩）。 */
export interface PiEventFrame {
  type: string;
  [key: string]: unknown;
}

export type PiFrame = PiResponseFrame | PiExtensionUIRequest | PiEventFrame;

/** 扩展 UI 应答（stdin）。 */
export type PiExtensionUIResponse =
  | { type: 'extension_ui_response'; id: string; value: string }
  | { type: 'extension_ui_response'; id: string; confirmed: boolean }
  | { type: 'extension_ui_response'; id: string; cancelled: true };

export function isPiResponse(frame: PiFrame): frame is PiResponseFrame {
  return frame.type === 'response';
}

export function isPiExtensionUIRequest(frame: PiFrame): frame is PiExtensionUIRequest {
  return frame.type === 'extension_ui_request';
}

// ---------------------------------------------------------------- 帧解析

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 一行 → 一帧。严格 LF 语义：调用方（`PiTransport`）负责按 `\n` 切行与剥 `\r`；
 * 空行返回 `{ skip: true }`。
 *
 * 解析失败**不吞**：返回 `error`，由调用方 `compatAudit.record` 留痕（红线 1）。
 */
export function parsePiFrame(line: string): { frame?: PiFrame; error?: string; skip?: true } {
  const trimmed = line.endsWith('\r') ? line.slice(0, -1) : line;
  if (trimmed.trim() === '') return { skip: true };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    return { error: `json-parse: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!isRecord(parsed) || typeof parsed.type !== 'string' || parsed.type.length === 0) {
    return { error: 'frame-missing-type' };
  }
  return { frame: parsed as PiFrame };
}

// ---------------------------------------------------------------- 用量归一

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** `Usage` → 三桶互斥的原始输入（`turnUsage.bucketsToBreakdown` 的入参）。
 *
 *  注意：**不要**在这里做 `cached > input` 嗅探或相加 —— 那是共享件的职责；
 *  本函数只做字段名映射（`cacheRead` / `cacheWrite` 与 Anthropic 的
 *  `cache_read_input_tokens` 同义，Pi 已归一）。 */
export function piUsageBuckets(usage: PiUsage | undefined): RawTokenBuckets | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const input = num(usage.input);
  const cacheRead = num(usage.cacheRead);
  const cacheWrite = num(usage.cacheWrite);
  const output = num(usage.output);
  if (input === undefined && cacheRead === undefined && cacheWrite === undefined && output === undefined) {
    return undefined;
  }
  return {
    input: input ?? 0,
    cacheRead: cacheRead ?? 0,
    cacheWrite: cacheWrite ?? 0,
    // `output` 已含 reasoning（Pi 文档明示 reasoning 是 output 的子集）——
    // 再加一次就是双计。
    output: output ?? 0,
  };
}

/** 单次 assistant 响应的计费输入（= 三桶之和）与总 token（上下文水位口径）。 */
export function piUsageTotals(usage: PiUsage | undefined): { billedInput: number; total: number } | undefined {
  const b = piUsageBuckets(usage);
  if (!b) return undefined;
  const billedInput = (b.input ?? 0) + (b.cacheRead ?? 0) + (b.cacheWrite ?? 0);
  return { billedInput, total: billedInput + (b.output ?? 0) };
}

/** 累计费用（`Usage.cost.total`；缺省 undefined，不编造 0）。 */
export function piUsageCost(usage: PiUsage | undefined): number | undefined {
  return num(usage?.cost?.total);
}

// ---------------------------------------------------------------- 模型目录

/** 校验 Pi 目录模型条目合法且非禁止的 `google-antigravity` 旁路（Google 账号仅允许走官方 agy）。 */
export function isAllowedPiModel(model: PiModel | undefined): model is PiModel {
  return Boolean(
    model &&
      typeof model.id === 'string' &&
      typeof model.provider === 'string' &&
      model.provider.trim().toLowerCase() !== 'google-antigravity' &&
      !model.id.trim().toLowerCase().startsWith('google-antigravity/'),
  );
}

/** 模型 slug：`provider/modelId`。**这是本端模型标识的单一形态**（选择器、设置、
 *  `setModel` 入参、`models.update` 的 available 全用它），`setModel` 时再拆回
 *  provider/modelId 两个 wire 字段。 */
export function piModelSlug(model: PiModel | undefined): string {
  if (!model) return '';
  const provider = typeof model.provider === 'string' ? model.provider : '';
  const id = typeof model.id === 'string' ? model.id : '';
  if (!provider) return id;
  if (!id) return '';
  return `${provider}/${id}`;
}

/** slug → wire 的 provider/modelId。`modelId` 可含 `/`（如 `anthropic/claude-x`），
 *  故只按**第一个** `/` 切分。 */
export function parsePiModelSlug(slug: string): { provider: string; modelId: string } | undefined {
  const at = slug.indexOf('/');
  if (at <= 0 || at === slug.length - 1) return undefined;
  return { provider: slug.slice(0, at), modelId: slug.slice(at + 1) };
}

/** 模型支持的思考档（逐字复刻 Pi `getSupportedThinkingLevels` 的判据）：
 *  非 reasoning 模型只有 `off`；`thinkingLevelMap[level] === null` 表示不支持；
 *  `xhigh` / `max` 只有**显式映射**时才支持（缺省不支持）。 */
export function piThinkingLevels(model: PiModel | undefined): PiThinkingLevel[] {
  if (!model || model.reasoning !== true) return ['off'];
  const map = model.thinkingLevelMap ?? {};
  return PI_THINKING_LEVELS.filter((level) => {
    const mapped = map[level];
    if (mapped === null) return false;
    if (level === 'xhigh' || level === 'max') return mapped !== undefined;
    return true;
  });
}

/** 默认档（用户口径「默认 max」）：max 可用则 max，否则按全序向下取最高可用档。 */
export function piDefaultThinkingLevel(model: PiModel | undefined): PiThinkingLevel {
  const levels = piThinkingLevels(model);
  if (levels.includes(PI_PREFERRED_THINKING_LEVEL)) return PI_PREFERRED_THINKING_LEVEL;
  for (let i = PI_THINKING_LEVELS.length - 1; i >= 0; i--) {
    const level = PI_THINKING_LEVELS[i];
    if (level !== undefined && levels.includes(level)) return level;
  }
  return 'off';
}

/**
 * 把请求档收敛到该模型实际可用档 —— **逐字复刻官方 `clampThinkingLevel`**
 * （`packages/ai/src/models.ts`）：可用则原样；否则**先向上、再向下**找最近的
 * 可用档（如显式 low 不可用但 high 可用 → high），都没有才回落首档。
 *
 * 与「默认档」分开：未显式给档（undefined）才走 `piDefaultThinkingLevel`（用户口径
 * 「默认 max」）。此前把任何不支持档都收敛到默认最高档，会与官方语义分叉。
 */
export function clampPiThinkingLevel(model: PiModel | undefined, level: string | undefined): PiThinkingLevel {
  const levels = piThinkingLevels(model);
  if (!level) return piDefaultThinkingLevel(model);
  if ((levels as string[]).includes(level)) return level as PiThinkingLevel;
  const requestedIndex = PI_THINKING_LEVELS.indexOf(level as PiThinkingLevel);
  if (requestedIndex === -1) return levels[0] ?? 'off';
  for (let i = requestedIndex; i < PI_THINKING_LEVELS.length; i++) {
    const candidate = PI_THINKING_LEVELS[i];
    if (candidate && levels.includes(candidate)) return candidate;
  }
  for (let i = requestedIndex - 1; i >= 0; i--) {
    const candidate = PI_THINKING_LEVELS[i];
    if (candidate && levels.includes(candidate)) return candidate;
  }
  return levels[0] ?? 'off';
}

// ---------------------------------------------------------------- 消息内容

/** assistant 消息的正文块拼接。 */
export function piAssistantText(message: unknown): string {
  const content = isRecord(message) ? message.content : undefined;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let out = '';
  for (const block of content) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') out += block.text;
  }
  return out;
}

/** assistant 消息的思考块拼接。 */
export function piAssistantThinking(message: unknown): string {
  const content = isRecord(message) ? message.content : undefined;
  if (!Array.isArray(content)) return '';
  let out = '';
  for (const block of content) {
    if (isRecord(block) && block.type === 'thinking' && typeof block.thinking === 'string') out += block.thinking;
  }
  return out;
}

/** assistant 消息里的工具调用块（`{type:'toolCall', id, name, arguments}`）。 */
export function piToolCalls(message: unknown): Array<{ id: string; name: string; args: Record<string, unknown> }> {
  const content = isRecord(message) ? message.content : undefined;
  if (!Array.isArray(content)) return [];
  const out: Array<{ id: string; name: string; args: Record<string, unknown> }> = [];
  for (const block of content) {
    if (!isRecord(block) || block.type !== 'toolCall') continue;
    const id = typeof block.id === 'string' ? block.id : '';
    const name = typeof block.name === 'string' ? block.name : '';
    if (!id || !name) continue;
    out.push({ id, name, args: isRecord(block.arguments) ? block.arguments : {} });
  }
  return out;
}

/** 工具结果正文（`content` 是 `TextContent | ImageContent` 数组）。 */
export function piToolResultText(result: unknown): string | undefined {
  if (!isRecord(result)) return undefined;
  const content = result.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) {
    if (typeof result.output === 'string') return result.output;
    return undefined;
  }
  const parts: string[] = [];
  let images = 0;
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    else if (block.type === 'image') images += 1;
  }
  const text = parts.join('\n');
  if (images > 0) return text ? `${text}\n[image]` : '[image]';
  return text || undefined;
}

function readNumericExitCode(node: unknown): number | undefined {
  if (!isRecord(node)) return undefined;
  if (typeof node.exitCode === 'number' && Number.isFinite(node.exitCode)) return node.exitCode;
  if (typeof node.exit_code === 'number' && Number.isFinite(node.exit_code)) return node.exit_code;
  return undefined;
}

/** 工具结果是否错误（`tool_execution_end.isError` 或结果负载携带非零退出码）。 */
export function piToolStatus(isError: boolean, result?: unknown): ToolCallStatus {
  if (isError) return 'failed';
  if (isRecord(result)) {
    const topExit = readNumericExitCode(result);
    if (topExit !== undefined && topExit !== 0) return 'failed';
    const detailExit = readNumericExitCode(result.details);
    if (detailExit !== undefined && detailExit !== 0) return 'failed';
    const structuredExit = readNumericExitCode(result.structuredContent);
    if (structuredExit !== undefined && structuredExit !== 0) return 'failed';
  }
  return 'completed';
}

// ---------------------------------------------------------------- 工具归一

const TOOL_KINDS: Record<string, string> = {
  read: 'read',
  ls: 'read',
  edit: 'edit',
  write: 'edit',
  grep: 'search',
  find: 'search',
  bash: 'execute',
  powershell: 'execute',
  web_fetch: 'fetch',
  fetch: 'fetch',
  tool_search: 'search',
  codemode: 'execute',
};

/** Pi 工具名 → `toolKind`（ACP 词表：read/edit/search/execute/fetch/other）。
 *  词表映射属**协议知识**，留在适配器侧（`toolCard` 只接受已归一值）。 */
export function piToolKind(toolName: string): string {
  if (TOOL_KINDS[toolName]) return TOOL_KINDS[toolName];
  if (toolName.startsWith('mcp__')) return 'other';
  return 'other';
}

function argString(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/** 卡片标题（未清洗；`toolCard` 负责命令卡的 `shellCommandTitle` 清洗）。 */
export function piToolTitle(toolName: string, args: Record<string, unknown>): string | undefined {
  const command = argString(args, 'command');
  if (command) return command;
  const path = argString(args, 'path');
  if (path) {
    const pattern = argString(args, 'pattern');
    return pattern ? `${pattern} · ${path}` : path;
  }
  const pattern = argString(args, 'pattern');
  if (pattern) return pattern;
  const url = argString(args, 'url');
  if (url) return url;
  return toolName || undefined;
}

/** 工具卡 locations（`toolCard` 会再过一次虚拟路径过滤）。 */
export function piToolLocations(args: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const key of ['path', 'file_path', 'filePath']) {
    const v = argString(args, key);
    if (v) out.push(v);
  }
  return out;
}

/** `edit` 工具的 diff 视图（`edits[]` 逐条 oldText/newText；取第一条作卡面）。 */
export function piToolDiff(args: Record<string, unknown>): { path?: string; oldText?: string; newText?: string } | undefined {
  const edits = args.edits;
  if (!Array.isArray(edits) || edits.length === 0) return undefined;
  const first = edits[0];
  if (!isRecord(first)) return undefined;
  const oldText = typeof first.oldText === 'string' ? first.oldText : undefined;
  const newText = typeof first.newText === 'string' ? first.newText : undefined;
  if (oldText === undefined && newText === undefined) return undefined;
  const path = argString(args, 'path');
  return { path, oldText, newText };
}

/** `write` 工具的整文件内容（`content`）。 */
export function piToolWriteContent(args: Record<string, unknown>): string | undefined {
  return argString(args, 'content');
}
