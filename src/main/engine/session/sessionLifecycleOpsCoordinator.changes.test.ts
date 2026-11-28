import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

const userData = vi.hoisted(() => {
  const sep = process.platform === 'win32' ? '\\' : '/';
  const raw = process.env.TEMP || process.env.TMP || (process.platform === 'win32' ? process.cwd() : '/tmp');
  const base = /^([A-Za-z]:[\\/]|\\|\/)/.test(raw) ? raw : `${process.cwd()}${sep}${raw}`;
  return `${base}${sep}cs-coord-changes-${process.pid}-${Date.now()}`;
});

vi.mock('electron', () => ({
  app: { getPath: () => userData },
}));

import type { SessionMeta } from '@shared/types';
import { ChangeTracker } from '../changeTracker';
import {
  classifySessionChangeGitStates,
  classifySessionChangeGitStatesDetailed,
} from '../../worktree/sessionGitState';
import { SessionLifecycleOpsCoordinator, type LifecycleOpsHost } from './sessionLifecycleOpsCoordinator';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  }).trim();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

afterAll(() => {
  rmSync(userData, { recursive: true, force: true });
});

describe('SessionLifecycleOpsCoordinator 变更提交态与批量接受/回退安全闸（真实 Git + 真实 ChangeTracker）', () => {
  it('部分提交时：changesList 准确标注提交态，批量回退/单文件回退/批量接受均跳过已提交文件', async () => {
    mkdirSync(userData, { recursive: true });
    const repo = makeTempDir('cs-coord-changes-repo-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'Test User']);
    const committedFile = join(repo, 'committed.ts');
    const pendingFile = join(repo, 'pending.ts');
    writeFileSync(committedFile, 'orig-committed\n');
    writeFileSync(pendingFile, 'orig-pending\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'init']);

    const tracker = new ChangeTracker();
    const sid = 'sess-partial-commit';
    await tracker.onTurnStart(sid, repo);
    tracker.noteEdit(sid, committedFile, repo);
    tracker.noteEdit(sid, pendingFile, repo);
    writeFileSync(committedFile, 'ai-committed\n');
    writeFileSync(pendingFile, 'ai-pending\n');
    await tracker.scanTurnEnd(sid, repo);

    // 仅提交 committed.ts，保留 pending.ts 未提交
    git(repo, ['add', 'committed.ts']);
    git(repo, ['commit', '-m', 'commit one file']);

    const meta = {
      id: sid,
      title: 'test',
      cwd: repo,
      chatMode: 'work',
      engine: 'codex',
      status: 'idle',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as SessionMeta;
    const sessions = new Map([[sid, { meta } as unknown as Parameters<LifecycleOpsHost['sessions']['set']>[1]]]);
    const host = {
      sessions,
      changes: tracker,
      worktree: {
        classifySessionChanges: classifySessionChangeGitStates,
        classifySessionChangesDetailed: classifySessionChangeGitStatesDetailed,
      },
      recoveredChangeSessions: new Set([sid]),
      effectiveWorkspaceRoots: () => [repo],
      getMessages: () => [],
    } as unknown as LifecycleOpsHost;
    const coord = new SessionLifecycleOpsCoordinator(host);

    const list1 = await coord.changesList(sid);
    const byName1 = new Map(list1.map((e) => [e.name, e]));
    expect(byName1.get('committed.ts')?.gitState).toBe('committed');
    expect(byName1.get('pending.ts')?.gitState).toBe('uncommitted');

    // 单文件回退已提交文件（含 force=true）：安全拒动（noop），磁盘内容不动
    const singleRes = await coord.changesRevert(sid, committedFile);
    expect(singleRes.reverted).toEqual([]);
    expect(readFileSync(committedFile, 'utf8')).toBe('ai-committed\n');
    const forceSingleRes = await coord.changesRevert(sid, committedFile, true);
    expect(forceSingleRes.reverted).toEqual([]);
    expect(readFileSync(committedFile, 'utf8')).toBe('ai-committed\n');

    // 批量全部接受：只接受 pending.ts，不把 committed.ts 写死进 accepted
    await coord.changesAccept(sid);
    const listAfterAccept = await coord.changesList(sid);
    const byNameAcc = new Map(listAfterAccept.map((e) => [e.name, e]));
    expect(byNameAcc.get('pending.ts')?.status).toBe('accepted');
    expect(byNameAcc.get('committed.ts')?.status).toBe('modified');
    expect(byNameAcc.get('committed.ts')?.gitState).toBe('committed');

    // 再开一回合修改 pending.ts（使其重新成为未提交），然后点「全部回退」：只回退 pending.ts，绝不动 committed.ts
    await tracker.onTurnStart(sid, repo);
    tracker.noteEdit(sid, pendingFile, repo);
    writeFileSync(pendingFile, 'ai-pending-v2\n');
    await tracker.scanTurnEnd(sid, repo);

    const batchRevert = await coord.changesRevert(sid);
    expect(batchRevert.reverted.map((p) => p.split(/[\\/]/).pop())).toEqual(['pending.ts']);
    expect(readFileSync(committedFile, 'utf8')).toBe('ai-committed\n');
    expect(readFileSync(pendingFile, 'utf8')).toBe('ai-pending\n');

    // 如果用户随后 git reset --mixed HEAD~1：committed.ts 自动回到 uncommitted，不再被锁在 accepted！
    git(repo, ['reset', '--mixed', 'HEAD~1']);
    const listAfterReset = await coord.changesList(sid);
    expect(listAfterReset.find((e) => e.name === 'committed.ts')?.gitState).toBe('uncommitted');
    expect(listAfterReset.find((e) => e.name === 'committed.ts')?.status).toBe('modified');
  }, 60_000);

  it('Git 探测失败时 changesRevert 走 fail-closed 中止，绝不静默回退已提交文件；删除未跟踪草稿零提交时可正常回退', async () => {
    mkdirSync(userData, { recursive: true });
    const repo = makeTempDir('cs-coord-failclosed-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'Test User']);
    const trackedFile = join(repo, 'a.ts');
    writeFileSync(trackedFile, 'v0\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'init']);

    // 会话前放一个未跟踪草稿 draft.ts
    const draftFile = join(repo, 'draft.ts');
    writeFileSync(draftFile, 'precious-draft\n');

    const tracker = new ChangeTracker();
    const sid = 'sess-failclosed';
    await tracker.onTurnStart(sid, repo);
    tracker.noteEdit(sid, trackedFile, repo);
    tracker.noteEdit(sid, draftFile, repo);
    writeFileSync(trackedFile, 'v1-committed\n');
    rmSync(draftFile);
    await tracker.scanTurnEnd(sid, repo);

    // 提交 trackedFile，不提交 draft.ts 的删除
    git(repo, ['add', 'a.ts']);
    git(repo, ['commit', '-m', 'commit a']);

    const meta = {
      id: sid,
      title: 'fail-closed',
      cwd: repo,
      chatMode: 'work',
      engine: 'codex',
      status: 'idle',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as SessionMeta;
    const sessions = new Map([[sid, { meta } as unknown as Parameters<LifecycleOpsHost['sessions']['set']>[1]]]);

    // 1. 探测返回 checkFailed=true → changesRevert 与 changesAccept 均必须抛错中止且不改动磁盘
    const failingCoord = new SessionLifecycleOpsCoordinator({
      sessions,
      changes: tracker,
      worktree: {
        classifySessionChangesDetailed: async () => ({ states: new Map(), checkFailed: true }),
      },
      recoveredChangeSessions: new Set([sid]),
      effectiveWorkspaceRoots: () => [repo],
      getMessages: () => [],
    } as unknown as LifecycleOpsHost);
    await expect(failingCoord.changesRevert(sid)).rejects.toThrow();
    await expect(failingCoord.changesAccept(sid)).rejects.toThrow();
    expect(readFileSync(trackedFile, 'utf8')).toBe('v1-committed\n');

    // 2. 正常探测下：被删的未跟踪 draft.ts 不应误标 committed，且可正常从影子快照回退找回
    const normalCoord = new SessionLifecycleOpsCoordinator({
      sessions,
      changes: tracker,
      worktree: {
        classifySessionChanges: classifySessionChangeGitStates,
        classifySessionChangesDetailed: classifySessionChangeGitStatesDetailed,
      },
      recoveredChangeSessions: new Set([sid]),
      effectiveWorkspaceRoots: () => [repo],
      getMessages: () => [],
    } as unknown as LifecycleOpsHost);
    const list = await normalCoord.changesList(sid);
    expect(list.find((e) => e.name === 'a.ts')?.gitState).toBe('committed');
    expect(list.find((e) => e.name === 'draft.ts')?.gitState).toBeUndefined();
    const res = await normalCoord.changesRevert(sid, draftFile);
    expect(res.reverted.map((p) => p.split(/[\\/]/).pop())).toEqual(['draft.ts']);
    expect(readFileSync(draftFile, 'utf8')).toBe('precious-draft\n');
    expect(readFileSync(trackedFile, 'utf8')).toBe('v1-committed\n');
  }, 60_000);

  it('影子降级输出 tracked:false 或旧台账 accepted 条目时，changesRevert 仍剥离降级标记并保护已提交文件；真实 ChangeTracker 产出 ignored 条目准确标 ignored', async () => {
    mkdirSync(userData, { recursive: true });
    const repo = makeTempDir('cs-coord-p0-bypass-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'Test User']);
    const committedFile = join(repo, 'committed.ts');
    const laterIgnoredFile = join(repo, 'secret.txt');
    writeFileSync(committedFile, 'v0\n');
    writeFileSync(laterIgnoredFile, 's0\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'init']);

    const tracker = new ChangeTracker();
    const sid = 'sess-p0-bypass';
    await tracker.onTurnStart(sid, repo);
    tracker.noteEdit(sid, committedFile, repo);
    tracker.noteEdit(sid, laterIgnoredFile, repo);
    writeFileSync(committedFile, 'v1-committed\n');
    writeFileSync(laterIgnoredFile, 's1-edited-then-ignored\n');
    await tracker.scanTurnEnd(sid, repo);

    // committed.ts 正常提交；secret.txt 在回合中被 git rm --cached 并加入 .gitignore 后提交，磁盘保留修改后的文件
    writeFileSync(join(repo, '.gitignore'), 'secret.txt\n');
    git(repo, ['rm', '--cached', 'secret.txt']);
    git(repo, ['add', 'committed.ts', '.gitignore']);
    git(repo, ['commit', '-m', 'commit code and ignore secret']);

    const meta = {
      id: sid,
      title: 'p0-bypass',
      cwd: repo,
      chatMode: 'work',
      engine: 'codex',
      status: 'idle',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as SessionMeta;
    const sessions = new Map([[sid, { meta } as unknown as Parameters<LifecycleOpsHost['sessions']['set']>[1]]]);

    // 1. 真实 ChangeTracker + 协调器链路：secret.txt 必须产出 gitState='ignored'（绝不误标 committed）
    const realCoord = new SessionLifecycleOpsCoordinator({
      sessions,
      changes: tracker,
      worktree: {
        classifySessionChanges: classifySessionChangeGitStates,
        classifySessionChangesDetailed: classifySessionChangeGitStatesDetailed,
      },
      recoveredChangeSessions: new Set([sid]),
      effectiveWorkspaceRoots: () => [repo],
      getMessages: () => [],
    } as unknown as LifecycleOpsHost);
    const list = await realCoord.changesList(sid);
    expect(list.find((e) => e.name === 'committed.ts')?.gitState).toBe('committed');
    expect(list.find((e) => e.name === 'secret.txt')?.gitState).toBe('ignored');

    // 2. 模拟影子 git 瞬时降级（listMerged 返回 tracked:false）与旧台账（无 baselineGitHead 且 status='accepted'）
    const degradedTracker = Object.create(tracker) as ChangeTracker;
    degradedTracker.listMerged = async () => [
      { path: committedFile, name: 'committed.ts', adds: 0, dels: 0, status: 'accepted', tracked: false, sessions: 1 },
    ];
    degradedTracker.baselineGitHeadFor = () => undefined;
    degradedTracker.baselineGitHeadsFor = () => new Map();
    const degradedCoord = new SessionLifecycleOpsCoordinator({
      sessions,
      changes: degradedTracker,
      worktree: {
        classifySessionChanges: classifySessionChangeGitStates,
        classifySessionChangesDetailed: classifySessionChangeGitStatesDetailed,
      },
      recoveredChangeSessions: new Set([sid]),
      effectiveWorkspaceRoots: () => [repo],
      getMessages: () => [],
    } as unknown as LifecycleOpsHost);

    // 无论是批量回退还是单文件 force=true 回退，都必须拦截并保留 committedFile 磁盘内容（未提交的 ignored 文件 secret.txt 仍按未提交处理）
    const bulkRes = await degradedCoord.changesRevert(sid, undefined, true);
    expect(bulkRes.reverted.map((p) => p.split(/[\\/]/).pop())).toEqual(['secret.txt']);
    expect(readFileSync(committedFile, 'utf8')).toBe('v1-committed\n');
    const singleRes = await degradedCoord.changesRevert(sid, committedFile, true);
    expect(singleRes.reverted).toEqual([]);
    expect(readFileSync(committedFile, 'utf8')).toBe('v1-committed\n');
  }, 60_000);

  it('同仓挂接子会话（Builder 早基线已提交 + 宿主晚基线未提交）按条目基线独立判定，安全闸精准跳过 Builder 已提交文件；非 Git 目录可正常回退', async () => {
    mkdirSync(userData, { recursive: true });
    const repo = makeTempDir('cs-coord-linked-head-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'Test User']);
    const builderFile = join(repo, 'builder.ts');
    const hostFile = join(repo, 'host.ts');
    writeFileSync(builderFile, 'b0\n');
    writeFileSync(hostFile, 'h0\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'H0']);

    const tracker = new ChangeTracker();
    const builderSid = 'sess-builder-early';
    const hostSid = 'sess-host-later';

    // Builder 在 H0 拍基线、改动 builder.ts 并提交到 H1
    await tracker.onTurnStart(builderSid, repo);
    tracker.noteEdit(builderSid, builderFile, repo);
    writeFileSync(builderFile, 'b1-committed\n');
    await tracker.scanTurnEnd(builderSid, repo);
    git(repo, ['add', 'builder.ts']);
    git(repo, ['commit', '-m', 'H1 builder commit']);

    // 宿主在 H1 拍基线、挂接 Builder 并修改未提交的 host.ts
    await tracker.onTurnStart(hostSid, repo);
    tracker.link(hostSid, builderSid, repo);
    tracker.noteEdit(hostSid, hostFile, repo);
    writeFileSync(hostFile, 'h1-dirty\n');
    await tracker.scanTurnEnd(hostSid, repo);

    const meta = {
      id: hostSid,
      title: 'linked-head',
      cwd: repo,
      chatMode: 'work',
      engine: 'codex',
      status: 'idle',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as SessionMeta;
    const coord = new SessionLifecycleOpsCoordinator({
      sessions: new Map([[hostSid, { meta } as unknown as Parameters<LifecycleOpsHost['sessions']['set']>[1]]]),
      changes: tracker,
      worktree: {
        classifySessionChanges: classifySessionChangeGitStates,
        classifySessionChangesDetailed: classifySessionChangeGitStatesDetailed,
      },
      recoveredChangeSessions: new Set([hostSid]),
      effectiveWorkspaceRoots: () => [repo],
      getMessages: () => [],
    } as unknown as LifecycleOpsHost);

    const list = await coord.changesList(hostSid);
    expect(list.find((e) => e.name === 'builder.ts')?.gitState).toBe('committed');
    expect(list.find((e) => e.name === 'host.ts')?.gitState).toBe('uncommitted');

    // 批量回退只回退未提交的 host.ts，绝不覆写 Builder 已提交的 builder.ts
    const rev = await coord.changesRevert(hostSid);
    expect(rev.reverted.map((p) => p.split(/[\\/]/).pop())).toEqual(['host.ts']);
    expect(readFileSync(builderFile, 'utf8')).toBe('b1-committed\n');
    expect(readFileSync(hostFile, 'utf8')).toBe('h0\n');

    // 非 Git 工作区：在中文 locale 下仍正常回退，绝不因英文正则失配触发 fail-closed 误杀
    const nonGit = makeTempDir('cs-coord-nongit-');
    const plainFile = join(nonGit, 'plain.ts');
    writeFileSync(plainFile, 'before\n');
    const nonGitSid = 'sess-nongit-revert';
    await tracker.onTurnStart(nonGitSid, nonGit);
    tracker.noteEdit(nonGitSid, plainFile, nonGit);
    writeFileSync(plainFile, 'after\n');
    await tracker.scanTurnEnd(nonGitSid, nonGit);
    const ngMeta = { ...meta, id: nonGitSid, cwd: nonGit } as SessionMeta;
    const ngCoord = new SessionLifecycleOpsCoordinator({
      sessions: new Map([[nonGitSid, { meta: ngMeta } as unknown as Parameters<LifecycleOpsHost['sessions']['set']>[1]]]),
      changes: tracker,
      worktree: {
        classifySessionChanges: classifySessionChangeGitStates,
        classifySessionChangesDetailed: classifySessionChangeGitStatesDetailed,
      },
      recoveredChangeSessions: new Set([nonGitSid]),
      effectiveWorkspaceRoots: () => [nonGit],
      getMessages: () => [],
    } as unknown as LifecycleOpsHost);
    const ngRev = await ngCoord.changesRevert(nonGitSid);
    expect(ngRev.reverted.map((p) => p.split(/[\\/]/).pop())).toEqual(['plain.ts']);
    expect(readFileSync(plainFile, 'utf8')).toBe('before\n');
  }, 60_000);
});
