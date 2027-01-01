/**
 * 赛马「按环节调整角色」回归测试 —— 2026-10-04 用户报障。
 *
 * 报障：审计停摆横幅文案承诺「可调整/更换审计角色后点重试当前阶段」，但
 * `updateRole` 对 auditor/builder **静默 return**（既不改配置也不重跑），
 * 双端弹窗也不列这两个角色 —— 文案成了空头支票。
 *
 * 本文件锁住三件事：
 *  ①审计环节改 auditor → 弃用旧会话、重建新会话并自动重跑审计（解卡）；
 *  ②执行环节改 builder → 弃用旧会话并自动重跑执行；
 *  ③环节之外改无关角色 / 配置未变 → 不重建、不重跑（不误伤在跑回合）。
 *
 * 切面：构造持久化 RaceGroup + `new RaceOrchestrator(host, [g])`，直接调
 * `updateRole`（不走 IPC），断言 spawn/prompt 计数与阶段推进。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { RACE_OVERRIDE_BLOCKED_BY_REPAIR } from '@shared/raceMachine';
import type { RaceGroup, RaceRoleConfig, RaceRoleConfigs } from '@shared/race';
import { AUTOMATED_PROMPT_BLOCKED } from '@shared/types';
import { RaceOrchestrator, type RaceSessionHost, type RaceSpawnSpec } from './RaceOrchestrator';

const dirs: string[] = [];
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'race-roletune-'));
  dirs.push(state.dir);
});
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const ROLES: RaceRoleConfigs = {
  racerA: { engine: 'codex', modelId: 'm' },
  racerB: { engine: 'codex', modelId: 'm' },
  judge: { engine: 'codex', modelId: 'm' },
  builder: { engine: 'codex', modelId: 'm' },
  auditor: { engine: 'codex', modelId: 'm' },
};

const FINAL_PLAN = '## 目标\n把 X 改成 Y。\n## 实施步骤\n1. 改 a.ts；\n2. 改 b.ts。\n## 验收标准\n单测全绿。';

const PASS_AUDIT = '## 审计结论\n实现与方案一致。\nVERDICT: PASS';

interface Harness {
  host: RaceSessionHost;
  prompts: Array<{ sessionId: string; text: string }>;
  spawns: RaceSpawnSpec[];
  cancels: string[];
}

/** 回合驱动器：prompt 被调时记录文本并**同步**弹出该会话的下一条罐装交卷。 */
function makeHarness(canned: Record<string, string[]>): Harness {
  const listeners = new Map<string, (stopReason: string, usage?: unknown, quotaExhausted?: boolean, costUsd?: number) => void>();
  const queues = new Map<string, string[]>(Object.entries(canned).map(([k, v]) => [k, [...v]]));
  const prompts: Array<{ sessionId: string; text: string }> = [];
  const spawns: RaceSpawnSpec[] = [];
  const cancels: string[] = [];
  const lastTranscript = new Map<string, string>();
  let seq = 0;
  const host: RaceSessionHost = {
    spawn: async (spec) => {
      spawns.push(spec);
      seq += 1;
      return `role-spawned-${seq}`;
    },
    prompt: async (sessionId, text) => {
      prompts.push({ sessionId, text });
      const next = queues.get(sessionId)?.shift();
      if (next === '__HANG__') return;
      lastTranscript.set(sessionId, next ?? '已按方案实施完毕。');
      listeners.get(sessionId)?.('end_turn', undefined, false, undefined);
    },
    cancelTurn: (sessionId) => {
      cancels.push(sessionId);
    },
    transcript: (sessionId) => lastTranscript.get(sessionId) ?? '',
    changesDigest: async () => 'M a.ts (+1/-1)',
    onTurnEnded: (sessionId, cb) => {
      listeners.set(sessionId, cb as never);
      return () => listeners.delete(sessionId);
    },
    emit: () => undefined,
    persist: () => undefined,
  };
  return { host, prompts, spawns, cancels };
}

async function flush(times = 80): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

function makeGroup(over: Partial<RaceGroup>): RaceGroup {
  return {
    id: 'race-roletune',
    prompt: '把 X 改成 Y',
    cwd: 'D:/repo',
    roles: ROLES,
    stage: 'auditing',
    sessions: { builder: 'role-builder-1', auditor: 'role-auditor-old' },
    finalPlan: FINAL_PLAN,
    finalPlanVersion: 1,
    annotations: [],
    repairRound: 0,
    maxRepairRounds: 3,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

const NEW_CFG: RaceRoleConfig = { engine: 'kimi', modelId: 'k3' };

describe('赛马按环节调整角色（roleTune）', () => {
  it('T1 审计环节改审计员：弃用旧会话、重建并自动重跑审计 → PASS 交付', async () => {
    const { host, spawns, prompts, cancels } = makeHarness({
      'role-spawned-1': [PASS_AUDIT],
    });
    // 停摆态：stage=auditing + error（审计员未交卷），旧审计会话仍在。
    const g = makeGroup({ stage: 'auditing', error: '审计员未输出裁决行，已停下等你处理' });
    const orch = new RaceOrchestrator(host, [g]);

    orch.updateRole(g.id, 'auditor', NEW_CFG);
    await flush();

    // 旧审计会话被叫停并弃用，新配置落盘。
    expect(cancels).toContain('role-auditor-old');
    expect(g.roles.auditor).toEqual(NEW_CFG);
    expect(g.sessions.auditor).toBe('role-spawned-1');
    // 新审计员真的收到审计提示词（不是空转）。
    expect(spawns).toHaveLength(1);
    expect(prompts.some((p) => p.sessionId === 'role-spawned-1' && p.text.includes('VERDICT'))).toBe(true);
    // 停摆错误被清、赛马推进到交付。
    expect(g.error).toBeUndefined();
    expect(g.stage).toBe('done');
    expect(g.delivered).toBe(true);
  }, 60000);

  it('T2 执行环节改执行者：弃用旧会话并自动重跑执行 → 审计通过交付', async () => {
    const { host, spawns, prompts, cancels } = makeHarness({
      'role-spawned-1': ['已按方案实施完毕。'], // 新 builder
      'role-auditor-old': [PASS_AUDIT], // 既有审计会话被复用（isSessionAlive 缺省 true）
    });
    const g = makeGroup({
      stage: 'building',
      sessions: { builder: 'role-builder-old', auditor: 'role-auditor-old' },
    });
    const orch = new RaceOrchestrator(host, [g]);

    orch.updateRole(g.id, 'builder', NEW_CFG);
    await flush();

    expect(cancels).toContain('role-builder-old');
    expect(g.roles.builder).toEqual(NEW_CFG);
    expect(g.sessions.builder).toBe('role-spawned-1');
    // 只重建了 builder（审计会话仍活，按原会话复用，不重 spawn）。
    expect(spawns).toHaveLength(1);
    // builder 收到**整份方案**（非「从中断点继续」）—— 新会话手里必须有方案。
    const builderPrompt = prompts.find((p) => p.sessionId === 'role-spawned-1');
    expect(builderPrompt?.text).toContain('【最终方案】');
    // 随后审计员收到审计提示词。
    expect(prompts.some((p) => p.sessionId === 'role-auditor-old' && p.text.includes('VERDICT'))).toBe(true);
    expect(g.delivered).toBe(true);
  }, 60000);

  it('T3 环节之外改无关角色：不重建、不重跑（审计环节改选手被忽略）', async () => {
    const { host, spawns, prompts } = makeHarness({ 'role-spawned-1': [PASS_AUDIT] });
    const g = makeGroup({ stage: 'auditing' });
    const orch = new RaceOrchestrator(host, [g]);

    orch.updateRole(g.id, 'racerA', NEW_CFG);
    await flush();

    // 审计环节改选手既不重建会话也不重跑（选手只在 planning/rebuttal 生效）。
    expect(spawns).toHaveLength(0);
    expect(prompts).toHaveLength(0);
    expect(g.stage).toBe('auditing');
  }, 60000);

  it('T4 配置未变：幂等 no-op，不重建、不重跑', async () => {
    const { host, spawns, prompts } = makeHarness({ 'role-spawned-1': [PASS_AUDIT] });
    const g = makeGroup({ stage: 'auditing' });
    const orch = new RaceOrchestrator(host, [g]);

    // 与 g.roles.auditor 完全一致（codex/m）→ 早退。
    orch.updateRole(g.id, 'auditor', { engine: 'codex', modelId: 'm' });
    await flush();

    expect(spawns).toHaveLength(0);
    expect(prompts).toHaveLength(0);
    expect(g.sessions.auditor).toBe('role-auditor-old');
  }, 60000);

  it('T5 仅思考档变更且审计在跑：落配置但不打断、不重跑', async () => {
    const { host, spawns, prompts } = makeHarness({ 'role-auditor-old': ['__HANG__'] });
    const g = makeGroup({ stage: 'auditing' });
    const orch = new RaceOrchestrator(host, [g]);
    const inFlight = (orch as unknown as {
      runTurn: (group: RaceGroup, sid: string, text: string, cfg: RaceRoleConfig) => Promise<string>;
    }).runTurn(g, 'role-auditor-old', 'in-flight', ROLES.auditor);
    inFlight.catch(() => undefined);
    prompts.length = 0;

    orch.updateRole(g.id, 'auditor', { engine: 'codex', modelId: 'm', effort: 'high' });
    await flush();

    // effort 变更不重建会话（无 spawn），且旧回合在跑 → 不打断。
    expect(spawns).toHaveLength(0);
    expect(prompts).toHaveLength(0);
    expect(g.roles.auditor.effort).toBe('high');
    orch.cancel(g.id);
    await inFlight.catch(() => undefined);
  }, 60000);

  it('T5b 在飞角色仅改思考深度 → 透传 host.setEffort 并返回 hot/next-turn 回执；失败/抛错降级 next-turn 且不中断回合', async () => {
    const { host, spawns, prompts, cancels } = makeHarness({ 'role-racerA-old': ['__HANG__'], 'role-builder-old': ['__HANG__'] });
    const setEffort = vi.fn(async (sid: string, effort: string | null) => {
      if (sid === 'role-racerA-old' && effort === 'xhigh') return 'hot' as const;
      if (sid === 'role-racerA-old' && effort === 'low') throw new Error('adapter busy');
      if (sid === 'role-builder-old' && effort === 'max') {
        throw new Error('sync boom');
      }
      return 'next-turn' as const;
    });
    host.setEffort = (sid, effort) => {
      if (sid === 'role-builder-old' && effort === 'max') {
        throw new Error('sync boom');
      }
      return setEffort(sid, effort);
    };

    const gPlan = makeGroup({
      id: 'race-effort-plan',
      stage: 'planning',
      sessions: { racerA: 'role-racerA-old', racerB: 'role-racerB-old' },
      artifacts: {},
    });
    const orch = new RaceOrchestrator(host, [gPlan]);
    const inFlightA = (orch as unknown as {
      runTurn: (group: RaceGroup, sid: string, text: string, cfg: RaceRoleConfig) => Promise<string>;
    }).runTurn(gPlan, 'role-racerA-old', 'plan', ROLES.racerA);
    inFlightA.catch(() => undefined);
    prompts.length = 0;

    // 1. hot 回执
    const rHot = orch.updateRoleWithReceipt(gPlan.id, 'racerA', { engine: 'codex', modelId: 'm', effort: 'xhigh' });
    await expect(rHot.effortEffectPromise).resolves.toBe('hot');
    expect(setEffort).toHaveBeenCalledWith('role-racerA-old', 'xhigh');
    expect(gPlan.roles.racerA.effort).toBe('xhigh');
    expect(spawns).toHaveLength(0);
    expect(cancels).toHaveLength(0);

    // 2. 异步 reject 降级为 next-turn，配置仍保留、回合不中断
    const rReject = orch.updateRoleWithReceipt(gPlan.id, 'racerA', { engine: 'codex', modelId: 'm', effort: 'low' });
    await expect(rReject.effortEffectPromise).resolves.toBe('next-turn');
    expect(gPlan.roles.racerA.effort).toBe('low');
    expect(cancels).toHaveLength(0);
    orch.cancel(gPlan.id);
    await inFlightA.catch(() => undefined);

    // 3. builder 同步 throw 也降级为 next-turn，不打断保存
    const gBuild = makeGroup({
      id: 'race-effort-build',
      stage: 'building',
      sessions: { builder: 'role-builder-old' },
    });
    const orchBuild = new RaceOrchestrator(host, [gBuild]);
    const inFlightB = (orchBuild as unknown as {
      runTurn: (group: RaceGroup, sid: string, text: string, cfg: RaceRoleConfig) => Promise<string>;
    }).runTurn(gBuild, 'role-builder-old', 'build', ROLES.builder);
    inFlightB.catch(() => undefined);
    const rSyncThrow = orchBuild.updateRoleWithReceipt(gBuild.id, 'builder', { engine: 'codex', modelId: 'm', effort: 'max' });
    await expect(rSyncThrow.effortEffectPromise).resolves.toBe('next-turn');
    expect(gBuild.roles.builder.effort).toBe('max');
    orchBuild.cancel(gBuild.id);
    await inFlightB.catch(() => undefined);
  }, 60000);

  it('T7 执行者会话未创建时改 dsh 模式：只落配置，不 spawn、不误重跑', async () => {
    const { host, spawns, prompts } = makeHarness({});
    const g = makeGroup({
      stage: 'planning',
      roles: { ...ROLES, builder: { engine: 'dsh', modelId: 'deepseek-r1' } },
      sessions: {},
    });
    const orch = new RaceOrchestrator(host, [g]);

    orch.updateRole(g.id, 'builder', { engine: 'dsh', modelId: 'deepseek-r1', agentPreset: 'minimal' });
    await flush();

    // preset 是建会话参数：此刻只改配置，不做任何会话动作。
    expect(g.roles.builder.agentPreset).toBe('minimal');
    expect(spawns).toHaveLength(0);
    expect(prompts).toHaveLength(0);
  }, 60000);

  it('T8 只改思考档不得抹掉执行者的 dsh 模式（整份替换回归）', async () => {
    const { host } = makeHarness({});
    const g = makeGroup({
      stage: 'planning',
      roles: { ...ROLES, builder: { engine: 'dsh', modelId: 'deepseek-r1', agentPreset: 'minimal' } },
      sessions: {},
    });
    const orch = new RaceOrchestrator(host, [g]);

    // 调参面只外发 engine/modelId/effort —— 主进程必须原样保留 agentPreset。
    orch.updateRole(g.id, 'builder', { engine: 'dsh', modelId: 'deepseek-r1', effort: 'max' });
    await flush();

    expect(g.roles.builder.effort).toBe('max');
    expect(g.roles.builder.agentPreset).toBe('minimal');
  }, 60000);

  it('T10 未锁定换引擎到不支持 preset 的引擎 → 与发令面同口径清空模式', async () => {
    const { host } = makeHarness({});
    const g = makeGroup({
      stage: 'planning',
      roles: { ...ROLES, builder: { engine: 'dsh', modelId: 'deepseek-r1', agentPreset: 'minimal' } },
      sessions: {},
    });
    const orch = new RaceOrchestrator(host, [g]);

    orch.updateRole(g.id, 'builder', { engine: 'codex', modelId: 'm' });
    await flush();

    expect(g.roles.builder.engine).toBe('codex');
    expect(g.roles.builder.agentPreset).toBeUndefined();
  }, 60000);

  it('T9 执行者会话已创建后外发 preset：主进程只认旧值，且不误触发 resume', async () => {
    const { host, spawns, prompts } = makeHarness({});
    const g = makeGroup({
      stage: 'building',
      roles: { ...ROLES, builder: { engine: 'dsh', modelId: 'deepseek-r1', agentPreset: 'standard' } },
      sessions: { builder: 'role-builder-1' },
    });
    const orch = new RaceOrchestrator(host, [g]);

    // UI 已锁，但旧手机包/未来入口仍可能外发 —— 主进程必须拒绝改配置，更不能白跑一轮。
    orch.updateRole(g.id, 'builder', { engine: 'dsh', modelId: 'deepseek-r1', agentPreset: 'minimal' });
    await flush();

    expect(g.roles.builder.agentPreset).toBe('standard');
    expect(spawns).toHaveLength(0);
    expect(prompts).toHaveLength(0);
  }, 60000);

  it('T6 修复回环里 builder 在跑时改审计员：不重跑本回合，但弃用空闲审计会话（换引擎真生效）', async () => {
    const { host, spawns, prompts, cancels } = makeHarness({ 'role-builder-1': ['__HANG__'] });
    const g = makeGroup({
      stage: 'repairing',
      repairHistory: [{ round: 1, trigger: { passed: false, issues: ['x'], body: '' }, startedAt: 1 }],
    });
    const orch = new RaceOrchestrator(host, [g]);
    // builder 回合在飞（修复中）。
    const inFlight = (orch as unknown as {
      runTurn: (group: RaceGroup, sid: string, text: string, cfg: RaceRoleConfig) => Promise<string>;
    }).runTurn(g, 'role-builder-1', 'repair', ROLES.builder);
    inFlight.catch(() => undefined);
    prompts.length = 0;

    orch.updateRole(g.id, 'auditor', NEW_CFG);
    await flush();

    // 不 resume（阶段仍有别的角色在飞）；但空闲的旧审计会话被弃用 ——
    // 否则下一轮 ensureRole 复用旧引擎会话，换引擎本场静默不生效。
    expect(g.roles.auditor).toEqual(NEW_CFG);
    expect(g.sessions.auditor).toBeUndefined();
    expect(cancels).toHaveLength(0); // 空闲会话无需叫停回合
    expect(spawns).toHaveLength(0);
    expect(prompts).toHaveLength(0);
    expect(g.stage).toBe('repairing');
    orch.cancel(g.id);
    await inFlight.catch(() => undefined);
  }, 60000);

  it('T8 守卫放行后新引擎真正上场：修复收尾 → 审计落在按新配置重建的会话上', async () => {
    // 承接 T6：改审计员引擎会弃用空闲审计会话；随后修复链进 runAuditing 时，
    // ensureRole 按新配置重建审计会话（而非复用旧引擎会话）。
    const { host, spawns, prompts } = makeHarness({
      'role-builder-1': ['已按方案实施完毕。'], // builder 修复回合（会话复用）
      'role-spawned-1': [PASS_AUDIT], // 按新配置重建的审计会话
    });
    const g = makeGroup({
      stage: 'repairing',
      sessions: { builder: 'role-builder-1', auditor: 'role-auditor-old' },
      repairHistory: [{ round: 1, trigger: { passed: false, issues: ['x'], body: '' }, startedAt: 1 }],
    });
    const orch = new RaceOrchestrator(host, [g]);

    orch.updateRole(g.id, 'auditor', NEW_CFG);
    await flush();

    // 审计会话按新配置（kimi）重建，而不是复用旧 codex 会话。
    expect(spawns.some((s) => s.engine === NEW_CFG.engine)).toBe(true);
    expect(g.sessions.auditor).toBe('role-spawned-1');
    expect(prompts.some((p) => p.sessionId === 'role-spawned-1' && p.text.includes('VERDICT'))).toBe(true);
    expect(g.delivered).toBe(true);
  }, 60000);

  it('T9 选手阶段在飞改引擎：立即叫停旧回合并按新配置重跑该选手（不等链收尾）', async () => {
    const { host, spawns, prompts, cancels } = makeHarness({
      'role-racerB-old': ['__HANG__'],
      'role-spawned-1': ['## 方案\n新配置产出的方案'],
    });
    const g = makeGroup({
      stage: 'planning',
      sessions: { racerA: 'role-racerA-old', racerB: 'role-racerB-old' },
      artifacts: {},
    });
    const orch = new RaceOrchestrator(host, [g]);
    // 主链活着：另一选手仍在跑。
    const inFlightB = (orch as unknown as {
      runTurn: (group: RaceGroup, sid: string, text: string, cfg: RaceRoleConfig) => Promise<string>;
    }).runTurn(g, 'role-racerB-old', 'plan', ROLES.racerB);
    inFlightB.catch(() => undefined);
    prompts.length = 0;

    orch.updateRole(g.id, 'racerA', NEW_CFG);
    await flush();

    expect(cancels).toContain('role-racerA-old'); // 旧回合被叫停（不是先删 id 后失联）
    expect(g.roles.racerA).toEqual(NEW_CFG);
    expect(g.sessions.racerA).toBe('role-spawned-1'); // 按新配置重建
    expect(spawns).toHaveLength(1);
    expect(prompts.some((p) => p.sessionId === 'role-spawned-1')).toBe(true);
    expect(g.artifacts?.planA).toContain('新配置产出的方案');
    // 主链与其他选手未被误杀。
    expect(orch.getRoleLiveState(g.id, 'racerB')?.inFlight).toBe(true);
    expect(g.stage).toBe('planning');
    orch.cancel(g.id);
    await inFlightB.catch(() => undefined);
  }, 60000);

  it('T10 单角色停止：只叫停该角色回合，不结束赛马、不动其他角色', async () => {
    const { host, cancels, prompts } = makeHarness({ 'role-auditor-old': ['__HANG__'] });
    const g = makeGroup({ stage: 'auditing' });
    const orch = new RaceOrchestrator(host, [g]);
    const inFlight = (orch as unknown as {
      runTurn: (group: RaceGroup, sid: string, text: string, cfg: RaceRoleConfig) => Promise<string>;
    }).runTurn(g, 'role-auditor-old', 'audit', ROLES.auditor);
    inFlight.catch(() => undefined);
    prompts.length = 0;

    expect(orch.stopRole(g.id, 'auditor')).toBe(true);
    expect(cancels).toEqual(['role-auditor-old']);
    // 整场未被盖章：阶段不变、没有终局性质（与 cancel → aborted 严格区分）。
    expect(g.stage).toBe('auditing');
    expect(g.outcome).toBeUndefined();
    expect(g.delivered).toBeFalsy();

    // 无在飞回合 / 未参赛角色 → 如实 false（RPC 据此回 4009，不假成功）。
    expect(orch.stopRole(g.id, 'builder')).toBe(false);
    expect(orch.stopRole(g.id, 'racerC')).toBe(false);
    orch.cancel(g.id);
    await inFlight.catch(() => undefined);
  }, 60000);

  it('T12 提前配置（规划阶段改执行者）：只落配置不误伤当前回合；进入执行环节即按新配置建会话', async () => {
    // 用户诉求（2026-10-28）：「提前更改执行选手，不用等到执行环节再改」。
    // 编排器 updateBuilder 在非执行/修复环节只落配置 —— 这正是该诉求的底层能力，
    // 总控入口只是把它放出来；若这里退化成「提前改就立刻重跑/叫停」，用户会看到
    // 规划被莫名打断。
    const { host, spawns, prompts, cancels } = makeHarness({
      'role-spawned-1': ['已按方案实施完毕。'],
      'role-spawned-2': [PASS_AUDIT],
    });
    const g = makeGroup({
      stage: 'planning',
      sessions: { racerA: 'role-racerA', racerB: 'role-racerB' },
      artifacts: { planA: '方案 A', planB: '方案 B' },
      finalPlan: undefined,
      finalPlanVersion: 0,
    });
    const orch = new RaceOrchestrator(host, [g]);

    orch.updateRole(g.id, 'builder', NEW_CFG);
    await flush();

    expect(g.roles.builder).toEqual(NEW_CFG);
    expect(spawns).toHaveLength(0); // 不提前开跑
    expect(cancels).toHaveLength(0); // 不叫停任何在飞回合
    expect(prompts).toHaveLength(0);
    expect(g.stage).toBe('planning');

    // 主链推进到执行环节 → 执行者按提前落下的配置建会话。
    g.stage = 'building';
    g.finalPlan = FINAL_PLAN;
    g.finalPlanVersion = 1;
    orch.resume(g.id);
    await flush();

    expect(spawns[0]?.engine).toBe('kimi');
    expect(spawns[0]?.modelId).toBe('k3');
  }, 60000);

  it('T7 并发 resume 在跑时改审计员：按 generation 换代接管，旧链静默退场、新审计员立即上场不卡死', async () => {
    // 此前因 resume() 无换代能力，updateRole 看到 resuming=true 直接静默 return，
    // 导致执行/审计期只要点过一次「继续」或换过一次角色，后续换引擎全部假成功不生效。
    // 现改为 generation 换代接管（forceTakeover）：先停旧回合解绑旧会话，再以新代次起跑，
    // 旧链退出时按旧 generation 不会误清新链的 resuming 状态。
    const { host, spawns, prompts, cancels } = makeHarness({
      'role-auditor-old': ['__HANG__'],
      'role-spawned-1': [PASS_AUDIT],
    });
    const g = makeGroup({ stage: 'auditing' });
    const orch = new RaceOrchestrator(host, [g]);
    const internals = orch as unknown as {
      runtimes: Map<string, { resuming: boolean }>;
      runTurn: (group: RaceGroup, sid: string, text: string, cfg: RaceRoleConfig) => Promise<string>;
    };
    const inFlight = internals.runTurn(g, 'role-auditor-old', 'audit', ROLES.auditor);
    inFlight.catch(() => undefined);
    prompts.length = 0;
    internals.runtimes.get(g.id)!.resuming = true;

    orch.updateRole(g.id, 'auditor', NEW_CFG);
    await flush();

    // 旧会话被叫停退役，新配置审计会话立即创建并跑完交付，无静默卡死。
    expect(g.roles.auditor).toEqual(NEW_CFG);
    expect(cancels).toContain('role-auditor-old');
    expect(g.sessions.auditor).toBe('role-spawned-1');
    expect(spawns).toHaveLength(1);
    expect(spawns[0]?.engine).toBe(NEW_CFG.engine);
    expect(prompts.some((p) => p.sessionId === 'role-spawned-1' && p.text.includes('VERDICT'))).toBe(true);
    expect(g.stage).toBe('done');
    expect(g.delivered).toBe(true);
    await inFlight.catch(() => undefined);
  }, 60000);
});

describe('赛马手动停止单角色（2026-10-27 用户报障）', () => {
  it('T11 停止角色后：文案为「已手动停止」，不得谎报「应用重启打断」', async () => {
    // 报障现场：用户点泳道 ■ 停掉选手 B，界面却弹「此赛马被应用重启打断」。
    // 根因：cancelled 走通用失败分支 → 文案「异常结束（cancelled）」+ interrupted
    // 被当成重启态。修法：cancelled 构造 RaceControlError('user-abort', ...)，safe 走
    // user-abort 分支落「已手动停止」文案；interrupted 仍置 true（停摆语义），但双端
    // 横幅据 race.error 是否存在改用中性文案。
    const listeners = new Map<string, (stopReason: string) => void>();
    const events: Array<{ type: string; message?: string }> = [];
    let spawned = 0;
    const host: RaceSessionHost = {
      spawn: async () => {
        spawned += 1;
        return `role-live-${spawned}`;
      },
      prompt: async () => {
        // 故意不收笔：等测试手动 cancelTurn 以 cancelled 结束。
      },
      cancelTurn: (sessionId) => listeners.get(sessionId)?.('cancelled'),
      transcript: () => '',
      changesDigest: async () => '',
      onTurnEnded: (sessionId, cb) => {
        listeners.set(sessionId, cb as never);
        return () => listeners.delete(sessionId);
      },
      emit: (_raceId, event) => {
        events.push(event as unknown as { type: string; message?: string });
      },
      persist: () => undefined,
    };
    const g = makeGroup({ stage: 'building', sessions: {}, artifacts: {} });
    const orch = new RaceOrchestrator(host, [g]);

    orch.resume(g.id);
    await flush();
    const sid = g.sessions.builder;
    expect(sid).toBeTruthy();

    expect(orch.stopRole(g.id, 'builder')).toBe(true);
    await flush();

    // 停摆语义成立（归档/药丸/继续入口都靠它），但文案是用户停止而非重启。
    expect(g.interrupted).toBe(true);
    expect(g.error).toContain('已手动停止');
    expect(g.error).not.toContain('cancelled');
    expect(g.error).not.toContain('重启');
    expect(g.error).not.toContain('异常结束');
    const emitted = events.filter((e) => e.type === 'race.error').map((e) => e.message ?? '');
    expect(emitted.some((m) => m.includes('已手动停止'))).toBe(true);
    expect(emitted.some((m) => m.includes('重启'))).toBe(false);
  }, 60000);

  it('T13 repairing 放行与停止边界（P0-1 准备态防偷跑、P0-2 后台活跃、P1-2 error/compacting 不误阻断）', async () => {
    const busySet = new Set<string>();
    const workspaceBusySet = new Set<string>();
    const bgWorkSet = new Set<string>();
    const statusMap = new Map<string, 'idle' | 'starting' | 'running' | 'error' | 'closed'>();
    const cancels: string[] = [];
    const prompts: string[] = [];
    let releaseDigest!: (d: string) => void;
    let digestCalls = 0;

    const host: RaceSessionHost = {
      spawn: async () => {
        statusMap.set('role-b-prep', 'starting');
        busySet.add('role-b-prep');
        return 'role-b-prep';
      },
      prompt: async (sid) => {
        prompts.push(sid);
      },
      cancelTurn: (sid) => {
        cancels.push(sid);
        busySet.delete(sid);
        bgWorkSet.delete(sid);
        statusMap.set(sid, 'idle');
      },
      isSessionBusy: (sid) => busySet.has(sid),
      sessionStatusOf: (sid) => statusMap.get(sid) ?? 'idle',
      isWorkspaceMutationBusy: (sid) => workspaceBusySet.has(sid),
      hasActiveBackgroundWork: (sid) => bgWorkSet.has(sid),
      transcript: () => '',
      changesDigest: async () => {
        digestCalls += 1;
        return new Promise<string>((r) => {
          releaseDigest = r;
        });
      },
      onTurnEnded: () => () => undefined,
      emit: () => undefined,
      persist: () => undefined,
    };

    // P0-1: preparing + starting/busy 重叠时 stopRole('builder') 必须真正阻断准备链续发写盘，之后才能 overrideAudit
    const gPrepOverlap = makeGroup({
      id: 'race-repair-prep-overlap',
      stage: 'repairing',
      interrupted: true,
      audit: { passed: false, issues: ['问题一'], body: '问题' },
      sessions: { auditor: 'role-auditor-old' },
      builderSessions: ['role-b-prev'],
      repairRound: 1,
    });
    const orchPrep = new RaceOrchestrator(host, [gPrepOverlap]);
    orchPrep.resume(gPrepOverlap.id);
    await flush(30);

    expect(digestCalls).toBe(1);
    expect(gPrepOverlap.preparingRoles).toContain('builder');
    expect(statusMap.get('role-b-prep')).toBe('starting');
    expect(() => orchPrep.overrideAudit(gPrepOverlap.id)).toThrow(RACE_OVERRIDE_BLOCKED_BY_REPAIR);

    // 确认停止修复后必须中断准备链，digest 放行后不得再调 prompt
    expect(orchPrep.stopRole(gPrepOverlap.id, 'builder')).toBe(true);
    expect(cancels).toContain('role-b-prep');
    expect(gPrepOverlap.interrupted).toBe(true);

    releaseDigest('M a.ts (+1/-1)');
    await flush(30);
    expect(prompts).toEqual([]);
    expect(gPrepOverlap.stage).toBe('repairing');

    orchPrep.overrideAudit(gPrepOverlap.id);
    expect(gPrepOverlap.stage).toBe('done');
    expect(gPrepOverlap.auditOverridden).toBe(true);

    // P0-2: session 状态 idle 且 isSessionBusy=false，仅 hasActiveBackgroundWork=true → 必须拦截并允许 stopRole 清除
    bgWorkSet.add('role-b-bg');
    statusMap.set('role-b-bg', 'idle');
    cancels.length = 0;
    const gBg = makeGroup({
      id: 'race-repair-bg-active',
      stage: 'repairing',
      audit: { passed: false, issues: ['问题一'], body: '问题' },
      sessions: { builder: 'role-b-bg', auditor: 'role-auditor-old' },
    });
    const orchBg = new RaceOrchestrator(host, [gBg]);
    expect(() => orchBg.overrideAudit(gBg.id)).toThrow(RACE_OVERRIDE_BLOCKED_BY_REPAIR);
    expect(orchBg.stopRole(gBg.id, 'builder')).toBe(true);
    expect(cancels).toEqual(['role-b-bg']);
    orchBg.overrideAudit(gBg.id);
    expect(gBg.stage).toBe('done');
    expect(gBg.auditOverridden).toBe(true);

    // P1-2: error/closed + 后台残余 与 idle + isSessionBusy(compacting 等) 不应把用户困在无停止入口的阻断中
    for (const status of ['error', 'closed'] as const) {
      statusMap.set(`role-b-${status}`, status);
      bgWorkSet.add(`role-b-${status}`);
      const gErr = makeGroup({
        id: `race-repair-${status}-bg`,
        stage: 'repairing',
        audit: { passed: false, issues: ['问题一'], body: '问题' },
        sessions: { builder: `role-b-${status}`, auditor: 'role-auditor-old' },
      });
      const orchErr = new RaceOrchestrator(host, [gErr]);
      orchErr.overrideAudit(gErr.id);
      expect(gErr.stage).toBe('done');
      expect(gErr.auditOverridden).toBe(true);
      bgWorkSet.delete(`role-b-${status}`);
    }

    statusMap.set('role-b-compact', 'idle');
    busySet.add('role-b-compact');
    const gCompact = makeGroup({
      id: 'race-repair-compact-busy',
      stage: 'repairing',
      audit: { passed: false, issues: ['问题一'], body: '问题' },
      sessions: { builder: 'role-b-compact', auditor: 'role-auditor-old' },
    });
    const orchCompact = new RaceOrchestrator(host, [gCompact]);
    orchCompact.overrideAudit(gCompact.id);
    expect(gCompact.stage).toBe('done');
    expect(gCompact.auditOverridden).toBe(true);

    // P1-2: idle + undo/worktree（isWorkspaceMutationBusy=true）与 compacting 不同，必须拦截放行以免与改盘并发；清除后放行
    statusMap.set('role-b-ws', 'idle');
    busySet.add('role-b-ws');
    workspaceBusySet.add('role-b-ws');
    const gWs = makeGroup({
      id: 'race-repair-workspace-busy',
      stage: 'repairing',
      audit: { passed: false, issues: ['问题一'], body: '问题' },
      sessions: { builder: 'role-b-ws', auditor: 'role-auditor-old' },
    });
    const orchWs = new RaceOrchestrator(host, [gWs]);
    expect(() => orchWs.overrideAudit(gWs.id)).toThrow(RACE_OVERRIDE_BLOCKED_BY_REPAIR);
    expect(gWs.stage).toBe('repairing');
    workspaceBusySet.delete('role-b-ws');
    orchWs.overrideAudit(gWs.id);
    expect(gWs.stage).toBe('done');
    expect(gWs.auditOverridden).toBe(true);
  });

  it('T14 P1-3: completingKeys 窗口内对 building/auditing 调 stopRole 后，阶段链不得继续进入 runAuditing 或 finish(delivered)', async () => {
    const listeners = new Map<string, (stopReason: string) => void>();
    const prompts: string[] = [];
    const cancels: string[] = [];
    const transcripts = new Map<string, string>();
    let busy = false;
    const host: RaceSessionHost = {
      spawn: async (spec) => `spawned-${spec.role}`,
      prompt: async (sid) => {
        prompts.push(sid);
      },
      cancelTurn: (sid) => {
        cancels.push(sid);
      },
      isSessionBusy: () => busy,
      transcript: (sid) => transcripts.get(sid) ?? '',
      changesDigest: async () => 'M a.ts (+1/-1)',
      onTurnEnded: (sid, cb) => {
        listeners.set(sid, cb as never);
        return () => listeners.delete(sid);
      },
      emit: () => undefined,
      persist: () => undefined,
    };

    // 1) building 阶段：onTurnEnded('end_turn') 同步完成 → completingKeys 窗口内 stopRole('builder') → 不得推进到 auditing
    const gBuild = makeGroup({
      id: 'race-completing-build',
      stage: 'building',
      sessions: { builder: 'b-comp', auditor: 'a-comp' },
      interrupted: true,
    });
    const orchBuild = new RaceOrchestrator(host, [gBuild]);
    orchBuild.resume(gBuild.id);
    await flush(20);
    expect(prompts).toEqual(['b-comp']);

    transcripts.set('b-comp', 'done');
    listeners.get('b-comp')?.('end_turn');
    expect(orchBuild.stopRole(gBuild.id, 'builder')).toBe(true);
    expect(cancels).toEqual([]);
    expect(gBuild.interrupted).toBe(true);

    await flush(30);
    expect(gBuild.stage).toBe('building');
    expect(prompts).toEqual(['b-comp']);

    // 2) auditing 阶段：VERDICT: PASS 回合在 completingKeys 窗口被 stopRole('auditor') → 不得落 audit 且不得 finish('delivered')
    prompts.length = 0;
    const gAudit = makeGroup({
      id: 'race-completing-audit',
      stage: 'auditing',
      sessions: { builder: 'b-comp', auditor: 'a-comp' },
      interrupted: true,
    });
    const orchAudit = new RaceOrchestrator(host, [gAudit]);
    orchAudit.resume(gAudit.id);
    await flush(20);
    expect(prompts).toEqual(['a-comp']);

    transcripts.set('a-comp', PASS_AUDIT);
    listeners.get('a-comp')?.('end_turn');
    expect(orchAudit.stopRole(gAudit.id, 'auditor')).toBe(true);
    expect(cancels).toEqual([]);
    expect(gAudit.interrupted).toBe(true);

    await flush(30);
    expect(gAudit.stage).toBe('auditing');
    expect(gAudit.audit).toBeUndefined();
    expect(gAudit.delivered).toBeFalsy();

    // 3) judging 阶段 Judge（preJudgeMode=auto 会链式 autoFinalize → building）：completingKeys 内 stopRole('judge') 后不得落 finalPlan 或进 building
    prompts.length = 0;
    const gJudge = makeGroup({
      id: 'race-completing-judge',
      stage: 'judging',
      preJudgeMode: 'auto',
      finalPlan: undefined,
      artifacts: { planA: FINAL_PLAN, planB: FINAL_PLAN },
      sessions: { racerA: 'ra', racerB: 'rb', judge: 'j-comp' },
    });
    const orchJudge = new RaceOrchestrator(host, [gJudge]);
    orchJudge.adoptStrategy(gJudge.id, 'adoptA');
    await flush(20);
    expect(prompts).toEqual(['j-comp']);

    transcripts.set('j-comp', FINAL_PLAN);
    listeners.get('j-comp')?.('end_turn');
    expect(orchJudge.stopRole(gJudge.id, 'judge')).toBe(true);
    expect(cancels).toEqual([]);
    expect(gJudge.interrupted).toBe(true);

    await flush(30);
    expect(gJudge.stage).toBe('judging');
    expect(gJudge.finalPlan).toBeUndefined();
    expect(prompts).toEqual(['j-comp']);

    // 4) judging 阶段 PreJudge（auto 模式推荐后会立刻 adopt→fuse）：completingKeys 内 stopRole('preJudge') 后不得采纳或推荐
    prompts.length = 0;
    const gPre = makeGroup({
      id: 'race-completing-prejudge',
      stage: 'judging',
      preJudgeMode: 'auto',
      finalPlan: undefined,
      artifacts: { planA: FINAL_PLAN, planB: FINAL_PLAN },
      sessions: { racerA: 'ra', racerB: 'rb', judge: 'j-comp', preJudge: 'pj-comp' },
      interrupted: true,
    });
    const orchPre = new RaceOrchestrator(host, [gPre]);
    orchPre.resume(gPre.id);
    await flush(20);
    expect(prompts).toEqual(['pj-comp']);

    transcripts.set('pj-comp', 'RECOMMEND: A\nREASON: clear');
    listeners.get('pj-comp')?.('end_turn');
    expect(orchPre.stopRole(gPre.id, 'preJudge')).toBe(true);
    expect(cancels).toEqual([]);
    expect(gPre.preJudgeSettled).toBe(true);

    await flush(30);
    expect(gPre.stage).toBe('judging');
    expect(gPre.preJudgeRecommendation).toBeUndefined();
    expect(gPre.adopt).toBeUndefined();

    // 5) judging 阶段 reviseJudge（runRaceRevise）：completingKeys 内 stopRole('judge') 后不得用新方案覆盖上一版 finalPlan
    prompts.length = 0;
    const gRevise = makeGroup({
      id: 'race-completing-revise',
      stage: 'judging',
      preJudgeMode: 'off',
      adopt: { strategy: 'adoptA' },
      finalPlan: FINAL_PLAN,
      finalPlanVersion: 1,
      annotations: [],
      artifacts: { planA: FINAL_PLAN, planB: FINAL_PLAN },
      sessions: { racerA: 'ra', racerB: 'rb', judge: 'j-comp' },
    });
    const orchRevise = new RaceOrchestrator(host, [gRevise]);
    orchRevise.reviseJudge(gRevise.id, '补充异常分支');
    await flush(20);
    expect(prompts).toEqual(['j-comp']);

    transcripts.set('j-comp', `${FINAL_PLAN}\n3. 补充异常分支。`);
    listeners.get('j-comp')?.('end_turn');
    expect(orchRevise.stopRole(gRevise.id, 'judge')).toBe(true);
    expect(cancels).toEqual([]);
    expect(gRevise.interrupted).toBe(true);

    await flush(30);
    expect(gRevise.stage).toBe('judging');
    expect(gRevise.finalPlan).toBe(FINAL_PLAN);
    expect(gRevise.finalPlanVersion).toBe(1);
  });

  it('T15 P1-1: interrupted+repairing 下 running 仍拒 resume 并要求先停；idle+活跃后台 先异步 cancel 并等清零后再续发 prompt', async () => {
    const order: string[] = [];
    const statusMap = new Map<string, 'idle' | 'running'>();
    const bgWork = new Set<string>(['b-idle-bg']);
    const host: RaceSessionHost = {
      spawn: async (spec) => `spawn-${spec.role}`,
      prompt: async (sid) => {
        order.push(`prompt:${sid}`);
      },
      cancelTurn: async (sid) => {
        await Promise.resolve();
        order.push(`cancel:${sid}`);
        bgWork.delete(sid);
      },
      isSessionBusy: (sid) => statusMap.get(sid) === 'running',
      sessionStatusOf: (sid) => statusMap.get(sid) ?? 'idle',
      hasActiveBackgroundWork: (sid) => bgWork.has(sid),
      transcript: () => '',
      changesDigest: async () => 'M a.ts (+1/-1)',
      onTurnEnded: () => () => undefined,
      emit: () => undefined,
      persist: () => undefined,
    };

    // 1) interrupted=true + status=running（UI 有停止按钮）：resume 仍必须拦截并要求先停
    statusMap.set('b-run-int', 'running');
    const gRun = makeGroup({
      id: 'race-resume-run-int',
      stage: 'repairing',
      interrupted: true,
      audit: { passed: false, issues: ['err'], body: 'b' },
      sessions: { builder: 'b-run-int', auditor: 'a-1' },
    });
    const orchRun = new RaceOrchestrator(host, [gRun]);
    orchRun.resume(gRun.id);
    await flush(20);
    expect(order).toEqual([]);
    expect(gRun.interrupted).toBe(true);
    expect(gRun.error).toContain('请先停止');

    // 2) interrupted=true + status=idle + 活跃后台（UI 收敛为 stopped 无停止钮）：resume 须先异步 cancel 清零再发 prompt
    statusMap.set('b-idle-bg', 'idle');
    const gIdleBg = makeGroup({
      id: 'race-resume-idle-bg',
      stage: 'repairing',
      interrupted: true,
      audit: { passed: false, issues: ['err'], body: 'b' },
      sessions: { builder: 'b-idle-bg', auditor: 'a-1' },
    });
    const orchIdleBg = new RaceOrchestrator(host, [gIdleBg]);
    orchIdleBg.resume(gIdleBg.id);
    await flush(30);
    expect(order).toEqual(['cancel:b-idle-bg', 'prompt:b-idle-bg']);
    expect(bgWork.has('b-idle-bg')).toBe(false);

    // 3) cancelTurnWait reject 时：overrideAudit / stopRole 不得产生 unhandledRejection，且 resume 中止并不发 prompt
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on('unhandledRejection', onRejection);
    try {
      const rejectHost: RaceSessionHost = {
        ...host,
        cancelTurn: () => {
          order.push('sync-cancel');
        },
        cancelTurnWait: async (sid) => {
          await Promise.resolve();
          order.push(`cancel-reject:${sid}`);
          throw new Error(`cancel failed:${sid}`);
        },
      };

      order.length = 0;
      bgWork.add('b-rej-over');
      const gRejOver = makeGroup({
        id: 'race-rej-override',
        stage: 'repairing',
        interrupted: true,
        audit: { passed: false, issues: ['err'], body: 'b' },
        sessions: { builder: 'b-rej-over', auditor: 'a-1' },
      });
      const orchRejOver = new RaceOrchestrator(rejectHost, [gRejOver]);
      orchRejOver.overrideAudit(gRejOver.id);
      expect(gRejOver.stage).toBe('done');
      expect(gRejOver.auditOverridden).toBe(true);

      statusMap.set('b-rej-resume', 'idle');
      bgWork.add('b-rej-resume');
      const gRejResume = makeGroup({
        id: 'race-rej-resume',
        stage: 'repairing',
        interrupted: true,
        audit: { passed: false, issues: ['err'], body: 'b' },
        sessions: { builder: 'b-rej-resume', auditor: 'a-1' },
      });
      const orchRejResume = new RaceOrchestrator(rejectHost, [gRejResume]);
      orchRejResume.resume(gRejResume.id);
      await flush(30);
      expect(order).toEqual(['cancel-reject:b-rej-over', 'cancel-reject:b-rej-resume']);
      expect(gRejResume.interrupted).toBe(true);
      expect(gRejResume.error).toContain('cancel failed:b-rej-resume');
      expect(rejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });

  it('T12 与 pendingTurns 解耦但 host.isSessionBusy=true 的在飞回合：stopRole / cancel / overrideAudit 仍可叫停', async () => {
    const busySet = new Set<string>(['role-builder-1']);
    const cancels: string[] = [];
    const host: RaceSessionHost = {
      spawn: async () => 'role-new',
      prompt: async () => undefined,
      cancelTurn: (sid) => {
        cancels.push(sid);
        busySet.delete(sid);
      },
      isSessionBusy: (sid) => busySet.has(sid),
      transcript: () => '',
      changesDigest: async () => '',
      onTurnEnded: () => () => undefined,
      emit: () => undefined,
      persist: () => undefined,
    };

    // 1) interrupted=true 且未入 pendingTurns，但会话仍在跑 → stopRole 必须命中 cancelTurn
    const g1 = makeGroup({
      id: 'race-decoupled-1',
      stage: 'building',
      interrupted: true,
      error: '自动发送已拦截',
      sessions: { builder: 'role-builder-1' },
    });
    const orch1 = new RaceOrchestrator(host, [g1]);
    expect(orch1.stopRole(g1.id, 'builder')).toBe(true);
    expect(cancels).toEqual(['role-builder-1']);
    // 停掉后 busy=false → 再次 stopRole 返回 false
    expect(orch1.stopRole(g1.id, 'builder')).toBe(false);

    // 2) cancel 整场中止时同样兜底取消解耦忙会话
    busySet.add('role-builder-1');
    cancels.length = 0;
    const g2 = makeGroup({
      id: 'race-decoupled-2',
      stage: 'building',
      interrupted: true,
      sessions: { builder: 'role-builder-1' },
    });
    const orch2 = new RaceOrchestrator(host, [g2]);
    orch2.cancel(g2.id);
    expect(cancels).toEqual(['role-builder-1']);
    expect(g2.stage).toBe('done');
    expect(g2.outcome).toBe('aborted');

    // 3) 审计阶段 overrideAudit 人工放行时同样兜底取消解耦忙会话；
    //    但修复回环（repairing）执行者仍在忙或准备期时硬拒绝 overrideAudit，必须先 stopRole('builder')
    busySet.add('role-auditor-old');
    cancels.length = 0;
    const g3 = makeGroup({
      id: 'race-decoupled-3',
      stage: 'auditing',
      interrupted: true,
      audit: { passed: false, issues: ['问题一'], body: '问题' },
      sessions: { builder: 'role-builder-1', auditor: 'role-auditor-old' },
    });
    const orch3 = new RaceOrchestrator(host, [g3]);
    orch3.overrideAudit(g3.id);
    expect(cancels).toEqual(['role-auditor-old']);
    expect(g3.stage).toBe('done');
    expect(g3.auditOverridden).toBe(true);

    busySet.add('role-builder-1');
    cancels.length = 0;
    const g3Repair = makeGroup({
      id: 'race-repair-override-blocked',
      stage: 'repairing',
      audit: { passed: false, issues: ['问题一'], body: '问题' },
      sessions: { builder: 'role-builder-1', auditor: 'role-auditor-old' },
    });
    const orch3Repair = new RaceOrchestrator(host, [g3Repair]);
    expect(() => orch3Repair.overrideAudit(g3Repair.id)).toThrow(RACE_OVERRIDE_BLOCKED_BY_REPAIR);
    expect(cancels).toEqual([]);
    expect(g3Repair.stage).toBe('repairing');
    expect(g3Repair.auditOverridden).toBeUndefined();

    expect(orch3Repair.stopRole(g3Repair.id, 'builder')).toBe(true);
    expect(cancels).toEqual(['role-builder-1']);
    orch3Repair.overrideAudit(g3Repair.id);
    expect(g3Repair.stage).toBe('done');
    expect(g3Repair.auditOverridden).toBe(true);

    const g3Prep = makeGroup({
      id: 'race-repair-override-prep',
      stage: 'repairing',
      audit: { passed: false, issues: ['问题一'], body: '问题' },
      sessions: { builder: 'role-builder-idle', auditor: 'role-auditor-old' },
    });
    const orch3Prep = new RaceOrchestrator(host, [g3Prep]);
    // constructor 会剥离持久化的瞬态字段；运行时 preparingRoles 置入后必须拦截 overrideAudit
    g3Prep.preparingRoles = ['builder'];
    expect(() => orch3Prep.overrideAudit(g3Prep.id)).toThrow(RACE_OVERRIDE_BLOCKED_BY_REPAIR);
    expect(g3Prep.stage).toBe('repairing');

    // 4) resume() 遇到本进程仍在跑的阶段会话：保留 interrupted 与实时 stageAt，不双发也不清表针
    busySet.add('role-auditor-live');
    const prompts4: string[] = [];
    const errors4: string[] = [];
    const stageAt0 = Date.now() - 5000;
    const g4 = makeGroup({
      id: 'race-resume-live-1',
      stage: 'auditing',
      interrupted: true,
      sessions: { auditor: 'role-auditor-live' },
    });
    const orch4 = new RaceOrchestrator(
      {
        ...host,
        prompt: async (sid) => {
          prompts4.push(sid);
        },
        emit: (_id, e) => {
          if (e.type === 'race.error') errors4.push(e.message);
        },
      },
      [g4],
    );
    g4.stageAt = stageAt0;
    orch4.resume(g4.id);
    await flush();
    expect(prompts4).toHaveLength(0);
    expect(g4.interrupted).toBe(true);
    expect(g4.stageAt).toBe(stageAt0);
    expect(errors4[0]).toContain('回合在运行');

    // 5) runAuditing 在等待改动摘要 settle 窗期间被 cancel 后不再回滚 stage 或继续调用 ensureRole
    const spawns5: string[] = [];
    const g5 = makeGroup({
      id: 'race-audit-cancel-window',
      stage: 'building',
      sessions: { builder: 'role-builder-5' },
    });
    const orch5 = new RaceOrchestrator(
      {
        ...host,
        spawn: async (spec) => {
          spawns5.push(spec.role);
          return `role-${spec.role}-new`;
        },
        changesDigest: async () => {
          orch5.cancel(g5.id);
          return 'modified src/a.ts';
        },
      },
      [g5],
    );
    await (orch5 as unknown as { runAuditing(g: RaceGroup): Promise<void> }).runAuditing(g5);
    expect(g5.stage).toBe('done');
    expect(g5.outcome).toBe('aborted');
    expect(spawns5).toHaveLength(0);
  });

  it('T13 二审前置 changesDigest 窗口维护 preparingRoles：阻断误重入 resume，并支持换审计引擎安全切链', async () => {
    const events: Array<{ type: string; preparingRoles?: unknown }> = [];
    const prompts: string[] = [];
    const spawns: RaceSpawnSpec[] = [];
    const listeners = new Map<string, (stopReason: string) => void>();
    const digestResolvers: Array<(v: string) => void> = [];
    let spawnSeq = 0;
    const host: RaceSessionHost = {
      spawn: async (spec) => {
        spawns.push(spec);
        spawnSeq += 1;
        return `auditor-new-${spawnSeq}`;
      },
      prompt: async (sid) => {
        prompts.push(sid);
        listeners.get(sid)?.('end_turn');
      },
      cancelTurn: () => undefined,
      transcript: () => PASS_AUDIT,
      changesDigest: () => new Promise<string>((resolve) => digestResolvers.push(resolve)),
      onTurnEnded: (sid, cb) => {
        listeners.set(sid, cb as never);
        return () => listeners.delete(sid);
      },

      emit: (_id, e) => {
        events.push(e as unknown as { type: string; preparingRoles?: unknown });
      },
      persist: () => undefined,
    };

    // 1) 进入二审等待 changesDigest：g.preparingRoles 含 'auditor'，期间误调 resume 不双发，进入 prompt 前清空
    const g1 = makeGroup({
      id: 'race-prep-1',
      stage: 'repairing',
      repairRound: 1,
      sessions: { builder: 'role-builder-1', auditor: 'role-auditor-old' },
    });
    const orch1 = new RaceOrchestrator(host, [g1]);
    const runPromise1 = (orch1 as unknown as { runAuditing(g: RaceGroup): Promise<void> }).runAuditing(g1);
    await flush();

    expect(g1.stage).toBe('auditing');
    expect(g1.preparingRoles).toEqual(['auditor']);
    expect(events.some((e) => e.type === 'race.preparing' && Array.isArray(e.preparingRoles) && e.preparingRoles.includes('auditor'))).toBe(true);

    // 期间误调 resume：必须被 preparingRoles 门卫拦截，绝不拉起第二条 changesDigest/prompt
    orch1.resume(g1.id);
    await flush();
    expect(digestResolvers).toHaveLength(1);
    expect(prompts).toHaveLength(0);

    digestResolvers.shift()!('M src/a.ts (+1/-0)');
    await runPromise1;
    expect(g1.preparingRoles).toBeUndefined();
    expect(prompts).toEqual(['role-auditor-old']);
    expect(g1.stage).toBe('done');

    // 2) changesDigest 窗口内换审计引擎：作废旧链（旧链后落地不误清新一轮 preparingRoles）并按新引擎重跑
    digestResolvers.length = 0;
    prompts.length = 0;
    spawns.length = 0;
    const g2 = makeGroup({
      id: 'race-prep-2',
      stage: 'repairing',
      repairRound: 1,
      sessions: { builder: 'role-builder-2', auditor: 'role-auditor-old-2' },
    });
    const orch2 = new RaceOrchestrator(host, [g2]);
    const oldRun = (orch2 as unknown as { runAuditing(g: RaceGroup): Promise<void> }).runAuditing(g2);
    await flush();
    expect(digestResolvers).toHaveLength(1);
    expect(g2.preparingRoles).toEqual(['auditor']);

    orch2.updateRole(g2.id, 'auditor', { engine: 'kimi', modelId: 'k3' });
    await flush();
    // 新链已接管，此时 preparingRoles 仍包含新链的 'auditor'，并已打开第二条 changesDigest
    expect(digestResolvers).toHaveLength(2);
    expect(g2.preparingRoles).toEqual(['auditor']);

    // 旧链 changesDigest 先落盘：旧代链静默退出，绝不清空新链的 preparingRoles，也不发旧引擎 prompt
    digestResolvers[0]!('M src/stale.ts');
    await oldRun;
    expect(g2.preparingRoles).toEqual(['auditor']);
    expect(prompts).toHaveLength(0);

    // 新链 changesDigest 落盘：spawn 新引擎并完成二审
    digestResolvers[1]!('M src/new.ts');
    await flush();
    expect(g2.preparingRoles).toBeUndefined();
    expect(spawns.map((s) => s.engine)).toEqual(['kimi']);
    expect(prompts).toEqual(['auditor-new-1']);
    expect(g2.stage).toBe('done');
  });

  it('T14 修复预算耗尽进入 finish(undelivered) 时，自动 cancelTurn 仍解耦在跑的 builder/auditor 并保留后续 overrideAudit', async () => {
    const busySet = new Set<string>(['role-builder-live']);
    const cancels: string[] = [];
    const emitted: Array<{ type: string; delivered?: boolean }> = [];
    const listeners = new Map<string, (stopReason: string) => void>();
    const g = makeGroup({
      id: 'race-undelivered-stop-live',
      stage: 'building',
      repairRound: 3,
      maxRepairRounds: 3,
      sessions: {
        builder: 'role-builder-live',
        auditor: 'role-auditor-1',
      },
    });
    const host: RaceSessionHost = {
      spawn: async () => 'role-new',
      prompt: async (sid) => {
        if (sid === 'role-auditor-1') {
          listeners.get(sid)?.('end_turn');
        }
      },
      cancelTurn: (sid) => {
        // 核验 cancelTurn 触发在 race.done 清掉 bgDrain 之前：emit 尚未收到 race.done
        expect(emitted.some((e) => e.type === 'race.done')).toBe(false);
        expect(g.stage).toBe('done');
        cancels.push(sid);
        busySet.delete(sid);
      },
      isSessionBusy: (sid) => busySet.has(sid),
      transcript: () => '### 必须修复的问题\n1. 位置: src/a.ts:1 缺少方案主体实现；触发：执行主流程时缺少返回分支\nVERDICT: FAIL',
      changesDigest: async () => 'M src/shared/types.ts',
      onTurnEnded: (sid, cb) => {
        listeners.set(sid, cb as never);
        return () => listeners.delete(sid);
      },

      emit: (_raceId, event) => {
        emitted.push(event as { type: string; delivered?: boolean });
      },
      persist: () => undefined,
    };
    const orch = new RaceOrchestrator(host, [g]);

    await (orch as unknown as { runAuditing(group: RaceGroup): Promise<void> }).runAuditing(g);

    expect(g.stage).toBe('done');
    expect(g.outcome).toBe('undelivered');
    expect(g.delivered).toBe(false);
    expect(g.sessions.builder).toBe('role-builder-live');
    expect(cancels).toEqual(['role-builder-live']);
    expect(busySet.has('role-builder-live')).toBe(false);

    // 停掉残留执行者后，用户仍可从 undelivered 事后人工放行（overrideAudit）
    orch.overrideAudit(g.id);
    expect(g.outcome).toBe('overridden');
    expect(g.delivered).toBe(true);
    expect(g.auditOverridden).toBe(true);
  });

  it('T15 初审失败后调整 preJudge 引擎/模型 → 弃用旧会话、清停摆状态并自动重跑初审', async () => {
    const preRec = '## 推荐策略\nadoptA\n\n## 一句话结论\n新模型认为 A 更稳';
    const { host, spawns, prompts, cancels } = makeHarness({
      'role-spawned-1': [preRec],
    });
    const g = makeGroup({
      stage: 'judging',
      preJudgeMode: 'suggest',
      preJudgeSettled: true,
      roles: { ...ROLES, preJudge: { engine: 'codex', modelId: 'm' } },
      sessions: { racerA: 'ra', racerB: 'rb', preJudge: 'role-pre-old' },
      artifacts: { planA: 'plan-a', planB: 'plan-b', rebuttalA: 'reb-a', rebuttalB: 'reb-b' },
      finalPlan: undefined,
    });
    const orch = new RaceOrchestrator(host, [g]);

    orch.updateRole(g.id, 'preJudge', NEW_CFG);
    await flush();

    expect(cancels).toContain('role-pre-old');
    expect(g.roles.preJudge).toEqual(NEW_CFG);
    expect(g.sessions.preJudge).toBe('role-spawned-1');
    expect(spawns).toHaveLength(1);
    expect(spawns[0]).toMatchObject({ role: 'preJudge', engine: NEW_CFG.engine, modelId: NEW_CFG.modelId });
    expect(prompts.some((p) => p.sessionId === 'role-spawned-1')).toBe(true);
    expect(g.preJudgeRecommendation).toMatchObject({ strategy: 'adoptA', summary: '新模型认为 A 更稳' });
    expect(g.preJudgeSettled).toBe(true);
  }, 60000);

  it('T16 初审仅调思考档：停摆/失败时自动重跑，在飞时不打断；judging 之前或已采纳后只落配置', async () => {
    // 1. 失败停摆态改 effort → 复用原会话按新 effort 重跑
    const preRec = '## 推荐策略\nadoptB\n\n## 一句话结论\nB 更佳';
    const h1 = makeHarness({ 'role-pre-old': [preRec] });
    const gFailed = makeGroup({
      stage: 'judging',
      preJudgeMode: 'suggest',
      preJudgeSettled: true,
      roles: { ...ROLES, preJudge: { engine: 'kimi', modelId: 'k3', effort: 'high' } },
      sessions: { racerA: 'ra', racerB: 'rb', preJudge: 'role-pre-old' },
      artifacts: { planA: 'a', planB: 'b', rebuttalA: 'ra', rebuttalB: 'rb' },
      finalPlan: undefined,
    });
    new RaceOrchestrator(h1.host, [gFailed]).updateRole(gFailed.id, 'preJudge', { engine: 'kimi', modelId: 'k3', effort: 'max' });
    await flush();
    expect(h1.spawns).toHaveLength(0);
    expect(h1.prompts).toHaveLength(1);
    expect(gFailed.preJudgeRecommendation?.strategy).toBe('adoptB');

    // 2. 在飞态仅改 effort → 不打断
    const h2 = makeHarness({ 'role-pre-live': ['__HANG__'] });
    const gRunning = makeGroup({
      stage: 'judging',
      preJudgeMode: 'suggest',
      roles: { ...ROLES, preJudge: { engine: 'kimi', modelId: 'k3', effort: 'high' } },
      sessions: { racerA: 'ra', racerB: 'rb', preJudge: 'role-pre-live' },
      finalPlan: undefined,
    });
    const orch2 = new RaceOrchestrator(h2.host, [gRunning]);
    const inFlight = (orch2 as unknown as {
      runTurn: (group: RaceGroup, sid: string, text: string, cfg: RaceRoleConfig) => Promise<string>;
    }).runTurn(gRunning, 'role-pre-live', 'pre', ROLES.judge);
    inFlight.catch(() => undefined);
    h2.prompts.length = 0;
    orch2.updateRole(gRunning.id, 'preJudge', { engine: 'kimi', modelId: 'k3', effort: 'max' });
    await flush();
    expect(gRunning.roles.preJudge?.effort).toBe('max');
    expect(h2.spawns).toHaveLength(0);
    expect(h2.prompts).toHaveLength(0);
    orch2.cancel(gRunning.id);
    await inFlight.catch(() => undefined);

    // 3. planning 提前改 preJudge 或 judging 已采纳 → 只落配置不重跑
    const h3 = makeHarness({});
    const gPlan = makeGroup({
      stage: 'planning',
      preJudgeMode: 'suggest',
      roles: { ...ROLES, preJudge: { engine: 'codex', modelId: 'm' } },
      sessions: {},
      finalPlan: undefined,
    });
    new RaceOrchestrator(h3.host, [gPlan]).updateRole(gPlan.id, 'preJudge', NEW_CFG);
    await flush();
    expect(gPlan.roles.preJudge).toEqual(NEW_CFG);
    expect(h3.spawns).toHaveLength(0);
    expect(h3.prompts).toHaveLength(0);
  }, 60000);

  it('T17 审计期提前切换执行者引擎：解绑空闲旧会话并保留改动账本，审计 FAIL 后新执行者带最终方案上场', async () => {
    const failAudit = '### 必须修复的问题\n1. 位置: b.ts:1 补齐实现；触发：调用方执行时缺少返回分支\nVERDICT: FAIL';
    const digestCalls: string[] = [];
    const { host, spawns, prompts, cancels } = makeHarness({
      'role-auditor-old': ['__HANG__', PASS_AUDIT],
      'role-spawned-1': ['已按方案修复。\nREPAIR_DECISION: ACCEPT_ALL'],
    });
    const listeners = new Map<string, (stopReason: string) => void>();
    const origOnTurnEnded = host.onTurnEnded;
    host.onTurnEnded = (sid, cb, cmdId) => {
      listeners.set(sid, (reason) => cb(reason, undefined, false, undefined));
      return origOnTurnEnded(sid, cb, cmdId);
    };
    const origPrompt = host.prompt;
    let auditorTurnCount = 0;
    host.prompt = async (sid, text, effort, atts, echoId, cmdId) => {
      if (sid === 'role-auditor-old') {
        auditorTurnCount += 1;
        prompts.push({ sessionId: sid, text });
        if (auditorTurnCount === 1) return; // 首次审计保持在飞，等待测试中切 builder
        listeners.get(sid)?.('end_turn');
        return;
      }
      return origPrompt(sid, text, effort, atts, echoId, cmdId);
    };
    host.transcript = (sid) => (sid === 'role-auditor-old' ? (auditorTurnCount === 1 ? failAudit : PASS_AUDIT) : '已按方案修复。\nREPAIR_DECISION: ACCEPT_ALL');
    host.changesDigest = async (sid) => {
      digestCalls.push(sid);
      return `M ${sid}.ts (+2/-0)`;
    };
    const g = makeGroup({
      stage: 'auditing',
      sessions: { builder: 'role-builder-old', auditor: 'role-auditor-old' },
      builderPlanSessions: ['role-builder-old'],
      builderSessions: ['role-builder-old'],
    });
    const orch = new RaceOrchestrator(host, [g]);
    orch.resume(g.id);
    await flush();

    // 审计在飞时通过总控提前切换执行者引擎：不打断审计，但解绑空闲旧 builder 会话
    orch.updateRole(g.id, 'builder', NEW_CFG);
    await flush();
    expect(g.roles.builder).toEqual(NEW_CFG);
    expect(g.sessions.builder).toBeUndefined();
    expect(g.builderSessions).toEqual(['role-builder-old']);
    expect(cancels).toHaveLength(0);
    expect(spawns).toHaveLength(0);

    // 首次审计收笔 FAIL → 进入 repairing → 按新配置重建执行者并注入最终方案 + 前任改动摘要
    listeners.get('role-auditor-old')?.('end_turn');
    await flush();
    expect(spawns).toHaveLength(1);
    expect(spawns[0]).toMatchObject({ role: 'builder', engine: NEW_CFG.engine, modelId: NEW_CFG.modelId });
    const newBuilderPrompt = prompts.find((p) => p.sessionId === 'role-spawned-1')?.text ?? '';
    expect(newBuilderPrompt).toContain('【最终方案】');
    expect(newBuilderPrompt).toContain(FINAL_PLAN);
    expect(newBuilderPrompt).toContain('M role-builder-old.ts (+2/-0)');
    expect(digestCalls).toContain('role-builder-old');
    expect(digestCalls).toContain('role-spawned-1');
    expect(g.stage).toBe('done');
    expect(g.delivered).toBe(true);
  }, 60000);

  it('T18 resume 拉起的执行阶段中途换执行者引擎：立即换代接管且注入结构化交接包（含进度/改动/用户插话）', async () => {
    const { host, spawns, prompts, cancels } = makeHarness({
      'role-builder-old': ['__HANG__'],
      'role-spawned-1': ['已基于前任进度补完剩余改动。'],
      'role-auditor-old': [PASS_AUDIT],
    });
    const origTranscript = host.transcript;
    host.transcript = (sid) =>
      sid === 'role-builder-old' ? '已改完 a.ts，正准备处理 b.ts' : origTranscript(sid);
    host.steer = async () => true;
    host.hasMessageEcho = () => true;
    host.changesDigest = async (sid) => (sid === 'role-builder-old' ? 'M a.ts (+5/-1)' : 'M b.ts (+3/-0)');

    const g = makeGroup({
      stage: 'building',
      sessions: { builder: 'role-builder-old', auditor: 'role-auditor-old' },
      builderSessions: ['role-builder-old'],
    });
    const orch = new RaceOrchestrator(host, [g]);
    // 经 resume() 拉起 building（此时 runtime.resuming = true 且持续整个阶段链）
    orch.resume(g.id);
    await flush();

    // 用户中途发过一条插话（已被引擎消费并记录到 stageNotes）
    await orch.sendSteering(g.id, 'role-builder-old', '务必保持公共函数签名不变');

    // 执行中直接切换执行者引擎：即使 resuming=true 也必须立即生效，不得静默忽略
    orch.updateRole(g.id, 'builder', NEW_CFG);
    await flush();

    expect(cancels).toContain('role-builder-old');
    expect(spawns).toHaveLength(1);
    expect(spawns[0]).toMatchObject({ role: 'builder', engine: NEW_CFG.engine, modelId: NEW_CFG.modelId });
    const handoffPrompt = prompts.find((p) => p.sessionId === 'role-spawned-1')?.text ?? '';
    expect(handoffPrompt).toContain('接手纪律');
    expect(handoffPrompt).toContain('已改完 a.ts，正准备处理 b.ts');
    expect(handoffPrompt).toContain('务必保持公共函数签名不变');
    expect(handoffPrompt).toContain('M a.ts (+5/-1)');
    expect(handoffPrompt).toContain(FINAL_PLAN);
    expect(g.stage).toBe('done');
    expect(g.delivered).toBe(true);
  }, 60000);

  it('T19 执行失败后换执行者引擎：新执行者收到前任报错摘要与工作区改动交接包', async () => {
    const { host, prompts } = makeHarness({
      'role-spawned-1': ['已避开前任报错并完成实施。'],
      'role-auditor-old': [PASS_AUDIT],
    });
    host.changesDigest = async (sid) => (sid === 'role-builder-old' ? 'M partial.ts (+4/-0)' : '');
    const g = makeGroup({
      stage: 'building',
      interrupted: true,
      error: '模型上下文超限失败',
      sessions: { builder: 'role-builder-old', auditor: 'role-auditor-old' },
      builderSessions: ['role-builder-old'],
    });
    const orch = new RaceOrchestrator(host, [g]);

    orch.updateRole(g.id, 'builder', NEW_CFG);
    await flush();

    const handoffPrompt = prompts.find((p) => p.sessionId === 'role-spawned-1')?.text ?? '';
    expect(handoffPrompt).toContain('前任执行者异常失败退出');
    expect(handoffPrompt).toContain('模型上下文超限失败');
    expect(handoffPrompt).toContain('M partial.ts (+4/-0)');
    expect(handoffPrompt).toContain(FINAL_PLAN);
    expect(g.delivered).toBe(true);
  }, 60000);

  it('T20 审计期用户发过补充关注点后换审计员：新审计员独立重审并继承用户补充关注点', async () => {
    const { host, prompts } = makeHarness({
      'role-auditor-old': ['__HANG__'],
      'role-spawned-1': [PASS_AUDIT],
    });
    host.steer = async () => true;
    host.hasMessageEcho = () => true;
    const g = makeGroup({
      stage: 'auditing',
      sessions: { builder: 'role-builder-1', auditor: 'role-auditor-old' },
    });
    const orch = new RaceOrchestrator(host, [g]);
    orch.resume(g.id);
    await flush();

    await orch.sendSteering(g.id, 'role-auditor-old', '重点核查竞态取消路径');
    orch.updateRole(g.id, 'auditor', NEW_CFG);
    await flush();

    const newAuditPrompt = prompts.find((p) => p.sessionId === 'role-spawned-1')?.text ?? '';
    expect(newAuditPrompt).toContain('【用户补充审计关注点（请一并重点核查）】');
    expect(newAuditPrompt).toContain('重点核查竞态取消路径');
    expect(g.delivered).toBe(true);
  }, 60000);

  it('T21 P1-2：repairing 同批先 deferResume 换 auditor 再 revertBuilderChanges 换 builder，不抢先审计且干净回退后按新双角跑完', async () => {
    const newAuditorCfg: RaceRoleConfig = { engine: 'codex', modelId: 'gpt-auditor-new', effort: 'high' };
    const { host, spawns, prompts } = makeHarness({
      'role-spawned-1': ['REPAIR_DECISION: fixed\n已按审计清单完成干净重做。'],
      'role-spawned-2': [PASS_AUDIT],
    });
    const revertCalls: Array<{ parentSessionId?: string; builderIds: readonly string[]; cwd: string }> = [];
    host.revertBuilderSessions = async (parentSessionId, builderIds, cwd) => {
      revertCalls.push({ parentSessionId, builderIds, cwd });
      return { reverted: true, revertedFiles: ['src/foo.ts'] };
    };
    const g = makeGroup({
      stage: 'repairing',
      interrupted: true,
      repairRound: 1,
      maxRepairRounds: 3,
      audit: { passed: false, issues: ['修复逻辑缺边界校验'], body: 'FAIL' },
      repairHistory: [
        {
          round: 1,
          trigger: { passed: false, issues: ['修复逻辑缺边界校验'] },
          startedAt: 100,
          decision: 'accept_all',
          endedAt: 200,
          builderStartedFor: 'role-builder-old',
        },
      ],
      sessions: { builder: 'role-builder-old', auditor: 'role-auditor-old' },
      builderSessions: ['role-builder-old'],
    });
    const orch = new RaceOrchestrator(host, [g]);

    // Step 1: 先落盘新 auditor 并退役空闲旧会话，但不抢先 resume 拉起 auditing
    orch.updateRole(g.id, 'auditor', newAuditorCfg, { deferResume: true });
    expect(g.roles.auditor).toEqual(newAuditorCfg);
    expect(g.sessions.auditor).toBeUndefined();
    expect(g.stage).toBe('repairing');
    expect(spawns).toHaveLength(0);

    // Step 2: 紧接换 builder 并勾选清空回退 → 正常进入异步回退并统一由新 builder + 新 auditor 收尾
    orch.updateRole(g.id, 'builder', NEW_CFG, { revertBuilderChanges: true });
    await flush();

    expect(revertCalls).toHaveLength(1);
    expect(revertCalls[0]!.builderIds).toEqual(['role-builder-old']);
    expect(spawns).toHaveLength(2);
    expect(spawns[0]).toMatchObject({ role: 'builder', engine: NEW_CFG.engine, modelId: NEW_CFG.modelId });
    expect(spawns[1]).toMatchObject({ role: 'auditor', engine: newAuditorCfg.engine, modelId: newAuditorCfg.modelId });
    expect(prompts.some((p) => p.sessionId === 'role-spawned-1')).toBe(true);
    expect(prompts.some((p) => p.sessionId === 'role-spawned-2' && p.text.includes('VERDICT'))).toBe(true);
    expect(g.stage).toBe('done');
    expect(g.delivered).toBe(true);
  }, 60000);

  it('T22 R4 P1-4：repairing 刚推进到 auditing 后到达的 updateRole(auditor, { deferResume: true }) 必须忽略 deferResume 并热切审计员', async () => {
    const newAuditorCfg: RaceRoleConfig = { engine: 'codex', modelId: 'gpt-auditor-hot', effort: 'high' };
    const { host, spawns, prompts, cancels } = makeHarness({
      'role-auditor-old': ['__HANG__'],
      'role-spawned-1': [PASS_AUDIT],
    });
    const g = makeGroup({
      stage: 'auditing',
      sessions: { builder: 'role-builder-old', auditor: 'role-auditor-old' },
    });
    const orch = new RaceOrchestrator(host, [g]);
    orch.resume(g.id);
    await flush();

    // 模拟前端在 repairing 发出的 deferResume 请求到达时，主进程已推进至 auditing 且旧审计员在跑
    orch.updateRole(g.id, 'auditor', newAuditorCfg, { deferResume: true });
    await flush();

    expect(cancels).toContain('role-auditor-old');
    expect(spawns).toHaveLength(1);
    expect(spawns[0]).toMatchObject({ role: 'auditor', engine: 'codex', modelId: 'gpt-auditor-hot' });
    expect(prompts.some((p) => p.sessionId === 'role-spawned-1' && p.text.includes('VERDICT'))).toBe(true);
    expect(g.stage).toBe('done');
    expect(g.delivered).toBe(true);
  }, 60000);

  it('T23 R5 P1-4：retryRacer 补齐 planning 经 advanceIfChainDead 推进 rebuttal 失败时必须被 safe() 捕获，不产生 unhandledRejection 且可继续 resume()', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const listeners = new Map<string, (stopReason: string) => void>();
      const transcripts = new Map<string, string>();
      let rebuttalShouldFail = true;
      let seq = 0;
      const host: RaceSessionHost = {
        spawn: async (spec) => {
          seq += 1;
          return `s-${spec.role}-${seq}`;
        },
        prompt: async (sessionId, text) => {
          if (rebuttalShouldFail && (text.includes('反驳') || text.includes('继续'))) {
            throw new Error('rebuttal_network_down');
          }
          transcripts.set(sessionId, text.includes('反驳') ? '## ⚔ 反驳\nOK' : '## 方案\nOK');
          listeners.get(sessionId)?.('end_turn');
        },
        cancelTurn: () => undefined,
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        changesDigest: async () => 'M a.ts (+1/-1)',
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb as never);
          return () => listeners.delete(sessionId);
        },
        emit: () => undefined,
        persist: () => undefined,
      };
      const g = makeGroup({
        stage: 'planning',
        interrupted: true,
        error: 'racerA failed earlier',
        sessions: { racerB: 's-racerB-init' },
        artifacts: { planB: '## 方案 B\nOK' },
      });
      const orch = new RaceOrchestrator(host, [g], { retryBackoffBaseMs: 1 });

      // retryRacer 补齐 planA → advanceIfChainDead 启动 runRebuttal → 首轮反驳全量重试仍失败
      orch.retryRacer(g.id, 'racerA');
      await new Promise<void>((r) => setTimeout(r, 50));
      await flush();

      expect(unhandled).toHaveLength(0);
      expect(g.stage).toBe('rebuttal');
      expect(g.interrupted).toBe(true);
      expect(g.error).toBeTruthy();

      // chainActive 已清零，resume() 能正常接续跑完反驳并进入 judging
      rebuttalShouldFail = false;
      orch.resume(g.id);
      await flush();

      expect(unhandled).toHaveLength(0);
      expect(g.stage).toBe('judging');
      expect(g.interrupted).toBe(false);
      expect(g.error).toBeUndefined();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  }, 60000);

  it('T24 R5 P1-1 路径 C：retryRacer 正在 spawn M1 时 updateRole(racerA, M2) 必须跳过未绑定 M1 并以 M2 跑完推进', async () => {
    let releaseM1Spawn: (() => void) | undefined;
    const listeners = new Map<string, (stopReason: string) => void>();
    const transcripts = new Map<string, string>();
    const spawns: RaceSpawnSpec[] = [];
    const prompts: Array<{ sessionId: string; text: string }> = [];
    const host: RaceSessionHost = {
      spawn: async (spec) => {
        spawns.push(spec);
        const sid = `s-${spec.role}-${spec.modelId}-${spawns.length}`;
        if (spec.role === 'racerA' && spec.modelId === 'm') {
          await new Promise<void>((r) => {
            releaseM1Spawn = r;
          });
        }
        return sid;
      },
      prompt: async (sessionId, text) => {
        prompts.push({ sessionId, text });
        transcripts.set(sessionId, text.includes('反驳') ? '## ⚔ 反驳\nOK' : '## 方案\nOK');
        listeners.get(sessionId)?.('end_turn');
      },
      cancelTurn: () => undefined,
      transcript: (sessionId) => transcripts.get(sessionId) ?? '',
      changesDigest: async () => 'M a.ts (+1/-1)',
      onTurnEnded: (sessionId, cb) => {
        listeners.set(sessionId, cb as never);
        return () => listeners.delete(sessionId);
      },
      emit: () => undefined,
      persist: () => undefined,
    };
    const g = makeGroup({
      stage: 'planning',
      interrupted: true,
      error: 'racerA failed',
      sessions: { racerB: 's-racerB-init' },
      artifacts: { planB: '## 方案 B\nOK' },
    });
    const orch = new RaceOrchestrator(host, [g]);

    orch.retryRacer(g.id, 'racerA');
    await new Promise<void>((r) => setTimeout(r, 10));
    expect(releaseM1Spawn).toBeDefined();

    // M1 尚在 spawn 时换配 M2，再释放 M1
    orch.updateRole(g.id, 'racerA', { engine: 'kimi', modelId: 'k3-m2', effort: 'high' });
    releaseM1Spawn!();
    await flush();

    // 旧 M1 会话绝不能被发题或绑定
    expect(prompts.some((p) => p.sessionId.includes('-m-'))).toBe(false);
    expect(g.sessions.racerA).toContain('k3-m2');
    expect(g.stage).toBe('judging');
    expect(g.artifacts?.planA).toBeTruthy();
    expect(g.artifacts?.rebuttalA).toBeTruthy();
  }, 60000);

  it('T25 R6 P1-1：runPlanning spawn 期仅改 effort / 直调 retryRacer / 快切 M1→M2→M1 均只发单次 prompt，绝不撞 AUTOMATED_PROMPT_BLOCKED', async () => {
    // 1) spawn 期仅改 effort：不拉起重复 retryRacer，单次 prompt 生效新 effort
    {
      let releaseA: (() => void) | undefined;
      const listeners = new Map<string, (stopReason: string) => void>();
      const transcripts = new Map<string, string>();
      const busy = new Set<string>();
      const prompts: Array<{ sessionId: string; text: string; effort?: string }> = [];
      let seq = 0;
      // 裁判回合闸门：CI 满载时固定 40ms 等待会被拉长，赛程一路推进到 rebuttal，
      // `stage === 'judging'` 变成负载假红（macos/windows 实测）。首个非选手 prompt
      // （= 裁判）挂住不返回，赛程就停在 judging，本块断言不再与推进速度赛跑。
      let raceRef: RaceGroup | undefined;
      const { promise: judgeGate } = Promise.withResolvers<void>(); // 永不 resolve：闸门常闭
      const host: RaceSessionHost = {
        spawn: async (spec) => {
          seq += 1;
          const sid = `e-${spec.role}-${seq}`;
          if (spec.role === 'racerA') {
            await new Promise<void>((r) => {
              releaseA = r;
            });
          }
          return sid;
        },
        prompt: async (sessionId, text, effort) => {
          if (busy.has(sessionId)) throw new Error(AUTOMATED_PROMPT_BLOCKED);
          busy.add(sessionId);
          prompts.push({ sessionId, text, effort });
          const isRacer = sessionId === raceRef?.sessions.racerA || sessionId === raceRef?.sessions.racerB;
          if (raceRef && !isRacer) await judgeGate; // 裁判回合常闭：赛程停在 judging，不随负载往后跑
          await new Promise<void>((r) => setTimeout(r, 5));
          transcripts.set(sessionId, text.includes('反驳') ? '## ⚔ 反驳\nOK' : '## 方案\nOK');
          busy.delete(sessionId);
          listeners.get(sessionId)?.('end_turn');
        },
        cancelTurn: () => undefined,
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        changesDigest: async () => 'M a.ts (+1/-1)',
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb as never);
          return () => listeners.delete(sessionId);
        },
        emit: () => undefined,
        persist: () => undefined,
      };
      const orch = new RaceOrchestrator(host, []);
      const g = orch.create({ prompt: 'spawn改effort', cwd: '/tmp/repo', roles: ROLES, preJudgeMode: 'off' });
      raceRef = g;
      await new Promise<void>((r) => setTimeout(r, 10));
      expect(releaseA).toBeDefined();

      orch.updateRole(g.id, 'racerA', { engine: 'codex', modelId: 'm', effort: 'max' });
      releaseA!();
      // 条件轮询取代固定 40ms 等待：等到赛程进 judging（裁判回合被闸门挂住，不会再往后跑），
      // 这样既不会因负载过慢停在 planning，也不会因负载过快冲进 rebuttal。
      for (let i = 0; i < 200 && g.stage !== 'judging'; i += 1) {
        await new Promise<void>((r) => setTimeout(r, 5));
      }
      await flush();

      const planPromptsA = prompts.filter((p) => p.sessionId === g.sessions.racerA && p.text.includes('独立产出'));
      expect(planPromptsA).toHaveLength(1);
      expect(planPromptsA[0]?.effort).toBe('max');
      expect(g.stage).toBe('judging');
      expect(g.interrupted).toBeFalsy();
    }

    // 2) spawn 期直调 retryRacer 与快切 M1→M2→M1：由令牌接管，绝不与主链双发 prompt
    {
      let releaseA: (() => void) | undefined;
      const listeners = new Map<string, (stopReason: string) => void>();
      const transcripts = new Map<string, string>();
      const busy = new Set<string>();
      const prompts: Array<{ sessionId: string; text: string }> = [];
      let seq = 0;
      const host: RaceSessionHost = {
        spawn: async (spec) => {
          seq += 1;
          const sid = `m-${spec.role}-${spec.modelId}-${seq}`;
          if (spec.role === 'racerA' && spec.modelId === 'm') {
            await new Promise<void>((r) => {
              releaseA = r;
            });
          }
          return sid;
        },
        prompt: async (sessionId, text) => {
          if (busy.has(sessionId)) throw new Error(AUTOMATED_PROMPT_BLOCKED);
          busy.add(sessionId);
          prompts.push({ sessionId, text });
          await new Promise<void>((r) => setTimeout(r, 5));
          transcripts.set(sessionId, text.includes('反驳') ? '## ⚔ 反驳\nOK' : '## 方案\nOK');
          busy.delete(sessionId);
          listeners.get(sessionId)?.('end_turn');
        },
        cancelTurn: () => undefined,
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        changesDigest: async () => 'M a.ts (+1/-1)',
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb as never);
          return () => listeners.delete(sessionId);
        },
        emit: () => undefined,
        persist: () => undefined,
      };
      const orch = new RaceOrchestrator(host, []);
      const g = orch.create({ prompt: 'spawn快切M1M2M1', cwd: '/tmp/repo', roles: ROLES, preJudgeMode: 'off' });
      await new Promise<void>((r) => setTimeout(r, 10));
      expect(releaseA).toBeDefined();

      // 直调 retryRacer 后再快切 M2 → 切回 M1（复用原 M1 inflightSpawns）
      orch.retryRacer(g.id, 'racerA');
      orch.updateRole(g.id, 'racerA', { engine: 'kimi', modelId: 'm2' });
      orch.updateRole(g.id, 'racerA', { engine: 'codex', modelId: 'm' });
      releaseA!();
      await new Promise<void>((r) => setTimeout(r, 50));
      await flush();

      const planPromptsA = prompts.filter((p) => p.sessionId === g.sessions.racerA && p.text.includes('独立产出'));
      expect(planPromptsA).toHaveLength(1);
      expect(g.stage).toBe('judging');
      expect(g.interrupted).toBeFalsy();
      expect(g.error).toBeUndefined();
    }
  }, 60000);

  it('T26 R6 P1-2：runPlanning 中过期换模选手或已剔除选手的 spawn 失败绝不拉垮其余健康选手', async () => {
    let rejectOldB: ((err: Error) => void) | undefined;
    let rejectElimC: ((err: Error) => void) | undefined;
    const listeners = new Map<string, (stopReason: string) => void>();
    const transcripts = new Map<string, string>();
    let seq = 0;
    const host: RaceSessionHost = {
      spawn: async (spec) => {
        seq += 1;
        if (spec.role === 'racerB' && spec.modelId === 'm') {
          return await new Promise<string>((_res, rej) => {
            rejectOldB = rej;
          });
        }
        if (spec.role === 'racerC') {
          return await new Promise<string>((_res, rej) => {
            rejectElimC = rej;
          });
        }
        return `ok-${spec.role}-${spec.modelId}-${seq}`;
      },
      prompt: async (sessionId, text) => {
        transcripts.set(sessionId, text.includes('反驳') ? '## ⚔ 反驳\nOK' : '## 方案\nOK');
        listeners.get(sessionId)?.('end_turn');
      },
      cancelTurn: () => undefined,
      transcript: (sessionId) => transcripts.get(sessionId) ?? '',
      changesDigest: async () => 'M a.ts (+1/-1)',
      onTurnEnded: (sessionId, cb) => {
        listeners.set(sessionId, cb as never);
        return () => listeners.delete(sessionId);
      },
      emit: () => undefined,
      persist: () => undefined,
    };
    const roles3: RaceRoleConfigs = { ...ROLES, racerC: { engine: 'codex', modelId: 'm-c' } };
    const orch = new RaceOrchestrator(host, []);
    const g = orch.create({ prompt: '单泳道spawn隔离', cwd: '/tmp/repo', roles: roles3, preJudgeMode: 'off' });
    await new Promise<void>((r) => setTimeout(r, 10));
    expect(rejectOldB).toBeDefined();
    expect(rejectElimC).toBeDefined();
    // 健康选手 A 无需等待 B/C 的挂起 spawn，已经先产出 planA
    expect(g.artifacts?.planA).toBeTruthy();

    // 换配 B 到健康模型 M2、剔除 C，再让旧 B(M1) 与已剔除 C 的 spawn 报错
    orch.updateRole(g.id, 'racerB', { engine: 'kimi', modelId: 'k3-healthy' });
    orch.eliminateRacer(g.id, 'racerC');
    rejectOldB!(new Error('old_b_cli_missing'));
    rejectElimC!(new Error('eliminated_c_timeout'));
    await flush();

    expect(g.stage).toBe('judging');
    expect(g.interrupted).toBeFalsy();
    expect(g.error).toBeUndefined();
    expect(g.artifacts?.planA).toBeTruthy();
    expect(g.artifacts?.planB).toBeTruthy();
  }, 60000);

  it('T27 R6 P1-4 & P2-1：auditing/building/repairing 同代会话被外部删除或配对角色忙切模不僵尸停摆；changesDigest 准备期 builder 忙时切 auditor 退役旧空闲会话', async () => {
    // 1) building 回合进行中被外部 dropSession 删除 → 收敛为 interrupted + error，resume() 可重建并交付
    {
      const listeners = new Map<string, (stopReason: string) => void>();
      const transcripts = new Map<string, string>();
      let firstBuild = true;
      let seq = 0;
      const host: RaceSessionHost = {
        spawn: async (spec) => {
          seq += 1;
          return `b-${spec.role}-${seq}`;
        },
        prompt: async (sessionId, text) => {
          if (firstBuild && !text.includes('VERDICT')) {
            firstBuild = false;
            return; // 挂起等待 dropSession
          }
          transcripts.set(sessionId, text.includes('VERDICT') ? PASS_AUDIT : '已按方案实施完毕。');
          listeners.get(sessionId)?.('end_turn');
        },
        cancelTurn: () => undefined,
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        changesDigest: async () => 'M a.ts (+1/-1)',
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb as never);
          return () => listeners.delete(sessionId);
        },
        emit: () => undefined,
        persist: () => undefined,
      };
      const g = makeGroup({ stage: 'building', sessions: { builder: 'b-init-1' } });
      const orch = new RaceOrchestrator(host, [g]);
      orch.resume(g.id);
      await flush();

      orch.dropSession('b-init-1');
      await flush();

      expect(g.stage).toBe('building');
      expect(g.sessions.builder).toBeUndefined();
      expect(g.interrupted).toBe(true);
      expect(g.error).toBeTruthy();

      orch.resume(g.id);
      await flush();
      expect(g.stage).toBe('done');
      expect(g.delivered).toBe(true);
    }

    // 2) R6 P2-1：auditing 的 changesDigest 准备期（g.sessions.auditor 为上一轮空闲旧会话）且 builder 仍忙时切换 auditor 引擎 → 退役旧空闲会话并按新配置重建
    {
      let releaseDigest: (() => void) | undefined;
      const listeners = new Map<string, (stopReason: string) => void>();
      const transcripts = new Map<string, string>();
      const spawns: RaceSpawnSpec[] = [];
      let seq = 0;
      const host: RaceSessionHost = {
        isSessionBusy: (sid) => sid === 'b-busy-tail',
        spawn: async (spec) => {
          spawns.push(spec);
          seq += 1;
          return `aud-new-${spec.modelId}-${seq}`;
        },
        prompt: async (sessionId) => {
          transcripts.set(sessionId, PASS_AUDIT);
          listeners.get(sessionId)?.('end_turn');
        },
        cancelTurn: () => undefined,
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        changesDigest: async () => {
          await new Promise<void>((r) => {
            releaseDigest = r;
          });
          return 'M a.ts (+2/-1)';
        },
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb as never);
          return () => listeners.delete(sessionId);
        },
        emit: () => undefined,
        persist: () => undefined,
      };
      const g = makeGroup({
        stage: 'auditing',
        sessions: { builder: 'b-busy-tail', auditor: 'aud-old-idle' },
      });
      const orch = new RaceOrchestrator(host, [g]);
      orch.resume(g.id);
      await new Promise<void>((r) => setTimeout(r, 10));
      expect(releaseDigest).toBeDefined();
      expect(g.preparingRoles).toContain('auditor');

      // builder 仍解耦在忙时切换 auditor 模型：旧空闲会话必须被退役，随后 changesDigest 返回时用新配置重建
      orch.updateRole(g.id, 'auditor', { engine: 'kimi', modelId: 'k3-auditor', effort: 'high' });
      expect(g.sessions.auditor).toBeUndefined();

      releaseDigest!();
      await flush();

      expect(spawns).toHaveLength(1);
      expect(spawns[0]).toMatchObject({ role: 'auditor', engine: 'kimi', modelId: 'k3-auditor' });
      expect(g.stage).toBe('done');
      expect(g.delivered).toBe(true);
    }

    // 3) R6 P1-4 通路 A：repairing 正在 spawn builder(M1) 且 auditor 解耦在忙时 updateRole('builder', M2) → 不僵尸停摆，收敛为 interrupted + error
    {
      let releaseOldBuilderSpawn: (() => void) | undefined;
      const listeners = new Map<string, (stopReason: string) => void>();
      const transcripts = new Map<string, string>();
      let auditorBusy = true;
      let seq = 0;
      const host: RaceSessionHost = {
        isSessionBusy: (sid) => auditorBusy && sid === 'aud-busy-tail',
        spawn: async (spec) => {
          seq += 1;
          const sid = `rep-${spec.role}-${spec.modelId}-${seq}`;
          if (spec.role === 'builder' && spec.modelId === 'm') {
            await new Promise<void>((r) => {
              releaseOldBuilderSpawn = r;
            });
          }
          return sid;
        },
        prompt: async (sessionId, text) => {
          transcripts.set(sessionId, text.includes('VERDICT') ? PASS_AUDIT : 'REPAIR_DECISION: fixed\n已修复。');
          listeners.get(sessionId)?.('end_turn');
        },
        cancelTurn: () => undefined,
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        changesDigest: async () => 'M a.ts (+1/-1)',
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb as never);
          return () => listeners.delete(sessionId);
        },
        emit: () => undefined,
        persist: () => undefined,
      };
      const g = makeGroup({
        stage: 'repairing',
        repairRound: 1,
        maxRepairRounds: 3,
        audit: { passed: false, issues: ['修边界'] },
        repairHistory: [{ round: 1, trigger: { passed: false, issues: ['修边界'] }, startedAt: 100 }],
        sessions: { auditor: 'aud-busy-tail' },
      });
      const orch = new RaceOrchestrator(host, [g]);
      orch.resume(g.id, { forceTakeover: true });
      await new Promise<void>((r) => setTimeout(r, 10));
      expect(releaseOldBuilderSpawn).toBeDefined();

      // auditor 解耦忙碌期间切换 builder 模型 → 不递增 generation 也不调 resume
      orch.updateRole(g.id, 'builder', { engine: 'kimi', modelId: 'k3-b2', effort: 'high' });
      releaseOldBuilderSpawn!();
      await flush();

      // 绝不僵尸死锁：收敛为 interrupted + error
      expect(g.stage).toBe('repairing');
      expect(g.interrupted).toBe(true);
      expect(g.error).toBeTruthy();

      // auditor 尾流结束后用户点继续 → 以新配置 k3-b2 跑完修复并通过审计交付
      auditorBusy = false;
      orch.resume(g.id);
      await flush();
      expect(g.sessions.builder).toContain('k3-b2');
      expect(g.stage).toBe('done');
      expect(g.delivered).toBe(true);
    }
  }, 60000);

  it('T28 R7 P1-2 / P1-3 / P2-2：retryRacer 退避窗改 effort 不僵尸停摆；runBuilding/runRepairTurn 预检期挂 preparingRoles 拦并发 resume；retryRacer 中途 dropSession 不僵尸', async () => {
    // 1) R7 P1-2：applyRaceRetryRacer 进入 waitRetry 退避窗期间仅调 effort → 唤醒退避并以新令牌接管跑完推进（绝不僵尸死锁）
    {
      const listeners = new Map<string, (stopReason: string) => void>();
      const transcripts = new Map<string, string>();
      const prompts: Array<{ sessionId: string; text: string; effort?: string }> = [];
      let failFirstA = true;
      let seq = 0;
      const host: RaceSessionHost = {
        spawn: async (spec) => {
          seq += 1;
          return `wr-${spec.role}-${seq}`;
        },
        prompt: async (sessionId, text, effort) => {
          prompts.push({ sessionId, text, effort });
          if (failFirstA && sessionId.includes('racerA') && text.includes('独立产出')) {
            failFirstA = false;
            throw new Error('transient_network_503');
          }
          transcripts.set(sessionId, text.includes('反驳') ? '## ⚔ 反驳\nOK' : '## 方案\nOK');
          listeners.get(sessionId)?.('end_turn');
        },
        cancelTurn: () => undefined,
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        changesDigest: async () => 'M a.ts (+1/-1)',
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb as never);
          return () => listeners.delete(sessionId);
        },
        emit: () => undefined,
        persist: () => undefined,
      };
      const g = makeGroup({
        stage: 'planning',
        interrupted: true,
        error: 'racerA failed earlier',
        sessions: { racerB: 'wr-racerB-init' },
        artifacts: { planB: '## 方案 B\nOK' },
      });
      // 长退避窗（5s），确保 updateRole 稳定命中 waitRetry 窗口
      const orch = new RaceOrchestrator(host, [g], { retryBackoffBaseMs: 5_000 });
      orch.retryRacer(g.id, 'racerA');
      await new Promise<void>((r) => setTimeout(r, 15));
      expect(prompts).toHaveLength(1);
      expect(g.artifacts?.planA).toBeUndefined();

      // 退避窗内仅修改 effort → 必须接管重跑并推进到 judging
      orch.updateRole(g.id, 'racerA', { engine: 'codex', modelId: 'm', effort: 'max' });
      await new Promise<void>((r) => setTimeout(r, 30));
      await flush();

      expect(g.stage).toBe('judging');
      expect(g.artifacts?.planA).toBeTruthy();
      expect(g.interrupted).toBeFalsy();
      expect(prompts.some((p) => p.effort === 'max' && p.text.includes('独立产出'))).toBe(true);
    }

    // 2) R7 P1-3：finalize → runBuilding 建会话/handoff 预检期挂 preparingRoles('builder')，并发普通 resume() 被拦且不双发 prompt
    {
      let releaseBuilderSpawn: (() => void) | undefined;
      const listeners = new Map<string, (stopReason: string) => void>();
      const transcripts = new Map<string, string>();
      const busy = new Set<string>();
      const prompts: Array<{ sessionId: string; text: string; effort?: string }> = [];
      let seq = 0;
      const host: RaceSessionHost = {
        spawn: async (spec) => {
          seq += 1;
          const sid = `bld-prep-${spec.role}-${seq}`;
          if (spec.role === 'builder') {
            await new Promise<void>((r) => {
              releaseBuilderSpawn = r;
            });
          }
          return sid;
        },
        prompt: async (sessionId, text, effort) => {
          if (busy.has(sessionId)) throw new Error(AUTOMATED_PROMPT_BLOCKED);
          busy.add(sessionId);
          prompts.push({ sessionId, text, effort });
          await new Promise<void>((r) => setTimeout(r, 5));
          transcripts.set(sessionId, text.includes('VERDICT') ? PASS_AUDIT : '已按方案实施完毕。');
          busy.delete(sessionId);
          listeners.get(sessionId)?.('end_turn');
        },
        cancelTurn: () => undefined,
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        changesDigest: async () => 'M a.ts (+2/-1)',
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb as never);
          return () => listeners.delete(sessionId);
        },
        emit: () => undefined,
        persist: () => undefined,
      };
      const validFinalPlan = [
        '## 目标',
        '完整可审计的最终实施方案，明确列出受影响文件、关键修改步骤与回归验证方法，避免占位符被拦截。',
        '## 修改步骤',
        '1. 修改 src/main/race/RaceOrchestrator.ts，在 runBuilding 与 runRepairTurn 预检期维护 preparingRoles 锁。',
        '2. 修改 src/main/race/raceRoleSupport.ts，同步拆分 builder 的 sessionBusy 与 running 判据。',
        '## 验收标准',
        '全部赛马定向单测与静态门禁通过，构建成功。',
      ].join('\n');
      const g = makeGroup({
        stage: 'judging',
        adopt: { strategy: 'adoptA' },
        finalPlan: validFinalPlan,
        finalPlanVersion: 1,
        sessions: { racerA: 's-a', racerB: 's-b', judge: 's-j' },
      });
      const orch = new RaceOrchestrator(host, [g]);
      orch.finalize(g.id);
      await new Promise<void>((r) => setTimeout(r, 10));
      expect(releaseBuilderSpawn).toBeDefined();
      expect(g.preparingRoles).toContain('builder');

      // 预检期并发到达普通 resume() 且仅调 builder effort → 必须拦截 resume 不双发，且新 effort 在本回合生效
      orch.resume(g.id);
      orch.updateRole(g.id, 'builder', { engine: 'codex', modelId: 'm', effort: 'high' });
      releaseBuilderSpawn!();
      await new Promise<void>((r) => setTimeout(r, 40));
      await flush();

      const buildPrompts = prompts.filter((p) => !p.text.includes('VERDICT'));
      expect(buildPrompts).toHaveLength(1);
      expect(buildPrompts[0]?.effort).toBe('high');
      expect(g.stage).toBe('done');
      expect(g.delivered).toBe(true);
      expect(g.interrupted).toBeFalsy();
    }

    // 3) R7 P2-2：单泳道 retryRacer（chainActive === false）进行中被外部 dropSession 删除 → 收敛为 interrupted + error，绝不僵尸
    {
      const listeners = new Map<string, (stopReason: string) => void>();
      const transcripts = new Map<string, string>();
      let hangFirst = true;
      let seq = 0;
      const host: RaceSessionHost = {
        spawn: async (spec) => {
          seq += 1;
          return `dr-${spec.role}-${seq}`;
        },
        prompt: async (sessionId, text) => {
          if (hangFirst && sessionId.includes('racerA')) {
            hangFirst = false;
            return;
          }
          transcripts.set(sessionId, text.includes('反驳') ? '## ⚔ 反驳\nOK' : '## 方案\nOK');
          listeners.get(sessionId)?.('end_turn');
        },
        cancelTurn: () => undefined,
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        changesDigest: async () => 'M a.ts (+1/-1)',
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb as never);
          return () => listeners.delete(sessionId);
        },
        emit: () => undefined,
        persist: () => undefined,
      };
      const g = makeGroup({
        stage: 'planning',
        interrupted: true,
        error: 'racerA failed',
        sessions: { racerB: 'dr-racerB-init' },
        artifacts: { planB: '## 方案 B\nOK' },
      });
      const orch = new RaceOrchestrator(host, [g]);
      orch.retryRacer(g.id, 'racerA');
      await flush();
      const activeSid = g.sessions.racerA!;
      expect(activeSid).toBeTruthy();

      orch.dropSession(activeSid);
      await flush();

      expect(g.sessions.racerA).toBeUndefined();
      expect(g.interrupted).toBe(true);
      expect(g.error).toBeTruthy();

      // 用户点继续或重试可恢复跑完
      orch.retryRacer(g.id, 'racerA');
      await flush();
      expect(g.stage).toBe('judging');
      expect(g.interrupted).toBeFalsy();
    }
  }, 60000);

  it('T29 R8 P1-4 / P2-2 / P2-3：repairing builder 预检期改 auditor 不击穿锁误发 forceTakeover；dsh builder 预检期改 preset 正常换新 preset；同步 cancelTurn 不误把 supersede 洗成 user-abort', async () => {
    // 1) R8 P1-4：repairing 处于 runRepairTurn 的 preparingRoles('builder') 窗口时，单改 auditor（effort 或模型）必须避让，不得 forceTakeover 击穿预检锁
    {
      let releaseBuilderSpawn: (() => void) | undefined;
      const listeners = new Map<string, (stopReason: string) => void>();
      const transcripts = new Map<string, string>();
      const spawns: RaceSpawnSpec[] = [];
      let seq = 0;
      const host: RaceSessionHost = {
        spawn: async (spec) => {
          spawns.push(spec);
          seq += 1;
          const sid = `p14-${spec.role}-${spec.modelId}-${seq}`;
          if (spec.role === 'builder') {
            await new Promise<void>((r) => {
              releaseBuilderSpawn = r;
            });
          }
          return sid;
        },
        prompt: async (sessionId, text) => {
          transcripts.set(sessionId, text.includes('VERDICT') ? PASS_AUDIT : 'REPAIR_DECISION: fixed\n已修复。');
          listeners.get(sessionId)?.('end_turn');
        },
        cancelTurn: () => undefined,
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        changesDigest: async () => 'M a.ts (+2/-1)',
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb as never);
          return () => listeners.delete(sessionId);
        },
        emit: () => undefined,
        persist: () => undefined,
      };
      const g = makeGroup({
        stage: 'repairing',
        repairRound: 1,
        maxRepairRounds: 3,
        audit: { passed: false, issues: ['修边界'] },
        repairHistory: [{ round: 1, trigger: { passed: false, issues: ['修边界'] }, startedAt: 100 }],
        sessions: { auditor: 'aud-old-1' },
      });
      const orch = new RaceOrchestrator(host, [g]);
      orch.resume(g.id, { forceTakeover: true });
      await new Promise<void>((r) => setTimeout(r, 10));
      expect(releaseBuilderSpawn).toBeDefined();
      expect(g.preparingRoles).toContain('builder');

      // builder 预检期间仅单改 auditor 模型：必须避让 builder 预检锁，只退役旧空闲 auditor，不触发 forceTakeover
      orch.updateRole(g.id, 'auditor', { engine: 'kimi', modelId: 'k3-aud-new', effort: 'high' });
      expect(g.preparingRoles).toContain('builder');
      expect(g.sessions.auditor).toBeUndefined();
      expect(spawns.filter((s) => s.role === 'builder')).toHaveLength(1);

      releaseBuilderSpawn!();
      await flush();

      expect(spawns.filter((s) => s.role === 'builder')).toHaveLength(1);
      expect(spawns.find((s) => s.role === 'auditor')?.modelId).toBe('k3-aud-new');
      expect(g.stage).toBe('done');
      expect(g.delivered).toBe(true);
    }

    // 2) R8 P2-2：dsh builder 在 spawn 预检期仅改 agentPreset（minimal → standard）→ 正常重建新 preset 并跑通，不触发 roleSessionLostError
    {
      let releaseMinimalSpawn: (() => void) | undefined;
      const listeners = new Map<string, (stopReason: string) => void>();
      const transcripts = new Map<string, string>();
      const spawns: RaceSpawnSpec[] = [];
      let seq = 0;
      const host: RaceSessionHost = {
        spawn: async (spec) => {
          spawns.push(spec);
          seq += 1;
          const sid = `dsh-${spec.role}-${spec.agentPreset ?? 'none'}-${seq}`;
          if (spec.role === 'builder' && spec.agentPreset === 'minimal') {
            await new Promise<void>((r) => {
              releaseMinimalSpawn = r;
            });
          }
          return sid;
        },
        prompt: async (sessionId, text) => {
          transcripts.set(sessionId, text.includes('VERDICT') ? PASS_AUDIT : '已按方案完成实施。');
          listeners.get(sessionId)?.('end_turn');
        },
        cancelTurn: () => undefined,
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        changesDigest: async () => 'M a.ts (+2/-1)',
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb as never);
          return () => listeners.delete(sessionId);
        },
        emit: () => undefined,
        persist: () => undefined,
      };
      const g = makeGroup({
        stage: 'building',
        roles: { ...ROLES, builder: { engine: 'dsh', modelId: 'deepseek-r1', agentPreset: 'minimal' } },
        sessions: {},
      });
      const orch = new RaceOrchestrator(host, [g]);
      orch.resume(g.id);
      await new Promise<void>((r) => setTimeout(r, 10));
      expect(releaseMinimalSpawn).toBeDefined();

      // spawn 期间改 dsh preset 为 standard
      orch.updateRole(g.id, 'builder', { engine: 'dsh', modelId: 'deepseek-r1', agentPreset: 'standard' });
      releaseMinimalSpawn!();
      await flush();

      expect(g.sessions.builder).toContain('standard');
      expect(g.stage).toBe('done');
      expect(g.delivered).toBe(true);
      expect(g.interrupted).toBeFalsy();
    }

    // 3) R8 P2-3：适配器在 cancelTurn 中同步触发 onTurnEnded('cancelled') 时，retire-session 必须以 superseded 退场而不被洗成 user-abort
    {
      const listeners = new Map<string, (stopReason: string) => void>();
      const transcripts = new Map<string, string>();
      let seq = 0;
      const host: RaceSessionHost = {
        spawn: async (spec) => {
          seq += 1;
          return `sync-c-${spec.role}-${spec.modelId}-${seq}`;
        },
        prompt: async (sessionId, text) => {
          if (sessionId.includes('-m-')) return; // 挂起等待 updateRole 取消
          transcripts.set(sessionId, text.includes('反驳') ? '## ⚔ 反驳\nOK' : '## 方案\nOK');
          listeners.get(sessionId)?.('end_turn');
        },
        cancelTurn: (sid) => {
          // 同步触发 cancelled 回调
          listeners.get(sid)?.('cancelled');
        },
        transcript: (sessionId) => transcripts.get(sessionId) ?? '',
        changesDigest: async () => 'M a.ts (+1/-1)',
        onTurnEnded: (sessionId, cb) => {
          listeners.set(sessionId, cb as never);
          return () => listeners.delete(sessionId);
        },
        emit: () => undefined,
        persist: () => undefined,
      };
      const orch = new RaceOrchestrator(host, []);
      const g = orch.create({ prompt: '同步cancel测试', cwd: '/tmp/repo', roles: ROLES, preJudgeMode: 'off' });
      await new Promise<void>((r) => setTimeout(r, 10));

      // 两位选手均在飞时换模 → cancelTurn 同步回 cancelled，绝不得被误报为「手动停止」打停赛马
      orch.updateRole(g.id, 'racerA', { engine: 'kimi', modelId: 'k3-a' });
      orch.updateRole(g.id, 'racerB', { engine: 'kimi', modelId: 'k3-b' });
      await flush();

      expect(g.stage).toBe('judging');
      expect(g.interrupted).toBeFalsy();
      expect(g.error).toBeUndefined();
    }
  }, 60000);

  it('T30 R9 P2-1：reopen 复用契约 518 agentPreset 保护（有会话同引擎锁定旧值、无会话同引擎改 effort 保留旧值、换非 dsh 引擎清空脏值）', async () => {
    const baseUndelivered = (opts: { sessions?: RaceGroup['sessions']; builder?: RaceRoleConfig }): RaceGroup =>
      makeGroup({
        stage: 'done',
        outcome: 'undelivered',
        delivered: false,
        repairRound: 1,
        maxRepairRounds: 1,
        audit: { passed: false, issues: ['未修完'], body: 'VERDICT: FAIL' },
        roles: {
          ...ROLES,
          builder: opts.builder ?? { engine: 'dsh', modelId: 'deepseek-r1', effort: 'high', agentPreset: 'minimal' },
        },
        sessions: opts.sessions ?? { builder: 'role-builder-1', auditor: 'role-auditor-1' },
      });

    // 1) 会话已锁定 + 同引擎同模型传入不同 agentPreset → 保持旧值 minimal，不退役复用活会话
    {
      const { host, spawns } = makeHarness({});
      const g = baseUndelivered({});
      const orch = new RaceOrchestrator(host, [g]);
      orch.reopen(g.id, {
        addRounds: 1,
        builderConfig: { engine: 'dsh', modelId: 'deepseek-r1', effort: 'max', agentPreset: 'standard' },
      });
      await flush();
      expect(g.roles.builder.agentPreset).toBe('minimal');
      expect(g.roles.builder.effort).toBe('max');
      expect(g.sessions.builder).toBe('role-builder-1');
      expect(spawns.filter((s) => s.role === 'builder')).toHaveLength(0);
    }

    // 2) 无会话 + 同引擎仅改 effort 未传 agentPreset → 保留旧值 minimal，不抹掉模式
    {
      const { host } = makeHarness({});
      const g = baseUndelivered({ sessions: { auditor: 'role-auditor-1' } });
      const orch = new RaceOrchestrator(host, [g]);
      orch.reopen(g.id, {
        addRounds: 1,
        builderConfig: { engine: 'dsh', modelId: 'deepseek-r1', effort: 'max' },
      });
      await flush();
      expect(g.roles.builder.agentPreset).toBe('minimal');
      expect(g.roles.builder.effort).toBe('max');
    }

    // 3) 换到不支持 preset 的引擎（codex）即使带入脏 agentPreset → 强制清空
    {
      const { host } = makeHarness({});
      const g = baseUndelivered({});
      const orch = new RaceOrchestrator(host, [g]);
      orch.reopen(g.id, {
        addRounds: 1,
        builderConfig: { engine: 'codex', modelId: 'gpt-5', agentPreset: 'minimal' },
      });
      await flush();
      expect(g.roles.builder.engine).toBe('codex');
      expect(g.roles.builder.agentPreset).toBeUndefined();
    }
  }, 60000);

  it('T5c 五类角色热切/回执边界：judge/preJudge/auditor2/清空传 null/deferResume/eliminated/preparing/wokeRetryWait/超时/clamp 对账', async () => {
    // 1. judge / preJudge / auditor / auditor2 在飞仅改 effort → 调 setEffort 并返回 hot；清空传 null；deferResume/eliminated 不发回执
    {
      const { host, cancels } = makeHarness({
        'role-judge-1': ['__HANG__'],
        'role-prejudge-1': ['__HANG__'],
        'role-auditor-1': ['__HANG__'],
        'role-auditor2-1': ['__HANG__'],
      });
      const setEffort = vi.fn(async () => 'hot' as const);
      host.setEffort = setEffort;

      const gJudge = makeGroup({
        id: 'r-judge-eff',
        stage: 'judging',
        preJudgeMode: 'suggest',
        roles: { ...ROLES, preJudge: { engine: 'codex', modelId: 'm', effort: 'high' } },
        sessions: { judge: 'role-judge-1', preJudge: 'role-prejudge-1' },
      });
      const orchJudge = new RaceOrchestrator(host, [gJudge]);
      const tJ = (orchJudge as unknown as {
        runTurn: (group: RaceGroup, sid: string, text: string, cfg: RaceRoleConfig) => Promise<string>;
      }).runTurn(gJudge, 'role-judge-1', 'judge', ROLES.judge);
      const tPJ = (orchJudge as unknown as {
        runTurn: (group: RaceGroup, sid: string, text: string, cfg: RaceRoleConfig) => Promise<string>;
      }).runTurn(gJudge, 'role-prejudge-1', 'preJudge', gJudge.roles.preJudge!);
      tJ.catch(() => undefined);
      tPJ.catch(() => undefined);

      const rJ = orchJudge.updateRoleWithReceipt(gJudge.id, 'judge', { engine: 'codex', modelId: 'm', effort: 'xhigh' });
      await expect(rJ.effortEffectPromise).resolves.toBe('hot');
      const rPJ = orchJudge.updateRoleWithReceipt(gJudge.id, 'preJudge', { engine: 'codex', modelId: 'm' });
      await expect(rPJ.effortEffectPromise).resolves.toBe('hot');
      expect(setEffort).toHaveBeenCalledWith('role-judge-1', 'xhigh');
      expect(setEffort).toHaveBeenCalledWith('role-prejudge-1', null);
      expect(cancels).toHaveLength(0);
      orchJudge.cancel(gJudge.id);
      await Promise.allSettled([tJ, tPJ]);

      const gAud = makeGroup({
        id: 'r-aud-eff',
        stage: 'auditing',
        roles: {
          ...ROLES,
          auditor: { engine: 'codex', modelId: 'm', effort: 'high' },
          auditor2: { engine: 'codex', modelId: 'm', effort: 'high' },
        },
        sessions: { auditor: 'role-auditor-1', auditor2: 'role-auditor2-1' },
      });
      const orchAud = new RaceOrchestrator(host, [gAud]);
      const tA1 = (orchAud as unknown as {
        runTurn: (group: RaceGroup, sid: string, text: string, cfg: RaceRoleConfig) => Promise<string>;
      }).runTurn(gAud, 'role-auditor-1', 'audit', gAud.roles.auditor);
      const tA2 = (orchAud as unknown as {
        runTurn: (group: RaceGroup, sid: string, text: string, cfg: RaceRoleConfig) => Promise<string>;
      }).runTurn(gAud, 'role-auditor2-1', 'audit2', gAud.roles.auditor2!);
      tA1.catch(() => undefined);
      tA2.catch(() => undefined);

      setEffort.mockClear();
      const rA2 = orchAud.updateRoleWithReceipt(gAud.id, 'auditor2', { engine: 'codex', modelId: 'm', effort: 'low' });
      await expect(rA2.effortEffectPromise).resolves.toBe('hot');
      expect(setEffort).toHaveBeenCalledWith('role-auditor2-1', 'low');

      // repairing + deferResume 不调用 setEffort
      setEffort.mockClear();
      gAud.stage = 'repairing';
      const rDefer = orchAud.updateRoleWithReceipt(
        gAud.id,
        'auditor',
        { engine: 'codex', modelId: 'm', effort: 'max' },
        { deferResume: true },
      );
      expect(rDefer.effortEffectPromise).toBeUndefined();
      expect(setEffort).not.toHaveBeenCalled();

      // eliminated 选手不调用 setEffort
      const gElim = makeGroup({
        id: 'r-elim-eff',
        stage: 'planning',
        eliminated: ['racerB'],
        sessions: { racerA: 'role-racerA-1', racerB: 'role-racerB-1' },
      });
      const orchElim = new RaceOrchestrator(host, [gElim]);
      const rElim = orchElim.updateRoleWithReceipt(gElim.id, 'racerB', { engine: 'codex', modelId: 'm', effort: 'max' });
      expect(rElim.effortEffectPromise).toBeUndefined();
      expect(setEffort).not.toHaveBeenCalled();

      orchAud.cancel(gAud.id);
      await Promise.allSettled([tA1, tA2]);
    }

    // 2. preparing 且无 session → effortPendingStart: true；retry-wait 唤醒 → effortRerun: true
    {
      const { host } = makeHarness({});
      const gPrep = makeGroup({
        id: 'r-prep-eff',
        stage: 'building',
        sessions: {},
      });
      const orchPrep = new RaceOrchestrator(host, [gPrep]);
      // 模拟运行期刚进入预检准备态（构造期会清掉持久化的陈旧 preparingRoles）
      gPrep.preparingRoles = ['builder'];
      const rPending = orchPrep.updateRoleWithReceipt(gPrep.id, 'builder', { engine: 'codex', modelId: 'm', effort: 'max' });
      expect(rPending).toEqual({ effortPendingStart: true });

      const gRetry = makeGroup({
        id: 'r-retry-eff',
        stage: 'planning',
        sessions: { racerA: 'role-racerA-1' },
      });
      const orchRetry = new RaceOrchestrator(host, [gRetry]);
      const runner = (orchRetry as unknown as {
        roleRunner: { wakeRetryWait: (raceId: string, role: string) => boolean };
      }).roleRunner;
      vi.spyOn(runner, 'wakeRetryWait').mockReturnValueOnce(true);
      const rRerun = orchRetry.updateRoleWithReceipt(gRetry.id, 'racerA', { engine: 'codex', modelId: 'm', effort: 'max' });
      expect(rRerun).toEqual({ effortRerun: true });
    }

    // 3. setEffort 返回 clamp 后值（sessionEffortOf）→ 自动回写 g.roles[role].effort
    {
      const { host } = makeHarness({ 'role-racerA-clamp': ['__HANG__'] });
      let committed: string | undefined = 'high';
      host.setEffort = vi.fn(async () => {
        committed = 'high';
        return 'hot' as const;
      });
      host.sessionEffortOf = () => ({ known: true, effort: committed });
      const gClamp = makeGroup({
        id: 'r-clamp-eff',
        stage: 'planning',
        roles: { ...ROLES, racerA: { engine: 'codex', modelId: 'm', effort: 'medium' } },
        sessions: { racerA: 'role-racerA-clamp' },
      });
      const orchClamp = new RaceOrchestrator(host, [gClamp]);
      const inFlight = (orchClamp as unknown as {
        runTurn: (group: RaceGroup, sid: string, text: string, cfg: RaceRoleConfig) => Promise<string>;
      }).runTurn(gClamp, 'role-racerA-clamp', 'plan', gClamp.roles.racerA);
      inFlight.catch(() => undefined);

      const res = orchClamp.updateRoleWithReceipt(gClamp.id, 'racerA', { engine: 'codex', modelId: 'm', effort: 'max' });
      await expect(res.effortEffectPromise).resolves.toBe('hot');
      await flush();
      expect(gClamp.roles.racerA.effort).toBe('high');
      orchClamp.cancel(gClamp.id);
      await inFlight.catch(() => undefined);
    }

    // 4. setEffort 超时 5000ms → 回落 'next-turn' 且不抛错
    {
      vi.useFakeTimers();
      try {
        const { host } = makeHarness({ 'role-racerA-to': ['__HANG__'] });
        host.setEffort = vi.fn(() => new Promise<'hot'>(() => undefined));
        const gTo = makeGroup({
          id: 'r-to-eff',
          stage: 'planning',
          sessions: { racerA: 'role-racerA-to' },
        });
        const orchTo = new RaceOrchestrator(host, [gTo]);
        const inFlight = (orchTo as unknown as {
          runTurn: (group: RaceGroup, sid: string, text: string, cfg: RaceRoleConfig) => Promise<string>;
        }).runTurn(gTo, 'role-racerA-to', 'plan', ROLES.racerA);
        inFlight.catch(() => undefined);

        const res = orchTo.updateRoleWithReceipt(gTo.id, 'racerA', { engine: 'codex', modelId: 'm', effort: 'xhigh' });
        await vi.advanceTimersByTimeAsync(5000);
        await expect(res.effortEffectPromise).resolves.toBe('next-turn');
        orchTo.cancel(gTo.id);
        await inFlight.catch(() => undefined);
      } finally {
        vi.useRealTimers();
      }
    }
  }, 60000);
});
