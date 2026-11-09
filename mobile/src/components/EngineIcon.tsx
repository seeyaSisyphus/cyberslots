/**
 * EngineIcon — 引擎品牌字形 React 壳（codex=OpenAI 结、kimi=K 字、
 * opencode=块状光标、omp=π 渐变、claude=珊瑚橙星、dsh=鲸鱼、pi=官方三色像素 π）。
 * path / 渐变色标真源在 @shared/engineGlyphs（桌面 / 移动唯一一份），改字形只改 shared；
 * 本文件只保留渲染分支。
 */

import { useId } from 'react';

import { AGY_ARCH_PATH, AGY_STOPS, ENGINE_GLYPH_PATHS, METAL_STOPS, OMP_STOPS, PI_MARK_PATHS, PI_MARK_VIEWBOX, QODER_MARK_PATH, QODER_MARK_STROKE_PATH, QODER_MARK_STROKE_WIDTH, QODER_MARK_VIEWBOX, engineGlyphInkTransform } from '@shared/engineGlyphs';
import { coerceEngineId } from '@shared/types';

type EngineId = string;

// 字形 path / 渐变色标真源在 @shared/engineGlyphs（桌面 / 移动唯一一份），
// 本文件只保留渲染壳。
const ENGINE_PATHS: Record<string, string> = ENGINE_GLYPH_PATHS;

export function EngineIcon({
  engine,
  size = 14,
  className,
}: {
  engine: EngineId;
  size?: number;
  className?: string;
}): JSX.Element {
  const gradId = useId();
  // 退役 id 展示层归一：手机 PWA 先更新、桌面宿主仍旧版时会收到 `omp-rpc`，
  // 不归一会画不出字形（图标位置留空）。
  const id = coerceEngineId(engine);
  // 墨迹光学归一（@shared/engineGlyphs 的墨迹表 + 比例）：各品牌官方视窗留白差异巨大
  // （pi 800 视窗墨迹只占 58.7%，omp 62.5%，codex 占满 100%），同 size 直接画会
  // 「大小不一、墨心不齐」。这里把墨迹最大边铺满视窗并居中 —— 所有位置都用同一口径，
  // 图标真正有图案的部分才等大；只包一层 <g transform>，path 字节与官方 viewBox
  // 不动（契约 478）。
  const inkTransform = engineGlyphInkTransform(id);
  const wrapInk = (node: JSX.Element): JSX.Element =>
    inkTransform ? <g transform={inkTransform}>{node}</g> : node;
  // 墨迹光学归一已在上面算好，这里各分支只负责字形内容。
  if (id === 'antigravity') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className={className}>
        <defs>
          <linearGradient id={gradId} gradientUnits="userSpaceOnUse" x1="2.5" y1="20.5" x2="21.5" y2="3.5">
            {AGY_STOPS.map(([offset, color]) => (
              <stop key={offset} offset={offset} stopColor={color} />
            ))}
          </linearGradient>
        </defs>
        {wrapInk(<path d={AGY_ARCH_PATH} stroke={`url(#${gradId})`} strokeWidth={3} strokeLinecap="round" />)}
      </svg>
    );
  }
  // omp：π/TT 字形，粉→紫品牌对角渐变，不随主题。
  if (id === 'omp') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill={`url(#${gradId})`} aria-hidden="true" className={className}>
        <defs>
          <linearGradient id={gradId} gradientUnits="userSpaceOnUse" x1="5.25" y1="6" x2="18.75" y2="21">
            {OMP_STOPS.map(([offset, color]) => (
              <stop key={offset} offset={offset} stopColor={color} />
            ))}
          </linearGradient>
        </defs>
        {wrapInk(<path d={ENGINE_PATHS['omp']} />)}
      </svg>
    );
  }
  // qoder：官方 favicon Q 标（206×206，fill + 3.5px 描边细节原样内联），随 currentColor。
  if (id === 'qoder') {
    return (
      <svg width={size} height={size} viewBox={QODER_MARK_VIEWBOX} fill="none" aria-hidden="true" className={className}>
        {wrapInk(
          <g>
            <path d={QODER_MARK_PATH} fill="currentColor" fillRule="evenodd" clipRule="evenodd" />
            <path d={QODER_MARK_STROKE_PATH} fill="none" stroke="currentColor" strokeWidth={QODER_MARK_STROKE_WIDTH} />
          </g>,
        )}
      </svg>
    );
  }
  // pi：官方三色像素 π（logo-auto.svg 原样内联），固定品牌色不随主题。
  if (id === 'pi') {
    return (
      <svg width={size} height={size} viewBox={PI_MARK_VIEWBOX} aria-hidden="true" className={className}>
        {wrapInk(
          <g>
            {PI_MARK_PATHS.map((p) => (
              <path key={p.d} d={p.d} fill={p.fill} />
            ))}
          </g>,
        )}
      </svg>
    );
  }
  const metallic = id === 'opencode';
  // claude 用品牌珊瑚橙：以 currentColor 填充 + inline color=var（比 fill=var 属性
  // 更兼容），颜色由 index.css 的 --claude-brand 按 data-mode 自动切浅/深色。
  const claudeColored = id === 'claude';
  return (
    <svg
      width={size}
      height={size}
      viewBox={id === 'dsh' ? '0 0 50 50' : '0 0 24 24'}
      fill={metallic ? `url(#${gradId})` : 'currentColor'}
      style={claudeColored ? { color: 'var(--claude-brand, #d97757)' } : undefined}
      aria-hidden="true"
      className={className}
    >
      {metallic && (
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            {METAL_STOPS.map(([offset, color]) => (
              <stop key={offset} offset={offset} stopColor={color} />
            ))}
          </linearGradient>
        </defs>
      )}
      {wrapInk(<path d={ENGINE_PATHS[id]} />)}
    </svg>
  );
}

