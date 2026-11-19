/**
 * 双端工具卡活跃判据：原始 pending/in_progress 减去本应用已标记的兜底收尾。
 * 兼容桌面 content、移动顶层与 task 投影三种载体；真实后续引擎帧由 messageFold 擦标后恢复活跃。
 */
export interface ToolCallActivityView {
  status?: string;
  bgFallbackSettled?: boolean;
  content?: unknown;
  task?: unknown;
}

function hasFallbackFlag(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  return (value as { bgFallbackSettled?: unknown }).bgFallbackSettled === true;
}

export function hasToolCallFallbackSettled(msg: ToolCallActivityView | null | undefined): boolean {
  if (!msg) return false;
  return msg.bgFallbackSettled === true || hasFallbackFlag(msg.content) || hasFallbackFlag(msg.task);
}

export function isToolCallActive(msg: ToolCallActivityView | null | undefined): boolean {
  if (!msg || hasToolCallFallbackSettled(msg)) return false;
  return msg.status === 'in_progress' || msg.status === 'pending';
}
