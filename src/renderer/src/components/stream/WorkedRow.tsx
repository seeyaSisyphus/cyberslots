/**
 * WorkedRow — 桌面流内核的「已结束回合过程总折叠行」：一行 `Worked for X`，
 * 点开还原折叠下来的过程明细。主对话（`MessageList.WorkedFor`）与子代理转录
 * （`SubagentTranscript.WorkedRow`）原本各有一份逐字同构的折叠行 chrome；
 * 这里收成唯一实现，两端差异全部经 props 显式注入：
 *
 * - `padStart`：折叠行是否右移 22px。**必填、无默认值** —— 两端现状本就不同
 *   （主对话 0 起排；转录 22px，契约 305 冻结中），由调用点各自声明，本件不替
 *   任何一端选边（设计 R-01：把分歧留在调用点）。
 * - `contentClassName`：展开区内容容器类名（主对话 `gap-3`、转录 `gap-1.5`，
 *   不得「顺手统一」）。
 * - `collapsible`：折叠动画容器插槽。桌面唯一实现 `Collapsible` 属于宿主层
 *   （`MessageItem.tsx`），内核按设计 §3.5 不得 import 宿主模块，故由调用点注入。
 * - `children`：展开区内容（主对话是递归渲染项，转录是窗口化的内层条目）。
 *
 * 逐字保留的 DOM/行为：`mt-2 border-t border-line` 通宽分隔线（折叠行下方，
 * 把「过程折叠区」与回合结论正文分开）；`Worked` 文案；chevron 的 hover 行为
 * （收起态箭头默认透明、`group-hover` 才显形）。缩进只挂**按钮**、不挂外层容器，
 * 分隔线同理取通宽 —— 展开区里的过程行各自从 0 起排，跟着缩进会与顶层过程行
 * 错开一整格。
 */
import type { ReactNode } from 'react';

import { ChevronDown, ChevronRight, Clock } from 'lucide-react';

import { fmtElapsed } from '@shared/format';

import { RowIconSlot } from '../RowIconSlot';

export function WorkedRow({
  durationMs,
  open,
  onOpenChange,
  padStart,
  contentClassName,
  collapsible,
  children,
}: {
  durationMs?: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 折叠行是否右移 22px（契约 305 冻结中，两端现状不同；调用点显式传值，无默认值）。 */
  padStart: boolean;
  /** 展开区内容容器类名（两端间距刻意分叉，不得统一）。 */
  contentClassName: string;
  /** 折叠动画容器注入（宿主层 `Collapsible`，内核不得直接 import）。 */
  collapsible: (open: boolean, children: ReactNode) => ReactNode;
  children: ReactNode;
}): JSX.Element {
  return (
    <div className="text-ui">
      <button
        onClick={() => onOpenChange(!open)}
        className={padStart ? 'group flex items-center gap-2 pl-[22px]' : 'group flex items-center gap-2'}
      >
        <RowIconSlot>
          <Clock size={13} className="shrink-0 text-ink-faint transition group-hover:text-ink-soft" />
        </RowIconSlot>
        <span className="text-ink-faint transition group-hover:text-ink-soft">
          Worked{durationMs != null && durationMs > 0 ? ` for ${fmtElapsed(durationMs)}` : ''}
        </span>
        {open ? (
          <ChevronDown size={12} className="shrink-0 text-ink-faint" />
        ) : (
          <ChevronRight size={12} className="shrink-0 text-ink-faint opacity-0 transition group-hover:opacity-100" />
        )}
      </button>
      {/* codex 同款：折叠行下方的通宽分隔线，把「过程折叠区」与回合结论正文分开 */}
      <div className="mt-2 border-t border-line" />
      {collapsible(open, <div className={contentClassName}>{children}</div>)}
    </div>
  );
}
