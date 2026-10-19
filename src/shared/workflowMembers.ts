/**
 * workflowMembers — 工作流卡**成员读数**的唯一归一（双端共用纯逻辑）。
 *
 * 为什么必须共享：卡内成员总数有两条来源 —— 投影字段 `agentsTotal` 与阶段内实际 agent
 * 求和，两者都可能缺失或滞后（旧会话没有 `agentsTotal`、丢帧、Claude 预建空阶段）。
 * 双端各自写 `agentsTotal ?? 求和` + `Math.max` 时，任一端改一处就会让空态、卡头计数与
 * 失败原因块对「这张卡到底有没有成员」给出不同结论 —— 而 `phases.length > 0` 更不能代理
 * 成员存在性：Claude 会为尚未开始的 `workflow_phase` 预建 `{ title, agents: [] }`，
 * 阶段数 > 0 完全可能对应 0 个成员。
 *
 * 为什么阶段数也在这里归一：0 成员时整批阶段行都不渲染（没有成员信息的空阶段只有
 * 「Phase 1 0/0」噪声）。卡头计数与底缘扫描线门禁必须用「实际会渲染的阶段数」，否则
 * 卡头会说「1 个阶段」而内容区一个阶段行都没有。
 *
 * 本模块只做纯计算：不碰 React、不读语言、不裁正文（契约 225）。
 */

/** 阶段只读视图（桌面 `WorkflowPhaseView` 与手机 `RemoteWorkflowPhaseView` 都满足）。 */
export interface WorkflowPhaseAgentsLike {
  /**
   * 阶段标题：本模块不消费。保留为可选字段，是为了让带标题的完整阶段字面量能直接传入
   * （否则结构化类型会对多余属性报错，调用方被迫先剥一层）。
   */
  readonly title?: string;
  readonly agents: readonly unknown[];
}

export interface WorkflowMemberTallyInput {
  /** 投影的成员总数；缺失时按阶段内求和兜底。 */
  readonly agentsTotal?: number | null;
  readonly phases?: readonly WorkflowPhaseAgentsLike[] | null;
}

export interface WorkflowMemberTally {
  /** 视图总计（缺失时 = 阶段内求和）：`workflowSummaryRender` 的进度分母与零成员兜底。 */
  readonly agentsTotal: number;
  /** 成员总数（总计与阶段和取较大者）：空态、卡头意图与失败判据的唯一依据。 */
  readonly memberCount: number;
  /** 实际会渲染的阶段数（0 成员时预建空阶段整批不渲染，记 0）。 */
  readonly phaseCount: number;
}

export function workflowMemberTally(input: WorkflowMemberTallyInput): WorkflowMemberTally {
  const phases = input.phases ?? [];
  const phaseSum = phases.reduce((n, phase) => n + phase.agents.length, 0);
  // 投影总计可能落后于阶段内已出现的成员（丢帧 / 旧会话）：取大者，绝不吞掉已有成员。
  const agentsTotal = input.agentsTotal ?? phaseSum;
  const memberCount = Math.max(agentsTotal, phaseSum);
  // 0 成员时阶段行整批不渲染：计数与扫描线门禁必须与实际渲染保持一致。
  const phaseCount = memberCount > 0 ? phases.length : 0;
  return { agentsTotal, memberCount, phaseCount };
}
