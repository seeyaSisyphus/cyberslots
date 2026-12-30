/**
 * gitShip.test.ts — 真 Git 临时仓集成测试（覆盖 V8 §7 全部必补锚点）。
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { deriveChangesFooterState } from '@shared/gitShip';
import { gitEnv, gitReadRaw } from './gitRunner';
import { commitCheckout, pushBranch } from './gitShipOps';
import {
  computePathSignature,
  detectRepoOpInProgress,
  expandPorcelainEntries,
  listGitRemotes,
  probeCheckoutGitStatus,
  probeSessionGitStatus,
  resolvePushTarget,
} from './gitShipProbe';
import { acquirePushBranch, resolveRepoLockKey } from './repoWriteGate';
import { manageDeleteBranch } from './worktreeManage';

const temps: string[] = [];

function makeTemp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
}

function git(cwd: string, args: string[], extraEnv?: Record<string, string>): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: gitEnv({
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
      ...extraEnv,
    }),
  }).trim();
}

function initRepo(dir: string, initialCommit = true): void {
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  if (initialCommit) {
    writeFileSync(join(dir, 'README.md'), 'init\n');
    git(dir, ['add', 'README.md']);
    git(dir, ['commit', '-m', 'init']);
  }
}

afterEach(() => {
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe('gitShip 真 Git 临时仓回归', () => {
  it('selected-paths 临时索引提交：pre-commit/lint-staged 额外改写文件后按前后树差 reset -q HEAD，无关 staged 保持不变', async () => {
    const repo = makeTemp('cs-gs-tmpidx-');
    initRepo(repo);
    writeFileSync(join(repo, 'selected.ts'), 'v1\n');
    writeFileSync(join(repo, 'unrelated.ts'), 'u1\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'base']);

    writeFileSync(join(repo, 'selected.ts'), 'v2\n');
    writeFileSync(join(repo, 'unrelated.ts'), 'u2\n');
    git(repo, ['add', 'unrelated.ts']);

    // 模拟 lint-staged / pre-commit 生成并提交额外文件 extra.gen.ts
    writeFileSync(
      join(repo, '.git', 'hooks', 'pre-commit'),
      '#!/bin/sh\necho "gen" > extra.gen.ts\ngit add extra.gen.ts\n',
      { mode: 0o755 },
    );

    const head = git(repo, ['rev-parse', 'HEAD']);
    const sig = await computePathSignature(repo, 'selected.ts');
    const lockKey = await resolveRepoLockKey(repo);
    const res = await commitCheckout({
      mode: 'selected-paths',
      checkoutKey: repo,
      repoLockKey: lockKey,
      checkoutTop: repo,
      expectedBranch: 'main',
      expectedHead: head,
      message: 'feat: selected only',
      entries: [{ path: 'selected.ts', signature: sig }],
    });

    expect(res.status).toBe('done');
    const committedFiles = git(repo, ['show', '--name-only', '--pretty=format:', 'HEAD']).split('\n').filter(Boolean);
    expect(committedFiles.sort()).toEqual(['extra.gen.ts', 'selected.ts']);

    const staged = git(repo, ['diff', '--cached', '--name-only']).split('\n').filter(Boolean);
    expect(staged).toEqual(['unrelated.ts']);
    expect(readFileSync(join(repo, 'extra.gen.ts'), 'utf8')).toBe('gen\n');
  }, 60_000);

  it('pre-commit 失败时零残留：真实 .git/index 不受影响', async () => {
    const repo = makeTemp('cs-gs-hookfail-');
    initRepo(repo);
    writeFileSync(join(repo, 'a.ts'), 'v1\n');
    writeFileSync(join(repo, 'keep-staged.ts'), 's1\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'base']);

    writeFileSync(join(repo, 'a.ts'), 'v2\n');
    writeFileSync(join(repo, 'keep-staged.ts'), 's2\n');
    git(repo, ['add', 'keep-staged.ts']);
    writeFileSync(join(repo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho "lint error" >&2\nexit 1\n', { mode: 0o755 });

    const beforeHead = git(repo, ['rev-parse', 'HEAD']);
    const sig = await computePathSignature(repo, 'a.ts');
    const res = await commitCheckout({
      mode: 'selected-paths',
      checkoutKey: repo,
      repoLockKey: await resolveRepoLockKey(repo),
      checkoutTop: repo,
      expectedBranch: 'main',
      expectedHead: beforeHead,
      message: 'should fail',
      entries: [{ path: 'a.ts', signature: sig }],
    });

    expect(res.status).toBe('error');
    expect(res.code).toBe('HOOK_FAILED');
    expect(res.stderrTail).toContain('lint error');
    expect(git(repo, ['rev-parse', 'HEAD'])).toBe(beforeHead);
    expect(git(repo, ['diff', '--cached', '--name-only'])).toBe('keep-staged.ts');
  }, 60_000);

  it('unborn 空仓首提交与 check-ignore --no-index（含被忽略强跟 A 文件与 [id] 路径）', async () => {
    const repo = makeTemp('cs-gs-unborn-');
    initRepo(repo, false);
    writeFileSync(join(repo, '.gitignore'), 'ignored.log\n');
    writeFileSync(join(repo, 'ignored.log'), 'force tracked\n');
    mkdirSync(join(repo, 'pages'), { recursive: true });
    writeFileSync(join(repo, 'pages', '[id].tsx'), 'export default 1;\n');
    git(repo, ['add', '-f', 'ignored.log']);
    git(repo, ['add', 'pages/[id].tsx']);

    const [s1, s2] = await Promise.all([
      computePathSignature(repo, 'ignored.log'),
      computePathSignature(repo, 'pages/[id].tsx'),
    ]);
    const res = await commitCheckout({
      mode: 'selected-paths',
      checkoutKey: repo,
      repoLockKey: await resolveRepoLockKey(repo),
      checkoutTop: repo,
      expectedBranch: 'main',
      expectedHead: '',
      message: 'feat: initial',
      entries: [
        { path: 'ignored.log', signature: s1 },
        { path: 'pages/[id].tsx', signature: s2 },
      ],
    });
    expect(res.status).toBe('done');
    const files = git(repo, ['ls-tree', '-r', '--name-only', 'HEAD']).split('\n').filter(Boolean).sort();
    expect(files).toEqual(['ignored.log', 'pages/[id].tsx']);
  }, 60_000);

  it('expandPorcelainEntries 展开未跟踪目录并跳过 node_modules 软链与嵌套 .git', async () => {
    const repo = makeTemp('cs-gs-expand-');
    const extNm = makeTemp('cs-gs-extnm-');
    initRepo(repo);
    mkdirSync(join(repo, 'newdir', 'sub'), { recursive: true });
    writeFileSync(join(repo, 'newdir', 'a.ts'), '1\n');
    writeFileSync(join(repo, 'newdir', 'sub', 'b.ts'), '2\n');
    writeFileSync(join(extNm, 'pkg.js'), 'x');
    symlinkSync(extNm, join(repo, 'newdir', 'node_modules'));
    mkdirSync(join(repo, 'nestedrepo'), { recursive: true });
    initRepo(join(repo, 'nestedrepo'));

    const expanded = await expandPorcelainEntries(repo);
    expect(expanded.byPath.has('newdir/a.ts')).toBe(true);
    expect(expanded.byPath.has('newdir/sub/b.ts')).toBe(true);
    expect(expanded.byPath.has('nestedrepo')).toBe(true);
    expect(expanded.byPath.has('nestedrepo/README.md')).toBe(false);
  }, 60_000);

  it('resolveRepoLockKey 对主仓根 / 子目录 / linked worktree 收敛为同一规范键', async () => {
    const repo = makeTemp('cs-gs-lock-');
    const wtDir = join(makeTemp('cs-gs-wt-'), 'linked');
    initRepo(repo);
    mkdirSync(join(repo, 'sub', 'deep'), { recursive: true });
    git(repo, ['worktree', 'add', '-b', 'wt/branch', wtDir]);

    const k1 = await resolveRepoLockKey(repo);
    const k2 = await resolveRepoLockKey(join(repo, 'sub', 'deep'));
    const k3 = await resolveRepoLockKey(wtDir);
    expect(k1).toBe(k2);
    expect(k1).toBe(k3);
  }, 60_000);

  it('resolvePushTarget 覆盖同名跟踪 / 异名 upstream / 三角流 / stale oldfork / remote.origin.push / 多远端无 origin / URL', async () => {
    const bare = makeTemp('cs-gs-bare-');
    const bare2 = makeTemp('cs-gs-bare2-');
    git(bare, ['init', '--bare', '-b', 'main']);
    git(bare2, ['init', '--bare', '-b', 'main']);
    const repo = makeTemp('cs-gs-pushcfg-');
    initRepo(repo);
    git(repo, ['remote', 'add', 'origin', bare]);
    git(repo, ['push', '-u', 'origin', 'main']);

    // 正常同名跟踪（Git 2.43 %(push:remoteref) 为空串）
    const rSame = await resolvePushTarget(repo, 'main', await listGitRemotes(repo));
    expect(rSame.kind).toBe('resolved');
    expect(rSame.remote).toBe('origin');
    expect(rSame.remoteBranch).toBe('main');

    // 异名跟踪（feat/x 跟踪 origin/main）→ mismatch，禁止静默误推 main
    git(repo, ['checkout', '-b', 'feat/x']);
    git(repo, ['branch', '--set-upstream-to=origin/main', 'feat/x']);
    const rMis = await resolvePushTarget(repo, 'feat/x', await listGitRemotes(repo));
    expect(rMis.kind).toBe('mismatch');
    expect(rMis.pushMismatch).toBe(true);

    // 三角流（remote.pushDefault=fork + upstream=origin/main）→ mismatch
    git(repo, ['remote', 'add', 'fork', bare2]);
    git(repo, ['config', 'remote.pushDefault', 'fork']);
    const rTri = await resolvePushTarget(repo, 'feat/x', await listGitRemotes(repo));
    expect(rTri.kind).toBe('mismatch');

    // 无上游但 branch.pushRemote=oldfork（已删 remote）→ NO_REMOTE，不回落 origin
    git(repo, ['config', '--unset', 'remote.pushDefault']);
    git(repo, ['checkout', '-b', 'feat/oldfork']);
    git(repo, ['config', 'branch.feat/oldfork.pushRemote', 'oldfork']);
    const rOld = await resolvePushTarget(repo, 'feat/oldfork', await listGitRemotes(repo));
    expect(rOld.kind).toBe('no-remote');

    // 显式 remote.origin.push refspec → mismatch
    git(repo, ['config', '--unset', 'branch.feat/oldfork.pushRemote']);
    git(repo, ['config', 'remote.origin.push', 'refs/heads/main:refs/heads/other']);
    const rSpec = await resolvePushTarget(repo, 'main', await listGitRemotes(repo));
    expect(rSpec.kind).toBe('mismatch');
    git(repo, ['config', '--unset-all', 'remote.origin.push']);

    // 多远端无 origin 且无 upstream → no-remote
    git(repo, ['remote', 'rename', 'origin', 'upstream']);
    git(repo, ['checkout', '-b', 'feat/multi']);
    const rMulti = await resolvePushTarget(repo, 'feat/multi', await listGitRemotes(repo));
    expect(rMulti.kind).toBe('no-remote');

    // URL remote → URL_REMOTE_UPSTREAM
    git(repo, ['config', 'branch.feat/multi.pushRemote', 'https://example.com/repo.git']);
    const rUrl = await resolvePushTarget(repo, 'feat/multi', await listGitRemotes(repo));
    expect(rUrl.kind).toBe('url-remote');

    // '.' remote（本地自身）→ url-remote（绝不静默误推）
    git(repo, ['config', 'branch.feat/multi.pushRemote', '.']);
    const rDot = await resolvePushTarget(repo, 'feat/multi', await listGitRemotes(repo));
    expect(rDot.kind).toBe('url-remote');
  }, 60_000);

  it('GIT_LITERAL_PATHSPECS=1 父环境被剥离，不击穿 check-ignore 与排除软链', async () => {
    const prev = process.env.GIT_LITERAL_PATHSPECS;
    const prevCfg = process.env.GIT_CONFIG_PARAMETERS;
    process.env.GIT_LITERAL_PATHSPECS = '1';
    process.env.GIT_CONFIG_PARAMETERS = "'core.autocrlf=true'";
    try {
      const env = gitEnv();
      expect(env.GIT_LITERAL_PATHSPECS).toBeUndefined();
      expect(env.GIT_GLOB_PATHSPECS).toBeUndefined();
      expect(env.GIT_NOGLOB_PATHSPECS).toBeUndefined();
      expect(env.GIT_ICASE_PATHSPECS).toBeUndefined();
      expect(env.GIT_CONFIG_PARAMETERS).toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env.GIT_LITERAL_PATHSPECS;
      else process.env.GIT_LITERAL_PATHSPECS = prev;
      if (prevCfg === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
      else process.env.GIT_CONFIG_PARAMETERS = prevCfg;
    }
  }, 60_000);

  it('post-commit 失败但新 HEAD 已推进时仍返回 done 并同步真实 .git/index', async () => {
    const repo = makeTemp('cs-gs-postcommit-');
    initRepo(repo);
    writeFileSync(join(repo, 'a.ts'), 'v1\n');
    git(repo, ['add', 'a.ts']);
    git(repo, ['commit', '-m', 'base']);
    writeFileSync(join(repo, 'a.ts'), 'v2\n');
    writeFileSync(join(repo, '.git', 'hooks', 'post-commit'), '#!/bin/sh\necho "post boom" >&2\nexit 1\n', { mode: 0o755 });

    const beforeHead = git(repo, ['rev-parse', 'HEAD']);
    const sig = await computePathSignature(repo, 'a.ts');
    const res = await commitCheckout({
      mode: 'selected-paths',
      checkoutKey: repo,
      repoLockKey: await resolveRepoLockKey(repo),
      checkoutTop: repo,
      expectedBranch: 'main',
      expectedHead: beforeHead,
      message: 'advance head',
      entries: [{ path: 'a.ts', signature: sig }],
    });
    expect(res.status).toBe('done');
    expect(res.indexSyncFailed).toBeUndefined();
    expect(git(repo, ['rev-parse', 'HEAD'])).not.toBe(beforeHead);
    expect(git(repo, ['status', '--short'])).toBe('');
  }, 60_000);

  it('pushFlights 确定性拦截并发 push（含异大小写键与空 repoLockKey）并返回 PUSH_IN_PROGRESS', async () => {
    const bare = makeTemp('cs-gs-flight-');
    git(bare, ['init', '--bare', '-b', 'main']);
    const repo = makeTemp('cs-gs-frepo-');
    initRepo(repo);
    git(repo, ['remote', 'add', 'origin', bare]);
    writeFileSync(join(repo, 'f.ts'), '1\n');
    git(repo, ['add', 'f.ts']);
    git(repo, ['commit', '-m', 'init']);
    const readyFile = join(bare, 'pre-push-ready');
    const releaseFile = join(bare, 'pre-push-release');
    writeFileSync(
      join(repo, '.git', 'hooks', 'pre-push'),
      `#!/bin/sh\necho ready > "${readyFile}"\nwhile [ ! -f "${releaseFile}" ]; do sleep 0.02; done\nexit 0\n`,
      { mode: 0o755 },
    );
    const sha = git(repo, ['rev-parse', 'HEAD']);
    const lockKey = await resolveRepoLockKey(repo);

    const p1 = pushBranch({
      checkoutKey: repo,
      repoLockKey: lockKey,
      checkoutTop: repo,
      expectedBranch: 'main',
      expectedHead: sha,
    });
    const waitDeadline = Date.now() + 15_000;
    while (!existsSync(readyFile)) {
      if (Date.now() > waitDeadline) throw new Error('pre-push hook did not signal ready');
      await new Promise((r) => setTimeout(r, 15));
    }
    try {
      const p2 = await pushBranch({
        checkoutKey: repo,
        repoLockKey: '',
        checkoutTop: repo,
        expectedBranch: 'main',
        expectedHead: sha,
      });
      expect(p2.status).toBe('error');
      expect(p2.code).toBe('PUSH_IN_PROGRESS');
    } finally {
      writeFileSync(releaseFile, 'go');
    }
    expect((await p1).status).toBe('done');
  }, 60_000);

  it('pushBranch 支持 setUpstream=false、单分支克隆 bind 失败仍返回 done 且 activePushBranches 拦截并发删分支', async () => {
    const bare = makeTemp('cs-gs-pbare-');
    git(bare, ['init', '--bare', '-b', 'main']);
    const repo = makeTemp('cs-gs-prepo-');
    initRepo(repo);
    git(repo, ['remote', 'add', 'origin', bare]);
    git(repo, ['checkout', '-b', 'feat/ship']);
    writeFileSync(join(repo, 's.ts'), 'ship\n');
    git(repo, ['add', 's.ts']);
    git(repo, ['commit', '-m', 'ship']);
    const sha = git(repo, ['rev-parse', 'HEAD']);
    const lockKey = await resolveRepoLockKey(repo);

    // 1. setUpstream: false 不绑定 upstream
    const pushRes = await pushBranch({
      checkoutKey: repo,
      repoLockKey: lockKey,
      checkoutTop: repo,
      expectedBranch: 'feat/ship',
      expectedHead: sha,
      setUpstream: false,
    });
    expect(pushRes.status).toBe('done');
    expect(pushRes.upstreamSet).toBeUndefined();
    const status = await probeCheckoutGitStatus(repo, repo);
    expect(status.status.hasUpstream).toBe(false);

    // 2. 单分支克隆 fetch refspec 不映射 feat/ship 时，setUpstream: true 绑定失败仍返回 done + upstreamSet=false
    git(repo, ['config', 'remote.origin.fetch', '+refs/heads/main:refs/remotes/origin/main']);
    const bindRes = await pushBranch({
      checkoutKey: repo,
      repoLockKey: lockKey,
      checkoutTop: repo,
      expectedBranch: 'feat/ship',
      expectedHead: sha,
      remote: 'origin',
      remoteBranch: 'feat/ship',
      setUpstream: true,
    });
    expect(bindRes.status).toBe('done');
    expect(bindRes.upstreamSet).toBe(false);

    // 3. activePushBranches 拦截并发 manageDeleteBranch
    const token = acquirePushBranch(lockKey, 'feat/ship');
    try {
      await expect(
        manageDeleteBranch({ repoMutex: (_k, fn) => fn(), removeCheckout: async () => undefined }, repo, 'feat/ship', true),
      ).rejects.toThrow(/推送/);
    } finally {
      token.release();
    }
  }, 60_000);

  it('gitEnv 删除 LC_ALL 后 LC_MESSAGES=C 生效且保留 UTF-8', async () => {
    const prev = process.env.LC_ALL;
    process.env.LC_ALL = 'zh_CN.UTF-8';
    try {
      const env = gitEnv({ LC_MESSAGES: 'C', LANGUAGE: 'C' }, ['LC_ALL']);
      expect(env.LC_ALL).toBeUndefined();
      expect(env.LC_MESSAGES).toBe('C');
      expect(env.LANGUAGE).toBe('C');
      const repo = makeTemp('cs-gs-env-');
      initRepo(repo);
      const r = await gitReadRaw(repo, ['status', '--short'], 5000);
      expect(r.code).toBe(0);
    } finally {
      if (prev === undefined) delete process.env.LC_ALL;
      else process.env.LC_ALL = prev;
    }
  }, 60_000);

  it('detectRepoOpInProgress 仅存在残留 REBASE_HEAD 时不误报 rebase，不遮挡 dirty 状态且不阻断提交', async () => {
    const repo = makeTemp('cs-gs-stale-rebase-head-');
    const wtDir = join(makeTemp('cs-gs-stale-rebase-wt-'), 'linked');
    initRepo(repo);
    const head = git(repo, ['rev-parse', 'HEAD']);

    // 仅写入历史残留的 REBASE_HEAD（无 rebase-merge / rebase-apply）
    writeFileSync(join(repo, '.git', 'REBASE_HEAD'), `${head}\n`);
    writeFileSync(join(repo, 'dirty.ts'), 'export const dirty = 1;\n');

    expect(await detectRepoOpInProgress(repo)).toBeUndefined();

    const probed = await probeCheckoutGitStatus(repo, repo);
    expect(probed.status.opInProgress).toBeUndefined();
    expect(probed.status.dirtyCount).toBe(1);

    const footer = deriveChangesFooterState({
      status: {
        repos: [probed.status],
        nonGitRoots: [],
        probeFailures: [],
        activeCheckoutKey: probed.status.checkoutKey,
        isWorktree: false,
      },
      changes: [],
      canShip: true,
      isWorktree: false,
      dialogOpenForSession: false,
      pushError: null,
      compact: false,
    });
    expect(footer.kind).toBe('dirty');
    expect(footer.opInProgress).toBeUndefined();
    expect(footer.workspaceDirtyCount).toBe(1);

    const sig = await computePathSignature(repo, 'dirty.ts');
    const commitRes = await commitCheckout({
      mode: 'selected-paths',
      checkoutKey: probed.status.checkoutKey,
      repoLockKey: probed.status.repoLockKey,
      checkoutTop: repo,
      expectedBranch: 'main',
      expectedHead: head,
      message: 'feat: commit despite stale REBASE_HEAD',
      entries: [{ path: 'dirty.ts', signature: sig }],
    });
    expect(commitRes.status).toBe('done');

    // linked worktree 内仅有残留 REBASE_HEAD 同样不误报
    git(repo, ['worktree', 'add', '-b', 'wt/stale-rebase', wtDir]);
    const wtRebaseHeadRaw = git(wtDir, ['rev-parse', '--git-path', 'REBASE_HEAD']);
    const wtRebaseHead = isAbsolute(wtRebaseHeadRaw) ? wtRebaseHeadRaw : join(wtDir, wtRebaseHeadRaw);
    writeFileSync(wtRebaseHead, `${head}\n`);
    expect(await detectRepoOpInProgress(wtDir)).toBeUndefined();
  }, 60_000);

  it('detectRepoOpInProgress 真实 rebase-merge / rebase-apply 进行中准确识别，--continue / --quit 残留 REBASE_HEAD 后回落 undefined', async () => {
    const repo = makeTemp('cs-gs-real-rebase-');
    initRepo(repo);
    writeFileSync(join(repo, 'f.txt'), 'base\n');
    git(repo, ['add', 'f.txt']);
    git(repo, ['commit', '-m', 'base']);

    git(repo, ['checkout', '-b', 'feat-continue']);
    writeFileSync(join(repo, 'f.txt'), 'feat-continue\n');
    git(repo, ['commit', '-am', 'feat continue']);

    git(repo, ['checkout', '-b', 'feat-quit', 'main']);
    writeFileSync(join(repo, 'f.txt'), 'feat-quit\n');
    git(repo, ['commit', '-am', 'feat quit']);

    git(repo, ['checkout', 'main']);
    writeFileSync(join(repo, 'f.txt'), 'main-v2\n');
    git(repo, ['commit', '-am', 'main v2']);

    // 1. 默认 merge 后端 rebase 冲突 → rebase-merge 存在 → 识别为 rebase
    git(repo, ['checkout', 'feat-continue']);
    expect(() => git(repo, ['rebase', 'main'])).toThrow();
    expect(existsSync(join(repo, '.git', 'rebase-merge'))).toBe(true);
    expect(await detectRepoOpInProgress(repo)).toBe('rebase');

    // 解决冲突并 --continue 完成 → rebase-merge 消失，即使 REBASE_HEAD 仍留在盘上也不再误报
    writeFileSync(join(repo, 'f.txt'), 'resolved\n');
    git(repo, ['add', 'f.txt']);
    git(repo, ['rebase', '--continue'], { GIT_EDITOR: 'true' });
    expect(existsSync(join(repo, '.git', 'rebase-merge'))).toBe(false);
    expect(await detectRepoOpInProgress(repo)).toBeUndefined();

    // 2. rebase --quit → rebase-merge 消失但 REBASE_HEAD 残留 → 不误报
    git(repo, ['checkout', 'feat-quit']);
    expect(() => git(repo, ['rebase', 'main'])).toThrow();
    expect(await detectRepoOpInProgress(repo)).toBe('rebase');
    git(repo, ['rebase', '--quit']);
    expect(existsSync(join(repo, '.git', 'rebase-merge'))).toBe(false);
    expect(existsSync(join(repo, '.git', 'REBASE_HEAD'))).toBe(true);
    expect(await detectRepoOpInProgress(repo)).toBeUndefined();

    // 3. --apply 后端 rebase 冲突 → rebase-apply 存在 → 识别为 rebase，--abort 后回落
    git(repo, ['checkout', '-f', 'feat-quit']);
    expect(() => git(repo, ['rebase', '--apply', 'main'])).toThrow();
    expect(existsSync(join(repo, '.git', 'rebase-apply'))).toBe(true);
    expect(await detectRepoOpInProgress(repo)).toBe('rebase');
    git(repo, ['rebase', '--abort']);
    expect(existsSync(join(repo, '.git', 'rebase-apply'))).toBe(false);
    expect(await detectRepoOpInProgress(repo)).toBeUndefined();
  }, 60_000);

  it('probeSessionGitStatus 保持 worktree.entries 命中即停短路语义且符号链接与源路径等价', async (ctx) => {
    const repo = makeTemp('cs-gs-probe-wt-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 't']);
    git(repo, ['config', 'user.email', 't@t']);
    writeFileSync(join(repo, 'a.txt'), 'hi\n');
    git(repo, ['add', 'a.txt']);
    git(repo, ['commit', '-m', 'init']);

    const link = join(makeTemp('cs-gs-probe-link-'), 'repo-link');
    try {
      symlinkSync(repo, link, 'dir');
    } catch {
      ctx.skip('当前环境不允许创建 symlink（Windows 权限）');
      return;
    }

    const headSha = git(repo, ['rev-parse', 'HEAD']);
    // 第二条为非法相对路径：旧 .find 命中第一条即停，不会 throw；新实现必须保持一致。
    const status = await probeSessionGitStatus([link], link, {
      branch: 'main',
      entries: [
        { repoRoot: repo, sourceRepo: repo, path: repo, branch: 'main', baseBranch: 'main', baseCommit: headSha, managed: true },
        { repoRoot: repo, sourceRepo: repo, path: 'relative/invalid-path', branch: 'bad', baseBranch: 'main', baseCommit: headSha, managed: true },
      ],
    });
    expect(status.probeFailures).toEqual([]);
    expect(status.repos).toHaveLength(1);
    expect(status.activeCheckoutKey).toBe(status.repos[0]!.checkoutKey);
  }, 60_000);
});
