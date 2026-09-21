/**
 * FileIcon — 按文件类型派生图标 + 主题色，按文件图标识别体系。
 *
 * 设计取舍：
 * - 常见框架/语言文件（.vue / .tsx / .py…）优先显示官方品牌 logo——数据在
 *   ../fileBrandLogos.tsx（Simple Icons 内联，CC0）。仲裁顺序：品牌「精确
 *   文件名」（package.json→npm、Dockerfile→docker…）> 语义精确文件名
 *   （tsconfig 齿轮等）> 品牌扩展名 > 扩展名 > 兜底 FileText。
 * - **类型 → 图标名 / 色键的数据表已下沉 `@shared/fileIconTable`**（与手机端同一份；
 *   此前两端各持约 300 行逐字相同副本，一端补扩展名另一端没补就静默显示不同图标）。
 *   本文件只留三件事：lucide 组件映射壳、色键→主题 class、品牌仲裁。
 * - 配色限定在主题语义色板内（accent / ok / err / ink-soft / ink-faint），不引入
 *   独立硬编码十六进制——浅深两模式由 CSS 变量自动切换，与皮肤完全一致。
 *   （浅色 :root 仍未定义 --info，故不用这一档；warn 深浅两模式均已定义。
 *   品牌 logo 的固定色不在此约束内，见 fileBrandLogos.tsx 的配色策略。）
 * - 目录图标不在本组件管辖——FileTree 继续用 Folder/FolderOpen，不分类型。
 */

import { iconSpecFor, type FileIconColor, type FileIconName } from '@shared/fileIconTable';
import {
  Box,
  Braces,
  Database,
  FileArchive,
  FileAudio,
  FileCode,
  FileCode2,
  FileCog,
  FileDiff,
  FileImage,
  FileJson,
  FileKey,
  FileLock,
  FileSpreadsheet,
  FileTerminal,
  FileText,
  FileType,
  FileVideo,
  GitBranch,
  Hash,
  Package,
  Shield,
  type LucideIcon,
} from 'lucide-react';

import { brandSpecFor, brandSpecForFilename, BrandLogoGlyph } from '../fileBrandLogos';

/** 图标名 → lucide 组件。键为 shared 表的图标名全集（Record 约束：漏一个即编译报错）。 */
const ICONS: Record<FileIconName, LucideIcon> = {
  Box,
  Braces,
  Database,
  FileArchive,
  FileAudio,
  FileCode,
  FileCode2,
  FileCog,
  FileDiff,
  FileImage,
  FileJson,
  FileKey,
  FileLock,
  FileSpreadsheet,
  FileTerminal,
  FileText,
  FileType,
  FileVideo,
  GitBranch,
  Hash,
  Package,
  Shield,
};

/** 色键 → 主题 class（仅用两模式都有定义的语义色 token）。 */
const T: Record<FileIconColor, string> = {
  accent: 'text-accent',
  ok: 'text-ok',
  err: 'text-err',
  soft: 'text-ink-soft',
  faint: 'text-ink-faint',
};

/** 未命中任何条目时的兜底（与 shared 表的 none 层同款语义）。 */
const FALLBACK = { icon: 'FileText', color: 'faint' } as const;

interface FileIconProps {
  /** 完整文件名（含扩展名），如 `vite.config.ts`。 */
  name: string;
  /** 图标尺寸 px，默认 13（与 FileTree 原 FileText 一致）。 */
  size?: number;
  /** 额外 className（FileTree 传 shrink-0 / ml-[12px] 等）。 */
  className?: string;
}

/** 文件类型图标——品牌 logo（.vue/.tsx 等常见框架文件）→ lucide 图标 + 主题色。 */
export default function FileIcon({ name, size = 13, className = '' }: FileIconProps): JSX.Element {
  // 品牌仲裁顺序见本文件头部注释：品牌精确名 > 语义精确名 > 品牌扩展名 > lucide。
  const brandName = brandSpecForFilename(name);
  if (brandName) return <BrandLogoGlyph spec={brandName} size={size} className={className} />;
  const { spec, level } = iconSpecFor(name);
  if (level !== 'name') {
    const brand = brandSpecFor(name);
    if (brand) return <BrandLogoGlyph spec={brand.spec} size={size} className={className} />;
  }
  const resolved = spec ?? FALLBACK;
  const Icon = ICONS[resolved.icon];
  return <Icon size={size} className={`${T[resolved.color]} ${className}`.trim()} />;
}
