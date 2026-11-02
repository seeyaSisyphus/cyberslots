/**
 * 桌面输入框上方行条（TopRails）对齐注册表 —— 契约 256 的机器可读口径。
 *
 * 每条行条声明「首个文本槽（跳过行首图标）/ 展开内容列」的期望内距（px）。
 * **不是全桌面统一 32**：前导槽宽度由各行条自己的语义决定（无图标 20、14 图标 + 6 间距、
 * 16 图标 + 8 间距、双 lead 等），门禁判的是「同一行条 header 与展开内容相等」，
 * 并对照本表的绝对值。
 *
 * 新增桌面行条应在此登记（`test/conformance/rails.conformance.test.ts` 会扫所有
 * `from './railLayout'` 的组件并断言已登记）；没有展开内容/看板型行条把 `list` 留空
 * 并在 `note` 写明理由。**未标 `exempt` 的条目由 `RailAlignment.test.tsx` 几何断言
 * 覆盖；`exempt` 条目只是人工核对口径，不参与几何断言，但仍可按 `constants` 做源码
 * 常量消费检查。**
 */
export interface RailAlignmentSpec {
  /** 相对 `src/renderer/src/components/` 的文件名。 */
  file: string;
  /** 首个文本槽内距（跳过行首箭头/类别图标；Background 的类别 chip 算首个文本）。 */
  header: number;
  /** 展开清单正文列内距（px）；无清单留空。 */
  list?: number;
  /** 展开后的次级说明/提示列内距（px）；无则留空。 */
  hint?: number;
  /** 该行条提示应使用的常量（`RAIL_HINT_AFTER_LEAD_ICON` = 52 / `RAIL_HINT_AFTER_ICON` = 36）。 */
  hintConstant?: 'RAIL_HINT_AFTER_LEAD_ICON' | 'RAIL_HINT_AFTER_ICON';
  /**
   * 源码扫描要求消费的常量（默认按 `header` / `list` / `hint` 推导）；
   * 豁免项显式列出自己实际消费的常量，空数组表示尚未接入。
   */
  constants?: Array<'header' | 'btn' | 'list' | 'hint'>;
  /** 不参与几何断言的行条：写明口径与理由。 */
  exempt?: string;
  /** 口径说明（为什么是这个值 / 为什么豁免）。 */
  note: string;
}

export const DESKTOP_RAIL_ALIGNMENT: RailAlignmentSpec[] = [
  { file: 'ChangesBar.tsx', header: 32, list: 32, note: 'chevron 20px 前导槽：12 + 20 = 32' },
  { file: 'PlanWidget.tsx', header: 32, list: 32, note: '14px 图标槽 + 6px 间距：12 + 14 + 6 = 32' },
  {
    file: 'ShadowGitRail.tsx',
    header: 52,
    hint: 52,
    hintConstant: 'RAIL_HINT_AFTER_LEAD_ICON',
    note: 'chevron 后还有 12px 类别图标：12 + 12 + 8 + 12 + 8 = 52；提示与标题首字同列',
  },
  {
    file: 'BackgroundRail.tsx',
    header: 36,
    list: 36,
    hint: 36,
    hintConstant: 'RAIL_HINT_AFTER_ICON',
    constants: ['header', 'btn', 'hint'],
    exempt: '16px 图标行：36/36 已同轴；展开内容是任务行而非 ul 清单，几何断言留给组件测试',
    note: '16px 图标 + 8px 间距：12 + 16 + 8 = 36（首个文本槽是类别 chip）',
  },
  {
    file: 'Composer.tsx',
    header: 32,
    list: 31,
    constants: [],
    exempt: 'QueuePanel 契约 256 明写 13px 手柄 + 6px = 19px 槽 → 31；标题行是 32（1px 差，待产品裁决是否统一）',
    note: 'QueuePanel 31px 口径（标题 32 / 清单 31）',
  },
  {
    file: 'race/RaceStatusPill.tsx',
    header: 58,
    constants: [],
    exempt: '双 lead（chevron + 类别图标 + 阶段徽标），不套 20px 槽',
    note: '双 lead 行条',
  },
  {
    file: 'TowerRail.tsx',
    header: 52,
    constants: ['header'],
    exempt: '看板型展开（任务/成员分区），非清单；主行已接 RAIL_HEADER_ROW',
    note: '看板行条',
  },
  {
    file: 'ContextOverflowRail.tsx',
    header: 32,
    constants: ['header'],
    exempt: '无展开内容，仅统一主行壳（无主行按钮）',
    note: '纯动作行条',
  },
];
