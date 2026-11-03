import { describe, expect, it } from 'vitest';
import { canAdoptMobileSearch, canRestoreMobileSearch, pruneSearchHitsByScope, rebaseSearchReturn } from './searchReturn';

const snapshot = {
  surface: 'mobile-archive' as const,
  originSessionId: 'old', entryKey: 'entry', query: 'q', committedQuery: 'q',
  rawHits: [{ sessionId: 'old', kind: 'title' as const, snippet: 'q' }, { sessionId: 'gone', kind: 'title' as const, snippet: 'q' }],
  filterMode: 'all' as const, collapsedGroups: [], scrollTop: 0,
};

describe('searchReturn', () => {
  it('只接受同来源、同会话和原历史帧，冷启动/错帧不恢复', () => {
    expect(canRestoreMobileSearch(snapshot, 'old')).toBe(true);
    expect(canRestoreMobileSearch(snapshot, 'other')).toBe(false);
    expect(canAdoptMobileSearch(snapshot, 'mobile-archive', { modal: 'mobile-search', entryKey: 'entry' })).toBe(true);
    expect(canAdoptMobileSearch(snapshot, 'mobile-home', { modal: 'mobile-search', entryKey: 'entry' })).toBe(false);
    expect(canAdoptMobileSearch(snapshot, 'mobile-archive', null)).toBe(false);
    expect(canAdoptMobileSearch(snapshot, 'mobile-archive', { modal: 'mobile-search', entryKey: 'other' })).toBe(false);
  });

  it('分支继承返场来源，范围过滤同步剔除失效命中', () => {
    expect(rebaseSearchReturn(snapshot, 'old', 'new')?.originSessionId).toBe('new');
    expect(rebaseSearchReturn(snapshot, 'other', 'new')).toBe(snapshot);
    expect(pruneSearchHitsByScope(snapshot.rawHits, new Set(['old']))).toEqual([snapshot.rawHits[0]]);
  });
});
