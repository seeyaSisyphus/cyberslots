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

import type { RaceGroup, RaceRoleConfig, RaceRoleConfigs } from '@shared/race';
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

    // 3) overrideAudit 人工放行时同样兜底取消解耦忙会话
    busySet.add('role-builder-1');
    cancels.length = 0;
    const g3 = makeGroup({
      id: 'race-decoupled-3',
      stage: 'repairing',
      interrupted: true,
      audit: { passed: false, issues: ['问题一'], body: '问题' },
      sessions: { builder: 'role-builder-1', auditor: 'role-auditor-old' },
    });
    const orch3 = new RaceOrchestrator(host, [g3]);
    orch3.overrideAudit(g3.id);
    expect(cancels).toEqual(['role-builder-1']);
    expect(g3.stage).toBe('done');
    expect(g3.auditOverridden).toBe(true);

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
      transcript: () => '### 必须修复的问题\n1. 缺少方案主体实现。\nVERDICT: FAIL',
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
    const failAudit = '### 必须修复的问题\n1. 补齐 b.ts 实现\nVERDICT: FAIL';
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
});
