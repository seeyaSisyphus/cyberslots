/**
 * 父死看门狗真实子进程用例（契约 203 / BP-RACE-002）。
 *
 * 从 `engine/dsh/dshParentWatchdog.test.ts` 原样迁移，并新增「server 身份
 * 不匹配时不杀」——看门狗只在 pid 存活时动手，若 5s 窗口里 pid 已被复用，
 * 盲杀会打掉无关进程；身份复核是这条路径的唯一正向证明。
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  DARWIN_REGISTRY_WATCHDOG_SCRIPT,
  PARENT_WATCHDOG_SCRIPT,
  spawnParentWatchdog,
} from './parentWatchdog';
import { alive, identity } from './processIdentity';

/** 真进程用例预算；满载下 spawn + 信号往返可能顶到十几秒（契约 417）。 */
const PROCESS_TIMEOUT_MS = 60_000;

describe('父进程看门狗', () => {
  it('父进程控制通道断开后杀掉 server 整棵进程树并自行退出', async () => {
    const server = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: process.platform !== 'win32',
      stdio: 'ignore',
      windowsHide: true,
    });
    const watchdog = spawnParentWatchdog(server.pid!);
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
  }, PROCESS_TIMEOUT_MS);

  it('父进程被 SIGKILL 后通过 PID 探活回收 server', async () => {
    const owner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const server = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: process.platform !== 'win32',
      stdio: 'ignore',
      windowsHide: true,
    });
    await Promise.all([once(owner, 'spawn'), once(server, 'spawn')]);
    const watchdog = spawnParentWatchdog(server.pid!, owner.pid);
    const ownerExit = once(owner, 'exit');
    const serverExit = once(server, 'exit');
    const watchdogExit = once(watchdog, 'exit');
    try {
      owner.kill('SIGKILL');
      await Promise.all([ownerExit, serverExit, watchdogExit]);
      // taskkill /F 在 Windows 只给退出码，不给 POSIX 信号。
      if (process.platform !== 'win32') expect(server.signalCode).toBe('SIGTERM');
      expect(server.exitCode !== null || server.signalCode !== null).toBe(true);
      expect(watchdog.exitCode).toBe(0);
    } finally {
      if (owner.exitCode === null && owner.signalCode === null) owner.kill('SIGKILL');
      if (server.exitCode === null && server.signalCode === null) {
        try { process.kill(-server.pid!, 'SIGKILL'); } catch { server.kill('SIGKILL'); }
      }
      if (watchdog.exitCode === null && watchdog.signalCode === null) watchdog.kill('SIGKILL');
    }
  }, PROCESS_TIMEOUT_MS);

  // 生产形态：kimi/opencode 的 server 不是进程组长（未 detached），`kill(-pid)`
  // 必然 ESRCH，能生效的只有单杀回退。删掉回退分支时这条用例必红。
  it.runIf(process.platform === 'linux')(
    'server 非组长时控制通道断开后回退单杀',
    async () => {
      const sibling = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      const server = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      await Promise.all([once(sibling, 'spawn'), once(server, 'spawn')]);
      const stat = readFileSync(`/proc/${server.pid}/stat`, 'utf8');
      const close = stat.lastIndexOf(')');
      const pgid = Number(stat.slice(close + 2).split(' ')[2]);
      expect(pgid).not.toBe(server.pid); // 证明不是组长 → 只能走单杀回退
      const watchdog = spawnParentWatchdog(server.pid!);
      const serverExit = once(server, 'exit');
      const watchdogExit = once(watchdog, 'exit');
      try {
        watchdog.stdin!.end();
        await Promise.all([serverExit, watchdogExit]);
        expect(server.signalCode).toBe('SIGTERM');
        expect(watchdog.exitCode).toBe(0);
        // 只杀目标：同组的兄弟进程仍活（组杀会把它一起带走）。
        expect(alive(sibling.pid!)).toBe(true);
      } finally {
        if (server.exitCode === null && server.signalCode === null) server.kill('SIGKILL');
        if (sibling.exitCode === null && sibling.signalCode === null) sibling.kill('SIGKILL');
        if (watchdog.exitCode === null && watchdog.signalCode === null) watchdog.kill('SIGKILL');
      }
    },
    PROCESS_TIMEOUT_MS,
  );

  // 升级路径：server 忽略 SIGTERM 时，3s 后必须仍被 SIGKILL（而不是看门狗自己退出）。
  it.runIf(process.platform === 'linux')(
    'server 忽略 SIGTERM 时 3s 后仍被 SIGKILL',
    async () => {
      const server = spawn(
        process.execPath,
        ['-e', "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)"],
        { detached: true, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
      );
      await once(server.stdout!, 'data'); // 等 SIGTERM handler 装好，避免竞态假红
      const watchdog = spawnParentWatchdog(server.pid!);
      const serverExit = once(server, 'exit');
      const watchdogExit = once(watchdog, 'exit');
      try {
        const startedAt = Date.now();
        watchdog.stdin!.end();
        await Promise.all([serverExit, watchdogExit]);
        expect(server.signalCode).toBe('SIGKILL');
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(2_500);
        expect(watchdog.exitCode).toBe(0);
      } finally {
        if (server.exitCode === null && server.signalCode === null) {
          try { process.kill(-server.pid!, 'SIGKILL'); } catch { server.kill('SIGKILL'); }
        }
        if (watchdog.exitCode === null && watchdog.signalCode === null) watchdog.kill('SIGKILL');
      }
    },
    PROCESS_TIMEOUT_MS,
  );

  // 有身份令牌（kimi/opencode 生产形态）：SIGKILL 前必须复核 alive + identity。
  it.runIf(process.platform === 'linux')(
    '有身份 + server 忽略 SIGTERM → 3s 后仍被 SIGKILL',
    async () => {
      const server = spawn(
        process.execPath,
        ['-e', "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)"],
        { detached: true, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
      );
      await once(server.stdout!, 'data'); // 等 SIGTERM handler 装好，避免竞态假红
      const serverIdentity = await identity(server.pid!);
      expect(serverIdentity).toBeTruthy();
      const watchdog = spawnParentWatchdog(server.pid!, process.pid, {
        serverIdentity: serverIdentity!,
      });
      const serverExit = once(server, 'exit');
      const watchdogExit = once(watchdog, 'exit');
      try {
        const startedAt = Date.now();
        watchdog.stdin!.end();
        await Promise.all([serverExit, watchdogExit]);
        expect(server.signalCode).toBe('SIGKILL');
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(2_500);
        expect(watchdog.exitCode).toBe(0);
      } finally {
        if (server.exitCode === null && server.signalCode === null) {
          try { process.kill(-server.pid!, 'SIGKILL'); } catch { server.kill('SIGKILL'); }
        }
        if (watchdog.exitCode === null && watchdog.signalCode === null) watchdog.kill('SIGKILL');
      }
    },
    PROCESS_TIMEOUT_MS,
  );

  // 身份复核只在 Linux 生效（其它平台刻意不校验，见模块注释）。
  it.runIf(process.platform === 'linux')(
    'server 身份不匹配时，控制通道断开也不杀 server',
    async () => {
      const server = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      await once(server, 'spawn');
      const serverIdentity = await identity(server.pid!);
      expect(serverIdentity).toBeTruthy();
      // owner 是本进程（存活），触发只可能来自 stdin EOF。
      const watchdog = spawnParentWatchdog(server.pid!, process.pid, {
        serverIdentity: `${serverIdentity}-drifted`,
      });
      const watchdogExit = once(watchdog, 'exit');
      try {
        watchdog.stdin!.end();
        await watchdogExit;
        expect(watchdog.exitCode).toBe(0);
        expect(server.exitCode).toBeNull();
        expect(server.signalCode).toBeNull();
      } finally {
        if (watchdog.exitCode === null && watchdog.signalCode === null) watchdog.kill('SIGKILL');
        if (server.exitCode === null && server.signalCode === null) {
          try { process.kill(-server.pid!, 'SIGKILL'); } catch { server.kill('SIGKILL'); }
          await once(server, 'exit');
        }
      }
    },
    PROCESS_TIMEOUT_MS,
  );

  it('macOS BSD ps 必须拆成多个 -o 参数（禁止逗号拼接 = 导致后续列被吞作表头），且支持 EPERM、僵尸根后代清理与 retire-clean', () => {
    for (const script of [PARENT_WATCHDOG_SCRIPT, DARWIN_REGISTRY_WATCHDOG_SCRIPT]) {
      expect(script).not.toMatch(/-o['"],\s*['"][^'"]*=,[^'"]*=/);
      expect(script).not.toContain('lstart=,stat=');
      expect(script).toContain("'-o', 'lstart=', '-o', 'stat='");
      expect(script).toContain("code === 'EPERM'");
    }
    expect(PARENT_WATCHDOG_SCRIPT).toContain("!cur.startsWith('zombie:')");
    // refreshDarwinGroup 也必须允许僵尸 serverPid 刷新组内成员，不能再用 !identityMatches() 提前返回。
    const refreshBlock = PARENT_WATCHDOG_SCRIPT.slice(
      PARENT_WATCHDOG_SCRIPT.indexOf('const refreshDarwinGroup'),
      PARENT_WATCHDOG_SCRIPT.indexOf('if (serverIdentity) darwinGroupIdentities.set'),
    );
    expect(refreshBlock).not.toContain('identityMatches()');
    expect(refreshBlock).toContain("!cur.startsWith('zombie:')");
    expect(DARWIN_REGISTRY_WATCHDOG_SCRIPT).toContain('retire-clean');
  });

  it(
    'DARWIN_REGISTRY_WATCHDOG_SCRIPT 可被真实 Node 执行，收到 retire-clean 后零信号干净退出',
    async () => {
      const wd = spawn(
        process.execPath,
        ['-e', DARWIN_REGISTRY_WATCHDOG_SCRIPT, String(process.pid), 'ps:test-owner', '/nonexistent/reg.json'],
        {
          stdio: ['pipe', 'ignore', 'pipe'],
          windowsHide: true,
        },
      );
      let stderr = '';
      wd.stderr?.on('data', (c) => {
        stderr += String(c);
      });
      const exited = once(wd, 'exit');
      try {
        wd.stdin!.write('retire-clean\n');
        wd.stdin!.end();
        const [code, signal] = (await exited) as [number | null, NodeJS.Signals | null];
        expect(stderr).toBe('');
        expect(code).toBe(0);
        expect(signal).toBeNull();
      } finally {
        if (wd.exitCode === null && wd.signalCode === null) wd.kill('SIGKILL');
      }
    },
    PROCESS_TIMEOUT_MS,
  );
});
