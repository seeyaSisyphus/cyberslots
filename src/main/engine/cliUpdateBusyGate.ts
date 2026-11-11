/**
 * 引擎 CLI 升级忙闸的「在途工作」判据 —— 从 SessionManager 抽出的**单一实现**。
 *
 * ## 为什么必须与 `canSuspendAdapter` 分开
 * `canSuspendAdapter` 回答的是「这个 adapter 能不能安全挂起」（共享 server 换代的前置
 * 条件），判据里混着若干**与在途无关、可终身成立**的条件：
 *   · 陈旧未终态工具卡（引擎漏发终态帧，卡永远 in_progress）
 *   · `policy.suspendable=false` 的 sidechat / 赛马角色（策略恒定，与在途无关）
 *   · paused / blocked goal（不续跑）
 *   · 消息库常驻状态（`isResident`，且 adapter 活着又让消息库永不淘汰 → 自锁）
 * 拿它当升级忙闸，就会让排队永久钉死：2026-11-10 事故里一张引擎漏发终态的
 * `TowerPlan` 卡让 kimi CLI 升级排队 14h，30s 兜底复查每次返回忙、零留痕，
 * UI 还谎称「该引擎有对话正在执行」。
 *
 * 升级真正不能打断的只有：启动握手窗口、running/awaiting、回合在跑、投递/steer/undo
 * 在途、active goal（会自动续跑）、后台任务账本非零。空闲会话的进程停掉是无损的 ——
 * 引擎侧会话已持久化，下次发送懒唤醒续接。
 *
 * ## 为什么单独成模块
 * 判据是纯函数（只吃事实），可独立单测；同时避免继续给已经超标的 SessionManager 加体量
 * （架构体量棘轮只减不增）。
 */
import type { EngineId } from '@shared/types';
import type { EngineCliUpdateBlocker, EngineCliUpdateBlockReason } from './engineCliUpdate';

/** 判据输入：只收「回答在途问题所需的最小事实」，与会话对象解耦。 */
export interface CliUpdateBusyFacts {
  sessionId: string;
  /** 会话状态字符串（`closed` 由调用方预先排除）。 */
  status: string;
  archived: boolean;
  /** 启动握手窗口在途（adapter 尚未就绪）。 */
  starting: boolean;
  turnOpen: boolean;
  dispatching: number;
  dispatchAbort: boolean;
  steerPending: boolean;
  undoing: boolean;
  /** goal 状态；**只有 `active` 算在途**（paused/blocked/complete 不会自起下一轮）。 */
  goal?: string;
  bgAlive: number;
  bgPending: number;
  /** 跨引擎后台任务台账的活跃数（与 bgAlive/bgPending 各自独立，两者都要看）。 */
  bgActiveTasks: number;
}

/** 一条会话挡升级的在途原因（空数组 = 可安全停进程）。顺序即日志/测试里的展示顺序。 */
export function cliUpdateBlockReasons(f: CliUpdateBusyFacts): EngineCliUpdateBlockReason[] {
  const reasons: EngineCliUpdateBlockReason[] = [];
  // 启动握手窗口：停在这里会把正在握手的进程干掉，把启动打成「引擎不可用」。
  if (f.starting || f.status === 'starting') reasons.push('starting');
  if (f.status === 'running') reasons.push('running');
  // awaiting = 等用户回答授权/提问：停进程等于把待答问题一起丢掉。
  else if (f.status === 'awaiting') reasons.push('awaiting');
  if (f.turnOpen) reasons.push('turn-open');
  if (f.dispatching > 0) reasons.push('dispatching');
  if (f.dispatchAbort) reasons.push('dispatch-abort');
  if (f.steerPending) reasons.push('steer');
  if (f.undoing) reasons.push('undo');
  if (f.goal === 'active') reasons.push('goal');
  if (f.bgAlive > 0 || f.bgPending > 0 || f.bgActiveTasks > 0) reasons.push('background');
  return reasons;
}

/** 忙闸明细（**计数 = 本数组长度**，两者不可能分叉）：只收有在途原因的会话。 */
export function cliUpdateBlockersOf(facts: readonly CliUpdateBusyFacts[]): EngineCliUpdateBlocker[] {
  const out: EngineCliUpdateBlocker[] = [];
  for (const f of facts) {
    const reasons = cliUpdateBlockReasons(f);
    if (reasons.length === 0) continue;
    out.push({
      sessionId: f.sessionId,
      status: f.status,
      ...(f.archived ? { archived: true } : {}),
      reasons,
    });
  }
  return out;
}

// ------------------------------------------------- 排队留痕（诊断旁路，非判据）

/** 复查仍忙时的留痕间隔：首次立即一条，此后每 10 分钟一条。
 *  为什么必须有：入队只打一条日志、30s 兜底复查原先零留痕，「队列为什么永远不动」
 *  在日志里完全不可见（2026-11-10 事故只能靠主进程断点才问出挡路会话）。 */
const QUEUE_BLOCKED_LOG_INTERVAL_MS = 10 * 60_000;

/** 明细写日志的上限：几百个会话同时忙时不能把一条日志撑爆。 */
const BLOCKER_LOG_MAX = 8;

/** 日志摘要条目（只放 id/状态/原因；会话标题属用户内容，不入日志）。 */
export type CliUpdateBlockerLog = {
  sessionId: string;
  status: string;
  archived?: boolean;
  reasons: EngineCliUpdateBlockReason[];
};

/** 读忙闸明细：旁路信号，gate 未接线时退化为空数组（判据只看 busySessions）。 */
export function blockersOf(
  gate: { blockersDetail?: (engine: EngineId) => EngineCliUpdateBlocker[] },
  engine: EngineId,
): EngineCliUpdateBlocker[] {
  return gate.blockersDetail?.(engine) ?? [];
}

/** 明细 → 日志摘要（截断到上限；空明细返回 undefined，日志里就不出现该键）。 */
export function blockersForLog(
  detail: readonly EngineCliUpdateBlocker[] | undefined,
): CliUpdateBlockerLog[] | undefined {
  if (!detail?.length) return undefined;
  return detail.slice(0, BLOCKER_LOG_MAX).map((b) => ({
    sessionId: b.sessionId,
    status: b.status,
    ...(b.archived === true ? { archived: true } : {}),
    reasons: b.reasons,
  }));
}

/** 复查仍忙时对排队账本的推进 + 是否需要留痕（判定收在一处，调用方只写结果）。 */
export interface BlockedRecheckPlan {
  /** 写回 `queued` 账本的字段。 */
  patch: { blockers: number; rechecks: number; lastRecheckAt: number; lastBlockedLogAt?: number };
  /** 需要留痕时的日志载荷（undefined = 本拍被限频，不记）。 */
  log?: {
    engine: EngineId;
    blockers: number;
    waitedMs: number;
    rechecks: number;
    blockedBy?: CliUpdateBlockerLog[];
  };
}

/** 计算一次「复查仍忙」的账本推进与留痕决定。 */
export function planBlockedRecheck(
  entry: { requestedAt: number; rechecks?: number; lastBlockedLogAt?: number },
  blocking: number,
  now: number,
  gate: { blockersDetail?: (engine: EngineId) => EngineCliUpdateBlocker[] },
  engine: EngineId,
): BlockedRecheckPlan {
  const rechecks = (entry.rechecks ?? 0) + 1;
  const shouldLog = now - (entry.lastBlockedLogAt ?? 0) >= QUEUE_BLOCKED_LOG_INTERVAL_MS;
  return {
    patch: {
      blockers: blocking,
      rechecks,
      lastRecheckAt: now,
      ...(shouldLog ? { lastBlockedLogAt: now } : {}),
    },
    ...(shouldLog
      ? {
          log: {
            engine,
            blockers: blocking,
            waitedMs: now - entry.requestedAt,
            rechecks,
            blockedBy: blockersForLog(blockersOf(gate, engine)),
          },
        }
      : {}),
  };
}
