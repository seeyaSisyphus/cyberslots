/**
 * @vitest-environment jsdom
 *
 * ChangesStatusPill 规格单测：
 * 1. 空清单时整行不渲染；
 * 2. 有变更时渲染文件变更数量及增删统计（真减号 U+2212 契约）；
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
import type { RemoteMessage, RemoteSessionChangeEntry } from '../rpc/protocol';

declare global {
  // eslint-disable-next-line no-var
}

let host: HTMLDivElement;
let root: Root;

function entry(path: string, adds = 1, dels = 0, tracked?: boolean): RemoteSessionChangeEntry {
  return { path, name: path.split('/').pop()!, adds, dels, status: 'modified', sessions: 1, ...(tracked === undefined ? {} : { tracked }) };
}

/** messages/onOpen 缺省（无编辑活动 / 无需断言点击）；显式传入时覆盖。 */
function renderPill(
  props: Partial<React.ComponentProps<typeof ChangesStatusPill>> &
    Pick<React.ComponentProps<typeof ChangesStatusPill>, 'sessionId' | 'entries'>,
): void {
  act(() => {
    root.render(
      React.createElement(ChangesStatusPill, {
        separator: false,
        onOpen: () => undefined,
        ...props,
        messages: props.messages ?? [],
      }),
    );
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

  it('有变更时正常渲染文件变更文案，且点击整行触发 onOpen', () => {
    const onOpen = vi.fn();
    renderPill({ sessionId: 's1', entries: [entry('D:/demo/a.ts', 42, 8), entry('D:/demo/b.ts', 1)], onOpen });

    expect(host.textContent).toContain('2 个文件变更');
    // 类别图标与桌面 ChangesBar 同一颗（FileDiff）；换回 FileCode2 等「代码文件」语义即红。
    expect(host.querySelector('.lucide-file-diff')).not.toBeNull();
    expect(host.querySelector('.lucide-file-code-2')).toBeNull();
    expect(host.textContent).toContain('+43');
    // 真减号 U+2212 契约
    expect(host.textContent).toContain('\u22128');

    const btn = host.querySelector('.swipe-track button')!;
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
    expect(host.textContent).toContain('1 个文件变更');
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
    expect(host.textContent).toContain('2 file change(s)');
    expect(host.textContent).toContain('+10');
    expect(host.textContent).toContain('\u22122');
  });

  it('右侧右向微箭头挂载在 h-5 w-5 定宽插槽内，与其它行条右侧插槽同轴对齐', () => {
    renderPill({ sessionId: 's1', entries: [entry('D:/demo/a.ts')], onOpen: () => undefined });
    const rightSlot = host.querySelector('.swipe-track span.h-5.w-5:last-child') as HTMLElement;
    expect(rightSlot).not.toBeNull();
    expect(rightSlot.querySelector('svg')).not.toBeNull();
  });

  it('点击 X 关闭按钮播放离场动画后卸载，并记录关闭签名', () => {
    renderPill({ sessionId: 's1', entries: [entry('D:/demo/a.ts', 3, 1)], onOpen: () => undefined });
    expect(host.textContent).toContain('1 个文件变更');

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
    expect(host.textContent).toContain('1 个文件变更');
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
    expect(host.textContent).toContain('2 个文件变更');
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
    expect(host.textContent).toContain('1 个文件变更');
    expect(host.textContent).toContain('+9');
  });

  it('同一回合净行数不变的新编辑也会重现；普通 bash 不冒充新编辑', () => {
    const entries = [entry('D:/demo/a.ts', 3, 1)];
    const editMsg = (id: string): RemoteMessage => ({ kind: 'tool_call', id, turnId: 17, title: 'Edit a.ts', toolKind: 'edit', toolName: 'edit', status: 'completed', createdAt: 100 });
    const bashMsg: RemoteMessage = { kind: 'tool_call', id: 'bash-1', turnId: 17, title: 'npm test', toolKind: 'execute', toolName: 'bash', status: 'completed', createdAt: 101 };
    renderPill({ sessionId: 's1', entries, messages: [editMsg('edit-1')], onOpen: () => undefined });
    const closeBtn = host.querySelector('button[aria-label*="隐藏"]') as HTMLButtonElement;
    void act(() => closeBtn.click());
    void act(() => vi.advanceTimersByTime(250));
    expect(host.innerHTML).toBe('');
    const dismissed = useRemoteStore.getState().changesDismissed.s1;
    expect(dismissed).toBe('D:/demo/a.ts:3:1:1@17:edit-1:completed');

    // 同一回合新编辑调用：台账尚未 settle，行数签名仍相同 → 行条重现。
    renderPill({ sessionId: 's1', entries, messages: [editMsg('edit-2')], onOpen: () => undefined });
    expect(host.textContent).toContain('1 个文件变更');
    expect(useRemoteStore.getState().changesDismissed.s1).toBe(dismissed);

    void act(() => (host.querySelector('button[aria-label*="隐藏"]') as HTMLButtonElement).click());
    void act(() => vi.advanceTimersByTime(250));
    // bash 与编辑卡并存（真实形态：消息只增不减）→ 不产生新编辑活动，保持隐藏。
    renderPill({
      sessionId: 's1',
      entries,
      messages: [editMsg('edit-2'), bashMsg],
      onOpen: () => undefined,
    });
    expect(host.innerHTML).toBe('');
    // 编辑证据整窗丢失（只剩 bash）→ 签名段兜底命中，保持隐藏（P2 修复：
    // 证据缺失按失败关闭处理，首帧/尾窗滚动不闪烁复活）。
    renderPill({
      sessionId: 's1',
      entries,
      messages: [bashMsg],
      onOpen: () => undefined,
    });
    expect(host.innerHTML).toBe('');
  });

  it('关闭动画期间出现新编辑：不落旧关闭键，行条保留', () => {
    const entries = [entry('D:/demo/a.ts', 3, 1)];
    const editMsg = (id: string): RemoteMessage => ({ kind: 'tool_call', id, turnId: 17, title: 'Edit a.ts', toolKind: 'edit', toolName: 'edit', status: 'completed', createdAt: 100 });
    renderPill({ sessionId: 's1', entries, messages: [editMsg('edit-1')], onOpen: () => undefined });
    void act(() => (host.querySelector('button[aria-label*="隐藏"]') as HTMLButtonElement).click());
    renderPill({ sessionId: 's1', entries, messages: [editMsg('edit-2')], onOpen: () => undefined });
    void act(() => vi.advanceTimersByTime(250));
    expect(host.textContent).toContain('1 个文件变更');
    expect(useRemoteStore.getState().changesDismissed.s1).toBeUndefined();
  });

  it('已关闭签名一致时初始即隐藏，清单不变不误伤', () => {
    const entries = [entry('D:/demo/a.ts', 3, 1)];
    const sig = 'D:/demo/a.ts:3:1:1';
    useRemoteStore.setState({ changesDismissed: { s1: sig } });
    renderPill({ sessionId: 's1', entries, onOpen: () => undefined });
    expect(host.innerHTML).toBe('');
  });

  it('部分已提交与全部已提交态（1B）文案、统计与类别图标符合双端一致口径', () => {
    const partial: RemoteSessionChangeEntry[] = [
      { ...entry('D:/demo/a.ts', 5, 2), gitState: 'staged' },
      { ...entry('D:/demo/b.ts', 40, 10), gitState: 'committed' },
      { ...entry('D:/demo/c.ts', 10, 3), gitState: 'committed' },
    ];
    renderPill({ sessionId: 's1', entries: partial, onOpen: () => undefined });
    expect(host.textContent).toContain('1 个待提交');
    expect(host.textContent).toContain('2 已提交');
    // 只统计未提交行
    expect(host.textContent).toContain('+5');
    expect(host.textContent).toContain('\u22122');
    expect(host.textContent).not.toContain('+55');
    expect(host.querySelector('.lucide-file-diff')).not.toBeNull();

    const allCommitted: RemoteSessionChangeEntry[] = [
      { ...entry('D:/demo/b.ts', 40, 10), gitState: 'committed' },
      { ...entry('D:/demo/c.ts', 10, 3), gitState: 'committed' },
    ];
    renderPill({ sessionId: 's1', entries: allCommitted, onOpen: () => undefined });
    expect(host.textContent).toContain('2 个变更已全部提交');
    expect(host.querySelector('.lucide-file-diff')).not.toBeNull();
  });

  it('已忽略场景（2A）：全部已提交 + 已忽略保持绿态并附「已忽略」徽标；全忽略态展示中性文案且不输出假统计', () => {
    const committedWithIgnored: RemoteSessionChangeEntry[] = [
      { ...entry('D:/demo/b.ts', 12, 3), gitState: 'committed' },
      { ...entry('D:/demo/.env.local', 0, 0, false), gitState: 'ignored' },
    ];
    renderPill({ sessionId: 's1', entries: committedWithIgnored, onOpen: () => undefined });
    expect(host.textContent).toContain('1 个变更已全部提交');
    expect(host.textContent).toContain('1 已忽略');
    expect(host.textContent).toContain('+12');

    const onlyIgnored: RemoteSessionChangeEntry[] = [
      { ...entry('D:/demo/.env.local', 0, 0, false), gitState: 'ignored' },
    ];
    renderPill({ sessionId: 's1', entries: onlyIgnored, onOpen: () => undefined });
    expect(host.textContent).toContain('1 个已忽略文件变更');
    expect(host.textContent).not.toContain('+0');
  });
});
