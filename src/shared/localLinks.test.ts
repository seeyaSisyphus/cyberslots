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

import {
  createBoundedAsyncCache,
  extractEngineArtifactRoot,
  filePathFromFileUrl,
  fileUrlFromPath,
  isBrowserDocumentPath,
  isBuiltinBrowserDocumentPath,
  isEngineArtifactPath,
  isPathAllowedForMdImage,
  isPathInside,
  isPathInsideAnyRoot,
  markdownUrlTransform,
  parseLocalFileHref,
  resolveMdImageSource,
  resolveMdLinkHref,
  resolveRelativeSiblingPath,
} from './localLinks';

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

describe('extractEngineArtifactRoot / isEngineArtifactPath — 引擎产物只读预览闸门', () => {
  it('引擎 dot 目录内的安全文档放行，root 收敛到引擎目录本身', () => {
    expect(extractEngineArtifactRoot('/home/u/.claude/projects/p/plans/plan.md')).toBe('/home/u/.claude');
    expect(extractEngineArtifactRoot('/home/u/.codex/sessions/x/report.md')).toBe('/home/u/.codex');
    // `.config/opencode` 与 `.local/share/opencode` 是显式命名的两处非 dot-dir 形态。
    expect(extractEngineArtifactRoot('/home/u/.config/opencode/plans/a.md')).toBe('/home/u/.config/opencode');
    expect(extractEngineArtifactRoot('/home/u/.local/share/opencode/x/a.md')).toBe('/home/u/.local/share/opencode');
  });

  it('应用受管产物目录（scratch / browser-payloads / 账号槽）按各自的根收敛', () => {
    expect(extractEngineArtifactRoot('/home/u/.config/CyberSlots/scratch/s1/a.md')).toBe(
      '/home/u/.config/CyberSlots/scratch/s1',
    );
    expect(extractEngineArtifactRoot('/home/u/.config/CyberSlots/browser-payloads/p1/a.png')).toBe(
      '/home/u/.config/CyberSlots/browser-payloads/p1',
    );
    // antigravity 账号槽：slot-N 之后的 home/.gemini 也属于同一受管根，root 停在 slot-N。
    expect(
      extractEngineArtifactRoot(
        '/home/u/.config/CyberSlots/antigravity/accounts/slot-2/home/.gemini/antigravity-cli/brain/b1/plan.md',
      ),
    ).toBe('/home/u/.config/CyberSlots/antigravity/accounts/slot-2');
  });

  it('Windows 盘符路径按反斜杠风格返回 root', () => {
    expect(extractEngineArtifactRoot('C:\\Users\\u\\.codex\\arch\\plan.md')).toBe('C:\\Users\\u\\.codex');
  });

  it('★ `..` 伪装、非引擎目录、相对路径、NUL 一律拒绝', () => {
    expect(extractEngineArtifactRoot('/home/u/.claude/../../etc/passwd')).toBeNull();
    expect(extractEngineArtifactRoot('/home/u/projects/a.md')).toBeNull();
    expect(extractEngineArtifactRoot('relative/.claude/a.md')).toBeNull();
    expect(extractEngineArtifactRoot('/home/u/.claude/a\0.md')).toBeNull();
    // POSIX 下反斜杠不是分隔符：混入反斜杠的 POSIX 路径不作为引擎产物放行。
    expect(extractEngineArtifactRoot('/home/u/.claude\\..\\etc\\passwd')).toBeNull();
  });

  it('★ 凭据/配置文件与敏感目录段拦截', () => {
    expect(extractEngineArtifactRoot('/home/u/.claude/auth.json')).toBeNull();
    expect(extractEngineArtifactRoot('/home/u/.codex/models.json')).toBeNull();
    expect(extractEngineArtifactRoot('/home/u/.claude/tokens')).toBeNull(); // 单段非安全扩展名
    // 非安全扩展名 + 敏感目录段（oauth / token / credentials …）必须拒绝
    expect(extractEngineArtifactRoot('/home/u/.claude/oauth/state.dat')).toBeNull();
    expect(extractEngineArtifactRoot('/home/u/.claude/db/x.sqlite')).toBeNull();
    // 安全文档扩展名即便在敏感目录段下也放行（只读预览的是文档本身，不是凭据）。
    expect(extractEngineArtifactRoot('/home/u/.claude/tokens/notes.md')).toBe('/home/u/.claude');
  });

  it('isEngineArtifactPath 与 root 判据同源', () => {
    expect(isEngineArtifactPath('/home/u/.gemini/brain/b1/plan.md')).toBe(true);
    expect(isEngineArtifactPath('/home/u/projects/a.md')).toBe(false);
  });
});

describe('resolveRelativeSiblingPath — 外部文档内相对链接按所在目录解析', () => {
  const base = '/home/u/.gemini/antigravity-cli/brain/b1/plan.md';

  it('`./x` 与裸相对名都拼成同目录绝对路径（行号后缀归一为 :N）', () => {
    expect(resolveRelativeSiblingPath(base, './walkthrough.md')).toBe(
      '/home/u/.gemini/antigravity-cli/brain/b1/walkthrough.md',
    );
    expect(resolveRelativeSiblingPath(base, 'notes.txt')).toBe('/home/u/.gemini/antigravity-cli/brain/b1/notes.txt');
    // 行号后缀经 parseLocalFileHref 归一（#L3 → :3），与其它本地引用同口径。
    expect(resolveRelativeSiblingPath(base, './a.md#L3')).toBe('/home/u/.gemini/antigravity-cli/brain/b1/a.md:3');
  });

  it('绝对目标 / 相对 base / 无法解析的目标一律原样返回', () => {
    expect(resolveRelativeSiblingPath(base, '/abs/x.md')).toBe('/abs/x.md');
    expect(resolveRelativeSiblingPath('plan.md', './x.md')).toBe('./x.md');
    expect(resolveRelativeSiblingPath(base, 'https://example.com/a.md')).toBe('https://example.com/a.md');
    expect(resolveRelativeSiblingPath(base, '   ')).toBe('   ');
  });
});

describe('extractEngineArtifactRoot — 覆盖分支补强', () => {
  it('UNC 形态走反斜杠分支（引擎目录不在可识别位次时仍拒绝）', () => {
    expect(extractEngineArtifactRoot('\\\\server\\share\\proj\\a.md')).toBeNull();
    expect(extractEngineArtifactRoot('\\\\srv')).toBeNull(); // UNC 段不足 3 段
  });

  it('过短路径 / 禁止目录段一律拒绝', () => {
    expect(extractEngineArtifactRoot('/a')).toBeNull();
    expect(extractEngineArtifactRoot('/home/u/.ssh/a/id_rsa')).toBeNull();
    expect(extractEngineArtifactRoot('/home/u/.claude/.aws/plan.md')).toBeNull();
  });

  it('应用受管目录：remote-uploads / remote-attachments / pasted 各自收敛', () => {
    expect(extractEngineArtifactRoot('/home/u/.config/CyberSlots/remote-uploads/u1/a.md')).toBe(
      '/home/u/.config/CyberSlots/remote-uploads',
    );
    expect(extractEngineArtifactRoot('/home/u/.config/CyberSlots/remote-attachments/u1/a.md')).toBe(
      '/home/u/.config/CyberSlots/remote-attachments',
    );
    expect(extractEngineArtifactRoot('/home/u/.config/CyberSlots/pasted/a.md')).toBe(
      '/home/u/.config/CyberSlots/pasted',
    );
  });

  it('`.env.*` / `.credentials*` 前缀与私钥类扩展名拦截', () => {
    expect(extractEngineArtifactRoot('/home/u/.claude/sub/.env.local')).toBeNull();
    expect(extractEngineArtifactRoot('/home/u/.claude/sub/.credentials-old.md')).toBeNull();
    expect(extractEngineArtifactRoot('/home/u/.claude/sub/a.key')).toBeNull();
    expect(extractEngineArtifactRoot('/home/u/.claude/sub/a.pem')).toBeNull();
  });
});

describe('markdownUrlTransform / fileUrlFromPath — 本地链接的协议与 URL 形态', () => {
  it('只拦危险协议（含控制字符混淆），其余原样透传', () => {
    expect(markdownUrlTransform('/abs/a.md')).toBe('/abs/a.md');
    expect(markdownUrlTransform('D:/a.html')).toBe('D:/a.html');
    expect(markdownUrlTransform('javascript:alert(1)')).toBe('');
    expect(markdownUrlTransform('java\nscript:alert(1)')).toBe('');
    expect(markdownUrlTransform('data:text/html,x')).toBe('');
  });

  it('POSIX / Windows / UNC / 相对路径编码为 file:// URL，`#`/`?` 转义且后缀原样', () => {
    expect(fileUrlFromPath('/a/b c.html')).toBe('file:///a/b%20c.html');
    expect(fileUrlFromPath('D:\\a\\b.html')).toBe('file:///D:/a/b.html');
    expect(fileUrlFromPath('\\\\srv\\share\\a.html')).toBe('file://srv/share/a.html');
    expect(fileUrlFromPath('a/b.html')).toBe('file:///a/b.html');
    expect(fileUrlFromPath('/a/note#1.md')).toBe('file:///a/note%231.md');
    expect(fileUrlFromPath('/a/b.pdf', '?page=2')).toBe('file:///a/b.pdf?page=2');
  });

  it('filePathFromFileUrl：把 file:// URL 还原为本地路径并剥离 query/hash', () => {
    expect(filePathFromFileUrl('file:///a/b%20c.html?x=1#top')).toBe('/a/b c.html');
    expect(filePathFromFileUrl('file:///D:/a/note%231.md#L3')).toBe('D:/a/note#1.md');
    expect(filePathFromFileUrl('file://srv/share/a.html')).toBe('//srv/share/a.html');
    expect(filePathFromFileUrl('https://example.com/a.html')).toBeNull();
  });
});

describe('localLinks 解析边界（覆盖率补强）', () => {
  it('畸形百分号编码不抛错（回落原串解析）', () => {
    expect(parseLocalFileHref('/a/b%ZZ.md')?.path).toBe('/a/b%ZZ.md');
  });

  it('行号区间 / 行列后缀归一，rawReference 带上位置', () => {
    expect(parseLocalFileHref('/a/x.md#L1-L10')).toMatchObject({ path: '/a/x.md', line: 1, endLine: 10 });
    const col = parseLocalFileHref('/a/x.ts:12:7');
    expect(col).toMatchObject({ path: '/a/x.ts', line: 12, column: 7 });
    expect(col?.rawReference).toBe('/a/x.ts:12:7');
    // 区间后缀经 resolveRelativeSiblingPath 保留为 `#L1-L10`
    expect(resolveRelativeSiblingPath('/b/plan.md', './a.md#L1-L10')).toBe('/b/a.md#L1-L10');
  });

  it('空路径 / 超长基名拒绝', () => {
    expect(parseLocalFileHref('#L5')).toBeNull();
    expect(parseLocalFileHref('/a/' + 'x'.repeat(300) + '.md')).toBeNull();
  });

  it('相对路径开头的 `..` 不折叠越界（isPathInside）', () => {
    expect(isPathInside('../a', 'x')).toBe(false);
  });
});

describe('Markdown 文件预览链接与图片解析（resolveMdLinkHref / resolveMdImageSource / 缓存）', () => {
  it('resolveRelativeSiblingPath 折叠子目录中的 `..` 与 `.` 段，且不越过根', () => {
    expect(resolveRelativeSiblingPath('/repo/docs/guide.md', '../README.md')).toBe('/repo/README.md');
    expect(resolveRelativeSiblingPath('D:\\repo\\docs\\guide.md', '..\\README.md')).toBe('D:\\repo\\README.md');
    expect(resolveRelativeSiblingPath('/README.md', '../etc/a.md')).toBe('/etc/a.md');
  });

  it('resolveMdLinkHref 在工作区内对 ./ 与 ../ 显式相对链接按文档所在目录解析', () => {
    expect(resolveMdLinkHref('/repo/docs/guide.md', './README.zh-CN.md', false)).toBe('/repo/docs/README.zh-CN.md');
    expect(resolveMdLinkHref('/repo/docs/guide.md', '../README.md', false)).toBe('/repo/README.md');
    expect(resolveMdLinkHref('/repo/docs/guide.md', 'src/index.ts', false)).toBe('src/index.ts');
    expect(resolveMdLinkHref('/repo/docs/guide.md', 'notes.txt', true)).toBe('/repo/docs/notes.txt');
    expect(resolveMdLinkHref('/repo/README.md', 'https://example.com', false)).toBe('https://example.com');
  });

  it('resolveMdImageSource 区分远端 / 本地相对 / 危险协议', () => {
    expect(resolveMdImageSource('/repo/README.md', 'https://img.shields.io/badge/a.svg')).toEqual({
      kind: 'remote',
      url: 'https://img.shields.io/badge/a.svg',
    });
    expect(resolveMdImageSource('/repo/README.md', 'blob:https://app/1')).toEqual({
      kind: 'remote',
      url: 'blob:https://app/1',
    });
    expect(resolveMdImageSource('/repo/README.md', 'resources/icon.png')).toEqual({
      kind: 'local',
      url: '/repo/resources/icon.png',
    });
    expect(resolveMdImageSource('/repo/docs/guide.md', '../resources/icon.png?raw=1#top')).toEqual({
      kind: 'local',
      url: '/repo/resources/icon.png',
    });
    expect(resolveMdImageSource('D:\\repo\\README.md', 'docs/images/a.png')).toEqual({
      kind: 'local',
      url: 'D:\\repo\\docs\\images\\a.png',
    });
    expect(resolveMdImageSource('/README.md', 'resources/icon.png')).toEqual({
      kind: 'local',
      url: '/resources/icon.png',
    });
    expect(resolveMdImageSource('/repo/README.md', 'file:///repo/a%20b.png')).toEqual({
      kind: 'local',
      url: '/repo/a b.png',
    });
    expect(resolveMdImageSource('/repo/README.md', 'javascript:alert(1)').kind).toBe('blocked');
    expect(resolveMdImageSource('/repo/README.md', 'java\nscript:alert(1)').kind).toBe('blocked');
    expect(resolveMdImageSource('/repo/README.md', 'data:image/png;base64,AAA').kind).toBe('blocked');
    expect(resolveMdImageSource('/repo/README.md', '#anchor').kind).toBe('blocked');
    expect(resolveMdImageSource('/repo/README.md', '').kind).toBe('blocked');
  });

  it('isPathAllowedForMdImage 拦截越界路径，工作区内与独立文档各守其界', () => {
    expect(isPathAllowedForMdImage('/repo/resources/icon.png', '/repo/README.md', ['/repo'])).toBe(true);
    expect(isPathAllowedForMdImage('/etc/passwd.png', '/repo/README.md', ['/repo'])).toBe(false);
    expect(isPathAllowedForMdImage('/tmp/sub/a.png', '/tmp/doc.md', [])).toBe(true);
    expect(isPathAllowedForMdImage('/etc/a.png', '/tmp/doc.md', [])).toBe(false);
  });

  it('createBoundedAsyncCache 并发去重、LRU 淘汰及 null/reject 不脏缓存', async () => {
    const cache = createBoundedAsyncCache<string | null>(2);
    let calls = 0;
    const [a1, a2] = await Promise.all([
      cache.getOrLoad('k1', async () => {
        calls += 1;
        return 'v1';
      }),
      cache.getOrLoad('k1', async () => {
        calls += 1;
        return 'v1-dup';
      }),
    ]);
    expect(a1).toBe('v1');
    expect(a2).toBe('v1');
    expect(calls).toBe(1);

    // null 结果自动清出缓存，下次允许重试
    expect(await cache.getOrLoad('nullKey', async () => null)).toBeNull();
    expect(await cache.getOrLoad('nullKey', async () => 'recovered')).toBe('recovered');

    // 超过容量 2 时淘汰最老项
    await cache.getOrLoad('k2', async () => 'v2');
    await cache.getOrLoad('k3', async () => 'v3');
    let reloaded = false;
    await cache.getOrLoad('nullKey', async () => {
      reloaded = true;
      return 'v-again';
    });
    expect(reloaded).toBe(true);
  });
});
