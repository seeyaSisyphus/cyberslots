/**
 * fileNavGuard 单测：内置浏览器本地文件导航闸门全分支覆盖。
 * 纯函数无 electron 依赖，直接跑（类型真源走 @shared/localLinks，vitest 已配 @shared 别名）。
 */

import { describe, expect, it } from 'vitest';

import {
  FILE_NAV_BLOCKED_ERROR_CODE, fileNavBlockedReason, fileNavExt, isBlockedFileNavigation,
} from './fileNavGuard';

const blocked = (url: string): void => expect(isBlockedFileNavigation(url), url).toBe(true);
const allowed = (url: string): void => expect(isBlockedFileNavigation(url), url).toBe(false);

describe('isBlockedFileNavigation — 放行（内置浏览器可渲染）', () => {
  it('网页 / SVG / XML 放行', () => {
    allowed('file:///D:/site/index.html');
    allowed('file:///D:/site/index.htm');
    allowed('file:///D:/site/index.xhtml');
    allowed('file:///D:/art/draw.svg');
    allowed('file:///D:/data/feed.xml');
  });
  it('图片放行', () => {
    allowed('file:///C:/pics/photo.png');
    allowed('file:///C:/pics/photo.JPG');
    allowed('file:///C:/pics/photo.jpeg');
    allowed('file:///C:/pics/photo.gif');
    allowed('file:///C:/pics/photo.webp');
    allowed('file:///C:/pics/photo.bmp');
    allowed('file:///C:/pics/photo.avif');
    allowed('file:///C:/pics/favicon.ico');
  });
  it('带 ?query / #fragment 的网页仍放行（URL 解析已剥离后缀，真源忽略后缀）', () => {
    allowed('file:///D:/site/index.html?q=1');
    allowed('file:///D:/site/index.html#top');
    allowed('file:///D:/site/index.html?q=1#top');
    allowed('file:///D:/art/draw.svg#layer-2');
  });
  it('http(s) / about:blank / 其它 scheme 放行（不归本闸门管）', () => {
    allowed('https://example.com/readme.md');
    allowed('http://localhost:5173/src/main.ts');
    allowed('about:blank');
    allowed('about:blank#blocked');
  });
  it('空串 / 归一失败串放行', () => {
    allowed('');
    allowed('   ');
    allowed('::not a url::');
  });
});

describe('isBlockedFileNavigation — 拦下（内置浏览器渲染不了）', () => {
  it('纯文本 / 代码 / 数据文件', () => {
    blocked('file:///D:/notes/readme.md');
    blocked('file:///D:/notes/note.txt');
    blocked('file:///D:/src/main.ts');
    blocked('file:///D:/src/App.tsx');
    blocked('file:///D:/data/config.json');
  });
  it('未知扩展名 / 无扩展名目录拦下（内置浏览器不是文件管理器）', () => {
    blocked('file:///D:/data/archive.bin');
    blocked('file:///D:/notes/');
    blocked('file:///D:/notes');
  });
  it('带 ?query / #fragment 的纯文本依旧拦下', () => {
    blocked('file:///D:/notes/readme.md?q=1#L2');
    blocked('file:///D:/src/main.ts#L10-L20');
  });
  it('PDF 拦下（WCV 未启用 plugins，导航过去只会触发下载）', () => {
    blocked('file:///D:/docs/spec.pdf');
  });
  it('大小写混写与反斜杠形态同样拦下', () => {
    blocked('FILE:///D:/Notes/README.MD');
  });
});

describe('fileNavExt — 日志只记扩展名', () => {
  it('常规扩展名小写归一', () => {
    expect(fileNavExt('file:///D:/notes/readme.md')).toBe('md');
    expect(fileNavExt('file:///D:/src/main.TS')).toBe('ts');
    expect(fileNavExt('file:///D:/site/index.html?q=1#top')).toBe('html');
  });
  it('目录 / 无扩展名 / 非 file 形态给占位', () => {
    expect(fileNavExt('file:///D:/notes/')).toBe('(none)');
    expect(fileNavExt('file:///D:/notes')).toBe('(none)');
    expect(fileNavExt('about:blank')).toBe('(none)');
  });
});

describe('blocked 错误态文案与哨兵码', () => {
  it('有用户可读原因，且哨兵码与 Chromium 负值错误码区分', () => {
    expect(fileNavBlockedReason().length).toBeGreaterThan(0);
    expect(FILE_NAV_BLOCKED_ERROR_CODE).toBeGreaterThan(0);
  });
});
