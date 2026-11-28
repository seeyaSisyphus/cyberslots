import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import type { SessionChangeEntry, SessionRevertResult, UndoPreview, UndoSkipReason } from '@shared/ipc';
import type { RaceBuilderChangeSummary, RaceBuilderRevertResult } from '@shared/race';

import { log } from '../log/logger';
import { pathKeyOf } from '../util/pathFlavor';
import { isBinaryish, normRel, safeRead, sameBlobHash, semanticCounts } from './changeTrackerSemantic';
import {
  lastTurnStat,
  markAfter,
  turnAfterMark,
  type AcceptedChange,
  type DetailedDiffEntry,
  type DiffEntry,
  type IndexedTurn,
  type PathIndex,
  type PendingTurn,
  type PromptMark,
  type ScopedMerge,
  type SessionState,
  type TurnFileStat,
  type TurnRecord,
} from './changeTrackerTypes';
import type { ShadowGit, ShadowOpContext } from './shadowGit';

export interface UndoHost {
  shadow: ShadowGit;
  pendingTurns: Map<string, PendingTurn>;
  closedPendings: Map<string, PendingTurn[]>;
  awaitRebind(sessionId: string): Promise<void>;
  clearDiffCaches(): void;
  ensureLoaded(sessionId: string): void;
  ensureCanonicalPaths(sessionId: string, root: string): void;
  state(sessionId: string): SessionState;
  canonicalAbs(root: string, rawPath: string): string;
  pathIndexFor(root: string): PathIndex;
  isGitInvisible(root: string, abs: string): boolean;
  relOf(root: string, abs: string): string;
  ledgeredByOther(sessionId: string, root: string, rel: string, index?: PathIndex): boolean;
  dropTurnFiles(s: SessionState, rel: string): void;
  persist(sessionId: string): void;
  isForeign(sessionId: string, root: string, rel: string, abs: string): boolean;
  turnsFor(root: string, rel: string): IndexedTurn[];
  diffScopeFor(root: string, paths: Iterable<string>): string[] | undefined;
}

export async function mergeTurnsOut(
  shadow: ShadowGit,
  root: string,
  abs: string,
  baselineHash: string,
  turns: TurnRecord[],
  ctx?: ShadowOpContext,
): Promise<ScopedMerge> {
  const original = existsSync(abs) ? safeRead(abs) : null;
  let current = original ?? '';
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i]!;
    const baseRes = await shadow.showChecked(root, t.after, abs, ctx);
    if (baseRes.status === 'error') {
      log.warn('changes', 'mergeTurnsOut aborted: t.after snapshot unreadable', {
        abs,
        hash: t.after.slice(0, 8),
        error: baseRes.error,
        ...ctx,
      });
      return { kind: 'conflict' };
    }
    const otherRes = await shadow.showChecked(root, t.before, abs, ctx);
    if (otherRes.status === 'error') {
      log.warn('changes', 'mergeTurnsOut aborted: t.before snapshot unreadable', {
        abs,
        hash: t.before.slice(0, 8),
        error: otherRes.error,
        ...ctx,
      });
      return { kind: 'conflict' };
    }
    const base = baseRes.content;
    const other = otherRes.content;
    if (base === null && other === null) continue;
    if (isBinaryish(current) || (base !== null && isBinaryish(base)) || (other !== null && isBinaryish(other))) {
      return { kind: 'conflict' };
    }
    const merged = await shadow.merge3(current, base ?? '', other ?? '');
    if (merged.conflicts > 0) return { kind: 'conflict' };
    current = merged.content;
  }
  if (original !== null && current === original) return { kind: 'noop' };
  if (current === '') {
    const baselineRes = await shadow.showChecked(root, baselineHash, abs, ctx);
    if (baselineRes.status === 'error') {
      log.warn('changes', 'mergeTurnsOut aborted delete check: baseline snapshot unreadable', {
        abs,
        hash: baselineHash.slice(0, 8),
        error: baselineRes.error,
        ...ctx,
      });
      return { kind: 'conflict' };
    }
    if (baselineRes.status === 'missing') return { kind: 'delete' };
  }
  return { kind: 'write', content: current };
}

export async function runRevert(
  host: UndoHost,
  sessionId: string,
  root: string,
  path?: string,
  force = false,
  excludePaths?: ReadonlySet<string>,
): Promise<SessionRevertResult> {
  await host.awaitRebind(sessionId);
  host.clearDiffCaches();
  host.ensureLoaded(sessionId);
  host.ensureCanonicalPaths(sessionId, root);
  const s = host.state(sessionId);
  const result: SessionRevertResult = { reverted: [], conflicts: [] };
  const blocked: NonNullable<SessionRevertResult['blocked']> = {};
  if (!s.baselineHash) return result;
  const excludeKeys = excludePaths && excludePaths.size > 0
    ? new Set([...excludePaths].map((p) => pathKeyOf(p)))
    : null;
  const targets = (path ? [path] : [...s.touched.keys()])
    .map((p) => host.canonicalAbs(root, p))
    .filter((abs) => !excludeKeys || !excludeKeys.has(pathKeyOf(abs)));
  if (targets.length === 0) return result;
  const safety = await host.shadow.snapshot(root, { sessionId, caller: 'runRevert' });
  const safetyTs = Date.now();
  const revertIndex = host.pathIndexFor(root);
  const touchedIndex = revertIndex.touched;
  const ownerTurns = new Map<string, TurnRecord[]>();
  for (const [rel, list] of revertIndex.turns) {
    const mine = list.filter((t) => t.sid === sessionId).map((t) => t.turn);
    if (mine.length) ownerTurns.set(rel, mine);
  }
  for (const abs of targets) {
    if (host.isGitInvisible(root, abs)) {
      log.info('changes', 'revert skipped: git-invisible path', { sessionId, path: abs });
      continue;
    }
    const rel = host.relOf(root, abs);
    const shared = (touchedIndex.get(rel)?.size ?? 0) > 1;
    const turns = ownerTurns.get(rel) ?? [];
    let done = false;
    if (!force && turns.length > 0) {
      const eventful = turns.some((t) => t.eventFiles?.includes(rel));
      if (!eventful && host.ledgeredByOther(sessionId, root, rel, revertIndex)) {
        log.info('changes', 'revert refused: fallback-only attribution held by other session', { sessionId, path: abs });
        result.conflicts.push(abs);
        continue;
      }
      const merged = await mergeTurnsOut(host.shadow, root, abs, s.baselineHash, turns, {
        sessionId,
        caller: 'runRevert',
      });
      if (merged.kind === 'noop') {
        done = true;
      } else if (merged.kind === 'delete') {
        try {
          rmSync(abs, { force: true });
          done = true;
        } catch {
          /* ignore */
        }
      } else if (merged.kind === 'write') {
        try {
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, merged.content, 'utf8');
          done = true;
        } catch (err) {
          log.warn('changes', 'scoped revert write failed', { sessionId, path: abs }, err);
        }
      }
    } else if (force || !shared) {
      if (!force && s.lastWriteHash.has(abs)) {
        const recorded = s.lastWriteHash.get(abs);
        const current = await host.shadow.diffStatDetailed(root, s.baselineHash, [normRel(root, abs)], {
          sessionId,
          caller: 'runRevert',
        });
        const entry = current.get(normRel(root, abs));
        if (entry && recorded !== undefined && !sameBlobHash(entry.newHash, recorded)) {
          log.info('changes', 'revert blocked: file changed after ledger claim', { sessionId, path: abs });
          result.conflicts.push(abs);
          blocked[abs] = 'external-after-claim';
          continue;
        }
      }
      if (await host.shadow.revertFile(root, s.baselineHash, abs, { sessionId, caller: 'runRevert' })) done = true;
    }
    if (!done) {
      result.conflicts.push(abs);
      continue;
    }
    result.reverted.push(abs);
    s.touched.delete(abs);
    s.accepted.delete(abs);
    host.dropTurnFiles(s, rel);
  }
  if (safety && result.reverted.length > 0) s.lastUndoSafety = { hash: safety, ts: safetyTs, files: [...result.reverted] };
  if (Object.keys(blocked).length > 0) result.blocked = blocked;
  log.info('changes', 'revert applied', { sessionId, force, scoped: !force, reverted: result.reverted.length, conflicts: result.conflicts.length, blocked: Object.keys(blocked).length });
  host.persist(sessionId);
  return result;
}

async function computeUndoSet(
  host: UndoHost,
  s: SessionState,
  sessionId: string,
  root: string,
  mark: PromptMark,
  opts?: { detectConflicts?: boolean },
): Promise<{
  targets: Map<string, DiffEntry>;
  merges: Map<string, TurnRecord[]>;
  unattributed: number;
  skipped: Map<string, UndoSkipReason>;
}> {
  const skipped = new Map<string, UndoSkipReason>();
  const eligible = new Set<string>();
  const foreign = new Set<string>();
  for (const [abs, ts] of s.touched) {
    if (ts !== 0 && ts < mark.ts) continue;
    const rel = host.relOf(root, abs);
    if (host.isForeign(sessionId, root, rel, abs)) {
      foreign.add(rel);
      continue;
    }
    eligible.add(rel);
  }
  for (const abs of s.accepted.keys()) eligible.add(host.relOf(root, abs));
  const undoCtx: ShadowOpContext = { sessionId, caller: opts?.detectConflicts ? 'runUndoPreview' : 'runUndoRevert' };
  const stat = await host.shadow.diffStat(root, mark.hash, undefined, undoCtx);
  const targets = new Map<string, DiffEntry>();
  const merges = new Map<string, TurnRecord[]>();
  for (const [rel, st] of stat) {
    if (foreign.has(rel)) {
      skipped.set(rel, 'shared-no-attribution');
      continue;
    }
    if (!eligible.has(rel)) {
      if (!skipped.has(rel) && s.suspectTurns.some((t) => t.ts >= mark.ts && t.files.includes(rel))) {
        skipped.set(rel, 'suspect-only');
      }
      continue;
    }
    const inWindow = (t: IndexedTurn): boolean => turnAfterMark(t.turn, mark);
    const turns = host.turnsFor(root, rel)
      .filter((t) => t.sid === sessionId && inWindow(t))
      .map((t) => t.turn);
    if (turns.length > 0) {
      const eventful = host.turnsFor(root, rel).some((t) => t.sid === sessionId && inWindow(t) && t.eventful);
      if (!eventful && host.ledgeredByOther(sessionId, root, rel)) {
        skipped.set(rel, 'shared-no-attribution');
        continue;
      }
      merges.set(rel, turns);
    } else {
      if (host.ledgeredByOther(sessionId, root, rel)) {
        skipped.set(rel, 'shared-no-attribution');
        continue;
      }
      const abs = join(root, rel);
      const recorded = s.lastWriteHash.get(abs);
      if (recorded !== undefined) {
        const current = await host.shadow.diffStatDetailed(root, mark.hash, [rel], undoCtx);
        const entry = current.get(rel);
        if (entry && !sameBlobHash(entry.newHash, recorded)) {
          skipped.set(rel, 'external-after-claim');
          continue;
        }
      }
    }
    targets.set(rel, st);
  }
  for (const rel of eligible) {
    if (stat.has(rel) || skipped.has(rel) || foreign.has(rel)) continue;
    if (host.isGitInvisible(root, join(root, rel))) skipped.set(rel, 'git-invisible');
  }
  if (opts?.detectConflicts && targets.size > 0 && targets.size <= 20) {
    for (const [rel, turns] of [...merges]) {
      try {
        const merged = await mergeTurnsOut(host.shadow, root, join(root, rel), mark.hash, turns, undoCtx);
        if (merged.kind === 'conflict') {
          skipped.set(rel, 'merge-conflict');
          merges.delete(rel);
          targets.delete(rel);
        }
      } catch {
        /* 预检失败：保留原计划 */
      }
    }
  }
  let unattributed = 0;
  for (const rel of stat.keys()) {
    if (targets.has(rel) || skipped.has(rel)) continue;
    unattributed += 1;
  }
  const skippedAbs = new Map<string, UndoSkipReason>();
  for (const [rel, reason] of skipped) skippedAbs.set(join(root, rel), reason);
  return { targets, merges, unattributed, skipped: skippedAbs };
}

export async function runUndoPreview(
  host: UndoHost,
  sessionId: string,
  root: string,
  messageId: string,
): Promise<UndoPreview | null> {
  await host.awaitRebind(sessionId);
  host.ensureLoaded(sessionId);
  host.ensureCanonicalPaths(sessionId, root);
  const s = host.state(sessionId);
  const mark = s.marks.find((m) => m.messageId === messageId);
  if (!mark) return null;
  const { targets, merges, unattributed, skipped: skippedMap } = await computeUndoSet(host, s, sessionId, root, mark, {
    detectConflicts: true,
  });
  const skipped: Record<string, UndoSkipReason> = {};
  for (const abs of [...skippedMap.keys()].sort()) skipped[abs] = skippedMap.get(abs)!;
  const index = host.pathIndexFor(root);
  const files: SessionChangeEntry[] = [];
  for (const [rel, st] of targets) {
    const abs = join(root, rel);
    const turnStats = (merges.get(rel) ?? [])
      .map((t) => t.stats?.[rel])
      .filter((x): x is TurnFileStat => !!x);
    const semantic = semanticCounts(turnStats, { adds: st.adds, dels: st.dels });
    files.push({
      path: abs,
      name: basename(abs),
      adds: semantic.adds,
      dels: semantic.dels,
      status: st.status,
      sessions: index.touched.get(rel)?.size ?? 0,
    });
  }
  const stale: string[] = [];
  const unknown: string[] = [];
  const attributed = [...targets.keys()].filter((rel) => merges.has(rel) && existsSync(join(root, rel)));
  const unsettled =
    host.pendingTurns.has(sessionId) || (host.closedPendings.get(sessionId)?.length ?? 0) > 0;
  if (unsettled) {
    for (const rel of attributed) unknown.push(join(root, rel));
  } else if (attributed.length > 0) {
    const scope = host.diffScopeFor(root, attributed.map((rel) => join(root, rel)));
    const checked =
      scope !== undefined && scope.length === 0
        ? { ok: false, changes: new Map<string, DetailedDiffEntry>() }
        : await host.shadow.diffStatDetailedChecked(root, mark.hash, scope, { sessionId, caller: 'runUndoPreview' });
    for (const rel of attributed) {
      const abs = join(root, rel);
      if (!checked.ok) {
        unknown.push(abs);
        continue;
      }
      const st = lastTurnStat(s, rel, mark);
      if (!st || st.afterHashKnown === false || (st.afterHashKnown !== true && st.afterHash === null)) {
        unknown.push(abs);
        continue;
      }
      const current = checked.changes.get(rel);
      if (!current) continue;
      if (current.newHash === null && current.status !== 'deleted') {
        unknown.push(abs);
        continue;
      }
      if (st.afterHash === null) {
        if (current.status !== 'deleted') stale.push(abs);
        continue;
      }
      if (!sameBlobHash(current.newHash, st.afterHash)) stale.push(abs);
    }
  }
  return {
    files,
    unattributed,
    ...(stale.length > 0 ? { stale } : {}),
    ...(unknown.length > 0 ? { unknown } : {}),
    ...(Object.keys(skipped).length > 0 ? { skipped } : {}),
    ...(mark.sharedTurn === true ? { sharedTurn: true } : {}),
  };
}

export async function runUndoRevert(
  host: UndoHost,
  sessionId: string,
  root: string,
  messageId: string,
): Promise<SessionRevertResult> {
  await host.awaitRebind(sessionId);
  host.clearDiffCaches();
  host.ensureLoaded(sessionId);
  host.ensureCanonicalPaths(sessionId, root);
  const s = host.state(sessionId);
  const blocked: NonNullable<SessionRevertResult['blocked']> = {};
  const mark = s.marks.find((m) => m.messageId === messageId);
  if (!mark) return { reverted: [], conflicts: [] };
  const { targets, merges, skipped } = await computeUndoSet(host, s, sessionId, root, mark);
  log.info('changes', 'undo set planned', { sessionId, targets: targets.size, skipReasons: skipped.size });
  const safety = await host.shadow.snapshot(root, { sessionId, caller: 'runUndoRevert' });
  const safetyTs = Date.now();
  if (safety) log.info('changes', 'undo safety snapshot', { sessionId, hash: safety.slice(0, 12) });
  const reverted = new Set<string>();
  const conflicts: string[] = [];
  let mergeConflicts = 0;
  for (const rel of targets.keys()) {
    const abs = join(root, rel);
    const turns = merges.get(rel);
    if (!turns) {
      if (await host.shadow.revertFile(root, mark.hash, abs, { sessionId, caller: 'runUndoRevert' })) reverted.add(rel);
      continue;
    }
    const merged = await mergeTurnsOut(host.shadow, root, abs, mark.hash, turns, {
      sessionId,
      caller: 'runUndoRevert',
    });
    if (merged.kind === 'conflict') {
      mergeConflicts++;
      conflicts.push(abs);
      log.warn('changes', 'undo merge conflict, file left untouched', { sessionId, path: abs });
      continue;
    }
    if (merged.kind === 'delete') {
      try {
        rmSync(abs, { force: true });
      } catch {
        /* ignore */
      }
    } else if (merged.kind === 'write') {
      try {
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, merged.content, 'utf8');
      } catch (err) {
        log.warn('changes', 'undo scoped write failed', { sessionId, path: abs }, err);
        continue;
      }
    }
    reverted.add(rel);
  }
  if (safety && reverted.size > 0) s.lastUndoSafety = { hash: safety, ts: safetyTs, files: [...reverted].map((rel) => join(root, rel)) };
  for (const abs of [...s.accepted.keys()]) {
    if (reverted.has(normRel(root, abs))) s.accepted.delete(abs);
  }
  s.marks = s.marks.filter((m) => !markAfter(m, mark));
  s.turns = s.turns.filter((t) => !turnAfterMark(t, mark));
  log.info('changes', 'undo revert applied', { sessionId, reverted: reverted.size, mergeConflicts, skipped: skipped.size });
  host.persist(sessionId);
  const result: SessionRevertResult = { reverted: [...reverted].map((rel) => join(root, rel)), conflicts };
  if (Object.keys(blocked).length > 0) result.blocked = blocked;
  return result;
}

export async function runUndoLastRevert(host: UndoHost, sessionId: string, root: string): Promise<string[]> {
  await host.awaitRebind(sessionId);
  host.clearDiffCaches();
  host.ensureLoaded(sessionId);
  host.ensureCanonicalPaths(sessionId, root);
  const s = host.state(sessionId);
  const safety = s.lastUndoSafety;
  if (!safety?.files?.length) return [];
  const restored: string[] = [];
  for (const abs of safety.files) {
    if (host.isGitInvisible(root, abs)) continue;
    if (!(await host.shadow.revertFile(root, safety.hash, abs, { sessionId, caller: 'runUndoLastRevert' }))) continue;
    restored.push(abs);
    s.touched.set(abs, Date.now());
  }
  s.lastUndoSafety = undefined;
  log.info('changes', 'undo-last-revert applied', { sessionId, restored: restored.length });
  host.persist(sessionId);
  return restored;
}

/** 同步汇总多任执行者会话的未接受变更摘要（零 git spawn；用于换执行者 UI 判定回退可用性）。 */
export function computeSessionsTouchedSummary(
  host: UndoHost,
  sessionIds: readonly string[],
  root: string,
  refusedReason?: string,
): RaceBuilderChangeSummary | undefined {
  const uniqueIds = [...new Set(sessionIds.filter(Boolean))];
  if (uniqueIds.length === 0 || !root) return undefined;
  const relFiles = new Set<string>();
  let touchedMissingBaseline = false;
  for (const sid of uniqueIds) {
    host.ensureLoaded(sid);
    host.ensureCanonicalPaths(sid, root);
    const s = host.state(sid);
    if (s.touched.size === 0) continue;
    if (!s.baselineHash) touchedMissingBaseline = true;
    for (const abs of s.touched.keys()) {
      relFiles.add(host.relOf(root, abs));
    }
  }
  const files = [...relFiles].sort();
  if (files.length === 0) {
    return { fileCount: 0, canRollback: !refusedReason };
  }
  const unavailableReason = refusedReason ?? (touchedMissingBaseline ? 'no-baseline' : undefined);
  return {
    fileCount: files.length,
    canRollback: !unavailableReason,
    ...(unavailableReason ? { unavailableReason } : {}),
    files: files.slice(0, 6),
  };
}

type SessionRevertSnapshot = {
  touched: Map<string, number>;
  accepted: Map<string, AcceptedChange>;
  turnFiles: string[][];
  lastUndoSafety: SessionState['lastUndoSafety'];
  revertedBySid: Set<string>;
};

function cloneUndoSafety(safety: SessionState['lastUndoSafety']): SessionState['lastUndoSafety'] {
  if (!safety) return undefined;
  return { ...safety, ...(safety.files ? { files: [...safety.files] } : {}) };
}

function snapshotSessionRevertState(s: SessionState): SessionRevertSnapshot {
  return {
    touched: new Map(s.touched),
    accepted: new Map(s.accepted),
    turnFiles: s.turns.map((t) => [...t.files]),
    lastUndoSafety: cloneUndoSafety(s.lastUndoSafety),
    revertedBySid: new Set(),
  };
}

function restoreSessionRevertState(
  s: SessionState,
  snap: SessionRevertSnapshot,
  unrestoredAbs: ReadonlySet<string>,
  unrestoredRels: ReadonlySet<string>,
): void {
  s.touched = new Map();
  for (const [abs, ts] of snap.touched) {
    if (!unrestoredAbs.has(abs)) s.touched.set(abs, ts);
  }
  s.accepted = new Map();
  for (const [abs, acc] of snap.accepted) {
    if (!unrestoredAbs.has(abs)) s.accepted.set(abs, acc);
  }
  for (let idx = 0; idx < s.turns.length; idx++) {
    const prevFiles = snap.turnFiles[idx];
    if (!prevFiles) continue;
    s.turns[idx]!.files =
      unrestoredRels.size === 0 ? [...prevFiles] : prevFiles.filter((rel) => !unrestoredRels.has(rel));
  }
  const hasUnrestoredForSession = [...snap.touched.keys()].some((abs) => unrestoredAbs.has(abs));
  s.lastUndoSafety = hasUnrestoredForSession ? undefined : cloneUndoSafety(snap.lastUndoSafety);
}

async function rollbackRevertedFiles(
  host: UndoHost,
  root: string,
  safetyHash: string,
  revertedSet: ReadonlySet<string>,
  ctx: ShadowOpContext,
): Promise<Set<string>> {
  const unrestoredAbs = new Set<string>();
  for (const abs of revertedSet) {
    if (host.isGitInvisible(root, abs)) continue;
    let restored = false;
    try {
      restored = await host.shadow.revertFile(root, safetyHash, abs, ctx);
    } catch {
      restored = false;
    }
    if (!restored) {
      // 文件在磁盘与 safetyHash 中都不存在时，磁盘已与安全快照一致，不算未恢复。
      const inSafety = !existsSync(abs)
        ? await host.shadow.showChecked(root, safetyHash, abs, ctx).catch(() => null)
        : null;
      if (inSafety?.status !== 'missing') {
        unrestoredAbs.add(abs);
        log.warn('changes', 'baseline rollback restore failed for file after conflict', {
          root,
          path: abs,
          safetyHash: safetyHash.slice(0, 8),
        });
      }
    }
  }
  return unrestoredAbs;
}

/** 倒序把历任执行者改动干净回退到各自赛前基线（逐回合 3-way merge，保留用户未交集手动改动），并把反悔快照托管给宿主会话。 */
export async function runRevertSessionsToBaseline(
  host: UndoHost,
  sessionIds: readonly string[],
  root: string,
  hostSessionId?: string,
): Promise<RaceBuilderRevertResult> {
  const uniqueIds = [...new Set(sessionIds.filter(Boolean))];
  if (uniqueIds.length === 0 || !root) return { reverted: true, revertedFiles: [] };
  const touchedSids: string[] = [];
  for (const sid of uniqueIds) {
    await host.awaitRebind(sid);
    host.ensureLoaded(sid);
    host.ensureCanonicalPaths(sid, root);
    if (host.state(sid).touched.size > 0) touchedSids.push(sid);
  }
  if (touchedSids.length === 0) return { reverted: true, revertedFiles: [] };

  if (touchedSids.some((sid) => !host.state(sid).baselineHash)) {
    return { reverted: false, reason: 'no-baseline' };
  }

  const safetyHash = await host.shadow.snapshot(root, {
    sessionId: hostSessionId ?? touchedSids[touchedSids.length - 1],
    caller: 'runRevertSessionsToBaseline',
  });
  const safetyTs = Date.now();
  if (!safetyHash) {
    return { reverted: false, reason: 'snapshot-failed' };
  }

  const revertedSet = new Set<string>();
  const conflicts: string[] = [];
  const snapshots = new Map<string, SessionRevertSnapshot>();
  let loopError: unknown;
  try {
    for (let i = touchedSids.length - 1; i >= 0; i--) {
      const sid = touchedSids[i]!;
      host.ensureLoaded(sid);
      host.ensureCanonicalPaths(sid, root);
      snapshots.set(sid, snapshotSessionRevertState(host.state(sid)));
      const res = await runRevert(host, sid, root, undefined, false);
      const snap = snapshots.get(sid)!;
      for (const f of res.reverted) {
        revertedSet.add(f);
        snap.revertedBySid.add(f);
      }
      for (const c of res.conflicts) conflicts.push(c);
      if (conflicts.length > 0) break;
      const st = host.state(sid);
      if (st.lastUndoSafety) {
        st.lastUndoSafety = undefined;
        host.persist(sid);
      }
    }
  } catch (err) {
    loopError = err;
    for (const [sid, snap] of snapshots) {
      const st = host.state(sid);
      for (const abs of snap.touched.keys()) {
        if (!st.touched.has(abs)) {
          revertedSet.add(abs);
          snap.revertedBySid.add(abs);
        }
      }
    }
  }

  if (conflicts.length > 0 || loopError !== undefined) {
    const unrestoredAbs =
      revertedSet.size > 0
        ? await rollbackRevertedFiles(host, root, safetyHash, revertedSet, {
            sessionId: hostSessionId ?? touchedSids[touchedSids.length - 1],
            caller: 'runRevertSessionsToBaseline:rollback',
          })
        : new Set<string>();
    if (revertedSet.size > 0) host.clearDiffCaches();
    for (const [sid, snap] of snapshots) {
      const unrestoredForSid = new Set([...unrestoredAbs].filter((abs) => snap.revertedBySid.has(abs)));
      const unrestoredRelsForSid = new Set([...unrestoredForSid].map((abs) => host.relOf(root, abs)));
      restoreSessionRevertState(host.state(sid), snap, unrestoredForSid, unrestoredRelsForSid);
      host.persist(sid);
    }
    const remainingReverted = [...unrestoredAbs];
    if (remainingReverted.length > 0 && hostSessionId) {
      host.ensureLoaded(hostSessionId);
      const hostState = host.state(hostSessionId);
      hostState.lastUndoSafety = { hash: safetyHash, ts: safetyTs, files: remainingReverted };
      host.persist(hostSessionId);
    }
    log.warn('changes', 'baseline revert rolled back on conflict', {
      root,
      conflicts: conflicts.length,
      attemptedReverts: revertedSet.size,
      unrestored: remainingReverted.length,
      hasError: loopError !== undefined,
    });
    if (loopError !== undefined) throw loopError;
    return { reverted: false, reason: 'conflict', revertedFiles: remainingReverted };
  }

  const revertedFiles = [...revertedSet];
  if (revertedFiles.length > 0 && hostSessionId) {
    host.ensureLoaded(hostSessionId);
    const hostState = host.state(hostSessionId);
    hostState.lastUndoSafety = { hash: safetyHash, ts: safetyTs, files: revertedFiles };
    host.persist(hostSessionId);
  }
  return { reverted: true, revertedFiles };
}
