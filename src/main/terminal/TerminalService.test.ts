/**
 * TerminalService 接线测试：确认真 PTY 会话逻辑没有被 shell 策略抽取改坏。
 *
 * `@lydell/node-pty` 与 logger 全部 mock：本文件只验证 TerminalService 把
 * `shellProfile` 的 command / args 原样交给 `pty.spawn`，并保持 cwd 兜底、
 * owner 幂等补登、replay 回放、输出旁路、退出清理与 dispose kill 的既有行为。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { WebContents } from 'electron';
import type { IPty } from '@lydell/node-pty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ptyMock = vi.hoisted(() => ({
  spawn: vi.fn(),
  isolate: vi.fn(async () => ({ status: 'skipped' as const, reason: 'test-env' as const })),
}));
vi.mock('@lydell/node-pty', () => ({ spawn: ptyMock.spawn }));
vi.mock('../platform/linuxChildIsolation', () => ({
  isolateLinuxChildProcess: ptyMock.isolate,
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { IPC } from '@shared/ipc';

import { resolveShellProfile } from '../platform/shellProfile';
import { TerminalService } from './TerminalService';

interface FakePty {
  proc: IPty;
  emitData: (data: string) => void;
  emitExit: (exitCode: number) => void;
}

function makePty(): FakePty {
  let data: ((chunk: string) => void) | undefined;
  let exit: ((event: { exitCode: number }) => void) | undefined;
  const proc = {
    pid: 5511,
    onData: (cb: (chunk: string) => void) => {
      data = cb;
      return { dispose: () => undefined };
    },
    onExit: (cb: (event: { exitCode: number }) => void) => {
      exit = cb;
      return { dispose: () => undefined };
    },
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
  } as unknown as IPty;
  return {
    proc,
    emitData: (chunk) => data?.(chunk),
    emitExit: (code) => exit?.({ exitCode: code }),
  };
}

function queuePty(): FakePty {
  const fake = makePty();
  ptyMock.spawn.mockReturnValueOnce(fake.proc);
  return fake;
}

function fakeTarget(): { target: WebContents; send: ReturnType<typeof vi.fn> } {
  const send = vi.fn();
  return { target: { isDestroyed: () => false, send } as unknown as WebContents, send };
}

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'cs-terminal-'));
  ptyMock.spawn.mockReset();
  ptyMock.spawn.mockImplementation(() => makePty().proc);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe('TerminalService shell 接线', () => {
  it('把 shellProfile 的 command/args 原样交给 pty.spawn，并保留 PTY 选项', () => {
    queuePty();
    const service = new TerminalService();

    service.create('t1', tmp, 'owner-1');

    const expected = resolveShellProfile();
    expect(ptyMock.spawn).toHaveBeenCalledTimes(1);
    const [command, args, options] = ptyMock.spawn.mock.calls[0] as [
      string,
      string[],
      { name: string; cols: number; rows: number; cwd: string; env: NodeJS.ProcessEnv },
    ];
    expect(command).toBe(expected.command);
    expect(args).toEqual(expected.args);
    expect(options).toMatchObject({
      name: 'xterm-256color',
      cols: 80,
      rows: 24,
      cwd: tmp,
    });
    expect(options.env).toBe(process.env);
  });

  it.skipIf(process.platform === 'win32')('POSIX 下存在的 $SHELL 被实际采用（args 为空数组）', () => {
    const shellPath = join(tmp, 'custom-shell');
    writeFileSync(shellPath, '');
    const saved = process.env.SHELL;
    process.env.SHELL = shellPath;
    try {
      queuePty();
      new TerminalService().create('t-shell', tmp);
      const [command, args] = ptyMock.spawn.mock.calls[0] as [string, string[]];
      expect(command).toBe(shellPath);
      expect(args).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env.SHELL;
      else process.env.SHELL = saved;
    }
  });

  it('同 cwd 幂等命中：只补登缺失 owner、不覆盖已有 owner、返回 replay 且不重建 PTY', () => {
    const fake = queuePty();
    const service = new TerminalService();

    expect(service.create('t2', tmp, 'owner-a')).toBe('');
    fake.emitData('hello');
    expect(service.create('t2', tmp, 'owner-b')).toBe('hello');

    expect(ptyMock.spawn).toHaveBeenCalledTimes(1);
    expect(service.ownerOf('t2')).toBe('owner-a');
    expect(service.listByOwner('owner-a')).toEqual([{ id: 't2', cwd: tmp }]);
    expect(service.listByOwner('owner-b')).toEqual([]);
  });

  it('cwd 变化重建：先 kill 旧 PTY，再按新 cwd 重新 spawn', () => {
    const first = queuePty();
    const second = queuePty();
    const service = new TerminalService();

    service.create('t3', tmp);
    const next = join(tmp, 'next');
    mkdirSync(next);
    service.create('t3', next);

    expect(first.proc.kill).toHaveBeenCalledTimes(1);
    expect(ptyMock.spawn).toHaveBeenCalledTimes(2);
    expect(ptyMock.spawn.mock.calls[1]![2]).toMatchObject({ cwd: next });
    expect(second.proc.kill).not.toHaveBeenCalled();
  });

  it('不存在的 cwd 回落到 USERPROFILE / 进程 cwd（原兜底不变）', () => {
    const saved = process.env.USERPROFILE;
    process.env.USERPROFILE = tmp;
    try {
      queuePty();
      new TerminalService().create('t4', join(tmp, 'missing'));
      expect(ptyMock.spawn.mock.calls[0]![2]).toMatchObject({ cwd: tmp });
    } finally {
      if (saved === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = saved;
    }
  });

  it('输出同时进 replay、IPC target 与 remote tap', () => {
    const fake = queuePty();
    const { target, send } = fakeTarget();
    const tap = vi.fn();
    const service = new TerminalService();
    service.attach(target);
    service.setRemoteTap(tap);

    service.create('t5', tmp);
    fake.emitData('\u001b[32mok\u001b[0m');

    expect(service.replayOf('t5')).toBe('\u001b[32mok\u001b[0m');
    expect(send).toHaveBeenCalledWith(IPC.terminalData, { id: 't5', data: '\u001b[32mok\u001b[0m' });
    expect(tap).toHaveBeenCalledWith('t5', '\u001b[32mok\u001b[0m');
  });

  it('PTY 退出：广播 shell exited 摘要、live has/replayOf 清零，同 cwd 重建接续保留历史与退出摘要', () => {
    const first = queuePty();
    const second = queuePty();
    const { target, send } = fakeTarget();
    const service = new TerminalService();
    service.attach(target);
    service.create('t6', tmp);
    first.emitData('before-exit\r\n');

    first.emitExit(7);

    expect(service.has('t6')).toBe(false);
    expect(service.replayOf('t6')).toBeUndefined();
    const last = send.mock.calls.at(-1) as [string, { id: string; data: string }];
    expect(last[0]).toBe(IPC.terminalData);
    expect(last[1].id).toBe('t6');
    expect(last[1].data).toContain('[shell exited: 7]');

    // 重挂载同 cwd：接续历史与 [shell exited: 7] 摘要并播种给新 PTY
    const restored = service.create('t6', tmp);
    expect(restored).toContain('before-exit');
    expect(restored).toContain('[shell exited: 7]');
    expect(service.replayOf('t6')).toBe(restored);
    expect(ptyMock.spawn).toHaveBeenCalledTimes(2);

    // spawn 抛错时不得提前清掉 exitedReplays，后续重试仍能恢复退出前历史
    const third = queuePty();
    service.create('t6b', tmp);
    third.emitData('before-spawn-fail\r\n');
    third.emitExit(3);
    ptyMock.spawn.mockImplementationOnce(() => {
      throw new Error('EAGAIN temporary');
    });
    expect(() => service.create('t6b', tmp)).toThrow('EAGAIN temporary');
    queuePty();
    const afterRetry = service.create('t6b', tmp);
    expect(afterRetry).toContain('before-spawn-fail');
    expect(afterRetry).toContain('[shell exited: 3]');

    // 显式 dispose / disposeWhere 彻底清理 exitedReplays，避免泄到新建会话
    second.emitExit(0);
    expect(service.disposeWhere((id) => id === 't6')).toEqual(['t6']);
    expect(service.create('t6', tmp)).toBe('');
  });

  it('dispose 会 kill PTY 并移除会话；重复 dispose 无副作用', () => {
    ptyMock.isolate.mockClear();
    const fake = queuePty();
    const service = new TerminalService();
    service.create('t7', tmp);
    expect(ptyMock.isolate).toHaveBeenCalledWith({
      pid: 5511,
      kind: 'terminal',
      tag: 'terminal',
    });

    service.dispose('t7');
    service.dispose('t7');

    expect(fake.proc.kill).toHaveBeenCalledTimes(1);
    expect(service.has('t7')).toBe(false);
  });
});
