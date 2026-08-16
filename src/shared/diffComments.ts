/**
 * DiffComment prompt 格式化 — 与 agent 之间的稳定契约。
 * 路径/行号/正文逐条展开，和 cyberslots 侧的消息协议解耦。
 */

import type { DiffComment } from './types';

/** 把单条批注格式化为 agent 可稳定解析的块。 */
export function formatDiffComment(c: DiffComment): string {
  const location = c.line > 0 ? `Line: ${c.line}` : 'Scope: file';
  return [`File: ${c.path}`, location, `Comment: ${c.body}`].join('\n');
}

/** 一批批注的纯文本 payload（保持与界面顺序一致）。 */
export function formatDiffComments(comments: readonly DiffComment[]): string {
  return comments.map(formatDiffComment).join('\n\n');
}

/** 组装「请按批注修改」的完整 prompt。 */
export function buildDiffCommentsPrompt(path: string, comments: readonly DiffComment[]): string {
  return [
    `Please review and address the following line comments on the current changes to \`${path}\` one by one, then make the requested edits:`,
    '',
    formatDiffComments(comments),
  ].join('\n');
}

/** 尚未发回 agent 的批注（sentAt 缺省）。 */
export function unsentDiffComments(comments: readonly DiffComment[]): DiffComment[] {
  return comments.filter((c) => !c.sentAt);
}
