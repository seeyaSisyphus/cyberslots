/**
 * 文件预览 → 输入框草稿片段：
 *  - 文件引用：走魔法贴胶囊通道（onAddFileRef → 输入框胶囊行），本模块的
 *    `fileRefSnippet` 仅作缺省回退与选区引用并列的序列化格式（`name(path)`，
 *    与共享 fileChips.fileChipMarker 单实现同源），引擎按路径理解；
 *  - 选区引用：`<selection path lines>` 代码块 —— 桌面 serializeSelections 同款
 *    快照语义（选中即快照，AI 之后改文件也不会让行号与内容错位），维持文本形态。
 */

import { fileChipMarker } from '@shared/fileChips';

/** 单个选区注入内容的字符上限（对齐桌面 selections.ts MAX_SELECTION_CHARS）。 */
export const MAX_SNIPPET_CHARS = 2000;

/** 文件引用标记：`name(path)`（共享 fileChipMarker 单实现，与桌面逐字节一致）。 */
export function fileRefSnippet(path: string): string {
  return fileChipMarker(path);
}

export interface SelectionQuoteInput {
  path: string;
  /** 源码语言（围栏标记）；缺省 text。 */
  ext?: string;
  /** 起止行号（来自预览行号）；缺失时省略 lines 属性。 */
  startLine?: number;
  endLine?: number;
  text: string;
}

/** 选区引用块：`<selection path lines>` + 代码围栏；超出上限截到最后一个
 *  完整行并附 read 工具读取提示（与桌面 truncateSelections 同策略）。 */
export function selectionSnippet(sel: SelectionQuoteInput, lang: 'zh' | 'en' = 'zh'): string {
  const raw = sel.text.replace(/\r\n/g, '\n').replace(/\s+$/, '');
  const totalLines = raw ? raw.split('\n').length : 0;
  let code = raw;
  let note = '';
  if (raw.length > MAX_SNIPPET_CHARS) {
    const cut = raw.slice(0, MAX_SNIPPET_CHARS);
    const lastNl = cut.lastIndexOf('\n');
    code = cut.slice(0, lastNl > 0 ? lastNl : MAX_SNIPPET_CHARS);
    const shown = code.split('\n').length;
    note =
      lang === 'en'
        ? `\n… (truncated: showing first ${shown} / ${totalLines} lines; use read tool with path + line range for remaining lines)`
        : `\n… (已截断：仅显示前 ${shown} / ${totalLines} 行；剩余内容请用 read 工具按路径+行号读取)`;
  }
  const lines = sel.startLine != null && sel.endLine != null ? ` lines="${sel.startLine}-${sel.endLine}"` : '';
  const codeLang = sel.ext || 'text';
  return `<selection path="${sel.path}"${lines}>\n\`\`\`${codeLang}\n${code}\n\`\`\`${note}\n</selection>`;
}
