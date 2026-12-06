/**
 * ShadowGit 诊断工具（check-shadow-baselines.mjs / shadow_git_diag.py）回归测试：
 *  1. summarizeLogs 严格区分「真实悬空自愈（staleBaseline 非空）」与「新会话首拍基线」，
 *     并兼容解析 skippedHashes / skippedExamples 前缀；
 *  2. recentLogLines 按 UTC 当日末界截断，不因时区或运行时刻漏掉当日日志；
 *  3. resolveUserDataDir 优先读 CS_USER_DATA_DIR，且在 Antigravity 槽位隔离 HOME 下回退宿主目录；
 *  4. python3 scripts/shadow_git_diag.py 在模拟数据目录上端到端正常产出报告。
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';

import {
  collectLedgerRefs,
  inspectLedger,
  loadSessions,
  probeRepoConnectivity,
  recentLogLines,
  resolveUserDataDir,
  scanCorruptBackups,
  summarizeLogs,
} from '../scripts/check-shadow-baselines.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const dirs: string[] = [];

function resolvePythonBin(): string {
  for (const bin of process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']) {
    const probe = spawnSync(bin, ['--version'], { stdio: 'ignore' });
    if (probe.status === 0) return bin;
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}
const PYTHON_BIN = resolvePythonBin();

/**
 * 跑一次 scripts/shadow_git_diag.py，返回 stdout。
 *
 * 显式注入 PYTHONIOENCODING=cp1252：Windows 上 Python 的 stdout 一旦被管道重定向
 * （CI 捕获输出、`> report.md`）就会退回 ANSI 代码页，报告正文的中文与 emoji 曾直接
 * 抛 UnicodeEncodeError 让整条用例红（脚本侧已改成自己把 stdio 固定成 UTF-8）。
 * 这里主动复现该代码页，而不是依赖平台默认：Linux/macOS 默认 UTF-8 会把这条回归
 * 掩盖到 CI 的 Windows lane 才暴露，钉死 cp1252 才能在本地就把「报告按 UTF-8 输出、
 * 中文没被替换成 ?」守住（cp1252 既编不出中文也编不出 emoji，是比 cp936 更严的样本）。
 * 用 spawnSync 而非 execFileSync：失败时能把完整 stderr 带进断言消息，避免 CI 注解
 * 只剩一行被截断的「Traceback (most recent call last):」。
 */
function runDiagPy(userDataDir: string): string {
  const proc = spawnSync(PYTHON_BIN, [join(ROOT, 'scripts', 'shadow_git_diag.py'), '--days', '7', '--quiet'], {
    cwd: ROOT,
    env: { ...process.env, CS_USER_DATA_DIR: userDataDir, PYTHONIOENCODING: 'cp1252' },
    encoding: 'utf8',
  });
  expect(proc.status, `shadow_git_diag.py 退出码 ${proc.status}\n--- stderr ---\n${proc.stderr}`).toBe(0);
  return proc.stdout;
}

function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('ShadowGit 诊断工具口径校验', () => {
  it('1. summarizeLogs 区分真实悬空自愈与首拍基线，并兼容 skippedHashes/skippedExamples', () => {
    const res = summarizeLogs([
      { scope: 'heal', phase: 'detect', status: 'success', newBaseline: '1111aaaa...' },
      { scope: 'heal', phase: 'detect', status: 'success', newBaseline: '2222bbbb...' },
      { scope: 'heal', phase: 'detect', status: 'warn', staleBaseline: 'deadbeef...', newBaseline: '3333cccc...' },
      {
        scope: 'gc',
        phase: 'createRefs',
        status: 'warn',
        skippedHashes: ['abcd1234... (non-existent)'],
        skippedCount: 1,
      },
      {
        scope: 'gc',
        phase: 'createRefs',
        status: 'warn',
        skippedExamples: ['ef567890... (non-existent)'],
      },
      { scope: 'diff', phase: 'diffStat', status: 'success', durationMs: 2500 },
      { scope: 'diff', phase: 'diffStat', status: 'success', durationMs: 500 },
    ]);

    expect(res.heals).toBe(1);
    expect(res.initialShots).toBe(2);
    expect(res.gcRuns).toBe(2);
    expect(res.slowDiffs).toBe(1);
    expect([...res.skipped]).toEqual(['abcd1234', 'ef567890']);
  });

  it('2. recentLogLines 按 UTC 当日末截断且保留当日与 N 天前边界文件', () => {
    const base = makeTmp('diag-recent-');
    const logDir = join(base, 'logs');
    mkdirSync(logDir, { recursive: true });
    writeFileSync(join(logDir, 'shadow-git-2026-11-18.jsonl'), JSON.stringify({ id: 'today' }) + '\n', 'utf8');
    writeFileSync(join(logDir, 'shadow-git-2026-11-17.jsonl'), JSON.stringify({ id: 'yesterday' }) + '\n', 'utf8');
    writeFileSync(join(logDir, 'shadow-git-2026-11-10.jsonl'), JSON.stringify({ id: 'old' }) + '\n', 'utf8');

    const now = Date.parse('2026-11-18T12:00:00Z');
    const lines1d = recentLogLines(base, 1, now) as Array<{ id: string }>;
    expect(lines1d.map((l) => l.id)).toEqual(['yesterday', 'today']);
  });

  it('3. resolveUserDataDir 支持 CS_USER_DATA_DIR 与 Antigravity 槽位 HOME 回退', () => {
    const root = makeTmp('diag-udir-');
    const hostCyberSlots = join(root, 'CyberSlots');
    const slotHome = join(hostCyberSlots, 'antigravity', 'accounts', 'slot-8', 'home');
    mkdirSync(join(hostCyberSlots, 'logs'), { recursive: true });
    mkdirSync(slotHome, { recursive: true });

    expect(resolveUserDataDir({ CS_USER_DATA_DIR: '/custom/dir', HOME: slotHome }, 'linux')).toBe('/custom/dir');
    expect(resolveUserDataDir({ HOME: slotHome }, 'linux')).toBe(hostCyberSlots);
  });

  it('4. loadSessions 保留 archived 状态且兼容数组与对象两种格式', () => {
    const base = makeTmp('diag-sess-');
    writeFileSync(
      join(base, 'sessions.json'),
      JSON.stringify([
        { id: 's-active', title: 'Active', cwd: '/tmp/a' },
        { id: 's-arch', title: 'Archived', cwd: '/tmp/b', archived: true },
      ]),
      'utf8',
    );
    const sessions = loadSessions(base);
    expect(sessions).toEqual([
      { id: 's-active', title: 'Active', cwd: '/tmp/a', archived: false },
      { id: 's-arch', title: 'Archived', cwd: '/tmp/b', archived: true },
    ]);
  });

  it('5. python3 scripts/shadow_git_diag.py 端到端加载 JSONL 并生成正确口径报告', () => {
    const base = makeTmp('diag-py-');
    const logDir = join(base, 'logs');
    mkdirSync(logDir, { recursive: true });
    const today = new Date().toISOString().slice(0, 10);
    const nowMs = Date.now();
    const events = [
      { ts: nowMs, traceId: 't1', root: 'repo', scope: 'heal', phase: 'detect', status: 'success', newBaseline: 'aaaa1111...' },
      { ts: nowMs, traceId: 't2', root: 'repo', scope: 'heal', phase: 'detect', status: 'success', newBaseline: 'bbbb2222...' },
      { ts: nowMs, traceId: 't3', root: 'repo', scope: 'heal', phase: 'detect', status: 'warn', staleBaseline: 'deadbeef...', newBaseline: 'cccc3333...' },
      {
        ts: nowMs,
        traceId: 't4',
        root: 'repo',
        scope: 'gc',
        phase: 'createRefs',
        status: 'warn',
        keptRefs: 10,
        skippedCount: 42,
        skippedHashes: ['abcd1234... (non-existent)'],
      },
      { ts: nowMs, traceId: 't5', root: 'repo', scope: 'snapshot', phase: 'writeTree', status: 'success', durationMs: 120 },
      { ts: nowMs, traceId: 't6', root: 'repo', scope: 'diff', phase: 'diffStat', status: 'success', durationMs: 2400 },
    ];
    writeFileSync(
      join(logDir, `shadow-git-${today}.jsonl`),
      events.map((e) => JSON.stringify(e)).join('\n') + '\n',
      'utf8',
    );

    const out = runDiagPy(base);

    expect(out).toContain('总操作数 | 6');
    expect(out).toContain('检测到悬空自愈**: 1');
    expect(out).toContain('新会话首拍基线**: 2');
    expect(out).toContain('累计 skippedCount**: 42');
    expect(out).toContain('snapshot/writeTree');
    expect(out).toContain('diff/diffStat');
    expect(out).toContain('<2000ms');
  });

  it('6. summarizeLogs 与 shadow_git_diag.py 汇总 verify / metrics / ledger 与 sessionId/caller', () => {
    const events = [
      {
        scope: 'verify',
        phase: 'turnScan',
        status: 'warn',
        sessionId: 'sess-1234',
        caller: 'scanTurnEnd',
        verifiedCount: 4,
        mismatchCount: 1,
        unknownCount: 2,
        unknownByReason: { 'patch-apply-failed': 2 },
      },
      {
        scope: 'metrics',
        phase: 'summary',
        status: 'warn',
        periodMs: 60_000,
        totalOps: 20,
        okOps: 18,
        errorOps: 2,
        diffTotalOps: 12,
        diffOkOps: 10,
        diffErrorOps: 2,
        diffSlowOps: 1,
        errorsByPhase: { diffNames: 2 },
      },
      {
        scope: 'ledger',
        phase: 'load',
        status: 'error',
        sessionId: 'sess-corrupt',
        backup: 'sess-corrupt.json.corrupt.bak.1',
        error: 'bad json',
      },
      {
        scope: 'diff',
        phase: 'diffRaw',
        status: 'error',
        ok: false,
        durationMs: 2500,
        sessionId: 'sess-1234',
        caller: 'revert',
        error: 'bad tree',
      },
    ];

    const summary = summarizeLogs(events);
    expect(summary.diffErrors).toBe(1);
    expect(summary.verify).toEqual({
      events: 1,
      verifiedCount: 4,
      mismatchCount: 1,
      unknownCount: 2,
      unknownByReason: { 'patch-apply-failed': 2 },
    });
    expect(summary.metrics).toMatchObject({
      events: 1,
      totalOps: 20,
      okOps: 18,
      errorOps: 2,
      diffTotalOps: 12,
      diffOkOps: 10,
      diffErrorOps: 2,
      diffSlowOps: 1,
      errorsByPhase: { diffNames: 2 },
    });
    expect(summary.ledgerErrors).toMatchObject({
      loadErrors: 1,
      persistErrors: 0,
    });

    const base = makeTmp('diag-py-ext-');
    const logDir = join(base, 'logs');
    mkdirSync(logDir, { recursive: true });
    const today = new Date().toISOString().slice(0, 10);
    writeFileSync(
      join(logDir, `shadow-git-${today}.jsonl`),
      events.map((e) => JSON.stringify({ ts: Date.now(), traceId: 't-ext', root: 'repo', ...e })).join('\n') + '\n',
      'utf8',
    );
    const out = runDiagPy(base);

    expect(out).toContain('全局操作指标分母');
    expect(out).toContain('20');
    expect(out).toContain('E2 回执核验统计');
    expect(out).toContain('4 / 7');
    expect(out).toContain('patch-apply-failed=2');
    expect(out).toContain('变更台账异常');
    expect(out).toContain('sess-corrupt.json.corrupt.bak.1');
    expect(out).toContain('sess-123 / revert');
    expect(out).toContain('E2 回执与磁盘现态不一致');
    expect(out).toContain('变更台账损坏或写盘失败');
  });

  it('7. collectLedgerRefs / inspectLedger / scanCorruptBackups 核验台账结构不变量与损坏备份', () => {
    const base = makeTmp('diag-inspect-');
    const changesDir = join(base, 'changes');
    mkdirSync(changesDir, { recursive: true });
    const h = (ch: string) => ch.repeat(40);

    const refs = collectLedgerRefs({
      baselineHash: h('a'),
      marks: [{ messageId: 'm1', hash: h('b'), ts: 1 }],
      turns: [{ before: h('a'), after: h('c'), files: ['x.ts'], ts: 2 }],
      lastUndoSafety: { hash: h('d'), ts: 3 },
    });
    expect(refs.baselineHash).toBe(h('a'));
    expect(refs.historyHashes).toEqual([h('b'), h('c'), h('d')]);
    expect(refs.allHashes).toEqual([h('a'), h('b'), h('c'), h('d')]);

    // 写入带孤儿文件/坏 lastWriteHash/afterHashKnown=false 的台账 + 损坏台账 + 隔离备份
    const cwd = join(base, 'repo');
    writeFileSync(
      join(changesDir, 's-inv.json'),
      JSON.stringify({
        baselineHash: h('a'),
        touched: { [join(cwd, 'ok.ts')]: 1 },
        accepted: {},
        marks: [],
        turns: [
          {
            before: h('a'),
            after: h('e'),
            files: ['ok.ts', 'orphan.ts'],
            ts: 2,
            stats: {
              'ok.ts': { adds: 1, dels: 0, status: 'modified', afterHash: h('1'), afterHashKnown: true, tier: 'E2', verified: true },
              'orphan.ts': { adds: 1, dels: 0, status: 'modified', afterHash: null, afterHashKnown: false, tier: 'E2', verified: false },
            },
          },
        ],
        lastWriteHash: { [join(cwd, 'ok.ts')]: 'not-a-hex' },
      }),
    );
    writeFileSync(join(changesDir, 's-corrupt.json'), '{broken');
    writeFileSync(join(changesDir, 's-corrupt.json.corrupt-20261118-100000'), '{broken');

    const inspected = inspectLedger(base, { id: 's-inv', cwd });
    expect(inspected.corrupt).toBe(false);
    expect(inspected.e2Stats).toEqual({ total: 2, verified: 1, unverified: 1 });
    expect(inspected.afterHashUnknown).toBe(1);
    expect(inspected.invariantIssues).toEqual(
      expect.arrayContaining([
        'invalid-lastWriteHash:' + join(cwd, 'ok.ts'),
        'orphan-turn-file:t0:orphan.ts',
        'degraded-afterHash:t0:orphan.ts',
      ]),
    );

    const corruptRes = inspectLedger(base, { id: 's-corrupt', cwd });
    expect(corruptRes.corrupt).toBe(true);
    expect(scanCorruptBackups(base)).toEqual([
      {
        file: 's-corrupt.json.corrupt-20261118-100000',
        path: join(changesDir, 's-corrupt.json.corrupt-20261118-100000'),
        sessionId: 's-corrupt',
      },
    ]);
  });

  it('8. probeRepoConnectivity 与 check-shadow-baselines --json 识别悬空历史与深层缺失 blob', () => {
    const base = makeTmp('diag-conn-');
    const work = join(base, 'work');
    const changesDir = join(base, 'changes');
    const shadowRepo = join(base, 'shadow-git', createHash('sha1').update(work).digest('hex'));
    mkdirSync(join(work, 'sub'), { recursive: true });
    mkdirSync(changesDir, { recursive: true });
    mkdirSync(shadowRepo, { recursive: true });

    execFileSync('git', ['init', '--bare', shadowRepo], { stdio: 'ignore' });
    writeFileSync(join(work, 'top.txt'), 'top\n');
    writeFileSync(join(work, 'sub', 'deep.txt'), 'deep-v1\n');
    const gitEnv = { ...process.env, GIT_DIR: shadowRepo, GIT_WORK_TREE: work };
    execFileSync('git', ['add', '-A'], { env: gitEnv });
    const tree1 = execFileSync('git', ['write-tree'], { env: gitEnv, encoding: 'utf8' }).trim();

    writeFileSync(join(work, 'sub', 'deep.txt'), 'deep-v2\n');
    execFileSync('git', ['add', '-A'], { env: gitEnv });
    const tree2 = execFileSync('git', ['write-tree'], { env: gitEnv, encoding: 'utf8' }).trim();

    // 1. 完整连通
    const okConn = probeRepoConnectivity(shadowRepo, [tree1, tree2]);
    expect(okConn.connectivityOk).toBe(true);
    expect(okConn.missingObjects).toEqual([]);
    expect(okConn.danglingHashes).toEqual([]);

    // 2. 删除 tree2 下的深层 blob（顶层 tree2 仍在），并传入一个悬空 history hash
    const deep2Blob = execFileSync('git', ['--git-dir', shadowRepo, 'rev-parse', `${tree2}:sub/deep.txt`], {
      encoding: 'utf8',
    }).trim();
    rmSync(join(shadowRepo, 'objects', deep2Blob.slice(0, 2), deep2Blob.slice(2)), { force: true });

    const fakeHistory = 'c'.repeat(40);
    const brokenConn = probeRepoConnectivity(shadowRepo, [tree1, tree2, fakeHistory]);
    expect(brokenConn.danglingHashes).toEqual([fakeHistory]);
    expect(brokenConn.aliveHashes.has(tree1)).toBe(true);
    expect(brokenConn.aliveHashes.has(tree2)).toBe(true);
    expect(brokenConn.connectivityOk).toBe(false);
    expect(brokenConn.missingObjects).toContain(deep2Blob);

    // 3. 端到端跑 check-shadow-baselines.mjs --json -> exit 2 + JSON 含连通性与悬空历史报告
    writeFileSync(
      join(base, 'sessions.json'),
      JSON.stringify([{ id: 's-conn', title: 'ConnTest', cwd: work }]),
    );
    writeFileSync(
      join(changesDir, 's-conn.json'),
      JSON.stringify({
        baselineHash: tree1,
        touched: { [join(work, 'sub', 'deep.txt')]: 1 },
        accepted: {},
        marks: [{ messageId: 'm1', hash: fakeHistory, ts: 1 }],
        turns: [{ before: tree1, after: tree2, files: ['sub/deep.txt'], ts: 2 }],
      }),
    );

    const proc = spawnSync(process.execPath, [join(ROOT, 'scripts', 'check-shadow-baselines.mjs'), '--json'], {
      cwd: ROOT,
      env: { ...process.env, CS_USER_DATA_DIR: base },
      encoding: 'utf8',
    });
    expect(proc.status).toBe(2);
    const report = JSON.parse(proc.stdout) as {
      baselined: { alive: number; dangling: number };
      historyRefs: { activeDangling: Array<{ id: string }> };
      connectivityFailures: Array<{ missingSample: string[] }>;
      exitCode: number;
    };
    expect(report.exitCode).toBe(2);
    expect(report.baselined.alive).toBe(1);
    expect(report.baselined.dangling).toBe(0);
    expect(report.historyRefs.activeDangling.map((r) => r.id)).toContain('s-conn');
    expect(report.connectivityFailures[0]?.missingSample).toContain(deep2Blob);
  });
});
