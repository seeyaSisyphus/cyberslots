/**
 * 赛马修复回环台账的编排器回归测试（2026-09-26）。
 *
 * 背景：修复回环此前只留「最后一轮」的 `race.audit` + 一个 `repairRound`
 * 计数。UI 因此既说不清回环属于哪个节点（截图里「修复第 1 轮」挂在审计
 * 节点下，看着像审计的子状态），也无法回答「第 1 轮修了什么、为什么被退回」。
 * 本文件锁住编排器侧的三条契约：
 *
 *  ① 每轮修复落一条台账（触发报告 + 表态 + 消息锚点 + 重审结论），
 *     round 与 repairRound 同口径；
 *  ② 执行者表态如实入账（含「未表态」这一档，不假装它同意了）；
 *  ③ 中断恢复不白烧回合：台账里已有表态时直接重审，不重跑执行者。
 *
 * 切面：persisted `stage:'building'` 的 RaceGroup + `resume()` 直入
 * runBuilding → runAuditing → runRepair，跳过规划/反驳/裁判六回合。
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

import type { RaceGroup, RaceRepairRound, RaceRoleConfigs } from '@shared/race';
import { MAX_AUDIT_ISSUES } from '@shared/raceAuditParser';
import { RaceNotDeliveredError } from './raceChainError';
import { RaceOrchestrator, type RaceSessionHost, type RaceSpawnSpec } from './RaceOrchestrator';

const dirs: string[] = [];
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'race-ledger-'));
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

type Canned = { transcript: string; promptError?: Error; hangPrompt?: boolean };

interface Harness {
  host: RaceSessionHost;
  prompts: Array<{ sessionId: string; text: string; echoMessageId?: string }>;
  spawns: RaceSpawnSpec[];
  /** 捕获的 race 事件（按 type 归类）。 */
  events: Array<{ type: string; [k: string]: unknown }>;
  /** 每次 host.persist 落盘时的深拷贝快照（用于验证崩溃窗口持久态）。 */
  persistedSnapshots: RaceGroup[][];
}

/** 回合驱动器：prompt 被调时同步弹出该会话下一条罐装交卷（纯微任务推进）。 */
function makeHarness(canned: Record<string, Canned[]>): Harness {
  const listeners = new Map<string, (stopReason: string, usage?: unknown, quotaExhausted?: boolean, costUsd?: number) => void>();
  const queues = new Map<string, Canned[]>(Object.entries(canned).map(([k, v]) => [k, [...v]]));
  const prompts: Harness['prompts'] = [];
  const spawns: RaceSpawnSpec[] = [];
  const events: Harness['events'] = [];
  const persistedSnapshots: RaceGroup[][] = [];
  const lastTranscript = new Map<string, string>();
  let seq = 0;
  const host: RaceSessionHost = {
    spawn: async (spec) => {
      spawns.push(spec);
      seq += 1;
      return `role-spawned-${seq}`;
    },
    prompt: async (sessionId, text, _effort, _attachments, echoMessageId) => {
      prompts.push({ sessionId, text, echoMessageId });
      const next = queues.get(sessionId)?.shift();
      if (next?.hangPrompt) return new Promise<void>(() => undefined);
      if (next?.promptError) throw next.promptError;
      lastTranscript.set(sessionId, next?.transcript ?? '已按方案实施完毕。');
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
    persist: (groups) => {
      persistedSnapshots.push(JSON.parse(JSON.stringify(groups)) as RaceGroup[]);
    },
  };
  return { host, prompts, spawns, events, persistedSnapshots };
}

async function flush(times = 80): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

function makeGroup(extra: Partial<RaceGroup> = {}): RaceGroup {
  return {
    id: 'race-ledger',
    prompt: '把 X 改成 Y',
    cwd: 'D:/repo',
    roles: ROLES,
    stage: 'building',
    // builder 与 auditor 都预置 → 不 spawn，会话 id 直接可控。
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

const FAIL_1 = '### 必须修复的问题\n1. SessionPage.tsx:10 缺少 SessionPage 的定位事务实现，导致无法定位。\nVERDICT: FAIL';
const FAIL_2 = '### 必须修复的问题\n1. RacePage.test.tsx:10 验收用例缺失，A–F 六组均未落地，导致回归失败。\nVERDICT: FAIL';
const PASS = '## 审计结论\n实现与方案一致。\nVERDICT: PASS';

/** builder 会话的罐装序列首项 = build 回合（resume 自 building 时先跑它），
 *  其后依次是各轮修复 —— 少排一项会让修复轮吃到默认交卷。 */
const BUILD_DONE = '已按方案实施完毕。';

describe('赛马修复回环台账', () => {
  it('T1 逐轮落账：两轮修复各留触发报告 + 表态 + 重审结论，round 与 repairRound 同口径', async () => {
    const { host } = makeHarness({
      [AUDITOR_SID]: [
        { transcript: FAIL_1 },
        { transcript: FAIL_2 },
        { transcript: PASS },
      ],
      [BUILDER_SID]: [
        { transcript: BUILD_DONE },
        { transcript: '已修复定位事务。\nREPAIR_DECISION: ACCEPT_ALL' },
        { transcript: '补齐了用例。\nREPAIR_DECISION: ACCEPT_PARTIAL' },
      ],
    });
    const g = makeGroup();
    const orch = new RaceOrchestrator(host, [g]);
    orch.resume(g.id);
    await flush();

    expect(g.repairRound).toBe(2);
    const hist = g.repairHistory ?? [];
    expect(hist).toHaveLength(2);

    // 轮次序号与 repairRound 同口径（1 基）。
    expect(hist.map((h) => h.round)).toEqual([1, 2]);
    // 每轮的触发报告是**打回它的那份 FAIL**（不是最新审计）。
    expect(hist[0]!.trigger.issues[0]).toContain('定位事务');
    expect(hist[1]!.trigger.issues[0]).toContain('验收用例缺失');
    // 每轮的重审结论各自入账：第 1 轮仍 FAIL，第 2 轮 PASS。
    expect(hist[0]!.outcome?.passed).toBe(false);
    expect(hist[1]!.outcome?.passed).toBe(true);
    // 表态如实入账（含「部分接受」这一档）。
    expect(hist[0]!.decision).toBe('accept_all');
    expect(hist[1]!.decision).toBe('accept_partial');
    // 每轮都有消息锚点与起止时刻（回看切分与时长展示的数据源）。
    expect(hist[0]!.builderMessageId).toBeTruthy();
    expect(hist[1]!.builderMessageId).toBeTruthy();
    expect(hist[0]!.builderMessageId).not.toBe(hist[1]!.builderMessageId);
    expect(hist[0]!.endedAt).toBeGreaterThanOrEqual(hist[0]!.startedAt);
    // 收官：审计通过并交付。
    expect(g.stage).toBe('done');
    expect(g.delivered).toBe(true);
  }, 60000);

  it('T2 锚点经 host.prompt 透传（回看据此切分本轮泳道）', async () => {
    const { host, prompts } = makeHarness({
      [AUDITOR_SID]: [{ transcript: FAIL_1 }, { transcript: PASS }],
      [BUILDER_SID]: [{ transcript: BUILD_DONE }, { transcript: '修好了。\nREPAIR_DECISION: ACCEPT_ALL' }],
    });
    const g = makeGroup();
    const orch = new RaceOrchestrator(host, [g]);
    orch.resume(g.id);
    await flush();

    const repairPromptCall = prompts.find((p) => p.text.includes('REPAIR_DECISION'));
    expect(repairPromptCall).toBeTruthy();
    // 锚点 id 与台账里记录的一致 —— 两处对不上时回看会切错区间。
    expect(repairPromptCall!.echoMessageId).toBe(g.repairHistory![0]!.builderMessageId);
    // build 回合（非修复）不带锚点：它不参与逐轮切分。
    const buildCall = prompts.find((p) => p.sessionId === BUILDER_SID && !p.text.includes('REPAIR_DECISION'));
    expect(buildCall?.echoMessageId).toBeUndefined();
  }, 60000);

  it('T3 未表态如实入账（decision 缺省），控制流仍按接受继续', async () => {
    const { host } = makeHarness({
      [AUDITOR_SID]: [{ transcript: FAIL_1 }, { transcript: PASS }],
      // 旧执行者：没输出裁决行，也没说拒绝。
      [BUILDER_SID]: [{ transcript: BUILD_DONE }, { transcript: '我看了这些问题，做了一些调整。' }],
    });
    const g = makeGroup();
    const orch = new RaceOrchestrator(host, [g]);
    orch.resume(g.id);
    await flush();

    expect(g.repairHistory).toHaveLength(1);
    // 关键：不能假装它同意了（显示成「全部接受」会让用户以为逐条认了）。
    expect(g.repairHistory![0]!.decision).toBeUndefined();
    expect(g.repairHistory![0]!.outcome?.passed).toBe(true);
    expect(g.delivered).toBe(true);
  }, 60000);

  it('T4 中断恢复：台账已有表态 → 直接重审，不重跑执行者（不白烧回合）', async () => {
    // 造一条「修完但重审未跑」的现场：台账里 decision 已落、outcome 缺省。
    const openRound: RaceRepairRound = {
      round: 1,
      trigger: { passed: false, issues: ['缺少定位事务'], body: FAIL_1 },
      decision: 'accept_all',
      builderMessageId: 'u-r1',
      startedAt: 1,
    };
    const { host, prompts } = makeHarness({
      [AUDITOR_SID]: [{ transcript: PASS }],
      [BUILDER_SID]: [{ transcript: '不该被调到。\nREPAIR_DECISION: ACCEPT_ALL' }],
    });
    const g = makeGroup({ stage: 'repairing', repairRound: 1, repairHistory: [openRound] });
    const orch = new RaceOrchestrator(host, [g]);
    orch.resume(g.id);
    await flush();

    // 执行者一次都没被叫（修复回合已收笔），直接进重审并收官。
    expect(prompts.filter((p) => p.text.includes('REPAIR_DECISION'))).toHaveLength(0);
    expect(g.repairHistory![0]!.outcome?.passed).toBe(true);
    expect(g.stage).toBe('done');
    expect(g.delivered).toBe(true);
  }, 60000);

  it('T5 台账缺失的存量数据恢复：按 g.audit 现场补一条，不重复计轮', async () => {
    const { host, prompts } = makeHarness({
      [AUDITOR_SID]: [{ transcript: PASS }],
      [BUILDER_SID]: [{ transcript: '已修。\nREPAIR_DECISION: ACCEPT_ALL' }],
    });
    // 升级前的持久化数据：stage 停在 repairing、有 audit，但没有 repairHistory。
    const g = makeGroup({
      stage: 'repairing',
      repairRound: 1,
      audit: { passed: false, issues: ['缺少定位事务'], body: FAIL_1 },
    });
    const orch = new RaceOrchestrator(host, [g]);
    orch.resume(g.id);
    await flush();

    // 现场补的台账：轮次沿用 repairRound（不 +1，配额语义不变）。
    expect(g.repairRound).toBe(1);
    expect(g.repairHistory).toHaveLength(1);
    expect(g.repairHistory![0]!.round).toBe(1);
    expect(g.repairHistory![0]!.trigger.issues[0]).toContain('定位事务');
    // 补账后仍会重跑该轮修复回合（它确实没跑过）。
    expect(prompts.filter((p) => p.text.includes('REPAIR_DECISION'))).toHaveLength(1);
    expect(g.delivered).toBe(true);
  }, 60000);

  it('T6 台账随 race.repair 事件外发（渲染层不必自己推合并规则）', async () => {
    const { host, events } = makeHarness({
      [AUDITOR_SID]: [{ transcript: FAIL_1 }, { transcript: PASS }],
      [BUILDER_SID]: [{ transcript: BUILD_DONE }, { transcript: '已修。\nREPAIR_DECISION: ACCEPT_ALL' }],
    });
    const g = makeGroup();
    const orch = new RaceOrchestrator(host, [g]);
    orch.resume(g.id);
    await flush();

    const repairs = events.filter((e) => e.type === 'race.repair');
    // 至少：开轮 + 表态收笔 + 重审回填（三处都改表，都要外发）。
    expect(repairs.length).toBeGreaterThanOrEqual(3);
    const last = repairs[repairs.length - 1] as unknown as { repairHistory: RaceRepairRound[] };
    expect(last.repairHistory).toHaveLength(1);
    expect(last.repairHistory[0]!.outcome?.passed).toBe(true);
  }, 60000);

  it('T7 P0-2 decision 缺省时（未写 REPAIR_DECISION）：已 endedAt 无 outcome 恢复直接重审；已有 outcome（reopen 后停摆恢复）正式开新轮', async () => {
    // 场景 A：builder 未输出 REPAIR_DECISION（decision 缺省）但回合已结束（endedAt 已写）且尚未重审（outcome 缺省）
    const endedNoDecision: RaceRepairRound = {
      round: 1,
      trigger: { passed: false, issues: ['缺少定位事务'], body: FAIL_1 },
      builderMessageId: 'u-r1',
      startedAt: 1,
      endedAt: 2,
    };
    const { host: h1, prompts: p1 } = makeHarness({
      [AUDITOR_SID]: [{ transcript: PASS }],
      [BUILDER_SID]: [{ transcript: '不该再跑这轮。' }],
    });
    const g1 = makeGroup({
      stage: 'repairing',
      repairRound: 1,
      maxRepairRounds: 3,
      audit: { passed: false, issues: ['缺少定位事务'], body: FAIL_1 },
      repairHistory: [endedNoDecision],
    });
    const orch1 = new RaceOrchestrator(h1, [g1]);
    orch1.resume(g1.id);
    await flush();

    expect(p1.filter((p) => p.text.includes('REPAIR_DECISION'))).toHaveLength(0);
    expect(g1.repairRound).toBe(1);
    expect(g1.repairHistory![0]!.outcome?.passed).toBe(true);
    expect(g1.delivered).toBe(true);

    // 场景 B：reopen 后回退失败停摆恢复：末轮 decision 缺省但已有 FAIL outcome → 正式开第 2 轮修复，不重跑已结束的第 1 轮
    const settledNoDecision: RaceRepairRound = {
      round: 1,
      trigger: { passed: false, issues: ['缺少定位事务'], body: FAIL_1 },
      builderMessageId: 'u-r1',
      startedAt: 1,
      endedAt: 2,
      outcome: { passed: false, issues: ['仍缺少定位事务'], body: FAIL_1 },
    };
    const { host: h2, prompts: p2 } = makeHarness({
      [BUILDER_SID]: [{ transcript: '已修第 2 轮。\nREPAIR_DECISION: ACCEPT_ALL' }],
      [AUDITOR_SID]: [{ transcript: PASS }],
    });
    const g2 = makeGroup({
      stage: 'repairing',
      interrupted: true,
      repairRound: 1,
      maxRepairRounds: 3,
      audit: { passed: false, issues: ['仍缺少定位事务'], body: FAIL_1 },
      repairHistory: [settledNoDecision],
    });
    const orch2 = new RaceOrchestrator(h2, [g2]);
    orch2.resume(g2.id);
    await flush();

    expect(g2.repairRound).toBe(2);
    expect(g2.repairHistory).toHaveLength(2);
    expect(p2.filter((p) => p.text.includes('REPAIR_DECISION'))).toHaveLength(1);
    expect(g2.repairHistory![1]!.outcome?.passed).toBe(true);
    expect(g2.delivered).toBe(true);
  }, 60000);

  it('T8 嵌套审计问题统计与修复清单完整透传：清单区精确 1–10 项、内存/事件同步纠偏、在途 resume 补发与拦截回滚', async () => {
    const nestedBody = [
      '### 必须修复的问题',
      ...Array.from({ length: 10 }, (_, i) => [
        `${i + 1}. **第 ${i + 1} 处阻塞问题**：src/m${i + 1}.ts:10 模块边界缺失，导致异常。`,
        `   - 子项说明 ${i + 1}-1：文件定位。`,
        `   - 子项说明 ${i + 1}-2：补充单测。`,
      ]).flat(),
    ].join('\n');
    const nestedFail = `${nestedBody}\nVERDICT: FAIL`;
    const checklistOf = (msg: string): string => {
      const idx = msg.indexOf('【完整审计报告');
      expect(idx).toBeGreaterThan(0);
      return msg.slice(0, idx);
    };

    // 场景 A：新跑审计 -> g.audit.issues 为 10 条（非 20），且修复提示词顶部清单区本身完整包含第 1–10 点
    const { host: h1, prompts: p1 } = makeHarness({
      [AUDITOR_SID]: [{ transcript: nestedFail }, { transcript: PASS }],
      [BUILDER_SID]: [{ transcript: BUILD_DONE }, { transcript: '已全部修复。\nREPAIR_DECISION: ACCEPT_ALL' }],
    });
    const g1 = makeGroup();
    const orch1 = new RaceOrchestrator(h1, [g1]);
    orch1.resume(g1.id);
    await flush();

    expect(g1.repairHistory).toHaveLength(1);
    expect(g1.repairHistory![0]!.trigger.issues).toHaveLength(10);
    expect(g1.repairHistory![0]!.trigger.issues[9]).toContain('第 10 处阻塞问题');
    const repairMsg1 = p1.find((p) => p.text.includes('REPAIR_DECISION'))!.text;
    const checklist1 = checklistOf(repairMsg1);
    for (let i = 1; i <= 10; i++) {
      expect(checklist1).toContain(`${i}. **第 ${i} 处阻塞问题**`);
    }
    expect(checklist1).not.toContain('子项说明');
    expect(repairMsg1).toContain('子项说明 10-2');

    // 场景 B：存量被旧解析器截成 20 条扁平行的 repairing（尚未首发）状态恢复 ->
    // 编排器接管即同步纠偏内存 audit / trigger 与广播事件，且顶部清单区精确为 1–10 项
    const legacyFlat20 = nestedBody
      .split('\n')
      .slice(1)
      .map((l) => l.trim().replace(/^(?:\d+\.\s+|-\s+)/, ''))
      .slice(0, 20);
    const staleTrigger = { passed: false, issues: legacyFlat20, body: nestedBody };
    const { host: h2, prompts: p2, events: e2 } = makeHarness({
      [BUILDER_SID]: [{ transcript: '已修。\nREPAIR_DECISION: ACCEPT_ALL' }],
      [AUDITOR_SID]: [{ transcript: PASS }],
    });
    const g2 = makeGroup({
      stage: 'repairing',
      interrupted: true,
      repairRound: 1,
      audit: staleTrigger,
      repairHistory: [{ round: 1, trigger: staleTrigger, startedAt: 1 }],
    });
    const orch2 = new RaceOrchestrator(h2, [g2]);
    // 构造接管后内存中 g2.audit 与 trigger 已立即收敛为 10 条（无账实分裂）
    expect(g2.audit?.issues).toHaveLength(10);
    expect(g2.repairHistory![0]!.trigger.issues).toHaveLength(10);
    expect(g2.repairHistory![0]!.triggerReconciledPending).toBeUndefined();
    orch2.resume(g2.id);
    await flush();

    const repairMsg2 = p2.find((p) => p.text.includes('REPAIR_DECISION'))!.text;
    const checklist2 = checklistOf(repairMsg2);
    for (let i = 1; i <= 10; i++) {
      expect(checklist2).toContain(`${i}. **第 ${i} 处阻塞问题**`);
    }
    expect(checklist2).not.toContain('11. ');
    expect(checklist2).not.toContain('20. ');
    const repairEvs2 = e2.filter((ev) => ev.type === 'race.repair') as unknown as Array<{ repairHistory: RaceRepairRound[] }>;
    expect(repairEvs2.length).toBeGreaterThan(0);
    expect(repairEvs2[0]!.repairHistory[0]!.trigger.issues).toHaveLength(10);
    expect(g2.delivered).toBe(true);

    // 场景 C（Kimi P0-2）：旧版已向当前 builder 发出残缺 20 条清单（builderStartedFor === BUILDER_SID），
    // 升级重启后 resume 必须改发一次增量补遗提示词；若首次派发被未送达拦截，须保留 triggerReconciledPending 待下次补发
    const { host: h3, prompts: p3 } = makeHarness({
      [BUILDER_SID]: [
        { transcript: '', promptError: new RaceNotDeliveredError('blocked', 'aborted') },
        { transcript: '已保留前序改动并补修 5–10 项。\nREPAIR_DECISION: ACCEPT_ALL' },
      ],
      [AUDITOR_SID]: [{ transcript: PASS }],
    });
    const g3 = makeGroup({
      stage: 'repairing',
      interrupted: true,
      repairRound: 1,
      audit: { passed: false, issues: [...legacyFlat20], body: nestedBody },
      repairHistory: [
        {
          round: 1,
          trigger: { passed: false, issues: [...legacyFlat20], body: nestedBody },
          startedAt: 1,
          builderStartedFor: BUILDER_SID,
          builderAcceptedFor: BUILDER_SID,
        },
      ],
    });
    const orch3 = new RaceOrchestrator(h3, [g3]);
    expect(g3.repairHistory![0]!.trigger.issues).toHaveLength(10);
    expect(g3.repairHistory![0]!.triggerReconciledPending).toBe(true);

    // 第一次 resume 遭遇未送达拦截 → 回滚保留 builderStartedFor 与 triggerReconciledPending
    orch3.resume(g3.id);
    await flush();
    expect(g3.repairHistory![0]!.builderStartedFor).toBe(BUILDER_SID);
    expect(g3.repairHistory![0]!.triggerReconciledPending).toBe(true);

    // 第二次 resume 成功送达增量补遗（保留已有改动 + 清单区完整 1–10 项），随后清除标记并过审交付
    orch3.resume(g3.id);
    await flush();
    expect(p3.filter((p) => p.sessionId === BUILDER_SID)).toHaveLength(2);
    const addendumMsg = p3.filter((p) => p.sessionId === BUILDER_SID)[1]!.text;
    expect(addendumMsg).toContain('保留你已完成的正确改动');
    const addendumChecklist = checklistOf(addendumMsg);
    for (let i = 1; i <= 10; i++) {
      expect(addendumChecklist).toContain(`${i}. **第 ${i} 处阻塞问题**`);
    }
    expect(g3.repairHistory![0]!.triggerReconciledPending).toBeUndefined();
    expect(g3.delivered).toBe(true);

    // 场景 D（第二轮 Kimi P1-5 崩溃窗口耐久性）：startTurn 已落盘但引擎尚未确认受理（prompt 悬挂）时进程崩溃重启，
    // 落盘快照中的 triggerReconciledPending 必须仍为 true，重启后 resume 仍补发完整 1–10 清单
    const { host: hCrash, persistedSnapshots: crashSnaps } = makeHarness({
      [BUILDER_SID]: [{ transcript: '', hangPrompt: true }],
    });
    const gCrash = makeGroup({
      stage: 'repairing',
      interrupted: true,
      repairRound: 1,
      audit: { passed: false, issues: [...legacyFlat20], body: nestedBody },
      repairHistory: [
        {
          round: 1,
          trigger: { passed: false, issues: [...legacyFlat20], body: nestedBody },
          startedAt: 1,
          builderStartedFor: BUILDER_SID,
          builderAcceptedFor: BUILDER_SID,
        },
      ],
    });
    const orchCrash = new RaceOrchestrator(hCrash, [gCrash]);
    orchCrash.resume(gCrash.id);
    await flush();

    // startTurn 已落盘，但 prompt 尚未受理 → 磁盘快照仍保留 triggerReconciledPending: true
    expect(crashSnaps.length).toBeGreaterThan(0);
    const persistedBeforeCrash = crashSnaps[crashSnaps.length - 1]![0]!;
    expect(persistedBeforeCrash.repairHistory![0]!.builderStartedFor).toBe(BUILDER_SID);
    expect(persistedBeforeCrash.repairHistory![0]!.triggerReconciledPending).toBe(true);

    // 模拟进程重启，从崩溃前落盘快照恢复并 resume → 依然发出增量补遗并正常过审交付
    const { host: hRecovered, prompts: pRecovered } = makeHarness({
      [BUILDER_SID]: [{ transcript: '崩溃恢复后已补齐 1–10。\nREPAIR_DECISION: ACCEPT_ALL' }],
      [AUDITOR_SID]: [{ transcript: PASS }],
    });
    const recoveredGroup: RaceGroup = { ...persistedBeforeCrash, interrupted: true };
    const orchRecovered = new RaceOrchestrator(hRecovered, [recoveredGroup]);
    orchRecovered.resume(recoveredGroup.id);
    await flush();

    const recoveredMsg = pRecovered.find((p) => p.sessionId === BUILDER_SID)!.text;
    expect(recoveredMsg).toContain('保留你已完成的正确改动');
    const recoveredChecklist = checklistOf(recoveredMsg);
    for (let i = 1; i <= 10; i++) {
      expect(recoveredChecklist).toContain(`${i}. **第 ${i} 处阻塞问题**`);
    }
    expect(recoveredGroup.repairHistory![0]!.triggerReconciledPending).toBeUndefined();
    expect(recoveredGroup.delivered).toBe(true);
  }, 60000);

  it('T9 截断元数据端到端贯通：恰好 100 项不置 issuesTruncated，101 项置位并透传至事件、台账与修复提示词', async () => {
    const makeReport = (n: number) =>
      [
        '### 必须修复的问题',
        ...Array.from({ length: n }, (_, i) => `${i + 1}. **独立问题 #${i + 1}**：src/f${i + 1}.ts:1 缺少边界校验与测试覆盖，导致异常。`),
        'VERDICT: FAIL',
      ].join('\n');

    // 恰好 100 项：不截断，不输出截断提示
    const { host: h100, prompts: p100, events: e100 } = makeHarness({
      [AUDITOR_SID]: [{ transcript: makeReport(MAX_AUDIT_ISSUES) }, { transcript: PASS }],
      [BUILDER_SID]: [{ transcript: BUILD_DONE }, { transcript: '已修。\nREPAIR_DECISION: ACCEPT_ALL' }],
    });
    const g100 = makeGroup();
    const orch100 = new RaceOrchestrator(h100, [g100]);
    orch100.resume(g100.id);
    await flush();

    expect(g100.repairHistory![0]!.trigger.issues).toHaveLength(MAX_AUDIT_ISSUES);
    expect(g100.repairHistory![0]!.trigger.issuesTruncated).toBeUndefined();
    const auditEv100 = e100.find((ev) => ev.type === 'race.audit' && ev.passed === false);
    expect(auditEv100?.issuesTruncated).toBeUndefined();
    const repairMsg100 = p100.find((p) => p.text.includes('REPAIR_DECISION'))!.text;
    expect(repairMsg100).not.toContain(`仅列出前 ${MAX_AUDIT_ISSUES} 项`);

    // 101 项：置 issuesTruncated=true，贯穿 race.audit 事件、台账 trigger 与修复提示词
    const { host: h101, prompts: p101, events: e101 } = makeHarness({
      [AUDITOR_SID]: [{ transcript: makeReport(MAX_AUDIT_ISSUES + 1) }, { transcript: PASS }],
      [BUILDER_SID]: [{ transcript: BUILD_DONE }, { transcript: '已修。\nREPAIR_DECISION: ACCEPT_ALL' }],
    });
    const g101 = makeGroup();
    const orch101 = new RaceOrchestrator(h101, [g101]);
    orch101.resume(g101.id);
    await flush();

    expect(g101.repairHistory![0]!.trigger.issues).toHaveLength(MAX_AUDIT_ISSUES);
    expect(g101.repairHistory![0]!.trigger.issuesTruncated).toBe(true);
    const auditEv101 = e101.find((ev) => ev.type === 'race.audit' && ev.passed === false);
    expect(auditEv101?.issuesTruncated).toBe(true);
    const repairMsg101 = p101.find((p) => p.text.includes('REPAIR_DECISION'))!.text;
    expect(repairMsg101).toContain(`仅列出前 ${MAX_AUDIT_ISSUES} 项`);
  }, 60000);
});
