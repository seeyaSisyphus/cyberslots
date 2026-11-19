import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { log } from '../../log/logger';
import { alive, identity, terminate } from '../../platform/processIdentity';
import { writeJsonAtomicSync } from '../../util/atomicFile';
import { parseDshJsonTyped } from './dialect/wireParse';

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
    // dsh 的托管 spawn 是 `detached: true`，server 即进程组组长：显式 group:true，
    // 保持下沉前后逐字一致的整组杀语义。
    this.ports = {
      identity,
      alive,
      terminate: (pid, expectedIdentity) => terminate(pid, expectedIdentity, { group: true }),
      ...ports,
    };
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
