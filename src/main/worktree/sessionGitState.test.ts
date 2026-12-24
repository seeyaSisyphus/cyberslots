import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

const fsMockState = vi.hoisted(() => ({
  lstatMissingSuffix: null as string | null,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    lstatSync: ((target: Parameters<typeof actual.lstatSync>[0], options?: Parameters<typeof actual.lstatSync>[1]) => {
      if (
        typeof target === 'string' &&
        fsMockState.lstatMissingSuffix !== null &&
        target.endsWith(fsMockState.lstatMissingSuffix)
      ) {
        throw Object.assign(new Error(`ENOENT: ${target}`), { code: 'ENOENT' });
      }
      return actual.lstatSync(target, options as never);
    }) as typeof actual.lstatSync,
  };
});

import { createScopedDirRealpathCache } from '../util/pathIdentity';
import * as gitRunner from './gitRunner';
import {
  classifySessionChangeGitStates,
  classifySessionChangeGitStatesDetailed,
  classifySessionPathCandidate,
  readBaselineGitHead,
} from './sessionGitState';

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

function initRepo(dir: string): void {
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test User']);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('sessionGitState — classifySessionChangeGitStates & readBaselineGitHead', () => {
  it('区分 committed / uncommitted / staged / partial / ignored，且支持 reset 回弹', async () => {
    const repo = makeTempDir('cs-gitstate-');
    initRepo(repo);
    writeFileSync(join(repo, '.gitignore'), 'ignored.local\n');
    writeFileSync(join(repo, 'committed.ts'), 'v1\n');
    writeFileSync(join(repo, 'uncommitted.ts'), 'v1\n');
    writeFileSync(join(repo, 'staged.ts'), 'v1\n');
    writeFileSync(join(repo, 'partial.ts'), 'v1\n');
    writeFileSync(join(repo, 'deleted-committed.ts'), 'v1\n');
    writeFileSync(join(repo, 'predirty.ts'), 'v0\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'init']);

    // 会话开始前已有未提交脏改动（predirty.ts）：会话后未 commit，不得误判为 partial。
    writeFileSync(join(repo, 'predirty.ts'), 'v1-before-session\n');
    const baselineHead = await readBaselineGitHead(repo);
    expect(baselineHead).toMatch(/^[0-9a-f]{40}$/i);

    // 本会话执行各类变更
    writeFileSync(join(repo, 'committed.ts'), 'v2\n');
    writeFileSync(join(repo, 'added-committed.ts'), 'new\n');
    rmSync(join(repo, 'deleted-committed.ts'));
    writeFileSync(join(repo, 'partial.ts'), 'v2-part1\n');
    git(repo, ['add', 'committed.ts', 'added-committed.ts', 'deleted-committed.ts', 'partial.ts']);
    git(repo, ['commit', '-m', 'session partial commit']);

    // partial.ts 提交后再改；uncommitted.ts 工作区修改；staged.ts 仅 git add；predirty.ts 继续改；ignored.local 落盘
    writeFileSync(join(repo, 'partial.ts'), 'v2-part1\nv3-part2\n');
    writeFileSync(join(repo, 'uncommitted.ts'), 'v2\n');
    writeFileSync(join(repo, 'staged.ts'), 'v2\n');
    git(repo, ['add', 'staged.ts']);
    writeFileSync(join(repo, 'predirty.ts'), 'v2-during-session\n');
    writeFileSync(join(repo, 'ignored.local'), 'secret\n');

    const entries = [
      { path: join(repo, 'committed.ts'), status: 'modified' as const },
      { path: join(repo, 'added-committed.ts'), status: 'added' as const },
      { path: join(repo, 'deleted-committed.ts'), status: 'deleted' as const },
      { path: join(repo, 'partial.ts'), status: 'modified' as const },
      { path: join(repo, 'uncommitted.ts'), status: 'modified' as const },
      { path: join(repo, 'staged.ts'), status: 'modified' as const },
      { path: join(repo, 'predirty.ts'), status: 'modified' as const },
      { path: join(repo, 'ignored.local'), status: 'added' as const },
    ];

    const states = await classifySessionChangeGitStates(entries, [repo], {
      baselineGitHead: baselineHead,
      baselineGitRoot: repo,
    });

    expect(states.get(join(repo, 'committed.ts'))).toBe('committed');
    expect(states.get(join(repo, 'added-committed.ts'))).toBe('committed');
    expect(states.get(join(repo, 'deleted-committed.ts'))).toBe('committed');
    expect(states.get(join(repo, 'partial.ts'))).toBe('partial');
    expect(states.get(join(repo, 'uncommitted.ts'))).toBe('uncommitted');
    expect(states.get(join(repo, 'staged.ts'))).toBe('staged');
    // 会话前已脏但未提交：绝不误报 partial
    expect(states.get(join(repo, 'predirty.ts'))).toBe('uncommitted');
    // .gitignore 忽略文件：绝不误报 committed
    expect(states.get(join(repo, 'ignored.local'))).toBe('ignored');

    // git reset --soft HEAD~1：此前 committed 的文件退回 staged，partial 退回 uncommitted（因为 HEAD 回到 baselineHead）
    git(repo, ['reset', '--soft', 'HEAD~1']);
    const afterSoft = await classifySessionChangeGitStates(entries, [repo], {
      baselineGitHead: baselineHead,
      baselineGitRoot: repo,
    });
    expect(afterSoft.get(join(repo, 'committed.ts'))).toBe('staged');
    expect(afterSoft.get(join(repo, 'added-committed.ts'))).toBe('staged');
    expect(afterSoft.get(join(repo, 'deleted-committed.ts'))).toBe('staged');
    expect(afterSoft.get(join(repo, 'partial.ts'))).toBe('uncommitted');

    // git reset --mixed：全部回到 uncommitted
    git(repo, ['reset', '--mixed']);
    const afterMixed = await classifySessionChangeGitStates(entries, [repo], {
      baselineGitHead: baselineHead,
      baselineGitRoot: repo,
    });
    expect(afterMixed.get(join(repo, 'committed.ts'))).toBe('uncommitted');
    expect(afterMixed.get(join(repo, 'staged.ts'))).toBe('uncommitted');
  });

  it('accepted 条目：仅在基线后确实提交进 HEAD 时标 committed，被 git checkout 还原的保持未标 committed', async () => {
    const repo = makeTempDir('cs-gitstate-acc-');
    initRepo(repo);
    writeFileSync(join(repo, 'reverted.ts'), 'v1\n');
    writeFileSync(join(repo, 'committed-acc.ts'), 'v1\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'init']);
    const baselineHead = await readBaselineGitHead(repo);

    // committed-acc.ts 真实提交；reverted.ts 保持与旧 HEAD 一致（模拟接受后手动 checkout 还原）
    writeFileSync(join(repo, 'committed-acc.ts'), 'v2\n');
    git(repo, ['add', 'committed-acc.ts']);
    git(repo, ['commit', '-m', 'commit accepted']);

    const states = await classifySessionChangeGitStates(
      [
        { path: join(repo, 'reverted.ts'), status: 'accepted' },
        { path: join(repo, 'committed-acc.ts'), status: 'accepted' },
      ],
      [repo],
      { baselineGitHead: baselineHead, baselineGitRoot: repo },
    );
    expect(states.get(join(repo, 'reverted.ts'))).toBeUndefined();
    expect(states.get(join(repo, 'committed-acc.ts'))).toBe('committed');
  });

  it('0 commit 空仓、非 Git 目录、嵌套仓库与多根混合工作区各自独立安全降级', async () => {
    const unborn = makeTempDir('cs-gitstate-unborn-');
    initRepo(unborn);
    writeFileSync(join(unborn, 'a.ts'), 'v1\n');
    expect(await readBaselineGitHead(unborn)).toBe('');
    const unbornStates = await classifySessionChangeGitStates([{ path: join(unborn, 'a.ts'), status: 'added' }], [unborn], {
      baselineGitHead: '',
      baselineGitRoot: unborn,
    });
    expect(unbornStates.size).toBe(0);

    // 首次提交后（baselineGitHead === ''）：提交的算 committed，再改的算 partial
    writeFileSync(join(unborn, 'b.ts'), 'v1\n');
    git(unborn, ['add', '-A']);
    git(unborn, ['commit', '-m', 'first']);
    writeFileSync(join(unborn, 'b.ts'), 'v2\n');
    const afterFirst = await classifySessionChangeGitStates(
      [
        { path: join(unborn, 'a.ts'), status: 'added' },
        { path: join(unborn, 'b.ts'), status: 'added' },
      ],
      [unborn],
      { baselineGitHead: '', baselineGitRoot: unborn },
    );
    expect(afterFirst.get(join(unborn, 'a.ts'))).toBe('committed');
    expect(afterFirst.get(join(unborn, 'b.ts'))).toBe('partial');

    // 非 Git 目录 + 嵌套仓库 + tracked:false
    const nonGit = makeTempDir('cs-gitstate-nongit-');
    writeFileSync(join(nonGit, 'plain.ts'), 'x\n');
    expect(await readBaselineGitHead(nonGit)).toBeUndefined();

    const nestedDir = join(unborn, 'nested');
    mkdirSync(nestedDir, { recursive: true });
    initRepo(nestedDir);
    writeFileSync(join(nestedDir, 'n.ts'), 'n\n');
    git(nestedDir, ['add', '-A']);
    git(nestedDir, ['commit', '-m', 'nested']);

    const mixed = await classifySessionChangeGitStates(
      [
        { path: join(unborn, 'a.ts'), status: 'added' },
        { path: join(nonGit, 'plain.ts'), status: 'modified' },
        { path: join(nestedDir, 'n.ts'), status: 'modified' },
        { path: join(unborn, 'b.ts'), status: 'added', tracked: false },
      ],
      [unborn, nonGit],
      { baselineGitHead: '', baselineGitRoot: unborn },
    );
    expect(mixed.get(join(unborn, 'a.ts'))).toBe('committed');
    expect(mixed.get(join(nonGit, 'plain.ts'))).toBeUndefined();
    expect(mixed.get(join(nestedDir, 'n.ts'))).toBeUndefined();
    expect(mixed.get(join(unborn, 'b.ts'))).toBeUndefined();
  });

  it('零提交场景（删除未跟踪文件 / 把预脏文件改回旧 HEAD）绝不误判为 committed', async () => {
    const repo = makeTempDir('cs-gitstate-p0-');
    initRepo(repo);
    writeFileSync(join(repo, 'app.ts'), 'v0\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'init']);

    // 会话开始前磁盘已有未跟踪草稿 draft.ts 与预脏 app.ts
    writeFileSync(join(repo, 'draft.ts'), 'untracked-draft\n');
    writeFileSync(join(repo, 'app.ts'), 'v1-predirty\n');
    const baselineHead = await readBaselineGitHead(repo);

    // 会话中删除未跟踪草稿、把 app.ts 改回 v0，且未做任何 git commit
    rmSync(join(repo, 'draft.ts'));
    writeFileSync(join(repo, 'app.ts'), 'v0\n');

    const { states, checkFailed } = await classifySessionChangeGitStatesDetailed(
      [
        { path: join(repo, 'draft.ts'), status: 'deleted' },
        { path: join(repo, 'app.ts'), status: 'modified' },
      ],
      [repo],
      { baselineGitHead: baselineHead, baselineGitRoot: repo, fresh: true },
    );
    expect(checkFailed).toBe(false);
    expect(states.get(join(repo, 'draft.ts'))).toBeUndefined();
    expect(states.get(join(repo, 'app.ts'))).toBeUndefined();
  });

  it('status.showUntrackedFiles=no 与新建未跟踪目录内的 .gitignore 文件均准确分类', async () => {
    const repo = makeTempDir('cs-gitstate-untracked-');
    initRepo(repo);
    writeFileSync(join(repo, '.gitignore'), '*.log\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'init']);
    git(repo, ['config', 'status.showUntrackedFiles', 'no']);
    const baselineHead = await readBaselineGitHead(repo);

    writeFileSync(join(repo, 'brand-new.ts'), 'export const x = 1;\n');
    mkdirSync(join(repo, 'newdir'), { recursive: true });
    writeFileSync(join(repo, 'newdir', 'app.ts'), 'export const y = 2;\n');
    writeFileSync(join(repo, 'newdir', 'debug.log'), 'noise\n');

    const states = await classifySessionChangeGitStates(
      [
        { path: join(repo, 'brand-new.ts'), status: 'added' },
        { path: join(repo, 'newdir', 'app.ts'), status: 'added' },
        { path: join(repo, 'newdir', 'debug.log'), status: 'added' },
      ],
      [repo],
      { baselineGitHead: baselineHead, baselineGitRoot: repo, fresh: true },
    );
    expect(states.get(join(repo, 'brand-new.ts'))).toBe('uncommitted');
    expect(states.get(join(repo, 'newdir', 'app.ts'))).toBe('uncommitted');
    expect(states.get(join(repo, 'newdir', 'debug.log'))).toBe('ignored');
  });

  it('双 Git 仓多根工作区按各自 baselineGitHeads 独立识别 partial / committed / accepted', async () => {
    const repoA = makeTempDir('cs-gitstate-multi-a-');
    const repoB = makeTempDir('cs-gitstate-multi-b-');
    initRepo(repoA);
    initRepo(repoB);
    writeFileSync(join(repoA, 'a.ts'), 'a0\n');
    writeFileSync(join(repoB, 'b.ts'), 'b0\n');
    writeFileSync(join(repoB, 'b-acc.ts'), 'acc0\n');
    git(repoA, ['add', '-A']);
    git(repoA, ['commit', '-m', 'init A']);
    git(repoB, ['add', '-A']);
    git(repoB, ['commit', '-m', 'init B']);
    const headA = (await readBaselineGitHead(repoA))!;
    const headB = (await readBaselineGitHead(repoB))!;

    writeFileSync(join(repoA, 'a.ts'), 'a1\n');
    git(repoA, ['add', 'a.ts']);
    git(repoA, ['commit', '-m', 'commit A']);

    writeFileSync(join(repoB, 'b.ts'), 'b1\n');
    writeFileSync(join(repoB, 'b-acc.ts'), 'acc1\n');
    git(repoB, ['add', '-A']);
    git(repoB, ['commit', '-m', 'commit B']);
    writeFileSync(join(repoB, 'b.ts'), 'b2-dirty\n');

    const states = await classifySessionChangeGitStates(
      [
        { path: join(repoA, 'a.ts'), status: 'modified' },
        { path: join(repoB, 'b.ts'), status: 'modified' },
        { path: join(repoB, 'b-acc.ts'), status: 'accepted' },
      ],
      [repoA, repoB],
      {
        baselineGitHead: headA,
        baselineGitRoot: repoA,
        baselineGitHeads: new Map([
          [repoA, headA],
          [repoB, headB],
        ]),
        fresh: true,
      },
    );
    expect(states.get(join(repoA, 'a.ts'))).toBe('committed');
    expect(states.get(join(repoB, 'b.ts'))).toBe('partial');
    expect(states.get(join(repoB, 'b-acc.ts'))).toBe('committed');
  });

  it('HEAD 越过基线向后 reset 或跳到无关分支不误标 committed/partial；直接 amend 正常标 committed', async () => {
    const repo = makeTempDir('cs-gitstate-ancestry-');
    initRepo(repo);
    writeFileSync(join(repo, 'f.ts'), 'c1\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'c1']);

    // 在 c1 上拉出另一条分叉分支 other（修改 f.ts 为 other 内容，使用独立的更早作者时间）
    git(repo, ['checkout', '-b', 'other']);
    writeFileSync(join(repo, 'f.ts'), 'other-branch\n');
    git(repo, ['add', 'f.ts']);
    execFileSync('git', ['-C', repo, 'commit', '-m', 'other commit'], {
      encoding: 'utf8',
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_AUTHOR_DATE: '2025-01-01T00:00:00Z' },
    });
    const otherHead = (await readBaselineGitHead(repo))!;

    // 切回 main 做 c2 作为会话基线
    git(repo, ['checkout', 'main']);
    writeFileSync(join(repo, 'f.ts'), 'c2\n');
    git(repo, ['add', 'f.ts']);
    git(repo, ['commit', '-m', 'c2']);
    const baselineC2 = (await readBaselineGitHead(repo))!;

    // 场景 1：未提交新内容却 git reset --mixed HEAD~1 回退到 c1（越过基线 c2）→ 必须标 uncommitted，绝不误标 partial
    git(repo, ['reset', '--mixed', 'HEAD~1']);
    const afterBackReset = await classifySessionChangeGitStates(
      [{ path: join(repo, 'f.ts'), status: 'modified' }],
      [repo],
      { baselineGitHead: baselineC2, baselineGitRoot: repo, fresh: true },
    );
    expect(afterBackReset.get(join(repo, 'f.ts'))).toBe('uncommitted');

    // 场景 2：reset --hard 到无关分叉分支 otherHead（与基线 c2 存在树差但非基线后代且非 amend）→ 绝不误标 committed
    git(repo, ['reset', '--hard', otherHead]);
    const afterDivergedReset = await classifySessionChangeGitStates(
      [{ path: join(repo, 'f.ts'), status: 'modified' }],
      [repo],
      { baselineGitHead: baselineC2, baselineGitRoot: repo, fresh: true },
    );
    expect(afterDivergedReset.get(join(repo, 'f.ts'))).toBeUndefined();

    // 场景 3：回到 baselineC2 后修改并 git commit --amend（与 c2 同父 c1）→ 正常标 committed
    git(repo, ['reset', '--hard', baselineC2]);
    writeFileSync(join(repo, 'f.ts'), 'c2-amended\n');
    git(repo, ['add', 'f.ts']);
    git(repo, ['commit', '--amend', '-m', 'c2 amended']);
    const afterAmend = await classifySessionChangeGitStates(
      [{ path: join(repo, 'f.ts'), status: 'modified' }],
      [repo],
      { baselineGitHead: baselineC2, baselineGitRoot: repo, fresh: true },
    );
    expect(afterAmend.get(join(repo, 'f.ts'))).toBe('committed');

    // 场景 4：amend 之后再追加新的普通提交 C3 → 已提交的 f.ts 与新提交的 g.ts 仍保持 committed
    writeFileSync(join(repo, 'g.ts'), 'c3\n');
    git(repo, ['add', 'g.ts']);
    git(repo, ['commit', '-m', 'c3 after amend']);
    const afterAmendPlusCommit = await classifySessionChangeGitStates(
      [
        { path: join(repo, 'f.ts'), status: 'modified' },
        { path: join(repo, 'g.ts'), status: 'added' },
      ],
      [repo],
      { baselineGitHead: baselineC2, baselineGitRoot: repo, fresh: true },
    );
    expect(afterAmendPlusCommit.get(join(repo, 'f.ts'))).toBe('committed');
    expect(afterAmendPlusCommit.get(join(repo, 'g.ts'))).toBe('committed');
  });

  it('中文 locale 下非 Git 目录详细探测 checkFailed 必为 false，不误杀非 Git 工作区回退/接受', async () => {
    const prevLang = process.env.LANG;
    const prevLanguage = process.env.LANGUAGE;
    process.env.LANG = 'zh_CN.UTF-8';
    process.env.LANGUAGE = 'zh_CN';
    try {
      const nonGit = makeTempDir('cs-非git目录-');
      writeFileSync(join(nonGit, 'plain.ts'), 'hello\n');
      const res = await classifySessionChangeGitStatesDetailed(
        [{ path: join(nonGit, 'plain.ts'), status: 'modified' }],
        [nonGit],
        { fresh: true },
      );
      expect(res.checkFailed).toBe(false);
      expect(res.states.size).toBe(0);
    } finally {
      if (prevLang === undefined) delete process.env.LANG;
      else process.env.LANG = prevLang;
      if (prevLanguage === undefined) delete process.env.LANGUAGE;
      else process.env.LANGUAGE = prevLanguage;
    }
  });

  it('同仓不同条目各自携带 baselineGitHead（如挂接 Builder 基线早于宿主）时互不覆盖', async () => {
    const repo = makeTempDir('cs-gitstate-per-entry-');
    initRepo(repo);
    writeFileSync(join(repo, 'builder.ts'), 'b0\n');
    writeFileSync(join(repo, 'host.ts'), 'h0\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'H0']);
    const h0 = (await readBaselineGitHead(repo))!;

    writeFileSync(join(repo, 'builder.ts'), 'b1-committed\n');
    git(repo, ['add', 'builder.ts']);
    git(repo, ['commit', '-m', 'H1']);
    const h1 = (await readBaselineGitHead(repo))!;

    writeFileSync(join(repo, 'host.ts'), 'h1-dirty\n');

    const res = await classifySessionChangeGitStatesDetailed(
      [
        { path: join(repo, 'builder.ts'), status: 'modified', baselineGitHead: h0 },
        { path: join(repo, 'host.ts'), status: 'modified', baselineGitHead: h1 },
      ],
      [repo],
      { baselineGitHead: h1, baselineGitRoot: repo, fresh: true },
    );
    expect(res.checkFailed).toBe(false);
    expect(res.states.get(join(repo, 'builder.ts'))).toBe('committed');
    expect(res.states.get(join(repo, 'host.ts'))).toBe('uncommitted');
  });

  it('真实 Git 仓库 HEAD 损坏/失踪时返回 checkFailed=true（不 fail-open 成空仓）', async () => {
    const repo = makeTempDir('cs-gitstate-corrupt-');
    initRepo(repo);
    writeFileSync(join(repo, 'x.ts'), 'v1\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'init']);
    const baselineHead = (await readBaselineGitHead(repo))!;

    // 破坏 .git/HEAD 指向不存在的无效 ref（非正常空仓）
    writeFileSync(join(repo, '.git', 'HEAD'), 'invalid-ref-garbage\n');
    const res = await classifySessionChangeGitStatesDetailed(
      [{ path: join(repo, 'x.ts'), status: 'modified' }],
      [repo],
      { baselineGitHead: baselineHead, baselineGitRoot: repo, fresh: true },
    );
    expect(res.checkFailed).toBe(true);
  });

  it('0 commit 空仓中 git add -f 强跟文件覆写预置 ignored 为 staged/uncommitted，未强跟忽略文件保持 ignored', async () => {
    const unborn = makeTempDir('cs-gitstate-unborn-force-');
    initRepo(unborn);
    writeFileSync(join(unborn, '.gitignore'), '.env.local\n.env.example\nwas-ignored.txt\n');
    const envLocal = join(unborn, '.env.local');
    const envExample = join(unborn, '.env.example');
    const wasIgnored = join(unborn, 'was-ignored.txt');
    const plain = join(unborn, 'plain.ts');
    writeFileSync(envLocal, 'SECRET=1\n');
    writeFileSync(envExample, 'EXAMPLE=1\n');
    writeFileSync(wasIgnored, 'w1\n');
    writeFileSync(plain, 'export const a = 1;\n');

    // 仅强跟 .env.example 到暂存区（A ）
    git(unborn, ['add', '-f', '.env.example']);

    const stagedRes = await classifySessionChangeGitStatesDetailed(
      [
        { path: envLocal, status: 'modified', tracked: false, gitState: 'ignored' },
        { path: envExample, status: 'modified', tracked: false, gitState: 'ignored' },
        { path: plain, status: 'added' },
      ],
      [unborn],
      { baselineGitHead: '', baselineGitRoot: unborn, fresh: true },
    );
    expect(stagedRes.checkFailed).toBe(false);
    expect(stagedRes.states.get(envExample)).toBe('staged');
    expect(stagedRes.states.get(envLocal)).toBe('ignored');
    expect(stagedRes.states.get(plain)).toBeUndefined();

    // 工作区再次改写 .env.example（AM）并从 .gitignore 移除 was-ignored.txt（变成普通 ??）
    writeFileSync(envExample, 'EXAMPLE=2\n');
    writeFileSync(join(unborn, '.gitignore'), '.env.local\n.env.example\n');
    const dirtyRes = await classifySessionChangeGitStatesDetailed(
      [
        { path: envExample, status: 'modified', tracked: false, gitState: 'ignored' },
        { path: wasIgnored, status: 'modified', tracked: false, gitState: 'ignored' },
      ],
      [unborn],
      { baselineGitHead: '', baselineGitRoot: unborn, fresh: true },
    );
    expect(dirtyRes.checkFailed).toBe(false);
    expect(dirtyRes.states.get(envExample)).toBe('uncommitted');
    expect(dirtyRes.states.get(wasIgnored)).toBe('uncommitted');
  });

  it.skipIf(process.platform === 'win32')('P0-2：POSIX 同仓下字面文件 a\\b 与子目录文件 a/b 各自独立分类不串键', async () => {
    const repo = makeTempDir('cs-gitstate-posix-bs-');
    initRepo(repo);
    mkdirSync(join(repo, 'a'), { recursive: true });
    const literalBs = join(repo, 'a\\b');
    const nestedSlash = join(repo, 'a', 'b');
    writeFileSync(literalBs, 'bs-v0\n');
    writeFileSync(nestedSlash, 'slash-v0\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'init']);
    const baseline = await readBaselineGitHead(repo);

    // 仅提交 a\b 的改动，保留 a/b 未提交
    writeFileSync(literalBs, 'bs-v1\n');
    writeFileSync(nestedSlash, 'slash-v1\n');
    git(repo, ['add', 'a\\b']);
    git(repo, ['commit', '-m', 'commit literal backslash file only']);

    const states = await classifySessionChangeGitStates(
      [
        { path: literalBs, status: 'modified' },
        { path: nestedSlash, status: 'modified' },
      ],
      [repo],
      { baselineGitHead: baseline, baselineGitRoot: repo, fresh: true },
    );
    expect(states.get(literalBs)).toBe('committed');
    expect(states.get(nestedSlash)).toBe('uncommitted');
  });

  it.skipIf(process.platform === 'win32')('P2 竞态注入：0 commit 空仓在 status 采样窗口内发生首个 commit（unborn→sha）自动重试收敛，最终复核漂移则 fail-closed', async () => {
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const repo = makeTempDir('cs-gitstate-unborn-race-');
    initRepo(repo);
    const f = join(repo, 'first.ts');
    writeFileSync(f, 'v1\n');
    git(repo, ['add', 'first.ts']);

    const wrapperDir = makeTempDir('cs-gitstate-gitwrap-');
    const marker = join(wrapperDir, 'committed-once');
    const fakeGit = join(wrapperDir, 'git');
    // 第一次 status --porcelain 返回后立即注入首个真实 commit，制造 unborn -> sha 漂移
    writeFileSync(
      fakeGit,
      `#!/bin/sh
"${realGit}" "$@"
rc=$?
case " $* " in
  *" status --porcelain "*)
    if [ ! -f "${marker}" ]; then
      touch "${marker}"
      "${realGit}" -C "${repo}" commit -q -m "concurrent first commit" >/dev/null 2>&1 || true
    fi
    ;;
esac
exit $rc
`,
    );
    chmodSync(fakeGit, 0o755);

    const prevPath = process.env.PATH;
    process.env.PATH = `${wrapperDir}:${prevPath ?? ''}`;
    try {
      // 场景 1：attempt 0 漂移（unborn -> sha），attempt 1 稳定在 sha → 收敛并准确标为 committed
      const res = await classifySessionChangeGitStatesDetailed(
        [{ path: f, status: 'added' }],
        [repo],
        { baselineGitHead: '', baselineGitRoot: repo, fresh: true },
      );
      expect(res.checkFailed).toBe(false);
      expect(res.states.get(f)).toBe('committed');
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }

    // 场景 2：在 fresh 最终复核前持续漂移（每次 status 都触发新 commit）→ 必报 checkFailed=true（fail-closed）
    const repo2 = makeTempDir('cs-gitstate-unborn-fail-');
    initRepo(repo2);
    const f2 = join(repo2, 'second.ts');
    writeFileSync(f2, 'v1\n');
    git(repo2, ['add', 'second.ts']);
    const fakeGit2 = join(wrapperDir, 'git');
    writeFileSync(
      fakeGit2,
      `#!/bin/sh
"${realGit}" "$@"
rc=$?
case " $* " in
  *" status --porcelain "*)
    "${realGit}" -C "${repo2}" commit --allow-empty -q -m "drift" >/dev/null 2>&1 || true
    ;;
esac
exit $rc
`,
    );
    chmodSync(fakeGit2, 0o755);
    process.env.PATH = `${wrapperDir}:${prevPath ?? ''}`;
    try {
      const res2 = await classifySessionChangeGitStatesDetailed(
        [{ path: f2, status: 'added' }],
        [repo2],
        { baselineGitHead: '', baselineGitRoot: repo2, fresh: true },
      );
      expect(res2.checkFailed).toBe(true);
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }
  });

  it('classifySessionPathCandidate 复用请求作用域祖先目录 realpath 缓存且保持叶节点行为', () => {
    const rawRepo = makeTempDir('cs-gitstate-dircache-');
    const repo = realpathSync.native(rawRepo);
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, 'src', 'a.ts'), 'a\n');
    writeFileSync(join(repo, 'src', 'b.ts'), 'b\n');
    const calls: string[] = [];
    const dirCache = createScopedDirRealpathCache({
      realpath: (dir) => {
        calls.push(dir);
        return dir;
      },
    });
    const nestedCache = new Map<string, boolean>();
    const r1 = classifySessionPathCandidate(repo, repo, join(repo, 'src', 'a.ts'), [], nestedCache, dirCache);
    const r2 = classifySessionPathCandidate(repo, repo, join(repo, 'src', 'b.ts'), [], nestedCache, dirCache);
    expect(r1).toEqual({ kind: 'in-repo', rels: ['src/a.ts'] });
    expect(r2).toEqual({ kind: 'in-repo', rels: ['src/b.ts'] });
    expect(calls.filter((d) => d === join(repo, 'src'))).toHaveLength(1);
  });

  it('单条 pathspec 超预算时 scanIgnoredDirty 与 unborn ls-tree 回落全树查询而不是抛 PathspecTooLongError', async () => {
    const repo = makeTempDir('cs-gitstate-longspec-');
    initRepo(repo);
    const longRel = `${'d'.repeat(4200)}.ts`;
    const longAbs = join(repo, longRel);
    const longHead = 'a'.repeat(40);
    const exactCalls: string[][] = [];
    const rawCalls: string[][] = [];

    const exactSpy = vi.spyOn(gitRunner, 'gitReadExact').mockImplementation(async (_cwd, args) => {
      exactCalls.push([...args]);
      if (args.includes('--ignored=traditional')) return `!! ${longRel}\0`;
      return '';
    });
    const probeSpy = vi.spyOn(gitRunner, 'probeRepoHead').mockResolvedValue({ kind: 'sha', sha: longHead });
    const rawSpy = vi.spyOn(gitRunner, 'gitReadRaw').mockImplementation(async (_cwd, args) => {
      rawCalls.push([...args]);
      if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return { code: 0, stdout: `${repo}\n`, stderr: '' };
      if (args[0] === 'ls-tree') return { code: 0, stdout: `${longRel}\0unrelated.ts\0`, stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    });

    fsMockState.lstatMissingSuffix = longRel;
    try {
      // 1) unborn 基线 → 新 commit 后的 ls-tree 触发 PathspecTooLongError 并回落全树 ls-tree。
      const committedRes = await classifySessionChangeGitStatesDetailed(
        [{ path: longAbs, status: 'added' }],
        [repo],
        { baselineGitHead: '', baselineGitRoot: repo, fresh: true },
      );
      expect(committedRes.checkFailed).toBe(false);
      expect(rawCalls.some((c) => c[0] === 'ls-tree' && !c.includes('--'))).toBe(true);
      expect(committedRes.states.get(longAbs)).toBe('committed');

      // 2) existsOnDisk 需要返回 true 才进入 scanIgnoredDirty；这里同时 mock existsOnDisk 验证 --ignored=traditional 全树回落。
      const existsSpy = vi.spyOn(gitRunner, 'existsOnDisk').mockReturnValue(true);
      try {
        const ignoredRes = await classifySessionChangeGitStatesDetailed(
          [{ path: longAbs, status: 'added' }],
          [repo],
          { baselineGitHead: longHead, baselineGitRoot: repo, fresh: true },
        );
        expect(ignoredRes.checkFailed).toBe(false);
        expect(exactCalls.some((c) => c.includes('--ignored=traditional') && !c.includes('--'))).toBe(true);
        expect(ignoredRes.states.get(longAbs)).toBe('ignored');
      } finally {
        existsSpy.mockRestore();
      }
    } finally {
      fsMockState.lstatMissingSuffix = null;
      probeSpy.mockRestore();
      exactSpy.mockRestore();
      rawSpy.mockRestore();
    }
  });

  it('单条 pathspec 超预算触发全树回落时，若回落命令本身失败则 fail-closed 返回 checkFailed=true', async () => {
    const repo = makeTempDir('cs-gitstate-longspec-fail-');
    initRepo(repo);
    const longRel = `${'e'.repeat(4200)}.ts`;
    const longAbs = join(repo, longRel);
    const longHead = 'b'.repeat(40);

    const probeSpy = vi.spyOn(gitRunner, 'probeRepoHead').mockResolvedValue({ kind: 'sha', sha: longHead });
    const existsSpy = vi.spyOn(gitRunner, 'existsOnDisk').mockReturnValue(true);
    const rawSpy = vi.spyOn(gitRunner, 'gitReadRaw').mockImplementation(async (_cwd, args) => {
      if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return { code: 0, stdout: `${repo}\n`, stderr: '' };
      if (args[0] === 'ls-tree') return { code: 128, stdout: '', stderr: 'fatal: ls-tree failed' };
      return { code: 0, stdout: '', stderr: '' };
    });
    const exactSpy = vi.spyOn(gitRunner, 'gitReadExact').mockImplementation(async (_cwd, args) => {
      if (args.includes('--ignored=traditional')) throw new Error('status timeout');
      return '';
    });

    fsMockState.lstatMissingSuffix = longRel;
    try {
      // 1) unborn ls-tree 全树回落返回非零码 → fail-closed
      const lsFail = await classifySessionChangeGitStatesDetailed(
        [{ path: longAbs, status: 'added' }],
        [repo],
        { baselineGitHead: '', baselineGitRoot: repo, fresh: true },
      );
      expect(lsFail.checkFailed).toBe(true);
      expect(lsFail.states.size).toBe(0);

      // 2) scanIgnoredDirty 全树回落抛错/超时 → fail-closed
      const statusFail = await classifySessionChangeGitStatesDetailed(
        [{ path: longAbs, status: 'added' }],
        [repo],
        { baselineGitHead: longHead, baselineGitRoot: repo, fresh: true },
      );
      expect(statusFail.checkFailed).toBe(true);
      expect(statusFail.states.size).toBe(0);
    } finally {
      fsMockState.lstatMissingSuffix = null;
      probeSpy.mockRestore();
      existsSpy.mockRestore();
      exactSpy.mockRestore();
      rawSpy.mockRestore();
    }
  });
});
