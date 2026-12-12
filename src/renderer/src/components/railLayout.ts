/**
 * 桌面输入框上方行条（TopRails）横向几何单一真源（设计 1 · 对称贴右 + 标题内联箭头 + 悬停滑出隐藏钮）。
 *
 * ## 唯一网格（header 与展开行、行条与行条之间左右对称贴齐 12px）
 *
 * ```
 * |--12--|--16--|-8-|<标题/角标 [›/⌄]><--- 弹性摘要/留白 --->|--[actions]--|--③指标列--|--12--|
 *   pl-3  ①图标  gap   ②标题首字（恒定 X=36）                                  常态贴 R-12   pr-3
 * ```
 *
 * · ① 行首图标槽恒 16px（`RAIL_LEAD_SLOT`）：主行放类别图标，展开行放状态/类别图标，
 *   没有图标的展开行用 `RailLeadSpacer` 占位 —— **所有行正文恒起于 36px**；
 * · ② 标题首字 36px = `12 + 16 + 8`（`RAIL_TITLE_INSET_PX`）；可点击/可展开行条的微弱方向
 *   箭头（`›` / `⌄`）紧跟标题/角标右侧，整行本身就是点击开关，右端不再另占独立箭头列；
 * · ③ 右侧内容（指标列 / 队列操作 / 行内动作）常态全部贴齐 `R-12`（`pr-3`，与 `pl-3` 完全对称），
 *   彻底取消「隐身却占流式边距」的 `pr-8` 32px 空走廊；
 * · ④ 隐藏钮滑出槽（`RAIL_DISMISS_SLOT`）：常态 `-ml-2 w-0`（净占 0px）；悬停 / 键盘聚焦时平滑
 *   滑出至 `20px`（`4px` 间距）：纯指标行滑出在最右（仅纯展示数字左让 24px），带 `actions` 的
 *   行滑出在动作簇左侧（动作按钮 0px 位移，绝不躲鼠标）。
 *
 * ## 约定
 *
 * 导出值必须是完整 Tailwind 类名字面量（JIT 静态扫描）；调用点只拼接追加类，
 * 不得再手写 `pl-3 pr-3` / `pl-3 pr-8` / `pl-9 pr-3` / `pl-5` / `pl-[34px]` 等字面量。
 */

/** 行条左右对称内边距（`pl-3` / `pr-3` 的 12px）。 */
export const RAIL_PAD_X_PX = 12;

/** 行首图标槽宽度（①，16px）。 */
export const RAIL_LEAD_ICON_PX = 16;

/** 行首图标槽后的间距（② 之前）。 */
export const RAIL_LEAD_GAP_PX = 8;

/** 标题首字内距（② = 12 + 16 + 8）。 */
export const RAIL_TITLE_INSET_PX = RAIL_PAD_X_PX + RAIL_LEAD_ICON_PX + RAIL_LEAD_GAP_PX;

/** 右侧常态内边距（12px，与左侧 pl-3 完全对称）。 */
export const RAIL_RIGHT_SLOT_PX = RAIL_PAD_X_PX;

/** 内嵌滚动区的 4px 滚动条槽位计入行右缘，避免溢出前后操作列横向跳动。 */
export const RAIL_SCROLL_GUTTER_PX = 4;

/** 指标列（③）常态右缘内距 = 12px（无右端箭头占位与 32px 死槽）。 */
export const RAIL_METRICS_RIGHT_PX = RAIL_PAD_X_PX;

/** 隐藏按钮滑出槽宽度（w-5 = 20px）与间距（4px，hover 时右缘净让位 24px）。 */
export const RAIL_DISMISS_SLOT_PX = 20;

/** 行条主行：左右对称 12px、槽间 8px。 */
export const RAIL_HEADER_ROW = 'relative flex items-center gap-2 py-1.5 pl-3 pr-3';

/** 主行可点区：不携带左右内边距（由 `RAIL_HEADER_ROW` 统一承担）。 */
export const RAIL_HEADER_BTN = 'flex min-w-0 flex-1 items-center gap-2 text-left text-[12px]';

/** ① 行首图标槽（16px 定宽居中）。 */
export const RAIL_LEAD_SLOT = 'flex h-4 w-4 shrink-0 items-center justify-center';

/** 行内动作簇：无 metrics 时右缘直接贴 `R-12`。 */
export const RAIL_TRAIL_ACTIONS = 'flex shrink-0 items-center gap-1';

/** ③ 指标列（等宽数字；常态右缘贴 `R-12`，hover 仅纯展示数字左让 24px）。 */
export const RAIL_METRICS = 'flex shrink-0 items-center gap-1.5 font-mono text-[10.5px] tabular-nums text-ink-faint/80';

/** 隐藏按钮滑出槽：常态 `-ml-2 w-0` 抵消父级 `gap-2` 净占 0px；hover / 聚焦滑出 20px（`4px` 间距）。 */
export const RAIL_DISMISS_SLOT =
  'pointer-events-none flex shrink-0 items-center overflow-hidden -ml-2 w-0 opacity-0 transition-[width,margin,opacity] duration-150 ease-out motion-reduce:transition-none group-hover:pointer-events-auto group-hover:-ml-1 group-hover:w-5 group-hover:opacity-100 focus-within:pointer-events-auto focus-within:-ml-1 focus-within:w-5 focus-within:opacity-100';

const RAIL_ROW_PREFIX = 'flex w-full items-center gap-2 py-0.5 pl-3';
const RAIL_ROW_SUFFIX = 'text-left transition hover:bg-bg-hover/50';

/** 展开行壳（与主行同网格：左 12 + ① + 8 … 右 12 对称）。 */
export const RAIL_ROW = `${RAIL_ROW_PREFIX} pr-3 ${RAIL_ROW_SUFFIX}`;
export const RAIL_ROW_SCROLL_GUTTER = `${RAIL_ROW_PREFIX} pr-2 ${RAIL_ROW_SUFFIX}`;

/** 行条次级说明 / 提示：与标题首字同列（36px），右侧同样 12px 对称边距。 */
export const RAIL_HINT = 'pl-9 pr-3';
