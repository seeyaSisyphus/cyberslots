import type { SessionMeta } from './types';

/**
 * 切引擎分支（`chained`）在数据上仍是独立新会话，但视觉上“接管”父会话：
 * 同一条对话沿 parentId 链折叠，优先显示仍在活动的成员，其次显示最近活动者。
 * 返回较早的父会话续跑时，旧分支不能再把它遮住。
 *
 * 总控台是平铺看板，若不折叠，父子会以同标题出两张卡。
 * （历史背景：旧实现会物理冒泡祖先链 updatedAt 致父卡时间失真；现改为排序期
 * computeFamilyTimestamps 家族推导，父级自身 updatedAt 保持真实 —— 本折叠
 * 保留纯为去重展示。）
 *
 * 普通 fork（`␂` 前缀、`chained` 未设）不算接管，父卡保留。
 */
interface ChainMember {
  session: SessionMeta;
  depth: number;
  rootId: string;
  lineage: SessionMeta[];
}

function turnActive(session: SessionMeta): boolean {
  return session.status === 'running' || session.status === 'awaiting';
}

function preferChainMember(candidate: ChainMember, current: ChainMember): boolean {
  const candidateActive = turnActive(candidate.session);
  if (candidateActive !== turnActive(current.session)) return candidateActive;
  if (candidate.session.updatedAt !== current.session.updatedAt) {
    return candidate.session.updatedAt > current.session.updatedAt;
  }
  if (candidate.session.createdAt !== current.session.createdAt) {
    return candidate.session.createdAt > current.session.createdAt;
  }
  return candidate.depth > current.depth;
}

function preferredChainMember(members: ChainMember[]): ChainMember | undefined {
  let best: ChainMember | undefined;
  for (const member of members) if (!best || preferChainMember(member, best)) best = member;
  return best;
}

export function collapseChainedAncestors(sessions: SessionMeta[]): SessionMeta[] {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const families = new Map<string, ChainMember[]>();
  const membersById = new Map<string, ChainMember>();
  for (const session of sessions) {
    let root = session;
    let depth = 0;
    const lineage = [session];
    const seen = new Set([session.id]);
    while (root.chained && root.parentId) {
      const parent = byId.get(root.parentId);
      if (!parent || seen.has(parent.id)) break;
      seen.add(parent.id);
      root = parent;
      lineage.push(parent);
      depth += 1;
    }
    const member = { session, depth, rootId: root.id, lineage };
    membersById.set(session.id, member);
    const family = families.get(root.id);
    if (family) family.push(member);
    else families.set(root.id, [member]);
  }

  const hasChainedChild = new Set<string>();
  for (const session of sessions) {
    if (session.chained && session.parentId && byId.has(session.parentId)) hasChainedChild.add(session.parentId);
  }
  const visible = new Set<string>();
  for (const [rootId, family] of families) {
    const active = family.filter((member) => turnActive(member.session));
    if (active.length === 0) {
      const representative = preferredChainMember(family);
      if (representative) visible.add(representative.session.id);
      continue;
    }
    const terminals = family.filter((member) => !hasChainedChild.has(member.session.id));
    for (const terminal of terminals.length > 0 ? terminals : family) {
      const lineage = terminal.lineage
        .map((session) => membersById.get(session.id))
        .filter((member): member is ChainMember => member?.rootId === rootId && turnActive(member.session));
      const representative = preferredChainMember(lineage);
      if (representative) visible.add(representative.session.id);
    }
  }
  if (visible.size === sessions.length) return sessions;
  return sessions.filter((s) => visible.has(s.id));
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
