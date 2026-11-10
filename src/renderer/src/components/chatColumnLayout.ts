/**
 * 桌面主对话列横向几何单一真源（契约 111 / 契约 80）：
 *
 * 唯一横向基准线 = 输入框外框（`rounded-modal`）上部水平直线的左右视觉切点 `[cardLeft + 16, cardRight - 16]`。
 * （外框虽为 24px 饱满大圆角，但在 x=16px 处圆弧距顶边平直落差仅 1.3px，视觉上已完全落平进入平直段）。
 * 主对话内容、吸顶提问胶囊、审批提问浮层、输入框文本与 TopRails 完全同轴对齐，
 * 严禁 TopRails 单独额外内收（如 18px）导致正文边缘、工具卡与横向分隔线向外悬空突出 1~2px。
 *
 * 同一父列下的全部层级（消息内容区、吸顶提问胶囊、审批提问浮层、输入框行条与输入框自身）
 * 必须统一复用下列常量，严禁各组件手拼 `max-w-3xl` / `px-*` 导致窄列或出纵向滚动条时分叉：
 *  - 非滚动流容器外层（`Composer` / `PermissionSheet`）：`CHAT_OUTER_GUTTER`（左右各 24px）；
 *  - 主消息滚动容器（`ChatView` `scrollRef`）：`CHAT_SCROLLER_GUTTER`（左 24px，右 20px + 4px 恒定细滚动条槽位 = 24px）；
 *  - 滚动区绝对定位浮层外层（`QuestionPin`，配合 `style.right = sbw`）：`CHAT_SCROLL_OVERLAY_GUTTER`（左 24px，右 20px + sbw = 24px）；
 *  - 768px 外框列（`Composer` `cardRef`）：`CHAT_CARD_FRAME`；
 *  - 736px 上部直线对齐内容列（`ChatView` `contentRef` / `PermissionSheet` / `QuestionPin`）：`CHAT_CONTENT_COLUMN`（左右各内缩 16px）；
 *  - 输入框内部 `ChipInput`（16px 内边距，首字在 16px 切点）：`COMPOSER_INPUT_PX`；
 *  - 输入框底栏左侧（9px 内边距 + 7px 图标留白，图标在 16px 切点）：`COMPOSER_BAR_PL`；
 *  - 输入框上方 `TopRails`（左右各内缩 16px，与正文内容列 100% 同轴对齐）：`COMPOSER_TOP_RAILS_MX`。
 *
 * 注意：导出值必须保持完整 Tailwind 类名字面量，供 Tailwind JIT 静态扫描生成样式。
 */

export const COMPOSER_VISUAL_TANGENT_PX = 16;
export const COMPOSER_TOP_RAILS_EXTRA_INSET_PX = 0;

export const CHAT_OUTER_GUTTER = 'px-6';
export const CHAT_SCROLLER_GUTTER = 'pl-6 pr-5 [scrollbar-gutter:stable]';
export const CHAT_SCROLL_OVERLAY_GUTTER = 'pl-6 pr-5';

export const CHAT_CARD_FRAME = 'mx-auto max-w-3xl';
export const CHAT_CONTENT_COLUMN = 'mx-auto w-full max-w-3xl px-4';

export const COMPOSER_INPUT_PX = 'px-4';
export const COMPOSER_BAR_PL = 'pl-[9px]';
export const COMPOSER_TOP_RAILS_MX = 'mx-4';
