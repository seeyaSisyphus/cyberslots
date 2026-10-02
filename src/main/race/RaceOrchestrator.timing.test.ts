/**
 * 赛马计时口径回归测试（用户决策，2026-09-30）。
 *
 * 口径：**赛马用时只算 AI 实际跑任务的时间**。等用户选采纳策略 / 写批注 /
 * 审核、阶段间隙、故障待处理（执行者拒绝全部意见、审计未交卷、重试耗尽）
 * 期间没有在飞回合 → 计时停表。
 *
 * 旧实现是阶段墙钟（进入阶段起表、离开阶段结转），把人工审核时间一并算进
 * judging/auditing 用时 —— 用户看统计卡会以为自己拖慢了赛马。本文件锁住新
 * 口径的四条边界：
 *
 *  T1 回合在飞 → stageAt 起表（AI 在跑）；回合收尾 → 停表（stageAt 清空）。
 *  T2 并发选手（规划阶段 A∥B）：重叠墙钟只算一次（并集），不是两倍。
 *  T3 等人工（judging 停在等你选策略）→ 不计时：stats 不涨、stageAt 为空。
 *  T4 多回合叠加（重试/回炉）：同一阶段内的多段 AI 时间累加。
 *
 * 切面：罐装 host + 显式控制 turn.ended 的触发时机（计时口径必须在「回合
 * 真的在飞」时验证，同步弹交卷的 harness 量不到时间差）。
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
  state.dir = mkdtempSync(join(tmpdir(), 'race-timing-'));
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
const PLAN = '## 方案\n改 a.ts。';
const PASS = '## 审计结论\n实现与方案一致。\nVERDICT: PASS';

interface Harness {
  host: RaceSessionHost;
  /** 手动让某会话的回合收尾（不传 stopReason 即正常 end_turn）。 */
  endTurn: (sessionId: string, stopReason?: string) => void;
  /** 已发出 prompt 的会话（按发出顺序）。 */
  prompted: string[];
  /** 记录到的事件流（验 stageAt 起停广播）。 */
  events: Array<{ type: string; [k: string]: unknown }>;
}

function makeHarness(): Harness {
  const listeners = new Map<string, (stopReason: string, usage?: unknown, quotaExhausted?: boolean, costUsd?: number) => void>();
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
      transcript.set(sessionId, PLAN);
    },
    cancelTurn: () => undefined,
    transcript: (sessionId) => transcript.get(sessionId) ?? '',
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
  return {
    host,
    prompted,
    events,
    endTurn: (sessionId, stopReason = 'end_turn') => listeners.get(sessionId)?.(stopReason, undefined, false, undefined),
  };
}

async function flush(times = 60): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

function makeGroup(extra: Partial<RaceGroup> = {}): RaceGroup {
  return {
    id: 'race-timing',
    prompt: '把 X 改成 Y',
    cwd: 'D:/repo',
    roles: ROLES,
    stage: 'planning',
    sessions: {},
    finalPlanVersion: 1,
    annotations: [],
    repairRound: 0,
    maxRepairRounds: 3,
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  };
}

/** 让出真实墙钟，供「在飞区间」量出可观测的毫秒差。 */
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const dur = (g: RaceGroup, stage: keyof NonNullable<RaceGroup['stats']>): number =>
  g.stats?.[stage]?.durationMs ?? 0;

describe('赛马计时口径（只算 AI 跑的时间）', () => {
  it('T1 回合在飞时起表，回合收尾即停表（stageAt 随之起停）', async () => {
    const h = makeHarness();
    const g = makeGroup();
    const orch = new RaceOrchestrator(h.host, [g]);
    orch.resume(g.id);
    await flush();

    // 选手回合已发出、尚未收尾 → 本阶段有 AI 在跑：stageAt 起表。
    expect(h.prompted.length).toBeGreaterThan(0);
    expect(g.stageAt).toBeTypeOf('number');

    await sleep(30);
    // 期间舞台上的走针是活的（stats 未结转，但 stageAt 已置位）。
    expect(g.stageAt).toBeTypeOf('number');

    // 收尾全部在飞回合（A/B 两名选手）→ 停表。
    for (const sid of [...h.prompted]) h.endTurn(sid);
    await flush();
    // 规划产物齐 → 链推进到反驳（又开新回合）；此时仍有 AI 在跑。
    // 用事件流断言「停表」发生过：任一 race.timer 事件的 stageAt 为 undefined。
    const stopped = h.events.filter((e) => e.type === 'race.timer' && e.stageAt === undefined);
    const started = h.events.filter((e) => e.type === 'race.timer' && typeof e.stageAt === 'number');
    expect(started.length).toBeGreaterThan(0);
    expect(stopped.length).toBeGreaterThan(0);
  }, 60000);

  it('T2 并发选手的规划阶段：重叠墙钟只算一次（并集，不是两倍）', async () => {
    const h = makeHarness();
    const g = makeGroup();
    const orch = new RaceOrchestrator(h.host, [g]);
    orch.resume(g.id);
    await flush();

    // A∥B 同时发出 → 两个窗全程重叠。
    expect(h.prompted.length).toBe(2);
    const t0 = Date.now();
    await sleep(120);
    for (const sid of [...h.prompted]) h.endTurn(sid);
    await flush();
    const wall = Date.now() - t0;

    // 自校准断言（不写死毫秒，免并行负载下抖动）：并集 ≈ 实测墙钟。
    // 「两窗相加」的旧口径会得到 ~2×wall，远超 wall + 余量。
    const planning = dur(g, 'planning');
    expect(planning).toBeGreaterThanOrEqual(wall - 5);
    expect(planning).toBeLessThanOrEqual(wall + 25);
  }, 60000);

  it('T3 等人工决策（judging 停在选策略）不计时：stats 不涨、stageAt 为空', async () => {
    const h = makeHarness();
    const g = makeGroup();
    const orch = new RaceOrchestrator(h.host, [g]);
    orch.resume(g.id);
    await flush();
    // 跑完规划 → 反驳 → 裁判（judge 只预热会话，等用户选策略）。
    for (let round = 0; round < 6 && h.prompted.length > 0; round++) {
      const batch = [...h.prompted];
      h.prompted.length = 0;
      for (const sid of batch) h.endTurn(sid);
      await flush();
    }
    expect(g.stage).toBe('judging');
    expect(g.adopt).toBeUndefined(); // 正等你选采纳策略

    // 关键：此刻没有 AI 在跑 → 停表。停表期间无论过多久，stats 都不涨。
    expect(g.stageAt).toBeUndefined();
    const before = dur(g, 'judging');
    await sleep(50);
    expect(dur(g, 'judging')).toBe(before);

    // 选策略 → 裁判回合在飞 → 重新起表（人工思考时间不进 judging 用时）。
    orch.adoptStrategy(g.id, 'adoptA');
    await flush();
    expect(g.stageAt).toBeTypeOf('number');
    // 基准必须取 g.stageAt（起表时刻），不能用本行 Date.now()：judging 从 stageAt 起
    // 累计，而「stageAt → 本行」之间还隔着一次 flush —— 全量满载实测这段缝隙可达
    // ~34ms（79 vs 上界 70 的红就是这么来的），拿本行当基准等于把抖动算进容差。
    const startedAt = g.stageAt as number;
    await sleep(60);
    for (const sid of [...h.prompted]) h.endTurn(sid);
    await flush();
    const wall = Date.now() - startedAt;
    const judging = dur(g, 'judging');
    // 两边同源后，judging 应≈裁判真跑的墙钟。容差 ±40ms 覆盖满载调度抖动，
    // 仍远小于「把 50ms 人工决策等待计入」的信号量。
    // 分工：「等待不计入」由上面 g.stageAt 在等待期必须为 undefined 的断言承担；
    // 这里负责证伪「计时器与真实时间脱钩」（少计/多计都会顶破容差）。
    expect(judging).toBeGreaterThanOrEqual(wall - 40);
    expect(judging).toBeLessThanOrEqual(wall + 40);
  }, 60000);

  it('T4 同一阶段多段 AI 时间累加（重试/回炉不丢前段）', async () => {
    const h = makeHarness();
    const g = makeGroup();
    const orch = new RaceOrchestrator(h.host, [g]);
    orch.resume(g.id);
    await flush();

    // 第一段：A/B 跑一段墙钟。B 以 error 收束 → 规划不齐、阶段链停在 planning
    //（这正是「故障待处理」态：链已停，等用户重试）。
    expect(h.prompted.length).toBe(2);
    const [sidA, sidB] = h.prompted;
    const t0 = Date.now();
    await sleep(60);
    h.endTurn(sidA!);
    h.endTurn(sidB!, 'error');
    await flush();
    const seg1 = Date.now() - t0;
    expect(g.stage).toBe('planning');
    const first = dur(g, 'planning');
    expect(first).toBeGreaterThanOrEqual(seg1 - 5);

    // 停表：链已停在故障态，没有人跑 → 再等也不涨（等人工处理不计时）。
    await sleep(60);
    expect(dur(g, 'planning')).toBe(first);

    // 第二段：重试 B（同阶段再开窗）→ 再跑一段墙钟。
    h.prompted.length = 0;
    orch.retryRacer(g.id, 'racerB');
    await flush();
    expect(h.prompted.length).toBeGreaterThan(0);
    const t2 = Date.now();
    await sleep(60);
    for (const sid of [...h.prompted]) h.endTurn(sid);
    await flush();
    const seg2 = Date.now() - t2;

    // 两段累加：≈seg1+seg2，而不是被后段覆盖（只留 seg2）。
    const total = dur(g, 'planning');
    expect(total).toBeGreaterThanOrEqual(first + seg2 - 5);
  }, 60000);
});
