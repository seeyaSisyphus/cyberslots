/**
 * replaceWorkspaceText 回归：点名文件替换、逐文件失败隔离、保留大小写/正则分组、
 * 越界/二进制/超大/匹配超限的跳过语义、fsGuard 写入门禁。
 *
 * 纯 node 侧 —— electron 顶层 import 仅 mock 空壳（同 fsService.search.test）。
 */

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '' }, BrowserWindow: {}, dialog: {}, shell: {} }));

import { replaceWorkspaceText } from './fsReplace';

let dir = '';

const write = (rel: string, content: string): string => {
  const p = join(dir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
  return p;
};
const read = (rel: string): string => readFileSync(join(dir, rel), 'utf8');

beforeEach(() => {
  // native 口径：fsGuard 判定前会 `realpathResolved`（native），Windows 8.3 短名
  // 只有 native 会展开；夹具用非 native 拼规则会把同一目录判成两个。
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'wsp-replace-')));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('replaceWorkspaceText', () => {
  it('点名多文件替换：返回逐文件次数与总数，relPath 恒用 /', async () => {
    const a = write('a.txt', 'Hello world\nworld again\n');
    const b = write('sub/b.txt', 'another world\n');
    const r = await replaceWorkspaceText(dir, { query: 'world', replaceText: 'earth', files: [a, b] });
    expect(r.failed).toEqual([]);
    expect(r.replacementCount).toBe(3);
    expect(r.files.map((f) => f.relPath)).toEqual(['a.txt', 'sub/b.txt']);
    expect(r.files.map((f) => f.replacements)).toEqual([2, 1]);
    expect(read('a.txt')).toBe('Hello earth\nearth again\n');
    expect(read('sub/b.txt')).toBe('another earth\n');
  });

  it('只替换点名文件，未点名的同内容文件保持原样', async () => {
    const a = write('a.txt', 'needle\n');
    write('b.txt', 'needle\n');
    const r = await replaceWorkspaceText(dir, { query: 'needle', replaceText: 'x', files: [a] });
    expect(r.replacementCount).toBe(1);
    expect(read('a.txt')).toBe('x\n');
    expect(read('b.txt')).toBe('needle\n');
  });

  it('大小写敏感 + 保留大小写形态', async () => {
    const a = write('a.txt', 'hello Hello HELLO\n');
    const r = await replaceWorkspaceText(dir, { query: 'hello', replaceText: 'goodbye', preserveCase: true, files: [a] });
    expect(r.replacementCount).toBe(3);
    expect(read('a.txt')).toBe('goodbye Goodbye GOODBYE\n');
    const b = write('b.txt', 'Hello hello\n');
    const r2 = await replaceWorkspaceText(dir, { query: 'hello', replaceText: 'bye', caseSensitive: true, files: [b] });
    expect(r2.replacementCount).toBe(1);
    expect(read('b.txt')).toBe('Hello bye\n');
  });

  it('正则分组 $1 / 行级 ^$ 锚点', async () => {
    const a = write('a.ts', 'const a = 1;\nconst b = 2;\n');
    const r = await replaceWorkspaceText(dir, {
      query: '^const (\\w+) = (\\d+);$',
      replaceText: 'let $1: number = $2;',
      regex: true,
      files: [a],
    });
    expect(r.replacementCount).toBe(2);
    expect(read('a.ts')).toBe('let a: number = 1;\nlet b: number = 2;\n');
  });

  it('文件已无匹配：不算失败、不写盘', async () => {
    const a = write('a.txt', 'nothing here\n');
    const r = await replaceWorkspaceText(dir, { query: 'needle', replaceText: 'x', files: [a] });
    expect(r).toEqual({ files: [], replacementCount: 0, failed: [] });
    expect(read('a.txt')).toBe('nothing here\n');
  });

  it('单文件命中数不受搜索结果每文件 20 条展示上限约束（全部替换）', async () => {
    const a = write('many.txt', Array.from({ length: 25 }, () => 'needle').join('\n'));
    const r = await replaceWorkspaceText(dir, { query: 'needle', replaceText: 'x', files: [a] });
    expect(r.replacementCount).toBe(25);
    expect(read('many.txt').split('\n')).toEqual(Array.from({ length: 25 }, () => 'x'));
  });

  it('重复点名同一文件只替换一次（去重）', async () => {
    const a = write('a.txt', 'x\n');
    const r = await replaceWorkspaceText(dir, { query: 'x', replaceText: 'y', files: [a, a] });
    expect(r.replacementCount).toBe(1);
    expect(read('a.txt')).toBe('y\n');
  });

  it('越界路径逐文件失败，不读取/不写盘', async () => {
    const outside = join(tmpdir(), `wsp-outside-${Date.now()}.txt`);
    writeFileSync(outside, 'needle\n');
    try {
      const r = await replaceWorkspaceText(dir, { query: 'needle', replaceText: 'x', files: [outside] });
      expect(r.replacementCount).toBe(0);
      expect(r.failed).toHaveLength(1);
      expect(readFileSync(outside, 'utf8')).toBe('needle\n');
    } finally {
      rmSync(outside, { force: true });
    }
  });

  it('二进制扩展名 / null 字节 / 超大文件逐个跳过并如实上报', async () => {
    const png = write('pic.png', 'needle\n');
    const bin = write('blob.txt', `needle${String.fromCharCode(0)}here\n`);
    const big = write('big.txt', `${'x'.repeat(40)}needle\n`);
    const ok = write('ok.txt', 'needle\n');
    const r = await replaceWorkspaceText(dir, {
      query: 'needle',
      replaceText: 'x',
      files: [png, bin, big, ok],
      maxFileSize: 20,
    });
    expect(r.replacementCount).toBe(1);
    expect(r.failed.map((f) => f.relPath).sort()).toEqual(['big.txt', 'blob.txt', 'pic.png']);
    expect(read('ok.txt')).toBe('x\n');
  });

  it('非法正则整批拒绝（编译先于写盘，不产生半截结果）', async () => {
    const a = write('a.txt', 'needle\n');
    await expect(replaceWorkspaceText(dir, { query: '(', replaceText: 'x', regex: true, files: [a] })).rejects.toThrow();
    expect(read('a.txt')).toBe('needle\n');
  });

  it('fsGuard 命中 deny 规则时拒绝写入，文件保持原样', async () => {
    const a = write('secret/a.txt', 'needle\n');
    const r = await replaceWorkspaceText(dir, { query: 'needle', replaceText: 'x', files: [a] }, [
      { id: 'g1', pattern: join(dir, 'secret'), ops: ['edit'], effect: 'deny' },
    ]);
    expect(r.replacementCount).toBe(0);
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0]!.message).toContain('敏感目录');
    expect(read('secret/a.txt')).toBe('needle\n');
  });

  it('空 files / 空 query 原样返回', async () => {
    expect(await replaceWorkspaceText(dir, { query: 'x', replaceText: 'y', files: [] })).toEqual({
      files: [],
      replacementCount: 0,
      failed: [],
    });
    const a = write('a.txt', 'x\n');
    expect(await replaceWorkspaceText(dir, { query: '', replaceText: 'y', files: [a] })).toEqual({
      files: [],
      replacementCount: 0,
      failed: [],
    });
  });
});
