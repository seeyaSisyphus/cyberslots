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
    expect(latest!.phase).toBe('idle');
    expect(latest!.visibleMatchesCount).toBe(0);

    // 打字期间不发请求
    act(() => {
      latest!.handleInputChange('first');
    });
    expect(executeSearch).not.toHaveBeenCalled();
    expect(latest!.stale).toBe(true);
    expect(latest!.phase).toBe('idle');
    expect(onQueryChange).toHaveBeenCalledWith('first');

    // 提交第一次搜索（未决），期间改输入再提交第二次搜索，第一次晚到响应必须被丢弃
    act(() => {
      expect(latest!.submitSearch()).toBe(true);
    });
    expect(onCommitSubmit).toHaveBeenCalledTimes(1);
    expect(latest!.searching).toBe(true);
    expect(latest!.quietRefreshing).toBe(false);
    expect(latest!.phase).toBe('loading');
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
    expect(latest!.phase).toBe('results');
    expect(latest!.counts).toEqual({ all: 4, titles: 2, messages: 2 });
    expect(latest!.visibleMatchesCount).toBe(4);

    await act(async () => {
      resolveFirst([{ sessionId: 's1', kind: 'title', snippet: 'stale first' }]);
      await Promise.resolve();
    });
    expect(latest!.rawHits.length).toBe(5);
    expect(latest!.counts).toEqual({ all: 4, titles: 2, messages: 2 });

    // filterMode 切换与 cycleFilterMode：visibleMatchesCount 随模式变，counts 始终保持全量口径
    act(() => {
      latest!.cycleFilterMode(); // all -> titles
    });
    expect(latest!.filterMode).toBe('titles');
    expect(latest!.groups.map((g) => g.sessionId)).toEqual(['s1', 's3']);
    expect(latest!.counts).toEqual({ all: 4, titles: 2, messages: 2 });
    expect(latest!.visibleMatchesCount).toBe(2);

    act(() => {
      latest!.cycleFilterMode(); // titles -> messages
    });
    expect(latest!.filterMode).toBe('messages');
    expect(latest!.groups.map((g) => g.sessionId)).toEqual(['s1', 's2']);
    expect(latest!.counts).toEqual({ all: 4, titles: 2, messages: 2 });
    expect(latest!.visibleMatchesCount).toBe(2);

    act(() => {
      latest!.cycleFilterMode(); // messages -> all
    });
    expect(latest!.filterMode).toBe('all');
    expect(latest!.visibleMatchesCount).toBe(4);

    // keepOnError: true 时报错保留现有命中
    act(() => {
      latest!.runSearch('second', { keepOnError: true });
    });
    expect(latest!.phase).toBe('loading');
    await act(async () => {
      rejectThird(new Error('reconcile error'));
      await Promise.resolve();
    });
    expect(latest!.rawHits.length).toBe(5);
    expect(latest!.searching).toBe(false);
    expect(latest!.phase).toBe('results');

    // keepOnError: false 时报错清空命中
    await act(async () => {
      latest!.runSearch('second');
      await Promise.resolve();
    });
    expect(latest!.rawHits).toEqual([]);
    expect(latest!.phase).toBe('empty');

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
    expect(latest!.phase).toBe('idle');
    expect(onClearCommitted).toHaveBeenCalled();

    act(() => {
      latest!.invalidate();
      latest!.setFilterMode('messages');
      latest!.clearSearch({ resetFilterMode: true });
    });
    expect(latest!.query).toBe('');
    expect(latest!.filterMode).toBe('all');
  });

  it('支持 quiet 静默对账、submitSearch 强制非静默 loading 与 collapsedGroups 生命周期', async () => {
    let resolveQuiet!: (hits: DemoHit[]) => void;
    let resolveSubmit!: (hits: DemoHit[]) => void;
    const executeSearch = vi
      .fn<(q: string) => Promise<DemoHit[]>>()
      .mockImplementationOnce(
        () =>
          new Promise<DemoHit[]>((r) => {
            resolveQuiet = r;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<DemoHit[]>((r) => {
            resolveSubmit = r;
          }),
      );

    const initialHits: DemoHit[] = [
      { sessionId: 's1', kind: 'title', snippet: 'Alpha' },
      { sessionId: 's1', kind: 'content', snippet: 'Body 1' },
      { sessionId: 's2', kind: 'content', snippet: 'Body 2' },
    ];

    act(() =>
      root.render(
        <Probe
          executeSearch={executeSearch}
          initialQuery="alpha"
          initialCommittedQuery="alpha"
          initialRawHits={initialHits}
          initialCollapsedGroups={['s1']}
        />,
      ),
    );

    // initialCollapsedGroups 在挂载期不被清空
    expect(latest!.phase).toBe('results');
    expect(latest!.collapsedGroups.has('s1')).toBe(true);

    // 切换 filterMode 不清空折叠态
    act(() => {
      latest!.setFilterMode('messages');
    });
    expect(latest!.collapsedGroups.has('s1')).toBe(true);
    expect(latest!.visibleMatchesCount).toBe(2);
    expect(latest!.counts).toEqual({ all: 3, titles: 1, messages: 2 });

    // quiet: true 后台对账期间保持 phase === 'results' 且不丢弃既有折叠态
    act(() => {
      latest!.runSearch('alpha', { keepOnError: true, quiet: true });
    });
    expect(latest!.searching).toBe(true);
    expect(latest!.quietRefreshing).toBe(true);
    expect(latest!.phase).toBe('results');

    await act(async () => {
      resolveQuiet(initialHits);
      await Promise.resolve();
    });
    expect(latest!.searching).toBe(false);
    expect(latest!.quietRefreshing).toBe(false);
    expect(latest!.phase).toBe('results');
    expect(latest!.collapsedGroups.has('s1')).toBe(true);

    // toggleGroupCollapsed / setCollapsedGroups / clearCollapsedGroups
    act(() => {
      latest!.toggleGroupCollapsed('s1');
      latest!.toggleGroupCollapsed('s2');
    });
    expect(latest!.collapsedGroups.has('s1')).toBe(false);
    expect(latest!.collapsedGroups.has('s2')).toBe(true);

    act(() => {
      latest!.setCollapsedGroups(new Set(['s1', 's2']));
    });
    expect([...latest!.collapsedGroups]).toEqual(['s1', 's2']);

    act(() => {
      latest!.clearCollapsedGroups();
    });
    expect(latest!.collapsedGroups.size).toBe(0);

    // submitSearch() 总是走 quiet: false：即使之前有结果也立即切到 phase === 'loading' 并清空折叠态
    act(() => {
      latest!.toggleGroupCollapsed('s1');
      latest!.handleInputChange('beta');
    });
    act(() => {
      expect(latest!.submitSearch()).toBe(true);
    });
    expect(latest!.searching).toBe(true);
    expect(latest!.quietRefreshing).toBe(false);
    expect(latest!.phase).toBe('loading');
    expect(latest!.collapsedGroups.size).toBe(0);

    await act(async () => {
      resolveSubmit([]);
      await Promise.resolve();
    });
    expect(latest!.phase).toBe('empty');
    expect(latest!.visibleMatchesCount).toBe(0);

    // clearSearch() 清空折叠态
    act(() => {
      latest!.toggleGroupCollapsed('s2');
      latest!.clearSearch();
    });
    expect(latest!.collapsedGroups.size).toBe(0);
    expect(latest!.phase).toBe('idle');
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
    expect(latest!.visibleMatchesCount).toBe(1);

    act(() => {
      latest!.setFilterMode('messages');
    });
    expect(latest!.bySession.get('s1')?.contentHits.length).toBe(1);
    expect(latest!.visibleMatchesCount).toBe(1);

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
    expect(plain.visibleMatchesCount).toBe(2);
    expect(plain.groups.length).toBe(1);
  });

  it('挂载期已提交词仅 trim 后等价时保留折叠态；空白输入复位才清空', () => {
    act(() =>
      root.render(
        <Probe
          executeSearch={vi.fn(async () => [])}
          initialQuery="alpha"
          initialCommittedQuery="  alpha  "
          initialCollapsedGroups={['s1']}
        />,
      ),
    );

    // effect 只比较 trim 后的已提交词：初始值前后空白不触发清空
    expect(latest!.committedQuery).toBe('  alpha  ');
    expect(latest!.collapsedGroups.has('s1')).toBe(true);

    // 仅编辑输入现值（未提交）不清折叠态
    act(() => {
      latest!.handleInputChange('alpha2');
    });
    expect(latest!.collapsedGroups.has('s1')).toBe(true);

    // 空白输入走清空复位：已提交词归一为 ''，折叠态清空
    act(() => {
      latest!.handleInputChange('   ');
    });
    expect(latest!.committedQuery).toBe('');
    expect(latest!.collapsedGroups.size).toBe(0);
  });
});
