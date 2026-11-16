/**
 * QuotaLevelGlyph — 通道余量垂直水位胶囊（跨端唯一实现）。
 *
 * 圆角玻璃框 + 从底向上按木桶最小值（min(5h, 7d)）填充的液面与健康色阶，
 * 由桌面端 `UsageQuota` 与手机端 `UsageStatsTab` 共同消费，保证双端视觉语义完全一致。
 */

import { useId } from 'react';

export type QuotaTone = 'ok' | 'warn' | 'err';

export const QUOTA_TONE_CSS: Record<QuotaTone, string> = {
  ok: 'var(--ok)',
  warn: 'var(--warn)',
  err: 'var(--err)',
};

/** 极简垂直水位胶囊：圆角玻璃框 + 从底向上按木桶最小值填充的液面与健康色阶。 */
export function QuotaLevelGlyph({
  percent,
  tone: toneProp,
}: {
  percent: number;
  tone?: QuotaTone;
}): JSX.Element {
  const clipId = `quota-tank-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  const tone: QuotaTone = toneProp ?? (clamped > 30 ? 'ok' : clamped > 10 ? 'warn' : 'err');
  const color = QUOTA_TONE_CSS[tone];
  const innerX = 2.1;
  const innerY = 2.1;
  const innerW = 5.8;
  const innerH = 9.8;
  const fillH = clamped <= 0 ? 0 : Math.max(1.8, (clamped / 100) * innerH);
  const fillY = innerY + (innerH - fillH);
  const borderColor =
    tone === 'err'
      ? 'color-mix(in srgb, var(--err) 72%, var(--line))'
      : `color-mix(in srgb, ${color} 45%, var(--line))`;
  const trackBg =
    clamped <= 0
      ? 'color-mix(in srgb, var(--err) 10%, transparent)'
      : 'color-mix(in srgb, var(--line) 24%, transparent)';

  return (
    <svg
      width="10"
      height="14"
      viewBox="0 0 10 14"
      fill="none"
      aria-hidden="true"
      data-quota-level={clamped}
      data-quota-tone={tone}
      className="shrink-0"
    >
      <defs>
        <clipPath id={clipId}>
          <rect x={innerX} y={innerY} width={innerW} height={innerH} rx="1.4" />
        </clipPath>
      </defs>
      <rect
        x="0.8"
        y="0.8"
        width="8.4"
        height="12.4"
        rx="2.6"
        fill={trackBg}
        stroke={borderColor}
        strokeWidth="1.15"
      />
      {fillH > 0 && (
        <g clipPath={`url(#${clipId})`}>
          <rect x={innerX} y={fillY} width={innerW} height={fillH} fill={color} fillOpacity={0.86} />
          {clamped < 96 && <rect x={innerX} y={fillY} width={innerW} height="0.9" fill={color} />}
        </g>
      )}
    </svg>
  );
}
