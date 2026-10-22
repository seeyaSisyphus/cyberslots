/**
 * raceSelect — 赛马「归属哪个会话」的过滤（双端单一真源）。
 *
 * 背景：桌面 `RaceStatusPill.racesForComposer` 与手机 `SessionPage` 的 `sessionRaces`
 * 各自手写一份 `parentSessionId === sessionId || Object.values(sessions).includes(sessionId)`
 * —— 判据虽短，漏一处就会出现「宿主对话看得见、角色会话看不见」这类双端分叉
 * （契约 250 记的正是这种同一事实两端相反的事故）。
 *
 * 依赖纪律：只依赖 `@shared` 类型与纯工具，不得 import electron / SessionManager /
 * 具体引擎适配器 —— 本文件同时被渲染层、手机端与单测打包。
 */

import type { RaceRole } from './race';

/**
 * 归属过滤所需的最小结构子集（桌面 `RaceGroup` / 手机 `RemoteRaceGroup` 均满足；
 * 手机 `sessions` 的键是 `RemoteRaceRole`，是 `RaceRole` 的子集，结构上兼容）。
 */
export interface RaceSessionOwnerLike {
  /** 发起该赛马的宿主会话；缺省 = 从赛马页直接发起、无宿主对话。 */
  parentSessionId?: string;
  /** 各角色会话 id（缺省 = 该角色尚未创建会话）。 */
  sessions: Partial<Record<RaceRole, string>>;
  updatedAt: number;
}

/**
 * 属于 `sessionId` 的赛马（**宿主会话或任一角色会话**），按 `updatedAt` 降序。
 *
 * 角色会话也算归属：从某个选手/裁判会话进入对话页时，必须能看见它所属的那场
 * 赛马（回跳宿主、回看产物），否则角色会话里赛马横条会凭空消失。
 */
export function racesForSession<T extends RaceSessionOwnerLike>(
  races: readonly T[],
  sessionId: string,
): T[] {
  return races
    .filter((r) => r.parentSessionId === sessionId || Object.values(r.sessions).includes(sessionId))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}
