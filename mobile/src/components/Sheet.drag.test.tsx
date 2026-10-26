/**
 * @vitest-environment jsdom
 *
 * Sheet 下拉拖拽跟手回归（P1）：
 * - 进场动画必须用 `backwards`（不得用 `both`）——`animation-fill-mode: both`
 *   会把末帧 `transform: none` 一直压在内联 `translateY(dragY)` 之上，手势不跟手；
 * - 拖拽一开始就要摘掉进场动画类（CSS 动画值优先级高于内联样式），并标记已进场，
 *   否则松手后进场动画会重播；
 * - 松手（dragY 归 0）必须保留 260ms 内联 transform 过渡，回弹才有动画。
 */
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

import { Sheet } from './Sheet';

// React 18 在 jsdom 里检测不到 AnimationEvent，会把 animationend 注册成
// webkitAnimationEnd 前缀名；浏览器真实事件是 animationend。补上构造器让
// React 按标准事件名注册（hoisted：必须早于 react-dom 的模块求值）。
vi.hoisted(() => {
  if (typeof window !== 'undefined' && !('AnimationEvent' in window)) {
    Object.defineProperty(window, 'AnimationEvent', { configurable: true, value: Event });
  }
});

/** 触摸事件注入（jsdom 无 Touch 构造器；沿用既有风格：Event + Object.assign）。 */
function fireTouch(
  el: HTMLElement,
  type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel',
  points: Array<[number, number]>,
): void {
  const ev = new Event(type, { bubbles: true });
  Object.assign(ev, { touches: points.map(([clientX, clientY]) => ({ clientX, clientY })) });
  el.dispatchEvent(ev);
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.innerHTML = '';
});

async function renderSheet(onClose: () => void = () => undefined): Promise<HTMLElement> {
  await act(async () => {
    root.render(
      <Sheet open onClose={onClose} dock dragToDismiss>
        <div>内容</div>
      </Sheet>,
    );
  });
  const overlay = host.firstElementChild as HTMLElement;
  return (overlay.firstElementChild as HTMLElement).firstElementChild as HTMLElement;
}

describe('Sheet 下拉拖拽', () => {
  it('进场动画结束后摘掉动画类，不再持续占用 transform', async () => {
    const card = await renderSheet();
    const track = card.parentElement!;
    expect(track.classList.contains('sheet-dock-in')).toBe(true);

    await act(async () => {
      track.dispatchEvent(new Event('animationend', { bubbles: true }));
    });

    // 动画类摘除后，内联 transform 才不会被动画末帧（transform:none）压住。
    expect(track.classList.contains('sheet-dock-in')).toBe(false);
  });

  it('拖拽跟手（摘动画类 + 内联位移），松手保留 260ms 回弹过渡', async () => {
    const card = await renderSheet();
    const track = card.parentElement!;

    await act(async () => {
      fireTouch(card, 'touchstart', [[100, 100]]);
    });
    // 拖拽期必须让位：进场动画类摘掉、dragging 类挂上、过渡禁用。
    expect(track.classList.contains('sheet-dragging')).toBe(true);
    expect(track.classList.contains('sheet-dock-in')).toBe(false);
    expect(track.style.transition).toBe('none');

    await act(async () => {
      fireTouch(card, 'touchmove', [[100, 200]]);
    });
    // 橡皮筋阻尼 0.7：100px → 70px。
    expect(track.style.transform).toBe('translateY(70px)');

    await act(async () => {
      fireTouch(card, 'touchend', []);
    });
    // 松手：dragging 退场，transition 必须保留（不能在 dragY=0 时丢掉），
    // 且不得回挂进场动画类（否则进场动画重播）。
    expect(track.classList.contains('sheet-dragging')).toBe(false);
    expect(track.style.transform).toBe('');
    expect(track.style.transition).toContain('transform 260ms');
    expect(track.classList.contains('sheet-dock-in')).toBe(false);
  });

  it('touchcancel 回弹且不触发关闭', async () => {
    let closed = 0;
    const card = await renderSheet(() => {
      closed += 1;
    });
    const track = card.parentElement!;

    await act(async () => {
      fireTouch(card, 'touchstart', [[100, 100]]);
      fireTouch(card, 'touchmove', [[100, 300]]);
    });
    expect(track.style.transform).toBe('translateY(140px)');

    await act(async () => {
      fireTouch(card, 'touchcancel', []);
    });
    expect(closed).toBe(0);
    expect(track.style.transform).toBe('');
    expect(track.style.transition).toContain('transform 260ms');
  });
});
