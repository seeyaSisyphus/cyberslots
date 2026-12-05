/**
 * archiveDeleteFlow — 归档会话批量删除「宿主执行 + 跨端投影」的共享 wire 契约。
 *
 * 为什么需要它（契约 188 的跨端补齐）：删除循环原先跑在**发起端**（手机 PWA 的
 * store / 桌面渲染层），PWA 被杀掉、页面刷新或断线时循环随之消失 —— 进度横幅没了、
 * 剩余会话再也无人删。现在流程由**宿主主进程**单飞执行，任何端只做两件事：
 *  1. 发起 / 中止（RPC）；
 *  2. 把宿主投影（`archive.deleteFlow` 推送 + `archive.deleteFlowStatus` 拉取）画出来。
 * 因此无论 PWA 是否退出、换端、重连，进度与中止能力都能原样恢复。
 *
 * 本文件是双端唯一真源：主进程执行器、远端 RPC、桌面/手机投影都只认这里的形状，
 * 严禁各端再手写一份字段表。
 */

import { asRecord } from './jsonNarrow';

/** 流程类别：清空全部 / 按天清理 / 多选批量删除（三者共用同一宿主执行器）。 */
export type ArchiveDeleteFlowKind = 'clearAll' | 'cleanup' | 'manual';

export const ARCHIVE_DELETE_FLOW_KINDS: readonly ArchiveDeleteFlowKind[] = ['clearAll', 'cleanup', 'manual'];

/** 单次流程的投影快照（running 与 done 共用同一形状，done 带 `endedAt`）。 */
export interface ArchiveDeleteFlowSnapshot {
  /** 本次流程唯一 id（收尾提示按它去重，同一流程只弹一次汇总）。 */
  flowId: string;
  kind: ArchiveDeleteFlowKind;
  /** running = 宿主仍在逐条删除；done = 已收尾（只作为 `lastOutcome` 出现）。 */
  phase: 'running' | 'done';
  /** 正在处理第几条（1-based；done 时等于 total）。 */
  current: number;
  /** 本次流程的目标总数。 */
  total: number;
  /** 已成功删除数。 */
  deleted: number;
  /** 已失败数（单项失败不阻断其余）。 */
  failed: number;
  /** 已跳过数（实时对账发现目标已还原 / 已不在归档态 → 绝不误删）。 */
  skipped: number;
  /** 用户已请求中止（停止钮置灰判据）。 */
  stopRequested: boolean;
  /** 收尾时是否被中止（running 恒为 false）。 */
  aborted: boolean;
  startedAt: number;
  /** 收尾时刻（仅 phase === 'done'）。 */
  endedAt?: number;
  /** 发起来源：远端（手机）或桌面。 */
  origin: 'remote' | 'desktop';
}

/** 宿主权威状态：当前在途流程（至多一条）+ 最近一次收尾结果。 */
export interface ArchiveDeleteFlowStatus {
  flow: ArchiveDeleteFlowSnapshot | null;
  /** 最近一次收尾结果（用于「退出重进」后补弹一次结算提示；无则 null）。 */
  lastOutcome: ArchiveDeleteFlowSnapshot | null;
}

/** 空状态（无在途、无历史）——投影与拉取回包的归一兜底。 */
export const EMPTY_ARCHIVE_DELETE_FLOW_STATUS: ArchiveDeleteFlowStatus = Object.freeze({
  flow: null,
  lastOutcome: null,
});

/** 收尾结果在跨端补弹提示时的保鲜窗：超过它不再补弹（避免旧结果突然冒出来）。 */
export const ARCHIVE_DELETE_OUTCOME_FRESH_MS = 60_000;

/** 单次流程允许的目标条数上限（信任边界兜底；超出即参数非法）。 */
export const MAX_ARCHIVE_DELETE_FLOW_TARGETS = 5_000;

function readKind(value: unknown): ArchiveDeleteFlowKind | null {
  return typeof value === 'string' && (ARCHIVE_DELETE_FLOW_KINDS as readonly string[]).includes(value)
    ? (value as ArchiveDeleteFlowKind)
    : null;
}

function readCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

/**
 * 归一单条快照：wire 上任何缺失 / 脏字段都收敛成安全值，形状不合法返回 null
 * （消费端按「无投影」处理，绝不把半截数据当权威）。
 */
export function normalizeArchiveDeleteFlowSnapshot(raw: unknown): ArchiveDeleteFlowSnapshot | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const flowId = typeof rec.flowId === 'string' ? rec.flowId : '';
  const kind = readKind(rec.kind);
  if (!flowId || !kind) return null;
  const phase = rec.phase === 'done' ? 'done' : 'running';
  const total = readCount(rec.total);
  return {
    flowId,
    kind,
    phase,
    current: Math.min(readCount(rec.current), total),
    total,
    deleted: readCount(rec.deleted),
    failed: readCount(rec.failed),
    skipped: readCount(rec.skipped),
    stopRequested: rec.stopRequested === true,
    aborted: rec.aborted === true,
    startedAt: readCount(rec.startedAt),
    ...(typeof rec.endedAt === 'number' && Number.isFinite(rec.endedAt) ? { endedAt: rec.endedAt } : {}),
    origin: rec.origin === 'desktop' ? 'desktop' : 'remote',
  };
}

/** 归一宿主状态：running 快照必须 phase=running，lastOutcome 必须 phase=done。 */
export function normalizeArchiveDeleteFlowStatus(raw: unknown): ArchiveDeleteFlowStatus {
  const rec = asRecord(raw);
  if (!rec) return EMPTY_ARCHIVE_DELETE_FLOW_STATUS;
  const flow = normalizeArchiveDeleteFlowSnapshot(rec.flow);
  const lastOutcome = normalizeArchiveDeleteFlowSnapshot(rec.lastOutcome);
  return {
    flow: flow && flow.phase === 'running' ? flow : null,
    lastOutcome: lastOutcome && lastOutcome.phase === 'done' ? lastOutcome : null,
  };
}

/** 收尾结果是否仍值得补弹提示（保鲜窗内）。 */
export function isFreshArchiveDeleteOutcome(
  outcome: ArchiveDeleteFlowSnapshot | null,
  now: number,
): outcome is ArchiveDeleteFlowSnapshot {
  if (!outcome || outcome.phase !== 'done' || typeof outcome.endedAt !== 'number') return false;
  return now - outcome.endedAt <= ARCHIVE_DELETE_OUTCOME_FRESH_MS;
}
