/**
 * RailRow — 输入框上方「行条行壳」的唯一实现（移动端）。
 *
 * ## 为什么要有它
 *
 * 行条栈里每个行条都手抄过同一串壳：`min-h-[34px] px-3 py-1.5 text-[11.5px]`
 * + 按压反馈 + 20px 图标槽 + 右侧 12px 微箭头。2026-10 一次「去掉点击背景色」
 * 的改动因此要扫 11 个文件（9 个 pill + 会话页两处内联行）—— 同一条设计决策被
 * 复制了 11 份，改一处就漏十处。本文件把这些壳收成单一真源：
 *
 *   · `RailShell`     —— 单向顶线外框（契约 443：每行只和「上方是否真有行条」，
 *                        由 RailStack 的 separator 下发，**禁止**行条自己算）；
 *   · `RailHeaderRow` —— 主行具名插槽壳：icon 必填，固定首尾槽与按钮层级，
 *                        自动分流整行按钮 / 主行按钮+兄弟动作 / 非整行混合控件；
 *   · `RailRow`       —— 34px 行容器（不响应点击；供「行内还有兄弟动作」的行条）；
 *   · `RailRowButton` —— 可点行（`full` 整宽带内边距 / `bare` 行内弹性可点区）；
 *   · `RailIconSlot`  —— 左缘 20px 居中图标槽（首字同轴，契约 49）；
 *   · `RailChevron`   —— 右缘 20px 槽内 12px 微箭头（收起向右 `›`，展开 `rotate-90`）。
 *
 * ## 按压反馈
 *
 * 只用 `active:opacity-70`（中性微变淡）。**严禁** `active:bg-*` / `hover:bg-*`：
 * 行条是「只看不跳」的状态条，触屏上 tap 触发的 `:hover` 会粘滞成一整块灰底
 * （契约 357「触屏没有 hover」/ 2026-10 用户裁决「没必要出背景色」）。
 * 这条由 `test/conformance/rails.conformance.test.ts` 机器守着。
 */

import type { CSSProperties, ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';

/** 行条单向顶线（40% 淡线）：全仓唯一来源，禁止在调用点内联同一串 color-mix。 */
export const RAIL_TOP_LINE = '1px solid color-mix(in srgb, var(--line) 40%, transparent)';

/** 行条按压反馈的唯一类名（契约：行条不出背景色，只做中性微变淡）。 */
export const RAIL_PRESS = 'transition active:opacity-70';

/** `separator` → 顶线样式（undefined 即不画线：保持「没有上方行条就没有线」）。 */
export function railSeparatorStyle(separator: boolean | undefined): CSSProperties | undefined {
  return separator ? { borderTop: RAIL_TOP_LINE } : undefined;
}

/**
 * 行条外框：只负责**单向顶线**，不参与布局（内边距与行高归 RailRow/RailRowButton）。
 *
 * 外框恒定存在（只有 style 变），因此上方行条出现/消失不会让本行 React 重新
 * 挂载 —— 用条件包裹（`separator ? <div>{btn}</div> : btn`）会在切换时整行重挂，
 * 丢掉焦点与展开动画状态。
 */
export function RailShell({
  separator = false,
  className = '',
  style,
  children,
}: {
  separator?: boolean;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}): JSX.Element {
  return (
    <div className={className || undefined} style={{ ...railSeparatorStyle(separator), ...style }}>
      {children}
    </div>
  );
}

/** 34px 行容器：图标槽 + 文本 + 右侧态势/动作的对齐基准（不响应点击）。 */
export function RailRow({
  className = '',
  style,
  children,
}: {
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}): JSX.Element {
  return (
    <div
      className={`flex min-h-[34px] items-center gap-1.5 px-3 py-1.5 text-[11.5px] ${className}`}
      style={{ color: 'var(--ink-faint)', ...style }}
    >
      {children}
    </div>
  );
}

/**
 * 可点行：
 * - `full`（默认）—— 整宽行，内边距自带（行条本体即按钮的形态）；
 * - `bare` —— 行内弹性可点区（外层已有 RailRow 提供 34px/内边距，行内还有兄弟动作）。
 */
export function RailRowButton({
  onClick,
  expanded,
  ariaLabel,
  disabled,
  variant = 'full',
  className = '',
  style,
  children,
}: {
  onClick: () => void;
  /** 原地展开型行条传它（同时驱动 RailChevron 的旋转）。 */
  expanded?: boolean;
  ariaLabel?: string;
  disabled?: boolean;
  variant?: 'full' | 'bare';
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}): JSX.Element {
  const shell =
    variant === 'full'
      ? `flex min-h-[34px] w-full items-center gap-1.5 px-3 py-1.5 text-left text-[11.5px] ${RAIL_PRESS}`
      : `flex min-w-0 flex-1 items-center gap-1.5 text-left ${RAIL_PRESS}`;
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-expanded={expanded}
      aria-label={ariaLabel}
      className={`${shell} ${className}`}
      style={style}
    >
      {children}
    </button>
  );
}

/** 左缘 20px 居中图标槽（首字同轴基准，契约 49）。
 *  `attrs` 只接受 `data-*`（测试/观测锚点），供必需结构锚点的行条（如 workflow）用。 */
export function RailIconSlot({
  className = '',
  style,
  attrs,
  children,
}: {
  className?: string;
  style?: CSSProperties;
  attrs?: Record<`data-${string}`, string>;
  children: ReactNode;
}): JSX.Element {
  return (
    <span {...attrs} className={`flex h-5 w-5 shrink-0 items-center justify-center ${className}`} style={style}>
      {children}
    </span>
  );
}

/** 右缘尾标占位槽（20px，与 `RailChevron` / 行内动作图标槽同宽）：
 *  展开行的指标（事件数 / 耗时 / 排期）必须与主行同类元素落在同一条右缘线上 ——
 *  没有这个占位，指标就会向右顶进箭头槽 20px，主行与展开行逐行错位。 */
export function RailTrailSpacer({ className = '' }: { className?: string }): JSX.Element {
  return <span className={`flex h-5 w-5 shrink-0 items-center justify-center ${className}`.trim()} aria-hidden />;
}

/** 行条「类别 chip」的唯一视觉（细描边 + 次级文字）。
 *  **严禁**再用 `rounded-full bg-bg-active` + `text-ink-faint`：那是「已完成 / 禁用」
 *  的中性死灰底，放在进行中的行上会被读成任务已经结束（2026-11-08 用户报障）。 */
export const RAIL_KIND_CHIP =
  'shrink-0 rounded border border-line bg-bg-panel px-1.5 py-0.5 text-[9.5px] font-medium leading-none text-ink-soft';

/** 右缘微箭头：收起恒向右 `›`，展开顺时针 90° 指下（契约 49 手风琴公理）。 */
export function RailChevron({ expanded = false, className = '' }: { expanded?: boolean; className?: string }): JSX.Element {
  return (
    <span className={`flex h-5 w-5 shrink-0 items-center justify-center text-ink-faint ${className}`}>
      <ChevronRight size={12} className={`shrink-0 transition-transform duration-200 ${expanded ? 'rotate-90' : ''}`} />
    </span>
  );
}

interface RailHeaderRowBaseProps {
  /** 行首类别图标（必填）：统一挂载 20px 定宽居中槽。 */
  icon: ReactNode;
  iconClassName?: string;
  iconStyle?: CSSProperties;
  iconAttrs?: Record<`data-${string}`, string>;
  /** 静态标题；弹性/截断标题用 titleClassName 覆盖默认的 shrink-0。 */
  title?: ReactNode;
  titleClassName?: string;
  titleStyle?: CSSProperties;
  /** 标题右侧的计数、状态或轻量徽标。 */
  badge?: ReactNode;
  /** 弹性摘要列。 */
  summary?: ReactNode;
  summaryClassName?: string;
  /** 主行右侧的状态、指标或导航文案（纯展示；交互控件归 actions/main）。 */
  trailing?: ReactNode;
  /** 独立交互控件：存在时主行自动改为 bare 按钮，杜绝 button 嵌套。 */
  actions?: ReactNode;
  expanded?: boolean;
  ariaLabel?: string;
  disabled?: boolean;
  /** auto = 有 onClick 时同源可点、无 onClick 时静默；spacer = 只保留 20px 尾槽。 */
  chevron?: 'auto' | 'spacer' | 'none';
  className?: string;
  style?: CSSProperties;
}

export type RailHeaderRowProps = RailHeaderRowBaseProps &
  (
    | {
        /** 独立交互主内容（例如 Goal 的目标详情按钮）：与整行 onClick 互斥，从类型上杜绝按钮嵌套。 */
        main: ReactNode;
        onClick?: undefined;
      }
    | {
        main?: undefined;
        onClick?: () => void;
      }
  );

/** 移动端主行唯一具名插槽壳：固定首尾槽、DOM 顺序与按钮层级。 */
export function RailHeaderRow({
  icon,
  iconClassName,
  iconStyle,
  iconAttrs,
  title,
  titleClassName = 'shrink-0',
  titleStyle,
  badge,
  summary,
  summaryClassName = 'min-w-0 flex-1 truncate',
  main,
  trailing,
  actions,
  onClick,
  expanded,
  ariaLabel,
  disabled,
  chevron = 'auto',
  className = '',
  style,
}: RailHeaderRowProps): JSX.Element {
  const hasActions = actions != null && actions !== false;
  const hasTrailing = trailing != null && trailing !== false;
  const fullButton = onClick !== undefined && !hasActions;
  const showChevron = chevron !== 'none';
  const body = (
    <>
      <RailIconSlot attrs={iconAttrs} className={iconClassName} style={iconStyle}>
        {icon}
      </RailIconSlot>
      {title != null && (
        <span className={`${titleClassName} font-medium`} style={{ color: 'var(--ink)', ...titleStyle }}>
          {title}
        </span>
      )}
      {badge}
      {summary != null && <span className={summaryClassName}>{summary}</span>}
      {main}
      {(hasTrailing || (fullButton && showChevron)) && (
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          <span className="min-w-0 flex-1" />
          {trailing}
          {fullButton && chevron === 'auto' && <RailChevron expanded={expanded} />}
          {fullButton && chevron === 'spacer' && <RailTrailSpacer />}
        </span>
      )}
    </>
  );
  const rowStyle = { color: 'var(--ink-faint)', ...style };

  if (fullButton) {
    return (
      <RailRowButton
        onClick={onClick}
        expanded={expanded}
        ariaLabel={ariaLabel}
        disabled={disabled}
        className={className}
        style={rowStyle}
      >
        {body}
      </RailRowButton>
    );
  }

  const pushRight = !onClick && !hasTrailing ? 'ml-auto' : '';

  return (
    <RailRow className={className} style={rowStyle}>
      {onClick ? (
        <RailRowButton
          variant="bare"
          onClick={onClick}
          expanded={expanded}
          ariaLabel={ariaLabel}
          disabled={disabled}
        >
          {body}
        </RailRowButton>
      ) : (
        body
      )}
      {hasActions ? actions : null}
      {showChevron && chevron === 'spacer' && <RailTrailSpacer className={pushRight} />}
      {showChevron && chevron === 'auto' && onClick && (
        <button
          type="button"
          tabIndex={-1}
          aria-hidden
          disabled={disabled}
          onClick={onClick}
          className={`flex shrink-0 items-center justify-center ${RAIL_PRESS}`}
        >
          <RailChevron expanded={expanded} />
        </button>
      )}
      {showChevron && chevron === 'auto' && !onClick && <RailChevron expanded={expanded} className={pushRight} />}
    </RailRow>
  );
}

/**
 * 行条左缘类别图标插槽。
 *
 * @deprecated 契约 49 纯净化：TopRails 行条全员回归纯净类别图标，执行态不再叠加公转星芒。
 * 请直接使用 `<RailIconSlot>`。本组件保留作为向后兼容包装。
 */
export function RailOrbitIcon({
  running: _running = false,
  attrs,
  className = '',
  children,
}: {
  /** 进行态：纯净化后不再叠加星芒环绕。 */
  running?: boolean;
  attrs?: Record<`data-${string}`, string>;
  className?: string;
  /** 类别图标本体（业务图标，形意分离）。 */
  children: ReactNode;
}): JSX.Element {
  return (
    <RailIconSlot attrs={attrs} className={className}>
      {children}
    </RailIconSlot>
  );
}
