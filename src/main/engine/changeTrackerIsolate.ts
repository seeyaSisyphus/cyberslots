/**
 * changeTrackerIsolate — 派生隔离 Worktree 所需的只读门禁汇总与多根归属纯谓词。
 *
 * 从 `changeTracker.ts` 拆分出独立叶子模块，控制 `changeTracker.ts` 与
 * `changeTrackerAttribution.ts` 分支体量低于 `arch-budget-guard` 400 上限。
 */

import type { ShadowRefusal } from '@shared/types';
import { pathKeyOf, pathOpsForPaths } from '../util/pathFlavor';
import { canonicalPathOf } from '../util/pathIdentity';
import { isOutsideRootRel, normRel } from './changeTrackerSemantic';
import type {
  FileToolWindow,
  InFlightTurnStart,
  PendingTurn,
  SessionIsolateChangeCheck,
  SessionState,
} from './changeTrackerTypes';

export interface IsolateCheckHost {
  readonly sessions: Map<string, SessionState>;
  readonly corruptLedgers: ReadonlySet<string>;
  readonly pendingTurns: Map<string, PendingTurn>;
  readonly inFlightTurnStarts: Map<string, InFlightTurnStart>;
  readonly closedInFlightStarts: Map<string, InFlightTurnStart[]>;
  readonly fileToolWindows: Map<string, Map<string, FileToolWindow>>;
  readonly sessionRoots: Map<string, string>;
  awaitRebind(sessionId: string): Promise<void>;
  ensureLoaded(sessionId: string): void;
  shadowCheckForRoot(root: string): { refusal: ShadowRefusal | null; unavailable: boolean };
  closedAndScanningPendings(sessionId: string): PendingTurn[];
  relOf(root: string, abs: string): string;
}

function candidateRootsFor(
  fallbackRoot: string,
  sessionId: string,
  rootsFor?: (sid: string) => readonly string[] | undefined,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (r: string | undefined): void => {
    if (!r) return;
    const key = pathKeyOf(r);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(r);
  };
  add(fallbackRoot);
  if (rootsFor) {
    for (const r of rootsFor(sessionId) ?? []) add(r);
  }
  return out;
}

/** 绝对路径是否落入会话任一工作区根内（双口径兼容 symlink 根，不再只认 activeCwd）。 */
export function isAbsInsideAnySessionRoot(
  abs: string,
  fallbackRoot: string,
  sessionId: string,
  rootsFor?: (sid: string) => readonly string[] | undefined,
): boolean {
  const roots = candidateRootsFor(fallbackRoot, sessionId, rootsFor);
  if (roots.length === 0) return true;
  for (const r of roots) {
    if (!isOutsideRootRel(normRel(r, abs))) return true;
    const canon = canonicalPathOf(r);
    if (pathKeyOf(canon) !== pathKeyOf(r) && !isOutsideRootRel(normRel(canon, abs))) return true;
  }
  return false;
}

/** 相对某个 baseRoot 的路径是否落入会话任一工作区根内（绝对化后逐根判归属）。 */
export function isRelInsideAnySessionRoot(
  rel: string,
  baseRoot: string,
  sessionId: string,
  rootsFor?: (sid: string) => readonly string[] | undefined,
): boolean {
  if (!isOutsideRootRel(rel)) return true;
  if (!baseRoot) return false;
  const abs = pathOpsForPaths(baseRoot, rel).resolve(baseRoot, rel);
  return isAbsInsideAnySessionRoot(abs, baseRoot, sessionId, rootsFor);
}

/** 指定工具的直报路径中是否存在任一落入会话工作区根（任一根）的路径。 */
export function isAnyToolPathInWorkspace(
  toolPaths: ReadonlyMap<string, ReadonlySet<string>> | undefined,
  toolKey: string,
  baseRoot: string | undefined,
  sessionId: string,
  rootsFor?: (sid: string) => readonly string[] | undefined,
): boolean {
  const paths = toolPaths?.get(toolKey);
  if (!paths || paths.size === 0) return false;
  const root = baseRoot ?? '';
  for (const rel of paths) {
    if (isRelInsideAnySessionRoot(rel, root, sessionId, rootsFor)) return true;
  }
  return false;
}

/** 进行中 PendingTurn 是否存在落入任一工作区根的待扫路径（files / toolPaths）。 */
export function hasInRootPendingPaths(
  pending: PendingTurn,
  fallbackRoot: string,
  sessionId: string,
  rootsFor?: (sid: string) => readonly string[] | undefined,
): boolean {
  const baseRoot = pending.root ?? fallbackRoot;
  for (const rel of pending.files) {
    if (isRelInsideAnySessionRoot(rel, baseRoot, sessionId, rootsFor)) return true;
  }
  if (pending.toolPaths) {
    for (const set of pending.toolPaths.values()) {
      for (const rel of set) {
        if (isRelInsideAnySessionRoot(rel, baseRoot, sessionId, rootsFor)) return true;
      }
    }
  }
  return false;
}

function shadowCheckDualKey(
  host: IsolateCheckHost,
  root: string,
): { refusal: ShadowRefusal | null; unavailable: boolean } {
  if (!root) return { refusal: null, unavailable: false };
  const rawCheck = host.shadowCheckForRoot(root);
  const canon = canonicalPathOf(root);
  if (pathKeyOf(canon) === pathKeyOf(root)) return rawCheck;
  const canonCheck = host.shadowCheckForRoot(canon);
  return {
    refusal: rawCheck.refusal ?? canonCheck.refusal,
    unavailable: rawCheck.unavailable || canonCheck.unavailable,
  };
}

/** 派生隔离 Worktree 前的轻量只读门禁检查（绝不调用 shadow.ensure 触发慢扫）。 */
export async function inspectForIsolateInTracker(
  host: IsolateCheckHost,
  sessionId: string,
  primaryRoot: string,
  extraRoots?: readonly string[],
): Promise<SessionIsolateChangeCheck> {
  await host.awaitRebind(sessionId);
  host.ensureLoaded(sessionId);
  let ledgerUnavailable = host.corruptLedgers.has(sessionId);

  let shadowRefusal: ShadowRefusal | null = null;
  let shadowUnavailable = false;
  const checkRootShadow = (r: string): void => {
    const res = shadowCheckDualKey(host, r);
    if (res.unavailable) shadowUnavailable = true;
    if (!shadowRefusal && res.refusal) shadowRefusal = res.refusal;
  };
  checkRootShadow(primaryRoot);
  if (extraRoots) {
    for (const r of extraRoots) checkRootShadow(r);
  }

  const pending = host.pendingTurns.get(sessionId);
  const inFlight = host.inFlightTurnStarts.get(sessionId);
  const closedInFlights = host.closedInFlightStarts.get(sessionId) ?? [];
  const hasPrePendingWin = (host.fileToolWindows.get(sessionId)?.size ?? 0) > 0;
  const closedList = host.closedAndScanningPendings(sessionId);
  let closedScanPending = closedList.length > 0 || closedInFlights.length > 0 || pending?.closed === true;
  let openTurnPending = Boolean((pending && !pending.closed) || inFlight);
  let openTurnUnverifiedWrite = Boolean(
    (pending &&
      !pending.closed &&
      (pending.allowUnattributed || pending.opaqueWrites || pending.anySuccessfulMutation)) ||
      inFlight?.hasMutation ||
      (inFlight?.windows?.size ?? 0) > 0 ||
      hasPrePendingWin,
  );

  const s = host.sessions.get(sessionId);
  const hasBaseline = Boolean(s?.baselineHash);
  let missingBaselineAfterTurns = Boolean(s && s.nextTurnSeq > 1 && !s.baselineHash);
  let unverifiedClosedTurn = Boolean(s?.unverifiedClosedTurn);
  let priorRootChangeRecorded = Boolean(s?.priorRootChangeRecorded);

  const changedPaths = new Map<string, string>();
  const addChangedPath = (targetRoot: string, rawPath: string): void => {
    const effectiveRoot = targetRoot || primaryRoot;
    const abs = effectiveRoot ? pathOpsForPaths(effectiveRoot, rawPath).resolve(effectiveRoot, rawPath) : rawPath;
    const rel = effectiveRoot ? host.relOf(effectiveRoot, abs) : rawPath;
    const scopeKey = effectiveRoot ? pathKeyOf(effectiveRoot) : '';
    const dedupKey = `${scopeKey}\u0000${rel}`;
    if (!changedPaths.has(dedupKey)) {
      changedPaths.set(dedupKey, abs);
    }
  };
  const collectInFlight = (fallbackRoot: string, inf: InFlightTurnStart): void => {
    const effectiveRoot = inf.root || fallbackRoot;
    for (const path of inf.files) addChangedPath(effectiveRoot, path);
    for (const path of inf.shellNamed) addChangedPath(effectiveRoot, path);
    if (inf.toolPaths) {
      for (const paths of inf.toolPaths.values()) {
        for (const path of paths) addChangedPath(effectiveRoot, path);
      }
    }
  };
  const collectPending = (fallbackRoot: string, p: PendingTurn): void => {
    const effectiveRoot = p.root || fallbackRoot;
    for (const path of p.files) addChangedPath(effectiveRoot, path);
    if (p.shellNamed) for (const path of p.shellNamed) addChangedPath(effectiveRoot, path);
    if (p.toolPaths) {
      for (const paths of p.toolPaths.values()) {
        for (const path of paths) addChangedPath(effectiveRoot, path);
      }
    }
  };
  const collectSession = (targetRoot: string, state: SessionState | undefined): void => {
    if (!state) return;
    for (const path of state.touched.keys()) addChangedPath(targetRoot, path);
    for (const path of state.accepted.keys()) addChangedPath(targetRoot, path);
  };

  collectSession(primaryRoot, s);
  if (pending) collectPending(primaryRoot, pending);
  if (inFlight) collectInFlight(primaryRoot, inFlight);
  for (const cInFlight of closedInFlights) collectInFlight(primaryRoot, cInFlight);
  for (const closed of closedList) collectPending(primaryRoot, closed);

  if (s && s.linked.size > 0) {
    const queue: Array<{ id: string; sourceRoot: string }> = [...s.linked.entries()].map(([id, sourceRoot]) => ({
      id,
      sourceRoot,
    }));
    const visited = new Set<string>([sessionId]);
    while (queue.length > 0) {
      const next = queue.shift()!;
      if (visited.has(next.id)) continue;
      visited.add(next.id);
      await host.awaitRebind(next.id);
      host.ensureLoaded(next.id);
      if (host.corruptLedgers.has(next.id)) ledgerUnavailable = true;

      const linkedRoot = next.sourceRoot || host.sessionRoots.get(next.id) || primaryRoot;
      checkRootShadow(linkedRoot);

      const lp = host.pendingTurns.get(next.id);
      const lInFlight = host.inFlightTurnStarts.get(next.id);
      const lClosedInFlights = host.closedInFlightStarts.get(next.id) ?? [];
      const lPreWin = (host.fileToolWindows.get(next.id)?.size ?? 0) > 0;
      const lClosed = host.closedAndScanningPendings(next.id);
      if (lClosed.length > 0 || lClosedInFlights.length > 0 || lp?.closed === true) closedScanPending = true;
      if ((lp && !lp.closed) || lInFlight) openTurnPending = true;
      if (
        (lp && !lp.closed && (lp.allowUnattributed || lp.opaqueWrites || lp.anySuccessfulMutation)) ||
        lInFlight?.hasMutation ||
        (lInFlight?.windows?.size ?? 0) > 0 ||
        lPreWin
      ) {
        openTurnUnverifiedWrite = true;
      }
      const ls = host.sessions.get(next.id);
      if (ls && ls.nextTurnSeq > 1 && !ls.baselineHash) missingBaselineAfterTurns = true;
      if (ls?.unverifiedClosedTurn) unverifiedClosedTurn = true;
      if (ls?.priorRootChangeRecorded) priorRootChangeRecorded = true;
      collectSession(linkedRoot, ls);
      if (lp) collectPending(linkedRoot, lp);
      if (lInFlight) collectInFlight(linkedRoot, lInFlight);
      for (const cInFlight of lClosedInFlights) collectInFlight(linkedRoot, cInFlight);
      for (const c of lClosed) collectPending(linkedRoot, c);

      if (ls && ls.linked.size > 0) {
        for (const [childId, childRoot] of ls.linked.entries()) {
          if (!visited.has(childId)) queue.push({ id: childId, sourceRoot: childRoot });
        }
      }
    }
  }

  return {
    shadowUnavailable,
    shadowRefusal,
    ledgerUnavailable,
    closedScanPending,
    openTurnPending,
    openTurnUnverifiedWrite,
    unverifiedClosedTurn,
    ...(priorRootChangeRecorded ? { priorRootChangeRecorded: true } : {}),
    inFlightScan: closedScanPending || openTurnPending,
    hasBaseline,
    missingBaselineAfterTurns,
    changedCount: changedPaths.size,
    ...(changedPaths.size > 0 ? { changedAbsPaths: [...changedPaths.values()] } : {}),
  };
}

export interface RebindIsolateHistoryHost {
  readonly sessions: Map<string, SessionState>;
  readonly corruptLedgers: ReadonlySet<string>;
  readonly pendingTurns: Map<string, PendingTurn>;
  readonly inFlightTurnStarts: Map<string, InFlightTurnStart>;
  readonly closedInFlightStarts: Map<string, InFlightTurnStart[]>;
  readonly fileToolWindows: Map<string, Map<string, FileToolWindow>>;
  readonly sessionRoots: Map<string, string>;
  sessionCwdFor?: (sessionId: string) => string | undefined;
  sessionWorkspaceRootsFor?: (sessionId: string) => readonly string[] | undefined;
  ensureLoaded(sessionId: string): void;
}

function inFlightHasEvidence(inf: InFlightTurnStart | undefined): boolean {
  if (!inf) return false;
  return Boolean(
    inf.hasMutation ||
      (inf.windows?.size ?? 0) > 0 ||
      inf.files.size > 0 ||
      inf.shellNamed.size > 0 ||
      (inf.toolPaths?.size ?? 0) > 0,
  );
}

function hasDirtyPendingOrWindows(host: RebindIsolateHistoryHost, sessionId: string): boolean {
  if ((host.fileToolWindows.get(sessionId)?.size ?? 0) > 0) return true;
  const pending = host.pendingTurns.get(sessionId);
  if (!pending || pending.closed) return false;
  const fallbackRoot = pending.root ?? host.sessionRoots.get(sessionId) ?? host.sessionCwdFor?.(sessionId) ?? '';
  return Boolean(
    pending.allowUnattributed ||
      pending.opaqueWrites === true ||
      pending.anySuccessfulMutation === true ||
      (pending.shellNamed?.size ?? 0) > 0 ||
      hasInRootPendingPaths(pending, fallbackRoot, sessionId, host.sessionWorkspaceRootsFor),
  );
}

/**
 * 多根同工作区换根（`preserveIsolateHistory: true`）前收集不可丢失的隔离门禁历史：
 * 覆盖自身与 linked 子会话的改动/损坏/缺失基线，以及会被 `clearState` 清空的在途回合写证据。
 */
export function detectRebindIsolateHistory(
  host: RebindIsolateHistoryHost,
  sessionId: string,
  preserveOpen: InFlightTurnStart | undefined,
  preservedClosed: ReadonlySet<InFlightTurnStart>,
): { prevUnverified: boolean; prevPriorRoot: boolean } {
  host.ensureLoaded(sessionId);
  const prevState = host.sessions.get(sessionId);
  const missingBaseline = Boolean(prevState && prevState.nextTurnSeq > 1 && !prevState.baselineHash);
  let prevUnverified = Boolean(prevState?.unverifiedClosedTurn || missingBaseline);
  let prevPriorRoot = Boolean(
    host.corruptLedgers.has(sessionId) ||
      prevState?.priorRootChangeRecorded ||
      prevState?.touched.size ||
      prevState?.accepted.size,
  );

  // clearState 无论 preserveOpen 与否都会清空 fileToolWindows 与 pendingTurns，必须无条件核查。
  if (hasDirtyPendingOrWindows(host, sessionId)) prevUnverified = true;
  if (!preserveOpen && inFlightHasEvidence(host.inFlightTurnStarts.get(sessionId))) {
    prevUnverified = true;
  }
  const closedInFlights = host.closedInFlightStarts.get(sessionId) ?? [];
  if (closedInFlights.some((inf) => !preservedClosed.has(inf) && inFlightHasEvidence(inf))) {
    prevUnverified = true;
  }

  // linked 子会话历史改动/损坏/缺失基线与在途写证据（clearState 会清空 s.linked，换根前必须折叠入宿主标记）。
  if (prevState && prevState.linked.size > 0 && !(prevUnverified && prevPriorRoot)) {
    const queue = [...prevState.linked.keys()];
    const visited = new Set<string>([sessionId]);
    while (queue.length > 0) {
      const childId = queue.shift()!;
      if (visited.has(childId)) continue;
      visited.add(childId);
      host.ensureLoaded(childId);
      if (host.corruptLedgers.has(childId)) prevPriorRoot = true;
      const ls = host.sessions.get(childId);
      if (
        ls?.unverifiedClosedTurn ||
        (ls && ls.nextTurnSeq > 1 && !ls.baselineHash) ||
        hasDirtyPendingOrWindows(host, childId) ||
        inFlightHasEvidence(host.inFlightTurnStarts.get(childId)) ||
        (host.closedInFlightStarts.get(childId) ?? []).some(inFlightHasEvidence)
      ) {
        prevUnverified = true;
      }
      if (ls?.priorRootChangeRecorded || ls?.touched.size || ls?.accepted.size) {
        prevPriorRoot = true;
      }
      if (ls && ls.linked.size > 0) {
        for (const grandId of ls.linked.keys()) {
          if (!visited.has(grandId)) queue.push(grandId);
        }
      }
    }
  }

  return { prevUnverified, prevPriorRoot };
}
