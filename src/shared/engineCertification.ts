/**
 * 引擎版本认证清单 —— 「一键升级只升到验证过的版本」的唯一真源。
 *
 * 认证 = 该版本有真实 wire 录制 + 回放通过 + `engineVersionSource:'probe'` 的
 * 可核对台账条目（`scripts/engine-certification-ledger.json`）。**没有 probe 证据的
 * 版本不写进来**；清单里保留引擎键但为空数组，表示「已建立认证体系、当前没有任何
 * 版本通过认证」—— 认证闸仍然生效，一键升级默认拒绝，直到 promote 产出 probe 证据。
 *
 * 升级流程：新版本出现 → `npm run engine:doctor -- --engine <id>` 录制 + 差异报告
 * → 人工审阅差异 → `node scripts/engine-evidence.mjs` promote → 把版本加入本清单。
 */
import type { EngineId } from './types';

/**
 * 已认证版本（精确版本号；不含范围号，避免「范围看起来覆盖」的假认证）。
 *
 * 认证 ≠ 只写一个版本号：每个进入本清单的 `(engine, version)` 必须在
 * `scripts/engine-certification-ledger.json` 有可核对的 live 条目 ——
 *   · `scenarios[]` 的每个场景仍有 `snapshot.json.source === 'recorded'` 的现场证据，
 *     且 `engineVersion` 与条目一致；
 *   · `evidenceSha256` 与现场 `wire.jsonl` / `expected.json` / `snapshot.json`
 *     三件套重算一致（只改版本声明或回放真值锚都必须被发现）；
 *   · `engineVersionSource === 'probe'`（`flag` / `legacy-unknown` / `unknown` 不可支撑认证）；
 *   · `evidenceStatus === 'live'`（`superseded` / `evicted` 不再支撑认证）。
 *
 * 当前内容来自 recorder 写入 `engineVersionSource` 之后的**真实重录**：dsh 0.2.2-rc.1 /
 * kimi 2.5.2 / omp 18.18.6 各有六场景 `probe` 证据与台账条目。dsh 的 0.1.7-rc.2 三份
 * 早期夹具仍留在 `test/snapshots/dsh`（legacy-unknown），可回放但**不**支撑认证 ——
 * 这正是「证据来源」与「认证清单」分开的原因。
 *
 * 本清单只回答「哪些版本允许一键升级」，它自身不是证据；证据校验见
 * `test/engineCertification.snapshots.test.ts`。
 */
export const ENGINE_CERTIFIED_VERSIONS: Partial<Record<EngineId, readonly string[]>> = {
  dsh: ['0.2.2-rc.1'],
  kimi: ['2.5.2'],
  omp: ['18.18.6'],
};

/**
 * 该引擎的认证清单；**未建立认证体系**返回 undefined，已建立但暂无认证版本返回 []。
 * 认证闸必须用本函数而不是 `certifiedVersions().length > 0`：后者把「有体系、零证据」
 * 与「没有体系」混为一谈，会让空清单引擎被无条件放行。
 */
export function certifiedVersionList(engine: EngineId): readonly string[] | undefined {
  return ENGINE_CERTIFIED_VERSIONS[engine];
}

/** 该引擎的已认证版本列表；未建立认证体系的引擎返回空数组。 */
export function certifiedVersions(engine: EngineId): readonly string[] {
  return ENGINE_CERTIFIED_VERSIONS[engine] ?? [];
}

/**
 * 目标版本是否已认证。
 *
 * 本函数只读静态清单，不读台账/证据；「清单里有」不等于「证据仍可核对」——
 * 后者由 `test/engineCertification.snapshots.test.ts` 对
 * `scripts/engine-certification-ledger.json` 做门禁。这里保留三态语义不变：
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
