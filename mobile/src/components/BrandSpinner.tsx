/** BrandSpinner — 三颗 AI 星芒错峰脉冲（拷贝桌面 brand.tsx 同款视觉）。
 *  color 缺省品牌金星芒；审批等待等场景可传 'var(--warn)' 等语义色
 * （桌面 text-warn spinner 的手机等价物）。 */
export function BrandSpinner({ size = 14, color, className = '' }: { size?: number; color?: string; className?: string }): JSX.Element {
  // 顺时针错峰负 delay（12点 0s → 4点 -0.8s → 8点 -0.4s，起始即错峰，顺时针旋转）
  const stars = [0, -0.8, -0.4];
  const cx = size / 2;
  const r = size * 0.28;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className={`shrink-0 self-center ${className}`.trim()} aria-label="loading">
      {stars.map((delay, i) => {
        // 三星沿小圆弧分布（-90° / 30° / 150°）
        const angle = (-90 + i * 120) * (Math.PI / 180);
        const x = cx + r * Math.cos(angle);
        const y = cx + r * Math.sin(angle);
        return (
          <path
            key={i}
            className="brand-sparkle"
            style={{ animationDelay: `${delay}s` }}
            d={starPath(x, y, size * 0.16)}
            fill={color ?? 'currentColor'}
          />
        );
      })}
    </svg>
  );
}

/** 四角星芒路径：中心点 + 四个尖角（凹菱形）。 */
function starPath(cx: number, cy: number, r: number): string {
  const q = r * 0.22; // 内凹控制
  return `M ${cx} ${cy - r} Q ${cx + q} ${cy - q} ${cx + r} ${cy} Q ${cx + q} ${cy + q} ${cx} ${cy + r} Q ${cx - q} ${cy + q} ${cx - r} ${cy} Q ${cx - q} ${cy - q} ${cx} ${cy - r} Z`;
}
