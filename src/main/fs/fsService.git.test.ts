/**
 * fsService git porcelain 单测：gitStatusWithIgnored 在真实临时 git 仓库上验证
 * 状态码归一（?? → U）、ignored 目录折叠（!! dir/）与叶子文件逐条、两者互斥
 * 不混流；非 git 目录静默降级（空 status + 空 ignored）。
 * fsService 顶层 import electron（app/dialog）— vitest node 环境无 electron，
 * 经 alias stub 掉（probe-shadow-maint.mjs 同思路），只测 git 纯逻辑。
 */
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => mkdtempSync(join(tmpdir(), 'cs-fsgit-electron-')) },
}));

import { gitStatusWithIgnored, invalidateGitStatusCache, resetGitStatusCacheForTest } from './fsService';
const execAsync = promisify(exec);
let dir: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'cs-fsgit-'));
  writeFileSync(join(dir, '.gitignore'), 'node_modules/\ndist/\n*.log\n');
  writeFileSync(join(dir, 'tracked.txt'), 'base');
  writeFileSync(join(dir, 'untracked.txt'), 'new');
  writeFileSync(join(dir, 'app.log'), 'ignored leaf');
  mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true });
  await execAsync('git init', { cwd: dir });
  await execAsync('git config user.email t@t', { cwd: dir });
  await execAsync('git config user.name t', { cwd: dir });
  await execAsync('git add tracked.txt', { cwd: dir });
  await execAsync('git commit -m init', { cwd: dir });
  writeFileSync(join(dir, 'tracked.txt'), 'modified');
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('gitStatusWithIgnored', () => {
  it('状态与 ignored 分流：M/U 进 status，!! 只进 ignored', async () => {
    const { status, ignored } = await gitStatusWithIgnored(dir);
    expect(status[join(dir, 'tracked.txt')]).toBe('M');
    expect(status[join(dir, 'untracked.txt')]).toBe('U');
    // ignored 目录整条折叠：node_modules/ 一条，不展开到 pkg/index.js。
    expect(ignored).toContain(join(dir, 'node_modules'));
    // ignored 叶子文件逐条。
    expect(ignored).toContain(join(dir, 'app.log'));
    // 互斥：ignored 条目绝不出现在 status 里（!! 与状态码不混流）。
    for (const p of ignored) expect(status[p]).toBeUndefined();
  });

  it('非 git 目录静默降级：空 status + 空 ignored', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'cs-fsnogit-'));
    try {
      const { status, ignored } = await gitStatusWithIgnored(plain);
      expect(Object.keys(status)).toHaveLength(0);
      expect(ignored).toHaveLength(0);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it('嵌套仓库：外层无 git、隔层子目录是仓库，状态与 ignored 照常识别', async () => {
    const outer = mkdtempSync(join(tmpdir(), 'cs-fsnest-'));
    try {
      // 隔一层（outer/grp/proj）验证向下发现不止直接子目录。
      const inner = join(outer, 'grp', 'proj');
      mkdirSync(join(inner, 'auths'), { recursive: true });
      writeFileSync(join(inner, '.gitignore'), 'auths/\n');
      writeFileSync(join(inner, 'auths', 'a.json'), '{}');
      writeFileSync(join(inner, 'tracked.txt'), 'base');
      await execAsync('git init', { cwd: inner });
      await execAsync('git config user.email t@t', { cwd: inner });
      await execAsync('git config user.name t', { cwd: inner });
      await execAsync('git add tracked.txt', { cwd: inner });
      await execAsync('git commit -m init', { cwd: inner });
      writeFileSync(join(inner, 'tracked.txt'), 'modified');

      const { status, ignored } = await gitStatusWithIgnored(outer);
      expect(status[join(inner, 'tracked.txt')]).toBe('M');
      expect(status[join(inner, '.gitignore')]).toBe('U');
      // ignored 目录折叠条目按嵌套仓库目录解析为绝对路径。
      expect(ignored).toContain(join(inner, 'auths'));
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  });

  it('嵌套仓库：根本身是仓库时，父级 ?? sub/ 的 U 徽标被抑制、内部状态照常', async () => {
    const outer = mkdtempSync(join(tmpdir(), 'cs-fsnest2-'));
    try {
      writeFileSync(join(outer, 'root.txt'), 'base');
      await execAsync('git init', { cwd: outer });
      await execAsync('git config user.email t@t', { cwd: outer });
      await execAsync('git config user.name t', { cwd: outer });
      await execAsync('git add root.txt', { cwd: outer });
      await execAsync('git commit -m init', { cwd: outer });
      const inner = join(outer, 'sub');
      mkdirSync(inner);
      writeFileSync(join(inner, 'inner.txt'), 'x');
      await execAsync('git init', { cwd: inner });

      const { status } = await gitStatusWithIgnored(outer);
      // 父仓库把嵌套仓库整目录报成 ?? sub/ —— 与嵌套仓库自身状态双重语义，删掉。
      expect(status[join(outer, 'sub')]).toBeUndefined();
      // 嵌套仓库内部的未跟踪文件照常上报（键为嵌套内的绝对路径）。
      expect(status[join(inner, 'inner.txt')]).toBe('U');
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  });

  it('并发调用共享单飞与短 TTL 缓存，invalidate 后无需 fresh 也会重扫', async () => {
    resetGitStatusCacheForTest();
    const [a, b] = await Promise.all([gitStatusWithIgnored(dir), gitStatusWithIgnored(dir)]);
    expect(a).toEqual(b);
    const cached = await gitStatusWithIgnored(dir);
    expect(cached).toEqual(a);
    const extraFile = join(dir, 'cache-inval-check.txt');
    writeFileSync(extraFile, 'new');
    try {
      invalidateGitStatusCache(dir);
      const refreshed = await gitStatusWithIgnored(dir);
      expect(refreshed.status[extraFile]).toBe('U');
    } finally {
      rmSync(extraFile, { force: true });
      invalidateGitStatusCache(dir);
    }
  });

  it('重命名与尾随空格/非 ASCII 文件名在 -z --no-renames 下准确保留原路径不串键', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'cs-fsrename-'));
    try {
      await execAsync('git init', { cwd: repo });
      await execAsync('git config user.email t@t', { cwd: repo });
      await execAsync('git config user.name t', { cwd: repo });
      writeFileSync(join(repo, 'old.txt'), 'same content\n');
      await execAsync('git add old.txt', { cwd: repo });
      await execAsync('git commit -m init', { cwd: repo });
      await execAsync('git mv old.txt "中文新名.txt"', { cwd: repo });
      const spaced = 'trailing space ';
      writeFileSync(join(repo, spaced), 'x');

      resetGitStatusCacheForTest();
      const { status, ignored } = await gitStatusWithIgnored(repo);
      // --no-renames 下 git mv 拆为 D old.txt + A 中文新名.txt，且无 R/C origPath 污染。
      expect(status[join(repo, 'old.txt')]).toBe('D');
      expect(status[join(repo, '中文新名.txt')]).toBe('A');
      expect(status[join(repo, spaced)]).toBe('U');
      expect(ignored).toHaveLength(0);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      invalidateGitStatusCache(repo);
    }
  });
});
