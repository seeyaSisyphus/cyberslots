/**
 * 桌面输入框上方行条（TopRails）对齐注册表 —— 契约 256 / 441 / 542 的机器可读口径。
 *
 * ## 口径演进
 *
 * 旧表按「每个行条自己的前导槽宽度」登记绝对值（32 / 36 / 52 / 56 / 58 五套），
 * 于是行条之间天然不齐。2026-11-08 改为只登记「是否接了行壳原语」，几何收敛成唯一
 * 一组（`railLayout.ts`）。2026-11-11 审核发现**字段全是死字段**（`interactive` /
 * `subRows` / `dismissible` / `requires` 无任何断言消费），于是「删掉某行条的
 * `<RailHeaderRow>` 也不会红」—— 本版把每个字段都变成**真实断言**（见
 * `test/conformance/rails.conformance.test.ts` 的 `registryFieldViolations`）。
 */
export interface RailAlignmentSpec {
  /** 相对 `src/renderer/src/components/` 的文件名。 */
  file: string;
  /** 该文件里必须出现的 `<RailHeaderRow` 次数（同文件多行条 → 2）。 */
  headerRows: number;
  /** 主行是否可点（展开/开窗）：为真则源码必须传 `onClick`。 */
  interactive: boolean;
  /** 是否有原地展开的清单行：为真则源码必须渲染 `<RailRow`。 */
  subRows: boolean;
  /** 是否提供手动隐藏：为真则源码必须传 `dismiss={{`。 */
  dismissible: boolean;
  /** 主行尾标语义：`chevron` 每行都有折叠箭头；`none` 全为纯动作行条；
   *  `mixed` 同文件两种并存（如 QueuePanel 可折叠 + GoalBar 无折叠）。 */
  trail: 'chevron' | 'none' | 'mixed';
  note: string;
}

/** 全桌面行条。**新增行条必须在此登记**（未登记会被挂载集合反查拦下）。 */
export const DESKTOP_RAIL_ALIGNMENT: RailAlignmentSpec[] = [
  {
    file: 'PlanWidget.tsx',
    headerRows: 1,
    interactive: true,
    subRows: true,
    dismissible: true,
    trail: 'chevron',
    note: '待办：ListTodo 类别图标 → 标题 36px；条目行走 RailRow（正文 36px）',
  },
  {
    file: 'ChangesBar.tsx',
    headerRows: 1,
    interactive: true,
    subRows: true,
    dismissible: true,
    trail: 'chevron',
    note: '文件变更：FileDiff → 标题 36px；文件行 RailLeadSpacer 占位，统计落 RailMetrics',
  },
  {
    file: 'BackgroundRail.tsx',
    headerRows: 1,
    interactive: true,
    subRows: true,
    dismissible: true,
    trail: 'mixed',
    note: '后台任务：Activity 类别图标；不可展开时 trail="none"，可展开时标题后带方向箭头；主行与任务行指标同落 R-12',
  },
  {
    file: 'WorkflowRail.tsx',
    headerRows: 1,
    interactive: true,
    subRows: false,
    dismissible: true,
    trail: 'chevron',
    note: '工作流：∞ 类别图标（星轨仅限展开清单）；靠尾标箭头表达「可开大窗」，进行中不可隐藏但槽位仍留',
  },
  {
    file: 'TowerRail.tsx',
    headerRows: 1,
    interactive: true,
    subRows: false,
    dismissible: true,
    trail: 'chevron',
    note: '塔：TowerGlyph 类别图标；展开是看板分区，分区内部不走 RailRow',
  },
  {
    file: 'SwarmRail.tsx',
    headerRows: 1,
    interactive: true,
    subRows: false,
    dismissible: true,
    trail: 'chevron',
    note: 'Swarm：Network 类别图标（不叠星轨）；展开是计划/成员/消息板摘要分区，分区内部不走 RailRow',
  },
  {
    file: 'ShadowGitRail.tsx',
    headerRows: 1,
    interactive: true,
    subRows: false,
    dismissible: true,
    trail: 'chevron',
    note: '影子 git 判拒：ShieldAlert 类别图标 + titleFlex（长标题占弹性区）',
  },
  {
    file: 'ContextOverflowRail.tsx',
    headerRows: 1,
    interactive: false,
    subRows: false,
    dismissible: true,
    trail: 'none',
    note: '上下文超窗：纯动作行条（换模型 / 压缩在 actions），尾标留空占位',
  },
  {
    file: 'CronRail.tsx',
    headerRows: 1,
    interactive: true,
    subRows: true,
    dismissible: false,
    trail: 'chevron',
    note: '定时任务去向：CalendarClock 类别图标；「处理」在 actions，标题后带方向箭头',
  },
  {
    file: 'WorktreeMergeBar.tsx',
    headerRows: 1,
    interactive: true,
    subRows: false,
    dismissible: false,
    trail: 'chevron',
    note: '合流条：GitMerge 类别图标 + busy 时外叠星轨（契约 49，不换 spinner）',
  },
  {
    file: 'race/RaceStatusPill.tsx',
    headerRows: 1,
    interactive: true,
    subRows: true,
    dismissible: true,
    trail: 'chevron',
    note: '赛马：单 16px 类别槽（状态字形贴标题 + 内联箭头）；CTA 在 actions、耗时在 metrics 贴 R-12',
  },
  {
    file: 'QueuePanel.tsx',
    headerRows: 1,
    interactive: true,
    subRows: false,
    dismissible: false,
    trail: 'chevron',
    note: '等待发送队列（自 Composer 抽出独立成文件）：清单行走 railRowClass 复用同一行壳 class',
  },
  {
    file: 'composer/GoalBar.tsx',
    headerRows: 1,
    interactive: false,
    subRows: false,
    dismissible: false,
    trail: 'none',
    note: 'Goal 行条（自 Composer 抽出独立成文件）：动作用 actions、计时器在 metrics 贴右缘 R-12（无折叠语义）',
  },
  {
    file: 'sessionLink/SessionLinkLoopRail.tsx',
    headerRows: 1,
    interactive: true,
    subRows: true,
    dismissible: true,
    trail: 'chevron',
    note: '跨对话链路与保护：Link2 / ShieldAlert 类别图标（阻断态换警示图标）；待回传行与阻断行走 RailRow，清除提示在 dismiss',
  },
];
