/**
 * topRailsRegistry — 输入框上方行条栈（TopRails）的跨端声明式插槽注册表（契约 80 / 492）。
 *
 * 收编双端 TopRails 的垂直顺序真源：
 *   - 遵循契约 80 定义的 9 级优先级顺序：
 *     1. worktree 合流 (`merge`)
 *     2. 定时任务去向 (`cron`)
 *     3. 等待发送队列 (`queue`)
 *     4. 待办清单 (`plan`)
 *     5. 赛马 / Workflow / 后台任务 / 塔 (`race` -> `workflow` -> `background` -> `tower`)
 *     6. 影子 git 判拒 (`shadow`)
 *     7. 上下文超窗 (`ctx`)
 *     8. 文件变更 (`changes`)
 *     9. 目标 / 画面观测 / 断线续传 (`goal` -> [`live` on mobile] -> [`interrupted` on mobile])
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
  'sessionLink',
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
  'tower',
  'swarm',
  'sessionLink',
  'shadow',
  'ctx',
  'changes',
  'goal',
  'live',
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
  { tier: 5, slots: ['race', 'workflow', 'background', 'tower', 'swarm', 'sessionLink'], label: '高优先级编排与任务状态' },
  { tier: 6, slots: ['shadow'], label: '影子 git 判拒' },
  { tier: 7, slots: ['ctx'], label: '上下文超窗' },
  { tier: 8, slots: ['changes'], label: '文件变更' },
  { tier: 9, slots: ['goal', 'live', 'interrupted'], label: 'Goal 目标 / 画面观测 / 断线续传' },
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

export interface TopRailPlatformSpec {
  /** 行条组件文件名（相对桌面 src/renderer/src/components 或移动端 mobile/src/components）。 */
  file: string;
  /** 类别图标标识符（lucide 导出名 / 自定义 SVG 名 / status-dot / 文本字形；多态用 `|` 分隔）。 */
  icon: string;
  /** 若双端在图标/存在性上是有意识的分叉，显式登记理由；禁止未登记的静默漂移。 */
  divergenceNote?: string;
}

export interface TopRailSpec {
  id: TopRailId;
  tier: number;
  label: string;
  desktop?: TopRailPlatformSpec;
  mobile?: TopRailPlatformSpec;
}

/**
 * 跨端 TopRails UI 对象与图标规格真源（契约 49 / 80 / 492）：
 *   · 每个 TopRailId 在桌面/移动端的落位文件与类别图标集中在此登记；
 *   · 双端类别图标必须对齐，仅允许带有明确 `divergenceNote` 的平台差异（如赛马移动端 `🏇` 与桌面 `RaceHorse`）。
 */
export const TOP_RAIL_SPECS: Record<TopRailId, TopRailSpec> = {
  merge: {
    id: 'merge',
    tier: 1,
    label: 'worktree 合流',
    desktop: { file: 'WorktreeMergeBar.tsx', icon: 'GitMerge' },
    mobile: { file: 'WorktreeMergePill.tsx', icon: 'GitMerge' },
  },
  cron: {
    id: 'cron',
    tier: 2,
    label: '定时任务去向',
    desktop: { file: 'CronRail.tsx', icon: 'CalendarClock' },
    mobile: { file: 'CronRail.tsx', icon: 'CalendarClock' },
  },
  queue: {
    id: 'queue',
    tier: 3,
    label: '等待发送队列',
    desktop: { file: 'QueuePanel.tsx', icon: 'Clock' },
    mobile: { file: 'QueueRailPill.tsx', icon: 'Clock' },
  },
  plan: {
    id: 'plan',
    tier: 4,
    label: '待办清单',
    desktop: { file: 'PlanWidget.tsx', icon: 'ListTodo' },
    mobile: { file: 'PlanWidget.tsx', icon: 'ListTodo' },
  },
  race: {
    id: 'race',
    tier: 5,
    label: '赛马',
    desktop: { file: 'race/RaceStatusPill.tsx', icon: 'RaceHorse' },
    mobile: {
      file: 'RaceStatusPill.tsx',
      icon: '🏇',
      divergenceNote: '移动端赛马徽标沿用 🏇 字符（RaceStatusPill.render.test 断言 + RaceHorse <=13px 描边断点约束）',
    },
  },
  workflow: {
    id: 'workflow',
    tier: 5,
    label: 'Workflow',
    desktop: { file: 'WorkflowRail.tsx', icon: 'Infinity' },
    mobile: { file: 'WorkflowRailPill.tsx', icon: 'Infinity' },
  },
  background: {
    id: 'background',
    tier: 5,
    label: '后台任务',
    desktop: { file: 'BackgroundRail.tsx', icon: 'Activity' },
    mobile: { file: 'BackgroundRailPill.tsx', icon: 'Activity' },
  },
  live: {
    id: 'live',
    tier: 9,
    label: '实时画面观测',
    mobile: {
      file: 'LiveScreenPill.tsx',
      icon: 'Globe|Monitor',
      divergenceNote: '仅移动端提供的浏览器/电脑远程实况画面快捷入口行条（按源态切 Globe/Monitor）',
    },
  },
  tower: {
    id: 'tower',
    tier: 5,
    label: '塔编排',
    desktop: { file: 'TowerRail.tsx', icon: 'TowerGlyph' },
    mobile: { file: 'TowerPill.tsx', icon: 'TowerGlyph' },
  },
  swarm: {
    id: 'swarm',
    tier: 5,
    label: '蜂群协作',
    desktop: { file: 'SwarmRail.tsx', icon: 'Network' },
    mobile: { file: 'SwarmPill.tsx', icon: 'Network' },
  },
  sessionLink: {
    id: 'sessionLink',
    tier: 5,
    label: '跨对话链路与保护',
    desktop: { file: 'sessionLink/SessionLinkLoopRail.tsx', icon: 'Link2' },
    mobile: { file: 'SessionLinkLoopPill.tsx', icon: 'Link2' },
  },
  shadow: {
    id: 'shadow',
    tier: 6,
    label: '影子 git 判拒',
    desktop: { file: 'ShadowGitRail.tsx', icon: 'ShieldAlert' },
    mobile: { file: 'ShadowGitPill.tsx', icon: 'ShieldAlert' },
  },
  ctx: {
    id: 'ctx',
    tier: 7,
    label: '上下文超窗',
    desktop: { file: 'ContextOverflowRail.tsx', icon: 'TriangleAlert' },
    mobile: { file: 'ContextOverflowPill.tsx', icon: 'TriangleAlert' },
  },
  changes: {
    id: 'changes',
    tier: 8,
    label: '文件变更',
    desktop: { file: 'ChangesBar.tsx', icon: 'FileDiff' },
    mobile: { file: 'ChangesStatusPill.tsx', icon: 'FileDiff' },
  },
  goal: {
    id: 'goal',
    tier: 9,
    label: 'Goal 目标条',
    desktop: { file: 'composer/GoalBar.tsx', icon: 'Target' },
    mobile: { file: 'GoalStatusPill.tsx', icon: 'Target' },
  },
  interrupted: {
    id: 'interrupted',
    tier: 9,
    label: '断线续传',
    mobile: {
      file: 'InterruptedResumePill.tsx',
      icon: 'status-dot',
      divergenceNote: '仅移动端 WS 断线续传恢复条（使用 7px 警示圆点占位符）',
    },
  },
};
