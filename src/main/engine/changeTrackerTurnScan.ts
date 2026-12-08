import { existsSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';

import { log } from '../log/logger';
import { pathKeyOf } from '../util/pathFlavor';
import {
  deleteByPathKey,
  deleteByRelKey,
  findKeyByPathKey,
  findKeyByRelKey,
  hasByPathKey,
  hasByRelKey,
  lookupByPathKey,
  lookupByRelKey,
  relKeyOf,
} from './changeTrackerHistorical';
import { reclaimAbsentConfirmedCreated, reclaimPathConfirmedCreated } from './changeTrackerAttribution';
import {
  blobHashCandidates,
  captureFileIdentity,
  collectTurnToolKeys,
  countOccurrences,
  evaluateTurnReceiptChainForAbs,
  isEdgeWhitespaceOnlyPatch,
  matchesFileBlobHash,
  matchesFileIdentity,
  normRel,
  ownerKeyOfToolId,
} from './changeTrackerSemantic';
import {
  MAX_FMT_TEXT_READS,
  MAX_RECEIPT_BASE_READS,
  MAX_TURNS,
  UNSAFE_FORMAT_EXTENSIONS,
  type EvidenceLevel,
  type FileToolWindow,
  type IndexedTurn,
  type PendingTurn,
  type SessionState,
  type TurnFileStat,
  type TurnRecord,
  type WriteIntent,
} from './changeTrackerTypes';
import { shellPathMatches, applyPatchReceipt, type EditReceipt } from './fileMutationRisk';
import { gitBlobHashHex, isHeavyShadowExcludedRel, type ShadowGit, type ShadowOpContext } from './shadowGit';
import { generateTraceId, shadowEventBus } from './shadowGitObserver';

export interface TurnScanHost {
  shadow: ShadowGit;
  closedPendings: Map<string, PendingTurn[]>;
  scanningPendings?: Map<string, PendingTurn[]>;
  pendingTurns: Map<string, PendingTurn>;
  fileToolWindows: Map<string, Map<string, FileToolWindow>>;
  awaitRebind(sessionId: string): Promise<void>;
  awaitClosedTurnStart?(sessionId: string): Promise<{ allowOpenFallback: boolean }>;
  ensureLoaded(sessionId: string): void;
  ensureCanonicalPaths(sessionId: string, root: string): void;
  state(sessionId: string): SessionState;
  collectFileToolWindows(sessionId: string): Array<{ start: number; end: number }>;
  takeWriteIntents(sessionId: string, pending?: PendingTurn): Array<[string, WriteIntent]>;
  releaseWriteIntents(entries: Array<[string, WriteIntent]>): void;
  isRepoBookkeepingFile(rel: string, root?: string): boolean;
  activeConfirmedNewFiles?(sessionId: string, excludePending?: PendingTurn): ReadonlySet<string> | undefined;
  changedInFileToolWindow(root: string, rel: string, windows: Array<{ start: number; end: number }>): { mtimeMs: number; ctimeMs: number } | null;
  windowOfOther(sessionId: string, root: string, times: { mtimeMs: number; ctimeMs: number }): boolean;
  claimedByOther(sessionId: string, root: string, rel: string, sinceTs: number): boolean;
  ledgeredByOther(sessionId: string, root: string, rel: string): boolean;
  markLedgerDirty(): void;
  persist(sessionId: string): void;
  relOf(root: string, abs: string): string;
  turnsFor(root: string, rel: string): IndexedTurn[];
  isGitInvisible(root: string, abs: string): boolean;
}

type VerifyVerdict =
  | { verdict: 'match' }
  | { verdict: 'mismatch' }
  | { verdict: 'unknown'; reason: string };

interface VerifySummary {
  verifiedCount: number;
  mismatchCount: number;
  unknownCount: number;
  unknownByReason: Record<string, number>;
}

/** E2 内容回执链的「预测-实际」精确校验。 */
async function verifyReceiptChain(
  host: TurnScanHost,
  root: string,
  before: string,
  rel: string,
  afterHash: string | null,
  rawStatus: 'added' | 'modified' | 'deleted' | undefined,
  oldHashNull: boolean,
  pending: PendingTurn | undefined,
  fileToolWindows: Array<{ start: number; end: number }>,
  budget: { used: number },
): Promise<VerifyVerdict> {
  if (!pending) return { verdict: 'unknown', reason: 'no-pending' };
  if (pending.opaqueWrites) return { verdict: 'unknown', reason: 'opaque-writes' };
  if (!afterHash || (afterHash.length !== 40 && afterHash.length !== 64)) {
    return { verdict: 'unknown', reason: 'missing-after-hash' };
  }
  if (hasByRelKey(pending.receiptless, root, rel)) return { verdict: 'unknown', reason: 'no-receipt' };
  if (hasByRelKey(pending.receiptDropped, root, rel)) return { verdict: 'unknown', reason: 'receipt-dropped' };
  if (hasByRelKey(pending.concurrentEditPaths, root, rel)) return { verdict: 'unknown', reason: 'concurrent-owners' };
  const all = lookupByRelKey(pending.receipts, root, rel);
  if (!all || all.length === 0) return { verdict: 'unknown', reason: 'no-receipt' };
  const times = host.changedInFileToolWindow(root, rel, fileToolWindows);
  if (times && !shellPathMatches(pending.shellNamed ?? new Set<string>(), rel, root)) {
    return { verdict: 'unknown', reason: 'shell-window-overlap' };
  }
  const healthy = (list: EditReceipt[]): EditReceipt[] =>
    list.filter((r) => (pending.toolStatus?.get(ownerKeyOfToolId(r.toolCallId)) ?? 'success') !== 'failed');
  const receipts = healthy(all);
  if (receipts.length !== all.length || receipts.length === 0) {
    return { verdict: 'unknown', reason: 'failed-tool' };
  }
  let content: string | null = null;
  let deterministic = true;
  let allowNoTrailingNewline = false;
  for (const receipt of receipts) {
    if (receipt.kind === 'full') {
      content = receipt.newText;
      allowNoTrailingNewline = !!receipt.allowNoTrailingNewline;
      continue;
    }
    if (content === null) {
      if (budget.used >= MAX_RECEIPT_BASE_READS) return { verdict: 'unknown', reason: 'read-budget' };
      budget.used += 1;
      const base = await host.shadow.showBytes(root, before, join(root, rel));
      if (!base) {
        if (receipt.kind === 'patch' && rawStatus === 'added' && oldHashNull) {
          content = '';
        } else {
          return { verdict: 'unknown', reason: 'base-unreadable' };
        }
      } else {
        const decoded = base.toString('utf8');
        if (!Buffer.from(decoded, 'utf8').equals(base)) return { verdict: 'unknown', reason: 'non-utf8' };
        content = decoded;
      }
    }
    if (receipt.kind === 'patch') {
      if (!receipt.patch) return { verdict: 'unknown', reason: 'patch-unapplicable' };
      const patched = applyPatchReceipt(content, receipt.patch);
      if (patched === null) return { verdict: 'unknown', reason: 'patch-unapplicable' };
      content = patched;
      if (receipt.allowNoTrailingNewline) allowNoTrailingNewline = true;
      continue;
    }
    if (!receipt.oldText) return { verdict: 'unknown', reason: 'replay-unapplicable' };
    const count = countOccurrences(content, receipt.oldText);
    if (count === 0) return { verdict: 'unknown', reason: 'replay-unapplicable' };
    if (receipt.kind === 'replaceAll') {
      content = content.split(receipt.oldText).join(receipt.newText);
    } else if (count === 1) {
      content = content.replace(receipt.oldText, () => receipt.newText);
    } else {
      // 未显式声明 replace_all 但出现多次：尝试全量替换，仅 hash 命中才认可，不命中保守退回 unknown。
      deterministic = false;
      content = content.split(receipt.oldText).join(receipt.newText);
    }
  }
  if (content === null) return { verdict: 'unknown', reason: 'no-receipt' };
  if (pending.opaqueWrites) return { verdict: 'unknown', reason: 'opaque-writes' };
  if (hasByRelKey(pending.receiptless, root, rel)) return { verdict: 'unknown', reason: 'no-receipt' };
  const latest = lookupByRelKey(pending.receipts, root, rel) ?? [];
  if (latest.length !== all.length || healthy(latest).length !== latest.length) {
    return { verdict: 'unknown', reason: 'concurrent-change' };
  }
  const algo = afterHash.length === 64 ? 'sha256' : 'sha1';
  const candidates = new Set(blobHashCandidates(content));
  if (allowNoTrailingNewline && content.endsWith('\n')) {
    for (const alt of blobHashCandidates(content.slice(0, -1))) candidates.add(alt);
  }
  for (const candidate of candidates) {
    if (gitBlobHashHex(Buffer.from(candidate, 'utf8'), algo) === afterHash) return { verdict: 'match' };
  }
  if (!deterministic) return { verdict: 'unknown', reason: 'ambiguous-replace' };
  return { verdict: 'mismatch' };
}

/** 回合统计（冻结「本回合」口径）。 */
async function collectTurnStats(
  host: TurnScanHost,
  root: string,
  before: string,
  after: string,
  files: string[],
  tiers: Map<string, EvidenceLevel>,
  pending: PendingTurn | undefined,
  fileToolWindows: Array<{ start: number; end: number }>,
  ctx?: ShadowOpContext,
): Promise<{ stats: Record<string, TurnFileStat>; mismatch: Set<string>; verify: VerifySummary }> {
  const raw = await host.shadow.diffRawBetween(root, before, after, files, ctx);
  const numChecked = await host.shadow.diffNumstatBetweenChecked(
    root,
    before,
    after,
    files,
    { ignoreCrAtEol: true },
    ctx,
  );
  const num = numChecked.changes;
  const numOk = numChecked.ok;
  const safe = files.filter((rel) => !UNSAFE_FORMAT_EXTENSIONS.has(extname(rel).toLowerCase()));
  const semChecked =
    safe.length > 0
      ? await host.shadow.diffNumstatBetweenChecked(
          root,
          before,
          after,
          safe,
          { ignoreWhitespace: true, ignoreBlankLines: true, ignoreCrAtEol: true },
          ctx,
        )
      : { ok: true, changes: new Map<string, { adds: number; dels: number }>() };
  const sem = semChecked.changes;
  const semOk = safe.length === 0 ? true : semChecked.ok;
  const fmtCandidates = safe.filter((rel) => {
    const n = lookupByRelKey(num, root, rel);
    return !hasByRelKey(sem, root, rel) && numOk && semOk && (n?.adds ?? 0) + (n?.dels ?? 0) > 0;
  });
  const fmtCandidateSet = new Set(fmtCandidates);
  const fmtPatch =
    fmtCandidates.length > 0
      ? await host.shadow.diffPatchBetween(root, before, after, fmtCandidates, ctx)
      : { ok: true, patches: new Map<string, string>() };
  const fmtTexts = new Map<string, { from: string | null; to: string | null }>();
  if (fmtCandidates.length > 0 && fmtPatch.ok) {
    const targets = fmtCandidates.slice(0, MAX_FMT_TEXT_READS);
    if (targets.length < fmtCandidates.length) {
      log.debug('changes', 'fmt text read cap reached', {
        candidates: fmtCandidates.length,
        read: targets.length,
      });
    }
    await Promise.all(
      targets.map(async (rel) => {
        const abs = join(root, rel);
        const [fromText, toText] = await Promise.all([
          host.shadow.show(root, before, abs, ctx),
          host.shadow.show(root, after, abs, ctx),
        ]);
        fmtTexts.set(rel, { from: fromText, to: toText });
      }),
    );
  }
  const stats: Record<string, TurnFileStat> = {};
  const mismatch = new Set<string>();
  const verify: VerifySummary = {
    verifiedCount: 0,
    mismatchCount: 0,
    unknownCount: 0,
    unknownByReason: {},
  };
  const budget = { used: 0 };
  for (const rel of files) {
    const n = lookupByRelKey(num, root, rel);
    const adds = n?.adds ?? 0;
    const dels = n?.dels ?? 0;
    const r = lookupByRelKey(raw, root, rel);
    const entry: TurnFileStat = {
      adds,
      dels,
      status: r?.status ?? 'modified',
      afterHash: r?.newHash ?? null,
      afterHashKnown: hasByRelKey(raw, root, rel),
      tier: lookupByRelKey(tiers, root, rel) ?? 'E3',
    };
    if (fmtCandidateSet.has(rel) && fmtPatch.ok) {
      const patch = lookupByRelKey(fmtPatch.patches, root, rel);
      const texts = lookupByRelKey(fmtTexts, root, rel);
      if (patch !== undefined && isEdgeWhitespaceOnlyPatch(patch, rel, texts?.from ?? null, texts?.to ?? null)) {
        entry.fmtAdds = adds;
        entry.fmtDels = dels;
        entry.fmtOnly = true;
      }
    }
    if (entry.tier === 'E2') {
      const res = await verifyReceiptChain(
        host,
        root,
        before,
        rel,
        entry.afterHash,
        r?.status,
        r ? r.oldHash === null : false,
        pending,
        fileToolWindows,
        budget,
      );
      if (res.verdict === 'match') {
        entry.verified = true;
        verify.verifiedCount += 1;
      } else if (res.verdict === 'mismatch') {
        mismatch.add(rel);
        verify.mismatchCount += 1;
      } else {
        entry.verified = false;
        verify.unknownCount += 1;
        verify.unknownByReason[res.reason] = (verify.unknownByReason[res.reason] ?? 0) + 1;
      }
    }
    stats[rel] = entry;
  }
  return { stats, mismatch, verify };
}

/** 回合末复核某路径在 pending 中的完整回执链（无视 owner 是否已全部消费、含被忽略路径与多 owner 场景）：
 *  只要存在丢弃/乱序/并发重叠/半残未全覆盖/失败回执，或完整链无法确定性匹配现盘，一律返回 true（fail-closed 拒绝保留 confirmedCreated）。 */
function hasRejectedPendingReceipts(
  pending: PendingTurn | undefined,
  abs: string,
  root: string,
): boolean {
  if (!pending) return false;
  const rawRel = normRel(root, abs);
  const rel =
    findKeyByRelKey(pending.receipts, root, rawRel) ??
    findKeyByRelKey(pending.receiptDropped, root, rawRel) ??
    findKeyByRelKey(pending.concurrentEditPaths, root, rawRel) ??
    findKeyByRelKey(pending.files, root, rawRel) ??
    rawRel;
  const targetAbs =
    findKeyByPathKey(pending.confirmedCreatedOwners, abs, root) ??
    findKeyByPathKey(pending.pendingCreateStampOwners, abs, root) ??
    findKeyByPathKey(pending.reconfirmedCreatedOwners, abs, root) ??
    findKeyByPathKey(pending.reconfirmedCreatedPreText, abs, root) ??
    abs;
  return evaluateTurnReceiptChainForAbs(pending, targetAbs, rel).verdict === 'reject';
}

/** 回合末对未收到终态帧的写前新建路径补采签名：存在回执或曾丢弃回执时必须确定性命中 match，否则 fail-closed 撤销并固化 protectedUntracked。 */
function stampUnstampedCreateAtTurnEnd(
  s: SessionState,
  pending: PendingTurn,
  abs: string,
  root: string,
): boolean {
  if (hasRejectedPendingReceipts(pending, abs, root)) {
    reclaimPathConfirmedCreated(s, abs);
    s.protectedUntracked.add(abs);
    return true;
  }
  const id = captureFileIdentity(abs, root);
  if (id) {
    s.confirmedCreatedMeta.set(abs, id);
    return true;
  }
  reclaimPathConfirmedCreated(s, abs);
  s.protectedUntracked.add(abs);
  return true;
}

export function applySettledOpaqueWrite(
  s: SessionState,
  root: string,
  turn: TurnRecord,
  toolCallId?: string,
): boolean {
  let dirty = false;
  if (toolCallId !== undefined) {
    const key = ownerKeyOfToolId(toolCallId);
    if (!turn.toolKeys?.includes(key)) {
      turn.toolKeys = [...(turn.toolKeys ?? []), key];
      dirty = true;
    }
  }
  for (const st of Object.values(turn.stats ?? {})) {
    if (!st.verified) continue;
    st.verified = false;
    dirty = true;
  }
  for (const rel of turn.verifiedCreatedFiles ?? []) {
    const abs = join(root, rel);
    const reclaimed = reclaimPathConfirmedCreated(s, abs);
    if (reclaimed || !s.protectedUntracked.has(abs)) {
      s.protectedUntracked.add(abs);
      dirty = true;
    }
  }
  return dirty;
}

/** 回合结束：拍结束快照，对本回合「开始→结束」之间改过且属于本会话的文件落归因账。 */
export async function runTurnEndScan(host: TurnScanHost, sessionId: string, root: string): Promise<void> {
  await host.awaitRebind(sessionId);
  const startDisposition = (await host.awaitClosedTurnStart?.(sessionId)) ?? { allowOpenFallback: true };
  host.ensureLoaded(sessionId);
  host.ensureCanonicalPaths(sessionId, root);
  const s = host.state(sessionId);
  let dirty = false;
  let attributed: Set<string> | null = null;
  const verifiedCreatedAbs = new Set<string>();
  const closedQueue = host.closedPendings.get(sessionId);
  const queued = closedQueue?.shift();
  if (closedQueue && closedQueue.length === 0) host.closedPendings.delete(sessionId);
  const pending = queued ?? (startDisposition.allowOpenFallback ? host.pendingTurns.get(sessionId) : undefined);
  const scanningActive = pending ? host.scanningPendings : undefined;
  if (pending && scanningActive) {
    const active = scanningActive.get(sessionId);
    if (active) active.push(pending);
    else scanningActive.set(sessionId, [pending]);
  }
  const unregisterScanning = (): void => {
    if (!pending || !scanningActive) return;
    const active = scanningActive.get(sessionId);
    if (!active) return;
    const idx = active.indexOf(pending);
    if (idx >= 0) active.splice(idx, 1);
    if (active.length === 0) scanningActive.delete(sessionId);
  };
  const allowUnattributed = pending ? pending.allowUnattributed : false;
  const fileToolWindows = pending?.windows
    ? [...pending.windows.values()].map((w) => ({ start: w.start, end: w.end ?? Date.now() }))
    : host.collectFileToolWindows(sessionId);
  if (!queued) host.fileToolWindows.delete(sessionId);
  const settledIntents = host.takeWriteIntents(sessionId, pending);
  const settleTurn = (): void => {
    unregisterScanning();
    host.releaseWriteIntents(settledIntents);
    if (pending && host.pendingTurns.get(sessionId) === pending) host.pendingTurns.delete(sessionId);
  };
  let turnStats: Record<string, TurnFileStat> | undefined;
  let retrySafe = true;
  let retryDeferred = false;
  const deferTurnForRetry = (): void => {
    retryDeferred = true;
    unregisterScanning();
    const now = Date.now();
    for (const win of pending?.windows?.values() ?? []) if (win.end === null) win.end = now;
    for (const [, intent] of settledIntents) if (intent.end === null) intent.end = now;
    if (queued && pending) {
      const queue = host.closedPendings.get(sessionId) ?? [];
      if (!queue.includes(pending)) queue.unshift(pending);
      host.closedPendings.set(sessionId, queue);
    }
  };
  const revokeOpaqueVerified = (): void => {
    if (!pending?.opaqueWrites) return;
    for (const abs of verifiedCreatedAbs) {
      reclaimPathConfirmedCreated(s, abs);
      s.protectedUntracked.add(abs);
      dirty = true;
    }
    verifiedCreatedAbs.clear();
    if (turnStats) {
      for (const st of Object.values(turnStats)) {
        if (st.verified) {
          st.verified = false;
          dirty = true;
        }
      }
    }
  };
  const scanCtx: ShadowOpContext = { sessionId, caller: 'scanTurnEnd' };
  try {
  if (pending) {
    const after = await host.shadow.snapshot(root, scanCtx);
    if (after) {
      attributed = new Set();
      if (after !== pending.hash) {
        const { ok: namesOk, files: changed } = await host.shadow.diffNamesChecked(root, pending.hash, after, scanCtx);
        if (!namesOk) {
          log.warn('changes', 'scanTurnEnd skipped turn diff: diffNames failed', {
            sessionId,
            root,
            before: pending.hash.slice(0, 8),
            after: after.slice(0, 8),
          });
        } else {
        const shellNamed = pending.shellNamed ?? new Set<string>();
        const candidate: string[] = [];
        const windowSuppressed: string[] = [];
        for (const rel of changed) {
          if (hasByRelKey(pending.files, root, rel)) {
            candidate.push(rel);
            continue;
          }
          if (host.isRepoBookkeepingFile(rel, root)) continue;
          if (!allowUnattributed) continue;
          const times = host.changedInFileToolWindow(root, rel, fileToolWindows);
          if (!times) continue;
          if (host.windowOfOther(sessionId, root, times)) {
            windowSuppressed.push(rel);
            continue;
          }
          if (host.claimedByOther(sessionId, root, rel, pending.ts)) continue;
          candidate.push(rel);
        }
        const mine: string[] = [];
        const suspects: string[] = [...windowSuppressed];
        const tiers = new Map<string, EvidenceLevel>();
        for (const rel of candidate) {
          if (hasByRelKey(pending.files, root, rel)) {
            mine.push(rel);
            tiers.set(rel, 'E2');
          } else if (!host.ledgeredByOther(sessionId, root, rel) && shellPathMatches(shellNamed, rel, root)) {
            mine.push(rel);
            tiers.set(rel, 'E3');
          } else {
            suspects.push(rel);
          }
        }
        if (mine.length > 0) {
          const { stats, mismatch, verify } = await collectTurnStats(
            host,
            root,
            pending.hash,
            after,
            mine,
            tiers,
            pending,
            fileToolWindows,
            scanCtx,
          );
          if (verify.verifiedCount + verify.mismatchCount + verify.unknownCount > 0) {
            shadowEventBus.emitEvent({
              timestamp: Date.now(),
              traceId: generateTraceId(),
              root,
              scope: 'verify',
              phase: 'turnScan',
              status: verify.mismatchCount > 0 ? 'warn' : 'success',
              sessionId,
              caller: 'scanTurnEnd',
              verifiedCount: verify.verifiedCount,
              mismatchCount: verify.mismatchCount,
              unknownCount: verify.unknownCount,
              ...(Object.keys(verify.unknownByReason).length > 0 ? { unknownByReason: verify.unknownByReason } : {}),
            });
          }
          const mismatchInBaseline =
            mismatch.size > 0 && s.baselineHash && typeof host.shadow.pathsInTree === 'function'
              ? await host.shadow.pathsInTree(root, s.baselineHash, [...mismatch])
              : null;
          retrySafe = false;
          for (const rel of mismatch) {
            const rawAbs = join(root, rel);
            const abs = findKeyByPathKey(s.touched, rawAbs, root) ?? findKeyByPathKey(s.confirmedCreated, rawAbs, root) ?? rawAbs;
            deleteByRelKey(pending.files, root, rel);
            deleteByRelKey(pending.successOwners, root, rel);
            deleteByRelKey(pending.receipts, root, rel);
            deleteByRelKey(pending.receiptless, root, rel);
            deleteByRelKey(pending.concurrentEditPaths, root, rel);
            deleteByPathKey(pending.confirmedNewFiles, abs, root);
            deleteByPathKey(pending.confirmedCreatedOwners, abs, root);
            deleteByPathKey(pending.pendingCreateStampOwners, abs, root);
            deleteByPathKey(pending.reconfirmedCreatedOwners, abs, root);
            deleteByPathKey(pending.reconfirmedCreatedPreText, abs, root);
            const wasConfirmed = reclaimPathConfirmedCreated(s, findKeyByPathKey(s.confirmedCreated, abs, root) ?? abs);
            const missingFromBaseline =
              !mismatchInBaseline || !mismatchInBaseline.ok || !hasByRelKey(mismatchInBaseline.present, root, rel);
            // 回执校验失配且无基线（或曾标 confirmedCreated）：无论是否因 shell 窗口降级保留为 E3，
            // 一律撤销新建豁免与待补采凭证并固化 protectedUntracked，防止补采或显式普通/force revert 误删外部替换文件。
            if (wasConfirmed || missingFromBaseline) {
              s.protectedUntracked.add(abs);
              dirty = true;
            }
            if (deleteByPathKey(s.accepted, abs, root)) {
              host.markLedgerDirty();
              dirty = true;
            }
            const times = host.changedInFileToolWindow(root, rel, fileToolWindows);
            const keepAsE3 =
              shellPathMatches(pending.shellNamed ?? new Set<string>(), rel, root) === true &&
              times !== null &&
              !host.windowOfOther(sessionId, root, times) &&
              !host.claimedByOther(sessionId, root, rel, pending.ts) &&
              !host.ledgeredByOther(sessionId, root, rel);
            if (keepAsE3) {
              tiers.set(rel, 'E3');
              const st = stats[rel];
              if (st) {
                st.tier = 'E3';
                st.verified = false;
              }
            } else {
              const idx = mine.indexOf(rel);
              if (idx >= 0) mine.splice(idx, 1);
              delete stats[rel];
              suspects.push(rel);
              if (deleteByPathKey(pending.newTouched, abs, root)) {
                deleteByPathKey(s.touched, abs, root);
                deleteByPathKey(s.evidence, abs, root);
                deleteByPathKey(s.settledPaths, abs, root);
                dirty = true;
              }
            }
          }
          const settled = mine.filter((rel) => tiers.get(rel) !== 'E2' || hasByRelKey(pending.files, root, rel));
          if (settled.length > 0) {
            if (pending.opaqueWrites) {
              for (const st of Object.values(stats)) if (st.verified) st.verified = false;
            }
            turnStats = stats;
            const eventFiles = settled.filter((rel) => hasByRelKey(pending.files, root, rel));
            const toolKeys = [...collectTurnToolKeys(pending)];
            const turnRecord: TurnRecord = {
              before: pending.hash,
              after,
              files: settled,
              eventFiles,
              ts: Date.now(),
              root,
              ...(pending.seq !== undefined ? { turnSeq: pending.seq } : {}),
              stats,
              ...(toolKeys.length > 0 ? { toolKeys } : {}),
            };
            s.turns.push(turnRecord);
            if (s.turns.length > MAX_TURNS) s.turns.splice(0, s.turns.length - MAX_TURNS);
            for (const rel of settled) {
              const rawAbs = join(root, rel);
              const abs =
                findKeyByPathKey(s.touched, rawAbs, root) ??
                findKeyByPathKey(s.confirmedCreated, rawAbs, root) ??
                rawAbs;
              const tier = tiers.get(rel) ?? 'E3';
              s.evidence.set(abs, tier);
              const st = stats[rel];
              (s.settledPaths ??= new Map()).set(abs, {
                tier,
                status: st?.status ?? 'modified',
                ts: turnRecord.ts,
              });
              if (st?.afterHashKnown === false) {
                // 不可知：保守保留旧值。
              } else if (st?.afterHash) {
                s.lastWriteHash.set(abs, st.afterHash);
              } else {
                deleteByPathKey(s.lastWriteHash, abs, root);
              }
              const confirmedKey = findKeyByPathKey(s.confirmedCreated, abs, root);
              if (confirmedKey !== undefined) {
                const prevMeta = lookupByPathKey(s.confirmedCreatedMeta, confirmedKey, root);
                const stampOwners = lookupByPathKey(pending.pendingCreateStampOwners, confirmedKey, root);
                const hasUnstampedCreate = (stampOwners?.size ?? 0) > 0;
                if (prevMeta) {
                  if (matchesFileIdentity(confirmedKey, prevMeta, root) && !hasRejectedPendingReceipts(pending, confirmedKey, root)) {
                    // 磁盘实例与上次落盘签名完全一致且无未兑现失配回执，保持有效。
                  } else if (!pending.opaqueWrites && st?.verified === true && matchesFileBlobHash(confirmedKey, st.afterHash)) {
                    // 回执链密码学校验通过且现盘字节等于 afterHash，安全更新签名。
                    const id = captureFileIdentity(confirmedKey, root);
                    if (id) {
                      s.confirmedCreatedMeta.set(confirmedKey, id);
                      verifiedCreatedAbs.add(confirmedKey);
                    } else {
                      reclaimPathConfirmedCreated(s, confirmedKey);
                      s.protectedUntracked.add(confirmedKey);
                    }
                  } else {
                    // 回合内落盘完成至 scanTurnEnd 之间（或跨回合）已被外部删建/替换（ABA）：
                    // 绝不盲目重采洗白，立即撤销新建豁免并固化 protectedUntracked。
                    reclaimPathConfirmedCreated(s, confirmedKey);
                    s.protectedUntracked.add(confirmedKey);
                  }
                } else if (!pending.opaqueWrites && st?.verified === true && matchesFileBlobHash(confirmedKey, st.afterHash)) {
                  const id = captureFileIdentity(confirmedKey, root);
                  if (id) {
                    s.confirmedCreatedMeta.set(confirmedKey, id);
                    verifiedCreatedAbs.add(confirmedKey);
                  } else {
                    reclaimPathConfirmedCreated(s, confirmedKey);
                    s.protectedUntracked.add(confirmedKey);
                  }
                } else if (hasUnstampedCreate) {
                  // 仅限本回合写前 !existsSync 且未收到任何 completed/terminal 帧的新建路径首次补采（有回执必严检）。
                  stampUnstampedCreateAtTurnEnd(s, pending, confirmedKey, root);
                } else {
                  // 旧台账缺少签名或本回合无新建补采凭证：fail-closed 撤销并固化保护。
                  reclaimPathConfirmedCreated(s, confirmedKey);
                  s.protectedUntracked.add(confirmedKey);
                }
              }
            }
            if (verifiedCreatedAbs.size > 0) {
              turnRecord.verifiedCreatedFiles = [...verifiedCreatedAbs].map((abs) => normRel(root, abs));
            }
            host.markLedgerDirty();
            dirty = true;
            for (const rel of settled) attributed.add(rel);
            // 防「同回合取消忽略 / 添加否定规则」导致预存被忽略文件首次进入影子快照却被误判为新建：
            // 只要本回合改过任意 .gitignore，即用基线树规则复核本回合新出现的文件并写入持久化保护集。
            if (
              changed.some((r) => {
                const rk = relKeyOf(root, r);
                return rk === '.gitignore' || rk.endsWith('/.gitignore');
              }) &&
              typeof host.shadow.checkIgnoredAtTree === 'function'
            ) {
              const newlyVisible = settled.filter((rel) => stats[rel]?.status === 'added');
              if (newlyVisible.length > 0) {
                const refTree = s.baselineHash ?? pending.hash;
                const priorIgnore = await host.shadow.checkIgnoredAtTree(root, refTree, newlyVisible);
                for (const rel of newlyVisible) {
                  const abs = findKeyByPathKey(s.confirmedCreated, join(root, rel), root) ?? join(root, rel);
                  // 仅对「无法证实由本会话新建」的新显露条目写入 protectedUntracked；已证实新建且未进保护集者放行。
                  if (lookupByRelKey(priorIgnore.states, root, rel) !== 'not-ignored' && !hasByPathKey(s.confirmedCreated, abs, root)) {
                    s.protectedUntracked.add(abs);
                    dirty = true;
                  }
                }
              }
            }
          }
        }
        retrySafe = false;
        const auditOnly = suspects.filter((rel) => host.ledgeredByOther(sessionId, root, rel));
        if (auditOnly.length > 0) {
          s.auditTurns.push({ files: auditOnly, ts: Date.now(), root });
          if (s.auditTurns.length > MAX_TURNS) s.auditTurns.splice(0, s.auditTurns.length - MAX_TURNS);
          dirty = true;
        }
        if (suspects.length > 0) {
          const seen = new Set<string>();
          const rootKey = pathKeyOf(root);
          for (const t of s.suspectTurns) {
            if (t.root !== undefined && pathKeyOf(t.root) !== rootKey) continue;
            for (const rel of t.files) seen.add(relKeyOf(root, rel));
          }
          const fresh = suspects.filter((rel) => !seen.has(relKeyOf(root, rel)));
          if (fresh.length > 0) {
            s.suspectTurns.push({ files: fresh, ts: Date.now(), root });
            if (s.suspectTurns.length > MAX_TURNS) s.suspectTurns.splice(0, s.suspectTurns.length - MAX_TURNS);
            dirty = true;
          }
        }
        }
      }
    }
  }
  if (!s.baselineHash) {
    revokeOpaqueVerified();
    settleTurn();
    if (dirty) {
      host.persist(sessionId);
      dirty = false;
    }
    return;
  }
  const { ok: statOk, changes: stat } = await host.shadow.diffStatChecked(root, s.baselineHash, undefined, scanCtx);
  if (!statOk) {
    log.warn('changes', 'diffStat failed — session change list may be incomplete', {
      sessionId,
      root,
      baselineHash: `${s.baselineHash?.slice(0, 8)}...`,
    });
  }
  if (attributed) {
    for (const rel of attributed) {
      const abs = join(root, rel);
      const acc = lookupByPathKey(s.accepted, abs, root);
      const st = lookupByRelKey(stat, root, rel);
      if (acc && st && acc.status === st.status && acc.adds === st.adds && acc.dels === st.dels) continue;
      if (!hasByPathKey(s.touched, abs, root)) {
        s.touched.set(abs, Date.now());
        dirty = true;
      }
    }
  }
  if (statOk) {
    const pruneCandidates: Array<{ abs: string; rel: string }> = [];
    const e2IgnoredCheckRels: string[] = [];
    for (const abs of [...s.touched.keys()]) {
      const rel = host.relOf(root, abs);
      if (hasByRelKey(stat, root, rel)) continue;
      if (hasByPathKey(s.accepted, abs, root)) continue;
      if (host.turnsFor(root, rel).length > 0) continue;
      if (host.isGitInvisible(root, abs)) continue;
      pruneCandidates.push({ abs, rel });
      if (lookupByPathKey(s.evidence, abs, root) === 'E2' && !isHeavyShadowExcludedRel(rel, root)) {
        try {
          if (statSync(abs).isFile()) e2IgnoredCheckRels.push(rel);
        } catch {
          /* 文件不存在或不可读时照常剪枝 */
        }
      }
    }
    const ignoredCheck =
      e2IgnoredCheckRels.length > 0 && typeof host.shadow.checkIgnored === 'function'
        ? await host.shadow.checkIgnored(root, e2IgnoredCheckRels)
        : null;
    for (const { abs, rel } of pruneCandidates) {
      // 方案 1A：AI 编辑工具（E2 证据）显式改写的 .gitignore 文件（非重目录且磁盘现存），
      // 影子 git 按契约 427 不拍基线，但保留 E2 记录供清单「已忽略」分组只读展示；
      // 确认命中忽略时固化进 protectedUntracked，探测失败（unknown）则 fail-closed 不剪枝。
      const ignoreState = ignoredCheck ? lookupByRelKey(ignoredCheck.states, root, rel) : undefined;
      if (ignoreState === 'ignored') {
        if (!hasByPathKey(s.confirmedCreated, abs, root) && !hasByPathKey(s.protectedUntracked, abs, root)) {
          s.protectedUntracked.add(abs);
          dirty = true;
        }
        continue;
      }
      if (ignoreState === 'unknown') continue;
      deleteByPathKey(s.touched, abs, root);
      deleteByPathKey(s.evidence, abs, root);
      deleteByPathKey(s.lastWriteHash, abs, root);
      deleteByPathKey(s.settledPaths, abs, root);
      reclaimPathConfirmedCreated(s, abs);
      dirty = true;
    }
  }
  const activeNewFiles = host.activeConfirmedNewFiles?.(sessionId, pending);
  revokeOpaqueVerified();
  // 巡检仍留在 confirmedCreated 中的路径（含仍处于 .gitignore 未进 settled 的文件）：
  // 已有签名者必须与现盘匹配（失配 = ABA，立即撤销并固化 protectedUntracked）；
  // 无签名者只允许本回合未收到终态帧的写前新建首次补采，旧台账无签名一律 fail-closed 撤销。
  for (const abs of [...s.confirmedCreated]) {
    if (activeNewFiles?.has(abs) || !existsSync(abs)) continue;
    const prevMeta = s.confirmedCreatedMeta.get(abs);
    if (prevMeta) {
      if (
        !matchesFileIdentity(abs, prevMeta, root) ||
        (!verifiedCreatedAbs.has(abs) && hasRejectedPendingReceipts(pending, abs, root))
      ) {
        reclaimPathConfirmedCreated(s, abs);
        s.protectedUntracked.add(abs);
        dirty = true;
      }
    } else if (pending && (pending.pendingCreateStampOwners?.get(abs)?.size ?? 0) > 0) {
      if (stampUnstampedCreateAtTurnEnd(s, pending, abs, root)) dirty = true;
    } else {
      reclaimPathConfirmedCreated(s, abs);
      s.protectedUntracked.add(abs);
      dirty = true;
    }
  }
  if (reclaimAbsentConfirmedCreated(s, activeNewFiles)) {
    dirty = true;
  }
  settleTurn();
  if (dirty) {
    host.persist(sessionId);
    dirty = false;
  }
  } catch (err) {
    if (retrySafe && !turnStats && !dirty) deferTurnForRetry();
    throw err;
  } finally {
    if (!retryDeferred) settleTurn();
    if (dirty) {
      try {
        host.persist(sessionId);
      } catch {
        /* 异常路径尽力落盘已变更台账，不掩盖原始异常 */
      }
    }
  }
}
