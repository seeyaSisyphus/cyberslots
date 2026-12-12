// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readRailOpen, DESKTOP_INTERACTION_HOST } from '@shared/interactionState';
import { resetInteractionStateForTest, useInteractionStateStore } from '../store/interactionStateStore';
import { useRailExpanded, type RailExpandedOptions, type RailExpandedResult } from './useRailExpanded';

let root: Root;
let host: HTMLDivElement;
let latest: RailExpandedResult | null = null;

function Probe(options: RailExpandedOptions): null {
  latest = useRailExpanded(options);
  return null;
}

function render(options: RailExpandedOptions): void {
  act(() => root.render(<Probe {...options} />));
}

beforeEach(() => {
  resetInteractionStateForTest();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  latest = null;
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  resetInteractionStateForTest();
});

describe('useRailExpanded 有效值与用户覆盖', () => {
  it('undefined 走默认，显式 false 不被默认 true 覆盖，重挂载保留', () => {
    const options: RailExpandedOptions = { sessionId: 'a', railId: 'queue', defaultExpanded: true };
    render(options);
    expect(latest?.open).toBe(true);

    act(() => latest?.toggle());
    expect(latest?.open).toBe(false);
    expect(readRailOpen(useInteractionStateStore.getState().railSnapshot, DESKTOP_INTERACTION_HOST, 'a', 'queue')).toBe(false);

    act(() => root.unmount());
    root = createRoot(host);
    render(options);
    expect(latest?.open).toBe(false);
  });

  it('toggle 基于有效值而不是 undefined stored，A/B 会话隔离', () => {
    render({ sessionId: 'a', railId: 'plan', defaultExpanded: true });
    act(() => latest?.toggle());
    expect(latest?.open).toBe(false);

    render({ sessionId: 'b', railId: 'plan', defaultExpanded: true });
    expect(latest?.open).toBe(true);
    render({ sessionId: 'a', railId: 'plan', defaultExpanded: true });
    expect(latest?.open).toBe(false);
  });

  it('canExpand/suppressed 只压有效值，不写 false；恢复后回原偏好', () => {
    render({ sessionId: 'a', railId: 'background', defaultExpanded: false });
    act(() => latest?.setExpanded(true));
    expect(latest?.open).toBe(true);

    render({ sessionId: 'a', railId: 'background', canExpand: false, defaultExpanded: false });
    expect(latest?.open).toBe(false);
    act(() => latest?.toggle());
    expect(readRailOpen(useInteractionStateStore.getState().railSnapshot, DESKTOP_INTERACTION_HOST, 'a', 'background')).toBe(true);

    render({ sessionId: 'a', railId: 'background', suppressed: true, defaultExpanded: false });
    expect(latest?.open).toBe(false);
    render({ sessionId: 'a', railId: 'background', defaultExpanded: false });
    expect(latest?.open).toBe(true);
  });

  it('race 实例切换不继承上一场，section 独立', () => {
    render({ sessionId: 'a', railId: 'race', section: 'artifacts', instanceKey: 'r1' });
    act(() => latest?.setExpanded(true));
    render({ sessionId: 'a', railId: 'race', section: 'artifacts', instanceKey: 'r2' });
    expect(latest?.open).toBe(false);
    render({ sessionId: 'a', railId: 'race', section: 'members', instanceKey: 'r1' });
    expect(latest?.open).toBe(false);
    render({ sessionId: 'a', railId: 'race', section: 'artifacts', instanceKey: 'r1' });
    expect(latest?.open).toBe(true);
  });
});
