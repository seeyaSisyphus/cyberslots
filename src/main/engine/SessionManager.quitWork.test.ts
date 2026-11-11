import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionMeta } from '@shared/types';
import { SessionManager } from './SessionManager';
import type { RetryChain } from './lifecycle/retryChain';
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

interface LiveSessionFixture {
  meta: SessionMeta;
  adapter: unknown;
  adapterLastUsedAt: number;
  bgAlive: number;
  bgPending: number;
  starting?: Promise<void>;
}

interface SessionManagerInternals {
  sessions: Map<string, LiveSessionFixture>;
  goalStatus: Map<string, string>;
  retryChains: Map<string, RetryChain>;
  ensureRetryChain: (sessionId: string) => RetryChain;
  dispatchingBegin: (sessionId: string) => void;
  dispatchingEnd: (sessionId: string) => void;
}

function makeManager(): { manager: SessionManager; internals: SessionManagerInternals } {
  const manager = new SessionManager(
    { get: () => ({ cnyRate: 7.2, workspaces: [], errorRetry: { enabled: false }, notifications: { taskComplete: false, error: false } }) } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
  managers.push(manager);
  return { manager, internals: manager as unknown as SessionManagerInternals };
}

function meta(id: string, status: SessionMeta['status'] = 'idle'): SessionMeta {
  return {
    id,
    engine: 'dsh',
    title: id,
    cwd: '',
    chatMode: 'chat',
    modelId: 'deepseek-chat',
    permissionMode: 'default',
    planMode: false,
    status,
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
  };
}

function inject(internals: SessionManagerInternals, id: string, patch: Partial<LiveSessionFixture> = {}): LiveSessionFixture {
  const session: LiveSessionFixture = {
    meta: meta(id),
    adapter: null,
    adapterLastUsedAt: Date.now(),
    bgAlive: 0,
    bgPending: 0,
    ...patch,
  };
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
    inject(internals, 'resident', { adapter: {} });
    expect(manager.hasPendingWork('resident')).toBe(true);
    expect(manager.hasPendingWork('resident', true)).toBe(false);
  });

  it.each<[string, Partial<LiveSessionFixture>]>([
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

  it.each(['paused', 'blocked', 'usageLimited', 'budgetLimited'])(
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
    await (first.manager as unknown as { persistMetasNow(): Promise<void> }).persistMetasNow();

    const second = makeManager();
    const restored = second.manager.list().find((m) => m.id === 'running');

    expect(restored?.status).toBe('closed');
    expect(restored?.interrupted).toMatchObject({ at: expect.any(Number) });
  });
});
