// @vitest-environment jsdom
/**
 * useForeground 单测 —— 回前台**三通道契约**（visibilitychange / pageshow / online）。
 *
 * 守护的是「通道集漂移」这一类静默缺陷：迁移前 5 处各自接线，remoteStore/RacePage 接全
 * 三个，SessionPage 少 online，HomePage / WorkspaceFilesSheet 只接了 visibilitychange ——
 * 缺通道的恢复场景（飞行模式恢复、bfcache 还原）下列表停在旧数据。这里逐通道钉住。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useForeground } from './useForeground';

let container: HTMLDivElement;
let root: Root;
const calls: string[] = [];

function setVisibility(state: 'visible' | 'hidden'): void {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
}

function Probe({ enabled = true, onHidden }: { enabled?: boolean; onHidden?: () => void }): JSX.Element {
  useForeground(() => calls.push('visible'), { enabled, onHidden: onHidden ? () => { calls.push('hidden'); onHidden(); } : undefined });
  return <div />;
}

beforeEach(() => {
  calls.length = 0;
  setVisibility('visible');
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function mount(props: { enabled?: boolean; onHidden?: () => void } = {}): Promise<void> {
  await act(async () => {
    root.render(<Probe {...props} />);
  });
}

describe('useForeground — 三通道契约', () => {
  it('visibilitychange → visible 时回调', async () => {
    await mount();
    setVisibility('visible');
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(calls).toEqual(['visible']);
  });

  it('visibilitychange → hidden 时不触发回前台回调，改触发 onHidden', async () => {
    await mount({ onHidden: () => undefined });
    setVisibility('hidden');
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(calls).toEqual(['hidden']);
  });

  it('pageshow（bfcache 还原）触发回调', async () => {
    await mount();
    await act(async () => {
      window.dispatchEvent(new Event('pageshow'));
    });
    expect(calls).toEqual(['visible']);
  });

  it('online（飞行模式恢复）触发回调 —— 迁移前 HomePage/SessionPage 缺这一通道', async () => {
    await mount();
    await act(async () => {
      window.dispatchEvent(new Event('online'));
    });
    expect(calls).toEqual(['visible']);
  });

  it('enabled=false 时不订阅任何通道', async () => {
    await mount({ enabled: false });
    await act(async () => {
      window.dispatchEvent(new Event('online'));
      window.dispatchEvent(new Event('pageshow'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(calls).toEqual([]);
  });

  it('onHidden 晚于挂载才传入（enabled 不变）时监听仍补得上', async () => {
    // 首渲染拿不到 onHidden（调用方数据未就绪）、之后才传：effect 依赖只有 enabled，
    // 不会因此重跑 —— 若按**挂载时**的快照决定要不要挂监听，就永远补不上，
    // onHidden 静默失效。
    await mount();
    await act(async () => {
      root.render(<Probe onHidden={() => undefined} />);
    });
    setVisibility('hidden');
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(calls).toEqual(['hidden']);
  });

  it('卸载后解绑彻底：三通道都不再回调', async () => {
    await mount();
    act(() => root.unmount());
    await act(async () => {
      window.dispatchEvent(new Event('online'));
      window.dispatchEvent(new Event('pageshow'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(calls).toEqual([]);
  });
});
