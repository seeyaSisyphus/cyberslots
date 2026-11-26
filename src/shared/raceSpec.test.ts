import { describe, expect, it } from 'vitest';

import { IPC } from './ipc';
import { RACE_PRE_JUDGE_MODES } from './raceSettings';
import { RACE_PARAMLESS_COMMANDS, type RaceCommandType } from './raceMachine';
import {
  RACE_ACTION_GROUPS,
  RACE_ACTION_ORDER,
  RACE_ARTIFACT_KIND_ORDER,
  RACE_ARTIFACT_SPECS,
  RACE_COMMAND_SPECS,
  RACE_CONFIRM_ARMED_TIMEOUT_MS,
  RACE_DESTRUCTIVE_CONFIRM_SPECS,
  RACE_PRE_JUDGE_MODE_SPECS,
  desktopArtifactKindToRemote,
  preJudgeModeAutoFinalizes,
  preJudgeModeHasRole,
  preJudgeModeSpec,
  raceActionSlotIndex,
  raceArtifactSpec,
  raceCommandConfirmMode,
} from './raceSpec';

const ALL_COMMANDS: readonly RaceCommandType[] = [
  ...RACE_PARAMLESS_COMMANDS,
  'eliminateRacer',
  'retryRacer',
  'updateRole',
  'stopRole',
];

describe('raceSpec · RACE_COMMAND_SPECS', () => {
  it('覆盖全部 15 个 RaceCommandType 并精确对齐 IPC 通道与端到端映射', () => {
    expect(Object.keys(RACE_COMMAND_SPECS).sort()).toEqual([...ALL_COMMANDS].sort());

    for (const cmd of ALL_COMMANDS) {
      const spec = RACE_COMMAND_SPECS[cmd];
      expect(spec.type).toBe(cmd);
      expect(IPC[spec.ipcKey]).toBe(spec.ipcChannel);
      expect(spec.rpcMethod.startsWith('race.')).toBe(true);
      expect(spec.appServiceMethod.length).toBeGreaterThan(0);
    }

    expect(RACE_COMMAND_SPECS.stopRole.ipcKey).toBe('raceStopRole');
    expect(RACE_COMMAND_SPECS.stopRole.ipcChannel).toBe('race:stop-role');
    expect(RACE_COMMAND_SPECS.stopRole.roleScoped).toBe(true);
    expect(RACE_COMMAND_SPECS.cancel.rpcMethod).toBe('race.stop');
  });

  it('关键破坏性与停止类动作双端统一 3s 武装确认；恢复与重试保持即时触发', () => {
    const armedCommands = ['cancel', 'stopRole', 'eliminateRacer', 'overrideAudit', 'restartPlanning'] as const;
    for (const cmd of armedCommands) {
      expect(RACE_DESTRUCTIVE_CONFIRM_SPECS[cmd]).toEqual({
        command: cmd,
        confirmMode: 'two-step-3s',
        timeoutMs: RACE_CONFIRM_ARMED_TIMEOUT_MS,
      });
      expect(raceCommandConfirmMode(cmd, 'desktop')).toBe('two-step-3s');
      expect(raceCommandConfirmMode(cmd, 'mobile')).toBe('two-step-3s');
    }

    for (const cmd of ['resume', 'retryRacer'] as const) {
      expect(RACE_DESTRUCTIVE_CONFIRM_SPECS[cmd]).toEqual({
        command: cmd,
        confirmMode: 'direct',
        timeoutMs: 0,
      });
      expect(raceCommandConfirmMode(cmd, 'desktop')).toBe('direct');
      expect(raceCommandConfirmMode(cmd, 'mobile')).toBe('direct');
    }

    expect(raceCommandConfirmMode('adopt', 'desktop')).toBe('direct');
    expect(raceCommandConfirmMode('updateRole', 'mobile')).toBe('direct');
  });
});

describe('raceSpec · RACE_PRE_JUDGE_MODE_SPECS', () => {
  it('覆盖四档 AI 初审模式并给出单源角色存在性与自动定稿判据', () => {
    expect(Object.keys(RACE_PRE_JUDGE_MODE_SPECS).sort()).toEqual([...RACE_PRE_JUDGE_MODES].sort());

    expect(preJudgeModeSpec(undefined)).toEqual(RACE_PRE_JUDGE_MODE_SPECS.off);
    expect(preJudgeModeHasRole(undefined)).toBe(false);
    expect(preJudgeModeHasRole('off')).toBe(false);
    expect(preJudgeModeHasRole('designate')).toBe(false);
    expect(preJudgeModeHasRole('suggest')).toBe(true);
    expect(preJudgeModeHasRole('auto')).toBe(true);

    expect(preJudgeModeAutoFinalizes(undefined)).toBe(false);
    expect(preJudgeModeAutoFinalizes('off')).toBe(false);
    expect(preJudgeModeAutoFinalizes('suggest')).toBe(false);
    expect(preJudgeModeAutoFinalizes('auto')).toBe(true);
    expect(preJudgeModeAutoFinalizes('designate')).toBe(true);
    expect(RACE_PRE_JUDGE_MODE_SPECS.designate.usesDesignateStrategy).toBe(true);
    expect(RACE_PRE_JUDGE_MODE_SPECS.auto.usesDesignateStrategy).toBe(false);
  });
});

describe('raceSpec · RACE_ARTIFACT_SPECS 与 RACE_ACTION_ORDER', () => {
  it('产物规格完整映射桌面与远程产物词汇及阶段/归属角色', () => {
    expect(Object.keys(RACE_ARTIFACT_SPECS).sort()).toEqual([...RACE_ARTIFACT_KIND_ORDER].sort());
    expect(desktopArtifactKindToRemote('preJudge')).toBe('preJudgeDetail');
    expect(desktopArtifactKindToRemote('finalPlan')).toBe('finalPlan');
    expect(raceArtifactSpec('preJudgeDetail')).toEqual({
      kind: 'preJudgeDetail',
      desktopKind: 'preJudge',
      phase: 'judging',
      role: 'preJudge',
    });
    expect(raceArtifactSpec('audit')).toEqual({
      kind: 'audit',
      desktopKind: 'audit',
      phase: 'auditing',
      role: 'auditor',
    });
  });

  it('动作按钮簇顺序符合三段规范顺序', () => {
    expect(RACE_ACTION_ORDER).toEqual([
      'steer',
      'auxiliary',
      'eliminate',
      'external',
      'tune',
      'stopOrRetry',
      'zoomOrClose',
    ]);
    expect([
      ...RACE_ACTION_GROUPS.configAndAux,
      ...RACE_ACTION_GROUPS.lifecycle,
      ...RACE_ACTION_GROUPS.viewClosure,
    ]).toEqual([...RACE_ACTION_ORDER]);
    expect(raceActionSlotIndex('steer')).toBeLessThan(raceActionSlotIndex('tune'));
    expect(raceActionSlotIndex('tune')).toBeLessThan(raceActionSlotIndex('stopOrRetry'));
    expect(raceActionSlotIndex('stopOrRetry')).toBeLessThan(raceActionSlotIndex('zoomOrClose'));
  });
});
