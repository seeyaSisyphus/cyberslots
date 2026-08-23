/**
 * vision/stream — OpenAI 兼容 chat/completions 的 SSE 流式读取助手。
 *
 * 独立成纯模块（不引 electron）以便单测；VisionService.doFetch 在传了
 * onDelta 时以 stream:true 请求并用本模块逐条累积增量，回调始终是
 * 「当前已累计的完整快照」（非增量片），调用方无需处理重试/分帧。
 */

import type { CompletionUsage } from '../usage/directUsage';

export type { CompletionUsage };

/** 从一条 SSE data 负载（JSON 字符串）提取增量文本 choices[0].delta.content。
 *  非增量负载（role 帧 / usage 帧 / 非法 JSON）返回空串。 */
export function extractStreamDelta(payload: string): string {
  let json: unknown;
  try {
    json = JSON.parse(payload);
  } catch {
    return '';
  }
  if (!json || typeof json !== 'object' || !('choices' in json)) return '';
  const choices = json.choices;
  if (!Array.isArray(choices) || !choices.length) return '';
  const first = choices[0];
  if (!first || typeof first !== 'object' || !('delta' in first)) return '';
  const delta = first.delta;
  if (!delta || typeof delta !== 'object' || !('content' in delta)) return '';
  const content = delta.content;
  return typeof content === 'string' ? content : '';
}

/** 从一条 SSE data 负载提取顶层 OpenAI 兼容 usage 对象（端点自发回的计量
 *  帧 / 尾帧）。不主动请求 include_usage —— 三方端点对未知字段容忍度不可控，
 *  只解析端点自发回的计量。非法 JSON 或无合法 usage 字段返回 undefined。 */
export function extractStreamUsage(payload: string): CompletionUsage | undefined {
  let json: unknown;
  try {
    json = JSON.parse(payload);
  } catch {
    return undefined;
  }
  if (!json || typeof json !== 'object' || !('usage' in json)) return undefined;
  const u = json.usage;
  if (!u || typeof u !== 'object') return undefined;
  const usage = u as Record<string, unknown>;
  const num = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) ? v : undefined;
  const details = usage.prompt_tokens_details && typeof usage.prompt_tokens_details === 'object'
    ? (usage.prompt_tokens_details as Record<string, unknown>)
    : undefined;
  const out: CompletionUsage = {};
  const input = num(usage.prompt_tokens);
  const output = num(usage.completion_tokens);
  if (input !== undefined) out.prompt_tokens = input;
  if (output !== undefined) out.completion_tokens = output;
  if (details && details !== null && 'cached_tokens' in details) {
    const cached = num(details.cached_tokens);
    if (cached !== undefined) out.prompt_tokens_details = { cached_tokens: cached };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** 读取 OpenAI 兼容 SSE 流（chat/completions stream:true）：逐条 delta.content
 *  累积，每收到一段即回调「当前完整快照」onDelta(accumulated)；返回全文与
 *  端点自发回的 usage 计量（无则缺省，后到覆盖先到 —— OpenAI 约定末帧带全量
 *  usage）。行缓冲跨 chunk 拼接，兼容 \n / \r\n 与 [DONE] 终止帧；流自然结束
 *  时冲刷尾部残行（部分端点末帧不带换行）。正文绝不入日志（调用方约束）。 */
export async function readChatCompletionStream(
  body: ReadableStream<Uint8Array>,
  onDelta: (accumulated: string) => void,
): Promise<{ text: string; usage?: CompletionUsage }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let acc = '';
  let usage: CompletionUsage | undefined;
  const drainLine = (raw: string): void => {
    const line = raw.trim();
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    const delta = extractStreamDelta(payload);
    if (delta) {
      acc += delta;
      onDelta(acc);
    }
    const u = extractStreamUsage(payload);
    if (u) usage = u;
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        drainLine(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
      }
    }
    buf += decoder.decode();
    if (buf) drainLine(buf);
  } finally {
    reader.releaseLock();
  }
  return { text: acc, usage };
}
