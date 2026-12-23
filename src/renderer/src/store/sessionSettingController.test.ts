// @vitest-environment jsdom
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

const electronState = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => electronState.dir } }));

import type { EngineId, PermissionMode, SessionMeta, SessionStatus } from '@shared/types';
import {
  createTestLiveSession,
  createTestSessionManager,
  makeFakeEngineAdapter,
  makeTestSessionMeta,
  sessionManagerSeam,
} from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
import { resolvePickedModelEfforts } from '../effort';
import { useChatStore } from './chatStore';
import { emptyUi } from './chatStoreHelpers';
import { resetQueueDispatchForTest } from './chatStoreRuntime';
import {
  changeSessionEffort,
  changeSessionModel,
  changeSessionPermissionMode,
  changeSessionSubagentModel,
  resetSessionSettingControllerForTest,
} from './sessionSettingController';
import { useToastStore } from './toastStore';

const SID = 's-ctrl';

interface MockBridge {
  sessionSetModel: Mock;
  sessionSetEffort: Mock;
  sessionSetMode: Mock;
  sessionSetSubagentModel: Mock;
  sessionList: Mock;
}

let bridge: MockBridge;

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function seedSession(opts?: {
  id?: string;
  engine?: EngineId;
  status?: SessionStatus;
  modelId?: string;
  effort?: string;
  permissionMode?: PermissionMode;
  subagentOverrides?: SessionMeta['subagentOverrides'];
}): void {
  const id = opts?.id ?? SID;
  const engine = opts?.engine ?? 'codex';
  const modelId = opts?.modelId ?? 'm1';
  const permissionMode = opts?.permissionMode ?? 'default';
  const meta: SessionMeta = {
    id,
    engine,
    title: 'test',
    cwd: '/tmp/repo',
    chatMode: 'work',
    modelId,
    effort: opts?.effort,
    permissionMode,
    planMode: false,
    pinned: false,
    subagentOverrides: opts?.subagentOverrides,
    createdAt: 1,
    updatedAt: 1,
    status: opts?.status ?? 'idle',
  };
  useChatStore.setState({
    activeSessionId: id,
    sessions: [meta],
    efforts: opts?.effort ? { [id]: opts.effort } : {},
    settingEffectNotice: null,
    subagentApply: {},
    subagentApplyDegraded: {},
    subagentApplyEvidence: {},
    settings: { language: 'zh' } as never,
    ui: {
      [id]: {
        ...emptyUi(),
        hydrated: true,
        models: { available: ['m1', 'm2'], current: modelId },
        modes: { available: ['default', 'auto', 'yolo'], current: permissionMode, planMode: false },
      },
    },
  });
}

beforeEach(() => {
  resetQueueDispatchForTest();
  resetSessionSettingControllerForTest();
  useToastStore.setState({ active: null });
  bridge = {
    sessionSetModel: vi.fn(async () => undefined),
    sessionSetEffort: vi.fn(async () => undefined),
    sessionSetMode: vi.fn(async (_sid: string, mode: PermissionMode) => mode),
    sessionSetSubagentModel: vi.fn(async () => ({ sessionPending: true })),
    sessionList: vi.fn(async () => []),
  };
  (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(bridge, {
    get: (target, key) =>
      key in target ? (target as unknown as Record<PropertyKey, unknown>)[key] : () => Promise.resolve(undefined),
  });
  seedSession();
});

afterEach(() => {
  resetQueueDispatchForTest();
  resetSessionSettingControllerForTest();
  vi.restoreAllMocks();
});

describe('sessionSettingController — 桌面端设置切换单出口控制器', () => {
  it('同值去重：model / effort / permission / subagent 均返回 changed=false 且零 IPC 零通知', async () => {
    seedSession({
      engine: 'codex',
      status: 'running',
      modelId: 'm1',
      effort: 'medium',
      permissionMode: 'auto',
      subagentOverrides: { codex: { reviewer: 'm2' } },
    });

    await expect(changeSessionModel(SID, 'm1')).resolves.toEqual({ ok: true, changed: false });
    await expect(changeSessionEffort(SID, 'medium')).resolves.toEqual({ ok: true, changed: false });
    await expect(changeSessionPermissionMode(SID, 'auto')).resolves.toEqual({ ok: true, changed: false });
    await expect(changeSessionSubagentModel(SID, 'reviewer', 'm2')).resolves.toEqual({ ok: true, changed: false });

    expect(bridge.sessionSetModel).not.toHaveBeenCalled();
    expect(bridge.sessionSetEffort).not.toHaveBeenCalled();
    expect(bridge.sessionSetMode).not.toHaveBeenCalled();
    expect(bridge.sessionSetSubagentModel).not.toHaveBeenCalled();
    expect(useChatStore.getState().settingEffectNotice).toBeNull();
  });

  it('followDefault=true 时选择默认/首档仍会写盘（不因展示值重合而被去重）', async () => {
    seedSession({ engine: 'claude', status: 'running', effort: undefined });

    const res = await changeSessionEffort(SID, 'low', {
      currentEffective: 'low',
      followDefault: true,
    });

    expect(res).toEqual({ ok: true, changed: true });
    expect(bridge.sessionSetEffort).toHaveBeenCalledTimes(1);
    expect(bridge.sessionSetEffort).toHaveBeenCalledWith(SID, 'low');
    expect(useChatStore.getState().settingEffectNotice).toMatchObject({
      engine: 'claude',
      item: 'effort',
      sessionId: SID,
      effect: { axis: 'effort', timing: 'next-turn' },
    });
  });

  it('idle / starting 静默不弹提示；仅 running / awaiting 在 IPC resolve 后才弹生效提示', async () => {
    for (const status of ['idle', 'starting'] as const) {
      seedSession({ engine: 'codex', status, effort: 'low' });
      await changeSessionEffort(SID, 'high');
      await changeSessionModel(SID, 'm2');
      await changeSessionPermissionMode(SID, 'auto');
      expect(useChatStore.getState().settingEffectNotice, status).toBeNull();
    }

    // awaiting 态 + 延迟 IPC：resolve 前无提示，resolve 后才弹
    const effDefer = deferred<void>();
    bridge.sessionSetEffort.mockImplementationOnce(() => effDefer.promise);
    seedSession({ engine: 'codex', status: 'awaiting', effort: 'low' });

    const p = changeSessionEffort(SID, 'high');
    expect(useChatStore.getState().settingEffectNotice).toBeNull();

    effDefer.resolve();
    await expect(p).resolves.toEqual({ ok: true, changed: true });
    expect(useChatStore.getState().settingEffectNotice).toMatchObject({
      engine: 'codex',
      item: 'effort',
      sessionId: SID,
      effect: { axis: 'effort', timing: 'next-turn' },
    });

    // running 态切 model（IPC 拒绝时绝不弹生效提示）
    bridge.sessionSetModel.mockRejectedValueOnce(new Error('nope'));
    useChatStore.setState({ settingEffectNotice: null });
    await expect(changeSessionModel(SID, 'm2')).resolves.toEqual({ ok: false, error: undefined });
    expect(useChatStore.getState().settingEffectNotice).toBeNull();
  });

  it('Codex 以主进程返回的实际 hot 覆盖默认 next-turn 提示', async () => {
    seedSession({ engine: 'codex', status: 'running' });
    bridge.sessionSetModel.mockResolvedValueOnce('hot');

    await expect(changeSessionModel(SID, 'm2')).resolves.toEqual({ ok: true, changed: true });

    expect(useChatStore.getState().settingEffectNotice).toMatchObject({
      engine: 'codex',
      item: 'model',
      sessionId: SID,
      effect: { axis: 'model', timing: 'hot' },
    });
  });

  it('opencode / dsh 运行中切回 default 冻结 live-pending；主进程强裁回原档时不弹提示', async () => {
    for (const engine of ['opencode', 'dsh'] as const) {
      seedSession({ engine, status: 'running', permissionMode: 'auto' });
      const res = await changeSessionPermissionMode(SID, 'default');
      expect(res).toEqual({ ok: true, changed: true });
      expect(useChatStore.getState().settingEffectNotice).toMatchObject({
        engine,
        item: 'permission',
        sessionId: SID,
        effect: { axis: 'permission', timing: 'live-pending' },
      });
    }

    // 主进程把目标档强裁回 curMode（auto -> 请求 yolo -> 主进程返回 auto）
    seedSession({ engine: 'opencode', status: 'running', permissionMode: 'auto' });
    bridge.sessionSetMode.mockResolvedValueOnce('auto');
    const clamped = await changeSessionPermissionMode(SID, 'yolo');
    expect(clamped).toEqual({ ok: true, changed: false });
    expect(useChatStore.getState().settingEffectNotice).toBeNull();
  });

  it('model 切换失败时不夹带 clampEffort 且不弹 settingEffectNotice', async () => {
    seedSession({ engine: 'dsh', status: 'running', modelId: 'm1', effort: 'xhigh' });
    bridge.sessionSetModel.mockRejectedValueOnce(new Error('model rejected'));

    const res = await changeSessionModel(SID, 'm2', {
      clampEffort: { domainKnown: true, newOptions: ['low', 'medium'], defaultEffort: 'medium' },
    });

    expect(res).toEqual({ ok: false, error: undefined });
    expect(useChatStore.getState().efforts[SID]).toBe('xhigh');
    expect(bridge.sessionSetEffort).not.toHaveBeenCalled();
    expect(useChatStore.getState().settingEffectNotice).toBeNull();
    expect(useToastStore.getState().active?.kind).toBe('warn');
  });

  it('effort IPC 失败：弹 warn Toast 并经 sessionList 对账权威值；新选择 B 已发出时旧 A 失败不覆盖 B', async () => {
    // 1) 单次失败走 sessionList 对账权威 effort
    seedSession({ engine: 'codex', status: 'running', effort: 'medium' });
    bridge.sessionSetEffort.mockRejectedValueOnce(new Error('disk full'));
    bridge.sessionList.mockResolvedValueOnce([
      {
        id: SID,
        engine: 'codex',
        title: 'test',
        cwd: '/tmp/repo',
        chatMode: 'work',
        modelId: 'm1',
        effort: 'low',
        permissionMode: 'default',
        planMode: false,
        pinned: false,
        createdAt: 1,
        updatedAt: 1,
        status: 'running',
      },
    ]);

    const failed = await changeSessionEffort(SID, 'high');
    expect(failed.ok).toBe(false);
    expect(useToastStore.getState().active?.kind).toBe('warn');
    expect(bridge.sessionList).toHaveBeenCalledTimes(1);
    expect(useChatStore.getState().efforts[SID]).toBe('low');
    expect(useChatStore.getState().settingEffectNotice).toBeNull();

    // 2) 连点 A -> B，A 失败、B 成功：A 的失败不得覆盖 B 也不得弹旧失败 Toast
    seedSession({ engine: 'codex', status: 'running', effort: 'low' });
    useToastStore.setState({ active: null });
    bridge.sessionList.mockClear();
    const d1 = deferred<void>();
    const d2 = deferred<void>();
    bridge.sessionSetEffort
      .mockImplementationOnce(() => d1.promise)
      .mockImplementationOnce(() => d2.promise);

    const pA = changeSessionEffort(SID, 'medium');
    const pB = changeSessionEffort(SID, 'high');
    d1.reject(new Error('A failed'));
    d2.resolve();

    const [rA, rB] = await Promise.all([pA, pB]);
    expect(rA.ok).toBe(false);
    expect(rB).toEqual({ ok: true, changed: true });
    expect(useChatStore.getState().efforts[SID]).toBe('high');
    expect(useToastStore.getState().active).toBeNull();
    expect(bridge.sessionList).not.toHaveBeenCalled();
  });

  it('changeSessionSubagentModel：透传 sessionPending=false 清 pendingKey，且不直接弹 settingEffectNotice（留给 subagents.update）', async () => {
    seedSession({ engine: 'claude', status: 'running', subagentOverrides: { claude: { explorer: 'inherit' } } });
    bridge.sessionSetSubagentModel.mockResolvedValueOnce({
      sessionPending: false,
      applyStatus: { engine: 'claude', phase: 'applied', total: 0, pending: 0 },
    });

    const res = await changeSessionSubagentModel(SID, 'explorer', 'sonnet');
    await Promise.resolve();
    expect(res).toEqual({ ok: true, changed: true });
    expect(useChatStore.getState().ui[SID]?.subagents?.pendingKey).toBeUndefined();
    expect(useChatStore.getState().settingEffectNotice).toBeNull();
  });

  it('P1-5: changeSessionPermissionMode 按会话串行，A→B 及 A 在途切回 default 均不丢不乱序', async () => {
    seedSession({ engine: 'codex', status: 'running', permissionMode: 'default' });
    const wireLog: string[] = [];
    const dAuto = deferred<PermissionMode>();
    bridge.sessionSetMode.mockImplementation(async (_sid: string, mode: PermissionMode) => {
      wireLog.push(`call:${mode}`);
      if (mode === 'auto') return dAuto.promise;
      return mode;
    });

    const pAuto = changeSessionPermissionMode(SID, 'auto');
    const pYolo = changeSessionPermissionMode(SID, 'yolo');
    const pBack = changeSessionPermissionMode(SID, 'default');
    expect(wireLog).toEqual(['call:auto']);

    dAuto.resolve('auto');
    const [rAuto, rYolo, rBack] = await Promise.all([pAuto, pYolo, pBack]);
    // 中间档 yolo 被 default 超越，直接跳过多余 IPC；旧 auto 不得覆盖最终 default 也不弹旧提示
    expect(wireLog).toEqual(['call:auto', 'call:default']);
    expect(rAuto).toEqual({ ok: true, changed: false });
    expect(rYolo).toEqual({ ok: true, changed: false });
    expect(rBack).toEqual({ ok: true, changed: true });
    expect(useChatStore.getState().ui[SID]?.modes.current).toBe('default');
    expect(useChatStore.getState().sessions.find((m) => m.id === SID)?.permissionMode).toBe('default');
  });

  it('P1-6: 真实 SessionManager 参与三态竞态 m1→m2(成功)→m3(失败) 经真实 sessionList 对账回落 m2 并联动收拢思考深度', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'ctrl-sm-p16-'));
    electronState.dir = tmpDir;
    const { sm } = createTestSessionManager(tmpDir);
    const meta = makeTestSessionMeta(SID, 'codex', {
      cwd: '/tmp/repo',
      chatMode: 'work',
      modelId: 'm1',
      effort: 'xhigh',
      permissionMode: 'default',
      status: 'running',
    });
    const dM2 = deferred<void>();
    const dM3 = deferred<void>();
    let m2Entered!: () => void;
    const m2Started = new Promise<void>((r) => { m2Entered = r; });
    const adapterCalls: string[] = [];
    const live = createTestLiveSession(meta, {
      adapter: makeFakeEngineAdapter({
        setModel: vi.fn(async (modelId: string) => {
          adapterCalls.push(modelId);
          if (modelId === 'm2') {
            m2Entered();
            return dM2.promise;
          }
          if (modelId === 'm3') return dM3.promise;
          return undefined;
        }),
      }),
      adapterLastUsedAt: Date.now(),
    });
    sessionManagerSeam(sm).sessions.set(SID, live);

    try {
      useChatStore.setState({
        sessions: [meta],
        ui: { [SID]: { ...emptyUi(), models: { current: 'm1', available: ['m1', 'm2', 'm3'] } } },
        efforts: { [SID]: 'xhigh' },
        codexCatalog: [
          { slug: 'm1', displayName: 'M1', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
          { slug: 'm2', displayName: 'M2', efforts: ['low', 'medium'], defaultEffort: 'medium' },
          { slug: 'm3', displayName: 'M3', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
        ] as never,
      });

      bridge.sessionSetModel.mockImplementation((id: string, modelId: string) => sm.setModel(id, modelId));
      bridge.sessionList.mockImplementation(async () => sm.list());

      const p2 = changeSessionModel(SID, 'm2');
      await m2Started;
      const p3 = changeSessionModel(SID, 'm3');
      expect(adapterCalls).toEqual(['m2']);

      dM2.resolve();
      await p2;
      await vi.waitFor(() => expect(adapterCalls).toEqual(['m2', 'm3']));

      dM3.reject(new Error('m3 rejected'));
      const r3 = await p3;
      await Promise.resolve();

      expect(r3.ok).toBe(false);
      expect(live.meta.modelId).toBe('m2');
      expect(useChatStore.getState().ui[SID]?.models.current).toBe('m2');
      expect(useChatStore.getState().sessions.find((m) => m.id === SID)?.modelId).toBe('m2');
      expect(useChatStore.getState().efforts[SID]).toBe('medium');
      expect(bridge.sessionSetEffort).toHaveBeenCalledWith(SID, 'medium');
    } finally {
      const seam = sessionManagerSeam(sm);
      seam.clearPersistTimers();
      await seam.metaWriteChain.catch(() => undefined);
      await seam.persistUsageCacheChain.catch(() => undefined);
      rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it('P2-2: 未传 clampEffort 时按目标模型目录收敛思考深度；脏 override 与展示重合仍允许重写修正', async () => {
    // 1. Ctrl+M 等无 clampEffort 路径：切到窄值域模型 m-narrow 时自动收拢并通过 effortSeq 落盘
    seedSession({ engine: 'codex', status: 'idle', modelId: 'm-wide', effort: 'xhigh' });
    useChatStore.setState({
      codexCatalog: [
        { slug: 'm-wide', displayName: 'Wide', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
        { slug: 'm-narrow', displayName: 'Narrow', efforts: ['low', 'medium'], defaultEffort: 'medium' },
      ] as never,
    });
    const res = await changeSessionModel(SID, 'm-narrow');
    expect(res).toEqual({ ok: true, changed: true });
    expect(useChatStore.getState().efforts[SID]).toBe('medium');
    expect(bridge.sessionSetEffort).toHaveBeenCalledWith(SID, 'medium');

    // 2. 底层存的是脏 override ('stale-xhigh')，界面兜底显示 'medium'，点选 'medium' 不得被误判 noop
    seedSession({ engine: 'codex', status: 'idle', modelId: 'm-narrow', effort: 'stale-xhigh' });
    bridge.sessionSetEffort.mockClear();
    const fixRes = await changeSessionEffort(SID, 'medium', { currentEffective: 'medium' });
    expect(fixRes).toEqual({ ok: true, changed: true });
    expect(bridge.sessionSetEffort).toHaveBeenCalledWith(SID, 'medium');
    expect(useChatStore.getState().efforts[SID]).toBe('medium');
  });

  it('DSH 默认模型经单档模型往返后恢复 settings 默认 Max 并写回会话元数据', async () => {
    seedSession({ engine: 'dsh', modelId: 'p/default', effort: 'max' });
    const dshCatalog = {
      models: [
        { slug: 'p/default', provider: 'p', model: 'default', efforts: ['off', 'high', 'max'], defaultEffort: 'high' },
        { slug: 'p/single', provider: 'p', model: 'single', efforts: ['high'], defaultEffort: 'high' },
      ],
      presets: [],
    };
    useChatStore.setState({
      dshCatalog,
      settings: {
        language: 'zh',
        engineDefaults: { dsh: { modelId: 'p/default', effort: 'max' } },
      } as never,
    });
    const pick = (modelId: string) => {
      const clampEffort = resolvePickedModelEfforts({
        engine: 'dsh',
        modelId,
        codexCatalog: [],
        ompCatalog: null,
        opencodeCatalog: null,
        dshCatalog,
        dshDefaultEffort: useChatStore.getState().settings?.engineDefaults?.dsh?.effort,
        piModels: [],
        antigravityModels: [],
        kimiModels: [],
      });
      return changeSessionModel(SID, modelId, { clampEffort });
    };

    await pick('p/single');
    await vi.waitFor(() => {
      expect(useChatStore.getState().efforts[SID]).toBeUndefined();
      expect(bridge.sessionSetEffort).toHaveBeenCalledWith(SID, null);
    });

    await pick('p/default');
    await vi.waitFor(() => {
      expect(useChatStore.getState().efforts[SID]).toBe('max');
      expect(useChatStore.getState().sessions.find((m) => m.id === SID)?.effort).toBe('max');
      expect(bridge.sessionSetEffort).toHaveBeenCalledWith(SID, 'max');
    });
  });

  it('P2-1: permissionMode default→auto(成且被覆盖)→yolo(败) 时通过 sessionList 对账收敛到 auto；过期对账不覆盖更新写入', async () => {
    seedSession({ engine: 'codex', status: 'idle', permissionMode: 'default' });
    const dAuto = deferred<PermissionMode>();
    const dYolo = deferred<PermissionMode>();
    bridge.sessionSetMode.mockImplementation((_sid: string, mode: PermissionMode) => {
      if (mode === 'auto') return dAuto.promise;
      if (mode === 'yolo') return dYolo.promise;
      return Promise.resolve(mode);
    });
    bridge.sessionList.mockResolvedValueOnce([{ id: SID, permissionMode: 'auto' }]);

    const pAuto = changeSessionPermissionMode(SID, 'auto');
    const pYolo = changeSessionPermissionMode(SID, 'yolo');

    dAuto.resolve('auto');
    await expect(pAuto).resolves.toEqual({ ok: true, changed: false });
    expect(useChatStore.getState().ui[SID]?.modes.current).toBe('default');

    dYolo.reject(new Error('yolo rejected'));
    await expect(pYolo).resolves.toEqual({ ok: false });
    expect(useChatStore.getState().sessions.find((m) => m.id === SID)?.permissionMode).toBe('auto');
    expect(useChatStore.getState().ui[SID]?.modes.current).toBe('auto');

    // 若对账请求 sessionList 在途期间发起第三次写入（default），过期 sessionList 结果必须丢弃
    const dFailYolo = deferred<PermissionMode>();
    const dList = deferred<SessionMeta[]>();
    bridge.sessionSetMode.mockImplementation((_sid: string, mode: PermissionMode) =>
      mode === 'yolo' ? dFailYolo.promise : Promise.resolve(mode),
    );
    bridge.sessionList.mockImplementationOnce(() => dList.promise);

    const pYolo2 = changeSessionPermissionMode(SID, 'yolo');
    dFailYolo.reject(new Error('yolo rejected again'));
    await vi.waitFor(() => expect(bridge.sessionList).toHaveBeenCalledTimes(2));

    const pDefault = changeSessionPermissionMode(SID, 'default');
    dList.resolve([{ id: SID, permissionMode: 'auto' } as SessionMeta]);
    await Promise.all([pYolo2, pDefault]);
    expect(useChatStore.getState().sessions.find((m) => m.id === SID)?.permissionMode).toBe('default');
    expect(useChatStore.getState().ui[SID]?.modes.current).toBe('default');
  });
});
