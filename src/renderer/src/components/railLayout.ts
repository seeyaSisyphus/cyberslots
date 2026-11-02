/**
 * 桌面输入框上方行条（TopRails）横向几何单一真源（契约 256 / 441 / 80）。
 *
 * ## 唯一基准：同一行条内 header 与展开内容同列
 *
 * 行条左内边距 12px（`RAIL_PAD_X_PX`）+ 行首前导槽 = 内容列；右侧按需 32px 操作槽
 * 或 12px 紧凑边距。前导槽有两种等价写法，**同一行条内 header 与 list 必须同为 20px**：
 *   · 无图标行（ChangesBar）：`RAIL_LIST_ROW`（20px）→ 12 + 20 = 32px；
 *   · 有图标行（PlanWidget）：`RAIL_LEAD_ICON_SLOT`（14px）+ `RAIL_LEAD_GAP`（6px）
 *     → 12 + 14 + 6 = 32px。
 *
 * **不是全桌面统一 32px**：QueuePanel 的契约口径是 19px 槽 + 12px = 31px
 * （契约 256 正文），BackgroundRail 的 16px 图标 + 8px 间距 + 12px = 36px，
 * RaceStatusPill 是双 lead（58px）。这些行条的绝对值不同（QueuePanel 标题 32 / 清单 31
 * 的 1px 差是已知例外）—— 门禁按「同一行条 header/list 相等」判，不按全局 32 判。
 *
 * ## 为什么要有它
 *
 * 桌面端各行条此前各自手写 header / list：ChangesBar 的清单行只继承容器 `pl-3`，
 * 比标题首字左探 20px（2026-11-02 用户截图报障）。契约 256 是散文、长期未绑定，
 * 类名断言又只能证明「我有 pl-3」、证明不了「两个盒子左缘相等」。行条内部
 * 「同列」从此只认这里的常量，并由组件级几何断言与
 * `test/conformance/rails.conformance.test.ts` 的对齐注册表共同守着。
 *
 * ## 约定
 *
 * 导出值必须是完整 Tailwind 类名字面量（JIT 静态扫描）；调用点只拼接追加类，
 * 不得再手写 `pl-3 pr-8` / `pl-5` / `pl-[34px]` 等同一串字面量。
 */

/** 行条左右内边距（`pl-3` / `pr-8` 中的左 12px）。 */
export const RAIL_PAD_X_PX = 12;

/** 行首前导槽：12px 折叠箭头 + 8px 间距。 */
export const RAIL_LEAD_SLOT_PX = 20;

/** 右侧关闭/隐藏按钮槽位（契约 441）。 */
export const RAIL_RIGHT_SLOT_PX = 32;

/** chevron-led 行条的内容列起点（无类别图标时即标题首字；ShadowGit 有盾牌时为 52）。 */
export const RAIL_TITLE_INSET_PX = 32;

/** 行条主行：左 12px、右 32px 操作槽；`gap-*` / `text-*` 由调用点按需追加。 */
export const RAIL_HEADER_ROW = 'relative flex items-center py-1.5 pl-3 pr-8';

/** 主行可点区：不携带左右内边距（由 `RAIL_HEADER_ROW` 统一承担）。 */
export const RAIL_HEADER_BTN = 'flex min-w-0 flex-1 items-center gap-2 text-left text-[12px]';

/** 展开清单容器左缘（12px）。 */
export const RAIL_LIST = 'pl-3';

/** 展开清单右侧 32px 操作槽（与主行 pr-8 同源；有逐行右侧动作的行条使用）。 */
export const RAIL_LIST_RIGHT_SLOT = 'pr-8';

/** 展开清单右侧 12px 紧凑边距（无逐行右侧动作的行条使用，保持原视觉宽度）。 */
export const RAIL_LIST_RIGHT_COMPACT = 'pr-3';

/** 无图标清单行的行首占位：容器 12px + 20px = 32px。 */
export const RAIL_LIST_ROW = 'pl-5';

/** 有图标清单行的行首图标槽（14px 定宽，图标居中）。 */
export const RAIL_LEAD_ICON_SLOT = 'flex h-3.5 w-3.5 shrink-0 items-center justify-center';

/** 有图标清单行的行首间距（14px 槽 + 6px = 20px → 12 + 20 = 32px）。 */
export const RAIL_LEAD_GAP = 'gap-1.5';

/** 行条次级说明 / 提示：与标题首字同列（chevron + 12px 类别图标 + 两个 8px 间距 = 52px）。 */
export const RAIL_HINT_AFTER_LEAD_ICON = 'pl-[52px]';

/** 有 16px 行首图标的清单详情（BackgroundRail）：12 + 16 + 8 = 36px。 */
export const RAIL_HINT_AFTER_ICON = 'pl-9';
