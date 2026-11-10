/**
 * 桌面输入框上方行条（TopRails）横向几何单一真源（契约 256 / 441 / 80 / 542）。
 *
 * ## 唯一网格：五槽同轴（header 与展开行、行条与行条之间全部对齐）
 *
 * ```
 * |--12--|--16--|-8-|<------- 弹性主内容 ------->|--指标列--|-8-|--16--|--32--|
 *   pl-3  ①图标  gap   ②标题首字（恒定 X=36）      ③指标     gap  ④尾标   ⑤隐藏槽
 * ```
 *
 * · ① 行首图标槽恒 16px（`RAIL_LEAD_SLOT`）：主行放类别图标，展开行放状态/类别图标，
 *   没有图标的展开行用 `RailLeadSpacer` 占位 —— **所有行正文恒起于 36px**；
 * · ② 标题首字 36px = `12 + 16 + 8`（`RAIL_TITLE_INSET_PX`）；
 * · ③ 指标列（耗时 / 事件数 / 增删 / 进度）右缘恒 `R-56` = `32 + 16 + 8`
 *   （`RAIL_METRICS_RIGHT_PX`）—— 因为主行与展开行**都**带 16px 尾标槽；
 * · ④ 尾标槽恒 16px（`RAIL_TRAIL_SLOT`）：可折叠行条放 `ChevronRight`（展开转 90°），
 *   展开行放空占位（`RailTrail` 无子节点）—— 保证③在两种行上同一条垂线；
 * · ⑤ 隐藏槽恒 32px（`RAIL_RIGHT_SLOT_PX` = `pr-8`）：**不支持隐藏的行条也必须留**
 *   （否则右缘比同类行条向外凸出 20px），`RailDismissButton` 绝对定位在 `right-1`。
 *
 * ## 为什么要有它（历史事故）
 *
 * 2026-11-02 用户截图：ChangesBar 展开清单左缘比标题左探 20px。
 * 2026-11-08 用户截图：待办/变更的箭头在行首、后台任务/塔的箭头在行尾、等待发送
 * 又在行尾 —— 同一容器里「左起第一列」有 4 种缩进（32 / 36 / 52 / 58），右缘有
 * 2 套边距（12 / 32），叠在一起逐行锯齿。
 *
 * 根因不是「少写一个 pl-5」，而是**对齐被当成元素属性来守**：行条各自手写壳，
 * 靠散文契约与类名断言维持，谁都能在不动别人的情况下把轴线挪走。故本文件只留
 * **数值 + 完整类名字面量**，DOM 结构由 `./railRow.tsx` 的插槽原语唯一实现，
 * 业务行条不再手写 `pl-3 pr-8` / `ChevronRight` / `h-4 w-4` 这类几何。
 *
 * ## 约定
 *
 * 导出值必须是完整 Tailwind 类名字面量（JIT 静态扫描）；调用点只拼接追加类，
 * 不得再手写 `pl-3 pr-8` / `pl-5` / `pl-[34px]` 等同一串字面量。
 */

/** 行条左右内边距（`pl-3` 的左 12px）。 */
export const RAIL_PAD_X_PX = 12;

/** 行首图标槽宽度（①，16px）。 */
export const RAIL_LEAD_ICON_PX = 16;

/** 行首图标槽后的间距（② 之前）。 */
export const RAIL_LEAD_GAP_PX = 8;

/** 标题首字内距（② = 12 + 16 + 8）。 */
export const RAIL_TITLE_INSET_PX = RAIL_PAD_X_PX + RAIL_LEAD_ICON_PX + RAIL_LEAD_GAP_PX;

/** 尾标槽宽度（④，16px；主行放箭头、展开行放空占位）。 */
export const RAIL_TRAIL_SLOT_PX = 16;

/** 右侧隐藏/关闭按钮槽位（⑤ = `pr-8`，契约 441）。 */
export const RAIL_RIGHT_SLOT_PX = 32;

/** 指标列（③）右缘内距 = ⑤ + ④ + 槽后间距。 */
export const RAIL_METRICS_RIGHT_PX = RAIL_RIGHT_SLOT_PX + RAIL_TRAIL_SLOT_PX + RAIL_LEAD_GAP_PX;

/** 行条主行：左 12px、右 32px 隐藏槽、槽间 8px（尾标/指标由 `railRow.tsx` 接管）。 */
export const RAIL_HEADER_ROW = 'relative flex items-center gap-2 py-1.5 pl-3 pr-8';

/** 主行可点区：不携带左右内边距（由 `RAIL_HEADER_ROW` 统一承担）。 */
export const RAIL_HEADER_BTN = 'flex min-w-0 flex-1 items-center gap-2 text-left text-[12px]';

/** ① 行首图标槽（16px 定宽居中）。 */
export const RAIL_LEAD_SLOT = 'flex h-4 w-4 shrink-0 items-center justify-center';

/** ④ 尾标槽（16px 定宽居中）：折叠箭头，或展开行的空占位。
 *  定宽是「指标列恒落 `R-56`」的充要条件 —— 箭头/占位同宽，主行与展开行才同一条垂线。 */
export const RAIL_TRAIL_SLOT = 'flex h-4 w-4 shrink-0 items-center justify-center';

/** ④ 尾标动作簇（自适应宽度、右缘仍钉在 `R-32`）：行内动作按钮（Goal 暂停/编辑/删除、
 *  赛马 CTA、上下文超窗的换模型/压缩）。与 `RAIL_TRAIL_SLOT` 互斥使用：
 *  动作簇不占 16px 定宽槽，但因为它恒是 `pr-8` 之前的最后一个元素，右缘与所有行条的
 *  箭头落在同一条 `R-32` 竖线上。 */
export const RAIL_TRAIL_ACTIONS = 'flex shrink-0 items-center gap-1';

/** ③ 指标列（等宽数字；右缘由 ④⑤ 共同钉死在 `R-56`）。 */
export const RAIL_METRICS = 'flex shrink-0 items-center gap-1.5 font-mono text-[10.5px] tabular-nums text-ink-faint/80';

/** 展开行壳（与主行同网格：12 + ① + 8 … ③ … ④ + 32）。 */
export const RAIL_ROW = 'flex w-full items-center gap-2 py-0.5 pl-3 pr-8 text-left transition hover:bg-bg-hover/50';

/** 行条次级说明 / 提示：与标题首字同列（36px），右侧同样让出隐藏槽。 */
export const RAIL_HINT = 'pl-9 pr-8';
