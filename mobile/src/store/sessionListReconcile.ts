import {
  mergeSessionListTitles,
  upsertSessionSummary,
  type PendingSessionTitle,
  type SessionTitleVersion,
} from '@shared/sessionTitle';

import type { SessionSummary } from '../rpc/protocol';

/** 旧桌面（`session.rename` 只回 `{}`）的本地改名账（纯内存，不持久化）：
 *  服务端不提供标题版本号，随后到达的无版本 session.list / session.updated 会把
 *  乐观标题当成旧值合并回去。这笔账在被带版本的回执/同标题回声结算前，顶住
 *  无版本旧数据；2 分钟过期放行（见 @shared/sessionTitle）。 */
export const pendingSessionTitles = new Map<string, PendingSessionTitle>();

/** 仅供单测：清空 pending 改名账（模块级状态会跨用例保留）。 */
export function __resetPendingSessionTitlesForTest(): void {
  pendingSessionTitles.clear();
}

/** 仅供单测：读取 pending 改名账当前标题。 */
export function __peekPendingSessionTitleForTest(sessionId: string): string | undefined {
  return pendingSessionTitles.get(sessionId)?.title;
}

/** 归档列表请求代次（与 remoteStore 的 sessionListEpoch 同构但独立计数）：
 *  refreshAll 与 refreshArchivedSessions 共用，旧回包不覆盖新回包。 */
let archivedListEpoch = 0;

export function nextArchivedListEpoch(): number {
  return ++archivedListEpoch;
}

export function isCurrentArchivedListEpoch(epoch: number): boolean {
  return epoch === archivedListEpoch;
}

export function mergeVisibleSessions<T extends SessionTitleVersion & { id: string }>(
  current: readonly T[],
  incoming: readonly T[],
): T[] {
  return mergeSessionListTitles(current, incoming, pendingSessionTitles);
}

export function mergeArchivedSessions<T extends SessionTitleVersion & { id: string }>(
  current: readonly T[],
  incoming: readonly T[],
): T[] {
  return mergeSessionListTitles(current, incoming, pendingSessionTitles);
}

export function upsertSession<T extends SessionTitleVersion & { id: string }>(
  current: readonly T[],
  incoming: T | undefined,
): T[] {
  return upsertSessionSummary(current, incoming, pendingSessionTitles);
}

export interface RenameSessionDeps {
  sessions: () => SessionSummary[];
  setSessions: (updater: (sessions: SessionSummary[]) => SessionSummary[]) => void;
  call: <T>(method: string, params: unknown) => Promise<T>;
  isBuried: (sessionId: string) => boolean;
  refresh: () => Promise<void>;
}

/** 重命名：乐观更新 + 版本化回执合并。返回 false = RPC 失败（调用方据此决定关层/提示）。
 *  旧桌面只回 `{}` 时记 pending 标题，随后到达的无版本旧列表不得把乐观标题盖回去。 */
export async function renameSessionAction(
  deps: RenameSessionDeps,
  sessionId: string,
  title: string,
): Promise<boolean> {
  const before = deps.sessions().find((s) => s.id === sessionId);
  if (before) deps.setSessions((sessions) => sessions.map((s) => (s.id === sessionId ? { ...s, title } : s)));
  // 先记账再发 RPC：旧桌面在位时，回包前到达的旧列表就可能把乐观标题冲掉。
  pendingSessionTitles.set(sessionId, { title, at: Date.now() });
  try {
    const receipt = await deps.call<SessionSummary | undefined>('session.rename', { sessionId, title });
    const echoed = !!receipt && typeof receipt.id === 'string' && receipt.id === sessionId;
    if (echoed) {
      // 版本化回执 = 服务端已确认这次改名；只结算本次改名的账，期间的新改名保留。
      if (typeof receipt.titleUpdatedAt === 'number' && pendingSessionTitles.get(sessionId)?.title === title) {
        pendingSessionTitles.delete(sessionId);
      }
      // 迟到回执不复活已归档/已删除会话：墓碑在拦，或列表已无该会话时只丢弃回执本体。
      if (!deps.isBuried(sessionId) && deps.sessions().some((s) => s.id === sessionId)) {
        deps.setSessions((sessions) => upsertSessionSummary(sessions, receipt, pendingSessionTitles));
      }
    }
    return true;
  } catch {
    // 失败回滚：仅当本地仍是本次乐观值才还原；pending 同理只结算本次的。
    if (pendingSessionTitles.get(sessionId)?.title === title) pendingSessionTitles.delete(sessionId);
    const cur = deps.sessions().find((s) => s.id === sessionId);
    if (before && cur && cur.title === title && cur.titleUpdatedAt === before.titleUpdatedAt) {
      deps.setSessions((sessions) =>
        sessions.map((s) => (s.id === sessionId ? { ...s, title: before.title, titleUpdatedAt: before.titleUpdatedAt } : s)),
      );
    }
    void deps.refresh();
    return false;
  }
}


/** 归档切片：只有仍是最新归档代次的回包才落地（旧回包整份让位）。 */
export function archivedPatchFor(
  epoch: number,
  current: SessionSummary[],
  incoming: SessionSummary[],
): { archivedSessions?: SessionSummary[]; archivedLoaded?: true } {
  if (!isCurrentArchivedListEpoch(epoch)) return {};
  return { archivedSessions: mergeArchivedSessions(current, incoming), archivedLoaded: true };
}

export interface RefreshArchivedDeps {
  call: <T>(method: string) => Promise<T>;
  current: () => SessionSummary[];
  set: (patch: { archivedSessions: SessionSummary[]; archivedLoaded: true }) => void;
}

/** 归档列表刷新：乱序让位 + 形状守卫 + 版本/pending 合并。 */
export async function refreshArchivedSessionsAction(deps: RefreshArchivedDeps): Promise<void> {
  const epoch = nextArchivedListEpoch();
  try {
    const archivedSessions = await deps.call<SessionSummary[]>('session.listArchived');
    if (!isCurrentArchivedListEpoch(epoch)) return;
    if (!Array.isArray(archivedSessions)) {
      const prev = deps.current();
      deps.set({ archivedSessions: Array.isArray(prev) ? prev : [], archivedLoaded: true });
      return;
    }
    deps.set({ archivedSessions: mergeArchivedSessions(deps.current(), archivedSessions), archivedLoaded: true });
  } catch {
    if (!isCurrentArchivedListEpoch(epoch)) return;
    const prev = deps.current();
    deps.set({ archivedSessions: Array.isArray(prev) ? prev : [], archivedLoaded: true });
  }
}
