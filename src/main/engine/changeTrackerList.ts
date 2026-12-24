/**
 * changeTrackerList — ChangeTracker 的变更清单查询、审计宽召回、scoped diff 缓存与合并接受/回退。
 *
 * 从 `changeTracker.ts` 抽出，保持全部状态与缓存字段留在 `ChangeTracker`，
 * 本模块通过 `ChangeListHost` 复用其底层原语与缓存。
 */

import { existsSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

import type { SessionChangeEntry, SessionRevertResult } from '@shared/ipc';
import { chunkPathspecs, PathspecTooLongError } from '../util/gitPathspec';
import { pathKeyOf } from '../util/pathFlavor';
import { reclaimAbsentConfirmedCreated } from './changeTrackerAttribution';
import * as fallback from './changeTrackerFallback';
import {
  countActiveSessionIds,
  deleteByPathKey,
  findCurrentlyShadowSkipped,
  findKeyByPathKey,
  hasByPathKey,
  hasByRelKey,
  isFrozenShadowBlobMismatch,
  lookupByPathKey,
  lookupByRelKey,
  lookupTurnStat,
  relKeyOf,
} from './changeTrackerHistorical';
import { isOutsideRootRel, normRel, sameBlobHash, semanticCounts } from './changeTrackerSemantic';
import type {
  DetailedDiffEntry,
  DiffEntry,
  IndexedTurn,
  PathIndex,
  SessionState,
  TurnFileStat,
} from './changeTrackerTypes';
import { isHeavyShadowExcludedRel, type ShadowGit, type ShadowOpContext } from './shadowGit';

const DIFFSTAT_SCOPE_MAX_PATHS = 200;
const DIFFSTAT_SCOPE_MAX_CHARS = 16_000;

export interface ChangeListHost {
  readonly shadow: ShadowGit;
  readonly sessions: Map<string, SessionState>;
  readonly diffStatCache: Map<string, { at: number; value: Map<string, DiffEntry> }>;
  readonly diffStatInflight: Map<string, Promise<Map<string, DiffEntry>>>;
  readonly diffStatDetailedCache: Map<string, { at: number; value: Map<string, DetailedDiffEntry> }>;
  readonly diffStatDetailedInflight: Map<string, Promise<Map<string, DetailedDiffEntry>>>;
  readonly diffCacheEpoch: number;
  awaitRebind(sessionId: string): Promise<void>;
  clearDiffCaches?(): void;
  ensureLoaded(sessionId: string): void;
  ensureCanonicalPaths(sessionId: string, root: string): void;
  state(sessionId: string): SessionState;
  canonicalAbs?(root: string, rawPath: string): string;
  dropTurnFiles?(s: SessionState, rel: string, root?: string): void;
  pathIndexFor(root: string): PathIndex;
  relOf(root: string, abs: string): string;
  turnsFor(root: string, rel: string): IndexedTurn[];
  isGitInvisible(root: string, abs: string): boolean;
  isForeign(sessionId: string, root: string, rel: string, abs: string): boolean;
  isSessionArchived?: (sessionId: string) => boolean;
  changeFamilyRootFor?: (sessionId: string) => string | undefined;
  linkedEntries?: (sessionId: string) => Array<readonly [string, string]>;
  resolveOwner(sessionId: string, abs: string): string;
  rootFor(sessionId: string, ownerId: string, fallbackRoot: string): string;
  accept(sessionId: string, root: string, path?: string, excludePaths?: ReadonlySet<string>): Promise<void>;
  revert(
    sessionId: string,
    root: string,
    path?: string,
    force?: boolean,
    excludePaths?: ReadonlySet<string>,
  ): Promise<SessionRevertResult>;
  persist?(sessionId: string): void;
  activeConfirmedNewFiles?(sessionId: string): ReadonlySet<string> | undefined;
  pruneForeignHistoricalE3?(sessionId: string, root: string): string[];
}

/** diffStat 单飞 + 5s TTL：多端/轮询重复调用只跑一次整仓 add+diff。 */
export function sharedDiffStat(
  host: ChangeListHost,
  root: string,
  hash: string,
  paths?: readonly string[],
  ctx?: ShadowOpContext,
): Promise<Map<string, DiffEntry>> {
  const scoped = !!paths && paths.length > 0;
  const key = scoped ? root + '|' + hash + '|' + paths!.join('\u0000') : root + '|' + hash;
  const hit = host.diffStatCache.get(key);
  if (hit && Date.now() - hit.at < 5_000) return Promise.resolve(hit.value);
  const run = host.diffStatInflight.get(key);
  if (run) return run;
  const epoch = host.diffCacheEpoch;
  const p = host.shadow
    .diffStat(root, hash, scoped ? paths : undefined, ctx)
    .then((value) => {
      if (host.diffCacheEpoch === epoch) {
        host.diffStatCache.set(key, { at: Date.now(), value });
      }
      return value;
    })
    .finally(() => {
      if (host.diffStatInflight.get(key) === p) host.diffStatInflight.delete(key);
    });
  host.diffStatInflight.set(key, p);
  return p;
}

/** diffStatShared 的空域守卫：`[]` 在 shadowGit 的契约里是整树口径，空域直接返回空 map。 */
export function scopedDiffStat(
  host: ChangeListHost,
  root: string,
  hash: string,
  scope: string[] | undefined,
  ctx?: ShadowOpContext,
): Promise<Map<string, DiffEntry>> {
  if (scope !== undefined && scope.length === 0) return Promise.resolve(new Map<string, DiffEntry>());
  return sharedDiffStat(host, root, hash, scope, ctx);
}

/** diffStatDetailed 的 5s TTL + 单飞缓存（scoped 时键并入工作树签名）。 */
export function sharedDiffStatDetailed(
  host: ChangeListHost,
  root: string,
  hash: string,
  paths?: readonly string[],
  ctx?: ShadowOpContext,
): Promise<Map<string, DetailedDiffEntry>> {
  const scoped = !!paths && paths.length > 0;
  const key = scoped
    ? `${root}|${hash}|${paths!.join('\u0000')}|${worktreeSignature(root, paths!)}`
    : `${root}|${hash}`;
  const hit = host.diffStatDetailedCache.get(key);
  if (hit && Date.now() - hit.at < 5_000) return Promise.resolve(hit.value);
  const run = host.diffStatDetailedInflight.get(key);
  if (run) return run;
  // 签名换键会留下旧键：粗粒度封顶（清空整表），避免长跑无界增长。
  if (host.diffStatDetailedCache.size >= 64) host.diffStatDetailedCache.clear();
  const epoch = host.diffCacheEpoch;
  const p = host.shadow
    .diffStatDetailed(root, hash, scoped ? paths : undefined, ctx)
    .then((value) => {
      if (host.diffCacheEpoch === epoch) {
        host.diffStatDetailedCache.set(key, { at: Date.now(), value });
      }
      return value;
    })
    .finally(() => {
      if (host.diffStatDetailedInflight.get(key) === p) host.diffStatDetailedInflight.delete(key);
    });
  host.diffStatDetailedInflight.set(key, p);
  return p;
}

function worktreeSignature(root: string, paths: readonly string[]): string {
  const parts: string[] = [];
  for (const rel of paths) {
    try {
      const st = statSync(join(root, rel));
      parts.push(`${st.mtimeMs}:${st.size}`);
    } catch {
      parts.push('-');
    }
  }
  return parts.join(',');
}

/** list() 的 diffStat 路径域：只要本会话碰过的文件；超数量(200)或字符预算(16K)退回整树口径。 */
export function computeDiffScopeFor(
  relOf: (root: string, abs: string) => string,
  root: string,
  paths: Iterable<string>,
): string[] | undefined {
  const rels: string[] = [];
  let totalChars = 0;
  for (const abs of paths) {
    const rel = relOf(root, abs);
    if (isOutsideRootRel(rel)) continue;
    rels.push(rel);
    totalChars += rel.length + 3;
    if (rels.length > DIFFSTAT_SCOPE_MAX_PATHS || totalChars > DIFFSTAT_SCOPE_MAX_CHARS) {
      return undefined;
    }
  }
  if (rels.length === 0) return [];
  try {
    const chunks = chunkPathspecs(rels, {
      maxPaths: DIFFSTAT_SCOPE_MAX_PATHS,
      maxChars: DIFFSTAT_SCOPE_MAX_CHARS,
    });
    return chunks.length === 1 ? chunks[0]! : undefined;
  } catch (err) {
    if (err instanceof PathspecTooLongError) return undefined;
    throw err;
  }
}

export function hasSessionTurnStats(
  host: Pick<ChangeListHost, 'relOf' | 'turnsFor'>,
  root: string,
  sessionId: string,
  absPaths: Iterable<string>,
): boolean {
  for (const abs of absPaths) {
    const rel = host.relOf(root, abs);
    for (const t of host.turnsFor(root, rel)) {
      if (t.sid === sessionId && lookupTurnStat(t.turn.stats, root, rel)) return true;
    }
  }
  return false;
}

export async function runListChanges(
  host: ChangeListHost,
  sessionId: string,
  root: string,
): Promise<SessionChangeEntry[]> {
  await host.awaitRebind(sessionId);
  host.ensureLoaded(sessionId);
  host.ensureCanonicalPaths(sessionId, root);
  const s = host.state(sessionId);
  if (reclaimAbsentConfirmedCreated(s, host.activeConfirmedNewFiles?.(sessionId))) {
    host.persist?.(sessionId);
  }
  host.pruneForeignHistoricalE3?.(sessionId, root);
  if (s.touched.size === 0 && s.accepted.size === 0) return [];
  // 基线缺失（影子 git 整体失败/尚未拍到）= diffStat 恒为空，git 不可见条目照常输出。
  // 只有 touched 路径会查 stat（accepted 用落盘时的存储值）→ 无 touched 时连 diff 都不必跑。
  const scope = s.touched.size > 0 ? computeDiffScopeFor((r, p) => host.relOf(r, p), root, s.touched.keys()) : undefined;
  // 只有「回合 stats 需要用 afterHash 判 externalModified」时才走 detailed
  // （多取两侧 blob hash）；纯 touched（无回合）沿用 diffStat 的 5s 单飞缓存，
  // 也保住 changeTracker.emptyScope 对 diffStat 调用的既有契约。
  const { stat, diffUnavailable } = await fallback.loadListDiffState<DiffEntry, DetailedDiffEntry>({
    shadow: host.shadow,
    root,
    baselineHash: s.baselineHash,
    scope,
    touchedSize: s.touched.size,
    needsDetailed: s.touched.size > 0 && hasSessionTurnStats(host, root, sessionId, s.touched.keys()),
    loadDetailed: (hash) => sharedDiffStatDetailed(host, root, hash, scope, { sessionId, caller: 'list' }),
    loadPlain: (hash) => scopedDiffStat(host, root, hash, scope, { sessionId, caller: 'list' }),
  });
  const index = host.pathIndexFor(root); // 建表一次，替代逐文件全表扫描
  const out: SessionChangeEntry[] = [];
  const ignoredCandidates: Array<{ abs: string; rel: string; sessions: number }> = [];
  const externalCheckEntries: Array<{ idx: number; abs: string; rel: string; afterHash: string }> = [];
  for (const abs of s.touched.keys()) {
    const rel = host.relOf(root, abs);
    const relKey = relKeyOf(root, rel);
    const sessionCount = countActiveSessionIds(
      index.touched.get(relKey),
      sessionId,
      host.isSessionArchived,
      host.changeFamilyRootFor,
    );
    const st = lookupByRelKey(stat, root, rel);
    const ev = lookupByPathKey(s.evidence, abs, root);
    if (!st) {
      const untracked = fallback.untrackedListFallbackEntry(
        abs,
        sessionCount,
        host.isGitInvisible(root, abs),
        diffUnavailable,
        host.isForeign(sessionId, root, rel, abs),
        ev,
      );
      if (untracked) {
        out.push(untracked);
      } else if (
        ev === 'E2' &&
        !host.isForeign(sessionId, root, rel, abs) &&
        !host.isGitInvisible(root, abs) &&
        !isHeavyShadowExcludedRel(rel, root)
      ) {
        try {
          if (statSync(abs).isFile()) {
            ignoredCandidates.push({ abs, rel, sessions: sessionCount });
          }
        } catch {
          /* 文件不存在或不可读时跳过 */
        }
      }
      continue;
    }
    if (host.isForeign(sessionId, root, rel, abs)) continue; // 历史错挂的别会话文件
    // 回合冻结口径：有回合归因的文件用「回合统计」而非现态 —— 回合外
    // 的编辑不得把行数算进本对话；现态只用来判 externalModified。
    const mineTurns = host
      .turnsFor(root, rel)
      .filter((t) => t.sid === sessionId)
      .map((t) => t.turn);
    // turnStats 是**逐回合 tree-to-tree 增量**（before_N→after_N），跨回合
    // 必须求和：只取最新回合会低估本对话自己的多回合改动（回合1 +5、
    // 回合2 +3 → 应显示 +8 而非 +3）。status 取首回合（本对话引入时的性质）；
    // externalModified 仍锚定最新回合的 afterHash（现态是否越过最后一次落账）。
    const turnStats = mineTurns
      .map((t) => lookupTurnStat(t.stats, root, rel))
      .filter((x): x is TurnFileStat => !!x);
    const latestStats = turnStats[turnStats.length - 1];
    // 语义行数（B）：纯格式回合按 0 计，保留文件在清单里（不隐藏）。
    const { adds, dels } = semanticCounts(turnStats, { adds: st.adds, dels: st.dels });
    const status = turnStats.length > 0 ? turnStats[0]!.status : st.status;
    // 内容级诚实标记：只有每个回合都被回执链精确验证过才算 verified。
    const verified = turnStats.length > 0 && turnStats.every((x) => x.verified === true);
    const fmtKnown =
      turnStats.length > 0 &&
      turnStats.every((x) => x.fmtAdds !== undefined && x.fmtDels !== undefined && x.fmtOnly !== undefined);
    const formatting = fmtKnown
      ? {
          adds: turnStats.reduce((sum, x) => sum + (x.fmtAdds ?? 0), 0),
          dels: turnStats.reduce((sum, x) => sum + (x.fmtDels ?? 0), 0),
          only: turnStats.every((x) => x.fmtOnly === true),
        }
      : undefined;
    const externalModified =
      latestStats && latestStats.afterHashKnown !== false
        ? latestStats.afterHash !== null
          ? !sameBlobHash(st.newHash, latestStats.afterHash)
          : existsSync(abs)
        : undefined;
    const outIdx = out.length;
    out.push({
      path: abs,
      name: basename(abs),
      adds,
      dels,
      status,
      sessions: sessionCount,
      confidence: mineTurns.length > 0 ? 'confirmed' : 'legacy',
      ...(formatting ? { formatting } : {}),
      ...(externalModified !== undefined ? { externalModified } : {}),
      ...(mineTurns.length > 0 ? { verified } : {}),
    });
    if (latestStats && latestStats.afterHashKnown !== false && latestStats.afterHash !== null && externalModified === false) {
      externalCheckEntries.push({ idx: outIdx, abs, rel, afterHash: latestStats.afterHash });
    }
  }
  if (externalCheckEntries.length > 0) {
    // 若文件在回合落账后涨超 maxFileBytes 或命中媒体过滤导致影子索引原地冻结，绝不信任冻结的 st.newHash。
    const currentlySkipped = await findCurrentlyShadowSkipped(
      host.shadow,
      root,
      externalCheckEntries.map((x) => x.rel),
    );
    for (const item of externalCheckEntries) {
      if (hasByRelKey(currentlySkipped, root, item.rel) && (await isFrozenShadowBlobMismatch(host.shadow, item.abs, item.afterHash))) {
        out[item.idx]!.externalModified = true;
      }
    }
  }
  const acceptedToCheck: Array<{ path: string; rel: string }> = [];
  for (const acc of s.accepted.values()) {
    if (hasByPathKey(s.touched, acc.path, root)) continue;
    if (acc.tracked === false && !host.isGitInvisible(root, acc.path)) {
      const rel = host.relOf(root, acc.path);
      if (!isHeavyShadowExcludedRel(rel, root)) acceptedToCheck.push({ path: acc.path, rel });
    }
  }
  const allIgnoreRels = [
    ...new Set([...ignoredCandidates.map((c) => c.rel), ...acceptedToCheck.map((a) => a.rel)]),
  ];
  const [ignoredCheck, skippedCheck] =
    allIgnoreRels.length > 0
      ? await Promise.all([
          typeof host.shadow.checkIgnored === 'function' ? host.shadow.checkIgnored(root, allIgnoreRels) : Promise.resolve(null),
          typeof host.shadow.checkShadowSkipped === 'function' ? host.shadow.checkShadowSkipped(root, allIgnoreRels) : Promise.resolve(null),
        ])
      : [null, null];
  for (const c of ignoredCandidates) {
    const st = ignoredCheck ? lookupByRelKey(ignoredCheck.states, root, c.rel) : undefined;
    const confirmedShadowSkipped =
      skippedCheck !== null && skippedCheck.ok && hasByRelKey(skippedCheck.skipped, root, c.rel);
    const skippedProbeFailed = skippedCheck !== null && !skippedCheck.ok;
    if (st === 'ignored') {
      out.push({
        path: c.abs,
        name: basename(c.abs),
        adds: 0,
        dels: 0,
        status: 'modified',
        tracked: false,
        sessions: c.sessions,
        gitState: 'ignored',
      });
    } else if (st === 'unknown') {
      // fail-closed：忽略探测失败时绝不让 E2 条目静默蒸发；仅在非确认大文件/媒体跳过时沿用 protectedUntracked 预置 ignored（契约 737）。
      out.push({
        path: c.abs,
        name: basename(c.abs),
        adds: 0,
        dels: 0,
        status: 'modified',
        tracked: false,
        sessions: c.sessions,
        ...(!confirmedShadowSkipped && hasByPathKey(s.protectedUntracked, c.abs, root)
          ? { gitState: 'ignored' as const }
          : {}),
      });
    } else if (confirmedShadowSkipped || skippedProbeFailed) {
      // 大文件/纯二进制媒体过滤跳过或跳过滤探针异常：降级展示 tracked:false，绝不伪造 gitState:'ignored'（契约 737）。
      out.push({
        path: c.abs,
        name: basename(c.abs),
        adds: 0,
        dels: 0,
        status: 'modified',
        tracked: false,
        sessions: c.sessions,
      });
    }
  }
  for (const acc of s.accepted.values()) {
    if (hasByPathKey(s.touched, acc.path, root)) continue; // 再次被编辑后以待接受状态优先
    const rel = host.relOf(root, acc.path);
    const gitInvisible = host.isGitInvisible(root, acc.path);
    const untracked = acc.tracked === false || gitInvisible;
    const ignoredStateAcc = ignoredCheck ? lookupByRelKey(ignoredCheck.states, root, rel) : undefined;
    const confirmedShadowSkippedAcc =
      skippedCheck !== null && skippedCheck.ok && hasByRelKey(skippedCheck.skipped, root, rel);
    // 与 touched 项统一口径：真实 .gitignore 优先；仅确认跳过的大文件/媒体不因 protectedUntracked 伪造 gitState:'ignored'；
    // skippedCheck 异常（如瞬时 scan-timeout）不得打断 .gitignore 的 protectedUntracked 回退链（契约 737）。
    const shadowIgnoredAcc =
      acc.tracked === false &&
      !gitInvisible &&
      (ignoredStateAcc === 'ignored' ||
        (!confirmedShadowSkippedAcc &&
          (ignoredStateAcc === 'unknown' || ignoredStateAcc === undefined) &&
          hasByPathKey(s.protectedUntracked, acc.path, root)));
    out.push({
      path: acc.path,
      name: acc.name,
      adds: acc.adds,
      dels: acc.dels,
      status: 'accepted',
      sessions: countActiveSessionIds(
        index.touched.get(relKeyOf(root, rel)),
        sessionId,
        host.isSessionArchived,
        host.changeFamilyRootFor,
      ),
      ...(untracked ? { tracked: false } : {}),
      // 强跟 .gitignore 文件接受后仍透传预置 ignored，让 sessionGitState 按真实 Git 覆写为 uncommitted/staged/committed。
      ...(shadowIgnoredAcc ? { gitState: 'ignored' as const } : {}),
    });
  }
  return out;
}

export async function runAuditListChanges(
  host: ChangeListHost,
  sessionId: string,
  root: string,
): Promise<{ entries: SessionChangeEntry[]; widened: number }> {
  host.ensureLoaded(sessionId);
  const s = host.state(sessionId);
  const entries = await runListChanges(host, sessionId, root);
  if (s.auditTurns.length === 0 && s.suspectTurns.length === 0) return { entries, widened: 0 };
  const covered = new Set<string>();
  for (const abs of s.touched.keys()) {
    const rel = host.relOf(root, abs);
    if (!isOutsideRootRel(rel)) covered.add(relKeyOf(root, rel));
  }
  for (const abs of s.accepted.keys()) {
    const rel = host.relOf(root, abs);
    if (!isOutsideRootRel(rel)) covered.add(relKeyOf(root, rel));
  }
  const targetRootKey = pathKeyOf(root);
  const extra: string[] = [];
  const seen = new Set<string>();
  for (const t of [...s.auditTurns, ...s.suspectTurns]) {
    if (t.root !== undefined && pathKeyOf(t.root) !== targetRootKey) continue;
    for (const rel of t.files) {
      const key = relKeyOf(root, rel);
      if (covered.has(key) || seen.has(key)) continue;
      seen.add(key);
      extra.push(rel);
    }
  }
  if (extra.length === 0) return { entries, widened: 0 };
  const absPaths = extra.map((rel) => join(root, rel));
  const stat = s.baselineHash
    ? await scopedDiffStat(
        host,
        root,
        s.baselineHash,
        computeDiffScopeFor((r, p) => host.relOf(r, p), root, absPaths),
        { sessionId, caller: 'auditList' },
      )
    : new Map<string, DiffEntry>();
  let widened = 0;
  for (const rel of extra) {
    const abs = join(root, rel);
    const st = lookupByRelKey(stat, root, rel);
    if (st) {
      entries.push({ path: abs, name: basename(rel), adds: st.adds, dels: st.dels, status: st.status, sessions: 0, confidence: 'suspected' });
      widened += 1;
    } else if (host.isGitInvisible(root, abs)) {
      entries.push({ path: abs, name: basename(rel), adds: 0, dels: 0, status: 'modified', tracked: false, sessions: 0 });
      widened += 1;
    }
  }
  return { entries, widened };
}

export async function runAcceptChanges(
  host: ChangeListHost,
  sessionId: string,
  root: string,
  path?: string,
  excludePaths?: ReadonlySet<string>,
): Promise<void> {
  await host.awaitRebind(sessionId);
  host.clearDiffCaches?.(); // 变更已落盘：立刻可见，不吃 TTL 陈旧值
  host.ensureLoaded(sessionId);
  host.ensureCanonicalPaths(sessionId, root);
  const s = host.state(sessionId);
  const healedKeys = new Set(
    (host.pruneForeignHistoricalE3?.(sessionId, root) ?? []).map((r) => relKeyOf(root, r)),
  );
  const { diffAvailable, stat } = await fallback.loadAcceptDiffStat(host.shadow, root, s.baselineHash);
  const excludeKeys =
    excludePaths && excludePaths.size > 0
      ? new Set([...excludePaths].map((p) => pathKeyOf(p)))
      : null;
  const canonical = (p: string): string => (host.canonicalAbs ? host.canonicalAbs(root, p) : p);
  const targets = (path ? [path] : [...s.touched.keys()])
    .map(canonical)
    .filter((abs) => {
      if (excludeKeys && excludeKeys.has(pathKeyOf(abs))) return false;
      return !healedKeys.has(relKeyOf(root, normRel(root, abs)));
    });
  // 强跟 .gitignore 文件（无影子基线、不在 stat 中）接受时绝不可当成「已恢复基线」摘账蒸发：
  // 先对无 stat 且非 gitInvisible 的 E2 现存路径批量查一次 checkIgnored。
  const ignoredAcceptRels: string[] = [];
  if (diffAvailable) {
    for (const abs of targets) {
      const touchedKey = findKeyByPathKey(s.touched, abs, root);
      if (touchedKey === undefined) continue;
      const rel = normRel(root, touchedKey);
      if (
        hasByPathKey(s.protectedUntracked, touchedKey, root) ||
        lookupByRelKey(stat, root, rel) !== undefined ||
        host.isGitInvisible(root, touchedKey)
      ) {
        continue;
      }
      if (lookupByPathKey(s.evidence, touchedKey, root) === 'E2' && !isHeavyShadowExcludedRel(rel, root) && existsSync(touchedKey)) {
        ignoredAcceptRels.push(rel);
      }
    }
  }
  const ignoredAcceptRelSet = new Set(ignoredAcceptRels.map((r) => relKeyOf(root, r)));
  const [ignoredAcceptCheck, skippedAcceptCheck] =
    ignoredAcceptRels.length > 0
      ? await Promise.all([
          typeof host.shadow.checkIgnored === 'function' ? host.shadow.checkIgnored(root, ignoredAcceptRels) : Promise.resolve(null),
          typeof host.shadow.checkShadowSkipped === 'function' ? host.shadow.checkShadowSkipped(root, ignoredAcceptRels) : Promise.resolve(null),
        ])
      : [null, null];
  for (const abs of targets) {
    const touchedKey = findKeyByPathKey(s.touched, abs, root);
    if (touchedKey === undefined) continue;
    const rel = normRel(root, touchedKey);
    const st = lookupByRelKey(stat, root, rel);
    const accStats = host
      .turnsFor(root, rel)
      .filter((t) => t.sid === sessionId)
      .map((t) => lookupTurnStat(t.turn.stats, root, rel))
      .filter((x): x is TurnFileStat => !!x);
    const semantic = semanticCounts(accStats, { adds: st?.adds ?? 0, dels: st?.dels ?? 0 });
    deleteByPathKey(s.touched, touchedKey, root);
    deleteByPathKey(s.accepted, touchedKey, root);
    host.dropTurnFiles?.(s, rel, root);
    if (!st) {
      const checked = ignoredAcceptRelSet.has(relKeyOf(root, rel));
      const ignoreState = checked && ignoredAcceptCheck ? lookupByRelKey(ignoredAcceptCheck.states, root, rel) : undefined;
      const confirmedShadowSkipped =
        checked &&
        skippedAcceptCheck !== null &&
        skippedAcceptCheck.ok &&
        hasByRelKey(skippedAcceptCheck.skipped, root, rel);
      const skippedProbeFailed = checked && skippedAcceptCheck !== null && !skippedAcceptCheck.ok;
      // 仅确认命中忽略或确认大文件/媒体跳过才固化 protectedUntracked；探针失败只做 fail-closed 保留 accepted 不污染台账。
      if ((ignoreState === 'ignored' || confirmedShadowSkipped) && !hasByPathKey(s.confirmedCreated, touchedKey, root)) {
        s.protectedUntracked.add(touchedKey);
      }
      const shadowUntracked =
        host.isGitInvisible(root, touchedKey) ||
        hasByPathKey(s.protectedUntracked, touchedKey, root) ||
        confirmedShadowSkipped ||
        skippedProbeFailed ||
        (ignoreState !== undefined && ignoreState !== 'not-ignored');
      const acc = fallback.buildUntrackedAcceptedEntry(touchedKey, shadowUntracked, diffAvailable);
      if (acc) s.accepted.set(touchedKey, acc);
      continue;
    }
    s.accepted.set(touchedKey, {
      path: touchedKey,
      name: basename(touchedKey),
      status: accStats.length > 0 ? accStats[0]!.status : st.status,
      adds: semantic.adds,
      dels: semantic.dels,
      ts: Date.now(),
    });
  }
  reclaimAbsentConfirmedCreated(s, host.activeConfirmedNewFiles?.(sessionId));
  host.persist?.(sessionId);
}

export async function runAcceptMerged(
  host: ChangeListHost,
  sessionId: string,
  root: string,
  path?: string,
  excludePaths?: ReadonlySet<string>,
): Promise<void> {
  host.ensureLoaded(sessionId);
  if (path) {
    const owner = host.resolveOwner(sessionId, path);
    await host.accept(owner, host.rootFor(sessionId, owner, root), path, excludePaths);
    return;
  }
  await host.accept(sessionId, root, undefined, excludePaths);
  const s = host.sessions.get(sessionId);
  if (!s) return;
  const linked = host.linkedEntries?.(sessionId) ?? [...s.linked.entries()];
  for (const [sourceId, sourceRoot] of linked) {
    if (sourceId !== sessionId && sourceRoot) await host.accept(sourceId, sourceRoot, undefined, excludePaths);
  }
}

export async function runRevertMerged(
  host: ChangeListHost,
  sessionId: string,
  root: string,
  path?: string,
  force = false,
  excludePaths?: ReadonlySet<string>,
): Promise<SessionRevertResult> {
  host.ensureLoaded(sessionId);
  if (path) {
    const owner = host.resolveOwner(sessionId, path);
    return host.revert(owner, host.rootFor(sessionId, owner, root), path, force, excludePaths);
  }
  const result: SessionRevertResult = { reverted: [], conflicts: [] };
  const blocked: NonNullable<SessionRevertResult['blocked']> = {};
  const collect = (r: SessionRevertResult): void => {
    for (const p of r.reverted) if (!result.reverted.some((x) => pathKeyOf(x) === pathKeyOf(p))) result.reverted.push(p);
    for (const p of r.conflicts) if (!result.conflicts.some((x) => pathKeyOf(x) === pathKeyOf(p))) result.conflicts.push(p);
    if (r.blocked) for (const [p, reason] of Object.entries(r.blocked)) blocked[p] = reason;
  };
  collect(await host.revert(sessionId, root, undefined, force, excludePaths));
  const s = host.sessions.get(sessionId);
  if (s) {
    const linked = host.linkedEntries?.(sessionId) ?? [...s.linked.entries()];
    for (const [sourceId, sourceRoot] of linked) {
      if (sourceId !== sessionId && sourceRoot) {
        collect(await host.revert(sourceId, sourceRoot, undefined, force, excludePaths));
      }
    }
  }
  if (Object.keys(blocked).length > 0) result.blocked = blocked;
  return result;
}
