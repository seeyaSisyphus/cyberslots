import { describe, expect, it } from 'vitest';

import {
  buildSearchNavItems,
  isSearchGroupFoldable,
  resolveSearchPanelPhase,
  resolveVisibleMatchesCount,
  shouldRenderSearchHitChildren,
  type SearchGroupLike,
  type SearchNavHitLike,
} from './searchModel';

interface TestHit extends SearchNavHitLike {
  readonly messageId?: string;
  readonly kind: 'title' | 'content';
  readonly snippet: string;
  readonly msgKind?: string;
}

interface TestGroup extends SearchGroupLike<TestHit> {
  readonly sessionId: string;
  readonly meta: { readonly title: string };
  readonly titleHit?: TestHit;
  readonly contentHits: readonly TestHit[];
}

function makeGroups(): TestGroup[] {
  return [
    {
      sessionId: 's-both',
      meta: { title: 'Search Architecture' },
      titleHit: { sessionId: 's-both', kind: 'title', snippet: 'Search Architecture' },
      contentHits: [
        { sessionId: 's-both', kind: 'content', messageId: 'm-1', snippet: 'first body hit', msgKind: 'user' },
        { sessionId: 's-both', kind: 'content', messageId: 'm-2', snippet: 'second body hit', msgKind: 'text' },
      ],
    },
    {
      sessionId: 's-title-only',
      meta: { title: 'Title Only Session' },
      titleHit: { sessionId: 's-title-only', kind: 'title', snippet: 'Title Only Session' },
      contentHits: [],
    },
    {
      sessionId: 's-content-only',
      meta: { title: 'Body Only Session' },
      contentHits: [
        { sessionId: 's-content-only', kind: 'content', messageId: 'm-3', snippet: 'body match only', msgKind: 'text' },
      ],
    },
  ];
}

describe('searchModel', () => {
  describe('resolveSearchPanelPhase', () => {
    it('returns idle when committedQuery is empty or whitespace even if searching/results exist', () => {
      expect(
        resolveSearchPanelPhase({ committedQuery: '', searching: true, hasResults: true, quietRefresh: false }),
      ).toBe('idle');
      expect(
        resolveSearchPanelPhase({ committedQuery: '   ', searching: false, hasResults: true, quietRefresh: true }),
      ).toBe('idle');
    });

    it('returns loading during non-quiet search even when stale previous results exist', () => {
      expect(
        resolveSearchPanelPhase({ committedQuery: 'foo', searching: true, hasResults: true, quietRefresh: false }),
      ).toBe('loading');
      expect(
        resolveSearchPanelPhase({ committedQuery: 'foo', searching: true, hasResults: false }),
      ).toBe('loading');
    });

    it('keeps results or empty during quietRefresh', () => {
      expect(
        resolveSearchPanelPhase({ committedQuery: 'foo', searching: true, hasResults: true, quietRefresh: true }),
      ).toBe('results');
      expect(
        resolveSearchPanelPhase({ committedQuery: 'foo', searching: true, hasResults: false, quietRefresh: true }),
      ).toBe('empty');
    });

    it('returns empty vs results when not searching', () => {
      expect(
        resolveSearchPanelPhase({ committedQuery: 'foo', searching: false, hasResults: false }),
      ).toBe('empty');
      expect(
        resolveSearchPanelPhase({ committedQuery: 'foo', searching: false, hasResults: true }),
      ).toBe('results');
    });
  });

  describe('isSearchGroupFoldable & shouldRenderSearchHitChildren', () => {
    it('enforces foldability strictly when mode !== titles and contentHits > 0', () => {
      const [both, titleOnly, contentOnly] = makeGroups();
      expect(isSearchGroupFoldable(both!, 'all')).toBe(true);
      expect(isSearchGroupFoldable(both!, 'messages')).toBe(true);
      expect(isSearchGroupFoldable(both!, 'titles')).toBe(false);
      expect(isSearchGroupFoldable(titleOnly!, 'all')).toBe(false);
      expect(isSearchGroupFoldable(contentOnly!, 'messages')).toBe(true);
    });

    it('controls child list rendering per filterMode', () => {
      const [both, titleOnly, contentOnly] = makeGroups();
      expect(shouldRenderSearchHitChildren(both!, 'titles')).toBe(false);
      expect(shouldRenderSearchHitChildren(titleOnly!, 'titles')).toBe(false);

      expect(shouldRenderSearchHitChildren(both!, 'messages')).toBe(true);
      expect(shouldRenderSearchHitChildren(titleOnly!, 'messages')).toBe(false);
      expect(shouldRenderSearchHitChildren(contentOnly!, 'messages')).toBe(true);

      expect(shouldRenderSearchHitChildren(both!, 'all')).toBe(true);
      expect(shouldRenderSearchHitChildren(titleOnly!, 'all')).toBe(true);
      expect(shouldRenderSearchHitChildren({ contentHits: [] }, 'all')).toBe(false);
    });
  });

  describe('buildSearchNavItems', () => {
    it('emits flat single title items in titles mode with index 0 as first non-group item', () => {
      const [both, titleOnly] = makeGroups();
      const items = buildSearchNavItems([both!, titleOnly!], 'titles', new Set(['s-both']));
      expect(items.map((it) => ({ key: it.key, kind: it.kind, snippet: it.snippet }))).toEqual([
        { key: 'title-s-both', kind: 'title', snippet: 'Search Architecture' },
        { key: 'title-s-title-only', kind: 'title', snippet: 'Title Only Session' },
      ]);
      expect(items.findIndex((it) => it.kind !== 'group')).toBe(0);
    });

    it('emits group header + expanded hits in all mode and hides hits when foldable group is collapsed', () => {
      const groups = makeGroups();
      const expanded = buildSearchNavItems(groups, 'all');
      expect(expanded.map((it) => it.key)).toEqual([
        'group-s-both',
        'title-s-both',
        'content-s-both-m-1',
        'content-s-both-m-2',
        'group-s-title-only',
        'title-s-title-only',
        'group-s-content-only',
        'content-s-content-only-m-3',
      ]);

      // 折叠态忽略不可折叠的 title-only 分组，只收起可折叠分组
      const collapsed = buildSearchNavItems(groups, 'all', new Set(['s-both', 's-title-only']));
      expect(collapsed.map((it) => it.key)).toEqual([
        'group-s-both',
        'group-s-title-only',
        'title-s-title-only',
        'group-s-content-only',
        'content-s-content-only-m-3',
      ]);
    });

    it('omits title hits in messages mode and respects collapse', () => {
      const [both, , contentOnly] = makeGroups();
      const items = buildSearchNavItems([both!, contentOnly!], 'messages', new Set(['s-content-only']));
      expect(items.map((it) => it.key)).toEqual([
        'group-s-both',
        'content-s-both-m-1',
        'content-s-both-m-2',
        'group-s-content-only',
      ]);
      // fallback key when messageId is absent + fallback title resolution without meta
      const noId = buildSearchNavItems(
        [
          {
            sessionId: 's-x',
            titleHit: { sessionId: 's-x', kind: 'title', snippet: 'Fallback Title' },
            contentHits: [{ sessionId: 's-x', kind: 'content', snippet: 'no id' }],
          },
        ],
        'all',
      );
      expect(noId.map((it) => it.key)).toEqual(['group-s-x', 'title-s-x', 'content-s-x-0']);
      expect(noId[0]!.snippet).toBe('Fallback Title');
    });
  });

  describe('resolveVisibleMatchesCount', () => {
    it('selects count matching active filterMode', () => {
      const counts = { all: 5, titles: 2, messages: 3 };
      expect(resolveVisibleMatchesCount(counts, 'all')).toBe(5);
      expect(resolveVisibleMatchesCount(counts, 'titles')).toBe(2);
      expect(resolveVisibleMatchesCount(counts, 'messages')).toBe(3);
    });
  });
});
