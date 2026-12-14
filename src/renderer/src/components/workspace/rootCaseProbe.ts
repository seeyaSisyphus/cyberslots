/**
 * rootCaseProbe — POSIX 根目录大小写不敏感探测（P2-5）。
 *
 * macOS APFS/HFS+ 或 Linux SMB/CIFS 挂载在 `process.platform !== 'win32'` 下仍可能是
 * 大小写不敏感的；按 `(sessionId, root)` 至多探测一次并写入 `confirmRootCaseInsensitive`，
 * 同时用不存在的哨兵路径过滤掉单测里无条件返回 `true` 的 `fsExists` 桩函数，避免误判。
 */
import type { FsNode } from '@shared/ipc';
import {
  beginRootCaseProbe,
  confirmRootCaseInsensitive,
  finishRootCaseProbe,
  isPathSameOrUnder,
  isSessionMemoryDeleted,
  isWindowsFlavorPath,
} from '../../store/rightPanelMemoryStore';

function posixJoin(dir: string, name: string): string {
  const cleanDir = dir.replace(/\/+$/, '');
  return cleanDir === '' ? `/${name}` : `${cleanDir}/${name}`;
}

const SENTINEL_NAME = '.cyberslots-case-probe-nonexistent-9f3a';

function flipFirstAsciiLetter(name: string): string | null {
  for (let i = 0; i < name.length; i += 1) {
    const ch = name[i]!;
    if (ch >= 'a' && ch <= 'z') {
      return `${name.slice(0, i)}${ch.toUpperCase()}${name.slice(i + 1)}`;
    }
    if (ch >= 'A' && ch <= 'Z') {
      return `${name.slice(0, i)}${ch.toLowerCase()}${name.slice(i + 1)}`;
    }
  }
  return null;
}

function splitName(targetPath: string): { dir: string; name: string } | null {
  const clean = targetPath.replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  if (idx < 0) return null;
  const name = clean.slice(idx + 1);
  const dir = idx === 0 ? '/' : clean.slice(0, idx);
  return name ? { dir, name } : null;
}

export async function probeRootCaseInsensitive(
  sessionId: string,
  root: string,
  candidatePath: string,
  siblings?: readonly FsNode[],
): Promise<void> {
  if (!sessionId || !root || !candidatePath) return;
  if (isSessionMemoryDeleted(sessionId)) return;
  if (isWindowsFlavorPath(root) || isWindowsFlavorPath(candidatePath)) return;
  if (!isPathSameOrUnder(candidatePath, root, { root, sessionId })) return;
  const fsExists = typeof window !== 'undefined' ? window.cyberslots?.fsExists : undefined;
  if (typeof fsExists !== 'function') return;

  let probeSource = candidatePath;
  if (siblings !== undefined) {
    if (siblings.length === 0) return;
    const hit = siblings.find((n) => flipFirstAsciiLetter(n.name) !== null);
    if (!hit) return;
    probeSource = hit.path;
  }

  const split = splitName(probeSource);
  if (!split) return;
  const swappedName = flipFirstAsciiLetter(split.name);
  if (!swappedName || swappedName === split.name) return;

  if (!beginRootCaseProbe(sessionId, root)) return;

  let settled = false;
  try {
    let resolvedSiblings = siblings;
    if (!resolvedSiblings) {
      // 绝不读取可能陈旧的树缓存：必须现拉一次目录清单与磁盘当前实名对齐。
      const fsTree = typeof window !== 'undefined' ? window.cyberslots?.fsTree : undefined;
      if (typeof fsTree !== 'function') return;
      resolvedSiblings = await fsTree(root, split.dir);
      if (isSessionMemoryDeleted(sessionId)) return;
    }

    // 必须拿到目录项实名清单，防止大小写敏感目录中两个大小写变体文件并存被误判。
    const lowerTarget = split.name.toLowerCase();
    const ciMatches = resolvedSiblings.filter((n) => n.name.toLowerCase() === lowerTarget);
    if (ciMatches.length === 0) return;
    if (ciMatches.length >= 2 || resolvedSiblings.some((n) => n.name === swappedName)) {
      confirmRootCaseInsensitive(sessionId, root, false);
      settled = true;
      return;
    }

    const diskName = ciMatches[0]!.name;
    const effectiveSwappedName = flipFirstAsciiLetter(diskName);
    if (!effectiveSwappedName || effectiveSwappedName === diskName) return;
    if (resolvedSiblings.some((n) => n.name === effectiveSwappedName)) {
      confirmRootCaseInsensitive(sessionId, root, false);
      settled = true;
      return;
    }

    const swappedPath = posixJoin(split.dir, effectiveSwappedName);
    const swappedExists = await fsExists(swappedPath);
    if (isSessionMemoryDeleted(sessionId)) return;
    if (!swappedExists) {
      confirmRootCaseInsensitive(sessionId, root, false);
      settled = true;
      return;
    }
    const sentinelExists = await fsExists(posixJoin(root, SENTINEL_NAME));
    if (isSessionMemoryDeleted(sessionId)) return;
    if (!sentinelExists) {
      confirmRootCaseInsensitive(sessionId, root, true);
    }
    settled = true;
  } catch {
    /* 探测瞬态异常时不标为已定论，允许后续加载重试 */
  } finally {
    finishRootCaseProbe(sessionId, root, settled);
  }
}
