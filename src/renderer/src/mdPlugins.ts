import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import type { Properties } from 'hast';
import type { Literal, Root } from 'mdast';
import type { PluggableList } from 'unified';
import { visit } from 'unist-util-visit';
import { rehypeCodeContext } from './rehypeCodeContext';

interface MathData {
  hProperties?: Properties;
  [key: string]: unknown;
}

interface InlineMathNode extends Literal {
  type: 'inlineMath';
  value: string;
  data?: MathData;
}

/** remark 插件：识别双美元符号 `$$...$$`。
 *  当大模型输出 `说明：$$E=mc^2$$`（未空行独立成块）时，CommonMark / remark-math
 *  默认会把其退化为 inlineMath，导致缺失 displaystyle 大符号排版与独立块级滚动容器。
 *  本插件自动将 `$$` 包裹的公式提升为 `math-display`，保证公式居中与窄屏横向静默滚动。 */
export function remarkMathNormalize(): (tree: Root) => void {
  return (tree: Root) => {
    visit(tree, 'inlineMath', (node) => {
      const mathNode = node as unknown as InlineMathNode;
      const start = mathNode.position?.start?.offset;
      const end = mathNode.position?.end?.offset;
      if (typeof start === 'number' && typeof end === 'number') {
        const span = end - start;
        const valLen = mathNode.value.length;
        if (span >= valLen + 4) {
          const data = mathNode.data ?? {};
          const hProps = data.hProperties ?? {};
          hProps.className = ['language-math', 'math-display'];
          data.hProperties = hProps;
          mathNode.data = data;
        }
      }
    });
  };
}

/** 桌面端统一 Markdown 插件配置：支持 GFM 表格/删除线/任务列表 + LaTeX 数学公式 ($ / $$)。
 *  严格模式与报错均关闭（strict: false, throwOnError: false），容错渲染非标准公式。 */
export const defaultRemarkPlugins: PluggableList = [remarkGfm, remarkMath, remarkMathNormalize];

export const defaultRehypePlugins: PluggableList = [
  rehypeCodeContext,
  [rehypeKatex, { strict: false, throwOnError: false }],
];
