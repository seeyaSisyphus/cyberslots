import { execFileSync } from 'node:child_process';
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
