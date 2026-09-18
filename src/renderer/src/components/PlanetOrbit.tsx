/**
 * PlanetOrbit — 桌面端通用天体引力公转星轨动效组件（与移动端同构）。
 *
 * 视觉特征：
 * 1. 淡淡的金色引力虚线星轨；
 * 2. 顺时针 3.2s 匀速公转星芒群（.engine-orbit-ring）；
 * 3. 3 颗按 120° 黄金角分布的四角凹菱星芒 ✦（12点主星、4点次星、8点伴星），
 *    各错开 0.4s 呼吸脉冲（.brand-sparkle）；
 * 4. 星芒坐标直接烘焙入 SVG path d 属性，杜绝多层 transform 嵌套导致的脱轨与坐标系漂移。
 */

import { memo } from 'react';

export interface PlanetOrbitProps {
  /** 围绕的目标圆片尺寸（px），如 16 (小图标), 20 (Rail 按钮), 24 (头像/徽章) */
  targetSize?: number;
  /** 星轨半径（若传入则优先于 targetSize 计算） */
  orbitRadius?: number;
  /** 虚线轨道与目标圆片之间的环隙，默认 1.5px */
  orbitGap?: number;
  /** 三颗星芒的半径 [主星, 次星, 伴星]，默认 [2.4, 1.9, 1.5] */
  starSizes?: [number, number, number];
  /** 自定义外层容器 class */
  className?: string;
  /** 星芒填充色，默认 var(--brand-star, #cea54b) */
  color?: string;
  /** 轨道边框粗细，默认 0.75px */
  strokeWidth?: number;
}

/** 烘焙中心坐标 (cx, cy) 的四角凹菱星芒 path */
export function orbitStarPath(cx: number, cy: number, r: number): string {
  const q = r * 0.22;
  return `M ${cx} ${cy - r} Q ${cx + q} ${cy - q} ${cx + r} ${cy} Q ${cx + q} ${cy + q} ${cx} ${cy + r} Q ${cx - q} ${cy + q} ${cx - r} ${cy} Q ${cx - q} ${cy - q} ${cx} ${cy - r} Z`;
}

export const PlanetOrbit = memo(function PlanetOrbit({
  targetSize = 24,
  orbitRadius,
  orbitGap = 1.5,
  starSizes = [2.4, 1.9, 1.5],
  className = '',
  color = 'var(--brand-star, #cea54b)',
  strokeWidth = 0.75,
}: PlanetOrbitProps): JSX.Element {
  const effectiveR = orbitRadius ?? targetSize / 2 + orbitGap;
  const pad = 4;
  const boxSize = Math.ceil((effectiveR + pad) * 2);
  const c = boxSize / 2;

  // 12 点钟 (-90°)、4 点钟 (30°)、8 点钟 (150°)
  const angles = [-90, 30, 150];
  const delays = ['0s', '-0.8s', '-0.4s'];

  const stars = angles.map((deg, i) => {
    const rad = (deg * Math.PI) / 180;
    const x = Number((c + effectiveR * Math.cos(rad)).toFixed(2));
    const y = Number((c + effectiveR * Math.sin(rad)).toFixed(2));
    const r = starSizes[i] ?? 1.8;
    return {
      d: orbitStarPath(x, y, r),
      delay: delays[i] ?? '0s',
    };
  });

  return (
    <div
      className={`pointer-events-none absolute inset-0 flex items-center justify-center overflow-visible ${className}`}
      aria-hidden="true"
    >
      <svg
        width={boxSize}
        height={boxSize}
        viewBox={`0 0 ${boxSize} ${boxSize}`}
        fill="none"
        className="overflow-visible"
        style={{ flexShrink: 0 }}
      >
        {/* 淡淡的金色引力星轨 */}
        <circle
          cx={c}
          cy={c}
          r={effectiveR}
          stroke="var(--accent)"
          strokeWidth={strokeWidth}
          strokeDasharray="1.5 2.5"
          opacity="0.35"
        />
        {/* 顺时针公转星芒群 */}
        <g className="engine-orbit-ring" style={{ transformOrigin: `${c}px ${c}px` }}>
          {stars.map((s, idx) => (
            <path
              key={idx}
              className="brand-sparkle"
              style={{ animationDelay: s.delay }}
              d={s.d}
              fill={color}
            />
          ))}
        </g>
      </svg>
    </div>
  );
});

export default PlanetOrbit;
