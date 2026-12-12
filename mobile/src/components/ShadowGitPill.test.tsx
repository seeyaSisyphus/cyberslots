/**
 * @vitest-environment jsdom
 *
 * ShadowGitPill 规格单测（移动端输入框上方「本工作区已停用改动回退」行条）：
 * 1. 判拒存在且未关闭时渲染主文案，整行点按原地展开后果说明；
 * 2. 盘根判拒渲染盘根文案且不残留 `{files}` / `{size}` 字面量；
 * 3. 左滑隐藏播放 rail-row-out 离场动画后卸载，并记录判拒签名；
 * 4. 关闭后判拒规模真变化（签名变化）时自动重新出现；
 * 5. 已关闭签名一致时初始即隐藏，不误伤。
 *
 * 该行条存在的理由见 src/shared/shadowGitNotice.ts：判拒是**工作区级能力状态**，
 * 绝不落进对话流（历史事故：写成系统公告后每次启动重刷，单会话最多堆 4 条）。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

import { ShadowGitPill } from './ShadowGitPill';
import { useI18nStore } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import { resetMobileInteractionStateForTest } from '../store/interactionStateStore';
import { shadowRefusalSignature } from '@shared/shadowGitNotice';
import type { RemoteShadowRefusal } from '../rpc/protocol';

let host: HTMLDivElement;
let root: Root;

const TOO_LARGE: RemoteShadowRefusal = { reason: 'too-large', files: 300_000, bytes: 5 * 1024 ** 3 };

function renderPill(props: React.ComponentProps<typeof ShadowGitPill>): void {
  act(() => {
    root.render(React.createElement(ShadowGitPill, props));
  });
}

/** 左滑贯穿（dx <= -110）松手直接触发隐藏，走 SwipeRail 的真实手势链路。 */
function swipeDismiss(): void {
  const track = host.querySelector('.swipe-track') as HTMLElement;
  act(() => {
    track.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [{ clientX: 200, clientY: 10 }] as never }));
    track.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, touches: [{ clientX: 40, clientY: 10 }] as never }));
    track.dispatchEvent(new TouchEvent('touchend', { bubbles: true, changedTouches: [{ clientX: 40, clientY: 10 }] as never }));
  });
}

describe('ShadowGitPill 移动端影子 git 判拒行条', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    resetMobileInteractionStateForTest();
    useI18nStore.getState().setLocale('zh');
    useRemoteStore.setState({ shadowRefusalDismissed: {} });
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

  it('判拒存在时渲染主文案，点按整行原地展开后果说明', () => {
    renderPill({ sessionId: 's1', refusal: TOO_LARGE });
    expect(host.textContent).toContain('本工作区已停用改动回退');
    expect(host.textContent).toContain('300000 个文件');

    // 整行触发器 = 承载主文案的那个 button（SwipeRail 的「隐藏」按钮也在 DOM 里）。
    const rowBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('本工作区已停用改动回退'),
    ) as HTMLButtonElement;
    expect(rowBtn).not.toBeUndefined();
    act(() => {
      rowBtn.click();
    });
    // 展开后说明文本可见（collapsible.open）
    expect(host.querySelector('.collapsible')?.className).toContain('open');
    expect(host.textContent).toContain('建议改用具体子目录');
  });

  it('盘根判拒渲染盘根文案，且不残留 {files} / {size} 字面量', () => {
    renderPill({ sessionId: 's1', refusal: { reason: 'drive-root' } });
    expect(host.textContent).toContain('工作区是盘符根目录');
    expect(host.textContent ?? '').not.toContain('{files}');
    expect(host.textContent ?? '').not.toContain('{size}');
  });

  it('左滑贯穿隐藏：播放离场动画后卸载，并记录判拒签名', () => {
    renderPill({ sessionId: 's1', refusal: TOO_LARGE });
    swipeDismiss();

    expect(host.querySelector('.bg-bg-panel')?.className).toContain('rail-row-out');
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(host.innerHTML).toBe('');
    expect(useRemoteStore.getState().shadowRefusalDismissed['s1']).toBe(shadowRefusalSignature(TOO_LARGE));
  });

  it('关闭后判拒规模真变化 → 行条自动重新出现（用户得知情况变了）', () => {
    useRemoteStore.setState({ shadowRefusalDismissed: { s1: shadowRefusalSignature(TOO_LARGE) } });
    renderPill({ sessionId: 's1', refusal: TOO_LARGE });
    expect(host.innerHTML).toBe('');

    renderPill({ sessionId: 's1', refusal: { ...TOO_LARGE, files: 400_000 } });
    expect(host.textContent).toContain('本工作区已停用改动回退');
    expect(host.textContent).toContain('400000 个文件');
  });

  it('已关闭且判拒不变时不误伤（保持隐藏）', () => {
    useRemoteStore.setState({ shadowRefusalDismissed: { s1: shadowRefusalSignature(TOO_LARGE) } });
    renderPill({ sessionId: 's1', refusal: TOO_LARGE });
    expect(host.innerHTML).toBe('');
  });

  it('英文模式下文案正确展示', () => {
    useI18nStore.getState().setLocale('en');
    renderPill({ sessionId: 's1', refusal: TOO_LARGE });
    expect(host.textContent).toContain('Change revert is disabled here');
  });
});
