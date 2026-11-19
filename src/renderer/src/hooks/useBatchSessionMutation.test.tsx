// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useBatchSessionMutation } from './useBatchSessionMutation';

let container: HTMLDivElement;
let root: Root;
let latest: ReturnType<typeof useBatchSessionMutation<'clearAll' | 'archive'>> | null = null;

function Probe(): JSX.Element {
  latest = useBatchSessionMutation<'clearAll' | 'archive'>();
  return <div data-busy={String(latest.busy)} />;
}

beforeEach(() => {
  latest = null;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(<Probe />));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('useBatchSessionMutation', () => {
  it('按顺序执行批处理、统计 succeeded/skipped/failed、支持单飞互斥与空列表策略', async () => {
    // 默认空列表直接返回 null
    const emptyNull = await act(async () =>
      latest!.run({
        kind: 'clearAll',
        items: [] as string[],
        executeItem: vi.fn(),
      }),
    );
    expect(emptyNull).toBeNull();

    // allowEmpty: true（工作区归档全被阻塞）仍返回带 preSkipped 的汇总
    const blockedOnly = await act(async () =>
      latest!.run({
        kind: 'archive',
        items: [] as string[],
        preSkipped: 2,
        allowEmpty: true,
        executeItem: vi.fn(),
      }),
    );
    expect(blockedOnly).toEqual({
      kind: 'archive',
      succeeded: 0,
      skipped: 2,
      failed: 0,
      kept: 0,
      aborted: false,
    });

    let releaseFirst!: () => void;
    const onError = vi.fn();
    let firstPromise!: ReturnType<NonNullable<typeof latest>['run']>;
    await act(async () => {
      firstPromise = latest!.run({
        kind: 'clearAll',
        key: 'ws-1',
        items: ['a', 'b', 'c', 'd'],
        preSkipped: 1,
        executeItem: async (id) => {
          if (id === 'a') {
            await new Promise<void>((r) => {
              releaseFirst = r;
            });
            return 'succeeded';
          }
          if (id === 'b') return 'skipped';
          if (id === 'c') throw new Error('boom');
          return 'failed';
        },
        onError,
      });
      await Promise.resolve();
    });

    // 运行期：busy=true，进度 key='ws-1'，且重入被单飞锁拒绝
    expect(latest!.busy).toBe(true);
    expect(latest!.activeFlow).toEqual({ kind: 'clearAll', key: 'ws-1', current: 0, total: 4 });
    const blockedReentrant = await act(async () =>
      latest!.run({
        kind: 'archive',
        items: ['z'],
        executeItem: vi.fn(),
      }),
    );
    expect(blockedReentrant).toBeNull();

    const outcome = await act(async () => {
      releaseFirst();
      return firstPromise;
    });
    expect(outcome).toEqual({
      kind: 'clearAll',
      succeeded: 1,
      skipped: 2,
      failed: 2,
      kept: 3,
      aborted: false,
    });
    expect(onError).toHaveBeenCalledWith('c', expect.any(Error));
    expect(latest!.busy).toBe(false);
    expect(latest!.activeFlow).toBeNull();
  });

  it('requestAbort 置位后在两项之间协作式中止并汇总 kept/aborted', async () => {
    let releaseFirst!: () => void;
    const executed: string[] = [];

    let runPromise!: ReturnType<NonNullable<typeof latest>['run']>;
    await act(async () => {
      runPromise = latest!.run({
        kind: 'clearAll',
        items: ['s1', 's2', 's3'],
        executeItem: async (id) => {
          executed.push(id);
          if (id === 's1') {
            await new Promise<void>((r) => {
              releaseFirst = r;
            });
          }
        },
      });
      await Promise.resolve();
    });
    act(() => {
      latest!.requestAbort();
    });
    expect(latest!.abortPending).toBe(true);

    const res = await act(async () => {
      releaseFirst();
      return runPromise;
    });
    expect(executed).toEqual(['s1']);
    expect(res).toEqual({
      kind: 'clearAll',
      succeeded: 1,
      skipped: 0,
      failed: 0,
      kept: 2,
      aborted: true,
    });
    expect(latest!.abortPending).toBe(false);
    expect(latest!.busy).toBe(false);
  });
});
