/**
 * rpcHandler.slashList 接线测试 —— 手机端斜线命令候选必须带上「额外工作区根」。
 *
 * 为什么单独立这条：`slashService` 的扫描逻辑与 `SessionManager.extraRootsOf`
 * 各有单测，但**接线**（rpcHandler 是否真把 extraRootsOf 的返回值传进
 * listSlashItems 第 5 参）此前零覆盖 —— 这正是「实现正确、接线丢失 → 全绿 →
 * 线上仍坏」的高危回归型（见项目历史 docs-claim-feature-landed-but-wiring-lost）。
 *
 * 现象级回归：漏传 extraRoots 时，多根会话里引擎已从额外根加载的技能在菜单
 * 查不到来源 → 落 kind='builtin' → 手机端显示「引擎」徽标（本 bug 原样复现）。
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
// 只替换 listSlashItems，断言它收到的第 5 参 —— 其余真实实现照跑。
const spy = vi.hoisted(() => ({ listSlashItems: vi.fn() }));
vi.mock('../slash/slashService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../slash/slashService')>();
  return { ...actual, listSlashItems: spy.listSlashItems };
});

import type { SessionMeta } from '@shared/types';
import type { SessionManager } from '../engine/SessionManager';
import { RpcHandler, type RpcCtx } from './rpcHandler';

const ctx: RpcCtx = { connId: 'c1', deviceId: 'd1' };

function meta(partial: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 's1',
    engine: 'claude',
    title: 't',
    cwd: 'D:\\work\\main',
    chatMode: 'work',
    modelId: 'm',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 100,
    updatedAt: 100,
    pinned: false,
    ...partial,
  };
}

function makeHandler(m: SessionMeta, extraRoots: string[]) {
  const extraRootsOf = vi.fn(() => extraRoots);
  const sessions = {
    // requireRemoteSession 走 list().find() + isRemoteVisible（非 archived/sidechat/race）。
    list: () => [m],
    remoteRuntimeSnapshot: () => undefined,
    warmUp: async () => undefined,
    extraRootsOf,
  };
  const settings = { get: () => ({ skillManager: false }) };
  const rpc = new RpcHandler({
    sessions: sessions as unknown as SessionManager,
    settings: settings as never,
  } as never);
  return { rpc, extraRootsOf };
}

/** 走到 private slashList（与既有两个 slash.list 测试同款直呼手法）。 */
async function callSlashList(rpc: RpcHandler, params: Record<string, unknown>) {
  return (rpc as unknown as { slashList(p: Record<string, unknown>): Promise<unknown> }).slashList(params);
}

describe('rpcHandler.slashList 额外根接线', () => {
  it('把 extraRootsOf 的结果作为第 5 参传给 listSlashItems', async () => {
    spy.listSlashItems.mockReset();
    spy.listSlashItems.mockResolvedValue([]);
    const { rpc, extraRootsOf } = makeHandler(meta(), ['D:\\work\\extra']);
    await callSlashList(rpc, { sessionId: 's1' });
    expect(extraRootsOf).toHaveBeenCalledWith('s1');
    // 第 5 参 = 额外根（漏传即本 bug 复现）。
    expect(spy.listSlashItems).toHaveBeenCalledWith(
      'D:\\work\\main',
      'claude',
      [],
      undefined,
      ['D:\\work\\extra'],
    );
  });

  it('无额外根的会话：第 5 参为空数组（行为与修复前一致）', async () => {
    spy.listSlashItems.mockReset();
    spy.listSlashItems.mockResolvedValue([]);
    const { rpc } = makeHandler(meta(), []);
    await callSlashList(rpc, { sessionId: 's1' });
    expect(spy.listSlashItems).toHaveBeenCalledWith('D:\\work\\main', 'claude', [], undefined, []);
  });

  it('投影只回 4 字段（sessionId 不经远程投影外泄）', async () => {
    spy.listSlashItems.mockReset();
    spy.listSlashItems.mockResolvedValue([
      { name: 'x', description: 'd', kind: 'skill', scope: 'project', engine: 'claude', path: '/p' },
    ]);
    const { rpc } = makeHandler(meta(), ['D:\\work\\extra']);
    const out = await callSlashList(rpc, { sessionId: 's1' });
    expect(out).toEqual([{ name: 'x', description: 'd', kind: 'skill', scope: 'project' }]);
  });
});
