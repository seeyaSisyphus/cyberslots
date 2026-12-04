/**
 * processTree — 进程树终止策略的唯一真源（契约 303 / 408 / 448）。
 *
 * 原先这套策略内联在 `engine/killTree.ts`：Windows 必须 `taskkill /T /F`
 * （CLI 的孙进程继承 Chromium SingletonLock 句柄，只杀直接子进程会留下孤儿），
 * POSIX 的 detached 进程组要整组 SIGTERM→SIGKILL，直接子进程则同宽限升级。
 * 三者都是「平台能力」，不属于引擎适配层；抽成可注入端口后，测试不必真的
 * 杀用户进程，也能逐分支钉住 taskkill 参数、信号回退与超时升级。
 *
 * 本模块刻意只做策略派单（同步返回、异步生效），不等待进程退出 ——
 * `awaitEngineTreeExit` 仍留在 `engine/killTree.ts`（调用方需要它等死透）。
 */

import { execFileSync, spawn } from 'node:child_process';
import { readDarwinProcessIdentitySync } from './processIdentity';

/** SIGTERM 与 SIGKILL 之间的宽限期；杀树是异步派单，宽限到期再看是否还活着。 */
export const KILL_TREE_GRACE_MS = 3_000;

/** 最小可杀句柄：真实 `ChildProcess` 天然满足，测试可传纯对象。 */
export interface KillTreeTarget {
  pid?: number | undefined;
  exitCode: number | null;
  killed: boolean;
  kill(signal?: NodeJS.Signals | number): boolean;
}

/** spawn 返回值的窄面：只用到 `error` 事件（taskkill 启动失败回退 child.kill）。 */
export interface SpawnedTask {
  on(event: 'error', listener: (err: Error) => void): unknown;
}

/** 定时器窄面：只要 `unref`（主进程退出时不应被宽限计时器拖住）。 */
export interface KillTreeTimer {
  unref?: () => void;
}

/** 杀树策略的全部外部依赖（platform / spawn / signal / timer / 宽限）。 */
export interface ProcessTreePorts {
  platform: NodeJS.Platform;
  spawn: (
    command: string,
    args: readonly string[],
    options: { windowsHide: boolean; stdio: 'ignore' },
  ) => SpawnedTask;
  signal: (pid: number, signal: NodeJS.Signals) => void;
  setTimeout: (handler: () => void, ms: number) => KillTreeTimer;
  graceMs: number;
  descendantPids?: (pid: number) => number[] | null;
  groupPids?: (pid: number) => number[] | null;
  readIdentity?: (pid: number) => string | undefined;
}

export interface KillTreeOptions {
  /** POSIX：调用方以 `detached: true` spawn，子进程是进程组 leader。 */
  group?: boolean;
}

/** Collect descendant PIDs on macOS using `ps -ax -o pid= -o ppid=`; throws when `ps` fails so callers never equate scan error with empty tree. */
export function collectDarwinDescendantPids(rootPid: number, psOutput?: string): number[] {
  let stdout = psOutput;
  if (stdout === undefined) {
    const psBin = process.platform === 'darwin' ? '/bin/ps' : 'ps';
    stdout = execFileSync(psBin, ['-ax', '-o', 'pid=', '-o', 'ppid='], {
      encoding: 'utf8',
      timeout: 1_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  }
  const byParent = new Map<number, number[]>();
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    if (!Number.isInteger(pid) || pid <= 1 || !Number.isInteger(ppid)) continue;
    const arr = byParent.get(ppid) ?? [];
    arr.push(pid);
    byParent.set(ppid, arr);
  }
  const descendants: number[] = [];
  const seen = new Set<number>([rootPid]);
  const queue = [rootPid];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const child of byParent.get(current) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      descendants.push(child);
      queue.push(child);
    }
  }
  return descendants;
}

export function collectDarwinProcessGroupPids(rootPid: number, psOutput?: string, timeoutMs = 1_000): number[] {
  let stdout = psOutput;
  if (stdout === undefined) {
    stdout = execFileSync(process.platform === 'darwin' ? '/bin/ps' : 'ps', ['-ax', '-o', 'pid=', '-o', 'pgid='], {
      encoding: 'utf8',
      timeout: Math.max(1, Math.min(1_000, timeoutMs)),
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  }
  const members: number[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const pgid = Number(match[2]);
    if (pgid === rootPid && Number.isInteger(pid) && pid > 1) members.push(pid);
  }
  return members;
}

function safeCollectDarwinDescendants(
  fn: ((pid: number) => number[] | null) | undefined,
  pid: number,
): number[] | null {
  if (!fn) return [];
  try {
    return fn(pid);
  } catch {
    return null;
  }
}

function defaultPorts(): ProcessTreePorts {
  return {
    platform: process.platform,
    spawn: (command, args, options) => spawn(command, args, options),
    signal: (pid, signal) => {
      process.kill(pid, signal);
    },
    setTimeout: (handler, ms) => setTimeout(handler, ms),
    graceMs: KILL_TREE_GRACE_MS,
    descendantPids: process.platform === 'darwin' ? (pid) => collectDarwinDescendantPids(pid) : undefined,
    groupPids: process.platform === 'darwin' ? (pid) => collectDarwinProcessGroupPids(pid) : undefined,
    readIdentity: process.platform === 'darwin' ? readDarwinProcessIdentitySync : undefined,
  };
}

/** 宽限到期仍未退出才升级 SIGKILL；计时器 unref，避免拖住进程退出。 */
function scheduleEscalation(
  onEscalate: () => void,
  ports: ProcessTreePorts,
): void {
  const killer = ports.setTimeout(onEscalate, ports.graceMs);
  killer.unref?.();
}

function sendDescendantsSignal(
  pids: number[],
  signal: NodeJS.Signals,
  ports: ProcessTreePorts,
): void {
  for (const childPid of pids) {
    try {
      ports.signal(childPid, signal);
    } catch {
      /* ignore ESRCH */
    }
  }
}

/**
 * 终止目标及其整棵进程树（同步派单，返回时不保证已死）。
 *
 * 分支顺序：
 *  1. 已置 killed → 直接返回；非 darwin 非 group 且直接子进程已退出 → 直接返回；
 *  2. Windows 且拿得到 pid → `taskkill /pid <pid> /T /F`；spawn 失败回退 child.kill()；
 *  3. POSIX group → 先 `process.kill(-pid, SIGTERM)`（失败时若子进程仍在则回退 child.kill），
 *     3s 后仍无视 directly-exited 对整组补 `-pid` SIGKILL（子进程自己退了，组内孙进程仍需清理）；
 *  4. 其余（POSIX 非 group / darwin 后代 / Windows 拿不到 pid）→ 杀子进程 + 后代，3s 后升级 SIGKILL
 *     （即使直接子进程在宽限内退出，darwin 后代仍继续升级 SIGKILL）。
 */
export function killProcessTree(
  target: KillTreeTarget,
  options: KillTreeOptions = {},
  overrides: Partial<ProcessTreePorts> = {},
): void {
  if (target.killed) return;

  const ports: ProcessTreePorts = { ...defaultPorts(), ...overrides };
  const pid = target.pid;
  const directAlive = target.exitCode === null;

  if (!directAlive && !options.group && ports.platform !== 'darwin') {
    return;
  }

  if (ports.platform === 'win32' && pid) {
    // taskkill 是独立进程，即使本进程随后退出也会完成整棵树的清理。
    ports
      .spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      .on('error', () => target.kill());
    return;
  }

  if (options.group && pid && ports.platform === 'darwin') {
    const readId = ports.readIdentity;
    const scannedGroup = ports.groupPids ? safeCollectDarwinDescendants(ports.groupPids, pid) ?? [] : [];
    const scannedDesc = safeCollectDarwinDescendants(ports.descendantPids, pid) ?? [];
    const members = [...new Set([pid, ...scannedGroup, ...scannedDesc])];
    const identities = new Map<number, string>();
    if (readId) {
      for (const member of members) {
        const id = readId(member);
        if (id && !id.startsWith('zombie:')) identities.set(member, id);
      }
    }
    if (directAlive) target.kill('SIGTERM');
    for (const member of members) {
      if (member !== pid && identities.has(member)) {
        try { ports.signal(member, 'SIGTERM'); } catch { /* already exited */ }
      }
    }
    scheduleEscalation(() => {
      if (!readId) {
        if (target.exitCode === null) target.kill('SIGKILL');
        return;
      }
      const rootExpected = identities.get(pid);
      if (target.exitCode === null && (!rootExpected || readId(pid) === rootExpected)) {
        target.kill('SIGKILL');
      }
      for (const [member, expected] of identities) {
        if (member === pid) continue;
        if (readId(member) !== expected) continue;
        try { ports.signal(member, 'SIGKILL'); } catch { /* already exited */ }
      }
      if (!rootExpected || readId(pid) !== rootExpected) return;
      const rescannedGroup = ports.groupPids ? safeCollectDarwinDescendants(ports.groupPids, pid) ?? [] : [];
      const rescannedDesc = safeCollectDarwinDescendants(ports.descendantPids, pid) ?? [];
      for (const member of new Set([...rescannedGroup, ...rescannedDesc])) {
        if (member === pid || identities.has(member)) continue;
        const current = readId(member);
        if (!current || current.startsWith('zombie:')) continue;
        try { ports.signal(member, 'SIGKILL'); } catch { /* already exited */ }
      }
    }, ports);
    return;
  }

  if (options.group && pid) {
    // POSIX：调用方以 detached:true spawn，子进程是进程组 leader。杀整个组才能
    // 覆盖更新器再 spawn 的 npm/curl 孙进程（即使组长退出，组 ID 仍可用来清理残留组员）。
    const signalGroup = (signal: NodeJS.Signals): void => {
      try {
        ports.signal(-pid, signal);
      } catch {
        if (target.exitCode === null) target.kill(signal);
      }
    };
    signalGroup('SIGTERM');
    scheduleEscalation(() => signalGroup('SIGKILL'), ports);
    return;
  }

  const scanned =
    ports.platform === 'darwin' && pid ? safeCollectDarwinDescendants(ports.descendantPids, pid) : [];
  const descendants = scanned ?? [];
  if (!directAlive && descendants.length === 0) return;

  const readId = ports.readIdentity;
  const descendantIds = new Map<number, string | undefined>();
  if (readId) {
    for (const dPid of descendants) {
      descendantIds.set(dPid, readId(dPid));
    }
  }

  if (directAlive) target.kill();
  const initialDescendants = ports.platform === 'darwin' && readId
    ? descendants.filter((dPid) => {
        const id = descendantIds.get(dPid);
        return id !== undefined && !id.startsWith('zombie:');
      })
    : descendants;
  sendDescendantsSignal(initialDescendants, 'SIGTERM', ports);
  scheduleEscalation(() => {
    const rootStillOurs = target.exitCode === null;
    if (rootStillOurs) target.kill('SIGKILL');

    const finalTargets: number[] = [];
    for (const dPid of descendants) {
      if (readId) {
        const expected = descendantIds.get(dPid);
        const current = readId(dPid);
        if (!expected || current !== expected) continue;
      }
      finalTargets.push(dPid);
    }
    if (rootStillOurs && pid && ports.platform === 'darwin') {
      const rescanned = safeCollectDarwinDescendants(ports.descendantPids, pid) ?? [];
      for (const dPid of rescanned) {
        if (!descendantIds.has(dPid)) {
          // 宽限期内新衍生出的后代（父进程确认为同一目标且仍活着）：补杀清理。
          const current = readId?.(dPid);
          if (!readId || (current !== undefined && !current.startsWith('zombie:'))) finalTargets.push(dPid);
        }
      }
    }
    sendDescendantsSignal(finalTargets, 'SIGKILL', ports);
  }, ports);
}
