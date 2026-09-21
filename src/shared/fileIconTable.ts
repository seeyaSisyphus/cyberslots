/**
 * fileIconTable — 文件类型（精确文件名 / 扩展名）→ 图标名 + 主题色键（双端唯一真源）。
 *
 * 为什么单源：桌面与手机各持一份 300 行同构表（逐字相同），一端补了扩展名而另一端
 * 没补，同一文件在两端就会显示不同图标 / 不同颜色 —— 视觉漂移几乎没人会发现。
 *
 * 分层约定（与 fileBrandLogos 同型）：本文件只放**数据与查表规则**（icon 是**名字**
 * 不是组件引用，R2 禁 shared 依赖 react）；两端各自维护 `Record<FileIconName, LucideIcon>`
 * 映射壳 —— 类型全量约束，漏一个名字即编译报错。
 *
 * 配色限定主题语义色板（accent / ok / err / soft / faint）：浅深两模式由 CSS 变量
 * 自动切换，不引入硬编码十六进制。
 */

/** 本表用到的 lucide 图标名（两端映射壳必须全覆盖）。 */
export type FileIconName =
  | 'Box'
  | 'Braces'
  | 'Database'
  | 'FileArchive'
  | 'FileAudio'
  | 'FileCode'
  | 'FileCode2'
  | 'FileCog'
  | 'FileDiff'
  | 'FileImage'
  | 'FileJson'
  | 'FileKey'
  | 'FileLock'
  | 'FileSpreadsheet'
  | 'FileTerminal'
  | 'FileText'
  | 'FileType'
  | 'FileVideo'
  | 'GitBranch'
  | 'Hash'
  | 'Package'
  | 'Shield';

/** 主题语义色键（两端映射到各自的 `text-*` 类）。 */
export type FileIconColor = 'accent' | 'err' | 'faint' | 'ok' | 'soft';

export interface FileIconSpec {
  icon: FileIconName;
  color: FileIconColor;
}

/** 精确文件名匹配（含通配 * 段）——优先级最高。 */
const FILENAME_ICON: Record<string, FileIconSpec> = {
  // 包管理 / 清单
  'package.json': { icon: 'Package', color: 'err' },
  'package-lock.json': { icon: 'Package', color: 'faint' },
  'pnpm-lock.yaml': { icon: 'Package', color: 'faint' },
  'yarn.lock': { icon: 'Package', color: 'faint' },
  // TS / JS 配置
  'tsconfig.json': { icon: 'FileCog', color: 'accent' },
  'jsconfig.json': { icon: 'FileCog', color: 'accent' },
  'vite.config.ts': { icon: 'FileCog', color: 'accent' },
  'vite.config.js': { icon: 'FileCog', color: 'accent' },
  'vitest.config.ts': { icon: 'FileCog', color: 'accent' },
  'vitest.config.js': { icon: 'FileCog', color: 'accent' },
  'postcss.config.js': { icon: 'FileCog', color: 'accent' },
  'postcss.config.cjs': { icon: 'FileCog', color: 'accent' },
  'postcss.config.ts': { icon: 'FileCog', color: 'accent' },
  'tailwind.config.js': { icon: 'FileCog', color: 'accent' },
  'tailwind.config.ts': { icon: 'FileCog', color: 'accent' },
  'electron-builder.yml': { icon: 'Package', color: 'accent' },
  'electron-builder.json': { icon: 'Package', color: 'accent' },
  'electron.vite.config.ts': { icon: 'FileCog', color: 'accent' },
  'electron.vite.config.js': { icon: 'FileCog', color: 'accent' },
  '.eslintrc': { icon: 'FileCog', color: 'accent' },
  '.eslintrc.js': { icon: 'FileCog', color: 'accent' },
  '.eslintrc.cjs': { icon: 'FileCog', color: 'accent' },
  '.eslintrc.json': { icon: 'FileCog', color: 'accent' },
  '.eslintrc.yml': { icon: 'FileCog', color: 'accent' },
  '.prettierrc': { icon: 'FileCog', color: 'accent' },
  '.prettierrc.js': { icon: 'FileCog', color: 'accent' },
  '.prettierrc.json': { icon: 'FileCog', color: 'accent' },
  // Git
  '.gitignore': { icon: 'GitBranch', color: 'err' },
  '.gitattributes': { icon: 'GitBranch', color: 'err' },
  '.gitmodules': { icon: 'GitBranch', color: 'err' },
  '.git-blame-ignore-revs': { icon: 'GitBranch', color: 'err' },
  // 文档 / 元信息
  'LICENSE': { icon: 'Shield', color: 'soft' },
  'LICENSE.md': { icon: 'Shield', color: 'soft' },
  'LICENSE.txt': { icon: 'Shield', color: 'soft' },
  'CHANGELOG.md': { icon: 'FileDiff', color: 'soft' },
  'README.md': { icon: 'FileText', color: 'accent' },
  'AGENTS.md': { icon: 'FileText', color: 'accent' },
  'CLAUDE.md': { icon: 'FileText', color: 'accent' },
  '.editorconfig': { icon: 'FileCog', color: 'faint' },
  '.npmrc': { icon: 'FileCog', color: 'faint' },
  '.nvmrc': { icon: 'FileCog', color: 'faint' },
  '.node-version': { icon: 'FileCog', color: 'faint' },
  // Docker
  'Dockerfile': { icon: 'Box', color: 'accent' },
  'docker-compose.yml': { icon: 'Box', color: 'accent' },
  'docker-compose.yaml': { icon: 'Box', color: 'accent' },
  '.dockerignore': { icon: 'Box', color: 'faint' },
  // CI / 环境变量
  '.env': { icon: 'FileLock', color: 'ok' },
  '.env.local': { icon: 'FileLock', color: 'ok' },
  '.env.development': { icon: 'FileLock', color: 'ok' },
  '.env.production': { icon: 'FileLock', color: 'ok' },
};

/** 扩展名匹配（无点、小写）。 */
const EXT_ICON: Record<string, FileIconSpec> = {
  // 代码
  ts: { icon: 'FileCode2', color: 'accent' },
  tsx: { icon: 'FileCode2', color: 'accent' },
  mts: { icon: 'FileCode2', color: 'accent' },
  cts: { icon: 'FileCode2', color: 'accent' },
  js: { icon: 'FileCode', color: 'err' },
  jsx: { icon: 'FileCode', color: 'err' },
  mjs: { icon: 'FileCode', color: 'err' },
  cjs: { icon: 'FileCode', color: 'err' },
  json: { icon: 'FileJson', color: 'accent' },
  json5: { icon: 'FileJson', color: 'accent' },
  jsonc: { icon: 'FileJson', color: 'accent' },
  py: { icon: 'FileCode', color: 'ok' },
  pyw: { icon: 'FileCode', color: 'ok' },
  go: { icon: 'FileCode', color: 'soft' },
  rs: { icon: 'FileCode', color: 'err' },
  java: { icon: 'FileCode', color: 'err' },
  kt: { icon: 'FileCode', color: 'err' },
  c: { icon: 'FileCode', color: 'soft' },
  h: { icon: 'FileCode', color: 'soft' },
  cpp: { icon: 'FileCode', color: 'soft' },
  cc: { icon: 'FileCode', color: 'soft' },
  hpp: { icon: 'FileCode', color: 'soft' },
  cs: { icon: 'FileCode', color: 'soft' },
  rb: { icon: 'FileCode', color: 'err' },
  php: { icon: 'FileCode', color: 'soft' },
  swift: { icon: 'FileCode', color: 'err' },
  dart: { icon: 'FileCode', color: 'accent' },
  lua: { icon: 'FileCode', color: 'accent' },
  sh: { icon: 'FileTerminal', color: 'ok' },
  bash: { icon: 'FileTerminal', color: 'ok' },
  zsh: { icon: 'FileTerminal', color: 'ok' },
  fish: { icon: 'FileTerminal', color: 'ok' },
  ps1: { icon: 'FileTerminal', color: 'soft' },
  bat: { icon: 'FileTerminal', color: 'soft' },
  cmd: { icon: 'FileTerminal', color: 'soft' },
  // 标记 / 文档
  md: { icon: 'FileText', color: 'accent' },
  markdown: { icon: 'FileText', color: 'accent' },
  mdx: { icon: 'FileText', color: 'accent' },
  txt: { icon: 'FileText', color: 'soft' },
  log: { icon: 'FileText', color: 'faint' },
  rtf: { icon: 'FileText', color: 'soft' },
  pdf: { icon: 'FileText', color: 'err' },
  doc: { icon: 'FileText', color: 'soft' },
  docx: { icon: 'FileText', color: 'soft' },
  // 样式
  css: { icon: 'FileCode', color: 'accent' },
  scss: { icon: 'FileCode', color: 'err' },
  sass: { icon: 'FileCode', color: 'err' },
  less: { icon: 'FileCode', color: 'accent' },
  styl: { icon: 'FileCode', color: 'soft' },
  // 模板 / 网页
  html: { icon: 'FileCode', color: 'err' },
  htm: { icon: 'FileCode', color: 'err' },
  xml: { icon: 'FileCode', color: 'soft' },
  svg: { icon: 'FileImage', color: 'accent' },
  vue: { icon: 'FileCode', color: 'ok' },
  svelte: { icon: 'FileCode', color: 'err' },
  astro: { icon: 'FileCode', color: 'err' },
  // 数据 / 配置
  yml: { icon: 'Braces', color: 'accent' },
  yaml: { icon: 'Braces', color: 'accent' },
  toml: { icon: 'Hash', color: 'accent' },
  ini: { icon: 'FileCog', color: 'faint' },
  cfg: { icon: 'FileCog', color: 'faint' },
  conf: { icon: 'FileCog', color: 'faint' },
  properties: { icon: 'FileCog', color: 'faint' },
  env: { icon: 'FileLock', color: 'ok' },
  // 图片
  png: { icon: 'FileImage', color: 'soft' },
  jpg: { icon: 'FileImage', color: 'soft' },
  jpeg: { icon: 'FileImage', color: 'soft' },
  gif: { icon: 'FileImage', color: 'soft' },
  bmp: { icon: 'FileImage', color: 'soft' },
  ico: { icon: 'FileImage', color: 'accent' },
  webp: { icon: 'FileImage', color: 'soft' },
  avif: { icon: 'FileImage', color: 'soft' },
  tiff: { icon: 'FileImage', color: 'soft' },
  // 视频
  mp4: { icon: 'FileVideo', color: 'accent' },
  mkv: { icon: 'FileVideo', color: 'accent' },
  webm: { icon: 'FileVideo', color: 'accent' },
  mov: { icon: 'FileVideo', color: 'accent' },
  avi: { icon: 'FileVideo', color: 'accent' },
  // 音频
  mp3: { icon: 'FileAudio', color: 'accent' },
  wav: { icon: 'FileAudio', color: 'accent' },
  flac: { icon: 'FileAudio', color: 'accent' },
  ogg: { icon: 'FileAudio', color: 'accent' },
  m4a: { icon: 'FileAudio', color: 'accent' },
  // 压缩包
  zip: { icon: 'FileArchive', color: 'err' },
  tar: { icon: 'FileArchive', color: 'err' },
  gz: { icon: 'FileArchive', color: 'err' },
  '7z': { icon: 'FileArchive', color: 'err' },
  rar: { icon: 'FileArchive', color: 'err' },
  bz2: { icon: 'FileArchive', color: 'err' },
  xz: { icon: 'FileArchive', color: 'err' },
  // 表格
  csv: { icon: 'FileSpreadsheet', color: 'ok' },
  tsv: { icon: 'FileSpreadsheet', color: 'ok' },
  xls: { icon: 'FileSpreadsheet', color: 'ok' },
  xlsx: { icon: 'FileSpreadsheet', color: 'ok' },
  // 字体
  ttf: { icon: 'FileType', color: 'accent' },
  otf: { icon: 'FileType', color: 'accent' },
  woff: { icon: 'FileType', color: 'accent' },
  woff2: { icon: 'FileType', color: 'accent' },
  // 二进制 / 锁
  lock: { icon: 'FileLock', color: 'faint' },
  bin: { icon: 'FileLock', color: 'faint' },
  exe: { icon: 'FileLock', color: 'faint' },
  dll: { icon: 'FileLock', color: 'faint' },
  so: { icon: 'FileLock', color: 'faint' },
  dylib: { icon: 'FileLock', color: 'faint' },
  // 数据库
  sqlite: { icon: 'Database', color: 'accent' },
  sqlite3: { icon: 'Database', color: 'accent' },
  db: { icon: 'Database', color: 'accent' },
  // 密钥 / 证书
  pem: { icon: 'FileKey', color: 'ok' },
  crt: { icon: 'FileKey', color: 'ok' },
  key: { icon: 'FileKey', color: 'ok' },
  p12: { icon: 'FileKey', color: 'ok' },
  pfx: { icon: 'FileKey', color: 'ok' },
};

/** 取文件名最后一个点后的部分（小写）。无扩展名返回空串（点号在首位不算扩展名，与两端旧实现一致）。 */
export function extOf(name: string): string {
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(i + 1).toLowerCase() : '';
}

/**
 * 按文件名派生条目：精确文件名 → 扩展名 → 未命中。
 * `level` 交给各端做品牌仲裁（语义精确文件名要压过品牌扩展名，见两端 FileIcon）。
 */
export function iconSpecFor(name: string): { spec?: FileIconSpec; level: 'name' | 'ext' | 'none' } {
  const byName = FILENAME_ICON[name.toLowerCase()];
  if (byName) return { spec: byName, level: 'name' };
  const ext = extOf(name);
  const byExt = ext ? EXT_ICON[ext] : undefined;
  if (byExt) return { spec: byExt, level: 'ext' };
  return { level: 'none' };
}
