/**
 * sessionLinkChips — 对话内联胶囊的纯序列化、拆段与文本提取工具（绝不扩展 `ChatSelection`）。
 *
 * 与 `selectionChips.ts`（`⟦SEL:id⟧`）完全正交：使用独立标记 `⟦SL:id⟧` 并行存在，
 * 互不污染 `RemoteSelectionRef`、历史种子或选区统计。
 */

import {
  deriveSessionLinkExecutionPlan,
  type SessionLinkDraftItem,
  type SessionLinkMode,
} from './sessionLink';
import {
  formatSessionLinkReturnPlainText,
  parseSessionLinkReturnEnvelope,
} from './sessionLinkReturn';

export interface SessionLinkSvgElementSpec {
  tag: 'path' | 'circle';
  attrs: Record<string, string>;
}

/**
 * SessionLink 读/派双模式图标矢量真源（对应 Lucide Eye 与 Send）：
 * - `read`：Eye（只读参考，避免 📖 / BookOpen 在 11px 小字号下糊成白色方块）；
 * - `dispatch`：Send（直接派发给目标，避免与 Swarm 闪电图标重复）。
 */
export const SESSION_LINK_MODE_SVG_ELEMENTS: Record<SessionLinkMode, readonly SessionLinkSvgElementSpec[]> = {
  read: [
    {
      tag: 'path',
      attrs: {
        d: 'M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0',
      },
    },
    { tag: 'circle', attrs: { cx: '12', cy: '12', r: '3' } },
  ],
  dispatch: [
    {
      tag: 'path',
      attrs: {
        d: 'M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z',
      },
    },
    { tag: 'path', attrs: { d: 'm21.854 2.147-10.94 10.939' } },
  ],
};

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
    if (reads.length > 0 || dispatch.includeSourceContext) {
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

/** 统一双端与主进程的派发空指令校验：未写文字、无附件/选区/外部读引用且未勾选附带源对话上下文时拒绝盲派。 */
export function validateSessionLinkDispatchInput(input: {
  text: string;
  links?: readonly SessionLinkDraftItem[];
  hasAttachments?: boolean;
  hasSelections?: boolean;
}): { ok: true } | { ok: false; reason: 'empty_dispatch' } {
  const plan = deriveSessionLinkExecutionPlan(input.links);
  if (!plan.hasDispatch || !plan.dispatchTarget || plan.rejectedDispatch) {
    return { ok: true };
  }
  const clean = stripSessionLinkMarkers(input.text).trim();
  if (clean) return { ok: true };
  if (input.hasAttachments || input.hasSelections) return { ok: true };
  if (plan.readTargets.length > 0 || plan.dispatchTarget.includeSourceContext) {
    return { ok: true };
  }
  return { ok: false, reason: 'empty_dispatch' };
}

/** 先剔除孤立标记，再将有效内联链接展开为可读胶囊标签，供引擎正文与指令参数共用。 */
export function pruneAndExpandSessionLinkText(
  text: string,
  links: readonly SessionLinkDraftItem[] | undefined,
): string {
  const clean = pruneOrphanSessionLinkMarkers(text, links);
  return links?.length ? expandSessionLinkDisplayText(clean, links) : clean;
}

/** 将物化后的参考上下文前缀拼装到最终载荷，并在需要时保留斜杠命令的首字节前导 `/`。 */
export function attachSessionLinkPrefix(
  body: string,
  linkPrefix: string,
  trailAfterLeadingSlash = false,
): string {
  if (!linkPrefix) return body;
  if (trailAfterLeadingSlash && body.startsWith('/')) {
    return `${body}\n\n${linkPrefix}`;
  }
  return body ? `${linkPrefix}\n\n${body}` : linkPrefix;
}

/** 过滤出未在正文中以行内标记或展开标签呈现的独立 `sessionLinks` 列表。 */
export function filterStandaloneSessionLinks(
  sessionLinks: readonly SessionLinkDraftItem[] | undefined,
  text: string | undefined,
  expandedText?: string,
): SessionLinkDraftItem[] {
  if (!sessionLinks?.length) return [];
  const raw = text ?? '';
  const expanded = expandedText ?? (raw ? expandSessionLinkDisplayText(raw, sessionLinks) : '');
  return sessionLinks.filter((link) => {
    if (raw.includes(makeSessionLinkMarker(link.id))) return false;
    const badge = link.mode === 'dispatch' ? '⚡' : '📖';
    const title = link.targetTitle || link.targetSessionId;
    return !expanded.includes(`[${badge} ${title}]`);
  });
}

/** 将用户提问正文与非行内 `sessionLinks` 合并为可读纯文本（展开 `⟦SL:id⟧` 并补全元信息标签）。 */
export function formatSessionLinkPlainText(
  text: string | undefined,
  sessionLinks: readonly SessionLinkDraftItem[] | undefined,
): string {
  const raw = text ?? '';
  const parsedReturn = parseSessionLinkReturnEnvelope(raw);
  if (parsedReturn) {
    return formatSessionLinkReturnPlainText(parsedReturn, { prefix: 'Returned from' });
  }
  const expanded = raw ? expandSessionLinkDisplayText(raw, sessionLinks) : '';
  const linkSummary = filterStandaloneSessionLinks(sessionLinks, raw, expanded)
    .map((l) => `${l.mode === 'dispatch' ? '⚡' : '📖'} ${l.targetTitle || l.targetSessionId}`)
    .join(' ');
  return [linkSummary, expanded].filter(Boolean).join(' ').trim();
}

/** 提炼不含 `⟦SL:id⟧` 裸标记的自动命名输入文本：无标记且无链接时原样返回，存在胶囊时展开为可读标签。 */
export function formatSessionLinkTitleSource(
  text: string,
  sessionLinks?: readonly SessionLinkDraftItem[],
): string {
  if (!text.includes(SL_PREFIX) && !sessionLinks?.length) return text;
  const expanded = expandSessionLinkDisplayText(text, sessionLinks).replace(/\s+/g, ' ').trim();
  if (expanded) return expanded;
  const first = sessionLinks?.[0];
  return first ? `[${first.mode === 'dispatch' ? '⚡' : '📖'} ${first.targetTitle || first.targetSessionId}]` : '';
}
