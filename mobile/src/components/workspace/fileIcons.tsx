/**
 * FileIcon — 移动端只读文件树的类型图标（不含品牌 logo 层，品牌回退见 fileBrandLogos.tsx）。
 *
 * 设计取舍：
 * - **类型 → 图标名 / 色键的数据表已下沉 `@shared/fileIconTable`**（与桌面端同一份；
 *   此前两端各持约 300 行逐字相同副本，一端补扩展名另一端没补就静默显示不同图标）。
 *   本文件只留：lucide 组件映射壳（`Record<FileIconName, LucideIcon>`，shared 新增
 *   图标名而此处缺 = 编译报错）与色键 → 主题 class。
 * - 配色限定在主题语义色板内（accent / ok / err / ink-soft / ink-faint），不引入
 *   独立硬编码十六进制——浅深两模式由 CSS 变量自动切换，与皮肤完全一致。
 *   （浅色 :root 未定义 --warn/--info，故不用这两档；品牌 logo 的固定色不在此约束内。）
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

/** 色键 → 主题 class（mobile styles/index.css 提供同语义 CSS 变量）。 */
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

/** 文件类型图标——lucide 图标 + 主题色（移动端不做品牌 logo 仲裁）。 */
export default function FileIcon({ name, size = 13, className = '' }: FileIconProps): JSX.Element {
  const { spec } = iconSpecFor(name);
  const resolved = spec ?? FALLBACK;
  const Icon = ICONS[resolved.icon];
  return <Icon size={size} className={`${T[resolved.color]} ${className}`.trim()} />;
}
