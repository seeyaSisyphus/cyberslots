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
import {
  createTestLiveSession,
  createTestSessionManager,
  makeFakeEngineAdapter,
  makeTestSessionMeta,
  sessionManagerSeam,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';

const dirs: string[] = [];
const managers: SessionManager[] = [];

/** 停掉防抖写尾巴并排空在途写链（防用例间经真实 FS 串味 / rmSync 后 ENOENT）。 */
async function quiesce(sm: SessionManager): Promise<void> {
  const seam = sessionManagerSeam(sm);
  seam.clearPersistTimers();
  await seam.metaWriteChain.catch(() => undefined);
  await seam.persistUsageCacheChain.catch(() => undefined);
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
  const { sm } = createTestSessionManager(state.dir);
  managers.push(sm);
  return sm;
}

function metaOf(id: string, engine: EngineId, partial: Partial<SessionMeta> = {}): SessionMeta {
  return makeTestSessionMeta(id, engine, {
    cwd: 'D:/repo',
    chatMode: 'work',
    modelId: 'p/gemini',
    ...partial,
  });
}

function injectSession(sm: SessionManager, meta: SessionMeta) {
  const live = createTestLiveSession(meta, { adapterLastUsedAt: 0 });
  sessionManagerSeam(sm).sessions.set(meta.id, live);
  return live;
}

describe('setModel 快照与公告对齐（适配器不在场）', () => {
  it('成功：runtimeSnaps 换新模型保留 available，并广播 session.meta 补丁', async () => {
    const sm = makeSM();
    const live = injectSession(sm, metaOf('s1', 'omp'));
    // 引擎上次活着时喂入的旧快照（手机端 runtime 投影的数据源之一）
    sessionManagerSeam(sm).runtimeSnaps.set('s1', { models: { current: 'p/gemini', available: ['p/gemini', 'p/glm'] } });
    const events: EngineEventEnvelope[] = [];
    sm.domainEvents.onEnvelopeBatch((batch) => events.push(...batch));
    await sm.setModel('s1', 'p/glm');
    expect(live.meta.modelId).toBe('p/glm');
    expect(sessionManagerSeam(sm).runtimeSnaps.get('s1')?.models).toEqual({ current: 'p/glm', available: ['p/gemini', 'p/glm'] });
    sessionManagerSeam(sm).flushBatchNow(); // 立即冲刷 16ms 合批窗口
    expect(
      events.some(
        (env) => env.sessionId === 's1' && env.event.type === 'session.meta' && env.event.patch.modelId === 'p/glm',
      ),
    ).toBe(true);
  });

  it('失败：meta 回滚，快照与广播都不动', async () => {
    const sm = makeSM();
    const live = injectSession(sm, metaOf('s2', 'omp'));
    live.adapter = makeFakeEngineAdapter({
      setModel: async () => {
        throw new Error('boom');
      },
    });
    sessionManagerSeam(sm).runtimeSnaps.set('s2', { models: { current: 'p/gemini', available: ['p/gemini', 'p/glm'] } });
    const events: EngineEventEnvelope[] = [];
    sm.domainEvents.onEnvelopeBatch((batch) => events.push(...batch));
    await expect(sm.setModel('s2', 'p/glm')).rejects.toThrow('boom');
    expect(live.meta.modelId).toBe('p/gemini');
    expect(sessionManagerSeam(sm).runtimeSnaps.get('s2')?.models?.current).toBe('p/gemini');
    sessionManagerSeam(sm).flushBatchNow();
    expect(events.some((env) => env.event.type === 'session.meta')).toBe(false);
  });

  it('无历史快照：current 落新模型、available 空（与 meta 兜底同形，不虚构列表）', async () => {
    const sm = makeSM();
    injectSession(sm, metaOf('s3', 'omp'));
    await sm.setModel('s3', 'p/glm');
    expect(sessionManagerSeam(sm).runtimeSnaps.get('s3')?.models).toEqual({ current: 'p/glm', available: [] });
  });
});
