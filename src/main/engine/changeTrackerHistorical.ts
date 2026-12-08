/**
 * changeTrackerHistorical — 跨会话路径索引构建、存量无回合 E3 错挂判定/自愈与空闲会话历史补账。
 *
 * 独立于 `changeTracker.ts` / `changeTrackerAttribution.ts` / `fileMutationRisk.ts`，
 * 保持纯逻辑零 Electron 依赖、无环依赖，并使核心归因模块维持在架构体量预算内。
 */

import { win32 } from 'node:path';

import type { SessionChangeEntry } from '@shared/ipc';
import type { UnifiedMessage } from '@shared/types';
import { isVirtualPath } from '@shared/virtualPath';
import { log } from '../log/logger';
import { isAbsolutePath, pathKeyOf, pathOpsForPaths } from '../util/pathFlavor';
import { dshExecuteCommand } from './dsh/dshFileEdit';
import {
  applyEvidence,
  commandMayWrite,
  shellNamedPaths,
  shellPathMatches,
  successfulSubagentEdits,
} from './fileMutationRisk';
import { isOutsideRootRel, normRel } from './changeTrackerSemantic';
import type {
  IndexedTurn,
  InFlightTurnStart,
  PathIndex,
  PendingTurn,
  PromptMark,
  SessionState,
  TurnFileStat,
  TurnRecord,
} from './changeTrackerTypes';
import { turnAfterMark } from './changeTrackerTypes';

export interface HistoricalRecoveryStats {
  added: number;
  skipped: number;
  alreadyPresent: number;
}

export interface HistoricalRecoverySummary extends HistoricalRecoveryStats {
  candidates: number;
  aborted?: boolean;
}

export interface HistoricalChangeSink {
  listMerged(sessionId: string, root: string): Promise<SessionChangeEntry[]>;
  baselineChangedPaths(sessionId: string, root: string): Promise<string[]>;
  noteEdit(sessionId: string, path: string, root: string, opts: { toolCallId: string; status: 'completed' }): void;
  noteShellEvidence(
    sessionId: string,
    path: string,
    root: string,
    candidates?: readonly string[],
    stats?: HistoricalRecoveryStats,
  ): string[];
}

export interface BufferClaimHost {
  readonly closedPendings?: Map<string, PendingTurn[]>;
  readonly scanningPendings?: Map<string, PendingTurn[]>;
  readonly inFlightTurnStarts?: Map<string, InFlightTurnStart>;
  readonly closedInFlightStarts?: Map<string, InFlightTurnStart[]>;
  readonly sessionRoots?: ReadonlyMap<string, string>;
  sessionCwdFor?: (sessionId: string) => string | undefined;
  isSessionArchived?: (sessionId: string) => boolean;
}

export interface ForeignHistoricalHost extends BufferClaimHost {
  state(sessionId: string): SessionState;
  pathIndexFor(root: string): PathIndex;
  markLedgerDirty(): void;
  persist(sessionId: string): void;
}

export interface NoteShellEvidenceHost {
  deleted?: ReadonlySet<string>;
  ensureLoaded(sessionId: string): void;
  ensureCanonicalPaths(sessionId: string, root: string): void;
  state(sessionId: string): SessionState;
  pathIndexFor(root: string): PathIndex;
  relOf(root: string, abs: string): string;
  ledgeredByOther(sessionId: string, root: string, rel: string, index: PathIndex): boolean;
  claimedByOther(sessionId: string, root: string, rel: string, sinceTs: number): boolean;
  markLedgerDirty(): void;
  persist(sessionId: string): void;
}

/** 工作区相对路径比较键：Windows 语义统一折叠分隔符与 ASCII 大小写，POSIX 保持大小写敏感。 */
export function relKeyOf(root: string, rel: string): string {
  return pathOpsForPaths(root) === win32 ? rel.split(/[\\/]/).join('/').toLowerCase() : rel;
}

function isWinRoot(root: string): boolean {
  return pathOpsForPaths(root) === win32;
}

export function findKeyByPathKey(
  collection: ReadonlyMap<string, unknown> | ReadonlySet<string> | undefined,
  abs: string,
  root: string,
): string | undefined {
  if (!collection) return undefined;
  if (collection.has(abs)) return abs;
  if (!isWinRoot(root)) return undefined;
  const target = pathKeyOf(abs);
  for (const k of collection.keys()) {
    if (pathKeyOf(k) === target) return k;
  }
  return undefined;
}

export function lookupByPathKey<T>(map: ReadonlyMap<string, T> | undefined, abs: string, root: string): T | undefined {
  const key = findKeyByPathKey(map, abs, root);
  return key !== undefined ? map!.get(key) : undefined;
}

export function hasByPathKey(
  collection: ReadonlyMap<string, unknown> | ReadonlySet<string> | undefined,
  abs: string,
  root: string,
): boolean {
  return findKeyByPathKey(collection, abs, root) !== undefined;
}

export function deleteByPathKey(
  collection: Map<string, unknown> | Set<string> | undefined,
  abs: string,
  root: string,
): boolean {
  if (!collection) return false;
  if (collection.delete(abs)) return true;
  if (!isWinRoot(root)) return false;
  const target = pathKeyOf(abs);
  let removed = false;
  for (const k of [...collection.keys()]) {
    if (pathKeyOf(k) === target && collection.delete(k)) removed = true;
  }
  return removed;
}

export function findKeyByRelKey(
  collection: ReadonlyMap<string, unknown> | ReadonlySet<string> | undefined,
  root: string,
  rel: string,
): string | undefined {
  if (!collection) return undefined;
  if (collection.has(rel)) return rel;
  if (!isWinRoot(root)) return undefined;
  const target = relKeyOf(root, rel);
  for (const k of collection.keys()) {
    if (relKeyOf(root, k) === target) return k;
  }
  return undefined;
}

export function lookupByRelKey<T>(map: ReadonlyMap<string, T> | undefined, root: string, rel: string): T | undefined {
  const key = findKeyByRelKey(map, root, rel);
  return key !== undefined ? map!.get(key) : undefined;
}

export function hasByRelKey(
  collection: ReadonlyMap<string, unknown> | ReadonlySet<string> | undefined,
  root: string,
  rel: string,
): boolean {
  return findKeyByRelKey(collection, root, rel) !== undefined;
}

export function deleteByRelKey(
  collection: Map<string, unknown> | Set<string> | undefined,
  root: string,
  rel: string,
): boolean {
  if (!collection) return false;
  if (collection.delete(rel)) return true;
  if (!isWinRoot(root)) return false;
  const target = relKeyOf(root, rel);
  let removed = false;
  for (const k of [...collection.keys()]) {
    if (relKeyOf(root, k) === target && collection.delete(k)) removed = true;
  }
  return removed;
}

export function lookupTurnStat(
  stats: Record<string, TurnFileStat> | undefined,
  root: string,
  rel: string,
): TurnFileStat | undefined {
  if (!stats) return undefined;
  if (Object.prototype.hasOwnProperty.call(stats, rel)) return stats[rel];
  if (!isWinRoot(root)) return undefined;
  const target = relKeyOf(root, rel);
  for (const [k, v] of Object.entries(stats)) {
    if (relKeyOf(root, k) === target) return v;
  }
  return undefined;
}

export function lastTurnStatForRoot(
  s: Pick<SessionState, 'turns'>,
  rel: string,
  mark: Pick<PromptMark, 'ts' | 'turnSeq'>,
  root: string,
): TurnFileStat | undefined {
  const rootKey = pathKeyOf(root);
  for (let i = s.turns.length - 1; i >= 0; i -= 1) {
    const t = s.turns[i]!;
    if (t.root !== undefined && pathKeyOf(t.root) !== rootKey) continue;
    if (!turnAfterMark(t, mark)) continue;
    const st = lookupTurnStat(t.stats, root, rel);
    if (st) return st;
  }
  return undefined;
}

export function countActiveSessionIds(
  ids: ReadonlySet<string> | undefined,
  selfId: string,
  isSessionArchived?: (id: string) => boolean,
): number {
  if (!ids) return 0;
  if (!isSessionArchived) return ids.size;
  let count = 0;
  for (const id of ids) {
    if (id === selfId || !isSessionArchived(id)) count += 1;
  }
  return count;
}

export function dropTurnFilesForRoot(s: Pick<SessionState, 'turns'>, rel: string, root?: string): boolean {
  const rootKey = root ? pathKeyOf(root) : undefined;
  let changed = false;
  for (const t of s.turns) {
    if (rootKey && t.root !== undefined && pathKeyOf(t.root) !== rootKey) continue;
    const matchRoot = t.root ?? root;
    if (matchRoot) {
      const targetKey = relKeyOf(matchRoot, rel);
      for (let i = t.files.length - 1; i >= 0; i -= 1) {
        if (relKeyOf(matchRoot, t.files[i]!) === targetKey) {
          t.files.splice(i, 1);
          changed = true;
        }
      }
    } else {
      const i = t.files.indexOf(rel);
      if (i >= 0) {
        t.files.splice(i, 1);
        changed = true;
      }
    }
  }
  return changed;
}

/** 重建指定 root 索引前按需加载尚未打开的同根兄弟会话台账。 */
export function loadSiblingLedgersForRoot(
  root: string,
  siblingSessionsForRoot: ((root: string) => Iterable<string>) | undefined,
  loaded: ReadonlySet<string>,
  deleted: ReadonlySet<string>,
  ensureLoaded: (sessionId: string) => void,
): void {
  if (!root || !siblingSessionsForRoot) return;
  for (const sid of siblingSessionsForRoot(root)) {
    if (sid && !loaded.has(sid) && !deleted.has(sid)) {
      ensureLoaded(sid);
    }
  }
}

function buildLegacyTurnMatcher(
  s: SessionState,
  root: string,
  relOf: (r: string, abs: string) => string,
  knownRoot: string | undefined,
  workspaceRoots: readonly string[] | undefined,
) {
  const rootKey = pathKeyOf(root);
  const inRootKeys = new Set<string>();
  const outsideAbs: Array<{ abs: string; pk: string }> = [];
  const collectAbs = (p: string): void => {
    const rel = relOf(root, p);
    if (!isOutsideRootRel(rel)) {
      inRootKeys.add(relKeyOf(root, rel));
    } else {
      outsideAbs.push({ abs: p, pk: pathKeyOf(p) });
    }
  };
  for (const p of s.touched.keys()) collectAbs(p);
  for (const p of s.accepted.keys()) collectAbs(p);

  const otherRootKeys = new Set<string>();
  const otherRoots: string[] = [];
  const addOtherRoot = (r: string | undefined): void => {
    if (!r) return;
    const k = pathKeyOf(r);
    if (k === rootKey || otherRootKeys.has(k)) return;
    otherRootKeys.add(k);
    otherRoots.push(r);
  };
  addOtherRoot(knownRoot);
  for (const r of workspaceRoots ?? []) addOtherRoot(r);
  for (const t of s.turns) addOtherRoot(t.root);

  const matchesOutside = (rel: string, key: string): boolean => {
    if (outsideAbs.length === 0) return false;
    for (const or of otherRoots) {
      for (const item of outsideAbs) {
        const orRel = relOf(or, item.abs);
        if (!isOutsideRootRel(orRel) && relKeyOf(or, orRel) === key) return true;
      }
    }
    const suffix = `/${rel.replace(/^\.\//, '').replace(/\\/g, '/')}`;
    const foldedSuffix = isWinRoot(root) ? suffix.toLowerCase() : suffix;
    for (const item of outsideAbs) {
      if (item.pk.endsWith(foldedSuffix)) return true;
    }
    return false;
  };

  const classify = (t: TurnRecord): { inRootOnly: number; otherOnly: number; both: number } => {
    let inRootOnly = 0;
    let otherOnly = 0;
    let both = 0;
    for (const rel of t.files) {
      if (isOutsideRootRel(rel)) continue;
      const key = relKeyOf(root, rel);
      const inRoot = inRootKeys.has(key);
      const inOther = matchesOutside(rel, key);
      if (inRoot && !inOther) inRootOnly += 1;
      else if (!inRoot && inOther) otherOnly += 1;
      else if (inRoot && inOther) both += 1;
    }
    return { inRootOnly, otherOnly, both };
  };

  return {
    inRootKeys,
    classify,
    matchesTargetForIndex: (t: TurnRecord): boolean => {
      const c = classify(t);
      return c.otherOnly === 0 && c.inRootOnly > 0;
    },
  };
}

/** 按 root 与会话维度提取快照保活集（供 ChangeTracker.keepHashes 委托，确保多根与 legacy 回合不丢保活）。 */
export function collectSessionKeepHashes(
  sessionId: string,
  opts: { root?: string; visited?: Set<string> } | undefined,
  deps: {
    ensureLoaded: (id: string) => void;
    sessions: ReadonlyMap<string, SessionState>;
    sessionRoots: ReadonlyMap<string, string>;
    sessionCwdFor?: (id: string) => string | undefined;
    sessionWorkspaceRootsFor?: (id: string) => readonly string[] | undefined;
    pendingTurns: ReadonlyMap<string, PendingTurn>;
    closedAndScanningPendings: (id: string) => PendingTurn[];
    relOf: (r: string, abs: string) => string;
  },
): string[] {
  const visited = opts?.visited ?? new Set<string>();
  if (visited.has(sessionId)) return [];
  visited.add(sessionId);
  deps.ensureLoaded(sessionId);
  const out = new Set<string>();
  const targetRoot = opts?.root;
  const targetRootKey = targetRoot ? pathKeyOf(targetRoot) : undefined;
  const knownRoot = deps.sessionRoots.get(sessionId) ?? deps.sessionCwdFor?.(sessionId);
  const sameRoot = !targetRootKey || !knownRoot || pathKeyOf(knownRoot) === targetRootKey;
  const s = deps.sessions.get(sessionId);
  if (s) {
    if (sameRoot) {
      if (s.baselineHash) out.add(s.baselineHash);
      for (const m of s.marks) out.add(m.hash);
      if (s.lastUndoSafety) out.add(s.lastUndoSafety.hash);
    }
    let legacyMatcher: ReturnType<typeof buildLegacyTurnMatcher> | undefined;
    for (const t of s.turns) {
      if (!targetRootKey) {
        out.add(t.before);
        out.add(t.after);
        continue;
      }
      if (t.root !== undefined) {
        if (pathKeyOf(t.root) === targetRootKey) {
          out.add(t.before);
          out.add(t.after);
        }
        continue;
      }
      legacyMatcher ??= buildLegacyTurnMatcher(
        s,
        targetRoot!,
        deps.relOf,
        knownRoot,
        deps.sessionWorkspaceRootsFor?.(sessionId),
      );
      const cls = legacyMatcher.classify(t);
      const matched = cls.inRootOnly > 0 || (sameRoot && cls.otherOnly === 0);
      if (matched) {
        out.add(t.before);
        out.add(t.after);
      }
    }
  }
  const addPendingIfRoot = (p: PendingTurn | undefined): void => {
    if (!p?.hash) return;
    if (!targetRootKey) {
      out.add(p.hash);
      return;
    }
    const pRoot = p.root ?? knownRoot;
    if (!pRoot || pathKeyOf(pRoot) === targetRootKey) out.add(p.hash);
  };
  addPendingIfRoot(deps.pendingTurns.get(sessionId));
  for (const p of deps.closedAndScanningPendings(sessionId)) addPendingIfRoot(p);
  if (s) {
    for (const [sourceId, sourceRoot] of s.linked) {
      if (targetRootKey && (!sourceRoot || pathKeyOf(sourceRoot) !== targetRootKey)) continue;
      for (const h of collectSessionKeepHashes(sourceId, { root: opts?.root ?? sourceRoot, visited }, deps)) {
        out.add(h);
      }
    }
  }
  return [...out];
}

/** 按 root 构建跨会话台账路径索引，隔离不同工作区回合、记录权威持有方，并过滤已被更强证据归属他方的存量无回合 E3。 */
export function buildPathIndex(
  sessions: ReadonlyMap<string, SessionState>,
  sessionRoots: ReadonlyMap<string, string>,
  root: string,
  relOf: (root: string, abs: string) => string,
  sessionCwdFor?: (sessionId: string) => string | undefined,
  opts?: {
    isSessionArchived?: (sessionId: string) => boolean;
    sessionWorkspaceRootsFor?: (sessionId: string) => readonly string[] | undefined;
  },
): PathIndex {
  const rootKey = pathKeyOf(root);
  const touched = new Map<string, Set<string>>();
  const accepted = new Map<string, Set<string>>();
  const turns = new Map<string, IndexedTurn[]>();
  const e2 = new Map<string, Set<string>>();
  const strongHeld = new Map<string, Set<string>>();
  const turnlessE3: Array<{ sid: string; key: string }> = [];
  const turnlessAcceptedE3: Array<{ sid: string; key: string }> = [];
  const addTo = (m: Map<string, Set<string>>, key: string, sid: string): void => {
    let set = m.get(key);
    if (!set) m.set(key, (set = new Set()));
    set.add(sid);
  };
  for (const [id, s] of sessions) {
    const knownRoot = sessionRoots.get(id) ?? sessionCwdFor?.(id);
    const inRootAccepted = new Set<string>();
    const inRootAcceptedItems: Array<{ pk: string; key: string }> = [];
    const inRootActivePathKeys = new Set<string>();
    const inRootTouchedItems: Array<{ pk: string; key: string }> = [];

    for (const p of s.accepted.keys()) {
      const rel = relOf(root, p);
      if (isOutsideRootRel(rel)) continue;
      const key = relKeyOf(root, rel);
      const pk = pathKeyOf(p);
      inRootAccepted.add(pk);
      inRootActivePathKeys.add(pk);
      addTo(accepted, key, id);
      inRootAcceptedItems.push({ pk, key });
    }
    for (const p of s.touched.keys()) {
      const rel = relOf(root, p);
      if (isOutsideRootRel(rel)) continue;
      const key = relKeyOf(root, rel);
      const pk = pathKeyOf(p);
      inRootActivePathKeys.add(pk);
      addTo(touched, key, id);
      inRootTouchedItems.push({ pk, key });
    }
    const inRootWriteHash = new Set<string>();
    for (const p of s.lastWriteHash.keys()) {
      const pk = pathKeyOf(p);
      if (!inRootActivePathKeys.has(pk)) continue;
      const rel = relOf(root, p);
      if (isOutsideRootRel(rel)) continue;
      inRootWriteHash.add(pk);
      addTo(strongHeld, relKeyOf(root, rel), id);
    }
    const inRootSettled = new Set<string>();
    for (const p of s.settledPaths?.keys() ?? []) {
      const pk = pathKeyOf(p);
      if (!inRootActivePathKeys.has(pk)) continue;
      const rel = relOf(root, p);
      if (isOutsideRootRel(rel)) continue;
      inRootSettled.add(pk);
      addTo(strongHeld, relKeyOf(root, rel), id);
    }
    const inRootEvidence = new Map<string, string>();
    for (const [p, ev] of s.evidence) {
      const pk = pathKeyOf(p);
      if (!inRootActivePathKeys.has(pk)) continue;
      const rel = relOf(root, p);
      if (isOutsideRootRel(rel)) continue;
      inRootEvidence.set(pk, ev);
      if (ev === 'E1' || ev === 'E2') {
        const key = relKeyOf(root, rel);
        addTo(e2, key, id);
        addTo(strongHeld, key, id);
      }
    }
    const unprovenAcceptedE3: Array<{ pk: string; key: string }> = [];
    for (const { pk, key } of inRootAcceptedItems) {
      const isUnprovenE3 =
        inRootEvidence.get(pk) === 'E3' && !inRootWriteHash.has(pk) && !inRootSettled.has(pk);
      if (isUnprovenE3) unprovenAcceptedE3.push({ pk, key });
      else addTo(strongHeld, key, id);
    }
    for (const { pk, key } of inRootTouchedItems) {
      if (
        inRootEvidence.get(pk) === 'E3' &&
        !inRootWriteHash.has(pk) &&
        !inRootSettled.has(pk) &&
        !inRootAccepted.has(pk)
      ) {
        turnlessE3.push({ sid: id, key });
      }
    }

    let legacyMatcher: ReturnType<typeof buildLegacyTurnMatcher> | undefined;
    for (const t of s.turns) {
      if (t.root !== undefined) {
        if (pathKeyOf(t.root) !== rootKey) continue;
      } else {
        legacyMatcher ??= buildLegacyTurnMatcher(
          s,
          root,
          relOf,
          knownRoot,
          opts?.sessionWorkspaceRootsFor?.(id),
        );
        if (!legacyMatcher.matchesTargetForIndex(t)) continue;
      }
      const eventFilesSet = t.eventFiles ? new Set(t.eventFiles.map((f) => relKeyOf(root, f))) : null;
      for (const rel of t.files) {
        const key = relKeyOf(root, rel);
        if (t.root === undefined && !legacyMatcher!.inRootKeys.has(key)) continue;
        let arr = turns.get(key);
        if (!arr) turns.set(key, (arr = []));
        arr.push({ sid: id, ts: t.ts, eventful: eventFilesSet ? eventFilesSet.has(key) : false, turn: t });
        addTo(strongHeld, key, id);
      }
    }
    for (const { key } of unprovenAcceptedE3) {
      if (turns.get(key)?.some((t) => t.sid === id)) {
        addTo(strongHeld, key, id);
      } else {
        turnlessAcceptedE3.push({ sid: id, key });
      }
    }
  }
  const hasOtherStrongHolder = (sid: string, key: string): boolean => {
    for (const otherId of strongHeld.get(key) ?? []) {
      if (otherId !== sid && !opts?.isSessionArchived?.(otherId)) return true;
    }
    return false;
  };
  for (const { sid, key } of turnlessE3) {
    if (turns.get(key)?.some((t) => t.sid === sid)) continue;
    if (hasOtherStrongHolder(sid, key)) {
      const set = touched.get(key);
      set?.delete(sid);
      if (set && set.size === 0) touched.delete(key);
    }
  }
  for (const { sid, key } of turnlessAcceptedE3) {
    if (hasOtherStrongHolder(sid, key)) {
      const set = accepted.get(key);
      set?.delete(sid);
      if (set && set.size === 0) accepted.delete(key);
    }
  }
  return { root, touched, accepted, turns, e2, strongHeld };
}

function bufferMatchesRoot(
  sessionId: string,
  bufRoot: string | undefined,
  rootKey: string,
  host: Pick<BufferClaimHost, 'sessionRoots' | 'sessionCwdFor'>,
): boolean {
  const effective = bufRoot ?? host.sessionRoots?.get(sessionId) ?? host.sessionCwdFor?.(sessionId);
  return effective === undefined || pathKeyOf(effective) === rootKey;
}

function bufferClaimsRel(
  buf: { files: ReadonlySet<string>; shellNamed?: ReadonlySet<string> },
  root: string,
  rel: string,
): boolean {
  if (hasByRelKey(buf.files, root, rel)) return true;
  if (buf.shellNamed && buf.shellNamed.size > 0 && shellPathMatches(buf.shellNamed, rel, root)) return true;
  return false;
}

/** 按 root、归档隔离与 Windows 大小写语义检查其他会话在途/待扫/正在扫描回合缓冲（含 shellNamed 具名范围）是否已认领目标相对路径。 */
export function hasOtherClaimInBuffers(
  sessionId: string,
  root: string,
  rel: string,
  pendingTurns: Map<string, PendingTurn>,
  host: BufferClaimHost,
): boolean {
  const rootKey = pathKeyOf(root);
  const isOtherActive = (id: string): boolean => id !== sessionId && !host.isSessionArchived?.(id);
  for (const [id, p] of pendingTurns) {
    if (isOtherActive(id) && bufferMatchesRoot(id, p.root, rootKey, host) && bufferClaimsRel(p, root, rel)) {
      return true;
    }
  }
  for (const queueMap of [host.closedPendings, host.scanningPendings]) {
    if (!queueMap) continue;
    for (const [id, list] of queueMap) {
      if (!isOtherActive(id)) continue;
      if (list.some((p) => bufferMatchesRoot(id, p.root, rootKey, host) && bufferClaimsRel(p, root, rel))) {
        return true;
      }
    }
  }
  if (host.inFlightTurnStarts) {
    for (const [id, inf] of host.inFlightTurnStarts) {
      if (isOtherActive(id) && bufferMatchesRoot(id, inf.root, rootKey, host) && bufferClaimsRel(inf, root, rel)) {
        return true;
      }
    }
  }
  if (host.closedInFlightStarts) {
    for (const [id, list] of host.closedInFlightStarts) {
      if (!isOtherActive(id)) continue;
      if (list.some((inf) => bufferMatchesRoot(id, inf.root, rootKey, host) && bufferClaimsRel(inf, root, rel))) {
        return true;
      }
    }
  }
  return false;
}

/** 判定某路径在当前会话中是否属于「无回合记录且无结算归属摘要的历史 E3，但已被其他活跃会话以回合/在途/E1/E2/lastWriteHash/settledPaths/accepted 持有」的存量错挂条目。 */
export function isForeignHistoricalE3Path(
  host: ForeignHistoricalHost,
  pendingTurns: Map<string, PendingTurn>,
  sessionId: string,
  root: string,
  rel: string,
  abs: string,
  index = host.pathIndexFor(root),
): boolean {
  const s = host.state(sessionId);
  if (lookupByPathKey(s.evidence, abs, root) !== 'E3') return false;
  if (hasByPathKey(s.lastWriteHash, abs, root) || hasByPathKey(s.settledPaths, abs, root)) return false;
  const key = relKeyOf(root, rel);
  const turns = index.turns.get(key) ?? [];
  if (turns.some((t) => t.sid === sessionId)) return false;
  for (const id of index.strongHeld.get(key) ?? []) {
    if (id !== sessionId && !host.isSessionArchived?.(id)) return true;
  }
  return hasOtherClaimInBuffers(sessionId, root, rel, pendingTurns, host);
}

/** 保守自愈存量台账中的跨会话误补账 E3：同时清理本会话 `touched` 与错挂 `accepted` + `evidence`，绝不触碰磁盘文件。 */
export function pruneForeignHistoricalE3Entries(
  host: ForeignHistoricalHost,
  pendingTurns: Map<string, PendingTurn>,
  sessionId: string,
  root: string,
  relOf: (root: string, abs: string) => string,
): string[] {
  const s = host.state(sessionId);
  if ((s.touched.size === 0 && s.accepted.size === 0) || s.evidence.size === 0) return [];
  const index = host.pathIndexFor(root);
  const healedRels: string[] = [];
  const healedKeys = new Set<string>();
  const tryHeal = (map: Map<string, unknown>, abs: string): void => {
    if (lookupByPathKey(s.evidence, abs, root) !== 'E3') return;
    const rel = relOf(root, abs);
    if (!isForeignHistoricalE3Path(host, pendingTurns, sessionId, root, rel, abs, index)) return;
    deleteByPathKey(map, abs, root);
    deleteByPathKey(s.evidence, abs, root);
    const rk = relKeyOf(root, rel);
    if (!healedKeys.has(rk)) {
      healedKeys.add(rk);
      healedRels.push(rel);
    }
  };
  for (const abs of [...s.touched.keys()]) tryHeal(s.touched, abs);
  for (const abs of [...s.accepted.keys()]) tryHeal(s.accepted, abs);
  if (healedRels.length > 0) {
    host.markLedgerDirty();
    host.persist(sessionId);
    log.info('changes', 'healed foreign historical E3 entries', {
      sessionId,
      root,
      count: healedRels.length,
      paths: healedRels.slice(0, 20),
    });
  }
  return healedRels;
}

/** 回退前置防误毁判定：已自愈移除、无本会话可信回合、或仅存误接受/误挂 E3 且被他方持有时，即便 `force=true` 也必须拒动。 */
export function isBlockedForeignRevertTarget(opts: {
  healedKeys: ReadonlySet<string>;
  sessionState: SessionState;
  root: string;
  rel: string;
  abs: string;
  ownTurnsCount: number;
  ledgeredByOther: boolean;
  isForeign: boolean;
}): boolean {
  const key = relKeyOf(opts.root, opts.rel);
  if (opts.healedKeys.has(key)) return true;
  if (opts.ownTurnsCount > 0) return false;
  const ev = lookupByPathKey(opts.sessionState.evidence, opts.abs, opts.root);
  if (ev === 'E1' || ev === 'E2') return false;
  if (opts.ledgeredByOther || opts.isForeign) return true;
  return false;
}

/** 集中执行历史 shell 证据写入与跨会话避让（供 ChangeTracker.noteShellEvidence 委托）。 */
export function executeNoteShellEvidence(
  host: NoteShellEvidenceHost,
  sessionId: string,
  rawPath: string,
  root: string,
  candidates?: readonly string[],
  stats?: HistoricalRecoveryStats,
): string[] {
  if (host.deleted?.has(sessionId)) return [];
  host.ensureLoaded(sessionId);
  host.ensureCanonicalPaths(sessionId, root);
  const index = host.pathIndexFor(root);
  const { matched, added, skipped, alreadyPresent, dirty } = applyEvidence(
    host.state(sessionId),
    root,
    rawPath,
    candidates,
    {
      shouldSkip: (_rel, abs) => {
        const rel = host.relOf(root, abs);
        if (host.ledgeredByOther(sessionId, root, rel, index)) return 'ledgered-by-other';
        if (host.claimedByOther(sessionId, root, rel, 0)) return 'claimed-by-other';
        return undefined;
      },
    },
  );
  if (stats) {
    stats.added += added.length;
    stats.skipped += skipped.length;
    stats.alreadyPresent += alreadyPresent.length;
  }
  if (dirty) {
    host.markLedgerDirty();
    host.persist(sessionId);
  }
  for (const item of skipped.slice(0, 20)) {
    log.info('changes', `historical recovery skipped: ${item.reason}`, {
      sessionId,
      root,
      rel: host.relOf(root, item.abs),
      skippedReason: item.reason,
    });
  }
  for (const abs of added.slice(0, 20)) {
    log.info('changes', 'historical recovery candidate matched', {
      sessionId,
      root,
      rel: host.relOf(root, abs),
      tier: 'E3',
    });
  }
  return matched;
}

export async function recoverHistoricalChangeEvidence(
  sink: HistoricalChangeSink,
  sessionId: string,
  root: string,
  messages: readonly UnifiedMessage[],
  opts?: { shouldAbort?: () => boolean },
): Promise<HistoricalRecoverySummary> {
  const stats: HistoricalRecoveryStats = { added: 0, skipped: 0, alreadyPresent: 0 };
  if (opts?.shouldAbort?.()) return { candidates: 0, ...stats, aborted: true };
  const existing = new Set((await sink.listMerged(sessionId, root)).map((entry) => pathKeyOf(entry.path)));
  if (opts?.shouldAbort?.()) return { candidates: 0, ...stats, aborted: true };
  const candidates = await sink.baselineChangedPaths(sessionId, root);
  if (opts?.shouldAbort?.()) return { candidates: candidates.length, ...stats, aborted: true };

  const handled = new Set<string>(existing);
  const candidateEntries = candidates.map((rel) => ({
    rel,
    key: pathKeyOf(pathOpsForPaths(root, rel).join(root, rel)),
  }));
  const resolveAbs = (p: string): string => {
    const ops = pathOpsForPaths(root, p);
    return isAbsolutePath(p) ? p : ops.resolve(root, p);
  };
  for (const message of messages) {
    if (opts?.shouldAbort?.()) return { candidates: candidates.length, ...stats, aborted: true };
    if (message.kind !== 'tool_call') continue;
    if (message.content?.progress?.transcript) {
      const edits = successfulSubagentEdits({
        type: 'tool.upsert',
        turnId: message.turnId,
        toolCallId: message.toolCallId,
        content: message.content,
      });
      for (const edit of edits) {
        const paths = new Set<string>(edit.locations ?? []);
        if (edit.content?.diff?.path) paths.add(edit.content.diff.path);
        for (const path of paths) {
          if (opts?.shouldAbort?.()) return { candidates: candidates.length, ...stats, aborted: true };
          if (isVirtualPath(path)) continue;
          const abs = resolveAbs(path);
          const key = pathKeyOf(abs);
          if (existing.has(key)) {
            stats.alreadyPresent += 1;
            continue;
          }
          sink.noteEdit(sessionId, path, root, { toolCallId: edit.toolCallId, status: 'completed' });
          existing.add(key);
          handled.add(key);
          stats.added += 1;
        }
      }
    }
    if (
      candidateEntries.length > 0 &&
      message.toolKind === 'execute' &&
      message.status !== 'failed' &&
      message.status !== 'canceled'
    ) {
      const command = dshExecuteCommand(message.content?.command ?? '');
      if (!commandMayWrite(command)) continue;
      for (const path of shellNamedPaths(command)) {
        if (opts?.shouldAbort?.()) return { candidates: candidates.length, ...stats, aborted: true };
        if (isVirtualPath(path)) continue;
        const abs = resolveAbs(path);
        const key = pathKeyOf(abs);
        if (existing.has(key)) {
          stats.alreadyPresent += 1;
          continue;
        }
        const remainingEntries = candidateEntries.filter((entry) => !handled.has(entry.key));
        if (remainingEntries.length === 0) continue;
        const matched = sink.noteShellEvidence(
          sessionId,
          path,
          root,
          remainingEntries.map((entry) => entry.rel),
          stats,
        );
        for (const recovered of matched) {
          const rk = pathKeyOf(recovered);
          existing.add(rk);
        }
        const scopeRel = normRel(root, abs);
        const scopeNamed = new Set([scopeRel]);
        for (const entry of remainingEntries) {
          if (shellPathMatches(scopeNamed, entry.rel, root)) handled.add(entry.key);
        }
      }
    }
  }
  return { candidates: candidates.length, ...stats };
}
