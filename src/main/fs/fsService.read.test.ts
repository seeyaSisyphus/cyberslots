/**
 * fsService.readFilePreview 单测：预览读盘口径（整篇 / 超上限截断）与编辑态全量读。
 *
 * 契约：预览（full=false）以 PREVIEW_FULL_CAP（2MB）为唯一闸门 ——
 *   - ≤2MB：整篇读（截断会让 HTML/Markdown 只渲染半截内容，用户实证 729KB
 *     report.html 曾只画出前 512KB）；
 *   - >2MB：只回前 2MB 并置 truncated=true，由 UI 展示提示条；
 *   - 截断点按 UTF-8 字符边界裁剪，字节数绝不超上限（HTML 预览管线按字节卡 2MB）。
 * 编辑态（full=true）读全量且不受该上限约束。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => mkdtempSync(join(tmpdir(), 'cs-fsread-electron-')) },
}));
vi.mock('../log/logger', () => ({
  log: { info: () => {}, warn: () => {}, error: () => {} },
}));

import { readFilePreview } from './fsService';

const PREVIEW_FULL_CAP = 2 * 1024 * 1024;
const OLD_CAP = 512 * 1024;

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'cs-fsread-'));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('readFilePreview 预览读盘口径', () => {
  it('小文件整篇返回、truncated=false', async () => {
    const p = join(root, 'small.html');
    writeFileSync(p, '<html><body>ok</body></html>');
    const f = await readFilePreview(p);
    expect(f.text).toContain('ok');
    expect(f.truncated).toBe(false);
    expect(f.ext).toBe('html');
  });

  it('512KB~2MB 区间整篇读（旧 512KB 截断已放开）', async () => {
    const p = join(root, 'mid.md');
    const body = '# t' + 'x'.repeat(900 * 1024);
    writeFileSync(p, body);
    const f = await readFilePreview(p);
    expect(f.truncated).toBe(false);
    expect(f.text.length).toBe(body.length);
    expect(f.text.endsWith('x')).toBe(true);
    expect(Buffer.byteLength(f.text, 'utf8')).toBeGreaterThan(OLD_CAP);
  });

  it('>2MB 只回前 2MB、truncated=true，且内容是文件前缀', async () => {
    const p = join(root, 'huge.txt');
    const tail = 'TAIL-MARKER-END';
    const body = 'a'.repeat(PREVIEW_FULL_CAP + 4096) + tail;
    writeFileSync(p, body);
    const f = await readFilePreview(p);
    expect(f.truncated).toBe(true);
    expect(Buffer.byteLength(f.text, 'utf8')).toBe(PREVIEW_FULL_CAP);
    expect(body.startsWith(f.text)).toBe(true);
    expect(f.text.endsWith(tail)).toBe(false);
    expect(f.text.length).toBeLessThan(body.length);
  });

  it('截断点劈开多字节字符时按字符边界裁剪：字节数不超上限、不留替换字符', async () => {
    const p = join(root, 'cjk.txt');
    // U+4E2D 占 3 字节；2MB 处必然落在一个字符中间（2097152 % 3 === 2）。
    writeFileSync(p, '\u4E2D'.repeat(800 * 1024));
    const f = await readFilePreview(p);
    expect(f.truncated).toBe(true);
    expect(Buffer.byteLength(f.text, 'utf8')).toBeLessThanOrEqual(PREVIEW_FULL_CAP);
    expect(f.text.endsWith('\uFFFD')).toBe(false);
    expect(f.text.startsWith('\u4E2D')).toBe(true);
  });

  it('编辑态 full 读不受上限约束（桌面编辑既有行为不变）', async () => {
    const p = join(root, 'huge-edit.html');
    const body = 'b'.repeat(PREVIEW_FULL_CAP + 1024);
    writeFileSync(p, body);
    const f = await readFilePreview(p, true);
    expect(f.truncated).toBe(false);
    expect(f.text.length).toBe(body.length);
  });
});
