/**
 * BrandHero — 大场面动效（≥48px：空状态/启动屏）— 桌面 brand.tsx 同款完整拉霸仪式：
 * 拉杆下压 100° → 弹性回弹 → 机身微震 → 三颗星芒逐颗点亮 → 齐亮 → 同步熄灭循环（3.2s）。
 * 渐变三档走 CSS 变量 --brand-hi/mid/lo（index.css：浅色压深金 / 暗色香槟金定稿）；
 * var() 不能写在 SVG presentation attribute 里，必须走 style。
 * gradientUnits 必须 userSpaceOnUse：纯横/竖线段 objectBoundingBox 零面积会导致渐变失效不渲染。
 * keyframes（brand-lever-pull / brand-body-shake / brand-jackpot-1/2/3）见 styles/index.css。
 */
import { useId } from 'react';

/** 四角星芒 ✦ path（中心 0,0，凹弧四瓣）— 与桌面 brand.tsx 同源。 */
export function starPath(r: number): string {
  const a = 0.105 * r;
  const b = 0.34 * r;
  return (
    `M 0 ${-r} C ${a} ${-b} ${b} ${-a} ${r} 0 C ${b} ${a} ${a} ${b} 0 ${r} ` +
    `C ${-a} ${b} ${-b} ${a} ${-r} 0 C ${-b} ${-a} ${-a} ${-b} 0 ${-r} Z`
  );
}

export function BrandHero({ size = 96, className = '' }: { size?: number; className?: string }): JSX.Element {
  // useId 产物含冒号（:r0:），在 url(#…) fragment 中部分环境解析不稳，去掉后仍唯一
  const gid = `brand-gold-${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  const gold = `url(#${gid})`;
  // 星芒与拉杆的时序叙事：拉杆拉下后才依次爆亮、同步熄灭。
  // 每颗星各挂一组 keyframes（brand-jack-1/2/3），不可改回 delay 相位偏移（熄灭窗口会错开，丢失拉杆→中奖的因果感）
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" className={className} aria-hidden>
      <defs>
        <linearGradient id={gid} gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="6" y2="24">
          <stop offset="0" style={{ stopColor: 'var(--brand-hi, #f6e2a4)' }} />
          <stop offset="0.5" style={{ stopColor: 'var(--brand-mid, #c99d3f)' }} />
          <stop offset="1" style={{ stopColor: 'var(--brand-lo, #8f681e)' }} />
        </linearGradient>
      </defs>
      <g className="brand-machine">
        <rect x="5.42" y="6.52" width="10.36" height="11.56" rx="1.8" fill="none" stroke={gold} strokeWidth="0.84" />
        <rect x="7.4" y="8.3" width="6.4" height="3" rx="0.75" fill="none" stroke={gold} strokeWidth="0.6" />
        {[8.6, 10.6, 12.6].map((cx, i) => (
          /* 平移在外层 g：避免动画 CSS transform 覆盖 translate（星芒会飞回原点）。
             fill 用 --brand-star（窗框同阶色）而非渐变：userSpaceOnUse 坐标系随 g 平移，星芒会取到顶端高光显突兀 */
          <g key={cx} transform={`translate(${cx} 9.8)`}>
            <path d={starPath(0.7)} style={{ fill: 'var(--brand-star, #cea54b)' }} className={`brand-jack brand-jack-${i + 1}`} />
          </g>
        ))}
        <line x1="8.5" y1="16.1" x2="12.7" y2="16.1" stroke={gold} strokeWidth="1.1" strokeLinecap="round" />
      </g>
      <g className="brand-lever">
        <line x1="16.2" y1="12.3" x2="18.8" y2="12.3" stroke={gold} strokeWidth="0.84" strokeLinecap="round" />
        <line x1="18.8" y1="12.3" x2="18.8" y2="7.6" stroke={gold} strokeWidth="0.84" strokeLinecap="round" />
        <circle cx="18.8" cy="6.5" r="1.2" fill={gold} />
      </g>
    </svg>
  );
}
