/**
 * HtmlFilePreview 手机端 HTML 文件预览：srcdoc 管道 + 沙箱降级 + 超限兜底，
 * 另含 FilePreviewView（工作区文件查看器）对 .html 的预览入口接线。
 * @vitest-environment jsdom
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import HtmlFilePreview from './HtmlFilePreview';
import { FilePreviewView } from './FilePreviewView';
import { HTML_PREVIEW_LIMITS } from '@shared/htmlPreview';
import { useI18nStore, translate, type MobileMsgKey } from '../../i18n';
import { client, useRemoteStore } from '../../store/remoteStore';
import { useThemeStore } from '../../theme';
import type { PublicSettings } from '../../rpc/protocol';

// 沙箱探测真实实现是「不透明源里读 parent.document」的异步探测
// （见 ../htmlPreviewSandbox.ts）：单测按用例指定结果，true = 沙箱确被强制。
const probeState = vi.hoisted(() => ({ result: true }));
vi.mock('../htmlPreviewSandbox', () => ({
  SANDBOX_PROBE_SOURCE: 'cs-sandbox-probe',
  probeSandboxEnforced: () => Promise.resolve(probeState.result),
}));

/** i18n key -> 当前语言文案（与组件消费同一真源，文案改动不产生脱节假红）。 */
function label(key: string): string {
  return translate(key as MobileMsgKey);
}

const DOC =
  '<!doctype html><html><head><meta charset="utf-8"><title>报告</title></head>' +
  '<body><h1>Hello</h1><script>window.__ran = true;</script></body></html>';

/** 取 CSP 里的 script-src 指令（nonce / unsafe-inline 两种放行模型的唯一分界）。 */
function scriptSrcOf(doc: string): string {
  const csp = doc.split('<meta http-equiv="Content-Security-Policy" content="')[1]?.split('">')[0] ?? '';
  return csp.split('; ').find((part) => part.indexOf('script-src ') === 0) ?? '';
}

interface Mounted {
  host: HTMLElement;
  frame: () => HTMLIFrameElement | null;
  doc: () => string;
  unmount: () => Promise<void>;
}

async function mount(text: string, path = 'x/report.html'): Promise<Mounted> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(<HtmlFilePreview text={text} path={path} />);
  });
  // 沙箱探测是异步 promise：再冲一轮微任务，让 probed 状态落地后再断言。
  await act(async () => {});
  return {
    host,
    frame: () => host.querySelector('iframe'),
    doc: () => host.querySelector('iframe')?.getAttribute('srcdoc') ?? '',
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

function resetStores(): void {
  useI18nStore.setState({ locale: 'zh' });
  probeState.result = true;
  useRemoteStore.setState({ settings: { codeCollapseThreshold: 20 } as unknown as PublicSettings });
  useThemeStore.setState({ themeMode: 'light', effectiveTheme: 'light' });
}

describe('HtmlFilePreview 手机端 HTML 文件预览', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetStores();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('完整文档 + 沙箱探测通过：作者脚本放行（unsafe-inline），iframe 不含 allow-same-origin', async () => {
    const m = await mount(DOC);
    const frame = m.frame();
    expect(frame).toBeTruthy();
    expect(frame?.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame?.getAttribute('sandbox')).not.toContain('allow-same-origin');
    expect(frame?.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(frame?.getAttribute('title')).toBe('x/report.html');
    // 帧元素底色跟随预览主题（绝不白底）：滚动条槽区露的就是这层底色，
    // 白底会在深色文档右缘挂一条白竖条。
    expect(frame?.getAttribute('style') ?? '').toContain('background: var(--bg)');
    expect(frame?.getAttribute('style') ?? '').not.toContain('white');

    const doc = m.doc();
    expect(doc).toContain('<meta http-equiv="Content-Security-Policy"');
    expect(scriptSrcOf(doc)).toContain("'unsafe-inline'");
    expect(scriptSrcOf(doc)).not.toContain('nonce-');
    // 作者脚本原样保留（帧内可交互），且不出现静态降级提示
    expect(doc).toContain('window.__ran = true;');
    expect(m.host.textContent).not.toContain(label('htmlPreviewStaticNotice'));
    await m.unmount();
  });

  it('沙箱探测失败：script-src 回退 nonce 静态快照，并在底部给出降级提示', async () => {
    probeState.result = false;
    const m = await mount(DOC);
    const doc = m.doc();
    expect(doc).toContain('<meta http-equiv="Content-Security-Policy"');
    const scriptSrc = scriptSrcOf(doc);
    expect(scriptSrc).toMatch(/'nonce-[^']+'/);
    expect(scriptSrc).not.toContain('unsafe-inline');
    expect(m.host.textContent).toContain(label('htmlPreviewStaticNotice'));
    await m.unmount();
  });

  it('UTF-8 字节超 maxBytes：不挂 iframe，居中提示过大', async () => {
    const big = 'a'.repeat(HTML_PREVIEW_LIMITS.maxBytes + 1);
    const m = await mount(big);
    expect(m.frame()).toBeNull();
    expect(m.host.textContent).toContain(label('htmlPreviewTooLarge'));
    await m.unmount();
  });
});

describe('FilePreviewView 的 .html 预览入口', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetStores();
    vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'fs.read') {
        return { path: 'x/report.html', text: DOC, truncated: false, ext: 'html', size: DOC.length };
      }
      if (method === 'fs.gitBase') return { base: null, status: '' };
      return {};
    });
  });

  it('打开 .html 默认进预览（头部有「源码」按钮），点按后切回代码视图', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(<FilePreviewView sessionId="s-html" path="x/report.html" root="x" refreshKey={1} />);
    });
    // 读盘 promise + 沙箱探测 promise 各冲一轮微任务
    await act(async () => {});
    await act(async () => {});

    const frame = host.querySelector('iframe');
    expect(frame).toBeTruthy();
    expect(frame?.getAttribute('srcdoc') ?? '').toContain('Content-Security-Policy');

    const toggle = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === '源码');
    expect(toggle).toBeTruthy();
    await act(async () => {
      (toggle as HTMLButtonElement).click();
    });
    expect(host.querySelector('iframe')).toBeNull();
    expect(host.textContent).toContain('doctype html');
    expect(Array.from(host.querySelectorAll('button')).some((b) => b.textContent?.trim() === '预览')).toBe(true);

    await act(async () => root.unmount());
    host.remove();
  });

  it('HTML 文件默认读盘不带 full，iframe 渲染返回的整篇文本且不出现截断条', async () => {
    const fullText = '<!-- head -->' + DOC + '<!-- tail -->';
    const callMock = vi.mocked(client.call);
    callMock.mockImplementation(async (method: string) => {
      if (method === 'fs.read') {
        return { path: 'x/report.html', text: fullText, truncated: false, ext: 'html', size: fullText.length };
      }
      if (method === 'fs.gitBase') return { base: null, status: '' };
      return {};
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(<FilePreviewView sessionId="s-html" path="x/report.html" root="x" refreshKey={1} />);
    });
    await act(async () => {});
    await act(async () => {});

    const reads = callMock.mock.calls.filter((c) => c[0] === 'fs.read');
    expect(reads).toHaveLength(1);
    expect(reads[0]?.[1]).toEqual({ sessionId: 's-html', path: 'x/report.html' });
    expect(reads[0]?.[1]).not.toHaveProperty('full');
    expect(reads[0]?.[2]).toBe(30_000);

    const srcdoc = host.querySelector('iframe')?.getAttribute('srcdoc') ?? '';
    expect(srcdoc).toContain('<!-- head -->');
    expect(srcdoc).toContain('<!-- tail -->');
    expect(host.textContent ?? '').not.toContain('文件超过');

    await act(async () => root.unmount());
    host.remove();
  });

  it('主进程返回 truncated 时显示统一的 2MB 截断提示条，iframe 仍渲染返回文本', async () => {
    const truncatedText = '<!-- head --><h1>truncated-body</h1>';
    const callMock = vi.mocked(client.call);
    callMock.mockImplementation(async (method: string) => {
      if (method === 'fs.read') {
        return { path: 'x/report.html', text: truncatedText, truncated: true, ext: 'html', size: 3 * 1024 * 1024 };
      }
      if (method === 'fs.gitBase') return { base: null, status: '' };
      return {};
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(<FilePreviewView sessionId="s-html" path="x/report.html" root="x" refreshKey={1} />);
    });
    await act(async () => {});
    await act(async () => {});

    const reads = callMock.mock.calls.filter((c) => c[0] === 'fs.read');
    expect(reads).toHaveLength(1);
    expect(reads[0]?.[1]).toEqual({ sessionId: 's-html', path: 'x/report.html' });
    expect(reads[0]?.[1]).not.toHaveProperty('full');
    expect(reads[0]?.[2]).toBe(30_000);

    const body = host.textContent ?? '';
    expect(body).toContain('文件超过 2MB，预览仅显示前 2MB。');
    expect(body).not.toContain('读取完整文件');
    expect(host.querySelector('iframe')?.getAttribute('srcdoc') ?? '').toContain('truncated-body');

    await act(async () => root.unmount());
    host.remove();
  });

  it('非 HTML（.md）同样只发一次默认读（不带 full），不按扩展名自行全量读', async () => {
    const mdText = '# Title\n\nbody';
    const callMock = vi.mocked(client.call);
    callMock.mockImplementation(async (method: string) => {
      if (method === 'fs.read') {
        return { path: 'x/notes.md', text: mdText, truncated: false, ext: 'md', size: mdText.length };
      }
      if (method === 'fs.gitBase') return { base: null, status: '' };
      return {};
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(<FilePreviewView sessionId="s-md" path="x/notes.md" root="x" refreshKey={1} />);
    });
    await act(async () => {});

    const reads = callMock.mock.calls.filter((c) => c[0] === 'fs.read');
    expect(reads).toHaveLength(1);
    expect(reads[0]?.[1]).toEqual({ sessionId: 's-md', path: 'x/notes.md' });
    expect(reads[0]?.[1]).not.toHaveProperty('full');
    expect(reads[0]?.[2]).toBe(30_000);

    await act(async () => root.unmount());
    host.remove();
  });
});