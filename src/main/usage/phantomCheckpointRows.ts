/**
 * phantomCheckpointRows — 检查点台账里**幻影行**的读侧排除（唯一实现）。
 *
 * 为什么存在（2026-09-26 用户实报「今天这统计对吗，这个没有这么多用量啊」）：
 * `OmpAdapter.ensureBackgroundTurn()` 此前不开账（`TurnUsageAccumulator.finish()`
 * 只清挂起池、**从不清 `acc`**），后台自发回合的 `snapshotInFlightUsage()` 于是返回
 * **上一个已结算回合**的账；`closeBackgroundTurn()` 的 `turn.ended(background)` 不带
 * usage → `SessionManager.trackUsageCheckpoint` 走快照兜底 → 按 `turn:<新 turnId>`
 * 落一行。turnId 每次递增故键永不复用 → **每来一次后台回合就多一行同一份账的副本**。
 * 实测单会话（`58df2e87`，omp）66 行 / 22.2 亿 token 虚增，占当日全局统计 59%，
 * 把按模型表里 `deepseek-v4.1-flash` 那行抬到 22.43 亿上行（真值约 1.3 亿）。
 *
 * 写路径已修（`ensureBackgroundTurn` 开账，见该处注释），本模块负责**存量行**：
 * 那 66 行已经落盘，写路径修好不会让它们消失。
 *
 * ## 判据（三条同时成立）
 *   1. 该行 `turnId` 已定义；
 *   2. 会话的**权威来源集**里**不存在**同 `turnId` 的行 —— 即它是 lossy 终账
 *      （error/background 收尾、渲染层不出统计行的那类），而非「正常回合的台账残行」
 *      （后者由 `seenRows` / `removeTurns` 负责让位，不归本模块管）；
 *   3. 权威来源集里存在 `turnId` **更小**的行，其五元组
 *      `(input, output, cached, calls, contextUsed)` 与它**逐字段全等** —— 即这份账
 *      是某个**更早真实回合**的副本。
 *
 * 判据 3 取**五元组**而非三元组：`calls` 与 `contextUsed` 是同一回合的独立信号
 * （`calls` = 该回合 API 调用数、`contextUsed` = 该回合请求上下文），带上它们把
 * 「两个不同回合恰好 token 相同」的巧合面压到可忽略。实测在存量数据上五元组与
 * 三元组命中集完全一致（66 行），即精度提升零代价。
 *
 * ## 权威来源集必须含**回退 / 删除台账**（不只是消息文件）
 * 否则用户日后 undo 或删除该会话，真实行沉降到回退/删除台账、消息文件证据消失，
 * 幻影会**死灰复燃**重新入统。这是本设计最容易漏的一条。
 *
 * ## 为什么是「只排除、绝不改写」（指纹安全，勿改）
 * 2026-09-25 全库审计时踩过一次：当时为修上行口径**改写了活行的 `input`**，导致
 * 台账副本与活行的内容指纹（`usage/usageLedger.usageRowFpVariants`）失配 → 副本
 * 对账认不出来 → 同一批调用被计两次（实测 6 行 / 50 万 token）。
 * 本模块**只从聚合结果里剔除、不动任何行的任何字段** —— 指纹对账对象原封不动，
 * 结构上不可能引入失配。且被排除行的值逐字段等于仍存活的真实行，真实消耗继续由
 * 真实行计入，**排除操作不丢账**。
 *
 * ## 幂等
 * 纯函数、每次读取重算、**不落盘**（与 `claude/cumulativeUsageRepair` 的
 * `diffLedgerRows` 同一架构：「读侧常驻修复」，故不需要 `usageRepaired` 式标记自证
 * —— 不改值就无需自证）。判据函数导出，供单测与审计探针共用同一真源。
 *
 * ## 诚实边界
 *   1. 台账**文件**保持不变 —— 直读 `usage-checkpoint-ledger.json` 的审计探针仍会
 *      看到这 66 行，那是预期而非修复失败（统计口径已净化）。
 *   2. 理论假阳（某合法 lossy 回合的五元组恰好全等于更早某真实回合）概率可忽略；
 *      即便误排，方向也是**少计**，与契约 213「只向少计方向容错」同向。
 *   3. **刻意不覆盖** claude 的两对相邻同值行（`d0c944dd` t1/t2、
 *      `f47c3a47` t33/t34）：它们的值在消息文件、回退台账、删除台账里**均无源**，
 *      无法证明是副本还是「该消耗的唯一存证」（`f47c3a47` 那对连 `calls` 都不等：
 *      44 vs 1）。半清不如留证。其成因（`lastUsage` 跨回合回落）已由 `ebcfd77` 修掉，
 *      不会新增；存量约 5,500 万 token 相对 22.2 亿为 2.4%，文档化为已知残留。
 */

import type { UsageRow } from './usageLedger';

/** 权威来源行 —— 判据只需五元组与回合号。 */
export interface AuthoritativeRow {
  turnId?: number;
  input: number;
  output: number;
  cached: number;
  calls: number;
  contextUsed?: number;
}

/** 五元组全等（含 `contextUsed` 的 `undefined` 语义：两边都缺省才算相等）。 */
function sameQuintuple(a: AuthoritativeRow, b: AuthoritativeRow): boolean {
  return (
    a.input === b.input &&
    a.output === b.output &&
    a.cached === b.cached &&
    a.calls === b.calls &&
    a.contextUsed === b.contextUsed
  );
}

/**
 * 单行是否为幻影 —— 导出供单测与审计探针共用同一真源。
 *
 * @param row 待判的检查点台账行
 * @param authoritative 该会话的权威来源行（消息文件 `turn_end` ∪ 回退台账 ∪ 删除台账）
 */
export function isPhantomCheckpointRow(
  row: UsageRow,
  authoritative: readonly AuthoritativeRow[],
): boolean {
  const turnId = row.turnId;
  if (turnId === undefined) return false;
  // 判据 2：同回合号在权威来源里存在 → 这是正常回合的台账残行（让位逻辑归
  // `seenRows` / `removeTurns`），不是幻影。
  for (const a of authoritative) if (a.turnId === turnId) return false;
  // 判据 3：更早的权威行里有五元组全等者 → 本行是它的副本。
  for (const a of authoritative) {
    if (a.turnId === undefined || a.turnId >= turnId) continue;
    if (sameQuintuple(a, row)) return true;
  }
  return false;
}

/**
 * 从检查点台账行里剔除幻影行，返回**新数组**（无命中时返回入参引用）。
 *
 * 调用方须只对**检查点台账**应用本函数 —— 回退/删除台账的行是各自回合的
 * **唯一存证**，排除它们会真丢账。
 */
export function dropPhantomCheckpointRows(
  rows: readonly UsageRow[],
  authoritative: readonly AuthoritativeRow[],
): UsageRow[] {
  if (rows.length === 0 || authoritative.length === 0) return rows as UsageRow[];
  const kept = rows.filter((r) => !isPhantomCheckpointRow(r, authoritative));
  return kept.length === rows.length ? (rows as UsageRow[]) : kept;
}
