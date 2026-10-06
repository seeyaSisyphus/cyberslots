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
    const { host, spawns, prompts } = makeHarness({});
    const g = makeGroup({ stage: 'auditing' });
    const orch = new RaceOrchestrator(host, [g]);
    // 手动把审计会话登记为「在跑」（pendingTurns 有该 id）。
    // 通过一次未收笔的审计回合实现：注册监听后不弹交卷。
    (orch as unknown as { pendingTurns: Map<string, () => void> }).pendingTurns.set('role-auditor-old', () => undefined);

    orch.updateRole(g.id, 'auditor', { engine: 'codex', modelId: 'm', effort: 'high' });
    await flush();

    // effort 变更不重建会话（无 spawn），且旧回合在跑 → 不打断。
    expect(spawns).toHaveLength(0);
    expect(prompts).toHaveLength(0);
    expect(g.roles.auditor.effort).toBe('high');
  }, 60000);

  it('T6 修复回环里 builder 在跑时改审计员：不重跑本回合，但弃用空闲审计会话（换引擎真生效）', async () => {
    const { host, spawns, prompts, cancels } = makeHarness({});
    const g = makeGroup({
      stage: 'repairing',
      repairHistory: [{ round: 1, trigger: { passed: false, issues: ['x'], body: '' }, startedAt: 1 }],
    });
    const orch = new RaceOrchestrator(host, [g]);
    // builder 回合在飞（修复中）。
    (orch as unknown as { pendingTurns: Map<string, () => void> }).pendingTurns.set('role-builder-1', () => undefined);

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

  it('T7 并发 resume 在跑时改审计员（M1 回归）：落配置但不杀旧会话、不留静默卡死', async () => {
    // M1：先 cancelTurn + 删会话、再查守卫命中就 return → 旧链被 superseded
    // 静默杀死、新链不起、g.error 又已被清 → 双端无横幅、赛马永久静默卡死。
    // 修法：先落配置、过守卫，确认能接管舞台才杀会话。
    const { host, spawns, prompts, cancels } = makeHarness({});
    const g = makeGroup({ stage: 'auditing' });
    const orch = new RaceOrchestrator(host, [g]);
    const internals = orch as unknown as {
      pendingTurns: Map<string, () => void>;
      resuming: Set<string>;
    };
    internals.resuming.add(g.id); // 另一条 resume 链正在跑（如另一端点了「重试当前阶段」）
    internals.pendingTurns.set('role-auditor-old', () => undefined); // 审计回合在飞

    orch.updateRole(g.id, 'auditor', NEW_CFG);
    await flush();

    // 配置落盘，但守卫命中 → 既不杀旧会话也不重跑（旧链会自己收尾）。
    expect(g.roles.auditor).toEqual(NEW_CFG);
    expect(g.sessions.auditor).toBe('role-auditor-old');
    expect(cancels).toHaveLength(0);
    expect(spawns).toHaveLength(0);
    expect(prompts).toHaveLength(0);
    // 没有留下「既无在跑回合、又无 error/interrupted」的静默卡死态。
    expect(internals.pendingTurns.has('role-auditor-old')).toBe(true);
  }, 60000);
});
