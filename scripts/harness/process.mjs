import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';

import { sleep } from './common.mjs';

const execFileAsync = promisify(execFile);

function posixPsEnv() {
  return { ...process.env, LC_ALL: 'C' };
}

export async function processIdentity(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  try {
    if (process.platform === 'linux') {
      const statText = await readFile(`/proc/${pid}/stat`, 'utf8');
      const close = statText.lastIndexOf(')');
      if (close < 0) return undefined;
      const rest = statText.slice(close + 2).split(/\s+/);
      if (rest[0]?.startsWith('Z')) return `zombie:${pid}`;
      return rest[19] ? `linux:${rest[19]}` : undefined;
    }
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$d=$null; try { $d=(Get-Process -Id ${pid} -ErrorAction Stop).StartTime } catch {}; if ($null -ne $d) { $d.ToUniversalTime().ToString("o") } else { try { (Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CreationDate.ToUniversalTime().ToString("o") } catch {} }`,
        ],
        { windowsHide: true, timeout: 15_000 },
      );
      const created = stdout.trim();
      return created ? `win32:${created}` : undefined;
    }
    const { stdout } = await execFileAsync(
      '/bin/ps',
      ['-p', String(pid), '-o', 'lstart=', '-o', 'stat='],
      { timeout: 5000, env: posixPsEnv() },
    );
    const normalized = stdout.trim().replace(/\s+/g, ' ');
    if (/\s+Z\S*$/i.test(normalized)) return `zombie:${pid}`;
    const created = normalized.replace(/\s+\S+$/, '');
    return created ? `ps:${created}` : undefined;
  } catch {
    return undefined;
  }
}

export function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (process.platform === 'linux') {
    try {
      const text = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const close = text.lastIndexOf(')');
      if (close >= 0 && text.slice(close + 2).trimStart().startsWith('Z')) return false;
    } catch {
      // Fall through to signal probing; permission errors stay conservative.
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function processGroupAlive(pgid) {
  if (!Number.isSafeInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function processGroupId(pid) {
  try {
    if (process.platform === 'linux') {
      const text = await readFile(`/proc/${pid}/stat`, 'utf8');
      const close = text.lastIndexOf(')');
      if (close < 0) return undefined;
      const fields = text.slice(close + 2).split(/\s+/);
      const pgid = Number(fields[2]);
      return Number.isSafeInteger(pgid) && pgid > 0 ? pgid : undefined;
    }
    if (process.platform === 'win32') return undefined;
    const { stdout } = await execFileAsync('/bin/ps', ['-p', String(pid), '-o', 'pgid='], {
      timeout: 5000,
      env: posixPsEnv(),
    });
    const pgid = Number(stdout.trim());
    return Number.isSafeInteger(pgid) && pgid > 0 ? pgid : undefined;
  } catch {
    return undefined;
  }
}

async function inspectIdentity(pid, expectedIdentity) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (!processAlive(pid)) return 'gone';
    const current = await processIdentity(pid);
    if (!current) {
      await sleep(50);
      continue;
    }
    if (current.startsWith('zombie:')) return 'gone';
    if (current !== expectedIdentity) return 'changed';
    return 'same';
  }
  return processAlive(pid) ? 'unknown' : 'gone';
}

async function signalPosixTree(pid, signal) {
  const pgid = await processGroupId(pid);
  // Root 已退出时 /proc/<pid> 消失会导致 pgid 读不到；但组仍存活已证明 pid 曾是组长，
  // 直接按组发信号，避免只 kill 已死 root 而留下孙进程。
  if ((pgid === pid || pgid === undefined) && processGroupAlive(pid)) {
    try {
      process.kill(-pid, signal);
      return;
    } catch (error) {
      if (error?.code !== 'ESRCH') throw error;
    }
  }
  try {
    process.kill(pid, signal);
  } catch (error) {
    if (error?.code !== 'ESRCH') throw error;
  }
}

export async function waitProcessExit(pid, identity, timeoutMs = 30_000) {
  if (!identity) throw new Error(`inconclusive: process ${pid} identity is required before waiting`);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!processAlive(pid)) return;
    const current = await processIdentity(pid);
    if (current?.startsWith('zombie:')) return;
    if (!current) {
      await sleep(100);
      continue;
    }
    if (current !== identity) {
      // 等待语义下身份（创建时间）变了即证明原 pid 已被别的进程复用、原进程必然已退出：
      // Windows 的 pid 回收很快，满载 CI 里我们自己的 powershell 探测进程就常被分到刚释放的 pid。
      // 再采样一次，避免把单次读取抖动当成「已退出」（仍在运行的进程身份是稳定的）。
      await sleep(200);
      const confirm = await processIdentity(pid);
      if (confirm?.startsWith('zombie:')) return;
      if (!confirm || confirm === identity) {
        await sleep(100);
        continue;
      }
      console.error(`[harness] pid ${pid} was reused by another process; the tracked process is considered exited`);
      return;
    }
    await sleep(100);
  }
  if (!processAlive(pid)) return;
  const finalIdentity = await processIdentity(pid);
  if (finalIdentity?.startsWith('zombie:')) return;
  if (finalIdentity && finalIdentity !== identity) {
    console.error(`[harness] pid ${pid} was reused by another process; the tracked process is considered exited`);
    return;
  }
  throw new Error(`inconclusive: process ${pid} did not exit within ${timeoutMs}ms`);
}

async function waitTreeExit(pid, identity, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rootAlive = processAlive(pid);
    const groupAlive = process.platform !== 'win32' && processGroupAlive(pid);
    if (!rootAlive && !groupAlive) return;
    if (rootAlive) {
      const current = await processIdentity(pid);
      if (!current) throw new Error(`inconclusive: process ${pid} identity is unavailable while it is still alive`);
      if (current !== identity) throw new Error(`inconclusive: process ${pid} was replaced by another process`);
    }
    await sleep(100);
  }
  if (processAlive(pid)) throw new Error(`inconclusive: process ${pid} did not exit within ${timeoutMs}ms`);
  if (process.platform !== 'win32' && processGroupAlive(pid)) {
    throw new Error(`inconclusive: process group ${pid} did not exit within ${timeoutMs}ms`);
  }
}

export async function terminateUnverifiedProcess(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    await execFileAsync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }).catch(() => undefined);
    return;
  }
  const pgid = await processGroupId(pid);
  try {
    if (pgid === pid) process.kill(-pid, 'SIGKILL');
    else process.kill(pid, 'SIGKILL');
  } catch (error) {
    if (error?.code !== 'ESRCH') {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // The freshly spawned process already exited.
      }
    }
  }
}

async function finishDeadRootTree(pid, identity, timeoutMs) {
  if (process.platform === 'win32' || !processGroupAlive(pid)) return;
  try {
    await signalPosixTree(pid, 'SIGTERM');
  } catch {
    // Group may exit between probe and signal.
  }
  const groupGrace = Date.now() + 5000;
  while (Date.now() < groupGrace && processGroupAlive(pid)) await sleep(100);
  if (processGroupAlive(pid)) {
    try {
      await signalPosixTree(pid, 'SIGKILL');
    } catch {
      // Group may exit concurrently.
    }
  }
  await waitTreeExit(pid, identity, timeoutMs);
}

async function requireLiveIdentity(pid, identity) {
  const state = await inspectIdentity(pid, identity);
  if (state === 'gone') return false;
  if (state === 'changed') {
    throw new Error(`inconclusive: process ${pid} identity mismatch; refusing to terminate`);
  }
  if (state === 'unknown') {
    throw new Error(`inconclusive: cannot verify process ${pid} identity before termination`);
  }
  return true;
}

export async function terminateProcessTree(pid, identity, timeoutMs = 30_000) {
  if (!identity) throw new Error(`inconclusive: process ${pid} identity is required before termination`);
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`inconclusive: invalid process id ${pid}`);

  if (!(await requireLiveIdentity(pid, identity))) {
    await finishDeadRootTree(pid, identity, timeoutMs);
    return;
  }

  const graceMs = Math.min(5000, timeoutMs);
  const grace = Date.now() + graceMs;
  if (process.platform === 'win32') {
    if (!(await requireLiveIdentity(pid, identity))) return;
    await execFileAsync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }).catch((error) => {
      if (processAlive(pid)) throw error;
    });
  } else {
    if (!(await requireLiveIdentity(pid, identity))) {
      await finishDeadRootTree(pid, identity, timeoutMs);
      return;
    }
    await signalPosixTree(pid, 'SIGTERM');
    while (Date.now() < grace) {
      if (!processAlive(pid) && !processGroupAlive(pid)) return;
      if (processAlive(pid)) {
        const state = await inspectIdentity(pid, identity);
        if (state === 'changed') throw new Error(`inconclusive: process ${pid} identity mismatch; refusing to terminate`);
        if (state === 'unknown') throw new Error(`inconclusive: cannot verify process ${pid} identity before termination`);
      }
      await sleep(100);
    }
    if (processAlive(pid) || processGroupAlive(pid)) {
      if (processAlive(pid) && !(await requireLiveIdentity(pid, identity))) {
        await finishDeadRootTree(pid, identity, timeoutMs);
        return;
      }
      await signalPosixTree(pid, 'SIGKILL');
    }
  }
  await waitTreeExit(pid, identity, timeoutMs);
}

async function readLockFile(lockFile) {
  try {
    const value = JSON.parse(await readFile(lockFile, 'utf8'));
    if (!value || typeof value !== 'object' || typeof value.generation !== 'string' || !value.generation) {
      throw new Error('missing generation');
    }
    return value;
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    throw new Error(`Profile lock is unreadable; refusing to remove it: ${lockFile}`, { cause: error });
  }
}

async function acquireMutationGuard(guard, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  const identity = await processIdentity(process.pid);
  while (true) {
    try {
      await mkdir(guard, { mode: 0o700 });
      await writeFile(join(guard, 'owner.json'), JSON.stringify({ pid: process.pid, identity, createdAt: Date.now() }), {
        encoding: 'utf8',
        mode: 0o600,
      }).catch(() => undefined);
      return;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      let stale = false;
      try {
        const owner = JSON.parse(await readFile(join(guard, 'owner.json'), 'utf8'));
        if (owner && Number.isSafeInteger(owner.pid) && owner.pid > 0) {
          if (!processAlive(owner.pid)) stale = true;
          else if (typeof owner.identity === 'string' && owner.identity) {
            const current = await processIdentity(owner.pid).catch(() => undefined);
            if (current !== owner.identity) stale = true;
          }
        } else {
          const info = await stat(guard).catch(() => undefined);
          if (info && Date.now() - info.mtimeMs > 30_000) stale = true;
        }
      } catch {
        // 旧版 guard 没有 owner.json：按目录年龄回收陈旧锁，避免崩溃后永久锁死 profile。
        const info = await stat(guard).catch(() => undefined);
        if (info && Date.now() - info.mtimeMs > 30_000) stale = true;
      }
      if (stale) {
        const quarantine = `${guard}.stale-${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
        await rename(guard, quarantine).catch(() => undefined);
        await rm(quarantine, { recursive: true, force: true }).catch(() => undefined);
        continue;
      }
      if (Date.now() >= deadline) throw new Error(`Profile lock mutation guard is busy: ${guard}`);
      await sleep(25);
    }
  }
}

async function withLockMutation(lockFile, fn, timeoutMs = 15_000) {
  await mkdir(dirname(lockFile), { recursive: true, mode: 0o700 });
  const guard = `${lockFile}.mutate`;
  await acquireMutationGuard(guard, timeoutMs);
  try {
    return await fn();
  } finally {
    await rm(guard, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function acquireProfileLock(lockFile, { takeOver = false } = {}) {
  const launcherIdentity = await processIdentity(process.pid);
  if (!launcherIdentity) throw new Error('Cannot establish launcher process identity');
  return withLockMutation(lockFile, async () => {
    const previous = await readLockFile(lockFile);
    if (previous) {
      if (previous.launcherPid && processAlive(previous.launcherPid)) {
        const current = await processIdentity(previous.launcherPid);
        if (!current) throw new Error(`Profile lock identity is unreadable: ${lockFile}`);
        if (current === previous.launcherIdentity && !takeOver) {
          throw new Error(`Profile is locked by live launcher pid ${previous.launcherPid} (generation ${previous.generation})`);
        }
      }
      const recoveryId = `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
      const quarantine = `${lockFile}.stale-${recoveryId}`;
      await rename(lockFile, quarantine);
      const confirmed = await readLockFile(quarantine);
      if (confirmed?.generation !== previous.generation) {
        const occupied = await readFile(lockFile, 'utf8').then(
          () => true,
          (error) => {
            if (error?.code === 'ENOENT') return false;
            throw error;
          },
        );
        if (!occupied) {
          await rename(quarantine, lockFile).catch(() => undefined);
        }
        throw new Error(`Profile lock changed during stale recovery; preserved at ${quarantine}`);
      }
      await rm(quarantine, { force: true });
    }
    const generation = `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    const value = {
      generation,
      launcherPid: process.pid,
      launcherIdentity,
      electronPid: null,
      electronIdentity: null,
      bootId: null,
      canonicalUserData: null,
    };
    const handle = await open(lockFile, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(value, null, 2));
    } finally {
      await handle.close();
    }
    return {
      ...value,
      async update(patch) {
        return withLockMutation(lockFile, async () => {
          const current = await readLockFile(lockFile);
          if (!current || current.generation !== generation) {
            throw new Error(`Profile lock lost before update: ${lockFile}`);
          }
          Object.assign(value, patch);
          const tmp = `${lockFile}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          await writeFile(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
          await rename(tmp, lockFile);
        });
      },
      async release() {
        return withLockMutation(lockFile, async () => {
          const current = await readLockFile(lockFile);
          if (current?.generation === generation) await rm(lockFile, { force: true });
        });
      },
    };
  });
}
