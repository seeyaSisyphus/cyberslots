/**
 * searchWorkspaceText 回归：大小写/正则语义、行号与截窗、IGNORED/symlink/
 * 二进制/超大文件跳过、封顶截断。纯 node 侧 —— electron 顶层 import 仅 mock 空壳
 * （同 OpencodeNativeInject.test 的 vi.mock 模式）。
 */

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '' }, BrowserWindow: {}, dialog: {}, shell: {} }));

import { searchWorkspaceText } from './fsService';

let dir = '';

const write = (rel: string, content: string): void => {
  const p = join(dir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wsp-search-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('searchWorkspaceText', () => {
  it('字面子串默认不区分大小写；行号 1-based；relPath 恒用 /', async () => {
    write('a.txt', 'Hello World\nsecond line\n');
    write('sub/b.txt', 'another world here\n');
    const r = await searchWorkspaceText(dir, { query: 'world' });
    expect(r.files.map((f) => f.relPath)).toEqual(['a.txt', 'sub/b.txt']);
    expect(r.hitCount).toBe(2);
    expect(r.files[0]!.hits[0]!.line).toBe(1);
    expect(r.files[0]!.hits[0]!.text).toBe('Hello World');
    expect(r.truncated).toBe(false);
  });

  it('caseSensitive 区分大小写', async () => {
    write('a.txt', 'Hello World\n');
    write('b.txt', 'hello world\n');
    const r = await searchWorkspaceText(dir, { query: 'World', caseSensitive: true });
    expect(r.files.map((f) => f.relPath)).toEqual(['a.txt']);
  });

  it('正则搜索 + 多行文件行号正确（\\r\\n 行尾归一）', async () => {
    write('a.txt', 'one\r\ntwo needle\r\nthree\r\nneedle again');
    const r = await searchWorkspaceText(dir, { query: 'ne(e|e)dle', regex: true });
    expect(r.files[0]!.hits.map((h) => h.line)).toEqual([2, 4]);
    expect(r.files[0]!.hits[0]!.text).toBe('two needle');
  });

  it('非法正则抛错（IPC 侧渲染为错误提示）', async () => {
    await expect(searchWorkspaceText(dir, { query: '(', regex: true })).rejects.toThrow();
  });

  it('跳过 IGNORED 目录、二进制扩展名与 null 字节文件', async () => {
    write('node_modules/x.txt', 'needle here\n');
    write('.git/config', 'needle here\n');
    write('pic.png', 'needle here\n'); // 扩展名黑名单
    write('blob.txt', `needle${String.fromCharCode(0)}here\n`); // null 字节嗅探
    const r = await searchWorkspaceText(dir, { query: 'needle' });
    expect(r.files).toHaveLength(0);
    expect(r.hitCount).toBe(0);
  });

  it('超大文件按 maxFileSize 跳过', async () => {
    write('big.txt', `${'x'.repeat(40)}needle\n`);
    const r = await searchWorkspaceText(dir, { query: 'needle', maxFileSize: 10 });
    expect(r.files).toHaveLength(0);
  });

  it('maxFiles 封顶 → 全局 truncated', async () => {
    write('a.txt', 'needle\n');
    write('b.txt', 'needle\n');
    const r = await searchWorkspaceText(dir, { query: 'needle', maxFiles: 1 });
    expect(r.files).toHaveLength(1);
    expect(r.truncated).toBe(true);
  });

  it('maxHitsPerFile 封顶 → 该文件 truncated，不置全局截断', async () => {
    write('a.txt', 'needle\nneedle\nneedle\n');
    const r = await searchWorkspaceText(dir, { query: 'needle', maxHitsPerFile: 2 });
    expect(r.files[0]!.hits).toHaveLength(2);
    expect(r.files[0]!.truncated).toBe(true);
    expect(r.truncated).toBe(false);
  });

  it('超长命中行截窗保存（… 标记、含命中词）', async () => {
    write('long.txt', `${'a'.repeat(600)}needle${'b'.repeat(600)}\n`);
    const r = await searchWorkspaceText(dir, { query: 'needle' });
    const text = r.files[0]!.hits[0]!.text;
    expect(text.startsWith('…')).toBe(true);
    expect(text.endsWith('…')).toBe(true);
    expect(text.length).toBeLessThan(600);
    expect(text).toContain('needle');
  });

  it('空查询返回空结果', async () => {
    write('a.txt', 'anything\n');
    const r = await searchWorkspaceText(dir, { query: '' });
    expect(r.files).toHaveLength(0);
    expect(r.hitCount).toBe(0);
    expect(r.scanned).toBe(0);
  });

  it('锚点正则 ^/$ 按行级语义命中（预筛不漏检非首行）', async () => {
    write('a.txt', 'first\nanchor\nsecond\n');
    write('b.txt', 'first\nsecond\n'); // 无命中干扰项
    const r = await searchWorkspaceText(dir, { query: '^anchor$', regex: true });
    expect(r.files.map((f) => f.relPath)).toEqual(['a.txt']);
    expect(r.files[0]!.hits[0]!.line).toBe(2);
  });

  it('CRLF 文件的 $ 锚点正则命中（\\r 剥除后行尾）', async () => {
    write('crlf.txt', 'first\r\nneedle\r\nsecond\r\n');
    const r = await searchWorkspaceText(dir, { query: '^needle$', regex: true });
    expect(r.files.map((f) => f.relPath)).toEqual(['crlf.txt']);
    expect(r.files[0]!.hits[0]!.line).toBe(2);
  });

  it('并发池完整性：大量命中文件跨多层目录全部收集，不丢不重', async () => {
    for (let i = 0; i < 120; i++) {
      write(`d${Math.floor(i / 40)}/f${i}.txt`, `noise\nneedle ${i}\nnoise\n`);
    }
    for (let i = 0; i < 30; i++) write(`miss/m${i}.txt`, `no match here ${i}\n`);
    const r = await searchWorkspaceText(dir, { query: 'needle', maxFiles: 200 });
    expect(r.files).toHaveLength(120);
    expect(r.truncated).toBe(false);
    // 命中内容逐一对应：文件名与命中行文本一一验证（防重复收集同一文件）。
    const byName = new Map(r.files.map((f) => [f.relPath, f.hits[0]!.text]));
    for (let i = 0; i < 120; i++) {
      expect(byName.get(`d${Math.floor(i / 40)}/f${i}.txt`)).toBe(`needle ${i}`);
    }
  });

  it('last-wins 取消：并发双调用不挂死，后发查询结果完整', async () => {
    for (let i = 0; i < 150; i++) write(`w${Math.floor(i / 50)}/x${i}.txt`, `filler ${i}\nneedle\n`);
    const a = searchWorkspaceText(dir, { query: 'zzz-not-exist' });
    const b = searchWorkspaceText(dir, { query: 'needle', maxFiles: 200 });
    const [ra, rb] = await Promise.all([a, b]);
    // 被取代的调用不得挂死或抛错；取消不属于截断，不得误置 truncated。
    expect(ra.files).toHaveLength(0);
    expect(ra.truncated).toBe(false);
    expect(rb.files).toHaveLength(150);
    expect(rb.hitCount).toBe(150);
  });
});

// symlink/junction 不穿透（Windows junction 免管理员；环境不支持则整体跳过）。
const canSymlink = (() => {
  try {
    const probe = mkdtempSync(join(tmpdir(), 'wsp-symlink-'));
    mkdirSync(join(probe, 'real'), { recursive: true });
    symlinkSync(join(probe, 'real'), join(probe, 'link'), 'junction');
    rmSync(probe, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
})();

(canSymlink ? describe : describe.skip)('searchWorkspaceText — symlink 隔离', () => {
  beforeEach(() => {
    mkdirSync(join(dir, 'real'), { recursive: true });
    writeFileSync(join(dir, 'real', 'x.txt'), 'needle here\n');
    symlinkSync(join(dir, 'real'), join(dir, 'link'), 'junction');
  });

  it('junction 目录不穿透、不重复命中', async () => {
    const r = await searchWorkspaceText(dir, { query: 'needle' });
    expect(r.files.map((f) => f.relPath)).toEqual(['real/x.txt']);
  });
});
