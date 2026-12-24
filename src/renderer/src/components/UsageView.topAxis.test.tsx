// @vitest-environment jsdom
/**
 * UsageView 顶部轴线对齐回归测试：
 * 验证用量统计大标题（h1）与左侧返回按钮对齐在同一顶部水平轴线（top-2.5 / pt-2.5），
 * 消除原独立返回行占位导致的内容区下沉 40px+ 错位，并具备小屏防重叠安全保护。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { useChatStore } from '../store/chatStore';
import UsageView from './UsageView';

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  useChatStore.setState({
    shellView: { kind: 'usage' },
    settings: {
      engineOrder: ['codex'],
    } as never,
  });

  window.cyberslots = new Proxy(
    {
      usageStats: () =>
        Promise.resolve({
          bucketMs: 3600000,
          buckets: [],
          totals: {
            totalTokens: 0,
            inputTokens: 0,
            outputTokens: 0,
            cachedTokens: 0,
            questions: 0,
            requests: 0,
            costUsd: 0,
            costPartial: false,
          },
          byModel: [],
        }),
      ompQuotaGet: () => Promise.resolve(null),
      providerQuotasGet: () => Promise.resolve([]),
    } as unknown as typeof window.cyberslots,
    {
      get(target, prop) {
        if (prop in target) return (target as unknown as Record<string, unknown>)[prop as string];
        if (typeof prop === 'string' && !prop.startsWith('__')) return () => Promise.resolve(undefined);
        return Reflect.get(target, prop);
      },
    },
  );
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  useChatStore.setState({
    shellView: null,
  });
});

describe('UsageView 顶部轴线对齐', () => {
  it('返回按钮浮于左上角 top-2.5，滚动区 pt-[17px] 与标题 leading-7 同轴对齐', async () => {
    await act(async () => {
      root.render(<UsageView />);
    });

    const backBtnContainer = container.querySelector('.pointer-events-none.absolute');
    expect(backBtnContainer, '未找到返回按钮定位外层').toBeTruthy();
    expect(backBtnContainer!.className).toContain('top-2.5');
    expect(backBtnContainer!.className).toContain('left-6');

    const scroller = container.querySelector('.scroll-quiet');
    expect(scroller, '未找到用量滚动容器').toBeTruthy();
    expect(scroller!.className).toContain('pt-[17px]');

    const title = container.querySelector<HTMLHeadingElement>('h1[data-usage-title]');
    expect(title, '未找到用量统计主标题').toBeTruthy();
    expect(title!.className).toContain('leading-7');

    const topBar = title!.closest('.flex.flex-wrap');
    expect(topBar, '未找到顶栏容器').toBeTruthy();
    expect(topBar!.className).toContain('pl-24');
    expect(topBar!.className).toContain('xl:pl-0');
  });
});
