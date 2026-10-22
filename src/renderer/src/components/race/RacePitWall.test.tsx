// @vitest-environment jsdom
/**
 * RacePitWall 纯函数行为测试：
 * - 各阶段态势条角色集合（含 C 选手、preJudge 显隐、done 收束摘要）
 * - 角色工作态/产物完成判定（等待 vs 运行、回看执行 vs live 修复回环）
 * - 最新活动摘要（tool 优先于 text/thinking/user，忽略 turn_end）
 */

import { describe, expect, it } from 'vitest';

import type { RaceGroup, RaceStage } from '@shared/race';
import type { UnifiedMessage } from '@shared/types';

import {
  preJudgeVisible,
  raceLatestActivity,
  racePitRolesForStage,
  raceRoleActive,
  raceRoleFinished,
} from './RacePitWall';

function makeRace(overrides: Partial<RaceGroup> = {}): RaceGroup {
  return {
    id: 'r1',
    prompt: 'build a thing',
    cwd: 'C:/work',
    roles: {
      racerA: { engine: 'codex', modelId: 'gpt-5' },
      racerB: { engine: 'kimi', modelId: 'k3' },
      racerC: { engine: 'opencode', modelId: 'sonnet' },
      judge: { engine: 'codex', modelId: 'gpt-5' },
      builder: { engine: 'codex', modelId: 'gpt-5' },
      auditor: { engine: 'omp', modelId: 'deepseek' },
      preJudge: { engine: 'kimi', modelId: 'k3' },
    },
    stage: 'planning',
    sessions: {},
    finalPlanVersion: 0,
    annotations: [],
    repairRound: 0,
    maxRepairRounds: 3,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe('RacePitWall · racePitRolesForStage', () => {
  it('planning 只展示未剔除的选手', () => {
    const race = makeRace();
    expect(racePitRolesForStage(race, 'planning')).toEqual(['racerA', 'racerB', 'racerC']);
    const eliminated = makeRace({ eliminated: ['racerB'] });
    expect(racePitRolesForStage(eliminated, 'planning')).toEqual(['racerA', 'racerC']);
  });

  it('judging：AI 初审开启时先展示 preJudge + judge；关闭时只有 judge', () => {
    expect(racePitRolesForStage(makeRace({ stage: 'judging', preJudgeMode: 'suggest' }), 'judging')).toEqual([
      'preJudge',
      'judge',
    ]);
    expect(racePitRolesForStage(makeRace({ stage: 'judging', preJudgeMode: 'off' }), 'judging')).toEqual(['judge']);
  });

  it('auditing/repairing = Builder + Auditor；done = 全体收束摘要；config = 无芯片', () => {
    expect(racePitRolesForStage(makeRace({ stage: 'auditing' }), 'auditing')).toEqual(['builder', 'auditor']);
    expect(racePitRolesForStage(makeRace({ stage: 'repairing' }), 'repairing')).toEqual(['builder', 'auditor']);
    expect(racePitRolesForStage(makeRace({ stage: 'done' }), 'done')).toEqual([
      'racerA',
      'racerB',
      'racerC',
      'judge',
      'builder',
      'auditor',
    ]);
    expect(racePitRolesForStage(makeRace({ stage: 'config' }), 'config')).toEqual([]);
  });
});

describe('RacePitWall · raceRoleActive / raceRoleFinished', () => {
  it('planning：选手处于工作态；淘汰后不工作', () => {
    const race = makeRace();
    expect(raceRoleActive(race, 'racerA', 'planning')).toBe(true);
    expect(raceRoleActive(race, 'racerB', 'planning')).toBe(true);
    expect(raceRoleActive(makeRace({ eliminated: ['racerB'] }), 'racerB', 'planning')).toBe(false);
  });

  it('judging：初审评审中 → preJudge 工作、judge 等待；采纳后 judge 工作', () => {
    const reviewing = makeRace({ stage: 'judging', preJudgeMode: 'suggest' });
    expect(raceRoleActive(reviewing, 'preJudge', 'judging')).toBe(true);
    expect(raceRoleActive(reviewing, 'judge', 'judging')).toBe(false);
    const adopted = makeRace({ stage: 'judging', preJudgeMode: 'suggest', adopt: { strategy: 'adoptA' } });
    expect(raceRoleActive(adopted, 'preJudge', 'judging')).toBe(false);
    expect(raceRoleActive(adopted, 'judge', 'judging')).toBe(true);
  });

  it('选手冲线只看本阶段冻结产物', () => {
    const race = makeRace({ stage: 'planning', artifacts: { planA: '# plan A' } });
    expect(raceRoleFinished(race, 'racerA', 'planning')).toBe(true);
    expect(raceRoleFinished(race, 'racerB', 'planning')).toBe(false);
  });

  it('Builder：回看执行而实际已进审计 = 已冲线；live 修复回环 = 重新上场不算冲线', () => {
    const race = makeRace({ stage: 'auditing' });
    expect(raceRoleFinished(race, 'builder', 'building', 'auditing')).toBe(true);
    const repairing = makeRace({ stage: 'repairing' });
    expect(raceRoleFinished(repairing, 'builder', 'repairing', 'repairing')).toBe(false);
    // 旧 STAGE_ORDER 缺 repairing（indexOf = -1）会把回看误判成未冲线。
    expect(raceRoleFinished(repairing, 'builder', 'building', 'repairing')).toBe(true);
  });

  it('done 阶段恒冲线（桌面口径，不要求角色有会话；与远程投影同源）', () => {
    const done = makeRace({ stage: 'done', sessions: {} });
    expect(raceRoleFinished(done, 'racerA', 'done')).toBe(true);
    expect(raceRoleFinished(done, 'auditor', 'done')).toBe(true);
  });

  it('preJudge 显隐只认显式开启模式', () => {
    expect(preJudgeVisible(makeRace({ preJudgeMode: 'suggest' }))).toBe(true);
    expect(preJudgeVisible(makeRace({ preJudgeMode: 'off' }))).toBe(false);
    expect(preJudgeVisible(makeRace())).toBe(false);
  });
});

describe('RacePitWall · raceLatestActivity', () => {
  const msg = (overrides: Partial<UnifiedMessage>): UnifiedMessage => overrides as UnifiedMessage;

  it('倒序取最后一条非 turn_end；工具调用渲染为 ⚙ + 工具名', () => {
    const messages = [
      msg({ kind: 'text', id: 'm1', turnId: 1, text: '我先读文件', streaming: false, createdAt: 1 }),
      msg({ kind: 'turn_end', id: 'e1', turnId: 1, stopReason: 'completed', createdAt: 2 }),
      msg({ kind: 'tool_call', id: 't1', turnId: 1, toolCallId: 'c1', title: 'Read', toolKind: 'read', status: 'completed', createdAt: 3 }),
    ];
    expect(raceLatestActivity(messages)).toBe('⚙ Read');
  });

  it('正文超 60 字符截断为省略号', () => {
    const messages = [
      msg({
        kind: 'text',
        id: 'm1',
        turnId: 1,
        text: 'a'.repeat(80),
        streaming: false,
        createdAt: 1,
      }),
    ];
    const text = raceLatestActivity(messages)!;
    expect(text.endsWith('…')).toBe(true);
    expect(text.length).toBeLessThanOrEqual(61);
  });

  it('空消息 / undefined 返回 null', () => {
    expect(raceLatestActivity(undefined)).toBeNull();
    expect(raceLatestActivity([])).toBeNull();
  });
});
