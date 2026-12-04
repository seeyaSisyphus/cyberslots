/**
 * parentWatchdog — 父死看门狗（引擎托管宿主进程的崩溃保护）。
 *
 * 从一个独立进程（Electron 二进制以 `ELECTRON_RUN_AS_NODE=1` 当 Node 跑）看护
 * 引擎 server：应用硬死（SIGKILL / 崩溃）时 stdin 断链立即触发，5s 周期再以
 * owner / server pid 探活兜底。POSIX 先 SIGTERM、3s 后 SIGKILL；Windows 走
 * `taskkill /T /F`。
 *
 * 组杀语义（契约 133 / R-02）：脚本里的 `process.kill(-serverPid, …)` 只在
 * **server 自身是进程组组长**（`pgrp === pid`，即调用方以 `detached: true`
 * spawn）时命中它那一组；否则内核直接 ESRCH，脚本回退单杀。看门狗自身以
 * `detached: true` 启动，是为了脱离父进程组，避免与 server 同组同死。
 *
 * 本文件由 `engine/dsh/dshParentWatchdog` 原样下沉；新增能力全部是**可选**的：
 *  - `serverIdentity` 非空时，Linux（`/proc/<pid>/stat` starttime）与 macOS
 *    （`ps -p <pid> -o lstart=`）在杀 server 前复核身份，不匹配或读不到 → 不杀、
 *    直接收尾（防 PID 复用误杀）；3s 后的 SIGKILL 升级也先复核 `alive` + 身份。
 *    Windows 上不校验。
 *  - 不传 `serverIdentity`（dsh 现状）→ Linux 保留旧行为；macOS 不做无身份组杀。
 *    传入身份时还会按周期快照 detached 组成员，根进程先死也只清理身份可复核的成员。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { readDarwinProcessIdentitySync } from './processIdentity';

/** 看门狗脚本正文（CommonJS `-e` 形态，不依赖 `--input-type=module`）。导出仅为单测可锚定关键分支。 */
export const PARENT_WATCHDOG_SCRIPT = String.raw`
const { execFileSync, spawn } = require('node:child_process');
const { readFileSync } = require('node:fs');
const ownerPid = Number(process.argv[1]);
const serverPid = Number(process.argv[2]);
const serverIdentity = process.argv[3] ?? '';
let retiring = false;
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
};
// /proc/<pid>/stat 仅用于身份复核（starttime）；读不到 = 无法证明身份 → 不杀。
const statOf = (pid) => {
  if (process.platform !== 'linux') return undefined;
  try {
    return readFileSync('/proc/' + pid + '/stat', 'utf8');
  } catch {
    return undefined;
  }
};
const startIdentityOf = (stat) => {
  const close = stat.lastIndexOf(')');
  const ticks = close < 0 ? undefined : stat.slice(close + 2).split(' ')[19];
  return ticks ? 'linux:' + ticks : undefined;
};
const darwinStartIdentityOf = (pid) => {
  try {
    const out = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart=', '-o', 'stat='], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, LC_ALL: 'C' },
    }).trim().replace(/\s+/g, ' ');
    if (/\s+Z\S*$/i.test(out)) return 'zombie:' + pid;
    const created = out.replace(/\s+\S+$/, '');
    return created ? 'ps:' + created : undefined;
  } catch {
    return undefined;
  }
};
let darwinGroupIdentities = new Map();
const refreshDarwinGroup = () => {
  if (process.platform !== 'darwin' || !serverIdentity) return;
  if (alive(serverPid)) {
    const cur = darwinStartIdentityOf(serverPid);
    if (!cur || (!cur.startsWith('zombie:') && cur !== serverIdentity)) return;
  }
  try {
    const out = execFileSync('/bin/ps', ['-ax', '-o', 'pid=', '-o', 'pgid=', '-o', 'lstart=', '-o', 'stat='], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, LC_ALL: 'C' },
    });
    for (const line of out.split(/\r?\n/)) {
      const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s+(\S+)\s*$/.exec(line.trim());
      if (!m || Number(m[2]) !== serverPid || m[4].startsWith('Z')) continue;
      darwinGroupIdentities.set(Number(m[1]), 'ps:' + m[3].trim().replace(/\s+/g, ' '));
    }
  } catch {
    // 保留上一次已核验的快照；读不到的新成员不得靠猜测补入。
  }
};
if (serverIdentity) darwinGroupIdentities.set(serverPid, serverIdentity);
const identityMatches = () => {
  if (!serverIdentity) return true;
  if (process.platform === 'linux') {
    const stat = statOf(serverPid);
    if (stat === undefined) return false;
    return startIdentityOf(stat) === serverIdentity;
  }
  if (process.platform === 'darwin') {
    if (!serverIdentity.startsWith('ps:')) return false;
    const current = darwinStartIdentityOf(serverPid);
    return current !== undefined && current === serverIdentity;
  }
  if (process.platform === 'win32') return true;
  return false;
};
refreshDarwinGroup();
const finish = () => process.exit(0);
const signalDarwinGroup = (name) => {
  for (const [pid, expected] of darwinGroupIdentities) {
    const current = darwinStartIdentityOf(pid);
    if (current === expected) {
      try { process.kill(pid, name); } catch { }
    }
  }
};
const killServer = () => {
  const rootAlive = alive(serverPid);
  if (process.platform === 'darwin') {
    if (!serverIdentity || !serverIdentity.startsWith('ps:')) {
      finish();
      return;
    }
    const cur = rootAlive ? darwinStartIdentityOf(serverPid) : undefined;
    // 仅在确认非僵尸 PID 复用时放弃；serverPid 为僵尸态或已退出时仍需清理同组残留后代。
    if (rootAlive && cur && !cur.startsWith('zombie:') && cur !== serverIdentity) {
      finish();
      return;
    }
    refreshDarwinGroup();
    signalDarwinGroup('SIGTERM');
    setTimeout(() => {
      signalDarwinGroup('SIGKILL');
      finish();
    }, 3000);
    return;
  }
  if (!rootAlive) {
    finish();
    return;
  }
  if (rootAlive && !identityMatches()) {
    finish();
    return;
  }
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/pid', String(serverPid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    killer.once('error', () => {
      try { process.kill(serverPid, 'SIGKILL'); } catch { }
      finish();
    });
    killer.once('exit', finish);
    return;
  }
  const signal = (name) => {
    try {
      process.kill(-serverPid, name);
    } catch {
      try { process.kill(serverPid, name); } catch { }
    }
  };
  signal('SIGTERM');
  setTimeout(() => {
    if (serverIdentity) {
      if (alive(serverPid) && identityMatches()) signal('SIGKILL');
    } else {
      try { process.kill(-serverPid, 'SIGKILL'); } catch { try { process.kill(serverPid, 'SIGKILL'); } catch { } }
    }
    finish();
  }, 3000);
};
const retire = () => {
  if (retiring) return;
  retiring = true;
  clearInterval(watch);
  killServer();
};
const watch = setInterval(() => {
  if (alive(serverPid)) refreshDarwinGroup();
  if (!alive(ownerPid) || !alive(serverPid)) retire();
}, 5000);
process.stdin.resume();
process.stdin.once('end', retire);
process.stdin.once('error', retire);
`;

/**
 * macOS 应用级台账看门狗脚本：单进程守护本实例登记在 `darwin-managed-children.json` 中的全部受管子进程
 * （claude / codex / opencode / kimi / pi / omp / acp / sidecar / browser 等），不按会话叠加进程数。
 * 正常退出时主进程经 stdin 发送 `retire-clean\n` 放行；主进程被 kill -9 / 崩溃后 stdin 断链，
 * 复核 ownerPid 确实已死或身份已复用后，按 lstart 正向证明清理该实例登记的全部子进程及后代树。
 */
export const DARWIN_REGISTRY_WATCHDOG_SCRIPT = String.raw`
const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const ownerPid = Number(process.argv[1]);
const ownerIdentity = process.argv[2] ?? '';
const registryFile = process.argv[3] ?? '';
let retiring = false;
let cleanRetire = false;
let stdinBuf = '';
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
};
const darwinStartIdentityOf = (pid) => {
  try {
    const out = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart=', '-o', 'stat='], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, LC_ALL: 'C' },
    }).trim().replace(/\s+/g, ' ');
    if (/\s+Z\S*$/i.test(out)) return 'zombie:' + pid;
    const created = out.replace(/\s+\S+$/, '');
    return created ? 'ps:' + created : undefined;
  } catch {
    return undefined;
  }
};
const ownerGone = () => {
  if (!Number.isInteger(ownerPid) || ownerPid <= 1) return true;
  if (!alive(ownerPid)) return true;
  if (!ownerIdentity) return false;
  const cur = darwinStartIdentityOf(ownerPid);
  if (!cur) return false;
  return cur.startsWith('zombie:') || cur !== ownerIdentity;
};
const readTargets = () => {
  let records = [];
  try {
    const parsed = JSON.parse(readFileSync(registryFile, 'utf8'));
    if (Array.isArray(parsed)) records = parsed;
  } catch {
    return new Map();
  }
  const owned = records.filter((r) =>
    r &&
    Number.isInteger(r.pid) &&
    r.pid > 1 &&
    r.ppid === ownerPid &&
    r.parentIdentity === ownerIdentity &&
    typeof r.childIdentity === 'string' &&
    r.childIdentity.startsWith('ps:'),
  );
  if (owned.length === 0) return new Map();

  const byParent = new Map();
  const byPgid = new Map();
  const snapIdentity = new Map();
  try {
    const out = execFileSync('/bin/ps', ['-ax', '-o', 'pid=', '-o', 'ppid=', '-o', 'pgid=', '-o', 'lstart=', '-o', 'stat='], {
      encoding: 'utf8',
      timeout: 2500,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, LC_ALL: 'C' },
    });
    for (const line of out.split(/\r?\n/)) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s+(\S+)\s*$/.exec(line.trim());
      if (!m) continue;
      const pid = Number(m[1]);
      const ppid = Number(m[2]);
      const pgid = Number(m[3]);
      const stat = m[5];
      if (!Number.isInteger(pid) || pid <= 1 || stat.startsWith('Z')) continue;
      snapIdentity.set(pid, 'ps:' + m[4].trim().replace(/\s+/g, ' '));
      const pList = byParent.get(ppid) ?? [];
      pList.push(pid);
      byParent.set(ppid, pList);
      if (Number.isInteger(pgid) && pgid > 1) {
        const gList = byPgid.get(pgid) ?? [];
        gList.push(pid);
        byPgid.set(pgid, gList);
      }
    }
  } catch {
    /* fall back to per-record direct verification */
  }

  const targets = new Map();
  for (const rec of owned) {
    const cur = darwinStartIdentityOf(rec.pid);
    if (!cur || cur !== rec.childIdentity) continue;
    targets.set(rec.pid, cur);
    const queue = [rec.pid];
    const seen = new Set([rec.pid, process.pid, ownerPid]);
    for (const gp of byPgid.get(rec.pid) ?? []) {
      if (seen.has(gp)) continue;
      seen.add(gp);
      const id = snapIdentity.get(gp) ?? darwinStartIdentityOf(gp);
      if (id && !id.startsWith('zombie:')) targets.set(gp, id);
      queue.push(gp);
    }
    while (queue.length > 0) {
      const parent = queue.shift();
      for (const child of byParent.get(parent) ?? []) {
        if (seen.has(child)) continue;
        seen.add(child);
        const id = snapIdentity.get(child) ?? darwinStartIdentityOf(child);
        if (id && !id.startsWith('zombie:')) targets.set(child, id);
        queue.push(child);
      }
    }
  }
  return targets;
};
const signalVerified = (targets, sig) => {
  for (const [pid, expected] of targets) {
    const current = darwinStartIdentityOf(pid);
    if (current === expected) {
      try { process.kill(pid, sig); } catch { }
    }
  }
};
const sweepOwned = () => {
  const targets = readTargets();
  if (targets.size === 0) {
    process.exit(0);
    return;
  }
  signalVerified(targets, 'SIGTERM');
  setTimeout(() => {
    signalVerified(targets, 'SIGKILL');
    process.exit(0);
  }, 3000);
};
const triggerCrashSweep = () => {
  if (retiring || cleanRetire) return;
  retiring = true;
  clearInterval(watch);
  // 若 stdin 先于内核回收 ownerPid 断链，短暂轮询确认 owner 真已退出；仍活且身份未变则安全退出不误杀。
  let checks = 0;
  const confirm = () => {
    if (ownerGone()) {
      sweepOwned();
      return;
    }
    checks += 1;
    if (checks >= 20) {
      process.exit(0);
      return;
    }
    setTimeout(confirm, 100);
  };
  confirm();
};
const watch = setInterval(() => {
  if (ownerGone()) triggerCrashSweep();
}, 5000);
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  stdinBuf += chunk;
  if (stdinBuf.includes('retire-clean')) {
    cleanRetire = true;
    clearInterval(watch);
    process.exit(0);
  }
  if (stdinBuf.length > 256) stdinBuf = stdinBuf.slice(-64);
});
process.stdin.once('end', triggerCrashSweep);
process.stdin.once('error', triggerCrashSweep);
`;

export interface ParentWatchdogOptions {
  /**
   * server 的启动身份（`processIdentity.identity(pid)` 的返回值）。传了就启用
   * 杀前复核；不传 = 旧行为（盲杀，仅 pid 探活）。
   */
  serverIdentity?: string;
}

/** 拉起看门狗；`serverIdentity` 在 Linux 与 macOS 上生效（见文件头）。 */
export function spawnParentWatchdog(
  serverPid: number,
  ownerPid = process.pid,
  opts: ParentWatchdogOptions = {},
): ChildProcess {
  const args = [
    '-e',
    PARENT_WATCHDOG_SCRIPT,
    String(ownerPid),
    String(serverPid),
  ];
  const serverIdentity = opts.serverIdentity ?? (process.platform === 'darwin' ? readDarwinProcessIdentitySync(serverPid) : undefined);
  if (serverIdentity) args.push(serverIdentity);
  return spawn(process.execPath, args, {
    detached: process.platform !== 'win32',
    windowsHide: true,
    stdio: ['pipe', 'ignore', 'pipe'],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
}

export interface DarwinRegistryWatchdogOptions {
  ownerIdentity?: string;
}

/** 拉起 macOS 应用级台账看门狗（单实例仅一个，守护该实例登记在台账里的全部受管子进程）。 */
export function spawnDarwinRegistryWatchdog(
  registryFile: string,
  ownerPid = process.pid,
  opts: DarwinRegistryWatchdogOptions = {},
): ChildProcess | undefined {
  const ownerIdentity = opts.ownerIdentity ?? readDarwinProcessIdentitySync(ownerPid);
  if (!ownerIdentity || !registryFile) return undefined;
  const child = spawn(
    process.execPath,
    ['-e', DARWIN_REGISTRY_WATCHDOG_SCRIPT, String(ownerPid), ownerIdentity, registryFile],
    {
      detached: true,
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'pipe'],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    },
  );
  // 防止看门狗提前退出/关管道后主进程在退出期写 retire-clean 触发未捕获的异步 EPIPE。
  child.stdin?.on?.('error', () => { /* watchdog already exited / EPIPE */ });
  return child;
}
