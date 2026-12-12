// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resetMobileInteractionStateForTest } from '../store/interactionStateStore';
import { useRailExpanded, type MobileRailExpandedOptions, type MobileRailExpandedResult } from './useRailExpanded';

let root: Root;
let host: HTMLDivElement;
let latest: MobileRailExpandedResult | null = null;

function Probe(options: MobileRailExpandedOptions): null {
  latest = useRailExpanded(options);
  return null;
}

function render(options: MobileRailExpandedOptions): void {
  act(() => root.render(<Probe {...options} />));
}

beforeEach(() => {
  resetMobileInteractionStateForTest();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  latest = null;
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  resetMobileInteractionStateForTest();
});

describe('mobile useRailExpanded', () => {
  it('queue 默认展开，手动收起后重挂载保持', () => {
    const options: MobileRailExpandedOptions = { hostId: 'host-a', sessionId: 's1', railId: 'queue', defaultExpanded: true };
    render(options);
    expect(latest?.open).toBe(true);
    act(() => latest?.toggle());
    expect(latest?.open).toBe(false);

    act(() => root.unmount());
    root = createRoot(host);
    render(options);
    expect(latest?.open).toBe(false);
  });

  it('host 切换隔离；suppressed 不写 false', () => {
    render({ hostId: 'host-a', sessionId: 's1', railId: 'background' });
    act(() => latest?.setExpanded(true));
    render({ hostId: 'host-b', sessionId: 's1', railId: 'background' });
    expect(latest?.open).toBe(false);

    render({ hostId: 'host-a', sessionId: 's1', railId: 'background', suppressed: true });
    expect(latest?.open).toBe(false);
    act(() => latest?.toggle());
    render({ hostId: 'host-a', sessionId: 's1', railId: 'background' });
    expect(latest?.open).toBe(true);
  });
});
