import type { ToolCallStatus } from '@shared/types';
import type { PiFrame } from '../piProtocol';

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

/** `prompt` 响应的 `data.disposition`（1.4.0：`started` / `queued` / `handled`）。 */
export function piPromptDisposition(data: unknown): 'started' | 'queued' | 'handled' | undefined {
  if (!isRecord(data)) return undefined;
  const d = data.disposition;
  return d === 'started' || d === 'queued' || d === 'handled' ? d : undefined;
}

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

export function extractPiToolEndInput(
  result: unknown,
): { toolCallId: string; toolName?: string; isError: boolean; result: unknown } | undefined {
  if (!isRecord(result)) return undefined;
  const id = typeof result.toolCallId === 'string' ? result.toolCallId : '';
  if (!id) return undefined;
  const toolName = typeof result.toolName === 'string' ? result.toolName : undefined;
  return {
    toolCallId: id,
    toolName,
    isError: result.isError === true,
    result,
  };
}

/** `edit` 工具的 diff 视图（`edits[]` 逐条 oldText/newText；取第一条作卡面）。 */
export function piToolDiff(
  args: Record<string, unknown>,
): { path?: string; oldText?: string; newText?: string } | undefined {
  const edits = args.edits;
  if (!Array.isArray(edits) || edits.length === 0) return undefined;
  const first = edits[0];
  if (!isRecord(first)) return undefined;
  const oldText = typeof first.oldText === 'string' ? first.oldText : undefined;
  const newText = typeof first.newText === 'string' ? first.newText : undefined;
  if (oldText === undefined && newText === undefined) return undefined;
  const path = typeof args.path === 'string' && args.path.length > 0 ? args.path : undefined;
  return { path, oldText, newText };
}
