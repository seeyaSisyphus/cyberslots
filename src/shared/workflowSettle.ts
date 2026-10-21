/**
 * workflowSettle — 工作流 run 收口时**成员结局落定**的唯一真源（双端共用纯逻辑）。
 *
 * 为什么必须共享：run 的终态有四个生产者 —— Claude 的 `task_notification` / 拒绝回执 /
 * 进程退出与 `/clear`（`cancelOpenWorkflowCards`）、DSH 的 `tool-workflow/run-end`、以及
 * 本应用的中止折叠与加载期收敛 —— 而卡面成员行只读
 * `content.workflow.phases[].agents[].state`（两端同构）。任何一处只改 run 状态、
 * 不落定仍在途成员，就会留下「卡头已取消、成员行永久转圈」的卡（用户 2026-10-21
 * 实拍：claude 工作流已取消，`audit:core-failure` 成员仍 running，双端都在转）。
 *
 * 口径（写死，调用点不得再各写一份三元）：
 *  · `completed` → 在途成员落 `done`；`failed` → `failed`；`canceled` → `cancelled`。
 *    与 DSH `run-end` 的「帧丢失时按 run 终态三态收口」同源：不一律猜 failed，
 *    completed 的 run 里成员几乎必然已完成，标红叉会误导。
 *  · 只落定**在途**（`running` / `queued`）成员；已有结局（done/failed/cancelled）
 *    原样保留 —— 引擎明确给出的失败/取消不会被 run 终态抹平。
 *  · `agentsTotal` 取「投影总计」与「阶段求和」的较大者（丢帧时不得吞掉已出现的
 *    成员），`agentsDone` 按 `done|failed|cancelled` 重算（与 `workflowViewRecount`
 *    及卡头兜底算法逐字一致）。
 *
 * 本模块只做纯计算：不碰 React、不读语言、不裁正文（契约 225）。
 */

import type { ToolCallStatus, UnifiedMessage, WorkflowAgentState, WorkflowPhaseView, WorkflowRunView } from './types';

/** 可收口的终态。`in_progress` / `pending` / `proposed` 不是结局，禁止传进来。 */
export type WorkflowTerminalStatus = Extract<ToolCallStatus, 'completed' | 'failed' | 'canceled'>;

/** 成员仍在途的判据：只有这两个值会在卡上转圈（`workflowStatus` 的在途判据是 run 的，别混用）。 */
export function isWorkflowAgentActive(state: WorkflowAgentState): boolean {
  return state === 'running' || state === 'queued';
}

/** 工具卡终态判据（`completed | failed | canceled`）。折叠与收口共用这一份，别各写一条三元。 */
export function isTerminalToolStatus(
  status: ToolCallStatus | undefined,
): status is WorkflowTerminalStatus {
  return status === 'completed' || status === 'failed' || status === 'canceled';
}

/**
 * 阶段只读归一：`phases` 理论上恒为数组（类型要求），但加载期面对的是**磁盘上的
 * 历史数据** —— 缺键/畸形时不能抛错，否则 `MessageStore` 的加载期收敛整格被 catch
 * 跳过（一条坏卡拖累全部历史）。畸形按空处理，收口退化为只改 run 状态。
 */
function safePhases(view: WorkflowRunView): readonly WorkflowPhaseView[] {
  return Array.isArray(view.phases) ? view.phases : [];
}

/** 该视图里是否还有在途成员（加载期收敛的脏判据之一）。 */
export function workflowViewHasActiveMembers(view: WorkflowRunView): boolean {
  return safePhases(view).some((phase) => phase.agents.some((agent) => isWorkflowAgentActive(agent.state)));
}

/** run 终态 → 在途成员的落地态（三值编译期穷举，新增终态词会在这里报错）。 */
const SETTLED_STATE = {
  completed: 'done',
  failed: 'failed',
  canceled: 'cancelled',
} as const satisfies Record<WorkflowTerminalStatus, WorkflowAgentState>;


/**
 * 成员读数归一：`total` = 阶段求和；`done` = 已落地（`done|failed|cancelled`）。
 * 主进程 `workflowViewRecount`、`settleWorkflowView` 与卡头兜底算法共用这一份口径
 * —— 刻意**不用** `!isWorkflowAgentActive` 反推：wire 漂移出的未知状态词不是结局。
 */
export function workflowMemberCounts(
  phases: readonly WorkflowPhaseView[],
): { total: number; done: number } {
  let total = 0;
  let done = 0;
  for (const phase of phases) {
    total += phase.agents.length;
    for (const agent of phase.agents) {
      if (agent.state === 'done' || agent.state === 'failed' || agent.state === 'cancelled') done += 1;
    }
  }
  return { total, done };
}

/**
 * 把 run 收口到终态：run 状态 + 仍在途成员 + 计数一并落定，返回**新对象**（不改入参）。
 * 生产者（Claude 通知/拒绝/进程退出、DSH run-end）原地写入自己的台账视图，折叠与
 * 加载期收敛则直接用返回值 —— 两侧共享同一份结局映射。
 */
export function settleWorkflowView(view: WorkflowRunView, status: WorkflowTerminalStatus): WorkflowRunView {
  const settledState = SETTLED_STATE[status];
  const phases = safePhases(view).map((phase) => ({
    ...phase,
    agents: phase.agents.map((agent) =>
      isWorkflowAgentActive(agent.state) ? { ...agent, state: settledState } : agent,
    ),
  }));
  const { total, done } = workflowMemberCounts(phases);
  return {
    ...view,
    status,
    phases,
    // 投影总计可能大于阶段和（旧会话 / 外部投影）：取大者，绝不吞掉已有成员。
    // 现役两个生产者每次 upsert 都 recount，故实际恒等于阶段和；终态卡头分解只按
    // phases 求和，本项只影响进度/Rail 分母。
    agentsTotal: Math.max(view.agentsTotal ?? 0, total),
    agentsDone: done,
  };
}

/**
 * 「这张卡该收口到哪个终态」的读侧判据：返回 `null` = 无需收口。
 *
 *  · 视图自己已有终态 → 以视图为准（引擎 run-end / 通知给出的结局更具体）；
 *  · 视图仍在途而消息已终态 → 以消息状态为准（与 `workflowRailState` 的读侧兜底
 *    同口径：后台工作流在 run 期间消息状态恒为在途，故该兜底不会误伤仍在跑的 run）；
 *  · 两者都在途 → 不收口（真在跑）。
 *
 * 只要还有在途成员就必须返回目标态 —— 旧实现只看 run 状态，视图已终态但成员卡在
 * running 的历史数据（claude `task_notification` 的折叠缺口）因此永远得不到收敛。
 *
 * **跨终态（消息与视图都终态但不同）刻意只落定成员、不改写任一方状态**：消息状态是
 * 卡头/Rail 的展示真源、视图状态是引擎 run 结局，两者由适配器在每次 emit 时写成同值；
 * 只有历史分叉才会不同（本机 121 张真实卡实测 0 张），此时改写任一方都是猜测。真实
 * 出现需要时再做产品裁决（同步 `m.status` 或钉住视图终态）。
 */
export function workflowSettleTarget(
  messageStatus: ToolCallStatus | undefined,
  view: WorkflowRunView,
): WorkflowTerminalStatus | null {
  const target = isTerminalToolStatus(view.status) ? view.status : messageStatus;
  if (!isTerminalToolStatus(target)) return null;
  if (view.status === target && !workflowViewHasActiveMembers(view)) return null;
  return target;
}

/** 工作流工具卡消息（主进程消息库的形状：`content.workflow`）。 */
type WorkflowToolCallMessage = Extract<UnifiedMessage, { kind: 'tool_call' }>;

/**
 * 消息级收口：该卡需要收口时返回**新消息**，否则返回 `undefined`（调用方据此标脏）。
 *
 * 专供**权威库**的加载期收敛（`reconcilePersistedMessages`）与任何"从落盘数据
 * 重建视图"的路径：视图层仍禁止自行改判（契约 210）。判据与结局映射全部复用
 * 上面的共享件，调用点不再各写一份 `status`/成员三元。
 */
export function healWorkflowCardMessage(
  m: WorkflowToolCallMessage,
): WorkflowToolCallMessage | undefined {
  const wf = m.content?.workflow;
  if (!wf) return undefined;
  const target = workflowSettleTarget(m.status, wf);
  if (!target) return undefined;
  return { ...m, content: { ...m.content, workflow: settleWorkflowView(wf, target) } };
}
