/**
 * @shared/engineGlyphs 真源守门测试：6 个单 path 引擎字形 + pi 官方三色 mark
 * + 3 组渐变 + 拱线逐一比对**迁移前指纹**（FNV-1a 64），并钉死键集合 =
 * EngineId 去掉 antigravity / pi（antigravity 走 AGY_ARCH_PATH 的 stroke 分支，
 * pi 走 PI_MARK_PATHS 的多 path 分支，均不在单 path 表内）。
 *
 * 契约 478（引擎品牌字形必须使用官方 mark 原样内联）的绑定锚点：本文件把 pi 官方
 * 三色 mark（`logo-auto.svg` 原样）与其余引擎字形逐字节钉死 —— 任何「自绘近似」
 * 替换（例如自绘三腿 π）都会让指纹断言当场变红。
 *
 * 指纹用本地纯函数而非 node:crypto —— src/shared/** 受 check-reuse R2「零平台依赖」门禁约束。
 */

import { describe, expect, it } from 'vitest';

import type { EngineId } from './types';
import { AGY_ARCH_PATH, AGY_STOPS, ENGINE_GLYPH_PATHS, METAL_STOPS, OMP_STOPS, PI_MARK_PATHS, PI_MARK_VIEWBOX, type EngineGlyphId } from './engineGlyphs';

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
  'omp': '24a47fcf8ac395a9',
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
  it('键集合 = EngineId 去掉 antigravity / pi（无缺无多）', () => {
    const expected: Array<Exclude<EngineId, 'antigravity' | 'pi'>> = ['codex', 'kimi', 'opencode', 'omp', 'claude', 'dsh'];
    expect([...Object.keys(ENGINE_GLYPH_PATHS)].sort()).toEqual([...expected].sort());
  });

  it('6 个引擎 path 字节未漂移', () => {
    for (const [id, expected] of Object.entries(PATH_FINGERPRINTS)) {
      const d = ENGINE_GLYPH_PATHS[id as EngineGlyphId];
      expect({ id, fp: fingerprint(d) }, `引擎 ${id} 字形漂移：${fingerprint(d)} ≠ ${expected}`).toEqual({ id, fp: expected });
    }
  });

  it('pi 官方三色 mark 字节未漂移（logo-auto.svg 原样）', () => {
    expect(PI_MARK_VIEWBOX).toBe('0 0 800 800');
    expect(fingerprint(JSON.stringify(PI_MARK_PATHS))).toBe('51b1afa59f52464f');
    expect(PI_MARK_PATHS.map((p) => p.fill)).toEqual(['#F09082', '#4D9ABF', '#F1BE58']);
    for (const p of PI_MARK_PATHS) expect(p.fill).toMatch(/^#[0-9a-f]{6}$/i);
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
