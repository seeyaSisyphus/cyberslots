/**
 * WorkflowRail — 输入框上方的 Workflow 状态横条 (TopRails 同款，比输入框小一点)。
 *
 * 显示当前会话中「最活跃」的 Workflow 运行态势:
 *  - 运行中：转轮 + 阶段进度 + 实时耗时
 *  - 暂停/中断：琥珀色警示 + 断点标注
 *  - 完成态：终态用量 + 总耗时
 *
 * 方案 A 极简高信噪比排版：左侧名字 + 轻量角标，中间弹性留白，右侧核心完成度 + 状态微标 + 纯净视觉。
 * 交互心智：只看不跳、零视口破坏。点击整行直接呼起桌面端沉浸式工作流全景大窗（Workflow Modal），
 * 内部完整挂载 WorkflowCard（支持全阶段折叠、子代理成员列表、点击 ⤢ 下钻查看执行过程大窗）。
 * 大窗顶栏支持「‹ 1/7 ▾ ›」：不仅能前后翻阅，点击中间即可一键展开全部工作流概览清单并快速直达！
 *
 * 隐藏（契约 441 同款右侧槽位）：右侧 EyeOff 悬停浮现，记住当前态势签名，任一工作流有
 * 真进展（成员完成 / 状态跃迁 / 新跑完一场）即自动重现。**有 in_progress 工作流时不提供
 * 隐藏**——进行中的工作流是唯一实时态势信号，不可被关掉（`canDismissWorkflowRail`）。
 */

import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, Infinity, X } from 'lucide-react';

import { useChatStore } from '../store/chatStore';
import { AgentOrbitRing } from './AgentOrbitRing';
import { BrandSpinner } from './brand';
import OverlaySurface from './OverlaySurface';
import { useT } from '../i18n';
import { fmtElapsed } from '@shared/format';
import type { WorkflowRailState } from '@shared/workflowRailState';
import type { UnifiedMessage } from '@shared/types';
import { canDismissWorkflowRail, computeWorkflowRailState, resolveVisibleWorkflowRail } from '@shared/workflowRailState';
import {
  workflowStatusLabelKey,
  workflowStatusTone,
  type WorkflowStatusTone,
} from '@shared/workflowStatus';
import { WorkflowCard } from './MessageItem';
import { RailHeaderRow } from './railRow';

/** zustand selector 稳定引用（避免 `?? []` 每次新建导致多余重渲染）。 */
const NO_MESSAGES: UnifiedMessage[] = [];
const workflowMsgStableCache = new Map<string, UnifiedMessage[]>();

/** 纯 text.delta/thinking.delta 不影响 workflow 状态，复用上一数组引用避免 TopRails 60Hz 空转。 */
function selectWorkflowStableMessages(
  messages: UnifiedMessage[] | undefined,
  sessionId: string,
): UnifiedMessage[] {
  if (!messages || messages.length === 0) {
    workflowMsgStableCache.delete(sessionId);
    return NO_MESSAGES;
  }
  const prev = workflowMsgStableCache.get(sessionId);
  if (prev === messages) return prev;
  if (prev && prev.length === messages.length) {
    let same = true;
    for (let i = 0; i < messages.length; i += 1) {
      const a = prev[i]!;
      const b = messages[i]!;
      if (a === b) continue;
      if ((a.kind === 'text' || a.kind === 'thinking') && a.kind === b.kind && a.id === b.id) continue;
      same = false;
      break;
    }
    if (same) return prev;
  }
  if (workflowMsgStableCache.size >= 64 && !workflowMsgStableCache.has(sessionId)) {
    const oldest = workflowMsgStableCache.keys().next().value;
    if (oldest !== undefined) workflowMsgStableCache.delete(oldest);
  }
  workflowMsgStableCache.set(sessionId, messages);
  return messages;
}

/**
 * 行条 / 大窗 / 全量清单共用的 tone → className 表。
 *
 * 只留样式，不留状态判断：`status === 'failed'` 这类分流必须走 `@shared/workflowStatus`，
 * 本文件原先的 `getRailTone` 没有 failed 分支，失败工作流落进 default → 转圈 + 金色计数，
 * 读起来像还在跑（本轮修复的正是这个事故）。
 */
const TONE_ICON_CLASS: Record<WorkflowStatusTone, string> = {
  running: 'text-accent',
  attention: 'text-warning',
  done: 'text-success',
  failed: 'text-err',
  neutral: 'text-ink-faint',
};

const TONE_TEXT_CLASS: Record<WorkflowStatusTone, string> = {
  running: 'text-accent',
  attention: 'text-warning',
  done: 'text-success',
  failed: 'text-err',
  neutral: 'text-ink-faint',
};

const TONE_BADGE_CLASS: Record<WorkflowStatusTone, string> = {
  running: 'bg-accent/10 text-accent',
  attention: 'bg-warning/10 text-warning',
  done: 'bg-success/10 text-success',
  failed: 'bg-err/10 text-err',
  neutral: 'bg-bg-input text-ink-faint',
};

/** 会话级 Workflow 选举状态：直接订阅消息流（ui[sessionId].messages 是渲染层
 *  消息唯一真源），消息引用变化即重算 —— 无独立推送通道，与 PlanWidget 等
 *  其他 Rail 同口径。
 *
 *  **隐藏态也在这里收口**：返回 null 同时意味着「不占行条栈槽位」（Composer 的
 *  `slot('workflow', …)` 直接读它），否则组件 return null、槽位仍 active，
 *  下一条行条会画出一条上方没有内容的顶线。 */
export function useWorkflowRailState(sessionId: string): WorkflowRailState | null {
  const messages = useChatStore((s) => selectWorkflowStableMessages(s.ui[sessionId]?.messages, sessionId));
  const dismissed = useChatStore((s) => s.workflowDismissed[sessionId]);
  return useMemo(
    () => resolveVisibleWorkflowRail(computeWorkflowRailState(messages), dismissed),
    [messages, dismissed],
  );
}

export function WorkflowRail({ sessionId }: { sessionId: string }): JSX.Element | null {
  // hooks 一律在 `if (!state …) return null` 之前无条件执行（契约 389）。
  const t = useT();
  const messages = useChatStore((s) => selectWorkflowStableMessages(s.ui[sessionId]?.messages, sessionId));
  const state = useWorkflowRailState(sessionId);
  const dismissWorkflowRail = useChatStore((s) => s.dismissWorkflowRail);
  const [modalOpen, setModalOpen] = useState(false);
  const [showListOverview, setShowListOverview] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  // Esc 键关闭沉浸式大窗
  useEffect(() => {
    if (!modalOpen) return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        setModalOpen(false);
        setShowListOverview(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [modalOpen]);

  if (!state || state.allWorkflows.length === 0) {
    return null;
  }

  // 当前激活展示的 workflow ID（默认取选举出的最优活跃条目：最新进行中，或最新终态）
  const activeId = selectedId && state.allWorkflows.some((w) => w.messageId === selectedId)
    ? selectedId
    : state.selectedMessageId;

  const currentIdx = Math.max(0, state.allWorkflows.findIndex((w) => w.messageId === activeId));
  const currentWorkflow = state.allWorkflows[currentIdx] ?? state.allWorkflows[0];
  if (!currentWorkflow) {
    return null;
  }

  // 状态语义只有共享件一个来源（自带未知状态兜底，端内不再 `??`）。
  const railTone = workflowStatusTone(currentWorkflow.status);
  // 进行中的工作流必须常驻（唯一实时态势信号），只有终态/排队中才允许手动隐藏。
  const dismissible = canDismissWorkflowRail(state);

  // 查找对应的完整 tool_call 消息（供 WorkflowCard 完整挂载渲染）
  const currentMsg = messages.find(
    (m): m is Extract<UnifiedMessage, { kind: 'tool_call' }> =>
      m.kind === 'tool_call' && m.id === currentWorkflow.messageId,
  );

  return (
    <div className="border-b border-line bg-bg-panel/60">
      {/* 隐藏槽恒定占位（契约 441）：进行中的工作流不可关（`dismissible === false`），
          但 32px 槽位仍必须留着，否则整条行条的右缘比同类行条向外凸出 20px。 */}
      <RailHeaderRow
        icon={<Infinity size={13} strokeWidth={2.2} className={TONE_ICON_CLASS[railTone]} />}
        iconClassName="relative"
        iconAttrs={{ 'data-workflow-rail-icon': '1' }}
        title={currentWorkflow.name}
        titleFlex
        badge={
          state.allWorkflows.length > 1 ? (
            <span className="shrink-0 text-[11px] text-ink-faint tabular-nums font-normal">
              ({state.allWorkflows.length})
            </span>
          ) : undefined
        }
        onClick={() => {
          setShowListOverview(false);
          setModalOpen(true);
        }}
        ariaLabel="workflow-status"
        metrics={
          <span data-workflow-rail-count="1" className="flex items-center gap-1.5 text-[11.5px]">
            {railTone === 'done' && <span className="text-success font-sans">✓</span>}
            <span className={TONE_TEXT_CLASS[railTone]}>
              {currentWorkflow.agentsDone}/{currentWorkflow.agentsTotal}
            </span>
          </span>
        }
        dismiss={
          dismissible && !modalOpen
            ? {
                label: t('workflowDismissHint'),
                onClick: () => dismissWorkflowRail(sessionId, state.signature),
              }
            : undefined
        }
      />

      {/* 沉浸式工作流全景大窗（契约 293 大弹窗 HUD 范式） */}
      {modalOpen && (
        <OverlaySurface
          mode="window"
          z="z-40"
          source="workflow.rail"
          className="flex items-center justify-center modal-backdrop p-8"
          onClick={() => {
            setModalOpen(false);
            setShowListOverview(false);
          }}
        >
            <div
              className="relative flex h-[600px] max-h-[85vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-line bg-bg-panel shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              {/* HUD 顶栏 */}
              <div className="flex items-center justify-between border-b border-line px-5 py-3.5 bg-bg-panel shrink-0">
                <div className="flex min-w-0 flex-1 items-center gap-2.5 pr-4">
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center">
                    {railTone === 'running' ? (
                      <BrandSpinner size={15} />
                    ) : (
                      <Infinity size={17} strokeWidth={2.2} className={TONE_ICON_CLASS[railTone]} />
                    )}
                  </span>
                  <span className="truncate text-[15px] font-semibold text-ink">
                    {showListOverview ? t('workflowListInline', { n: state.allWorkflows.length }) : currentWorkflow.name}
                  </span>
                  {!showListOverview && (
                    <span
                      data-workflow-status-badge="current"
                      className={`shrink-0 rounded px-2 py-0.5 text-[11.5px] font-medium ${TONE_BADGE_CLASS[railTone]}`}
                    >
                      {t(workflowStatusLabelKey(currentWorkflow.status))}
                    </span>
                  )}
                  {!showListOverview && currentWorkflow.elapsedTimeMs != null && (
                    <span className="text-[12px] text-ink-faint tabular-nums">
                      · {fmtElapsed(currentWorkflow.elapsedTimeMs)}
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  {/* 多工作流无缝切换控制器：‹ 1/7 ▾ ›，点击中间展开全部工作流列表 */}
                  {state.allWorkflows.length > 1 && (
                    <div className="flex items-center rounded-lg border border-line/70 bg-bg-input">
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          const next = (currentIdx - 1 + state.allWorkflows.length) % state.allWorkflows.length;
                          setSelectedId(state.allWorkflows[next]?.messageId ?? null);
                          setShowListOverview(false);
                        }}
                        className="grid h-7 w-7 place-items-center text-ink-faint hover:text-ink active:bg-bg-hover rounded-l-md transition"
                        aria-label={t('workflowPrev')}
                      >
                        <ChevronLeft size={14} />
                      </button>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          setShowListOverview((v) => !v);
                        }}
                        className="flex items-center gap-1 px-2 h-7 text-[12px] tabular-nums font-medium text-ink hover:text-accent transition"
                        aria-label={t('workflowOverviewToggle')}
                      >
                        <span>{currentIdx + 1}/{state.allWorkflows.length}</span>
                        <ChevronDown size={11} className={`shrink-0 opacity-70 transition-transform ${showListOverview ? 'rotate-180' : ''}`} />
                      </button>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          const next = (currentIdx + 1) % state.allWorkflows.length;
                          setSelectedId(state.allWorkflows[next]?.messageId ?? null);
                          setShowListOverview(false);
                        }}
                        className="grid h-7 w-7 place-items-center text-ink-faint hover:text-ink active:bg-bg-hover rounded-r-md transition"
                        aria-label={t('workflowNext')}
                      >
                        <ChevronRight size={14} />
                      </button>
                    </div>
                  )}

                  {/* 关闭弹窗按钮：右侧唯一出口，干净克制 */}
                  <button
                    onClick={() => {
                      setModalOpen(false);
                      setShowListOverview(false);
                    }}
                    className="grid h-8 w-8 place-items-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                    aria-label={t('close')}
                  >
                    <X size={16} />
                  </button>
                </div>
              </div>

              {/* 沉浸窗体主体：支持「全量工作流列表总览」与「单个工作流卡片详情」自由切换 */}
              {showListOverview ? (
                <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-2">
                  <div className="flex items-center justify-between px-2 pb-1 text-xs text-ink-faint border-b border-line/40 font-medium">
                    <span>{t('workflowListTitle', { n: state.allWorkflows.length })}</span>
                    <span>{t('workflowTapToDetail')}</span>
                  </div>
                  {state.allWorkflows.map((w, idx) => {
                    const isSelected = idx === currentIdx;
                    const wtone = workflowStatusTone(w.status);
                    return (
                      <button
                        key={w.messageId}
                        data-workflow-list-row={w.messageId}
                        onClick={() => {
                          setSelectedId(w.messageId);
                          setShowListOverview(false);
                        }}
                        className={`flex w-full items-center justify-between rounded-xl p-3 text-left transition border ${
                          isSelected
                            ? 'border-accent/30 bg-accent/5'
                            : 'border-line/50 hover:bg-bg-hover hover:border-line'
                        }`}
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <span
                            className={`relative flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-all duration-300 ${
                              wtone === 'running'
                                ? 'ring-1 ring-accent/35 bg-accent/10'
                                : wtone === 'failed'
                                  ? 'bg-err/10 text-err'
                                  : 'bg-bg-input text-ink-faint'
                            }`}
                            aria-hidden
                          >
                            <Infinity size={14} strokeWidth={2.2} className={TONE_ICON_CLASS[wtone]} />
                            {wtone === 'running' && (
                              <AgentOrbitRing size={36} radius={16} starSizes={[2.8, 2.2, 1.8]} />
                            )}
                          </span>
                          <div className="flex flex-col min-w-0">
                            <div className="flex items-center gap-2">
                              <span className={`text-[13px] font-medium truncate ${isSelected ? 'text-accent' : 'text-ink'}`}>
                                {w.name}
                              </span>
                              <span className="text-[11px] text-ink-faint tabular-nums font-mono">#{idx + 1}</span>
                            </div>
                            <span className="text-[11px] text-ink-faint">
                              {w.phaseCount > 0 ? `${t('workflowPhasesShort', { n: w.phaseCount })} · ` : ''}{t('workflowMembersDone', { done: w.agentsDone, total: w.agentsTotal })}
                              {w.elapsedTimeMs != null ? t('workflowElapsed', { time: fmtElapsed(w.elapsedTimeMs) }) : ''}
                            </span>
                          </div>
                        </div>

                        <span
                          data-workflow-status-badge="row"
                          className={`shrink-0 text-xs font-medium px-2 py-0.5 rounded ${TONE_BADGE_CLASS[wtone]}`}
                        >
                          {t(workflowStatusLabelKey(w.status))}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="flex-1 min-h-0 overflow-y-auto p-4">
                  {currentMsg ? (
                    <WorkflowCard msg={currentMsg} sessionId={sessionId} />
                  ) : (
                    <div className="py-16 text-center text-ui text-ink-faint">
                      {currentWorkflow.name} ({currentWorkflow.agentsDone}/{currentWorkflow.agentsTotal})
                    </div>
                  )}
                </div>
              )}
            </div>
        </OverlaySurface>
      )}
    </div>
  );
}
