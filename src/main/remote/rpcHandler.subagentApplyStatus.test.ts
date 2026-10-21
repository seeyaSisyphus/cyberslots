/**
 * subagent.getApplyStatus — 手机端子代理配置「生效进度」快照 RPC。
 *
 * 手机端不能只靠 subagent.applyStatus 实时事件：事件只在在线窗口内送达，断线、
 * 锁屏、切后台期间 pending→0 或新排队都收不到 —— 没有这个全量快照，设置页会
 * 一直挂着永不收敛的「N 个对话执行结束后自动生效」。
 *
 * 本测试锁两件事：返回的是**整表**（含 pending=0 的引擎，消费方能据此清除旧
 * 状态），以及它就是 SessionManager 快照的透传（不在 RPC 层另算一套）。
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

import type { AppSettings, SubagentApplyStatus } from '@shared/types';
import { SUBAGENT_APPLY_RPC } from '@shared/subagentApply';
import type { SettingsStore } from '../config/settings';
import type { SessionManager } from '../engine/SessionManager';
import { RpcHandler, type RpcCtx } from './rpcHandler';
import type { RemoteService } from './remoteService';

const ctx: RpcCtx = { connId: 'c1', deviceId: 'd1' };

/** snapshot 用取值函数而非快照数组：可变的账才验得出「每次现算」。 */
function makeHandler(snapshot: () => SubagentApplyStatus[]): { rpc: RpcHandler; calls: () => number } {
  let calls = 0;
  const sessions = {
    list: () => [],
    subagentApplyStatusSnapshot: () => {
      calls++;
      return snapshot();
    },
  };
  const rpc = new RpcHandler({
    settings: {
      get: () => ({ language: 'zh', remote: { enabled: false } }) as unknown as AppSettings,
      set: (p: Partial<AppSettings>) => p as AppSettings,
    } as unknown as SettingsStore,
    sessions: sessions as unknown as SessionManager,
    notifications: {} as never,
    cron: {} as never,
    registry: {} as never,
    tracker: {} as never,
    service: { push: vi.fn() } as unknown as RemoteService,
    webPush: {} as never,
    onSettingsChanged: vi.fn(),
  });
  return { rpc, calls: () => calls };
}

describe('subagent.getApplyStatus — 生效进度快照', () => {  it('透传 SessionManager 的整表快照（含 pending=0 的引擎）', async () => {
    const snapshot: SubagentApplyStatus[] = [
      { engine: 'claude', pending: 0, degraded: false },
      { engine: 'codex', pending: 2, degraded: false },
      { engine: 'kimi', pending: 0, degraded: true },
    ];
    const h = makeHandler(() => snapshot);
    const res = (await h.rpc.handle(SUBAGENT_APPLY_RPC, {}, ctx)) as { statuses: SubagentApplyStatus[] };
    // pending=0 的引擎必须在场：手机端整表替换，缺了它们就清不掉断线期的旧状态。
    expect(res.statuses).toEqual(snapshot);
    expect(res.statuses.filter((s) => s.pending === 0).map((s) => s.engine)).toEqual(['claude', 'kimi']);
    expect(h.calls()).toBe(1);
  });

  it('每次调用都现算（不是首帧缓存）：账变一次拉到的就是新值', async () => {
    let pending = 1;
    const h = makeHandler(() => [{ engine: 'omp-rpc', pending, degraded: false }]);
    expect(((await h.rpc.handle(SUBAGENT_APPLY_RPC, {}, ctx)) as { statuses: SubagentApplyStatus[] }).statuses[0]!.pending).toBe(1);
    pending = 0;
    expect(((await h.rpc.handle(SUBAGENT_APPLY_RPC, {}, ctx)) as { statuses: SubagentApplyStatus[] }).statuses[0]!.pending).toBe(0);
    expect(h.calls()).toBe(2);
  });
});

describe('session.setSubagentModel — 响应附带生效进度', () => {
  /** 手机端把「操作成功」细分成「已生效 / N 个对话结束后生效」全靠这个字段；
   *  它是改完之后的**服务端真值**（挂起/排队在 setSubagentModel 内同步落定），
   *  不是手机端等事件推测出来的。 */
  function makeSetModelHarness(opts: {
    pending: () => number;
    sessionPending?: () => boolean;
    meta?: Record<string, unknown>;
  }): { rpc: RpcHandler; order: string[] } {
    const meta = opts.meta ?? { id: 's1', engine: 'codex' };
    const order: string[] = [];
    const sessions = {
      list: () => [meta],
      isUndoing: () => false,
      setSubagentModel: vi.fn(async () => {
        order.push('set');
      }),
      subagentApplyStatusSnapshot: () => {
        order.push('snap');
        return [{ engine: 'codex', pending: opts.pending(), degraded: false }];
      },
      subagentApplyPendingFor: opts.sessionPending ?? (() => opts.pending() > 0),
    };
    const rpc = new RpcHandler({
      settings: {
        get: () => ({ language: 'zh', remote: { enabled: false } }) as unknown as AppSettings,
        set: (p: Partial<AppSettings>) => p as AppSettings,
      } as unknown as SettingsStore,
      sessions: sessions as unknown as SessionManager,
      notifications: {} as never,
      cron: {} as never,
      registry: {} as never,
      tracker: {} as never,
      service: { push: vi.fn(), pushRuntimeFor: vi.fn() } as unknown as RemoteService,
      webPush: {} as never,
      onSettingsChanged: vi.fn(),
    });
    return { rpc, order };
  }

  it('忙 → sessionPending=true 且带引擎级计数；空闲 → sessionPending=false（已生效）', async () => {
    let pending = 1;
    const h = makeSetModelHarness({ pending: () => pending });
    const busy = (await h.rpc.handle('session.setSubagentModel', { sessionId: 's1', slug: 'explorer', model: 'gpt-5' }, ctx)) as {
      applyStatus?: SubagentApplyStatus;
      sessionPending?: boolean;
    };
    expect(busy.applyStatus).toEqual({ engine: 'codex', pending: 1, degraded: false });
    expect(busy.sessionPending).toBe(true);
    // 快照必须在改动落定之后取：挪到 await 之前就是旧账（审出回归点，锁顺序）。
    expect(h.order).toEqual(['set', 'snap']);

    pending = 0;
    const idle = (await h.rpc.handle('session.setSubagentModel', { sessionId: 's1', slug: 'explorer', model: 'gpt-5-mini' }, ctx)) as {
      applyStatus?: SubagentApplyStatus;
      sessionPending?: boolean;
    };
    expect(idle.applyStatus?.pending).toBe(0);
    expect(idle.sessionPending).toBe(false);
  });

  it('别会话的排队不影响「本会话已生效」的真值（A 空闲落地、B 仍排队）', async () => {
    // 全局角色表变更把 B 顶成 pending=1；此刻对空闲的 A 做会话级覆盖，A 立即挂起
    // 落地 —— sessionPending 必须是 false，否则手机端会把「A 已生效」谎报成等待。
    const h = makeSetModelHarness({ pending: () => 1, sessionPending: () => false });
    const res = (await h.rpc.handle('session.setSubagentModel', { sessionId: 's1', slug: 'explorer', model: 'gpt-5' }, ctx)) as {
      applyStatus?: SubagentApplyStatus;
      sessionPending?: boolean;
    };
    expect(res.sessionPending).toBe(false);
    expect(res.applyStatus?.pending).toBe(1); // 引擎级计数如实保留（设置页状态行用）
  });

  it('sidechat 分支（spawn 级引擎）不附生效字段：它恒不挂起，报「已生效」是谎报', async () => {
    const h = makeSetModelHarness({ pending: () => 0, meta: { id: 'sc1', engine: 'codex', sidechat: true } });
    const res = (await h.rpc.handle('session.setSubagentModel', { sessionId: 'sc1', slug: 'explorer', model: 'gpt-5' }, ctx)) as Record<string, unknown>;
    expect(res.applyStatus).toBeUndefined();
    expect(res.sessionPending).toBeUndefined();
  });

  it('引擎级作用域（opencode/kimi）依旧拒绝：会话级入口不管全局配置', async () => {
    const h = makeSetModelHarness({ pending: () => 0 });
    (h.rpc as unknown as { deps: { sessions: { list: () => unknown[] } } }).deps.sessions.list = () => [{ id: 's2', engine: 'opencode' }];
    await expect(
      h.rpc.handle('session.setSubagentModel', { sessionId: 's2', slug: 'explore', model: 'gpt-5' }, ctx),
    ).rejects.toThrow(/engine-wide|invalid_params/);
  });
});
