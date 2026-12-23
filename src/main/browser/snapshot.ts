/**
 * snapshot / find 纯函数层 —— 无 electron/playwright 依赖（vitest 直测）。
 *
 * 设计见：
 * - chrome-devtools-mcp TextSnapshot：uid 以 `${loaderId}_${backendNodeId}`
 *   键控复用（UidRegistry），跨快照稳定，每轮快照清理已消失节点（prune）；
 *   非 interesting 节点不渲染但其子节点原层级提升（hoist），保持树可读；
 * - playwright-mcp browser_find：只对最近一次快照文本做行级搜索，
 *   回匹配行 ±context 行，避免大页面整份快照回灌。
 *
 * CDP 数据采集（Accessibility.getFullAXTree / DOM.getDocument）在
 * BrowserService 完成并折算为本文件的 SnapNode；本文件只做纯数据处理。
 */

import { cutText } from '@shared/text';

// ---------------------------------------------------------- uid 注册表

export interface UidFingerprint {
  role: string;
  tagName?: string;
  name?: string;
  inputType?: string;
}

/**
 * uid ↔ `${loaderId}_${backendNodeId}` 双向注册表：
 * 同一节点跨快照复用同一 uid（getOrAssign）；每轮快照以「本轮全量遍历到的
 * key 集合」prune 掉已消失节点；导航产生新 loaderId，旧 uid 自然失效。
 */
export class UidRegistry {
  private keyToUid = new Map<string, number>();
  private uidToKey = new Map<number, string>();
  private fingerprints = new Map<number, UidFingerprint>();
  private next = 1;

  getOrAssign(key: string): number {
    const hit = this.keyToUid.get(key);
    if (hit !== undefined) return hit;
    const uid = this.next++;
    this.keyToUid.set(key, uid);
    this.uidToKey.set(uid, key);
    return uid;
  }

  resolve(uid: number): string | undefined {
    return this.uidToKey.get(uid);
  }

  setFingerprint(uid: number, fp: UidFingerprint): void {
    this.fingerprints.set(uid, fp);
  }

  fingerprintOf(uid: number): UidFingerprint | undefined {
    return this.fingerprints.get(uid);
  }

  /** 清理本轮快照中未出现的节点（每轮快照一次）；返回清理条数。 */
  prune(seen: Set<string>): number {
    let removed = 0;
    for (const [key, uid] of this.keyToUid) {
      if (seen.has(key)) continue;
      this.keyToUid.delete(key);
      this.uidToKey.delete(uid);
      this.fingerprints.delete(uid);
      removed++;
    }
    return removed;
  }

  /** 导出供跨连接持久化（CDP 页面全局）；不包含任何业务正文或敏感值。 */
  exportEntries(): Array<{ uid: number; key: string; fingerprint: UidFingerprint }> {
    const out: Array<{ uid: number; key: string; fingerprint: UidFingerprint }> = [];
    for (const [uid, key] of this.uidToKey) {
      const fingerprint = this.fingerprints.get(uid) ?? { role: 'unknown', name: '', inputType: undefined };
      out.push({ uid, key, fingerprint });
    }
    return out;
  }

  /** 恢复先前页面的 uid 身份；保留单调递增 next，避免旧 uid 被复用给新节点。 */
  restoreEntries(entries: readonly { uid: number; key: string; fingerprint: UidFingerprint }[]): void {
    for (const entry of entries) {
      if (!Number.isSafeInteger(entry.uid) || entry.uid <= 0 || typeof entry.key !== 'string' || !entry.key) continue;
      if (this.keyToUid.has(entry.key) || this.uidToKey.has(entry.uid)) continue;
      this.keyToUid.set(entry.key, entry.uid);
      this.uidToKey.set(entry.uid, entry.key);
      this.fingerprints.set(entry.uid, entry.fingerprint);
      if (entry.uid >= this.next) this.next = entry.uid + 1;
    }
  }

  /** 下一个待分配 uid（供跨连接 / 跨页面加载持久化单调水位）。 */
  exportNext(): number {
    return this.next;
  }

  /** 抬高单调水位，防止页面重载或新连接后从 1 重排撞上旧 uid。 */
  reserveNext(next: number): void {
    if (Number.isSafeInteger(next) && next > this.next) this.next = next;
  }

  clear(): void {
    this.keyToUid.clear();
    this.uidToKey.clear();
    this.fingerprints.clear();
  }

  get size(): number {
    return this.keyToUid.size;
  }
}

// ---------------------------------------------------------- 快照节点模型

export interface SnapNodeBox {
  x: number;
  y: number;
  width: number;
  height: number;
  offscreen?: boolean;
}

/** 折算后的可访问性树节点（value 已在采集侧剥离敏感内容）。 */
export interface SnapNode {
  /** `${loaderId}_${backendNodeId}` 或 `${frameId}@${loaderId}_${backendNodeId}` 唯一键；纯静态节点可缺（无 uid）。 */
  key?: string;
  role: string;
  name: string;
  /** 输入类元素的当前值；password 元素在采集侧一律剥离为 undefined。 */
  value?: string;
  /** 采集侧判定的敏感输入（password/受保护字段）；用于审批豁免与卡片高亮。 */
  sensitive?: boolean;
  /** 视口 CSS px 包围盒（boxes=true 时填充）。 */
  box?: SnapNodeBox;
  /** 内置浏览器点选 / 批注高亮标记。 */
  picked?: boolean;
  annotated?: boolean;
  /** AX 属性（渲染时再经 ATTR_WHITELIST 过滤）。 */
  attrs: Record<string, string | number | boolean>;
  children: SnapNode[];
}

/** 无信息量的容器角色（interestingOnly 时丢弃、子节点提升）。 */
const IGNORED_ROLES = new Set(['none', 'generic', 'InlineTextBox', 'LineBreak']);

/** 交互角色：即使无名也保留（引擎要点/填的目标）。 */
const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox',
  'listbox', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option',
  'slider', 'spinbutton', 'switch', 'tab', 'treeitem',
]);

/** 渲染属性白名单（其余 AX 属性一律不下发）。 */
export const ATTR_WHITELIST = new Set([
  'checked', 'pressed', 'selected', 'disabled', 'expanded', 'required',
  'readonly', 'focused', 'focusable', 'level', 'autocomplete', 'placeholder',
  'valuemin', 'valuemax', 'valuetext', 'orientation', 'modal', 'current',
  'haspopup', 'invalid', 'multiselectable', 'description', 'roledescription',
  'ariaHidden', 'controls',
]);

const INTERACTIVE_ARIA_ATTRS = ['expanded', 'checked', 'selected', 'pressed', 'haspopup', 'controls'];

/** interestingOnly 判定：非容器角色 +（有名 / 交互角色 / 有状态属性），容器角色带交互 ARIA/value 时也保留。 */
export function isInteresting(node: SnapNode): boolean {
  if (IGNORED_ROLES.has(node.role)) {
    if (node.value !== undefined && node.value !== '') return true;
    return INTERACTIVE_ARIA_ATTRS.some((k) => {
      const v = node.attrs[k];
      return v !== undefined && v !== false && v !== '';
    });
  }
  if (INTERACTIVE_ROLES.has(node.role)) return true;
  if (node.name.trim().length > 0) return true;
  return Object.values(node.attrs).some((v) => v !== false && v !== '');
}

/** password 元素判定（AX protected 属性或 DOM type=password）——命中即剥离 value。 */
export function isPasswordField(inputType: string | undefined, axProtected: unknown): boolean {
  if ((inputType ?? '').toLowerCase() === 'password') return true;
  return axProtected === true || axProtected === 'true' || axProtected === 1;
}

// ---------------------------------------------------------- 快照渲染

export interface RenderOptions {
  /** 最大渲染层级（缩进级，0 = 只渲染根行）。 */
  depth?: number;
  /** 只渲染该 uid 的子树（元素失效时返回提示文本）。 */
  targetUid?: number;
  /** 只渲染 interesting 节点（默认 true）。 */
  interestingOnly?: boolean;
  /** 在每行附带视口 CSS px 包围盒 [box=x,y,w,h]（及 [offscreen]）。 */
  showBoxes?: boolean;
  /** 输出字符硬上限（超限截断并附 page_info 提示）。 */
  maxChars: number;
  /** 单属性值字符上限。 */
  valueMaxChars: number;
  /** 0-based 起始行偏移（分页读取大型页面快照用，默认 0）。 */
  offset?: number;
  /** 内部完整检索底稿字符上限（供 find 命中截断区域之后的节点）。 */
  fullMaxChars?: number;
  /** 显式附带空输入值（value=""，password 除外）。 */
  includeValues?: boolean;
}

const TEXT_PRUNABLE_PARENT_ROLES = new Set([
  'button', 'link', 'heading', 'tab', 'menuitem', 'menuitemcheckbox',
  'menuitemradio', 'checkbox', 'radio', 'switch', 'option', 'treeitem',
]);

function normText(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/** 交互/命名父节点已通过 name 表达完整文案且子级仅是纯重复 StaticText 时剪除冗余子行（节省 30-40% token）。 */
export function hasRedundantStaticTextChildren(node: SnapNode): boolean {
  if (!TEXT_PRUNABLE_PARENT_ROLES.has(node.role)) return false;
  const parentName = normText(node.name);
  if (!parentName || node.children.length === 0) return false;
  const parts: string[] = [];
  for (const child of node.children) {
    if (
      child.role !== 'StaticText' ||
      child.children.length > 0 ||
      child.picked ||
      child.annotated ||
      Object.keys(child.attrs).length > 0
    ) {
      return false;
    }
    const text = normText(child.name);
    if (text) parts.push(text);
  }
  return parts.length > 0 && normText(parts.join(' ')) === parentName;
}

export interface RenderResult {
  text: string;
  truncated: boolean;
  renderedNodes: number;
  totalLines: number;
  startLine: number;
  endLine: number;
  nextOffset?: number;
  fullText?: string;
  fullTruncated?: boolean;
  staleTargetUid?: number;
}

const SNAPSHOT_MAX_COLLECTED_LINES = 25_000;

export const SNAPSHOT_TRUNCATED_HINT =
  'page_info: snapshot hit the character budget and was truncated; scroll_page then re-snapshot, use find on the latest snapshot, or pass target (uid) to snapshot a subtree only.';

/** 按 uid 定位子树根（uid 失效返回 undefined）。 */
export function findSubtreeByUid(roots: SnapNode[], registry: UidRegistry, uid: number): SnapNode | undefined {
  const key = registry.resolve(uid);
  if (!key) return undefined;
  const stack = [...roots];
  while (stack.length) {
    const node = stack.pop()!;
    if (node.key === key) return node;
    stack.push(...node.children);
  }
  return undefined;
}

/**
 * 渲染缩进文本树：`uid=N role "name" attr=...`。
 * - 非 interesting 节点不占行，子节点保持原缩进提升渲染；
 * - depth 作用于渲染后层级；uid 复用注册表（渲染不再新分配，分配在采集遍历
 *   全量完成 —— depth/target 截掉的节点 uid 依旧稳定）。
 */
export function renderSnapshot(roots: SnapNode[], registry: UidRegistry, opts: RenderOptions): RenderResult {
  const interestingOnly = opts.interestingOnly ?? true;
  let renderRoots = roots;
  if (opts.targetUid !== undefined) {
    const sub = findSubtreeByUid(roots, registry, opts.targetUid);
    if (!sub) {
      return {
        text: `page_info: target uid=${opts.targetUid} is stale (page changed); take a fresh snapshot.`,
        staleTargetUid: opts.targetUid,
        truncated: false,
        renderedNodes: 0,
        totalLines: 0,
        startLine: 0,
        endLine: 0,
      };
    }
    renderRoots = [sub];
  }

  const allLines: string[] = [];
  let lineCapHit = false;

  const visit = (node: SnapNode, level: number): void => {
    if (lineCapHit) return;
    if (opts.depth !== undefined && level > opts.depth) return;
    const keep = !interestingOnly || isInteresting(node);
    let nextLevel = level;
    if (keep) {
      if (allLines.length >= SNAPSHOT_MAX_COLLECTED_LINES) {
        lineCapHit = true;
        return;
      }
      const line = `${'  '.repeat(level)}${formatLine(node, registry, opts.valueMaxChars, opts.showBoxes === true, opts.includeValues === true)}`;
      allLines.push(line);
      nextLevel = level + 1;
    }
    if (keep && interestingOnly && hasRedundantStaticTextChildren(node)) return;
    for (const child of node.children) visit(child, nextLevel);
  };
  for (const root of renderRoots) visit(root, 0);

  const totalLines = allLines.length;
  const startLine = Math.max(0, Math.floor(opts.offset ?? 0));
  let fullText: string | undefined;
  let fullTruncated = false;
  if (opts.fullMaxChars && opts.fullMaxChars > 0) {
    const fullLines: string[] = [];
    let fullChars = 0;
    for (const line of allLines) {
      if (fullChars + line.length + 1 > opts.fullMaxChars) {
        fullTruncated = true;
        break;
      }
      fullLines.push(line);
      fullChars += line.length + 1;
    }
    if (lineCapHit) fullTruncated = true;
    fullText = fullLines.join('\n');
  }

  if (startLine > 0 && startLine >= totalLines) {
    return {
      text: `page_info: snapshot offset=${startLine} is past the end (${totalLines} lines total).`,
      truncated: false,
      renderedNodes: 0,
      totalLines,
      startLine,
      endLine: totalLines,
      ...(fullText !== undefined ? { fullText } : {}),
      ...(fullTruncated ? { fullTruncated: true } : {}),
    };
  }

  const lines: string[] = [];
  let total = 0;
  let truncated = false;
  for (let i = startLine; i < totalLines; i++) {
    let line = allLines[i]!;
    if (lines.length === 0 && line.length + 1 > opts.maxChars) {
      // 保证单行超限时至少前进一步，避免 offset 分页卡死在原地
      line = opts.maxChars > 0 ? cutText(line, opts.maxChars) : "";
      lines.push(line);
      total += line.length + 1;
      truncated = true;
      break;
    }
    if (total + line.length + 1 > opts.maxChars) {
      truncated = true;
      break;
    }
    lines.push(line);
    total += line.length + 1;
  }
  const endLine = startLine + lines.length;
  if (endLine < totalLines || lineCapHit) truncated = true;
  const nextOffset = endLine < totalLines && lines.length > 0 ? endLine : undefined;

  let text = lines.join('\n');
  if (truncated) text += `\n${SNAPSHOT_TRUNCATED_HINT}`;
  return {
    text,
    truncated,
    renderedNodes: lines.length,
    totalLines,
    startLine,
    endLine,
    ...(nextOffset !== undefined ? { nextOffset } : {}),
    ...(fullText !== undefined ? { fullText } : {}),
    ...(fullTruncated ? { fullTruncated: true } : {}),
  };
}

const EMPTY_VALUE_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']);

/** 单行格式：`uid=N role "name" value="..." attr=...`（属性白名单 + 单值截断）。 */
function formatLine(
  node: SnapNode,
  registry: UidRegistry,
  valueMaxChars: number,
  showBoxes = false,
  includeValues = false,
): string {
  const parts: string[] = [];
  if (node.key) parts.push(`uid=${registry.getOrAssign(node.key)}`);
  parts.push(node.role || 'node');
  if (node.name) parts.push(`"${escapeStr(truncateValue(node.name, valueMaxChars * 2))}"`);
  if (!node.sensitive && node.value !== undefined && (node.value !== '' || includeValues)) {
    parts.push(`value="${escapeStr(truncateValue(node.value, valueMaxChars))}"`);
  } else if (includeValues && !node.sensitive && node.value === undefined && EMPTY_VALUE_ROLES.has(node.role)) {
    parts.push('value=""');
  }
  for (const [k, v] of Object.entries(node.attrs)) {
    if (!ATTR_WHITELIST.has(k)) continue;
    if (typeof v === 'string') parts.push(`${k}="${escapeStr(truncateValue(v, valueMaxChars))}"`);
    else parts.push(`${k}=${String(v)}`);
  }
  if (node.picked) parts.push('[picked]');
  if (node.annotated) parts.push('[annotated]');
  if (showBoxes && node.box) {
    parts.push(
      `[box=${Math.round(node.box.x)},${Math.round(node.box.y)},${Math.round(node.box.width)},${Math.round(node.box.height)}]`,
    );
    if (node.box.offscreen) parts.push('[offscreen]');
  }
  return parts.join(' ');
}

function escapeStr(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, '\\n');
}

function truncateValue(value: string, max: number): string {
  const cut = cutText(value, max);
  return cut.length === value.length ? value : `${cut}…`;
}

// ---------------------------------------------------------- 快照内搜索（find）

export interface FindResult {
  text: string;
  matches: number;
}

/**
 * find 命中行的祖先路径：从命中行向上逐级找「更小缩进的最近一行」（跳过 `#`
 * 头行/page_info 提示行等非树行），拼成 `根行 > … > 父行`（每段去缩进、截断到
 * segMaxChars）。命中行本身是顶级树行或非树行（无祖先）时返回 undefined。
 */
export function ancestorPath(
  lines: string[],
  hitIndex: number,
  segMaxChars = 40,
): string | undefined {
  const hit = lines[hitIndex];
  if (hit === undefined) return undefined;
  let indent = treeIndent(hit);
  if (indent <= 0) return undefined;
  const segs: string[] = [];
  for (let i = hitIndex - 1; i >= 0; i--) {
    const li = treeIndent(lines[i]!);
    if (li < 0 || li >= indent) continue;
    segs.unshift(truncateValue(lines[i]!.slice(li), segMaxChars));
    indent = li;
    if (li === 0) break;
  }
  return segs.length ? segs.join(' > ') : undefined;
}

/** 树行缩进（行首空格数）；`#` 头行 / page_info 提示行 / 空行返回 -1（非树行，不作祖先）。 */
function treeIndent(line: string): number {
  if (!line.trim() || line.startsWith('#') || line.startsWith('page_info:'))
    return -1;
  const m = /^ */.exec(line);
  return m ? m[0].length : 0;
}

/**
 * 对最近一次快照文本做行级搜索（text=大小写不敏感子串 / regex=RegExp('i')，
 * 非法正则抛错由调用方转为用户可读错误），回匹配行 ±contextLines 行，
 * 相邻区间合并、以 `...` 分隔；每段区间开头补一行 `path: 根 > … > 父`
 * 祖先路径（命中行无祖先时省略），整体受 maxChars 约束。
 */
export function searchSnapshot(
  snapshot: string,
  query: string,
  opts: { regex?: boolean; contextLines?: number; maxChars: number },
): FindResult {
  const lines = snapshot.split('\n');
  const context = opts.contextLines ?? 3;
  let matcher: (line: string) => boolean;
  if (opts.regex) {
    const re = new RegExp(query, 'i');
    matcher = (line) => re.test(line);
  } else {
    const q = query.toLowerCase();
    matcher = (line) => line.toLowerCase().includes(q);
  }

  const hits: number[] = [];
  lines.forEach((line, i) => {
    if (matcher(line)) hits.push(i);
  });
  if (!hits.length) return { text: '', matches: 0 };

  // 区间合并；hit 记录区间首个命中行（祖先路径从它向上推）。
  const ranges: Array<{ lo: number; hi: number; hit: number }> = [];
  for (const i of hits) {
    const lo = Math.max(0, i - context);
    const hi = Math.min(lines.length - 1, i + context);
    const last = ranges[ranges.length - 1];
    if (last && lo <= last.hi + 1) last.hi = Math.max(last.hi, hi);
    else ranges.push({ lo, hi, hit: i });
  }

  const chunks: string[] = [];
  let total = 0;
  let truncated = false;
  ranges.forEach(({ lo, hi, hit }, idx) => {
    if (truncated) return;
    const path = ancestorPath(lines, hit);
    const chunk = `${idx > 0 ? '...\n' : ''}${path ? `path: ${path}\n` : ''}${lines.slice(lo, hi + 1).join('\n')}`;
    if (total + chunk.length > opts.maxChars) {
      truncated = true;
      return;
    }
    chunks.push(chunk);
    total += chunk.length;
  });

  let text = chunks.join('\n');
  if (truncated) text += '\n…[more matches omitted; refine the query to narrow down]';
  return { text, matches: hits.length };
}
