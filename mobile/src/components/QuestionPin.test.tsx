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
import { client } from '../store/remoteStore';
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

  it('局部窗口上方提问尚未加载时，按需拉取轻量目录并钉住最近一条历史提问', async () => {
    const call = vi.spyOn(client, 'call').mockResolvedValue({
      totalMessages: 200,
      items: [
        { id: 'u-later', turnIndex: 2, msgIndex: 140, question: '窗口内的后续提问' },
        { id: 'u-old', turnIndex: 0, msgIndex: 20, question: '更早的提问' },
        { id: 'u-previous', turnIndex: 1, msgIndex: 80, question: '窗口前最近提问' },
      ],
    });
    scroller.scrollTop = 100;
    const onJump = vi.fn();
    renderPin({
      sessionId: 's-outline',
      scrollRef: { current: scroller },
      messages: [],
      windowStart: 100,
      windowTotal: 200,
      onJump,
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith('session.getTurnOutline', { sessionId: 's-outline' });
    const btn = host.querySelector('button');
    expect(btn?.textContent).toBe('窗口前最近提问');
    act(() => {
      btn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onJump).toHaveBeenCalledWith('u-previous');
    expect(scroller.scrollTop).toBe(100);
  });

  it('视口进入内部缺口右侧时，优先钉住缺口内最近提问而非缺口前的已加载提问', async () => {
    vi.spyOn(client, 'call').mockResolvedValue({
      totalMessages: 200,
      items: [
        { id: 'u-prefix', turnIndex: 0, msgIndex: 10, question: '缺口前提问' },
        { id: 'u-gap-old', turnIndex: 1, msgIndex: 60, question: '缺口内较早提问' },
        { id: 'u-gap-latest', turnIndex: 2, msgIndex: 140, question: '缺口内最近提问' },
        { id: 'u-tail', turnIndex: 3, msgIndex: 160, question: '缺口后提问' },
      ],
    });
    const prefix = document.createElement('div');
    prefix.setAttribute('data-msg-id', 'u-prefix');
    Object.defineProperty(prefix, 'offsetTop', { value: 0, configurable: true });
    Object.defineProperty(prefix, 'offsetHeight', { value: 40, configurable: true });
    content.appendChild(prefix);
    const tail = document.createElement('div');
    tail.setAttribute('data-item-key', 'tail-key');
    Object.defineProperty(tail, 'offsetTop', { value: 100, configurable: true });
    Object.defineProperty(tail, 'offsetHeight', { value: 40, configurable: true });
    content.appendChild(tail);
    scroller.scrollTop = 200;

    renderPin({
      sessionId: 's-gap',
      scrollRef: { current: scroller },
      messages: [userMsg('u-prefix', '缺口前提问')],
      windowGapStart: 50,
      windowGapEnd: 150,
      windowGapTailKey: 'tail-key',
      windowTotal: 200,
      onJump: vi.fn(),
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(host.querySelector('button')?.textContent).toBe('缺口内最近提问');
  });

  it('目录拉取失败后退避 5 秒自动重试，成功后恢复胶囊', async () => {
    const call = vi
      .spyOn(client, 'call')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({
        totalMessages: 200,
        items: [{ id: 'u-previous', turnIndex: 0, msgIndex: 80, question: '恢复显示的历史提问' }],
      });
    scroller.scrollTop = 100;
    renderPin({
      sessionId: 's-retry',
      scrollRef: { current: scroller },
      messages: [],
      windowStart: 100,
      windowTotal: 200,
      onJump: vi.fn(),
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(call).toHaveBeenCalledTimes(1);
    expect(host.querySelector('button')).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4999);
    });
    expect(call).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(call).toHaveBeenCalledTimes(2);
    expect(host.querySelector('button')?.textContent).toBe('恢复显示的历史提问');
  });

  it('吸顶胶囊展开行内 ⟦SL:id⟧ 胶囊（不暴露裸标记）', async () => {
    scroller.scrollTop = 500;
    const node = document.createElement('div');
    node.setAttribute('data-msg-id', 'u-sl');
    Object.defineProperty(node, 'offsetTop', { value: 10, configurable: true });
    Object.defineProperty(node, 'offsetHeight', { value: 40, configurable: true });
    content.appendChild(node);

    renderPin({
      sessionId: 's-sl',
      scrollRef: { current: scroller },
      messages: [
        {
          id: 'u-sl',
          kind: 'user',
          text: 'Compare ⟦SL:sl_1⟧ now',
          turnId: 1,
          createdAt: 1000,
          sessionLinks: [
            { id: 'sl_1', targetSessionId: 's-auth', targetTitle: 'Auth', mode: 'read', readScope: 'recent_3' },
          ],
        } as unknown as RemoteMessage,
      ],
      onJump: vi.fn(),
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(host.querySelector('button')?.textContent).toBe('Compare [📖 Auth] now');

    // 移动端直传 standalone sessionLinks（正文不含 ⟦SL:id⟧）：吸顶胶囊同样包含目标引用摘要
    renderPin({
      sessionId: 's-sl',
      scrollRef: { current: scroller },
      messages: [
        {
          id: 'u-sl',
          kind: 'user',
          text: 'Check this',
          turnId: 1,
          createdAt: 1000,
          sessionLinks: [
            { id: 'sl_mob', targetSessionId: 's-auth', targetTitle: 'Auth', mode: 'read', readScope: 'recent_3' },
          ],
        } as unknown as RemoteMessage,
      ],
      onJump: vi.fn(),
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(host.querySelector('button')?.textContent).toBe('📖 Auth Check this');

    // 严格 <session_link_return> 自动回传消息不成为吸顶提问
    const nodeReal = document.createElement('div');
    nodeReal.setAttribute('data-msg-id', 'u-real');
    Object.defineProperty(nodeReal, 'offsetTop', { value: 5, configurable: true });
    Object.defineProperty(nodeReal, 'offsetHeight', { value: 20, configurable: true });
    content.appendChild(nodeReal);
    const nodeRet = document.createElement('div');
    nodeRet.setAttribute('data-msg-id', 'u-ret');
    Object.defineProperty(nodeRet, 'offsetTop', { value: 35, configurable: true });
    Object.defineProperty(nodeRet, 'offsetHeight', { value: 20, configurable: true });
    content.appendChild(nodeRet);
    renderPin({
      sessionId: 's-sl',
      scrollRef: { current: scroller },
      messages: [
        userMsg('u-real', '真实提问', 1),
        userMsg(
          'u-ret',
          '<session_link_return link_id="sl_1" from_session="B" from_title="Worker">\nCompleted.\n</session_link_return>',
          2,
        ),
      ],
      onJump: vi.fn(),
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(host.querySelector('button')?.textContent).toBe('真实提问');
  });

  it('windowMinStart（SideChat forkSeedCount 边界）：未越过种子下界不查目录，越过时只钉住下界内的提问', async () => {
    const call = vi.spyOn(client, 'call').mockResolvedValue({
      totalMessages: 160,
      items: [
        { id: 'u-seed', turnIndex: 0, msgIndex: 20, question: '父对话种子提问（不应出现）' },
        { id: 'u-branch-early', turnIndex: 1, msgIndex: 80, question: '分支内更早提问' },
      ],
    });
    scroller.scrollTop = 100;

    // 1. windowStart === windowMinStart（分支已加载到种子起点）：不再误查 session.getTurnOutline
    renderPin({
      sessionId: 's-side-seed',
      scrollRef: { current: scroller },
      messages: [],
      windowStart: 50,
      windowMinStart: 50,
      windowTotal: 160,
      onJump: vi.fn(),
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(call).not.toHaveBeenCalled();
    expect(host.querySelector('button')).toBeNull();

    // 2. windowStart > windowMinStart：拉取目录并只匹配 [windowMinStart, windowStart) 区间
    renderPin({
      sessionId: 's-side-seed',
      scrollRef: { current: scroller },
      messages: [],
      windowStart: 100,
      windowMinStart: 50,
      windowTotal: 160,
      onJump: vi.fn(),
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(call).toHaveBeenCalledTimes(1);
    expect(host.querySelector('button')?.textContent).toBe('分支内更早提问');

    // 3. 若目录里只有种子区间的项（< windowMinStart），绝不越界钉住父历史
    call.mockResolvedValueOnce({
      totalMessages: 160,
      items: [{ id: 'u-seed-only', turnIndex: 0, msgIndex: 30, question: '父历史提问' }],
    });
    renderPin({
      sessionId: 's-side-seed-only',
      scrollRef: { current: scroller },
      messages: [],
      windowStart: 100,
      windowMinStart: 50,
      windowTotal: 160,
      onJump: vi.fn(),
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(host.querySelector('button')).toBeNull();

    // 4. 未加载历史中的纯文档提问（outline 含 documentNames/documentCount）：优先显示文档名/ [文档]，不退化为 [图片]
    call.mockResolvedValueOnce({
      totalMessages: 160,
      items: [
        {
          id: 'u-side-doc',
          turnIndex: 0,
          msgIndex: 80,
          question: '',
          imageOnly: true,
          documentCount: 1,
          documentNames: ['architecture.pdf'],
        },
      ],
    });
    const onDocJump = vi.fn();
    renderPin({
      sessionId: 's-side-doc-outline',
      scrollRef: { current: scroller },
      messages: [],
      windowStart: 100,
      windowMinStart: 50,
      windowTotal: 160,
      onJump: onDocJump,
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const outlineDocBtn = host.querySelector('button')!;
    expect(outlineDocBtn.textContent).toBe('[文档] architecture.pdf');
    await act(async () => {
      outlineDocBtn.click();
    });
    expect(onDocJump).toHaveBeenCalledWith('u-side-doc');

    // 仅 documentCount 无名称 → 兜底 [文档]；纯图片 → 保持 [图片]
    call.mockResolvedValueOnce({
      totalMessages: 160,
      items: [{ id: 'u-side-doc-cnt', turnIndex: 0, msgIndex: 82, question: '', imageOnly: true, documentCount: 2 }],
    });
    renderPin({
      sessionId: 's-side-doc-count-outline',
      scrollRef: { current: scroller },
      messages: [],
      windowStart: 100,
      windowMinStart: 50,
      windowTotal: 160,
      onJump: vi.fn(),
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(host.querySelector('button')?.textContent).toBe('[文档]');

    call.mockResolvedValueOnce({
      totalMessages: 160,
      items: [{ id: 'u-side-img-outline', turnIndex: 0, msgIndex: 84, question: '', imageOnly: true }],
    });
    renderPin({
      sessionId: 's-side-img-outline',
      scrollRef: { current: scroller },
      messages: [],
      windowStart: 100,
      windowMinStart: 50,
      windowTotal: 160,
      onJump: vi.fn(),
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(host.querySelector('button')?.textContent).toBe('[图片]');
  });

  it('纯文档提问（documentCount / documentNames）滚出视口时接替前文字提问展示文档摘要并精确回跳', async () => {
    const prevTextMsg = userMsg('u-prev-text', '上一轮文字提问', 1);
    const nodePrev = document.createElement('div');
    nodePrev.setAttribute('data-msg-id', 'u-prev-text');
    Object.defineProperty(nodePrev, 'offsetTop', { value: 5, configurable: true });
    Object.defineProperty(nodePrev, 'offsetHeight', { value: 30, configurable: true });
    content.appendChild(nodePrev);

    const docMsg1 = {
      id: 'u-doc-named',
      kind: 'user',
      text: '',
      turnId: 2,
      createdAt: 1000,
      documentCount: 1,
      documentNames: ['design-spec.pdf'],
    } as unknown as RemoteMessage;
    const nodeNamed = document.createElement('div');
    nodeNamed.setAttribute('data-msg-id', 'u-doc-named');
    Object.defineProperty(nodeNamed, 'offsetTop', { value: 50, configurable: true });
    Object.defineProperty(nodeNamed, 'offsetHeight', { value: 30, configurable: true });
    content.appendChild(nodeNamed);

    const onJump = vi.fn();
    scroller.scrollTop = 120;
    renderPin({
      sessionId: 's-doc',
      scrollRef: { current: scroller },
      messages: [prevTextMsg, docMsg1],
      onJump,
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    const docBtn = host.querySelector('button')!;
    expect(docBtn.textContent).toBe('[文档] design-spec.pdf');
    await act(async () => {
      docBtn.click();
    });
    expect(onJump).toHaveBeenCalledWith('u-doc-named');

    const docMsgCountOnly = {
      id: 'u-doc-count',
      kind: 'user',
      text: '   ',
      turnId: 3,
      createdAt: 2000,
      documentCount: 2,
    } as unknown as RemoteMessage;
    const nodeCountOnly = document.createElement('div');
    nodeCountOnly.setAttribute('data-msg-id', 'u-doc-count');
    Object.defineProperty(nodeCountOnly, 'offsetTop', { value: 90, configurable: true });
    Object.defineProperty(nodeCountOnly, 'offsetHeight', { value: 30, configurable: true });
    content.appendChild(nodeCountOnly);

    scroller.scrollTop = 160;
    renderPin({
      sessionId: 's-doc',
      scrollRef: { current: scroller },
      messages: [prevTextMsg, docMsg1, docMsgCountOnly],
      onJump,
    });
    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'));
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(host.querySelector('button')?.textContent).toBe('[文档]');
  });

  it('jumping=true 飞行期冻结 push 位移并抑制 question-pin 入场动画，释放后立即恢复最新位移', async () => {
    const node1 = document.createElement('div');
    node1.setAttribute('data-msg-id', 'u-1');
    Object.defineProperty(node1, 'offsetTop', { value: 10, configurable: true });
    Object.defineProperty(node1, 'offsetHeight', { value: 30, configurable: true });
    content.appendChild(node1);

    const node2 = document.createElement('div');
    node2.setAttribute('data-msg-id', 'u-2');
    Object.defineProperty(node2, 'offsetTop', { value: 130, configurable: true });
    Object.defineProperty(node2, 'offsetHeight', { value: 30, configurable: true });
    content.appendChild(node2);

    const msgs = [userMsg('u-1', '第一问', 1), userMsg('u-2', '第二问', 2)];
    scroller.scrollTop = 100; // nextTop = 30，无 push
    renderPin({
      sessionId: 's-jump-freeze',
      scrollRef: { current: scroller },
      messages: msgs,
      jumping: false,
      onJump: vi.fn(),
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    const btnBefore = host.querySelector('button')!;
    expect(btnBefore.className).toContain('question-pin');
    expect(btnBefore.parentElement?.style.transform ?? '').toBe('');

    // 进入 jumping=true 并滚动使 u-2 侵入顶缘 push 区（130 - 122 = 8 < 14）
    renderPin({
      sessionId: 's-jump-freeze',
      scrollRef: { current: scroller },
      messages: msgs,
      jumping: true,
      onJump: vi.fn(),
    });
    scroller.scrollTop = 122;
    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'));
      await vi.advanceTimersByTimeAsync(100);
    });
    const btnJumping = host.querySelector('button')!;
    expect(btnJumping.className).not.toContain('question-pin');
    expect(btnJumping.parentElement?.style.transform ?? '').toBe('');

    // 释放 jumping=false：立即应用最新负向 translateY 上推位移
    renderPin({
      sessionId: 's-jump-freeze',
      scrollRef: { current: scroller },
      messages: msgs,
      jumping: false,
      onJump: vi.fn(),
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    const btnReleased = host.querySelector('button')!;
    expect(btnReleased.parentElement?.style.transform).toMatch(/translateY\(-\d+px\)/);
  });
});
