/**
 * 隔离工作区管理界面（契约 370）主进程单测 —— 真实临时 git 仓库。
 * 覆盖：
 *  - manageScanCheckouts：全量扫描（不滤引用）、字段口径（symbolic-ref 分支名 /
 *    worktree list 首行 repoRoot / 归属锚点 createdAt）、脏/提交/并入/detached/
 *    git 指针断裂降级，非 linked 目录跳过；
 *  - manageScanBranches：config 双写判据（非命名模式）、挂检出标记、merged/ahead、
 *    死仓跳过、config 残留跳过；
 *  - manageRemoveCheckout：脏 force 闸 / 干净孤儿连分支删 / 有提交孤儿保分支 /
 *    keepBranch 保分支 / 源仓失踪退化删目录；
 *  - manageDeleteBranch：挂检出拒绝 / merged 直删 / 未合入 force 闸 / base 缺失
 *    fail-closed / 分支不存在幂等清 config；
 *  - SessionManager 编排：归属四态反查（路径命中/锚点命中/归档/忙）、忙会话
 *    引用拒绝、keepBranch 语义、仓库集合并集。
 * electron/logger/i18n/trust/fs mock，git 本机真实执行（口径同 WorktreeMerge.test.ts）。
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineId, SessionMeta, SessionWorktree } from '@shared/types';
import type { WorktreeManageCheckout } from '@shared/ipc';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../i18n', () => ({ L: (zh: string) => zh }));
vi.mock('../trust/trustService', () => ({
  trustService: { inheritTrusted: async () => undefined, setKimiTrustBridge: () => undefined },
}));
vi.mock('../fs/fsService', () => ({ findNestedRepos: async () => [] }));

import { worktreeService } from './WorktreeService';
import { SessionManager } from '../engine/SessionManager';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true }).trim();
}

// 本文件跑真实临时 git 仓库（worktree/add/remove/commit/merge），单用例墙钟可达
// 数秒至数十秒；默认 testTimeout 在全量套件并行争抢 CPU 时会把慢用例误判为失败。
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const dirs: string[] = [];
beforeEach(() => {
  state.dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'cyberslots-wtmanage-')));
  dirs.push(state.dir);
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function makeRepo(): Promise<string> {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'cyberslots-wtm-repo-')));
  dirs.push(dir);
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

function branchExists(repo: string, branch: string): boolean {
  try {
    git(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

function baseConfig(repo: string, branch: string): string {
  try {
    return git(repo, ['config', `branch.${branch}.base`]);
  } catch {
    return '';
  }
}

beforeAll(() => {
  expect(() => execFileSync('git', ['--version'])).not.toThrow();
});

describe('manageScanCheckouts（全量检出扫描）', () => {
  it('命中托管检出：分支/repoRoot/归属锚点/创建时间/存在性字段齐全，且不滤会话引用', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    await worktreeService.markOwnership(wt, { sessionId: 's-own', engine: 'codex' });

    const rows = await worktreeService.manageScanCheckouts();
    const row = rows.find((r) => r.path === e.path);
    expect(row).toBeDefined();
    expect(row!.branch).toBe(e.branch); // symbolic-ref 实读，非目录名反推
    expect(row!.repoRoot.replace(/\//g, '\\')).toBe(repo.replace(/\//g, '\\'));
    expect(row!.owner?.sessionId).toBe('s-own');
    expect(row!.owner?.sourceRepo.replace(/\//g, '\\')).toBe(repo.replace(/\//g, '\\'));
    expect(row!.createdAt).not.toBeNull();
    expect(row!.branchExists).toBe(true);
    expect(row!.dirtyCount).toBe(0);
    expect(row!.commitsAhead).toBe(0);
    expect(row!.merged).toBe(true); // 无新增提交：分支 tip 即基线 tip，ancestor 成立（口径见 probeManageCheckout）
  });

  it('脏检出：dirtyCount 全量计数、dirtySample 截断样本', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    writeFileSync(join(e.path, 'a.txt'), 'changed'); // tracked 修改
    writeFileSync(join(e.path, 'new.txt'), 'untracked'); // 未跟踪

    const row = (await worktreeService.manageScanCheckouts()).find((r) => r.path === e.path)!;
    expect(row.dirtyCount).toBe(2);
    expect(row.dirtySample).toContain('a.txt');
    expect(row.dirtySample).toContain('new.txt');
  });

  it('任务提交后 commitsAhead=1 且未并入；并入基线后 ahead=0 且 merged=true', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    commitIn(e.path, 'b.txt', 'task work', 'task commit');

    let row = (await worktreeService.manageScanCheckouts()).find((r) => r.path === e.path)!;
    expect(row.commitsAhead).toBe(1);
    expect(row.merged).toBe(false);

    // 源仓把任务分支并入 main（合流完成态）。
    git(repo, ['merge', '--no-ff', e.branch, '-m', 'merge task']);
    row = (await worktreeService.manageScanCheckouts()).find((r) => r.path === e.path)!;
    expect(row.commitsAhead).toBe(0); // 两点口径：并入后 branch 无 base 之外内容
    expect(row.merged).toBe(true);
  });

  it('检出 detached（分支视角丢失）：branch 为空串、branchExists=false，其余字段照常', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    git(e.path, ['checkout', '--detach', 'HEAD']);

    const row = (await worktreeService.manageScanCheckouts()).find((r) => r.path === e.path)!;
    expect(row.branch).toBe('');
    expect(row.branchExists).toBe(false);
    expect(row.repoRoot).not.toBe('');
  });

  it('git 指针断裂的假检出：字段降级（空串/0/null）且整体不抛', async () => {
    // 伪造：托管两级目录 + .git 文件指向不存在的 gitdir（git 命令全失败）。
    const fake = join(state.dir, 'worktrees', 'deadbeef', 'cs-0000-dead');
    mkdirSync(fake, { recursive: true });
    writeFileSync(join(fake, '.git'), 'gitdir: /nonexistent/cyberslots-dead-gitdir');

    const rows = await worktreeService.manageScanCheckouts();
    const row = rows.find((r) => r.path === fake);
    expect(row).toBeDefined(); // 条目不丢（降级呈现），扫描整体不抛
    expect(row!.branch).toBe('');
    expect(row!.repoRoot).toBe('');
    expect(row!.owner).toBeNull();
    expect(row!.createdAt).not.toBeNull(); // 回落目录 birthtime
    expect(row!.branchExists).toBe(false);
    expect(row!.dirtyCount).toBe(0);
    expect(row!.commitsAhead).toBe(0);
  });

  it('非 linked 目录跳过：普通目录与主检出式 .git 目录都不是托管检出', async () => {
    const hashDir = join(state.dir, 'worktrees', 'cafebabe');
    mkdirSync(join(hashDir, 'plain-dir'), { recursive: true }); // 无 .git
    const repo = await makeRepo(); // 真仓：.git 是目录而非文件
    mkdirSync(hashDir, { recursive: true });
    // 把真仓软进扫描面：直接放一个含 .git 目录的检出形态
    const mainlike = join(hashDir, 'mainlike');
    mkdirSync(join(mainlike, '.git'), { recursive: true });

    const rows = await worktreeService.manageScanCheckouts();
    expect(rows.some((r) => r.path.includes('plain-dir'))).toBe(false);
    expect(rows.some((r) => r.path.includes('mainlike'))).toBe(false);
    expect(rows.some((r) => r.path === repo)).toBe(false);
  });
});

describe('manageScanBranches（遗留任务分支扫描）', () => {
  it('config 双写分支列出；挂在检出上的标 checkoutPath', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;

    const rows = await worktreeService.manageScanBranches([repo]);
    const row = rows.find((r) => r.branch === e.branch);
    expect(row).toBeDefined();
    expect(row!.base).toBe('main');
    expect(row!.checkoutPath?.replace(/\//g, '\\')).toBe(e.path.replace(/\//g, '\\'));
    expect(row!.commitsAhead).toBe(0);
    expect(row!.merged).toBe(true); // 无新增提交：分支即基线 tip，ancestor 成立
  });

  it('检出删除后成遗留分支：checkoutPath=null、ahead/merged 如实', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    commitIn(e.path, 'b.txt', 'task work', 'task commit');
    git(repo, ['worktree', 'remove', '--force', e.path]); // 只摘检出，分支留下

    const row = (await worktreeService.manageScanBranches([repo])).find((r) => r.branch === e.branch);
    expect(row).toBeDefined();
    expect(row!.checkoutPath).toBeNull();
    expect(row!.base).toBe('main');
    expect(row!.commitsAhead).toBe(1);
    expect(row!.merged).toBe(false);
  });

  it('已并入基线的遗留分支：merged=true、ahead=0', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    commitIn(e.path, 'b.txt', 'task work', 'task commit');
    git(repo, ['merge', '--no-ff', e.branch, '-m', 'merge task']);
    git(repo, ['worktree', 'remove', '--force', e.path]);

    const row = (await worktreeService.manageScanBranches([repo])).find((r) => r.branch === e.branch);
    expect(row!.merged).toBe(true);
    expect(row!.commitsAhead).toBe(0);
  });

  it('无 base config 的分支不出现（托管判据是 config 双写，非命名模式）', async () => {
    const repo = await makeRepo();
    git(repo, ['branch', 'cs/9999-fake']); // 形似托管命名但无 config —— 严禁混入
    git(repo, ['branch', 'feature-x']);

    const rows = await worktreeService.manageScanBranches([repo]);
    expect(rows.some((r) => r.branch === 'cs/9999-fake')).toBe(false);
    expect(rows.some((r) => r.branch === 'feature-x')).toBe(false);
    expect(rows.some((r) => r.branch === 'main')).toBe(false);
  });

  it('config 残留但分支已删的条目跳过；死仓整仓跳过不抛', async () => {
    const repo = await makeRepo();
    git(repo, ['config', 'branch.cs/ghost.base', 'main']); // 残留 config（无分支）

    const rows = await worktreeService.manageScanBranches([repo, join(tmpdir(), 'cyberslots-wtm-gone-repo')]);
    expect(rows).toEqual([]); // 不抛、不含残留、死仓无条目
  });
});

describe('manageRemoveCheckout（删除检出三段式闸的服务端部分）', () => {
  it('脏检出无 force → CONFIRM_REQUIRED；带 force 后删除目录', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    writeFileSync(join(e.path, 'dirty.txt'), 'x');

    await expect(worktreeService.manageRemoveCheckout(e.path, { keepBranch: true })).rejects.toThrow(/WORKTREE_CONFIRM_REQUIRED/);
    expect(existsSync(e.path)).toBe(true); // 未动

    const res = await worktreeService.manageRemoveCheckout(e.path, { force: true, keepBranch: true });
    expect(existsSync(e.path)).toBe(false);
    expect(res.branch).toBe(e.branch);
    expect(res.branchKept).toBe(true);
  });

  it('有未合流提交同样进 force 闸（未提交改动之外的分支内容保护）', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    commitIn(e.path, 'b.txt', 'task work', 'task commit');

    await expect(worktreeService.manageRemoveCheckout(e.path, { keepBranch: false })).rejects.toThrow(/WORKTREE_CONFIRM_REQUIRED/);
    expect(existsSync(e.path)).toBe(true);
  });

  it('干净孤儿：检出与分支连删、config 双写清除', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;

    const res = await worktreeService.manageRemoveCheckout(e.path, { keepBranch: false });
    expect(existsSync(e.path)).toBe(false);
    expect(branchExists(repo, e.branch)).toBe(false);
    expect(baseConfig(repo, e.branch)).toBe('');
    expect(res.branchKept).toBe(false);
  });

  it('有未合流提交的孤儿（force）：删检出但保分支', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    commitIn(e.path, 'b.txt', 'task work', 'task commit');

    const res = await worktreeService.manageRemoveCheckout(e.path, { force: true, keepBranch: false });
    expect(existsSync(e.path)).toBe(false);
    expect(branchExists(repo, e.branch)).toBe(true); // 内容处置权在用户：分支保留
    expect(res.branchKept).toBe(true);
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('hello'); // 源仓工作树零接触
  });

  it('keepBranch=true（空闲会话引用）：干净检出也只删检出、绝不删分支', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;

    const res = await worktreeService.manageRemoveCheckout(e.path, { keepBranch: true });
    expect(existsSync(e.path)).toBe(false);
    expect(branchExists(repo, e.branch)).toBe(true); // 会话走 ensureAlive 自愈
    expect(res.branchKept).toBe(true);
  });

  it('源仓库失踪：退化为直接删目录，不抛', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    await rm(repo, { recursive: true, force: true }); // 源仓整个没了

    const res = await worktreeService.manageRemoveCheckout(e.path, { keepBranch: false });
    expect(existsSync(e.path)).toBe(false);
    expect(res.branchKept).toBe(true); // 无账可对，按保留计
  });
});

describe('manageDeleteBranch（遗留任务分支删除）', () => {
  it('挂在检出上的分支拒绝删除', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;

    await expect(worktreeService.manageDeleteBranch(repo, e.branch)).rejects.toThrow(/正挂在检出/);
    expect(branchExists(repo, e.branch)).toBe(true);
  });

  it('已并入基线的遗留分支：无 force 直删 + config 清除', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    commitIn(e.path, 'b.txt', 'task work', 'task commit');
    git(repo, ['merge', '--no-ff', e.branch, '-m', 'merge task']);
    git(repo, ['worktree', 'remove', '--force', e.path]);

    await worktreeService.manageDeleteBranch(repo, e.branch);
    expect(branchExists(repo, e.branch)).toBe(false);
    expect(baseConfig(repo, e.branch)).toBe('');
  });

  it('无新增提交的遗留分支：无 force 直删', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    git(repo, ['worktree', 'remove', '--force', e.path]);

    await worktreeService.manageDeleteBranch(repo, e.branch);
    expect(branchExists(repo, e.branch)).toBe(false);
  });

  it('有未合入提交：无 force → CONFIRM_REQUIRED；force 后删除', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    commitIn(e.path, 'b.txt', 'task work', 'task commit');
    git(repo, ['worktree', 'remove', '--force', e.path]);

    await expect(worktreeService.manageDeleteBranch(repo, e.branch)).rejects.toThrow(/WORKTREE_CONFIRM_REQUIRED/);
    expect(branchExists(repo, e.branch)).toBe(true);

    await worktreeService.manageDeleteBranch(repo, e.branch, true);
    expect(branchExists(repo, e.branch)).toBe(false);
    expect(baseConfig(repo, e.branch)).toBe('');
  });

  it('base config 缺失（不可知）：fail-closed 须 force；force 后删除', async () => {
    const repo = await makeRepo();
    git(repo, ['branch', 'orphan-branch']);
    commitIn(repo, 'c.txt', 'x', 'move main'); // 让 orphan-branch 落后 main（有无未合入不可知）

    await expect(worktreeService.manageDeleteBranch(repo, 'orphan-branch')).rejects.toThrow(/WORKTREE_CONFIRM_REQUIRED/);
    await worktreeService.manageDeleteBranch(repo, 'orphan-branch', true);
    expect(branchExists(repo, 'orphan-branch')).toBe(false);
  });

  it('分支已不存在：幂等清除残留 config，不抛', async () => {
    const repo = await makeRepo();
    git(repo, ['config', 'branch.cs/ghost.base', 'main']);

    await worktreeService.manageDeleteBranch(repo, 'cs/ghost');
    expect(baseConfig(repo, 'cs/ghost')).toBe('');
  });

  it('源仓库不存在：抛错点名', async () => {
    await expect(worktreeService.manageDeleteBranch(join(tmpdir(), 'cyberslots-wtm-no-repo'), 'cs/x')).rejects.toThrow(/源仓库已不存在/);
  });
});

// ---------------------------------------------------------- SessionManager 编排层

function makeSM(): SessionManager {
  const settings = {
    cnyRate: 7.2,
    workspaceAutoTrust: true,
    workspaces: [] as unknown[],
    engineDefaults: {},
    browserUse: { enabled: false },
    computerUse: undefined,
    mcpManager: false,
    mcpServers: [],
  };
  return new SessionManager(
    { get: () => settings } as never,
    {} as never,
    {} as never,
    {} as never,
    { ensure: vi.fn(async () => ({ origin: 'http://127.0.0.1:1', gen: 1 })) } as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
}

function metaOf(id: string, engine: EngineId, partial: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    engine,
    title: id,
    cwd: 'D:/repo',
    chatMode: 'work',
    modelId: 'm',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...partial,
  } as SessionMeta;
}

interface Live {
  meta: SessionMeta;
  adapter: unknown;
  adapterLastUsedAt: number;
  bgAlive: number;
  bgPending: number;
}

function injectSession(sm: SessionManager, meta: SessionMeta): Live {
  const live: Live = { meta, adapter: undefined, adapterLastUsedAt: 0, bgAlive: 0, bgPending: 0 };
  (sm as unknown as { sessions: Map<string, Live> }).sessions.set(meta.id, live);
  return live;
}

function wtOf(path: string, repoRoot = 'D:/repo'): SessionWorktree {
  return { branch: 'cs/0000-ab12', entries: [{ sourceRepo: repoRoot, repoRoot, branch: 'cs/0000-ab12', path, managed: true, baseCommit: 'x' }] };
}

type Probe = Omit<WorktreeManageCheckout, 'session'>;
function probeOf(path: string, over: Partial<Probe> = {}): Probe {
  return {
    path,
    repoRoot: 'D:/repo',
    branch: 'cs/0000-ab12',
    createdAt: 100,
    owner: null,
    branchExists: true,
    dirtyCount: 0,
    dirtySample: [],
    commitsAhead: 0,
    merged: false,
    ...over,
  };
}

describe('SessionManager 管理编排（worktreeManageList / worktreeManageRemoveCheckout）', () => {
  it('归属四态反查：路径命中（活跃/归档/忙）与锚点 sessionId 命中，台账缺失 = null', async () => {
    const sm = makeSM();
    injectSession(sm, metaOf('s-active', 'codex', { worktree: wtOf('D:/wt/a') }));
    injectSession(sm, metaOf('s-arch', 'codex', { worktree: wtOf('D:/wt/b'), archived: true, title: '归档会话' }));
    injectSession(sm, metaOf('s-busy', 'kimi', { worktree: wtOf('D:/wt/c'), status: 'running' }));

    vi.spyOn(worktreeService, 'manageScanCheckouts').mockResolvedValue([
      probeOf('D:/wt/a'),
      probeOf('D:/wt/b', { branch: 'cs/0000-cd34' }),
      probeOf('D:/wt/c', { branch: 'cs/0000-ef56' }),
      probeOf('D:/wt/d', { branch: 'cs/0000-gh78', owner: { sessionId: 's-active', engine: 'codex', branch: 'cs/0000-gh78', sourceRepo: 'D:/repo', createdAt: 1 } }), // 锚点命中（路径未登记）
      probeOf('D:/wt/e', { branch: 'cs/0000-ij90', owner: { sessionId: 'ghost', engine: 'codex', branch: 'cs/0000-ij90', sourceRepo: 'D:/repo', createdAt: 1 } }), // 锚点指向已删会话
    ]);
    const scanBranches = vi.spyOn(worktreeService, 'manageScanBranches').mockResolvedValue([]);

    const list = await sm.worktreeManageList();
    const byPath = new Map(list.checkouts.map((c) => [c.path, c]));

    expect(byPath.get('D:/wt/a')!.session).toEqual({ id: 's-active', title: 's-active', archived: false, busy: false });
    expect(byPath.get('D:/wt/b')!.session).toEqual({ id: 's-arch', title: '归档会话', archived: true, busy: false });
    expect(byPath.get('D:/wt/c')!.session).toEqual({ id: 's-busy', title: 's-busy', archived: false, busy: true });
    expect(byPath.get('D:/wt/d')!.session?.id).toBe('s-active'); // 锚点 sessionId 命中
    expect(byPath.get('D:/wt/e')!.session).toBeNull(); // 孤儿：锚点指向的会话已不在台账
    // 遗留分支仓库集合 = 台账 repoRoot ∪ 检出扫描 repoRoot
    expect(scanBranches).toHaveBeenCalledWith(['D:/repo']);
  });

  it('忙会话引用的检出拒绝删除（文案指明正被使用），且不进服务层', async () => {
    const sm = makeSM();
    injectSession(sm, metaOf('s-busy', 'codex', { worktree: wtOf('D:/wt/a'), status: 'running', title: '跑着的会话' }));
    const spy = vi.spyOn(worktreeService, 'manageRemoveCheckout');

    await expect(sm.worktreeManageRemoveCheckout({ path: 'D:/wt/a' })).rejects.toThrow(/正被会话「跑着的会话」使用/);
    expect(spy).not.toHaveBeenCalled();
  });

  it('空闲会话引用：keepBranch=true（绝不删分支）；无引用孤儿：keepBranch=false', async () => {
    const sm = makeSM();
    injectSession(sm, metaOf('s-idle', 'codex', { worktree: wtOf('D:/wt/a') }));
    const spy = vi.spyOn(worktreeService, 'manageRemoveCheckout').mockResolvedValue({ branch: 'cs/0000-ab12', branchKept: true });

    await sm.worktreeManageRemoveCheckout({ path: 'D:/wt/a' });
    expect(spy).toHaveBeenLastCalledWith('D:/wt/a', { force: undefined, keepBranch: true });

    await sm.worktreeManageRemoveCheckout({ path: 'D:/wt/orphan', force: true });
    expect(spy).toHaveBeenLastCalledWith('D:/wt/orphan', { force: true, keepBranch: false });
  });

  it('归档会话引用同样算引用（keepBranch=true），忙判据不受归档影响', async () => {
    const sm = makeSM();
    injectSession(sm, metaOf('s-arch', 'codex', { worktree: wtOf('D:/wt/a'), archived: true }));
    const spy = vi.spyOn(worktreeService, 'manageRemoveCheckout').mockResolvedValue({ branch: 'cs/0000-ab12', branchKept: true });

    await sm.worktreeManageRemoveCheckout({ path: 'D:/wt/a' });
    expect(spy).toHaveBeenLastCalledWith('D:/wt/a', { force: undefined, keepBranch: true });
  });
});
