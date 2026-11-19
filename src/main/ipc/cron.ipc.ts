/**
 * Cron task and rail IPC domain registration.
 */

import { IPC } from '@shared/ipc';
import type { CronRailDecision, CronTask } from '@shared/types';
import { handleIpc as handle } from '../util/ipcHandle';
import type { IpcRegisterContext } from './types';

export function registerCronIpc({ apps }: IpcRegisterContext): void {
  handle(IPC.cronList, () => apps.cron.list());
  handle(IPC.cronSave, (_e, task: CronTask) => apps.cron.save(task));
  handle(IPC.cronDelete, (_e, id: string) => apps.cron.remove(id));
  handle(IPC.cronRunNow, (_e, id: string, onlySessionIds?: string[]) => apps.cron.runNow(id, onlySessionIds));
  handle(IPC.cronRunsList, (_e, taskId?: string) => apps.cron.runsList(taskId));
  handle(IPC.cronCancelRun, (_e, runId: string) => apps.cron.cancelRun(runId));
  // rail 表态：主进程原子批处理（候选归属校验 + 迁移 + 落定），桌面/手机共用。
  handle(IPC.cronRailAct, (_e, sessionId: string, decision: CronRailDecision) =>
    apps.cron.railAct(sessionId, decision),
  );
}
