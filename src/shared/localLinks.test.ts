/**
 * localLinks 单测（共享真源 src/shared/localLinks.ts）：
 * 覆盖「浏览器入口闸门」—— 「在浏览器打开」只对浏览器能真正渲染成文档/资源的类型
 * 开放；md / txt / 代码 / json 这类纯文本一律不放行（浏览器里只会显示原始文本，
 * 预览面板才是渲染态）；内置浏览器额外排除 PDF（WebContentsView 未启用 Chromium
 * PDF 阅读器，导航过去只会触发下载）。
 *
 * 解析类用例（parseLocalFileHref / markdownUrlTransform）见
 * src/renderer/src/components/MdLink.test.tsx。
 */

import { describe, expect, it } from 'vitest';

import { isBrowserDocumentPath, isBuiltinBrowserDocumentPath, isPathInside, isPathInsideAnyRoot, parseLocalFileHref } from './localLinks';

describe('parseLocalFileHref — 非 file: 自定义协议', () => {
  it('vscode:// 之类不是本地文件引用（尾段扩展名不再让它蒙混过关）', () => {
    expect(parseLocalFileHref('vscode://file/D:/a.ts')).toBeNull();
    expect(parseLocalFileHref('jetbrains://idea/D:/a.ts')).toBeNull();
    // file: 与 Windows 盘符照旧放行
    expect(parseLocalFileHref('file:///D:/a.ts')?.path).toBe('D:/a.ts');
    expect(parseLocalFileHref('D:/a.ts')?.path).toBe('D:/a.ts');
  });
});

describe('parseLocalFileHref — file URL 路径身份', () => {
  it.each([
    ['file:///C:/work/app.ts', 'C:/work/app.ts'],
    ['file:///home/user/app.ts', '/home/user/app.ts'],
    ['file://server/share/app.ts', '//server/share/app.ts'],
    ['file:/home/user/app.ts', '/home/user/app.ts'],
  ])('保留 %s 的绝对路径', (href, path) => {
    expect(parseLocalFileHref(href)?.path).toBe(path);
  });
});

describe('isBrowserDocumentPath — 系统浏览器入口闸门', () => {
  it('浏览器能当文档/资源渲染的类型放行（网页 / XML / PDF / 图片）', () => {
    const ok = [
      'a.html',
      'b.htm',
      'c.xhtml',
      'd.svg',
      'e.xml',
      'f.pdf',
      'g.png',
      'h.jpg',
      'i.jpeg',
      'j.gif',
      'k.webp',
      'l.bmp',
      'm.avif',
      'n.ico',
      'UPPER.HTML',
    ];
    for (const name of ok) {
      expect(isBrowserDocumentPath(`D:/work/${name}`)).toBe(true);
    }
  });

  it('纯文本 / 代码类型一律不放行', () => {
    const no = [
      'a.md',
      'b.markdown',
      'c.txt',
      'd.ts',
      'e.tsx',
      'f.json',
      'g.csv',
      'h.log',
      'i.yml',
      'j.yaml',
      'k.toml',
      'l.ini',
      'm.env',
      'n.sql',
      'o.vue',
    ];
    for (const name of no) {
      expect(isBrowserDocumentPath(`D:/work/${name}`)).toBe(false);
    }
  });

  it('只看基名：目录里的点号不会误判，后缀相似名不放行', () => {
    expect(isBrowserDocumentPath('D:/work/v1.2/readme.md')).toBe(false);
    expect(isBrowserDocumentPath('D:/work/v1.2/index.html')).toBe(true);
    expect(isBrowserDocumentPath('D:/work/h.htmlx')).toBe(false);
    expect(isBrowserDocumentPath('D:/work/h.htm.md')).toBe(false);
    expect(isBrowserDocumentPath('D:/work/archive.html.zip')).toBe(false);
  });
});

describe('parseLocalFileHref — URL 后缀（锚点 / 查询）', () => {
  it('带 #fragment / ?query 的引用仍能解析出文件，后缀单独保存', () => {
    expect(parseLocalFileHref('D:/a/index.html#install')).toMatchObject({
      path: 'D:/a/index.html',
      suffix: '#install',
      rawReference: 'D:/a/index.html#install',
    });
    expect(parseLocalFileHref('D:/a/manual.pdf?page=3')).toMatchObject({
      path: 'D:/a/manual.pdf',
      suffix: '?page=3',
    });
    expect(parseLocalFileHref('file:///D:/a/b%20c/index.html#top')).toMatchObject({
      path: 'D:/a/b c/index.html',
      suffix: '#top',
    });
  });

  it('行号后缀（#L10 / :12）优先级不变，不会被当成 URL 后缀', () => {
    expect(parseLocalFileHref('D:/a/index.html#L10')).toMatchObject({ path: 'D:/a/index.html', line: 10 });
    expect(parseLocalFileHref('D:/a/index.html:12')).toMatchObject({ path: 'D:/a/index.html', line: 12 });
    expect(parseLocalFileHref('D:/a/index.html#L10')).not.toHaveProperty('suffix');
  });

  it('真实文件名里的 # 不被误伤（原样就能认出扩展名时不做剥离）', () => {
    const t = parseLocalFileHref('D:/a/note#1.md');
    expect(t?.path).toBe('D:/a/note#1.md');
    expect(t?.suffix).toBeUndefined();
  });

  it('浏览器入口判定忽略后缀', () => {
    expect(isBrowserDocumentPath('D:/a/index.html#install')).toBe(true);
    expect(isBuiltinBrowserDocumentPath('D:/a/index.html#install')).toBe(true);
    expect(isBuiltinBrowserDocumentPath('D:/a/index.html?raw=1')).toBe(true);
    expect(isBrowserDocumentPath('D:/a/notes.md#install')).toBe(false);
  });
});

describe('isBuiltinBrowserDocumentPath — 内置浏览器入口闸门', () => {
  it('内置浏览器能真正渲染的类型放行（网页 / SVG / XML / 图片）', () => {
    for (const name of ['a.html', 'b.htm', 'c.xhtml', 'd.svg', 'e.xml', 'g.png', 'h.jpg', 'i.gif', 'j.webp']) {
      expect(isBuiltinBrowserDocumentPath(`D:/work/${name}`)).toBe(true);
    }
  });

  it('PDF 不给内置浏览器，但系统浏览器仍放行', () => {
    expect(isBuiltinBrowserDocumentPath('D:/work/a.pdf')).toBe(false);
    expect(isBrowserDocumentPath('D:/work/a.pdf')).toBe(true);
  });

  it('纯文本 / 代码类型同样不放行', () => {
    expect(isBuiltinBrowserDocumentPath('D:/work/notes.md')).toBe(false);
    expect(isBuiltinBrowserDocumentPath('D:/work/app.ts')).toBe(false);
    expect(isBuiltinBrowserDocumentPath('D:/work/data.json')).toBe(false);
  });
});

describe('isPathInside / isPathInsideAnyRoot — 根集合边界', () => {
  it('多根：任一根内都算界内', () => {
    expect(isPathInsideAnyRoot('D:/work/b/file.ts', ['D:/work/a', 'D:/work/b'])).toBe(true);
    expect(isPathInsideAnyRoot('D:/other/file.ts', ['D:/work/a', 'D:/work/b'])).toBe(false);
  });

  it('★ `..` 不能伪装成根内路径', () => {
    expect(isPathInside('D:/work/a/../secret.txt', 'D:/work/a')).toBe(false);
    expect(isPathInside('/work/a/../secret.txt', '/work/a')).toBe(false);
    expect(isPathInside('D:/work/a/../a/file.ts', 'D:/work/a')).toBe(true);
  });

  it('POSIX 根 / 包含全部绝对路径', () => {
    expect(isPathInside('/work/a', '/')).toBe(true);
    expect(isPathInside('/', '/')).toBe(true);
  });

  it('Windows 盘根与盘内目录', () => {
    expect(isPathInside('D:/work/a', 'D:/')).toBe(true);
    expect(isPathInside('D:/work/a', 'D:/work')).toBe(true);
    expect(isPathInside('D:/work2/a', 'D:/work')).toBe(false);
    // 盘符不是可回退目录段：`D:/work/../..` 仍落在盘根。
    expect(isPathInside('D:/work/../..', 'D:/')).toBe(true);
    expect(isPathInside('D:/../secret', 'D:/work')).toBe(false);
  });

  it('UNC 共享根', () => {
    expect(isPathInside('//server/share/a.ts', '//server/share')).toBe(true);
    expect(isPathInside('//server/other/a.ts', '//server/share')).toBe(false);
  });
});
