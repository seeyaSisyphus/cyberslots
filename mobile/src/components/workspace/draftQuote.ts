/**
 * 文件预览 → 输入框草稿片段（与桌面协议同构，纯函数）：
 *  - 文件引用：`name(path)` —— 桌面 ChipInput 胶囊的序列化格式，引擎按路径理解；
 *  - 选区引用：`<selection path lines>` 代码块 —— 桌面 serializeSelections 同款
 *    快照语义（选中即快照，AI 之后改文件也不会让行号与内容错位）。
 * 手机端 session.send 只走纯文本通道（attachments 仅相册图片 base64），
 * 因此引用以文本形态进草稿，引擎侧无需任何改动。
 */

/** 单个选区注入内容的字符上限（对齐桌面 selections.ts MAX_SELECTION_CHARS）。 */
export const MAX_SNIPPET_CHARS = 2000;

/** 文件引用标记：`name(path)`。 */
export function fileRefSnippet(path: string): string {
  const name = path.split(/[\\/]/).filter(Boolean).pop() ?? path;
  return `${name}(${path})`;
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
export function selectionSnippet(sel: SelectionQuoteInput): string {
  const raw = sel.text.replace(/\r\n/g, '\n').replace(/\s+$/, '');
  const totalLines = raw ? raw.split('\n').length : 0;
  let code = raw;
  let note = '';
  if (raw.length > MAX_SNIPPET_CHARS) {
    const cut = raw.slice(0, MAX_SNIPPET_CHARS);
    const lastNl = cut.lastIndexOf('\n');
    code = cut.slice(0, lastNl > 0 ? lastNl : MAX_SNIPPET_CHARS);
    note = `\n… (已截断：仅显示前 ${code.split('\n').length} / ${totalLines} 行；剩余内容请用 read 工具按路径+行号读取)`;
  }
  const lines = sel.startLine != null && sel.endLine != null ? ` lines="${sel.startLine}-${sel.endLine}"` : '';
  const lang = sel.ext || 'text';
  return `<selection path="${sel.path}"${lines}>\n\`\`\`${lang}\n${code}\n\`\`\`${note}\n</selection>`;
}
