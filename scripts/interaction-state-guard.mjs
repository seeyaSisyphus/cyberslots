#!/usr/bin/env node
/**
 * interaction-state-guard — UI 偏好 localStorage key 棘轮。
 *
 * 受管 key 只从 src/shared/interactionState.ts 与 uiPreferences.ts 的 `export const *_KEY` 派生；
 * 其它现存 cs.* 字面量冻结在 interaction-state-baseline.json，只减不增。
 * 新受管 feature 在 shared 注册即可；未登记的新 key 或过期 baseline 都会变红。
 */
import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const SHARED_REGISTRIES = ['src/shared/interactionState.ts', 'src/shared/uiPreferences.ts'];
const BASELINE_FILE = 'scripts/interaction-state-baseline.json';
const SCAN_ROOTS = ['src/shared', 'src/renderer/src', 'mobile/src'];

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(file, out);
    else if (/\.(?:ts|tsx)$/u.test(entry.name) && !/\.(?:test|spec)\.[^.]+$/u.test(entry.name)) out.push(file);
  }
  return out;
}

function literals(file) {
  const source = readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const bindings = new Map();
  const collect = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) bindings.set(node.name.text, node.initializer);
    ts.forEachChild(node, collect);
  };
  collect(sf);
  const staticText = (node, resolving = new Set()) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
    if (ts.isIdentifier(node)) {
      const initializer = bindings.get(node.text);
      if (!initializer || resolving.has(node.text)) return undefined;
      const next = new Set(resolving).add(node.text);
      return staticText(initializer, next);
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = staticText(node.left, resolving);
      const right = staticText(node.right, resolving);
      return left !== undefined && right !== undefined ? left + right : undefined;
    }
    if (ts.isTemplateExpression(node)) {
      let text = node.head.text;
      for (const span of node.templateSpans) {
        text += staticText(span.expression, resolving) ?? '${…}';
        text += span.literal.text;
      }
      return text;
    }
    return undefined;
  };
  const found = [];
  const visit = (node) => {
    const value = staticText(node);
    if (value?.startsWith('cs.')) {
      const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      found.push({ key: value, file: path.relative(ROOT, file).replaceAll(path.sep, '/'), line: pos.line + 1 });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function managedKeys() {
  const keys = new Set();
  for (const rel of SHARED_REGISTRIES) {
    const file = path.join(ROOT, rel);
    const source = readFileSync(file, 'utf8');
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const visit = (node) => {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text.endsWith('_KEY') &&
        node.initializer &&
        ts.isStringLiteral(node.initializer) &&
        node.initializer.text.startsWith('cs.')
      ) {
        keys.add(node.initializer.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  if (keys.size === 0) throw new Error(`${SHARED_REGISTRIES.join(', ')} 未找到受管 *_KEY（空扫描拒绝）`);
  return keys;
}

function currentKeys() {
  const files = SCAN_ROOTS.flatMap((dir) => walk(path.join(ROOT, dir)));
  if (files.length === 0) throw new Error('UI 偏好扫描为 0 文件（空扫描拒绝）');
  return files.flatMap(literals);
}

function keyFamily(key) {
  const marker = key.indexOf('${…}');
  return marker >= 0 ? key.slice(0, marker) : key;
}

function evaluate(managed, legacy, uses) {
  const current = new Set(uses.map((use) => use.key));
  const currentFamilies = new Set([...current].map(keyFamily));
  const fresh = uses.filter((use) => !managed.has(use.key) && !legacy.has(use.key) && !legacy.has(keyFamily(use.key)));
  const stale = [...legacy].filter((key) => !current.has(key) && !currentFamilies.has(keyFamily(key)) && !managed.has(key));
  return { fresh, stale };
}

function readBaseline() {
  const file = path.join(ROOT, BASELINE_FILE);
  if (!existsSync(file)) return null;
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  if (parsed?.version !== 1 || !Array.isArray(parsed.legacy) || parsed.legacy.some((key) => typeof key !== 'string')) {
    throw new Error(`${BASELINE_FILE} 结构非法`);
  }
  return new Set(parsed.legacy);
}

function writeBaseline(legacy) {
  const file = path.join(ROOT, BASELINE_FILE);
  const payload = `${JSON.stringify({ version: 1, legacy: [...legacy].sort() }, null, 2)}\n`;
  writeFileSync(file, payload);
}

function selftest() {
  const managed = new Set(['cs.managed']);
  const legacy = new Set(['cs.old']);
  const freshUse = { key: 'cs.new', file: 'synthetic.ts', line: 1 };
  const added = evaluate(managed, legacy, [{ key: 'cs.managed' }, { key: 'cs.old' }, freshUse]);
  if (added.fresh.length !== 1 || added.fresh[0].key !== 'cs.new') throw new Error('[selftest] 新未登记 key 未命中');
  const stale = evaluate(managed, legacy, [{ key: 'cs.managed' }]);
  if (stale.stale.length !== 1 || stale.stale[0] !== 'cs.old') throw new Error('[selftest] 过期 baseline 未命中');
  const moved = evaluate(managed, legacy, [{ key: 'cs.managed' }]);
  if (moved.fresh.length !== 0) throw new Error('[selftest] 受管 key 被误报');
  const dynamic = evaluate(managed, legacy, [{ key: 'cs.old${…}' }]);
  if (dynamic.fresh.length !== 0 || dynamic.stale.length !== 0) throw new Error('[selftest] 既有动态 key 家族被误报');

  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const web = pkg.scripts?.['typecheck:web'] ?? '';
  if (!web.includes('node scripts/interaction-state-guard.mjs &&')) throw new Error('[selftest] typecheck:web 未接真实门禁');
  if (!web.includes('node scripts/interaction-state-guard.mjs --selftest')) throw new Error('[selftest] typecheck:web 未接自检门禁');
  const gates = readFileSync(path.join(ROOT, 'scripts/run-gates.mjs'), 'utf8');
  const ciStatic = /'ci-static':\s*\[([\s\S]*?)\]/u.exec(gates)?.[1] ?? '';
  if (!ciStatic.includes("'interaction-state:selftest'")) throw new Error('[selftest] ci-static 聚合未接自检门禁');
  console.log('interaction-state-guard --selftest: OK（新增未登记 key / 过期 baseline / 受管 key / 真实接线）');
}

const args = process.argv.slice(2);
if (args.includes('--selftest')) {
  selftest();
} else {
  const managed = managedKeys();
  const uses = currentKeys();
  const baseline = readBaseline();
  const update = args.includes('--update-baseline');
  if (!baseline && !update) throw new Error(`${BASELINE_FILE} 不存在；先以 --update-baseline 建立基线`);
  const result = evaluate(managed, baseline ?? new Set(), uses);
  if (update) {
    if (baseline && result.fresh.length > 0) {
      for (const use of result.fresh) console.error(`${use.file}:${use.line}: 新 UI 偏好 key 未登记：${use.key}`);
      throw new Error('基线只减不增：请先在 shared interactionState 注册受管 key，或删除新散键');
    }
    const next = new Set([...new Set(uses.map((use) => keyFamily(use.key)))].filter((key) => !managed.has(key)));
    writeBaseline(next);
    console.log(`interaction-state-guard: baseline 已更新（遗留 ${next.size} / 受管 ${managed.size}）`);
  } else {
    for (const use of result.fresh) console.error(`${use.file}:${use.line}: 新 UI 偏好 key 未登记：${use.key}`);
    for (const key of result.stale) console.error(`${BASELINE_FILE}: 过期遗留 key：${key}（源码已消失，请用 --update-baseline 收紧）`);
    if (result.fresh.length || result.stale.length) process.exitCode = 1;
    else console.log(`interaction-state-guard: OK（扫描 ${uses.length} 处 / 遗留 ${baseline.size} / 受管 ${managed.size}）`);
  }
}
