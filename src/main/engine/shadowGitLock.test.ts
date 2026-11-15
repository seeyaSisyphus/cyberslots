import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ userData: '' }));

vi.mock('electron', () => ({
  app: { getPath: () => state.userData },
}));

import { ShadowGit } from './shadowGit';
import {
  prepareShadowIndexLock,
  recoverFailedShadowIndexLock,
  STALE_INDEX_LOCK_MS,
} from './shadowGitLock';

const LOOSE = { maxFiles: 1_000, maxBytes: 1024 ** 3, minFreeBytes: 0, maxRepoBytes: 0, allowDriveRoot: true };

function mkRoot(name: string, files: Record<string, string>): string {
  const root = join(state.userData, name);
  mkdirSync(root, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    writeFileSync(join(root, rel), content);
  }
  return root;
}

describe('shadowGitLock + ShadowGit index.lock 自愈与持续失败判拒', () => {
  beforeAll(() => {
    state.userData = mkdtempSync(join(tmpdir(), 'cs-shadow-lock-'));
  });

  afterAll(() => {
    rmSync(state.userData, { recursive: true, force: true });
  });

  it('prepareShadowIndexLock 仅清理超过 STALE_INDEX_LOCK_MS 的陈旧锁，保留活跃新锁', () => {
    const dir = join(state.userData, 'prep-unit');
    mkdirSync(dir, { recursive: true });
    expect(prepareShadowIndexLock(dir, '/r').hadLock).toBe(false);

    const lockPath = join(dir, 'index.lock');
    writeFileSync(lockPath, '');
    const now = Date.now();
    // 新锁（未超阈值）绝不能误删，防撞坏在途 git 进程。
    const fresh = prepareShadowIndexLock(dir, '/r', STALE_INDEX_LOCK_MS, now);
    expect(fresh).toMatchObject({ hadLock: true, removedStale: false, blocked: false });
    expect(existsSync(lockPath)).toBe(true);

    // 超过 STALE_INDEX_LOCK_MS 的陈旧锁必须自动摘除并放行。
    const staleDate = new Date(now - STALE_INDEX_LOCK_MS - 1_000);
    utimesSync(lockPath, staleDate, staleDate);
    const stale = prepareShadowIndexLock(dir, '/r', STALE_INDEX_LOCK_MS, now);
    expect(stale).toMatchObject({ hadLock: false, removedStale: true, blocked: false });
    expect(existsSync(lockPath)).toBe(false);
  });

  it('recoverFailedShadowIndexLock 区分「本进程孤儿锁」与「外部活跃新锁」', () => {
    const dir = join(state.userData, 'rec-unit');
    mkdirSync(dir, { recursive: true });
    const lockPath = join(dir, 'index.lock');
    writeFileSync(lockPath, '');

    // hadLockBefore=true 且未过期 → 外部进程正持有，不删且标记 blocked。
    const external = recoverFailedShadowIndexLock(dir, '/r', true, STALE_INDEX_LOCK_MS, Date.now());
    expect(external).toEqual({ retryable: false, blocked: true });
    expect(existsSync(lockPath)).toBe(true);

    // hadLockBefore=false → 确认是本串行链子进程崩溃遗留，立刻清理并允许重试。
    const orphan = recoverFailedShadowIndexLock(dir, '/r', false, STALE_INDEX_LOCK_MS, Date.now());
    expect(orphan).toEqual({ retryable: true, blocked: false });
    expect(existsSync(lockPath)).toBe(false);
  });

  it('★ 真实 ShadowGit：陈旧 index.lock 在 snapshot 与 diffStatChecked 时自动自愈恢复', async () => {
    const root = mkRoot('stale-heals', { 'a.txt': 'v1\n' });
    const shadow = new ShadowGit();
    shadow.limits = { ...LOOSE };

    const h1 = await shadow.snapshot(root);
    expect(h1).toMatch(/^[0-9a-f]{40}$/);

    const gitdir = join(state.userData, 'shadow-git', ShadowGit.repoNameFor(root));
    const lockPath = join(gitdir, 'index.lock');
    writeFileSync(lockPath, '');
    const past = new Date(Date.now() - STALE_INDEX_LOCK_MS - 5_000);
    utimesSync(lockPath, past, past);

    writeFileSync(join(root, 'a.txt'), 'v2\n');
    const h2 = await shadow.snapshot(root);
    expect(h2).toMatch(/^[0-9a-f]{40}$/);
    expect(h2).not.toBe(h1);
    expect(existsSync(lockPath)).toBe(false);
    expect(shadow.refusalReason(root)).toBeNull();

    // stageForDiff 路径同样具备陈旧锁自愈能力。
    writeFileSync(lockPath, '');
    utimesSync(lockPath, past, past);
    writeFileSync(join(root, 'a.txt'), 'v3\n');
    const stat = await shadow.diffStatChecked(root, h1!);
    expect(stat.ok).toBe(true);
    expect(stat.changes.has('a.txt')).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
  });

  it('★ 真实 ShadowGit：未过期外部 index.lock 触发 snapshot-failed 判拒，解锁后自动恢复并回调 onRecovered', async () => {
    const root = mkRoot('fresh-lock-refuses', { 'a.txt': 'v1\n' });
    const shadow = new ShadowGit();
    shadow.limits = { ...LOOSE };
    const refused: string[] = [];
    let recovered = 0;
    shadow.onRefused = (_r, r) => refused.push(r.reason);
    shadow.onRecovered = () => {
      recovered += 1;
    };

    const h1 = await shadow.snapshot(root);
    expect(h1).toMatch(/^[0-9a-f]{40}$/);

    const gitdir = join(state.userData, 'shadow-git', ShadowGit.repoNameFor(root));
    const lockPath = join(gitdir, 'index.lock');
    writeFileSync(lockPath, '');

    writeFileSync(join(root, 'a.txt'), 'v2\n');
    await expect(shadow.snapshot(root)).resolves.toBeNull();
    expect(existsSync(lockPath)).toBe(true);
    expect(shadow.refusalReason(root)).toEqual({ reason: 'snapshot-failed' });
    expect(refused).toEqual(['snapshot-failed']);

    const failedDiff = await shadow.diffStatChecked(root, h1!);
    expect(failedDiff.ok).toBe(false);
    expect(shadow.hadRecentDiffFailure(root)).toBe(true);

    // 锁解除后下一次快照立即自愈并广播恢复。
    rmSync(lockPath, { force: true });
    const h2 = await shadow.snapshot(root);
    expect(h2).toMatch(/^[0-9a-f]{40}$/);
    expect(shadow.refusalReason(root)).toBeNull();
    expect(shadow.hadRecentDiffFailure(root)).toBe(false);
    expect(recovered).toBe(1);
  });

  it('非锁原因连续 add 失败两次触发 snapshot-failed，非法作用域 pathspec 不误触发工作区判拒', async () => {
    const root = mkRoot('corrupt-index', { 'a.txt': 'v1\n' });
    const shadow = new ShadowGit();
    shadow.limits = { ...LOOSE };
    const reasons: string[] = [];
    let recovered = 0;
    shadow.onRefused = (_r, r) => reasons.push(r.reason);
    shadow.onRecovered = () => {
      recovered += 1;
    };

    const h1 = await shadow.snapshot(root);
    expect(h1).toMatch(/^[0-9a-f]{40}$/);

    // 坏 pathspec 仅拒绝本次 scoped diff，不污名化整个工作区。
    const badScope = await shadow.diffStatChecked(root, h1!, ['../outside.txt']);
    expect(badScope.ok).toBe(false);
    expect(shadow.refusalReason(root)).toBeNull();
    expect(shadow.hadRecentDiffFailure(root)).toBe(false);

    // 索引文件损坏：第 1 次失败不惊扰 UI，连续第 2 次明确判拒 snapshot-failed。
    const gitdir = join(state.userData, 'shadow-git', ShadowGit.repoNameFor(root));
    writeFileSync(join(gitdir, 'index'), 'not-a-valid-git-index');
    await expect(shadow.snapshot(root)).resolves.toBeNull();
    expect(shadow.refusalReason(root)).toBeNull();
    await expect(shadow.snapshot(root)).resolves.toBeNull();
    expect(shadow.refusalReason(root)).toEqual({ reason: 'snapshot-failed' });
    expect(reasons).toEqual(['snapshot-failed']);

    // 清理损坏索引后重建恢复。
    rmSync(join(gitdir, 'index'), { force: true });
    await expect(shadow.snapshot(root)).resolves.toMatch(/^[0-9a-f]{40}$/);
    expect(shadow.refusalReason(root)).toBeNull();
    expect(recovered).toBe(1);
  });
});
