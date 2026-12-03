import { describe, it, expect } from 'vitest';
import React from 'react';
import ReactDOMServer from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import { defaultRemarkPlugins, defaultRehypePlugins, filePreviewRehypePlugins } from './mdPlugins';

describe('移动端 Markdown LaTeX 公式渲染支持', () => {
  it('移动端正确渲染行内 LaTeX 公式 ($...$)', () => {
    const text = '精准居中校准落地 ($S_{\\text{left}} \\equiv S_{\\text{right}}$)';
    const el = React.createElement(ReactMarkdown, {
      remarkPlugins: defaultRemarkPlugins,
      rehypePlugins: defaultRehypePlugins,
    }, text);
    const html = ReactDOMServer.renderToStaticMarkup(el);

    expect(html).toContain('class="katex"');
    expect(html).toContain('class="katex-mathml"');
    expect(html).toContain('class="katex-html"');
    expect(html).not.toContain('$S_{\\text{left}}');
  });

  it('移动端正确识别双美元公式并提升为 display math', () => {
    const text = '恒定三段等间距律：$$\\text{[输入框边框]} \\xrightarrow{\\mathbf{16.25px}} \\text{[引擎图标]}$$';
    const el = React.createElement(ReactMarkdown, {
      remarkPlugins: defaultRemarkPlugins,
      rehypePlugins: defaultRehypePlugins,
    }, text);
    const html = ReactDOMServer.renderToStaticMarkup(el);

    expect(html).toContain('class="katex-display"');
    expect(html).toContain('class="katex"');
  });

  it('移动端用户截图中的复杂多符号公式正常渲染', () => {
    const text = '$$11.75\\text{px} + \\text{间距} + 8.75\\text{px} = 16.0\\text{px} \\implies \\text{间距} = 16.0 - 20.5 = \\mathbf{-4.5\\text{px}} \\approx \\mathbf{-4\\text{px}}; (\\text{-ml-1})$$';
    const el = React.createElement(ReactMarkdown, {
      remarkPlugins: defaultRemarkPlugins,
      rehypePlugins: defaultRehypePlugins,
    }, text);
    const html = ReactDOMServer.renderToStaticMarkup(el);

    expect(html).toContain('class="katex"');
    expect(html).toContain('间距');
  });
});

describe('移动端文件预览安全 HTML 管线（filePreviewRehypePlugins）', () => {
  it('把 README 顶部 <div align="center"> / <table> / <details> 渲染为真实 HTML 元素并拦截 XSS', () => {
    const readmeTop = [
      '<div align="center">',
      '  <img src="resources/icon.png" alt="CyberSlots" width="80" height="80" />',
      '  <h1>CyberSlots</h1>',
      '  <a href="./README.zh-CN.md">简体中文</a>',
      '</div>',
      '<script>alert(1)</script>',
      '<img src="a.png" onerror="alert(2)" />',
      '',
      '公式：$$E=mc^2$$',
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
    expect(html).toContain('<a href="./README.zh-CN.md">简体中文</a>');
    expect(html).not.toContain('&lt;div align=&quot;center&quot;&gt;');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('onerror');
    expect(html).toContain('class="katex-display"');

    // 默认管线（模型气泡）保持不渲染内嵌 HTML
    const prose = ReactDOMServer.renderToStaticMarkup(
      React.createElement(
        ReactMarkdown,
        { remarkPlugins: defaultRemarkPlugins, rehypePlugins: defaultRehypePlugins },
        '<div align="center">hi</div>',
      ),
    );
    expect(prose).toContain('&lt;div align=&quot;center&quot;&gt;');
  });
});
