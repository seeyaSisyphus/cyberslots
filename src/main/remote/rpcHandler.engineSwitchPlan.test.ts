/**
 * 远程切引擎交接路由：`session.engineSwitchPlan`（纯测量预检）与
 * `session.forkToEngine` 的 handover 入参消毒。
 *
 * 契约：手机端与桌面同一真源 —— 先 plan 拿 tier，再决定「直接切 / 切后提示 /
 * 让用户选有损档」。远程是信任边界：handover 形状非法一律**忽略为缺省全量档**
 * 而不是抛错（旧版手机端不该因脏字段切不了引擎）。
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
    antigravity: { installed: true },
    claude: { installed: true },
    dsh: { installed: false },
  }),
}));
vi.mock('../engine/omp/resolveOmp', () => ({ fetchOmpCatalogCached: async () => null }));

import type { AppSettings, EngineSwitchPlan, SessionMeta } from '@shared/types';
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

const PLAN: EngineSwitchPlan = {
  tier: 'over',
  seedChars: 900_000,
  estTokens: 900_000,
  window: 200_000,
  turns: 9,
  targetModelId: 'kimi-k2',
  ratio: 4.5,
};

function makeRpc(opts?: { undoing?: boolean; metas?: SessionMeta[] }) {
  const metas = opts?.metas ?? [metaOf('s1')];
  const sessions = {
    list: vi.fn(() => metas),
    isUndoing: vi.fn(() => opts?.undoing === true),
    notifyMetasChanged: vi.fn(),
    planEngineSwitch: vi.fn(async () => ({ ...PLAN })),
    forkToEngine: vi.fn(async (id: string, engine: string) => ({ ...metas[0]!, id, engine } as SessionMeta)),
    invalidateRuntime: vi.fn(),
  };
  const rpc = new RpcHandler({
    settings: {
      get: () =>
        ({
          language: 'zh',
          engineOrder: ['kimi', 'codex'],
          remote: { enabled: false },
        }) as unknown as AppSettings,
    } as never,
    sessions: sessions as never,
    notifications: {} as never,
    cron: {} as never,
    registry: {} as never,
    tracker: {} as never,
    service: { push: vi.fn(), invalidateRuntime: vi.fn(), pushRuntimeFor: vi.fn() } as never,
    webPush: {} as never,
    onSettingsChanged: vi.fn(),
  } as never);
  return { rpc, sessions };
}

const handoverArg = (sessions: { forkToEngine: ReturnType<typeof vi.fn> }): unknown =>
  sessions.forkToEngine.mock.calls[0]?.[2];

describe('session.engineSwitchPlan', () => {
  it('走 SessionManager 同一真源：透传 engineId 并回传 EngineSwitchPlan', async () => {
    const { rpc, sessions } = makeRpc();
    const plan = await rpc.handle('session.engineSwitchPlan', { sessionId: 's1', engineId: 'kimi' }, ctx);
    expect(plan).toMatchObject({ tier: 'over', turns: 9, window: 200_000, targetModelId: 'kimi-k2' });
    expect(sessions.planEngineSwitch).toHaveBeenCalledWith('s1', 'kimi', { modelId: undefined, effort: undefined });
  });

  it('可选 modelId/effort 透传；非字符串/空串按未传处理（信任边界不抛错）', async () => {
    const { rpc, sessions } = makeRpc();
    await rpc.handle('session.engineSwitchPlan', { sessionId: 's1', engineId: 'kimi', modelId: 'kimi-k3', effort: 'high' }, ctx);
    expect(sessions.planEngineSwitch).toHaveBeenLastCalledWith('s1', 'kimi', { modelId: 'kimi-k3', effort: 'high' });
    await rpc.handle('session.engineSwitchPlan', { sessionId: 's1', engineId: 'kimi', modelId: 42, effort: {} }, ctx);
    expect(sessions.planEngineSwitch).toHaveBeenLastCalledWith('s1', 'kimi', { modelId: undefined, effort: undefined });
  });

  it('目标引擎不可用 → -32602 engine_unavailable（与 fork 路由同口径）', async () => {
    const { rpc, sessions } = makeRpc();
    await expect(rpc.handle('session.engineSwitchPlan', { sessionId: 's1', engineId: 'dsh' }, ctx)).rejects.toMatchObject({
      code: -32602,
      message: 'engine_unavailable',
    });
    expect(sessions.planEngineSwitch).not.toHaveBeenCalled();
  });

  it('会话不存在/不可见 → 4004；回退中 → 4009', async () => {
    const a = makeRpc();
    await expect(a.rpc.handle('session.engineSwitchPlan', { sessionId: 'nope', engineId: 'kimi' }, ctx)).rejects.toMatchObject({ code: 4004 });
    const b = makeRpc({ undoing: true });
    await expect(b.rpc.handle('session.engineSwitchPlan', { sessionId: 's1', engineId: 'kimi' }, ctx)).rejects.toMatchObject({ code: 4009 });
  });
});

describe('session.forkToEngine 的 handover 入参消毒', () => {
  it('合法 recent → 原样下传（取整夹到 ≥1）', async () => {
    const { rpc, sessions } = makeRpc();
    await rpc.handle('session.forkToEngine', { sessionId: 's1', engineId: 'kimi', handover: { mode: 'recent', turns: 2.9 } }, ctx);
    expect(handoverArg(sessions)).toEqual({ handover: { mode: 'recent', turns: 2 } });
  });

  it('turns 为 0/负数 → 夹到 1', async () => {
    const a = makeRpc();
    await a.rpc.handle('session.forkToEngine', { sessionId: 's1', engineId: 'kimi', handover: { mode: 'recent', turns: 0 } }, ctx);
    expect(handoverArg(a.sessions)).toEqual({ handover: { mode: 'recent', turns: 1 } });
    const b = makeRpc();
    await b.rpc.handle('session.forkToEngine', { sessionId: 's1', engineId: 'kimi', handover: { mode: 'recent', turns: -5 } }, ctx);
    expect(handoverArg(b.sessions)).toEqual({ handover: { mode: 'recent', turns: 1 } });
  });

  it('显式 full → 下传 full', async () => {
    const { rpc, sessions } = makeRpc();
    await rpc.handle('session.forkToEngine', { sessionId: 's1', engineId: 'kimi', handover: { mode: 'full' } }, ctx);
    expect(handoverArg(sessions)).toEqual({ handover: { mode: 'full' } });
  });

  it('非法形状（未知 mode / turns 非数字 / 字符串 / 缺省）→ 忽略为缺省（不抛错）', async () => {
    for (const bad of [{ mode: 'nope', turns: 3 }, { mode: 'recent' }, { mode: 'recent', turns: 'x' }, 'recent', 'full', 5, [], null, undefined]) {
      const { rpc, sessions } = makeRpc();
      const res = await rpc.handle('session.forkToEngine', { sessionId: 's1', engineId: 'kimi', handover: bad }, ctx);
      // 调用仍然成功（旧版手机端不该因脏字段切不了引擎），且 opts 未带 handover。
      expect(res).toMatchObject({ inPlace: true });
      expect(handoverArg(sessions)).toBeUndefined();
    }
  });

  it('SessionForkResult 投影不变（inPlace/newSessionId/session）', async () => {
    const { rpc } = makeRpc();
    const res = (await rpc.handle('session.forkToEngine', { sessionId: 's1', engineId: 'kimi' }, ctx)) as {
      newSessionId: string;
      inPlace: boolean;
      session: { id: string };
    };
    expect(res.newSessionId).toBe('s1');
    expect(res.inPlace).toBe(true);
    expect(res.session.id).toBe('s1');
  });
});
