/**
 * polledOutput — Claude 旧版 `.output` / `.jsonl` 轮询行级方言解析器（G6 单点解析边界）。
 *
 * 只放行结构化 `type === 'assistant'` 记录中的 `text` / `tool_use` 提示，过滤
 * `api-request*` / `attachment` / `user` / `system` / JSON 数组 / 原始字面量 / `data:*;base64` 与截断坏行。
 */

export interface PolledOutputRecord {
  kind: 'text' | 'tool';
  text: string;
}

export interface PolledJsonlParseResult {
  /** 该行是否为合法 JSON 语法（对象、数组或原始 JSON 值均视为 JSONL 语义，锁死流模式）。 */
  parsedJson: boolean;
  records: PolledOutputRecord[];
}

const DATA_URI_BASE64_RE = /data:[a-z0-9+.-]+\/[a-z0-9+.-]+;base64,[A-Za-z0-9+/=]{128,}/i;

export function isNoisyOutputText(s: string): boolean {
  return DATA_URI_BASE64_RE.test(s);
}

/** 尝试将单行解析为 JSON 并按 assistant 白名单提取子代理记录。 */
export function parsePolledJsonlLine(rawLine: string): PolledJsonlParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawLine);
  } catch {
    return { parsedJson: false, records: [] };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { parsedJson: true, records: [] };
  }
  const rec = parsed as Record<string, unknown>;
  if (rec.isMeta === true || rec.type !== 'assistant') {
    return { parsedJson: true, records: [] };
  }
  const message = rec.message;
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return { parsedJson: true, records: [] };
  }
  const content = (message as Record<string, unknown>).content;
  if (!Array.isArray(content)) {
    return { parsedJson: true, records: [] };
  }
  const records: PolledOutputRecord[] = [];
  for (const item of content) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const block = item as Record<string, unknown>;
    if (block.type === 'text' && typeof block.text === 'string') {
      const t = block.text.trimEnd();
      if (t && !isNoisyOutputText(t)) records.push({ kind: 'text', text: t });
    } else if (block.type === 'tool_use' && typeof block.name === 'string') {
      const name = block.name.trim();
      if (name) records.push({ kind: 'tool', text: `↳ ${name}` });
    }
  }
  return { parsedJson: true, records };
}

/** 从 Claude session JSONL 单行提取子代理可读文本/工具提示；非白名单类型一律过滤。 */
export function extractPolledJsonlRecords(rawLine: string): PolledOutputRecord[] {
  return parsePolledJsonlLine(rawLine).records;
}
