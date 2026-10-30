/**
 * RailStack — 输入框上方「行条栈」的排序 / 可见性 / 分隔线**唯一推导点**（双端共用）。
 *
 * ## 为什么要有它
 *
 * 行条栈的同一批行条此前被**平行手写三遍**：可见性（容器空壳守卫）、分隔线
 * （每个调用点各写一条前缀 OR：`separator={!!a || !!b || ...}`）、渲染顺序。
 * 于是「在中间插一条行条」要同步改 O(n) 处，漏一处就表现为「容器留着空壳」或
 * 「同一处两根线」。这里把三份枚举收成**一个数组**：
 *
 *   · 顺序 = 数组下标（契约 80 的相对顺序从此是数据，不是注释）；
 *   · 可见性 = 每个 slot 的 `active`（容器空壳守卫读同一个数组，见 `anyRailSlotActive`）；
 *   · 分隔线 = `index > 0`（契约 443 的单向顶线：每行只和「上方是否真有行条」相关，
 *     与上方是谁无关），由本组件推导后作为 `render(separator)` 的入参下发。
 *
 * 调用方**不得**再自己算 separator —— 「谁可见」和「谁画线」必须同源，否则
 * `separator={...}` 的 OR 链一漂移就是「多一根粗线」这种没人报的视觉缺陷。
 *
 * ## 纯表现层
 *
 * 本文件不碰 i18n / store / 平台服务 / DOM 全局（契约 455 的 R7-P）：slot 的
 * 渲染体由调用方以 `render` 闭包注入，两端只在各自容器里组装 slot 数组。
 */

import { Fragment, type ReactNode } from 'react';

/** 一个行条槽位。`active=false` 的槽位既不渲染，也不参与分隔线推导。 */
export interface RailSlot {
  /** 稳定 id：React key + 门禁/调试锚点（同一端内唯一）。 */
  id: string;
  /** 此刻是否可见 —— 容器空壳守卫与渲染共用这一个判据（禁止在容器里再列一遍）。 */
  active: boolean;
  /**
   * 渲染该行条。`separator=true` 表示「上方还有可见行条」，行条应据此画**单向顶线**
   * （契约 443）。**永远不要**在调用点自己拼 `separator={...}` 的 OR 链。
   */
  render: (separator: boolean) => ReactNode;
}

/** 当前可见的槽位（保持数组顺序）。容器守卫与 `RailStack` 共用。 */
export function visibleRailSlots(slots: readonly RailSlot[]): RailSlot[] {
  return slots.filter((slot) => slot.active);
}

/** 容器空壳守卫：可见槽位为空即整卡不渲染（杜绝零子节点的带边框空壳）。 */
export function anyRailSlotActive(slots: readonly RailSlot[]): boolean {
  return slots.some((slot) => slot.active);
}

/**
 * 按数组顺序渲染可见行条；分隔线按「上方是否还有可见行条」逐行推导。
 * 无可见槽位时返回 `null`（调用方通常用它包容器，空态自然不占位）。
 */
export function RailStack({ slots }: { slots: readonly RailSlot[] }): JSX.Element | null {
  const visible = visibleRailSlots(slots);
  if (visible.length === 0) return null;
  return (
    <>
      {visible.map((slot, index) => (
        <Fragment key={slot.id}>{slot.render(index > 0)}</Fragment>
      ))}
    </>
  );
}
