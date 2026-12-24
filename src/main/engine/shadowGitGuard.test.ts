import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, parse } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const userData = vi.hoisted(() => {
  const sep = process.platform === 'win32' ? '\\' : '/';
  const raw = process.env.TEMP || process.env.TMP || (process.platform === 'win32' ? process.cwd() : '/tmp');
  const base = /^([A-Za-z]:[\\/]|\\|\/)/.test(raw) ? raw : `${process.cwd()}${sep}${raw}`;
  return `${base}${sep}cs-shadow-guard-${process.pid}-${Date.now()}`;
});

vi.mock('electron', () => ({
  app: { getPath: () => userData },
}));

import { isDriveRoot, ShadowGit } from './shadowGit';

/** 宽松阈值（只保留被测闸口，其余关闭）。 */
const loose = { maxFiles: 1_000, maxBytes: 1024 ** 3, minFreeBytes: 0, maxRepoBytes: 0, allowDriveRoot: true };

function mkRoot(name: string, files: Record<string, string>): string {
  const root = join(userData, name);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(parse(abs).dir, { recursive: true });
    writeFileSync(abs, content);
  }
  mkdirSync(root, { recursive: true });
  return root;
}

describe('isDriveRoot', () => {
  it('盘符根 / UNC 根 / 相对路径各态', () => {
    expect(isDriveRoot('')).toBe(false);
    expect(isDriveRoot(join('some', 'dir'))).toBe(false);
    if (process.platform === 'win32') {
      // POSIX 的 parse(cwd).root === '/'，按 isDriveRoot 现有语义 strip 后为空，
      // 不视为「盘符根」；该断言只在 Windows 有意义。
      expect(isDriveRoot(parse(process.cwd()).root)).toBe(true);
      expect(isDriveRoot('E:\\')).toBe(true);
      expect(isDriveRoot('e:\\')).toBe(true);
      expect(isDriveRoot('E:/')).toBe(true);
      expect(isDriveRoot('E:\\foo')).toBe(false);
      expect(isDriveRoot('\\\\server\\share\\')).toBe(true);
      expect(isDriveRoot('\\\\server\\share\\dir')).toBe(false);
    }
  });
});

describe('ShadowGit 容量闸门', () => {
  beforeAll(() => {
    mkdirSync(userData, { recursive: true });
  });

  afterAll(() => {
    rmSync(userData, { recursive: true, force: true });
  });

  it('文件数超阈值 → 拒用并回调，重复调用重复回调（公告去重交给上层）', async () => {
    const root = mkRoot('too-many-files', { 'a.txt': '1', 'b.txt': '2', 'c.txt': '3', 'd.txt': '4', 'e.txt': '5' });
    const shadow = new ShadowGit();
    shadow.limits = { ...loose, maxFiles: 3 };
    let calls = 0;
    shadow.onRefused = () => calls++;
    await expect(shadow.snapshot(root)).resolves.toBeNull();
    const refusal = shadow.refusalReason(root);
    expect(refusal?.reason).toBe('too-large');
    expect(refusal?.files).toBeGreaterThan(3);
    // 拒绝态命中缓存后每次 ensure 仍触发回调（SessionManager 按 root 去重公告）。
    await expect(shadow.snapshot(root)).resolves.toBeNull();
    expect(calls).toBe(2);
  });

  it('字节数超阈值 → 拒用', async () => {
    const root = mkRoot('too-many-bytes', { 'big.txt': 'x'.repeat(256) });
    const shadow = new ShadowGit();
    shadow.limits = { ...loose, maxBytes: 10 };
    await expect(shadow.snapshot(root)).resolves.toBeNull();
    expect(shadow.refusalReason(root)?.reason).toBe('too-large');
  });

  it('未超限 root 正常快照', async () => {
    const root = mkRoot('normal-project', { 'src.ts': 'export {}\n', 'README.md': '# x\n' });
    const shadow = new ShadowGit();
    shadow.limits = { ...loose };
    await expect(shadow.snapshot(root)).resolves.toMatch(/^[0-9a-f]{40}$/);
    expect(shadow.refusalReason(root)).toBeNull();
  });

  it('判拒时销毁磁盘上遗留的影子仓库释放空间', async () => {
    const root = mkRoot('leftover-repo', { 'a.txt': '1', 'b.txt': '2' });
    const gitdir = join(userData, 'shadow-git', ShadowGit.repoNameFor(root));
    const warm = new ShadowGit();
    warm.limits = { ...loose };
    await expect(warm.snapshot(root)).resolves.toMatch(/^[0-9a-f]{40}$/);
    expect(existsSync(gitdir)).toBe(true);

    const strict = new ShadowGit();
    strict.limits = { ...loose, maxFiles: 1 };
    await expect(strict.snapshot(root)).resolves.toBeNull();
    expect(strict.refusalReason(root)?.reason).toBe('too-large');
    expect(existsSync(gitdir)).toBe(false);
  });

  // POSIX 的 parse(cwd).root === '/'，isDriveRoot 现有语义不把它当盘符根；
  // 该用例验证的是 Windows 盘符根闸门。
  it.skipIf(process.platform !== 'win32')('盘根 cwd 直接拒用（不经规模扫描）', async () => {
    const shadow = new ShadowGit();
    shadow.limits = { ...loose, allowDriveRoot: false };
    const driveRoot = parse(process.cwd()).root;
    await expect(shadow.snapshot(driveRoot)).resolves.toBeNull();
    expect(shadow.refusalReason(driveRoot)?.reason).toBe('drive-root');
  });

  it('allowDriveRoot 放开盘根（跳过盘根闸，其余闸口仍在）', async () => {
    const shadow = new ShadowGit();
    // maxFiles: 0 让规模扫描必拒 → 验证盘根闸确实被 allowDriveRoot 跳过、走到扫描闸。
    shadow.limits = { ...loose, allowDriveRoot: true, maxFiles: 0 };
    const driveRoot = parse(process.cwd()).root;
    await expect(shadow.snapshot(driveRoot)).resolves.toBeNull();
    expect(shadow.refusalReason(driveRoot)?.reason).toBe('too-large');
  });

  it('磁盘空闲地板：低于 minFreeBytes 跳过快照但不判拒', async () => {
    const root = mkRoot('low-disk', { 'a.txt': '1' });
    const shadow = new ShadowGit();
    shadow.limits = { ...loose, minFreeBytes: Number.MAX_SAFE_INTEGER };
    await expect(shadow.snapshot(root)).resolves.toBeNull();
    expect(shadow.refusalReason(root)).toBeNull();
    // 地板解除后同一 root 恢复可用（无拒绝态残留）。
    shadow.limits = { ...loose };
    await expect(shadow.snapshot(root)).resolves.toMatch(/^[0-9a-f]{40}$/);
  });

  it('.git 与 exclude 目录不下钻（不计入规模）', async () => {
    const root = mkRoot('skip-dirs', {
      'a.txt': '1',
      'b.txt': '2',
      '.git/x1': 'g',
      '.git/x2': 'g',
      'node_modules/x1': 'n',
      'node_modules/x2': 'n',
    });
    const shadow = new ShadowGit();
    // 可见文件只有 2 个；若下钻 .git/node_modules 会数到 6 个被拒。
    shadow.limits = { ...loose, maxFiles: 3 };
    await expect(shadow.snapshot(root)).resolves.toMatch(/^[0-9a-f]{40}$/);
    expect(shadow.refusalReason(root)).toBeNull();
  });

  // ---- 2026-09-29 事故锚点：扫描超时曾被当成「真超限」而销毁整仓 ----
  //
  // 事故链：assessRoot 30s 超时 → 返回 reason='too-large' → refuse() 的
  // `reason !== 'repo-too-large'` 分支 destroy() 整仓 → 527 份变更台账里
  // 504 份 baselineHash 悬空 → diffStat 恒 `fatal: bad object` → 赛马审计
  // 摘要恒为「（无文件改动）」→ 审计对空摘要判 FAIL、修复回环空转。

  it('★ 扫描超时不得销毁影子仓库（超时 ≠ 超限）', async () => {
    const root = mkRoot('scan-timeout-keeps-repo', { 'a.txt': '1', 'b.txt': '2' });
    const gitdir = join(userData, 'shadow-git', ShadowGit.repoNameFor(root));
    const warm = new ShadowGit();
    warm.limits = { ...loose };
    await expect(warm.snapshot(root)).resolves.toMatch(/^[0-9a-f]{40}$/);
    expect(existsSync(gitdir)).toBe(true);

    // 直接调 refuse 模拟「扫描超时」判拒（不经真实 30s 扫描）。
    const shadow = new ShadowGit();
    const refuse = Reflect.get(shadow, 'refuse') as (
      root: string,
      refusal: { reason: string; files?: number; bytes?: number },
    ) => Promise<void>;
    const refusals = Reflect.get(shadow, 'refusals') as Map<string, { reason: string }>;
    await refuse.call(shadow, root, { reason: 'scan-timeout', files: 5, bytes: 10 });
    // 仓库必须还在 —— 这是本锚点的全部意义（旧实现这里被 rmSync 掉）。
    expect(existsSync(gitdir)).toBe(true);
    // 且拒绝原因如实是 scan-timeout（不是 too-large）。
    expect(refusals.get(root)?.reason).toBe('scan-timeout');
  });

  it('★ 真超限仍然销毁仓库（清场语义不能被上面的锚点改掉）', async () => {
    const root = mkRoot('real-over-limit-destroys', { 'a.txt': '1', 'b.txt': '2' });
    const gitdir = join(userData, 'shadow-git', ShadowGit.repoNameFor(root));
    const warm = new ShadowGit();
    warm.limits = { ...loose };
    await expect(warm.snapshot(root)).resolves.toMatch(/^[0-9a-f]{40}$/);
    expect(existsSync(gitdir)).toBe(true);

    const strict = new ShadowGit();
    strict.limits = { ...loose, maxFiles: 1 };
    await expect(strict.snapshot(root)).resolves.toBeNull();
    expect(strict.refusalReason(root)?.reason).toBe('too-large');
    expect(existsSync(gitdir)).toBe(false);
  });

  it('★ scan-timeout 不落盘破坏且冷却后自动重试（瞬时判据不得永久停用）', async () => {
    const root = mkRoot('scan-timeout-retries', { 'a.txt': '1' });
    const shadow = new ShadowGit();
    shadow.limits = { ...loose };
    // 先建库，确保重扫时仓库可用。
    await expect(shadow.snapshot(root)).resolves.toMatch(/^[0-9a-f]{40}$/);

    const refuse = Reflect.get(shadow, 'refuse') as (
      root: string,
      refusal: { reason: string; files?: number; bytes?: number },
    ) => Promise<void>;
    const scanTimeoutAt = Reflect.get(shadow, 'scanTimeoutAt') as Map<string, number>;
    await refuse.call(shadow, root, { reason: 'scan-timeout', files: 1, bytes: 1 });
    expect(shadow.refusalReason(root)?.reason).toBe('scan-timeout');
    // 冷却期内仍然拒（不反复重扫打转）。
    await expect(shadow.snapshot(root)).resolves.toBeNull();

    // 把判拒时刻拨到冷却之前 → 下一次 ensure 应摘掉拒绝态并重扫成功。
    scanTimeoutAt.set(root, Date.now() - 10 * 60_000);
    await expect(shadow.snapshot(root)).resolves.toMatch(/^[0-9a-f]{40}$/);
    expect(shadow.refusalReason(root)).toBeNull();
  });

  it('★ lockRepo 委托 KeyedMutex：持锁期间 isRepoLocked 为真（大小写无关），resolve/reject 后立即回收', async () => {
    const root = mkRoot('lock-repo-cleanup', { 'a.txt': '1' });
    const repoKey = ShadowGit.repoNameFor(root);
    const shadow = new ShadowGit();
    const lockRepo = Reflect.get(shadow, 'lockRepo') as <T>(key: string, fn: () => Promise<T>) => Promise<T>;

    expect(shadow.isRepoLocked(repoKey)).toBe(false);
    let lockedInside = false;
    await lockRepo.call(shadow, repoKey, async () => {
      lockedInside = shadow.isRepoLocked(repoKey.toUpperCase());
    });
    expect(lockedInside).toBe(true);
    expect(shadow.isRepoLocked(repoKey)).toBe(false);

    await expect(
      lockRepo.call(shadow, repoKey, async () => {
        expect(shadow.isRepoLocked(repoKey)).toBe(true);
        throw new Error('lock boom');
      }),
    ).rejects.toThrow('lock boom');
    expect(shadow.isRepoLocked(repoKey)).toBe(false);
  });

  it('★ too-large 判拒跨路径别名（尾斜杠/规范化等价）复用缓存，不再重复建库重扫', async () => {
    const root = mkRoot('too-large-alias', { 'a.txt': '1', 'b.txt': '2', 'c.txt': '3' });
    const alias = `${root}${process.platform === 'win32' ? '\\' : '/'}`;
    const shadow = new ShadowGit();
    shadow.limits = { ...loose, maxFiles: 1 };
    const assessRoot = Reflect.get(shadow, 'assessRoot') as (root: string, gitdir: string) => Promise<unknown>;
    const assessSpy = vi.fn(assessRoot.bind(shadow));
    Reflect.set(shadow, 'assessRoot', assessSpy);

    await expect(shadow.snapshot(root)).resolves.toBeNull();
    expect(shadow.refusalReason(root)?.reason).toBe('too-large');
    expect(shadow.refusalReason(alias)?.reason).toBe('too-large');
    expect(assessSpy).toHaveBeenCalledTimes(1);

    await expect(shadow.snapshot(alias)).resolves.toBeNull();
    expect(assessSpy).toHaveBeenCalledTimes(1);
    expect(existsSync(join(userData, 'shadow-git', ShadowGit.repoNameFor(alias)))).toBe(false);
  });
});
