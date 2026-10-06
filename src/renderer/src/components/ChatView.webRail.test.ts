// @vitest-environment jsdom
/**
 * 内置浏览器 rail 钮「图标高亮源」（hasLoadedWebPage）契约：
 * - 有页签加载了网页 = 组内任一 tab（含冻结的后台 / agent tab）的 url 是真实页面；
 * - 不管页面进行状态：loading / error / crashed 的活动页同样算「已载入」，图标恒亮；
 * - 空白新页（'' / about:blank）与组销毁（state undefined / tabs 清空）不算，图标不亮；
 * - 面板折叠与否不参与该判定 —— 展开态由按钮 active 的背景色接管（见 RailButton 用例）。
 */
import { describe, expect, it } from 'vitest';

import { WEB_VIEW_OFF } from '@shared/webBrowser';
import type { WebTabInfo, WebViewState } from '@shared/webBrowser';
import { hasLoadedWebPage } from './ChatView';

const tab = (url: string, over: Partial<WebTabInfo> = {}): WebTabInfo => ({
  id: 'tab-1',
  title: '',
  url,
  frozen: false,
  keepAlive: true,
  owner: 'user',
  sessionId: 's1',
  ...over,
});

const state = (over: Partial<WebViewState>): WebViewState => ({ ...WEB_VIEW_OFF, sessionId: 's1', ...over });

describe('内置浏览器 rail 图标高亮源 hasLoadedWebPage', () => {
  it('未建组（state undefined）→ 不亮', () => {
    expect(hasLoadedWebPage(undefined)).toBe(false);
  });

  it('组销毁态（off + tabs 清空）→ 不亮', () => {
    expect(hasLoadedWebPage(state({ status: 'off' }))).toBe(false);
  });

  it('只有空白新页（url 空 / about:blank）→ 不亮', () => {
    expect(hasLoadedWebPage(state({ status: 'ready', tabs: [tab('')] }))).toBe(false);
    expect(hasLoadedWebPage(state({ status: 'ready', url: 'about:blank', tabs: [tab('about:blank')] }))).toBe(false);
  });

  it('活动页已载入（ready）→ 亮', () => {
    expect(hasLoadedWebPage(state({ status: 'ready', url: 'https://a.test', tabs: [tab('https://a.test')] }))).toBe(true);
  });

  it('不管页面进行状态：loading / error / crashed 一律亮', () => {
    for (const status of ['loading', 'error', 'crashed', 'unresponsive'] as const) {
      expect(
        hasLoadedWebPage(state({ status, url: 'https://a.test', tabs: [tab('https://a.test')] })),
      ).toBe(true);
    }
  });

  it('已载页的 tab 在后台位（冻结 + 活动 tab 是空白新页）→ 仍亮', () => {
    expect(
      hasLoadedWebPage(
        state({
          status: 'ready',
          tabs: [tab('', { id: 'tab-2' }), tab('https://bg.test', { id: 'tab-1', frozen: true, owner: 'agent' })],
        }),
      ),
    ).toBe(true);
  });
});
