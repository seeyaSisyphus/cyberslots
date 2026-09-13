/**
 * lanRelayReclaim — 内置 LAN relay 固定端口（9190）被占时的自愈回收（Windows）。
 *
 * 触发点：LanRelayService 的 relay 子进程因 EADDRINUSE 退出。占位者按身份分流：
 *  - orphan：relay.js 进程、父进程已死（主进程崩溃/强杀残留）→ 直接杀，腾端口；
 *  - zombie：relay.js 进程、父进程是 CyberSlots/electron 主进程但已无任何 renderer
 *    （无窗口僵尸实例，relay 看门狗管不到活着的父进程）→ 8s 后复探确认再连树杀，
 *    否则僵尸会无限重 spawn relay 与新实例抢端口；
 *  - healthy：另一健康实例（有 renderer）或我方自己的子进程 → 绝不杀，保持退避重试，
 *    避免双实例互相杀 relay 乒乓；
 *  - foreign：非本程序 relay.js 命令行 → 绝不碰。
 *
 * relay.js 自身另有 RELAY_PARENT_PID 父死自杀看门狗（首选防线），本模块是
 * 「父进程已死但看门狗漏检（PID 复用）/ 旧版本子进程无看门狗 / 僵尸父进程」的兜底。
 * 非 Windows 平台不回收（看门狗跨平台已覆盖主场景）。
 */

import { execFile } from 'node:child_process';

import { log } from '../log/logger';

const SCOPE = 'remote.lanrelay';
/** zombie 判定复探间隔：健康实例 renderer 崩溃重载通常在数秒内完成，避免误杀在途重载。 */
const ZOMBIE_CONFIRM_DELAY_MS = 8_000;
const PROBE_TIMEOUT_MS = 20_000;

export interface PortHolder {
  pid: number;
  ppid: number;
  cmd: string;
  parentAlive: boolean;
  /** 父进程是本程序主进程（CyberSlots.exe / dev 的 electron.exe）。 */
  parentIsApp: boolean;
  /** 父进程的 renderer 子进程数；父进程已死/未知时为 -1。 */
  parentRenderers: number;
}

export type HolderVerdict = 'orphan' | 'zombie' | 'healthy' | 'foreign';
export type ReclaimResult = 'killed' | HolderVerdict | 'none' | 'unsupported' | 'failed';

/** 纯判定（可单测）：占位进程该如何处置。selfPid 用于排除「占用者是我们自己的子进程」。 */
export function judgeHolder(h: PortHolder, selfPid?: number): HolderVerdict {
  if (!/relay-server[\\/]relay\.js/i.test(h.cmd)) return 'foreign';
  if (selfPid !== undefined && h.ppid === selfPid) return 'healthy';
  if (!h.parentAlive) return 'orphan';
  if (h.parentIsApp && h.parentRenderers === 0) return 'zombie';
  return 'healthy';
}

/** EADDRINUSE 后尝试回收端口；返回处置结果（全过程只记摘要日志，绝不记录命令行全文）。 */
export async function reclaimOrphanedRelay(port: number): Promise<ReclaimResult> {
  if (process.platform !== 'win32') return 'unsupported';
  let holder: PortHolder | null;
  try {
    holder = await queryPortHolder(port);
  } catch (err) {
    log.warn(SCOPE, 'port holder query failed', { port }, err);
    return 'failed';
  }
  if (!holder) return 'none';
  const verdict = judgeHolder(holder, process.pid);
  if (verdict === 'foreign' || verdict === 'healthy') {
    log.warn(SCOPE, 'lan relay port held, not reclaiming', {
      port,
      verdict,
      pid: holder.pid,
      parentAlive: holder.parentAlive,
      parentRenderers: holder.parentRenderers,
    });
    return verdict;
  }
  if (verdict === 'orphan') {
    try {
      await killPid(holder.pid, false);
      log.info(SCOPE, 'orphaned lan relay reclaimed', { port, pid: holder.pid });
      return 'killed';
    } catch (err) {
      log.warn(SCOPE, 'orphaned relay kill failed', { port, pid: holder.pid }, err);
      return 'failed';
    }
  }
  // zombie：复探确认仍是同一僵尸父进程再连树杀（主进程 + relay + gpu/utility/relauncher）。
  await sleep(ZOMBIE_CONFIRM_DELAY_MS);
  let again: PortHolder | null;
  try {
    again = await queryPortHolder(port);
  } catch (err) {
    log.warn(SCOPE, 'zombie re-probe failed', { port }, err);
    return 'failed';
  }
  if (!again || again.ppid !== holder.ppid || judgeHolder(again, process.pid) !== 'zombie') {
    log.info(SCOPE, 'zombie relay gone or recovered during confirm window', { port, pid: holder.pid });
    return again ? judgeHolder(again, process.pid) : 'none';
  }
  try {
    await killPid(holder.ppid, true);
    log.info(SCOPE, 'zombie instance tree killed, lan relay reclaimed', { port, relayPid: holder.pid, zombiePid: holder.ppid });
    return 'killed';
  } catch (err) {
    log.warn(SCOPE, 'zombie tree kill failed', { port, zombiePid: holder.ppid }, err);
    return 'failed';
  }
}

// ------------------------------------------------------------ internals

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** 查端口占位者及其父进程形态（一条 PowerShell 完成，输出单行 JSON）。导出供诊断/探针只读复用。 */
export function queryPortHolder(port: number): Promise<PortHolder | null> {
  const script = [
    `$c = Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1`,
    'if (-not $c) { exit 0 }',
    '$p = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $c.OwningProcess) -ErrorAction SilentlyContinue',
    'if (-not $p) { exit 0 }',
    '$parentAlive = $false; $parentIsApp = $false; $parentRenderers = -1',
    '$par = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $p.ParentProcessId) -ErrorAction SilentlyContinue',
    'if ($par) {',
    '  $parentAlive = $true',
    "  $parentIsApp = ($par.Name -ieq 'CyberSlots.exe' -or $par.Name -ieq 'electron.exe')",
    '  $parentRenderers = @((Get-CimInstance Win32_Process -Filter ("ParentProcessId=" + $par.ProcessId) -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match \'--type=renderer\' })).Count',
    '}',
    '[pscustomobject]@{ pid = [int]$c.OwningProcess; ppid = [int]$p.ParentProcessId; cmd = [string]$p.CommandLine; parentAlive = $parentAlive; parentIsApp = $parentIsApp; parentRenderers = $parentRenderers } | ConvertTo-Json -Compress',
  ].join('\n');
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: PROBE_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        if (err) return reject(err);
        const out = (stdout.charCodeAt(0) === 0xfeff ? stdout.slice(1) : stdout).trim();
        if (!out) return resolve(null);
        try {
          const o = JSON.parse(out) as Record<string, unknown>;
          resolve({
            pid: Number(o.pid),
            ppid: Number(o.ppid),
            cmd: typeof o.cmd === 'string' ? o.cmd : '',
            parentAlive: o.parentAlive === true,
            parentIsApp: o.parentIsApp === true,
            parentRenderers: Number(o.parentRenderers),
          });
        } catch (parseErr) {
          reject(parseErr);
        }
      },
    );
  });
}

function killPid(pid: number, tree: boolean): Promise<void> {
  const args = tree ? ['/PID', String(pid), '/T', '/F'] : ['/PID', String(pid), '/F'];
  return new Promise((resolve, reject) => {
    execFile('taskkill.exe', args, { timeout: 15_000, windowsHide: true }, (err) => (err ? reject(err) : resolve()));
  });
}
