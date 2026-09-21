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
  const eq = src.indexOf('=', from);
  if (eq < 0) return -1;
  for (let i = eq + 1; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === '{' || ch === '[') return i;
    if (ch === ';' || ch === ')') return -1;
  }
  return -1;
}

/** 对象字面量的键（`{ kimi: …, 'codex': … }`）。 */
export function extractObjectKeys(src: string, binding: string): string[] | undefined {
  const at = src.indexOf(binding);
  if (at < 0) return undefined;
  const open = firstLiteralOpen(src, at + binding.length);
  if (open < 0 || src[open] !== '{') return undefined;
  const close = matchBracket(src, open);
  if (close < 0) return undefined;
  const body = stripComments(src.slice(open + 1, close));
  const keys: string[] = [];
  const re = /(?:^|[,{\s])(?:['"`]([A-Za-z_$][\w$]*)['"`]|([A-Za-z_$][\w$]*))\s*:/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) keys.push(m[1] ?? m[2]!);
  return keys;
}

/** 数组 / `new Set([...])` 字面量的项（只收带引号的字符串项）。 */
export function extractArrayItems(src: string, binding: string): string[] | undefined {
  const at = src.indexOf(binding);
  if (at < 0) return undefined;
  const open = firstLiteralOpen(src, at + binding.length);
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
 *  已知残留局限：字符串内含 ` // ` 时其后文本会被截掉。 */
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
 *  `{engine === 'omp' && …}` ✓、`engines.omp` ✓，而 `renderComp` / `Comp` 不再命中。 */
export function collectEngineIdsFromText(text: string): string[] {
  const found: string[] = [];
  for (const id of PARITY_ENGINES) {
    const hit =
      new RegExp(`['"\`]${id}['"\`]`).test(text) ||
      new RegExp(`\\b${id}\\s*[:?]`).test(text) ||
      new RegExp(`(===?|!==?)\\s*['"\`]${id}['"\`]`).test(text) ||
      new RegExp(`(?:^|[^A-Za-z0-9_$]|is)${id}\\b`, 'i').test(text);
    if (hit) found.push(id);
  }
  return found;
}

// ---------------------------------------------------------------- 观测

export interface Observation {
  ids: Set<string>;
  /** 粗探针（`file-presence`）：只报告不失败。 */
  weak: boolean;
}

export type Observed = Observation | { error: string };

/** 按探针抽取实际「该面提到了哪些引擎」。 */
export function observe(probe: Probe): Observed {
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
  for (const v of all) {
    // 粗探针的「未命中」不足以定性（大文件里引擎名可能因无关理由缺席），
    // 归入弱提示；legacy 是已登记的存量借款，同样只提示。
    if (v.code === 'WEAK_PROBE_MISS' || v.code === 'LEGACY_DEBT') warnings.push(v);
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
    allowedFiles: ['src/main/engine/turnUsage.ts'],
    // 粗粒度 token 估算的算式本身（`Math.round(chars / 1.7)`）。曾有三份拷贝，
    // 其中 omp 的 usage_update 兜底分支漏标 `approx` → 估算值被当真实数据入账。
    // 取整族全收（round/floor/ceil）—— 对抗评审实测只拦 round 会漏掉变体写法。
    pattern: /Math\.(?:round|floor|ceil)\([^)]*\/\s*1\.7/,
    useInstead: 'import { estimateTokens, approxUsage } from "../turnUsage"（估算行必带 approx）',
  },
  {
    id: 'deny.cached-over-input-sniff',
    roots: ['src/main/engine', 'src/renderer/src', 'mobile/src', 'src/shared'],
    allowedFiles: ['src/main/engine/turnUsage.ts', 'src/shared/usageSummary.ts'],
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
    allowedFiles: ['src/main/engine/turnUsage.ts'],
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
    // 冻结（`AGENTS.md:61-66`）的 antigravity 存量副本按冻结令不迁：
    // `resolveAntigravity.ts` 的这四行与本规则形态完全同源，属**已知且登记**的例外。
    allowedFiles: ['src/main/engine/cliVersionProbe.ts', 'src/main/engine/antigravity/resolveAntigravity.ts'],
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
    pattern: /\b(?:SUBAGENT_TRANSCRIPT_ARG_MAX|SUBAGENT_TRANSCRIPT_OUTPUT_MAX)\s*=/,
    useInstead: 'import { SUBAGENT_TRANSCRIPT_ARG_MAX, SUBAGENT_TRANSCRIPT_OUTPUT_MAX } from "@shared/subagentTranscript"',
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

export type { Face };
