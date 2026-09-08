/**
 * @vitest-environment jsdom
 *
 * ChangesStatusPill 规格单测：
 * 1. count <= 0 时整行不渲染；
 * 2. count > 0 时渲染文件改动数量及增删统计（真减号 U+2212 契约）；
 * 3. 点击整行按钮触发 onOpen 回调；
 * 4. separator 控制顶部细分割线样式。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

import { ChangesStatusPill } from './ChangesStatusPill';
import { useI18nStore } from '../i18n';

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
function renderPill(props: React.ComponentProps<typeof ChangesStatusPill>): void {
  act(() => {
    root.render(React.createElement(ChangesStatusPill, props));
  });
}

describe('ChangesStatusPill 移动端输入框上方变更行条', () => {
  beforeEach(() => {
    useI18nStore.getState().setLocale('zh');
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('count <= 0 时整行不渲染', () => {
    renderPill({ count: 0, onOpen: () => undefined });
    expect(host.firstChild).toBeNull();

    renderPill({ count: -1, onOpen: () => undefined });
    expect(host.firstChild).toBeNull();
  });

  it('count > 0 时正常渲染文件改动文案，且点击触发 onOpen', () => {
    const onOpen = vi.fn();
    renderPill({ count: 3, adds: 42, dels: 8, onOpen });

    expect(host.textContent).toContain('3 个文件改动');
    expect(host.textContent).toContain('+42');
    // 真减号 U+2212 契约
    expect(host.textContent).toContain('\u22128');

    const btn = host.querySelector('button')!;
    expect(btn).not.toBeNull();
    act(() => btn.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('adds = 0 且 dels = 0 时不渲染数字统计块', () => {
    renderPill({ count: 1, adds: 0, dels: 0, onOpen: () => undefined });
    expect(host.textContent).toContain('1 个文件改动');
    expect(host.textContent).not.toContain('+');
    expect(host.textContent).not.toContain('\u2212');
  });

  it('separator=true 时挂载顶部浅色分割线，separator=false 时不带分割线', () => {
    renderPill({ count: 2, separator: true, onOpen: () => undefined });
    const wrapper = host.firstChild as HTMLElement;
    expect(wrapper.style.borderTop).toContain('1px solid');

    renderPill({ count: 2, separator: false, onOpen: () => undefined });
    const wrapperNoSep = host.firstChild as HTMLElement;
    expect(wrapperNoSep.style.borderTop).toBe('');
  });

  it('英文模式下文案正确展示', () => {
    useI18nStore.getState().setLocale('en');
    renderPill({ count: 5, adds: 10, dels: 2, onOpen: () => undefined });
    expect(host.textContent).toContain('5 files modified');
    expect(host.textContent).toContain('+10');
    expect(host.textContent).toContain('\u22122');
  });
});
