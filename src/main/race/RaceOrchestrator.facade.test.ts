/**
 * RaceStatsTracker 抽取后的门面 parity 守卫（契约 448：状态所有权唯一）。
 *
 * 只防签名漂移与写权回流，不重复覆盖行为：
 *  - 计时口径 / 并集 / 用量记账的行为由 raceStatsTracker.test.ts 覆盖；
 *  - 编排器端到端计时由 RaceOrchestrator.timing.test.ts / usageAttribution.test.ts 覆盖。
 *
 * 本文件锁两件事：
 *  1. 公共入口与私有委托存在且 fn.length 不变（按同类实现）。
 *  2. `RaceOrchestrator.ts` 源码里不再出现 `stageAt =` / `stats =` 赋值 —— 写权
 *     只在 tracker。静态断言自带反例（契约 203：测试必须「能红」）。
 */

import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/race-facade' } }));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { RaceGroup, RaceRoleConfigs } from '@shared/race';
import type { UsageInfo } from '@shared/types';

import { RaceOrchestrator, type RaceSessionHost } from './RaceOrchestrator';

const ROLES: RaceRoleConfigs = {
  racerA: { engine: 'codex', modelId: 'm' },
  racerB: { engine: 'codex', modelId: 'm' },
  judge: { engine: 'codex', modelId: 'm' },
  builder: { engine: 'codex', modelId: 'm' },
  auditor: { engine: 'codex', modelId: 'm' },
};

function makeGroup(extra: Partial<RaceGroup> = {}): RaceGroup {
  return {
    id: 'race-facade',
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

function makeHost(): RaceSessionHost {
  return {
    spawn: async () => 'role-sid',
    prompt: async () => undefined,
    cancelTurn: () => undefined,
    transcript: () => '',
    changesDigest: async () => '',
    onTurnEnded: () => () => undefined,
    emit: () => undefined,
    persist: () => undefined,
  };
}

/** 公共入口 + 抽取前 fn.length（可选参数 `?` 计入，默认参数不计入）。 */
const PUBLIC_FACADES: Array<[name: string, arity: number]> = [
  ['list', 0],
  ['get', 1],
  ['create', 1],
  ['adoptStrategy', 3],
  ['rerunJudge', 1],
  ['reviseJudge', 2],
  ['revokeAdopt', 1],
  ['finalize', 1],
  ['updateRole', 3],
  ['retryRacer', 2],
  ['stopRole', 2],
  ['restartPlanning', 1],
  ['cancel', 1],
  ['dropSession', 1],
  ['overrideAudit', 1],
  ['resume', 1],
  ['eliminateRacer', 2],
  ['acceptPreJudge', 1],
  ['dismissPreJudge', 1],
  ['sendSteering', 3],
];

/** 私有委托：一行转发到 tracker，签名（形参个数）不得漂移。
 *  `closeTurnWindows` / `bumpStats` 已删：无生产调用者（settleStageTimer /
 *  tracker.bump 是它们的等价入口），留在门面上只会让守卫比真实调用面更宽
 *  （契约 448：状态所有权唯一，但不保留死委托）。 */
const PRIVATE_DELEGATES: Array<[name: string, arity: number]> = [
  ['openTurnWindow', 1],
  ['settleStageTimer', 1],
  ['recordUsage', 4],
];

type Internals = Record<string, unknown> & {
  openTurnWindow(g: RaceGroup): () => void;
  recordUsage(g: RaceGroup, usage?: UsageInfo, costUsd?: number, stage?: RaceGroup['stage']): void;
  /** 死委托 bumpStats 已删；累加口径直接对 tracker 验（原委托的唯一实现）。 */
  tracker: { bump(g: RaceGroup, stage: 'planning', delta: { durationMs?: number }): void };
};

describe('RaceStatsTracker 抽取后的门面 parity', () => {
  it('公共入口存在且 fn.length 不变', () => {
    const orch = new RaceOrchestrator(makeHost()) as unknown as Record<string, unknown>;
    for (const [name, arity] of PUBLIC_FACADES) {
      expect(typeof orch[name], name).toBe('function');
      expect((orch[name] as (...args: unknown[]) => unknown).length, name).toBe(arity);
    }
  });

  it('3 个私有委托存在且 fn.length 不变', () => {
    const orch = new RaceOrchestrator(makeHost()) as unknown as Record<string, unknown>;
    for (const [name, arity] of PRIVATE_DELEGATES) {
      expect(typeof orch[name], name).toBe('function');
      expect((orch[name] as (...args: unknown[]) => unknown).length, name).toBe(arity);
    }
  });

  it('委托真的接到 tracker：resetAll 清表针、开窗起停表、用量/用时落 stats', () => {
    // **假时钟**：原断言用真实墙钟，开窗→关窗之间只要跨 1ms 就会把 durationMs
    // 从 5 变成 6，负载下连跑必假红（契约 203：断言要能红，但不能靠运气）。
    // 把系统时间钉死后再推进 10ms，在飞时长精确为 10。
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    try {
      const g = makeGroup({ stageAt: 42 });
      const orch = new RaceOrchestrator(makeHost(), [g]) as unknown as Internals;

      // 构造器对 persisted groups 调 resetAll（替代原清 stageAt 循环）。
      expect(g.stageAt).toBeUndefined();

      const close = orch.openTurnWindow(g);
      expect(g.stageAt).toBeTypeOf('number');
      vi.advanceTimersByTime(10);
      close();
      expect(g.stageAt).toBeUndefined();
      expect(g.stats?.planning?.durationMs).toBe(10);

      orch.recordUsage(g, { inputTokens: 10, outputTokens: 2, cachedInputTokens: 99 }, 0.01, 'planning');
      expect(g.stats?.planning).toMatchObject({ inputTokens: 10, outputTokens: 2, cachedTokens: 10, costUsd: 0.01 });

      // 原 `bumpStats` 委托已删（无生产调用者）：增量累加直接对 tracker 验，
      // 10（在飞窗结算）+ 5（增量）= 15。
      orch.tracker.bump(g, 'planning', { durationMs: 5 });
      expect(g.stats?.planning?.durationMs).toBe(15);
    } finally {
      vi.useRealTimers();
    }
  });
});

/** 写权唯一：编排器源码不得直接赋值 stageAt / roleAt / stats（唯一写者在 raceStatsTracker）。 */
const STATE_ASSIGN = /(\bstageAt|\broleAt|\bstats)\s*=(?!=)/;
const ORCHESTRATOR_SRC = readFileSync(new URL('./RaceOrchestrator.ts', import.meta.url), 'utf8');

describe('状态写权唯一（契约 448）', () => {
  it('RaceOrchestrator.ts 不含 stageAt / roleAt / stats 直接赋值', () => {
    expect(ORCHESTRATOR_SRC).not.toMatch(STATE_ASSIGN);
  });

  it('静态断言自带反例（能红）', () => {
    expect(STATE_ASSIGN.test('g.stats = {};')).toBe(true);
    expect(STATE_ASSIGN.test('g.stageAt = Date.now();')).toBe(true);
    expect(STATE_ASSIGN.test('g.roleAt = {};')).toBe(true);
    // 读路径与事件载荷不是赋值：不得误报。
    expect(STATE_ASSIGN.test("this.host.emit(g.id, { type: 'race.stats', stats: g.stats });")).toBe(false);
    expect(STATE_ASSIGN.test('const startedAt = g.stageAt;')).toBe(false);
    expect(STATE_ASSIGN.test('if (a === b) return;')).toBe(false);
  });
});

/** P1.2：RoleTurnRunner 唯一收管在途回合、重试退避与 bgDrain，编排器内零散装容器操作。 */
const RUNNER_CONTAINER_RE = /\b(pendingTurns|retryWaits|awaitingBgDrain)\b/;

describe('RoleTurnRunner 生命周期收权（P1.2）', () => {
  it('RaceOrchestrator.ts 不含 pendingTurns / retryWaits / awaitingBgDrain 直接容器操作', () => {
    expect(ORCHESTRATOR_SRC).not.toMatch(RUNNER_CONTAINER_RE);
  });

  it('静态断言自带反例（能红）', () => {
    expect(RUNNER_CONTAINER_RE.test('this.pendingTurns.set(sid, fn);')).toBe(true);
    expect(RUNNER_CONTAINER_RE.test('this.retryWaits.get(sid)?.();')).toBe(true);
    expect(RUNNER_CONTAINER_RE.test('this.awaitingBgDrain.has(sid);')).toBe(true);
    expect(RUNNER_CONTAINER_RE.test('this.roleRunner.abortRoleTurn(id, role, "supersede");')).toBe(false);
  });
});

/** P1.3：业务状态迁移归纯函数 raceReducer 独占，RaceOrchestrator 不得直接改写持久化业务字段或私有双轨集合。 */
const REDUCER_OWNED_BUSINESS_ASSIGN_RE =
  /\bg\.(stage|outcome|delivered|interrupted|error|adopt|finalPlan|finalPlanVersion|artifacts|eliminated|roles|repairRound|repairHistory|preJudgeSettled|preJudgeRecommendation|audit|auditOverridden|buildingStartedFor|deliveredReceiptKey)\s*=(?!=)/;
const LEGACY_RUNTIME_CONTAINER_RE = /\bthis\.(chainActive|resuming|retrying|gen)\b/;

describe('纯 raceReducer 与运行态分离收权（P1.3）', () => {
  it('RaceOrchestrator.ts 不含业务字段直接赋值与旧运行时散装容器', () => {
    expect(ORCHESTRATOR_SRC).not.toMatch(REDUCER_OWNED_BUSINESS_ASSIGN_RE);
    expect(ORCHESTRATOR_SRC).not.toMatch(LEGACY_RUNTIME_CONTAINER_RE);
  });

  it('静态断言自带反例（能红）', () => {
    expect(REDUCER_OWNED_BUSINESS_ASSIGN_RE.test('g.stage = "done";')).toBe(true);
    expect(REDUCER_OWNED_BUSINESS_ASSIGN_RE.test('g.interrupted = true;')).toBe(true);
    expect(REDUCER_OWNED_BUSINESS_ASSIGN_RE.test('g.auditOverridden = true;')).toBe(true);
    expect(REDUCER_OWNED_BUSINESS_ASSIGN_RE.test('if (g.stage === "done") return;')).toBe(false);
    expect(LEGACY_RUNTIME_CONTAINER_RE.test('this.chainActive.add(g.id);')).toBe(true);
    expect(LEGACY_RUNTIME_CONTAINER_RE.test('this.resuming.has(g.id);')).toBe(true);
    expect(LEGACY_RUNTIME_CONTAINER_RE.test('this.runtimeOf(g.id).chainActive')).toBe(false);
  });
});
