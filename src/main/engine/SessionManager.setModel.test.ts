/**
 * setModel 快照与公告对齐（回归锚点）。
 *
 * 背景（2026-10-01 手机端 omp 实测）：适配器空闲挂起/未启动时 setModel 只写
 * meta —— 事件喂的两层快照（SessionManager.runtimeSnaps / 远端
 * RemoteService.runtimeCache）停留在旧模型，且在 buildRuntimeView 里优先级
 * 高于 meta（cache > snap > meta），手机端切模型「点了没反应」，回首页再进
 * 要靠 warmUp 重启引擎才恢复。修复 = 成功路径补 noteRuntimeSnap（current 换
 * 新、available 保留）+ forward(session.meta patch)，与 setEffort 同形。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

import type { EngineEventEnvelope, EngineId, SessionMeta } from '@shared/types';
import { SessionManager } from './SessionManager';

/** 测试探针：注入会话的最小 Live 形状（真实 LiveSession 字段更多，用不到）。 */
interface Live {
  meta: SessionMeta;
  adapter: unknown;
  adapterLastUsedAt: number;
  bgAlive: number;
  bgPending: number;
}

/** 测试探针：runtimeSnaps 的消费切片。 */
type Snap = { models?: { current: string; available: string[] } };

/** 测试探针：私有字段的受控访问面（一次性命名 cast，不做内联成员访问）。 */
interface SmPriv {
  sessions: Map<string, Live>;
  runtimeSnaps: Map<string, Snap>;
  flushBatchNow(): void;
  persistMetasTimer: NodeJS.Timeout | null;
  persistUsageCacheTimer: NodeJS.Timeout | null;
  warmupUsageRowCacheTimer: NodeJS.Timeout | null;
  metaWriteChain: Promise<void>;
  persistUsageCacheChain: Promise<void>;
}

/** 测试探针：读私有字段的唯一入口。 */
function privOf(sm: SessionManager): SmPriv {
  return sm as unknown as SmPriv;
}

const dirs: string[] = [];
const managers: SessionManager[] = [];

/** 停掉防抖写尾巴并排空在途写链（防用例间经真实 FS 串味 / rmSync 后 ENOENT）。 */
async function quiesce(sm: SessionManager): Promise<void> {
  const priv = privOf(sm);
  for (const key of ['persistMetasTimer', 'persistUsageCacheTimer', 'warmupUsageRowCacheTimer'] as const) {
    if (priv[key]) {
      clearTimeout(priv[key]!);
      priv[key] = null;
    }
  }
  await priv.metaWriteChain.catch(() => undefined);
  await priv.persistUsageCacheChain.catch(() => undefined);
}

afterEach(async () => {
  await Promise.all(managers.splice(0).map(quiesce));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-setmodel-'));
  dirs.push(state.dir);
});

function makeSM(): SessionManager {
  const settings = {
    cnyRate: 7.2,
    workspaceAutoTrust: true,
    workspaces: [] as unknown[],
    engineDefaults: {},
    browserUse: { enabled: false },
    computerUse: undefined,
    vision: { enabled: false, targets: [] },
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

function metaOf(id: string, engine: EngineId, partial: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    engine,
    title: id,
    cwd: 'D:/repo',
    chatMode: 'work',
    modelId: 'p/gemini',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...partial,
  } as SessionMeta;
}

function injectSession(sm: SessionManager, meta: SessionMeta): Live {
  const live: Live = { meta, adapter: undefined, adapterLastUsedAt: 0, bgAlive: 0, bgPending: 0 };
  privOf(sm).sessions.set(meta.id, live);
  return live;
}

describe('setModel 快照与公告对齐（适配器不在场）', () => {
  it('成功：runtimeSnaps 换新模型保留 available，并广播 session.meta 补丁', async () => {
    const sm = makeSM();
    const live = injectSession(sm, metaOf('s1', 'omp-rpc'));
    // 引擎上次活着时喂入的旧快照（手机端 runtime 投影的数据源之一）
    privOf(sm).runtimeSnaps.set('s1', { models: { current: 'p/gemini', available: ['p/gemini', 'p/glm'] } });
    const events: EngineEventEnvelope[] = [];
    sm.setEngineEventTap((batch) => events.push(...batch));
    await sm.setModel('s1', 'p/glm');
    expect(live.meta.modelId).toBe('p/glm');
    expect(privOf(sm).runtimeSnaps.get('s1')?.models).toEqual({ current: 'p/glm', available: ['p/gemini', 'p/glm'] });
    privOf(sm).flushBatchNow(); // 立即冲刷 16ms 合批窗口
    expect(
      events.some(
        (env) => env.sessionId === 's1' && env.event.type === 'session.meta' && env.event.patch.modelId === 'p/glm',
      ),
    ).toBe(true);
  });

  it('失败：meta 回滚，快照与广播都不动', async () => {
    const sm = makeSM();
    const live = injectSession(sm, metaOf('s2', 'omp-rpc'));
    live.adapter = {
      setModel: async () => {
        throw new Error('boom');
      },
    };
    privOf(sm).runtimeSnaps.set('s2', { models: { current: 'p/gemini', available: ['p/gemini', 'p/glm'] } });
    const events: EngineEventEnvelope[] = [];
    sm.setEngineEventTap((batch) => events.push(...batch));
    await expect(sm.setModel('s2', 'p/glm')).rejects.toThrow('boom');
    expect(live.meta.modelId).toBe('p/gemini');
    expect(privOf(sm).runtimeSnaps.get('s2')?.models?.current).toBe('p/gemini');
    privOf(sm).flushBatchNow();
    expect(events.some((env) => env.event.type === 'session.meta')).toBe(false);
  });

  it('无历史快照：current 落新模型、available 空（与 meta 兜底同形，不虚构列表）', async () => {
    const sm = makeSM();
    injectSession(sm, metaOf('s3', 'omp-rpc'));
    await sm.setModel('s3', 'p/glm');
    expect(privOf(sm).runtimeSnaps.get('s3')?.models).toEqual({ current: 'p/glm', available: [] });
  });
});
