/**
 * cron rail — fork / 切引擎产出新会话时的「定时任务去向」一次性把关。
 *
 * 语义（用户拍板）：
 * - 新会话挂一条 rail，候选 = 创建那一刻源会话绑定任务的 id 快照；
 * - 不自动迁移、不设默认动作、不设倒计时；用户表态（跟随/复制/保持）即落定；
 * - 表态是一次性的：不再因源会话后续变化重新点亮；
 * - 判定与迁移都在主进程（桌面 IPC 与手机 RPC 共用本文件），客户端只做呈现。
 */

import type { CronRailActResult } from '@shared/ipc';
import type { CronRailDecision, SessionMeta } from '@shared/types';
import type { SessionManager } from '../engine/SessionManager';
import type { CronService } from './CronService';
import { log } from '../log/logger';

/** fork / 切引擎产出新会话时挂 rail（原地换引擎 = 同 id，天然跟随，不挂）。 */
export function attachCronRail(
  sessions: SessionManager,
  cron: CronService,
  child: SessionMeta,
  fromId: string,
): SessionMeta {
  if (child.id === fromId) return child; // 原地换引擎：同一会话，任务随会话走
  if (child.sidechat) return child; // 临时分支（关 tab 即删）不进入决策
  const taskIds = cron.boundTaskIds(fromId);
  if (!taskIds.length) return child;
  sessions.setCronRail(child.id, { from: fromId, taskIds });
  return sessions.list().find((m) => m.id === child.id) ?? child;
}

/**
 * rail 表态：一次调用内完成「归属校验 → 迁移 → 落定」（桌面/手机同源语义）。
 *
 * 候选资格 = 快照 id && 当前仍绑定源会话 —— 多分支并发时先到先得：任务已被
 * 别的分支取走的本轮直接出局，不会从当前持有者手里抢，也不会重复迁移。
 */
export function actCronRail(
  sessions: SessionManager,
  cron: CronService,
  sessionId: string,
  decision: CronRailDecision,
): CronRailActResult {
  const meta = sessions.list().find((m) => m.id === sessionId);
  const rail = meta?.cronRail;
  if (!meta || !rail || rail.decision) {
    return { applied: [], skipped: [], remaining: [], resolved: true };
  }
  const live = (): string[] => {
    const all = cron.list();
    return rail.taskIds.filter((id) => all.some((t) => t.id === id && t.sessionId === rail.from));
  };
  const candidates = live();
  let applied: string[] = [];
  let skipped: CronRailActResult['skipped'] = [];
  if (decision !== 'keep' && candidates.length > 0) {
    const outcome = cron.migrateToSession(rail.from, meta.id, decision, candidates);
    applied = outcome.applied;
    skipped = outcome.skipped;
  }
  // 剩余候选（实时归属）与落定判定：
  // - keep：一律落定（任务留在原会话，本来就无需处理）；
  // - move：源会话该被清空，还有剩余（有任务正在触发被跳过）就保留 rail 稍后重试；
  // - copy：源会话本就保留任务，只有「想复制却没复制成」（执行中 / 一次性护栏）
  //   才保留 rail 重试；任务已删或已被别的分支取走则视为已表态。
  const remaining = live();
  const blocked = skipped.some((s) => s.reason === 'running' || s.reason === 'onceCopy');
  const resolved =
    decision === 'keep' ? true : decision === 'move' ? remaining.length === 0 : !blocked;
  if (resolved) sessions.resolveCronRail(meta.id, decision);
  log.info('cron', 'rail act', {
    sessionId: meta.id,
    decision,
    applied: applied.length,
    skipped: skipped.length,
    remaining: remaining.length,
    resolved,
  });
  return { applied, skipped, remaining, resolved };
}
