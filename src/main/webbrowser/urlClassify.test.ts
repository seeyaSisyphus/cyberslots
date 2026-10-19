/**
 * urlClassify 单测：地址栏手动输入归一化。
 *
 * 关键边界：裸本地路径的放宽**只发生在地址栏档**（normalizeAddressBarInput），
 * 严格的 normalizeNavUrl 行为不变 —— 页面导航 / window.open / 程序化 webOpen
 * 依旧只认显式协议。类型闸门（fileNavGuard）保持下游唯一判定，本模块不合并它。
 */

import { describe, expect, it } from 'vitest';

import { normalizeAddressBarInput, normalizeNavUrl } from './urlClassify';

describe('normalizeNavUrl — 严格档（页面 / 程序化入口）', () => {
  it('裸本地路径不解析（证明放宽只发生在地址栏档）', () => {
    expect(normalizeNavUrl('/home/u/a.html')).toBeNull();
    expect(normalizeNavUrl('C:\\work\\a.html')).toBeNull();
    expect(normalizeNavUrl('\\\\server\\share\\a.html')).toBeNull();
    expect(normalizeNavUrl('~/a.html')).toBeNull();
  });

  it('显式协议 / 裸域名 / 危险协议行为不变', () => {
    expect(normalizeNavUrl('https://example.com/a')).toBe('https://example.com/a');
    expect(normalizeNavUrl('file:///home/u/a.html')).toBe('file:///home/u/a.html');
    expect(normalizeNavUrl('localhost:5173')).toBe('http://localhost:5173');
    expect(normalizeNavUrl('example.com/a')).toBe('https://example.com/a');
    expect(normalizeNavUrl('data:text/html,x')).toBeNull();
  });
});

describe('normalizeAddressBarInput — 地址栏手动输入', () => {
  it('POSIX 绝对路径 → file://', () => {
    expect(normalizeAddressBarInput('/home/u/site/index.html')).toBe('file:///home/u/site/index.html');
  });

  it('空格与中文按 URL 编码', () => {
    expect(normalizeAddressBarInput('/home/u/我的 站点/index.html'))
      .toBe('file:///home/u/%E6%88%91%E7%9A%84%20%E7%AB%99%E7%82%B9/index.html');
  });

  it('粘贴已编码路径不二次转义（% 不被 encodeURI 变成 %25）', () => {
    expect(normalizeAddressBarInput('/home/u/a%20b.html')).toBe('file:///home/u/a%20b.html');
  });

  it('Windows 盘符（反斜杠 / 正斜杠）→ file://', () => {
    expect(normalizeAddressBarInput('C:\\work\\a.html')).toBe('file:///C:/work/a.html');
    expect(normalizeAddressBarInput('C:/work/a.html')).toBe('file:///C:/work/a.html');
  });

  it('UNC → file://host/...', () => {
    expect(normalizeAddressBarInput('\\\\server\\share\\a.html')).toBe('file://server/share/a.html');
  });

  it('Windows 扩展长度路径前缀先剥掉（`?` 不是 query）', () => {
    expect(normalizeAddressBarInput('\\\\?\\C:\\work\\a.html')).toBe('file:///C:/work/a.html');
    expect(normalizeAddressBarInput('\\\\?\\UNC\\server\\share\\a.html')).toBe('file://server/share/a.html');
  });

  it('#fragment / ?query 按 URL 后缀保留（不进路径编码）', () => {
    expect(normalizeAddressBarInput('/home/u/index.html#install')).toBe('file:///home/u/index.html#install');
    expect(normalizeAddressBarInput('/home/u/index.html?q=1')).toBe('file:///home/u/index.html?q=1');
  });

  it('协议相对 `//` 不当 UNC 吞掉（保持原归一化结果）', () => {
    expect(normalizeAddressBarInput('//example.com/a.html')).toBeNull();
  });

  it('编码分隔符不得把 POSIX 路径升级成 UNC host', () => {
    // 解码会得到 `//evil/...`：拒绝解码，按字面文件名打开（% 再转义为 %25）。
    expect(normalizeAddressBarInput('/%2Fevil/share/a.html')).toBe('file:///%252Fevil/share/a.html');
    // 路径中段的 %2F 按 Chromium 语义解成目录分隔符。
    expect(normalizeAddressBarInput('/home/u/a%2Fb.html')).toBe('file:///home/u/a/b.html');
  });

  it('非法百分号序列按字面打开（不吞、不二次编码崩溃）', () => {
    expect(normalizeAddressBarInput('/home/u/100%.html')).toBe('file:///home/u/100%25.html');
  });

  it('相对路径 / ~ 不解析（没有工作区基准就不猜）', () => {
    expect(normalizeAddressBarInput('./a.html')).toBeNull();
    expect(normalizeAddressBarInput('../a.html')).toBeNull();
    expect(normalizeAddressBarInput('~/a.html')).toBeNull();
  });

  it('显式协议 / 裸域名沿用严格归一化', () => {
    expect(normalizeAddressBarInput('https://example.com/a')).toBe('https://example.com/a');
    expect(normalizeAddressBarInput('file:///home/u/a.html')).toBe('file:///home/u/a.html');
    expect(normalizeAddressBarInput('localhost:5173')).toBe('http://localhost:5173');
    expect(normalizeAddressBarInput('example.com/a')).toBe('https://example.com/a');
  });

  it('非文档扩展名不在这里拦（下游 fileNavGuard 仍是唯一类型闸门）', () => {
    expect(normalizeAddressBarInput('/home/u/notes.md')).toBe('file:///home/u/notes.md');
  });

  it('空串 / 纯空白 → null', () => {
    expect(normalizeAddressBarInput('')).toBeNull();
    expect(normalizeAddressBarInput('   ')).toBeNull();
  });
});
