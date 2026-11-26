// @vitest-environment jsdom
/**
 * MdMermaid（桌面端）「放大查看」接线单测：
 * 渲染成功后头部出现放大按钮；点击后复用图片灯箱 Lightbox 打开，
 * <img> 收到注入 --bg-panel 底色的 svg data URL；点灯箱关闭钮收起。
 * mermaid 走 hoisted mock；文案断言一律走 translate() 真源，不硬编码文案。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { translate } from '../i18n';
import MdMermaid from './MdMermaid';

const mermaidMock = vi.hoisted(() => ({
  initialize: vi.fn(),
  parse: vi.fn(),
  render: vi.fn(),
}));

vi.mock('mermaid', () => ({ default: mermaidMock }));

const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><text x="10" y="30">ok</text></svg>';
const DATA_URL_PREFIX = 'data:image/svg+xml;charset=utf-8,';

async function mountChart(host: HTMLDivElement): Promise<Root> {
  mermaidMock.parse.mockResolvedValue(undefined);
  mermaidMock.render.mockResolvedValue({ svg: SVG });
  const root = createRoot(host);
  await act(async () => {
    root.render(<MdMermaid code={'flowchart LR\n  A --> B'} />);
  });
  return root;
}

function lightboxImg(): HTMLImageElement | null {
  // 灯箱经 ColumnOverlay 挂出（无宿主时退化 fixed 全屏），一律查 document.body。
  return document.body.querySelector('img');
}

describe('MdMermaid 桌面端放大查看', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    mermaidMock.initialize.mockClear();
    mermaidMock.parse.mockReset();
    mermaidMock.render.mockReset();
  });

  it('渲染成功后出现放大按钮，点击打开灯箱并注入底色 svg', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = await mountChart(host);

    const zoomBtn = host.querySelector<HTMLButtonElement>(
      `button[aria-label="${translate('mermaidZoomOpen')}"]`,
    );
    expect(zoomBtn).not.toBeNull();

    await act(async () => {
      zoomBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    const img = lightboxImg();
    expect(img).not.toBeNull();
    expect(img!.src.startsWith(DATA_URL_PREFIX)).toBe(true);
    const decoded = decodeURIComponent(img!.src.slice(DATA_URL_PREFIX.length));
    // 透明底图表必须垫上底色矩形（--bg-panel），且图形本体完整保留
    expect(decoded).toContain('<rect width="100%" height="100%"');
    expect(decoded.indexOf('<rect width="100%"')).toBeLessThan(decoded.indexOf('<text'));
    expect(decoded).toContain('<text x="10" y="30">ok</text>');

    await act(async () => root.unmount());
    host.remove();
  });

  it('点灯箱关闭钮后灯箱收起', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = await mountChart(host);
    const zoomBtn = host.querySelector<HTMLButtonElement>(
      `button[aria-label="${translate('mermaidZoomOpen')}"]`,
    );
    await act(async () => {
      zoomBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(lightboxImg()).not.toBeNull();

    const closeBtn = document.body.querySelector<HTMLButtonElement>(
      `button[aria-label="${translate('close')}"]`,
    );
    expect(closeBtn).not.toBeNull();
    await act(async () => {
      closeBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    // 灯箱有离场动画（useOverlayTransition），等它走完再断言消失
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    expect(lightboxImg()).toBeNull();

    await act(async () => root.unmount());
    host.remove();
  });

  it('解析失败回退源码时不出现放大按钮', async () => {
    mermaidMock.parse.mockRejectedValue(new Error('invalid mermaid'));
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(<MdMermaid code={'flowchart LR\n  A --> B'} />);
    });
    expect(host.querySelector('.md-mermaid-failed')).not.toBeNull();
    expect(host.querySelector(`button[aria-label="${translate('mermaidZoomOpen')}"]`)).toBeNull();

    await act(async () => root.unmount());
    host.remove();
  });

  it('流式生成期（streaming=true）对高频更新做防抖，不每帧重绘图表', async () => {
    vi.useFakeTimers();
    try {
      mermaidMock.parse.mockResolvedValue(undefined);
      mermaidMock.render.mockResolvedValue({ svg: SVG });
      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = createRoot(host);

      await act(async () => {
        root.render(<MdMermaid code={'flowchart LR\n  A -->'} streaming />);
      });
      await act(async () => {
        vi.advanceTimersByTime(16);
        root.render(<MdMermaid code={'flowchart LR\n  A --> B'} streaming />);
      });
      await act(async () => {
        vi.advanceTimersByTime(16);
        root.render(<MdMermaid code={'flowchart LR\n  A --> B\n  B --> C'} streaming />);
      });

      // 流式抖动窗口内不触发 mermaid.render。
      expect(mermaidMock.render).not.toHaveBeenCalled();

      await act(async () => {
        vi.advanceTimersByTime(400);
        await Promise.resolve();
      });
      expect(mermaidMock.render).toHaveBeenCalledTimes(1);

      // 流式收尾（streaming true -> false）且源码/主题未变：不得清空 SVG 或重复调用 mermaid.render。
      await act(async () => {
        root.render(<MdMermaid code={'flowchart LR\n  A --> B\n  B --> C'} streaming={false} />);
        await Promise.resolve();
      });
      expect(mermaidMock.render).toHaveBeenCalledTimes(1);
      expect(host.querySelector('.md-mermaid svg')).not.toBeNull();
      expect(host.querySelector(`button[aria-label="${translate('mermaidZoomOpen')}"]`)).not.toBeNull();

      // 终态变为非法源码：必须同时隐藏放大按钮并显示错误态，不得残留旧图按钮。
      mermaidMock.parse.mockRejectedValue(new Error('bad syntax'));
      await act(async () => {
        root.render(<MdMermaid code={'invalid %%%'} streaming={false} />);
        await Promise.resolve();
      });
      expect(host.querySelector('.md-mermaid-failed')).not.toBeNull();
      expect(host.querySelector(`button[aria-label="${translate('mermaidZoomOpen')}"]`)).toBeNull();

      await act(async () => root.unmount());
      host.remove();
    } finally {
      vi.useRealTimers();
    }
  });
});
