/**
 * workflowRailState — 会话级 Workflow 运行态快照（用于 TopRails Rail 行条投影）。
 *
 * 单一真源：扫描会话的 tool_call 消息，找所有 toolKind='workflow' 的消息；
 * 按优先级选举一条「当前最活跃」的作为 Rail 展示对象。
 *
 * 优先级规则：running > paused/canceled (latest) > completed (latest)
 */

import type { ToolCallStatus, UnifiedMessage } from './types';

export interface WorkflowRailState {
  selectedMessageId: string;
  allWorkflows: Array<{
    messageId: string;
    name: string;
    status: ToolCallStatus;
    agentsTotal: number;
    agentsDone: number;
    phaseCount: number;
    elapsedTimeMs?: number;
  }>;
  selectedIndex: number;
}

const EMPTY_STATE: null = null;

function extractWorkflowInfo(msg: Extract<UnifiedMessage, { kind: 'tool_call' }>): 
  { messageId: string; name: string; status: ToolCallStatus; agentsTotal: number; agentsDone: number; 
    phaseCount: number; elapsedTimeMs?: number } | undefined {
  if (msg.toolKind !== 'workflow' && msg.toolName?.toLowerCase() !== 'workflow') {
    return undefined;
  }
  
  const workflow = msg.content?.workflow;
  if (!workflow) {
    return undefined;
  }
  
  const durationMs = msg.createdAt ? Date.now() - msg.createdAt : undefined;
  
  return {
    messageId: msg.id,
    name: workflow.name || 'Workflow',
    status: workflow.status,
    agentsTotal: workflow.agentsTotal || 0,
    agentsDone: workflow.agentsDone || 0,
    phaseCount: workflow.phases?.length || 0,
    elapsedTimeMs: durationMs,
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

export function computeWorkflowRailState(messages: UnifiedMessage[]): WorkflowRailState | null {
  const workflows = messages
    .filter(
      (m): m is Extract<UnifiedMessage, { kind: 'tool_call' }> =>
        m?.kind === 'tool_call' && (m.toolKind === 'workflow' || m.toolName?.toLowerCase() === 'workflow')
    )
    .map((msg) => extractWorkflowInfo(msg))
    .filter((w): w is Exclude<typeof w, undefined> => w !== undefined);
  
  if (workflows.length === 0) {
    return null;
  }
  
  const sorted = [...workflows].sort((a, b) => ((b.elapsedTimeMs ?? 0) as number) - ((a.elapsedTimeMs ?? 0) as number));
  
  const best: typeof workflows[number] = sorted.reduce((best, current) => {
    const bestScore = priorityScore(best.status);
    const currScore = priorityScore(current.status);
    return currScore < bestScore ? current : best;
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

type ListenerSet = Set<() => void>;
const listeners: Map<string, ListenerSet> = new Map();

const stateCache = new Map<string, WorkflowRailState | null>();
let globalVersion = 0;

export function subscribeWorkflowRailState(sessionId: string, listener: () => void): () => void {
  let sessionListeners = listeners.get(sessionId);
  if (!sessionListeners) {
    sessionListeners = new Set();
    listeners.set(sessionId, sessionListeners);
  }
  sessionListeners.add(listener);
  
  return () => sessionListeners.delete(listener);
}

function notifySession(sessionId: string): void {
  for (const listener of listeners.get(sessionId) ?? []) {
    listener();
  }
}

export function refreshWorkflowRailStateForSession(sessionId: string, messages: unknown[]): void {
  globalVersion++;
  notifySession(sessionId);
}

export function getWorkflowRailState(sessionId: string): WorkflowRailState | null {
  return stateCache.get(sessionId) ?? EMPTY_STATE;
}

export function clearWorkflowRailState(): void {
  stateCache.clear();
  listeners.forEach((_, sessionId) => notifySession(sessionId));
}

