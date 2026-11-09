/**
 * `engineDisplayLabel` — 引擎展示名的**别名安全**口径。
 *
 * 场景：手机 PWA 与桌面宿主是两套独立部署物。新手机端先上线、宿主仍是旧版时，
 * 宿主会发退役 id `omp-rpc`；展示层不归一会显示原始字符串且图标无字形。
 * 本文件钉住：旧 id 显示为当前引擎、未知 id 原样返回、当前 id 不受影响。
 */

import { describe, expect, it } from 'vitest';

import { ENGINE_LABELS, LEGACY_ENGINE_ID_OMP_RPC, engineDisplayLabel, engineLabel, filterKnownEngineIds, isKnownEngineId } from './types';

describe('engineDisplayLabel（展示层别名安全）', () => {
  it('★ 退役 id omp-rpc 显示为当前引擎「Oh My Pi」（全名与短名一致）', () => {
    // 去掉 `coerceEngineId` 归一 → 这里会拿到原始 'omp-rpc'，本断言转红。
    expect(engineDisplayLabel(LEGACY_ENGINE_ID_OMP_RPC)).toBe(ENGINE_LABELS.omp);
    expect(engineDisplayLabel(LEGACY_ENGINE_ID_OMP_RPC)).toBe('Oh My Pi');
    expect(engineDisplayLabel(LEGACY_ENGINE_ID_OMP_RPC, { short: true })).toBe('Oh My Pi');
    // engineLabel 走同一实现（双端旧调用点无需逐个改）。
    expect(engineLabel(LEGACY_ENGINE_ID_OMP_RPC as never)).toBe('Oh My Pi');
  });

  it('未知 / 空 id 原样返回（不猜、不吞）', () => {
    expect(engineDisplayLabel('newbie')).toBe('newbie');
    expect(engineDisplayLabel('')).toBe('');
  });

  it('当前 id 不受影响（dsh 短名仍收敛为 DSH）', () => {
    expect(engineDisplayLabel('omp')).toBe('Oh My Pi');
    expect(engineDisplayLabel('dsh')).toBe('DeepSeek Harness');
    expect(engineDisplayLabel('dsh', { short: true })).toBe('DSH');
  });
});

describe('filterKnownEngineIds / isKnownEngineId（展示层列表收敛）', () => {
  it('★ 未知（含已退役）id 被丢弃，当前 id 保序保留、重复去重', () => {
    // 场景：旧桌面宿主仍把已退役引擎 id 投影进 settings.engineOrder / engine.listAvailable。
    // 去掉过滤 → 手机上会多出一个「原始 id + 空白图标」的幽灵引擎（本次回归的现场）。
    expect(filterKnownEngineIds(['kimi', 'retired-engine', 'dsh', 'kimi', 'codex'])).toEqual(['kimi', 'dsh', 'codex']);
    expect(filterKnownEngineIds(['retired-engine'])).toEqual([]);
  });

  it('旧 id 归一后按当前引擎保留（omp-rpc → omp）', () => {
    expect(filterKnownEngineIds([LEGACY_ENGINE_ID_OMP_RPC, 'pi'])).toEqual(['omp', 'pi']);
    expect(isKnownEngineId(LEGACY_ENGINE_ID_OMP_RPC)).toBe(true);
  });

  it('非字符串载荷不炸、不猜（RPC 旧宿主/手编载荷兜底）', () => {
    expect(filterKnownEngineIds([null, 42, {}, 'kimi'])).toEqual(['kimi']);
    expect(isKnownEngineId('newbie')).toBe(false);
    expect(isKnownEngineId(undefined)).toBe(false);
  });
});
