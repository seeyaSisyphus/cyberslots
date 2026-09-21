/**
 * highlightLangs — 扩展名 → highlight.js language id 的映射表（双端唯一真源）。
 *
 * 为什么单源：桌面 `workspace/FilePreview` 与手机端 `workspace/sourcePreview` 各持
 * 一份逐字相同的表（手机端那份的注释还写着「与桌面 FilePreview LANG_BY_EXT 同表」，
 * 即靠人工同步）。任何一端补了扩展名而另一端没补，同一文件在两端就会高亮成不同
 * 语言（或退化成纯文本），属「改一处漏一处」的典型。改表只改这里。
 *
 * 常见别名修正：`toml→ini`（highlight.js 无独立 toml 语言）、`vue/html/htm/svg→xml`
 * 与 `tsx/jsx→typescript/javascript`（复用父语言，免费拿到完整语法）。
 */

/** ext（不含点、小写）→ highlight.js language id。 */
export const LANG_BY_EXT: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  py: 'python',
  rs: 'rust',
  rb: 'ruby',
  kt: 'kotlin',
  yml: 'yaml',
  ps1: 'powershell',
  sh: 'bash',
  toml: 'ini',
  vue: 'xml',
  html: 'xml',
  htm: 'xml',
  svg: 'xml',
};
