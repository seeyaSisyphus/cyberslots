/**
 * cron 交接策略（CronTask.handover）的远程落库白名单与列表投影。
 *
 * 契约：手机端 cron.save 走**白名单重建**任务对象 —— handover 必须显式放行，
 * 否则手机端配置的策略会被静默丢掉；形状非法一律忽略为 undefined（= 缺省
 * auto 档）而不是抛错，且**不能因此丢掉整个任务**。cron.list / cron.save 回传
 * 的投影必须带出 handover，手机端编辑时才能回填已选策略。
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => 'C:/tmp/cyberslots-test', on: () => undefined, whenReady: () => Promise.resolve() },
  BrowserWindow: class {},
  powerMonitor: { on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../config/engineConfigs', () => ({
  readEngineConfigs: async () => ({
    kimi: { exists: true, providers: [] },
    codex: { exists: true, catalogModels: [] },
    opencode: { installed: true },
    omp: { installed: true },
    // ⚠ 夹具必须带 omp-rpc 段：`availabilityFromSnap` / `probeEngineUsable` 逐引擎读快照
    'omp-rpc': { installed: true },
    antigravity: { installed: true },
    claude: { installed: true },
    dsh: { installed: false },
  }),
}));
vi.mock('../engine/omp/resolveOmp', () => ({ fetchOmpCatalogCached: async () => null }));

import type { AppSettings, CronTask, SessionMeta } from '@shared/types';
import { RpcHandler, type RpcCtx } from './rpcHandler';

const ctx: RpcCtx = { connId: 'c1', deviceId: 'd1' };

function metaOf(id: string): SessionMeta {
  return {
    id,
    engine: 'codex',
    title: id,
    cwd: 'D:/repo',
    chatMode: 'chat',
    modelId: 'gpt-x',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
  } as SessionMeta;
}

/** 内存版 CronService 替身：只保留 save/list（落库边界就是这里）。 */
function makeRpc() {
  const metas = [metaOf('s1')];
  const stored = new Map<string, CronTask>();
  const cron = {
    save: vi.fn((t: CronTask) => {
      stored.set(t.id, t);
    }),
    list: vi.fn(() => [...stored.values()]),
    listRuns: vi.fn(() => []),
  };
  const rpc = new RpcHandler({
    settings: {
      get: () => ({ language: 'zh', engineOrder: ['kimi', 'codex'], remote: { enabled: false } }) as unknown as AppSettings,
    } as never,
    sessions: { list: vi.fn(() => metas) } as never,
    notifications: {} as never,
    cron: cron as never,
    registry: {} as never,
    tracker: {} as never,
    service: { push: vi.fn(), invalidateRuntime: vi.fn(), pushRuntimeFor: vi.fn() } as never,
    webPush: {} as never,
    onSettingsChanged: vi.fn(),
  } as never);
  return { rpc, cron, stored };
}

/** cron.save 的最小合法任务载荷。 */
function saveArgs(handover: unknown): Record<string, unknown> {
  return {
    task: {
      id: 't1',
      name: '日报',
      cron: '0 9 * * *',
      prompt: '整理今天',
      engine: 'codex',
      cwd: 'D:/repo',
      sessionId: 's1',
      handover,
    },
  };
}

describe('cron.save 的 handover 落库白名单', () => {
  it("两档合法值原样落库并可经 cron.list 读回：'auto' / 'full-or-fail'", async () => {
    for (const h of ['auto', 'full-or-fail'] as const) {
      const { rpc, cron } = makeRpc();
      const list = (await rpc.handle('cron.save', saveArgs(h), ctx)) as { handover?: unknown }[];
      expect(cron.save).toHaveBeenCalledTimes(1);
      expect((cron.save.mock.calls[0]![0] as CronTask).handover).toEqual(h);
      // 回传投影（cron.save 返回值 = cron.list 结果）必须带出 handover
      expect(list[0]!.handover).toEqual(h);
    }
  });

  it('★ 已下线的 { recent: N } 旧档 → 归一为 auto（N 取什么都一样，不落库、不抛错）', async () => {
    // 2026-09-27 用户口径：只带最近 N 轮会整轮丢弃正文，与「最大可能保留信息」冲突 →
    // 该档连同它的取整/夹取（1..200）一并删除。磁盘旧数据与旧客户端一律按 **auto** 处理：
    // 装得下走全量、装不下走「正文全留」，信息量都严格优于旧的「只带最近 N 轮」。
    // 故此处不再有「N 决定档位行为」这回事，取值域全打一遍证明它与 N 无关。
    for (const n of [0, -5, 2.9, 1e9, 6]) {
      const { rpc, cron } = makeRpc();
      const list = (await rpc.handle('cron.save', saveArgs({ recent: n }), ctx)) as { handover?: unknown }[];
      expect(cron.save).toHaveBeenCalledTimes(1);
      expect((cron.save.mock.calls[0]![0] as CronTask).handover).toBeUndefined();
      expect(list[0]!.handover).toBeUndefined();
    }
  });

  it('非法形状忽略为 undefined：不抛错、不丢任务、任务其余字段照常落库', async () => {
    const bad = ['bogus', { recent: 'x' }, { recent: '6' }, { recent: NaN }, { recent: Infinity }, 5, [], null, undefined, {}];
    for (const h of bad) {
      const { rpc, cron } = makeRpc();
      const list = (await rpc.handle('cron.save', saveArgs(h), ctx)) as { id: string; name: string; handover?: unknown }[];
      expect(cron.save).toHaveBeenCalledTimes(1);
      const saved = cron.save.mock.calls[0]![0] as CronTask;
      expect(saved.handover).toBeUndefined();
      // 任务本身必须保住（不能因脏 handover 整条丢弃）
      expect(saved.id).toBe('t1');
      expect(saved.name).toBe('日报');
      expect(list).toHaveLength(1);
      expect(list[0]!.handover).toBeUndefined();
    }
  });

  it('缺省 handover 不写字段（落库为 undefined，由 CronService 按缺省 auto 处理）', async () => {
    const { rpc, cron } = makeRpc();
    await rpc.handle('cron.save', saveArgs(undefined), ctx);
    expect((cron.save.mock.calls[0]![0] as CronTask).handover).toBeUndefined();
  });
});

describe('cron.list 投影带出 handover', () => {
  it('已存任务的 handover 随投影回传（手机端编辑回填）', async () => {
    const { rpc, stored } = makeRpc();
    stored.set('t9', {
      id: 't9',
      name: '构建',
      cron: '0 3 * * *',
      prompt: 'p',
      engine: 'codex',
      cwd: 'D:/repo',
      enabled: true,
      createdAt: 1,
      sessionId: 's1',
      handover: 'full-or-fail',
    } as CronTask);
    const list = (await rpc.handle('cron.list', {}, ctx)) as { id: string; handover?: unknown }[];
    expect(list.find((t) => t.id === 't9')!.handover).toBe('full-or-fail');
  });

  it('未配置 handover 的任务投影为 undefined（不伪造缺省字段）', async () => {
    const { rpc, stored } = makeRpc();
    stored.set('t8', {
      id: 't8',
      name: '构建',
      cron: '0 3 * * *',
      prompt: 'p',
      engine: 'codex',
      cwd: 'D:/repo',
      enabled: true,
      createdAt: 1,
      sessionId: 's1',
    } as CronTask);
    const list = (await rpc.handle('cron.list', {}, ctx)) as { id: string; handover?: unknown }[];
    expect(list.find((t) => t.id === 't8')!.handover).toBeUndefined();
  });
});
