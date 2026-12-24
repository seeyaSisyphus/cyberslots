import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

const fsMockState = vi.hoisted(() => ({
  treatAsMissing: false,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      if (fsMockState.treatAsMissing) {
        const err = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        throw err;
      }
      return actual.lstat(...args);
    },
  };
});

vi.mock('../log/logger', () => ({
  log: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

import { DEFAULT_PATHSPEC_MAX_CHARS, DEFAULT_PATHSPEC_MAX_PATHS } from '../util/gitPathspec';
import { SkippedPathsStore, stageShadowChanges, type ShadowStageHost } from './shadowGitStaging';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createFakeHost(overrides: Partial<ShadowStageHost> = {}): ShadowStageHost {
  return {
    maxFileBytes: () => 10 * 1024 * 1024,
    normalizeRel: (raw) => raw.replace(/\\/g, '/').replace(/^\.\//, ''),
    isValidRel: (clean) => clean.length > 0 && !clean.startsWith('../'),
    isWinFlavor: () => false,
    hasSafeParentChain: () => true,
    git: async () => ({ code: 0, stdout: '', stderr: '', timedOut: false }),
    gitWithInput: async () => ({ code: 0, stdout: '', stderr: '', timedOut: false }),
    runAddWithLockRecovery: async () => ({
      code: 0,
      stdout: '',
      stderr: '',
      timedOut: false,
      lockBlocked: false,
      failureRecorded: false,
    }),
    clearSnapshotFailure: vi.fn(),
    recordAddFailure: vi.fn(),
    skippedPaths: new SkippedPathsStore(),
    ...overrides,
  };
}

describe('shadowGitStaging', () => {
  it('legacy git add 回落严格遵守字符预算，超长单路径显式失败记录且绝不进入 argv', async () => {
    const root = makeTempDir('cs-shadow-chunk-');
    const gitdir = makeTempDir('cs-shadow-git-');
    const paths = Array.from({ length: 10 }, (_, i) => `${'a'.repeat(1800)}-${i}.txt`);

    const addCalls: string[][] = [];
    const host = createFakeHost({
      runAddWithLockRecovery: async (_g, _r, args) => {
        addCalls.push([...args]);
        if (args.includes('--pathspec-from-file=-')) {
          return {
            code: 129,
            stdout: '',
            stderr: 'error: unknown option `pathspec-from-file`',
            timedOut: false,
            lockBlocked: false,
            failureRecorded: false,
          };
        }
        return { code: 0, stdout: '', stderr: '', timedOut: false, lockBlocked: false, failureRecorded: false };
      },
    });

    const res = await (async () => {
      fsMockState.treatAsMissing = true;
      try {
        return await stageShadowChanges(host, gitdir, root, paths);
      } finally {
        fsMockState.treatAsMissing = false;
      }
    })();
    expect(res.code).toBe(0);
    // 主路径保持 --pathspec-from-file=- --pathspec-file-nul
    expect(addCalls[0]).toEqual(['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul']);
    // 10 * 1809 chars > 12000 budget，逐批断言数量闸与含前缀字符预算（+3 余量）。
    const fallbackCalls = addCalls.slice(1);
    expect(fallbackCalls.length).toBeGreaterThanOrEqual(2);
    for (const call of fallbackCalls) {
      expect(call.slice(0, 3)).toEqual(['add', '-A', '--']);
      const chunk = call.slice(3);
      expect(chunk.length).toBeLessThanOrEqual(DEFAULT_PATHSPEC_MAX_PATHS);
      const totalChars = call.reduce((sum, arg) => sum + arg.length + 3, 0);
      expect(totalChars).toBeLessThanOrEqual(DEFAULT_PATHSPEC_MAX_CHARS);
    }
    expect(fallbackCalls.flatMap((c) => c.slice(3))).toEqual(paths);

    // 单路径超 4096 chars：正常路径分片照常暂存，超长路径显式失败记录且绝不进入 add/status argv。
    const longPath = `${'x'.repeat(4200)}.txt`;
    const longPaths = [longPath, 'short-a.txt', 'short-b.txt'];
    const longCalls: string[][] = [];
    const statusCalls: string[][] = [];
    const recordAddFailure = vi.fn();
    const longHost = createFakeHost({
      recordAddFailure,
      git: async (_g, _r, args) => {
        statusCalls.push([...args]);
        return { code: 0, stdout: '', stderr: '', timedOut: false };
      },
      runAddWithLockRecovery: async (_g, _r, args) => {
        longCalls.push([...args]);
        if (args.includes('--pathspec-from-file=-')) {
          return {
            code: 129,
            stdout: '',
            stderr: 'usage: git add [<options>]',
            timedOut: false,
            lockBlocked: false,
            failureRecorded: false,
          };
        }
        return { code: 0, stdout: '', stderr: '', timedOut: false, lockBlocked: false, failureRecorded: false };
      },
    });
    fsMockState.treatAsMissing = true;
    const longRes = await stageShadowChanges(longHost, gitdir, root, longPaths).finally(() => {
      fsMockState.treatAsMissing = false;
    });
    expect(longRes.code).toBe(1);
    expect(longRes.stderr).toContain('pathspec exceeds argv limit');
    expect(longRes.stderr).toContain('1 oversized path(s)');
    expect(longCalls.slice(1)).toEqual([['add', '-A', '--', 'short-a.txt', 'short-b.txt']]);
    expect(longCalls.flat().includes(longPath)).toBe(false);
    expect(statusCalls).toHaveLength(0);
    expect(recordAddFailure).toHaveBeenCalledTimes(1);
    expect(recordAddFailure).toHaveBeenCalledWith(root, {
      scoped: true,
      lockBlocked: false,
      stderr: expect.stringContaining('pathspec exceeds argv limit'),
    });

    // 若正常分片本身失败，随后的 scoped status 重探也不得把超长路径传入 argv。
    const chunkFailStatusCalls: string[][] = [];
    const chunkFailHost = createFakeHost({
      git: async (_g, _r, args) => {
        chunkFailStatusCalls.push([...args]);
        return { code: 0, stdout: ' M short-a.txt\0', stderr: '', timedOut: false };
      },
      runAddWithLockRecovery: async (_g, _r, args) => {
        if (args.includes('--pathspec-from-file=-')) {
          return {
            code: 129,
            stdout: '',
            stderr: 'usage: git add [<options>]',
            timedOut: false,
            lockBlocked: false,
            failureRecorded: false,
          };
        }
        return {
          code: 128,
          stdout: '',
          stderr: 'add failed on valid chunk',
          timedOut: false,
          lockBlocked: false,
          failureRecorded: false,
        };
      },
    });
    fsMockState.treatAsMissing = true;
    const chunkFailRes = await stageShadowChanges(chunkFailHost, gitdir, root, [longPath, 'short-a.txt']).finally(() => {
      fsMockState.treatAsMissing = false;
    });
    expect(chunkFailRes.code).toBe(128);
    expect(chunkFailStatusCalls).toHaveLength(1);
    expect(chunkFailStatusCalls[0]![chunkFailStatusCalls[0]!.length - 1]).toBe('short-a.txt');
    expect(chunkFailStatusCalls.flat().includes(longPath)).toBe(false);
  });

  it('scoped 失败重探 status 携带 --no-renames 并严格保留 !! ignored 语义（不误跳过 R/C 与畸形输出）', async () => {
    const root = makeTempDir('cs-shadow-status-');
    const gitdir = makeTempDir('cs-shadow-status-git-');
    writeFileSync(join(root, 'ign.log'), 'ignored');
    writeFileSync(join(root, 'renamed.txt'), 'renamed');
    writeFileSync(join(root, 'malformed.txt'), 'bad');
    writeFileSync(join(root, 'empty.txt'), 'gone');

    const statusCalls: string[][] = [];
    const addAttempts: string[][] = [];
    let firstAdd = true;
    const host = createFakeHost({
      runAddWithLockRecovery: async (_g, _r, _args, _scoped, stdinInput) => {
        const list = (stdinInput ?? '').split('\0').filter(Boolean);
        addAttempts.push(list);
        if (firstAdd) {
          firstAdd = false;
          return {
            code: 128,
            stdout: '',
            stderr: 'The following paths are ignored by one of your .gitignore files',
            timedOut: false,
            lockBlocked: false,
            failureRecorded: false,
          };
        }
        return { code: 0, stdout: '', stderr: '', timedOut: false, lockBlocked: false, failureRecorded: false };
      },
      git: async (_g, _r, args) => {
        statusCalls.push([...args]);
        const target = args[args.length - 1]!;
        if (target === 'ign.log') return { code: 0, stdout: '!! ign.log\0', stderr: '', timedOut: false };
        if (target === 'empty.txt') return { code: 0, stdout: '', stderr: '', timedOut: false };
        if (target === 'renamed.txt') return { code: 0, stdout: 'R  renamed.txt\0old.txt\0', stderr: '', timedOut: false };
        return { code: 0, stdout: 'bad\0', stderr: '', timedOut: false };
      },
    });

    const res = await stageShadowChanges(host, gitdir, root, ['ign.log', 'empty.txt', 'renamed.txt', 'malformed.txt']);
    expect(res.code).toBe(0);
    expect(statusCalls).toHaveLength(4);
    for (const args of statusCalls) {
      expect(args).toContain('--no-renames');
      expect(args).toContain('--porcelain=v1');
      expect(args).toContain('-z');
    }
    // 只有 ign.log（!!）与 empty.txt（空输出）被跳过；R 记录与畸形输出均保留进入重试。
    expect(addAttempts[1]).toEqual(['renamed.txt', 'malformed.txt']);
  });
});
