/**
 * backgroundTaskProjection — 后台任务台账到手机端 RemoteBackgroundTask 的白名单投影。
 */

import { isActiveBackgroundTask, isGenericBackgroundTask, type BackgroundTaskView } from '@shared/backgroundTask';
import type { RemoteBackgroundTask } from '@shared/remote';

/** 将主进程后台任务视图投影为手机端白名单形态，剥离内部输出缓冲与私有 detail。 */
export function projectRemoteBackgroundTasks(
  tasks: readonly BackgroundTaskView[],
  now: number = Date.now(),
): RemoteBackgroundTask[] {
  return tasks.filter(isGenericBackgroundTask).map((task) => {
    const active = isActiveBackgroundTask(task);
    const settledAt = task.endedAt ?? task.updatedAt;
    const byClock = active
      ? task.startedAt !== undefined
        ? Math.max(0, now - task.startedAt)
        : undefined
      : task.startedAt !== undefined
        ? Math.max(0, settledAt - task.startedAt)
        : undefined;
    const candidates = [task.elapsedMs, byClock].filter((v): v is number => v !== undefined);
    const elapsedMs = candidates.length > 0 ? Math.max(...candidates) : undefined;
    return {
      id: task.id,
      kind: task.kind,
      status: task.status,
      title: task.title,
      ...(task.subtitle !== undefined ? { subtitle: task.subtitle } : {}),
      ...(task.startedAt !== undefined ? { startedAt: task.startedAt } : {}),
      updatedAt: task.updatedAt,
      ...(elapsedMs !== undefined ? { elapsedMs } : {}),
      ...(active ? {} : { settledAgoMs: Math.max(0, now - settledAt) }),
      ...(task.progressText !== undefined ? { progressText: task.progressText } : {}),
      ...(task.eventCount !== undefined ? { eventCount: task.eventCount } : {}),
      ...(task.exitCode !== undefined ? { exitCode: task.exitCode } : {}),
      ...(task.error !== undefined ? { error: task.error } : {}),
      ...(task.timedOut !== undefined ? { timedOut: task.timedOut } : {}),
      cancellable: task.cancellable,
      tracking: task.tracking,
      ...(task.owner !== undefined ? { owner: task.owner } : {}),
      ...(task.link?.toolCallId !== undefined ? { toolCallId: task.link.toolCallId } : {}),
      ...(task.link?.messageId !== undefined ? { messageId: task.link.messageId } : {}),
    };
  });
}
