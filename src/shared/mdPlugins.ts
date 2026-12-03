/**
 * mdPlugins — Markdown 管线里可跨端共享的**纯逻辑内核**（零平台/零三方依赖）。
 *
 * 为什么只下沉内核：两端各自的 `mdPlugins.ts` 还要 import remark/rehype 插件实例
 * （remark-gfm / remark-math / rehype-katex …），那是**渲染栈接线**而不是纯逻辑，
 * 放进 shared 会破坏「shared 只依赖自身」的纯净性边界（脚本 R2 强制）。
 * 因此本文件只收敛**两端必须一致**的两个内核，并都由两端各自挂载：
 *  - `remarkMathNormalize`：把未空行独立成块的 `$$…$$` 提升为 display 块；
 *  - `rehypeCodeContext`：为行内 `<code>` 标注拉丁上下文（契约 ⑨ 校准）。
 * 两者原实现都走 unist-util-visit（三方依赖），此处改为**等价的内置树遍历**
 * （逐字节对拍旧实现验证通过），这也是移动端得以补齐同一校准能力的前提。
 */

/** 最小结构化的 mdast 节点（只取本内核用到的字段，避免引入 mdast 类型依赖）。 */
export interface MathNodeLike {
  type?: string;
  value?: string;
  position?: { start?: { offset?: number }; end?: { offset?: number } };
  data?: { hProperties?: Record<string, unknown> } & Record<string, unknown>;
  children?: unknown;
}

/** 识别双美元符号 `$$...$$`。
 *  当大模型输出 `说明：$$E=mc^2$$`（未空行独立成块）时，CommonMark / remark-math
 *  默认会把其退化为 inlineMath，导致缺失 displaystyle 大符号排版与独立块级滚动容器。
 *  本插件自动将 `$$` 包裹的公式提升为 `math-display`，保证公式居中与窄屏横向静默滚动。 */
export function remarkMathNormalize(): (tree: unknown) => void {
  const fix = (node: MathNodeLike): void => {
    if (node.type !== 'inlineMath') return;
    const start = node.position?.start?.offset;
    const end = node.position?.end?.offset;
    if (typeof start !== 'number' || typeof end !== 'number') return;
    const span = end - start;
    const valLen = (node.value ?? '').length;
    if (span < valLen + 4) return;
    const data = node.data ?? {};
    const hProps = data.hProperties ?? {};
    hProps.className = ['language-math', 'math-display'];
    data.hProperties = hProps;
    node.data = data;
  };
  // 深度优先遍历：与 unist-util-visit(tree, 'inlineMath', cb) 对本内核等价
  // （回调只做节点原地改写，不依赖访问顺序）。
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    const n = node as MathNodeLike;
    fix(n);
    const kids = n.children;
    if (Array.isArray(kids)) for (const kid of kids) walk(kid);
  };
  return (tree: unknown) => walk(tree);
}

// ----------------------------------------------------------------- 行内代码上下文

/** 最小结构化的 hast 节点（只取本插件用到的字段，避免引入 hast 类型依赖）。 */
export interface HastNodeLike {
  type?: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: unknown[];
}

// CJK Unified Ideographs + Extension A/B + CJK Compat Ideographs
// + Hangul Syllables + Kana + Bopomofo + 全角标点（，。！？：；（）「」等）
// — 覆盖日常中日韩混排；全角标点虽非汉字，但语境上属于 CJK 行文
const CJK_RE =
  /[\u2E80-\u2FFF\u3000-\u303F\u3040-\u309F\u30A0-\u30FF\u3100-\u312F\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFF60\u2014\u2018\u2019\u201C\u201D\u2026]/;

/** 递归提取元素子树中最左/最右的文本字符 */
function deepChar(node: HastNodeLike, side: 'left' | 'right'): string | undefined {
  if (node.type === 'text') {
    const v = node.value ?? '';
    const trimmed = side === 'left' ? v.trimEnd() : v.trimStart();
    if (!trimmed) return undefined;
    return side === 'left' ? trimmed[trimmed.length - 1] : trimmed[0];
  }
  if (node.type === 'element' && Array.isArray(node.children) && node.children.length) {
    const kids = side === 'left' ? [...node.children].reverse() : node.children;
    for (const kid of kids) {
      if (!kid || typeof kid !== 'object') continue;
      const k = kid as HastNodeLike;
      if (k.type === 'text' || k.type === 'element') {
        const ch = deepChar(k, side);
        if (ch !== undefined) return ch;
      }
    }
  }
  return undefined;
}

/** 在 siblings 中从 start 向指定方向找最近的非空文本字符 */
function findNearest(siblings: unknown[], start: number, dir: -1 | 1): { found: boolean; cjk: boolean } {
  for (let i = start; dir === -1 ? i >= 0 : i < siblings.length; i += dir) {
    const raw = siblings[i];
    if (!raw || typeof raw !== 'object') continue;
    const sib = raw as HastNodeLike;
    if (sib.type !== 'text' && sib.type !== 'element') continue;
    const ch = deepChar(sib, dir === -1 ? 'left' : 'right');
    if (ch !== undefined) return { found: true, cjk: CJK_RE.test(ch) };
  }
  return { found: false, cjk: false };
}

/**
 * rehype 插件：为行内 code 标记语种上下文。
 *
 * 遍历 hast 树，对每个不在 pre 内的 code 节点，检测左右邻居文本是否含 CJK 字符。
 * 若两侧邻居均为纯拉丁（无 CJK），加 code-latin-ctx class，CSS 侧用更小的
 * vertical-align 对齐拉丁行文视心。零 DOM 开销——在 markdown AST→HTML 阶段完成。
 *
 * 实现说明：原桌面实现走 unist-util-visit（三方依赖），下沉到 shared 后改为
 * **内置深度优先遍历 + pre 子树剪枝**，与 visit(tree,'element',cb) + SKIP 等价
 * （迁移前已用同一语料对拍旧实现逐字节验证）；这也是移动端补齐同一校准能力的前提。
 */
export function rehypeCodeContext(): (tree: unknown) => void {
  const walk = (node: unknown, parent: HastNodeLike | undefined): void => {
    if (!node || typeof node !== 'object') return;
    const n = node as HastNodeLike;
    if (n.type === 'element') {
      // 围栏代码块整棵子树跳过（等价 visit 的 SKIP）
      if (n.tagName === 'pre') return;
      if (n.tagName === 'code' && parent?.tagName !== 'pre') {
        const siblings = parent?.children;
        if (Array.isArray(siblings)) {
          const idx = siblings.indexOf(node);
          if (idx >= 0) {
            const left = findNearest(siblings, idx - 1, -1);
            const right = findNearest(siblings, idx + 1, 1);
            // 两侧都有邻居且均非 CJK → 纯拉丁上下文；
            // 单侧有邻居且非 CJK（另一侧是行首/尾）→ 也视为拉丁上下文
            const anyCjk = (left.found && left.cjk) || (right.found && right.cjk);
            if (!anyCjk && (left.found || right.found)) {
              const props = (n.properties ??= {});
              const cls = (props.className ?? []) as string[];
              cls.push('code-latin-ctx');
              props.className = cls;
            }
          }
        }
      }
    }
    const kids = n.children;
    if (Array.isArray(kids)) for (const k of kids) walk(k, n);
  };
  return (tree: unknown) => walk(tree, undefined);
}

// ------------------------------------------------------------ 文件预览 HTML 清洗契约

export type MdSanitizePropertyDef =
  | string
  | [string, ...Array<string | boolean | number | RegExp | null | undefined>];

/** 最小结构化的 hast-util-sanitize Schema 形态（避免 shared 引入三方类型依赖，守住 R2 纯净性）。 */
export interface MdSanitizeSchemaLike {
  tagNames?: string[] | null;
  strip?: string[] | null;
  attributes?: Record<string, MdSanitizePropertyDef[]> | null;
  protocols?: Record<string, string[] | null | undefined> | null;
}

const DRIVE_PROTOCOLS: readonly string[] = Array.from({ length: 26 }, (_, i) => [
  String.fromCharCode(97 + i),
  String.fromCharCode(65 + i),
]).flat();

const uniqStrings = (items: ReadonlyArray<string>): string[] => [...new Set(items)];

/**
 * 为「磁盘 .md 文件预览」生成安全 HTML 清洗 Schema（双端唯一真源）：
 *  - 基于 rehype-sanitize 的 GitHub defaultSchema，保留常见 README 排版标签与属性
 *    （div/p/table/td/th/details/summary/sub/sup/img/a 的 align/width/height 等），
 *    同时剥离 <script>/<style>/<noscript>/<template>/<textarea>（含正文）与 on* 事件、
 *    javascript:/vbscript:/data: 协议；
 *  - 放行 `math-inline` / `math-display` 类名，确保先 sanitize 再跑 rehypeKatex 时
 *    `$...$` 与 `$$...$$`（含 remarkMathNormalize 提升的块）不被误洗掉；
 *  - href / src 放行 `file:` 与单字母 Windows 盘符（`D:/...`），与 markdownUrlTransform 同口径。
 */
export function buildMdFileSanitizeSchema<T extends MdSanitizeSchemaLike>(base: T): T {
  const baseAttrs = base.attributes ?? {};
  const baseCodeAttrs = (baseAttrs.code ?? []).filter(
    (entry) => !(Array.isArray(entry) && entry[0] === 'className'),
  );
  const baseImgAttrs = baseAttrs.img ?? [];
  const baseProtocols = base.protocols ?? {};

  return {
    ...base,
    tagNames: uniqStrings([...(base.tagNames ?? []), 'center', 'u']),
    strip: uniqStrings([...(base.strip ?? ['script']), 'style', 'noscript', 'template', 'textarea']),
    attributes: {
      ...baseAttrs,
      code: [...baseCodeAttrs, ['className', /^language-./, 'math-inline', 'math-display']],
      img: [...baseImgAttrs, ['loading', 'lazy', 'eager']],
    },
    protocols: {
      ...baseProtocols,
      href: uniqStrings([...(baseProtocols.href ?? ['http', 'https', 'mailto']), 'tel', 'file', 'vscode', ...DRIVE_PROTOCOLS]),
      src: uniqStrings([...(baseProtocols.src ?? ['http', 'https']), 'file', ...DRIVE_PROTOCOLS]),
    },
  };
}
