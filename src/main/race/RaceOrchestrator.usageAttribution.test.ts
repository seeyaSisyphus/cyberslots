/**
 * 赛马「用量归属」回归测试。
 *
 * 锁住的口径：**角色回合的 token/费用记进该回合起跑时所属的阶段** ——
 * `runTurn` 派发时快照 `ownerStage` 再交给 `recordUsage`，而不是用结算时刻的
 * `g.stage`。这与同一文件计时侧的取舍**同源**：`openTurnWindow` 也是「开窗时
 * 快照阶段，关窗时按窗自己的阶段结账」（`RaceOrchestrator.ts` 关窗处注释原文：
 * 「跨阶段兜底：阶段被推走时按窗自己的阶段记账，不污染新阶段」）。两列必须
 * 同源，否则同一个长回合的「用时」与「token/费用」会落进不同阶段行。
 *
 * **定位声明（勿扩大解读）**：本文件覆盖的是**回调仍在册**的回合。用户实报的
 * race 3781f3cf 那一笔（builder turn 9，5770 万上行）**不是**本缺陷 —— 它
 * 21:13:14 起跑、result 到 22:16:50，而同会话 turn 8 的 22ms 空帧 21:13:13
 * 已提前交卷（`off()` 摘除订阅）并把阶段推到 auditing，turn 9 的 result 落在
 * 21:13:15 → 22:20:33 这段**无监听者的空窗**里，用量在进入 `recordUsage`
 * 之前就已经没了。统计侧自证：`repairing` = 60,465,225 恰等于 turn 10 + turn 13
 * （9,433,180 + 51,032,045），turn 9 一笔不在任何一个桶。那一类要靠「stale
 * replay 帧不得提前交卷」（RaceManager `isNoOpTurnEnd` + `SETTLE_VERIFY_MS`）。
 *
 * 切面：罐装 host + 显式控制 turn.ended 时机（必须在「回合在飞时阶段被推走」
 * 的窗口里验证；同步弹交卷的 harness 复现不出跨阶段结算）。用例经私有
 * `setStage` 直推阶段 —— 真实 `cancel()` 会先唤醒在途等待并摘掉订阅，那是
 * 「用户主动叫停、不再收账」的另一条语义，不在本切面内。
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
import { RaceOrchestrator, type RaceSessionHost } from './RaceOrchestrator';

const dirs: string[] = [];
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'race-attr-'));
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
const BUILD_DONE = '已按方案实施完毕。';
const FAIL = '### 必须修复的问题\n1. 缺少方案主体实现。\nVERDICT: FAIL';

interface Harness {
  host: RaceSessionHost;
  /** 让某会话的回合收尾，可带 usage / 费用（模拟真实 turn.ended）。 */
  endTurn: (
    sessionId: string,
    usage?: { inputTokens: number; outputTokens: number; cachedInputTokens?: number },
    costUsd?: number,
    stopReason?: string,
  ) => void;
  /** 已发出 prompt 的会话（按发出顺序）。 */
  prompted: string[];
  events: Array<{ type: string; [k: string]: unknown }>;
}

function makeHarness(): Harness {
  const listeners = new Map<
    string,
    (stopReason: string, usage?: unknown, quotaExhausted?: boolean, costUsd?: number) => void
  >();
  const transcript = new Map<string, string>();
  const prompted: string[] = [];
  const events: Harness['events'] = [];
  let seq = 0;
  const host: RaceSessionHost = {
    spawn: async () => {
      seq += 1;
      return `role-${seq}`;
    },
    prompt: async (sessionId) => {
      // 只登记，不自动收尾 —— 由用例显式 endTurn 控制「回合在飞」的时长。
      prompted.push(sessionId);
      transcript.set(sessionId, BUILD_DONE);
    },
    cancelTurn: () => undefined,
    transcript: (sessionId) => transcript.get(sessionId) ?? '',
    changesDigest: async () => 'M a.ts (+1/-1)',
    onTurnEnded: (sessionId, cb) => {
      const fn = cb as never;
      listeners.set(sessionId, fn);
      // 只摘自己那一份：同一会话续跑时新监听会覆盖旧的，旧订阅的 off() 若按
      // sessionId 无条件 delete 会把新监听一起摘掉（静默假绿）。
      return () => {
        if (listeners.get(sessionId) === fn) listeners.delete(sessionId);
      };
    },
    emit: (_raceId, event) => {
      events.push(event as { type: string });
    },
    persist: () => undefined,
  };
  return {
    host,
    prompted,
    events,
    endTurn: (sessionId, usage, costUsd, stopReason = 'end_turn') =>
      listeners.get(sessionId)?.(stopReason, usage, false, costUsd),
  };
}

async function flush(times = 60): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

function makeGroup(extra: Partial<RaceGroup> = {}): RaceGroup {
  return {
    id: 'race-attr',
    prompt: '把 X 改成 Y',
    cwd: 'D:/repo',
    roles: ROLES,
    stage: 'building',
    sessions: { builder: 'role-builder', auditor: 'role-auditor' },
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

type Stats = NonNullable<RaceGroup['stats']>;
const tok = (g: RaceGroup, stage: keyof Stats): number =>
  (g.stats?.[stage]?.inputTokens ?? 0) + (g.stats?.[stage]?.outputTokens ?? 0);

describe('赛马用量归属（记进回合起跑时所属的阶段）', () => {
  it('★ 回合在飞时阶段被推走，token/费用仍记进起跑阶段（不记到新阶段）', async () => {
    const h = makeHarness();
    const g = makeGroup({ stage: 'building' });
    const orch = new RaceOrchestrator(h.host, [g]);

    // 直入 building：起跑执行者回合（模拟事故里那个 63.6 分钟的长回合）。
    orch.resume(g.id);
    await flush();
    expect(g.stage).toBe('building');
    const builderSid = g.sessions.builder!;
    expect(h.prompted).toContain(builderSid);

    // 回合仍在飞 —— 此刻阶段被推走（事故里：审计打回 → 修复回环接管）。
    (orch as unknown as { setStage: (g: RaceGroup, s: string) => void }).setStage(g, 'repairing');
    await flush();
    expect(g.stage).toBe('repairing');

    // 在途回合交卷，带事故量级的 usage 与费用（量级取样自 3781f3cf 的 turn 9）。
    h.endTurn(builderSid, { inputTokens: 57_706_630, outputTokens: 62_488 }, 12.2);
    await flush();

    // 关键断言：这笔用量必须落在 building（起跑阶段），不能记到 repairing。
    // 旧实现按结算时刻的 g.stage 记账 —— 这里会落进 repairing，而 building 行
    // 只会留着 0（用户截图里那一行「13s / 0 / 0 / ¥0」）。
    expect(tok(g, 'building')).toBe(57_706_630 + 62_488);
    expect(g.stats?.building?.costUsd).toBeCloseTo(12.2, 6);
    expect(tok(g, 'repairing')).toBe(0);
    expect(g.stats?.repairing?.costUsd ?? 0).toBe(0);
  }, 60_000);

  it('★ 阶段已落到非工作阶段（done）时交卷的回合仍记进起跑阶段', async () => {
    const h = makeHarness();
    const g = makeGroup({ stage: 'building' });
    const orch = new RaceOrchestrator(h.host, [g]);
    orch.resume(g.id);
    await flush();
    const builderSid = g.sessions.builder!;

    // 中止把 stage 打成 done；但在途回合的 token 已经真实烧掉了。
    // 注意用 setStage 直推而不是 cancel()：cancel 会唤醒在途等待
    // （superseded → off() 摘订阅），那属于「用户主动叫停、不再收账」的
    // 另一条语义，不在本用例的切面内。
    (orch as unknown as { setStage: (g: RaceGroup, s: string) => void }).setStage(g, 'done');
    await flush();
    expect(g.stage).toBe('done');

    h.endTurn(builderSid, { inputTokens: 57_706_630, outputTokens: 62_488 }, 12.2);
    await flush();

    expect(tok(g, 'building')).toBe(57_706_630 + 62_488);
    expect(g.stats?.building?.costUsd).toBeCloseTo(12.2, 6);
  }, 60_000);

  it('★ 起跑阶段不是 building 时也记进起跑阶段（防「写死 building」式退化）', async () => {
    // 上面几例都在 building 起跑，光看它们无法区分「按 ownerStage 记账」和
    // 「永远记进 building」—— 本用例把起跑阶段换成 auditing 收口。
    const h = makeHarness();
    const g = makeGroup({ stage: 'auditing' });
    const orch = new RaceOrchestrator(h.host, [g]);
    orch.resume(g.id);
    await flush();
    expect(g.stage).toBe('auditing');
    const auditorSid = g.sessions.auditor!;
    expect(h.prompted).toContain(auditorSid);

    (orch as unknown as { setStage: (g: RaceGroup, s: string) => void }).setStage(g, 'repairing');
    await flush();
    expect(g.stage).toBe('repairing');

    h.endTurn(auditorSid, { inputTokens: 4_000_000, outputTokens: 40_000 }, 3.5);
    await flush();

    expect(tok(g, 'auditing')).toBe(4_040_000);
    expect(tok(g, 'repairing')).toBe(0);
    expect(tok(g, 'building')).toBe(0);
  }, 60_000);

  it('同一阶段多回合的用量累加（不覆盖前段）', async () => {
    const h = makeHarness();
    const g = makeGroup({ stage: 'building' });
    const orch = new RaceOrchestrator(h.host, [g]);
    orch.resume(g.id);
    await flush();
    const builderSid = g.sessions.builder!;

    // 第一回合交卷 → runBuilding 继续推进（审计），不再有 building 的回合。
    h.endTurn(builderSid, { inputTokens: 100, outputTokens: 10 }, 0.1);
    await flush();

    // 回到 building 再跑一回合（等价于修复回环后重跑执行者），用量累加不覆盖。
    (orch as unknown as { setStage: (g: RaceGroup, s: string) => void }).setStage(g, 'building');
    await flush();
    const again = g.sessions.builder!;
    (orch as unknown as { runTurn: (g: RaceGroup, sid: string, t: string, c: unknown) => Promise<string> })
      .runTurn(g, again, '继续', ROLES.builder).catch(() => undefined);
    await flush();
    h.endTurn(again, { inputTokens: 200, outputTokens: 20 }, 0.2);
    await flush();

    expect(tok(g, 'building')).toBe(330);
    expect(g.stats?.building?.costUsd).toBeCloseTo(0.3, 6);
  }, 60_000);

  it('approx（字符估算）行不参与统计 —— 与用量页同口径', async () => {
    const h = makeHarness();
    const g = makeGroup({ stage: 'building' });
    const orch = new RaceOrchestrator(h.host, [g]);
    orch.resume(g.id);
    await flush();
    const builderSid = g.sessions.builder!;

    h.endTurn(builderSid, { inputTokens: 999, outputTokens: 99, approx: true } as never, 9);
    await flush();

    expect(tok(g, 'building')).toBe(0);
    expect(g.stats?.building?.costUsd ?? 0).toBe(0);
  }, 60_000);

  it('异常收束的回合照样记账（烧掉的 token 不该白记）', async () => {
    const h = makeHarness();
    const g = makeGroup({ stage: 'building' });
    const orch = new RaceOrchestrator(h.host, [g]);
    orch.resume(g.id);
    await flush();
    const builderSid = g.sessions.builder!;

    h.endTurn(builderSid, { inputTokens: 500, outputTokens: 50 }, 0.05, 'error');
    await flush();

    expect(tok(g, 'building')).toBe(550);
    expect(g.stats?.building?.costUsd).toBeCloseTo(0.05, 6);
  }, 60_000);
});
