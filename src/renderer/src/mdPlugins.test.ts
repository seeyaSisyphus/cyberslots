import { describe, it, expect } from 'vitest';
import React from 'react';
import ReactDOMServer from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import { defaultRemarkPlugins, defaultRehypePlugins } from './mdPlugins';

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
