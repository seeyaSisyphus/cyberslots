/**
 * 赛马费用列「计费键归一」回归测试。
 *
 * 事故现场（手机端赛马统计卡截图）：一场赛马 6 个环节里 4 个费用显示 `¥0`，
 * 另一场**整列 ¥0.00**（总计也是 ¥0），而这两场实际各烧掉十几元。用量页
 * （会话用量面板）同时显示的金额却是对的 —— 两处口径分叉。
 *
 * 根因：`estimateTurnCostUsd` 把会话的 `meta.modelId`（**用户选择值**）直接丢给
 * `findPricing`，而费率表是按**裸模型名**建键的。角色会话的 modelId 里带着
 * 供应商分段与 claude 别名槽位：
 *
 *   `wb/g:deepseek-flash`              （裁判 / 审计 / 初审）
 *   `workbuddy/cn:deepseek-v4.1-flash` （执行者）
 *   `trae/glm-5.3`                     （选手 C）
 *   `trae/kimi-k3`                     （选手 B）
 *   `sonnet`                           （执行者，claude 别名槽位）
 *
 * 这些原样值查表都不命中（`findPricing` 只做全等 / `-` 段前缀 / `.`↔`-` 变体，
 * 不剥供应商分段）→ `findPricing` 返回 undefined → 该回合 costUsd 缺省 →
 * 统计卡那一格永远是 ¥0。用量页不受影响，因为它走
 * `SessionManager.normalizeModelName` 归一后再查表。
 *
 * **注意边界**：本缺陷只吃「原样值 ≠ 计费键」的模型。存量里用裸名的场次
 * （`deepseek-flash` / `k3-256k`）修复前就已正常计费，不是本缺陷的受害者。
 *
 * 本文件锁住两件事：
 *   1. `normalizeModelName` 确实能把上述真实 id 归一成费率表里的键（前置事实）；
 *   2. 归一是**必需**的 —— 原样值查表不命中（证伪「其实不用归一」）。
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
// claude 别名槽位 → 实际后端模型这一步读的是**开发者本机**的
// `~/.claude/settings.json`（`resolveClaude.readClaudeEnv`）。为了让本文件在任何
// 机器上结论一致（否则没配别名的机器上 e2e 两例会红），只把这一个环境依赖的接缝
// 钉成真机实测值；别名解析之后的归一逻辑（去 provider 前缀 / 去冒号分段 / 去
// `[1M]` 变体后缀）走的仍是生产实现。
vi.mock('../engine/claude/resolveClaude', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../engine/claude/resolveClaude')>();
  const pinned: Record<string, string> = {
    // 真机实测值（本机 `ANTHROPIC_DEFAULT_SONNET_MODEL`）。
    sonnet: 'wb/g:deepseek-flash[1M]',
    // 钉一个**费率明显不同**的槽位，供「自报 resolvedModel 优先」用例做区分：
    // `opus` → k3-256k（kimi-k3 档），自报 `wb/g:deepseek-flash[1M]` → deepseek-flash，
    // 两者金额必然不同，取值优先级删掉即红。
    opus: 'kimi/k3-256k',
  };
  return {
    ...mod,
    resolveClaudeActualModelId: (alias: string) => pinned[alias] ?? mod.resolveClaudeActualModelId(alias),
  };
});

import { SessionManager } from '../engine/SessionManager';
import { estimateRowCostUsd, findPricing, findPricingWithGatewayFallback, pricingTable, setUserPricing } from '../usage/pricing';
import { RaceManager } from './RaceManager';

const dirs: string[] = [];
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'race-costkey-'));
  dirs.push(state.dir);
});
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** 真机取样：被举报赛马用到的带分段/别名 modelId（取自 races.json 的 roles 与
 *  sessions.json 的 meta.modelId）。只收**内置费率表就能命中**的那些：靠在线
 *  缓存（`hy4-preview`、`gemini-3.7-flash`）或用户自定义条目（`gemini-3.8-flash`）
 *  才能命中的模型不入本数组，否则本文件在没联网/没配费率的机器上会假红。 */
const REAL_MODEL_IDS = [
  'wb/g:deepseek-flash',
  'workbuddy/cn:deepseek-v4.1-flash',
  'trae/glm-5.3',
  'trae/kimi-k3',
  'k3-256k',
];

describe('赛马费用计费键（费率表按裸模型名建键）', () => {
  it('★ 真机 modelId 原样查表不命中 —— 证明「不归一则费用为 0」', () => {
    for (const raw of REAL_MODEL_IDS) {
      // 唯一例外是裸名 k3-256k（它本来就是费率表的键）；这也说明本缺陷只吃
      // 「原样值 ≠ 计费键」的模型，用裸名的场次修复前就已正常计费。
      if (raw === 'k3-256k') {
        expect(findPricing(raw, pricingTable())).toBeDefined();
        continue;
      }
      expect(findPricing(raw, pricingTable()), `${raw} 不该直接命中（否则本修复无意义）`).toBeUndefined();
    }
  });

  it('★ 归一后全部命中费率表 —— 这正是费用列从 ¥0 变成真实金额的那一步', () => {
    for (const raw of REAL_MODEL_IDS) {
      const key = SessionManager.normalizeModelName(raw);
      expect(findPricing(key, pricingTable()), `${raw} -> ${key} 应命中费率表`).toBeDefined();
    }
  });

  it('归一结果符合预期（供应商分段剥离，模型名与变体后缀保留）', () => {
    expect(SessionManager.normalizeModelName('wb/g:deepseek-flash')).toBe('deepseek-flash');
    expect(SessionManager.normalizeModelName('workbuddy/cn:deepseek-v4.1-flash')).toBe('deepseek-v4.1-flash');
    expect(SessionManager.normalizeModelName('trae/glm-5.3')).toBe('glm-5.3');
    expect(SessionManager.normalizeModelName('trae/kimi-k3')).toBe('kimi-k3');
    expect(SessionManager.normalizeModelName('deepseek-flash:free')).toBe('deepseek-flash:free');
    expect(SessionManager.normalizeModelName('deepseek-v4.1-flash:max')).toBe('deepseek-v4.1-flash:max');
    expect(SessionManager.normalizeModelName('cantus:1m')).toBe('cantus:1m');
  });

  it('★ claude 别名槽位靠 resolvedModel 归一 —— 会话 meta 只有 `sonnet` 查不到表', () => {
    // 会话 meta.modelId = 'sonnet'（用户选择值，claude 的别名槽位）。
    // 真实费率键来自引擎自报的 resolvedModel（实测带 [1M] 变体后缀）。
    expect(findPricing('sonnet', pricingTable())).toBeUndefined();
    const resolved = SessionManager.normalizeModelName('wb/g:deepseek-flash[1M]');
    expect(resolved).toBe('deepseek-flash');
    expect(findPricing(resolved, pricingTable())).toBeDefined();
  });

  it('归一幂等：对已归一的活会话值再跑一次不改变结果（缓存/重算安全）', () => {
    for (const raw of REAL_MODEL_IDS) {
      const once = SessionManager.normalizeModelName(raw);
      expect(SessionManager.normalizeModelName(once)).toBe(once);
    }
  });
});

/**
 * 端到端：把真实 `RaceManager.onTurnEnded` 的**费用估算出口**跑通 —— 上面几例
 * 只证明了「归一 → 命中费率表」这半段，这一例证明宿主真的把归一后的键喂进去、
 * 并把算出的金额交给编排器（否则修了归一也白搭）。
 */
describe('RaceManager 角色回合费用出口（端到端）', () => {
  const SETTLE_MS = 2000;

  /** 最小 SessionManager 替身：只实现费用估算路径用到的那几个方法。 */
  function makeSessions(modelId: string): SessionManager {
    return {
      engineRef: () => ({ engine: 'claude' as const }),
      sessionModelOf: () => modelId,
      normalizeModelName: SessionManager.normalizeModelName,
      automatedPromptBlockingStatus: () => false,
      subscribe: (_sid: string, cb: (e: unknown) => void) => {
        listeners.push(cb);
        return () => undefined;
      },
      list: () => [{ id: 'role-x', modelId }],
      hasSession: () => true,
      linkRaceRoleFamilies: () => undefined,
      setRaceLookup: () => undefined,
    } as unknown as SessionManager;
  }
  let listeners: Array<(e: unknown) => void> = [];

  beforeEach(() => {
    listeners = [];
  });

  /** 驱动一次回合收尾（静默窗后交卷），返回交卷时上报的 costUsd。 */
  async function settleCostFor(modelId: string, resolvedModel?: string): Promise<number | undefined> {
    const settings = { get: () => ({ cnyRate: 7.2, displayCurrency: 'cny' }) };
    const mgr = new RaceManager(makeSessions(modelId), settings as never);
    let settled: number | undefined;
    let done = false;
    mgr.onTurnEnded('role-x', (_reason, _usage, _quota, costUsd) => {
      settled = costUsd;
      done = true;
    });
    for (const cb of listeners) {
      cb({
        type: 'turn.ended',
        turnId: 1,
        stopReason: 'end_turn',
        usage: { inputTokens: 1_000_000, outputTokens: 10_000 },
        ...(resolvedModel ? { resolvedModel } : {}),
      });
    }
    // 静默窗到点交卷（codex 8s / 其余 2s；替身报 claude → 2s，省掉 8s 空等）。
    for (let i = 0; i < 60 && !done; i++) await new Promise((r) => setTimeout(r, 250));
    return settled;
  }

  it('★ 带供应商分段的 modelId 也能算出费用（旧实现这里是 undefined = ¥0）', async () => {
    const cost = await settleCostFor('wb/g:deepseek-flash');
    expect(cost).toBeDefined();
    expect(cost).toBeGreaterThan(0);
  }, 60_000);

  it('★ claude 别名槽位 `sonnet` 也能算出费用（归一顺带解析别名映射）', async () => {
    // 别名槽位本身不是费率表的键（上一个 describe 已证伪），但
    // `normalizeModelName` 会经 `resolveClaudeActualModelId` 把它解析成实际后端
    // 模型（真机实测 `ANTHROPIC_DEFAULT_SONNET_MODEL = wb/g:deepseek-flash[1M]`，
    // 本文件顶部已把这一步钉成该值以免依赖本机配置）→ 归一后命中。
    // 这正是修复前 `sonnet` 整列 ¥0、修复后能出金额的原因。
    const viaAlias = await settleCostFor('sonnet');
    expect(viaAlias).toBeDefined();
    expect(viaAlias).toBeGreaterThan(0);
  }, 60_000);

  it('★ 自报 resolvedModel 优先于会话 meta —— 两条路径计价不同时必须取自报值', async () => {
    // 这一例是**防退化**用的，不能拿「两条路径归一到同一键」的模型来写（那样的
    // toBeCloseTo 删掉优先级也照样绿 —— 首版就是这么写的，被对抗审核证伪）。
    // 这里用费率明显不同的两个键：meta `opus` → k3-256k（kimi-k3 档），
    // 回合自报 `wb/g:deepseek-flash[1M]` → deepseek-flash。金额必须不同，
    // 且自报值赢 —— 删掉优先级（只认 meta）本用例即红。
    const viaMeta = await settleCostFor('opus');
    const viaResolved = await settleCostFor('opus', 'wb/g:deepseek-flash[1M]');
    expect(viaMeta).toBeDefined();
    expect(viaResolved).toBeDefined();
    expect(viaResolved).not.toBeCloseTo(viaMeta as number, 10);
  }, 120_000);

  it('★ 归一查不到时回落原样值 —— 用户按分段原样名配的费率不作废', async () => {
    // `normalizeModelName('stealth/union-alpha')` = `union-alpha`；只配了分段原样名
    // 的用户（真机 userPricing 就有这条风格）不能被归一把这条费率作废。
    setUserPricing([{ model: 'stealth/union-alpha', input: 8, output: 28, cacheRead: 2, currency: 'cny' }]);
    try {
      expect(findPricing(SessionManager.normalizeModelName('stealth/union-alpha'), pricingTable())).toBeUndefined();
      const cost = await settleCostFor('stealth/union-alpha');
      expect(cost).toBeDefined();
      expect(cost).toBeGreaterThan(0);
    } finally {
      setUserPricing([]);
    }
  }, 60_000);

  it('★ WB 分段自定义费率优先于裸名内置费率（真实赛马出口）', async () => {
    setUserPricing([{ model: 'wb/g:deepseek-flash', input: 100, output: 200, cacheRead: 10, currency: 'cny' }]);
    try {
      const cost = await settleCostFor('wb/g:deepseek-flash', 'wb/g:deepseek-flash[1M]');
      expect(cost).toBeCloseTo(102 / 7.2, 12);
    } finally {
      setUserPricing([]);
    }
  }, 60_000);

  it('未匹配费率的模型仍返回 undefined（不计，不瞎估）', async () => {
    expect(await settleCostFor('totally-unknown-model-xyz')).toBeUndefined();
  }, 60_000);

  it('★ gemini-pro-orchestrator 与多模型 byModel 分段能正确算价（不再落回 undefined / ¥0）', async () => {
    // 单回合直接使用 gemini-pro-orchestrator（Antigravity 编排模型）
    const orchCost = await settleCostFor('gemini-pro-orchestrator', 'gemini-pro-orchestrator');
    expect(orchCost).toBeCloseTo(2.1, 10); // 1M * $2 + 10k * $10 = $2.10

    // 多模型分段汇总（byModel）：orchestrator + claude-haiku-4.5 按段分别计价累加
    const settings = { get: () => ({ cnyRate: 7.2, displayCurrency: 'cny' }) };
    const mgr = new RaceManager(makeSessions('gemini-pro-orchestrator'), settings as never);
    let settled: number | undefined;
    let settledPartial: boolean | undefined;
    let done = false;
    mgr.onTurnEnded('role-x', (_r, _u, _q, costUsd, costPartial) => {
      settled = costUsd;
      settledPartial = costPartial;
      done = true;
    });
    for (const cb of listeners) {
      cb({
        type: 'turn.ended',
        turnId: 1,
        stopReason: 'end_turn',
        resolvedModel: 'gemini-pro-orchestrator',
        usage: {
          inputTokens: 1_500_000,
          outputTokens: 110_000,
          byModel: [
            { model: 'gemini-pro-orchestrator', inputTokens: 1_000_000, outputTokens: 100_000 }, // 2 + 1 = $3
            { model: 'claude-haiku-4.5', inputTokens: 500_000, outputTokens: 10_000 }, // 0.5 + 0.05 = $0.55
          ],
        },
      });
    }
    for (let i = 0; i < 60 && !done; i++) await new Promise((r) => setTimeout(r, 250));
    expect(settled).toBeCloseTo(3.55, 10);
    expect(settledPartial).toBeUndefined();

    // 部分分段无费率 → 上报 costPartial=true；零 token 分段回 fallback raw
    let mixedCost: number | undefined;
    let mixedPartial: boolean | undefined;
    done = false;
    mgr.onTurnEnded('role-x', (_r, _u, _q, costUsd, costPartial) => {
      mixedCost = costUsd;
      mixedPartial = costPartial;
      done = true;
    });
    for (const cb of listeners) {
      cb({
        type: 'turn.ended',
        turnId: 2,
        stopReason: 'end_turn',
        resolvedModel: 'gemini-pro-orchestrator',
        usage: {
          inputTokens: 1_200_000,
          outputTokens: 20_000,
          byModel: [
            { model: 'gemini-pro-orchestrator', inputTokens: 1_000_000, outputTokens: 10_000 },
            { model: 'totally-unknown-model-xyz', inputTokens: 200_000, outputTokens: 10_000 },
          ],
        },
      });
    }
    for (let i = 0; i < 60 && !done; i++) await new Promise((r) => setTimeout(r, 250));
    expect(mixedCost).toBeCloseTo(2.1, 10);
    expect(mixedPartial).toBe(true);
  }, 60_000);

  it('★ 回归：kimi/k3.1-pro 派发 deepseek-flash 子代理（残差 byModel）按子代理价与主模型残差价分别计费', async () => {
    // 事故现场：执行者 kimi/k3.1-pro 派发大量 deepseek-flash 子代理，总用量 555.01M / 1.94M，
    // turn.ended 不带 resolvedModel 且 usage.byModel 仅含 deepseek-flash 分段（残差 = 主代理 kimi/k3.1-pro）。
    // 旧实现两处叠加失真：
    //   1) turnSettle 严格要求 ΣbyModel === 总量，导致整份 byModel 被丢弃；
    //   2) RaceManager.estimateTurnCost 未做残差归主模型，且拿到无 byModel 后把全部 555.01M 按
    //      kimi-k3.1-pro 计费（¥909.60），比真实费用高出数倍。
    const pinnedNow = Date.UTC(2026, 10, 24, 4, 0, 0); // 周二北京时间 12:00（非错峰，结果确定）
    const cnyRate = 7.2;
    const settings = { get: () => ({ cnyRate, displayCurrency: 'cny' }) };
    const mgr = new RaceManager(makeSessions('kimi/k3.1-pro'), settings as never, {
      settleMsOverride: 20,
      clock: { now: () => pinnedNow },
    });

    let settled: number | undefined;
    let settledPartial: boolean | undefined;
    let done = false;
    mgr.onTurnEnded('role-x', (_r, _u, _q, costUsd, costPartial) => {
      settled = costUsd;
      settledPartial = costPartial;
      done = true;
    });

    const totalIn = 555_010_000;
    const totalOut = 1_940_000;
    const totalCached = 550_200_000;
    const subIn = 505_000_000;
    const subOut = 1_740_000;
    const subCached = 501_000_000;
    for (const cb of listeners) {
      cb({
        type: 'turn.ended',
        turnId: 1,
        stopReason: 'end_turn',
        usage: {
          inputTokens: totalIn,
          outputTokens: totalOut,
          cachedInputTokens: totalCached,
          apiCalls: 4000,
          byModel: [
            {
              model: 'deepseek-flash',
              inputTokens: subIn,
              outputTokens: subOut,
              cachedInputTokens: subCached,
              calls: 3700,
            },
          ],
        },
      });
    }
    for (let i = 0; i < 60 && !done; i++) await new Promise((r) => setTimeout(r, 20));

    const tbl = pricingTable();
    const kimiEntry = findPricingWithGatewayFallback('kimi/k3.1-pro', tbl)!;
    const dsEntry = findPricingWithGatewayFallback('deepseek-flash', tbl)!;
    const expectedSubUsd = estimateRowCostUsd(dsEntry, pinnedNow, subIn, subOut, subCached, cnyRate);
    const expectedMainUsd = estimateRowCostUsd(
      kimiEntry,
      pinnedNow,
      totalIn - subIn,
      totalOut - subOut,
      totalCached - subCached,
      cnyRate,
    );
    const allKimiWrongUsd = estimateRowCostUsd(kimiEntry, pinnedNow, totalIn, totalOut, totalCached, cnyRate);

    expect(settled).toBeCloseTo(expectedSubUsd + expectedMainUsd, 10);
    expect(settledPartial).toBeUndefined();
    // 双向夹紧：删掉 turnSettle 残差放行会涨到 allKimiWrongUsd（≈¥909.6），删掉主模型残差计费会跌到 expectedSubUsd。
    expect(settled!).toBeLessThan(allKimiWrongUsd * 0.25);
    expect(settled!).toBeGreaterThan(expectedSubUsd * 2);

    // 多内部回合（backgroundPending 续跑）：Turn 1 仅主代理无 byModel + Turn 2 含 deepseek-flash 残差 byModel
    let multiCost: number | undefined;
    let multiPartial: boolean | undefined;
    done = false;
    mgr.onTurnEnded('role-x', (_r, _u, _q, costUsd, costPartial) => {
      multiCost = costUsd;
      multiPartial = costPartial;
      done = true;
    });
    for (const cb of listeners) {
      cb({
        type: 'turn.ended',
        turnId: 2,
        stopReason: 'end_turn',
        backgroundPending: true,
        usage: { inputTokens: 1_000_000, outputTokens: 10_000, cachedInputTokens: 900_000, apiCalls: 2 },
      });
      cb({ type: 'turn.started', turnId: 3 });
      cb({
        type: 'turn.ended',
        turnId: 3,
        stopReason: 'end_turn',
        usage: {
          inputTokens: 11_000_000,
          outputTokens: 110_000,
          cachedInputTokens: 10_000_000,
          apiCalls: 22,
          byModel: [{ model: 'deepseek-flash', inputTokens: 10_000_000, outputTokens: 100_000, cachedInputTokens: 9_500_000, calls: 20 }],
        },
      });
    }
    for (let i = 0; i < 60 && !done; i++) await new Promise((r) => setTimeout(r, 20));
    const multiExpected =
      estimateRowCostUsd(dsEntry, pinnedNow, 10_000_000, 100_000, 9_500_000, cnyRate) +
      estimateRowCostUsd(kimiEntry, pinnedNow, 2_000_000, 20_000, 1_400_000, cnyRate);
    expect(multiCost).toBeCloseTo(multiExpected, 10);
    expect(multiPartial).toBeUndefined();
  }, 60_000);

  it('★ 残差 byModel 局部缺价时如实标 costPartial，且主回合 contextUsed 不误套子代理分档', async () => {
    const pinnedNow = Date.UTC(2026, 10, 24, 4, 0, 0);
    const cnyRate = 7.2;
    const settings = { get: () => ({ cnyRate, displayCurrency: 'cny' }) };

    // 1) 主模型无价、子代理有价 → 返回子代理价并置 costPartial=true
    const mgrUnknownMain = new RaceManager(makeSessions('totally-unknown-model-xyz'), settings as never, {
      settleMsOverride: 20,
      clock: { now: () => pinnedNow },
    });
    let cost1: number | undefined;
    let partial1: boolean | undefined;
    let done = false;
    mgrUnknownMain.onTurnEnded('role-x', (_r, _u, _q, costUsd, costPartial) => {
      cost1 = costUsd;
      partial1 = costPartial;
      done = true;
    });
    for (const cb of listeners) {
      cb({
        type: 'turn.ended',
        turnId: 1,
        stopReason: 'end_turn',
        usage: {
          inputTokens: 2_000_000,
          outputTokens: 20_000,
          byModel: [{ model: 'deepseek-flash', inputTokens: 1_000_000, outputTokens: 10_000 }],
        },
      });
    }
    for (let i = 0; i < 60 && !done; i++) await new Promise((r) => setTimeout(r, 20));
    const dsEntry = findPricingWithGatewayFallback('deepseek-flash', pricingTable())!;
    expect(cost1).toBeCloseTo(estimateRowCostUsd(dsEntry, pinnedNow, 1_000_000, 10_000, 0, cnyRate), 10);
    expect(partial1).toBe(true);

    // 2) 主模型 contextUsed=600k 触发 >512k 高档，但不同模型的子代理（minimax-m3）不得被主回合 contextUsed 误推高档
    listeners = [];
    const mgrTier = new RaceManager(makeSessions('kimi/k3.1-pro'), settings as never, {
      settleMsOverride: 20,
      clock: { now: () => pinnedNow },
    });
    let tierCost: number | undefined;
    done = false;
    mgrTier.onTurnEnded('role-x', (_r, _u, _q, costUsd) => {
      tierCost = costUsd;
      done = true;
    });
    for (const cb of listeners) {
      cb({
        type: 'turn.ended',
        turnId: 1,
        stopReason: 'end_turn',
        usage: {
          inputTokens: 2_000_000,
          outputTokens: 20_000,
          contextUsed: 600_000,
          byModel: [{ model: 'minimax-m3', inputTokens: 1_000_000, outputTokens: 10_000 }],
        },
      });
    }
    for (let i = 0; i < 60 && !done; i++) await new Promise((r) => setTimeout(r, 20));
    const tbl = pricingTable();
    const kimiEntry = findPricingWithGatewayFallback('kimi/k3.1-pro', tbl)!;
    const m3Entry = findPricingWithGatewayFallback('minimax-m3', tbl)!;
    // 子代理 minimax-m3 不吃主回合 600k contextUsed（按 <=512k 基准档 2.1/8.4 计，不按翻倍档 4.2/16.8 计）
    const expectedTierCost =
      estimateRowCostUsd(m3Entry, pinnedNow, 1_000_000, 10_000, 0, cnyRate, undefined) +
      estimateRowCostUsd(kimiEntry, pinnedNow, 1_000_000, 10_000, 0, cnyRate, 600_000);
    const wrongHighTierCost =
      estimateRowCostUsd(m3Entry, pinnedNow, 1_000_000, 10_000, 0, cnyRate, 600_000) +
      estimateRowCostUsd(kimiEntry, pinnedNow, 1_000_000, 10_000, 0, cnyRate, 600_000);
    expect(tierCost).toBeCloseTo(expectedTierCost, 10);
    expect(tierCost).not.toBeCloseTo(wrongHighTierCost, 4);
  }, 60_000);
});
