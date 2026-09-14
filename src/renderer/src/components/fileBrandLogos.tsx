/**
 * 品牌文件 logo（桌面端 React 壳）—— 常见框架/语言文件（.vue / .tsx / .py …）
 * 显示官方品牌图形，替代通用线稿图标（IDE 文件图标主题同款识别体系）。
 *
 * 字形数据与「精确文件名 > 扩展名」查表逻辑的真源在 `@shared/fileBrandLogos`
 * （桌面 / 移动唯一一份）；本文件只保留 React 组件与 ChipInput 用的命令式 DOM
 * 挂载函数，导出名与签名保持不变。
 */

import type { JSX } from 'react';

import { brandSpecFor, brandSpecForFilename, type BrandSpec } from '@shared/fileBrandLogos';

export { brandSpecFor, brandSpecForFilename };
export type { BrandSpec };

interface GlyphProps {
  spec: BrandSpec;
  size?: number;
  className?: string;
}

/** React 渲染：品牌 logo svg（viewBox 0 0 24 24，fill=品牌色/currentColor）。 */
export function BrandLogoGlyph({ spec, size = 13, className = '' }: GlyphProps): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={className}
      fill={spec.color ?? 'currentColor'}
    >
      <path d={spec.d} />
    </svg>
  );
}

/**
 * ChipInput（命令式 DOM）用：生成胶囊首格的品牌 logo span。
 * 盒几何完全复用文件夹胶囊的实测口径（11px 盒 + relative top 1px，见
 * index.css `.oc-file-chip::before` 主注释——该口径与文件名墨迹心差 ~0.1px）。
 * 未命中返回 null，调用方保持默认 `</>` 前缀不动。
 */
export function buildBrandLogoNode(name: string): HTMLElement | null {
  const spec = brandSpecFor(name)?.spec;
  if (!spec) return null;
  const NS = 'http://www.w3.org/2000/svg';
  const span = document.createElement('span');
  span.className = 'oc-chip-logo';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '11');
  svg.setAttribute('height', '11');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('fill', spec.color ?? 'currentColor');
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', spec.d);
  svg.appendChild(path);
  span.appendChild(svg);
  return span;
}
