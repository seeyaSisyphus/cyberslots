/**
 * mermaidRepair — AI 生成 mermaid 源码的确定性修复管线。
 *
 * 双端唯一真源（SSOT）：桌面 `MdMermaid.tsx` 与移动端 `MdMermaid.tsx` 共用本文件
 * （端内副本已删，禁止抄回；scripts/check-reuse.mjs 守门）。零平台依赖：纯字符串处理。
 *
 * 分叉裁决（判后合，勿随手改回）：合并前桌面副本此处为 `!match || !match[2]`、
 * 移动副本为 `!match`。实测两版在 434 万组定向穷举（`subgraph` 前缀 + {空格,制表,CR,
 * 引号,方括号,圆括号,竖线,冒号,ASCII,中文} 后缀 ≤5 字符 × 4 种缩进 × 4 种尾缀）与 12 万组
 * 混合语料上输出**逐字节相同** —— 组 2 是 `(.+?)`（至少捕获 1 个字符），`!match[2]` 恒为假，
 * 属不可观测的死防御。取含守卫的桌面形态的理由：① tsconfig.base 开着
 * `noUncheckedIndexedAccess`，守卫是 `match[2].trim()` 唯一能通过窄化的写法；
 * ② 若将来正则放宽为 `(.*?)`，无守卫形态会替空标题伪造 `subgraph mmd_sg_N[""]`
 * 改写用户源码，守卫形态原样放行。
 *
 * 原则：
 * 1. 原始源码优先：先在调用方按原图 parse；
 * 2. 只在 parse 失败后生成候选，且每个候选都必须重新通过 mermaid.parse；
 * 3. 规则只做保守语法归一化（节点/子图标题补引号、subgraph 显式 id），
 *    不重排图结构；仍失败时调用方回退源码展示。
 *
 * 覆盖 AI 高频错误：
 * - 方括号节点文本未加引号，且含 ()、嵌套 [xx]、<br/>、| 等；
 * - subgraph 标题未加引号且含空格/冒号/括号；
 * - 用 subgraph 标题当 id 引用（如 DS --> Level 1）。
 */

export interface MermaidParserLike {
  parse(text: string): Promise<unknown>;
}

const UNSAFE_SQUARE_LABEL_CHARS = new Set(['[', ']', '(', ')', '{', '}', '|', '<', '>', ';', ':', '&']);

export function escapeMermaidText(label: string): string {
  return label.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isUnsafeSquareLabel(label: string): boolean {
  for (const ch of label) {
    if (UNSAFE_SQUARE_LABEL_CHARS.has(ch)) return true;
  }
  return false;
}

/** 判断 [ 后面是不是 Mermaid 特殊形状（[[、[(、({、[/、[\、>），这些不能改。 */
function isSpecialShapeStart(line: string, openIndex: number): boolean {
  const next = line[openIndex + 1];
  return next === '[' || next === '(' || next === '{' || next === '/' || next === '\\' || next === '>';
}

/** 给未加引号且含危险字符的方括号节点文本补引号。
 *  文本里可能嵌套 [xx]，因此不能见到第一个 ] 就收口：候选收口需要满足
 *  后面是边语法（-->、---、-- 等）或行尾。 */
export function quoteSquareNodeLabels(code: string): string {
  return code.split('\n').map((line) => {
    const idPattern = /\b([A-Za-z_][\w-]*)\[/g;
    let out = '';
    let last = 0;
    let match: RegExpExecArray | null;
    while ((match = idPattern.exec(line)) !== null) {
      const openIndex = match.index + match[0].length - 1;
      if (line[openIndex + 1] === '"' || isSpecialShapeStart(line, openIndex)) continue;
      let closeIndex = -1;
      for (let i = openIndex + 1; i < line.length; i++) {
        if (line[i] !== ']') continue;
        const suffix = line.slice(i + 1);
        if (/^[ \t]*(?:-->|--|---|==+|-\.->|:::).*/.test(suffix) || /^[ \t]*$/.test(suffix)) {
          closeIndex = i;
          break;
        }
      }
      if (closeIndex < 0) continue;
      const label = line.slice(openIndex + 1, closeIndex);
      if (!isUnsafeSquareLabel(label)) continue;
      out += line.slice(last, match.index) + `${match[1]}["${escapeMermaidText(label)}"]`;
      last = closeIndex + 1;
      idPattern.lastIndex = closeIndex + 1;
    }
    out += line.slice(last);
    return out;
  }).join('\n');
}

/** 把不安全的 subgraph 标题改成显式 id + 引号标题，并同步改写边引用。
 *  Mermaid 用标题隐式当 id 时，带空格/冒号/括号的标题既不能解析也无法引用。 */
export function normalizeSubgraphs(code: string): string {
  const lines = code.split('\n');
  const ids: { aliases: string[]; id: string }[] = [];
  const declarationFixed = lines.map((line, index) => {
    const match = /^([ \t]*)subgraph[ \t]+(.+?)[ \t]*$/.exec(line);
    // 裁决保留守卫：见文件头「分叉裁决」。空/纯空白标题一律原样放行，绝不伪造显式 id。
    if (!match || !match[2]) return line;
    const title = match[2].trim();
    if (/^".*"$/.test(title) || /^[A-Za-z_][\w-]*\[/.test(title)) return line;
    if (!/[\s:()[\]{}|<>;]/.test(title)) return line;
    const id = `mmd_sg_${index}`;
    const aliases = [title];
    const beforeColon = title.split(':')[0]?.trim();
    if (beforeColon && beforeColon.length > 1) aliases.push(beforeColon);
    const beforeParen = title.split('(')[0]?.trim();
    if (beforeParen && beforeParen.length > 1) aliases.push(beforeParen);
    ids.push({ aliases: [...new Set(aliases)].sort((a, b) => b.length - a.length), id });
    return `${match[1]}subgraph ${id}["${escapeMermaidText(title)}"]`;
  });

  let out = declarationFixed.join('\n');
  for (const { aliases, id } of ids) {
    out = out.split('\n').map((line) => {
      if (/^[ \t]*subgraph[ \t]/.test(line)) return line;
      if (!/(?:-->|---|==+|-\.->|--)/.test(line)) return line;
      for (const alias of aliases) {
        const ref = new RegExp(`(^|[\\s>])${escapeRegex(alias)}(?=[\\s<;]|$)`, 'g');
        line = line.replace(ref, (_m, prefix: string) => `${prefix}${id}`);
      }
      return line;
    }).join('\n');
  }
  return out;
}

/** gantt 图语法归一化：dateFormat 多空格、中文逗号/冒号、任务名与日期分行合并。 */
export function normalizeGantt(code: string): string {
  // 只在检测到 gantt 关键字时才处理，避免对 flowchart 等图产生多余候选
  if (!/^\s*gantt\s*$/m.test(code)) return code;
  const lines = code.split('\n');
  const result: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    // dateFormat 后只允许一个空格
    if (/^\s*dateFormat\s+/.test(line)) {
      result.push(line.replace(/^(\s*dateFormat\s+)\s+/, '$1'));
      continue;
    }
    // 中文逗号 → 英文逗号（gantt 任务定义中）
    if (/^\s*:/.test(line) || /^\s*[^:：\n]+:\s*\d{4}-\d{2}-\d{2}/.test(line)) {
      result.push(line.replace(/，/g, ','));
      continue;
    }
    // 任务名与日期分行合并：当前行不是日期/section/空行，下一行是 :date, duration
    if (i + 1 < lines.length) {
      const next = lines[i + 1]!;
      const isNotDateLine = !/^\s*:/.test(line);
      const isNotSection = !/^\s*section\b/.test(line);
      const isNotEmpty = line.trim().length > 0;
      const nextIsDateLine = /^\s*:\s*\d{4}-\d{2}-\d{2}/.test(next);
      if (isNotDateLine && isNotSection && isNotEmpty && nextIsDateLine) {
        // 合并为一行：任务名 :date, duration
        const merged = line.trimEnd() + ' ' + next.trim();
        result.push(merged.replace(/，/g, ','));
        i++; // 跳过下一行
        continue;
      }
    }
    result.push(line);
  }
  return result.join('\n');
}

/** 生成去重后的修复候选：先节点引号，再 subgraph 显式 id，再 gantt 归一化，最后叠加。 */
export function buildMermaidRepairCandidates(code: string): string[] {
  const squareQuoted = quoteSquareNodeLabels(code);
  const subgraphsNormalized = normalizeSubgraphs(code);
  const ganttNormalized = normalizeGantt(code);
  const both = normalizeSubgraphs(squareQuoted);
  const ganttSquare = normalizeGantt(squareQuoted);
  const ganttSubgraph = normalizeGantt(subgraphsNormalized);
  const all = normalizeGantt(both);
  const candidates = [squareQuoted, subgraphsNormalized, ganttNormalized, both, ganttSquare, ganttSubgraph, all];
  const seen: Record<string, true> = {};
  const result: string[] = [];
  for (const candidate of candidates) {
    if (seen[candidate]) continue;
    seen[candidate] = true;
    result.push(candidate);
  }
  return result;
}

/** 原始源码优先；失败后逐个候选 parse，返回第一个可解析的源码。 */
export async function findParseableMermaidSource(
  mermaid: MermaidParserLike,
  code: string,
): Promise<{ source: string; repaired: boolean } | null> {
  try {
    await mermaid.parse(code);
    return { source: code, repaired: false };
  } catch {
    /* 落入修复管线 */
  }

  const tried = new Set([code]);
  for (const candidate of buildMermaidRepairCandidates(code)) {
    if (tried.has(candidate)) continue;
    tried.add(candidate);
    try {
      await mermaid.parse(candidate);
      return { source: candidate, repaired: true };
    } catch {
      /* 尝试下一个候选 */
    }
  }
  return null;
}
