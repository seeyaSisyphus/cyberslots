/**
 * projects — 桌面新建会话页与手机端 `project.list` 共用的最近工程目录派生逻辑（纯共享层）。
 *
 * 与 `isRemoteVisible` 保持同一可见性口径：排除已归档、sidechat、赛马与 xagent
 * 派生会话，以及仍归属有效工作区的会话，再按家族活跃时间降序去重。
 */

import type { SessionMeta, WorkspaceInfo } from './types';
import { isRemoteVisible, pathBaseName, pathKey, sessionProjectKey, type RemoteProjectEntry } from './remote';
import { computeFamilyTimestamps } from './sessionFamily';

export interface DeriveProjectsOptions {
  /** 预计算的家族活跃时间（如桌面端含 xagent 派生节点）。省略时基于传入 sessions 计算。 */
  familyTimes?: Map<string, number>;
}

/**
 * 派生按家族最近活跃时间降序排列的独立 work 工程清单。
 */
export function deriveProjects(
  sessions: readonly SessionMeta[],
  workspaces: readonly WorkspaceInfo[],
  opts?: DeriveProjectsOptions,
): RemoteProjectEntry[] {
  const wsIds = new Set(workspaces.map((w) => w.id));
  const familyTimes = opts?.familyTimes ?? computeFamilyTimestamps([...sessions]);
  const byKey = new Map<string, { cwd: string; latest: number }>();

  for (const s of sessions) {
    if (!isRemoteVisible(s)) continue;
    if (s.chatMode !== 'work') continue;
    if (s.workspaceId && wsIds.has(s.workspaceId)) continue;
    const raw = sessionProjectKey(s);
    if (!raw) continue;
    const k = pathKey(raw);
    // 剥尾分隔符后为空只可能是 POSIX 根（'/'）：回退原路径，别把项目名丢成空串。
    const normalizedCwd = raw.replace(/[\\/]+$/, '') || raw;
    const slot = byKey.get(k) ?? { cwd: normalizedCwd, latest: 0 };
    slot.latest = Math.max(slot.latest, familyTimes.get(s.id) ?? s.updatedAt);
    byKey.set(k, slot);
  }

  return [...byKey.values()]
    .sort((a, b) => b.latest - a.latest)
    .map((v) => ({ cwd: v.cwd, name: pathBaseName(v.cwd) || v.cwd }));
}
