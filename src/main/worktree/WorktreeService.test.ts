/**
 * WorktreeService 单测 —— 真实临时 git 仓库跑创建/恢复/预检/清理全链路。
 * electron（userData 落点）/ logger / trustService（信任继承）/ fsService
 * （嵌套仓库探测）mock；git 本机真实执行（与真实 git 子进程同款口径）。
 */

import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdir, rm, rename, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { beforeAll, describe, expect, it, vi } from 'vitest';

const userDataRoot = mkdtempSync(join(tmpdir(), 'cyberslots-worktree-test-'));

vi.mock('electron', () => ({
  app: { getPath: () => userDataRoot },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../i18n', () => ({ L: (zh: string) => zh }));
const inheritTrusted = vi.fn<(engine: string, targets: string[]) => Promise<void>>(async () => undefined);
vi.mock('../trust/trustService', () => ({
  trustService: { inheritTrusted: (engine: string, targets: string[]) => inheritTrusted(engine, targets) },
}));
vi.mock('../fs/fsService', () => ({ findNestedRepos: async () => [] }));

import { baseBranchName, mapRootToWorktree, sharesWorktree, uniqueWorktreeEntries, WorktreeError, worktreeService } from './WorktreeService';
import { linkSharedDeps } from './sharedDeps';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true }).trim();
}

/** 建一个带一次提交的临时仓库；返回仓库根。 */
async function makeRepo(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'cyberslots-wt-repo-'));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 't@t']);
  git(dir, ['config', 'user.name', 't']);
  writeFileSync(join(dir, 'a.txt'), 'hello');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

function branchExists(repo: string, branch: string): boolean {
  try {
    git(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

beforeAll(() => {
  // 环境缺 git 时整组失败信息更可读。
  expect(() => execFileSync('git', ['--version'])).not.toThrow();
});

describe('baseBranchName', () => {
  it('格式 cs/MMDD-xxxx（小写字母数字 4 位）', () => {
    const name = baseBranchName(new Date(2026, 8, 6), Buffer.from([0xab, 0xcd, 0xef, 0x12]));
    expect(name).toMatch(/^cs\/0906-[a-z0-9]{4}$/);
  });
});

describe('mapRootToWorktree / sharesWorktree', () => {
  const wt = {
    branch: 'cs/0906-ab12',
    entries: [
      { sourceRepo: 'D:/proj', repoRoot: 'D:/proj', branch: 'cs/0906-ab12', path: 'D:/wt/cs-0906-ab12', managed: true, baseCommit: 'x' },
      { sourceRepo: 'D:/mono/packages/web', repoRoot: 'D:/mono', branch: 'cs/0906-ab12', path: 'D:/wt/mono', managed: true, baseCommit: 'x', relCwd: 'packages/web' },
    ],
  };

  it('根目录映射为检出根；子目录映射为检出内同相对位置', () => {
    expect(mapRootToWorktree(wt, 'D:/proj')).toBe('D:/wt/cs-0906-ab12');
    expect(mapRootToWorktree(wt, 'D:/mono/packages/web')).toBe(join('D:/wt/mono', 'packages', 'web'));
  });

  it('未命中目录原样返回；sharesWorktree 按路径判重', () => {
    expect(mapRootToWorktree(wt, 'D:/other')).toBe('D:/other');
    expect(sharesWorktree(wt, { branch: 'b', entries: [{ ...wt.entries[0]! }] })).toBe(true);
    expect(sharesWorktree(wt, undefined)).toBe(false);
  });

  it('uniqueWorktreeEntries：Windows 形态大小写/分隔符/尾分隔符去重；POSIX 大小写保留', () => {
    const base = { sourceRepo: 'D:/proj', repoRoot: 'D:/proj', branch: 'b', managed: true, baseCommit: 'x' };
    const winEntries = {
      branch: 'b',
      entries: [
        { ...base, path: 'C:\\Work\\wt' },
        { ...base, path: 'c:/work/wt/' },
      ],
    };
    expect(uniqueWorktreeEntries(winEntries)).toHaveLength(1);
    if (process.platform !== 'win32') {
      const posixEntries = {
        branch: 'b',
        entries: [
          { ...base, path: '/tmp/Work/wt' },
          { ...base, path: '/tmp/work/wt' },
        ],
      };
      expect(uniqueWorktreeEntries(posixEntries)).toHaveLength(2);
    }
  });
});

describe('inspect（开关可用性预查）', () => {
  it('git 目录可用；非 git 点名；混合 = 部分隔离可用', async () => {
    const repo = await makeRepo();
    const plain = mkdtempSync(join(tmpdir(), 'cyberslots-wt-plain-'));
    expect((await worktreeService.inspect([repo])).available).toBe(true);
    // v2 混合模式：至少一个 git 目录即可用（非 git 直通源路径）
    const mixed = await worktreeService.inspect([repo, plain]);
    expect(mixed.available).toBe(true);
    expect(mixed.nonGitFolders).toHaveLength(1);
    expect((await worktreeService.inspect([plain])).available).toBe(false);
    expect((await worktreeService.inspect([])).available).toBe(false);
  });
});

describe('create（隔离检出创建）', () => {
  it('单目录项目：entries 事实集正确 + 检出/分支真实存在 + 信任继承', async () => {
    const repo = await makeRepo();
    const head = git(repo, ['rev-parse', 'HEAD']);
    const { worktree: wt, warnings } = await worktreeService.create([repo], 'codex');
    expect(warnings).toEqual([]);
    expect(wt.entries).toHaveLength(1);
    const e = wt.entries[0]!;
    expect(e.managed).toBe(true);
    expect(e.branch).toMatch(/^cs\//);
    expect(e.baseCommit).toBe(head);
    expect(e.relCwd).toBeUndefined();
    expect(existsSync(e.path)).toBe(true);
    expect(existsSync(join(e.path, 'a.txt'))).toBe(true);
    expect(branchExists(repo, e.branch)).toBe(true);
    expect(inheritTrusted).toHaveBeenCalledWith('codex', [e.path]);
    expect(mapRootToWorktree(wt, repo)).toBe(e.path);
  });

  it('子目录项目：relCwd 映射进检出内同相对位置', async () => {
    const repo = await makeRepo();
    await mkdir(join(repo, 'packages', 'web'), { recursive: true });
    writeFileSync(join(repo, 'packages', 'web', 'b.txt'), 'w');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'sub']);
    const { worktree: wt } = await worktreeService.create([join(repo, 'packages', 'web')], 'kimi');
    const e = wt.entries[0]!;
    expect(e.relCwd).toBe('packages/web');
    expect(existsSync(join(e.path, 'packages', 'web', 'b.txt'))).toBe(true);
  });

  it('同仓多目录去重：一个 worktree 两条 entries（relCwd 各异）', async () => {
    const repo = await makeRepo();
    await mkdir(join(repo, 'pa'), { recursive: true });
    await mkdir(join(repo, 'pb'), { recursive: true });
    writeFileSync(join(repo, 'pa', 'x'), '1');
    writeFileSync(join(repo, 'pb', 'y'), '2');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'dirs']);
    const { worktree: wt } = await worktreeService.create([join(repo, 'pa'), join(repo, 'pb')], 'opencode');
    expect(wt.entries).toHaveLength(2);
    expect(wt.entries[0]!.path).toBe(wt.entries[1]!.path);
    expect(wt.entries.map((e) => e.relCwd).sort()).toEqual(['pa', 'pb']);
  });

  it('全非 git 抛 NOT_GIT；混合工作区部分隔离（git 目录建检出、非 git 直通并点名警告）', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'cyberslots-wt-plain-'));
    await expect(worktreeService.create([plain], 'codex')).rejects.toThrow(/WORKTREE_NOT_GIT/);
    // v2 混合模式：git + 非 git → git 目录正常建隔离，非 git 直通且 warnings 点名
    const repo = await makeRepo();
    const { worktree: wt, warnings } = await worktreeService.create([repo, plain], 'codex');
    expect(wt.entries).toHaveLength(1);
    expect(wt.entries[0]!.sourceRepo).toBe(repo);
    expect(warnings.some((w) => w.includes(plain))).toBe(true);
    // 直通目录映射恒等（不进 entries）
    expect(mapRootToWorktree(wt, plain)).toBe(plain);
    await worktreeService.cleanup(wt);
  });
});

describe('precheckDelete / cleanup（删除预检与清理）', () => {
  it('干净检出：不脏、无新增提交；清理后分支一并删除', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const pre = await worktreeService.precheckDelete(wt);
    expect(pre.dirty).toBe(false);
    expect(pre.hasCommits).toBe(false);
    await worktreeService.cleanup(wt);
    expect(existsSync(wt.entries[0]!.path)).toBe(false);
    expect(branchExists(repo, wt.entries[0]!.branch)).toBe(false);
  });

  it('脏文件 + 分支有提交：预检报脏报提交；清理保留分支只删检出', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    writeFileSync(join(e.path, 'new.txt'), 'dirty');
    writeFileSync(join(e.path, 'a.txt'), 'changed');
    git(e.path, ['add', '.']);
    git(e.path, ['commit', '-m', 'work']);
    writeFileSync(join(e.path, 'uncommitted.txt'), 'x');
    const pre = await worktreeService.precheckDelete(wt);
    expect(pre.dirty).toBe(true);
    expect(pre.hasCommits).toBe(true);
    expect(pre.entries[0]!.dirtyFiles).toContain('uncommitted.txt');
    expect(pre.entries[0]!.commitsAhead).toBe(1);
    await worktreeService.cleanup(wt);
    expect(existsSync(e.path)).toBe(false);
    expect(branchExists(repo, e.branch)).toBe(true); // 有提交 → 分支保留
  });

  it('检出内含 junction 指外部目录：清理只解链，链接目标内容完好（回归：git worktree remove --force 穿透 junction 误删主仓 node_modules）', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    // 模拟会话在检出里手工建的 node_modules junction（指向"主仓"依赖目录）。
    const outside = mkdtempSync(join(tmpdir(), 'cyberslots-wt-outside-'));
    writeFileSync(join(outside, 'precious.txt'), 'do-not-delete');
    symlinkSync(outside, join(e.path, 'node_modules'), 'junction');
    const nestedDir = join(e.path, 'mobile');
    await mkdir(nestedDir);
    symlinkSync(outside, join(nestedDir, 'node_modules'), 'junction');
    await worktreeService.cleanup(wt);
    expect(existsSync(e.path)).toBe(false); // 检出已删
    expect(existsSync(join(outside, 'precious.txt'))).toBe(true); // 目标内容完好
    await rm(outside, { recursive: true, force: true });
  });
});

describe('共享依赖软链（create/ensureAlive 自动 junction node_modules）', () => {
  /** 仓库提交 package.json + lockfile + .gitignore，并在工作树种好 node_modules（含标记文件）。 */
  async function makePkgRepo(): Promise<string> {
    const repo = await makeRepo();
    writeFileSync(join(repo, 'package.json'), '{"name":"t","version":"1.0.0"}');
    writeFileSync(join(repo, 'package-lock.json'), '{"name":"t","lockfileVersion":3}');
    writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'pkg']);
    await mkdir(join(repo, 'node_modules'));
    writeFileSync(join(repo, 'node_modules', 'marker.txt'), 'shared-deps');
    return repo;
  }

  it('lockfile 一致 → 检出自动建链指源仓；cleanup 摘链目标完好', async () => {
    const repo = await makePkgRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    const link = join(e.path, 'node_modules');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(existsSync(join(link, 'marker.txt'))).toBe(true); // 穿透可读
    await worktreeService.cleanup(wt);
    expect(existsSync(e.path)).toBe(false);
    expect(existsSync(join(repo, 'node_modules', 'marker.txt'))).toBe(true); // 源仓依赖完好
    await rm(repo, { recursive: true, force: true });
  });

  it('lockfile 漂移 → 不建链（防链错版本）', async () => {
    const repo = await makePkgRepo();
    // 源工作树 lockfile 未提交改动 → 检出（HEAD v3）与源（v4）不一致。
    writeFileSync(join(repo, 'package-lock.json'), '{"name":"t","lockfileVersion":4}');
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    expect(existsSync(join(e.path, 'node_modules'))).toBe(false);
    await worktreeService.cleanup(wt);
    await rm(repo, { recursive: true, force: true });
  });

  it('嵌套 package 根各自比对：根漂移不链、mobile 一致照链', async () => {
    const repo = await makePkgRepo();
    await mkdir(join(repo, 'mobile'));
    writeFileSync(join(repo, 'mobile', 'package.json'), '{"name":"m"}');
    writeFileSync(join(repo, 'mobile', 'package-lock.json'), '{"lockfileVersion":3}');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'mobile']);
    await mkdir(join(repo, 'mobile', 'node_modules'));
    // 根 lockfile 漂移（未提交），mobile 保持一致。
    writeFileSync(join(repo, 'package-lock.json'), '{"name":"t","lockfileVersion":4}');
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    expect(existsSync(join(e.path, 'node_modules'))).toBe(false);
    expect(lstatSync(join(e.path, 'mobile', 'node_modules')).isSymbolicLink()).toBe(true);
    await worktreeService.cleanup(wt);
    await rm(repo, { recursive: true, force: true });
  });

  it('目标已有真实 node_modules → 不覆盖（幂等只增）', async () => {
    const repo = await makePkgRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    // 摘掉自动链，换成会话自装的真实目录。
    await rm(join(e.path, 'node_modules'));
    await mkdir(join(e.path, 'node_modules'));
    writeFileSync(join(e.path, 'node_modules', 'own.txt'), 'self-installed');
    const res = await linkSharedDeps(e.path, repo);
    expect(res.linked).toHaveLength(0);
    expect(lstatSync(join(e.path, 'node_modules')).isSymbolicLink()).toBe(false);
    expect(existsSync(join(e.path, 'node_modules', 'own.txt'))).toBe(true);
    await worktreeService.cleanup(wt);
    await rm(repo, { recursive: true, force: true });
    // 真 git worktree 子进程：全量并发实测 22.9~27.1s（超默认 20s），显式放宽到 60s。
  }, 60000);

  it('自建软链不算脏（node_modules/ 尾斜杠 ignore 不覆盖 symlink 回归）：precheckDelete/pendingSummary 不报脏，真实改动照常报出', async () => {
    const repo = await makePkgRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex'); // 自动建链
    const e = wt.entries[0]!;
    // git 裸口径：软链确为未跟踪条目（gitignore 尾斜杠只匹配目录，symlink 是文件条目）
    expect(git(e.path, ['status', '--porcelain'])).toBe('?? node_modules');
    // 服务口径：自建共享依赖软链不算未提交产出，不得卡删除预检与待合流探测
    expect((await worktreeService.precheckDelete(wt)).dirty).toBe(false);
    expect((await worktreeService.pendingSummary(wt)).dirty).toBe(false);
    // 真实未提交改动照常报出，且清单里不混软链
    writeFileSync(join(e.path, 'real-dirty.txt'), 'x');
    const pre = await worktreeService.precheckDelete(wt);
    expect(pre.dirty).toBe(true);
    expect(pre.entries[0]!.dirtyFiles).toEqual(['real-dirty.txt']);
    expect((await worktreeService.pendingSummary(wt)).dirty).toBe(true);
    await worktreeService.cleanup(wt);
    await rm(repo, { recursive: true, force: true });
    // 真 git worktree 子进程：全量并发实测 22.9~27.1s（超默认 20s），显式放宽到 60s。
  }, 60000);

  it('ensureAlive 重建检出后链恢复', async () => {
    const repo = await makePkgRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    // 摘链再删（git worktree remove --force 在 Windows 穿透 junction，同 stripLinks 防线）。
    await unlink(join(e.path, 'node_modules'));
    git(repo, ['worktree', 'remove', '--force', e.path]);
    await worktreeService.ensureAlive(wt);
    expect(lstatSync(join(e.path, 'node_modules')).isSymbolicLink()).toBe(true);
    expect(existsSync(join(e.path, 'node_modules', 'marker.txt'))).toBe(true);
    await worktreeService.cleanup(wt);
    await rm(repo, { recursive: true, force: true });
    // 真 git worktree 子进程：全量并发实测 22.9~27.1s（超默认 20s），显式放宽到 60s。
  }, 60000);
});

describe('ensureAlive（重启/懒唤醒恢复）', () => {
  it('检出丢失按分支同路径重建；分支没了抛 BRANCH_MISSING；源仓库失踪抛 SOURCE_MISSING', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    // 检出被外部删除 → 重建
    git(repo, ['worktree', 'remove', '--force', e.path]);
    expect(existsSync(e.path)).toBe(false);
    await worktreeService.ensureAlive(wt);
    expect(existsSync(join(e.path, 'a.txt'))).toBe(true);
    // 分支也没了 → 类型化错误
    git(repo, ['worktree', 'remove', '--force', e.path]);
    git(repo, ['branch', '-D', e.branch]);
    await expect(worktreeService.ensureAlive(wt)).rejects.toThrow(/WORKTREE_BRANCH_MISSING/);
    // 源仓库失踪 → 类型化错误（先于分支判断）
    const moved = `${repo}-moved`;
    await rename(repo, moved);
    try {
      await expect(worktreeService.ensureAlive(wt)).rejects.toThrow(/WORKTREE_SOURCE_MISSING/);
    } finally {
      await rename(moved, repo);
    }
    // 真 git worktree 子进程：全量并发实测 22.9~27.1s（超默认 20s），显式放宽到 60s。
  }, 60000);
});

describe('错误类型', () => {
  it('WorktreeError message 带 WORKTREE_<CODE> 前缀（IPC 序列化识别约定）', () => {
    expect(new WorktreeError('NOT_GIT', 'x').message).toBe('WORKTREE_NOT_GIT: x');
    expect(new WorktreeError('CONFIRM_REQUIRED', '3 dirty file(s)').message).toContain('WORKTREE_CONFIRM_REQUIRED');
  });
});
