/**
 * AgentOrbitRing — 卡头圆片的金色引力星轨与三颗公转星芒（跨端唯一实现）。
 *
 * 桌面 `MessageItem.tsx`（子代理 TaskCard / WorkflowCard）、移动 `TurnParts.tsx`
 * （同两处）与 `WorkflowRailPill.tsx` 的旧实现逐字同构，现由本文件唯一持有；
 * 调用点保留 24px 圆片与中心图标，只把 `absolute -inset-1` 星轨叠层换成
 * `<AgentOrbitRing />`。
 *
 * 几何：三颗星按 12 点 / 4 点 / 8 点（间隔 120°）分布。圆心由 size/radius 以
 * 30° 反解后两位小数取整，输出与旧字面量**逐字节一致**：
 *   32 / r14  → (16, 2)、(28.12, 23)、(3.88, 23)
 *   36 / r16  → (18, 2)、(31.86, 26)、(4.14, 26)
 *   48 / r21.5 → (24, 2.5)、(42.62, 34.75)、(5.38, 34.75)
 * 测试直接钉死 path d，禁止「重算」把坐标漂成 28.119999… 一类的浮点串。
 *
 * `engine-orbit-ring` / `brand-sparkle` 是 index.css 的动效钩子，不得改名。
 */

import type { ReactNode } from 'react';

import { orbitStarPath } from '@shared/starGlyphs';

/** cos(30°) 的确定性写法（Math.sqrt 由 IEEE 正确舍入，跨运行时一致）。 */
const COS_30 = Math.sqrt(3) / 2;

/** 两位小数取整：让反解坐标落回旧字面量，避免浮点尾数进入 path d。 */
const round2 = (n: number): number => Number(n.toFixed(2));

export interface AgentOrbitRingProps {
  /** SVG 边长（px），默认 32（24px 圆片 + 两侧 -inset-1 各 4px）。 */
  size?: number;
  /** 星轨半径（px），默认 14。 */
  radius?: number;
  /** 三颗星芒的半径 [主星 12点, 次星 4点, 伴星 8点]，默认 [2.6, 2, 1.6]。 */
  starSizes?: [number, number, number];
  /** 轨道虚线粗细，默认 0.75。 */
  strokeWidth?: number;
  /** 轨道虚线节奏，默认 '1.5 2.5'。 */
  dashArray?: string;
  /** 追加到叠层根节点的 class（如 SessionCard 的 scale-[0.82]）。 */
  className?: string;
  /** 可选中心图标；不传时中心图标仍由调用点的 24px 圆片承载。 */
  children?: ReactNode;
}

export function AgentOrbitRing({
  size = 32,
  radius = 14,
  starSizes = [2.6, 2, 1.6],
  strokeWidth = 0.75,
  dashArray = '1.5 2.5',
  className = '',
  children,
}: AgentOrbitRingProps): JSX.Element {
  const c = round2(size / 2);
  const dx = round2(radius * COS_30);
  const dy = round2(radius / 2);
  // 12 点 / 4 点 / 8 点，各错开 0.4s 呼吸脉冲（与旧实现逐字一致）。
  const stars = [
    { d: orbitStarPath(c, round2(c - radius), starSizes[0]), delay: '0s' },
    { d: orbitStarPath(round2(c + dx), round2(c + dy), starSizes[1]), delay: '-0.8s' },
    { d: orbitStarPath(round2(c - dx), round2(c + dy), starSizes[2]), delay: '-0.4s' },
  ];

  return (
    <div
      className={`pointer-events-none absolute -inset-1 flex items-center justify-center${className ? ` ${className}` : ''}`}
    >
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} fill="none" className="overflow-visible">
        {/* 金色引力星轨 */}
        <circle
          cx={c}
          cy={c}
          r={radius}
          stroke="var(--accent)"
          strokeWidth={strokeWidth}
          strokeDasharray={dashArray}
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
              fill="var(--brand-star)"
            />
          ))}
        </g>
      </svg>
      {children != null && (
        /* 中心图标与星轨同心：SVG 仍是唯一在流子节点，图标用绝对定位叠在圆心。 */
        <span className="absolute inset-0 flex items-center justify-center">{children}</span>
      )}
    </div>
  );
}
