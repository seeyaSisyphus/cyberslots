#!/usr/bin/env node
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { appendNdjson, readJson, ROOT } from './common.mjs';

async function readStrictViolations(manifest) {
  const logsRoot = manifest.canonicalUserData ? join(manifest.canonicalUserData, 'logs') : undefined;
  if (!logsRoot) return { count: null, source: 'unavailable' };
  const names = await readdir(logsRoot).catch(() => null);
  if (!names) return { count: null, source: 'unavailable', badLines: 0 };
  const logNames = names.filter((entry) => /^main-\d{4}-\d{2}-\d{2}\.jsonl$/.test(entry));
  if (logNames.length === 0) return { count: null, source: 'unavailable', badLines: 0 };
  const startedAt = Date.parse(manifest.startedAt ?? '');
  const finishedAt = Date.parse(manifest.finishedAt ?? '');
  let count = 0;
  let badLines = 0;
  let readableLogs = 0;
  for (const name of logNames) {
    const text = await readFile(join(logsRoot, name), 'utf8').catch(() => undefined);
    if (text === undefined) {
      badLines += 1;
      continue;
    }
    readableLogs += 1;
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        if (typeof row.scope !== 'string' || !row.scope.startsWith('perf.') || row.msg !== 'perf.strict') continue;
        const at = Date.parse(row.ts ?? '');
        if (Number.isFinite(startedAt) && at < startedAt) continue;
        if (Number.isFinite(finishedAt) && at > finishedAt) continue;
        count += 1;
      } catch {
        badLines += 1;
      }
    }
  }
  if (readableLogs === 0) return { count: null, source: 'unavailable', badLines };
  return { count, source: 'logs', badLines };
}

async function readNdjson(file) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { rows: [], badLines: [], missing: true };
    return { rows: [], badLines: [{ file, line: 0, error: String(error?.message ?? error) }], missing: false };
  }
  const rows = [];
  const badLines = [];
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch (error) {
      badLines.push({ file, line: index + 1, error: error.message });
    }
  }
  return { rows, badLines, missing: false };
}

export async function analyzeRun(dir) {
  let manifest;
  let manifestMissing = false;
  try {
    manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') manifestMissing = true;
    manifest = await readJson(join(dir, 'manifest.json'), {});
  }
  const [actions, errors, perf] = await Promise.all([
    readNdjson(join(dir, 'actions.ndjson')),
    readNdjson(join(dir, 'errors.ndjson')),
    readNdjson(join(dir, 'perf.ndjson')),
  ]);
  const timeline = [
    ...actions.rows.map((row) => ({ kind: 'action', ...row })),
    ...errors.rows.map((row) => ({ kind: 'error', ...row })),
    ...perf.rows.map((row) => ({ kind: 'perf', ...row })),
  ].sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? '')));
  await writeFile(join(dir, 'timeline.jsonl'), `${timeline.map((row) => JSON.stringify(row)).join('\n')}${timeline.length ? '\n' : ''}`);
  const channels = new Map();
  for (const sample of perf.rows) {
    for (const channel of sample.ipc ?? []) {
      const previous = channels.get(channel.channel);
      if (!previous || channel.count >= previous.count) channels.set(channel.channel, channel);
    }
  }
  const artifactFiles = await readdir(join(dir, 'artifacts')).catch(() => []);
  const artifacts = [...new Set([...artifactFiles, ...(manifest.artifacts ?? [])])];
  const strict = await readStrictViolations(manifest);
  const missingFiles = [
    ...(manifestMissing ? ['manifest.json'] : []),
    ...(actions.missing ? ['actions.ndjson'] : []),
    ...(errors.missing ? ['errors.ndjson'] : []),
    ...(perf.missing ? ['perf.ndjson'] : []),
  ];
  const summary = {
    runId: manifest.runId,
    generatedAt: new Date().toISOString(),
    actions: actions.rows.length,
    errors: errors.rows.filter((row) => !row.expected).length,
    expectedErrors: errors.rows.filter((row) => row.expected).length,
    badLines: [...actions.badLines, ...errors.badLines, ...perf.badLines],
    missingFiles,
    errorEvidence: errors.missing
      ? 'missing'
      : errors.rows.some((row) => !row.expected)
        ? 'unexpected-errors'
        : errors.rows.length > 0
          ? 'expected-only'
          : 'no-errors',
    runOk: manifest.ok,
    failureReasons: manifest.failureReasons ?? [],
    failedActions: manifest.failedActions ?? [],
    channels: [...channels.values()].sort((a, b) => a.channel.localeCompare(b.channel)),
    mobile: manifest.mobile ?? 'unavailable',
    coverage: manifest.coverage ?? {},
    blind: manifest.blind ?? [],
    degradedStreams: manifest.degradedStreams ?? [],
    strictViolations: strict.count,
    strictViolationsSource: strict.source,
    strictViolationBadLines: strict.badLines,
    artifacts: artifacts.sort(),
  };
  await writeFile(join(dir, 'perf-summary.json'), JSON.stringify(summary, null, 2));
  return summary;
}

function stableEnvironmentValue(value) {
  if (value === null || typeof value !== 'object') return String(value);
  if (Array.isArray(value)) return `[${value.map(stableEnvironmentValue).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableEnvironmentValue(value[key])}`).join(',')}}`;
}

export function flakyAssessment(runs) {
  const groups = new Map();
  for (const run of runs) {
    const environment = run.environment ?? {};
    const environmentKey = Object.keys(environment).sort().map((key) => `${key}=${stableEnvironmentValue(environment[key])}`).join(',');
    const key = [run.profile, run.bootId ? 'boot-present' : 'boot-missing', environmentKey, ...(run.actions ?? [])].join('|');
    const group = groups.get(key) ?? [];
    group.push(run);
    groups.set(key, group);
  }
  return [...groups.entries()].map(([key, group]) => {
    const meta = { groupKey: key, profile: group[0]?.profile, actions: group[0]?.actions ?? [] };
    if (group.length < 3) return { ...meta, status: 'inconclusive', runs: group.length, reason: 'fewer than three comparable runs' };
    const outcomes = new Set(group.map((run) => run.ok));
    return outcomes.size > 1
      ? { ...meta, status: 'suspect', runs: group.length, reason: 'different outcomes across comparable runs; inspect environment and artifacts' }
      : { ...meta, status: 'inconclusive', runs: group.length, reason: 'consistent outcomes alone do not establish stability' };
  });
}

async function selftest() {
  const dir = await mkdtemp(join(tmpdir(), 'cs-harness-analyze-'));
  try {
    await writeFile(join(dir, 'manifest.json'), JSON.stringify({ runId: 'selftest', profile: 'p', artifacts: ['/tmp/custom-visual.png'] }));
    await appendNdjson(join(dir, 'actions.ndjson'), { at: '2026-01-01T00:00:00Z', action: 'sessionList', ms: 2, ok: true });
    await appendNdjson(join(dir, 'errors.ndjson'), { at: '2026-01-01T00:00:01Z', action: 'dom', signature: 'x', expected: false });
    await appendNdjson(join(dir, 'perf.ndjson'), { at: '2026-01-01T00:00:02Z', ipc: [{ channel: 'session:list', count: 100, p50: 1, p95: 3, p99: 4, max: 5 }] });
    await writeFile(join(dir, 'errors.ndjson'), '{bad json}\n', { flag: 'a' });
    const summary = await analyzeRun(dir);
    if (
      summary.channels[0]?.p99 !== 4 ||
      summary.badLines.length !== 1 ||
      summary.errors !== 1 ||
      summary.strictViolations !== null ||
      summary.strictViolationsSource !== 'unavailable' ||
      summary.errorEvidence !== 'unexpected-errors' ||
      !summary.artifacts.includes('/tmp/custom-visual.png') ||
      summary.missingFiles.length !== 0
    ) {
      throw new Error(`analyze selftest failed: ${JSON.stringify(summary)}`);
    }
    const logRoot = join(dir, 'fake-userdata');
    await mkdir(join(logRoot, 'logs'), { recursive: true });
    await writeFile(
      join(logRoot, 'logs', 'main-2026-01-01.jsonl'),
      [
        JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', scope: 'perf.ipc', msg: 'perf.strict', data: { channel: 'session:list' } }),
        JSON.stringify({ ts: '2026-01-01T00:00:01.000Z', scope: 'perf.store', msg: 'perf.strict', data: { channel: 'store' } }),
        JSON.stringify({ ts: '2025-01-01T00:00:01.000Z', scope: 'perf.store', msg: 'perf.strict', data: { channel: 'old' } }),
      ].join('\n') + '\n',
    );
    await writeFile(
      join(dir, 'manifest.json'),
      JSON.stringify({ runId: 'selftest', profile: 'p', startedAt: '2025-12-31T23:00:00.000Z', finishedAt: '2026-01-01T01:00:00.000Z', canonicalUserData: logRoot }),
    );
    const withLogs = await analyzeRun(dir);
    if (withLogs.strictViolations !== 2 || withLogs.strictViolationsSource !== 'logs') {
      throw new Error(`analyze strict log source selftest failed: ${JSON.stringify(withLogs)}`);
    }
    const emptyDir = await mkdtemp(join(tmpdir(), 'cs-harness-analyze-empty-'));
    try {
      await writeFile(join(emptyDir, 'manifest.json'), JSON.stringify({ runId: 'empty', ok: true }));
      for (const name of ['actions.ndjson', 'errors.ndjson', 'perf.ndjson']) await writeFile(join(emptyDir, name), '');
      await mkdir(join(emptyDir, 'userdata', 'logs'), { recursive: true });
      await writeFile(join(emptyDir, 'manifest.json'), JSON.stringify({ runId: 'empty', ok: true, canonicalUserData: join(emptyDir, 'userdata') }));
      const empty = await analyzeRun(emptyDir);
      if (
        empty.errorEvidence !== 'no-errors' ||
        empty.missingFiles.length !== 0 ||
        empty.strictViolations !== null ||
        empty.strictViolationsSource !== 'unavailable'
      ) {
        throw new Error(`analyze empty evidence selftest failed: ${JSON.stringify(empty)}`);
      }
    } finally {
      await rm(emptyDir, { recursive: true, force: true });
    }
    const missingDir = await mkdtemp(join(tmpdir(), 'cs-harness-analyze-missing-'));
    try {
      const missing = await analyzeRun(missingDir);
      if (
        !missing.missingFiles.includes('manifest.json') ||
        !missing.missingFiles.includes('actions.ndjson') ||
        !missing.missingFiles.includes('errors.ndjson') ||
        !missing.missingFiles.includes('perf.ndjson') ||
        missing.errorEvidence !== 'missing'
      ) {
        throw new Error(`analyze missing file visibility selftest failed: ${JSON.stringify(missing)}`);
      }
    } finally {
      await rm(missingDir, { recursive: true, force: true });
    }
    const verdicts = flakyAssessment([{ ok: true }, { ok: false }, { ok: true }].map((run) => ({ ...run, actions: ['a'], profile: 'p' })));
    if (verdicts[0]?.status !== 'suspect' || verdicts[0]?.profile !== 'p' || verdicts[0]?.groupKey === undefined) {
      throw new Error(`flaky selftest failed: ${JSON.stringify(verdicts)}`);
    }
    const mobileGroups = flakyAssessment([
      { ok: true, profile: 'p', actions: ['a'], environment: { mobile: { status: 'observed', paired: true } } },
      { ok: true, profile: 'p', actions: ['a'], environment: { mobile: { status: 'unavailable' } } },
    ]);
    if (mobileGroups.length !== 2) throw new Error(`mobile environment grouping selftest failed: ${JSON.stringify(mobileGroups)}`);
    console.log('test-diagnostics --selftest: OK（JSONL 坏行可见、空/缺失证据分流、raw 分位保留、全 perf 流 strict 统计、结构化环境分组与保守 flaky 判据正常）');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function main() {
  if (process.argv.includes('--selftest')) return selftest();
  const runsDir = join(ROOT, '.dev', 'test-runs');
  const runFlagIndex = process.argv.indexOf('--run');
  const requested = runFlagIndex >= 0 ? process.argv[runFlagIndex + 1] : undefined;
  const runId = requested && requested !== '--json' ? requested : (await readdir(runsDir)).filter((name) => name.startsWith('run-')).sort().at(-1);
  if (!runId) throw new Error('No Harness run found');
  if (!/^run-[A-Za-z0-9_.:-]+$/.test(runId)) throw new Error(`Invalid runId: ${runId}`);
  const summary = await analyzeRun(join(runsDir, runId));
  console.log(JSON.stringify(summary, null, 2));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(`[test-diagnostics] ${error.message}`);
    process.exitCode = 1;
  });
}
