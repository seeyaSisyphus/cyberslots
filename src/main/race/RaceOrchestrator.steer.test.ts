/**
 * 赛马「人工补充指令」（sendSteering）回归测试 —— 2026-10-16。
 *
 * 契约：只有**当前在飞**的 builder（building/repairing）或 auditor（auditing）
 * 回合能收到 steer；引擎明确受理才算送达。其余一律**显式报错**：
 *   - race_not_found：赛马不存在；
 *   - race_not_steerable：阶段不产出可引导角色 / 会话 id 不是该角色当前会话 /
 *     回合不在飞（如重启后未恢复）/ 已打断；
 *   - race_empty_steering：文本与附件皆空；
 *   - race_steer_unsupported：适配器无 steer 能力或受理返回 false。
 *
 * 拒绝 = 错误而不是「排队到下一条 prompt」的承诺（执行/审计常常没有下一条）。
 * 本文件锁住：拒绝的文本不会在任何后续 prompt 里复活；受理 = 不中断、不重发、
 * 不由编排器发假回显事件（回显归 SessionManager 在引擎受理后补）。
 *
 * 切面：构造持久化 RaceGroup + `new RaceOrchestrator(host, [g])`，用 resume()
 * 驱动真实阶段链到「回合在飞」（fake host 把指定会话的回合挂住不交卷），
 * 再调 sendSteering —— 断言到引擎侧实参，不碰来源文本。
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

import type { RaceEvent, RaceGroup, RaceRoleConfigs } from '@shared/race';
import { toPersistedRaceGroup } from '@shared/raceReducer';
import type { SteerCancelResult } from '@shared/types';
import { RaceOrchestrator, type RaceSessionHost, type RaceSpawnSpec } from './RaceOrchestrator';

const dirs: string[] = [];
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'race-steer-'));
  dirs.push(state.dir);
});
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const RACE_ID = 'race-steer';
const BUILDER_SID = 'role-builder-1';
const AUDITOR_SID = 'role-auditor-1';

const ROLES: RaceRoleConfigs = {
  racerA: { engine: 'codex', modelId: 'm' },
  racerB: { engine: 'codex', modelId: 'm' },
  judge: { engine: 'codex', modelId: 'm' },
  builder: { engine: 'codex', modelId: 'm' },
  auditor: { engine: 'codex', modelId: 'm' },
};

const FINAL_PLAN = '## 目标\n把 X 改成 Y。\n## 实施步骤\n1. 改 a.ts；\n2. 改 b.ts。\n## 验收标准\n单测全绿。';
const PASS_AUDIT = '## 审计结论\n实现与方案一致。\nVERDICT: PASS';

type TurnEnded = Parameters<RaceSessionHost['onTurnEnded']>[1];

interface Harness {
  host: RaceSessionHost;
  prompts: Array<{ sessionId: string; text: string; attachments?: string[] }>;
  spawns: RaceSpawnSpec[];
  cancels: string[];
  steers: Array<{ sessionId: string; text: string; attachments?: string[] }>;
  steerMessages: Array<{ sessionId: string; text: string; attachments?: string[]; messageId?: string }>;
  cancelSteers: Array<{ sessionId: string; messageId: string }>;
  emits: Array<{ raceId: string; event: RaceEvent }>;
  /** 让挂住的回合交卷（stopReason 缺省 end_turn），阶段链随之继续。 */
  endTurn(sessionId: string, stopReason?: string): void;
}

/**
 * 回合驱动器：`hold` 里的会话 prompt 后**不**自动交卷（复现「角色回合正在跑」
 * 的可引导窗口），其余会话 prompt 时同步弹出罐装交卷。
 * `steer: 'absent'` 模拟引擎适配器根本没有 steer 能力；`false` 模拟明确不受理。
 */
function makeHarness(opts: {
  hold?: string[];
  steer?: boolean | 'absent';
  canned?: Record<string, string>;
  cancelResult?: SteerCancelResult | ((sessionId: string, messageId: string) => SteerCancelResult);
  steerCaps?: { confirmable: boolean; cancellable: boolean };
  hasEcho?: boolean;
} = {}): Harness {
  const listeners = new Map<string, TurnEnded>();
  const held = new Set(opts.hold ?? []);
  const lastTranscript = new Map<string, string>();
  const prompts: Harness['prompts'] = [];
  const spawns: RaceSpawnSpec[] = [];
  const cancels: string[] = [];
  const steers: Harness['steers'] = [];
  const steerMessages: Harness['steerMessages'] = [];
  const cancelSteers: Harness['cancelSteers'] = [];
  const emits: Harness['emits'] = [];
  let seq = 0;
  const host: RaceSessionHost = {
    spawn: async (spec) => {
      spawns.push(spec);
      seq += 1;
      return `role-spawned-${seq}`;
    },
    prompt: async (sessionId, text, _effort, attachments) => {
      prompts.push({ sessionId, text, attachments });
      lastTranscript.set(sessionId, opts.canned?.[sessionId] ?? '已按方案实施完毕。');
      if (!held.has(sessionId)) listeners.get(sessionId)?.('end_turn', undefined, false, undefined);
    },
    cancelTurn: (sessionId) => {
      cancels.push(sessionId);
    },
    transcript: (sessionId) => lastTranscript.get(sessionId) ?? '',
    changesDigest: async () => 'M a.ts (+1/-1)',
    onTurnEnded: (sessionId, cb) => {
      listeners.set(sessionId, cb);
      return () => listeners.delete(sessionId);
    },
    emit: (raceId, event) => {
      emits.push({ raceId, event });
    },
    persist: () => undefined,
    ...(opts.steerCaps ? { steerCapabilities: () => opts.steerCaps! } : {}),
    ...(opts.hasEcho !== undefined ? { hasMessageEcho: () => opts.hasEcho! } : {}),
    cancelSteer: async (sessionId, messageId) => {
      cancelSteers.push({ sessionId, messageId });
      return typeof opts.cancelResult === 'function'
        ? opts.cancelResult(sessionId, messageId)
        : (opts.cancelResult ?? 'cancelled');
    },
  };
  const mode = opts.steer ?? true;
  if (mode !== 'absent') {
    host.steer = async (sessionId, text, attachments, messageId) => {
      steers.push({ sessionId, text, attachments });
      steerMessages.push({ sessionId, text, attachments, messageId });
      return mode;
    };
  }
  return {
    host,
    prompts,
    spawns,
    cancels,
    steers,
    steerMessages,
    cancelSteers,
    emits,
    endTurn: (sessionId, stopReason = 'end_turn') => {
      listeners.get(sessionId)?.(stopReason, undefined, false, undefined);
    },
  };
}

async function flush(times = 120): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

function makeGroup(over: Partial<RaceGroup> = {}): RaceGroup {
  return {
    id: RACE_ID,
    prompt: '把 X 改成 Y',
    cwd: 'D:/repo',
    roles: ROLES,
    stage: 'building',
    sessions: { builder: BUILDER_SID, auditor: AUDITOR_SID, racerA: 'role-racer-a' },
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

/** 构造持久化场次 + 用 resume() 把当前阶段链推到「角色回合在飞」。 */
async function startLive(
  opts: Parameters<typeof makeHarness>[0],
  groupOver: Partial<RaceGroup> = {},
): Promise<{ h: Harness; g: RaceGroup; orch: RaceOrchestrator }> {
  const h = makeHarness(opts);
  const g = makeGroup(groupOver);
  const orch = new RaceOrchestrator(h.host, [g]);
  orch.resume(g.id);
  await flush();
  return { h, g, orch };
}

describe('赛马 sendSteering · 受理路径', () => {
  it('T1 在飞 builder：文本 + 图片附件 → steered；送达引擎的是 trim 后正文与原附件路径（无中断/无重发/无假回显）', async () => {
    const { h, g, orch } = await startLive({ hold: [BUILDER_SID] });
    // 前置：builder 回合确实在飞（不是空转的持久化态）。
    expect(h.prompts.map((p) => p.sessionId)).toContain(BUILDER_SID);
    const promptsBefore = h.prompts.length;
    const emitsBefore = h.emits.length;

    await expect(
      orch.sendSteering(g.id, BUILDER_SID, '  先把空态补上  ', ['/tmp/shot-a.png']),
    ).resolves.toEqual({ delivery: 'steered' });

    expect(h.steers).toEqual([
      { sessionId: BUILDER_SID, text: '先把空态补上', attachments: ['/tmp/shot-a.png'] },
    ]);
    // 不打断（无 cancelTurn）、不重发（无第二个 prompt）、不发假回显事件（仅同步 pendingSteers 等待列表）。
    expect(h.cancels).toEqual([]);
    expect(h.prompts).toHaveLength(promptsBefore);
    expect(h.emits.slice(emitsBefore).map((e) => e.event.type)).toEqual(['race.steerPending']);
  });

  it('T2 仅图片（空白文本）放行；文本与图片皆空 → race_empty_steering 且引擎不被触碰', async () => {
    const { h, g, orch } = await startLive({ hold: [BUILDER_SID] });

    await expect(orch.sendSteering(g.id, BUILDER_SID, '   ', ['/tmp/shot-b.png'])).resolves.toEqual({
      delivery: 'steered',
    });
    expect(h.steers[0]).toEqual({ sessionId: BUILDER_SID, text: '', attachments: ['/tmp/shot-b.png'] });

    await expect(orch.sendSteering(g.id, BUILDER_SID, '   ')).rejects.toThrow('race_empty_steering');
    expect(h.steers).toHaveLength(1);
  });

  it('T3 在飞 auditor：审计阶段可引导', async () => {
    const { h, g, orch } = await startLive({ hold: [AUDITOR_SID] }, { stage: 'auditing' });
    expect(h.prompts.map((p) => p.sessionId)).toContain(AUDITOR_SID);

    await expect(orch.sendSteering(g.id, AUDITOR_SID, '这条改动还需覆盖 B 路径')).resolves.toEqual({
      delivery: 'steered',
    });
    expect(h.steers).toEqual([
      { sessionId: AUDITOR_SID, text: '这条改动还需覆盖 B 路径', attachments: [] },
    ]);
  });

  it('T4 repairing 阶段同样映射到 builder（修复回环中可引导）', async () => {
    const { h, g, orch } = await startLive(
      { hold: [BUILDER_SID] },
      { stage: 'repairing', audit: { passed: false, issues: ['A 未覆盖空态'], body: '审计正文' } },
    );
    expect(g.stage).toBe('repairing');
    expect(h.prompts.map((p) => p.sessionId)).toContain(BUILDER_SID);

    await expect(orch.sendSteering(g.id, BUILDER_SID, 'B 路径也要修')).resolves.toEqual({
      delivery: 'steered',
    });
    expect(h.steers).toHaveLength(1);
  });
});

describe('赛马 sendSteering · 拒绝路径（不假成功、不排队）', () => {
  it('R1 未知赛马 → race_not_found', async () => {
    const h = makeHarness();
    const orch = new RaceOrchestrator(h.host, [makeGroup()]);
    await expect(orch.sendSteering('race-missing', BUILDER_SID, 'x')).rejects.toThrow('race_not_found');
    expect(h.steers).toEqual([]);
  });

  it('R2 阶段不产出可引导角色（planning/judging/done）→ race_not_steerable', async () => {
    for (const stage of ['planning', 'judging', 'done'] as const) {
      const h = makeHarness();
      const g = makeGroup({ stage });
      const orch = new RaceOrchestrator(h.host, [g]);
      await expect(orch.sendSteering(g.id, BUILDER_SID, 'x')).rejects.toThrow('race_not_steerable');
      await expect(orch.sendSteering(g.id, AUDITOR_SID, 'x')).rejects.toThrow('race_not_steerable');
      expect(h.steers).toEqual([]);
    }
  });

  it('R3 陌生会话 id（不是该角色当前会话）→ race_not_steerable，不回落到「任意会话」', async () => {
    const { h, g, orch } = await startLive({ hold: [BUILDER_SID] });
    await expect(orch.sendSteering(g.id, 'role-other', 'x')).rejects.toThrow('race_not_steerable');
    expect(h.steers).toEqual([]);
  });

  it('R4 选手/裁判会话一律不可引导（选手 id 即使在场也被拒）→ race_not_steerable', async () => {
    const { h, g, orch } = await startLive({ hold: [BUILDER_SID] });
    await expect(orch.sendSteering(g.id, 'role-racer-a', 'x')).rejects.toThrow('race_not_steerable');
    expect(h.steers).toEqual([]);
  });

  it('R5 阶段与角色错配（auditing 阶段引导 builder 会话）→ race_not_steerable', async () => {
    const { h, g, orch } = await startLive({ hold: [AUDITOR_SID] }, { stage: 'auditing' });
    await expect(orch.sendSteering(g.id, BUILDER_SID, 'x')).rejects.toThrow('race_not_steerable');
    expect(h.steers).toEqual([]);
  });

  it('R6 已打断（interrupted）→ race_not_steerable，即使回合等待还没收束', async () => {
    const { h, g, orch } = await startLive({ hold: [BUILDER_SID] });
    // 持久化现场的最坏组合：打断标记已落（g.interrupted），但挂着的回合等待尚未被唤醒收束。
    g.interrupted = true;
    await expect(orch.sendSteering(g.id, BUILDER_SID, 'x')).rejects.toThrow('race_not_steerable');
    expect(h.steers).toEqual([]);
  });

  it('R7 回合不在飞（重启后的持久化 building 态）→ race_not_steerable，且不开任何「稍后补发」回合', async () => {
    const h = makeHarness();
    const g = makeGroup(); // stage=building + sessions.builder 已绑定，但本进程未跑任何回合
    const orch = new RaceOrchestrator(h.host, [g]);
    await expect(orch.sendSteering(g.id, BUILDER_SID, 'MARKER-未在飞')).rejects.toThrow('race_not_steerable');
    expect(h.steers).toEqual([]);
    expect(h.prompts).toEqual([]);
  });

  it('R8 引擎不受理（无 steer 能力 / 受理返回 false）→ race_steer_unsupported；被拒文本不随下一条 prompt 复活', async () => {
    for (const steer of ['absent', false] as const) {
      const { h, g, orch } = await startLive({ hold: [BUILDER_SID], steer, canned: { [AUDITOR_SID]: PASS_AUDIT } });

      await expect(orch.sendSteering(g.id, BUILDER_SID, 'MARKER-未受理')).rejects.toThrow('race_steer_unsupported');
      // absent：引擎侧根本没被问；false：问了但明确拒收 —— 两种都不许当成功。
      expect(h.steers).toHaveLength(steer === 'absent' ? 0 : 1);

      // 回合照常收尾继续跑，被拒文本不会在下游任何 prompt（含审计）里复活。
      h.endTurn(BUILDER_SID);
      await flush();
      expect(g.stage).toBe('done');
      expect(h.prompts.every((p) => !p.text.includes('MARKER-未受理'))).toBe(true);
      expect(h.steers).toHaveLength(steer === 'absent' ? 0 : 1); // 拒绝后无自动重试
    }
  });
});

describe('RaceOrchestrator · pendingSteers 瞬态等待队列生命周期', () => {
  it('Q1 steer 受理入 accepted → user.echo 消解 → toPersistedRaceGroup 永不落盘', async () => {
    const { h, g, orch } = await startLive({
      hold: [BUILDER_SID],
      steerCaps: { confirmable: true, cancellable: true },
    });

    await orch.sendSteering(g.id, BUILDER_SID, '补充边界检查', ['/tmp/a.png'], { clientId: 'c-1' });

    expect(h.steerMessages[0]?.messageId).toBe('c-1');
    expect(g.pendingSteers?.builder).toHaveLength(1);
    expect(g.pendingSteers?.builder?.[0]).toMatchObject({
      id: 'c-1',
      sessionId: BUILDER_SID,
      text: '补充边界检查',
      attachmentCount: 1,
      attachments: ['/tmp/a.png'],
      status: 'accepted',
      confirmable: true,
      cancellable: true,
    });
    // 瞬态禁止落盘
    expect((toPersistedRaceGroup(g) as RaceGroup).pendingSteers).toBeUndefined();

    // 匹配 user.echo 到达：从 waiting 列表清走
    orch.onSteerConsumed(BUILDER_SID, 'c-1');
    expect(g.pendingSteers?.builder).toBeUndefined();
    const lastEvt = h.emits[h.emits.length - 1]?.event;
    expect(lastEvt).toEqual({ type: 'race.steerPending', role: 'builder', items: [] });
  });

  it('Q2 引擎退回 / 切换阶段 / 人工取消整场均将 accepted 转为 returned（含原因与附件保留）', async () => {
    // 2a: engine 退回 + replaceSteerId 替换重发
    const r1 = await startLive({ hold: [BUILDER_SID, AUDITOR_SID], canned: { [AUDITOR_SID]: PASS_AUDIT } });
    await r1.orch.sendSteering(r1.g.id, BUILDER_SID, '第一次指令', ['/tmp/x.png'], { clientId: 'c-eng' });
    r1.orch.onSteerReturned(BUILDER_SID, 'c-eng', 'engine');
    expect(r1.g.pendingSteers?.builder?.[0]).toMatchObject({
      id: 'c-eng',
      status: 'returned',
      returnReason: 'engine',
      attachments: ['/tmp/x.png'],
    });
    expect(r1.orch.getPendingSteerAttachments(r1.g.id, 'builder', 'c-eng')).toEqual(['/tmp/x.png']);

    // replaceSteerId 替换旧退回项
    await r1.orch.sendSteering(r1.g.id, BUILDER_SID, '第二次指令', ['/tmp/x.png'], {
      clientId: 'c-eng-2',
      replaceSteerId: 'c-eng',
    });
    expect(r1.g.pendingSteers?.builder?.map((s) => s.id)).toEqual(['c-eng-2']);

    // 2b: builder 结束进入 auditing → stage-changed 自动退回未读取的 accepted
    r1.h.endTurn(BUILDER_SID);
    await flush();
    expect(r1.g.stage).toBe('auditing');
    expect(r1.g.pendingSteers?.builder?.[0]).toMatchObject({
      id: 'c-eng-2',
      status: 'returned',
      returnReason: 'stage-changed',
    });

    // 2c: auditor 挂着一条 accepted，停止单角色并交回 cancelled → halt.markInterrupted 转为 halted；另开一场 cancel → finish 转为 stage-changed
    await r1.orch.sendSteering(r1.g.id, AUDITOR_SID, '等一下审计', [], { clientId: 'c-aud' });
    r1.orch.stopRole(r1.g.id, 'auditor');
    r1.h.endTurn(AUDITOR_SID, 'cancelled');
    await flush();
    expect(r1.g.pendingSteers?.auditor?.[0]).toMatchObject({
      id: 'c-aud',
      status: 'returned',
      returnReason: 'halted',
    });

    const rCancel = await startLive({ hold: [AUDITOR_SID] }, { stage: 'auditing' });
    await rCancel.orch.sendSteering(rCancel.g.id, AUDITOR_SID, '取消整场退回', [], { clientId: 'c-fin' });
    rCancel.orch.cancel(rCancel.g.id);
    expect(rCancel.g.pendingSteers?.auditor?.[0]).toMatchObject({
      id: 'c-fin',
      status: 'returned',
      returnReason: 'stage-changed',
    });
  });

  it('Q3 cancelSteering：cancelled 退回或移除，consumed 遵循契约 446 保持 accepted 不抢消；dismiss 仅清 returned', async () => {
    const rCancelled = await startLive({
      hold: [BUILDER_SID],
      steerCaps: { confirmable: true, cancellable: true },
      cancelResult: 'cancelled',
    });
    await rCancelled.orch.sendSteering(rCancelled.g.id, BUILDER_SID, '可撤回指令', [], { clientId: 'c-can' });
    await expect(rCancelled.orch.cancelSteering(rCancelled.g.id, 'builder', 'c-can')).resolves.toBe('cancelled');
    expect(rCancelled.h.cancelSteers).toEqual([{ sessionId: BUILDER_SID, messageId: 'c-can' }]);
    expect(rCancelled.g.pendingSteers?.builder?.[0]).toMatchObject({
      id: 'c-can',
      status: 'returned',
      returnReason: 'user',
    });
    // accepted 时不可 dismiss，returned 后可 dismiss
    expect(rCancelled.orch.dismissSteering(rCancelled.g.id, 'builder', 'c-can')).toBe(true);
    expect(rCancelled.g.pendingSteers?.builder).toBeUndefined();

    // 契约 446：引擎回 'consumed' 时不提前把 waiting 标记成 consumed，等真 user.echo
    const rConsumed = await startLive({
      hold: [BUILDER_SID],
      steerCaps: { confirmable: true, cancellable: true },
      cancelResult: 'consumed',
    });
    await rConsumed.orch.sendSteering(rConsumed.g.id, BUILDER_SID, '已被引擎吞掉的指令', [], { clientId: 'c-con' });
    expect(rConsumed.orch.dismissSteering(rConsumed.g.id, 'builder', 'c-con')).toBe(false);
    await expect(rConsumed.orch.cancelSteering(rConsumed.g.id, 'builder', 'c-con')).resolves.toBe('consumed');
    expect(rConsumed.g.pendingSteers?.builder?.[0]?.status).toBe('accepted');
    rConsumed.orch.onSteerConsumed(BUILDER_SID, 'c-con');
    expect(rConsumed.g.pendingSteers?.builder).toBeUndefined();
  });
});

describe('RaceOrchestrator · 跨引擎统一介入通道（after_turn / interrupt / promote）', () => {
  it('U1 不支持原生 steer 的引擎（如 antigravity）：mode=after_turn 排队并在本轮结束后同会话追加一轮，完成后再进审计', async () => {
    const { h, g, orch } = await startLive(
      { hold: [BUILDER_SID], steer: 'absent', canned: { [AUDITOR_SID]: PASS_AUDIT } },
      { roles: { ...ROLES, builder: { engine: 'antigravity', modelId: 'gemini' } } },
    );
    const promptsBefore = h.prompts.length;

    await expect(
      orch.sendSteering(g.id, BUILDER_SID, '补上空值校验和单测', ['/tmp/extra.png'], {
        clientId: 'q-1',
        mode: 'after_turn',
      }),
    ).resolves.toEqual({ delivery: 'queued_after_turn' });
    expect(h.steers).toEqual([]);
    expect(g.pendingSteers?.builder?.[0]).toMatchObject({
      id: 'q-1',
      status: 'queued_after_turn',
      mode: 'after_turn',
      cancellable: true,
    });

    // 本轮结束：编排器先不进 auditing，而是同会话追加执行一轮
    h.endTurn(BUILDER_SID);
    await flush();
    expect(g.stage).toBe('building');
    expect(g.pendingSteers?.builder).toBeUndefined();
    expect(h.prompts).toHaveLength(promptsBefore + 1);
    const followUp = h.prompts[h.prompts.length - 1]!;
    expect(followUp.sessionId).toBe(BUILDER_SID);
    expect(followUp.text).toContain('补上空值校验和单测');
    expect(followUp.attachments).toEqual(['/tmp/extra.png']);

    // 追加回合结束：正常进入审计并交付
    h.endTurn(BUILDER_SID);
    await flush();
    expect(g.stage).toBe('done');
    expect(g.delivered).toBe(true);
  });

  it('U2 after_turn 排队项可由编排器直接撤回（无需底层适配器支持 cancelSteer）', async () => {
    const { h, g, orch } = await startLive({ hold: [BUILDER_SID], steer: 'absent', canned: { [AUDITOR_SID]: PASS_AUDIT } });
    h.host.cancelSteer = undefined;

    await orch.sendSteering(g.id, BUILDER_SID, '先别加这个', [], { clientId: 'q-cancel', mode: 'after_turn' });
    await expect(orch.cancelSteering(g.id, 'builder', 'q-cancel')).resolves.toBe('cancelled');
    expect(g.pendingSteers?.builder?.[0]).toMatchObject({
      id: 'q-cancel',
      status: 'returned',
      returnReason: 'user',
    });

    // 已撤回项不会在回合结束时被误派发
    const promptsBefore = h.prompts.length;
    h.endTurn(BUILDER_SID);
    await flush();
    expect(g.stage).toBe('done');
    expect(h.prompts.slice(promptsBefore).every((p) => !p.text.includes('先别加这个'))).toBe(true);
  });

  it('U3 mode=interrupt 立即打断当前步并带着新指令同会话原地续跑（不进入 interrupted 停摆态）', async () => {
    const { h, g, orch } = await startLive({
      hold: [BUILDER_SID],
      steer: 'absent',
      canned: { [AUDITOR_SID]: PASS_AUDIT },
    });
    const promptsBefore = h.prompts.length;

    await expect(
      orch.sendSteering(g.id, BUILDER_SID, '方向不对，改为复用共享 helper', [], {
        clientId: 'int-1',
        mode: 'interrupt',
      }),
    ).resolves.toEqual({ delivery: 'interrupted_and_sent' });
    expect(h.cancels).toEqual([BUILDER_SID]);

    // 引擎响应 cancelTurn 上报 cancelled → 编排器静默接管，立即在同会话续跑新指令，不落 interrupted/error
    h.endTurn(BUILDER_SID, 'cancelled');
    await flush();
    expect(g.interrupted).toBeFalsy();
    expect(g.error).toBeUndefined();
    expect(g.stage).toBe('building');
    expect(h.prompts).toHaveLength(promptsBefore + 1);
    expect(h.prompts[h.prompts.length - 1]?.text).toContain('刚才已按用户要求暂停当前执行步骤');
    expect(h.prompts[h.prompts.length - 1]?.text).toContain('方向不对，改为复用共享 helper');

    // 新回合正常收笔 → 进审计交付
    h.endTurn(BUILDER_SID);
    await flush();
    expect(g.stage).toBe('done');
    expect(g.delivered).toBe(true);
  });

  it('U4 已排队的 after_turn 指令支持 promoteSteerId 提速为立即打断执行', async () => {
    const { h, g, orch } = await startLive({
      hold: [BUILDER_SID],
      steer: 'absent',
      canned: { [AUDITOR_SID]: PASS_AUDIT },
    });
    await orch.sendSteering(g.id, BUILDER_SID, '先处理边界条件', [], { clientId: 'q-prom', mode: 'after_turn' });
    expect(h.cancels).toEqual([]);

    await expect(
      orch.sendSteering(g.id, BUILDER_SID, '', [], { mode: 'interrupt', promoteSteerId: 'q-prom' }),
    ).resolves.toEqual({ delivery: 'interrupted_and_sent' });
    expect(h.cancels).toEqual([BUILDER_SID]);

    h.endTurn(BUILDER_SID, 'cancelled');
    await flush();
    expect(g.interrupted).toBeFalsy();
    expect(h.prompts[h.prompts.length - 1]?.text).toContain('先处理边界条件');
    expect(g.pendingSteers?.builder).toBeUndefined();

    h.endTurn(BUILDER_SID);
    await flush();
    expect(g.stage).toBe('done');
    expect(g.delivered).toBe(true);
  });

  it('U5 auditing 阶段 after_turn 追加关注点：续跑补审并附 VERDICT 提醒，不消耗修复轮次', async () => {
    const { h, g, orch } = await startLive(
      { hold: [AUDITOR_SID], steer: 'absent', canned: { [AUDITOR_SID]: PASS_AUDIT } },
      { stage: 'auditing' },
    );
    await orch.sendSteering(g.id, AUDITOR_SID, '额外核查错误码映射', [], { clientId: 'aud-q', mode: 'after_turn' });
    h.endTurn(AUDITOR_SID);
    await flush();

    // 仍在 auditing，已向同一审计会话发出补审提示词
    expect(g.stage).toBe('auditing');
    const lastPrompt = h.prompts[h.prompts.length - 1]!;
    expect(lastPrompt.sessionId).toBe(AUDITOR_SID);
    expect(lastPrompt.text).toContain('额外核查错误码映射');
    expect(lastPrompt.text).toContain('VERDICT: PASS');

    h.endTurn(AUDITOR_SID);
    await flush();
    expect(g.stage).toBe('done');
    expect(g.delivered).toBe(true);
    expect(g.repairRound).toBe(0);
  });
});
