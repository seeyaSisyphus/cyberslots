/**
 * BrandMark — 静态品牌 logo（桌面 brand.tsx BrandMark 同源拷贝：拉杆老虎机线稿，
 * size≥20 带窗内三颗星芒细节），跟随 currentColor；非 loading 场景专用（Lv0）。
 * 修改桌面端字形时同步此文件。
 */
import type { CSSProperties } from 'react';

import { starPath } from './BrandHero';

export function BrandMark({ size = 16, className = '', style }: { size?: number; className?: string; style?: CSSProperties }): JSX.Element {
  const detailed = size >= 20;
  const stroke = detailed ? 1.3 : 1.7;
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} style={style} aria-hidden>
      <rect x="5.42" y="6.52" width="10.36" height="11.56" rx="1.8" stroke="currentColor" strokeWidth={stroke} />
      <rect x="7.4" y="8.3" width="6.4" height="3" rx="0.75" stroke="currentColor" strokeWidth={stroke * 0.78} />
      {detailed && (
        <>
          {[8.6, 10.6, 12.6].map((cx) => (
            <path key={cx} d={starPath(0.7)} transform={`translate(${cx} 9.8)`} fill="currentColor" stroke="none" />
          ))}
          <line x1="8.5" y1="16.1" x2="12.7" y2="16.1" stroke="currentColor" strokeWidth={stroke * 1.25} strokeLinecap="round" />
        </>
      )}
      <line x1="16.2" y1="12.3" x2="18.8" y2="12.3" stroke="currentColor" strokeWidth={stroke} strokeLinecap="round" />
      <line x1="18.8" y1="12.3" x2="18.8" y2="7.6" stroke="currentColor" strokeWidth={stroke} strokeLinecap="round" />
      <circle cx="18.8" cy="6.5" r="1.2" fill="currentColor" stroke="none" />
    </svg>
  );
}
