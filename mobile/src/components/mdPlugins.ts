import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import type { PluggableList } from 'unified';

import { rehypeCodeContext, remarkMathNormalize } from '@shared/mdPlugins';

/** 移动端统一 Markdown 插件配置：支持 GFM 表格/删除线/任务列表 + LaTeX 数学公式 ($ / $$)。
 *  严格模式与报错均关闭（strict: false, throwOnError: false），容错渲染非标准公式。
 *  remarkMathNormalize（$$ 提升为 display 块）与 rehypeCodeContext（行内代码上下文校准，
 *  契约 ⑨）均为双端唯一真源，见 @shared/mdPlugins —— 本端与桌面接线已对齐。 */
export const defaultRemarkPlugins: PluggableList = [remarkGfm, remarkMath, remarkMathNormalize];

export const defaultRehypePlugins: PluggableList = [
  rehypeCodeContext,
  [rehypeKatex, { strict: false, throwOnError: false }],
];

/** react-markdown v9 的 href 变换：放行 file:/盘符等本地引用，清空
 *  javascript:/vbscript:/data:；与桌面端共用 @shared/localLinks 单实现 ——
 *  不传它的话 file:/盘符 href 会被默认 urlTransform 先清成空串。 */
export { markdownUrlTransform } from '@shared/localLinks';
