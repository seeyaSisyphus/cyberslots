// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  aggregateSessionHits,
  useSessionSearchController,
  type SessionSearchHitLike,
  type UseSessionSearchControllerOptions,
} from './useSessionSearchController';

interface DemoHit extends SessionSearchHitLike {
  readonly snippet: string;
}

let container: HTMLDivElement;
let root: Root;
let latest: ReturnType<typeof useSessionSearchController<DemoHit>> | null = null;

function Probe(props: UseSessionSearchControllerOptions<DemoHit>): JSX.Element {
  latest = useSessionSearchController(props);
  return <div data-committed={latest.committedQuery} data-stale={String(latest.stale)} />;
}

beforeEach(() => {
  latest = null;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('useSessionSearchController', () => {
  it('支持两段式检索、reqSeq 作废在途陈旧请求、keepOnError 与清空复位', async () => {
    let resolveFirst!: (hits: DemoHit[]) => void;
    let rejectThird!: (err: Error) => void;
    const executeSearch = vi
      .fn<(q: string) => Promise<DemoHit[]>>()
      .mockImplementationOnce(
        () =>
          new Promise<DemoHit[]>((r) => {
            resolveFirst = r;
          }),
      )
      .mockResolvedValueOnce([
        { sessionId: 's1', kind: 'title', snippet: 'Alpha' },
        { sessionId: 's1', kind: 'content', snippet: 'match body' },
        { sessionId: 's2', kind: 'content', snippet: 'only body' },
        { sessionId: 's3', kind: 'title', snippet: 'only title' },
        { sessionId: 'out', kind: 'title', snippet: 'outside scope' },
      ])
      .mockImplementationOnce(
        () =>
          new Promise<DemoHit[]>((_, rej) => {
            rejectThird = rej;
          }),
      )
      .mockRejectedValueOnce(new Error('network'))
      .mockImplementationOnce(
        () =>
          new Promise<DemoHit[]>(() => {
            /* pending past invalidate */
          }),
      );

    const onQueryChange = vi.fn();
    const onClearCommitted = vi.fn();
    const onCommitSubmit = vi.fn();
    const scope = new Set(['s1', 's2', 's3']);

    act(() =>
      root.render(
        <Probe
          executeSearch={executeSearch}
          scopeSessionIds={scope}
          onQueryChange={onQueryChange}
          onClearCommitted={onClearCommitted}
          onCommitSubmit={onCommitSubmit}
        />,
      ),
    );

    // 打字期间不发请求
    act(() => {
      latest!.handleInputChange('first');
    });
    expect(executeSearch).not.toHaveBeenCalled();
    expect(latest!.stale).toBe(true);
    expect(onQueryChange).toHaveBeenCalledWith('first');

    // 提交第一次搜索（未决），期间改输入再提交第二次搜索，第一次晚到响应必须被丢弃
    act(() => {
      expect(latest!.submitSearch()).toBe(true);
    });
    expect(onCommitSubmit).toHaveBeenCalledTimes(1);
    expect(latest!.searching).toBe(true);
    // 相同词重复提交应 no-op
    act(() => {
      expect(latest!.submitSearch()).toBe(false);
    });

    act(() => {
      latest!.handleInputChange('second');
    });
    await act(async () => {
      latest!.submitSearch();
      await Promise.resolve();
    });
    expect(latest!.committedQuery).toBe('second');
    expect(latest!.searching).toBe(false);
    expect(latest!.counts).toEqual({ all: 4, titles: 2, messages: 2 });

    await act(async () => {
      resolveFirst([{ sessionId: 's1', kind: 'title', snippet: 'stale first' }]);
      await Promise.resolve();
    });
    expect(latest!.rawHits.length).toBe(5);
    expect(latest!.counts).toEqual({ all: 4, titles: 2, messages: 2 });

    // filterMode 切换与 cycleFilterMode
    act(() => {
      latest!.cycleFilterMode(); // all -> titles
    });
    expect(latest!.filterMode).toBe('titles');
    expect(latest!.groups.map((g) => g.sessionId)).toEqual(['s1', 's3']);

    act(() => {
      latest!.cycleFilterMode(); // titles -> messages
    });
    expect(latest!.filterMode).toBe('messages');
    expect(latest!.groups.map((g) => g.sessionId)).toEqual(['s1', 's2']);

    act(() => {
      latest!.cycleFilterMode(); // messages -> all
    });
    expect(latest!.filterMode).toBe('all');

    // keepOnError: true 时报错保留现有命中
    act(() => {
      latest!.runSearch('second', { keepOnError: true });
    });
    await act(async () => {
      rejectThird(new Error('reconcile error'));
      await Promise.resolve();
    });
    expect(latest!.rawHits.length).toBe(5);
    expect(latest!.searching).toBe(false);

    // keepOnError: false 时报错清空命中
    await act(async () => {
      latest!.runSearch('second');
      await Promise.resolve();
    });
    expect(latest!.rawHits).toEqual([]);

    // 空字符串 runSearch 直接清理并返回
    act(() => {
      latest!.runSearch('   ');
    });
    expect(latest!.searching).toBe(false);

    // 在途请求时输入清空（空白）与 invalidate/clearSearch 均作废在途并复位
    act(() => {
      latest!.runSearch('pending');
      latest!.handleInputChange('   ');
    });
    expect(latest!.committedQuery).toBe('');
    expect(onClearCommitted).toHaveBeenCalled();

    act(() => {
      latest!.invalidate();
      latest!.setFilterMode('messages');
      latest!.clearSearch({ resetFilterMode: true });
    });
    expect(latest!.query).toBe('');
    expect(latest!.filterMode).toBe('all');
  });

  it('支持 filterHitsByMode 与陈旧 reject 在作废后静默忽略', async () => {
    let rejectStale!: (err: Error) => void;
    const executeSearch = vi.fn().mockImplementation(
      () =>
        new Promise<DemoHit[]>((_, rej) => {
          rejectStale = rej;
        }),
    );

    const initialHits: DemoHit[] = [
      { sessionId: 's1', kind: 'title', snippet: 'Alpha' },
      { sessionId: 's1', kind: 'content', snippet: 'Body' },
    ];

    act(() =>
      root.render(
        <Probe
          executeSearch={executeSearch}
          initialQuery="alpha"
          initialCommittedQuery="alpha"
          initialFilterMode="titles"
          initialRawHits={initialHits}
          filterHitsByMode
        />,
      ),
    );

    expect(latest!.groups).toEqual([
      {
        sessionId: 's1',
        titleHit: { sessionId: 's1', kind: 'title', snippet: 'Alpha' },
        contentHits: [],
        totalMatches: 1,
      },
    ]);
    expect(latest!.bySession.get('s1')?.totalMatches).toBe(1);
    expect(latest!.counts).toEqual({ all: 2, titles: 1, messages: 1 });

    act(() => {
      latest!.setFilterMode('messages');
    });
    expect(latest!.bySession.get('s1')?.contentHits.length).toBe(1);

    // 触发请求后立即 invalidate（覆盖 catch 中 seq !== reqSeqRef.current 早退分支）
    act(() => {
      latest!.runSearch('beta');
      latest!.invalidate();
    });
    await act(async () => {
      rejectStale(new Error('late reject'));
      await Promise.resolve();
    });
    expect(latest!.searching).toBe(true);
    act(() => {
      latest!.clearSearch();
    });
    expect(latest!.searching).toBe(false);

    // 显式校验 aggregateSessionHits 默认参数路径（不传 options）
    const plain = aggregateSessionHits(initialHits, 'all');
    expect(plain.counts).toEqual({ all: 2, titles: 1, messages: 1 });
    expect(plain.groups.length).toBe(1);
  });
});
