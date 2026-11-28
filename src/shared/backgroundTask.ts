/**
 * backgroundTask — 跨引擎后台任务视图的统一模型（主进程注册表 / IPC / 双端 rail 共用）。
 *
 * 与 `backgroundRailState`（从消息流**扫描**旧式后台卡）不同，本模型是引擎
 * **主动上报**的后台任务台账：omp RPC 的 job/task 事件、子代理、monitor、
 * workflow 等统一折成 `BackgroundTaskView`，由主进程 `BackgroundTaskRegistry`
 * 维护会话级快照（`BackgroundTaskSnapshot`），再经 IPC 投影到桌面/移动端。
 *
 * 字段名是跨端契约（主进程、preload、渲染层、移动端 RPC 同一套），不得按端
 * 自行改名。`id` 在会话内唯一，注册表以它做合并键。
 */
import type { EngineId } from './types';
import { SWARM_WORKER_PROFILE } from './swarmRail';
import { TOWER_WORKER_PROFILE } from './towerRail';

export type BackgroundTaskKind =
  | 'shell'
  | 'subagent'
  | 'monitor'
  | 'workflow'
  | 'agent-team'
  | 'terminal'
  | 'service'
  | 'job'
  | 'other';

export type BackgroundTaskStatus =
  | 'pending'
  | 'running'
  | 'waiting'
  | 'stopping'
  | 'completed'
  | 'failed'
  | 'canceled'
  | 'timed_out'
  | 'lost';

export interface BackgroundTaskView {
  id: string;
  engine: EngineId;
  kind: BackgroundTaskKind;
  status: BackgroundTaskStatus;
  title: string;
  subtitle?: string;
  startedAt?: number;
  updatedAt: number;
  endedAt?: number;
  elapsedMs?: number;
  progressText?: string;
  eventCount?: number;
  lastEvent?: string;
  outputTail?: string[];
  exitCode?: number;
  error?: string;
  timedOut?: boolean;
  cancellable: boolean;
  tracking: 'live' | 'detached' | 'unknown';
  link?: { toolCallId?: string; messageId?: string; toolName?: string };
  parentId?: string;
  source: 'engine' | 'derived';
  /** 任务生命周期归属：'host' 任务（如主进程代管的跨引擎 Subagent）不受引擎进程重启/断连 reset 或 markLost 影响。 */
  owner?: 'engine' | 'host';
  detail?: { agentType?: string; model?: string; tokens?: number; toolCount?: number; cost?: number };
}

export interface BackgroundTaskSnapshot {
  sessionId: string;
  revision: number;
  structuralRevision: number;
  /** 仅由引擎侧任务（owner !== 'host'）推进的结构版本；0 表示当前会话尚无引擎任务级台账
   * （例如仅 XAgent 宿主任务写入过台账）。契约 502：引擎无台账时双端 rail 仍须保留
   *  消息派生与 counts-only 兜底，不因宿主任务曾写过台账而被锁死。 */
  engineStructuralRevision?: number;
  /** 注册表实例代次（每次 `new BackgroundTaskRegistry` 递增）。会话 close/undo 会
   *  重建注册表，新实例的 `revision` 从 0 重来 —— 消费端的补拉单调守卫必须按
   *  `(generation, revision)` 比较，否则旧实例的高 revision 会永久拒绝新实例的
   *  权威空快照（幽灵任务清不掉）。 */
  generation: number;
  tasks: BackgroundTaskView[];
  activeCount: number;
  updatedAt: number;
}

/**
 * 当前会话的引擎本身是否拥有任务级台账（排除仅 XAgent 等宿主任务写入过台账的情形）。
 * 兼容未携带 `engineStructuralRevision` 的旧快照/单测夹具：若非空且全部为 `owner: 'host'`
 * 视为无引擎台账，其余沿用 `structuralRevision > 0`。
 */
export function hasEngineBackgroundTaskLedger(
  snapshot: Pick<BackgroundTaskSnapshot, 'structuralRevision' | 'engineStructuralRevision' | 'tasks'> | undefined,
): boolean {
  if (!snapshot) return false;
  if (snapshot.engineStructuralRevision !== undefined) return snapshot.engineStructuralRevision > 0;
  if (snapshot.structuralRevision <= 0) return false;
  if (snapshot.tasks.length > 0 && snapshot.tasks.every((task) => task.owner === 'host')) return false;
  return true;
}

/** 只决定通用 rail 的展示归属，不改变任务台账、活性计数或生命周期。 */
export function isGenericBackgroundTask(task: Pick<BackgroundTaskView, 'kind' | 'detail'>): boolean {
  return (
    task.kind !== 'workflow' &&
    task.detail?.agentType !== TOWER_WORKER_PROFILE &&
    task.detail?.agentType !== SWARM_WORKER_PROFILE
  );
}

/** 统计后台任务台账中仍在运行的 Swarm 业务成员数（双端 SwarmRail / SwarmPill 共用）。 */
export function countRunningSwarmTasks(
  tasks: ReadonlyArray<Pick<BackgroundTaskView, 'status' | 'detail'>> | undefined,
): number {
  if (!tasks) return 0;
  let count = 0;
  for (const task of tasks) {
    if (task.status === 'running' && task.detail?.agentType === SWARM_WORKER_PROFILE) count += 1;
  }
  return count;
}

/** 终态集合（终态粘滞、rail 保留窗口都以此为准）。 */
const TERMINAL_STATUSES: ReadonlySet<BackgroundTaskStatus> = new Set([
  'completed',
  'failed',
  'canceled',
  'timed_out',
  'lost',
]);

export function isTerminalBackgroundTaskStatus(status: BackgroundTaskStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

/** 活跃 = 仍在推进（含 stopping：已请求停止但尚未落终态）。 */
export function isActiveBackgroundTask(task: Pick<BackgroundTaskView, 'status'>): boolean {
  return !TERMINAL_STATUSES.has(task.status);
}

/**
 * 结构签名：只反映「有哪些**活跃**任务、各是什么类型/状态」。
 *
 * progress / updatedAt / elapsedMs / outputTail 等高频字段**不得**进入签名 ——
 * 消费端据签名相等跳过整棵树的 re-render。按 `id:kind:status` 排序后 join('|')，
 * 与任务数组顺序无关。
 *
 * **终态任务不计入签名**：它们退场（保留窗结束 / 注册表剪枝）不是「任务变化」，
 * 计入会让已手动隐藏的行条无端重新弹出。活跃任务进入终态时签名本来就会变化
 * （该任务从签名中消失），「状态跃迁即重现」的语义不受影响。
 */
export function backgroundTaskSignature(tasks: readonly BackgroundTaskView[]): string {
  return tasks
    .filter((task) => isActiveBackgroundTask(task))
    .map((task) => `${task.id}:${task.kind}:${task.status}`)
    .sort()
    .join('|');
}

/**
 * rail 可见任务：活跃任务 + 终态保留窗口内的任务（默认 5s，让用户看到
 * 「刚完成/刚失败」的结果再淡出）。终态时刻优先 `endedAt`，缺省回落到
 * `updatedAt`；输入顺序原样保留（排序由注册表快照负责）。
 */
export function visibleBackgroundTasks(
  tasks: readonly BackgroundTaskView[],
  now: number,
  terminalGraceMs = 5000,
): BackgroundTaskView[] {
  return tasks.filter((task) => {
    if (isActiveBackgroundTask(task)) return true;
    const settledAt = task.endedAt ?? task.updatedAt;
    return now - settledAt <= terminalGraceMs;
  });
}

export interface BackgroundActivityInput {
  readonly bgAlive?: number;
  readonly bgPending?: number;
  readonly tasks?: readonly {
    status: BackgroundTaskStatus;
    kind?: BackgroundTaskView['kind'];
    owner?: BackgroundTaskView['owner'];
  }[] | null;
  readonly aliveMonitors?: number;
}

export interface BackgroundActivityProjection {
  readonly engineActive: number;
  readonly engineTurnBlocking: number;
  readonly continuationPending: number;
  readonly hostActive: number;
  readonly anyActive: boolean;
  readonly blocksTurnCompletion: boolean;
}

export interface TurnCompletionDeferralInput {
  readonly stopReason?: string;
  readonly userStopped?: boolean;
  readonly backgroundPending?: boolean;
  readonly bgAlive?: number;
  readonly bgPending?: number;
  readonly tasks?: readonly {
    status: BackgroundTaskStatus;
    kind?: BackgroundTaskView['kind'];
    owner?: BackgroundTaskView['owner'];
  }[] | null;
  readonly hasActiveDerived?: boolean;
  readonly hasPendingDerivedContinuation?: boolean;
}

/**
 * 判断 `turn.ended` 是否属于「主线程暂停等待后台任务」：
 *   - 若用户明确中止或回合报错/取消收尾，一律视为终态，绝不延后（否则后台归零后
 *     Path B 会失去中止上下文并误补「已完成」通知与未读红点）；
 *   - 引擎显式上报 `backgroundPending === true`；或
 *   - 仍有会阻塞回合交卷的引擎后台任务（`backgroundPending !== false` 防旧快照竞态）、
 *     活跃宿主派生任务（XAgent）或待执行的后台自动回传。
 */
export function shouldDeferTurnCompletion(input: TurnCompletionDeferralInput): boolean {
  if (
    input.userStopped === true ||
    input.stopReason === 'error' ||
    input.stopReason === 'cancelled' ||
    input.stopReason === 'interrupted'
  ) {
    return false;
  }
  if (input.backgroundPending === true) return true;
  const activity = projectBackgroundActivity({
    bgAlive: input.bgAlive,
    bgPending: input.bgPending,
    tasks: input.tasks,
  });
  if (input.backgroundPending !== false && activity.blocksTurnCompletion) return true;
  return (
    activity.hostActive > 0 ||
    input.hasActiveDerived === true ||
    input.hasPendingDerivedContinuation === true
  );
}

/**
 * 四路正交后台活性投影（契约 423 Monitor / 契约 502 counts-only 回退）：
 * 区分引擎活跃任务、会阻塞回合延迟收尾/队列派发的非 Monitor 引擎任务、
 * 待接续结果与宿主派生任务（XAgent，owner === 'host'），杜绝把四路揉成单标量造成误杀或误放行。
 */
export function projectBackgroundActivity(input: BackgroundActivityInput): BackgroundActivityProjection {
  const bgAlive = Math.max(0, input.bgAlive ?? 0);
  const bgPending = Math.max(0, input.bgPending ?? 0);
  const aliveMonitors = Math.max(0, input.aliveMonitors ?? 0);
  let activeEngineTasks = 0;
  let activeMonitorTasks = 0;
  let activeHostTasks = 0;
  if (input.tasks) {
    for (const task of input.tasks) {
      if (!isActiveBackgroundTask(task)) continue;
      if (task.owner === 'host') {
        activeHostTasks += 1;
      } else if (task.kind === 'monitor') {
        activeMonitorTasks += 1;
      } else {
        activeEngineTasks += 1;
      }
    }
  }
  const engineActive = Math.max(bgAlive, activeEngineTasks + activeMonitorTasks);
  const knownMonitorCount = Math.max(aliveMonitors, activeMonitorTasks);
  const engineTurnBlocking =
    input.tasks !== undefined && input.tasks !== null
      ? Math.max(Math.max(0, bgAlive - knownMonitorCount), activeEngineTasks)
      : Math.max(0, bgAlive - aliveMonitors);
  const continuationPending = bgPending;
  const hostActive = activeHostTasks;
  const anyActive = engineActive > 0 || continuationPending > 0 || hostActive > 0;
  const blocksTurnCompletion = engineTurnBlocking > 0 || continuationPending > 0;
  return {
    engineActive,
    engineTurnBlocking,
    continuationPending,
    hostActive,
    anyActive,
    blocksTurnCompletion,
  };
}
