// @vitest-environment jsdom
import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useScrollPositionRestore } from './useScrollPositionRestore';

function Harness({
  enabled = true,
  restoreKey,
  hasActiveDeepLink = false,
  userPreempted = false,
  savedTop,
  savedLeft,
  defaultTop,
  onSave,
}: {
  enabled?: boolean;
  restoreKey: string;
  hasActiveDeepLink?: boolean;
  userPreempted?: boolean;
  savedTop?: number;
  savedLeft?: number;
  defaultTop?: number;
  onSave: (pos: { top: number; left: number }) => void;
}): JSX.Element {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const restore = useScrollPositionRestore({
    enabled,
    restoreKey,
    hasActiveDeepLink,
    userPreempted,
    savedPosition: savedTop !== undefined || savedLeft !== undefined ? { top: savedTop, left: savedLeft } : null,
    defaultPosition: defaultTop !== undefined ? { top: defaultTop } : null,
    scrollRef,
    contentRef,
    onSave,
  });

  return (
    <div
      data-testid="scroller"
      ref={scrollRef}
      onScroll={(e) => restore.onScroll(e.currentTarget)}
      style={{ height: 100, overflow: 'auto' }}
    >
      <div ref={contentRef} data-testid="content" />
    </div>
  );
}

describe('useScrollPositionRestore · 优先级仲裁与首帧预绘制恢复', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it('优先级：未消费深链(P2)与用户抢占(P1) 抑制内存恢复(P3)与默认位置(P4)', () => {
    const onSave = vi.fn();
    act(() => {
      root.render(
        <Harness
          restoreKey="s1:a.ts"
          hasActiveDeepLink
          savedTop={320}
          defaultTop={50}
          onSave={onSave}
        />,
      );
    });
    const scroller = container.querySelector('[data-testid="scroller"]') as HTMLDivElement;
    expect(scroller.scrollTop).toBe(0);

    // P3 优先于 P4，且在 enabled 从 false -> true 时正常激活恢复
    act(() => {
      root.render(
        <Harness
          enabled={false}
          restoreKey="s1:a.ts"
          savedTop={320}
          defaultTop={50}
          onSave={onSave}
        />,
      );
    });
    expect(scroller.scrollTop).toBe(0);

    act(() => {
      root.render(
        <Harness
          enabled={true}
          restoreKey="s1:a.ts"
          savedTop={320}
          savedLeft={40}
          defaultTop={50}
          onSave={onSave}
        />,
      );
    });
    expect(scroller.scrollTop).toBe(320);
    expect(scroller.scrollLeft).toBe(40);
    // 程序化写入触发的 scroll 事件不回写（不误记用户滚动）
    act(() => {
      scroller.dispatchEvent(new Event('scroll'));
    });
    expect(onSave).not.toHaveBeenCalled();

    // 用户真正滚到 150 → 记入 onSave
    act(() => {
      scroller.scrollTop = 150;
      scroller.scrollLeft = 12;
      scroller.dispatchEvent(new Event('scroll'));
    });
    expect(onSave).toHaveBeenCalledWith({ top: 150, left: 12 });

    // P1 抢占同样抑制恢复
    act(() => {
      root.render(
        <Harness
          restoreKey="s1:b.ts"
          userPreempted
          savedTop={400}
          onSave={onSave}
        />,
      );
    });
    expect(scroller.scrollTop).toBe(150);
  });
});
