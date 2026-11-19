/**
 * WorkflowRailPill — 移动端 Workflow 状态行条（输入框上方 TopRails）。
 *
 * 样式遵循 rails 行条范式（GoalStatusPill / ChangesStatusPill 同款）：
 *  - 20px 定宽居中图标槽（h-5 w-5），专属 Infinity 莫比乌斯环工作流图标（进行态在外侧叠星芒环绕，不遮图标）
 *  - 融入 TopRails 整体面板，零嵌套框、零多余圆角与外边框
 *  - 方案 A 极简高信噪比排版：左侧名字 + 轻量角标，中间弹性留白，右侧核心完成度 + 状态微标 + 单一箭头
 *  - 交互心智：只看不跳、零视口破坏。点按整行直接呼起全景贴底抽屉（Sheet），抽屉内完整挂载
 *    WorkflowCard（全阶段折叠、子代理成员、用量、点击 ⤢ 过程下钻）。
 *  - 左滑隐藏（SwipeRail）：记住当前态势签名，任一工作流有真进展即自动重现；带撤销 Toast。
 *    **有 in_progress 工作流时禁用隐藏**（实时态势必须常驻，`canDismissWorkflowRail`）。
 *  - 抽屉顶栏支持「‹ 1/7 ▾ ›」：不仅能前后单步翻阅，点击中间即可一键展开全部工作流概览清单并快速直达！
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, Infinity, X } from 'lucide-react';

import { useT } from '../i18n';
import { RailIconSlot, RailRowButton } from './RailRow';
import { SwipeRail } from './SwipeRail';
import { useRemoteStore } from '../store/remoteStore';
import type { WorkflowRailState } from '@shared/workflowRailState';
import {
  canDismissWorkflowRail,
  computeWorkflowRailState,
  resolveVisibleWorkflowRail,
} from '@shared/workflowRailState';
import { workflowStatusTone, type WorkflowStatusTone } from '@shared/workflowStatus';
import { AgentOrbitRing } from './AgentOrbitRing';
import { Sheet } from './Sheet';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { haptics } from '../services/haptics';
import { WorkflowCard, type ToolCallMsg } from './TurnParts';

// 状态词 → 样式的唯一映射留在端内（这里是样式表，不是状态判据）；谁该红、谁该转圈、
// 谁显示「失败」全由 `@shared/workflowStatus` 决定。旧实现自写 `running/paused/completed`
// 三个布尔，failed 落进最后一段：行条计数灰色、抽屉徽标绿色「已完成」。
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

export interface WorkflowRailPillProps {
  sessionId: string;
  messages?: readonly unknown[];
  separator?: boolean;
  /** 可选定位出口（向后兼容保留参数，默认在抽屉内完整审阅，无需跳到被折叠的消息流） */
  onLocate?: (msgId: string) => void;
}

export default function WorkflowRailPill({
  sessionId,
  messages,
  separator = false,
  onLocate: _onLocate,
}: WorkflowRailPillProps): JSX.Element | null {
  const t = useT();
  const dismissed = useRemoteStore((s) => s.workflowDismissed[sessionId]);
  const dismissWorkflowRail = useRemoteStore((s) => s.dismissWorkflowRail);
  const [showDetailSheet, setShowDetailSheet] = useState(false);
  const [showListOverview, setShowListOverview] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [dismissingSig, setDismissingSig] = useState<string | null>(null);

  // ── 系统返回键拦截：全量清单总览态先收起清单，抽屉详情态关闭整个抽屉（契约 59）──
  useBackIntercept(showDetailSheet, () => {
    setShowDetailSheet(false);
    setShowListOverview(false);
  }, { modal: 'workflow-rail-sheet' });
  useBackIntercept(showDetailSheet && showListOverview, () => {
    setShowListOverview(false);
  }, { modal: 'workflow-rail-list' });

  // 从传入的消息数组计算 workflow 状态（与桌面 computeWorkflowRailState 同构）。
  // 可见性也在这里收口：已隐藏且态势签名未变 → null（不占行条栈槽位）。
  const state: WorkflowRailState | null = useMemo(
    () => resolveVisibleWorkflowRail(computeWorkflowRailState(messages ?? []), dismissed),
    [messages, dismissed],
  );
  // 关闭键在动画末尾（210ms 后）才落库，届时需用最新态势签名复核 —— 闭包里的
  // state 是滑动瞬间的快照，这里持 ref 每渲染刷新锚点。
  const latestRef = useRef<WorkflowRailState | null>(state);
  latestRef.current = state;
  // 离场落库定时器：卸载 / 撤销时必须撤销，避免迟到的 dismiss 把已撤销的隐藏写回
  // （与 TowerPill 的 210ms 落账定时器同一生命周期纪律）。
  const dismissTimerRef = useRef<number | null>(null);
  // 落库结果结算器：SwipeRail 只在 resolve(true) 后弹「已隐藏」Toast，避免
  // 「动画窗口内签名已变、实际没落库」时谎报（review finding）。
  const dismissResolveRef = useRef<((committed: boolean) => void) | null>(null);
  useEffect(() => () => {
    if (dismissTimerRef.current !== null) {
      window.clearTimeout(dismissTimerRef.current);
      dismissTimerRef.current = null;
    }
    dismissResolveRef.current?.(false);
    dismissResolveRef.current = null;
  }, []);

  if (!state || state.allWorkflows.length === 0) {
    return null;
  }

  // 当前激活展示的 workflow ID（默认取选举出的最优活跃条目：最新进行中，或最新终态）
  const activeId = selectedId && state.allWorkflows.some((w) => w.messageId === selectedId)
    ? selectedId
    : state.selectedMessageId;

  const currentIdx = Math.max(0, state.allWorkflows.findIndex((w) => w.messageId === activeId));
  const current = state.allWorkflows[currentIdx] ?? state.allWorkflows[0];
  if (!current) {
    return null;
  }

  // 状态语义只取共享访问器：本地再判 `paused/completed` 就会把 failed 归进「非运行非取消」
  // 桶，抽屉里显示成绿色「已完成」（与桌面 Rail 的 failed→转圈是同一类分叉）。
  const tone = workflowStatusTone(current.status);
  // 进行中的工作流必须常驻（唯一实时态势信号）；终态/排队中才允许左滑隐藏。
  const dismissible = canDismissWorkflowRail(state);
  const signature = state.signature;
  // 离场态派生自「正在关闭的签名」：210ms 窗口内工作流有真进展（签名变化）→
  // 离场态自动失效，行条带新内容原地弹回。
  const dismissing = dismissingSig !== null && dismissingSig === signature;

  const handleDismiss = (): Promise<boolean> => {
    if (!dismissible || dismissing) return Promise.resolve(false);
    const clickedSig = signature;
    setDismissingSig(clickedSig);
    // 同一实例若还有上一笔未结算的离场（签名刚变、旧定时器尚未触发），先撤销并
    // 结算 false，再开新一笔 —— 否则旧 Promise 永远悬着，SwipeRail 也拿不到结果。
    if (dismissTimerRef.current !== null) {
      window.clearTimeout(dismissTimerRef.current);
      dismissTimerRef.current = null;
    }
    dismissResolveRef.current?.(false);
    dismissResolveRef.current = null;
    return new Promise<boolean>((resolve) => {
      dismissResolveRef.current = resolve;
      dismissTimerRef.current = window.setTimeout(() => {
        dismissTimerRef.current = null;
        setDismissingSig(null);
        const latest = latestRef.current;
        // 动画窗口内态势已推进 → 不落隐藏键（新内容必须可见），也不弹「已隐藏」。
        if (!latest || latest.signature !== clickedSig) {
          dismissResolveRef.current?.(false);
          dismissResolveRef.current = null;
          return;
        }
        dismissWorkflowRail(sessionId, clickedSig);
        dismissResolveRef.current?.(true);
        dismissResolveRef.current = null;
      }, 210);
    });
  };

  const handleUndoDismiss = (): void => {
    // 撤销必须同时取消挂起的落库定时器，否则 210ms 后会把已撤销的隐藏写回。
    if (dismissTimerRef.current !== null) {
      window.clearTimeout(dismissTimerRef.current);
      dismissTimerRef.current = null;
    }
    dismissResolveRef.current?.(false);
    dismissResolveRef.current = null;
    dismissWorkflowRail(sessionId, '');
    setDismissingSig(null);
  };

  // 从 messages 查找对应的完整消息对象（供 WorkflowCard 渲染）
  const currentMsg = (messages ?? []).find(
    (m): m is ToolCallMsg =>
      typeof m === 'object' &&
      m !== null &&
      'kind' in m &&
      m.kind === 'tool_call' &&
      'id' in m &&
      m.id === current.messageId,
  );

  const handlePrev = (e: React.MouseEvent): void => {
    e.stopPropagation();
    haptics.impact('light');
    const nextIdx = (currentIdx - 1 + state.allWorkflows.length) % state.allWorkflows.length;
    setSelectedId(state.allWorkflows[nextIdx]?.messageId ?? null);
    setShowListOverview(false);
  };

  const handleNext = (e: React.MouseEvent): void => {
    e.stopPropagation();
    haptics.impact('light');
    const nextIdx = (currentIdx + 1) % state.allWorkflows.length;
    setSelectedId(state.allWorkflows[nextIdx]?.messageId ?? null);
    setShowListOverview(false);
  };

  return (
    <>
      <SwipeRail
        onDismiss={handleDismiss}
        onUndoDismiss={handleUndoDismiss}
        dismissToastText={t('workflowDismissToast')}
        dismissing={dismissing}
        disabled={!dismissible}
        separator={separator}
        style={{ background: 'transparent' }}
      >
        <RailRowButton
          onClick={() => {
            haptics.impact('light');
            setShowListOverview(false);
            setShowDetailSheet(true);
          }}
          ariaLabel={t('workflowOverview')}
          style={{ color: 'var(--ink-faint)' }}
        >
          {/* 左侧 20px 居中图标槽：专属 Infinity 莫比乌斯环恒在（契约 49 纯净化：不叠公转星芒）。 */}
          <RailIconSlot attrs={{ 'data-workflow-rail-icon': '1' }}>
            <Infinity size={13} strokeWidth={2.2} className={TONE_ICON_CLASS[tone]} />
          </RailIconSlot>

          {/* 名字区：充足横向视口，超长自然截断 */}
          <span className="min-w-0 truncate font-medium" style={{ color: 'var(--ink)' }}>
            {current.name}
          </span>

          {/* 多工作流轻量角标（>1 时显示，如 (7)） */}
          {state.allWorkflows.length > 1 && (
            <span className="shrink-0 text-[10.5px] text-ink-faint tabular-nums font-normal">
              ({state.allWorkflows.length})
            </span>
          )}

          {/* 弹性留白，将核心指标推至右侧，建立呼吸感 */}
          <span className="min-w-0 flex-1" />

          {/* 右侧核心态势数据 */}
          <div data-workflow-rail-count="1" className={`flex items-center gap-1.5 shrink-0 font-mono text-[11px] tabular-nums ${TONE_TEXT_CLASS[tone]}`}>
            {tone === 'done' && <span className="text-success font-sans">✓</span>}
            <span className={TONE_TEXT_CLASS[tone]}>
              {current.agentsDone}/{current.agentsTotal}
            </span>
          </div>

          {/* 统一的方向指示符：整行点按呼起全景抽屉 */}
          <RailIconSlot className="text-ink-faint">
            <ChevronRight size={12} className="shrink-0" />
          </RailIconSlot>
        </RailRowButton>
      </SwipeRail>

      {/* 工作流全景抽屉（Sheet）：完整承载 WorkflowCard 与子代理下钻 */}
      <Sheet
        open={showDetailSheet}
        onClose={() => {
          setShowDetailSheet(false);
          setShowListOverview(false);
        }}
        dock
        portal
        cardClassName="h-[520px]"
      >
        <div className="flex flex-col h-full pb-safe">
          {/* 吸顶 Header：类别名 + 多工作流切换分段器 + 关闭按钮（去硬线、去重复标题与状态） */}
          <div className="flex items-center justify-between px-3.5 pt-3 pb-2">
            <span className="truncate text-[14px] font-semibold text-ink">
              {showListOverview ? `${t('workflowTask')} (${state.allWorkflows.length})` : t('workflowTask')}
            </span>
            <div className="flex items-center gap-1.5 shrink-0">
              {/* 多工作流切换控制台：< 1/7 ▾ >，点击中间一键开关全量工作流总览清单 */}
              {state.allWorkflows.length > 1 && (
                <div className="flex items-center rounded-lg border border-line/60 bg-bg-panel mr-1">
                  <button
                    type="button"
                    onClick={handlePrev}
                    aria-label={t('workflowPrev')}
                    className="grid h-6 w-6 place-items-center text-ink-faint active:bg-bg-hover rounded-l-md"
                  >
                    <ChevronLeft size={13} />
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      haptics.impact('light');
                      setShowListOverview((v) => !v);
                    }}
                    aria-label={t('workflowAll')}
                    className="flex items-center gap-0.5 px-1.5 py-0.5 text-[11px] tabular-nums font-medium active:bg-bg-hover rounded transition"
                    style={{ color: showListOverview ? 'var(--accent)' : 'var(--ink)' }}
                  >
                    <span>{currentIdx + 1}/{state.allWorkflows.length}</span>
                    <ChevronDown size={10} className={`shrink-0 transition-transform ${showListOverview ? 'rotate-180' : ''}`} />
                  </button>
                  <button
                    type="button"
                    onClick={handleNext}
                    aria-label={t('workflowNext')}
                    className="grid h-6 w-6 place-items-center text-ink-faint active:bg-bg-hover rounded-r-md"
                  >
                    <ChevronRight size={13} />
                  </button>
                </div>
              )}

              {/* 关闭抽屉按钮：右侧唯一出口，干净克制 */}
              <button
                type="button"
                onClick={() => {
                  setShowDetailSheet(false);
                  setShowListOverview(false);
                }}
                className="grid h-7 w-7 place-items-center rounded-full text-ink-faint hover:bg-bg-hover active:bg-bg-hover"
                aria-label={t('close')}
              >
                <X size={15} />
              </button>
            </div>
          </div>

          {/* 抽屉内容区：支持「全量清单总览」与「单项 WorkflowCard 完整详情」自由切换 */}
          {showListOverview ? (
            <div className="overflow-y-auto flex-1 px-3 py-2.5 space-y-1.5">
              <div className="px-1 pb-1 text-[11px] font-medium text-ink-faint flex items-center justify-between">
                <span>{t('workflowListTitle', { n: state.allWorkflows.length })}</span>
                <span>{t('workflowTapToSwitch')}</span>
              </div>
              {state.allWorkflows.map((w, idx) => {
                const isSelected = idx === currentIdx;
                // 清单行只收口图标色（现状没有徽标/独立计数，不新增 UI 面）：failed 红、
                // proposed 灰、pending/canceled 琥珀、completed 绿，全由共享 tone 决定。
                const wtone = workflowStatusTone(w.status);
                return (
                  <button
                    key={w.messageId}
                    type="button"
                    data-workflow-list-row={w.messageId}
                    onClick={() => {
                      haptics.impact('light');
                      setSelectedId(w.messageId);
                      setShowListOverview(false);
                    }}
                    className={`flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left transition ${
                      isSelected
                        ? 'bg-accent/10 border border-accent/25'
                        : 'hover:bg-bg-hover active:bg-bg-hover border border-line/40 bg-bg-panel'
                    }`}
                  >
                    <span
                      className={`relative flex h-6 w-6 shrink-0 self-center items-center justify-center rounded-full transition-all duration-300 ${
                        wtone === 'running'
                          ? 'ring-1 ring-accent/35 bg-accent/10'
                          : wtone === 'failed'
                            ? 'bg-err/10 text-err'
                            : 'bg-bg-input text-ink-faint'
                      }`}
                      aria-hidden
                    >
                      <Infinity
                        size={12}
                        strokeWidth={2.2}
                        className={TONE_ICON_CLASS[wtone]}
                      />
                      {wtone === 'running' && <AgentOrbitRing />}
                    </span>
                    <div className="flex min-w-0 flex-1 flex-col">
                      <div className="flex items-center gap-1.5">
                        <span className={`truncate text-[12.5px] font-medium ${isSelected ? 'text-accent' : 'text-ink'}`}>
                          {w.name}
                        </span>
                        <span className="shrink-0 text-[10.5px] text-ink-faint tabular-nums">#{idx + 1}</span>
                      </div>
                      <div className="flex items-center gap-2 text-[10.5px] text-ink-faint mt-0.5 tabular-nums">
                        <span>{t('workflowMembers', { done: w.agentsDone, total: w.agentsTotal })}</span>
                        {w.phaseCount > 0 && <span>· {t('workflowPhasesShort', { n: w.phaseCount })}</span>}
                      </div>
                    </div>
                    {isSelected ? (
                      <span className="text-[11px] font-medium text-accent">{t('current')}</span>
                    ) : (
                      <ChevronRight size={13} className="text-ink-faint" />
                    )}
                  </button>
                );
              })}
            </div>
          ) : (
            // 抽屉内直接复用主对话的 WorkflowCard（同一折叠状态、同一卡头 / 阶段 / 子代理层级）：
            // 卡头恒定在内容滚动区之外，展开收起只作用于卡内 step 列表与内容区滚动；
            // 卡内内容区自带 max-h 限高与独立滚动，抽屉 header 与卡头都不会被长内容滚走。
            <div className="overflow-y-auto flex-1 min-h-0 px-2 py-2.5">
              {currentMsg ? (
                <WorkflowCard msg={currentMsg} sessionId={sessionId} />
              ) : (
                <div className="py-8 text-center text-xs text-ink-faint">
                  {current.name} ({current.agentsDone}/{current.agentsTotal})
                </div>
              )}
            </div>
          )}
        </div>
      </Sheet>
    </>
  );
}
