/**
 * sessionLinkTree — `@@` 与关联对话选择器共用的位置分组、层级排序与「本工作区优先」纯函数（SSOT）。
 *
 * 职责：
 * - 将 `SessionLinkCandidate[]` 结合本地全量会话快照装配为位置分组 + `arrangeSessionTree` 所需输入；
 * - 统一排序优先级：本工作区（`sameWorkspace`）最前 → 家族最近活动时间（`computeFamilyTimestamps`）→ `updatedAt`；
 * - 置顶匹配宿主所在位置分组或含 `sameWorkspace` 成员的位置组，确保当前工作区永远排在最前；
 * - 避免在 cross-workspace 缺失 `cwd` 的回退场景下把内部哈希键（如 `h:...` / `ws:...`）直接暴露为分组标题。
 */

import { computeFamilyTimestamps } from './sessionFamily';
import type { SessionLinkCandidate } from './sessionLink';
import { mergeSessionUniverse, type PositionSessionInput } from './sessionTree';

export interface SessionLinkTreeMeta extends PositionSessionInput {
  id: string;
  parentId?: string;
  updatedAt: number;
}

export interface PreparedSessionLinkTreeInput<T extends SessionLinkTreeMeta> {
  sortedSessions: T[];
  universe: T[];
  candidateById: Map<string, SessionLinkCandidate>;
}

/**
 * 合并实时 store 会话与后端候选列表，并按「本工作区优先 → 家族最近活动 → updatedAt」排序。
 */
export function prepareSessionLinkTreeMetas<T extends SessionLinkTreeMeta>({
  candidates,
  storeSessions,
  toFallbackMeta,
}: {
  candidates: readonly SessionLinkCandidate[];
  storeSessions: readonly T[];
  toFallbackMeta: (candidate: SessionLinkCandidate) => T;
}): PreparedSessionLinkTreeInput<T> {
  const candidateById = new Map<string, SessionLinkCandidate>();
  const storeById = new Map(storeSessions.map((s) => [s.id, s] as const));
  const orderIndex = new Map<string, number>();
  const resolved: T[] = [];

  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i]!;
    if (candidateById.has(candidate.sessionId)) continue;
    candidateById.set(candidate.sessionId, candidate);
    orderIndex.set(candidate.sessionId, i);
    const candidateUpdatedAt = candidate.updatedAt || 0;
    const existing = storeById.get(candidate.sessionId);
    if (existing) {
      resolved.push(
        candidateUpdatedAt > (existing.updatedAt || 0)
          ? { ...existing, updatedAt: candidateUpdatedAt }
          : existing,
      );
    } else {
      resolved.push(toFallbackMeta(candidate));
    }
  }

  const universe = mergeSessionUniverse(resolved, storeSessions);
  const familyTimes = computeFamilyTimestamps(universe);
  const sameWsRank = (id: string): number => (candidateById.get(id)?.sameWorkspace ? 0 : 1);

  const sortedSessions = resolved.slice().sort((a, b) => {
    const wsDiff = sameWsRank(a.id) - sameWsRank(b.id);
    if (wsDiff !== 0) return wsDiff;
    const ftDiff = (familyTimes.get(b.id) ?? b.updatedAt) - (familyTimes.get(a.id) ?? a.updatedAt);
    if (ftDiff !== 0) return ftDiff;
    const uDiff = b.updatedAt - a.updatedAt;
    if (uDiff !== 0) return uDiff;
    return (orderIndex.get(a.id) ?? 0) - (orderIndex.get(b.id) ?? 0);
  });

  return { sortedSessions, universe, candidateById };
}

/**
 * 为候选生成位置分组回退所需的 `chatMode` / `cwd` / `workspaceId`（当 store 尚未收录该会话时生效）。
 */
export function resolveCandidateFallbackFields(
  candidate: SessionLinkCandidate,
  validWorkspaceIds?: ReadonlySet<string>,
): { chatMode: 'chat' | 'work'; cwd: string; workspaceId?: string } {
  const wsKey = typeof candidate.workspaceKey === 'string' ? candidate.workspaceKey : '';
  const wsId = wsKey.startsWith('ws:') ? wsKey.slice(3) : undefined;
  const matchedWs = Boolean(wsId && validWorkspaceIds?.has(wsId));
  const isChat = candidate.kind === 'chat';
  return {
    chatMode: isChat ? 'chat' : 'work',
    cwd: isChat
      ? (candidate.cwd ?? '')
      : (candidate.cwd || (wsKey && wsKey !== 'chat' ? wsKey : '')),
    ...(matchedWs && wsId ? { workspaceId: wsId } : {}),
  };
}

/**
 * 将宿主当前工作区 / 含 `sameWorkspace` 候选的位置组稳定提至最前，并规范化内部哈希分组标签。
 */
export function promoteCurrentWorkspaceGroups<
  T extends { id: string },
  G extends { key: string; label: string; sessions: readonly T[] },
>(
  groups: readonly G[],
  candidateById: ReadonlyMap<string, SessionLinkCandidate>,
  options?: {
    hostGroupKey?: string;
    sameWorkspaceLabel?: string;
    otherWorkspaceLabel?: string;
  },
): Array<G & { isCurrentWorkspace: boolean }> {
  const hostGroupKey = options?.hostGroupKey;
  const tagged = groups.map((g, idx) => {
    const isCurrentWorkspace = Boolean(
      (hostGroupKey !== undefined && g.key === hostGroupKey) ||
        g.sessions.some((s) => candidateById.get(s.id)?.sameWorkspace === true),
    );
    const opaqueLabel = /^(?:ws:|h:)/i.test(g.label);
    const label =
      opaqueLabel && (options?.sameWorkspaceLabel || options?.otherWorkspaceLabel)
        ? (isCurrentWorkspace ? options.sameWorkspaceLabel : options.otherWorkspaceLabel) ?? g.label
        : g.label;
    return {
      group: label === g.label ? g : { ...g, label },
      idx,
      isCurrentWorkspace,
    };
  });

  tagged.sort((a, b) => {
    if (a.isCurrentWorkspace !== b.isCurrentWorkspace) {
      return a.isCurrentWorkspace ? -1 : 1;
    }
    return a.idx - b.idx;
  });

  return tagged.map(({ group, isCurrentWorkspace }) => ({
    ...group,
    isCurrentWorkspace,
  }));
}
