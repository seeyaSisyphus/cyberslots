/**
 * 赛马终局性质（outcome）与硬终态的编排器回归测试 —— 2026-09-26 事故。
 *
 * 事故现场：一场赛马修复预算耗尽未交付（`stage=done` / `delivered=false` /
 * `audit FAIL` / `repairRound=max`），用户看到的是「手机端说需要处理、点进去
 * 没有任何按钮；桌面端完全不显示有问题」。根因两条：
 *
 *  A. **终局性质无字段**：`finish(g, delivered)` 把四类结局（交付 / 人工放行 /
 *     预算耗尽 / 用户中止）压进一个布尔，中止与耗尽逐字段相同 → 双端只能各自
 *     手写谓词，必然分裂（桌面 `stage !== 'done'` 静默、手机 `delivered===false`
 *     提示）。本文件锁住 `finish` 的盖章与 `raceOutcome` 的读出一致性。
 *  B. **`done` 不是不变量**：`runAuditing`/`runRepair` 入口没有 done/gen 守卫，
 *     `cancel()` 又只盖章不唤醒在途回合 → 中止后链会继续推进，把 done 的赛马
 *     `setStage` 回工作阶段，极端路径下被审计通过分支自行为「已交付」。
 *
 * 切面：persisted `stage:'building'` 的 RaceGroup + `resume()` 直入
 * runBuilding → runAuditing，跳过规划/反驳/裁判六回合。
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

import { raceOutcome } from '@shared/race';
import type { RaceGroup, RaceRoleConfigs } from '@shared/race';
import { RaceOrchestrator, type RaceSessionHost, type RaceSpawnSpec } from './RaceOrchestrator';

const dirs: string[] = [];
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'race-outcome-'));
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

const BUILDER_SID = 'role-builder';
const AUDITOR_SID = 'role-auditor';
const FINAL_PLAN = '## 目标\n把 X 改成 Y。\n## 实施步骤\n1. 改 a.ts；\n2. 改 b.ts。\n## 验收标准\n单测全绿。';
const BUILD_DONE = '已按方案实施完毕。';
const FAIL = '### 必须修复的问题\n1. 位置: src/a.ts:1 缺少方案主体实现；触发：执行主流程时缺少返回分支\nVERDICT: FAIL';
const PASS = '## 审计结论\n实现与方案一致。\nVERDICT: PASS';

type Canned = { transcript: string };

interface Harness {
  host: RaceSessionHost;
  events: Array<{ type: string; [k: string]: unknown }>;
  /** 各会话已注册的 turn-ended 回调（测「在途回合晚到」用）。 */
  fireTurnEnd: (sessionId: string, stopReason?: string) => void;
}

function makeHarness(canned: Record<string, Canned[]>): Harness {
  const listeners = new Map<string, (stopReason: string, usage?: unknown, quotaExhausted?: boolean, costUsd?: number) => void>();
  const queues = new Map<string, Canned[]>(Object.entries(canned).map(([k, v]) => [k, [...v]]));
  const events: Harness['events'] = [];
  const lastTranscript = new Map<string, string>();
  let seq = 0;
  const host: RaceSessionHost = {
    spawn: async (spec: RaceSpawnSpec) => {
      seq += 1;
      void spec;
      return `role-spawned-${seq}`;
    },
    prompt: async (sessionId, _text) => {
      const next = queues.get(sessionId)?.shift();
      lastTranscript.set(sessionId, next?.transcript ?? BUILD_DONE);
      listeners.get(sessionId)?.('end_turn', undefined, false, undefined);
    },
    cancelTurn: () => undefined,
    transcript: (sessionId) => lastTranscript.get(sessionId) ?? '',
    changesDigest: async () => 'M a.ts (+1/-1)',
    onTurnEnded: (sessionId, cb) => {
      listeners.set(sessionId, cb as never);
      return () => listeners.delete(sessionId);
    },
    emit: (_raceId, event) => {
      events.push(event as { type: string });
    },
    persist: () => undefined,
  };
  return { host, events, fireTurnEnd: (sid, stopReason = 'end_turn') => listeners.get(sid)?.(stopReason, undefined, false, undefined) };
}

async function flush(times = 240): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

function makeGroup(extra: Partial<RaceGroup> = {}): RaceGroup {
  return {
    id: 'race-outcome',
    prompt: '把 X 改成 Y',
    cwd: 'D:/repo',
    roles: ROLES,
    stage: 'building',
    sessions: { builder: BUILDER_SID, auditor: AUDITOR_SID },
    finalPlan: FINAL_PLAN,
    finalPlanVersion: 1,
    annotations: [],
    repairRound: 0,
    maxRepairRounds: 3,
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  };
}

describe('赛马终局性质（outcome 盖章与硬终态）', () => {
  it('T1 修复预算耗尽 → undelivered（而非笼统的 delivered=false）', async () => {
    const { host } = makeHarness({
      [AUDITOR_SID]: [{ transcript: FAIL }, { transcript: FAIL }, { transcript: FAIL }, { transcript: FAIL }],
      [BUILDER_SID]: [{ transcript: BUILD_DONE }, { transcript: '已修复。REPAIR_DECISION: ACCEPT_ALL' }, { transcript: '已修复。REPAIR_DECISION: ACCEPT_ALL' }, { transcript: '已修复。REPAIR_DECISION: ACCEPT_ALL' }],
    });
    const g = makeGroup({ maxRepairRounds: 3 });
    const orch = new RaceOrchestrator(host, [g]);
    orch.resume(g.id);
    await flush();

    expect(g.stage).toBe('done');
    expect(g.delivered).toBe(false);
    // 关键：与「用户中止」可区分（这正是事故里双端各自猜错的那个位）。
    expect(g.outcome).toBe('undelivered');
    expect(raceOutcome(g)).toBe('undelivered');
  }, 60000);

  it('T1b 默认修复回环上限为 5 轮：create() 缺省 maxRepairRounds=5，第 6 次审计仍失败才收口为 undelivered', async () => {
    const auditablePlan = `${FINAL_PLAN}\n## 风险与回滚\n${'保持改动聚焦，确保单测与类型检查全量通过。'.repeat(12)}`;
    const { host } = makeHarness({
      'role-spawned-1': [{ transcript: 'A方案' }, { transcript: 'A反驳' }],
      'role-spawned-2': [{ transcript: 'B方案' }, { transcript: 'B反驳' }],
      'role-spawned-3': [{ transcript: auditablePlan }],
      'role-spawned-4': [
        { transcript: BUILD_DONE },
        ...Array.from({ length: 5 }, () => ({ transcript: '已修复。\nREPAIR_DECISION: ACCEPT_ALL' })),
      ],
      'role-spawned-5': Array.from({ length: 6 }, () => ({ transcript: FAIL })),
    });
    const orch = new RaceOrchestrator(host);
    const g = orch.create({ prompt: '把 X 改成 Y', cwd: 'D:/repo', roles: ROLES, preJudgeMode: 'off' });
    expect(g.maxRepairRounds).toBe(5);
    await flush();
    orch.adoptStrategy(g.id, 'adoptA');
    await flush();
    orch.finalize(g.id);
    await flush();

    expect(g.stage).toBe('done');
    expect(g.repairRound).toBe(5);
    expect(g.outcome).toBe('undelivered');
    expect(g.delivered).toBe(false);
  }, 60000);

  it('T2 审计通过 → delivered；人工放行 → overridden（delivered 仍为 true）', async () => {
    const { host } = makeHarness({
      [AUDITOR_SID]: [{ transcript: PASS }],
      [BUILDER_SID]: [{ transcript: BUILD_DONE }],
    });
    const g = makeGroup();
    const orch = new RaceOrchestrator(host, [g]);
    orch.resume(g.id);
    await flush();
    expect(g.outcome).toBe('delivered');
    expect(g.delivered).toBe(true);
    expect(raceOutcome(g)).toBe('delivered');
  }, 60000);

  it('T3 cancel() → aborted，且不被误判成「需要处理」', async () => {
    // 审计 FAIL 后停在 repairing 前的一刻：cancel 应记 aborted，
    // 而不是因为「audit FAIL + delivered=false」被当成预算耗尽。
    const { host } = makeHarness({
      [AUDITOR_SID]: [{ transcript: FAIL }, { transcript: FAIL }],
      [BUILDER_SID]: [{ transcript: BUILD_DONE }, { transcript: '已修复。REPAIR_DECISION: ACCEPT_ALL' }],
    });
    const g = makeGroup();
    const orch = new RaceOrchestrator(host, [g]);
    orch.resume(g.id);
    await flush(20);
    orch.cancel(g.id);
    await flush();

    expect(g.stage).toBe('done');
    expect(g.outcome).toBe('aborted');
    expect(g.delivered).toBe(false);
    // 中止不是「待处理」：用户自己停的，不需要任何动作。
    expect(raceOutcome(g)).not.toBe('undelivered');
  }, 60000);

  it('T4 done 是硬终态：在途阶段链晚到的 setStage 不得把赛马推回工作阶段', async () => {
    const { host, events } = makeHarness({
      [AUDITOR_SID]: [{ transcript: FAIL }],
      [BUILDER_SID]: [{ transcript: BUILD_DONE }],
    });
    const g = makeGroup();
    const orch = new RaceOrchestrator(host, [g]);
    orch.resume(g.id);
    await flush(20);
    orch.cancel(g.id);
    await flush();
    expect(g.stage).toBe('done');

    // 模拟在途链晚到：直接调私有 setStage 把阶段推回 auditing（等价于旧实现
    // 里 runAuditing 入口无守卫时会发生的事）。封口令必须拒绝。
    const internal = orch as unknown as { setStage: (g: RaceGroup, s: string) => void };
    internal.setStage(g, 'auditing');
    expect(g.stage).toBe('done');
    expect(g.outcome).toBe('aborted');
    // 封口令拦下后不得产生阶段流转事件（UI 不会看到赛马复活）。
    const stageEvents = events.filter((e) => e.type === 'race.stage');
    const lastStage = stageEvents[stageEvents.length - 1]?.stage;
    expect(lastStage).toBe('done');
  }, 60000);

  it('T5 overrideAudit 门卫：预算耗尽可事后放行；中止不得被标成人工放行', async () => {
    const { host } = makeHarness({
      [AUDITOR_SID]: [{ transcript: FAIL }, { transcript: FAIL }, { transcript: FAIL }, { transcript: FAIL }],
      [BUILDER_SID]: [{ transcript: BUILD_DONE }, { transcript: '已修复。REPAIR_DECISION: ACCEPT_ALL' }, { transcript: '已修复。REPAIR_DECISION: ACCEPT_ALL' }, { transcript: '已修复。REPAIR_DECISION: ACCEPT_ALL' }],
    });
    const g = makeGroup({ maxRepairRounds: 3 });
    const orch = new RaceOrchestrator(host, [g]);
    orch.resume(g.id);
    await flush();
    expect(g.outcome).toBe('undelivered');

    // 终态放行：从 undelivered 翻成 overridden（决策 2 的入口依赖这条）。
    orch.overrideAudit(g.id);
    expect(g.outcome).toBe('overridden');
    expect(g.delivered).toBe(true);
    expect(g.auditOverridden).toBe(true);
  }, 60000);

  it('T6 overrideAudit 门卫：中止的场次拒绝放行（防「我自己停的」被标成已交付）', async () => {
    const { host } = makeHarness({
      [AUDITOR_SID]: [{ transcript: FAIL }, { transcript: FAIL }],
      [BUILDER_SID]: [{ transcript: BUILD_DONE }, { transcript: '已修复。REPAIR_DECISION: ACCEPT_ALL' }],
    });
    const g = makeGroup();
    const orch = new RaceOrchestrator(host, [g]);
    orch.resume(g.id);
    await flush(20);
    orch.cancel(g.id);
    await flush();
    expect(g.outcome).toBe('aborted');

    orch.overrideAudit(g.id);
    // 门卫拒绝：outcome 保持 aborted、未标记人工放行、产物不得被回流。
    expect(g.outcome).toBe('aborted');
    expect(g.auditOverridden).toBeUndefined();
    expect(g.delivered).toBe(false);
  }, 60000);

  it('P1-2 building 仅存在 stageNotes.builder 且无前任脏改动时不注入「保留前任改动」；cleanRedo 启用干净基线导语并在回合完成后清除', async () => {
    const capturedPrompts: string[] = [];
    const h = makeHarness({
      [BUILDER_SID]: [{ transcript: BUILD_DONE }],
      [AUDITOR_SID]: [{ transcript: PASS }],
    });
    const origPrompt = h.host.prompt;
    h.host = {
      ...h.host,
      prompt: async (sessionId, text, effort, attachments, echoId, cmdId) => {
        if (sessionId === BUILDER_SID) capturedPrompts.push(text);
        return origPrompt(sessionId, text, effort, attachments, echoId, cmdId);
      },
    };
    const gNotesOnly = makeGroup({
      id: 'race-notes-only',
      stageNotes: { builder: [{ id: 'n1', text: '注意校验空输入' }] },
      builderSessions: undefined,
      builderHandoff: undefined,
    });
    const orch1 = new RaceOrchestrator(h.host, [gNotesOnly]);
    orch1.resume(gNotesOnly.id);
    await flush();

    expect(capturedPrompts[0]).toContain('注意校验空输入');
    expect(capturedPrompts[0]).not.toContain('接手纪律');
    expect(capturedPrompts[0]).not.toContain('保留前任已正确落实的改动');
    expect(gNotesOnly.stage).toBe('done');

    const capturedCleanPrompts: string[] = [];
    const h2 = makeHarness({
      [BUILDER_SID]: [{ transcript: BUILD_DONE }],
      [AUDITOR_SID]: [{ transcript: PASS }],
    });
    const origPrompt2 = h2.host.prompt;
    h2.host = {
      ...h2.host,
      prompt: async (sessionId, text, effort, attachments, echoId, cmdId) => {
        if (sessionId === BUILDER_SID) capturedCleanPrompts.push(text);
        return origPrompt2(sessionId, text, effort, attachments, echoId, cmdId);
      },
    };
    const gClean = makeGroup({
      id: 'race-clean-redo',
      cleanRedo: true,
      stageNotes: { builder: [{ id: 'n2', text: '重做时补单测' }] },
      builderSessions: undefined,
      builderHandoff: undefined,
    });
    const orch2 = new RaceOrchestrator(h2.host, [gClean]);
    orch2.resume(gClean.id);
    await flush();

    expect(capturedCleanPrompts[0]).toContain('干净回退至基线');
    expect(capturedCleanPrompts[0]).toContain('重做时补单测');
    expect(capturedCleanPrompts[0]).not.toContain('保留前任已正确落实的改动');
    expect(gClean.cleanRedo).toBeUndefined();
    expect(gClean.stage).toBe('done');
  }, 60000);
});
