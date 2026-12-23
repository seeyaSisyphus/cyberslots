// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useI18nStore } from '../i18n';
import { zh } from '../i18n/zh';
import type { PermissionMode, SessionRuntimeView, SessionSummary } from '../rpc/protocol';
import { bumpRuntimePushGen, resetMobileRuntimeCursors } from '../store/remoteRuntimePush';
import { client, useRemoteStore } from '../store/remoteStore';
import {
  changeMobileEffort,
  changeMobileModel,
  changeMobilePermissionMode,
  changeMobileSubagentModel,
  resetMobileSettingControllerForTest,
} from './sessionSettingController';

const SID = 's-m-ctrl';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function seedState(opts?: {
  engine?: string;
  status?: SessionSummary['status'];
  model?: string;
  effort?: string;
  mode?: PermissionMode;
}): void {
  const engine = opts?.engine ?? 'codex';
  const status = opts?.status ?? 'idle';
  const model = opts?.model ?? 'm-1';
  const effort = opts?.effort ?? 'medium';
  const mode = opts?.mode ?? 'default';
  const rt: SessionRuntimeView = {
    models: { current: model, available: ['m-1', 'm-2'] },
    modes: { current: mode, available: ['default', 'auto', 'yolo'], planMode: false },
    thinking: { current: effort, available: ['low', 'medium', 'high'] },
  };
  useRemoteStore.setState({
    sessions: [{ id: SID, engine, status } as unknown as SessionSummary],
    runtimeBySession: { [SID]: rt },
    toast: null,
  });
}

let callSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  useI18nStore.setState({ locale: 'zh' });
  resetMobileRuntimeCursors();
  resetMobileSettingControllerForTest();
  seedState();
  callSpy = vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
    if (method === 'session.getRuntime') {
      return useRemoteStore.getState().runtimeBySession[SID];
    }
    return {};
  });
});

afterEach(() => {
  resetMobileRuntimeCursors();
  resetMobileSettingControllerForTest();
  vi.restoreAllMocks();
});

describe('mobile/sessionSettingController', () => {
  it('同值去重：model / non-followDefault effort 均不发 RPC 也不弹提示', async () => {
    const onToast = vi.fn();
    seedState({ engine: 'codex', status: 'running', model: 'm-1', effort: 'medium' });

    await expect(
      changeMobileModel({ sessionId: SID, engine: 'codex', modelId: 'm-1', currentModelId: 'm-1', onToast }),
    ).resolves.toEqual({ ok: true, changed: false });

    await expect(
      changeMobileEffort({ sessionId: SID, engine: 'codex', effort: 'medium', currentEffective: 'medium', onToast }),
    ).resolves.toEqual({ ok: true, changed: false });

    // 权限同档重选：P2-1 noop，不发 session.setMode 也不弹提示
    await expect(
      changeMobilePermissionMode({ sessionId: SID, engine: 'codex', from: 'default', to: 'default', busy: true, onToast }),
    ).resolves.toEqual({ ok: true, changed: false });

    expect(onToast).not.toHaveBeenCalled();
    expect(
      callSpy.mock.calls.filter(
        (args: unknown[]) => args[0] === 'session.setModel' || args[0] === 'session.setEffort' || args[0] === 'session.setMode',
      ),
    ).toHaveLength(0);
  });

  it('followDefault=true 选择首档（与显示值重合）仍下发 session.setEffort 并按忙碌态给提示', async () => {
    const onToast = vi.fn();
    seedState({ engine: 'claude', status: 'running', effort: '' });

    const res = await changeMobileEffort({
      sessionId: SID,
      engine: 'claude',
      effort: 'low',
      currentEffective: 'low',
      followDefault: true,
      onToast,
    });

    expect(res).toEqual({ ok: true, changed: true });
    expect(callSpy).toHaveBeenCalledWith('session.setEffort', { sessionId: SID, effort: 'low' }, 60_000);
    expect(onToast).toHaveBeenCalledWith(zh.settingEffectEffortNextTurn, { duration: 4500 });
  });

  it('model：8 引擎运行中均命中对应生效文案，idle 与 starting 均落「操作成功」', async () => {
    const hot = ['claude', 'omp', 'kimi', 'pi', 'antigravity', 'opencode', 'dsh'];
    const nextTurn = ['codex'];

    for (const engine of hot) {
      const onToast = vi.fn();
      seedState({ engine, status: 'running', model: 'm-1' });
      await changeMobileModel({ sessionId: SID, engine, modelId: 'm-2', currentModelId: 'm-1', onToast });
      expect(onToast, engine).toHaveBeenCalledWith(zh.settingEffectModelHot, { duration: 4500 });
    }

    for (const engine of nextTurn) {
      const onToast = vi.fn();
      seedState({ engine, status: 'awaiting', model: 'm-1' });
      await changeMobileModel({ sessionId: SID, engine, modelId: 'm-2', currentModelId: 'm-1', onToast });
      expect(onToast, engine).toHaveBeenCalledWith(zh.settingEffectModelNextTurn, { duration: 4500 });
    }

    for (const status of ['idle', 'starting'] as const) {
      const onToast = vi.fn();
      seedState({ engine: 'codex', status, model: 'm-1' });
      await changeMobileModel({ sessionId: SID, engine: 'codex', modelId: 'm-2', currentModelId: 'm-1', onToast });
      expect(onToast, status).toHaveBeenCalledWith(zh.success, undefined);
    }
  });

  it('Codex 以 RPC 返回的实际 hot 覆盖默认 next-turn 提示', async () => {
    const onToast = vi.fn();
    seedState({ engine: 'codex', status: 'running', model: 'm-1' });
    callSpy.mockResolvedValueOnce({ effect: 'hot' });

    await changeMobileModel({ sessionId: SID, engine: 'codex', modelId: 'm-2', currentModelId: 'm-1', onToast });

    expect(onToast).toHaveBeenCalledWith(zh.settingEffectModelHot, { duration: 4500 });
  });

  it('effort：全 8 引擎 running/awaiting 均弹 settingEffectEffortNextTurn（4500ms），兼容旧桌面 {} 返回并保护 stale seq 与 pushGen', async () => {
    const engines = ['codex', 'claude', 'kimi', 'omp', 'opencode', 'dsh', 'pi', 'antigravity'];
    for (const engine of engines) {
      const onToast = vi.fn();
      seedState({ engine, status: 'running', effort: 'low' });
      callSpy.mockResolvedValueOnce({});
      await changeMobileEffort({ sessionId: SID, engine, effort: 'high', currentEffective: 'low', onToast });
      expect(onToast, engine).toHaveBeenCalledWith(zh.settingEffectEffortNextTurn, { duration: 4500 });
      expect(useRemoteStore.getState().runtimeBySession[SID]?.thinking?.current).toBe('high');
    }

    // 并发 A -> B：A 失败不得覆盖 B 的最终结果与 toast，B 成功后才弹一次提示
    const onToast = vi.fn();
    seedState({ engine: 'codex', status: 'running', effort: 'low' });
    const d1 = deferred<unknown>();
    const d2 = deferred<unknown>();
    callSpy
      .mockImplementationOnce(() => d1.promise)
      .mockImplementationOnce(() => d2.promise);

    const pA = changeMobileEffort({ sessionId: SID, engine: 'codex', effort: 'medium', currentEffective: 'low', onToast });
    const pB = changeMobileEffort({ sessionId: SID, engine: 'codex', effort: 'high', currentEffective: 'medium', onToast });

    d1.reject(new Error('network blip'));
    await expect(pA).resolves.toMatchObject({ ok: false });
    expect(onToast).not.toHaveBeenCalled();

    d2.resolve({
      models: { current: 'm-1', available: ['m-1', 'm-2'] },
      modes: { current: 'default', available: ['default', 'auto', 'yolo'], planMode: false },
      thinking: { current: 'high', available: ['low', 'medium', 'high'] },
    });
    await expect(pB).resolves.toEqual({ ok: true, changed: true });
    expect(onToast).toHaveBeenCalledTimes(1);
    expect(onToast).toHaveBeenCalledWith(zh.settingEffectEffortNextTurn, { duration: 4500 });

    // expectedPushGen 护栏：RPC 在途期间推送代次前移 → 迟到旧响应不得覆盖新推送 runtime
    const onToastGen = vi.fn();
    seedState({ engine: 'codex', status: 'running', effort: 'low' });
    const dStale = deferred<unknown>();
    callSpy.mockImplementationOnce(() => dStale.promise);
    const pStale = changeMobileEffort({
      sessionId: SID,
      engine: 'codex',
      effort: 'medium',
      currentEffective: 'low',
      onToast: onToastGen,
    });
    bumpRuntimePushGen(SID);
    const pushedRt: SessionRuntimeView = {
      models: { current: 'm-1', available: ['m-1', 'm-2'] },
      modes: { current: 'default', available: ['default'], planMode: false },
      thinking: { current: 'high', available: ['low', 'medium', 'high'] },
    };
    useRemoteStore.getState().setRuntime(SID, pushedRt);
    dStale.resolve({});
    await pStale;
    expect(useRemoteStore.getState().runtimeBySession[SID]?.thinking?.current).toBe('high');

    // 单独失败：弹 failed 并触发 loadRuntime 对账
    const onToastErr = vi.fn();
    seedState({ engine: 'codex', status: 'running', effort: 'low' });
    const restored: SessionRuntimeView = {
      models: { current: 'm-1', available: ['m-1', 'm-2'] },
      modes: { current: 'default', available: ['default'], planMode: false },
      thinking: { current: 'low', available: ['low', 'medium', 'high'] },
    };
    callSpy.mockRejectedValueOnce(new Error('rpc fail')).mockResolvedValueOnce(restored);
    const errRes = await changeMobileEffort({
      sessionId: SID,
      engine: 'codex',
      effort: 'high',
      currentEffective: 'low',
      onToast: onToastErr,
    });
    expect(errRes.ok).toBe(false);
    expect(onToastErr).toHaveBeenCalledWith(zh.failed, undefined);
    await vi.waitFor(() => {
      expect(callSpy).toHaveBeenCalledWith('session.getRuntime', { sessionId: SID }, 60_000);
      expect(useRemoteStore.getState().runtimeBySession[SID]?.thinking?.current).toBe('low');
    });
  });

  it('permission：8 引擎忙碌切换命中对应文案，opencode/dsh 降回 default 走 live-pending，失败走 permissionSwitchFailed', async () => {
    const closeMenu = vi.fn();
    seedState({ engine: 'opencode', status: 'running', mode: 'auto' });
    const onToast = vi.fn();
    await changeMobilePermissionMode({
      sessionId: SID,
      engine: 'opencode',
      from: 'auto',
      to: 'default',
      closeMenu,
      onToast,
    });
    expect(closeMenu).toHaveBeenCalledTimes(1);
    expect(onToast).toHaveBeenCalledWith(zh.settingEffectPermLivePending, { duration: 4500 });

    const cases: Array<[string, PermissionMode, string]> = [
      ['codex', 'yolo', zh.settingEffectPermNextTurn],
      ['claude', 'yolo', zh.settingEffectPermLivePending],
      ['antigravity', 'auto', zh.settingEffectPermLivePending],
      ['kimi', 'yolo', zh.settingEffectPermLivePending],
      ['omp', 'yolo', zh.settingEffectPermOmpYolo],
      ['omp', 'auto', zh.settingEffectPermTurnEnd],
      ['opencode', 'auto', zh.settingEffectPermLive],
      ['dsh', 'yolo', zh.settingEffectPermLive],
      ['pi', 'default', zh.settingEffectPermNone],
    ];
    for (const [engine, to, expected] of cases) {
      const toastFn = vi.fn();
      const from: PermissionMode = to === 'default' ? 'auto' : 'default';
      seedState({ engine, status: 'running', mode: from });
      await changeMobilePermissionMode({ sessionId: SID, engine, from, to, busy: true, onToast: toastFn });
      expect(toastFn, `${engine}->${to}`).toHaveBeenCalledWith(expected, { duration: 4500 });
    }

    // starting 态不当作忙碌
    const toastStarting = vi.fn();
    seedState({ engine: 'codex', status: 'starting', mode: 'default' });
    await changeMobilePermissionMode({
      sessionId: SID,
      engine: 'codex',
      from: 'default',
      to: 'yolo',
      onToast: toastStarting,
    });
    expect(toastStarting).not.toHaveBeenCalled();

    // 失败提示 permissionSwitchFailed 并触发 loadRuntime 对账
    const toastErr = vi.fn();
    seedState({ engine: 'codex', status: 'running', mode: 'default' });
    const restoredModeRt: SessionRuntimeView = {
      models: { current: 'm-1', available: ['m-1', 'm-2'] },
      modes: { current: 'default', available: ['default', 'auto', 'yolo'], planMode: false },
      thinking: { current: 'medium', available: ['low', 'medium', 'high'] },
    };
    callSpy.mockRejectedValueOnce(new Error('rejected')).mockResolvedValueOnce(restoredModeRt);
    await changeMobilePermissionMode({
      sessionId: SID,
      engine: 'codex',
      from: 'default',
      to: 'yolo',
      busy: true,
      onToast: toastErr,
    });
    expect(toastErr).toHaveBeenCalledWith(zh.permissionSwitchFailed, undefined);
    await vi.waitFor(() => {
      expect(useRemoteStore.getState().runtimeBySession[SID]?.modes.current).toBe('default');
    });
  });

  it('P1-5/P2-1 permission：乐观更新 + 按会话串行 + 脏 getRuntime 形状不覆写 + 乱序不覆盖', async () => {
    // 1. 乐观更新与串行（A 较慢、B 紧随其后：B 必须等 A 完再下发，且仅 B 触发 getRuntime/toast）
    seedState({ engine: 'codex', status: 'running', mode: 'default' });
    const callLog: string[] = [];
    const dA = deferred<unknown>();
    const toastFn = vi.fn();
    callSpy.mockImplementation(async (method: string, params?: { mode?: PermissionMode }) => {
      callLog.push(`${method}:${params?.mode ?? ''}`);
      if (method === 'session.setMode' && params?.mode === 'auto') return dA.promise;
      if (method === 'session.getRuntime') return useRemoteStore.getState().runtimeBySession[SID];
      return {};
    });

    const pAuto = changeMobilePermissionMode({
      sessionId: SID,
      engine: 'codex',
      from: 'default',
      to: 'auto',
      busy: true,
      onToast: toastFn,
    });
    expect(useRemoteStore.getState().runtimeBySession[SID]?.modes.current).toBe('auto');

    const pYolo = changeMobilePermissionMode({
      sessionId: SID,
      engine: 'codex',
      from: 'auto',
      to: 'yolo',
      busy: true,
      onToast: toastFn,
    });
    expect(useRemoteStore.getState().runtimeBySession[SID]?.modes.current).toBe('yolo');
    expect(callLog).toEqual(['session.setMode:auto']); // B 串行排队等待 A

    dA.resolve({});
    await Promise.all([pAuto, pYolo]);
    expect(callLog).toEqual(['session.setMode:auto', 'session.setMode:yolo', 'session.getRuntime:']);
    expect(toastFn).toHaveBeenCalledTimes(1);
    expect(useRemoteStore.getState().runtimeBySession[SID]?.modes.current).toBe('yolo');

    // 2. session.getRuntime 返回畸形回包 {} 时不得破坏 store 既有 models/thinking
    seedState({ engine: 'codex', status: 'idle', mode: 'default', model: 'keep-m', effort: 'high' });
    callSpy.mockImplementation(async (method: string) => {
      if (method === 'session.getRuntime') return {};
      return {};
    });
    await changeMobilePermissionMode({ sessionId: SID, engine: 'codex', from: 'default', to: 'auto' });
    expect(useRemoteStore.getState().runtimeBySession[SID]?.models.current).toBe('keep-m');
    expect(useRemoteStore.getState().runtimeBySession[SID]?.thinking?.current).toBe('high');
    expect(useRemoteStore.getState().runtimeBySession[SID]?.modes.current).toBe('auto');
  });

  it('subagents：区分 sessionPending=true / false / 缺省及失败', async () => {
    const onToast = vi.fn();
    callSpy.mockResolvedValueOnce({ sessionPending: true, applyStatus: { engine: 'omp', pending: 0, degraded: false } });
    await changeMobileSubagentModel({ sessionId: SID, slug: 'scout', model: 'm-2', onToast });
    expect(onToast).toHaveBeenLastCalledWith('1 个对话执行结束后自动生效', undefined);

    callSpy.mockResolvedValueOnce({ sessionPending: false, applyStatus: { engine: 'omp', pending: 2, degraded: false } });
    await changeMobileSubagentModel({ sessionId: SID, slug: 'scout', model: 'm-2', onToast });
    expect(onToast).toHaveBeenLastCalledWith(zh.subagentAppliedNow, undefined);

    // P1-4：assumed / degraded / 历史 assumed+当帧缺省 均不得误报 subagentAppliedNow
    callSpy.mockResolvedValueOnce({
      sessionPending: false,
      applyStatus: { engine: 'claude', pending: 0, degraded: false, evidence: 'assumed' },
    });
    await changeMobileSubagentModel({ sessionId: SID, slug: 'scout', model: 'm-2', onToast });
    expect(onToast).toHaveBeenLastCalledWith(zh.success, undefined);

    callSpy.mockResolvedValueOnce({
      sessionPending: false,
      applyStatus: { engine: 'kimi', pending: 0, degraded: true },
    });
    await changeMobileSubagentModel({ sessionId: SID, slug: 'scout', model: 'm-2', onToast });
    expect(onToast).toHaveBeenLastCalledWith(zh.success, undefined);

    useRemoteStore.setState({ subagentApplyEvidence: { claude: 'assumed' } });
    callSpy.mockResolvedValueOnce({
      sessionPending: false,
      applyStatus: { engine: 'claude', pending: 0, degraded: false },
    });
    await changeMobileSubagentModel({ sessionId: SID, slug: 'scout', model: 'm-2', onToast });
    expect(onToast).toHaveBeenLastCalledWith(zh.success, undefined);
    useRemoteStore.setState({ subagentApplyEvidence: {} });

    callSpy.mockResolvedValueOnce({
      sessionPending: false,
      applyStatus: { engine: 'claude', pending: 0, degraded: false, evidence: 'ack' },
    });
    await changeMobileSubagentModel({ sessionId: SID, slug: 'scout', model: 'm-2', onToast });
    expect(onToast).toHaveBeenLastCalledWith(zh.subagentAppliedNow, undefined);

    // P2-2：reverted=true 即使带 evidence='ack' 也不得误报 subagentAppliedNow
    callSpy.mockResolvedValueOnce({
      sessionPending: false,
      applyStatus: { engine: 'claude', pending: 0, degraded: false, evidence: 'ack', reverted: true },
    });
    await changeMobileSubagentModel({ sessionId: SID, slug: 'scout', model: 'm-2', engine: 'claude', onToast });
    expect(onToast).toHaveBeenLastCalledWith(zh.success, undefined);

    // sessionPending=false 但缺失或畸形 applyStatus 时走保守成功文案，不得误报 subagentAppliedNow
    callSpy.mockResolvedValueOnce({ sessionPending: false });
    await changeMobileSubagentModel({ sessionId: SID, slug: 'scout', model: 'm-2', onToast });
    expect(onToast).toHaveBeenLastCalledWith(zh.success, undefined);

    useRemoteStore.setState({ subagentApplyEvidence: { claude: 'assumed' } });
    callSpy.mockResolvedValueOnce({ sessionPending: false, applyStatus: { engine: '' } });
    await changeMobileSubagentModel({ sessionId: SID, slug: 'scout', model: 'm-2', engine: 'claude', onToast });
    expect(onToast).toHaveBeenLastCalledWith(zh.success, undefined);
    useRemoteStore.setState({ subagentApplyEvidence: {} });

    callSpy.mockResolvedValueOnce({});
    await changeMobileSubagentModel({ sessionId: SID, slug: 'scout', model: 'm-2', onToast });
    expect(onToast).toHaveBeenLastCalledWith(zh.success, undefined);

    callSpy.mockRejectedValueOnce(new Error('boom'));
    const failRes = await changeMobileSubagentModel({ sessionId: SID, slug: 'scout', model: 'm-2', onToast });
    expect(failRes.ok).toBe(false);
    expect(onToast).toHaveBeenLastCalledWith(zh.failed, undefined);
  });

  it('P1-6：mobile model 串行写链按序下发且 m2 在途时跳过过期 m3 直奔 m4', async () => {
    seedState({ engine: 'codex', status: 'running', model: 'm-1' });
    const dM2 = deferred<Record<string, never>>();
    const dM4 = deferred<Record<string, never>>();
    const sentModels: string[] = [];

    callSpy.mockImplementation(async (method: string, params?: unknown) => {
      if (method === 'session.setModel') {
        const modelId = (params as { modelId: string }).modelId;
        sentModels.push(modelId);
        if (modelId === 'm-2') return dM2.promise;
        if (modelId === 'm-4') return dM4.promise;
      }
      if (method === 'session.getRuntime') {
        return {
          models: { current: 'm-2', available: ['m-1', 'm-2', 'm-3', 'm-4'] },
          modes: { current: 'default', available: ['default', 'auto', 'yolo'], planMode: false },
          thinking: { current: 'medium', available: ['low', 'medium', 'high'] },
        } satisfies SessionRuntimeView;
      }
      return {};
    });

    const p2 = changeMobileModel({ sessionId: SID, engine: 'codex', modelId: 'm-2', currentModelId: 'm-1' });
    const p3 = changeMobileModel({ sessionId: SID, engine: 'codex', modelId: 'm-3', currentModelId: 'm-2' });
    const p4 = changeMobileModel({ sessionId: SID, engine: 'codex', modelId: 'm-4', currentModelId: 'm-3' });

    expect(sentModels).toEqual(['m-2']);
    dM2.resolve({});
    await Promise.all([p2, p3]);
    await vi.waitFor(() => expect(sentModels).toEqual(['m-2', 'm-4']));

    dM4.reject(new Error('m4 failed'));
    const r4 = await p4;
    await vi.waitFor(() =>
      expect(useRemoteStore.getState().runtimeBySession[SID]?.models?.current).toBe('m-2'),
    );
    expect(r4.ok).toBe(false);
  });

  it('P2-2/P2-1：effort 收到残缺或畸形 runtime（含 thinking/planMode/非字符串数组）时走 isValidRuntimeView 保留完整运行态', async () => {
    const malformedPayloads: unknown[] = [
      { models: {} },
      { models: { current: 'x', available: ['x'] }, modes: { current: 'auto', available: ['auto'], planMode: 'no' } },
      { models: { current: 'x', available: ['x'] }, modes: { current: 'auto', available: ['auto'], planMode: false }, thinking: { current: 123, available: ['high'] } },
      { models: { current: 'x', available: ['x'] }, modes: { current: 'auto', available: ['auto'], planMode: false }, thinking: { current: 'high', available: [123] } },
      { models: { current: 'x', available: [123] }, modes: { current: 'auto', available: ['auto'], planMode: false } },
    ];
    for (const bad of malformedPayloads) {
      seedState({ engine: 'codex', status: 'idle', model: 'm-1', effort: 'low', mode: 'auto' });
      callSpy.mockImplementation(async (method: string) => {
        if (method === 'session.setEffort') return bad;
        return {};
      });

      const res = await changeMobileEffort({
        sessionId: SID,
        engine: 'codex',
        effort: 'high',
        currentEffective: 'low',
      });
      expect(res).toEqual({ ok: true, changed: true });
      const rt = useRemoteStore.getState().runtimeBySession[SID];
      expect(rt?.models).toEqual({ current: 'm-1', available: ['m-1', 'm-2'] });
      expect(rt?.modes).toEqual({ current: 'auto', available: ['default', 'auto', 'yolo'], planMode: false });
      expect(rt?.thinking).toEqual({ current: 'high', available: ['low', 'medium', 'high'] });
    }
  });
});
