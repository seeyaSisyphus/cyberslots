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
import { computeRaceViewStaticMeta } from '@shared/raceViewModel';
import { AUTOMATED_PROMPT_BLOCKED } from '@shared/types';
import { log } from '../log/logger';
import { RaceOrchestrator, type RaceSessionHost, type RaceSpawnSpec } from './RaceOrchestrator';
import { buildRaceViewModel } from './raceViewModel';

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

  it('auto/suggest 初审推荐未配置或已剔除选手时回落人工，绝不自动采纳', async () => {
    const h = makeHarness();
    const emitted: unknown[] = [];
    const basePrompt = h.host.prompt;
    let fakeOut = '## 推荐策略\nadoptC\n\n## 一句话结论\n推荐使用 C';
    h.host = {
      ...h.host,
      emit: (_raceId, event) => emitted.push(event),
      prompt: async (sid, text, effort) => {
        await basePrompt(sid, text, effort);
      },
      transcript: () => fakeOut,
    };

    const g2Racer = makeGroup({
      id: 'race-hallucinated-c',
      stage: 'rebuttal',
      preJudgeMode: 'auto',
      roles: {
        racerA: ROLES.racerA,
        racerB: ROLES.racerB,
        judge: ROLES.judge,
        builder: ROLES.builder,
        auditor: ROLES.auditor,
        preJudge: ROLES.preJudge,
      },
      sessions: { racerA: 's-a', racerB: 's-b' },
      artifacts: { planA: 'plan A', planB: 'plan B', rebuttalA: 'reb A', rebuttalB: 'reb B' },
    });
    const orch = new RaceOrchestrator(h.host, [g2Racer]);
    const adoptSpy = vi.spyOn(orch, 'adoptStrategy');

    orch.resume(g2Racer.id);
    await flush();

    expect(g2Racer.stage).toBe('judging');
    expect(adoptSpy).not.toHaveBeenCalled();
    expect(g2Racer.adopt).toBeUndefined();
    expect(g2Racer.preJudgeRecommendation).toBeUndefined();
    expect(g2Racer.preJudgeSettled).toBe(true);
    expect(emitted).toContainEqual(expect.objectContaining({ type: 'race.preJudgeUnavailable' }));

    fakeOut = '## 推荐策略\npreferC\n\n## 一句话结论\n继续推荐已剔除的 C';
    const gEliminatedC = makeGroup({
      id: 'race-eliminated-c',
      stage: 'rebuttal',
      preJudgeMode: 'auto',
      eliminated: ['racerC'],
      roles: {
        ...ROLES,
        racerC: { engine: 'codex', modelId: 'gpt-c', effort: 'high' },
      },
      sessions: { racerA: 's-a', racerB: 's-b', racerC: 's-c' },
      artifacts: {
        planA: 'plan A',
        planB: 'plan B',
        planC: 'plan C',
        rebuttalA: 'reb A',
        rebuttalB: 'reb B',
        rebuttalC: 'reb C',
      },
    });
    const orch2 = new RaceOrchestrator(h.host, [gEliminatedC]);
    const adoptSpy2 = vi.spyOn(orch2, 'adoptStrategy');

    orch2.resume(gEliminatedC.id);
    await flush();

    expect(adoptSpy2).not.toHaveBeenCalled();
    expect(gEliminatedC.adopt).toBeUndefined();
    expect(gEliminatedC.preJudgeSettled).toBe(true);
  });

  it('planning 期剔除 designate 目标选手会清空指定策略并降级为纯人工并标注 eliminated', async () => {
    const h = makeHarness();
    const emitted: unknown[] = [];
    h.host = {
      ...h.host,
      emit: (_raceId, event) => emitted.push(event),
    };
    const g = makeGroup({
      id: 'race-designate-elim',
      stage: 'planning',
      preJudgeMode: 'designate',
      designateStrategy: 'adoptC',
      designateComment: 'prefer C style',
      roles: {
        ...ROLES,
        racerC: { engine: 'codex', modelId: 'gpt-c', effort: 'high' },
      },
      sessions: { racerA: 's-a', racerB: 's-b', racerC: 's-c' },
    });
    const orch = new RaceOrchestrator(h.host, [g]);

    orch.eliminateRacer(g.id, 'racerC');

    expect(g.eliminated).toEqual(['racerC']);
    expect(g.designateStrategy).toBeUndefined();
    expect(g.designateComment).toBeUndefined();
    expect(g.preJudgeMode).toBe('off');
    expect(g.designateFallbackReason).toBe('eliminated');
    expect(emitted).toContainEqual({ type: 'race.eliminated', role: 'racerC' });
  });

  it('剔除 designate 目标之外的选手时保留指定策略与模式', () => {
    const h = makeHarness();
    const g = makeGroup({
      id: 'race-designate-keep',
      stage: 'planning',
      preJudgeMode: 'designate',
      designateStrategy: 'adoptC',
      roles: {
        ...ROLES,
        racerC: { engine: 'codex', modelId: 'gpt-c', effort: 'high' },
      },
      sessions: { racerA: 's-a', racerB: 's-b', racerC: 's-c' },
    });
    const orch = new RaceOrchestrator(h.host, [g]);

    orch.eliminateRacer(g.id, 'racerA');

    expect(g.eliminated).toEqual(['racerA']);
    expect(g.designateStrategy).toBe('adoptC');
    expect(g.preJudgeMode).toBe('designate');
    expect(g.designateFallbackReason).toBeUndefined();
  });

  it('P1-3 create 校验 designateStrategy：缺 C 时拒绝 adoptC/preferC', () => {
    const h = makeHarness();
    const orch = new RaceOrchestrator(h.host, []);
    const { preJudge: _pj, ...rolesWithoutC } = ROLES;
    expect(() =>
      orch.create({
        prompt: 'task',
        cwd: '/work',
        roles: rolesWithoutC,
        preJudgeMode: 'designate',
        designateStrategy: 'adoptC',
      }),
    ).toThrow(/invalid_params: designateStrategy/);
  });

  it('P0-1 setPreJudgeMode 原子传入 preJudgeConfig：judging 未采纳态切 suggest 时先落盘再按新配置启动初审，切走时 supersede 旧回合不误报降级', async () => {
    let resolveFirstTurn: (() => void) | undefined;
    let firstTurnSid: string | undefined;
    const h = makeHarness();
    const origPrompt = h.host.prompt;
    const origOnTurnEnded = h.host.onTurnEnded;
    const turnListeners = new Map<string, TurnEnded>();
    const cancelSpy = vi.fn();
    const emitted: unknown[] = [];
    h.host = {
      ...h.host,
      emit: (_raceId, event) => emitted.push(event),
      cancelTurn: (sid) => cancelSpy(sid),
      onTurnEnded: (sessionId, cb, cmdId) => {
        turnListeners.set(sessionId, cb);
        const off = origOnTurnEnded(sessionId, cb, cmdId);
        return () => {
          turnListeners.delete(sessionId);
          off();
        };
      },
      prompt: async (sessionId, text, effort) => {
        if (!firstTurnSid) {
          firstTurnSid = sessionId;
          await new Promise<void>((resolve) => {
            resolveFirstTurn = resolve;
          });
          turnListeners.get(sessionId)?.('cancelled', undefined, false, undefined);
          return;
        }
        return origPrompt(sessionId, text, effort);
      },
    };
    const { preJudge: _pj, ...rolesWithoutPre } = ROLES;
    const g = makeGroup({
      id: 'race-atomic-prejudge',
      stage: 'judging',
      preJudgeMode: 'off',
      roles: rolesWithoutPre,
      sessions: { racerA: 's-a', racerB: 's-b' },
      artifacts: { planA: 'plan A', planB: 'plan B', rebuttalA: 'reb A', rebuttalB: 'reb B' },
    });
    const orch = new RaceOrchestrator(h.host, [g]);

    orch.setPreJudgeMode(g.id, {
      mode: 'suggest',
      preJudgeConfig: { engine: 'kimi', modelId: 'kimi-k2', effort: 'high' },
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    expect(g.preJudgeMode).toBe('suggest');
    expect(g.roles.preJudge).toEqual({ engine: 'kimi', modelId: 'kimi-k2', effort: 'high' });
    expect(h.spawns[0]).toMatchObject({ role: 'preJudge', engine: 'kimi', modelId: 'kimi-k2' });

    orch.setPreJudgeMode(g.id, {
      mode: 'suggest',
      preJudgeConfig: { engine: 'codex', modelId: 'gpt-5', effort: 'medium' },
    });
    resolveFirstTurn?.();
    await flush();

    expect(cancelSpy).toHaveBeenCalledWith(firstTurnSid);
    expect(emitted.some((e) => (e as { type?: string }).type === 'race.preJudgeUnavailable')).toBe(false);
    expect(h.spawns).toHaveLength(2);
    expect(h.spawns[1]).toMatchObject({ role: 'preJudge', engine: 'codex', modelId: 'gpt-5' });
    expect(g.preJudgeRecommendation?.strategy).toBe('adoptA');
  });

  it('NEW-P0-1：planning 跑选手期间提前改配 judge/preJudge 不扼杀在途链；judging 同批切 suggest 并改 judge 不杀死 runPreJudge', async () => {
    const h = makeHarness();
    const listeners = new Map<string, TurnEnded>();
    const transcripts = new Map<string, string>();
    const prompts: Array<{ sessionId: string; text: string }> = [];
    const deferredRacers = new Map<string, () => void>();
    const origSpawn = h.host.spawn;
    let roleSeq = 0;
    const roleBySid = new Map<string, string>();
    const raceHost: RaceSessionHost = {
      ...h.host,
      spawn: async (spec) => {
        const sid = await origSpawn(spec);
        roleSeq += 1;
        roleBySid.set(sid, `${spec.role}-${roleSeq}`);
        return sid;
      },
      onTurnEnded: (sessionId, cb) => {
        listeners.set(sessionId, cb);
        return () => listeners.delete(sessionId);
      },
      transcript: (sessionId) => transcripts.get(sessionId) ?? '',
      prompt: async (sessionId, text) => {
        prompts.push({ sessionId, text });
        if (text.includes('请针对下面的任务，独立产出')) {
          await new Promise<void>((resolve) => {
            deferredRacers.set(sessionId, resolve);
          });
          transcripts.set(sessionId, '## 方案\nOK');
          listeners.get(sessionId)?.('end_turn');
          return;
        }
        if (text.includes('这是其余') && text.includes('反驳')) {
          transcripts.set(sessionId, '## ⚔ 反驳\nOK');
          listeners.get(sessionId)?.('end_turn');
          return;
        }
        transcripts.set(sessionId, RECOMMENDATION);
        listeners.get(sessionId)?.('end_turn');
      },
    };
    const orch = new RaceOrchestrator(raceHost, []);
    const g = orch.create({
      prompt: '提前改裁判与初审',
      cwd: '/tmp/repo',
      roles: ROLES,
      preJudgeMode: 'suggest',
    });
    await new Promise<void>((r) => setTimeout(r, 15));
    expect(deferredRacers.size).toBe(2);

    // planning 在跑期间通过总控提前改配 judge 和 preJudge
    orch.updateRole(g.id, 'judge', { engine: 'codex', modelId: 'gpt-judge-new', effort: 'high' });
    orch.updateRole(g.id, 'preJudge', { engine: 'codex', modelId: 'gpt-pj-new', effort: 'medium' });

    for (const release of deferredRacers.values()) release();
    await flush();

    expect(g.stage).toBe('judging');
    expect(g.artifacts?.planA).toBeTruthy();
    expect(g.artifacts?.rebuttalA).toBeTruthy();
    expect(g.preJudgeRecommendation?.strategy).toBe('adoptA');
    expect(h.spawns.find((s) => s.role === 'judge')?.modelId).toBe('gpt-judge-new');
    expect(h.spawns.find((s) => s.role === 'preJudge')?.modelId).toBe('gpt-pj-new');

    // judging 未采纳态：先 setPreJudgeMode 切 off 再原子切入 auto 并紧接 updateRole('judge')，不得杀死 runPreJudge
    orch.setPreJudgeMode(g.id, { mode: 'off' });
    expect(g.preJudgeMode).toBe('off');
    orch.setPreJudgeMode(g.id, {
      mode: 'auto',
      preJudgeConfig: { engine: 'kimi', modelId: 'k3-combo' },
    });
    orch.updateRole(g.id, 'judge', { engine: 'kimi', modelId: 'k3-judge-combo' });
    await flush();

    expect(g.preJudgeRecommendation?.strategy).toBe('adoptA');
    expect(g.adopt?.strategy).toBe('adoptA');
  });

  it('NEW-P1-2：preJudge 正在 spawn 建会话时切 off 不挂孤儿会话、换配置只跑新版，且 interrupted 态切 suggest 先清横幅', async () => {
    const h = makeHarness();
    const spawnResolvers: Array<(sid: string) => void> = [];
    const emitted: Array<{ type: string }> = [];
    let spawnCount = 0;
    const raceHost: RaceSessionHost = {
      ...h.host,
      emit: (_id, ev) => emitted.push(ev as { type: string }),
      spawn: async (spec) => {
        h.spawns.push(spec);
        spawnCount += 1;
        const sid = `role-deferred-${spawnCount}`;
        if (spec.role === 'preJudge' && spawnCount <= 2) {
          await new Promise<void>((resolve) => {
            spawnResolvers.push(() => resolve());
          });
        }
        return sid;
      },
    };
    const { preJudge: _pj, ...rolesWithoutPre } = ROLES;
    const g = makeGroup({
      id: 'race-spawn-race',
      stage: 'judging',
      preJudgeMode: 'off',
      interrupted: true,
      error: 'previous interrupted',
      roles: rolesWithoutPre,
      sessions: { racerA: 's-a', racerB: 's-b' },
      artifacts: { planA: 'PA', planB: 'PB', rebuttalA: 'RA', rebuttalB: 'RB' },
    });
    const orch = new RaceOrchestrator(raceHost, [g]);

    // 1. interrupted + error 态下切 suggest：先清掉 interrupted/error，再进入 spawn
    orch.setPreJudgeMode(g.id, {
      mode: 'suggest',
      preJudgeConfig: { engine: 'kimi', modelId: 'k2-first' },
    });
    expect(g.interrupted).toBe(false);
    expect(g.error).toBeUndefined();
    expect(emitted.some((e) => e.type === 'race.stage')).toBe(true);
    expect(g.preparingRoles).toContain('preJudge');

    // 2. spawn 挂起期间切 off 再释放旧 spawn：不得挂出孤儿 sessions.preJudge
    orch.setPreJudgeMode(g.id, { mode: 'off' });
    expect(g.preparingRoles).toBeUndefined();
    spawnResolvers.shift()?.('role-deferred-1');
    await flush();
    expect(g.sessions.preJudge).toBeUndefined();
    expect(h.prompts).toHaveLength(0);

    // 3. spawn 挂起期间切到新配置 auto(M2)：旧 spawn(M1) 退出，只运行 M2 并自动采纳
    orch.setPreJudgeMode(g.id, {
      mode: 'suggest',
      preJudgeConfig: { engine: 'kimi', modelId: 'k2-stale' },
    });
    orch.setPreJudgeMode(g.id, {
      mode: 'auto',
      preJudgeConfig: { engine: 'codex', modelId: 'gpt-fresh' },
    });
    while (spawnResolvers.length > 0) spawnResolvers.shift()?.('done');
    await flush();

    expect(g.roles.preJudge?.modelId).toBe('gpt-fresh');
    expect(g.adopt?.strategy).toBe('adoptA');
    const preJudgePrompts = h.prompts.filter((p) => p.sessionId === g.sessions.preJudge);
    expect(preJudgePrompts).toHaveLength(1);
    expect(h.prompts.some((p) => p.sessionId === 'role-deferred-1' || p.sessionId === 'role-deferred-2')).toBe(false);
    expect(h.spawns.filter((s) => s.role === 'preJudge').pop()?.modelId).toBe('gpt-fresh');
  });

  it('P1-1：runJudging 预热 judge 挂起期间换 judge 模型不静默复用旧 M1，切 suggest 不双 spawn preJudge，restartPlanning 不跨阶段误跑', async () => {
    // 1) 预热 judge(M1) 挂起期间改配 judge(M2) → 释放 M1 后不得把 M1 绑进 sessions.judge，采纳后以 M2 出方案
    {
      const h = makeHarness();
      let releaseJudgeM1: (() => void) | undefined;
      const transcripts = new Map<string, string>();
      const listeners = new Map<string, TurnEnded>();
      const validFinalPlan = [
        '## 目标',
        '完整实现目标，确保裁判方案内容详尽且可直接指导后续执行者按步骤完成所有代码修改与回归验证。',
        '## 具体修改',
        '1. 修改 src/a.ts，补充边界校验逻辑与状态机代际判定，确保异步建会话期间换模型不会复用过期会话实例。',
        '2. 修改 src/b.ts，完善跨角色批量保存顺序与错误提示映射，避免前序调用抢先拉起阶段链。',
        '## 验证方式',
        '运行全部赛马编排与状态机回归测试，确认所有断言稳定通过。',
      ].join('\n');
      let seq = 0;
      const raceHost: RaceSessionHost = {
        ...h.host,
        spawn: async (spec) => {
          h.spawns.push(spec);
          seq += 1;
          const sid = `${spec.role}-${spec.modelId}-${seq}`;
          if (spec.role === 'judge' && spec.modelId === ROLES.judge.modelId) {
            await new Promise<void>((resolve) => {
              releaseJudgeM1 = resolve;
            });
          }
          return sid;
        },
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb);
          return () => listeners.delete(sessionId);
        },
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        prompt: async (sessionId, text) => {
          h.prompts.push({ sessionId });
          if (text.includes('请针对下面的任务，独立产出')) {
            transcripts.set(sessionId, '## 方案\nOK');
          } else if (text.includes('这是其余') && text.includes('反驳')) {
            transcripts.set(sessionId, '## ⚔ 反驳\nOK');
          } else {
            transcripts.set(sessionId, validFinalPlan);
          }
          listeners.get(sessionId)?.('end_turn');
        },
      };
      const orch = new RaceOrchestrator(raceHost, []);
      const g = orch.create({ prompt: '预热换裁判', cwd: '/tmp/repo', roles: ROLES, preJudgeMode: 'off' });
      await new Promise<void>((r) => setTimeout(r, 20));
      expect(g.stage).toBe('judging');
      expect(releaseJudgeM1).toBeDefined();

      // 挂起期间改配 judge 为 M2，然后释放旧 M1 spawn
      orch.updateRole(g.id, 'judge', { engine: 'kimi', modelId: 'm-j-v2' });
      releaseJudgeM1!();
      await flush();

      expect(g.sessions.judge).toBeUndefined();

      // 采纳策略进入 runFuse：必须 spawn 并运行 M2，而不是旧 M1
      orch.adoptStrategy(g.id, 'adoptA');
      await flush();
      expect(g.sessions.judge).toContain('m-j-v2');
      expect(h.prompts.some((p) => p.sessionId.includes('m-j-v2'))).toBe(true);
      expect(h.prompts.some((p) => p.sessionId.includes(`judge-${ROLES.judge.modelId}-`))).toBe(false);
    }

    // 2) 预热 judge 挂起期间切 setPreJudgeMode('suggest')（preJudge spawn 也挂起）→ 释放 judge 后不得双 spawn preJudge
    {
      const h = makeHarness();
      let releaseJudge: (() => void) | undefined;
      let releasePreJudge: (() => void) | undefined;
      let seq = 0;
      const listeners = new Map<string, TurnEnded>();
      const transcripts = new Map<string, string>();
      const raceHost: RaceSessionHost = {
        ...h.host,
        spawn: async (spec) => {
          h.spawns.push(spec);
          seq += 1;
          const sid = `${spec.role}-${seq}`;
          if (spec.role === 'judge') {
            await new Promise<void>((r) => {
              releaseJudge = r;
            });
          } else if (spec.role === 'preJudge') {
            await new Promise<void>((r) => {
              releasePreJudge = r;
            });
          }
          return sid;
        },
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb);
          return () => listeners.delete(sessionId);
        },
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        prompt: async (sessionId, text) => {
          h.prompts.push({ sessionId });
          if (text.includes('请针对下面的任务，独立产出')) transcripts.set(sessionId, '## 方案\nOK');
          else if (text.includes('这是其余') && text.includes('反驳')) transcripts.set(sessionId, '## ⚔ 反驳\nOK');
          else transcripts.set(sessionId, RECOMMENDATION);
          listeners.get(sessionId)?.('end_turn');
        },
      };
      const orch = new RaceOrchestrator(raceHost, []);
      const g = orch.create({ prompt: '防双重初审', cwd: '/tmp/repo', roles: ROLES, preJudgeMode: 'off' });
      await new Promise<void>((r) => setTimeout(r, 20));
      expect(releaseJudge).toBeDefined();

      orch.setPreJudgeMode(g.id, { mode: 'suggest', preJudgeConfig: { engine: 'kimi', modelId: 'k2-single' } });
      await new Promise<void>((r) => setTimeout(r, 10));
      expect(releasePreJudge).toBeDefined();

      // 释放 judge 预热，再释放 preJudge：preJudge 全程仅允许 spawn 一次
      releaseJudge!();
      await new Promise<void>((r) => setTimeout(r, 10));
      releasePreJudge!();
      await flush();

      expect(h.spawns.filter((s) => s.role === 'preJudge')).toHaveLength(1);
      expect(g.preJudgeRecommendation?.strategy).toBe('adoptA');
    }

    // 3) 预热 judge 挂起期间点 restartPlanning 回到 planning → 释放 judge 后不得在 planning 阶段误起 runPreJudge
    {
      const h = makeHarness();
      let releaseJudge: (() => void) | undefined;
      let planningDone = false;
      let seq = 0;
      const listeners = new Map<string, TurnEnded>();
      const transcripts = new Map<string, string>();
      const raceHost: RaceSessionHost = {
        ...h.host,
        spawn: async (spec) => {
          h.spawns.push(spec);
          seq += 1;
          const sid = `${spec.role}-${seq}`;
          if (spec.role === 'judge') {
            await new Promise<void>((r) => {
              releaseJudge = r;
            });
          }
          return sid;
        },
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb);
          return () => listeners.delete(sessionId);
        },
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        prompt: async (sessionId, text) => {
          h.prompts.push({ sessionId });
          if (text.includes('请针对下面的任务，独立产出')) {
            if (planningDone) {
              // 重跑规划后挂住选手，验证仍停留在 planning 且无 preJudge 误触发
              return;
            }
            transcripts.set(sessionId, '## 方案\nOK');
          } else if (text.includes('这是其余') && text.includes('反驳')) {
            transcripts.set(sessionId, '## ⚔ 反驳\nOK');
          }
          listeners.get(sessionId)?.('end_turn');
        },
      };
      const orch = new RaceOrchestrator(raceHost, []);
      const g = orch.create({ prompt: '重跑防泄露', cwd: '/tmp/repo', roles: ROLES, preJudgeMode: 'suggest' });
      await new Promise<void>((r) => setTimeout(r, 20));
      expect(g.stage).toBe('judging');
      expect(releaseJudge).toBeDefined();

      planningDone = true;
      orch.restartPlanning(g.id);
      expect(g.stage).toBe('planning');

      releaseJudge!();
      await flush();

      expect(g.stage).toBe('planning');
      expect(h.spawns.filter((s) => s.role === 'preJudge')).toHaveLength(0);
    }
  });

  it('P1-3 / P2-2 / P2-3：runFuse 首轮不合格切代后不发二次重试；judging 中断态切 off 清中断；runFuse 建会话中仅调 effort 不双跑', async () => {
    // 1) P2-2：judging && !adopt && interrupted 切回 off 时清掉 interrupted/error 并广播 race.stage
    {
      const h = makeHarness();
      const emitted: Array<{ type: string }> = [];
      const raceHost: RaceSessionHost = {
        ...h.host,
        emit: (_id, ev) => emitted.push(ev as { type: string }),
      };
      const g = makeGroup({
        id: 'race-pj-off-clear',
        stage: 'judging',
        preJudgeMode: 'suggest',
        interrupted: true,
        error: '已手动停止',
        sessions: { racerA: 's-a', racerB: 's-b', judge: 's-j', preJudge: 's-pj' },
        artifacts: { planA: 'PA', planB: 'PB', rebuttalA: 'RA', rebuttalB: 'RB' },
      });
      const orch = new RaceOrchestrator(raceHost, [g]);

      orch.setPreJudgeMode(g.id, { mode: 'off' });
      expect(g.preJudgeMode).toBe('off');
      expect(g.interrupted).toBe(false);
      expect(g.error).toBeUndefined();
      expect(emitted.some((e) => e.type === 'race.stage')).toBe(true);
    }

    // 2) P2-3：runFuse 异步 spawn judge 期间仅调 effort 不重复拉起 runFuse
    {
      const h = makeHarness();
      let releaseSpawn: (() => void) | undefined;
      const listeners = new Map<string, TurnEnded>();
      const transcripts = new Map<string, string>();
      const validFinalPlan = [
        '## 目标',
        '完整实现目标，确保裁判方案内容详尽且可直接指导后续执行者按步骤完成所有代码修改与回归验证。',
        '## 具体修改',
        '1. 修改 src/a.ts，补充边界校验逻辑与状态机代际判定，确保异步建会话期间仅调 effort 不会重复拉起 runFuse。',
        '2. 修改 src/b.ts，完善跨角色批量保存顺序与错误提示映射，保证无竞态与半提交状态。',
        '## 验证方式',
        '运行全部赛马编排与状态机回归测试，确认所有断言稳定通过。',
      ].join('\n');
      const raceHost: RaceSessionHost = {
        ...h.host,
        spawn: async (spec) => {
          h.spawns.push(spec);
          await new Promise<void>((r) => {
            releaseSpawn = r;
          });
          return 'judge-only-1';
        },
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb);
          return () => listeners.delete(sessionId);
        },
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        prompt: async (sessionId, _text, effort) => {
          h.prompts.push({ sessionId, effort });
          transcripts.set(sessionId, validFinalPlan);
          listeners.get(sessionId)?.('end_turn');
        },
      };
      const g = makeGroup({
        id: 'race-judge-effort-prep',
        stage: 'judging',
        sessions: { racerA: 's-a', racerB: 's-b' },
        artifacts: { planA: 'PA', planB: 'PB', rebuttalA: 'RA', rebuttalB: 'RB' },
      });
      const orch = new RaceOrchestrator(raceHost, [g]);
      orch.adoptStrategy(g.id, 'adoptA');
      await new Promise<void>((r) => setTimeout(r, 10));
      expect(g.preparingRoles).toContain('judge');

      orch.updateRole(g.id, 'judge', { ...g.roles.judge, effort: 'high' });
      releaseSpawn!();
      await flush();

      expect(h.spawns.filter((s) => s.role === 'judge')).toHaveLength(1);
      expect(h.prompts).toHaveLength(1);
      expect(h.prompts[0]!.effort).toBe('high');
      expect(g.preparingRoles).toBeUndefined();
      expect(g.finalPlan).toContain('完整实现目标');
    }

    // 3) P1-3：runFuse 首轮返回不可审计占位方案且在返回间隙切代换裁判 → 旧 runFuse 不发第二次重试、不写旧 error
    {
      const h = makeHarness();
      const listeners = new Map<string, TurnEnded>();
      const transcripts = new Map<string, string>();
      let firstJudgeEnd: (() => void) | undefined;
      const validFinalPlan = [
        '## 目标',
        '新版裁判方案：完整输出可审计实施方案，验证旧裁判首轮不可审计文本在切代后不会触发二次重试或污染当前代错误状态。',
        '## 具体修改',
        '1. 修改 src/x.ts，增加代际检查与会话一致性校验，屏蔽过期回合的二次重试与 error.set 写入，防止旧会话跨代覆盖新裁判状态。',
        '2. 修改 src/y.ts，确保新版裁判方案落地后清除所有临时状态并正确保留可审计的完整实施方案正文与验证清单。',
        '## 验证方式',
        '运行全部赛马回归测试与静态门禁检查，确认所有用例与门禁稳定通过且无任何残留告警。',
      ].join('\n');
      const raceHost: RaceSessionHost = {
        ...h.host,
        spawn: async (spec) => {
          h.spawns.push(spec);
          return `judge-new-${h.spawns.length}`;
        },
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb);
          return () => listeners.delete(sessionId);
        },
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        prompt: async (sessionId, _text) => {
          h.prompts.push({ sessionId });
          if (sessionId === 'judge-old-1') {
            transcripts.set(sessionId, '已完成');
            firstJudgeEnd = () => listeners.get(sessionId)?.('end_turn');
            return;
          }
          transcripts.set(sessionId, validFinalPlan);
          listeners.get(sessionId)?.('end_turn');
        },
      };
      const g = makeGroup({
        id: 'race-fuse-stale-retry',
        stage: 'judging',
        sessions: { racerA: 's-a', racerB: 's-b', judge: 'judge-old-1' },
        artifacts: { planA: 'PA', planB: 'PB', rebuttalA: 'RA', rebuttalB: 'RB' },
      });
      const orch = new RaceOrchestrator(raceHost, [g]);
      orch.adoptStrategy(g.id, 'adoptA');
      await new Promise<void>((r) => setTimeout(r, 10));
      expect(firstJudgeEnd).toBeDefined();

      // 旧裁判首轮即将返回不可审计文本，同时切代更换裁判模型
      firstJudgeEnd!();
      orch.updateRole(g.id, 'judge', { engine: 'kimi', modelId: 'k3-fresh-judge' });
      await flush();

      expect(h.prompts.filter((p) => p.sessionId === 'judge-old-1')).toHaveLength(1);
      expect(g.error).toBeUndefined();
      expect(g.finalPlan).toContain('新版裁判方案');
    }

    // 4) P1-3（runRevise）：修订首轮返回不可审计文本前已切代换裁判 → 旧 runRevise 不污染 error 也不覆盖新修订方案
    {
      const h = makeHarness();
      const listeners = new Map<string, TurnEnded>();
      const transcripts = new Map<string, string>();
      let oldReviseEnd: (() => void) | undefined;
      const oldPlan = [
        '## 目标',
        '旧版最终方案 v1，包含完整目标、详细分步实施计划与验证方式，满足可审计方案最小长度与结构要求，供批注修订循环回归测试使用。',
        '## 具体修改',
        '1. 实现基础路径并保留全部历史接口兼容性，确保既有数据格式与事件流不发生破坏性变更，所有调用方均可平滑升级。',
        '2. 补充基础单元测试覆盖核心逻辑分支与异常兜底，覆盖规划、反驳、裁判融合、执行与审计全链路核心场景。',
        '## 验证方式',
        '运行全部赛马回归测试与静态门禁检查，确认旧版 v1 方案通过基础校验且无新增告警。',
      ].join('\n');
      const newRevisedPlan = [
        '## 目标',
        '新版修订方案 v2，已按用户批注补齐全部并发边界处理与错误校验，替换旧裁判并产出完整可审计实施方案，供执行者直接落地实施。',
        '## 具体修改',
        '1. 更新核心状态迁移逻辑并增加代际校验，防止过期裁判回合覆盖当前代结果或污染错误横幅，确保异步取消后零状态泄露。',
        '2. 补充端到端与单测覆盖，验证批注修订过程中切换裁判模型时旧回合静默退出且新版方案顺利落盘定稿。',
        '## 验证方式',
        '运行全部赛马回归测试、类型检查与静态检查，确认所有用例与门禁稳定通过且无新增错误。',
      ].join('\n');
      const raceHost: RaceSessionHost = {
        ...h.host,
        spawn: async (spec) => {
          h.spawns.push(spec);
          return `judge-rev-${h.spawns.length}`;
        },
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb);
          return () => listeners.delete(sessionId);
        },
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        prompt: async (sessionId) => {
          h.prompts.push({ sessionId });
          if (sessionId === 'judge-rev-old') {
            transcripts.set(sessionId, '已完成');
            oldReviseEnd = () => listeners.get(sessionId)?.('end_turn');
            return;
          }
          transcripts.set(sessionId, newRevisedPlan);
          listeners.get(sessionId)?.('end_turn');
        },
      };
      const g = makeGroup({
        id: 'race-revise-stale',
        stage: 'judging',
        adopt: { strategy: 'adoptA' },
        finalPlan: oldPlan,
        finalPlanVersion: 1,
        sessions: { racerA: 's-a', racerB: 's-b', judge: 'judge-rev-old' },
      });
      const orch = new RaceOrchestrator(raceHost, [g]);
      orch.reviseJudge(g.id, '补充并发边界处理');
      await new Promise<void>((r) => setTimeout(r, 10));
      expect(oldReviseEnd).toBeDefined();

      oldReviseEnd!();
      orch.updateRole(g.id, 'judge', { engine: 'kimi', modelId: 'k3-revise-new' });
      await flush();

      expect(g.error).toBeUndefined();
      expect(g.finalPlan).toContain('新版修订方案 v2');
    }
  });

  it('R4 P1-1 / P1-2 / P1-3 / P1-5 / P2-1 / P2-2：初审 spawn 降级、裁判单飞与代际守卫、safe 防撕锁、preJudge effort 与 restartPlanning 清理', async () => {
    const validPlan = [
      '## 目标',
      '完整可审计的最终实施方案，用于验证 R4 审核修复后的裁判单飞建会话、重跑切代与错误降级不阻断，确保执行者可直接按步骤落地。',
      '## 具体修改',
      '1. 在编排器层增加 single-flight 建会话去重与代际错误守卫，杜绝并发双 spawn 孤儿会话与旧代迟到失败跨代撕毁回退写锁。',
      '2. 在初审与重跑规划路径完善降级与清理闭环，确保任何建会话异常下人工 4 选 1 始终可达且回炉重赛彻底清净历史状态。',
      '## 验证方式',
      '运行全部赛马回归测试、类型检查与静态门禁检查，确认 114 个测试文件与全部守卫稳定通过。',
    ].join('\n');

    // 1) R4 P1-1：preJudge host.spawn 抛错 → 优雅降级（preJudgeSettled=true、不置 interrupted、发 preJudgeUnavailable）
    {
      const h = makeHarness();
      const emitted: Array<{ type: string }> = [];
      const raceHost: RaceSessionHost = {
        ...h.host,
        emit: (_id, ev) => emitted.push(ev as { type: string }),
        spawn: async (spec) => {
          h.spawns.push(spec);
          if (spec.role === 'preJudge') throw new Error('cli_spawn_failed');
          return `sid-${spec.role}`;
        },
      };
      const g = makeGroup({
        id: 'race-pj-spawn-fail',
        stage: 'judging',
        preJudgeMode: 'off',
        sessions: { racerA: 's-a', racerB: 's-b', judge: 's-j' },
        artifacts: { planA: 'PA', planB: 'PB', rebuttalA: 'RA', rebuttalB: 'RB' },
      });
      const orch = new RaceOrchestrator(raceHost, [g]);
      orch.setPreJudgeMode(g.id, { mode: 'suggest', preJudgeConfig: { engine: 'kimi', modelId: 'k2-bad' } });
      await flush();

      expect(g.preJudgeSettled).toBe(true);
      expect(g.interrupted).toBeFalsy();
      expect(g.error).toBeUndefined();
      expect(g.preparingRoles).toBeUndefined();
      expect(emitted.some((e) => e.type === 'race.preJudgeUnavailable')).toBe(true);
    }

    // 2) R4 P1-2：ensureJudgeForTurn 建会话期间连点 rerunJudge / revokeAdopt+重选，仅 spawn 一次且不双发 prompt、不误清 preparingRoles
    {
      const h = makeHarness();
      let releaseJudgeSpawn: (() => void) | undefined;
      const listeners = new Map<string, TurnEnded>();
      const transcripts = new Map<string, string>();
      const raceHost: RaceSessionHost = {
        ...h.host,
        spawn: async (spec) => {
          h.spawns.push(spec);
          await new Promise<void>((r) => {
            releaseJudgeSpawn = r;
          });
          return `judge-sf-${h.spawns.length}`;
        },
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb);
          return () => listeners.delete(sessionId);
        },
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        prompt: async (sessionId) => {
          h.prompts.push({ sessionId });
          transcripts.set(sessionId, validPlan);
          listeners.get(sessionId)?.('end_turn');
        },
      };
      const g = makeGroup({
        id: 'race-rerun-during-spawn',
        stage: 'judging',
        sessions: { racerA: 's-a', racerB: 's-b' },
        artifacts: { planA: 'PA', planB: 'PB', rebuttalA: 'RA', rebuttalB: 'RB' },
      });
      const orch = new RaceOrchestrator(raceHost, [g]);
      orch.adoptStrategy(g.id, 'adoptA');
      await new Promise<void>((r) => setTimeout(r, 10));
      expect(releaseJudgeSpawn).toBeDefined();

      // 建会话途中再次 rerunJudge，再 revokeAdopt 后重选策略
      orch.rerunJudge(g.id);
      orch.revokeAdopt(g.id);
      orch.adoptStrategy(g.id, 'adoptB');
      expect(g.preparingRoles).toContain('judge');

      releaseJudgeSpawn!();
      await flush();

      expect(h.spawns.filter((s) => s.role === 'judge')).toHaveLength(1);
      expect(h.prompts).toHaveLength(1);
      expect(g.adopt?.strategy).toBe('adoptB');
      expect(g.finalPlan).toContain('完整可审计的最终实施方案');
      expect(g.preparingRoles).toBeUndefined();
    }

    // 3) R4 P1-3：旧代异步建会话迟到 reject 时，safe() 按代际静默丢弃，绝不撕毁新代 revertingBuilder 锁
    {
      const h = makeHarness();
      let rejectOldSpawn: ((err: Error) => void) | undefined;
      let releaseRevert: (() => void) | undefined;
      const listeners = new Map<string, TurnEnded>();
      const transcripts = new Map<string, string>();
      const raceHost: RaceSessionHost = {
        ...h.host,
        spawn: async (spec) => {
          h.spawns.push(spec);
          if (spec.role === 'builder' && spec.modelId === ROLES.builder.modelId) {
            return await new Promise<string>((_res, rej) => {
              rejectOldSpawn = rej;
            });
          }
          return `sid-${spec.role}-${h.spawns.length}`;
        },
        revertBuilderSessions: async () => {
          await new Promise<void>((r) => {
            releaseRevert = r;
          });
          return { reverted: true, revertedFiles: ['a.ts'] };
        },
        changesDigest: async () => 'M a.ts (+3/-1)',
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb);
          return () => listeners.delete(sessionId);
        },
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        prompt: async (sessionId, text) => {
          h.prompts.push({ sessionId });
          transcripts.set(sessionId, text.includes('VERDICT') ? 'VERDICT: PASS\nOK' : '已按方案完成实施');
          listeners.get(sessionId)?.('end_turn');
        },
      };
      const g = makeGroup({
        id: 'race-stale-safe-reject',
        stage: 'building',
        finalPlan: validPlan,
        finalPlanVersion: 1,
        sessions: {},
        builderSessions: ['prev-b-1'],
      });
      const orch = new RaceOrchestrator(raceHost, [g]);
      orch.resume(g.id);
      await new Promise<void>((r) => setTimeout(r, 10));
      expect(rejectOldSpawn).toBeDefined();

      // 切新 builder 并触发异步回退加锁
      orch.updateRole(g.id, 'builder', { engine: 'codex', modelId: 'gpt-b2' }, { revertBuilderChanges: true });
      await new Promise<void>((r) => setTimeout(r, 10));
      expect(g.revertingBuilder).toBe(true);
      expect(releaseRevert).toBeDefined();

      // 旧代 spawn 迟到抛错：不得打停新代或清掉 revertingBuilder
      rejectOldSpawn!(new Error('old_builder_spawn_timeout'));
      await new Promise<void>((r) => setTimeout(r, 10));
      expect(g.revertingBuilder).toBe(true);
      expect(g.interrupted).toBe(false);
      expect(g.error).toBeUndefined();

      releaseRevert!();
      await flush();
      expect(g.stage).toBe('done');
      expect(g.delivered).toBe(true);
    }

    // 4) R4 P1-5：runJudging 预热 judge 与 adoptStrategy 并发走 single-flight（仅 spawn 1 次）；预热 M1 换 M2 后 M1 失败不打停赛马
    {
      const h = makeHarness();
      let releasePrewarm: (() => void) | undefined;
      const listeners = new Map<string, TurnEnded>();
      const transcripts = new Map<string, string>();
      const raceHost: RaceSessionHost = {
        ...h.host,
        spawn: async (spec) => {
          h.spawns.push(spec);
          if (spec.role === 'judge') {
            await new Promise<void>((r) => {
              releasePrewarm = r;
            });
          }
          return `sf-${spec.role}-${h.spawns.length}`;
        },
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb);
          return () => listeners.delete(sessionId);
        },
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        prompt: async (sessionId, text) => {
          h.prompts.push({ sessionId });
          if (text.includes('请针对下面的任务，独立产出')) transcripts.set(sessionId, '## 方案\nOK');
          else if (text.includes('这是其余') && text.includes('反驳')) transcripts.set(sessionId, '## ⚔ 反驳\nOK');
          else transcripts.set(sessionId, validPlan);
          listeners.get(sessionId)?.('end_turn');
        },
      };
      const orch = new RaceOrchestrator(raceHost, []);
      const g = orch.create({ prompt: '单飞预热', cwd: '/tmp/repo', roles: ROLES, preJudgeMode: 'off' });
      await new Promise<void>((r) => setTimeout(r, 20));
      expect(g.stage).toBe('judging');
      expect(releasePrewarm).toBeDefined();

      // 预热未返回前直接 adoptStrategy
      orch.adoptStrategy(g.id, 'adoptA');
      releasePrewarm!();
      await flush();

      expect(h.spawns.filter((s) => s.role === 'judge')).toHaveLength(1);
      expect(g.finalPlan).toContain('完整可审计的最终实施方案');
    }
    {
      const h = makeHarness();
      let rejectPrewarm: ((err: Error) => void) | undefined;
      const listeners = new Map<string, TurnEnded>();
      const transcripts = new Map<string, string>();
      const raceHost: RaceSessionHost = {
        ...h.host,
        spawn: async (spec) => {
          h.spawns.push(spec);
          if (spec.role === 'judge' && spec.modelId === ROLES.judge.modelId) {
            return await new Promise<string>((_res, rej) => {
              rejectPrewarm = rej;
            });
          }
          return `ok-${spec.role}-${spec.modelId}`;
        },
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb);
          return () => listeners.delete(sessionId);
        },
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        prompt: async (sessionId, text) => {
          h.prompts.push({ sessionId });
          if (text.includes('请针对下面的任务，独立产出')) transcripts.set(sessionId, '## 方案\nOK');
          else if (text.includes('这是其余') && text.includes('反驳')) transcripts.set(sessionId, '## ⚔ 反驳\nOK');
          else transcripts.set(sessionId, validPlan);
          listeners.get(sessionId)?.('end_turn');
        },
      };
      const orch = new RaceOrchestrator(raceHost, []);
      const g = orch.create({ prompt: '预热失败换裁判', cwd: '/tmp/repo', roles: ROLES, preJudgeMode: 'off' });
      await new Promise<void>((r) => setTimeout(r, 20));
      expect(rejectPrewarm).toBeDefined();

      orch.updateRole(g.id, 'judge', { engine: 'kimi', modelId: 'k3-healthy' });
      rejectPrewarm!(new Error('old_judge_cli_missing'));
      await flush();

      expect(g.interrupted).toBeFalsy();
      expect(g.error).toBeUndefined();
      orch.adoptStrategy(g.id, 'adoptA');
      await flush();
      expect(g.sessions.judge).toBe('ok-judge-k3-healthy');
      expect(g.finalPlan).toContain('完整可审计的最终实施方案');
    }

    // 5) R4 P2-1 & P2-2：preJudge spawn 期间仅调 effort 本回合即刻生效；judging 回炉 restartPlanning 清理旧 preJudge 并于第 2 轮重跑
    {
      const h = makeHarness();
      let releasePjSpawn: (() => void) | undefined;
      const listeners = new Map<string, TurnEnded>();
      const transcripts = new Map<string, string>();
      const cancels: string[] = [];
      let pjSpawnCount = 0;
      const raceHost: RaceSessionHost = {
        ...h.host,
        cancelTurn: (sid) => cancels.push(sid),
        spawn: async (spec) => {
          h.spawns.push(spec);
          if (spec.role === 'preJudge') {
            pjSpawnCount += 1;
            if (pjSpawnCount === 1) {
              await new Promise<void>((r) => {
                releasePjSpawn = r;
              });
            }
            return `pj-${pjSpawnCount}`;
          }
          return `${spec.role}-${h.spawns.length}`;
        },
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb);
          return () => listeners.delete(sessionId);
        },
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        prompt: async (sessionId, text, effort) => {
          h.prompts.push({ sessionId, effort });
          if (text.includes('请针对下面的任务，独立产出')) transcripts.set(sessionId, '## 方案\nOK');
          else if (text.includes('这是其余') && text.includes('反驳')) transcripts.set(sessionId, '## ⚔ 反驳\nOK');
          else transcripts.set(sessionId, RECOMMENDATION);
          listeners.get(sessionId)?.('end_turn');
        },
      };
      const g = makeGroup({
        id: 'race-pj-effort-and-restart',
        stage: 'judging',
        preJudgeMode: 'off',
        sessions: { racerA: 's-a', racerB: 's-b', judge: 's-j' },
        artifacts: { planA: 'PA', planB: 'PB', rebuttalA: 'RA', rebuttalB: 'RB' },
      });
      const orch = new RaceOrchestrator(raceHost, [g]);
      orch.setPreJudgeMode(g.id, { mode: 'suggest', preJudgeConfig: { engine: 'kimi', modelId: 'k2-pj', effort: 'low' } });
      await new Promise<void>((r) => setTimeout(r, 10));
      expect(releasePjSpawn).toBeDefined();

      // spawn 期间仅改 effort 为 high → 本回合发题直接拿到 high
      orch.updateRole(g.id, 'preJudge', { engine: 'kimi', modelId: 'k2-pj', effort: 'high' });
      releasePjSpawn!();
      await flush();

      expect(h.prompts.find((p) => p.sessionId === 'pj-1')?.effort).toBe('high');
      expect(g.preJudgeRecommendation?.strategy).toBe('adoptA');

      // 回炉重跑规划：必须清空旧 preJudge 会话与推荐，第 2 轮进入 judging 时重新执行 preJudge
      orch.restartPlanning(g.id);
      expect(cancels).toContain('pj-1');
      await flush();

      expect(g.stage).toBe('judging');
      expect(pjSpawnCount).toBe(2);
      expect(g.sessions.preJudge).toBe('pj-2');
      expect(g.preJudgeRecommendation?.strategy).toBe('adoptA');
    }
  });

  it('R5 P1-1/P1-2/P1-3/P2-1：spawn 期 restartPlanning 不双发 prompt、adoptStrategy 清理 preJudge 不死锁、回落改配/dropSession 优雅降级、preJudge spawn 走 single-flight', async () => {
    const validPlan = [
      '## 目标',
      '完整可审计的最终实施方案，明确列出所有受影响模块与并发状态机不变量，便于执行者与审计员逐条核验。',
      '## 实施步骤',
      '1. 修改 src/main/race/RaceOrchestrator.ts，在 ensureRole 后补齐代际、阶段与会话绑定守卫。',
      '2. 修改 src/main/race/raceJudgingSupport.ts，在初审配置漂移或会话被删时确保收敛 preJudgeSettled 回到人工 4 选 1。',
      '## 验收方式',
      '运行全量赛马编排与状态机单测，确认并发场景下零双发 prompt 且零死锁。',
    ].join('\n');

    // 1) R5 P1-1 路径 A：create() 选手 spawn 挂起期间调 restartPlanning → 每选手仅 spawn 1 次、prompt 1 次（绝不双发撞 AUTOMATED_PROMPT_BLOCKED）
    {
      const h = makeHarness();
      const releaseSpawns: Array<() => void> = [];
      const listeners = new Map<string, TurnEnded>();
      const transcripts = new Map<string, string>();
      const busySessions = new Set<string>();
      const promptCounts = new Map<string, number>();
      let seq = 0;
      const raceHost: RaceSessionHost = {
        ...h.host,
        spawn: async (spec) => {
          h.spawns.push(spec);
          seq += 1;
          const sid = `sp-${spec.role}-${seq}`;
          if (spec.role === 'racerA' || spec.role === 'racerB') {
            await new Promise<void>((r) => releaseSpawns.push(r));
          }
          return sid;
        },
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb);
          return () => listeners.delete(sessionId);
        },
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        prompt: async (sessionId, text) => {
          if (busySessions.has(sessionId)) {
            throw new Error(AUTOMATED_PROMPT_BLOCKED);
          }
          busySessions.add(sessionId);
          promptCounts.set(sessionId, (promptCounts.get(sessionId) ?? 0) + 1);
          h.prompts.push({ sessionId });
          await new Promise<void>((r) => setTimeout(r, 5));
          if (text.includes('请针对下面的任务，独立产出')) transcripts.set(sessionId, '## 方案\nOK');
          else if (text.includes('这是其余') && text.includes('反驳')) transcripts.set(sessionId, '## ⚔ 反驳\nOK');
          else transcripts.set(sessionId, validPlan);
          busySessions.delete(sessionId);
          listeners.get(sessionId)?.('end_turn');
        },
      };
      const orch = new RaceOrchestrator(raceHost, []);
      const g = orch.create({ prompt: 'spawn期重跑规划', cwd: '/tmp/repo', roles: ROLES, preJudgeMode: 'off' });
      await new Promise<void>((r) => setTimeout(r, 10));
      expect(releaseSpawns).toHaveLength(2);

      // spawn 仍挂起时触发 restartPlanning（gen 0 -> 1），两者共享 inflightSpawns
      orch.restartPlanning(g.id);
      for (const release of releaseSpawns.splice(0)) release();
      await new Promise<void>((r) => setTimeout(r, 40));
      await flush();

      expect(h.spawns.filter((s) => s.role === 'racerA')).toHaveLength(1);
      expect(h.spawns.filter((s) => s.role === 'racerB')).toHaveLength(1);
      // planning 1 次 + rebuttal 1 次 = 每选手共 2 次 prompt（若双发则为 3+ 次且撞 AUTOMATED_PROMPT_BLOCKED）
      expect(promptCounts.get(g.sessions.racerA!)).toBe(2);
      expect(promptCounts.get(g.sessions.racerB!)).toBe(2);
      expect(g.stage).toBe('judging');
      expect(g.interrupted).toBeFalsy();
      expect(g.error).toBeUndefined();
    }

    // 2) R5 P1-2：preJudge spawn 挂起期间 adoptStrategy → revokeAdopt，及 adoptStrategy → rerunJudge：不漏 preparingRoles，不写入过期 sessions.preJudge，且 revokeAdopt 后可 4 选 1
    {
      const h = makeHarness();
      let releasePjSpawn: (() => void) | undefined;
      const listeners = new Map<string, TurnEnded>();
      const transcripts = new Map<string, string>();
      const raceHost: RaceSessionHost = {
        ...h.host,
        spawn: async (spec) => {
          h.spawns.push(spec);
          if (spec.role === 'preJudge') {
            await new Promise<void>((r) => {
              releasePjSpawn = r;
            });
            return 'pj-stale-1';
          }
          return `j-${h.spawns.length}`;
        },
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb);
          return () => listeners.delete(sessionId);
        },
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        prompt: async (sessionId) => {
          h.prompts.push({ sessionId });
          transcripts.set(sessionId, validPlan);
          listeners.get(sessionId)?.('end_turn');
        },
      };
      const g = makeGroup({
        id: 'race-adopt-during-pj-spawn',
        stage: 'judging',
        preJudgeMode: 'off',
        sessions: { racerA: 's-a', racerB: 's-b', judge: 's-j-existing' },
        artifacts: { planA: 'PA', planB: 'PB', rebuttalA: 'RA', rebuttalB: 'RB' },
      });
      // 使 judge 在 adoptStrategy 后保持等待以便测试 revokeAdopt
      let releaseJudgeTurn: (() => void) | undefined;
      raceHost.prompt = async (sessionId) => {
        h.prompts.push({ sessionId });
        if (sessionId === 's-j-existing') {
          await new Promise<void>((r) => {
            releaseJudgeTurn = r;
          });
        }
        transcripts.set(sessionId, validPlan);
        listeners.get(sessionId)?.('end_turn');
      };
      const orch = new RaceOrchestrator(raceHost, [g]);
      orch.setPreJudgeMode(g.id, { mode: 'suggest', preJudgeConfig: { engine: 'kimi', modelId: 'k2-pj' } });
      await new Promise<void>((r) => setTimeout(r, 10));
      expect(g.preparingRoles).toContain('preJudge');
      expect(releasePjSpawn).toBeDefined();

      // 初审仍在 spawn 时用户直接选定策略，随后又反悔 revokeAdopt
      orch.adoptStrategy(g.id, 'adoptA');
      expect(g.preparingRoles).toBeUndefined();
      orch.revokeAdopt(g.id);
      releasePjSpawn!();
      releaseJudgeTurn?.();
      await flush();

      expect(g.preparingRoles).toBeUndefined();
      expect(g.sessions.preJudge).toBeUndefined();
      expect(g.preJudgeSettled).toBe(true);
      const vm = computeRaceViewStaticMeta(g);
      expect(vm.preJudgeReviewing).toBe(false);
      expect(vm.awaitingDecision).toBe(true);

      // adoptStrategy → rerunJudge 场景同样不能残留 preparingRoles 或写入过期 preJudge 会话
      let releasePjSpawn2: (() => void) | undefined;
      raceHost.spawn = async (spec) => {
        h.spawns.push(spec);
        if (spec.role === 'preJudge') {
          await new Promise<void>((r) => {
            releasePjSpawn2 = r;
          });
          return 'pj-stale-2';
        }
        return `j-rerun-${h.spawns.length}`;
      };
      raceHost.prompt = async (sessionId) => {
        h.prompts.push({ sessionId });
        transcripts.set(sessionId, validPlan);
        listeners.get(sessionId)?.('end_turn');
      };
      orch.setPreJudgeMode(g.id, { mode: 'suggest', preJudgeConfig: { engine: 'codex', modelId: 'gpt-pj-2' } });
      await new Promise<void>((r) => setTimeout(r, 10));
      expect(releasePjSpawn2).toBeDefined();
      orch.adoptStrategy(g.id, 'adoptB');
      orch.rerunJudge(g.id);
      releasePjSpawn2!();
      await flush();

      expect(g.preparingRoles).toBeUndefined();
      expect(g.sessions.preJudge).toBeUndefined();
      expect(g.finalPlan).toContain('完整可审计的最终实施方案');
    }

    // 3) R5 P1-3a：无独立 roles.preJudge 回落 judge 时，preJudge spawn 挂起期间改配 judge → 不死锁在 preJudgeReviewing，按新 judge 完成初审
    {
      const h = makeHarness();
      let releaseOldSpawn: (() => void) | undefined;
      const listeners = new Map<string, TurnEnded>();
      const transcripts = new Map<string, string>();
      let seq = 0;
      const raceHost: RaceSessionHost = {
        ...h.host,
        spawn: async (spec) => {
          h.spawns.push(spec);
          seq += 1;
          const sid = `pj-fb-${spec.modelId}-${seq}`;
          if (spec.role === 'preJudge' && spec.modelId === ROLES.judge.modelId) {
            await new Promise<void>((r) => {
              releaseOldSpawn = r;
            });
          }
          return sid;
        },
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb);
          return () => listeners.delete(sessionId);
        },
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        prompt: async (sessionId) => {
          h.prompts.push({ sessionId });
          transcripts.set(sessionId, RECOMMENDATION);
          listeners.get(sessionId)?.('end_turn');
        },
      };
      const { preJudge: _omitted, ...rolesNoPreJudge } = ROLES;
      const g = makeGroup({
        id: 'race-fallback-judge-drift',
        stage: 'judging',
        preJudgeMode: 'off',
        roles: rolesNoPreJudge,
        sessions: { racerA: 's-a', racerB: 's-b' },
        artifacts: { planA: 'PA', planB: 'PB', rebuttalA: 'RA', rebuttalB: 'RB' },
      });
      const orch = new RaceOrchestrator(raceHost, [g]);
      orch.setPreJudgeMode(g.id, { mode: 'suggest' });
      await new Promise<void>((r) => setTimeout(r, 10));
      expect(releaseOldSpawn).toBeDefined();

      // 建会话期间仅改配 judge 模型（不递增 generation）
      orch.updateRole(g.id, 'judge', { engine: 'kimi', modelId: 'k3-judge-new', effort: 'high' });
      releaseOldSpawn!();
      await flush();

      const vm = computeRaceViewStaticMeta(g);
      expect(vm.preJudgeReviewing).toBe(false);
      expect(vm.awaitingDecision).toBe(true);
      expect(g.sessions.preJudge).toContain('k3-judge-new');
      expect(g.preJudgeRecommendation?.strategy).toBe('adoptA');
    }

    // 4) R5 P1-3b：preJudge 回合进行中被外部 dropSession 删除 → 必须优雅降级（preJudgeSettled: true），不永久锁死 preJudgeReviewing
    {
      const h = makeHarness();
      const emitted: Array<{ type: string }> = [];
      const raceHost: RaceSessionHost = {
        ...h.host,
        emit: (_id, ev) => emitted.push(ev as { type: string }),
        prompt: async (sessionId) => {
          h.prompts.push({ sessionId });
          // 保持挂起，等待外部 dropSession 删除该会话
        },
      };
      const g = makeGroup({
        id: 'race-drop-prejudge-midturn',
        stage: 'judging',
        preJudgeMode: 'off',
        sessions: { racerA: 's-a', racerB: 's-b' },
        artifacts: { planA: 'PA', planB: 'PB', rebuttalA: 'RA', rebuttalB: 'RB' },
      });
      const orch = new RaceOrchestrator(raceHost, [g]);
      orch.setPreJudgeMode(g.id, { mode: 'suggest', preJudgeConfig: { engine: 'kimi', modelId: 'k2-drop' } });
      await new Promise<void>((r) => setTimeout(r, 10));
      const activeSid = g.sessions.preJudge;
      expect(activeSid).toBeTruthy();

      orch.dropSession(activeSid!);
      await flush();

      expect(g.sessions.preJudge).toBeUndefined();
      expect(g.preJudgeSettled).toBe(true);
      const vm = computeRaceViewStaticMeta(g);
      expect(vm.preJudgeReviewing).toBe(false);
      expect(vm.awaitingDecision).toBe(true);
      expect(emitted.some((e) => e.type === 'race.preJudgeUnavailable')).toBe(true);
    }

    // 5) R5 P2-1：preJudge spawn 挂起期间 off → 同配置 suggest 走 single-flight（仅 spawn 1 次、prompt 1 次）
    {
      const h = makeHarness();
      let releaseSpawn: (() => void) | undefined;
      const listeners = new Map<string, TurnEnded>();
      const transcripts = new Map<string, string>();
      const raceHost: RaceSessionHost = {
        ...h.host,
        spawn: async (spec) => {
          h.spawns.push(spec);
          if (spec.role === 'preJudge') {
            await new Promise<void>((r) => {
              releaseSpawn = r;
            });
          }
          return `pj-sf-${h.spawns.length}`;
        },
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb);
          return () => listeners.delete(sessionId);
        },
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        prompt: async (sessionId) => {
          h.prompts.push({ sessionId });
          transcripts.set(sessionId, RECOMMENDATION);
          listeners.get(sessionId)?.('end_turn');
        },
      };
      const g = makeGroup({
        id: 'race-pj-single-flight',
        stage: 'judging',
        preJudgeMode: 'off',
        sessions: { racerA: 's-a', racerB: 's-b' },
        artifacts: { planA: 'PA', planB: 'PB', rebuttalA: 'RA', rebuttalB: 'RB' },
      });
      const orch = new RaceOrchestrator(raceHost, [g]);
      const cfg = { engine: 'kimi' as const, modelId: 'k2-sf', effort: 'high' };
      orch.setPreJudgeMode(g.id, { mode: 'suggest', preJudgeConfig: cfg });
      await new Promise<void>((r) => setTimeout(r, 10));
      expect(releaseSpawn).toBeDefined();

      orch.setPreJudgeMode(g.id, { mode: 'off' });
      orch.setPreJudgeMode(g.id, { mode: 'suggest', preJudgeConfig: cfg });
      releaseSpawn!();
      await flush();

      expect(h.spawns.filter((s) => s.role === 'preJudge')).toHaveLength(1);
      expect(h.prompts.filter((p) => p.sessionId === g.sessions.preJudge)).toHaveLength(1);
      expect(g.preJudgeRecommendation?.strategy).toBe('adoptA');
    }
  });

  it('R6 P1-3 / P2-2：!adopt 同批切 suggest + 改 judge 不抹掉 preJudge 准备锁（后续调 effort/切 auto 不双发），且连发 reviseJudge 换代不撞 AUTOMATED_PROMPT_BLOCKED', async () => {
    const validPlan = [
      '## 目标',
      '完整可审计的最终实施方案，确保所有并发修订与批量保存链路均满足代际隔离与单次发题不变量。',
      '## 具体修改',
      '1. 修改 src/shared/raceReducerSupport.ts，在 !adopt 态修改 judge 时保留 preJudge 准备态锁。',
      '2. 修改 src/main/race/RaceOrchestrator.ts，连发 reviseJudge 时先中止在途 judge 并递增 generation。',
      '## 验证方式',
      '运行全量赛马定向单测并确认零双发 prompt 与零误报降级。',
    ].join('\n');

    // 1) R6 P1-3：judging 未采纳态，同批 setPreJudgeMode('suggest') + updateRole('judge') 后再改 preJudge effort 或切 auto，不抹空 preparingRoles、不双发 prompt、不误报降级
    {
      const h = makeHarness();
      let releasePjSpawn: (() => void) | undefined;
      const listeners = new Map<string, TurnEnded>();
      const transcripts = new Map<string, string>();
      const busySessions = new Set<string>();
      const emitted: Array<{ type: string }> = [];
      const raceHost: RaceSessionHost = {
        ...h.host,
        emit: (_id, ev) => emitted.push(ev as { type: string }),
        spawn: async (spec) => {
          h.spawns.push(spec);
          if (spec.role === 'preJudge') {
            await new Promise<void>((r) => {
              releasePjSpawn = r;
            });
            return 'pj-lock-1';
          }
          return `j-lock-${h.spawns.length}`;
        },
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb);
          return () => listeners.delete(sessionId);
        },
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        prompt: async (sessionId, text, effort) => {
          if (busySessions.has(sessionId)) throw new Error(AUTOMATED_PROMPT_BLOCKED);
          busySessions.add(sessionId);
          h.prompts.push({ sessionId, effort });
          await new Promise<void>((r) => setTimeout(r, 5));
          transcripts.set(sessionId, sessionId === 'pj-lock-1' ? RECOMMENDATION : validPlan);
          busySessions.delete(sessionId);
          listeners.get(sessionId)?.('end_turn');
        },
      };
      const g = makeGroup({
        id: 'race-r6-p1-3',
        stage: 'judging',
        preJudgeMode: 'off',
        sessions: { racerA: 's-a', racerB: 's-b', judge: 's-j-old' },
        artifacts: { planA: 'PA', planB: 'PB', rebuttalA: 'RA', rebuttalB: 'RB' },
      });
      const orch = new RaceOrchestrator(raceHost, [g]);

      // 模拟 RoleTuneDialog 批量保存：先切 suggest，紧接换 judge 模型
      orch.setPreJudgeMode(g.id, { mode: 'suggest', preJudgeConfig: { engine: 'kimi', modelId: 'k2-pj', effort: 'low' } });
      expect(g.preparingRoles).toContain('preJudge');
      orch.updateRole(g.id, 'judge', { engine: 'codex', modelId: 'gpt-j-new', effort: 'high' });
      // 关键断言：!adopt 态换 judge 不得清除在途 preJudge 的 preparingRoles 锁
      expect(g.preparingRoles).toContain('preJudge');

      // 紧接着在 spawn 期间仅改 preJudge effort 并切换 auto → 不得拉起第 2 个 runRacePreJudge
      orch.updateRole(g.id, 'preJudge', { engine: 'kimi', modelId: 'k2-pj', effort: 'high' });
      orch.setPreJudgeMode(g.id, { mode: 'auto' });
      expect(g.preparingRoles).toContain('preJudge');

      releasePjSpawn!();
      await new Promise<void>((r) => setTimeout(r, 40));
      await flush();

      expect(emitted.some((e) => e.type === 'race.preJudgeUnavailable')).toBe(false);
      expect(h.prompts.filter((p) => p.sessionId === 'pj-lock-1')).toHaveLength(1);
      expect(h.prompts.find((p) => p.sessionId === 'pj-lock-1')?.effort).toBe('high');
      expect(g.preJudgeRecommendation?.strategy).toBe('adoptA');
      expect(g.adopt?.strategy).toBe('adoptA');
      expect(g.interrupted).toBeFalsy();
      expect(g.error).toBeUndefined();
    }

    // 2) R6 P2-2：reviseJudge 在建会话期间连续触发两次 → 仅发 1 次最新批注 prompt，绝不双发撞 AUTOMATED_PROMPT_BLOCKED
    {
      const h = makeHarness();
      let releaseJudgeSpawn: (() => void) | undefined;
      const listeners = new Map<string, TurnEnded>();
      const transcripts = new Map<string, string>();
      const busySessions = new Set<string>();
      const promptTexts: string[] = [];
      const raceHost: RaceSessionHost = {
        ...h.host,
        spawn: async (spec) => {
          h.spawns.push(spec);
          if (spec.role === 'judge') {
            await new Promise<void>((r) => {
              releaseJudgeSpawn = r;
            });
          }
          return `j-rev-${h.spawns.length}`;
        },
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb);
          return () => listeners.delete(sessionId);
        },
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        prompt: async (sessionId, text) => {
          if (busySessions.has(sessionId)) throw new Error(AUTOMATED_PROMPT_BLOCKED);
          busySessions.add(sessionId);
          promptTexts.push(text);
          h.prompts.push({ sessionId });
          await new Promise<void>((r) => setTimeout(r, 5));
          transcripts.set(sessionId, `${validPlan}\n## 修订记录\n已采纳最新批注`);
          busySessions.delete(sessionId);
          listeners.get(sessionId)?.('end_turn');
        },
      };
      const g = makeGroup({
        id: 'race-r6-p2-2',
        stage: 'judging',
        preJudgeMode: 'off',
        adopt: { strategy: 'adoptA' },
        finalPlan: validPlan,
        finalPlanVersion: 1,
        sessions: { racerA: 's-a', racerB: 's-b' },
      });
      const orch = new RaceOrchestrator(raceHost, [g]);

      orch.reviseJudge(g.id, '第一次批注');
      await new Promise<void>((r) => setTimeout(r, 10));
      expect(releaseJudgeSpawn).toBeDefined();

      // 建会话尚未完成时再次提交新批注
      orch.reviseJudge(g.id, '第二次最新批注');
      releaseJudgeSpawn!();
      await new Promise<void>((r) => setTimeout(r, 40));
      await flush();

      expect(h.spawns.filter((s) => s.role === 'judge')).toHaveLength(1);
      expect(promptTexts).toHaveLength(1);
      expect(promptTexts[0]).toContain('第二次最新批注');
      expect(g.finalPlanVersion).toBe(2);
      expect(g.interrupted).toBeFalsy();
      expect(g.error).toBeUndefined();
    }
  });

  it('R7 P1-1 / P2-1 / P2-2：已有 sessions.judge 在跑期连发 reviseJudge 退役忙会话且 revisionPending 收敛；adoptStrategy/revokeAdopt 退役忙会话；runFuse/runRevise 中途 dropSession 不僵尸', async () => {
    const validPlan = [
      '## 目标',
      '完整可审计的最终实施方案，明确列出全部受影响模块与状态机不变量，便于执行者实施与审计员核验。',
      '## 具体修改',
      '1. 修改 src/main/race/RaceOrchestrator.ts，在连发 reviseJudge 与 revokeAdopt/adoptStrategy 时对在飞旧会话执行 retire-session。',
      '2. 修改 src/shared/race.ts 与 src/shared/raceReducer.ts，引入 revisionPending 彻底消除批注计数漂移。',
      '## 验收方式',
      '运行全量赛马定向单测并确认所有并发断言稳定通过。',
    ].join('\n');

    // 1) R7 P1-1：已有 sessions.judge 在飞期间连发 reviseJudge → 退役忙旧会话不撞 AUTOMATED_PROMPT_BLOCKED；完成后调 judge effort 与 resume() 不重复重跑修订
    {
      const h = makeHarness();
      const listeners = new Map<string, TurnEnded>();
      const transcripts = new Map<string, string>();
      const busySessions = new Set<string>();
      const promptCalls: Array<{ sessionId: string; text: string }> = [];
      let seq = 0;
      const raceHost: RaceSessionHost = {
        ...h.host,
        isSessionBusy: (sid) => busySessions.has(sid),
        spawn: async (spec) => {
          h.spawns.push(spec);
          seq += 1;
          return `j-fresh-${seq}`;
        },
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb);
          return () => listeners.delete(sessionId);
        },
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        prompt: async (sessionId, text) => {
          if (busySessions.has(sessionId)) throw new Error(AUTOMATED_PROMPT_BLOCKED);
          busySessions.add(sessionId);
          promptCalls.push({ sessionId, text });
          if (sessionId === 's-j-existing') {
            // 模拟异步 cancel 尚未结束前旧会话仍保持 running
            return;
          }
          transcripts.set(sessionId, `${validPlan}\n## 修订 v2\n${text.includes('第二次批注') ? '已落第二次批注' : '其他'}`);
          busySessions.delete(sessionId);
          listeners.get(sessionId)?.('end_turn');
        },
        cancelTurn: () => undefined,
      };
      const g = makeGroup({
        id: 'race-r7-revise-busy',
        stage: 'judging',
        preJudgeMode: 'off',
        adopt: { strategy: 'adoptA' },
        finalPlan: validPlan,
        finalPlanVersion: 1,
        sessions: { racerA: 's-a', racerB: 's-b', judge: 's-j-existing' },
      });
      const orch = new RaceOrchestrator(raceHost, [g]);

      // 第 1 次批注在已有 s-j-existing 上运行并保持 busy
      orch.reviseJudge(g.id, '第一次批注');
      await flush();
      expect(busySessions.has('s-j-existing')).toBe(true);

      // 修订未完时连发第 2 次批注：必须 retire 忙的 s-j-existing 并用新会话完成修订
      orch.reviseJudge(g.id, '第二次批注');
      await flush();

      expect(g.sessions.judge).toBe('j-fresh-1');
      expect(g.annotations).toHaveLength(2);
      expect(g.finalPlanVersion).toBe(2);
      expect(g.revisionPending).toBe(false);
      expect(g.interrupted).toBeFalsy();
      expect(g.error).toBeUndefined();
      expect(promptCalls.filter((p) => p.sessionId === 'j-fresh-1')).toHaveLength(1);

      // 收敛后即便 annotations.length(2) >= finalPlanVersion(2)，调 judge effort 或 resume() 绝不误重跑修订
      const countBefore = promptCalls.length;
      orch.updateRole(g.id, 'judge', { ...ROLES.judge, effort: 'low' });
      orch.resume(g.id);
      await flush();
      expect(promptCalls).toHaveLength(countBefore);
      expect(g.finalPlanVersion).toBe(2);
    }

    // 2) R7 P2-1：preJudge 在跑时 adoptStrategy → revokeAdopt → setPreJudgeMode('auto') 不卡死 preJudgeReviewing；judge 在跑时 revokeAdopt → 立即 adoptStrategy 不撞 AUTOMATED_PROMPT_BLOCKED
    {
      const h = makeHarness();
      const listeners = new Map<string, TurnEnded>();
      const transcripts = new Map<string, string>();
      const busySessions = new Set<string>();
      let seq = 0;
      const raceHost: RaceSessionHost = {
        ...h.host,
        isSessionBusy: (sid) => busySessions.has(sid),
        spawn: async (spec) => {
          h.spawns.push(spec);
          seq += 1;
          return `p21-${spec.role}-${seq}`;
        },
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb);
          return () => listeners.delete(sessionId);
        },
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        prompt: async (sessionId, text) => {
          if (busySessions.has(sessionId)) throw new Error(AUTOMATED_PROMPT_BLOCKED);
          busySessions.add(sessionId);
          // 首个 preJudge 与首个 judge 模拟异步取消延迟（保持 busy）
          if (sessionId === 'p21-preJudge-1' || sessionId === 'p21-judge-2') return;
          if (sessionId.startsWith('p21-preJudge-')) {
            transcripts.set(sessionId, RECOMMENDATION);
          } else if (text.includes('VERDICT')) {
            transcripts.set(sessionId, 'VERDICT: PASS\nOK');
          } else if (text.includes('请严格按照下面这份')) {
            transcripts.set(sessionId, '已按方案完成实施');
          } else {
            transcripts.set(sessionId, validPlan);
          }
          busySessions.delete(sessionId);
          listeners.get(sessionId)?.('end_turn');
        },
        changesDigest: async () => 'M a.ts (+2/-1)',
        cancelTurn: () => undefined,
      };
      const g = makeGroup({
        id: 'race-r7-p2-1',
        stage: 'judging',
        preJudgeMode: 'off',
        sessions: { racerA: 's-a', racerB: 's-b' },
        artifacts: { planA: 'PA', planB: 'PB', rebuttalA: 'RA', rebuttalB: 'RB' },
      });
      const orch = new RaceOrchestrator(raceHost, [g]);

      orch.setPreJudgeMode(g.id, { mode: 'suggest', preJudgeConfig: { engine: 'kimi', modelId: 'k2-pj' } });
      await flush();
      expect(g.sessions.preJudge).toBe('p21-preJudge-1');
      expect(busySessions.has('p21-preJudge-1')).toBe(true);

      // preJudge 在飞时手动 adopt → 忙的 preJudge 已 retire-session；judge(p21-judge-2) 进入在飞
      orch.adoptStrategy(g.id, 'adoptA');
      await flush();
      expect(g.sessions.preJudge).toBeUndefined();
      expect(g.sessions.judge).toBe('p21-judge-2');
      expect(busySessions.has('p21-judge-2')).toBe(true);

      // judge 在飞时立即 revokeAdopt → 忙的 judge 也被 retire-session
      orch.revokeAdopt(g.id);
      expect(g.sessions.judge).toBeUndefined();

      // 旧 preJudge 尚未取消收束时立即切 auto → 不因旧会话 busy 而死锁 preJudgeReviewing，重建新 preJudge 并完成自动采纳+出方案+交付
      orch.setPreJudgeMode(g.id, { mode: 'auto' });
      await flush();

      expect(g.stage).toBe('done');
      expect(g.delivered).toBe(true);
      expect(g.interrupted).toBeFalsy();
      expect(g.error).toBeUndefined();
    }

    // 3) R7 P2-2：runFuse 进行中被外部 dropSession 删除 judge 会话 → 不僵尸停摆，收敛为 interrupted + error，resume() 重建交付
    {
      const h = makeHarness();
      const listeners = new Map<string, TurnEnded>();
      const transcripts = new Map<string, string>();
      let firstFuse = true;
      let seq = 0;
      const raceHost: RaceSessionHost = {
        ...h.host,
        spawn: async (spec) => {
          seq += 1;
          return `j-drop-${spec.role}-${seq}`;
        },
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb);
          return () => listeners.delete(sessionId);
        },
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        prompt: async (sessionId) => {
          if (firstFuse) {
            firstFuse = false;
            return; // 挂起等待 dropSession
          }
          transcripts.set(sessionId, validPlan);
          listeners.get(sessionId)?.('end_turn');
        },
      };
      const g = makeGroup({
        id: 'race-r7-drop-fuse',
        stage: 'judging',
        preJudgeMode: 'off',
        sessions: { racerA: 's-a', racerB: 's-b', judge: 'j-drop-init' },
        artifacts: { planA: 'PA', planB: 'PB', rebuttalA: 'RA', rebuttalB: 'RB' },
      });
      const orch = new RaceOrchestrator(raceHost, [g]);
      orch.adoptStrategy(g.id, 'adoptA');
      await flush();

      orch.dropSession('j-drop-init');
      await flush();
      expect(g.sessions.judge).toBeUndefined();
      expect(g.interrupted).toBe(true);
      expect(g.error).toBeTruthy();

      orch.resume(g.id);
      await flush();
      expect(g.finalPlan).toContain('完整可审计的最终实施方案');
      expect(g.interrupted).toBe(false);
    }
  });

  it('R8 P1-1 / P1-2 / P1-3：finalize 叫停在飞修订且换代不反杀 building；修订期间 awaitingFinalize=false；stopRole(preJudge) 异步退场窗口切 auto 不死锁 preJudgeReviewing', async () => {
    const validPlan = [
      '## 目标',
      '完整可审计的最终实施方案，涵盖跨阶段定稿保护、视图模型一致性与初审停止后模式切换恢复。',
      '## 修改步骤',
      '1. 修改 src/main/race/RaceOrchestrator.ts，finalize 先叫停在飞裁判并递增 generation 再进入 building。',
      '2. 修改 src/main/race/raceReopenSupport.ts，按 preJudgeLoopActive 区分在途协程与异步退场旧会话。',
      '## 验证方式',
      '运行全部赛马回归单测确认零反杀与零死锁。',
    ].join('\n');

    // 1) R8 P1-1 & P1-2：reviseJudge 在飞时 awaitingFinalize=false；用户直接 finalize 后旧修订失败绝不反杀 building
    {
      const h = makeHarness();
      let rejectOldRevise: ((err: Error) => void) | undefined;
      let releaseBuilder: (() => void) | undefined;
      const listeners = new Map<string, TurnEnded>();
      const transcripts = new Map<string, string>();
      const cancels: string[] = [];
      let seq = 0;
      const raceHost: RaceSessionHost = {
        ...h.host,
        cancelTurn: (sid) => cancels.push(sid),
        spawn: async (spec) => {
          seq += 1;
          return `fin-${spec.role}-${seq}`;
        },
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb);
          return () => listeners.delete(sessionId);
        },
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        changesDigest: async () => 'M a.ts (+3/-1)',
        prompt: async (sessionId, text) => {
          if (sessionId === 's-j-rev') {
            return await new Promise<void>((_res, rej) => {
              rejectOldRevise = rej;
            });
          }
          if (text.includes('请严格按照下面这份')) {
            await new Promise<void>((r) => {
              releaseBuilder = r;
            });
            transcripts.set(sessionId, '已按方案完成实施。');
          } else {
            transcripts.set(sessionId, 'VERDICT: PASS\nOK');
          }
          listeners.get(sessionId)?.('end_turn');
        },
      };
      const g = makeGroup({
        id: 'race-r8-finalize-during-revise',
        stage: 'judging',
        preJudgeMode: 'off',
        adopt: { strategy: 'adoptA' },
        finalPlan: validPlan,
        finalPlanVersion: 1,
        sessions: { racerA: 's-a', racerB: 's-b', judge: 's-j-rev' },
      });
      const orch = new RaceOrchestrator(raceHost, [g]);
      orch.reviseJudge(g.id, '补充并发边界');
      await new Promise<void>((r) => setTimeout(r, 10));
      expect(rejectOldRevise).toBeDefined();
      // R8 P1-2：修订进行中 awaitingFinalize 必须为 false
      expect(computeRaceViewStaticMeta(g).awaitingFinalize).toBe(false);

      // 修订尚未收尾即定稿进 building
      orch.finalize(g.id);
      await new Promise<void>((r) => setTimeout(r, 10));
      expect(cancels).toContain('s-j-rev');
      expect(g.stage).toBe('building');
      expect(releaseBuilder).toBeDefined();

      // 旧修订抛出非 superseded 错误：因已换代且离开 judging，绝不得打断 building
      rejectOldRevise!(new Error('old_judge_network_drop'));
      await new Promise<void>((r) => setTimeout(r, 15));
      expect(g.stage).toBe('building');
      expect(g.interrupted).toBeFalsy();
      expect(g.error).toBeUndefined();

      releaseBuilder!();
      await flush();
      expect(g.stage).toBe('done');
      expect(g.delivered).toBe(true);
    }

    // 2) R8 P1-3：stopRole('preJudge') 降级后底层旧会话仍异步 busy 时，切 suggest → auto 退役旧忙会话并重跑初审，绝不死锁 preJudgeReviewing
    {
      const h = makeHarness();
      const listeners = new Map<string, TurnEnded>();
      const transcripts = new Map<string, string>();
      const busySessions = new Set<string>();
      let seq = 0;
      const raceHost: RaceSessionHost = {
        ...h.host,
        isSessionBusy: (sid) => busySessions.has(sid),
        spawn: async (spec) => {
          seq += 1;
          return `p13-${spec.role}-${seq}`;
        },
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb);
          return () => listeners.delete(sessionId);
        },
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        changesDigest: async () => 'M a.ts (+2/-0)',
        cancelTurn: (sid) => {
          // 模拟底层 CLI 异步取消：先发 cancelled 让上层降级退出，但 isSessionBusy 在短窗内仍为 true
          listeners.get(sid)?.('cancelled', undefined, false, undefined);
        },
        prompt: async (sessionId, text) => {
          if (busySessions.has(sessionId)) throw new Error(AUTOMATED_PROMPT_BLOCKED);
          busySessions.add(sessionId);
          if (sessionId === 'p13-preJudge-1') return; // 等待手动 stopRole
          if (sessionId.startsWith('p13-preJudge-')) transcripts.set(sessionId, RECOMMENDATION);
          else if (text.includes('VERDICT')) transcripts.set(sessionId, 'VERDICT: PASS\nOK');
          else if (text.includes('请严格按照下面这份')) transcripts.set(sessionId, '已实施');
          else transcripts.set(sessionId, validPlan);
          busySessions.delete(sessionId);
          listeners.get(sessionId)?.('end_turn');
        },
      };
      const g = makeGroup({
        id: 'race-r8-prejudge-stop-then-auto',
        stage: 'judging',
        preJudgeMode: 'off',
        sessions: { racerA: 's-a', racerB: 's-b' },
        artifacts: { planA: 'PA', planB: 'PB', rebuttalA: 'RA', rebuttalB: 'RB' },
      });
      const orch = new RaceOrchestrator(raceHost, [g]);
      orch.setPreJudgeMode(g.id, { mode: 'suggest', preJudgeConfig: { engine: 'kimi', modelId: 'k2-pj' } });
      await flush();
      expect(g.sessions.preJudge).toBe('p13-preJudge-1');

      // 手动停止 preJudge：降级 preJudgeSettled=true，但旧会话 p13-preJudge-1 仍 busy（模拟异步取消延迟）
      expect(orch.stopRole(g.id, 'preJudge')).toBe(true);
      await flush();
      expect(g.preJudgeSettled).toBe(true);
      expect(busySessions.has('p13-preJudge-1')).toBe(true);

      // 此时切到 auto（不换模型）→ 必须退役残余忙会话并拉起新初审跑通交付，绝不死锁 preJudgeReviewing
      orch.setPreJudgeMode(g.id, { mode: 'auto' });
      await flush();

      expect(g.stage).toBe('done');
      expect(g.delivered).toBe(true);
      expect(g.interrupted).toBeFalsy();
      expect(g.error).toBeUndefined();
    }
  });

  it('R9 P1-2 / P1-3：对非活跃异步退场角色（finalize 后旧 judge / 降级后旧 preJudge）调 stopRole 不污染健康阶段；慢 spawn 的旧 resume 被 finalize 跨代后，新阶段失败可正常 resume', async () => {
    const validPlan = [
      '## 目标',
      '完整可审计的最终实施方案，涵盖 R9 P1-2 晚到 stopRole 隔离与 P1-3 跨代恢复锁释放。',
      '## 修改步骤',
      '1. 修改 src/main/race/RaceOrchestrator.ts，stopRole 仅对当前阶段活跃角色执行无 attempt 兜底落中断或初审回退。',
      '2. 修改 src/shared/raceReducer.ts，推进 generation 时清空旧代 resuming 锁并校验 resumingGeneration。',
      '## 验证方式',
      '1. 运行 RaceOrchestrator.preJudge.test.ts 校验全链路无死锁与误中断。',
    ].join('\n');

    // 1) R9 P1-2 路径 A + P1-3：judging 下 resume 挂在慢 spawn('judge') → finalize 切入 building 并令旧 judge 仍在异步取消 →
    //    此时晚到 stopRole('judge') 不得给 building 落 interrupted 或清 preparingRoles，且 vm.roleViews.judge.canStop=false；
    //    随后 building 失败，再次 resume 必须真起跑 runBuilding 完成交付，绝不被旧代 resuming 锁吞掉 interrupted。
    {
      const h = makeHarness();
      const listeners = new Map<string, TurnEnded>();
      const transcripts = new Map<string, string>();
      const busySessions = new Set<string>();
      let releaseSlowJudgeSpawn: (() => void) | undefined;
      let releaseBuilderSpawn: (() => void) | undefined;
      let builderSpawnCount = 0;
      let builderPromptCount = 0;
      let seq = 0;
      const raceHost: RaceSessionHost = {
        ...h.host,
        isSessionAlive: (sid) => sid === 's-judge-old' || sid.startsWith('r9-'),
        isSessionBusy: (sid) => busySessions.has(sid),
        spawn: async (spec) => {
          seq += 1;
          const sid = `r9-${spec.role}-${seq}`;
          if (spec.role === 'judge') {
            await new Promise<void>((r) => {
              releaseSlowJudgeSpawn = r;
            });
          }
          if (spec.role === 'builder') {
            builderSpawnCount += 1;
            if (builderSpawnCount === 1) {
              await new Promise<void>((r) => {
                releaseBuilderSpawn = r;
              });
            }
          }
          return sid;
        },
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb);
          return () => listeners.delete(sessionId);
        },
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        changesDigest: async () => 'M src/a.ts (+3/-1)',
        cancelTurn: () => undefined,
        prompt: async (sessionId, text) => {
          if (sessionId.startsWith('r9-builder-')) {
            builderPromptCount += 1;
            if (builderPromptCount === 1) {
              // 第一次 building 非瞬时失败（额度耗尽不进退避重试），立即落 interrupted=true
              listeners.get(sessionId)?.('error', undefined, true);
              return;
            }
            transcripts.set(sessionId, '已完成全部改动');
            listeners.get(sessionId)?.('end_turn');
            return;
          }
          if (text.includes('VERDICT')) transcripts.set(sessionId, 'VERDICT: PASS\nOK');
          else transcripts.set(sessionId, validPlan);
          listeners.get(sessionId)?.('end_turn');
        },
      };

      const g = makeGroup({
        id: 'race-r9-p12-p13',
        stage: 'judging',
        preJudgeMode: 'off',
        adopt: { strategy: 'adoptA' },
        finalPlan: validPlan,
        finalPlanVersion: 1,
        annotations: ['补一处边界'],
        revisionPending: true,
        interrupted: true,
        sessions: { racerA: 's-a', racerB: 's-b' },
        artifacts: { planA: 'PA', planB: 'PB' },
      });
      const orch = new RaceOrchestrator(raceHost, [g]);

      // 先在 judging 发起 resume → 卡在慢 spawn('judge')，持有 gen-0 resuming 锁
      orch.resume(g.id);
      await new Promise<void>((r) => setTimeout(r, 10));
      expect(releaseSlowJudgeSpawn).toBeDefined();

      // 模拟旧裁判会话在底层仍有异步取消残余忙态，同时用户点击 finalize 切入 building
      g.sessions.judge = 's-judge-old';
      busySessions.add('s-judge-old');
      orch.finalize(g.id);
      await new Promise<void>((r) => setTimeout(r, 10));
      expect(g.stage).toBe('building');
      expect(g.preparingRoles).toContain('builder');

      // R9 P1-2 视图模型校验：已进入 building 后，旧 judge 即使底层仍 busy，canStop 必须为 false
      const vm = buildRaceViewModel(g, {
        metaOf: (id) => ({ id, status: id === 's-judge-old' ? 'running' : 'idle' }) as never,
        getMessages: () => [],
      });
      expect(vm.roleViews.judge?.canStop).toBe(false);

      // R9 P1-2 路径 A：晚到的 stopRole('judge') 返回 true（转发 cancel），但绝不得把 building 标成 interrupted 或抹掉 preparingRoles('builder')
      expect(orch.stopRole(g.id, 'judge')).toBe(true);
      expect(g.stage).toBe('building');
      expect(g.interrupted).toBeFalsy();
      expect(g.error).toBeUndefined();
      expect(g.preparingRoles).toContain('builder');

      // 放行第一次 builder spawn → 第一次 building 失败落 interrupted=true（此时旧 gen-0 judge spawn 仍未返回！）
      releaseBuilderSpawn!();
      await flush();
      expect(g.stage).toBe('building');
      expect(g.interrupted).toBe(true);
      expect(builderPromptCount).toBe(1);

      // R9 P1-3：用户点「重试当前阶段」→ 绝不得被旧 gen-0 的 resuming 锁吞掉，必须真起跑第 2 次 building 并交付
      orch.resume(g.id);
      await flush();
      expect(builderPromptCount).toBe(2);
      expect(g.stage).toBe('done');
      expect(g.delivered).toBe(true);
      expect(g.interrupted).toBeFalsy();

      // 旧 gen-0 judge spawn 迟到返回，不得污染已交付终态
      releaseSlowJudgeSpawn!();
      await flush();
      expect(g.stage).toBe('done');
      expect(g.delivered).toBe(true);
    }

    // 2) R9 P1-2 路径 B：stopRole('preJudge') 已降级人工后，旧 preJudge 会话仍在异步退场窗口再次收到 stopRole('preJudge')，绝不得落 interrupted
    {
      const h = makeHarness();
      const listeners = new Map<string, TurnEnded>();
      const busySessions = new Set<string>();
      const raceHost: RaceSessionHost = {
        ...h.host,
        isSessionBusy: (sid) => busySessions.has(sid),
        spawn: async () => 'r9-pj-1',
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb);
          return () => listeners.delete(sessionId);
        },
        cancelTurn: (sid) => {
          listeners.get(sid)?.('cancelled', undefined, false, undefined);
        },
        prompt: async (sessionId) => {
          busySessions.add(sessionId);
        },
      };
      const g = makeGroup({
        id: 'race-r9-prejudge-double-stop',
        stage: 'judging',
        preJudgeMode: 'off',
        sessions: { racerA: 's-a', racerB: 's-b' },
        artifacts: { planA: 'PA', planB: 'PB' },
      });
      const orch = new RaceOrchestrator(raceHost, [g]);
      orch.setPreJudgeMode(g.id, { mode: 'suggest', preJudgeConfig: { engine: 'kimi', modelId: 'k2-pj' } });
      await flush();
      expect(g.sessions.preJudge).toBe('r9-pj-1');

      // 第一次 stopRole：无缝回退人工 4 选 1，旧会话仍 busy
      expect(orch.stopRole(g.id, 'preJudge')).toBe(true);
      await flush();
      expect(g.preJudgeSettled).toBe(true);
      expect(g.interrupted).toBeFalsy();

      // 第二次晚到/重复 stopRole：不落 interrupted，保持人工 4 选 1 决策态完好
      expect(orch.stopRole(g.id, 'preJudge')).toBe(true);
      expect(g.interrupted).toBeFalsy();
      expect(g.error).toBeUndefined();
      const vm = buildRaceViewModel(g, {
        metaOf: (id) => ({ id, status: id === 'r9-pj-1' ? 'running' : 'idle' }) as never,
        getMessages: () => [],
      });
      expect(vm.roleViews.preJudge?.canStop).toBe(false);
    }
  });

  it('R10 P1-1 / P1-3：存活裁判 reviseJudge 同步挂接 settling 不闪 stopped；非活跃 preJudge/auditor 残留 busy 不死锁 resume；双击/跨端重复 resume 不误杀健康阶段', async () => {
    const validPlan = [
      '## 目标',
      '完整可审计的最终实施方案，验证 R10 同步修订投影、非活跃角色不阻塞恢复与重复 resume 幂等性。',
      '## 修改步骤',
      '1. 修改 src/main/race/raceJudgingSupport.ts，复用存活裁判会话同步进入 runTurnWithRetry。',
      '2. 修改 src/main/race/RaceOrchestrator.ts，resume 区分托管在飞回合与脱离忙态且只检活跃角色。',
      '## 验证方式',
      '1. 运行 RaceOrchestrator.preJudge.test.ts 验证全路径无死锁、无误中断。',
    ].join('\n');

    // 1) R10 P1-1 主进程侧：reviseJudge 复用存活裁判会话时，同步返回即已进入 isRoleTurnSettling，投影 memberStatus 为 running 而非 stopped
    {
      const h = makeHarness();
      const listeners = new Map<string, TurnEnded>();
      const transcripts = new Map<string, string>();
      const raceHost: RaceSessionHost = {
        ...h.host,
        isSessionAlive: () => true,
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb);
          return () => listeners.delete(sessionId);
        },
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        prompt: async () => undefined, // 挂起以检验同步帧状态
      };
      const g = makeGroup({
        id: 'race-r10-sync-revise',
        stage: 'judging',
        preJudgeMode: 'off',
        adopt: { strategy: 'adoptA' },
        finalPlan: validPlan,
        finalPlanVersion: 1,
        sessions: { racerA: 's-a', racerB: 's-b', judge: 's-judge-alive' },
        artifacts: { planA: 'PA', planB: 'PB' },
      });
      const orch = new RaceOrchestrator(raceHost, [g]);
      orch.reviseJudge(g.id, '补充验证细则');

      // 同步返回瞬间（无任何 await）：裁判回合已登记进 RoleTurnRunner，投影必须为 running 而非 stopped
      expect(orch.roleRunner.isRoleTurnSettling(g.id, 'judge', 's-judge-alive')).toBe(true);
      const syncVm = buildRaceViewModel(
        g,
        {
          metaOf: (id) => ({ id, status: 'idle' }) as never,
          getMessages: () => [],
        },
        { isRoleTurnSettling: (rid, role, sid) => orch.roleRunner.isRoleTurnSettling(rid, role, sid) },
      );
      expect(syncVm.roleViews.judge?.memberStatus).toBe('running');
      expect(syncVm.roleViews.judge?.canStop).toBe(true);
    }

    // 2) R10 P1-3A：judging 已采纳但旧 preJudge 残留 busy，以及 repairing 旧 auditor 残留 busy，resume 均不得死锁
    {
      const h = makeHarness();
      const listeners = new Map<string, TurnEnded>();
      const transcripts = new Map<string, string>();
      const busySessions = new Set<string>(['s-pj-lingering', 's-aud-lingering']);
      const prompts: string[] = [];
      const raceHost: RaceSessionHost = {
        ...h.host,
        isSessionAlive: () => true,
        isSessionBusy: (sid) => busySessions.has(sid),
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb);
          return () => listeners.delete(sessionId);
        },
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        changesDigest: async () => 'M src/x.ts (+1/-0)',
        prompt: async (sessionId, text) => {
          prompts.push(sessionId);
          if (text.includes('VERDICT')) transcripts.set(sessionId, 'VERDICT: PASS\nOK');
          else if (text.includes('REPAIR_DECISION')) transcripts.set(sessionId, 'REPAIR_DECISION: FIXED\n修好');
          else transcripts.set(sessionId, validPlan);
          listeners.get(sessionId)?.('end_turn');
        },
      };

      // 2a) judging 已采纳 + interrupted + preJudge 残留 busy → resume 必须正常重启 judge 出方案
      const gJudging = makeGroup({
        id: 'race-r10-prejudge-busy-no-deadlock',
        stage: 'judging',
        preJudgeMode: 'suggest',
        preJudgeRecommendation: { strategy: 'adoptA', summary: 'A', detail: 'A' },
        preJudgeSettled: true,
        adopt: { strategy: 'adoptA' },
        interrupted: true,
        sessions: { racerA: 's-a', racerB: 's-b', preJudge: 's-pj-lingering', judge: 's-judge-1' },
        artifacts: { planA: 'PA', planB: 'PB' },
      });
      const orch = new RaceOrchestrator(raceHost, [gJudging]);
      orch.resume(gJudging.id);
      await flush();
      expect(prompts).toContain('s-judge-1');
      expect(gJudging.finalPlan).toContain('完整可审计的最终实施方案');
      expect(gJudging.interrupted).toBeFalsy();

      // 2b) repairing + interrupted + auditor 残留 busy → resume 必须正常重启 builder 修代码
      const gRepairing = makeGroup({
        id: 'race-r10-auditor-busy-no-deadlock',
        stage: 'repairing',
        preJudgeMode: 'off',
        adopt: { strategy: 'adoptA' },
        finalPlan: validPlan,
        finalPlanVersion: 1,
        repairRound: 1,
        maxRepairRounds: 2,
        repairHistory: [{ round: 1, trigger: { passed: false, issues: ['问题1'], body: 'VERDICT: FAIL' }, startedAt: 1000 }],
        audit: { passed: false, issues: ['问题1'], body: 'VERDICT: FAIL' },
        interrupted: true,
        sessions: { racerA: 's-a', racerB: 's-b', judge: 's-judge-1', builder: 's-builder-1', auditor: 's-aud-lingering' },
        artifacts: { planA: 'PA', planB: 'PB' },
      });
      const orch2 = new RaceOrchestrator(raceHost, [gRepairing]);
      orch2.resume(gRepairing.id);
      await flush();
      expect(prompts).toContain('s-builder-1');
      expect(gRepairing.stage).toBe('done');
      expect(gRepairing.delivered).toBe(true);
    }

    // 3) R10 P1-3B：designate 恢复双击 resume 与 finalize 后健康 building 收到晚到跨端 resume，均必须幂等不落 interrupted
    {
      const h = makeHarness();
      const listeners = new Map<string, TurnEnded>();
      const transcripts = new Map<string, string>();
      const busySessions = new Set<string>();
      const judgePrompts: string[] = [];
      const builderPrompts: string[] = [];
      let releaseJudge: (() => void) | undefined;
      let releaseBuilder: (() => void) | undefined;
      const raceHost: RaceSessionHost = {
        ...h.host,
        isSessionAlive: () => true,
        isSessionBusy: (sid) => busySessions.has(sid),
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb);
          return () => listeners.delete(sessionId);
        },
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        changesDigest: async () => 'M src/y.ts (+2/-0)',
        prompt: async (sessionId, text) => {
          busySessions.add(sessionId);
          if (sessionId === 's-j-des') {
            judgePrompts.push(sessionId);
            await new Promise<void>((r) => {
              releaseJudge = r;
            });
            transcripts.set(sessionId, validPlan);
          } else if (sessionId === 's-b-des') {
            builderPrompts.push(sessionId);
            await new Promise<void>((r) => {
              releaseBuilder = r;
            });
            transcripts.set(sessionId, '已实施');
          } else if (text.includes('VERDICT')) {
            transcripts.set(sessionId, 'VERDICT: PASS\nOK');
          }
          busySessions.delete(sessionId);
          listeners.get(sessionId)?.('end_turn');
        },
      };

      const g = makeGroup({
        id: 'race-r10-double-resume',
        stage: 'judging',
        preJudgeMode: 'designate',
        designateStrategy: 'adoptA',
        interrupted: true,
        sessions: { racerA: 's-a', racerB: 's-b', judge: 's-j-des', builder: 's-b-des', auditor: 's-aud-des' },
        artifacts: { planA: 'PA', planB: 'PB' },
      });
      const orch = new RaceOrchestrator(raceHost, [g]);

      // 双击 resume：第一次经 adoptStrategy 启跑 runFuse（adopt.set 清 resuming），第二次紧随其后绝不得把健康裁判打成 interrupted
      orch.resume(g.id);
      orch.resume(g.id);
      await new Promise<void>((r) => setTimeout(r, 15));
      expect(judgePrompts).toHaveLength(1);
      expect(g.interrupted).toBeFalsy();
      expect(g.error).toBeUndefined();

      // 放行裁判 → designate 自动 finalize 进入 building
      releaseJudge!();
      await new Promise<void>((r) => setTimeout(r, 20));
      expect(g.stage).toBe('building');
      expect(builderPrompts).toHaveLength(1);

      // 健康 building 运行期间（非 resume 启动，resuming=false）收到跨端晚到 resume → 幂等忽略，绝不打断或双发
      orch.resume(g.id);
      await new Promise<void>((r) => setTimeout(r, 10));
      expect(builderPrompts).toHaveLength(1);
      expect(g.stage).toBe('building');
      expect(g.interrupted).toBeFalsy();
      expect(g.error).toBeUndefined();

      releaseBuilder!();
      await flush();
      expect(g.stage).toBe('done');
      expect(g.delivered).toBe(true);
    }

    // 4) R11 P2-2：planning 中已冲线选手（planA 已落盘）残留脱离忙态时，resume 不得被已冲线选手阻断，须正常恢复未冲线选手 racerB
    {
      const h = makeHarness();
      const listeners = new Map<string, TurnEnded>();
      const transcripts = new Map<string, string>();
      const busySessions = new Set<string>(['s-a-done-busy']);
      const prompts: string[] = [];
      const raceHost: RaceSessionHost = {
        ...h.host,
        isSessionAlive: () => true,
        isSessionBusy: (sid) => busySessions.has(sid),
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb);
          return () => listeners.delete(sessionId);
        },
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        prompt: async (sessionId, text) => {
          prompts.push(sessionId);
          transcripts.set(sessionId, text.includes('反驳') ? '## ⚔ 反驳\nOK' : '## 方案 B\n完整步骤');
          listeners.get(sessionId)?.('end_turn');
        },
      };
      const g = makeGroup({
        id: 'race-r11-finished-racer-busy',
        stage: 'planning',
        preJudgeMode: 'off',
        interrupted: true,
        sessions: { racerA: 's-a-done-busy', racerB: 's-b-pending' },
        artifacts: { planA: '## 方案 A\n已冲线' },
      });
      const orch = new RaceOrchestrator(raceHost, [g]);
      orch.resume(g.id);
      await flush();
      expect(prompts).toContain('s-b-pending');
      expect(g.artifacts?.planB).toBeTruthy();
      expect(g.stage).toBe('judging');
      expect(g.interrupted).toBeFalsy();
    }
  });
});
