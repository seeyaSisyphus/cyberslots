import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const userData = vi.hoisted(() => {
  const sep = process.platform === 'win32' ? '\\' : '/';
  const raw = process.env.TEMP || process.env.TMP || (process.platform === 'win32' ? process.cwd() : '/tmp');
  const base = /^([A-Za-z]:[\\/]|\\|\/)/.test(raw) ? raw : `${process.cwd()}${sep}${raw}`;
  return `${base}${sep}cs-shadow-gc-${process.pid}-${Date.now()}`;
});

vi.mock('electron', () => ({
  app: { getPath: () => userData },
}));

import { ChangeTracker } from './changeTracker';
import { ShadowGit } from './shadowGit';
import { shadowEventBus } from './shadowGitObserver';
import type { ShadowGitAllEvent } from './shadowGitObserver';

type GcEvent = Extract<ShadowGitAllEvent, { scope: 'gc' }>;
type GitResult = { code: number; stdout: string; stderr: string; timedOut: boolean };

describe('ShadowGit.gc failure reporting', () => {
  const root = join(userData, 'work');

  beforeAll(() => {
    mkdirSync(root, { recursive: true });
  });

  afterAll(() => {
    rmSync(userData, { recursive: true, force: true });
  });

  it('prune 失败向上抛出，main 不再误报 success', async () => {
    const git = new ShadowGit();
    writeFileSync(join(root, 'a.txt'), 'before\n');
    const hash = await git.snapshot(root);
    expect(hash).toBeTruthy();

    const rawGit = Reflect.get(git, 'git') as (gitdir: string, root: string, args: string[]) => Promise<GitResult>;
    const realGit = rawGit.bind(git);
    Reflect.set(
      git,
      'git',
      vi.fn(async (gitdir: string, gitRoot: string, args: string[]) => {
        if (args[0] === 'gc') return { code: 1, stdout: '', stderr: 'simulated prune failure', timedOut: false };
        return realGit(gitdir, gitRoot, args);
      }),
    );

    const events: GcEvent[] = [];
    const onEvent = (event: ShadowGitAllEvent): void => {
      if (event.scope === 'gc') events.push(event);
    };
    shadowEventBus.on('shadow-git-event', onEvent);
    try {
      await expect(git.gc(root, [hash!])).rejects.toThrow('simulated prune failure');
    } finally {
      shadowEventBus.off('shadow-git-event', onEvent);
    }

    const prune = events.find((event) => event.phase === 'prune' && event.status === 'error');
    expect(prune?.error).toBe('simulated prune failure');
    const main = events.find((event) => event.phase === 'main' && event.status === 'error');
    expect(main?.traceId).toBe(prune?.traceId);
    expect(main?.error).toContain('simulated prune failure');
    expect(events.some((event) => event.traceId === prune?.traceId && event.phase === 'main' && event.status === 'success')).toBe(false);
  });
});

describe('ShadowGit Checked API & 深层连通性核验', () => {
  const baseWork = join(userData, 'checked-work');

  beforeAll(() => {
    mkdirSync(baseWork, { recursive: true });
  });

  it('showChecked 严格区分存在(ok)、路径不存在(missing)与树/对象损坏(error)', async () => {
    const work = join(baseWork, 'show-checked');
    mkdirSync(join(work, 'sub'), { recursive: true });
    const fileA = join(work, 'a.txt');
    const fileB = join(work, 'sub', 'b.txt');
    writeFileSync(fileA, 'alpha-content\n');
    writeFileSync(fileB, 'beta-content\n');

    const git = new ShadowGit();
    const treeHash = await git.snapshot(work, { sessionId: 's-show', caller: 'testShow' });
    expect(treeHash).toBeTruthy();

    // 1. 文件存在 -> ok
    const okRes = await git.showChecked(work, treeHash!, fileA, { sessionId: 's-show', caller: 'testShow' });
    expect(okRes).toEqual({ status: 'ok', content: 'alpha-content\n' });

    // 2. 快照合法但该路径不在快照中 -> missing
    const missingRes = await git.showChecked(work, treeHash!, join(work, 'absent.txt'), {
      sessionId: 's-show',
      caller: 'testShow',
    });
    expect(missingRes).toEqual({ status: 'missing', content: null });

    // 3. 快照 tree 本身悬空 -> 必须返回 error，不可伪装成 missing
    const danglingTree = 'd'.repeat(40);
    const events: ShadowGitAllEvent[] = [];
    const onEvent = (e: ShadowGitAllEvent): void => {
      if (e.sessionId === 's-show') events.push(e);
    };
    shadowEventBus.on('shadow-git-event', onEvent);
    try {
      const danglingRes = await git.showChecked(work, danglingTree, fileA, {
        sessionId: 's-show',
        caller: 'testDangling',
      });
      expect(danglingRes.status).toBe('error');
      expect(await git.show(work, danglingTree, fileA)).toBeNull();
    } finally {
      shadowEventBus.off('shadow-git-event', onEvent);
    }
    const errEvent = events.find((e) => e.scope === 'diff' && e.phase === 'show' && e.status === 'error');
    expect(errEvent).toMatchObject({ sessionId: 's-show', caller: 'testDangling' });

    // 4. tree 存在但该文件对应的底层 blob 对象已被销毁 -> ls-tree 能找到项但读取失败，必须返回 error
    const gitdir = join(userData, 'shadow-git', ShadowGit.repoNameFor(work));
    const blobSha = execFileSync('git', ['--git-dir', gitdir, 'rev-parse', `${treeHash}:sub/b.txt`], {
      encoding: 'utf8',
    }).trim();
    rmSync(join(gitdir, 'objects', blobSha.slice(0, 2), blobSha.slice(2)), { force: true });

    const brokenBlobRes = await git.showChecked(work, treeHash!, fileB, {
      sessionId: 's-show',
      caller: 'testBrokenBlob',
    });
    expect(brokenBlobRes.status).toBe('error');
  });

  it('diffNamesChecked / diffRawBetweenChecked 悬空时返回 ok:false 并上抛 diff 错误事件与上下文', async () => {
    const work = join(baseWork, 'diff-checked');
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, 'x.txt'), 'one\n');

    const git = new ShadowGit();
    const h1 = await git.snapshot(work, { sessionId: 's-diff', caller: 'snap1' });
    writeFileSync(join(work, 'x.txt'), 'two\n');
    const h2 = await git.snapshot(work, { sessionId: 's-diff', caller: 'snap2' });
    expect(h1).toBeTruthy();
    expect(h2).toBeTruthy();

    const okNames = await git.diffNamesChecked(work, h1!, h2!, { sessionId: 's-diff', caller: 'namesOk' });
    expect(okNames).toEqual({ ok: true, files: ['x.txt'] });
    const okRaw = await git.diffRawBetweenChecked(work, h1!, h2!, undefined, { sessionId: 's-diff', caller: 'rawOk' });
    expect(okRaw.ok).toBe(true);
    expect(okRaw.changes.get('x.txt')?.status).toBe('modified');

    const events: ShadowGitAllEvent[] = [];
    const onEvent = (e: ShadowGitAllEvent): void => {
      if (e.sessionId === 's-diff') events.push(e);
    };
    shadowEventBus.on('shadow-git-event', onEvent);
    try {
      const badNames = await git.diffNamesChecked(work, 'a'.repeat(40), h2!, {
        sessionId: 's-diff',
        caller: 'namesFail',
      });
      expect(badNames).toEqual({ ok: false, files: [] });

      const badRaw = await git.diffRawBetweenChecked(work, 'b'.repeat(40), h2!, undefined, {
        sessionId: 's-diff',
        caller: 'rawFail',
      });
      expect(badRaw.ok).toBe(false);
      expect(badRaw.changes.size).toBe(0);
    } finally {
      shadowEventBus.off('shadow-git-event', onEvent);
    }

    expect(
      events.find((e) => e.scope === 'diff' && e.phase === 'diffNames' && e.status === 'error'),
    ).toMatchObject({ sessionId: 's-diff', caller: 'namesFail', ok: false });
    expect(
      events.find((e) => e.scope === 'diff' && e.phase === 'diffRaw' && e.status === 'error'),
    ).toMatchObject({ sessionId: 's-diff', caller: 'rawFail', ok: false });
  });

  it('verifyTreesConnectivity 精确捕获顶层悬空与深层 subtree/blob 对象缺失', async () => {
    const work = join(baseWork, 'conn-work');
    mkdirSync(join(work, 'nested', 'deep'), { recursive: true });
    writeFileSync(join(work, 'top.txt'), 'top\n');
    writeFileSync(join(work, 'nested', 'deep', 'leaf.txt'), 'leaf\n');

    const git = new ShadowGit();
    const h1 = await git.snapshot(work);
    expect(h1).toBeTruthy();

    const intact = await git.verifyTreesConnectivity(work, [h1!]);
    expect(intact).toEqual({ ok: true, checkedCount: 1, missingObjects: [] });

    // 删除深层叶子 blob，顶层 tree 仍存在，传统 cat-file -e 会误判健康；verifyTreesConnectivity 必须捕获。
    const gitdir = join(userData, 'shadow-git', ShadowGit.repoNameFor(work));
    const leafSha = execFileSync('git', ['--git-dir', gitdir, 'rev-parse', `${h1}:nested/deep/leaf.txt`], {
      encoding: 'utf8',
    }).trim();
    rmSync(join(gitdir, 'objects', leafSha.slice(0, 2), leafSha.slice(2)), { force: true });

    expect(await git.hasSnapshot(work, h1!)).toBe(true);
    const missingLeaf = await git.verifyTreesConnectivity(work, [h1!]);
    expect(missingLeaf.ok).toBe(false);
    expect(missingLeaf.missingObjects).toContain(leafSha);

    // 传入悬空 tree 本身也要报错并列入 missingObjects。
    const fakeTree = 'f'.repeat(40);
    const missingTree = await git.verifyTreesConnectivity(work, [fakeTree]);
    expect(missingTree.ok).toBe(false);
    expect(missingTree.missingObjects).toContain(fakeTree);
  });

  it('checkIgnored / checkIgnoredAtTree 三态精确、清除 GIT_LITERAL_PATHSPECS、支持特殊字符与否定规则、失败 fail-closed', async () => {
    const work = join(baseWork, 'check-ignored-work');
    mkdirSync(join(work, 'secrets'), { recursive: true });
    writeFileSync(
      join(work, '.gitignore'),
      '.env.local\n*.local\nsecrets/\n!keep.local\n中文 *.txt\n',
    );
    writeFileSync(join(work, '.env.local'), 'SECRET=1\n');
    writeFileSync(join(work, '[bracket].local'), 'b\n');
    writeFileSync(join(work, 'keep.local'), 'kept\n');
    writeFileSync(join(work, 'secrets', 'key.pem'), 'pem\n');
    writeFileSync(join(work, '中文 测试.txt'), 'cn\n');
    writeFileSync(join(work, 'normal.ts'), 'export const x = 1;\n');
    if (process.platform !== 'win32') {
      writeFileSync(join(work, '.gitignore'), '.env.local\n*.local\nsecrets/\n!keep.local\n中文 *.txt\na\\\\b.ign\n');
      writeFileSync(join(work, 'a\\b.ign'), 'bs\n');
    }

    const git = new ShadowGit();
    const baseTree = await git.snapshot(work);
    expect(baseTree).toBeTruthy();

    // 1. 宿主同时继承全部 4 个 pathspec 环境变量时必须仍正常工作（不以 128 崩掉）
    const envKeys = ['GIT_LITERAL_PATHSPECS', 'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS'] as const;
    const prevEnv: Record<string, string | undefined> = {};
    for (const k of envKeys) {
      prevEnv[k] = process.env[k];
      process.env[k] = '1';
    }
    try {
      const inputs = [
        '.env.local',
        '[bracket].local',
        'keep.local',
        'secrets/key.pem',
        '中文 测试.txt',
        'normal.ts',
        ...(process.platform !== 'win32' ? ['a\\b.ign'] : []),
      ];
      const res = await git.checkIgnored(work, inputs);
      expect(res.ok).toBe(true);
      expect(res.states.get('.env.local')).toBe('ignored');
      expect(res.states.get('[bracket].local')).toBe('ignored');
      expect(res.states.get('secrets/key.pem')).toBe('ignored');
      expect(res.states.get('中文 测试.txt')).toBe('ignored');
      expect(res.states.get('keep.local')).toBe('not-ignored');
      expect(res.states.get('normal.ts')).toBe('not-ignored');
      if (process.platform !== 'win32') {
        expect(res.states.get('a\\b.ign')).toBe('ignored');
      }

      // 2. 全部未命中（git check-ignore 退出码 1）：必须判定 ok=true 且全部为 not-ignored
      const noneRes = await git.checkIgnored(work, ['normal.ts', 'keep.local']);
      expect(noneRes.ok).toBe(true);
      expect(noneRes.ignored.size).toBe(0);
      expect(noneRes.states.get('normal.ts')).toBe('not-ignored');
      expect(noneRes.states.get('keep.local')).toBe('not-ignored');
    } finally {
      for (const k of envKeys) {
        if (prevEnv[k] === undefined) delete process.env[k];
        else process.env[k] = prevEnv[k];
      }
    }

    // 3. 工作树取消忽略并加入否定规则 + 重拍快照进入影子 index 后：
    //    checkIgnoredAtTree(baseTree) 仍精准判为 ignored（不受当前工作树或影子 index 污染）
    writeFileSync(join(work, '.gitignore'), '!.env.local\n');
    const afterUnignore = await git.snapshot(work);
    expect(afterUnignore).toBeTruthy();
    const curAfter = await git.checkIgnored(work, ['.env.local', 'normal.ts']);
    expect(curAfter.ok).toBe(true);
    expect(curAfter.states.get('.env.local')).toBe('not-ignored');
    const atBase = await git.checkIgnoredAtTree(work, baseTree!, ['.env.local', 'normal.ts']);
    expect(atBase.ok).toBe(true);
    expect(atBase.states.get('.env.local')).toBe('ignored');
    expect(atBase.states.get('normal.ts')).toBe('not-ignored');

    // 4. 失败 / 未初始化 / 悬空树 / 非法逃逸路径：全部 fail-closed 为 unknown
    const uninitDir = join(baseWork, 'uninit-dir');
    mkdirSync(uninitDir, { recursive: true });
    const uninitRes = await git.checkIgnored(uninitDir, ['.env.local']);
    expect(uninitRes.ok).toBe(false);
    expect(uninitRes.states.get('.env.local')).toBe('unknown');

    const badTreeRes = await git.checkIgnoredAtTree(work, 'e'.repeat(40), ['.env.local']);
    expect(badTreeRes.ok).toBe(false);
    expect(badTreeRes.states.get('.env.local')).toBe('unknown');

    const badPathRes = await git.checkIgnored(work, ['../escape.env']);
    expect(badPathRes.ok).toBe(false);
    expect(badPathRes.states.get('../escape.env')).toBe('unknown');
  });

  it('P0-1：影子快照与 checkIgnored 彻底隔离用户级 core.excludesFile（含 GIT_CONFIG_* / HOME/.gitconfig / XDG / 旧仓缺失 empty-excludes）', async () => {
    const work = join(baseWork, 'global-excl-work');
    mkdirSync(work, { recursive: true });
    const fakeHome = join(baseWork, 'fake-home');
    mkdirSync(join(fakeHome, '.config', 'git'), { recursive: true });
    const globalIgnore = join(baseWork, 'user-global-ignore');
    const globalIgnoreGit = globalIgnore.replaceAll('\\', '/');
    const globalConfig = join(baseWork, 'user-gitconfig');
    const systemConfig = join(baseWork, 'system-gitconfig');
    writeFileSync(globalIgnore, 'keep.env\n');
    writeFileSync(globalConfig, `[core]\n\texcludesFile = ${globalIgnoreGit}\n`);
    writeFileSync(systemConfig, `[core]\n\texcludesFile = ${globalIgnoreGit}\n`);
    writeFileSync(join(fakeHome, '.gitconfig'), `[core]\n\texcludesFile = ${globalIgnoreGit}\n`);
    writeFileSync(join(fakeHome, '.config', 'git', 'ignore'), 'keep.env\n');
    const keepEnv = join(work, 'keep.env');
    writeFileSync(keepEnv, 'GLOBAL_SECRET=orig\n');

    const envKeys = [
      'HOME',
      'XDG_CONFIG_HOME',
      'GIT_CONFIG',
      'GIT_CONFIG_GLOBAL',
      'GIT_CONFIG_SYSTEM',
      'GIT_CONFIG_PARAMETERS',
      'GIT_CONFIG_COUNT',
      'GIT_CONFIG_KEY_0',
      'GIT_CONFIG_VALUE_0',
    ] as const;
    const prevEnv: Record<string, string | undefined> = {};
    for (const k of envKeys) prevEnv[k] = process.env[k];
    process.env.HOME = fakeHome;
    process.env.XDG_CONFIG_HOME = join(fakeHome, '.config');
    process.env.GIT_CONFIG = globalConfig;
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    process.env.GIT_CONFIG_SYSTEM = systemConfig;
    process.env.GIT_CONFIG_PARAMETERS = `'core.excludesFile=${globalIgnore}'`;
    process.env.GIT_CONFIG_COUNT = '1';
    process.env.GIT_CONFIG_KEY_0 = 'core.excludesFile';
    process.env.GIT_CONFIG_VALUE_0 = globalIgnore;
    try {
      const git = new ShadowGit();
      const baseTree = await git.snapshot(work);
      expect(baseTree).toBeTruthy();
      const inTree = await git.pathsInTree(work, baseTree!, ['keep.env']);
      expect(inTree.ok).toBe(true);
      expect(inTree.present.has('keep.env')).toBe(true);
      const checked = await git.checkIgnored(work, ['keep.env']);
      expect(checked.ok).toBe(true);
      expect(checked.states.get('keep.env')).toBe('not-ignored');

      // 模拟旧版已存在的影子仓尚未生成 info/empty-excludes：后续 snapshot 与 checkIgnored 仍自动补齐并隔离。
      const gitdir = join(userData, 'shadow-git', ShadowGit.repoNameFor(work));
      rmSync(join(gitdir, 'info', 'empty-excludes'), { force: true });
      writeFileSync(keepEnv, 'GLOBAL_SECRET=v2\n');
      const nextTree = await git.snapshot(work);
      expect(nextTree).toBeTruthy();
      expect(nextTree).not.toBe(baseTree);
      expect(existsSync(join(gitdir, 'info', 'empty-excludes'))).toBe(true);
      const checkedAfter = await git.checkIgnored(work, ['keep.env']);
      expect(checkedAfter.ok).toBe(true);
      expect(checkedAfter.states.get('keep.env')).toBe('not-ignored');
    } finally {
      for (const k of envKeys) {
        if (prevEnv[k] === undefined) delete process.env[k];
        else process.env[k] = prevEnv[k];
      }
    }
  });

  it.skipIf(process.platform === 'win32')('P0-2：POSIX 字面反斜杠文件名 a\\b 在 showChecked/showBytes/revertFile 中绝不误判为 a/b 删盘', async () => {
    const work = join(baseWork, 'posix-backslash-work');
    mkdirSync(work, { recursive: true });
    const bsFile = join(work, 'a\\b');
    writeFileSync(bsFile, 'ORIG_BACKSLASH_CONTENT\n');

    const git = new ShadowGit();
    const baseTree = await git.snapshot(work);
    expect(baseTree).toBeTruthy();

    writeFileSync(bsFile, 'EDITED_CONTENT\n');
    const shown = await git.showChecked(work, baseTree!, bsFile);
    expect(shown).toEqual({ status: 'ok', content: 'ORIG_BACKSLASH_CONTENT\n' });
    const bytes = await git.showBytes(work, baseTree!, bsFile);
    expect(bytes?.toString('utf8')).toBe('ORIG_BACKSLASH_CONTENT\n');

    const reverted = await git.revertFile(work, baseTree!, bsFile);
    expect(reverted).toBe(true);
    expect(existsSync(bsFile)).toBe(true);
    expect(readFileSync(bsFile, 'utf8')).toBe('ORIG_BACKSLASH_CONTENT\n');
  });

  it.skipIf(process.platform === 'win32')('P2 进程级故障注入：timeout / maxBuffer / spawn ENOENT / exit 128 + EPIPE / stderr+exit1 全部 fail-closed 为 unknown', async () => {
    const work = join(baseWork, 'fault-inject-work');
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, '.gitignore'), '.env.local\n');
    writeFileSync(join(work, '.env.local'), 'S=1\n');
    const git = new ShadowGit();
    expect(await git.snapshot(work)).toBeTruthy();

    const fakeBin = join(baseWork, 'fake-git-bin');
    mkdirSync(fakeBin, { recursive: true });
    const fakeGit = join(fakeBin, 'git');
    const prevPath = process.env.PATH;
    const runWithScript = async (scriptBody: string, timeoutMs?: number): Promise<{ ok: boolean; state: string | undefined }> => {
      writeFileSync(fakeGit, `#!/bin/sh\n${scriptBody}\n`);
      chmodSync(fakeGit, 0o755);
      process.env.PATH = `${fakeBin}:${prevPath ?? ''}`;
      try {
        const res = await git.checkIgnored(work, ['.env.local'], timeoutMs ? { timeoutMs } : undefined);
        return { ok: res.ok, state: res.states.get('.env.local') };
      } finally {
        if (prevPath === undefined) delete process.env.PATH;
        else process.env.PATH = prevPath;
      }
    };

    // 1. timeout 杀进程
    expect(await runWithScript('sleep 5', 80)).toEqual({ ok: false, state: 'unknown' });
    // 2. exit 128 + 早退关 stdin（覆盖 EPIPE 与非 1 失败码）
    expect(await runWithScript('echo "fatal: simulated" >&2; exit 128')).toEqual({ ok: false, state: 'unknown' });
    // 3. exit 1 但 stderr 非空（不得误判为正常无命中）
    expect(await runWithScript('echo "warning: broken" >&2; exit 1')).toEqual({ ok: false, state: 'unknown' });
    // 4. stdout 超 maxBuffer（16MiB）
    expect(await runWithScript('head -c 18000000 /dev/zero | tr "\\0" "a"')).toEqual({ ok: false, state: 'unknown' });
    // 5. spawn ENOENT（PATH 不含 git）
    process.env.PATH = join(baseWork, 'empty-bin-dir');
    try {
      const enoentRes = await git.checkIgnored(work, ['.env.local']);
      expect(enoentRes.ok).toBe(false);
      expect(enoentRes.states.get('.env.local')).toBe('unknown');
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }
  });

  it('R4 P1-4：merge3 经 gitEnv() 净化环境，畸形 GIT_CONFIG_COUNT / GIT_CONFIG_PARAMETERS 下仍正常完成三方合并与冲突检测', async () => {
    const git = new ShadowGit();
    const envKeys = [
      'GIT_CONFIG_COUNT',
      'GIT_CONFIG_KEY_0',
      'GIT_CONFIG_VALUE_0',
      'GIT_CONFIG_PARAMETERS',
      'GIT_CONFIG_GLOBAL',
      'GIT_CONFIG_SYSTEM',
    ] as const;
    const prev: Record<string, string | undefined> = {};
    for (const k of envKeys) prev[k] = process.env[k];
    try {
      // 反例 1：GIT_CONFIG_COUNT=1 但缺 GIT_CONFIG_KEY_0（未净化环境时 git merge-file 会直接非零失败）
      process.env.GIT_CONFIG_COUNT = '1';
      delete process.env.GIT_CONFIG_KEY_0;
      delete process.env.GIT_CONFIG_VALUE_0;
      delete process.env.GIT_CONFIG_PARAMETERS;
      const clean1 = await git.merge3(
        'line1\nai-edit\nline3\nline4\nuser-added\n',
        'line1\nai-edit\nline3\nline4\n',
        'line1\norig\nline3\nline4\n',
      );
      expect(clean1).toEqual({ content: 'line1\norig\nline3\nline4\nuser-added\n', conflicts: 0 });

      // 反例 2：畸形 GIT_CONFIG_PARAMETERS（未闭合引号）+ 坏 GIT_CONFIG_COUNT
      process.env.GIT_CONFIG_PARAMETERS = "'core.excludesFile=/broken";
      process.env.GIT_CONFIG_COUNT = 'not-a-number';
      const clean2 = await git.merge3(
        'a\nai\nc\nd\nkeep\n',
        'a\nai\nc\nd\n',
        'a\norig\nc\nd\n',
      );
      expect(clean2).toEqual({ content: 'a\norig\nc\nd\nkeep\n', conflicts: 0 });

      // 冲突检测保持准确
      const conflicted = await git.merge3('a\nuser-edit\n', 'a\nai-edit\n', 'a\norig\n');
      expect(conflicted.conflicts).toBeGreaterThan(0);
    } finally {
      for (const k of envKeys) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
      }
    }
  });

  it.skipIf(process.platform === 'win32')(
    'R8 P1-2 & P2-1：ShadowGit.revertFile 阻断父目录 symlink 逃逸写/删，并准确双向恢复 100644/100755 执行位且不放宽 0600 权限',
    async () => {
      const work = join(baseWork, 'r8-revert-mode-symlink');
      const outside = join(baseWork, 'r8-outside');
      mkdirSync(join(work, 'sub'), { recursive: true });
      mkdirSync(outside, { recursive: true });

      const normalFile = join(work, 'plain.sh');
      const execFile = join(work, 'run.sh');
      const secretFile = join(work, 'secret.env');
      const subRestore = join(work, 'sub', 'inside.txt');
      const subDelete = join(work, 'sub', 'only-outside.txt');
      const outsideRestore = join(outside, 'inside.txt');
      const outsideDelete = join(outside, 'only-outside.txt');

      writeFileSync(normalFile, 'echo v1\n');
      chmodSync(normalFile, 0o644);
      writeFileSync(execFile, '#!/bin/sh\necho v1\n');
      chmodSync(execFile, 0o755);
      writeFileSync(secretFile, 'TOKEN=1\n');
      chmodSync(secretFile, 0o600);
      writeFileSync(subRestore, 'INSIDE_ORIG\n');
      writeFileSync(outsideRestore, 'OUTSIDE_KEEP_WRITE\n');
      writeFileSync(outsideDelete, 'OUTSIDE_KEEP_DELETE\n');

      const git = new ShadowGit();
      const snap = await git.snapshot(work);
      expect(snap).toBeTruthy();

      // P2-1：修改内容与权限位后恢复，100644 必须清除执行位、100755 必须恢复执行位、0600 清除执行位后不放宽到 0644
      writeFileSync(normalFile, 'echo v2\n');
      chmodSync(normalFile, 0o755);
      writeFileSync(execFile, '#!/bin/sh\necho v2\n');
      chmodSync(execFile, 0o644);
      writeFileSync(secretFile, 'TOKEN=2\n');
      chmodSync(secretFile, 0o700);

      expect(await git.revertFile(work, snap!, normalFile)).toBe(true);
      expect(readFileSync(normalFile, 'utf8')).toBe('echo v1\n');
      expect(statSync(normalFile).mode & 0o777).toBe(0o644);

      expect(await git.revertFile(work, snap!, execFile)).toBe(true);
      expect(readFileSync(execFile, 'utf8')).toBe('#!/bin/sh\necho v1\n');
      expect(statSync(execFile).mode & 0o777).toBe(0o755);

      expect(await git.revertFile(work, snap!, secretFile)).toBe(true);
      expect(readFileSync(secretFile, 'utf8')).toBe('TOKEN=1\n');
      expect(statSync(secretFile).mode & 0o777).toBe(0o600);

      // P1-2：将 work/sub 替换为指向区外目录的 symlink，revertFile 的写回与删盘均必须直接拒绝
      rmSync(join(work, 'sub'), { recursive: true, force: true });
      symlinkSync(outside, join(work, 'sub'));

      expect(await git.revertFile(work, snap!, subRestore)).toBe(false);
      expect(readFileSync(outsideRestore, 'utf8')).toBe('OUTSIDE_KEEP_WRITE\n');

      expect(await git.revertFile(work, snap!, subDelete)).toBe(false);
      expect(readFileSync(outsideDelete, 'utf8')).toBe('OUTSIDE_KEEP_DELETE\n');
    },
  );
});

describe('ShadowGit 空间治理：纯 --git-dir GC、空索引回收、大文件与媒体前置过滤', () => {
  const spaceWork = join(userData, 'space-governance');

  beforeAll(() => {
    mkdirSync(spaceWork, { recursive: true });
  });

  afterAll(() => {
    rmSync(spaceWork, { recursive: true, force: true });
  });

  it('工作区目录已物理删除时 gc 仍纯 --git-dir 成功完成；kept=0 清空僵尸 index 释放大对象且保留仓库目录', async () => {
    const root = join(spaceWork, 'deleted-root-gc');
    mkdirSync(root, { recursive: true });
    const git = new ShadowGit();
    git.limits = { maxFiles: 1000, maxBytes: 1024 ** 3, minFreeBytes: 0, maxRepoBytes: 0, maxFileBytes: 10 * 1024 * 1024, allowDriveRoot: true };

    // 写入 256KB 随机不可压缩字节，拍快照进入 index 与 pack
    const payload = randomBytes(256 * 1024);
    writeFileSync(join(root, 'data.bin'), payload);
    const snap = await git.snapshot(root);
    expect(snap).toMatch(/^[0-9a-f]{40}$/);

    // 模拟已删 worktree：物理删除 root 目录
    rmSync(root, { recursive: true, force: true });
    expect(existsSync(root)).toBe(false);

    // 1. 若 canClearEmptyIndex 返回 false（在途回合保护），kept=0 不得清空 index
    const held = await git.gc(root, [], { canClearEmptyIndex: () => false });
    expect(held).not.toBeNull();
    expect(held!.afterBytes).toBeGreaterThan(200 * 1024);

    // 2. 允许清空僵尸 index 时，kept=0 清空 index + gc --prune=now 释放大对象且不删目录（契约 501）
    const freed = await git.gc(root, [], { canClearEmptyIndex: () => true });
    expect(freed).not.toBeNull();
    expect(freed!.afterBytes).toBeLessThan(64 * 1024);
    expect(existsSync(join(userData, 'shadow-git', ShadowGit.repoNameFor(root), 'HEAD'))).toBe(true);
  });

  it('skipIfUnchanged=true 在 refs 无变化且已单包无松散对象时跳过重打；repo-too-large 压回后自动触发 onRecovered', async () => {
    const root = join(spaceWork, 'gc-unchanged-recover');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'a.txt'), 'v1\n');
    const git = new ShadowGit();
    git.limits = { maxFiles: 1000, maxBytes: 1024 ** 3, minFreeBytes: 0, maxRepoBytes: 0, maxFileBytes: 10 * 1024 * 1024, allowDriveRoot: true };
    const snap = await git.snapshot(root);
    expect(snap).toBeTruthy();

    const first = await git.gc(root, [snap!]);
    expect(first?.skippedUnchanged).toBeUndefined();

    const second = await git.gc(root, [snap!], { skipIfUnchanged: true });
    expect(second?.skippedUnchanged).toBe(true);

    // 模拟 repo-too-large 拒绝态后，放宽 maxRepoBytes 并执行 gc → 自动恢复触发 onRecovered
    const recovered: string[] = [];
    git.onRecovered = (r) => recovered.push(r);
    git.limits = { ...git.limits, maxRepoBytes: 1 };
    const refuse = Reflect.get(git, 'refuse') as (r: string, ref: { reason: string; bytes?: number }) => Promise<void>;
    await refuse.call(git, root, { reason: 'repo-too-large', bytes: 999_999 });
    expect(git.refusalReason(root)?.reason).toBe('repo-too-large');

    git.limits = { ...git.limits, maxRepoBytes: 10 * 1024 * 1024 };
    await git.gc(root, [snap!]);
    expect(git.refusalReason(root)).toBeNull();
    expect(recovered).toEqual([root]);
  });

  it('maxFileBytes 与窄媒体过滤同时覆盖 snapshot、stageForDiff 与 assessVisibleSet；已跟踪涨超原地冻结零假 D；不污染 info/exclude 与 checkIgnored', async () => {
    const root = join(spaceWork, 'max-file-bytes');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'small.ts'), 'export const x = 1;\n');
    writeFileSync(join(root, 'huge-bin'), Buffer.alloc(8192, 0x41));
    writeFileSync(join(root, 'clip.mp4'), Buffer.alloc(128, 0x42));
    writeFileSync(join(root, 'app.log'), 'line1\n');

    const git = new ShadowGit();
    // maxBytes=4096 小于 huge-bin(8192)：验证 assessVisibleSet 与快照同源跳过超限大文件，不误判 too-large 毁仓
    git.limits = { maxFiles: 100, maxBytes: 4096, minFreeBytes: 0, maxRepoBytes: 0, maxFileBytes: 4096, allowDriveRoot: true };

    const snap1 = await git.snapshot(root);
    expect(snap1).toMatch(/^[0-9a-f]{40}$/);
    expect(git.refusalReason(root)).toBeNull();

    // huge-bin 与 clip.mp4 未进入快照树
    const inTree = await git.pathsInTree(root, snap1!, ['small.ts', 'huge-bin', 'clip.mp4', 'app.log']);
    expect(inTree.ok).toBe(true);
    expect([...inTree.present].sort()).toEqual(['app.log', 'small.ts']);

    // 无路径限定 diffStatChecked（stageForDiff）同样不得把 huge-bin / clip.mp4 吸回库
    const stat1 = await git.diffStatChecked(root, snap1!);
    expect(stat1.ok).toBe(true);
    expect(stat1.changes.size).toBe(0);

    // checkIgnored 保持干净（不把 huge-bin/clip.mp4 伪造成 .gitignore 忽略，契约 737）
    const ign = await git.checkIgnored(root, ['huge-bin', 'clip.mp4']);
    expect(ign.ok).toBe(true);
    expect(ign.states.get('huge-bin')).toBe('not-ignored');
    expect(ign.states.get('clip.mp4')).toBe('not-ignored');

    // 已跟踪的 app.log 涨超 maxFileBytes：原地冻结在 index 旧版本，零假 D，不写新大 blob
    writeFileSync(join(root, 'app.log'), Buffer.alloc(8192, 0x43));
    const statGrown = await git.diffStatChecked(root, snap1!);
    expect(statGrown.ok).toBe(true);
    expect(statGrown.changes.has('app.log')).toBe(false);

    // 真删 app.log 后仍正常报告 deleted
    rmSync(join(root, 'app.log'));
    const statDel = await git.diffStatChecked(root, snap1!);
    expect(statDel.ok).toBe(true);
    expect(statDel.changes.get('app.log')?.status).toBe('deleted');

    // 预存的 huge-bin 后来缩回阈值以内，checkShadowSkipped 仍命中 skipped-paths 持久化台账（契约 738）
    writeFileSync(join(root, 'huge-bin'), 'shrunk\n');
    const skipCheck = await git.checkShadowSkipped(root, ['huge-bin', 'small.ts']);
    expect(skipCheck.ok).toBe(true);
    expect(skipCheck.skipped.has('huge-bin')).toBe(true);
    expect(skipCheck.skipped.has('small.ts')).toBe(false);
  });

  it('ensure 对已有老仓前置快扫 objects/pack 拦截 repo-too-large（保库不销毁）', async () => {
    const root = join(spaceWork, 'ensure-pack-precheck');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'a.bin'), Buffer.alloc(128 * 1024, 0x55));
    const warm = new ShadowGit();
    warm.limits = { maxFiles: 100, maxBytes: 1024 ** 3, minFreeBytes: 0, maxRepoBytes: 0, maxFileBytes: 1024 ** 2, allowDriveRoot: true };
    const snap = await warm.snapshot(root);
    expect(snap).toBeTruthy();
    await warm.gc(root, [snap!]); // 打出 .pack 文件

    const cold = new ShadowGit();
    cold.limits = { maxFiles: 100, maxBytes: 1024 ** 3, minFreeBytes: 0, maxRepoBytes: 10, maxFileBytes: 1024 ** 2, allowDriveRoot: true };
    await expect(cold.snapshot(root)).resolves.toBeNull();
    expect(cold.refusalReason(root)?.reason).toBe('repo-too-large');
    // 保库不销毁
    expect(existsSync(join(userData, 'shadow-git', ShadowGit.repoNameFor(root), 'HEAD'))).toBe(true);
  });

  it('destroyRepo 支持大写 hex、彻底重置内存状态并触发 onRecovered；删除后可无痛重建，不存在目录返回 0', async () => {
    const root = join(spaceWork, 'destroy-repo-reset');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'a.txt'), 'hello\n');
    const git = new ShadowGit();
    git.limits = { maxFiles: 100, maxBytes: 1024 ** 3, minFreeBytes: 0, maxRepoBytes: 0, maxFileBytes: 1024 ** 2, allowDriveRoot: true };
    const snap1 = await git.snapshot(root);
    expect(snap1).toMatch(/^[0-9a-f]{40}$/);

    // 注入 snapshot-failed 态后以大写 hex 调 destroyRepo
    const recovered: string[] = [];
    git.onRecovered = (r) => recovered.push(r);
    const recordAddFailure = Reflect.get(git, 'recordAddFailure') as (
      r: string,
      o: { scoped: boolean; lockBlocked: boolean; stderr: string },
    ) => void;
    recordAddFailure.call(git, root, { scoped: false, lockBlocked: true, stderr: 'locked' });
    expect(git.refusalReason(root)?.reason).toBe('snapshot-failed');
    expect(git.hadRecentDiffFailure(root)).toBe(true);

    const upperName = ShadowGit.repoNameFor(root).toUpperCase();
    const freed = await git.destroyRepo(upperName);
    expect(freed).toBeGreaterThan(0);
    expect(existsSync(join(userData, 'shadow-git', ShadowGit.repoNameFor(root)))).toBe(false);
    expect(git.refusalReason(root)).toBeNull();
    expect(git.hadRecentDiffFailure(root)).toBe(false);
    expect(recovered).toEqual([root]);

    // 再次删除已不存在的目录返回 0
    expect(await git.destroyRepo(upperName)).toBe(0);

    // 后续 snapshot 无痛重建新仓
    writeFileSync(join(root, 'b.txt'), 'rebuilt\n');
    const snap2 = await git.snapshot(root);
    expect(snap2).toMatch(/^[0-9a-f]{40}$/);
  });

  it('已跟踪媒体文件真删盘可正常出栈并报 deleted；scoped 目录路径可展开子文件；gitEnv 固定 LC_ALL=C', async () => {
    const root = join(spaceWork, 'tracked-media-and-scoped-dir');
    mkdirSync(join(root, 'sub'), { recursive: true });
    writeFileSync(join(root, 'sub', 'x.ts'), 'export const x = 1;\n');
    writeFileSync(join(root, 'legacy.mp4'), Buffer.alloc(64, 0x11));

    const git = new ShadowGit();
    git.limits = { maxFiles: 100, maxBytes: 1024 ** 3, minFreeBytes: 0, maxRepoBytes: 0, maxFileBytes: 1024 ** 2, allowDriveRoot: true };

    // 验证 gitEnv 固定 LC_ALL=C / LANGUAGE=C
    const gitEnv = (Reflect.get(git, 'gitEnv') as () => NodeJS.ProcessEnv).call(git);
    expect(gitEnv.LC_ALL).toBe('C');
    expect(gitEnv.LANGUAGE).toBe('C');

    const baseSnap = await git.snapshot(root);
    expect(baseSnap).toBeTruthy();

    // 模拟升级前老仓 index 中已跟踪的 legacy.mp4
    const gitdir = join(userData, 'shadow-git', ShadowGit.repoNameFor(root));
    execFileSync('git', ['--git-dir', gitdir, '--work-tree', root, 'add', '-f', '--', 'legacy.mp4'], { cwd: root });
    const withMedia = execFileSync('git', ['--git-dir', gitdir, 'write-tree'], { cwd: gitdir, encoding: 'utf8' }).trim();

    // 真删盘后 diffStat 必须正常报告 deleted 且从索引移除
    rmSync(join(root, 'legacy.mp4'));
    const statAfterDel = await git.diffStatChecked(root, withMedia);
    expect(statAfterDel.ok).toBe(true);
    expect(statAfterDel.changes.get('legacy.mp4')?.status).toBe('deleted');

    // scoped 传目录路径 ['sub'] 必须展开暂存目录内的新增/修改文件
    writeFileSync(join(root, 'sub', 'x.ts'), 'export const x = 2;\n');
    writeFileSync(join(root, 'sub', 'y.ts'), 'export const y = 3;\n');
    const scopedStat = await git.diffStatChecked(root, baseSnap!, ['sub']);
    expect(scopedStat.ok).toBe(true);
    expect(scopedStat.changes.get('sub/x.ts')?.status).toBe('modified');
    expect(scopedStat.changes.get('sub/y.ts')?.status).toBe('added');
  });

  it('gc 低磁盘预检跳过 kept>0 但按 64MiB 地板放行 kept=0；prune 失败保留既有 tmp_pack 与 skipped-paths', async () => {
    const root = join(spaceWork, 'gc-low-disk-and-prune-fail');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'small.txt'), 'ok\n');
    writeFileSync(join(root, 'huge.bin'), randomBytes(8192));

    const git = new ShadowGit();
    git.limits = { maxFiles: 100, maxBytes: 1024 ** 3, minFreeBytes: 512 * 1024 * 1024, maxRepoBytes: 0, maxFileBytes: 4096, allowDriveRoot: true };
    const snap = await git.snapshot(root);
    expect(snap).toBeTruthy();

    // 模拟仅剩 100MiB（< 512MiB minFreeBytes，但 > 64MiB GC_EMPTY_MIN_FREE_BYTES）
    const origFreeDiskBytes = Reflect.get(git, 'freeDiskBytes') as (fresh?: boolean) => number;
    let fakeFreeBytes = 100 * 1024 * 1024;
    Reflect.set(git, 'freeDiskBytes', () => fakeFreeBytes);
    try {
      const lowDisk = await git.gc(root, [snap!]);
      expect(lowDisk?.skippedLowDisk).toBe(true);
      // 低磁盘跳过时绝不得提前修改 refs/shadow/*（防止后续 skipIfUnchanged 误判 refsUnchanged 跳过大包）
      const gitdir = join(userData, 'shadow-git', ShadowGit.repoNameFor(root));
      const refsAfterLowDisk = execFileSync('git', ['--git-dir', gitdir, 'for-each-ref', 'refs/shadow/'], {
        cwd: gitdir,
        encoding: 'utf8',
      }).trim();
      expect(refsAfterLowDisk).toBe('');

      // 低于 64MiB 地板时，即便 kept === 0 也必须触发 skippedLowDisk
      fakeFreeBytes = 16 * 1024 * 1024;
      const emptyLowDisk = await git.gc(root, [], { canClearEmptyIndex: () => true });
      expect(emptyLowDisk?.skippedLowDisk).toBe(true);
      fakeFreeBytes = 100 * 1024 * 1024;

      // prune 失败场景：既有 tmp_pack_old、info/skipped-paths 与 info/gc-pending 必须保留，本轮新产 tmp_pack_new 必须被清除
      const packDir = join(gitdir, 'objects', 'pack');
      mkdirSync(packDir, { recursive: true });
      const oldTmp = join(packDir, 'tmp_pack_old');
      const newTmp = join(packDir, 'tmp_pack_new');
      writeFileSync(oldTmp, 'old');

      const origGit = Reflect.get(git, 'git') as (
        gd: string,
        r: string,
        args: string[],
        opts?: { timeoutMs?: number; workTree?: boolean },
      ) => Promise<GitResult>;
      Reflect.set(git, 'git', async (gd: string, r: string, args: string[], opts?: { timeoutMs?: number; workTree?: boolean }) => {
        if (args[0] === 'gc') {
          writeFileSync(newTmp, 'new');
          return { code: 1, stdout: '', stderr: 'simulated gc fail', timedOut: false };
        }
        return origGit.call(git, gd, r, args, opts);
      });
      try {
        await expect(git.gc(root, [], { canClearEmptyIndex: () => true })).rejects.toThrow(/prune failed/);
      } finally {
        Reflect.set(git, 'git', origGit);
      }
      expect(existsSync(oldTmp)).toBe(true);
      expect(existsSync(newTmp)).toBe(false);
      // gc-pending 脏标留存，防下次 skipIfUnchanged 跳过大包回收；成功后清除
      expect(existsSync(join(gitdir, 'info', 'gc-pending'))).toBe(true);
      // 契约 738：GC 失败时 info/skipped-paths 仍完好
      expect(existsSync(join(gitdir, 'info', 'skipped-paths'))).toBe(true);
      const skipRes = await git.checkShadowSkipped(root, ['huge.bin']);
      expect(skipRes.ok).toBe(true);
      expect(skipRes.skipped.has('huge.bin')).toBe(true);

      // 恢复磁盘并拍 snap2 / snap3（让 snap2 不再留在 .git/index cache-tree 中，成为真正可裁剪的中间树）
      fakeFreeBytes = 4 * 1024 * 1024 * 1024;
      writeFileSync(join(root, 'small.txt'), 'ok-v2\n');
      const snap2 = await git.snapshot(root);
      writeFileSync(join(root, 'small.txt'), 'ok-v3\n');
      const snap3 = await git.snapshot(root);
      expect(snap2).toBeTruthy();
      expect(snap3).toBeTruthy();
      expect(snap2).not.toBe(snap);
      expect(snap3).not.toBe(snap2);

      // 首次成功 GC：单包紧凑态（refs=[snap, snap2, snap3]，loose=0, packs=1）
      const compacted = await git.gc(root, [snap!, snap2!, snap3!]);
      expect(compacted?.skippedUnchanged).toBeUndefined();
      expect(existsSync(join(gitdir, 'info', 'gc-pending'))).toBe(false);
      // 验证基线：无变更时 skipIfUnchanged 确实短路返回 skippedUnchanged: true
      const alreadyCompact = await git.gc(root, [snap!, snap2!, snap3!], { skipIfUnchanged: true });
      expect(alreadyCompact?.skippedUnchanged).toBe(true);

      // 再次缩减保活集至 [snap, snap3] 且让 git gc 失败：此时 update-ref 已同步 refs 且落盘 gc-pending，单包仍处于 isAlreadyCompact=true
      Reflect.set(git, 'git', async (gd: string, r: string, args: string[], opts?: { timeoutMs?: number; workTree?: boolean }) => {
        if (args[0] === 'gc') {
          return { code: 1, stdout: '', stderr: 'simulated gc fail 2', timedOut: false };
        }
        return origGit.call(git, gd, r, args, opts);
      });
      try {
        await expect(git.gc(root, [snap!, snap3!])).rejects.toThrow(/prune failed/);
      } finally {
        Reflect.set(git, 'git', origGit);
      }
      expect(existsSync(join(gitdir, 'info', 'gc-pending'))).toBe(true);

      // 此时 refsUnchanged===true 且 isAlreadyCompact===true，唯一能阻断 skipIfUnchanged 的就是 gc-pending！
      const recovered = await git.gc(root, [snap!, snap3!], { skipIfUnchanged: true });
      expect(recovered?.skippedUnchanged).toBeUndefined();
      expect(existsSync(join(gitdir, 'info', 'gc-pending'))).toBe(false);
      expect(await git.hasSnapshot(root, snap2!)).toBe(false);
    } finally {
      Reflect.set(git, 'freeDiskBytes', origFreeDiskBytes);
    }
  });

  it('clearSnapshotFailure 按规范化物理键清理全部别名并对称发出 onRecovered', () => {
    const aliasDir = join(userData, 'alias-recovery');
    mkdirSync(aliasDir, { recursive: true });
    const alias = `${aliasDir}${process.platform === 'win32' ? '\\' : '/'}`;
    const git = new ShadowGit();
    const recovered: string[] = [];
    git.onRecovered = (r) => recovered.push(r);

    const recordAddFailure = Reflect.get(git, 'recordAddFailure') as (
      r: string,
      o: { scoped: boolean; lockBlocked: boolean; stderr: string },
    ) => void;
    const clearSnapshotFailure = Reflect.get(git, 'clearSnapshotFailure') as (r: string) => void;

    recordAddFailure.call(git, aliasDir, { scoped: false, lockBlocked: true, stderr: 'locked' });
    expect(git.refusalReason(aliasDir)?.reason).toBe('snapshot-failed');
    expect(git.refusalReason(alias)?.reason).toBe('snapshot-failed');
    expect(git.hadRecentDiffFailure(aliasDir)).toBe(true);

    clearSnapshotFailure.call(git, alias);
    expect(git.refusalReason(aliasDir)).toBeNull();
    expect(git.refusalReason(alias)).toBeNull();
    expect(git.hadRecentDiffFailure(aliasDir)).toBe(false);
    expect(new Set(recovered)).toEqual(new Set([aliasDir, alias]));
  });

  it('ChangeTracker.gcShadow 透传 skipIfBusy（原子 tryRunIfIdle）与 signal（锁等待取消）至 ShadowGit.gc', async () => {
    const gcRoot = join(userData, 'gc-control-forward');
    mkdirSync(gcRoot, { recursive: true });
    writeFileSync(join(gcRoot, 'file.txt'), 'hello\n');
    const tracker = new ChangeTracker();
    const shadow = Reflect.get(tracker, 'shadow') as ShadowGit;
    shadow.limits = { maxFiles: 100, maxBytes: 1024 ** 3, minFreeBytes: 0, maxRepoBytes: 0, maxFileBytes: 1024 ** 2, allowDriveRoot: true };
    const snap = await shadow.snapshot(gcRoot);
    expect(snap).toBeTruthy();

    const repoKey = ShadowGit.repoNameFor(gcRoot);
    const lockRepo = Reflect.get(shadow, 'lockRepo') as <T>(key: string, fn: () => Promise<T>) => Promise<T>;
    let releaseLock!: () => void;
    let lockEntered!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      lockEntered = resolve;
    });
    const hold = lockRepo.call(shadow, repoKey, async () => {
      lockEntered();
      await new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
    });
    await lockHeld;

    // 1. skipIfBusy 持锁期间原子返回 { skippedBusy: true }，绝不等锁
    const busyRes = await tracker.gcShadow(gcRoot, [], undefined, { skipIfBusy: true });
    expect(busyRes).toEqual({ beforeBytes: 0, afterBytes: 0, skippedBusy: true });

    // 2. signal 锁等待期间中止：立即拒绝，不阻塞至锁释放，也不运行 gc
    const ac = new AbortController();
    const waitGc = tracker.gcShadow(gcRoot, [], undefined, { signal: ac.signal });
    ac.abort(new DOMException('gc-lock-wait-abort', 'AbortError'));
    await expect(waitGc).rejects.toThrow(/gc-lock-wait-abort/);

    releaseLock();
    await hold;
    expect(shadow.isRepoLocked(repoKey)).toBe(false);
  });

  it('snapshot 尾沿单飞合并：1 个在飞 + 3 个并发后续调用合并为至多 2 次执行，且尾沿调用必捕获最新改动', async () => {
    const root = join(userData, 'snap-coalesce');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'a.txt'), 'v1\n', 'utf8');
    const git = new ShadowGit();
    try {
      const first = await git.snapshot(root);
      expect(first).toBeTruthy();

      let execCount = 0;
      let releaseFirst!: () => void;
      let firstEntered!: () => void;
      const entered = new Promise<void>((r) => { firstEntered = r; });
      const origExec = Reflect.get(git, 'executeSnapshot') as (r: string) => Promise<string | null>;
      Reflect.set(git, 'executeSnapshot', async (r: string) => {
        execCount += 1;
        if (execCount === 1) {
          firstEntered();
          await new Promise<void>((res) => { releaseFirst = res; });
        }
        return origExec.call(git, r);
      });

      try {
        const p1 = git.snapshot(root);
        await entered;
        writeFileSync(join(root, 'a.txt'), 'v2\n', 'utf8');
        const p2 = git.snapshot(root);
        const p3 = git.snapshot(root);
        const p4 = git.snapshot(root);
        releaseFirst();
        const [h1, h2, h3, h4] = await Promise.all([p1, p2, p3, p4]);
        expect(execCount).toBe(2);
        expect(h2).toBeTruthy();
        expect(h2).toBe(h3);
        expect(h3).toBe(h4);
        expect(h1).toBeTruthy();
        expect(await git.show(root, h2!, join(root, 'a.txt'))).toBe('v2\n');
      } finally {
        Reflect.set(git, 'executeSnapshot', origExec);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
