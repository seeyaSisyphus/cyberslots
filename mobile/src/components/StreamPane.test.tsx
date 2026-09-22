/** @vitest-environment jsdom */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StreamPane } from './StreamPane';
import { buildRenderItems } from './StreamItems';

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
  const items = buildRenderItems([{ kind: 'text', id: 'text-1', turnId: 1, text: `output ${height}`, streaming: true, createdAt: 1 }]);
  await act(async () => { root.render(<StreamPane items={items} ctx={{ canUndo: false, busy: true }} scrollKey={scrollKey} initialPosition={initialPosition} showBackToBottom={showBackToBottom} />); });
  return host.querySelector<HTMLElement>('[data-stream-pane]')!;
}

async function scroll(el: HTMLElement, position: number) {
  await act(async () => {
    el.scrollTop = position;
    el.dispatchEvent(new Event('scroll', { bubbles: true }));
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
});
