// @vitest-environment jsdom
import { StrictMode, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createSharedKeyedQuery,
  type SharedKeyedQuerySnapshot,
} from './createSharedKeyedQuery';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];

async function mount(node: JSX.Element): Promise<void> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(node);
  });
}

afterEach(async () => {
  for (const r of roots.splice(0)) await act(async () => r.unmount());
  for (const c of containers.splice(0)) c.remove();
});

describe('createSharedKeyedQuery', () => {
  it('保持稳定快照引用且在 React StrictMode 双挂载下只发起 1 次请求', async () => {
    const req = deferred<string>();
    const fetcher = vi.fn(() => req.promise);
    const query = createSharedKeyedQuery<string>({ fetcher });
    const seen: SharedKeyedQuerySnapshot<string>[] = [];

    function Consumer(): JSX.Element {
      const snap = query.use('s1', { enabled: true, revisionKey: 'r0' });
      seen.push(snap);
      return <div>{snap.hasData ? snap.data : 'empty'}</div>;
    }

    await mount(
      <StrictMode>
        <Consumer />
      </StrictMode>,
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(query.peek('s1')).toBe(query.peek('s1'));

    await act(async () => {
      req.resolve('ok-v1');
      await req.promise;
    });

    const settled = query.peek('s1');
    expect(settled.data).toBe('ok-v1');
    expect(settled.hasData).toBe(true);
    expect(settled.loading).toBe(false);
    expect(settled.settledRevision).toBe('r0');
    expect(query.peek('s1')).toBe(settled);
    expect(seen.at(-1)).toBe(settled);
  });

  it('同 key + 同 revisionKey 多订阅者共享在途请求；revisionKey 变更触发重拉', async () => {
    const req1 = deferred<number>();
    const req2 = deferred<number>();
    const fetcher = vi.fn()
      .mockReturnValueOnce(req1.promise)
      .mockReturnValueOnce(req2.promise);
    const query = createSharedKeyedQuery<number>({ fetcher });
    const snapsA: SharedKeyedQuerySnapshot<number>[] = [];
    const snapsB: SharedKeyedQuerySnapshot<number>[] = [];

    function Consumer({ rev, out }: { rev: string; out: SharedKeyedQuerySnapshot<number>[] }): null {
      out.push(query.use('s1', { enabled: true, revisionKey: rev }));
      return null;
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <>
          <Consumer rev="r0" out={snapsA} />
          <Consumer rev="r0" out={snapsB} />
        </>,
      );
    });
    expect(fetcher).toHaveBeenCalledTimes(1);

    await act(async () => {
      req1.resolve(10);
      await req1.promise;
    });
    expect(snapsA.at(-1)?.data).toBe(10);
    expect(snapsB.at(-1)?.data).toBe(10);

    await act(async () => {
      root.render(
        <>
          <Consumer rev="r1" out={snapsA} />
          <Consumer rev="r1" out={snapsB} />
        </>,
      );
    });
    expect(fetcher).toHaveBeenCalledTimes(2);

    await act(async () => {
      req2.resolve(20);
      await req2.promise;
    });
    expect(query.peek('s1').data).toBe(20);
  });

  it('错误保留陈旧数据并推进 settledRevision：重挂载不死循环，显式 refresh 或 revisionKey 变化可重试', async () => {
    const onError = vi.fn();
    const fetcher = vi.fn()
      .mockResolvedValueOnce('stale-good')
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce('recovered');
    const query = createSharedKeyedQuery<string>({ fetcher, onError });

    function Consumer({ rev }: { rev: string }): JSX.Element {
      const snap = query.use('s1', { enabled: true, revisionKey: rev });
      return <div>{snap.data ?? 'none'}:{snap.hasError ? 'err' : 'ok'}</div>;
    }

    await mount(<Consumer rev="r0" />);
    expect(query.peek('s1').data).toBe('stale-good');
    expect(fetcher).toHaveBeenCalledTimes(1);

    // 切换 revisionKey 后失败：保留 stale-good 并记录错误。
    await mount(<Consumer rev="r1" />);
    const errored = query.peek('s1');
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(errored.data).toBe('stale-good');
    expect(errored.hasData).toBe(true);
    expect(errored.hasError).toBe(true);
    expect(errored.error).toBeInstanceOf(Error);
    expect(errored.settledRevision).toBe('r1');
    expect(onError).toHaveBeenCalledTimes(1);

    // 卸载再以相同 revisionKey 重挂载：绝不自动重试死循环。
    for (const r of roots.splice(0)) await act(async () => r.unmount());
    for (const c of containers.splice(0)) c.remove();
    await mount(<Consumer rev="r1" />);
    expect(fetcher).toHaveBeenCalledTimes(2);

    // 显式 refresh 重试成功：清除错误并更新数据。
    await act(async () => {
      await query.refresh('s1');
    });
    const recovered = query.peek('s1');
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(recovered.data).toBe('recovered');
    expect(recovered.hasError).toBe(false);
    expect(recovered.error).toBeNull();
  });

  it('force: true 覆盖在途请求，迟到成功或失败都会被丢弃且不触发 onError', async () => {
    const stale = deferred<string>();
    const fresh = deferred<string>();
    const onError = vi.fn();
    const fetcher = vi.fn()
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(fresh.promise);
    const query = createSharedKeyedQuery<string>({ fetcher, onError });

    const p1 = query.refresh('s1', { revisionKey: 'r0' });
    const p2 = query.refresh('s1', { force: true, revisionKey: 'r0' });
    expect(fetcher).toHaveBeenCalledTimes(2);

    fresh.resolve('fresh-val');
    await p2;
    expect(query.peek('s1').data).toBe('fresh-val');

    stale.reject(new Error('late-error'));
    await expect(p1).rejects.toThrow('late-error');
    expect(query.peek('s1').data).toBe('fresh-val');
    expect(query.peek('s1').hasError).toBe(false);
    expect(onError).not.toHaveBeenCalled();
  });

  it('invalidate 清空条目并丢弃已发起但未完成的请求结果', async () => {
    const inflight = deferred<string>();
    const query = createSharedKeyedQuery<string>({ fetcher: () => inflight.promise });

    const p = query.refresh('s1', { revisionKey: 'r0' });
    expect(query.peek('s1').loading).toBe(true);

    query.invalidate('s1');
    expect(query.peek('s1').hasData).toBe(false);
    expect(query.peek('s1').loading).toBe(false);

    inflight.resolve('stale-after-invalidate');
    await p;
    expect(query.peek('s1').hasData).toBe(false);
    expect(query.peek('s1').data).toBeUndefined();
  });

  it('seed 支持 null 数据并作废在途请求；enabled: false 不发请求但读取缓存', async () => {
    const inflight = deferred<string | null>();
    const fetcher = vi.fn(() => inflight.promise);
    const query = createSharedKeyedQuery<string | null>({ fetcher });

    const p = query.refresh('s1', { revisionKey: 'r0' });
    query.seed('s1', null, { revisionKey: 'r0' });
    expect(query.peek('s1').hasData).toBe(true);
    expect(query.peek('s1').data).toBeNull();

    inflight.resolve('late-overwrite');
    await p;
    expect(query.peek('s1').data).toBeNull();

    let seen: SharedKeyedQuerySnapshot<string | null> | undefined;
    function DisabledReader(): null {
      seen = query.use('s1', { enabled: false, revisionKey: 'r9' });
      return null;
    }
    await mount(<DisabledReader />);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(seen?.hasData).toBe(true);
    expect(seen?.data).toBeNull();
  });

  it('超出 maxEntries 发生 LRU 淘汰后，被淘汰条目的迟到响应不会回写复活缓存', async () => {
    const d1 = deferred<string>();
    const d2 = deferred<string>();
    const d3 = deferred<string>();
    const map: Record<string, Deferred<string>> = { s1: d1, s2: d2, s3: d3 };
    const query = createSharedKeyedQuery<string>({
      maxEntries: 2,
      fetcher: (key) => {
        const target = map[key];
        if (!target) throw new Error(`unexpected key: ${key}`);
        return target.promise;
      },
    });

    const p1 = query.refresh('s1');
    const p2 = query.refresh('s2');
    const p3 = query.refresh('s3'); // 淘汰 s1

    d2.resolve('v2');
    d3.resolve('v3');
    await Promise.all([p2, p3]);
    expect(query.peek('s1').hasData).toBe(false);

    d1.resolve('v1-zombie');
    await p1;
    expect(query.peek('s1').hasData).toBe(false);
    expect(query.peek('s2').data).toBe('v2');
    expect(query.peek('s3').data).toBe('v3');

    query.resetForTest();
    expect(query.peek('s2').hasData).toBe(false);
    expect(query.peek('s3').hasData).toBe(false);
  });

  it('LRU 淘汰（maxEntries: 1）会立即通知原订阅者 A 并作废其代次；invalidate 不重复通知', async () => {
    const reqA = deferred<string>();
    const reqB = deferred<string>();
    const fetcher = vi.fn((key: string) => (key === 'a' ? reqA.promise : reqB.promise));
    const query = createSharedKeyedQuery<string>({ maxEntries: 1, fetcher });

    let renderCountA = 0;
    let latestA: SharedKeyedQuerySnapshot<string> | undefined;
    function ConsumerA(): JSX.Element {
      renderCountA += 1;
      latestA = query.use('a', { enabled: false });
      return <div>{latestA.hasData ? latestA.data : 'empty'}</div>;
    }

    await mount(<ConsumerA />);
    let pA!: Promise<string>;
    await act(async () => {
      pA = query.refresh('a', { revisionKey: 'r0' });
    });
    expect(latestA?.loading).toBe(true);

    // 写入键 b 挤出 a：订阅者 A 必须收到淘汰通知并回到空态，迟到响应不得复活。
    let pB!: Promise<string>;
    await act(async () => {
      pB = query.refresh('b', { revisionKey: 'r0' });
    });
    expect(latestA?.hasData).toBe(false);
    expect(latestA?.loading).toBe(false);
    expect(query.peek('a').hasData).toBe(false);

    await act(async () => {
      reqA.resolve('zombie-a');
      await pA;
      reqB.resolve('ok-b');
      await pB;
    });
    expect(latestA?.hasData).toBe(false);
    expect(query.peek('a').data).toBeUndefined();
    expect(query.peek('b').data).toBe('ok-b');

    // 验证显式 invalidate 仅触发单次通知（onEvict 的 delete 分支不重复 notify）。
    let renderCountB = 0;
    function ConsumerB(): null {
      renderCountB += 1;
      query.use('b', { enabled: false });
      return null;
    }
    await mount(<ConsumerB />);
    const beforeInvalidate = renderCountB;
    await act(async () => {
      query.invalidate('b');
    });
    expect(renderCountB - beforeInvalidate).toBe(1);
    expect(renderCountA).toBeGreaterThanOrEqual(2);
  });
});
