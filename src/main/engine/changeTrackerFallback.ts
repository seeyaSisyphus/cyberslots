import { basename } from 'node:path';

import type { SessionChangeEntry } from '@shared/ipc';
import type { ShadowRefusal } from '@shared/types';

export interface FallbackDiffEntry {
  status: 'added' | 'modified' | 'deleted';
  adds: number;
  dels: number;
}

export interface FallbackShadowLike {
  getRefusalReason(root: string): ShadowRefusal | null;
  hadRecentDiffFailure?(root: string): boolean;
  hasSnapshot(root: string, hash: string): Promise<boolean>;
  diffStatChecked(
    root: string,
    hash: string,
  ): Promise<{ ok: boolean; changes: Map<string, FallbackDiffEntry> }>;
}

export interface UntrackedAcceptedRecord {
  path: string;
  name: string;
  status: 'modified';
  adds: number;
  dels: number;
  ts: number;
  tracked: false;
}

/** Transient shadow-git refusals (`scan-timeout`, `snapshot-failed`) must still allow baseline verification/healing once recovered. */
export function isPermanentShadowRefusal(refusal: ShadowRefusal | null | undefined): refusal is ShadowRefusal {
  return !!refusal && refusal.reason !== 'scan-timeout' && refusal.reason !== 'snapshot-failed';
}

export interface ListDiffLoadOptions<
  TDiff extends FallbackDiffEntry,
  TDetailed extends TDiff & { oldHash: string | null; newHash: string | null },
> {
  shadow: Pick<FallbackShadowLike, 'getRefusalReason' | 'hadRecentDiffFailure' | 'hasSnapshot'>;
  root: string;
  baselineHash: string | null;
  scope: string[] | undefined;
  touchedSize: number;
  needsDetailed: boolean;
  loadDetailed: (baselineHash: string) => Promise<Map<string, TDetailed>>;
  loadPlain: (baselineHash: string) => Promise<Map<string, TDiff>>;
}

/** Load scoped list diff stats (detailed when turn stats exist, plain otherwise) and whether diff data is unavailable. */
export async function loadListDiffState<
  TDiff extends FallbackDiffEntry,
  TDetailed extends TDiff & { oldHash: string | null; newHash: string | null },
>(opts: ListDiffLoadOptions<TDiff, TDetailed>): Promise<{ stat: Map<string, TDetailed>; diffUnavailable: boolean }> {
  let stat: Map<string, TDetailed>;
  if (opts.baselineHash && opts.touchedSize > 0) {
    if (opts.scope !== undefined && opts.scope.length === 0) {
      stat = new Map<string, TDetailed>();
    } else if (opts.needsDetailed) {
      stat = await opts.loadDetailed(opts.baselineHash);
    } else {
      const plain = await opts.loadPlain(opts.baselineHash);
      stat = new Map([...plain].map(([rel, e]) => [rel, { ...e, oldHash: null, newHash: null } as TDetailed]));
    }
  } else {
    stat = new Map<string, TDetailed>();
  }
  const diffUnavailable = await resolveListDiffUnavailable(
    opts.shadow,
    opts.root,
    opts.baselineHash,
    opts.scope,
    stat.size,
    opts.touchedSize,
  );
  return { stat, diffUnavailable };
}

/** Determine whether `list()` lacks trustworthy shadow-git diff data (no baseline, refused/failing shadow git, or dangling baseline). */
export async function resolveListDiffUnavailable(
  shadow: Pick<FallbackShadowLike, 'getRefusalReason' | 'hadRecentDiffFailure' | 'hasSnapshot'>,
  root: string,
  baselineHash: string | null,
  scope: string[] | undefined,
  statSize: number,
  touchedSize: number,
): Promise<boolean> {
  if (touchedSize === 0) return false;
  if (!baselineHash) return true;
  if (scope !== undefined && scope.length === 0) return false;
  if (shadow.getRefusalReason(root) !== null) return true;
  if (shadow.hadRecentDiffFailure?.(root)) return true;
  if (statSize > 0) return false;
  return !(await shadow.hasSnapshot(root, baselineHash));
}

/** Emit a `tracked: false` change entry when shadow git cannot see or diff the file, filtering foreign/suspect entries. */
export function untrackedListFallbackEntry(
  abs: string,
  sessions: number,
  gitInvisible: boolean,
  diffUnavailable: boolean,
  foreign: boolean,
  evidence: string | undefined,
): SessionChangeEntry | null {
  if (!gitInvisible && (!diffUnavailable || foreign || evidence === 'E4')) {
    return null;
  }
  return {
    path: abs,
    name: basename(abs),
    adds: 0,
    dels: 0,
    status: 'modified',
    tracked: false,
    sessions,
  };
}

/** Load diff stats for `accept()`, returning `{ diffAvailable: false }` instead of throwing away untracked accepts when baseline or git is unavailable. */
export async function loadAcceptDiffStat(
  shadow: Pick<FallbackShadowLike, 'diffStatChecked'>,
  root: string,
  baselineHash: string | null,
): Promise<{ diffAvailable: boolean; stat: Map<string, FallbackDiffEntry> }> {
  if (!baselineHash) return { diffAvailable: false, stat: new Map() };
  const res = await shadow.diffStatChecked(root, baselineHash);
  return { diffAvailable: res.ok, stat: res.changes };
}

/** Build an accepted record when `!st` is caused by shadow-untracked visibility (git-invisible / .gitignore-excluded / protected) or unavailable diff rather than reverting back to baseline. */
export function buildUntrackedAcceptedEntry(
  abs: string,
  shadowUntracked: boolean,
  diffAvailable: boolean,
): UntrackedAcceptedRecord | null {
  if (!shadowUntracked && diffAvailable) return null;
  return {
    path: abs,
    name: basename(abs),
    status: 'modified',
    adds: 0,
    dels: 0,
    ts: Date.now(),
    tracked: false,
  };
}
