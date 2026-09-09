/**
 * @vitest-environment jsdom
 *
 * ChangesStatusPill 规格单测：
 * 1. 空清单时整行不渲染；
 * 2. 有变更时渲染文件改动数量及增删统计（真减号 U+2212 契约）；
 * 3. 点击整行按钮触发 onOpen 回调；
 * 4. separator 控制顶部细分割线样式；
 * 5. 点击 X 关闭按钮调用 dismissChanges 并播放 rail-row-out 离场动画后卸载；
 * 6. 关闭后清单真更新（增删文件/行数变化）时自动重新出现。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

import { ChangesStatusPill } from './ChangesStatusPill';
import { useI18nStore } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import type { RemoteSessionChangeEntry } from '../rpc/protocol';

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

function entry(path: string, adds = 1, dels = 0, tracked?: boolean): RemoteSessionChangeEntry {
  return { path, name: path.split('/').pop()!, adds, dels, status: 'modified', sessions: 1, ...(tracked === undefined ? {} : { tracked }) };
}

function renderPill(props: React.ComponentProps<typeof ChangesStatusPill>): void {
  act(() => {
    root.render(React.createElement(ChangesStatusPill, props));
  });
}

describe('ChangesStatusPill 移动端输入框上方变更行条', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    useI18nStore.getState().setLocale('zh');
    useRemoteStore.setState({ changesDismissed: {} });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('空清单时整行不渲染', () => {
    renderPill({ sessionId: 's1', entries: [], onOpen: () => undefined });
    expect(host.firstChild).toBeNull();
  });

  it('有变更时正常渲染文件改动文案，且点击整行触发 onOpen', () => {
    const onOpen = vi.fn();
    renderPill({ sessionId: 's1', entries: [entry('D:/demo/a.ts', 42, 8), entry('D:/demo/b.ts', 1)], onOpen });

    expect(host.textContent).toContain('2 个文件改动');
    expect(host.textContent).toContain('+43');
    // 真减号 U+2212 契约
    expect(host.textContent).toContain('\u22128');

    const btn = host.querySelector('button')!;
    expect(btn).not.toBeNull();
    act(() => btn.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('tracked 条目行数才计入增删合计：不可见条目恒 0/0 不参与', () => {
    renderPill({ sessionId: 's1', entries: [entry('D:/demo/a.ts', 3, 1), entry('D:/demo/nested/b.ts', 9, 9, false)], onOpen: () => undefined });
    expect(host.textContent).toContain('+3');
    expect(host.textContent).toContain('\u22121');
    expect(host.textContent).not.toContain('+12');
  });

  it('adds = 0 且 dels = 0 时不渲染数字统计块', () => {
    renderPill({ sessionId: 's1', entries: [entry('D:/demo/a.ts', 0, 0)], onOpen: () => undefined });
    expect(host.textContent).toContain('1 个文件改动');
    expect(host.textContent).not.toContain('+');
    expect(host.textContent).not.toContain('\u2212');
  });

  it('separator=true 时挂载顶部浅色分割线，separator=false 时不带分割线', () => {
    renderPill({ sessionId: 's1', entries: [entry('D:/demo/a.ts')], separator: true, onOpen: () => undefined });
    const wrapper = host.firstChild as HTMLElement;
    expect(wrapper.style.borderTop).toContain('1px solid');

    renderPill({ sessionId: 's1', entries: [entry('D:/demo/a.ts')], separator: false, onOpen: () => undefined });
    const wrapperNoSep = host.firstChild as HTMLElement;
    expect(wrapperNoSep.style.borderTop).toBe('');
  });

  it('英文模式下文案正确展示', () => {
    useI18nStore.getState().setLocale('en');
    renderPill({ sessionId: 's1', entries: [entry('D:/demo/a.ts', 10, 2), entry('D:/demo/b.ts', 0, 0)], onOpen: () => undefined });
    expect(host.textContent).toContain('2 files modified');
    expect(host.textContent).toContain('+10');
    expect(host.textContent).toContain('\u22122');
  });

  it('右侧 X 关闭按钮挂载在 h-5 w-5 定宽插槽内，与待办行条关闭按钮同轴对齐', () => {
    renderPill({ sessionId: 's1', entries: [entry('D:/demo/a.ts')], onOpen: () => undefined });
    const closeBtn = host.querySelector('button[aria-label*="隐藏"]') as HTMLButtonElement;
    expect(closeBtn).not.toBeNull();
    expect(closeBtn.className).toContain('h-5');
    expect(closeBtn.className).toContain('w-5');
    expect(closeBtn.querySelector('svg')).not.toBeNull();
  });

  it('点击 X 关闭按钮播放离场动画后卸载，并记录关闭签名', () => {
    renderPill({ sessionId: 's1', entries: [entry('D:/demo/a.ts', 3, 1)], onOpen: () => undefined });
    expect(host.textContent).toContain('1 个文件改动');

    const closeBtn = host.querySelector('button[aria-label*="隐藏"]') as HTMLButtonElement;
    act(() => {
      closeBtn.click();
    });

    // 点击后立即挂载 rail-row-out 离场动画
    expect(host.querySelector('.bg-bg-panel')?.className).toContain('rail-row-out');

    // 动画计时结束后真正卸载
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(host.innerHTML).toBe('');

    // store 中已记录该会话的变更关闭签名
    expect(useRemoteStore.getState().changesDismissed['s1']).toBe('D:/demo/a.ts:3:1:1');
  });

  it('关闭后清单真更新（新增文件/行数变化）时自动重新出现', () => {
    renderPill({ sessionId: 's1', entries: [entry('D:/demo/a.ts', 3, 1)], onOpen: () => undefined });
    const closeBtn = host.querySelector('button[aria-label*="隐藏"]') as HTMLButtonElement;
    act(() => {
      closeBtn.click();
    });
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(host.innerHTML).toBe('');

    // 行数变化 → 签名变化：自动重新出现
    renderPill({ sessionId: 's1', entries: [entry('D:/demo/a.ts', 5, 1)], onOpen: () => undefined });
    expect(host.textContent).toContain('1 个文件改动');
    expect(host.textContent).toContain('+5');

    // 再关闭后新增文件 → 签名变化：又重新出现
    const closeBtn2 = host.querySelector('button[aria-label*="隐藏"]') as HTMLButtonElement;
    act(() => {
      closeBtn2.click();
    });
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(host.innerHTML).toBe('');

    renderPill({ sessionId: 's1', entries: [entry('D:/demo/a.ts', 5, 1), entry('D:/demo/b.ts', 2)], onOpen: () => undefined });
    expect(host.textContent).toContain('2 个文件改动');
  });

  it('关闭动画进行中清单真更新：离场态自动失效，行条原地弹出展示新内容', () => {
    renderPill({ sessionId: 's1', entries: [entry('D:/demo/a.ts', 3, 1)], onOpen: () => undefined });
    const closeBtn = host.querySelector('button[aria-label*="隐藏"]') as HTMLButtonElement;
    act(() => {
      closeBtn.click();
    });
    expect(host.querySelector('.bg-bg-panel')?.className).toContain('rail-row-out');

    // 210ms 窗口内清单更新（行数变化）→ 签名不匹配 → 离场态解除，带新内容重新弹出
    renderPill({ sessionId: 's1', entries: [entry('D:/demo/a.ts', 9, 2)], onOpen: () => undefined });
    const wrapper = host.querySelector('.bg-bg-panel') as HTMLElement;
    expect(wrapper.className).toContain('rail-row-in');
    expect(wrapper.className).not.toContain('rail-row-out');
    expect(host.textContent).toContain('+9');

    // 窗口结束后落库的是「点击时所见的旧签名」，新清单不受影响仍显示
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(host.textContent).toContain('1 个文件改动');
    expect(host.textContent).toContain('+9');
  });

  it('已关闭签名一致时初始即隐藏，清单不变不误伤', () => {
    const entries = [entry('D:/demo/a.ts', 3, 1)];
    const sig = 'D:/demo/a.ts:3:1:1';
    useRemoteStore.setState({ changesDismissed: { s1: sig } });
    renderPill({ sessionId: 's1', entries, onOpen: () => undefined });
    expect(host.innerHTML).toBe('');
  });
});
