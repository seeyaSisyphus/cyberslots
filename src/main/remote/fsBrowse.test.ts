/**
 * fsBrowse 单测：根层盘符枚举、子目录过滤（文件/断链跳过）、路径归一化、
 * parent 计算、不存在/非目录的错误映射。每用例独立 tmp 目录，不碰真实数据。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { RemoteError } from './deviceRegistry';
import { listDirs, listRoots, listStart } from './fsBrowse';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'cs-fsbrowse-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('listRoots', () => {
  it('返回根层（path 为空串），Windows 下全部是合法盘符形态', async () => {
    const out = await listRoots();
    expect(out.path).toBe('');
    expect(out.parent).toBeUndefined();
    if (process.platform === 'win32') {
      expect(out.dirs.length).toBeGreaterThan(0);
      for (const d of out.dirs) {
        expect(d.path).toMatch(/^[A-Z]:\\$/i);
        expect(d.name).toMatch(/^[A-Z]:$/i);
      }
    }
  });
});

describe('listDirs', () => {
  it('只列子目录不列文件；排序大小写不敏感；parent 指向上级', () => {
    mkdirSync(path.join(dir, 'bravo'));
    mkdirSync(path.join(dir, 'Alpha'));
    writeFileSync(path.join(dir, 'file.txt'), 'x');
    return listDirs(dir).then((out) => {
      expect(out.dirs.map((d) => d.name)).toEqual(['Alpha', 'bravo']);
      expect(out.dirs[0]!.path).toBe(path.join(dir, 'Alpha'));
      expect(out.parent).toBe(path.dirname(dir));
      expect(out.truncated).toBeUndefined();
    });
  });

  it('正斜杠输入归一化为平台原生分隔符', () => {
    mkdirSync(path.join(dir, 'sub'));
    const slashed = dir.split(path.sep).join('/');
    return listDirs(slashed).then((out) => {
      expect(out.path).toBe(path.normalize(dir));
    });
  });

  it('裸盘符输入补全为根形态（C: → C:\）', async () => {
    if (process.platform !== 'win32') return;
    const out = await listDirs('C:');
    expect(out.path).toBe('C:\\');
  });

  it('不存在的路径抛 dir_not_found', async () => {
    await expect(listDirs(path.join(dir, 'nope'))).rejects.toMatchObject({
      code: -32602,
      message: 'dir_not_found',
    });
  });

  it('传入文件路径按 dir_not_found 处理', async () => {
    const f = path.join(dir, 'f.txt');
    writeFileSync(f, 'x');
    await expect(listDirs(f)).rejects.toBeInstanceOf(RemoteError);
    await expect(listDirs(f)).rejects.toMatchObject({ message: 'dir_not_found' });
  });

  it('symlink 指向目录时跟随收录', async () => {
    const real = path.join(dir, 'real');
    mkdirSync(real);
    const link = path.join(dir, 'link');
    try {
      // Windows 目标必须是目录的 directory symlink 需要特权；junction 免特权且语义等价。
      const { symlinkSync } = await import('node:fs');
      symlinkSync(real, link, 'junction');
    } catch {
      return; // 平台不支持（如部分沙箱）：跳过该用例
    }
    const out = await listDirs(dir);
    expect(out.dirs.map((d) => d.name)).toContain('link');
  });
});

describe('listStart（「起始位置」设置的落点）', () => {
  it('home = 主目录：列出 homedir 本身（parent 指向其上级，不再回根层）', async () => {
    const out = await listStart('home');
    const home = path.normalize(homedir());
    expect(out.path).toBe(home);
    // 与根层明确区分：path 非空串（atRoots 判据不会误命中）；homedir 不在磁盘根时 parent 为其上级。
    expect(out.path).not.toBe('');
    if (path.dirname(home) !== home) {
      expect(out.parent).toBe(path.dirname(home));
    }
  });

  it('roots = 根层：与 listRoots 同构（path 为空串，无 parent）', async () => {
    const out = await listStart('roots');
    expect(out.path).toBe('');
    expect(out.parent).toBeUndefined();
  });
});
