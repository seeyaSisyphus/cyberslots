/**
 * raceChainError — 赛马阶段链的失败分类与重试判据（纯叶子模块，契约 448）。
 *
 * 为什么单独成模块：同一套判据被两条通道共用 —— `runTurnWithRetry` 决定
 * 「这个回合错误要不要自动重试」，`safe` 决定「这条阶段链错误落哪种收尾」。
 * 两处若各自内联 `includes`，改一处漏一处就会让「用户中止」被当成瞬时故障
 * 重发 prompt（对被叫停的回合重发是灾难）。
 *
 * **判据顺序是契约**（从用户意图到基础设施，命中即停）：
 *   1. userStopped / cancelled / interrupted / superseded —— 用户主动中止 / 打断 / 被主动唤醒
 *      （剔除选手、重跑规划、换引擎弃用旧会话）。不自动重试。
 *      `USER_STOP_FLAG` 是「泳道 ■ / 单角色停止」的显式标记：它必须与
 *      「应用重启打断」区分开（后者只置 interrupted，不写这条 error 文案）。
 *   2. AUTOMATED_PROMPT_BLOCKED —— 自动化输入安全门拦截（会话停在审批/提问或
 *      仍在跑）。这不是瞬时故障：重试只会再次被拦，直接上报，由用户处理审批后
 *      手动重跑阶段。
 *   3. quotaExhausted 哨兵 —— 额度耗尽。重发必撞同一没额度账号（2026-08 实测
 *      1.5s 内重发即再失败）；复活交给渲染层切号后的 retryRacer 精确补跑。
 *   其余可重试。
 *
 * 顺序不可调换：一条消息同时命中多个判据时，必须归「最贴近用户意图」的那个
 * （例：用户叫停的回合里引擎同时报额度耗尽 → user-abort，不得交给切号复活）。
 *
 * 叶子纪律：只依赖 `@shared/types` 的 `AUTOMATED_PROMPT_BLOCKED`，不 import
 * electron / SessionManager / 具体引擎适配器。
 */

import { AUTOMATED_PROMPT_BLOCKED } from '@shared/types';

/** runTurn 拒绝错误里的额度耗尽哨兵：嵌在 message 里传给 runTurnWithRetry
 *  （Error 无自定义字段，避免靠英文文案匹配）。 */
export const QUOTA_FLAG = ' [quotaExhausted]';
/** 用户手动停止单角色回合（泳道 ■ / race.stopRole）：不是故障、也不是应用重启。
 *  safe 据此落「已手动停止」文案而不是「异常结束（cancelled）」或重启横幅。 */
export const USER_STOP_FLAG = ' [userStopped]';
/** 执行者拒绝全部审计意见的哨兵：safe 据此按"待人工介入"处理而不是普通错误。 */
export const REJECT_ALL_FLAG = ' [builderRejectedAll]';
/** 审计员连续未产出可执行裁决（无 VERDICT 行，或有裁决行但零可修条目）：
 *  safe 据此按"待人工介入"处理而不是普通错误。 */
export const AUDIT_STALL_FLAG = ' [auditStalled]';

/** 首条指令确定未送达引擎：自动重试必须重发原任务，不能只发「继续」。 */
export class RaceNotDeliveredError extends Error {
  constructor(message: string, readonly reason?: 'aborted' | 'superseded') {
    super(message);
  }
}
export function isNotDeliveredError(err: unknown): err is RaceNotDeliveredError {
  return err instanceof RaceNotDeliveredError;
}

/** 阶段链失败类别（只服务宿主分支，不直接上屏；文案仍由宿主决定）。 */
export type RaceChainFailure =
  | 'user-abort'
  | 'automated-blocked'
  | 'quota'
  | 'builder-rejected-all'
  | 'audit-stalled'
  | 'generic';

/** 取错误正文：Error 取 message，其余 String()（与抽取前的内联口径一致）。 */
function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 额度哨兵只认 Error.message（与抽取前 quotaErr 的口径一致：非 Error 的
 *  字符串化对象不参与，避免 toString 里的同名字样误判）。 */
function isQuotaExhausted(err: unknown, msg: string): boolean {
  return err instanceof Error && msg.includes(QUOTA_FLAG);
}

/** 该回合错误是否值得自动重试（判据与顺序见文件头）。 */
export function shouldRetryTurnError(err: unknown): boolean {
  const msg = messageOf(err);
  if (msg.includes(USER_STOP_FLAG)) return false;
  if (isNotDeliveredError(err) && (err.reason === 'aborted' || err.reason === 'superseded')) return false;
  if (msg.includes('cancelled') || msg.includes('interrupted') || msg.includes('superseded')) return false;
  if (msg.includes(AUTOMATED_PROMPT_BLOCKED)) return false;
  if (isQuotaExhausted(err, msg)) return false;
  return true;
}

/** 阶段链失败分类（判据顺序与 {@link shouldRetryTurnError} 同源，命中即停）。
 *
 *  `user-abort` 内部不再细分静默语义：宿主只有 `superseded` 是静默退场；
 *  `cancelled`/`interrupted` 是引擎侧回合异常收束、链已死，仍须落错误横幅给出
 *  「重试当前阶段」入口（口径留在 safe）。 */
export function classifyChainFailure(err: unknown): RaceChainFailure {
  const msg = messageOf(err);
  if (msg.includes(USER_STOP_FLAG)) return 'user-abort';
  if (msg.includes('cancelled') || msg.includes('interrupted') || msg.includes('superseded')) return 'user-abort';
  if (msg.includes(AUTOMATED_PROMPT_BLOCKED)) return 'automated-blocked';
  if (isQuotaExhausted(err, msg)) return 'quota';
  if (msg.includes(REJECT_ALL_FLAG)) return 'builder-rejected-all';
  if (msg.includes(AUDIT_STALL_FLAG)) return 'audit-stalled';
  return 'generic';
}
