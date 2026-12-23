/**
 * SlideTabs — 滑动高亮胶囊分段选择器（新建会话选引擎 / 设置页 Segmented 同款）。
 * 测量选中按钮的真实 DOM 位置（offsetLeft/offsetTop/offsetWidth/offsetHeight），
 * 用绝对定位胶囊的 transform/宽度过渡实现平移，替代逐按钮背景瞬移；未选中
 * hover 态与选中态共用同一按钮几何（圆角/尺寸 100% 同构），选中加粗用隐形
 * 加粗占位预留宽度，切项与悬停宽度恒定无跳变。
 *
 * scrollable：选项放不下时容器横向静默滚动（scroll-quiet），禁止 flex-wrap
 * （换行会让胶囊测量跨行失真）。
 */

import { useLayoutEffect, useRef, useState } from 'react';

import { Tip } from './Tip';

export interface SlideTabOption {
  id: string;
  label: React.ReactNode;
  /** 前缀图标（如 EngineIcon）。 */
  icon?: React.ReactNode;
  /** 置灰不可选（可见不可点，悬浮 tip 仍可用）。 */
  disabled?: boolean;
  /** 悬浮提示（Tip content）。 */
  tip?: React.ReactNode;
}

export function SlideTabs({
  value,
  options,
  onChange,
  small,
  scrollable,
  className = '',
}: {
  /** 选中项 id；空串 = 无选中（不渲染胶囊，等用户点选）。 */
  value: string;
  options: SlideTabOption[];
  onChange: (id: string) => void;
  /** 紧凑档（更小的内边距与字号）。 */
  small?: boolean;
  /** 横向滚动模式：容器占满父宽，超出内部滚动而非换行。 */
  scrollable?: boolean;
  className?: string;
}): JSX.Element {
  const btnRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [pill, setPill] = useState<{ left: number; top: number; width: number; height: number } | null>(null);

  useLayoutEffect(() => {
    if (!value) {
      setPill(null);
      return;
    }
    const el = btnRefs.current[value];
    if (!el) {
      setPill(null);
      return;
    }
    setPill((prev) => {
      const next = { left: el.offsetLeft, top: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight };
      return prev && prev.left === next.left && prev.top === next.top && prev.width === next.width && prev.height === next.height
        ? prev
        : next;
    });
  }, [value, options]);

  return (
    <div
      data-surface-role="segmented"
      className={`seg-track relative items-center gap-0.5 rounded-lg border border-line bg-bg-panel ${small ? 'p-0.5' : 'p-1'} ${
        scrollable ? 'flex w-full overflow-x-auto scroll-quiet no-scrollbar' : 'inline-flex'
      } ${className}`}
    >
      {/* 滑动高亮胶囊：跟随选中项平移；无选中（value=''）时不渲染 */}
      {pill && (
        <div
          className="seg-pill pointer-events-none absolute rounded-md bg-bg shadow-sm transition-all duration-200 ease-spring"
          style={{ left: pill.left, top: pill.top, width: pill.width, height: pill.height }}
        />
      )}
      {options.map((o) => {
        const selected = value === o.id;
        const btn = (
          <button
            key={o.id}
            ref={(el) => {
              btnRefs.current[o.id] = el;
            }}
            data-active={selected}
            aria-disabled={o.disabled}
            onClick={() => {
              if (!o.disabled) onChange(o.id);
            }}
            className={`relative flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md transition ${
              small ? 'px-2 py-0.5 text-[11px]' : 'px-2.5 py-1 text-[12px]'
            } ${o.disabled ? 'cursor-not-allowed text-ink-faint opacity-40' : selected ? 'font-semibold text-ink' : 'text-ink-soft hover:text-ink'}`}
          >
            {o.icon}
            {/* 隐形加粗占位：预留 font-semibold 宽度，选中变粗时不再挤动相邻按钮 */}
            <span className="grid">
              <span aria-hidden className="invisible whitespace-nowrap font-semibold [grid-area:1/1]">
                {o.label}
              </span>
              <span className="whitespace-nowrap [grid-area:1/1]">{o.label}</span>
            </span>
          </button>
        );
        return o.tip != null ? (
          <Tip key={o.id} content={o.tip}>
            {btn}
          </Tip>
        ) : (
          btn
        );
      })}
    </div>
  );
}
