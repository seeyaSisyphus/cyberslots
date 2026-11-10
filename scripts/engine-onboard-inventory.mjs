#!/usr/bin/env node
/**
 * engine-onboard-inventory — 接新引擎的注册面盘点 + 棘轮守卫。
 *
 * 背景：接一个引擎曾横跨 175 个文件，真正的问题是「注册面散落在全栈，没人能一眼
 * 看全」。manifest 化被否掉后，退而求其次：把所有 `Record<EngineId, …>` 注册面
 * 盘成清单，存量记基线，**只减不增**。新增注册面必须显式更新基线并说明理由，
 * 避免下一次接引擎又变成「grep 全仓、漏一处就静默少一块 UI」。
 *
 * 用法：
 *   node scripts/engine-onboard-inventory.mjs            # 守卫（基线漂移即红）
 *   node scripts/engine-onboard-inventory.mjs --report   # 只盘点，不判红
 *   node scripts/engine-onboard-inventory.mjs --update-baseline
 *   node scripts/engine-onboard-inventory.mjs --json
 *   node scripts/engine-onboard-inventory.mjs --selftest
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const BASELINE = join(HERE, 'engine-onboarding-baseline.json');
const SCAN_ROOTS = ['src', 'mobile/src', 'test'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'dist-new', 'out', 'coverage', '.git', '.dev', 'logs']);

export const SURFACE_PATTERNS = Object.freeze({
  'record-engineid': /Record<\s*EngineId\b/gu,
  'capability-table': /\bENGINE_CAPABILITIES\b/gu,
  'engine-branch': /\b(?:engine|engineId)\s*===\s*['"]/gu,
});

/** 单文件文本 → 各注册面命中次数（纯函数，selftest 直接钉）。 */
export function classifySource(text) {
  const counts = {};
  for (const [name, pattern] of Object.entries(SURFACE_PATTERNS)) {
    const matches = String(text).match(pattern);
    if (matches !== null) counts[name] = matches.length;
  }
  return counts;
}

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(join(dir, entry.name), out);
    } else if (entry.isFile() && /\.(ts|tsx|mts|cts)$/u.test(entry.name)) {
      out.push(join(dir, entry.name));
    }
  }
  return out;
}

/** 全仓盘点。返回按文件聚合的注册面，以及 `Record<EngineId>` 文件集合。 */
export function inventory(root = ROOT) {
  const files = [];
  for (const scanRoot of SCAN_ROOTS) walk(join(root, scanRoot), files);
  const surfaces = [];
  for (const file of files.sort()) {
    const text = readFileSync(file, 'utf8');
    const counts = classifySource(text);
    if (Object.keys(counts).length === 0) continue;
    surfaces.push({ file: relative(root, file).replace(/\\/gu, '/'), counts });
  }
  return {
    generatedAt: new Date().toISOString(),
    files: surfaces,
    recordEngineIdFiles: surfaces
      .filter((item) => item.counts['record-engineid'] !== undefined)
      .map((item) => item.file),
  };
}

export function compareBaseline(currentFiles, baselineFiles) {
  const baseline = new Set(baselineFiles);
  const current = new Set(currentFiles);
  return {
    added: [...current].filter((file) => !baseline.has(file)).sort(),
    removed: [...baseline].filter((file) => !current.has(file)).sort(),
  };
}

function loadBaseline() {
  try {
    return JSON.parse(readFileSync(BASELINE, 'utf8'));
  } catch {
    return { version: 1, recordEngineIdFiles: [] };
  }
}

function grouping(report) {
  const byDir = new Map();
  for (const item of report.files) {
    const dir = item.file.split('/').slice(0, 2).join('/');
    byDir.set(dir, (byDir.get(dir) ?? 0) + 1);
  }
  return [...byDir.entries()].sort((a, b) => b[1] - a[1]);
}

export function formatReport(report, drift) {
  const lines = [
    '# 引擎注册面盘点',
    '',
    `- 有注册面的文件：${report.files.length}`,
    `- \`Record<EngineId>\` 文件：${report.recordEngineIdFiles.length}`,
    '',
    '| 目录 | 文件数 |',
    '| --- | --- |',
    ...grouping(report).map(([dir, count]) => `| ${dir} | ${count} |`),
  ];
  if (drift !== undefined) {
    lines.push('', '## 基线漂移', '');
    if (drift.added.length === 0 && drift.removed.length === 0) lines.push('基线一致。');
    for (const file of drift.added) lines.push(`- 新增：\`${file}\`（请先考虑并入既有注册表，再 --update-baseline）`);
    for (const file of drift.removed) lines.push(`- 消失：\`${file}\`（确认已删除后 --update-baseline 收紧基线）`);
  }
  return lines.join('\n');
}

export function parseArgs(argv) {
  const args = { json: false, report: false, updateBaseline: false, selftest: false, help: false };
  for (const flag of argv) {
    if (flag === '--json') args.json = true;
    else if (flag === '--report') args.report = true;
    else if (flag === '--update-baseline') args.updateBaseline = true;
    else if (flag === '--selftest') args.selftest = true;
    else if (flag === '--help' || flag === '-h') args.help = true;
    else throw new Error(`未知参数：${flag}`);
  }
  return args;
}

function selftest() {
  const assert = (condition, message) => {
    if (!condition) throw new Error(message);
  };
  const counts = classifySource(
    "const A: Record<EngineId, string> = {};\nif (engine === 'kimi') {}\nENGINE_CAPABILITIES;",
  );
  assert(counts['record-engineid'] === 1, 'Record<EngineId> 未识别');
  assert(counts['engine-branch'] === 1, 'engine 分支未识别');
  assert(counts['capability-table'] === 1, '能力表未识别');
  assert(Object.keys(classifySource('const x = 1;')).length === 0, '无关文本不应命中');

  const drift = compareBaseline(['a.ts', 'b.ts'], ['b.ts', 'c.ts']);
  assert(drift.added.join(',') === 'a.ts', 'added 判定错误');
  assert(drift.removed.join(',') === 'c.ts', 'removed 判定错误');

  const markdown = formatReport(
    { files: [{ file: 'src/shared/a.ts', counts: { 'record-engineid': 1 } }], recordEngineIdFiles: ['src/shared/a.ts'] },
    { added: ['src/main/b.ts'], removed: [] },
  );
  assert(markdown.includes('src/main/b.ts'), '漂移未出现在报告');
  console.log('engine-onboard-inventory selftest：全部通过');
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`engine-onboard-inventory: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  if (args.selftest) {
    try {
      selftest();
      return;
    } catch (err) {
      console.error(`engine-onboard-inventory selftest 失败：${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  }
  if (args.help) {
    console.log(
      '用法：node scripts/engine-onboard-inventory.mjs [--report|--update-baseline|--json] [--selftest]',
    );
    return;
  }
  const report = inventory();
  const baseline = loadBaseline();
  const drift = compareBaseline(report.recordEngineIdFiles, baseline.recordEngineIdFiles ?? []);
  if (args.updateBaseline) {
    writeFileSync(
      BASELINE,
      `${JSON.stringify(
        { version: 1, generatedAt: report.generatedAt, recordEngineIdFiles: report.recordEngineIdFiles },
        null,
        2,
      )}\n`,
    );
    console.log(`[engine-onboard] 基线已更新：${report.recordEngineIdFiles.length} 个 Record<EngineId> 文件`);
    return;
  }
  if (args.json) {
    console.log(JSON.stringify({ ...report, drift }, null, 2));
  } else {
    console.log(formatReport(report, args.report ? undefined : drift));
  }
  if (!args.report && (drift.added.length > 0 || drift.removed.length > 0)) {
    process.exit(1);
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main();
}
