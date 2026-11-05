/**
 * engineCliReadings — engineConfigs 快照 → 引擎 CLI 计划层读数的**唯一映射点**。
 *
 * 为什么单独成模块：`engineCliUpdate` 的状态机是统一的，但它只看见「版本号」时
 * 无法区分「没装」与「装了但版本读不出来」，只能落进 `unmanaged` 兜底 —— 于是
 * 同一事实在不同引擎上得到两套文案（pi「未检测到」/ qoder「无法自动升级」）。
 * 这里把快照里明确的安装态一并取出来，计划层据此在 resolver 之前收口。
 *
 * 各引擎快照的 `installed` 口径并不一致，映射必须按真实语义取：
 *   · opencode / dsh / pi / qoder：快照的 installed 是「CLI 可定位」的文件事实；
 *   · omp / claude：installed 来自版本探测（`version !== undefined`），false 可能只是
 *     「装了但起不来」——按契约 336 不得据此判未安装，故只透传 true，false 收敛为未知；
 *   · kimi：`exists` 是 config.toml 存在性（不是 CLI 安装态，严禁据它判未安装），
 *     `kap.installed` 只覆盖 npm 托管入口 —— PATH 形态没探到不能反证「没装」；
 *   · codex：快照没有安装态字段 —— 只在探到版本时给 true，否则保持未知。
 * 新增引擎时必须在这里给出与快照语义一致的映射（`Record<EngineId, …>` 会逼着填）；
 * 漏字段就会退回「靠版本号猜安装态」的旧病。
 *
 * 表驱动而非 switch：契约 311/450 的门禁把 `switch (engine) { case 'x' }` 计为
 * 引擎字面量比较；这里只是「按引擎取快照字段」的形状适配，用 `Record<EngineId, …>`
 * 既保持编译期穷举，又不把引擎名写进比较。
 */

import type { EngineConfigsSnapshot, EngineId } from '@shared/types';

export interface EngineCliPlanReading {
  /** 快照里的当前版本（undefined = 未探到）。 */
  version?: string;
  /** 明确的安装态：false = 确认没有该 CLI；undefined = 未知（不得据此判未安装）。 */
  installed?: boolean;
}

type ReadingGetter = (snap: EngineConfigsSnapshot) => EngineCliPlanReading;

/** 单引擎读取器。`installed: false` 必须是**可信的「没有」**，不能是「探测失败」。 */
const READING_GETTERS: Record<EngineId, ReadingGetter> = {
  kimi: (snap) => ({
    version: snap.kimi.version,
    // 配置存在 ≠ CLI 存在；kap.installed 只覆盖 npm 托管入口，PATH 形态没探到
    // 不能反证「没装」——故只在确知 true 时给 true，否则保持未知。
    installed:
      snap.kimi.version !== undefined || snap.kimi.kap?.installed === true
        ? true
        : undefined,
  }),
  codex: (snap) => ({
    version: snap.codex.version,
    // 快照没有安装态字段：只在探到版本时给 true，否则未知。
    installed: snap.codex.version !== undefined ? true : undefined,
  }),
  opencode: (snap) => ({ version: snap.opencode.version, installed: snap.opencode.installed }),
  omp: (snap) => ({
    version: snap['omp'].version,
    // omp 的 installed 是「CLI 能起并报出版本」，不是「文件存在」：版本探测失败
    // （Bun 版本门 / 瞬时超时）会把装着的那份判成 false。按契约 336「装了但起不来
    // 不得写成未安装」，只在确知 true 时透传，false 收敛为未知。
    installed: snap['omp'].installed ? true : undefined,
  }),
  claude: (snap) => ({
    version: snap.claude.version,
    // 同 omp：installed 来自版本探测，false 可能是「装了但起不来」。
    installed: snap.claude.installed ? true : undefined,
  }),
  dsh: (snap) => ({ version: snap.dsh?.version, installed: snap.dsh?.installed }),
  pi: (snap) => ({ version: snap.pi.version, installed: snap.pi.installed }),
  qoder: (snap) => ({ version: snap.qoder.version, installed: snap.qoder.installed }),
};

/** 单引擎映射。 */
export function engineCliReadingFromSnapshot(
  snap: EngineConfigsSnapshot,
  engine: EngineId,
): EngineCliPlanReading {
  return READING_GETTERS[engine](snap);
}

/** 全引擎映射。`Record<EngineId, …>` 是编译期穷举：新增引擎漏登记会 typecheck 红。 */
export function engineCliReadingsFromSnapshot(
  snap: EngineConfigsSnapshot,
): Record<EngineId, EngineCliPlanReading> {
  const out = {} as Record<EngineId, EngineCliPlanReading>;
  for (const engine of Object.keys(READING_GETTERS) as EngineId[]) {
    out[engine] = READING_GETTERS[engine](snap);
  }
  return out;
}
