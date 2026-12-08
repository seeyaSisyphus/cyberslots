#!/usr/bin/env node
/**
 * health-report.mjs — P0 周报与工程诊断度量（含 112 天 / 120 天 / 90 天 / 30 天口径与止损指标）。
 *
 * 用法：
 *   node scripts/health-report.mjs [--json]
 *   node scripts/health-report.mjs --selftest
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';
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

export function buildHealthReport({ commits112, commits120, commits90, commits30, bypassEntries = [], architectureMetrics = null, unmappedSignatures = [] }) {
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

  const perf90 = commits90.filter((c) => c.defectClass === 'perf' || c.type === 'perf' || c.scope === 'perf');
  const perf30 = commits30.filter((c) => c.defectClass === 'perf' || c.type === 'perf' || c.scope === 'perf');
  const perfFoundBy = {};
  for (const c of perf90) if (c.foundBy) perfFoundBy[c.foundBy] = (perfFoundBy[c.foundBy] ?? 0) + 1;
  const perfUserRatio = (rows) => {
    const known = rows.filter((c) => c.foundBy);
    return known.length ? Number((known.filter((c) => c.foundBy === 'user').length / known.length).toFixed(3)) : null;
  };
  const perfFileStats = new Map();
  const isPerfFix = (commit) => commit.type === 'perf' || (commit.type === 'fix' && (commit.defectClass === 'perf' || commit.scope === 'perf'));
  for (const commit of perf30.filter(isPerfFix)) {
    for (const file of commit.files) {
      if (/(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\.[^/]+$/u.test(file)) continue;
      perfFileStats.set(file, (perfFileStats.get(file) ?? 0) + 1);
    }
  }
  const recurrentFiles = [...perfFileStats.entries()].map(([file, commits]) => ({ file, commits })).sort((a, b) => b.commits - a.commits || a.file.localeCompare(b.file)).slice(0, 12);
  const performanceRedFlags = [
    ...recurrentFiles.filter((entry) => entry.commits >= 2).map((entry) => ({
      kind: 'recurrent-file',
      target: entry.file,
      count: entry.commits,
      action: '必须补入静态规则、元不变量或包络场景',
    })),
    ...unmappedSignatures.filter((entry) => Number(entry.count ?? 0) >= 2).map((entry) => ({
      kind: 'unmapped-signature',
      target: entry.signature,
      count: entry.count,
      firstAt: entry.firstAt,
      lastAt: entry.lastAt,
      action: '必须补入静态规则、元不变量或包络场景',
    })),
  ];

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
    perf: {
      commits30d: perf30.length,
      commits90d: perf90.length,
      defectClassPerf90d: perf90.filter((c) => c.defectClass === 'perf').length,
      conventionalPerfCommits90d: perf90.filter((c) => c.type === 'perf').length,
      foundBy: perfFoundBy,
      userFoundRatio30d: perfUserRatio(perf30),
      userFoundRatio90d: perfUserRatio(perf90),
      recurrentFiles,
    },
    performanceArchitecture: architectureMetrics
      ? {
          ...architectureMetrics,
          defectClassPerf30d: perf30.filter((c) => c.defectClass === 'perf').length,
          defectClassPerf90d: perf90.filter((c) => c.defectClass === 'perf').length,
          userFoundRatio30d: perfUserRatio(perf30),
          userFoundRatio90d: perfUserRatio(perf90),
          redFlags: performanceRedFlags,
        }
      : null,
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

export function collectPerfArchitectureMetrics(cwd) {
  const hygiene = readJsonIfPresent(cwd, 'scripts/perf-hygiene-baseline.json');
  const exemptions = readJsonIfPresent(cwd, 'scripts/perf-hygiene-exemptions.json');
  const envelope = readJsonIfPresent(cwd, 'scripts/perf-envelope-baseline.json');
  const hub = readJsonIfPresent(cwd, 'scripts/arch-hub-baseline.json');
  const typesPath = path.join(cwd, 'src/renderer/src/store/chatStoreTypes.ts');
  const storePath = path.join(cwd, 'src/renderer/src/store/chatStore.ts');
  let sessionUiStateFields = null;
  try {
    const source = readFileSync(typesPath, 'utf8');
    const match = source.match(/export interface SessionUiState \{([\s\S]*?)\n\}/u);
    sessionUiStateFields = match ? [...match[1].matchAll(/^\s{2}[A-Za-z_$][\w$]*\??:/gmu)].length : null;
  } catch {
    sessionUiStateFields = null;
  }
  const now = Date.now();
  const expiringExemptions = (exemptions?.entries ?? []).filter((entry) => {
    const at = Date.parse(entry.expiresAt);
    return Number.isFinite(at) && at >= now && at <= now + 30 * 86_400_000;
  }).map((entry) => ({ path: entry.path, rule: entry.rule, owner: entry.owner, expiresAt: entry.expiresAt }));
  return {
    hygiene: {
      debtEntries: Array.isArray(hygiene?.entries) ? hygiene.entries.length : null,
      maxAllowDirectives: typeof hygiene?.maxAllowDirectives === 'number' ? hygiene.maxAllowDirectives : null,
      temporaryExemptions: Array.isArray(exemptions?.entries) ? exemptions.entries.length : null,
      expiringExemptions,
    },
    coreStore: {
      sessionUiStateFields,
      sessionUiStateMaxFields: hub?.sessionUiStateMaxFields ?? null,
      chatStoreBytes: existsSync(storePath) ? Buffer.byteLength(readFileSync(storePath, 'utf8'), 'utf8') : null,
      chatStoreMaxBytes: hub?.chatStoreMaxBytes ?? null,
    },
    envelope: {
      recentRegressions: (envelope?.history ?? []).filter((entry) => entry.kind === 'accept-regression').slice(-10),
    },
  };
}

function perfLogDirs(cwd, env = process.env) {
  const candidates = [];
  const add = (dir) => {
    if (dir && !candidates.includes(dir)) candidates.push(dir);
  };
  const addWithPointer = (dir) => {
    if (!dir) return;
    const pointer = readJsonIfPresent(dir, 'data-path.json');
    if (typeof pointer?.dataDir === 'string' && path.isAbsolute(pointer.dataDir)) add(pointer.dataDir);
    add(dir);
  };
  if (env.CS_USER_DATA_DIR) addWithPointer(path.resolve(env.CS_USER_DATA_DIR));
  else {
    const home = process.platform === 'win32' ? (env.USERPROFILE || os.homedir()) : os.homedir();
    if (process.platform === 'win32') addWithPointer(path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'CyberSlots'));
    else if (process.platform === 'darwin') addWithPointer(path.join(home, 'Library', 'Application Support', 'CyberSlots'));
    else addWithPointer(path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'CyberSlots'));
    addWithPointer(cwd);
  }
  return candidates.map((dir) => path.join(dir, 'logs')).filter((dir) => existsSync(dir));
}

export function readUnmappedSignatures(cwd, env = process.env) {
  const entries = [];
  for (const logsDir of perfLogDirs(cwd, env)) {
    for (const name of readdirSync(logsDir)) {
      if (!/^(?:main|renderer|mobile)-\d{4}-\d{2}-\d{2}\.jsonl$/u.test(name)) continue;
      for (const line of readFileSync(path.join(logsDir, name), 'utf8').split(/\r?\n/u)) {
        if (!line.trim()) continue;
        try {
          const entry = JSON.parse(line);
          if (typeof entry.ts === 'string' && typeof entry.scope === 'string' && typeof entry.msg === 'string') entries.push(entry);
        } catch {
          // 坏行由诊断扫描的数据覆盖段单独计数。
        }
      }
    }
  }
  if (entries.length === 0) return [];
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'cs-health-perf-analysis-'));
  try {
    const outfile = path.join(tmp, 'analysis.mjs');
    const inputFile = path.join(tmp, 'entries.jsonl');
    buildSync({
      entryPoints: [path.join(cwd, 'src/main/system/perfLogAnalysis.ts')],
      absWorkingDir: cwd,
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      tsconfig: path.join(cwd, 'tsconfig.node.json'),
      outfile,
      logLevel: 'silent',
    });
    writeFileSync(inputFile, entries.map((entry) => JSON.stringify(entry)).join('\n'), 'utf8');
    const probe = `import { readFileSync } from 'node:fs';\nconst { analyzePerfEvents, parsePerfLogLine } = await import(${JSON.stringify(pathToFileURL(outfile).href)});\nconst entries = readFileSync(process.argv[1], 'utf8').split(/\\r?\\n/u).filter(Boolean).map(parsePerfLogLine).filter(Boolean);\nprocess.stdout.write(JSON.stringify(analyzePerfEvents(entries, { top: 100 }).unmappedSignatures));`;
    try {
      return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', probe, inputFile], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }));
    } catch (error) {
      console.warn(`[health-report] 未映射性能签名分析失败：${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export function generateHealthReport(cwd = ROOT) {
  return {
    ...buildHealthReport({
      commits112: readGitWindow(cwd, 112),
      commits120: readGitWindow(cwd, 120),
      commits90: readGitWindow(cwd, 90),
      commits30: readGitWindow(cwd, 30),
      bypassEntries: readBypassEntries(cwd),
      architectureMetrics: collectPerfArchitectureMetrics(cwd),
      unmappedSignatures: readUnmappedSignatures(cwd),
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

    const perfLogCommit = { ...parsed[0], sha: 'perf111', type: 'perf', scope: 'perf', defectClass: 'perf', foundBy: 'perf-log', files: ['src/main/engine/messageStore.ts'] };
    const perfUserCommit = { ...parsed[0], sha: 'perf222', type: 'fix', scope: 'perf', defectClass: 'perf', foundBy: 'user', files: ['src/main/engine/messageStore.ts'] };
    const perfReport = buildHealthReport({ commits112: parsed, commits120: parsed, commits90: [...parsed, perfLogCommit, perfUserCommit], commits30: [...parsed, perfLogCommit, perfUserCommit], bypassEntries: [] });
    assert(perfReport.perf.commits30d === 2 && perfReport.perf.commits90d === 2, 'perf 30/90 天提交数应准确');
    assert(perfReport.perf.defectClassPerf90d === 2 && perfReport.perf.conventionalPerfCommits90d === 1, 'perf 尾注与 perf 类型应分账');
    assert(perfReport.perf.foundBy['perf-log'] === 1 && perfReport.perf.foundBy.user === 1, 'perf Found-By 分布应准确');
    assert(perfReport.perf.userFoundRatio30d === 0.5 && perfReport.perf.userFoundRatio90d === 0.5, 'perf 用户发现占比趋势应准确');
    assert(perfReport.perf.recurrentFiles[0].file === 'src/main/engine/messageStore.ts' && perfReport.perf.recurrentFiles[0].commits === 2, 'perf 复发热点文件应聚合');
    const architecture = collectPerfArchitectureMetrics(ROOT);
    const architectureReport = buildHealthReport({
      commits112: parsed,
      commits120: parsed,
      commits90: [...parsed, perfLogCommit, perfUserCommit],
      commits30: [...parsed, perfLogCommit, perfUserCommit],
      bypassEntries: [],
      architectureMetrics: architecture,
      unmappedSignatures: [{ signature: 'perf.store:future degradation', count: 2, firstAt: '2026-12-01T00:00:00Z', lastAt: '2026-12-08T00:00:00Z' }],
    });
    assert(architectureReport.performanceArchitecture.hygiene.debtEntries > 0, '腐化段应读取性能卫生存量债');
    assert(Number.isInteger(architectureReport.performanceArchitecture.coreStore.sessionUiStateFields) && architectureReport.performanceArchitecture.coreStore.sessionUiStateFields >= 0 && architectureReport.performanceArchitecture.coreStore.sessionUiStateFields <= architectureReport.performanceArchitecture.coreStore.sessionUiStateMaxFields, '腐化段应动态读取合法的 SessionUiState 字段数');
    assert(Array.isArray(architectureReport.performanceArchitecture.envelope.recentRegressions), '腐化段应包含包络接受记录');
    assert(architectureReport.performanceArchitecture.redFlags.some((entry) => entry.kind === 'recurrent-file'), '同文件反复性能修复必须标红');
    assert(architectureReport.performanceArchitecture.redFlags.some((entry) => entry.kind === 'unmapped-signature'), '持续未映射签名必须标红并要求补入防线');
    const nonFixPerf = { ...perfLogCommit, type: 'feat', defectClass: null, files: ['src/main/engine/messageStore.ts'] };
    const testOnlyPerf = { ...perfLogCommit, files: ['src/main/engine/messageStore.test.ts'] };
    const windowed = buildHealthReport({ commits112: [], commits120: [], commits90: [perfLogCommit, perfLogCommit, nonFixPerf, testOnlyPerf], commits30: [perfLogCommit, perfLogCommit, nonFixPerf, testOnlyPerf], bypassEntries: [] });
    assert(windowed.perf.recurrentFiles.length === 1 && windowed.perf.recurrentFiles[0].commits === 2, '30 天复发只统计生产文件的真实 perf 修复');
    const logsDir = path.join(tmp, 'user-data', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const lines = Array.from({ length: 400 }, (_, index) => JSON.stringify({ ts: '2026-12-08T00:00:00.000Z', level: 'warn', scope: 'perf.store', msg: index % 2 ? 'future recurring signature' : 'unoffloaded large field', data: { sessionId: 's1', estimatedBytes: 70_000 } }));
    writeFileSync(path.join(logsDir, 'main-2026-12-08.jsonl'), lines.join('\n'), 'utf8');
    writeFileSync(path.join(logsDir, 'renderer-2026-12-08.jsonl'), `${JSON.stringify({ ts: '2026-12-08T00:00:00.000Z', level: 'warn', scope: 'perf.renderer', msg: 'future renderer signature', data: {} })}\n`, 'utf8');
    const signatures = readUnmappedSignatures(ROOT, { CS_USER_DATA_DIR: path.join(tmp, 'user-data') });
    assert(signatures.some((entry) => entry.signature === 'perf.store:future recurring signature' && entry.count === 200), '真实 userData 日志应经临时文件检出大量未映射签名');
    assert(signatures.some((entry) => entry.signature === 'perf.renderer:future renderer signature'), '周报必须同时读取 renderer 日志流');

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
    console.log(`[health-report] 性能缺陷: 30天 ${report.perf.commits30d} / 90天 ${report.perf.commits90d}（Defect-Class ${report.perf.defectClassPerf90d}） | 用户发现占比 30d=${report.perf.userFoundRatio30d ?? 'n/a'} 90d=${report.perf.userFoundRatio90d ?? 'n/a'}`);
    const perfArch = report.performanceArchitecture;
    if (perfArch) {
      console.log(`[health-report] 性能架构腐化: 存量签名 ${perfArch.hygiene.debtEntries ?? 'n/a'} · allow 上限 ${perfArch.hygiene.maxAllowDirectives ?? 'n/a'} · 临时豁免 ${perfArch.hygiene.temporaryExemptions ?? 'n/a'}（30天内到期 ${perfArch.hygiene.expiringExemptions.length}） · SessionUiState ${perfArch.coreStore.sessionUiStateFields ?? 'n/a'}/${perfArch.coreStore.sessionUiStateMaxFields ?? 'n/a'} · chatStore ${perfArch.coreStore.chatStoreBytes ?? 'n/a'}/${perfArch.coreStore.chatStoreMaxBytes ?? 'n/a'}B · 包络接受 ${perfArch.envelope.recentRegressions.length}`);
      for (const flag of perfArch.redFlags) console.log(`  RED ${flag.kind}: ${flag.target}（${flag.count}）→ ${flag.action}`);
    }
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
