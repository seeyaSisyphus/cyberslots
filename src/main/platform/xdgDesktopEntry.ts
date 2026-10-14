/**
 * xdgDesktopEntry.ts —— XDG Desktop Entry 的**纯函数**解析/序列化 + Exec 行转义。
 *
 * 为什么单列一个文件：Linux 侧右键菜单要往三类「Desktop Entry 变体」里写东西
 * （Dolphin servicemenu、应用 .desktop 的 `[Desktop Action]`、以及未来可能的
 * autostart/自定义动作），它们的**语法同源**（`[Section]` + `key=value`）、
 * 转义规则同源（Exec 行），差异只在放哪个文件、写哪些键。
 * 把语法层抽成无副作用模块，后端各自只写「放哪、写什么」，避免三份手写转义
 * 各错一处。
 *
 * 转义的两层（**顺序不可颠倒**，与 linuxAutostart.ts 的实测结论同源）：
 *  ① Exec 层（Desktop Entry 规范）：含保留字符时整体加双引号，引号内转义
 *     `"`、`` ` ``、`$`、`\`；
 *  ② GKeyFile 层（仅 **GKeyFile 消费者**需要）：每个反斜杠再翻倍 —— GLib 的 GKeyFile
 *     先做字符串层反转义，之后才把值交给 `g_shell_parse_argv`。注意 `\$`、`` \` ``、`\"`
 *     在 GKeyFile 里是**硬错误**（整条条目加载失败），只有 `\\` 合法。
 *  `[Desktop Action]` 段在 .desktop 文件里由 GKeyFile 读取，Thunar 的 uca.xml 不适用本模块。
 */

/** Desktop Entry 规范中「必须加引号」的保留字符（空格/制表符亦在内）。 */
const EXEC_RESERVED = /[\s"'\\><~|&;$*?#()`]/;

/** Exec 层转义：含保留字符时整体加双引号并转义引号内的 `"`、`` ` ``、`$`、`\`。 */
export function quoteExecArg(arg: string): string {
  if (!EXEC_RESERVED.test(arg)) return arg;
  return `"${arg.replace(/(["`$\\])/g, '\\$1')}"`;
}

/**
 * Shell 语义分词（**只做一层**反转义）—— 给「命令原样存在 XML/CDATA 里、不经 GKeyFile」
 * 的消费者用（Thunar 自定义动作的 `<command>` 由 exo 的 shell 解析器吃）。
 *
 * 语义与 `g_shell_parse_argv` 一致：双引号内只有 `"`、`` ` ``、`$`、`\` 前的反斜杠是转义，
 * 单引号内全字面；引号外任意字符前的反斜杠都转义。**故意不处理变量展开** —— 对账只关心
 * argv[0] 的路径是否漂移。
 */
export function parseShellArgs(command: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let started = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (ch === '\\' && quote !== "'" && i + 1 < command.length) {
      const next = command[i + 1]!;
      if (quote === '"') {
        if (next === '"' || next === '`' || next === '$' || next === '\\') {
          cur += next;
          i++;
          started = true;
          continue;
        }
      } else {
        cur += next;
        i++;
        started = true;
        continue;
      }
    }
    if (ch === '"' || ch === "'") {
      if (quote === null) {
        quote = ch;
        started = true;
        continue;
      }
      if (quote === ch) {
        quote = null;
        continue;
      }
      cur += ch;
      started = true;
      continue;
    }
    if (quote === null && /\s/.test(ch)) {
      if (started) out.push(cur);
      cur = '';
      started = false;
      continue;
    }
    cur += ch;
    started = true;
  }
  if (started) out.push(cur);
  return out;
}

/** 单个 Exec 参数写入 **GKeyFile 消费者**（autostart / servicemenu / .desktop）时的两层转义。 */
export function escapeGKeyFileExecArg(arg: string): string {
  return quoteExecArg(arg).replace(/\\/g, '\\\\');
}

/** 拼 `Exec=` 行（程序 + 参数逐个转义后以空格连接，字段码由调用方作为参数传入）。 */
export function buildGKeyFileExecLine(parts: readonly string[]): string {
  return parts.map(escapeGKeyFileExecArg).join(' ');
}

/** GKeyFile 值转义：反斜杠翻倍（用于 `Name=` 等非 Exec 值，防 `\` 被吃掉）。 */
export function escapeGKeyFileValue(value: string): string {
  return value.replace(/\\/g, '\\\\');
}

/**
 * GKeyFile 反解 `Exec=` 参数列表（`escapeGKeyFileExecArg` 的逆）：
 * ① GKeyFile 字符串层 `\\` → `\`；② Exec 层按 `g_shell_parse_argv` 语义分词。
 * 仅用于「条目指向的路径是否漂移」的对账，不追求字段码语义完整
 * （含 `%` 的路径在 `resolveLaunchTarget` 阶段已被判为不支持）。
 */
export function parseGKeyFileExecArgs(exec: string): string[] {
  const decoded = exec.replace(/\\\\/g, '\\');
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  let started = false;
  for (let i = 0; i < decoded.length; i++) {
    const ch = decoded[i]!;
    if (ch === '\\' && i + 1 < decoded.length) {
      const next = decoded[i + 1]!;
      if (!quoted || next === '"' || next === '`' || next === '$' || next === '\\') {
        cur += next;
        i++;
        started = true;
        continue;
      }
    }
    if (ch === '"') {
      quoted = !quoted;
      started = true;
      continue;
    }
    if (!quoted && /\s/.test(ch)) {
      if (started) out.push(cur);
      cur = '';
      started = false;
      continue;
    }
    cur += ch;
    started = true;
  }
  if (started) out.push(cur);
  return out;
}

/**
 * 序列化后是否仍能被 GKeyFile 安全加载。
 *
 * GLib 的 GKeyFile 字符串层**只认 `\\`** 这一种转义：遇到 `\` 后面跟的不是 `\` 时直接
 * 判定整条条目非法（`Key file contains key "Exec" which has a value that cannot be
 * interpreted`），文件**整份**加载失败。因此判据是「按转义配对扫描」，不能用简单的
 * 正则否定 —— 合法文本里完全可能出现 `\\$`（转义后的 `\$`）这种形态。
 */
export function isGKeyFileSafe(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (value[i] !== '\\') continue;
    if (value[i + 1] === '\\') {
      i++; // 成对消费，继续往后看
      continue;
    }
    return false;
  }
  return true;
}

// ------------------------------------------------------------------ 文档模型

/** Desktop Entry 文档：保序的段列表（`null` 段名 = 文件头的无主键）。 */
export interface DesktopEntryDocument {
  /** 段名前（文件头）的键值。 */
  preamble: Array<[string, string]>;
  /** 段名 → 保序键值（重复键保留后写优先语义：解析时后者覆盖前者）。 */
  sections: Map<string, Array<[string, string]>>;
  /** 原文件是否以换行结尾（保持用户文件风格，避免无谓 diff）。 */
  trailingNewline: boolean;
}

/** 解析 Desktop Entry 文本（容错：忽略注释、空行与无 `=` 的行；重复键后写覆盖先写）。 */
export function parseDesktopEntry(text: string): DesktopEntryDocument {
  const doc: DesktopEntryDocument = {
    preamble: [],
    sections: new Map(),
    trailingNewline: text.endsWith('\n'),
  };
  let current: Array<[string, string]> | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      const name = line.slice(1, -1).trim();
      const existing = doc.sections.get(name);
      if (existing) {
        current = existing;
      } else {
        current = [];
        doc.sections.set(name, current);
      }
      continue;
    }
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    const bucket = current ?? doc.preamble;
    const idx = bucket.findIndex(([k]) => k === key);
    if (idx >= 0) bucket[idx] = [key, value];
    else bucket.push([key, value]);
  }
  return doc;
}

/** 序列化 Desktop Entry 文档（段间空行分隔，末行按原文件风格）。 */
export function serializeDesktopEntry(doc: DesktopEntryDocument): string {
  const chunks: string[] = [];
  if (doc.preamble.length > 0) {
    chunks.push(doc.preamble.map(([k, v]) => `${k}=${v}`).join('\n'));
  }
  for (const [name, entries] of doc.sections) {
    chunks.push([`[${name}]`, ...entries.map(([k, v]) => `${k}=${v}`)].join('\n'));
  }
  const body = chunks.join('\n\n');
  if (!body) return '';
  return doc.trailingNewline ? `${body}\n` : body;
}

/** 读段内某键（不存在返回 undefined）。 */
export function getSectionValue(doc: DesktopEntryDocument, section: string, key: string): string | undefined {
  const entries = doc.sections.get(section);
  if (!entries) return undefined;
  // 后写优先（解析时已合并重复键，这里取最后一条）。
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]![0] === key) return entries[i]![1];
  }
  return undefined;
}

/** 写段内某键（段不存在则创建，键不存在则追加）。 */
export function setSectionValue(doc: DesktopEntryDocument, section: string, key: string, value: string): void {
  let entries = doc.sections.get(section);
  if (!entries) {
    entries = [];
    doc.sections.set(section, entries);
  }
  const idx = entries.findIndex(([k]) => k === key);
  if (idx >= 0) entries[idx] = [key, value];
  else entries.push([key, value]);
}

/** 删除段（不存在则无事）。 */
export function removeSection(doc: DesktopEntryDocument, section: string): void {
  doc.sections.delete(section);
}

/** 解析 `Actions=a;b;` 形态的字符串列表（分隔符可为 `;` 或 `,`）。 */
export function parseListValue(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(/[;,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 序列化 `Actions=` 值（KDE/GNOME 惯例：分号分隔且以分号结尾）。 */
export function serializeListValue(items: readonly string[]): string {
  return items.length === 0 ? '' : `${items.join(';')};`;
}

/** 在 `Actions=` 列表里加入一个动作（幂等，已存在则原样返回）。 */
export function withAction(doc: DesktopEntryDocument, section: string, actionId: string): void {
  const items = parseListValue(getSectionValue(doc, section, 'Actions'));
  if (items.includes(actionId)) return;
  setSectionValue(doc, section, 'Actions', serializeListValue([...items, actionId]));
}

/** 从 `Actions=` 列表里移除一个动作（摘到空则删除该键，不留 `Actions=` 空值）。 */
export function withoutAction(doc: DesktopEntryDocument, section: string, actionId: string): void {
  const items = parseListValue(getSectionValue(doc, section, 'Actions')).filter((id) => id !== actionId);
  const entries = doc.sections.get(section);
  if (!entries) return;
  const idx = entries.findIndex(([k]) => k === 'Actions');
  if (items.length === 0) {
    if (idx >= 0) entries.splice(idx, 1);
    return;
  }
  const value = serializeListValue(items);
  if (idx >= 0) entries[idx] = ['Actions', value];
  else entries.push(['Actions', value]);
}

/** 生成满足 `^[A-Za-z0-9-]+$` 的稳定动作 id（Desktop Entry 规范对段名有字符限制）。 */
export function stableActionId(prefix: string, salt: string): string {
  // 只取十六进制摘要：摘要天然满足规范字符集，且不含下划线/点等易被解析器挑剔的字符。
  let hash = 0;
  for (let i = 0; i < salt.length; i++) hash = (hash * 31 + salt.charCodeAt(i)) >>> 0;
  return `${prefix}-${hash.toString(16)}`;
}
