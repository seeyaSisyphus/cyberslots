import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { basename } from 'node:path';

import { log } from '../log/logger';
import { retainCorruptCopy, reportPersistError, writeFileAtomicSync } from '../util/atomicFile';
import { generateTraceId, shadowEventBus } from './shadowGitObserver';
import { normalizeCreatedFileIdentity, normalizeTurnStats } from './changeTrackerSemantic';
import {
  positiveSeq,
  type AcceptedChange,
  type AuditTurnRecord,
  type CreatedFileIdentity,
  type EvidenceLevel,
  type PromptMark,
  type SessionState,
  type SettledPathSummary,
  type TurnRecord,
} from './changeTrackerTypes';

export interface LedgerCodecHost {
  dir: string;
  file(sessionId: string): string;
  loaded: Set<string>;
  deleted?: ReadonlySet<string>;
  corruptLedgers: Set<string>;
  canonicalRoots: Map<string, string>;
  sessions: Map<string, SessionState>;
  canonicalAbs(root: string, rawPath: string): string;
  markLedgerDirty(): void;
}

/** 台账路径键的一次性规范化迁移（legacy → canonical）。 */
export function ensureSessionCanonicalPaths(host: LedgerCodecHost, sessionId: string, root: string): void {
  if (host.canonicalRoots.get(sessionId) === root) return;
  host.canonicalRoots.set(sessionId, root);
  const s = host.sessions.get(sessionId);
  if (!s) return;
  let dirty = false;
  const migrate = (abs: string): string => {
    const canonical = host.canonicalAbs(root, abs);
    if (canonical === abs) return abs;
    dirty = true;
    return canonical;
  };
  if (s.touched.size > 0) {
    const next = new Map<string, number>();
    for (const [abs, ts] of s.touched) {
      const key = migrate(abs);
      const prev = next.get(key);
      next.set(key, prev === undefined ? ts : Math.max(prev, ts));
    }
    s.touched = next;
  }
  if (s.accepted.size > 0) {
    const next = new Map<string, AcceptedChange>();
    for (const [abs, acc] of s.accepted) {
      const key = migrate(abs);
      const prev = next.get(key);
      next.set(key, prev && prev.ts > acc.ts ? prev : { ...acc, path: key });
    }
    s.accepted = next;
  }
  if (s.evidence.size > 0) {
    const next = new Map<string, EvidenceLevel>();
    for (const [abs, level] of s.evidence) next.set(migrate(abs), level);
    s.evidence = next;
  }
  if (s.lastWriteHash.size > 0) {
    const next = new Map<string, string>();
    for (const [abs, hash] of s.lastWriteHash) next.set(migrate(abs), hash);
    s.lastWriteHash = next;
  }
  if (s.settledPaths && s.settledPaths.size > 0) {
    const next = new Map<string, SettledPathSummary>();
    for (const [abs, summary] of s.settledPaths) {
      const key = migrate(abs);
      const prev = next.get(key);
      next.set(key, prev && prev.ts > summary.ts ? prev : summary);
    }
    s.settledPaths = next;
  }
  if (s.protectedUntracked.size > 0) {
    const next = new Set<string>();
    for (const abs of s.protectedUntracked) next.add(migrate(abs));
    s.protectedUntracked = next;
  }
  if (s.confirmedCreated.size > 0) {
    const next = new Set<string>();
    for (const abs of s.confirmedCreated) {
      const key = migrate(abs);
      if (!s.protectedUntracked.has(key)) next.add(key);
    }
    s.confirmedCreated = next;
  }
  if (s.confirmedCreatedMeta.size > 0) {
    const next = new Map<string, CreatedFileIdentity>();
    for (const [abs, meta] of s.confirmedCreatedMeta) {
      const key = migrate(abs);
      if (s.confirmedCreated.has(key) && !s.protectedUntracked.has(key)) next.set(key, meta);
    }
    s.confirmedCreatedMeta = next;
  }
  if (s.lastUndoSafety?.files || s.lastUndoSafety?.confirmedCreated || s.lastUndoSafety?.deletedFiles) {
    s.lastUndoSafety = {
      ...s.lastUndoSafety,
      ...(s.lastUndoSafety.files ? { files: s.lastUndoSafety.files.map(migrate) } : {}),
      ...(s.lastUndoSafety.confirmedCreated
        ? { confirmedCreated: s.lastUndoSafety.confirmedCreated.map(migrate) }
        : {}),
      ...(s.lastUndoSafety.deletedFiles ? { deletedFiles: s.lastUndoSafety.deletedFiles.map(migrate) } : {}),
    };
  }
  if (dirty) {
    host.markLedgerDirty();
    persistSessionLedger(host, sessionId);
  }
}

export function loadSessionLedger(host: LedgerCodecHost, sessionId: string): void {
  if (host.deleted?.has(sessionId) || host.loaded.has(sessionId)) return;
  host.loaded.add(sessionId);
  host.corruptLedgers.delete(sessionId);
  try {
    const f = host.file(sessionId);
    if (!existsSync(f)) return;
    const raw = JSON.parse(readFileSync(f, 'utf8')) as {
      baselineHash?: unknown;
      baselineGitHead?: unknown;
      touched?: unknown;
      accepted?: unknown;
      marks?: unknown;
      turns?: unknown;
      auditTurns?: unknown;
      suspectTurns?: unknown;
      evidence?: unknown;
      lastWriteHash?: unknown;
      settledPaths?: unknown;
      protectedUntracked?: unknown;
      confirmedCreated?: unknown;
      confirmedCreatedMeta?: unknown;
      lastUndoSafety?: unknown;
      fallbackEligible?: unknown;
      unverifiedClosedTurn?: unknown;
      priorRootChangeRecorded?: unknown;
      linked?: unknown;
      nextTurnSeq?: unknown;
    };
    const touchedValid = Array.isArray(raw.touched) || (!!raw.touched && typeof raw.touched === 'object');
    const linkedValid = !!raw.linked && typeof raw.linked === 'object' && !Array.isArray(raw.linked);
    if (raw && typeof raw === 'object' && (touchedValid || linkedValid)) {
      const marks = Array.isArray(raw.marks)
        ? raw.marks
            .filter(
              (m): m is PromptMark =>
                !!m && typeof m === 'object' && typeof (m as PromptMark).messageId === 'string' && typeof (m as PromptMark).hash === 'string' && typeof (m as PromptMark).ts === 'number',
            )
            .map((m): PromptMark => {
              const out: PromptMark = { messageId: m.messageId, hash: m.hash, ts: m.ts };
              const seq = positiveSeq((m as { turnSeq?: unknown }).turnSeq);
              if (seq !== undefined) out.turnSeq = seq;
              if ((m as { sharedTurn?: unknown }).sharedTurn === true) out.sharedTurn = true;
              return out;
            })
        : [];
      const turns = Array.isArray(raw.turns)
        ? raw.turns
            .filter((t): t is TurnRecord => {
              if (!t || typeof t !== 'object') return false;
              const r = t as TurnRecord;
              if (typeof r.before !== 'string' || typeof r.after !== 'string' || typeof r.ts !== 'number') return false;
              if (!Array.isArray(r.files) || !r.files.every((x) => typeof x === 'string')) return false;
              if (r.eventFiles !== undefined && (!Array.isArray(r.eventFiles) || !r.eventFiles.every((x) => typeof x === 'string'))) return false;
              if (r.toolKeys !== undefined && (!Array.isArray(r.toolKeys) || !r.toolKeys.every((x) => typeof x === 'string'))) return false;
              if (r.verifiedCreatedFiles !== undefined && (!Array.isArray(r.verifiedCreatedFiles) || !r.verifiedCreatedFiles.every((x) => typeof x === 'string'))) return false;
              return true;
            })
            .map((t): TurnRecord => {
              const stats = normalizeTurnStats((t as { stats?: unknown }).stats);
              const out: TurnRecord = { before: t.before, after: t.after, files: t.files, ts: t.ts };
              if (typeof t.root === 'string' && t.root) out.root = t.root;
              if (t.eventFiles) out.eventFiles = t.eventFiles;
              if (t.toolKeys) out.toolKeys = [...t.toolKeys];
              if (t.verifiedCreatedFiles) out.verifiedCreatedFiles = [...t.verifiedCreatedFiles];
              const seq = positiveSeq((t as { turnSeq?: unknown }).turnSeq);
              if (seq !== undefined) out.turnSeq = seq;
              if (stats) out.stats = stats;
              return out;
            })
        : [];
      const normalizeAuditList = (items: unknown): AuditTurnRecord[] =>
        Array.isArray(items)
          ? items
              .filter((t): t is AuditTurnRecord => {
                if (!t || typeof t !== 'object') return false;
                const r = t as AuditTurnRecord;
                if (typeof r.ts !== 'number') return false;
                if (!Array.isArray(r.files) || !r.files.every((x) => typeof x === 'string')) return false;
                return true;
              })
              .map((t): AuditTurnRecord => ({
                files: [...t.files],
                ts: t.ts,
                ...(typeof t.root === 'string' && t.root ? { root: t.root } : {}),
              }))
          : [];
      const auditTurns = normalizeAuditList(raw.auditTurns);
      const suspectTurns = normalizeAuditList(raw.suspectTurns);
      const evidence = new Map<string, EvidenceLevel>();
      if (raw.evidence && typeof raw.evidence === 'object' && !Array.isArray(raw.evidence)) {
        for (const [p, value] of Object.entries(raw.evidence as Record<string, unknown>)) {
          if (value === 'E1' || value === 'E2' || value === 'E3' || value === 'E4') evidence.set(p, value);
        }
      }
      const lastWriteHash = new Map<string, string>();
      if (raw.lastWriteHash && typeof raw.lastWriteHash === 'object' && !Array.isArray(raw.lastWriteHash)) {
        for (const [p, value] of Object.entries(raw.lastWriteHash as Record<string, unknown>)) {
          if (typeof value === 'string' && value) lastWriteHash.set(p, value);
        }
      }
      const settledPaths = new Map<string, SettledPathSummary>();
      if (raw.settledPaths && typeof raw.settledPaths === 'object' && !Array.isArray(raw.settledPaths)) {
        for (const [p, value] of Object.entries(raw.settledPaths as Record<string, unknown>)) {
          const item = value as Partial<SettledPathSummary> | null;
          if (
            item &&
            typeof item === 'object' &&
            (item.tier === 'E1' || item.tier === 'E2' || item.tier === 'E3' || item.tier === 'E4') &&
            (item.status === 'modified' || item.status === 'added' || item.status === 'deleted') &&
            typeof item.ts === 'number'
          ) {
            settledPaths.set(p, { tier: item.tier, status: item.status, ts: item.ts });
          }
        }
      }
      const protectedUntracked = new Set<string>();
      if (Array.isArray(raw.protectedUntracked)) {
        for (const p of raw.protectedUntracked) {
          if (typeof p === 'string' && p) protectedUntracked.add(p);
        }
      }
      const confirmedCreated = new Set<string>();
      if (Array.isArray(raw.confirmedCreated)) {
        for (const p of raw.confirmedCreated) {
          if (typeof p === 'string' && p && !protectedUntracked.has(p)) confirmedCreated.add(p);
        }
      }
      const confirmedCreatedMeta = new Map<string, CreatedFileIdentity>();
      if (raw.confirmedCreatedMeta && typeof raw.confirmedCreatedMeta === 'object' && !Array.isArray(raw.confirmedCreatedMeta)) {
        for (const [p, value] of Object.entries(raw.confirmedCreatedMeta as Record<string, unknown>)) {
          if (!confirmedCreated.has(p) || protectedUntracked.has(p)) continue;
          const meta = normalizeCreatedFileIdentity(value);
          if (meta) confirmedCreatedMeta.set(p, meta);
        }
      }
      const accepted = new Map<string, AcceptedChange>();
      if (raw.accepted && typeof raw.accepted === 'object' && !Array.isArray(raw.accepted)) {
        for (const [path, value] of Object.entries(raw.accepted as Record<string, unknown>)) {
          const a = value as Partial<AcceptedChange> | null;
          if (
            a &&
            typeof a === 'object' &&
            typeof a.path === 'string' &&
            typeof a.name === 'string' &&
            (a.status === 'modified' || a.status === 'added' || a.status === 'deleted') &&
            typeof a.adds === 'number' &&
            typeof a.dels === 'number'
          ) {
            accepted.set(path, {
              path: a.path,
              name: a.name,
              status: a.status,
              adds: a.adds,
              dels: a.dels,
              ts: typeof a.ts === 'number' ? a.ts : 0,
              ...(a.tracked === false ? { tracked: false } : {}),
            });
          }
        }
      }
      const touched = new Map<string, number>();
      if (Array.isArray(raw.touched)) {
        for (const x of raw.touched) if (typeof x === 'string') touched.set(x, 0);
      } else if (raw.touched && typeof raw.touched === 'object') {
        for (const [p, ts] of Object.entries(raw.touched as Record<string, unknown>)) {
          if (typeof ts === 'number') touched.set(p, ts);
        }
      }
      const rawSafety = raw.lastUndoSafety as Partial<{
        hash: unknown;
        ts: unknown;
        files: unknown;
        confirmedCreated: unknown;
        deletedFiles: unknown;
      }> | null;
      const lastUndoSafety =
        rawSafety && typeof rawSafety === 'object' && typeof rawSafety.hash === 'string' && typeof rawSafety.ts === 'number'
          ? {
              hash: rawSafety.hash,
              ts: rawSafety.ts,
              ...(Array.isArray(rawSafety.files) && rawSafety.files.every((x) => typeof x === 'string')
                ? { files: rawSafety.files as string[] }
                : {}),
              ...(Array.isArray(rawSafety.confirmedCreated) &&
              rawSafety.confirmedCreated.every((x) => typeof x === 'string')
                ? { confirmedCreated: rawSafety.confirmedCreated as string[] }
                : {}),
              ...(Array.isArray(rawSafety.deletedFiles) &&
              rawSafety.deletedFiles.every((x) => typeof x === 'string')
                ? { deletedFiles: rawSafety.deletedFiles as string[] }
                : {}),
            }
          : undefined;
      const linked = new Map<string, string>();
      if (raw.linked && typeof raw.linked === 'object' && !Array.isArray(raw.linked)) {
        for (const [sourceId, sourceRoot] of Object.entries(raw.linked as Record<string, unknown>)) {
          if (sourceId && typeof sourceRoot === 'string' && sourceRoot) linked.set(sourceId, sourceRoot);
        }
      }
      const maxSeq = Math.max(
        0,
        ...marks.map((m) => m.turnSeq ?? 0),
        ...turns.map((t) => t.turnSeq ?? 0),
      );
      const nextTurnSeq = Math.max(positiveSeq(raw.nextTurnSeq) ?? 0, maxSeq + 1, 1);
      host.sessions.set(sessionId, {
        baselineHash: typeof raw.baselineHash === 'string' ? raw.baselineHash : null,
        ...(typeof raw.baselineGitHead === 'string' ? { baselineGitHead: raw.baselineGitHead } : {}),
        touched,
        accepted,
        marks,
        turns,
        auditTurns,
        suspectTurns,
        evidence,
        lastWriteHash,
        ...(settledPaths.size > 0 ? { settledPaths } : {}),
        protectedUntracked,
        confirmedCreated,
        confirmedCreatedMeta,
        lastUndoSafety,
        fallbackEligible: typeof raw.fallbackEligible === 'boolean' ? raw.fallbackEligible : undefined,
        unverifiedClosedTurn: raw.unverifiedClosedTurn === true ? true : undefined,
        priorRootChangeRecorded: raw.priorRootChangeRecorded === true ? true : undefined,
        linked,
        nextTurnSeq,
      });
      host.markLedgerDirty();
    } else {
      host.corruptLedgers.add(sessionId);
      const file = host.file(sessionId);
      const backup = existsSync(file) ? retainCorruptCopy(file) : undefined;
      log.warn('changes', 'change ledger schema invalid, retained copy and treating as unavailable', {
        sessionId,
        backup,
      });
    }
  } catch (err) {
    host.corruptLedgers.add(sessionId);
    const file = host.file(sessionId);
    const backup = existsSync(file) ? retainCorruptCopy(file) : undefined;
    const error = err instanceof Error ? err.message : String(err);
    log.warn('changes', 'change ledger corrupted, retained copy and treating as empty', { sessionId, backup }, err);
    shadowEventBus.emitEvent({
      timestamp: Date.now(),
      traceId: generateTraceId(),
      root: '',
      scope: 'ledger',
      phase: 'load',
      status: 'error',
      sessionId,
      backup: backup ? basename(backup) : undefined,
      error,
    });
  }
}

export function persistSessionLedger(host: LedgerCodecHost, sessionId: string): void {
  host.markLedgerDirty();
  if (host.deleted?.has(sessionId)) return;
  try {
    const s = host.sessions.get(sessionId);
    if (
      !s ||
      (!s.baselineHash &&
        s.nextTurnSeq <= 1 &&
        s.touched.size === 0 &&
        s.accepted.size === 0 &&
        s.marks.length === 0 &&
        s.turns.length === 0 &&
        s.auditTurns.length === 0 &&
        s.suspectTurns.length === 0 &&
        (s.settledPaths?.size ?? 0) === 0 &&
        s.protectedUntracked.size === 0 &&
        s.confirmedCreated.size === 0 &&
        s.linked.size === 0 &&
        s.fallbackEligible !== true &&
        s.unverifiedClosedTurn !== true &&
        s.priorRootChangeRecorded !== true)
    ) {
      rmSync(host.file(sessionId), { force: true });
      return;
    }
    mkdirSync(host.dir, { recursive: true });
    writeFileAtomicSync(
      host.file(sessionId),
      JSON.stringify({
        baselineHash: s.baselineHash,
        ...(s.baselineGitHead !== undefined ? { baselineGitHead: s.baselineGitHead } : {}),
        touched: Object.fromEntries(s.touched),
        accepted: Object.fromEntries(s.accepted),
        marks: s.marks,
        turns: s.turns,
        auditTurns: s.auditTurns,
        suspectTurns: s.suspectTurns,
        evidence: Object.fromEntries(s.evidence),
        lastWriteHash: Object.fromEntries(s.lastWriteHash),
        ...(s.settledPaths && s.settledPaths.size > 0 ? { settledPaths: Object.fromEntries(s.settledPaths) } : {}),
        ...(s.protectedUntracked.size > 0 ? { protectedUntracked: [...s.protectedUntracked] } : {}),
        ...(s.confirmedCreated.size > 0 ? { confirmedCreated: [...s.confirmedCreated] } : {}),
        ...(s.confirmedCreatedMeta.size > 0
          ? { confirmedCreatedMeta: Object.fromEntries(s.confirmedCreatedMeta) }
          : {}),
        lastUndoSafety: s.lastUndoSafety,
        fallbackEligible: s.fallbackEligible,
        ...(s.unverifiedClosedTurn ? { unverifiedClosedTurn: true } : {}),
        ...(s.priorRootChangeRecorded ? { priorRootChangeRecorded: true } : {}),
        linked: Object.fromEntries(s.linked),
        nextTurnSeq: s.nextTurnSeq,
      }),
    );
  } catch (err) {
    const file = host.file(sessionId);
    reportPersistError('changes', file, err);
    shadowEventBus.emitEvent({
      timestamp: Date.now(),
      traceId: generateTraceId(),
      root: '',
      scope: 'ledger',
      phase: 'persist',
      status: 'error',
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
