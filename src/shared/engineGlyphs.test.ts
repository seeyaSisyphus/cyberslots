/**
 * @shared/engineGlyphs 真源守门测试：7 个引擎字形 path + 3 组渐变 + 拱线
 * 逐一比对**迁移前指纹**（FNV-1a 64），并钉死键集合 = EngineId 去掉 antigravity
 * （antigravity 走 AGY_ARCH_PATH 的 stroke 分支，不在单 path 表内）。
 *
 * 指纹用本地纯函数而非 node:crypto —— src/shared/** 受 check-reuse R2「零平台依赖」门禁约束。
 */

import { describe, expect, it } from 'vitest';

import type { EngineId } from './types';
import { AGY_ARCH_PATH, AGY_STOPS, ENGINE_GLYPH_PATHS, METAL_STOPS, OMP_STOPS, type EngineGlyphId } from './engineGlyphs';

function fingerprint(input: string): string {
  let h = 0xcbf29ce484222325n;
  for (let i = 0; i < input.length; i += 1) {
    h ^= BigInt(input.charCodeAt(i));
    h = BigInt.asUintN(64, h * 0x100000001b3n);
  }
  return h.toString(16).padStart(16, '0');
}

/** 迁移前逐条录制的引擎字形指纹。 */
const PATH_FINGERPRINTS: Record<EngineGlyphId, string> = {
  codex: '21cbfa601ed8d199',
  kimi: '9a55cea8a48452cb',
  opencode: 'aeb55255faccdf5f',
  omp: '24a47fcf8ac395a9',
  // omp-rpc 复用 omp 字形（同一品牌二进制，用户裁决）→ 指纹与 omp 逐字相同。
  'omp-rpc': '24a47fcf8ac395a9',
  claude: '28f2999d9f995a7c',
  dsh: 'ee2dbb84f81fb75b',
};

/** 迁移前录制的拱线 / 渐变指纹（JSON 序列化串）。 */
const STOP_FINGERPRINTS = {
  arch: '9beab761876ecd3a',
  agy: '176c4cf56cfdad94',
  omp: 'b457506262c007fe',
  metal: 'cc6954c1f2c01f01',
};

describe('@shared/engineGlyphs 字形数据真源', () => {
  it('键集合 = EngineId 去掉 antigravity（无缺无多）', () => {
    const expected: Array<Exclude<EngineId, 'antigravity'>> = ['codex', 'kimi', 'opencode', 'omp', 'omp-rpc', 'claude', 'dsh'];
    expect([...Object.keys(ENGINE_GLYPH_PATHS)].sort()).toEqual([...expected].sort());
  });

  it('7 个引擎 path 字节未漂移', () => {
    for (const [id, expected] of Object.entries(PATH_FINGERPRINTS)) {
      const d = ENGINE_GLYPH_PATHS[id as EngineGlyphId];
      expect({ id, fp: fingerprint(d) }, `引擎 ${id} 字形漂移：${fingerprint(d)} ≠ ${expected}`).toEqual({ id, fp: expected });
    }
  });

  it('antigravity 拱线 + 三组品牌渐变字节未漂移', () => {
    expect(fingerprint(AGY_ARCH_PATH)).toBe(STOP_FINGERPRINTS.arch);
    expect(fingerprint(JSON.stringify(AGY_STOPS))).toBe(STOP_FINGERPRINTS.agy);
    expect(fingerprint(JSON.stringify(OMP_STOPS))).toBe(STOP_FINGERPRINTS.omp);
    expect(fingerprint(JSON.stringify(METAL_STOPS))).toBe(STOP_FINGERPRINTS.metal);
    for (const stops of [AGY_STOPS, OMP_STOPS, METAL_STOPS]) {
      for (const [offset, color] of stops) {
        expect(offset).toMatch(/^\d+%$/);
        expect(color).toMatch(/^#[0-9a-f]{6}$/i);
      }
    }
  });
});
