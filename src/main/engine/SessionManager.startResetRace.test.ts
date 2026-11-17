/**
 * 在途 spawn 撞会话复位（close）回归锚点 —— 2026-10-09 对抗审核实证的判据空洞。
 *
 * `close()` 靠「先摘 s.adapter 引用 → 在途 startRuntime 收尾比对引用不等即自毁」
 * 防复活；但 close 落在 **adapter 尚未赋值**（buildAdapter 在途）或**调用方已先清
 * 空引用**（rehome 热重启）的窗口内时，摘引用是 no-op，随后引用被赋回去并回写
 * engineSessionId/status → 已复位会话被复活 + 引擎进程孤儿化（状态还可能卡在
 * starting：close 写的 closed 被 spawn 的 starting 覆盖后没人再收尾）。
 *
 * 修法：会话世代号 `LiveSession.runtimeGen`（唯一推进点 `close()`）——spawn 开工
 * 取号，赋值/回写前逐处比对，变了就地 dispose 自毁。本文件锁五序：
 *  1. close 落在 buildAdapter 在途 → 不赋值、不 spawn、不写回（status 保持 closed）；
 *  2. close 落在 adapter.start() 在途 → 既有引用判据仍成立（防倒退）；
 *  3. close 落在 buildAdapter 在途 + buildAdapter 抛错 → 静默收尾（不写 error）；
 *  4. close 落在收尾降级补种的 await 内 → 状态不被写成 idle；
 *  5. rehome 热重启的 dispose 窗口内 close → 不再重启（不调 startRuntime）。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

import type { SessionMeta, UnifiedMessage } from '@shared/types';
import type { FacetedEngineAdapter } from './EngineAdapter';
import { SessionManager } from './SessionManager';
import {
  createTestLiveSession,
  createTestSessionManager,
  makeFakeEngineAdapter,
  makeTestSessionMeta,
  sessionManagerSeam,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';

const dirs: string[] = [];
/** 本套件建过的全部管理器 —— afterEach 负责停掉它们的防抖写（见 quiesce）。 */
const managers: SessionManager[] = [];

/** 停掉管理器里会**异步落到 userData** 的尾巴（persistMetas 等 200ms 防抖）：
 *  定时器若在用例结束、rmSync 之后触发，会把会话表写进下一个用例的 state.dir。 */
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
  state.dir = mkdtempSync(join(tmpdir(), 'sm-reset-race-'));
  dirs.push(state.dir);
});

function makeSM(): SessionManager {
  const { sm } = createTestSessionManager(state.dir);
  managers.push(sm);
  return sm;
}

/** 会话注入（chatMode:'chat' + cwd:'' → 自管 scratch 目录，跳过信任门）。
 *  刻意不预置 runtimeGen：走 `?? 0` 缺省路径（与既有夹具对象同形）。 */
function liveFor(sm: SessionManager, id: string, partial: Partial<SessionMeta> = {}) {
  const live = createTestLiveSession(
    makeTestSessionMeta(id, 'omp', { cwd: '', modelId: 'base-model', ...partial }),
    { adapterLastUsedAt: 0 },
  );
  sessionManagerSeam(sm).sessions.set(id, live);
  return live;
}

/** 历史直接写进 messageStore（「本地有历史」是降级补种的命中条件之一）。 */
function seedMessages(sm: SessionManager, id: string, messages: UnifiedMessage[]): void {
  for (const m of messages) sessionManagerSeam(sm).messageStore.append(id, m);
}

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFake(): { adapter: FacetedEngineAdapter; start: Mock; dispose: Mock } {
  const start = vi.fn(async () => ({ engineSessionId: 'eng-x' }));
  const dispose = vi.fn(async () => undefined);
  return { adapter: makeFakeEngineAdapter({ start, dispose }), start, dispose };
}

describe('在途 spawn 撞会话复位（close）—— 世代号闸口', () => {
  it('★ close 落在 buildAdapter 在途 → 在途 spawn 自毁：不赋值、不 spawn、不回写', async () => {
    const sm = makeSM();
    const build = deferred<FacetedEngineAdapter>();
    const buildSpy = vi.fn(() => build.promise);
    sessionManagerSeam(sm).setBuildAdapter(buildSpy);
    const live = liveFor(sm, 'r1');
    const p = sessionManagerSeam(sm).startRuntime(live);
    await vi.waitFor(() => expect(buildSpy).toHaveBeenCalled());
    // 此刻 adapter 尚未赋值：close 的摘引用对在途 spawn 是 no-op（这正是空洞所在）。
    await sm.close('r1');
    const fake = makeFake();
    fake.start.mockResolvedValue({ engineSessionId: 'stale-thread' });
    build.resolve(fake.adapter);
    await expect(p).resolves.toBeUndefined();
    expect(fake.start).not.toHaveBeenCalled(); // 不 spawn 引擎进程
    expect(fake.dispose).toHaveBeenCalled(); // 产物就地销毁
    expect(live.adapter).toBeUndefined(); // 引用未留下（否则会话带着死 adapter 常驻）
    expect(live.meta.engineSessionId).toBeUndefined(); // 未写回（不复活）
    expect(live.meta.status).toBe('closed'); // 不卡 starting、不被写成 idle
  });

  it('close 落在 adapter.start() 在途 → 既有引用判据仍成立（防倒退）', async () => {
    const sm = makeSM();
    const fake = makeFake();
    const startD = deferred<{ engineSessionId: string }>();
    fake.start.mockImplementation(() => startD.promise);
    sessionManagerSeam(sm).setBuildAdapter(vi.fn(async () => fake.adapter));
    const live = liveFor(sm, 'r2');
    const p = sessionManagerSeam(sm).startRuntime(live);
    await vi.waitFor(() => expect(fake.start).toHaveBeenCalled());
    // 此刻引用已赋值 → close 摘引用并 dispose 在途 adapter。
    await sm.close('r2');
    startD.resolve({ engineSessionId: 'late-thread' });
    await expect(p).resolves.toBeUndefined();
    expect(fake.dispose).toHaveBeenCalled();
    expect(live.adapter).toBeUndefined();
    expect(live.meta.engineSessionId).toBeUndefined();
    expect(live.meta.status).toBe('closed');
  });

  it('close 落在 buildAdapter 在途 + buildAdapter 抛错 → 静默收尾（不写 error）', async () => {
    const sm = makeSM();
    const build = deferred<FacetedEngineAdapter>();
    const buildSpy = vi.fn(() => build.promise);
    sessionManagerSeam(sm).setBuildAdapter(buildSpy);
    const live = liveFor(sm, 'r3');
    const p = sessionManagerSeam(sm).startRuntime(live);
    await vi.waitFor(() => expect(buildSpy).toHaveBeenCalled());
    await sm.close('r3');
    build.reject(new Error('spawn 失败'));
    await expect(p).resolves.toBeUndefined(); // 失败被静默丢弃（不 reject、不冒红错）
    expect(live.meta.status).toBe('closed'); // 不是 'error'
    expect(live.adapter).toBeUndefined();
  });

  it('★ close 落在收尾降级补种的 await 内 → 状态不被写成 idle', async () => {
    const sm = makeSM();
    const fake = makeFake();
    fake.start.mockResolvedValue({ engineSessionId: 'fresh-thread' });
    sessionManagerSeam(sm).setBuildAdapter(vi.fn(async () => fake.adapter));
    const seed = deferred<{ wrote: boolean; budget: number }>();
    const seedSpy = vi.fn(() => seed.promise);
    Reflect.set(sm, 'seedHistoryFor', seedSpy);
    // wasResume（旧 id）+ 新 id 不同 + 本地有历史 + 无待注入种子 → 命中补种分支。
    const live = liveFor(sm, 'r4', { engineSessionId: 'old-thread' });
    seedMessages(sm, 'r4', [
      { kind: 'user', id: 'u1', turnId: 1, text: '提问', createdAt: 1 } as UnifiedMessage,
      { kind: 'text', id: 'a1', turnId: 1, text: '回答', streaming: false, createdAt: 2 } as UnifiedMessage,
    ]);
    const p = sessionManagerSeam(sm).startRuntime(live);
    await vi.waitFor(() => expect(seedSpy).toHaveBeenCalled());
    await sm.close('r4'); // 复位落在补种 await 内
    seed.resolve({ wrote: false, budget: 0 });
    await expect(p).resolves.toBeUndefined();
    expect(live.meta.status).toBe('closed'); // 不是 'idle'
  });

  it('★ rehome 热重启的 dispose 窗口内 close → 不再重启（不调 startRuntime）', async () => {
    const sm = makeSM();
    const buildSpy = vi.fn(async () => makeFake().adapter);
    sessionManagerSeam(sm).setBuildAdapter(buildSpy);
    const live = liveFor(sm, 'r5');
    const oldFake = makeFake();
    const disposeD = deferred<void>();
    oldFake.dispose.mockImplementation(() => disposeD.promise);
    // 模拟调用方：s.adapter 已先清空，旧 adapter 作为参数传入（close 的摘引用对它 no-op）。
    const p = sessionManagerSeam(sm).rehomeRuntime(live, oldFake.adapter);
    await vi.waitFor(() => expect(oldFake.dispose).toHaveBeenCalled());
    await sm.close('r5'); // 复位落在 dispose 窗口
    disposeD.resolve();
    await expect(p).resolves.toBeUndefined();
    expect(buildSpy).not.toHaveBeenCalled(); // 不再重启
    expect(live.meta.status).toBe('closed');
    expect(live.adapter).toBeUndefined();
  });
});
