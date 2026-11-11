import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rename, rm, symlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { SessionMeta } from '@shared/types';
import { capabilityOf } from '@shared/engineCapabilities';

import { log } from '../log/logger';
import { isKapApiError } from '../engine/kimi/kapCommon';
import { writeJsonAtomic } from '../util/atomicFile';
import { resolveTowerRepoRoot, TOWER_RETAIN_FILE, towerInstancePath } from './towerPath';

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw err;
  }
}

async function linkDirectory(target: string, link: string): Promise<void> {
  await mkdir(dirname(link), { recursive: true });
  await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
}

async function emptyInstanceDirectory(root: string): Promise<boolean> {
  try {
    const entries = await readdir(root, { withFileTypes: true });
    for (const entry of entries) {
      if ((entry.name !== 'comms' && entry.name !== 'worktrees') || !entry.isDirectory()) return false;
      if ((await readdir(join(root, entry.name))).length > 0) return false;
    }
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw err;
  }
}

type RetainTransition =
  | { readonly kind: 'current' | 'unowned' | 'rejected' }
  | { readonly kind: 'write'; readonly from: string };

async function readRetainTransition(
  commsDir: string,
  previousId: string,
  nextId: string,
  allowMissingOwner: boolean,
): Promise<RetainTransition> {
  let state: Record<string, unknown>;
  try {
    state = JSON.parse(await readFile(join(commsDir, 'state.json'), 'utf8')) as Record<string, unknown>;
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      return { kind: allowMissingOwner ? 'unowned' : 'rejected' };
    }
    throw err;
  }
  const owner = state['sessionId'];
  if (owner === nextId) return { kind: 'current' };
  if (allowMissingOwner && (owner === undefined || owner === '')) return { kind: 'unowned' };
  if (owner === previousId) return { kind: 'write', from: previousId };
  try {
    const existing = JSON.parse(await readFile(join(commsDir, TOWER_RETAIN_FILE), 'utf8')) as {
      from?: unknown;
      to?: unknown;
    };
    if (existing.to === previousId && existing.from === owner && typeof existing.from === 'string') {
      return { kind: 'write', from: existing.from };
    }
  } catch {
  }
  return { kind: 'rejected' };
}

async function retainMarker(
  commsDir: string,
  previousId: string,
  nextId: string,
  allowMissingOwner: boolean,
): Promise<RetainTransition> {
  const transition = await readRetainTransition(commsDir, previousId, nextId, allowMissingOwner);
  if (transition.kind === 'write') {
    await writeJsonAtomic(join(commsDir, TOWER_RETAIN_FILE), { from: transition.from, to: nextId });
  }
  return transition;
}

async function retainInstance(cwd: string, previousId: string, nextId: string): Promise<'linked' | 'none'> {
  const repoRoot = resolveTowerRepoRoot(cwd);
  const previousRoot = towerInstancePath(repoRoot, previousId, '.tower');
  const nextRoot = towerInstancePath(repoRoot, nextId, '.tower');
  const previousExists = (await exists(previousRoot)) && !(await emptyInstanceDirectory(previousRoot));

  if (await exists(nextRoot)) {
    if (await emptyInstanceDirectory(nextRoot)) {
      await rm(nextRoot, { recursive: true, force: true });
    } else {
      const transition = await retainMarker(join(nextRoot, 'comms'), previousId, nextId, true);
      const worktrees = join(nextRoot, 'worktrees');
      if (transition.kind === 'write' && !(await exists(worktrees))) {
        const source = previousExists ? join(previousRoot, 'worktrees') : join(repoRoot, '.tower', 'worktrees');
        if (await exists(source)) await linkDirectory(source, worktrees);
      }
      return 'none';
    }
  }

  if (previousExists) {
    const legacyWorktrees = join(repoRoot, '.tower', 'worktrees');
    const legacyTransition = await readRetainTransition(join(repoRoot, '.tower', 'comms'), previousId, nextId, false);
    if (
      !(await exists(join(previousRoot, 'worktrees'))) &&
      legacyTransition.kind === 'write' &&
      (await exists(legacyWorktrees))
    ) {
      const temporaryRoot = `${nextRoot}.retain-${process.pid}-${randomUUID()}`;
      await mkdir(temporaryRoot, { recursive: true });
      try {
        await linkDirectory(join(previousRoot, 'comms'), join(temporaryRoot, 'comms'));
        await linkDirectory(legacyWorktrees, join(temporaryRoot, 'worktrees'));
        await rename(temporaryRoot, nextRoot);
      } catch (err) {
        await rm(temporaryRoot, { recursive: true, force: true }).catch(() => undefined);
        throw err;
      }
    } else {
      await linkDirectory(previousRoot, nextRoot);
    }
    const transition = await retainMarker(join(nextRoot, 'comms'), previousId, nextId, true);
    if (transition.kind === 'rejected') await rm(nextRoot, { recursive: true, force: true });
    return 'linked';
  }

  const legacyRoot = join(repoRoot, '.tower');
  const eligible = await readRetainTransition(join(legacyRoot, 'comms'), previousId, nextId, false);
  if (eligible.kind !== 'write') return 'none';
  const temporaryRoot = `${nextRoot}.retain-${process.pid}-${randomUUID()}`;
  await mkdir(temporaryRoot, { recursive: true });
  try {
    if (await exists(join(legacyRoot, 'comms'))) {
      await linkDirectory(join(legacyRoot, 'comms'), join(temporaryRoot, 'comms'));
    }
    if (await exists(join(legacyRoot, 'worktrees'))) {
      await linkDirectory(join(legacyRoot, 'worktrees'), join(temporaryRoot, 'worktrees'));
    }
    await rename(temporaryRoot, nextRoot);
  } catch (err) {
    await rm(temporaryRoot, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
  await retainMarker(join(nextRoot, 'comms'), previousId, nextId, false);
  return 'linked';
}

export async function retainTowerInstanceForEngineSession(
  cwd: string,
  previousEngineSessionId: string | undefined,
  nextEngineSessionId: string,
  allowRetain = true,
): Promise<string> {
  if (!allowRetain || !previousEngineSessionId || previousEngineSessionId === nextEngineSessionId) {
    return nextEngineSessionId;
  }
  for (let attempt = 0; ; attempt += 1) {
    try {
      const result = await retainInstance(cwd, previousEngineSessionId, nextEngineSessionId);
      if (result === 'linked') {
        log.info('tower', 'retained conversation tower across engine session replacement', {
          previousEngineSessionId,
          nextEngineSessionId,
        });
      }
      return nextEngineSessionId;
    } catch (err) {
      if (attempt === 1) {
        log.warn(
          'tower',
          'failed to retain conversation tower across engine session replacement',
          { previousEngineSessionId, nextEngineSessionId },
          err instanceof Error ? err : undefined,
        );
        throw err;
      }
    }
  }
}


export function retainTowerSessionHint(meta: SessionMeta): void {
  // 按能力面判「该引擎是否存在会话级塔位」，不写引擎字面量（契约 311/450）：
  // 声明非 unsupported 的引擎才可能有塔回声，才值得记 undo 前的引擎会话 id。
  if (capabilityOf(meta.engine, 'tower')?.state !== 'unsupported' && meta.engineSessionId) {
    meta.towerRetainFromEngineSessionId = meta.engineSessionId;
  }
}

export function metaNeedsBroadcastStrip(meta: SessionMeta): boolean {
  return (
    meta.contextSeed !== undefined ||
    meta.nativeHandoverPending !== undefined ||
    meta.nativeRehomePending !== undefined ||
    meta.towerRetainFromEngineSessionId !== undefined ||
    meta.forkPendingFromId !== undefined ||
    meta.forkPendingLastTurnId !== undefined
  );
}

export function stripMetaForBroadcast(meta: SessionMeta): SessionMeta {
  const {
    contextSeed: _contextSeed,
    nativeHandoverPending: _nativeHandoverPending,
    nativeRehomePending: _nativeRehomePending,
    towerRetainFromEngineSessionId: _towerRetainFromEngineSessionId,
    forkPendingFromId: _forkPendingFromId,
    forkPendingLastTurnId: _forkPendingLastTurnId,
    ...copy
  } = meta;
  return copy;
}


export function assertKimiResumeAllowed(disposed: boolean, err: unknown): void {
  if (disposed || !isKapApiError(err) || err.code !== 40401) throw err;
}
