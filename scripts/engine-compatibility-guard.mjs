#!/usr/bin/env node
/**
 * engine-compatibility-guard — 引擎测试私有旁路守卫（唯一判据真源）。
 *
 * 扫描面：
 *   · 存量基线（core）：test/conformance/**\/*.test.ts
 *   · 存量基线（engine-tests）：src/main/engine/**\/*.test.ts（全部引擎单测，不只 kimi）
 *   · 存量基线（replay）：test/**\/*.replay.test.ts（含 test/piSnapshot.replay.test.ts；
 *     replay 测试同样直调私有入口，不扫这里，新增 replay 旁路可无门槛通过）
 *   · 强制零旁路：test/helpers/engineCompatibility/**\/*.ts +
 *     test/conformance/publicPipeline*.test.ts
 *
 * 扩容面使用**独立基线**：
 *   · `engine-compatibility-engine-tests-baseline.json` —— 全量 engine 单测存量
 *     （2026-11 P0-4 一次性 surface-expansion 债务；只减不增，新增旁路必红）；
 *   · `engine-compatibility-snapshot-baseline.json` —— replay 存量。
 * 分开记账后三边都保持「只允许删除」的棘轮语义，也不把主基线撑成上千条。
 *
 * 规则：
 *   nested-unknown-as        嵌套 `x as unknown as T`（含括号 / non-null / satisfies 包装）
 *   as-any                   直接 `x as any`
 *   as-never                 直接 `x as never`
 *   ts-ignore                `// @ts-ignore`
 *   ts-expect-error          `// @ts-expect-error`
 *   private-member-access    `adapter["privateMember"]`：先 AST 收集该引擎适配器的
 *                            private 成员名，再检查字符串 literal element access
 *
 * 身份 = 相对文件 + 规范化表达式/注释文本的 sha256。基线是外部 JSON；只允许删除，
 * 删除必须同步收紧基线（默认检查对 removed > 0 也判红），新增身份一律失败。
 * 共享驱动/publicPipeline 不参与基线：任何命中直接失败。
 *
 * 命令：
 *   node scripts/engine-compatibility-guard.mjs
 *   node scripts/engine-compatibility-guard.mjs --selftest
 *   node scripts/engine-compatibility-guard.mjs --update-baseline   # 同步收紧三侧基线
 *   node scripts/engine-compatibility-guard.mjs --root <dir> --baseline <file>
 */
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import ts from 'typescript';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
export const DEFAULT_BASELINE_PATH = join(ROOT, 'scripts/engine-compatibility-baseline.json');
/** 全量 engine 单测扩容面的独立基线；只减不增，新增旁路必红。 */
export const DEFAULT_ENGINE_BASELINE_PATH = join(
  ROOT,
  'scripts/engine-compatibility-engine-tests-baseline.json',
);
/** replay 扩容面（test/**\/*.replay.test.ts）的独立基线；与主基线互不干扰。 */
export const DEFAULT_SNAPSHOT_BASELINE_PATH = join(
  ROOT,
  'scripts/engine-compatibility-snapshot-baseline.json',
);

/** @typedef {'nested-unknown-as'|'as-any'|'as-never'|'ts-ignore'|'ts-expect-error'|'private-member-access'} BypassRule */

/**
 * @typedef {object} BypassFinding
 * @property {string} file
 * @property {number} line
 * @property {string} expression
 * @property {string} hash
 * @property {BypassRule[]} rules
 */

/**
 * @typedef {object} BypassIdentity
 * @property {string} file
 * @property {string} hash
 */

/**
 * @typedef {object} BaselineFile
 * @property {1} version
 * @property {BypassIdentity[]} identities
 */

/**
 * @typedef {object} BypassDiff
 * @property {number} baselineTotal
 * @property {number} stock
 * @property {number} covered
 * @property {number} removed
 * @property {BypassFinding[]} added
 */

export const RULES = Object.freeze({
  NESTED_UNKNOWN_AS: 'nested-unknown-as',
  AS_ANY: 'as-any',
  AS_NEVER: 'as-never',
  TS_IGNORE: 'ts-ignore',
  TS_EXPECT_ERROR: 'ts-expect-error',
  PRIVATE_MEMBER_ACCESS: 'private-member-access',
});

/** @type {BypassRule[]} */
export const RULE_NAMES = Object.freeze(Object.values(RULES));

const ENGINE_ADAPTERS = Object.freeze({
  kimi: 'src/main/engine/kimi/KimiKapAdapter.ts',
  dsh: 'src/main/engine/dsh/DshAdapter.ts',
  omp: 'src/main/engine/omp/OmpAdapter.ts',
  opencode: 'src/main/engine/opencode/OpencodeAdapter.ts',
  claude: 'src/main/engine/claude/ClaudeAdapter.ts',
  codex: 'src/main/engine/codex/CodexAdapter.ts',
  pi: 'src/main/engine/pi/PiAdapter.ts',
  qoder: 'src/main/engine/qoder/QoderAdapter.ts',
  antigravity: 'src/main/engine/antigravity/AntigravityAdapter.ts',
});

const privateNameCache = new Map();
const allPrivateNamesCache = new Map();

function hashText(text) {
  return createHash('sha256').update(text).digest('hex');
}

function normalizeWhitespace(text) {
  return text.replace(/\s+/g, ' ').trim();
}

function toPosix(file) {
  return file.split(sep).join('/');
}

function relativeFile(root, abs) {
  return toPosix(relative(root, abs));
}

function unwrapExpression(expression) {
  let current = expression;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isNonNullExpression(current) ||
    current.kind === ts.SyntaxKind.SatisfiesExpression
  ) {
    current = current.expression;
  }
  return current;
}

function hasPrivateModifier(node) {
  return (node.modifiers ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.PrivateKeyword);
}

export function collectAdapterPrivateNames(adapterPath) {
  if (!existsSync(adapterPath)) return new Set();
  const sourceFile = ts.createSourceFile(
    adapterPath,
    readFileSync(adapterPath, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const names = new Set();
  /** @param {ts.Node} node */
  function visit(node) {
    if (ts.isClassDeclaration(node)) {
      for (const member of node.members) {
        if (!hasPrivateModifier(member) || !member.name) continue;
        if (
          ts.isIdentifier(member.name) ||
          ts.isStringLiteral(member.name) ||
          member.name.kind === ts.SyntaxKind.PrivateIdentifier
        ) {
          names.add(member.name.text);
        }
      }
      const ctor = node.members.find(ts.isConstructorDeclaration);
      if (ctor) {
        for (const parameter of ctor.parameters) {
          if (hasPrivateModifier(parameter) && ts.isIdentifier(parameter.name)) {
            names.add(parameter.name.text);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return names;
}

function privateNamesForAdapter(root, adapterRelPath) {
  const key = `${root}\u0000${adapterRelPath}`;
  let names = privateNameCache.get(key);
  if (!names) {
    names = collectAdapterPrivateNames(join(root, adapterRelPath));
    privateNameCache.set(key, names);
  }
  return names;
}

function allPrivateNames(root) {
  let names = allPrivateNamesCache.get(root);
  if (!names) {
    names = new Set();
    for (const adapterRelPath of Object.values(ENGINE_ADAPTERS)) {
      for (const name of privateNamesForAdapter(root, adapterRelPath)) names.add(name);
    }
    allPrivateNamesCache.set(root, names);
  }
  return names;
}

/** @param {string} root @param {string} absFile */
function privateNamesForFile(root, absFile) {
  const posix = toPosix(absFile);
  const engine = /(?:^|\/)src\/main\/engine\/([^/]+)\//u.exec(posix)?.[1];
  if (engine && Object.hasOwn(ENGINE_ADAPTERS, engine)) {
    return privateNamesForAdapter(root, ENGINE_ADAPTERS[engine]);
  }
  const publicMatch = /^publicPipeline\.([a-z]+)\.test\.ts$/u.exec(basename(posix));
  if (publicMatch && Object.hasOwn(ENGINE_ADAPTERS, publicMatch[1])) {
    return privateNamesForAdapter(root, ENGINE_ADAPTERS[publicMatch[1]]);
  }
  return allPrivateNames(root);
}

function directiveFindings(file, sourceFile) {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    ts.LanguageVariant.Standard,
    sourceFile.getFullText(),
  );
  /** @type {BypassFinding[]} */
  const out = [];
  let token = scanner.scan();
  while (token !== ts.SyntaxKind.EndOfFileToken) {
    if (
      token === ts.SyntaxKind.SingleLineCommentTrivia ||
      token === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      const comment = scanner.getTokenText();
      /** @type {BypassRule[]} */
      const rules = [];
      if (/(?:^|\s)@ts-ignore\b/u.test(comment)) rules.push(RULES.TS_IGNORE);
      if (/(?:^|\s)@ts-expect-error\b/u.test(comment)) rules.push(RULES.TS_EXPECT_ERROR);
      if (rules.length) {
        const expression = normalizeWhitespace(comment);
        out.push({
          file,
          line: sourceFile.getLineAndCharacterOfPosition(scanner.getTokenPos()).line + 1,
          expression,
          hash: hashText(expression),
          rules,
        });
      }
    }
    token = scanner.scan();
  }
  return out;
}

/**
 * 单文件 AST 扫描。`privateNames` 由调用方按引擎传入；缺省为空集。
 * @param {string} file
 * @param {string} source
 * @param {ReadonlySet<string>} [privateNames]
 * @returns {BypassFinding[]}
 */
export function findBypasses(file, source, privateNames = new Set()) {
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  /** @type {BypassFinding[]} */
  const out = [];

  /** @param {ts.Node} node @param {BypassRule[]} rules */
  const add = (node, rules) => {
    const expression = normalizeWhitespace(node.getText(sourceFile));
    out.push({
      file,
      line: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1,
      expression,
      hash: hashText(expression),
      rules,
    });
  };

  /** @param {ts.Node} node */
  function visit(node) {
    if (ts.isAsExpression(node)) {
      /** @type {BypassRule[]} */
      const rules = [];
      if (node.type.kind === ts.SyntaxKind.AnyKeyword) rules.push(RULES.AS_ANY);
      if (node.type.kind === ts.SyntaxKind.NeverKeyword) rules.push(RULES.AS_NEVER);
      const inner = unwrapExpression(node.expression);
      if (ts.isAsExpression(inner) && inner.type.kind === ts.SyntaxKind.UnknownKeyword) {
        rules.push(RULES.NESTED_UNKNOWN_AS);
      }
      if (rules.length) add(node, rules);
    } else if (ts.isElementAccessExpression(node)) {
      const argument = node.argumentExpression;
      if (
        (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument)) &&
        privateNames.has(argument.text)
      ) {
        add(node, [RULES.PRIVATE_MEMBER_ACCESS]);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  out.push(...directiveFindings(file, sourceFile));
  out.sort(
    (a, b) =>
      a.line - b.line ||
      a.expression.localeCompare(b.expression) ||
      a.hash.localeCompare(b.hash),
  );
  return out;
}

/**
 * @param {readonly BypassFinding[]} findings
 * @returns {Record<string, number>}
 */
export function countRules(findings) {
  const counts = Object.fromEntries(RULE_NAMES.map((rule) => [rule, 0]));
  for (const finding of findings) {
    for (const rule of finding.rules) counts[rule] = (counts[rule] ?? 0) + 1;
  }
  return counts;
}

/**
 * @param {string} dir
 * @returns {string[]}
 */
function listFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

/**
 * @param {string} root
 * @returns {{ stockFiles: string[], coreStockFiles: string[], engineTestFiles: string[], snapshotFiles: string[], zeroBypassFiles: string[], scannedFiles: number }}
 */
export function scanTargets(root = ROOT) {
  const conformanceFiles = listFiles(join(root, 'test/conformance')).filter((file) =>
    file.endsWith('.test.ts'),
  );
  // 全量 engine 单测：不只 kimi。新增引擎/新增测试文件自动进入扫描面。
  const engineTestFiles = listFiles(join(root, 'src/main/engine'))
    .filter((file) => file.endsWith('.test.ts'))
    .sort();
  // 全仓 replay：包含 test/snapshot/** 与 test/piSnapshot.replay.test.ts。
  const snapshotFiles = listFiles(join(root, 'test'))
    .filter((file) => file.endsWith('.replay.test.ts'))
    .sort();
  const coreStockFiles = [...new Set(conformanceFiles)].sort();
  const stockFiles = [
    ...new Set([...coreStockFiles, ...engineTestFiles, ...snapshotFiles]),
  ].sort();
  const helperFiles = listFiles(join(root, 'test/helpers/engineCompatibility')).filter((file) =>
    file.endsWith('.ts'),
  );
  const publicPipelineFiles = conformanceFiles.filter((file) =>
    basename(file).startsWith('publicPipeline'),
  );
  const smokeFiles = listFiles(join(root, 'test/snapshot')).filter((file) =>
    file.endsWith('.smoke.test.ts'),
  );
  const zeroBypassFiles = [...new Set([...helperFiles, ...publicPipelineFiles, ...smokeFiles])].sort();
  return {
    stockFiles,
    coreStockFiles,
    engineTestFiles,
    snapshotFiles,
    zeroBypassFiles,
    scannedFiles: new Set([...stockFiles, ...zeroBypassFiles]).size,
  };
}

/**
 * @param {string} root
 * @param {readonly string[]} files
 * @returns {BypassFinding[]}
 */
function scanFiles(root, files) {
  const out = [];
  for (const abs of files) {
    const file = relativeFile(root, abs);
    const names = privateNamesForFile(root, abs);
    out.push(...findBypasses(file, readFileSync(abs, 'utf8'), names));
  }
  return out;
}

/**
 * @param {string} root
 * @returns {{ stockFiles: string[], coreStockFiles: string[], engineTestFiles: string[], snapshotFiles: string[], zeroBypassFiles: string[], scannedFiles: number, stock: BypassFinding[], coreStock: BypassFinding[], engineStock: BypassFinding[], snapshotStock: BypassFinding[], zeroBypass: BypassFinding[], ruleCounts: Record<string, number> }}
 */
export function scanRepository(root = ROOT) {
  const targets = scanTargets(root);
  const coreStock = scanFiles(root, targets.coreStockFiles);
  const engineStock = scanFiles(root, targets.engineTestFiles);
  const snapshotStock = scanFiles(root, targets.snapshotFiles);
  const stock = [...coreStock, ...engineStock, ...snapshotStock];
  const zeroBypass = scanFiles(root, targets.zeroBypassFiles);
  return {
    ...targets,
    stock,
    coreStock,
    engineStock,
    snapshotStock,
    zeroBypass,
    ruleCounts: countRules(stock),
  };
}

/**
 * @param {string} baselinePath
 * @returns {BaselineFile | null}
 */
export function loadBaseline(baselinePath = DEFAULT_BASELINE_PATH) {
  if (!existsSync(baselinePath)) return null;
  const parsed = JSON.parse(readFileSync(baselinePath, 'utf8'));
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.identities)) {
    throw new Error(`基线格式非法（需要 {version:1, identities:[]}）：${baselinePath}`);
  }
  const identities = parsed.identities.map((identity) => {
    if (!identity || typeof identity.file !== 'string' || typeof identity.hash !== 'string') {
      throw new Error(`基线身份缺少 file/hash：${baselinePath}`);
    }
    const file = identity.file.split('\\').join('/');
    if (
      !file ||
      file.startsWith('/') ||
      file.split('/').includes('..') ||
      !/^[0-9a-f]{64}$/u.test(identity.hash)
    ) {
      throw new Error(`基线身份非法：${JSON.stringify(identity)}`);
    }
    return { file, hash: identity.hash };
  });
  return { version: 1, identities };
}

/**
 * @param {readonly BypassFinding[]} findings
 * @param {BaselineFile} [baseline]
 * @returns {BypassDiff}
 */
export function diffBypasses(findings, baseline = { version: 1, identities: [] }) {
  const remaining = new Map();
  for (const identity of baseline.identities) {
    const key = `${identity.file}\u0000${identity.hash}`;
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  const added = [];
  let covered = 0;
  for (const finding of findings) {
    const key = `${finding.file}\u0000${finding.hash}`;
    const left = remaining.get(key) ?? 0;
    if (left > 0) {
      remaining.set(key, left - 1);
      covered += 1;
    } else {
      added.push(finding);
    }
  }
  return {
    baselineTotal: baseline.identities.length,
    stock: findings.length,
    covered,
    removed: baseline.identities.length - covered,
    added,
  };
}

/**
 * @param {readonly BypassFinding[]} findings
 * @returns {BypassIdentity[]}
 */
export function identitiesOf(findings) {
  return findings
    .map((finding) => ({ file: finding.file, hash: finding.hash }))
    .sort((a, b) => a.file.localeCompare(b.file) || a.hash.localeCompare(b.hash));
}

/**
 * @param {BaselineFile | null} baseline
 * @param {readonly BypassFinding[]} findings
 * @param {number} [zeroBypassCount]
 * @returns {{ ok: boolean, reason: string | null, diff: BypassDiff, next: BaselineFile | null }}
 */
export function planBaselineFromFindings(baseline, findings, zeroBypassCount = 0) {
  const diff = diffBypasses(findings, baseline ?? { version: 1, identities: [] });
  if (zeroBypassCount > 0) {
    return {
      ok: false,
      reason: `共享驱动/publicPipeline 存在 ${zeroBypassCount} 处旁路；零旁路路径不允许入基线`,
      diff,
      next: null,
    };
  }
  if (baseline && (diff.added.length > 0 || diff.stock > diff.baselineTotal)) {
    return {
      ok: false,
      reason: '已有基线拒绝净上调/新增身份（只允许删除并同步收紧）',
      diff,
      next: null,
    };
  }
  return {
    ok: true,
    reason: null,
    diff,
    next: { version: 1, identities: identitiesOf(findings) },
  };
}

/**
 * @param {string} root
 * @param {string} [baselinePath]
 */
export function evaluateBypassGuard(
  root = ROOT,
  baselinePath = join(root, 'scripts/engine-compatibility-baseline.json'),
) {
  const scan = scanRepository(root);
  const coreBaseline = loadBaseline(baselinePath);
  const engineBaselinePath = join(
    root,
    'scripts/engine-compatibility-engine-tests-baseline.json',
  );
  const snapshotBaselinePath = join(
    root,
    'scripts/engine-compatibility-snapshot-baseline.json',
  );
  const engineBaseline = loadBaseline(engineBaselinePath);
  const snapshotBaseline = loadBaseline(snapshotBaselinePath);
  const empty = { version: 1, identities: [] };
  const coreDiff = diffBypasses(scan.coreStock, coreBaseline ?? empty);
  const engineDiff = diffBypasses(scan.engineStock, engineBaseline ?? empty);
  const snapshotDiff = diffBypasses(scan.snapshotStock, snapshotBaseline ?? empty);
  // 主基线缺失是硬错误；扩容面基线缺失只在「确有旁路」时才是错误 ——
  // 没有对应目录的临时树（单测/自检）不该因为少一个空文件而红。
  const baselineMissing = coreBaseline === null;
  const engineBaselineMissing = engineBaseline === null && scan.engineStock.length > 0;
  const snapshotBaselineMissing = snapshotBaseline === null && scan.snapshotStock.length > 0;
  const added = [...coreDiff.added, ...engineDiff.added, ...snapshotDiff.added];
  return {
    ok:
      !baselineMissing &&
      !engineBaselineMissing &&
      !snapshotBaselineMissing &&
      added.length === 0 &&
      coreDiff.removed === 0 &&
      engineDiff.removed === 0 &&
      snapshotDiff.removed === 0 &&
      scan.zeroBypass.length === 0,
    baselineMissing,
    engineBaselineMissing,
    snapshotBaselineMissing,
    baselineTotal: coreDiff.baselineTotal + engineDiff.baselineTotal + snapshotDiff.baselineTotal,
    stock: scan.stock.length,
    covered: coreDiff.covered + engineDiff.covered + snapshotDiff.covered,
    removed: coreDiff.removed + engineDiff.removed + snapshotDiff.removed,
    added,
    core: coreDiff,
    engine: engineDiff,
    snapshot: snapshotDiff,
    scannedFiles: scan.scannedFiles,
    zeroBypassFiles: scan.zeroBypassFiles.length,
    zeroBypass: scan.zeroBypass,
    ruleCounts: scan.ruleCounts,
  };
}

/**
 * @param {string} baselinePath
 * @param {BaselineFile} baseline
 */
export function writeBaseline(baselinePath, baseline) {
  mkdirSync(dirname(baselinePath), { recursive: true });
  writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`);
}

/**
 * CLI 合成自检：规则识别 + 身份 diff + 删除收紧 + 零旁路拒绝。
 * @returns {{ ok: boolean, problems: string[], findings: number, ruleCounts: Record<string, number> }}
 */
export function runSelftest() {
  const problems = [];
  const source = [
    '// @ts-ignore',
    'const a = value as any;',
    'const b = value as never;',
    'const c = (value as unknown) as { secret: string };',
    'const d = adapter["pendingApprovals"];',
    'const e = "// @ts-expect-error";',
    '// @ts-expect-error',
    '// const ignored = value as unknown as Secret;',
    'const f = value as string;',
  ].join('\n');
  const findings = findBypasses('synthetic.ts', source, new Set(['pendingApprovals']));
  const counts = countRules(findings);
  const expected = {
    'nested-unknown-as': 1,
    'as-any': 1,
    'as-never': 1,
    'ts-ignore': 1,
    'ts-expect-error': 1,
    'private-member-access': 1,
  };
  for (const [rule, count] of Object.entries(expected)) {
    if (counts[rule] !== count) problems.push(`规则 ${rule} 期望 ${count}，实际 ${counts[rule]}`);
  }
  if (findings.length !== 6) problems.push(`合成源码期望 6 条，实际 ${findings.length}`);

  const first = findBypasses('synthetic.ts', 'const x = value as unknown as { a: string };')[0];
  const replacement = findBypasses('synthetic.ts', 'const x = value as unknown as { b: number };')[0];
  if (!first || !replacement) {
    problems.push('合成 nested cast 未检出');
  } else {
    const baseline = {
      version: 1,
      identities: [{ file: first.file, hash: first.hash }],
    };
    const same = diffBypasses([first], baseline);
    if (same.added.length !== 0 || same.removed !== 0) problems.push('同身份应完全覆盖');
    const replaced = diffBypasses([replacement], baseline);
    if (replaced.added.length !== 1 || replaced.removed !== 1) {
      problems.push('等量替换应同时产生 added=1/removed=1');
    }
    const deleted = diffBypasses([], baseline);
    if (deleted.removed !== 1) problems.push('删除旧身份应产生 removed=1');
    if (planBaselineFromFindings(baseline, [first, replacement]).ok) {
      problems.push('已有基线接受新增身份（净上调/等量替换未被拒绝）');
    }
    const tighten = planBaselineFromFindings(baseline, []);
    if (!tighten.ok || tighten.next?.identities.length !== 0) {
      problems.push('删除收紧未被接受');
    }
    if (planBaselineFromFindings(null, [], 1).ok) problems.push('零旁路命中未拒绝入基线');
  }

  // 扫描面扩容反例（运行时语义）：全量 engine 单测与全仓 replay 里的 `as any`
  // 必须让门禁真红；删掉该文件后必须恢复绿。只断言「扫描面包含目录」是恒真摆设 ——
  // 目录存在但规则没生效时它照样通过。
  {
    const targets = scanTargets();
    if (targets.engineTestFiles.length === 0) {
      problems.push('扫描面未包含 src/main/engine/**/*.test.ts（全量 engine 单测旁路无人守）');
    }
    if (!targets.snapshotFiles.some((file) => file.endsWith('piSnapshot.replay.test.ts'))) {
      problems.push('扫描面未包含 test/piSnapshot.replay.test.ts（顶层 replay 旁路无人守）');
    }
    const tempRoot = mkdtempSync(join(os.tmpdir(), 'cs-engine-compat-surface-'));
    try {
      const scriptsDir = join(tempRoot, 'scripts');
      mkdirSync(scriptsDir, { recursive: true });
      for (const baseline of [
        'engine-compatibility-baseline.json',
        'engine-compatibility-engine-tests-baseline.json',
        'engine-compatibility-snapshot-baseline.json',
      ]) {
        writeFileSync(
          join(scriptsDir, baseline),
          `${JSON.stringify({ version: 1, identities: [] }, null, 2)}\n`,
        );
      }

      // ① 新面 engine-tests：新增 as any → 红；删除 → 绿；等量替换 → added+removed。
      const engineRel = 'src/main/engine/__probe__/surface-probe.test.ts';
      const engineAbs = join(tempRoot, engineRel);
      mkdirSync(dirname(engineAbs), { recursive: true });
      writeFileSync(engineAbs, 'const parsed = value as any;\n');
      const engineRed = evaluateBypassGuard(tempRoot);
      if (engineRed.ok) problems.push('engine-tests 反例未检出：新面文件里的 as any 仍被判绿');
      if (!engineRed.added.some((finding) => finding.file === engineRel)) {
        problems.push('engine-tests 反例未计入 added（新面命中未参与基线 diff）');
      }
      // 用当前命中播种该面基线：同身份应绿。
      writeFileSync(
        join(scriptsDir, 'engine-compatibility-engine-tests-baseline.json'),
        `${JSON.stringify({ version: 1, identities: identitiesOf(engineRed.engine.added) }, null, 2)}\n`,
      );
      if (!evaluateBypassGuard(tempRoot).ok) {
        problems.push('engine-tests 基线播种后同身份仍红');
      }
      // 等量替换（as any → as never，命中数不变、身份变了）必须红。
      writeFileSync(engineAbs, 'const parsed = value as never;\n');
      const replaced = evaluateBypassGuard(tempRoot);
      if (replaced.ok || replaced.engine.added.length !== 1 || replaced.engine.removed !== 1) {
        problems.push(
          `engine-tests 等量替换未报红（added=${replaced.engine.added.length} removed=${replaced.engine.removed}）`,
        );
      }
      rmSync(engineAbs);
      // 删除文件恢复绿（基线里那条也删掉，模拟同步收紧）。
      writeFileSync(
        join(scriptsDir, 'engine-compatibility-engine-tests-baseline.json'),
        `${JSON.stringify({ version: 1, identities: [] }, null, 2)}\n`,
      );
      if (!evaluateBypassGuard(tempRoot).ok) {
        problems.push('engine-tests 反例恢复失败：删除 as any 并收紧基线后仍红');
      }

      // ② replay 面：test/piSnapshot.replay.test.ts 形态 → 红；删除 → 绿。
      const replayRel = 'test/fixture.replay.test.ts';
      const replayAbs = join(tempRoot, replayRel);
      mkdirSync(dirname(replayAbs), { recursive: true });
      writeFileSync(replayAbs, 'const parsed = value as any;\n');
      const replayRed = evaluateBypassGuard(tempRoot);
      if (replayRed.ok) problems.push('replay 反例未检出：新面 replay 里的 as any 仍被判绿');
      rmSync(replayAbs);
      if (!evaluateBypassGuard(tempRoot).ok) {
        problems.push('replay 反例恢复失败：删除 as any 后仍红');
      }

      // ③ snapshot 基线负例：基线里有条目时，删除文件 → removed=1 必红；
      //    等量替换 → added=1/removed=1 必红。
      const snapshotRel = 'test/snapshot/base-probe.replay.test.ts';
      const snapshotAbs = join(tempRoot, snapshotRel);
      mkdirSync(dirname(snapshotAbs), { recursive: true });
      writeFileSync(snapshotAbs, 'const parsed = value as any;\n');
      const snapshotRed = evaluateBypassGuard(tempRoot);
      const snapshotIdentities = identitiesOf(snapshotRed.snapshot.added);
      if (snapshotIdentities.length !== 1) {
        problems.push('snapshot 基线负例：新增旁路未产生 1 条身份');
      }
      writeFileSync(
        join(scriptsDir, 'engine-compatibility-snapshot-baseline.json'),
        `${JSON.stringify({ version: 1, identities: snapshotIdentities }, null, 2)}\n`,
      );
      if (!evaluateBypassGuard(tempRoot).ok) {
        problems.push('snapshot 基线负例：播种后同身份仍红');
      }
      rmSync(snapshotAbs);
      const snapshotDeleted = evaluateBypassGuard(tempRoot);
      if (snapshotDeleted.ok || snapshotDeleted.snapshot.removed !== 1) {
        problems.push(
          `snapshot 基线负例：删除文件未报红（removed=${snapshotDeleted.snapshot.removed}）`,
        );
      }
      writeFileSync(snapshotAbs, 'const parsed = value as never;\n');
      const snapshotReplaced = evaluateBypassGuard(tempRoot);
      if (
        snapshotReplaced.ok ||
        snapshotReplaced.snapshot.added.length !== 1 ||
        snapshotReplaced.snapshot.removed !== 1
      ) {
        problems.push(
          `snapshot 基线负例：等量替换未报红（added=${snapshotReplaced.snapshot.added.length} removed=${snapshotReplaced.snapshot.removed}）`,
        );
      }
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }

  return { ok: problems.length === 0, problems, findings: findings.length, ruleCounts: counts };
}

function printRules(ruleCounts) {
  console.log(
    `[engine-compat] rules: ${RULE_NAMES.map((rule) => `${rule}=${ruleCounts[rule] ?? 0}`).join(' ')}`,
  );
}

function printFindings(label, findings) {
  for (const finding of findings) {
    console.log(`[engine-compat] ${label} ${finding.file}:${finding.line} ${finding.expression}`);
  }
}

function usage() {
  return [
    '用法：',
    '  node scripts/engine-compatibility-guard.mjs                     # 默认检查（core + engine-tests + replay 三面）',
    '  node scripts/engine-compatibility-guard.mjs --selftest          # 合成反例自检（含三面运行时反例）',
    '  node scripts/engine-compatibility-guard.mjs --update-baseline   # 三侧基线只允许删除收紧/首次播种',
    '  node scripts/engine-compatibility-guard.mjs --root <dir> --baseline <file>',
  ].join('\n');
}

function parseArgs(argv) {
  let root = ROOT;
  let baselinePath = null;
  let selftest = false;
  let updateBaseline = false;
  let help = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--selftest') selftest = true;
    else if (arg === '--update-baseline') updateBaseline = true;
    else if (arg === '--help' || arg === '-h') help = true;
    else if (arg === '--root') {
      const value = argv[++i];
      if (!value) throw new Error('--root 缺少路径');
      root = resolve(value);
    } else if (arg === '--baseline') {
      const value = argv[++i];
      if (!value) throw new Error('--baseline 缺少路径');
      baselinePath = resolve(value);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return {
    root,
    baselinePath: baselinePath ?? join(root, 'scripts/engine-compatibility-baseline.json'),
    selftest,
    updateBaseline,
    help,
  };
}

function reportScan(root, baselinePath) {
  const report = evaluateBypassGuard(root, baselinePath);
  console.log(
    `[engine-compat] scannedFiles=${report.scannedFiles} stock=${report.stock} ` +
      `baseline=${report.baselineTotal} covered=${report.covered} added=${report.added.length} ` +
      `removed=${report.removed} zeroBypass=${report.zeroBypass.length} ` +
      `zeroBypassFiles=${report.zeroBypassFiles}`,
  );
  console.log(
    `[engine-compat] surfaces: core(stock=${report.core.stock} baseline=${report.core.baselineTotal} ` +
      `added=${report.core.added.length} removed=${report.core.removed}) ` +
      `engine-tests(stock=${report.engine.stock} baseline=${report.engine.baselineTotal} ` +
      `added=${report.engine.added.length} removed=${report.engine.removed}) ` +
      `replay(stock=${report.snapshot.stock} baseline=${report.snapshot.baselineTotal} ` +
      `added=${report.snapshot.added.length} removed=${report.snapshot.removed})`,
  );
  printRules(report.ruleCounts);
  if (report.baselineMissing) {
    console.error(
      '[engine-compat] 基线缺失。首次播种：node scripts/engine-compatibility-guard.mjs --update-baseline',
    );
    return 1;
  }
  if (report.engineBaselineMissing) {
    console.error(
      '[engine-compat] 全量 engine 单测基线缺失（且有存量旁路）。运行 --update-baseline 播种。',
    );
    return 1;
  }
  if (report.snapshotBaselineMissing) {
    console.error(
      '[engine-compat] replay 扩容面基线缺失（且有存量旁路）。运行 --update-baseline 播种。',
    );
    return 1;
  }
  if (report.added.length) printFindings('added', report.added);
  if (report.zeroBypass.length) printFindings('zero-bypass', report.zeroBypass);
  if (report.removed > 0) {
    console.error(
      `[engine-compat] 基线有 ${report.removed} 条已不存在（删除未同步收紧）。` +
        '运行 --update-baseline 收紧基线后再提交。',
    );
  }
  return report.ok ? 0 : 1;
}

function updateBaseline(root, baselinePath) {
  const scan = scanRepository(root);
  const coreBaseline = loadBaseline(baselinePath);
  const engineBaselinePath = join(
    root,
    'scripts/engine-compatibility-engine-tests-baseline.json',
  );
  const engineBaseline = loadBaseline(engineBaselinePath);
  const snapshotBaselinePath = join(root, 'scripts/engine-compatibility-snapshot-baseline.json');
  const snapshotBaseline = loadBaseline(snapshotBaselinePath);
  const corePlan = planBaselineFromFindings(coreBaseline, scan.coreStock, scan.zeroBypass.length);
  const enginePlan = planBaselineFromFindings(engineBaseline, scan.engineStock, 0);
  const snapshotPlan = planBaselineFromFindings(snapshotBaseline, scan.snapshotStock, 0);
  console.log(
    `[engine-compat] scannedFiles=${scan.scannedFiles} stock=${scan.stock.length} ` +
      `baseline=${corePlan.diff.baselineTotal + enginePlan.diff.baselineTotal + snapshotPlan.diff.baselineTotal} ` +
      `covered=${corePlan.diff.covered + enginePlan.diff.covered + snapshotPlan.diff.covered} ` +
      `added=${corePlan.diff.added.length + enginePlan.diff.added.length + snapshotPlan.diff.added.length} ` +
      `removed=${corePlan.diff.removed + enginePlan.diff.removed + snapshotPlan.diff.removed} ` +
      `zeroBypass=${scan.zeroBypass.length}`,
  );
  printRules(scan.ruleCounts);
  if (!corePlan.ok || !enginePlan.ok || !snapshotPlan.ok) {
    if (corePlan.diff.added.length) printFindings('new-identity', corePlan.diff.added);
    if (enginePlan.diff.added.length) {
      printFindings('new-identity(engine-tests)', enginePlan.diff.added);
    }
    if (snapshotPlan.diff.added.length) {
      printFindings('new-identity(snapshot)', snapshotPlan.diff.added);
    }
    if (scan.zeroBypass.length) printFindings('zero-bypass', scan.zeroBypass);
    const failed = [corePlan, enginePlan, snapshotPlan].find((plan) => !plan.ok);
    console.error(`[engine-compat] 拒绝更新基线：${failed?.reason ?? '未知原因'}`);
    return 1;
  }
  if (!corePlan.next || !enginePlan.next || !snapshotPlan.next) {
    console.error('[engine-compat] 拒绝更新基线：没有可写内容');
    return 1;
  }
  writeBaseline(baselinePath, corePlan.next);
  writeBaseline(engineBaselinePath, enginePlan.next);
  writeBaseline(snapshotBaselinePath, snapshotPlan.next);
  const action = (plan, baseline) =>
    baseline ? (plan.diff.removed > 0 ? 'tightened' : 'unchanged') : 'seeded';
  console.log(
    `[engine-compat] core baseline ${action(corePlan, coreBaseline)}: ` +
      `identities=${corePlan.next.identities.length} removed=${corePlan.diff.removed} → ${baselinePath}`,
  );
  console.log(
    `[engine-compat] engine-tests baseline ${action(enginePlan, engineBaseline)}: ` +
      `identities=${enginePlan.next.identities.length} removed=${enginePlan.diff.removed} → ${engineBaselinePath}`,
  );
  console.log(
    `[engine-compat] snapshot baseline ${action(snapshotPlan, snapshotBaseline)}: ` +
      `identities=${snapshotPlan.next.identities.length} removed=${snapshotPlan.diff.removed} → ${snapshotBaselinePath}`,
  );
  return 0;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return 0;
  }
  if (args.selftest) {
    const result = runSelftest();
    if (!result.ok) {
      console.error('[engine-compat] selftest 失败：');
      for (const problem of result.problems) console.error(`  ✗ ${problem}`);
      return 1;
    }
    console.log(
      `[engine-compat] selftest OK：findings=${result.findings} ` +
        RULE_NAMES.map((rule) => `${rule}=${result.ruleCounts[rule] ?? 0}`).join(' '),
    );
    return 0;
  }
  if (args.updateBaseline) return updateBaseline(args.root, args.baselinePath);
  return reportScan(args.root, args.baselinePath);
}

const invokedDirectly =
  process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  main()
    .then((code) => {
      if (typeof code === 'number') process.exitCode = code;
    })
    .catch((err) => {
      console.error(`[engine-compat] 失败：${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
}
