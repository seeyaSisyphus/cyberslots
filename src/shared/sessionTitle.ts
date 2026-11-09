export interface SessionTitleVersion {
  title: string;
  titleUpdatedAt?: number;
}

/** 旧桌面（`session.rename` 只回 `{}`）不提供标题版本号：本地发起改名后由这笔
 *  pending 账顶住随后到达的无版本列表/推送，否则旧标题会被静默盖回来。 */
export interface PendingSessionTitle {
  title: string;
  at: number;
}

/** pending 账的寿命：过期后不再拦截，避免别的设备/桌面上的真实变化被永久压制。 */
export const PENDING_SESSION_TITLE_TTL_MS = 2 * 60_000;

function validRevision(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function mergeSessionTitle<T extends SessionTitleVersion>(current: T | undefined, incoming: T): T {
  if (!current) return incoming;
  const currentRevision = validRevision(current.titleUpdatedAt) ? current.titleUpdatedAt : undefined;
  const incomingRevision = validRevision(incoming.titleUpdatedAt) ? incoming.titleUpdatedAt : undefined;
  if (currentRevision === undefined) return incoming;
  if (incomingRevision !== undefined && incomingRevision > currentRevision) return incoming;
  return { ...incoming, title: current.title, titleUpdatedAt: currentRevision };
}

/**
 * 单条投影 + pending 改名账的合并（旧桌面兼容）。
 *
 * 规则：
 *  · 带版本号（`titleUpdatedAt` 有效）= 能表达先后，按版本合并后结算 pending
 *    （新桌面已落库；新旧桌面混用/另一设备改名也走这里）；
 *  · 无版本（旧桌面完全不认识 `titleUpdatedAt`）：同标题说明改名已生效并结算；
 *    不同标题是旧列表回声，保留 pending 标题，且**不伪造版本号**（沿用原值）；
 *  · 超过 `PENDING_SESSION_TITLE_TTL_MS` 一律结算放行，避免压制真实变化。
 */
export function mergeSessionTitleWithPending<T extends SessionTitleVersion>(
  current: T | undefined,
  incoming: T,
  pending: PendingSessionTitle | undefined,
  now = Date.now(),
): { value: T; settled: boolean } {
  const merged = mergeSessionTitle(current, incoming);
  if (!pending) return { value: merged, settled: false };
  if (now - pending.at >= PENDING_SESSION_TITLE_TTL_MS) return { value: merged, settled: true };
  if (validRevision(incoming.titleUpdatedAt)) return { value: merged, settled: true };
  if (incoming.title === pending.title) return { value: merged, settled: true };
  return { value: { ...merged, title: pending.title }, settled: false };
}

export function mergeSessionListTitles<T extends SessionTitleVersion & { id: string }>(
  current: readonly T[],
  incoming: readonly T[],
  pendingTitles?: Map<string, PendingSessionTitle>,
  now = Date.now(),
): T[] {
  const previous = new Map(current.map((item) => [item.id, item]));
  return incoming.map((item) => {
    const pending = pendingTitles?.get(item.id);
    if (!pending) return mergeSessionTitle(previous.get(item.id), item);
    const { value, settled } = mergeSessionTitleWithPending(previous.get(item.id), item, pending, now);
    if (settled) pendingTitles?.delete(item.id);
    return value;
  });
}

export function upsertSessionSummary<T extends SessionTitleVersion & { id: string }>(
  current: readonly T[],
  incoming: T | undefined,
  pendingTitles?: Map<string, PendingSessionTitle>,
  now = Date.now(),
): T[] {
  if (!incoming?.id) return [...current];
  const existing = current.find((item) => item.id === incoming.id);
  const pending = pendingTitles?.get(incoming.id);
  let merged: T;
  if (pending) {
    const res = mergeSessionTitleWithPending(existing, incoming, pending, now);
    if (res.settled) pendingTitles?.delete(incoming.id);
    merged = res.value;
  } else {
    merged = mergeSessionTitle(existing, incoming);
  }
  return [merged, ...current.filter((item) => item.id !== incoming.id)];
}
