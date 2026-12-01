import { describe, expect, it, vi } from 'vitest';

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { judgeHolder, parseDarwinPortHolderDetails, type PortHolder } from './lanRelayReclaim';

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
  });
});
