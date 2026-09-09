/**
 * @vitest-environment jsdom
 *
 * LiveScreenPill 行为锁定：无活动不渲染；acting 时按源展示文案与摘要（双源并列
 * browser 优先，与桌面 hub auto 源选择同口径）；驻留态（acting=false 余留记录）
 * 转「操作了 ×」定格文案并取最近活动源；点按触发 onOpen。
 * （本仓移动端组件测试约定：store 状态在挂载前设置，见 GoalStatusPill.test.tsx。）
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

import { LiveScreenPill } from './LiveScreenPill';
import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function renderPill(separator = false, onOpen: () => void = () => undefined): void {
  act(() => {
    root.render(React.createElement(LiveScreenPill, { sessionId: 's1', separator, onOpen }));
  });
}

describe('LiveScreenPill', () => {
  beforeEach(() => {
    useI18nStore.getState().setLocale('zh');
    useRemoteStore.setState({ toolActivity: {} });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('无 acting 活动时整行不渲染', () => {
    renderPill();
    expect(host.firstChild).toBeNull();
  });

  it('browser acting 时浮现并展示摘要；点按触发 onOpen', () => {
    useRemoteStore.setState({
      toolActivity: {
        s1: { browser: { sessionId: 's1', kind: 'browser', acting: true, running: 1, summary: '点击 登录', at: 1 } },
      },
    });
    const onOpen = vi.fn();
    renderPill(false, onOpen);
    expect(host.textContent).toContain('正在操作浏览器');
    expect(host.textContent).toContain('点击 登录');
    const btn = host.querySelector('button')!;
    act(() => btn.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('双源并列时 browser 优先', () => {
    useRemoteStore.setState({
      toolActivity: {
        s1: {
          browser: { sessionId: 's1', kind: 'browser', acting: true, running: 1, at: 1 },
          computer: { sessionId: 's1', kind: 'computer', acting: true, running: 1, at: 2 },
        },
      },
    });
    renderPill(true);
    expect(host.textContent).toContain('正在操作浏览器');
    expect(host.textContent).not.toContain('正在操作电脑');
  });

  it('仅 computer acting 时展示桌面文案', () => {
    useRemoteStore.setState({
      toolActivity: {
        s1: { computer: { sessionId: 's1', kind: 'computer', acting: true, running: 2, at: 1 } },
      },
    });
    renderPill();
    expect(host.textContent).toContain('正在操作电脑');
  });

  it('驻留态（acting=false 余留记录）：定格「操作了 ×」文案 + 保留摘要，仍可点开', () => {
    useRemoteStore.setState({
      toolActivity: {
        s1: { browser: { sessionId: 's1', kind: 'browser', acting: false, running: 0, summary: '点击 登录', at: 1 } },
      },
    });
    const onOpen = vi.fn();
    renderPill(false, onOpen);
    expect(host.textContent).toContain('操作了浏览器');
    expect(host.textContent).not.toContain('正在操作');
    expect(host.textContent).toContain('点击 登录');
    const btn = host.querySelector('button')!;
    act(() => btn.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('驻留态双源均静默时取最近活动源（at 大者）', () => {
    useRemoteStore.setState({
      toolActivity: {
        s1: {
          browser: { sessionId: 's1', kind: 'browser', acting: false, running: 0, at: 1 },
          computer: { sessionId: 's1', kind: 'computer', acting: false, running: 0, at: 2 },
        },
      },
    });
    renderPill();
    expect(host.textContent).toContain('操作了电脑');
    expect(host.textContent).not.toContain('操作了浏览器');
  });
});
