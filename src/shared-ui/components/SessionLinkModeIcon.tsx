import type { JSX } from 'react';

import type { SessionLinkMode } from '@shared/sessionLink';
import { SESSION_LINK_MODE_SVG_ELEMENTS } from '@shared/sessionLinkChips';

export interface SessionLinkModeIconProps {
  mode: SessionLinkMode;
  size?: number;
  strokeWidth?: number;
  className?: string;
}

/**
 * 跨端 SessionLink 模式统一图标：
 * - `read`（读取上下文）用 Eye 矢量轮廓；
 * - `dispatch`（直接派发给目标）用 Send 矢量轮廓。
 */
export function SessionLinkModeIcon({
  mode,
  size = 12,
  strokeWidth = 2,
  className,
}: SessionLinkModeIconProps): JSX.Element {
  const toneClass = className ?? (mode === 'dispatch' ? 'text-accent' : 'text-info');
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-sl-mode-icon={mode}
      className={`shrink-0 ${toneClass}`}
    >
      {SESSION_LINK_MODE_SVG_ELEMENTS[mode].map((el, idx) =>
        el.tag === 'circle' ? (
          <circle key={idx} cx={el.attrs.cx} cy={el.attrs.cy} r={el.attrs.r} />
        ) : (
          <path key={idx} d={el.attrs.d} />
        ),
      )}
    </svg>
  );
}
