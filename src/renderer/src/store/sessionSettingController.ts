/**
 * sessionSettingController — 桌面端运行期会话设置切换的唯一用户动作控制器。
 *
 * 职责边界：
 *   - 收口 model / effort / permission / subagents 四类设置的用户交互写动作；
 *   - 统一负责同值去重、点击时刻冻结生效决策（`@shared/settingSwitchEffect`）、
 *     写入被主进程接受后按需弹出 `SettingEffectToast`、以及 effort 写入失败对账；
 *   - 内部非交互写路径（水合回填、切模型附带思考档收敛）通过 `notify: false` 或底层
 *     store action 走，不触发提示。
 */

import { resolveCodexCatalogForSession } from '@shared/codexProvider';
import { stripIpcError } from '@shared/ipcError';
import {
  isSettingEffectBusy,
  resolveSettingEffectDecision,
  withActualModelSwitchEffect,
} from '@shared/settingSwitchEffect';
import type { PermissionMode } from '@shared/types';
import { resolvePickedModelEfforts } from '../effort';
import { translate } from '../i18n';
import { antigravityModelsForSession } from './antigravityCatalogLoader';
import { useChatStore } from './chatStore';
import { enqueueEffortWrite } from './chatStoreRuntime';
import { getEngineConfigsSnapshot } from './engineConfigsSnapshot';
import {
  applySessionModeSwitch,
  applySessionModelSwitchDetailed,
  applySessionSubagentSwitch,
} from './chatStoreSessionActions';
import { showToast } from './toastStore';

export type SettingChangeResult =
  | { readonly ok: true; readonly changed: boolean }
  | { readonly ok: false; readonly error: unknown };

export interface ClampEffortOnModelChange {
  readonly domainKnown: boolean;
  readonly newOptions: readonly string[];
  readonly defaultEffort?: string;
  readonly restoreDefaultWhenEmpty?: boolean;
}

const effortSeqBySession = new Map<string, number>();
const permissionSeqBySession = new Map<string, number>();
const permissionWriteChains = new Map<string, Promise<unknown>>();
const pendingTargetModeBySession = new Map<string, PermissionMode>();

export function resetSessionSettingControllerForTest(): void {
  effortSeqBySession.clear();
  permissionSeqBySession.clear();
  permissionWriteChains.clear();
  pendingTargetModeBySession.clear();
}

function enqueueKeyedChain<T>(
  chains: Map<string, Promise<unknown>>,
  key: string,
  task: () => Promise<T>,
): Promise<T> {
  const prev = chains.get(key);
  const run = prev ? prev.catch(() => undefined).then(task) : task();
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  chains.set(key, tail);
  void tail.finally(() => {
    if (chains.get(key) === tail) {
      chains.delete(key);
    }
  });
  return run;
}

function writeEffortStateLocal(sessionId: string, effort: string | undefined): void {
  useChatStore.setState((s) => {
    const efforts = { ...s.efforts };
    if (effort) efforts[sessionId] = effort;
    else delete efforts[sessionId];
    return {
      efforts,
      sessions: s.sessions.map((m) => (m.id === sessionId ? { ...m, effort } : m)),
    };
  });
}

async function reconcileEffortOnError(
  sessionId: string,
  seq: number,
  fallbackEffort: string | undefined,
): Promise<void> {
  let reconciled = false;
  try {
    const list = await window.cyberslots.sessionList?.();
    if (Array.isArray(list) && effortSeqBySession.get(sessionId) === seq) {
      const authMeta = list.find((m) => m.id === sessionId);
      const authEffort = authMeta?.effort?.trim() ? authMeta.effort : undefined;
      writeEffortStateLocal(sessionId, authEffort);
      reconciled = true;
    }
  } catch {
    /* sessionList 不可用时回落恢复本次变更前的值 */
  }
  if (!reconciled && effortSeqBySession.get(sessionId) === seq) {
    writeEffortStateLocal(sessionId, fallbackEffort);
  }
}

async function writeEffortWithSeq(
  sessionId: string,
  next: string | undefined,
): Promise<{ ok: boolean; error?: unknown; isLatest: boolean }> {
  const st = useChatStore.getState();
  const meta = st.sessions.find((m) => m.id === sessionId);
  const prevStoredRaw = st.efforts[sessionId] ?? meta?.effort;
  const prevStored = prevStoredRaw?.trim() ? prevStoredRaw.trim() : undefined;
  const seq = (effortSeqBySession.get(sessionId) ?? 0) + 1;
  effortSeqBySession.set(sessionId, seq);

  writeEffortStateLocal(sessionId, next);
  const writeRes = await enqueueEffortWrite(sessionId, next);
  if (effortSeqBySession.get(sessionId) !== seq) {
    return { ok: writeRes.ok, error: writeRes.error, isLatest: false };
  }
  if (!writeRes.ok) {
    showToast({
      message: translate('switchEffortFailed', { msg: stripIpcError(writeRes.error) }),
      kind: 'warn',
    });
    await reconcileEffortOnError(sessionId, seq, prevStored);
  }
  return { ok: writeRes.ok, error: writeRes.error, isLatest: true };
}

function resolveClampForModel(sessionId: string, modelId: string): ClampEffortOnModelChange {
  const st = useChatStore.getState();
  const meta = st.sessions.find((m) => m.id === sessionId);
  if (!meta || !modelId) return { domainKnown: false, newOptions: [] };
  const ui = st.ui[sessionId];
  const sessionCodex = resolveCodexCatalogForSession({
    engine: meta.engine,
    sessionProviderId: meta.codexProviderId,
    codexSnap: getEngineConfigsSnapshot()?.codex,
    codexProviderCatalogs: st.codexProviderCatalogs,
    globalCatalog: st.codexCatalog,
    globalDefaultEffort: st.codexDefaultEffort,
    globalDefaultModel: st.codexDefaultModel,
  });
  return resolvePickedModelEfforts({
    engine: meta.engine,
    modelId,
    codexCatalog: sessionCodex.catalog,
    codexDefaultEffort: sessionCodex.defaultEffort,
    codexCatalogReady: sessionCodex.catalogReady,
    ompCatalog: st.ompCatalog,
    opencodeCatalog: st.opencodeCatalog,
    dshCatalog: st.dshCatalog,
    dshDefaultEffort: st.settings?.engineDefaults?.dsh?.effort,
    piModels: st.piModels,
    antigravityModels: antigravityModelsForSession(st, meta.antigravityAccountSlot),
    kimiCatalog: ui?.models.catalog,
    kimiModels: st.kimiModels,
    ompThinking: ui?.thinking,
  });
}

function applyModelEffortClamp(sessionId: string, clamp: ClampEffortOnModelChange): void {
  if (!clamp.domainKnown) return;
  const st = useChatStore.getState();
  const cur = st.efforts[sessionId];
  if (clamp.newOptions.length < 2) {
    if (cur) void writeEffortWithSeq(sessionId, undefined);
  } else if (cur && !clamp.newOptions.includes(cur)) {
    const next =
      clamp.defaultEffort && clamp.newOptions.includes(clamp.defaultEffort)
        ? clamp.defaultEffort
        : clamp.newOptions[clamp.newOptions.length - 1]!;
    void writeEffortWithSeq(sessionId, next);
  } else if (
    !cur &&
    clamp.restoreDefaultWhenEmpty &&
    clamp.defaultEffort &&
    clamp.newOptions.includes(clamp.defaultEffort)
  ) {
    void writeEffortWithSeq(sessionId, clamp.defaultEffort);
  }
}

export async function changeSessionModel(
  sessionId: string,
  modelId: string,
  opts?: {
    readonly notify?: boolean;
    readonly clampEffort?: ClampEffortOnModelChange;
  },
): Promise<SettingChangeResult> {
  const st = useChatStore.getState();
  const meta = st.sessions.find((m) => m.id === sessionId);
  const curEffective = st.ui[sessionId]?.models.current || meta?.modelId || '';
  if (modelId === curEffective) {
    return { ok: true, changed: false };
  }
  const decision = resolveSettingEffectDecision({
    request: { axis: 'model', engine: meta?.engine },
    changed: true,
    busy: isSettingEffectBusy(meta?.status),
  });
  const outcome = await applySessionModelSwitchDetailed(
    useChatStore.setState,
    useChatStore.getState,
    modelId,
    sessionId,
  );
  if (!outcome.ok) {
    if (outcome.reconciledModel) {
      applyModelEffortClamp(sessionId, resolveClampForModel(sessionId, outcome.reconciledModel));
    }
    return { ok: false, error: undefined };
  }
  applyModelEffortClamp(sessionId, opts?.clampEffort ?? resolveClampForModel(sessionId, modelId));
  if (opts?.notify !== false && decision.shouldNotifyEffect) {
    useChatStore.getState().raiseSettingEffectNotice(meta?.engine, 'model', {
      sessionId,
      effect: withActualModelSwitchEffect(decision.effect, outcome.effect),
    });
  }
  return { ok: true, changed: true };
}

export async function changeSessionEffort(
  sessionId: string,
  effort: string | null,
  opts?: {
    readonly notify?: boolean;
    readonly currentEffective?: string;
    readonly followDefault?: boolean;
  },
): Promise<SettingChangeResult> {
  const st = useChatStore.getState();
  const meta = st.sessions.find((m) => m.id === sessionId);
  const next = effort?.trim() ? effort.trim() : undefined;
  const prevStoredRaw = st.efforts[sessionId] ?? meta?.effort;
  const prevStored = prevStoredRaw?.trim() ? prevStoredRaw.trim() : undefined;
  const effectiveBefore =
    next === undefined
      ? prevStored
      : opts?.followDefault
        ? undefined
        : (opts?.currentEffective?.trim() || prevStored);

  // 必须同时满足「展示值重合」且「底层已存档重合」，避免旧 model 残留/脏 override 覆盖真实值时误判 noop。
  if (next === effectiveBefore && next === prevStored) {
    return { ok: true, changed: false };
  }

  const decision = resolveSettingEffectDecision({
    request: { axis: 'effort', engine: meta?.engine },
    changed: true,
    busy: isSettingEffectBusy(meta?.status),
  });

  const writeRes = await writeEffortWithSeq(sessionId, next);
  if (!writeRes.isLatest) {
    return writeRes.ok ? { ok: true, changed: true } : { ok: false, error: writeRes.error };
  }
  if (!writeRes.ok) {
    return { ok: false, error: writeRes.error };
  }

  if (opts?.notify !== false && decision.shouldNotifyEffect) {
    useChatStore.getState().raiseSettingEffectNotice(meta?.engine, 'effort', {
      sessionId,
      effect: decision.effect,
    });
  }
  return { ok: true, changed: true };
}

export async function changeSessionPermissionMode(
  sessionId: string,
  mode: PermissionMode,
  opts?: { readonly notify?: boolean },
): Promise<SettingChangeResult> {
  const st = useChatStore.getState();
  const meta = st.sessions.find((m) => m.id === sessionId);
  const curMode = st.ui[sessionId]?.modes.current ?? meta?.permissionMode ?? 'default';
  const effectiveCur = permissionWriteChains.has(sessionId)
    ? pendingTargetModeBySession.get(sessionId) ?? curMode
    : curMode;
  if (mode === effectiveCur) {
    return { ok: true, changed: false };
  }
  const busyAtClick = isSettingEffectBusy(meta?.status);
  const seq = (permissionSeqBySession.get(sessionId) ?? 0) + 1;
  permissionSeqBySession.set(sessionId, seq);
  pendingTargetModeBySession.set(sessionId, mode);
  const isCurrent = (): boolean => permissionSeqBySession.get(sessionId) === seq;

  const res = await enqueueKeyedChain(permissionWriteChains, sessionId, async () => {
    if (!isCurrent()) return { ok: true as const, effective: mode, stale: true };
    try {
      return await applySessionModeSwitch(useChatStore.setState, useChatStore.getState, mode, sessionId, { isCurrent });
    } finally {
      if (isCurrent() && pendingTargetModeBySession.get(sessionId) === mode) {
        pendingTargetModeBySession.delete(sessionId);
      }
    }
  });
  if (!isCurrent() || ('stale' in res && res.stale)) {
    return res.ok ? { ok: true, changed: false } : { ok: false, error: undefined };
  }
  if (!res.ok) {
    return { ok: false, error: undefined };
  }
  if (res.effective === effectiveCur) {
    return { ok: true, changed: false };
  }
  const decision = resolveSettingEffectDecision({
    request: { axis: 'permission', engine: meta?.engine, to: res.effective },
    changed: true,
    busy: busyAtClick,
  });
  if (opts?.notify !== false && decision.shouldNotifyEffect) {
    useChatStore.getState().raiseSettingEffectNotice(meta?.engine, 'permission', {
      sessionId,
      effect: decision.effect,
    });
  }
  return { ok: true, changed: true };
}

export async function changeSessionSubagentModel(
  sessionId: string,
  slug: string,
  model: string,
): Promise<SettingChangeResult> {
  const meta = useChatStore.getState().sessions.find((m) => m.id === sessionId);
  if (!meta) return { ok: false, error: new Error('Session not found') };
  const cur = meta.subagentOverrides?.[meta.engine]?.[slug] ?? 'inherit';
  if (cur === model) {
    return { ok: true, changed: false };
  }
  const res = await applySessionSubagentSwitch(
    useChatStore.setState,
    useChatStore.getState,
    sessionId,
    slug,
    model,
  );
  return res.ok ? { ok: true, changed: true } : { ok: false, error: res.error };
}
