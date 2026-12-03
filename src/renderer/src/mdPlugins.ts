import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import type { PluggableList } from 'unified';

import { buildMdFileSanitizeSchema, rehypeCodeContext, remarkMathNormalize } from '@shared/mdPlugins';

/** 桌面端统一 Markdown 插件配置：支持 GFM 表格/删除线/任务列表 + LaTeX 数学公式 ($ / $$)。
 *  严格模式与报错均关闭（strict: false, throwOnError: false），容错渲染非标准公式。
 *  remarkMathNormalize（$$ 提升为 display 块）与 rehypeCodeContext（行内代码拉丁上下文校准）
 *  均为双端唯一真源，见 @shared/mdPlugins。 */
export const defaultRemarkPlugins: PluggableList = [remarkGfm, remarkMath, remarkMathNormalize];

export const defaultRehypePlugins: PluggableList = [
  rehypeCodeContext,
  [rehypeKatex, { strict: false, throwOnError: false }],
];

/** 磁盘 .md 文件预览专用 HTML 清洗 Schema（基于 GitHub defaultSchema + @shared/mdPlugins 单真源）。 */
export const filePreviewSanitizeSchema = buildMdFileSanitizeSchema(defaultSchema);

/** 磁盘 .md 文件预览专用 rehype 管线：先解析内嵌 HTML（rehype-raw），再严格清洗（rehype-sanitize），
 *  最后执行行内代码上下文与 KaTeX 渲染（确保 math-inline / math-display 类不被提前洗掉）。 */
export const filePreviewRehypePlugins: PluggableList = [
  rehypeRaw,
  [rehypeSanitize, filePreviewSanitizeSchema],
  ...defaultRehypePlugins,
];

/** react-markdown v9 的 href 变换：放行 file:/自定义协议与 Windows 盘符，
 *  清空 javascript:/vbscript:/data:；与 MdLink 共用 shared 单实现。 */
export { markdownUrlTransform } from '@shared/localLinks';
