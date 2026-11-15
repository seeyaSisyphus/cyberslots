/**
 * sessionPolicy — 会话生命周期策略的单一真源（纯函数）。
 *
 * 把「赛马角色 / sidechat 分支如何改变会话生命周期语义」收敛到一处：
 * SessionManager 只问策略，不再散落内联 `meta.raceId` 判断。本模块只描述
 * **生命周期语义**（是否隐藏 / 无人值守 / 可重试 / 可挂起 / 可归档 / 可迁移 /
 * 计入用量归并 / 挂接家族），不承载赛马业务本身 —— 结果卡交付、家族挂接写入、
 * 用量归并计算仍由各自模块负责，这里只给出「是否参与」的布尔位。
 *
 * 语义（不得静默改判，改动属行为变更需产品裁决）：
 *  - 赛马角色会话（raceId 有值）：侧栏/列表隐藏、无人值守自动放行权限与计划
 *    审批、用量归并不计入自身（角色会话的消耗归并到宿主）、家族挂接宿主；
 *    同时禁止回合自动重试、空闲挂起、归档与迁移到隔离 worktree —— 它们由
 *    赛马编排器驱动，生命周期必须随赛马收官自然结束。
 *  - sidechat 分支：可见（只活在右侧面板）且可重试/归档/迁移，但**不可空闲
 *    挂起**（阅后即焚的临时分支，进程不应被配置变更或空闲 sweep 杀掉）。
 *  - 其余普通会话：全部放行。
 */

export type DerivedSessionKind = 'raceRole' | 'xagent';

export interface SessionPolicyInput {
  raceId?: string;
  sidechat?: boolean;
  derivedKind?: DerivedSessionKind;
}

export interface SessionPolicy {
  /** 列表/侧栏隐藏（赛马角色或跨引擎派生会话）。 */
  hidden: boolean;
  /** 自动放行权限/计划审批。 */
  unattended: boolean;
  /** 允许回合自动重试。 */
  retryable: boolean;
  /** 允许空闲挂起适配器。 */
  suspendable: boolean;
  /** 允许归档。 */
  archivable: boolean;
  /** 允许迁移到隔离 worktree。 */
  worktreeMigratable: boolean;
  /** 用量归并不计入自身（派生会话消耗归并到宿主）。 */
  usageRollupExcluded: boolean;
  /** 家族挂接宿主。 */
  familyLinked: boolean;
}

/** 按会话标记推导生命周期策略（唯一入口）。 */
export function sessionPolicyFor(input: SessionPolicyInput): SessionPolicy {
  // `raceId` 有值 = 赛马角色会话；空串按「没有」处理（与旧内联判断同口径）。
  const raceRole = !!input.raceId || input.derivedKind === 'raceRole';
  const xagent = !raceRole && input.derivedKind === 'xagent';
  const derived = raceRole || xagent;
  return {
    hidden: derived,
    // xagent 子代理继承宿主权限档，通过 ApprovalRelay 把审批转发给宿主（非无人值守）。
    unattended: raceRole,
    retryable: !derived,
    // sidechat / 派生会话均不参与空闲挂起；其余普通会话放行。
    suspendable: !derived && !input.sidechat,
    archivable: !derived,
    worktreeMigratable: !derived,
    usageRollupExcluded: derived,
    familyLinked: derived,
  };
}
