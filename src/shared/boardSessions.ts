import type { SessionMeta } from './types';

/**
 * 切引擎分支（`chained`）在数据上仍是独立新会话，但视觉上“接管”父会话：
 * 同一条对话沿 parentId 链折叠，只显示链上最新叶子。
 *
 * 总控台是平铺看板，若不折叠，父子会以同标题出两张卡。
 * （历史背景：旧实现会物理冒泡祖先链 updatedAt 致父卡时间失真；现改为排序期
 * computeFamilyTimestamps 家族推导，父级自身 updatedAt 保持真实 —— 本折叠
 * 保留纯为去重展示。）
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

/** 总控台与萌宠共用的会话展示集；内部角色与已被接管的祖先不单独展示。 */
export function selectBoardSessions(sessions: SessionMeta[]): SessionMeta[] {
  return collapseChainedAncestors(sessions.filter((s) => !s.archived && !s.raceId && !s.sidechat));
}

export function boardSessionLane(
  session: SessionMeta,
  dispatching = false,
): 'inbox' | 'interrupted' | 'running' | 'done' | null {
  if (session.status === 'awaiting' || session.status === 'error') return 'inbox';
  if (session.interrupted) return 'interrupted';
  if (session.status === 'running' || dispatching) return 'running';
  return session.completedAt != null ? 'done' : null;
}
