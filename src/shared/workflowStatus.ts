/**
 * workflowStatus — 动态工作流状态词的**展示语义唯一真源**（双端共用纯逻辑）。
 *
 * 为什么必须共享：同一个 status 词在四类渲染面（卡片 / Rail 行条 / 大窗或抽屉顶栏 /
 * 全部工作流清单）上被解释成 tone、状态词、空态句与在途判据。端内各写一份状态三元的
 * 现成事故：
 *   · `WorkflowRail` 的 `getRailTone` 没有 `failed` 分支，失败工作流落进 default → 转圈
 *     + 金色计数，读起来像还在跑；
 *   · 移动抽屉把 `failed` 归进「非运行非取消」桶，直接显示绿色「已完成」，语义完全反了。
 * 判据一旦回抄，改一处必漏一处（契约 202/206），所以这里只导出访问器，不导出任何原始表。
 *
 * 口径（写死，端内不得再分流）：
 *  · `proposed`（计划模式提案，尚未进执行队列）与 `pending` 同为「未开始执行」，tone 取
 *    中性、状态词复用「排队中」：不为它新增 i18n 键，避免同一语义出现两种措辞。
 *  · `canceled` 保持 attention（琥珀）：既有「中断 = 琥珀」是已上线的视觉口径，本轮只把
 *    `failed` 从琥珀/绿/转圈里摘出来，不顺手改取消态。
 *  · 访问器参数取 `string` 而非 `ToolCallStatus`：生产调用点拿到的是 wire/视图原值，
 *    引擎词表漂移时必须在运行期兜底（否则 `t(undefined)` 会静默渲染空徽标）；编译期穷举
 *    由内部四张表的 `satisfies Record<ToolCallStatus, …>` 保证，两者不冲突。
 *  · 未知状态词一律保守落到「中性 / 排队中 / 等待子代理 / 非在途」：宁可显示「未开始
 *    执行」，也不误报运行、成功或失败。
 *
 * 本模块只返回键名与枚举，不承载颜色、类名与文案正文（同 workflowOutcome 的范式）。
 */

import type { ToolCallStatus } from './types';

/** 状态词 → 展示基调。端内只允许把它映射成自己的一份 className 表。 */
export type WorkflowStatusTone = 'running' | 'attention' | 'done' | 'failed' | 'neutral';

type WorkflowStatusLabelKey =
  | 'workflowAgentRunning'
  | 'workflowAgentQueued'
  | 'workflowDone'
  | 'workflowFailed'
  | 'workflowCanceled';

type WorkflowEmptyStateKey = 'workflowNoAgents' | 'workflowNoAgentsFailed' | 'workflowNoAgentsEnded';

/** 在途判据（Rail 计龄、卡片星轨与「运行中」文案都看它）。 */
const ACTIVE_BY_STATUS = {
  in_progress: true,
  pending: true,
  proposed: false,
  completed: false,
  failed: false,
  canceled: false,
} as const satisfies Record<ToolCallStatus, boolean>;

const TONE_BY_STATUS = {
  in_progress: 'running',
  pending: 'attention',
  proposed: 'neutral',
  completed: 'done',
  failed: 'failed',
  canceled: 'attention',
} as const satisfies Record<ToolCallStatus, WorkflowStatusTone>;

const LABEL_BY_STATUS = {
  in_progress: 'workflowAgentRunning',
  pending: 'workflowAgentQueued',
  proposed: 'workflowAgentQueued',
  completed: 'workflowDone',
  failed: 'workflowFailed',
  canceled: 'workflowCanceled',
} as const satisfies Record<ToolCallStatus, WorkflowStatusLabelKey>;

/** 空态句按生命周期分流：运行态「等待子代理」，失败要指路，其余终态用中性句。 */
const EMPTY_BY_STATUS = {
  in_progress: 'workflowNoAgents',
  pending: 'workflowNoAgents',
  proposed: 'workflowNoAgents',
  completed: 'workflowNoAgentsEnded',
  failed: 'workflowNoAgentsFailed',
  canceled: 'workflowNoAgentsEnded',
} as const satisfies Record<ToolCallStatus, WorkflowEmptyStateKey>;

// 运行期兜底只认「未知状态词」：wire 漂移时不得把 undefined 交给 t()（否则静默空白）。
const ACTIVE_LOOKUP: Readonly<Record<string, boolean>> = ACTIVE_BY_STATUS;
const TONE_LOOKUP: Readonly<Record<string, WorkflowStatusTone>> = TONE_BY_STATUS;
const LABEL_LOOKUP: Readonly<Record<string, WorkflowStatusLabelKey>> = LABEL_BY_STATUS;
const EMPTY_LOOKUP: Readonly<Record<string, WorkflowEmptyStateKey>> = EMPTY_BY_STATUS;

/**
 * 只认自有键的查表：对象字面量会被 `toString` / `constructor` / `__proto__` 这类原型链
 * 键命中，`??` 兜不住（返回的是函数/原型对象，而不是 undefined）。未知词必须落到兜底值。
 */
function readStatusTable<T>(
  table: Readonly<Record<string, T>>,
  status: string,
  fallback: T,
): T {
  return Object.hasOwn(table, status) ? (table[status] ?? fallback) : fallback;
}

export function isWorkflowStatusActive(status: string): boolean {
  return readStatusTable(ACTIVE_LOOKUP, status, false);
}

export function workflowStatusTone(status: string): WorkflowStatusTone {
  return readStatusTable(TONE_LOOKUP, status, 'neutral');
}

export function workflowStatusLabelKey(status: string): WorkflowStatusLabelKey {
  return readStatusTable(LABEL_LOOKUP, status, 'workflowAgentQueued');
}

export function workflowEmptyStateKey(status: string): WorkflowEmptyStateKey {
  return readStatusTable(EMPTY_LOOKUP, status, 'workflowNoAgents');
}
