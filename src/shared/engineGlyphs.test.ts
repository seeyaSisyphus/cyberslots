/**
 * @shared/engineGlyphs 真源守门测试：6 个单 path 引擎字形 + pi 官方三色 mark + qoder 官方 Q 标
 * + 品牌渐变逐一比对**迁移前指纹**（FNV-1a 64），并钉死键集合 =
 * EngineId 去掉 pi / qoder（二者走官方多 path 分支，不在单 path 表内）。
 *
 * 契约 478（引擎品牌字形必须使用官方 mark 原样内联）的绑定锚点：本文件把 pi 官方
 * 三色 mark（`logo-auto.svg` 原样）与其余引擎字形逐字节钉死 —— 任何「自绘近似」
 * 替换（例如自绘三腿 π）都会让指纹断言当场变红。
 *
 * 指纹用本地纯函数而非 node:crypto —— src/shared/** 受 check-reuse R2「零平台依赖」门禁约束。
 */

import { describe, expect, it } from 'vitest';

import type { EngineId, EngineMap } from './types';
import { AGY_ARCH_PATH, AGY_STOPS, ENGINE_GLYPH_INK, ENGINE_GLYPH_OPTICAL_SCALES, ENGINE_GLYPH_PATHS, METAL_STOPS, OMP_STOPS, PI_MARK_PATHS, PI_MARK_VIEWBOX, QODER_MARK_PATH, QODER_MARK_STROKE_PATH, QODER_MARK_STROKE_WIDTH, QODER_MARK_VIEWBOX, engineGlyphInkTransform, type EngineGlyphId } from './engineGlyphs';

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

/** 迁移前录制的渐变指纹（JSON 序列化串）。 */
const STOP_FINGERPRINTS = {
  omp: 'b457506262c007fe',
  metal: 'cc6954c1f2c01f01',
};

describe('@shared/engineGlyphs 字形数据真源', () => {
  it('键集合 = EngineId 去掉 pi（无缺无多）', () => {
    const expected: Array<Exclude<EngineId, 'antigravity' | 'pi' | 'qoder'>> = ['codex', 'kimi', 'opencode', 'omp', 'claude', 'dsh'];
    expect([...Object.keys(ENGINE_GLYPH_PATHS)].sort()).toEqual([...expected].sort());
  });

  it('6 个引擎 path 字节未漂移', () => {
    for (const [id, expected] of Object.entries(PATH_FINGERPRINTS)) {
      const d = ENGINE_GLYPH_PATHS[id as EngineGlyphId];
      expect({ id, fp: fingerprint(d) }, `引擎 ${id} 字形漂移：${fingerprint(d)} ≠ ${expected}`).toEqual({ id, fp: expected });
    }
  });

  it('qoder 官方 Q 标字节未漂移（favicon 原样，fill + 描边两条 path）', () => {
    expect(QODER_MARK_VIEWBOX).toBe('0 0 206 206');
    expect(QODER_MARK_STROKE_WIDTH).toBe(3.5);
    expect(fingerprint(QODER_MARK_PATH)).toBe('cc3541bdf7ff4f98');
    expect(fingerprint(QODER_MARK_STROKE_PATH)).toBe('9fc1ef00de4633f9');
  });

  it('Antigravity 官方拱线与品牌渐变色标齐备', () => {
    expect(AGY_ARCH_PATH).toBe('M2.5 20.5C7.75 20.5 7.75 3.5 12 3.5C16.25 3.5 16.25 20.5 21.5 20.5');
    expect(AGY_STOPS).toEqual([['0%', '#e8654f'], ['50%', '#34a853'], ['100%', '#4285f4']]);
  });

  it('pi 官方三色 mark 字节未漂移（logo-auto.svg 原样）', () => {
    expect(PI_MARK_VIEWBOX).toBe('0 0 800 800');
    expect(fingerprint(JSON.stringify(PI_MARK_PATHS))).toBe('51b1afa59f52464f');
    expect(PI_MARK_PATHS.map((p) => p.fill)).toEqual(['#F09082', '#4D9ABF', '#F1BE58']);
    for (const p of PI_MARK_PATHS) expect(p.fill).toMatch(/^#[0-9a-f]{6}$/i);
  });

  it('品牌渐变字节未漂移', () => {
    expect(fingerprint(JSON.stringify(OMP_STOPS))).toBe(STOP_FINGERPRINTS.omp);
    expect(fingerprint(JSON.stringify(METAL_STOPS))).toBe(STOP_FINGERPRINTS.metal);
    for (const stops of [OMP_STOPS, METAL_STOPS]) {
      for (const [offset, color] of stops) {
        expect(offset).toMatch(/^\d+%$/);
        expect(color).toMatch(/^#[0-9a-f]{6}$/i);
      }
    }
  });

  it('光学归一墨迹表：覆盖全部引擎，墨迹落在各自官方视窗内且以 DSH 鲸鱼为基准光学等重', () => {
    // 双端所有图标位置共用一张表：少一个引擎就会出现「其他图标没白边、它还很小」。
    expect(Object.keys(ENGINE_GLYPH_INK).sort()).toEqual(['antigravity', 'claude', 'codex', 'dsh', 'kimi', 'omp', 'opencode', 'pi', 'qoder']);
    expect(Object.keys(ENGINE_GLYPH_OPTICAL_SCALES).sort()).toEqual(['antigravity', 'claude', 'codex', 'dsh', 'kimi', 'omp', 'opencode', 'pi', 'qoder']);
    // DSH 是视觉基准：scale 保持 1.0 原汁原味
    expect(ENGINE_GLYPH_OPTICAL_SCALES.dsh).toBe(1.0);
    const viewBoxes: EngineMap<number> = {
      codex: 24,
      kimi: 24,
      opencode: 24,
      omp: 24,
      claude: 24,
      dsh: 50,
      pi: 800,
      qoder: 206,
      antigravity: 24,
    };
    for (const [id, ink] of Object.entries(ENGINE_GLYPH_INK) as Array<[EngineId, (typeof ENGINE_GLYPH_INK)[EngineId]]>) {
      expect(ink.vb, `${id} 视窗尺寸漂移`).toBe(viewBoxes[id]);
      expect(ink.w).toBeGreaterThan(0);
      expect(ink.h).toBeGreaterThan(0);
      // 墨迹必须完整落在视窗内（负值/越界都说明抄错了包围盒 → 归一后会裁掉字形）。
      expect(ink.x).toBeGreaterThanOrEqual(0);
      expect(ink.y).toBeGreaterThanOrEqual(0);
      expect(ink.x + ink.w).toBeLessThanOrEqual(ink.vb + 0.01);
      expect(ink.y + ink.h).toBeLessThanOrEqual(ink.vb + 0.01);
      // 归一缩放 transform 正常生成且中心严格平移至 (vb/2, vb/2)。
      const t = engineGlyphInkTransform(id);
      expect(t, `${id} 缺少归一 transform`).toBeDefined();
      const scale = Number(/scale\(([^)]+)\)/.exec(t!)![1]);
      expect(Number.isFinite(scale)).toBe(true);
      expect(scale).toBeCloseTo(ENGINE_GLYPH_OPTICAL_SCALES[id], 6);
      // 墨迹中心必须被搬到视窗口中心。
      const [tx, ty] = /translate\(([-\d.e]+) ([-\d.e]+)\)/.exec(t!)!.slice(1).map(Number);
      expect(tx).toBeCloseTo(ink.vb / 2, 6);
      expect(ty).toBeCloseTo(ink.vb / 2, 6);
    }
    // 脏/未知 id 不得抛错（旧行为是图标位置留空）：整树不能因一个脏字段崩掉。
    expect(engineGlyphInkTransform('nope' as EngineId)).toBeUndefined();
  });
});
