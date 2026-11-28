/**
 * backgroundRailState — 会话级后台任务快照（TopRails `BackgroundRail` 的单一真源）。
 *
 * 扫描会话消息流里**仍在运行**的后台工作：
 *   · `Monitor` 工具（桌面 `content.monitor` / 移动端顶层 `monitor`）；
 *   · 带 `background` 标记的后台 Bash / 异步子代理；
 *   · 排除 Workflow / Tower —— 它们各由专属 rail 承载，避免双份 rail。
 *
 * 只收真实在途的 `in_progress` / `pending`：终态与 `bgFallbackSettled` 兜底卡留在正文，rail 自动消失。
 * 双端形状兼容：桌面 `UnifiedMessage.content.*`，移动端远程投影把同一批字段
 * 平铺在消息顶层（与 `workflowRailState` 同款兼容策略）。
 */
import type {
  BackgroundTaskKind as UnifiedBackgroundTaskKind,
  BackgroundTaskView,
} from './backgroundTask';
import { isToolCallActive } from './toolCallActivity';
import type { EngineId, MonitorTaskView, ToolCallStatus } from './types';
import { SWARM_WORKER_PROFILE } from './swarmRail';
import { TOWER_WORKER_PROFILE } from './towerRail';

export { isGenericBackgroundTask } from './backgroundTask';

export type BackgroundTaskKind = 'monitor' | 'command' | 'subagent' | 'other';

export interface BackgroundRailTask {
  messageId: string;
  kind: BackgroundTaskKind;
  title: string;
  status: ToolCallStatus;
  createdAt?: number;
  elapsedTimeMs?: number;
  detail?: string;
  eventCount?: number;
}

export interface BackgroundRailState {
  selectedMessageId: string;
  selectedIndex: number;
  tasks: BackgroundRailTask[];
  runningCount: number;
}

/** 双端最小形状（不 import UnifiedMessage / RemoteMessage，避免 shared 依赖渲染层）。 */
export interface BackgroundCandidateMessage {
  kind: string;
  id?: string;
  title?: string;
  toolKind?: string;
  toolName?: string;
  status?: ToolCallStatus;
  createdAt?: number;
  durationMs?: number;
  background?: boolean;
  bgFallbackSettled?: boolean;
  detail?: string;
  elapsedMs?: number;
  monitor?: MonitorTaskView;
  task?: { wait?: boolean; bgFallbackSettled?: boolean; subagent?: { agentType?: string } };
  workflow?: unknown;
  content?: {
    monitor?: MonitorTaskView;
    background?: boolean;
    bgFallbackSettled?: boolean;
    bgWait?: boolean;
    text?: string;
    command?: string;
    subagent?: { agentType?: string };
    workflow?: unknown;
    elapsedMs?: number;
  };
}

function isWorkflow(msg: BackgroundCandidateMessage): boolean {
  return (
    msg.toolKind === 'workflow' ||
    (msg.toolName ?? '').toLowerCase() === 'workflow' ||
    !!msg.content?.workflow ||
    !!msg.workflow
  );
}

function hasDedicatedMessageRail(msg: BackgroundCandidateMessage): boolean {
  const agentType = msg.content?.subagent?.agentType ?? msg.task?.subagent?.agentType;
  return isWorkflow(msg) || agentType === TOWER_WORKER_PROFILE || agentType === SWARM_WORKER_PROFILE;
}

function extractTask(msg: BackgroundCandidateMessage): BackgroundRailTask | undefined {
  if (msg.kind !== 'tool_call' || !msg.id || !isToolCallActive(msg)) return undefined;
  // Workflow / Tower 有专属 rail；这里排除，避免同一任务出现两条横条。
  if (hasDedicatedMessageRail(msg)) return undefined;
  // 跨引擎子代理（XAgent）始终由主进程以 owner:'host' 投影到 BackgroundTaskRegistry，
  // 不走消息派生，避免与宿主原生条目合并时出现双份行项或终态后幽灵复活。
  if ((msg.toolName ?? '').toLowerCase() === 'xagent') return undefined;
  // 等待卡（KAP bgWait / 移动端 task.wait）语义是「在等」不是「在跑」，
  // 正文已有等待卡，不再上后台 rail。
  if (msg.content?.bgWait === true || msg.task?.wait === true) return undefined;

  const monitor = msg.content?.monitor ?? msg.monitor;
  // 耗时只认引擎/主进程上报的已流逝毫秒：`createdAt` 在移动端是**桌面时钟**的
  // 时间戳，本地 `now - createdAt` 会随双端时钟差显示 0s / 负数（契约 347/44）。
  // 缺失就不显示数字，绝不拿本机时钟减远端 epoch。
  const elapsed = msg.content?.elapsedMs ?? msg.elapsedMs;

  if (monitor) {
    return {
      messageId: msg.id,
      kind: 'monitor',
      title: msg.title || monitor.target,
      status: msg.status as ToolCallStatus,
      createdAt: msg.createdAt,
      elapsedTimeMs: elapsed,
      detail: monitor.lastEvent,
      eventCount: monitor.eventCount,
    };
  }

  const background = msg.content?.background === true || msg.background === true;
  if (!background) return undefined;

  const kind: BackgroundTaskKind =
    msg.toolKind === 'task' || !!msg.content?.subagent || !!msg.task
      ? 'subagent'
      : msg.toolKind === 'execute' || !!msg.content?.command
        ? 'command'
        : 'other';

  return {
    messageId: msg.id,
    kind,
    title: msg.title || msg.content?.command || '',
    status: msg.status as ToolCallStatus,
    createdAt: msg.createdAt,
    elapsedTimeMs: elapsed,
    detail: msg.detail ?? msg.content?.text ?? msg.content?.command,
  };
}

/** 无活跃后台任务 → null（rail 不渲染）。`now` 供 rail 每秒重算在途耗时。 */
export function computeBackgroundRailState(
  messages: readonly unknown[],
  _now: number = Date.now(),
): BackgroundRailState | null {
  const tasks = messages
    .filter((m): m is BackgroundCandidateMessage => typeof m === 'object' && m !== null && 'kind' in m)
    .map((m) => extractTask(m))
    .filter((t): t is BackgroundRailTask => t !== undefined);

  if (tasks.length === 0) return null;

  // 时间序（旧→新）；rail 默认展示最新的一条，展开清单/Sheet 查看全部。
  const sorted = [...tasks].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  const selectedIndex = sorted.length - 1;
  return {
    selectedMessageId: sorted[selectedIndex]!.messageId,
    selectedIndex,
    tasks: sorted,
    runningCount: sorted.length,
  };
}

/** 旧式 rail 任务类型 → 跨引擎统一台账类型（`command` 在统一模型里叫 `shell`）。 */
const DERIVED_TASK_KIND: Record<BackgroundTaskKind, UnifiedBackgroundTaskKind> = {
  monitor: 'monitor',
  subagent: 'subagent',
  command: 'shell',
  other: 'other',
};

/**
 * 把消息流里**仍在运行**的旧式后台卡（Monitor / 后台 Bash / 异步子代理）映射成
 * 跨引擎统一台账任务（`BackgroundTaskView`，`source: 'derived'`）。
 *
 * 用途：引擎未主动上报 `background.task.*` 时（claude/codex/opencode 等），
 * 桌面 rail 仍能从消息流派生同一套任务视图，与 omp RPC 的原生台账共用渲染。
 * 与 `computeBackgroundRailState` 同一套筛选口径（排除 Workflow / Tower / bgWait），
 * 只是输出形状不同 —— 旧函数保留给移动端等既有消费方。
 *
 * `engine` 仅用于填 `BackgroundTaskView` 的跨端结构字段（派生任务本身与引擎
 * 无关，rail 展示不读它）；调用方应传当前会话引擎。
 */
export function deriveBackgroundTasks(
  messages: readonly unknown[],
  now: number = Date.now(),
  engine: EngineId = 'claude',
): BackgroundTaskView[] {
  const state = computeBackgroundRailState(messages, now);
  if (!state) return [];
  return state.tasks.map((task) => ({
    id: task.messageId,
    engine,
    kind: DERIVED_TASK_KIND[task.kind],
    status: 'running',
    title: task.title,
    ...(task.createdAt !== undefined ? { startedAt: task.createdAt } : {}),
    updatedAt: now,
    ...(task.elapsedTimeMs !== undefined ? { elapsedMs: task.elapsedTimeMs } : {}),
    ...(task.detail !== undefined ? { progressText: task.detail } : {}),
    ...(task.eventCount !== undefined ? { eventCount: task.eventCount } : {}),
    cancellable: false,
    tracking: 'detached',
    link: { messageId: task.messageId },
    source: 'derived',
  }));
}
