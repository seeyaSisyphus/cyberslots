import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  execImpl: null as null | ((cmd: string, args: readonly string[], opts: unknown) => Promise<{ stdout: string; stderr: string }>),
  depLinks: [] as string[],
}));

vi.mock('node:child_process', () => ({
  execFile: (
    cmd: string,
    args: readonly string[],
    optsOrCb: unknown,
    maybeCb?: (err: Error | null, res: { stdout: string; stderr: string }) => void,
  ) => {
    const cb = typeof optsOrCb === 'function' ? (optsOrCb as typeof maybeCb) : maybeCb;
    const opts = typeof optsOrCb === 'function' ? undefined : optsOrCb;
    const run = state.execImpl
      ? state.execImpl(cmd, args, opts)
      : Promise.resolve({ stdout: '', stderr: '' });
    run.then(
      (res) => cb?.(null, res),
      (err) => cb?.(err instanceof Error ? err : new Error(String(err)), { stdout: '', stderr: '' }),
    );
  },
}));

vi.mock('./sharedDeps', () => ({
  listSharedDepLinks: async () => state.depLinks,
}));

import {
  dirtyFilesFor,
  filterDepLinks,
  gitRaw,
  gitRead,
  gitReadExact,
  gitReadRaw,
  porcelainStatus,
} from './gitRunner';

describe('gitRunner', () => {
  beforeEach(() => {
    state.execImpl = null;
    state.depLinks = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('dirtyFilesFor 使用 -z --no-renames 并豁免非 ASCII 未跟踪软链，同时保留含空格/非 ASCII/已跟踪条目', async () => {
    const calls: Array<readonly string[]> = [];
    state.depLinks = ['依赖_软链', 'node_modules'];
    state.execImpl = async (_cmd, args) => {
      calls.push(args);
      return {
        stdout: [
          '?? 依赖_软链',
          '?? node_modules/',
          ' M 依赖_软链',
          ' M 中文 路径 .txt',
          '?? "quoted".txt',
          '',
        ].join('\0'),
        stderr: '',
      };
    };

    const dirty = await dirtyFilesFor('/repo');
    expect(calls).toEqual([['-C', '/repo', 'status', '--porcelain', '-z', '--no-renames']]);
    expect(dirty).toEqual(['依赖_软链', '中文 路径 .txt', '"quoted".txt']);
  });

  it('filterDepLinks 兼容无 NUL 的 CRLF 输出且 porcelainStatus 安全消费 R/C 双段记录', () => {
    expect(filterDepLinks('?? node_modules/\r\n?? real.txt\r\n', ['node_modules'])).toEqual(['real.txt']);
    expect(filterDepLinks('?? 中文目录/\0?? real.txt\0', ['中文目录'])).toEqual(['real.txt']);

    const map = porcelainStatus('R  new name.ts\0old name.ts\0 M trailing.ts \0');
    expect([...map.entries()]).toEqual([
      ['new name.ts', 'R '],
      ['trailing.ts ', ' M'],
    ]);
  });

  it('filterDepLinks 覆盖反斜杠/大小写/引号软链边界：-z 保留字面原貌不误脱引号或误折叠', () => {
    // -z 模式下引号、反斜杠与大小写均为字面量：仅精确匹配才豁免。
    expect(filterDepLinks('?? "node_modules"\0?? real.txt\0', ['node_modules'])).toEqual([
      '"node_modules"',
      'real.txt',
    ]);
    expect(filterDepLinks('?? "node_modules"\0?? real.txt\0', ['"node_modules"'])).toEqual(['real.txt']);
    expect(filterDepLinks('?? Node_Modules/\0?? node_modules/\0?? real.txt\0', ['node_modules'])).toEqual([
      'Node_Modules/',
      'real.txt',
    ]);
    expect(filterDepLinks('?? pkg\\node_modules/\0?? pkg/node_modules/\0', ['pkg/node_modules'])).toEqual([
      'pkg\\node_modules/',
    ]);
    expect(filterDepLinks('?? pkg\\node_modules/\0?? real.txt\0', ['pkg\\node_modules'])).toEqual(['real.txt']);
    // 传统 CRLF 输出按 Git C-escape 引号解码后匹配软链集合（含双反斜杠与非 ASCII 八进制）。
    expect(filterDepLinks('?? "node_modules"\r\n?? "pkg\\\\node_modules/"\r\n?? "\\344\\270\\255/node_modules/"\r\n?? real.txt\r\n', [
      'node_modules',
      'pkg\\node_modules',
      '中/node_modules',
    ])).toEqual(['real.txt']);
    // 已跟踪的引号/反斜杠/大写同名项一律保留为脏。
    expect(filterDepLinks(' M "node_modules"\0 M Node_Modules\0 M pkg\\node_modules\0', [
      '"node_modules"',
      'node_modules',
      'pkg\\node_modules',
    ])).toEqual(['"node_modules"', 'Node_Modules', 'pkg\\node_modules']);
  });

  it('只读 git 入口共享并发上限 6，gitReadRaw 不双层占槽，写路径 gitRaw 不被只读队列阻塞', async () => {
    let activeReads = 0;
    let maxActiveReads = 0;
    const releaseQueue: Array<() => void> = [];
    let writeRanWhileReadsBlocked = false;

    state.execImpl = async (_cmd, args) => {
      if (args.includes('write-op')) {
        writeRanWhileReadsBlocked = true;
        return { stdout: 'ok\n', stderr: '' };
      }
      activeReads += 1;
      maxActiveReads = Math.max(maxActiveReads, activeReads);
      await new Promise<void>((resolve) => {
        releaseQueue.push(resolve);
      });
      activeReads -= 1;
      return { stdout: 'done\n', stderr: '' };
    };

    const readPromises = Array.from({ length: 12 }, (_, i) => {
      if (i % 3 === 0) return gitRead('/repo', ['status', String(i)]);
      if (i % 3 === 1) return gitReadExact('/repo', ['diff', String(i)]);
      return gitReadRaw('/repo', ['rev-parse', String(i)]);
    });

    await vi.waitFor(() => {
      expect(releaseQueue).toHaveLength(6);
    });
    expect(maxActiveReads).toBe(6);

    // 所有 6 个只读槽占满期间，写路径 gitRaw 必须立即执行而不等待只读信号量。
    const writeRes = await gitRaw('/repo', ['write-op']);
    expect(writeRes.code).toBe(0);
    expect(writeRanWhileReadsBlocked).toBe(true);

    let finishedReads = 0;
    for (const p of readPromises) {
      void p.finally(() => {
        finishedReads += 1;
      });
    }
    while (finishedReads < readPromises.length) {
      if (releaseQueue.length > 0) {
        releaseQueue.shift()!();
      } else {
        await new Promise<void>((resolve) => setTimeout(resolve, 2));
      }
    }
    const results = await Promise.all(readPromises);
    expect(results).toHaveLength(12);
    expect(maxActiveReads).toBe(6);
  });
});
