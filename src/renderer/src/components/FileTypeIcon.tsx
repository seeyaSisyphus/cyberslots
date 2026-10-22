/**
 * FileTypeIcon — 扩展名 → 文件类型图标（品牌 logo 优先，lucide 线稿 + 品牌色回退）。
 *
 * 为什么是叶子模块（契约 448/452）：`MessageItem.tsx` 已停在祖父基线（零余量），
 * 手机上传文档胶囊（`UserDocumentChips`）外移后需要同一个图标真源；若反向
 * `import { FileTypeIcon } from './MessageItem'` 会形成 MessageItem ↔ 子组件的
 * 循环依赖，且把「图标表」继续压在宿主里。故整表 + 组件一并搬到叶子模块，
 * `MessageItem` 只保留一行 re-export 维持既有公开面（`race/RaceSetup` 仍从
 * `../MessageItem` 取），图标映射唯一定义在此。
 */

import {
  Atom,
  Braces,
  Code,
  FileCode2,
  FileText,
  Image as ImageFileIcon,
  Palette,
  Settings2,
  TerminalSquare,
} from 'lucide-react';

import { brandSpecFor, BrandLogoGlyph } from './fileBrandLogos';

/** 扩展名 → 文件类型图标（lucide + 品牌色），编辑卡片文件名前缀。 */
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
  // 常见框架/语言文件优先官方品牌 logo（.vue/.tsx/.py…，见 fileBrandLogos.tsx），
  // 未命中回退 lucide 线稿 + 品牌色。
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
