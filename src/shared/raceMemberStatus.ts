/**
 * raceMemberStatus — 赛马成员 chip / 成员行的状态判定（双端单一真源）。
 *
 * 背景：桌面 `RaceStatusPill.pillMemberStatus` 与手机 `mobileMemberStatus` 历史上
 * 各写一条顺序链，已经分叉：
 *  - 桌面**缺 `failed` 分支**：AI 初审降级收场（`preJudgeSettled` 但无推荐）在
 *    rail 里被算成「等待中」，而泳道（RacePitWall）显示「已停止」；
 *  - 桌面把「`meta` 缺失」与「忙」并成一条，手机却单独判 `view.status === undefined`
 *    —— 同一条事实两端两种结论。
 * 收成单源后，判定顺序只在本文件定义一次（契约 202 禁止半迁移）。
 *
 * 依赖纪律：只依赖 `@shared` 类型与纯工具，不得 import electron / SessionManager /
 * 具体引擎适配器 —— 本文件同时被渲染层与手机端打包。
 */

import type { BackgroundTaskStatus } from './backgroundTask';
import { hasActiveBackgroundWork } from './toolPresentation';
import type { SessionStatus } from './types';

/** 成员状态（`done` 是「整场终态」的另表表达，成员态不参与）。 */
export type RaceMemberStatus = 'running' | 'finished' | 'stopped' | 'waiting';

/**
 * 「忙」的会话状态：引擎在起 / 回合在飞 / 等审批作答。
 *
 * 刻意不含 `error` / `closed`：那是「本回合已收场」而非「正在跑」，成员行应显示
 * 停止（由用户决定重跑或调整角色），显示运行中会掩盖故障。
 */
export const RACE_MEMBER_BUSY_STATUSES: ReadonlySet<SessionStatus> = new Set<SessionStatus>([
  'starting',
  'running',
  'awaiting',
]);

/**
 * 成员状态判定所需的最小结构子集（桌面 `RaceGroup` + `SessionMeta`、
 * 手机 `RemoteRaceRoleView` 都能就地映射）。
 */
export interface RaceMemberStatusInput {
  /** 该角色在本阶段的产物是否已落盘（冲线）。 */
  finished: boolean;
  /** 以失败收场（AI 初审降级）→ 停止态而非冲线/等待。 */
  failed?: boolean;
  /** 该角色在本阶段是否应处于工作态（非本环节角色 = 等待）。 */
  active: boolean;
  /** 角色会话是否已创建（无会话 = 还没轮到它上场）。 */
  hasSession: boolean;
  /** 角色会话的运行状态；undefined = 会话表尚未收录，按忙处理（防闪「已停止」）。 */
  status?: SessionStatus;
  /** 角色会话虽已回 idle，但引擎仍在跑后台任务或主进程 awaitingBgDrain 等待接续。 */
  backgroundPending?: boolean;
  /** 当前阶段链正在前置准备该角色回合（尚未发 prompt）：非打断态下按 waiting 处理，避免复用上轮 idle 会话时误闪「已停止」。 */
  preparing?: boolean;
  /** 角色回合仍被编排器/结算器持有（派发中 / 静默防抖窗 / 同步收尾微任务尚未推进阶段）：非打断且未出错/关闭时按 running 处理，避免误闪「已停止」。 */
  settling?: boolean;
  /** 整场处于打断态：已停止/未水合/后台挂起成员收敛为停止态；真实在飞（starting/running/awaiting）仍按运行中处理（isRaceRoleLiveBusy）。 */
  interrupted?: boolean;
}

/**
 * 赛马角色会话是否处于「运行中」忙态（双端与主进程同口径）：
 *  - `undefined`（会话表尚未收录）→ 忙（防闪「已停止」）；
 *  - `starting / running / awaiting` → 忙；
 *  - `idle` + `backgroundPending` → 忙（前台回合虽结束，后台任务仍在跑或 awaitingBgDrain 等待接续）；
 *  - `error / closed` → 非忙（故障或关闭不得被后台挂起掩盖）。
 */
export function isRaceSessionBusy(status: SessionStatus | undefined, backgroundPending = false): boolean {
  return status === undefined || RACE_MEMBER_BUSY_STATUSES.has(status) || (backgroundPending && status === 'idle');
}

/**
 * 赛马角色会话是否处于「后台挂起等 drain / 后台任务仍在跑」态（双端与主进程投影同源）：
 *  1. `bgDrainSessions` 含该会话（主进程 `RaceManager.awaitingBgDrain` 权威挂起账本，跨重载恢复不丢）；
 *  2. 或会话实时 `background.status` / `backgroundTasks` 仍有存活或待接续任务。
 */
export function isRaceRoleBackgroundPending(
  sessionId: string | undefined,
  bgDrainSessions?: readonly string[] | null,
  bgPending?: { alive: number; pending: number } | null,
  tasks?: readonly { status: BackgroundTaskStatus }[] | null,
): boolean {
  if (!sessionId) return false;
  if (bgDrainSessions?.includes(sessionId)) return true;
  return hasActiveBackgroundWork(bgPending, tasks);
}

/**
 * 赛马角色会话是否处于「有效运行中」忙态（结合整场 `interrupted` 标记，双端同口径）：
 *  - 若会话 `status` 显式为 `starting / running / awaiting`（应用重启会在 SessionManager
 *    启动期把历史会话全部重置为 `closed`，故该三态只可能代表本进程内的真实在飞回合），
 *    即使主进程此前因异常分支写入了 `interrupted: true`，角色仍在运行，返回 `true`（UI
 *    如实显示「进行中」并保留单角色停止入口，防止界面停滞与假死矛盾）；
 *  - 否则若 `interrupted` 为真（重启恢复、`status === undefined` 未水合、`idle + bgPending`
 *    残余），一律判非忙（收敛为「已停止」）；
 *  - 其余走 `isRaceSessionBusy(status, backgroundPending)`。
 */
export function isRaceRoleLiveBusy(
  status: SessionStatus | undefined,
  backgroundPending = false,
  interrupted = false,
): boolean {
  if (status !== undefined && RACE_MEMBER_BUSY_STATUSES.has(status)) return true;
  if (interrupted) return false;
  return isRaceSessionBusy(status, backgroundPending);
}

/**
 * 成员状态（顺序即优先级，**不要调整**）：
 * `finished` → `failed` → 非本环节 `waiting` → 无会话 `waiting` →
 * 有效运行忙态（`starting/running/awaiting` 恒算运行中；`interrupted` 仅收束未水合/空闲）`running` →
 * 回合结算持有期（`settling` 且未打断/未出错/未关闭）`running` → 前置准备 `waiting` → 其余 `stopped`。
 *
 * `failed` 必须排在 `!active` 之前：初审降级后 `raceRoleActive` 已判 false，
 * 若先判 inactive 会把它显示成「等待中」（桌面上正是这个缺口）。
 */
export function raceMemberStatus(s: RaceMemberStatusInput): RaceMemberStatus {
  if (s.finished) return 'finished';
  if (s.failed) return 'stopped';
  if (!s.active) return 'waiting';
  if (!s.hasSession) return 'waiting';
  if (isRaceRoleLiveBusy(s.status, s.backgroundPending === true, s.interrupted === true)) return 'running';
  if (s.settling && !s.interrupted && s.status !== 'error' && s.status !== 'closed') return 'running';
  if (s.preparing && !s.interrupted) return 'waiting';
  return 'stopped';
}
