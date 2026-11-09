import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

import type { EngineEventEnvelope, SessionMeta } from '@shared/types';
import { SessionManager } from './SessionManager';

interface Live {
  meta: SessionMeta;
  adapter: unknown;
  adapterLastUsedAt: number;
  bgAlive: number;
  bgPending: number;
}

interface SmPriv {
  sessions: Map<string, Live>;
  flushBatchNow(): void;
  persistMetasTimer: NodeJS.Timeout | null;
  persistUsageCacheTimer: NodeJS.Timeout | null;
  warmupUsageRowCacheTimer: NodeJS.Timeout | null;
  metaWriteChain: Promise<void>;
  persistUsageCacheChain: Promise<void>;
}

const dirs: string[] = [];
const managers: SessionManager[] = [];

function privOf(sm: SessionManager): SmPriv {
  return sm as unknown as SmPriv;
}

async function quiesce(sm: SessionManager): Promise<void> {
  const priv = privOf(sm);
  for (const key of ['persistMetasTimer', 'persistUsageCacheTimer', 'warmupUsageRowCacheTimer'] as const) {
    if (priv[key]) clearTimeout(priv[key]!);
    priv[key] = null;
  }
  await priv.metaWriteChain.catch(() => undefined);
  await priv.persistUsageCacheChain.catch(() => undefined);
}

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-rename-'));
  dirs.push(state.dir);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(managers.splice(0).map(quiesce));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function makeManager(): SessionManager {
  const settings = {
    cnyRate: 7.2,
    workspaceAutoTrust: true,
    workspaces: [],
    engineDefaults: {},
    browserUse: { enabled: false },
    computerUse: undefined,
    mcpManager: false,
    mcpServers: [],
  };
  const sm = new SessionManager(
    { get: () => settings } as never,
    {} as never,
    {} as never,
    {} as never,
    { ensure: vi.fn(async () => ({ origin: 'http://127.0.0.1:1', gen: 1 })) } as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
  managers.push(sm);
  return sm;
}

function inject(sm: SessionManager): SessionMeta {
  const meta: SessionMeta = {
    id: 's1',
    engine: 'antigravity',
    title: '旧标题',
    cwd: '/repo',
    chatMode: 'work',
    modelId: 'gemini',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
  };
  privOf(sm).sessions.set(meta.id, { meta, adapter: undefined, adapterLastUsedAt: 0, bgAlive: 0, bgPending: 0 });
  return meta;
}

describe('SessionManager.rename 跨端同步', () => {
  it('立即发权威补丁并递增标题版本，不刷新会话活动时间', async () => {
    const sm = makeManager();
    const meta = inject(sm);
    const events: EngineEventEnvelope[] = [];
    const changed = vi.fn();
    sm.setEngineEventTap((batch) => events.push(...batch));
    sm.onMetasChanged(changed);
    vi.spyOn(Date, 'now').mockReturnValue(100);

    sm.rename('s1', '第一次改名');
    expect(changed).toHaveBeenCalledTimes(1);
    expect(meta.updatedAt).toBe(1);
    expect(meta.titleUpdatedAt).toBe(100);

    sm.rename('s1', '第二次改名');
    expect(meta.titleUpdatedAt).toBe(101);
    privOf(sm).flushBatchNow();
    const patches = events.flatMap((env) => env.event.type === 'session.meta' ? [env.event.patch] : []);
    expect(patches).toEqual([
      { title: '第一次改名', titleUpdatedAt: 100 },
      { title: '第二次改名', titleUpdatedAt: 101 },
    ]);

    await sm.persistMetasNow();
    const saved = JSON.parse(readFileSync(join(state.dir, 'sessions.json'), 'utf8')) as SessionMeta[];
    expect(saved.find((item) => item.id === 's1')).toMatchObject({ title: '第二次改名', titleUpdatedAt: 101, updatedAt: 1 });
  });
});
