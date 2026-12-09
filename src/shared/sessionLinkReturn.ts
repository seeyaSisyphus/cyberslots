/**
 * sessionLinkReturn — SessionLink `<session_link_return>` 自动回传信封的跨端单一解析与格式化真源。
 *
 * 纪律：
 * - 与 `SessionLinkService` / `sessionLinkReturnHelpers` 共享固定中英文尾部后缀常量，绝不漂移（契约 202）；
 * - 严格从整条正文首字符起逐块解析并校验结束后缀，拒绝仅凭 `includes()` 误吞用户普通提问；
 * - 供 `questionPin`、`turnOutline`、`turnFold`、`historySeed`、`sessionExport`、`sessionLinkSlice`
 *   及桌面/移动端气泡拦截共同消费。
 */

export const SESSION_LINK_RETURN_SUFFIX_EN =
  'The delegated session task above finished. Review the returned result and continue.';
export const SESSION_LINK_RETURN_SUFFIX_ZH =
  '上述已委派的对话任务已完成并自动回传结果。请审阅结论并继续当前任务。';

export interface SessionLinkReturnItemView {
  linkId: string;
  fromSessionId: string;
  fromTitle: string;
  body: string;
}

export interface ParsedSessionLinkReturnEnvelope {
  items: SessionLinkReturnItemView[];
  suffix?: string;
}

const OPEN_TAG_RE = /^<session_link_return\b([^>]*)>/;
const CLOSE_TAG_RE = /<\/session_link_return>/g;

function decodeXmlAttr(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function unescapeReturnBodyTags(value: string): string {
  return value
    .replace(
      /&lt;(\/?)session_link_return\b((?:(?!&gt;|<|>).)*)&gt;/gi,
      (_m, slash: string, attrs: string) => `<${slash}session_link_return${attrs}>`,
    )
    .replace(
      /&lt;(\/?)session_link_return\b/gi,
      (_m, slash: string) => `<${slash}session_link_return`,
    );
}

function parseTagAttrs(attrText: string): Record<string, string> | null {
  const attrs: Record<string, string> = {};
  const attrRe = /\s+([a-zA-Z0-9_-]+)="([^"]*)"/g;
  let matchedChars = 0;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(attrText)) !== null) {
    if (m.index !== matchedChars) return null;
    const key = m[1]!;
    if (Object.prototype.hasOwnProperty.call(attrs, key)) return null;
    matchedChars = m.index + m[0].length;
    attrs[key] = decodeXmlAttr(m[2]!);
  }
  if (attrText.slice(matchedChars).trim().length > 0) return null;
  return attrs;
}

/**
 * 严格解析 `<session_link_return>` 批装回传信封。
 * 仅当整条消息由 1..N 个合法 `<session_link_return ...>...</session_link_return>` 块组成
 * 且尾部仅包含已知固定中英文结语（或为空）时才返回解析结果；否则返回 `null`。
 */
export function parseSessionLinkReturnEnvelope(
  text: string | undefined,
): ParsedSessionLinkReturnEnvelope | null {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith('<session_link_return ')) return null;

  const items: SessionLinkReturnItemView[] = [];
  let cursor = 0;

  while (cursor < trimmed.length) {
    while (cursor < trimmed.length && /\s/.test(trimmed[cursor]!)) {
      cursor += 1;
    }
    if (cursor >= trimmed.length) break;

    const rest = trimmed.slice(cursor);
    if (!rest.startsWith('<session_link_return')) {
      break;
    }

    const openMatch = OPEN_TAG_RE.exec(rest);
    if (!openMatch) return null;
    const attrs = parseTagAttrs(openMatch[1] ?? '');
    if (!attrs) return null;

    const linkId = attrs.link_id?.trim() ?? '';
    const fromSessionId = attrs.from_session?.trim() ?? '';
    const fromTitle = attrs.from_title?.trim() || fromSessionId;
    if (!linkId || !fromSessionId) return null;

    const bodyStart = cursor + openMatch[0].length;
    CLOSE_TAG_RE.lastIndex = bodyStart;
    const closeMatch = CLOSE_TAG_RE.exec(trimmed);
    if (!closeMatch) return null;

    const rawBody = trimmed.slice(bodyStart, closeMatch.index);
    if (/<session_link_return\b/i.test(rawBody)) return null;
    const body = unescapeReturnBodyTags(rawBody).trim();
    items.push({
      linkId,
      fromSessionId,
      fromTitle,
      body,
    });
    cursor = closeMatch.index + closeMatch[0].length;
  }

  if (items.length === 0) return null;

  const tail = trimmed.slice(cursor).trim();
  if (
    tail !== '' &&
    tail !== SESSION_LINK_RETURN_SUFFIX_EN &&
    tail !== SESSION_LINK_RETURN_SUFFIX_ZH
  ) {
    return null;
  }

  return {
    items,
    ...(tail ? { suffix: tail } : {}),
  };
}

export function isStrictSessionLinkReturnText(text: unknown): boolean {
  return typeof text === 'string' && parseSessionLinkReturnEnvelope(text) !== null;
}

function isReturnSuffixPrefix(tail: string): boolean {
  const clean = tail.trim();
  if (!clean) return true;
  return SESSION_LINK_RETURN_SUFFIX_EN.startsWith(clean) || SESSION_LINK_RETURN_SUFFIX_ZH.startsWith(clean);
}

/**
 * UI 容错解析：当历史截断/流式中断导致严格解析失败，但消息明确以系统生成的
 * `<session_link_return link_id="..." from_session="..." ...>` 信封起头且尾部不含用户附加正文时，
 * 抽取可见回传项以渲染里程碑审计卡，避免在气泡中直接暴露原始 XML 标签。
 * 严格口径（问题收集/目录/折叠去重）仍以 `parseSessionLinkReturnEnvelope` 为唯一真源。
 */
export function extractFallbackSessionLinkReturn(
  text: string | undefined,
): ParsedSessionLinkReturnEnvelope | null {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith('<session_link_return ')) return null;
  if (parseSessionLinkReturnEnvelope(trimmed)) return null;

  const items: SessionLinkReturnItemView[] = [];
  let cursor = 0;

  while (cursor < trimmed.length) {
    while (cursor < trimmed.length && /\s/.test(trimmed[cursor]!)) {
      cursor += 1;
    }
    if (cursor >= trimmed.length) break;

    const rest = trimmed.slice(cursor);
    if (!rest.startsWith('<session_link_return')) break;

    const openMatch = OPEN_TAG_RE.exec(rest);
    if (!openMatch) break;
    const attrs = parseTagAttrs(openMatch[1] ?? '');
    if (!attrs) break;

    const linkId = attrs.link_id?.trim() ?? '';
    const fromSessionId = attrs.from_session?.trim() ?? '';
    const fromTitle = attrs.from_title?.trim() || fromSessionId;
    if (!linkId || !fromSessionId) break;

    const bodyStart = cursor + openMatch[0].length;
    CLOSE_TAG_RE.lastIndex = bodyStart;
    const closeMatch = CLOSE_TAG_RE.exec(trimmed);
    if (!closeMatch) {
      const rawTail = trimmed.slice(bodyStart).replace(/<\/session_link_return[^>]*$/i, '').trim();
      items.push({
        linkId,
        fromSessionId,
        fromTitle,
        body: unescapeReturnBodyTags(rawTail).trim(),
      });
      cursor = trimmed.length;
      break;
    }

    const rawBody = trimmed.slice(bodyStart, closeMatch.index);
    items.push({
      linkId,
      fromSessionId,
      fromTitle,
      body: unescapeReturnBodyTags(rawBody).trim(),
    });
    cursor = closeMatch.index + closeMatch[0].length;
  }

  if (items.length === 0) return null;
  const tail = trimmed.slice(cursor).trim();
  if (tail && !isReturnSuffixPrefix(tail)) return null;
  return { items, ...(tail ? { suffix: tail } : {}) };
}

/** 将回传信封转成人类/历史种子可读的纯文本摘要（剥除 XML 标签与内部 ID）。 */
export function formatSessionLinkReturnPlainText(
  parsed: ParsedSessionLinkReturnEnvelope,
  opts?: { prefix?: string },
): string {
  const prefix = opts?.prefix ?? '';
  return parsed.items
    .map((item) => {
      const head = prefix ? `${prefix} ${item.fromTitle}` : item.fromTitle;
      const body = item.body && item.body !== '(empty)' ? item.body : '';
      return body ? `[${head}]\n${body}` : `[${head}]`;
    })
    .join('\n\n');
}

/** 提炼回传文本的单行预览（剥除 `<session_link_return>` 外壳与多余空白）。 */
export function summarizeSessionLinkReturnBody(rawText: string, maxChars = 180): string {
  const parsed = parseSessionLinkReturnEnvelope(rawText);
  const clean = parsed
    ? parsed.items
        .map((it) => (it.body && it.body !== '(empty)' ? it.body : ''))
        .filter(Boolean)
        .join(' · ')
    : rawText;
  const oneLine = clean.replace(/\s+/g, ' ').trim();
  if (!oneLine) return '';
  if (oneLine.length <= maxChars) return oneLine;
  return `${oneLine.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}
