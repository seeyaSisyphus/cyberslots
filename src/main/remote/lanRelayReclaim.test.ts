import { describe, expect, it, vi } from 'vitest';

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { judgeHolder, type PortHolder } from './lanRelayReclaim';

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
