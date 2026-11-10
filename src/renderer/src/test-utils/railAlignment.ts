/**
 * 桌面输入框上方行条（TopRails）对齐注册表 —— 契约 256 / 441 / 542 的机器可读口径。
 *
 * ## 口径变更（2026-11-08 用户裁决「方案 A」）
 *
 * 旧表按「每个行条自己的前导槽宽度」登记绝对值（32 / 36 / 52 / 56 / 58 五套），
 * 于是行条之间天然不齐：箭头有的在左、有的在右，右缘有的留 32px 隐藏槽、有的只留
 * 12px。用户截图里同类数据逐行锯齿就是这么来的。
 *
 * 新表只登记**每个行条是否接了行壳原语**，几何绝对值收敛成唯一一组（见
 * `railLayout.ts`：标题 36 / 尾标右缘 32 / 指标右缘 56），由
 * `railRow.tsx` 的插槽原语唯一实现，`RailAlignment.test.tsx` 对原语做几何断言。
 * 行条自己不再声明「我的 32 和你的 52 是同一件事」—— 它已经不可能写出别的值。
 */
export interface RailAlignmentSpec {
  /** 相对 `src/renderer/src/components/` 的文件名。 */
  file: string;
  /** 主行是否带交互（可展开 / 可开大窗）：为真则尾标槽必须有可见指示或动作。 */
  interactive: boolean;
  /** 是否有原地展开的清单行（展开行必须走 `<RailRow>`，正文恒 36px）。 */
  subRows?: boolean;
  /** 是否提供手动隐藏（必须经 `RailHeaderRow` 的 `dismiss` 渲染 32px 隐藏槽）。 */
  dismissible?: boolean;
  /** 该文件里额外必须出现的行壳符号（如 QueuPanel 与 GoalBar 同文件）。 */
  requires?: string[];
  note: string;
}

/** 全桌面行条。**新增行条必须在此登记**（`rails.conformance.test.ts` 会扫 import 面）。 */
export const DESKTOP_RAIL_ALIGNMENT: RailAlignmentSpec[] = [
  {
    file: 'PlanWidget.tsx',
    interactive: true,
    subRows: true,
    dismissible: true,
    note: '待办：行首 ListTodo 类别图标 → 标题 36px；展开条目走 RailRow（正文 36px）',
  },
  {
    file: 'ChangesBar.tsx',
    interactive: true,
    subRows: true,
    dismissible: true,
    note: '文件变更：行首 FileDiff → 标题 36px；文件行 RailLeadSpacer 占位后正文仍 36px，统计落 RailMetrics',
  },
  {
    file: 'BackgroundRail.tsx',
    interactive: true,
    subRows: true,
    dismissible: true,
    note: '后台任务：Activity 类别图标；任务行 RailLeadIcon(kindIcon) + RailMetrics(事件数/耗时)',
  },
  {
    file: 'WorkflowRail.tsx',
    interactive: true,
    dismissible: true,
    note: '工作流：∞ 类别图标；靠 RailTrail 箭头表达「可开大窗」，进行中不可隐藏但槽位仍留',
  },
  {
    file: 'TowerRail.tsx',
    interactive: true,
    dismissible: true,
    note: '塔：TowerGlyph 类别图标；展开是看板分区，分区内部不走 RailRow',
  },
  {
    file: 'ShadowGitRail.tsx',
    interactive: true,
    dismissible: true,
    note: '影子 git 判拒：ShieldAlert 类别图标（旧版在箭头之后，是 52px 锯齿的来源）',
  },
  {
    file: 'ContextOverflowRail.tsx',
    interactive: false,
    dismissible: true,
    note: '上下文超窗：纯动作行条，动作在 RailMetrics、尾标槽留空占位',
  },
  {
    file: 'CronRail.tsx',
    interactive: true,
    subRows: true,
    dismissible: false,
    note: '定时任务去向：CalendarClock 类别图标；「处理」CTA 落 RailMetrics，箭头落 RailTrail',
  },
  {
    file: 'WorktreeMergeBar.tsx',
    interactive: true,
    dismissible: false,
    note: '合流条：GitMerge/转轮类别图标；开合流面板靠尾标箭头，右缘仍留 32px 隐藏槽',
  },
  {
    file: 'race/RaceStatusPill.tsx',
    interactive: true,
    subRows: true,
    dismissible: false,
    note: '赛马：旧版「马 + 状态字形」双前导（58px）合为单 16px 类别槽，状态字形紧贴标题',
  },
  {
    file: 'Composer.tsx',
    interactive: true,
    subRows: true,
    dismissible: false,
    requires: ['QueuePanel', 'GoalBar'],
    note: '等待发送队列 + Goal 行条（同文件两个行条）：都经 RailHeaderRow，Goal 动作落 RailTrail',
  },
];
