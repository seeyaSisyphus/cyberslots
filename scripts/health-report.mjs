#!/usr/bin/env node
/**
 * health-report.mjs — P0 周报与工程诊断度量（含 112 天 / 120 天 / 90 天 / 30 天口径与止损指标）。
 *
 * 用法：
 *   node scripts/health-report.mjs [--json]
 *   node scripts/health-report.mjs --selftest
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTrailers, resolveGitCommonDir } from './lib/gitTrailers.mjs';
import { bypassLogPath } from './lib/gitBypass.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function isoWeekKey(dateStr) {
  const d = new Date(dateStr);
  const utc = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dayNum = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((utc - yearStart) / 86400000) + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

export function parseGitLogRecords(rawLog) {
  const commits = [];
  for (const chunk of String(rawLog ?? '').split('\x1e')) {
    const trimmed = chunk.trim();
    if (!trimmed) continue;
    const nl = trimmed.indexOf('\n');
    const header = nl >= 0 ? trimmed.slice(0, nl) : trimmed;
    const rest = nl >= 0 ? trimmed.slice(nl + 1) : '';
    const parts = header.split('\x1f');
    if (parts.length < 3) continue;
    const [sha, isoDate, subject] = parts;
    const bodyEnd = rest.indexOf('\x1d');
    const body = bodyEnd >= 0 ? rest.slice(0, bodyEnd) : rest;
    const filesText = bodyEnd >= 0 ? rest.slice(bodyEnd + 1) : '';
    const files = filesText.split(/\r?\n/u).map((s) => s.trim()).filter(Boolean);
    const fullMsg = `${subject}\n${body}`.trim();
    const trailers = parseTrailers(fullMsg);
    const ccMatch = /^([a-z]+)(?:\(([^)]+)\))?!?:/iu.exec(subject.trim());
    commits.push({
      sha: sha.trim(),
      isoDate: isoDate.trim(),
      week: isoWeekKey(isoDate.trim()),
      subject: subject.trim(),
      type: ccMatch ? ccMatch[1].toLowerCase() : 'other',
      scope: ccMatch?.[2]?.toLowerCase() ?? null,
      defectClass: trailers.get('defect-class')?.[0] ?? null,
      foundBy: trailers.get('found-by')?.[0] ?? null,
      files,
    });
  }
  return commits;
}

const REAPPLY_PATTERN =
  /(?:补回|误回退|误覆盖|被[^\s，,。]*覆盖|并行[^\s，,。]*覆盖|并发[^\s，,。]*覆盖|并发提交|前一提交|\brevert\b|\brestore\b)/iu;

export function buildHealthReport({ commits112, commits120, commits90, commits30, bypassEntries = [] }) {
  const weekly = new Map();
  for (const c of commits112) {
    if (!weekly.has(c.week)) weekly.set(c.week, { week: c.week, total: 0, fix: 0, feat: 0 });
    const w = weekly.get(c.week);
    w.total += 1;
    if (c.type === 'fix') w.fix += 1;
    if (c.type === 'feat') w.feat += 1;
  }
  const weeklyRows = [...weekly.values()].sort((a, b) => a.week.localeCompare(b.week));
  const fixGeFeatWeeks = weeklyRows.filter((w) => w.fix >= w.feat).length;

  const isEngineDirCommit = (c) => c.files.some((f) => f.startsWith('src/main/engine/'));
  const isEngineDomainCommit = (c) =>
    (c.scope && /^(engine|claude|codex|kimi|omp|opencode|dsh|pi|antigravity|acp|xagent)/u.test(c.scope)) ||
    isEngineDirCommit(c);

  const engineDirFixes120 = commits120.filter((c) => c.type === 'fix' && isEngineDirCommit(c));
  const engineDomainFixes120 = commits120.filter((c) => c.type === 'fix' && isEngineDomainCommit(c));
  const defectBreakdown = {};
  const foundByBreakdown = {};
  let userFound = 0;
  let knownFoundBy = 0;
  for (const c of engineDomainFixes120) {
    const dc = c.defectClass ?? 'unclassified';
    defectBreakdown[dc] = (defectBreakdown[dc] ?? 0) + 1;
    if (c.foundBy) {
      knownFoundBy += 1;
      foundByBreakdown[c.foundBy] = (foundByBreakdown[c.foundBy] ?? 0) + 1;
      if (c.foundBy === 'user') userFound += 1;
    }
  }

  const reapplyCommits30 = commits30.filter((c) => REAPPLY_PATTERN.test(c.subject)).length;
  const restoreKeywordCommits30 = commits30.filter((c) => /(?:恢复|补回|restore|revert)/iu.test(c.subject)).length;

  // 90 天热点文件（触达 commit 数与 scope 数）
  const fileStats = new Map();
  for (const c of commits90) {
    for (const f of c.files) {
      if (!fileStats.has(f)) fileStats.set(f, { file: f, commits: 0, scopes: new Set() });
      const entry = fileStats.get(f);
      entry.commits += 1;
      if (c.scope) entry.scopes.add(c.scope);
    }
  }
  const hotspots90 = [...fileStats.values()]
    .map((e) => ({ file: e.file, commits: e.commits, scopes: e.scopes.size }))
    .sort((a, b) => b.commits - a.commits || b.scopes - a.scopes)
    .slice(0, 12);

  return {
    generatedAt: new Date().toISOString(),
    windows: {
      commits112d: commits112.length,
      weeklyRows,
      fixGeFeatWeeks,
      engineDirFixes120d: engineDirFixes120.length,
      engineDirFixesPerWeek120d: Number((engineDirFixes120.length / (120 / 7)).toFixed(2)),
      engineDomainFixes120d: engineDomainFixes120.length,
      engineDomainFixesPerWeek120d: Number((engineDomainFixes120.length / (120 / 7)).toFixed(2)),
      reapplyCommits30d: reapplyCommits30,
      restoreKeywordCommits30d: restoreKeywordCommits30,
    },
    trailers: {
      defectBreakdown,
      foundByBreakdown,
      userFoundRatio: knownFoundBy > 0 ? Number((userFound / knownFoundBy).toFixed(3)) : null,
    },
    hotspots90,
    bypassCount: bypassEntries.length,
    bypassEntries: bypassEntries.slice(-20),
  };
}

function readGitWindow(cwd, days) {
  const out = execFileSync(
    'git',
    ['log', `--since=${days} days ago`, '--name-only', '--format=%x1e%H%x1f%cI%x1f%s%n%b%x1d'],
    { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  return parseGitLogRecords(out);
}

function readBypassEntries(cwd) {
  try {
    const commonDir = resolveGitCommonDir(cwd);
    const p = bypassLogPath(commonDir);
    if (!existsSync(p)) return [];
    return readFileSync(p, 'utf8')
      .split(/\r?\n/u)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

const ENGINE_IDS = ['kimi', 'codex', 'opencode', 'omp', 'antigravity', 'claude', 'dsh', 'pi'];
const PROFILE_INTERFACES = [
  'BackgroundKernelProfile',
  'TurnSettlementKernelProfile',
  'UsageKernelProfile',
  'CompactionKernelProfile',
  'RetryKernelProfile',
  'QuestionKernelProfile',
  'SubagentCardKernelProfile',
];

function readJsonIfPresent(cwd, relativePath) {
  try {
    const file = path.join(cwd, relativePath);
    if (!existsSync(file)) return null;
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function countProtocolProfileFields(cwd) {
  try {
    const file = path.join(cwd, 'src/main/engine/ir/protocolProfile.ts');
    if (!existsSync(file)) return null;
    const source = readFileSync(file, 'utf8');
    let total = 0;
    for (const name of PROFILE_INTERFACES) {
      const match = source.match(new RegExp(`export interface ${name} \\{([\\s\\S]*?)\\n\\}`));
      if (!match) return null;
      total += match[1].split(/\r?\n/u).filter((line) => /^\s*readonly\s+/u.test(line)).length;
    }
    return total;
  } catch {
    return null;
  }
}

function isConcreteEngineImport(relativePath) {
  const normalized = relativePath.replaceAll('\\', '/');
  const engineModule = /^src\/main\/engine\/([^/]+)\//.exec(normalized);
  if (engineModule) {
    const base = engineModule[1].endsWith('Shared') ? engineModule[1].slice(0, -'Shared'.length) : engineModule[1];
    if (ENGINE_IDS.includes(base)) return true;
  }
  const providerModule = /^src\/main\/providers\/([^/]+)\//.exec(normalized);
  return Boolean(providerModule && ENGINE_IDS.includes(providerModule[1]));
}

function countSessionDirectEngineImports(cwd) {
  const files = [];
  const manager = path.join(cwd, 'src/main/engine/SessionManager.ts');
  if (existsSync(manager)) files.push(manager);
  const sessionDir = path.join(cwd, 'src/main/engine/session');
  if (existsSync(sessionDir)) {
    for (const entry of readdirSync(sessionDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
        files.push(path.join(sessionDir, entry.name));
      }
    }
  }
  let count = 0;
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    const importPattern = /(?:\bfrom\s*|\bimport\s*\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gm;
    for (const match of source.matchAll(importPattern)) {
      const spec = match[1];
      if (!spec.startsWith('.')) continue;
      const target = path.relative(cwd, path.resolve(path.dirname(file), spec));
      if (isConcreteEngineImport(target)) count += 1;
    }
  }
  return count;
}

export function collectEngineArchitectureMetrics(cwd) {
  const scenario = readJsonIfPresent(cwd, 'scripts/engine-capability-scenario-baseline.json');
  const compat = readJsonIfPresent(cwd, 'scripts/engine-compatibility-engine-tests-baseline.json');
  return {
    capabilityScenarioGaps: {
      totalGaps: typeof scenario?.totalGaps === 'number' ? scenario.totalGaps : null,
      coveredNative: typeof scenario?.coveredNative === 'number' ? scenario.coveredNative : null,
      totalNative: typeof scenario?.totalNative === 'number' ? scenario.totalNative : null,
    },
    protocolProfileFields: countProtocolProfileFields(cwd),
    sessionDirectEngineImports: countSessionDirectEngineImports(cwd),
    compatEngineTestBypasses: Array.isArray(compat?.identities) ? compat.identities.length : null,
  };
}

export function generateHealthReport(cwd = ROOT) {
  return {
    ...buildHealthReport({
      commits112: readGitWindow(cwd, 112),
      commits120: readGitWindow(cwd, 120),
      commits90: readGitWindow(cwd, 90),
      commits30: readGitWindow(cwd, 30),
      bypassEntries: readBypassEntries(cwd),
    }),
    engineArchitecture: collectEngineArchitectureMetrics(cwd),
  };
}

/** 是否为浅克隆：CI 默认 fetch-depth=1，历史窗口类断言在该形态下不成立。 */
function isShallowRepo(root) {
  try {
    const out = execFileSync('git', ['rev-parse', '--is-shallow-repository'], { cwd: root, encoding: 'utf8' }).trim();
    return out === 'true';
  } catch {
    // git 不可用时不静默放行：按非浅克隆处理，让断言照常执行并暴露环境问题。
    return false;
  }
}

function selftest() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'cs-health-'));
  const fails = [];
  const assert = (cond, msg) => {
    if (!cond) fails.push(msg);
  };
  try {
    const sample = [
      '\x1eaaa111\x1f2026-11-15T10:00:00+08:00\x1ffix(engine): repair usage\n\nDefect-Class: stateful-usage\nFound-By: user\x1dsrc/main/engine/SessionManager.ts\n',
      '\x1ebbb222\x1f2026-11-14T10:00:00+08:00\x1ffix(codex): turn settle\n\nDefect-Class: stateful-turn\nFound-By: replay\x1dsrc/main/engine/codex/CodexAdapter.ts\n',
      '\x1eccc333\x1f2026-11-13T10:00:00+08:00\x1ffeat(mobile): 会话恢复按钮\n\x1dmobile/src/App.tsx\n',
      '\x1eddd444\x1f2026-11-12T10:00:00+08:00\x1ffix(race): 恢复被 5399079d 误回退的赛马行条\n\x1dsrc/renderer/src/App.tsx\n',
      '\x1eeee555\x1f2026-11-12T09:00:00+08:00\x1fdocs(usage): 补回被并行覆盖的额度文档\n\x1ddocs/features/index.md\n',
    ].join('');
    const parsed = parseGitLogRecords(sample);
    assert(parsed.length === 5, `应解析 5 条提交，实际 ${parsed.length}`);
    assert(parsed[0].defectClass === 'stateful-usage' && parsed[0].foundBy === 'user', '应解析 Defect-Class 与 Found-By');

    const report = buildHealthReport({
      commits112: parsed,
      commits120: parsed,
      commits90: parsed,
      commits30: parsed,
      bypassEntries: [{ reason: 'test' }],
    });
    assert(report.windows.commits112d === 5, 'commits112d 应为 5');
    assert(report.windows.engineDirFixes120d === 2, `engineDirFixes120d 应为 2，实际 ${report.windows.engineDirFixes120d}`);
    assert(report.windows.reapplyCommits30d === 2, `reapplyCommits30d 应排除业务「会话恢复」仅计 2 条，实际 ${report.windows.reapplyCommits30d}`);
    assert(report.trailers.userFoundRatio === 0.5, `userFoundRatio 应为 0.5，实际 ${report.trailers.userFoundRatio}`);
    assert(report.hotspots90[0].file === 'src/main/engine/SessionManager.ts', '热点首项应为 SessionManager.ts');
    assert(report.bypassCount === 1, '应统计 bypassCount');

    const missing = collectEngineArchitectureMetrics(tmp);
    assert(missing.capabilityScenarioGaps.totalNative === null, '缺失场景基线时必须降级为 null');
    assert(missing.protocolProfileFields === null, '缺失 ProtocolProfile 时必须降级为 null');
    assert(missing.sessionDirectEngineImports === 0, '缺失 session 目录时直连 import 应为 0');
    assert(missing.compatEngineTestBypasses === null, '缺失测试旁路基线时必须降级为 null');

    const real = generateHealthReport(ROOT);
    assert(real.engineArchitecture.sessionDirectEngineImports === 0, `session 直连引擎 import 应为 0，实际 ${real.engineArchitecture.sessionDirectEngineImports}`);
    assert(real.engineArchitecture.protocolProfileFields > 0, 'ProtocolProfile 字段数应大于 0');
    assert(real.engineArchitecture.capabilityScenarioGaps.totalNative > 0, '原生能力场景总数应大于 0');
    assert(real.engineArchitecture.compatEngineTestBypasses >= 0, '引擎测试旁路计数应非负');
    // 历史窗口类断言只在完整克隆上成立：CI 的 actions/checkout 默认 fetch-depth=1，
    // git log --since 只能看到 1 条提交，这些阈值必然假红（Windows static lane 实测 0.5s 失败）。
    // 浅克隆时跳过「真实仓库历史规模」断言，仍保留上面四条与文件系统无关的结构断言。
    if (isShallowRepo(ROOT)) {
      console.log('[health-report selftest] 检测到浅克隆：跳过真实仓库历史规模断言（CI 默认 fetch-depth=1）');
      // 窗口阈值在浅克隆下必然假红，但 readGitWindow 的 `git log --format` 模板必须仍端到端
      // 可用：用一个必然覆盖 HEAD 的宽窗口取真实记录，模板被改坏（解析出 0 条）时照样判红。
      // 窗口取 10 年：git approxidate 对更大的天数会溢出（实测 `--since=36500 days ago` 返回 0 条）。
      const headRecords = readGitWindow(ROOT, 3650);
      assert(headRecords.length >= 1, `浅克隆下 readGitWindow 仍应解析出 HEAD 提交，实际 ${headRecords.length} 条`);
    } else {
      assert(real.windows.commits112d >= 2000, `真实仓库 112 天提交数预期 >= 2000，实际 ${real.windows.commits112d}`);
      assert(real.windows.engineDirFixes120d >= 150, `真实仓库 120 天引擎目录修复数预期 >= 150，实际 ${real.windows.engineDirFixes120d}`);
      const w41to45 = real.windows.weeklyRows.filter((w) => /^2026-W4[1-5]$/.test(w.week));
      assert(w41to45.length === 5 && w41to45.every((w) => w.fix >= w.feat), `应复现 2026-W41..W45 连续 fix >= feat，实际 ${JSON.stringify(w41to45)}`);
      const smHotspot = real.hotspots90.find((h) => h.file === 'src/main/engine/SessionManager.ts');
      assert(Boolean(smHotspot && smHotspot.scopes >= 25), `真实仓库热点应包含 SessionManager.ts（scopes>=25），实际 ${JSON.stringify(smHotspot)}`);
      assert(real.hotspots90.length > 0, '真实仓库热点表不能为空');
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  if (fails.length) {
    for (const f of fails) console.error(`[health-report selftest] FAIL: ${f}`);
    return 1;
  }
  console.log('[health-report selftest] OK（解析 / 统计 / 复原口径排除业务词 / 真实基线复现全部通过）');
  return 0;
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.includes('--selftest')) {
    process.exit(selftest());
  }
  const report = generateHealthReport(ROOT);
  if (args.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`[health-report] 112天提交总数: ${report.windows.commits112d}（fix >= feat 周数: ${report.windows.fixGeFeatWeeks}/${report.windows.weeklyRows.length}）`);
    const recentWeeks = report.windows.weeklyRows.slice(-8);
    if (recentWeeks.length > 0) {
      const formatted = recentWeeks
        .map((w) => `${w.week}:${w.fix}/${w.feat}${w.fix >= w.feat ? '✓' : '·'}`)
        .join(' ');
      console.log(`[health-report] 近期周度 fix/feat: ${formatted}`);
    }
    console.log(`[health-report] 120天引擎目录 fix (src/main/engine/): ${report.windows.engineDirFixes120d}（约 ${report.windows.engineDirFixesPerWeek120d}/周）`);
    console.log(`[health-report] 120天引擎域全口径 fix (含 scope): ${report.windows.engineDomainFixes120d}（约 ${report.windows.engineDomainFixesPerWeek120d}/周）`);
    console.log(`[health-report] 30天恢复/补回类提交（纯补回/误回退口径）: ${report.windows.reapplyCommits30d}（含业务词全量: ${report.windows.restoreKeywordCommits30d}）`);
    console.log(`[health-report] 旁路合入/提交记录数: ${report.bypassCount}`);
    const arch = report.engineArchitecture;
    console.log(
      `[health-report] 引擎架构北极星: 场景缺口 ${arch.capabilityScenarioGaps.totalGaps}/${arch.capabilityScenarioGaps.totalNative}（已覆盖 ${arch.capabilityScenarioGaps.coveredNative}） | ProtocolProfile 字段 ${arch.protocolProfileFields} | session 直连引擎 import ${arch.sessionDirectEngineImports} | 引擎测试旁路 ${arch.compatEngineTestBypasses}`,
    );
    console.log('[health-report] 90天热点 Top 12:');
    for (const h of report.hotspots90) {
      console.log(`  ${String(h.commits).padStart(4)} commits | ${String(h.scopes).padStart(2)} scopes | ${h.file}`);
    }
  }
}
