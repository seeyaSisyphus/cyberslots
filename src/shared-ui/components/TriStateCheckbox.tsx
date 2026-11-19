/**
 * TriStateCheckbox — 圆形三态多选指示器（未选为细圈，全选为实心带勾，半选为实心带减号）。
 *
 * 跨端共享真源（桌面 `ArchivedView` 与手机 `ArchivePage` 共用），不触碰平台全局
 * 与 i18n；支持按端切换 `<button type="button">`（桌面）或 `<div role="checkbox">`（手机）
 * 及尺寸/未选中边框视觉样式。
 */

import { memo, type MouseEvent } from 'react';
import { Check, Minus } from 'lucide-react';

export type TriStateCheckboxState = 'checked' | 'indeterminate' | 'unchecked';

export interface TriStateCheckboxProps {
  readonly state: TriStateCheckboxState;
  readonly onClick?: (e: MouseEvent) => void;
  readonly className?: string;
  readonly element?: 'button' | 'div';
  readonly iconSize?: number;
  readonly sizeClassName?: string;
  readonly uncheckedClassName?: string;
}

export const TriStateCheckbox = memo(function TriStateCheckbox({
  state,
  onClick,
  className = '',
  element = 'button',
  iconSize = 10,
  sizeClassName = 'h-4 w-4 transition-all duration-150',
  uncheckedClassName = 'border border-line/80 bg-transparent hover:border-accent text-transparent',
}: TriStateCheckboxProps): JSX.Element {
  const checked = state === 'checked';
  const mixed = state === 'indeterminate';
  const ariaChecked = checked ? 'true' : mixed ? 'mixed' : 'false';
  const cls = `flex shrink-0 items-center justify-center rounded-full ${sizeClassName} ${
    checked || mixed ? 'bg-accent text-white shadow-xs' : uncheckedClassName
  } ${className}`;
  const icon = checked ? (
    <Check size={iconSize} strokeWidth={3} className="text-white" />
  ) : mixed ? (
    <Minus size={iconSize} strokeWidth={3} className="text-white" />
  ) : null;

  if (element === 'div') {
    return (
      <div
        role="checkbox"
        tabIndex={0}
        aria-checked={ariaChecked}
        onClick={onClick}
        className={cls}
      >
        {icon}
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={onClick}
      className={cls}
      aria-checked={ariaChecked}
    >
      {icon}
    </button>
  );
});
