// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useMonotonicElapsed, type MonotonicElapsedOptions } from './useMonotonicElapsed';

function Probe(props: MonotonicElapsedOptions): JSX.Element {
  const ms = useMonotonicElapsed(props);
  return <span data-testid="elapsed">{ms}</span>;
}

describe('useMonotonicElapsed', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
  });

  const value = (): number => Number(host.querySelector('[data-testid="elapsed"]')?.textContent ?? '-1');

  it('权威 elapsedMs + clockId 走单调锚点平滑递增，乱序较小帧不倒退，换 clockId 重锚', async () => {
    await act(async () => {
      root.render(<Probe elapsedMs={65_000} clockId="turn-A" ticking />);
    });
    expect(value()).toBe(65_000);

    await act(async () => {
      vi.advanceTimersByTime(3_000);
    });
    expect(value()).toBe(68_000);

    // 迟到的旧帧（12_000 < 65_000）被忽略
    await act(async () => {
      root.render(<Probe elapsedMs={12_000} clockId="turn-A" ticking />);
    });
    expect(value()).toBe(68_000);

    // 换新回合（clockId 变化）立刻按新起点重锚
    await act(async () => {
      root.render(<Probe elapsedMs={2_000} clockId="turn-B" ticking />);
    });
    expect(value()).toBe(2_000);
  });

  it('停表态不建定时器也不叠加本地增量；老夹具缺省 elapsedMs 时回落 stageAt', async () => {
    await act(async () => {
      root.render(
        <Probe ticking={false} fallbackBaseMs={90_000} fallbackSinceMs={80_000} />,
      );
    });
    expect(value()).toBe(90_000);

    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    expect(value()).toBe(90_000);

    // 老桌面仅下发 stageAt=98_000（now=105_000 → 7s 在飞）
    await act(async () => {
      root.render(
        <Probe ticking fallbackBaseMs={90_000} fallbackSinceMs={98_000} />,
      );
    });
    expect(value()).toBe(97_000);
  });
});
