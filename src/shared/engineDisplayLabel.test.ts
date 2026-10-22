/**
 * `engineDisplayLabel` — 引擎展示名的**别名安全**口径。
 *
 * 场景：手机 PWA 与桌面宿主是两套独立部署物。新手机端先上线、宿主仍是旧版时，
 * 宿主会发退役 id `omp-rpc`；展示层不归一会显示原始字符串且图标无字形。
 * 本文件钉住：旧 id 显示为当前引擎、未知 id 原样返回、当前 id 不受影响。
 */

import { describe, expect, it } from 'vitest';

import { ENGINE_LABELS, LEGACY_ENGINE_ID_OMP_RPC, engineDisplayLabel, engineLabel } from './types';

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
