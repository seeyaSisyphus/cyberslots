/**
 * raceCircuitRank 单测：赛程电路 HUD 进度秩的双端单一真源。
 *
 * 锁定 repairing 的 HUD 口径 = auditing 段（修复意味着审计已跑过并判 FAIL，
 * 回环不另占一格）。历史上桌面 `RaceCircuit` / `MissionControl` 与手机
 * `RacePage` 各持一份私有副本，对 repairing 分别给出 auditing / auditing /
 * building 三种答案。
 */

import { describe, expect, it } from 'vitest';

import type { RaceStage } from './race';
import { raceCircuitRank, raceStageRank } from './raceRoleState';

const ALL_STAGES: RaceStage[] = [
  'config',
  'planning',
  'rebuttal',
  'judging',
  'building',
  'auditing',
  'repairing',
  'done',
];
const NODES: RaceStage[] = ['planning', 'rebuttal', 'judging', 'building', 'auditing', 'done'];

describe('raceRoleState · raceCircuitRank', () => {
  it('六节点主链严格递增，config 在所有节点之前，done 最大', () => {
    expect(raceCircuitRank('config')).toBe(-1);
    NODES.forEach((stage, i) => expect(raceCircuitRank(stage)).toBe(i));
    for (let i = 1; i < NODES.length; i++) {
      expect(raceCircuitRank(NODES[i]!)).toBeGreaterThan(raceCircuitRank(NODES[i - 1]!));
    }
  });

  it('repairing 落在 auditing 节点（回环不另占一格）', () => {
    expect(raceCircuitRank('repairing')).toBe(raceCircuitRank('auditing'));
    expect(raceCircuitRank('repairing')).toBe(4);
    // 与全序 raceStageRank 刻意不同：HUD 位置是 auditing，越序判据才是 6。
    expect(raceStageRank('repairing')).toBe(6);
  });

  it('每个 RaceStage 都有定义且落在 [-1, 5]', () => {
    for (const stage of ALL_STAGES) {
      expect(Number.isInteger(raceCircuitRank(stage))).toBe(true);
      expect(raceCircuitRank(stage)).toBeGreaterThanOrEqual(-1);
      expect(raceCircuitRank(stage)).toBeLessThanOrEqual(NODES.length - 1);
    }
  });
});
