/**
 * SubagentResultSectionView — 子代理「任务 / 结果摘要」分段块的跨端唯一实现。
 *
 * 桌面 `SubagentTranscript.SubagentSection`（bare / 非 bare 两档）与移动
 * `SubagentTranscript.SubagentResultSummary` 的分段外壳（标签 + 段级 chrome + 长正文
 * 折叠）在此收口；两端只在旧位置保留公开名（`SubagentSection` /
 * `SubagentResultSummary`），由端内适配器（宿主公开函数）注入 `labels`（i18n）与
 * `renderMarkdown`（markdown 唯一壳）—— 共享层**不持有 i18n、也不直接渲染 markdown**
 * （契约 455 / R4）。端内 `./SubagentResultSection` 只是本文件的薄 re-export
 * （注册表按共享导出名对三端做 parity）。
 *
 * 端内差异只经 props 注入（**不统一**）：
 *  - `chromeClassName`：分段外壳。桌面非 bare 档 `border-t border-line bg-bg-panel
 *    px-3 py-2`；移动 `border-t border-line/60 bg-bg-canvas/40 px-3 py-2.5`；桌面 bare
 *    档传 `undefined` = 只出内容（外壳与分隔线由父容器给，避免双层 padding/border）。
 *  - `labelClassName`：标签字号（桌面 `text-[10px]` / 移动 `text-[9.5px]`，刻意不统一）。
 *  - `renderMarkdown`：正文 markdown 唯一壳（桌面 `MdRender`、移动 `LongBodyMd`）。
 *    **左缘强调条与 `max-h-60` 也随注入的正文块留在端内**：桌面正文容器必须是
 *    `.md-body.max-h-60`（既有锚点按此定位，`MdRender` 的 `className` 就落在容器上），
 *    移动的正文容器不带 `md-body`（`Md` 在容器内部自带），两端容器类名不同 —— 写死在
 *    共享层会让一端要么丢 `.md-body`、要么多套一层，故由 `renderMarkdown` 自带。
 *  - `collapsible`：本段是否在**段级**折叠长正文。桌面为 true（标签下方出折叠行，
 *    展开才把 markdown 挂进 DOM）；移动为 false —— 手机端三处长正文（过程流正文 /
 *    任务书 / 结果摘要）统一由 `LongBodyMd` 在正文内部折叠（同一枚 chevron 行 +
 *    触觉反馈 + 220ms 动画），段级再折一次就是第二套折叠交互（`TurnParts.LongBodyMd`
 *    明文要求三处共用）。两端折叠语义同源：`isLongSubagentBody` 判定
 *    `> SUBAGENT_LONG_BODY_CHARS` 默认收起、展开后逐字全文（折叠 ≠ 截断）。
 *  - `labels`：折叠行文案（端内 `useT` 注入）；`collapsible=false` 的端不消费，
 *    但接口按共享契约保留（与桌面同形，避免端内再分叉一套 props）。
 *
 * 折叠状态与桌面旧 `useLongBodyFold` 逐字一致：「一旦展开过就不再自动回落」的钉住态
 * —— 正文随流式 delta 长大跨过阈值时不能从眼前收起（用户正读到一半）；首帧即超阈值
 * （打开一张历史卡）才默认收起。折叠行本身沿用桌面 `LongBodyToggle` 的逐字视觉
 * （14px 行图标插槽 + 12px 行文本 + 行尾 chevron）：该行只服务 `collapsible=true` 的
 * 桌面分段，移动端段级不折叠、不渲染本行。
 */
import { useState, type ReactNode } from 'react';

import { ChevronDown, ChevronRight } from 'lucide-react';

import { isLongSubagentBody } from '@shared/subagentTranscript';

import { RowIconSlot } from './RowIconSlot';

export interface SubagentResultSectionLabels {
  /** 展开态折叠行文案（端内 `useT('subagentLongBodyCollapse')` 注入）。 */
  collapse: string;
  /** 收起态折叠行文案，带体量数字（端内 `useT('subagentLongBody', { n })` 注入）。 */
  expand: (n: number) => string;
}

export interface SubagentResultSectionViewProps {
  /** 段标签（端内 `useT` 注入：任务 / 结果摘要）。 */
  label: string;
  /** 段正文原文（折叠判定按它算体量；不做任何裁剪）。 */
  text: string;
  /** 正文 markdown 唯一壳（共享层禁止直接 ReactMarkdown / 禁止 useT）。 */
  renderMarkdown: (text: string) => ReactNode;
  /** 段级外壳类名；缺省 = 只出内容（桌面 bare 档）。 */
  chromeClassName?: string;
  /** 标签附加类名（字号由端内注入：桌面 10px / 移动 9.5px）。 */
  labelClassName?: string;
  /** 是否在段级折叠超长正文（桌面 true / 移动 false，见文件头）。 */
  collapsible: boolean;
  /** 折叠行文案（端内 i18n 注入）。 */
  labels: SubagentResultSectionLabels;
}

export function SubagentResultSectionView({
  label,
  text,
  renderMarkdown,
  chromeClassName,
  labelClassName = '',
  collapsible,
  labels,
}: SubagentResultSectionViewProps): JSX.Element {
  // 钉住态初值 = 挂载那一刻是不是短正文（与旧 `useLongBodyFold` 同款；必须是 state，
  // 用户点「收起」要真的收起）。`collapsible=false` 的端不渲染折叠行，但仍保持同一
  // hook 调用顺序（React Hook 规则）。
  const [pinned, setPinned] = useState<boolean>(() => !isLongSubagentBody(text));
  const [open, setOpen] = useState(false);
  const long = collapsible && isLongSubagentBody(text);
  // 兜底：同一实例被复用到更短的正文（长起手 → 变短）时同样保持展开。
  if (!isLongSubagentBody(text) && !pinned) setPinned(true);
  const expanded = open || pinned;
  const toggle = (): void => {
    if (expanded) {
      setPinned(false);
      setOpen(false);
    } else {
      setOpen(true);
    }
  };

  const body = (
    <>
      <div className={`mb-1.5 font-semibold uppercase tracking-wider text-ink-faint ${labelClassName}`}>{label}</div>
      {long && (
        <button onClick={toggle} className="group flex items-center gap-2">
          <RowIconSlot>
            <span className="h-[12px] w-[3px] shrink-0 rounded-full bg-ink-faint/50" />
          </RowIconSlot>
          <span className="text-[12px] leading-[20px] text-ink-soft transition group-hover:text-ink">
            {expanded ? labels.collapse : labels.expand(text.length)}
          </span>
          {expanded ? (
            <ChevronDown size={12} className="shrink-0 text-ink-faint" />
          ) : (
            <ChevronRight size={12} className="shrink-0 text-ink-faint opacity-0 transition group-hover:opacity-100" />
          )}
        </button>
      )}
      {(!long || expanded) && renderMarkdown(text)}
    </>
  );
  return chromeClassName ? <div className={chromeClassName}>{body}</div> : <>{body}</>;
}
