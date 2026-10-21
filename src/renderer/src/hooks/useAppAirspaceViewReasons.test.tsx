// @vitest-environment jsdom
/**
 * useAppAirspaceViewReasons — App 级视图 reason：
 * agySwitchFor（Antigravity 账号弹窗，文件冻结不可改）与 activeRaceId（赛马主视图）
 * 各自登记 view 类 reason；两者共存时引用计数不互相顶替，关闭后各自注销。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { useAppAirspaceViewReasons } from './useAppAirspaceViewReasons';
import { useAirspaceStore } from '../store/airspaceStore';
import { useChatStore } from '../store/chatStore';
import { useRaceStore } from '../store/raceStore';

function Probe(): null {
  useAppAirspaceViewReasons();
  return null;
}

const roots: Root[] = [];

async function mount(): Promise<void> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<Probe />);
  });
}

function sources(): string[] {
  return [...useAirspaceStore.getState().reasons.values()].map((r) => r.source).sort();
}

beforeEach(() => {
  act(() => {
    useAirspaceStore.getState().clear();
    useChatStore.setState({ agySwitchFor: null });
    useRaceStore.setState({ activeRaceId: null });
  });
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  act(() => {
    useAirspaceStore.getState().clear();
    useChatStore.setState({ agySwitchFor: null });
    useRaceStore.setState({ activeRaceId: null });
  });
});

describe('useAppAirspaceViewReasons', () => {
  it('agySwitchFor 开合登记/注销 view.agySwitch', async () => {
    await mount();
    expect(sources()).toEqual([]);
    await act(async () => {
      useChatStore.setState({ agySwitchFor: 'codex' });
    });
    expect(sources()).toEqual(['view.agySwitch']);
    await act(async () => {
      useChatStore.setState({ agySwitchFor: null });
    });
    expect(sources()).toEqual([]);
  });

  it('activeRaceId 开合登记/注销 view.race', async () => {
    await mount();
    await act(async () => {
      useRaceStore.setState({ activeRaceId: 'race-1' });
    });
    expect(sources()).toEqual(['view.race']);
    await act(async () => {
      useRaceStore.setState({ activeRaceId: null });
    });
    expect(sources()).toEqual([]);
  });

  it('两者共存引用计数，关闭一个不会提前放行', async () => {
    await mount();
    await act(async () => {
      useChatStore.setState({ agySwitchFor: 'codex' });
      useRaceStore.setState({ activeRaceId: 'race-1' });
    });
    expect(sources()).toEqual(['view.agySwitch', 'view.race']);
    await act(async () => {
      useChatStore.setState({ agySwitchFor: null });
    });
    expect(sources()).toEqual(['view.race']);
    expect(useAirspaceStore.getState().reasons.size).toBe(1);
  });
});
