#!/usr/bin/env node
/** 基线/白名单注册、结构与防膨胀判据自检（真实回归拦截由 commit-msg / land 执行）。 */
import { copyFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditBaselineRegistry, detectBaselineRegression, REGISTERED_BASELINE_SCHEMAS, validateBaselineDocument } from './lib/baselineDiff.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
function parseArgs(argv) {
  let root = ROOT;
  let json = false;
  let selftest = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') {
      if (!argv[++i]) throw new Error('--root 缺少目录参数');
      root = resolve(argv[i]);
    } else if (arg.startsWith('--root=')) root = resolve(arg.slice(7));
    else if (arg === '--json') json = true;
    else if (arg === '--selftest') selftest = true;
    else if (arg === '--help' || arg === '-h') {
      console.log('用法：node scripts/baseline-ratchet-guard.mjs [--root <dir>] [--json] [--selftest]');
      return null;
    } else if (arg !== '--') throw new Error(`未知参数：${arg}`);
  }
  return { root, json, selftest };
}

function selftest() {
  const failures = [];
  const real = auditBaselineRegistry(ROOT);
  if (real.problems.length) failures.push(`真实仓库基线注册/结构校验失败：${real.problems.join('；')}`);
  const tmp = mkdtempSync(join(tmpdir(), 'cs-baseline-ratchet-'));
  try {
    mkdirSync(join(tmp, 'scripts'), { recursive: true });
    writeFileSync(join(tmp, 'scripts/foo-baseline.json'), '{}\n');
    if (!auditBaselineRegistry(tmp).problems.some((p) => p.includes('foo-baseline.json'))) failures.push('未登记新基线未被检出');
    for (const rel of Object.keys(REGISTERED_BASELINE_SCHEMAS)) {
      const src = join(ROOT, rel);
      const dst = join(tmp, rel);
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(src, dst);
    }
    rmSync(join(tmp, 'scripts/deps-baseline.json'));
    if (!auditBaselineRegistry(tmp).problems.some((p) => p.includes('已登记但磁盘不存在'))) failures.push('磁盘缺失的注册项未被检出');

    const tightening = [
      ['scripts/oxlint-baseline.json', { violations: [{ path: 'a.ts', rule: 'r', count: 2 }] }, { violations: [{ path: 'a.ts', rule: 'r', count: 1 }] }],
      ['scripts/deps-baseline.json', { violations: [{ file: 'a' }], cycles: [['a', 'b']] }, { violations: [], cycles: [] }],
      ['scripts/arch-budget-baseline.json', { policy: { maxBranches: 400, maxStatements: 2000, maxBytes: 200000 }, grandfathered: { 'a.ts': { branches: 401, statements: 10, bytes: 20 } } }, { policy: { maxBranches: 400, maxStatements: 2000, maxBytes: 200000 }, grandfathered: {} }],
      ['scripts/engine-lifecycle-bypass-baseline.json', { files: { 'a.ts': { raw: 2 } }, reason: 'fixture' }, { files: {}, reason: 'tighten' }],
      ['scripts/airspace-allowlist.json', { entries: [{ file: 'a', reason: 'old' }] }, { entries: [] }],
      ['scripts/coverage-baseline.json', { partitions: { 'src/main': { percent: 70 } } }, { partitions: { 'src/main': { percent: 72 } } }],
      ['scripts/engine-onboarding-baseline.json', { recordEngineIdFiles: ['a.test.ts'] }, { recordEngineIdFiles: ['a.test.ts', 'b.test.ts'] }],
      ['scripts/rpc-wire-baseline.json', { unresolvedCalls: 1, staleTimeoutKeys: 0, unresolvedCallKeys: ['a'], staleTimeoutKeyNames: [], missingMethods: [], missingEvents: [] }, { unresolvedCalls: 0, staleTimeoutKeys: 0, unresolvedCallKeys: [], staleTimeoutKeyNames: [], missingMethods: [], missingEvents: [] }],
    ];
    for (const [rel, before, after] of tightening) {
      const got = detectBaselineRegression(rel, before, after);
      if (got.length) failures.push(`收紧被误报 ${rel}：${got.join('；')}`);
    }
    const extraTightening = [
      ['scripts/airspace-baseline.json', { entries: [{ signature: 'a', count: 2 }] }, { entries: [{ signature: 'a', count: 1 }] }],
      ['scripts/contract-verify-baseline.json', { unbound: [1], weakLegacy: [2] }, { unbound: [], weakLegacy: [] }],
      ['scripts/coverage-desktop-baseline.json', { base: { 'src/main': 70 }, policy: { maxCoverageByDir: { 'src/main': 70 } } }, { base: { 'src/main': 72 }, policy: { maxCoverageByDir: { 'src/main': 72 } } }],
      ['scripts/engine-capability-scenario-baseline.json', { totalGaps: 2, byEngine: { kimi: 2 } }, { totalGaps: 1, byEngine: { kimi: 1 } }],
      ['scripts/engine-compatibility-baseline.json', { identities: [{ file: 'a', hash: 'x' }] }, { identities: [] }],
      ['scripts/engine-contract-binding-baseline.json', { unbound: ['447'] }, { unbound: [] }],
      ['scripts/engine-fixture-baseline.json', { base: 'a'.repeat(40), reason: 'old' }, { base: 'b'.repeat(40), reason: 'fixture repair' }],
      ['scripts/engine-literals-baseline.json', { counts: { kimi: 2 }, history: [{ total: 2 }] }, { counts: {}, history: [{ total: 0 }] }],
      ['scripts/tracked-artifacts-baseline.json', { violations: [{ path: 'a', rule: 'probe' }] }, { violations: [] }],
      ['scripts/engine-capability-evidence-baseline.json', { unproven: ['a.b', 'c.d'] }, { unproven: ['a.b'] }],
      ['scripts/perf-hygiene-baseline.json', { entries: [{ path: 'a.ts', rule: 'P1', signature: 'x', count: 2 }], maxAllowDirectives: 2 }, { entries: [{ path: 'a.ts', rule: 'P1', signature: 'x', count: 1 }], maxAllowDirectives: 1 }],
      ['scripts/perf-hygiene-exemptions.json', { entries: [{ path: 'a.ts', rule: 'P1', signature: 'x', owner: 'me', reason: 'migration', expiresAt: '2099-01-01' }] }, { entries: [] }],
      ['scripts/perf-envelope-baseline.json', { metrics: { projectorSetCalls: 2 }, history: [] }, { metrics: { projectorSetCalls: 1 }, history: [] }],
      ['scripts/arch-hub-baseline.json', { sessionUiStateMaxFields: 23, chatStoreMaxBytes: 100, history: [] }, { sessionUiStateMaxFields: 22, chatStoreMaxBytes: 90, history: [] }],
    ];
    for (const [rel, before, after] of extraTightening) {
      const got = detectBaselineRegression(rel, before, after);
      if (got.length) failures.push(`额外族收紧被误报 ${rel}：${got.join('；')}`);
    }
    const regressions = [
      ['scripts/oxlint-baseline.json', { violations: [] }, { violations: [{ path: 'a.ts', rule: 'r', count: 1 }] }],
      ['scripts/deps-baseline.json', { violations: [], cycles: [] }, { violations: [{ file: 'a' }], cycles: [] }],
      ['scripts/arch-budget-baseline.json', { policy: { maxBranches: 400 }, grandfathered: {} }, { policy: { maxBranches: 401 }, grandfathered: {} }],
      ['scripts/engine-lifecycle-bypass-baseline.json', { files: { 'a.ts': { raw: 1 } } }, { files: { 'a.ts': { raw: 2 } } }],
      ['scripts/airspace-allowlist.json', { entries: [] }, { entries: [{ file: 'a', reason: 'new' }] }],
      ['scripts/coverage-baseline.json', { partitions: { 'src/main': { percent: 70 } } }, { partitions: { 'src/main': { percent: 69 } } }],
      ['scripts/engine-onboarding-baseline.json', { recordEngineIdFiles: ['a.test.ts'] }, { recordEngineIdFiles: [] }],
      ['scripts/rpc-wire-baseline.json', { unresolvedCalls: 0 }, { unresolvedCalls: 1 }],
      ['scripts/oxlint-baseline.json', { violations: [] }, null],
      ['scripts/engine-capability-evidence-baseline.json', { unproven: ['a.b'] }, { unproven: ['a.b', 'x.y'] }],
      ['scripts/engine-capability-evidence-baseline.json', { unproven: ['a.b'] }, { unproven: 'not-an-array' }],
      ['scripts/engine-capability-evidence-baseline.json', null, { unproven: ['a.b'] }],
      ['scripts/engine-capability-evidence-baseline.json', { unproven: [] }, { unproven: [], contradictions: ['kimi.totalTokens'] }],
      ['scripts/engine-capability-evidence-baseline.json', { unproven: [] }, { unproven: [], contradictions: 'bad' }],
      ['scripts/engine-capability-evidence-baseline.json', { unproven: [] }, { unproven: [], contradictions: {} }],
      ['scripts/perf-hygiene-baseline.json', { entries: [] }, { entries: [{ path: 'a.ts', rule: 'P1', signature: 'x', count: 1 }] }],
      ['scripts/perf-hygiene-baseline.json', { entries: [], maxAllowDirectives: 1 }, { entries: [], maxAllowDirectives: 2 }],
      ['scripts/perf-hygiene-exemptions.json', { entries: [] }, { entries: [{ path: 'a.ts', rule: 'P1', signature: 'x', owner: 'me', reason: 'migration', expiresAt: '2099-01-01' }] }],
      ['scripts/perf-envelope-baseline.json', { metrics: { projectorSetCalls: 1 }, history: [] }, { metrics: { projectorSetCalls: 2 }, history: [] }],
      ['scripts/arch-hub-baseline.json', { sessionUiStateMaxFields: 23, chatStoreMaxBytes: 100, history: [] }, { sessionUiStateMaxFields: 24, chatStoreMaxBytes: 100, history: [] }],
    ];
    for (const [rel, before, after] of regressions) {
      if (!detectBaselineRegression(rel, before, after).length) failures.push(`膨胀/删除未被阻断 ${rel}`);
    }
    if (!detectBaselineRegression('scripts/perf-envelope-baseline.json', { metrics: { a: 1, b: 1 }, history: [] }, { metrics: { a: 1 }, history: [] }).length) {
      failures.push('删除包络指标键未被拦截');
    }
    if (!validateBaselineDocument('scripts/perf-envelope-baseline.json', { metrics: { a: 3 }, history: [{ metric: 'a', reason: 'bad', before: 0, after: 2 }] }).length) {
      failures.push('包络 history 与 metrics 不一致未被拦截');
    }
    if (validateBaselineDocument('scripts/perf-envelope-baseline.json', { metrics: { a: 1 }, history: [{ metric: 'a', reason: 'tighten', before: 0, after: 2 }] }).length) {
      failures.push('包络合法收紧被误报');
    }
    if (!detectBaselineRegression('scripts/perf-hygiene-baseline.json', null, { entries: [], maxAllowDirectives: 1 }).length) {
      failures.push('新建基线携带 maxAllowDirectives 上限未被拦截');
    }
    if (detectBaselineRegression('scripts/engine-capability-evidence-baseline.json', null, { unproven: [] }).length) {
      failures.push('新建零债务 capability-evidence 基线被误报');
    }
    if (!detectBaselineRegression('scripts/perf-hygiene-baseline.json', null, { entries: [{ path: 'a.ts', rule: 'P1', signature: 'x', count: 1, reason: 'legacy debt' }] }).length) {
      failures.push('新建非零 perf-hygiene 基线未被拦截');
    }
    for (const badDoc of [
      { unproven: [], contradictions: ['kimi.totalTokens'] },
      { unproven: [], contradictions: 'bad' },
      { unproven: [], contradictions: {} },
      { unproven: [], contradictions: 1 },
    ]) {
      if (!validateBaselineDocument('scripts/engine-capability-evidence-baseline.json', badDoc).length) {
        failures.push(`畸形/非空 contradictions 未被 validateBaselineDocument 拦截：${JSON.stringify(badDoc)}`);
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  if (failures.length) {
    for (const f of failures) console.error(`[baseline-ratchet selftest] FAIL: ${f}`);
    return 1;
  }
  console.log(`[baseline-ratchet] selftest OK（真仓 ${real.scannedCount} 个文件 + 未登记/失效注册 + 8 族收紧放行/膨胀阻断 + 删除拦截）`);
  return 0;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts) return;
  if (opts.selftest) process.exit(selftest());
  const result = auditBaselineRegistry(opts.root);
  if (opts.json) console.log(JSON.stringify({ ok: result.problems.length === 0, ...result }, null, 2));
  else if (result.problems.length === 0) console.log(`[baseline-ratchet] OK（扫描 ${result.scannedCount} 个基线/白名单文件，注册表 ${result.registeredCount}/${result.scannedCount} 零漏管，结构与账本校验全部通过）`);
  else {
    console.error(`[baseline-ratchet] 失败（${result.problems.length} 项）：`);
    for (const p of result.problems) console.error(`  ✗ ${p}`);
  }
  process.exit(result.problems.length ? 1 : 0);
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  try { main(); } catch (err) { console.error(`[baseline-ratchet] ${err.message}`); process.exit(2); }
}
