// @vitest-environment jsdom
/**
 * useAppAirspaceViewReasons — App 级视图 reason：
 * activeRaceId（赛马主视图）登记 view 类 reason，关闭后注销。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { useAppAirspaceViewReasons } from './useAppAirspaceViewReasons';
import { useAirspaceStore } from '../store/airspaceStore';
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
    useRaceStore.setState({ activeRaceId: null });
  });
});

describe('useAppAirspaceViewReasons', () => {
  it('activeRaceId 开合登记/注销 view.race', async () => {
    await mount();
    expect(sources()).toEqual([]);
    await act(async () => {
      useRaceStore.setState({ activeRaceId: 'race-1' });
    });
    expect(sources()).toEqual(['view.race']);
    await act(async () => {
      useRaceStore.setState({ activeRaceId: null });
    });
    expect(sources()).toEqual([]);
  });
});
