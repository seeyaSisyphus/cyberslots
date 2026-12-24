/**
 * dshReadOnlyPolicy — DSH 只读分支的纯策略判定。
 *
 * 把投递前断言、只读投影漂移、回声漂移与权限 preset 映射从 `DshAdapter`
 * 主文件下沉为无副作用纯函数，保持适配器体量预算并让边界条件可直接单测。
 */

import type { PermissionMode } from '@shared/types';

export type DshReadOnlyAbortedResult = {
  enforcement: 'os-sandbox';
  active: false;
  toolMode: 'read-only-tools';
  detail: string;
};

export interface DshReadOnlyAbortedInput {
  disposed: boolean;
  readOnlySettlementFailed: boolean;
}

export function dshReadOnlyAbortedResult(input: DshReadOnlyAbortedInput): DshReadOnlyAbortedResult | undefined {
  if (input.disposed) {
    return { enforcement: 'os-sandbox', active: false, toolMode: 'read-only-tools', detail: 'not-live' };
  }
  if (input.readOnlySettlementFailed) {
    return {
      enforcement: 'os-sandbox',
      active: false,
      toolMode: 'read-only-tools',
      detail: 'interaction-settlement-failed',
    };
  }
  return undefined;
}

export interface DshReadOnlyAttestationState {
  readOnly: boolean;
  disposed: boolean;
  sessionId: string;
  readOnlySettlementFailed: boolean;
  readOnlyDriftSeen: boolean;
  readOnlyDriftReason: string | undefined;
  preDispatch: boolean;
  permissionSyncPending: boolean;
  hostGen: number;
  boundGen: number;
  attested: { hostGen: number; sessionId: string } | undefined;
}

export function dshReadOnlyAttestationFailure(state: DshReadOnlyAttestationState): string | undefined {
  if (!state.readOnly) return undefined;
  if (state.disposed || !state.sessionId) return 'not-live';
  if (state.readOnlySettlementFailed) return 'interaction-settlement-failed';
  if (state.readOnlyDriftSeen && (!state.preDispatch || state.hostGen === state.boundGen)) {
    return state.readOnlyDriftReason ?? 'permission-preset-drift';
  }
  if (
    !state.preDispatch &&
    (state.permissionSyncPending ||
      !state.attested ||
      state.hostGen !== state.attested.hostGen ||
      state.boundGen !== state.attested.hostGen ||
      state.sessionId !== state.attested.sessionId)
  ) {
    return 'stale-attestation';
  }
  return undefined;
}

export function dshReadOnlyEchoDriftReason(
  kind: 'permission' | 'sandbox' | 'approval',
  value: string | undefined,
  readOnly: boolean,
  attestedOnce: boolean,
): string | undefined {
  if (!readOnly) return undefined;
  const expected = kind === 'permission' ? 'read-only' : kind === 'sandbox' ? 'read-only' : 'never';
  if (value === expected) return undefined;
  if (!attestedOnce) return undefined;
  return kind === 'permission' ? 'permission-preset-drift' : kind === 'sandbox' ? 'sandbox-drift' : 'approval-drift';
}

export function dshReadOnlyProjectionDriftReason(projection: {
  permissionPreset?: string;
  planActive?: boolean;
}): string | undefined {
  if (projection.permissionPreset !== 'read-only') return 'permission-preset-drift';
  if (projection.planActive === false) return undefined;
  return projection.planActive === true ? 'plan-drift' : 'plan-echo-missing';
}

export function dshPresetForMode(
  readOnly: boolean,
  mode: PermissionMode,
): 'danger-full-access' | 'workspace-write' | 'read-only' {
  if (readOnly) return 'read-only';
  return mode === 'yolo' ? 'danger-full-access' : 'workspace-write';
}

export function dshDriftModesFrameArgs(
  reason: string,
  mode: PermissionMode,
  planMode: boolean,
): [PermissionMode, boolean] {
  return reason === 'plan-drift' ? [mode, true] : ['auto', planMode];
}
