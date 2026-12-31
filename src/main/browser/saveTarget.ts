/**
 * saveTarget —— 构造与锁内重验落盘目标安全快照（纯只读 stat，不执行任何写盘）。
 */

import { lstat } from "node:fs/promises";
import { dirname } from "node:path";

import type { SaveTargetLike } from "../infra/approvalGate";
import { realpathResolved } from "../fs/guard";
import {
  browserPathKeyAsync,
  isBrowserPathKeyWithinAsync,
  type BrowserPathOptions,
} from "./browserPath";

async function targetIdentityAsync(
  targetPath: string,
): Promise<{ exists: boolean; targetDevIno?: string }> {
  try {
    const st = await lstat(targetPath);
    return { exists: true, targetDevIno: `${st.dev}:${st.ino}:${st.ctimeMs}:${st.size}` };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { exists: false };
    }
    return { exists: true };
  }
}

async function dirDevInoAsync(dirPath: string): Promise<string | undefined> {
  try {
    const st = await lstat(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return undefined;
    return `${st.dev}:${st.ino}`;
  } catch {
    return undefined;
  }
}

async function nearestExistingAncestorAsync(targetPath: string): Promise<{
  parentDevIno?: string;
  ancestorPath?: string;
  ancestorDevIno?: string;
}> {
  const immediateParent = dirname(targetPath);
  const immediateDevIno = await dirDevInoAsync(immediateParent);
  if (immediateDevIno) {
    return {
      parentDevIno: immediateDevIno,
      ancestorPath: immediateParent,
      ancestorDevIno: immediateDevIno,
    };
  }
  let cur = dirname(immediateParent);
  while (cur) {
    const devIno = await dirDevInoAsync(cur);
    if (devIno) {
      return {
        parentDevIno: undefined,
        ancestorPath: cur,
        ancestorDevIno: devIno,
      };
    }
    const next = dirname(cur);
    if (next === cur) break;
    cur = next;
  }
  return {};
}

/** 基于已准入的规范化路径与会话隔离载荷目录构造 `SaveTargetLike` 快照（隔离优先；非隔离按最长匹配根区分 workspace/downloads）。 */
export async function buildSaveTarget(
  canonicalRealPath: string,
  isolatedRoot: string,
  downloadsRoot?: string,
  workspaceRoots?: readonly string[],
  pathOptions?: BrowserPathOptions,
): Promise<SaveTargetLike> {
  const canonicalKey = await browserPathKeyAsync(canonicalRealPath, pathOptions);
  let isolated = false;
  if (isolatedRoot && isolatedRoot.trim()) {
    try {
      const realIso = realpathResolved(isolatedRoot);
      const isoKey = await browserPathKeyAsync(realIso, pathOptions);
      isolated = await isBrowserPathKeyWithinAsync(canonicalRealPath, canonicalKey, realIso, isoKey, pathOptions);
    } catch {
      isolated = false;
    }
  }
  let rootKind: SaveTargetLike["rootKind"] = isolated ? "isolated" : "workspace";
  if (!isolated && downloadsRoot && downloadsRoot.trim()) {
    try {
      const realDownloads = realpathResolved(downloadsRoot);
      const downloadsKey = await browserPathKeyAsync(realDownloads, pathOptions);
      if (await isBrowserPathKeyWithinAsync(canonicalRealPath, canonicalKey, realDownloads, downloadsKey, pathOptions)) {
        const downloadsLen = downloadsKey.length;
        let bestWorkspaceLen = -1;
        for (const wsRoot of workspaceRoots ?? []) {
          if (!wsRoot || !wsRoot.trim()) continue;
          try {
            const realWs = realpathResolved(wsRoot);
            const wsKey = await browserPathKeyAsync(realWs, pathOptions);
            if (await isBrowserPathKeyWithinAsync(canonicalRealPath, canonicalKey, realWs, wsKey, pathOptions)) {
              bestWorkspaceLen = Math.max(bestWorkspaceLen, wsKey.length);
            }
          } catch {
            /* 工作区根不存在或无法解析时跳过 */
          }
        }
        if (downloadsLen > bestWorkspaceLen) {
          rootKind = "downloads";
        }
      }
    } catch {
      /* 下载目录尚未创建或无法解析时按 workspace 口径处理 */
    }
  }
  const [target, ancestor] = await Promise.all([
    targetIdentityAsync(canonicalRealPath),
    nearestExistingAncestorAsync(canonicalRealPath),
  ]);
  return {
    canonicalRealPath,
    isolated,
    exists: target.exists,
    rootKind,
    ...(target.targetDevIno ? { targetDevIno: target.targetDevIno } : {}),
    ...(ancestor.parentDevIno ? { parentDevIno: ancestor.parentDevIno } : {}),
    ...(ancestor.ancestorPath ? { ancestorPath: ancestor.ancestorPath } : {}),
    ...(ancestor.ancestorDevIno ? { ancestorDevIno: ancestor.ancestorDevIno } : {}),
  };
}

/** 判断锁内重验后的目标快照是否相较审批时刻发生任意安全属性漂移（含 isolated 与 rootKind）。 */
export function hasSaveTargetDrifted(
  expected: SaveTargetLike,
  live: SaveTargetLike,
): boolean {
  if (live.isolated !== expected.isolated) return true;
  if (live.rootKind !== expected.rootKind) return true;
  if (expected.exists) {
    if (!live.exists) return true;
    if (expected.targetDevIno !== undefined && expected.targetDevIno !== live.targetDevIno) {
      return true;
    }
  } else if (live.exists) {
    return true;
  }
  if (expected.parentDevIno !== undefined && expected.parentDevIno !== live.parentDevIno) {
    return true;
  }
  if (expected.ancestorDevIno !== undefined && expected.ancestorDevIno !== live.ancestorDevIno) {
    return true;
  }
  return false;
}

/** 锁内二次复核：重验目标文件存在性与身份、父目录及最近现存祖先目录身份，防止审批至执行间隙漂移或 A→B 替换。 */
export async function refreshSaveTarget(prev: SaveTargetLike): Promise<SaveTargetLike> {
  const [target, parentDevIno, ancestorDevIno] = await Promise.all([
    targetIdentityAsync(prev.canonicalRealPath),
    dirDevInoAsync(dirname(prev.canonicalRealPath)),
    prev.ancestorPath ? dirDevInoAsync(prev.ancestorPath) : Promise.resolve(undefined),
  ]);
  return {
    ...prev,
    exists: target.exists,
    targetDevIno: target.targetDevIno,
    parentDevIno,
    ...(prev.ancestorPath ? { ancestorPath: prev.ancestorPath, ancestorDevIno } : {}),
  };
}
