#!/usr/bin/env node
/**
 * CyberSlots XAgent（cyberslots-agents）诊断扫描器（skill: xagent-diagnostics）。
 *
 * 零外部依赖；与 `src/shared/xagentLogEvents.ts` 保持事件清单与隐私禁键一致，
 * 并由 `test/xagentLogEvents.skillSync.test.ts` 锁死同步。
 *
 * 用法：
 *   node scan.mjs [--dir <userData或logs目录>] [--days N] [--all] [--json] [--selftest]
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const KNOWN_EVENTS = [
  'task.spawned',
  'task.rejected',
  'task.resumed',
  'task.retasked',
  'child.created',
  'child.resumed',
  'child.retained',
  'child.prompted',
  'child.settled',
  'child.projection_failed',
  'child.released',
  'approval.relayed',
  'approval.relay_inject_failed',
  'approval.resolved',
  'wait.started',
  'wait.settled',
  'wait.delivery_failed',
  'send.forwarded',
  'task.cancelled',
  'task.timed_out',
  'return.scheduled',
  'return.deferred',
  'return.dispatched',
  'return.dispatch_exhausted',
  'return.skipped',
  'peak.concurrency',
  'store.loaded',
  'store.corrupt',
];

export const FORBIDDEN_KEYS = [
  'prompt',
  'result',
  'resultSummary',
  'text',
  'content',
  'body',
  'args',
  'attachments',
  'transcript',
  'messages',
  'diff',
  'payload',
];

const KNOWN_EVENT_SET = new Set(KNOWN_EVENTS);
const FORBIDDEN_KEY_SET = new Set(FORBIDDEN_KEYS);
const RELEASE_SLA_MS = 5 * 60_000;

const SLOT_HOME_RE = /^(.*?[\\/]+CyberSlots)(?:[\\/]+[^\\/]+[\\/]+accounts[\\/]+slot-[^\\/]+)(?:[\\/]|$)/;

function readPointer(file) {
  try {
    if (!existsSync(file)) return undefined;
    const parsed = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const p = typeof parsed?.dataDir === 'string' ? parsed.dataDir.trim() : '';
    return p && isAbsolute(p) ? p : undefined;
  } catch {
    return undefined;
  }
}

function safeHomedir() {
  try {
    return homedir();
  } catch {
    return '';
  }
}

function safeRealHomedir() {
  try {
    return userInfo().homedir || '';
  } catch {
    return '';
  }
}

function platformUserDataDir(platform, targetHome, env) {
  if (platform === 'linux') {
    const cfg = env?.XDG_CONFIG_HOME || (targetHome ? join(targetHome, '.config') : '');
    return cfg ? join(cfg, 'CyberSlots') : undefined;
  }
  if (platform === 'darwin') {
    return targetHome ? join(targetHome, 'Library', 'Application Support', 'CyberSlots') : undefined;
  }
  const appData = env?.APPDATA || (targetHome ? join(targetHome, 'AppData', 'Roaming') : '');
  return appData ? join(appData, 'CyberSlots') : undefined;
}

function buildDataDirCandidates(opts = {}) {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? (opts.env ? ((platform === 'win32' ? (env.USERPROFILE || env.HOME) : env.HOME) || '') : safeHomedir());
  const realHome = opts.realHome !== undefined ? opts.realHome : safeRealHomedir();
  const cwd = opts.cwd ?? process.cwd();

  const candidates = [];
  const seen = new Set();
  const add = (dir) => {
    if (!dir || seen.has(dir)) return;
    seen.add(dir);
    candidates.push(dir);
  };
  const addWithPointer = (baseDir) => {
    if (!baseDir) return;
    add(readPointer(join(baseDir, 'data-path.json')));
    add(baseDir);
  };

  // a) Slot-isolated HOME / XDG_CONFIG_HOME / APPDATA ancestor extraction
  for (const raw of [env.XDG_CONFIG_HOME, env.APPDATA, env.HOME, home]) {
    if (typeof raw !== 'string' || !raw) continue;
    const m = SLOT_HOME_RE.exec(raw);
    if (m) addWithPointer(m[1]);
  }

  // b) Current env platform userData
  addWithPointer(platformUserDataDir(platform, home, env));

  // c) OS passwd real home fallback
  if (typeof realHome === 'string' && realHome && realHome !== home) {
    addWithPointer(platformUserDataDir(platform, realHome, undefined));
  }

  // d) Repo dev fallback
  if (cwd) {
    add(readPointer(join(cwd, '.data-path.json')));
    add(cwd);
  }

  return candidates;
}

function resolveLogsDir(explicitDir, opts = {}) {
  if (explicitDir) {
    if (!existsSync(explicitDir)) throw new Error(`--dir 目录不存在: ${explicitDir}`);
    return basename(explicitDir).toLowerCase() === 'logs' ? explicitDir : join(explicitDir, 'logs');
  }
  const candidates = buildDataDirCandidates(opts);
  for (const c of candidates) {
    const logs = join(c, 'logs');
    if (existsSync(logs)) return logs;
  }
  throw new Error(`未找到 CyberSlots 日志目录（已探测 ${candidates[0] ?? '未知路径'} 等），请用 --dir 显式指定`);
}

function parseTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

/**
 * Pure audit engine over parsed JSONL log entries (`{ ts, level, scope, msg, data }`).
 * Exported for `--selftest` and unit tests.
 */
export function analyzeXAgentLogs(entries, opts = {}) {
  const referenceNowMs = opts.nowMs ?? entries.reduce((max, e) => Math.max(max, parseTimestampMs(e.ts)), 0);
  const violations = [];
  const tasks = new Map();
  const childOwners = new Map();
  const pendingApprovals = new Map(); // approvalKey -> { taskId, ts }
  const pendingWaits = new Map(); // waitKey -> { parentSessionId, ts }
  const openReturns = new Map(); // parentSessionId -> { ts }
  const eventCounts = {};

  let activeCount = 0;
  let observedPeakConcurrency = 0;
  let reportedPeakConcurrency = 0;

  const addViolation = (invariant, message, detail = {}) => {
    violations.push({ invariant, message, ...detail });
  };

  for (const entry of entries) {
    if (!entry || entry.scope !== 'xagent') continue;
    const data = entry.data && typeof entry.data === 'object' ? entry.data : {};
    const event = typeof data.event === 'string' ? data.event : typeof entry.msg === 'string' ? entry.msg : '';
    const ts = parseTimestampMs(entry.ts);

    if (!KNOWN_EVENT_SET.has(event)) {
      addViolation('I9', `Unknown xagent event: ${event || '(empty)'}`, { event, ts });
      continue;
    }
    eventCounts[event] = (eventCounts[event] ?? 0) + 1;

    // I7: Privacy check — zero forbidden payload keys allowed
    for (const k of Object.keys(data)) {
      if (FORBIDDEN_KEY_SET.has(k) || k.startsWith('_redacted_')) {
        addViolation('I7', `Forbidden payload key logged: ${k}`, { event, key: k, ts });
      }
    }

    const taskId = typeof data.taskId === 'string' ? data.taskId : undefined;
    const parentSessionId = typeof data.parentSessionId === 'string' ? data.parentSessionId : undefined;

    if (event === 'store.corrupt') {
      addViolation('I9', 'XAgent task store corruption recorded', { ts, file: data.file });
    }

    if (event === 'peak.concurrency') {
      const peak = Number(data.peak ?? 0);
      if (peak > reportedPeakConcurrency) reportedPeakConcurrency = peak;
    }

    if (event === 'task.spawned') {
      const depth = Number(data.depth ?? 0);
      if (!taskId || !parentSessionId || typeof data.engine !== 'string') {
        addViolation('I1', 'task.spawned missing required metadata', { taskId, parentSessionId, ts });
      }
      if (depth >= 1) {
        addViolation('I4', `Nested spawn rejected invariant violated: depth=${depth}`, { taskId, depth, ts });
      }
      if (taskId) {
        if (!tasks.has(taskId)) {
          tasks.set(taskId, {
            taskId,
            parentSessionId,
            engine: data.engine,
            spawnedAt: ts,
            terminalAt: undefined,
            releasedAt: undefined,
            terminalEvent: undefined,
          });
          activeCount += 1;
          if (activeCount > observedPeakConcurrency) observedPeakConcurrency = activeCount;
        }
      }
    } else if (event === 'task.resumed') {
      const t = taskId ? tasks.get(taskId) : undefined;
      if (!t) {
        addViolation('I3', `task.resumed references unknown task ${taskId}`, { taskId, ts });
      } else {
        if (t.terminalAt !== undefined && t.releasedAt !== undefined) activeCount += 1;
        t.terminalAt = undefined;
        t.terminalEvent = undefined;
        t.releasedAt = undefined;
        if (activeCount > observedPeakConcurrency) observedPeakConcurrency = activeCount;
      }
    } else if (event === 'task.retasked') {
      if (!taskId || !tasks.has(taskId)) {
        addViolation('I3', `task.retasked references unknown task ${taskId}`, { taskId, ts });
      }
      const childSessionId = typeof data.childSessionId === 'string' ? data.childSessionId : undefined;
      if (taskId && childSessionId) childOwners.set(childSessionId, taskId);
    } else if (event === 'child.created' || event === 'child.resumed') {
      const childSessionId = typeof data.childSessionId === 'string' ? data.childSessionId : undefined;
      if (!taskId || !tasks.has(taskId)) {
        addViolation('I3', `${event} references unknown task ${taskId}`, { taskId, childSessionId, ts });
      }
      if (childSessionId) {
        const prev = childOwners.get(childSessionId);
        if (prev && prev !== taskId) {
          addViolation('I3', `childSessionId ${childSessionId} reused across tasks ${prev} and ${taskId}`, {
            childSessionId,
            prev,
            taskId,
            ts,
          });
        }
        childOwners.set(childSessionId, taskId);
      }
    } else if (event === 'child.prompted') {
      const t = taskId ? tasks.get(taskId) : undefined;
      if (t?.terminalAt !== undefined) {
        addViolation('I2', `child.prompted emitted after terminal state for ${taskId}`, { taskId, ts });
      }
    } else if (event === 'approval.relayed') {
      const t = taskId ? tasks.get(taskId) : undefined;
      if (t?.terminalAt !== undefined) {
        addViolation('I2', `approval.relayed emitted after terminal state for ${taskId}`, { taskId, ts });
      }
      const key = `${taskId ?? '?'}:${String(data.requestId ?? '')}`;
      pendingApprovals.set(key, { taskId, ts });
    } else if (event === 'approval.resolved') {
      const key = `${taskId ?? '?'}:${String(data.requestId ?? '')}`;
      pendingApprovals.delete(key);
    } else if (event === 'wait.started') {
      const key = `${parentSessionId ?? '?'}:${String(data.callId ?? '')}`;
      pendingWaits.set(key, { parentSessionId, ts });
    } else if (event === 'wait.settled') {
      const key = `${parentSessionId ?? '?'}:${String(data.callId ?? '')}`;
      pendingWaits.delete(key);
    } else if (event === 'child.settled' || event === 'task.cancelled' || event === 'task.timed_out') {
      const t = taskId ? tasks.get(taskId) : undefined;
      if (t && t.terminalAt === undefined) {
        t.terminalAt = ts;
        t.terminalEvent = event;
        activeCount = Math.max(0, activeCount - 1);
      }
    } else if (event === 'child.released') {
      const t = taskId ? tasks.get(taskId) : undefined;
      if (t) {
        t.releasedAt = ts;
        if (t.terminalAt !== undefined && ts - t.terminalAt > RELEASE_SLA_MS) {
          addViolation('I8', `child.released exceeded 5m SLA for ${taskId}`, {
            taskId,
            lagMs: ts - t.terminalAt,
          });
        }
      }
    } else if (event === 'return.scheduled') {
      if (parentSessionId) openReturns.set(parentSessionId, { ts });
    } else if (
      event === 'return.deferred' ||
      event === 'return.dispatched' ||
      event === 'return.dispatch_exhausted' ||
      event === 'return.skipped'
    ) {
      if (parentSessionId) openReturns.delete(parentSessionId);
    }
  }

  // Trailing checks after scanning entire stream
  for (const t of tasks.values()) {
    if (t.terminalAt !== undefined && t.releasedAt === undefined) {
      if (referenceNowMs - t.terminalAt > RELEASE_SLA_MS) {
        addViolation('I8', `Terminal task ${t.taskId} missing child.released after >5m`, {
          taskId: t.taskId,
          terminalAt: t.terminalAt,
          lagMs: referenceNowMs - t.terminalAt,
        });
      }
    }
  }
  for (const [key, ap] of pendingApprovals.entries()) {
    const t = ap.taskId ? tasks.get(ap.taskId) : undefined;
    if (t?.terminalAt !== undefined) {
      addViolation('I5', `Approval ${key} never resolved before task reached terminal state`, { key, taskId: ap.taskId });
    }
  }
  for (const [key, w] of pendingWaits.entries()) {
    if (referenceNowMs - w.ts > 65 * 60_000) {
      addViolation('I6', `Wait ${key} never settled after >65m`, { key, parentSessionId: w.parentSessionId });
    }
  }
  for (const [pid, r] of openReturns.entries()) {
    if (referenceNowMs - r.ts > 60_000) {
      addViolation('I10', `Scheduled return for parent ${pid} never resolved`, { parentSessionId: pid });
    }
  }

  return {
    ok: violations.length === 0,
    taskCount: tasks.size,
    peakConcurrency: Math.max(observedPeakConcurrency, reportedPeakConcurrency),
    eventCounts,
    violations,
  };
}

function runSelftest() {
  const t0 = Date.UTC(2026, 10, 14, 12, 0, 0);
  // 1. Clean trace must pass with 0 violations
  const cleanTrace = [
    { ts: t0, scope: 'xagent', msg: 'task.spawned', data: { event: 'task.spawned', taskId: 't1', parentSessionId: 'p1', engine: 'claude', depth: 0 } },
    { ts: t0 + 100, scope: 'xagent', msg: 'child.created', data: { event: 'child.created', taskId: 't1', childSessionId: 'c1' } },
    { ts: t0 + 200, scope: 'xagent', msg: 'child.prompted', data: { event: 'child.prompted', taskId: 't1' } },
    { ts: t0 + 300, scope: 'xagent', msg: 'approval.relayed', data: { event: 'approval.relayed', taskId: 't1', requestId: 'xagent:t1:r1' } },
    { ts: t0 + 400, scope: 'xagent', msg: 'approval.resolved', data: { event: 'approval.resolved', taskId: 't1', requestId: 'xagent:t1:r1' } },
    { ts: t0 + 500, scope: 'xagent', msg: 'wait.started', data: { event: 'wait.started', parentSessionId: 'p1', callId: 'w1' } },
    { ts: t0 + 600, scope: 'xagent', msg: 'child.settled', data: { event: 'child.settled', taskId: 't1', status: 'completed' } },
    { ts: t0 + 700, scope: 'xagent', msg: 'wait.settled', data: { event: 'wait.settled', parentSessionId: 'p1', callId: 'w1' } },
    { ts: t0 + 800, scope: 'xagent', msg: 'child.released', data: { event: 'child.released', taskId: 't1' } },
    { ts: t0 + 900, scope: 'xagent', msg: 'return.scheduled', data: { event: 'return.scheduled', parentSessionId: 'p1' } },
    { ts: t0 + 4000, scope: 'xagent', msg: 'return.dispatched', data: { event: 'return.dispatched', parentSessionId: 'p1', mode: 'auto' } },
  ];
  const cleanRes = analyzeXAgentLogs(cleanTrace, { nowMs: t0 + 10_000 });
  if (!cleanRes.ok) {
    throw new Error(`selftest expected clean trace ok, got ${JSON.stringify(cleanRes.violations)}`);
  }

  // 2. Counterexamples must catch all key invariants
  const badTrace = [
    { ts: t0, scope: 'xagent', msg: 'task.spawned', data: { event: 'task.spawned', taskId: 'bad1', parentSessionId: 'p1', engine: 'claude', depth: 1, prompt: 'leak!' } },
    { ts: t0 + 100, scope: 'xagent', msg: 'child.created', data: { event: 'child.created', taskId: 'missing-task', childSessionId: 'c1' } },
    { ts: t0 + 200, scope: 'xagent', msg: 'approval.relayed', data: { event: 'approval.relayed', taskId: 'bad1', requestId: 'xagent:bad1:r1' } },
    { ts: t0 + 300, scope: 'xagent', msg: 'child.settled', data: { event: 'child.settled', taskId: 'bad1' } },
    { ts: t0 + 400, scope: 'xagent', msg: 'child.prompted', data: { event: 'child.prompted', taskId: 'bad1' } },
    { ts: t0 + 500, scope: 'xagent', msg: 'wait.started', data: { event: 'wait.started', parentSessionId: 'p1', callId: 'w-stuck' } },
    { ts: t0 + 600, scope: 'xagent', msg: 'return.scheduled', data: { event: 'return.scheduled', parentSessionId: 'p1' } },
    { ts: t0 + 700, scope: 'xagent', msg: 'bogus.event', data: { event: 'bogus.event' } },
  ];
  const badRes = analyzeXAgentLogs(badTrace, { nowMs: t0 + 70 * 60_000 });
  const hitInvariants = new Set(badRes.violations.map((v) => v.invariant));
  for (const inv of ['I2', 'I3', 'I4', 'I5', 'I6', 'I7', 'I8', 'I9', 'I10']) {
    if (!hitInvariants.has(inv)) {
      throw new Error(`selftest expected invariant ${inv} violation to trigger, got [${[...hitInvariants].join(',')}]`);
    }
  }

  // 3. Slot-isolated HOME / XDG_CONFIG_HOME & cross-platform logsDir resolution
  const tmp = mkdtempSync(join(tmpdir(), 'cs-xagent-selftest-'));
  try {
    const slotRoot = join(tmp, 'host', '.config', 'CyberSlots');
    const slotLogs = join(slotRoot, 'logs');
    const slotHome = join(slotRoot, 'antigravity', 'accounts', 'slot-8', 'home');
    const slotXdg = join(slotHome, '.config');
    const decoyCwd = join(tmp, 'decoy-repo');
    mkdirSync(slotLogs, { recursive: true });
    mkdirSync(slotXdg, { recursive: true });
    mkdirSync(join(decoyCwd, 'logs'), { recursive: true });

    const resolvedSlot = resolveLogsDir(undefined, {
      platform: 'linux',
      env: { HOME: slotHome, XDG_CONFIG_HOME: slotXdg },
      home: slotHome,
      realHome: join(tmp, 'unused-real'),
      cwd: decoyCwd,
    });
    if (resolvedSlot !== slotLogs) {
      throw new Error(`selftest expected slot-isolated HOME to resolve ${slotLogs}, got ${resolvedSlot}`);
    }

    const slotRootMigrated = join(tmp, 'host-migrated', '.config', 'CyberSlots');
    const migratedLogs = join(tmp, 'migrated-data', 'logs');
    const slotHomeMigrated = join(slotRootMigrated, 'antigravity', 'accounts', 'slot-3', 'home');
    mkdirSync(join(slotRootMigrated, 'logs'), { recursive: true });
    mkdirSync(migratedLogs, { recursive: true });
    mkdirSync(slotHomeMigrated, { recursive: true });
    writeFileSync(join(slotRootMigrated, 'data-path.json'), JSON.stringify({ dataDir: join(tmp, 'migrated-data') }));
    const resolvedMigrated = resolveLogsDir(undefined, {
      platform: 'linux',
      env: { HOME: slotHomeMigrated },
      home: slotHomeMigrated,
      realHome: '',
      cwd: decoyCwd,
    });
    if (resolvedMigrated !== migratedLogs) {
      throw new Error(`selftest expected slot pointer to resolve ${migratedLogs}, got ${resolvedMigrated}`);
    }

    const customHome = join(tmp, 'custom-home');
    const realHome = join(tmp, 'passwd-home');
    const realLogs = join(realHome, '.config', 'CyberSlots', 'logs');
    mkdirSync(customHome, { recursive: true });
    mkdirSync(realLogs, { recursive: true });
    const resolvedReal = resolveLogsDir(undefined, {
      platform: 'linux',
      env: { HOME: customHome },
      home: customHome,
      realHome,
      cwd: decoyCwd,
    });
    if (resolvedReal !== realLogs) {
      throw new Error(`selftest expected realHome fallback to resolve ${realLogs}, got ${resolvedReal}`);
    }

    const macHome = join(tmp, 'mac-home');
    const macLogs = join(macHome, 'Library', 'Application Support', 'CyberSlots', 'logs');
    const winAppData = join(tmp, 'win-appdata');
    const winLogs = join(winAppData, 'CyberSlots', 'logs');
    mkdirSync(macLogs, { recursive: true });
    mkdirSync(winLogs, { recursive: true });
    const resolvedMac = resolveLogsDir(undefined, { platform: 'darwin', env: {}, home: macHome, realHome: '', cwd: decoyCwd });
    if (resolvedMac !== macLogs) {
      throw new Error(`selftest expected darwin logsDir ${macLogs}, got ${resolvedMac}`);
    }
    const resolvedWin = resolveLogsDir(undefined, { platform: 'win32', env: { APPDATA: winAppData }, home: join(tmp, 'win-home'), realHome: '', cwd: decoyCwd });
    if (resolvedWin !== winLogs) {
      throw new Error(`selftest expected win32 logsDir ${winLogs}, got ${resolvedWin}`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  console.log('[xagent-diagnostics] selftest passed (clean=0 violations, bad caught I2,I3,I4,I5,I6,I7,I8,I9,I10, slot-home resolved)');
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--selftest')) {
    runSelftest();
    return;
  }
  const argValue = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const explicitDir = argValue('--dir');
  const all = args.includes('--all');
  const days = all ? Infinity : Math.max(1, Number(argValue('--days') ?? 7));
  const asJson = args.includes('--json');

  const logsDir = resolveLogsDir(explicitDir);
  const cutoffMs = Number.isFinite(days) ? Date.now() - days * 24 * 60 * 60 * 1000 : -Infinity;
  const files = readdirSync(logsDir)
    .filter((f) => /^main-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
    .sort();
  const entries = [];
  for (const file of files) {
    const m = /(\d{4}-\d{2}-\d{2})/.exec(file);
    if (m && Number.isFinite(days)) {
      const dayEnd = Date.parse(`${m[1]}T23:59:59.999Z`);
      if (Number.isFinite(dayEnd) && dayEnd < cutoffMs) continue;
    }
    const raw = readFileSync(join(logsDir, file), 'utf8');
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        entries.push(JSON.parse(trimmed));
      } catch {
        // ignore partial trailing lines
      }
    }
  }

  const report = analyzeXAgentLogs(entries);
  if (asJson) {
    console.log(JSON.stringify({ logsDir, ...report }, null, 2));
  } else {
    console.log(`[xagent-diagnostics] logsDir=${logsDir} tasks=${report.taskCount} peakConcurrency=${report.peakConcurrency} violations=${report.violations.length}`);
    for (const v of report.violations) {
      console.log(`  [${v.invariant}] ${v.message}`);
    }
  }
  if (!report.ok) process.exit(1);
}

function isMainEntry() {
  try {
    if (!process.argv[1]) return false;
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainEntry()) {
  main();
}
