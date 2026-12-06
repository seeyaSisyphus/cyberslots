import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionMeta } from '@shared/types';

import {
  createTestLiveSession,
  createTestSessionManager,
  makeFakeEngineAdapter,
  makeTestSessionMeta,
  sessionManagerSeam,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';
import type { SessionManagerTestSeam } from '../../../test/helpers/engineCompatibility/adapterTestSeams';
import type { SessionManager } from './SessionManager';
import type { LiveSession } from './session/sessionTypes';
import { markInterruptedOnQuit } from './sessionInterruptedOnQuit';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
const managers: SessionManager[] = [];

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-quit-work-'));
  dirs.push(state.dir);
});

afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.flushMessageWrites().catch(() => undefined);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeManager(): { manager: SessionManager; internals: SessionManagerTestSeam } {
  const { sm: manager } = createTestSessionManager(state.dir, {
    errorRetry: { enabled: false, maxAttempts: 3, initialDelayMs: 5, maxDelayMs: 20, jitterRatio: 0 },
    notifications: { taskComplete: false, question: false, error: false },
  });
  managers.push(manager);
  return { manager, internals: sessionManagerSeam(manager) };
}

function meta(id: string, status: SessionMeta['status'] = 'idle'): SessionMeta {
  return makeTestSessionMeta(id, 'dsh', { modelId: 'deepseek-chat', status });
}

function inject(internals: SessionManagerTestSeam, id: string, patch: Partial<LiveSession> = {}): LiveSession {
  const session = createTestLiveSession(meta(id), patch);
  internals.sessions.set(id, session);
  return session;
}

describe('SessionManager.hasPendingWork', () => {
  it('returns false for a missing or fully idle session', () => {
    const { manager, internals } = makeManager();
    expect(manager.hasPendingWork('missing', true)).toBe(false);
    inject(internals, 'idle');
    expect(manager.hasPendingWork('idle', true)).toBe(false);
  });

  it('protects an idle resident adapter by default but excludes it for quit inspection', () => {
    const { manager, internals } = makeManager();
    inject(internals, 'resident', { adapter: makeFakeEngineAdapter() });
    expect(manager.hasPendingWork('resident')).toBe(true);
    expect(manager.hasPendingWork('resident', true)).toBe(false);
  });

  it.each<[string, Partial<LiveSession>]>([
    ['running', { meta: meta('active', 'running') }],
    ['starting status', { meta: meta('active', 'starting') }],
    ['starting lifecycle', { starting: Promise.resolve() }],
    ['alive background task', { bgAlive: 1 }],
    ['pending background task', { bgPending: 1 }],
  ])('detects %s work even when idle adapters are ignored', (_name, patch) => {
    const { manager, internals } = makeManager();
    inject(internals, 'active', patch);
    expect(manager.hasPendingWork('active', true)).toBe(true);
  });

  it('detects dispatching and active goals', () => {
    const { manager, internals } = makeManager();
    inject(internals, 'dispatch');
    internals.dispatchingBegin('dispatch');
    expect(manager.hasPendingWork('dispatch', true)).toBe(true);
    internals.dispatchingEnd('dispatch');
    expect(manager.hasPendingWork('dispatch', true)).toBe(false);

    internals.goalStatus.set('dispatch', 'active');
    expect(manager.hasPendingWork('dispatch', true)).toBe(true);
    internals.goalStatus.set('dispatch', 'complete');
    expect(manager.hasPendingWork('dispatch', true)).toBe(false);
  });

  it('detects in-flight compaction even when idle adapters are ignored', async () => {
    const { manager, internals } = makeManager();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    inject(internals, 'compacting', {
      adapter: makeFakeEngineAdapter({ compact: async () => gate }),
    });
    expect(manager.hasPendingWork('compacting', true)).toBe(false);
    const pending = manager.compact('compacting');
    await Promise.resolve();
    expect(manager.hasPendingWork('compacting', true)).toBe(true);
    release();
    await pending;
    expect(manager.hasPendingWork('compacting', true)).toBe(false);
  });

  it.each(['waiting', 'running'] as const)('detects an automatic retry in %s phase', (phase) => {
    const { manager, internals } = makeManager();
    inject(internals, 'retry');
    const chain = internals.ensureRetryChain('retry');
    chain.start({
      retryId: 'r1',
      failedTurnId: 1,
      maxAttempts: 2,
      message: 'x',
      config: { initialDelayMs: 60_000, maxDelayMs: 120_000, jitterRatio: 0 },
    });
    if (phase === 'running') expect(chain.begin('r1')).toBe(true);
    expect(manager.hasPendingWork('retry', true)).toBe(true);
    chain.dispose();
    internals.retryChains.delete('retry');
    expect(manager.hasPendingWork('retry', true)).toBe(false);
  });

  it.each(['paused', 'blocked', 'usageLimited', 'budgetLimited'] as const)(
    'does not treat %s goals as interruptible work but still protects residency',
    (status) => {
      const { manager, internals } = makeManager();
      inject(internals, 'goal');
      internals.goalStatus.set('goal', status);
      expect(manager.hasPendingWork('goal')).toBe(true);
      expect(manager.hasPendingWork('goal', true)).toBe(false);
    },
  );
});

describe('markInterruptedOnQuit', () => {
  it('marks only user-facing sessions with pending work', async () => {
    const { manager, internals } = makeManager();
    inject(internals, 'running', { meta: meta('running', 'running') });
    inject(internals, 'background', { bgPending: 1 });
    inject(internals, 'idle');
    inject(internals, 'race', { meta: { ...meta('race'), raceId: 'race-1' } });
    inject(internals, 'sidechat', { meta: { ...meta('sidechat'), sidechat: true } });
    inject(internals, 'archived', { meta: { ...meta('archived'), archived: true } });

    const count = await markInterruptedOnQuit(manager);
    const byId = new Map(manager.list().map((m) => [m.id, m]));

    expect(count).toBe(2);
    expect(byId.get('running')?.interrupted).toMatchObject({ at: expect.any(Number) });
    expect(byId.get('background')?.interrupted).toMatchObject({ at: expect.any(Number) });
    expect(byId.get('idle')?.interrupted).toBeUndefined();
    expect(byId.get('race')?.interrupted).toBeUndefined();
    expect(byId.get('sidechat')?.interrupted).toBeUndefined();
    expect(byId.get('archived')?.interrupted).toBeUndefined();
    expect(byId.get('running')?.unread).toBe(true);
  });

  it('does nothing when no session has pending work', async () => {
    const { manager, internals } = makeManager();
    inject(internals, 'idle');

    expect(await markInterruptedOnQuit(manager)).toBe(0);
  });

  it('persists the marks so the next SessionManager restores them as interrupted', async () => {
    const first = makeManager();
    inject(first.internals, 'running', { meta: meta('running', 'running') });
    await markInterruptedOnQuit(first.manager);

    const second = makeManager();
    const restored = second.manager.list().find((m) => m.id === 'running');

    expect(restored?.status).toBe('closed');
    expect(restored?.interrupted).toMatchObject({ at: expect.any(Number) });
    expect(restored?.unread).toBe(true);
  });

  it('keeps the mark when engine disposal closes the session before restart', async () => {
    const first = makeManager();
    const live = inject(first.internals, 'running', { meta: meta('running', 'running') });
    await markInterruptedOnQuit(first.manager);

    // 模拟 disposeAll 期间适配器把回合收成 closed + completedAt（Pi/dsh/opencode 路径）。
    live.meta.status = 'closed';
    live.meta.completedAt = Date.now();
    await sessionManagerSeam(first.manager).persistMetasNow();

    const second = makeManager();
    const restored = second.manager.list().find((m) => m.id === 'running');

    expect(restored?.status).toBe('closed');
    expect(restored?.interrupted).toMatchObject({ at: expect.any(Number) });
  });
});
