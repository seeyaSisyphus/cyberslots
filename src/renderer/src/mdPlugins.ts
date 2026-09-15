import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import type { PluggableList } from 'unified';

import { rehypeCodeContext, remarkMathNormalize } from '@shared/mdPlugins';

/** 桌面端统一 Markdown 插件配置：支持 GFM 表格/删除线/任务列表 + LaTeX 数学公式 ($ / $$)。
 *  严格模式与报错均关闭（strict: false, throwOnError: false），容错渲染非标准公式。
 *  remarkMathNormalize（$$ 提升为 display 块）与 rehypeCodeContext（行内代码拉丁上下文校准）
 *  均为双端唯一真源，见 @shared/mdPlugins。 */
export const defaultRemarkPlugins: PluggableList = [remarkGfm, remarkMath, remarkMathNormalize];

export const defaultRehypePlugins: PluggableList = [
  rehypeCodeContext,
  [rehypeKatex, { strict: false, throwOnError: false }],
];

/** react-markdown v9 的 href 变换：放行 file:/自定义协议与 Windows 盘符，
 *  清空 javascript:/vbscript:/data:；与 MdLink 共用 shared 单实现。 */
export { markdownUrlTransform } from '@shared/localLinks';
