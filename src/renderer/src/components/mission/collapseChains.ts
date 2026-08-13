import type { SessionMeta } from '@shared/types';

/**
 * 切引擎分支（`chained`）在数据上仍是独立新会话，但视觉上“接管”父会话：
 * 同一条对话沿 parentId 链折叠，只显示链上最新叶子。
 *
 * 总控台是平铺看板，若不折叠，父子会以同标题出两张卡；且子分支活动会经
 * `bumpSessionChain` 把整条祖先链的 `updatedAt` 一起刷新，导致早已完成的父卡
 * 被顶到「已完成」列顶部、时间显示「刚刚」——看起来就像同一个对话被重复列出。
 *
 * 普通 fork（`␂` 前缀、`chained` 未设）不算接管，父卡保留。
 */
export function collapseChainedAncestors(sessions: SessionMeta[]): SessionMeta[] {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const hidden = new Set<string>();
  for (const s of sessions) {
    if (!s.chained || !s.parentId) continue;
    const seen = new Set<string>();
    for (
      let cur = byId.get(s.parentId);
      cur && !seen.has(cur.id);
      cur = cur.parentId ? byId.get(cur.parentId) : undefined
    ) {
      seen.add(cur.id);
      hidden.add(cur.id);
    }
  }
  if (hidden.size === 0) return sessions;
  return sessions.filter((s) => !hidden.has(s.id));
}
