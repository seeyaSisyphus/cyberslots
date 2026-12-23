/**
 * 将对话区正文外框宽度偏好写入 `:root` CSS 变量与宽列标记：
 * - `--chat-col-max-w`：驱动 `chatColumnLayout` 与展开态输入框（默认值 `768px`）；
 * - `data-chat-wide="1"`：仅当用户设定值 `> 768px` 时挂载，配合 `LayerSurface` 实测列宽
 *   决定是否启用同色轻雾化遮罩（方案 A），确保默认 `768px` 下零像素变化。
 */
import { CHAT_CONTENT_WIDTH_DEFAULT, clampChatContentWidth } from '@shared/chatWidth';
import { CHAT_CONTENT_WIDTH_KEY } from '@shared/uiPreferences';

export const CHAT_COL_MAX_W_CSS_VAR = '--chat-col-max-w';
export const CHAT_CONTENT_WIDTH_SESSION_KEY = CHAT_CONTENT_WIDTH_KEY;

export function applyChatContentWidthCss(widthPx: number | undefined): number {
  const next = clampChatContentWidth(widthPx);
  if (typeof document !== 'undefined') {
    const el = document.documentElement;
    el.style.setProperty(CHAT_COL_MAX_W_CSS_VAR, `${next}px`);
    if (next > CHAT_CONTENT_WIDTH_DEFAULT) {
      el.dataset.chatWide = '1';
    } else {
      delete el.dataset.chatWide;
    }
  }
  try {
    sessionStorage.setItem(CHAT_CONTENT_WIDTH_SESSION_KEY, String(next));
  } catch {
    // 忽略隐私/沙箱环境下 sessionStorage 不可写
  }
  return next;
}
