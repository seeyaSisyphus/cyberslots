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
    // ⚠ 夹具必须带 omp 段：`availabilityFromSnap` / `probeEngineUsable` 逐引擎读快照
    'omp': { installed: true },
    antigravity: { installed: true },
    claude: { installed: true },
    dsh: { installed: false },
    // Pi 快照（EngineConfigsSnapshot 是 Record<EngineId,…>：夹具补格，缺失即 TypeError）。
    pi: { installed: false },
  }),
}));
vi.mock('../engine/ompShared/resolveOmp', () => ({ fetchOmpCatalogCached: async () => null }));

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

function makeRpc(opts?: { undoing?: boolean; metas?: SessionMeta[]; forkNewId?: string }) {
  const metas = opts?.metas ?? [metaOf('s1')];
  const sessions = {
    list: vi.fn(() => metas),
    isUndoing: vi.fn(() => opts?.undoing === true),
    notifyMetasChanged: vi.fn(),
    planEngineSwitch: vi.fn(async () => ({ ...PLAN })),
    // forkNewId：模拟「有历史 → 走 fork 腿」（新会话 id）；缺省同 id = 原地腿。
    forkToEngine: vi.fn(async (id: string, engine: string) => ({ ...metas[0]!, id: opts?.forkNewId ?? id, engine } as SessionMeta)),
    warmUp: vi.fn(async () => undefined),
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
    // cron 只在 fork 腿（新会话 id）被 attachCronRail 触及（原地腿同 id 直接早退）。
    cron: { boundTaskIds: vi.fn(() => []) } as never,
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
  it('★ 旧客户端发 { mode: "recent", turns: N } → 回落 keep-prose（有损档对有损档，且保留更多）', async () => {
    // 该档 2026-09-27 下线。旧手机端仍在用，故必须回落而不是硬失败：keep-prose 同样
    // 是有损档，但正文全留、只裁早期工具输出 → 信息保留严格优于「只带最近 N 轮」。
    // `turns` 来什么都不看（档位已不由轮数决定），连 0/负数/小数一并覆盖。
    for (const turns of [6, 2.9, 0, -5, 'x']) {
      const { rpc, sessions } = makeRpc();
      await rpc.handle('session.forkToEngine', { sessionId: 's1', engineId: 'kimi', handover: { mode: 'recent', turns } }, ctx);
      expect(handoverArg(sessions)).toEqual({ handover: { mode: 'keep-prose' } });
    }
    // 形状残缺（不带 turns）同样按 keep-prose 处理：mode 已表明「不要全量档」，
    // 回落到 full 反而会在 over 档被闸门拒掉整次切换。
    const bare = makeRpc();
    await bare.rpc.handle('session.forkToEngine', { sessionId: 's1', engineId: 'kimi', handover: { mode: 'recent' } }, ctx);
    expect(handoverArg(bare.sessions)).toEqual({ handover: { mode: 'keep-prose' } });
  });

  it('显式 full → 下传 full', async () => {
    const { rpc, sessions } = makeRpc();
    await rpc.handle('session.forkToEngine', { sessionId: 's1', engineId: 'kimi', handover: { mode: 'full' } }, ctx);
    expect(handoverArg(sessions)).toEqual({ handover: { mode: 'full' } });
  });

  it('非法形状（未知 mode / turns 非数字 / 字符串 / 缺省）→ 忽略为缺省（不抛错）', async () => {
    for (const bad of [{ mode: 'nope', turns: 3 }, { mode: 'RECENT' }, { mode: 'Full' }, 'recent', 'full', 5, [], null, undefined]) {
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

describe('session.forkToEngine 原地换引擎后的引擎唤醒', () => {
  it('原地换引擎（空白会话，id 不变）→ 立即唤醒目标引擎（否则模型选择器只剩兜底单条、无 loading）', async () => {
    // 原地换引擎 sessionId 不变、手机端不重新挂载 → 挂载期的 session.warmUp 不会重跑；
    // 不在此补唤醒，引擎停在 closed：模型选择器只剩兜底单条、无 loading，输入框也无
    // 「引擎启动中」。本用例是「唤醒」这条出口的回归锚点（去掉 warmUp 调用即转红）。
    const { rpc, sessions } = makeRpc();
    await rpc.handle('session.forkToEngine', { sessionId: 's1', engineId: 'kimi' }, ctx);
    expect(sessions.warmUp).toHaveBeenCalledWith('s1');
    expect(sessions.warmUp).toHaveBeenCalledTimes(1);
  });

  it('fork 腿（有历史 → 新会话 id）→ 不在此处唤醒（由新会话挂载期的 session.warmUp 兜底）', async () => {
    // 反向边界锚点：若把 `if (inPlace)` 放宽成无条件唤醒，本用例转红 —— 只钉「handler
    // 层仅原地腿预热」这一当期设计（fork 腿的补偿在客户端挂载期；若未来两腿统一由主
    // 进程预热，本锚点需同步改）。
    const { rpc, sessions } = makeRpc({ forkNewId: 's2' });
    const res = (await rpc.handle('session.forkToEngine', { sessionId: 's1', engineId: 'kimi' }, ctx)) as {
      inPlace: boolean;
      newSessionId: string;
    };
    expect(res.inPlace).toBe(false);
    expect(res.newSessionId).toBe('s2');
    expect(sessions.warmUp).not.toHaveBeenCalled();
  });
});
