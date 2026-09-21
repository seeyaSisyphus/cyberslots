/**
 * RaceHorse — 赛马功能图标：法拉利式「跃马」侧影（Cavallino Rampante 神态：
 * 后腿独立、扬头、鬃毛后扬、长尾上卷）。由见图逐像素描摹轮廓后平滑而成，
 * stroke=currentColor，随文字色着色（激活=accent、待续=warn、闲置=ink-faint）。
 *
 * 移动端与桌面端保持 100% 同构。
 */
import { PRANCE_PATH } from '@shared/raceGlyphs';

interface RaceHorseProps {
  size?: number;
  /** 描边宽（viewBox 单位，随 size 缩放）。默认 1.5，在 18px 上呈 ~1.1px 线宽。 */
  strokeWidth?: number;
  className?: string;
}

/** 法拉利式跃马图标，描边轮廓，跟随 currentColor 着色。 */
export function RaceHorse({ size = 18, strokeWidth = 1.5, className = '' }: RaceHorseProps): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinejoin="round"
      strokeLinecap="round"
      className={className}
      aria-hidden
    >
      <path d={PRANCE_PATH} />
    </svg>
  );
}
