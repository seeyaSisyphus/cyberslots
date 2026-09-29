/**
 * @vitest-environment jsdom
 *
 * QuestionPin 移动端吸顶提问胶囊规格单测：
 * 1. 无 user 消息或提问尚未滚出视口时：不渲染（返回 null）；
 * 2. 提问底缘滚出视口顶端时：浮出右对齐吸顶胶囊并展示纯提问文本（无 ↑ 箭头，呼应用户气泡）；
 * 3. 点击吸顶胶囊：只上报目标 id（触发 onJump 回调），绝不自行滚动、绝不写 scrollTop 或加脉冲高亮（定位事务归 SessionPage）；
 * 4. 多轮对话滚动推进：底缘越过顶部的最新提问成为当前钉住项；
 * 5. hidden 为 true 时（如顶部同步条浮现）：强制隐藏不渲染，防视觉遮挡。
 */

import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

import { QuestionPin, type QuestionPinProps } from './QuestionPin';
import { useI18nStore } from '../i18n';
import type { RemoteMessage } from '../rpc/protocol';



const globalTarget = globalThis as typeof globalThis & { ResizeObserver: unknown; IS_REACT_ACT_ENVIRONMENT?: boolean };

let host: HTMLDivElement;
let root: Root;

function renderPin(props: QuestionPinProps): void {
  act(() => {
    root.render(React.createElement(QuestionPin, props));
  });
}

function userMsg(id: string, text: string, turnId = 1, imageCount?: number): RemoteMessage {
  return {
    id,
    kind: 'user',
    text,
    turnId,
    createdAt: 1000,
    ...(imageCount ? { imageCount } : {}),
  } as unknown as RemoteMessage;
}

describe('QuestionPin 移动端吸顶提问胶囊', () => {
  let scroller: HTMLDivElement;
  let content: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers();
    useI18nStore.getState().setLocale('zh');
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    // 模拟滚动容器与内容区
    scroller = document.createElement('div');
    content = document.createElement('div');
    scroller.appendChild(content);
    document.body.appendChild(scroller);

    // 给 scroller 模拟 scrollTo 方法
    scroller.scrollTo = vi.fn((opts?: ScrollToOptions | number) => {
      if (typeof opts === 'object' && opts && typeof opts.top === 'number') {
        scroller.scrollTop = opts.top;
      }
    }) as unknown as typeof scroller.scrollTo;
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    scroller.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('无用户提问或提问底缘未滚出视口时，不渲染胶囊', () => {
    const scrollRef = { current: scroller };
    renderPin({
      sessionId: 's-1',
      scrollRef,
      messages: [],
      onJump: vi.fn(),
    });
    expect(host.querySelector('button')).toBeNull();

    // 提问在视口内（offsetTop=50, offsetHeight=40, scroller.scrollTop=0）
    const msgEl = document.createElement('div');
    msgEl.setAttribute('data-msg-id', 'u-1');
    Object.defineProperty(msgEl, 'offsetTop', { value: 50, configurable: true });
    Object.defineProperty(msgEl, 'offsetHeight', { value: 40, configurable: true });
    content.appendChild(msgEl);

    renderPin({
      sessionId: 's-1',
      scrollRef,
      messages: [userMsg('u-1', '你好，请帮我分析代码')],
      onJump: vi.fn(),
    });
    expect(host.querySelector('button')).toBeNull();
  });

  it('提问底缘完全滚出视口顶端时，展示吸顶胶囊与提问文本', () => {
    const scrollRef = { current: scroller };
    const msgEl = document.createElement('div');
    msgEl.setAttribute('data-msg-id', 'u-1');
    Object.defineProperty(msgEl, 'offsetTop', { value: 10, configurable: true });
    Object.defineProperty(msgEl, 'offsetHeight', { value: 40, configurable: true });
    content.appendChild(msgEl);

    // 视口已向下滚动到 100px（10 + 40 = 50 < 100 + 4，已完全滚出）
    scroller.scrollTop = 100;

    renderPin({
      sessionId: 's-1',
      scrollRef,
      messages: [userMsg('u-1', '如何优化移动端性能？')],
      onJump: vi.fn(),
    });

    const btn = host.querySelector('button');
    expect(btn).not.toBeNull();
    expect(btn?.textContent).toBe('如何优化移动端性能？');
    expect(btn?.textContent).not.toContain('↑');
    expect(btn?.getAttribute('aria-label')).toBe('回到这条提问');
    // 验证外层容器右对齐（呼应右浮动的提问气泡）
    const wrap = host.querySelector('.justify-end');
    expect(wrap).not.toBeNull();
  });

  it('点击胶囊只上报目标 id：不写 scrollTop、不加脉冲高亮', () => {
    const scrollRef = { current: scroller };
    const msgEl = document.createElement('div');
    msgEl.setAttribute('data-msg-id', 'u-1');
    Object.defineProperty(msgEl, 'offsetTop', { value: 30, configurable: true });
    Object.defineProperty(msgEl, 'offsetHeight', { value: 50, configurable: true });
    content.appendChild(msgEl);

    scroller.scrollTop = 200;
    const onJump = vi.fn();

    renderPin({
      sessionId: 's-1',
      scrollRef,
      messages: [userMsg('u-1', '实现一个虚拟列表')],
      onJump,
    });

    const btn = host.querySelector('button');
    expect(btn).not.toBeNull();

    act(() => {
      btn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(onJump).toHaveBeenCalledWith('u-1');
    // 定位事务已上交 SessionPage：组件不得自行滚动，也不得改写 scrollTop
    expect(scroller.scrollTo).not.toHaveBeenCalled();
    expect(scroller.scrollTop).toBe(200);
    // 脉冲高亮职责同样已上交：点击当场不加、2s 后也未被组件改动
    expect(msgEl.classList.contains('search-flash')).toBe(false);
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(msgEl.classList.contains('search-flash')).toBe(false);
  });

  it('长会话推进时自动钉住最新已滚出的提问', () => {
    const scrollRef = { current: scroller };
    const msgEl1 = document.createElement('div');
    msgEl1.setAttribute('data-msg-id', 'u-1');
    Object.defineProperty(msgEl1, 'offsetTop', { value: 10, configurable: true });
    Object.defineProperty(msgEl1, 'offsetHeight', { value: 40, configurable: true });
    content.appendChild(msgEl1);

    const msgEl2 = document.createElement('div');
    msgEl2.setAttribute('data-msg-id', 'u-2');
    Object.defineProperty(msgEl2, 'offsetTop', { value: 300, configurable: true });
    Object.defineProperty(msgEl2, 'offsetHeight', { value: 40, configurable: true });
    content.appendChild(msgEl2);

    // 第一阶段：滚动到 150，第一条滚出、第二条未滚出
    scroller.scrollTop = 150;
    renderPin({
      sessionId: 's-1',
      scrollRef,
      messages: [userMsg('u-1', '第一问：关于缓存'), userMsg('u-2', '第二问：关于通信')],
      onJump: vi.fn(),
    });

    let btn = host.querySelector('button');
    expect(btn?.textContent).toContain('第一问：关于缓存');

    // 稳定态守卫：先冲干净第一阶段 effect 挂起的 rAF。此后状态重算只能由真实
    // scroll 事件驱动（回归守卫：曾漏挂 scroll 监听 → 真机滚动时胶囊永不更新）。
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(host.querySelector('button')?.textContent).toContain('第一问：关于缓存');

    // 第二阶段：滚动到 500，第二条也滚出视口顶边缘
    scroller.scrollTop = 500;
    act(() => {
      scroller.dispatchEvent(new Event('scroll'));
    });
    act(() => {
      vi.advanceTimersByTime(50);
    });
    btn = host.querySelector('button');
    expect(btn?.textContent).toContain('第二问：关于通信');
  });

  it('当 hidden 为 true 时，即使提问已滚出也不渲染，防视觉遮挡', () => {
    const scrollRef = { current: scroller };
    const msgEl = document.createElement('div');
    msgEl.setAttribute('data-msg-id', 'u-1');
    Object.defineProperty(msgEl, 'offsetTop', { value: 10, configurable: true });
    Object.defineProperty(msgEl, 'offsetHeight', { value: 40, configurable: true });
    content.appendChild(msgEl);

    scroller.scrollTop = 200;

    renderPin({
      sessionId: 's-1',
      scrollRef,
      messages: [userMsg('u-1', '测试同步条避让')],
      hidden: true,
      onJump: vi.fn(),
    });

    expect(host.querySelector('button')).toBeNull();
  });

  it('纯图片提问（无文字）滚出后钉住该提问并展示 [图片]，不回退到上一条文字提问', () => {
    const scrollRef = { current: scroller };
    const msgEl1 = document.createElement('div');
    msgEl1.setAttribute('data-msg-id', 'u-1');
    Object.defineProperty(msgEl1, 'offsetTop', { value: 10, configurable: true });
    Object.defineProperty(msgEl1, 'offsetHeight', { value: 40, configurable: true });
    content.appendChild(msgEl1);

    const msgEl2 = document.createElement('div');
    msgEl2.setAttribute('data-msg-id', 'u-2');
    Object.defineProperty(msgEl2, 'offsetTop', { value: 300, configurable: true });
    Object.defineProperty(msgEl2, 'offsetHeight', { value: 40, configurable: true });
    content.appendChild(msgEl2);

    // 两条提问均已滚出视口顶边缘；最新一条是纯图片消息
    scroller.scrollTop = 500;
    const onJump = vi.fn();
    renderPin({
      sessionId: 's-1',
      scrollRef,
      messages: [userMsg('u-1', '上一条文字提问'), userMsg('u-2', '', 2, 1)],
      onJump,
    });

    const btn = host.querySelector('button');
    expect(btn).not.toBeNull();
    expect(btn?.textContent).toBe('[图片]');

    // 点击只上报纯图片提问 u-2 的 id：不自行滚动、不改 scrollTop、不加脉冲高亮
    act(() => {
      btn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onJump).toHaveBeenCalledWith('u-2');
    expect(scroller.scrollTo).not.toHaveBeenCalled();
    expect(scroller.scrollTop).toBe(500);
    expect(msgEl2.classList.contains('search-flash')).toBe(false);
  });
});
