/**
 * 桌面主对话列横向几何单一真源（契约 111 / 契约 80）：
 *
 * 唯一横向基准线 = 输入框外框（`rounded-modal`，圆角半径 R = 24px）去掉左右圆角过渡段后，
 * 上部水平直线的左右切点 `[cardLeft + 24, cardRight - 24]`。
 *
 * 同一父列下的全部层级（消息内容区、吸顶提问胶囊、审批提问浮层、输入框行条与输入框自身）
 * 必须统一复用下列常量，严禁各组件手拼 `max-w-3xl` / `px-*` 导致窄列或出纵向滚动条时分叉：
 *  - 非滚动流容器外层（`Composer` / `PermissionSheet`）：`CHAT_OUTER_GUTTER`（左右各 24px）；
 *  - 主消息滚动容器（`ChatView` `scrollRef`）：`CHAT_SCROLLER_GUTTER`（左 24px，右 20px + 4px 恒定细滚动条槽位 = 24px）；
 *  - 滚动区绝对定位浮层外层（`QuestionPin`，配合 `style.right = sbw`）：`CHAT_SCROLL_OVERLAY_GUTTER`（左 24px，右 20px + sbw = 24px）；
 *  - 768px 外框列（`Composer` `cardRef`）：`CHAT_CARD_FRAME`；
 *  - 720px 上部直线对齐内容列（`ChatView` `contentRef` / `PermissionSheet` / `QuestionPin`）：`CHAT_CONTENT_COLUMN`；
 *  - 输入框内部 `ChipInput`（叠 1px 外边框 = 24px）：`COMPOSER_INPUT_PX`；
 *  - 输入框底栏左侧（叠 1px 外边框 + 28px 圆钮内 14px 图标左留白 7px = 24px）：`COMPOSER_BAR_PL`；
 *  - 输入框上方 `TopRails`（相对 768px 外框左右各内缩 24px）：`COMPOSER_TOP_RAILS_MX`。
 *
 * 注意：导出值必须保持完整 Tailwind 类名字面量，供 Tailwind JIT 静态扫描生成样式。
 */

export const COMPOSER_CORNER_RADIUS_PX = 24;

export const CHAT_OUTER_GUTTER = 'px-6';
export const CHAT_SCROLLER_GUTTER = 'pl-6 pr-5 [scrollbar-gutter:stable]';
export const CHAT_SCROLL_OVERLAY_GUTTER = 'pl-6 pr-5';

export const CHAT_CARD_FRAME = 'mx-auto max-w-3xl';
export const CHAT_CONTENT_COLUMN = 'mx-auto w-full max-w-3xl px-6';

export const COMPOSER_INPUT_PX = 'px-[23px]';
export const COMPOSER_BAR_PL = 'pl-4';
export const COMPOSER_TOP_RAILS_MX = 'mx-6';
