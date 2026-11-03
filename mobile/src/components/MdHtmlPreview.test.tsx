/**
 * MdHtmlPreview 手机端 HTML 实时预览：srcdoc 管道 + CSP 双闸口 + 量高/降级。
 * @vitest-environment jsdom
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import MdHtmlPreview from './MdHtmlPreview';
import { HTML_PREVIEW_LIMITS, classifyHtmlFence } from '@shared/htmlPreview';
import { useI18nStore, translate, type MobileMsgKey } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import { useThemeStore } from '../theme';
import type { PublicSettings } from '../rpc/protocol';

// 沙箱探测真实实现是「不透明源里读 parent.document」的异步探测（见
// htmlPreviewSandbox.ts）：单测里按用例指定结果，true = 沙箱确被强制。
const probeState = vi.hoisted(() => ({ result: true }));
vi.mock('./htmlPreviewSandbox', () => ({
  SANDBOX_PROBE_SOURCE: 'cs-sandbox-probe',
  probeSandboxEnforced: () => Promise.resolve(probeState.result),
}));

type IOCallback = IntersectionObserverCallback;

class MockIntersectionObserver {
  static instances: MockIntersectionObserver[] = [];
  readonly root: Element | null = null;
  readonly rootMargin = '400px';
  readonly thresholds: readonly number[] = [];
  private readonly cb: IOCallback;
  constructor(cb: IOCallback) {
    this.cb = cb;
    MockIntersectionObserver.instances.push(this);
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
  fire(isIntersecting: boolean): void {
    this.cb([{ isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
  }
}

/** i18n key → 当前语言文案（key 尚未落地时 translate 回退为 key 本身，断言两端同源）。 */
function label(key: string): string {
  return translate(key as MobileMsgKey);
}

const DOC =
  '<!doctype html><html><head><meta charset="utf-8"><title>预览页</title></head>' +
  '<body><h1>Hello</h1><script>window.__ran = true;</script></body></html>';

const FRAGMENT = '<div class="card"><span>片段</span></div>';

/** 取 CSP 里的 script-src 指令（只有它区分 nonce / unsafe-inline 两种放行模型）。 */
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

async function mount(raw: string, opts?: { streaming?: boolean; onShowSource?: () => void }): Promise<Mounted> {
  const streaming = opts?.streaming ?? false;
  const info = classifyHtmlFence(raw, 'html', streaming);
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <MdHtmlPreview rawText={raw} info={info} streaming={streaming} onShowSource={opts?.onShowSource ?? (() => {})} />,
    );
  });
  await act(async () => {
    MockIntersectionObserver.instances.at(-1)?.fire(true);
  });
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

/** 伪造一条来自预览帧的消息：source 必须与 iframe.contentWindow 同引用才被采信。 */
function postFromFrame(frame: HTMLIFrameElement, data: unknown, source?: unknown): void {
  const event = new MessageEvent('message', { data });
  Object.defineProperty(event, 'source', { value: source ?? frame.contentWindow });
  window.dispatchEvent(event);
}

describe('MdHtmlPreview 手机端 HTML 实时预览', () => {
  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    MockIntersectionObserver.instances = [];
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);
    probeState.result = true;
    useRemoteStore.setState({ settings: { codeCollapseThreshold: 20 } as unknown as PublicSettings });
    useThemeStore.setState({ themeMode: 'light', effectiveTheme: 'light' });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('挂载后 iframe 固定 sandbox=allow-scripts，srcDoc 带 CSP meta 与量高 runtime', async () => {
    const m = await mount(DOC);
    const frame = m.frame();
    expect(frame).toBeTruthy();
    expect(frame?.getAttribute('sandbox')).toBe('allow-scripts');
    const doc = m.doc();
    expect(doc).toContain('Content-Security-Policy');
    expect(doc).toContain('cs-preview');
    expect(doc).toContain('ResizeObserver');
    await m.unmount();
  });

  it('流式期 script-src 只给 nonce：半截作者脚本恒不执行', async () => {
    const m = await mount(DOC, { streaming: true });
    const src = scriptSrcOf(m.doc());
    expect(src).toContain("'nonce-");
    expect(src).not.toContain("'unsafe-inline'");
    expect(m.host.textContent).toContain(label('htmlPreviewGenerating'));
    const activityText = m.host.querySelector('.activity-text');
    expect(activityText).not.toBeNull();
    expect(activityText?.getAttribute('data-text')).toBe(label('htmlPreviewGenerating'));
    await m.unmount();
  });

  it('沙箱探测通过 + 收尾 → script-src 切 unsafe-inline 放行交互', async () => {
    probeState.result = true;
    const m = await mount(DOC);
    const src = scriptSrcOf(m.doc());
    expect(src).toContain("'unsafe-inline'");
    expect(src).not.toContain('nonce-');
    await m.unmount();
  });

  it('沙箱探测失败 → 静态降级：仍禁脚本并显式提示', async () => {
    probeState.result = false;
    const m = await mount(DOC);
    const src = scriptSrcOf(m.doc());
    expect(src).toContain("'nonce-");
    expect(src).not.toContain("'unsafe-inline'");
    expect(m.host.textContent).toContain(label('htmlPreviewStaticNotice'));
    await m.unmount();
  });

  it('height 消息按帧来源校验并夹紧区间，伪造来源被忽略', async () => {
    const m = await mount(DOC);
    const frame = m.frame() as HTMLIFrameElement;
    const capped = Math.min(
      HTML_PREVIEW_LIMITS.maxHeightPx,
      Math.max(HTML_PREVIEW_LIMITS.minHeightPx, Math.round(window.innerHeight * 0.7)),
    );

    await act(async () => {
      postFromFrame(frame, { source: 'cs-preview', type: 'height', height: 9999 });
    });
    expect(frame.style.height).toBe(capped + 'px');

    await act(async () => {
      postFromFrame(frame, { source: 'cs-preview', type: 'height', height: 4 });
    });
    expect(frame.style.height).toBe(HTML_PREVIEW_LIMITS.minHeightPx + 'px');

    await act(async () => {
      postFromFrame(frame, { source: 'cs-preview', type: 'height', height: 300 }, window);
    });
    expect(frame.style.height).toBe(HTML_PREVIEW_LIMITS.minHeightPx + 'px');
    await m.unmount();
  });

  it('运行时报错消息落到提示行', async () => {
    const m = await mount(DOC);
    const frame = m.frame() as HTMLIFrameElement;
    await act(async () => {
      postFromFrame(frame, { source: 'cs-preview', type: 'error', message: 'boom' });
    });
    expect(m.host.textContent).toContain(label('htmlPreviewFailed') + ': boom');
    await m.unmount();
  });

  it('切源码按钮（纯图标）回调 onShowSource', async () => {
    const onShowSource = vi.fn();
    const m = await mount(DOC, { onShowSource });
    const btn = m.host.querySelector('button[aria-label="' + label('htmlPreviewShowSource') + '"]');
    expect(btn).toBeTruthy();
    await act(async () => {
      (btn as HTMLButtonElement).click();
    });
    expect(onShowSource).toHaveBeenCalledTimes(1);
    await m.unmount();
  });

  it('外链默认阻断，点开后才在 CSP 追加 https:', async () => {
    const raw = DOC.replace('</body>', '<img src="https://cdn.example.com/a.png"></body>');
    const m = await mount(raw);
    const src0 = scriptSrcOf(m.doc());
    expect(src0).not.toContain(' https:');

    const globe = m.host.querySelector('button[aria-label="' + label('htmlPreviewAllowExternal') + '"]');
    expect(globe).toBeTruthy();
    await act(async () => {
      (globe as HTMLButtonElement).click();
    });
    expect(scriptSrcOf(m.doc())).toContain(' https:');
    expect(m.doc()).toContain(' https:');
    await m.unmount();
  });

  it('离屏先占位，首次入视口挂载后保持 iframe，滚动往返不重建', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const info = classifyHtmlFence(DOC, 'html', false);
    await act(async () => {
      root.render(<MdHtmlPreview rawText={DOC} info={info} streaming={false} onShowSource={() => {}} />);
    });
    expect(host.querySelector('iframe')).toBeNull();

    await act(async () => {
      MockIntersectionObserver.instances.at(-1)?.fire(true);
    });
    const frame = host.querySelector('iframe');
    expect(frame).toBeTruthy();

    await act(async () => {
      MockIntersectionObserver.instances.at(-1)?.fire(false);
    });
    expect(host.querySelector('iframe')).toBe(frame);

    await act(async () => {
      MockIntersectionObserver.instances.at(-1)?.fire(true);
    });
    expect(host.querySelector('iframe')).toBe(frame);

    await act(async () => root.unmount());
    host.remove();
  });

  it('刷新按钮重挂 iframe 并复位高度（文档重新加载）', async () => {
    const m = await mount(DOC);
    const frame = m.frame() as HTMLIFrameElement;
    await act(async () => {
      postFromFrame(frame, { source: 'cs-preview', type: 'height', height: 400 });
    });
    expect(frame.style.height).not.toBe(HTML_PREVIEW_LIMITS.minHeightPx + 'px');

    const btn = m.host.querySelector('button[aria-label="' + label('htmlPreviewRefresh') + '"]');
    expect(btn).toBeTruthy();
    await act(async () => {
      (btn as HTMLButtonElement).click();
    });

    const reloaded = m.frame() as HTMLIFrameElement;
    expect(reloaded).toBeTruthy();
    expect(reloaded).not.toBe(frame);
    expect(reloaded.style.height).toBe(HTML_PREVIEW_LIMITS.minHeightPx + 'px');
    expect(m.doc()).toContain('Content-Security-Policy');
    await m.unmount();
  });

  it('片段走脚手架包裹（cs-frag）预览', async () => {
    const m = await mount(FRAGMENT);
    expect(m.doc()).toContain('cs-frag');
    await m.unmount();
  });

  it('流式超 liveMaxBytes 只留占位，不生成 iframe', async () => {
    const big = '<div>padding</div>'.repeat(20000);
    expect(big.length).toBeGreaterThan(HTML_PREVIEW_LIMITS.liveMaxBytes);
    const m = await mount(big, { streaming: true });
    expect(m.frame()).toBeNull();
    expect(m.host.textContent).toContain(label('htmlPreviewTooLarge'));
    await m.unmount();
  });

  it('放大入口：含作者脚本的收尾文档不铺点击放大层，头部图标打开弹窗', async () => {
    const m = await mount(DOC);
    // 帧内可交互：不能盖透明层抢走点击
    expect(m.host.querySelector('button[aria-label="' + label('htmlPreviewTapToZoom') + '"]')).toBeNull();
    const open = m.host.querySelector('button[aria-label="' + label('htmlPreviewZoomOpen') + '"]');
    expect(open).toBeTruthy();

    await act(async () => {
      (open as HTMLButtonElement).click();
    });
    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog).toBeTruthy();
    const frame = dialog?.querySelector('iframe');
    expect(frame?.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame?.getAttribute('srcdoc')).toBe(m.doc());
    // 弹窗把文档当快照渲染，卡片自身 iframe 不受影响
    expect(m.frame()).toBeTruthy();

    await m.unmount();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  });

  it('放大入口：无脚本文档铺点击放大层，点帧区即进弹窗', async () => {
    const m = await mount(FRAGMENT);
    const tap = m.host.querySelector('button[aria-label="' + label('htmlPreviewTapToZoom') + '"]');
    expect(tap).toBeTruthy();
    await act(async () => {
      (tap as HTMLButtonElement).click();
    });
    expect(document.body.querySelector('[role="dialog"]')).toBeTruthy();
    await m.unmount();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  });

  it('切源码时放大弹窗同步关闭', async () => {
    const onShowSource = vi.fn();
    const m = await mount(DOC, { onShowSource });
    const open = m.host.querySelector('button[aria-label="' + label('htmlPreviewZoomOpen') + '"]');
    await act(async () => {
      (open as HTMLButtonElement).click();
    });
    expect(document.body.querySelector('[role="dialog"]')).toBeTruthy();

    const src = m.host.querySelector('button[aria-label="' + label('htmlPreviewShowSource') + '"]');
    expect(src).toBeTruthy();
    await act(async () => {
      (src as HTMLButtonElement).click();
    });
    expect(onShowSource).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    await m.unmount();
  });
});

/** 真实探测模块（本文件上方对 ./htmlPreviewSandbox 做了 mock，这里走 importActual 单独验）。 */
describe('htmlPreviewSandbox 真实探测', () => {
  it('blocked=true 立即判通过；jsdom 不执行 srcdoc 脚本则超时判不通过（保守降级）', async () => {
    vi.resetModules();
    const modA = await vi.importActual<typeof import('./htmlPreviewSandbox')>('./htmlPreviewSandbox');
    const baseline = document.querySelectorAll('iframe').length;
    const pendingA = modA.probeSandboxEnforced();
    window.dispatchEvent(new MessageEvent('message', { data: { source: 'cs-sandbox-probe', blocked: true } }));
    await expect(pendingA).resolves.toBe(true);
    expect(document.querySelectorAll('iframe').length).toBe(baseline);

    vi.resetModules();
    const modB = await vi.importActual<typeof import('./htmlPreviewSandbox')>('./htmlPreviewSandbox');
    vi.useFakeTimers();
    try {
      const pendingB = modB.probeSandboxEnforced();
      await vi.advanceTimersByTimeAsync(900);
      await expect(pendingB).resolves.toBe(false);
      expect(document.querySelectorAll('iframe').length).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
