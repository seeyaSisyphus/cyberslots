/**
 * xagent — 跨引擎子代理（cyberslots-agents MCP）共享领域契约。
 *
 * 100% 纯类型与常量，无任何 Node / Electron / 引擎适配器依赖。
 */

import { engineDisplayLabel } from './domain/engine';
import type { EngineId, PermissionMode, UsageInfo } from './types';

export function formatXAgentHostLabel(engine: string, title: string): string {
  const role =
    title.startsWith('Subagent (') && title.endsWith(')')
      ? title.slice('Subagent ('.length, -1).trim()
      : '';
  const engineLabel = engineDisplayLabel(engine, { short: true });
  return role ? `${engineLabel} · ${role}` : engineLabel;
}

export type XAgentReturnMode = 'always' | 'ask' | 'off';

export type XAgentAccess = 'shared' | 'worktree';

/**
 * 子任务生命周期状态（无 `queued` 排队态：并发不做上限拦截，直接派生执行）。
 */
export type XAgentTaskStatus =
  | 'spawning'
  | 'running'
  | 'awaiting_approval'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'timed_out';

export type XAgentCloseReason =
  | 'normal'
  | 'cancelled'
  | 'failed'
  | 'timed_out'
  | 'parent_closed';

export type XAgentResumeMode = 'resumed' | 'restarted_with_handover';
export type XAgentRetaskMode = 'retasked' | 'retasked_with_handover';

export interface XAgentSettings {
  enabled: boolean;
  defaultReturnMode: XAgentReturnMode;
  /** 单任务绝对超时上限（分钟，默认 120 = 2 小时）。 */
  taskTimeoutMin: number;
  /** `agent_wait` 单次调用最长阻塞等待时间（秒，默认 600）。 */
  waitTimeoutSec: number;
}

export const DEFAULT_XAGENT_SETTINGS: XAgentSettings = {
  enabled: true,
  defaultReturnMode: 'always',
  taskTimeoutMin: 120,
  waitTimeoutSec: 600,
};

/** 递归派生深度上限：0 = 主会话可派生子会话（depth 1），depth >= 1 不注入 `cyberslots-agents` MCP。 */
export const XAGENT_MAX_DEPTH = 1;

/** 子任务终态后必须释放子会话资源的 SLA（I8 诊断不变式：5 分钟）。 */
export const XAGENT_RELEASE_SLA_MS = 5 * 60_000;

/** Auto-Return 合并防抖窗口（毫秒）。 */
export const XAGENT_RETURN_DEBOUNCE_MS = 3_000;

/** 单轮用户交互允许的 Auto-Return 熔断上限（支持多轮审核修复 loop 与错峰并行子代理，同时防失控死循环）。 */
export const XAGENT_MAX_AUTO_RETURNS_PER_ROUND = 10;

export interface XAgentPendingApproval {
  /** 映射到父会话权限系统的复合 ID（`xagent:<taskId>:<childReqId>`）。 */
  requestId: string;
  childReqId: string;
  title: string;
  summary?: string;
}

export interface XAgentTimingTotals {
  genMs?: number;
  rateMs?: number;
  rateOutput?: number;
}

export interface XAgentTaskRecord {
  id: string;
  parentSessionId: string;
  parentEngine: EngineId;
  parentPermissionMode: PermissionMode;
  parentClosedAt?: number;
  permissionMode: PermissionMode;
  childSessionId?: string;
  engine: EngineId;
  modelId?: string;
  resolvedModel?: string;
  effort?: string;
  agentPreset?: string;
  role?: string;
  /** UI 单次委派的幂等键：`<dispatchId>:<targetIndex>`，仅活跃/成功任务参与去重。 */
  dispatchKey?: string;
  access: XAgentAccess;
  worktreePath?: string;
  initialPrompt?: string;
  attachments?: string[];
  /** 退出时保留的最近正文，仅供原子会话丢失后的显性交接降级使用。 */
  recoverySnapshot?: string;
  /** 仅由重启加载收敛写入；普通失败、取消与超时不得置位。 */
  interruptedByRestart?: boolean;
  resumeCount?: number;
  lastResumeMode?: XAgentResumeMode;
  usageBeforeHandover?: UsageInfo;
  costBeforeHandover?: number;
  timingBeforeHandover?: XAgentTimingTotals;
  retaskedFromTaskId?: string;
  supersededByTaskId?: string;
  retaskMode?: XAgentRetaskMode;
  usageBaselineForRetask?: UsageInfo;
  costBaselineForRetask?: number;
  timingBaselineForRetask?: XAgentTimingTotals;
  usageCarriedForward?: UsageInfo;
  costCarriedForward?: number;
  timingCarriedForward?: XAgentTimingTotals;
  status: XAgentTaskStatus;
  closeReason?: XAgentCloseReason;
  startedAt: number;
  updatedAt: number;
  endedAt?: number;
  releasedAt?: number;
  pendingApproval?: XAgentPendingApproval;
  resultSummary?: string;
  error?: string;
  usage?: UsageInfo;
  costUsd?: number;
  genMs?: number;
  rateMs?: number;
  rateOutput?: number;
  /** 是否已通过 Auto-Return 回传给父会话，避免重复回灌。 */
  returnedToParent?: boolean;
}

/** 子代理运行时轻量实时进展快照（仅内存态附着于活跃任务视图，绝不持久化，亦不含正文/参数）。 */
export interface XAgentLiveProgress {
  /** 当前活跃阶段：'spawning' | 'running' | 'thinking' | 'writing' | 'awaiting_approval' | 'tool:<name>' */
  phase: string;
  toolCallCount: number;
  outputChars: number;
  thinkingChars: number;
  lastActivityAt: number;
  idleMs: number;
}

export interface XAgentTaskPublicView {
  taskId: string;
  parentSessionId: string;
  childSessionId?: string;
  engine: EngineId;
  modelId?: string;
  resolvedModel?: string;
  role?: string;
  access: XAgentAccess;
  status: XAgentTaskStatus;
  closeReason?: XAgentCloseReason;
  startedAt: number;
  updatedAt: number;
  endedAt?: number;
  elapsedMs: number;
  pendingApproval?: {
    requestId: string;
    title: string;
    summary?: string;
  };
  resultSummary?: string;
  error?: string;
  usage?: UsageInfo;
  costUsd?: number;
  returnedToParent?: boolean;
  resumable?: boolean;
  resumeCount?: number;
  lastResumeMode?: XAgentResumeMode;
  retaskedFromTaskId?: string;
  supersededByTaskId?: string;
  retaskMode?: XAgentRetaskMode;
  /** 仅活跃任务附带的轻量实时活动状态；终态自动省略。 */
  liveProgress?: XAgentLiveProgress;
}

/** 宿主排序/状态冒泡所需的轻量聚合信号（派生自任务账本，绝不改写宿主 `meta.updatedAt`）。 */
export interface XAgentParentSignal {
  activeAt: number;
  active: boolean;
  /** 仅在 ask 模式或 always 降级（触顶/重试耗尽）且存在未回传终态任务时置 true，供桌面重载恢复横幅。 */
  askReturnPending?: boolean;
}

export function sanitizeXAgentSettings(raw: unknown): XAgentSettings {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const enabled = typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_XAGENT_SETTINGS.enabled;
  const defaultReturnMode: XAgentReturnMode =
    src.defaultReturnMode === 'always' || src.defaultReturnMode === 'ask' || src.defaultReturnMode === 'off'
      ? src.defaultReturnMode
      : DEFAULT_XAGENT_SETTINGS.defaultReturnMode;
  const rawTimeoutMin = Number(src.taskTimeoutMin);
  const taskTimeoutMin =
    Number.isFinite(rawTimeoutMin) && rawTimeoutMin >= 1
      ? Math.min(1440, Math.round(rawTimeoutMin))
      : DEFAULT_XAGENT_SETTINGS.taskTimeoutMin;
  const rawWaitSec = Number(src.waitTimeoutSec);
  const waitTimeoutSec =
    Number.isFinite(rawWaitSec) && rawWaitSec >= 1
      ? Math.min(3600, Math.max(5, Math.round(rawWaitSec)))
      : DEFAULT_XAGENT_SETTINGS.waitTimeoutSec;
  return { enabled, defaultReturnMode, taskTimeoutMin, waitTimeoutSec };
}
