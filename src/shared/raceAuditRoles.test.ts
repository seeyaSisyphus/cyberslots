import { describe, expect, it } from 'vitest';
import {
  BUILTIN_AUDIT_ROLE_PRESET_MAP,
  AUDITOR_ROLES,
  BUILTIN_AUDIT_ROLE_PRESETS,
  DEFAULT_BUILTIN_AUDIT_PRESET_ID,
  MAX_CUSTOM_AUDIT_ROLE_PRESETS,
  activeAuditorRoles,
  applyDeleteAuditRolePresets,
  assignAuditPresetOrdinals,
  buildAuditRoleBinding,
  currentAuditReportRound,
  isAuditRolePresetComplete,
  mergeSubAudits,
  migrateAuditorDefaultToGeneralPreset,
  resetBuiltinAuditRolePresetCopy,
  resolveAuditRoleLabels,
  resolveAuditorRoleConfig,
  resolveEffectiveAuditRolePresets,
  sameAuditRoleBinding,
  sanitizeAuditRolePresets,
  sanitizeAuditorPresetIds,
} from './raceAuditRoles';
import { reconcileAuditResult } from './raceAuditParser';
import { mergeRaceSettingsPatch } from './raceSettings';
import { raceCommandAllowed } from './raceMachine';
import { applyRaceTransition, createInitialRaceRuntimeState } from './raceReducer';
import type { RaceGroup, RaceRoleConfig } from './race';
import type { RaceSettings } from './types';

function makeCfg(engine: RaceRoleConfig['engine'] = 'codex', modelId = 'm1'): RaceRoleConfig {
  return { engine, modelId };
}

function makeBaseRace(overrides: Partial<RaceGroup> = {}): RaceGroup {
  return {
    id: 'r1',
    prompt: 'task',
    cwd: '/repo',
    roles: {
      racerA: makeCfg('codex', 'a'),
      racerB: makeCfg('claude', 'b'),
      judge: makeCfg('codex', 'j'),
      builder: makeCfg('codex', 'bu'),
      auditor: makeCfg('codex', 'au1'),
      auditor2: makeCfg('claude', 'au2'),
      auditor3: makeCfg('kimi', 'au3'),
    },
    stage: 'auditing',
    sessions: {},
    finalPlan: 'plan',
    finalPlanVersion: 1,
    annotations: [],
    repairRound: 0,
    maxRepairRounds: 5,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe('raceAuditRoles', () => {
  it('exposes 5 bilingual built-in presets and tracks copy overrides separately from model bindings', () => {
    expect(BUILTIN_AUDIT_ROLE_PRESETS).toHaveLength(5);
    expect(BUILTIN_AUDIT_ROLE_PRESETS[0]?.id).toBe(DEFAULT_BUILTIN_AUDIT_PRESET_ID);

    const presets = sanitizeAuditRolePresets([
      {
        id: 'builtin:logic',
        builtin: true,
        name: 'Custom Logic',
        focusPrompt: 'Check state invariants.',
        defaultEngine: 'claude',
        defaultModelId: 'opus',
        defaultEffort: 'high',
      },
      {
        id: 'builtin:security',
        builtin: true,
        defaultEngine: 'codex',
        defaultModelId: 'gpt-5',
      },
    ]);

    const resolvedEn = resolveEffectiveAuditRolePresets(presets, 'en');
    const logic = resolvedEn.find((p) => p.id === 'builtin:logic')!;
    expect(logic.name).toBe('Custom Logic');
    expect(logic.hasCopyOverride).toBe(true);
    expect(logic.defaultEngine).toBe('claude');

    const sec = resolvedEn.find((p) => p.id === 'builtin:security')!;
    expect(sec.hasCopyOverride).toBe(false);
    expect(sec.name).toBe('Security & Auth');
    expect(sec.defaultEngine).toBe('codex');

    // 恢复默认只清文案覆写，完整保留模型绑定。
    const reset = resetBuiltinAuditRolePresetCopy(presets[0]!);
    expect(reset.name).toBeUndefined();
    expect(reset.focusPrompt).toBeUndefined();
    expect(reset.defaultEngine).toBe('claude');
    expect(reset.defaultModelId).toBe('opus');
    expect(reset.defaultEffort).toBe('high');
  });

  it('injects builtin:general focusPrompt by default, computes report round, and emits race.auditSlotFault', () => {
    const defBinding = buildAuditRoleBinding(DEFAULT_BUILTIN_AUDIT_PRESET_ID, undefined, 'zh');
    expect(defBinding.focusPrompt).toBe(BUILTIN_AUDIT_ROLE_PRESET_MAP.get(DEFAULT_BUILTIN_AUDIT_PRESET_ID)!.focusPrompt.zh);
    expect(defBinding.focusPrompt).not.toBe('');
    expect(buildAuditRoleBinding(DEFAULT_BUILTIN_AUDIT_PRESET_ID, undefined, 'en').focusPrompt).toBe(
      BUILTIN_AUDIT_ROLE_PRESET_MAP.get(DEFAULT_BUILTIN_AUDIT_PRESET_ID)!.focusPrompt.en,
    );
    expect(defBinding.isBuiltinText).toBe(true);

    const customGeneral = buildAuditRoleBinding(
      DEFAULT_BUILTIN_AUDIT_PRESET_ID,
      [{ id: DEFAULT_BUILTIN_AUDIT_PRESET_ID, builtin: true, focusPrompt: 'Check perf.' }],
      'zh',
    );
    expect(customGeneral.focusPrompt).toBe('Check perf.');

    expect(currentAuditReportRound({ stage: 'auditing', repairRound: 0 })).toBe(0);
    expect(currentAuditReportRound({ stage: 'repairing', repairRound: 1 })).toBe(0);
    expect(currentAuditReportRound({ stage: 'auditing', repairRound: 2 })).toBe(1);
    expect(currentAuditReportRound({ stage: 'done', repairRound: 2 })).toBe(2);

    const g = makeBaseRace();
    const res = applyRaceTransition(
      g,
      createInitialRaceRuntimeState(g),
      { type: 'audit.slotFault', role: 'auditor2', fault: { kind: 'failed', message: 'boom', at: 10 }, retryToken: 0 },
      { now: 10 },
    );
    expect(res.changed).toBe(true);
    expect(res.events).toEqual([
      { type: 'race.auditSlotFault', role: 'auditor2', fault: { kind: 'failed', message: 'boom', at: 10 } },
    ]);
  });

  it('keeps blank/incomplete custom presets on sanitize/resolve while marking usability via isAuditRolePresetComplete', () => {
    expect(isAuditRolePresetComplete({ id: 'builtin:general', builtin: true, name: '', focusPrompt: '' })).toBe(true);
    expect(isAuditRolePresetComplete({ id: 'custom:empty' })).toBe(false);
    expect(isAuditRolePresetComplete({ id: 'custom:name-only', name: 'Only Name', focusPrompt: '   ' })).toBe(false);
    expect(isAuditRolePresetComplete({ id: 'custom:prompt-only', name: '   ', focusPrompt: 'Only Prompt' })).toBe(false);
    expect(isAuditRolePresetComplete({ id: 'custom:ready', name: 'Perf', focusPrompt: 'Check perf' })).toBe(true);

    const cleaned = sanitizeAuditRolePresets([
      { id: 'custom:blank' },
      { id: 'custom:half', name: 'Half' },
      { id: 'custom:ready', name: 'Ready', focusPrompt: 'Check ready' },
    ]);
    expect(cleaned).toEqual([
      { id: 'custom:blank' },
      { id: 'custom:half', name: 'Half' },
      { id: 'custom:ready', name: 'Ready', focusPrompt: 'Check ready' },
    ]);

    const resolved = resolveEffectiveAuditRolePresets(cleaned, 'zh');
    expect(resolved.find((p) => p.id === 'custom:blank')).toMatchObject({
      builtin: false,
      name: '',
      description: '',
      focusPrompt: '',
    });
    expect(resolved.find((p) => p.id === 'custom:half')).toMatchObject({
      builtin: false,
      name: 'Half',
      focusPrompt: '',
    });

    // 已选中的待补全自定义预设在 sanitizeAuditorPresetIds 中应被保留，避免被静默回退为综合审计。
    expect(
      sanitizeAuditorPresetIds(['custom:half'], cleaned, { allowDuplicates: false, fallbackToGeneral: true }),
    ).toEqual(['custom:half']);
  });

  it('caps custom presets at 20 and migrates omp-rpc legacy engine id', () => {
    const raw = Array.from({ length: MAX_CUSTOM_AUDIT_ROLE_PRESETS + 3 }, (_, i) => ({
      id: `custom:${i}`,
      name: `Role ${i}`,
      focusPrompt: `Prompt ${i}`,
      defaultEngine: i === 0 ? 'omp-rpc' : 'codex',
    }));
    const legacyHits: string[] = [];
    const cleaned = sanitizeAuditRolePresets(raw, { onLegacyMigrated: (id) => legacyHits.push(id) });
    expect(cleaned).toHaveLength(MAX_CUSTOM_AUDIT_ROLE_PRESETS);
    expect(cleaned[0]?.defaultEngine).toBe('omp');
    expect(legacyHits).toEqual(['custom:0']);
  });

  it('sanitizes defaultAuditorPresetIds without duplicates and handles atomic delete', () => {
    const current = {
      auditRolePresets: [
        { id: 'custom:a', name: 'A', focusPrompt: 'PA' },
        { id: 'custom:b', name: 'B', focusPrompt: 'PB' },
      ],
      defaultAuditorPresetIds: ['custom:a', 'builtin:edge'],
      rememberedAuditorPresetIds: ['custom:a', 'custom:b'],
    };
    expect(
      sanitizeAuditorPresetIds(['custom:a', 'custom:a', 'missing'], current.auditRolePresets, { allowDuplicates: false }),
    ).toEqual(['custom:a']);
    expect(
      sanitizeAuditorPresetIds(['custom:a', 'custom:a'], current.auditRolePresets, { allowDuplicates: true }),
    ).toEqual(['custom:a', 'custom:a']);

    const afterDelA = applyDeleteAuditRolePresets(current, ['custom:a']);
    expect(afterDelA.defaultAuditorPresetIds).toEqual(['builtin:edge']);
    expect(afterDelA.rememberedAuditorPresetIds).toEqual(['custom:b']);

    // 删除最后一个默认项时才回填 builtin:general，避免重复 ID。
    const afterEmpty = applyDeleteAuditRolePresets(
      { auditRolePresets: [{ id: 'custom:a', name: 'A', focusPrompt: 'PA' }], defaultAuditorPresetIds: ['custom:a'] },
      ['custom:a'],
    );
    expect(afterEmpty.defaultAuditorPresetIds).toEqual([DEFAULT_BUILTIN_AUDIT_PRESET_ID]);
  });

  it('performs one-time migration from roles.auditor to builtin:general without freezing copy', () => {
    const first = migrateAuditorDefaultToGeneralPreset([], { engine: 'claude', modelId: 'sonnet', effort: 'high' });
    expect(first.migrated).toBe(true);
    expect(first.auditRolePresets[0]).toEqual({
      id: 'builtin:general',
      builtin: true,
      defaultEngine: 'claude',
      defaultModelId: 'sonnet',
      defaultEffort: 'high',
    });
    const second = migrateAuditorDefaultToGeneralPreset(first.auditRolePresets, { engine: 'codex', modelId: 'other' });
    expect(second.migrated).toBe(false);
    expect(second.auditRolePresets[0]?.defaultEngine).toBe('claude');
  });

  it('resolves model fallback without leaking modelId across engines or overriding bound engine default', () => {
    expect(resolveAuditorRoleConfig({ defaultEngine: 'claude' }, { engine: 'codex', modelId: 'gpt-5', effort: 'high' })).toEqual({
      engine: 'claude',
      modelId: '',
    });
    // 已显式绑定引擎（即使是同一引擎）且省略 defaultModelId/defaultEffort 时，不得回落到遗留 roles.auditor 旧模型
    expect(resolveAuditorRoleConfig({ defaultEngine: 'codex' }, { engine: 'codex', modelId: 'old-legacy', effort: 'max' })).toEqual({
      engine: 'codex',
      modelId: '',
    });
    expect(
      resolveAuditorRoleConfig(
        { defaultEngine: 'codex', defaultEffort: 'low' },
        { engine: 'codex', modelId: 'old-legacy', effort: 'max' },
      ),
    ).toEqual({
      engine: 'codex',
      modelId: '',
      effort: 'low',
    });
    // 未绑定任何引擎时才回落 roles.auditor
    expect(resolveAuditorRoleConfig({}, { engine: 'codex', modelId: 'gpt-5', effort: 'high' })).toEqual({
      engine: 'codex',
      modelId: 'gpt-5',
      effort: 'high',
    });
  });

  it('disambiguates duplicate preset bindings and resolves unedited built-ins live by locale', () => {
    const ordinals = assignAuditPresetOrdinals(['builtin:edge', 'builtin:edge', 'builtin:security']);
    expect(ordinals).toEqual([1, 2, undefined]);

    const b1 = buildAuditRoleBinding('builtin:edge', [], 'zh', ordinals[0]);
    const b2 = buildAuditRoleBinding('builtin:edge', [], 'zh', ordinals[1]);
    expect(b1.isBuiltinText).toBe(true);
    expect(sameAuditRoleBinding(b1, b2)).toBe(false);

    const labelsEn = resolveAuditRoleLabels(['auditor', 'auditor2'], { auditor: b1, auditor2: b2 }, 'en');
    expect(labelsEn.auditor).toBe('Edge & Regression #1');
    expect(labelsEn.auditor2).toBe('Edge & Regression #2');
  });

  it('merges sub-audits with fair-quota 100 truncation and zero cross-role deduplication', () => {
    const makeIssues = (n: number, text = 'Same issue') => Array.from({ length: n }, (_, i) => `${text} ${i}`);
    const merged = mergeSubAudits(
      [
        { role: 'auditor', label: '逻辑', passed: false, issues: makeIssues(10, 'dup') },
        { role: 'auditor2', label: '边界', passed: false, issues: makeIssues(80, 'dup') },
        { role: 'auditor3', label: '安全', passed: false, issues: makeIssues(80, 'dup') },
      ],
      { maxIssues: 100, lang: 'zh' },
    );
    expect(merged.passed).toBe(false);
    expect(merged.issues).toHaveLength(100);
    expect(merged.issuesTruncated).toBe(true);
    expect(merged.subAudits[0]?.issues).toHaveLength(10);
    expect(merged.subAudits[1]?.issues).toHaveLength(45);
    expect(merged.subAudits[2]?.issues).toHaveLength(45);
    expect(merged.subAudits[0]?.issuesTruncated).toBeUndefined();
    expect(merged.subAudits[1]?.issuesTruncated).toBe(true);
    expect(merged.subAudits[2]?.issuesTruncated).toBe(true);
    // reconcileAuditResult 必须短路多路聚合结果，防止 O(N²) 改写 issuesTruncated。
    expect(reconcileAuditResult(merged)).toBe(merged);
  });

  it('keeps all 7 desktop boolean flags and supports explicit preset deletion in mergeRaceSettingsPatch', () => {
    const current: RaceSettings = {
      enableRacerC: false,
      defaultPreJudgeMode: 'off',
      roles: {
        racerA: { engine: 'codex', modelId: '' },
        racerB: { engine: 'claude', modelId: '' },
        judge: { engine: 'codex', modelId: '' },
        builder: { engine: 'codex', modelId: '' },
        auditor: { engine: 'codex', modelId: '' },
      },
      worktreeIsolation: true,
      diffReview: false,
      raceReport: true,
      snapshotReplay: false,
      diffArena: true,
      roleLibrary: false,
      resumeTimeline: true,
      auditRolePresets: [{ id: 'custom:x', name: 'X', focusPrompt: 'PX' }],
      defaultAuditorPresetIds: ['custom:x'],
    };
    const next = mergeRaceSettingsPatch(current, {
      diffReview: true,
      deleteAuditRolePresetIds: ['custom:x'],
    });
    expect(next).not.toBeNull();
    expect(next!.worktreeIsolation).toBe(true);
    expect(next!.diffReview).toBe(true);
    expect(next!.raceReport).toBe(true);
    expect(next!.defaultAuditorPresetIds).toEqual([DEFAULT_BUILTIN_AUDIT_PRESET_ID]);
    expect(next!.auditRolePresets).toEqual([]);
  });

  it('enforces Option A eliminateAuditor guardrails and stale retryToken isolation in reducer', () => {
    const g = makeBaseRace({
      pendingSubAudits: {
        auditor: { role: 'auditor', passed: false, issues: ['real bug'], digestHash: 'h1' },
      },
      auditSlotFaults: {
        auditor2: { kind: 'failed', message: 'crash', at: 10 },
      },
    });
    // 严禁移除有效 FAIL 投票槽位。
    expect(raceCommandAllowed(g, { type: 'eliminateAuditor', role: 'auditor' }).ok).toBe(false);
    // 允许移除有故障且无有效裁决的槽位。
    expect(raceCommandAllowed(g, { type: 'eliminateAuditor', role: 'auditor2' }).ok).toBe(true);
    // 未故障的健康槽位不可移除。
    expect(raceCommandAllowed(g, { type: 'eliminateAuditor', role: 'auditor3' }).ok).toBe(false);

    const rt0 = createInitialRaceRuntimeState(g);
    const cleared = applyRaceTransition(g, rt0, { type: 'audit.clearSlotForRetry', role: 'auditor2' }, { now: 20 });
    expect(cleared.runtime.roleRetryTokens.auditor2).toBe(1);
    expect(cleared.runtime.generation).toBe(rt0.generation);

    // 旧 retryToken 迟到回调被拒写，不得覆盖新一轮。
    const stale = applyRaceTransition(
      cleared.record,
      cleared.runtime,
      { type: 'audit.subRecorded', role: 'auditor2', result: { role: 'auditor2', passed: true, issues: [], digestHash: 'h1' }, retryToken: 0 },
      { now: 30 },
    );
    expect(stale.changed).toBe(false);
    expect(stale.rejectionReason).toBe('stale_retry_token');

    expect(activeAuditorRoles(g)).toEqual([...AUDITOR_ROLES]);
    const eliminated = applyRaceTransition(g, rt0, { type: 'audit.eliminateRole', role: 'auditor2' }, { now: 40 });
    expect(eliminated.changed).toBe(true);
    expect(activeAuditorRoles(eliminated.record)).toEqual(['auditor', 'auditor3']);
  });
});
