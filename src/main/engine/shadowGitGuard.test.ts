import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, parse } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const userData = vi.hoisted(() => {
  const sep = process.platform === 'win32' ? '\\' : '/';
  const raw = process.env.TEMP || process.env.TMP || process.cwd();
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
    expect(isDriveRoot(parse(process.cwd()).root)).toBe(true);
    if (process.platform === 'win32') {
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

  it('盘根 cwd 直接拒用（不经规模扫描）', async () => {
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
});
