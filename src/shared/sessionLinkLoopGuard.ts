/**
 * sessionLinkLoopGuard — 跨对话委派环路、深度、扇出、频率与回传自抑门卫（纯函数）。
 *
 * 原则：
 * - 单纯读上下文（`mode: 'read'`）不受环路预算拦截（只受工作区权限与总字符预算控制）；
 * - 任何委派（`mode: 'dispatch'`，含 `ui` 与 `mcp` 两条路）必须过全量环路守卫；
 * - 对处于用户手动停止（`userStopLatch`）或失败锁定（`errorHoldLatch`）中的会话，
 *   禁止自动唤醒回传或自动追派（fail-closed）。
 */

import type {
  SessionLinkLoopReason,
  SessionLinkRecordView,
  SessionLinkSettings,
} from './sessionLink';

export interface SessionLinkLoopCheckInput {
  sourceSessionId: string;
  targetSessionId: string;
  /** 来源当前处于委派链中的调用栈深度（无父链时为 0）。 */
  currentDepth: number;
  /** 当前链路根会话（无父链时为 sourceSessionId）。 */
  rootSessionId: string;
  /** 从 root 到 source 经过的所有会话 id 集合（含 source 本身）。 */
  lineageSessionIds: readonly string[];
  /** 当前会话本轮已发出的 dispatch 次数（UI=0/1；MCP 同回合可多次）。 */
  fanoutInCurrentTurn: number;
  /** 全量（或近窗）活动/历史委派记录，供配对频次与重复去重校验。 */
  recentRecords: readonly SessionLinkRecordView[];
  settings: SessionLinkSettings;
  now: number;
  /** 目标会话是否存在用户主动停止或错误锁存（仅自动回传/MCP 自动追派时检查，UI 显式点击发送除外）。 */
  targetUserStopLatch?: boolean;
  targetErrorHoldLatch?: boolean;
  isAutomated?: boolean;
}

export interface SessionLinkLoopCheckResult {
  allowed: boolean;
  nextDepth: number;
  rootSessionId: string;
  reason?: SessionLinkLoopReason;
}

/** 检定一次跨对话派发是否允许执行，返回下一个链深度或阻断原因。 */
export function evaluateSessionLinkDispatchGuard(
  input: SessionLinkLoopCheckInput,
): SessionLinkLoopCheckResult {
  const rootSessionId = input.rootSessionId || input.sourceSessionId;
  const nextDepth = input.currentDepth + 1;

  if (input.targetSessionId === input.sourceSessionId) {
    return { allowed: false, nextDepth, rootSessionId, reason: 'cycle' };
  }

  // 1. 强环路检测：目标已在当前调用血缘上（A -> B -> A 或 A -> B -> C -> A）
  if (input.lineageSessionIds.includes(input.targetSessionId)) {
    return { allowed: false, nextDepth, rootSessionId, reason: 'cycle' };
  }

  // 2. 最大深度帽
  if (nextDepth > input.settings.maxDepth) {
    return { allowed: false, nextDepth, rootSessionId, reason: 'depth' };
  }

  // 3. 单轮扇出帽
  if (input.fanoutInCurrentTurn >= input.settings.maxFanoutPerTurn) {
    return { allowed: false, nextDepth, rootSessionId, reason: 'fanout' };
  }

  // 4. 自动化场景下的用户停止/错误锁存（防止打断已停止对话或死循环重试）
  if (input.isAutomated) {
    if (input.targetUserStopLatch) {
      return { allowed: false, nextDepth, rootSessionId, reason: 'user_stopped' };
    }
    if (input.targetErrorHoldLatch) {
      return { allowed: false, nextDepth, rootSessionId, reason: 'error_hold' };
    }
  }

  // 5. 同对会话窗口限频（双向配对计数，防止 A 派 B / B 回 A 无父链信息时的乒乓震荡）
  const windowStart = input.now - input.settings.pairRateWindowMs;
  let pairCount = 0;
  for (const rec of input.recentRecords) {
    if (rec.createdAt < windowStart) continue;
    const samePair =
      (rec.sourceSessionId === input.sourceSessionId &&
        rec.targetSessionId === input.targetSessionId) ||
      (rec.sourceSessionId === input.targetSessionId &&
        rec.targetSessionId === input.sourceSessionId);
    if (samePair && rec.status !== 'blocked') {
      pairCount += 1;
    }
  }
  if (pairCount >= input.settings.pairRateMax) {
    return { allowed: false, nextDepth, rootSessionId, reason: 'pair_rate' };
  }

  return { allowed: true, nextDepth, rootSessionId };
}

const ANCESTOR_STATUSES = new Set(['pending', 'running', 'completed']);

function collectCompletedFallbackParents(
  cursor: string,
  rootSessionId: string,
  cursorDepth: number,
  records: readonly SessionLinkRecordView[],
): SessionLinkRecordView[] {
  const active = records.filter(
    (r) => r.targetSessionId === cursor && (r.status === 'pending' || r.status === 'running'),
  );
  if (active.length > 0) return active;
  if (cursorDepth <= 1) return [];
  return records.filter(
    (r) =>
      r.targetSessionId === cursor &&
      r.rootSessionId === rootSessionId &&
      r.depth === cursorDepth - 1 &&
      ANCESTOR_STATUSES.has(r.status),
  );
}

/** 根据正在执行中的源链路反推来源会话当前的调用栈深度与血缘节点集合（优先沿着持久 `parentLinkId` 重建含已完成父代，遇并发/同深度多父代歧义一律 fail-closed）。 */
export function resolveActiveChainLineage(
  sessionId: string,
  records: readonly SessionLinkRecordView[],
): { depth: number; rootSessionId: string; lineage: string[]; activeLinkId?: string; ambiguous: boolean } {
  // 若多条运行中父链同时指向同一会话（并发入链歧义），按 fail-closed 标记 ambiguous
  const activeIncoming = records.filter(
    (r) =>
      r.targetSessionId === sessionId &&
      (r.status === 'pending' || r.status === 'running'),
  );
  if (activeIncoming.length > 1) {
    const union = new Set<string>([sessionId]);
    let maxDepth = 0;
    for (const r of activeIncoming) {
      union.add(r.sourceSessionId);
      if (r.rootSessionId) union.add(r.rootSessionId);
      if (r.depth > maxDepth) maxDepth = r.depth;
    }
    return {
      depth: maxDepth,
      rootSessionId: activeIncoming[0]!.rootSessionId,
      lineage: [...union],
      ambiguous: true,
    };
  }
  const active = activeIncoming[0];
  if (!active) {
    return { depth: 0, rootSessionId: sessionId, lineage: [sessionId], ambiguous: false };
  }

  // 注：rootSessionId 不提前预置进 visited lineage，避免回溯到 depth=1 根节点（sourceSessionId === rootSessionId）时误判自环提前跳出。
  const lineage = new Set<string>([sessionId, active.sourceSessionId]);
  const visitedLinkIds = new Set<string>([active.linkId]);
  const makeResult = (ambiguous: boolean) => {
    if (active.rootSessionId) lineage.add(active.rootSessionId);
    return {
      depth: active.depth,
      rootSessionId: active.rootSessionId,
      lineage: [...lineage],
      activeLinkId: active.linkId,
      ambiguous,
    };
  };
  if (!Number.isInteger(active.depth) || active.depth < 1) {
    return makeResult(true);
  }
  // depth === 1 声称处于根节点发起，却携带 parentLinkId、不一致 rootSessionId 或当前自身仍有活动入链 → 自相矛盾，fail-closed。
  if (active.depth === 1) {
    const hasParentLink = Boolean(active.parentLinkId);
    const rootMismatch = Boolean(active.rootSessionId && active.rootSessionId !== active.sourceSessionId);
    const activeParentAtRoot = records.some(
      (r) =>
        r.linkId !== active.linkId &&
        r.targetSessionId === active.sourceSessionId &&
        (r.status === 'pending' || r.status === 'running'),
    );
    if (hasParentLink || rootMismatch || activeParentAtRoot) {
      return makeResult(true);
    }
  }
  let curRecord: SessionLinkRecordView = active;
  let guard = 0;
  while (guard < 32 && curRecord.depth > 1) {
    guard += 1;
    const cursor = curRecord.sourceSessionId;
    const activeAtCursor = records.filter(
      (r) => r.targetSessionId === cursor && (r.status === 'pending' || r.status === 'running'),
    );
    if (activeAtCursor.length > 1) {
      for (const p of activeAtCursor) lineage.add(p.sourceSessionId);
      return makeResult(true);
    }

    let parent: SessionLinkRecordView | undefined;
    if (curRecord.parentLinkId) {
      parent = records.find(
        (r) =>
          r.linkId === curRecord.parentLinkId &&
          r.targetSessionId === cursor &&
          ANCESTOR_STATUSES.has(r.status),
      );
      if (!parent) {
        return makeResult(true);
      }
    } else {
      const parents = collectCompletedFallbackParents(cursor, active.rootSessionId, curRecord.depth, records);
      if (parents.length !== 1) {
        for (const p of parents) lineage.add(p.sourceSessionId);
        return makeResult(true);
      }
      parent = parents[0]!;
    }
    const expectedParentDepth = curRecord.depth - 1;
    const invalidParent =
      !Number.isInteger(parent.depth) ||
      parent.depth !== expectedParentDepth ||
      parent.depth < 1 ||
      parent.rootSessionId !== active.rootSessionId ||
      visitedLinkIds.has(parent.linkId) ||
      lineage.has(parent.sourceSessionId) ||
      (parent.depth === 1 &&
        (Boolean(parent.parentLinkId) ||
          (Boolean(active.rootSessionId) && parent.sourceSessionId !== active.rootSessionId)));
    if (invalidParent) {
      lineage.add(parent.sourceSessionId);
      return makeResult(true);
    }
    visitedLinkIds.add(parent.linkId);
    lineage.add(parent.sourceSessionId);
    curRecord = parent;
  }

  if (curRecord.depth > 1) {
    return makeResult(true);
  }

  return makeResult(false);
}

/** 判断自动回传是否允许（防重复投递、目标会话锁存、父链被人工中止）。 */
export function canAutoReturnSessionLink(input: {
  record: SessionLinkRecordView;
  alreadyReturned: boolean;
  sourceUserStopLatch?: boolean;
  sourceErrorHoldLatch?: boolean;
  sourceExists: boolean;
  sourceArchived?: boolean;
}): { ok: boolean; reason?: SessionLinkLoopReason | 'missing' | 'disabled' } {
  if (!input.record.awaitReturn) return { ok: false, reason: 'disabled' };
  if (input.alreadyReturned || input.record.status === 'cancelled' || input.record.status === 'blocked') {
    return { ok: false, reason: 'duplicate' };
  }
  if (!input.sourceExists || input.sourceArchived) {
    return { ok: false, reason: 'missing' };
  }
  if (input.sourceUserStopLatch) {
    return { ok: false, reason: 'user_stopped' };
  }
  if (input.sourceErrorHoldLatch) {
    return { ok: false, reason: 'error_hold' };
  }
  return { ok: true };
}
