/**
 * WorkflowRailPill — 移动端 Workflow 状态行条（输入框上方 TopRails）。
 *
 * 样式遵循 rails 行条范式（GoalStatusPill / ChangesStatusPill 同款）：
 *  - 20px 定宽居中图标槽（h-5 w-5），专属 Infinity 莫比乌斯环工作流图标（进行中为 BrandSpinner）
 *  - 融入 TopRails 整体面板，零嵌套框、零多余圆角与外边框
 *  - 方案 A 极简高信噪比排版：左侧名字 + 轻量角标，中间弹性留白，右侧核心完成度 + 状态微标 + 单一箭头
 *  - 交互心智：只看不跳、零视口破坏。点按整行直接呼起全景贴底抽屉（Sheet），抽屉内完整挂载
 *    WorkflowCard（全阶段折叠、子代理成员、用量、点击 ⤢ 过程下钻）。
 *  - 抽屉顶栏支持「‹ 1/7 ▾ ›」：不仅能前后单步翻阅，点击中间即可一键展开全部工作流概览清单并快速直达！
 */

import { useMemo, useState } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, Infinity, X } from 'lucide-react';

import { useT } from '../i18n';
import { BrandSpinner } from './BrandSpinner';
import type { WorkflowRailState } from '@shared/workflowRailState';
import { computeWorkflowRailState } from '@shared/workflowRailState';
import { workflowStatusTone, type WorkflowStatusTone } from '@shared/workflowStatus';
import { orbitStarPath } from '@shared/starGlyphs';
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
  const [showDetailSheet, setShowDetailSheet] = useState(false);
  const [showListOverview, setShowListOverview] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  // ── 系统返回键拦截：全量清单总览态先收起清单，抽屉详情态关闭整个抽屉（契约 59）──
  useBackIntercept(showDetailSheet, () => {
    setShowDetailSheet(false);
    setShowListOverview(false);
  }, { modal: 'workflow-rail-sheet' });
  useBackIntercept(showDetailSheet && showListOverview, () => {
    setShowListOverview(false);
  }, { modal: 'workflow-rail-list' });

  // 从传入的消息数组计算 workflow 状态（与桌面 computeWorkflowRailState 同构）
  const state: WorkflowRailState | null = useMemo(() => {
    return computeWorkflowRailState(messages ?? []);
  }, [messages]);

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
  const running = tone === 'running';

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
      <div
        className="bg-bg-panel"
        style={separator ? { borderTop: '1px solid color-mix(in srgb, var(--line) 40%, transparent)' } : undefined}
      >
        <button
          type="button"
          onClick={() => {
            haptics.impact('light');
            setShowListOverview(false);
            setShowDetailSheet(true);
          }}
          className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-[11.5px] active:opacity-70 transition"
          style={{ color: 'var(--ink-faint)' }}
          aria-label="查看工作流全景"
        >
          {/* 左侧 20px 居中图标槽：专属 Infinity 工作流莫比乌斯环图标（进行中为 BrandSpinner） */}
          <span data-workflow-rail-icon="1" className="flex h-5 w-5 shrink-0 items-center justify-center">
            {running ? (
              <BrandSpinner size={12} color="var(--accent)" />
            ) : (
              <Infinity
                size={13}
                strokeWidth={2.2}
                className={TONE_ICON_CLASS[tone]}
              />
            )}
          </span>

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
          <span className="flex h-5 w-5 shrink-0 items-center justify-center text-ink-faint">
            <ChevronRight size={12} className="shrink-0" />
          </span>
        </button>
      </div>

      {/* 工作流全景抽屉（Sheet）：完整承载 WorkflowCard 与子代理下钻 */}
      <Sheet
        open={showDetailSheet}
        onClose={() => {
          setShowDetailSheet(false);
          setShowListOverview(false);
        }}
        dock
        portal
        cardClassName="h-[82vh]"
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
                    aria-label="上一项工作流"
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
                    aria-label="查看全部工作流列表"
                    className="flex items-center gap-0.5 px-1.5 py-0.5 text-[11px] tabular-nums font-medium active:bg-bg-hover rounded transition"
                    style={{ color: showListOverview ? 'var(--accent)' : 'var(--ink)' }}
                  >
                    <span>{currentIdx + 1}/{state.allWorkflows.length}</span>
                    <ChevronDown size={10} className={`shrink-0 transition-transform ${showListOverview ? 'rotate-180' : ''}`} />
                  </button>
                  <button
                    type="button"
                    onClick={handleNext}
                    aria-label="下一项工作流"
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
                aria-label="关闭"
              >
                <X size={15} />
              </button>
            </div>
          </div>

          {/* 抽屉内容区：支持「全量清单总览」与「单项 WorkflowCard 完整详情」自由切换 */}
          {showListOverview ? (
            <div className="overflow-y-auto flex-1 px-3 py-2.5 space-y-1.5">
              <div className="px-1 pb-1 text-[11px] font-medium text-ink-faint flex items-center justify-between">
                <span>全部工作流清单 ({state.allWorkflows.length})</span>
                <span>点击切换卡片</span>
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
                      {wtone === 'running' && (
                        <div className="pointer-events-none absolute -inset-1 flex items-center justify-center">
                          <svg width="32" height="32" viewBox="0 0 32 32" fill="none" className="overflow-visible">
                            {/* 金色引力星轨 */}
                            <circle
                              cx="16"
                              cy="16"
                              r="14"
                              stroke="var(--accent)"
                              strokeWidth="0.75"
                              strokeDasharray="1.5 2.5"
                              opacity="0.35"
                            />
                            {/* 顺时针公转星芒群 */}
                            <g className="engine-orbit-ring" style={{ transformOrigin: '16px 16px' }}>
                              {/* 主星芒 (12点) */}
                              <path
                                className="brand-sparkle"
                                style={{ animationDelay: '0s' }}
                                d={orbitStarPath(16, 2, 2.6)}
                                fill="var(--brand-star)"
                              />
                              {/* 次星芒 (4点) */}
                              <path
                                className="brand-sparkle"
                                style={{ animationDelay: '-0.8s' }}
                                d={orbitStarPath(28.12, 23, 2.0)}
                                fill="var(--brand-star)"
                              />
                              {/* 伴星芒 (8点) */}
                              <path
                                className="brand-sparkle"
                                style={{ animationDelay: '-0.4s' }}
                                d={orbitStarPath(3.88, 23, 1.6)}
                                fill="var(--brand-star)"
                              />
                            </g>
                          </svg>
                        </div>
                      )}
                    </span>
                    <div className="flex min-w-0 flex-1 flex-col">
                      <div className="flex items-center gap-1.5">
                        <span className={`truncate text-[12.5px] font-medium ${isSelected ? 'text-accent' : 'text-ink'}`}>
                          {w.name}
                        </span>
                        <span className="shrink-0 text-[10.5px] text-ink-faint tabular-nums">#{idx + 1}</span>
                      </div>
                      <div className="flex items-center gap-2 text-[10.5px] text-ink-faint mt-0.5 tabular-nums">
                        <span>{w.agentsDone}/{w.agentsTotal} 成员</span>
                        {w.phaseCount > 0 && <span>· {w.phaseCount} 阶段</span>}
                      </div>
                    </div>
                    {isSelected ? (
                      <span className="text-[11px] font-medium text-accent">当前</span>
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
