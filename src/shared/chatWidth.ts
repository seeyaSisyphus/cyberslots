/**
 * 对话区正文外框宽度范围、预设刻度与消毒唯一真源：
 * 供主进程（config/settings、窗口首帧参数）、预加载与渲染层（chatColumnLayout、
 * LayerSurface 宽列轻雾化、SettingsAppearance）共用，避免多处常量漂移。
 */

export const CHAT_CONTENT_WIDTH_MIN = 768;
export const CHAT_CONTENT_WIDTH_MAX = 1152;
export const CHAT_CONTENT_WIDTH_DEFAULT = 768;
export const CHAT_CONTENT_WIDTH_STEP = 16;
export const CHAT_CONTENT_WIDTH_PRESETS = [768, 896, 1024, 1152] as const;

/** 与 `chatColumnLayout.ts` 的 `CHAT_OUTER_GUTTER_PX`（px-6 = 24px）同口径。 */
export const CHAT_CONTENT_OUTER_GUTTER_PX = 24;
/** 与 `chatColumnLayout.ts` 的 `COMPOSER_VISUAL_TANGENT_PX`（px-4 = 16px）同口径。 */
export const CHAT_CONTENT_TANGENT_PX = 16;
/** `text-body` 字号（tailwind.config.js: 15px / 1.7），用于估算中文每行字数。 */
export const CHAT_BODY_FONT_PX = 15;

/** 会话列宽到足以露出 780px 弹窗两侧正文时的宽度阈值（768 + 24×2 = 816px）。 */
export const CHAT_WIDE_VEIL_HOST_MIN_PX =
  CHAT_CONTENT_WIDTH_DEFAULT + CHAT_CONTENT_OUTER_GUTTER_PX * 2;

/** 按 `STEP`（16px）对齐并钳制到 `[MIN, MAX]`；非有限值回退默认 `768px`。 */
export function clampChatContentWidth(w: unknown): number {
  if (typeof w !== 'number' || !Number.isFinite(w)) return CHAT_CONTENT_WIDTH_DEFAULT;
  const clamped = Math.max(CHAT_CONTENT_WIDTH_MIN, Math.min(CHAT_CONTENT_WIDTH_MAX, w));
  const stepped =
    CHAT_CONTENT_WIDTH_MIN +
    Math.round((clamped - CHAT_CONTENT_WIDTH_MIN) / CHAT_CONTENT_WIDTH_STEP) *
      CHAT_CONTENT_WIDTH_STEP;
  return Math.max(CHAT_CONTENT_WIDTH_MIN, Math.min(CHAT_CONTENT_WIDTH_MAX, stepped));
}

/** 持久化消毒：默认 `768` 或非法值返回 `undefined`（settings.json 保持精简，同 `zoomFactor`）。 */
export function sanitizeChatContentWidth(w: unknown): number | undefined {
  if (typeof w !== 'number' || !Number.isFinite(w)) return undefined;
  const next = clampChatContentWidth(w);
  return next === CHAT_CONTENT_WIDTH_DEFAULT ? undefined : next;
}

/** 当前主区宽下实际渲染的输入框外框宽（先吃留白，撞到 24px/侧 后随主区缩小）。 */
export function resolveEffectiveChatWidth(mainAreaWidthPx: number, targetWidthPx: number): number {
  const target = clampChatContentWidth(targetWidthPx);
  if (!Number.isFinite(mainAreaWidthPx) || mainAreaWidthPx <= 0) return target;
  return Math.min(target, Math.max(0, Math.round(mainAreaWidthPx - CHAT_CONTENT_OUTER_GUTTER_PX * 2)));
}

/** 估算净正文宽（外框减两侧 16px 圆角切点）下可容纳的中文字符数。 */
export function estimateChatCharsPerLine(frameWidthPx: number): number {
  const net = Math.max(0, frameWidthPx - CHAT_CONTENT_TANGENT_PX * 2);
  return Math.round(net / CHAT_BODY_FONT_PX);
}
