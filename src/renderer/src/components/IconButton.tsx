/**
 * IconButton — 图标按钮的唯一实现（Tooltip 包裹 + 尺寸档 + 语义色调 + 在途/禁用）。
 *
 * 为什么集中：仓库里此前有 3 份本地实现（`ChatView.RailButton` / `Composer.IconBtn` /
 * `FilePreview.IconBtn`）各写一遍 `<Tip><button>…`；更普遍的是 88 处 `<button title=…>`
 * 直接吃原生 title —— 原生 title 在 Electron 里是系统白底提示，与主题（含暗色肤）不搭、
 * 延迟与位置不可控，触控 / 无 hover 场景干脆不显示（AGENTS.md「Tooltip 规范」明令禁止）。
 *
 * `label` 同时充当 tooltip 文案与 `aria-label`：此前多处把 title 与 aria-label 各写一遍
 * （ArtifactZoom 就是双写），改文案必漏一处 → 屏幕阅读器与视觉提示不一致。
 *
 * 在途态按品牌规范走 `BrandSpinner`（AGENTS.md「品牌 loading 动效规范」：图标按钮的进行中
 * 态写法是 `{busy ? <BrandSpinner size={n} /> : <原图标 />}`），不要用 lucide 的 Loader2。
 */

import type { MouseEvent, ReactNode } from 'react';

import { BrandSpinner } from './brand';
import { Tip } from './Tip';

/** 尺寸档：sm 用于卡头/行内（热区 17px 档），md 用于工具条。 */
export type IconButtonSize = 'sm' | 'md';
/** 语义色调：default 中性墨、active 已激活、accent 品牌、danger 危险。 */
export type IconButtonTone = 'default' | 'active' | 'accent' | 'danger';

const SIZE_CLS: Record<IconButtonSize, string> = {
  sm: 'h-[17px] w-[17px] rounded-md',
  md: 'h-7 w-7 rounded-lg',
};

const TONE_CLS: Record<IconButtonTone, string> = {
  default: 'text-ink-faint hover:bg-bg-hover hover:text-ink',
  active: 'bg-bg-active text-ink',
  accent: 'text-accent hover:bg-bg-hover',
  danger: 'text-ink-faint hover:bg-err/10 hover:text-err',
};

export interface IconButtonProps {
  /** 无障碍名称 **兼** tooltip 文案（单一真源，勿另写 aria-label）。 */
  label: string;
  /** 点击回调；接收事件便于调用方 `e.stopPropagation()`（`() => void` 亦可直接传入）。 */
  onClick: (e: MouseEvent<HTMLButtonElement>) => void;
  children: ReactNode;
  size?: IconButtonSize;
  tone?: IconButtonTone;
  disabled?: boolean;
  /** 在途态：替换图标为 BrandSpinner 并自动禁用。 */
  busy?: boolean;
  /** 在途态的 spinner 尺寸（随图标尺寸微调，11–18px 红线内）。 */
  busySize?: number;
  /** tooltip 方向（默认可由调用方按边缘位置指定）。 */
  tipSide?: 'top' | 'bottom' | 'left' | 'right';
  className?: string;
  /**
   * `bare`：不带预设尺寸/色调类，由调用方用 `className` 提供全套外观。
   * 用于「把存量 `<button title=…>` 就近换掉」的场景 —— 外观逐字节不变，只把
   * 原生 title 换成 Tip 并把 aria-label 收成单一真源（Tailwind 工具类无法靠
   * 书写顺序覆盖，所以不能只靠追加 className 实现等效改色）。
   */
  bare?: boolean;
}

export function IconButton({
  label,
  onClick,
  children,
  size = 'md',
  tone = 'default',
  disabled = false,
  busy = false,
  busySize = 13,
  tipSide,
  className = '',
  bare = false,
}: IconButtonProps): JSX.Element {
  const inert = disabled || busy;
  const preset = bare ? '' : `flex shrink-0 items-center justify-center transition active:scale-90 disabled:pointer-events-none disabled:opacity-50 ${SIZE_CLS[size]} ${TONE_CLS[tone]}`;
  return (
    <Tip content={label} side={tipSide}>
      <button
        type="button"
        onClick={(e) => onClick(e)}
        disabled={inert}
        aria-label={label}
        className={`${preset} ${className}`.trim()}
      >
        {busy ? <BrandSpinner size={busySize} /> : children}
      </button>
    </Tip>
  );
}

export default IconButton;
