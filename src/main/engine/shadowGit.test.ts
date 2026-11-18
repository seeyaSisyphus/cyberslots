import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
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
});
