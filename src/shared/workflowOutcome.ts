/**
 * workflowOutcome — 动态工作流卡**卡头计数口径**的唯一真源（双端共用纯逻辑）。
 *
 * 为什么要有这个模块（2026-10-07 用户裁定）：
 *   卡头原先恒为 `{agentsDone}/{agentsTotal} · {N 个子代理}`，而 `agentsDone` 的判据是
 *   「已落地」（`done | failed | cancelled` 三者都算，见 `engine/workflowView.ts` 的
 *   `workflowViewRecount`）。于是**失败的成员照样进分子**，run 结束时卡头显示 `41/41`，
 *   与右侧「已完成」并排读出来就是「41 个全成功」—— 而 run 的 `completed` 只表示**编排
 *   跑完**：脚本里 `filter(Boolean)` 吞掉失败成员是合法写法（DSH 自带面板因此按状态分组
 *   求和，不显示分数）。失败信号只剩成员行里的小红图标，且藏在阶段折叠之下。
 *
 * 口径（按卡生命周期分流，两端口径必须同源）：
 *   · **运行态** → 进度：`{done}/{total}`。此处分子**就是**「已落地」数，进度语义成立
 *     （分母是已启动成员，会随扇出增长）；换成「只数成功」会让失败时进度永远到不了满分、
 *     整体取消时显示 `0/41`，比原样更糟。
 *   · **终态** → 结局分解：`成功 39 · 失败 2`（只出非零段）。终态再写分数没有信息量
 *     （分子恒等于分母，除非丢帧），而分解是唯一能承载「谁失败了」的形态。
 *   · **终态零成员** → 中性计数 `0 个子代理`（脚本校验失败等：无成员可分，胶囊不得空）。
 *
 * `pending`（未完成）是必需段而非凑数：卡终态与成员终态**是两条独立通道** —— 前台回合
 * 崩溃把卡收敛 `canceled` 时成员可以仍停在 `running`（手机端用例钉过这条生产可达组合）；
 * 旧版 Claude 的 `task_notification` 收尾不做成员 sweep（2026-10-21 已在适配器与加载期
 * 收敛补齐，见 `@shared/workflowSettle`），存量卡与任何丢帧形态仍靠这一段如实呈现。
 * 缺这一段会让分解之和小于总数而看不出原因。
 *
 * `done` 是「引擎未报告失败」口径而非强成功证据：丢帧成员会被 run-end 的收尾修复按 run
 * 终态收成 `done`（`DshAdapter` 的注释与用例都写明「帧丢失时成员几乎必然已完成，标红叉会
 * 误导」）。这与成员行已有的绿色对勾同源，不新增任何超出数据的宣称。
 *
 * 本模块只做纯计算：不 emit、不碰 React、不读语言 —— 文案由各端字典按返回的键名承载
 * （同 `bgNotice` / `taskExecBadge` 的范式）。
 */

import type { WorkflowAgentState } from './types';

/** 卡头分解的四个结局桶（顺序即展示顺序：成功 → 失败 → 已取消 → 未完成）。 */
export type WorkflowOutcome = 'done' | 'failed' | 'cancelled' | 'pending';

/** 一个非零结局桶（`count` 恒 > 0）。 */
export interface WorkflowOutcomeSegment {
  readonly outcome: WorkflowOutcome;
  readonly count: number;
}

/** 成员只读视图（桌面 `WorkflowAgentView` 与手机 `RemoteWorkflowAgentView` 都满足）。 */
export interface WorkflowSummaryAgentLike {
  readonly state: WorkflowAgentState;
}

/** 阶段只读视图（同上，两端同构）。 */
export interface WorkflowSummaryPhaseLike {
  readonly agents: readonly WorkflowSummaryAgentLike[];
}

/** 卡头计数的输入：两端把各自的视图字段归一到这儿。 */
export interface WorkflowSummaryInput {
  /** 卡（run）是否仍在跑（渲染层 `status === 'in_progress' | 'pending'`）。 */
  readonly active: boolean;
  /** 视图的 `agentsDone`（调用方已做 `?? phases.reduce(...)` 兜底后的值）。 */
  readonly agentsDone: number;
  /** 视图的 `agentsTotal`（同上）。 */
  readonly agentsTotal: number;
  readonly phases: readonly WorkflowSummaryPhaseLike[];
}

/**
 * 卡头渲染计划（各端映射到自己的字典键后拼接，不再各自判断该显示什么）。
 *
 * `members` 分支是**终态零成员**的中性兜底：没有成员可分，胶囊不能空着。
 */
export type WorkflowSummaryRender =
  | { readonly kind: 'progress'; readonly done: number; readonly total: number }
  | { readonly kind: 'outcome'; readonly segments: readonly WorkflowOutcomeSegment[] }
  | { readonly kind: 'members'; readonly total: number };

/** 结局桶 → 各端字典同名键（`{n}` 为计数）。 */
export const WORKFLOW_OUTCOME_KEYS = {
  done: 'workflowOutcomeDone',
  failed: 'workflowOutcomeFailed',
  cancelled: 'workflowOutcomeCancelled',
  pending: 'workflowOutcomePending',
} as const satisfies Record<WorkflowOutcome, string>;

/**
 * 按成员状态分桶计数。未知状态（引擎词表漂移）一律归 `pending` —— 宁可显示「未完成」
 * 也不能漏计，否则分解之和小于总数而看不出缺口来自哪。
 */
export function workflowOutcomeCounts(
  phases: readonly WorkflowSummaryPhaseLike[],
): Record<WorkflowOutcome, number> {
  const counts: Record<WorkflowOutcome, number> = { done: 0, failed: 0, cancelled: 0, pending: 0 };
  for (const phase of phases) {
    for (const agent of phase.agents) {
      switch (agent.state) {
        case 'done':
          counts.done += 1;
          break;
        case 'failed':
          counts.failed += 1;
          break;
        case 'cancelled':
          counts.cancelled += 1;
          break;
        default:
          counts.pending += 1;
          break;
      }
    }
  }
  return counts;
}

/** 非零结局段（顺序固定：成功 → 失败 → 已取消 → 未完成）。 */
export function workflowOutcomeSegments(
  counts: Record<WorkflowOutcome, number>,
): readonly WorkflowOutcomeSegment[] {
  const order: readonly WorkflowOutcome[] = ['done', 'failed', 'cancelled', 'pending'];
  const segments: WorkflowOutcomeSegment[] = [];
  for (const outcome of order) {
    if (counts[outcome] > 0) segments.push({ outcome, count: counts[outcome] });
  }
  return segments;
}

/**
 * 卡头渲染计划（唯一判据）。两端只做「计划 → 字典键 → 拼接」，不得各自重写分流逻辑
 * —— 端内再写一份 `active ? a : b` 就是口径分叉的起点（契约 206 / 202）。
 */
export function workflowSummaryRender(input: WorkflowSummaryInput): WorkflowSummaryRender {
  if (input.active) {
    return { kind: 'progress', done: input.agentsDone, total: input.agentsTotal };
  }
  const total = input.phases.reduce((n, phase) => n + phase.agents.length, 0);
  if (total === 0) return { kind: 'members', total: input.agentsTotal };
  return { kind: 'outcome', segments: workflowOutcomeSegments(workflowOutcomeCounts(input.phases)) };
}
