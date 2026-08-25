/**
 * FileIcon — 按文件类型派生图标 + 主题色，按文件图标识别体系。
 *
 * 设计取舍：
 * - 常见框架/语言文件（.vue / .tsx / .py…）优先显示官方品牌 logo——数据在
 *   ../fileBrandLogos.tsx（Simple Icons 内联，CC0）。仲裁顺序：品牌「精确
 *   文件名」（package.json→npm、Dockerfile→docker…）> 本表语义精确文件名
 *   （tsconfig 齿轮等）> 品牌扩展名 > 本表扩展名 > 兜底 FileText。
 * - 其余形状用 lucide-react 的 File* 系列（项目已依赖，零体积增长），覆盖
 *   30+ 种常见类型；未命中的扩展名走兜底 FileText。
 * - 配色限定在主题语义色板内（accent / ok / err / ink-soft / ink-faint），不引入
 *   独立硬编码十六进制——浅深两模式由 CSS 变量自动切换，与皮肤完全一致。
 *   （浅色 :root 未定义 --warn/--info，故不用这两档；只用两模式都有定义的色。
 *   品牌 logo 的固定色不在此约束内，见 fileBrandLogos.tsx 的配色策略。）
 * - 目录图标不在本组件管辖——FileTree 继续用 Folder/FolderOpen，不分类型。
 */

import { brandSpecFor, brandSpecForFilename, BrandLogoGlyph } from '../fileBrandLogos';
import {
  FileText,
  FileCode,
  FileCode2,
  FileJson,
  FileImage,
  FileVideo,
  FileAudio,
  FileArchive,
  FileSpreadsheet,
  FileTerminal,
  FileCog,
  FileLock,
  FileKey,
  FileType,
  FileDiff,
  Braces,
  Hash,
  Settings,
  Terminal,
  Database,
  Globe,
  Box,
  Package,
  Shield,
  Cpu,
  Cloud,
  GitBranch,
  Figma,
  Palette,
  Camera,
  type LucideIcon,
} from 'lucide-react';

type IconSpec = {
  Icon: LucideIcon;
  /** Tailwind 颜色类（仅用两模式都有定义的语义色 token）。 */
  className: string;
};

const T = {
  accent: 'text-accent',
  ok: 'text-ok',
  err: 'text-err',
  soft: 'text-ink-soft',
  faint: 'text-ink-faint',
} as const;

/** 精确文件名匹配（含通配 * 段）——优先级最高。 */
const FILENAME_MAP: Record<string, IconSpec> = {
  // 包管理 / 清单
  'package.json': { Icon: Package, className: T.err },
  'package-lock.json': { Icon: Package, className: T.faint },
  'pnpm-lock.yaml': { Icon: Package, className: T.faint },
  'yarn.lock': { Icon: Package, className: T.faint },
  // TS / JS 配置
  'tsconfig.json': { Icon: FileCog, className: T.accent },
  'jsconfig.json': { Icon: FileCog, className: T.accent },
  'vite.config.ts': { Icon: FileCog, className: T.accent },
  'vite.config.js': { Icon: FileCog, className: T.accent },
  'vitest.config.ts': { Icon: FileCog, className: T.accent },
  'vitest.config.js': { Icon: FileCog, className: T.accent },
  'postcss.config.js': { Icon: FileCog, className: T.accent },
  'postcss.config.cjs': { Icon: FileCog, className: T.accent },
  'postcss.config.ts': { Icon: FileCog, className: T.accent },
  'tailwind.config.js': { Icon: FileCog, className: T.accent },
  'tailwind.config.ts': { Icon: FileCog, className: T.accent },
  'electron-builder.yml': { Icon: Package, className: T.accent },
  'electron-builder.json': { Icon: Package, className: T.accent },
  'electron.vite.config.ts': { Icon: FileCog, className: T.accent },
  'electron.vite.config.js': { Icon: FileCog, className: T.accent },
  '.eslintrc': { Icon: FileCog, className: T.accent },
  '.eslintrc.js': { Icon: FileCog, className: T.accent },
  '.eslintrc.cjs': { Icon: FileCog, className: T.accent },
  '.eslintrc.json': { Icon: FileCog, className: T.accent },
  '.eslintrc.yml': { Icon: FileCog, className: T.accent },
  '.prettierrc': { Icon: FileCog, className: T.accent },
  '.prettierrc.js': { Icon: FileCog, className: T.accent },
  '.prettierrc.json': { Icon: FileCog, className: T.accent },
  // Git
  '.gitignore': { Icon: GitBranch, className: T.err },
  '.gitattributes': { Icon: GitBranch, className: T.err },
  '.gitmodules': { Icon: GitBranch, className: T.err },
  '.git-blame-ignore-revs': { Icon: GitBranch, className: T.err },
  // 文档 / 元信息
  'LICENSE': { Icon: Shield, className: T.soft },
  'LICENSE.md': { Icon: Shield, className: T.soft },
  'LICENSE.txt': { Icon: Shield, className: T.soft },
  'CHANGELOG.md': { Icon: FileDiff, className: T.soft },
  'README.md': { Icon: FileText, className: T.accent },
  'AGENTS.md': { Icon: FileText, className: T.accent },
  'CLAUDE.md': { Icon: FileText, className: T.accent },
  '.editorconfig': { Icon: FileCog, className: T.faint },
  '.npmrc': { Icon: FileCog, className: T.faint },
  '.nvmrc': { Icon: FileCog, className: T.faint },
  '.node-version': { Icon: FileCog, className: T.faint },
  // Docker
  'Dockerfile': { Icon: Box, className: T.accent },
  'docker-compose.yml': { Icon: Box, className: T.accent },
  'docker-compose.yaml': { Icon: Box, className: T.accent },
  '.dockerignore': { Icon: Box, className: T.faint },
  // CI / 环境变量
  '.env': { Icon: FileLock, className: T.ok },
  '.env.local': { Icon: FileLock, className: T.ok },
  '.env.development': { Icon: FileLock, className: T.ok },
  '.env.production': { Icon: FileLock, className: T.ok },
};

/** 扩展名匹配——精确文件名未命中时按扩展名查。键统一小写。 */
const EXT_MAP: Record<string, IconSpec> = {
  // 代码
  ts: { Icon: FileCode2, className: T.accent },
  tsx: { Icon: FileCode2, className: T.accent },
  mts: { Icon: FileCode2, className: T.accent },
  cts: { Icon: FileCode2, className: T.accent },
  js: { Icon: FileCode, className: T.err },
  jsx: { Icon: FileCode, className: T.err },
  mjs: { Icon: FileCode, className: T.err },
  cjs: { Icon: FileCode, className: T.err },
  json: { Icon: FileJson, className: T.accent },
  json5: { Icon: FileJson, className: T.accent },
  jsonc: { Icon: FileJson, className: T.accent },
  py: { Icon: FileCode, className: T.ok },
  pyw: { Icon: FileCode, className: T.ok },
  go: { Icon: FileCode, className: T.soft },
  rs: { Icon: FileCode, className: T.err },
  java: { Icon: FileCode, className: T.err },
  kt: { Icon: FileCode, className: T.err },
  c: { Icon: FileCode, className: T.soft },
  h: { Icon: FileCode, className: T.soft },
  cpp: { Icon: FileCode, className: T.soft },
  cc: { Icon: FileCode, className: T.soft },
  hpp: { Icon: FileCode, className: T.soft },
  cs: { Icon: FileCode, className: T.soft },
  rb: { Icon: FileCode, className: T.err },
  php: { Icon: FileCode, className: T.soft },
  swift: { Icon: FileCode, className: T.err },
  dart: { Icon: FileCode, className: T.accent },
  lua: { Icon: FileCode, className: T.accent },
  sh: { Icon: FileTerminal, className: T.ok },
  bash: { Icon: FileTerminal, className: T.ok },
  zsh: { Icon: FileTerminal, className: T.ok },
  fish: { Icon: FileTerminal, className: T.ok },
  ps1: { Icon: FileTerminal, className: T.soft },
  bat: { Icon: FileTerminal, className: T.soft },
  cmd: { Icon: FileTerminal, className: T.soft },
  // 标记 / 文档
  md: { Icon: FileText, className: T.accent },
  markdown: { Icon: FileText, className: T.accent },
  mdx: { Icon: FileText, className: T.accent },
  txt: { Icon: FileText, className: T.soft },
  log: { Icon: FileText, className: T.faint },
  rtf: { Icon: FileText, className: T.soft },
  pdf: { Icon: FileText, className: T.err },
  doc: { Icon: FileText, className: T.soft },
  docx: { Icon: FileText, className: T.soft },
  // 样式
  css: { Icon: FileCode, className: T.accent },
  scss: { Icon: FileCode, className: T.err },
  sass: { Icon: FileCode, className: T.err },
  less: { Icon: FileCode, className: T.accent },
  styl: { Icon: FileCode, className: T.soft },
  // 模板 / 网页
  html: { Icon: FileCode, className: T.err },
  htm: { Icon: FileCode, className: T.err },
  xml: { Icon: FileCode, className: T.soft },
  svg: { Icon: FileImage, className: T.accent },
  vue: { Icon: FileCode, className: T.ok },
  svelte: { Icon: FileCode, className: T.err },
  astro: { Icon: FileCode, className: T.err },
  // 数据 / 配置
  yml: { Icon: Braces, className: T.accent },
  yaml: { Icon: Braces, className: T.accent },
  toml: { Icon: Hash, className: T.accent },
  ini: { Icon: FileCog, className: T.faint },
  cfg: { Icon: FileCog, className: T.faint },
  conf: { Icon: FileCog, className: T.faint },
  properties: { Icon: FileCog, className: T.faint },
  env: { Icon: FileLock, className: T.ok },
  // 图片
  png: { Icon: FileImage, className: T.soft },
  jpg: { Icon: FileImage, className: T.soft },
  jpeg: { Icon: FileImage, className: T.soft },
  gif: { Icon: FileImage, className: T.soft },
  bmp: { Icon: FileImage, className: T.soft },
  ico: { Icon: FileImage, className: T.accent },
  webp: { Icon: FileImage, className: T.soft },
  avif: { Icon: FileImage, className: T.soft },
  tiff: { Icon: FileImage, className: T.soft },
  // 视频
  mp4: { Icon: FileVideo, className: T.accent },
  mkv: { Icon: FileVideo, className: T.accent },
  webm: { Icon: FileVideo, className: T.accent },
  mov: { Icon: FileVideo, className: T.accent },
  avi: { Icon: FileVideo, className: T.accent },
  // 音频
  mp3: { Icon: FileAudio, className: T.accent },
  wav: { Icon: FileAudio, className: T.accent },
  flac: { Icon: FileAudio, className: T.accent },
  ogg: { Icon: FileAudio, className: T.accent },
  m4a: { Icon: FileAudio, className: T.accent },
  // 压缩包
  zip: { Icon: FileArchive, className: T.err },
  tar: { Icon: FileArchive, className: T.err },
  gz: { Icon: FileArchive, className: T.err },
  '7z': { Icon: FileArchive, className: T.err },
  rar: { Icon: FileArchive, className: T.err },
  bz2: { Icon: FileArchive, className: T.err },
  xz: { Icon: FileArchive, className: T.err },
  // 表格
  csv: { Icon: FileSpreadsheet, className: T.ok },
  tsv: { Icon: FileSpreadsheet, className: T.ok },
  xls: { Icon: FileSpreadsheet, className: T.ok },
  xlsx: { Icon: FileSpreadsheet, className: T.ok },
  // 字体
  ttf: { Icon: FileType, className: T.accent },
  otf: { Icon: FileType, className: T.accent },
  woff: { Icon: FileType, className: T.accent },
  woff2: { Icon: FileType, className: T.accent },
  // 二进制 / 锁
  lock: { Icon: FileLock, className: T.faint },
  bin: { Icon: FileLock, className: T.faint },
  exe: { Icon: FileLock, className: T.faint },
  dll: { Icon: FileLock, className: T.faint },
  so: { Icon: FileLock, className: T.faint },
  dylib: { Icon: FileLock, className: T.faint },
  // 数据库
  sqlite: { Icon: Database, className: T.accent },
  sqlite3: { Icon: Database, className: T.accent },
  db: { Icon: Database, className: T.accent },
  // 密钥 / 证书
  pem: { Icon: FileKey, className: T.ok },
  crt: { Icon: FileKey, className: T.ok },
  key: { Icon: FileKey, className: T.ok },
  p12: { Icon: FileKey, className: T.ok },
  pfx: { Icon: FileKey, className: T.ok },
};

const FALLBACK: IconSpec = { Icon: FileText, className: T.faint };

/** 取文件名最后一个点后的部分（小写）。无扩展名返回空串。 */
const extOf = (name: string): string => {
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(i + 1).toLowerCase() : '';
};

/**
 * 按文件名派生 lucide 图标规格。优先精确文件名 → 扩展名 → 兜底 FileText，
 * 并带命中层级（供 FileIcon 与品牌层仲裁：语义精确文件名要压过品牌扩展名）。
 * 传入完整文件名（含扩展名），不是路径。
 */
function specFor(name: string): { spec: IconSpec; level: 'name' | 'ext' | 'none' } {
  const lower = name.toLowerCase();
  if (FILENAME_MAP[lower]) return { spec: FILENAME_MAP[lower]!, level: 'name' };
  const ext = extOf(name);
  if (ext && EXT_MAP[ext]) return { spec: EXT_MAP[ext]!, level: 'ext' };
  return { spec: FALLBACK, level: 'none' };
}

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
  const { spec, level } = specFor(name);
  if (level !== 'name') {
    const brand = brandSpecFor(name);
    if (brand) return <BrandLogoGlyph spec={brand.spec} size={size} className={className} />;
  }
  const { Icon, className: color } = spec;
  return <Icon size={size} className={`${color} ${className}`.trim()} />;
}
