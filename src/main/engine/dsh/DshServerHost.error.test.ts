import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import { DshServerHost, formatDshStderrTail, type DshServerInfo } from './DshServerHost';

describe('DSH stderr 首尾保留', () => {
  it('长 Node stack 必须保留根因首行，而不是只剩栈尾', () => {
    const lines = [
      'node:internal/process/esm_loader:40',
      "Error: dsh: failed to parse overlay /tmp/x/cordis.patch.yml: YAMLException: unexpected end of the stream within a flow collection (2:1)",
      '    at parsePatchList (file:///app-boot/index.js:3564:9)',
      '    at loadOverlayPatches (file:///app-boot/index.js:3534:17)',
      '    at collectConfigDumpLayers (file:///dsh/dump-config.js:56:14)',
      '    at runDumpConfig (file:///dsh/dump-config.js:26:17)',
      '    at runCli (file:///dsh/bin.js:241:4)',
      '    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)',
      'Node.js v24.20.0',
    ];
    const out = formatDshStderrTail(lines);
    expect(out).toContain('failed to parse overlay');
    expect(out).toContain('YAMLException');
    expect(out).toContain('Node.js v24.20.0');
  });

  it('没有根因行时退化为末 6 行', () => {
    const out = formatDshStderrTail(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
    expect(out.split('\n')).toEqual(['b', 'c', 'd', 'e', 'f', 'g']);
  });
});

describe('DSH 宿主换代', () => {
  function hostWithRetiring(child: ChildProcess): { host: DshServerHost; starts: () => number } {
    const host = Object.create(DshServerHost.prototype) as DshServerHost;
    let starts = 0;
    Object.assign(host, {
      info: undefined,
      child: undefined,
      starting: undefined,
      retiring: child,
      start: async (): Promise<DshServerInfo> => {
        starts++;
        return { origin: 'http://127.0.0.1:1', gen: 2 };
      },
    });
    return { host, starts: () => starts };
  }

  it('旧进程实际退出前 ensure 不得启动新宿主', async () => {
    const child = new EventEmitter() as EventEmitter & { exitCode: number | null; signalCode: NodeJS.Signals | null };
    child.exitCode = null;
    child.signalCode = null;
    const { host, starts } = hostWithRetiring(child as unknown as ChildProcess);

    const pending = host.ensure();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(starts()).toBe(0);

    child.exitCode = 0;
    child.emit('exit');
    await expect(pending).resolves.toEqual({ origin: 'http://127.0.0.1:1', gen: 2 });
    expect(starts()).toBe(1);
  });

  it('旧进程超时未退出则拒绝换代，绝不双宿主并行', async () => {
    vi.useFakeTimers();
    try {
      const child = new EventEmitter() as EventEmitter & { exitCode: number | null; signalCode: NodeJS.Signals | null };
      child.exitCode = null;
      child.signalCode = null;
      const { host, starts } = hostWithRetiring(child as unknown as ChildProcess);

      const outcome = host.ensure().then(
        () => ({ kind: 'resolved' as const }),
        (error: unknown) => ({ kind: 'rejected' as const, error }),
      );
      await vi.advanceTimersByTimeAsync(10_000);
      const settled = await outcome;
      expect(settled.kind).toBe('rejected');
      if (settled.kind === 'rejected') expect(String(settled.error)).toMatch(/尚未退出|still running/);
      expect(starts()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('DSH 跨重启回收生命周期', () => {
  it('已识别孤儿回收失败时，严格模式阻止新宿主接管', async () => {
    const host = Object.create(DshServerHost.prototype) as DshServerHost;
    Object.assign(host, {
      registry: { sweep: async () => ({ reclaimed: 0, failed: 1, blocked: 1 }) },
    });

    await expect(host.reclaimOrphanedServers(true)).rejects.toThrow(/未能安全回收|could not be reclaimed/);
    await expect(host.reclaimOrphanedServers()).resolves.toBe(0);
  });

  it('stop 的 reset 不提前注销台账，退出事件才可删除', () => {
    const host = Object.create(DshServerHost.prototype) as DshServerHost;
    const unregister = vi.fn();
    Object.assign(host, {
      unregisterRegistry: unregister,
      stopWatchdog: () => undefined,
      closeWs: () => undefined,
      exitListeners: new Set(),
      generation: 0,
    });

    // 私有 reset 只用 Reflect 触发，避免新增 `as unknown as` 旁路身份。
    const reset = Reflect.get(host, 'reset');
    if (typeof reset !== 'function') throw new Error('reset 不可调用');
    reset.call(host);
    expect(unregister).not.toHaveBeenCalled();
  });
});
