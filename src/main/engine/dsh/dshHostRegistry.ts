import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { log } from '../../log/logger';
import { writeJsonAtomicSync } from '../../util/atomicFile';
import { parseDshJsonTyped } from './dialect/wireParse';

const execFileAsync = promisify(execFile);
const TERMINATE_GRACE_MS = 3_000;
const TERMINATE_TIMEOUT_MS = 10_000;

interface DshHostRegistryEntry {
  version: 1;
  serverPid: number;
  serverIdentity: string;
  ownerPid: number;
  ownerIdentity: string;
  port: number;
}

export interface DshHostSweepResult {
  reclaimed: number;
  failed: number;
  /** 已识别但未能安全回收的托管孤儿；仅在非零时落字段。 */
  blocked?: number;
}

export interface DshHostRegistryPorts {
  identity(pid: number): Promise<string | undefined>;
  alive(pid: number): boolean;
  terminate(pid: number, expectedIdentity: string): Promise<void>;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === 'EPERM';
  }
}

async function identity(pid: number): Promise<string | undefined> {
  try {
    if (process.platform === 'linux') {
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
      const close = stat.lastIndexOf(')');
      const startTicks = close < 0 ? undefined : stat.slice(close + 2).split(' ')[19];
      return startTicks ? `linux:${startTicks}` : undefined;
    }
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync('powershell', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CreationDate.ToUniversalTime().ToString("o")`,
      ], { windowsHide: true, encoding: 'utf8', timeout: 5_000 });
      const created = stdout.trim();
      return created ? `win32:${created}` : undefined;
    }
    const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8',
      timeout: 5_000,
    });
    const created = stdout.trim().replace(/\s+/g, ' ');
    return created ? `ps:${created}` : undefined;
  } catch {
    return undefined;
  }
}

async function waitExit(pid: number, expectedIdentity: string): Promise<void> {
  const deadline = Date.now() + TERMINATE_TIMEOUT_MS;
  let killAfter = Date.now() + TERMINATE_GRACE_MS;
  while (Date.now() < deadline) {
    if (!alive(pid)) return;
    const current = await identity(pid);
    if (current !== undefined && current !== expectedIdentity) return;
    if (process.platform !== 'win32' && Date.now() >= killAfter) {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ }
      }
      killAfter = Number.POSITIVE_INFINITY;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`dsh host ${pid} did not exit within ${TERMINATE_TIMEOUT_MS}ms`);
}

async function terminate(pid: number, expectedIdentity: string): Promise<void> {
  if (!alive(pid)) return;
  const current = await identity(pid);
  if (current !== expectedIdentity) {
    if (current === undefined) throw new Error(`dsh host ${pid} identity is unavailable`);
    return;
  }
  if (process.platform === 'win32') {
    try {
      await execFileAsync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
    } catch (err) {
      if (alive(pid)) throw err;
    }
  } else {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try { process.kill(pid, 'SIGTERM'); } catch { /* 已退出 */ }
    }
  }
  await waitExit(pid, expectedIdentity);
}

function parseEntry(raw: string): DshHostRegistryEntry | undefined {
  try {
    const value = parseDshJsonTyped<Partial<DshHostRegistryEntry>>(raw);
    if (value.version !== 1) return undefined;
    if (!Number.isInteger(value.serverPid) || value.serverPid! <= 0) return undefined;
    if (!Number.isInteger(value.ownerPid) || value.ownerPid! <= 0) return undefined;
    if (!Number.isInteger(value.port) || value.port! <= 0) return undefined;
    if (!value.serverIdentity || !value.ownerIdentity) return undefined;
    return value as DshHostRegistryEntry;
  } catch {
    return undefined;
  }
}

export class DshHostRegistry {
  private readonly ports: DshHostRegistryPorts;

  constructor(
    private readonly directory: string,
    ports: Partial<DshHostRegistryPorts> = {},
  ) {
    this.ports = { identity, alive, terminate, ...ports };
  }

  async register(serverPid: number, port: number, ownerPid = process.pid): Promise<() => void> {
    const [ownerIdentity, serverIdentity] = await Promise.all([
      this.ports.identity(ownerPid),
      this.ports.identity(serverPid),
    ]);
    if (!ownerIdentity || !serverIdentity) throw new Error('dsh host process identity is unavailable');
    const id = randomUUID();
    const file = join(this.directory, `${id}.json`);
    const entry: DshHostRegistryEntry = {
      version: 1,
      serverPid,
      serverIdentity,
      ownerPid,
      ownerIdentity,
      port,
    };
    mkdirSync(this.directory, { recursive: true });
    writeJsonAtomicSync(file, entry);
    let registered = true;
    return () => {
      if (!registered) return;
      registered = false;
      try { rmSync(file, { force: true }); } catch { /* 下次 sweep 重读 */ }
    };
  }

  async sweep(): Promise<DshHostSweepResult> {
    const result: DshHostSweepResult = { reclaimed: 0, failed: 0 };
    let files: string[];
    try {
      files = readdirSync(this.directory).filter((file) => file.endsWith('.json'));
    } catch (err) {
      if ((err as { code?: string }).code === 'ENOENT') return result;
      throw err;
    }
    for (const name of files) {
      const file = join(this.directory, name);
      let raw: string;
      try {
        raw = readFileSync(file, 'utf8');
      } catch (err) {
        if ((err as { code?: string }).code === 'ENOENT') continue;
        result.failed++;
        log.warn('dsh.host', 'host registry entry read failed', { file: name }, err);
        continue;
      }
      const entry = parseEntry(raw);
      if (!entry) {
        result.failed++;
        log.warn('dsh.host', 'invalid host registry entry', { file: name });
        continue;
      }
      const ownerAlive = this.ports.alive(entry.ownerPid);
      const ownerIdentity = ownerAlive ? await this.ports.identity(entry.ownerPid) : undefined;
      if (ownerAlive && (ownerIdentity === undefined || ownerIdentity === entry.ownerIdentity)) continue;
      if (!this.ports.alive(entry.serverPid)) {
        rmSync(file, { force: true });
        continue;
      }
      const serverIdentity = await this.ports.identity(entry.serverPid);
      if (serverIdentity === undefined) {
        result.failed++;
        result.blocked = (result.blocked ?? 0) + 1;
        continue;
      }
      if (serverIdentity !== entry.serverIdentity) {
        rmSync(file, { force: true });
        continue;
      }
      try {
        await this.ports.terminate(entry.serverPid, entry.serverIdentity);
        rmSync(file, { force: true });
        result.reclaimed++;
        log.info('dsh.host', 'orphaned host reclaimed', {
          serverPid: entry.serverPid,
          ownerPid: entry.ownerPid,
          port: entry.port,
        });
      } catch (err) {
        result.failed++;
        result.blocked = (result.blocked ?? 0) + 1;
        log.warn('dsh.host', 'orphaned host reclaim failed', {
          serverPid: entry.serverPid,
          ownerPid: entry.ownerPid,
          port: entry.port,
        }, err);
      }
    }
    return result;
  }
}
