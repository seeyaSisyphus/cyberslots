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
import type { EngineEvent, EngineId, SessionMeta, UnifiedMessage, UsageInfo, UsageStatsQuery } from '@shared/types';
import { estimateRowCost, estimateRowCostUsd, findPricing, pricingTable } from '../usage/pricing';
import { mergeSessionUsageTotals, summarizeMessages } from '@shared/usageSummary';
import { serializeHistory } from './historySeed';
import { SessionManager } from './SessionManager';
import type { MessageStartupFacts } from './messageStore';

// vi.mock 工厂被提升到变量声明之前 —— 用 hoisted 容器让每个用例切换 tmp 目录。
const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  // 防抖写盘与清理可能竞争：给 rm 少量重试，避免 ENOTEMPTY 假红。
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-checkpoint-'));
  dirs.push(state.dir);
});

/** 构造被测对象：8 个构造依赖在本功能路径上零调用，空桩即可。
 *  （workspaces 空表：构造期的 sweepWorktreeWorkspaceEntities 会读它。） */
function makeSM(): SessionManager {
  const sm = new SessionManager(
    {
      get: () => ({
        cnyRate: 7.2,
        workspaces: [],
        errorRetry: { enabled: false },
        notifications: {},
        vision: { enabled: false, targets: [], deadlineMs: 90_000, timeoutMs: 45_000 },
      }),
    } as never,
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

function injectSession(
  sm: SessionManager,
  id: string,
  engine: EngineId,
  adapter?: EngineAdapter,
  metaPatch?: Partial<SessionMeta>,
): void {
  (sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, {
    meta: { ...metaOf(id, engine), ...metaPatch },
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
    track(sm, 's1', { type: 'turn.ended', turnId: 3, stopReason: 'error', outputDurationMs: 12_345 });
    await flushLedger(sm);
    const rows = checkpointRows(sm, 's1');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ turnId: 3, input: 55, output: 66, calls: 2, outputDurationMs: 12_345 });
  });

  it('★ claude 台账行带 usageRepaired 标（写路径闭合，P0 同病）', async () => {
    // 修复后 claude 的 `turn.ended.usage` 已是**逐回合增量**（ClaudeAdapter 逐帧
    // diffCumulative）→ 台账行必须自证，否则读侧 `repairLedgerRows` 会当累计快照
    // 再差一遍并固化（合成序列实测 −42.9%）。非 claude 不打标（误标会掩盖真问题）。
    const sm = makeSM();
    const holder: { value: InFlightUsageSnapshot | null } = { value: null };
    injectSession(sm, 's1', 'claude', stubAdapter(holder));
    track(sm, 's1', { type: 'turn.started', turnId: 4 });
    track(sm, 's1', {
      type: 'turn.ended',
      turnId: 4,
      stopReason: 'error',
      usage: { inputTokens: 120_000, outputTokens: 3_000, apiCalls: 5, byModel: [{ model: 'a', inputTokens: 120_000, outputTokens: 3_000, calls: 5 }] },
    });
    await flushLedger(sm);
    expect(checkpointRows(sm, 's1')[0]).toMatchObject({ turnId: 4, usageRepaired: true });

    // 非 claude：不打标
    injectSession(sm, 's2', 'codex', stubAdapter(holder));
    track(sm, 's2', { type: 'turn.started', turnId: 5 });
    track(sm, 's2', {
      type: 'turn.ended',
      turnId: 5,
      stopReason: 'error',
      usage: { inputTokens: 120_000, outputTokens: 3_000, apiCalls: 5, byModel: [{ model: 'a', inputTokens: 120_000, outputTokens: 3_000, calls: 5 }] },
    });
    await flushLedger(sm);
    expect(checkpointRows(sm, 's2')[0]!.usageRepaired).toBeUndefined();
  });

  it('★ 内容身份闸：同一批调用的副本跨来源只计一次（del→del 类双计）', async () => {
    // 实测归属：fork 把父会话 turn_end 连 createdAt 一起复制 → 同一行的副本散落
    // 在「存活会话自有行 / 已删会话沉淀 / 回退台账 / 检查点台账」之间，而全局
    // 去重键是 `${sessionId}:turn:${turnId}`（副本换会话 id 就认不出）。修复前
    // 实测 14.4e9 token 双计（`del → del` 一类）。
    const sm = makeSM();
    const now = Date.now();
    const row = { ts: now, turnId: 7, input: 1_000_000, output: 20_000, cached: 0, model: 'deepseek-chat', engine: 'codex' as const, questions: 0 };
    // 两条**已删会话**台账条目持有同一行的副本
    const led = sm as unknown as { usageLedger: { append: (s: string, e: string, r: unknown[], o?: { merge?: boolean }) => Promise<void> } };
    await led.usageLedger.append('gone-a', 'codex', [row]);
    await led.usageLedger.append('gone-b', 'codex', [row]);
    const st = await sm.usageStats({ startTs: now - 3_600_000, endTs: now + 3_600_000 });
    expect(st.totals.inputTokens).toBe(1_000_000); // 只计一次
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
    const facts = await (sm2 as unknown as {
      messageStore: { readStartupFactsAsync(id: string, accept: (message: UnifiedMessage) => boolean): Promise<MessageStartupFacts> };
    }).messageStore.readStartupFactsAsync('s1', () => false);
    expect((sm2 as unknown as { sessionMaxTurnId: (s: string, f: MessageStartupFacts) => number }).sessionMaxTurnId('s1', facts)).toBeGreaterThanOrEqual(42);
  });

  it('启动事实降级时，续号回退全量历史取真实最大值', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'dsh');
    mkdirSync(join(state.dir, 'messages'), { recursive: true });
    writeFileSync(join(state.dir, 'messages', 's1.json'), JSON.stringify([
      { kind: 'turn_end', id: 'old', turnId: 40, stopReason: 'end_turn', createdAt: 1 },
      { kind: 'turn_end', id: 'new', turnId: 5, stopReason: 'end_turn', createdAt: 2 },
    ]), 'utf8');
    const facts: MessageStartupFacts = { hasHistory: true, maxTurnId: 0, degraded: true };
    expect((sm as unknown as { sessionMaxTurnId: (s: string, f: MessageStartupFacts) => number }).sessionMaxTurnId('s1', facts)).toBe(40);
  });

  it('undo 台账参与续号，删除回合的高水位不复用', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'dsh');
    const ledger = (sm as unknown as {
      usageRollbackLedger: {
        append(sessionId: string, engine: 'dsh', rows: Array<{ ts: number; turnId: number; calls: number; input: number; output: number; cached: number; model: string }>): Promise<void>;
      };
    }).usageRollbackLedger;
    await ledger.append('s1', 'dsh', [{ ts: 1, turnId: 40, calls: 1, input: 10, output: 5, cached: 0, model: 'm' }]);
    expect((sm as unknown as { sessionMaxTurnId: (s: string, f: MessageStartupFacts) => number }).sessionMaxTurnId('s1', { hasHistory: true, maxTurnId: 0 })).toBe(40);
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
    // 明细行名忠实于引擎上报（`gateway/` 供应商前缀保留）—— 归一裸名只用于查费率。
    expect(cost.byModel.find((m) => m.model === 'gateway/deepseek-v4-pro')?.costUsd).toBeCloseTo(cpCost, 12);
    // ledger 合计只含台账行（检查点 4 次 + 回退 2 次），不含消息文件行与残行。
    expect(cost.ledger).toEqual({ calls: 6, input: 1500, output: 440, cached: 850, genMs: 0, toolCalls: 0, rateMs: 0, rateOutput: 0 });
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

  it('★ 同模型的大小写变体（实测 `k3-256k[1m]` / `k3-256k[1M]`）合成一行，展示名剥变体后缀', () => {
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
    const k3 = stats.byModel.filter((m) => m.model.toLowerCase().startsWith('k3-256k'));
    // 仅大小写不同 = 同一模型 → 合一行；展示名**剥 `[...]` 变体后缀**（用户裁决
    // 2026-09-27：「Claude code 里模型 id 是带 1M 的，显示到用户界面的不带 1M」）——
    // 供应商分段不剥（见下条用例）。
    expect(k3).toHaveLength(1);
    expect(k3[0]).toMatchObject({ model: 'k3-256k', requests: 5, inputTokens: 77967, outputTokens: 697, cachedTokens: 58368 });
    expect(stats.totals.inputTokens).toBe(77967);
  });

  it('★ 供应商前缀**不剥离**、`[1M]` **剥离**：`wb:global:…[1M]` 与裸名各占一行', () => {
    // 2026-09-25 用户报障 + 裁决：面板里 2.66 亿 token 中有 2.17 亿的
    // `wb:global:deepseek-v4.1-flash` 整段不见。**三条**要求：
    //   ① 未命中费率的模型也必须出行（旧 `costUsd > 0` 过滤让它连行都没有）；
    //   ② 显示名保留 `wb:global:` 供应商分段（用户裁决「不需要剥离供应商名字」）；
    //   ③ 剥 `[1M]` 窗口标记（2026-09-27 追加裁决）—— 它不是身份的一部分，
    //      带与不带会被读成两个模型；身份比对/费率查表本就一律剥它。
    const sm = makeSM();
    injectSession(sm, 's1', 'claude');
    writeTurn(sm, 's1', {
      inputTokens: 1200,
      outputTokens: 130,
      apiCalls: 5,
      byModel: [
        { model: 'wb:global:deepseek-v4.1-flash[1M]', inputTokens: 900, outputTokens: 30, calls: 2 },
        { model: 'deepseek-v4.1-flash', inputTokens: 300, outputTokens: 100, calls: 3 },
      ],
    });
    const stats = statsOf(sm);
    const rows = stats.byModel.filter((m) => m.model.includes('deepseek-v4.1-flash'));
    // 供应商分段仍在 = **不同展示名** → 两行；`[1M]` 已剥。
    expect(rows).toHaveLength(2);
    expect(rows.map((m) => m.model).sort()).toEqual(['deepseek-v4.1-flash', 'wb:global:deepseek-v4.1-flash']);
    expect(rows.every((m) => m.costUsd > 0)).toBe(true); // 两者都命中费率（修复前整行消失）
    expect(rows.reduce((a, m) => a + m.inputTokens, 0)).toBe(1200);

    // 用户可见面：会话费用面板两行都在，名字保留供应商、剥变体后缀。
    const cost = sm.sessionUsageCost('s1');
    expect(cost.byModel.map((m) => m.model).sort()).toEqual(['deepseek-v4.1-flash', 'wb:global:deepseek-v4.1-flash']);
    expect(cost.byModel.reduce((a, m) => a + m.input, 0)).toBe(1200);
    expect(cost.byModel.every((m) => m.costUsd > 0)).toBe(true);
  });

  it('★ 行级 `display` 也剥变体后缀（`union-alpha[262k]` → `union-alpha`），与分段同口径', () => {
    // 行级 display（turn_end 的 resolvedModel 原样名）与分段 display 必须同口径，
    // 否则同一模型在「无分账」与「有分账」两种回合里显示成两个名字。
    const sm = makeSM();
    injectSession(sm, 's1', 'claude');
    const msgDir = join(state.dir, 'messages');
    mkdirSync(msgDir, { recursive: true });
    const ts = Date.now();
    writeFileSync(
      join(msgDir, 's1.json'),
      JSON.stringify([
        { kind: 'user', id: 'q1', turnId: 1, text: 'hi', createdAt: ts - 1_000 },
        {
          kind: 'turn_end', id: 't1', turnId: 1, stopReason: 'end_turn', createdAt: ts,
          usage: { inputTokens: 500, outputTokens: 50, apiCalls: 1 },
          modelId: 'opus', resolvedModel: 'union-alpha[262k]',
        },
      ]),
      'utf8',
    );
    const stats = statsOf(sm);
    expect(stats.byModel.map((m) => m.model)).toEqual(['union-alpha']);
    expect(sm.sessionUsageCost('s1')!.byModel.map((m) => m.model)).toEqual(['union-alpha']);
  });

  it('★ 无费率的模型照常出行（费用 0），不再被 `costUsd > 0` 滤掉', () => {
    // 用户裁决：「就算没有费率，只要使用了该模型就显示出来」。费用是否为下限
    // 由面板 costPartial 提示承担，不靠隐藏行。
    const sm = makeSM();
    injectSession(sm, 's1', 'claude');
    writeTurn(sm, 's1', {
      inputTokens: 500,
      outputTokens: 50,
      apiCalls: 2,
      byModel: [
        { model: 'some-unpriced-stealth-model', inputTokens: 400, outputTokens: 40, calls: 1 },
        { model: 'deepseek-chat', inputTokens: 100, outputTokens: 10, calls: 1 },
      ],
    });
    const cost = sm.sessionUsageCost('s1');
    // 无费率的那行必须出现，费用为 0，token 照计。
    const unpriced = cost.byModel.find((m) => m.model === 'some-unpriced-stealth-model');
    expect(unpriced).toBeDefined();
    expect(unpriced!.costUsd).toBe(0);
    expect(unpriced!.input).toBe(400);
    // 费用为下限 → 面板须标 costPartial（提示用户，而不是静默吞掉这行）。
    expect(cost.costPartial).toBe(true);
    // 全局统计同口径：也在列表里。
    const stats = statsOf(sm);
    expect(stats.byModel.map((m) => m.model)).toContain('some-unpriced-stealth-model');
    expect(stats.totals.costPartial).toBe(true);
  });

  it('冒号供应商分段**不参与展示剥离**：`deepseek:deepseek-flash` 原样显示，费率按裸名命中', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'opencode');
    writeTurn(sm, 's1', {
      inputTokens: 100,
      outputTokens: 10,
      apiCalls: 2,
      byModel: [
        { model: 'qwen3.8-27b:free', inputTokens: 60, outputTokens: 6, calls: 1 },
        { model: 'deepseek:deepseek-flash', inputTokens: 40, outputTokens: 4, calls: 1 },
      ],
    });
    const names = statsOf(sm).byModel.map((m) => m.model).sort();
    // 展示名原样（含供应商分段与 `:free` 变体后缀）—— 归一仅用于查费率。
    expect(names).toEqual(['deepseek:deepseek-flash', 'qwen3.8-27b:free']);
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

  it('★ 台账残差的展示名随同名段（2026-09-28 实测「一个没次数一个没费用」）：同一模型不再撕成两行', async () => {
    // 事故形态：检查点/回退台账行**不存 display**（写侧只冻结归一后的 `model`），
    // 而同一行的段名是引擎原样名 `wb/g:deepseek-flash[1M]`。旧实现残差随行名
    // （归一裸名 `deepseek-flash`）另立一桶 → 面板两行：`wb/g:deepseek-flash`
    // 有 token/费用但次数 0（没次数），`deepseek-flash` 有次数 432 但 0 token
    // （没费用，费率查不到）。真实数据里这类行 14 条 / 432 次调用（claude 网关
    // 混排前缀：帧自报裸名、modelUsage 键带 `wb/g:` 分段，段不带 calls）。
    const sm = makeSM();
    injectSession(sm, 's1', 'omp', stubAdapter({ value: null }));
    const t0 = Date.now() - 60_000;
    // 台账是私有字段：测试经窄化视图访问（与文件内既有 helper 同法，先落命名常量）。
    const internals = sm as unknown as {
      usageCheckpointLedger: {
        append(s: string, e: 'omp', r: unknown[], o?: { merge?: boolean }): Promise<void>;
        flush(): Promise<void>;
      };
    };
    const cp = internals.usageCheckpointLedger;
    await cp.append(
      's1',
      'omp',
      [
        {
          ts: t0,
          turnId: 5,
          calls: 25,
          input: 10_305_199,
          output: 90_000,
          cached: 9_000_000,
          contextUsed: 100,
          model: 'wb/g:deepseek-flash[1M]',
          questions: 0,
          byModel: [{ model: 'wb/g:deepseek-flash[1M]', inputTokens: 10_305_199, outputTokens: 90_000, cachedInputTokens: 9_000_000 }],
        },
      ],
      { merge: true },
    );
    await cp.flush();
    const stats = statsOf(sm);
    // 一行一模型：段（0 次调用）+ 残差（25 次调用）同桶 → 次数与 token 合在
    // 「wb/g:deepseek-flash」名下（`[1M]` 照旧剥，供应商分段照旧保留）。
    expect(stats.byModel).toHaveLength(1);
    expect(stats.byModel[0]).toMatchObject({ model: 'wb/g:deepseek-flash', requests: 25, inputTokens: 10_305_199, outputTokens: 90_000 });
    expect(stats.byModel.reduce((a, m) => a + m.requests, 0)).toBe(25);
    // 会话费用面板走同一 `rowSegments`，同口径一行。
    expect(sm.sessionUsageCost('s1')!.byModel.map((m) => m.model)).toEqual(['wb/g:deepseek-flash']);
  });
});

describe('fork/换引擎继承行不计入统计（用户裁决 2026-09-24）', () => {
  /** 造一个 fork 场景：父会话的 3 个回合被原样复制进子会话消息文件，
   *  子会话另有 1 个自有回合（新进程计数，值独立）。 */
  function setupFork(sm: SessionManager): void {
    const msgDir = join(state.dir, 'messages');
    mkdirSync(msgDir, { recursive: true });
    // 用「当前时刻附近」的时间戳：usageStats 带 [now−1h, now+1h] 窗口，
    // 且会话 mtime 时间短路也会把过老的会话整个跳过。
    const now = Date.now();
    const parentCreated = now - 600_000;
    const childCreated = now - 300_000; // 父跑完 5 分钟后 fork
    // 模型名必须是**字面量且命中费率表**的：`ownUsageCost` 的 byModel 只保留
    // costUsd > 0 的桶，而未命中费率的段 costUsd = 0 → 整桶被滤掉、sumIn 恒 0。
    // 刻意不写 claude 别名（sonnet/opus/…）：`normalizeModelName` 会把别名解析成
    // 本机 `~/.claude/settings.json` 里配置的实际模型（网关映射），费率表里多半
    // 没有那一项 —— 用例就会随开发机的映射漂移而红（实测如此）。
    const model = 'claude-sonnet-4.5';
    const inherited = [
      { kind: 'user', id: 'pq1', turnId: 1, text: 'a', createdAt: parentCreated + 1_000 },
      { kind: 'turn_end', id: 'pt1', turnId: 1, stopReason: 'end_turn', createdAt: parentCreated + 60_000, usage: { inputTokens: 5_000_000, outputTokens: 50_000, apiCalls: 70 }, engine: 'claude', modelId: model },
      { kind: 'turn_end', id: 'pt2', turnId: 2, stopReason: 'end_turn', createdAt: parentCreated + 120_000, usage: { inputTokens: 6_000_000, outputTokens: 60_000, apiCalls: 40 }, engine: 'claude', modelId: model },
    ];
    writeFileSync(join(msgDir, 'parent.json'), JSON.stringify(inherited), 'utf8');
    writeFileSync(
      join(msgDir, 'child.json'),
      JSON.stringify([
        ...inherited, // fork 原样复制的历史（连 id 一起）
        { kind: 'user', id: 'cq1', turnId: 3, text: 'b', createdAt: childCreated + 1_000 },
        { kind: 'turn_end', id: 'ct1', turnId: 3, stopReason: 'end_turn', createdAt: childCreated + 30_000, usage: { inputTokens: 300_388, outputTokens: 9_505, apiCalls: 1 }, engine: 'claude', modelId: model },
      ]),
      'utf8',
    );
    // meta.createdAt 是判据来源：父=parentCreated，子=childCreated。
    injectSession(sm, 'parent', 'claude');
    injectSession(sm, 'child', 'claude');
    const sessions = (sm as unknown as { sessions: Map<string, { meta: SessionMeta }> }).sessions;
    sessions.get('parent')!.meta.createdAt = parentCreated;
    sessions.get('child')!.meta.createdAt = childCreated;
  }

  it('★ 全局统计：同一批 API 调用只计一次（子会话的继承行被剔除）', () => {
    const sm = makeSM();
    setupFork(sm);
    const stats = statsOf(sm);
    // 父 5M+6M + 子自有 0.3M = 11.3M（若继承行被计两次会是 17.3M）
    expect(stats.totals.inputTokens).toBe(5_000_000 + 6_000_000 + 300_388);
    expect(stats.totals.requests).toBe(70 + 40 + 1);
    // 按模型表同口径（防「总量对了、分账虚高」）
    const byModelTotal = stats.byModel.reduce((a, r) => a + r.inputTokens, 0);
    expect(byModelTotal).toBe(stats.totals.inputTokens);
  });

  it('★ 子会话自身面板同口径：只显示自己的消耗，不含继承历史', () => {
    const sm = makeSM();
    setupFork(sm);
    // 消息行经 byModel 投影（ledger 字段只含台账兜底行，此处无台账）。
    const sumIn = (c: { byModel: Array<{ input: number }> }): number => c.byModel.reduce((a, m) => a + m.input, 0);
    const cost = sm.sessionUsageCost('child');
    expect(sumIn(cost)).toBe(300_388); // 只算子会话自己的回合
    expect(cost.ledger).toEqual({ calls: 0, input: 0, output: 0, cached: 0, genMs: 0, toolCalls: 0, rateMs: 0, rateOutput: 0 });
    // 父会话不受影响：仍是它自己的两个回合
    const parent = sm.sessionUsageCost('parent');
    expect(sumIn(parent)).toBe(11_000_000);
  });

  it('缺省 createdAt（老数据）退回旧口径：不剔除任何行', () => {
    const sm = makeSM();
    const msgDir = join(state.dir, 'messages');
    mkdirSync(msgDir, { recursive: true });
    const ts = Date.now();
    writeFileSync(
      join(msgDir, 'old.json'),
      JSON.stringify([
        { kind: 'turn_end', id: 'o1', turnId: 1, stopReason: 'end_turn', createdAt: ts, usage: { inputTokens: 1_234, outputTokens: 5 }, engine: 'claude', modelId: 'sonnet' },
      ]),
      'utf8',
    );
    injectSession(sm, 'old', 'claude');
    (sm as unknown as { sessions: Map<string, { meta: SessionMeta }> }).sessions.get('old')!.meta.createdAt = undefined as unknown as number;
    expect(statsOf(sm).totals.inputTokens).toBe(1_234);
  });
});

describe('★ 删除路径的继承行过滤（审核发现：静默失效）', () => {
  it('★ 删除沉淀不带入继承行（会话已从 sessions 摘除，判据须走显式传参）', async () => {
    // 缺陷形态：delete() 先 `this.sessions.delete(sessionId)`，随后 usageRows 回读
    // `sessions.get(...)?.meta.createdAt` 恒 undefined → isInheritedTurnEnd 对每行
    // 都 false → fork 子的继承行沉淀进全局台账，而 usageStats 按
    // `${sessionId}:turn:${turnId}` 去重，识别不出同一批调用已在原会话计过。
    // 实测真实 userData：46 条目 / 770 行 / 5.37e9 token 与存活会话逐指纹重复。
    const sm = makeSM();
    const holder: { value: InFlightUsageSnapshot | null } = { value: null };
    const createdAt = Date.now();
    injectSession(sm, 'fork1', 'codex', stubAdapter(holder), { createdAt });
    const legacyRow = (turnId: number, input: number, ts: number) => ({
      kind: 'turn_end' as const,
      id: `m${turnId}`,
      turnId,
      stopReason: 'end_turn',
      engine: 'codex' as const,
      usage: { inputTokens: input, outputTokens: 10, apiCalls: 1 },
      createdAt: ts,
    });
    (sm as unknown as { messageStore: { replaceAll: (id: string, m: unknown[]) => void } }).messageStore.replaceAll('fork1', [
      legacyRow(1, 500_000, createdAt - 60_000), // 继承行（早于本会话创建）
      legacyRow(2, 700_000, createdAt + 60_000), // 自有行
    ]);
    const rows = (
      sm as unknown as {
        usageRows: (id: string, model?: string, engine?: string, createdAt?: number) => Array<{ turnId: number; input: number }>;
      }
    ).usageRows('fork1', 'deepseek-chat', 'codex', createdAt);
    expect(rows.map((r) => r.turnId)).toEqual([2]); // 继承行被剔除
  });

  it('会话存活时缺省走 meta 回读（判据同样生效）', () => {
    const sm = makeSM();
    const holder: { value: InFlightUsageSnapshot | null } = { value: null };
    const createdAt = Date.now();
    injectSession(sm, 'fork2', 'codex', stubAdapter(holder), { createdAt });
    (sm as unknown as { messageStore: { replaceAll: (id: string, m: unknown[]) => void } }).messageStore.replaceAll('fork2', [
      { kind: 'turn_end', id: 'm1', turnId: 1, stopReason: 'end_turn', engine: 'codex', usage: { inputTokens: 500_000, outputTokens: 10, apiCalls: 1 }, createdAt: createdAt - 60_000 },
      { kind: 'turn_end', id: 'm2', turnId: 2, stopReason: 'end_turn', engine: 'codex', usage: { inputTokens: 700_000, outputTokens: 10, apiCalls: 1 }, createdAt: createdAt + 60_000 },
    ]);
    const rows = (
      sm as unknown as { usageRows: (id: string, model?: string, engine?: string) => Array<{ turnId: number }> }
    ).usageRows('fork2', 'deepseek-chat', 'codex');
    expect(rows.map((r) => r.turnId)).toEqual([2]);
  });

  it('★ 真实 delete() 沉淀不带继承行（判据走显式传参，非回读 sessions）', async () => {
    // 端到端：走真实 delete() → usageLedger 沉淀。修复前该路径回读 sessions
    // （已摘除）→ createdAt 恒 undefined → 继承行原样沉淀进全局台账。
    const sm = makeSM();
    const holder: { value: InFlightUsageSnapshot | null } = { value: null };
    const createdAt = Date.now();
    injectSession(sm, 'fork4', 'codex', stubAdapter(holder), { createdAt });
    (sm as unknown as { messageStore: { replaceAll: (id: string, m: unknown[]) => void } }).messageStore.replaceAll('fork4', [
      { kind: 'turn_end', id: 'm1', turnId: 1, stopReason: 'end_turn', engine: 'codex', usage: { inputTokens: 500_000, outputTokens: 10, apiCalls: 1 }, createdAt: createdAt - 60_000 },
      { kind: 'turn_end', id: 'm2', turnId: 2, stopReason: 'end_turn', engine: 'codex', usage: { inputTokens: 700_000, outputTokens: 10, apiCalls: 1 }, createdAt: createdAt + 60_000 },
    ]);
    await sm.delete('fork4');
    const led = (sm as unknown as { usageLedger: { entries(): Array<{ sessionId: string; rows: Array<{ turnId: number }> }> } }).usageLedger;
    const rows = led.entries().find((e) => e.sessionId === 'fork4')?.rows ?? [];
    expect(rows.map((r) => r.turnId)).toEqual([2]); // 只沉淀自有回合
  });

  it('会话已从 sessions 摘除且未显式传参 → 判据失效（删除路径必须显式传，否则静默不剔除）', () => {
    const sm = makeSM();
    const holder: { value: InFlightUsageSnapshot | null } = { value: null };
    const createdAt = Date.now();
    injectSession(sm, 'fork3', 'codex', stubAdapter(holder), { createdAt });
    (sm as unknown as { messageStore: { replaceAll: (id: string, m: unknown[]) => void } }).messageStore.replaceAll('fork3', [
      { kind: 'turn_end', id: 'm1', turnId: 1, stopReason: 'end_turn', engine: 'codex', usage: { inputTokens: 500_000, outputTokens: 10, apiCalls: 1 }, createdAt: createdAt - 60_000 },
    ]);
    // 复刻 delete() 的时序：先从 sessions 摘除
    (sm as unknown as { sessions: Map<string, unknown> }).sessions.delete('fork3');
    const rows = (
      sm as unknown as { usageRows: (id: string, model?: string, engine?: string) => Array<{ turnId: number }> }
    ).usageRows('fork3', 'deepseek-chat', 'codex');
    // 继承行**未**被剔除 —— 这正是删除路径必须显式传 createdAt 的原因
    expect(rows.map((r) => r.turnId)).toEqual([1]);
  });

  // ─────────────── 存量幻影检查点行排除（见 `usage/phantomCheckpointRows`）───────────────
  // 缺口实证（2026-09-26 用户实报）：omp 后台自发回合曾把**上一回合的账**重复落成
  // 多行副本（turnId 每次递增故 merge 键永不复用）。实测单会话 66 行 / 22.2 亿 token
  // 虚增，占当日全局统计 59%。写路径已修（`ensureBackgroundTurn` 开账），这里钉住
  // **存量行**的读侧排除。

  /** 造一个「消息文件里有真实 turn_end」的会话（幻影判据的权威来源）。 */
  function writeTurnEnd(sm: SessionManager, id: string, rows: Array<{ turnId: number; ts: number; input: number; output: number; cached: number; calls: number; contextUsed?: number }>): void {
    const msgDir = join(state.dir, 'messages');
    mkdirSync(msgDir, { recursive: true });
    const msgs: unknown[] = [];
    for (const r of rows) {
      msgs.push({ kind: 'user', id: `q${r.turnId}`, turnId: r.turnId, text: 'hi', createdAt: r.ts - 1_000 });
      msgs.push({
        kind: 'turn_end',
        id: `t${r.turnId}`,
        turnId: r.turnId,
        stopReason: 'end_turn',
        createdAt: r.ts,
        modelId: 'deepseek-chat',
        usage: {
          inputTokens: r.input,
          outputTokens: r.output,
          cachedInputTokens: r.cached,
          apiCalls: r.calls,
          ...(r.contextUsed !== undefined ? { contextUsed: r.contextUsed } : {}),
        },
      });
    }
    writeFileSync(join(msgDir, `${id}.json`), JSON.stringify(msgs), 'utf8');
    (sm as unknown as { messageStore: { replaceAll: (id: string, m: unknown[]) => void } }).messageStore.replaceAll(id, msgs);
  }

  function cpAppend(sm: SessionManager, id: string, rows: unknown[]): Promise<void> {
    const cp = (sm as unknown as {
      usageCheckpointLedger: { append(s: string, e: 'omp', r: unknown[], o?: { merge?: boolean }): Promise<void>; flush(): Promise<void> };
    }).usageCheckpointLedger;
    return cp.append(id, 'omp', rows, { merge: true }).then(() => cp.flush());
  }

  it('幻影检查点行被排除：值等于更早真实回合的副本只计一次', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp', stubAdapter({ value: null }));
    const t0 = Date.now() - 600_000;
    // 真实回合 t27（权威来源）：input 33,660,844 / output 43,218 / calls 60 / ctx 587,739
    const real = { turnId: 27, ts: t0, input: 33_660_844, output: 43_218, cached: 31_667_584, calls: 60, contextUsed: 587_739 };
    writeTurnEnd(sm, 's1', [real]);
    // 幻影 t29/t30：与 t27 **五元组逐字段全等**，自身 turnId 无真实 turn_end
    await cpAppend(sm, 's1', [
      { ts: t0 + 1_000, turnId: 29, calls: 60, input: 33_660_844, output: 43_218, cached: 31_667_584, contextUsed: 587_739, model: 'deepseek-chat', questions: 0 },
      { ts: t0 + 2_000, turnId: 30, calls: 60, input: 33_660_844, output: 43_218, cached: 31_667_584, contextUsed: 587_739, model: 'deepseek-chat', questions: 0 },
    ]);
    const stats = statsOf(sm);
    // 只计 t27 一份（cached > input 归一后 = 33,660,844；t27 的 cached 31,667,584 未超 input）
    expect(stats.totals.inputTokens).toBe(33_660_844);
    expect(stats.totals.outputTokens).toBe(43_218);
    expect(stats.totals.requests).toBe(60);
    // 行仍在台账文件里（只排除不改写 —— 直读文件的审计探针仍应看到它们）
    expect(checkpointRows(sm, 's1')).toHaveLength(2);
  });

  it('合法 lossy 行不误杀：值无源的孤儿终账照常计入', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp', stubAdapter({ value: null }));
    const t0 = Date.now() - 600_000;
    writeTurnEnd(sm, 's1', [{ turnId: 3, ts: t0, input: 8_759_962, output: 90_000, cached: 0, calls: 40, contextUsed: 123_456 }]);
    // lossy 终账（t1）：渲染层不出统计行 → 消息文件里没有 t1，且值与 t3 不同源
    await cpAppend(sm, 's1', [
      { ts: t0 - 5_000, turnId: 1, calls: 23, input: 1_134_528, output: 23_510, cached: 0, contextUsed: 200_000, model: 'deepseek-chat', questions: 0 },
    ]);
    const stats = statsOf(sm);
    expect(stats.totals.inputTokens).toBe(8_759_962 + 1_134_528);
    expect(stats.totals.requests).toBe(40 + 23);
  });

  it('源回合已被 undo（真实行只在回退台账）→ 幻影仍被排除', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp', stubAdapter({ value: null }));
    const t0 = Date.now() - 600_000;
    // 消息文件里**没有** t27（已被 undo 截断）；真实值只存在于回退台账。
    writeTurnEnd(sm, 's1', [{ turnId: 5, ts: t0, input: 1_000, output: 100, cached: 0, calls: 1 }]);
    const rb = (sm as unknown as {
      usageRollbackLedger: { append(s: string, e: 'omp', r: unknown[], o?: { merge?: boolean }): Promise<void>; flush(): Promise<void> };
    }).usageRollbackLedger;
    await rb.append(
      's1',
      'omp',
      [{ ts: t0 + 500, turnId: 27, calls: 60, input: 33_660_844, output: 43_218, cached: 31_667_584, contextUsed: 587_739, model: 'deepseek-chat', questions: 0 }],
      { merge: true },
    );
    await rb.flush();
    // 幻影 t29 = 回退台账里 t27 的副本 → 必须被排除（权威来源含回退台账）
    await cpAppend(sm, 's1', [
      { ts: t0 + 1_000, turnId: 29, calls: 60, input: 33_660_844, output: 43_218, cached: 31_667_584, contextUsed: 587_739, model: 'deepseek-chat', questions: 0 },
    ]);
    const stats = statsOf(sm);
    // t5（消息行 1,000）+ t27（回退台账 33,660,844）；t29 幻影被排除
    expect(stats.totals.inputTokens).toBe(1_000 + 33_660_844);
    expect(stats.totals.requests).toBe(1 + 60);
  });

  it('幻影行在 sessionUsageCost（会话费用条）同样被排除 —— 两个消费点同源', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp', stubAdapter({ value: null }));
    const t0 = Date.now() - 600_000;
    // 真实回合 t27：值取自实测幻影样本（五元组与副本全等）
    const real = { turnId: 27, ts: t0, input: 33_660_844, output: 43_218, cached: 31_667_584, calls: 60, contextUsed: 587_739 };
    writeTurnEnd(sm, 's1', [real]);
    await cpAppend(sm, 's1', [
      { ts: t0 + 1_000, turnId: 29, calls: 60, input: 33_660_844, output: 43_218, cached: 31_667_584, contextUsed: 587_739, model: 'deepseek-chat', questions: 0 },
    ]);
    const cost = sm.sessionUsageCost('s1');
    // `byModel` = 消息行 + 台账行归并后的按模型明细（渲染层直接展示的就是它）：
    // 只应含 t27 一份 33,660,844；幻影 t29 若漏排会在此翻倍成 67,321,688。
    expect(cost.byModel).toHaveLength(1);
    expect(cost.byModel[0]?.model).toBe('deepseek-chat');
    expect(cost.byModel[0]?.input).toBe(33_660_844);
    expect(cost.byModel[0]?.output).toBe(43_218);
    expect(cost.byModel[0]?.cached).toBe(31_667_584);
    // `ledger` = **台账行**合计（不含消息文件行）：t27 在消息文件里故为 0 ——
    // 关键是**不是** 33,660,844（幻影 t29 若漏排会在此现身）。
    expect(cost.ledger.input).toBe(0);
    expect(cost.ledger.calls).toBe(0);
  });

  it('回退台账自身的行绝不排除：它是已截断回合的唯一存证', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp', stubAdapter({ value: null }));
    const t0 = Date.now() - 600_000;
    writeTurnEnd(sm, 's1', [{ turnId: 9, ts: t0, input: 500, output: 50, cached: 0, calls: 1 }]);
    const rb = (sm as unknown as {
      usageRollbackLedger: { append(s: string, e: 'omp', r: unknown[], o?: { merge?: boolean }): Promise<void>; flush(): Promise<void> };
    }).usageRollbackLedger;
    // 两条回退行五元组全等（模拟连续两个真实回合恰好同值）：都须保留
    await rb.append(
      's1',
      'omp',
      [
        { ts: t0 + 100, turnId: 2, calls: 7, input: 3_000, output: 300, cached: 0, contextUsed: 11, model: 'deepseek-chat', questions: 0 },
        { ts: t0 + 200, turnId: 4, calls: 7, input: 3_000, output: 300, cached: 0, contextUsed: 11, model: 'deepseek-chat', questions: 0 },
      ],
      { merge: true },
    );
    await rb.flush();
    const stats = statsOf(sm);
    expect(stats.totals.inputTokens).toBe(500 + 3_000 + 3_000);
    expect(stats.totals.requests).toBe(1 + 7 + 7);
  });

  // ───────── 数据目录必须在**构造期**捕获（跨用例 FS 串味的根治）─────────
  // 回归锚点（2026-09-28 实证）：`persistMetas()` 是 200ms 防抖、用量行缓存是 2s
  // 防抖，回调里若现取 `app.getPath('userData')`，拿到的是**回调执行那一刻**的
  // 目录。生产里 `resolveUserDataDir()` 只在 app ready 前 setPath 一次，二者恒等；
  // 但测试用可变的模块级 `state.dir` 切目录，于是上一个管理器的迟到定时器会把
  // **它的**会话表写进**下一个用例**的目录 —— 实测症状：B 用例的 sessions.json 里
  // 只有 A 的会话 → `find(id)` 拿 undefined（`SessionManager.nativeInject.test.ts`
  // 的「标记持久化」用例即此形态，且只在全量/并发下偶发）；rename 落在 afterEach
  // 删目录之后还会报 ENOENT 噪音。根治 = 实例只写自己的目录（构造期取一次）。

  it('★ 数据目录构造期捕获：换目录后旧实例的迟到防抖写不落到新目录', async () => {
    // 第一个管理器：触发 200ms 防抖后**不 dispose、不 await**（复刻跨用例遗留）。
    const smA = makeSM();
    injectSession(smA, 'session-from-A', 'dsh');
    (smA as unknown as { persistMetas: () => void }).persistMetas();

    // 切到「下一个用例」的目录（复刻 beforeEach 换 state.dir）。
    state.dir = mkdtempSync(join(tmpdir(), 'sm-checkpoint-'));
    dirs.push(state.dir);
    const smB = makeSM();
    injectSession(smB, 'session-from-B', 'dsh');
    await (smB as unknown as { persistMetasNow: () => Promise<void> }).persistMetasNow();

    // 等过 A 的防抖窗口：若目录是写盘时现取的，A 的定时器会在此把它的会话表
    // 覆盖进 B 的 sessions.json。
    await new Promise((r) => setTimeout(r, 400));

    const onDisk = JSON.parse(readFileSync(join(state.dir, 'sessions.json'), 'utf8')) as SessionMeta[];
    const ids = onDisk.map((m) => m.id);
    expect(ids).toContain('session-from-B');
    expect(ids, 'A 的会话不该出现在 B 的目录里').not.toContain('session-from-A');
  });
});

/**
 * 「未入账后台用量」冲账（opencode v2 后台子代理的账）。
 *
 * 真机实测：父回合 `session.execution.succeeded` 之后 20+ 秒，后台子代理才产出
 * `session.step.ended`（单次十万级 token）。适配器改为**携带**后由这里冲账 ——
 * 本组锁住三件事：① 落成**无 turnId** 台账行（不与真实回合互踩）；
 * ② 计入 `usageStats` 与 `sessionUsageCost`（两个消费点同源）；
 * ③ 多次冲账不互相覆盖（ts 单调），且接线在 background.status 归零 / close 两处。
 */
describe('SessionManager 未入账后台用量冲账', () => {
  /** 携带池 stub：`takeBackgroundUsage` 取一次即空（与真适配器同语义）。 */
  function carryAdapter(usage: UsageInfo | undefined): { adapter: EngineAdapter; takes: () => number } {
    let pending = usage;
    let takes = 0;
    return {
      adapter: {
        takeBackgroundUsage: () => {
          takes++;
          const u = pending;
          pending = undefined;
          return u;
        },
        dispose: async () => {},
      } as unknown as EngineAdapter,
      takes: () => takes,
    };
  }

  const flush = (sm: SessionManager, sessionId: string, adapter?: EngineAdapter): void =>
    (sm as unknown as { flushBackgroundUsage: (s: string, a?: EngineAdapter) => void }).flushBackgroundUsage(sessionId, adapter);

  const childUsage: UsageInfo = {
    inputTokens: 204_951,
    outputTokens: 28,
    cachedInputTokens: 1000,
    apiCalls: 2,
    byModel: [
      { model: 'opencode/longcat-2.5-preview-free', inputTokens: 204_951, cachedInputTokens: 1000, outputTokens: 28, calls: 2 },
    ],
  };

  it('★ 冲账落成**无 turnId** 台账行，并计入 usageStats 与会话费用条（同源）', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'opencode', carryAdapter(childUsage).adapter);
    flush(sm, 's1');
    await flushLedger(sm);
    const rows = checkpointRows(sm, 's1');
    expect(rows).toHaveLength(1);
    // 刻意不带 turnId：借号会与真实回合撞 `turn:<id>` merge 键（后写覆盖先写）。
    expect(rows[0]!.turnId).toBeUndefined();
    expect(rows[0]!.input).toBe(204_951);
    expect(rows[0]!.cached).toBe(1000);
    expect(rows[0]!.output).toBe(28);
    expect(rows[0]!.calls).toBe(2);
    expect(rows[0]!.model).toBe('opencode/longcat-2.5-preview-free');
    // 消费点①：全局统计聚合。
    expect(statsOf(sm).totals.inputTokens).toBe(204_951);
    // 消费点②：会话费用条（台账行并入 ledger 合计）。
    expect(sm.sessionUsageCost('s1')!.ledger).toEqual({ calls: 2, input: 204_951, output: 28, cached: 1000, genMs: 0, toolCalls: 0, rateMs: 0, rateOutput: 0 });
  });

  it('★ 幂等与不覆盖：取出即空（第二次不建行）；两次真冲账各成一行（ts 单调）', async () => {
    const sm = makeSM();
    let pending: UsageInfo | undefined = childUsage;
    const adapter = {
      takeBackgroundUsage: () => {
        const u = pending;
        pending = undefined;
        return u;
      },
      dispose: async () => {},
    } as unknown as EngineAdapter;
    injectSession(sm, 's1', 'opencode', adapter);
    flush(sm, 's1');
    flush(sm, 's1'); // 池已空 → 不建空行
    await flushLedger(sm);
    expect(checkpointRows(sm, 's1')).toHaveLength(1);
    // 第二笔真用量（同一会话再次后台派发）→ 必须**另起一行**，绝不因
    // `legacy:` 内容键相同而互相覆盖（ts 单调递增保证）。
    pending = { inputTokens: 7, outputTokens: 1, apiCalls: 1 };
    flush(sm, 's1');
    await flushLedger(sm);
    const rows = checkpointRows(sm, 's1');
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.input).sort((a, b) => Number(a) - Number(b))).toEqual([7, 204_951]);
    expect(new Set(rows.map((r) => r.ts)).size).toBe(2);
  });

  it('★ 零量不建行（不产生 0 token 的噪声行）', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'opencode', carryAdapter({ inputTokens: 0, outputTokens: 0 }).adapter);
    flush(sm, 's1');
    await flushLedger(sm);
    expect(checkpointRows(sm, 's1')).toHaveLength(0);
  });

  it('★ calls-only 行照样落账（claude workflow 成员调用数估算：零 token ≠ 无数据）', async () => {
    // 反例锚点：workflow 成员 token 已由引擎进程级累计帧收账，携带池只补 calls ——
    // 若守卫把「零 token」当「无数据」拦截，数百成员的调用次数在面板里整笔消失。
    const callsOnly: UsageInfo = {
      inputTokens: 0,
      outputTokens: 0,
      apiCalls: 4,
      apiCallsEstimated: true,
      byModel: [{ model: 'kimi/k3', inputTokens: 0, outputTokens: 0, calls: 4 }],
    };
    const sm = makeSM();
    injectSession(sm, 's1', 'claude', carryAdapter(callsOnly).adapter);
    flush(sm, 's1');
    await flushLedger(sm);
    const rows = checkpointRows(sm, 's1');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.calls).toBe(4);
    expect(rows[0]!.model).toBe('kimi/k3');
    expect(rows[0]!.input).toBe(0);
    // 消费点：会话费用条的 calls 合计同步入账。
    expect(sm.sessionUsageCost('s1')!.ledger.calls).toBe(4);
  });

  it('★ 适配器没有该通道（其它引擎）→ 空转，不影响既有路径', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'dsh', { snapshotInFlightUsage: () => null, dispose: async () => {} } as unknown as EngineAdapter);
    expect(() => flush(sm, 's1')).not.toThrow();
    await flushLedger(sm);
    expect(checkpointRows(sm, 's1')).toHaveLength(0);
  });

  it('★ 接线：background.status 归零才冲账（未归零不冲）；turn.ended 兜底再冲一次', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'opencode', carryAdapter(childUsage).adapter);
    const spy = vi.spyOn(sm as unknown as { flushBackgroundUsage: () => void }, 'flushBackgroundUsage');
    const emit = (e: EngineEvent): void => (sm as unknown as { onEngineEvent: (s: string, e: EngineEvent) => void }).onEngineEvent('s1', e);
    // 子代理仍在跑（alive=1）→ 不冲（账还没到）。
    emit({ type: 'background.status', change: 'started', alive: 1, pending: 0 });
    expect(spy).not.toHaveBeenCalled();
    // 归零 = 引擎侧后台工作收口 → 冲。
    emit({ type: 'background.status', change: 'terminated', alive: 0, pending: 0 });
    expect(spy).toHaveBeenCalledTimes(1);
    // 回合收尾是第二道口（兜住账本未归零但引擎已不再产出的残量）。
    track(sm, 's1', { type: 'turn.ended', turnId: 3, stopReason: 'background', usage: { inputTokens: 5, outputTokens: 1 } });
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('★ 接线：close() 在 dispose 之前冲账（此后永无回合，最后一道口）', async () => {
    const sm = makeSM();
    const { adapter } = carryAdapter(childUsage);
    injectSession(sm, 's1', 'opencode', adapter);
    const spy = vi.spyOn(sm as unknown as { flushBackgroundUsage: () => void }, 'flushBackgroundUsage');
    await sm.close('s1');
    expect(spy).toHaveBeenCalledWith('s1');
    await flushLedger(sm);
    // 冲账确实落了行（close 之后台账仍在 —— 它是删除/回退也不丢账的通道）。
    expect(checkpointRows(sm, 's1')).toHaveLength(1);
  });

  it('★ 显式传入 adapter 时，即使 s.adapter 已被摘掉也照常冲账（rehome/挂起/引擎退出三条路的共同前提）', async () => {
    // 回归锚点（审核发现 P0）：热重启/挂起/engine-exited 都在调用前把 `s.adapter`
    // 置空，若冲账只读 `s.adapter` 就恒空转，紧接着 dispose 把携带池一起带走 ——
    // 整笔真实消耗永久消失。故这里钉死「override 必须生效」。
    const sm = makeSM();
    const { adapter } = carryAdapter(childUsage);
    injectSession(sm, 's1', 'opencode'); // 注意：s.adapter 缺席
    flush(sm, 's1', adapter);
    await flushLedger(sm);
    const rows = checkpointRows(sm, 's1');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.input).toBe(204_951);
  });

  it('★ 接线：engine-exited（引擎进程已死）也先冲账再摘 adapter', async () => {
    const sm = makeSM();
    const { adapter, takes } = carryAdapter(childUsage);
    injectSession(sm, 's1', 'opencode', adapter);
    (sm as unknown as { onEngineEvent: (s: string, e: EngineEvent) => void }).onEngineEvent('s1', {
      type: 'session.status',
      status: 'idle',
      detail: 'engine-exited',
    });
    expect(takes()).toBe(1);
    await flushLedger(sm);
    expect(checkpointRows(sm, 's1')).toHaveLength(1);
  });

  it('★ 周期 sweep 也携带池兜底（闪退窗口 ≤ 一个检查点间隔），且无在途回合时照跑', async () => {
    const sm = makeSM();
    const { adapter } = carryAdapter(childUsage);
    injectSession(sm, 's1', 'opencode', adapter);
    // 无在途回合（inFlightTurn 空）—— 旧版 sweep 会在第一行就 return，池永远等不到兜底。
    (sm as unknown as { sweepUsageCheckpoints: () => void }).sweepUsageCheckpoints();
    await flushLedger(sm);
    expect(checkpointRows(sm, 's1')).toHaveLength(1);
  });

  it('★ 幻影守卫不误杀无 turnId 冲账行（即便五元组与某条权威行全等）', async () => {
    // 冲账行刻意不带 turnId，其身份靠 `legacy:${ts}|…` 内容键 + 唯一 ts。而幻影守卫
    // （`usage/phantomCheckpointRows`）的第一条判据就是 `turnId === undefined → false`
    // （短路，先于判据 2/3），故这类行**结构上不可能**被判成「上一回合的重复副本」。
    // 本用例把它钉死：权威来源存在时守卫确实跑了，而冲账行仍在两个消费点里计钱。
    const sm = makeSM();
    const amount = { inputTokens: 300, outputTokens: 100, cachedInputTokens: 50, apiCalls: 4 };
    injectSession(sm, 's1', 'opencode', carryAdapter(amount).adapter);
    // 权威行（消息文件 turn_end）：**五元组与冲账行完全相同** —— 最容易被误判成副本的形态。
    const msgDir = join(state.dir, 'messages');
    mkdirSync(msgDir, { recursive: true });
    const ts = Date.now() - 1_000;
    writeFileSync(
      join(msgDir, 's1.json'),
      JSON.stringify([
        { kind: 'user', id: 'q1', turnId: 11, text: 'hi', createdAt: ts - 1_000 },
        {
          kind: 'turn_end',
          id: 't1',
          turnId: 11,
          stopReason: 'end_turn',
          createdAt: ts,
          usage: { inputTokens: 300, outputTokens: 100, cachedInputTokens: 50, apiCalls: 4 },
          modelId: 'deepseek-chat',
        },
      ]),
      'utf8',
    );
    flush(sm, 's1');
    await flushLedger(sm);
    expect(checkpointRows(sm, 's1')).toHaveLength(1);
    // 消费点①：会话费用条 —— 台账行照常并入（没被当幻影剔掉）。
    expect(sm.sessionUsageCost('s1')!.ledger).toEqual({ calls: 4, input: 300, output: 100, cached: 50, genMs: 0, toolCalls: 0, rateMs: 0, rateOutput: 0 });
    // 消费点②：全局统计聚合 —— 权威行 + 冲账行**各自计一次**（它们是两笔真实消耗：
    // 一个来自父会话的回合，一个来自后台子代理；五元组相同纯属本用例刻意构造）。
    expect(statsOf(sm).totals.inputTokens).toBe(600);
  });

  it('★ 接线：挂起（idle 回收 / 子代理配置换届）也先冲账再 dispose', async () => {
    // 池非空恰出现在「看起来空闲」的状态（回合已收尾、账本已归零、status=idle），
    // 而 canSuspendAdapter 只看 bgAlive/bgPending —— 故挂起路径必须自己冲账。
    const sm = makeSM();
    const { adapter } = carryAdapter(childUsage);
    injectSession(sm, 's1', 'opencode', adapter);
    const s = (sm as unknown as { sessions: Map<string, unknown> }).sessions.get('s1');
    (sm as unknown as { suspendAdapter: (s: unknown, reason: string) => void }).suspendAdapter(s, 'probe');
    await flushLedger(sm);
    expect(checkpointRows(sm, 's1')).toHaveLength(1);
  });
});

describe('genMs（派生流生成时长）入账链（契约 412 扩面，2026-10-16）', () => {
  it('lossy 终账：outputDurationMs 独立落台账，rate 不认 genMs', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp', stubAdapter({ value: null }));
    track(sm, 's1', { type: 'turn.started', turnId: 5 });
    track(sm, 's1', {
      type: 'turn.ended',
      turnId: 5,
      stopReason: 'error',
      outputDurationMs: 4_500,
      usage: { inputTokens: 100, outputTokens: 50, apiCalls: 2, durationMs: 45_000 },
    });
    await flushLedger(sm);
    expect(checkpointRows(sm, 's1')[0]).toMatchObject({ genMs: 45_000, outputDurationMs: 4_500 });
    expect(sm.sessionUsageCost('s1').ledger).toMatchObject({ genMs: 45_000, rateMs: 4_500, rateOutput: 50 });
  });

  it('快照只有生成/墙钟时长时保留 genMs，但速率样本显式为 0', async () => {
    const sm = makeSM();
    const holder = {
      value: { inputTokens: 70, outputTokens: 80, cachedInputTokens: 0, apiCalls: 2, durationMs: 8_000 } as InFlightUsageSnapshot,
    };
    injectSession(sm, 's1', 'omp', stubAdapter(holder));
    track(sm, 's1', { type: 'turn.started', turnId: 6 });
    track(sm, 's1', { type: 'turn.ended', turnId: 6, stopReason: 'error' });
    await flushLedger(sm);
    expect(checkpointRows(sm, 's1')[0]!.genMs).toBe(8_000);
    expect(sm.sessionUsageCost('s1').ledger).toMatchObject({ genMs: 8_000, rateMs: 0, rateOutput: 0 });
  });

  it('后台冲账：携带池 durationMs 只进 LLM 耗时，不拼出纯输出速率', async () => {
    const sm = makeSM();
    let pending: UsageInfo | undefined = { inputTokens: 100, outputTokens: 50, apiCalls: 1, durationMs: 12_000 };
    const adapter = {
      takeBackgroundUsage: () => {
        const u = pending;
        pending = undefined;
        return u;
      },
      dispose: async () => {},
    } as unknown as EngineAdapter;
    injectSession(sm, 's1', 'opencode', adapter);
    (sm as unknown as { flushBackgroundUsage: (s: string) => void }).flushBackgroundUsage('s1');
    await flushLedger(sm);
    const rows = checkpointRows(sm, 's1');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.genMs).toBe(12_000);
    expect(sm.sessionUsageCost('s1').ledger).toMatchObject({ genMs: 12_000, rateMs: 0, rateOutput: 0 });
  });

  it('新台账快照：output-only 行 + duration-only 行也不得按聚合 genMs 回退冒算', async () => {
    const sm = makeSM();
    const pending: UsageInfo[] = [
      { inputTokens: 100, outputTokens: 50, apiCalls: 1 },
      { inputTokens: 0, outputTokens: 0, apiCalls: 0, durationMs: 12_000 },
    ];
    const adapter = {
      takeBackgroundUsage: () => pending.shift(),
      dispose: async () => {},
    } as unknown as EngineAdapter;
    injectSession(sm, 's1', 'dsh', adapter);
    const flush = (sm as unknown as { flushBackgroundUsage: (s: string) => void });
    flush.flushBackgroundUsage('s1');
    flush.flushBackgroundUsage('s1');
    await flushLedger(sm);
    expect(checkpointRows(sm, 's1')).toHaveLength(2);
    const ledger = sm.sessionUsageCost('s1').ledger;
    expect(ledger).toMatchObject({ output: 50, genMs: 12_000, rateMs: 0, rateOutput: 0 });
    const totals = mergeSessionUsageTotals(summarizeMessages([]), { ledger });
    expect(totals.output).toBe(50);
    expect(totals.genMs).toBe(12_000);
    expect(totals.tokensPerSec).toBe(50 / 12);
  });

  it('赛马归并：角色会话 genMs（父级 llmMs + 派生流时长）并入宿主 race.genMs', () => {
    const sm = makeSM();
    injectSession(sm, 'host', 'dsh');
    injectSession(sm, 'racerA', 'codex');
    (sm as unknown as { sessions: Map<string, { meta: SessionMeta }> }).sessions.get('racerA')!.meta.raceId = 'race-1';
    sm.setRaceRoleSessionsResolver((parentId) => (parentId === 'host' ? ['racerA'] : []));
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
        {
          kind: 'turn_end',
          id: 't2',
          turnId: 1,
          stopReason: 'end_turn',
          createdAt: now,
          usage: { inputTokens: 1000, outputTokens: 200 },
          modelId: 'deepseek-chat',
          apiDurationMs: 4_000,
          subagentDurationMs: 7_000,
          outputDurationMs: 0,
        },
      ]),
      'utf8',
    );
    const cost = sm.sessionUsageCost('host');
    expect(cost.race.genMs).toBe(11_000);
    expect(cost.race).toMatchObject({ rateMs: 11_000, rateOutput: 200 });
    // 宿主自身无时长字段：台账段与赛马段之外的存量不受影响（零影响口径）。
    expect(cost.ledger.genMs).toBe(0);
    expect(cost.backfillGenMs).toBeUndefined();
  });

});

describe('SessionManager 引擎正名迁移（omp-rpc → omp）', () => {
  it('载入时改写引擎、保留旧 session id 作为续接锚点，并随防抖持久化落盘；重复载入幂等', async () => {
    const legacy = metaOf('legacy', 'omp-rpc' as EngineId);
    (legacy as unknown as Record<string, unknown>).engineSessionId = 'acp-session-id';
    (legacy as unknown as Record<string, unknown>).planMode = true;
    writeFileSync(join(state.dir, 'sessions.json'), JSON.stringify([legacy]), 'utf8');

    const sm = makeSM();
    const restored = sm.list().find((m) => m.id === 'legacy')!;
    expect(restored.engine).toBe('omp');
    // 旧 id 就是 omp 会话 id（两条壳同一二进制）：保留它，omp 才能经
    // resolveOmpResumeTarget 续接（解不出时也靠 wasResume=true 触发降级补种）。
    // 删掉 = 首启空白 + 历史不重播。
    expect(restored.engineSessionId).toBe('acp-session-id');
    // omp 无 plan 轴：迁移后必须按新引擎重新判定。
    expect(restored.planMode).toBe(false);

    // persistMetas 是 200ms 防抖：等它落盘后从磁盘复核（证明迁移不是只改内存）。
    await new Promise((r) => setTimeout(r, 350));
    // 等异步写链真正收尾，避免 afterEach 删目录时与 rename 竞争（ENOTEMPTY）。
    await (sm as unknown as { metaWriteChain: Promise<void> }).metaWriteChain;
    const onDisk = JSON.parse(readFileSync(join(state.dir, 'sessions.json'), 'utf8')) as SessionMeta[];
    expect(onDisk.find((m) => m.id === 'legacy')?.engine).toBe('omp');
    expect(onDisk.find((m) => m.id === 'legacy')?.engineSessionId).toBe('acp-session-id');

    // 幂等：第二次载入不再命中迁移分支，结果逐字不变。
    const again = makeSM().list().find((m) => m.id === 'legacy')!;
    expect(again.engine).toBe('omp');
    expect(again.engineSessionId).toBe('acp-session-id');
  });

  it('保留的旧 id 无法被 omp 续接时触发降级补种（历史重播，不静默失忆）', async () => {
    // 迁移后首启：resolveOmpResumeTarget 解不出该 id（非 UUIDv7 / 文件不存在）
    // → 适配器新建会话并回报全新 id。此时 wasResume 仍为真，必须把本地历史写进
    // contextSeed；若迁移把 id 删了，这条分支永远不触发 → 引擎白纸、UI 却显示历史。
    const legacy = metaOf('legacy-seed', 'omp-rpc' as EngineId);
    (legacy as unknown as Record<string, unknown>).engineSessionId = 'acp-session-id';
    // 已知窗口 → 补种预算不触发目录解析（单测不依赖本机 omp CLI）。
    (legacy as unknown as Record<string, unknown>).contextWindow = 200_000;
    writeFileSync(join(state.dir, 'sessions.json'), JSON.stringify([legacy]), 'utf8');
    const msgs: UnifiedMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: '第一问', createdAt: 1 },
      { kind: 'text', id: 'a1', turnId: 1, text: '第一答', streaming: false, createdAt: 2 },
    ];
    mkdirSync(join(state.dir, 'messages'), { recursive: true });
    writeFileSync(join(state.dir, 'messages', 'legacy-seed.json'), JSON.stringify(msgs), 'utf8');

    const sm = makeSM();
    const live = (sm as unknown as { sessions: Map<string, { meta: SessionMeta }> }).sessions.get('legacy-seed')!;
    expect(live.meta.engineSessionId).toBe('acp-session-id'); // 迁移保留了锚点
    (sm as unknown as { buildAdapter: unknown }).buildAdapter = vi.fn(async () => ({
      start: vi.fn(async () => ({ engineSessionId: 'fresh-omp-id' })),
      dispose: vi.fn(async () => undefined),
    }));

    await (sm as unknown as { startRuntime: (s: unknown) => Promise<void> }).startRuntime(live);

    expect(live.meta.engineSessionId).toBe('fresh-omp-id');
    expect(live.meta.contextSeed).toBe(serializeHistory(msgs));
  });

  it('退役 id omp-rpc → omp：子代理覆盖搬键（较新的旧键优先），能力快照保留', async () => {
    const legacy = metaOf('legacy-overrides', 'omp-rpc' as EngineId);
    // 旧键与当前键同时存在：同 slug 以较新的旧键（omp-rpc）为准，
    // ACP 时代独有的 slug 必须原样保留（与 settings.migrate 的 subagentRoles 同口径）。
    legacy.subagentOverrides = {
      'omp-rpc': { coder: 'omp/legacy-coder', reviewer: 'omp/legacy-reviewer' },
      omp: { coder: 'omp/existing-coder' },
    } as unknown as SessionMeta['subagentOverrides'];
    // RPC 时代的能力快照对新 id 仍然成立 —— 迁移**不得**清掉（清了首启前 UI 会闪回默认）。
    legacy.capabilities = { goal: true, steer: true, fork: true } as unknown as SessionMeta['capabilities'];
    writeFileSync(join(state.dir, 'sessions.json'), JSON.stringify([legacy]), 'utf8');

    const sm = makeSM();
    const restored = sm.list().find((m) => m.id === 'legacy-overrides')!;
    expect(restored.engine).toBe('omp');
    expect(restored.subagentOverrides).toEqual({
      omp: { coder: 'omp/legacy-coder', reviewer: 'omp/legacy-reviewer' },
    });
    expect(restored.capabilities).toEqual({ goal: true, steer: true, fork: true });

    // 迁移随防抖落盘：磁盘上也不得残留旧引擎键。
    await new Promise((r) => setTimeout(r, 350));
    await (sm as unknown as { metaWriteChain: Promise<void> }).metaWriteChain;
    const onDisk = JSON.parse(readFileSync(join(state.dir, 'sessions.json'), 'utf8')) as SessionMeta[];
    const diskMeta = onDisk.find((m) => m.id === 'legacy-overrides')!;
    expect(diskMeta.subagentOverrides).toEqual({
      omp: { coder: 'omp/legacy-coder', reviewer: 'omp/legacy-reviewer' },
    });
    expect((diskMeta.subagentOverrides as Record<string, unknown>)['omp-rpc']).toBeUndefined();
    expect(diskMeta.capabilities).toEqual({ goal: true, steer: true, fork: true });
  });

  it('更早的 ACP omp 会话（id 无需改名）：陈旧能力快照（goal/steer 均 false）载入时清掉', async () => {
    const legacy = metaOf('acp-caps', 'omp' as EngineId);
    // ACP 壳 goal/steer 都不支持 → 两位恒 false；RPC 面两位都是 native（恒 true）。
    legacy.capabilities = { goal: false, steer: false, fork: false } as unknown as SessionMeta['capabilities'];
    writeFileSync(join(state.dir, 'sessions.json'), JSON.stringify([legacy]), 'utf8');

    const sm = makeSM();
    const restored = sm.list().find((m) => m.id === 'acp-caps')!;
    expect(restored.engine).toBe('omp');
    expect(restored.capabilities).toBeUndefined();

    // 迁移随防抖落盘：磁盘上也不得残留陈旧能力位。
    await new Promise((r) => setTimeout(r, 350));
    await (sm as unknown as { metaWriteChain: Promise<void> }).metaWriteChain;
    const onDisk = JSON.parse(readFileSync(join(state.dir, 'sessions.json'), 'utf8')) as SessionMeta[];
    expect(onDisk.find((m) => m.id === 'acp-caps')!.capabilities).toBeUndefined();
  });
});

describe('SessionManager.prompt · dispatch ack continuation', () => {
  function adapterWithPrompt(prompt: () => Promise<void>): EngineAdapter {
    return {
      prompt: vi.fn(prompt),
      snapshotInFlightUsage: () => null,
      dispose: vi.fn(async () => undefined),
    } as unknown as EngineAdapter;
  }

  it('默认仍等完整回合，函数 arity 不变', async () => {
    const sm = makeSM();
    let finish!: () => void;
    const adapter = adapterWithPrompt(() => new Promise<void>((resolve) => {
      finish = resolve;
    }));
    injectSession(sm, 's1', 'codex', adapter);
    const pending = sm.prompt('s1', '默认等待', undefined, undefined, 'default-1', 'user');
    let settled = false;
    void pending.then(() => {
      settled = true;
    });

    await vi.waitFor(() => expect(adapter.prompt).toHaveBeenCalledTimes(1));
    expect(sm.prompt.length).toBe(5);
    expect(settled).toBe(false);
    expect(sm.isDispatching('s1')).toBe(true);

    finish();
    await expect(pending).resolves.toMatchObject({ delivered: true });
    expect(sm.isDispatching('s1')).toBe(false);
    await sm.disposeAll();
  });

  it('dispatch 提前返回后，回合失败仍完成清理且不产生未处理 rejection', async () => {
    const sm = makeSM();
    let failTurn!: (err: Error) => void;
    const adapter = adapterWithPrompt(() => new Promise<void>((_resolve, reject) => {
      failTurn = reject;
    }));
    injectSession(sm, 's1', 'codex', adapter);

    const result = await sm.prompt('s1', '提前回执', undefined, undefined, 'dispatch-1', 'user', undefined, 'dispatch');
    expect(result).toEqual({ delivered: true });
    expect(adapter.prompt).toHaveBeenCalledTimes(1);
    expect(sm.isDispatching('s1')).toBe(true);

    failTurn(new Error('turn failed after dispatch'));
    await vi.waitFor(() => expect(sm.isDispatching('s1')).toBe(false));
    expect(adapter.prompt).toHaveBeenCalledTimes(1);
    await sm.disposeAll();
  });

  it('dispatch 前失败照常 reject，adapter 未被调用且 dispatching 不提前结束伪装', async () => {
    const sm = makeSM();
    const adapter = adapterWithPrompt(async () => undefined);
    injectSession(sm, 's1', 'codex', adapter);
    (sm as unknown as { ensureRuntime: () => Promise<void> }).ensureRuntime = () => Promise.reject(new Error('runtime start failed'));

    await expect(sm.prompt('s1', '启动失败', undefined, undefined, 'pre-dispatch-1', 'user', undefined, 'dispatch')).rejects.toThrow('runtime start failed');
    expect(adapter.prompt).not.toHaveBeenCalled();
    expect(sm.isDispatching('s1')).toBe(false);
    await sm.disposeAll();
  });
});
