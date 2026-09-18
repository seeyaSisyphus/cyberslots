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

describe('subagent.getApplyStatus — 生效进度快照', () => {
  it('透传 SessionManager 的整表快照（含 pending=0 的引擎）', async () => {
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
    const h = makeHandler(() => [{ engine: 'omp', pending, degraded: false }]);
    expect(((await h.rpc.handle(SUBAGENT_APPLY_RPC, {}, ctx)) as { statuses: SubagentApplyStatus[] }).statuses[0]!.pending).toBe(1);
    pending = 0;
    expect(((await h.rpc.handle(SUBAGENT_APPLY_RPC, {}, ctx)) as { statuses: SubagentApplyStatus[] }).statuses[0]!.pending).toBe(0);
    expect(h.calls()).toBe(2);
  });
});
