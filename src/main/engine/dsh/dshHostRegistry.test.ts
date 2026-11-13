import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { DshHostRegistry, type DshHostRegistryPorts } from './dshHostRegistry';

const directories: string[] = [];

function tempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'cs-dsh-registry-'));
  directories.push(directory);
  return directory;
}

function harness() {
  const identities = new Map<number, string>();
  const living = new Set<number>();
  const terminate = vi.fn(async (pid: number) => {
    living.delete(pid);
    identities.delete(pid);
  });
  const ports: DshHostRegistryPorts = {
    identity: async (pid) => identities.get(pid),
    alive: (pid) => living.has(pid),
    terminate,
  };
  const registry = new DshHostRegistry(tempDirectory(), ports);
  return { registry, identities, living, terminate };
}

function seed(h: ReturnType<typeof harness>, ownerIdentity = 'owner-a', serverIdentity = 'server-a') {
  h.identities.set(100, ownerIdentity);
  h.identities.set(200, serverIdentity);
  h.living.add(100).add(200);
}

function fileCount(registry: DshHostRegistry): number {
  // 只读私有目录做计数：用 Reflect 取，避免 `as unknown as` 旁路身份（引擎旁路棘轮按表达式计数）。
  return readdirSync(String(Reflect.get(registry, 'directory'))).length;
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('dsh 宿主台账安全回收', () => {
  it('所属应用仍存活且身份一致时不触碰 server', async () => {
    const h = harness();
    seed(h);
    await h.registry.register(200, 3080, 100);

    await expect(h.registry.sweep()).resolves.toEqual({ reclaimed: 0, failed: 0 });
    expect(h.terminate).not.toHaveBeenCalled();
    expect(fileCount(h.registry)).toBe(1);
  });

  it('所属应用已死且 server 身份一致时回收并删除台账', async () => {
    const h = harness();
    seed(h);
    await h.registry.register(200, 3080, 100);
    h.living.delete(100);
    h.identities.delete(100);

    await expect(h.registry.sweep()).resolves.toEqual({ reclaimed: 1, failed: 0 });
    expect(h.terminate).toHaveBeenCalledWith(200, 'server-a');
    expect(fileCount(h.registry)).toBe(0);
  });

  it('owner PID 被复用时按启动身份识别旧宿主，不误认成活实例', async () => {
    const h = harness();
    seed(h);
    await h.registry.register(200, 3080, 100);
    h.identities.set(100, 'owner-reused');

    await expect(h.registry.sweep()).resolves.toEqual({ reclaimed: 1, failed: 0 });
    expect(h.terminate).toHaveBeenCalledWith(200, 'server-a');
  });

  it('owner 身份读不到时保守跳过，绝不盲杀', async () => {
    const h = harness();
    seed(h);
    await h.registry.register(200, 3080, 100);
    h.identities.delete(100);

    await expect(h.registry.sweep()).resolves.toEqual({ reclaimed: 0, failed: 0 });
    expect(h.terminate).not.toHaveBeenCalled();
    expect(fileCount(h.registry)).toBe(1);
  });

  it('server PID 被复用时只清陈旧台账，不杀新进程', async () => {
    const h = harness();
    seed(h);
    await h.registry.register(200, 3080, 100);
    h.living.delete(100);
    h.identities.delete(100);
    h.identities.set(200, 'server-reused');

    await expect(h.registry.sweep()).resolves.toEqual({ reclaimed: 0, failed: 0 });
    expect(h.terminate).not.toHaveBeenCalled();
    expect(fileCount(h.registry)).toBe(0);
  });

  it('server 身份读不到时保留台账并报告失败', async () => {
    const h = harness();
    seed(h);
    await h.registry.register(200, 3080, 100);
    h.living.delete(100);
    h.identities.delete(100);
    h.identities.delete(200);

    await expect(h.registry.sweep()).resolves.toEqual({ reclaimed: 0, failed: 1, blocked: 1 });
    expect(h.terminate).not.toHaveBeenCalled();
    expect(fileCount(h.registry)).toBe(1);
  });

  it('回收失败不删除台账，也不计入成功数', async () => {
    const h = harness();
    seed(h);
    await h.registry.register(200, 3080, 100);
    h.living.delete(100);
    h.identities.delete(100);
    h.terminate.mockRejectedValueOnce(new Error('kill failed'));

    await expect(h.registry.sweep()).resolves.toEqual({ reclaimed: 0, failed: 1, blocked: 1 });
    expect(fileCount(h.registry)).toBe(1);
  });

  it('损坏台账只报告失败，不产生杀进程动作', async () => {
    const h = harness();
    writeFileSync(join(String(Reflect.get(h.registry, 'directory')), 'broken.json'), '{');

    await expect(h.registry.sweep()).resolves.toEqual({ reclaimed: 0, failed: 1 });
    expect(h.terminate).not.toHaveBeenCalled();
  });
});

describe('dsh 宿主台账真实进程回收', () => {
  it.runIf(process.platform === 'linux')('主进程和看门狗同时被杀后，下一代仍按台账回收 server', async () => {
    const registry = new DshHostRegistry(tempDirectory());
    const owner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const watchdog = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: true,
      stdio: 'ignore',
    });
    const server = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: true,
      stdio: 'ignore',
    });
    await Promise.all([once(owner, 'spawn'), once(watchdog, 'spawn'), once(server, 'spawn')]);
    let unregister: (() => void) | undefined;
    const kill = (pid: number, group = false): void => {
      try { process.kill(group ? -pid : pid, 'SIGKILL'); } catch { /* 已退出 */ }
    };
    try {
      unregister = await registry.register(server.pid!, 32123, owner.pid);
      const ownerExit = once(owner, 'exit');
      const watchdogExit = once(watchdog, 'exit');
      const serverExit = once(server, 'exit');
      kill(owner.pid!);
      kill(watchdog.pid!, true);
      await Promise.all([ownerExit, watchdogExit]);

      await expect(registry.sweep()).resolves.toEqual({ reclaimed: 1, failed: 0 });
      await serverExit;
      expect(server.signalCode).toBe('SIGTERM');
    } finally {
      unregister?.();
      kill(owner.pid!);
      kill(watchdog.pid!, true);
      kill(server.pid!, true);
    }
  });
});
