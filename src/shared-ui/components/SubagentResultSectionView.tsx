/**
 * SubagentResultSectionView — 子代理「任务 / 结果摘要」分段块的跨端唯一实现。
 *
 * 桌面 `SubagentTranscript.SubagentSection`（bare / 非 bare 两档）与移动
 * `SubagentTranscript.SubagentResultSummary` 的分段外壳（标签 + 段级 chrome）在此
 * 收口；两端只在旧位置保留公开名（`SubagentSection` / `SubagentResultSummary`），
 * 由端内适配器（宿主公开函数）注入 `renderMarkdown`（markdown 唯一壳）—— 共享层
 * **不持有 i18n、也不直接渲染 markdown**（契约 455 / R4）。端内
 * `./SubagentResultSection` 只是本文件的薄 re-export（注册表按共享导出名对三端做 parity）。
 *
 * 端内差异只经 props 注入（**不统一**）：
 *  - `chromeClassName`：分段外壳。桌面非 bare 档 `border-t border-line bg-bg-panel
 *    px-3 py-2`；移动 `border-t border-line/60 bg-bg-canvas/40 px-3 py-2.5`；桌面 bare
 *    档传 `undefined` = 只出内容（外壳与分隔线由父容器给，避免双层 padding/border）。
 *  - `labelClassName`：标签字号（桌面 `text-[10px]` / 移动 `text-[9.5px]`，刻意不统一）。
 *  - `renderMarkdown`：正文 markdown 唯一壳（桌面 `MdRender`、移动 `Md`）。
 *    **左缘强调条与 `max-h-60` 也随注入的正文块留在端内**：桌面正文容器必须是
 *    `.md-body.max-h-60`（既有锚点按此定位，`MdRender` 的 `className` 就落在容器上），
 *    移动的正文容器不带 `md-body`（`Md` 在容器内部自带），两端容器类名不同 —— 写死在
 *    共享层会让一端要么丢 `.md-body`、要么多套一层，故由 `renderMarkdown` 自带。
 *
 * 正文一律直接全文渲染（不再按字符阈值默认折叠，避免用户进入查看内容时再多点一次；
 * 高度由端内 `max-h-60 overflow-auto` 容器承载滚动）。
 */
import type { ReactNode } from 'react';

export interface SubagentResultSectionViewProps {
  /** 段标签（端内 `useT` 注入：任务 / 结果摘要）。 */
  label: string;
  /** 段正文原文（不做任何裁剪，直接全文渲染）。 */
  text: string;
  /** 正文 markdown 唯一壳（共享层禁止直接 ReactMarkdown / 禁止 useT）。 */
  renderMarkdown: (text: string) => ReactNode;
  /** 段级外壳类名；缺省 = 只出内容（桌面 bare 档）。 */
  chromeClassName?: string;
  /** 标签附加类名（字号由端内注入：桌面 10px / 移动 9.5px）。 */
  labelClassName?: string;
}

export function SubagentResultSectionView({
  label,
  text,
  renderMarkdown,
  chromeClassName,
  labelClassName = '',
}: SubagentResultSectionViewProps): JSX.Element {
  const body = (
    <>
      <div className={`mb-1.5 font-semibold uppercase tracking-wider text-ink-faint ${labelClassName}`}>{label}</div>
      {renderMarkdown(text)}
    </>
  );
  return chromeClassName ? <div className={chromeClassName}>{body}</div> : <>{body}</>;
}
