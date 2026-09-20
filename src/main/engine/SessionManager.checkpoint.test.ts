/**
 * SessionManager 在途兜底记账集成测试 —— 不启动 Electron，直接实例化
 * SessionManager（tmp userData）并驱动事件中枢，模拟验证：
 * error/background 收尾终账、快照兜底、approx 排除、正常收尾清理与消息文件
 * 优先去重、周期检查点（fake timers）、「闪退」（弃置实例 + 同目录新实例重读）、
 * disposeAll 冲账、引擎过滤、questions 不虚增。
 *
 * 钩子语义用 trackUsageCheckpoint 直灌（onEngineEvent 的 turn.ended 分支会连带
 * scanTurnEnd/persistMetas 等重副作用，与本功能无关）；接线本身由 wiring 用例
 * 以 spy 验证。所有台账断言前必须 await flush（append 走异步 writeChain）。
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assert, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineAdapter, InFlightUsageSnapshot } from './EngineAdapter';
import type { EngineEvent, EngineId, SessionMeta, UsageStatsQuery } from '@shared/types';
import { estimateRowCost, estimateRowCostUsd, findPricing, pricingTable } from '../usage/pricing';
import { SessionManager } from './SessionManager';

// vi.mock 工厂被提升到变量声明之前 —— 用 hoisted 容器让每个用例切换 tmp 目录。
const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-checkpoint-'));
  dirs.push(state.dir);
});

/** 构造被测对象：8 个构造依赖在本功能路径上零调用，空桩即可。
 *  （workspaces 空表：构造期的 sweepWorktreeWorkspaceEntities 会读它。） */
function makeSM(): SessionManager {
  const sm = new SessionManager(
    { get: () => ({ cnyRate: 7.2, workspaces: [] }) } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
  return sm;
}

function metaOf(id: string, engine: EngineId, modelId = 'deepseek-chat'): SessionMeta {
  return {
    id,
    engine,
    title: id,
    cwd: '',
    chatMode: 'chat',
    modelId,
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
  } as SessionMeta;
}

/** 可控快照的 stub adapter（快照值经 holder 运行时可换；dispose 供既有
 *  idleAdapterSweep / disposeAll 树杀路径安全调用）。 */
function stubAdapter(holder: { value: InFlightUsageSnapshot | null }): EngineAdapter {
  return { snapshotInFlightUsage: () => holder.value, dispose: async () => {} } as unknown as EngineAdapter;
}

function injectSession(sm: SessionManager, id: string, engine: EngineId, adapter?: EngineAdapter): void {
  (sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, {
    meta: metaOf(id, engine),
    adapter: adapter ?? null,
    // 直灌钩子不经 noteAdapterUse，取当前时刻防 fake timers 下被误判闲置挂起。
    adapterLastUsedAt: Date.now(),
    bgAlive: 0,
    bgPending: 0,
  });
}

const track = (sm: SessionManager, sessionId: string, event: EngineEvent): void =>
  (sm as unknown as { trackUsageCheckpoint: (s: string, e: EngineEvent) => void }).trackUsageCheckpoint(sessionId, event);

async function flushLedger(sm: SessionManager): Promise<void> {
  await (sm as unknown as { usageCheckpointLedger: { flush(): Promise<void> } }).usageCheckpointLedger.flush();
}

function checkpointRows(sm: SessionManager, sessionId: string): Array<Record<string, unknown>> {
  const ledger = (sm as unknown as { usageCheckpointLedger: { entries(): Array<{ sessionId: string; rows: Array<Record<string, unknown>> }> } }).usageCheckpointLedger;
  return ledger.entries().find((e) => e.sessionId === sessionId)?.rows ?? [];
}

function statsOf(sm: SessionManager, query?: Partial<UsageStatsQuery>) {
  const now = Date.now();
  return sm.usageStats({ startTs: now - 3_600_000, endTs: now + 3_600_000, ...query });
}

describe('SessionManager 在途兜底记账', () => {
  it('wiring:onEngineEvent 会调用兜底记账钩子（turnId 已映射为会话全局号）', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'dsh', stubAdapter({ value: null }));
    const spy = vi.spyOn(sm as unknown as { trackUsageCheckpoint: () => void }, 'trackUsageCheckpoint');
    (sm as unknown as { onEngineEvent: (s: string, e: EngineEvent) => void }).onEngineEvent('s1', { type: 'turn.started', turnId: 3 });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('error 收尾终账：event.usage 入账，requests 按 apiCalls，questions 不虚增', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'dsh');
    track(sm, 's1', { type: 'turn.started', turnId: 7 });
    track(sm, 's1', {
      type: 'turn.ended',
      turnId: 7,
      stopReason: 'error',
      usage: { inputTokens: 300, outputTokens: 100, cachedInputTokens: 50, apiCalls: 4 },
      resolvedModel: 'gateway/deepseek-v4-pro',
    });
    await flushLedger(sm);
    const rows = checkpointRows(sm, 's1');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ turnId: 7, calls: 4, input: 300, output: 100, cached: 50, model: 'gateway/deepseek-v4-pro', questions: 0 });
    // 聚合：token/请求入账；模型名归一剥掉 provider 前缀；提问数保持 0。
    const stats = statsOf(sm);
    expect(stats.totals.questions).toBe(0);
    expect(stats.totals.requests).toBe(4);
    expect(stats.totals.inputTokens).toBe(300);
    expect(stats.totals.outputTokens).toBe(100);
    expect(stats.byModel.find((m) => m.model === 'deepseek-v4-pro')?.inputTokens).toBe(300);
    expect(stats.byEngine.find((e) => e.engine === 'dsh')?.outputTokens).toBe(100);
  });

  it('error 收尾且 event 无 usage：适配器快照兜底', async () => {
    const holder = { value: { inputTokens: 1200, outputTokens: 340, cachedInputTokens: 800, apiCalls: 6 } as InFlightUsageSnapshot | null };
    const sm = makeSM();
    injectSession(sm, 's1', 'codex', stubAdapter(holder));
    track(sm, 's1', { type: 'turn.started', turnId: 2 });
    holder.value = null; // 终账时刻快照槽已清（模拟收尾前最后一次取样即兜底源）
    track(sm, 's1', { type: 'turn.started', turnId: 3 });
    holder.value = { inputTokens: 55, outputTokens: 66, cachedInputTokens: 0, apiCalls: 2 };
    track(sm, 's1', { type: 'turn.ended', turnId: 3, stopReason: 'error' });
    await flushLedger(sm);
    const rows = checkpointRows(sm, 's1');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ turnId: 3, input: 55, output: 66, calls: 2 });
  });

  it('approx 估算视同无数据：不入账且不覆盖既有检查点行', async () => {
    const holder = { value: null as InFlightUsageSnapshot | null };
    const sm = makeSM();
    injectSession(sm, 's1', 'claude', stubAdapter(holder));
    // 先有周期检查点行（input 50）。
    track(sm, 's1', { type: 'turn.started', turnId: 9 });
    holder.value = { inputTokens: 50, outputTokens: 0, cachedInputTokens: 0, apiCalls: 1 };
    await (sm as unknown as { sweepUsageCheckpoints: () => void }).sweepUsageCheckpoints();
    await flushLedger(sm);
    // 收尾只有字符估算（approx），且此刻无快照可得 → 保留既有行。
    track(sm, 's1', { type: 'turn.ended', turnId: 9, stopReason: 'error', usage: { outputTokens: 777, approx: true } });
    await flushLedger(sm);
    const rows = checkpointRows(sm, 's1');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ turnId: 9, input: 50 });
    const stats = statsOf(sm);
    expect(stats.totals.outputTokens).toBe(0); // 估算值绝不当真数据入账
  });

  it('正常收尾：清理该回合检查点；消息文件正式行恰好计一次', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'dsh');
    // 周期检查点先行落盘（回合进行中）。
    const holder = { value: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0, apiCalls: 1 } as InFlightUsageSnapshot | null };
    injectSession(sm, 's1', 'dsh', stubAdapter(holder));
    track(sm, 's1', { type: 'turn.started', turnId: 11 });
    await (sm as unknown as { sweepUsageCheckpoints: () => void }).sweepUsageCheckpoints();
    await flushLedger(sm);
    expect(checkpointRows(sm, 's1')).toHaveLength(1);
    // 正常收尾 → 检查点残行作废。
    track(sm, 's1', { type: 'turn.ended', turnId: 11, stopReason: 'cancelled' });
    await flushLedger(sm);
    expect(checkpointRows(sm, 's1')).toHaveLength(0);
    // 渲染层照常落盘正式 turn_end 行（写消息文件模拟）→ 统计只此一份。
    const msgDir = join(state.dir, 'messages');
    mkdirSync(msgDir, { recursive: true });
    const now = Date.now();
    writeFileSync(
      join(msgDir, 's1.json'),
      JSON.stringify([
        { kind: 'user', id: 'q1', turnId: 11, text: 'hi', createdAt: now - 1_000 },
        { kind: 'turn_end', id: 't1', turnId: 11, stopReason: 'cancelled', createdAt: now, usage: { inputTokens: 900, outputTokens: 30 }, modelId: 'deepseek-chat' },
      ]),
      'utf8',
    );
    const stats = statsOf(sm);
    expect(stats.totals.requests).toBe(1);
    expect(stats.totals.inputTokens).toBe(900);
    expect(stats.totals.outputTokens).toBe(30);
    expect(stats.totals.questions).toBe(1); // 提问口径仍由消息文件统计
  });

  it('周期检查点（fake timers）：值变才写盘、同键替换不追加', async () => {
    vi.useFakeTimers();
    const holder = { value: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 0, apiCalls: 3 } as InFlightUsageSnapshot | null };
    const sm = makeSM();
    injectSession(sm, 's1', 'dsh', stubAdapter(holder));
    track(sm, 's1', { type: 'turn.started', turnId: 21 });
    await vi.advanceTimersByTimeAsync(30_000);
    await flushLedger(sm);
    expect(checkpointRows(sm, 's1')).toMatchObject([{ turnId: 21, input: 100 }]);
    const file = join(state.dir, 'usage-checkpoint-ledger.json');
    const before = readFileSync(file, 'utf8');
    await vi.advanceTimersByTimeAsync(30_000); // 快照未变 → 不写盘
    expect(readFileSync(file, 'utf8')).toBe(before);
    holder.value = { inputTokens: 250, outputTokens: 90, cachedInputTokens: 40, apiCalls: 5 };
    await vi.advanceTimersByTimeAsync(30_000); // 快照变化 → 同键替换
    await flushLedger(sm);
    const rows = checkpointRows(sm, 's1');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ turnId: 21, input: 250, output: 90, cached: 40, calls: 5 });
  });

  it('「闪退」：弃置实例后同目录新实例重读，检查点行入账且回合号防碰撞', async () => {
    const holder = { value: { inputTokens: 4000, outputTokens: 1500, cachedInputTokens: 0, apiCalls: 12 } as InFlightUsageSnapshot | null };
    const sm1 = makeSM();
    injectSession(sm1, 's1', 'dsh', stubAdapter(holder));
    track(sm1, 's1', { type: 'turn.started', turnId: 42 }); // 消息文件里永远不会有 turn 42
    await (sm1 as unknown as { sweepUsageCheckpoints: () => void }).sweepUsageCheckpoints();
    await flushLedger(sm1);
    // 弃置 sm1（不发 turn.ended、不 disposeAll —— 即闪退），新实例从磁盘恢复。
    const sm2 = makeSM();
    injectSession(sm2, 's1', 'dsh'); // 重启后会话仍在（消息文件缺 turn_end 行）
    const stats = statsOf(sm2);
    expect(stats.totals.inputTokens).toBe(4000);
    expect(stats.totals.outputTokens).toBe(1500);
    expect(stats.totals.requests).toBe(12);
    // 新进程续号必须跳过崩溃回合号，否则下个真实回合复用 42 会顶掉台账行的去重键。
    expect((sm2 as unknown as { sessionMaxTurnId: (s: string) => number }).sessionMaxTurnId('s1')).toBeGreaterThanOrEqual(42);
  });

  it('旧数据兼容：已读但遗留 interrupted 的会话在恢复时清除状态', () => {
    const meta = { ...metaOf('s1', 'dsh'), unread: false, interrupted: { at: 123 } };
    writeFileSync(join(state.dir, 'sessions.json'), JSON.stringify([meta]), 'utf8');

    const sm = makeSM();

    expect(sm.list()[0]?.unread).toBe(false);
    expect(sm.list()[0]?.interrupted).toBeUndefined();
  });

  it('disposeAll 冲账：在途回合快照在树杀前入账并 flush', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'dsh', stubAdapter({ value: { inputTokens: 70, outputTokens: 80, cachedInputTokens: 0, apiCalls: 2 } }));
    track(sm, 's1', { type: 'turn.started', turnId: 33 });
    await sm.disposeAll();
    expect(checkpointRows(sm, 's1')).toMatchObject([{ turnId: 33, input: 70, output: 80 }]);
  });

  it('引擎过滤：checkpoint 来源受 query.engine 约束', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'dsh');
    injectSession(sm, 's2', 'claude');
    track(sm, 's1', { type: 'turn.started', turnId: 1 });
    track(sm, 's1', { type: 'turn.ended', turnId: 1, stopReason: 'error', usage: { inputTokens: 100, outputTokens: 10 } });
    track(sm, 's2', { type: 'turn.started', turnId: 1 });
    track(sm, 's2', { type: 'turn.ended', turnId: 1, stopReason: 'error', usage: { inputTokens: 200, outputTokens: 20 } });
    await flushLedger(sm);
    const filtered = statsOf(sm, { engine: 'dsh' });
    expect(filtered.totals.inputTokens).toBe(100);
    expect(filtered.byEngine.map((e) => e.engine)).toEqual(['dsh']);
    const all = statsOf(sm);
    expect(all.totals.inputTokens).toBe(300);
  });

  it('backgroundPending 两段式：先 background 写行，真完成 end_turn 后移除', async () => {
    const holder = { value: { inputTokens: 60, outputTokens: 0, cachedInputTokens: 0, apiCalls: 1 } as InFlightUsageSnapshot | null };
    const sm = makeSM();
    injectSession(sm, 's1', 'omp', stubAdapter(holder));
    track(sm, 's1', { type: 'turn.started', turnId: 5 });
    track(sm, 's1', { type: 'turn.ended', turnId: 5, stopReason: 'background', backgroundPending: true });
    await flushLedger(sm);
    expect(checkpointRows(sm, 's1')).toHaveLength(1);
    track(sm, 's1', { type: 'turn.started', turnId: 5 }); // 同一全局号的真实收尾（渲染层将出统计行）
    track(sm, 's1', { type: 'turn.ended', turnId: 5, stopReason: 'end_turn', showStats: true, usage: { inputTokens: 600, outputTokens: 60 } });
    await flushLedger(sm);
    expect(checkpointRows(sm, 's1')).toHaveLength(0);
    // 主进程对 end_turn 不记账（渲染层照常出统计行 —— 本设计不动），台账已让位
    // 且无消息文件 → 统计为 0 即正确（不与 background 检查点行的 60 叠加）。
    const stats = statsOf(sm);
    expect(stats.totals.inputTokens).toBe(0);
  });

  it('在途登记缺失时直接来 lossy turn.ended：合成登记照常终账', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'dsh');
    track(sm, 's1', { type: 'turn.ended', turnId: 8, stopReason: 'error', usage: { inputTokens: 15, outputTokens: 25 } });
    await flushLedger(sm);
    expect(checkpointRows(sm, 's1')).toMatchObject([{ turnId: 8, input: 15, output: 25 }]);
  });

  it('sessionUsageCost：台账兜底行并入费用与 ledger 合计，同号消息文件行让位', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'dsh');
    // 中断回合：检查点终账（模型名带 provider 前缀，读时须归一再查费率）。
    track(sm, 's1', { type: 'turn.started', turnId: 12 });
    track(sm, 's1', {
      type: 'turn.ended',
      turnId: 12,
      stopReason: 'error',
      usage: { inputTokens: 300, outputTokens: 100, cachedInputTokens: 50, apiCalls: 4 },
      resolvedModel: 'gateway/deepseek-v4-pro',
    });
    await flushLedger(sm);
    // 已回退回合：回退台账沉淀（turnId 5 已从消息截断，不会与活行同号）。
    const rbTs = Date.now() - 60_000;
    const rollbackLedger = (sm as unknown as {
      usageRollbackLedger: {
        append(s: string, e: 'dsh', rows: unknown[], o?: { merge?: boolean }): Promise<void>;
        flush(): Promise<void>;
      };
    }).usageRollbackLedger;
    await rollbackLedger.append(
      's1',
      'dsh',
      [{ ts: rbTs, turnId: 5, calls: 2, input: 1200, output: 340, cached: 800, model: 'deepseek-chat', questions: 0 }],
      { merge: true },
    );
    await rollbackLedger.flush();
    // 正常收尾回合：消息文件 turn_end 行 + 同号检查点残行（应让位不双计）。
    const cpLedger = (sm as unknown as {
      usageCheckpointLedger: {
        append(s: string, e: 'dsh', rows: unknown[], o?: { merge?: boolean }): Promise<void>;
        flush(): Promise<void>;
      };
    }).usageCheckpointLedger;
    await cpLedger.append(
      's1',
      'dsh',
      [{ ts: Date.now(), turnId: 11, calls: 99, input: 99_000, output: 990, cached: 0, model: 'deepseek-chat', questions: 0 }],
      { merge: true },
    );
    await cpLedger.flush();
    const msgDir = join(state.dir, 'messages');
    mkdirSync(msgDir, { recursive: true });
    const liveTs = Date.now();
    writeFileSync(
      join(msgDir, 's1.json'),
      JSON.stringify([
        { kind: 'user', id: 'q1', turnId: 11, text: 'hi', createdAt: liveTs - 1_000 },
        { kind: 'turn_end', id: 't1', turnId: 11, stopReason: 'end_turn', createdAt: liveTs, usage: { inputTokens: 900, outputTokens: 30 }, modelId: 'deepseek-chat' },
      ]),
      'utf8',
    );

    const cost = sm.sessionUsageCost('s1');
    const entryPro = findPricing('deepseek-v4-pro', pricingTable());
    const entryChat = findPricing('deepseek-chat', pricingTable());
    assert(entryPro != null && entryChat != null);
    const cpRow = checkpointRows(sm, 's1').find((r) => r.turnId === 12) as { ts: number };
    const cpCost = estimateRowCostUsd(entryPro, cpRow.ts, 300, 100, 50, 7.2);
    const rbCost = estimateRowCostUsd(entryChat, rbTs, 1200, 340, 800, 7.2);
    const liveCost = estimateRowCostUsd(entryChat, liveTs, 900, 30, 0, 7.2);
    // 费用 = 消息行 + 检查点行（模型名归一后命中 deepseek-v4-pro）+ 回退行；
    // 同号残行（calls 99）不双计。
    expect(cost.costUsd).toBeCloseTo(cpCost + rbCost + liveCost, 12);
    expect(cost.byModel.find((m) => m.model === 'deepseek-v4-pro')?.costUsd).toBeCloseTo(cpCost, 12);
    // ledger 合计只含台账行（检查点 4 次 + 回退 2 次），不含消息文件行与残行。
    expect(cost.ledger).toEqual({ calls: 6, input: 1500, output: 440, cached: 850 });
    expect(cost.costPartial).toBe(false);
  });

  it('sessionUsageCost：宿主归并赛马角色会话消耗（race 拆分、角色不递归、全局不双计）', () => {
    const sm = makeSM();
    injectSession(sm, 'host', 'dsh');
    injectSession(sm, 'racerA', 'codex');
    // 角色会话 meta 带 raceId（归并守卫：角色自身不做归并，不递归）。
    (sm as unknown as { sessions: Map<string, { meta: SessionMeta }> }).sessions.get('racerA')!.meta.raceId = 'race-1';
    // 装配解析器（index.ts 同款）：host → 本场角色会话；含已删角色会话应跳过。
    sm.setRaceRoleSessionsResolver((parentId) => (parentId === 'host' ? ['racerA', 'ghost'] : []));
    const msgDir = join(state.dir, 'messages');
    mkdirSync(msgDir, { recursive: true });
    const now = Date.now();
    writeFileSync(
      join(msgDir, 'host.json'),
      JSON.stringify([
        { kind: 'user', id: 'q1', turnId: 1, text: 'hi', createdAt: now - 1_000 },
        { kind: 'turn_end', id: 't1', turnId: 1, stopReason: 'end_turn', createdAt: now, usage: { inputTokens: 100, outputTokens: 50 }, modelId: 'deepseek-chat' },
      ]),
      'utf8',
    );
    writeFileSync(
      join(msgDir, 'racerA.json'),
      JSON.stringify([
        { kind: 'user', id: 'q2', turnId: 1, text: 'go', createdAt: now - 1_000 },
        { kind: 'turn_end', id: 't2', turnId: 1, stopReason: 'end_turn', createdAt: now, usage: { inputTokens: 1000, outputTokens: 200 }, modelId: 'deepseek-chat' },
      ]),
      'utf8',
    );

    const entry = findPricing('deepseek-chat', pricingTable());
    assert(entry != null);
    const ownCost = estimateRowCostUsd(entry, now, 100, 50, 0, 7.2);
    const raceCost = estimateRowCostUsd(entry, now, 1000, 200, 0, 7.2);

    const cost = sm.sessionUsageCost('host');
    // 总额并入赛马份；race 拆出本场角色会话合计（已删角色会话跳过）。
    expect(cost.race.sessions).toBe(1);
    expect(cost.race.input).toBe(1000);
    expect(cost.race.output).toBe(200);
    expect(cost.race.costUsd).toBeCloseTo(raceCost, 12);
    expect(cost.costUsd).toBeCloseTo(ownCost + raceCost, 12);
    // byModel 合并同模型（100 + 1000）。
    expect(cost.byModel.find((m) => m.model === 'deepseek-chat')?.input).toBe(1100);

    // 角色会话自身不归并（meta.raceId 守卫）。
    const roleCost = sm.sessionUsageCost('racerA');
    expect(roleCost.race.sessions).toBe(0);
    expect(roleCost.costUsd).toBeCloseTo(raceCost, 12);

    // 全局统计按会话各自聚合：宿主 + 角色各一份，展示层归并不造成双计。
    const stats = statsOf(sm);
    expect(stats.totals.inputTokens).toBe(1100);
    expect(stats.totals.outputTokens).toBe(250);
  });

  it('远程直发 user.echo（turnId=0）也能计入提问次数', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'dsh');
    const msgDir = join(state.dir, 'messages');
    mkdirSync(msgDir, { recursive: true });
    const now = Date.now();
    writeFileSync(
      join(msgDir, 's1.json'),
      JSON.stringify([
        { kind: 'user', id: 'remote-q1', turnId: 0, text: '手机提问', createdAt: now - 2_000 },
        { kind: 'turn_end', id: 't1', turnId: 1, stopReason: 'end_turn', createdAt: now, usage: { inputTokens: 100, outputTokens: 20 }, modelId: 'deepseek-chat' },
      ]),
      'utf8',
    );
    const stats = statsOf(sm);
    expect(stats.totals.questions).toBe(1);
    expect(stats.totals.requests).toBe(1);
    expect(stats.buckets[0]?.questions).toBe(1);
  });

  it('会话切换引擎后：各回合按 turn_end.engine 精准归属原引擎，不随会话当前 engine 漂移', () => {
    const sm = makeSM();
    // 会话当前已切到 omp
    injectSession(sm, 's1', 'omp');
    const msgDir = join(state.dir, 'messages');
    mkdirSync(msgDir, { recursive: true });
    const now = Date.now();
    // 回合 1 发生在 dsh，回合 2 发生在 omp
    writeFileSync(
      join(msgDir, 's1.json'),
      JSON.stringify([
        { kind: 'user', id: 'u1', turnId: 1, text: 'hi', createdAt: now - 2000 },
        { kind: 'turn_end', id: 'te1', turnId: 1, stopReason: 'end_turn', engine: 'dsh', modelId: 'deepseek-v4-pro', usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 80, apiCalls: 1 }, createdAt: now - 1500 },
        { kind: 'user', id: 'u2', turnId: 2, text: 'next', createdAt: now - 1000 },
        { kind: 'turn_end', id: 'te2', turnId: 2, stopReason: 'end_turn', engine: 'omp', modelId: 'gemini-3.8-flash', usage: { inputTokens: 200, outputTokens: 40, cachedInputTokens: 0, apiCalls: 1 }, createdAt: now - 500 },
      ]),
      'utf8',
    );

    // 查 DSH：精确只出回合 1，不因当前会话是 omp 而被整会话排除
    const dshStats = statsOf(sm, { engine: 'dsh' });
    expect(dshStats.totals.requests).toBe(1);
    expect(dshStats.totals.inputTokens).toBe(100);
    expect(dshStats.byModel.map((m) => m.model)).toEqual(['deepseek-v4-pro']);
    expect(dshStats.byEngine.map((e) => e.engine)).toEqual(['dsh']);

    // 查 OMP：精确只出回合 2，不误吞历史 DSH 回合
    const ompStats = statsOf(sm, { engine: 'omp' });
    expect(ompStats.totals.requests).toBe(1);
    expect(ompStats.totals.inputTokens).toBe(200);
    expect(ompStats.byModel.map((m) => m.model)).toEqual(['gemini-3.8-flash']);
    expect(ompStats.byEngine.map((e) => e.engine)).toEqual(['omp']);

    // 查 全部：回合 1 + 2 同时在账
    const allStats = statsOf(sm);
    expect(allStats.totals.requests).toBe(2);
    expect(allStats.totals.inputTokens).toBe(300);
    expect(allStats.byModel.map((m) => m.model).sort()).toEqual(['deepseek-v4-pro', 'gemini-3.8-flash'].sort());
  });
});

/**
 * `usage.update` 的**窗口补齐**回归锚点（2026-09-20 手机端实测事故）。
 *
 * 事故形态：claude 的压缩回灌是「压缩后占用的**唯一**可信读数」，但适配器可能
 * **报不出窗口**（反向代理剥掉 `result.modelUsage`）→ 旧实现因 `size=0` 把整条更新
 * 吞掉 → 压缩卡片已显示「释放 786k」、输入框里的上下文占用却停在压缩前的高位。
 *
 * 契约（本用例逐条钉住）：窗口已知 → **改写事件补齐 size 后照常下发**；
 * 窗口完全未知 → **不下发** size=0 的帧（防污染 chatStore），改异步解析窗口。
 */
describe('usage.update 窗口补齐', () => {
  type Tap = (batch: Array<{ sessionId: string; event: EngineEvent }>) => void;
  const internals = (sm: SessionManager) =>
    sm as unknown as {
      onEngineEvent: (s: string, e: EngineEvent) => void;
      flushBatch: () => void;
    };

  function harness(): { sm: SessionManager; seen: EngineEvent[] } {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude');
    const seen: EngineEvent[] = [];
    (sm as unknown as { setEngineEventTap: (cb: Tap) => void }).setEngineEventTap((batch) => {
      for (const b of batch) seen.push(b.event);
    });
    return { sm, seen };
  }

  it('★ 引擎未知窗口时用本会话已知窗口补齐并照常下发（压缩后用量必须刷新）', () => {
    const { sm, seen } = harness();
    // 方法必须**带 this 调用**（解构会丢绑定）
    const onEngineEvent = (e: EngineEvent): void => internals(sm).onEngineEvent('s1', e);
    const flushBatch = (): void => internals(sm).flushBatch();
    // ① 先来一条带窗口的正常帧 → 本会话窗口已知（1M）
    onEngineEvent({ type: 'usage.update', used: 794_600, size: 1_000_000 });
    flushBatch();
    expect(seen.at(-1)).toMatchObject({ used: 794_600, size: 1_000_000 });
    // ② 压缩回灌：适配器只知 used（size=0）→ 补齐后下发（旧实现此处整条丢失）
    onEngineEvent({ type: 'usage.update', used: 11_900, size: 0 });
    flushBatch();
    expect(seen.at(-1)).toMatchObject({ type: 'usage.update', used: 11_900, size: 1_000_000 });
  });

  it('窗口完全未知时不下发 size=0 的帧（防污染 chatStore），只记 used', () => {
    const { sm, seen } = harness();
    // 方法必须**带 this 调用**（解构会丢绑定）
    const onEngineEvent = (e: EngineEvent): void => internals(sm).onEngineEvent('s1', e);
    const flushBatch = (): void => internals(sm).flushBatch();
    onEngineEvent({ type: 'usage.update', used: 11_900, size: 0 });
    flushBatch();
    expect(seen.filter((e) => e.type === 'usage.update')).toHaveLength(0);
    // used 仍被记下 —— 窗口解析到之后 syncContextWindowForModel 会用它补发一条
    const snap = (sm as unknown as { lastUsageSnapshot: Map<string, { used: number; size: number }> }).lastUsageSnapshot.get('s1');
    expect(snap).toEqual({ used: 11_900, size: 0 });
  });

  it('引擎报了窗口就照用（不被已知窗口覆盖）', () => {
    const { sm, seen } = harness();
    // 方法必须**带 this 调用**（解构会丢绑定）
    const onEngineEvent = (e: EngineEvent): void => internals(sm).onEngineEvent('s1', e);
    const flushBatch = (): void => internals(sm).flushBatch();
    onEngineEvent({ type: 'usage.update', used: 794_600, size: 1_000_000 });
    flushBatch();
    onEngineEvent({ type: 'usage.update', used: 5_000, size: 200_000 });
    flushBatch();
    expect(seen.at(-1)).toMatchObject({ used: 5_000, size: 200_000 });
  });
});

/**
 * **按模型分账**在统计面的回归（2026-09-20/21 用户报障：子代理用的模型在
 * 全局「总计」里查无此行）。适配器侧的锚点在
 * `src/main/engine/claude/ClaudeAdapter.usageSplit.test.ts`（真机帧证据）；
 * 这里钉的是**统计面**：renderer 侧写进 turn_end 的 `usage.byModel` 如何在
 * 按模型聚合、按模型计费、回合行费用、检查点台账四条路径上被正确归集。
 */
describe('SessionManager 按模型分账归集', () => {
  /** 写一个带 byModel 的 turn_end 回合（主 deepseek-chat + 子代理 deepseek-v4-pro）。 */
  function writeTurn(sm: SessionManager, sessionId: string, usage: unknown): void {
    const msgDir = join(state.dir, 'messages');
    mkdirSync(msgDir, { recursive: true });
    const ts = Date.now();
    writeFileSync(
      join(msgDir, `${sessionId}.json`),
      JSON.stringify([
        { kind: 'user', id: 'q1', turnId: 1, text: 'hi', createdAt: ts - 1_000 },
        { kind: 'turn_end', id: 't1', turnId: 1, stopReason: 'end_turn', createdAt: ts, usage, modelId: 'deepseek-chat' },
      ]),
      'utf8',
    );
  }

  it('★ 全局统计：子代理模型独立成行（token/请求数/费用各按自己的费率），总量 = 行总量', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude');
    writeTurn(sm, 's1', {
      inputTokens: 1200,
      outputTokens: 130,
      cachedInputTokens: 50,
      apiCalls: 5,
      byModel: [
        { model: 'deepseek-chat', inputTokens: 900, outputTokens: 30, calls: 2 },
        { model: 'deepseek-v4-pro', inputTokens: 300, outputTokens: 100, cachedInputTokens: 50, calls: 3 },
      ],
    });
    const stats = statsOf(sm);
    expect(stats.totals.inputTokens).toBe(1200);
    expect(stats.totals.outputTokens).toBe(130);
    expect(stats.totals.cachedTokens).toBe(50);
    expect(stats.totals.requests).toBe(5);
    const main = stats.byModel.find((m) => m.model === 'deepseek-chat')!;
    const sub = stats.byModel.find((m) => m.model === 'deepseek-v4-pro')!;
    expect(main).toMatchObject({ requests: 2, inputTokens: 900, outputTokens: 30, cachedTokens: 0 });
    expect(sub).toMatchObject({ requests: 3, inputTokens: 300, outputTokens: 100, cachedTokens: 50 });
    const entryChat = findPricing('deepseek-chat', pricingTable())!;
    const entryPro = findPricing('deepseek-v4-pro', pricingTable())!;
    const ts = (sm as unknown as { usageRowCache: Map<string, { rows: Array<{ ts: number }> }> }).usageRowCache.get('s1')!.rows[0]!.ts;
    expect(main.costUsd).toBeCloseTo(estimateRowCostUsd(entryChat, ts, 900, 30, 0, 7.2), 12);
    expect(sub.costUsd).toBeCloseTo(estimateRowCostUsd(entryPro, ts, 300, 100, 50, 7.2), 12);
    expect(main.costUsd + sub.costUsd).toBeCloseTo(stats.totals.costUsd, 12);
    // 每行挂自己命中的费率条目（悬浮详情）。
    expect(main.pricing?.model).toBe(entryChat.model);
    expect(sub.pricing?.model).toBe(entryPro.model);
  });

  it('★ 同模型的大小写变体（实测 `k3-256k[1m]` / `k3-256k[1M]`）读时归一合成一行，请求数不丢', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude');
    writeTurn(sm, 's1', {
      inputTokens: 77967,
      outputTokens: 697,
      apiCalls: 5,
      byModel: [
        { model: 'k3-256k[1m]', inputTokens: 39321, outputTokens: 171, cachedInputTokens: 25856, calls: 2 },
        { model: 'k3-256k[1M]', inputTokens: 38646, outputTokens: 526, cachedInputTokens: 32512, calls: 3 },
      ],
    });
    const stats = statsOf(sm);
    const k3 = stats.byModel.filter((m) => m.model.startsWith('k3-256k'));
    expect(k3).toHaveLength(1);
    expect(k3[0]).toMatchObject({ model: 'k3-256k', requests: 5, inputTokens: 77967, outputTokens: 697, cachedTokens: 58368 });
    expect(stats.totals.inputTokens).toBe(77967);
  });

  it('会话费用面板：byModel 逐模型拆行，合计 = 各段之和（子代理模型按自己的价）', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude');
    writeTurn(sm, 's1', {
      inputTokens: 1200,
      outputTokens: 130,
      apiCalls: 5,
      byModel: [
        { model: 'deepseek-chat', inputTokens: 900, outputTokens: 30, calls: 2 },
        { model: 'deepseek-v4-pro', inputTokens: 300, outputTokens: 100, calls: 3 },
      ],
    });
    const cost = sm.sessionUsageCost('s1');
    const models = cost.byModel.map((m) => m.model).sort();
    expect(models).toEqual(['deepseek-chat', 'deepseek-v4-pro']);
    expect(cost.byModel.reduce((a, m) => a + m.costUsd, 0)).toBeCloseTo(cost.costUsd, 12);
  });

  it('单回合费用：byModel 逐段各查费率后求和（主模型未命中费率也不影响子代理那段的呈现）', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude');
    const createdAt = Date.now();
    const list = sm.turnUsageCosts('s1', [
      {
        messageId: 't1',
        createdAt,
        resolvedModel: 'deepseek-chat',
        usage: {
          inputTokens: 1200,
          outputTokens: 130,
          byModel: [
            { model: 'deepseek-chat', inputTokens: 900, outputTokens: 30 },
            { model: 'deepseek-v4-pro', inputTokens: 300, outputTokens: 100 },
          ],
        },
      },
      {
        // 全部段都未命中费率 → 该行不返回（与旧行为一致）
        messageId: 't2',
        createdAt,
        resolvedModel: 'no-such-model-xyz',
        usage: { inputTokens: 10, outputTokens: 1 },
      },
    ]);
    expect(list.map((x) => x.messageId)).toEqual(['t1']);
    const entryChat = findPricing('deepseek-chat', pricingTable())!;
    const entryPro = findPricing('deepseek-v4-pro', pricingTable())!;
    // deepseek 是 CNY 原价条目 → 两段同币种，按原币求和（不折算）
    expect(list[0]!.currency).toBe('cny');
    expect(list[0]!.cost).toBeCloseTo(
      estimateRowCost(entryChat, createdAt, 900, 30, 0) + estimateRowCost(entryPro, createdAt, 300, 100, 0),
      12,
    );
  });

  it('检查点台账：中断回合的分账随行落账（闪退兜底不丢模型归属）', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude', stubAdapter({ value: null }));
    track(sm, 's1', {
      type: 'turn.ended',
      turnId: 7,
      stopReason: 'error',
      usage: {
        inputTokens: 1200,
        outputTokens: 130,
        apiCalls: 5,
        byModel: [
          { model: 'deepseek-chat', inputTokens: 900, outputTokens: 30, calls: 2 },
          { model: 'deepseek-v4-pro', inputTokens: 300, outputTokens: 100, calls: 3 },
        ],
      },
    } as never);
    await flushLedger(sm);
    const row = checkpointRows(sm, 's1').find((r) => r.turnId === 7)!;
    expect(row.byModel).toEqual([
      { model: 'deepseek-chat', inputTokens: 900, outputTokens: 30, calls: 2 },
      { model: 'deepseek-v4-pro', inputTokens: 300, outputTokens: 100, calls: 3 },
    ]);
    // 统计侧照常按段归集（无消息文件，故意只走台账路径）
    const stats = statsOf(sm);
    expect(stats.byModel.find((m) => m.model === 'deepseek-v4-pro')).toMatchObject({ requests: 3, inputTokens: 300, outputTokens: 100 });
    expect(stats.totals.inputTokens).toBe(1200);
  });
});

/**
 * 对抗评审 M1/M2/S1 回归（2026-09-21）。
 *
 * M1：`disposeAll` 的退出冲账是三个 `snapshotInFlightUsage` 调用点里唯一漏传
 * `snap.byModel` 的，而检查点台账**同 turnId 覆盖式**写入 —— 优雅退出会把周期
 * sweep 已落盘的带分账行整行冲掉，在途多模型回合（主线程 + 子代理）瞬间退化成
 * 「整笔归主模型」。M2：`turnUsageCosts` 未走残差规则，codex 那种「只给具名子代理段」
 * 的回合气泡会漏计主线程那部分（子代理模型未命中费率时整条气泡都不显示）。
 * S1：纯 calls 零 token 的池条目被 `modelSegments` 丢成零值段后，请求数残差没机会补。
 */
describe('SessionManager 分账修复回归（评审 M1/M2/S1）', () => {
  it('★ M1 退出冲账带上分账（否则覆盖掉 sweep 已落盘的带分账行）', async () => {
    const sm = makeSM();
    const byModel = [
      { model: 'deepseek-chat', inputTokens: 900, outputTokens: 30, calls: 2 },
      { model: 'deepseek-v4-pro', inputTokens: 300, outputTokens: 100, calls: 3 },
    ];
    injectSession(sm, 's1', 'claude', stubAdapter({ value: { inputTokens: 1200, outputTokens: 130, cachedInputTokens: 0, apiCalls: 5, byModel } }));
    track(sm, 's1', { type: 'turn.started', turnId: 41 });
    await sm.disposeAll();
    const row = checkpointRows(sm, 's1').find((r) => r.turnId === 41)!;
    expect(row.byModel).toEqual(byModel);
    // 落盘后统计侧照样能按段归集（无消息文件，只走台账路径）
    const stats = statsOf(sm);
    expect(stats.byModel.find((m) => m.model === 'deepseek-v4-pro')).toMatchObject({ requests: 3, inputTokens: 300, outputTokens: 100 });
    expect(stats.totals.inputTokens).toBe(1200);
  });

  it('★ M2 单回合费用走残差规则：只给具名子代理段时，主线程那部分照样计价', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'codex');
    const createdAt = Date.now();
    // codex 形态：byModel 只有具名子代理那一段，主线程 token 在总量里但不在段里
    const list = sm.turnUsageCosts('s1', [
      {
        messageId: 't1',
        createdAt,
        resolvedModel: 'deepseek-chat',
        usage: {
          inputTokens: 1200,
          outputTokens: 130,
          byModel: [{ model: 'deepseek-v4-pro', inputTokens: 300, outputTokens: 100 }],
        },
      },
    ]);
    expect(list.map((x) => x.messageId)).toEqual(['t1']);
    const entryChat = findPricing('deepseek-chat', pricingTable())!;
    const entryPro = findPricing('deepseek-v4-pro', pricingTable())!;
    // 残差（900/30）归行模型 deepseek-chat，与具名段一起求和
    expect(list[0]!.cost).toBeCloseTo(
      estimateRowCost(entryChat, createdAt, 900, 30, 0) + estimateRowCost(entryPro, createdAt, 300, 100, 0),
      12,
    );
  });

  it('★ M2b 子代理段未命中费率时，主线程那段仍让气泡有费用（不整条消失）', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'codex');
    const createdAt = Date.now();
    const list = sm.turnUsageCosts('s1', [
      {
        messageId: 't1',
        createdAt,
        resolvedModel: 'deepseek-chat',
        usage: {
          inputTokens: 1200,
          outputTokens: 130,
          byModel: [{ model: 'no-such-model-xyz', inputTokens: 300, outputTokens: 100 }],
        },
      },
    ]);
    expect(list).toHaveLength(1);
    const entryChat = findPricing('deepseek-chat', pricingTable())!;
    expect(list[0]!.cost).toBeCloseTo(estimateRowCost(entryChat, createdAt, 900, 30, 0), 12);
  });

  it('★ S1 请求数残差独立成立：有模型名但只报了调用数的段不再漏计', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude');
    // 行级 3 次调用；具名段只有 token（无 calls）→ 残差段承接 3 次调用并归行模型
    const msgDir = join(state.dir, 'messages');
    mkdirSync(msgDir, { recursive: true });
    const ts = Date.now();
    writeFileSync(
      join(msgDir, 's1.json'),
      JSON.stringify([
        { kind: 'user', id: 'q1', turnId: 1, text: 'hi', createdAt: ts - 1000 },
        {
          kind: 'turn_end',
          id: 't1',
          turnId: 1,
          stopReason: 'end_turn',
          createdAt: ts,
          modelId: 'deepseek-chat',
          usage: { inputTokens: 100, outputTokens: 10, apiCalls: 3, byModel: [{ model: 'deepseek-v4-pro', inputTokens: 100, outputTokens: 10 }] },
        },
      ]),
      'utf8',
    );
    const stats = statsOf(sm);
    expect(stats.totals.requests).toBe(3);
    // 按模型请求数之和 ≡ 总请求数（token 残差为 0，此前这段调用会永远漏在按模型表外）
    expect(stats.byModel.reduce((a, m) => a + m.requests, 0)).toBe(3);
  });
});
