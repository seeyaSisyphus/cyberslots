import { extname, join } from 'node:path';

import { log } from '../log/logger';
import { blobHashCandidates, countOccurrences, isEdgeWhitespaceOnlyPatch } from './changeTrackerSemantic';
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
  type WriteIntent,
} from './changeTrackerTypes';
import { shellPathMatches, applyPatchReceipt, type EditReceipt } from './fileMutationRisk';
import { gitBlobHashHex, type ShadowGit, type ShadowOpContext } from './shadowGit';
import { generateTraceId, shadowEventBus } from './shadowGitObserver';

export interface TurnScanHost {
  shadow: ShadowGit;
  closedPendings: Map<string, PendingTurn[]>;
  pendingTurns: Map<string, PendingTurn>;
  fileToolWindows: Map<string, Map<string, FileToolWindow>>;
  awaitRebind(sessionId: string): Promise<void>;
  ensureLoaded(sessionId: string): void;
  ensureCanonicalPaths(sessionId: string, root: string): void;
  state(sessionId: string): SessionState;
  collectFileToolWindows(sessionId: string): Array<{ start: number; end: number }>;
  takeWriteIntents(sessionId: string, pending?: PendingTurn): Array<[string, WriteIntent]>;
  releaseWriteIntents(entries: Array<[string, WriteIntent]>): void;
  isRepoBookkeepingFile(rel: string): boolean;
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
  if (pending.receiptless?.has(rel)) return { verdict: 'unknown', reason: 'no-receipt' };
  if (pending.receiptDropped?.has(rel)) return { verdict: 'unknown', reason: 'receipt-dropped' };
  const all = pending.receipts?.get(rel);
  if (!all || all.length === 0) return { verdict: 'unknown', reason: 'no-receipt' };
  const times = host.changedInFileToolWindow(root, rel, fileToolWindows);
  if (times && !shellPathMatches(pending.shellNamed ?? new Set<string>(), rel)) {
    return { verdict: 'unknown', reason: 'shell-window-overlap' };
  }
  const healthy = (list: EditReceipt[]): EditReceipt[] =>
    list.filter((r) => (pending.toolStatus?.get(r.toolCallId) ?? 'success') !== 'failed');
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
  if (pending.receiptless?.has(rel)) return { verdict: 'unknown', reason: 'no-receipt' };
  const latest = pending.receipts?.get(rel) ?? [];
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
    const n = num.get(rel);
    return !sem.has(rel) && numOk && semOk && (n?.adds ?? 0) + (n?.dels ?? 0) > 0;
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
    const n = num.get(rel);
    const adds = n?.adds ?? 0;
    const dels = n?.dels ?? 0;
    const r = raw.get(rel);
    const entry: TurnFileStat = {
      adds,
      dels,
      status: r?.status ?? 'modified',
      afterHash: r?.newHash ?? null,
      afterHashKnown: raw.has(rel),
      tier: tiers.get(rel) ?? 'E3',
    };
    if (fmtCandidateSet.has(rel) && fmtPatch.ok) {
      const patch = fmtPatch.patches.get(rel);
      const texts = fmtTexts.get(rel);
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

/** 回合结束：拍结束快照，对本回合「开始→结束」之间改过且属于本会话的文件落归因账。 */
export async function runTurnEndScan(host: TurnScanHost, sessionId: string, root: string): Promise<void> {
  await host.awaitRebind(sessionId);
  host.ensureLoaded(sessionId);
  host.ensureCanonicalPaths(sessionId, root);
  const s = host.state(sessionId);
  let dirty = false;
  let attributed: Set<string> | null = null;
  const closedQueue = host.closedPendings.get(sessionId);
  const queued = closedQueue?.shift();
  if (closedQueue && closedQueue.length === 0) host.closedPendings.delete(sessionId);
  const pending = queued ?? host.pendingTurns.get(sessionId);
  const allowUnattributed = pending ? pending.allowUnattributed : false;
  const fileToolWindows = pending?.windows
    ? [...pending.windows.values()].map((w) => ({ start: w.start, end: w.end ?? Date.now() }))
    : host.collectFileToolWindows(sessionId);
  if (!queued) host.fileToolWindows.delete(sessionId);
  const settledIntents = host.takeWriteIntents(sessionId, pending);
  const settleTurn = (): void => {
    host.releaseWriteIntents(settledIntents);
    if (host.pendingTurns.get(sessionId) === pending) host.pendingTurns.delete(sessionId);
  };
  const scanCtx: ShadowOpContext = { sessionId, caller: 'scanTurnEnd' };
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
          if (pending.files.has(rel)) {
            candidate.push(rel);
            continue;
          }
          if (host.isRepoBookkeepingFile(rel)) continue;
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
          if (pending.files.has(rel)) {
            mine.push(rel);
            tiers.set(rel, 'E2');
          } else if (!host.ledgeredByOther(sessionId, root, rel) && shellPathMatches(shellNamed, rel)) {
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
          for (const rel of mismatch) {
            pending.files.delete(rel);
            pending.successOwners?.delete(rel);
            pending.receipts?.delete(rel);
            pending.receiptless?.delete(rel);
            if (s.accepted.delete(join(root, rel))) {
              host.markLedgerDirty();
              dirty = true;
            }
            const times = host.changedInFileToolWindow(root, rel, fileToolWindows);
            const keepAsE3 =
              shellPathMatches(pending.shellNamed ?? new Set<string>(), rel) === true &&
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
              const abs = join(root, rel);
              if (pending.newTouched?.delete(abs)) {
                s.touched.delete(abs);
                s.evidence.delete(abs);
                dirty = true;
              }
            }
          }
          const settled = mine.filter((rel) => tiers.get(rel) !== 'E2' || pending.files.has(rel));
          if (settled.length > 0) {
            const eventFiles = settled.filter((rel) => pending.files.has(rel));
            s.turns.push({
              before: pending.hash,
              after,
              files: settled,
              eventFiles,
              ts: Date.now(),
              ...(pending.seq !== undefined ? { turnSeq: pending.seq } : {}),
              stats,
            });
            if (s.turns.length > MAX_TURNS) s.turns.splice(0, s.turns.length - MAX_TURNS);
            for (const rel of settled) {
              const abs = join(root, rel);
              s.evidence.set(abs, tiers.get(rel) ?? 'E3');
              const st = stats[rel];
              if (st?.afterHashKnown === false) {
                // 不可知：保守保留旧值。
              } else if (st?.afterHash) {
                s.lastWriteHash.set(abs, st.afterHash);
              } else {
                s.lastWriteHash.delete(abs);
              }
            }
            host.markLedgerDirty();
            dirty = true;
            for (const rel of settled) attributed.add(rel);
          }
        }
        const auditOnly = suspects.filter((rel) => host.ledgeredByOther(sessionId, root, rel));
        if (auditOnly.length > 0) {
          s.auditTurns.push({ files: auditOnly, ts: Date.now() });
          if (s.auditTurns.length > MAX_TURNS) s.auditTurns.splice(0, s.auditTurns.length - MAX_TURNS);
          dirty = true;
        }
        if (suspects.length > 0) {
          const seen = new Set<string>();
          for (const t of s.suspectTurns) for (const rel of t.files) seen.add(rel);
          const fresh = suspects.filter((rel) => !seen.has(rel));
          if (fresh.length > 0) {
            s.suspectTurns.push({ files: fresh, ts: Date.now() });
            if (s.suspectTurns.length > MAX_TURNS) s.suspectTurns.splice(0, s.suspectTurns.length - MAX_TURNS);
            dirty = true;
          }
        }
        }
      }
    }
  }
  if (!s.baselineHash) {
    settleTurn();
    if (dirty) host.persist(sessionId);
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
      const acc = s.accepted.get(abs);
      const st = stat.get(rel);
      if (acc && st && acc.status === st.status && acc.adds === st.adds && acc.dels === st.dels) continue;
      if (!s.touched.has(abs)) {
        s.touched.set(abs, Date.now());
        dirty = true;
      }
    }
  }
  if (statOk) {
    for (const abs of [...s.touched.keys()]) {
      const rel = host.relOf(root, abs);
      if (stat.has(rel)) continue;
      if (s.accepted.has(abs)) continue;
      if (host.turnsFor(root, rel).length > 0) continue;
      if (host.isGitInvisible(root, abs)) continue;
      s.touched.delete(abs);
      s.evidence.delete(abs);
      s.lastWriteHash.delete(abs);
      dirty = true;
    }
  }
  settleTurn();
  if (dirty) host.persist(sessionId);
}
