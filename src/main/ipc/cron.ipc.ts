/**
 * Cron task and rail IPC domain registration.
 */

import { IPC } from '@shared/ipc';
import type { CronRailDecision, CronTask } from '@shared/types';
import { actCronRail } from '../cron/rail';
import { handleIpc as handle } from '../util/ipcHandle';
import type { IpcRegisterContext } from './types';

export function registerCronIpc({ sessions, cron }: IpcRegisterContext): void {
  handle(IPC.cronList, () => cron.list());
  handle(IPC.cronSave, (_e, task: CronTask) => cron.save(task));
  handle(IPC.cronDelete, (_e, id: string) => cron.delete(id));
  handle(IPC.cronRunNow, (_e, id: string, onlySessionIds?: string[]) => cron.runNow(id, onlySessionIds));
  handle(IPC.cronRunsList, (_e, taskId?: string) => cron.listRuns(taskId));
  handle(IPC.cronCancelRun, (_e, runId: string) => cron.cancelRun(runId));
  // rail 表态：主进程原子批处理（候选归属校验 + 迁移 + 落定），桌面/手机共用。
  handle(IPC.cronRailAct, (_e, sessionId: string, decision: CronRailDecision) =>
    actCronRail(sessions, cron, sessionId, decision),
  );
}
