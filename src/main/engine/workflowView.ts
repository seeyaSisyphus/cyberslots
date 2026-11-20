/**
 * 动态工作流（Workflow 工具）聚合视图的**引擎无关**增删改原语。
 *
 * 背景：Claude Code、DSH 与 Antigravity 各自把「一次 workflow 调用 → 大批子代理」
 * 折叠成同一份 `WorkflowRunView`（`@shared/types`），渲染层 `WorkflowCard` 只读
 * `content.workflow`，完全不知道是哪个引擎产的。各适配器是平级兄弟类
 * （各自 `implements EngineAdapter`，无共同基类），此前这套折叠逻辑只长在
 * `ClaudeAdapter` 的私有方法里。本模块把它抽出来供共用，避免
 * `clone` / `recount` / 分组 / 状态映射三处实现逐渐漂移。
 *
 * **本模块只做纯函数变换**：不 emit、不碰 `this`、不做事件解析。事件源差异
 * （Claude 的 `task_id`、DSH 的 `runId↔callId`、AGY 的 ACP↔任务日志绑定）留在各自适配器。
 *
 * @module workflowView
 */

import type {
  WorkflowAgentState,
  WorkflowAgentView,
  WorkflowRunView,
} from '@shared/types';
import { workflowMemberCounts, type WorkflowTerminalStatus } from '@shared/workflowSettle';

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
 * （与渲染层卡头 `agentsDone` 的兜底算法逐字一致）—— 口径只在
 * `@shared/workflowSettle` 的 `workflowMemberCounts` 写一份，收口路径共用。
 */
export function workflowViewRecount(view: WorkflowRunView): void {
  const { total, done } = workflowMemberCounts(view.phases);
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
    // `usage` 必须一并复制：聚合行是**整体赋新对象**合并的（copy-on-write，见
    // `workflowViewAddUsage`），克隆若共享引用，将来一旦有人改成原地写，已 emit /
    // 已落库的旧帧会被追溯改写（帧读数自己变了）。把不变式固化在克隆侧。
    ...(view.usage ? { usage: { ...view.usage } } : {}),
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

/**
 * 把一次用量观测**并入**运行视图的聚合用量行，并可选地把同一观测落到对应成员行上
 * （`memberTokens`：成员 id → 该成员自耗 tokens）。
 *
 * **`totalTokens` 是「全部成员的累计读数快照」，不是本拍增量**：DSH 的 token 数来自
 * **每个成员子会话各自的** `session/projections`（引擎按子会话折叠，workflow 帧上不带），
 * 逐成员分多次到达，每拍调用方算的都是「此刻已知的成员合计」——故聚合行必须与成员行
 * 同源，按**只增不减**合并（`Math.max`）。此前按累加处理，读数被按结算顺序重复加权
 * （N 个成员时首结算者计 N 次、末结算者只计 1 次）：2026-10-23 真实 run 的 5 个成员
 * 合计 44.09M，卡头被算成 101.55M。
 * Claude 侧一条 `task_progress.usage` 已是整场累计值，走整体覆盖语义（见
 * `ClaudeAdapter.handleWorkflowTaskProgress`），两种口径刻意分开。
 *
 * `durationMs` 是**增量**（run 墙钟只在 run-end 入账一拍），按累加合并。
 * `toolUses` 保持原值：DSH 无工具调用计数（成员的工具活动只存在于子会话内部）。
 * 渲染层按 `> 0` 判门显示，0 = 「不显示这一格」而非「测到 0 次」。
 * **全零输入不产**（该观测还没测到任何量），返回 false 表示本拍没有可并入的聚合读数
 * （现有调用点都自行预判 `total <= 0`，不看返回值；返回值留给单测与后续调用方）——
 * 但零值观测里若有**正的成员读数**，成员行仍会写入（成员读数本身是有效观测）。
 */
export function workflowViewAddUsage(
  view: WorkflowRunView,
  add: {
    /** 全部成员的**累计**读数快照（不是本拍增量）。 */
    totalTokens?: number;
    /** 本拍新增的时长（增量语义）。 */
    durationMs?: number;
    /** 同一批读取里逐成员的自耗 tokens（成员 id → tokens）。 */
    memberTokens?: ReadonlyMap<string, number>;
  },
): boolean {
  const tokens = add.totalTokens ?? 0;
  const duration = add.durationMs ?? 0;
  if (add.memberTokens) {
    for (const phase of view.phases) {
      for (const agent of phase.agents) {
        const t = add.memberTokens.get(agent.id);
        if (t !== undefined && t > 0) agent.tokens = t;
      }
    }
  }
  if (tokens <= 0 && duration <= 0) return false;
  const prev = view.usage ?? { totalTokens: 0, toolUses: 0, durationMs: 0 };
  view.usage = {
    // 快照语义：更小的观测（上游投影回退 / 本拍只读到部分成员）不得让卡头倒退
    // （只向少计容错）。
    totalTokens: Math.max(prev.totalTokens, tokens),
    toolUses: prev.toolUses,
    durationMs: prev.durationMs + duration,
  };
  return true;
}

/** 工作流工具名判据（Claude Code 2.1.220 与 DSH 出厂名都是 `workflow`）。 */
export function isWorkflowToolName(name: string): boolean {
  return name === 'Workflow' || name === 'workflow';
}

/** 运行终态 → 卡状态终态。`cancelled`（双 l）落到 CyberSlots 的 `canceled`（单 l）。 */
export function workflowRunStatusFromTerminal(
  terminal: 'completed' | 'cancelled' | 'error',
): WorkflowTerminalStatus {
  if (terminal === 'completed') return 'completed';
  if (terminal === 'cancelled') return 'canceled';
  return 'failed';
}
