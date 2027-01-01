/**
 * 桌面主对话列横向几何单一真源（契约 111 / 契约 80）：
 *
 * 唯一横向基准线 = 输入框外框上部水平直线的左右视觉切点 `[cardLeft + 16, cardRight - 16]`。
 * （`chat` 宿主外框为 24px `rounded-modal`，在 x=16px 处圆弧距顶边平直落差仅 1.3px，视觉上已落平；
 *  `mission-zoom` 宿主沿用 `chat` 同款 24px `rounded-modal` 输入盒、12px `rounded-t-xl` TopRails 与 32px 同心圆钮，
 *  在 `rounded-modal` 弹窗内留 12px 对称外距以保住左侧 `TurnRail` 28px 悬停槽位，内容列与 TopRails 均收束于 16px 切点；
 *  `mission-card` 宿主外框为 16px `rounded-card`，留 6px 对称外距配 10px `rounded-[10px]`，
 *  TopRails 以 `mx-0` 全宽一体并入输入盒内部顶部，消息流 `px-[18px]`、行条左图标 `pl-[11px]`、`ChipInput` `px-[11px]` 与底栏首图标 `pl-1` 共线于 18px）。
 * 主对话内容、吸顶提问胶囊、审批提问浮层、输入框文本与 TopRails 完全同轴对齐，
 * 严禁 TopRails 单独额外内收（如 18px）导致正文边缘、工具卡与横向分隔线向外悬空突出 1~2px。
 *
 * 同一父列下的全部层级（消息内容区、吸顶提问胶囊、审批提问浮层、输入框行条与输入框自身）
 * 必须统一复用下列常量（按宿主模式经 `resolveChatColumnLayout` 取用），严禁各组件手拼 `max-w-3xl` / `px-*` 导致窄列或出纵向滚动条时分叉：
 *  - 非滚动流容器外层（`Composer` / `PermissionSheet`）：`outerGutter`（`chat` 24px / `mission-zoom` 12px）；
 *  - 主消息滚动容器（`ChatView` / `SideChatPanel` / Quick Zoom `scrollRef`）：`scrollerGutter`（窄槽，flag=false）/ `scrollerGutterWide`（宽槽，flag=true，配合 `.mc-scroll` 12px 宽命中槽）；
 *  - 滚动区绝对定位浮层外层（`QuestionPin`，配合 `style.right = sbw`）：`scrollOverlayGutter`（窄槽）/ `scrollOverlayGutterWide`（宽槽）；
 *  - 外框列（`Composer` `cardRef`）：`cardFrame`；
 *  - 上部直线对齐内容列（`contentRef` / `PermissionSheet` / `QuestionPin`）：`contentColumn`（左右各内缩 16px）；
 *  - 输入框内部 `ChipInput`（16px 内边距，首字在 16px 切点）：`COMPOSER_INPUT_PX`；
 *  - 输入框底栏左侧（9px 内边距 + 7px 图标留白，图标在 16px 切点）：`COMPOSER_BAR_PL`；
 *  - 输入框上方 `TopRails`（左右各内缩 16px，与正文内容列 100% 同轴对齐）：`COMPOSER_TOP_RAILS_MX`。
 *
 * 滚动条槽宽守恒式（chat 档）：`24 = pr + sbw` —— 窄槽 20 + 4（`CHAT_SCROLLER_GUTTER`，hoverExpand=false），
 * 宽槽 12 + 12（`CHAT_SCROLLER_GUTTER_WIDE`，hoverExpand=true，配合 `.mc-scroll`）；两态内容宽恒为 `W − 48`。
 * 槽宽必须由 `(columnMode, scrollerHoverExpand)` 经 `resolveScrollerGutters` 单一真源派生（滚动容器与
 * `QuestionPin` 浮层同源取用）：main 走宽槽、sidechat 仍窄槽（`scrollerHoverExpand: false`）。
 *
 * 注意：导出值必须保持完整 Tailwind 类名字面量，供 Tailwind JIT 静态扫描生成样式。
 */

export type ChatColumnMode = 'chat' | 'mission-zoom' | 'mission-card';

export interface ChatColumnLayoutTokens {
  readonly outerGutter: string;
  /** 窄槽（flag=false）；宽槽见 `scrollerGutterWide`。 */
  readonly scrollerGutter: string;
  /** 宽槽（flag=true，配合 `.mc-scroll`）；经 `resolveScrollerGutters` 与窄槽二选一。 */
  readonly scrollerGutterWide: string;
  /** 窄槽（flag=false）浮层版（不带 stable gutter token）；宽槽见 `scrollOverlayGutterWide`。 */
  readonly scrollOverlayGutter: string;
  /** 宽槽（flag=true）浮层版：靠 `style.right = sbw` 扣滚动条，不带 stable gutter token。 */
  readonly scrollOverlayGutterWide: string;
  readonly cardFrame: string;
  readonly contentColumn: string;
  readonly cardRadiusClass: string;
  readonly topRailsRadiusClass: string;
  readonly topRailsMx: string;
  readonly composerInputPx: string;
  readonly composerBarPl: string;
  readonly composerBarEdge: string;
  readonly compactSendButton: boolean;
}

export const COMPOSER_VISUAL_TANGENT_PX = 16;
export const COMPOSER_TOP_RAILS_EXTRA_INSET_PX = 0;

export const CHAT_OUTER_GUTTER_PX = 24;
export const CHAT_CARD_RADIUS_PX = 24;
export const CHAT_OUTER_GUTTER = 'px-6';
export const CHAT_SCROLLER_GUTTER = 'pl-6 pr-5 [scrollbar-gutter:stable]';
export const CHAT_SCROLLER_GUTTER_WIDE = 'pl-6 pr-3 [scrollbar-gutter:stable]';
export const CHAT_SCROLL_OVERLAY_GUTTER = 'pl-6 pr-5';
export const CHAT_SCROLL_OVERLAY_GUTTER_WIDE = 'pl-6 pr-3';

export const CHAT_CARD_FRAME = 'mx-auto max-w-[var(--chat-col-max-w,768px)]';
export const CHAT_CONTENT_COLUMN = 'mx-auto w-full max-w-[var(--chat-col-max-w,768px)] px-4';

export const MISSION_ZOOM_HOST_RADIUS_PX = 24;
export const MISSION_ZOOM_OUTER_GUTTER_PX = 12;
export const MISSION_ZOOM_CARD_RADIUS_PX = 24;
export const MISSION_ZOOM_OUTER_GUTTER = 'px-3';
export const MISSION_ZOOM_SCROLLER_GUTTER = 'pl-3 pr-0 [scrollbar-gutter:stable]';
export const MISSION_ZOOM_SCROLL_OVERLAY_GUTTER = 'pl-3 pr-0';

export const MISSION_ZOOM_CARD_FRAME = 'mx-auto w-full';
export const MISSION_ZOOM_CONTENT_COLUMN = 'mx-auto w-full px-4';

export const MISSION_CARD_HOST_RADIUS_PX = 16;
export const MISSION_CARD_OUTER_GUTTER_PX = 6;
export const MISSION_CARD_CARD_RADIUS_PX = 10;
export const MISSION_CARD_OUTER_GUTTER = 'px-1.5';
export const MISSION_CARD_SCROLLER_GUTTER = 'pl-[18px] pr-[6px] py-2.5 [scrollbar-gutter:stable]';
export const MISSION_CARD_SCROLL_OVERLAY_GUTTER = 'px-1.5';
export const MISSION_CARD_CARD_FRAME = 'mx-auto w-full';
export const MISSION_CARD_CONTENT_COLUMN = 'w-full';

export const COMPOSER_INPUT_PX = 'px-4';
export const COMPOSER_BAR_PL = 'pl-[9px]';
export const COMPOSER_TOP_RAILS_MX = 'mx-4';

const COLUMN_LAYOUTS: Record<ChatColumnMode, ChatColumnLayoutTokens> = {
  chat: {
    outerGutter: CHAT_OUTER_GUTTER,
    scrollerGutter: CHAT_SCROLLER_GUTTER,
    scrollerGutterWide: CHAT_SCROLLER_GUTTER_WIDE,
    scrollOverlayGutter: CHAT_SCROLL_OVERLAY_GUTTER,
    scrollOverlayGutterWide: CHAT_SCROLL_OVERLAY_GUTTER_WIDE,
    cardFrame: CHAT_CARD_FRAME,
    contentColumn: CHAT_CONTENT_COLUMN,
    cardRadiusClass: 'rounded-modal',
    topRailsRadiusClass: 'rounded-t-xl',
    topRailsMx: COMPOSER_TOP_RAILS_MX,
    composerInputPx: COMPOSER_INPUT_PX,
    composerBarPl: COMPOSER_BAR_PL,
    composerBarEdge: 'pr-2 pb-2',
    compactSendButton: false,
  },
  'mission-zoom': {
    outerGutter: MISSION_ZOOM_OUTER_GUTTER,
    scrollerGutter: MISSION_ZOOM_SCROLLER_GUTTER,
    scrollerGutterWide: MISSION_ZOOM_SCROLLER_GUTTER,
    scrollOverlayGutter: MISSION_ZOOM_SCROLL_OVERLAY_GUTTER,
    scrollOverlayGutterWide: MISSION_ZOOM_SCROLL_OVERLAY_GUTTER,
    cardFrame: MISSION_ZOOM_CARD_FRAME,
    contentColumn: MISSION_ZOOM_CONTENT_COLUMN,
    cardRadiusClass: 'rounded-modal',
    topRailsRadiusClass: 'rounded-t-xl',
    topRailsMx: COMPOSER_TOP_RAILS_MX,
    composerInputPx: COMPOSER_INPUT_PX,
    composerBarPl: COMPOSER_BAR_PL,
    composerBarEdge: 'pr-2 pb-2',
    compactSendButton: false,
  },
  'mission-card': {
    outerGutter: MISSION_CARD_OUTER_GUTTER,
    scrollerGutter: MISSION_CARD_SCROLLER_GUTTER,
    scrollerGutterWide: MISSION_CARD_SCROLLER_GUTTER,
    scrollOverlayGutter: MISSION_CARD_SCROLL_OVERLAY_GUTTER,
    scrollOverlayGutterWide: MISSION_CARD_SCROLL_OVERLAY_GUTTER,
    cardFrame: MISSION_CARD_CARD_FRAME,
    contentColumn: MISSION_CARD_CONTENT_COLUMN,
    cardRadiusClass: 'rounded-[10px]',
    topRailsRadiusClass: 'rounded-t-[9px]',
    topRailsMx: 'mx-0',
    composerInputPx: 'px-[11px]',
    composerBarPl: 'pl-1',
    composerBarEdge: 'pr-1.5 pb-1.5',
    compactSendButton: true,
  },
};

/**
 * 滚动条槽宽唯一解析入口：hoverExpand === true 取宽版（12px 命中槽），否则取窄版（4px 细槽）。
 * 滚动容器（StreamViewport）与吸顶提问胶囊浮层（QuestionPin）必须同源调用，严禁各自手拼。
 */
export function resolveScrollerGutters(
  mode: ChatColumnMode,
  hoverExpand: boolean,
): { scrollerGutter: string; scrollOverlayGutter: string } {
  const layout = COLUMN_LAYOUTS[mode];
  return hoverExpand
    ? { scrollerGutter: layout.scrollerGutterWide, scrollOverlayGutter: layout.scrollOverlayGutterWide }
    : { scrollerGutter: layout.scrollerGutter, scrollOverlayGutter: layout.scrollOverlayGutter };
}

export function resolveChatColumnLayout(mode: ChatColumnMode = 'chat'): ChatColumnLayoutTokens {
  return COLUMN_LAYOUTS[mode];
}
