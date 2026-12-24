// @vitest-environment node
import { describe, expect, it } from 'vitest';

import {
  makeShellView,
  resolveActiveChatSessionId,
  resolveEffectiveRoute,
  resolveMainSurface,
  selectIsDashboardActive,
  selectIsShellViewOpen,
  selectShellViewKind,
  selectWindowOverlayOpen,
} from './shellRoute';

describe('shellRoute pure resolvers and selectors', () => {
  it('resolveMainSurface follows race > chat > homeView precedence (never dashboard over active chat)', () => {
    // homeView='dashboard' must NEVER mask an active sessionId
    expect(resolveMainSurface({ activeSessionId: 's1', homeView: 'dashboard' }, null)).toEqual({
      kind: 'chat',
      sessionId: 's1',
    });
    expect(resolveMainSurface({ activeSessionId: 's1', homeView: 'new-session' }, null)).toEqual({
      kind: 'chat',
      sessionId: 's1',
    });
    expect(resolveMainSurface({ activeSessionId: 's1', homeView: 'dashboard' }, 'r1')).toEqual({
      kind: 'race',
      raceId: 'r1',
      hostSessionId: 's1',
    });
    expect(resolveMainSurface({ activeSessionId: null, homeView: 'dashboard' }, null)).toEqual({
      kind: 'dashboard',
    });
    expect(resolveMainSurface({ activeSessionId: null, homeView: 'new-session' }, null)).toEqual({
      kind: 'new-session',
    });
  });

  it('resolveEffectiveRoute wraps shellView over the preserved underlying MainSurface', () => {
    const view = makeShellView('usage');
    expect(resolveEffectiveRoute({ activeSessionId: 's1', homeView: 'dashboard', shellView: view }, null)).toEqual({
      kind: 'shell',
      view: { kind: 'usage' },
      under: { kind: 'chat', sessionId: 's1' },
    });
    expect(resolveEffectiveRoute({ activeSessionId: 's1', homeView: 'dashboard', shellView: null }, 'r1')).toEqual({
      kind: 'race',
      raceId: 'r1',
      hostSessionId: 's1',
    });
  });

  it('resolveActiveChatSessionId acts as a strict allow-list for docked WebContentsView', () => {
    expect(resolveActiveChatSessionId({ activeSessionId: 's1', homeView: 'dashboard', shellView: null }, null)).toBe('s1');
    expect(resolveActiveChatSessionId({ activeSessionId: 's1', homeView: 'new-session', shellView: null }, null)).toBe('s1');
    expect(resolveActiveChatSessionId({ activeSessionId: 's1', homeView: 'dashboard', shellView: makeShellView('usage') }, null)).toBeNull();
    expect(resolveActiveChatSessionId({ activeSessionId: 's1', homeView: 'dashboard', shellView: makeShellView('settings') }, null)).toBeNull();
    expect(resolveActiveChatSessionId({ activeSessionId: 's1', homeView: 'dashboard', shellView: makeShellView('cron') }, null)).toBeNull();
    expect(resolveActiveChatSessionId({ activeSessionId: 's1', homeView: 'dashboard', shellView: makeShellView('archived') }, null)).toBeNull();
    expect(resolveActiveChatSessionId({ activeSessionId: 's1', homeView: 'dashboard', shellView: null }, 'r1')).toBeNull();
    expect(resolveActiveChatSessionId({ activeSessionId: null, homeView: 'dashboard', shellView: null }, null)).toBeNull();
    expect(resolveActiveChatSessionId({ activeSessionId: null, homeView: 'new-session', shellView: null }, null)).toBeNull();
  });

  it('selectors derive overlay and dashboard states cleanly', () => {
    expect(selectIsShellViewOpen({ shellView: null })).toBe(false);
    expect(selectIsShellViewOpen({ shellView: makeShellView('settings') })).toBe(true);
    expect(selectWindowOverlayOpen({ shellView: null, sidebarSearchOpen: false })).toBe(false);
    expect(selectWindowOverlayOpen({ shellView: null, sidebarSearchOpen: true })).toBe(true);
    expect(selectWindowOverlayOpen({ shellView: makeShellView('archived'), sidebarSearchOpen: false })).toBe(true);
    expect(selectIsDashboardActive({ activeSessionId: null, homeView: 'dashboard' })).toBe(true);
    expect(selectIsDashboardActive({ activeSessionId: 's1', homeView: 'dashboard' })).toBe(false);
    expect(selectIsDashboardActive({ activeSessionId: null, homeView: 'new-session' })).toBe(false);
    expect(selectShellViewKind({ shellView: null })).toBeNull();
    expect(selectShellViewKind({ shellView: makeShellView('cron') })).toBe('cron');
  });
});
