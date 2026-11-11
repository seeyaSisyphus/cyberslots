/**
 * SessionManager 用量「按渠道自动合并」集成测试（不启动 Electron）。
 *
 * 只替换 `usageRows` / `getMessages` 两个读路径（其余走真实实现），验证：
 * - 关闭态：byModel 键集合与历史一致、不写 unpriced/costPartial；
 * - 开启态：同 channel+family 合并且合计不变、零 token 残差段不伪造下限；
 * - `sessionUsageCost` 同口径（会话面板与全局面板不撕裂）。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, SessionMeta } from '@shared/types';
import type { UsageRow } from '../usage/usageLedger';
import { setUserPricing } from '../usage/pricing';
import { SessionManager } from './SessionManager';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('../engine/claude/resolveClaude', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../engine/claude/resolveClaude')>();
  return {
    ...mod,
    resolveClaudeActualModelId: (alias: string) => alias === 'sonnet' ? 'wb/g:deepseek-flash[1M]' : mod.resolveClaudeActualModelId(alias),
  };
});

const dirs: string[] = [];

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-usage-group-'));
  dirs.push(state.dir);
});

afterEach(() => {
  setUserPricing([]);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

function makeSM(enabled: () => boolean): SessionManager {
  return new SessionManager(
    {
      get: () => ({ cnyRate: 7.2, workspaces: [], usageGrouping: { enabled: enabled() } }),
    } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
}

const meta = (id: string): SessionMeta =>
  ({
    id,
    engine: 'dsh',
    title: id,
    cwd: '',
    chatMode: 'chat',
    modelId: 'deepseek-chat',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
  }) as SessionMeta;

/** 注入一个会话 + 把读路径换成固定行集（其余 SessionManager 实现保持真实）。 */
function harness(rows: UsageRow[]): { sm: SessionManager; setEnabled: (v: boolean) => void } {
  let enabled = false;
  const sm = makeSM(() => enabled);
  (sm as unknown as { sessions: Map<string, unknown> }).sessions.set('s1', {
    meta: meta('s1'),
    adapter: null,
    adapterLastUsedAt: Date.now(),
    bgAlive: 0,
    bgPending: 0,
  });
  (sm as unknown as { usageRows: () => UsageRow[] }).usageRows = () => rows;
  (sm as unknown as { getMessages: () => never[] }).getMessages = () => [];
  return { sm, setEnabled: (v) => { enabled = v; } };
}

const row = (patch: Partial<UsageRow> & Pick<UsageRow, 'turnId' | 'model' | 'display'>): UsageRow => ({
  ts: Date.now(),
  calls: 1,
  input: 10,
  output: 1,
  cached: 0,
  ...patch,
});

function statsOf(sm: SessionManager) {
  return sm.usageStats({ startTs: 0, endTs: Date.now() + 60_000 });
}

describe('SessionManager 用量自动合并', () => {
  it('关闭：保持历史键（display 大小写折叠）且不写新字段', () => {
    const { sm } = harness([
      row({ turnId: 1, model: 'cantus 400k', display: 'qoder/Cantus 400K', input: 100 }),
      row({ turnId: 2, model: 'cantus 1m', display: 'cantus 1m', input: 50 }),
    ]);
    const stats = statsOf(sm);
    expect(stats.byModel.map((m) => m.model).sort()).toEqual(['cantus 1m', 'qoder/Cantus 400K']);
    expect(stats.byModel.every((m) => !('unpriced' in m) && !('costPartial' in m))).toBe(true);
  });

  it('开启：同组求和、合计不变、单费率', () => {
    setUserPricing([
      { model: 'cantus 400k', input: 1, output: 2, cacheRead: 0.1 },
      { model: 'cantus 1m', input: 1, output: 2, cacheRead: 0.1 },
    ]);
    const rows = [
      row({ turnId: 1, model: 'cantus 400k', display: 'qoder/Cantus 400K', input: 100 }),
      row({ turnId: 2, model: 'cantus 1m', display: 'cantus 1m', input: 50 }),
    ];
    const { sm, setEnabled } = harness(rows);

    const before = statsOf(sm);
    setEnabled(true);
    const after = statsOf(sm);

    expect(before.byModel).toHaveLength(2);
    expect(after.byModel).toHaveLength(1);
    expect(after.byModel[0]).toMatchObject({
      model: 'qoder/cantus',
      requests: 2,
      inputTokens: 150,
      outputTokens: 2,
      unpriced: false,
      costPartial: false,
    });
    expect(after.byModel[0]!.pricing?.model).toBe('cantus 400k');
    // 合计口径完全不变（只改行数/行名）。
    expect(after.totals).toEqual(before.totals);
    expect(after.byModel[0]!.costUsd).toBeCloseTo(before.byModel.reduce((a, m) => a + m.costUsd, 0), 12);
  });

  it('开启：零 token 残差段不伪造「≥」（与既有 token 守卫同口径）', () => {
    setUserPricing([{ model: 'cantus 400k', input: 1, output: 2, cacheRead: 0.1 }]);
    const { sm, setEnabled } = harness([
      row({
        turnId: 9,
        model: 'cantus 400k',
        display: 'qoder/Cantus 400K',
        calls: 5,
        input: 100,
        output: 10,
        byModel: [{ model: 'cantus 400k', inputTokens: 100, outputTokens: 10, calls: 2 }],
      }),
    ]);
    setEnabled(true);
    const stats = statsOf(sm);
    expect(stats.byModel).toHaveLength(1);
    expect(stats.byModel[0]).toMatchObject({ requests: 5, costPartial: false, unpriced: false });
  });

  it('开启：整组无价 → unpriced（渲染「—」而不是 ¥0）', () => {
    const { sm, setEnabled } = harness([
      row({ turnId: 1, model: 'no-such-model-xyz', display: 'no-such-model-xyz', input: 10 }),
    ]);
    setEnabled(true);
    const stats = statsOf(sm);
    expect(stats.byModel[0]).toMatchObject({ model: 'no-such-model-xyz', unpriced: true, costPartial: false });
  });

  it('裸 wb 与 wb/g: 分属国内/国际两行（各有一价，不再混桶）', () => {
    // 2026-10-30 实测的两种 relay 形态。2026-11-11 起口径改为「裸 wb = 国内站」
    // （my-gateway 模型名协议：无 realm 前缀默认 cn），故两行不再合并；仍须各自查到费率
    // （旧实现裸名计费键 `wb/deepseek-flash` 查不到价 → 该行显示「—」）。
    const { sm, setEnabled } = harness([
      row({ turnId: 1, model: 'wb/deepseek-flash', display: 'deepseek-official/wb/deepseek-flash', input: 100 }),
      row({ turnId: 2, model: 'deepseek-flash', display: 'deepseek-official/wb/g:deepseek-flash', input: 50 }),
    ]);
    setEnabled(true);
    const stats = statsOf(sm);
    expect(stats.byModel).toHaveLength(2);
    const byModel = Object.fromEntries(stats.byModel.map((m) => [m.model, m]));
    expect(byModel['wb/cn:deepseek-flash']).toMatchObject({
      requests: 1,
      inputTokens: 100,
      unpriced: false,
      costPartial: false,
    });
    expect(byModel['wb/g:deepseek-flash']).toMatchObject({
      requests: 1,
      inputTokens: 50,
      unpriced: false,
      costPartial: false,
    });
    expect(stats.byModel.every((m) => m.costUsd > 0)).toBe(true);
  });

  it('所有台账来源都保留原始渠道名，WB 与 DeepSeek 官方不混桶', async () => {
    const { sm, setEnabled } = harness([]);
    const t0 = Date.now() - 10_000;
    const wbRows = [1, 2, 3, 4].map((turnId) => row({
      turnId,
      ts: t0 + turnId,
      model: turnId <= 2 ? 'deepseek-flash' : 'deepseek-official/wb/g:deepseek-flash',
      display: turnId <= 2 ? 'deepseek-official/wb/g:deepseek-flash' : undefined,
      input: 100 + turnId,
      output: turnId,
      cached: 10 + turnId,
    }));
    const official = row({ turnId: 5, ts: t0 + 5, model: 'deepseek-official/deepseek-flash', display: undefined, input: 50, output: 5, cached: 15 });
    const internals = sm as unknown as {
      usageRollbackLedger: { append(s: string, e: 'dsh', rows: UsageRow[]): Promise<void>; flush(): Promise<void> };
      usageLedger: { append(s: string, e: 'dsh', rows: UsageRow[]): Promise<void>; flush(): Promise<void> };
      usageCheckpointLedger: { append(s: string, e: 'dsh', rows: UsageRow[]): Promise<void>; flush(): Promise<void> };
      directUsage: { entries: () => Array<{ sessionId: string; engine: 'titlegen'; rows: UsageRow[] }> };
    };
    await Promise.all([
      internals.usageRollbackLedger.append('s1', 'dsh', [wbRows[0]!]),
      internals.usageLedger.append('gone', 'dsh', [wbRows[1]!]),
      internals.usageCheckpointLedger.append('s1', 'dsh', [wbRows[3]!, official]),
    ]);
    internals.directUsage.entries = () => [{ sessionId: '__titlegen__', engine: 'titlegen', rows: [wbRows[2]!] }];
    await Promise.all([
      internals.usageRollbackLedger.flush(),
      internals.usageLedger.flush(),
      internals.usageCheckpointLedger.flush(),
    ]);
    setEnabled(true);
    const stats = statsOf(sm);
    const byModel = Object.fromEntries(stats.byModel.map((m) => [m.model, m]));
    expect(Object.keys(byModel).sort()).toEqual(['deepseek-flash', 'wb/g:deepseek-flash']);
    expect(byModel['wb/g:deepseek-flash']).toMatchObject({
      requests: 4,
      inputTokens: 410,
      outputTokens: 10,
      cachedTokens: 50,
      unpriced: false,
      costPartial: false,
    });
    expect(byModel['wb/g:deepseek-flash']!.costUsd).toBeGreaterThan(0);
    expect(byModel['deepseek-flash']).toMatchObject({ requests: 1, inputTokens: 50 });
    expect(stats.byModel.reduce((sum, m) => sum + m.requests, 0)).toBe(stats.totals.requests);
    expect(stats.byModel.reduce((sum, m) => sum + m.inputTokens, 0)).toBe(stats.totals.inputTokens);
    expect(stats.byModel.reduce((sum, m) => sum + m.outputTokens, 0)).toBe(stats.totals.outputTokens);
    expect(stats.byModel.reduce((sum, m) => sum + m.cachedTokens, 0)).toBe(stats.totals.cachedTokens);
    expect(stats.byModel.reduce((sum, m) => sum + m.costUsd, 0)).toBeCloseTo(stats.totals.costUsd, 12);
  });

  it('生产计费出口优先使用 WB 分段自定义费率（全局 / 会话 / 单回合）', () => {
    setUserPricing([{ model: 'wb/g:deepseek-flash', input: 100, output: 200, cacheRead: 10, currency: 'cny' }]);
    const usage = { inputTokens: 1_000_000, outputTokens: 10_000, cachedInputTokens: 0, apiCalls: 1 };
    const { sm, setEnabled } = harness([
      row({ turnId: 1, model: 'deepseek-flash', display: 'deepseek-official/wb/g:deepseek-flash', input: 1_000_000, output: 10_000 }),
    ]);
    setEnabled(true);
    expect(statsOf(sm).byModel[0]?.costUsd).toBeCloseTo(102 / 7.2, 12);
    expect(sm.sessionUsageCost('s1').costUsd).toBeCloseTo(102 / 7.2, 12);
    expect(sm.turnUsageCosts('s1', [{
      messageId: 'm1',
      createdAt: Date.now(),
      resolvedModel: 'deepseek-official/wb/g:deepseek-flash',
      usage,
    }])).toEqual([{ messageId: 'm1', cost: 102, currency: 'cny' }]);
  });

  it('claude 别名在途与完成回合保持同桶同名，且总量不变', async () => {
    const { sm, setEnabled } = harness([]);
    const internals = sm as unknown as {
      sessions: Map<string, {
        meta: SessionMeta;
        adapter: { snapshotInFlightUsage: () => { inputTokens: number; outputTokens: number; cachedInputTokens: number; apiCalls: number } } | null;
      }>;
      trackUsageCheckpoint: (sessionId: string, event: EngineEvent) => void;
      sweepUsageCheckpoints: () => void;
      usageRows: () => UsageRow[];
      usageCheckpointLedger: { flush(): Promise<void> };
    };
    const live = internals.sessions.get('s1')!;
    live.meta = { ...live.meta, engine: 'claude', modelId: 'sonnet' };
    live.adapter = {
      snapshotInFlightUsage: () => ({ inputTokens: 100, outputTokens: 10, cachedInputTokens: 20, apiCalls: 1 }),
    };
    internals.trackUsageCheckpoint('s1', { type: 'turn.started', turnId: 1 });
    internals.sweepUsageCheckpoints();
    await internals.usageCheckpointLedger.flush();
    setEnabled(true);
    const before = statsOf(sm);
    expect(before.byModel).toHaveLength(1);
    expect(before.byModel[0]).toMatchObject({ model: 'wb/g:deepseek-flash', requests: 1, inputTokens: 100 });

    internals.usageRows = () => [row({
      turnId: 1,
      model: 'deepseek-flash',
      display: 'wb/g:deepseek-flash[1M]',
      input: 100,
      output: 10,
      cached: 20,
    })];
    internals.trackUsageCheckpoint('s1', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
    await internals.usageCheckpointLedger.flush();
    const after = statsOf(sm);
    const { questions: beforeQuestions, ...beforeUsage } = before.totals;
    const { questions: afterQuestions, ...afterUsage } = after.totals;
    expect(afterUsage).toEqual(beforeUsage);
    expect(afterQuestions).toBe(beforeQuestions + 1);
    expect(after.byModel).toHaveLength(1);
    expect(after.byModel[0]).toMatchObject({ model: 'wb/g:deepseek-flash', requests: 1, inputTokens: 100 });
  });

  it('同桶有价 + 无价 → costPartial 在全局与会话面板一致', () => {
    setUserPricing([{ model: 'cantus 400k', input: 1, output: 2, cacheRead: 0.1 }]);
    const { sm, setEnabled } = harness([
      row({ turnId: 1, model: 'cantus 400k', display: 'qoder/Cantus 400K', input: 100 }),
      row({ turnId: 2, model: 'cantus 1m', display: 'qoder/Cantus 1M', input: 50 }),
    ]);
    setEnabled(true);
    expect(statsOf(sm).byModel[0]).toMatchObject({ model: 'qoder/cantus', costPartial: true, unpriced: false });
    const cost = sm.sessionUsageCost('s1');
    expect(cost.costPartial).toBe(true);
    expect(cost.byModel[0]).toMatchObject({ model: 'qoder/cantus', costPartial: true });
  });

  it('同桶不同费率 → 保留合计但不挂单一条目', () => {
    setUserPricing([
      { model: 'cantus 400k', input: 1, output: 2, cacheRead: 0.1 },
      { model: 'cantus 1m', input: 9, output: 18, cacheRead: 0.9 },
    ]);
    const { sm, setEnabled } = harness([
      row({ turnId: 1, model: 'cantus 400k', display: 'qoder/Cantus 400K', input: 100 }),
      row({ turnId: 2, model: 'cantus 1m', display: 'qoder/Cantus 1M', input: 50 }),
    ]);
    setEnabled(true);
    const stats = statsOf(sm);
    expect(stats.byModel[0]).toMatchObject({ model: 'qoder/cantus', unpriced: false, costPartial: false });
    expect(stats.byModel[0]!.pricing).toBeUndefined();
    expect(stats.byModel[0]!.costUsd).toBeCloseTo(stats.totals.costUsd, 12);
  });

  it('free/max/窗口变体不得命中后缀同名费率，档位按分组身份剥离', () => {
    setUserPricing([{ model: 'free', input: 9, output: 9, cacheRead: 0 }]);
    const { sm, setEnabled } = harness([
      row({ turnId: 1, model: 'openrouter/qwen:free', display: 'openrouter/qwen:free', input: 100 }),
    ]);
    setEnabled(true);
    expect(statsOf(sm).byModel[0]).toMatchObject({ model: 'openrouter/qwen', unpriced: true, costUsd: 0 });
  });

  it('已归一且无 display 的历史行与显式官方名同桶（渠道判据由单测钉住）', () => {
    const { sm, setEnabled } = harness([
      row({ turnId: 1, model: 'deepseek-flash', display: undefined, input: 100 }),
      row({ turnId: 2, model: 'deepseek-flash', display: 'deepseek-official/deepseek-flash', input: 50 }),
    ]);
    setEnabled(true);
    const stats = statsOf(sm);
    expect(stats.byModel).toHaveLength(1);
    expect(stats.byModel[0]).toMatchObject({ model: 'deepseek-flash', inputTokens: 150, requests: 2 });
  });

  it('byModel 分段里的 claude 别名也解析到实际渠道', () => {
    const { sm, setEnabled } = harness([
      row({
        turnId: 1,
        model: 'sonnet',
        display: undefined,
        input: 100,
        output: 10,
        cached: 20,
        byModel: [{ model: 'sonnet', inputTokens: 100, outputTokens: 10, cachedInputTokens: 20, calls: 1 }],
      }),
    ]);
    setEnabled(true);
    const stats = statsOf(sm);
    expect(stats.byModel).toHaveLength(1);
    expect(stats.byModel[0]).toMatchObject({ model: 'wb/g:deepseek-flash', inputTokens: 100 });
    expect(stats.byModel[0]!.pricing?.model).toBe('deepseek-flash');
  });

  it('sessionUsageCost 同口径：会话面板也合并且保留 unpriced', () => {
    setUserPricing([{ model: 'cantus 400k', input: 1, output: 2, cacheRead: 0.1 }]);
    const { sm, setEnabled } = harness([
      row({ turnId: 1, model: 'cantus 400k', display: 'qoder/Cantus 400K', input: 100 }),
      row({ turnId: 2, model: 'cantus 1m', display: 'cantus 1m', input: 50 }),
      row({ turnId: 3, model: 'no-such-model-xyz', display: 'no-such-model-xyz', input: 10 }),
    ]);
    setEnabled(true);
    const cost = sm.sessionUsageCost('s1');
    const models = cost.byModel.map((m) => m.model);
    expect(models).toContain('qoder/cantus');
    expect(models).toContain('no-such-model-xyz');
    const unknown = cost.byModel.find((m) => m.model === 'no-such-model-xyz');
    expect(unknown?.unpriced).toBe(true);
    const cantus = cost.byModel.find((m) => m.model === 'qoder/cantus');
    expect(cantus?.input).toBe(150);
  });

  it('赛马归并：宿主无价 + 角色有价 → 不残留 unpriced（旧 spread 实现会显示「—」）', () => {
    const { sm } = harness([]);
    const base = {
      costUsd: 0,
      costPartial: false,
      byModel: [],
      ledger: { calls: 0, input: 0, output: 0, cached: 0, genMs: 0, toolCalls: 0 },
      race: { sessions: 0, calls: 0, input: 0, output: 0, cached: 0, costUsd: 0, costPartial: false, genMs: 0 },
    };
    const host = {
      cost: { ...base, byModel: [{ model: 'shared-model', costUsd: 0, input: 10, output: 0, cached: 0, unpriced: true }] },
      rows: { calls: 1, input: 10, output: 0, cached: 0 },
      genMs: 0,
      rateMs: 0,
      rateOutput: 0,
    };
    const role = {
      cost: {
        ...base,
        costUsd: 1,
        byModel: [{ model: 'shared-model', costUsd: 1, input: 5, output: 0, cached: 0 }],
      },
      rows: { calls: 1, input: 5, output: 0, cached: 0 },
      genMs: 0,
      rateMs: 0,
      rateOutput: 0,
    };
    (sm as unknown as { ownUsageCost: (id: string) => unknown }).ownUsageCost = (id: string) => (id === 's1' ? host : role);
    (sm as unknown as { raceRoleSessionsOf: () => string[] }).raceRoleSessionsOf = () => ['role-1'];
    const out = sm.sessionUsageCost('s1');
    const merged = out.byModel.find((m) => m.model === 'shared-model');
    expect(merged?.unpriced).toBeUndefined();
    expect(merged?.costUsd).toBe(1);
  });

  it('赛马归并：宿主有价 + 角色无价 → costPartial（金额为下限）', () => {
    const { sm } = harness([]);
    const base = {
      costUsd: 0,
      costPartial: false,
      byModel: [],
      ledger: { calls: 0, input: 0, output: 0, cached: 0, genMs: 0, toolCalls: 0 },
      race: { sessions: 0, calls: 0, input: 0, output: 0, cached: 0, costUsd: 0, costPartial: false, genMs: 0 },
    };
    const host = {
      cost: { ...base, costUsd: 1, byModel: [{ model: 'shared-model', costUsd: 1, input: 5, output: 0, cached: 0 }] },
      rows: { calls: 1, input: 5, output: 0, cached: 0 },
      genMs: 0,
      rateMs: 0,
      rateOutput: 0,
    };
    const role = {
      cost: { ...base, byModel: [{ model: 'shared-model', costUsd: 0, input: 10, output: 0, cached: 0, unpriced: true }] },
      rows: { calls: 1, input: 10, output: 0, cached: 0 },
      genMs: 0,
      rateMs: 0,
      rateOutput: 0,
    };
    (sm as unknown as { ownUsageCost: (id: string) => unknown }).ownUsageCost = (id: string) => (id === 's1' ? host : role);
    (sm as unknown as { raceRoleSessionsOf: () => string[] }).raceRoleSessionsOf = () => ['role-1'];
    const out = sm.sessionUsageCost('s1');
    const merged = out.byModel.find((m) => m.model === 'shared-model');
    expect(merged?.unpriced).toBeUndefined();
    expect(merged?.costPartial).toBe(true);
  });
});
