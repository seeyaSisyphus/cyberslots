const SUBAGENT_SENDER_RE = /\bsender=([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\b(?!\/)/i;
const MESSAGE_CONTENT_RE = /\bcontent=([\s\S]*)$/;
const TRAILING_TAG_RE = /\s*<\/SYSTEM_MESSAGE>\s*$/i;

export interface AntigravitySubagentMessage {
  childId: string;
  text: string;
}

/** agy 的 send_message 在父会话里以 SYSTEM_MESSAGE 包装；只认带子会话 UUID 的
 * 发送者，task-<n> 的后台任务通知与普通用户回声都不能冒充子代理唤醒通知。 */
export function parseAntigravitySubagentMessage(text: string): AntigravitySubagentMessage | undefined {
  if (!text.includes('<SYSTEM_MESSAGE>') || !text.includes('[Message]')) return undefined;
  const sender = SUBAGENT_SENDER_RE.exec(text);
  if (!sender?.[1]) return undefined;
  const content = MESSAGE_CONTENT_RE.exec(text);
  if (!content) return undefined;
  const cleaned = (content[1] ?? '').replace(TRAILING_TAG_RE, '').trim();
  return { childId: sender[1], text: cleaned };
}
