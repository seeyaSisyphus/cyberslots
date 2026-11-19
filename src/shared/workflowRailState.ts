/**
 * workflowRailState — 会话级 Workflow 运行态快照（用于 TopRails Rail 行条投影）。
 *
 * 单一真源：扫描会话的 tool_call 消息，找所有 toolKind='workflow' 的消息；
 * 按优先级选举一条「当前最活跃」的作为 Rail 展示对象。
 *
 * 优先级规则：running (latest) > pending (latest) > 终态（一律取 createdAt 最新）。
 * 终态**不再按 canceled/failed/completed 分档**：旧实现把 canceled 排在 completed 之前，
 * 于是「昨天被取消的那场」永久压住今天已经跑完的重跑（用户 2026-10-19 报障：Rail 默认
 * 展示 4/5 取消，而 8/8、101/101 两场完成态排在后面）。终态语义统一为「最近结束的那场」。
 */

import type { ToolCallStatus, WorkflowRunView } from './types';
import { hasToolCallFallbackSettled } from './toolCallActivity';
import { isWorkflowStatusActive } from './workflowStatus';

export interface WorkflowRailState {
  selectedMessageId: string;
  allWorkflows: Array<{
    messageId: string;
    name: string;
    status: ToolCallStatus;
    agentsTotal: number;
    agentsDone: number;
    phaseCount: number;
    /** 创建时刻（epoch ms）：列表按它升序（时间序），与耗时显示解耦。 */
    createdAt?: number;
    /** 展示耗时：在途 = 创建至今（随消息流重算刷新）；终态 = 卡片定格的
     *  durationMs（真实运行时长，不再随墙钟无限增长）。 */
    elapsedTimeMs?: number;
  }>;
  selectedIndex: number;
  /** 手动隐藏的比对签名：**只含会改变「工作流态势」的字段**（身份 / 状态 /
   *  成员进度 / 阶段数），刻意不含 `elapsedTimeMs`（每秒变，隐藏后下一拍就会
   *  复活）。见 `workflowRailSignature`。 */
  signature: string;
}

type WorkflowRailItem = WorkflowRailState['allWorkflows'][number];

export interface WorkflowCandidateMessage {
  kind: string;
  id?: string;
  toolKind?: string;
  toolName?: string;
  status?: ToolCallStatus;
  bgFallbackSettled?: boolean;
  createdAt?: number;
  durationMs?: number;
  content?: { workflow?: WorkflowRunView };
  workflow?: WorkflowRunView;
}

function extractWorkflowInfo(msg: WorkflowCandidateMessage): WorkflowRailItem | undefined {
  if (msg.kind !== 'tool_call' || !msg.id || hasToolCallFallbackSettled(msg)) return undefined;
  if (msg.toolKind !== 'workflow' && msg.toolName?.toLowerCase() !== 'workflow') {
    return undefined;
  }

  // 双端形状兼容：桌面 UnifiedMessage 的视图在 content.workflow；
  // 移动端远程投影（settingsProjection 的 tool_call 分支）把同一视图平铺在
  // 消息顶层 msg.workflow（content 不随帧）。两处是同一 WorkflowRunView。
  const workflow = msg.content?.workflow ?? (msg as { workflow?: WorkflowRunView }).workflow;
  if (!workflow) {
    return undefined;
  }

  // 读侧兜底：消息已收口（completed / failed / canceled）而聚合视图仍停在在途 ——
  // 这是历史折叠缺口留下的旧卡（`messageFold.settleWorkflowViewOnAbort` 只对**新**的
  // 中止回合生效，存量数据不会自动重折）。视图的在途态不可信：`in_progress` 在选举里
  // 优先级最高，会让这张卡永久抢占 Rail（真实事故：会话 ea02b5a0 的 ctxmenu-review-v2
  // 停在 09:03，之后 20/20、11/11 两场完成都看不见）。后台工作流的消息状态在 run 期间
  // 恒为 in_progress（tool_result 是「已启动」回执，不会把卡收成终态），故该兜底不会
  // 误伤仍在后台跑的 run。
  const status =
    (msg.status === 'completed' || msg.status === 'failed' || msg.status === 'canceled')
    && isWorkflowStatusActive(workflow.status)
      ? msg.status
      : workflow.status;

  // 终态用卡片定格的 durationMs（真实运行时长）；在途才按创建至今计龄。
  // 旧口径恒为 Date.now()-createdAt，终态卡的耗时会随墙钟无限增长（昨天的
  // 中断卡今天显示「1236m」），且同一卡每次重算都不一样。
  // 在途判据复用共享谓词：新增状态时只在 workflowStatus.ts 改一处，避免这里漏判。
  const running = isWorkflowStatusActive(status);
  const elapsed =
    !running && msg.durationMs != null
      ? msg.durationMs
      : msg.createdAt
        ? Date.now() - msg.createdAt
        : undefined;

  return {
    messageId: msg.id,
    name: workflow.name || 'Workflow',
    status,
    agentsTotal: workflow.agentsTotal || 0,
    agentsDone: workflow.agentsDone || 0,
    phaseCount: workflow.phases?.length || 0,
    createdAt: msg.createdAt,
    elapsedTimeMs: elapsed,
  };
}

/**
 * 选举档位：**只给在途形态分档，终态一律同档**。
 *
 * 终态（completed / failed / canceled）同档 → 由下面的时间序 tie-break 取最新的一条。
 * 旧实现给 canceled 单独一档（2）、completed 一档（3）、其余 4，结果是「取消态永久
 * 置顶」：同名工作流今天重跑完成，Rail 仍钉着昨天中断的那场。
 *
 * `proposed`（计划模式下尚未执行的提案）与未知状态词留在最低档：它们没有跑过，
 * 不该盖住任何一张真卡；只有会话里全是这类条目时才轮到它们。
 */
function priorityScore(status: ToolCallStatus): number {
  if (status === 'in_progress') return 0;
  if (status === 'pending') return 1;
  if (status === 'completed' || status === 'failed' || status === 'canceled') return 2;
  return 3;
}

/** 单条工作流的态势指纹：身份 + 状态 + 成员进度 + 阶段数。
 *  **不含耗时**（每秒重算），否则手动隐藏后下一拍签名就变，行条立刻复活。 */
function workflowItemSignature(w: WorkflowRailItem): string {
  return `${w.messageId}:${w.status}:${w.agentsDone}/${w.agentsTotal}:${w.phaseCount}`;
}

/**
 * 行条隐藏签名的唯一真源（双端共用）。
 *
 * 语义 = 「记住隐藏那一刻的工作流态势；任何真进展 → 签名变化 → 自动重现」：
 *   · **最新工作流身份**（`allWorkflows` 已按 createdAt 升序）让「新跑完一场」也能
 *     叫醒行条；**刻意不用 `allWorkflows.length`** —— 手机端向上翻历史会前插更旧的
 *     窗口，长度变化但没有新进展，会把已隐藏的行条错误地重新弹出。
 *   · 选中项单独入签名（终态条目不在 active 集合里，靠它捕获选中项收口）；
 *   · 全部**在途**工作流逐条入签名（后台并行跑的另一场有成员完成时也该提醒，
 *     只看选中项会漏）。
 *
 * 刻意不含 `elapsedTimeMs`（每秒重算）与任何墙钟量：耗时每拍都在变。
 */
export function workflowRailSignature(state: Omit<WorkflowRailState, 'signature'>): string {
  const active = state.allWorkflows
    .filter((w) => isWorkflowStatusActive(w.status))
    .map(workflowItemSignature)
    .join(',');
  const selected = state.allWorkflows.find((w) => w.messageId === state.selectedMessageId);
  const newest = state.allWorkflows[state.allWorkflows.length - 1];
  return [
    newest ? workflowItemSignature(newest) : '',
    state.selectedMessageId,
    selected ? workflowItemSignature(selected) : '',
    active,
  ].join('|');
}

/**
 * 可见性判据：已隐藏签名与当前态势签名一致 → 不渲染（也不占行条栈槽位）。
 *
 * 两端都必须走这里（桌面 `useWorkflowRailState`、手机 SessionPage 的 railSlots
 * 可见性 + `WorkflowRailPill`），否则「组件 return null 但槽位仍 active」会给
 * 下一条行条画出一条上方没有内容的顶线（空壳/幽灵分隔线）。
 */
export function resolveVisibleWorkflowRail(
  state: WorkflowRailState | null,
  dismissed: string | undefined,
): WorkflowRailState | null {
  return state !== null && state.signature !== dismissed ? state : null;
}

/**
 * 隐藏动作准入：**有 `in_progress` 工作流时不可隐藏**。
 *
 * 进行中的工作流是实时态势（成员完成 / 阶段推进），行条是它在输入框上方的唯一
 * 常驻信号；允许隐藏等于让用户主动关掉「还在跑」的唯一提示。终态与 `pending`
 * （排队中）可隐藏：pending 一旦起跑，签名从 pending→in_progress 变化，行条会
 * 自动重现（无需额外规则）。
 *
 * 双端共用：桌面据此决定是否渲染 EyeOff 按钮，手机据此禁用 `SwipeRail` 手势。
 */
export function canDismissWorkflowRail(state: WorkflowRailState): boolean {
  return !state.allWorkflows.some((w) => w.status === 'in_progress');
}

export function computeWorkflowRailState(messages: readonly unknown[]): WorkflowRailState | null {
  const workflows = messages
    .filter(
      (m): m is WorkflowCandidateMessage =>
        typeof m === 'object' && m !== null && 'kind' in m && (m as WorkflowCandidateMessage).kind === 'tool_call',
    )
    .map((msg) => extractWorkflowInfo(msg))
    .filter((w): w is Exclude<typeof w, undefined> => w !== undefined);
  
  if (workflows.length === 0) {
    return null;
  }
  
  // 时间序（旧→新）：按创建时刻升序。不能再用 elapsedTimeMs 反推 —— 终态卡的
  // 展示耗时是运行时长而非创建龄，按它排序会把「跑得久」误当「创建得早」。
  const sorted = [...workflows].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  
  const best: typeof workflows[number] = sorted.reduce((best, current) => {
    const bestScore = priorityScore(best.status);
    const currScore = priorityScore(current.status);
    // 同优先级时选取时间序更新的（sorted 升序，故用 <= 选后出现的最后一个）
    return currScore <= bestScore ? current : best;
  });
  
  const selectedIndex = sorted.findIndex((w) => w.messageId === best.messageId);
  
  if (selectedIndex === -1) {
    return null;
  }
  
  const base = {
    selectedMessageId: best.messageId,
    allWorkflows: sorted,
    selectedIndex,
  };
  return {
    ...base,
    signature: workflowRailSignature(base),
  };
}

