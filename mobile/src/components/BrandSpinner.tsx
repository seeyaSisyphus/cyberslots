/** BrandSpinner — 三颗 AI 星芒错峰脉冲（拷贝桌面 brand.tsx 同款视觉）。 */
export function BrandSpinner({ size = 14 }: { size?: number }): JSX.Element {
  const stars = [0, 0.4, 0.8];
  const cx = size / 2;
  const r = size * 0.28;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="shrink-0 self-center" aria-label="loading">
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
            fill="var(--brand-star)"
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
