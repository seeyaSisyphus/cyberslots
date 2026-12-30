/**
 * SessionManager worktree / 工作区切根时的 ShadowGit 台账同步与孤儿库清理回归测试：
 *  1. worktreeMergeFinalize(cleanup+returnToSource) 清理成功 → session.meta 发出前已完成 rebindRoot，
 *     旧基线台账清除、changesList 对源仓不报错、已删检出的影子库销毁；
 *  2. worktreeMergeFinalize 检出因脏被保留('kept') → 旧台账照常清除，但保留检出的影子库不销毁；
 *  3. worktreeMigrate 迁入隔离区 → 切至新检出前清空旧源目录台账，同时保留源目录影子库；
 *  4. sessionWorkspaceUpdate 仅调整非主目录顺序不清空台账，切换 activeCwd 时调用 rebindRoot；
 *  5. worktreeManageRemoveCheckout 删除孤儿检出销毁其影子库，删除仍有宿主会话的检出保留影子库。
 */

import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, SessionMeta, SessionWorktree } from '@shared/types';
import { worktreeService } from '../worktree/WorktreeService';
import { SessionManager } from './SessionManager';
import { ShadowGit } from './shadowGit';
import {
  createTestLiveSession,
  createTestSessionManager,
  hookMethod,
  makeTestSessionMeta,
  sessionManagerSeam,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
const cleanups: Array<() => void> = [];

function makeWorkDir(parent: string, name: string, file = 'a.txt'): string {
  const dir = join(parent, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), `content-${name}\n`, 'utf8');
  return realpathSync(dir);
}

beforeEach(() => {
  state.dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'sm-wt-changes-')));
  dirs.push(state.dir);
});

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setupSM(): { sm: SessionManager; seam: ReturnType<typeof sessionManagerSeam> } {
  const { sm } = createTestSessionManager(state.dir);
  const seam = sessionManagerSeam(sm);
  cleanups.push(() => {
    seam.flushBatchNow();
    seam.clearPersistTimers();
  });
  return { sm, seam };
}

function injectWorkSession(
  seam: ReturnType<typeof sessionManagerSeam>,
  id: string,
  partial: Partial<SessionMeta>,
): void {
  const meta = makeTestSessionMeta(id, 'codex', {
    chatMode: 'work',
    modelId: 'm',
    ...partial,
  });
  seam.sessions.set(id, createTestLiveSession(meta, { adapterLastUsedAt: 0 }));
}

function shadowRepoDir(root: string): string {
  return join(state.dir, 'shadow-git', ShadowGit.repoNameFor(root));
}

describe('SessionManager worktree / 工作区切根 ShadowGit 同步', () => {
  it('1. worktreeMergeFinalize(removed) 在 session.meta 广播前清理旧台账并销毁隔离影子库', async () => {
    const { sm, seam } = setupSM();
    const rootBase = realpathSync.native(mkdtempSync(join(tmpdir(), 'wt-merge-')));
    dirs.push(rootBase);
    const sourceRepo = makeWorkDir(rootBase, 'repo');
    const wtPath = makeWorkDir(rootBase, 'wt-cs-1118');
    const wt: SessionWorktree = {
      branch: 'cs/1118-test',
      entries: [{ sourceRepo, repoRoot: sourceRepo, branch: 'cs/1118-test', path: wtPath, managed: true, baseCommit: 'abc' }],
    };
    injectWorkSession(seam, 's1', { cwd: wtPath, worktree: wt });

    await seam.changes.onTurnStart('s1', wtPath);
    expect(seam.changes.keepHashes('s1').length).toBeGreaterThan(0);
    expect(existsSync(join(state.dir, 'changes', 's1.json'))).toBe(true);
    expect(existsSync(join(shadowRepoDir(wtPath), 'HEAD'))).toBe(true);

    vi.spyOn(worktreeService, 'ensureAlive').mockResolvedValue(undefined);
    vi.spyOn(worktreeService, 'markOwnership').mockResolvedValue(undefined);
    vi.spyOn(worktreeService, 'mergeFinalizeEntry').mockResolvedValue({ tip: 'deadbeef' });
    vi.spyOn(worktreeService, 'mergeCleanupEntry').mockResolvedValue('removed');

    let hashesAtMetaEvent: string[] | undefined;
    const hook = hookMethod<[string, EngineEvent], void>(sm, 'forward', (orig) => (sid, evt) => {
      if (sid === 's1' && evt.type === 'session.meta') {
        hashesAtMetaEvent = seam.changes.keepHashes('s1');
      }
      return orig(sid, evt);
    });
    cleanups.push(() => hook.mockRestore());

    const res = await sm.worktreeMergeFinalize({ sessionId: 's1', cleanup: true, returnToSource: true });
    expect(res.ok).toBe(true);
    expect(res.returned).toBe(true);
    expect(hashesAtMetaEvent).toEqual([]);
    expect(seam.sessions.get('s1')?.meta.cwd).toBe(sourceRepo);
    expect(seam.sessions.get('s1')?.meta.worktree).toBeUndefined();
    expect(existsSync(join(state.dir, 'changes', 's1.json'))).toBe(false);
    await expect(sm.changesList('s1')).resolves.toEqual([]);
    expect(existsSync(shadowRepoDir(wtPath))).toBe(false);
  });

  it('2. worktreeMergeFinalize 检出因脏保留(kept)时仍清理旧台账，但保留该检出的影子库', async () => {
    const { sm, seam } = setupSM();
    const rootBase = realpathSync.native(mkdtempSync(join(tmpdir(), 'wt-kept-')));
    dirs.push(rootBase);
    const sourceRepo = makeWorkDir(rootBase, 'repo');
    const wtPath = makeWorkDir(rootBase, 'wt-cs-kept');
    const wt: SessionWorktree = {
      branch: 'cs/1118-kept',
      entries: [{ sourceRepo, repoRoot: sourceRepo, branch: 'cs/1118-kept', path: wtPath, managed: true, baseCommit: 'abc' }],
    };
    injectWorkSession(seam, 's1', { cwd: wtPath, worktree: wt });

    await seam.changes.onTurnStart('s1', wtPath);
    expect(existsSync(join(shadowRepoDir(wtPath), 'HEAD'))).toBe(true);

    vi.spyOn(worktreeService, 'ensureAlive').mockResolvedValue(undefined);
    vi.spyOn(worktreeService, 'markOwnership').mockResolvedValue(undefined);
    vi.spyOn(worktreeService, 'mergeFinalizeEntry').mockResolvedValue({ tip: 'deadbeef' });
    vi.spyOn(worktreeService, 'mergeCleanupEntry').mockResolvedValue('kept');

    await sm.worktreeMergeFinalize({ sessionId: 's1', cleanup: true, returnToSource: true });

    expect(seam.changes.keepHashes('s1')).toEqual([]);
    expect(existsSync(join(state.dir, 'changes', 's1.json'))).toBe(false);
    expect(existsSync(join(shadowRepoDir(wtPath), 'HEAD'))).toBe(true);
  });

  it('3. worktreeMigrate 迁入隔离区在 session.meta 前清掉源目录旧台账且保留源目录影子库', async () => {
    const { sm, seam } = setupSM();
    const rootBase = realpathSync.native(mkdtempSync(join(tmpdir(), 'wt-mig-')));
    dirs.push(rootBase);
    const sourceRepo = makeWorkDir(rootBase, 'repo');
    const wtPath = makeWorkDir(rootBase, 'wt-cs-mig');
    injectWorkSession(seam, 's1', { cwd: sourceRepo });

    await seam.changes.onTurnStart('s1', sourceRepo);
    expect(seam.changes.keepHashes('s1').length).toBeGreaterThan(0);
    expect(existsSync(join(shadowRepoDir(sourceRepo), 'HEAD'))).toBe(true);

    const wt: SessionWorktree = {
      branch: 'cs/1118-mig',
      entries: [{ sourceRepo, repoRoot: sourceRepo, branch: 'cs/1118-mig', path: wtPath, managed: true, baseCommit: 'abc' }],
    };
    vi.spyOn(worktreeService, 'create').mockResolvedValue({ worktree: wt, warnings: [] });
    vi.spyOn(worktreeService, 'markOwnership').mockResolvedValue(undefined);

    let hashesAtMetaEvent: string[] | undefined;
    const hook = hookMethod<[string, EngineEvent], void>(sm, 'forward', (orig) => (sid, evt) => {
      if (sid === 's1' && evt.type === 'session.meta') {
        hashesAtMetaEvent = seam.changes.keepHashes('s1');
      }
      return orig(sid, evt);
    });
    cleanups.push(() => hook.mockRestore());

    const migrated = await sm.worktreeMigrate({ sessionId: 's1', carryChanges: false });
    expect(migrated.meta.cwd).toBe(wtPath);
    expect(hashesAtMetaEvent).toEqual([]);
    expect(existsSync(join(state.dir, 'changes', 's1.json'))).toBe(false);
    expect(existsSync(join(shadowRepoDir(sourceRepo), 'HEAD'))).toBe(true);
  });

  it('4. sessionWorkspaceUpdate 仅调整非主目录顺序不清空台账，切换 activeCwd 时重绑', async () => {
    const { sm, seam } = setupSM();
    const rootBase = realpathSync.native(mkdtempSync(join(tmpdir(), 'ws-switch-')));
    dirs.push(rootBase);
    const dirA = makeWorkDir(rootBase, 'dirA');
    const dirB = makeWorkDir(rootBase, 'dirB');
    injectWorkSession(seam, 's1', { cwd: dirA, workspaceRoots: [dirA, dirB] });

    await seam.changes.onTurnStart('s1', dirA);
    const initialHashes = seam.changes.keepHashes('s1');
    expect(initialHashes.length).toBeGreaterThan(0);

    const rebindSpy = vi.spyOn(seam.changes, 'rebindRoot');

    // 仅调整非主目录顺序，activeCwd 未变
    await sm.sessionWorkspaceUpdate({ sessionId: 's1', members: [dirB, dirA] });
    expect(rebindSpy).not.toHaveBeenCalled();
    expect(seam.changes.keepHashes('s1')).toEqual(initialHashes);

    // 显式切换 activeCwd 到 dirB
    await sm.sessionWorkspaceUpdate({ sessionId: 's1', members: [dirB, dirA], activeCwd: dirB });
    expect(rebindSpy).toHaveBeenCalledWith('s1', dirB, false, { preserveIsolateHistory: true });
    expect(seam.changes.keepHashes('s1')).toEqual([]);
    expect(existsSync(join(state.dir, 'changes', 's1.json'))).toBe(false);
  });

  it('5. worktreeManageRemoveCheckout 删除孤儿检出销毁影子库，宿主持有检出保留影子库', async () => {
    const { sm, seam } = setupSM();
    const rootBase = realpathSync.native(mkdtempSync(join(tmpdir(), 'wt-manage-')));
    dirs.push(rootBase);
    const sourceRepo = makeWorkDir(rootBase, 'repo');
    const orphanWt = makeWorkDir(rootBase, 'wt-orphan');
    const heldWt = makeWorkDir(rootBase, 'wt-held');

    // 5a: 孤儿检出
    await seam.changes.onTurnStart('orphan-tmp', orphanWt);
    expect(existsSync(join(shadowRepoDir(orphanWt), 'HEAD'))).toBe(true);
    vi.spyOn(worktreeService, 'manageRemoveCheckout').mockResolvedValue({ branch: 'cs/orphan', branchKept: false });
    await sm.worktreeManageRemoveCheckout({ path: orphanWt });
    expect(existsSync(shadowRepoDir(orphanWt))).toBe(false);

    // 5b: 仍有宿主会话持有的检出
    await seam.changes.onTurnStart('s1', heldWt);
    expect(existsSync(join(shadowRepoDir(heldWt), 'HEAD'))).toBe(true);
    injectWorkSession(seam, 's1', {
      cwd: heldWt,
      worktree: {
        branch: 'cs/held',
        entries: [{ sourceRepo, repoRoot: sourceRepo, branch: 'cs/held', path: heldWt, managed: true, baseCommit: 'abc' }],
      },
    });
    vi.spyOn(worktreeService, 'manageRemoveCheckout').mockResolvedValue({ branch: 'cs/held', branchKept: true });
    await sm.worktreeManageRemoveCheckout({ path: heldWt });
    expect(existsSync(join(shadowRepoDir(heldWt), 'HEAD'))).toBe(true);
  });

  it('6. 仅剩已终态赛马角色会话（meta.worktree 缺失、familyLinked）时，删除检出不阻断影子库销毁', async () => {
    const { sm, seam } = setupSM();
    const rootBase = realpathSync.native(mkdtempSync(join(tmpdir(), 'wt-race-leak-')));
    dirs.push(rootBase);
    const wtPath = makeWorkDir(rootBase, 'wt-race-dead');

    await seam.changes.onTurnStart('race-role-1', wtPath);
    expect(existsSync(join(shadowRepoDir(wtPath), 'HEAD'))).toBe(true);
    injectWorkSession(seam, 'race-role-1', { cwd: wtPath, raceId: 'race-1' });

    vi.spyOn(worktreeService, 'manageRemoveCheckout').mockResolvedValue({ branch: 'cs/race', branchKept: false });
    await sm.worktreeManageRemoveCheckout({ path: wtPath });
    expect(existsSync(shadowRepoDir(wtPath))).toBe(false);
  });

  it('7. SessionManager.delete 删除含 entry.relCwd 子目录 worktree 宿主后销毁已终态派生子目录影子库，但在跑派生会话仍受保护；归档宿主向派生子会话继承归档态', async () => {
    const { sm, seam } = setupSM();
    const rootBase = realpathSync.native(mkdtempSync(join(tmpdir(), 'wt-relcwd-del-')));
    dirs.push(rootBase);
    const sourceRepo = makeWorkDir(rootBase, 'mono');
    const wtRoot = makeWorkDir(rootBase, 'wt-mono');
    const wtSub = makeWorkDir(wtRoot, 'packages/web');

    // 7a. 宿主归档后，隐藏派生子会话在 listShadowRepos 中必须继承归档态（归类为 archived 而非 active）
    await seam.changes.onTurnStart('race-archived', wtSub);
    injectWorkSession(seam, 'host-arch', { cwd: wtSub, archived: true });
    injectWorkSession(seam, 'race-archived', { cwd: wtSub, raceId: 'r-arch', parentId: 'host-arch' });
    const repos = await sm.listShadowRepos();
    const subRepo = repos.find((r) => r.root === wtSub);
    expect(subRepo?.status).toBe('archived');
    expect(subRepo?.activeSessions).toBe(0);

    // 7b. 删除宿主会话并物理清理 worktree 后，若派生角色在跑（status=running）则保护影子库；若已终态（idle）则销毁
    const wtRoot2 = makeWorkDir(rootBase, 'wt-mono-2');
    const wtSub2 = makeWorkDir(wtRoot2, 'packages/app');
    await seam.changes.onTurnStart('race-busy', wtSub2);
    expect(existsSync(join(shadowRepoDir(wtSub2), 'HEAD'))).toBe(true);
    injectWorkSession(seam, 'host-del-1', {
      cwd: wtSub2,
      worktree: {
        branch: 'cs/sub1',
        entries: [
          {
            sourceRepo,
            repoRoot: sourceRepo,
            branch: 'cs/sub1',
            path: wtRoot2,
            relCwd: 'packages/app',
            managed: true,
            baseCommit: 'abc',
          },
        ],
      },
    });
    injectWorkSession(seam, 'race-busy', { cwd: wtSub2, raceId: 'r-busy', parentId: 'host-del-1', status: 'running' });

    const cleanupSpy = vi.spyOn(worktreeService, 'cleanup').mockImplementation(async (wt) => {
      for (const e of wt.entries) rmSync(e.path, { recursive: true, force: true });
    });
    cleanups.push(() => cleanupSpy.mockRestore());

    await sm.delete('host-del-1');
    // 派生子会话仍在 running → 保护影子库不误删（delete() 已 await 清理完成，无需 setTimeout）
    expect(existsSync(join(shadowRepoDir(wtSub2), 'HEAD'))).toBe(true);

    // 派生角色已终态（idle）→ 删除新宿主后物理清理成功即确定性销毁子目录影子库
    const wtRoot3 = makeWorkDir(rootBase, 'wt-mono-3');
    const wtSub3 = makeWorkDir(wtRoot3, 'packages/api');
    await seam.changes.onTurnStart('race-idle', wtSub3);
    expect(existsSync(join(shadowRepoDir(wtSub3), 'HEAD'))).toBe(true);
    injectWorkSession(seam, 'host-del-2', {
      cwd: wtSub3,
      worktree: {
        branch: 'cs/sub2',
        entries: [
          {
            sourceRepo,
            repoRoot: sourceRepo,
            branch: 'cs/sub2',
            path: wtRoot3,
            relCwd: 'packages/api',
            managed: true,
            baseCommit: 'abc',
          },
        ],
      },
    });
    injectWorkSession(seam, 'race-idle', { cwd: wtSub3, raceId: 'r-idle', parentId: 'host-del-2', status: 'idle' });
    await sm.delete('host-del-2');
    expect(existsSync(shadowRepoDir(wtSub3))).toBe(false);
  });

  it('8. 无 parentId 或自指成环的非活跃派生会话自动归档分类；多会话共享 worktree 时任一在跑均阻断删除检出', async () => {
    const { sm, seam } = setupSM();
    const rootBase = realpathSync.native(mkdtempSync(join(tmpdir(), 'wt-orphan-derived-')));
    dirs.push(rootBase);
    const dirNoParent = makeWorkDir(rootBase, 'no-parent');
    const dirCycle = makeWorkDir(rootBase, 'cycle-parent');

    await seam.changes.onTurnStart('race-noparent', dirNoParent);
    await seam.changes.onTurnStart('race-cycle-a', dirCycle);
    injectWorkSession(seam, 'race-noparent', { cwd: dirNoParent, raceId: 'r-orphan' });
    injectWorkSession(seam, 'race-cycle-a', { cwd: dirCycle, raceId: 'r-cyc', parentId: 'race-cycle-b' });
    injectWorkSession(seam, 'race-cycle-b', { cwd: dirCycle, raceId: 'r-cyc', parentId: 'race-cycle-a' });

    const repos = await sm.listShadowRepos();
    expect(repos.find((r) => r.root === dirNoParent)?.status).toBe('archived');
    expect(repos.find((r) => r.root === dirCycle)?.status).toBe('archived');

    // 多会话共享第二仓 worktree：第一个 holder 空闲、第二个共享会话正在执行（cwd 在第一仓，worktree.entries 含第二仓）→ 必须阻断删检出
    const repoA = makeWorkDir(rootBase, 'repo-a');
    const repoB = makeWorkDir(rootBase, 'repo-b');
    const wtA = makeWorkDir(rootBase, 'wt-a');
    const wtB = makeWorkDir(rootBase, 'wt-b');
    const sharedWt = {
      branch: 'cs/shared',
      entries: [
        { sourceRepo: repoA, repoRoot: repoA, branch: 'cs/shared', path: wtA, managed: true, baseCommit: 'a1' },
        { sourceRepo: repoB, repoRoot: repoB, branch: 'cs/shared', path: wtB, managed: true, baseCommit: 'b1' },
      ],
    };
    injectWorkSession(seam, 'holder-idle', { cwd: wtA, worktree: sharedWt, status: 'idle' });
    injectWorkSession(seam, 'holder-busy', { cwd: wtA, worktree: sharedWt, status: 'running' });

    await expect(sm.worktreeManageRemoveCheckout({ path: wtB })).rejects.toThrow(/执行中|running/);
  });

  it('9. fork/切引擎活跃宿主 S1(parentId: S0) 的派生子会话在 S0 归档或删除后仍保持 active 并被 gcLiveSessionIdsForRoot 保活', async () => {
    const { sm, seam } = setupSM();
    const rootBase = realpathSync.native(mkdtempSync(join(tmpdir(), 'wt-fork-host-')));
    dirs.push(rootBase);
    const dirArchivedAncestor = makeWorkDir(rootBase, 'fork-from-archived');
    const dirDeletedAncestor = makeWorkDir(rootBase, 'fork-from-deleted');

    // 场景 A：S0 已归档 ← 活跃 fork 宿主 S1(parentId: S0, 非派生) ← 派生角色 R1(parentId: S1)
    await seam.changes.onTurnStart('r1-derived', dirArchivedAncestor);
    injectWorkSession(seam, 's0-archived', { cwd: dirArchivedAncestor, archived: true });
    injectWorkSession(seam, 's1-fork-active', { cwd: dirArchivedAncestor, parentId: 's0-archived', archived: false });
    injectWorkSession(seam, 'r1-derived', { cwd: dirArchivedAncestor, raceId: 'race-fork', parentId: 's1-fork-active' });

    // 场景 B：S0 已删除 ← 活跃切引擎宿主 S2(parentId: 's0-gone') ← 派生角色 R2(parentId: S2)
    await seam.changes.onTurnStart('r2-derived', dirDeletedAncestor);
    injectWorkSession(seam, 's2-switch-active', { cwd: dirDeletedAncestor, parentId: 's0-gone', archived: false });
    injectWorkSession(seam, 'r2-derived', { cwd: dirDeletedAncestor, raceId: 'race-switch', parentId: 's2-switch-active' });

    const repos = await sm.listShadowRepos();
    const repoA = repos.find((r) => r.root === dirArchivedAncestor);
    const repoB = repos.find((r) => r.root === dirDeletedAncestor);
    expect(repoA?.status).toBe('active');
    expect(repoA?.activeSessions).toBe(2); // s1-fork-active + r1-derived
    expect(repoB?.status).toBe('active');
    expect(repoB?.activeSessions).toBe(2); // s2-switch-active + r2-derived

    // gcLiveSessionIdsForRoot 必须同样包含 R1 与 R2，绝不被 prune-archived / gc 误裁
    const liveA = [...(seam.changes.gcLiveSessionIdsForRoot?.(dirArchivedAncestor) ?? [])];
    const liveB = [...(seam.changes.gcLiveSessionIdsForRoot?.(dirDeletedAncestor) ?? [])];
    expect(liveA).toContain('r1-derived');
    expect(liveB).toContain('r2-derived');
  });
});
