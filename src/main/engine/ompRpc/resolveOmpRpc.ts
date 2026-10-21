/**
 * resolveOmpRpc — 「Oh My Pi RPC」引擎（内部 id `omp-rpc`）的 CLI 解析薄包装与身份。
 *
 * **薄包装，不做第二份实现**（技能红线 11 / 契约 202「公共件提取的收口」）；
 * 与 oh-my-pi 共享件**同一批解析/探测/目录函数** —— 故这里只是
 * `../ompShared/resolveOmp` 的再导出，绝不复制粘贴语义（禁半迁移）。共享件是
 * 本程序对 oh-my-pi 的唯一接入实现（ACP 壳已移除）。
 *
 * 何时需要真抽取：若 omp-rpc 需要对解析语义做**任何**偏离（例如另一套安装形态、
 * 另一条版本探测命令），必须把差异**收进 `../ompShared/resolveOmp` 并让两处同用**
 * （参数化注入，见 SKILL「差异三分类」），不得在本地 fork 一份。
 *
 * ⚠ 引擎身份常量（下详）是本文件**唯一**新增的东西，不含任何解析逻辑。
 */

export {
  resolveOmpCli,
  ompSpawnEnv,
  findOmpBinary,
  readOmpSnapshot,
  readOmpSnapshotAsync,
  fetchOmpCatalog,
  fetchOmpCatalogCached,
} from '../ompShared/resolveOmp';
export type { OmpSpawnSpec, OmpInstallType } from '../ompShared/resolveOmp';

import type { CompatAuditKind, EngineId } from '@shared/types';

import { compatAudit } from '../compatAudit';

/**
 * 引擎身份 = `'omp-rpc'`（永久稳定，进会话元数据/设置/赛马角色，永不变更 ——
 * 展示名「Oh My Pi RPC」的单点改名才不牵动数据迁移，见 plan §A）。
 *
 * P2b 落地后 `EngineId` 联合已含 `'omp-rpc'`：本常量是直接字面量，全目录唯一的
 * 身份定义点（不再需要类型收窄 —— 那只是 P1 先行时的临时手段）。
 */
export const OMP_RPC_ENGINE_ID: EngineId = 'omp-rpc';

/**
 * 降级 / 未知帧 / 解析失败的统一记账入口（技能红线 1「禁静默吞错」的记账半边）
 * —— 只是把引擎身份注入 `compatAudit.record` 的单点包装，**不吞错、不改语义**。
 * 所有「优雅降级」点必须经此记账；「本来就不该发生」的解析失败一律改抛真实错误。
 */
export function ompRpcAudit(kind: CompatAuditKind, detail: string, raw?: unknown): void {
  compatAudit.record(OMP_RPC_ENGINE_ID, kind, detail, raw);
}
