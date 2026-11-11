import { describe, expect, it } from 'vitest';

import { DOCTOR_ENGINES } from '../scripts/engine-doctor.mjs';
// 录制器把「已登记引擎名」导出为 `ENGINE_NAMES`（注册表的唯一真源）；本门禁按语义
// 别名为 RECORDER_ENGINES —— 不另建第二份引擎清单。
import { ENGINE_NAMES as RECORDER_ENGINES } from '../scripts/engine-wire-recorder.mjs';
import { ENGINE_CAPABILITIES } from '../src/shared/engineCapabilities';
import { ENGINE_TIER, enginesByTier, tierOf, type EngineTier } from '../src/shared/engineTiers';

/**
 * 引擎档位一致性门禁（Tier）。
 *
 * 本门禁只守「档位声明」本身，不碰 `engineParity` 矩阵语义：
 *   · 契约 200 的「缺格必红」原样保留（本轮不按档位放过任何矩阵格）；
 *   · 场景/能力覆盖门禁随 G2，届时以 `ENGINE_TIER` 为输入另立门禁。
 *
 * 三道断言：
 *   ① 9 个引擎全部有档位（键集 ≡ `ENGINE_CAPABILITIES` 的 `EngineId` 穷举）；
 *   ② T1 必须都是具备「有意义认证/录制能力」的引擎
 *      （⊆ `DOCTOR_ENGINES` ∪ `RECORDER_ENGINES`）；
 *   ③ 反转/缺失档位时谓词真的会抓到（用改表副本断言，不是恒真断言）。
 *
 * 为什么用副本而不是直接改 `ENGINE_TIER`：表是模块级冻结常量，门禁要证明的是
 * 「谓词能识别坏表」，而不是「当前表恰好是好的」。
 */

const CANONICAL_ENGINES: string[] = Object.keys(ENGINE_CAPABILITIES).sort();

type TierTable = Record<string, EngineTier>;

/** 录制 / 体检能力并集 —— T1 的「有意义认证/录制能力」判据。 */
const RECORDED_OR_DOCTORED = new Set<string>([...RECORDER_ENGINES, ...DOCTOR_ENGINES]);

/** 表里缺哪些引擎（以 `EngineId` 穷举为全集）。 */
function missingTierEngines(table: TierTable): string[] {
  return CANONICAL_ENGINES.filter((engine) => !(engine in table));
}

/** T1 里哪些引擎没有 doctor/recorder 证据能力（应为空）。 */
function tierCapabilityGaps(table: TierTable): string[] {
  return Object.entries(table)
    .filter(([engine, tier]) => tier === 1 && !RECORDED_OR_DOCTORED.has(engine))
    .map(([engine]) => engine)
    .sort();
}

/** 把两条规则合成一个可抛错的门禁（只为证明「坏表真的会红」）。 */
function assertTierTable(table: TierTable): void {
  const missing = missingTierEngines(table);
  if (missing.length > 0) throw new Error(`档位表缺引擎：${missing.join(', ')}`);
  const gaps = tierCapabilityGaps(table);
  if (gaps.length > 0) {
    throw new Error(`T1 引擎缺少 doctor/recorder 认证或录制能力：${gaps.join(', ')}`);
  }
}

describe('引擎档位一致性门禁', () => {
  it('① 9 个引擎全部有档位，键集与能力表（EngineId 穷举）一致', () => {
    expect(CANONICAL_ENGINES).toHaveLength(9);
    expect(Object.keys(ENGINE_TIER).sort()).toEqual(CANONICAL_ENGINES);
    expect(missingTierEngines(ENGINE_TIER)).toEqual([]);
  });

  it('① T1 = claude/codex/kimi/omp/dsh/antigravity，T2 = opencode/pi/qoder', () => {
    expect([...enginesByTier(1)].sort()).toEqual(['antigravity', 'claude', 'codex', 'dsh', 'kimi', 'omp']);
    expect([...enginesByTier(2)].sort()).toEqual(['opencode', 'pi', 'qoder']);
    for (const engine of [...enginesByTier(1), ...enginesByTier(2)]) {
      expect(tierOf(engine), `${engine} 的 tierOf 与表不一致`).toBe(ENGINE_TIER[engine]);
    }
  });

  it('② T1 ⊆ DOCTOR_ENGINES ∪ RECORDER_ENGINES（有意义认证/录制能力）', () => {
    // 先钉住两个来源本身不是空集：空集会把这个条件变成恒真。
    expect(DOCTOR_ENGINES.length).toBeGreaterThan(0);
    expect(RECORDER_ENGINES.length).toBeGreaterThan(0);

    for (const engine of enginesByTier(1)) {
      expect(
        RECORDED_OR_DOCTORED.has(engine),
        `${engine} 是 T1，但既不在 DOCTOR_ENGINES（${DOCTOR_ENGINES.join(', ')}）也不在 RECORDER_ENGINES（${RECORDER_ENGINES.join(', ')}）`,
      ).toBe(true);
    }
    expect(tierCapabilityGaps(ENGINE_TIER)).toEqual([]);
  });

  it('③ 反转档位后门禁真会红（豁免来自表，不是写死引擎名）', () => {
    const reversed: TierTable = Object.fromEntries(
      Object.entries(ENGINE_TIER).map(([engine, tier]): [string, EngineTier] => [engine, tier === 1 ? 2 : 1]),
    );

    // 反转后原 T2 成为 T1；其中**没有 doctor/recorder 证据能力**的必须被抓。
    // 期望值由证据集合派生，不写死引擎名 —— 录制器会把新引擎纳入登记（2026-11-12：
    // pi / opencode 已进 RECORDER_ENGINES），写死名单会让这条反例变成假红。
    const expectedGaps = [...enginesByTier(2)].filter((engine) => !RECORDED_OR_DOCTORED.has(engine)).sort();
    expect(
      expectedGaps.length,
      '录制/体检证据已覆盖全部 T2 引擎：这条反例失去区分度，请改用合成引擎名构造缺口',
    ).toBeGreaterThan(0);
    expect(tierCapabilityGaps(reversed)).toEqual(expectedGaps);
    expect(() => assertTierTable(reversed)).toThrow(new RegExp(expectedGaps[0]!));

    // 合成一个没有任何证据能力的引擎名：证明缺口判据认的是「表里的 T1」而不是真引擎。
    const synthetic = { ...ENGINE_TIER, ghost: 1 } as TierTable;
    expect(tierCapabilityGaps(synthetic)).toEqual(['ghost']);
    expect(() => assertTierTable(synthetic)).toThrow(/ghost/);

    // 同一谓词对真实表必须放行（否则就会变成恒红，同样失去区分度）。
    expect(tierCapabilityGaps(ENGINE_TIER)).toEqual([]);
    expect(() => assertTierTable(ENGINE_TIER)).not.toThrow();
  });

  it('③ 任缺一档都会被门禁抓出（缺档不允许）', () => {
    const withoutKimi: TierTable = { ...ENGINE_TIER };
    delete withoutKimi.kimi;
    expect(missingTierEngines(withoutKimi)).toEqual(['kimi']);
    expect(() => assertTierTable(withoutKimi)).toThrow(/缺引擎：kimi/);

    // T2 缺档同样不允许：档位表没有「不写就是默认」这一档。
    const withoutQoder: TierTable = { ...ENGINE_TIER };
    delete withoutQoder.qoder;
    expect(missingTierEngines(withoutQoder)).toEqual(['qoder']);
    expect(() => assertTierTable(withoutQoder)).toThrow(/缺引擎：qoder/);
  });

  it('档位表运行期冻结（门禁输入不可被就地改写）', () => {
    expect(Object.isFrozen(ENGINE_TIER)).toBe(true);
  });
});
