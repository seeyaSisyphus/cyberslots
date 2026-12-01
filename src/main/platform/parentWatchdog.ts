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

/** 看门狗脚本正文。导出仅为单测可锚定关键分支。 */
export const PARENT_WATCHDOG_SCRIPT = String.raw`
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
const ownerPid = Number(process.argv[1]);
const serverPid = Number(process.argv[2]);
const serverIdentity = process.argv[3] ?? '';
let retiring = false;
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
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
    const out = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart=,stat='], {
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
  if (alive(serverPid) && !identityMatches()) return;
  try {
    const out = execFileSync('/bin/ps', ['-axo', 'pid=,pgid=,lstart=,stat='], {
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
  if (!rootAlive && process.platform !== 'darwin') {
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
  if (process.platform === 'darwin') {
    if (!serverIdentity) {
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
    '--input-type=module',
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
    stdio: ['pipe', 'ignore', 'ignore'],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
}
