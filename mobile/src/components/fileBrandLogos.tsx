/**
 * 品牌文件 logo（移动端 React 壳）—— 常见框架/语言文件（.vue / .tsx / .py …）
 * 显示官方品牌图形，未命中回退 lucide 线稿图标。
 *
 * 字形数据与「精确文件名 > 扩展名」查表逻辑的真源在 `@shared/fileBrandLogos`
 * （桌面 / 移动唯一一份）；本文件只保留 React 组件，导出名与签名保持不变。
 */

import type { JSX } from 'react';
import {
  Atom,
  Braces,
  Code,
  FileCode2,
  FileText,
  Palette,
  Settings2,
  TerminalSquare,
  Image as ImageFileIcon,
} from 'lucide-react';

import { brandSpecFor, brandSpecForFilename, type BrandSpec } from '@shared/fileBrandLogos';

export { brandSpecFor, brandSpecForFilename };
export type { BrandSpec };

interface GlyphProps {
  spec: BrandSpec;
  size?: number;
  className?: string;
}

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

const FILE_ICONS: Array<{ re: RegExp; Icon: typeof FileCode2; color?: string }> = [
  { re: /\.(tsx|jsx)$/, Icon: Atom, color: '#61dafb' },
  { re: /\.(ts|mts|cts)$/, Icon: FileCode2, color: '#3178c6' },
  { re: /\.(js|mjs|cjs)$/, Icon: FileCode2, color: '#e8d44d' },
  { re: /\.(json|jsonc)$/, Icon: Braces, color: '#cbcb41' },
  { re: /\.(md|markdown)$/, Icon: FileText },
  { re: /\.(css|scss|less|styl)$/, Icon: Palette, color: '#9575cd' },
  { re: /\.vue$/, Icon: Code, color: '#42b883' },
  { re: /\.svelte$/, Icon: Code, color: '#ff3e00' },
  { re: /\.(html?|xml)$/, Icon: Code, color: '#e44d26' },
  { re: /\.py$/, Icon: FileCode2, color: '#4b8bbe' },
  { re: /\.rs$/, Icon: FileCode2, color: '#dea584' },
  { re: /\.go$/, Icon: FileCode2, color: '#00add8' },
  { re: /\.(java|kts?)$/, Icon: FileCode2, color: '#f89820' },
  { re: /\.(c|h|cc|cpp|hpp)$/, Icon: FileCode2, color: '#649ad2' },
  { re: /\.(sh|bash|ps1|bat|cmd)$/, Icon: TerminalSquare },
  { re: /\.(ya?ml|toml|ini|env|conf|cfg)$/, Icon: Settings2 },
  { re: /\.(svg|png|jpe?g|gif|webp|ico)$/, Icon: ImageFileIcon, color: '#6bc46d' },
];

export function FileTypeIcon({ name, size = 13 }: { name: string; size?: number }): JSX.Element {
  const brand = brandSpecFor(name);
  if (brand) return <BrandLogoGlyph spec={brand.spec} size={size} className="shrink-0 self-center" />;
  const hit = FILE_ICONS.find((f) => f.re.test(name.toLowerCase()));
  const Icon = hit?.Icon ?? FileCode2;
  return (
    <Icon
      size={size}
      className={hit?.color ? 'shrink-0 self-center' : 'shrink-0 self-center text-ink-faint'}
      style={hit?.color ? { color: hit.color } : undefined}
    />
  );
}
