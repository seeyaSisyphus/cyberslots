/**
 * @vitest-environment jsdom
 */
import { describe, expect, it } from 'vitest';
import { createRoot } from 'react-dom/client';
import { act } from 'react';

import { HtmlPreviewTitle } from './HtmlPreviewTitle';

describe('HtmlPreviewTitle 跨端共享标题与流式状态组件', () => {
  it('静态完成态：仅渲染类型徽标，不渲染在途 spinner 与生成中', async () => {
    const host = document.createElement('div');
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <HtmlPreviewTitle
          badge="HTML 文档"
          streaming={false}
          generatingLabel="生成中"
        />,
      );
    });

    expect(host.textContent).toContain('HTML 文档');
    expect(host.textContent).not.toContain('生成中');
    expect(host.querySelector('.activity-text')).toBeNull();
    root.unmount();
  });

  it('流式在途态：渲染三星 spinner 与 thinking 同款 activity-text 流光文本（去多余点号间隔）', async () => {
    const host = document.createElement('div');
    const root = createRoot(host);
    const mockSpinner = <span data-testid="mock-spinner">✦✦✦</span>;

    await act(async () => {
      root.render(
        <HtmlPreviewTitle
          badge="HTML 文档"
          streaming={true}
          generatingLabel="生成中"
          spinner={mockSpinner}
        />,
      );
    });

    expect(host.textContent).toContain('HTML 文档');
    expect(host.textContent).not.toContain('·');
    expect(host.textContent).toContain('生成中');
    expect(host.querySelector('[data-testid="mock-spinner"]')).not.toBeNull();

    const activityEl = host.querySelector('.activity-text');
    expect(activityEl).not.toBeNull();
    expect(activityEl?.getAttribute('data-text')).toBe('生成中');
    expect(activityEl?.textContent).toBe('生成中');
    root.unmount();
  });

  it('外部受阻资源：当有 blockedExternalLabel 时附加展示', async () => {
    const host = document.createElement('div');
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <HtmlPreviewTitle
          badge="HTML 片段"
          streaming={false}
          blockedExternalLabel="已阻断 3 个外部资源"
        />,
      );
    });

    expect(host.textContent).toContain('HTML 片段');
    expect(host.textContent).toContain('· 已阻断 3 个外部资源');
    root.unmount();
  });

  it('透传自定义 className 到外层容器', async () => {
    const host = document.createElement('div');
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <HtmlPreviewTitle
          badge="HTML 文档"
          className="font-mono custom-title"
        />,
      );
    });

    const rootSpan = host.firstElementChild as HTMLElement;
    expect(rootSpan.className).toContain('font-mono');
    expect(rootSpan.className).toContain('custom-title');
    root.unmount();
  });
});
