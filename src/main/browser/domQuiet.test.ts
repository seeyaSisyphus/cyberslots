import { createContext, runInContext } from 'node:vm';

import type { Page } from 'playwright-core';

import { describe, expect, it } from 'vitest';

import { settleDomQuiet, settleDomQuietDetailed } from './domQuiet';

function continuousMutationPage(): {
  page: Page;
  observers: Array<{ disconnected: boolean }>;
  stop: () => void;
} {
  const observers: Array<{
    disconnected: boolean;
    mutate: () => void;
  }> = [];
  class FakeMutationObserver {
    disconnected = false;
    private observing = false;

    constructor(private readonly callback: () => void) {
      observers.push(this);
    }

    observe(): void {
      this.observing = true;
    }

    disconnect(): void {
      this.disconnected = true;
      this.observing = false;
    }

    mutate(): void {
      if (this.observing && !this.disconnected) this.callback();
    }
  }
  const context = createContext({
    MutationObserver: FakeMutationObserver,
    document: { documentElement: {} },
    setTimeout,
    clearTimeout,
  });
  const page = {
    evaluate: (script: string) => Promise.resolve(runInContext(script, context)),
  } as unknown as Page;
  const interval = setInterval(() => {
    for (const observer of observers) observer.mutate();
  }, 1);
  return {
    page,
    observers,
    stop: () => clearInterval(interval),
  };
}

describe('settleDomQuiet 真实页内 observer 生命周期', () => {
  it('持续 mutation 不让 quiet timer 兑现，hard cap 仍 disconnect', async () => {
    // 变异点：删页内 hard cap/Node 清理 → observer.disconnected=false，本用例红。
    const world = continuousMutationPage();
    try {
      const result = await settleDomQuietDetailed(world.page, 30);
      expect(result).toEqual({ settled: false, reason: 'cap' });
      await settleDomQuiet(world.page, 30);
      expect(world.observers).toHaveLength(2);
      expect(world.observers[0]?.disconnected).toBe(true);
      expect(world.observers[1]?.disconnected).toBe(true);
    } finally {
      world.stop();
    }
  });

  it('abort 先于 hard cap 返回，也主动 disconnect 并结算页内 Promise', async () => {
    // 变异点：只对 Promise.race abort、不发 cleanup → disconnected=false。
    const world = continuousMutationPage();
    const ctl = new AbortController();
    try {
      const pending = settleDomQuietDetailed(world.page, 1_000, ctl.signal);
      expect(world.observers).toHaveLength(1);
      ctl.abort();
      await expect(pending).resolves.toEqual({ settled: false, reason: 'aborted' });
      expect(world.observers[0]?.disconnected).toBe(true);
    } finally {
      world.stop();
    }
  });
});
