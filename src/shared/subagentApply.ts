import type { EngineId } from './types';

/**
 * 子代理配置「生效进度」的跨端单一真源（主进程 / 桌面渲染层 / 手机端共用）。
 *
 * 状态本身由 SessionManager 计算（见 shared/types.ts 的 SubagentApplyStatus），
 * 这里只承载**跨进程载荷的消毒与状态迁移规则** —— 三端各写一份必然漂移：
 * 「什么时候算已生效」（排队→归零才提示）与「什么算非法载荷」是最容易被抄错的
 * 两处，桌面与手机都从这里取。
 */

/** 主进程 → 客户端的事件名：每次状态变化单推送一条。 */
export const SUBAGENT_APPLY_EVENT = 'subagent.applyStatus';

/** 客户端 → 主进程的快照方法名：连接 / 回前台时拉全量。
 *  实时事件只覆盖在线窗口，断线期间的 pending→0 或新排队都补不回来 —— 不拉快照
 *  就会把旧状态永远挂在设置页上。命名跟随既有 `<域>.<动词>`（如 session.getRuntime）。 */
export const SUBAGENT_APPLY_RPC = 'subagent.getApplyStatus';

/**
 * 生效状态的结构面，engine 放宽为 string 并留出默认类型参数：
 * 桌面用 `EngineId` 联合，手机端协议里 EngineId 是 string 别名（跨进程值不做
 * 类型收窄）—— 放宽后两端才能共用同一份消毒/迁移实现，而不是各抄一份。
 */
export interface SubagentApplyStatusLike<E extends string = string> {
  engine: E;
  /** 仍在执行中、挂起后尚未让配置生效的会话数。0 = 已生效。 */
  pending: number;
  /** 共享 server 引擎「写不进对方进程」/「清不掉残留」：
   *  pending 已清零但并未应用 —— 据此改提示，且绝不提示「已生效」。 */
  degraded?: boolean;
  /** 降级成因（两端据此给不同文案）。旧桌面不带此字段 → 按 external 兜底展示。 */
  degradedReason?: 'external' | 'residual';
  /** **最近一次下发的证据档**（主进程 SSOT）：ack = 引擎回执（确认生效）；
   *  assumed = 回执超时/被拒，只算已投递 —— 面板据此区分「确认生效」与「按投递处理」。
   *  与 pending/degraded 正交：pending=0 也可能带 evidence（下发已完成，仅记证据）。 */
  evidence?: 'ack' | 'assumed';
  /** 本次变更为回合前恢复原生效配置（引擎未重启切换）：pending 归零时不得误报「已应用/已重启」。 */
  reverted?: boolean;
}

/** 跨进程载荷消毒：字段漂移（旧桌面缺 degraded / 新桌面多字段）时不崩，
 *  也不把非法值渲染成假状态。非法即丢弃（返回 null），调用方保持原状。 */
export function normalizeSubagentApplyStatus<E extends string = EngineId>(
  raw: unknown,
): SubagentApplyStatusLike<E> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.engine !== 'string' || !r.engine) return null;
  const pending = r.pending;
  if (typeof pending !== 'number' || !Number.isFinite(pending) || pending < 0) return null;
  const status: SubagentApplyStatusLike<E> = { engine: r.engine as E, pending: Math.floor(pending) };
  if (r.degraded === true) {
    status.degraded = true;
    // 成因非法/缺席（旧桌面只发 degraded）→ 不猜：留给展示层按 external 兜底，
    // 至少不会把「写不进去」谎报成「已生效」。
    if (r.degradedReason === 'external' || r.degradedReason === 'residual') status.degradedReason = r.degradedReason;
  }
  if (r.evidence === 'ack' || r.evidence === 'assumed') status.evidence = r.evidence;
  if (r.reverted === true) status.reverted = true;
  return status;
}

/** 单引擎状态并入「引擎 → 状态」表：pending=0 且非降级 = 该引擎无待生效 → 删键，
 *  不残留假状态（消费方据此判断是否渲染状态行）。返回新表，不改入参。 */
export function mergeSubagentApplyStatus<E extends string>(
  map: Readonly<Record<string, SubagentApplyStatusLike<E>>>,
  status: SubagentApplyStatusLike<E>,
): Record<string, SubagentApplyStatusLike<E>> {
  const next = { ...map };
  if (status.pending > 0 || status.degraded === true) next[status.engine] = status;
  else delete next[status.engine];
  return next;
}

/** 全量快照 → 表（整表替换语义）：快照里 pending=0 的引擎同样清掉。
 *  与增量合并分开命名，是因为两者语义不同 —— 增量绝不能删别的引擎。 */
export function replaceSubagentApplyStatus<E extends string>(
  list: ReadonlyArray<SubagentApplyStatusLike<E>>,
): Record<string, SubagentApplyStatusLike<E>> {
  let out: Record<string, SubagentApplyStatusLike<E>> = {};
  for (const s of list) out = mergeSubagentApplyStatus(out, s);
  return out;
}

/** 是否有值得展示的生效状态（排队中 / 未应用）。全端状态行「显示与否」的单一判据：
 *  空闲时改动本就立即生效，无事发生就不该占一行。 */
export function hasSubagentApplyNotice(status: SubagentApplyStatusLike | undefined): boolean {
  return !!status && (status.pending > 0 || status.degraded === true);
}

/** 是否该弹「已生效」轻反馈：只有「此前确实在排队 → 现在归零、非降级、非回退且非未回执（assumed）」才算落地。
 *  空闲时改动本就立即生效（没见过排队），不弹；降级（外部实例接管、根本写不进去）、
 *  reverted（回合前已恢复原配置，引擎未重启）或 assumed（initialize 回执被拒/超时，无法确认写入）
 *  绝不能弹 —— 避免误报已生效。 */
export function shouldAnnounceSubagentApply(prevPending: number, next: SubagentApplyStatusLike): boolean {
  return (
    prevPending > 0 &&
    next.pending === 0 &&
    next.degraded !== true &&
    next.reverted !== true &&
    next.evidence !== 'assumed'
  );
}
