#!/usr/bin/env node
/**
 * check-engine-literals — 引擎 id 字面量比较棘轮（契约 311 / 450「能力判定禁止硬编码」的机器化）。
 *
 * 为什么要有它：现有 engineParity / capabilityAudit 守的是「已登记能力面」，拦不住有人在组件里
 * 新写一句 `engine === 'codex'` —— 这正是「加一个引擎 / 改一个引擎行为就改坏别处」的入口
 * （存量约两百余处，SessionManager 单文件即数十处）。本门禁逐文件计数、只减不增：
 * 存量进基线，任何文件的字面量比较数上涨、或新文件出现比较，即红。
 *
 * 判据（TypeScript AST）：
 *   - BinaryExpression（=== !== == !=），一侧是 EngineId 字符串字面量，另一侧的「末段标识符」名字含 engine
 *     （不区分大小写：engine / engineId / meta.engine / toEngine / targetEngine …）；
 *   - switch (<名字含 engine 的表达式>) 里的 case '<EngineId>'；
 *   - 数组 `['codex','kimi'].includes(<engine 表达式>)`。
 *   EngineId 集合运行时从 src/shared/types.ts 的 `export type EngineId = …` 解析 —— 新增引擎自动纳入，
 *   解析不到即红（fail-closed，不会因类型改写而静默失明）。
 *
 * 豁免（声明式真源，不计数）：src/shared/engineCapabilities.ts（能力总表本身）。
 *   适配器自己的目录 src/main/engine/<adapter>/ 照常计数（它们理应不需要比较引擎 id）。
 *   Antigravity 冻结：其字面量比较计入基线但不要求下调（AGENTS.md 冻结条款），门禁只防「上涨」。
 *
 * 显式盲区：不跟踪别名变量（`const e = meta.engine; e === 'x'` 名字不含 engine 则漏）；
 *   不识别模板/拼接构造的比较；.js 不在宇宙内。
 *
 * 命令：
 *   node scripts/check-engine-literals.mjs                 门禁
 *   node scripts/check-engine-literals.mjs --report        只读清单（按目录汇总 + Top 文件）
 *   node scripts/check-engine-literals.mjs --update-baseline --reason <理由> [--accept-regression]
 *   node scripts/check-engine-literals.mjs --selftest
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const BASELINE_PATH = path.join(ROOT, 'scripts', 'engine-literals-baseline.json');
const SCAN_DIRS = ['src', 'mobile/src'];
const EXEMPT = new Set(['src/shared/engineCapabilities.ts']);

function isProductFile(rel) {
  if (!/\.(ts|tsx|mts|cts)$/.test(rel)) return false;
  if (/\.d\.(ts|mts|cts)$/.test(rel) || /\.(test|spec)\./.test(rel)) return false;
  return !/(^|\/)(__fixtures__|fixtures|node_modules)\//.test(rel);
}

function walk(root, rel, out) {
  let entries;
  try {
    entries = readdirSync(path.join(root, rel), { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.isSymbolicLink()) continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (['node_modules', 'dist', 'out', '.git'].includes(e.name)) continue;
      walk(root, r, out);
    } else if (isProductFile(r)) out.push(r);
  }
}

export function parseEngineIds(root = ROOT) {
  for (const rel of ['src/shared/domain/engine.ts', 'src/shared/types.ts']) {
    const f = path.join(root, rel);
    if (!existsSync(f)) continue;
    const m = /export type EngineId\s*=\s*([^;]+);/.exec(readFileSync(f, 'utf8'));
    if (m) return [...m[1].matchAll(/'([a-z][\w-]*)'/g)].map((x) => x[1]);
  }
  return [];
}

/** 表达式的「末段名字」：a.b.engine → engine；foo → foo；其余 → ''。 */
function tailName(node) {
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isNonNullExpression(node) || ts.isParenthesizedExpression(node)) return tailName(node.expression);
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text;
  return '';
}
const isEngineish = (node) => /engine/i.test(tailName(node));

export function countInSource(text, fileName, ids) {
  const idSet = new Set(ids);
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, false, fileName.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  let n = 0;
  const isIdLit = (x) => ts.isStringLiteralLike(x) && idSet.has(x.text);
  const visit = (node) => {
    if (ts.isBinaryExpression(node)) {
      const k = node.operatorToken.kind;
      if (k === ts.SyntaxKind.EqualsEqualsEqualsToken || k === ts.SyntaxKind.ExclamationEqualsEqualsToken || k === ts.SyntaxKind.EqualsEqualsToken || k === ts.SyntaxKind.ExclamationEqualsToken) {
        if ((isIdLit(node.right) && isEngineish(node.left)) || (isIdLit(node.left) && isEngineish(node.right))) n++;
      }
    } else if (ts.isSwitchStatement(node) && isEngineish(node.expression)) {
      for (const c of node.caseBlock.clauses) if (ts.isCaseClause(c) && isIdLit(c.expression)) n++;
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'includes') {
      const arr = node.expression.expression;
      if (ts.isArrayLiteralExpression(arr) && node.arguments[0] && isEngineish(node.arguments[0]) && arr.elements.some(isIdLit)) n++;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return n;
}

export function scan(root = ROOT) {
  const ids = parseEngineIds(root);
  if (ids.length < 2) throw new Error('无法从 src/shared/types.ts 解析 EngineId 联合类型（fail-closed）');
  const files = [];
  for (const d of SCAN_DIRS) walk(root, d, files);
  const counts = {};
  for (const f of files) {
    if (EXEMPT.has(f)) continue;
    const n = countInSource(readFileSync(path.join(root, f), 'utf8'), f, ids);
    if (n > 0) counts[f] = n;
  }
  return { ids, fileCount: files.length, counts };
}

/** 纯函数：当前计数 vs 基线（每文件只减不增）。 */
export function diffCounts(current, baseline) {
  const regress = [];
  const improved = [];
  for (const [f, n] of Object.entries(current)) {
    const b = baseline[f] ?? 0;
    if (n > b) regress.push({ file: f, base: b, now: n });
    else if (n < b) improved.push({ file: f, base: b, now: n });
  }
  for (const [f, b] of Object.entries(baseline)) if (!(f in current)) improved.push({ file: f, base: b, now: 0 });
  return { regress, improved };
}

function loadBaseline() {
  return existsSync(BASELINE_PATH) ? JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) : { counts: {}, history: [] };
}
const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);

function main(argv) {
  const args = new Set(argv);
  const ri = argv.indexOf('--reason');
  const reason = ri >= 0 ? argv[ri + 1] : null;
  if (args.has('--selftest')) return selftest();
  const cur = scan(ROOT);
  if (args.has('--report')) {
    const byDir = {};
    for (const [f, n] of Object.entries(cur.counts)) {
      const d = f.split('/').slice(0, f.startsWith('src/main/engine/') ? 4 : 3).join('/');
      byDir[d] = (byDir[d] ?? 0) + n;
    }
    console.log(`[engine-literals] EngineId=${cur.ids.join(',')}；扫描 ${cur.fileCount} 个文件；共 ${sum(cur.counts)} 处`);
    for (const [d, n] of Object.entries(byDir).sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(4)}  ${d}`);
    console.log('  Top 文件：');
    for (const [f, n] of Object.entries(cur.counts).sort((a, b) => b[1] - a[1]).slice(0, 15)) console.log(`  ${String(n).padStart(4)}  ${f}`);
    return 0;
  }
  const baseline = loadBaseline();
  const { regress, improved } = diffCounts(cur.counts, baseline.counts ?? {});
  if (args.has('--update-baseline')) {
    if (regress.length && !args.has('--accept-regression')) {
      console.error(`[engine-literals] 拒绝更新：${regress.length} 个文件上涨，需先修复或 --accept-regression --reason <理由>`);
      return 1;
    }
    if (!reason) {
      console.error('[engine-literals] --update-baseline 必须带 --reason <理由>');
      return 2;
    }
    const next = {
      engineIds: cur.ids,
      counts: cur.counts,
      history: [...(baseline.history ?? []), { date: new Date().toISOString().slice(0, 10), reason, total: sum(cur.counts), up: regress.length, down: improved.length }],
    };
    writeFileSync(BASELINE_PATH, `${JSON.stringify(next, null, 2)}\n`);
    console.log(`[engine-literals] 基线已更新：共 ${sum(cur.counts)} 处 / ${Object.keys(cur.counts).length} 个文件`);
    return 0;
  }
  if (regress.length) {
    for (const r of regress) console.error(`[engine-literals] ${r.file}: ${r.base} → ${r.now}（新增 engine 字面量比较）`);
    console.error('[engine-literals] 修复方式：走 @shared/engineCapabilities 的具名谓词 / capabilityOf（契约 311/450）；确属有意，--update-baseline --accept-regression --reason 登记。');
    return 1;
  }
  console.log(`[engine-literals] OK：存量 ${sum(cur.counts)} 处 / ${Object.keys(cur.counts).length} 个文件，无上涨${improved.length ? `（${improved.length} 个文件已下降，跑 --update-baseline 落账）` : ''}`);
  return 0;
}

function selftest() {
  const fails = [];
  const ids = ['codex', 'kimi', 'claude'];
  const t = (src, want, msg) => {
    const got = countInSource(src, 'x.ts', ids);
    if (got !== want) fails.push(`${msg}：期望 ${want} 实际 ${got}`);
  };
  t("if (meta.engine === 'codex') {}", 1, '属性访问 ===');
  t("const a = engineId !== 'kimi';", 1, '标识符 !==');
  t("const a = 'claude' == s.targetEngine;", 1, '字面量在左');
  t("switch (m.engine) { case 'codex': break; case 'kimi': break; default: }", 2, 'switch/case ×2');
  t("const a = ['codex','kimi'].includes(engine);", 1, '数组 includes');
  t("if (x.mode === 'codex') {}", 0, '非 engine 名字不计');
  t("if (engine === 'unknown') {}", 0, '非 EngineId 字面量不计');
  t("const e: EngineId = 'codex';", 0, '赋值不是比较');
  t("// engine === 'codex'\nconst s = \"engine === 'codex'\";", 0, '注释/字符串不计');
  let d = diffCounts({ a: 2, b: 1 }, { a: 2, b: 1 });
  if (d.regress.length || d.improved.length) fails.push('相等不应有变化');
  d = diffCounts({ a: 3, c: 1 }, { a: 2, b: 1 });
  if (d.regress.length !== 2 || d.improved.length !== 1) fails.push(`上涨/新增文件/下降 判定错误：${JSON.stringify(d)}`);
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'engine-lit-'));
  try {
    mkdirSync(path.join(tmp, 'src/shared'), { recursive: true });
    writeFileSync(path.join(tmp, 'src/shared/types.ts'), "export type EngineId = 'a' | 'b';\n");
    if (parseEngineIds(tmp).join() !== 'a,b') fails.push('EngineId 解析失败');
    writeFileSync(path.join(tmp, 'src/shared/types.ts'), 'export type EngineId = string;\n');
    let threw = false;
    try {
      scan(tmp);
    } catch {
      threw = true;
    }
    if (!threw) fails.push('EngineId 解析不到时必须 fail-closed');
    // P4.1：确保 IPC / Composer 新增引擎字面量比较能被 diffCounts 精确拦下
    const ipcRegress = diffCounts(
      { 'src/main/ipc/engine.ipc.ts': countInSource("if (req.engine === 'codex') {}", 'src/main/ipc/engine.ipc.ts', ids) },
      {},
    );
    if (ipcRegress.regress.length !== 1) fails.push('IPC 新增 engine 字面量比较未被识别');
    const composerRegress = diffCounts(
      { 'src/renderer/src/components/Composer.tsx': countInSource("if (engine === 'kimi') {}", 'src/renderer/src/components/Composer.tsx', ids) },
      {},
    );
    if (composerRegress.regress.length !== 1) fails.push('Composer 新增 engine 字面量比较未被识别');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  if (fails.length) {
    for (const f of fails) console.error(`[engine-literals selftest] FAIL: ${f}`);
    return 1;
  }
  console.log('[engine-literals selftest] OK');
  return 0;
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
