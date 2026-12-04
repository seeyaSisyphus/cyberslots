/**
 * claude/dialect/wireParse — Claude Code NDJSON / auth / settings / MCP / transcript 纯 JSON 解析边界。
 *
 * 收口非 dialect 文件中的 `JSON.parse(...)`，确保适配器、路由与配置探测
 * 不直接裸读 wire / 配置文件 JSON，满足 `raw-wire-outside-dialect` 门禁。
 */

export function parseClaudeWireLine(line: string): Record<string, unknown> {
  return JSON.parse(line) as Record<string, unknown>;
}

export function parseClaudeUnknownLine(line: string): unknown {
  return JSON.parse(line) as unknown;
}

export function parseClaudeBomJson<T = unknown>(raw: string): T {
  return JSON.parse(raw.replace(/^\uFEFF/, '')) as T;
}

export function parseClaudePlainJson<T = unknown>(raw: string): T {
  return JSON.parse(raw) as T;
}

export function parseClaudeRecordOrUndefined(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

const MAX_AUTH_TAIL_CHARS = 64 * 1024;
const MAX_AUTH_CANDIDATES = 256;
const MAX_AUTH_SCAN_STEPS = 128 * 1024;

function findBalancedJsonObjectEnd(
  text: string,
  start: number,
  maxEnd: number,
  budget: { remaining: number },
): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i <= maxEnd; i += 1) {
    if (budget.remaining <= 0) return -1;
    budget.remaining -= 1;
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 从 `claude auth status` 输出中容错提取 JSON 对象：
 *  支持前置日志含 `{`、后置 CLI 更新提示尾行以及纯文本含 `{org}` 场景；
 *  仅扫描尾部有界窗口且从右向左匹配并带总步数/候选次数硬上限，杜绝异常超大输入 O(N²) 卡顿，永不抛错。 */
export function parseClaudeAuthJsonTail(text: string): { loggedIn?: boolean; authMethod?: string } | undefined {
  const tail = text.length > MAX_AUTH_TAIL_CHARS ? text.slice(-MAX_AUTH_TAIL_CHARS) : text;
  const lastClose = tail.lastIndexOf('}');
  if (lastClose < 0) return undefined;
  let fallback: { loggedIn?: boolean; authMethod?: string } | undefined;
  const budget = { remaining: MAX_AUTH_SCAN_STEPS };
  let candidates = 0;
  for (
    let i = tail.lastIndexOf('{', lastClose - 1);
    i >= 0 && candidates < MAX_AUTH_CANDIDATES && budget.remaining > 0;
    i = i > 0 ? tail.lastIndexOf('{', i - 1) : -1
  ) {
    candidates += 1;
    const end = findBalancedJsonObjectEnd(tail, i, lastClose, budget);
    if (end < 0) continue;
    try {
      const parsed: unknown = JSON.parse(tail.slice(i, end + 1));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const rec = parsed as { loggedIn?: boolean; authMethod?: string };
      if (typeof rec.loggedIn === 'boolean') return rec;
      if (!fallback) fallback = rec;
    } catch {
      /* 非法 JSON 片段 — 继续向前扫描候选对象 */
    }
  }
  return fallback;
}
