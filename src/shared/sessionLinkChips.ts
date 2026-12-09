/**
 * sessionLinkChips — 对话内联胶囊的纯序列化、拆段与文本提取工具（绝不扩展 `ChatSelection`）。
 *
 * 与 `selectionChips.ts`（`⟦SEL:id⟧`）完全正交：使用独立标记 `⟦SL:id⟧` 并行存在，
 * 互不污染 `RemoteSelectionRef`、历史种子或选区统计。
 */

import type { SessionLinkDraftItem } from './sessionLink';

const SL_PREFIX = '⟦SL:';
const SL_SUFFIX = '⟧';
const SL_MARKER_RE = /⟦SL:([^⟧]+)⟧/g;

export type SessionLinkSegment =
  | { kind: 'text'; text: string }
  | { kind: 'link'; id: string };

export function makeSessionLinkMarker(id: string): string {
  return `${SL_PREFIX}${id}${SL_SUFFIX}`;
}

export function splitSessionLinkMarkers(text: string): SessionLinkSegment[] {
  if (!text || !text.includes(SL_PREFIX)) {
    return text ? [{ kind: 'text', text }] : [];
  }
  const out: SessionLinkSegment[] = [];
  SL_MARKER_RE.lastIndex = 0;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = SL_MARKER_RE.exec(text)) !== null) {
    if (m.index > last) {
      out.push({ kind: 'text', text: text.slice(last, m.index) });
    }
    const id = m[1] ?? '';
    if (id) out.push({ kind: 'link', id });
    last = m.index + m[0].length;
  }
  if (last < text.length) {
    out.push({ kind: 'text', text: text.slice(last) });
  }
  return out;
}

export function stripSessionLinkMarkers(text: string): string {
  if (!text || !text.includes(SL_PREFIX)) return text;
  return text.replace(SL_MARKER_RE, '');
}

export function extractSessionLinkMarkerIds(text: string): string[] {
  const out: string[] = [];
  if (!text || !text.includes(SL_PREFIX)) return out;
  SL_MARKER_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SL_MARKER_RE.exec(text)) !== null) {
    const id = m[1] ?? '';
    if (id) out.push(id);
  }
  return out;
}

/** 规范化显示文案中的内联胶囊：无标记保留原样，存在标记时替换为可读胶囊文本。 */
export function expandSessionLinkDisplayText(
  text: string,
  links: readonly SessionLinkDraftItem[] | undefined,
): string {
  if (!text || !text.includes(SL_PREFIX)) return text;
  const byId = new Map<string, SessionLinkDraftItem>();
  for (const item of links ?? []) byId.set(item.id, item);
  return text.replace(/( ?)⟦SL:([^⟧]+)⟧( ?)/g, (_raw, leadSpace: string, id: string, trailSpace: string) => {
    const link = byId.get(id);
    if (!link) {
      return leadSpace && trailSpace ? ' ' : '';
    }
    const badge = link.mode === 'dispatch' ? '⚡' : '📖';
    const title = link.targetTitle || link.targetSessionId;
    return `${leadSpace}[${badge} ${title}]${trailSpace}`;
  });
}

/** 检查输入框在当前文本与草稿链接下的活跃状态：从正文移除未落地的 `⟦SL:id⟧`（保持与草稿数组一致）。 */
export function pruneOrphanSessionLinkMarkers(
  text: string,
  links: readonly SessionLinkDraftItem[] | undefined,
): string {
  if (!text || !text.includes(SL_PREFIX)) return text;
  const valid = new Set((links ?? []).map((x) => x.id));
  return text.replace(SL_MARKER_RE, (full, id: string) => (valid.has(id) ? full : ''));
}

/** 构造在只存在胶囊、无用户手写文字时的默认语义指令（读或派）。 */
export function buildImplicitSessionLinkPrompt(
  userText: string,
  links: readonly SessionLinkDraftItem[],
  lang: 'zh' | 'en',
): string {
  const clean = stripSessionLinkMarkers(userText).trim();
  if (clean) return clean;
  const dispatch = links.find((x) => x.mode === 'dispatch');
  const reads = links.filter((x) => x.mode === 'read');
  if (dispatch) {
    if (reads.length > 0) {
      return lang === 'en'
        ? 'Review the referenced conversation context above and continue execution accordingly.'
        : '请结合附带的参考对话上下文继续处理并执行下一步任务。';
    }
    return lang === 'en'
      ? 'Continue handling the delegated context from the source conversation.'
      : '请接续处理来自源对话的委派上下文。';
  }
  return lang === 'en'
    ? 'Analyze the referenced conversation context above and summarize key takeaways for our current task.'
    : '请结合以上引用的对话上下文，总结重点并协助推进当前任务。';
}
