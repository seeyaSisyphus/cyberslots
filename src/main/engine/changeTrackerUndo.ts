import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import type { SessionChangeEntry, SessionRevertResult, UndoPreview, UndoSkipReason } from '@shared/ipc';
import type { RaceBuilderChangeSummary, RaceBuilderRevertResult } from '@shared/race';

import { log } from '../log/logger';
import { pathKeyOf } from '../util/pathFlavor';
import { reclaimAbsentConfirmedCreated, reclaimPathConfirmedCreated } from './changeTrackerAttribution';
import {
  buildFilteredUndoSafety,
  countActiveSessionIds,
  deleteByPathKey,
  findCurrentlyShadowSkipped,
  findKeyByPathKey,
  hasByPathKey,
  hasByRelKey,
  isBlockedForeignRevertTarget,
  isFrozenShadowBlobMismatch,
  lastTurnStatForRoot,
  lookupByPathKey,
  lookupByRelKey,
  lookupTurnStat,
  relKeyOf,
} from './changeTrackerHistorical';
import {
  captureFileIdentity,
  capturePreOpState,
  hasSafeParentChain,
  isBinaryish,
  matchesFileBlobHash,
  matchesFileIdentity,
  matchesPreOpState,
  normRel,
  safeRead,
  sameBlobHash,
  semanticCounts,
} from './changeTrackerSemantic';
import {
  markAfter,
  turnAfterMark,
  type AcceptedChange,
  type CreatedFileIdentity,
  type DetailedDiffEntry,
  type DiffEntry,
  type IndexedTurn,
  type InFlightTurnStart,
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
  inFlightTurnStarts?: Map<string, InFlightTurnStart>;
  closedInFlightStarts?: Map<string, InFlightTurnStart[]>;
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
  dropTurnFiles(s: SessionState, rel: string, root?: string): void;
  persist(sessionId: string): void;
  isForeign(sessionId: string, root: string, rel: string, abs: string): boolean;
  turnsFor(root: string, rel: string): IndexedTurn[];
  diffScopeFor(root: string, paths: Iterable<string>): string[] | undefined;
  activeConfirmedNewFiles?(sessionId: string): ReadonlySet<string> | undefined;
  pruneForeignHistoricalE3?(sessionId: string, root: string): string[];
  bumpLifecycleGen?(sessionId: string): void;
  isSessionArchived?: (sessionId: string) => boolean;
  changeFamilyRootFor?: (sessionId: string) => string | undefined;
  /** 保护刚拍完、尚未写入 lastUndoSafety 的安全快照 hash，防并发 GC 误回收（契约 615）。 */
  pinSnapshotHash?(root: string, hash: string | null): () => void;
  /** 登记工作区级活跃快照/回退操作租约（同步生效、finally 释放），消除 snapshot 微任务跳与多文件恢复窗口内的删仓抢跑。 */
  beginActiveOp?(root: string): () => void;
  /** 按根单飞异步预加载同根兄弟会话台账，确保后续 `pathIndexFor(root)` 零同步读盘。 */
  ensureSiblingsLoadedForRoot?(root: string): Promise<void>;
  /** 等待指定会话（或全部会话）异步台账落盘完毕。 */
  flushLedger?(sessionId?: string): Promise<void>;
}

function acquireActiveOp(host: UndoHost, root: string): () => void {
  return host.beginActiveOp ? host.beginActiveOp(root) : () => undefined;
}

function acquireSnapshotPin(host: UndoHost, root: string, hash: string | null): () => void {
  return host.pinSnapshotHash ? host.pinSnapshotHash(root, hash) : () => undefined;
}

function reclaimConfirmedCreatedKey(s: SessionState, abs: string, root: string): boolean {
  const key =
    findKeyByPathKey(s.confirmedCreated, abs, root) ??
    findKeyByPathKey(s.confirmedCreatedMeta, abs, root) ??
    abs;
  const r1 = reclaimPathConfirmedCreated(s, key);
  const r2 = deleteByPathKey(s.confirmedCreated, abs, root);
  const r3 = deleteByPathKey(s.confirmedCreatedMeta, abs, root);
  return r1 || r2 || r3;
}

export async function mergeTurnsOut(
  shadow: ShadowGit,
  root: string,
  abs: string,
  baselineHash: string,
  turns: TurnRecord[],
  ctx?: ShadowOpContext,
): Promise<ScopedMerge> {
  const startIdentity = capturePreOpState(abs, root);
  if (startIdentity === undefined) return { kind: 'conflict' };
  const original = startIdentity ? safeRead(abs) : null;
  let current = original ?? '';
  let latestTurnAfter: string | null = null;
  let sawLatestTurn = false;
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
    if (!sawLatestTurn) {
      latestTurnAfter = base;
      sawLatestTurn = true;
    }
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
    if (baselineRes.status === 'missing') {
      // 防删除-重建 ABA / 外部改写子集后被三方合并归空误删：
      // 仅当磁盘内容与最后一次落账内容一致（或磁盘本就不存在）时才允许非强制回退删盘。
      if (original !== null && sawLatestTurn && original !== latestTurnAfter) {
        return { kind: 'conflict' };
      }
      return { kind: 'delete', expectedIdentity: startIdentity };
    }
  }
  return { kind: 'write', content: current, expectedIdentity: startIdentity };
}

type BaselineMissingProtection = {
  /** 禁止删除/空基线合并的路径（rel → 阻断原因，覆盖普通回退、force=true、undoRevert 与赛马回退）。 */
  protectedReasons: Map<string, 'git-invisible' | 'external-after-claim'>;
  /** 允许进入回退的基线缺失文件在校验瞬间的身份快照（供删盘前同步 TOCTOU 复核）。 */
  verifiedDeleteIds: Map<string, CreatedFileIdentity>;
};

/**
 * 统一的无基线预存/ABA 文件保护闸（覆盖 runRevert / computeUndoSet / runUndoRevert / race 回退）：
 * 对目标快照 `targetHash` 中不存在但当前磁盘现存的文件：
 *   1. 若在 `s.protectedUntracked` 中，一律以 `git-invisible` 阻断；
 *   2. 若在 `s.confirmedCreated` 中，必须通过 `matchesFileIdentity` 复核；失配即判定外部 ABA 替换，
 *      立即撤销 `confirmedCreated` 并持久化写入 `s.protectedUntracked`，无论是否被 `.gitignore` 忽略、
 *      也无论是否 `force=true`，一律阻断删盘；
 *   3. 其余基线缺失文件须同时确认当前树与目标树 `checkIgnored === 'not-ignored'`，且若记有 `lastWriteHash`
 *      则现盘 blob hash 不得偏离（防 E3/旧台账新建文件被外部替换后遭 `force=true` 误删）。
 * 任意探测失败一律 fail-closed 纳入保护集。
 */
async function findProtectedBaselineMissing(
  host: UndoHost,
  s: SessionState,
  root: string,
  targetHash: string,
  items: ReadonlyArray<{ abs: string; rel: string }>,
  ctx: ShadowOpContext,
): Promise<BaselineMissingProtection> {
  const protectedReasons = new Map<string, 'git-invisible' | 'external-after-claim'>();
  const verifiedDeleteIds = new Map<string, CreatedFileIdentity>();
  if (items.length === 0) return { protectedReasons, verifiedDeleteIds };
  const rels = items.map((x) => x.rel);
  const missing: Array<{ abs: string; rel: string }> = [];

  if (typeof host.shadow.pathsInTree === 'function') {
    const inTree = await host.shadow.pathsInTree(root, targetHash, rels);
    if (!inTree.ok) {
      for (const item of items) {
        if (existsSync(item.abs)) protectedReasons.set(item.rel, 'git-invisible');
      }
      return { protectedReasons, verifiedDeleteIds };
    }
    for (const item of items) {
      if (!hasByRelKey(inTree.present, root, item.rel) && existsSync(item.abs)) missing.push(item);
    }
  } else {
    for (const item of items) {
      if (!existsSync(item.abs)) continue;
      const base = await host.shadow.showChecked(root, targetHash, item.abs, ctx);
      if (base.status === 'error') protectedReasons.set(item.rel, 'git-invisible');
      else if (base.status === 'missing') missing.push(item);
    }
  }
  if (missing.length === 0) return { protectedReasons, verifiedDeleteIds };

  const needCheck: Array<{ abs: string; rel: string; abaMismatch?: boolean }> = [];
  let metaDirty = false;
  for (const item of missing) {
    if (hasByPathKey(s.protectedUntracked, item.abs, root)) {
      protectedReasons.set(item.rel, 'git-invisible');
    } else if (hasByPathKey(s.confirmedCreated, item.abs, root)) {
      const expected = lookupByPathKey(s.confirmedCreatedMeta, item.abs, root);
      if (expected && matchesFileIdentity(item.abs, expected, root)) {
        verifiedDeleteIds.set(item.abs, expected);
        continue;
      }
      // 外部删除-重建 ABA 或旧台账缺签名：撤销新建豁免并固化 protectedUntracked，阻止普通与 force=true 误删。
      reclaimConfirmedCreatedKey(s, item.abs, root);
      s.protectedUntracked.add(item.abs);
      metaDirty = true;
      needCheck.push({ ...item, abaMismatch: true });
    } else {
      needCheck.push(item);
    }
  }
  if (metaDirty && ctx.sessionId) host.persist(ctx.sessionId);
  if (needCheck.length === 0) return { protectedReasons, verifiedDeleteIds };

  const needRels = needCheck.map((x) => x.rel);
  const [curCheck, treeCheck, skippedCheck] = await Promise.all([
    typeof host.shadow.checkIgnored === 'function' ? host.shadow.checkIgnored(root, needRels) : Promise.resolve(null),
    typeof host.shadow.checkIgnoredAtTree === 'function'
      ? host.shadow.checkIgnoredAtTree(root, targetHash, needRels)
      : Promise.resolve(null),
    typeof host.shadow.checkShadowSkipped === 'function'
      ? host.shadow.checkShadowSkipped(root, needRels)
      : Promise.resolve(null),
  ]);
  let hashProtectedDirty = false;
  for (const { abs, rel, abaMismatch } of needCheck) {
    if (
      (curCheck && lookupByRelKey(curCheck.states, root, rel) !== 'not-ignored') ||
      (treeCheck && lookupByRelKey(treeCheck.states, root, rel) !== 'not-ignored') ||
      (skippedCheck && (!skippedCheck.ok || hasByRelKey(skippedCheck.skipped, root, rel)))
    ) {
      protectedReasons.set(rel, 'git-invisible');
      continue;
    }
    if (abaMismatch) {
      protectedReasons.set(rel, 'external-after-claim');
      continue;
    }
    const recordedHash = lookupByPathKey(s.lastWriteHash, abs, root);
    if (recordedHash !== undefined && !matchesFileBlobHash(abs, recordedHash)) {
      s.protectedUntracked.add(abs);
      hashProtectedDirty = true;
      protectedReasons.set(rel, 'external-after-claim');
      continue;
    }
    const curId = captureFileIdentity(abs, root);
    if (curId) verifiedDeleteIds.set(abs, curId);
  }
  if (hashProtectedDirty && ctx.sessionId) host.persist(ctx.sessionId);
  return { protectedReasons, verifiedDeleteIds };
}

/** 删盘前同步 TOCTOU 复核：确保待删文件与校验时点完全为同一未替换文件实例（含父目录链无 symlink 与 confirmedCreated 签名二次核验）。 */
function canSafelyDeleteAtExecution(
  s: SessionState,
  root: string,
  abs: string,
  expectedId: CreatedFileIdentity | null | undefined,
): boolean {
  if (!expectedId || !matchesFileIdentity(abs, expectedId, root)) return false;
  if (
    hasByPathKey(s.confirmedCreated, abs, root) &&
    !matchesFileIdentity(abs, lookupByPathKey(s.confirmedCreatedMeta, abs, root), root)
  ) {
    return false;
  }
  return true;
}

/** 带双向 TOCTOU 保护（防写回覆盖外部新建/修改/父目录 symlink 逃逸 + 防删盘误删外部替换）的直接 `shadow.revertFile` 封装。 */
async function revertFileGuarded(
  host: UndoHost,
  s: SessionState,
  root: string,
  targetHash: string,
  abs: string,
  verifiedDeleteIds: ReadonlyMap<string, CreatedFileIdentity>,
  initialPreOpStates: ReadonlyMap<string, CreatedFileIdentity | null | undefined>,
  ctx: ShadowOpContext,
): Promise<'ok' | 'toctou' | 'failed'> {
  const preOpKey = findKeyByPathKey(initialPreOpStates, abs, root);
  const preOpId = preOpKey !== undefined ? initialPreOpStates.get(preOpKey) : capturePreOpState(abs, root);
  const expectedDeleteId = lookupByPathKey(verifiedDeleteIds, abs, root) ?? preOpId;
  let deleteBlocked = false;
  let overwriteBlocked = false;
  const ok = await host.shadow.revertFile(root, targetHash, abs, ctx, {
    canDelete: () => {
      const pass = canSafelyDeleteAtExecution(s, root, abs, expectedDeleteId);
      if (!pass) deleteBlocked = true;
      return pass;
    },
    canOverwrite: () => {
      const pass = matchesPreOpState(abs, preOpId, root);
      if (!pass) overwriteBlocked = true;
      return pass;
    },
  });
  if (ok) return 'ok';
  if (deleteBlocked || overwriteBlocked || !matchesPreOpState(abs, preOpId, root)) {
    if (deleteBlocked || hasByPathKey(s.confirmedCreated, abs, root) || hasByPathKey(verifiedDeleteIds, abs, root)) {
      reclaimConfirmedCreatedKey(s, abs, root);
      s.protectedUntracked.add(abs);
    }
    return 'toctou';
  }
  return 'failed';
}

export async function runRevert(
  host: UndoHost,
  sessionId: string,
  root: string,
  path?: string,
  force = false,
  excludePaths?: ReadonlySet<string>,
  postRevertStates?: Map<string, CreatedFileIdentity | null | undefined>,
): Promise<SessionRevertResult> {
  // 同步入口即持活跃操作租约，覆盖 awaitRebind / findCurrentlyShadowSkipped / snapshot 全程，彻底阻断并发 destroyShadowRepo 穿透。
  const releaseActiveOp = acquireActiveOp(host, root);
  let releaseSafetyPin: () => void = () => undefined;
  try {
  host.bumpLifecycleGen?.(sessionId);
  await host.awaitRebind(sessionId);
  await host.ensureSiblingsLoadedForRoot?.(root);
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
  const healedKeys = new Set((host.pruneForeignHistoricalE3?.(sessionId, root) ?? []).map((r) => relKeyOf(root, r)));
  let targets: string[];
  if (path) {
    const canonicalTarget = host.canonicalAbs(root, path);
    if (excludeKeys?.has(pathKeyOf(canonicalTarget))) return result;
    const targetRel = host.relOf(root, canonicalTarget);
    const belongs =
      hasByPathKey(s.touched, canonicalTarget, root) ||
      hasByPathKey(s.accepted, canonicalTarget, root) ||
      host.turnsFor(root, targetRel).some((t) => t.sid === sessionId);
    if (!belongs) {
      log.info('changes', 'revert refused: path does not belong to session', { sessionId, path: canonicalTarget });
      result.conflicts.push(canonicalTarget);
      return result;
    }
    targets = [findKeyByPathKey(s.touched, canonicalTarget, root) ?? canonicalTarget];
  } else {
    targets = [...s.touched.keys()]
      .map((p) => host.canonicalAbs(root, p))
      .filter((abs) => !excludeKeys || !excludeKeys.has(pathKeyOf(abs)));
  }
  if (targets.length === 0) return result;
  const initialPreOpStates = new Map<string, CreatedFileIdentity | null | undefined>();
  for (const abs of targets) {
    if (!host.isGitInvisible(root, abs)) initialPreOpStates.set(abs, capturePreOpState(abs, root));
  }
  const revertCandidates: Array<{ abs: string; rel: string }> = [];
  for (const abs of targets) {
    if (host.isGitInvisible(root, abs)) continue;
    revertCandidates.push({ abs, rel: host.relOf(root, abs) });
  }
  // 回退改盘前采集当前被大文件/媒体过滤冻结的路径：
  // 1) lastWriteHash 校验绝不信任冻结索引中的陈旧 newHash；
  // 2) safety 树中不含这些路径的真实盘面字节，写入 lastUndoSafety 时必须排除，防止撤销回退截断大文件。
  const preRevertCurrentlySkipped = await findCurrentlyShadowSkipped(
    host.shadow,
    root,
    revertCandidates.map((c) => c.rel),
  );
  const safety = await host.shadow.snapshot(root, { sessionId, caller: 'runRevert' });
  releaseSafetyPin = acquireSnapshotPin(host, root, safety);
  const safetyTs = Date.now();
  const revertIndex = host.pathIndexFor(root);
  const touchedIndex = revertIndex.touched;
  const ownerTurns = new Map<string, TurnRecord[]>();
  for (const [rel, list] of revertIndex.turns) {
    const mine = list.filter((t) => t.sid === sessionId).map((t) => t.turn);
    if (mine.length) ownerTurns.set(rel, mine);
  }
  const { protectedReasons, verifiedDeleteIds } = await findProtectedBaselineMissing(
    host,
    s,
    root,
    s.baselineHash,
    revertCandidates,
    { sessionId, caller: 'runRevert' },
  );
  const revertedConfirmedCreated: string[] = [];
  const revertedDeletedFiles: string[] = [];
  for (const abs of targets) {
    if (host.isGitInvisible(root, abs)) {
      log.info('changes', 'revert skipped: git-invisible path', { sessionId, path: abs });
      continue;
    }
    const rel = host.relOf(root, abs);
    const relKey = relKeyOf(root, rel);
    const protectedReason = lookupByRelKey(protectedReasons, root, rel);
    if (protectedReason) {
      // 无影子基线受保护/ABA 文件：无论有无 turns 或 force=true，均禁止删除或空基线三方合并，fail-closed 记入 conflicts + blocked。
      log.info('changes', 'revert blocked: protected untracked/ignored/ABA path without baseline', {
        sessionId,
        path: abs,
        reason: protectedReason,
      });
      result.conflicts.push(abs);
      blocked[abs] = protectedReason;
      continue;
    }
    const shared =
      countActiveSessionIds(touchedIndex.get(relKey), sessionId, host.isSessionArchived, host.changeFamilyRootFor) > 1;
    const turns = ownerTurns.get(relKey) ?? [];
    const ledgeredOther = host.ledgeredByOther(sessionId, root, rel, revertIndex);
    const foreign = host.isForeign(sessionId, root, rel, abs);
    if (
      isBlockedForeignRevertTarget({
        healedKeys,
        sessionState: s,
        root,
        rel,
        abs,
        ownTurnsCount: turns.length,
        ledgeredByOther: ledgeredOther,
        isForeign: foreign,
      })
    ) {
      log.info('changes', 'revert refused: foreign historical E3 or unowned path held by other session', {
        sessionId,
        path: abs,
      });
      result.conflicts.push(abs);
      continue;
    }
    let done = false;
    if (!force && turns.length > 0) {
      const eventful = turns.some((t) => t.eventFiles?.some((f) => relKeyOf(root, f) === relKey));
      if (!eventful && ledgeredOther) {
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
        const expectedDeleteId = lookupByPathKey(verifiedDeleteIds, abs, root) ?? merged.expectedIdentity;
        if (
          !hasSafeParentChain(root, abs) ||
          (!matchesPreOpState(abs, null, root) && !canSafelyDeleteAtExecution(s, root, abs, expectedDeleteId))
        ) {
          log.warn('changes', 'revert delete aborted: file identity changed or unsafe parent symlink during async merge (TOCTOU)', {
            sessionId,
            path: abs,
          });
          if (hasByPathKey(s.confirmedCreated, abs, root)) reclaimConfirmedCreatedKey(s, abs, root);
          s.protectedUntracked.add(abs);
          result.conflicts.push(abs);
          blocked[abs] = 'external-after-claim';
          continue;
        }
        try {
          rmSync(abs, { force: true });
          done = true;
        } catch (err) {
          log.warn('changes', 'scoped revert delete failed', { sessionId, path: abs }, err);
        }
      } else if (merged.kind === 'write') {
        const expectedWriteKey = findKeyByPathKey(initialPreOpStates, abs, root);
        const expectedWriteId = expectedWriteKey !== undefined ? initialPreOpStates.get(expectedWriteKey) : merged.expectedIdentity;
        if (!matchesPreOpState(abs, expectedWriteId, root) || !matchesPreOpState(abs, merged.expectedIdentity, root)) {
          log.warn('changes', 'revert write aborted: file changed, recreated, or unsafe parent symlink during async merge (TOCTOU)', {
            sessionId,
            path: abs,
          });
          result.conflicts.push(abs);
          blocked[abs] = 'external-after-claim';
          continue;
        }
        try {
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, merged.content, { encoding: 'utf8', flag: expectedWriteId === null ? 'wx' : 'w' });
          done = true;
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
            result.conflicts.push(abs);
            blocked[abs] = 'external-after-claim';
            continue;
          }
          log.warn('changes', 'scoped revert write failed', { sessionId, path: abs }, err);
        }
      }
    } else if (!force && (shared || ledgeredOther || foreign)) {
      log.info('changes', 'revert refused: unattributed path held by other session', { sessionId, path: abs });
      result.conflicts.push(abs);
      continue;
    } else {
      if (!force && hasByPathKey(s.lastWriteHash, abs, root)) {
        const recorded = lookupByPathKey(s.lastWriteHash, abs, root);
        const nrel = normRel(root, abs);
        if (
          recorded !== undefined &&
          hasByRelKey(preRevertCurrentlySkipped, root, nrel) &&
          (await isFrozenShadowBlobMismatch(host.shadow, abs, recorded))
        ) {
          log.info('changes', 'revert blocked: shadow-skipped file changed after ledger claim', { sessionId, path: abs });
          result.conflicts.push(abs);
          blocked[abs] = 'external-after-claim';
          continue;
        }
        const current = await host.shadow.diffStatDetailed(root, s.baselineHash, [nrel], {
          sessionId,
          caller: 'runRevert',
        });
        const entry = lookupByRelKey(current, root, nrel);
        if (entry && recorded !== undefined && !sameBlobHash(entry.newHash, recorded)) {
          log.info('changes', 'revert blocked: file changed after ledger claim', { sessionId, path: abs });
          result.conflicts.push(abs);
          blocked[abs] = 'external-after-claim';
          continue;
        }
      }
      const rf = await revertFileGuarded(host, s, root, s.baselineHash, abs, verifiedDeleteIds, initialPreOpStates, {
        sessionId,
        caller: 'runRevert',
      });
      if (rf === 'ok') {
        done = true;
      } else if (rf === 'toctou') {
        result.conflicts.push(abs);
        blocked[abs] = 'external-after-claim';
        continue;
      }
    }
    if (!done) {
      result.conflicts.push(abs);
      continue;
    }
    result.reverted.push(abs);
    postRevertStates?.set(abs, capturePreOpState(abs, root));
    deleteByPathKey(s.touched, abs, root);
    deleteByPathKey(s.accepted, abs, root);
    deleteByPathKey(s.settledPaths, abs, root);
    if (!existsSync(abs)) {
      revertedDeletedFiles.push(abs);
      if (reclaimConfirmedCreatedKey(s, abs, root)) {
        revertedConfirmedCreated.push(abs);
      }
    }
    host.dropTurnFiles(s, rel, root);
  }
  reclaimAbsentConfirmedCreated(s, host.activeConfirmedNewFiles?.(sessionId));
  if (result.reverted.length > 0) {
    // 一旦发生真实改盘回退，单槽 lastUndoSafety 必须同步覆写（全被滤空或 safety 失败时清空旧槽，绝不残留更早无关文件的反悔快照）。
    s.lastUndoSafety = safety
      ? buildFilteredUndoSafety({
          hash: safety,
          ts: safetyTs,
          root,
          revertedAbs: result.reverted,
          confirmedCreated: revertedConfirmedCreated,
          deletedFiles: revertedDeletedFiles,
          currentlySkipped: preRevertCurrentlySkipped,
          relOf: (r, p) => host.relOf(r, p),
        })
      : undefined;
  }
  if (Object.keys(blocked).length > 0) result.blocked = blocked;
  log.info('changes', 'revert applied', { sessionId, force, scoped: !force, reverted: result.reverted.length, conflicts: result.conflicts.length, blocked: Object.keys(blocked).length });
  host.persist(sessionId);
  return result;
  } finally {
    host.clearDiffCaches();
    releaseSafetyPin();
    releaseActiveOp();
    await host.flushLedger?.(sessionId);
  }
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
  verifiedDeleteIds: Map<string, CreatedFileIdentity>;
}> {
  const skipped = new Map<string, UndoSkipReason>();
  const eligible = new Set<string>();
  const eligibleKeys = new Set<string>();
  const foreignKeys = new Set<string>();
  for (const [abs, ts] of s.touched) {
    if (ts !== 0 && ts < mark.ts) continue;
    const rel = host.relOf(root, abs);
    const key = relKeyOf(root, rel);
    if (host.isForeign(sessionId, root, rel, abs)) {
      foreignKeys.add(key);
      continue;
    }
    eligible.add(rel);
    eligibleKeys.add(key);
  }
  for (const abs of s.accepted.keys()) {
    const rel = host.relOf(root, abs);
    eligible.add(rel);
    eligibleKeys.add(relKeyOf(root, rel));
  }
  const undoCtx: ShadowOpContext = { sessionId, caller: opts?.detectConflicts ? 'runUndoPreview' : 'runUndoRevert' };
  const stat = await host.shadow.diffStat(root, mark.hash, undefined, undoCtx);
  const rootKey = pathKeyOf(root);
  const targets = new Map<string, DiffEntry>();
  const merges = new Map<string, TurnRecord[]>();
  for (const [rel, st] of stat) {
    const key = relKeyOf(root, rel);
    if (foreignKeys.has(key)) {
      skipped.set(rel, 'shared-no-attribution');
      continue;
    }
    if (!eligibleKeys.has(key)) {
      if (
        !skipped.has(rel) &&
        s.suspectTurns.some(
          (t) =>
            (!t.root || pathKeyOf(t.root) === rootKey) &&
            t.ts >= mark.ts &&
            t.files.some((f) => relKeyOf(root, f) === key),
        )
      ) {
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
      const abs = host.canonicalAbs(root, rel);
      const recorded = lookupByPathKey(s.lastWriteHash, abs, root);
      if (recorded !== undefined) {
        const currentlySkipped = await findCurrentlyShadowSkipped(host.shadow, root, [rel]);
        if (hasByRelKey(currentlySkipped, root, rel) && (await isFrozenShadowBlobMismatch(host.shadow, abs, recorded))) {
          skipped.set(rel, 'external-after-claim');
          continue;
        }
        const current = await host.shadow.diffStatDetailed(root, mark.hash, [rel], undoCtx);
        const entry = lookupByRelKey(current, root, rel);
        if (entry && !sameBlobHash(entry.newHash, recorded)) {
          skipped.set(rel, 'external-after-claim');
          continue;
        }
      }
    }
    targets.set(rel, st);
  }
  let verifiedDeleteIds = new Map<string, CreatedFileIdentity>();
  if (targets.size > 0) {
    const protection = await findProtectedBaselineMissing(
      host,
      s,
      root,
      mark.hash,
      [...targets.keys()].map((rel) => ({ rel, abs: host.canonicalAbs(root, rel) })),
      undoCtx,
    );
    verifiedDeleteIds = protection.verifiedDeleteIds;
    for (const [rel, reason] of protection.protectedReasons) {
      skipped.set(rel, reason);
      targets.delete(rel);
      merges.delete(rel);
    }
  }
  const unstatEligible: Array<{ rel: string; abs: string }> = [];
  for (const rel of eligible) {
    const key = relKeyOf(root, rel);
    if (hasByRelKey(stat, root, rel) || hasByRelKey(skipped, root, rel) || foreignKeys.has(key)) continue;
    const abs = host.canonicalAbs(root, rel);
    if (host.isGitInvisible(root, abs) || hasByPathKey(s.protectedUntracked, abs, root)) {
      skipped.set(rel, 'git-invisible');
    } else if (lookupByPathKey(s.evidence, abs, root) === 'E2' && existsSync(abs)) {
      unstatEligible.push({ rel, abs });
    }
  }
  if (unstatEligible.length > 0) {
    const rels = unstatEligible.map((x) => x.rel);
    const [check, skipCheck] = await Promise.all([
      typeof host.shadow.checkIgnored === 'function' ? host.shadow.checkIgnored(root, rels) : Promise.resolve(null),
      typeof host.shadow.checkShadowSkipped === 'function' ? host.shadow.checkShadowSkipped(root, rels) : Promise.resolve(null),
    ]);
    for (const { rel } of unstatEligible) {
      const ignored = check ? lookupByRelKey(check.states, root, rel) !== 'not-ignored' : false;
      const shadowSkipped = skipCheck !== null && (!skipCheck.ok || hasByRelKey(skipCheck.skipped, root, rel));
      if (ignored || shadowSkipped) skipped.set(rel, 'git-invisible');
    }
  }
  if (opts?.detectConflicts && targets.size > 0 && targets.size <= 20) {
    for (const [rel, turns] of [...merges]) {
      try {
        const merged = await mergeTurnsOut(host.shadow, root, host.canonicalAbs(root, rel), mark.hash, turns, undoCtx);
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
  for (const [rel, reason] of skipped) skippedAbs.set(host.canonicalAbs(root, rel), reason);
  return { targets, merges, unattributed, skipped: skippedAbs, verifiedDeleteIds };
}

export async function runUndoPreview(
  host: UndoHost,
  sessionId: string,
  root: string,
  messageId: string,
): Promise<UndoPreview | null> {
  await host.awaitRebind(sessionId);
  await host.ensureSiblingsLoadedForRoot?.(root);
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
    const abs = host.canonicalAbs(root, rel);
    const turnStats = (merges.get(rel) ?? [])
      .map((t) => lookupTurnStat(t.stats, root, rel))
      .filter((x): x is TurnFileStat => !!x);
    const semantic = semanticCounts(turnStats, { adds: st.adds, dels: st.dels });
    files.push({
      path: abs,
      name: basename(abs),
      adds: semantic.adds,
      dels: semantic.dels,
      status: st.status,
      sessions: countActiveSessionIds(
        index.touched.get(relKeyOf(root, rel)),
        sessionId,
        host.isSessionArchived,
        host.changeFamilyRootFor,
      ),
    });
  }
  const stale: string[] = [];
  const unknown: string[] = [];
  const attributed = [...targets.keys()].filter((rel) => merges.has(rel) && existsSync(join(root, rel)));
  const unsettled =
    host.pendingTurns.has(sessionId) ||
    (host.closedPendings.get(sessionId)?.length ?? 0) > 0 ||
    (host.inFlightTurnStarts?.has(sessionId) ?? false) ||
    (host.closedInFlightStarts?.get(sessionId)?.length ?? 0) > 0;
  if (unsettled) {
    for (const rel of attributed) unknown.push(host.canonicalAbs(root, rel));
  } else if (attributed.length > 0) {
    const scope = host.diffScopeFor(root, attributed.map((rel) => host.canonicalAbs(root, rel)));
    const [checked, currentlySkipped] = await Promise.all([
      scope !== undefined && scope.length === 0
        ? Promise.resolve({ ok: false, changes: new Map<string, DetailedDiffEntry>() })
        : host.shadow.diffStatDetailedChecked(root, mark.hash, scope, { sessionId, caller: 'runUndoPreview' }),
      findCurrentlyShadowSkipped(host.shadow, root, attributed),
    ]);
    for (const rel of attributed) {
      const abs = host.canonicalAbs(root, rel);
      if (!checked.ok) {
        unknown.push(abs);
        continue;
      }
      const st = lastTurnStatForRoot(s, rel, mark, root);
      if (!st || st.afterHashKnown === false || (st.afterHashKnown !== true && st.afterHash === null)) {
        unknown.push(abs);
        continue;
      }
      if (hasByRelKey(currentlySkipped, root, rel)) {
        if (st.afterHash === null || (await isFrozenShadowBlobMismatch(host.shadow, abs, st.afterHash))) {
          stale.push(abs);
        }
        continue;
      }
      const current = lookupByRelKey(checked.changes, root, rel);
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
  // 同步入口即持活跃操作租约，覆盖 awaitRebind / computeUndoSet / findCurrentlyShadowSkipped / snapshot 全程。
  const releaseActiveOp = acquireActiveOp(host, root);
  let releaseSafetyPin: () => void = () => undefined;
  try {
  host.bumpLifecycleGen?.(sessionId);
  await host.awaitRebind(sessionId);
  await host.ensureSiblingsLoadedForRoot?.(root);
  host.clearDiffCaches();
  host.ensureLoaded(sessionId);
  host.ensureCanonicalPaths(sessionId, root);
  const s = host.state(sessionId);
  const blocked: NonNullable<SessionRevertResult['blocked']> = {};
  const mark = s.marks.find((m) => m.messageId === messageId);
  if (!mark) return { reverted: [], conflicts: [] };
  const initialPreOpStates = new Map<string, CreatedFileIdentity | null | undefined>();
  for (const abs of [...s.touched.keys(), ...s.accepted.keys()]) {
    if (!host.isGitInvisible(root, abs) && !initialPreOpStates.has(abs)) {
      initialPreOpStates.set(abs, capturePreOpState(abs, root));
    }
  }
  const { targets, merges, skipped, verifiedDeleteIds } = await computeUndoSet(host, s, sessionId, root, mark);
  for (const rel of targets.keys()) {
    const abs = host.canonicalAbs(root, rel);
    if (!initialPreOpStates.has(abs)) initialPreOpStates.set(abs, capturePreOpState(abs, root));
  }
  log.info('changes', 'undo set planned', { sessionId, targets: targets.size, skipReasons: skipped.size });
  const preUndoCurrentlySkipped = await findCurrentlyShadowSkipped(host.shadow, root, [...targets.keys()]);
  const safety = await host.shadow.snapshot(root, { sessionId, caller: 'runUndoRevert' });
  releaseSafetyPin = acquireSnapshotPin(host, root, safety);
  const safetyTs = Date.now();
  if (safety) log.info('changes', 'undo safety snapshot', { sessionId, hash: safety.slice(0, 12) });
  const reverted = new Set<string>();
  const revertedConfirmedCreated: string[] = [];
  const revertedDeletedFiles: string[] = [];
  const conflicts: string[] = [];
  let mergeConflicts = 0;
  for (const rel of targets.keys()) {
    const abs = host.canonicalAbs(root, rel);
    const hadConfirmedCreated = hasByPathKey(s.confirmedCreated, abs, root);
    const validCreatedBeforeRevert =
      hadConfirmedCreated && matchesFileIdentity(abs, lookupByPathKey(s.confirmedCreatedMeta, abs, root), root);
    const syncConfirmedCreatedAfterRevert = (): void => {
      if (!existsSync(abs)) {
        revertedDeletedFiles.push(abs);
        if (reclaimConfirmedCreatedKey(s, abs, root)) revertedConfirmedCreated.push(abs);
      } else if (hadConfirmedCreated) {
        if (validCreatedBeforeRevert) {
          const id = captureFileIdentity(abs, root);
          if (id) {
            const key = findKeyByPathKey(s.confirmedCreated, abs, root) ?? abs;
            s.confirmedCreatedMeta.set(key, id);
          } else {
            reclaimConfirmedCreatedKey(s, abs, root);
          }
        } else {
          reclaimConfirmedCreatedKey(s, abs, root);
        }
      }
    };
    const turns = merges.get(rel);
    if (!turns) {
      if (hasByPathKey(s.protectedUntracked, abs, root)) {
        const base = await host.shadow.showChecked(root, mark.hash, abs, { sessionId, caller: 'runUndoRevert' });
        if (base.status !== 'ok') {
          conflicts.push(abs);
          blocked[abs] = 'git-invisible';
          continue;
        }
      }
      const rf = await revertFileGuarded(host, s, root, mark.hash, abs, verifiedDeleteIds, initialPreOpStates, {
        sessionId,
        caller: 'runUndoRevert',
      });
      if (rf === 'ok') {
        reverted.add(rel);
        syncConfirmedCreatedAfterRevert();
      } else {
        conflicts.push(abs);
        if (rf === 'toctou') blocked[abs] = 'external-after-claim';
      }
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
      if (hasByPathKey(s.protectedUntracked, abs, root)) {
        conflicts.push(abs);
        blocked[abs] = 'git-invisible';
        log.warn('changes', 'undo delete blocked for protected untracked path', { sessionId, path: abs });
        continue;
      }
      const expectedDeleteId = lookupByPathKey(verifiedDeleteIds, abs, root) ?? merged.expectedIdentity;
      if (
        !hasSafeParentChain(root, abs) ||
        (!matchesPreOpState(abs, null, root) && !canSafelyDeleteAtExecution(s, root, abs, expectedDeleteId))
      ) {
        log.warn('changes', 'undo delete aborted: file identity changed or unsafe parent symlink during async merge (TOCTOU)', {
          sessionId,
          path: abs,
        });
        if (hasByPathKey(s.confirmedCreated, abs, root)) reclaimConfirmedCreatedKey(s, abs, root);
        s.protectedUntracked.add(abs);
        conflicts.push(abs);
        blocked[abs] = 'external-after-claim';
        continue;
      }
      try {
        rmSync(abs, { force: true });
      } catch (err) {
        log.warn('changes', 'undo scoped delete failed', { sessionId, path: abs }, err);
        conflicts.push(abs);
        continue;
      }
    } else if (merged.kind === 'write') {
      const expectedWriteKey = findKeyByPathKey(initialPreOpStates, abs, root);
      const expectedWriteId = expectedWriteKey !== undefined ? initialPreOpStates.get(expectedWriteKey) : merged.expectedIdentity;
      if (!matchesPreOpState(abs, expectedWriteId, root) || !matchesPreOpState(abs, merged.expectedIdentity, root)) {
        log.warn('changes', 'undo write aborted: file changed, recreated, or unsafe parent symlink during async merge (TOCTOU)', {
          sessionId,
          path: abs,
        });
        conflicts.push(abs);
        blocked[abs] = 'external-after-claim';
        continue;
      }
      try {
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, merged.content, { encoding: 'utf8', flag: expectedWriteId === null ? 'wx' : 'w' });
      } catch (err) {
        conflicts.push(abs);
        if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
          blocked[abs] = 'external-after-claim';
        } else {
          log.warn('changes', 'undo scoped write failed', { sessionId, path: abs }, err);
        }
        continue;
      }
    }
    reverted.add(rel);
    syncConfirmedCreatedAfterRevert();
  }
  reclaimAbsentConfirmedCreated(s, host.activeConfirmedNewFiles?.(sessionId));
  if (reverted.size > 0) {
    // 只要发生真实回退，同步覆写单槽 lastUndoSafety（全被滤空或 safety 失败时清空旧槽，防撤销上次回退误覆更早无关文件）。
    s.lastUndoSafety = safety
      ? buildFilteredUndoSafety({
          hash: safety,
          ts: safetyTs,
          root,
          revertedAbs: [...reverted].map((rel) => host.canonicalAbs(root, rel)),
          confirmedCreated: revertedConfirmedCreated,
          deletedFiles: revertedDeletedFiles,
          currentlySkipped: preUndoCurrentlySkipped,
          relOf: (r, p) => host.relOf(r, p),
        })
      : undefined;
  }
  for (const abs of [...s.accepted.keys()]) {
    if (hasByRelKey(reverted, root, normRel(root, abs))) s.accepted.delete(abs);
  }
  if (conflicts.length === 0) {
    s.marks = s.marks.filter((m) => !markAfter(m, mark));
    s.turns = s.turns.filter((t) => !turnAfterMark(t, mark));
  } else {
    for (const rel of reverted) host.dropTurnFiles(s, rel, root);
  }
  for (const rel of reverted) {
    const abs = host.canonicalAbs(root, rel);
    if (
      !hasByPathKey(s.touched, abs, root) &&
      !hasByPathKey(s.accepted, abs, root) &&
      !s.turns.some(
        (t) =>
          (!t.root || pathKeyOf(t.root) === pathKeyOf(root)) &&
          t.files.some((f) => relKeyOf(root, f) === relKeyOf(root, rel)),
      )
    ) {
      deleteByPathKey(s.settledPaths, abs, root);
    }
  }
  log.info('changes', 'undo revert applied', { sessionId, reverted: reverted.size, mergeConflicts, skipped: skipped.size });
  host.persist(sessionId);
  const result: SessionRevertResult = { reverted: [...reverted].map((rel) => host.canonicalAbs(root, rel)), conflicts };
  if (Object.keys(blocked).length > 0) result.blocked = blocked;
  return result;
  } finally {
    host.clearDiffCaches();
    releaseSafetyPin();
    releaseActiveOp();
    await host.flushLedger?.(sessionId);
  }
}

export async function runUndoLastRevert(host: UndoHost, sessionId: string, root: string): Promise<string[]> {
  // 同步入口即持活跃操作租约，覆盖 awaitRebind 交接窗与跨多文件逐个 revertFile 恢复循环。
  const releaseActiveOp = acquireActiveOp(host, root);
  let releaseSafetyPin: () => void = () => undefined;
  try {
  host.bumpLifecycleGen?.(sessionId);
  await host.awaitRebind(sessionId);
  await host.ensureSiblingsLoadedForRoot?.(root);
  host.clearDiffCaches();
  host.ensureLoaded(sessionId);
  host.ensureCanonicalPaths(sessionId, root);
  const s = host.state(sessionId);
  const safety = s.lastUndoSafety;
  if (!safety?.files?.length) return [];
  releaseSafetyPin = acquireSnapshotPin(host, root, safety.hash);
  const safetyConfirmed = new Set(safety.confirmedCreated ?? []);
  const safetyDeleted = new Set([...(safety.deletedFiles ?? []), ...safetyConfirmed]);
  // 入口级一次性采集全部目标文件初始现盘状态（含父目录链无 symlink 校验）：防止多文件顺序还原期间，
  // 后一文件在前一文件异步操作窗口内遭外部修改却被误采成预期状态并覆盖，或经父目录 symlink 逃逸覆写工作区外文件。
  const initialPreOpStates = new Map<string, CreatedFileIdentity | null | undefined>();
  for (const abs of safety.files) {
    if (host.isGitInvisible(root, abs) || initialPreOpStates.has(abs)) continue;
    initialPreOpStates.set(abs, safetyDeleted.has(abs) ? null : capturePreOpState(abs, root));
  }
  const restored: string[] = [];
  const restoredSet = new Set<string>();
  for (const abs of safety.files) {
    if (host.isGitInvisible(root, abs)) continue;
    const mustBeAbsent = safetyDeleted.has(abs);
    const preOpId = initialPreOpStates.get(abs);
    // 被回退删盘的文件遭外部重建、非删除文件在多文件撤销窗口内遭外部修改、或父目录链含 symlink：一律拒覆。
    if (!matchesPreOpState(abs, preOpId, root)) {
      if (mustBeAbsent && hasSafeParentChain(root, abs) && !matchesPreOpState(abs, null, root)) {
        s.protectedUntracked.add(abs);
      }
      log.warn('changes', 'undo-last-revert skipped: path changed, recreated, or unsafe parent symlink', { sessionId, path: abs });
      continue;
    }
    const guard = {
      canOverwrite: () => matchesPreOpState(abs, preOpId, root),
      canDelete: () => matchesPreOpState(abs, preOpId, root),
    };
    if (!(await host.shadow.revertFile(root, safety.hash, abs, { sessionId, caller: 'runUndoLastRevert' }, guard))) {
      if (mustBeAbsent && hasSafeParentChain(root, abs) && !matchesPreOpState(abs, null, root)) {
        s.protectedUntracked.add(abs);
      }
      continue;
    }
    restored.push(abs);
    restoredSet.add(abs);
    s.touched.set(abs, Date.now());
    if (safetyConfirmed.has(abs) && !s.protectedUntracked.has(abs) && existsSync(abs)) {
      s.confirmedCreated.add(abs);
      const id = captureFileIdentity(abs, root);
      if (id) s.confirmedCreatedMeta.set(abs, id);
    }
  }
  // 仅在全部目标文件均已恢复时清空反悔快照；零恢复原样保留、部分成功收敛到未恢复子集，确保解除阻断后仍可重试。
  const remainingFiles = safety.files.filter((abs) => !restoredSet.has(abs));
  if (remainingFiles.length === 0) {
    s.lastUndoSafety = undefined;
  } else if (restored.length > 0) {
    const remainingSet = new Set(remainingFiles);
    const remainingConfirmed = (safety.confirmedCreated ?? []).filter((abs) => remainingSet.has(abs));
    const remainingDeleted = (safety.deletedFiles ?? []).filter((abs) => remainingSet.has(abs));
    s.lastUndoSafety = {
      hash: safety.hash,
      ts: safety.ts,
      files: remainingFiles,
      ...(remainingConfirmed.length > 0 ? { confirmedCreated: remainingConfirmed } : {}),
      ...(remainingDeleted.length > 0 ? { deletedFiles: remainingDeleted } : {}),
    };
  }
  log.info('changes', 'undo-last-revert applied', { sessionId, restored: restored.length, remaining: remainingFiles.length });
  host.persist(sessionId);
  return restored;
  } finally {
    host.clearDiffCaches();
    releaseSafetyPin();
    releaseActiveOp();
    await host.flushLedger?.(sessionId);
  }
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
  confirmedCreated: Set<string>;
  confirmedCreatedMeta: Map<string, CreatedFileIdentity>;
  turnFiles: string[][];
  lastUndoSafety: SessionState['lastUndoSafety'];
  revertedBySid: Set<string>;
};

function cloneUndoSafety(safety: SessionState['lastUndoSafety']): SessionState['lastUndoSafety'] {
  if (!safety) return undefined;
  return {
    ...safety,
    ...(safety.files ? { files: [...safety.files] } : {}),
    ...(safety.confirmedCreated ? { confirmedCreated: [...safety.confirmedCreated] } : {}),
    ...(safety.deletedFiles ? { deletedFiles: [...safety.deletedFiles] } : {}),
  };
}

function snapshotSessionRevertState(s: SessionState): SessionRevertSnapshot {
  return {
    touched: new Map(s.touched),
    accepted: new Map(s.accepted),
    confirmedCreated: new Set(s.confirmedCreated),
    confirmedCreatedMeta: new Map(s.confirmedCreatedMeta),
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
  root: string,
): void {
  s.touched = new Map();
  for (const [abs, ts] of snap.touched) {
    if (!unrestoredAbs.has(abs)) s.touched.set(abs, ts);
  }
  s.accepted = new Map();
  for (const [abs, acc] of snap.accepted) {
    if (!unrestoredAbs.has(abs)) s.accepted.set(abs, acc);
  }
  s.confirmedCreated = new Set();
  s.confirmedCreatedMeta = new Map();
  for (const abs of snap.confirmedCreated) {
    if (unrestoredAbs.has(abs) || s.protectedUntracked.has(abs)) continue;
    s.confirmedCreated.add(abs);
    if (snap.revertedBySid.has(abs)) {
      const id = captureFileIdentity(abs, root);
      if (id) s.confirmedCreatedMeta.set(abs, id);
      else reclaimPathConfirmedCreated(s, abs);
    } else {
      const prevMeta = snap.confirmedCreatedMeta.get(abs);
      if (prevMeta) s.confirmedCreatedMeta.set(abs, prevMeta);
    }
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
  revertedDeletedSet: ReadonlySet<string>,
  postRevertStates: ReadonlyMap<string, CreatedFileIdentity | null | undefined>,
  ctx: ShadowOpContext,
): Promise<Set<string>> {
  const unrestoredAbs = new Set<string>();
  for (const abs of revertedSet) {
    if (host.isGitInvisible(root, abs)) continue;
    const expectedState = postRevertStates.get(abs);
    let restored = false;
    if (matchesPreOpState(abs, expectedState, root)) {
      const guard = {
        canOverwrite: () => matchesPreOpState(abs, expectedState, root),
        canDelete: () => matchesPreOpState(abs, expectedState, root),
      };
      try {
        restored = await host.shadow.revertFile(root, safetyHash, abs, ctx, guard);
      } catch {
        restored = false;
      }
    } else {
      log.warn('changes', 'baseline rollback restore skipped: file changed, recreated, or unsafe parent symlink', {
        root,
        path: abs,
        safetyHash: safetyHash.slice(0, 8),
      });
    }
    if (!restored) {
      // 被本次回退删盘的文件绝不可因 safetyHash 中缺失（如被大文件/媒体过滤跳过）误判已恢复；
      // 仅对原本就不在盘上且在 safetyHash 中亦缺失的路径才视作与安全快照一致。
      const wasDeletedByRevert = revertedDeletedSet.has(abs);
      const inSafety =
        !wasDeletedByRevert && matchesPreOpState(abs, null, root)
          ? await host.shadow.showChecked(root, safetyHash, abs, ctx).catch(() => null)
          : null;
      if (wasDeletedByRevert || inSafety?.status !== 'missing') {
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
  // 同步入口即持活跃操作租约，覆盖 awaitRebind / findCurrentlyShadowSkipped / snapshot 与多任回退全程。
  const releaseActiveOp = acquireActiveOp(host, root);
  let releaseSafetyPin: () => void = () => undefined;
  try {
  for (const sid of uniqueIds) host.bumpLifecycleGen?.(sid);
  await host.ensureSiblingsLoadedForRoot?.(root);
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

  // 若目标文件集合含当前被大文件/媒体过滤跳过的路径，safetyHash 无法承载其真实字节，无法保证冲突时原子回滚 → 动手前直接拒动。
  const allTouchedRels: string[] = [];
  for (const sid of touchedSids) {
    for (const abs of host.state(sid).touched.keys()) {
      if (!host.isGitInvisible(root, abs)) allTouchedRels.push(host.relOf(root, abs));
    }
  }
  const preBaselineSkipped = await findCurrentlyShadowSkipped(host.shadow, root, allTouchedRels);
  if (preBaselineSkipped.size > 0) {
    log.warn('changes', 'baseline revert refused: target includes shadow-skipped file (cannot snapshot safely)', {
      root,
      skippedCount: preBaselineSkipped.size,
    });
    return { reverted: false, reason: 'conflict', revertedFiles: [] };
  }

  const safetyHash = await host.shadow.snapshot(root, {
    sessionId: hostSessionId ?? touchedSids[touchedSids.length - 1],
    caller: 'runRevertSessionsToBaseline',
  });
  releaseSafetyPin = acquireSnapshotPin(host, root, safetyHash);
  const safetyTs = Date.now();
  if (!safetyHash) {
    return { reverted: false, reason: 'snapshot-failed' };
  }

  const revertedSet = new Set<string>();
  const revertedConfirmedSet = new Set<string>();
  const revertedDeletedSet = new Set<string>();
  const postRevertStates = new Map<string, CreatedFileIdentity | null | undefined>();
  const conflicts: string[] = [];
  const snapshots = new Map<string, SessionRevertSnapshot>();
  let loopError: unknown;
  try {
    for (let i = touchedSids.length - 1; i >= 0; i--) {
      const sid = touchedSids[i]!;
      host.ensureLoaded(sid);
      host.ensureCanonicalPaths(sid, root);
      snapshots.set(sid, snapshotSessionRevertState(host.state(sid)));
      const res = await runRevert(host, sid, root, undefined, false, undefined, postRevertStates);
      const snap = snapshots.get(sid)!;
      const st = host.state(sid);
      for (const f of res.reverted) {
        revertedSet.add(f);
        snap.revertedBySid.add(f);
        if (postRevertStates.get(f) === null || !existsSync(f)) revertedDeletedSet.add(f);
        if (snap.confirmedCreated.has(f) && !st.confirmedCreated.has(f)) {
          revertedConfirmedSet.add(f);
        }
      }
      for (const c of res.conflicts) conflicts.push(c);
      if (conflicts.length > 0) break;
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
          if (postRevertStates.get(abs) === null || !existsSync(abs)) revertedDeletedSet.add(abs);
          if (snap.confirmedCreated.has(abs) && !st.confirmedCreated.has(abs)) {
            revertedConfirmedSet.add(abs);
          }
        }
      }
    }
  }

  if (conflicts.length > 0 || loopError !== undefined) {
    const unrestoredAbs =
      revertedSet.size > 0
        ? await rollbackRevertedFiles(host, root, safetyHash, revertedSet, revertedDeletedSet, postRevertStates, {
            sessionId: hostSessionId ?? touchedSids[touchedSids.length - 1],
            caller: 'runRevertSessionsToBaseline:rollback',
          })
        : new Set<string>();
    if (revertedSet.size > 0) host.clearDiffCaches();
    for (const [sid, snap] of snapshots) {
      const st = host.state(sid);
      const unrestoredForSid = new Set([...unrestoredAbs].filter((abs) => snap.revertedBySid.has(abs)));
      const unrestoredRelsForSid = new Set([...unrestoredForSid].map((abs) => host.relOf(root, abs)));
      restoreSessionRevertState(st, snap, unrestoredForSid, unrestoredRelsForSid, root);
      // 被删除后遭外部重建而拒绝覆盖的路径，固化 protectedUntracked 防后续显式 force revert 误删。
      for (const abs of unrestoredForSid) {
        if (revertedDeletedSet.has(abs) && hasSafeParentChain(root, abs) && !matchesPreOpState(abs, null, root)) {
          st.protectedUntracked.add(abs);
        }
      }
      host.persist(sid);
    }
    const remainingReverted = [...unrestoredAbs];
    const remainingConfirmed = remainingReverted.filter((abs) => revertedConfirmedSet.has(abs));
    const remainingDeleted = remainingReverted.filter((abs) => revertedDeletedSet.has(abs));
    if (remainingReverted.length > 0 && hostSessionId) {
      host.ensureLoaded(hostSessionId);
      const hostState = host.state(hostSessionId);
      hostState.lastUndoSafety = {
        hash: safetyHash,
        ts: safetyTs,
        files: remainingReverted,
        ...(remainingConfirmed.length > 0 ? { confirmedCreated: remainingConfirmed } : {}),
        ...(remainingDeleted.length > 0 ? { deletedFiles: remainingDeleted } : {}),
      };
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
    return {
      reverted: false,
      reason: 'conflict',
      revertedFiles: remainingReverted,
      conflictFiles: [...new Set(conflicts)],
    };
  }

  const revertedFiles = [...revertedSet];
  const revertedConfirmed = [...revertedConfirmedSet];
  const revertedDeleted = [...revertedDeletedSet];
  if (revertedFiles.length > 0 && hostSessionId) {
    host.ensureLoaded(hostSessionId);
    const hostState = host.state(hostSessionId);
    hostState.lastUndoSafety = {
      hash: safetyHash,
      ts: safetyTs,
      files: revertedFiles,
      ...(revertedConfirmed.length > 0 ? { confirmedCreated: revertedConfirmed } : {}),
      ...(revertedDeleted.length > 0 ? { deletedFiles: revertedDeleted } : {}),
    };
    host.persist(hostSessionId);
  }
  return { reverted: true, revertedFiles };
  } finally {
    releaseSafetyPin();
    releaseActiveOp();
    await host.flushLedger?.();
  }
}
