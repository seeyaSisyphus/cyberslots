import { spawn } from 'node:child_process';
import { once } from 'node:events';

import { describe, expect, it } from 'vitest';

import { spawnDshParentWatchdog } from './dshParentWatchdog';

describe('dsh 父进程看门狗', () => {
  it('父进程控制通道断开后杀掉 server 整棵进程树并自行退出', async () => {
    const server = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: process.platform !== 'win32',
      stdio: 'ignore',
      windowsHide: true,
    });
    const watchdog = spawnDshParentWatchdog(server.pid!);
    const serverExit = once(server, 'exit');
    const watchdogExit = once(watchdog, 'exit');
    try {
      watchdog.stdin!.end();
      await Promise.all([serverExit, watchdogExit]);
      expect(server.exitCode !== null || server.signalCode !== null).toBe(true);
      expect(watchdog.exitCode).toBe(0);
    } finally {
      if (server.exitCode === null && server.signalCode === null) server.kill('SIGKILL');
      if (watchdog.exitCode === null && watchdog.signalCode === null) watchdog.kill('SIGKILL');
    }
  });

  it('父进程被 SIGKILL 后通过 PID 探活回收 server', async () => {
    const owner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const server = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: process.platform !== 'win32',
      stdio: 'ignore',
      windowsHide: true,
    });
    await Promise.all([once(owner, 'spawn'), once(server, 'spawn')]);
    const watchdog = spawnDshParentWatchdog(server.pid!, owner.pid);
    const ownerExit = once(owner, 'exit');
    const serverExit = once(server, 'exit');
    const watchdogExit = once(watchdog, 'exit');
    try {
      owner.kill('SIGKILL');
      await Promise.all([ownerExit, serverExit, watchdogExit]);
      expect(server.signalCode).toBe('SIGTERM');
      expect(watchdog.exitCode).toBe(0);
    } finally {
      if (owner.exitCode === null && owner.signalCode === null) owner.kill('SIGKILL');
      if (server.exitCode === null && server.signalCode === null) {
        try { process.kill(-server.pid!, 'SIGKILL'); } catch { server.kill('SIGKILL'); }
      }
      if (watchdog.exitCode === null && watchdog.signalCode === null) watchdog.kill('SIGKILL');
    }
  });
});
