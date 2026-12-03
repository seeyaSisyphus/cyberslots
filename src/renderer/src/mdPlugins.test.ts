import { describe, it, expect } from 'vitest';
import React from 'react';
import ReactDOMServer from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import { defaultRemarkPlugins, defaultRehypePlugins, filePreviewRehypePlugins } from './mdPlugins';

describe('Markdown LaTeX 公式渲染支持', () => {
  it('正确渲染行内 LaTeX 公式 ($...$)', () => {
    const text = '精准居中校准落地 ($S_{\\text{left}} \\equiv S_{\\text{right}}$)';
    const el = React.createElement(ReactMarkdown, {
      remarkPlugins: defaultRemarkPlugins,
      rehypePlugins: defaultRehypePlugins,
    }, text);
    const html = ReactDOMServer.renderToStaticMarkup(el);

    expect(html).toContain('class="katex"');
    expect(html).toContain('class="katex-mathml"');
    expect(html).toContain('class="katex-html"');
    expect(html).toContain('S');
    expect(html).toContain('left');
    expect(html).toContain('right');
    // 不应出现原始裸露的 LaTeX 源码
    expect(html).not.toContain('$S_{\\text{left}}');
  });

  it('正确渲染标准独立块级公式 ($$\\n...\\n$$)', () => {
    const text = '公式如下：\n\n$$\nE = mc^2\n$$\n\n结束';
    const el = React.createElement(ReactMarkdown, {
      remarkPlugins: defaultRemarkPlugins,
      rehypePlugins: defaultRehypePlugins,
    }, text);
    const html = ReactDOMServer.renderToStaticMarkup(el);

    expect(html).toContain('class="katex-display"');
    expect(html).toContain('class="katex"');
    expect(html).not.toContain('$$');
  });

  it('正确识别并提升同一行内的双美元符号公式 (：$$...$$) 为 display math', () => {
    const text = '校准后的恒定三段等间距律：$$\\text{[输入框边框]} \\xrightarrow{\\mathbf{16.25px}} \\text{[引擎图标]}$$';
    const el = React.createElement(ReactMarkdown, {
      remarkPlugins: defaultRemarkPlugins,
      rehypePlugins: defaultRehypePlugins,
    }, text);
    const html = ReactDOMServer.renderToStaticMarkup(el);

    // 应该被提升为 katex-display 以保证居中与横向静默滚动
    expect(html).toContain('class="katex-display"');
    expect(html).toContain('class="katex"');
    expect(html).not.toContain('$$');
  });

  it('正确渲染用户截图中出现的复杂推导公式', () => {
    const text = '$$11.75\\text{px} + \\text{间距} + 8.75\\text{px} = 16.0\\text{px} \\implies \\text{间距} = 16.0 - 20.5 = \\mathbf{-4.5\\text{px}} \\approx \\mathbf{-4\\text{px}}; (\\text{-ml-1})$$';
    const el = React.createElement(ReactMarkdown, {
      remarkPlugins: defaultRemarkPlugins,
      rehypePlugins: defaultRehypePlugins,
    }, text);
    const html = ReactDOMServer.renderToStaticMarkup(el);

    expect(html).toContain('class="katex"');
    expect(html).toContain('间距');
    expect(html).toContain('px');
  });

  it('语法错误公式在非严格模式下容错渲染不抛错 (throwOnError: false)', () => {
    const text = '非标准或残缺公式：$\\invalidCommand{test}$ 依然能安全回退渲染';
    expect(() => {
      const el = React.createElement(ReactMarkdown, {
        remarkPlugins: defaultRemarkPlugins,
        rehypePlugins: defaultRehypePlugins,
      }, text);
      ReactDOMServer.renderToStaticMarkup(el);
    }).not.toThrow();
  });

  it('代码块与行内代码与 LaTeX 公式混排互不影响', () => {
    const text = '行内代码 `index.css` 与公式 $E=mc^2$ 以及代码块：\n\n```ts\nconst val = "$notMath$";\n```';
    const el = React.createElement(ReactMarkdown, {
      remarkPlugins: defaultRemarkPlugins,
      rehypePlugins: defaultRehypePlugins,
    }, text);
    const html = ReactDOMServer.renderToStaticMarkup(el);

    expect(html).toContain('class="katex"');
    expect(html).toContain('<code class="language-ts">');
    expect(html).toContain('$notMath$');
  });
});

describe('文件预览安全 HTML 管线（filePreviewRehypePlugins）', () => {
  it('把 README 顶部 <div align="center"> / <table> / <details> 渲染为真实 HTML 元素，而非源码文本', () => {
    const readmeTop = [
      '<div align="center">',
      '  <img src="resources/icon.png" alt="CyberSlots" width="80" height="80" />',
      '  <h1>CyberSlots</h1>',
      '  <p><strong>One desktop &amp; mobile workbench</strong></p>',
      '  <p><a href="./README.zh-CN.md">简体中文</a></p>',
      '</div>',
      '',
      '---',
      '',
      '## Highlights',
      '',
      '<table><tr><td align="center" width="50%"><sub><strong>Caption</strong></sub></td></tr></table>',
      '<details><summary>More</summary><p>Detail body</p></details>',
    ].join('\n');

    const html = ReactDOMServer.renderToStaticMarkup(
      React.createElement(
        ReactMarkdown,
        { remarkPlugins: defaultRemarkPlugins, rehypePlugins: filePreviewRehypePlugins },
        readmeTop,
      ),
    );

    expect(html).toContain('<div align="center">');
    expect(html).toContain('<h1>CyberSlots</h1>');
    expect(html).toContain('<img src="resources/icon.png" alt="CyberSlots" width="80" height="80"/>');
    expect(html).toContain('One desktop &amp; mobile workbench');
    expect(html).toContain('<a href="./README.zh-CN.md">简体中文</a>');
    expect(html).toContain('<h2>Highlights</h2>');
    expect(html).toContain('<td width="50%" style="text-align:center">');
    expect(html).toContain('<details><summary>More</summary>');
    expect(html).not.toContain('&lt;div align=&quot;center&quot;&gt;');
  });

  it('剥离 <script>/<style>/on* 事件与 javascript:/data: 危险协议，且模型正文默认管线仍不渲染 HTML', () => {
    const xss = [
      '<div align="center" onclick="alert(1)">ok</div>',
      '<script>window.__xss=1</script>',
      '<style>body{display:none}</style>',
      '<img src="x.png" onerror="alert(2)" />',
      '<a href="javascript:alert(3)">bad</a>',
    ].join('\n');

    const previewHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(
        ReactMarkdown,
        { remarkPlugins: defaultRemarkPlugins, rehypePlugins: filePreviewRehypePlugins },
        xss,
      ),
    );
    expect(previewHtml).toContain('<div align="center">ok</div>');
    expect(previewHtml).not.toContain('<script');
    expect(previewHtml).not.toContain('__xss');
    expect(previewHtml).not.toContain('<style');
    expect(previewHtml).not.toContain('display:none');
    expect(previewHtml).not.toContain('onclick');
    expect(previewHtml).not.toContain('onerror');
    expect(previewHtml).not.toContain('javascript:');

    // 模型正文 defaultRehypePlugins 仍把原始 HTML 作为普通文本显示（不注入 DOM）
    const proseHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(
        ReactMarkdown,
        { remarkPlugins: defaultRemarkPlugins, rehypePlugins: defaultRehypePlugins },
        '<div align="center">ok</div>',
      ),
    );
    expect(proseHtml).toContain('&lt;div align=&quot;center&quot;&gt;');
  });

  it('先清洗再 KaTeX：行内公式与 $$ display 公式仍正常渲染', () => {
    const text = '说明：$$E=mc^2$$ 与 $a+b$';
    const html = ReactDOMServer.renderToStaticMarkup(
      React.createElement(
        ReactMarkdown,
        { remarkPlugins: defaultRemarkPlugins, rehypePlugins: filePreviewRehypePlugins },
        text,
      ),
    );
    expect(html).toContain('class="katex-display"');
    expect(html).toContain('class="katex"');
  });
});
