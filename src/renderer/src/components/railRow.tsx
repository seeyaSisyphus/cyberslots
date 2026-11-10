/**
 * 桌面行条行壳的唯一实现（输入框上方 TopRails）。
 *
 * ## 为什么要有它
 *
 * 行条壳（`relative flex items-center gap-2 pl-3 pr-8` + 行首图标槽 + 右侧隐藏槽 +
 * 尾标箭头）此前在 12 个桌面行条里各抄一遍：于是「箭头该在左还是右」「隐藏槽留不留」
 * 「指标列贴哪条线」三个决策被复制了 12 份，改一处漏十一处（2026-11-08 用户截图：
 * 同类数据逐行锯齿、箭头左右横跳、不可隐藏的行条右缘凸出 20px）。
 *
 * 把壳收成插槽原语后，**业务行条无法再写错几何**：
 *   · 行首只有 `RailLeadIcon` / `RailLeadSpacer`（恒 16px）——不存在「无图标行」异类；
 *   · 尾标只有 `RailTrail`（恒 16px）——箭头恒在右缘 `R-32`，展开行恒留空占位；
 *   · 指标只有 `RailMetrics`——右缘恒 `R-56`，主行与展开行的耗时/数量自然同一条垂线；
 *   · 隐藏槽由 `RailHeaderRow` 的 `dismiss` 承载——不传也**恒定占位 32px**。
 *
 * 这与移动端 `mobile/src/components/RailRow.tsx` 是同一条架构（行壳唯一实现 +
 * 按压/隐藏口径收口），两端各自按自己的行高与槽宽实现，但都禁止在调用点手写几何。
 */

import { ChevronRight } from 'lucide-react';
import type { ReactNode } from 'react';

import { RailDismissButton } from './RailDismissButton';
import {
  RAIL_HEADER_BTN,
  RAIL_HEADER_ROW,
  RAIL_HINT,
  RAIL_LEAD_SLOT,
  RAIL_METRICS,
  RAIL_ROW,
  RAIL_TRAIL_ACTIONS,
  RAIL_TRAIL_SLOT,
} from './railLayout';
import { Tip } from './Tip';

/** ① 行首图标槽（16px）：主行放类别图标，展开行放状态/类别图标。 */
export function RailLeadIcon({
  children,
  className = '',
  tone = '',
  attrs,
}: {
  children: ReactNode;
  className?: string;
  /** 图标色（如 `text-accent` / `text-warn`）；默认继承。 */
  tone?: string;
  /** 只接受 `data-*`（测试/观测锚点），供需要结构锚点的行条（如 workflow）用。 */
  attrs?: Record<`data-${string}`, string>;
}): JSX.Element {
  return (
    <span {...attrs} data-rail-lead="" className={`${RAIL_LEAD_SLOT} ${tone} ${className}`.trim()}>
      {children}
    </span>
  );
}

/** ① 无图标时的行首占位（恒 16px）：让「没有图标的展开行」正文仍起于 36px。 */
export function RailLeadSpacer(): JSX.Element {
  return <span data-rail-lead="" className={RAIL_LEAD_SLOT} aria-hidden />;
}

/** ④ 尾标槽（16px 定宽）：主行放 `RailChevron`，展开行放空占位（`<RailTrail />`）。
 *  定宽 + 恒在 `pr-8` 之前，是「指标列恒落 `R-56`」的充要条件 —— 主行与展开行同一条垂线。 */
export function RailTrail({ children }: { children?: ReactNode }): JSX.Element {
  return (
    <span data-rail-trail="" className={RAIL_TRAIL_SLOT}>
      {children}
    </span>
  );
}

/** ④ 行内动作簇（Goal 的暂停/编辑/删除、赛马 CTA、超窗的换模型/压缩）：
 *  右缘恒 `R-32`，与所有行条的折叠箭头同一条竖线。 */
export function RailTrailActions({ children }: { children?: ReactNode }): JSX.Element {
  return (
    <span data-rail-trail-actions="" className={RAIL_TRAIL_ACTIONS}>
      {children}
    </span>
  );
}

/** ④ 折叠指示箭头：收起向右 `›`，展开顺时针 90° 指下（手风琴公理）。 */
export function RailChevron({ expanded = false }: { expanded?: boolean }): JSX.Element {
  return (
    <ChevronRight
      size={12}
      data-rail-chevron=""
      className={`shrink-0 text-ink-faint transition-transform ${expanded ? 'rotate-90' : ''}`}
    />
  );
}

/** ③ 指标列（耗时 / 事件数 / 增删 / 进度）：右缘恒 `R-56`。 */
export function RailMetrics({ children, className = '' }: { children?: ReactNode; className?: string }): JSX.Element {
  return (
    <span data-rail-metrics="" className={`${RAIL_METRICS} ${className}`.trim()}>
      {children}
    </span>
  );
}

/** 行条主行外框：恒定 32px 隐藏槽 + 悬停浮现的隐藏按钮（不传 `dismiss` 也留位）。 */
export function RailHeaderRow({
  dismiss,
  className = '',
  children,
}: {
  /** 不传 = 该行条不允许手动隐藏，但**仍然保留 32px 槽位**（右缘与同类行条贯通）。 */
  dismiss?: { label: string; onClick: () => void };
  className?: string;
  children: ReactNode;
}): JSX.Element {
  return (
    <div data-rail-header="" className={`group ${RAIL_HEADER_ROW} ${className}`.trim()}>
      {children}
      {dismiss && (
        <Tip content={dismiss.label}>
          <RailDismissButton
            label={dismiss.label}
            onClick={(e) => {
              e.stopPropagation();
              dismiss.onClick();
            }}
            className="absolute right-1 top-1/2 -translate-y-1/2 opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
          />
        </Tip>
      )}
    </div>
  );
}

/** 主行可点区（整行展开/收起，或整行开大窗）：尾标与指标一律放在它内部。 */
export function RailHeaderButton({
  onClick,
  expanded,
  ariaLabel,
  disabled,
  children,
}: {
  onClick?: () => void;
  /** 传它 = 原地展开型行条（同时驱动 `RailChevron` 的旋转）。 */
  expanded?: boolean;
  ariaLabel?: string;
  disabled?: boolean;
  children: ReactNode;
}): JSX.Element {
  if (!onClick) {
    return <div className={RAIL_HEADER_BTN}>{children}</div>;
  }
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-expanded={expanded}
      aria-label={ariaLabel}
      className={RAIL_HEADER_BTN}
    >
      {children}
    </button>
  );
}

/**
 * 展开行（清单行 / 任务行）：与主行同一网格，正文恒 36px。
 *
 * `as`：`li` 用于 `<ul>` 清单（行内允许再嵌真正的按钮）；`button` 整行可点；
 * `div` 纯展示。**无论哪种，行首与尾标槽都由本组件保证**。
 */
export function RailRow({
  as = 'div',
  onClick,
  ariaLabel,
  expanded,
  className = '',
  children,
}: {
  as?: 'li' | 'button' | 'div';
  onClick?: () => void;
  ariaLabel?: string;
  expanded?: boolean;
  className?: string;
  children: ReactNode;
}): JSX.Element {
  const cls = `${RAIL_ROW} ${className}`.trim();
  if (as === 'li') return <li className={cls}>{children}</li>;
  if (as === 'button') {
    return (
      <button type="button" onClick={onClick} aria-label={ariaLabel} aria-expanded={expanded} className={cls}>
        {children}
      </button>
    );
  }
  return <div className={cls}>{children}</div>;
}

/** 需要自定义容器（如可拖拽的队列行 `<div draggable>`）时复用同一行壳 class ——
 *  行条作者从这里拿几何，而不是自己拼 `pl-3 pr-8`。 */
export function railRowClass(extra = ''): string {
  return `${RAIL_ROW} ${extra}`.trim();
}

/** 次级说明 / 提示列：与标题首字同列（36px），右侧让出隐藏槽。 */
export function RailHint({ children, className = '' }: { children: ReactNode; className?: string }): JSX.Element {
  return (
    <div data-rail-hint="" className={`${RAIL_HINT} ${className}`.trim()}>
      {children}
    </div>
  );
}
