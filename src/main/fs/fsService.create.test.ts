/**
 * fsService.createEntry 单测：FileTree 新建文件/文件夹的边界与错误语义。
 * fsService 顶层 import electron（app/dialog）— vitest node 环境无 electron，
 * 经 alias stub 掉，只测 createEntry 纯文件系统逻辑。
 */
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => mkdtempSync(join(tmpdir(), 'cs-fscreate-electron-')) },
}));
vi.mock('../log/logger', () => ({
  log: { info: () => {}, warn: () => {}, error: () => {} },
}));

import { createEntry } from './fsService';

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'cs-fscreate-'));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('createEntry', () => {
  it('创建空文件并返回绝对路径', async () => {
    const file = await createEntry(root, root, 'readme.md', 'file');
    expect(file).toBe(join(root, 'readme.md'));
    expect(statSync(file).size).toBe(0);
  });

  it('创建文件夹并返回绝对路径', async () => {
    const dir = await createEntry(root, root, 'src', 'folder');
    expect(dir).toBe(join(root, 'src'));
    expect(statSync(dir).isDirectory()).toBe(true);
  });

  it('目标已存在时不覆盖并报错', async () => {
    writeFileSync(join(root, 'exists.txt'), 'keep');
    await expect(createEntry(root, root, 'exists.txt', 'file')).rejects.toThrow(/exists|已存在/i);
    expect(statSync(join(root, 'exists.txt')).size).toBe(4);
  });

  it('非法文件名（分隔符 / . / ..）被拒绝', async () => {
    await expect(createEntry(root, root, '..', 'folder')).rejects.toThrow(/invalid|无效/i);
    await expect(createEntry(root, root, 'a/b', 'file')).rejects.toThrow(/invalid|无效/i);
    await expect(createEntry(root, root, '.', 'file')).rejects.toThrow(/invalid|无效/i);
  });
});
