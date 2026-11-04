/**
 * @vitest-environment jsdom
 *
 * useScrollRestore（契约 220）：
 *  - 挂载时与 DOM 同拍回贴目标；
 *  - 程序化回贴产生的 scroll 不记账，用户真实滚动才写记忆；
 *  - 用户滚动后撤销待定回贴，后续内容长高不得把用户拽回旧位置；
 *  - 内容长高期间持续重贴，直到目标被接受（模拟浏览器对 scrollTop 的钳制）；
 *  - deps 变化时按新目标重新起算（设置页分类切换）。
 */
import { createRoot } from 'react-dom/client';
import { act, useCallback, useRef, type MutableRefObject } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useScrollRestore } from './useScrollRestore';

interface Controller {
  el?: HTMLDivElement;
  maxRef?: MutableRefObject<number>;
}

function ScrollHarness({
  target,
  depsKey,
  initialMax,
  onSave,
  controller,
}: {
  target: number;
  depsKey: string;
  initialMax: number;
  onSave: (top: number) => void;
  controller: Controller;
}): JSX.Element {
  const ref = useRef<HTMLDivElement | null>(null);
  const maxRef = useRef(initialMax);
  const setNode = useCallback(
    (el: HTMLDivElement | null) => {
      if (!el) return;
      ref.current = el;
      let value = 0;
      // 模拟真实浏览器：写入超过可滚动高度时被钳制（jsdom 原生不钳制）。
      Object.defineProperty(el, 'scrollTop', {
        configurable: true,
        get: () => value,
        set: (next: number) => {
          value = Math.max(0, Math.min(next, maxRef.current));
        },
      });
      controller.el = el;
      controller.maxRef = maxRef;
    },
    [controller],
  );
  const onScroll = useScrollRestore(ref, target, onSave, [depsKey]);
  return <div ref={setNode} onScroll={onScroll} data-testid="scroller" />;
}

const roots: ReturnType<typeof createRoot>[] = [];

async function mount(ui: React.ReactElement): Promise<HTMLDivElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  return host;
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
});

describe('useScrollRestore', () => {
  it('挂载即回贴目标，且程序化回贴产生的 scroll 不记账', async () => {
    const onSave = vi.fn();
    const controller: Controller = {};
    await mount(
      <ScrollHarness target={120} depsKey="a" initialMax={1000} onSave={onSave} controller={controller} />,
    );
    const el = controller.el!;
    expect(el.scrollTop).toBe(120);

    await act(async () => {
      el.dispatchEvent(new Event('scroll'));
    });
    expect(onSave).not.toHaveBeenCalled();
  });

  it('用户滚动后保存位置并撤销待定回贴，内容长高也不再拽回旧位置', async () => {
    const onSave = vi.fn();
    const controller: Controller = {};
    await mount(
      <ScrollHarness target={200} depsKey="a" initialMax={0} onSave={onSave} controller={controller} />,
    );
    const el = controller.el!;
    // 首帧内容矮，目标 200 被钳成 0，回贴仍在待定。
    expect(el.scrollTop).toBe(0);

    controller.maxRef!.current = 1000;
    await act(async () => {
      el.scrollTop = 40;
      el.dispatchEvent(new Event('scroll'));
    });
    expect(onSave).toHaveBeenCalledWith(40);

    // 内容长高后 observer 触发重贴：用户已动过 → 保持 40，不得拽回 200。
    await act(async () => {
      el.appendChild(document.createElement('span'));
      await Promise.resolve();
    });
    expect(el.scrollTop).toBe(40);
  });

  it('内容长高后继续重贴，直到目标被完整接受', async () => {
    const controller: Controller = {};
    await mount(
      <ScrollHarness target={200} depsKey="a" initialMax={0} onSave={vi.fn()} controller={controller} />,
    );
    const el = controller.el!;
    expect(el.scrollTop).toBe(0);

    controller.maxRef!.current = 300;
    await act(async () => {
      el.appendChild(document.createElement('span'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(el.scrollTop).toBe(200);
  });

  it('deps 变化时按新目标重新回贴（设置页分类切换）', async () => {
    const controller: Controller = {};
    const onSave = vi.fn();
    const host = await mount(
      <ScrollHarness target={120} depsKey="a" initialMax={1000} onSave={onSave} controller={controller} />,
    );
    const root = roots[roots.length - 1]!;
    expect(controller.el!.scrollTop).toBe(120);

    await act(async () => {
      root.render(
        <ScrollHarness target={40} depsKey="b" initialMax={1000} onSave={onSave} controller={controller} />,
      );
    });
    expect(host.querySelector<HTMLDivElement>('[data-testid="scroller"]')!.scrollTop).toBe(40);
  });
});
