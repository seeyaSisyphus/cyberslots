/**
 * topRailsRegistry — 输入框上方行条栈（TopRails）的跨端声明式插槽注册表（契约 80 / 492）。
 *
 * 收编双端 TopRails 的垂直顺序真源：
 *   - 遵循契约 80 定义的 9 级优先级顺序：
 *     1. worktree 合流 (`merge`)
 *     2. 定时任务去向 (`cron`)
 *     3. 等待发送队列 (`queue`)
 *     4. 待办清单 (`plan`)
 *     5. 赛马 / Workflow / 后台任务 / 实时画面 / 塔 (`race` -> `workflow` -> `background` -> [`goal` -> `live` on mobile] -> `tower`)
 *     6. 影子 git 判拒 (`shadow`)
 *     7. 上下文超窗 (`ctx`)
 *     8. 文件变更 (`changes`)
 *     9. 目标模式 / 断线续传 (`goal` on desktop / `interrupted` on mobile)
 *
 * 双端通过 `buildDesktopRailSlots` / `buildMobileRailSlots` 遍历固定顺序构建 `RailSlot[]`，
 * 新增/调整独立行条只改对应 Slot 组件与本表，不再各自手写平行排序数组。
 * 纯 TypeScript 零第三方依赖，满足 @shared R2 依赖纪律。
 */

export const DESKTOP_TOP_RAIL_ORDER = [
  'merge',
  'cron',
  'queue',
  'plan',
  'race',
  'workflow',
  'background',
  'tower',
  'swarm',
  'shadow',
  'ctx',
  'changes',
  'goal',
] as const;

export const MOBILE_TOP_RAIL_ORDER = [
  'merge',
  'cron',
  'queue',
  'plan',
  'race',
  'workflow',
  'background',
  'goal',
  'live',
  'tower',
  'swarm',
  'shadow',
  'ctx',
  'changes',
  'interrupted',
] as const;

export type DesktopTopRailId = (typeof DESKTOP_TOP_RAIL_ORDER)[number];
export type MobileTopRailId = (typeof MOBILE_TOP_RAIL_ORDER)[number];
export type TopRailId = DesktopTopRailId | MobileTopRailId;

/** 契约 80 的 9 级规范分组元数据（供文档校验与测试自检）。 */
export const TOP_RAIL_TIERS: ReadonlyArray<{ tier: number; slots: readonly TopRailId[]; label: string }> = [
  { tier: 1, slots: ['merge'], label: 'worktree 合流' },
  { tier: 2, slots: ['cron'], label: '定时任务去向' },
  { tier: 3, slots: ['queue'], label: '等待发送队列' },
  { tier: 4, slots: ['plan'], label: '待办清单' },
  { tier: 5, slots: ['race', 'workflow', 'background', 'live', 'tower', 'swarm'], label: '高优先级编排与任务状态' },
  { tier: 6, slots: ['shadow'], label: '影子 git 判拒' },
  { tier: 7, slots: ['ctx'], label: '上下文超窗' },
  { tier: 8, slots: ['changes'], label: '文件变更' },
  { tier: 9, slots: ['goal', 'interrupted'], label: 'Goal 目标条 / 断线续传' },
];

export type DeclarativeRailSlot<TNode> = {
  id: string;
  active: boolean;
  render: (separator: boolean) => TNode;
};

export type MobileRailSlotInput<TNode> = {
  active: boolean;
  render: (separator: boolean) => TNode;
};

export type DesktopRailSlotInput<TNode> = TNode | false | null | undefined;

export function buildDesktopRailSlots<TNode>(
  registry: Record<DesktopTopRailId, DesktopRailSlotInput<TNode>>,
): Array<DeclarativeRailSlot<TNode | null>> {
  return DESKTOP_TOP_RAIL_ORDER.map((id) => {
    const node = registry[id];
    return {
      id,
      active: !!node,
      render: () => (node ? node : null),
    };
  });
}

export function buildMobileRailSlots<TNode>(
  registry: Record<MobileTopRailId, MobileRailSlotInput<TNode>>,
): Array<DeclarativeRailSlot<TNode>> {
  return MOBILE_TOP_RAIL_ORDER.map((id) => {
    const entry = registry[id];
    return {
      id,
      active: entry.active,
      render: entry.render,
    };
  });
}
