#!/usr/bin/env node
/**
 * ci-rolling-push.mjs — 面向快速迭代的滚动云端 CI 预检脚本（origin/ci/rolling）。
 *
 * 解决的问题：开发机（Linux）连续多日本地提交 `main` 而不触发云端 Windows CI，
 * 导致跨 OS 差异、静态门禁漂移与活体 E2E 问题全部积压到发版日集中引爆。
 *
 * 工作原理：
 *   1. 只读本地 `refs/heads/main` 的 SHA，绝不触碰工作区/暂存区/当前检出分支（多会话并行安全）；
 *   2. 若 `refs/heads/main` 领先于 `origin/main` 与 `origin/ci/rolling`（且改动不全命中 ci.yml paths-ignore），
 *      强制更新远端滚动预检分支 `+refs/heads/main:refs/heads/ci/rolling`（不碰 origin/main，不触发 dist-desktop.yml，
 *      且受 `.git/hooks/pre-push` 隐私防火墙保护；ci.yml 自带 cancel-in-progress 自动取消旧 run）；
 *   3. 若本机 `gh` 已登录（绝不走 60 次/小时匿名限流），拉取 `ci/rolling` 最新一次 ci.yml 状态，
 *      落盘 `.dev/ci-rolling-status.json`；若失败且未提醒过该 runId，则通过 `notify-send` 发桌面通知；
 *   4. `release.yml` 的 CI 绿灯门禁按 `head_sha + event=push` 核验、不限分支名 ——
 *      `ci/rolling` 跑绿的提交快进到 `main` 后可直接打 tag 发版，免去发版前再等一轮 CI。
 *
 * 命令：
 *   node scripts/ci-rolling-push.mjs                  # 检查并按需推送 ci/rolling + 同步最近结果
 *   node scripts/ci-rolling-push.mjs --status         # 只读查看当前本地/远端对齐与最近 ci/rolling 状态
 *   node scripts/ci-rolling-push.mjs --dry-run        # 只计算决策，不推送、不通知
 *   node scripts/ci-rolling-push.mjs --force          # 强制推送当前 refs/heads/main 到 ci/rolling
 *   node scripts/ci-rolling-push.mjs --install-timer [--interval 2h]
 *                                                     # 安装并启用 systemd --user 定时任务（默认每 2 小时）
 *   node scripts/ci-rolling-push.mjs --uninstall-timer
 *                                                     # 停用并删除 systemd --user 定时任务
 *   node scripts/ci-rolling-push.mjs --selftest       # 临时仓 + 裸远端 + 判定/去重/Unit 生成自检
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isDirectExecution } from './module-main.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const DEFAULT_BRANCH = 'ci/rolling';
const DEFAULT_REMOTE = 'origin';
const DEFAULT_SOURCE_REF = 'refs/heads/main';
const DEFAULT_INTERVAL = '2h';
const UNIT_BASE = 'cyberslots-ci-rolling';
const TARGET_BRANCH_RE = /^ci\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/u;
const INTERVAL_RE = /^[1-9]\d*(?:m|min|h|d)$/u;

/** 与 `.github/workflows/ci.yml` 的 `on.push.paths-ignore` 保持同口径。 */
export function isCiIgnoredPath(relPath) {
  const p = String(relPath ?? '').replace(/\\/gu, '/').replace(/^\.\//u, '');
  if (!p) return true;
  if (/^README[^/]*$/u.test(p)) return true;
  if (p.startsWith('assets/')) return true;
  if (p.startsWith('docs/images/')) return true;
  return false;
}

/** 强校验目标滚动分支名（fail-closed：严禁误推 main / master / tag / 路径穿越）。 */
export function assertSafeRollingBranch(branch) {
  const b = String(branch ?? '').trim();
  if (!TARGET_BRANCH_RE.test(b) || b.includes('..')) {
    throw new Error(`目标预检分支必须位于 ci/* 下且不含路径穿越，收到：${String(branch)}`);
  }
  return b;
}

/** 强校验 systemd OnUnitActiveSec 周期表达（fail-closed，防 unit 注入）。 */
export function assertValidInterval(interval) {
  const v = String(interval ?? '').trim();
  if (!INTERVAL_RE.test(v)) {
    throw new Error(`定时器周期非法：${String(interval)}（示例：30m / 1h / 2h / 1d）`);
  }
  return v;
}

/**
 * 纯函数：决定本次是否需要推送 `refs/heads/main` 到 `ci/rolling`。
 *
 * @param {{
 *   localMain: string,
 *   remoteMain: string | null,
 *   remoteRolling: string | null,
 *   changedFiles: string[] | null,
 *   force?: boolean,
 * }} input
 * @returns {{ shouldPush: boolean, reason: string }}
 */
export function decideRollingPush({ localMain, remoteMain, remoteRolling, changedFiles, force = false }) {
  if (!localMain) return { shouldPush: false, reason: 'missing-local-main' };
  if (force) return { shouldPush: true, reason: 'forced' };
  if (remoteRolling && localMain === remoteRolling) {
    return { shouldPush: false, reason: 'already-probed-rolling' };
  }
  if (remoteMain && localMain === remoteMain) {
    return { shouldPush: false, reason: 'synced-with-origin-main' };
  }
  if (Array.isArray(changedFiles) && changedFiles.length > 0 && changedFiles.every(isCiIgnoredPath)) {
    return { shouldPush: false, reason: 'paths-ignore-only' };
  }
  return { shouldPush: true, reason: remoteRolling ? 'ahead-of-rolling' : 'initial-rolling-push' };
}

/**
 * 纯函数：判定是否需要触发桌面失败通知（按 runId / 失败 SHA 去重，避免重复刷屏）。
 *
 * @param {{
 *   latestRun: { databaseId?: number, status?: string, conclusion?: string, headSha?: string, url?: string, displayTitle?: string } | null,
 *   state: { lastNotifiedRunId?: number | null, lastNotifiedPushErrorSha?: string | null },
 *   pushError?: { sha: string, detail: string } | null,
 * }} input
 */
export function evaluateNotification({ latestRun = null, state = {}, pushError = null }) {
  const nextState = {
    lastNotifiedRunId: state?.lastNotifiedRunId ?? null,
    lastNotifiedPushErrorSha: state?.lastNotifiedPushErrorSha ?? null,
  };
  if (pushError) {
    if (nextState.lastNotifiedPushErrorSha === pushError.sha) {
      return { shouldNotify: false, title: '', body: '', nextState };
    }
    nextState.lastNotifiedPushErrorSha = pushError.sha;
    return {
      shouldNotify: true,
      title: 'CyberSlots 滚动 CI 推送被拒',
      body: `${pushError.sha.slice(0, 9)} 推送 ci/rolling 失败：${pushError.detail}`,
      nextState,
    };
  }
  if (latestRun?.status === 'completed') {
    if (latestRun.conclusion === 'failure' || latestRun.conclusion === 'timed_out') {
      const id = Number(latestRun.databaseId);
      if (Number.isFinite(id) && nextState.lastNotifiedRunId !== id) {
        nextState.lastNotifiedRunId = id;
        const sha = String(latestRun.headSha ?? '').slice(0, 9);
        const title = String(latestRun.displayTitle ?? '').trim();
        const url = String(latestRun.url ?? '').trim();
        return {
          shouldNotify: true,
          title: `CyberSlots CI (ci/rolling) 失败`,
          body: [sha && title ? `${sha} · ${title}` : sha || title, url].filter(Boolean).join('\n'),
          nextState,
        };
      }
    } else if (latestRun.conclusion === 'success') {
      nextState.lastNotifiedPushErrorSha = null;
    }
  }
  return { shouldNotify: false, title: '', body: '', nextState };
}

/** 生成 systemd --user 的 service 与 timer 单元文件内容（纯函数，零硬编码路径）。 */
export function renderSystemdUnits({
  repoRoot,
  nodePath,
  homeDir,
  branch = DEFAULT_BRANCH,
  interval = DEFAULT_INTERVAL,
}) {
  const safeBranch = assertSafeRollingBranch(branch);
  const safeInterval = assertValidInterval(interval);
  // systemd unit 恒为 POSIX 路径口径：固定 `path.posix`，否则 Windows runner 上 selftest 会被
  // win32 反斜杠判红（该单元只在 Linux 生效，见 installTimer 的平台护栏）。
  const scriptPath = path.posix.join(repoRoot, 'scripts', 'ci-rolling-push.mjs');
  const pathParts = [
    path.posix.dirname(nodePath),
    homeDir ? path.posix.join(homeDir, '.local', 'bin') : '',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ].filter(Boolean);
  const dedupedPath = [...new Set(pathParts)].join(':');
  const quote = (s) => `"${String(s).replace(/\\/gu, '\\\\').replace(/"/gu, '\\"')}"`;

  const service = [
    '[Unit]',
    'Description=CyberSlots rolling CI precheck push (refs/heads/main -> origin/ci/rolling)',
    'After=network-online.target',
    '',
    '[Service]',
    'Type=oneshot',
    `WorkingDirectory=${repoRoot}`,
    `Environment=${quote(`PATH=${dedupedPath}`)}`,
    `ExecStart=${quote(nodePath)} ${quote(scriptPath)} --branch ${safeBranch}`,
    '',
  ].join('\n');

  const timer = [
    '[Unit]',
    'Description=Periodic CyberSlots rolling CI precheck (every ' + safeInterval + ')',
    '',
    '[Timer]',
    'OnBootSec=10m',
    `OnUnitActiveSec=${safeInterval}`,
    'RandomizedDelaySec=2m',
    'Persistent=true',
    '',
    '[Install]',
    'WantedBy=timers.target',
    '',
  ].join('\n');

  return { service, timer };
}

function runCmd(cmd, args, { cwd = ROOT, env = process.env } = {}) {
  return spawnSync(cmd, args, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

function resolveRefSha(cwd, ref, env = process.env) {
  const res = runCmd('git', ['rev-parse', '--verify', '--quiet', ref], { cwd, env });
  if (res.status !== 0) return null;
  const sha = String(res.stdout ?? '').trim();
  return /^[0-9a-f]{40}$/iu.test(sha) ? sha : null;
}

function queryRemoteRefs(cwd, remote, branch, env = process.env) {
  const rollingRef = `refs/heads/${branch}`;
  const res = runCmd('git', ['ls-remote', '--heads', remote, 'refs/heads/main', rollingRef], { cwd, env });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`git ls-remote ${remote} 失败：${(res.stderr || res.stdout || '').trim()}`);
  }
  let remoteMain = null;
  let remoteRolling = null;
  for (const line of String(res.stdout ?? '').split(/\r?\n/u)) {
    const m = /^([0-9a-f]{40})\s+(\S+)$/iu.exec(line.trim());
    if (!m) continue;
    if (m[2] === 'refs/heads/main') remoteMain = m[1];
    if (m[2] === rollingRef) remoteRolling = m[1];
  }
  return { remoteMain, remoteRolling };
}

function listChangedFilesIfComparable(cwd, baseSha, headSha, env = process.env) {
  if (!baseSha || !headSha) return null;
  const exists = runCmd('git', ['cat-file', '-e', `${baseSha}^{commit}`], { cwd, env });
  if (exists.status !== 0) return null;
  const isAnc = runCmd('git', ['merge-base', '--is-ancestor', baseSha, headSha], { cwd, env });
  if (isAnc.status !== 0) return null;
  const diff = runCmd('git', ['diff', '--name-only', `${baseSha}..${headSha}`], { cwd, env });
  if (diff.status !== 0) return null;
  return String(diff.stdout ?? '')
    .split(/\r?\n/u)
    .map((s) => s.trim())
    .filter(Boolean);
}

function countCommitsAhead(cwd, baseSha, headSha, env = process.env) {
  if (!baseSha || !headSha) return null;
  const exists = runCmd('git', ['cat-file', '-e', `${baseSha}^{commit}`], { cwd, env });
  if (exists.status !== 0) return null;
  const res = runCmd('git', ['rev-list', '--count', `${baseSha}..${headSha}`], { cwd, env });
  if (res.status !== 0) return null;
  const n = Number(String(res.stdout ?? '').trim());
  return Number.isSafeInteger(n) ? n : null;
}

function queryLatestRollingRun(cwd, branch, env = process.env) {
  const auth = runCmd('gh', ['auth', 'status'], { cwd, env });
  if (auth.error || auth.status !== 0) {
    return { ghAuthenticated: false, latestRun: null };
  }
  const res = runCmd(
    'gh',
    [
      'run',
      'list',
      '--workflow',
      'ci.yml',
      '--branch',
      branch,
      '--limit',
      '1',
      '--json',
      'databaseId,status,conclusion,headSha,url,displayTitle,createdAt,updatedAt',
    ],
    { cwd, env },
  );
  if (res.error || res.status !== 0) {
    return { ghAuthenticated: true, latestRun: null, ghError: (res.stderr || res.stdout || '').trim() };
  }
  try {
    const arr = JSON.parse(String(res.stdout ?? '[]'));
    return { ghAuthenticated: true, latestRun: Array.isArray(arr) ? arr[0] ?? null : null };
  } catch {
    return { ghAuthenticated: true, latestRun: null };
  }
}

function readJsonOr(filePath, fallback) {
  try {
    if (!existsSync(filePath)) return fallback;
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(filePath, data) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function sendDesktopNotification(title, body, env = process.env) {
  if (process.platform !== 'linux') return false;
  const res = runCmd('notify-send', ['-u', 'critical', '-a', 'CyberSlots', title, body], { cwd: ROOT, env });
  return !res.error && res.status === 0;
}

function systemdUserDir(env = process.env) {
  const xdg = String(env.XDG_CONFIG_HOME ?? '').trim();
  const base = xdg || path.join(env.HOME || os.homedir(), '.config');
  return path.join(base, 'systemd', 'user');
}

function installTimer({ branch, interval, env = process.env }) {
  if (process.platform !== 'linux') {
    throw new Error('--install-timer 仅支持 Linux systemd --user');
  }
  const safeBranch = assertSafeRollingBranch(branch);
  const safeInterval = assertValidInterval(interval);
  const dir = systemdUserDir(env);
  mkdirSync(dir, { recursive: true });
  const { service, timer } = renderSystemdUnits({
    repoRoot: ROOT,
    nodePath: process.execPath,
    homeDir: env.HOME || os.homedir(),
    branch: safeBranch,
    interval: safeInterval,
  });
  const serviceFile = path.join(dir, `${UNIT_BASE}.service`);
  const timerFile = path.join(dir, `${UNIT_BASE}.timer`);
  writeFileSync(serviceFile, service, 'utf8');
  writeFileSync(timerFile, timer, 'utf8');
  console.log(`[ci-rolling] 已写入：\n  - ${serviceFile}\n  - ${timerFile}`);

  const reload = runCmd('systemctl', ['--user', 'daemon-reload'], { cwd: ROOT, env });
  if (reload.error || reload.status !== 0) {
    throw new Error(
      `systemctl --user daemon-reload 失败：${(reload.stderr || reload.stdout || reload.error?.message || '').trim()}\n` +
        `请在桌面终端手动执行：systemctl --user daemon-reload && systemctl --user enable --now ${UNIT_BASE}.timer`,
    );
  }
  const enable = runCmd('systemctl', ['--user', 'enable', '--now', `${UNIT_BASE}.timer`], { cwd: ROOT, env });
  if (enable.error || enable.status !== 0) {
    throw new Error(
      `systemctl --user enable --now ${UNIT_BASE}.timer 失败：${(enable.stderr || enable.stdout || enable.error?.message || '').trim()}`,
    );
  }
  console.log(`[ci-rolling] 定时器已启用（每 ${safeInterval} 检查一次 refs/heads/main → origin/${safeBranch}）。`);
  console.log(`[ci-rolling] 查看调度：systemctl --user list-timers ${UNIT_BASE}.timer`);
}

function uninstallTimer({ env = process.env } = {}) {
  if (process.platform !== 'linux') {
    throw new Error('--uninstall-timer 仅支持 Linux systemd --user');
  }
  runCmd('systemctl', ['--user', 'disable', '--now', `${UNIT_BASE}.timer`], { cwd: ROOT, env });
  const dir = systemdUserDir(env);
  for (const ext of ['.timer', '.service']) {
    const f = path.join(dir, `${UNIT_BASE}${ext}`);
    if (existsSync(f)) {
      unlinkSync(f);
      console.log(`[ci-rolling] 已删除：${f}`);
    }
  }
  runCmd('systemctl', ['--user', 'daemon-reload'], { cwd: ROOT, env });
  console.log('[ci-rolling] 定时器已卸载。');
}

export function runRollingProbe({
  cwd = ROOT,
  remote = DEFAULT_REMOTE,
  branch = DEFAULT_BRANCH,
  sourceRef = DEFAULT_SOURCE_REF,
  dryRun = false,
  force = false,
  statusOnly = false,
  skipGh = false,
  env = process.env,
  notifyFn = sendDesktopNotification,
} = {}) {
  const safeBranch = assertSafeRollingBranch(branch);
  const localMain = resolveRefSha(cwd, sourceRef, env);
  if (!localMain) {
    throw new Error(`找不到源分支引用：${sourceRef}`);
  }
  const { remoteMain, remoteRolling } = queryRemoteRefs(cwd, remote, safeBranch, env);
  const compareBase = remoteRolling || remoteMain;
  const changedFiles = listChangedFilesIfComparable(cwd, compareBase, localMain, env);
  const aheadOfMain = countCommitsAhead(cwd, remoteMain, localMain, env);
  const aheadOfRolling = countCommitsAhead(cwd, remoteRolling, localMain, env);
  const decision = decideRollingPush({ localMain, remoteMain, remoteRolling, changedFiles, force });
  const ghInfo = skipGh ? { ghAuthenticated: false, latestRun: null } : queryLatestRollingRun(cwd, safeBranch, env);

  const stateFile = path.join(cwd, '.dev', 'ci-rolling-state.json');
  const statusFile = path.join(cwd, '.dev', 'ci-rolling-status.json');
  const prevState = readJsonOr(stateFile, { lastNotifiedRunId: null, lastNotifiedPushErrorSha: null });

  let pushed = false;
  let pushError = null;
  if (!statusOnly && !dryRun && decision.shouldPush) {
    const pushRes = runCmd('git', ['push', remote, `+${sourceRef}:refs/heads/${safeBranch}`], { cwd, env });
    if (pushRes.error || pushRes.status !== 0) {
      const detail = (pushRes.stderr || pushRes.stdout || pushRes.error?.message || 'unknown error').trim();
      pushError = { sha: localMain, detail: detail.split(/\r?\n/u).slice(-4).join(' | ') };
    } else {
      pushed = true;
    }
  }

  const notifyVerdict = evaluateNotification({
    latestRun: ghInfo.latestRun,
    state: prevState,
    pushError,
  });

  if (!statusOnly && !dryRun) {
    if (notifyVerdict.shouldNotify) {
      notifyFn(notifyVerdict.title, notifyVerdict.body, env);
    }
    writeJson(stateFile, notifyVerdict.nextState);
    writeJson(statusFile, {
      checkedAt: new Date().toISOString(),
      sourceRef,
      branch: safeBranch,
      localMain,
      remoteMain,
      remoteRolling: pushed ? localMain : remoteRolling,
      aheadOfMain,
      aheadOfRolling: pushed ? 0 : aheadOfRolling,
      decision,
      pushed,
      pushError,
      ghAuthenticated: ghInfo.ghAuthenticated,
      latestRun: ghInfo.latestRun,
    });
  }

  return {
    localMain,
    remoteMain,
    remoteRolling: pushed ? localMain : remoteRolling,
    aheadOfMain,
    aheadOfRolling: pushed ? 0 : aheadOfRolling,
    decision,
    pushed,
    pushError,
    ghAuthenticated: ghInfo.ghAuthenticated,
    latestRun: ghInfo.latestRun,
    notified: notifyVerdict.shouldNotify,
  };
}

function printSummary(res, { branch, dryRun, statusOnly }) {
  const short = (s) => (s ? s.slice(0, 9) : 'none');
  console.log(
    `[ci-rolling] main=${short(res.localMain)}  origin/main=${short(res.remoteMain)}` +
      `  origin/${branch}=${short(res.remoteRolling)}` +
      (res.aheadOfMain !== null ? `  (领先 origin/main ${res.aheadOfMain} 提交)` : ''),
  );
  if (res.pushError) {
    console.error(`[ci-rolling] ✗ 推送失败：${res.pushError.detail}`);
  } else if (res.pushed) {
    console.log(`[ci-rolling] ✓ 已推送到 origin/${branch}（原因：${res.decision.reason}），云端 CI 已触发。`);
  } else {
    const prefix = statusOnly ? '状态' : dryRun ? '演练' : '跳过';
    console.log(
      `[ci-rolling] ${prefix}：shouldPush=${res.decision.shouldPush}（原因：${res.decision.reason}）`,
    );
  }
  if (!res.ghAuthenticated) {
    console.log('[ci-rolling] 提示：当前环境 gh 未登录，跳过远端运行结论查询（登录 gh auth login 后自动启用失败提醒）。');
  } else if (res.latestRun) {
    const r = res.latestRun;
    const verdict = r.status === 'completed' ? r.conclusion : r.status;
    console.log(
      `[ci-rolling] 最近运行：#${r.databaseId} [${verdict}] ${short(r.headSha)} · ${r.displayTitle ?? ''}`,
    );
    if (r.url) console.log(`[ci-rolling] 详情：${r.url}`);
  } else {
    console.log(`[ci-rolling] 远端尚无 ${branch} 的 ci.yml 运行记录。`);
  }
}

function parseArgs(argv) {
  const opts = {
    branch: DEFAULT_BRANCH,
    remote: DEFAULT_REMOTE,
    sourceRef: DEFAULT_SOURCE_REF,
    interval: DEFAULT_INTERVAL,
    dryRun: false,
    force: false,
    statusOnly: false,
    installTimer: false,
    uninstallTimer: false,
    selftest: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--force') opts.force = true;
    else if (arg === '--status') opts.statusOnly = true;
    else if (arg === '--install-timer') opts.installTimer = true;
    else if (arg === '--uninstall-timer') opts.uninstallTimer = true;
    else if (arg === '--selftest') opts.selftest = true;
    else if (arg === '--branch') {
      opts.branch = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--branch=')) {
      opts.branch = arg.slice('--branch='.length);
    } else if (arg === '--remote') {
      opts.remote = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--remote=')) {
      opts.remote = arg.slice('--remote='.length);
    } else if (arg === '--interval') {
      opts.interval = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--interval=')) {
      opts.interval = arg.slice('--interval='.length);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        [
          '用法：node scripts/ci-rolling-push.mjs [选项]',
          '  --status              只读查看对齐状态与最近 ci/rolling 结果',
          '  --dry-run             只演练决策，不推送不通知',
          '  --force               强制推送 refs/heads/main 到 ci/rolling',
          '  --install-timer       安装并启用 systemd --user 定时任务（默认每 2h）',
          '  --uninstall-timer     停用并删除 systemd --user 定时任务',
          '  --interval <周期>     定时器间隔（默认 2h，如 1h / 30m）',
          '  --branch <ci/*>       滚动预检分支名（默认 ci/rolling，必须 ci/* 开头）',
          '  --selftest            运行隔离自检',
        ].join('\n'),
      );
      process.exit(0);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return opts;
}

function selftest() {
  const fails = [];
  const assert = (cond, msg) => {
    if (!cond) fails.push(msg);
  };

  // 1) 目标分支安全护栏（fail-closed：严禁强推 main / tag / 路径穿越）
  for (const bad of ['main', 'master', 'release/v1', 'ci/../main', 'ci/a b', '']) {
    let threw = false;
    try {
      assertSafeRollingBranch(bad);
    } catch {
      threw = true;
    }
    assert(threw, `非法分支未被拒绝：${JSON.stringify(bad)}`);
  }
  assert(assertSafeRollingBranch('ci/rolling') === 'ci/rolling', '合法分支 ci/rolling 应放行');

  // 2) 定时器间隔安全护栏
  for (const bad of ['0h', '2h\nExecStart=evil', 'abc', '']) {
    let threw = false;
    try {
      assertValidInterval(bad);
    } catch {
      threw = true;
    }
    assert(threw, `非法周期未被拒绝：${JSON.stringify(bad)}`);
  }
  assert(assertValidInterval('2h') === '2h', '合法周期 2h 应放行');

  // 3) 推送决策与 paths-ignore 过滤
  const shaA = 'a'.repeat(40);
  const shaB = 'b'.repeat(40);
  assert(
    decideRollingPush({ localMain: shaB, remoteMain: shaA, remoteRolling: shaA, changedFiles: ['src/a.ts'] })
      .shouldPush === true,
    '有源码新提交应推送',
  );
  assert(
    decideRollingPush({ localMain: shaA, remoteMain: shaA, remoteRolling: null, changedFiles: [] }).shouldPush ===
      false,
    '与 origin/main 相同应跳过',
  );
  assert(
    decideRollingPush({ localMain: shaB, remoteMain: shaA, remoteRolling: shaB, changedFiles: ['src/a.ts'] })
      .shouldPush === false,
    '与 origin/ci/rolling 相同应跳过',
  );
  assert(
    decideRollingPush({
      localMain: shaB,
      remoteMain: shaA,
      remoteRolling: shaA,
      changedFiles: ['README.md', 'README.zh-CN.md', 'docs/images/a.png', 'assets/x.svg'],
    }).shouldPush === false,
    '纯 paths-ignore 改动应跳过',
  );
  assert(
    decideRollingPush({
      localMain: shaB,
      remoteMain: shaA,
      remoteRolling: shaA,
      changedFiles: ['README.md', 'src/main/index.ts'],
    }).shouldPush === true,
    'README 与源码混合改动必须推送',
  );
  assert(
    decideRollingPush({
      localMain: shaA,
      remoteMain: shaA,
      remoteRolling: shaA,
      changedFiles: [],
      force: true,
    }).shouldPush === true,
    '--force 必须覆盖跳过',
  );

  // 4) 通知去重语义
  const failRun = {
    databaseId: 1001,
    status: 'completed',
    conclusion: 'failure',
    headSha: shaB,
    displayTitle: 'test commit',
    url: 'https://example.invalid/runs/1001',
  };
  const n1 = evaluateNotification({ latestRun: failRun, state: {} });
  assert(n1.shouldNotify === true && n1.nextState.lastNotifiedRunId === 1001, '首次失败应通知并记录 runId');
  const n2 = evaluateNotification({ latestRun: failRun, state: n1.nextState });
  assert(n2.shouldNotify === false, '同一 runId 不得重复通知');
  const n3 = evaluateNotification({ latestRun: { ...failRun, databaseId: 1002 }, state: n2.nextState });
  assert(n3.shouldNotify === true && n3.nextState.lastNotifiedRunId === 1002, '新失败 runId 应再次通知');
  const n4 = evaluateNotification({
    latestRun: { ...failRun, databaseId: 1003, conclusion: 'success' },
    state: n3.nextState,
  });
  assert(n4.shouldNotify === false, '成功 run 不应发告警弹窗');

  // 5) systemd unit 生成检查
  const units = renderSystemdUnits({
    repoRoot: '/tmp/repo',
    nodePath: '/usr/local/bin/node',
    homeDir: '/tmp/home',
    branch: 'ci/rolling',
    interval: '2h',
  });
  assert(units.service.includes('WorkingDirectory=/tmp/repo'), 'service 应含 WorkingDirectory');
  assert(units.service.includes('ExecStart="/usr/local/bin/node" "/tmp/repo/scripts/ci-rolling-push.mjs" --branch ci/rolling'), 'service 应含正确 ExecStart');
  assert(units.service.includes('/tmp/home/.local/bin'), 'service PATH 应包含 ~/.local/bin（gh 路径）');
  assert(units.timer.includes('OnUnitActiveSec=2h') && units.timer.includes('Persistent=true'), 'timer 应含 2h 与 Persistent');

  // 6) 真实临时仓 + 裸远端端到端：脏工作树且检出在别的分支时仍只推 refs/heads/main → ci/rolling，不碰 origin/main
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'cs-ci-rolling-'));
  const cleanEnv = { ...process.env };
  delete cleanEnv.GIT_DIR;
  delete cleanEnv.GIT_WORK_TREE;
  const g = (cwd, args) =>
    execFileSync('git', args, { cwd, env: cleanEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    const bare = path.join(tmp, 'remote.git');
    const work = path.join(tmp, 'work');
    mkdirSync(bare, { recursive: true });
    mkdirSync(work, { recursive: true });
    g(bare, ['init', '--bare']);
    g(work, ['init', '-b', 'main']);
    g(work, ['config', 'user.name', 'Selftest']);
    g(work, ['config', 'user.email', 'selftest@example.com']);
    g(work, ['config', 'commit.gpgsign', 'false']);
    g(work, ['remote', 'add', 'origin', bare]);

    writeFileSync(path.join(work, 'src.txt'), 'v1\n');
    g(work, ['add', 'src.txt']);
    g(work, ['commit', '-m', 'chore: init']);
    g(work, ['push', '-u', 'origin', 'main']);
    const sha1 = g(work, ['rev-parse', 'HEAD']);

    // 同 origin/main → 跳过
    const r0 = runRollingProbe({ cwd: work, skipGh: true, env: cleanEnv, notifyFn: () => false });
    assert(r0.pushed === false && r0.decision.reason === 'synced-with-origin-main', '与 origin/main 一致应跳过');

    // 本地 main 新增提交，然后切到其他分支并留脏工作区
    writeFileSync(path.join(work, 'src.txt'), 'v2\n');
    g(work, ['add', 'src.txt']);
    g(work, ['commit', '-m', 'feat: v2']);
    const sha2 = g(work, ['rev-parse', 'HEAD']);
    g(work, ['checkout', '-b', 'feature/wip']);
    writeFileSync(path.join(work, 'dirty.tmp'), 'uncommitted work\n');

    const r1 = runRollingProbe({ cwd: work, skipGh: true, env: cleanEnv, notifyFn: () => false });
    assert(r1.pushed === true, `应成功推送到 ci/rolling，实际：${JSON.stringify(r1)}`);
    assert(g(bare, ['rev-parse', 'refs/heads/ci/rolling']) === sha2, '远端 ci/rolling 应指向 main 新提交');
    assert(g(bare, ['rev-parse', 'refs/heads/main']) === sha1, '远端 origin/main 不得被修改');
    assert(readFileSync(path.join(work, 'dirty.tmp'), 'utf8') === 'uncommitted work\n', '脏工作区不得被破坏');

    // 再次执行应幂等跳过
    const r2 = runRollingProbe({ cwd: work, skipGh: true, env: cleanEnv, notifyFn: () => false });
    assert(r2.pushed === false && r2.decision.reason === 'already-probed-rolling', '二次运行应幂等跳过');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  if (fails.length) {
    for (const f of fails) console.error(`[ci-rolling selftest] FAIL: ${f}`);
    return 1;
  }
  console.log('[ci-rolling selftest] OK（分支/周期护栏 + paths-ignore + 通知去重 + systemd unit + 临时仓脏工作树端到端）');
  return 0;
}

if (isDirectExecution(import.meta.url)) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.selftest) {
      process.exit(selftest());
    }
    if (opts.installTimer) {
      installTimer({ branch: opts.branch, interval: opts.interval });
      process.exit(0);
    }
    if (opts.uninstallTimer) {
      uninstallTimer();
      process.exit(0);
    }
    const res = runRollingProbe({
      remote: opts.remote,
      branch: opts.branch,
      sourceRef: opts.sourceRef,
      dryRun: opts.dryRun,
      force: opts.force,
      statusOnly: opts.statusOnly,
    });
    printSummary(res, opts);
    if (res.pushError) process.exit(1);
  } catch (err) {
    console.error(`[ci-rolling] 错误：${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
