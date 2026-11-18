/**
 * cronTargets — 自动任务目标会话集合的唯一真源（主进程 + 桌面 + 移动共用）。
 *
 * 背景：任务既可能写旧单绑定字段 `sessionId`，也可能写多目标数组 `sessionIds`；
 * 任何地方手写 `task.sessionId === sid` 都会漏掉绑定了 2+ 个会话的第 2..N 个目标
 * （如桌面 ChatView 顶栏定时任务徽标漏判）。统一经此模块读取、匹配、规范化布局与计算
 * 运行中编辑的对账差异。
 */

export interface CronTargetLike {
  readonly sessionId?: string | null;
  readonly sessionIds?: ReadonlyArray<string | null | undefined>;
}

/** 读取任务绑定的全部目标会话 id（去重并保持 sessionId 在首位）。 */
export function taskTargetIds(task: CronTargetLike): string[] {
  const out: string[] = [];
  if (task.sessionId) out.push(task.sessionId);
  for (const id of task.sessionIds ?? []) {
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/** 判别某个会话是否在该定时任务的目标绑定集中（兼容单绑与多目标）。 */
export function isSessionBoundToTask(task: CronTargetLike, sessionId: string | undefined | null): boolean {
  if (!sessionId) return false;
  return taskTargetIds(task).includes(sessionId);
}

/** 规范化回写绑定字段：首个进 `sessionId`，其余进 `sessionIds`（仅 0~1 个时 `sessionIds` 置空）。 */
export function splitBoundSessionIds(ids: ReadonlyArray<string>): {
  sessionId: string | undefined;
  sessionIds: string[] | undefined;
} {
  const deduped = [...new Set(ids.filter(Boolean))];
  return {
    sessionId: deduped[0],
    sessionIds: deduped.length > 1 ? deduped.slice(1) : undefined,
  };
}

export interface CronRunItemTargetLike {
  readonly sessionId: string;
  readonly originSessionId?: string;
  readonly status: string;
}

/** 编辑正在运行中的多目标任务时，计算此次保存对当前 run 队列的真实增删数量。 */
export function computeRunningCronReconcileDiff(
  prev: CronTargetLike,
  next: CronTargetLike,
  runItems: ReadonlyArray<CronRunItemTargetLike>,
): { added: number; removed: number } {
  const prevIds = new Set(taskTargetIds(prev));
  const nextIds = new Set(taskTargetIds(next));
  const known = new Set<string>();
  for (const item of runItems) {
    if (item.sessionId) known.add(item.sessionId);
    if (item.originSessionId) known.add(item.originSessionId);
  }
  let added = 0;
  for (const id of nextIds) {
    if (!prevIds.has(id) && !known.has(id)) added += 1;
  }
  let removed = 0;
  for (const item of runItems) {
    if (item.status === 'pending' && !nextIds.has(item.sessionId)) removed += 1;
  }
  return { added, removed };
}
