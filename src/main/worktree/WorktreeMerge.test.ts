/**
 * WorktreeService 合流 / 中途迁移单测 —— 真实临时 git 仓库。
 * 覆盖：干净直合（ff-only 与 CAS 双路径）、基线已动无冲突、冲突全链路
 * （预演 → apply → 解决 → finalize / abort）、脏闸、无提交直通、
 * carryChanges 携带脏改动。electron/logger/trust/fs mock，
 * git 本机真实执行（口径同 WorktreeService.test.ts）。
 */

import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { beforeAll, describe, expect, it, vi } from 'vitest';

const userDataRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'cyberslots-merge-test-')));

/** 分隔符归一：git porcelain 输出正斜杠、宿主 `join` 在 Windows 用反斜杠 ——
 *  比较路径前统一成正斜杠，断言不再绑定宿主平台（此前写死把 `/` 换成 `\`，
 *  POSIX 上必然把 `/tmp/…` 变成 `\tmp\…`）。 */
const toPosix = (p: string): string => p.split('\\').join('/');

vi.mock('electron', () => ({
  app: { getPath: () => userDataRoot },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../i18n', () => ({ L: (zh: string) => zh }));
vi.mock('../trust/trustService', () => ({
  trustService: { inheritTrusted: async () => undefined },
}));
vi.mock('../fs/fsService', () => ({ findNestedRepos: async () => [] }));

import * as gitRunner from './gitRunner';
import { mapWorktreeToRoot, WorktreeError, worktreeService } from './WorktreeService';
import { getWorktreeWriteState, gitRawPathspec, runMergePrecheck, withWorktreeWrite } from './worktreeMerge';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true }).trim();
}

// 本文件跑真实临时 git 仓库（clone/worktree/merge/commit），单用例墙钟可达数秒至
// 数十秒；默认 testTimeout 在全量套件并行争抢 CPU 时会把慢用例误判为失败。
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

async function makeRepo(): Promise<string> {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'cyberslots-mg-repo-')));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 't@t']);
  git(dir, ['config', 'user.name', 't']);
  writeFileSync(join(dir, 'a.txt'), 'hello');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

/** 在指定检出里提交一次改动（覆盖写文件）。 */
function commitIn(dir: string, file: string, content: string, msg: string): string {
  writeFileSync(join(dir, file), content);
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', msg]);
  return git(dir, ['rev-parse', 'HEAD']);
}

function branchTip(repo: string, branch: string): string {
  return git(repo, ['rev-parse', `refs/heads/${branch}`]);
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
  expect(() => execFileSync('git', ['--version'])).not.toThrow();
});

describe('mapWorktreeToRoot（合流回源反映射）', () => {
  it('worktree 路径 → 源目录；未命中恒等', () => {
    const wt = {
      branch: 'cs/0906-ab12',
      entries: [
        { sourceRepo: 'D:/proj', repoRoot: 'D:/proj', branch: 'cs/0906-ab12', path: 'D:/wt/cs-0906-ab12', managed: true, baseCommit: 'x' },
        { sourceRepo: 'D:/mono/packages/web', repoRoot: 'D:/mono', branch: 'cs/0906-ab12', path: 'D:/wt/mono', managed: true, baseCommit: 'x', relCwd: 'packages/web' },
      ],
    };
    expect(mapWorktreeToRoot(wt, 'D:/wt/cs-0906-ab12')).toBe('D:/proj');
    expect(mapWorktreeToRoot(wt, join('D:/wt/mono', 'packages', 'web'))).toBe('D:/mono/packages/web');
    expect(mapWorktreeToRoot(wt, 'D:/other')).toBe('D:/other');
  });
});

describe('合流：基线未动（纯 ff 路径）', () => {
  it('precheck → apply ready → finalize ff（基分支有检出）→ cleanup 删分支', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    // 创建时记录基分支名 + config 双写
    expect(e.baseBranch).toBe('main');
    expect(git(repo, ['config', `branch.${e.branch}.base`])).toBe('main');

    const taskTip = commitIn(e.path, 'b.txt', 'from task', 'task work');
    const pre = await worktreeService.mergePrecheck(wt);
    const row = pre.entries[0]!;
    expect(pre.dirty).toBe(false);
    expect(pre.mergeable).toBe(true);
    expect(pre.nothingToMerge).toBe(false);
    expect(row.commitsAhead).toBe(1);
    expect(row.baseMoved).toBe(false);
    expect(row.conflictFiles).toEqual([]); // 基线未动 = 无冲突可能
    expect(toPosix(row.baseCheckedOutAt ?? '')).toBe(toPosix(repo)); // main 检出在源仓（porcelain 输出正斜杠）
    expect(row.mergeInProgress).toBe(false);

    const applied = await worktreeService.mergeApply(wt);
    expect(applied.entries[0]!.status).toBe('ready');
    expect(applied.readyToFinalize).toBe(true);

    const { tip: newTip } = await worktreeService.mergeFinalizeEntry(e);
    expect(newTip).toBe(taskTip);
    expect(branchTip(repo, 'main')).toBe(taskTip); // 源仓 main 已前进
    expect(readFileSync(join(repo, 'b.txt'), 'utf8')).toBe('from task'); // 工作树同步

    await worktreeService.mergeCleanupEntry(e, newTip);
    expect(existsSync(e.path)).toBe(false);
    expect(branchExists(repo, e.branch)).toBe(false); // 内容已含入基线 → 分支安全删除
    // config 双写已清（未设置的 key 读出非零退码）
    expect(() => git(repo, ['config', `branch.${e.branch}.base`])).toThrow();
  });

  it('finalize 与 cleanup 之间检出变脏 → cleanup 保留检出与分支（未提交工作最后防线）', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    const taskTip = commitIn(e.path, 'b.txt', 'from task', 'task work');
    const { tip: newTip } = await worktreeService.mergeFinalizeEntry(e);
    expect(newTip).toBe(taskTip);
    // 防线场景：finalize 通过后、cleanup 前检出被塞了未提交改动（外部终端/另一实例）。
    writeFileSync(join(e.path, 'dirty.txt'), 'uncommitted');
    await expect(worktreeService.mergeCleanupEntry(e, newTip)).resolves.toBe('kept');
    // 检出与未提交文件原样保留；任务分支也保留（检出挂着 git 拒删，属预期）。
    expect(existsSync(e.path)).toBe(true);
    expect(readFileSync(join(e.path, 'dirty.txt'), 'utf8')).toBe('uncommitted');
    expect(branchExists(repo, e.branch)).toBe(true);
  });

  it('基分支无检出时走 update-ref CAS（不碰任何工作树）', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    const taskTip = commitIn(e.path, 'c.txt', 'cas', 'task');
    // 源仓切到别的分支 → main 无任何检出
    git(repo, ['checkout', '-b', 'dev']);
    const pre = await worktreeService.mergePrecheck(wt);
    expect(pre.entries[0]!.baseCheckedOutAt).toBeNull();

    const { tip: newTip } = await worktreeService.mergeFinalizeEntry(e);
    expect(branchTip(repo, 'main')).toBe(taskTip);
    expect(newTip).toBe(taskTip);
    expect(git(repo, ['branch', '--show-current'])).toBe('dev'); // 源仓工作树未被碰
    expect(existsSync(join(repo, 'c.txt'))).toBe(false); // dev 上没有任务文件
    await worktreeService.mergeCleanupEntry(e, newTip);
  });

  it('CAS 防竞态：apply 后基线被外力推进 → finalize 拒绝', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    commitIn(e.path, 'd.txt', 'x', 'task');
    git(repo, ['checkout', '-b', 'dev']); // main 无检出 → CAS 路径
    // 外力推进 main（从另一检出/另一 worktree 提交）：借任务检出外的临时检出
    const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'cyberslots-mg-other-')));
    git(repo, ['worktree', 'add', tmp, 'main']);
    commitIn(tmp, 'e.txt', 'external', 'external move');
    git(repo, ['worktree', 'remove', '--force', tmp]);
    // 现在 main 已前进但任务分支没 merge 它 → 非祖先 → MERGE_NOT_READY
    await expect(worktreeService.mergeFinalizeEntry(e)).rejects.toThrow('WORKTREE_MERGE_NOT_READY');
    await worktreeService.mergeCleanupEntry(e, branchTip(repo, 'main')).catch(() => undefined);
    await worktreeService.cleanup(wt);
  });
});

describe('合流：基线已动', () => {
  it('无冲突：precheck 预演为空 → apply merged → finalize', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    commitIn(repo, 'base.txt', 'base moved', 'base work'); // 基线前进（不同文件）
    const taskTip = commitIn(e.path, 'task.txt', 'task', 'task work');

    const pre = await worktreeService.mergePrecheck(wt);
    const row = pre.entries[0]!;
    expect(row.baseMoved).toBe(true);
    expect(row.behind).toBe(1);
    expect(row.conflictFiles).toEqual([]); // merge-tree 预演无冲突

    const applied = await worktreeService.mergeApply(wt);
    expect(applied.entries[0]!.status).toBe('merged');
    expect(applied.readyToFinalize).toBe(true);

    const { tip: newTip } = await worktreeService.mergeFinalizeEntry(e);
    expect(branchTip(repo, 'main')).toBe(newTip);
    expect(newTip).not.toBe(taskTip); // 合并提交取代了任务 tip
    expect(readFileSync(join(repo, 'task.txt'), 'utf8')).toBe('task');
    expect(readFileSync(join(repo, 'base.txt'), 'utf8')).toBe('base moved');
    await worktreeService.mergeCleanupEntry(e, newTip);
    expect(branchExists(repo, e.branch)).toBe(false);
  });

  it('仓库有拦截默认合并信息的 commit-msg / pre-merge-commit 钩子时，mergeApply 经 --no-verify 仍能无冲突合流', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    commitIn(repo, 'base.txt', 'base moved', 'base work');
    commitIn(e.path, 'task.txt', 'task', 'task work');

    // 模拟真实事故：仓库装了严格 commit-msg（要求特定 trailer）与 pre-merge-commit 钩子，
    // 产品自动执行的 `git merge --no-edit main` 无法交互改写提交信息，缺少 --no-verify 会直接失败回滚。
    // 显式钉死临时仓本地 core.hooksPath，隔离宿主全局 core.hooksPath（防假绿）。
    const hooksDir = resolve(e.path, git(e.path, ['rev-parse', '--git-common-dir']).trim(), 'hooks');
    mkdirSync(hooksDir, { recursive: true });
    git(repo, ['config', 'core.hooksPath', hooksDir]);
    writeFileSync(
      join(hooksDir, 'commit-msg'),
      '#!/bin/sh\necho "[commit-msg] missing required trailer" >&2\nexit 1\n',
      { mode: 0o755 },
    );
    writeFileSync(
      join(hooksDir, 'pre-merge-commit'),
      '#!/bin/sh\necho "[pre-merge-commit] blocked" >&2\nexit 1\n',
      { mode: 0o755 },
    );
    try {
      const applied = await worktreeService.mergeApply(wt);
      expect(applied.entries[0]!.status).toBe('merged');
      expect(applied.readyToFinalize).toBe(true);

      const { tip: newTip } = await worktreeService.mergeFinalizeEntry(e);
      expect(branchTip(repo, 'main')).toBe(newTip);
      expect(readFileSync(join(repo, 'task.txt'), 'utf8')).toBe('task');
      expect(readFileSync(join(repo, 'base.txt'), 'utf8')).toBe('base moved');
      await worktreeService.mergeCleanupEntry(e, newTip);
      expect(branchExists(repo, e.branch)).toBe(false);
    } finally {
      await rm(join(hooksDir, 'commit-msg'), { force: true });
      await rm(join(hooksDir, 'pre-merge-commit'), { force: true });
    }
  });

  it('防副作用锚点：加 --no-verify 后遇到真冲突仍如实落入 conflicted', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    commitIn(repo, 'a.txt', 'base version', 'base edits a');
    commitIn(e.path, 'a.txt', 'task version', 'task edits a');

    const hooksDir = resolve(e.path, git(e.path, ['rev-parse', '--git-common-dir']).trim(), 'hooks');
    mkdirSync(hooksDir, { recursive: true });
    git(repo, ['config', 'core.hooksPath', hooksDir]);
    writeFileSync(
      join(hooksDir, 'commit-msg'),
      '#!/bin/sh\necho "[commit-msg] missing required trailer" >&2\nexit 1\n',
      { mode: 0o755 },
    );
    try {
      const applied = await worktreeService.mergeApply(wt);
      expect(applied.entries[0]!.status).toBe('conflicted');
      expect(applied.entries[0]!.conflictFiles).toEqual(['a.txt']);
      expect(applied.conflicted).toBe(true);
      expect(applied.readyToFinalize).toBe(false);
      await worktreeService.mergeAbort(wt);
    } finally {
      await rm(join(hooksDir, 'commit-msg'), { force: true });
    }
    await worktreeService.cleanup(wt);
  });

  it('冲突全链路：预演列文件 → apply conflicted → precheck 恢复态 → 手动解决 → finalize → abort 路径', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    commitIn(repo, 'a.txt', 'base version', 'base edits a'); // 基线改同一文件
    commitIn(e.path, 'a.txt', 'task version', 'task edits a');

    const pre = await worktreeService.mergePrecheck(wt);
    expect(pre.entries[0]!.conflictFiles).toEqual(['a.txt']);

    const applied = await worktreeService.mergeApply(wt);
    const row = applied.entries[0]!;
    expect(row.status).toBe('conflicted');
    expect(row.conflictFiles).toEqual(['a.txt']);
    expect(applied.conflicted).toBe(true);
    expect(applied.readyToFinalize).toBe(false);

    // 重启恢复态：MERGE_HEAD 探针 + 未解清单（git 是唯一状态机）
    const mid = await worktreeService.mergePrecheck(wt);
    expect(mid.entries[0]!.mergeInProgress).toBe(true);
    expect(mid.entries[0]!.unresolvedFiles).toEqual(['a.txt']);

    // 冲突未解直接 finalize → 拒绝
    await expect(worktreeService.mergeFinalizeEntry(e)).rejects.toThrow('WORKTREE_MERGE_NOT_READY');

    // 手动解决（模拟用户/AI）：写解决内容 → add → commit --no-edit
    writeFileSync(join(e.path, 'a.txt'), 'resolved');
    git(e.path, ['add', 'a.txt']);
    git(e.path, ['commit', '--no-edit']);

    const { tip: newTip } = await worktreeService.mergeFinalizeEntry(e);
    expect(branchTip(repo, 'main')).toBe(newTip);
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('resolved');
    await worktreeService.mergeCleanupEntry(e, newTip);
  });

  it('abort：冲突后 merge --abort 回到合并前', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    commitIn(repo, 'a.txt', 'base version', 'base');
    commitIn(e.path, 'a.txt', 'task version', 'task');

    const applied = await worktreeService.mergeApply(wt);
    expect(applied.entries[0]!.status).toBe('conflicted');
    await worktreeService.mergeAbort(wt);
    const pre = await worktreeService.mergePrecheck(wt);
    expect(pre.entries[0]!.mergeInProgress).toBe(false);
    expect(readFileSync(join(e.path, 'a.txt'), 'utf8')).toBe('task version'); // 回到任务版
    await worktreeService.cleanup(wt);
  });
});

describe('合流：闸口与直通', () => {
  it('脏检出：apply 报错条目；finalize 拒绝', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    commitIn(e.path, 'f.txt', 'committed', 'task');
    writeFileSync(join(e.path, 'dirty.txt'), 'uncommitted'); // 未提交改动

    const pre = await worktreeService.mergePrecheck(wt);
    expect(pre.dirty).toBe(true);
    expect(pre.mergeable).toBe(true); // 脏不阻断「可合流」判定（UI 先拦）

    const applied = await worktreeService.mergeApply(wt);
    expect(applied.entries[0]!.status).toBe('error');
    await expect(worktreeService.mergeFinalizeEntry(e)).rejects.toThrow('WORKTREE_MERGE_NOT_READY');
    // 清掉脏文件后可正常走完
    git(e.path, ['add', '.']);
    git(e.path, ['commit', '-m', 'dirty committed']);
    const { tip } = await worktreeService.mergeFinalizeEntry(e);
    await worktreeService.mergeCleanupEntry(e, tip);
  });

  it('无新增提交：noop / nothingToMerge，finalize 直接同步基线', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    const pre = await worktreeService.mergePrecheck(wt);
    expect(pre.nothingToMerge).toBe(true);
    expect(pre.mergeable).toBe(false);
    const applied = await worktreeService.mergeApply(wt);
    expect(applied.entries[0]!.status).toBe('noop');
    expect(applied.readyToFinalize).toBe(true);
    // head == baseTip → finalize 无动作幂等
    const { tip } = await worktreeService.mergeFinalizeEntry(e);
    expect(tip).toBe(branchTip(repo, 'main'));
    await worktreeService.cleanup(wt); // 无提交 → 分支随检出删
    expect(branchExists(repo, e.branch)).toBe(false);
  });

  it('检出分支被外部切走：precheck 标 branchSwitched，apply 拒绝', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    commitIn(e.path, 'g.txt', 'x', 'task');
    git(e.path, ['checkout', '-b', 'other']);
    const pre = await worktreeService.mergePrecheck(wt);
    expect(pre.entries[0]!.branchSwitched).toBe(true);
    expect(pre.mergeable).toBe(false);
    const applied = await worktreeService.mergeApply(wt);
    expect(applied.entries[0]!.status).toBe('error');
    await worktreeService.cleanup(wt);
  });
});

describe('中途迁移携带（carryChanges）', () => {
  it('tracked 修改打补丁 + untracked 复制 + gitignore 排除', async () => {
    const repo = await makeRepo();
    writeFileSync(join(repo, '.gitignore'), 'ignored.txt\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'ignore rule']);
    // 源仓脏态：改 tracked + 新 untracked + 新 ignored
    writeFileSync(join(repo, 'a.txt'), 'modified');
    writeFileSync(join(repo, 'new.txt'), 'brand new');
    writeFileSync(join(repo, 'ignored.txt'), 'secret');

    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    expect(readFileSync(join(e.path, 'a.txt'), 'utf8')).toBe('hello'); // 检出是干净的
    const { warnings } = await worktreeService.carryChanges(wt.entries);
    expect(warnings).toEqual([]);
    expect(readFileSync(join(e.path, 'a.txt'), 'utf8')).toBe('modified'); // 补丁已应用
    expect(readFileSync(join(e.path, 'new.txt'), 'utf8')).toBe('brand new'); // untracked 已复制
    expect(existsSync(join(e.path, 'ignored.txt'))).toBe(false); // gitignore 排除
    // 源仓改动原样保留（迁移是复制语义，不清源）
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('modified');
    await worktreeService.cleanup(wt);
  });

  it('apply 失败抛 MIGRATE_FAILED（补丁与检出内容错位）', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    // 人为制造错位：先在检出里把 a.txt 改成别的，再携带源仓对 a.txt 的修改
    writeFileSync(join(repo, 'a.txt'), 'source change\nline2');
    writeFileSync(join(e.path, 'a.txt'), 'totally different content that breaks context');
    await expect(worktreeService.carryChanges(wt.entries)).rejects.toThrow('WORKTREE_MIGRATE_FAILED');
    await worktreeService.cleanup(wt);
  });
});

describe('fork 隔离会话 = 开新方向（forkFrom）', () => {
  it('从父分支实时 tip 建新检出 + 未提交改动携带 + 父原样不动', async () => {
    const repo = await makeRepo();
    const { worktree: parent } = await worktreeService.create([repo], 'codex');
    const pe = parent.entries[0]!;
    const parentTip = commitIn(pe.path, 'p.txt', 'parent work', 'parent commit');
    // 父检出脏态：改 tracked + 新 untracked
    writeFileSync(join(pe.path, 'a.txt'), 'parent dirty');
    writeFileSync(join(pe.path, 'u.txt'), 'untracked');

    const fk = await worktreeService.forkFrom(parent, 'codex');
    const fe = fk.worktree.entries[0]!;
    expect(fe.branch).not.toBe(pe.branch);
    expect(fe.branch).toMatch(/^cs\//);
    expect(fe.managed).toBe(true);
    expect(fe.baseCommit).toBe(parentTip); // fork 产出从分叉点起计
    expect(fe.baseBranch).toBe('main'); // 合流目标继承
    expect(git(repo, ['config', `branch.${fe.branch}.base`])).toBe('main');
    // 新检出含父已提交工作 + 携带的脏改动
    expect(readFileSync(join(fe.path, 'p.txt'), 'utf8')).toBe('parent work');
    expect(readFileSync(join(fe.path, 'a.txt'), 'utf8')).toBe('parent dirty');
    expect(readFileSync(join(fe.path, 'u.txt'), 'utf8')).toBe('untracked');
    // 父原样不动（复制语义）
    expect(branchTip(repo, pe.branch)).toBe(parentTip);
    expect(readFileSync(join(pe.path, 'a.txt'), 'utf8')).toBe('parent dirty');
    // pathMap 生效路径翻译
    expect(fk.pathMap).toEqual([{ from: pe.path, to: fe.path }]);

    // 独立性：fork 里提交不进父分支
    commitIn(fe.path, 'f.txt', 'fork work', 'fork commit');
    expect(git(pe.path, ['status', '--porcelain'])).not.toContain('f.txt');
    // 清理独立：fork 有自有提交 → 分支保留；父无新增（相对各自 base）按各自账算
    await worktreeService.cleanup(parent);
    expect(branchExists(repo, pe.branch)).toBe(true); // 父有 1 提交未合 → 保留
    await worktreeService.cleanup(fk.worktree);
    expect(branchExists(repo, fe.branch)).toBe(true); // fork 有自有提交 → 保留
  });

  it('父检出丢失时仅从分支重建（跳过携带），fork 无自有提交清理删分支', async () => {
    const repo = await makeRepo();
    const { worktree: parent } = await worktreeService.create([repo], 'codex');
    const pe = parent.entries[0]!;
    commitIn(pe.path, 'p.txt', 'x', 'parent');
    await rm(pe.path, { recursive: true, force: true }); // 模拟用户手删父检出

    const fk = await worktreeService.forkFrom(parent, 'codex');
    const fe = fk.worktree.entries[0]!;
    expect(readFileSync(join(fe.path, 'p.txt'), 'utf8')).toBe('x'); // 分支内容在
    await worktreeService.cleanup(fk.worktree);
    expect(branchExists(repo, fe.branch)).toBe(false); // 无自有提交 → 随检出删
    await worktreeService.cleanup(parent);
  });

  it('多目录同仓父会话：fork 条目一一对应且共享同一新检出', async () => {
    const repo = await makeRepo();
    await mkdir(join(repo, 'pa'));
    await mkdir(join(repo, 'pb'));
    writeFileSync(join(repo, 'pa', 'x'), '1');
    writeFileSync(join(repo, 'pb', 'y'), '2');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'dirs']);
    const { worktree: parent } = await worktreeService.create([join(repo, 'pa'), join(repo, 'pb')], 'codex');

    const fk = await worktreeService.forkFrom(parent, 'codex');
    expect(fk.worktree.entries).toHaveLength(2);
    expect(fk.worktree.entries[0]!.path).toBe(fk.worktree.entries[1]!.path);
    expect(fk.worktree.entries.map((e) => e.relCwd).sort()).toEqual(['pa', 'pb']);
    expect(fk.pathMap).toHaveLength(2);
    // pathMap from/to 一一对应父/新检出的同相对位置
    const paMap = fk.pathMap.find((m) => m.from.endsWith(join('pa')))!;
    expect(paMap.to).toBe(join(fk.worktree.entries[0]!.path, 'pa'));
    await worktreeService.cleanup(fk.worktree);
    await worktreeService.cleanup(parent);
  });
});

describe('fork 降级：父任务分支已被删除（契约 369）', () => {
  it('降级为从源仓库当前状态起新隔离区：不阻断、内容与源 HEAD 一致、warnings 点名未携带、pathMap 正常', async () => {
    const repo = await makeRepo();
    const { worktree: parent } = await worktreeService.create([repo], 'codex');
    const pe = parent.entries[0]!;
    commitIn(pe.path, 'p.txt', 'parent work', 'parent commit'); // 父分支产出（将随分支删除丢失）
    const mainTip = branchTip(repo, 'main');
    // 删检出 + 删分支（git 不允许删仍被检出的分支，先摘检出）
    git(repo, ['worktree', 'remove', '--force', pe.path]);
    git(repo, ['branch', '-D', pe.branch]);

    const fk = await worktreeService.forkFrom(parent, 'codex');
    const fe = fk.worktree.entries[0]!;
    // 不阻断：新分支/新检出建成，基准 = 父条目 baseBranch（main）当前 tip
    expect(fe.branch).not.toBe(pe.branch);
    expect(fe.branch).toMatch(/^cs\//);
    expect(fe.baseCommit).toBe(mainTip);
    expect(fe.baseBranch).toBe('main'); // 合流目标沿用父条目记录
    expect(git(repo, ['config', `branch.${fe.branch}.base`])).toBe('main'); // config 双写链路复用
    expect(existsSync(fe.path)).toBe(true);
    // 内容 = 源仓库当前状态：父分支那笔提交未携带
    expect(readFileSync(join(fe.path, 'a.txt'), 'utf8')).toBe('hello');
    expect(existsSync(join(fe.path, 'p.txt'))).toBe(false);
    // 降级警告如实点名（分支名 + 未携带语义）
    expect(fk.warnings.some((w) => w.includes(pe.branch) && w.includes('未携带'))).toBe(true);
    // pathMap 正常翻译
    expect(fk.pathMap).toEqual([{ from: pe.path, to: fe.path }]);
    await worktreeService.cleanup(fk.worktree);
  });

  it('多仓混合：分支在的仓正常 fork（含父提交），分支删的仓独立降级', async () => {
    const repoA = await makeRepo();
    const repoB = await makeRepo();
    const { worktree: parent } = await worktreeService.create([repoA, repoB], 'codex');
    const pea = parent.entries.find((e) => e.sourceRepo === repoA)!;
    const peb = parent.entries.find((e) => e.sourceRepo === repoB)!;
    const tipA = commitIn(pea.path, 'p.txt', 'work A', 'parent A');
    commitIn(peb.path, 'p.txt', 'work B', 'parent B');
    // 只删 B 仓的分支（B 仓降级，A 仓正常）
    git(repoB, ['worktree', 'remove', '--force', peb.path]);
    git(repoB, ['branch', '-D', peb.branch]);

    const fk = await worktreeService.forkFrom(parent, 'codex');
    const fea = fk.worktree.entries.find((e) => e.sourceRepo === repoA)!;
    const feb = fk.worktree.entries.find((e) => e.sourceRepo === repoB)!;
    // A 仓正常 fork：含父提交、baseCommit = 父 tip
    expect(fea.baseCommit).toBe(tipA);
    expect(readFileSync(join(fea.path, 'p.txt'), 'utf8')).toBe('work A');
    // B 仓降级：baseCommit = main tip、不含父提交
    expect(feb.baseCommit).toBe(branchTip(repoB, 'main'));
    expect(existsSync(join(feb.path, 'p.txt'))).toBe(false);
    expect(readFileSync(join(feb.path, 'a.txt'), 'utf8')).toBe('hello');
    // 恰好一条降级警告且点名 B 仓（repoRoot 取自 git porcelain 输出 = 正斜杠口径）
    expect(fk.warnings).toHaveLength(1);
    expect(toPosix(fk.warnings[0]!)).toContain(toPosix(repoB));
    // pathMap 两仓齐备
    expect(fk.pathMap).toHaveLength(2);
    await worktreeService.cleanup(fk.worktree);
    await worktreeService.cleanup(parent);
  });

  it('父分支删除且源仓库目录也没了 → 仍抛 WORKTREE_SOURCE_MISSING（无基可降）', async () => {
    const repo = await makeRepo();
    const { worktree: parent } = await worktreeService.create([repo], 'codex');
    const pe = parent.entries[0]!;
    git(repo, ['worktree', 'remove', '--force', pe.path]);
    git(repo, ['branch', '-D', pe.branch]);
    const moved = `${repo}-gone`;
    await rename(repo, moved);
    try {
      await expect(worktreeService.forkFrom(parent, 'codex')).rejects.toThrow(/WORKTREE_SOURCE_MISSING/);
    } finally {
      await rename(moved, repo);
    }
  });
});

describe('源目录脏重叠预检与自动 stash（baseDirtyFiles / baseAutoStashFiles）', () => {
  it('纯修改型重叠：预检进 baseAutoStashFiles 且 mergeable=true；行级冲突 finalize 全回滚；提交后放行', async () => {
    const repo = await makeRepo();
    git(repo, ['config', 'core.autocrlf', 'false']); // 行尾稳定（本机全局 autocrlf=true 会在 ff 检出时转 CRLF）
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    const before = branchTip(repo, 'main');
    commitIn(e.path, 'a.txt', 'task version', 'task edits a'); // 合流会触及 a.txt
    writeFileSync(join(repo, 'a.txt'), 'user local dirty'); // 源目录同文件未提交

    const pre = await worktreeService.mergePrecheck(wt);
    // 纯修改型重叠不再阻断：进自动 stash 通道披露位，硬阻断位为空。
    expect(pre.entries[0]!.baseAutoStashFiles).toEqual(['a.txt']);
    expect(pre.entries[0]!.baseDirtyFiles).toBeUndefined();
    expect(pre.mergeable).toBe(true);

    // 单行文件双方都改 = 行级真冲突 → finalize 自动 stash → ff → apply 冲突 →
    // 全回滚：ref 不动、用户改动字节级复原、stash 栈干净。
    await expect(worktreeService.mergeFinalizeEntry(e)).rejects.toThrow(/行级冲突/);
    expect(branchTip(repo, 'main')).toBe(before);
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('user local dirty');
    expect(git(repo, ['status', '--porcelain'])).toMatch(/^\s*M a\.txt$/); // 测试 helper 整段 trim 吃掉前导空格
    expect(git(repo, ['stash', 'list'])).toBe('');

    // 源目录提交掉脏改动后放行
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'user local work']);
    const pre2 = await worktreeService.mergePrecheck(wt);
    expect(pre2.entries[0]!.baseDirtyFiles).toBeUndefined();
    expect(pre2.entries[0]!.baseAutoStashFiles).toBeUndefined();
    expect(pre2.mergeable).toBe(true);
    // 基线已前进 → 走 worktree 内 merge 正常链路
    const applied = await worktreeService.mergeApply(wt);
    expect(['merged', 'conflicted', 'ready']).toContain(applied.entries[0]!.status);
    if (applied.entries[0]!.status === 'conflicted') {
      writeFileSync(join(e.path, 'a.txt'), 'resolved');
      git(e.path, ['add', 'a.txt']);
      git(e.path, ['commit', '--no-edit']);
    }
    const { tip } = await worktreeService.mergeFinalizeEntry(e);
    await worktreeService.mergeCleanupEntry(e, tip);
  });

  it('行级不相交的修改型重叠：自动收起 → ff → 恢复，双方改动都保住且 stash 栈干净', async () => {
    const repo = await makeRepo();
    git(repo, ['config', 'core.autocrlf', 'false']); // 行尾稳定
    // a.txt 扩成多行：任务改首行，用户改末行（行级不相交，3-way 可干净合并）。
    writeFileSync(join(repo, 'a.txt'), 'l1\nl2\nl3\nl4\nl5\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'multi-line']);
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    commitIn(e.path, 'a.txt', 'TASK\nl2\nl3\nl4\nl5\n', 'task edits l1');
    writeFileSync(join(repo, 'a.txt'), 'l1\nl2\nl3\nl4\nUSER\n'); // 源目录未提交改动

    const pre = await worktreeService.mergePrecheck(wt);
    expect(pre.entries[0]!.baseAutoStashFiles).toEqual(['a.txt']);
    expect(pre.mergeable).toBe(true);

    const fin = await worktreeService.mergeFinalizeEntry(e);
    expect(fin.autoStashed).toEqual(['a.txt']);
    expect(branchTip(repo, 'main')).toBe(fin.tip); // 基线已前进
    // 双方改动都在：合流内容 + 用户未提交改动（文件仍保持脏态，内容归用户处置）
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('TASK\nl2\nl3\nl4\nUSER\n');
    expect(git(repo, ['status', '--porcelain'])).toMatch(/^\s*M a\.txt$/); // helper trim 吃掉前导空格
    expect(git(repo, ['stash', 'list'])).toBe(''); // 验证干净后已 drop，不残留
    await worktreeService.mergeCleanupEntry(e, fin.tip);
  });

  it('类型对撞（合流新增 ∩ 源目录未跟踪同名文件）维持手动阻断，现场零改动', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    const before = branchTip(repo, 'main');
    commitIn(e.path, 'new.txt', 'task adds', 'task');
    writeFileSync(join(repo, 'new.txt'), 'user untracked'); // 同名未跟踪文件

    const pre = await worktreeService.mergePrecheck(wt);
    expect(pre.entries[0]!.baseDirtyFiles).toEqual(['new.txt']);
    expect(pre.entries[0]!.baseAutoStashFiles).toBeUndefined();
    expect(pre.mergeable).toBe(false);
    await expect(worktreeService.mergeFinalizeEntry(e)).rejects.toThrow(/类型对撞/);
    // 零改动：ref 不动、未跟踪文件原样、stash 栈未被动过
    expect(branchTip(repo, 'main')).toBe(before);
    expect(readFileSync(join(repo, 'new.txt'), 'utf8')).toBe('user untracked');
    expect(git(repo, ['stash', 'list'])).toBe('');
    await worktreeService.cleanup(wt);
  });

  it('用户侧删除 ∩ 合流修改 = 类型对撞（modify/delete），维持手动阻断', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    commitIn(e.path, 'a.txt', 'task version', 'task edits a');
    git(repo, ['rm', '-q', 'a.txt']); // 源目录已暂存删除（xy = 'D '）

    const pre = await worktreeService.mergePrecheck(wt);
    expect(pre.entries[0]!.baseDirtyFiles).toEqual(['a.txt']);
    expect(pre.entries[0]!.baseAutoStashFiles).toBeUndefined();
    expect(pre.mergeable).toBe(false);
    await worktreeService.cleanup(wt);
  });

  it('不重叠的源目录脏改动不阻断', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    commitIn(e.path, 'new-task.txt', 'task', 'task');
    writeFileSync(join(repo, 'other.txt'), 'dirty but unrelated');

    const pre = await worktreeService.mergePrecheck(wt);
    expect(pre.entries[0]!.baseDirtyFiles).toBeUndefined();
    expect(pre.entries[0]!.baseAutoStashFiles).toBeUndefined();
    expect(pre.mergeable).toBe(true);
    const { tip } = await worktreeService.mergeFinalizeEntry(e); // 不重叠 → ff 直接成功
    expect(branchTip(repo, 'main')).toBe(tip);
    await worktreeService.mergeCleanupEntry(e, tip);
  });

  it('基线超前分叉：base 独走的新增/修改文件脏在源目录不算重叠（两点 diff 反向 D/M 假阻断回归）', async () => {
    const repo = await makeRepo();
    git(repo, ['config', 'core.autocrlf', 'false']); // 行尾稳定（本机全局 autocrlf=true 会在 ff 检出时转 CRLF）
    // 分叉前底子：a.txt 多行（任务改首行、用户改末行，行级不相交）+ base 稍后会改的文件
    writeFileSync(join(repo, 'a.txt'), 'l1\nl2\nl3\nl4\nl5\n');
    writeFileSync(join(repo, 'base-changed.txt'), 'v1\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'fork base']);
    const { worktree: wt } = await worktreeService.create([repo], 'codex'); // 分叉点
    const e = wt.entries[0]!;
    commitIn(e.path, 'a.txt', 'TASK\nl2\nl3\nl4\nl5\n', 'task edits l1'); // 分支自身改动
    // 分叉后基线独走：新增 base-new.txt（两点 diff 反向呈 D）+ 改 base-changed.txt（反向 M）
    commitIn(repo, 'base-new.txt', 'base adds\n', 'base adds file');
    commitIn(repo, 'base-changed.txt', 'v2\n', 'base edits file');
    // 源目录脏：a.txt 未暂存（真重叠，自动通道）；base 独走文件也脏——未暂存 + 已暂存
    // 各一（旧两点口径会把它们虚拟成「合流删除 ∩ 脏」「合流修改 ∩ 已暂存」双重误阻断）。
    writeFileSync(join(repo, 'a.txt'), 'l1\nl2\nl3\nl4\nUSER\n');
    writeFileSync(join(repo, 'base-new.txt'), 'user dirty on base-added\n');
    writeFileSync(join(repo, 'base-changed.txt'), 'user staged content\n');
    git(repo, ['add', 'base-changed.txt']);

    const pre = await worktreeService.mergePrecheck(wt);
    expect(pre.entries[0]!.baseMoved).toBe(true); // 基线确已超前（分叉态成立）
    expect(pre.entries[0]!.baseAutoStashFiles).toEqual(['a.txt']); // 只剩分支自身改动 ∩ 脏
    expect(pre.entries[0]!.baseDirtyFiles).toBeUndefined(); // base 独走文件一概不算重叠
    expect(pre.mergeable).toBe(true);

    // 全链路走通：apply 追平基线 → finalize 自动通道只收 a.txt → ff → 恢复。
    const applied = await worktreeService.mergeApply(wt);
    expect(['merged', 'ready']).toContain(applied.entries[0]!.status);
    const fin = await worktreeService.mergeFinalizeEntry(e);
    expect(fin.autoStashed).toEqual(['a.txt']);
    expect(branchTip(repo, 'main')).toBe(fin.tip);
    // 三方现场全保住：合流内容 + 用户未暂存改动 + base 独走文件的脏态/暂存态原样。
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('TASK\nl2\nl3\nl4\nUSER\n');
    expect(readFileSync(join(repo, 'base-new.txt'), 'utf8')).toBe('user dirty on base-added\n');
    expect(readFileSync(join(repo, 'base-changed.txt'), 'utf8')).toBe('user staged content\n');
    const st = git(repo, ['status', '--porcelain']);
    expect(st).toMatch(/M a\.txt/);
    expect(st).toMatch(/^M {2}base-changed\.txt$/m); // 暂存态未被碰（不在合流触及集内）
    expect(st).toMatch(/M base-new\.txt/);
    expect(git(repo, ['stash', 'list'])).toBe('');
    await worktreeService.mergeCleanupEntry(e, fin.tip);
  });
});

describe('自动 stash 通道的数据安全加固（暂存态 / 字面量路径 / ignored / 未跟踪目录）', () => {
  it('已暂存改动（M ）不进自动通道：手动阻断，暂存态绝不被静默降级为未暂存', async () => {
    const repo = await makeRepo();
    git(repo, ['config', 'core.autocrlf', 'false']);
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    const before = branchTip(repo, 'main');
    commitIn(e.path, 'a.txt', 'task version', 'task edits a');
    writeFileSync(join(repo, 'a.txt'), 'user staged');
    git(repo, ['add', 'a.txt']); // 已暂存（xy = 'M '）

    const pre = await worktreeService.mergePrecheck(wt);
    expect(pre.entries[0]!.baseDirtyFiles).toEqual(['a.txt']); // 归 hard，不进 autoStash
    expect(pre.entries[0]!.baseAutoStashFiles).toBeUndefined();
    expect(pre.mergeable).toBe(false);

    await expect(worktreeService.mergeFinalizeEntry(e)).rejects.toThrow(/类型对撞/);
    expect(branchTip(repo, 'main')).toBe(before);
    // 暂存态原样：内容不变 + 仍在 index（`M  ` 双空格 = 已暂存，未被降级成 ` M`）
    expect(git(repo, ['status', '--porcelain'])).toBe('M  a.txt');
    expect(git(repo, ['stash', 'list'])).toBe('');
    await worktreeService.cleanup(wt);
  });

  it('含 glob 元字符的路径（[ ]）按字面量处置：回滚绝不误删同名兄弟文件', async () => {
    const repo = await makeRepo();
    git(repo, ['config', 'core.autocrlf', 'false']);
    // 兄弟文件 a1.txt（已跟踪、干净）与合流新增的 a[1].txt 互为 glob 陷阱。
    writeFileSync(join(repo, 'a1.txt'), 'sibling-committed\n');
    writeFileSync(join(repo, 'c.txt'), 'BASE-C\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'add sibling + c']);
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    const before = branchTip(repo, 'main');
    // 任务分支：新增 a[1].txt + 改 c.txt（制造一个行级冲突以触发回滚）
    writeFileSync(join(e.path, 'a[1].txt'), 'MERGED-BRACKET\n');
    commitIn(e.path, 'c.txt', 'TASK-C\n', 'task: add bracket + edit c');
    // 源目录：c.txt 同行冲突（触发 rollback），a1.txt 保持干净
    writeFileSync(join(repo, 'c.txt'), 'USER-C\n');

    const pre = await worktreeService.mergePrecheck(wt);
    expect(pre.entries[0]!.baseAutoStashFiles).toEqual(['c.txt']);
    await expect(worktreeService.mergeFinalizeEntry(e)).rejects.toThrow(/行级冲突/);
    expect(branchTip(repo, 'main')).toBe(before);
    // 关键：回滚的 `rm a[1].txt` 若不按字面量会把兄弟 a1.txt 一并删除（数据丢失）。
    expect(existsSync(join(repo, 'a1.txt'))).toBe(true);
    expect(readFileSync(join(repo, 'a1.txt'), 'utf8')).toBe('sibling-committed\n');
    expect(readFileSync(join(repo, 'c.txt'), 'utf8')).toBe('USER-C\n'); // 用户改动复原
    expect(git(repo, ['stash', 'list'])).toBe('');
    await worktreeService.cleanup(wt);
  });

  it('合流新增 ∩ 源目录被 .gitignore 忽略的同名文件：阻断（ff 会静默覆盖且无 stash 兜底）', async () => {
    const repo = await makeRepo();
    git(repo, ['config', 'core.autocrlf', 'false']);
    writeFileSync(join(repo, '.gitignore'), 'build/\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'ignore build']);
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    const before = branchTip(repo, 'main');
    // 任务分支强制加入一个被忽略目录下的文件（tracked）
    mkdirSync(join(e.path, 'build'), { recursive: true });
    writeFileSync(join(e.path, 'build', 'out.js'), 'TRACKED-OUT\n');
    git(e.path, ['add', '-f', 'build/out.js']);
    git(e.path, ['commit', '-m', 'task adds ignored-path file']);
    // 源目录：同名被忽略文件（git status 看不到）
    mkdirSync(join(repo, 'build'), { recursive: true });
    writeFileSync(join(repo, 'build', 'out.js'), 'USER-IGNORED\n');

    const pre = await worktreeService.mergePrecheck(wt);
    expect(pre.entries[0]!.baseDirtyFiles).toEqual(['build/out.js']);
    expect(pre.entries[0]!.baseAutoStashFiles).toBeUndefined();
    expect(pre.mergeable).toBe(false);
    await expect(worktreeService.mergeFinalizeEntry(e)).rejects.toThrow(/类型对撞/);
    expect(branchTip(repo, 'main')).toBe(before);
    expect(readFileSync(join(repo, 'build', 'out.js'), 'utf8')).toBe('USER-IGNORED\n'); // 未被覆盖
    await worktreeService.cleanup(wt);
  });

  it('合流新增 ∩ 源目录同名空目录：阻断（git 全程不报空目录，旧全树 ignored 扫描只列文件恒漏检）', async () => {
    // 区分度锚点（契约 203）：旧实现用 `ls-files --others --ignored` 判定「新增 ∩ 磁盘存在」，
    // 而 git 从不上报空目录，旧实现必然放行 → 本用例在旧实现下红；新实现逐候选 lstat 探测，
    // 空目录也按「存在」fail-closed 阻断（git checkout 新增文件遇同名空目录的行为不可依赖，
    // 绝不把用户数据安全押在它上面）。
    const repo = await makeRepo();
    git(repo, ['config', 'core.autocrlf', 'false']);
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    const before = branchTip(repo, 'main');
    commitIn(e.path, 'x', 'MERGED-X\n', 'task adds file x');
    // 源目录：同路径上空目录（status 看不到、ls-files 不列，只有 lstat 能发现）
    mkdirSync(join(repo, 'x'));

    const pre = await worktreeService.mergePrecheck(wt);
    expect(pre.entries[0]!.baseDirtyFiles).toEqual(['x']);
    expect(pre.entries[0]!.baseAutoStashFiles).toBeUndefined();
    expect(pre.mergeable).toBe(false);
    await expect(worktreeService.mergeFinalizeEntry(e)).rejects.toThrow(/类型对撞/);
    expect(branchTip(repo, 'main')).toBe(before);
    await worktreeService.cleanup(wt);
  });

  it('未跟踪目录内的同名文件（status 目录形 ?? dir/）：-uall 展开为文件形，阻断', async () => {
    const repo = await makeRepo();
    git(repo, ['config', 'core.autocrlf', 'false']);
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    const before = branchTip(repo, 'main');
    mkdirSync(join(e.path, 'dir'), { recursive: true });
    writeFileSync(join(e.path, 'dir', 'inside.txt'), 'MERGED\n');
    commitIn(e.path, 'dir/inside.txt', 'MERGED\n', 'task adds dir/inside');
    // 源目录：未跟踪目录 dir/ 内有同名文件（porcelain 默认只报 `?? dir/`）
    mkdirSync(join(repo, 'dir'), { recursive: true });
    writeFileSync(join(repo, 'dir', 'inside.txt'), 'USER-UNTRACKED\n');

    const pre = await worktreeService.mergePrecheck(wt);
    expect(pre.entries[0]!.baseDirtyFiles).toEqual(['dir/inside.txt']);
    expect(pre.mergeable).toBe(false);
    await worktreeService.cleanup(wt);
  });

  it('用户已有自己的 stash 条目：自动通道只动自己的条目，绝不误删/误应用用户条目', async () => {
    const repo = await makeRepo();
    git(repo, ['config', 'core.autocrlf', 'false']);
    // a.txt 扩成多行（在 create 之前提交，保证基线不被推进）
    writeFileSync(join(repo, 'a.txt'), 'l1\nl2\nl3\nl4\nl5\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'multi-line']);
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    // 用户先压一条自己的 stash（无关文件；stash 不动分支 tip）
    writeFileSync(join(repo, 'wip.txt'), 'user wip\n');
    git(repo, ['add', 'wip.txt']);
    git(repo, ['stash', 'push', '-m', 'user-wip', '--', 'wip.txt']);
    expect(git(repo, ['stash', 'list'])).toContain('user-wip');
    // 任务改首行、用户改末行（行级不相交 → 自动通道干净放行）
    commitIn(e.path, 'a.txt', 'TASK\nl2\nl3\nl4\nl5\n', 'task edits l1');
    writeFileSync(join(repo, 'a.txt'), 'l1\nl2\nl3\nl4\nUSER\n');

    const fin = await worktreeService.mergeFinalizeEntry(e);
    expect(fin.autoStashed).toEqual(['a.txt']);
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('TASK\nl2\nl3\nl4\nUSER\n');
    // 用户条目仍在（hash 寻址 + marker 定位，未被 drop 误删）
    expect(git(repo, ['stash', 'list'])).toContain('user-wip');
    await worktreeService.mergeCleanupEntry(e, fin.tip);
  });

  it('崩溃残留扫描：只点名带 marker 的条目，用户自己的 stash 不误报', async () => {
    const repo = await makeRepo();
    git(repo, ['config', 'core.autocrlf', 'false']);
    // 用户自己的 stash（无 marker）
    writeFileSync(join(repo, 'mine.txt'), 'user own\n');
    git(repo, ['add', 'mine.txt']);
    git(repo, ['stash', 'push', '-m', 'user-own', '--', 'mine.txt']);
    // 模拟崩溃残留：带 marker 的条目（push 成功但 apply 前被杀）
    writeFileSync(join(repo, 'a.txt'), 'residue content\n');
    git(repo, ['stash', 'push', '-m', 'cyberslots-merge aabbccdd→11223344', '--', 'a.txt']);

    const residues = await worktreeService.stashResidues([repo]);
    expect(residues).toHaveLength(1);
    expect(residues[0]!.entries).toHaveLength(1); // 只有带 marker 的那条
    expect(residues[0]!.entries[0]!.subject).toContain('cyberslots-merge');
    // 无残留的仓库返回空（不误报）
    const clean = await makeRepo();
    expect(await worktreeService.stashResidues([clean])).toEqual([]);
    // 重复仓库去重（同 repoRoot 只扫一次）
    expect((await worktreeService.stashResidues([repo, repo]))).toHaveLength(1);
  });
});

describe('外部合并检测（用户在自己的 git 工具里合过了）', () => {
  it('precheck 标 alreadyMerged + nothingToMerge；apply noop；finalize 幂等；cleanup 删分支', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    const taskTip = commitIn(e.path, 'x.txt', 'task work', 'task');
    // 外部合并：在源仓直接 ff main 到任务分支（等价于用户在 git GUI 里 merge）
    git(repo, ['merge', '--ff-only', e.branch]);
    expect(branchTip(repo, 'main')).toBe(taskTip);

    const pre = await worktreeService.mergePrecheck(wt);
    expect(pre.entries[0]!.alreadyMerged).toBe(true);
    expect(pre.nothingToMerge).toBe(true);
    expect(pre.mergeable).toBe(false);

    const applied = await worktreeService.mergeApply(wt);
    expect(applied.entries[0]!.status).toBe('noop');

    // finalize 幂等：不做 ff（基线已含任务分支），返回基线 tip
    const { tip } = await worktreeService.mergeFinalizeEntry(e);
    expect(tip).toBe(taskTip);
    await worktreeService.mergeCleanupEntry(e, tip);
    expect(branchExists(repo, e.branch)).toBe(false);
  });
});

describe('错误类型化', () => {
  it('WorktreeError code 入 message 前缀（IPC 序列化识别）', () => {
    expect(new WorktreeError('MERGE_NOT_READY', 'x').message).toBe('WORKTREE_MERGE_NOT_READY: x');
  });
});

describe('合流后不清理、回头删会话', () => {
  it('分支已并入基线：precheckDelete 标 merged，cleanup 连分支一起删', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    commitIn(e.path, 'm.txt', 'merged work', 'task');
    const { tip } = await worktreeService.mergeFinalizeEntry(e); // 合流但保留 worktree 继续工作

    const pre = await worktreeService.precheckDelete(wt);
    expect(pre.entries[0]!.commitsAhead).toBe(1);
    expect(pre.entries[0]!.merged).toBe(true);
    expect(pre.hasCommits).toBe(false); // 已并入基线 → 不再提示「保留分支」

    await worktreeService.cleanup(wt);
    expect(existsSync(e.path)).toBe(false);
    expect(branchExists(repo, e.branch)).toBe(false); // 僵尸分支不留
    expect(branchTip(repo, 'main')).toBe(tip);
  });
});

describe('轻量待合流探测（pendingSummary，筛选数据源）', () => {
  it('无新增提交 → ahead 0；提交后 ahead 计数；外部并入基线后回落 0', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;

    expect(await worktreeService.pendingSummary(wt)).toEqual({ ahead: 0, merging: false, dirty: false });

    commitIn(e.path, 'x.txt', 'task-1', 'task 1');
    commitIn(e.path, 'y.txt', 'task-2', 'task 2');
    expect(await worktreeService.pendingSummary(wt)).toEqual({ ahead: 2, merging: false, dirty: false });

    // 外部合并（用户在自己的 git 工具里合过了）→ 不再算待合流
    git(repo, ['merge', '--ff-only', e.branch]);
    expect(await worktreeService.pendingSummary(wt)).toEqual({ ahead: 0, merging: false, dirty: false });

    await worktreeService.cleanup(wt);
  });

  it('未提交改动（含 untracked）→ dirty true；提交后回落 false', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;

    // 改 tracked + 新增 untracked，均不提交 → dirty true、ahead 仍 0
    writeFileSync(join(e.path, 'a.txt'), 'changed');
    writeFileSync(join(e.path, 'new.txt'), 'untracked');
    expect(await worktreeService.pendingSummary(wt)).toEqual({ ahead: 0, merging: false, dirty: true });

    commitIn(e.path, 'a.txt', 'changed again', 'task');
    expect(await worktreeService.pendingSummary(wt)).toEqual({ ahead: 1, merging: false, dirty: false });

    await worktreeService.cleanup(wt);
  });

  it('合并进行中（MERGE_HEAD）→ merging true；abort 后回落', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    // 基线与任务分支改同一文件造冲突
    commitIn(repo, 'a.txt', 'base v2', 'base move');
    commitIn(e.path, 'a.txt', 'task v2', 'task work');
    try {
      git(e.path, ['merge', 'main']);
    } catch { /* 冲突 exit 1 预期内 */ }

    const during = await worktreeService.pendingSummary(wt);
    expect(during.merging).toBe(true);
    expect(during.ahead).toBe(1);

    git(e.path, ['merge', '--abort']);
    expect((await worktreeService.pendingSummary(wt)).merging).toBe(false);
    // 收尾不走红线 finalize（基线已前进且未并回任务分支，闸口正确拒绝）；
    // 直接拆检出+删分支即可（临时仓库，不影响其它用例）。
    git(repo, ['worktree', 'remove', '--force', e.path]);
    git(repo, ['branch', '-D', e.branch]);
  });

  it('存在未提交改动（修改/新增未跟踪文件）→ dirty true；提交后回落 false', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;

    // 干净检出
    expect(await worktreeService.pendingSummary(wt)).toEqual({ ahead: 0, merging: false, dirty: false });

    // 修改既有文件（未提交）
    writeFileSync(join(e.path, 'a.txt'), 'dirty content', 'utf8');
    expect((await worktreeService.pendingSummary(wt)).dirty).toBe(true);

    // 提交后变干净
    commitIn(e.path, 'a.txt', 'clean commit', 'commit dirty');
    expect((await worktreeService.pendingSummary(wt)).dirty).toBe(false);

    // 新增未跟踪文件
    writeFileSync(join(e.path, 'untracked.txt'), 'untracked content', 'utf8');
    expect((await worktreeService.pendingSummary(wt)).dirty).toBe(true);

    await worktreeService.cleanup(wt);
  });
});

describe('程序化快速提交（quickCommit，「立即提交」按钮）', () => {
  it('脏文件全量暂存提交（tracked 修改 + untracked 新增），返回短哈希；干净时 noop', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;

    // 干净 → noop
    expect(await worktreeService.quickCommit(wt, 't')).toEqual([
      { sourceRepo: e.sourceRepo, branch: e.branch, status: 'noop' },
    ]);

    // tracked 修改 + untracked 新增 + gitignore 排除项不入
    writeFileSync(join(e.path, 'a.txt'), 'modified');
    writeFileSync(join(e.path, 'new.txt'), 'brand new');
    const rows = await worktreeService.quickCommit(wt, 'feat: 我的提交标题');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe('done');
    expect(rows[0]!.hash).toBeTruthy();

    // 提交落在任务分支上，标题即用户指定值；工作树干净
    expect(git(e.path, ['log', '-1', '--pretty=%s'])).toBe('feat: 我的提交标题');
    expect(git(e.path, ['status', '--porcelain'])).toBe('');
    expect(git(repo, ['log', '-1', '--pretty=%s', 'main'])).toBe('init'); // 基线不动

    const { tip } = await worktreeService.mergeFinalizeEntry(e);
    await worktreeService.mergeCleanupEntry(e, tip);
    expect(git(repo, ['log', '-1', '--pretty=%s', 'main'])).toBe('feat: 我的提交标题');
  });

  it('worktree 旧快照缺钩子脚本（pre-commit 必挂）时 --no-verify 照常提交', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;

    // 模拟真实事故：pre-commit 钩子引用 worktree 快照里不存在的脚本
    //（scripts/lint-guard.mjs 后来在主仓新增，旧 worktree 没有 → MODULE_NOT_FOUND）
    const hooksDir = git(e.path, ['rev-parse', '--git-common-dir']).trim() + '/hooks';
    writeFileSync(
      join(hooksDir, 'pre-commit'),
      '#!/bin/sh\nnode scripts/definitely-missing-in-old-snapshot.mjs\n',
      { mode: 0o755 },
    );
    try {
      writeFileSync(join(e.path, 'a.txt'), 'modified');
      const rows = await worktreeService.quickCommit(wt, 'fix: 钩子挡不住的提交');
      expect(rows[0]!.status).toBe('done'); // 去掉 --no-verify → 钩子非零退出 → error 变红
      expect(git(e.path, ['log', '-1', '--pretty=%s'])).toBe('fix: 钩子挡不住的提交');
      expect(git(e.path, ['status', '--porcelain'])).toBe('');
    } finally {
      await rm(join(hooksDir, 'pre-commit'), { force: true });
    }

    await worktreeService.cleanup(wt);
  });
});

describe('共享依赖软链不算未提交产出（node_modules symlink 合流阻断回归）', () => {
  /** 带 package.json + lockfile + .gitignore(node_modules/) 且已装依赖的仓库：
   *  create 时 linkSharedDeps 会把源仓 node_modules 软链进隔离检出。 */
  async function makePkgRepo(): Promise<string> {
    const repo = await makeRepo();
    writeFileSync(join(repo, 'package.json'), '{"name":"t","version":"1.0.0"}');
    writeFileSync(join(repo, 'package-lock.json'), '{"name":"t","lockfileVersion":3}');
    writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'pkg']);
    mkdirSync(join(repo, 'node_modules'));
    writeFileSync(join(repo, 'node_modules', 'marker.txt'), 'shared-deps');
    return repo;
  }

  it('检出仅挂自建软链：precheck 不脏、apply 不拦、finalize/cleanup 直通', async () => {
    const repo = await makePkgRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    expect(lstatSync(join(e.path, 'node_modules')).isSymbolicLink()).toBe(true);
    // git 裸口径下：POSIX 软链不会被 `node_modules/`（尾斜杠）忽略；Windows junction 被 git 当作目录忽略
    if (process.platform === 'win32') {
      expect(git(e.path, ['status', '--porcelain'])).toMatch(/^(?:\?\? node_modules\/)?$/);
    } else {
      expect(git(e.path, ['status', '--porcelain'])).toBe('?? node_modules');
    }
    // 但合流链路全程不得把它当未提交产出
    writeFileSync(join(e.path, 'task.txt'), 'work');
    git(e.path, ['add', 'task.txt']); // 定点 add：AI/用户 `git add .` 误收软链属另一层危害，由类型对撞闸兜底
    git(e.path, ['commit', '-m', 'task']);
    const pre = await worktreeService.mergePrecheck(wt);
    expect(pre.dirty).toBe(false);
    expect(pre.entries[0]!.dirtyFiles).toEqual([]);
    const applied = await worktreeService.mergeApply(wt);
    expect(applied.entries[0]!.status).toBe('ready');
    const { tip } = await worktreeService.mergeFinalizeEntry(e);
    expect(branchTip(repo, 'main')).toBe(tip);
    await expect(worktreeService.mergeCleanupEntry(e, tip)).resolves.toBe('removed');
    expect(branchExists(repo, e.branch)).toBe(false);
    expect(existsSync(join(repo, 'node_modules', 'marker.txt'))).toBe(true); // 源仓依赖未被穿透
  });

  it('quickCommit 收编真实改动但绝不收软链：提交树无 node_modules，软链保持未跟踪不卡 finalize', async () => {
    const repo = await makePkgRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    writeFileSync(join(e.path, 'real.txt'), 'real work');
    const rows = await worktreeService.quickCommit(wt, 'feat: 收编');
    expect(rows[0]!.status).toBe('done');
    // 软链入树 = 合流把 node_modules symlink 写进基线的灾难口子，必须封死
    expect(git(e.path, ['ls-tree', '-r', '--name-only', 'HEAD'])).not.toContain('node_modules');
    expect(git(e.path, ['ls-tree', '-r', '--name-only', 'HEAD'])).toContain('real.txt');
    // 软链保持未入库且不阻断收尾（Windows junction 命中 node_modules/ 时 porcelain 为空）
    if (process.platform === 'win32') {
      expect(git(e.path, ['status', '--porcelain'])).toMatch(/^(?:\?\? node_modules\/)?$/);
    } else {
      expect(git(e.path, ['status', '--porcelain'])).toBe('?? node_modules');
    }
    const { tip } = await worktreeService.mergeFinalizeEntry(e);
    await worktreeService.mergeCleanupEntry(e, tip);
    expect(readFileSync(join(repo, 'real.txt'), 'utf8')).toBe('real work');
  });

  it('检出除软链外无改动：quickCommit 判 noop（不制造空提交）', async () => {
    const repo = await makePkgRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    const before = git(e.path, ['rev-parse', 'HEAD']);
    expect(await worktreeService.quickCommit(wt, 't')).toEqual([{ sourceRepo: e.sourceRepo, branch: e.branch, status: 'noop' }]);
    expect(git(e.path, ['rev-parse', 'HEAD'])).toBe(before);
    await worktreeService.cleanup(wt);
  });
});

describe("carryChanges trim 回归", () => {
  it("diff 尾部空上下文行不被 trim（corrupt patch 回归）", async () => {
    const repo = await makeRepo();
    git(repo, ["config", "core.autocrlf", "false"]);
    writeFileSync(join(repo, "a.txt"), "hello\nline2\n\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "blank tail"]);
    writeFileSync(join(repo, "a.txt"), "hello\nCHANGED\n\n");
    const { worktree: wt } = await worktreeService.create([repo], "codex");
    await worktreeService.carryChanges(wt.entries);
    expect(readFileSync(join(wt.entries[0]!.path, "a.txt"), "utf8")).toBe("hello\nCHANGED\n\n");
    await worktreeService.cleanup(wt);
  });
});

describe('mergePrecheck 单飞 / 写世代 / 并发与 repoMutex 回收', () => {
  it('共享检出的两条会话（含逆序 entries 与尾斜杠）合并为同一次在途 precheck；落定后不缓存（外部提交立即可见）', async () => {
    const repoA = await makeRepo();
    const repoB = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repoA, repoB], 'codex');
    const [eA, eB] = wt.entries;
    commitIn(eA!.path, 'a1.txt', 'v1', 'task A');
    commitIn(eB!.path, 'b1.txt', 'v1', 'task B');

    const wtVariant = {
      branch: wt.branch,
      entries: [
        { ...eB!, sourceRepo: `${eB!.sourceRepo}/` },
        { ...eA!, path: `${eA!.path}/` },
      ],
    };

    const origGitRead = gitRunner.gitRead;
    const seenPaths = new Set<string>();
    let releaseParallel!: () => void;
    const bothEntered = new Promise<void>((resolve) => {
      releaseParallel = resolve;
    });
    const branchReadCalls: string[] = [];
    const spy = vi.spyOn(gitRunner, 'gitRead').mockImplementation(async (cwd, args, timeoutMs) => {
      if (args[0] === 'branch' && args[1] === '--show-current') {
        branchReadCalls.push(cwd);
        seenPaths.add(cwd);
        if (seenPaths.size >= 2) releaseParallel();
        // 只有 Promise.all 并行执行两个 entry 才能在限时前共同进入此处。
        await Promise.race([bothEntered, new Promise<void>((r) => setTimeout(r, 1500))]);
      }
      return origGitRead(cwd, args, timeoutMs);
    });
    try {
      const [r1, r2] = await Promise.all([runMergePrecheck(wt), runMergePrecheck(wtVariant)]);
      expect(seenPaths.size).toBe(2); // 两仓并行探测
      expect(branchReadCalls).toHaveLength(2); // 两条会话共享同一次飞行（而非 4 次）
      expect(r1.entries.map((r) => r.branch)).toEqual(wt.entries.map((e) => e.branch));
      expect(r2.entries).toHaveLength(2);
      expect(r1.entries[0]!.commitsAhead).toBe(1);
      expect(r2.entries[0]!.commitsAhead).toBe(1);

      // 落定后绝不做 TTL 缓存：外部/AI 新提交在下一次 precheck 必须立刻可见。
      commitIn(eA!.path, 'a2.txt', 'v2', 'external AI commit');
      const r3 = await runMergePrecheck(wt);
      expect(r3.entries[0]!.commitsAhead).toBe(2);
      expect(branchReadCalls).toHaveLength(4);
    } finally {
      spy.mockRestore();
    }

    await worktreeService.cleanup(wt);
  });

  it('飞行期间发生写世代漂移：写后调用方不复用旧飞行、触发至多 1 次有界重试且旧飞行收尾不误删新飞行', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    commitIn(e.path, 'x.txt', 'v1', 'task');

    const origGitRead = gitRunner.gitRead;
    let calls = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstEntered!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      firstEntered = resolve;
    });
    const spy = vi.spyOn(gitRunner, 'gitRead').mockImplementation(async (cwd, args, timeoutMs) => {
      if (args[0] === 'branch' && args[1] === '--show-current') {
        calls += 1;
        if (calls === 1) {
          firstEntered();
          await firstGate;
        }
      }
      return origGitRead(cwd, args, timeoutMs);
    });
    try {
      const pOld = runMergePrecheck(wt);
      await firstStarted;
      // 模拟飞行期间完成一次写提交，推进 worktreeWriteEpoch
      await withWorktreeWrite(async () => {
        commitIn(e.path, 'y.txt', 'v2', 'after flight start');
      });
      // 写后调用方必须绕过旧飞行发起新探测，拿到 commitsAhead=2
      const rNew = await runMergePrecheck(wt);
      expect(rNew.entries[0]!.commitsAhead).toBe(2);
      expect(calls).toBe(2);

      // 放行旧飞行：其收尾不得误删新飞行，且自身因世代漂移最多重试 1 次拿到 commitsAhead=2
      releaseFirst();
      const rOld = await pOld;
      expect(rOld.entries[0]!.commitsAhead).toBe(2);
      expect(calls).toBe(3); // 旧飞行(1) + 写后新飞行(1) + 旧飞行有界重试(1)
    } finally {
      spy.mockRestore();
    }

    await worktreeService.cleanup(wt);
  });

  it('withWorktreeWrite 入场与 finally（含抛错）均推进世代且维持 activeWriters；写期间发起的 precheck 不复用旧飞行', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    commitIn(e.path, 'x.txt', 'v1', 'task');

    const startState = getWorktreeWriteState();
    let midState: { epoch: number; activeWriters: number } | null = null;
    await expect(
      withWorktreeWrite(async () => {
        midState = getWorktreeWriteState();
        // 写期间发起 precheck：必须正常完成且不阻塞/不污染后续读。
        const during = await runMergePrecheck(wt);
        expect(during.entries[0]!.commitsAhead).toBe(1);
        throw new Error('simulated write failure');
      }),
    ).rejects.toThrow('simulated write failure');

    expect(midState!.epoch).toBe(startState.epoch + 1);
    expect(midState!.activeWriters).toBe(startState.activeWriters + 1);
    const endState = getWorktreeWriteState();
    expect(endState.activeWriters).toBe(startState.activeWriters);
    expect(endState.epoch).toBe(startState.epoch + 2);

    await worktreeService.cleanup(wt);
  });

  it('WorktreeService.repoMutex 使用 KeyedMutex：执行中持锁、resolve/reject 排空后立即回收且规范化键', async () => {
    const repo = await makeRepo();
    const svc = worktreeService as unknown as {
      mutexKey(k: string): string;
      repoMutex<T>(k: string, fn: () => Promise<T>): Promise<T>;
      repoLocks: { isLocked(k: string): boolean };
    };
    const key = svc.mutexKey(repo);
    expect(svc.repoLocks.isLocked(key)).toBe(false);

    let lockedDuring = false;
    await svc.repoMutex(`${repo}/`, async () => {
      lockedDuring = svc.repoLocks.isLocked(key);
    });
    expect(lockedDuring).toBe(true);
    expect(svc.repoLocks.isLocked(key)).toBe(false);

    await expect(
      svc.repoMutex(repo, async () => {
        expect(svc.repoLocks.isLocked(key)).toBe(true);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(svc.repoLocks.isLocked(key)).toBe(false);
  });

  it('runQuickCommit 对非 ASCII 且含空格的共享依赖软链返回 noop（不误报脏也不提交失败）', async () => {
    const repo = await makeRepo();
    const pkgRel = '中文 目录';
    mkdirSync(join(repo, pkgRel), { recursive: true });
    writeFileSync(join(repo, pkgRel, 'package.json'), '{"name":"zh-pkg"}');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'add spaced non-ascii pkg']);
    mkdirSync(join(repo, pkgRel, 'node_modules'), { recursive: true });
    writeFileSync(join(repo, pkgRel, 'node_modules', 'dep.js'), 'module.exports = 1;');

    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    expect(lstatSync(join(e.path, pkgRel, 'node_modules')).isSymbolicLink()).toBe(true);
    const before = git(e.path, ['rev-parse', 'HEAD']);
    expect(await worktreeService.quickCommit(wt, 'noop')).toEqual([
      { sourceRepo: e.sourceRepo, branch: e.branch, status: 'noop' },
    ]);
    expect(git(e.path, ['rev-parse', 'HEAD'])).toBe(before);
    await worktreeService.cleanup(wt);
  });

  it('gitRawPathspec 强制 LC_ALL=C；旧 Git 回退按字符预算分片、超长单路径拒绝入 argv、禁分片命令超预算直接报错', async () => {
    const seenEnvs: Array<Record<string, string>> = [];
    const rawChunks: string[][] = [];
    const mockRawWithInput = async (
      _cwd: string,
      _args: string[],
      _input: string,
      _timeoutMs?: number,
      extraEnv: Record<string, string> = {},
    ) => {
      seenEnvs.push(extraEnv);
      return { code: 129, stdout: '', stderr: "error: unknown option `pathspec-from-file'" };
    };
    const mockRaw = async (
      _cwd: string,
      args: string[],
      _timeoutMs?: number,
      extraEnv: Record<string, string> = {},
    ) => {
      seenEnvs.push(extraEnv);
      const sep = args.indexOf('--');
      rawChunks.push(sep >= 0 ? args.slice(sep + 1) : []);
      return { code: 0, stdout: '', stderr: '' };
    };

    // 1. 字符预算分片（大量长路径超出 12_000 字符总预算）
    const manyLong = Array.from({ length: 40 }, (_, i) => `dir/${'x'.repeat(350)}-${i}.ts`);
    const ok = await gitRawPathspec('/tmp', ['checkout', 'HEAD'], manyLong, 1000, true, {
      rawWithInput: mockRawWithInput,
      raw: mockRaw,
    });
    expect(ok.code).toBe(0);
    expect(rawChunks.length).toBeGreaterThan(1);
    for (const chunk of rawChunks) {
      const totalChars = chunk.reduce((sum, p) => sum + p.length + 3, 'checkout HEAD --'.length + 3);
      expect(totalChars).toBeLessThanOrEqual(12_000);
    }
    for (const env of seenEnvs) {
      expect(env.LC_ALL).toBe('C');
      expect(env.LANGUAGE).toBe('C');
      expect(env.GIT_LITERAL_PATHSPECS).toBe('1');
    }

    // 2. 超长单路径：绝不落入 argv
    rawChunks.length = 0;
    const huge = ['ok.ts', 'z'.repeat(5_000)];
    const tooLong = await gitRawPathspec('/tmp', ['checkout', 'HEAD'], huge, 1000, true, {
      rawWithInput: mockRawWithInput,
      raw: mockRaw,
    });
    expect(tooLong.code).toBe(-1);
    expect(rawChunks).toHaveLength(0);

    // 3. allowChunkFallback=false（stash push）超单分片预算时拒绝分片与溢出 argv
    const noChunk = await gitRawPathspec('/tmp', ['stash', 'push', '-m', 'm'], manyLong, 1000, false, {
      rawWithInput: mockRawWithInput,
      raw: mockRaw,
    });
    expect(noChunk.code).toBe(-1);
    expect(rawChunks).toHaveLength(0);
  });
});
