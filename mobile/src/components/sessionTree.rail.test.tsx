/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { BranchRailWrapper } from './sessionTree';

describe('BranchRailWrapper 导轨平滑淡出测试', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers();
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    vi.useRealTimers();
    host.remove();
  });

  it('depth 从 1 变为 0 时保持挂载并触发 opacity-0 淡出，200ms 后完全卸载', async () => {
    const root = createRoot(host);

    // 初始 depth = 1
    await act(async () => {
      root.render(<BranchRailWrapper depth={1} isLastChild={false} />);
    });

    const railContainer = host.firstElementChild as HTMLDivElement;
    expect(railContainer).toBeTruthy();
    expect(railContainer.className).toContain('opacity-100');

    // 变为 depth = 0（例如父节点归档，子节点脱离分支）
    await act(async () => {
      root.render(<BranchRailWrapper depth={0} isLastChild={false} />);
    });

    // 依然保持在 DOM 中，但加上 opacity-0 和 pointer-events-none 播放淡出
    const fadingContainer = host.firstElementChild as HTMLDivElement;
    expect(fadingContainer).toBeTruthy();
    expect(fadingContainer.className).toContain('opacity-0');
    expect(fadingContainer.className).toContain('pointer-events-none');

    // 200ms 定时器到期后，彻底卸载
    act(() => {
      vi.advanceTimersByTime(200);
    });

    expect(host.firstElementChild).toBeNull();
  });

  it('初始 depth = 0 时不渲染任何 DOM', async () => {
    const root = createRoot(host);
    await act(async () => {
      root.render(<BranchRailWrapper depth={0} isLastChild={false} />);
    });
    expect(host.firstElementChild).toBeNull();
  });
});
