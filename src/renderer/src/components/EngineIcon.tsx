/**
 * EngineIcon — engine brand glyphs (codex = OpenAI knot, kimi = Kimi "K"
 * monogram, opencode = block-cursor mark) as single-color inline
 * SVGs. Path outlines come from simple-icons (CC0). fill="currentColor"
 * keeps the glyph in sync with the surrounding text color, so dark/light
 * themes adapt automatically.
 *
 * 字形 path / 渐变色标真源在 @shared/engineGlyphs（桌面 / 移动唯一一份）。
 */

import { Tip } from './Tip';

import { TriangleAlert } from 'lucide-react';
import { useId, useMemo } from 'react';

import { AGY_ARCH_PATH, AGY_STOPS, ENGINE_GLYPH_PATHS, METAL_STOPS, OMP_STOPS } from '@shared/engineGlyphs';
import type { EngineId } from '@shared/types';
import { ENGINE_LABELS, ENGINE_SHORT_LABELS, engineLabel } from '@shared/types';
import { enginePseudoWsKey, useT } from '../i18n';
import { useChatStore } from '../store/chatStore';

// 引擎展示名真源已上收到 @shared/types（主进程系统公告共用），此处仅转发。
export { ENGINE_LABELS, ENGINE_SHORT_LABELS, engineLabel };

// 引擎一句话简介 / 非原生工作区提示文案已上收到 i18n 词典
// （engineHintKey / enginePseudoWsKey），供新建会话选引擎、设置引擎总览
// 与多目录工作区标注处按当前语言取词。

// 新增引擎一律**追加到末尾**（与 dsh 当时一致）：`useEngineOrder` 对已有用户把
// settings.engineOrder 里缺失的引擎补到末尾，中插会与真实展示序不符。
// omp-rpc（「Oh My Pi RPC」）与旧 omp 是同二进制不同协议壳，但引擎槽独立可并行。
export const DEFAULT_ENGINE_ORDER: EngineId[] = ['codex', 'opencode', 'kimi', 'omp', 'antigravity', 'claude', 'dsh', 'omp-rpc'];

/** 「非原生工作区」琥珀警示小图标 — 多目录工作区选引擎处标注无原生多根的引擎，
 *  悬浮显「非原生工作区 — 完整说明」；不用文字徽标以免撑宽/截断引擎名。
 *  真多根引擎（codex/claude/omp）返回 null 不占位。 */
export function PseudoWorkspaceBadge({ engine }: { engine: EngineId }): JSX.Element | null {
  const t = useT();
  const hintKey = enginePseudoWsKey(engine);
  if (!hintKey) return null;
  return (
    <Tip content={`${t('pseudoWsBadge')} — ${t(hintKey)}`}>
      <span className="shrink-0 text-warn">
        <TriangleAlert size={12} className="block" />
      </span>
    </Tip>
  );
}

/** 引擎选择列表的统一顺序：读设置 engineOrder，剔脏值并把缺失引擎
 *  补到末尾（设置未加载时回退默认顺序）。 */
export function useEngineOrder(): EngineId[] {
  const order = useChatStore((s) => s.settings?.engineOrder);
  return useMemo(() => {
    const stored = (order ?? []).filter((e) => DEFAULT_ENGINE_ORDER.includes(e));
    return [...new Set([...stored, ...DEFAULT_ENGINE_ORDER])];
  }, [order]);
}

// 字形 path / 渐变色标真源在 @shared/engineGlyphs（桌面 / 移动唯一一份），
// 本文件只保留渲染壳；这里的键完整性类型约束（除 antigravity 外全覆盖）原样保留。
const ENGINE_PATHS: Record<Exclude<EngineId, 'antigravity'>, string> = ENGINE_GLYPH_PATHS;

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
  if (engine === 'antigravity') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className={className}>
        <defs>
          {/* userSpaceOnUse：拱线两脚近似水平线段，objectBoundingBox 渐变会失效 */}
          <linearGradient id={gradId} gradientUnits="userSpaceOnUse" x1="2.5" y1="12" x2="21.5" y2="12">
            {AGY_STOPS.map(([offset, color]) => (
              <stop key={offset} offset={offset} stopColor={color} />
            ))}
          </linearGradient>
        </defs>
        <path d={AGY_ARCH_PATH} stroke={`url(#${gradId})`} strokeWidth="3" strokeLinecap="round" />
      </svg>
    );
  }
  // omp / omp-rpc：π/TT 字形，粉→紫品牌对角渐变，不随主题。两者是**同一品牌
  // 二进制**（不同协议壳），字形完全一致（`ENGINE_GLYPH_PATHS` 里两条同值）。
  if (engine === 'omp' || engine === 'omp-rpc') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill={`url(#${gradId})`} aria-hidden="true" className={className}>
        <defs>
          <linearGradient id={gradId} gradientUnits="userSpaceOnUse" x1="5.25" y1="6" x2="18.75" y2="21">
            {OMP_STOPS.map(([offset, color]) => (
              <stop key={offset} offset={offset} stopColor={color} />
            ))}
          </linearGradient>
        </defs>
        <path d={ENGINE_PATHS.omp} />
      </svg>
    );
  }
  const metallic = engine === 'opencode';
  // claude 用品牌珊瑚橙：以 currentColor 填充 + inline color=var（比 fill=var 属性
  // 更兼容），颜色由 index.css 的 --claude-brand 按 data-mode 自动切浅/深色。
  const claudeColored = engine === 'claude';
  return (
    <svg
      width={size}
      height={size}
      viewBox={engine === 'dsh' ? '0 0 50 50' : '0 0 24 24'}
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
      <path d={ENGINE_PATHS[engine]} transform={engine === 'kimi' ? 'translate(0, 1.24)' : undefined} />
    </svg>
  );
}
