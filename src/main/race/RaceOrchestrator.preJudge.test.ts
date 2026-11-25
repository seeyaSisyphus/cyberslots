import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { RaceGroup, RaceRoleConfigs } from '@shared/race';
import { log } from '../log/logger';
import { RaceOrchestrator, type RaceSessionHost, type RaceSpawnSpec } from './RaceOrchestrator';

const dirs: string[] = [];
beforeEach(() => {
  vi.clearAllMocks();
  state.dir = mkdtempSync(join(tmpdir(), 'race-pre-judge-'));
  dirs.push(state.dir);
});
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const ROLES: RaceRoleConfigs = {
  racerA: { engine: 'codex', modelId: 'gpt-a', effort: 'high' },
  racerB: { engine: 'codex', modelId: 'gpt-b', effort: 'high' },
  judge: { engine: 'antigravity', modelId: 'gemini-4-neon', effort: 'xhigh' },
  builder: { engine: 'kimi', modelId: 'kimi/k3.1-pro', effort: 'max' },
  auditor: { engine: 'antigravity', modelId: 'gemini-4-neon', effort: 'xhigh' },
  preJudge: { engine: 'kimi', modelId: 'kimi/k3.1-pro', effort: 'max' },
};

const RECOMMENDATION = '## 推荐策略\nadoptA\n\n## 一句话结论\nA 更稳妥';
const PRE_JUDGE_SID = 'role-spawned-1';

type TurnEnded = Parameters<RaceSessionHost['onTurnEnded']>[1];

function makeHarness(stopReason = 'end_turn') {
  const listeners = new Map<string, TurnEnded>();
  const transcripts = new Map<string, string>();
  const prompts: Array<{ sessionId: string; effort?: string }> = [];
  const spawns: RaceSpawnSpec[] = [];
  let seq = 0;
  const host: RaceSessionHost = {
    spawn: async (spec) => {
      spawns.push(spec);
      seq += 1;
      return `role-spawned-${seq}`;
    },
    prompt: async (sessionId, _text, effort) => {
      prompts.push({ sessionId, effort });
      transcripts.set(sessionId, RECOMMENDATION);
      listeners.get(sessionId)?.(stopReason, undefined, false, undefined);
    },
    cancelTurn: () => undefined,
    transcript: (sessionId) => transcripts.get(sessionId) ?? '',
    changesDigest: async () => '',
    onTurnEnded: (sessionId, cb) => {
      listeners.set(sessionId, cb);
      return () => listeners.delete(sessionId);
    },
    emit: () => undefined,
    persist: () => undefined,
  };
  return { host, prompts, spawns };
}

function makeGroup(over: Partial<RaceGroup> = {}): RaceGroup {
  return {
    id: 'race-pre-judge',
    prompt: '选择更稳妥的方案',
    cwd: '/tmp/repo',
    roles: ROLES,
    stage: 'judging',
    sessions: {},
    finalPlanVersion: 1,
    annotations: [],
    repairRound: 0,
    maxRepairRounds: 3,
    preJudgeMode: 'suggest',
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

async function flush(times = 120): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

describe('RaceOrchestrator AI 初审配置与诊断日志', () => {
  it('建会话与发题均使用初审专属配置，并记录配置来源和实际下发档位', async () => {
    const h = makeHarness();
    const g = makeGroup();
    const orch = new RaceOrchestrator(h.host, [g]);

    orch.resume(g.id);
    await flush();

    expect(h.spawns).toHaveLength(1);
    expect(h.spawns[0]).toMatchObject({ role: 'preJudge', engine: 'kimi', modelId: 'kimi/k3.1-pro' });
    expect(h.prompts).toEqual([{ sessionId: PRE_JUDGE_SID, effort: 'max' }]);
    expect(g.preJudgeRecommendation).toMatchObject({ strategy: 'adoptA', summary: 'A 更稳妥' });
    expect(log.info).toHaveBeenCalledWith('race', 'pre-judge config resolved', expect.objectContaining({
      raceId: g.id,
      role: 'preJudge',
      configRole: 'preJudge',
      sessionId: PRE_JUDGE_SID,
      engine: 'kimi',
      modelId: 'kimi/k3.1-pro',
      effort: 'max',
    }));
    expect(log.info).toHaveBeenCalledWith('race', 'role turn dispatched', expect.objectContaining({
      raceId: g.id,
      role: 'preJudge',
      sessionId: PRE_JUDGE_SID,
      engine: 'kimi',
      modelId: 'kimi/k3.1-pro',
      effort: 'max',
      attemptId: expect.any(String),
      commandId: expect.any(String),
    }));
  });

  it('旧赛马没有初审专属配置时，建会话与发题一致回落裁判配置', async () => {
    const h = makeHarness();
    const roles = { ...ROLES };
    delete roles.preJudge;
    const g = makeGroup({ roles });
    const orch = new RaceOrchestrator(h.host, [g]);

    orch.resume(g.id);
    await flush();

    expect(h.spawns[0]).toMatchObject({ role: 'preJudge', engine: 'antigravity', modelId: 'gemini-4-neon' });
    expect(h.prompts).toEqual([{ sessionId: PRE_JUDGE_SID, effort: 'xhigh' }]);
    expect(log.info).toHaveBeenCalledWith('race', 'pre-judge config resolved', expect.objectContaining({
      configRole: 'judge',
      effort: 'xhigh',
    }));
  });

  it('赛马创建日志记录每个角色的思考档位', async () => {
    const h = makeHarness();
    const orch = new RaceOrchestrator(h.host);

    orch.create({ prompt: '记录档位', cwd: '/tmp/repo', roles: ROLES, preJudgeMode: 'off' });
    await flush();

    expect(log.info).toHaveBeenCalledWith('race', 'race created', expect.objectContaining({
      efforts: expect.objectContaining({
        judge: 'xhigh',
        preJudge: 'max',
        builder: 'max',
      }),
    }));
  });

  it('初审降级日志携带角色和会话 ID，可关联详细引擎错误', async () => {
    const h = makeHarness('cancelled');
    const g = makeGroup();
    const orch = new RaceOrchestrator(h.host, [g]);

    orch.resume(g.id);
    await flush();

    expect(log.warn).toHaveBeenCalledWith('race', 'pre-judge unavailable, falling back to manual', expect.objectContaining({
      raceId: g.id,
      role: 'preJudge',
      sessionId: PRE_JUDGE_SID,
      reason: expect.any(String),
    }));
  });

  it('designate 模式进 judging 跳过 AI 初审，不建 preJudge 会话并立即采纳预置策略给裁判', async () => {
    const h = makeHarness();
    const g = makeGroup({
      stage: 'rebuttal',
      preJudgeMode: 'designate',
      designateStrategy: 'preferA',
      sessions: { racerA: 's-a', racerB: 's-b' },
      artifacts: { planA: 'plan A', planB: 'plan B', rebuttalA: 'reb A', rebuttalB: 'reb B' },
    });
    const orch = new RaceOrchestrator(h.host, [g]);
    const adoptSpy = vi.spyOn(orch, 'adoptStrategy');

    orch.resume(g.id);
    await flush();

    expect(h.spawns.some((s) => s.role === 'preJudge')).toBe(false);
    expect(h.spawns.some((s) => s.role === 'judge')).toBe(true);
    expect(adoptSpy).toHaveBeenCalledWith(g.id, 'preferA', undefined);
    expect(g.adopt).toEqual({ strategy: 'preferA' });
    expect(g.sessions.preJudge).toBeUndefined();
    expect(g.preJudgeSettled).toBeUndefined();
    expect(g.preJudgeRecommendation).toBeUndefined();
    expect(h.prompts.some((p) => p.sessionId === g.sessions.judge)).toBe(true);
  });

  it('designate 模式即使缺省 designateStrategy，runJudging 也不得回落触发 runPreJudge', async () => {
    const h = makeHarness();
    const g = makeGroup({
      stage: 'rebuttal',
      preJudgeMode: 'designate',
      designateStrategy: undefined,
      sessions: { racerA: 's-a', racerB: 's-b' },
      artifacts: { planA: 'plan A', planB: 'plan B', rebuttalA: 'reb A', rebuttalB: 'reb B' },
    });
    const orch = new RaceOrchestrator(h.host, [g]);

    orch.resume(g.id);
    await flush();

    expect(g.stage).toBe('judging');
    expect(h.spawns.some((s) => s.role === 'preJudge')).toBe(false);
    expect(h.spawns.some((s) => s.role === 'judge')).toBe(true);
    expect(h.prompts).toEqual([]);
    expect(g.sessions.preJudge).toBeUndefined();
  });
});
