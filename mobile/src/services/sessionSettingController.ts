/**
 * sessionSettingController — 手机端运行期会话设置切换的唯一控制与 RPC 单写出口。
 *
 * 收口 `model` / `effort` / `permission` / `subagents` 四类设置写动作：
 *   - 统一经 `@shared/settingSwitchEffect` 在点击时刻冻结生效判定与忙碌判据；
 *   - 按 `${sessionId}:${axis}` 维护递增序号防并发乱序，effort 额外按会话串行排空；
 *   - 写后刷新 runtime 严格携带 `expectedPushGen` 护栏（防旧拉取覆盖新推送）。
 */

import {
  isSettingEffectBusy,
  resolveSettingEffectDecision,
  withActualModelSwitchEffect,
  type EffortSwitchEffect,
  type ModelSwitchEffect,
  type PermissionSwitchEffect,
} from '@shared/settingSwitchEffect';
import { normalizeSubagentApplyStatus } from '@shared/subagentApply';

import { translate, type MobileMsgKey } from '../i18n';
import type { PermissionMode, SessionRuntimeView, SubagentApplyStatus } from '../rpc/protocol';
import { getRuntimePushGen } from '../store/remoteRuntimePush';
import { client, loadRuntime, useRemoteStore } from '../store/remoteStore';

export type MobileToastFn = (msg: string, opts?: { duration?: number }) => void;

export type MobileSettingChangeResult =
  | { readonly ok: true; readonly changed: boolean }
  | { readonly ok: false; readonly error: unknown };

const SETTING_EFFECT_TOAST_MS = 4500;

const EFFORT_EFFECT_KEYS: Record<EffortSwitchEffect, MobileMsgKey> = {
  'next-turn': 'settingEffectEffortNextTurn',
};

const MODEL_EFFECT_KEYS: Record<ModelSwitchEffect, MobileMsgKey> = {
  hot: 'settingEffectModelHot',
  'next-turn': 'settingEffectModelNextTurn',
};

const PERM_EFFECT_KEYS: Record<PermissionSwitchEffect, MobileMsgKey> = {
  live: 'settingEffectPermLive',
  'live-pending': 'settingEffectPermLivePending',
  'omp-yolo': 'settingEffectPermOmpYolo',
  'turn-end': 'settingEffectPermTurnEnd',
  'next-turn': 'settingEffectPermNextTurn',
  none: 'settingEffectPermNone',
};

const seqByKey = new Map<string, number>();
const modelWriteChains = new Map<string, Promise<void>>();
const effortWriteChains = new Map<string, Promise<void>>();
const permissionWriteChains = new Map<string, Promise<void>>();

export function resetMobileSettingControllerForTest(): void {
  seqByKey.clear();
  modelWriteChains.clear();
  effortWriteChains.clear();
  permissionWriteChains.clear();
}

function enqueueSessionWrite<T>(
  chains: Map<string, Promise<void>>,
  sessionId: string,
  task: () => Promise<T>,
): Promise<T> {
  const prevChain = chains.get(sessionId);
  const runWrite = prevChain ? prevChain.then(task) : task();
  const tail = runWrite.then(
    () => undefined,
    () => undefined,
  );
  chains.set(sessionId, tail);
  void tail.finally(() => {
    if (chains.get(sessionId) === tail) {
      chains.delete(sessionId);
    }
  });
  return runWrite;
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((item) => typeof item === 'string');
}

function isValidRuntimeView(v: unknown): v is SessionRuntimeView {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const r = v as Record<string, unknown>;
  const models = r.models;
  const modes = r.modes;
  const thinking = r.thinking;
  if (!models || typeof models !== 'object' || Array.isArray(models)) return false;
  if (!modes || typeof modes !== 'object' || Array.isArray(modes)) return false;
  const modelsRec = models as Record<string, unknown>;
  const modesRec = modes as Record<string, unknown>;
  if (typeof modelsRec.current !== 'string' || !isStringArray(modelsRec.available)) return false;
  if (
    typeof modesRec.current !== 'string' ||
    !isStringArray(modesRec.available) ||
    typeof modesRec.planMode !== 'boolean'
  ) {
    return false;
  }
  if (thinking !== undefined) {
    if (!thinking || typeof thinking !== 'object' || Array.isArray(thinking)) return false;
    const thRec = thinking as Record<string, unknown>;
    if (typeof thRec.current !== 'string' || !isStringArray(thRec.available)) return false;
    if (thRec.model !== undefined && typeof thRec.model !== 'string') return false;
  }
  return true;
}

function nextSeq(sessionId: string, axis: string): { key: string; seq: number } {
  const key = `${sessionId}:${axis}`;
  const seq = (seqByKey.get(key) ?? 0) + 1;
  seqByKey.set(key, seq);
  return { key, seq };
}

function resolveBusy(sessionId: string, explicitBusy?: boolean): boolean {
  const status = useRemoteStore.getState().sessions.find((m) => m.id === sessionId)?.status;
  return isSettingEffectBusy(status, explicitBusy);
}

function emitToast(onToast: MobileToastFn | undefined, msg: string, opts?: { duration?: number }): void {
  if (onToast) onToast(msg, opts);
  else useRemoteStore.getState().showToast(msg, opts);
}

function reconcileRuntime(sessionId: string): void {
  const expectedPushGen = getRuntimePushGen(sessionId);
  void loadRuntime(sessionId)
    .then((v) => useRemoteStore.getState().setRuntime(sessionId, v, { expectedPushGen }))
    .catch(() => undefined);
}

export async function changeMobileModel(args: {
  sessionId: string;
  engine: string | undefined;
  modelId: string;
  currentModelId?: string;
  busy?: boolean;
  onToast?: MobileToastFn;
}): Promise<MobileSettingChangeResult> {
  const { sessionId, engine, modelId, currentModelId, busy, onToast } = args;
  if (currentModelId !== undefined && modelId === currentModelId) {
    return { ok: true, changed: false };
  }
  const decision = resolveSettingEffectDecision({
    request: { axis: 'model', engine },
    changed: true,
    busy: resolveBusy(sessionId, busy),
  });
  const { key, seq } = nextSeq(sessionId, 'model');

  const store = useRemoteStore.getState();
  const prev = store.runtimeBySession[sessionId];
  if (prev?.models) {
    store.setRuntime(sessionId, { ...prev, models: { ...prev.models, current: modelId } });
  }

  const runWrite = enqueueSessionWrite(modelWriteChains, sessionId, async () => {
    if (seqByKey.get(key) !== seq) return undefined;
    return client.call<{ effect?: ModelSwitchEffect }>('session.setModel', { sessionId, modelId }, 60_000);
  });

  try {
    const writeResult = await runWrite;
    if (seqByKey.get(key) !== seq) {
      return { ok: true, changed: true };
    }
    if (decision.shouldNotifyEffect && decision.effect.axis === 'model') {
      const effect = withActualModelSwitchEffect(decision.effect, writeResult?.effect);
      emitToast(onToast, translate(MODEL_EFFECT_KEYS[effect.timing]), {
        duration: SETTING_EFFECT_TOAST_MS,
      });
    } else {
      emitToast(onToast, translate('success'));
    }
    return { ok: true, changed: true };
  } catch (err) {
    if (seqByKey.get(key) === seq) {
      emitToast(onToast, translate('failed'));
      reconcileRuntime(sessionId);
    }
    return { ok: false, error: err };
  }
}

export async function changeMobileEffort(args: {
  sessionId: string;
  engine: string | undefined;
  effort: string;
  currentEffective?: string;
  followDefault?: boolean;
  busy?: boolean;
  onToast?: MobileToastFn;
}): Promise<MobileSettingChangeResult> {
  const { sessionId, engine, effort, currentEffective, followDefault, busy, onToast } = args;
  if (!followDefault && currentEffective !== undefined && effort === currentEffective) {
    return { ok: true, changed: false };
  }
  const decision = resolveSettingEffectDecision({
    request: { axis: 'effort', engine },
    changed: true,
    busy: resolveBusy(sessionId, busy),
  });
  const { key, seq } = nextSeq(sessionId, 'effort');

  const expectedPushGen = getRuntimePushGen(sessionId);
  const storeBefore = useRemoteStore.getState();
  const prev = storeBefore.runtimeBySession[sessionId];
  if (prev?.thinking) {
    storeBefore.setRuntime(sessionId, {
      ...prev,
      thinking: { ...prev.thinking, current: effort },
    });
  }

  const startWrite = async (): Promise<void> => {
    if (seqByKey.get(key) !== seq) return;
    const v = await client.call<SessionRuntimeView | Record<string, unknown>>(
      'session.setEffort',
      { sessionId, effort },
      60_000,
    );
    if (seqByKey.get(key) !== seq) return;
    const latestStore = useRemoteStore.getState();
    if (isValidRuntimeView(v)) {
      latestStore.setRuntime(sessionId, v, { expectedPushGen });
    } else {
      const old = latestStore.runtimeBySession[sessionId];
      if (old) {
        latestStore.setRuntime(
          sessionId,
          {
            ...old,
            thinking: old.thinking ? { ...old.thinking, current: effort } : old.thinking,
          },
          { expectedPushGen },
        );
      }
    }
  };
  const runWrite = enqueueSessionWrite(effortWriteChains, sessionId, startWrite);

  try {
    await runWrite;
    if (seqByKey.get(key) === seq) {
      if (decision.shouldNotifyEffect && decision.effect.axis === 'effort') {
        emitToast(onToast, translate(EFFORT_EFFECT_KEYS[decision.effect.timing]), {
          duration: SETTING_EFFECT_TOAST_MS,
        });
      } else {
        emitToast(onToast, translate('success'));
      }
    }
    return { ok: true, changed: true };
  } catch (err) {
    if (seqByKey.get(key) === seq) {
      emitToast(onToast, translate('failed'));
      reconcileRuntime(sessionId);
    }
    return { ok: false, error: err };
  }
}

export async function changeMobilePermissionMode(args: {
  sessionId: string;
  engine: string | undefined;
  from: PermissionMode;
  to: PermissionMode;
  busy?: boolean;
  closeMenu?: () => void;
  onToast?: MobileToastFn;
}): Promise<MobileSettingChangeResult> {
  const { sessionId, engine, from, to, busy, closeMenu, onToast } = args;
  closeMenu?.();
  if (to === from) {
    return { ok: true, changed: false };
  }
  const decision = resolveSettingEffectDecision({
    request: { axis: 'permission', engine, to },
    changed: true,
    busy: resolveBusy(sessionId, busy),
  });
  const { key, seq } = nextSeq(sessionId, 'permission');

  const storeBefore = useRemoteStore.getState();
  const prev = storeBefore.runtimeBySession[sessionId];
  if (prev?.modes) {
    storeBefore.setRuntime(sessionId, {
      ...prev,
      modes: { ...prev.modes, current: to },
    });
  }

  const runWrite = enqueueSessionWrite(permissionWriteChains, sessionId, async () => {
    if (seqByKey.get(key) !== seq) return;
    await client.call('session.setMode', { sessionId, mode: to }, 60_000);
    if (seqByKey.get(key) !== seq) return;
    const expectedPushGen = getRuntimePushGen(sessionId);
    const v = await client.call('session.getRuntime', { sessionId }, 60_000);
    if (seqByKey.get(key) !== seq) return;
    if (isValidRuntimeView(v)) {
      useRemoteStore.getState().setRuntime(sessionId, v, { expectedPushGen });
    } else {
      const old = useRemoteStore.getState().runtimeBySession[sessionId];
      if (old?.modes) {
        useRemoteStore.getState().setRuntime(
          sessionId,
          { ...old, modes: { ...old.modes, current: to } },
          { expectedPushGen },
        );
      }
    }
  });

  try {
    await runWrite;
    // 空闲态不弹：与桌面同口径，不打扰用户（SessionPage.permissionModes 锚点）。
    if (seqByKey.get(key) === seq && decision.shouldNotifyEffect && decision.effect.axis === 'permission') {
      emitToast(onToast, translate(PERM_EFFECT_KEYS[decision.effect.timing]), {
        duration: SETTING_EFFECT_TOAST_MS,
      });
    }
    return { ok: true, changed: true };
  } catch (err) {
    if (seqByKey.get(key) === seq) {
      emitToast(onToast, translate('permissionSwitchFailed'));
      reconcileRuntime(sessionId);
    }
    return { ok: false, error: err };
  }
}

export async function changeMobileSubagentModel(args: {
  sessionId: string;
  slug: string;
  model: string;
  engine?: string;
  onToast?: MobileToastFn;
}): Promise<MobileSettingChangeResult> {
  const { sessionId, slug, model, engine, onToast } = args;
  try {
    const res = await client.call<{ applyStatus?: SubagentApplyStatus; sessionPending?: boolean }>(
      'session.setSubagentModel',
      { sessionId, slug, model },
      60_000,
    );
    const normalized = normalizeSubagentApplyStatus<string>(res?.applyStatus);
    const storeState = useRemoteStore.getState();
    const resolvedEngine =
      normalized?.engine ?? engine ?? storeState.sessions.find((m) => m.id === sessionId)?.engine;
    const effectiveEvidence =
      normalized?.evidence ?? (resolvedEngine ? storeState.subagentApplyEvidence[resolvedEngine] : undefined);
    // applyStatus 缺失/畸形时（normalized === null）采用保守成功文案，绝不谎报「已生效」；
    // 历史或当前 assumed / degraded 同样禁止输出 subagentAppliedNow。
    const canAnnounceAppliedNow =
      res?.sessionPending === false &&
      normalized !== null &&
      normalized.reverted !== true &&
      normalized.degraded !== true &&
      effectiveEvidence !== 'assumed';
    if (res?.sessionPending === true) {
      const n = Math.max(1, normalized?.pending ?? 1);
      emitToast(onToast, translate('subagentApplyPending', { n }));
    } else if (canAnnounceAppliedNow) {
      emitToast(onToast, translate('subagentAppliedNow'));
    } else {
      emitToast(onToast, translate('success'));
    }
    return { ok: true, changed: true };
  } catch (err) {
    emitToast(onToast, translate('failed'));
    return { ok: false, error: err };
  }
}
