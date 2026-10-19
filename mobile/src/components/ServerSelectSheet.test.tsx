/**
 * @vitest-environment jsdom
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import { ConnIndicator } from './ConnIndicator';
import { ServerSelectSheet } from './ServerSelectSheet';

const roots: Root[] = [];

async function mount(ui: React.ReactElement): Promise<{ container: HTMLDivElement; root: Root }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  return { container, root };
}

describe('ServerSelectSheet 与 ConnIndicator 多服务器选择交互', () => {
  const originalState = useRemoteStore.getState();

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      connState: 'ready',
      latencyMs: 18,
      relayUrl: 'wss://192.168.1.100:9190',
      relayCandidates: [],
    });
  });

  afterEach(() => {
    for (const root of roots) {
      act(() => {
        root.unmount();
      });
    }
    roots.length = 0;
    document.body.innerHTML = '';
    useRemoteStore.setState(originalState);
    vi.restoreAllMocks();
  });

  it('当连接服务器数量 <= 1 时：ConnIndicator 为普通 span，不可点击，无下拉箭头', async () => {
    useRemoteStore.setState({
      relayUrl: 'wss://192.168.1.100:9190',
      relayCandidates: ['wss://192.168.1.100:9190'],
    });

    const { container } = await mount(<ConnIndicator />);
    const span = container.querySelector('span');
    expect(span).toBeTruthy();
    expect(span?.textContent).toContain('18ms');
    expect(span?.textContent).not.toContain('已连接');
    // 没有按钮
    expect(container.querySelector('button')).toBeNull();
    // 没有 svg 下拉箭头
    expect(container.querySelector('svg')).toBeNull();
  });

  it('当连接服务器数量 > 1 时：ConnIndicator 变为 button 并展示下拉箭头', async () => {
    useRemoteStore.setState({
      relayUrl: 'wss://192.168.1.100:9190',
      relayCandidates: [
        'wss://relay-hk.example.com/ws',
        'wss://192.168.1.100:9190',
      ],
    });

    const { container } = await mount(<ConnIndicator />);
    const btn = container.querySelector('button');
    expect(btn).toBeTruthy();
    expect(btn?.textContent).toContain('18ms');
    expect(btn?.textContent).not.toContain('已连接');
    // 包含下拉箭头 svg
    expect(btn?.querySelector('svg')).toBeTruthy();
  });

  it('点击 ConnIndicator 弹出 ServerSelectSheet，能看到服务器列表与当前标记，并支持切换', async () => {
    const switchRelayMock = vi.fn();
    useRemoteStore.setState({
      relayUrl: 'wss://192.168.1.100:9190',
      relayCandidates: [
        'wss://relay-hk.example.com/ws',
        'wss://192.168.1.100:9190',
      ],
      switchRelay: switchRelayMock,
    });

    const { container } = await mount(<ConnIndicator />);
    const btn = container.querySelector('button');
    expect(btn).toBeTruthy();

    // 点击延迟卡片唤起抽屉
    await act(async () => {
      btn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    const title = document.body.querySelector('h3');
    expect(title?.textContent).toBe('连接服务器');
    // 抽屉中不再包含底部文字注释
    expect(document.body.textContent).not.toContain('同一台电脑可经多条链路接入');

    // 列表中渲染了两个候选地址
    const items = Array.from(document.body.querySelectorAll('button')).filter((b) =>
      b.textContent?.includes('wss://'),
    );
    expect(items.length).toBe(2);

    // 当前活跃的项带有“当前”徽标且 disabled
    const activeItem = items.find((b) => b.textContent?.includes('192.168.1.100'));
    expect(activeItem).toBeTruthy();
    expect(activeItem?.textContent).toContain('当前');
    expect(activeItem?.hasAttribute('disabled')).toBe(true);

    // 非活跃项点击触发 switchRelay
    const candidateItem = items.find((b) => b.textContent?.includes('relay-hk.example.com'));
    expect(candidateItem).toBeTruthy();
    expect(candidateItem?.hasAttribute('disabled')).toBe(false);

    await act(async () => {
      candidateItem?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });


    expect(switchRelayMock).toHaveBeenCalledWith('wss://relay-hk.example.com/ws');
  });

  it('在 compact 紧凑模式下：即使多服务器也保持原样 span，不触发弹层', async () => {
    useRemoteStore.setState({
      relayUrl: 'wss://192.168.1.100:9190',
      relayCandidates: [
        'wss://relay-hk.example.com/ws',
        'wss://192.168.1.100:9190',
      ],
    });

    const { container } = await mount(<ConnIndicator compact />);
    expect(container.querySelector('button')).toBeNull();
    const span = container.querySelector('span');
    expect(span).toBeTruthy();
    expect(span?.textContent).toBe('18ms');
  });
});
