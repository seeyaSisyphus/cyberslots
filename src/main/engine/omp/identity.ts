/**
 * identity — 「Oh My Pi」引擎（内部 id `omp`）的身份常量 + CLI 解析门面。
 *
 * **薄包装，不做第二份实现**（技能红线 11 / 契约 202「公共件提取的收口」）；
 * 解析/探测/目录函数全部来自 `../ompShared/resolveOmp`，这里只做再导出，绝不
 * 复制粘贴语义（禁半迁移）。共享件是本程序对 oh-my-pi 的唯一接入实现。
 *
 * 何时需要真抽取：若 omp 需要对解析语义做**任何**偏离（例如另一套安装形态、
 * 另一条版本探测命令），必须把差异**收进 `../ompShared/resolveOmp` 并让两处同用**
 * （参数化注入，见 SKILL「差异三分类」），不得在本地 fork 一份。
 *
 * ⚠ 引擎身份常量（下详）是本文件**唯一**新增的东西，不含任何解析逻辑。
 */

export {
  resolveOmpCli,
  ompSpawnEnv,
  ompSpawnEnvAsync,
  findOmpBinary,
  readOmpSnapshot,
  readOmpSnapshotAsync,
  fetchOmpCatalog,
  fetchOmpCatalogCached,
  peekOmpCatalogCached,
} from '../ompShared/resolveOmp';
export type { OmpSpawnSpec, OmpInstallType } from '../ompShared/resolveOmp';

import type { CompatAuditKind, EngineId } from '@shared/types';

import { compatAudit } from '../compatAudit';

/**
 * 引擎身份 = `'omp'`（永久稳定，进会话元数据/设置/赛马角色/远端协议）。
 *
 * 2026-10-21 由 `'omp-rpc'` 正名而来：oh-my-pi 只剩这一条协议壳，展示名同步改回
 * 「Oh My Pi」；旧值只作为存量数据/旧客户端的兼容别名，见
 * `@shared/types` 的 `LEGACY_ENGINE_ID_OMP_RPC` 与 `normalizeEngineId`。
 * 本常量是全目录唯一的身份定义点。
 */
export const OMP_ENGINE_ID: EngineId = 'omp';

/**
 * 降级 / 未知帧 / 解析失败的统一记账入口（技能红线 1「禁静默吞错」的记账半边）
 * —— 只是把引擎身份注入 `compatAudit.record` 的单点包装，**不吞错、不改语义**。
 * 所有「优雅降级」点必须经此记账；「本来就不该发生」的解析失败一律改抛真实错误。
 */
export function ompAudit(kind: CompatAuditKind, detail: string, raw?: unknown): void {
  compatAudit.record(OMP_ENGINE_ID, kind, detail, raw);
}
