import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';

const TOWER_ROOT = '.tower';
const TOWER_COMMS = `${TOWER_ROOT}/comms`;
const TOWER_INSTANCES = `${TOWER_ROOT}/instances`;
const LEGACY_WORKTREE_MARKER = '/.tower/worktrees/';
const INSTANCE_WORKTREE_MARKER = '/.tower/instances/';
export const TOWER_RETAIN_FILE = 'retain.json';

export function towerInstanceKey(sessionId: string): string {
  return createHash('sha256').update(sessionId).digest('hex');
}

export function towerInstancePath(repoRoot: string, sessionId: string, towerPath: string): string {
  const suffix = relative(TOWER_ROOT, towerPath);
  if (suffix === '..' || suffix.startsWith('../') || suffix.startsWith('..\\') || isAbsolute(suffix)) {
    throw new Error(`tower path escapes its root: ${towerPath}`);
  }
  return join(repoRoot, TOWER_INSTANCES, towerInstanceKey(sessionId), suffix);
}

export function resolveTowerRepoRoot(cwd: string): string {
  const normalized = cwd.replaceAll('\\', '/');
  const instanceIndex = normalized.indexOf(INSTANCE_WORKTREE_MARKER);
  if (instanceIndex !== -1) {
    const rest = normalized.slice(instanceIndex + INSTANCE_WORKTREE_MARKER.length);
    if (/^[0-9a-f]{64}\/worktrees\//.test(rest)) return cwd.slice(0, instanceIndex);
  }
  const legacyIndex = normalized.indexOf(LEGACY_WORKTREE_MARKER);
  return legacyIndex === -1 ? cwd : cwd.slice(0, legacyIndex);
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
}

export async function resolveTowerCommsDir(
  repoRoot: string,
  ownerSessionId: string | undefined,
): Promise<string | undefined> {
  if (!ownerSessionId) return undefined;
  const instanceComms = towerInstancePath(repoRoot, ownerSessionId, TOWER_COMMS);
  if (await pathExists(towerInstancePath(repoRoot, ownerSessionId, '.tower'))) return instanceComms;

  const legacyComms = join(repoRoot, TOWER_COMMS);
  const legacy = await readTowerStateOwner(join(legacyComms, 'state.json'));
  if (legacy.readable && legacy.owner === ownerSessionId) return legacyComms;
  return instanceComms;
}

export async function readTowerStateOwner(
  stateFile: string,
): Promise<{ readonly owner?: string; readonly readable: boolean; readonly missing: boolean }> {
  let raw: string;
  try {
    raw = await readFile(stateFile, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return { readable: false, missing: code === 'ENOENT' || code === 'ENOTDIR' };
  }
  try {
    const owner = (JSON.parse(raw) as { sessionId?: unknown }).sessionId;
    return {
      owner: typeof owner === 'string' && owner.length > 0 ? owner : undefined,
      readable: true,
      missing: false,
    };
  } catch {
    return { readable: false, missing: false };
  }
}

export async function towerOwnerVisibleToSession(
  commsDir: string,
  ownerSessionId: string,
  stateOwner: string | undefined,
): Promise<boolean> {
  if (stateOwner === undefined || stateOwner === ownerSessionId) return true;
  try {
    const marker = JSON.parse(await readFile(join(commsDir, TOWER_RETAIN_FILE), 'utf8')) as {
      from?: unknown;
      to?: unknown;
    };
    return marker.from === stateOwner && marker.to === ownerSessionId;
  } catch {
    return false;
  }
}

export async function hasUnownedLegacyTower(repoRoot: string): Promise<boolean> {
  const legacy = await readTowerStateOwner(join(repoRoot, TOWER_COMMS, 'state.json'));
  return legacy.readable && legacy.owner === undefined;
}
