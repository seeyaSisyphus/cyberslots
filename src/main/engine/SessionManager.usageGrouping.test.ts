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

import type { SessionMeta } from '@shared/types';
import type { UsageRow } from '../usage/usageLedger';
import { setUserPricing } from '../usage/pricing';
import { SessionManager } from './SessionManager';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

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

  it('嵌套网关同模型合并且有价（deepseek-official/wb/… vs wb/g:…）', () => {
    // 2026-10-30 实测缺陷：`deepseek-official/wb/deepseek-flash` 的计费键剩
    // `wb/deepseek-flash`，与 `deepseek-flash` 分成两个桶；前者查不到费率显示「—」，
    // 且两桶 label 同为 `wb/g:deepseek-flash`（看起来像没合并）。
    const { sm, setEnabled } = harness([
      row({ turnId: 1, model: 'wb/deepseek-flash', display: 'deepseek-official/wb/deepseek-flash', input: 100 }),
      row({ turnId: 2, model: 'deepseek-flash', display: 'deepseek-official/wb/g:deepseek-flash', input: 50 }),
    ]);
    setEnabled(true);
    const stats = statsOf(sm);
    expect(stats.byModel).toHaveLength(1);
    expect(stats.byModel[0]).toMatchObject({
      model: 'wb/g:deepseek-flash',
      requests: 2,
      inputTokens: 150,
      unpriced: false,
      costPartial: false,
    });
    expect(stats.byModel[0]!.costUsd).toBeGreaterThan(0);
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
