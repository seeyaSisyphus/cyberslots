/**
 * fsBrowse 单测 —— 中性文件目录浏览器的行为验证。
 *
 * 测试要点：
 *   • Windows 盘符枚举正确性
 *   • 子目录扫描截断（SCAN_CAP = 1000）
 *   • symlink/junction 处理
 *   • 错误码映射正确性
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import * as path from 'node:path';

import { describe, expect, it } from 'vitest';
import { __resetStalledVolumeCacheForTest, browseDirectory, FsBrowseError, listDirs, listRoots, listStart } from './browse';

describe('fsBrowse', () => {
  it('listRoots: POSIX 系统返回根目录（macOS 额外包含 /Volumes 外接卷）', async () => {
    if (process.platform === 'darwin') {
      const result = await listRoots();
      expect(result).toHaveProperty('path', '');
      expect(result.dirs.length).toBeGreaterThanOrEqual(1);
      expect(result.dirs[0]).toMatchObject({ name: '/', path: '/' });
    } else if (process.platform !== 'win32') {
      const result = await listRoots();
      expect(result).toHaveProperty('path', '');
      expect(result.dirs).toHaveLength(1);
      expect(result.dirs[0]).toMatchObject({ name: '/', path: '/' });
    } else {
      // Windows: 至少有一个盘符可达（通常是 C:）
      const result = await listRoots();
      expect(result.dirs.length).toBeGreaterThan(0);
    }
  });

  it('listRoots: Windows 应包含可达盘符', async () => {
    if (process.platform === 'win32') {
      const result = await listRoots();
      const diskPaths = result.dirs.map(d => d.path);
      
      // 验证所有路径都是合法盘符格式
      for (const p of diskPaths) {
        expect(p).toMatch(/^[A-Z]:\\$/i);
      }
    }
  });

  it('listDirs: 有效路径返回子目录列表', async () => {
    // 测试当前脚本所在目录
    const testDir = import.meta.dirname || process.cwd();
    const result = await listDirs(testDir);
    
    expect(result.error).toBeUndefined();
    expect(result.dirs).toBeDefined();
    expect(result.path).toBe(testDir);
  });

  it('listDirs: 无效路径返回 dir_not_found', async () => {
    const result = await listDirs('/nonexistent/path/that/should/not/exist');
    expect(result.error?.code).toBe('dir_not_found');
  });

  it('listDirs: null 字符在路径中返回 invalid_params', async () => {
    const result = await listDirs('/test\0/path');
    expect(result.error?.code).toBe('invalid_params');
  });

  it('listDirs: 目录过大应设置 truncated 标记', async () => {
    // 测试根目录（通常条目很多）
    const testDir = '/';
    const result = await listDirs(testDir);
    
    // 注意：实际 truncate 取决于目录大小，这里只验证数据结构正确性
    expect(result).toHaveProperty('truncated');
    expect(typeof result.truncated).toBe('boolean');
  });

  it('listDirs: symlink 跟随判断目录类型', async (ctx) => {
    const fs = await import('node:fs/promises');
    // 独立临时目录：不依赖测试文件所在路径（重构搬目录后 `import.meta.dirname/src`
    // 不存在会让整段被 catch 吞掉，再在 catch 里调 it.skip 直接炸 Vitest 4）。
    const dir = mkdtempSync(path.join(tmpdir(), 'browse-symlink-'));
    const target = path.join(dir, 'real');
    const link = path.join(dir, 'link');
    try {
      mkdirSync(target);
      try {
        await fs.symlink(target, link);
      } catch {
        ctx.skip();
        return;
      }
      const result = await listDirs(link);
      expect(result.error).toBeUndefined();
      expect(result.path).toBe(link);
      expect(result.dirs).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('browseDirectory 大小写不敏感自然排序、忽略文件，并在根目录省略 parent', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'browse-sort-'));
    try {
      mkdirSync(path.join(dir, 'z-dir'));
      mkdirSync(path.join(dir, 'A-dir'));
      writeFileSync(path.join(dir, 'note.txt'), 'x');
      const out = await browseDirectory(dir, 'home');
      expect(out.dirs.map((d) => d.name)).toEqual(['A-dir', 'z-dir']);
      expect(out.truncated).toBeUndefined();
      expect(out.parent).toBe(path.dirname(dir));

      if (process.platform !== 'win32') {
        const rootOut = await browseDirectory('/', 'home');
        expect(rootOut.parent).toBeUndefined();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('browseDirectory 不存在目录与文件路径均抛 FsBrowseError(dir_not_found)', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'browse-err-'));
    try {
      const f = path.join(dir, 'plain.txt');
      writeFileSync(f, 'x');
      await expect(browseDirectory(path.join(dir, 'missing'), 'home')).rejects.toMatchObject({
        name: 'FsBrowseError',
        code: 'dir_not_found',
      } satisfies Partial<FsBrowseError>);
      await expect(browseDirectory(f, 'home')).rejects.toMatchObject({
        name: 'FsBrowseError',
        code: 'dir_not_found',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('listStart 区分 home 与 roots，browseDirectory(undefined) 按设置落起点', async () => {
    const homeOut = await listStart('home');
    expect(homeOut.path).toBe(path.normalize(homedir()));
    const rootsOut = await listStart('roots');
    expect(rootsOut.path).toBe('');
    expect(rootsOut.parent).toBeUndefined();
    const viaBrowse = await browseDirectory(undefined, 'roots');
    expect(viaBrowse.path).toBe('');
  });

  it('listRoots (darwin): 并发受限、不占用 fsp.stat 线程池，超时挂载进入冷却且跳过 / 根卷', async () => {
    const origPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    __resetStalledVolumeCacheForTest();
    let nowMs = 1_000_000;
    let inFlight = 0;
    let maxInFlight = 0;
    const probedPaths: string[] = [];

    const deps = {
      now: () => nowMs,
      readdirVolumes: async () => [
        { name: '.DS_Store', isSymbolicLink: () => false },
        { name: 'Macintosh HD', isSymbolicLink: () => true },
        { name: 'StalledSMB', isSymbolicLink: () => false },
        { name: 'FastSSD', isSymbolicLink: () => false },
        { name: 'BackupUSB', isSymbolicLink: () => false },
      ],
      readlink: async (p: string) => (p === '/Volumes/Macintosh HD' ? '/' : p),
      statVolume: async (p: string) => {
        probedPaths.push(p);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          if (p === '/Volumes/StalledSMB') {
            return await new Promise<never>(() => {});
          }
          await new Promise((r) => setTimeout(r, 15));
          return { isDirectory: true, mtimeMs: p === '/Volumes/FastSSD' ? 1235 : 5000 };
        } finally {
          inFlight -= 1;
        }
      },
    };

    try {
      const result = await listRoots(deps);
      expect(result.dirs).toEqual([
        { name: '/', path: '/' },
        { name: 'BackupUSB', path: '/Volumes/BackupUSB', mtime: 5000 },
        { name: 'FastSSD', path: '/Volumes/FastSSD', mtime: 1235 },
      ]);
      // 根卷符号链接与隐藏项绝不触发 statVolume；并发上限严格不超过 2
      expect(probedPaths).not.toContain('/Volumes/Macintosh HD');
      expect(maxInFlight).toBeLessThanOrEqual(2);

      // 冷却期内二次调用不得再探已超时的 StalledSMB，冷却期过后可重探
      probedPaths.length = 0;
      await listRoots({
        ...deps,
        statVolume: async (p) => {
          probedPaths.push(p);
          return { isDirectory: true, mtimeMs: 9000 };
        },
      });
      expect(probedPaths).not.toContain('/Volumes/StalledSMB');
      expect(probedPaths).toEqual(['/Volumes/FastSSD', '/Volumes/BackupUSB']);

      nowMs += 31_000;
      probedPaths.length = 0;
      await listRoots({
        ...deps,
        statVolume: async (p) => {
          probedPaths.push(p);
          return { isDirectory: true, mtimeMs: 9000 };
        },
      });
      expect(probedPaths).toContain('/Volumes/StalledSMB');
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true });
      __resetStalledVolumeCacheForTest();
    }
  });
});
