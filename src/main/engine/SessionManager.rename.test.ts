import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

import type { EngineEventEnvelope, SessionMeta } from '@shared/types';
import { SessionManager } from './SessionManager';
import {
  createTestLiveSession,
  createTestSessionManager,
  sessionManagerSeam,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';

const dirs: string[] = [];
const managers: SessionManager[] = [];

async function quiesce(sm: SessionManager): Promise<void> {
  const seam = sessionManagerSeam(sm);
  seam.clearPersistTimers();
  await seam.metaWriteChain.catch(() => undefined);
  await seam.persistUsageCacheChain.catch(() => undefined);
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
  const { sm } = createTestSessionManager(state.dir);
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
  sessionManagerSeam(sm).sessions.set(meta.id, createTestLiveSession(meta, { adapterLastUsedAt: 0 }));
  return meta;
}

describe('SessionManager.rename 跨端同步', () => {
  it('立即发权威补丁并递增标题版本，不刷新会话活动时间', async () => {
    const sm = makeManager();
    const meta = inject(sm);
    const events: EngineEventEnvelope[] = [];
    const changed = vi.fn();
    sm.domainEvents.onEnvelopeBatch((batch) => events.push(...batch));
    sm.onMetasChanged(changed);
    vi.spyOn(Date, 'now').mockReturnValue(100);

    sm.rename('s1', '第一次改名');
    expect(changed).toHaveBeenCalledTimes(1);
    expect(meta.updatedAt).toBe(1);
    expect(meta.titleUpdatedAt).toBe(100);

    sm.rename('s1', '第二次改名');
    expect(meta.titleUpdatedAt).toBe(101);
    sessionManagerSeam(sm).flushBatchNow();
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
