/**
 * 存量 races.json 引擎迁移回归：退役 id `omp-rpc` 角色必须在载入时归一为 `omp`。
 *
 * 不迁移的后果（审核 P1）：升级后继续旧赛马 → RaceOrchestrator.spawnRole →
 * SessionManager.buildAdapter 抛「未知引擎」；更隐蔽的是旧引擎名让
 * `readOnlyMode(旧 id)` 误判 planMode，而角色会话已随 sessions.json 迁成
 * 无 plan 轴的 omp —— 只读角色既不进 plan 也不挂 READONLY_GUARD。
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RaceGroup } from '@shared/race';
import type { EngineId } from '@shared/types';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { RaceManager } from './RaceManager';
import { SCHEMA_VERSION } from '../config/schemaVersion';

const dirs: string[] = [];
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'race-engine-migration-'));
  dirs.push(state.dir);
});
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function raceGroup(over: Partial<RaceGroup>): RaceGroup {
  return {
    id: 'r-legacy',
    prompt: 'p',
    cwd: '/tmp',
    roles: {
      racerA: { engine: 'codex', modelId: '' },
      racerB: { engine: 'kimi', modelId: '' },
      judge: { engine: 'codex', modelId: '' },
      builder: { engine: 'codex', modelId: '' },
      auditor: { engine: 'codex', modelId: '' },
    },
    stage: 'done',
    sessions: {},
    finalPlanVersion: 1,
    annotations: [],
    repairRound: 0,
    maxRepairRounds: 3,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

function makeManager(): RaceManager {
  const sessions = {
    list: () => [],
    linkRaceRoleFamilies: vi.fn(),
    setRaceLookup: vi.fn(),
  };
  const settings = {
    get: () => ({
      race: { roles: { racerA: { engine: 'codex' }, racerB: { engine: 'kimi' } } },
    }),
  };
  return new RaceManager(sessions as never, settings as never);
}

describe('RaceManager 存量角色引擎迁移', () => {
  it('omp-rpc → omp：保留模型/档位；非法引擎回落角色默认并留痕', () => {
    writeFileSync(
      join(state.dir, 'races.json'),
      JSON.stringify([
        raceGroup({
          roles: {
            racerA: { engine: 'omp-rpc' as EngineId, modelId: 'legacy/m', effort: 'high' },
            racerB: { engine: 'bogus' as EngineId, modelId: 'x', effort: 'low' },
            judge: { engine: 'omp', modelId: 'rpc/m' },
            builder: { engine: 'codex', modelId: '' },
            auditor: { engine: 'codex', modelId: '' },
          },
        }),
      ]),
      'utf8',
    );

    const loaded = makeManager().get('r-legacy')!;
    expect(loaded.roles.racerA).toEqual({ engine: 'omp', modelId: 'legacy/m', effort: 'high' });
    // 未知引擎 → settings 中该角色默认（racerB=kimi），不静默跑错引擎
    // 引擎回退必须清旧 slug/effort（目标引擎目录里没有 bogus 的模型）。
    expect(loaded.roles.racerB).toEqual({ engine: 'kimi', modelId: '' });
    expect(loaded.roles.judge.engine).toBe('omp');
  });

  it('无历史脏值的 races.json 原样载入（迁移幂等、不误伤）', () => {
    writeFileSync(join(state.dir, 'races.json'), JSON.stringify([raceGroup({})]), 'utf8');
    const loaded = makeManager().get('r-legacy')!;
    expect(loaded.roles.racerA.engine).toBe('codex');
    expect(loaded.roles.racerB.engine).toBe('kimi');
    expect(loaded.stage).toBe('done');
  });

  it('迁移一次性落盘：载入归一后立即回写 races.json（done 场次不再每次启动重迁）', () => {
    writeFileSync(
      join(state.dir, 'races.json'),
      JSON.stringify([
        raceGroup({
          roles: {
            racerA: { engine: 'omp-rpc' as EngineId, modelId: 'legacy/m' },
            racerB: { engine: 'kimi', modelId: '' },
            judge: { engine: 'codex', modelId: '' },
            builder: { engine: 'codex', modelId: '' },
            auditor: { engine: 'codex', modelId: '' },
          },
        }),
      ]),
      'utf8',
    );
    makeManager();
    const disk = JSON.parse(readFileSync(join(state.dir, 'races.json'), 'utf8')) as { schemaVersion: number; races: RaceGroup[] };
    expect(disk.schemaVersion).toBe(SCHEMA_VERSION);
    expect(disk.races[0]!.roles.racerA.engine).toBe('omp');
  });
});

describe('建场 / 调整角色入口的引擎归一（与载入同一口径）', () => {
  const roles = (engine: string): RaceGroup['roles'] =>
    ({
      racerA: { engine: engine as EngineId, modelId: '' },
      racerB: { engine: 'kimi', modelId: '' },
      judge: { engine: 'codex', modelId: '' },
      builder: { engine: 'codex', modelId: '' },
      auditor: { engine: 'codex', modelId: '' },
    }) as RaceGroup['roles'];

  it('★ 建场：omp-rpc 归一为 omp；未知引擎在建场前拒绝（不落库、不开跑）', () => {
    const m = makeManager();
    const g = m.create({ prompt: 'p', cwd: '/tmp', roles: roles('omp-rpc') });
    expect(g.roles.racerA.engine).toBe('omp');
    expect(() => m.create({ prompt: 'p', cwd: '/tmp', roles: roles('bogus') })).toThrow('未知引擎');
  });

  it('★ updateRole：omp-rpc 归一、未知引擎拒绝且不改写角色表（旧手机包/手编载荷）', () => {
    const m = makeManager();
    const g = m.create({ prompt: 'p', cwd: '/tmp', roles: roles('codex') });
    m.updateRole(g.id, 'racerA', { engine: 'omp-rpc' as EngineId, modelId: 'x' });
    expect(m.get(g.id)!.roles.racerA.engine).toBe('omp');
    expect(() => m.updateRole(g.id, 'racerA', { engine: 'bogus' as EngineId, modelId: 'x' })).toThrow(
      '未知引擎',
    );
    // 抛错发生在写入前：角色表保持上一次的合法值
    expect(m.get(g.id)!.roles.racerA.engine).toBe('omp');
  });
});
