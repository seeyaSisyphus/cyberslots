/**
 * @vitest-environment jsdom
 *
 * 手机端 Markdown 本地文件链接渲染器（MobileMdLink）测试：
 *  - file:/盘符/相对路径命中 parseLocalFileHref → preventDefault + onOpenFile(path, target)；
 *  - http(s) 保持默认锚点行为（不拦截、不回调）；
 *  - javascript:/data: 被 markdownUrlTransform 清成空 href 且不崩。
 * 刻意走真实 ReactMarkdown + urlTransform 链路（而非裸渲染组件），守住
 * 「react-markdown v9 默认 urlTransform 会把 file:/盘符 href 清成空串」这个坑。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import ReactMarkdown from 'react-markdown';

import { MobileMdLink, type OpenLocalFile } from './MobileMdLink';
import { defaultRemarkPlugins, defaultRehypePlugins, markdownUrlTransform } from './mdPlugins';

async function renderMd(
  md: string,
  onOpenFile?: OpenLocalFile,
): Promise<{ host: HTMLDivElement; cleanup: () => Promise<void> }> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <ReactMarkdown
        remarkPlugins={defaultRemarkPlugins}
        urlTransform={markdownUrlTransform}
        rehypePlugins={defaultRehypePlugins}
        components={{ a: (props) => <MobileMdLink {...props} onOpenFile={onOpenFile} /> }}
      >
        {md}
      </ReactMarkdown>,
    );
  });
  return {
    host,
    cleanup: async () => {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    },
  };
}

function anchorOf(host: HTMLElement): HTMLAnchorElement {
  const el = host.querySelector('a');
  if (!el) throw new Error('未渲染出 anchor');
  return el;
}

/** 返回 dispatchEvent 结果：false = 事件默认行为被 preventDefault 拦下。 */
function click(el: Element): boolean {
  return el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
}

describe('MobileMdLink 手机端本地文件链接', () => {
  it('file:// 链接：href 放行、点击回调携带路径与行号、阻止默认跳转', async () => {
    const onOpenFile = vi.fn();
    const { host, cleanup } = await renderMd('[a](file:///D:/proj/src/a.ts:12)', onOpenFile);
    const el = anchorOf(host);
    expect(el.getAttribute('href')).toBe('file:///D:/proj/src/a.ts:12');
    expect(click(el)).toBe(false);
    expect(onOpenFile).toHaveBeenCalledTimes(1);
    expect(onOpenFile).toHaveBeenCalledWith(
      'D:/proj/src/a.ts',
      expect.objectContaining({ path: 'D:/proj/src/a.ts', line: 12 }),
    );
    await cleanup();
  });

  it('Windows 盘符链接：href 放行、点击回调携带路径、阻止默认跳转', async () => {
    const onOpenFile = vi.fn();
    const { host, cleanup } = await renderMd('[b](D:/proj/src/b.html)', onOpenFile);
    const el = anchorOf(host);
    expect(el.getAttribute('href')).toBe('D:/proj/src/b.html');
    expect(click(el)).toBe(false);
    expect(onOpenFile).toHaveBeenCalledWith('D:/proj/src/b.html', expect.objectContaining({ path: 'D:/proj/src/b.html' }));
    await cleanup();
  });

  it('相对路径链接：点击回调携带路径、阻止默认跳转（不再被当外链打开）', async () => {
    const onOpenFile = vi.fn();
    const { host, cleanup } = await renderMd('[c](src/a.ts:12)', onOpenFile);
    const el = anchorOf(host);
    expect(el.getAttribute('href')).toBe('src/a.ts:12');
    expect(click(el)).toBe(false);
    expect(onOpenFile).toHaveBeenCalledWith('src/a.ts', expect.objectContaining({ path: 'src/a.ts', line: 12 }));
    await cleanup();
  });

  it('扩展名白名单外的相对路径（无扩展名 / 未知扩展名）：拦下但不导航（不回调）', async () => {
    for (const md of ['[m](Makefile)', '[n](src/app.rb)', '[o](notes.ipynb)']) {
      const onOpenFile = vi.fn();
      const { host, cleanup } = await renderMd(md, onOpenFile);
      expect(click(anchorOf(host))).toBe(false);
      await cleanup();
      expect(onOpenFile).not.toHaveBeenCalled();
    }
  });

  it('空 href（被 urlTransform 清掉）与自定义协议：一律不导航、不回调，杜绝 PWA 整页刷新', async () => {
    const onOpenFile = vi.fn();
    const empty = await renderMd('[p]()', onOpenFile);
    expect(click(anchorOf(empty.host))).toBe(false);
    await empty.cleanup();
    // vscode://file/… 这类自定义协议由 @shared/localLinks 直接判为非本地文件引用。
    const custom = await renderMd('[q](vscode://file/D:/a.ts)', onOpenFile);
    expect(click(anchorOf(custom.host))).toBe(false);
    await custom.cleanup();
    expect(onOpenFile).not.toHaveBeenCalled();
  });

  it('页内锚点（#foo）保持默认行为（不被误拦）', async () => {
    const { host, cleanup } = await renderMd('[r](#section-1)');
    const ev = new MouseEvent('click', { bubbles: true, cancelable: true });
    anchorOf(host).dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
    await cleanup();
  });

  it('http(s)：保持默认锚点行为，不拦截、不回调', async () => {
    const onOpenFile = vi.fn();
    const { host, cleanup } = await renderMd('[e](https://example.com/doc)', onOpenFile);
    const el = anchorOf(host);
    expect(el.getAttribute('href')).toBe('https://example.com/doc');
    expect(el.getAttribute('target')).toBe('_blank');
    const ev = new MouseEvent('click', { bubbles: true, cancelable: true });
    el.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
    expect(onOpenFile).not.toHaveBeenCalled();
    await cleanup();
  });

  it('javascript:/data:：被 urlTransform 清成空 href 且渲染不崩、不回调', async () => {
    expect(markdownUrlTransform('javascript:alert(1)')).toBe('');
    expect(markdownUrlTransform('data:text/html,x')).toBe('');
    const onOpenFile = vi.fn();
    const first = await renderMd('[d](javascript:alert(1))', onOpenFile);
    expect(anchorOf(first.host).getAttribute('href')).toBe('');
    await first.cleanup();
    const second = await renderMd('[f](data:text/html,x)', onOpenFile);
    expect(anchorOf(second.host).getAttribute('href')).toBe('');
    await second.cleanup();
    expect(onOpenFile).not.toHaveBeenCalled();
  });
});
