/**
 * engineParity.guard — 门禁的**纯逻辑**（抽取器 + 规则），供测试与逐面报告器共用。
 *
 * 抽取器是「作用域化」的：先定位锚点（绑定名 / 函数名 / 判别式），再在其内部收键，
 * 而不是全文件搜引擎名 —— 大文件里引擎名会因无关理由出现（`chatStore.ts` 提到
 * `antigravity` 不代表它在 `contextWindowForModel` 里有 case），全文件搜索会假阳性。
 *
 * 局限（诚实声明）：不是完整类型分析。`switch` 的 `default` 兜底无法与「有意走默认」
 * 区分 —— 这正是 fallback 面危险之处，故矩阵要求这些面**显式表态**（具名 / waived
 * 说明「走默认即预期」/ legacy 承认借款）。
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import type { EngineId } from '../src/shared/types';
import { ENGINE_PARITY, ENGINE_PARITY_FACES, LEGACY_BASELINE_ENGINES, PARITY_ENGINES, type Cell, type Face, type Probe } from './engineParity.matrix';
import { collectCapabilityRules } from './engineCapability.rules';

/** 仓库根 = 进程 cwd。**刻意不用 `import.meta.dirname`** —— 本模块会被
 *  `.agents/skills/engine-onboard/parity-report.mjs` 用 esbuild 打包后 import，
 *  那时 dirname 指向临时目录，全表会报 PROBE_FILE_MISSING（实测）。
 *  vitest 与 npm scripts 都从仓库根启动，cwd 即根。 */
const ROOT = process.cwd();

const sourceCache = new Map<string, string | undefined>();

/** 读源码（相对仓库根）；读不到返回 undefined（由调用方报 PROBE_FILE_MISSING）。 */
export function readSource(rel: string): string | undefined {
  if (!sourceCache.has(rel)) {
    try {
      sourceCache.set(rel, readFileSync(join(ROOT, rel), 'utf8'));
    } catch {
      sourceCache.set(rel, undefined);
    }
  }
  return sourceCache.get(rel);
}

/** 供自检注入合成源码用。 */
export function __setSource(rel: string, text: string | undefined): void {
  sourceCache.set(rel, text);
}

// ---------------------------------------------------------------- 抽取器

/** 从字符串起始引号处跳到闭合引号（处理反斜杠转义）。返回闭合引号下标。 */
function skipString(src: string, at: number): number {
  const quote = src[at]!;
  for (let i = at + 1; i < src.length; i++) {
    if (src[i] === '\\') {
      i++;
      continue;
    }
    if (src[i] === quote) return i;
  }
  return src.length - 1;
}

/** 括号配对（跳过字符串与注释）；返回闭合括号下标，找不到返回 -1。 */
function matchBracket(src: string, open: number): number {
  const closeOf: Record<string, string> = { '{': '}', '[': ']', '(': ')' };
  const openCh = src[open]!;
  const closeCh = closeOf[openCh];
  if (!closeCh) return -1;
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === '"' || ch === "'" || ch === '`') {
      i = skipString(src, i);
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      i = src.indexOf('\n', i);
      if (i < 0) break;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    if (ch === openCh) depth++;
    else if (ch === closeCh) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 锚点之后**第一个 `=` 之后**的第一个 `{` 或 `[` 下标（用于定位绑定名对应的字面量）。
 *
 *  必须先跳过类型注解：`const X: EngineId[] = [...]` 里 `EngineId[]` 的 `[]` 会被
 *  误判成数组字面量（实测导致 6 个面整表假阴性 —— 所有引擎都报「未登记」）。 */
function firstLiteralOpen(src: string, from: number): number {
  let eq = -1;
  for (let i = from; i < src.length; i++) {
    if (src[i] === '=' && src[i + 1] !== '>' && src[i + 1] !== '=' && src[i - 1] !== '=') {
      eq = i;
      break;
    }
  }
  if (eq < 0) return -1;
  for (let i = eq + 1; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === '{' || ch === '[') return i;
    if (ch === ';' || ch === ')') return -1;
  }
  return -1;
}

/** 该下标是否落在**注释行**里（启发式：所在行以 `//` 开头，或是块注释的续行 `*`）。
 *  只服务于「绑定名定位」—— 注释里提前提到绑定名不得抢走声明位。 */
function inCommentLine(text: string, at: number): boolean {
  const lineStart = text.lastIndexOf('\n', Math.max(0, at - 1)) + 1;
  const prefix = text.slice(lineStart, at);
  if (/^\s*\/\//.test(prefix)) return true;
  // 块注释续行：行首 `*`，且本行尚未出现收尾的 `*/`（`/** doc */ const X = …` 同行形态不算注释行）。
  return /^\s*\*/.test(prefix) && !prefix.includes('*/');
}

/** 定位绑定名的**声明位**（返回标识符结束下标；找不到 -1）。
 *
 *  ⚠ 不能写成裸 `src.indexOf(binding)` —— 实测两类假阳性（2026-10 新增 RPC 引擎时
 *  **同时**被打中，两处都报成 `PROBE_NOT_FOUND`，把「探针坏了」与「矩阵没登记」搅在一起）：
 *   ① **更长标识符的子串**：`const OMP_BUILTIN_SUBAGENT_ROLES = [ … ]` 抢走
 *      `BUILTIN_SUBAGENT_ROLES` 的定位（后者在其后声明）→ 探针要对象却拿到数组；
 *   ② **注释里先提到该名**：文档注释写「展示名三处（ENGINE_LABELS / …）」，
 *      `indexOf` 命中注释里那一次，随后找 `=` 会跑到下一行的 `export type EngineId = …`
 *      → 定位失败。
 *  故要求**声明关键字**（`const|let|var` + 空白）在场（① 「更长标识符」由它天然挡掉：
 *  `OMP_BUILTIN_SUBAGENT_ROLES` 前面没有 `const `），且候选**不在注释行里**（②）。
 *  已知残留局限：**行尾注释**里写「const X」仍可能被认作声明（启发式，本仓无此形态）。 */
function findBindingEnd(src: string, binding: string): number {
  const re = new RegExp(`(?:const|let|var)\\s+${binding}\\b`, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    if (!inCommentLine(src, m.index)) return m.index + m[0].length;
  }
  return -1;
}

/** 对象字面量的键（`{ kimi: …, 'codex': … }`）。 */
export function extractObjectKeys(src: string, binding: string): string[] | undefined {
  // 定位看**真源码**（剥注释会挪下标），键体再剥注释（注释里的引擎名不算「已登记」）。
  const at = findBindingEnd(src, binding);
  if (at < 0) return undefined;
  const open = firstLiteralOpen(src, at);
  if (open < 0 || src[open] !== '{') return undefined;
  const close = matchBracket(src, open);
  if (close < 0) return undefined;
  const body = stripComments(src.slice(open + 1, close));
  const keys: string[] = [];
  // 引号分支必须允许 `-`：历史上引擎 id 曾含连字符（`'omp-rpc'`，2026-10-21 正名为
  // `omp`）—— 旧式 `[A-Za-z_$][\w$]*` 会把这类键**整格漏收** → 表里明明登记了却报
  // FACE_UNREGISTERED（假红）。当前引擎集已无连字符 id，但解析口径保留。
  const re = /(?:^|[,{\s])(?:['"`]([A-Za-z_$][\w$-]*)['"`]|([A-Za-z_$][\w$]*))\s*:/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) keys.push(m[1] ?? m[2]!);
  return keys;
}

/** 数组 / `new Set([...])` 字面量的项（只收带引号的字符串项）。 */
export function extractArrayItems(src: string, binding: string): string[] | undefined {
  const at = findBindingEnd(src, binding);
  if (at < 0) return undefined;
  const open = firstLiteralOpen(src, at);
  if (open < 0 || src[open] !== '[') return undefined;
  const close = matchBracket(src, open);
  if (close < 0) return undefined;
  const body = stripComments(src.slice(open + 1, close));
  const items: string[] = [];
  const re = /['"`]([^'"`]+)['"`]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) items.push(m[1]!);
  return items;
}

/** anchor 之后第一个 `switch (…)` 的 `case 'x':` 集合。 */
export function extractSwitchCases(src: string, anchor: string): string[] | undefined {
  const at = src.indexOf(anchor);
  if (at < 0) return undefined;
  const sw = src.indexOf('switch', at);
  if (sw < 0) return undefined;
  const paren = src.indexOf('(', sw);
  if (paren < 0) return undefined;
  const parenClose = matchBracket(src, paren);
  if (parenClose < 0) return undefined;
  const brace = src.indexOf('{', parenClose);
  if (brace < 0) return undefined;
  const braceClose = matchBracket(src, brace);
  if (braceClose < 0) return undefined;
  const body = stripComments(src.slice(brace, braceClose));
  const cases: string[] = [];
  const re = /case\s+['"`]([^'"`]+)['"`]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) cases.push(m[1]!);
  return cases;
}

/** anchor 所在行 ±window 行内出现的引擎 id（带引号字面量 / case / === 比较）。 */
export function extractWindowIds(src: string, anchor: string, window: number): string[] | undefined {
  const at = src.indexOf(anchor);
  if (at < 0) return undefined;
  const lines = src.split('\n');
  let anchorLine = 0;
  let acc = 0;
  for (let i = 0; i < lines.length; i++) {
    acc += lines[i]!.length + 1;
    if (acc > at) {
      anchorLine = i;
      break;
    }
  }
  const body = lines.slice(Math.max(0, anchorLine - window), anchorLine + window + 1).join('\n');
  // 先切后剥：切片可能从块注释中间开始（见 `stripComments` 的整行规则说明）——
  // 那一条 `^\s*(\/\/|\*)` 正是为这种切片兜底的，别把它"优化"掉。
  return collectEngineIdsFromText(stripComments(body));
}

/** 剥掉行注释与块注释 —— 注释里解释「为什么这个引擎缺席」时一定会提到引擎名，
 *  不剥会把豁免判成「已登记」（实测 WAIVER_STALE 假阳性）。
 *
 *  **三类都要剥**（第三类是实测漏网）：
 *    ① 整行 `//`；② `/* … *\/` 块；③ **行尾注释** `code(); // 引擎名…`
 *     —— 只剥前两类时，`renderer/src/effort.ts` 的
 *     `return undefined; // antigravity 等：无档位面，不下发` 会让 agy 的豁免被判成
 *     「源码里提到了它」（`fallback.defaultEffortsFor · antigravity` 实测）。
 *  行尾注释的 `//` 要求**前导空白**，顺带避开 `https://`（其 `//` 前是 `:`）；
 *  转义形态 `\/\/`（正则字面量里）也自然不命中。这是启发式，不解析字符串字面量 ——
 *  已知残留局限：字符串内含 ` // ` 时其后文本会被截掉。
 *  ⚠ 第 ① 条（`^\s*(\/\/|\*)` 整行）**还承担一个窗口专用职责**：`regex-window` 探针
 *  的切片可能**从块注释中间开始**（锚点常在函数上方的文档注释之后，向前罩 8 行正好落进
 *  注释体），此时切片里没有 `/*`，块注释规则无从生效 —— 全靠这条把注释续行抹掉。
 *  实测（2026-10）：去掉它会让注释正文 `· claude / omp 走 --append-system-prompt`
 *  被当源码读，`omp` / `claude` 两个合法 `waived` 格被判 WAIVER_STALE 假阳性。 */
export function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/[ \t]\/\/[^\n]*/g, '')
    .split('\n')
    .filter((l) => !/^\s*(\/\/|\*)/.test(l))
    .join('\n');
}

/** 从任意文本片段里收引擎 id。四条口径：
 *  ① 引号字面量 `'omp'`；
 *  ② 键 / 三元 `omp:` / `omp?`；
 *  ③ 比较 `=== 'omp'`；
 *  ④ **`is<Engine>` 派生布尔标志**：分派链常写成 `if (isOmp) … else if (isOpencode) …`，
 *     只认引号会整链漏判（实测）。
 *
 *  ⚠ 第 ④ 条**必须带前导约束**，不能写成裸 `${id}\b`（对抗评审实测的假阳性）：
 *  裸式下 `renderComp(body)` 会被判成「omp 在场」（`Comp` 后缀命中 `omp\b`，带 `i` 标志），
 *  于是窗口探针里只要有任何无关的按引擎条件渲染，**把目标分派整段删掉门禁也照样绿**。
 *  现收紧为「前一个字符是非标识符字符，或恰好是 `is` 前缀」——`isOmp` ✓、
 *  `{engine === 'omp' && …}` ✓、`engines.omp` ✓，而 `renderComp` / `Comp` 不再命中。
 *
 *  ⚠ 第 ④ 条还要带**后缀 `(?!-)`**：引擎 id 之间可能出现前缀包含关系
 *  （历史实例：`'omp'` ⊂ `'omp-rpc'`；当前引擎集已无连字符 id，但机制保留 ——
 *  将来再出现 `x` ⊂ `x-y` 时仍必须成立）。没有它时，源码里 `engine === 'omp-rpc'`
 *  会被**同时**判成「omp 在场」与「omp-rpc 在场」—— 于是 (a) 短 id 的合法
 *  `waived` 格被判 `WAIVER_STALE` 假阳性，且 (b)「只提 omp 不提 omp-rpc」与
 *  「两个都提」在探针眼里无法区分。引擎 id 允许 `-`，故后缀继续符一律排除。
 *
 *  `engines` 默认取 `PARITY_ENGINES`；测试可注入合成引擎集，让前缀对
 *  （`['omp', 'omp-rpc']`）的回归不随引擎移除而失效。 */
export function collectEngineIdsFromText(text: string, engines: readonly string[] = PARITY_ENGINES): string[] {
  const found: string[] = [];
  for (const id of engines) {
    const hit =
      new RegExp(`['"\`]${id}['"\`]`).test(text) ||
      new RegExp(`\\b${id}\\s*[:?]`).test(text) ||
      new RegExp(`(===?|!==?)\\s*['"\`]${id}['"\`]`).test(text) ||
      new RegExp(`(?:^|[^A-Za-z0-9_$]|is)${id}\\b(?!-)`, 'i').test(text);
    if (hit) found.push(id);
  }
  return found;
}

// ---------------------------------------------------------------- 观测

export function extractFunctionBodyIds(src: string, anchor: string): string[] | undefined {
  const at = src.indexOf(anchor);
  if (at < 0) return undefined;
  const open = src.indexOf('{', at);
  const close = matchBracket(src, open);
  if (open < 0 || close < 0) return undefined;
  return collectEngineIdsFromText(stripComments(src.slice(open + 1, close)));
}

export interface Observation {
  ids: Set<string>;
  /** 粗探针（`file-presence`）：只报告不失败。 */
  weak: boolean;
}

export type Observed = Observation | { error: string };

function normalizeDeclaredValue(raw: string): string {
  const s = stripComments(raw).trim();
  if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) {
    return `'${s.slice(1, -1)}'`;
  }
  return s;
}

function extractFieldRhs(body: string, colonIdx: number): string {
  let depth = 0;
  let quote: string | undefined;
  let end = body.length;
  for (let i = colonIdx + 1; i < body.length; i++) {
    const ch = body[i]!;
    const next = body[i + 1];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '/' && next === '/') {
      const nl = body.indexOf('\n', i + 2);
      if (nl < 0) break;
      i = nl;
      continue;
    }
    if (ch === '/' && next === '*') {
      const closeComment = body.indexOf('*/', i + 2);
      if (closeComment < 0) break;
      i = closeComment + 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{' || ch === '[' || ch === '(') depth++;
    else if (ch === '}' || ch === ']' || ch === ')') depth--;
    else if (depth === 0 && ch === ',') {
      end = i;
      break;
    }
  }
  return stripComments(body.slice(colonIdx + 1, end)).trim();
}

function matchDeclaredRhs(rhs: string, equals?: string): boolean {
  if (/^undefined\b/.test(rhs)) return false;
  if (equals === undefined) return true;
  return normalizeDeclaredValue(rhs) === normalizeDeclaredValue(equals);
}

/** 解析单个声明文件（manifest / plugin）对象字面量顶层是否显式声明了非 `undefined`（且可选等于 `equals`）的 `<field>`。 */
export function hasObjectDeclaredField(
  src: string,
  bindingPattern: RegExp,
  field: string,
  equals?: string,
): boolean {
  let match: RegExpExecArray | null;
  let open = -1;
  while ((match = bindingPattern.exec(src))) {
    if (inCommentLine(src, match.index)) continue;
    const candidate = firstLiteralOpen(src, match.index + match[0].length);
    if (candidate >= 0 && src[candidate] === '{') {
      open = candidate;
      break;
    }
  }
  if (open < 0) return false;
  const close = matchBracket(src, open);
  if (close < 0) return false;
  const body = src.slice(open + 1, close);

  let depth = 0;
  let quote: string | undefined;
  let expectKey = true;

  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    const next = body[i + 1];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '/' && next === '/') {
      const nl = body.indexOf('\n', i + 2);
      if (nl < 0) break;
      i = nl;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = body.indexOf('*/', i + 2);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      if (depth === 0 && expectKey) {
        const start = i + 1;
        i++;
        while (i < body.length && (body[i] !== ch || body[i - 1] === '\\')) i++;
        const keyName = body.slice(start, i);
        let j = i + 1;
        while (j < body.length && /\s/.test(body[j]!)) j++;
        if (body[j] === ':') {
          if (keyName === field) {
            return matchDeclaredRhs(extractFieldRhs(body, j), equals);
          }
          expectKey = false;
        }
        continue;
      }
      quote = ch;
      continue;
    }
    if (ch === '{' || ch === '[' || ch === '(') { depth++; expectKey = false; continue; }
    if (ch === '}' || ch === ']' || ch === ')') { depth--; continue; }
    if (depth === 0) {
      if (ch === ',') {
        expectKey = true;
        continue;
      }
      if (expectKey && /[A-Za-z_$]/.test(ch)) {
        let j = i + 1;
        while (j < body.length && /[\w$]/.test(body[j]!)) j++;
        const keyName = body.slice(i, j);
        let k = j;
        while (k < body.length && /\s/.test(body[k]!)) k++;
        if (body[k] === ':') {
          if (keyName === field) {
            return matchDeclaredRhs(extractFieldRhs(body, k), equals);
          }
          expectKey = false;
          i = k;
          continue;
        }
        i = j - 1;
      }
    }
  }
  return false;
}

/** 解析单个 `<id>.manifest.ts` 内 `*_MANIFEST` 对象字面量顶层是否显式声明了 `<field>`。 */
export function hasManifestDeclaredField(src: string, field: string, equals?: string): boolean {
  return hasObjectDeclaredField(src, /\b(?:const|let|var)\s+[A-Z0-9_]+_MANIFEST\b/g, field, equals);
}

/** 解析单个 `<id>.plugin.ts` 内 `*_PLUGIN` 对象字面量顶层是否显式声明了 `<field>`。 */
export function hasPluginDeclaredField(src: string, field: string, equals?: string): boolean {
  return hasObjectDeclaredField(src, /\b(?:const|let|var)\s+[A-Z0-9_]+_PLUGIN\b/g, field, equals);
}

function observeObjectRegistryField(opts: {
  indexPath: string;
  registryBinding: string;
  fileForId: (id: string) => string;
  bindingPatternForCheck: () => RegExp;
  field: string;
  equals?: string;
}): Observed {
  const indexSrc = readSource(opts.indexPath);
  if (indexSrc === undefined) return { error: `PROBE_FILE_MISSING ${opts.indexPath}` };
  const registeredEngines = extractObjectKeys(indexSrc, opts.registryBinding);
  if (registeredEngines === undefined) {
    return { error: `PROBE_NOT_FOUND binding-object "${opts.registryBinding}" in ${opts.indexPath}` };
  }
  const ids = new Set<string>();
  for (const id of registeredEngines) {
    const fileSrc = readSource(opts.fileForId(id));
    if (fileSrc !== undefined && hasObjectDeclaredField(fileSrc, opts.bindingPatternForCheck(), opts.field, opts.equals)) {
      ids.add(id);
    }
  }
  return { ids, weak: false };
}

/** 按探针抽取实际「该面提到了哪些引擎」。 */
export function observe(probe: Probe): Observed {
  if (probe.kind === 'manifest-field') {
    return observeObjectRegistryField({
      indexPath: 'src/shared/engines/index.ts',
      registryBinding: 'ENGINE_MANIFESTS',
      fileForId: (id) => `src/shared/engines/${id}.manifest.ts`,
      bindingPatternForCheck: () => /\b(?:const|let|var)\s+[A-Z0-9_]+_MANIFEST\b/g,
      field: probe.field,
      equals: probe.equals,
    });
  }
  if (probe.kind === 'plugin-field') {
    return observeObjectRegistryField({
      indexPath: 'src/main/engine/plugins/index.ts',
      registryBinding: 'ENGINE_PLUGINS',
      fileForId: (id) => `src/main/engine/plugins/${id}.plugin.ts`,
      bindingPatternForCheck: () => /\b(?:const|let|var)\s+[A-Z0-9_]+_PLUGIN\b/g,
      field: probe.field,
      equals: probe.equals,
    });
  }
  if (probe.kind === 'multi') {
    const ids = new Set<string>();
    let weak = false;
    for (const item of probe.probes) {
      const observed = observe(item);
      if ('error' in observed) return observed;
      for (const id of observed.ids) ids.add(id);
      weak ||= observed.weak;
    }
    if (probe.strictEngines) {
      const observations = probe.probes.map((item) => observe(item));
      for (const observed of observations) {
        if ('error' in observed) return observed;
      }
      for (const id of probe.strictEngines) {
        if (!observations.every((observed) => observed.ids.has(id))) ids.delete(id);
      }
    }
    return { ids, weak };
  }
  const src = readSource(probe.file);
  if (src === undefined) return { error: `PROBE_FILE_MISSING ${probe.file}` };
  let ids: string[] | undefined;
  let weak = false;
  switch (probe.kind) {
    case 'binding-object':
      ids = extractObjectKeys(src, probe.binding);
      break;
    case 'binding-array':
      ids = extractArrayItems(src, probe.binding);
      break;
    case 'switch-cases':
      ids = extractSwitchCases(src, probe.anchor);
      break;
    case 'function-body':
      ids = extractFunctionBodyIds(src, probe.anchor);
      break;
    case 'regex-window':
      ids = extractWindowIds(src, probe.anchor, probe.window);
      break;
    case 'file-presence': {
      weak = true;
      const at = src.indexOf(probe.pattern);
      ids = at < 0 ? [] : collectEngineIdsFromText(src);
      break;
    }
  }
  if (ids === undefined) {
    const anchor = 'binding' in probe ? probe.binding : 'anchor' in probe ? probe.anchor : probe.pattern;
    return { error: `PROBE_NOT_FOUND ${probe.kind} "${anchor}" in ${probe.file}` };
  }
  return { ids: new Set(ids), weak };
}

// ---------------------------------------------------------------- 规则

export interface Violation {
  face: string;
  engine: string;
  code: string;
  detail: string;
}

/** 占位语。**必须带词边界** —— 早期写成 `/n\/?a/i` 时把 `agent.<name>.model`
 *  里的 "na" 判成了占位语（实测误伤一条合法理由）。 */
const PLACEHOLDER_RE = /\b(TODO|FIXME|TBD|待定|暂不|待补|N\/A|NA)\b/i;

/** 豁免理由必须够具体（≥16 字）且不是占位语。 */
export function weakReason(reason: string): boolean {
  return reason.trim().length < 16 || PLACEHOLDER_RE.test(reason);
}

/** 收集全部违例（供测试断言与报告器打印）。
 *  `opts` 仅用于自检注入合成样本；生产调用一律用缺省（读真实矩阵）。 */
export function collectViolations(opts?: {
  faces?: readonly Face[];
  matrix?: Record<string, Record<string, Cell>>;
  engines?: readonly EngineId[];
}): Violation[] {
  const faces = opts?.faces ?? ENGINE_PARITY_FACES;
  const matrix = opts?.matrix ?? (ENGINE_PARITY as Record<string, Record<string, Cell>>);
  const engines = opts?.engines ?? PARITY_ENGINES;
  const v: Violation[] = [];
  const faceIds = faces.map((f) => f.id);
  const matrixIds = Object.keys(matrix);

  // G0 矩阵自身完整性：faces 键集与矩阵键集双向相等
  for (const id of faceIds) {
    if (!matrixIds.includes(id)) v.push({ face: id, engine: '-', code: 'MATRIX_FACE_MISSING', detail: '矩阵缺少该面' });
  }
  for (const id of matrixIds) {
    if (!faceIds.includes(id)) v.push({ face: id, engine: '-', code: 'MATRIX_FACE_EXTRA', detail: '矩阵有该面但 FACES 里没有' });
  }

  for (const face of faces) {
    const row = matrix[face.id];
    if (!row) continue;
    // G0 每行的引擎键集必须等于 EngineId 全集
    for (const e of engines) {
      if (!(e in row)) v.push({ face: face.id, engine: e, code: 'MATRIX_ENGINE_MISSING', detail: '该引擎在此面没有格子' });
    }
    for (const key of Object.keys(row)) {
      if (!engines.includes(key as EngineId)) {
        v.push({ face: face.id, engine: key, code: 'MATRIX_ENGINE_EXTRA', detail: '格子对应的引擎不在 EngineId 里' });
      }
    }

    // G1 豁免/借款格子质量
    for (const e of engines) {
      const cell: Cell | undefined = row[e];
      if (!cell) continue;
      if (cell.kind === 'waived' && weakReason(cell.reason)) {
        v.push({ face: face.id, engine: e, code: 'WEAK_REASON', detail: `豁免理由过弱或含占位语：「${cell.reason}」` });
      }
      if (cell.kind === 'legacy' && cell.fixTask.trim().length < 8) {
        v.push({ face: face.id, engine: e, code: 'WEAK_FIXTASK', detail: 'legacy 必须写清待办' });
      }
    }

    // G2 逐格核对
    const obs = observe(face.probe);
    if ('error' in obs) {
      v.push({ face: face.id, engine: '-', code: 'PROBE_ERROR', detail: obs.error });
      continue;
    }
    for (const e of engines) {
      const cell: Cell | undefined = row[e];
      if (!cell) continue;
      const present = obs.ids.has(e);
      if (cell.kind === 'registered' && !present) {
        v.push({ face: face.id, engine: e, code: obs.weak ? 'WEAK_PROBE_MISS' : 'FACE_UNREGISTERED', detail: face.consequence });
      }
      if (cell.kind === 'legacy') {
        // 「legacy 新引擎禁用」此前只有文档、没有机制：新引擎把 30 面**全部填 legacy**
        // 就能零硬违例合入（fixTask 写满 8 字即过 G1）。这里把它机制化 ——
        // 不在基线名单里的引擎出现 legacy 格 = 硬违例（存量 7 家仍然只警告）。
        // ⚠ 基线名单是**冻结快照**：新引擎（含 `'omp'`）**不许**加进去，
        // 否则本机制对它当场失效（名单本身是手写常量，见 matrix 的同名告示）。
        v.push({
          face: face.id,
          engine: e,
          code: LEGACY_BASELINE_ENGINES.includes(e) ? 'LEGACY_DEBT' : 'LEGACY_NOT_FOR_NEW_ENGINE',
          detail: LEGACY_BASELINE_ENGINES.includes(e)
            ? `存量借款（另开任务）：${cell.fixTask}`
            : `**新引擎不许登记 legacy 借款**：这一面要么接上、要么写 waived + 机制级理由（${cell.fixTask}）`,
        });
      }
      if (cell.kind === 'waived' && present) {
        v.push({ face: face.id, engine: e, code: 'WAIVER_STALE', detail: `已登记豁免但源码里提到了它（接了就把格子翻成 registered）：${cell.reason}` });
      }
    }
  }
  return v;
}

/** 人读报告（门禁失败时打印）。 */
export function formatViolations(v: Violation[]): string {
  if (v.length === 0) return '';
  const byCode = new Map<string, Violation[]>();
  for (const x of v) {
    const list = byCode.get(x.code) ?? [];
    list.push(x);
    byCode.set(x.code, list);
  }
  const order = ['MATRIX_FACE_MISSING', 'MATRIX_FACE_EXTRA', 'MATRIX_ENGINE_MISSING', 'MATRIX_ENGINE_EXTRA', 'PROBE_ERROR', 'FACE_UNREGISTERED', 'WAIVER_STALE', 'WEAK_REASON', 'WEAK_FIXTASK', 'LEGACY_DEBT', 'WEAK_PROBE_MISS'];
  const out: string[] = [`engine-parity: ${v.length} 项违例`];
  for (const code of order) {
    const list = byCode.get(code);
    if (!list?.length) continue;
    out.push(`\n【${code}】${list.length} 项`);
    for (const x of list) out.push(`  ✗ ${x.face} · ${x.engine}\n      ${x.detail}`);
  }
  for (const [code, list] of byCode) {
    if (order.includes(code)) continue;
    out.push(`\n【${code}】${list.length} 项`);
    for (const x of list) out.push(`  ✗ ${x.face} · ${x.engine}  ${x.detail}`);
  }
  return out.join('\n');
}

export interface GuardReport {
  /** 硬违例（会让门禁失败）。 */
  violations: Violation[];
  /** 弱提示（粗探针面 / 存量借款），只打印不失败。 */
  warnings: Violation[];
}

/** 结构化报告：硬违例与弱提示分开，便于「精确探针失败、粗探针只报告」。 */
export function collectReport(opts?: {
  faces?: readonly Face[];
  matrix?: Record<string, Record<string, Cell>>;
  engines?: readonly EngineId[];
}): GuardReport {
  const violations: Violation[] = [];
  const warnings: Violation[] = [];
  const all = [...collectViolations(opts), ...collectDenyViolations()];
  // 端内「窗口/阈值接线」核对只在读**真实仓库**时跑：注入合成样本的自检（G0/G1/G2、
  // legacy 机制）不该被真实文件的违例污染。
  if (!opts) {
    all.push(...collectRenderWindowViolations());
    // 能力面规则（Phase 3）：锚点存在性 / 声明↔源码 / 消费点 / 静默 stub / legacy 棘轮。
    // 同样只在真实仓库跑（自检由 engineCapability.rules 的合成样本覆盖）。
    all.push(...collectCapabilityRules());
  }
  for (const v of all) {
    // 粗探针的「未命中」不足以定性（大文件里引擎名可能因无关理由缺席），
    // 归入弱提示；legacy 是已登记的存量借款，同样只提示。
    if (v.code === 'WEAK_PROBE_MISS' || v.code === 'LEGACY_DEBT') warnings.push(v);
    // 已登记的「无消费点」位（`fork`：该能力对所有引擎恒可用，UI 无需按位门控）
    // 归弱提示；**未登记**的死字段仍是硬违例（新增位没人用会立刻红）。
    else if (v.code === 'CAPABILITY_CONSUMED_WAIVED') warnings.push(v);
    // `LEGACY_NOT_FOR_NEW_ENGINE` **刻意不进弱提示** —— 它就是要当硬违例。
    else violations.push(v);
  }
  return { violations, warnings };
}

/**
 * 重复实现 denylist：共享件已覆盖的能力，适配器里不许再写第二遍。
 *
 * 动机：`shellCommand` 提取了但 claude 漏接 → 整类坑在它身上复发；虚拟路径正则
 * 曾有 4 份内联拷贝（适配器 1 份 + SessionManager / changeTracker / 渲染层各 1 份）。
 * 提取物**必须被接入才生效**，本规则就是「保证它被接入」的那把锁。
 *
 * 只列**可机械识别**的形态；模糊的（如「有没有自己做卡片内容组装」）不列入，
 * 避免规则本身产生误报。
 */
export interface DenyRule {
  id: string;
  /** 只扫这些目录（相对仓库根）。 */
  roots: readonly string[];
  /** 该形态的**允许存在地**：共享件自身；**冻结引擎的存量副本**也登记在这里
   *  （`AGENTS.md:61-66` 冻结令 → 不得迁移，理由写在规则注释里）。 */
  allowedFiles: readonly string[];
  pattern: RegExp;
  /** 命中后告诉人该改用哪个共享件。 */
  useInstead: string;
}

export const DENY_RULES: readonly DenyRule[] = [
  {
    id: 'deny.virtual-uri-regex',
    roots: ['src/main/engine', 'src/renderer/src', 'mobile/src'],
    allowedFiles: ['src/shared/virtualPath.ts'],
    // 源文本里形如 `^[a-z][a-z0-9+.-]*:\/\/` 的虚拟命名空间正则。只匹配这段
    // 独特的字符类前缀（不试图连转义一起匹配，免得正则本身变成易碎品）。
    pattern: /\[a-z\]\[a-z0-9\+\.\-\]\*/,
    useInstead: 'import { VIRTUAL_URI_RE, filterLocations } from "../toolCard"（全仓唯一真源）',
  },
  {
    id: 'deny.chars-per-token-estimate',
    roots: ['src/main/engine', 'src/renderer/src', 'mobile/src'],
    allowedFiles: ['src/main/engine/ir/usageKernel.ts'],
    // 粗粒度 token 估算的算式本身（`Math.round(chars / 1.7)`）。曾有三份拷贝，
    // 其中 omp 的 usage_update 兜底分支漏标 `approx` → 估算值被当真实数据入账。
    // 取整族全收（round/floor/ceil）—— 对抗评审实测只拦 round 会漏掉变体写法。
    pattern: /Math\.(?:round|floor|ceil)\([^)]*\/\s*1\.7/,
    useInstead: 'import { estimateTokens, approxUsage } from "../turnUsage"（估算行必带 approx）',
  },
  {
    id: 'deny.cached-over-input-sniff',
    roots: ['src/main/engine', 'src/renderer/src', 'mobile/src', 'src/shared'],
    allowedFiles: ['src/main/engine/ir/usageKernel.ts', 'src/shared/usageSummary.ts'],
    // `cached > input → input += cached` 的端点语义嗅探。只有 codex 写过，其余
    // 五家直接透传 → 同一回合在消息行与检查点行口径不一致。现由 `turnUsage`
    // 无条件幂等归一，出口消费方不再各写一遍。
    // 右侧收成员访问形（`this.cachedInputTokens > this.inputTokens`）——**实测这是最
    // 自然的写法**，旧模式只认裸局部变量（`cached > input`），恰好漏掉真形态。
    pattern: /\bcache[A-Za-z]*\s*>\s*(?:\w+\.)?\w*[Ii]nput/,
    useInstead: 'import { normalizeBreakdown, bucketsToBreakdown } from "../turnUsage"（无条件幂等归一）',
  },
  {
    id: 'deny.local-usage-arithmetic',
    roots: ['src/main/engine'],
    allowedFiles: ['src/main/engine/ir/usageKernel.ts'],
    // 共享算术的**同名字面重写**：拷一份 `diffBreakdown` / `normalizeBreakdown` /
    // `usageFromBreakdown` 进适配器是最常见的退化方式（codex 就曾自持一份）。
    // 三种**定义**形态都收：`function X(` / `const X =` / 类方法简写 `\n  X(a) {`。
    // 刻意**不**匹配裸调用 `X(` —— 适配器合法调用共享件正是本规则要鼓励的
    //（方法简写那条必须带**函数体花括号**，否则「行首的合法调用」会被误判）。
    pattern:
      /(?:\bfunction\s+(diffBreakdown|normalizeBreakdown|usageFromBreakdown|snapshotFromBreakdown)\b|\b(?:const|let|var)\s+(diffBreakdown|normalizeBreakdown|usageFromBreakdown|snapshotFromBreakdown)\s*[=(]|\n[ \t]*(diffBreakdown|normalizeBreakdown|usageFromBreakdown|snapshotFromBreakdown)\s*\([^)]*\)\s*\{)/,
    useInstead: 'import { … } from "../turnUsage"（差值 / 归一 / 结算行 / 快照的唯一实现）',
  },
  {
    id: 'deny.hand-rolled-background-ledger',
    roots: ['src/main/engine'],
    allowedFiles: ['src/main/engine/backgroundLedger.ts'],
    // 被提取掉的**裸计数 / 定时器 / 去重集**复活：这些字段名曾经是 claude / codex /
    // KAP / opencode 各自的账本本体，是「只增不减 → 死锁」「下溢/重复减记」
    // 「清账不发事件」三类事故的宿主。账本必须经共享件的动词，字段不许回来。
    //
    // 刻意**不含** `bgSniffedToolUses` / `bgTaskToolUses`：claude 保留这两张表做
    // **卡级分类**（「本 tool_use 由嗅探认定为后台」→ 收卡路径分流），生命周期与
    // 计数不同（任务已终态出位而卡还没收），是账本之外的合法状态。
    // omp 也不在命中面：它是 `get bgAlive()` 派生 + `bgAliveAnon` 匿名子账，
    // `\b` 边界保证不被误伤；它按设计保留自持台账，见 §③.3。
    pattern: /\bprivate\s+(?:readonly\s+)?(?:bgAlive|pendingCont|pendingTimer|bgCountedAgents|bgSniffedCalls)\b/,
    useInstead: 'import { BackgroundLedger } from "../backgroundLedger"（计数/key 去重/广播快照的唯一实现）',
  },
  {
    id: 'deny.local-background-status-emitter',
    roots: ['src/main/engine'],
    allowedFiles: ['src/main/engine/backgroundLedger.ts'],
    // 每适配器各写一份 `emitBackgroundStatus(change, title)` helper 是清账漏发快照
    // （渲染层徽章永久滞留）的温床 —— 快照出口收在 `BackgroundLedger` 构造参数里，
    // 适配器只传一个 `emit` 转发。
    pattern: /\bprivate\s+emitBackgroundStatus\b/,
    useInstead: '构造 BackgroundLedger 时传 emit 出口（每条动词必发快照）',
  },
  {
    id: 'deny.local-transcript-index-bookkeeping',
    roots: ['src/main/engine'],
    allowedFiles: ['src/main/engine/subagentStream.ts'],
    // 子代理转录的**下标式记账**复活。`openIdx`/`openKind` 是「续写同一条目」的
    // 游标，`toolAt` 是「环形窗口 splice 后回填工具条目」的平移量 —— 两家曾写过
    // **一字不差的**同款平移循环。共享件的 `patchTool` 按 `toolCallId` 查找，
    // 调用方拿不到下标，这类 off-by-window 的错**在类型上写不出来**。
    pattern: /\b(openIdx|openKind|toolAt)\b/,
    useInstead: 'import { SubagentStream } from "../subagentStream"（续写游标与按 id 修补都在内部）',
  },
  {
    id: 'deny.local-transcript-coalescer',
    roots: ['src/main/engine'],
    allowedFiles: ['src/main/engine/subagentStream.ts'],
    // 适配器自建转录尾沿节流器 = 把「尾条快照过期 / 结构事件时序 / 进度行被冲空」
    // 三个坑重新交回给调用方。节流窗口与现场读条目的语义都在共享件里。
    pattern: /\bcreateTailCoalescer\b/,
    useInstead: 'import { SubagentStream } from "../subagentStream"（节流 + 现场读尾条）',
  },
  {
    id: 'deny.hand-rolled-version-probe',
    roots: ['src/main/engine'],
    allowedFiles: ['src/main/engine/cliVersionProbe.ts'],
    // 手写版本探测状态机复活：`PROBE_FAIL_TTL` / `cachedVersion` / `probeVersion(Async)`
    // 这组标识符就是「成功缓存一次 + 失败 TTL + 同步异步两版」的骨架。五家各一份时
    // 缝里长出了两类真实缺陷：入参（CLI 路径）变了不作废缓存（omp/opencode 漏，
    // 改了路径版本读数不动）；异步去重不带输入键（claude/omp/opencode 会把 A 的版本
    // 回给并发问 B 的调用方，dsh 干脆不去重）。
    // 命中面刻意**只取状态机的状态变量**（`PROBE_FAIL_TTL` / `cachedVersion` /
    // `probedEntry|probedKey`）——迁移后的薄包装仍叫 `probeVersion(Async)`，
    // 把函数名也算进来会把**合法接线**判成违例（本规则的第一次自检就是这么炸的）。
    // 手写一份探测必然带这组缓存状态，绕不开。
    // **刻意不收 `failedAt`**：它是个通用名（重试计时之类都可能用），留着会误伤
    // 无关代码（Opus 复核指出的误报方向）；历史五份手写实现都带 `cachedVersion`，
    // 靠它已足够识别。
    pattern: /(?:\bPROBE_FAIL_TTL\b|\b(?:const|let|var)\s+(?:cachedVersion|probedEntry|probedKey)\b)/,
    useInstead: 'import { createCliVersionProbe } from "../cliVersionProbe"（缓存 / 失败 TTL / 入参作废 / 同键去重的唯一实现）',
  },
  {
    id: 'deny.local-transcript-caps',
    // roots 含 `src/shared` 不是多余：唯一允许的声明地就在那里（`allowedFiles`），
    // 把 shared 纳入扫描面这条豁免才**不是死配置**（Opus 复核指出：只扫 engine 时
    // `allowedFiles` 永远匹配不到，成了误导性摆设）。两端渲染层同理纳入 ——
    // 转录上限只该有 shared 一份，端内再声明一次就是「改一处漏一处」。
    roots: ['src/main/engine', 'src/shared', 'src/renderer/src', 'mobile/src'],
    allowedFiles: ['src/shared/subagentTranscript.ts'],
    // 转录条目上限的**同值重声明**：claude / codex / KAP / opencode 四家都写过
    // `SUBAGENT_TRANSCRIPT_ARG_MAX = 2000` + `_OUTPUT_MAX = 4000`，值**完全相同**
    // 却各存一份（共享件里那句「口径互不相同」是错的）——改一处漏三处的经典温床。
    // 只认**定义**形态（`= 数字`），引用不受影响。
    //
    // 2026-09-23：这两个上限连同正文上限（8KB）与手机下行刀口已按用户要求**整体删除**
    // （「把数据层的截断机制去掉，根本就不需要这个截断」）—— 规则**刻意保留并保留原名**：
    // 它现在的职责从「去重」变成**禁止复活**：任何地方（含曾经的声明地）再声明这三个
    // 同名上限都会被拦下。规则本体的自检夹具（`engineParity.test.ts` 的
    // `deny-bad.ts`/`deny-good.ts`）同步钉住「定义即违例、引用不违例」两条语义。
    pattern: /\b(?:SUBAGENT_TRANSCRIPT_ARG_MAX|SUBAGENT_TRANSCRIPT_OUTPUT_MAX|SUBAGENT_TRANSCRIPT_TEXT_MAX)\s*=/,
    useInstead: '数据层**不得**再引入转录/工具正文上限（2026-09-23 用户要求整体去截断，那三个常量已删除）；需要收缩显示请走**渲染层折叠/滚动**（`truncateMiddle` 仅供显示层单行场景，且**不得**用于 IR 正文、任务书、子代理结果）',
  },
  {
    id: 'deny.local-transcript-window',
    // 上一半（transcript-caps）管「数据层不许截断」，这一半管「显示层口径只有一份」：
    // 去截断后收缩全在渲染层（尾部窗口 + 超长正文折叠），这两个数是**双端**口径 ——
    // 桌面曾写 `TRANSCRIPT_ITEM_WINDOW = 120` / `TRANSCRIPT_LONG_BODY_CHARS = 4000`，
    // 手机另写 `TAIL_WINDOW_STEP = 120`，正是「改一处漏一处」的温床（对抗审核实测：
    // 移动端当时连长正文折叠都整个没有）。真源只有 `src/shared/subagentTranscript.ts`
    // 一份；端内**同值别名**（`X = SUBAGENT_TRANSCRIPT_WINDOW;`）合法 —— 故只认
    // 「名字 = 数字字面量」这一种定义形态。
    roots: ['src/main/engine', 'src/shared', 'src/renderer/src', 'mobile/src'],
    allowedFiles: ['src/shared/subagentTranscript.ts'],
    pattern: /\b(?:SUBAGENT_TRANSCRIPT_WINDOW|SUBAGENT_LONG_BODY_CHARS|TRANSCRIPT_ITEM_WINDOW|TRANSCRIPT_LONG_BODY_CHARS|TRANSCRIPT_WINDOW_STEP|TAIL_WINDOW_STEP)\s*=\s*\d/,
    useInstead: "import { SUBAGENT_TRANSCRIPT_WINDOW, SUBAGENT_LONG_BODY_CHARS, isLongSubagentBody } from '@shared/subagentTranscript'（双端唯一真源；端内可留同值别名，但数字不许再写一遍）",
  },
  // ---- 契约 200 的 4 个共享件缺口（G5 / spec §3.4 W4.4）----
  // `toolCard` / `shellCommand` / `turnWatchdog` / `subagentTranscript` 都已提取，
  // 但 denylist 此前只覆盖别的共享件：适配器再写一份时没有任何门禁会红，而契约 200
  // 明文说「共享件能力严禁在适配器再写第二遍（denylist 会拦）」。以下 4 条只拦
  // **定义形**，放行 `import` / `new` / 调用（与既有 11 条同口径）。
  {
    id: 'deny.local-build-tool-card',
    roots: ['src/main/engine'],
    allowedFiles: ['src/main/engine/toolCard.ts'],
    pattern:
      /(?:^|\n)\s*(?:export\s+)?(?:async\s+)?function\s+buildToolCard\s*\(|(?:^|\n)\s*(?:export\s+)?const\s+buildToolCard\s*[:=]|(?:^|\n)\s*(?:async\s+)?buildToolCard\s*\([^)]*\)\s*\{/,
    useInstead: 'import { buildToolCard } from "../toolCard"',
  },
  {
    id: 'deny.local-shell-command-title',
    // `src/shared` 不在 roots 里，但共享件就是唯一允许的定义地；把 shared 纳入
    // allowedFiles 是为了让「允许存在地」这条声明可读（与 transcript 两条同形态）。
    roots: ['src/main/engine', 'src/renderer/src', 'mobile/src'],
    allowedFiles: ['src/shared/shellCommand.ts'],
    pattern:
      /(?:^|\n)\s*(?:export\s+)?(?:async\s+)?function\s+shellCommandTitle\s*\(|(?:^|\n)\s*(?:export\s+)?const\s+shellCommandTitle\s*[:=]|(?:^|\n)\s*(?:async\s+)?shellCommandTitle\s*\([^)]*\)\s*\{/,
    useInstead: 'import { shellCommandTitle } from "@shared/shellCommand"',
  },
  {
    id: 'deny.local-turn-watchdog',
    roots: ['src/main/engine'],
    allowedFiles: ['src/main/engine/turnWatchdog.ts'],
    pattern:
      /(?:^|\n)\s*(?:export\s+)?class\s+TurnWatchdog\b|(?:^|\n)\s*(?:export\s+)?(?:function|const)\s+TurnWatchdog\b/,
    useInstead: 'import { TurnWatchdog } from "../turnWatchdog"',
  },
  {
    id: 'deny.local-capture-task-prompt',
    roots: ['src/main/engine'],
    allowedFiles: ['src/shared/subagentTranscript.ts'],
    pattern:
      /(?:^|\n)\s*(?:export\s+)?(?:async\s+)?function\s+captureTaskPrompt\s*\(|(?:^|\n)\s*(?:export\s+)?const\s+captureTaskPrompt\s*[:=]|(?:^|\n)\s*(?:async\s+)?captureTaskPrompt\s*\([^)]*\)\s*\{/,
    useInstead: 'import { captureTaskPrompt } from "@shared/subagentTranscript"',
  },
  // ---- W4a 的防回归：codec 本地复活（spec §3.4 W4.6 能红变异①）----
  // 5 个 codec 的 `answeredLabel` / `toolResultBody` 已收口到 `nativeShared`；
  // 这两条保证「再加回一份本地 `function …`」时 `engineParity` 直接红，而不是只有
  // `check-reuse --dupes` 的报告（那不是硬门禁）。
  {
    id: 'deny.local-answered-label',
    roots: ['src/main/engine'],
    allowedFiles: ['src/main/engine/codec/nativeShared.ts'],
    pattern: /(?:^|\n)\s*function\s+answeredLabel\s*\(/,
    useInstead: 'import { answeredLabel } from "./nativeShared"',
  },
  {
    id: 'deny.local-tool-result-body',
    roots: ['src/main/engine'],
    allowedFiles: ['src/main/engine/codec/nativeShared.ts'],
    pattern: /(?:^|\n)\s*function\s+toolResultBody\s*\(/,
    useInstead: 'import { toolResultBody } from "./nativeShared"',
  },
];

/** 递归列出 root 下的 .ts/.tsx（相对仓库根的 posix 路径）。 */
export function listTsFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (rel: string): void => {
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(join(ROOT, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const child = `${rel}/${e.name}`;
      if (e.isDirectory()) {
        if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
        walk(child);
      } else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) {
        out.push(child);
      }
    }
  };
  walk(root);
  return out;
}

/** 扫描 denylist（返回硬违例）。 */
export function collectDenyViolations(listFiles: (root: string) => string[] = listTsFiles): Violation[] {
  const out: Violation[] = [];
  for (const rule of DENY_RULES) {
    for (const root of rule.roots) {
      for (const rel of listFiles(root)) {
        if (rule.allowedFiles.includes(rel)) continue;
        const src = readSource(rel);
        if (src === undefined) continue;
        if (rule.pattern.test(stripComments(src))) {
          out.push({
            face: rule.id,
            engine: '-',
            code: 'DUPLICATE_IMPL',
            detail: `${rel} 重新实现了共享件已覆盖的形态；请改用 ${rule.useInstead}`,
          });
        }
      }
    }
  }
  return out;
}

/**
 * 显示层窗口 / 长正文阈值的**双端同源**核对（G3，非引擎面）。
 *
 * 为什么需要它：`deny.local-transcript-window` 只拦「数字重写」，拦不住「同值的另一份
 * 实现」—— 端内若自己写一遍 `isLongSubagentBody` 的等价比较（或换个常量名接上同样的
 * 120 / 4000），值对得上、口径却分叉了（一端改运算符另一端不知道）。这里钉的是
 * **接线**：这些标识符必须真的从 `@shared/subagentTranscript` import 进来。
 *
 * 与 denylist 一样是启发式（读源码文本，不做类型分析）：只看「该文件有没有从这个模块
 * import 这些名字」，够拦「各写一份」，不做更多承诺。
 */
export interface RenderWindowConsumer {
  file: string;
  /** 该端必须从共享件消费的标识符（出现在 import 列表里）。 */
  names: readonly string[];
}

export const RENDER_WINDOW_CONSUMERS: readonly RenderWindowConsumer[] = [
  // 桌面壳：窗口步长 / 长正文阈值 / 结果摘要复合判据（别名 re-export 给测试）。
  // 2026-10-23 架构重构：`isLongSubagentBody` 的消费点已随单条渲染项搬到
  // `stream/TranscriptItem.tsx`，随后长正文折叠状态机收口到
  // `src/shared-ui/hooks/useLongBodyFold.ts`（双端共用）—— 接线核对跟随真实消费面。
  { file: 'src/renderer/src/components/SubagentTranscript.tsx', names: ['SUBAGENT_TRANSCRIPT_WINDOW', 'SUBAGENT_LONG_BODY_CHARS', 'shouldRenderSubagentResult'] },
  { file: 'src/shared-ui/hooks/useLongBodyFold.ts', names: ['isLongSubagentBody'] },
  // 手机：窗口封装的步长别名、长正文折叠的判定口径、结果摘要复合判据。
  { file: 'mobile/src/components/TailWindow.tsx', names: ['SUBAGENT_TRANSCRIPT_WINDOW'] },
  { file: 'src/shared/taskCardViewModel.ts', names: ['shouldRenderSubagentResult'] },
  { file: 'mobile/src/components/SubagentTranscript.tsx', names: ['shouldRenderSubagentResult'] },
];

/** 共享件里必须**声明**这两个常量（定义侧的存在性；缺了说明真源被搬走或改名）。 */
export const RENDER_WINDOW_DECLARATION = 'src/shared/subagentTranscript.ts';

export function collectRenderWindowViolations(opts?: {
  consumers?: readonly RenderWindowConsumer[];
  declaration?: string;
}): Violation[] {
  const out: Violation[] = [];
  const declFile = opts?.declaration ?? RENDER_WINDOW_DECLARATION;
  const consumers = opts?.consumers ?? RENDER_WINDOW_CONSUMERS;
  const decl = readSource(declFile);
  if (decl === undefined) {
    out.push({ face: 'parity.render-window-source', engine: '-', code: 'PROBE_FILE_MISSING', detail: `${declFile} 读不到（窗口/阈值真源必须在共享件）` });
  } else {
    for (const name of ['SUBAGENT_TRANSCRIPT_WINDOW', 'SUBAGENT_LONG_BODY_CHARS']) {
      if (!new RegExp(`export\\s+const\\s+${name}\\b`).test(decl)) {
        out.push({ face: 'parity.render-window-source', engine: '-', code: 'WINDOW_SOURCE_MISSING', detail: `${declFile} 未导出 ${name}` });
      }
    }
  }
  for (const c of consumers) {
    const src = readSource(c.file);
    if (src === undefined) {
      out.push({ face: 'parity.render-window-source', engine: '-', code: 'PROBE_FILE_MISSING', detail: `${c.file} 读不到` });
      continue;
    }
    const imported = new Set<string>();
    // 多行 import 也要认（`[^}]*` 命中换行）：桌面端的 import 列表就是多行的。
    const re = /import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*'(?:@shared|\.)\/subagentTranscript'/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src))) {
      for (const piece of m[1]!.split(',')) imported.add(piece.replace(/^\s*type\s+/, '').trim());
    }
    for (const name of c.names) {
      if (!imported.has(name)) {
        out.push({
          face: 'parity.render-window-source',
          engine: '-',
          code: 'WINDOW_SOURCE_DRIFT',
          detail: `${c.file} 未从 @shared/subagentTranscript import ${name} —— 窗口步长/长正文阈值与判定必须双端同源（不许同值的第二份实现）`,
        });
      }
    }
  }
  return out;
}

export type { Face };
