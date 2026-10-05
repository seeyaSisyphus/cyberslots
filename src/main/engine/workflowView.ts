/**
 * 动态工作流（Workflow 工具）聚合视图的**引擎无关**增删改原语。
 *
 * 背景：Claude Code 与 DSH 两个引擎各自把「一次 workflow 调用 → 大批子代理」
 * 折叠成同一份 `WorkflowRunView`（`@shared/types`），渲染层 `WorkflowCard` 只读
 * `content.workflow`，完全不知道是哪个引擎产的。但两个适配器是平级兄弟类
 * （各自 `implements EngineAdapter`，无共同基类），此前这套折叠逻辑只长在
 * `ClaudeAdapter` 的私有方法里。本模块把它抽出来，供两家共用，避免
 * `clone` / `recount` / 分组 / 状态映射三处实现逐渐漂移。
 *
 * **本模块只做纯函数变换**：不 emit、不碰 `this`、不做事件解析。事件源差异
 * （Claude 的 `task_id` 台账 vs DSH 的 `runId↔callId` 台账）留在各自适配器。
 *
 * @module workflowView
 */

import type {
  ToolCallStatus,
  WorkflowAgentState,
  WorkflowAgentView,
  WorkflowRunView,
} from '@shared/types';

/** 新建一个空运行视图（status=in_progress、零成员）。 */
export function workflowViewStart(name: string, description?: string): WorkflowRunView {
  return {
    taskId: undefined,
    name: name || 'workflow',
    description,
    status: 'in_progress',
    phases: [],
    agentsTotal: 0,
    agentsDone: 0,
  };
}

/**
 * 按 phase 标题取分组（不存在则**按首次出现顺序**追加）。`title` 为空串时归入
 * 无名分组 —— 与渲染层 `phase.title` 的展示口径一致（空标题渲染为占位）。
 */
export function workflowPhaseOf(
  view: WorkflowRunView,
  title: string,
): WorkflowRunView['phases'][number] {
  let phase = view.phases.find((p) => p.title === title);
  if (!phase) {
    phase = { title, agents: [] };
    view.phases.push(phase);
  }
  return phase;
}

/**
 * upsert 一个成员到**指定** phase 分组。命中（同 `id`）则**合并**入参字段（保底
 * 旧值），否则追加。调用方负责随后 `workflowViewRecount`。
 *
 * 只吃 phase 对象、不做分组解析 —— 因为两家的分组口径不同：Claude 的
 * `workflow_agent` 快照同时带 `phaseTitle` 与 `phaseIndex`（index 可指向既有
 * 标题的组，不能只按标题新建），DSH 只有 `phase` 标题。解析留在各自适配器，
 * 本函数只保证「同 id 合并、否则追加」这一条共享语义。
 *
 * 合并跳过 `undefined` 值：Claude 侧补丁的缺省写法是**显式 undefined**
 * （`str(...) || undefined`，补丁每个键都在场），裸 `Object.assign` 会把 undefined
 * 一并拷过去 —— 任何一帧缺字段的快照都会把已积累的 tokens / model /
 * resultPreview 抹空。DSH 侧补丁只含存在的键，本规则对它是无操作等价。
 * 注意 `state` 不在保护之列：两个调用方的补丁恒带 state（真实帧每次都携带，
 * 缺省归一为 queued 是文档化语义）。
 */
export function workflowViewUpsertAgent(
  phase: WorkflowRunView['phases'][number],
  patch: WorkflowAgentView,
): void {
  const existing = phase.agents.find((a) => a.id === patch.id);
  if (!existing) {
    phase.agents.push(patch);
    return;
  }
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) (existing as unknown as Record<string, unknown>)[key] = value;
  }
}

/**
 * 按成员 `id` 改状态（找不到即 no-op）。DSH 的 `agent-end` 只带 `seq`，适配器
 * 需先把 `seq` 映射到成员 `id`（见各自台账）再调本函数。
 */
export function workflowViewSetAgentState(
  view: WorkflowRunView,
  id: string,
  state: WorkflowAgentState,
): boolean {
  for (const phase of view.phases) {
    const agent = phase.agents.find((a) => a.id === id);
    if (agent) {
      agent.state = state;
      return true;
    }
  }
  return false;
}

/**
 * 重算 `agentsTotal` / `agentsDone`。终态口径 = `done | failed | cancelled`
 * （与渲染层卡头 `agentsDone` 的兜底算法逐字一致）。
 */
export function workflowViewRecount(view: WorkflowRunView): void {
  let total = 0;
  let done = 0;
  for (const phase of view.phases) {
    total += phase.agents.length;
    for (const agent of phase.agents) {
      if (agent.state === 'done' || agent.state === 'failed' || agent.state === 'cancelled') done++;
    }
  }
  view.agentsTotal = total;
  view.agentsDone = done;
}

/**
 * 深度复制，避免渲染层与适配器共享可变对象（适配器继续原地改自己的视图时，
 * 已 emit 的卡内容不被后续变更污染）。
 */
export function workflowViewClone(view: WorkflowRunView): WorkflowRunView {
  return {
    ...view,
    phases: view.phases.map((p) => ({
      ...p,
      agents: p.agents.map((a) => ({ ...a })),
    })),
  };
}

/**
 * 外部状态 → 成员状态。两家引擎的状态词汇不同，统一收敛到这里：
 * Claude 用 `done/progress/...`；DSH 用 `completed/failed/cancelled`。
 * 未知/缺省一律 `queued`（渲染层显示为空心点）。
 */
export function mapWorkflowAgentState(state: string | undefined): WorkflowAgentState {
  if (!state) return 'queued';
  const s = state.toLowerCase();
  if (s === 'done' || s === 'completed') return 'done';
  if (s === 'failed' || s === 'error') return 'failed';
  if (s === 'cancelled' || s === 'canceled' || s === 'stopped') return 'cancelled';
  // 在途取值：2.1.220 用 'progress'，2.1.287 内嵌 workflow_progress[] 用 'start'（真机实测）
  // —— 缺 'start' 会让运行中成员落到 'queued'，导致桌面/移动端的实时计时与 BrandSpinner 恒不显示。
  if (s === 'progress' || s === 'running' || s === 'active' || s === 'start') return 'running';
  return 'queued';
}

/** 工作流工具名判据（Claude Code 2.1.220 与 DSH 出厂名都是 `workflow`）。 */
export function isWorkflowToolName(name: string): boolean {
  return name === 'Workflow' || name === 'workflow';
}

/** 运行终态 → `ToolCallStatus`。`cancelled`（双 l）落到 CyberSlots 的 `canceled`（单 l）。 */
export function workflowRunStatusFromTerminal(
  terminal: 'completed' | 'cancelled' | 'error',
): ToolCallStatus {
  if (terminal === 'completed') return 'completed';
  if (terminal === 'cancelled') return 'canceled';
  return 'failed';
}
