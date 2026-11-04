import { type ReactNode, useLayoutEffect, useRef, useState } from 'react';
import { haptics } from '../services/haptics';

export interface SegmentedOption {
  id: string;
  label: string;
  icon?: ReactNode;
}

/**
 * Segmented — 移动端统一分段选择器（滑动高亮块 + 严格同心圆角）。
 *
 * 几何同心法则（强制）：
 * - size='sm'（默认）：外层 rounded-xl + p-0.5，内部高亮块/选项锁定 rounded-[10px]（12px - 2px = 10px）
 * - size='md'（卡片大底槽）：外层 rounded-2xl + p-1，内部高亮块/选项锁定 rounded-xl（16px - 4px = 12px）
 * 严禁向外部开放破坏同心圆角关系的任意类名插槽。
 */
export function Segmented({
  value,
  options,
  onChange,
  size = 'sm',
  variant = 'default',
  fullWidth = false,
  dense = false,
  disabled = false,
  className = '',
}: {
  value: string;
  options: SegmentedOption[];
  onChange: (id: string) => void;
  size?: 'sm' | 'md';
  variant?: 'default' | 'accent';
  fullWidth?: boolean;
  /** 紧凑档（仅 `size='sm'`）：收窄横向内边距与字号，供动作面板单行满宽排布。 */
  dense?: boolean;
  disabled?: boolean;
  className?: string;
}): JSX.Element {
  const btnRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [pill, setPill] = useState<{ left: number; top: number; width: number; height: number } | null>(null);

  useLayoutEffect(() => {
    const el = btnRefs.current[value];
    if (!el) return;
    const sync = (): void => {
      const next = { left: el.offsetLeft, top: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight };
      setPill((prev) =>
        prev && prev.left === next.left && prev.top === next.top && prev.width === next.width && prev.height === next.height
          ? prev
          : next,
      );
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [value, options, fullWidth]);

  const isMd = size === 'md';
  const isAccent = variant === 'accent';
  const containerRadiusCls = isMd ? 'rounded-2xl p-1' : 'rounded-xl p-0.5';
  const innerRadiusCls = isMd ? 'rounded-xl' : 'rounded-[10px]';
  const btnPaddingCls = isMd
    ? 'px-2.5 py-1.5 text-[12px]'
    : dense
      ? 'px-1 py-1 text-[11px]'
      : 'px-3 py-1.5 text-[12px]';
  const btnGapCls = dense ? 'gap-1' : 'gap-1.5';
  const containerBg = isAccent
    ? 'color-mix(in srgb, var(--ink) 4%, transparent)'
    : isMd
      ? 'var(--bg-panel)'
      : 'color-mix(in srgb, var(--bg-hover) 80%, transparent)';

  return (
    <div
      className={`relative isolate ${fullWidth ? 'flex w-full' : 'inline-flex max-w-full flex-wrap'} items-center gap-0.5 select-none ${containerRadiusCls} ${className}`}
      style={{
        background: containerBg,
        border: !isAccent && isMd ? '1px solid color-mix(in srgb, var(--line) 65%, transparent)' : undefined,
      }}
    >
      {pill && (
        <div
          className={`pointer-events-none absolute ${innerRadiusCls} ${isAccent ? '' : 'bg-bg'} transition-all duration-240 ease-[cubic-bezier(0.32,0.72,0,1)]`}
          style={{
            left: pill.left,
            top: pill.top,
            width: pill.width,
            height: pill.height,
            background: isAccent ? 'var(--accent-soft)' : undefined,
            border: isAccent ? '1px solid color-mix(in srgb, var(--accent) 30%, transparent)' : undefined,
            boxShadow: isAccent ? 'none' : isMd ? '0 1px 4px rgba(0,0,0,.18)' : '0 1px 2px rgba(0,0,0,.06)',
          }}
        />
      )}
      {options.map((o) => {
        const active = o.id === value;
        return (
          <button
            key={o.id}
            type="button"
            disabled={disabled}
            aria-pressed={active}
            ref={(el) => {
              btnRefs.current[o.id] = el;
            }}
            onClick={() => {
              if (disabled) return;
              haptics.selection();
              onChange(o.id);
            }}
            className={`relative z-10 flex ${fullWidth ? 'flex-1 justify-center' : ''} items-center ${btnGapCls} ${innerRadiusCls} ${btnPaddingCls} ${
              active && isAccent ? 'font-semibold' : 'font-medium'
            } transition ${disabled ? 'cursor-not-allowed opacity-45' : 'active:scale-[0.98]'} ${active ? (isAccent ? 'text-accent' : 'text-ink') : 'text-ink-soft'}`}
          >
            {o.icon && <span className="shrink-0 self-center">{o.icon}</span>}
            <span className="whitespace-nowrap">{o.label}</span>
          </button>
        );
      })}
    </div>
  );
}
