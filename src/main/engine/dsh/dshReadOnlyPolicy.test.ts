import { describe, expect, it } from 'vitest';

import {
  dshDriftModesFrameArgs,
  dshPresetForMode,
  dshReadOnlyAbortedResult,
  dshReadOnlyAttestationFailure,
  dshReadOnlyEchoDriftReason,
  dshReadOnlyProjectionDriftReason,
  type DshReadOnlyAttestationState,
} from './dshReadOnlyPolicy';

function baseAttestation(overrides: Partial<DshReadOnlyAttestationState> = {}): DshReadOnlyAttestationState {
  return {
    readOnly: true,
    disposed: false,
    sessionId: 's1',
    readOnlySettlementFailed: false,
    readOnlyDriftSeen: false,
    readOnlyDriftReason: undefined,
    preDispatch: false,
    permissionSyncPending: false,
    hostGen: 2,
    boundGen: 2,
    attested: { hostGen: 2, sessionId: 's1' },
    ...overrides,
  };
}

describe('dshReadOnlyPolicy', () => {
  it('aborted result 按 disposed / settlementFailed 优先返回 fail-closed 细节', () => {
    expect(dshReadOnlyAbortedResult({ disposed: false, readOnlySettlementFailed: false })).toBeUndefined();
    expect(dshReadOnlyAbortedResult({ disposed: true, readOnlySettlementFailed: true })).toMatchObject({
      active: false,
      detail: 'not-live',
    });
    expect(dshReadOnlyAbortedResult({ disposed: false, readOnlySettlementFailed: true })).toMatchObject({
      active: false,
      detail: 'interaction-settlement-failed',
    });
  });

  it('投递前断言覆盖非只读放行、未就绪、结算失败、漂移与陈旧证明', () => {
    expect(dshReadOnlyAttestationFailure(baseAttestation({ readOnly: false }))).toBeUndefined();
    expect(dshReadOnlyAttestationFailure(baseAttestation())).toBeUndefined();
    expect(dshReadOnlyAttestationFailure(baseAttestation({ disposed: true }))).toBe('not-live');
    expect(dshReadOnlyAttestationFailure(baseAttestation({ sessionId: '' }))).toBe('not-live');
    expect(dshReadOnlyAttestationFailure(baseAttestation({ readOnlySettlementFailed: true }))).toBe(
      'interaction-settlement-failed',
    );
    expect(
      dshReadOnlyAttestationFailure(
        baseAttestation({ readOnlyDriftSeen: true, readOnlyDriftReason: 'plan-drift', preDispatch: true, hostGen: 1 }),
      ),
    ).toBeUndefined();
    expect(
      dshReadOnlyAttestationFailure(
        baseAttestation({ readOnlyDriftSeen: true, readOnlyDriftReason: 'plan-drift', preDispatch: true }),
      ),
    ).toBe('plan-drift');
    expect(dshReadOnlyAttestationFailure(baseAttestation({ readOnlyDriftSeen: true }))).toBe(
      'permission-preset-drift',
    );
    expect(dshReadOnlyAttestationFailure(baseAttestation({ attested: undefined }))).toBe('stale-attestation');
    expect(dshReadOnlyAttestationFailure(baseAttestation({ permissionSyncPending: true }))).toBe('stale-attestation');
    expect(dshReadOnlyAttestationFailure(baseAttestation({ hostGen: 3 }))).toBe('stale-attestation');
    expect(dshReadOnlyAttestationFailure(baseAttestation({ attested: { hostGen: 2, sessionId: 's2' } }))).toBe(
      'stale-attestation',
    );
    expect(dshReadOnlyAttestationFailure(baseAttestation({ preDispatch: true, attested: undefined }))).toBeUndefined();
  });

  it('回声漂移只在只读且已首次核验后判死，并映射三类原因', () => {
    expect(dshReadOnlyEchoDriftReason('permission', 'workspace-write', false, true)).toBeUndefined();
    expect(dshReadOnlyEchoDriftReason('permission', 'read-only', true, true)).toBeUndefined();
    expect(dshReadOnlyEchoDriftReason('sandbox', 'read-only', true, true)).toBeUndefined();
    expect(dshReadOnlyEchoDriftReason('approval', 'never', true, true)).toBeUndefined();
    expect(dshReadOnlyEchoDriftReason('permission', 'workspace-write', true, false)).toBeUndefined();
    expect(dshReadOnlyEchoDriftReason('permission', 'workspace-write', true, true)).toBe('permission-preset-drift');
    expect(dshReadOnlyEchoDriftReason('sandbox', 'danger-full-access', true, true)).toBe('sandbox-drift');
    expect(dshReadOnlyEchoDriftReason('approval', 'allowed-once', true, true)).toBe('approval-drift');
  });

  it('投影漂移判定覆盖预设不符、Plan 仍开启与 Plan 回声缺失', () => {
    expect(dshReadOnlyProjectionDriftReason({ permissionPreset: 'read-only', planActive: false })).toBeUndefined();
    expect(dshReadOnlyProjectionDriftReason({ permissionPreset: 'workspace-write', planActive: false })).toBe(
      'permission-preset-drift',
    );
    expect(dshReadOnlyProjectionDriftReason({ permissionPreset: 'read-only', planActive: true })).toBe('plan-drift');
    expect(dshReadOnlyProjectionDriftReason({ permissionPreset: 'read-only' })).toBe('plan-echo-missing');
  });

  it('权限 preset 与漂移帧参数保持既有映射', () => {
    expect(dshPresetForMode(true, 'yolo')).toBe('read-only');
    expect(dshPresetForMode(false, 'yolo')).toBe('danger-full-access');
    expect(dshPresetForMode(false, 'default')).toBe('workspace-write');
    expect(dshDriftModesFrameArgs('plan-drift', 'yolo', false)).toEqual(['yolo', true]);
    expect(dshDriftModesFrameArgs('permission-preset-drift', 'yolo', true)).toEqual(['auto', true]);
  });
});
