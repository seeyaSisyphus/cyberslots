/**
 * 桌面行条行壳的唯一实现（输入框上方 TopRails，契约 256 / 441 / 542）。
 *
 * `RailHeaderRow` 采用具名插槽：`icon` / `title` 必填，`badge` / `summary` / `actions` /
 * `metrics` / `trail` / `dismiss` 选填，由本文件与 `railLayout.ts` 统一固定同轴布局（设计 1）：
 *
 * ```
 * [① icon 16px] [② title] [badge] [chevron?] [summary flex-1] ([dismiss?]) [actions?] [③ metrics?] ([dismiss?])
 * ```
 *
 * · 左右统一 `12px` 对称内边距（`pl-3 pr-3`），不再为隐身关闭按钮常驻预留 `32px` 右侧空槽；
 * · 方向箭头 `RailChevron`（`›` / `⌄`）内联紧跟标题 / 角标，位于主行可点 `<button>` 内；
 * · `dismiss` 隐藏按钮在 `RAIL_DISMISS_SLOT` 内常态 `-ml-2 w-0`（净占 `0px`），仅在
 *   `group-hover` / `focus-within` 时滑出 `20px`；无 `actions` 时位于最右 `[metrics] [dismiss]`，
 *   存在 `actions` 时固定插在 `actions` 左侧 `[dismiss] [actions] [metrics]`，保证交互按钮位置恒定。
 *
 * 与移动端 `mobile/src/components/RailRow.tsx` 保持「行壳唯一实现 + 收口交互口径」，调用方禁止手写几何。
 */

import { ChevronRight } from 'lucide-react';
import type { ReactNode } from 'react';

import { RailDismissButton } from './RailDismissButton';
import {
  RAIL_DISMISS_SLOT,
  RAIL_HEADER_BTN,
  RAIL_HEADER_ROW,
  RAIL_HINT,
  RAIL_LEAD_SLOT,
  RAIL_METRICS,
  RAIL_ROW,
  RAIL_ROW_SCROLL_GUTTER,
  RAIL_TRAIL_ACTIONS,
} from './railLayout';
import { Tip } from './Tip';

/** ① 行首类别图标槽（16px）：主行放类别图标，展开行放状态/类别图标。 */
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

/** 折叠/跳转方向箭头：紧跟标题/角标后，收起向右 `›`，展开顺时针 90° 指下。 */
export function RailChevron({ expanded = false, className = '' }: { expanded?: boolean; className?: string }): JSX.Element {
  return (
    <ChevronRight
      size={11}
      data-rail-chevron=""
      className={`-ml-1 shrink-0 text-ink-faint/75 transition-transform duration-150 group-hover:text-ink-faint ${
        expanded ? 'rotate-90' : ''
      } ${className}`.trim()}
    />
  );
}

/** ③ 指标列（耗时 / 事件数 / 增删 / 进度）：常态右缘贴 `R-12`。 */
export function RailMetrics({ children, className = '' }: { children?: ReactNode; className?: string }): JSX.Element {
  return (
    <span data-rail-metrics="" className={`${RAIL_METRICS} ${className}`.trim()}>
      {children}
    </span>
  );
}

/**
 * ⑤ 展开行右侧 32px 槽位动作按钮（24×24，绝对定位贴齐 `RailDismissButton` 槽线）：
 * 作为 `<RailRow>` 兄弟节点置于 `relative` 容器内，不打断 `<button>` 主行与指标列垂线。
 */
export function RailTrailingAction({
  label,
  onClick,
  children,
  attrs,
  className = '',
}: {
  label: string;
  onClick: () => void;
  children: ReactNode;
  attrs?: Record<`data-${string}`, string>;
  className?: string;
}): JSX.Element {
  return (
    <Tip content={label}>
      <button
        {...attrs}
        type="button"
        aria-label={label}
        onClick={(e) => {
          e.stopPropagation();
          onClick();
        }}
        className={`absolute right-1 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded text-ink-faint transition hover:bg-bg-hover ${className}`.trim()}
      >
        {children}
      </button>
    </Tip>
  );
}

export interface RailHeaderRowProps {
  /** ① 类别图标（必填）：唯一 16px 行首槽，进行态只在外侧叠星轨（契约 49）。 */
  icon: ReactNode;
  /** ① 图标色。 */
  iconTone?: string;
  /** ① 图标槽追加类（如 `relative`，供绝对定位的星轨环绕）。 */
  iconClassName?: string;
  /** ① 图标槽附加 `data-*` 锚点。 */
  iconAttrs?: Record<`data-${string}`, string>;
  /** ② 标题（必填）：恒落在 `X=36px` 轴线，自动挂 `data-rail-title`。 */
  title: ReactNode;
  /** ② 标题是否为弹性区（长标题场景）：为真则可按容器收缩省略。 */
  titleFlex?: boolean;
  /** ② 标题右侧紧邻的轻量角标（计数、分支名、状态字形等）。 */
  badge?: ReactNode;
  /** 弹性摘要（自动 `flex-1 truncate`），如后台任务的当前任务名。 */
  summary?: ReactNode;
  /** 行内小动作簇：恒在指标列**左侧**；有动作钮时隐藏钮滑出在其左侧，防按钮躲鼠标。 */
  actions?: ReactNode;
  /** ③ 指标列（耗时 / 事件数 / 增删 / 进度）：常态右缘贴 `R-12`。 */
  metrics?: ReactNode;
  /** 主行点击（展开/收起，或开大窗）。传了才可点。 */
  onClick?: () => void;
  /** 传 boolean = 原地展开型行条（标题后箭头随之旋转）。 */
  expanded?: boolean;
  ariaLabel?: string;
  disabled?: boolean;
  /** 方向箭头语义：`chevron`（默认，有 onClick 时紧跟标题/角标渲染）/ `none`（纯展示或按钮行）。 */
  trail?: 'chevron' | 'none';
  /** 隐藏动作；常态 0px 不留空槽，hover / 键盘聚焦时平滑滑出。 */
  dismiss?: { label: string; onClick: () => void };
}

/** 行条主行：具名插槽 + 对称 `pl-3 pr-3` + 标题内联箭头 + 悬停滑出隐藏钮。 */
export function RailHeaderRow({
  icon,
  iconTone,
  iconClassName,
  iconAttrs,
  title,
  titleFlex = false,
  badge,
  summary,
  actions,
  metrics,
  onClick,
  expanded,
  ariaLabel,
  disabled,
  trail = 'chevron',
  dismiss,
}: RailHeaderRowProps): JSX.Element {
  const showChevron = trail === 'chevron' && Boolean(onClick);

  // 主行可点区**只装纯展示内容**（图标 / 标题 / 角标 / 方向箭头 / 摘要）：
  // `actions` / `dismiss` 为平级兄弟，绝不塞进主行 `<button>` 产生嵌套 <button>。
  const body = (
    <>
      <RailLeadIcon tone={iconTone} className={iconClassName} attrs={iconAttrs}>
        {icon}
      </RailLeadIcon>
      <span
        data-rail-title=""
        data-rail-first-text=""
        className={`${titleFlex ? 'min-w-0 truncate' : 'shrink-0'} font-medium text-ink`}
      >
        {title}
      </span>
      {badge}
      {showChevron && <RailChevron expanded={expanded} />}
      {summary != null ? (
        <span className="min-w-0 flex-1 truncate text-ink-faint">{summary}</span>
      ) : (
        <span className="-ml-2 min-w-0 flex-1" />
      )}
    </>
  );

  const dismissSlot = dismiss ? (
    <span data-rail-dismiss-slot="" className={RAIL_DISMISS_SLOT}>
      <Tip content={dismiss.label}>
        <RailDismissButton
          label={dismiss.label}
          sizeClassName="h-5 w-5"
          onClick={(e) => {
            e.stopPropagation();
            dismiss.onClick();
          }}
        />
      </Tip>
    </span>
  ) : null;

  return (
    <div data-rail-header="" className={`group ${RAIL_HEADER_ROW}`}>
      {onClick ? (
        <button
          type="button"
          onClick={onClick}
          disabled={disabled}
          aria-expanded={expanded}
          aria-label={ariaLabel}
          className={RAIL_HEADER_BTN}
        >
          {body}
        </button>
      ) : (
        <div className={RAIL_HEADER_BTN}>{body}</div>
      )}
      {/* 有交互动作钮时隐藏钮滑出在 actions 左侧，只挤压展示文案而不让按钮躲鼠标；
          纯展示指标行滑出在最右缘，仅数字左让 24px。 */}
      {actions != null && dismissSlot}
      {actions != null && (
        <span data-rail-trail-actions="" className={RAIL_TRAIL_ACTIONS}>
          {actions}
        </span>
      )}
      {metrics != null && <RailMetrics>{metrics}</RailMetrics>}
      {actions == null && dismissSlot}
    </div>
  );
}

/**
 * 展开行（清单行 / 任务行）：与主行同一对称网格，正文恒 36px，右缘 12px。
 *
 * `as`：`li` 用于 `<ul>` 清单（行内允许再嵌真正的按钮）；`button` 整行可点；
 * `div` 纯展示。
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
 *  行条作者从这里拿几何，而不是自己拼 `pl-3 pr-3`。 */
export function railRowClass(extra = '', { scrollGutter = false }: { scrollGutter?: boolean } = {}): string {
  const base = scrollGutter ? RAIL_ROW_SCROLL_GUTTER : RAIL_ROW;
  return `${base} ${extra}`.trim();
}

/** 次级说明 / 提示列：与标题首字同列（36px），右侧同样 12px 对称边距。 */
export function RailHint({ children, className = '' }: { children: ReactNode; className?: string }): JSX.Element {
  return (
    <div data-rail-hint="" className={`${RAIL_HINT} ${className}`.trim()}>
      {children}
    </div>
  );
}

/** 展开清单内的二级分组折叠行：沿用行壳网格并由本原语自绘小箭头（合规不让业务行条自引 Chevron）。 */
export function RailSubgroupToggle({
  label,
  expanded,
  onClick,
  tone = 'text-ink-faint',
}: {
  label: ReactNode;
  expanded: boolean;
  onClick: () => void;
  tone?: string;
}): JSX.Element {
  return (
    <RailRow as="div" className="pt-1">
      <RailLeadSpacer />
      <button
        type="button"
        onClick={onClick}
        aria-expanded={expanded}
        data-rail-subgroup-toggle=""
        className={`flex min-w-0 flex-1 items-center gap-1 text-left text-[11px] font-medium transition hover:text-ink ${tone}`}
      >
        <ChevronRight
          size={11}
          className={`shrink-0 transition-transform ${expanded ? 'rotate-90' : ''}`}
        />
        <span className="truncate">{label}</span>
      </button>
    </RailRow>
  );
}
