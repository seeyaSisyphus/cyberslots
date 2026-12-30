/**
 * WorktreeService 单测 —— 真实临时 git 仓库跑创建/恢复/预检/清理全链路。
 * electron（userData 落点）/ logger / trustService（信任继承）/ fsService
 * （嵌套仓库探测）mock；git 本机真实执行（与真实 git 子进程同款口径）。
 */

import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdir, rm, rename, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { beforeAll, describe, expect, it, vi } from 'vitest';

const userDataRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'cyberslots-worktree-test-')));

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

import {
  baseBranchName,
  mapRootToWorktree,
  mapWorkspaceToWorktreeStrict,
  sharesWorktree,
  uniqueWorktreeEntries,
  worktreeDirFor,
  WorktreeError,
  worktreeService,
} from './WorktreeService';
import { linkSharedDeps } from './sharedDeps';
import { checkoutGitSnapshotService } from './checkoutGitSnapshotService';
import { filterDepLinks, porcelainFiles } from './gitRunner';
import { probeRepoInfo } from './worktreeIsolateProbe';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true }).trim();
}

/** 建一个带一次提交的临时仓库；返回仓库根。 */
async function makeRepo(): Promise<string> {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'cyberslots-wt-repo-')));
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

  it('自定义 ACP 引擎支持 create 与 forkFrom 隔离检出创建', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'acp');
    expect(wt.entries).toHaveLength(1);
    expect(wt.entries[0]!.managed).toBe(true);
    expect(existsSync(wt.entries[0]!.path)).toBe(true);
    expect(branchExists(repo, wt.entries[0]!.branch)).toBe(true);

    const forked = await worktreeService.forkFrom(wt, 'acp');
    expect(forked.worktree.entries).toHaveLength(1);
    expect(existsSync(forked.worktree.entries[0]!.path)).toBe(true);
    expect(forked.worktree.branch).not.toBe(wt.branch);

    await worktreeService.cleanup(forked.worktree);
    await worktreeService.cleanup(wt);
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
    const plain = realpathSync.native(mkdtempSync(join(tmpdir(), 'cyberslots-wt-plain-')));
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
    // git 裸口径：POSIX 下 symlink 确为未跟踪条目（gitignore 尾斜杠只匹配目录，symlink 是文件条目）；
    // Windows 下 junction 被 Git 视作目录条目被 node_modules/ 忽略，filterDepLinks 同时覆盖这两种 porcelain 形态。
    if (process.platform !== 'win32') {
      expect(git(e.path, ['status', '--porcelain'])).toBe('?? node_modules');
    }
    expect(filterDepLinks('?? node_modules\n?? node_modules/\n?? real-dirty.txt\n', ['node_modules'])).toEqual([
      'real-dirty.txt',
    ]);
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

describe('exactBranch + custom-slug + inspectForIsolate', () => {
  it('exactBranch 创建原样分支名、custom-slug 目录防 a/b 与 a-b 撞目录，且保留 node_modules 软链（选项 A）', async () => {
    const repo = await makeRepo();
    writeFileSync(join(repo, 'package.json'), '{"name":"t"}');
    writeFileSync(join(repo, 'package-lock.json'), '{"lockfileVersion":3}');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'pkg']);
    await mkdir(join(repo, 'node_modules'));
    writeFileSync(join(repo, 'node_modules', 'marker.txt'), 'shared');

    const { worktree: wtA } = await worktreeService.create([repo], 'codex', 'feat/a/b', {
      exactBranch: true,
      pathStyle: 'custom-slug',
    });
    const { worktree: wtB } = await worktreeService.create([repo], 'codex', 'feat/a-b', {
      exactBranch: true,
      pathStyle: 'custom-slug',
    });

    expect(wtA.branch).toBe('feat/a/b');
    expect(wtA.branchPathStyle).toBe('custom-slug');
    expect(wtB.branch).toBe('feat/a-b');
    expect(wtB.branchPathStyle).toBe('custom-slug');
    expect(wtA.entries[0]!.path).not.toBe(wtB.entries[0]!.path);
    expect(worktreeDirFor(wtA.entries[0]!.repoRoot, 'feat/a/b', 'custom-slug')).toBe(wtA.entries[0]!.path);
    expect(worktreeDirFor(wtA.entries[0]!.repoRoot, 'feat/a/b', 'legacy')).not.toBe(wtA.entries[0]!.path);
    expect(branchExists(repo, 'feat/a/b')).toBe(true);
    expect(branchExists(repo, 'feat/a-b')).toBe(true);
    expect(lstatSync(join(wtA.entries[0]!.path, 'node_modules')).isSymbolicLink()).toBe(true);

    await worktreeService.cleanup(wtA);
    await worktreeService.cleanup(wtB);
    await rm(repo, { recursive: true, force: true });
  }, 60000);

  it('exactBranch 拒绝非法分支名并抛 INVALID_BRANCH；撞名抛 BRANCH_EXISTS 且不自动 -2', async () => {
    const repo = await makeRepo();
    await expect(
      worktreeService.create([repo], 'codex', 'feat..bad', { exactBranch: true }),
    ).rejects.toThrow(/WORKTREE_INVALID_BRANCH/);
    await expect(
      worktreeService.create([repo], 'codex', '   ', { exactBranch: true }),
    ).rejects.toThrow(/WORKTREE_INVALID_BRANCH/);

    const { worktree: first } = await worktreeService.create([repo], 'codex', 'feat/dup', { exactBranch: true });
    await expect(
      worktreeService.create([repo], 'codex', 'feat/dup', { exactBranch: true }),
    ).rejects.toThrow(/WORKTREE_BRANCH_EXISTS: feat\/dup/);
    expect(branchExists(repo, 'feat/dup-2')).toBe(false);

    await worktreeService.cleanup(first);
    await rm(repo, { recursive: true, force: true });
  }, 60000);

  it('exactBranch 多仓任一撞名时全量回滚不留残骸', async () => {
    const repo1 = await makeRepo();
    const repo2 = await makeRepo();
    git(repo2, ['branch', 'feat/multi-collide']);

    await expect(
      worktreeService.create([repo1, repo2], 'codex', 'feat/multi-collide', { exactBranch: true }),
    ).rejects.toThrow(/WORKTREE_BRANCH_EXISTS: feat\/multi-collide/);

    const root1 = git(repo1, ['rev-parse', '--show-toplevel']);
    expect(branchExists(repo1, 'feat/multi-collide')).toBe(false);
    expect(existsSync(worktreeDirFor(root1, 'feat/multi-collide', 'custom-slug'))).toBe(false);

    await rm(repo1, { recursive: true, force: true });
    await rm(repo2, { recursive: true, force: true });
  }, 60000);

  it('requireAllGit 在创建前拒绝非 Git 直通，不产生分支或检出', async () => {
    const repo = await makeRepo();
    const nonGit = realpathSync.native(mkdtempSync(join(tmpdir(), 'cyberslots-wt-nongit-')));
    try {
      await expect(
        worktreeService.create([repo, nonGit], 'codex', 'feat/require-all-git', {
          exactBranch: true,
          requireAllGit: true,
        }),
      ).rejects.toThrow(/WORKTREE_NOT_GIT/);
      expect(branchExists(repo, 'feat/require-all-git')).toBe(false);
      expect(existsSync(worktreeDirFor(repo, 'feat/require-all-git', 'custom-slug'))).toBe(false);
    } finally {
      await rm(repo, { recursive: true, force: true });
      await rm(nonGit, { recursive: true, force: true });
    }
  }, 60000);

  it('inspectForIsolate 返回 baseBranches / sourceDirtyCount（含共享软链豁免）与 nonGitFolders', async () => {
    const repo = await makeRepo();
    writeFileSync(join(repo, 'package.json'), '{"name":"t"}');
    writeFileSync(join(repo, 'package-lock.json'), '{"lockfileVersion":3}');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'pkg']);
    const extDeps = mkdtempSync(join(tmpdir(), 'cyberslots-ext-nm-'));
    writeFileSync(join(extDeps, 'dep-marker.json'), '{"ok":true}');
    // 尾斜杠目录型 ignore 在 git 中不忽略 symlink，必须靠 dirtyFilesFor -> listSharedDepLinks 豁免（防假绿）。
    writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'pkg']);
    symlinkSync(extDeps, join(repo, 'node_modules'), 'junction');

    // 验证 raw porcelain 在 POSIX 下会把软链报出来（Windows NTFS junction 会匹配 node_modules/ 目录忽略规则）。
    const rawPorcelain = execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' });
    if (process.platform !== 'win32') {
      expect(rawPorcelain).toContain('node_modules');
    }

    const clean = await worktreeService.inspectForIsolate([repo]);
    expect(clean).toEqual({
      available: true,
      nonGitFolders: [],
      baseBranches: ['main'],
      sourceDirtyCount: 0,
    });

    // detached HEAD 时 baseBranches 诚实返回 [] 而非 ['']（P2-3）。
    git(repo, ['checkout', '--detach', 'HEAD']);
    const detached = await worktreeService.inspectForIsolate([repo]);
    expect(detached).toEqual({
      available: true,
      nonGitFolders: [],
      baseBranches: [],
      sourceDirtyCount: 0,
    });
    git(repo, ['checkout', 'main']);
    await rm(extDeps, { recursive: true, force: true });

    writeFileSync(join(repo, 'untracked.txt'), 'dirty');
    const dirty = await worktreeService.inspectForIsolate([repo]);
    expect(dirty.available).toBe(true);
    expect(dirty.baseBranches).toEqual(['main']);
    expect(dirty.sourceDirtyCount).toBe(1);

    const nonGit = mkdtempSync(join(tmpdir(), 'cyberslots-nongit-'));
    const bad = await worktreeService.inspectForIsolate([nonGit]);
    expect(bad.available).toBe(false);
    expect(bad.nonGitFolders).toEqual([nonGit]);

    await rm(repo, { recursive: true, force: true });
    await rm(nonGit, { recursive: true, force: true });
  }, 60000);

  it('inspectForIsolate 脏清单读取失败显式上报，多根零改动通道不得把失败当干净', async () => {
    const repo = await makeRepo();
    const dirtySpy = vi
      .spyOn(
        worktreeService as unknown as { dirtyFilesFor: (checkoutPath: string) => Promise<string[]> },
        'dirtyFilesFor',
      )
      .mockRejectedValueOnce(new Error('synthetic git status failure'));
    try {
      const res = await worktreeService.inspectForIsolate([repo]);
      expect(res.available).toBe(true);
      expect(res.sourceDirtyCount).toBe(0);
      expect(res.sourceDirtyCheckFailed).toBe(true);
    } finally {
      dirtySpy.mockRestore();
      await rm(repo, { recursive: true, force: true });
    }
  }, 60000);

  it('inspectForIsolate 按 git HEAD 精确核验 sessionChangedAbsPaths 是否已提交（含暂存/忽略/嵌套仓/子目录/未诞生HEAD）', async () => {
    const repo = await makeRepo();
    writeFileSync(join(repo, '.gitignore'), 'ignored.local\nignored-dir/\n');
    writeFileSync(join(repo, 'committed.ts'), 'v1');
    writeFileSync(join(repo, 'partial.ts'), 'v1');
    writeFileSync(join(repo, 'staged.ts'), 'v1');
    writeFileSync(join(repo, 'deleted-committed.ts'), 'v1');
    mkdirSync(join(repo, 'packages/app/src'), { recursive: true });
    writeFileSync(join(repo, 'packages/app/src/index.ts'), 'v1');
    mkdirSync(join(repo, 'app/[id]'), { recursive: true });
    writeFileSync(join(repo, 'app/[id]/page.tsx'), 'v1');
    mkdirSync(join(repo, '中文'), { recursive: true });
    writeFileSync(join(repo, '中文/测试.ts'), 'v1');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'base']);

    // 1) 提交一部分变更（含删除、glob 特殊字符路径、中文路径、子目录路径）
    writeFileSync(join(repo, 'committed.ts'), 'v2');
    rmSync(join(repo, 'deleted-committed.ts'));
    writeFileSync(join(repo, 'packages/app/src/index.ts'), 'v2');
    writeFileSync(join(repo, 'app/[id]/page.tsx'), 'v2');
    writeFileSync(join(repo, '中文/测试.ts'), 'v2');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'session changes']);

    // 同时制造一处与本会话无关的源目录未提交改动（不应阻断已提交的会话文件）
    writeFileSync(join(repo, 'unrelated-user.txt'), 'user wip');

    const allCommitted = await worktreeService.inspectForIsolate([repo], {
      sessionChangedAbsPaths: [
        join(repo, 'committed.ts'),
        join(repo, 'deleted-committed.ts'),
        join(repo, 'packages/app/src/index.ts'),
        join(repo, 'app/[id]/page.tsx'),
        join(repo, '中文/测试.ts'),
      ],
    });
    expect(allCommitted.available).toBe(true);
    expect(allCommitted.sourceDirtyCount).toBe(1);
    expect(allCommitted.uncommittedSessionChangedCount).toBe(0);
    expect(allCommitted.sessionCommitCheckFailed).toBeUndefined();

    // 2) 子目录会话视角：子目录内文件 + 同仓上层已提交文件均能正确放行
    const subRes = await worktreeService.inspectForIsolate([join(repo, 'packages/app')], {
      sessionChangedAbsPaths: [join(repo, 'packages/app/src/index.ts'), join(repo, 'committed.ts')],
    });
    expect(subRes.uncommittedSessionChangedCount).toBe(0);

    // 3) 各种未提交形态必须被拦截并精确计数：工作树修改、仅 git add 未提交、深层未跟踪、.gitignore 忽略落盘、嵌套 git 仓、仓外路径
    writeFileSync(join(repo, 'partial.ts'), 'v2-dirty');
    writeFileSync(join(repo, 'staged.ts'), 'v2-staged');
    git(repo, ['add', 'staged.ts']);
    mkdirSync(join(repo, 'newdir/deep'), { recursive: true });
    writeFileSync(join(repo, 'newdir/deep/untracked.ts'), 'new');
    writeFileSync(join(repo, 'ignored.local'), 'secret');
    mkdirSync(join(repo, 'ignored-dir/sub'), { recursive: true });
    writeFileSync(join(repo, 'ignored-dir/sub/x.ts'), 'ignored');

    const nestedRepo = join(repo, 'nested-repo');
    mkdirSync(nestedRepo, { recursive: true });
    git(nestedRepo, ['init', '-b', 'main']);
    git(nestedRepo, ['config', 'user.email', 'test@cyberslots.local']);
    git(nestedRepo, ['config', 'user.name', 'Test']);
    writeFileSync(join(nestedRepo, 'inner.ts'), 'v1');
    git(nestedRepo, ['add', '-A']);
    git(nestedRepo, ['commit', '-m', 'nested commit']);

    const outsidePath = join(repo, '..', 'outside-file.txt');
    const mixedRes = await worktreeService.inspectForIsolate([repo], {
      sessionChangedAbsPaths: [
        join(repo, 'committed.ts'), // 已提交（0）
        join(repo, 'partial.ts'), // 工作树未提交（+1）
        join(repo, 'staged.ts'), // 仅暂存未提交（+1）
        join(repo, 'newdir/deep/untracked.ts'), // 未跟踪（+1）
        join(repo, 'ignored.local'), // .gitignore 忽略文件（+1）
        join(repo, 'ignored-dir/sub/x.ts'), // .gitignore 忽略目录内文件（+1）
        join(nestedRepo, 'inner.ts'), // 嵌套 git 仓内文件（+1）
        outsidePath, // 逃出仓外路径（不阻断，归入 externalSessionChangedCount=1）
      ],
    });
    expect(mixedRes.uncommittedSessionChangedCount).toBe(6);
    expect(mixedRes.externalSessionChangedCount).toBe(1);

    // 4) 未诞生 HEAD（0 commit 空仓）全部计为未提交
    const unbornRepo = mkdtempSync(join(tmpdir(), 'cyberslots-unborn-'));
    git(unbornRepo, ['init', '-b', 'main']);
    writeFileSync(join(unbornRepo, 'a.ts'), 'hello');
    const unbornRes = await worktreeService.inspectForIsolate([unbornRepo], {
      sessionChangedAbsPaths: [join(unbornRepo, 'a.ts')],
    });
    expect(unbornRes.uncommittedSessionChangedCount).toBe(1);

    // 5) 符号链接穿越 & 大小写不敏感仓库（core.ignorecase=true）防御（P1-1 / P1-2）
    const realTargetDir = join(repo, 'real-dir');
    mkdirSync(realTargetDir, { recursive: true });
    writeFileSync(join(realTargetDir, 'skill.md'), 'v1');
    writeFileSync(join(repo, 'App.tsx'), 'export const a = 1;');
    writeFileSync(join(repo, 'DeleteCase.tsx'), 'export const d = 1;');
    git(repo, ['add', 'real-dir/skill.md', 'App.tsx', 'DeleteCase.tsx']);
    git(repo, ['commit', '-m', 'symlink & ignorecase fixtures']);

    // (a) 仓内符号链接目录（类似 .claude/skills -> .agents/skills）下的未提交改动必须拦截
    const aliasDir = join(repo, 'alias-dir');
    symlinkSync(realTargetDir, aliasDir, 'junction');
    writeFileSync(join(realTargetDir, 'skill.md'), 'v2-uncommitted');
    const symInRepoDirty = await worktreeService.inspectForIsolate([repo], {
      sessionChangedAbsPaths: [join(aliasDir, 'skill.md')],
    });
    expect(symInRepoDirty.uncommittedSessionChangedCount).toBe(1);

    // (b) 指向仓外目录的符号链接目录必须 fail-closed 拦截
    const outsideDir = mkdtempSync(join(tmpdir(), 'cyberslots-sym-outside-'));
    writeFileSync(join(outsideDir, 'ext.ts'), 'outside');
    const extLink = join(repo, 'ext-link');
    symlinkSync(outsideDir, extLink, 'junction');
    const symOutside = await worktreeService.inspectForIsolate([repo], {
      sessionChangedAbsPaths: [join(extLink, 'ext.ts')],
    });
    expect(symOutside.uncommittedSessionChangedCount).toBe(1);
    expect(symOutside.externalSessionChangedCount).toBeUndefined();

    // (c) 未跟踪叶节点符号链接指向已提交文件也必须拦截（不把链本体漏放）
    const leafLink = join(repo, 'untracked-leaf-link.ts');
    symlinkSync(join(repo, 'committed.ts'), leafLink, 'file');
    const symLeaf = await worktreeService.inspectForIsolate([repo], {
      sessionChangedAbsPaths: [leafLink],
    });
    expect(symLeaf.uncommittedSessionChangedCount).toBe(1);

    // (d) core.ignorecase=true 下大小写不一致路径（未提交修改 & 未提交删除）均必须拦截
    git(repo, ['config', 'core.ignorecase', 'true']);
    // 该配置按 checkoutKey 长缓存（生产侧视为静态），用例中途改动必须显式失效，否则读到旧口径。
    checkoutGitSnapshotService.invalidate();
    writeFileSync(join(repo, 'App.tsx'), 'export const a = 2;');
    rmSync(join(repo, 'DeleteCase.tsx'));
    const icaseRes = await worktreeService.inspectForIsolate([repo], {
      sessionChangedAbsPaths: [join(repo, 'app.tsx'), join(repo, 'deletecase.tsx')],
    });
    expect(icaseRes.uncommittedSessionChangedCount).toBe(2);

    // (e) 通过符号链接路径访问子目录会话时，同仓上层已提交文件不被误拒（P2-1）
    const repoSymlink = `${repo}-symlink`;
    symlinkSync(repo, repoSymlink, 'junction');
    const symSubRes = await worktreeService.inspectForIsolate([join(repoSymlink, 'packages/app')], {
      sessionChangedAbsPaths: [join(repoSymlink, 'committed.ts')],
    });
    expect(symSubRes.uncommittedSessionChangedCount).toBe(0);

    // (f) 纯仓外路径（如引擎脑目录/计划文件）不阻断隔离且按规范路径去重计入 externalSessionChangedCount
    const extPlanA = join(outsideDir, 'plan-a.md');
    const extPlanB = join(outsideDir, 'sub', 'plan-b.md');
    mkdirSync(join(outsideDir, 'sub'), { recursive: true });
    writeFileSync(extPlanA, 'plan a');
    writeFileSync(extPlanB, 'plan b');
    const pureExternal = await worktreeService.inspectForIsolate([repo], {
      sessionChangedAbsPaths: [extPlanA, join(outsideDir, '.', 'plan-a.md'), extPlanB],
    });
    expect(pureExternal.uncommittedSessionChangedCount).toBe(0);
    expect(pureExternal.externalSessionChangedCount).toBe(2);

    // (g) 仓外符号链接指向仓内未提交文件仍必须穿透核验并阻断（防止通过仓外软链绕过未提交拦截）
    const extLinkToRepoFile = join(outsideDir, 'link-to-partial.ts');
    symlinkSync(join(repo, 'partial.ts'), extLinkToRepoFile, 'file');
    const extSymIntoRepo = await worktreeService.inspectForIsolate([repo], {
      sessionChangedAbsPaths: [extLinkToRepoFile],
    });
    expect(extSymIntoRepo.uncommittedSessionChangedCount).toBe(1);
    expect(extSymIntoRepo.externalSessionChangedCount).toBeUndefined();

    // (h) Monorepo 子目录会话修改同仓兄弟目录里的未提交文件仍必须阻断
    const siblingDirty = await worktreeService.inspectForIsolate([join(repo, 'packages/app')], {
      sessionChangedAbsPaths: [join(repo, 'partial.ts')],
    });
    expect(siblingDirty.uncommittedSessionChangedCount).toBe(1);
    expect(siblingDirty.externalSessionChangedCount).toBeUndefined();

    await rm(repoSymlink, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
    await rm(repo, { recursive: true, force: true });
    await rm(unbornRepo, { recursive: true, force: true });
  }, 60000);

  it('probeRepoInfo 固定英文 locale 区分 non-git 与 probe-failed，porcelainFiles/filterDepLinks 兼容 CRLF', async () => {
    const nonGit = realpathSync.native(mkdtempSync(join(tmpdir(), 'cyberslots-locale-nongit-')));
    const missingDir = join(tmpdir(), `cyberslots-missing-${process.pid}-${Date.now()}`);
    const prevLang = process.env.LANG;
    const prevLanguage = process.env.LANGUAGE;
    process.env.LANG = 'zh_CN.UTF-8';
    process.env.LANGUAGE = 'zh_CN';
    try {
      const nonGitRes = await probeRepoInfo(nonGit);
      expect(nonGitRes).toEqual({ kind: 'non-git', folder: nonGit });

      const probeFailedRes = await probeRepoInfo(missingDir);
      expect(probeFailedRes.kind).toBe('probe-failed');

      const inspectFailed = await worktreeService.inspectForIsolate([missingDir]);
      expect(inspectFailed.available).toBe(false);
      expect(inspectFailed.nonGitFolders).toEqual([]);
      expect(inspectFailed.probeFailedFolders).toEqual([missingDir]);

      expect(porcelainFiles(' M a.ts\r\n?? b.ts\r\n')).toEqual(['a.ts', 'b.ts']);
      expect(filterDepLinks('?? node_modules/\r\n?? real.txt\r\n', ['node_modules'])).toEqual(['real.txt']);
    } finally {
      if (prevLang === undefined) delete process.env.LANG;
      else process.env.LANG = prevLang;
      if (prevLanguage === undefined) delete process.env.LANGUAGE;
      else process.env.LANGUAGE = prevLanguage;
      await rm(nonGit, { recursive: true, force: true });
    }
  }, 60000);

  it('create require-clean-verified 竞态变脏时抛 WORKTREE_SOURCE_DIRTY 并回滚已建检出/分支/base config', async () => {
    const repo1 = await makeRepo();
    const repo2 = await makeRepo();
    const svcInternal = worktreeService as unknown as {
      dirtyFilesFor: (checkoutPath: string) => Promise<string[]>;
    };
    const origDirty = svcInternal.dirtyFilesFor.bind(svcInternal);
    let injected = false;
    const dirtySpy = vi.spyOn(svcInternal, 'dirtyFilesFor').mockImplementation(async (checkoutPath) => {
      if (!injected && checkoutPath === repo2) {
        injected = true;
        // 模拟 repo1 已建完检出、进入 repo2 建检出前源目录突然变脏
        writeFileSync(join(repo2, 'late-dirty.txt'), 'race');
      }
      return origDirty(checkoutPath);
    });
    try {
      const branch = 'feat/race-clean-verify';
      await expect(
        worktreeService.create([repo1, repo2], 'codex', branch, {
          exactBranch: true,
          nonGitPolicy: 'reject',
          cleanlinessPolicy: 'require-clean-verified',
        }),
      ).rejects.toThrow(/WORKTREE_SOURCE_DIRTY/);

      expect(injected).toBe(true);
      expect(branchExists(repo1, branch)).toBe(false);
      expect(branchExists(repo2, branch)).toBe(false);
      expect(existsSync(worktreeDirFor(repo1, branch, 'custom-slug'))).toBe(false);
      expect(existsSync(worktreeDirFor(repo2, branch, 'custom-slug'))).toBe(false);
      let baseCfg = '';
      try {
        baseCfg = git(repo1, ['config', '--get', `branch.${branch}.base`]);
      } catch {
        baseCfg = '';
      }
      expect(baseCfg).toBe('');
    } finally {
      dirtySpy.mockRestore();
      await rm(repo1, { recursive: true, force: true });
      await rm(repo2, { recursive: true, force: true });
    }
  }, 60000);

  it('mapWorkspaceToWorktreeStrict 支持同仓并列子目录，并拒绝直通与坍缩映射', async () => {
    const repo = await makeRepo();
    const pkgA = join(repo, 'pkgA');
    const pkgB = join(repo, 'pkgB');
    mkdirSync(pkgA, { recursive: true });
    mkdirSync(pkgB, { recursive: true });
    writeFileSync(join(pkgA, 'a.ts'), 'export const a = 1;\n');
    writeFileSync(join(pkgB, 'b.ts'), 'export const b = 2;\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'add sibling pkgs']);
    const { worktree: wt } = await worktreeService.create([pkgA, pkgB], 'codex', 'feat/strict-siblings', {
      exactBranch: true,
      nonGitPolicy: 'reject',
      cleanlinessPolicy: 'require-clean-verified',
    });
    try {
      const mapped = mapWorkspaceToWorktreeStrict(wt, [pkgA, pkgB], pkgB);
      expect(mapped.mappedRoots).toEqual([join(wt.entries[0]!.path, 'pkgA'), join(wt.entries[0]!.path, 'pkgB')]);
      expect(mapped.mappedCwd).toBe(join(wt.entries[0]!.path, 'pkgB'));

      // 缺失条目 / 直通源路径 -> 抛 WORKTREE_NOT_GIT
      expect(() => mapWorkspaceToWorktreeStrict(wt, [pkgA, '/non-existent-root'], pkgA)).toThrow(/WORKTREE_NOT_GIT/);
      const passthroughWt = {
        ...wt,
        entries: [{ ...wt.entries[0]!, path: pkgA, relCwd: undefined }],
      };
      expect(() => mapWorkspaceToWorktreeStrict(passthroughWt, [pkgA], pkgA)).toThrow(/WORKTREE_NOT_GIT/);

      // 两个不同输入目录映射到同一目标路径（坍缩） -> 抛 WORKTREE_CREATE_FAILED
      const collapsedWt = {
        ...wt,
        entries: [
          { ...wt.entries[0]!, sourceRepo: pkgA, relCwd: 'pkgA' },
          { ...wt.entries[1]!, sourceRepo: pkgB, relCwd: 'pkgA' },
        ],
      };
      expect(() => mapWorkspaceToWorktreeStrict(collapsedWt, [pkgA, pkgB], pkgA)).toThrow(/WORKTREE_CREATE_FAILED/);
    } finally {
      await worktreeService.cleanup(wt);
      await rm(repo, { recursive: true, force: true });
    }
  }, 60000);

  it('cleanupWithReport 在检出移除失败时返回结构化 WorktreeCleanupResidue 且保留分支', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex', 'feat/cleanup-residue', {
      exactBranch: true,
    });
    const svcInternal = worktreeService as unknown as {
      removeCheckoutVerified: (repoRoot: string, path: string) => Promise<void>;
    };
    const removeSpy = vi
      .spyOn(svcInternal, 'removeCheckoutVerified')
      .mockRejectedValueOnce(new Error('EBUSY: resource busy'));
    try {
      const report = await worktreeService.cleanupWithReport(wt);
      expect(report.residues).toEqual([
        {
          repoRoot: wt.entries[0]!.repoRoot,
          path: wt.entries[0]!.path,
          branch: 'feat/cleanup-residue',
          stage: 'remove-checkout',
          error: 'EBUSY: resource busy',
        },
      ]);
      expect(branchExists(repo, 'feat/cleanup-residue')).toBe(true);
    } finally {
      removeSpy.mockRestore();
      await worktreeService.cleanup(wt);
      await rm(repo, { recursive: true, force: true });
    }
  }, 60000);

  it('inspectForIsolate multi-root-zero-change 支持同仓并列子目录、纯仓外计划文件与悬空/有效仓外软链拦截', async () => {
    const repoA = await makeRepo();
    const repoB = await makeRepo();
    const pkgA = join(repoA, 'pkgA');
    const pkgB = join(repoA, 'pkgB');
    mkdirSync(pkgA, { recursive: true });
    mkdirSync(pkgB, { recursive: true });
    writeFileSync(join(pkgA, 'a.ts'), 'export const a = 1;\n');
    writeFileSync(join(pkgB, 'b.ts'), 'export const b = 2;\n');
    git(repoA, ['add', '.']);
    git(repoA, ['commit', '-m', 'siblings']);

    const extDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'cyberslots-mr-ext-')));
    try {
      // 1) 同仓并列子目录 + 纯仓外计划文件 -> 放行
      const extPlan = join(extDir, 'plan.md');
      writeFileSync(extPlan, '# plan\n');
      const okRes = await worktreeService.inspectForIsolate([pkgA, pkgB], {
        sessionPathMode: 'multi-root-zero-change',
        sessionChangedAbsPaths: [extPlan],
      });
      expect(okRes.uncommittedSessionChangedCount).toBeUndefined();
      expect(okRes.inWorkspaceSessionChangedCount).toBe(0);
      expect(okRes.externalSessionChangedCount).toBe(1);

      // 2) 同仓并列子目录内改动 -> 拦截
      const dirtySibRes = await worktreeService.inspectForIsolate([pkgA, pkgB], {
        sessionPathMode: 'multi-root-zero-change',
        sessionChangedAbsPaths: [join(pkgB, 'b.ts')],
      });
      expect(dirtySibRes.inWorkspaceSessionChangedCount).toBe(1);
      expect(dirtySibRes.externalSessionChangedCount).toBeUndefined();

      // 3) 双仓：有效仓外软链指向 repoB 文件 -> 拦截
      const targetInB = join(repoB, 'README-target.md');
      writeFileSync(targetInB, 'in repo B');
      const validExtLink = join(extDir, 'valid-to-b.md');
      symlinkSync(targetInB, validExtLink, 'file');
      const validLinkRes = await worktreeService.inspectForIsolate([repoA, repoB], {
        sessionPathMode: 'multi-root-zero-change',
        sessionChangedAbsPaths: [validExtLink],
      });
      expect(validLinkRes.inWorkspaceSessionChangedCount).toBe(1);
      expect(validLinkRes.externalSessionChangedCount).toBeUndefined();

      // 4) 双仓：悬空仓外软链指向 repoB 中尚未创建的文件 -> 必须 fail-closed 拦截
      const danglingFileLink = join(extDir, 'dangling-to-b.md');
      symlinkSync(join(repoB, 'not-yet-created.md'), danglingFileLink, 'file');
      const danglingFileRes = await worktreeService.inspectForIsolate([repoA, repoB], {
        sessionPathMode: 'multi-root-zero-change',
        sessionChangedAbsPaths: [danglingFileLink],
      });
      expect(danglingFileRes.inWorkspaceSessionChangedCount).toBe(1);
      expect(danglingFileRes.externalSessionChangedCount).toBeUndefined();

      // 5) 双仓：悬空仓外父目录软链指向 repoB 中尚未创建的子目录 -> 必须 fail-closed 拦截
      const danglingParentLink = join(extDir, 'dangling-parent-to-b');
      symlinkSync(join(repoB, 'future-sub'), danglingParentLink, 'dir');
      const danglingChildPath = join(danglingParentLink, 'new.md');
      const danglingParentRes = await worktreeService.inspectForIsolate([repoA, repoB], {
        sessionPathMode: 'multi-root-zero-change',
        sessionChangedAbsPaths: [danglingChildPath],
      });
      expect(danglingParentRes.inWorkspaceSessionChangedCount).toBe(1);
      expect(danglingParentRes.externalSessionChangedCount).toBeUndefined();

      // 6) R1 B1 回归：两跳软链经目录别名指向相对悬空软链，内核按真实父目录解析进 repoB -> 必须拦截
      if (process.platform !== 'win32') {
        const containerDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'cyberslots-b1-container-')));
        const realRepoB = join(containerDir, 'real', 'repoB');
        const realDir = join(containerDir, 'real', 'dir');
        const aliasDir = join(containerDir, 'alias');
        mkdirSync(realRepoB, { recursive: true });
        mkdirSync(realDir, { recursive: true });
        git(realRepoB, ['init', '-b', 'main']);
        git(realRepoB, ['config', 'user.email', 't@t']);
        git(realRepoB, ['config', 'user.name', 't']);
        writeFileSync(join(realRepoB, 'init.txt'), 'ok');
        git(realRepoB, ['add', '.']);
        git(realRepoB, ['commit', '-m', 'init']);
        symlinkSync(realDir, aliasDir, 'dir');
        // link2 是相对悬空软链：相对 real/dir -> real/repoB/future.ts（若误按 dirname(alias/link2) 会错解成 container/repoB）
        symlinkSync('../repoB/future.ts', join(realDir, 'link2'), 'file');
        const hop1Link = join(extDir, 'hop1-to-alias-link2');
        symlinkSync(join(aliasDir, 'link2'), hop1Link, 'file');
        try {
          const b1Res = await worktreeService.inspectForIsolate([repoA, realRepoB], {
            sessionPathMode: 'multi-root-zero-change',
            sessionChangedAbsPaths: [hop1Link],
          });
          expect(b1Res.inWorkspaceSessionChangedCount).toBe(1);
          expect(b1Res.externalSessionChangedCount).toBeUndefined();
        } finally {
          await rm(containerDir, { recursive: true, force: true });
        }
      }
    } finally {
      await rm(extDir, { recursive: true, force: true });
      await rm(repoA, { recursive: true, force: true });
      await rm(repoB, { recursive: true, force: true });
    }
  }, 60000);
});
