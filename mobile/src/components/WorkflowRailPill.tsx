/**
 * WorkflowRailPill — 移动端 Workflow 状态微胶囊（输入框上方 TopRails）。
 *
 * 单行高度设计，与 RaceStatusPill/GoalStatusPill 同构：
 *  - 运行中：品牌转轮 + 名称 + 进度 + 耗时
 *  - 中断/暂停：琥珀色警示徽标 + 断点标注
 *  - 完成态：翠绿勾号 + 终态用量 + 总耗时
 *
 * 多 Workflow 场景：点击展开浮层选择器（非下拉菜单，用 Popover），列出所有工作流供切换或直达。
 */

import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Clock, PauseCircle } from 'lucide-react';

import { useT } from '../i18n';
import { BrandSpinner } from './BrandSpinner';
import { fmtElapsed } from '@shared/format';
import type { ToolCallStatus } from '@shared/types';
import type { WorkflowRailState } from '@shared/workflowRailState';
import { computeWorkflowRailState } from '@shared/workflowRailState';
import { ConfirmDialog } from './ConfirmDialog';

interface Props {
  sessionId: string;
  messages?: any[];
  onLocate: (msgId: string) => void;
}

export default function WorkflowRailPill({ sessionId, messages, onLocate }: Props): JSX.Element | null {
  const t = useT();
  const [showSelector, setShowSelector] = useState(false);
  
  // 从传入的消息数组计算 workflow 状态（与桌面 computeWorkflowRailState 同构）
  const state: WorkflowRailState | null = useMemo(() => {
    return computeWorkflowRailState(messages ?? []);
  }, [messages]);
  
  if (!state || state.allWorkflows.length === 0) {
    return null;
  }

  const current = state.allWorkflows[state.selectedIndex];
  if (!current) {
    return null;
  }

  const running = current.status === 'in_progress';
  const completed = current.status === 'completed';
  const paused = current.status === 'canceled' || current.status === 'pending';

  const handleSelectChoice = (choice: number) => {
    const idx = choice - 1;
    if (!isNaN(idx) && idx >= 0 && idx < state.allWorkflows.length) {
      onLocate(state.allWorkflows[idx].messageId);
    }
    setShowSelector(false);
  };

  return (
    <>
      <div className="my-1 flex items-center rounded-lg border border-line bg-bg-panel px-3 py-2">
        {/* 状态徽标 */}
        <span className="mr-2 shrink-0">
          {running && <BrandSpinner size={16} />}
          {paused && <PauseCircle size={16} className="text-warning" />}
          {completed && <span className="text-success text-base">✓</span>}
        </span>

        {/* 标题与进度 */}
        <button
          onClick={() => setShowSelector(true)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          <span className={`min-w-0 truncate font-medium ${
            running ? 'text-accent' : paused ? 'text-warning' : 'text-success'
          }`}>
            {current.name}
          </span>
          
          {state.allWorkflows.length > 1 && (
            <span className="shrink-0 text-xs text-ink-faint">
              [{state.selectedIndex + 1}/{state.allWorkflows.length}]
            </span>
          )}
          
          <span className="shrink-0 text-[12px] text-ink-faint tabular-nums">
            {current.agentsDone}/{current.agentsTotal}
          </span>
          
          {current.elapsedTimeMs && (
            <span className="shrink-0 flex items-center gap-1 text-[11px] text-ink-faint">
              <Clock size={10} />
              {fmtElapsed(current.elapsedTimeMs)}
            </span>
          )}
        </button>

        {/* 右侧定位按钮 */}
        <button
          onClick={() => onLocate(current.messageId)}
          className="ml-2 ml-1 grid h-7 w-7 place-items-center rounded p-1 text-ink-faint hover:bg-bg-hover"
          aria-label="定位到卡片"
        >
          <ChevronRight size={14} />
        </button>
      </div>

      <ConfirmDialog
        open={showSelector}
        title={`Workflow 选择 (${state.allWorkflows.length})`}
        message="选择要查看的 Workflow:"
        confirmLabel="查看"
        cancelLabel="取消"
        onClose={() => setShowSelector(false)}
        onConfirm={() => {
          const idx = state.selectedIndex;
          if (idx >= 0 && idx < state.allWorkflows.length) {
            onLocate(state.allWorkflows[idx].messageId);
            setShowSelector(false);
          }
        }}
      >
        <ul className="max-h-60 overflow-y-auto px-4">
          {state.allWorkflows.map((w, i) => (
            <li key={w.messageId} className="mb-1 last:mb-0">
              <button
                onClick={() => {
                  onLocate(w.messageId);
                  setShowSelector(false);
                }}
                className="w-full text-left hover:text-accent"
              >
                {i + 1}. {w.name} ({w.agentsDone}/{w.agentsTotal})
              </button>
            </li>
          ))}
        </ul>
      </ConfirmDialog>
    </>
  );
}
