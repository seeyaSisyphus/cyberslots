/**
 * @vitest-environment jsdom
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

import {
  useEffortSliderController,
  type EffortSliderControllerState,
  type UseEffortSliderControllerOptions,
} from './useEffortSliderController';

let host: HTMLDivElement;
let root: Root;
let latest: EffortSliderControllerState;

function Harness(props: UseEffortSliderControllerOptions): null {
  latest = useEffortSliderController(props);
  return null;
}

const RECT = { left: 0, width: 300 };

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('useEffortSliderController', () => {
  it('拖动过程只预览不提交，松手 pointerup 才提交一次最终档位', () => {
    const onCommit = vi.fn();
    const onStepChange = vi.fn();
    const onPreviewChange = vi.fn();
    act(() => {
      root.render(
        React.createElement(Harness, {
          index: 0,
          count: 4,
          onCommit,
          onStepChange,
          onPreviewChange,
        }),
      );
    });

    act(() => latest.handlePointerDown(100, RECT)); // step 1
    expect(latest.isDragging).toBe(true);
    expect(latest.displayIndex).toBe(1);
    expect(onCommit).not.toHaveBeenCalled();

    act(() => latest.handlePointerMove(200, RECT)); // step 2
    act(() => latest.handlePointerMove(300, RECT)); // step 3
    expect(latest.displayIndex).toBe(3);
    expect(latest.isMaxed).toBe(true);
    expect(onCommit).not.toHaveBeenCalled();
    expect(onStepChange.mock.calls.map((c) => c[0])).toEqual([1, 2, 3]);

    act(() => latest.handlePointerUp());
    expect(latest.isDragging).toBe(false);
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith(3);
    expect(onPreviewChange).toHaveBeenLastCalledWith(null);
  });

  it('A → B → A 拖回原档净变化为零：不触发提交', () => {
    const onCommit = vi.fn();
    act(() => {
      root.render(React.createElement(Harness, { index: 1, count: 4, onCommit }));
    });

    act(() => latest.handlePointerDown(100, RECT)); // 1
    act(() => latest.handlePointerMove(300, RECT)); // 3
    act(() => latest.handlePointerMove(100, RECT)); // back to 1
    act(() => latest.handlePointerUp());

    expect(onCommit).not.toHaveBeenCalled();
  });

  it('pointercancel 取消拖动时不提交，并复位预览状态', () => {
    const onCommit = vi.fn();
    const onPreviewChange = vi.fn();
    act(() => {
      root.render(React.createElement(Harness, { index: 0, count: 4, onCommit, onPreviewChange }));
    });

    act(() => latest.handlePointerDown(200, RECT)); // 2
    expect(latest.displayIndex).toBe(2);
    act(() => latest.handlePointerCancel());

    expect(latest.isDragging).toBe(false);
    expect(latest.displayIndex).toBe(0);
    expect(onCommit).not.toHaveBeenCalled();
    expect(onPreviewChange).toHaveBeenLastCalledWith(null);
  });

  it('followDefault 态点选第 0 档或拖回第 0 档均在松手时提交 0', () => {
    const onCommit = vi.fn();
    act(() => {
      root.render(
        React.createElement(Harness, {
          index: 0,
          count: 4,
          followDefault: true,
          onCommit,
        }),
      );
    });

    // 1) 直接点第 0 档
    act(() => latest.handlePointerDown(5, RECT));
    act(() => latest.handlePointerUp());
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenLastCalledWith(0);

    // 2) 拖到第 2 档再拖回第 0 档后松手
    onCommit.mockClear();
    act(() => latest.handlePointerDown(200, RECT));
    act(() => latest.handlePointerMove(5, RECT));
    expect(onCommit).not.toHaveBeenCalled();
    act(() => latest.handlePointerUp());
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenLastCalledWith(0);
  });

  it('零宽容器不产生 NaN 误发；键盘方向键/Home/End 立即提交', () => {
    const onCommit = vi.fn();
    act(() => {
      root.render(React.createElement(Harness, { index: 1, count: 4, onCommit }));
    });

    act(() => latest.handlePointerDown(10, { left: 0, width: 0 }));
    act(() => latest.handlePointerUp());
    expect(onCommit).not.toHaveBeenCalled();

    expect(latest.handleKeyDown('ArrowRight')).toBe(true);
    expect(onCommit).toHaveBeenLastCalledWith(2);
    expect(latest.handleKeyDown('End')).toBe(true);
    expect(onCommit).toHaveBeenLastCalledWith(3);
    expect(latest.handleKeyDown('Home')).toBe(true);
    expect(onCommit).toHaveBeenLastCalledWith(0);
    expect(latest.handleKeyDown('Enter')).toBe(false);
  });

  it('P2-6: 拒绝非主键、多指串扰与 disabled 态；拖拽途中 count 收缩时 re-clamp 且不越界', () => {
    const onCommit = vi.fn();
    const onPreviewChange = vi.fn();
    act(() => {
      root.render(React.createElement(Harness, { index: 0, count: 4, onCommit, onPreviewChange }));
    });

    // 右键 (button=2) 不起拖
    act(() => latest.handlePointerDown(300, RECT, { pointerId: 1, button: 2 }));
    expect(latest.isDragging).toBe(false);

    // 主键 pointerId=10 起拖；pointerId=99（第二指）干扰不得移动或提前释放
    act(() => latest.handlePointerDown(0, RECT, { pointerId: 10, button: 0 }));
    expect(latest.isDragging).toBe(true);
    act(() => latest.handlePointerMove(300, RECT, 99));
    expect(latest.displayIndex).toBe(0);
    act(() => latest.handlePointerUp(99));
    expect(latest.isDragging).toBe(true);

    // 合法指针移到末档 (index=3) 后 count 骤缩到 3 (steps=2)，松手必须 re-clamp 到 2 而非越界 3
    act(() => latest.handlePointerMove(300, RECT, 10));
    expect(latest.displayIndex).toBe(3);
    act(() => {
      root.render(React.createElement(Harness, { index: 0, count: 3, onCommit, onPreviewChange }));
    });
    act(() => latest.handlePointerUp(10));
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenLastCalledWith(2);

    // 拖拽途中切为 disabled=true 自动取消预览、禁止后续键鼠交互
    onCommit.mockClear();
    onPreviewChange.mockClear();
    act(() => latest.handlePointerDown(0, RECT, { pointerId: 11, button: 0 }));
    act(() => latest.handlePointerMove(200, RECT, 11));
    expect(latest.isDragging).toBe(true);
    act(() => {
      root.render(React.createElement(Harness, { index: 0, count: 3, disabled: true, onCommit, onPreviewChange }));
    });
    expect(latest.isDragging).toBe(false);
    expect(onCommit).not.toHaveBeenCalled();
    expect(latest.handleKeyDown('ArrowRight')).toBe(false);
  });

  it('P2-4: followDefault=true 且 index>0 时 ArrowLeft/ArrowDown 按 index-1 步进，index=0 仍显式固定到 0', () => {
    const onCommit = vi.fn();
    act(() => {
      root.render(React.createElement(Harness, { index: 2, count: 5, followDefault: true, onCommit }));
    });
    expect(latest.handleKeyDown('ArrowLeft')).toBe(true);
    expect(onCommit).toHaveBeenLastCalledWith(1);
    expect(latest.handleKeyDown('ArrowDown')).toBe(true);
    expect(onCommit).toHaveBeenLastCalledWith(1);

    onCommit.mockClear();
    act(() => {
      root.render(React.createElement(Harness, { index: 0, count: 5, followDefault: true, onCommit }));
    });
    expect(latest.handleKeyDown('ArrowLeft')).toBe(true);
    expect(onCommit).toHaveBeenLastCalledWith(0);
  });

  it('P2-6 补充：未拖拽时 cancel/move 为空操作，重复 down 与非活动指针被忽略，同档 move 去抖', () => {
    const onCommit = vi.fn();
    const onStepChange = vi.fn();
    const onPreviewChange = vi.fn();
    act(() => {
      root.render(
        React.createElement(Harness, { index: 0, count: 4, onCommit, onStepChange, onPreviewChange }),
      );
    });

    // 未拖拽时 pointercancel 直接返回：不改预览也不回调
    act(() => latest.handlePointerCancel(5));
    expect(latest.isDragging).toBe(false);
    expect(onPreviewChange).not.toHaveBeenCalled();

    // 未拖拽时 pointermove 直接返回（无预览可更新）
    act(() => latest.handlePointerMove(100, RECT, 5));
    expect(onStepChange).not.toHaveBeenCalled();
    expect(latest.displayIndex).toBe(0);

    // 主指针起拖到第 1 档
    act(() => latest.handlePointerDown(100, RECT, { pointerId: 10, button: 0 }));
    expect(latest.isDragging).toBe(true);
    expect(latest.displayIndex).toBe(1);
    expect(onStepChange).toHaveBeenCalledTimes(1);

    // 拖拽中重复 pointerdown 被忽略：不得重置拖拽起点/预览
    act(() => latest.handlePointerDown(300, RECT, { pointerId: 11, button: 0 }));
    expect(latest.displayIndex).toBe(1);
    expect(onStepChange).toHaveBeenCalledTimes(1);

    // 非活动指针的 pointercancel 被忽略，拖拽继续
    act(() => latest.handlePointerCancel(99));
    expect(latest.isDragging).toBe(true);
    expect(latest.displayIndex).toBe(1);

    // 移到与上次预览相同的档位：不重复回调
    act(() => latest.handlePointerMove(100, RECT, 10));
    expect(latest.displayIndex).toBe(1);
    expect(onStepChange).toHaveBeenCalledTimes(1);
    expect(onPreviewChange).toHaveBeenCalledTimes(1);

    // 真正移动才更新预览，松手按最终档位提交
    act(() => latest.handlePointerMove(200, RECT, 10));
    expect(latest.displayIndex).toBe(2);
    expect(onStepChange).toHaveBeenCalledTimes(2);
    act(() => latest.handlePointerUp(10));
    expect(onCommit).toHaveBeenCalledWith(2);
  });

  it('P2-6 补充：disabled 渲染已提交后，切 disabled 前入队的 pointerdown 起拖，pointerup 守卫拒绝提交', () => {
    const onCommit = vi.fn();
    const onPreviewChange = vi.fn();
    act(() => {
      root.render(React.createElement(Harness, { index: 0, count: 4, onCommit, onPreviewChange }));
    });
    const enabledApi = latest;

    // 拖拽途中切 disabled：effect 正常路径已取消预览
    act(() => {
      root.render(React.createElement(Harness, { index: 0, count: 4, disabled: true, onCommit, onPreviewChange }));
    });
    expect(latest.isDragging).toBe(false);

    // 竞态：disabled 已提交，但 pointerdown 是切 disabled 之前入队的陈旧回调，
    // 它仍会写入共享 refs 让拖拽处于进行中；disabled 渲染出的 pointerup 必须拦下。
    act(() => enabledApi.handlePointerDown(100, RECT, { pointerId: 31, button: 0 }));
    expect(latest.isDragging).toBe(true);
    act(() => latest.handlePointerUp(31));

    expect(onCommit).not.toHaveBeenCalled();
    expect(latest.isDragging).toBe(false);
    expect(latest.displayIndex).toBe(0);
    expect(onPreviewChange).toHaveBeenLastCalledWith(null);
  });
});
