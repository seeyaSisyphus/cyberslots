// @vitest-environment jsdom
/**
 * DiffView 三档布局（单栏统一 / 左右两栏 / 上下两栏）组件级冒烟测试：
 *  - 单栏模式只有一条统一行流，不渲染两栏容器；
 *  - 两栏模式渲染 before/after 两个滚动容器：ctx 行两侧各一份，del 只在改前侧、
 *    add 只在改后侧，对侧没有对应行的位置渲染斜纹占位行（.diff-filler）；
 *  - 布局按钮切换并落 localStorage（跨会话记忆）。
 * 对齐算法的边界由 src/shared/diffRows.test.ts（alignRows 共享真源）覆盖，这里只验接线与 DOM 结构。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionChangeDiff } from '@shared/ipc';

import DiffView from './DiffView';
import { useChatStore } from '../../store/chatStore';
import { resetUiPreferenceStoreForTest } from '../../store/uiPreferenceStore';

// jsdom 没有 scrollIntoView：打开 diff 后组件会定位首个改动块，挂空实现即可。
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => undefined;
}

const PATH = 'D:/demo/a.ts';
/** 改一行（b→X）+ 删一行（d）：两栏模式应出现一次配对行与一处对侧占位行。 */
const DIFF: SessionChangeDiff = { path: PATH, before: 'a\nb\nc\nd', after: 'a\nX\nc' };

let root: Root | null = null;
let host: HTMLElement | null = null;

beforeEach(() => {
  resetUiPreferenceStoreForTest();
  (window as unknown as { cyberslots: unknown }).cyberslots = {
    sessionChangesDiff: () => Promise.resolve(DIFF),
  };
  useChatStore.setState({ settings: { language: 'zh' } as never, diffComments: {} });
});

afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  resetUiPreferenceStoreForTest();
});

async function render(layout: 'inline' | 'side' | 'stack'): Promise<HTMLElement> {
  localStorage.setItem('cs.diffLayout', layout);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <DiffView
        sessionId="s1"
        path={PATH}
        nonce={1}
        root="D:/demo"
        onClose={() => undefined}
        onRevert={() => undefined}
      />,
    );
  });
  return host;
}

const paneOf = (el: HTMLElement, side: 'before' | 'after'): HTMLElement =>
  el.querySelector<HTMLElement>(`[data-diff-pane="${side}"]`)!;

describe('DiffView 布局切换', () => {
  it('单栏：不渲染两栏容器与占位行', async () => {
    const el = await render('inline');
    expect(el.querySelectorAll('[data-diff-pane]')).toHaveLength(0);
    expect(el.querySelectorAll('.diff-filler')).toHaveLength(0);
    expect(el.querySelector('[data-diff-layout="inline"]')!.getAttribute('aria-pressed')).toBe('true');
  });

  it('左右两栏：删除只留改前侧、新增只留改后侧，对侧补占位行', async () => {
    const el = await render('side');
    expect(el.querySelectorAll('[data-diff-pane]')).toHaveLength(2);
    const before = paneOf(el, 'before');
    const after = paneOf(el, 'after');
    // ctx 行两侧各一份；删除行只在改前侧，新增行只在改后侧
    expect(before.textContent).toContain('b');
    expect(before.textContent).not.toContain('X');
    expect(after.textContent).toContain('X');
    expect(after.textContent).not.toContain('b');
    // 纯删除行在改后侧没有对应行 → 一个斜纹占位行
    expect(after.querySelectorAll('.diff-filler')).toHaveLength(1);
    expect(before.querySelectorAll('.diff-filler')).toHaveLength(0);
  });

  it('上下两栏：容器竖排，两侧内容与左右模式一致', async () => {
    const el = await render('stack');
    const before = paneOf(el, 'before');
    const after = paneOf(el, 'after');
    expect(before.parentElement!.className).toContain('flex-col');
    expect(before.textContent).toContain('b');
    expect(after.textContent).toContain('X');
    expect(after.querySelectorAll('.diff-filler')).toHaveLength(1);
  });

  it('点布局按钮即切换并写入 localStorage', async () => {
    const el = await render('inline');
    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-diff-layout="side"]')!.click();
    });
    expect(localStorage.getItem('cs.diffLayout')).toBe('side');
    expect(el.querySelectorAll('[data-diff-pane]')).toHaveLength(2);
    expect(el.querySelector('[data-diff-layout="side"]')!.getAttribute('aria-pressed')).toBe('true');
  });

  it('发送 diff 批注：异步直发拒绝或入队失败时不得标 sent，仅权威受理后才标 sent', async () => {
    const origSend = useChatStore.getState().sendPromptTo;
    const origEnqueue = useChatStore.getState().enqueueTo;
    try {
      // 1) 空闲直发异步拒绝 → 批注保持 unsent（sentAt === undefined）
      let rejectSend!: (err: Error) => void;
      const sendReject = vi.fn(() => new Promise<void>((_res, rej) => { rejectSend = rej; }));
      useChatStore.setState({
        sessions: [{ id: 's1', status: 'idle', engine: 'claude' } as never],
        sending: {},
        dispatching: {},
        undoing: {},
        queues: {},
        diffComments: {
          s1: [{ id: 'c1', path: PATH, line: 2, body: '这里改成常量', createdAt: 1 }],
        },
        sendPromptTo: sendReject as never,
        enqueueTo: vi.fn(async () => true) as never,
      });
      const el = await render('inline');
      const sendBtn = [...el.querySelectorAll('button')].find((b) => b.querySelector('svg.lucide-send') !== null);
      expect(sendBtn).toBeTruthy();

      await act(async () => {
        sendBtn!.click();
        await Promise.resolve();
      });
      // 尚未 settle 时不得提前标 sent
      expect(useChatStore.getState().diffComments.s1?.[0]?.sentAt).toBeUndefined();

      await act(async () => {
        rejectSend(new Error('ipc rejected'));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(useChatStore.getState().diffComments.s1?.[0]?.sentAt).toBeUndefined();

      // 2) 忙碌入队权威失败（enqueueTo 返回 false）→ 同样保持 unsent
      useChatStore.setState({
        sessions: [{ id: 's1', status: 'running', engine: 'claude' } as never],
        enqueueTo: vi.fn(async () => false) as never,
      });
      await act(async () => {
        sendBtn!.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(useChatStore.getState().diffComments.s1?.[0]?.sentAt).toBeUndefined();

      // 3) 忙碌入队权威确认（enqueueTo 返回 true）→ 标 sentAt
      useChatStore.setState({
        enqueueTo: vi.fn(async () => true) as never,
      });
      await act(async () => {
        sendBtn!.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(useChatStore.getState().diffComments.s1?.[0]?.sentAt).toEqual(expect.any(Number));
    } finally {
      useChatStore.setState({
        sessions: [],
        sending: {},
        dispatching: {},
        undoing: {},
        queues: {},
        diffComments: {},
        sendPromptTo: origSend,
        enqueueTo: origEnqueue,
      });
    }
  });
});
