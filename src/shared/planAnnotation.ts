/**
 * planAnnotation — 计划批注的共享模型与 DOM 定位（桌面 PlanDocPanel / 手机端 ApprovalCard 同源真源）。
 *
 * 选区弹窗、序号徽章、高亮矩形、重审 prompt 组装两端语义完全一致：
 *  - 批注要么锚定在选中文字（selectedText 非空），要么是自由附言（selectedText 为空串）；
 *  - 「根据批注重审方案」把清单组装成 prompt，按引擎走 claude deny-message / 其余引擎应答后补发。
 */

import { cutText } from './text';
import { engineManifest, enginePlanReviewNoteStrategy } from './engines';

export interface PlanAnnotation {
  id: string;
  /** 锚定的选中文字；自由附言（底部输入框直填）为空串。 */
  selectedText: string;
  comment: string;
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

/** 在容器的 DOM 文本节点中查找 searchText，返回对应的 Range； */
export function findTextRange(
  container: DomNodeLike,
  searchText: string,
): ReturnType<DomDocumentLike['createRange']> | null {
  // R2 shared 纯净性：本文件**禁止直接碰 DOM 全局**（document/window/…）——
  // 一律走传入节点的 ownerDocument；类型也走结构化接口（不引 lib.dom）。
  const doc = container.ownerDocument;
  if (!doc) return null;
  const walker = doc.createTreeWalker(container, SHOW_TEXT);
  const nodes: DomTextLike[] = [];
  let n: DomNodeLike | null;
  while ((n = walker.nextNode())) nodes.push(n as DomTextLike);

  // 精确匹配（单节点 —— 覆盖 90% 场景）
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

  // 先精确搜索拼接后全文
  let idx = full.indexOf(searchText);
  if (idx >= 0 && idx + searchText.length <= charMap.length) {
    const r = doc.createRange();
    r.setStart(charMap[idx]!.node, charMap[idx]!.offset);
    const e = charMap[idx + searchText.length - 1]!;
    r.setEnd(e.node, e.offset + 1);
    return r;
  }

  // whitespace-normalized 降级（选区含 \n 但 DOM 无 \n 的情况）
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
  const ns = norm(searchText);
  if (!ns) return null;
  const nf = norm(full);
  idx = nf.indexOf(ns);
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

/** 模块级缓存：批注按 sessionId+text 存储，组件卸载/重挂不丢失。 */
export const annotationCache = new Map<string, PlanAnnotation[]>();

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

