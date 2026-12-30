import { readFileSync } from 'node:fs';
import { join } from 'node:path';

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
    return { stdin: { on: () => undefined, end: () => undefined } };
  },
}));

vi.mock('./sharedDeps', () => ({
  listSharedDepLinks: async () => state.depLinks,
}));

import { drainGitTelemetryWindow, resetGitTelemetry } from '../system/gitTelemetry';
import { resetMainActivity, takeActivitySummary } from '../system/mainActivity';
import {
  dirtyFilesFor,
  filterDepLinks,
  git,
  gitExact,
  gitOk,
  gitRaw,
  gitRawWithInput,
  gitRead,
  gitReadExact,
  gitReadRaw,
  porcelainStatus,
} from './gitRunner';

describe('gitRunner', () => {
  beforeEach(() => {
    state.execImpl = null;
    state.depLinks = [];
    resetMainActivity();
  });

  afterEach(() => {
    resetMainActivity();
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
    expect(calls).toEqual([['-C', '/repo', 'status', '--porcelain', '-z', '-unormal', '--no-renames']]);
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

  it('每次叶子 git 执行仅归因一次 "git"（gitReadRaw->gitRaw 与 gitOk->git 不重复计数，且零 electron/logger 依赖）', async () => {
    const src = readFileSync(join(__dirname, 'gitRunner.ts'), 'utf8');
    expect(src).not.toMatch(/from\s+['"]electron['"]/);
    expect(src).not.toMatch(/from\s+['"][^'"]*logger['"]/);

    state.execImpl = async () => ({ stdout: 'ok\n', stderr: '' });
    await git('/repo', ['status']);
    await gitExact('/repo', ['diff']);
    await gitRead('/repo', ['rev-parse', 'HEAD']);
    await gitReadExact('/repo', ['status', '--porcelain', '-z']);
    await gitRaw('/repo', ['merge-tree']);
    await gitReadRaw('/repo', ['rev-parse', '--verify', 'HEAD']);
    await gitOk('/repo', ['rev-parse', '--is-inside-work-tree']);

    const summary = takeActivitySummary();
    expect(summary).toMatchObject({
      total: 7,
      last: 'git',
      top: [{ kind: 'git', count: 7 }],
    });
    expect(summary?.other).toBeUndefined();
  });

  it('正常缺失类 git 退出码 1（空 stderr）不计入 gitTelemetry.errors，真错误与边界反例仍计入', async () => {
    resetGitTelemetry();
    const failWith = (code: number, stderr = '', extra: Record<string, unknown> = {}) => {
      const err = Object.assign(new Error(stderr || `exit ${code}`), { code, stderr, stdout: '', ...extra });
      return Promise.reject(err);
    };

    try {
      // 预期未命中（exit 1 + 空 stderr）
      state.execImpl = () => failWith(1, '');
      await gitReadRaw('/repo', ['config', '--get-all', 'branch.main.remote']);
      await gitReadRaw('/repo', ['--namespace', 'ns', 'rev-parse', '--verify', '-q', 'HEAD']);
      await gitReadRaw('/repo', ['check-ignore', '-q', 'foo.ts']);
      await gitRawWithInput('/repo', ['check-ignore', '--stdin'], 'foo.ts\n');

      // 非预期失败：有 stderr / 非 1 退出码 / 普通子命令 exit 1 / -- 截断 / config 写选项 / 超时
      state.execImpl = () => failWith(1, 'fatal: bad config');
      await gitReadRaw('/repo', ['config', '--get-all', 'branch.main.remote']);
      state.execImpl = () => failWith(128, 'fatal: Needed a single revision');
      await gitReadRaw('/repo', ['rev-parse', '--verify', 'HEAD']);
      state.execImpl = () => failWith(1, '');
      await gitReadRaw('/repo', ['status', '--porcelain']);
      await gitReadRaw('/repo', ['rev-parse', '--', '--verify']);
      await gitReadRaw('/repo', ['config', '--unset', 'k', '--get']);
      state.execImpl = () => failWith(1, '', { killed: true, signal: 'SIGTERM' });
      await gitReadRaw('/repo', ['config', '--get', 'a.b']);

      const telemetry = drainGitTelemetryWindow();
      expect(telemetry).not.toBeNull();
      expect(telemetry?.bySource.gitRunner.calls).toBe(10);
      expect(telemetry?.bySource.gitRunner.errors).toBe(6);
    } finally {
      resetGitTelemetry();
    }
  });
});
