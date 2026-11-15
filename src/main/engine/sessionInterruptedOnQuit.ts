/**
 * 退出时给仍有在途工作的用户会话盖「被打断」章。
 *
 * 独立成模块：SessionManager 受架构体量棘轮约束（契约 452），退出盖章逻辑
 * 放这里避免主类继续膨胀。必须在本进程任何 host.stop()/adapter.dispose()
 * 之前调用 —— dsh/opencode 的共享宿主 stop 与 Pi 的 dispose 会把 status 改成
 * error/closed 并盖 completedAt，等重启时再按 wasActive 推断就会落进
 * 「待处理/最近完成」而不是总控台「被打断」列。
 *
 * 盖章同时置 unread：用户退出前恰好看过该会话（unread=false）时，旧恢复逻辑
 * 会按「已读不保留打断标记」把它清掉。赛马角色 / sidechat 是内部会话，由各自
 * 编排器恢复，不进总控台会话泳道，故不盖章。
 */
import type { SessionManager } from './SessionManager';

export async function markInterruptedOnQuit(manager: SessionManager): Promise<number> {
  const at = Date.now();
  const targets = manager
    .list()
    .filter((m) => !m.archived && !m.raceId && !m.sidechat && m.derivedKind !== 'xagent' && manager.hasPendingWork(m.id, true));
  for (const meta of targets) {
    meta.interrupted = { at };
    meta.unread = true;
  }
  if (targets.length > 0) await manager.persistMetasNow();
  return targets.length;
}
