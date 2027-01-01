/**
 * 赛马审计「未交卷」闸回归测试 —— 2026-08-19 事故。
 *
 * 事故：auditor 第 3 回合查到一半就 end_turn，最后一段正文只剩 74 字符
 * （"Found a suspected defect in newly added code. Let me confirm it precisely."），
 * 没有 VERDICT 行。旧实现把解析缺省值（passed=false / issues=[]）当成审计
 * 结论 → runRepair([]) → repairPrompt([]) 生成零条目修复指令 → builder 如实
 * 回「无编号问题项」、未改任何文件 → **最后一个修复配额被空转烧掉**，审计
 * 已发现的真问题再无轮次可修，赛马以「未交付」终止。
 *
 * 本文件锁住三件事：
 *  ①未交卷不生成修复指令、不消耗 repairRound，而是整体重审一次；
 *  ②连续未交卷 → 落 g.error 并停等人工（双端可达，见 Z1）；
 *  ③正常回环（真 FAIL 带条目 → 修复 → PASS）不受新闸误伤。
 *
 * 切面：构造 persisted `stage:'building'` 的 RaceGroup + `new RaceOrchestrator(host, [g])`
 * + `resume()`，直入 runBuilding → runAuditing，跳过规划/反驳/裁判六个回合与
 * finalPlanProblems 门槛（那些不在本闸的职责面内）。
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

import type { RaceGroup, RaceRoleConfigs } from '@shared/race';
import { RaceOrchestrator, type RaceSessionHost, type RaceSpawnSpec } from './RaceOrchestrator';

const dirs: string[] = [];
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'race-auditstall-'));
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

/** 合格方案的占位（本测试不跑裁判，故只需非空 —— finalPlanProblems 不在切面内）。 */
const FINAL_PLAN = '## 目标\n把 X 改成 Y。\n## 实施步骤\n1. 改 a.ts；\n2. 改 b.ts。\n## 验收标准\n单测全绿。';

/** 罐装审计交卷（按 auditor 会话依次弹出）。 */
type Canned = { transcript: string };

interface Harness {
  host: RaceSessionHost;
  /** 按 sessionId 记录收到的全部 prompt 文本。 */
  prompts: Array<{ sessionId: string; text: string }>;
  spawns: RaceSpawnSpec[];
}

/**
 * 回合驱动器：`host.prompt` 被调时记录文本，并**同步**弹出该会话的下一条罐装
 * 交卷触发 turn-ended 回调。同步触发使 `runTurn` 的 promise 在同一个微任务里
 * settle —— 阶段链全程无墙钟等待，`flush()` 若干轮即可跑完。
 */
function makeHarness(canned: Record<string, Canned[]>): Harness {
  const listeners = new Map<string, (stopReason: string, usage?: unknown, quotaExhausted?: boolean, costUsd?: number) => void>();
  const queues = new Map<string, Canned[]>(Object.entries(canned).map(([k, v]) => [k, [...v]]));
  const prompts: Array<{ sessionId: string; text: string }> = [];
  const spawns: RaceSpawnSpec[] = [];
  // 会话级最新交卷正文（harness 内作用域，随用例回收，避免跨用例泄漏）。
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
      // 没有罐装交卷的会话（builder 的 build 回合）默认以一句汇报收束。
      lastTranscript.set(sessionId, next?.transcript ?? '已按方案实施完毕。');
      listeners.get(sessionId)?.('end_turn', undefined, false, undefined);
    },
    cancelTurn: () => undefined,
    transcript: (sessionId) => lastTranscript.get(sessionId) ?? '',
    // 非空摘要 → 跳过 runAuditing 的 5s 空摘要宽限（本闸与被测逻辑无关）。
    changesDigest: async () => 'M a.ts (+1/-1)',
    onTurnEnded: (sessionId, cb) => {
      listeners.set(sessionId, cb as never);
      return () => listeners.delete(sessionId);
    },
    emit: () => undefined,
    persist: () => undefined,
  };
  return { host, prompts, spawns };
}

/** 冲刷微任务队列：阶段链是纯微任务推进的（无定时器）。 */
async function flush(times = 60): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

function makeGroup(): RaceGroup {
  return {
    id: 'race-audit-stall',
    prompt: '把 X 改成 Y',
    cwd: 'D:/repo',
    roles: ROLES,
    stage: 'building',
    sessions: { builder: BUILDER_SID },
    finalPlan: FINAL_PLAN,
    finalPlanVersion: 1,
    annotations: [],
    repairRound: 0,
    maxRepairRounds: 3,
    createdAt: 1,
    updatedAt: 1,
  };
}

const STALL_TEXT = 'Found a suspected defect in newly added code. Let me confirm it precisely.';

describe('赛马审计未交卷闸（auditStall）', () => {
  it('T8 连续未交卷：重审一次后停等人工，不烧修复配额、builder 收不到修复指令', async () => {
    const { host, prompts } = makeHarness({
      'role-spawned-1': [{ transcript: STALL_TEXT }, { transcript: STALL_TEXT }],
    });
    const g = makeGroup();
    const orch = new RaceOrchestrator(host, [g]);
    orch.resume(g.id);
    await flush();

    const auditorPrompts = prompts.filter((p) => p.sessionId === 'role-spawned-1');
    // 重审一次 = 审计员被问两次（上限 MAX_AUDIT_ATTEMPTS=2）。
    expect(auditorPrompts).toHaveLength(2);
    // builder 只收到 build 回合那一次，**没有任何修复指令**。
    const builderPrompts = prompts.filter((p) => p.sessionId === BUILDER_SID);
    expect(builderPrompts).toHaveLength(1);
    expect(builderPrompts.some((p) => p.text.includes('REPAIR_DECISION'))).toBe(false);
    expect(prompts.some((p) => p.text.includes('REPAIR_DECISION'))).toBe(false);
    // 修复配额分文未动 —— 这是事故的核心损失。
    expect(g.repairRound).toBe(0);
    // 停等人工：stage 停在 auditing（「重试当前阶段」才会重跑审计），
    // 且 error 已落盘（双端横幅与「调整选手/重试」入口的数据源）。
    expect(g.stage).toBe('auditing');
    expect(g.error).toBeTruthy();
    expect(g.error).toContain('审计员');
    // 链已死、无回合在飞 = 与重启恢复同形的「已打断」：总控台赛马条/侧栏/手机药丸
    // 全读 interrupted（raceResumeDirectly），只落 error 会让它们继续画「审计中」。
    expect(g.interrupted).toBe(true);
    expect(g.delivered).toBeUndefined();
    // 未落审计结论：审计卡不能显示一个「FAIL 0 项」的假结论。
    expect(g.audit).toBeUndefined();
  }, 60000);

  it('T9 正常回环不受误伤：FAIL 带条目 → 修复一轮 → PASS → 已交付', async () => {
    const { host, prompts } = makeHarness({
      'role-spawned-1': [
        { transcript: '## 审计结论\n### 必须修复的问题\n1. 位置: src/pages/SessionPage.tsx:42 缺少 SessionPage 的定位事务实现；触发：切会话时方案主体未落地导致定位失效。\nVERDICT: FAIL' },
        { transcript: '## 审计结论\n实现与方案一致。\nVERDICT: PASS' },
      ],
    });
    const g = makeGroup();
    const orch = new RaceOrchestrator(host, [g]);
    orch.resume(g.id);
    await flush();

    // 真 FAIL 走原回环：消耗一轮修复配额，builder 收到带条目的修复指令。
    expect(g.repairRound).toBe(1);
    const repairPrompts = prompts.filter((p) => p.text.includes('REPAIR_DECISION'));
    expect(repairPrompts).toHaveLength(1);
    expect(repairPrompts[0]!.sessionId).toBe(BUILDER_SID);
    expect(repairPrompts[0]!.text).toContain('定位事务');
    expect(g.stage).toBe('done');
    expect(g.delivered).toBe(true);
    expect(g.error).toBeUndefined();
  }, 60000);

  it('T10 配额语义：空条目轮不计数，真条目轮才 +1', async () => {
    const { host, prompts } = makeHarness({
      'role-spawned-1': [
        // 有裁决行但零条目 → 不可执行 → 重审（不计数、不进修复）。
        { transcript: '## 审计结论\n整体不达标。\nVERDICT: FAIL' },
        // 重审给出真条目 → 这一轮才消耗配额。
        { transcript: '### 必须修复的问题\n1. 位置: test/session.test.ts:10 验收用例缺失；触发：A–F 六组均未落地导致回归漏测。\n2. 位置: src/main/race/raceAuditSupport.ts:20 改动摘要失真；触发：遗漏方案主体文件无法核验。\nVERDICT: FAIL' },
        { transcript: '一切符合要求。\nVERDICT: PASS' },
      ],
    });
    const g = makeGroup();
    const orch = new RaceOrchestrator(host, [g]);
    orch.resume(g.id);
    await flush();

    // 空弹药轮不计数：三次审计（空条目→重审→真条目）只消耗 1 轮修复。
    expect(g.repairRound).toBe(1);
    const repairPrompts = prompts.filter((p) => p.text.includes('REPAIR_DECISION'));
    expect(repairPrompts).toHaveLength(1);
    // 修复指令必须带真实条目（事故里是零条目，builder 无从下手）。
    expect(repairPrompts[0]!.text).toContain('验收用例缺失');
    expect(g.delivered).toBe(true);
  }, 60000);

  it('T11 停等人工后可恢复：resume → 清 error → 重跑审计 → PASS → 已交付', async () => {
    const { host } = makeHarness({
      'role-spawned-1': [
        // 先连续两次未交卷 → 进 stall。
        { transcript: STALL_TEXT },
        { transcript: STALL_TEXT },
        // 用户点「重试当前阶段」后的第三次审计（resume 重置尝试预算）。
        { transcript: '一切符合要求。\nVERDICT: PASS' },
      ],
    });
    const g = makeGroup();
    const orch = new RaceOrchestrator(host, [g]);
    orch.resume(g.id);
    await flush();

    // 前置：确实进了 stall（否则本用例测不到恢复路径）。
    expect(g.error).toBeTruthy();
    expect(g.stage).toBe('auditing');

    // 恢复：resume → runAuditing → setStage 清 error（本设计的对外承诺）。
    orch.resume(g.id);
    await flush();
    expect(g.error).toBeUndefined();
    expect(g.interrupted).toBe(false);
    expect(g.delivered).toBe(true);
    expect(g.stage).toBe('done');
    expect(g.audit?.passed).toBe(true);
  }, 60000);

  it('T12 空改动摘要不得被审计 PASS 直接交付', async () => {
    vi.useFakeTimers();
    try {
      const { host } = makeHarness({
        'role-spawned-1': [{ transcript: '无文件改动符合方案的只读约束。\nVERDICT: PASS' }],
      });
      host.changesDigest = async () => '';
      const g = { ...makeGroup(), maxRepairRounds: 0 };
      const orch = new RaceOrchestrator(host, [g]);
      orch.resume(g.id);
      await flush();
      await vi.advanceTimersByTimeAsync(5000);
      await flush();

      expect(g.stage).toBe('done');
      expect(g.delivered).toBe(false);
      expect(g.outcome).toBe('undelivered');
      expect(g.audit?.passed).toBe(false);
      expect(g.audit?.issues).toHaveLength(1);
      expect(g.audit?.issues[0]).toContain('文件改动');
      expect(g.audit?.body).toContain('PASS');
    } finally {
      vi.useRealTimers();
    }
  }, 60000);
});
