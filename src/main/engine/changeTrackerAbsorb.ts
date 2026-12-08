/**
 * changeTrackerAbsorb — 把已结算派生子会话（XAgent `'shared'` 工作区子代理等）
 * 的变更台账吸纳进宿主（父）会话台账。
 *
 * 与 `ChangeTracker.link` 的区别：`link` 只记引用并要求源会话台账持续存在
 * （赛马 Builder）；XAgent 子会话结算后立即 `closeAndDeleteDerived` 删除，
 * 必须先将 `touched / accepted / turns / evidence / lastWriteHash` 物理吸纳到
 * 父会话台账，父会话后续 diff / 接受 / 回退 / undo 才能保留并撤销子代理的修改。
 *
 * 注意：吸收进父会话的 `TurnRecord` 刻意省略 `turnSeq`（子会话自有的回合号序列
 * 与父会话不在同一命名空间），让 `turnAfterMark` 回落到 `t.ts >= mark.ts` 的
 * 时间戳比较口径，防止误撤销或漏撤销。
 */

export interface AbsorbableTurnRecord {
  before: string;
  after: string;
  files: string[];
  turnSeq?: number;
  eventFiles?: string[];
  ts: number;
  root?: string;
  stats?: Record<string, unknown>;
}

export interface AbsorbableAuditTurn {
  files: string[];
  ts: number;
  root?: string;
}

export interface AbsorbableSettledPath {
  tier: string;
  status: 'modified' | 'added' | 'deleted';
  ts: number;
}

export interface AbsorbableAcceptedChange {
  path: string;
  name: string;
  status: 'modified' | 'added' | 'deleted';
  adds: number;
  dels: number;
  ts: number;
  tracked?: false;
}

export interface AbsorbableChangeState<
  TEvi extends string = 'E1' | 'E2' | 'E3' | 'E4',
  TTurn extends AbsorbableTurnRecord = AbsorbableTurnRecord,
  TAudit extends AbsorbableAuditTurn = AbsorbableAuditTurn,
  TAcc extends AbsorbableAcceptedChange = AbsorbableAcceptedChange,
> {
  baselineHash: string | null;
  baselineGitHead?: string;
  touched: Map<string, number>;
  accepted: Map<string, TAcc>;
  marks: unknown[];
  turns: TTurn[];
  auditTurns: TAudit[];
  suspectTurns: TAudit[];
  evidence: Map<string, TEvi>;
  lastWriteHash: Map<string, string>;
  settledPaths?: Map<string, AbsorbableSettledPath>;
  protectedUntracked?: Set<string>;
  confirmedCreated?: Set<string>;
  confirmedCreatedMeta?: Map<string, unknown>;
  lastUndoSafety?: unknown;
  fallbackEligible?: boolean;
  unverifiedClosedTurn?: boolean;
  linked: Map<string, string>;
  nextTurnSeq: number;
}

const EVIDENCE_RANK: Readonly<Record<string, number>> = {
  E1: 1,
  E2: 2,
  E3: 3,
  E4: 4,
};

function strongerEvidence<TEvi extends string>(cur: TEvi | undefined, incoming: TEvi): TEvi {
  if (!cur) return incoming;
  return (EVIDENCE_RANK[incoming] ?? 99) < (EVIDENCE_RANK[cur] ?? 99) ? incoming : cur;
}

/**
 * 将 `src` 台账中的变更完整吸纳进 `host` 并清空 `src`（保证幂等且不重复占权）。
 * 返回是否对 `host` 产生任何结构变化（调用方据此决定是否持久化）。
 */
export function absorbSessionChangeState<
  TEvi extends string,
  TTurn extends AbsorbableTurnRecord,
  TAudit extends AbsorbableAuditTurn,
  TAcc extends AbsorbableAcceptedChange,
>(
  host: AbsorbableChangeState<TEvi, TTurn, TAudit, TAcc>,
  src: AbsorbableChangeState<TEvi, TTurn, TAudit, TAcc>,
  sourceSessionId: string,
  normalizePath?: (abs: string) => string,
  sourceRoot?: string,
): boolean {
  const hasSrcChanges =
    Boolean(src.baselineHash) ||
    src.touched.size > 0 ||
    src.accepted.size > 0 ||
    src.turns.length > 0 ||
    src.auditTurns.length > 0 ||
    src.suspectTurns.length > 0 ||
    src.lastWriteHash.size > 0 ||
    (src.settledPaths?.size ?? 0) > 0 ||
    (src.protectedUntracked?.size ?? 0) > 0 ||
    (src.confirmedCreated?.size ?? 0) > 0 ||
    src.fallbackEligible === true ||
    src.unverifiedClosedTurn === true;
  const hadLink = host.linked.delete(sourceSessionId);
  if (!hasSrcChanges) return hadLink;

  if (!host.baselineHash && src.baselineHash) {
    host.baselineHash = src.baselineHash;
    if (host.baselineGitHead === undefined && src.baselineGitHead !== undefined) {
      host.baselineGitHead = src.baselineGitHead;
    }
  }

  // 在覆写 host.touched 之前快照既有时间戳，供 lastWriteHash 判新用。
  const prevHostTouched = new Map<string, number>();
  for (const [rawAbs, ts] of src.touched) {
    const abs = normalizePath ? normalizePath(rawAbs) : rawAbs;
    const prev = host.touched.get(abs);
    if (prev !== undefined && !prevHostTouched.has(abs)) {
      prevHostTouched.set(abs, prev);
    }
    host.touched.set(abs, prev === undefined ? ts : Math.max(prev, ts));
    const acc = host.accepted.get(abs);
    if (acc && (ts === 0 || ts > acc.ts)) {
      host.accepted.delete(abs);
    }
  }

  for (const [rawAbs, acc] of src.accepted) {
    const abs = normalizePath ? normalizePath(rawAbs) : rawAbs;
    if (host.touched.has(abs)) continue;
    const existing = host.accepted.get(abs);
    if (!existing || acc.ts > existing.ts) {
      host.accepted.set(abs, { ...acc, path: abs });
    }
  }

  for (const t of src.turns) {
    const { turnSeq: _childSeq, ...rest } = t;
    const turnRoot = t.root ?? sourceRoot;
    host.turns.push({
      ...rest,
      files: [...t.files],
      ...(t.eventFiles ? { eventFiles: [...t.eventFiles] } : {}),
      ...(turnRoot ? { root: turnRoot } : {}),
    } as TTurn);
  }
  if (src.turns.length > 0) {
    host.turns.sort((a, b) => a.ts - b.ts);
  }

  if (src.auditTurns.length > 0) {
    for (const a of src.auditTurns) {
      const auditRoot = a.root ?? sourceRoot;
      host.auditTurns.push({ ...a, files: [...a.files], ...(auditRoot ? { root: auditRoot } : {}) });
    }
    host.auditTurns.sort((a, b) => a.ts - b.ts);
  }

  if (src.suspectTurns.length > 0) {
    for (const s of src.suspectTurns) {
      const suspectRoot = s.root ?? sourceRoot;
      host.suspectTurns.push({ ...s, files: [...s.files], ...(suspectRoot ? { root: suspectRoot } : {}) });
    }
    host.suspectTurns.sort((a, b) => a.ts - b.ts);
  }

  for (const [rawAbs, lvl] of src.evidence) {
    const abs = normalizePath ? normalizePath(rawAbs) : rawAbs;
    host.evidence.set(abs, strongerEvidence(host.evidence.get(abs), lvl));
  }

  for (const [rawAbs, hash] of src.lastWriteHash) {
    const abs = normalizePath ? normalizePath(rawAbs) : rawAbs;
    const srcTs = src.touched.get(rawAbs) ?? 0;
    const hostPrevTs = prevHostTouched.get(abs);
    if (hostPrevTs === undefined || srcTs >= hostPrevTs) {
      host.lastWriteHash.set(abs, hash);
    }
  }

  if (src.settledPaths && src.settledPaths.size > 0) {
    host.settledPaths ??= new Map();
    for (const [rawAbs, summary] of src.settledPaths) {
      const abs = normalizePath ? normalizePath(rawAbs) : rawAbs;
      const existing = host.settledPaths.get(abs);
      if (!existing || summary.ts >= existing.ts) {
        host.settledPaths.set(abs, { ...summary });
      }
    }
  }

  if (src.protectedUntracked && src.protectedUntracked.size > 0) {
    host.protectedUntracked ??= new Set();
    for (const rawAbs of src.protectedUntracked) {
      const abs = normalizePath ? normalizePath(rawAbs) : rawAbs;
      host.protectedUntracked.add(abs);
      host.confirmedCreated?.delete(abs);
      host.confirmedCreatedMeta?.delete(abs);
    }
  }
  if (src.confirmedCreated && src.confirmedCreated.size > 0) {
    host.confirmedCreated ??= new Set();
    for (const rawAbs of src.confirmedCreated) {
      const abs = normalizePath ? normalizePath(rawAbs) : rawAbs;
      if (!host.protectedUntracked?.has(abs)) host.confirmedCreated.add(abs);
    }
  }
  if (src.confirmedCreatedMeta && src.confirmedCreatedMeta.size > 0) {
    host.confirmedCreatedMeta ??= new Map();
    for (const [rawAbs, meta] of src.confirmedCreatedMeta) {
      const abs = normalizePath ? normalizePath(rawAbs) : rawAbs;
      if (!host.protectedUntracked?.has(abs) && host.confirmedCreated?.has(abs)) {
        host.confirmedCreatedMeta.set(abs, meta);
      }
    }
  }

  if (src.fallbackEligible === true && host.fallbackEligible === undefined) {
    host.fallbackEligible = true;
  }
  if (src.unverifiedClosedTurn === true) {
    host.unverifiedClosedTurn = true;
  }

  src.baselineHash = null;
  delete src.baselineGitHead;
  src.touched.clear();
  src.accepted.clear();
  src.marks = [];
  src.turns = [];
  src.auditTurns = [];
  src.suspectTurns = [];
  src.evidence.clear();
  src.lastWriteHash.clear();
  src.settledPaths?.clear();
  src.protectedUntracked?.clear();
  src.confirmedCreated?.clear();
  src.confirmedCreatedMeta?.clear();
  src.lastUndoSafety = undefined;
  src.fallbackEligible = undefined;
  src.unverifiedClosedTurn = undefined;
  src.linked.clear();
  src.nextTurnSeq = 1;
  return true;
}

export interface TrackerAbsorbHost<
  TEvi extends string,
  TTurn extends AbsorbableTurnRecord,
  TAudit extends AbsorbableAuditTurn,
  TAcc extends AbsorbableAcceptedChange,
> {
  load: (id: string) => void;
  rootOf: (id: string) => string | undefined;
  canonPaths: (id: string, root: string) => void;
  canonAbs: (root: string, abs: string) => string;
  stateOf: (id: string) => AbsorbableChangeState<TEvi, TTurn, TAudit, TAcc>;
  save: (id: string) => void;
}

export function absorbInTracker<
  TEvi extends string,
  TTurn extends AbsorbableTurnRecord,
  TAudit extends AbsorbableAuditTurn,
  TAcc extends AbsorbableAcceptedChange,
>(
  hostId: string,
  srcId: string,
  root: string | undefined,
  hostOps: TrackerAbsorbHost<TEvi, TTurn, TAudit, TAcc>,
): void {
  if (!hostId || !srcId || hostId === srcId) return;
  hostOps.load(hostId);
  hostOps.load(srcId);
  const effectiveRoot = root ?? hostOps.rootOf(hostId) ?? hostOps.rootOf(srcId);
  if (effectiveRoot) {
    hostOps.canonPaths(hostId, effectiveRoot);
    hostOps.canonPaths(srcId, effectiveRoot);
  }
  const changed = absorbSessionChangeState(
    hostOps.stateOf(hostId),
    hostOps.stateOf(srcId),
    srcId,
    effectiveRoot ? (abs) => hostOps.canonAbs(effectiveRoot, abs) : undefined,
    root ?? hostOps.rootOf(srcId),
  );
  if (!changed) return;
  hostOps.save(hostId);
  hostOps.save(srcId);
}

export function linkInTracker<
  TEvi extends string,
  TTurn extends AbsorbableTurnRecord,
  TAudit extends AbsorbableAuditTurn,
  TAcc extends AbsorbableAcceptedChange,
>(
  hostId: string,
  builderId: string,
  builderRoot: string,
  ops: Pick<TrackerAbsorbHost<TEvi, TTurn, TAudit, TAcc>, 'load' | 'stateOf' | 'save'>,
): void {
  if (!hostId || !builderId || !builderRoot || hostId === builderId) return;
  ops.load(hostId);
  ops.load(builderId);
  const host = ops.stateOf(hostId);
  if (host.linked.get(builderId) === builderRoot) return;
  host.linked.set(builderId, builderRoot);
  ops.save(hostId);
}
