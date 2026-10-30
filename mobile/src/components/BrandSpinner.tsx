/** BrandSpinner — 三颗 AI 星芒错峰脉冲（严格对齐桌面 brand.tsx 同款高精视觉）。
 *  color 缺省跟随当前前景色（currentColor）；可传 'var(--accent)' / '#fff' / 'var(--warn)' 等。
 *  viewBox 恒定 24x24，外层 g 平移坐标，内层 path 中心严格为 (0,0)，
 *  消除移动端 transform-origin 误判导致星芒向中心挤压塌陷的问题。 */

import { starPath } from '@shared/starGlyphs';

// 星芒 path 已下沉 @shared/starGlyphs（与 BrandHero / 桌面 brand.tsx 同一份）。

// 全实例相位同步：把 brand-sparkle-pulse（三星芒脉冲）与 engine-orbit-rotate（星芒
// 公转）的 startTime 一并钉到文档时间轴零点，避免页面上多个 spinner / 星芒环绕挂载
// 时间不同造成相位各异甚至重渲染跳变。
if (typeof document !== 'undefined') {
  document.addEventListener(
    'animationstart',
    (e) => {
      for (const anim of (e.target as Element).getAnimations?.() ?? []) {
        const name = (anim as CSSAnimation).animationName;
        if (name === 'brand-sparkle-pulse' || name === 'engine-orbit-rotate') anim.startTime = 0;
      }
    },
    true,
  );
}

export function BrandSpinner({
  size = 14,
  color,
  className = '',
  spinning = true,
}: {
  size?: number;
  color?: string;
  className?: string;
  spinning?: boolean;
}): JSX.Element {
  // 平移必须放外层 g：动画的 CSS transform 会覆盖 path 自身的 SVG transform 属性，
  // 若同层则 translate 被 scale/rotate 顶掉，星芒全部掉回左上角原点。
  // 顺时针错峰 delay（12点 0s → 4点 -0.8s → 8点 -0.4s，负 delay 顺时针依次亮起）。
  const delays = ['0s', '-0.8s', '-0.4s'];
  const cx = 12;
  const r = 24 * 0.28;
  const starR = 24 * 0.16;
  const points = [0, 1, 2].map((i) => {
    const angle = (-90 + i * 120) * (Math.PI / 180);
    return { x: cx + r * Math.cos(angle), y: cx + r * Math.sin(angle) };
  });
  // 默认使用品牌主题色 var(--accent)；若 className 中显式声明了 text-* 颜色类则走 currentColor；支持显式 color 属性覆盖。
  const resolvedFill = color ?? (/\btext-/.test(className) ? 'currentColor' : 'var(--accent)');

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={resolvedFill}
      className={`shrink-0 self-center ${className}`.trim()}
      aria-label="loading"
    >
      {points.map((p, i) => (
        <g key={i} transform={`translate(${p.x} ${p.y})`}>
          <path
            d={starPath(starR)}
            className={spinning ? 'brand-sparkle' : undefined}
            style={spinning ? { animationDelay: delays[i] } : undefined}
          />
        </g>
      ))}
    </svg>
  );
}
