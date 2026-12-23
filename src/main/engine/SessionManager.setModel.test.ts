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

  it('返回适配器确认的当次生效时机；无适配器结果时回落引擎默认值', async () => {
    const sm = makeSM();
    const live = injectSession(sm, metaOf('s-effect', 'codex'));
    live.adapter = makeFakeEngineAdapter({ setModel: async () => 'hot' });

    await expect(sm.setModel('s-effect', 'p/glm')).resolves.toBe('hot');

    const fallback = injectSession(sm, metaOf('s-fallback', 'codex'));
    fallback.adapter = makeFakeEngineAdapter();
    await expect(sm.setModel('s-fallback', 'p/glm')).resolves.toBe('next-turn');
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

  it('启动竞态：warmUp 因旧模型失败时，在途 setModel 立即接管新模型并重跑成功不回滚', async () => {
    const sm = makeSM();
    const live = injectSession(sm, metaOf('s4', 'antigravity', { modelId: 'gemini-pro-orchestrator', cwd: '' }));
    let markFirstStart!: () => void;
    const firstStartEntered = new Promise<void>((r) => { markFirstStart = r; });
    let releaseFirstStart!: () => void;
    const firstStartGate = new Promise<void>((r) => { releaseFirstStart = r; });
    const startedModels: string[] = [];

    sessionManagerSeam(sm).setBuildAdapter(async (meta) => {
      startedModels.push(meta.modelId);
      return makeFakeEngineAdapter({
        start: async () => {
          if (meta.modelId === 'gemini-pro-orchestrator') {
            markFirstStart();
            await firstStartGate;
            throw Object.assign(new Error('Unknown model ID: gemini-pro-orchestrator'), {
              code: 'antigravity-model-unavailable',
            });
          }
          return { engineSessionId: 'conv-new' };
        },
        setModel: async () => undefined,
      });
    });

    const warmUpPromise = sm.warmUp('s4');
    await firstStartEntered;

    const setModelPromise = sm.setModel('s4', 'gemini-4-hydrogen');
    releaseFirstStart();

    await Promise.all([warmUpPromise, setModelPromise]);
    expect(startedModels).toEqual(['gemini-pro-orchestrator', 'gemini-4-hydrogen']);
    expect(live.meta.modelId).toBe('gemini-4-hydrogen');
    expect(live.adapter).toBeDefined();
    expect(live.desiredModel).toBeUndefined();
    expect(sessionManagerSeam(sm).runtimeSnaps.get('s4')?.models?.current).toBe('gemini-4-hydrogen');
  });

  it('启动竞态：旧启动失败后 !s.adapter 且新模型未参与该启动，setModel 隔离旧错并离线切新模型不回滚', async () => {
    const sm = makeSM();
    const live = injectSession(sm, metaOf('s5', 'antigravity', { modelId: 'gemini-pro-orchestrator', cwd: '' }));
    live.modelFailureCount = new Map([['gemini-4-hydrogen', 3]]);
    let rejectStarting!: (err: Error) => void;
    live.starting = new Promise<void>((_res, rej) => { rejectStarting = rej; });
    const events: EngineEventEnvelope[] = [];
    const unsub = sm.domainEvents.onEnvelopeBatch((batch) => events.push(...batch));

    const p = sm.setModel('s5', 'gemini-4-hydrogen');
    rejectStarting(new Error('Antigravity ACP connection closed'));
    await p;

    expect(live.meta.modelId).toBe('gemini-4-hydrogen');
    expect(live.modelFailureCount?.has('gemini-4-hydrogen')).toBe(false);
    expect(sessionManagerSeam(sm).runtimeSnaps.get('s5')?.models?.current).toBe('gemini-4-hydrogen');
    sessionManagerSeam(sm).flushBatchNow();
    unsub();
    expect(
      events.some((e) => e.sessionId === 's5' && e.event.type === 'session.meta' && e.event.patch.modelId === 'gemini-4-hydrogen'),
    ).toBe(true);
  });

  it('P1-6 串行与回落：m1→m2(adapter 成功但已被 m3 超越)→m3(失败) 回落 m2，list() 返回 m2 并补发 session.meta', async () => {
    const sm = makeSM();
    const live = injectSession(sm, metaOf('s6', 'codex', { modelId: 'm1', status: 'running' }));
    const calls: string[] = [];
    let resolveM2!: () => void;
    let rejectM3!: (err: Error) => void;
    let markM2Entered!: () => void;
    const m2Entered = new Promise<void>((r) => { markM2Entered = r; });

    live.adapter = makeFakeEngineAdapter({
      setModel: vi.fn(async (modelId: string) => {
        calls.push(modelId);
        if (modelId === 'm2') {
          markM2Entered();
          await new Promise<void>((r) => { resolveM2 = r; });
        } else if (modelId === 'm3') {
          await new Promise<void>((_r, rej) => { rejectM3 = rej; });
        }
      }),
    });
    sessionManagerSeam(sm).runtimeSnaps.set('s6', { models: { current: 'm1', available: ['m1', 'm2', 'm3'] } });
    const events: EngineEventEnvelope[] = [];
    const unsub = sm.domainEvents.onEnvelopeBatch((batch) => events.push(...batch));

    const p2 = sm.setModel('s6', 'm2');
    await m2Entered;
    const p3 = sm.setModel('s6', 'm3');
    // m3 必须排队等待 m2 完成后才调用 adapter.setModel
    expect(calls).toEqual(['m2']);

    resolveM2();
    await p2;
    await vi.waitFor(() => expect(calls).toEqual(['m2', 'm3']));

    // m2 落盘但暂缓广播防 UI 闪烁；待 m3 失败后回落 m2 并补发 session.meta
    sessionManagerSeam(sm).flushBatchNow();
    expect(events.some((e) => e.event.type === 'session.meta')).toBe(false);

    rejectM3(new Error('m3 rejected'));
    await expect(p3).rejects.toThrow('m3 rejected');

    expect(live.meta.modelId).toBe('m2');
    expect(sm.list().find((m) => m.id === 's6')?.modelId).toBe('m2');
    expect(sessionManagerSeam(sm).runtimeSnaps.get('s6')?.models?.current).toBe('m2');
    sessionManagerSeam(sm).flushBatchNow();
    unsub();
    expect(
      events.some((e) => e.sessionId === 's6' && e.event.type === 'session.meta' && e.event.patch.modelId === 'm2'),
    ).toBe(true);
  });

  it('P1-6 串行与中间跳过：m1→m2(在途)→m3(排队被 m4 超越跳过)→m4(失败) 最终回落 m2 且不触发 m3', async () => {
    const sm = makeSM();
    const live = injectSession(sm, metaOf('s7', 'codex', { modelId: 'm1', status: 'running' }));
    const calls: string[] = [];
    let resolveM2!: () => void;
    let rejectM4!: (err: Error) => void;
    let markM2Entered!: () => void;
    const m2Entered = new Promise<void>((r) => { markM2Entered = r; });

    live.adapter = makeFakeEngineAdapter({
      setModel: vi.fn(async (modelId: string) => {
        calls.push(modelId);
        if (modelId === 'm2') {
          markM2Entered();
          await new Promise<void>((r) => { resolveM2 = r; });
        } else if (modelId === 'm4') {
          await new Promise<void>((_r, rej) => { rejectM4 = rej; });
        }
      }),
    });

    const p2 = sm.setModel('s7', 'm2');
    await m2Entered;
    const p3 = sm.setModel('s7', 'm3');
    const p4 = sm.setModel('s7', 'm4');

    resolveM2();
    await Promise.all([p2, p3]);
    await vi.waitFor(() => expect(calls).toEqual(['m2', 'm4']));

    rejectM4(new Error('m4 failed'));
    await expect(p4).rejects.toThrow('m4 failed');
    expect(live.meta.modelId).toBe('m2');
    expect(sm.list().find((m) => m.id === 's7')?.modelId).toBe('m2');
  });

  it('P1-1: setModel 等待 adapter 期间会话被 delete 后，不得回写 meta、重建 runtimeSnaps 或广播 session.meta', async () => {
    const sm = makeSM();
    const live = injectSession(sm, metaOf('s8', 'codex', { modelId: 'm1', status: 'running' }));
    let resolveM2!: () => void;
    let markM2Entered!: () => void;
    const m2Entered = new Promise<void>((r) => { markM2Entered = r; });

    live.adapter = makeFakeEngineAdapter({
      setModel: vi.fn(async (modelId: string) => {
        if (modelId === 'm2') {
          markM2Entered();
          await new Promise<void>((r) => { resolveM2 = r; });
        }
      }),
    });

    const events: EngineEventEnvelope[] = [];
    const unsub = sm.domainEvents.onEnvelopeBatch((batch) => events.push(...batch));

    const p2 = sm.setModel('s8', 'm2');
    await m2Entered;
    const p3 = sm.setModel('s8', 'm3');

    // 在 adapter await 期间删掉会话
    await sm.delete('s8');
    sessionManagerSeam(sm).runtimeSnaps.delete('s8');

    resolveM2();
    await Promise.all([p2, p3]);
    sessionManagerSeam(sm).flushBatchNow();
    unsub();

    expect(live.meta.modelId).toBe('m1');
    expect(sm.list().some((m) => m.id === 's8')).toBe(false);
    expect(sessionManagerSeam(sm).runtimeSnaps.get('s8')).toBeUndefined();
    expect(events.some((e) => e.sessionId === 's8' && e.event.type === 'session.meta')).toBe(false);
  });
});
