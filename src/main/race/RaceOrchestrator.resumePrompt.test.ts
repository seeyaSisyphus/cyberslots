/**
 * 赛马中断恢复的提示词口径回归测试（2026-09-29 用户报障）。
 *
 * 事故：执行阶段（building）被打断后点「继续」，执行者收到的又是**整份
 * 【最终方案】**（`builderPrompt`），于是把已经在盘上做了一半的改动从头再做
 * 一遍。根因是 `runBuilding` 无条件发首试文案 —— 它没有「本阶段是否已开跑过」
 * 的判据（对比 `runRacerTurn` 有 `artifacts[key]` 跳过守卫）。修复回合
 * （repairing）同形态：重发整份问题清单而非「从中断点继续」。
 *
 * 修法 = 持久化标记（`RaceGroup.buildingStartedFor` / `RaceRepairRound.builderStartedFor`，
 * 存**会话 id**）：id 与当前 builder 会话一致 → 发「从中断点继续」；
 * 不一致或为空 → 发整份方案 / 整份问题清单。
 *
 * 本文件锁这些边界：
 *   T1 building 首次进入发整份方案，并落标记（= 当前会话 id）。
 *   T2 building 中断恢复发「从中断点继续」，**不再**重发方案。
 *   T3 切离 building 即清标记（否则回炉再进会只发「继续」而执行者手里没有方案）。
 *   T3b 标记已作废时进入 building 必发整份方案。
 *   T4 派发被安全门拦下且**本次是首发** → 标记撤回。
 *   T4b repairing 首发被拦 → 撤回该轮标记（T4 的 repair 侧孪生）。
 *   T5 repairing 中断恢复同口径发「继续」。
 *   T6 resume 在途重入早退（双端同点不会双发、不会把错误写回正常场次）。
 *   T7 **会话被换掉**（重 spawn 空白会话）时退回整份方案 —— 存 id 而非布尔的
 *      全部意义所在。
 *   T8 已送达过方案的会话被拦下 → **不得**抹掉标记（撤回只对首发成立）。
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
import { RaceOrchestrator, type RaceSessionHost } from './RaceOrchestrator';

const dirs: string[] = [];
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'race-resume-prompt-'));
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

/** 带唯一标记的最终方案：断言「重发整份方案」时按它判定。 */
const FINAL_PLAN = '## 目标\n把 X 改成 Y。\n## 实施步骤\n1. 改 a.ts；\n2. 改 b.ts。\n## 验收标准\n单测全绿。';
const AUDIT_FAIL = '## 审计结论\n改动不完整。\n必须修复的问题\n- b.ts:1 改 b.ts 未完成，导致验收失败\nVERDICT: FAIL';

interface Sent {
  sessionId: string;
  text: string;
}

interface Harness {
  host: RaceSessionHost;
  sent: Sent[];
  events: RaceEvent[];
  endTurn: (sessionId: string, stopReason?: string) => void;
}

function makeHarness(opts: { failPromptFor?: (sessionId: string, text: string) => boolean } = {}): Harness {
  const listeners = new Map<string, (stopReason: string, usage?: unknown, quotaExhausted?: boolean, costUsd?: number) => void>();
  const transcript = new Map<string, string>();
  const sent: Sent[] = [];
  const events: RaceEvent[] = [];
  let seq = 0;
  const host: RaceSessionHost = {
    spawn: async () => {
      seq += 1;
      return `role-${seq}`;
    },
    prompt: async (sessionId, text) => {
      // 模拟自动化安全门：同步抛出且无重试（真实实现见 RaceManager.prompt）。
      if (opts.failPromptFor?.(sessionId, text)) {
        throw new Error('AUTOMATED_PROMPT_BLOCKED:running: 会话正在运行，自动发送已拦截');
      }
      sent.push({ sessionId, text });
      transcript.set(sessionId, text);
    },
    cancelTurn: () => undefined,
    transcript: (sessionId) => transcript.get(sessionId) ?? '',
    changesDigest: async () => 'M a.ts (+1/-1)',
    onTurnEnded: (sessionId, cb) => {
      listeners.set(sessionId, cb as never);
      return () => listeners.delete(sessionId);
    },
    emit: (_raceId, event) => {
      events.push(event);
    },
    persist: () => undefined,
  };
  return {
    host,
    sent,
    events,
    endTurn: (sessionId, stopReason = 'end_turn') => listeners.get(sessionId)?.(stopReason, undefined, false, undefined),
  };
}

async function flush(times = 80): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

function makeGroup(extra: Partial<RaceGroup> = {}): RaceGroup {
  return {
    id: 'race-resume-prompt',
    prompt: '把 X 改成 Y',
    cwd: 'D:/repo',
    roles: ROLES,
    stage: 'building',
    sessions: { builder: 'b1' },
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

/** 取发给 builder 的提示词（按发出顺序）。 */
const builderTexts = (h: Harness): string[] =>
  h.sent.filter((s) => s.sessionId === 'b1').map((s) => s.text);

describe('赛马中断恢复的提示词口径', () => {
  it('T1 building 首次进入发整份【最终方案】，并落 buildingStarted 标记', async () => {
    const h = makeHarness();
    const g = makeGroup();
    const orch = new RaceOrchestrator(h.host, [g]);
    orch.resume(g.id);
    await flush();

    const texts = builderTexts(h);
    expect(texts).toHaveLength(1);
    // 首次实施必须带整份方案（执行者手里没有任何上下文）
    expect(texts[0]).toContain('【最终方案】');
    expect(texts[0]).toContain(FINAL_PLAN);
    expect(g.buildingStartedFor).toBe('b1');
  });

  it('T2 building 中断恢复发「从中断点继续」，不再重发整份方案', async () => {
    const h = makeHarness();
    // 已开跑过且引擎已受理（模拟：首次进入时已发过方案、回合在飞时被打断）
    const g = makeGroup({ buildingStartedFor: 'b1', buildingAcceptedFor: 'b1', interrupted: true });
    const orch = new RaceOrchestrator(h.host, [g]);
    orch.resume(g.id);
    await flush();

    const texts = builderTexts(h);
    expect(texts).toHaveLength(1);
    // **不得**再出现整份方案 —— 这正是用户报障的实态
    expect(texts[0]).not.toContain('【最终方案】');
    expect(texts[0]).toContain('从中断点继续');
  });

  it('T3 切离 building 即清标记（否则回炉再进会只发「继续」而执行者手里没有方案）', async () => {
    const h = makeHarness();
    const g = makeGroup({ buildingStartedFor: 'b1', buildingAcceptedFor: 'b1' });
    const orch = new RaceOrchestrator(h.host, [g]);
    orch.resume(g.id);
    await flush();
    // 恢复链发的是「继续」（已开跑过）
    expect(builderTexts(h)[0]).toContain('从中断点继续');

    // 执行者收笔 → 编排器推进到 auditing → setStage 切离 building，标记必须作废
    h.endTurn('b1');
    await flush();
    expect(g.stage).toBe('auditing');
    expect(g.buildingStartedFor).toBeUndefined();
  });

  it('T3b 标记已作废时进入 building 必发整份方案（T3 清标记的目的）', async () => {
    const h = makeHarness();
    // buildingStarted 缺省（= 全新/已作废）→ 必须重发整份方案
    const g = makeGroup({ buildingStartedFor: undefined });
    const orch = new RaceOrchestrator(h.host, [g]);
    orch.resume(g.id);
    await flush();

    const texts = builderTexts(h);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain('【最终方案】');
    expect(texts[0]).not.toContain('从中断点继续');
  });

  it('T4 派发被安全门拦下 = 指令从未到达引擎 → 标记撤回', async () => {
    const h = makeHarness({ failPromptFor: (sid) => sid === 'b1' });
    const g = makeGroup();
    const orch = new RaceOrchestrator(h.host, [g]);
    orch.resume(g.id);
    await flush();

    // prompt 被拦，无任何成功投递
    expect(builderTexts(h)).toHaveLength(0);
    // 标记必须撤回：否则下次恢复会发「继续」而模型手里根本没有方案
    expect(g.buildingStartedFor).toBeUndefined();
  });

  it('T5 repairing 中断恢复同样发「继续」而非重发整份问题清单', async () => {
    const h = makeHarness();
    const g = makeGroup({
      stage: 'repairing',
      repairRound: 1,
      audit: { passed: false, issues: ['改 b.ts 未完成'], body: AUDIT_FAIL },
      repairHistory: [
        {
          round: 1,
          trigger: { passed: false, issues: ['改 b.ts 未完成'], body: AUDIT_FAIL },
          startedAt: 1,
          builderStartedFor: 'b1', // 本轮修复指令已发给该 builder（中断在收笔前）
          builderAcceptedFor: 'b1',
        },
      ],
    });
    const orch = new RaceOrchestrator(h.host, [g]);
    orch.resume(g.id);
    await flush();

    const texts = builderTexts(h);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain('从中断点继续');
    // 整份问题清单不得重发
    expect(texts[0]).not.toContain('改 b.ts 未完成');
  });

  it('T6 resume 在途重入早退：双端同点「继续」不会双发，也不把错误写回正常场次', async () => {
    // 双端各有入口（对话页横条 / 赛马页横幅）。没有在途守卫时，第二条链会撞
    // RaceManager.prompt 的 busy-guard 同步抛出 → safe() 把 interrupted/error
    // 写回 —— 第一条链明明在正常跑，界面却被标成「已打断」并弹错误横幅。
    const h = makeHarness();
    const g = makeGroup({ buildingStartedFor: 'b1', buildingAcceptedFor: 'b1', interrupted: true });
    const orch = new RaceOrchestrator(h.host, [g]);

    orch.resume(g.id); // 第一条链（builder 回合保持「在飞」，不 endTurn）
    await flush();
    orch.resume(g.id); // 第二条（模拟另一端点同一按钮）
    await flush();

    // 只发出一条 prompt
    expect(builderTexts(h)).toHaveLength(1);
    // 且没有被回置成「已打断 + 错误」
    expect(g.interrupted).toBe(false);
    expect(g.error).toBeUndefined();
  });

  it('T7 会话被换掉（重 spawn 空白会话）时退回整份方案 —— 存 id 而非布尔的全部意义', async () => {
    // 场景：标记记的是旧会话 'b1'，但 b1 已被删（外部删除/换配置重建），
    // ensureRole 重 spawn 出空白会话。此时发「继续」= 让模型接着干一件它
    // 没见过的活（手里没有方案）→ 必须退回整份方案。
    const h = makeHarness();
    const g = makeGroup({ buildingStartedFor: 'b1', sessions: {} }); // 会话登记已丢
    const orch = new RaceOrchestrator(h.host, [g]);
    orch.resume(g.id);
    await flush();

    // ensureRole 重 spawn（harness 返回 role-1），新会话收到的必须是整份方案
    const texts = h.sent.map((s) => s.text);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain('【最终方案】');
    expect(texts[0]).not.toContain('从中断点继续');
  });

  it('T8 已送达过方案的会话被拦下 → **不得**抹掉标记（否则退回原始 bug）', async () => {
    // 场景：标记 = 当前会话（方案确已送达），本次「继续」被 busy-gate 拦下。
    // 若无条件撤回标记，下次恢复会重发整份【最终方案】—— 正是本次要修的
    // 原始 bug（把已做了一半的改动从头再做一遍）。
    const h = makeHarness({ failPromptFor: (sid) => sid === 'b1' });
    const g = makeGroup({ buildingStartedFor: 'b1', buildingAcceptedFor: 'b1', interrupted: true });
    const orch = new RaceOrchestrator(h.host, [g]);
    orch.resume(g.id);
    await flush();

    expect(builderTexts(h)).toHaveLength(0); // 被拦，无投递
    // 标记必须保留：方案此前确已送达该会话
    expect(g.buildingStartedFor).toBe('b1');
  });

  it('T4b repairing 首发被拦 → 撤回该轮标记（T4 的 repair 侧孪生）', async () => {
    const h = makeHarness({ failPromptFor: (sid) => sid === 'b1' });
    const g = makeGroup({
      stage: 'repairing',
      repairRound: 1,
      audit: { passed: false, issues: ['改 b.ts 未完成'], body: AUDIT_FAIL },
      // 本轮尚无标记 = 首发（无 builderStartedFor）
      repairHistory: [
        { round: 1, trigger: { passed: false, issues: ['改 b.ts 未完成'], body: AUDIT_FAIL }, startedAt: 1 },
      ],
    });
    const orch = new RaceOrchestrator(h.host, [g]);
    orch.resume(g.id);
    await flush();

    expect(builderTexts(h)).toHaveLength(0); // 首发被拦
    // 首发被拦 = 清单从未送达 → 必须撤回（否则下次发「继续」而模型没清单）
    expect(g.repairHistory![0]!.builderStartedFor).toBeUndefined();
  });

  it('T9 repairing 带旧错恢复：resume() 立即清 g.error / g.interrupted 并复播 race.stage', async () => {
    const h = makeHarness();
    const g = makeGroup({
      stage: 'repairing',
      repairRound: 2,
      interrupted: true,
      error: '会话正在运行，自动发送已拦截（避免打断当前回合）',
      audit: { passed: false, issues: ['改 b.ts 未完成'], body: AUDIT_FAIL },
      repairHistory: [
        {
          round: 2,
          trigger: { passed: false, issues: ['改 b.ts 未完成'], body: AUDIT_FAIL },
          startedAt: 1,
          builderStartedFor: 'b1',
          builderAcceptedFor: 'b1',
        },
      ],
    });
    const orch = new RaceOrchestrator(h.host, [g]);

    orch.resume(g.id);
    await flush();

    // Builder 回合仍在跑（未 endTurn），但残留旧错与打断态必须已清除，不该悬在手机/桌面横幅上。
    expect(g.interrupted).toBe(false);
    expect(g.error).toBeUndefined();
    expect(h.events.some((e) => e.type === 'race.stage' && e.stage === 'repairing')).toBe(true);
    expect(builderTexts(h)).toHaveLength(1);
    expect(builderTexts(h)[0]).toContain('从中断点继续');
  });

  it('T10 planning 带旧错恢复：resume() 立即清 g.error / g.interrupted 并复播 race.stage', async () => {
    const h = makeHarness();
    const g = makeGroup({
      stage: 'planning',
      sessions: { racerA: 'a1', racerB: 'b1' },
      interrupted: true,
      error: '角色回合异常结束（error）',
    });
    const orch = new RaceOrchestrator(h.host, [g]);

    orch.resume(g.id);
    await flush();

    expect(g.interrupted).toBe(false);
    expect(g.error).toBeUndefined();
    expect(h.events.some((e) => e.type === 'race.stage' && e.stage === 'planning')).toBe(true);
  });

  it('T11 repairing 换执行者模型自动重跑时同样清掉残留 g.error', async () => {
    const h = makeHarness();
    const g = makeGroup({
      stage: 'repairing',
      repairRound: 1,
      interrupted: true,
      error: '上次修复失败',
      audit: { passed: false, issues: ['改 b.ts 未完成'], body: AUDIT_FAIL },
      repairHistory: [
        { round: 1, trigger: { passed: false, issues: ['改 b.ts 未完成'], body: AUDIT_FAIL }, startedAt: 1 },
      ],
    });
    const orch = new RaceOrchestrator(h.host, [g]);

    orch.updateRole(g.id, 'builder', { engine: 'kimi', modelId: 'k3' });
    await flush();

    expect(g.error).toBeUndefined();
    expect(g.interrupted).toBe(false);
    expect(h.events.some((e) => e.type === 'race.stage' && e.stage === 'repairing')).toBe(true);
    // 换上来的空白新执行者（role-1）必须收到【最终方案】、接手说明与前任改动摘要
    const newBuilderSent = h.sent.filter((s) => s.sessionId === 'role-1');
    expect(newBuilderSent).toHaveLength(1);
    expect(newBuilderSent[0]!.text).toContain('【最终方案】');
    expect(newBuilderSent[0]!.text).toContain(FINAL_PLAN);
    expect(newBuilderSent[0]!.text).toContain('新切换的执行者');
    expect(newBuilderSent[0]!.text).toContain('M a.ts (+1/-1)');
    expect(newBuilderSent[0]!.text).toContain('改 b.ts 未完成');
    expect(g.builderPlanSessions).toContain('role-1');
    expect(g.builderSessions).toEqual(['b1', 'role-1']);
  });

  it('T12 沿用原执行者进入修复不重发【最终方案】；换新执行者首轮附带方案，同新执行者第 2 轮修复不再重复灌方案', async () => {
    const h = makeHarness();
    const auditablePlan = [
      '## 目标',
      '将配置解析与修复交接逻辑收口到统一编排器入口，保证执行者在首次执行和修复期换引擎接手时都能获得完整实施方案与工作区上下文。',
      '## 实施步骤',
      '1. 在 src/a.ts 完成核心状态迁移与持久化字段记录，确保跨阶段不丢失执行者交接信息；',
      '2. 在 src/b.ts 补齐边界校验、异常回滚与跨会话改动摘要聚合逻辑；',
      '3. 在回归单测中覆盖首次实施、同执行者修复、换执行者接手与复审汇总全链路。',
      '## 验收标准',
      '定向单测与 typecheck 全部通过，换执行者后不再缺失最终方案，复审摘要包含历任执行者改动。',
      '## 风险与回滚',
      '改动局限在编排层与纯函数提示词模块，可按单提交整体回滚，无破坏性数据迁移。',
    ].join('\n');
    const digestManyCalls: Array<readonly string[]> = [];
    const perSessionDigest: Record<string, string> = {
      b1: 'M a.ts (+10/-2)',
      'role-2': 'M b.ts (+8/-0)',
    };
    h.host.changesDigest = async (sid) => perSessionDigest[sid] ?? '';
    h.host.changesDigestMany = async (sids) => {
      digestManyCalls.push([...sids]);
      return sids.map((id) => perSessionDigest[id]).filter(Boolean).join('\n');
    };
    const g = makeGroup({
      stage: 'judging',
      finalPlan: auditablePlan,
      sessions: { builder: 'b1' },
      maxRepairRounds: 3,
    });
    const orch = new RaceOrchestrator(h.host, [g]);

    // 1) 真实发车路径 finalize → building：b1 收到方案并记入 builderPlanSessions
    orch.finalize(g.id);
    await flush();
    expect(g.stage).toBe('building');
    expect(g.builderPlanSessions).toEqual(['b1']);
    expect(h.sent.at(-1)?.text).toContain('【最终方案】');

    // 2) b1 完赛 → 审计（role-1）判 FAIL → 进入第 1 轮修复（仍由 b1 承担）
    h.endTurn('b1');
    await flush();
    expect(g.stage).toBe('auditing');
    const auditorSid = g.sessions.auditor!;
    // 审计交卷 FAIL
    const origTranscript = h.host.transcript;
    let auditorReply = AUDIT_FAIL;
    h.host.transcript = (sid) => (sid === auditorSid ? auditorReply : origTranscript(sid));
    h.endTurn(auditorSid);
    await flush();

    // 沿用原执行者 b1 → 绝不重发【最终方案】
    expect(g.stage).toBe('repairing');
    const b1Repair = h.sent.filter((s) => s.sessionId === 'b1').at(-1)!.text;
    expect(b1Repair).toContain('REPAIR_DECISION');
    expect(b1Repair).toContain('改 b.ts 未完成');
    expect(b1Repair).not.toContain('【最终方案】');

    // 3) 第 1 轮修复途中切换执行者引擎 → 弃用 b1、新建 role-2 并附带方案 + 前任改动摘要
    orch.updateRole(g.id, 'builder', { engine: 'kimi', modelId: 'k3' });
    await flush();
    const newBuilderSid = g.sessions.builder!;
    expect(newBuilderSid).not.toBe('b1');
    const firstNewPrompt = h.sent.filter((s) => s.sessionId === newBuilderSid)[0]!.text;
    expect(firstNewPrompt).toContain('【最终方案】');
    expect(firstNewPrompt).toContain(auditablePlan);
    expect(firstNewPrompt).toContain('M a.ts (+10/-2)');
    expect(g.builderSessions).toEqual(['b1', newBuilderSid]);
    expect(g.builderPlanSessions).toEqual(['b1', newBuilderSid]);

    // 4) 新执行者修完 → 复审必须通过 changesDigestMany 汇总 b1 + newBuilder 两任改动
    h.host.transcript = (sid) =>
      sid === newBuilderSid ? '已修。\nREPAIR_DECISION: ACCEPT_ALL' : sid === auditorSid ? auditorReply : origTranscript(sid);
    h.endTurn(newBuilderSid);
    await flush();
    expect(g.stage).toBe('auditing');
    expect(digestManyCalls.at(-1)).toEqual(['b1', newBuilderSid]);
    const reauditPrompt = h.sent.filter((s) => s.sessionId === auditorSid).at(-1)!.text;
    expect(reauditPrompt).toContain('M a.ts (+10/-2)');
    expect(reauditPrompt).toContain('M b.ts (+8/-0)');

    // 5) 复审再次 FAIL → 第 2 轮修复仍由同一个 newBuilderSid 承担 → 不再重复灌【最终方案】
    auditorReply = '### 必须修复的问题\n1. b.test.ts:12 补充边界单测，否则空输入导致异常\nVERDICT: FAIL';
    h.endTurn(auditorSid);
    await flush();
    expect(g.stage).toBe('repairing');
    expect(g.repairRound).toBe(2);
    const secondNewPrompt = h.sent.filter((s) => s.sessionId === newBuilderSid).at(-1)!.text;
    expect(secondNewPrompt).toContain('补充边界单测');
    expect(secondNewPrompt).not.toContain('【最终方案】');
  });

  it('T13 新执行者首轮交接被安全门拦下 → 撤回 builderPlanSessions，下次恢复仍补发【最终方案】', async () => {
    let blockOnce = true;
    const h = makeHarness({
      failPromptFor: (sid) => {
        if (sid === 'role-1' && blockOnce) {
          blockOnce = false;
          return true;
        }
        return false;
      },
    });
    const g = makeGroup({
      stage: 'repairing',
      repairRound: 1,
      sessions: { builder: 'b1' },
      builderPlanSessions: ['b1'],
      builderSessions: ['b1'],
      audit: { passed: false, issues: ['改 b.ts 未完成'], body: AUDIT_FAIL },
      repairHistory: [
        { round: 1, trigger: { passed: false, issues: ['改 b.ts 未完成'], body: AUDIT_FAIL }, startedAt: 1 },
      ],
    });
    const orch = new RaceOrchestrator(h.host, [g]);

    orch.updateRole(g.id, 'builder', { engine: 'kimi', modelId: 'k3' });
    await flush();
    // 首次投递被拦截：role-1 未收到方案，必须撤回标记
    expect(g.sessions.builder).toBe('role-1');
    expect(g.builderPlanSessions).toEqual(['b1']);
    expect(g.repairHistory![0]!.builderStartedFor).toBeUndefined();

    // 下次恢复必须重新发完整交接方案，不能退化为缺方案或「从中断点继续」
    orch.resume(g.id);
    await flush();
    const sent = h.sent.filter((s) => s.sessionId === 'role-1');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain('【最终方案】');
    expect(sent[0]!.text).toContain(FINAL_PLAN);
    expect(g.builderPlanSessions).toEqual(['b1', 'role-1']);
  });

  it('T14 前任执行者 REJECT_ALL 停等人工后切换新执行者 → 新执行者真正上场修复并携带【最终方案】', async () => {
    const h = makeHarness();
    const g = makeGroup({
      stage: 'repairing',
      repairRound: 1,
      interrupted: true,
      error: '执行者拒绝全部审计意见，回合已停止，请人工介入',
      sessions: { builder: 'b1', auditor: 'a1' },
      builderPlanSessions: ['b1'],
      builderSessions: ['b1'],
      audit: { passed: false, issues: ['改 b.ts 未完成'], body: AUDIT_FAIL },
      repairHistory: [
        {
          round: 1,
          trigger: { passed: false, issues: ['改 b.ts 未完成'], body: AUDIT_FAIL },
          decision: 'reject_all',
          builderStartedFor: 'b1',
          startedAt: 1,
          endedAt: 2,
        },
      ],
    });
    const orch = new RaceOrchestrator(h.host, [g]);

    orch.updateRole(g.id, 'builder', { engine: 'kimi', modelId: 'k3' });
    await flush();

    // 不得因前任 decision='reject_all' 跳过修复直接重审
    expect(g.stage).toBe('repairing');
    expect(g.sessions.builder).toBe('role-1');
    const newBuilderPrompts = h.sent.filter((s) => s.sessionId === 'role-1');
    expect(newBuilderPrompts).toHaveLength(1);
    expect(newBuilderPrompts[0]!.text).toContain('【最终方案】');
    expect(newBuilderPrompts[0]!.text).toContain('改 b.ts 未完成');
    expect(h.sent.some((s) => s.sessionId === 'a1')).toBe(false);
  });
});
