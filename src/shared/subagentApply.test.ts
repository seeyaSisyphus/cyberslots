/**
 * 子代理配置「生效进度」的跨端规则（桌面 chatStore / 手机端 remoteStore 共用）。
 *
 * 这里锁的是两条最容易被两端各抄一份、然后悄悄漂移的判定：
 *  1. 什么算「已落地」——只有排队→归零才算，空闲时改动不弹、降级绝不弹；
 *  2. 什么算非法载荷——跨进程字段漂移时不崩，也不渲染成假状态。
 */

import { describe, expect, it } from 'vitest';

import type { EngineId } from './types';
import {
  hasSubagentApplyNotice,
  mergeSubagentApplyStatus,
  normalizeSubagentApplyStatus,
  replaceSubagentApplyStatus,
  shouldAnnounceSubagentApply,
} from './subagentApply';

describe('normalizeSubagentApplyStatus — 跨进程载荷消毒', () => {
  it('输出为规范型：degraded 仅在真 true 时保留（false 与缺失等价）', () => {
    expect(normalizeSubagentApplyStatus({ engine: 'codex', pending: 2, degraded: false }))
      .toEqual({ engine: 'codex', pending: 2 });
    expect(normalizeSubagentApplyStatus({ engine: 'kimi', pending: 0 })).toEqual({ engine: 'kimi', pending: 0 });
    expect(normalizeSubagentApplyStatus({ engine: 'kimi', pending: 1, degraded: true }))
      .toEqual({ engine: 'kimi', pending: 1, degraded: true });
  });

  it('evidence 档透传：只认 ack/assumed，其余（改名/旧客户端多字段）一律丢弃', () => {
    expect(normalizeSubagentApplyStatus({ engine: 'claude', pending: 0, evidence: 'ack' }))
      .toEqual({ engine: 'claude', pending: 0, evidence: 'ack' });
    expect(normalizeSubagentApplyStatus({ engine: 'claude', pending: 0, evidence: 'assumed' }))
      .toEqual({ engine: 'claude', pending: 0, evidence: 'assumed' });
    expect(normalizeSubagentApplyStatus({ engine: 'claude', pending: 0, evidence: 'verified' }))
      .toEqual({ engine: 'claude', pending: 0 });
    expect(normalizeSubagentApplyStatus({ engine: 'claude', pending: 0, evidence: true }))
      .toEqual({ engine: 'claude', pending: 0 });
  });
  it('degradedReason 透传：只认 external/residual，其余一律丢弃（展示层再按 external 兜底）', () => {
    // 两种成因的处置动作完全不同（external = 停自启实例；residual = 手改 config.toml），
    // 混淆会把用户引到无效操作上，所以这一层必须严进。
    expect(normalizeSubagentApplyStatus({ engine: 'kimi', pending: 0, degraded: true, degradedReason: 'external' }))
      .toEqual({ engine: 'kimi', pending: 0, degraded: true, degradedReason: 'external' });
    expect(normalizeSubagentApplyStatus({ engine: 'kimi', pending: 0, degraded: true, degradedReason: 'residual' }))
      .toEqual({ engine: 'kimi', pending: 0, degraded: true, degradedReason: 'residual' });
    // 旧桌面只发 degraded（无成因）→ 保留 degraded、不带成因（展示层兜底成 external）。
    expect(normalizeSubagentApplyStatus({ engine: 'kimi', pending: 0, degraded: true }))
      .toEqual({ engine: 'kimi', pending: 0, degraded: true });
    for (const bad of ['EXTERNAL', 'unknown', 1, true, null]) {
      expect(normalizeSubagentApplyStatus({ engine: 'kimi', pending: 0, degraded: true, degradedReason: bad }))
        .toEqual({ engine: 'kimi', pending: 0, degraded: true });
    }
    // 非降级时成因无意义，不得带出（避免「没降级却有成因」的怪状态）。
    expect(normalizeSubagentApplyStatus({ engine: 'kimi', pending: 0, degradedReason: 'residual' }))
      .toEqual({ engine: 'kimi', pending: 0 });
  });

  it('非整数 pending 向下取整（报数给 UI，不显示 1.5 个对话）', () => {
    expect(normalizeSubagentApplyStatus({ engine: 'omp', pending: 2.7 })?.pending).toBe(2);
  });

  it('非法载荷一律丢弃：调用方保持原状，不写假状态', () => {
    for (const bad of [
      null,
      undefined,
      'codex',
      42,
      [],
      {},
      { engine: '', pending: 0 },
      { pending: 0 },
      { engine: 1, pending: 0 },
      { engine: 'kimi' },
      { engine: 'kimi', pending: -1 },
      { engine: 'kimi', pending: Number.NaN },
      { engine: 'kimi', pending: Number.POSITIVE_INFINITY },
      { engine: 'kimi', pending: '1' },
    ]) {
      expect(normalizeSubagentApplyStatus(bad)).toBeNull();
    }
  });
});

describe('mergeSubagentApplyStatus / replaceSubagentApplyStatus — 表迁移', () => {
  it('增量：pending 归零且非降级 → 删键（不残留假状态）', () => {
    const map = mergeSubagentApplyStatus({}, { engine: 'codex', pending: 2 });
    expect(map).toEqual({ codex: { engine: 'codex', pending: 2 } });

    const cleared = mergeSubagentApplyStatus(map, { engine: 'codex', pending: 0 });
    expect(cleared).toEqual({});
    // 不改入参（store 里 set 的是新对象）
    expect(map).toEqual({ codex: { engine: 'codex', pending: 2 } });
  });

  it('增量：降级即使 pending=0 也要留条目（必须继续显示「未应用」）', () => {
    expect(mergeSubagentApplyStatus({}, { engine: 'kimi', pending: 0, degraded: true }))
      .toEqual({ kimi: { engine: 'kimi', pending: 0, degraded: true } });
  });

  it('增量绝不碰别的引擎（跨引擎互不干扰）', () => {
    // 引擎类型显式放宽到 string（与手机端协议一致）：否则 E 会被推断成字面量
    // 联合，后面再传单个字面量引擎就变成类型不兼容。
    const map = replaceSubagentApplyStatus<string>([
      { engine: 'codex', pending: 1 },
      { engine: 'omp', pending: 2 },
    ]);
    const next = mergeSubagentApplyStatus<string>(map, { engine: 'codex', pending: 0 });
    expect(Object.keys(next)).toEqual(['omp']);
  });

  it('整表替换：快照里 pending=0 的引擎同样清掉，旧状态不残留', () => {
    const stale = replaceSubagentApplyStatus([{ engine: 'kimi', pending: 4 }, { engine: 'omp', pending: 1 }]);
    expect(Object.keys(stale).sort()).toEqual(['kimi', 'omp']);
    // 断线期间 kimi 已归零、omp 已重启：快照回来必须把两条都清掉。
    expect(replaceSubagentApplyStatus([
      { engine: 'kimi', pending: 0, degraded: false },
      { engine: 'omp', pending: 0, degraded: false },
    ])).toEqual({});
  });

  it('engine 类型放宽到 string：手机端（EngineId 是 string 别名）与桌面共用同一实现', () => {
    const asString = replaceSubagentApplyStatus([{ engine: 'codex', pending: 1 }]);
    expect(asString.codex?.pending).toBe(1);
    const typed: EngineId = 'codex';
    expect(mergeSubagentApplyStatus({}, { engine: typed, pending: 1 })[typed]?.pending).toBe(1);
  });
});

describe('hasSubagentApplyNotice / shouldAnnounceSubagentApply — 显示与否与落地判定', () => {
  it('无待生效不占一行（空闲改动本就立即生效）', () => {
    expect(hasSubagentApplyNotice(undefined)).toBe(false);
    expect(hasSubagentApplyNotice({ engine: 'codex', pending: 0, degraded: false })).toBe(false);
    expect(hasSubagentApplyNotice({ engine: 'codex', pending: 0, degraded: true })).toBe(true);
    expect(hasSubagentApplyNotice({ engine: 'codex', pending: 3 })).toBe(true);
  });

  it('只有「此前真排过队 → 归零 → 非降级」才算落地', () => {
    expect(shouldAnnounceSubagentApply(2, { engine: 'codex', pending: 0 })).toBe(true);
    // 空闲时直接生效（没见过排队）不弹：用户改完就知道成了，弹窗只是噪音。
    expect(shouldAnnounceSubagentApply(0, { engine: 'codex', pending: 0 })).toBe(false);
    // 还在排队 / 降级（外部实例接管，根本没应用） / assumed（未回执）都不算落地。
    expect(shouldAnnounceSubagentApply(2, { engine: 'codex', pending: 1 })).toBe(false);
    expect(shouldAnnounceSubagentApply(2, { engine: 'kimi', pending: 0, degraded: true })).toBe(false);
    expect(shouldAnnounceSubagentApply(2, { engine: 'claude', pending: 0, evidence: 'assumed' })).toBe(false);
    expect(shouldAnnounceSubagentApply(2, { engine: 'claude', pending: 0, evidence: 'ack' })).toBe(true);
    // P2-2: 回合前撤回回退（reverted）归零也不得误报「已生效」
    expect(shouldAnnounceSubagentApply(2, { engine: 'claude', pending: 0, evidence: 'ack', reverted: true })).toBe(false);
    expect(normalizeSubagentApplyStatus({ engine: 'claude', pending: 0, reverted: true })?.reverted).toBe(true);
    expect(normalizeSubagentApplyStatus({ engine: 'claude', pending: 0, reverted: 'bad' })?.reverted).toBeUndefined();
  });
});
