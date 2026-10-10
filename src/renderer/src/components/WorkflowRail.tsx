/**
 * WorkflowRail — 输入框上方的 Workflow 状态横条 (TopRails 同款，比输入框小一点)。
 *
 * 显示当前会话中「最活跃」的 Workflow 运行态势:
 *  - 运行中：转轮 + 阶段进度 + 实时耗时
 *  - 暂停/中断：琥珀色警示 + 断点标注
 *  - 完成态：终态用量 + 总耗时
 *
 * 多 Workflow 场景：标题旁带下拉选择器，可切换到同一会话的其他 Workflow。
 */

import React, { useEffect, useState } from 'react';
import { ArrowUpRight, ChevronDown, PauseCircle } from 'lucide-react';

import { useChatStore } from '../store/chatStore';
import { useT } from '../i18n';
import { BrandSpinner } from './brand';
import { fmtElapsed } from '@shared/format';
import type { WorkflowRailState } from '@shared/workflowRailState';
import type { ToolCallStatus } from '@shared/types';
import { computeWorkflowRailState } from '@shared/workflowRailState';

export function workflowRailForSession(sessionId: string): Array<{
  messageId: string;
  name: string;
  status: ToolCallStatus;
  agentsTotal: number;
  agentsDone: number;
  phaseCount: number;
  elapsedTimeMs?: number;
}> | undefined {
  const meta = useChatStore.getState().sessions.find((s) => s.id === sessionId);
  if (!meta) return undefined;
  const messages = (meta as any).messages ?? [];
  const state = computeWorkflowRailState(messages);
  return state?.allWorkflows;
}

function getRailTone(status: string): 'running' | 'attention' | 'done' {
  switch (status) {
    case 'in_progress':
      return 'running';
    case 'pending':
    case 'canceled':
      return 'attention';
    case 'completed':
      return 'done';
    default:
      return 'running';
  }
}

function getTitleKey(status: string): 
  | 'workflowStatusRunning'
  | 'workflowStatusPending'
  | 'workflowStatusCanceled'
  | 'workflowStatusCompleted' {
  if (status === 'in_progress') return 'workflowStatusRunning';
  if (status === 'pending') return 'workflowStatusPending';
  if (status === 'canceled') return 'workflowStatusCanceled';
  return 'workflowStatusCompleted';
}

const EMPTY_STATE = null;

type ListenerSet = Set<() => void>;
const listeners: Map<string, ListenerSet> = new Map();
const stateCache = new Map<string, typeof EMPTY_STATE>();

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

export function refreshWorkflowRailStateForSession(sessionId: string, messages: unknown[]): void {}
export function getWorkflowRailState(sessionId: string): typeof EMPTY_STATE {
  return stateCache.get(sessionId) ?? EMPTY_STATE;
}
export function clearWorkflowRailState(): void {
  stateCache.clear();
  listeners.forEach((_, sid) => notifySession(sid));
}

export function useWorkflowRailState(sessionId: string): typeof EMPTY_STATE | ReturnType<typeof computeWorkflowRailState> {
  const [state, setState] = useState<typeof EMPTY_STATE | ReturnType<typeof computeWorkflowRailState>>(null);

  useEffect(() => {
    const handleUpdate = () => {
      const meta = useChatStore.getState().sessions.find((s) => s.id === sessionId);
      if (!meta) {
        setState(null);
        return;
      }
      const messages = (meta as any).messages ?? [];
      setState(computeWorkflowRailState(messages));
    };

    handleUpdate();
    const unsub = subscribeWorkflowRailState(sessionId, handleUpdate);
    return unsub;
  }, [sessionId]);

  return state;
}

export function WorkflowRail({ sessionId }: { sessionId: string }): JSX.Element | null {
  const t = useT();
  const state = useWorkflowRailState(sessionId);
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const anchorRef = React.useRef<HTMLSpanElement>(null);

  if (!state || state.allWorkflows.length === 0) {
    return null;
  }

  const currentWorkflow = state.allWorkflows[state.selectedIndex];
  if (!currentWorkflow) {
    return null;
  }

  const railTone = getRailTone(currentWorkflow.status);
  const titleKey = getTitleKey(currentWorkflow.status);

  const handleLocateClick = (messageId: string) => {
    const el = document.querySelector(`[data-message-id="${messageId}"]`) as HTMLElement | null;
    if (el) {
      el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      const stick = (window.cyberslots as any)?.stick;
      stick?.interrupt();
      el.classList.add('search-flash');
      setTimeout(() => el.classList.remove('search-flash'), 2000);
    }
  };

  return (
    <div className="group border-b border-line bg-bg-panel">
      <div className="relative flex items-center py-1.5 pr-8">
        <div className="flex min-w-0 flex-1 items-center gap-2 pl-3 text-[12px] transition">
          <span className="shrink-0">
            {railTone === 'running' && <BrandSpinner size={14} />}
            {railTone === 'attention' && <PauseCircle size={14} className="text-warning" />}
            {railTone === 'done' && <span className="text-success">✓</span>}
          </span>

          <button
            onClick={() => setDropdownOpen((o) => !o)}
            className={`flex min-w-0 flex-1 items-center gap-1.5 font-medium ${
              railTone === 'running' ? 'text-accent' : railTone === 'attention' ? 'text-warning' : 'text-success'
            }`}
            aria-label="workflow-status"
          >
            <span>{currentWorkflow.name}</span>
            {state.allWorkflows.length > 1 && (
              <>
                <span className="shrink-0 text-ink-faint">[{state.selectedIndex + 1}/{state.allWorkflows.length}]</span>
                <ChevronDown size={12} className={`shrink-0 text-ink-faint transition-transform ${dropdownOpen ? 'rotate-180' : ''}`} />
              </>
            )}
          </button>

          <span className="shrink-0 text-ink-faint tabular-nums">
            {currentWorkflow.agentsDone}/{currentWorkflow.agentsTotal}
          </span>

          <span className="hidden shrink-0 tabular-nums text-ink-faint sm:inline">
            {currentWorkflow.elapsedTimeMs ? fmtElapsed(currentWorkflow.elapsedTimeMs) : ''}
          </span>

          <button
            onClick={() => handleLocateClick(currentWorkflow.messageId)}
            className="absolute right-1 top-1/2 -translate-y-1/2 rounded p-1 text-ink-faint opacity-0 transition group-hover:opacity-100 hover:bg-bg-hover hover:text-ink focus-visible:opacity-100"
            aria-label="定位到卡片"
          >
            <ArrowUpRight size={14} />
          </button>
        </div>

        <span ref={anchorRef} className="hidden" />
      </div>

      {dropdownOpen && (
        <div className="absolute right-2 top-full z-50 mt-1 overflow-hidden rounded-lg border border-line bg-bg-panel shadow-lg">
          <ul className="max-h-60 min-w-[200px] overflow-y-auto py-1">
            {state.allWorkflows.map((w, idx) => (
              <li key={w.messageId}>
                <button
                  onClick={() => {
                    handleLocateClick(w.messageId);
                    setDropdownOpen(false);
                  }}
                  className={`flex w-full items-center justify-between px-4 py-2 text-left text-[12px] hover:bg-bg-hover ${
                    idx === state.selectedIndex ? 'font-medium text-accent' : ''
                  }`}
                >
                  <span className="min-w-0 truncate">{w.name}</span>
                  <span className="shrink-0 text-ink-faint">
                    {w.agentsDone}/{w.agentsTotal} · {w.status === 'in_progress' ? '运行中' : w.status === 'completed' ? '已完成' : '已中断'}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          <div className="fixed inset-0 z-[-1]" onClick={() => setDropdownOpen(false)} />
        </div>
      )}
    </div>
  );
}
