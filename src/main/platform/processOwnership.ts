/**
 * processOwnership.ts — macOS 受管后台子进程归属登记台账（`userData/darwin-managed-children.json`）。
 *
 * 为什么需要登记台账（R1-H2）：
 *   macOS 上其它 IDE（Cursor / VS Code / 终端）也会运行 `codex app-server`、`opencode serve`
 *   或 `kimi acp`，且父进程退出后均会 re-parent 到 PID 1。仅靠命令行正则 + 无父进程判定，
 *   会在 CyberSlots 启动孤儿清扫时误杀其它工具的合法子进程。
 *   本模块在本程序实际 spawn 长期/孤儿敏感子进程时落盘记录 `{ pid, ppid, parentIdentity, childIdentity, pathHint, kind }`
 *   （`identity` 取 `/bin/ps -p <pid> -o lstart=` 启动时间戳），退出时摘除。
 *   启动期孤儿清扫严格以本台账 + `lstart` 身份比对 + 原父进程死亡/复用复核为唯一击杀依据，fail-closed。
 */

import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { log } from '../log/logger';
import { writeJsonAtomicSync } from '../util/atomicFile';
import { spawnDarwinRegistryWatchdog } from './parentWatchdog';
import { identity as readProcessIdentityAsync, readDarwinProcessIdentitySync } from './processIdentity';

export { readDarwinProcessIdentitySync } from './processIdentity';

export const DARWIN_MANAGED_CHILDREN_FILE = 'darwin-managed-children.json';

export interface ManagedChildRecord {
  pid: number;
  ppid: number;
  parentIdentity: string;
  childIdentity: string;
  pathHint: string;
  kind: string;
  createdAt: number;
}

export interface RegisterManagedChildInput {
  pid: number;
  ppid?: number;
  pathHint: string;
  kind: string;
  parentIdentity?: string;
  childIdentity?: string;
  filePath?: string;
}

let registryDir: string | undefined;
let cachedSelfIdentity: { pid: number; value: string } | undefined;
let writeQueue: Promise<void> = Promise.resolve();
const activeRegistrations = new Set<number>();
const pendingUnregisters = new Set<number>();
const trackedAppChildren = new Map<number, { pid: number; identity?: string }>();

/** 全平台内存态登记本进程派生的引擎子进程（PID + 可选启动身份），供诊断与 Harness 退净核验。 */
export function trackAppChildPid(pid: number, childIdentity?: string): void {
  if (!Number.isInteger(pid) || pid <= 1) return;
  const previous = trackedAppChildren.get(pid);
  trackedAppChildren.set(pid, {
    pid,
    ...(childIdentity ?? previous?.identity ? { identity: childIdentity ?? previous?.identity } : {}),
  });
}

/** 摘除已退出的引擎子进程 PID。 */
export function untrackAppChildPid(pid: number): void {
  trackedAppChildren.delete(pid);
}

/** 返回当前主进程内存态登记的派生引擎子进程 PID 集合（跨平台；不盲读磁盘台账防 PID 复用误归因）。 */
export function getKnownManagedChildPids(): number[] {
  return [...trackedAppChildren.keys()];
}

/** 返回当前登记的 PID + 启动身份投影；身份异步补齐前可能缺 identity。 */
export function getKnownManagedChildren(): Array<{ pid: number; identity?: string }> {
  return [...trackedAppChildren.values()].map((item) => ({ ...item }));
}

const REGISTRY_WATCHDOG_BACKOFF_MS = [1_000, 3_000, 10_000] as const;
const REGISTRY_WATCHDOG_HEALTHY_MS = 30_000;
const RUNTIME_INTERPRETER_RE = /^(?:node|bun|deno|tsx|python(?:\d+(?:\.\d+)*)?|osascript|electron)(?:\.exe)?$/i;
const VALUE_TAKING_RUNTIME_FLAGS = new Set([
  '--import',
  '-r',
  '--require',
  '--loader',
  '--experimental-loader',
  '-e',
  '--eval',
  '-p',
  '--print',
  '-l',
]);
let registryWatchdog: ChildProcess | undefined;
let registryWatchdogRespawnTimer: NodeJS.Timeout | undefined;
let registryWatchdogRetryCount = 0;
let registryWatchdogStopped = false;
let registryWatchdogShuttingDown = false;
let registryWatchdogFile: string | undefined;

/** 从真实 spawn 命令与参数推导诊断用 pathHint（解释器运行脚本时取入口文件基名，其余取可执行基名）。 */
export function managedChildPathHint(command: string, args: readonly string[] = [], fallback = ''): string {
  const cmdBase = basename(command.trim());
  if (cmdBase && !RUNTIME_INTERPRETER_RE.test(cmdBase)) return cmdBase;
  for (let i = 0; i < args.length; i += 1) {
    const trimmed = args[i]!.trim();
    if (!trimmed) continue;
    if (VALUE_TAKING_RUNTIME_FLAGS.has(trimmed)) {
      i += 1;
      continue;
    }
    if (trimmed.startsWith('-')) continue;
    if (/^(?:[\\/]|[a-zA-Z]:[\\/])/.test(trimmed) || /\.(?:[cm]?js|[cm]?ts|py|sh)$/i.test(trimmed)) {
      const argBase = basename(trimmed);
      if (argBase) return argBase;
    }
  }
  return cmdBase || fallback;
}

function ensureDarwinRegistryWatchdog(filePath: string, ownerIdentity: string, fromTimer = false): void {
  if (process.platform !== 'darwin' || registryWatchdogStopped || registryWatchdogShuttingDown) return;
  if (registryWatchdog) return;
  if (!fromTimer && (registryWatchdogRespawnTimer || registryWatchdogRetryCount >= REGISTRY_WATCHDOG_BACKOFF_MS.length)) {
    return;
  }
  registryWatchdogFile = filePath;
  if (registryWatchdogRespawnTimer) {
    clearTimeout(registryWatchdogRespawnTimer);
    registryWatchdogRespawnTimer = undefined;
  }
  let wd: ChildProcess | undefined;
  try {
    wd = spawnDarwinRegistryWatchdog(filePath, process.pid, { ownerIdentity });
  } catch (err) {
    registryWatchdogRetryCount += 1;
    log.warn('platform.ownership', 'darwin registry watchdog spawn failed', undefined, err);
    return;
  }
  if (!wd) return;
  registryWatchdog = wd;
  // 提前挂 stdin error 监听：退出期写 retire-clean 时若看门狗已先被系统 SIGTERM/死亡，
  // 异步 EPIPE 不会升级为主进程 uncaughtException。
  wd.stdin?.on?.('error', () => { /* watchdog already exited / EPIPE */ });
  const startedAt = Date.now();
  let stderrTail = '';
  wd.stderr?.on?.('data', (chunk: Buffer | string) => {
    stderrTail = (stderrTail + String(chunk)).slice(-512);
  });
  wd.once('error', (err) => {
    if (registryWatchdog !== wd) return;
    registryWatchdog = undefined;
    registryWatchdogRetryCount += 1;
    log.warn('platform.ownership', 'darwin registry watchdog error', undefined, err);
  });
  wd.once('exit', (code, signal) => {
    if (registryWatchdog !== wd) return;
    registryWatchdog = undefined;
    if (registryWatchdogStopped) return;
    if (registryWatchdogShuttingDown) {
      log.debug('platform.ownership', 'darwin registry watchdog exited during shutdown', {
        code: code ?? undefined,
        signal: signal ?? undefined,
      });
      return;
    }
    const nextAttempt = Date.now() - startedAt >= REGISTRY_WATCHDOG_HEALTHY_MS ? 0 : registryWatchdogRetryCount;
    const delayMs = REGISTRY_WATCHDOG_BACKOFF_MS[nextAttempt];
    registryWatchdogRetryCount = nextAttempt + 1;
    log.warn('platform.ownership', 'darwin registry watchdog exited unexpectedly', {
      code: code ?? undefined,
      signal: signal ?? undefined,
      stderr: stderrTail.trim() || undefined,
      attempt: nextAttempt + 1,
      willRetry: delayMs !== undefined,
    });
    if (delayMs === undefined) return;
    registryWatchdogRespawnTimer = setTimeout(() => {
      registryWatchdogRespawnTimer = undefined;
      if (registryWatchdogStopped || registryWatchdogShuttingDown || registryWatchdog || !registryWatchdogFile) return;
      ensureDarwinRegistryWatchdog(registryWatchdogFile, ownerIdentity, true);
    }, delayMs);
    registryWatchdogRespawnTimer.unref?.();
  });
}

/** 标记应用进入不可逆退出流：禁止继续重建看门狗，退出期先遭 SIGTERM 死亡只记 debug，但仍暂不发 retire-clean（保留清理期遭 SIGKILL 时的孤儿保护）。 */
export function beginDarwinRegistryWatchdogShutdown(): void {
  registryWatchdogShuttingDown = true;
  if (registryWatchdogRespawnTimer) {
    clearTimeout(registryWatchdogRespawnTimer);
    registryWatchdogRespawnTimer = undefined;
  }
}

/** 等待已排队的台账写入落盘（退出收尾用，避免注销写入未落盘进程即退出）。 */
export function flushManagedChildRegistry(): Promise<void> {
  return writeQueue;
}

/** 正常退出时异步放行 macOS 应用级台账看门狗并短暂等待 `retire-clean` 刷新/离场，避免 will-quit 管道未刷出。 */
export function stopDarwinRegistryWatchdogAsync(timeoutMs = 150): Promise<void> {
  registryWatchdogShuttingDown = true;
  registryWatchdogStopped = true;
  registryWatchdogRetryCount = 0;
  if (registryWatchdogRespawnTimer) {
    clearTimeout(registryWatchdogRespawnTimer);
    registryWatchdogRespawnTimer = undefined;
  }
  const wd = registryWatchdog;
  registryWatchdog = undefined;
  if (!wd || wd.exitCode != null || wd.signalCode != null || !wd.stdin || wd.stdin.destroyed) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    const stdin = wd.stdin;
    const done = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      wd.off?.('exit', done);
      wd.off?.('close', done);
      stdin?.off?.('error', done);
      resolve();
    };
    const timer = setTimeout(done, Math.max(0, timeoutMs));
    timer.unref?.();
    wd.once?.('exit', done);
    wd.once?.('close', done);
    stdin?.once?.('error', done);
    try {
      if (stdin && !stdin.destroyed) {
        stdin.write('retire-clean\n');
        stdin.end();
      } else {
        done();
      }
    } catch {
      done();
    }
  });
}

/** 正常退出时放行 macOS 应用级台账看门狗（发 `retire-clean` 后关 stdin，不杀任何进程；will-quit 同步兜底）。 */
export function stopDarwinRegistryWatchdog(): void {
  registryWatchdogShuttingDown = true;
  registryWatchdogStopped = true;
  registryWatchdogRetryCount = 0;
  if (registryWatchdogRespawnTimer) {
    clearTimeout(registryWatchdogRespawnTimer);
    registryWatchdogRespawnTimer = undefined;
  }
  const wd = registryWatchdog;
  registryWatchdog = undefined;
  if (!wd || wd.exitCode != null || wd.signalCode != null || !wd.stdin || wd.stdin.destroyed) return;
  try {
    wd.stdin.write('retire-clean\n');
    wd.stdin.end();
  } catch {
    /* already exited */
  }
}

/** 由主进程启动期 `resolveUserDataDir()` 之后立即初始化一次；纯 Node 单测可不设并走显式 `filePath`。 */
export function initManagedChildrenRegistry(userDataDir: string | undefined): void {
  const trimmed = userDataDir?.trim();
  registryDir = trimmed || undefined;
}

/** 获取当前登记台账文件路径（未初始化返回 undefined）。 */
export function getManagedChildrenRegistryPath(): string | undefined {
  return registryDir ? join(registryDir, DARWIN_MANAGED_CHILDREN_FILE) : undefined;
}

function resolveSelfIdentity(ppid: number): string | undefined {
  if (cachedSelfIdentity?.pid === ppid) return cachedSelfIdentity.value;
  const id = readDarwinProcessIdentitySync(ppid);
  if (id) cachedSelfIdentity = { pid: ppid, value: id };
  return id;
}

function isValidRecord(item: unknown): item is ManagedChildRecord {
  if (!item || typeof item !== 'object') return false;
  const r = item as Partial<ManagedChildRecord>;
  return (
    typeof r.pid === 'number' &&
    Number.isInteger(r.pid) &&
    r.pid > 1 &&
    typeof r.ppid === 'number' &&
    Number.isInteger(r.ppid) &&
    r.ppid > 0 &&
    typeof r.parentIdentity === 'string' &&
    r.parentIdentity.length > 0 &&
    typeof r.childIdentity === 'string' &&
    r.childIdentity.length > 0 &&
    typeof r.pathHint === 'string' &&
    typeof r.kind === 'string' &&
    typeof r.createdAt === 'number'
  );
}

function readRecordsDetailed(filePath: string | undefined): {
  corrupt: boolean;
  records: ManagedChildRecord[];
} {
  if (!filePath || !existsSync(filePath)) return { corrupt: false, records: [] };
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    if (!Array.isArray(raw)) return { corrupt: true, records: [] };
    return { corrupt: false, records: raw.filter(isValidRecord) };
  } catch {
    return { corrupt: true, records: [] };
  }
}

function retainCorruptRegistryCopy(filePath: string): void {
  if (!existsSync(filePath)) return;
  const corruptCopy = `${filePath}.corrupt-${Date.now()}-${process.pid}`;
  try {
    renameSync(filePath, corruptCopy);
    log.warn('platform.ownership', 'corrupt managed child registry preserved before reset', {
      filePath,
      corruptCopy,
    });
  } catch (err) {
    log.warn('platform.ownership', 'failed to preserve corrupt managed child registry copy', { filePath }, err);
  }
}

const LOCK_TIMEOUT_MS = 1_500;
const LOCK_STALE_MS = 5_000;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function readLockOwner(ownerFile: string): { token?: string; pid?: number; identity?: string } | undefined {
  try {
    return JSON.parse(readFileSync(ownerFile, 'utf8')) as { token?: string; pid?: number; identity?: string };
  } catch {
    return undefined;
  }
}

function lockOwnerGone(owner: { pid?: number; identity?: string } | undefined): boolean {
  if (!owner?.pid || !Number.isInteger(owner.pid) || owner.pid <= 0) return false;
  try {
    process.kill(owner.pid, 0);
    if (!owner.identity) return false;
    const current = readDarwinProcessIdentitySync(owner.pid, 100);
    return current !== undefined && current !== owner.identity;
  } catch (err) {
    return (err as { code?: string }).code === 'ESRCH';
  }
}

function reclaimRegistryLock(lockDir: string, ownerFile: string): boolean {
  const owner = readLockOwner(ownerFile);
  let emptyStale = false;
  if (!owner) {
    try {
      emptyStale = Date.now() - statSync(lockDir).mtimeMs > LOCK_STALE_MS;
    } catch {
      return false;
    }
  }
  if (!emptyStale && !lockOwnerGone(owner)) return false;
  const stalePath = `${lockDir}.stale-${process.pid}-${Date.now()}`;
  try {
    renameSync(lockDir, stalePath);
  } catch {
    return false;
  }
  const movedOwner = readLockOwner(join(stalePath, 'owner.json'));
  if (movedOwner?.token === owner?.token || (!owner && !movedOwner)) {
    try { rmSync(stalePath, { recursive: true, force: true }); } catch { /* next process can retry */ }
    return true;
  }
  try { renameSync(stalePath, lockDir); } catch { /* preserve the moved directory for diagnosis */ }
  return false;
}

function withRegistryLockSync<T>(filePath: string, fn: () => T): T {
  const lockDir = `${filePath}.lock`;
  const ownerFile = join(lockDir, 'owner.json');
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  mkdirSync(dirname(filePath), { recursive: true });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let acquired = false;
  while (!acquired && Date.now() < deadline) {
    let created = false;
    try {
      mkdirSync(lockDir);
      created = true;
      writeJsonAtomicSync(ownerFile, { token, pid: process.pid, identity: resolveSelfIdentity(process.pid) });
      acquired = true;
      break;
    } catch (err) {
      if (created && !acquired) {
        try { rmSync(lockDir, { recursive: true, force: true }); } catch { /* preserve evidence only if cleanup itself fails */ }
      }
      const code = (err as { code?: string }).code;
      if (code !== 'EEXIST') throw err;
      if (reclaimRegistryLock(lockDir, ownerFile)) continue;
      Atomics.wait(SLEEP_BUF, 0, 0, 10);
    }
  }
  if (!acquired) throw new Error(`managed child registry lock acquisition timed out: ${lockDir}`);
  try {
    return fn();
  } finally {
    try {
      if (readLockOwner(ownerFile)?.token === token) rmSync(lockDir, { recursive: true, force: true });
    } catch {
      /* the lock may have been reclaimed only after its owner died */
    }
  }
}

/** 从磁盘读取当前登记台账；文件缺失/损坏返回空数组（fail-closed：宁可漏清也不乱杀）。 */
export function readManagedChildRecords(filePath = getManagedChildrenRegistryPath()): ManagedChildRecord[] {
  return readRecordsDetailed(filePath).records;
}

/** 同步覆盖写回台账（仅受锁保护的同步调用方使用）。 */
export function writeManagedChildRecordsSync(
  records: readonly ManagedChildRecord[],
  filePath = getManagedChildrenRegistryPath(),
): void {
  if (!filePath) return;
  try {
    withRegistryLockSync(filePath, () => {
      try {
        mkdirSync(dirname(filePath), { recursive: true });
        writeJsonAtomicSync(filePath, records);
      } catch (err) {
        log.warn('platform.ownership', 'failed to persist managed child records', { filePath }, err);
      }
    });
  } catch (err) {
    log.warn('platform.ownership', 'managed child registry lock unavailable; write skipped', { filePath }, err);
  }
}

/** 在跨进程目录锁保护下执行「读—改—写」事务，损坏文件先留证备份再重置，防并发写入丢更新。 */
export function updateManagedChildRecordsSync(
  updater: (records: ManagedChildRecord[]) => ManagedChildRecord[] | null | undefined,
  filePath = getManagedChildrenRegistryPath(),
): void {
  if (!filePath) return;
  try {
    withRegistryLockSync(filePath, () => {
      const { corrupt, records } = readRecordsDetailed(filePath);
      if (corrupt) retainCorruptRegistryCopy(filePath);
      const next = updater(records);
      if (!next) return;
      try {
        mkdirSync(dirname(filePath), { recursive: true });
        writeJsonAtomicSync(filePath, next);
      } catch (err) {
        log.warn('platform.ownership', 'failed to persist updated managed child records', { filePath }, err);
      }
    });
  } catch (err) {
    log.warn('platform.ownership', 'managed child registry lock unavailable; update skipped', { filePath }, err);
  }
}

function enqueueWrite(task: () => Promise<void> | void): void {
  writeQueue = writeQueue
    .then(() => task())
    .catch((err) => {
      log.warn('platform.ownership', 'managed child registry write failed', undefined, err);
    });
}

/** 异步登记一个已 spawn 的受管子进程（仅 darwin 生效，除非显式传 `filePath` 供单测使用）。 */
export function registerDarwinManagedChild(input: RegisterManagedChildInput): void {
  trackAppChildPid(input.pid, input.childIdentity);
  if (!Number.isInteger(input.pid) || input.pid <= 1) return;
  if (process.platform !== 'darwin' && !input.filePath) {
    if (!input.childIdentity) {
      enqueueWrite(async () => {
        const identity = await readProcessIdentityAsync(input.pid);
        if (identity && trackedAppChildren.has(input.pid)) trackAppChildPid(input.pid, identity);
      });
    }
    return;
  }
  const targetFile = input.filePath ?? getManagedChildrenRegistryPath();
  if (!targetFile) return;

  const ppid = input.ppid ?? process.pid;
  pendingUnregisters.delete(input.pid);
  activeRegistrations.add(input.pid);

  enqueueWrite(async () => {
    try {
      if (pendingUnregisters.has(input.pid)) return;
      const parentIdentity = input.parentIdentity ?? resolveSelfIdentity(ppid);
      if (!parentIdentity) return;
      if (!input.filePath) {
        ensureDarwinRegistryWatchdog(targetFile, parentIdentity);
      }
      let childIdentity = input.childIdentity ?? (await readProcessIdentityAsync(input.pid));
      if (!childIdentity && !input.childIdentity) {
        await new Promise((resolve) => setTimeout(resolve, 40));
        childIdentity = await readProcessIdentityAsync(input.pid);
      }
      if (!childIdentity) {
        log.warn('platform.ownership', 'managed child registration failed: identity unavailable after retry', {
          pid: input.pid,
          kind: input.kind,
        });
        return;
      }
      if (pendingUnregisters.has(input.pid)) return;

      if (trackedAppChildren.has(input.pid)) trackAppChildPid(input.pid, childIdentity);
      updateManagedChildRecordsSync((prev) => {
        const next = prev.filter((r) => r.pid !== input.pid);
        next.push({
          pid: input.pid,
          ppid,
          parentIdentity,
          childIdentity,
          pathHint: input.pathHint,
          kind: input.kind,
          createdAt: Date.now(),
        });
        return next;
      }, targetFile);
    } finally {
      activeRegistrations.delete(input.pid);
      pendingUnregisters.delete(input.pid);
    }
  });
}

/** 异步从台账摘除已退出的受管子进程。 */
export function unregisterDarwinManagedChild(pid: number, filePath?: string): void {
  untrackAppChildPid(pid);
  if (process.platform !== 'darwin' && !filePath) return;
  if (!Number.isInteger(pid) || pid <= 1) return;
  const targetFile = filePath ?? getManagedChildrenRegistryPath();
  if (!targetFile) return;

  if (activeRegistrations.has(pid)) {
    pendingUnregisters.add(pid);
  }
  enqueueWrite(() => {
    updateManagedChildRecordsSync((prev) => {
      const next = prev.filter((r) => r.pid !== pid);
      return next.length !== prev.length ? next : null;
    }, targetFile);
  });
}

/** 仅单测：等待队列中的异步登记/摘除落盘完成。 */
export function flushManagedChildRegistryForTest(): Promise<void> {
  return writeQueue;
}

/** 仅单测：重置 macOS 台账看门狗模块状态，避免跨用例污染。 */
export function resetDarwinRegistryWatchdogForTest(): void {
  registryWatchdogStopped = false;
  registryWatchdogShuttingDown = false;
  registryWatchdogRetryCount = 0;
  registryWatchdog = undefined;
  registryWatchdogFile = undefined;
  if (registryWatchdogRespawnTimer) {
    clearTimeout(registryWatchdogRespawnTimer);
    registryWatchdogRespawnTimer = undefined;
  }
}
