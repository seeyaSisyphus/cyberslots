/**
 * RailDismissButton — 输入框上方行条（Rail）「临时隐藏」动作的唯一原语（双端共用）。
 *
 * 为什么必须唯一：行条右侧的隐藏按钮在历史上被画成过 `X`（看似关闭弹窗）、
 * `EyeOff`、纯文本「隐藏」三种形态，同一动作在不同行条上长相不同；更糟的是
 * `X` 同时承担「关闭弹窗」语义，用户无法从图形判断点下去是「收起这条提示」
 * 还是「销毁当前视图」。故本文件把**图标 + 语义 + 无障碍名称**收进一个组件：
 *
 *   · 图标恒为 `EyeOff`（眼睛被划掉 = 暂时隐藏，可自愈重现），
 *   · `X` 只属于真正的弹窗 / 抽屉关闭（由 `scripts/ui-guard.mjs` U9 静态守卫），
 *   · `data-rail-dismiss` / `data-rail-hide-icon` 是测试与守卫的结构锚点，
 *     业务组件不得自绘隐藏按钮、也不得直接 import lucide 的 `EyeOff`。
 *
 * 尺寸/位置不在这里写死：调用方用 `className` 提供定位（如桌面 Rails 的
 * `absolute right-1 top-1/2 …` 与悬停显隐）。基础盒是 24×24（h-6 w-6）居中
 * 图标槽，与行条右侧动作槽的既有几何一致。
 *
 * `forwardRef` 是必需的：桌面 `Tip` 通过 `cloneElement` 给触发元素注入
 * `ref` 与 `onPointerEnter/Move/Leave`，普通函数组件会把它们丢掉（tooltip
 * 不锚定并产生 React 警告）。其余 HTML 属性（含事件）原样透传。
 */

import { EyeOff } from 'lucide-react';
import { forwardRef, type ButtonHTMLAttributes } from 'react';

/** 行条隐藏图标：所有「暂时隐藏」图形的唯一来源（禁止业务侧直接 import EyeOff）。 */
export function RailHideIcon({
  size = 12,
  className,
  strokeWidth,
}: {
  size?: number;
  className?: string;
  strokeWidth?: number;
}): JSX.Element {
  return (
    <EyeOff
      size={size}
      strokeWidth={strokeWidth}
      aria-hidden="true"
      data-rail-hide-icon=""
      className={className}
    />
  );
}

export interface RailDismissButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label'> {
  /** 无障碍名称兼 tooltip 文案（由调用方从 i18n 注入）。 */
  label: string;
  /** 图标尺寸（默认 12；移动端左滑胶囊用 11）。 */
  iconSize?: number;
  /** 按钮尺寸类（默认 `h-6 w-6`；桌面行条行内滑出槽用 `h-5 w-5`）。 */
  sizeClassName?: string;
}

/** 行条隐藏按钮：默认 24×24 图标槽（可按场景通过 `sizeClassName` 调整）+ EyeOff，语义固定为「暂时隐藏」。 */
export const RailDismissButton = forwardRef<HTMLButtonElement, RailDismissButtonProps>(
  function RailDismissButton(
    { label, iconSize = 12, sizeClassName = 'h-6 w-6', className = '', type = 'button', ...rest },
    ref,
  ) {
    return (
      <button
        {...rest}
        ref={ref}
        type={type}
        aria-label={label}
        data-rail-dismiss=""
        className={`grid ${sizeClassName} shrink-0 place-items-center rounded text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-50 ${className}`.trim()}
      >
        <RailHideIcon size={iconSize} />
      </button>
    );
  },
);

export default RailDismissButton;
