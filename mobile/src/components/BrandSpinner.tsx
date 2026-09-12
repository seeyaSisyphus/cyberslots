/** BrandSpinner — 三颗 AI 星芒错峰脉冲（严格对齐桌面 brand.tsx 同款高精视觉）。
 *  color 缺省跟随当前前景色（currentColor）；可传 'var(--accent)' / '#fff' / 'var(--warn)' 等。
 *  viewBox 恒定 24x24，外层 g 平移坐标，内层 path 中心严格为 (0,0)，
 *  消除移动端 transform-origin 误判导致星芒向中心挤压塌陷的问题。 */

/** 四角星芒 ✦ path（中心 0,0，凹弧四瓣，三次贝塞尔曲线）。 */
function starPath(r: number): string {
  const a = 0.105 * r;
  const b = 0.34 * r;
  return (
    `M 0 ${-r} C ${a} ${-b} ${b} ${-a} ${r} 0 C ${b} ${a} ${a} ${b} 0 ${r} ` +
    `C ${-a} ${b} ${-b} ${a} ${-r} 0 C ${-b} ${-a} ${-a} ${-b} 0 ${-r} Z`
  );
}

// 全实例相位同步：把所有 brand-sparkle 动画的 startTime 钉到文档时间轴零点，
// 避免页面上多个 spinner 挂载时间不同造成相位各异甚至重渲染跳变。
if (typeof document !== 'undefined') {
  document.addEventListener(
    'animationstart',
    (e) => {
      for (const anim of (e.target as Element).getAnimations?.() ?? []) {
        if ((anim as CSSAnimation).animationName === 'brand-sparkle-pulse') anim.startTime = 0;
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
