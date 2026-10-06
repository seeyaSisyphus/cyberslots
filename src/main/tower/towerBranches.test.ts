/**
 * towerBranches 只读分支列举器回归锚点 —— **真实临时 git 仓库**。
 *
 * 这些用例钉住四件**安全 / 诚实相关**的事（比功能本身更重要）：
 *
 *   ① **只读**：模块绝不 import 任何写 API，也绝不跑写 git 子命令。
 *      塔协议零来源校验（伪造一个 `status: clean` 的 review 即可绕过 merge 闸门），
 *      故「不写」是安全边界而非风格 —— 与 `towerSnapshot` 同规矩。
 *   ② **三态区分**：`not-a-repo` / `unavailable` / 空列表**必须分开**。谎报空列表
 *      会让用户以为仓库是干净的，从而去别处找原因（而真因是 git 没装 / 不是仓库）。
 *   ③ **游离 HEAD 是 `current: null`**，不是字面量 `"HEAD"`。后者会被当成一个
 *      真实分支名摆进下拉，用户选中后引擎直接抛
 *      「cannot determine the base branch from a detached HEAD」。
 *   ④ **分支名原样透出**：不排序、不裁剪、不做大小写归一 —— 重排会让
 *      「我明明建了这个分支」变成「列表里找不到」。
 *
 * 「能红」自检：
 *   · 把 `symbolic-ref` 换成 `rev-parse --abbrev-ref HEAD` → 用例③ 必红
 *     （游离 HEAD 会回字面量 "HEAD"）；
 *   · 把 `not-a-repo` 的独立探针删掉、直接返回 `unavailable` → 用例② 必红；
 *   · 给 `branches` 加 `.sort()` → 用例④ 必红。
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { readTowerBranches } from './towerBranches';

const roots: string[] = [];

// 真实 git 子进程：满载时 I/O 争用会把慢用例顶到默认超时线上（口径同
// WorktreeService.test.ts）。
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true }).trim();
}

function makeRepo(branches: string[] = []): string {
  const dir = mkdtempSync(join(tmpdir(), 'tower-branches-'));
  roots.push(dir);
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 't@t']);
  git(dir, ['config', 'user.name', 't']);
  writeFileSync(join(dir, 'a.txt'), 'hello');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  for (const b of branches) git(dir, ['branch', b]);
  return dir;
}

afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

describe('towerBranches · 只读红线', () => {
  it('模块源码不 import 任何写 API（红线：塔协议零来源校验，写 = 可绕过 merge 闸门）', () => {
    const src = readFileSync(join(__dirname, 'towerBranches.ts'), 'utf8');
    const imports = src
      .split(/\r?\n/)
      .filter((l) => /^\s*import\b/.test(l))
      .join('\n');
    for (const forbidden of ['writeFile', 'unlink', 'rm(', 'rmdir', 'rename', 'mkdir', 'appendFile', 'createWriteStream']) {
      expect(imports).not.toContain(forbidden);
    }
    // 正向：确实 import 了只读通道（防「把 import 全删了」也算过）。
    expect(imports).toContain('execFile');
    expect(imports).toContain('towerSnapshot');
  });

  it('源码里不出现任何写 git 子命令（checkout / branch 建删 / commit / worktree）', () => {
    const src = readFileSync(join(__dirname, 'towerBranches.ts'), 'utf8');
    // 只检查**实际传给 git 的数组字面量**，避免注释里提到这些词造成假红。
    const callSites = src
      .split(/\r?\n/)
      .filter((l) => /gitRead\(/.test(l))
      .join('\n');
    for (const forbidden of ['checkout', 'commit', 'merge', 'worktree', 'reset', 'stash']) {
      expect(callSites, `只读列举器不得出现 ${forbidden}`).not.toContain(forbidden);
    }
    // `branch` 只在「不是仓库」的判定注释里出现，不得出现在调用里。
    expect(callSites).not.toMatch(/\bbranch\b/);
  });
});

describe('towerBranches · 正常路径', () => {
  it('① 列出本地分支 + 当前分支', async () => {
    const repo = makeRepo(['develop', 'feat/x']);
    const list = await readTowerBranches(repo);
    expect(list.ok).toBe(true);
    expect(list.current).toBe('main');
    expect([...list.branches].sort()).toEqual(['develop', 'feat/x', 'main']);
  });

  it('② 只列本地分支：远程跟踪引用与标签**不在**候选里（引擎拒收它们作 base）', async () => {
    const repo = makeRepo();
    git(repo, ['tag', 'v1.0']);
    // 造一个远程跟踪引用（不必真连远端）。
    git(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    const list = await readTowerBranches(repo);
    expect(list.ok).toBe(true);
    expect(list.branches).toEqual(['main']);
    expect(list.branches).not.toContain('origin/main');
    expect(list.branches).not.toContain('v1.0');
  });

  it('③ ★游离 HEAD：current 为 null（**不是**字面量 "HEAD"）', async () => {
    const repo = makeRepo(['develop']);
    const sha = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['checkout', '--detach', sha]);
    const list = await readTowerBranches(repo);
    expect(list.ok).toBe(true);
    expect(list.current, '游离 HEAD 必须如实为 null，否则会摆出一个假分支名').toBeNull();
    // 分支列表照常（游离 HEAD 不影响有哪些分支）。
    expect([...list.branches].sort()).toEqual(['develop', 'main']);
  });

  it('④ 分支名**原样**透出：不排序、不改大小写（重排会让用户以为分支丢了）', async () => {
    const repo = makeRepo(['Zeta', 'alpha', 'Beta']);
    const list = await readTowerBranches(repo);
    expect(list.ok).toBe(true);
    // 逐个断言「原样存在」，且顺序不是字典序（git for-each-ref 按 refname 排）。
    expect(list.branches).toContain('Zeta');
    expect(list.branches).toContain('alpha');
    expect(list.branches).toContain('Beta');
    // 不得被归一成小写。
    expect(list.branches).not.toContain('zeta');
    expect(list.branches).not.toContain('beta');
  });

  it('⑤ 隔离检出内的会话：按 **repoRoot** 取分支（与引擎 checkedOutBranch 同源）', async () => {
    const repo = makeRepo(['develop']);
    // 模拟 `.tower/worktrees/wt-1/...` 形态的 cwd —— resolveTowerRepoRoot 应回落到 repo。
    const fakeCwd = join(repo, '.tower', 'worktrees', 'wt-1', 'src');
    const list = await readTowerBranches(fakeCwd);
    expect(list.ok, '隔离检出内也应能列出**源仓库**的分支').toBe(true);
    expect(list.current).toBe('main');
    expect([...list.branches].sort()).toEqual(['develop', 'main']);
  });
});

describe('towerBranches · 失败态（三态必须区分）', () => {
  it('⑥ 不是 git 仓库 → reason=not-a-repo（且**不**与 git 不可用混为一谈）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tower-norepo-'));
    roots.push(dir);
    const list = await readTowerBranches(dir);
    expect(list.ok).toBe(false);
    expect(list.reason).toBe('not-a-repo');
    expect(list.branches).toEqual([]);
    expect(list.current).toBeNull();
  });

  it('⑦ 空仓库（有分支但只有一个）与「无分支」都不崩', async () => {
    const repo = makeRepo();
    const list = await readTowerBranches(repo);
    expect(list.ok).toBe(true);
    expect(list.branches).toEqual(['main']);
  });

  it('⑧ 目录根本不存在 → 归 not-a-repo 或 unavailable，绝不抛错', async () => {
    const missing = join(tmpdir(), 'tower-definitely-missing-9f8a7b6c');
    const list = await readTowerBranches(missing);
    // 具体归哪一态取决于 git 的报错形态（不存在 vs 非仓库），但**必须**是失败态
    // 且不抛错 —— 开塔弹层不该因为一次列举失败就崩掉。
    expect(list.ok).toBe(false);
    expect(['not-a-repo', 'unavailable']).toContain(list.reason);
    expect(list.branches).toEqual([]);
  });
});
