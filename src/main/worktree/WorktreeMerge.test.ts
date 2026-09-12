/**
 * WorktreeService 合流 / 中途迁移单测 —— 真实临时 git 仓库。
 * 覆盖：干净直合（ff-only 与 CAS 双路径）、基线已动无冲突、冲突全链路
 * （预演 → apply → 解决 → finalize / abort）、脏闸、无提交直通、
 * carryChanges 携带脏改动。electron/logger/trust/fs mock，
 * git 本机真实执行（口径同 WorktreeService.test.ts）。
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { beforeAll, describe, expect, it, vi } from 'vitest';

const userDataRoot = mkdtempSync(join(tmpdir(), 'cyberslots-merge-test-'));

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

import { mapWorktreeToRoot, WorktreeError, worktreeService } from './WorktreeService';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true }).trim();
}

// 本文件跑真实临时 git 仓库（clone/worktree/merge/commit），单用例墙钟可达数秒至
// 数十秒；默认 testTimeout 在全量套件并行争抢 CPU 时会把慢用例误判为失败。
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

async function makeRepo(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'cyberslots-mg-repo-'));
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
    expect(row.baseCheckedOutAt?.replace(/\//g, '\\')).toBe(repo); // main 检出在源仓（porcelain 输出正斜杠）
    expect(row.mergeInProgress).toBe(false);

    const applied = await worktreeService.mergeApply(wt);
    expect(applied.entries[0]!.status).toBe('ready');
    expect(applied.readyToFinalize).toBe(true);

    const newTip = await worktreeService.mergeFinalizeEntry(e);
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
    const newTip = await worktreeService.mergeFinalizeEntry(e);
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

    const newTip = await worktreeService.mergeFinalizeEntry(e);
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
    const tmp = mkdtempSync(join(tmpdir(), 'cyberslots-mg-other-'));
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

    const newTip = await worktreeService.mergeFinalizeEntry(e);
    expect(branchTip(repo, 'main')).toBe(newTip);
    expect(newTip).not.toBe(taskTip); // 合并提交取代了任务 tip
    expect(readFileSync(join(repo, 'task.txt'), 'utf8')).toBe('task');
    expect(readFileSync(join(repo, 'base.txt'), 'utf8')).toBe('base moved');
    await worktreeService.mergeCleanupEntry(e, newTip);
    expect(branchExists(repo, e.branch)).toBe(false);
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

    const newTip = await worktreeService.mergeFinalizeEntry(e);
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
    const tip = await worktreeService.mergeFinalizeEntry(e);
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
    const tip = await worktreeService.mergeFinalizeEntry(e);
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

describe('源目录脏重叠预检（baseDirtyFiles）', () => {
  it('基分支检出处有与合流重叠的未提交改动 → 预检点名且 mergeable=false；清掉后放行', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    commitIn(e.path, 'a.txt', 'task version', 'task edits a'); // 合流会触及 a.txt
    writeFileSync(join(repo, 'a.txt'), 'user local dirty'); // 源目录同文件未提交

    const pre = await worktreeService.mergePrecheck(wt);
    expect(pre.entries[0]!.baseDirtyFiles).toEqual(['a.txt']);
    expect(pre.mergeable).toBe(false);
    // finalize 的兜底文案也是友好的（git 原生拒绝被包装）
    await expect(worktreeService.mergeFinalizeEntry(e)).rejects.toThrow(/源目录/);

    // 源目录提交掉脏改动后放行
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'user local work']);
    const pre2 = await worktreeService.mergePrecheck(wt);
    expect(pre2.entries[0]!.baseDirtyFiles).toBeUndefined();
    expect(pre2.mergeable).toBe(true);
    // 基线已前进 → 走 worktree 内 merge 正常链路
    const applied = await worktreeService.mergeApply(wt);
    expect(['merged', 'conflicted', 'ready']).toContain(applied.entries[0]!.status);
    if (applied.entries[0]!.status === 'conflicted') {
      writeFileSync(join(e.path, 'a.txt'), 'resolved');
      git(e.path, ['add', 'a.txt']);
      git(e.path, ['commit', '--no-edit']);
    }
    const tip = await worktreeService.mergeFinalizeEntry(e);
    await worktreeService.mergeCleanupEntry(e, tip);
  });

  it('不重叠的源目录脏改动不阻断', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    commitIn(e.path, 'new-task.txt', 'task', 'task');
    writeFileSync(join(repo, 'other.txt'), 'dirty but unrelated');

    const pre = await worktreeService.mergePrecheck(wt);
    expect(pre.entries[0]!.baseDirtyFiles).toBeUndefined();
    expect(pre.mergeable).toBe(true);
    const tip = await worktreeService.mergeFinalizeEntry(e); // 不重叠 → ff 直接成功
    expect(branchTip(repo, 'main')).toBe(tip);
    await worktreeService.mergeCleanupEntry(e, tip);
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
    const tip = await worktreeService.mergeFinalizeEntry(e);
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
    const tip = await worktreeService.mergeFinalizeEntry(e); // 合流但保留 worktree 继续工作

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

    const tip = await worktreeService.mergeFinalizeEntry(e);
    await worktreeService.mergeCleanupEntry(e, tip);
    expect(git(repo, ['log', '-1', '--pretty=%s', 'main'])).toBe('feat: 我的提交标题');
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
