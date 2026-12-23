import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { ChangeTracker } from '../changeTracker';
import { isRepoBookkeepingRel } from '../changeTrackerAttribution';
import { trackToolUpsertAttribution } from '../fileMutationRisk';
import {
  classifySessionChangeGitStates,
  classifySessionChangeGitStatesDetailed,
} from '../../worktree/sessionGitState';
import { SessionLifecycleOpsCoordinator, type LifecycleOpsHost } from './sessionLifecycleOpsCoordinator';
import { changeTrackerSeam, createTestLiveSession, makeTestAppSettings } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';

function makeLifecycleHost(opts: {
  meta: SessionMeta;
  changes: LifecycleOpsHost['changes'];
  worktree?: Partial<LifecycleOpsHost['worktree']>;
  roots?: string[];
}): LifecycleOpsHost {
  const sid = opts.meta.id;
  const sessions = new Map([[sid, createTestLiveSession(opts.meta)]]);
  const unused = (name: string) => () => {
    throw new Error(`unused host method: ${name}`);
  };
  return {
    sessions,
    settings: { get: () => makeTestAppSettings() },
    userDataDir: userData,
    trust: { isTrusted: async () => ({ trusted: true, source: 'store' as const }), confirm: async () => ({ propagated: true }) },
    worktree: {
      create: unused('worktree.create'),
      markOwnership: unused('worktree.markOwnership'),
      precheckDelete: unused('worktree.precheckDelete'),
      cleanup: unused('worktree.cleanup'),
      classifySessionChanges: classifySessionChangeGitStates,
      classifySessionChangesDetailed: classifySessionChangeGitStatesDetailed,
      ...opts.worktree,
    },
    createUntrustedWorkspaceError: (e, c) => new Error(`untrusted ${e}:${c}`),
    createWorktreeError: (code, message) => new Error(`${code}: ${message}`),
    mapRootToWorktree: (_wt, r) => r,
    sharesWorktree: () => false,
    supportsAgentPreset: () => true,
    retainTowerSessionHint: () => undefined,
    messageStore: { evict: async () => undefined, delete: async () => undefined },
    changes: opts.changes,
    usageRollbackLedger: { append: async () => undefined },
    usageCheckpointLedger: { removeTurns: async () => undefined },
    usageLedger: { append: async () => undefined },
    closingSessions: new Set(),
    closingInFlight: new Map(),
    undoingSessions: new Set(),
    retiredPromptMarks: new Map(),
    recoveredChangeSessions: new Set([sid]),
    scanSettle: new Map(),
    getTarget: () => undefined,
    require: (id) => {
      const s = sessions.get(id);
      if (!s) throw new Error(`missing session ${id}`);
      return s;
    },
    policyOf: unused('policyOf'),
    effectiveWorkspaceRoots: () => opts.roots ?? [opts.meta.cwd],
    makeScratchDir: (id) => join(userData, 'scratch', id),
    forkWindowFor: async () => undefined,
    nativeHandover: unused('nativeHandover'),
    startRuntime: async () => undefined,
    trackStarting: async (_s, p) => p,
    saveMessages: async () => undefined,
    getMessages: () => [],
    messagesFile: (id) => join(userData, 'messages', `${id}.json`),
    isDispatching: () => false,
    raceActiveForHost: () => false,
    cancelTurnRetry: () => undefined,
    checkpointInFlightUsage: () => undefined,
    markRetiredEpoch: () => undefined,
    bumpAdapterEpoch: () => 0,
    clearPendingSteerEcho: () => undefined,
    abortPendingDispatches: () => false,
    clearSubagentTranscriptCache: () => undefined,
    flushBackgroundUsage: () => undefined,
    resetEngineBgTasks: () => undefined,
    releaseBuiltinMcpSession: () => undefined,
    emitLocal: () => undefined,
    onSessionClosed: () => undefined,
    pruneSubagentApplyPending: () => undefined,
    onSessionDeletedState: () => undefined,
    usageRows: () => [],
    dropUsageRowCacheEntry: () => undefined,
    dropSearchIndex: () => undefined,
    flushBatchNow: () => undefined,
    replaySeedBudgetForSync: () => 0,
    queueSeedDocumentUpgrade: () => undefined,
    forward: () => undefined,
    notifyMetasChanged: () => undefined,
    persistMetas: () => undefined,
    prepareRaceContextHandover: unused('prepareRaceContextHandover'),
    forgetSessionRuntimeStateOnClose: () => undefined,
    resetSessionMetaOnUndo: () => undefined,
  };
}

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
    const coord = new SessionLifecycleOpsCoordinator(
      makeLifecycleHost({ meta, changes: tracker, roots: [repo] }),
    );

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
    // 1. 探测返回 checkFailed=true → changesRevert 与 changesAccept 均必须抛错中止且不改动磁盘
    const failingCoord = new SessionLifecycleOpsCoordinator(
      makeLifecycleHost({
        meta,
        changes: tracker,
        worktree: {
          classifySessionChangesDetailed: async () => ({ states: new Map(), checkFailed: true }),
        },
        roots: [repo],
      }),
    );
    await expect(failingCoord.changesRevert(sid)).rejects.toThrow();
    await expect(failingCoord.changesAccept(sid)).rejects.toThrow();
    expect(readFileSync(trackedFile, 'utf8')).toBe('v1-committed\n');

    // 2. 正常探测下：被删的未跟踪 draft.ts 不应误标 committed，且可正常从影子快照回退找回
    const normalCoord = new SessionLifecycleOpsCoordinator(
      makeLifecycleHost({ meta, changes: tracker, roots: [repo] }),
    );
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
    // 1. 真实 ChangeTracker + 协调器链路：secret.txt 必须产出 gitState='ignored'（绝不误标 committed）
    const realCoord = new SessionLifecycleOpsCoordinator(
      makeLifecycleHost({ meta, changes: tracker, roots: [repo] }),
    );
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
    const degradedCoord = new SessionLifecycleOpsCoordinator(
      makeLifecycleHost({ meta, changes: degradedTracker, roots: [repo] }),
    );

    // 方案 2A：批量回退跳过已提交与已忽略文件；单文件回退仍允许显式回退有基线的已忽略文件，但坚决拦截已提交文件
    const bulkRes = await degradedCoord.changesRevert(sid, undefined, true);
    expect(bulkRes.reverted).toEqual([]);
    expect(readFileSync(committedFile, 'utf8')).toBe('v1-committed\n');
    expect(readFileSync(laterIgnoredFile, 'utf8')).toBe('s1-edited-then-ignored\n');
    const singleCommittedRes = await degradedCoord.changesRevert(sid, committedFile, true);
    expect(singleCommittedRes.reverted).toEqual([]);
    expect(readFileSync(committedFile, 'utf8')).toBe('v1-committed\n');
    const singleIgnoredRes = await degradedCoord.changesRevert(sid, laterIgnoredFile, true);
    expect(singleIgnoredRes.reverted.map((p) => p.split(/[\\/]/).pop())).toEqual(['secret.txt']);
    expect(readFileSync(laterIgnoredFile, 'utf8')).toBe('s0\n');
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
    const coord = new SessionLifecycleOpsCoordinator(
      makeLifecycleHost({ meta, changes: tracker, roots: [repo] }),
    );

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
    const ngCoord = new SessionLifecycleOpsCoordinator(
      makeLifecycleHost({ meta: ngMeta, changes: tracker, roots: [nonGit] }),
    );
    const ngRev = await ngCoord.changesRevert(nonGitSid);
    expect(ngRev.reverted.map((p) => p.split(/[\\/]/).pop())).toEqual(['plain.ts']);
    expect(readFileSync(plainFile, 'utf8')).toBe('before\n');
  }, 60_000);

  it('方案 1A/2A 端到端：基线前 .gitignore 文件经 E2 编辑进入清单（tracked:false, ignored）、排除重目录与 shell 产物、批量操作跳过且回退不误删现存忽略文件', async () => {
    mkdirSync(userData, { recursive: true });
    const repo = makeTempDir('cs-coord-gitignore-e2-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'Test User']);
    writeFileSync(join(repo, '.gitignore'), '.env.local\n.env.example\n*.log\ndist/\n');
    const appFile = join(repo, 'app.ts');
    const revertedFile = join(repo, 'reverted.ts');
    const forceTrackedFile = join(repo, '.env.example');
    const envLocalFile = join(repo, '.env.local');
    writeFileSync(appFile, 'app-v0\n');
    writeFileSync(revertedFile, 'rev-v0\n');
    writeFileSync(forceTrackedFile, 'EXAMPLE=0\n');
    writeFileSync(envLocalFile, 'SECRET=pre-existing\n');
    git(repo, ['add', '.gitignore', 'app.ts', 'reverted.ts']);
    git(repo, ['add', '-f', '.env.example']);
    git(repo, ['commit', '-m', 'init with gitignore and force-tracked file']);

    const tracker = new ChangeTracker();
    const sid = 'sess-gitignore-e2';
    await tracker.onTurnStart(sid, repo);

    // 1. E2 编辑普通文件、恢复到基线的普通文件、基线前被忽略的 .env.local、被 git add -f 强跟的 .env.example、重目录 dist/bundle.js
    tracker.noteEdit(sid, appFile, repo);
    writeFileSync(appFile, 'app-v1\n');
    tracker.noteEdit(sid, revertedFile, repo);
    writeFileSync(revertedFile, 'rev-temp\n');
    writeFileSync(revertedFile, 'rev-v0\n'); // 改回基线 → 应正常剪枝
    tracker.noteEdit(sid, envLocalFile, repo);
    writeFileSync(envLocalFile, 'SECRET=updated-by-ai\n');
    tracker.noteEdit(sid, forceTrackedFile, repo);
    writeFileSync(forceTrackedFile, 'EXAMPLE=1\n');
    mkdirSync(join(repo, 'dist'), { recursive: true });
    const distFile = join(repo, 'dist', 'bundle.js');
    tracker.noteEdit(sid, distFile, repo);
    writeFileSync(distFile, 'console.log(1)\n');
    // 2. Shell 产物（无 E2 证据）
    writeFileSync(join(repo, 'build.log'), 'log line\n');
    await tracker.scanTurnEnd(sid, repo);

    const meta = {
      id: sid,
      title: 'gitignore-e2',
      cwd: repo,
      chatMode: 'work',
      engine: 'codex',
      status: 'idle',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as SessionMeta;
    const coord = new SessionLifecycleOpsCoordinator(
      makeLifecycleHost({ meta, changes: tracker, roots: [repo] }),
    );

    const list = await coord.changesList(sid);
    const byName = new Map(list.map((e) => [e.name, e]));
    expect(byName.get('app.ts')?.gitState).toBe('uncommitted');
    expect(byName.get('app.ts')?.tracked).not.toBe(false);
    // .env.local 经 E2 保留：tracked=false, gitState='ignored'
    expect(byName.get('.env.local')?.tracked).toBe(false);
    expect(byName.get('.env.local')?.gitState).toBe('ignored');
    // git add -f 强制跟踪文件：由真实 Git 覆写为 uncommitted，不误标 ignored
    expect(byName.get('.env.example')?.gitState).toBe('uncommitted');
    // 改回基线的普通文件、重目录 dist/*、无 E2 的 shell 产物 *.log 一律不进清单
    expect(byName.has('reverted.ts')).toBe(false);
    expect(byName.has('bundle.js')).toBe(false);
    expect(byName.has('build.log')).toBe(false);

    // 3. 批量回退（含 force=true）只回退未提交文件，跳过 .env.local 且绝不误删磁盘上的 .env.local
    const bulkRev = await coord.changesRevert(sid, undefined, true);
    expect(bulkRev.reverted.map((p) => p.split(/[\\/]/).pop())).toEqual(['app.ts']);
    expect(readFileSync(appFile, 'utf8')).toBe('app-v0\n');
    expect(readFileSync(envLocalFile, 'utf8')).toBe('SECRET=updated-by-ai\n');

    // 4. 直接单文件 force=true 回退无影子基线的 .env.local：必须安全跳过，绝不按「不在基线=新建」删除用户文件
    const singleEnvRev = await coord.changesRevert(sid, envLocalFile, true);
    expect(singleEnvRev.reverted).toEqual([]);
    expect(readFileSync(envLocalFile, 'utf8')).toBe('SECRET=updated-by-ai\n');

    // 5. 批量接受跳过 .env.local，保留在已忽略清单中
    tracker.noteEdit(sid, appFile, repo);
    writeFileSync(appFile, 'app-v2\n');
    await tracker.scanTurnEnd(sid, repo);
    await coord.changesAccept(sid);
    const afterAccept = await coord.changesList(sid);
    expect(afterAccept.find((e) => e.name === 'app.ts')?.status).toBe('accepted');
    expect(afterAccept.find((e) => e.name === '.env.local')?.gitState).toBe('ignored');
    expect(afterAccept.find((e) => e.name === '.env.local')?.status).not.toBe('accepted');

    // 6. 非 Git 目录带 .gitignore：E2 忽略文件同样产出 ignored，且批量回退跳过它
    const nonGit = makeTempDir('cs-coord-nongit-ignore-');
    writeFileSync(join(nonGit, '.gitignore'), 'local.secret\n');
    const ngNormal = join(nonGit, 'note.md');
    const ngIgnored = join(nonGit, 'local.secret');
    writeFileSync(ngNormal, 'n0\n');
    writeFileSync(ngIgnored, 'sec-0\n');
    const ngSid = 'sess-nongit-ignore';
    await tracker.onTurnStart(ngSid, nonGit);
    tracker.noteEdit(ngSid, ngNormal, nonGit);
    writeFileSync(ngNormal, 'n1\n');
    tracker.noteEdit(ngSid, ngIgnored, nonGit);
    writeFileSync(ngIgnored, 'sec-1\n');
    await tracker.scanTurnEnd(ngSid, nonGit);
    const ngCoord = new SessionLifecycleOpsCoordinator(
      makeLifecycleHost({ meta: { ...meta, id: ngSid, cwd: nonGit }, changes: tracker, roots: [nonGit] }),
    );
    const ngList = await ngCoord.changesList(ngSid);
    expect(ngList.find((e) => e.name === 'local.secret')?.gitState).toBe('ignored');
    expect(ngList.find((e) => e.name === 'local.secret')?.tracked).toBe(false);
    const ngBulk = await ngCoord.changesRevert(ngSid);
    expect(ngBulk.reverted.map((p) => p.split(/[\\/]/).pop())).toEqual(['note.md']);
    expect(readFileSync(ngIgnored, 'utf8')).toBe('sec-1\n');
  }, 60_000);

  it('P0-1 数据安全：预存 .gitignore 文件在取消忽略/否定规则后，单文件/强回退/prompt undo/race 回退与跨重启均绝不误删原文件', async () => {
    mkdirSync(userData, { recursive: true });
    const repo = makeTempDir('cs-coord-unignore-protect-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'Test User']);
    const gitignoreFile = join(repo, '.gitignore');
    const keepEnv = join(repo, 'keep.env');
    const normalNew = join(repo, 'brand-new.ts');
    const codeFile = join(repo, 'code.ts');
    writeFileSync(gitignoreFile, 'keep.env\n');
    writeFileSync(codeFile, 'code-v0\n');
    writeFileSync(keepEnv, 'ORIGINAL_SECRET=keep-me\n');
    git(repo, ['add', '.gitignore', 'code.ts']);
    git(repo, ['commit', '-m', 'init']);

    const tracker = new ChangeTracker();
    const sid = 'sess-unignore-p0';
    await tracker.onTurnStart(sid, repo);
    await tracker.markPrompt(sid, repo, 'msg-1');

    // 同回合：AI 修改预存的 keep.env、取消 .gitignore 忽略（加否定规则）、改 code.ts 并新建正常文件 brand-new.ts
    tracker.noteEdit(sid, keepEnv, repo);
    writeFileSync(keepEnv, 'ORIGINAL_SECRET=keep-me\nAI_ADDED=1\n');
    tracker.noteEdit(sid, gitignoreFile, repo);
    writeFileSync(gitignoreFile, 'keep.env\n!keep.env\n');
    tracker.noteEdit(sid, codeFile, repo);
    writeFileSync(codeFile, 'code-v1\n');
    tracker.noteEdit(sid, normalNew, repo);
    writeFileSync(normalNew, 'export const fresh = true;\n');
    await tracker.scanTurnEnd(sid, repo);

    const meta = {
      id: sid,
      title: 'unignore-p0',
      cwd: repo,
      chatMode: 'work',
      engine: 'codex',
      status: 'idle',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as SessionMeta;
    const coord = new SessionLifecycleOpsCoordinator(
      makeLifecycleHost({ meta, changes: tracker, roots: [repo] }),
    );

    // 1. 单文件普通回退 & force=true 回退：必须阻断并保留 keep.env，绝不按「不在基线=新建」删除或抹空
    const rev1 = await coord.changesRevert(sid, keepEnv, false);
    expect(rev1.reverted).toEqual([]);
    expect(rev1.conflicts).toContain(keepEnv);
    expect(rev1.blocked?.[keepEnv]).toBe('git-invisible');
    expect(readFileSync(keepEnv, 'utf8')).toBe('ORIGINAL_SECRET=keep-me\nAI_ADDED=1\n');

    const revForce = await coord.changesRevert(sid, keepEnv, true);
    expect(revForce.reverted).toEqual([]);
    expect(revForce.conflicts).toContain(keepEnv);
    expect(readFileSync(keepEnv, 'utf8')).toBe('ORIGINAL_SECRET=keep-me\nAI_ADDED=1\n');

    // 2. Prompt 级 undoPreview / undoRevert：keep.env 必须进入 skipped['git-invisible'] 且不被删盘或抹空
    const preview = await tracker.undoPreview(sid, repo, 'msg-1');
    expect(preview?.skipped?.[keepEnv]).toBe('git-invisible');
    expect(preview?.files.some((f) => f.path === keepEnv)).toBe(false);

    // 3. Race 级 revertSessionsToBaseline：遇到无法安全回退的 keep.env 必须 fail-closed 回滚并返回 conflict
    const raceRes = await tracker.revertSessionsToBaseline([sid], repo);
    expect(raceRes.reverted).toBe(false);
    expect(raceRes.reason).toBe('conflict');
    expect(readFileSync(keepEnv, 'utf8')).toBe('ORIGINAL_SECRET=keep-me\nAI_ADDED=1\n');
    expect(readFileSync(codeFile, 'utf8')).toBe('code-v1\n');

    // 4. 正常新建的未忽略文件 brand-new.ts 仍可正常回退删除（保护不误伤正常新建文件）
    const revNormalNew = await coord.changesRevert(sid, normalNew, false);
    expect(revNormalNew.reverted).toContain(normalNew);

    // 5. 跨重启新建 ChangeTracker 实例后重新加载台账：protectedUntracked 持久化生效，prompt undo 与 force 回退仍保护 keep.env
    const reloaded = new ChangeTracker();
    const undoRes = await reloaded.undoRevert(sid, repo, 'msg-1');
    expect(undoRes.reverted).not.toContain(keepEnv);
    expect(readFileSync(keepEnv, 'utf8')).toBe('ORIGINAL_SECRET=keep-me\nAI_ADDED=1\n');
    const reloadedForce = await reloaded.revert(sid, repo, keepEnv, true);
    expect(reloadedForce.reverted).toEqual([]);
    expect(readFileSync(keepEnv, 'utf8')).toBe('ORIGINAL_SECRET=keep-me\nAI_ADDED=1\n');
  }, 60_000);

  it('P0-2/P1-2/P2-1：checkIgnored 失败 fail-closed、强跟文件接受留痕与再编辑/提交、真实 .git/info/exclude 归类与安全单文件回退', async () => {
    mkdirSync(userData, { recursive: true });
    const repo = makeTempDir('cs-coord-p1-p2-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'Test User']);
    writeFileSync(join(repo, '.gitignore'), '.env.local\n.env.example\n');
    // 真实仓库 .git/info/exclude 排除 info-excluded.txt
    mkdirSync(join(repo, '.git', 'info'), { recursive: true });
    writeFileSync(join(repo, '.git', 'info', 'exclude'), 'info-excluded.txt\n');

    const envLocal = join(repo, '.env.local');
    const envExample = join(repo, '.env.example');
    const infoExcluded = join(repo, 'info-excluded.txt');
    const appFile = join(repo, 'app.ts');
    writeFileSync(envLocal, 'LOCAL=0\n');
    writeFileSync(envExample, 'EX=0\n');
    writeFileSync(infoExcluded, 'INFO_ORIG\n');
    writeFileSync(appFile, 'app-0\n');
    git(repo, ['add', '.gitignore', 'app.ts']);
    git(repo, ['add', '-f', '.env.example']);
    git(repo, ['commit', '-m', 'init']);

    const tracker = new ChangeTracker();
    const sid = 'sess-p1-p2';
    await tracker.onTurnStart(sid, repo);
    tracker.noteEdit(sid, envLocal, repo);
    writeFileSync(envLocal, 'LOCAL=1\n');
    tracker.noteEdit(sid, envExample, repo);
    writeFileSync(envExample, 'EX=1\n');
    tracker.noteEdit(sid, infoExcluded, repo);
    writeFileSync(infoExcluded, 'INFO_AI\n');
    tracker.noteEdit(sid, appFile, repo);
    writeFileSync(appFile, 'app-1\n');
    await tracker.scanTurnEnd(sid, repo);

    const meta = {
      id: sid,
      title: 'p1-p2',
      cwd: repo,
      chatMode: 'work',
      engine: 'codex',
      status: 'idle',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as SessionMeta;
    const coord = new SessionLifecycleOpsCoordinator(
      makeLifecycleHost({ meta, changes: tracker, roots: [repo] }),
    );

    // 1. P2-1：真实 .git/info/exclude 文件保留影子基线（tracked !== false），真实 Git 归类为 ignored
    const list1 = await coord.changesList(sid);
    const byName1 = new Map(list1.map((e) => [e.name, e]));
    expect(byName1.get('info-excluded.txt')?.gitState).toBe('ignored');
    expect(byName1.get('info-excluded.txt')?.tracked).not.toBe(false);
    // 批量回退跳过 info-excluded.txt，显式单文件回退精确恢复基线内容（不删文件）
    const singleInfoRev = await coord.changesRevert(sid, infoExcluded);
    expect(singleInfoRev.reverted).toContain(infoExcluded);
    expect(readFileSync(infoExcluded, 'utf8')).toBe('INFO_ORIG\n');

    // 2. P1-2：强跟文件 .env.example（tracked:false, gitState:'uncommitted'）执行接受后必须留痕为 accepted（绝不摘账蒸发）
    await coord.changesAccept(sid, envExample);
    const afterAcc = await coord.changesList(sid);
    const accEx = afterAcc.find((e) => e.name === '.env.example');
    expect(accEx).toMatchObject({ status: 'accepted', tracked: false, gitState: 'uncommitted' });

    // 再次编辑后重新回到待接受 modified 态
    await tracker.onTurnStart(sid, repo);
    tracker.noteEdit(sid, envExample, repo);
    writeFileSync(envExample, 'EX=2\n');
    await tracker.scanTurnEnd(sid, repo);
    const afterReEdit = await coord.changesList(sid);
    expect(afterReEdit.find((e) => e.name === '.env.example')).toMatchObject({
      status: 'modified',
      tracked: false,
      gitState: 'uncommitted',
    });

    // 批量接受再次留痕，提交后真实 Git 自动升级为 committed
    await coord.changesAccept(sid);
    const afterBatchAcc = await coord.changesList(sid);
    expect(afterBatchAcc.find((e) => e.name === '.env.example')).toMatchObject({
      status: 'accepted',
      tracked: false,
      gitState: 'uncommitted',
    });
    git(repo, ['add', '.env.example']);
    git(repo, ['commit', '-m', 'commit force-tracked']);
    const afterCommit = await coord.changesList(sid);
    expect(afterCommit.find((e) => e.name === '.env.example')).toMatchObject({
      status: 'accepted',
      tracked: false,
      gitState: 'committed',
    });

    // 3. P0-2：当 shadow.checkIgnored 探测失败返回 unknown 时，scanTurnEnd 不剪枝且 revert fail-closed 不删盘
    const shadow = changeTrackerSeam(tracker).shadow;
    const origCheck = shadow.checkIgnored.bind(shadow);
    const envUnknown = join(repo, 'unknown-probe.local');
    writeFileSync(join(repo, '.gitignore'), '.env.local\n.env.example\nunknown-probe.local\n');
    writeFileSync(envUnknown, 'KEEP_WHEN_PROBE_FAILS\n');
    await tracker.onTurnStart(sid, repo);
    tracker.noteEdit(sid, envUnknown, repo);
    writeFileSync(envUnknown, 'KEEP_WHEN_PROBE_FAILS_V2\n');
    const spy = vi.spyOn(shadow, 'checkIgnored').mockImplementation(async (_root, rels) => ({
      ok: false,
      ignored: new Set<string>(),
      states: new Map((rels as string[]).map((r) => [r, 'unknown' as const])),
    }));
    try {
      await tracker.scanTurnEnd(sid, repo);
      const listDuringFail = await tracker.list(sid, repo);
      expect(listDuringFail.some((e) => e.path === envUnknown)).toBe(true);
      const revDuringFail = await tracker.revert(sid, repo, envUnknown, true);
      expect(revDuringFail.reverted).toEqual([]);
      expect(revDuringFail.conflicts).toContain(envUnknown);
      expect(readFileSync(envUnknown, 'utf8')).toBe('KEEP_WHEN_PROBE_FAILS_V2\n');
    } finally {
      spy.mockImplementation(origCheck);
      spy.mockRestore();
    }
  }, 60_000);

  it('二轮复审回归（P0-1/P0-2/P1-1/P2）：全局 ignore 隔离、POSIX 反斜杠全链路回退、已证实新建 vs 歧义文件、嵌套 .gitignore、absorb 与 linked 保护', async () => {
    mkdirSync(userData, { recursive: true });
    const repo = makeTempDir('cs-coord-r2-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'Test User']);

    // 1. P0-1：用户级全局 core.excludesFile 排除 global-keep.env，基线前即存在；同回合修改并删除全局忽略规则
    const globalIgnore = join(repo, '.global-ignore');
    const globalCfg = makeTempDir('cs-coord-gcfg-');
    const globalCfgFile = join(globalCfg, 'gitconfig');
    writeFileSync(globalIgnore, 'global-keep.env\n');
    writeFileSync(globalCfgFile, `[core]\n\texcludesFile = ${globalIgnore}\n`);
    const globalKeep = join(repo, 'global-keep.env');
    writeFileSync(globalKeep, 'GLOBAL_ORIG=1\n');

    // 2. P1-1 & 嵌套 .gitignore 准备
    const rootIgnore = join(repo, '.gitignore');
    writeFileSync(rootIgnore, 'new-confirmed.ts\nambiguous.env\n');
    mkdirSync(join(repo, 'sub'), { recursive: true });
    const subIgnore = join(repo, 'sub', '.gitignore');
    const subSecret = join(repo, 'sub', 'secret.env');
    writeFileSync(subIgnore, 'secret.env\n');
    writeFileSync(subSecret, 'SUB_ORIG=1\n');

    // 3. P0-2：POSIX 字面反斜杠文件 a\b（基线即存在）
    const bsFile = join(repo, 'a\\b');
    if (process.platform !== 'win32') {
      writeFileSync(bsFile, 'BS_ORIG=1\n');
    }

    git(repo, ['add', '.gitignore', 'sub/.gitignore', ...(process.platform !== 'win32' ? ['a\\b'] : [])]);
    git(repo, ['commit', '-m', 'init r2']);

    const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = globalCfgFile;
    try {
      const tracker = new ChangeTracker();
      const sid = 'sess-r2-main';
      await tracker.onTurnStart(sid, repo);
      await tracker.markPrompt(sid, repo, 'm-r2-1');

      // 1a. P0-1：修改 global-keep.env 并删除全局忽略规则
      tracker.noteEdit(sid, globalKeep, repo);
      writeFileSync(globalKeep, 'GLOBAL_AI=2\n');
      writeFileSync(globalIgnore, '');

      // 2a. P1-1 已证实新建：写盘前先 noteEdit（模拟 in_progress），再创建并同回合取消忽略
      const newConfirmed = join(repo, 'new-confirmed.ts');
      tracker.noteEdit(sid, newConfirmed, repo, { toolCallId: 'create-1', status: 'in_progress' });
      writeFileSync(newConfirmed, 'export const created = 1;\n');
      tracker.noteEdit(sid, newConfirmed, repo, { toolCallId: 'create-1', status: 'completed' });

      // 2b. P1-1 无法区分预存/新建：先写盘后才 noteEdit（无新建补丁），必须继续 fail-closed 保护
      const ambiguous = join(repo, 'ambiguous.env');
      writeFileSync(ambiguous, 'AMBIG=1\n');
      tracker.noteEdit(sid, ambiguous, repo, { toolCallId: 'write-amb', status: 'completed' });

      // 同回合取消根目录与子目录 .gitignore 规则
      tracker.noteEdit(sid, rootIgnore, repo);
      writeFileSync(rootIgnore, '');
      tracker.noteEdit(sid, subSecret, repo);
      writeFileSync(subSecret, 'SUB_AI=2\n');
      tracker.noteEdit(sid, subIgnore, repo);
      writeFileSync(subIgnore, '!secret.env\n');

      // 3a. P0-2：编辑 POSIX 反斜杠文件
      if (process.platform !== 'win32') {
        tracker.noteEdit(sid, bsFile, repo);
        writeFileSync(bsFile, 'BS_AI=2\n');
      }

      await tracker.scanTurnEnd(sid, repo);

      const meta = {
        id: sid,
        title: 'r2',
        cwd: repo,
        chatMode: 'work',
        engine: 'codex',
        status: 'idle',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      } as SessionMeta;
      const coord = new SessionLifecycleOpsCoordinator(
        makeLifecycleHost({ meta, changes: tracker, roots: [repo] }),
      );

      // 验证 P0-1：global-keep.env 有影子基线，force=true 回退恢复原文而不删盘
      const gRev = await coord.changesRevert(sid, globalKeep, true);
      expect(gRev.reverted).toContain(globalKeep);
      expect(existsSync(globalKeep)).toBe(true);
      expect(readFileSync(globalKeep, 'utf8')).toBe('GLOBAL_ORIG=1\n');

      // 验证 P1-1：已证实新建的 new-confirmed.ts 可干净回退删除；无法确认的 ambiguous.env 与嵌套 sub/secret.env 均受保护不删盘
      const newRev = await coord.changesRevert(sid, newConfirmed, false);
      expect(newRev.reverted).toContain(newConfirmed);
      expect(existsSync(newConfirmed)).toBe(false);

      const ambRev = await coord.changesRevert(sid, ambiguous, true);
      expect(ambRev.reverted).toEqual([]);
      expect(ambRev.conflicts).toContain(ambiguous);
      expect(existsSync(ambiguous)).toBe(true);

      const subRev = await coord.changesRevert(sid, subSecret, true);
      expect(subRev.reverted).toEqual([]);
      expect(subRev.conflicts).toContain(subSecret);
      expect(readFileSync(subSecret, 'utf8')).toBe('SUB_AI=2\n');

      // 验证 P0-2：POSIX 反斜杠文件普通回退 + undoLastRevert + force 回退 + prompt undo + race 回退全部保全文不删盘
      if (process.platform !== 'win32') {
        const bsRev = await coord.changesRevert(sid, bsFile, false);
        expect(bsRev.reverted).toContain(bsFile);
        expect(readFileSync(bsFile, 'utf8')).toBe('BS_ORIG=1\n');

        const restored = await coord.changesUndoRevert(sid);
        expect(restored).toContain(bsFile);
        expect(readFileSync(bsFile, 'utf8')).toBe('BS_AI=2\n');

        const bsForce = await coord.changesRevert(sid, bsFile, true);
        expect(bsForce.reverted).toContain(bsFile);
        expect(readFileSync(bsFile, 'utf8')).toBe('BS_ORIG=1\n');

        // 写回再测 prompt undo 与 race revert
        await tracker.onTurnStart(sid, repo);
        await tracker.markPrompt(sid, repo, 'm-bs-2');
        tracker.noteEdit(sid, bsFile, repo);
        writeFileSync(bsFile, 'BS_AI=3\n');
        await tracker.scanTurnEnd(sid, repo);
        const undoBs = await tracker.undoRevert(sid, repo, 'm-bs-2');
        expect(undoBs.reverted).toContain(bsFile);
        expect(readFileSync(bsFile, 'utf8')).toBe('BS_ORIG=1\n');

        const raceSid = 'sess-r2-race-bs';
        await tracker.onTurnStart(raceSid, repo);
        tracker.noteEdit(raceSid, bsFile, repo);
        writeFileSync(bsFile, 'BS_RACE=4\n');
        await tracker.scanTurnEnd(raceSid, repo);
        const raceBs = await tracker.revertSessionsToBaseline([raceSid], repo);
        expect(raceBs.reverted).toBe(true);
        expect(readFileSync(bsFile, 'utf8')).toBe('BS_ORIG=1\n');
      }

      // 验证 P2：XAgent absorb 与赛马 link 均保留 protectedUntracked 保护，绝不误删子会话预存忽略文件
      const childKeep = join(repo, 'child-keep.env');
      writeFileSync(rootIgnore, 'child-keep.env\n');
      writeFileSync(childKeep, 'CHILD_ORIG=1\n');
      const childSid = 'sess-r2-child';
      const parentSid = 'sess-r2-parent';
      await tracker.onTurnStart(parentSid, repo);
      await tracker.onTurnStart(childSid, repo);
      tracker.noteEdit(childSid, childKeep, repo);
      writeFileSync(childKeep, 'CHILD_AI=2\n');
      await tracker.scanTurnEnd(childSid, repo);
      // 取消忽略后验证 link 与 absorb 均保护 childKeep
      writeFileSync(rootIgnore, '');
      tracker.link(parentSid, childSid, repo);
      const linkedRev = await tracker.revertMerged(parentSid, repo, childKeep, true);
      expect(linkedRev.reverted).toEqual([]);
      expect(linkedRev.conflicts).toContain(childKeep);
      expect(readFileSync(childKeep, 'utf8')).toBe('CHILD_AI=2\n');

      tracker.absorb(parentSid, childSid, repo);
      const absorbedRev = await tracker.revert(parentSid, repo, childKeep, true);
      expect(absorbedRev.reverted).toEqual([]);
      expect(absorbedRev.conflicts).toContain(childKeep);
      expect(readFileSync(childKeep, 'utf8')).toBe('CHILD_AI=2\n');
    } finally {
      if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    }
  }, 60_000);

  it('三轮复审回归（P0-1/P0-2/P1-1/P1-2/P1-3/P2-2）：GIT_CONFIG_* 组合隔离、POSIX shell a\\b vs a/b 与 dir\\.gitignore、真实补丁 created、onTurnStart 竞态失败回收、confirmedCreated 全生命周期', async () => {
    mkdirSync(userData, { recursive: true });
    const repo = makeTempDir('cs-coord-r3-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'Test User']);

    const rootIgnore = join(repo, '.gitignore');
    writeFileSync(
      rootIgnore,
      [
        'patch-add.env',
        'udiff-add.env',
        'write-ambig.env',
        'fail-before.env',
        'fail-after.env',
        'noturn-new.env',
        'pruned-new.env',
        'ext-del.env',
        'restore-me.env',
        'b2-new.env',
      ].join('\n') + '\n',
    );
    const sharedFile = join(repo, 'shared.ts');
    writeFileSync(sharedFile, 'line1\nline2\n');
    const globalIgnore = join(repo, '.global-ignore-r3');
    const globalKeep = join(repo, 'global-r3.env');
    writeFileSync(globalIgnore, 'global-r3.env\n');
    writeFileSync(globalKeep, 'GLOBAL_R3_ORIG=1\n');
    if (process.platform !== 'win32') {
      mkdirSync(join(repo, 'a'), { recursive: true });
      writeFileSync(join(repo, 'a', 'b'), 'DIR_AB_ORIG\n');
      writeFileSync(join(repo, 'a\\b'), 'BS_AB_ORIG\n');
    }
    git(repo, ['add', '.gitignore', 'shared.ts', ...(process.platform !== 'win32' ? ['a/b', 'a\\b'] : [])]);
    git(repo, ['commit', '-m', 'init r3']);

    // 1. P0-1：同时注入 GIT_CONFIG_PARAMETERS + GIT_CONFIG_COUNT/KEY_0/VALUE_0 + GIT_CONFIG_GLOBAL
    const prevParams = process.env.GIT_CONFIG_PARAMETERS;
    const prevCount = process.env.GIT_CONFIG_COUNT;
    const prevKey0 = process.env.GIT_CONFIG_KEY_0;
    const prevVal0 = process.env.GIT_CONFIG_VALUE_0;
    process.env.GIT_CONFIG_PARAMETERS = `'core.excludesFile=${globalIgnore}'`;
    process.env.GIT_CONFIG_COUNT = '1';
    process.env.GIT_CONFIG_KEY_0 = 'core.excludesFile';
    process.env.GIT_CONFIG_VALUE_0 = globalIgnore;
    try {
      const tracker = new ChangeTracker();
      const sid = 'sess-r3-main';
      await tracker.onTurnStart(sid, repo);

      tracker.noteEdit(sid, globalKeep, repo);
      writeFileSync(globalKeep, 'GLOBAL_R3_AI=2\n');
      writeFileSync(globalIgnore, '');

      // 2. P1-1：通过真实 trackToolUpsertAttribution 解析 *** Add File: 与 --- /dev/null（先写盘再上报，证明依赖 receipt.created 而非写前 !existsSync）
      const patchAdd = join(repo, 'patch-add.env');
      writeFileSync(patchAdd, 'ADDED_BY_PATCH=1\n');
      trackToolUpsertAttribution(tracker, sid, repo, {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: 'tc-patch-add',
        toolKind: 'edit',
        toolName: 'apply_patch',
        status: 'completed',
        content: {
          text: JSON.stringify({
            input: ['*** Begin Patch', '*** Add File: patch-add.env', '+ADDED_BY_PATCH=1', '*** End Patch'].join('\n'),
          }),
        },
      });

      const udiffAdd = join(repo, 'udiff-add.env');
      writeFileSync(udiffAdd, 'ADDED_BY_UDIFF=1\n');
      trackToolUpsertAttribution(tracker, sid, repo, {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: 'tc-udiff-add',
        toolKind: 'edit',
        toolName: 'Edit',
        status: 'completed',
        content: {
          patch: ['--- /dev/null', '+++ b/udiff-add.env', '@@ -0,0 +1 @@', '+ADDED_BY_UDIFF=1'].join('\n'),
        },
      });

      // 普通 Write 整文件写入（写盘后上报）不得误获 created:true，取消忽略后仍 fail-closed 保护
      const writeAmbig = join(repo, 'write-ambig.env');
      writeFileSync(writeAmbig, 'WRITE_AMBIG=1\n');
      trackToolUpsertAttribution(tracker, sid, repo, {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: 'tc-write-ambig',
        toolKind: 'write',
        toolName: 'Write',
        status: 'completed',
        content: { diff: { path: writeAmbig, newText: 'WRITE_AMBIG=1\n' } },
      });

      // P1-3 undoLastRevert 准备
      const restoreMe = join(repo, 'restore-me.env');
      tracker.noteEdit(sid, restoreMe, repo, { toolCallId: 'tc-restore-me', status: 'in_progress' });
      writeFileSync(restoreMe, 'RESTORE_ME=1\n');
      tracker.noteEdit(sid, restoreMe, repo, { toolCallId: 'tc-restore-me', status: 'completed' });

      // P1-3 外部删盘后同名重建准备（有 turns 的文件）
      const extDel = join(repo, 'ext-del.env');
      tracker.noteEdit(sid, extDel, repo, { toolCallId: 'tc-ext-del', status: 'in_progress' });
      writeFileSync(extDel, 'AI_EXT_DEL=1\n');
      tracker.noteEdit(sid, extDel, repo, { toolCallId: 'tc-ext-del', status: 'completed' });

      // 同回合取消 patch-add / udiff-add / write-ambig / restore-me / ext-del 的忽略规则
      tracker.noteEdit(sid, rootIgnore, repo);
      writeFileSync(rootIgnore, ['fail-before.env', 'fail-after.env', 'noturn-new.env', 'pruned-new.env', 'b2-new.env'].join('\n') + '\n');
      await tracker.scanTurnEnd(sid, repo);

      // 验证 P0-1：global-r3.env 有影子基线，force 回退恢复原文而不删盘
      const gRev = await tracker.revert(sid, repo, globalKeep, true);
      expect(gRev.reverted).toContain(globalKeep);
      expect(readFileSync(globalKeep, 'utf8')).toBe('GLOBAL_R3_ORIG=1\n');

      // 验证 P1-1：Add File 与 /dev/null 新建文件可回退删盘；普通写后上报的 write-ambig.env 仍受保护
      expect((await tracker.revert(sid, repo, patchAdd, false)).reverted).toContain(patchAdd);
      expect(existsSync(patchAdd)).toBe(false);
      expect((await tracker.revert(sid, repo, udiffAdd, false)).reverted).toContain(udiffAdd);
      expect(existsSync(udiffAdd)).toBe(false);
      const ambRev = await tracker.revert(sid, repo, writeAmbig, true);
      expect(ambRev.reverted).toEqual([]);
      expect(ambRev.conflicts).toContain(writeAmbig);
      expect(existsSync(writeAmbig)).toBe(true);

      // 验证 P1-3 undoLastRevert 恢复 confirmedCreated：回退删盘 → undoLastRevert 还原 → 再次回退仍允许删盘
      expect((await tracker.revert(sid, repo, restoreMe, false)).reverted).toContain(restoreMe);
      expect(existsSync(restoreMe)).toBe(false);
      const restored = await tracker.undoLastRevert(sid, repo);
      expect(restored).toContain(restoreMe);
      expect(existsSync(restoreMe)).toBe(true);
      expect((await tracker.revert(sid, repo, restoreMe, false)).reverted).toContain(restoreMe);
      expect(existsSync(restoreMe)).toBe(false);

      // 验证 P1-3 外部删盘回收 confirmedCreated（有 turns）：外部删除 → list() 巡检回收 → 用户同名重建并被忽略后编辑+取消忽略 → 绝不删盘
      rmSync(extDel, { force: true });
      await tracker.list(sid, repo);
      writeFileSync(rootIgnore, ['ext-del.env', 'fail-before.env', 'fail-after.env', 'noturn-new.env', 'pruned-new.env', 'b2-new.env'].join('\n') + '\n');
      const sidExtAfter = 'sess-r3-ext-check';
      // 同会话内重新编辑用户重建的 ext-del.env：因 confirmedCreated 已被回收且磁盘现存，不得重新豁免
      writeFileSync(extDel, 'USER_RECREATED_SECRET=1\n');
      await tracker.onTurnStart(sid, repo);
      tracker.noteEdit(sid, extDel, repo, { toolCallId: 'tc-ext-edit-2', status: 'completed' });
      writeFileSync(extDel, 'USER_RECREATED_SECRET=2\n');
      tracker.noteEdit(sid, rootIgnore, repo);
      writeFileSync(rootIgnore, ['fail-before.env', 'fail-after.env', 'noturn-new.env', 'pruned-new.env', 'b2-new.env'].join('\n') + '\n');
      await tracker.scanTurnEnd(sid, repo);
      const extRev = await tracker.revert(sid, repo, extDel, true);
      expect(extRev.reverted).toEqual([]);
      expect(extRev.conflicts).toContain(extDel);
      expect(readFileSync(extDel, 'utf8')).toBe('USER_RECREATED_SECRET=2\n');
      void sidExtAfter;

      // 3. P0-2 & P2-2（POSIX）：shell 点名 a\b 时外部同时改目录文件 a/b，绝不把 a/b 错归因或回退；字面 dir\.gitignore 不当簿记跳过
      if (process.platform !== 'win32') {
        expect(isRepoBookkeepingRel('dir\\.gitignore', repo)).toBe(false);
        expect(isRepoBookkeepingRel('dir/.gitignore', repo)).toBe(true);

        const bsSid = 'sess-r3-shell-bs';
        await tracker.onTurnStart(bsSid, repo);
        const bsAbs = join(repo, 'a\\b');
        const dirAbAbs = join(repo, 'a', 'b');
        const litIgnoreAbs = join(repo, 'dir\\.gitignore');
        trackToolUpsertAttribution(tracker, bsSid, repo, {
          type: 'tool.upsert',
          turnId: 1,
          toolCallId: 'sh-bs',
          toolKind: 'execute',
          status: 'in_progress',
          content: { command: "echo ai > 'a\\b' && echo ai > 'dir\\.gitignore'" },
        });
        writeFileSync(bsAbs, 'BS_AB_AI\n');
        writeFileSync(litIgnoreAbs, 'LITERAL_NOT_GITIGNORE\n');
        // 外部并发写入同窗口下的目录文件 a/b
        writeFileSync(dirAbAbs, 'DIR_AB_EXTERNAL\n');
        trackToolUpsertAttribution(tracker, bsSid, repo, {
          type: 'tool.upsert',
          turnId: 1,
          toolCallId: 'sh-bs',
          toolKind: 'execute',
          status: 'completed',
          content: { command: "echo ai > 'a\\b' && echo ai > 'dir\\.gitignore'" },
        });
        await tracker.scanTurnEnd(bsSid, repo);

        const bsList = await tracker.list(bsSid, repo);
        expect(bsList.some((e) => e.path === bsAbs)).toBe(true);
        expect(bsList.some((e) => e.path === litIgnoreAbs)).toBe(true);
        expect(bsList.some((e) => e.path === dirAbAbs)).toBe(false);

        const bsRevAll = await tracker.revert(bsSid, repo, undefined, true);
        expect(bsRevAll.reverted).toContain(bsAbs);
        expect(bsRevAll.reverted).not.toContain(dirAbAbs);
        expect(readFileSync(bsAbs, 'utf8')).toBe('BS_AB_ORIG\n');
        expect(readFileSync(dirAbAbs, 'utf8')).toBe('DIR_AB_EXTERNAL\n');
      }

      // 4. P1-2：onTurnStart 异步 snapshot 等待窗内，工具在快照返回前/后失败均完整撤销 E2 与 confirmedCreated
      const raceSid = 'sess-r3-inflight';
      const shadowInternals = changeTrackerSeam(tracker).shadow;
      const origSnapshot = shadowInternals.snapshot.bind(shadowInternals);
      let releaseSnap!: () => void;
      const snapGate = new Promise<void>((r) => {
        releaseSnap = r;
      });
      const snapSpy = vi.spyOn(shadowInternals, 'snapshot').mockImplementationOnce(async (...args: Parameters<typeof origSnapshot>) => {
        await snapGate;
        return origSnapshot(...args);
      });
      const failBeforeAbs = join(repo, 'fail-before.env');
      const failAfterAbs = join(repo, 'fail-after.env');
      const startPromise = tracker.onTurnStart(raceSid, repo);
      // 等待窗内发起两次写前 noteEdit（磁盘均不存在 → 乐观写入 confirmedCreated + touched）
      tracker.noteEdit(raceSid, failBeforeAbs, repo, { toolCallId: 'tc-fb', status: 'in_progress' });
      tracker.noteEdit(raceSid, failAfterAbs, repo, { toolCallId: 'tc-fa', status: 'in_progress' });
      // Case A：快照返回前失败（经 noteEdit failed）
      tracker.noteEdit(raceSid, failBeforeAbs, repo, { toolCallId: 'tc-fb', status: 'failed' });
      // 放行快照，安装 pending
      releaseSnap();
      await startPromise;
      snapSpy.mockRestore();
      // Case B：快照返回后失败（经 noteToolTerminal failed）
      tracker.noteToolTerminal(raceSid, 'tc-fa', 'failed');
      await tracker.scanTurnEnd(raceSid, repo);
      // 随后外部创建这两个文件并取消忽略，AI 编辑后再回退：两者的 confirmedCreated 已被回收，均不得删盘
      writeFileSync(failBeforeAbs, 'USER_FB=1\n');
      writeFileSync(failAfterAbs, 'USER_FA=1\n');
      await tracker.onTurnStart(raceSid, repo);
      tracker.noteEdit(raceSid, failBeforeAbs, repo, { toolCallId: 'tc-fb-2', status: 'completed' });
      writeFileSync(failBeforeAbs, 'USER_FB=2\n');
      tracker.noteEdit(raceSid, failAfterAbs, repo, { toolCallId: 'tc-fa-2', status: 'completed' });
      writeFileSync(failAfterAbs, 'USER_FA=2\n');
      tracker.noteEdit(raceSid, rootIgnore, repo);
      writeFileSync(rootIgnore, ['noturn-new.env', 'pruned-new.env', 'b2-new.env'].join('\n') + '\n');
      await tracker.scanTurnEnd(raceSid, repo);
      for (const p of [failBeforeAbs, failAfterAbs]) {
        const rev = await tracker.revert(raceSid, repo, p, true);
        expect(rev.reverted).toEqual([]);
        expect(rev.conflicts).toContain(p);
        expect(existsSync(p)).toBe(true);
      }

      // 5. P1-3 无 turns undoRevert + 跨重启 + 同名重建 & scanTurnEnd 剪枝回收
      const noTurnSid = 'sess-r3-noturn';
      const noTurnAbs = join(repo, 'noturn-new.env');
      await tracker.onTurnStart(noTurnSid, repo);
      await tracker.markPrompt(noTurnSid, repo, 'm-nt-1');
      tracker.noteEdit(noTurnSid, noTurnAbs, repo, { toolCallId: 'tc-nt', status: 'in_progress' });
      writeFileSync(noTurnAbs, 'AI_NT=1\n');
      tracker.noteEdit(noTurnSid, noTurnAbs, repo, { toolCallId: 'tc-nt', status: 'completed' });
      // 取消忽略但故意不跑 scanTurnEnd（模拟进程崩溃，无 turns）
      writeFileSync(rootIgnore, ['pruned-new.env', 'b2-new.env'].join('\n') + '\n');
      const reloadedTracker = new ChangeTracker();
      const undoNt = await reloadedTracker.undoRevert(noTurnSid, repo, 'm-nt-1');
      expect(undoNt.reverted).toContain(noTurnAbs);
      expect(existsSync(noTurnAbs)).toBe(false);
      // 重新忽略 + 用户同名创建 + 再次跨重启加载 + AI 编辑并取消忽略 → 绝不把用户文件当 AI 新建删除
      writeFileSync(rootIgnore, ['noturn-new.env', 'pruned-new.env', 'b2-new.env'].join('\n') + '\n');
      writeFileSync(noTurnAbs, 'USER_NT_SECRET=1\n');
      const reloaded2 = new ChangeTracker();
      await reloaded2.onTurnStart(noTurnSid, repo);
      reloaded2.noteEdit(noTurnSid, noTurnAbs, repo, { toolCallId: 'tc-nt-2', status: 'completed' });
      writeFileSync(noTurnAbs, 'USER_NT_SECRET=2\n');
      reloaded2.noteEdit(noTurnSid, rootIgnore, repo);
      writeFileSync(rootIgnore, ['pruned-new.env', 'b2-new.env'].join('\n') + '\n');
      await reloaded2.scanTurnEnd(noTurnSid, repo);
      const revNtAfter = await reloaded2.revert(noTurnSid, repo, noTurnAbs, true);
      expect(revNtAfter.reverted).toEqual([]);
      expect(revNtAfter.conflicts).toContain(noTurnAbs);
      expect(readFileSync(noTurnAbs, 'utf8')).toBe('USER_NT_SECRET=2\n');

      // scanTurnEnd 剪枝回收 confirmedCreated
      const pruneSid = 'sess-r3-prune';
      const pruneAbs = join(repo, 'pruned-new.env');
      await tracker.onTurnStart(pruneSid, repo);
      tracker.noteEdit(pruneSid, pruneAbs, repo, { toolCallId: 'tc-pr', status: 'in_progress' });
      writeFileSync(pruneAbs, 'TEMP=1\n');
      rmSync(pruneAbs, { force: true });
      await tracker.scanTurnEnd(pruneSid, repo);
      writeFileSync(pruneAbs, 'USER_PRUNED_SECRET=1\n');
      await tracker.onTurnStart(pruneSid, repo);
      tracker.noteEdit(pruneSid, pruneAbs, repo, { toolCallId: 'tc-pr-2', status: 'completed' });
      writeFileSync(pruneAbs, 'USER_PRUNED_SECRET=2\n');
      tracker.noteEdit(pruneSid, rootIgnore, repo);
      writeFileSync(rootIgnore, 'b2-new.env\n');
      await tracker.scanTurnEnd(pruneSid, repo);
      const revPruned = await tracker.revert(pruneSid, repo, pruneAbs, true);
      expect(revPruned.reverted).toEqual([]);
      expect(revPruned.conflicts).toContain(pruneAbs);
      expect(readFileSync(pruneAbs, 'utf8')).toBe('USER_PRUNED_SECRET=2\n');

      // 6. P1-3 赛马 revertSessionsToBaseline 冲突回滚时恢复 confirmedCreated
      const b1Sid = 'sess-r3-b1';
      const b2Sid = 'sess-r3-b2';
      const b2NewAbs = join(repo, 'b2-new.env');
      await tracker.onTurnStart(b1Sid, repo);
      tracker.noteEdit(b1Sid, sharedFile, repo);
      writeFileSync(sharedFile, 'b1-line1\nline2\n');
      await tracker.scanTurnEnd(b1Sid, repo);
      // 外部与 b1 同一行冲突修改 shared.ts
      writeFileSync(sharedFile, 'external-conflict-line1\nline2\n');

      await tracker.onTurnStart(b2Sid, repo);
      tracker.noteEdit(b2Sid, b2NewAbs, repo, { toolCallId: 'tc-b2', status: 'in_progress' });
      writeFileSync(b2NewAbs, 'B2_NEW=1\n');
      tracker.noteEdit(b2Sid, b2NewAbs, repo, { toolCallId: 'tc-b2', status: 'completed' });
      tracker.noteEdit(b2Sid, rootIgnore, repo);
      writeFileSync(rootIgnore, '');
      await tracker.scanTurnEnd(b2Sid, repo);

      // 倒序回退先删 b2-new.env，随后在 b1 的 shared.ts 冲突 → 整体回滚还原 b2-new.env 并恢复其 confirmedCreated
      const raceRes = await tracker.revertSessionsToBaseline([b1Sid, b2Sid], repo);
      expect(raceRes.reverted).toBe(false);
      expect(raceRes.reason).toBe('conflict');
      expect(existsSync(b2NewAbs)).toBe(true);
      // 若 confirmedCreated 被正确恢复，单独回退 b2-new.env 仍应允许干净删盘（不被误拦为预存文件）
      const b2SingleRev = await tracker.revert(b2Sid, repo, b2NewAbs, false);
      expect(b2SingleRev.reverted).toContain(b2NewAbs);
      expect(existsSync(b2NewAbs)).toBe(false);
    } finally {
      const restore = (k: string, v: string | undefined): void => {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      };
      restore('GIT_CONFIG_PARAMETERS', prevParams);
      restore('GIT_CONFIG_COUNT', prevCount);
      restore('GIT_CONFIG_KEY_0', prevKey0);
      restore('GIT_CONFIG_VALUE_0', prevVal0);
    }
  }, 60_000);

  it('changesList 对 cwd 外 E2 变更展示 tracked:false 且不误标 gitState:ignored，changesAccept 仅放行台账内区外路径', async () => {
    mkdirSync(userData, { recursive: true });
    const repo = makeTempDir('cs-coord-ext-repo-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'Test User']);
    writeFileSync(join(repo, 'README.md'), 'init\n');
    git(repo, ['add', 'README.md']);
    git(repo, ['commit', '-m', 'init']);

    const extDir = makeTempDir('cs-coord-ext-brain-');
    const extPlan = join(extDir, 'usage-plan.md');
    const unrelatedOutside = join(extDir, 'unrelated-secret.md');
    writeFileSync(extPlan, '# initial\n');
    writeFileSync(unrelatedOutside, 'do not touch\n');

    const tracker = new ChangeTracker();
    const sid = 'sess-ext-changes';
    await tracker.onTurnStart(sid, repo);
    tracker.noteEdit(sid, extPlan, repo, { toolCallId: 'ext-edit-1', status: 'in_progress' });
    writeFileSync(extPlan, '# updated plan\n');
    tracker.noteEdit(sid, extPlan, repo, { toolCallId: 'ext-edit-1', status: 'completed' });
    await tracker.scanTurnEnd(sid, repo);

    // 模拟历史台账曾把区外路径误写入 protectedUntracked
    changeTrackerSeam(tracker).sessions.get(sid)?.protectedUntracked.add(extPlan);

    const meta = {
      id: sid,
      title: 'ext-changes',
      cwd: repo,
      chatMode: 'work',
      engine: 'antigravity',
      status: 'idle',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as SessionMeta;
    const coord = new SessionLifecycleOpsCoordinator(
      makeLifecycleHost({ meta, changes: tracker, roots: [repo] }),
    );

    const listed = await coord.changesList(sid);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ path: extPlan, tracked: false });
    expect(listed[0]?.gitState).toBeUndefined();

    // 不在会话台账中的区外路径必须继续被 changesAccept 拒绝
    const acceptSpy = vi.spyOn(tracker, 'acceptMerged');
    await coord.changesAccept(sid, unrelatedOutside);
    expect(acceptSpy).not.toHaveBeenCalled();

    // 已在会话台账中的区外路径允许单独 accept 并保持 tracked:false、无 gitState:'ignored'
    await coord.changesAccept(sid, extPlan);
    expect(acceptSpy).toHaveBeenCalledWith(sid, repo, extPlan, undefined);
    acceptSpy.mockRestore();

    const afterAccept = await coord.changesList(sid);
    expect(afterAccept).toHaveLength(1);
    expect(afterAccept[0]).toMatchObject({ path: extPlan, status: 'accepted', tracked: false });
    expect(afterAccept[0]?.gitState).toBeUndefined();
  }, 60_000);
  it('宿主空闲 changesList 自动级联补账挂接的 idle 派生会话（单飞/代次/耗时日志复用既有机制）', async () => {
    mkdirSync(userData, { recursive: true });
    const repo = makeTempDir('cs-coord-linked-recover-');
    writeFileSync(join(repo, 'base.txt'), 'base\n');
    const tracker = new ChangeTracker();
    const hostSid = 'sess-host-recover';
    const childSid = 'sess-builder-recover';
    const childFile = join(repo, 'child-only.ts');
    await tracker.onTurnStart(childSid, repo);
    tracker.noteTurnEnded(childSid);
    await tracker.scanTurnEnd(childSid, repo);
    writeFileSync(childFile, 'export const child = 1;\n');
    tracker.link(hostSid, childSid, repo);

    const hostMeta = {
      id: hostSid,
      title: 'host',
      cwd: repo,
      chatMode: 'work',
      engine: 'codex',
      status: 'idle',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as SessionMeta;
    const childMeta = {
      id: childSid,
      title: 'builder',
      cwd: repo,
      chatMode: 'work',
      engine: 'claude',
      status: 'idle',
      raceId: 'race-recover',
      derivedKind: 'raceRole',
      parentId: hostSid,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as SessionMeta;
    const host = makeLifecycleHost({ meta: hostMeta, changes: tracker, roots: [repo] });
    host.sessions.set(childSid, createTestLiveSession(childMeta));
    host.recoveredChangeSessions.clear();
    const messagesBySession = new Map<string, UnifiedMessage[]>([
      [
        childSid,
        [
          {
            kind: 'tool_call',
            id: 'm-1',
            turnId: 1,
            toolCallId: 'call-1',
            title: 'touch child-only.ts',
            toolKind: 'execute',
            content: { command: 'touch child-only.ts' },
            createdAt: 1,
          } as UnifiedMessage,
        ],
      ],
    ]);
    host.getMessages = (id) => messagesBySession.get(id) ?? [];

    const notified: string[] = [];
    const hostWithRollup: LifecycleOpsHost = {
      ...host,
      changeRollup: {
        linkDerivedSession: () => false,
        autoLinkAll: () => 0,
        absorbDerivedBeforeDelete: async () => undefined,
        onChangesVisible: (id: string) => {
          notified.push(id);
        },
      },
    };
    const coord = new SessionLifecycleOpsCoordinator(hostWithRollup);
    // 并发两次 changesList：首屏不阻塞等待补账；后台子会话补账走既有单飞表且完成后通知刷新，不重复入账。
    await Promise.all([coord.changesList(hostSid), coord.changesList(hostSid)]);
    await vi.waitFor(() => {
      expect(host.recoveredChangeSessions.has(childSid)).toBe(true);
    }, { timeout: 10_000 });
    const [a, b] = await Promise.all([coord.changesList(hostSid), coord.changesList(hostSid)]);
    expect(a.map((e) => e.path)).toContain(childFile);
    expect(b.map((e) => e.path)).toContain(childFile);
    expect(notified).toContain(childSid);
    const ledger = changeTrackerSeam(tracker).sessions.get(childSid)!;
    expect(ledger.touched.has(childFile)).toBe(true);
    expect(ledger.touched.size).toBe(1);
  }, 60_000);

  it('同会话并发 changesList 单飞共享计算，结束后重新读取', async () => {
    const repo = makeTempDir('cs-coord-changes-single-flight-');
    const tracker = new ChangeTracker();
    const sid = 'sess-changes-single-flight';
    const meta = {
      id: sid,
      title: 'changes',
      cwd: repo,
      chatMode: 'work',
      engine: 'codex',
      status: 'running',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as SessionMeta;
    let releaseFirst!: (entries: Awaited<ReturnType<ChangeTracker['listMerged']>>) => void;
    const listMerged = vi.spyOn(tracker, 'listMerged').mockImplementation(async () => []);
    listMerged.mockImplementationOnce(() => new Promise((resolve) => { releaseFirst = resolve; }));
    const coord = new SessionLifecycleOpsCoordinator(makeLifecycleHost({ meta, changes: tracker }));

    const first = coord.changesList(sid);
    const second = coord.changesList(sid);
    releaseFirst([]);
    await Promise.all([first, second]);
    expect(listMerged).toHaveBeenCalledTimes(1);

    await coord.changesList(sid);
    expect(listMerged).toHaveBeenCalledTimes(2);

    listMerged.mockImplementationOnce(() => Promise.reject(new Error('read failed')));
    await expect(coord.changesList(sid)).rejects.toThrow('read failed');
    await coord.changesList(sid);
    expect(listMerged).toHaveBeenCalledTimes(4);
  }, 60_000);
});
