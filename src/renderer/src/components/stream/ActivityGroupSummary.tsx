/**
 * ActivityGroupSummary — 桌面流内核的「工具活动组摘要行」：行首图标 + 一行概览
 * （折叠态短语 / 多类别调用数），点击展开组内全部条目。
 *
 * 主对话（`MessageList.ToolSummary`）与子代理转录（`SubagentTranscript.TranscriptItem`
 * 的 tools 分支）原本各有一份逐字同构的摘要行 chrome；这里收成唯一实现，两端差异
 * 全部经 props 显式注入，**不得「顺手统一」**（设计 Step 11 风险项）：
 *
 * - `summaryClassName`：摘要文字类名。主对话 `text-ink-faint transition
 *   group-hover:text-ink-soft`（默认弱色、hover 提亮），转录 `text-[12px]
 *   leading-[20px] text-ink-soft`（过程流里的小字常亮）—— 两端口径本就不同。
 * - `railClassName`：展开区导轨容器类名。主对话 `mt-1.5 gap-1.5`（宽松呼吸），
 *   转录 `mt-1 gap-0.5 pb-0.5`（过程流条目密集、展开区贴底不留白）—— 同样刻意分叉。
 * - `windowed`：组内条目是否按尾部窗口懒渲染。转录的组内条目可能上百上千（去截断
 *   后一组连续 read/search 会全并进一组），必须与顶层同粒度窗口化（×N 不会被窗口
 *   边界切开）；主对话由 `MessageList` 自己的渲染管线负责，不在这里二次开窗。
 * - `icon`：行首图标节点。主对话按 `activityLeadKind` 选 shell/explore 图标；转录是
 *   3px 竖条占位 —— 形状与颜色都不同，故整节点注入而不是参数化 size/颜色。
 * - `failed`：失败计数（仅 >0 时出现）；转录不传（其工具行自带失败态）。
 * - `breakdown`：展开态分类明细（调用点传 `formatActivitySummary(counts, 'expanded')`
 *   原文，本件不重算）；仅展开后渲染在摘要按钮下方，自然换行、不截断。
 * - `groupSummary`：引擎对这批工具调用的一行摘要（claude `tool_use_summary`），
 *   模型原文不翻译、不可点；只有主对话传。收起态保持既有位置（摘要按钮下一行），
 *   展开后移入折叠内容 —— 展开顺序严格为 breakdown → groupSummary → 导轨明细，
 *   两态各出现一次，不得重复。
 * - `collapsible`：展开动画容器。桌面唯一实现位于 `stream/leaves/Collapsible`
 *   （宿主 `MessageItem` 再导出），内核按设计 §3.5 不得直接 import 宿主模块，
 *   故由调用点注入。
 *
 * 逐字保留的 DOM/行为：`text-ui` 外壳、`group flex items-center gap-2` 摘要按钮、
 * 行首 14px `RowIconSlot`、`failed N` 计数（`text-err`）、收起态引擎摘要行
 * （`data-tool-group-summary`、`pl-[22px]` 与摘要文字左缘同轴）、chevron 收起态
 * 默认透明且 `group-hover` 才显形、导轨 `ml-[6px] … border-l-2 border-line pl-3.5`
 * （2px 边框中心落在行图标插槽中心 7px 处）—— 与主对话 ToolGroup 同款口径。
 * 展开态分类行独有 `data-activity-breakdown`（pl-[22px] 同轴、弱色、自然换行）。
 *
 * 本件不 import 任何宿主组件、store、i18n（依赖方向由
 * `test/streamKernel.imports.test.ts` 守门，设计 §3.5）—— 摘要行的具体渲染件
 * 一律插槽注入。
 */
import { Fragment, type ReactNode } from 'react';

import { ChevronDown, ChevronRight } from 'lucide-react';

import { RowIconSlot } from '../RowIconSlot';
import { ActivitySummaryDetails } from './ActivitySummaryDetails';
import { TailWindowed } from './TailWindowed';

/** 组内一行至少要能给出稳定 key（`entries[0].id`，与 `collapseSnapshotRuns` 同规）。 */
type SummaryRow = { entries: Array<{ id: string }> };

/** 行 key：折叠行的代表条目 id（窗口开关与直接渲染共用同一条口径）。 */
function rowKeyOf<TRow extends SummaryRow>(row: TRow): string {
  return row.entries[0]!.id;
}

export function ActivityGroupSummary<TRow extends SummaryRow>({
  icon,
  summary,
  breakdown,
  summaryClassName,
  failed,
  groupSummary,
  groupSummaryClassName,
  railClassName,
  windowed = false,
  rows,
  open,
  onOpenChange,
  collapsible,
  renderRow,
}: {
  /** 行首图标节点（主对话 shell/explore 图标、转录 3px 竖条）。 */
  icon: ReactNode;
  /** 概览文案（英文标注，不随界面语言变化）。 */
  summary: string;
  /** 展开态分类明细（共享 `formatActivitySummary(..., 'expanded')`）；空串不渲染。 */
  breakdown: string;
  /** 摘要文字类名（两端刻意分叉，调用点传原值）。 */
  summaryClassName: string;
  /** 失败计数：>0 才渲染 `{failed} failed`。 */
  failed?: number;
  /** 引擎摘要原文（折叠态第二行；展开后位于分类明细之后，`data-tool-group-summary`）。 */
  groupSummary?: string;
  /** 引擎摘要行类名（缺省为原主对话口径）。 */
  groupSummaryClassName?: string;
  /** 展开区导轨容器类名（两端间距刻意分叉，调用点传原值）。 */
  railClassName: string;
  /** 组内条目是否尾部窗口化（转录 true；主对话不二次开窗）。 */
  windowed?: boolean;
  /** 折叠后的组内行（`collapseSnapshotRuns` 的结果）。 */
  rows: readonly TRow[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 折叠动画容器注入（宿主层 `Collapsible`，内核不得直接 import）。 */
  collapsible: (open: boolean, children: ReactNode) => ReactNode;
  /** 组内一行的渲染（思考 / ×N 快照 / 工具行由调用点分派）。 */
  renderRow: (row: TRow) => ReactNode;
}): JSX.Element {
  return (
    <div className="text-ui">
      <button onClick={() => onOpenChange(!open)} className="group flex items-center gap-2">
        <RowIconSlot>{icon}</RowIconSlot>
        <span className={summaryClassName}>{summary}</span>
        {failed != null && failed > 0 && <span className="shrink-0 text-err">{failed} failed</span>}
        {open ? (
          <ChevronDown size={12} className="shrink-0 text-ink-faint" />
        ) : (
          <ChevronRight size={12} className="shrink-0 text-ink-faint opacity-0 transition group-hover:opacity-100" />
        )}
      </button>
      <ActivitySummaryDetails
        open={open}
        breakdown={breakdown}
        groupSummary={groupSummary}
        groupSummaryClassName={groupSummaryClassName}
        collapsible={(body) => collapsible(open, body)}
      >
        <div className={railClassName}>
          {windowed ? (
            <TailWindowed items={rows} keyOf={rowKeyOf} render={renderRow} />
          ) : (
            // 不开窗时逐行直出：Fragment 只承载 key，版式上与直接映射逐字等价
            // （`contents` 包裹是 TailWindowed 的窗口计数锚点，不能在这里多套一层）。
            rows.map((row) => <Fragment key={rowKeyOf(row)}>{renderRow(row)}</Fragment>)
          )}
        </div>
      </ActivitySummaryDetails>
    </div>
  );
}
