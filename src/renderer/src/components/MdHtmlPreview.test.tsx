// @vitest-environment jsdom
/**
 * MdHtmlPreview（桌面 HTML 预览卡）契约单测：
 * 发布节流与 payload 形状、沙箱属性红线、量高消息来源校验、外部资源放行、
 * 体积闸门、失败重试、懒挂载与卸载释放。
 * 文案断言一律走 translate() 取当前语言真源，不硬编码汉字。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { HTML_PREVIEW_LIMITS, classifyHtmlFence } from '@shared/htmlPreview';
import type { HtmlPreviewPublishRequest } from '@shared/ipc';
import type { AppSettings } from '@shared/types';

import { translate } from '../i18n';
import { useChatStore } from '../store/chatStore';
import MdHtmlPreview from './MdHtmlPreview';

const DOC = '<!DOCTYPE html>\n<html lang="zh"><head><title>t</title></head><body><h1>hi</h1></body></html>';
const EXTERNAL_DOC = '<!DOCTYPE html><html><body><img src="https://cdn.example.com/a.png"></body></html>';
const URL_OK = 'cs-preview://doc/aaaaaaaa-bbbb?r=1';

const roots: Root[] = [];
let ioMode: 'visible' | 'hidden' = 'visible';
let ioObserved = 0;

/** jsdom 无 IntersectionObserver：用可切换可见性的最小实现顶替。 */
let activeObserver: MockObserver | null = null;
class MockObserver {
  private readonly cb: (entries: IntersectionObserverEntry[]) => void;

  constructor(cb: (entries: IntersectionObserverEntry[]) => void) {
    this.cb = cb;
    activeObserver = this;
  }

  observe(): void {
    ioObserved += 1;
    if (ioMode === 'visible') this.cb([{ isIntersecting: true } as IntersectionObserverEntry]);
  }

  fire(isIntersecting: boolean): void {
    this.cb([{ isIntersecting } as IntersectionObserverEntry]);
  }

  unobserve(): void {}
  disconnect(): void {}
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
}

let publishMock: Mock;
let releaseMock: Mock;
let openMock: Mock;
let saveMock: Mock;

function bridge(overrides: Record<string, unknown> = {}): void {
  (window as unknown as { cyberslots: unknown }).cyberslots = {
    htmlPreviewPublish: publishMock,
    htmlPreviewRelease: releaseMock,
    htmlPreviewOpenExternal: openMock,
    htmlPreviewSave: saveMock,
    ...overrides,
  };
}

beforeEach(() => {
  ioMode = 'visible';
  ioObserved = 0;
  (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = MockObserver;
  publishMock = vi.fn().mockResolvedValue({ ok: true, url: URL_OK, mode: 'streaming', kind: 'document' });
  releaseMock = vi.fn().mockResolvedValue(undefined);
  openMock = vi.fn().mockResolvedValue({ ok: true });
  saveMock = vi.fn().mockResolvedValue({ ok: true });
  bridge();
  useChatStore.setState({
    settings: {
      language: 'zh',
      htmlPreviewEnabled: true,
      htmlPreviewExternalResources: false,
    } as unknown as AppSettings,
  });
});

afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) {
      await act(async () => {
        root.unmount();
      });
    }
  }
  document.body.innerHTML = '';
  delete (globalThis as unknown as { IntersectionObserver?: unknown }).IntersectionObserver;
});

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function mount(ui: React.ReactElement): Promise<{ container: HTMLDivElement; root: Root }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  await flush();
  return { container, root };
}

function props(raw: string, streaming: boolean, onShowSource: () => void = vi.fn()) {
  return {
    rawText: raw,
    info: classifyHtmlFence(raw, 'html', streaming),
    streaming,
    onShowSource,
  };
}

function firstRequest(): HtmlPreviewPublishRequest {
  return publishMock.mock.calls[0]?.[0] as HtmlPreviewPublishRequest;
}

function lastRequest(): HtmlPreviewPublishRequest {
  const calls = publishMock.mock.calls;
  return calls[calls.length - 1]?.[0] as HtmlPreviewPublishRequest;
}

function frameOf(container: HTMLElement): HTMLIFrameElement {
  const frame = container.querySelector('iframe');
  expect(frame).not.toBeNull();
  return frame as HTMLIFrameElement;
}

describe('桌面 MdHtmlPreview：发布与沙箱契约', () => {
  it('挂载即发布一次，流式态脚本 block，iframe 沙箱只给 allow-scripts', async () => {
    const { container } = await mount(<MdHtmlPreview {...props(DOC, true)} />);

    expect(publishMock).toHaveBeenCalledTimes(1);
    const req = firstRequest();
    expect(req.raw).toBe(DOC);
    expect(req.lang).toBe('html');
    expect(req.streaming).toBe(true);
    expect(req.revision).toBe(1);
    expect(req.policy).toEqual({ scripts: 'block', external: 'block' });
    expect(req.id).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(req.theme?.mode).toBe('light');
    expect(req.theme?.background).toBeUndefined(); // jsdom 取不到主题变量 → 由主进程回落缺省

    const frame = frameOf(container);
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(frame.getAttribute('src')).toBe(URL_OK);
    expect(frame.getAttribute('title')).toBe(translate('htmlPreviewDoc'));
    expect(container.textContent).toContain(translate('htmlPreviewGenerating'));
    const activityText = container.querySelector('.activity-text');
    expect(activityText).not.toBeNull();
    expect(activityText?.getAttribute('data-text')).toBe(translate('htmlPreviewGenerating'));
    expect(container.textContent).toContain(translate('htmlPreviewStaticNotice'));
  });

  it('收尾（streaming true→false）立即重发 final，脚本放行', async () => {
    const { root } = await mount(<MdHtmlPreview {...props(DOC, true)} />);
    expect(publishMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(<MdHtmlPreview {...props(DOC, false)} />);
    });
    expect(document.body.querySelector('.activity-text')).toBeNull();
    await flush();

    expect(publishMock).toHaveBeenCalledTimes(2);
    expect(lastRequest().streaming).toBe(false);
    expect(lastRequest().policy).toEqual({ scripts: 'run', external: 'block' });
    expect(lastRequest().revision).toBe(2);
  });

  it('量高/就绪消息只认本 iframe 且必须带 source 标记', async () => {
    const { container } = await mount(<MdHtmlPreview {...props(DOC, true)} />);
    const frame = frameOf(container);
    const source = frame.contentWindow as unknown as MessageEventSource;
    expect(source).toBeTruthy();
    const heightOf = (): string => frame.style.height;
    expect(heightOf()).toBe('80px');

    // 来源不是本 iframe：忽略
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', { data: { source: 'cs-preview', type: 'height', height: 500 }, source: window as unknown as MessageEventSource }));
    });
    expect(heightOf()).toBe('80px');

    // 缺 source 标记：忽略
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', { data: { type: 'height', height: 500 }, source }));
    });
    expect(heightOf()).toBe('80px');

    // 合法量高：夹紧后应用
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', { data: { source: 'cs-preview', type: 'height', height: 500 }, source }));
    });
    expect(heightOf()).toBe('500px');

    // 超过 0.7 × 视口的高度被夹紧
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', { data: { source: 'cs-preview', type: 'height', height: 100000 }, source }));
    });
    expect(Number.parseFloat(heightOf())).toBeLessThan(HTML_PREVIEW_LIMITS.maxHeightPx + 1);

    // ready 清加载态
    expect(container.querySelector('.md-html-preview-loading')).not.toBeNull();
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', { data: { source: 'cs-preview', type: 'ready' }, source }));
    });
    expect(container.querySelector('.md-html-preview-loading')).toBeNull();
  });

  it('源码切换按钮是纯图标（aria-label），点击回调给父层', async () => {
    const onShowSource = vi.fn();
    const { container } = await mount(<MdHtmlPreview {...props(DOC, true, onShowSource)} />);

    const button = container.querySelector('button[aria-label="' + translate('htmlPreviewShowSource') + '"]');
    expect(button).not.toBeNull();
    expect(button?.getAttribute('aria-label')).toBe(translate('htmlPreviewShowSource'));
    expect((button?.textContent ?? '').trim()).toBe('');

    await act(async () => {
      (button as HTMLButtonElement).click();
    });
    expect(onShowSource).toHaveBeenCalledTimes(1);
  });
});

describe('桌面 MdHtmlPreview：外部资源与出口', () => {
  it('检测到外部资源时出现 Globe，点开启后下一次发布 external=allow', async () => {
    expect(classifyHtmlFence(EXTERNAL_DOC, 'html', false).needs.externalRefs).toBeGreaterThan(0);
    const { container } = await mount(<MdHtmlPreview {...props(EXTERNAL_DOC, false)} />);
    expect(publishMock).toHaveBeenCalledTimes(1);
    expect(lastRequest().policy).toEqual({ scripts: 'run', external: 'block' });
    expect(container.textContent).toContain(translate('htmlPreviewBlockedExternal', { n: 1 }));

    const globe = container.querySelector('button[aria-label="' + translate('htmlPreviewAllowExternal') + '"]');
    expect(globe).not.toBeNull();
    await act(async () => {
      (globe as HTMLButtonElement).click();
    });
    await flush();

    expect(publishMock).toHaveBeenCalledTimes(2);
    expect(lastRequest().policy).toEqual({ scripts: 'run', external: 'allow' });
    expect(container.textContent).not.toContain(translate('htmlPreviewBlockedExternal', { n: 1 }));
  });

  it('无外部资源时不出现 Globe 按钮', async () => {
    const { container } = await mount(<MdHtmlPreview {...props(DOC, false)} />);
    expect(container.querySelector('button[aria-label="' + translate('htmlPreviewAllowExternal') + '"]')).toBeNull();
  });

  it('浏览器打开 / 另存为走桥接出口，失败时就地提示', async () => {
    saveMock.mockResolvedValue({ ok: false, error: 'disk full' });
    const { container } = await mount(<MdHtmlPreview {...props(DOC, false)} />);

    await act(async () => {
      (container.querySelector('button[aria-label="' + translate('htmlPreviewOpenBrowser') + '"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(openMock).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toContain('disk full');

    await act(async () => {
      (container.querySelector('button[aria-label="' + translate('htmlPreviewSave') + '"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('disk full');
  });

  it('preload 未接线（桥缺项）时降级为不支持预览', async () => {
    bridge({ htmlPreviewPublish: undefined });
    const { container } = await mount(<MdHtmlPreview {...props(DOC, false)} />);
    expect(publishMock).not.toHaveBeenCalled();
    expect(container.textContent).toContain(translate('htmlPreviewUnsupported'));
  });
});

describe('桌面 MdHtmlPreview：闸门、懒挂载与释放', () => {
  it('流式超过 liveMaxBytes 不发布，只留占位提示', async () => {
    const huge = 'x'.repeat(HTML_PREVIEW_LIMITS.liveMaxBytes + 1);
    const { container } = await mount(<MdHtmlPreview {...props(huge, true)} />);
    expect(publishMock).not.toHaveBeenCalled();
    expect(container.querySelector('iframe')).toBeNull();
    expect(container.textContent).toContain(translate('htmlPreviewTooLarge'));
  });

  it('发布失败显示失败文案，点重试重新发布并挂上 iframe', async () => {
    publishMock.mockReset();
    publishMock.mockResolvedValueOnce({ ok: false, error: 'boom' });
    publishMock.mockResolvedValue({ ok: true, url: 'cs-preview://doc/cccccccc?r=2', mode: 'final', kind: 'document' });

    const { container } = await mount(<MdHtmlPreview {...props(DOC, false)} />);
    expect(container.textContent).toContain(translate('htmlPreviewFailed'));
    expect(container.querySelector('iframe')).toBeNull();

    await act(async () => {
      (container.querySelector('button[aria-label="' + translate('htmlPreviewRefresh') + '"]') as HTMLButtonElement).click();
    });
    await flush();

    expect(publishMock).toHaveBeenCalledTimes(2);
    expect(frameOf(container).getAttribute('src')).toBe('cs-preview://doc/cccccccc?r=2');
  });

  it('不可见时不发布也不挂 iframe，点占位按钮才挂载', async () => {
    ioMode = 'hidden';
    const { container } = await mount(<MdHtmlPreview {...props(DOC, false)} />);
    expect(ioObserved).toBe(1);
    expect(publishMock).not.toHaveBeenCalled();
    expect(container.querySelector('iframe')).toBeNull();

    await act(async () => {
      (container.querySelector('.md-html-preview-show') as HTMLButtonElement).click();
    });
    await flush();

    expect(publishMock).toHaveBeenCalledTimes(1);
    expect(container.querySelector('iframe')).not.toBeNull();
  });

  it('首次入视口后保持同一 iframe，滚动往返不重新发布或卸载', async () => {
    ioMode = 'hidden';
    const { container } = await mount(<MdHtmlPreview {...props(DOC, false)} />);
    expect(container.querySelector('iframe')).toBeNull();

    await act(async () => {
      activeObserver?.fire(true);
    });
    await flush();
    const frame = frameOf(container);
    expect(publishMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      activeObserver?.fire(false);
    });
    expect(frameOf(container)).toBe(frame);

    await act(async () => {
      activeObserver?.fire(true);
    });
    await flush();
    expect(frameOf(container)).toBe(frame);
    expect(publishMock).toHaveBeenCalledTimes(1);
  });

  it('内容变化走 600ms 尾随节流，不逐帧重建', async () => {
    const { root } = await mount(<MdHtmlPreview {...props(DOC, true)} />);
    expect(publishMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(<MdHtmlPreview {...props(DOC + '<!--a-->', true)} />);
    });
    expect(publishMock).toHaveBeenCalledTimes(1); // 节流窗口内不发

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 700));
    });
    expect(publishMock).toHaveBeenCalledTimes(2);
    expect(lastRequest().raw).toBe(DOC + '<!--a-->');
  }, 20_000);

  it('卸载时释放主进程条目（id 与发布一致）', async () => {
    const { root } = await mount(<MdHtmlPreview {...props(DOC, true)} />);
    const id = firstRequest().id;

    await act(async () => {
      root.unmount();
    });
    roots.pop();

    expect(releaseMock).toHaveBeenCalledWith(id);
  });
});

describe('桌面 MdHtmlPreview：放大弹窗入口', () => {
  const SCRIPT_DOC = '<!DOCTYPE html>\\n<html lang="zh"><head><title>s</title></head><body><script>1</script></body></html>';

  it('含脚本的收尾文档：不盖「点击放大」层，但头部放大按钮可用', async () => {
    const { container } = await mount(<MdHtmlPreview {...props(SCRIPT_DOC, false)} />);
    expect(container.querySelector('.md-html-preview-tap')).toBeNull();
    const maximize = container.querySelector('button[aria-label="' + translate('htmlPreviewZoomOpen') + '"]');
    expect(maximize).not.toBeNull();
    expect((maximize as HTMLButtonElement).disabled).toBe(false);
  });

  it('无脚本文档：覆盖「点击放大」层，点击后弹出放大弹窗（快照 URL + 恒 allow-scripts）', async () => {
    const { container } = await mount(<MdHtmlPreview {...props(DOC, false)} />);
    const tap = container.querySelector('.md-html-preview-tap');
    expect(tap).not.toBeNull();
    expect(tap?.getAttribute('title')).toBe(translate('htmlPreviewTapToZoom'));

    await act(async () => {
      (tap as HTMLElement).click();
    });

    const modal = document.body.querySelector('.md-html-preview-zoom');
    expect(modal).not.toBeNull();
    const frame = modal?.querySelector('iframe') as HTMLIFrameElement;
    expect(frame.getAttribute('src')).toBe(URL_OK);
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');

    await act(async () => {
      (document.body.querySelector('.md-html-preview-zoom-dialog') as HTMLElement).click();
    });
    expect(document.body.querySelector('.md-html-preview-zoom')).not.toBeNull();

    await act(async () => {
      ((document.body.querySelectorAll('button[aria-label="' + translate('close') + '"]') as unknown as HTMLButtonElement[])[0]!).click();
    });
    expect(document.body.querySelector('.md-html-preview-zoom')).toBeNull();
    expect(container.querySelector('iframe')).not.toBeNull();
  });

  it('流式生成中即使含脚本也盖「点击放大」层（流式期帧内本就不放行脚本）', async () => {
    const { container } = await mount(<MdHtmlPreview {...props(SCRIPT_DOC, true)} />);
    expect(container.querySelector('.md-html-preview-tap')).not.toBeNull();
  });

  it('切换源码时顺带关掉弹窗，不留悬挂 overlay', async () => {
    const onShowSource = vi.fn();
    const { container } = await mount(<MdHtmlPreview {...props(DOC, false, onShowSource)} />);
    await act(async () => {
      container.querySelector('.md-html-preview-zoom-fab')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.body.querySelector('.md-html-preview-zoom')).not.toBeNull();

    await act(async () => {
      (container.querySelector('button[aria-label="' + translate('htmlPreviewShowSource') + '"]') as HTMLButtonElement).click();
    });
    expect(document.body.querySelector('.md-html-preview-zoom')).toBeNull();
    expect(onShowSource).toHaveBeenCalledTimes(1);
  });

  it('放大按钮在发布失败（无 URL）时禁用', async () => {
    publishMock.mockReset();
    publishMock.mockResolvedValue({ ok: false, error: 'boom' });
    const { container } = await mount(<MdHtmlPreview {...props(DOC, false)} />);
    const maximize = container.querySelector('button[aria-label="' + translate('htmlPreviewZoomOpen') + '"]') as HTMLButtonElement;
    expect(maximize.disabled).toBe(true);
  });
});
