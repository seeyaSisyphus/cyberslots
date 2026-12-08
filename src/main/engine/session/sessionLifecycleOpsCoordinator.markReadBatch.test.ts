import { describe, expect, it, vi } from 'vitest';

import type { EngineEvent, SessionMeta } from '@shared/types';
import { SessionLifecycleOpsCoordinator, type LifecycleOpsHost } from './sessionLifecycleOpsCoordinator';
import type { LiveSession } from './sessionTypes';

function makeMeta(patch: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 's1',
    engine: 'kimi',
    title: 'Test Session',
    cwd: '/tmp/proj',
    chatMode: 'work',
    modelId: 'kimi-k2',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1000,
    updatedAt: 1000,
    pinned: false,
    ...patch,
  };
}

function makeLiveSession(patch: Partial<SessionMeta> = {}): LiveSession {
  return {
    meta: makeMeta(patch),
  } as unknown as LiveSession;
}

describe('SessionLifecycleOpsCoordinator.markReadBatch', () => {
  it('去重后批量清 unread 与 interrupted，仅调用一次 persistMetas 并逐条转发 session.meta', () => {
    const s1 = makeLiveSession({ id: 's1', unread: true, interrupted: { at: 100 } });
    const s2 = makeLiveSession({ id: 's2', unread: true });
    const sClean = makeLiveSession({ id: 's-clean', unread: false });
    const sessions = new Map<string, LiveSession>([
      ['s1', s1],
      ['s2', s2],
      ['s-clean', sClean],
    ]);
    const persistMetas = vi.fn();
    const forward = vi.fn<(id: string, event: EngineEvent) => void>();
    const coord = new SessionLifecycleOpsCoordinator({
      sessions,
      persistMetas,
      forward,
    } as unknown as LifecycleOpsHost);

    const patched = coord.markReadBatch(['s1', '', 's2', 's1', 'missing', 's-clean']);

    expect(patched).toEqual(['s1', 's2']);
    expect(s1.meta.unread).toBe(false);
    expect(s1.meta.interrupted).toBeUndefined();
    expect(s2.meta.unread).toBe(false);
    expect(persistMetas).toHaveBeenCalledTimes(1);
    expect(forward).toHaveBeenCalledTimes(2);
    expect(forward).toHaveBeenNthCalledWith(1, 's1', {
      type: 'session.meta',
      patch: { unread: false, interrupted: undefined },
    });
    expect(forward).toHaveBeenNthCalledWith(2, 's2', {
      type: 'session.meta',
      patch: { unread: false, interrupted: undefined },
    });
  });

  it('keepInterrupted: true 时仅清 unread、保留 interrupted 且 patch 不含 interrupted 键', () => {
    const s1 = makeLiveSession({ id: 's1', unread: true, interrupted: { at: 200 } });
    const s2 = makeLiveSession({ id: 's2', unread: true });
    const sOnlyInterrupted = makeLiveSession({ id: 's3', unread: false, interrupted: { at: 300 } });
    const sessions = new Map<string, LiveSession>([
      ['s1', s1],
      ['s2', s2],
      ['s3', sOnlyInterrupted],
    ]);
    const persistMetas = vi.fn();
    const forward = vi.fn<(id: string, event: EngineEvent) => void>();
    const coord = new SessionLifecycleOpsCoordinator({
      sessions,
      persistMetas,
      forward,
    } as unknown as LifecycleOpsHost);

    const patched = coord.markReadBatch(['s1', 's2', 's3'], { keepInterrupted: true });

    expect(patched).toEqual(['s1', 's2']);
    expect(s1.meta.unread).toBe(false);
    expect(s1.meta.interrupted).toEqual({ at: 200 });
    expect(s2.meta.unread).toBe(false);
    expect(sOnlyInterrupted.meta.interrupted).toEqual({ at: 300 });
    expect(persistMetas).toHaveBeenCalledTimes(1);
    expect(forward).toHaveBeenCalledTimes(2);
    const s1Patch = forward.mock.calls[0]?.[1] as { type: string; patch: Record<string, unknown> };
    expect(s1Patch).toEqual({ type: 'session.meta', patch: { unread: false } });
    expect('interrupted' in s1Patch.patch).toBe(false);
  });

  it('无任何可变更会话时不落盘也不转发', () => {
    const sClean = makeLiveSession({ id: 's-clean', unread: false });
    const sessions = new Map<string, LiveSession>([['s-clean', sClean]]);
    const persistMetas = vi.fn();
    const forward = vi.fn();
    const coord = new SessionLifecycleOpsCoordinator({
      sessions,
      persistMetas,
      forward,
    } as unknown as LifecycleOpsHost);

    expect(coord.markReadBatch([])).toEqual([]);
    expect(coord.markReadBatch(['', 'missing', 's-clean'])).toEqual([]);
    expect(persistMetas).not.toHaveBeenCalled();
    expect(forward).not.toHaveBeenCalled();
  });
});
