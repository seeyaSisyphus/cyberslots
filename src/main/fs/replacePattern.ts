/**
 * replacePattern — 工作区「搜索替换」的替换串编译（VS Code ReplacePattern 的裁剪移植）。
 *
 * 语义对齐 VSCode `src/vs/workbench/services/search/common/replace.ts`：
 *  - **仅正则模式**解析替换串里的 `\n` / `\t` / `\\` 转义与 `$1` / `$&` / `$$` /
 *    `$<name>` 参数；字面量模式一律按原文替换（`$1` 不当分组引用，避免用户想替换
 *    成 `$1` 文本时被静默吃掉）。
 *  - `preserveCase` 按命中文本的大小写形态推导替换串（全大写 / 全小写 / 首字母大写，
 *    含连字符与下划线分段同形态的 VS Code 规则）。
 *  - 支持 VS Code 的大小写操作符 `\u` / `\l` / `\U` / `\L`（必须紧跟 `$N`）。
 *  - 逐行应用（与 searchWorkspaceText 的行级匹配语义完全一致：`^` / `$` 恒按行首 /
 *    行尾解释，CRLF 的 `\r` 先剥除再匹配、替换后原样接回）。
 *
 * 这里刻意不直接对整篇文本跑 `String.replace`：搜索是行级语义，整篇替换会让
 * `^` / `$` 变成文首 / 文末，且非 `m` 正则只能替换每篇第一个匹配 —— 与用户看到的
 * 结果列表对不上。
 */

/** 单文件替换匹配数上限：防病态正则（如 `.*?`）在超大行上产出百万次插入。 */
export const REPLACE_MAX_MATCHES_PER_FILE = 50_000;

export interface ReplacePatternSpec {
  query: string;
  replaceText: string;
  caseSensitive?: boolean;
  regex?: boolean;
  preserveCase?: boolean;
}

export interface ReplaceTextResult {
  text: string;
  /** 实际替换次数（不是命中行数）。 */
  count: number;
}

export interface CompiledReplacePattern {
  replace(text: string): ReplaceTextResult;
}

/** 超限错误：调用方应跳过该文件并如实报告，绝不能写半截替换结果。 */
export class ReplaceMatchLimitError extends Error {
  constructor() {
    super(`replace matches exceed ${REPLACE_MAX_MATCHES_PER_FILE}`);
    this.name = 'ReplaceMatchLimitError';
  }
}

/**
 * VS Code `buildReplaceStringWithCasePreserved` 的逐行移植。
 * matches 传命中原文（VSCode 里是 RegExpExecArray，首项即整段命中）。
 */
export function buildReplaceStringWithCasePreserved(match: string, pattern: string): string {
  if (!match) return pattern;
  const containsHyphens = validateSpecificSpecialCharacter(match, pattern, '-');
  const containsUnderscores = validateSpecificSpecialCharacter(match, pattern, '_');
  if (containsHyphens && !containsUnderscores) {
    return buildReplaceStringForSpecificSpecialCharacter(match, pattern, '-');
  }
  if (!containsHyphens && containsUnderscores) {
    return buildReplaceStringForSpecificSpecialCharacter(match, pattern, '_');
  }
  if (match.toUpperCase() === match) return pattern.toUpperCase();
  if (match.toLowerCase() === match) return pattern.toLowerCase();
  if (match[0]!.toUpperCase() !== match[0] && pattern.length > 0) {
    return pattern[0]!.toLowerCase() + pattern.slice(1);
  }
  if (match[0]!.toUpperCase() === match[0] && pattern.length > 0) {
    return pattern[0]!.toUpperCase() + pattern.slice(1);
  }
  return pattern;
}

/** 命中与替换串都含同一分段符且分段数一致时，按段分别保留大小写。 */
function validateSpecificSpecialCharacter(match: string, pattern: string, special: string): boolean {
  return match.includes(special) && pattern.includes(special) && match.split(special).length === pattern.split(special).length;
}

function buildReplaceStringForSpecificSpecialCharacter(match: string, pattern: string, special: string): string {
  const patternParts = pattern.split(special);
  const matchParts = match.split(special);
  const out: string[] = [];
  patternParts.forEach((part, index) => {
    out.push(buildReplaceStringWithCasePreserved(matchParts[index] ?? '', part));
  });
  return out.join(special);
}

/**
 * 解析正则模式替换串里的转义（VS Code `parseReplaceString` 同口径）：
 * `\\` → `\`，`\n` → 换行，`\t` → 制表符，`$0` → `$&`；其余原样保留
 * （`\u` / `\l` / `\U` / `\L` 留给展开阶段做大小写操作）。
 */
export function parseReplaceString(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (ch === '\\') {
      const next = input[i + 1];
      if (next === '\\') {
        out += '\\';
        i++;
        continue;
      }
      if (next === 'n') {
        out += '\n';
        i++;
        continue;
      }
      if (next === 't') {
        out += '\t';
        i++;
        continue;
      }
      out += ch;
      continue;
    }
    // `$$` 是转义的字面量 `$`：整体保留，避免把 `$$0` 误拆成 `$$` + `$0`。
    if (ch === '$' && input[i + 1] === '$') {
      out += '$$';
      i++;
      continue;
    }
    if (ch === '$' && input[i + 1] === '0') {
      out += '$&';
      i++;
      continue;
    }
    out += ch;
  }
  return out;
}

interface GroupRef {
  value: string;
  /** 该引用结束后的下标（开区间）。 */
  end: number;
}

/** 读取一个 `$` 参数；无法识别时返回 null（按字面量输出）。 */
function readGroupRef(
  template: string,
  start: number,
  match: string,
  groups: readonly string[],
  named: Record<string, string | undefined> | undefined,
): GroupRef | null {
  const next = template[start + 1];
  if (next === '$') return { value: '$', end: start + 2 };
  if (next === '&') return { value: match, end: start + 2 };
  // 与 VSCode 一致：替换作用在「命中文本」上，$` / $' 的前后缀恒为空串。
  if (next === '`' || next === "'") return { value: '', end: start + 2 };
  if (next !== undefined && next >= '0' && next <= '9') {
    let digits = next;
    let end = start + 2;
    const second = template[end];
    if (second !== undefined && second >= '0' && second <= '9') {
      digits += second;
      end++;
    }
    const index = Number(digits);
    if (index === 0) return { value: match, end };
    const value = groups[index - 1];
    if (value !== undefined) return { value, end };
    // JS 语义：两位分组不存在时回退为「一位分组 + 第二个数字」；仍不存在则保留
    // 字面量 `$N`（由调用方输出 `$` 后逐字处理剩余字符）。
    if (digits.length === 2) {
      const fallback = groups[Number(digits[0]!) - 1];
      if (fallback !== undefined) return { value: fallback + digits[1]!, end };
    }
    return null;
  }
  if (next === '<') {
    const close = template.indexOf('>', start + 2);
    if (close < 0) return null;
    const name = template.slice(start + 2, close);
    return { value: named?.[name] ?? '', end: close + 1 };
  }
  return null;
}

/** 对一段分组文本应用 `\u` / `\l` / `\U` / `\L` 序列。 */
function applyCaseOps(value: string, ops: readonly string[]): string {
  let out = '';
  let index = 0;
  for (const op of ops) {
    if (index >= value.length) break;
    if (op === 'u') {
      out += value[index]!.toUpperCase();
      index++;
    } else if (op === 'l') {
      out += value[index]!.toLowerCase();
      index++;
    } else if (op === 'U') {
      out += value.slice(index).toUpperCase();
      index = value.length;
    } else {
      out += value.slice(index).toLowerCase();
      index = value.length;
    }
  }
  return index < value.length ? out + value.slice(index) : out;
}

/**
 * 展开正则替换模板。`\u` / `\l` / `\U` / `\L` 只有紧跟 `$N` 时才生效
 * （与 VSCode 的 `_caseOpsRegExp` 判据一致），否则按字面量保留。
 */
export function expandReplaceTemplate(
  template: string,
  match: string,
  groups: readonly string[] = [],
  named?: Record<string, string | undefined>,
): string {
  let out = '';
  for (let i = 0; i < template.length; i++) {
    const ch = template[i]!;
    if (ch === '\\') {
      let opEnd = i;
      const ops: string[] = [];
      while (template[opEnd] === '\\' && 'ulUL'.includes(template[opEnd + 1] ?? '')) {
        ops.push(template[opEnd + 1]!);
        opEnd += 2;
      }
      if (ops.length > 0) {
        const ref = template[opEnd] === '$' ? readGroupRef(template, opEnd, match, groups, named) : null;
        if (ref) {
          out += applyCaseOps(ref.value, ops);
          i = ref.end - 1;
          continue;
        }
        // 不是「大小写操作 + 分组引用」的组合：按字面量输出整段操作符。
        out += template.slice(i, opEnd);
        i = opEnd - 1;
        continue;
      }
      out += ch;
      continue;
    }
    if (ch === '$') {
      const ref = readGroupRef(template, i, match, groups, named);
      if (ref) {
        out += ref.value;
        i = ref.end - 1;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

/** 编译替换模式：`replace(text)` 逐行应用并返回新文本与替换次数。 */
export function compileReplacePattern(spec: ReplacePatternSpec): CompiledReplacePattern {
  if (!spec.query) return { replace: (text) => ({ text, count: 0 }) };
  const regex = spec.regex === true;
  const caseSensitive = spec.caseSensitive === true;
  const preserveCase = spec.preserveCase === true;
  // 正则先编译一次：非法正则在替换开始前就抛错，不产生半截写盘。
  const globalRe = regex ? new RegExp(spec.query, caseSensitive ? 'g' : 'gi') : null;
  const template = regex ? parseReplaceString(spec.replaceText ?? '') : (spec.replaceText ?? '');
  const query = spec.query;
  const needle = caseSensitive ? query : query.toLowerCase();

  const build = (match: string, groups: readonly string[], named?: Record<string, string | undefined>): string => {
    const body = preserveCase ? buildReplaceStringWithCasePreserved(match, template) : template;
    return regex ? expandReplaceTemplate(body, match, groups, named) : body;
  };

  const replaceLine = (line: string): ReplaceTextResult => {
    if (regex && globalRe) {
      let out = '';
      let last = 0;
      let count = 0;
      let match: RegExpExecArray | null;
      globalRe.lastIndex = 0;
      while ((match = globalRe.exec(line)) !== null) {
        out += line.slice(last, match.index) + build(match[0], match.slice(1), match.groups);
        last = match.index + match[0].length;
        count++;
        if (count > REPLACE_MAX_MATCHES_PER_FILE) throw new ReplaceMatchLimitError();
        // 零宽匹配：JS 的 exec 不会自增 lastIndex，手动前进一格防死循环。
        if (match[0].length === 0) globalRe.lastIndex++;
      }
      return { text: out + line.slice(last), count };
    }
    // 字面量模式：与 searchWorkspaceText 的 findIn 同口径（大小写不敏感走
    // toLowerCase 比较，而不是正则 `i` —— 两者在 Unicode 折叠上有细微差异）。
    const hay = caseSensitive ? line : line.toLowerCase();
    let out = '';
    let last = 0;
    let from = 0;
    let count = 0;
    for (;;) {
      const index = hay.indexOf(needle, from);
      if (index < 0) break;
      out += line.slice(last, index) + build(line.slice(index, index + query.length), []);
      last = index + query.length;
      from = last;
      count++;
      if (count > REPLACE_MAX_MATCHES_PER_FILE) throw new ReplaceMatchLimitError();
    }
    return { text: out + line.slice(last), count };
  };

  return {
    replace(text: string): ReplaceTextResult {
      const lines = text.split('\n');
      let count = 0;
      const out: string[] = [];
      for (const line of lines) {
        const hasCR = line.endsWith('\r');
        const body = hasCR ? line.slice(0, -1) : line;
        const result = replaceLine(body);
        count += result.count;
        out.push(hasCR ? result.text + '\r' : result.text);
      }
      return { text: out.join('\n'), count };
    },
  };
}
