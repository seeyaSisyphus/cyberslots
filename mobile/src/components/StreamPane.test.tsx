/** @vitest-environment jsdom */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StreamPane } from './StreamPane';
import { buildRenderItems } from './StreamItems';
import type { RemoteMessage } from '../rpc/protocol';

let host: HTMLDivElement;
let root: Root;
let height: number;
let top: number;

beforeEach(() => {
  height = 1000;
  top = 0;
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => height);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(200);
  vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(() => top);
  vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation((value) => { top = Math.max(0, Math.min(value, height - 200)); });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

async function render(scrollKey = 'task-1', initialPosition: 'top' | 'bottom' = 'bottom', showBackToBottom = true) {
  // 显式落地端内消息类型（buildRenderItems 泛型化后，字面量数组不再由参数上下文收窄 kind）。
  const items = buildRenderItems<RemoteMessage>([{ kind: 'text', id: 'text-1', turnId: 1, text: `output ${height}`, streaming: true, createdAt: 1 }]);
  await act(async () => { root.render(<StreamPane items={items} ctx={{ canUndo: false, busy: true }} scrollKey={scrollKey} initialPosition={initialPosition} showBackToBottom={showBackToBottom} />); });
  return host.querySelector<HTMLElement>('[data-stream-pane]')!;
}

async function scroll(el: HTMLElement, position: number) {
  await act(async () => {
    el.scrollTop = position;
    el.dispatchEvent(new Event('scroll', { bubbles: true }));
  });
}

/** 滚轮：在滚动生效前把用户意图交给组件（真实实现里这是 compositor 之前的输入事件）。 */
async function wheel(el: HTMLElement, deltaY: number): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true }));
  });
}

describe('共享阅读区滚动跟随', () => {
  it.each(['wheel', 'touchmove'])('%s 上翻解除跟随，回底后追加继续贴底', async (channel) => {
    const el = await render();
    expect(top).toBe(800);
    el.dispatchEvent(new Event(channel, { bubbles: true }));
    await scroll(el, 400);
    height = 1200;
    await render();
    expect(top).toBe(400);
    el.dispatchEvent(new Event(channel, { bubbles: true }));
    await scroll(el, 1000);
    height = 1400;
    await render();
    expect(top).toBe(1200);
  });

  // ── 竞争回归：流式期上翻后重渲染不得钉底（同 SessionPage 4.182 契约）──────
  it('上翻打断后，内容增高触发的重渲染不得把视口拽回底部（位置归属校验）', async () => {
    const el = await render();
    expect(top).toBe(800);

    // 输入层立即打断（滚动尚未生效、scrollTop 读数仍是旧的贴底值）。
    await wheel(el, -120);

    // 流式 drip 撑高内容 → React 重渲染（旧实现在这里无条件钉底）。
    height = 1400;
    await render();

    expect(top).toBe(800);
  });

  it('打断后 scroll 读到 near=true（惯性残帧伪装）不得复挂跟随', async () => {
    const el = await render();
    await wheel(el, -120);

    // 构造「near 但未到缘」的读数：scrollHeight 1200 - top 960 - clientHeight 200 = 40
    // → < 48（near，会被误判成「用户回滚到底」），但 > 12（未真正到底缘）。
    height = 1200;
    await scroll(el, 960);

    // 未真实到缘 → 保持离底，且后续增高不得钉底。
    expect(host.querySelector('button')).toBeTruthy();
    height = 1500;
    await render();
    expect(top).toBe(960);
  });

  it('滚轮下滚真实到底缘后恢复跟随，新内容继续贴底（不得修成永久离底）', async () => {
    const el = await render();
    await wheel(el, -120);
    await scroll(el, 400);
    height = 1200;
    await render();
    expect(top).toBe(400);

    // 明确向下回滚 + 真实到底缘 → 复挂。
    await wheel(el, 120);
    await scroll(el, 1000); // 1200 - 1000 - 200 = 0 → 到底缘
    height = 1400;
    await render();
    expect(top).toBe(1200);
  });

  it('任务书初始置顶，追加不跳底；切换任务重置阅读位置', async () => {
    const el = await render('prompt-task', 'top');
    expect(top).toBe(0);
    height = 1200;
    await render('prompt-task', 'top');
    expect(top).toBe(0);
    await scroll(el, 500);
    await render('other-prompt-task', 'top');
    expect(top).toBe(0);
    await render('race-lane');
    expect(top).toBe(1000);
  });

  it('回到底部按钮恢复跟随', async () => {
    await render('prompt-task', 'top');
    const button = host.querySelector('button');
    expect(button).toBeTruthy();
    await act(async () => { button!.click(); });
    expect(top).toBe(800);
    height = 1200;
    await render('prompt-task', 'top');
    expect(top).toBe(1000);
  });

  it('showBackToBottom 显式为 false 时即使离底也不渲染回到底部按钮', async () => {
    await render('prompt-task', 'top', false);
    expect(top).toBe(0);
    const button = host.querySelector('button');
    expect(button).toBeNull();
  });

  it('卡片就地展开（不改 items）的增高由 RO 同帧钉底；上翻打断后不钉（契约 467）', async () => {
    const callbacks: ResizeObserverCallback[] = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: ResizeObserverCallback) { callbacks.push(cb); }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    });
    const fire = (): void => { for (const cb of callbacks) cb([], {} as ResizeObserver); };
    try {
      const el = await render();
      expect(top).toBe(800);
      // 展开只改子树高度，不触发 StreamPane 重渲染：唯一的补底通道是 RO。
      height = 1300;
      act(fire);
      expect(top, '贴底态展开必须同帧补到新底部').toBe(1100);

      await wheel(el, -120);
      height = 1600;
      act(fire);
      expect(top, '上翻打断后展开不得把视口拽回底部').toBe(1100);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
