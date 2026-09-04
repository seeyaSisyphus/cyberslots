/**
 * fsService.copyEntry 单测：复制粘贴的命名与冲突策略。
 * 原地（同目录）粘贴不再报“目标已存在”，而是生成「name - 副本」系文件名。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => mkdtempSync(join(tmpdir(), 'cs-fscopy-electron-')) },
}));
vi.mock('../log/logger', () => ({
  log: { info: () => {}, warn: () => {}, error: () => {} },
}));

import { copyEntry } from './fsService';

let root: string;
const touch = (p: string, text: string): void => {
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, text);
};

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'cs-fscopy-'));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('copyEntry', () => {
  it('原地复制文件生成「name - 副本.ext」，不覆盖原文件', async () => {
    const src = join(root, 'a.txt');
    touch(src, 'hello');
    const dest = await copyEntry(root, src, root);
    expect(dest).toBe(join(root, 'a - 副本.txt'));
    expect(readFileSync(src, 'utf8')).toBe('hello');
    expect(readFileSync(dest, 'utf8')).toBe('hello');
  });

  it('副本名冲突时继续递增为「(2)」「(3)」', async () => {
    const src = join(root, 'b.txt');
    touch(src, 'b');
    touch(join(root, 'b - 副本.txt'), 'copy1');
    touch(join(root, 'b - 副本 (2).txt'), 'copy2');
    const dest = await copyEntry(root, src, root);
    expect(dest).toBe(join(root, 'b - 副本 (3).txt'));
    expect(readFileSync(dest, 'utf8')).toBe('b');
  });

  it('无扩展名文件原地复制生成「name - 副本」', async () => {
    const src = join(root, 'LICENSE');
    touch(src, 'mit');
    const dest = await copyEntry(root, src, root);
    expect(dest).toBe(join(root, 'LICENSE - 副本'));
    expect(readFileSync(dest, 'utf8')).toBe('mit');
  });

  it('原地复制文件夹生成「name - 副本」并递归复制内容', async () => {
    const srcDir = join(root, 'src');
    mkdirSync(srcDir);
    writeFileSync(join(srcDir, 'index.ts'), 'export {};');
    const dest = await copyEntry(root, srcDir, root);
    expect(dest).toBe(join(root, 'src - 副本'));
    expect(statSync(dest).isDirectory()).toBe(true);
    expect(readFileSync(join(dest, 'index.ts'), 'utf8')).toBe('export {};');
  });

  it('跨目录且目标名未被占用时保持原文件名', async () => {
    const dirA = join(root, 'dir-a');
    const dirB = join(root, 'dir-b');
    mkdirSync(dirA);
    mkdirSync(dirB);
    const src = join(dirA, 'c.txt');
    writeFileSync(src, 'c');
    const dest = await copyEntry(root, src, dirB);
    expect(dest).toBe(join(dirB, 'c.txt'));
    expect(readFileSync(dest, 'utf8')).toBe('c');
  });

  it('跨目录目标名冲突时同样生成副本名，不覆盖既有文件', async () => {
    const dirA = join(root, 'dir-a2');
    const dirB = join(root, 'dir-b2');
    mkdirSync(dirA);
    mkdirSync(dirB);
    const src = join(dirA, 'd.txt');
    writeFileSync(src, 'new');
    writeFileSync(join(dirB, 'd.txt'), 'old');
    const dest = await copyEntry(root, src, dirB);
    expect(dest).toBe(join(dirB, 'd - 副本.txt'));
    expect(readFileSync(join(dirB, 'd.txt'), 'utf8')).toBe('old');
    expect(readFileSync(dest, 'utf8')).toBe('new');
    expect(existsSync(src)).toBe(true);
    expect(readdirSync(dirB).sort()).toEqual(['d - 副本.txt', 'd.txt']);
  });
});
