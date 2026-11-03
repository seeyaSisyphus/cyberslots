import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionMeta } from '@shared/types';
import { SessionManager } from './SessionManager';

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
  turnRetries: Map<string, { phase: 'waiting' | 'running' }>;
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
    internals.turnRetries.set('retry', { phase });
    expect(manager.hasPendingWork('retry', true)).toBe(true);
    internals.turnRetries.delete('retry');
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
