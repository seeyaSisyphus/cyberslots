// @vitest-environment jsdom
// 需要 jsdom：chatStore 的依赖链（logger.ts 等）模块级访问 window。

/**
 * 切引擎预检编排测试（桌面渲染层）。
 *
 * 钉住的契约：
 * 1. tier 'ok' / 'tight' / 'unknown' → 直接全量切（handover:{mode:'full'}），
 *    不弹决策框。tight 由主进程发建议压缩公告，桌面不复述、不拦。
 * 2. tier 'over' → **绝不调 fork**（不建会话、不写盘），置 engineSwitchOver
 *    交对话框；用户未决策前原会话分毫未动。
 * 3. 预检自身失败（IPC 抛错）→ 不挡路：公告说明后仍按 ok 全量切（主进程侧
 *    还有硬闸门兜底，不能因为一次测量失败把用户锁死在原引擎）。
 * 4. confirmEngineSwitchKeepProse → 以 keep-prose（正文全留，唯一有损档）fork 并清决策态
 *    （2026-09-27：原 `confirmEngineSwitchRecent`（「只带最近 N 轮」）随该档下线一并删除）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {type EngineSwitchPlan, type SessionMeta } from '@shared/types';

import { useChatStore } from './chatStore';
import { useToastStore } from './toastStore';

const SID = 's-switch';
const TARGET = 'codex';

type Bridge = {
  sessionEngineSwitchPlan: ReturnType<typeof vi.fn>;
  sessionForkEngine: ReturnType<typeof vi.fn>;
  sessionCreate: ReturnType<typeof vi.fn>;
  sessionSetEffort: ReturnType<typeof vi.fn>;
  sessionAppendNote: ReturnType<typeof vi.fn>;
  sessionMessagesGet: ReturnType<typeof vi.fn>;
  cronList: ReturnType<typeof vi.fn>;
};
let bridge: Bridge;

function plan(tier: EngineSwitchPlan['tier']): EngineSwitchPlan {
  return {
    tier,
    seedChars: 480_000,
    estTokens: 200_000,
    window: 128_000,
    turns: 42,
    targetModelId: 'gpt-5-codex',
    ratio: tier === 'over' ? 1.5625 : 0.4,
  };
}

const meta = (sid: string): SessionMeta => ({
  id: sid,
  engine: 'kimi',
  title: 't',
  cwd: '',
  chatMode: 'chat',
  modelId: 'default',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
});

function seed(): void {
  useChatStore.setState({
    sessions: [meta(SID)],
    activeSessionId: SID,
    // workspaceAutoTrust 置真：本用例集测的是预检编排，不牵扯信任确认流。
    settings: { language: 'zh', workspaceAutoTrust: true } as never,
    engineSwitch: null,
    engineSwitchPlanning: null,
    engineSwitchOver: null,
    creating: false,
    creatingEngine: null,
  });
}

/** 可手动结算的 promise：用于把预检停在「在途」观察单飞行为。 */
function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

beforeEach(() => {
  bridge = {
    sessionEngineSwitchPlan: vi.fn(async () => plan('ok')),
    sessionForkEngine: vi.fn(async (id: string) => ({ ...meta(id), engine: TARGET })),
    sessionCreate: vi.fn(async (req: { engine: string; effort?: string }) => ({ ...meta('created-1'), engine: req.engine, effort: req.effort })),
    sessionSetEffort: vi.fn(async () => undefined),
    sessionAppendNote: vi.fn(async () => undefined),
    // fork 成功后 store 会 selectSession → hydrateSession / loadCron：这两个必须
    // 返回**数组**而非 undefined（代理默认值会让 for(let i=persisted.length…) 炸，
    // 表现为测试「通过但报 Unhandled Rejection」）。
    sessionMessagesGet: vi.fn(async () => []),
    cronList: vi.fn(async () => []),
  };
  (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(bridge, {
    get: (target, key) =>
      key in target ? (target as Record<PropertyKey, unknown>)[key] : () => Promise.resolve(undefined),
  });
  seed();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('beginEngineSwitch — 预检编排', () => {
  for (const tier of ['ok', 'tight', 'unknown'] as const) {
    it(`tier=${tier}：直接全量切，不弹决策框`, async () => {
      // 代理读的是 bridge 上的实时属性，直接换实现即可（无需重建代理）。
      bridge.sessionEngineSwitchPlan = vi.fn(async () => plan(tier));

      await useChatStore.getState().beginEngineSwitch(SID, TARGET);

      expect(bridge.sessionEngineSwitchPlan).toHaveBeenCalledWith(SID, TARGET, undefined);
      expect(bridge.sessionForkEngine).toHaveBeenCalledTimes(1);
      expect(bridge.sessionForkEngine).toHaveBeenCalledWith(SID, TARGET, { handover: { mode: 'full' } });
      expect(useChatStore.getState().engineSwitchOver).toBeNull();
      // 全量切是默认档，不该有「已取消/超出窗口」这类公告。
      expect(bridge.sessionAppendNote).not.toHaveBeenCalled();
    });
  }

  it('tier=over：不 fork、不建会话，置 engineSwitchOver 交对话框', async () => {
    bridge.sessionEngineSwitchPlan = vi.fn(async () => plan('over'));

    await useChatStore.getState().beginEngineSwitch(SID, TARGET);

    expect(bridge.sessionForkEngine).not.toHaveBeenCalled();
    const over = useChatStore.getState().engineSwitchOver;
    expect(over).toMatchObject({ sessionId: SID, engine: TARGET, plan: { tier: 'over', estTokens: 200_000 } });
    // 决策未做出前不占在途锁（用户可能取消或改点别的引擎）。
    expect(useChatStore.getState().engineSwitch).toBeNull();
  });

  it('★ tier=over + nativeCapable 且有超窗自救出路：不弹决策框，直接全量走原生交接', async () => {
    bridge.sessionEngineSwitchPlan = vi.fn(async () => ({
      ...plan('over'),
      nativeCapable: true,
      maxModelWindow: 1_000_000,
    }));

    await useChatStore.getState().beginEngineSwitch(SID, TARGET);

    expect(useChatStore.getState().engineSwitchOver).toBeNull();
    expect(bridge.sessionForkEngine).toHaveBeenCalledWith(SID, TARGET, { handover: { mode: 'full' } });

    bridge.sessionForkEngine = vi.fn(async () => ({ ...meta('new-s-2'), engine: TARGET }));
    bridge.sessionEngineSwitchPlan = vi.fn(async () => ({
      ...plan('over'),
      nativeCapable: true,
      overflowCompactable: true,
    }));

    await useChatStore.getState().beginEngineSwitch(SID, TARGET);

    expect(useChatStore.getState().engineSwitchOver).toBeNull();
    expect(bridge.sessionForkEngine).toHaveBeenCalledWith(SID, TARGET, { handover: { mode: 'full' } });
  });

  it('★ tier=over + nativeCapable 但无超窗压缩且无更大模型（防 dsh 1.8M > 1M 死锁）：弹决策框、不 fork', async () => {
    bridge.sessionEngineSwitchPlan = vi.fn(async () => ({
      ...plan('over'),
      estTokens: 1_800_000,
      window: 1_000_000,
      maxModelWindow: 1_000_000,
      nativeCapable: true,
    }));

    await useChatStore.getState().beginEngineSwitch(SID, TARGET);

    expect(useChatStore.getState().engineSwitchOver).toMatchObject({
      plan: { tier: 'over', estTokens: 1_800_000, maxModelWindow: 1_000_000 },
    });
    expect(bridge.sessionForkEngine).not.toHaveBeenCalled();
  });

  it('tier=over + nativeCapable 但估算未超模型窗口（0.75W,W] 预留带）：仍弹决策框、不 fork', async () => {
    // 行条只在 used>size 时出现；预留带切过去不会有任何提示 → 必须交决策框。
    bridge.sessionEngineSwitchPlan = vi.fn(async () => ({
      ...plan('over'),
      estTokens: 100_000,
      window: 128_000,
      nativeCapable: true,
    }));

    await useChatStore.getState().beginEngineSwitch(SID, TARGET);

    expect(useChatStore.getState().engineSwitchOver).toMatchObject({ plan: { tier: 'over' } });
    expect(bridge.sessionForkEngine).not.toHaveBeenCalled();
  });

  it('目标模型不在目录：不 fork、不弹 over 框，给可行动 Toast', async () => {
    bridge.sessionEngineSwitchPlan = vi.fn(async () => ({ ...plan('ok'), targetModelIssue: 'not-in-catalog' as const }));

    await useChatStore.getState().beginEngineSwitch(SID, TARGET);

    expect(bridge.sessionForkEngine).not.toHaveBeenCalled();
    expect(useChatStore.getState().engineSwitchOver).toBeNull();
    expect(useToastStore.getState().active?.message).toContain('不在目标引擎的模型目录里');
  });

  it('预检 IPC 抛错：不挡路，Toast 提示后仍按全量切（不落消息流）', async () => {
    bridge.sessionEngineSwitchPlan = vi.fn(async () => {
      throw new Error("Error invoking remote method 'session:engine-switch-plan': Error: 引擎未就绪");
    });

    await useChatStore.getState().beginEngineSwitch(SID, TARGET);

    expect(bridge.sessionForkEngine).toHaveBeenCalledWith(SID, TARGET, { handover: { mode: 'full' } });
    expect(useChatStore.getState().engineSwitchOver).toBeNull();
    // 瞬态操作反馈（契约 306）：走 Toast，绝不 sessionAppendNote 持久化。
    expect(bridge.sessionAppendNote).not.toHaveBeenCalled();
    const toast = useToastStore.getState().active;
    expect(toast?.message).toContain('预检失败');
    expect(toast?.message).toContain('引擎未就绪');
  });

  it('在途单飞：engineSwitch 已置位时预检也不发起', async () => {
    useChatStore.setState({ engineSwitch: { sessionId: SID, engine: TARGET } });

    await useChatStore.getState().beginEngineSwitch(SID, TARGET);

    expect(bridge.sessionEngineSwitchPlan).not.toHaveBeenCalled();
    expect(bridge.sessionForkEngine).not.toHaveBeenCalled();
  });

  it('预检在途重复点击：只发一次预检，也只 fork 一次（含改点别的引擎）', async () => {
    const gate = deferred<EngineSwitchPlan>();
    bridge.sessionEngineSwitchPlan = vi.fn(() => gate.promise);

    const first = useChatStore.getState().beginEngineSwitch(SID, TARGET);
    // 预检在途：锁已置位（EngineBadge 据此显示进行中，点击不会静默丢失）
    expect(useChatStore.getState().engineSwitchPlanning).toMatchObject({ sessionId: SID, engine: TARGET });
    const same = useChatStore.getState().beginEngineSwitch(SID, TARGET);
    const other = useChatStore.getState().beginEngineSwitch(SID, 'claude');

    expect(bridge.sessionEngineSwitchPlan).toHaveBeenCalledTimes(1);

    gate.resolve(plan('ok'));
    await Promise.all([first, same, other]);

    // 只 fork 一次，且目标仍是第一次点的那个
    expect(bridge.sessionForkEngine).toHaveBeenCalledTimes(1);
    expect(bridge.sessionForkEngine).toHaveBeenCalledWith(SID, TARGET, { handover: { mode: 'full' } });
    expect(useChatStore.getState().engineSwitchPlanning).toBeNull();
  });

  it("tier=over：预检锁释放（决策框期不持锁），改点别的引擎可再次预检", async () => {
    bridge.sessionEngineSwitchPlan = vi.fn(async () => plan('over'));

    await useChatStore.getState().beginEngineSwitch(SID, TARGET);

    expect(useChatStore.getState().engineSwitchPlanning).toBeNull();
    expect(useChatStore.getState().engineSwitchOver).toMatchObject({ sessionId: SID, engine: TARGET, plan: { tier: 'over' } });
    expect(bridge.sessionForkEngine).not.toHaveBeenCalled();

    // 决策框挂着时用户改点另一个引擎：允许（否则取消后入口永久禁用）
    await useChatStore.getState().beginEngineSwitch(SID, 'claude');
    expect(bridge.sessionEngineSwitchPlan).toHaveBeenCalledTimes(2);
    expect(bridge.sessionEngineSwitchPlan).toHaveBeenLastCalledWith(SID, 'claude', undefined);
    // 第二次也是 over → 只换决策载荷，仍不 fork
    expect(useChatStore.getState().engineSwitchOver).toMatchObject({ engine: 'claude' });
    expect(bridge.sessionForkEngine).not.toHaveBeenCalled();
  });

  it('预检抛错：在途锁释放且仍按全量继续切（交棒 forkToEngine）', async () => {
    bridge.sessionEngineSwitchPlan = vi.fn(async () => {
      throw new Error('boom');
    });

    await useChatStore.getState().beginEngineSwitch(SID, TARGET);

    expect(useChatStore.getState().engineSwitchPlanning).toBeNull();
    expect(bridge.sessionForkEngine).toHaveBeenCalledTimes(1);
  });
});

describe('closeEngineSwitchOver — 取消', () => {
  it('只清决策态，不 fork（原会话分毫未动）', () => {
    useChatStore.setState({ engineSwitchOver: { sessionId: SID, engine: TARGET, plan: plan('over') } });

    useChatStore.getState().closeEngineSwitchOver();

    expect(useChatStore.getState().engineSwitchOver).toBeNull();
    expect(bridge.sessionForkEngine).not.toHaveBeenCalled();
  });
});

describe('confirmEngineSwitchKeepProse — 唯一有损档', () => {
  it('以 handover:{mode:"keep-prose"} fork 目标引擎，并清掉决策态', async () => {
    // 该 inline action 是决策框「正文全留」按钮的唯一落点（对话框只负责渲染）：
    // 档位传错（例如退回 full 或带上已删除的 turns）会静默改变交接的信息量。
    useChatStore.setState({ engineSwitchOver: { sessionId: SID, engine: TARGET, plan: plan('over') } });

    await useChatStore.getState().confirmEngineSwitchKeepProse();

    expect(bridge.sessionForkEngine).toHaveBeenCalledTimes(1);
    const [sid, engine, opts] = bridge.sessionForkEngine.mock.calls[0] as [string, string, { handover?: unknown }];
    expect(sid).toBe(SID);
    expect(engine).toBe(TARGET);
    expect(opts.handover).toEqual({ mode: 'keep-prose' });
    expect(useChatStore.getState().engineSwitchOver).toBeNull();
  });

  it('无待决策项时是空操作（不 fork、不抛错）', async () => {
    useChatStore.setState({ engineSwitchOver: null });

    await useChatStore.getState().confirmEngineSwitchKeepProse();

    expect(bridge.sessionForkEngine).not.toHaveBeenCalled();
  });
});

describe('createSession & forkToEngine — 不重复覆盖显式/主进程返回的 effort', () => {
  it('createSession 保留显式传入的 req.effort，仅在缺失时按 engineDefaults 补齐', async () => {
    useChatStore.setState({
      settings: {
        language: 'zh',
        workspaceAutoTrust: true,
        workspaces: [],
        engineDefaults: { codex: { effort: 'low' } },
      } as never,
    });

    await useChatStore.getState().createSession({ engine: 'codex', cwd: '', effort: 'high' });
    expect(bridge.sessionCreate).toHaveBeenCalledWith(expect.objectContaining({ engine: 'codex', effort: 'high' }));

    await useChatStore.getState().createSession({ engine: 'codex', cwd: '' });
    expect(bridge.sessionCreate).toHaveBeenLastCalledWith(expect.objectContaining({ engine: 'codex', effort: 'low' }));
  });

  it('forkToEngine 从返回的 meta.effort 同步 store.efforts，不额外调用 sessionSetEffort 覆盖或清零', async () => {
    useChatStore.setState({
      settings: {
        language: 'zh',
        workspaceAutoTrust: true,
        workspaces: [],
        engineDefaults: { codex: { effort: 'low' } },
      } as never,
      efforts: { [SID]: 'high' },
    });

    bridge.sessionForkEngine = vi.fn(async () => ({ ...meta('s-forked'), engine: 'codex' as const, effort: 'high' }));
    await useChatStore.getState().forkToEngine(SID, 'codex', { effort: 'high' });
    expect(useChatStore.getState().efforts['s-forked']).toBe('high');
    expect(bridge.sessionSetEffort).not.toHaveBeenCalled();

    // 原地 fork 后 meta.effort 为空 → 清理本地 efforts 槽位而不触发 IPC 覆盖
    bridge.sessionForkEngine = vi.fn(async () => ({ ...meta(SID), engine: 'codex' as const, effort: undefined }));
    await useChatStore.getState().forkToEngine(SID, 'codex');
    expect(useChatStore.getState().efforts[SID]).toBeUndefined();
    expect(bridge.sessionSetEffort).not.toHaveBeenCalled();
  });
});
