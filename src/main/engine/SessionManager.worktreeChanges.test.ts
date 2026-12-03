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
  state.dir = realpathSync(mkdtempSync(join(tmpdir(), 'sm-wt-changes-')));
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
    const rootBase = realpathSync(mkdtempSync(join(tmpdir(), 'wt-merge-')));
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
    const rootBase = realpathSync(mkdtempSync(join(tmpdir(), 'wt-kept-')));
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
    const rootBase = realpathSync(mkdtempSync(join(tmpdir(), 'wt-mig-')));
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
    expect(rebindSpy).toHaveBeenCalledWith('s1', dirB, false);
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
});
