/**
 * engineTiers — 引擎档位（Tier）声明：每个引擎承诺对齐到什么程度。
 *
 * 档位语义（用户已拍板）：
 *   · **T1 = 全功能对齐承诺**：claude / codex / kimi / omp / dsh / antigravity。
 *     新特性、能力面、场景覆盖按「全功能」要求对齐，缺项必须显式补或说明。
 *   · **T2 = 核心面**：opencode / pi / qoder。只承诺核心对话/工具闭环；
 *     外围能力面允许显式 `unsupported`（仍须表态，不得静默漏配）。
 *
 * 本轮范围（重要）：
 *   **只落「档位声明 + 一致性门禁」**——不改 `engineParity` 矩阵语义、不放宽
 *   `engineParity.guard`、不豁免任何 `native` 义务。「T1 必须全覆盖 / T2 允许缺格」
 *   这类**场景与能力覆盖门禁随 G2**，届时以本表为输入实现；在那之前，parity 矩阵
 *   仍按契约 200 的「缺格必红」执行。
 *
 * 为什么是 `Record<EngineId, EngineTier>` 而不是 `Partial`：
 *   档位是**表态税**的一部分。新增 `EngineId` 而不在这里写档位 = typecheck 直接红；
 *   用 `Partial` / 手写引擎数组会让「漏配」静默滑进默认档，正是契约 200 禁止的形态。
 */
import type { EngineId } from './types';

/** 档位：1 = 全功能对齐承诺；2 = 核心面。 */
export type EngineTier = 1 | 2;

/**
 * 引擎 → 档位（显式穷举，缺一即编译期红）。
 *
 * 运行期同时冻结：档位是门禁输入，不允许运行期改写。
 */
export const ENGINE_TIER: Record<EngineId, EngineTier> = Object.freeze({
  claude: 1,
  codex: 1,
  kimi: 1,
  omp: 1,
  dsh: 1,
  antigravity: 1,
  opencode: 2,
  pi: 2,
  qoder: 2,
});

/** 该引擎的档位。表是完整 `Record`，不存在「未登记」返回值。 */
export function tierOf(engine: EngineId): EngineTier {
  return ENGINE_TIER[engine];
}

/** 字符串是否为已声明的 `EngineId`（仅用于从 `Object.keys` 收窄，不另建清单）。 */
function isEngineId(value: string): value is EngineId {
  return Object.prototype.hasOwnProperty.call(ENGINE_TIER, value);
}

/**
 * 指定档位的引擎列表（按表内声明顺序，返回新数组，调用方可安全排序/修改）。
 *
 * 不手写第二份引擎数组：键集只从 `ENGINE_TIER` 派生，避免两处清单漂移。
 */
export function enginesByTier(tier: EngineTier): EngineId[] {
  return Object.keys(ENGINE_TIER).filter(
    (engine): engine is EngineId => isEngineId(engine) && ENGINE_TIER[engine] === tier,
  );
}
