/**
 * htmlPreview 单测（共享真源 src/shared/htmlPreview.ts）：
 * 覆盖三态分类（document / fragment / none）、CSP 策略矩阵、文档注入位置、
 * 片段脚手架、导出与文件名 slug，以及主题色注入防护。
 *
 * 契约要点：分类器宁可少判（具名语言非 html 一律 none），CSP 在 stream 期
 * 恒 nonce-only、final+run 恒无 nonce（带 nonce 会让 'unsafe-inline' 失效）。
 */

import { describe, expect, it } from 'vitest';

import {
  buildHtmlExport,
  buildPreviewCsp,
  buildPreviewDocument,
  classifyHtmlFence,
  suggestHtmlFilename,
} from './htmlPreview';

/** 一份规整的完整文档。 */
const DOC = '<!doctype html>\n<html lang="zh-CN">\n<head><meta charset="utf-8"><title>演示</title></head>\n<body><h1>你好</h1></body>\n</html>';

/** 测试用渲染策略。 */
const POLICY_RUN = { scripts: 'run', external: 'block', eval: false } as const;

describe('classifyHtmlFence — 三态分类', () => {
  it('完整文档（doctype+html+head+body）→ document/high', () => {
    const info = classifyHtmlFence(DOC, 'html');
    expect(info.kind).toBe('document');
    expect(info.confidence).toBe('high');
    expect(info.lang).toBe('html');
    expect(info.signals).toEqual({ doctype: true, htmlTag: true, closingHtml: true, headOrBody: true });
    expect(info.length).toBe(DOC.length);
  });

  it('lang 别名归一化（language-HTML / text/html / htm / xhtml）→ html', () => {
    for (const lang of ['language-HTML', 'text/html', 'htm', 'XHTML', ' html5 ']) {
      const info = classifyHtmlFence('<div>x</div>', lang);
      expect(info.lang).toBe('html');
      expect(info.kind).toBe('fragment');
    }
  });

  it('只有 <div>…</div> → fragment', () => {
    const info = classifyHtmlFence('<div class="a">内容</div>', 'html');
    expect(info.kind).toBe('fragment');
    expect(info.signals.doctype).toBe(false);
    expect(info.signals.htmlTag).toBe(false);
  });

  it('<style>+<script> 片段 → fragment 且 needs.inlineScripts=true', () => {
    const info = classifyHtmlFence('<style>body{color:red}</style>\n<script>alert(1)</script>', 'html');
    expect(info.kind).toBe('fragment');
    expect(info.needs.inlineScripts).toBe(true);
  });

  it('具名语言 tsx / vue / svelte / xml 即使正文含 <div> 也 → none', () => {
    for (const lang of ['tsx', 'vue', 'svelte', 'xml']) {
      const info = classifyHtmlFence('<div>看起来像 HTML</div>', lang);
      expect(info.kind).toBe('none');
      expect(info.confidence).toBe('low');
    }
  });

  it('lang 空 + doctype → 嗅探命中（最高 medium，绝不 high）', () => {
    const full = classifyHtmlFence('<!doctype html><html><body></body></html>');
    expect(full.kind).toBe('document');
    expect(full.confidence).toBe('medium');
    // 只有 doctype、结构分不足 4：降为 low
    expect(classifyHtmlFence('<!doctype html>').kind).toBe('document');
    expect(classifyHtmlFence('<!doctype html>').confidence).toBe('low');
  });

  it('lang 空 + <div> → none（不猜）', () => {
    expect(classifyHtmlFence('<div>片段</div>').kind).toBe('none');
  });

  it('大小写 / BOM / 前导注释 / 前导空格的 doctype 变体都能认出文档', () => {
    const variants = [
      '<!DOCTYPE HTML>\n<html><head></head><body></body></html>',
      '\uFEFF<!doctype html>\n<html><head></head><body></body></html>',
      '<!-- 生成说明 -->\n<!doctype html>\n<html><head></head><body></body></html>',
      '\n\n   <!DoCtYpE hTmL>\n<HTML><HEAD></HEAD><BODY></BODY></HTML>',
    ];
    for (const v of variants) {
      const info = classifyHtmlFence(v, 'html');
      expect(info.kind).toBe('document');
      expect(info.signals.doctype).toBe(true);
    }
  });

  it('未闭合围栏 streaming=true 原样透传', () => {
    const info = classifyHtmlFence('<div class="a">', 'html', true);
    expect(info.streaming).toBe(true);
    expect(info.kind).toBe('fragment');
    expect(classifyHtmlFence('<div></div>', 'html').streaming).toBe(false);
  });

  it('externalRefs 去重计数，http:// 也计入 needs', () => {
    const info = classifyHtmlFence(
      [
        '<link rel="stylesheet" href="https://a.com/x.css">',
        '<link rel="stylesheet" href="https://a.com/x.css">',
        '<img src="http://insecure.example/p.png">',
        '<style>@import url("https://b.com/imp.css"); .x{background:url(https://c.com/bg.png)}</style>',
      ].join('\n'),
      'html',
    );
    // https://a.com/x.css 去重后只算一次：a.css + http 图 + b.css + c.png = 4
    expect(info.needs.externalRefs).toBe(4);
  });

  it('evalRisk 命中 eval( 与 new Function(', () => {
    expect(classifyHtmlFence('<div></div><script>eval("1")</script>', 'html').needs.evalRisk).toBe(true);
    expect(classifyHtmlFence('<div></div><script>new Function("1")</script>', 'html').needs.evalRisk).toBe(true);
    expect(classifyHtmlFence('<div></div><script>const a=1</script>', 'html').needs.evalRisk).toBe(false);
  });
});

describe('buildPreviewCsp — 策略矩阵', () => {
  it('streaming 恒 nonce-only（作者脚本被挡，external 只影响资源指令）', () => {
    const run = buildPreviewCsp({ scripts: 'run', external: 'allow', eval: true }, 'streaming', 'cs-abc');
    const blocked = buildPreviewCsp({ scripts: 'block', external: 'allow', eval: true }, 'streaming', 'cs-abc');
    for (const csp of [run, blocked]) {
      expect(csp).toContain("script-src 'nonce-cs-abc'");
      // script-src 里不出现 unsafe-inline（style-src 的 'unsafe-inline' 是预期基线）
      expect(csp.split('script-src ')[1]).not.toContain('unsafe-inline');
      expect(csp).not.toContain('unsafe-eval');
      // 流式期 script-src 自身绝不带远端脚本源
      expect(csp.split('script-src ')[1]).not.toContain('https:');
    }
    // external=block 的流式串里没有任何远端源
    expect(buildPreviewCsp({ scripts: 'run', external: 'block', eval: false }, 'streaming', 'cs-abc')).not.toContain('https:');
  });

  it('final + run → unsafe-inline（无 nonce）且 external 含 https:', () => {
    const csp = buildPreviewCsp({ scripts: 'run', external: 'allow', eval: true }, 'final', 'cs-abc');
    expect(csp).toContain("script-src 'unsafe-inline' https: 'unsafe-eval'");
    expect(csp).not.toContain('nonce-');
    expect(csp).toContain('img-src data: blob: https:');
    expect(csp).toContain('connect-src https:');
  });

  it('final + block → nonce-only（script-src 无 unsafe-inline）', () => {
    const csp = buildPreviewCsp({ scripts: 'block', external: 'block', eval: false }, 'final', 'cs-abc');
    expect(csp).toContain("script-src 'nonce-cs-abc'");
    expect(csp.split('script-src ')[1]).not.toContain('unsafe-inline');
  });

  it('external=block 时整串 CSP 不含任何 https:', () => {
    for (const mode of ['streaming', 'final'] as const) {
      expect(buildPreviewCsp({ scripts: 'run', external: 'block', eval: true }, mode, 'cs-x')).not.toContain('https:');
    }
  });

  it('基线指令齐备且 http:/ws: 永不出现', () => {
    const csp = buildPreviewCsp({ scripts: 'run', external: 'allow', eval: true }, 'final', 'cs-x');
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).toContain("frame-src 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).not.toContain('http:');
    expect(csp).not.toContain('ws:');
  });
});

describe('buildPreviewDocument — 文档注入', () => {
  it('有 head → 紧跟 <head> 之后注入 CSP meta 与 runtime', () => {
    const info = classifyHtmlFence(DOC, 'html');
    // block 策略（静态快照）：CSP 与 runtime 都走 nonce
    const out = buildPreviewDocument({ raw: DOC, info, mode: 'final', policy: { ...POLICY_RUN, scripts: 'block' }, nonce: 'cs-fixed' });
    expect(out.nonce).toBe('cs-fixed');
    expect(out.csp).toContain("'nonce-cs-fixed'");
    expect(out.html).toContain('<script nonce="cs-fixed">');
    expect(out.html.includes('<head><meta http-equiv="Content-Security-Policy"')).toBe(true);
    expect(out.html).toContain('<title>演示</title>');
    // 原文其余部分保真（仅插入注入片段）
    const stripped = out.html.replace(/<meta http-equiv="Content-Security-Policy"[\s\S]*?<\/script>/, '');
    expect(stripped).toBe(DOC);
  });

  it('有 html 无 head → 自建 head 承载注入', () => {
    const raw = '<!doctype html><html><body><p>x</p></body></html>';
    const info = classifyHtmlFence(raw, 'html');
    const out = buildPreviewDocument({ raw, info, mode: 'final', policy: POLICY_RUN, nonce: 'cs-2' });
    expect(out.html).toContain('<html><head><meta http-equiv="Content-Security-Policy"');
    expect(out.html.slice(out.html.indexOf('<body>'))).toContain('<p>x</p>');
  });

  it('既无 head 也无 html → 片段脚手架兜底（注入在 head 内）', () => {
    const raw = '<p>裸片段</p>';
    const info = classifyHtmlFence(raw, 'html');
    const out = buildPreviewDocument({ raw, info, mode: 'final', policy: POLICY_RUN, nonce: 'cs-3' });
    expect(out.html.startsWith('<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"')).toBe(true);
    expect(out.html).toContain('<p>裸片段</p>');
  });

  it('kind=none → 抛 not previewable', () => {
    const info = classifyHtmlFence('const a = 1;', 'ts');
    expect(() => buildPreviewDocument({ raw: 'const a = 1;', info, mode: 'final', policy: POLICY_RUN })).toThrow('not previewable');
  });

  it('未传 nonce 时自动生成 cs- 前缀唯一值', () => {
    const info = classifyHtmlFence(DOC, 'html');
    const a = buildPreviewDocument({ raw: DOC, info, mode: 'final', policy: POLICY_RUN });
    const b = buildPreviewDocument({ raw: DOC, info, mode: 'final', policy: POLICY_RUN });
    expect(a.nonce.startsWith('cs-')).toBe(true);
    expect(a.nonce).not.toBe(b.nonce);
    // final+run 的 CSP 走 unsafe-inline，nonce 只出现在 CSP 串里（不落到 script 标签）
    expect(a.csp).toContain("'unsafe-inline'");
    expect(a.html).not.toContain('nonce="');
  });
});

describe('buildPreviewDocument — 片段脚手架', () => {
  it('含 CSP meta + runtime + 基础样式', () => {
    const raw = '<div class="card">卡片</div>';
    const info = classifyHtmlFence(raw, 'html');
    const out = buildPreviewDocument({ raw, info, mode: 'final', policy: POLICY_RUN, nonce: 'cs-frag' });
    expect(out.html.startsWith('<!doctype html><html><head><meta charset="utf-8">')).toBe(true);
    expect(out.html).toContain('<meta http-equiv="Content-Security-Policy"');
    expect(out.html).toContain('name="viewport"');
    expect(out.html).toContain('font-family:-apple-system');
    expect(out.html).toContain('body class="cs-frag"');
    expect(out.html).toContain('<script>');
    expect(out.html).toContain('<div class="card">卡片</div>');
    expect(out.csp).toContain("default-src 'none'");
  });

  it('恶意 theme 颜色被回落为缺省（不进 <style>）', () => {
    const raw = '<div>x</div>';
    const info = classifyHtmlFence(raw, 'html');
    const evil = buildPreviewDocument({
      raw,
      info,
      mode: 'final',
      policy: POLICY_RUN,
      nonce: 'cs-evil',
      theme: { mode: 'dark', background: 'red;}</style><script>alert(1)</script>', foreground: 'url(javascript:1)' },
    });
    expect(evil.html).not.toContain('alert(1)');
    expect(evil.html).toContain('background:#0f1117;color:#f1f5f9');
    const light = buildPreviewDocument({
      raw,
      info,
      mode: 'final',
      policy: POLICY_RUN,
      nonce: 'cs-ok',
      theme: { mode: 'light', background: '#ffffff', foreground: 'rgb(31, 35, 40)' },
    });
    expect(light.html).toContain('background:#ffffff;color:rgb(31, 35, 40)');
  });

  it('runtime 的 </script> 不会提前闭合外层（script 标签数正确）', () => {
    const info = classifyHtmlFence('<div>x</div>', 'html');
    const out = buildPreviewDocument({ raw: '<div>x</div>', info, mode: 'final', policy: POLICY_RUN, nonce: 'cs-tags' });
    const openCount = (out.html.match(/<script[\s>]/g) ?? []).length;
    const closeCount = (out.html.match(/<\/script>/g) ?? []).length;
    expect(openCount).toBe(1);
    expect(closeCount).toBe(1);
    // runtime 内部字符串不会把宿主文档撕开
    expect(out.html.endsWith('</body></html>')).toBe(true);
  });

  it('流式文档注入带 nonce 的 runtime，且 CSP 只用 nonce', () => {
    const raw = '<!doctype html><html><head></head><body><script>alert(1)</script></body></html>';
    const info = classifyHtmlFence(raw, 'html', true);
    const out = buildPreviewDocument({ raw, info, mode: 'streaming', policy: POLICY_RUN, nonce: 'cs-live' });
    expect(out.csp).toContain("script-src 'nonce-cs-live'");
    expect(out.html).toContain('<script nonce="cs-live">');
    expect(out.html).toContain('<script>alert(1)</script>');
  });

  it('final + run 的 runtime 不带 nonce 属性（避免与 unsafe-inline 互斥）', () => {
    const info = classifyHtmlFence('<div>x</div>', 'html');
    const out = buildPreviewDocument({ raw: '<div>x</div>', info, mode: 'final', policy: POLICY_RUN, nonce: 'cs-r' });
    expect(out.html).toContain('<script>');
    expect(out.html).not.toContain('nonce="cs-r"');
  });
});

describe('buildHtmlExport', () => {
  it('document 原样导出 + 署名注释', () => {
    const info = classifyHtmlFence(DOC, 'html');
    const out = buildHtmlExport(DOC, info);
    expect(out.startsWith('<!-- exported by CyberSlots -->')).toBe(true);
    expect(out).toContain(DOC);
  });

  it('fragment 包脚手架但不注入 CSP / runtime', () => {
    const info = classifyHtmlFence('<div>x</div>', 'html');
    const out = buildHtmlExport('<div>x</div>', info);
    expect(out.startsWith('<!doctype html>')).toBe(true);
    expect(out).toContain('<div>x</div>');
    expect(out).not.toContain('Content-Security-Policy');
    expect(out).not.toContain('<script');
  });
});

describe('预览文档 — 应用滚动条注入（跨文档不继承）', () => {
  it('document：注入应用滚动条样式表 + 墨色/画布色探针，且位置在作者样式之前', () => {
    const raw =
      '<!doctype html><html><head><title>t</title><style>body{color:#111}</style></head><body>x</body></html>';
    const info = classifyHtmlFence(raw, 'html');
    const out = buildPreviewDocument({ raw, info, mode: 'final', policy: POLICY_RUN, nonce: 'cs-scroll' });
    // 与应用主界面同源的形状（4px 纤细胶囊 + 画布色轨道 + 无箭头按钮）
    expect(out.html).toContain('::-webkit-scrollbar{width:4px;height:4px}');
    expect(out.html).toContain('::-webkit-scrollbar-track{background:var(--cs-scrollbar-track, transparent)}');
    expect(out.html).toContain('::-webkit-scrollbar-button{display:none;width:0;height:0}');
    expect(out.html).toContain('border-radius:9999px');
    // 滑块颜色走页面实测墨色，探不到时 CSS 回落 currentColor
    expect(out.html).toContain('color-mix(in srgb, var(--cs-scrollbar-ink, currentColor) 14%, transparent)');
    expect(out.html).toContain('document.documentElement.style.setProperty("--cs-scrollbar-ink",ink)');
    // 轨道铺实测画布色：滚动条槽区露的是宿主底色（预览 iframe 白底），
    // 不铺就会在深色文档右侧留一条白竖条。
    expect(out.html).toContain('document.documentElement.style.setProperty("--cs-scrollbar-track",track)');
    // 红线：带上标准属性会让 Chromium 在 Windows 退回系统原生粗边滚动条
    expect(out.html).not.toContain('scrollbar-width');
    expect(out.html).not.toContain('scrollbar-color');
    // 注入点在作者 <style> 之前 → 作者自己写的滚动条样式依旧优先（保真）
    expect(out.html.indexOf('::-webkit-scrollbar')).toBeLessThan(out.html.indexOf('<style>body{color:#111}</style>'));
  });

  it('fragment：脚手架同样带应用滚动条', () => {
    const info = classifyHtmlFence('<div>x</div>', 'html');
    const out = buildPreviewDocument({
      raw: '<div>x</div>',
      info,
      mode: 'final',
      policy: POLICY_RUN,
      nonce: 'cs-frag-scroll',
    });
    expect(out.html).toContain('::-webkit-scrollbar-thumb{background:color-mix');
    expect(out.html).toContain('setProperty("--cs-scrollbar-ink"');
    expect(out.html).toContain('setProperty("--cs-scrollbar-track"');
  });

  it('导出文件不带应用滚动条（用户自己的系统浏览器里保持原样）', () => {
    const info = classifyHtmlFence('<div>x</div>', 'html');
    const out = buildHtmlExport('<div>x</div>', info);
    expect(out).not.toContain('::-webkit-scrollbar');
    expect(out).not.toContain('--cs-scrollbar-ink');
    expect(out).not.toContain('--cs-scrollbar-track');
  });
});

describe('suggestHtmlFilename', () => {
  it('优先 title，非法字符与路径分隔符被清掉', () => {
    const raw = '<html><head><title>我的/报告:测试?v1</title></head><body></body></html>';
    const info = classifyHtmlFence(raw, 'html');
    expect(suggestHtmlFilename(raw, info)).toBe('我的-报告-测试-v1.html');
  });

  it('title 缺失时回落首个 h1', () => {
    const raw = '<!doctype html><html><body><h1>架构讲解</h1></body></html>';
    const info = classifyHtmlFence(raw, 'html');
    expect(suggestHtmlFilename(raw, info)).toBe('架构讲解.html');
  });

  it('都没有时：document 用 preview，fragment 用 fragment', () => {
    const rawDoc = '<!doctype html><html><body>x</body></html>';
    expect(suggestHtmlFilename(rawDoc, classifyHtmlFence(rawDoc, 'html'))).toBe('preview.html');
    const rawFrag = '<div>x</div>';
    expect(suggestHtmlFilename(rawFrag, classifyHtmlFence(rawFrag, 'html'))).toBe('fragment.html');
  });

  it('fallback 生效且中文完整保留、超长截断到 40 字符', () => {
    const raw = '<div>x</div>';
    const info = classifyHtmlFence(raw, 'html');
    expect(suggestHtmlFilename(raw, info, '自定义名字')).toBe('自定义名字.html');
    const long = '很长的中文标题' + '字'.repeat(60);
    const out = suggestHtmlFilename('<title>' + long + '</title>', classifyHtmlFence('<title>' + long + '</title>', 'html'));
    expect(out.endsWith('.html')).toBe(true);
    expect(out.length).toBeLessThanOrEqual(45);
  });

  it('恒以 .html 结尾（含空白/控制字符型标题）', () => {
    const raw = '<!-- c --><html><head><title>' + '\u0000  \t ' + '</title></head><body></body></html>';
    const info = classifyHtmlFence(raw, 'html');
    const out = suggestHtmlFilename(raw, info);
    expect(out.endsWith('.html')).toBe(true);
    expect(out.includes('\u0000')).toBe(false);
  });
});
