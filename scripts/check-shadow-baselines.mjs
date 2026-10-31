#!/usr/bin/env node

/**
 * check-shadow-baselines.mjs — 影子 git 基线健康快查（**权威判据：git 对象存在性**）
 *
 * 用法：
 *   node scripts/check-shadow-baselines.mjs [--verbose] [--days N] [--limit N]
 *
 * 判据来源（三层，逐层可独立解释）：
 *   ① 台账：`<userData>/changes/<sessionId>.json` 的 `baselineHash`（裸 tree 引用）；
 *   ② 仓库：`<userData>/shadow-git/<sha1(cwd)>`（与 `ShadowGit.repoNameFor` 同口径）；
 *   ③ 存活：`git --git-dir=<repo> cat-file -e <hash>^{tree}` —— 唯一权威判据。
 *
 * 为什么不能只看日志：日志只覆盖「跑过 gc 的那几轮」，而悬空是**累积事实**。
 * 直接问 git 对象库，才能回答「此刻这个会话的基线还在不在」。
 *
 * 退出码：0 = 健康；1 = 有告警（仓库缺失 / 自愈频繁）；2 = 有悬空基线。
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/** 与 `ShadowGit.repoNameFor` 同口径：root 的 sha1 十六进制。 */
function repoNameFor(root) {
  return createHash('sha1').update(root).digest('hex');
}

function userDataDir() {
  // 隔离运行优先（与主进程 CS_USER_DATA_DIR 同一开关，探针不污染真实台账）。
  if (process.env.CS_USER_DATA_DIR) return process.env.CS_USER_DATA_DIR;
  if (process.platform === 'darwin') {
    return join(process.env.HOME ?? '', 'Library', 'Application Support', 'CyberSlots');
  }
  if (process.platform === 'win32') return join(process.env.APPDATA ?? '', 'CyberSlots');
  return join(process.env.HOME ?? '', '.config', 'CyberSlots');
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/** 会话台账：`sessions.json` 是 meta 数组（id / cwd / title）。 */
function loadSessions(base) {
  const raw = readJson(join(base, 'sessions.json'), []);
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.sessions) ? raw.sessions : [];
  return list
    .map((s) => ({
      id: String(s?.id ?? ''),
      title: String(s?.title ?? '(无标题)'),
      cwd: String(s?.cwd ?? ''),
    }))
    .filter((s) => s.id && s.cwd);
}

/** 变更台账：`changes/<id>.json` 的 baselineHash（缺失/损坏 → null）。 */
function baselineOf(base, sessionId) {
  const ledger = readJson(join(base, 'changes', `${sessionId}.json`), null);
  const hash = ledger?.baselineHash;
  return typeof hash === 'string' && hash ? hash : null;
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
function scanChurn(base, sessions) {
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

/** 快照 tree 是否仍可解析（仓库缺失时返回 'no-repo'，与「对象悬空」严格区分）。 */
function probeSnapshot(base, cwd, hash) {
  const repo = join(base, 'shadow-git', repoNameFor(cwd));
  if (!existsSync(join(repo, 'HEAD'))) return 'no-repo';
  try {
    execFileSync('git', ['--git-dir', repo, 'cat-file', '-e', `${hash}^{tree}`], {
      stdio: 'ignore',
      windowsHide: true,
    });
    return 'alive';
  } catch {
    return 'dangling';
  }
}

/** 近 N 天的影子 git JSONL（按文件名日期过滤，不依赖 mtime）。 */
function recentLogLines(base, days) {
  const logDir = join(base, 'logs');
  if (!existsSync(logDir)) return [];
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  const lines = [];
  for (const name of readdirSync(logDir)) {
    const m = /^shadow-git-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
    if (!m) continue;
    if (Date.parse(`${m[1]}T00:00:00Z`) < cutoff) continue;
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

/** 从日志汇总：GC 跳过集 / 自愈次数 / 判拒原因分布 / 慢 diff 样本。 */
function summarizeLogs(lines) {
  const skipped = new Set();
  const refusals = new Map();
  let heals = 0;
  let gcRuns = 0;
  let slowDiffs = 0;
  for (const e of lines) {
    if (e.scope === 'gc' && e.phase === 'createRefs') {
      gcRuns += 1;
      for (const sample of Array.isArray(e.skippedHashes) ? e.skippedHashes : []) {
        skipped.add(String(sample).split('...')[0]);
      }
    }
    if (e.scope === 'heal' && e.phase === 'detect') heals += 1;
    if (e.scope === 'refuse') {
      const key = String(e.reason ?? 'unknown');
      refusals.set(key, (refusals.get(key) ?? 0) + 1);
    }
    if (e.scope === 'diff' && (e.durationMs ?? 0) >= 2000) slowDiffs += 1;
  }
  return { skipped, refusals, heals, gcRuns, slowDiffs };
}

function main() {
  const argv = process.argv.slice(2);
  const verbose = argv.includes('--verbose');
  const days = argv.includes('--days') ? Number(argv[argv.indexOf('--days') + 1]) || 1 : 1;
  const limit = argv.includes('--limit') ? Number(argv[argv.indexOf('--limit') + 1]) || 40 : 40;

  const base = userDataDir();
  if (!existsSync(base)) {
    console.error(`✗ 数据目录不存在：${base}`);
    console.error('  提示：可用 CS_USER_DATA_DIR 指定隔离数据目录。');
    process.exit(1);
  }

  const sessions = loadSessions(base);
  const logs = recentLogLines(base, days);
  const stats = summarizeLogs(logs);
  const churn = scanChurn(base, sessions);

  const alive = [];
  const dangling = [];
  const noRepo = [];
  const noBaseline = [];
  const cache = new Map();

  for (const s of sessions) {
    const hash = baselineOf(base, s.id);
    if (!hash) {
      noBaseline.push(s);
      continue;
    }
    const key = `${s.cwd}|${hash}`;
    let verdict = cache.get(key);
    if (!verdict) {
      verdict = probeSnapshot(base, s.cwd, hash);
      cache.set(key, verdict);
    }
    const row = { ...s, hash };
    if (verdict === 'alive') alive.push(row);
    else if (verdict === 'dangling') dangling.push(row);
    else noRepo.push(row);
  }

  console.log('='.repeat(78));
  console.log('影子 git 基线健康快查');
  console.log('='.repeat(78));
  console.log(`数据目录        ${base}`);
  console.log(`有 cwd 的会话   ${sessions.length}`);
  console.log(`有基线台账      ${alive.length + dangling.length + noRepo.length}`);
  console.log(`  · 基线存活    ${alive.length}`);
  console.log(`  · 基线悬空    ${dangling.length}`);
  console.log(`  · 影子库缺失  ${noRepo.length}`);
  console.log(`无基线台账      ${noBaseline.length}`);
  console.log(`近 ${days} 天日志  ${logs.length} 条（gc 轮次 ${stats.gcRuns} / 自愈 ${stats.heals} / 慢 diff ${stats.slowDiffs}）`);
  console.log('');

  if (dangling.length > 0) {
    console.log('🔴 基线悬空（台账 hash 在影子库中已不可解析 → 该会话变更清单会失真）：');
    for (const row of dangling.slice(0, limit)) {
      console.log(`  · ${row.hash.slice(0, 8)}…  ${row.title.slice(0, 28).padEnd(28)}  ${row.id.slice(0, 8)}…  ${row.cwd}`);
    }
    if (dangling.length > limit) console.log(`  …另有 ${dangling.length - limit} 条（--limit 调大）`);
    console.log('  处置：进入该会话跑一个回合即触发基线自愈重拍；若持续复发，查同 root 的 gc 日志。');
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

  if (dangling.length === 0 && noRepo.length === 0) {
    console.log('✅ 未发现悬空基线。');
  } else if (dangling.length === 0) {
    console.log('ℹ️  无悬空基线（仅有影子库缺失的会话，属判拒/未初始化，不是数据损坏）。');
  }
  console.log('='.repeat(78));

  if (dangling.length > 0) process.exit(2);
  if (noRepo.length > 0 || stats.heals > 5 || stats.skipped.size > 10) process.exit(1);
  process.exit(0);
}

main();
