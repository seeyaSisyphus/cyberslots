/**
 * fsBrowse 单测 —— 中性文件目录浏览器的行为验证。
 *
 * 测试要点：
 *   • Windows 盘符枚举正确性
 *   • 子目录扫描截断（SCAN_CAP = 1000）
 *   • symlink/junction 处理
 *   • 错误码映射正确性
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import { listRoots, listDirs } from './browse';

describe('fsBrowse', () => {
  it('listRoots: POSIX 系统返回根目录', async () => {
    if (process.platform !== 'win32') {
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
    const dir = mkdtempSync(join(tmpdir(), 'browse-symlink-'));
    const target = join(dir, 'real');
    const link = join(dir, 'link');
    try {
      mkdirSync(target);
      try {
        await fs.symlink(target, link);
      } catch {
        // 文件系统不支持 symlink（Windows 无权限等）：显式跳过，而不是在用例体内
        // 再注册一个 it（Vitest 4 会抛 "Calling the test function inside another test function"）。
        ctx.skip();
        return;
      }
      const result = await listDirs(link);
      // symlink 指向的应该是目录，所以不应有 error；path 原样回显入参。
      expect(result.error).toBeUndefined();
      expect(result.path).toBe(link);
      expect(result.dirs).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
