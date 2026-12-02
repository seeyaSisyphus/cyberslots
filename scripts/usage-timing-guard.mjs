#!/usr/bin/env node
/**
 * usage-timing-guard — G2 用量生成时长同槽与显式未计时静态守卫（TypeScript AST）。
 *
 * 守护四条结构性不变量（非测试代码，即 `src/` + `mobile/src/`）：
 *   1. 按引擎目录统计 `untimed: 'engine-no-signal'` 数量并按基线棘轮锁死（只减不增）；
 *   2. 禁止在白名单外调用 `usageCheckpointLedger.append`（唯二具名构造入口收口）；
 *   3. 禁止在 `src/main/engine/EngineAdapter.ts` 外重复定义 `InFlightUsageSnapshot` 类型；
 *   4. 禁止在 K3（`ir/` / `turnUsage.ts` / `outputDuration.ts`）外新增私有 `turnDuration*`
 *      或 `backgroundDuration*` 状态字段/变量。
 *
 * 用法：
 *   node scripts/usage-timing-guard.mjs [--report] [--json] [--root <dir>]
 *   node scripts/usage-timing-guard.mjs --update-baseline --reason <理由> [--accept-regression]
 *   node scripts/usage-timing-guard.mjs --selftest
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const __filename = fileURLToPath(import.meta.url);
const ROOT = resolveDir(dirnameOf(__filename), '..');
const BASELINE_REL = 'scripts/usage-timing-baseline.json';
const SCAN_DIRS = ['src', 'mobile/src'];

const CHECKPOINT_APPEND_WHITELIST = new Set([
  'src/main/engine/session/sessionUsageRuntimeCoordinator.ts',
]);
const INFLIGHT_TYPE_OWNER = 'src/main/engine/EngineAdapter.ts';
const DURATION_SHADOW_EXEMPT_PREFIXES = [
  'src/main/engine/ir/',
  'src/main/engine/turnUsage.ts',
  'src/main/engine/outputDuration.ts',
];
const SHADOW_DURATION_RE = /^(?:turnDuration|backgroundDuration)/;
const TRACKED_UNTIMED_REASONS = new Set(['engine-no-signal', 'lost']);
const NON_ENGINE_UNTIMED_EXEMPT_PREFIXES = ['src/main/engine/ir/', 'src/main/engine/plugins/'];

function dirnameOf(p) {
  return path.dirname(p);
}

function resolveDir(a, b) {
  return path.resolve(a, b);
}

function normalizeRel(p) {
  return p.replace(/\\/gu, '/');
}

function isProductFile(rel) {
  if (!/\.(ts|tsx|mts|cts)$/u.test(rel)) return false;
  if (/\.d\.(ts|mts|cts)$/u.test(rel) || /\.(test|spec)\./u.test(rel)) return false;
  return !/(^|\/)(?:__fixtures__|fixtures|node_modules|dist|out)\//u.test(rel);
}

function walkProductFiles(root, rel, out) {
  const abs = path.join(root, rel);
  let entries;
  try {
    entries = readdirSync(abs, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (['node_modules', 'dist', 'out', '.git', 'coverage'].includes(entry.name)) continue;
      walkProductFiles(root, childRel, out);
    } else if (isProductFile(childRel)) {
      out.push(normalizeRel(childRel));
    }
  }
}

export function parseEngineIds(root = ROOT) {
  for (const rel of ['src/shared/domain/engine.ts', 'src/shared/types.ts']) {
    const abs = path.join(root, rel);
    if (!existsSync(abs)) continue;
    const match = /export type EngineId\s*=\s*([^;]+);/u.exec(readFileSync(abs, 'utf8'));
    if (match) {
      return [...match[1].matchAll(/'([a-z][\w-]*)'/gu)].map((m) => m[1]);
    }
  }
  return [];
}

function unwrapExpr(node) {
  let cur = node;
  while (
    cur &&
    (ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isSatisfiesExpression(cur) ||
      ts.isTypeAssertionExpression(cur) ||
      ts.isNonNullExpression(cur))
  ) {
    cur = cur.expression;
  }
  return cur;
}

function propNameText(nameNode) {
  if (!nameNode) return '';
  if (ts.isIdentifier(nameNode) || ts.isStringLiteralLike(nameNode)) return nameNode.text;
  if (ts.isPrivateIdentifier(nameNode)) return nameNode.text.replace(/^#/u, '');
  if (ts.isComputedPropertyName(nameNode)) {
    const inner = unwrapExpr(nameNode.expression);
    if (inner && ts.isStringLiteralLike(inner)) return inner.text;
  }
  return '';
}

function resolveMemberBase(expr, targetName) {
  const cur = unwrapExpr(expr);
  if (!cur) return false;
  if (ts.isIdentifier(cur)) return cur.text === targetName;
  if (ts.isPropertyAccessExpression(cur)) return cur.name.text === targetName;
  if (ts.isElementAccessExpression(cur)) {
    const arg = unwrapExpr(cur.argumentExpression);
    return !!(arg && ts.isStringLiteralLike(arg) && arg.text === targetName);
  }
  return false;
}

function isLedgerAppendRef(expr, ledgerAliases, appendAliases) {
  const cur = unwrapExpr(expr);
  if (!cur) return false;
  if (ts.isIdentifier(cur)) return appendAliases.has(cur.text);
  if (ts.isPropertyAccessExpression(cur)) {
    const base = unwrapExpr(cur.expression);
    if (cur.name.text === 'call' || cur.name.text === 'apply' || cur.name.text === 'bind') {
      return isLedgerAppendRef(base, ledgerAliases, appendAliases);
    }
    if (cur.name.text === 'append') {
      return (
        resolveMemberBase(base, 'usageCheckpointLedger') ||
        (ts.isIdentifier(base) && ledgerAliases.has(base.text))
      );
    }
    return false;
  }
  if (ts.isElementAccessExpression(cur)) {
    const arg = unwrapExpr(cur.argumentExpression);
    const key = arg && ts.isStringLiteralLike(arg) ? arg.text : '';
    const base = unwrapExpr(cur.expression);
    if (key === 'call' || key === 'apply' || key === 'bind') {
      return isLedgerAppendRef(base, ledgerAliases, appendAliases);
    }
    if (key === 'append') {
      return (
        resolveMemberBase(base, 'usageCheckpointLedger') ||
        (ts.isIdentifier(base) && ledgerAliases.has(base.text))
      );
    }
  }
  return false;
}

function isLedgerAppendCallee(callee, ledgerAliases, appendAliases) {
  return isLedgerAppendRef(callee, ledgerAliases, appendAliases);
}

function engineDirOf(relPath, engineSet) {
  const m = /^src\/main\/engine\/([^/]+)\//u.exec(relPath);
  if (!m) return null;
  if (m[1] === 'ompShared' && engineSet.has('omp')) return 'omp';
  return engineSet.has(m[1]) ? m[1] : null;
}

function isNonEngineUntimedProtected(relPath, engineSet) {
  if (!relPath.startsWith('src/main/engine/')) return false;
  if (engineDirOf(relPath, engineSet) !== null) return false;
  return !NON_ENGINE_UNTIMED_EXEMPT_PREFIXES.some((prefix) => relPath === prefix || relPath.startsWith(prefix));
}

function isDurationShadowExempt(relPath) {
  return DURATION_SHADOW_EXEMPT_PREFIXES.some((prefix) => relPath === prefix || relPath.startsWith(prefix));
}

function isUsageInFlightAlias(node) {
  if (!ts.isTypeAliasDeclaration(node)) return false;
  let cur = node.type;
  while (ts.isParenthesizedTypeNode(cur)) cur = cur.type;
  return ts.isTypeReferenceNode(cur) && ts.isIdentifier(cur.typeName) && cur.typeName.text === 'UsageInFlightSnapshot';
}

function lineOf(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

/** 扫描单文件文本并返回四项规则的结构化发现（真实检查与 `--selftest` 共用）。 */
export function scanSource(text, relPath, engineSet) {
  const kind = relPath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, kind);
  const engineId = engineDirOf(relPath, engineSet);
  const protectNonEngineUntimed = isNonEngineUntimedProtected(relPath, engineSet);
  const checkDurationShadow = relPath.startsWith('src/main/engine/') && !isDurationShadowExempt(relPath);

  let untimedCount = 0;
  const nonEngineUntimedViolations = [];
  const appendViolations = [];
  const snapshotTypeDefs = [];
  const shadowViolations = [];

  const stringVarBindings = new Map();
  const ledgerAliases = new Set();
  const appendAliases = new Set();

  const collectBinding = (node) => {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const init = unwrapExpr(node.initializer);
      if (ts.isIdentifier(node.name)) {
        if (init && ts.isStringLiteralLike(init)) {
          stringVarBindings.set(node.name.text, init.text);
        }
        if (init && resolveMemberBase(init, 'usageCheckpointLedger')) {
          ledgerAliases.add(node.name.text);
        }
        if (init && isLedgerAppendRef(init, ledgerAliases, appendAliases)) {
          appendAliases.add(node.name.text);
        }
      } else if (ts.isObjectBindingPattern(node.name) && init) {
        const isLedgerInit =
          resolveMemberBase(init, 'usageCheckpointLedger') ||
          (ts.isIdentifier(init) && ledgerAliases.has(init.text));
        for (const el of node.name.elements) {
          const prop = el.propertyName ? propNameText(el.propertyName) : ts.isIdentifier(el.name) ? el.name.text : '';
          if (isLedgerInit && prop === 'append' && ts.isIdentifier(el.name)) {
            appendAliases.add(el.name.text);
          } else if (prop === 'usageCheckpointLedger' && ts.isIdentifier(el.name)) {
            ledgerAliases.add(el.name.text);
          }
        }
      }
    }
    ts.forEachChild(node, collectBinding);
  };
  collectBinding(sf);

  const untimedReasonOf = (expr) => {
    const val = unwrapExpr(expr);
    if (!val) return '';
    if (ts.isStringLiteralLike(val)) return val.text;
    if (ts.isIdentifier(val)) return stringVarBindings.get(val.text) ?? '';
    return '';
  };

  const visit = (node) => {
    // 1) { untimed: 'engine-no-signal' | 'lost' } 与简写 `{ untimed }`
    let untimedReason = '';
    if (ts.isPropertyAssignment(node) && propNameText(node.name) === 'untimed') {
      untimedReason = untimedReasonOf(node.initializer);
    } else if (ts.isShorthandPropertyAssignment(node) && node.name.text === 'untimed') {
      untimedReason = stringVarBindings.get('untimed') ?? '';
    }
    if (untimedReason && TRACKED_UNTIMED_REASONS.has(untimedReason)) {
      if (engineId !== null) {
        untimedCount += 1;
      } else if (protectNonEngineUntimed) {
        nonEngineUntimedViolations.push(
          `${relPath}:${lineOf(sf, node)}: 引擎子目录外禁止隐式兜底 untimed='${untimedReason}'`,
        );
      }
    }

    // 2) usageCheckpointLedger.append(...)（含 !. / ['append'] / .call / 别名解构）
    if (
      !CHECKPOINT_APPEND_WHITELIST.has(relPath) &&
      ts.isCallExpression(node) &&
      isLedgerAppendCallee(node.expression, ledgerAliases, appendAliases)
    ) {
      appendViolations.push(`${relPath}:${lineOf(sf, node)}: usageCheckpointLedger.append 只允许在 sessionUsageRuntimeCoordinator.ts 调用`);
    }

    // 3) type / interface InFlightUsageSnapshot（EngineAdapter.ts 内必须仅声明 type alias，不可重开 interface）
    if (
      (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) &&
      node.name?.text === 'InFlightUsageSnapshot'
    ) {
      snapshotTypeDefs.push({
        line: `${relPath}:${lineOf(sf, node)}: ${ts.isInterfaceDeclaration(node) ? 'interface' : 'type'} InFlightUsageSnapshot`,
        isOwnerAlias: relPath === INFLIGHT_TYPE_OWNER && isUsageInFlightAlias(node),
      });
    }

    // 4) K3 外私有 turnDuration* / backgroundDuration* 状态字段或变量（含 #private / 函数 / 字符串键）
    if (checkDurationShadow) {
      let identName = '';
      if (
        (ts.isVariableDeclaration(node) ||
          ts.isPropertyDeclaration(node) ||
          ts.isPropertySignature(node) ||
          ts.isParameter(node) ||
          ts.isGetAccessorDeclaration(node) ||
          ts.isSetAccessorDeclaration(node))
      ) {
        identName = propNameText(node.name);
      } else if (ts.isPropertyAssignment(node)) {
        identName = propNameText(node.name);
      } else if (ts.isFunctionDeclaration(node) && node.name) {
        identName = node.name.text;
      } else if (ts.isMethodDeclaration(node)) {
        const methodName = propNameText(node.name);
        if (
          SHADOW_DURATION_RE.test(methodName) &&
          !(relPath === 'src/main/engine/codex/codexTurnStream.ts' && methodName === 'turnDurationMs')
        ) {
          identName = methodName;
        }
      }
      if (identName && SHADOW_DURATION_RE.test(identName)) {
        shadowViolations.push(
          `${relPath}:${lineOf(sf, node)}: 禁止在 K3 外新增私有时长状态/字段「${identName}」`,
        );
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
  return {
    engineId,
    untimedCount,
    nonEngineUntimedViolations,
    appendViolations,
    snapshotTypeDefs,
    shadowViolations,
  };
}

export function scanRepo(root = ROOT) {
  const engineIds = parseEngineIds(root);
  if (engineIds.length === 0) {
    throw new Error('无法从 src/shared/domain/engine.ts / src/shared/types.ts 解析 EngineId 列表');
  }
  const engineSet = new Set(engineIds);
  const counts = Object.fromEntries(engineIds.map((id) => [id, 0]));

  const files = [];
  for (const dir of SCAN_DIRS) walkProductFiles(root, dir, files);
  files.sort();

  const nonEngineUntimedViolations = [];
  const appendViolations = [];
  const snapshotTypeDefs = [];
  const shadowViolations = [];

  for (const rel of files) {
    const text = readFileSync(path.join(root, rel), 'utf8');
    const hit = scanSource(text, rel, engineSet);
    if (hit.engineId !== null) {
      counts[hit.engineId] = (counts[hit.engineId] ?? 0) + hit.untimedCount;
    }
    nonEngineUntimedViolations.push(...hit.nonEngineUntimedViolations);
    appendViolations.push(...hit.appendViolations);
    snapshotTypeDefs.push(...hit.snapshotTypeDefs);
    shadowViolations.push(...hit.shadowViolations);
  }

  return {
    engineIds,
    fileCount: files.length,
    counts,
    nonEngineUntimedViolations,
    appendViolations,
    snapshotTypeDefs,
    shadowViolations,
  };
}

export function evaluateUsageTiming(root = ROOT) {
  const scan = scanRepo(root);
  const violations = [
    ...scan.nonEngineUntimedViolations,
    ...scan.appendViolations,
    ...scan.shadowViolations,
  ];

  // InFlightUsageSnapshot 唯一真源（EngineAdapter.ts 最多 1 处，且必须是 type alias）
  const externalDefs = scan.snapshotTypeDefs.filter((entry) => !entry.line.startsWith(`${INFLIGHT_TYPE_OWNER}:`));
  if (externalDefs.length > 0) {
    violations.push(...externalDefs.map((d) => `重复定义 InFlightUsageSnapshot：${d.line}`));
  }
  const ownerDefs = scan.snapshotTypeDefs.filter((entry) => entry.line.startsWith(`${INFLIGHT_TYPE_OWNER}:`));
  if (ownerDefs.length > 1) {
    violations.push(`EngineAdapter.ts 存在多于 1 处 InFlightUsageSnapshot 定义（${ownerDefs.length}）`);
  }
  for (const ownerDef of ownerDefs) {
    if (!ownerDef.isOwnerAlias) {
      violations.push(`EngineAdapter.ts 必须以 type alias 透传 UsageInFlightSnapshot：${ownerDef.line}`);
    }
  }

  const baselineAbs = path.join(root, BASELINE_REL);
  let baseline = null;
  if (!existsSync(baselineAbs)) {
    violations.push(`缺少基线文件 ${BASELINE_REL}`);
  } else {
    try {
      baseline = JSON.parse(readFileSync(baselineAbs, 'utf8'));
    } catch (err) {
      violations.push(`基线文件 ${BASELINE_REL} JSON 解析失败：${err.message}`);
    }
  }

  const tightened = [];
  if (baseline && typeof baseline === 'object' && baseline.counts && typeof baseline.counts === 'object') {
    for (const [engine, count] of Object.entries(scan.counts)) {
      if (!Object.hasOwn(baseline.counts, engine)) {
        if (count > 0) {
          violations.push(`引擎「${engine}」未在 ${BASELINE_REL} 登记且存在 untimed='engine-no-signal' (${count})`);
        }
        continue;
      }
      const allowed = Number(baseline.counts[engine]);
      if (!Number.isFinite(allowed) || allowed < 0) {
        violations.push(`${BASELINE_REL} counts.${engine} 非法：${baseline.counts[engine]}`);
        continue;
      }
      if (count > allowed) {
        violations.push(
          `引擎「${engine}」untimed='engine-no-signal' 计数上升（${allowed} → ${count}），禁止绕过 G1/G2 扩大未计时口径`,
        );
      } else if (count < allowed) {
        tightened.push(`${engine}: ${allowed} → ${count}`);
      }
    }
  } else if (baseline) {
    violations.push(`基线文件 ${BASELINE_REL} 缺少 counts 对象`);
  }

  return { scan, baseline, violations, tightened };
}

function cmdSelftest() {
  const problems = [];

  // 1) 单文件 AST 规则正反例（exact count 校验）
  const engineSet = new Set(['omp', 'pi', 'claude']);
  const cases = [
    {
      name: '★ engine-no-signal 正例（含 as const 与普通字面量）',
      rel: 'src/main/engine/pi/piAdapterEvents.ts',
      src: `const a = { timing: { untimed: 'engine-no-signal' as const } }; const b = { timing: { untimed: 'engine-no-signal' } };`,
      check: (r) => r.untimedCount === 2,
    },
    {
      name: '注释或 ' + "'n/a'" + ' 不计入 engine-no-signal',
      rel: 'src/main/engine/pi/piAdapterEvents.ts',
      src: `// untimed: 'engine-no-signal'\nconst a = { timing: { untimed: 'n/a' } };`,
      check: (r) => r.untimedCount === 0,
    },
    {
      name: '★ 白名单外调用 usageCheckpointLedger.append 必报',
      rel: 'src/main/engine/SessionManager.ts',
      src: `this.host.usageCheckpointLedger.append('s', 'omp', []);`,
      check: (r) => r.appendViolations.length === 1,
    },
    {
      name: '白名单内 sessionUsageRuntimeCoordinator 调用 append 放行',
      rel: 'src/main/engine/session/sessionUsageRuntimeCoordinator.ts',
      src: `this.host.usageCheckpointLedger.append('s', 'omp', []);`,
      check: (r) => r.appendViolations.length === 0,
    },
    {
      name: '★ 重复定义 InFlightUsageSnapshot 必报',
      rel: 'src/main/engine/foo.ts',
      src: `export interface InFlightUsageSnapshot { a: number; }`,
      check: (r) => r.snapshotTypeDefs.length === 1,
    },
    {
      name: '★ K3 外新增 turnDurationObservedMs / backgroundDurationMs 状态必报',
      rel: 'src/main/engine/omp/ompTurnLifecycle.ts',
      src: `class X { private turnDurationObservedMs = 0; } let backgroundDurationMs = 1;`,
      check: (r) => r.shadowViolations.length === 2,
    },
    {
      name: 'K3（ir/）内定义不报，codexTurnStream turnDurationMs 方法不报，注释不报',
      rel: 'src/main/engine/ir/usageKernel.ts',
      src: `let backgroundDurationMs = 1;`,
      check: (r) => r.shadowViolations.length === 0,
    },
    {
      name: 'codexTurnStream.ts private turnDurationMs() 方法不报',
      rel: 'src/main/engine/codex/codexTurnStream.ts',
      src: `class C { private turnDurationMs() { return 1; } }`,
      check: (r) => r.shadowViolations.length === 0,
    },
    {
      name: '★ 绕过检查：简写 { untimed } 与 lost 变量必计入',
      rel: 'src/main/engine/pi/piAdapterEvents.ts',
      src: `const untimed = 'engine-no-signal'; const r = 'lost'; const a = { untimed }; const b = { untimed: r };`,
      check: (r) => r.untimedCount === 2,
    },
    {
      name: '★ 绕过检查：非引擎目录隐式 engine-no-signal 必报',
      rel: 'src/main/engine/turnUsage.ts',
      src: `const d = { untimed: 'engine-no-signal' };`,
      check: (r) => r.nonEngineUntimedViolations.length === 1,
    },
    {
      name: '★ 绕过检查：usageCheckpointLedger!.append / 解构别名 / .call 必报',
      rel: 'src/main/engine/SessionManager.ts',
      src: `this.host.usageCheckpointLedger!.append('s', 'omp', []); const { append } = this.host.usageCheckpointLedger; append('s', 'omp', []); const { usageCheckpointLedger: l } = this.host; l.append('s', 'omp', []); this.host.usageCheckpointLedger['append'].call(null, 's', 'omp', []);`,
      check: (r) => r.appendViolations.length === 4,
    },
    {
      name: '★ 绕过检查：#private 字段与 function turnDurationFoo() 必报',
      rel: 'src/main/engine/omp/ompTurnLifecycle.ts',
      src: `class X { #turnDurationMs = 0; ['backgroundDurationCap'] = 1; } function turnDurationHelper() { return 0; }`,
      check: (r) => r.shadowViolations.length === 3,
    },
  ];

  for (const c of cases) {
    const res = scanSource(c.src, c.rel, engineSet);
    if (!c.check(res)) {
      problems.push(`单文件用例「${c.name}」不符合预期：${JSON.stringify(res)}`);
    }
  }

  // 2) 完整仓库级基线棘轮正/反例（临时目录）
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'cs-usage-timing-guard-'));
  const put = (rel, content) => {
    const abs = path.join(tmp, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  };
  try {
    put('src/shared/domain/engine.ts', `export type EngineId = 'omp' | 'pi';\n`);
    put('src/main/engine/EngineAdapter.ts', `export type InFlightUsageSnapshot = UsageInFlightSnapshot;\n`);
    put('src/main/engine/omp/ompTurn.ts', `const t = { untimed: 'engine-no-signal' };\n`);
    put('src/main/engine/pi/piTurn.ts', `export const x = 1;\n`);
    put(
      BASELINE_REL,
      JSON.stringify({
        counts: { omp: 1, pi: 0 },
        history: [{ date: '2026-01-01', total: 1, reason: 'seed' }],
      }),
    );

    const clean = evaluateUsageTiming(tmp);
    if (clean.violations.length !== 0) {
      problems.push(`干净合成仓库误报：${clean.violations.join('；')}`);
    }

    // 反例 A：引擎新增 untimed 计数超过基线
    put('src/main/engine/pi/piTurn.ts', `const t = { untimed: 'engine-no-signal' };\n`);
    const expanded = evaluateUsageTiming(tmp);
    if (!expanded.violations.some((v) => v.includes('pi') && v.includes('上升'))) {
      problems.push('合成仓库 pi untimed 上升未被检出');
    }

    // 收紧：counts 低于基线应通过且提示 tightened
    put('src/main/engine/pi/piTurn.ts', `export const x = 1;\n`);
    put('src/main/engine/omp/ompTurn.ts', `export const x = 1;\n`);
    const tightened = evaluateUsageTiming(tmp);
    if (tightened.violations.length !== 0 || tightened.tightened.length !== 1) {
      problems.push(`收紧用例失败：violations=${tightened.violations.join(';')} tightened=${tightened.tightened.join(';')}`);
    }

    // 反例 B：重复定义 InFlightUsageSnapshot
    put('src/main/engine/omp/ompTurn.ts', `export interface InFlightUsageSnapshot { a: number }\n`);
    const dupSnap = evaluateUsageTiming(tmp);
    if (!dupSnap.violations.some((v) => v.includes('InFlightUsageSnapshot'))) {
      problems.push('重复定义 InFlightUsageSnapshot 未被检出');
    }

    // 反例 C：白名单外调用 usageCheckpointLedger.append + 私有 backgroundDuration
    put(
      'src/main/engine/omp/ompTurn.ts',
      `class C { private backgroundDurationObserved = 0; }\nledger.usageCheckpointLedger.append('s', 'omp', []);\n`,
    );
    const appendAndShadow = evaluateUsageTiming(tmp);
    if (
      !appendAndShadow.violations.some((v) => v.includes('usageCheckpointLedger.append')) ||
      !appendAndShadow.violations.some((v) => v.includes('backgroundDurationObserved'))
    ) {
      problems.push(`白名单外 append / 私有 duration shadow 未被检出：${appendAndShadow.violations.join('；')}`);
    }
    // 反例 D：EngineAdapter.ts 重开 interface 或内联字面量类型而非透传 UsageInFlightSnapshot 必报
    put('src/main/engine/omp/ompTurn.ts', `export const x = 1;\n`);
    put('src/main/engine/EngineAdapter.ts', `export interface InFlightUsageSnapshot { a: number }\n`);
    const ifaceOwner = evaluateUsageTiming(tmp);
    if (!ifaceOwner.violations.some((v) => v.includes('UsageInFlightSnapshot'))) {
      problems.push('EngineAdapter.ts 重开 interface InFlightUsageSnapshot 未被检出');
    }
    put('src/main/engine/EngineAdapter.ts', `export type InFlightUsageSnapshot = { a: number };\n`);
    const inlineOwner = evaluateUsageTiming(tmp);
    if (!inlineOwner.violations.some((v) => v.includes('UsageInFlightSnapshot'))) {
      problems.push('EngineAdapter.ts 内联 type InFlightUsageSnapshot = { ... } 未被检出');
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  if (problems.length > 0) {
    console.error(`usage-timing-guard --selftest 失败（${problems.length}）：`);
    for (const p of problems) console.error(`  ✗ ${p}`);
    process.exit(1);
  }
  console.log('usage-timing-guard --selftest 通过：AST 4 项规则与基线棘轮正/反例均符合预期。');
}

function parseCli(argv) {
  let root = ROOT;
  let selftest = false;
  let report = false;
  let json = false;
  let updateBaseline = false;
  let acceptRegression = false;
  let reason = '';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--selftest') selftest = true;
    else if (arg === '--report') report = true;
    else if (arg === '--json') json = true;
    else if (arg === '--update-baseline') updateBaseline = true;
    else if (arg === '--accept-regression') acceptRegression = true;
    else if (arg === '--reason') reason = String(argv[++i] ?? '');
    else if (arg.startsWith('--reason=')) reason = arg.slice('--reason='.length);
    else if (arg === '--root') root = resolveDir(process.cwd(), String(argv[++i] ?? ''));
    else if (arg.startsWith('--root=')) root = resolveDir(process.cwd(), arg.slice('--root='.length));
    else if (arg !== '--') throw new Error(`未知参数：${arg}`);
  }
  return { root, selftest, report, json, updateBaseline, acceptRegression, reason };
}

function main() {
  const args = parseCli(process.argv.slice(2));
  if (args.selftest) {
    cmdSelftest();
    return;
  }

  if (args.updateBaseline) {
    if (!args.reason.trim()) {
      console.error('usage-timing-guard: --update-baseline 必须带 --reason <理由>');
      process.exit(2);
    }
    const scan = scanRepo(args.root);
    const structural = [
      ...scan.nonEngineUntimedViolations,
      ...scan.appendViolations,
      ...scan.shadowViolations,
      ...scan.snapshotTypeDefs
        .filter((d) => !d.line.startsWith(`${INFLIGHT_TYPE_OWNER}:`) || !d.isOwnerAlias)
        .map((d) => d.line),
    ];
    if (structural.length > 0) {
      console.error('usage-timing-guard: 存在结构性违规，拒绝更新基线：');
      for (const s of structural) console.error(`  ${s}`);
      process.exit(1);
    }
    const baselineAbs = path.join(args.root, BASELINE_REL);
    const prev = existsSync(baselineAbs) ? JSON.parse(readFileSync(baselineAbs, 'utf8')) : { counts: {}, history: [] };
    if (!args.acceptRegression && prev.counts) {
      const regressions = [];
      for (const [k, v] of Object.entries(scan.counts)) {
        if (k in prev.counts && v > Number(prev.counts[k])) regressions.push(`${k}: ${prev.counts[k]} → ${v}`);
      }
      if (regressions.length > 0) {
        console.error(`usage-timing-guard: 拒绝基线膨胀（${regressions.join(', ')}），确需扩债请加 --accept-regression`);
        process.exit(1);
      }
    }
    const total = Object.values(scan.counts).reduce((sum, v) => sum + v, 0);
    const next = {
      counts: scan.counts,
      history: [
        ...(Array.isArray(prev.history) ? prev.history : []),
        { date: new Date().toISOString().slice(0, 10), total, reason: args.reason.trim() },
      ],
    };
    writeFileSync(baselineAbs, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    console.log(`usage-timing-guard: 基线已写入 ${BASELINE_REL}（总计 ${total}：${JSON.stringify(scan.counts)}）`);
    return;
  }

  const res = evaluateUsageTiming(args.root);
  if (args.json) {
    console.log(JSON.stringify({
      ok: res.violations.length === 0,
      fileCount: res.scan.fileCount,
      counts: res.scan.counts,
      tightened: res.tightened,
      violations: res.violations,
    }, null, 2));
  } else if (args.report) {
    console.log(`[usage-timing] 扫描 ${res.scan.fileCount} 个产品文件：${JSON.stringify(res.scan.counts)}`);
    if (res.tightened.length) console.log(`  可收紧：${res.tightened.join(', ')}`);
    if (res.violations.length) {
      for (const v of res.violations) console.log(`  ✗ ${v}`);
    }
    return;
  }

  if (res.violations.length > 0) {
    console.error(`usage-timing-guard: 发现 ${res.violations.length} 项违规：`);
    for (const v of res.violations) console.error(`  ✗ ${v}`);
    process.exit(1);
  }
  if (!args.json) {
    const total = Object.values(res.scan.counts).reduce((sum, v) => sum + v, 0);
    const suffix = res.tightened.length > 0 ? `；可收紧基线（${res.tightened.join(', ')}）` : '';
    console.log(`usage-timing-guard: OK（${res.scan.fileCount} 个文件，untimed=${total}${suffix}）`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
