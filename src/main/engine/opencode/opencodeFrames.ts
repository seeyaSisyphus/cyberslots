/**
 * opencode 事件帧的纯函数解析层 —— 从 `OpencodeAdapter.ts` 原样搬出（S1）。
 *
 * 为什么单独成叶：适配器本体已 185KB，帧解析（token 信封 / 工具结果文本 /
 * 子代理信封 / 工具分类）与「谁在驱动 SSE」无关，是**纯输入→输出**。抽到本文件
 * 后既不依赖适配器、也不依赖 host，便于单测直接钉行为。
 *
 * **禁止** `from './OpencodeAdapter'` 反向 import（会把循环依赖与 185KB 主机
 * 拉进单测）。需要 `TODO_TOOL` 等协议常量一律从 `./opencodeProtocol` 取。
 *
 * 唯一行为变化：`mapToolKind('todowrite' | 'todoread') === 'other'` —— v2 的
 * `todowrite` 曾因含 `write` 被误归 `edit`（子代理转录会画成编辑卡）。上游
 * 工具改名（`todo_write` 等）**不猜**，仍走常规分类。
 */

import { numOrZero as num } from '@shared/jsonNarrow';
import { isBuiltinMcpTool } from '@shared/mcpToolName';
import type { ToolCallContent } from '@shared/types';

import { L } from '../../i18n';
import { TODO_TOOL } from './opencodeProtocol';

type Json = Record<string, unknown>;

/** v2 的子代理工具名（v1 叫 `task`，见 `v1-migration.bun.ts` 的 `RENAMED_TOOLS`）。 */
export const SUBAGENT_TOOL = 'subagent';

/** v2 的 token 信封 → 扁平桶（`{input,output,reasoning,cache:{read,write}}`）。 */
export function tokensOf(tokens: Json): {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
} {
  const cache = (tokens.cache ?? {}) as Json;
  return {
    input: num(tokens.input),
    output: num(tokens.output),
    reasoning: num(tokens.reasoning),
    cacheRead: num(cache.read),
    cacheWrite: num(cache.write),
  };
}

/** 工具结果文本：v2 的 `content` 是 `[{type:'text',text} | {type:'file',uri,mime,name}]`。 */
export function toolResultText(d: Json): string {
  const content = d.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return (content as Json[])
    .map((c) =>
      c.type === 'text'
        ? String(c.text ?? '')
        : c.type === 'file'
          ? `${L('[文件]', '[File]')} ${String(c.uri ?? c.name ?? '')}`
          : '',
    )
    .filter(Boolean)
    .join('\n');
}

/** 剥掉 v2 子代理结果的信封 `<subagent …>…</subagent>`，只留正文。 */
export function stripSubagentEnvelope(text: string): string {
  const m = /<subagent[^>]*>([\s\S]*?)<\/subagent>/.exec(text);
  return (m ? m[1]! : text).trim();
}

/** 工具入参 → 卡片内容（v2 的入参是结构化对象，没有 v1 的 state.metadata）。 */
export function toolInputContent(tool: string, input: Json): ToolCallContent | undefined {
  const c: ToolCallContent = {};
  if (typeof input.command === 'string') c.text = input.command;
  else if (typeof input.content === 'string' && /write/i.test(tool)) c.text = input.content;
  if (typeof input.matches === 'number') c.matches = input.matches;
  return Object.keys(c).length ? c : undefined;
}

/**
 * 工具名 → 卡片分类。
 *
 * `todowrite`/`todoread` 是待办工具，既不是编辑也不是读取：它们失败/成功都不该
 * 在子转录里伪装成编辑卡（主会话卡片在适配器侧直接抑制，见 §2.6）。
 */
export function mapToolKind(tool: string): string {
  if (isBuiltinMcpTool(tool)) return 'other';
  const t = tool.toLowerCase();
  if (t === SUBAGENT_TOOL || t === 'task') return 'task';
  if (t === TODO_TOOL || t === 'todoread') return 'other';
  if (t.includes('bash') || t.includes('shell')) return 'execute';
  if (t.includes('edit') || t.includes('write') || t.includes('patch')) return 'edit';
  if (t.includes('grep') || t.includes('glob') || t.includes('find')) return 'search';
  if (t.includes('read') || t.includes('list')) return 'read';
  if (t.includes('fetch') || t.includes('search') || t.includes('web')) return 'fetch';
  return 'other';
}

export { num };

export function firstString(...vals: unknown[]): string | undefined {
  for (const v of vals) if (typeof v === 'string' && v) return v;
  return undefined;
}

/** 错误响应体原文（供 `normalizeErrorRaw` 脱敏 + 截断）—— 没有 body 时返回 undefined。 */
export function rawOf(res: { json: unknown }): string | undefined {
  if (res.json === undefined) return undefined;
  return typeof res.json === 'string' ? res.json : JSON.stringify(res.json);
}

/**
 * v2 错误信封 → 可读文案。
 *
 * v2 的失败回 `{_tag, message}`（实测：`{"_tag":"FormInvalidAnswerError","message":
 * "Unknown form field: value"}`）—— `message` 就是**服务端给的判据**，必须原样透出
 * 给用户与日志（本 bug 的原始形态正是这句话被 `.catch(() => undefined)` 吞掉）。
 */
export function formErrorText(res: { status: number; json: unknown }): string {
  const j = res.json as Json | undefined;
  const tag = firstString(j?._tag);
  const message = firstString(j?.message);
  if (message) return tag ? `${tag}: ${message}` : message;
  return `HTTP ${res.status}`;
}

/** 错误链展开（`cause` 逐层，去环）—— 服务端/传输层的真因常在 cause 里。 */
export function errMsg(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const seen = new Set<Error>();
  let cur: unknown = err;
  const parts: string[] = [];
  while (cur instanceof Error && !seen.has(cur)) {
    seen.add(cur);
    parts.push(cur.message);
    cur = cur.cause;
  }
  return parts.join(' ← ') || err.message;
}
