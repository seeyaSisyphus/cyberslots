/**
 * SessionLifecycleService — 归档 / 删除级联的传输无关应用服务。
 *
 * 桌面 `IPC.sessionSetArchived` / `IPC.sessionDelete` 与手机 RPC
 * `session.setArchived` / `session.delete` 都只能经这里执行级联：级联顺序与
 * 「失败即中断、绝不冒报成功」的语义收口在一处，两条路径少接一步就会产生
 * 孤儿定时任务、残留通知或赛马后台挂起标记。
 *
 * 本模块不得依赖传输层（D9 门禁）：只认主进程领域类型，不 import remote/ipc/
 * Electron/composition，也不做任何端内守卫（可见性/归档态/locked/busy 由调用方判）。
 */

import type { SessionCommandPort } from './sessionPort';
import type { CronService } from '../cron/CronService';
import type { RaceManager } from '../race/RaceManager';
import type { NotificationCenter } from '../notify/NotificationCenter';

export interface SessionLifecycleDeps {
  sessions: Pick<SessionCommandPort, 'setArchived' | 'delete'>;
  cron: CronService;
  /** 可选：手机 RPC 的容错构造可能没有赛马服务；桌面与生产入口恒有。 */
  race?: RaceManager;
  notifications: NotificationCenter;
}

export class SessionLifecycleService {
  constructor(private readonly deps: SessionLifecycleDeps) {}

  /**
   * 归档 / 还原。顺序固定为 `setArchived` → 定时任务暂停/恢复 → （仅归档时）通知置已读：
   * 通知清除必须排在 cron 之后 —— cron 抛错时不得先把关联通知消费掉（否则用户看到
   * 「已读」但任务仍悬在调度里）。任一步失败原样上抛，不做半截吞错。
   */
  archive(sessionId: string, archived: boolean): void {
    const { sessions, cron, notifications } = this.deps;
    sessions.setArchived(sessionId, archived);
    cron.setSessionArchived(sessionId, archived);
    if (archived) notifications.markReadForSession(sessionId);
  }

  /**
   * 彻底删除并级联清理：通知已读 → 绑定定时任务 → 赛马后台挂起标记 → 会话本体。
   * `opts.worktreeForce` 原样透传给 `SessionManager.delete`（隔离工作区未合流时的
   * 强制删除口径由它裁决）；任一步异常都让整个 Promise 拒绝，绝不吞成成功。
   */
  async delete(sessionId: string, opts?: { worktreeForce?: boolean }): Promise<void> {
    const { sessions, cron, race, notifications } = this.deps;
    notifications.markReadForSession(sessionId);
    cron.deleteBySession(sessionId);
    race?.onSessionDeleted(sessionId);
    await sessions.delete(sessionId, opts);
  }
}

/**
 * 启动期清理上次退出遗留的一次性 sidechat 分支：逐项独立容错，不因单条失败阻断后续清理或 orphan sweep。
 * 所有 sidechat 分支均为短暂子对话，冷启后不再保留；通过 SessionLifecycleService 删除以保证通知、定时任务、
 * 赛马标记与末引用 worktree 一致收敛。
 */
export async function cleanupStaleSidechats(deps: {
  listSessions: () => readonly { id: string; sidechat?: boolean }[];
  deleteSession: (id: string, opts: { worktreeForce: true }) => Promise<void>;
  onError?: (id: string, err: unknown) => void;
}): Promise<void> {
  const staleIds = deps.listSessions().filter((m) => m.sidechat).map((m) => m.id);
  if (staleIds.length === 0) return;
  await Promise.allSettled(
    staleIds.map((id) =>
      deps.deleteSession(id, { worktreeForce: true }).catch((err) => {
        deps.onError?.(id, err);
      }),
    ),
  );
}
