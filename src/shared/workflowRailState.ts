/**
 * workflowRailState — 会话级 Workflow 运行态快照（用于 TopRails Rail 行条投影）。
 *
 * 单一真源：扫描会话的 tool_call 消息，找所有 toolKind='workflow' 的消息；
 * 按优先级选举一条「当前最活跃」的作为 Rail 展示对象。
 *
 * 优先级规则：running (latest) > paused/canceled (latest) > completed (latest)
 */

import type { ToolCallStatus, WorkflowRunView } from './types';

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
}

type WorkflowRailItem = WorkflowRailState['allWorkflows'][number];

export interface WorkflowCandidateMessage {
  kind: string;
  id?: string;
  toolKind?: string;
  toolName?: string;
  status?: ToolCallStatus;
  createdAt?: number;
  durationMs?: number;
  content?: { workflow?: WorkflowRunView };
  workflow?: WorkflowRunView;
}

function extractWorkflowInfo(msg: WorkflowCandidateMessage): WorkflowRailItem | undefined {
  if (msg.kind !== 'tool_call' || !msg.id) return undefined;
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

  // 终态用卡片定格的 durationMs（真实运行时长）；在途才按创建至今计龄。
  // 旧口径恒为 Date.now()-createdAt，终态卡的耗时会随墙钟无限增长（昨天的
  // 中断卡今天显示「1236m」），且同一卡每次重算都不一样。
  const running = workflow.status === 'in_progress' || workflow.status === 'pending';
  const elapsed =
    !running && msg.durationMs != null
      ? msg.durationMs
      : msg.createdAt
        ? Date.now() - msg.createdAt
        : undefined;

  return {
    messageId: msg.id,
    name: workflow.name || 'Workflow',
    status: workflow.status,
    agentsTotal: workflow.agentsTotal || 0,
    agentsDone: workflow.agentsDone || 0,
    phaseCount: workflow.phases?.length || 0,
    createdAt: msg.createdAt,
    elapsedTimeMs: elapsed,
  };
}

function priorityScore(status: ToolCallStatus): number {
  switch (status) {
    case 'in_progress':
      return 0;
    case 'pending':
      return 1;
    case 'canceled':
      return 2;
    case 'completed':
      return 3;
    default:
      return 4;
  }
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
  
  return {
    selectedMessageId: best.messageId,
    allWorkflows: sorted,
    selectedIndex,
  };
}

