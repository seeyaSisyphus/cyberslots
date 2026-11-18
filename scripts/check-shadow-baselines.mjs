#!/usr/bin/env node

/**
 * check-shadow-baselines.mjs — 影子 git 基线与全链台账健康快查（**权威判据：git 对象与图连通性**）
 *
 * 用法：
 *   node scripts/check-shadow-baselines.mjs [--verbose] [--days N] [--limit N] [--json]
 *
 * 判据来源（四层，逐层可独立解释）：
 *   ① 台账：`<userData>/changes/<sessionId>.json` 的 `baselineHash` + `marks` + `turns` + `lastUndoSafety`；
 *   ② 仓库：`<userData>/shadow-git/<sha1(cwd)>`（与 `ShadowGit.repoNameFor` 同口径）；
 *   ③ 存活：`git cat-file --batch-check` 逐引用校验 `${hash}^{tree}`；
 *   ④ 连通：`git rev-list --objects --missing=print` 校验深层 subtree/blob 对象无缺失 + 台账不变量/E2 核验。
 *
 * 退出码：0 = 健康；1 = 有告警（仓库缺失 / 已归档历史悬空 / 不变量或台账备份告警 / 自愈或跳过频繁）；
 *        2 = 有严重损坏（未归档或顶层基线悬空 / 对象图缺失 / 台账 JSON 损坏）。
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const VALID_TREE_HASH_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const VALID_BLOB_HASH_RE = /^[0-9a-f]{7,64}$/i;

/** 与 `ShadowGit.repoNameFor` 同口径：root 的 sha1 十六进制。 */
function repoNameFor(root) {
  return createHash('sha1').update(root).digest('hex');
}

export function resolveUserDataDir(env = process.env, platform = process.platform) {
  // 隔离运行优先（与主进程 CS_USER_DATA_DIR 同一开关，探针不污染真实台账）。
  if (env.CS_USER_DATA_DIR) return env.CS_USER_DATA_DIR;
  const def =
    platform === 'darwin'
      ? join(env.HOME ?? '', 'Library', 'Application Support', 'CyberSlots')
      : platform === 'win32'
        ? join(env.APPDATA ?? '', 'CyberSlots')
        : join(env.HOME ?? '', '.config', 'CyberSlots');
  if (!existsSync(def)) {
    const m = /^(.*[/\\]CyberSlots)[/\\]antigravity[/\\]accounts[/\\][^/\\]+[/\\]home[/\\]?$/.exec(env.HOME ?? '');
    if (m && (existsSync(join(m[1], 'sessions.json')) || existsSync(join(m[1], 'logs')))) {
      return m[1];
    }
  }
  return def;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/** 会话台账：`sessions.json` 是 meta 数组（id / cwd / title / archived）。 */
export function loadSessions(base) {
  const raw = readJson(join(base, 'sessions.json'), []);
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.sessions) ? raw.sessions : [];
  return list
    .map((s) => ({
      id: String(s?.id ?? ''),
      title: String(s?.title ?? '(无标题)'),
      cwd: String(s?.cwd ?? ''),
      archived: Boolean(s?.archived || s?.archivedAt),
    }))
    .filter((s) => s.id && s.cwd);
}

/** 从单个变更台账对象提取全量快照 tree 引用（baselineHash / marks / turns / lastUndoSafety）。 */
export function collectLedgerRefs(ledger) {
  if (!ledger || typeof ledger !== 'object') {
    return { baselineHash: null, historyHashes: [], allHashes: [] };
  }
  const baselineHash = typeof ledger.baselineHash === 'string' && ledger.baselineHash ? ledger.baselineHash : null;
  const historySet = new Set();
  const addHistory = (h) => {
    if (typeof h === 'string' && h && h !== baselineHash) historySet.add(h);
  };
  if (Array.isArray(ledger.marks)) {
    for (const m of ledger.marks) addHistory(m?.hash);
  }
  if (Array.isArray(ledger.turns)) {
    for (const t of ledger.turns) {
      addHistory(t?.before);
      addHistory(t?.after);
    }
  }
  if (ledger.lastUndoSafety && typeof ledger.lastUndoSafety === 'object') {
    addHistory(ledger.lastUndoSafety.hash);
  }
  const historyHashes = [...historySet];
  const allHashes = baselineHash ? [baselineHash, ...historyHashes] : [...historyHashes];
  return { baselineHash, historyHashes, allHashes };
}

/** 扫描 `<userData>/changes/*.corrupt-*`（retainCorruptCopy）及 `*.corrupt.bak*` 损坏备份文件。 */
export function scanCorruptBackups(base) {
  const changesDir = join(base, 'changes');
  if (!existsSync(changesDir)) return [];
  const out = [];
  for (const name of readdirSync(changesDir).sort()) {
    const m = /^(.+?)(?:\.corrupt-|\.corrupt\.bak)/.exec(name);
    if (!m) continue;
    const rawPrefix = m[1];
    const sessionId = rawPrefix.endsWith('.json') ? rawPrefix.slice(0, -5) : rawPrefix;
    out.push({ file: name, path: join(changesDir, name), sessionId });
  }
  return out;
}

function normalizeRelForLedger(cwd, rawPath) {
  if (typeof rawPath !== 'string' || !rawPath) return '';
  const cleaned = rawPath.replace(/\\/g, '/');
  if (cwd) {
    const normCwd = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
    if (normCwd && (cleaned === normCwd || cleaned.startsWith(`${normCwd}/`))) {
      return cleaned.slice(normCwd.length + 1).replace(/^\.\//, '');
    }
    if (normCwd && /^[a-zA-Z]:\//.test(normCwd) && cleaned.toLowerCase().startsWith(`${normCwd.toLowerCase()}/`)) {
      return cleaned.slice(normCwd.length + 1).replace(/^\.\//, '');
    }
    if (isAbsolute(rawPath)) {
      return relative(resolve(cwd), resolve(rawPath)).replace(/\\/g, '/').replace(/^\.\//, '');
    }
  }
  return cleaned.replace(/^\.\//, '');
}

/** 解析并审计单个会话变更台账：提取全部引用、检查结构不变量与 E2 回执核验统计。 */
export function inspectLedger(base, session) {
  const ledgerPath = join(base, 'changes', `${session.id}.json`);
  const empty = {
    exists: false,
    corrupt: false,
    baselineHash: null,
    historyHashes: [],
    allHashes: [],
    invariantIssues: [],
    e2Stats: { total: 0, verified: 0, unverified: 0 },
    afterHashUnknown: 0,
    turnsCount: 0,
    marksCount: 0,
  };
  if (!existsSync(ledgerPath)) return empty;

  let ledger = null;
  try {
    ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
  } catch {
    return { ...empty, exists: true, corrupt: true, invariantIssues: ['corrupt-json'] };
  }
  if (!ledger || typeof ledger !== 'object') {
    return { ...empty, exists: true, corrupt: true, invariantIssues: ['corrupt-ledger-object'] };
  }

  const { baselineHash, historyHashes, allHashes } = collectLedgerRefs(ledger);
  const invariantIssues = [];
  for (const h of allHashes) {
    if (!VALID_TREE_HASH_RE.test(h)) invariantIssues.push(`invalid-ref-hash:${h.slice(0, 16)}`);
  }

  if (ledger.lastWriteHash && typeof ledger.lastWriteHash === 'object' && !Array.isArray(ledger.lastWriteHash)) {
    for (const [abs, blobHash] of Object.entries(ledger.lastWriteHash)) {
      if (typeof blobHash !== 'string' || !VALID_BLOB_HASH_RE.test(blobHash)) {
        invariantIssues.push(`invalid-lastWriteHash:${abs}`);
      }
    }
  }

  const covered = new Set();
  if (Array.isArray(ledger.touched)) {
    for (const item of ledger.touched) {
      const p = Array.isArray(item) ? item[0] : item;
      const rel = normalizeRelForLedger(session.cwd, p);
      if (rel) covered.add(rel);
    }
  } else if (ledger.touched && typeof ledger.touched === 'object') {
    for (const p of Object.keys(ledger.touched)) {
      const rel = normalizeRelForLedger(session.cwd, p);
      if (rel) covered.add(rel);
    }
  }

  if (Array.isArray(ledger.accepted)) {
    for (const item of ledger.accepted) {
      const p = Array.isArray(item) ? item[0] : item?.path;
      const rel = normalizeRelForLedger(session.cwd, p);
      if (rel) covered.add(rel);
    }
  } else if (ledger.accepted && typeof ledger.accepted === 'object') {
    for (const p of Object.keys(ledger.accepted)) {
      const rel = normalizeRelForLedger(session.cwd, p);
      if (rel) covered.add(rel);
    }
  }

  const turns = Array.isArray(ledger.turns) ? ledger.turns : [];
  const marks = Array.isArray(ledger.marks) ? ledger.marks : [];
  const e2Stats = { total: 0, verified: 0, unverified: 0 };
  let afterHashUnknown = 0;

  for (let i = 0; i < turns.length; i += 1) {
    const t = turns[i];
    if (!t || typeof t !== 'object') continue;
    for (const f of Array.isArray(t.files) ? t.files : []) {
      const rel = normalizeRelForLedger(session.cwd, f);
      if (session.cwd && rel && !covered.has(rel)) {
        invariantIssues.push(`orphan-turn-file:t${i}:${rel}`);
      }
    }
    if (t.stats && typeof t.stats === 'object') {
      for (const [rel, st] of Object.entries(t.stats)) {
        if (!st || typeof st !== 'object') continue;
        if (st.afterHashKnown === false) {
          afterHashUnknown += 1;
          invariantIssues.push(`degraded-afterHash:t${i}:${rel}`);
        }
        if (st.tier === 'E2') {
          e2Stats.total += 1;
          if (st.verified === true) e2Stats.verified += 1;
          else if (st.verified === false) e2Stats.unverified += 1;
        }
      }
    }
  }

  return {
    exists: true,
    corrupt: false,
    baselineHash,
    historyHashes,
    allHashes,
    invariantIssues,
    e2Stats,
    afterHashUnknown,
    turnsCount: turns.length,
    marksCount: marks.length,
  };
}

/** 回合冻结口径的大面积增删候选。
 *
 * 变更面板对「有回合归因」的文件用**回合统计**（逐回合 adds/dels 累加）而非现态 diff，
 * 这是有意设计（AI 反复改同一文件时 churn 就是比净变化大）。但同一工具窗口内的
 * **跨会话并发写入**也会被树差归因进来并永久冻结 —— 2026-10-31 实测：某会话 4 个回合
 * 在 `SessionManager.ts` 上累加出 `adds=279 / dels=12169`，而其基线净变更只有 393/116，
 * 那 11.8k 行删除实际来自另一个并行会话的叶子模块抽取。故这里只做**点名提醒**，
 * 不当作判据、不改台账。
 */
export function scanChurn(base, sessions) {
  const offenders = [];
  for (const s of sessions) {
    const ledger = readJson(join(base, 'changes', `${s.id}.json`), null);
    if (!ledger) continue;
    const perFile = new Map();
    for (const turn of Array.isArray(ledger.turns) ? ledger.turns : []) {
      for (const [rel, st] of Object.entries(turn?.stats ?? {})) {
        const cur = perFile.get(rel) ?? { adds: 0, dels: 0, turns: 0 };
        cur.adds += Number(st?.adds ?? 0);
        cur.dels += Number(st?.dels ?? 0);
        cur.turns += 1;
        perFile.set(rel, cur);
      }
    }
    for (const [rel, agg] of perFile) {
      if (agg.adds + agg.dels < 1000) continue;
      offenders.push({ session: s, rel, ...agg });
    }
  }
  return offenders.sort((a, b) => b.adds + b.dels - (a.adds + a.dels));
}

/** 批量校验单个影子仓库中一批 snapshot tree 的存活状态与深层 subtree/blob 对象连通性。 */
export function probeRepoConnectivity(repoDir, hashes) {
  if (!existsSync(join(repoDir, 'HEAD'))) {
    return {
      repoExists: false,
      aliveHashes: new Set(),
      danglingHashes: [],
      connectivityOk: false,
      missingObjects: [],
      error: 'no-repo',
    };
  }
  const unique = [...new Set((Array.isArray(hashes) ? hashes : []).filter((h) => typeof h === 'string' && h.length > 0))];
  const aliveHashes = new Set();
  const danglingHashes = [];
  const validHashes = [];
  for (const h of unique) {
    if (VALID_TREE_HASH_RE.test(h)) validHashes.push(h);
    else danglingHashes.push(h);
  }
  if (validHashes.length === 0) {
    return {
      repoExists: true,
      aliveHashes,
      danglingHashes,
      connectivityOk: danglingHashes.length === 0,
      missingObjects: [],
      error: null,
    };
  }

  let error = null;
  try {
    const batchOut = execFileSync('git', ['--git-dir', repoDir, 'cat-file', '--batch-check'], {
      input: `${validHashes.map((h) => `${h}^{tree}`).join('\n')}\n`,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024,
    });
    const outLines = batchOut.split(/\r?\n/);
    for (let i = 0; i < validHashes.length; i += 1) {
      const h = validHashes[i];
      const line = (outLines[i] ?? '').trim();
      if (/^[0-9a-f]+\s+tree\s+\d+$/i.test(line)) {
        aliveHashes.add(h);
      } else {
        danglingHashes.push(h);
      }
    }
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
    for (const h of validHashes) danglingHashes.push(h);
    return {
      repoExists: true,
      aliveHashes,
      danglingHashes,
      connectivityOk: false,
      missingObjects: [],
      error,
    };
  }

  const missingSet = new Set();
  if (aliveHashes.size > 0) {
    try {
      const revOut = execFileSync(
        'git',
        ['--git-dir', repoDir, 'rev-list', '--objects', '--missing=print', '--stdin'],
        {
          input: `${[...aliveHashes].join('\n')}\n`,
          encoding: 'utf8',
          windowsHide: true,
          maxBuffer: 64 * 1024 * 1024,
        },
      );
      for (const rawLine of revOut.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (trimmed.startsWith('?')) {
          const sha = trimmed.slice(1).trim();
          if (sha) missingSet.add(sha);
        }
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  }

  const missingObjects = [...missingSet];
  return {
    repoExists: true,
    aliveHashes,
    danglingHashes,
    connectivityOk: !error && missingObjects.length === 0,
    missingObjects,
    error,
  };
}

/** 近 N 天的影子 git JSONL（按文件名日期过滤，按 UTC 当日末比较避免时区与时刻截断）。 */
export function recentLogLines(base, days, now = Date.now()) {
  const logDir = join(base, 'logs');
  if (!existsSync(logDir)) return [];
  const cutoff = now - days * 24 * 60 * 60 * 1000;
  const lines = [];
  for (const name of readdirSync(logDir).sort()) {
    const m = /^shadow-git-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
    if (!m) continue;
    if (Date.parse(`${m[1]}T23:59:59.999Z`) < cutoff) continue;
    for (const line of readFileSync(join(logDir, name), 'utf8').split('\n')) {
      if (!line) continue;
      const parsed = (() => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })();
      if (parsed) lines.push(parsed);
    }
  }
  return lines;
}

/** 从日志汇总：GC 跳过集 / 悬空自愈与首拍基线次数 / 判拒原因分布 / 慢 diff 样本 / verify / metrics / ledger。 */
export function summarizeLogs(lines) {
  const skipped = new Set();
  const refusals = new Map();
  let heals = 0;
  let initialShots = 0;
  let gcRuns = 0;
  let slowDiffs = 0;
  let diffErrors = 0;
  const verify = {
    events: 0,
    verifiedCount: 0,
    mismatchCount: 0,
    unknownCount: 0,
    unknownByReason: {},
  };
  const metrics = {
    events: 0,
    totalOps: 0,
    okOps: 0,
    errorOps: 0,
    diffTotalOps: 0,
    diffOkOps: 0,
    diffErrorOps: 0,
    diffSlowOps: 0,
    errorsByPhase: {},
  };
  const ledgerErrors = {
    loadErrors: 0,
    persistErrors: 0,
    samples: [],
  };

  for (const e of lines) {
    if (!e || typeof e !== 'object') continue;
    if (e.scope === 'gc' && e.phase === 'createRefs') {
      gcRuns += 1;
      const samples = Array.isArray(e.skippedHashes)
        ? e.skippedHashes
        : Array.isArray(e.skippedExamples)
          ? e.skippedExamples
          : [];
      for (const sample of samples) {
        skipped.add(String(sample).split('...')[0]);
      }
    }
    if (e.scope === 'heal' && e.phase === 'detect') {
      if (e.staleBaseline) heals += 1;
      else initialShots += 1;
    }
    if (e.scope === 'refuse') {
      const key = String(e.reason ?? 'unknown');
      refusals.set(key, (refusals.get(key) ?? 0) + 1);
    }
    if (e.scope === 'diff') {
      if ((e.durationMs ?? 0) >= 2000) slowDiffs += 1;
      if (e.status === 'error' || e.ok === false) diffErrors += 1;
    }
    if (e.scope === 'verify' && e.phase === 'turnScan') {
      verify.events += 1;
      verify.verifiedCount += Number(e.verifiedCount ?? 0);
      verify.mismatchCount += Number(e.mismatchCount ?? 0);
      verify.unknownCount += Number(e.unknownCount ?? 0);
      if (e.unknownByReason && typeof e.unknownByReason === 'object') {
        for (const [reason, count] of Object.entries(e.unknownByReason)) {
          verify.unknownByReason[reason] = (verify.unknownByReason[reason] ?? 0) + Number(count ?? 0);
        }
      }
    }
    if (e.scope === 'metrics' && e.phase === 'summary') {
      metrics.events += 1;
      metrics.totalOps += Number(e.totalOps ?? 0);
      metrics.okOps += Number(e.okOps ?? 0);
      metrics.errorOps += Number(e.errorOps ?? 0);
      metrics.diffTotalOps += Number(e.diffTotalOps ?? 0);
      metrics.diffOkOps += Number(e.diffOkOps ?? 0);
      metrics.diffErrorOps += Number(e.diffErrorOps ?? 0);
      metrics.diffSlowOps += Number(e.diffSlowOps ?? 0);
      if (e.errorsByPhase && typeof e.errorsByPhase === 'object') {
        for (const [phase, count] of Object.entries(e.errorsByPhase)) {
          metrics.errorsByPhase[phase] = (metrics.errorsByPhase[phase] ?? 0) + Number(count ?? 0);
        }
      }
    }
    if (e.scope === 'ledger' && e.status === 'error') {
      if (e.phase === 'load') ledgerErrors.loadErrors += 1;
      else if (e.phase === 'persist') ledgerErrors.persistErrors += 1;
      if (ledgerErrors.samples.length < 10) {
        ledgerErrors.samples.push({
          phase: String(e.phase ?? 'unknown'),
          sessionId: String(e.sessionId ?? ''),
          backup: e.backup ? String(e.backup) : undefined,
          error: e.error ? String(e.error) : undefined,
        });
      }
    }
  }
  return { skipped, refusals, heals, initialShots, gcRuns, slowDiffs, diffErrors, verify, metrics, ledgerErrors };
}

function main() {
  const argv = process.argv.slice(2);
  const verbose = argv.includes('--verbose');
  const asJson = argv.includes('--json');
  const days = argv.includes('--days') ? Number(argv[argv.indexOf('--days') + 1]) || 1 : 1;
  const limit = argv.includes('--limit') ? Number(argv[argv.indexOf('--limit') + 1]) || 40 : 40;

  const base = resolveUserDataDir();
  if (!existsSync(base)) {
    console.error(`✗ 数据目录不存在：${base}`);
    console.error('  提示：可用 CS_USER_DATA_DIR 指定隔离数据目录。');
    process.exit(1);
  }

  const sessions = loadSessions(base);
  const logs = recentLogLines(base, days);
  const stats = summarizeLogs(logs);
  const churn = scanChurn(base, sessions);
  const corruptBackups = scanCorruptBackups(base);

  const inspected = [];
  const repoHashes = new Map();
  for (const s of sessions) {
    const ledger = inspectLedger(base, s);
    inspected.push({ session: s, ledger });
    if (ledger.allHashes.length > 0) {
      const repo = join(base, 'shadow-git', repoNameFor(s.cwd));
      let set = repoHashes.get(repo);
      if (!set) {
        set = new Set();
        repoHashes.set(repo, set);
      }
      for (const h of ledger.allHashes) set.add(h);
    }
  }

  const repoResults = new Map();
  for (const [repo, hashSet] of repoHashes) {
    repoResults.set(repo, probeRepoConnectivity(repo, [...hashSet]));
  }

  const alive = [];
  const dangling = [];
  const noRepo = [];
  const noBaseline = [];
  const corruptLedgers = [];
  const activeHistoryDangling = [];
  const archivedHistoryDangling = [];
  const invariantRows = [];
  const e2Agg = { total: 0, verified: 0, unverified: 0 };
  let afterHashUnknownTotal = 0;

  for (const { session: s, ledger } of inspected) {
    e2Agg.total += ledger.e2Stats.total;
    e2Agg.verified += ledger.e2Stats.verified;
    e2Agg.unverified += ledger.e2Stats.unverified;
    afterHashUnknownTotal += ledger.afterHashUnknown;

    if (ledger.corrupt) {
      corruptLedgers.push(s);
    }
    if (ledger.invariantIssues.length > 0) {
      invariantRows.push({ session: s, issues: ledger.invariantIssues });
    }

    const repo = join(base, 'shadow-git', repoNameFor(s.cwd));
    const repoRes = repoResults.get(repo);
    const danglingSet = new Set(repoRes?.danglingHashes ?? []);

    if (!ledger.baselineHash) {
      noBaseline.push(s);
    } else if (!repoRes || !repoRes.repoExists) {
      noRepo.push({ ...s, hash: ledger.baselineHash });
    } else if (danglingSet.has(ledger.baselineHash) || !repoRes.aliveHashes.has(ledger.baselineHash)) {
      dangling.push({ ...s, hash: ledger.baselineHash });
    } else {
      alive.push({ ...s, hash: ledger.baselineHash });
    }

    if (repoRes?.repoExists && ledger.historyHashes.length > 0) {
      const badHistory = ledger.historyHashes.filter((h) => danglingSet.has(h) || !repoRes.aliveHashes.has(h));
      if (badHistory.length > 0) {
        const entry = { ...s, danglingCount: badHistory.length, sample: badHistory[0] };
        if (s.archived) archivedHistoryDangling.push(entry);
        else activeHistoryDangling.push(entry);
      }
    }
  }

  const connectivityFailures = [];
  for (const [repo, res] of repoResults) {
    if (res.repoExists && !res.connectivityOk) {
      connectivityFailures.push({
        repo,
        missingCount: res.missingObjects.length,
        missingSample: res.missingObjects.slice(0, 10),
        error: res.error,
      });
    }
  }

  dangling.sort((a, b) => Number(a.archived) - Number(b.archived));
  const danglingActive = dangling.filter((r) => !r.archived).length;
  const ledgerErrorTotal = stats.ledgerErrors.loadErrors + stats.ledgerErrors.persistErrors;

  let exitCode = 0;
  if (
    dangling.length > 0 ||
    activeHistoryDangling.length > 0 ||
    connectivityFailures.length > 0 ||
    corruptLedgers.length > 0
  ) {
    exitCode = 2;
  } else if (
    noRepo.length > 0 ||
    archivedHistoryDangling.length > 0 ||
    invariantRows.length > 0 ||
    corruptBackups.length > 0 ||
    ledgerErrorTotal > 0 ||
    stats.heals > 5 ||
    stats.skipped.size > 10
  ) {
    exitCode = 1;
  }

  if (asJson) {
    console.log(
      JSON.stringify(
        {
          userDataDir: base,
          days,
          sessionsWithCwd: sessions.length,
          baselined: {
            total: alive.length + dangling.length + noRepo.length,
            alive: alive.length,
            dangling: dangling.length,
            danglingActive,
            danglingArchived: dangling.length - danglingActive,
            noRepo: noRepo.length,
            noBaseline: noBaseline.length,
          },
          historyRefs: {
            activeDangling: activeHistoryDangling,
            archivedDangling: archivedHistoryDangling,
          },
          connectivityFailures,
          corruptLedgers: corruptLedgers.map((s) => ({ id: s.id, title: s.title, cwd: s.cwd })),
          corruptBackups,
          invariantIssues: invariantRows.map((r) => ({ id: r.session.id, title: r.session.title, issues: r.issues })),
          e2Stats: e2Agg,
          afterHashUnknownTotal,
          logs: {
            total: logs.length,
            gcRuns: stats.gcRuns,
            heals: stats.heals,
            initialShots: stats.initialShots,
            slowDiffs: stats.slowDiffs,
            diffErrors: stats.diffErrors,
            skippedCount: stats.skipped.size,
            refusals: Object.fromEntries(stats.refusals),
            verify: stats.verify,
            metrics: stats.metrics,
            ledgerErrors: stats.ledgerErrors,
          },
          churnCount: churn.length,
          exitCode,
        },
        null,
        2,
      ),
    );
    process.exit(exitCode);
  }

  console.log('='.repeat(78));
  console.log('影子 git 基线与全链台账健康快查');
  console.log('='.repeat(78));
  console.log(`数据目录        ${base}`);
  console.log(`有 cwd 的会话   ${sessions.length}`);
  console.log(`有基线台账      ${alive.length + dangling.length + noRepo.length}`);
  console.log(`  · 基线存活    ${alive.length}`);
  console.log(`  · 基线悬空    ${dangling.length}（未归档 ${danglingActive} / 已归档 ${dangling.length - danglingActive}）`);
  console.log(`  · 影子库缺失  ${noRepo.length}`);
  console.log(`无基线台账      ${noBaseline.length}`);
  console.log(
    `历史引用悬空    未归档 ${activeHistoryDangling.length} / 已归档 ${archivedHistoryDangling.length}`,
  );
  console.log(
    `对象图连通      异常仓库 ${connectivityFailures.length}/${repoResults.size} | 损坏台账 ${corruptLedgers.length} | 损坏备份 ${corruptBackups.length} | 不变量告警会话 ${invariantRows.length}`,
  );
  const e2Pct = e2Agg.total > 0 ? ((e2Agg.verified / e2Agg.total) * 100).toFixed(1) : 'N/A';
  console.log(
    `E2 台账核验     已核验 ${e2Agg.verified}/${e2Agg.total}（${e2Pct}%）| 未验证 ${e2Agg.unverified} | afterHashKnown=false ${afterHashUnknownTotal}`,
  );
  console.log(
    `近 ${days} 天日志  ${logs.length} 条（gc 轮次 ${stats.gcRuns} / 悬空自愈 ${stats.heals} / 首拍基线 ${stats.initialShots} / 慢 diff ${stats.slowDiffs} / diff 错误 ${stats.diffErrors}）`,
  );
  if (stats.verify.events > 0) {
    console.log(
      `  · verify      轮次 ${stats.verify.events}（verified=${stats.verify.verifiedCount}, mismatch=${stats.verify.mismatchCount}, unknown=${stats.verify.unknownCount}）`,
    );
  }
  if (stats.metrics.events > 0) {
    const errRate =
      stats.metrics.totalOps > 0 ? ((stats.metrics.errorOps / stats.metrics.totalOps) * 100).toFixed(2) : '0.00';
    console.log(
      `  · metrics     全量操作 ${stats.metrics.totalOps}（错误 ${stats.metrics.errorOps}, ${errRate}%）| diff ${stats.metrics.diffTotalOps}（失败 ${stats.metrics.diffErrorOps}, 慢 ${stats.metrics.diffSlowOps}）`,
    );
  }
  console.log('');

  if (dangling.length > 0) {
    console.log('🔴 基线悬空（台账 hash 在影子库中已不可解析 → 该会话变更清单会失真）：');
    for (const row of dangling.slice(0, limit)) {
      const tag = row.archived ? '[已归档] ' : '';
      console.log(`  · ${row.hash.slice(0, 8)}…  ${tag}${row.title.slice(0, 28).padEnd(28)}  ${row.id.slice(0, 8)}…  ${row.cwd}`);
    }
    if (dangling.length > limit) console.log(`  …另有 ${dangling.length - limit} 条（--limit 调大）`);
    console.log('  处置：进入该会话跑一个回合即触发基线自愈重拍；若持续复发，查同 root 的 gc 日志。');
    console.log('');
  }

  if (activeHistoryDangling.length > 0 || archivedHistoryDangling.length > 0) {
    console.log('🔴 台账历史引用悬空（marks / turns / lastUndoSafety）：');
    for (const row of [...activeHistoryDangling, ...archivedHistoryDangling].slice(0, limit)) {
      const tag = row.archived ? '[已归档] ' : '';
      console.log(`  · 缺 ${row.danglingCount} 个（示例 ${row.sample.slice(0, 8)}…）  ${tag}${row.title.slice(0, 28).padEnd(28)}  ${row.id.slice(0, 8)}…`);
    }
    console.log('');
  }

  if (connectivityFailures.length > 0) {
    console.log('🔴 影子仓库深层对象图缺失（subtree / blob 悬空）：');
    for (const f of connectivityFailures.slice(0, limit)) {
      console.log(`  · ${f.repo}  缺失对象=${f.missingCount}  样本=${f.missingSample.slice(0, 3).join(', ') || f.error || 'unknown'}`);
    }
    console.log('');
  }

  if (corruptLedgers.length > 0 || corruptBackups.length > 0 || ledgerErrorTotal > 0) {
    console.log('⚠️  变更台账损坏/落盘异常：');
    for (const s of corruptLedgers.slice(0, limit)) {
      console.log(`  · 损坏 JSON: ${s.title.slice(0, 28)}  ${s.id}.json`);
    }
    for (const b of corruptBackups.slice(0, limit)) {
      console.log(`  · 隔离损坏备份: ${b.file}`);
    }
    if (ledgerErrorTotal > 0) {
      console.log(`  · 日志台账异常: load=${stats.ledgerErrors.loadErrors} / persist=${stats.ledgerErrors.persistErrors}`);
    }
    console.log('');
  }

  if (invariantRows.length > 0) {
    console.log(`⚠️  台账结构不变量告警（${invariantRows.length} 个会话）：`);
    for (const r of invariantRows.slice(0, limit)) {
      console.log(`  · ${r.session.title.slice(0, 24).padEnd(24)} (${r.session.id.slice(0, 8)}…): ${r.issues.slice(0, 5).join(', ')}`);
    }
    console.log('');
  }

  if (noRepo.length > 0) {
    console.log('⚠️  影子库缺失（工作区被判拒或从未初始化 → 快照从未成功过）：');
    for (const row of noRepo.slice(0, limit)) {
      console.log(`  · ${row.title.slice(0, 28).padEnd(28)}  ${row.id.slice(0, 8)}…  ${row.cwd}`);
    }
    if (noRepo.length > limit) console.log(`  …另有 ${noRepo.length - limit} 条`);
    console.log('');
  }

  if (stats.skipped.size > 0) {
    console.log(`⚠️  近 ${days} 天 GC 跳过的 hash 前缀 ${stats.skipped.size} 个（前 10）：`);
    console.log(`  ${[...stats.skipped].slice(0, 10).join(', ')}`);
    console.log('');
  }

  if (stats.refusals.size > 0) {
    console.log('⚠️  近 N 天判拒原因分布：');
    for (const [reason, count] of stats.refusals) console.log(`  · ${reason} × ${count}`);
    console.log('');
  }

  if (churn.length > 0) {
    console.log(`⚠️  回合统计大面积增删候选 ${churn.length} 项（churn ≥ 1000 行，需人工核对是否本会话所为）：`);
    for (const row of churn.slice(0, limit)) {
      console.log(
        `  · +${row.adds}/-${row.dels}  ${row.rel}  ← 「${row.session.title.slice(0, 20)}」${row.session.id.slice(0, 8)}…（${row.turns} 回合）`,
      );
    }
    if (churn.length > limit) console.log(`  …另有 ${churn.length - limit} 项`);
    console.log('  说明：并发会话在同一工具窗口内的写入会被树差归因冻结，不是台账损坏。');
    console.log('');
  }

  if (verbose && alive.length > 0) {
    console.log(`✅ 基线存活会话（${alive.length}）：`);
    for (const row of alive.slice(0, limit)) {
      console.log(`  · ${row.hash.slice(0, 8)}…  ${row.title.slice(0, 28).padEnd(28)}  ${row.cwd}`);
    }
    if (alive.length > limit) console.log(`  …另有 ${alive.length - limit} 条`);
    console.log('');
  }

  if (exitCode === 0) {
    console.log('✅ 全链基线、对象图连通性与台账结构均健康。');
  } else if (exitCode === 1 && dangling.length === 0 && activeHistoryDangling.length === 0 && connectivityFailures.length === 0 && corruptLedgers.length === 0) {
    console.log('ℹ️  存在非损坏类告警（仓库缺失 / 已归档悬空 / 不变量或高频自愈）。');
  } else {
    console.log('🔴 发现严重完整性问题（请按上方红灯项排查）。');
  }
  console.log('='.repeat(78));

  process.exit(exitCode);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
