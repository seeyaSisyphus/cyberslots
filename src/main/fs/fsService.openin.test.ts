/**
 * fsService openIn('browser') 中央闸单测。
 *
 * 背景：渲染层 linkActions 已按文件类型闸住浏览器入口，但主进程 `openIn` 是任何
 * 调用点都能走的公共出口 —— 这里验证兜底：本地文件只放行浏览器能渲染的类型
 * （md / txt / 代码一律拒绝并抛错），http(s) 外链与 file: URL 的判定各走各的。
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { openExternal } = vi.hoisted(() => ({ openExternal: vi.fn(async (_url: string) => {}) }));

vi.mock('electron', () => ({
  app: { getPath: () => mkdtempSync(join(tmpdir(), 'cs-openin-electron-')) },
  shell: { openExternal },
}));
vi.mock('../log/logger', () => ({ log: { info: () => {}, warn: () => {}, error: () => {} } }));

import { openIn } from './fsService';

/** 造一个真实文件（openIn 对普通路径会先做 existsSync 检查）。 */
function makeFile(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'cs-openin-'));
  const file = join(dir, name);
  writeFileSync(file, 'x');
  return file;
}

describe("openIn('browser') — 本地文件类型闸（中央兜底）", () => {
  beforeEach(() => openExternal.mockClear());

  it('网页 / SVG / PDF 放行，转成 file:// 交给系统浏览器', async () => {
    const html = makeFile('index.html');
    await openIn('browser', html);
    expect(openExternal).toHaveBeenCalledTimes(1);
    expect(String(openExternal.mock.calls[0]![0])).toMatch(/^file:\/\/\/.*index\.html$/);
  });

  it('md / txt / 代码一律拒绝，绝不落到系统浏览器', async () => {
    for (const name of ['notes.md', 'readme.txt', 'app.ts', 'data.json']) {
      openExternal.mockClear();
      await expect(openIn('browser', makeFile(name))).rejects.toThrow();
      expect(openExternal).not.toHaveBeenCalled();
    }
  });

  it('file: URL 同样过闸（无扩展名/纯文本一律拒）', async () => {
    await expect(openIn('browser', 'file:///D:/x/notes.md')).rejects.toThrow();
    await openIn('browser', 'file:///D:/x/index.html');
    expect(openExternal).toHaveBeenCalledWith('file:///D:/x/index.html');
  });

  it('http(s) 外链不受闸门影响（网页链接照旧走浏览器）', async () => {
    await openIn('browser', 'https://example.com/a?b=1');
    expect(openExternal).toHaveBeenCalledWith('https://example.com/a?b=1');
  });
});
