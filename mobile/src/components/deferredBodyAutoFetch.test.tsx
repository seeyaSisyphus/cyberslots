// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  AUTO_FETCH_CONCURRENCY,
  autoFetchQueueStats,
  enqueueAutoFetch,
  useDeferredBodyAutoFetch,
} from './deferredBodyAutoFetch';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function deferred(): { promise: Promise<boolean>; resolve: (v: boolean) => void } {
  let resolve!: (v: boolean) => void;
  const promise = new Promise<boolean>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const flush = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

describe('enqueueAutoFetch · 全局并发上限', () => {
  it('同时在途不超过上限，完成一个补位一个（FIFO）', async () => {
    const gates = Array.from({ length: 5 }, () => deferred());
    const started: number[] = [];
    gates.forEach((g, i) =>
      enqueueAutoFetch(() => {
        started.push(i);
        return g.promise;
      }),
    );
    expect(started).toEqual([0, 1].slice(0, AUTO_FETCH_CONCURRENCY));
    expect(autoFetchQueueStats()).toEqual({ inFlight: AUTO_FETCH_CONCURRENCY, waiting: 5 - AUTO_FETCH_CONCURRENCY });
    gates[0]!.resolve(true);
    await flush();
    expect(started).toEqual([0, 1, 2]);
    // 取回失败（ensure 返回 false）同样释放名额，不卡死队列。
    gates[1]!.resolve(false);
    gates[2]!.resolve(true);
    await flush();
    expect(started).toEqual([0, 1, 2, 3, 4]);
    gates[3]!.resolve(true);
    gates[4]!.resolve(true);
    await flush();
    expect(autoFetchQueueStats()).toEqual({ inFlight: 0, waiting: 0 });
  });

  it('撤队只对未开始的任务生效；被撤的任务永不执行', async () => {
    const a = deferred();
    const b = deferred();
    const ran: string[] = [];
    enqueueAutoFetch(() => (ran.push('a'), a.promise));
    enqueueAutoFetch(() => (ran.push('b'), b.promise));
    const cancelC = enqueueAutoFetch(() => (ran.push('c'), Promise.resolve(true)));
    cancelC();
    a.resolve(true);
    b.resolve(true);
    await flush();
    expect(ran).toEqual(['a', 'b']);
    expect(autoFetchQueueStats()).toEqual({ inFlight: 0, waiting: 0 });
  });

  it('任务同步抛错也释放名额', async () => {
    enqueueAutoFetch(() => {
      throw new Error('boom');
    });
    await flush();
    expect(autoFetchQueueStats()).toEqual({ inFlight: 0, waiting: 0 });
  });
});

describe('useDeferredBodyAutoFetch · 可视才排队', () => {
  const roots: Root[] = [];
  afterEach(async () => {
    for (const r of roots.splice(0)) {
      await act(async () => r.unmount());
    }
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
  });

  function stubIO(): Array<{ cb: IntersectionObserverCallback; off: boolean }> {
    const list: Array<{ cb: IntersectionObserverCallback; off: boolean }> = [];
    class FakeIO {
      private rec: { cb: IntersectionObserverCallback; off: boolean };
      constructor(cb: IntersectionObserverCallback) {
        this.rec = { cb, off: false };
        list.push(this.rec);
      }
      observe(): void {}
      disconnect(): void {
        this.rec.off = true;
      }
      unobserve(): void {}
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
    }
    vi.stubGlobal('IntersectionObserver', FakeIO);
    return list;
  }

  function Card({ enabled, ensure }: { enabled: boolean; ensure: () => Promise<boolean> }): JSX.Element {
    const ref = useDeferredBodyAutoFetch(enabled, ensure);
    return <div ref={ref} />;
  }

  async function render(ui: JSX.Element): Promise<Root> {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const root = createRoot(el);
    roots.push(root);
    await act(async () => root.render(ui));
    return root;
  }

  const fire = async (rec: { cb: IntersectionObserverCallback }, isIntersecting: boolean): Promise<void> => {
    await act(async () => {
      rec.cb([{ isIntersecting } as IntersectionObserverEntry], {} as IntersectionObserver);
    });
  };

  it('挂载不取；进入可视区才取一次，之后滑出滑入不重复', async () => {
    const io = stubIO();
    const ensure = vi.fn(() => Promise.resolve(true));
    await render(<Card enabled ensure={ensure} />);
    expect(ensure).not.toHaveBeenCalled();
    await fire(io[0]!, true);
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(io[0]!.off).toBe(true);
    await fire(io[0]!, false);
    await fire(io[0]!, true);
    expect(ensure).toHaveBeenCalledTimes(1);
    await flush();
  });

  it('排队中被滑出视野 → 撤队，不为划过的卡发请求', async () => {
    const io = stubIO();
    // 先占满并发名额，让卡片只能排队。
    const hold = [deferred(), deferred()];
    hold.forEach((h) => enqueueAutoFetch(() => h.promise));
    const ensure = vi.fn(() => Promise.resolve(true));
    await render(<Card enabled ensure={ensure} />);
    await fire(io[0]!, true);
    expect(autoFetchQueueStats().waiting).toBe(1);
    await fire(io[0]!, false);
    expect(autoFetchQueueStats().waiting).toBe(0);
    hold.forEach((h) => h.resolve(true));
    await flush();
    expect(ensure).not.toHaveBeenCalled();
  });

  it('未启用（收起 / 正文已到手）不观察、不取', async () => {
    const io = stubIO();
    const ensure = vi.fn(() => Promise.resolve(true));
    await render(<Card enabled={false} ensure={ensure} />);
    expect(io).toHaveLength(0);
    expect(ensure).not.toHaveBeenCalled();
  });

  it('无 IntersectionObserver 环境：挂载即入队（仍受并发上限约束）', async () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    const ensure = vi.fn(() => Promise.resolve(true));
    await render(<Card enabled ensure={ensure} />);
    expect(ensure).toHaveBeenCalledTimes(1);
    await flush();
  });
});
