/**
 * planAnnotation — 计划批注的共享模型与 DOM 定位（桌面 PlanDocPanel / 手机端 ApprovalCard 同源真源）。
 *
 * 选区弹窗、序号徽章、高亮矩形、重审 prompt 组装两端语义完全一致：
 *  - 批注要么锚定在选中文字（selectedText 非空），要么是自由附言（selectedText 为空串）；
 *  - 「根据批注重审方案」把清单组装成 prompt，按引擎走 claude deny-message / 其余引擎应答后补发。
 */

import { SessionScopedRegistry } from './sessionScopedRegistry';
import { cutText } from './text';
import { engineManifest, enginePlanReviewNoteStrategy } from './engines';

export interface PlanAnnotation {
  id: string;
  /** 锚定的选中文字；自由附言（底部输入框直填）为空串。 */
  selectedText: string;
  comment: string;
  /** 正文定位状态：anchored = 当前正文唯一命中或自由附言；stale = 同 msgId 正文变动后无法唯一重锚（仍保留批注文本供显式展示）。 */
  status?: 'anchored' | 'stale';
  /** 选中文字前上下文窗口，用于同 previewMsgId 正文局部修改后唯一重锚。 */
  contextPrefix?: string;
  /** 选中文字后上下文窗口。 */
  contextSuffix?: string;
  /** 写入/最后确认该批注时的正文内容指纹。 */
  planContentSig?: string;
}

export interface PlanAnnotationPopup {
  /** 相对滚动容器内容坐标系的 top（scrollTop 已计入）。 */
  top: number;
  left: number;
  selectedText: string;
  /** 非空 = 编辑已有批注；空 = 新建。 */
  editingId?: string;
}

export interface PlanAnnotationHighlight {
  id: string;
  rects: { top: number; left: number; width: number; height: number }[];
  iconTop: number;
  iconRight: number;
}

/** 在容器的 DOM 文本节点中查找 searchText，返回对应的 Range；
 *  先尝试精确匹配单节点，再尝试跨节点拼接匹配（选区跨段落时 toString 含 \n，
 *  但 DOM 文本节点间无换行符，因此需要 whitespace-normalized 的 fallback）。 */
/** DOM 结构的最小结构化类型（shared 不引 DOM lib —— tsconfig.node 的 lib 只有 ES2024，
 *  本文件又参与主进程类型检查；用结构化接口 + 数字常量即可完全类型安全，
 *  无需任何 DOM 全局或 lib.dom。 */
interface DomNodeLike {
  ownerDocument: DomDocumentLike | null;
}
interface DomDocumentLike {
  createTreeWalker(root: unknown, whatToShow: number): { nextNode(): DomNodeLike | null };
  createRange(): {
    setStart(node: DomNodeLike, offset: number): void;
    setEnd(node: DomNodeLike, offset: number): void;
    getClientRects(): ArrayLike<DomRectLike>;
    getBoundingClientRect(): DomRectLike;
    commonAncestorContainer: DomNodeLike;
  };
}
interface DomRectLike {
  top: number; left: number; right: number; bottom: number; width: number; height: number;
}
interface DomTextLike extends DomNodeLike {
  textContent: string | null;
}
/** `NodeFilter.SHOW_TEXT` 的数值（shared 不引 DOM lib，故用字面量；规范恒定 4）。 */
const SHOW_TEXT = 4;

const CONTEXT_WINDOW_CHARS = 32;

function scoreContextMatch(
  full: string,
  startIdx: number,
  matchLen: number,
  contextPrefix?: string,
  contextSuffix?: string,
): number {
  let score = 0;
  if (contextPrefix) {
    const before = full.slice(Math.max(0, startIdx - contextPrefix.length), startIdx);
    const maxLen = Math.min(before.length, contextPrefix.length);
    for (let i = 1; i <= maxLen; i += 1) {
      if (before[before.length - i] === contextPrefix[contextPrefix.length - i]) score += 1;
      else break;
    }
  }
  if (contextSuffix) {
    const afterStart = startIdx + matchLen;
    const after = full.slice(afterStart, afterStart + contextSuffix.length);
    const maxLen = Math.min(after.length, contextSuffix.length);
    for (let i = 0; i < maxLen; i += 1) {
      if (after[i] === contextSuffix[i]) score += 1;
      else break;
    }
  }
  return score;
}

function collectOccurrences(haystack: string, needle: string): number[] {
  if (!needle) return [];
  const out: number[] = [];
  let pos = 0;
  while (pos <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, pos);
    if (idx < 0) break;
    out.push(idx);
    pos = idx + Math.max(1, needle.length);
  }
  return out;
}

function stripInlineMarkdown(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, (m) => m.replace(/```[^\n]*\n?|\n?```/g, ''))
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
}

/** 从原文提取选中片段前后各 32 字符的上下文窗口（用于正文局部改写后的唯一重锚定）。 */
export function extractAnnotationContext(
  body: string,
  searchText: string,
  occOffset?: number,
): { contextPrefix: string; contextSuffix: string } {
  if (!body || !searchText) return { contextPrefix: '', contextSuffix: '' };
  let idx = occOffset !== undefined && occOffset >= 0 ? occOffset : body.indexOf(searchText);
  let target = body;
  if (idx < 0) {
    target = stripInlineMarkdown(body);
    idx = target.indexOf(searchText);
  }
  if (idx < 0) {
    const normTarget = target.replace(/\s+/g, ' ');
    const normSearch = searchText.replace(/\s+/g, ' ').trim();
    const nIdx = normSearch ? normTarget.indexOf(normSearch) : -1;
    if (nIdx < 0) return { contextPrefix: '', contextSuffix: '' };
    return {
      contextPrefix: normTarget.slice(Math.max(0, nIdx - CONTEXT_WINDOW_CHARS), nIdx),
      contextSuffix: normTarget.slice(nIdx + normSearch.length, nIdx + normSearch.length + CONTEXT_WINDOW_CHARS),
    };
  }
  return {
    contextPrefix: target.slice(Math.max(0, idx - CONTEXT_WINDOW_CHARS), idx),
    contextSuffix: target.slice(idx + searchText.length, idx + searchText.length + CONTEXT_WINDOW_CHARS),
  };
}

/** 同 previewMsgId 正文变更后重锚定批注：精确/上下文唯一匹配 → 'anchored'；消失或歧义 → 'stale'（永不丢弃用户批注）。 */
export function reanchorPlanAnnotations(
  annotations: readonly PlanAnnotation[],
  newBody: string,
  newSig: string,
): { changed: boolean; next: PlanAnnotation[] } {
  if (annotations.length === 0) return { changed: false, next: annotations as PlanAnnotation[] };
  let changed = false;
  const plainBody = stripInlineMarkdown(newBody);
  const normBody = plainBody.replace(/\s+/g, ' ');
  const next = annotations.map((a): PlanAnnotation => {
    if (!a.selectedText) {
      if (a.status === 'anchored' && a.planContentSig === newSig) return a;
      changed = true;
      return { ...a, status: 'anchored', planContentSig: newSig };
    }
    if (a.planContentSig === newSig && a.status) return a;

    let searchTarget = newBody;
    let searchNeedle = a.selectedText;
    let occs = collectOccurrences(searchTarget, searchNeedle);
    if (occs.length === 0) {
      searchTarget = plainBody;
      occs = collectOccurrences(searchTarget, searchNeedle);
    }
    if (occs.length === 0) {
      searchTarget = normBody;
      searchNeedle = a.selectedText.replace(/\s+/g, ' ').trim();
      occs = collectOccurrences(searchTarget, searchNeedle);
    }

    if (occs.length === 1) {
      const off = occs[0]!;
      const ctx = extractAnnotationContext(searchTarget, searchNeedle, off);
      changed = true;
      return {
        ...a,
        status: 'anchored',
        contextPrefix: ctx.contextPrefix,
        contextSuffix: ctx.contextSuffix,
        planContentSig: newSig,
      };
    }

    if (occs.length > 1 && (a.contextPrefix || a.contextSuffix)) {
      let bestIdx = -1;
      let bestScore = 0;
      let tied = false;
      for (const off of occs) {
        const s = scoreContextMatch(searchTarget, off, searchNeedle.length, a.contextPrefix, a.contextSuffix);
        if (s > bestScore) {
          bestScore = s;
          bestIdx = off;
          tied = false;
        } else if (s === bestScore && s > 0) {
          tied = true;
        }
      }
      if (bestIdx >= 0 && bestScore > 0 && !tied) {
        const ctx = extractAnnotationContext(searchTarget, searchNeedle, bestIdx);
        changed = true;
        return {
          ...a,
          status: 'anchored',
          contextPrefix: ctx.contextPrefix,
          contextSuffix: ctx.contextSuffix,
          planContentSig: newSig,
        };
      }
    }

    changed = true;
    return { ...a, status: 'stale', planContentSig: newSig };
  });
  return { changed, next };
}

/** 在容器的 DOM 文本节点中查找 searchText（支持可选上下文窗口消歧），返回对应的 Range； */
export function findTextRange(
  container: DomNodeLike,
  searchText: string,
  contextPrefix?: string,
  contextSuffix?: string,
): ReturnType<DomDocumentLike['createRange']> | null {
  // R2 shared 纯净性：本文件**禁止直接碰 DOM 全局**（document/window/…）——
  // 一律走传入节点的 ownerDocument；类型也走结构化接口（不引 lib.dom）。
  const doc = container.ownerDocument;
  if (!doc) return null;
  const walker = doc.createTreeWalker(container, SHOW_TEXT);
  const nodes: DomTextLike[] = [];
  let n: DomNodeLike | null;
  while ((n = walker.nextNode())) nodes.push(n as DomTextLike);

  // 仅当无上下文消歧需求时走单节点快速精确匹配（覆盖 90% 场景）
  if (!contextPrefix && !contextSuffix) {
    for (const tn of nodes) {
      const c = tn.textContent ?? '';
      const idx = c.indexOf(searchText);
      if (idx >= 0) {
        const r = doc.createRange();
        r.setStart(tn, idx);
        r.setEnd(tn, idx + searchText.length);
        return r;
      }
    }
  }

  // 跨节点匹配：拼接所有文本字符 → 逐字符映射回 node+offset → 搜索。
  const charMap: { node: DomTextLike; offset: number }[] = [];
  let full = '';
  for (const tn of nodes) {
    const c = tn.textContent ?? '';
    for (let i = 0; i < c.length; i++) {
      charMap.push({ node: tn, offset: i });
      full += c[i];
    }
  }

  // 先精确搜索拼接后全文（含上下文消歧）
  const occs = collectOccurrences(full, searchText);
  if (occs.length > 0) {
    let idx = occs[0]!;
    if (occs.length > 1 && (contextPrefix || contextSuffix)) {
      let bestScore = -1;
      for (const off of occs) {
        const s = scoreContextMatch(full, off, searchText.length, contextPrefix, contextSuffix);
        if (s > bestScore) {
          bestScore = s;
          idx = off;
        }
      }
    }
    if (idx + searchText.length <= charMap.length) {
      const r = doc.createRange();
      r.setStart(charMap[idx]!.node, charMap[idx]!.offset);
      const e = charMap[idx + searchText.length - 1]!;
      r.setEnd(e.node, e.offset + 1);
      return r;
    }
  }

  // whitespace-normalized 降级（选区含 \n 但 DOM 无 \n 的情况）
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
  const ns = norm(searchText);
  if (!ns) return null;
  const nf = norm(full);
  const idx = nf.indexOf(ns);
  if (idx < 0) return null;

  // 建立 normalized→original 下标映射
  const nToO: number[] = [];
  let prevSpace = false;
  for (let i = 0; i < full.length; i++) {
    const isSpace = /\s/.test(full[i]!);
    if (isSpace) { if (!prevSpace) nToO.push(i); prevSpace = true; }
    else { nToO.push(i); prevSpace = false; }
  }
  // 掐掉 trim 产生的偏移
  const trimStart = full.length - full.trimStart().length;
  const trimmedNToO = nToO.filter((o) => o >= trimStart);
  if (idx + ns.length > trimmedNToO.length) return null;
  const oStart = trimmedNToO[idx]!;
  const oEnd = trimmedNToO[idx + ns.length - 1]!;
  if (oStart >= charMap.length || oEnd >= charMap.length) return null;
  const r = doc.createRange();
  r.setStart(charMap[oStart]!.node, charMap[oStart]!.offset);
  r.setEnd(charMap[oEnd]!.node, charMap[oEnd]!.offset + 1);
  return r;
}

export function clampedQuote(s: string, max = 80): string {
  return s.length > max ? cutText(s, max) + '…' : s;
}

/** Tier A 会话级计划批注注册表：会话存活期内永不 LRU 淘汰，随会话删除同步释放。 */
const annotationRegistry = new SessionScopedRegistry({ evictionPolicy: { kind: 'session-bound' } });
const annotationSessionBuckets = annotationRegistry.createMap<string, Map<string, PlanAnnotation[]>>();

function sessionKeyOfAnnotationCacheKey(cacheKey: string): string {
  const sep = cacheKey.indexOf('\0');
  return sep >= 0 ? cacheKey.slice(0, sep) : cacheKey;
}

class SessionScopedAnnotationCache implements Map<string, PlanAnnotation[]> {
  readonly [Symbol.toStringTag] = 'Map';

  get size(): number {
    let total = 0;
    for (const bucket of annotationSessionBuckets.values()) total += bucket.size;
    return total;
  }

  get(key: string): PlanAnnotation[] | undefined {
    return annotationSessionBuckets.get(sessionKeyOfAnnotationCacheKey(key))?.get(key);
  }

  has(key: string): boolean {
    return annotationSessionBuckets.get(sessionKeyOfAnnotationCacheKey(key))?.has(key) ?? false;
  }

  set(key: string, value: PlanAnnotation[]): this {
    const sid = sessionKeyOfAnnotationCacheKey(key);
    let bucket = annotationSessionBuckets.get(sid);
    if (!bucket) {
      bucket = new Map();
      annotationSessionBuckets.set(sid, bucket);
    }
    bucket.set(key, value);
    return this;
  }

  delete(key: string): boolean {
    const sid = sessionKeyOfAnnotationCacheKey(key);
    const bucket = annotationSessionBuckets.get(sid);
    if (!bucket) return false;
    const removed = bucket.delete(key);
    if (removed && bucket.size === 0) annotationSessionBuckets.delete(sid);
    return removed;
  }

  clear(): void {
    annotationRegistry.disposeAll();
  }

  forEach(callbackfn: (value: PlanAnnotation[], key: string, map: Map<string, PlanAnnotation[]>) => void, thisArg?: unknown): void {
    for (const [k, v] of this.entries()) callbackfn.call(thisArg, v, k, this);
  }

  *entries(): MapIterator<[string, PlanAnnotation[]]> {
    for (const bucket of annotationSessionBuckets.values()) {
      yield* bucket.entries();
    }
  }

  *keys(): MapIterator<string> {
    for (const bucket of annotationSessionBuckets.values()) {
      yield* bucket.keys();
    }
  }

  *values(): MapIterator<PlanAnnotation[]> {
    for (const bucket of annotationSessionBuckets.values()) {
      yield* bucket.values();
    }
  }

  [Symbol.iterator](): MapIterator<[string, PlanAnnotation[]]> {
    return this.entries();
  }
}

/** 模块级缓存：批注按 `${sessionId}\0${msgId}` 存储，组件卸载/重挂与 Tier B 压测均不丢失。 */
export const annotationCache: Map<string, PlanAnnotation[]> = new SessionScopedAnnotationCache();

/** 删除/对账清理指定会话的全部计划批注缓存（仅删目标会话，不波及兄弟/子分支）。 */
export function forgetPlanAnnotationsForSession(sessionId: string): void {
  if (!sessionId) return;
  annotationRegistry.disposeSession(sessionId);
}

/** 批注清单 → prompt 列表文本（锚定的带「」引文，自由附言直接上行）。 */
export function buildAnnotationList(annotations: PlanAnnotation[], lang: 'zh' | 'en' = 'zh'): string {
  return annotations
    .map((a, i) =>
      a.selectedText
        ? lang === 'en'
          ? `${i + 1}. "${a.selectedText}" — ${a.comment}`
          : `${i + 1}. 「${a.selectedText}」— ${a.comment}`
        : `${i + 1}. ${a.comment}`,
    )
    .join('\n');
}

/** 忙拒（4009 session_busy）退避重投的默认节奏：累计约 37s。
 *
 *  用途：计划批注重审时先把挂起的计划审批卡答掉/中断旧回合，再把批注 prompt
 *  送进引擎 —— 回合收尾是异步的（cancel 只是转发中断、turn.ended 后
 *  status 才回落），此窗口内 session.send 必被 4009 拒。两端同源：判定「忙」
 *  由调用方注入（各端 RpcError 类不同），本函数只负责退避与放弃时机。 */
export const BUSY_RETRY_DELAYS_MS = [600, 1200, 2000, 3000, 4000, 5000, 5000, 5000, 5000, 5000];

/** 按给定节奏重投；仅当 isBusy(err) 为真才退避重试，其余错误立即上抛。
 *  节奏耗尽后抛最后一次错误（不静默）。 */
export async function retryWhileBusy<T>(
  attempt: () => Promise<T>,
  isBusy: (err: unknown) => boolean,
  delaysMs: readonly number[] = BUSY_RETRY_DELAYS_MS,
  /** 总时长上限（毫秒；含每次 attempt 自身的耗时）。缺省 45s —— 超过就不再等，
   *  把「引擎还在收尾」如实告诉用户，而不是让按钮假死数分钟。 */
  totalBudgetMs = 45_000,
): Promise<T> {
  const deadline = Date.now() + totalBudgetMs;
  let lastErr: unknown;
  for (let i = 0; i <= delaysMs.length; i += 1) {
    try {
      return await attempt();
    } catch (err) {
      lastErr = err;
      const delay = delaysMs[i];
      if (!isBusy(err) || delay === undefined) throw err;
      if (Date.now() + delay > deadline) throw err;
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/** 「计划评审面」判据（两端唯一真源）——决定是否挂批注 UI / 升格大抽屉。
 *
 *  三种承载形态（全引擎穷举，见 AGENTS 与 engineCapabilities）：
 *  1. `planReview`：claude / kimi 的审批卡（引擎原生 ExitPlanMode 类）；
 *  2. `planDocument`：opencode plan_exit 合成卡（**当前为死路径**，保留兜底）；
 *  3. `planReviewIntent`：dsh 的计划评审提问卡 —— dsh 刻意不置 planReview
 *     （避免 planDoc 合成造出假实施按钮），由适配器按引擎的
 *     `intent.kind === 'plan-review'` 显式置位。
 *
 *  **严禁用标题字符串匹配**：标题是 `L()` 本地化产物（主进程语言二选一），
 *  且 kimi 的 `displayView` 也复用「计划评审」文案 —— 文案漂移/撞名都会静默误判。
 *  判据只认结构位。 */
export function isPlanReviewSurface(card: {
  planReview?: boolean;
  planDocument?: boolean;
  planReviewIntent?: boolean;
}): boolean {
  return Boolean(card.planReview || card.planDocument || card.planReviewIntent);
}

/** 「计划重审可携带批注/附言」的引擎集合（双端唯一真源，**逐字冻结**）。
 *
 *  ⚠ 不得复用 `engineSupportsAskUserFreeText`：其 native 集另含 codex / omp，
 *  误用会把 omp 拉进 reject+note 通道。
 *  - dsh 在移动端走 note-only（optionId=null）纯 custom，传输差异留在端内，不进谓词。 */
export function planReviewCarriesNote(engine: string | undefined): boolean {
  return engineManifest(engine)?.planReviewCarriesNote === true;
}

/** 该引擎在移动端计划审批拒绝/批注重审时是否走 note-only（optionId=null）通道。 */
export function planReviewUsesNoteOnlySubmit(engine: string | undefined): boolean {
  return enginePlanReviewNoteStrategy(engine) === 'note-only';
}

