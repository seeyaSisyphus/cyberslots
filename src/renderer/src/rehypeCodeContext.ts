/**
 * rehype 插件：为行内 `<code>` 标记语种上下文。
 *
 * 遍历 hast 树，对每个不在 `<pre>` 内的 `<code>` 节点，检测左右邻居文本
 * 是否含 CJK 字符。若两侧邻居均为纯拉丁（无 CJK），加 `code-latin-ctx`
 * class，CSS 侧用更小的 `vertical-align` 对齐拉丁行文视心。
 *
 * 零 DOM 开销——在 markdown AST→HTML 转换阶段完成，不增加运行时监听。
 */

import type { Root, Element, Text } from 'hast';
import { visit, SKIP } from 'unist-util-visit';

// CJK Unified Ideographs + Extension A/B + CJK Compat Ideographs
// + Hangul Syllables + Kana + Bopomofo + 全角标点（，。！？：；（）「」等）
// — 覆盖日常中日韩混排；全角标点虽非汉字，但语境上属于 CJK 行文
const CJK_RE =
  /[\u2E80-\u2FFF\u3000-\u303F\u3040-\u309F\u30A0-\u30FF\u3100-\u312F\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFF60\u2014\u2018\u2019\u201C\u201D\u2026]/;

/** 递归提取元素子树中最左/最右的文本字符 */
function deepChar(
  node: Element | Text,
  side: 'left' | 'right',
): string | undefined {
  if (node.type === 'text') {
    const trimmed =
      side === 'left' ? node.value.trimEnd() : node.value.trimStart();
    if (!trimmed) return undefined;
    return side === 'left' ? trimmed[trimmed.length - 1] : trimmed[0];
  }
  if (node.type === 'element' && node.children.length) {
    const kids =
      side === 'left' ? [...node.children].reverse() : node.children;
    for (const kid of kids) {
      if (kid.type === 'text' || kid.type === 'element') {
        const ch = deepChar(kid as Element | Text, side);
        if (ch !== undefined) return ch;
      }
    }
  }
  return undefined;
}

/** 在 siblings 中从 start 向指定方向找最近的非空文本字符 */
function findNearest(
  siblings: (Element | Text | { type: string })[],
  start: number,
  dir: -1 | 1,
): { found: boolean; cjk: boolean } {
  for (let i = start; dir === -1 ? i >= 0 : i < siblings.length; i += dir) {
    const sib = siblings[i];
    if (!sib || (sib.type !== 'text' && sib.type !== 'element')) continue;
    const ch = deepChar(
      sib as Element | Text,
      dir === -1 ? 'left' : 'right',
    );
    if (ch !== undefined) return { found: true, cjk: CJK_RE.test(ch) };
  }
  return { found: false, cjk: false };
}

export function rehypeCodeContext(): (tree: Root) => void {
  return (tree: Root) => {
    visit(tree, 'element', (node, _index, parent) => {
      // 跳过 <pre> 内的 code（围栏代码块）
      if (node.tagName === 'pre') return SKIP;
      if (node.tagName !== 'code') return;
      if (
        parent?.type === 'element' &&
        (parent as Element).tagName === 'pre'
      )
        return;

      const siblings = (parent as Element | undefined)?.children;
      if (!siblings) return;
      const idx = siblings.indexOf(node);
      if (idx < 0) return;

      const left = findNearest(siblings as (Element | Text)[], idx - 1, -1);
      const right = findNearest(siblings as (Element | Text)[], idx + 1, 1);

      // 两侧都有邻居且均非 CJK → 纯拉丁上下文
      // 单侧有邻居且非 CJK（另一侧是行首/尾）→ 也视为拉丁上下文
      const anyCjk = (left.found && left.cjk) || (right.found && right.cjk);
      if (!anyCjk && (left.found || right.found)) {
        const props = (node.properties ??= {}) as Element['properties'];
        const cls = props.className ?? [];
        cls.push('code-latin-ctx');
        props.className = cls;
      }
    });
  };
}
