import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  isolate: vi.fn(async () => ({ status: 'skipped' as const, reason: 'test-env' as const })),
}));

vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));
vi.mock('../killTree', () => ({ killEngineTree: vi.fn(), awaitEngineTreeExit: vi.fn(async () => undefined) }));
vi.mock('../../platform/linuxChildIsolation', () => ({
  isolateLinuxChildProcess: mocks.isolate,
}));

import { spawnAcpProcess } from './acpProcess';

function fakeChild(pid: number) {
  const child = new EventEmitter() as EventEmitter & {
    pid: number;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    killed: boolean;
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
  };
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.killed = false;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  return child;
}

describe('spawnAcpProcess', () => {
  beforeEach(() => {
    mocks.spawn.mockReset();
    mocks.isolate.mockClear();
  });

  it('derives isolation tag from logScope and falls back to acp', async () => {
    mocks.spawn.mockReturnValueOnce(fakeChild(7101));
    const p1 = spawnAcpProcess({ command: 'agy', args: ['--acp'], cwd: '.', logScope: 'engine.antigravity' });
    expect(mocks.isolate).toHaveBeenCalledWith({ pid: 7101, kind: 'engine-session', tag: 'antigravity' });
    await p1.dispose();

    mocks.isolate.mockClear();
    mocks.spawn.mockReturnValueOnce(fakeChild(7102));
    const p2 = spawnAcpProcess({ command: 'acp', args: [], cwd: '.' });
    expect(mocks.isolate).toHaveBeenCalledWith({ pid: 7102, kind: 'engine-session', tag: 'acp' });
    await p2.dispose();
  });
});
