/**
 * 引擎版本认证清单 —— 「一键升级只升到验证过的版本」的唯一真源。
 *
 * 认证 = 该版本有真实 wire 录制 + 回放通过（`test/snapshots/<engine>/<version>`
 * 或 recorder 产物）。**没有证据的版本不写进来**；清单为空/缺省的引擎表示
 * 「还没建立认证体系」，升级行为保持原样（不冒充已认证）。
 *
 * 升级流程：新版本出现 → `npm run engine:doctor -- --engine <id>` 录制 + 差异报告
 * → 人工审阅差异 → 把版本加入本清单 → 一键升级才放行。
 */
import type { EngineId } from './types';

/** 已认证版本（精确版本号；不含范围号，避免「范围看起来覆盖」的假认证）。 */
export const ENGINE_CERTIFIED_VERSIONS: Partial<Record<EngineId, readonly string[]>> = {
  dsh: ['0.1.7-rc.2', '0.2.2-rc.1'],
  kimi: ['2.5.0'],
  omp: ['18.14.0'],
};

/** 该引擎的已认证版本列表；未建立认证体系的引擎返回空数组。 */
export function certifiedVersions(engine: EngineId): readonly string[] {
  return ENGINE_CERTIFIED_VERSIONS[engine] ?? [];
}

/**
 * 目标版本是否已认证。
 *   true  = 在清单内；
 *   false = 该引擎有认证清单，但目标版本不在其中、或目标版本未知（升级应默认拒绝）；
 *   undefined = 该引擎尚未建立认证清单（不做额外闸门）。
 *
 * 有清单但 `version === undefined` 必须返回 false，而不是 undefined：原生/PATH 形态
 * 的更新器可能报不出目标版本（kimi delegated、omp check 失败），此时若返回 undefined，
 * 认证闸会把「不知道要升到哪」当成「还没建立认证体系」放行 —— 恰好绕过唯一的证据闸。
 * 这是有意硬阻断：查不到目标版本就不升级，等更新器能给出目标或用户显式点「仍要升级」。
 */
export function isVersionCertified(engine: EngineId, version: string | undefined): boolean | undefined {
  const list = ENGINE_CERTIFIED_VERSIONS[engine];
  if (list === undefined) return undefined;
  if (version === undefined) return false;
  return list.includes(version.trim());
}
