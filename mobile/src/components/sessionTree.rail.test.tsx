/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { BranchRail, BranchRailWrapper, computeMobileRailProps } from './sessionTree';

/** 模块级持有已挂载的 root：afterEach 先卸载再清场（防 React 在删 portal 容器时抛 NotFoundError）。 */
const roots: Root[] = [];

describe('BranchRailWrapper 导轨平滑淡出测试', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers();
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
    vi.useRealTimers();
    host.remove();
  });

  it('depth 从 1 变为 0 时保持挂载并触发 opacity-0 淡出，200ms 后完全卸载', async () => {
    const root = createRoot(host);
    roots.push(root);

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
    roots.push(root);
    await act(async () => {
      root.render(<BranchRailWrapper depth={0} isLastChild={false} />);
    });
    expect(host.firstElementChild).toBeNull();
  });
});

describe('BranchRail 祖先穿透线与连续性测试', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
    host.remove();
  });

  it('depth=2 且 hasAncestorSibling=true 时，在 left: 1px 渲染贯穿全高的直垂线', async () => {
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(<BranchRail depth={2} isLastChild={true} hasAncestorSibling={true} />);
    });

    const spans = Array.from(host.querySelectorAll('span'));
    // 应当有祖先贯穿线 span (top-0 bottom-0 left: 1px)
    const passThrough = spans.find((s) => s.style.left === '1px' && s.className.includes('top-0') && s.className.includes('bottom-0'));
    expect(passThrough).toBeTruthy();
  });

  it('depth=2 且 hasAncestorSibling=false 时，不渲染 left: 1px 的多余贯穿线', async () => {
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(<BranchRail depth={2} isLastChild={true} hasAncestorSibling={false} />);
    });

    const spans = Array.from(host.querySelectorAll('span'));
    const passThrough = spans.find((s) => s.style.left === '1px');
    expect(passThrough).toBeUndefined();
  });
});

describe('computeMobileRailProps 算法验证（用户实测截图场景）', () => {
  it('正确识别用户截图中的多级嵌套并为 depth 2 注入 hasAncestorSibling=true', () => {
    // 对应用户截图：
    // Row 0: Subagent未跟随主模型 (depth 0)
    // Row 1: Subagent未跟随主模型 (depth 1)
    // Row 2: 手机设置subagent (depth 1, hasChildren)
    // Row 3: 手机设置subagent (depth 2)
    // Row 4: 语音不回显 (depth 1)
    const visibleRows = [
      { depth: 0 },
      { depth: 1 },
      { depth: 1 },
      { depth: 2 },
      { depth: 1 },
    ];

    const props = computeMobileRailProps(visibleRows);
    expect(props[0]).toEqual({ isLastChild: false, hasAncestorSibling: false });
    // Row 1: 后续有 depth 1 兄弟 -> isLastChild = false
    expect(props[1]).toEqual({ isLastChild: false, hasAncestorSibling: false });
    // Row 2: 后续仍有 Row 4 (depth 1) 兄弟 -> isLastChild = false
    expect(props[2]).toEqual({ isLastChild: false, hasAncestorSibling: false });
    // Row 3 (重点)：depth 2，后续仍有一级分支 Row 4 存活，必须 hasAncestorSibling=true 贯穿直下！
    // 同时在 depth 2 自身范围内没有后续二级兄弟，isLastChild = true 收口
    expect(props[3]).toEqual({ isLastChild: true, hasAncestorSibling: true });
    // Row 4: 最后一个一级分支，isLastChild = true
    expect(props[4]).toEqual({ isLastChild: true, hasAncestorSibling: false });
  });
});
