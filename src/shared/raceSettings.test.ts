import { describe, expect, it } from 'vitest';

import type { RaceSettings } from './types';
import { mergeRaceSettingsPatch, sanitizePersistedRaceRoles } from './raceSettings';

function settings(): RaceSettings {
  return {
    enableRacerC: false,
    defaultPreJudgeMode: 'off',
    defaultDesignateStrategy: 'adoptA',
    worktreeIsolation: true,
    diffReview: true,
    raceReport: false,
    snapshotReplay: true,
    diffArena: false,
    roleLibrary: true,
    resumeTimeline: false,
    roles: {
      racerA: { engine: 'codex', modelId: 'gpt-old', effort: 'low' },
      racerB: { engine: 'kimi', modelId: 'kimi-b', effort: 'medium' },
      racerC: { engine: 'opencode', modelId: 'open-c', effort: 'high' },
      judge: { engine: 'claude', modelId: 'sonnet', effort: 'high' },
      builder: { engine: 'dsh', modelId: 'deepseek', effort: 'max' },
      auditor: { engine: 'codex', modelId: 'gpt-audit', effort: 'xhigh' },
      preJudge: { engine: 'codex', modelId: 'gpt-pre', effort: 'high' },
    },
  };
}

describe('mergeRaceSettingsPatch', () => {
  it('按角色和字段合并，保留其他角色与全部桌面高级开关', () => {
    const current = settings();
    const next = mergeRaceSettingsPatch(current, {
      enableRacerC: true,
      defaultPreJudgeMode: 'suggest',
      roles: { racerA: { engine: 'omp-rpc', modelId: '  GLM 5.3  ', effort: 'high' } },
    });

    expect(next).toEqual({
      ...current,
      enableRacerC: true,
      defaultPreJudgeMode: 'suggest',
      roles: {
        ...current.roles,
        racerA: { engine: 'omp', modelId: 'GLM 5.3', effort: 'high' },
      },
    });
    expect(next?.roles.racerB).toEqual(current.roles.racerB);
    expect(next?.worktreeIsolation).toBe(true);
    expect(next?.diffReview).toBe(true);
    expect(next?.snapshotReplay).toBe(true);
    expect(next?.roleLibrary).toBe(true);
  });

  it('缺省字段保留原值，空模型和档位表示跟随默认', () => {
    const current = settings();
    const next = mergeRaceSettingsPatch(current, {
      roles: { racerA: { modelId: '', effort: '' }, judge: { effort: 'low' } },
    });
    expect(next?.roles.racerA).toEqual({ engine: 'codex', modelId: '', effort: '' });
    expect(next?.roles.judge).toEqual({ engine: 'claude', modelId: 'sonnet', effort: 'low' });
    expect(next?.roles.racerB).toEqual(current.roles.racerB);
  });

  it('默认采纳策略可更新，也可由 null 或空串明确清除', () => {
    const current = settings();
    expect(mergeRaceSettingsPatch(current, { defaultDesignateStrategy: 'preferC' })?.defaultDesignateStrategy).toBe('preferC');
    expect(mergeRaceSettingsPatch(current, { defaultDesignateStrategy: null })?.defaultDesignateStrategy).toBeUndefined();
    expect(mergeRaceSettingsPatch(current, { defaultDesignateStrategy: '' })?.defaultDesignateStrategy).toBeUndefined();
  });

  it('字符串仅裁两端并限长，不破坏模型名内部空格', () => {
    const next = mergeRaceSettingsPatch(settings(), {
      roles: { racerA: { modelId: `  ${'x'.repeat(210)}  `, effort: ` ${'e'.repeat(70)} ` } },
    });
    expect(next?.roles.racerA?.modelId).toBe('x'.repeat(200));
    expect(next?.roles.racerA?.effort).toBe('e'.repeat(64));
  });

  it('默认最大修复轮次支持 2/3/5/8 更新，非法值整包拒绝', () => {
    const current = settings();
    for (const rounds of [2, 3, 5, 8] as const) {
      expect(mergeRaceSettingsPatch(current, { defaultMaxRepairRounds: rounds })?.defaultMaxRepairRounds).toBe(rounds);
    }
    for (const invalidRounds of [0, 1, 4, 10, '5', null]) {
      expect(mergeRaceSettingsPatch(current, { defaultMaxRepairRounds: invalidRounds })).toBeNull();
    }
  });

  it('畸形形状、未知角色和非法枚举整包拒绝', () => {
    const current = settings();
    const invalid: unknown[] = [
      null,
      [],
      { enableRacerC: 'yes' },
      { defaultPreJudgeMode: 'sometimes' },
      { defaultDesignateStrategy: 'adoptD' },
      { roles: [] },
      { roles: { mystery: { engine: 'codex' } } },
      { roles: { racerA: null } },
      { roles: { racerA: { engine: 'gemini' } } },
      { roles: { racerA: { modelId: 42 } } },
      { roles: { racerA: { effort: false } } },
    ];
    for (const patch of invalid) expect(mergeRaceSettingsPatch(current, patch)).toBeNull();
  });
  it('builder 支持预设 DSH 模式（standard/minimal），切离 DSH 或清空时自动剥离，非 builder 不落库', () => {
    const current = settings();
    const withMinimal = mergeRaceSettingsPatch(current, {
      roles: { builder: { agentPreset: 'minimal' } },
    });
    expect(withMinimal?.roles.builder).toEqual({
      engine: 'dsh',
      modelId: 'deepseek',
      effort: 'max',
      agentPreset: 'minimal',
    });

    // 仅改模型时保留既有 agentPreset
    const keepPreset = mergeRaceSettingsPatch(withMinimal!, {
      roles: { builder: { modelId: 'deepseek-r1' } },
    });
    expect(keepPreset?.roles.builder?.agentPreset).toBe('minimal');

    // 切离 DSH 引擎时自动清除残留 agentPreset
    const switchedEngine = mergeRaceSettingsPatch(withMinimal!, {
      roles: { builder: { engine: 'codex', modelId: '', effort: '' } },
    });
    expect(switchedEngine?.roles.builder).toEqual({
      engine: 'codex',
      modelId: '',
      effort: '',
    });

    // 显式空串或 null 清除 agentPreset
    expect(
      mergeRaceSettingsPatch(withMinimal!, { roles: { builder: { agentPreset: '' } } })?.roles.builder?.agentPreset,
    ).toBeUndefined();
    expect(
      mergeRaceSettingsPatch(withMinimal!, { roles: { builder: { agentPreset: null } } })?.roles.builder?.agentPreset,
    ).toBeUndefined();

    // 非 builder 角色传入合法枚举不报错但绝不持久化（只读角色恒由 resolveRoleMode 锁定 standard）
    const nonBuilder = mergeRaceSettingsPatch(current, {
      roles: { racerA: { engine: 'dsh', agentPreset: 'minimal' } },
    });
    expect(nonBuilder?.roles.racerA?.agentPreset).toBeUndefined();

    // 非法 preset 值或非字符串整包拒绝
    expect(mergeRaceSettingsPatch(current, { roles: { builder: { agentPreset: 'cordis' } } })).toBeNull();
    expect(mergeRaceSettingsPatch(current, { roles: { builder: { agentPreset: 123 as unknown as string } } })).toBeNull();
  });


  it('sanitizePersistedRaceRoles：迁移 omp-rpc、回退未知引擎、仅保留 builder 合法 agentPreset', () => {
    const migrated: string[] = [];
    const unknown: string[] = [];
    const invalid: string[] = [];
    const roles = sanitizePersistedRaceRoles(
      {
        racerA: { engine: 'omp-rpc', modelId: 'm1', agentPreset: 'minimal' },
        builder: { engine: 'dsh', modelId: 'ds', effort: 'max', agentPreset: 'minimal' },
        judge: { engine: 'no-such-engine', modelId: 'j1' },
        broken: 'not-an-object',
      },
      settings().roles,
      'codex',
      {
        onInvalidRole: (r) => invalid.push(r),
        onLegacyMigrated: (r) => migrated.push(r),
        onUnknownEngine: (r) => unknown.push(r),
      },
    );
    expect(roles.racerA).toEqual({ engine: 'omp', modelId: 'm1' });
    expect(roles.builder).toEqual({ engine: 'dsh', modelId: 'ds', effort: 'max', agentPreset: 'minimal' });
    // 引擎回退时旧 slug 必须清空（codex/claude 目录里不存在 no-such-engine 的模型）。
    expect(roles.judge).toEqual({ engine: 'claude', modelId: '' });
    expect(roles.broken).toBeUndefined();
    expect(migrated).toEqual(['racerA']);
    expect(unknown).toEqual(['judge']);
    expect(invalid).toEqual(['broken']);
  });
});
