// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clearMdPreviewImgCache, MdPreviewImgView } from './MdPreviewImgView';

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  clearMdPreviewImgCache();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  clearMdPreviewImgCache();
});

function render(node: JSX.Element): void {
  act(() => {
    root.render(node);
  });
}

describe('MdPreviewImgView', () => {
  it('http(s) 远端图片直接透传原生 <img>，不触发本地读取', () => {
    const loadLocalImage = vi.fn(async () => 'data:image/png;base64,SHOULD_NOT_LOAD');
    render(
      <MdPreviewImgView
        docPath="/repo/README.md"
        cacheScope="s1"
        loadLocalImage={loadLocalImage}
        src="https://example.com/shot.png"
        alt="remote"
        width={80}
        className="rounded"
      />,
    );

    const img = container.querySelector('img');
    expect(img?.getAttribute('src')).toBe('https://example.com/shot.png');
    expect(img?.getAttribute('alt')).toBe('remote');
    expect(img?.getAttribute('width')).toBe('80');
    expect(img?.className).toBe('rounded');
    expect(loadLocalImage).not.toHaveBeenCalled();
  });

  it('危险协议 / 缺省 src 被拦截：有 alt 时渲染文本占位，无 alt 时不渲染节点', () => {
    const loadLocalImage = vi.fn(async () => 'data:image/png;base64,X');
    render(
      <MdPreviewImgView
        docPath="/repo/README.md"
        cacheScope="s1"
        loadLocalImage={loadLocalImage}
        src="javascript:alert(1)"
        alt="Escape"
      />,
    );
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toBe('Escape');
    expect(loadLocalImage).not.toHaveBeenCalled();

    render(
      <MdPreviewImgView
        docPath="/repo/README.md"
        cacheScope="s1"
        loadLocalImage={loadLocalImage}
        src="data:image/png;base64,AAAA"
      />,
    );
    expect(container.innerHTML).toBe('');
  });

  it('本地图片先渲染尺寸占位符，读取完成后内联 data URL', async () => {
    let resolveLocal: (value: string | null) => void = () => {};
    const loadLocalImage = vi.fn(
      () =>
        new Promise<string | null>((resolve) => {
          resolveLocal = resolve;
        }),
    );

    await act(async () => {
      root.render(
        <MdPreviewImgView
          docPath="/repo/README.md"
          cacheScope="s1"
          loadLocalImage={loadLocalImage}
          src="resources/icon.png"
          alt="icon"
          width={80}
          height="48"
        />,
      );
    });

    expect(loadLocalImage).toHaveBeenCalledWith('/repo/resources/icon.png', 'resources/icon.png');
    const placeholder = container.querySelector<HTMLElement>('span[role="img"]');
    expect(placeholder?.getAttribute('aria-label')).toBe('icon');
    expect(placeholder?.style.width).toBe('80px');
    expect(placeholder?.style.height).toBe('48px');
    expect(container.querySelector('img')).toBeNull();

    // 尺寸归一化：非纯数字字符串原样保留，缺省值回落 48px
    await act(async () => {
      root.render(
        <MdPreviewImgView
          docPath="/repo/README.md"
          cacheScope="s1"
          loadLocalImage={loadLocalImage}
          src="resources/icon.png"
          alt="icon"
          width="50%"
        />,
      );
    });
    const resized = container.querySelector<HTMLElement>('span[role="img"]');
    expect(resized?.style.width).toBe('50%');
    expect(resized?.style.height).toBe('48px');

    await act(async () => {
      resolveLocal('data:image/png;base64,LOCAL');
      await Promise.resolve();
    });
    const img = container.querySelector('img');
    expect(img?.getAttribute('src')).toBe('data:image/png;base64,LOCAL');
    expect(img?.getAttribute('alt')).toBe('icon');
  });

  it('本地图片读取返回 null 时展示错误占位（优先 alt，其次解析后的路径）', async () => {
    const loadLocalImage = vi.fn(async () => null);
    await act(async () => {
      root.render(
        <MdPreviewImgView
          docPath="/repo/README.md"
          cacheScope="s1"
          loadLocalImage={loadLocalImage}
          src="resources/missing.png"
          alt="missing"
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const failed = container.querySelector<HTMLElement>('span[role="img"]');
    expect(failed?.textContent).toBe('missing');
    expect(failed?.getAttribute('aria-label')).toBe('missing');

    await act(async () => {
      root.render(
        <MdPreviewImgView
          docPath="/repo/README.md"
          cacheScope="s2"
          loadLocalImage={loadLocalImage}
          src="resources/other-missing.png"
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    const failedNoAlt = container.querySelector<HTMLElement>('span[role="img"]');
    expect(failedNoAlt?.textContent).toBe('/repo/resources/other-missing.png');
    expect(failedNoAlt?.getAttribute('aria-label')).toBe('/repo/resources/other-missing.png');
  });

  it('本地图片读取 reject 时展示错误占位', async () => {
    let rejectLocal: (reason: Error) => void = () => {};
    const loadLocalImage = vi.fn(
      () =>
        new Promise<string | null>((_resolve, reject) => {
          rejectLocal = reject;
        }),
    );

    await act(async () => {
      root.render(
        <MdPreviewImgView
          docPath="/repo/README.md"
          cacheScope="s1"
          loadLocalImage={loadLocalImage}
          src="resources/broken.png"
          alt="broken"
        />,
      );
    });
    await act(async () => {
      rejectLocal(new Error('read failed'));
      await Promise.resolve();
    });

    const failed = container.querySelector<HTMLElement>('span[role="img"]');
    expect(failed?.textContent).toBe('broken');
    expect(failed?.getAttribute('aria-label')).toBe('broken');
  });

  it('卸载后迟到的成功响应被 alive 守卫丢弃，不再更新 DOM', async () => {
    let resolveLate: (value: string | null) => void = () => {};
    const loadLocalImage = vi.fn(
      () =>
        new Promise<string | null>((resolve) => {
          resolveLate = resolve;
        }),
    );

    await act(async () => {
      root.render(
        <MdPreviewImgView
          docPath="/repo/README.md"
          cacheScope="s1"
          loadLocalImage={loadLocalImage}
          src="resources/late-ok.png"
          alt="late"
        />,
      );
    });
    act(() => {
      root.render(null);
    });

    await act(async () => {
      resolveLate('data:image/png;base64,LATE');
      await Promise.resolve();
    });
    expect(container.innerHTML).toBe('');
  });

  it('卸载后迟到的失败响应被 alive 守卫丢弃，不再更新 DOM', async () => {
    let rejectLate: (reason: Error) => void = () => {};
    const loadLocalImage = vi.fn(
      () =>
        new Promise<string | null>((_resolve, reject) => {
          rejectLate = reject;
        }),
    );

    await act(async () => {
      root.render(
        <MdPreviewImgView
          docPath="/repo/README.md"
          cacheScope="s1"
          loadLocalImage={loadLocalImage}
          src="resources/late-fail.png"
          alt="late"
        />,
      );
    });
    act(() => {
      root.render(null);
    });

    await act(async () => {
      rejectLate(new Error('late read failed'));
      await Promise.resolve();
    });
    expect(container.innerHTML).toBe('');
  });
});
