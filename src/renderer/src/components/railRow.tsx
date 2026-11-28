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
 * ## 与「自由 children 拼装」的分界（2026-11-11 审核收口）
 *
 * 第一版把壳做成了 `<RailHeaderRow>{自由 children}</RailHeaderRow>`：几何虽然收口，
 * **结构仍可写歪** —— 实测已发生「尾标箭头被挪到按钮外，渲染成点不动的死图标」
 * （CronRail / WorktreeMergeBar / RaceStatusPill）与「漏写 `data-rail-title`」
 * （TowerRail）。原因很朴素：TypeScript 拦不住 ReactNode 里的东西。
 *
 * 故 `RailHeaderRow` 现在是**具名插槽**：`icon` / `title` 必填，`badge` / `summary` /
 * `actions` / `metrics` / `trail` / `dismiss` 选填，DOM 顺序与点击绑定由本文件唯一固定：
 *
 * ```
 * [① icon 16px] [② title] [badge] [summary flex-1] [actions] [③ metrics] | [④ trail 16px] [⑤ 隐藏槽]
 * ```
 *
 * · ④ 尾标槽里的折叠箭头**恒为可点按钮**（`onClick` 与主行同源），不存在「死箭头」；
 * · ③ 指标列右缘恒 `R-56`（④ 定宽 16 + gap 8 + ⑤ 32），调用方无法把它挤走；
 * · `actions` 恒在 ③ 左侧，故行内动作也不会把耗时列推离垂线。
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

/** ④ 尾标槽（16px 定宽）：主行放折叠箭头，展开行放空占位（`<RailTrail />`）。
 *  定宽 + 恒在 `pr-8` 之前，是「指标列恒落 `R-56`」的充要条件 —— 主行与展开行同一条垂线。 */
export function RailTrail({ children }: { children?: ReactNode }): JSX.Element {
  return (
    <span data-rail-trail="" className={RAIL_TRAIL_SLOT}>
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
  /** ② 标题是否为弹性区（长标题场景）：为真则自行 `flex-1 truncate`，不再渲染弹性留白。 */
  titleFlex?: boolean;
  /** ② 标题右侧紧邻的轻量角标（计数、分支名、状态字形等）。 */
  badge?: ReactNode;
  /** 弹性摘要（自动 `flex-1 truncate`），如后台任务的当前任务名。 */
  summary?: ReactNode;
  /** 行内小动作簇：恒在指标列**左侧**，故不会把指标列挤离 `R-56`。 */
  actions?: ReactNode;
  /** ③ 指标列（耗时 / 事件数 / 增删 / 进度）：右缘恒 `R-56`。 */
  metrics?: ReactNode;
  /** 主行点击（展开/收起，或开大窗）。传了才可点。 */
  onClick?: () => void;
  /** 传 boolean = 原地展开型行条（尾标箭头随之旋转）。 */
  expanded?: boolean;
  ariaLabel?: string;
  disabled?: boolean;
  /** ④ 尾标：`chevron`（默认，箭头本身也是可点按钮）/ `none`（无展开语义，仍留 16px 空槽）。 */
  trail?: 'chevron' | 'none';
  /** ⑤ 隐藏动作；**不传也恒定保留 32px 槽位**（右缘与同类行条贯通）。 */
  dismiss?: { label: string; onClick: () => void };
}

/** 行条主行：具名插槽 + 唯一固定 DOM 顺序 + 恒定 32px 隐藏槽（契约 542）。 */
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
  // 主行可点区**只装纯展示内容**（图标 / 标题 / 角标 / 摘要）：`actions` 里常有真正的
  // `<button>`，一旦塞进主行 `<button>` 就是非法嵌套 —— React 会报 validateDOMNesting，
  // 且内层点击冒泡到外层触发同一个 `setOpen(v => !v)`，同批两次函数式翻转正负抵消，
  // 表现为「按钮点了没反应」（2026-11-11 二审实测 CronRail「处理」永远展不开）。
  const body = (
    <>
      <RailLeadIcon tone={iconTone} className={iconClassName} attrs={iconAttrs}>
        {icon}
      </RailLeadIcon>
      <span
        data-rail-title=""
        data-rail-first-text=""
        className={`${titleFlex ? 'min-w-0 flex-1 truncate' : 'shrink-0'} font-medium text-ink`}
      >
        {title}
      </span>
      {badge}
      {summary != null && <span className="min-w-0 flex-1 truncate text-ink-faint">{summary}</span>}
      {!titleFlex && summary == null && <span className="min-w-0 flex-1" />}
    </>
  );

  // 尾标槽是否渲染：有指标列（钉死 R-56）或确有折叠箭头时必须留 16px；
  // 纯动作行条（无 metrics、trail='none'）不留，动作簇右缘直接贴 R-32。
  const showTrail = trail === 'chevron' || metrics != null;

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
      {actions != null && (
        <span data-rail-trail-actions="" className={RAIL_TRAIL_ACTIONS}>
          {actions}
        </span>
      )}
      {metrics != null && <RailMetrics>{metrics}</RailMetrics>}
      {showTrail && (
        <RailTrail>
          {trail === 'chevron' &&
            (onClick ? (
              <button
                type="button"
                onClick={onClick}
                disabled={disabled}
                aria-expanded={expanded}
                aria-label={ariaLabel}
                data-rail-trail-toggle=""
                className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-ink-faint transition hover:text-ink"
              >
                <RailChevron expanded={expanded} />
              </button>
            ) : (
              <RailChevron expanded={expanded} />
            ))}
        </RailTrail>
      )}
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
      <RailTrail />
    </RailRow>
  );
}
