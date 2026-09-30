/**
 * @vitest-environment jsdom
 *
 * ContextOverflowPill 规格单测（移动端输入框上方「上下文已超出模型窗口」行条）：
 * 1. 超窗且未关闭时渲染主文案（含用量与窗口）与「立即压缩」动作；
 * 2. 整行点按调 compactSession；
 * 3. 左滑隐藏播放 rail-row-out 离场动画后卸载，并记录签名；
 * 4. 关闭后状态真变化（跨占用桶 / 换窗口）时自动重新出现；
 * 5. 已关闭且签名一致时初始即隐藏，不误伤；
 * 6. 窗口未知 / 恰好贴满不渲染（判据真源 @shared/contextWindowNotice）。
 *
 * 该行条存在的理由见 src/shared/contextWindowNotice.ts：超窗是**派生状态**
 * （used > size），绝不落进对话流（历史事故：写成系统公告后，用户换回大模型
 * 那行「已超过新模型窗口」仍横在历史里 —— 2026-09-30 用户报障）。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

import { ContextOverflowPill, useContextOverflowView } from './ContextOverflowPill';
import { useI18nStore } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import { contextOverflowSignature } from '@shared/contextWindowNotice';

let host: HTMLDivElement;
let root: Root;

const USED = 571_000;
const SIZE = 200_000;

function renderPill(props: React.ComponentProps<typeof ContextOverflowPill>): void {
  act(() => {
    root.render(React.createElement(ContextOverflowPill, props));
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

/** 走真实选择器渲染：断言可见性判据本身（SessionPage 的 rails 空壳守卫共用它）。 */
function Probe({ usage }: { usage: { used: number; size: number } | undefined }): JSX.Element {
  const view = useContextOverflowView('s1', usage);
  return <>{view ? <span data-testid="on" /> : null}</>;
}

describe('ContextOverflowPill 移动端超窗行条', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    useI18nStore.getState().setLocale('zh');
    // 压缩能力默认支持（缺省 `!== false` 语义同 store 消费方）；不支持的用例单独覆盖。
    useRemoteStore.setState({ ctxOverflowDismissed: {}, runtimeBySession: {} });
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

  it('超窗时渲染主文案（含用量与窗口）与「立即压缩」', () => {
    renderPill({ sessionId: 's1', used: USED, size: SIZE });
    expect(host.textContent).toContain('已超出模型窗口');
    expect(host.textContent).toContain('571k');
    expect(host.textContent).toContain('200k');
    expect(host.textContent).toContain('立即压缩');
  });

  it('整行点按调 compactSession', async () => {
    const compact = vi.fn(async () => undefined);
    useRemoteStore.setState({
      compactSession: compact as never,
      runtimeBySession: { s1: { capabilities: { compact: true } } as never },
    });
    renderPill({ sessionId: 's1', used: USED, size: SIZE });
    const rowBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('已超出模型窗口'),
    ) as HTMLButtonElement;
    await act(async () => {
      rowBtn.click();
      await Promise.resolve();
    });
    expect(compact).toHaveBeenCalledWith('s1');
  });

  it('左滑贯穿隐藏：播放离场动画后卸载，并记录签名', () => {
    renderPill({ sessionId: 's1', used: USED, size: SIZE });
    swipeDismiss();

    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(host.innerHTML).toBe('');
    expect(useRemoteStore.getState().ctxOverflowDismissed['s1']).toBe(contextOverflowSignature(USED, SIZE));
  });

  it('关闭后状态真变化（跨占用桶）→ 行条自动重新出现', () => {
    useRemoteStore.setState({ ctxOverflowDismissed: { s1: contextOverflowSignature(USED, SIZE) } });
    renderPill({ sessionId: 's1', used: USED, size: SIZE });
    expect(host.innerHTML).toBe('');

    renderPill({ sessionId: 's1', used: USED + 20_000, size: SIZE });
    expect(host.textContent).toContain('已超出模型窗口');
  });

  it('关闭后换窗口（同一占用换到更小窗口）→ 行条自动重新出现', () => {
    useRemoteStore.setState({ ctxOverflowDismissed: { s1: contextOverflowSignature(USED, SIZE) } });
    renderPill({ sessionId: 's1', used: USED, size: 128_000 });
    expect(host.textContent).toContain('已超出模型窗口');
  });

  it('已关闭且签名一致时不误伤（保持隐藏）', () => {
    useRemoteStore.setState({ ctxOverflowDismissed: { s1: contextOverflowSignature(USED, SIZE) } });
    renderPill({ sessionId: 's1', used: USED, size: SIZE });
    expect(host.innerHTML).toBe('');
  });

  it('英文模式下文案正确展示', () => {
    useI18nStore.getState().setLocale('en');
    renderPill({ sessionId: 's1', used: USED, size: SIZE });
    expect(host.textContent).toContain('exceeds the model window');
  });
});

describe('useContextOverflowView（SessionPage 空壳守卫共用判据）', () => {
  beforeEach(() => {
    localStorage.clear();
    useRemoteStore.setState({ ctxOverflowDismissed: {} });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
  });

  it('窗口未知 / 恰好贴满 → 不可见（贴满仍可发送）', () => {
    act(() => {
      root.render(<Probe usage={{ used: USED, size: 0 }} />);
    });
    expect(host.querySelector('[data-testid="on"]')).toBeNull();

    act(() => {
      root.render(<Probe usage={{ used: SIZE, size: SIZE }} />);
    });
    expect(host.querySelector('[data-testid="on"]')).toBeNull();
  });

  it('★ 换回大窗口（同一占用不再超窗）→ 不可见（状态随模型切换即时翻转）', () => {
    act(() => {
      root.render(<Probe usage={{ used: USED, size: SIZE }} />);
    });
    expect(host.querySelector('[data-testid="on"]')).not.toBeNull();

    act(() => {
      root.render(<Probe usage={{ used: USED, size: 1_000_000 }} />);
    });
    expect(host.querySelector('[data-testid="on"]')).toBeNull();
  });

  it('usage 缺失（未连上/未启动）→ 不可见', () => {
    act(() => {
      root.render(<Probe usage={undefined} />);
    });
    expect(host.querySelector('[data-testid="on"]')).toBeNull();
  });
});

describe('能力门控与两条出路（审核收口）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    useI18nStore.getState().setLocale('zh');
    useRemoteStore.setState({ ctxOverflowDismissed: {}, runtimeBySession: {}, modelPickerRequests: {} });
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

  it('★ 引擎不支持压缩（capabilities.compact=false）→ 不渲染「立即压缩」、点按不发 IPC', async () => {
    const compact = vi.fn(async () => undefined);
    useRemoteStore.setState({
      compactSession: compact as never,
      runtimeBySession: { s1: { capabilities: { compact: false } } as never },
    });
    renderPill({ sessionId: 's1', used: USED, size: SIZE });
    expect(host.textContent).not.toContain('立即压缩');
    const rowBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('已超出模型窗口'),
    ) as HTMLButtonElement;
    await act(async () => {
      rowBtn.click();
      await Promise.resolve();
    });
    expect(compact).not.toHaveBeenCalled();
  });

  it('★ 「换大模型」第二条出路：点按递增 modelPickerRequests nonce（抽屉据此展开）', () => {
    renderPill({ sessionId: 's1', used: USED, size: SIZE });
    const btn = Array.from(host.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('换大模型'),
    ) as HTMLButtonElement;
    expect(btn).not.toBeUndefined();
    const before = useRemoteStore.getState().modelPickerRequests['s1'] ?? 0;
    act(() => {
      btn.click();
    });
    expect(useRemoteStore.getState().modelPickerRequests['s1']).toBe(before + 1);
  });

  it('★ 点「换大模型」不触发压缩（两个按钮互为兄弟，不嵌套）', async () => {
    const compact = vi.fn(async () => undefined);
    useRemoteStore.setState({ compactSession: compact as never });
    renderPill({ sessionId: 's1', used: USED, size: SIZE });
    const btn = Array.from(host.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('换大模型'),
    ) as HTMLButtonElement;
    await act(async () => {
      btn.click();
      await Promise.resolve();
    });
    expect(compact).not.toHaveBeenCalled();
  });

  it('压缩在途显示进行中反馈（BrandSpinner + 压缩中文案）', async () => {
    let resolveCompact: () => void = () => undefined;
    const compact = vi.fn(
      () =>
        new Promise<void>((r) => {
          resolveCompact = () => r();
        }),
    );
    useRemoteStore.setState({ compactSession: compact as never });
    renderPill({ sessionId: 's1', used: USED, size: SIZE });
    const rowBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('已超出模型窗口'),
    ) as HTMLButtonElement;
    await act(async () => {
      rowBtn.click();
      await Promise.resolve();
    });
    expect(host.textContent).toContain('压缩中');
    await act(async () => {
      resolveCompact();
      await Promise.resolve();
    });
    expect(host.textContent).toContain('立即压缩');
  });
});
