import { describe, expect, it, vi } from 'vitest';

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  judgeHolder,
  killPosixTargets,
  parseDarwinPortHolderDetails,
  verifyDarwinRelayEnv,
  type PortHolder,
} from './lanRelayReclaim';

const RELAY_CMD = 'D:\\app\\CyberSlots.exe D:\\app\\resources\\relay-server\\relay.js';

function holder(overrides: Partial<PortHolder>): PortHolder {
  return {
    pid: 100,
    ppid: 200,
    cmd: RELAY_CMD,
    parentAlive: true,
    parentIsApp: true,
    parentRenderers: 2,
    ...overrides,
  };
}

describe('judgeHolder', () => {
  it('非本程序 relay.js 命令行一律 foreign（父进程已死也不碰）', () => {
    expect(judgeHolder(holder({ cmd: 'C:\\other\\server.exe --port 9190', parentAlive: false }))).toBe('foreign');
    expect(judgeHolder(holder({ cmd: 'node relay.js', parentAlive: true, parentIsApp: false }))).toBe('foreign');
  });

  it('relay.js 且父进程已死 → orphan', () => {
    expect(judgeHolder(holder({ parentAlive: false, parentIsApp: false, parentRenderers: -1 }))).toBe('orphan');
  });

  it('relay.js 且父进程是无 renderer 的本程序主进程 → zombie', () => {
    expect(judgeHolder(holder({ parentRenderers: 0 }))).toBe('zombie');
  });

  it('父进程健康（有 renderer）→ healthy', () => {
    expect(judgeHolder(holder({ parentRenderers: 1 }))).toBe('healthy');
  });

  it('父进程不是本程序主进程 → healthy（终端手动部署不碰）', () => {
    expect(judgeHolder(holder({ parentIsApp: false, parentRenderers: 0 }))).toBe('healthy');
  });

  it('占位者是我们自己的子进程 → healthy', () => {
    expect(judgeHolder(holder({ ppid: 999 }), 999)).toBe('healthy');
  });

  it('dev 路径（正斜杠）也能识别 relay.js', () => {
    expect(judgeHolder(holder({ cmd: 'node D:/repo/resources/relay-server/relay.js', parentAlive: false }))).toBe('orphan');
  });
});

describe('parseDarwinPortHolderDetails', () => {
  it('即使 .app 路径包含空格，也能准确识别 CyberSlots 父进程与 renderer 计数', () => {
    const holderLine =
      '  555  400 /Applications/My CyberSlots.app/Contents/MacOS/CyberSlots /Applications/My CyberSlots.app/Contents/Resources/relay-server/relay.js';
    const parentComm = '/Applications/My CyberSlots.app/Contents/MacOS/CyberSlots';
    const allPs = [
      '  400    1 /Applications/My CyberSlots.app/Contents/MacOS/CyberSlots',
      '  555  400 /Applications/My CyberSlots.app/Contents/MacOS/CyberSlots /Applications/My CyberSlots.app/Contents/Resources/relay-server/relay.js',
      '  556  400 /Applications/My CyberSlots.app/Contents/Frameworks/CyberSlots Helper (Renderer).app/Contents/MacOS/CyberSlots Helper (Renderer) --type=renderer',
    ].join('\n');

    expect(parseDarwinPortHolderDetails(holderLine, allPs, 555, parentComm)).toEqual({
      pid: 555,
      ppid: 400,
      cmd: '/Applications/My CyberSlots.app/Contents/MacOS/CyberSlots /Applications/My CyberSlots.app/Contents/Resources/relay-server/relay.js',
      parentAlive: true,
      parentIsApp: true,
      parentRenderers: 1,
    });
  });

  it('无 renderer 的僵尸父进程与已死父进程也能正确投影给 judgeHolder', () => {
    const zombie = parseDarwinPortHolderDetails(
      '  700  600 /Applications/CyberSlots.app/Contents/Resources/relay-server/relay.js',
      '  600    1 /Applications/CyberSlots.app/Contents/MacOS/CyberSlots\n  700  600 /Applications/CyberSlots.app/Contents/Resources/relay-server/relay.js',
      700,
      '/Applications/CyberSlots.app/Contents/MacOS/CyberSlots',
    )!;
    expect(judgeHolder(zombie)).toBe('zombie');

    const orphan = parseDarwinPortHolderDetails(
      '  701  999 /Applications/CyberSlots.app/Contents/Resources/relay-server/relay.js',
      '  701  999 /Applications/CyberSlots.app/Contents/Resources/relay-server/relay.js',
      701,
      '',
    )!;
    expect(judgeHolder(orphan)).toBe('orphan');

    const unverified = parseDarwinPortHolderDetails(
      '  702  999 /Applications/OtherApp/relay-server/relay.js',
      '  702  999 /Applications/OtherApp/relay-server/relay.js',
      702,
      '',
      false,
    )!;
    expect(judgeHolder(unverified)).toBe('foreign');
  });

  it('verifyDarwinRelayEnv 要求 ELECTRON_RUN_AS_NODE=1 + 目标 RELAY_PORT + RELAY_PARENT_PID', () => {
    expect(
      verifyDarwinRelayEnv(
        '/Applications/CyberSlots.app/... relay.js ELECTRON_RUN_AS_NODE=1 RELAY_PORT=9190 RELAY_PARENT_PID=420',
        9190,
      ),
    ).toBe(true);
    expect(verifyDarwinRelayEnv('RELAY_PORT=9190 RELAY_PARENT_PID=420', 9190)).toBe(false);
    expect(verifyDarwinRelayEnv('ELECTRON_RUN_AS_NODE=1 RELAY_PORT=9999 RELAY_PARENT_PID=420', 9190)).toBe(false);
    expect(verifyDarwinRelayEnv('', 9190)).toBe(false);
  });

  it('killPosixTargets 在 tree ps 失败或 SIGKILL 后仍存活时报错（拒绝假绿）', async () => {
    await expect(
      killPosixTargets(600, true, {
        listProcessPairs: async () => {
          throw new Error('ps unavailable');
        },
      }),
    ).rejects.toThrow(/ps unavailable/);

    await expect(
      killPosixTargets(600, true, {
        listProcessPairs: async () => '',
      }),
    ).rejects.toThrow(/no processes/);

    const alive = new Set([600, 700]);
    const sent: Array<{ pid: number; sig: string }> = [];
    await expect(
      killPosixTargets(600, true, {
        listProcessPairs: async () => '  600    1\n  700  600\n',
        readIdentity: async (p) => `ps:id-${p}`,
        killSignal: (p, sig) => {
          sent.push({ pid: p, sig });
          if (p === 700 && sig === 'SIGKILL') alive.delete(700);
        },
        isAlive: (p) => alive.has(p),
        delay: async () => {},
      }),
    ).rejects.toThrow(/survived SIGKILL.*600/);
    expect(sent).toContainEqual({ pid: 700, sig: 'SIGTERM' });
    expect(sent).toContainEqual({ pid: 700, sig: 'SIGKILL' });
  });

  it('killPosixTargets 在锚定身份不匹配或升级前身份不可读时禁止 SIGKILL 且抛错', async () => {
    const sentMismatch: Array<{ pid: number; sig: string }> = [];
    await expect(
      killPosixTargets(600, false, {
        expectedIdentity: 'ps:old-600',
        readIdentity: async () => 'ps:new-600',
        killSignal: (pid, sig) => sentMismatch.push({ pid, sig }),
        isAlive: () => true,
        delay: async () => {},
      }),
    ).rejects.toThrow(/identity mismatch/);
    expect(sentMismatch).toEqual([]);

    let reads = 0;
    const sentUnverified: Array<{ pid: number; sig: string }> = [];
    await expect(
      killPosixTargets(601, false, {
        expectedIdentity: 'ps:id-601',
        readIdentity: async () => {
          reads += 1;
          return reads === 1 ? 'ps:id-601' : undefined;
        },
        killSignal: (pid, sig) => sentUnverified.push({ pid, sig }),
        isAlive: () => true,
        delay: async () => {},
      }),
    ).rejects.toThrow(/could not verify identity/);
    expect(sentUnverified).toEqual([{ pid: 601, sig: 'SIGTERM' }]);
  });
});
