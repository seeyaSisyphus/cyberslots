// @vitest-environment jsdom
/**
 * ControlGlow 屏幕边缘发光指示范围契约（settings.controlGlow）：
 * computer = 仅桌面控制点亮（默认）；browser / both = 对应控制源点亮；
 * off = 完全不亮；settings 尚未回流（启动首帧）时按 computer 兜底（与 settings 默认档一致）。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import { useChatStore } from '../store/chatStore';
import ControlGlow from './ControlGlow';
import type { AppSettings, ControlGlowScope } from '@shared/types';

const roots: Root[] = [];

/** 装配 store 后挂载光晕组件（scope 为 undefined = settings 尚未回流）。 */
async function mountGlow(
  scope: ControlGlowScope | undefined,
  acting: { browser: boolean; computer: boolean },
): Promise<HTMLDivElement> {
  await act(async () => {
    useChatStore.setState({
      settings: scope === undefined ? null : ({ language: 'zh', controlGlow: scope } as unknown as AppSettings),
      browser: { ...useChatStore.getState().browser, acting: acting.browser },
      computer: { ...useChatStore.getState().computer, acting: acting.computer },
    });
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<ControlGlow />);
  });
  return host;
}

const glowVisible = (host: HTMLElement): boolean => !!host.querySelector('.control-glow-overlay');

describe('ControlGlow 边缘发光范围（settings.controlGlow）', () => {
  afterEach(async () => {
    while (roots.length > 0) {
      const root = roots.pop();
      if (root) {
        await act(async () => {
          root.unmount();
        });
      }
    }
    document.body.innerHTML = '';
    useChatStore.setState({ settings: null });
  });

  it('both：browser 执行中点亮', async () => {
    expect(glowVisible(await mountGlow('both', { browser: true, computer: false }))).toBe(true);
  });

  it('both：computer 执行中点亮', async () => {
    expect(glowVisible(await mountGlow('both', { browser: false, computer: true }))).toBe(true);
  });

  it('both：无人执行时不亮', async () => {
    expect(glowVisible(await mountGlow('both', { browser: false, computer: false }))).toBe(false);
  });

  it('computer：浏览器控制不亮、桌面控制点亮', async () => {
    expect(glowVisible(await mountGlow('computer', { browser: true, computer: false }))).toBe(false);
    expect(glowVisible(await mountGlow('computer', { browser: false, computer: true }))).toBe(true);
  });

  it('browser：桌面控制不亮、浏览器控制点亮', async () => {
    expect(glowVisible(await mountGlow('browser', { browser: false, computer: true }))).toBe(false);
    expect(glowVisible(await mountGlow('browser', { browser: true, computer: false }))).toBe(true);
  });

  it('off：两种控制源都不亮', async () => {
    expect(glowVisible(await mountGlow('off', { browser: true, computer: true }))).toBe(false);
  });

  it('settings 尚未回流：按 computer 兜底（浏览器控制不亮、桌面控制亮）', async () => {
    expect(glowVisible(await mountGlow(undefined, { browser: true, computer: false }))).toBe(false);
    expect(glowVisible(await mountGlow(undefined, { browser: false, computer: true }))).toBe(true);
  });
});
