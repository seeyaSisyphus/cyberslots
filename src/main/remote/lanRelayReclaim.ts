/**
 * lanRelayReclaim — 内置 LAN relay 固定端口（9190）被占时的自愈回收（Windows / macOS）。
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
 */

import { execFile } from 'node:child_process';

import { log } from '../log/logger';
import { alive as isProcessAlive, identity as readProcessIdentity } from '../platform/processIdentity';
import { collectDarwinDescendantPids } from '../platform/processTree';
import { sleep } from '../util/async';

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
  /** darwin 正向归属核验（ps -E 核对 ELECTRON_RUN_AS_NODE=1 / RELAY_PORT / RELAY_PARENT_PID + lsof 监听端口）；false 时视为 foreign。 */
  managedVerified?: boolean;
  /** 查询期锚定的目标进程启动身份，防止确认到信号之间 PID 复用误杀。 */
  identity?: string;
  /** 查询期锚定的父进程启动身份（zombie 模式用）。 */
  ppidIdentity?: string;
}

export type HolderVerdict = 'orphan' | 'zombie' | 'healthy' | 'foreign';
export type ReclaimResult = 'killed' | HolderVerdict | 'none' | 'unsupported' | 'failed';

/** 纯判定（可单测）：占位进程该如何处置。selfPid 用于排除「占用者是我们自己的子进程」。 */
export function judgeHolder(h: PortHolder, selfPid?: number): HolderVerdict {
  if (h.managedVerified === false) return 'foreign';
  if (!/relay-server[\\/]relay\.js/i.test(h.cmd)) return 'foreign';
  if (selfPid !== undefined && h.ppid === selfPid) return 'healthy';
  if (!h.parentAlive) return 'orphan';
  if (h.parentIsApp && h.parentRenderers === 0) return 'zombie';
  return 'healthy';
}

/** EADDRINUSE 后尝试回收端口；返回处置结果（全过程只记摘要日志，绝不记录命令行全文）。 */
export async function reclaimOrphanedRelay(port: number): Promise<ReclaimResult> {
  if (process.platform !== 'win32' && process.platform !== 'darwin') return 'unsupported';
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
    if (process.platform === 'darwin' && !holder.identity) {
      log.warn(SCOPE, 'orphaned relay kill aborted: holder identity unavailable', { port, pid: holder.pid });
      return 'failed';
    }
    try {
      await killPid(holder.pid, false, holder.identity);
      log.info(SCOPE, 'orphaned lan relay reclaimed', { port, pid: holder.pid });
      return 'killed';
    } catch (err) {
      log.warn(SCOPE, 'orphaned relay kill failed', { port, pid: holder.pid }, err);
      return 'failed';
    }
  }
  if (process.platform === 'darwin' && !holder.ppidIdentity) {
    log.warn(SCOPE, 'zombie tree kill aborted: parent identity unavailable', { port, zombiePid: holder.ppid });
    return 'failed';
  }
  // zombie：复探确认仍是同一僵尸父进程（含启动身份）再连树杀（主进程 + relay + gpu/utility/relauncher）。
  await sleep(ZOMBIE_CONFIRM_DELAY_MS);
  let again: PortHolder | null;
  try {
    again = await queryPortHolder(port);
  } catch (err) {
    log.warn(SCOPE, 'zombie re-probe failed', { port }, err);
    return 'failed';
  }
  if (
    !again ||
    again.ppid !== holder.ppid ||
    judgeHolder(again, process.pid) !== 'zombie' ||
    (process.platform === 'darwin' && (!again.ppidIdentity || again.ppidIdentity !== holder.ppidIdentity))
  ) {
    log.info(SCOPE, 'zombie relay gone or recovered during confirm window', { port, pid: holder.pid });
    return again ? judgeHolder(again, process.pid) : 'none';
  }
  try {
    await killPid(holder.ppid, true, holder.ppidIdentity);
    log.info(SCOPE, 'zombie instance tree killed, lan relay reclaimed', { port, relayPid: holder.pid, zombiePid: holder.ppid });
    return 'killed';
  } catch (err) {
    log.warn(SCOPE, 'zombie tree kill failed', { port, zombiePid: holder.ppid }, err);
    return 'failed';
  }
}

// ------------------------------------------------------------ internals

/**
 * 严格在内存中核对 macOS `ps -E -p <pid> -o command=` 的 CyberSlots 中继环境变量特征，
 * 绝不落盘、绝不记录明文环境或命令行密钥。
 */
export function verifyDarwinRelayEnv(psEnvStdout: string, port: number): boolean {
  if (!psEnvStdout.trim()) return false;
  if (!/(?:^|\s)ELECTRON_RUN_AS_NODE=1(?:\s|$)/.test(psEnvStdout)) return false;
  if (!new RegExp(`(?:^|\\s)RELAY_PORT=${port}(?:\\s|$)`).test(psEnvStdout)) return false;
  const parentMatch = /(?:^|\s)RELAY_PARENT_PID=(\d+)(?:\s|$)/.exec(psEnvStdout);
  return Boolean(parentMatch && Number(parentMatch[1]) > 1);
}

/**
 * Parse `ps -axo pid=,ppid=,command=` + exact parent executable path (`parentComm` from `ps -p <ppid> -o comm=`)
 * so paths containing spaces (e.g. `/Applications/My CyberSlots.app/...`) never truncate parent name checks.
 */
export function parseDarwinPortHolderDetails(
  holderStdout: string,
  allPsCommandStdout: string,
  holderPid: number,
  parentCommStdout = '',
  managedVerified?: boolean,
): PortHolder | null {
  const holderMatch = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(holderStdout.trim());
  if (!holderMatch) return null;
  const pid = Number(holderMatch[1]);
  const ppid = Number(holderMatch[2]);
  const cmd = (holderMatch[3] ?? '').trim();
  if (!Number.isInteger(pid) || pid !== holderPid || !Number.isInteger(ppid)) return null;

  let parentAlive = false;
  let parentName = '';
  let parentRenderers = -1;
  const trimmedParentComm = parentCommStdout.trim();
  if (ppid > 1 && trimmedParentComm) {
    parentAlive = true;
    parentName = trimmedParentComm.split('/').pop() ?? '';
  }

  let rendererCount = 0;
  let sawParentInPs = false;
  for (const rawLine of allPsCommandStdout.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(rawLine);
    if (!m) continue;
    const rowPid = Number(m[1]);
    const rowPpid = Number(m[2]);
    const rowCmd = (m[3] ?? '').trim();
    if (rowPid === ppid && ppid > 1) {
      sawParentInPs = true;
      if (!parentName) {
        parentName = rowCmd.split('/').pop()?.split(/\s+/)[0] ?? '';
      }
    }
    if (ppid > 1 && rowPpid === ppid && rowCmd.includes('--type=renderer')) {
      rendererCount += 1;
    }
  }
  if (ppid > 1 && sawParentInPs) parentAlive = true;
  if (parentAlive) parentRenderers = rendererCount;
  const parentIsApp = /^(cyberslots|electron)$/i.test(parentName);
  return {
    pid,
    ppid,
    cmd,
    parentAlive,
    parentIsApp,
    parentRenderers,
    ...(managedVerified !== undefined ? { managedVerified } : {}),
  };
}

/** Parse `ps -axo pid=,ppid=,comm=,args=` fallback helper kept for single-table unit tests. */
export function parseDarwinPortHolderPs(stdout: string, holderPid: number): PortHolder | null {
  interface Row {
    pid: number;
    ppid: number;
    comm: string;
    args: string;
  }
  const byPid = new Map<number, Row>();
  const rows: Row[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(rawLine);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    const row: Row = { pid, ppid, comm: match[3] ?? '', args: (match[4] ?? '').trim() };
    byPid.set(pid, row);
    rows.push(row);
  }
  const holder = byPid.get(holderPid);
  if (!holder) return null;
  const parent = holder.ppid > 1 ? byPid.get(holder.ppid) : undefined;
  const parentAlive = Boolean(parent);
  const parentName = parent ? parent.comm.split('/').pop() ?? '' : '';
  const parentIsApp = /^(cyberslots|electron)$/i.test(parentName);
  const parentRenderers = parent
    ? rows.filter((r) => r.ppid === parent.pid && r.args.includes('--type=renderer')).length
    : -1;
  return {
    pid: holder.pid,
    ppid: holder.ppid,
    cmd: holder.args,
    parentAlive,
    parentIsApp,
    parentRenderers,
  };
}

function execFileText(file: string, args: string[], timeout: number, maxBuffer = 256 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout, encoding: 'utf8', maxBuffer }, (err, stdout) => {
      if (err) return reject(err);
      resolve(stdout ?? '');
    });
  });
}

async function queryDarwinPortHolder(port: number): Promise<PortHolder | null> {
  let lsofOut = '';
  try {
    lsofOut = await execFileText('/usr/sbin/lsof', ['-nP', '-t', `-iTCP:${port}`, '-sTCP:LISTEN'], PROBE_TIMEOUT_MS, 64 * 1024);
  } catch (lsofErr) {
    const status = (lsofErr as { code?: unknown }).code;
    if (status === 1) return null;
    throw lsofErr;
  }
  const firstPid = Number(lsofOut.trim().split(/\s+/)[0]);
  if (!Number.isInteger(firstPid) || firstPid <= 0) return null;

  const [lsofConfirmOut, holderStdout, holderEnvStdout] = await Promise.all([
    execFileText('/usr/sbin/lsof', ['-nP', '-p', String(firstPid), '-a', `-iTCP:${port}`, '-sTCP:LISTEN'], PROBE_TIMEOUT_MS, 64 * 1024).catch(() => ''),
    execFileText('/bin/ps', ['-ww', '-p', String(firstPid), '-o', 'pid=', '-o', 'ppid=', '-o', 'command='], PROBE_TIMEOUT_MS).catch(() => ''),
    execFileText('/bin/ps', ['-E', '-ww', '-p', String(firstPid), '-o', 'command='], PROBE_TIMEOUT_MS).catch(() => ''),
  ]);
  const holderMatch = /^\s*\d+\s+(\d+)\s+/.exec(holderStdout.trim());
  if (!holderMatch) return null;
  const ppid = Number(holderMatch[1]);
  const managedVerified = Boolean(lsofConfirmOut.trim()) && verifyDarwinRelayEnv(holderEnvStdout, port);
  const [parentCommStdout, allPsOut, holderIdentity, ppidIdentity] = await Promise.all([
    ppid > 1
      ? execFileText('/bin/ps', ['-ww', '-p', String(ppid), '-o', 'comm='], PROBE_TIMEOUT_MS).catch(() => '')
      : Promise.resolve(''),
    execFileText('/bin/ps', ['-ax', '-ww', '-o', 'pid=', '-o', 'ppid=', '-o', 'command='], PROBE_TIMEOUT_MS, 4 * 1024 * 1024),
    readProcessIdentity(firstPid).catch(() => undefined),
    ppid > 1 ? readProcessIdentity(ppid).catch(() => undefined) : Promise.resolve(undefined),
  ]);
  const parsed = parseDarwinPortHolderDetails(holderStdout, allPsOut, firstPid, parentCommStdout, managedVerified);
  if (!parsed) return null;
  return {
    ...parsed,
    ...(holderIdentity ? { identity: holderIdentity } : {}),
    ...(ppidIdentity ? { ppidIdentity } : {}),
  };
}

/** 查端口占位者及其父进程形态（Windows PowerShell / macOS lsof+ps）。导出供诊断/探针只读复用。 */
export function queryPortHolder(port: number): Promise<PortHolder | null> {
  if (process.platform === 'darwin') return queryDarwinPortHolder(port);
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

export interface PosixKillDeps {
  listProcessPairs?: () => Promise<string>;
  readIdentity?: (pid: number) => Promise<string | undefined>;
  killSignal?: (pid: number, signal: NodeJS.Signals) => void;
  isAlive?: (pid: number) => boolean;
  delay?: (ms: number) => Promise<void>;
  expectedIdentity?: string;
}

/** 终止 POSIX 单进程或整棵树（严格校验 ps 枚举、启动身份连续性与 SIGKILL 后退出，防误杀与假绿）。 */
export async function killPosixTargets(pid: number, tree: boolean, deps: PosixKillDeps = {}): Promise<void> {
  const psBin = process.platform === 'darwin' ? '/bin/ps' : 'ps';
  const listPairs =
    deps.listProcessPairs ?? (() => execFileText(psBin, ['-ax', '-o', 'pid=', '-o', 'ppid='], 5_000));
  const readId = deps.readIdentity ?? readProcessIdentity;
  const sendSig = deps.killSignal ?? ((p: number, sig: NodeJS.Signals) => process.kill(p, sig));
  const checkAlive = deps.isAlive ?? isProcessAlive;
  const delay = deps.delay ?? sleep;

  const targets = [pid];
  if (tree) {
    const stdout = await listPairs();
    if (!stdout.trim()) throw new Error('ps returned no processes during tree kill');
    targets.push(...collectDarwinDescendantPids(pid, stdout));
  }

  const recordedIdentities = new Map<number, string | undefined>();
  await Promise.all(
    targets.map(async (targetPid) => {
      recordedIdentities.set(targetPid, await readId(targetPid).catch(() => undefined));
    }),
  );
  if (deps.expectedIdentity !== undefined) {
    const rootId = recordedIdentities.get(pid);
    if (!rootId || rootId !== deps.expectedIdentity) {
      throw new Error(`target process ${pid} identity mismatch or unavailable before signal`);
    }
  }
  const verifiedTargets = targets.filter((targetPid) => recordedIdentities.get(targetPid) !== undefined);
  if (verifiedTargets.length === 0) {
    throw new Error(`process identity unavailable for target(s): ${targets.join(', ')}`);
  }
  for (const targetPid of verifiedTargets) {
    try {
      sendSig(targetPid, 'SIGTERM');
    } catch {
      /* ignore ESRCH */
    }
  }
  await delay(300);
  const escalated: number[] = [];
  const unverifiedAlive: number[] = [];
  await Promise.all(
    targets.map(async (targetPid) => {
      if (!checkAlive(targetPid)) return;
      const expected = recordedIdentities.get(targetPid);
      if (!expected) {
        unverifiedAlive.push(targetPid);
        return;
      }
      const current = await readId(targetPid).catch(() => undefined);
      if (!current) {
        unverifiedAlive.push(targetPid);
        return;
      }
      if (current !== expected) return;
      escalated.push(targetPid);
      try {
        sendSig(targetPid, 'SIGKILL');
      } catch {
        /* ignore ESRCH */
      }
    }),
  );
  if (escalated.length > 0) {
    await delay(50);
    const survivors: number[] = [];
    for (const targetPid of escalated) {
      if (!checkAlive(targetPid)) continue;
      const expected = recordedIdentities.get(targetPid);
      const current = await readId(targetPid).catch(() => undefined);
      if (expected !== undefined && current !== undefined && current !== expected) continue;
      survivors.push(targetPid);
    }
    if (survivors.length > 0) {
      throw new Error(`process(es) survived SIGKILL: ${survivors.join(', ')}`);
    }
  }
  if (unverifiedAlive.length > 0) {
    throw new Error(`target process(es) could not verify identity before SIGKILL: ${unverifiedAlive.join(', ')}`);
  }
}

async function killPid(pid: number, tree: boolean, expectedIdentity?: string): Promise<void> {
  if (process.platform !== 'win32') {
    await killPosixTargets(pid, tree, expectedIdentity !== undefined ? { expectedIdentity } : {});
    return;
  }
  const args = tree ? ['/PID', String(pid), '/T', '/F'] : ['/PID', String(pid), '/F'];
  return new Promise((resolve, reject) => {
    execFile('taskkill.exe', args, { timeout: 15_000, windowsHide: true }, (err) => (err ? reject(err) : resolve()));
  });
}
