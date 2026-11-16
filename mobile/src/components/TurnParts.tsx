/**
 * TurnParts — 回合过程/统计的移动端渲染（桌面 MessageList / MessageItem 像素级移植）：
 *  - ActivityWindow：BrandSpinner + activity-text 流光动词 + 步数·用时 + 扫描线 +
 *    尾部 3 行渐隐视窗（底部行严格 = 最新条目，思考行手风琴展开）；
 *  - ToolSummary：完成态摘要行（单类别具体短语 / 多类别 N tool calls），点开后
 *    先出共享分类明细，再是原有明细（Thought 行 / 快照 ×N / 工具行）；
 *  - ThinkingBlock：默认单行锁高（含流式），同行实时预览 / 首行微摘要，点击展开全文；
 *  - WorkedForRow：已结束回合总折叠行 + 通宽分隔线；
 *  - TurnStats：复制结论/回答 + 信息卡 + ↑↓·t/s·用时统计。
 */

import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';

import type { RemoteWorkflowPhaseView } from '../rpc/protocol';
import { fmtDurationShort, fmtInt, fmtTokens } from '@shared/format';
import { CircleAlert, CircleCheck, Infinity } from 'lucide-react';
import { subagentRoleBadge } from '@shared/subagentPresets';
import { TASK_EXEC_BADGE_KEYS, taskExecBadge } from '@shared/taskExecBadge';
import {
  WORKFLOW_OUTCOME_KEYS,
  workflowSummaryRender,
  type WorkflowOutcomeSegment,
  type WorkflowSummaryRender,
} from '@shared/workflowOutcome';
import {
  getWorkflowCardState,
  isWorkflowHeaderExpanded,
  isWorkflowPhaseVisible,
  setWorkflowAgentOpen,
  subscribeWorkflowCardState,
  toggleWorkflowCardHeader,
  toggleWorkflowPhase,
  workflowCardKey,
  type WorkflowCardExpansion,
} from '@shared/workflowCardState';
import {
  workflowEmptyStateKey,
  workflowStatusLabelKey,
  workflowStatusTone,
  type WorkflowStatusTone,
} from '@shared/workflowStatus';
import { WORKFLOW_FAILURE_MISSING_KEY, workflowFailureView } from '@shared/workflowFailure';
import { workflowMemberTally } from '@shared/workflowMembers';
import { shouldRenderSubagentResult } from '@shared/subagentTranscript';
import { BrandSpinner } from './BrandSpinner';
import { useT } from '../i18n';
import { SubagentLivenessChip } from './SubagentLivenessChip';
import { SubagentStats } from './SubagentStats';
import { haptics } from '../services/haptics';
import { TaskLegacyMembers } from './TaskLegacyMembers';
import { legacyBadgeVisibility, taskCardTitle, taskSheetProps, taskTitleAlignClass, taskTranscriptNotice } from './taskCardLegacy';
import { useCopyFeedback } from '../hooks/useCopyFeedback';
import { SubagentResultSummary, SubagentTranscript, SubagentTranscriptSheet } from './SubagentTranscript';
import { client, useRemoteStore } from '../store/remoteStore';
import { resolveEffectiveTaskState, resolveEffectiveWorkflowState, taskProgressKey } from '../store/taskProgressOverlay';
import { useTranscriptSheetPoll } from './useTranscriptSheetPoll';
import { useSessionId, useWorkflowTranscriptFetcher } from './sessionScope';
// 工具卡大正文按需取回（与 SkillProposalCard 共用；实现见 useToolBody.ts）。
import { useMessageBody } from './useToolBody';
import { AgentOrbitRing } from './AgentOrbitRing';
import { RowIconSlot } from './RowIconSlot';
import { Collapsible, Ic, type ToolCallMsg } from './activityLeaves';
import { WorkflowAgentRow } from './WorkflowAgentRow';

import { LongBodyMd } from './LongBodyMd';
import { ToolStandaloneView } from './ToolLeafCards';

// 图标 / 折叠壳 / 工具行 / 工具卡 / shell 卡 / 思考行 / 长正文 / 统计行是独立呈现叶子，
// 实现见各自模块（避免 ActivityGroup / SubagentTranscript 与 TurnParts 形成依赖环）；这里只做重导出。
export { Collapsible, Ic, ShellCard, ThinkRow, ThinkingBlock, ToolLine, ToolRow } from './activityLeaves';
export type { ToolCallMsg } from './activityLeaves';
export { RowIconSlot, LongBodyMd };

// ------------------------------------------------- 独立工具明细（展开瀑布流）

// 工作流卡的三张 tone → className 表：状态语义（谁该红、谁该转圈）由
// `@shared/workflowStatus` 唯一决定，端内只负责把它翻译成手机端的样式 token。
// 此前这里直接写 `msg.status === 'failed' ? ...`，与桌面各自一份，改一处必漏一处；
// 现在卡片内不允许再出现任何 status 字面量分流（契约 202/206）。
const CARD_ICON_SLOT_CLASS: Record<WorkflowStatusTone, string> = {
  running: 'ring-1 ring-accent/35 bg-accent/10',
  attention: 'bg-bg-hover text-ink-faint',
  done: 'bg-bg-hover text-ink-faint',
  failed: 'bg-err/10 text-err',
  neutral: 'bg-bg-hover text-ink-faint',
};

const CARD_ICON_CLASS: Record<WorkflowStatusTone, string> = {
  running: 'text-accent',
  attention: 'text-ink-faint',
  done: 'text-ink-faint',
  failed: 'text-err',
  neutral: 'text-ink-faint',
};

const CARD_STATUS_CLASS: Record<WorkflowStatusTone, string> = {
  running: '',
  attention: 'text-ink-faint',
  done: 'text-ink-faint',
  failed: 'text-err font-medium',
  neutral: 'text-ink-faint',
};

/** 动态工作流聚合卡（桌面 WorkflowCard 手机口径）：一次 Workflow 工具调用下的大量子代理
 *  按 phase 分组展示，不拆成几十张 TaskCard。数据经主进程 toRemoteWorkflowView 投影
 *  （契约 76：投影不得剥离，否则手机端把工作流降级成一行普通工具明细）。 */
export function WorkflowCard({
  msg,
  sessionId: propSessionId,
  collapsible = true,
}: {
  msg: ToolCallMsg;
  sessionId?: string;
  collapsible?: boolean;
}): JSX.Element {
  const t = useT();
  const ctxSessionId = useSessionId();
  const sessionId = propSessionId || ctxSessionId;
  // 展开态放**组件之外**（`@shared/workflowCardState`，与桌面同一份）：卡片是回合折叠的
  // 子树，子代理一终态 `foldFinishedTurns` 就把整条 tool_call 折进 `Worked for` 并卸载本卡 ——
  // 组件内 `useState` 会随卸载清零，展开偏好一折一展就没了。键按会话 + 消息 id 隔离。
  const cardKey = workflowCardKey(sessionId, msg.id);
  const subscribe = useCallback(
    (listener: () => void) => subscribeWorkflowCardState(cardKey, listener),
    [cardKey],
  );
  const getSnapshot = useCallback((): WorkflowCardExpansion => getWorkflowCardState(cardKey), [cardKey]);
  const cardState = useSyncExternalStore(subscribe, getSnapshot);
  // 复制反馈与原因块 id 无条件顶层执行（契约 389）：失败原因块只在 failed 时渲染，
  // 但它下面没有 early return，Hook 顺序在每次渲染里恒定。
  const { isCopied, copy } = useCopyFeedback();
  // 同一张卡可能同时挂在主消息流与抽屉里（`useId` 保证两份 DOM id 不撞）。
  const wfFailureId = useId();
  // 卡级折叠只收起 step 列表，阶段摘要行恒可见（阶段标题与计数永远在屏上）。
  // 阶段开合与可见性一律经共享谓词读取（`isWorkflowPhaseVisible` / `toggleWorkflowPhase`），
  // 端内不再自己拼 `open && !phaseCollapsed[...]` —— 双端各拼一份正是「要点两下」那类分叉的温床。
  const open = collapsible ? cardState.open : true;
  const agentOpen = cardState.agentOpen;
  // 说明揭示态：**瞬态 UI 用本地态**（与展开偏好相反 —— 那是跨卸载要保留的用户选择，故进
  // 共享 store；说明是「看一眼就关」的浮层，契约 306「瞬态 UI 反馈禁持久化」同精神）。
  const [descOpen, setDescOpen] = useState(false);
  const overlay = useRemoteStore((s) =>
    sessionId ? s.taskProgressByKey?.[taskProgressKey(sessionId, msg.id)] : undefined,
  );
  // 在途判据与状态语义一律走共享访问器：叠加层（session.taskProgress 300ms 增量推送）与
  // 主消息同步按单调进度合并，不因 refetch 竞态回退（契约 202/206）。
  const { status: wfStatus, workflow: wf, active } = resolveEffectiveWorkflowState({
    msgStatus: msg.status,
    workflow: msg.workflow,
    overlay,
  });
  const statusTone = workflowStatusTone(wfStatus);
  const phases = wf?.phases ?? [];
  // 成员数与「实际会渲染的阶段数」只有共享件一份归一：端内各写 `?? 求和` + `Math.max`
  // 时，任一端改一处就会让空态、卡头计数与失败原因块对「这张卡有没有成员」给出不同结论
  // —— Claude 预建 `{ title, agents: [] }` 的空阶段正是这种分叉的入口。
  const { agentsTotal, memberCount, phaseCount } = workflowMemberTally({
    agentsTotal: wf?.agentsTotal,
    phases,
  });
  const agentsDone =
    wf?.agentsDone ??
    phases.reduce(
      (n, p) => n + p.agents.filter((a) => a.state === 'done' || a.state === 'failed' || a.state === 'cancelled').length,
      0,
    );
  const usage = wf?.usage;
  // 工作流说明（脚本 meta.description / 调用入参 description）：**按需揭示的正文，绝不常驻
  // 卡面**（用户 2026-10-09 裁定「不适合显示」，点按 ⓘ 就地展开；触屏无 hover，见契约 346）。
  // 空白串按缺席处理 —— 不渲染触发器、不空占位。判空与显示**共用同一份 trim 结果**：只判空
  // 不 trim，则 `"  hello\n"` 这类合法非空白串会把首尾空白/空行带进 `whitespace-pre-wrap` 揭示条。
  const descText = wf?.description?.trim() || undefined;
  /** 揭示条 id（`aria-controls` 指向它）。按消息 id 派生 —— 同会话内消息 id 唯一。 */
  const wfDescId = `wf-desc-${msg.id}`;
  // 卡头/阶段行计数口径（契约 206 单一真源，与桌面 100% 同源）：**运行态出进度、终态出结局
  // 分解** —— 判据与文案选择全在 `@shared/workflowOutcome`。修复前的计数恒为
  // `{已落地}/{总数}`，而「已落地」把 failed/cancelled 一并计入分子 ⇒ run 结束时失败成员照样
  // 进分子，卡头 `41/41` 与「已完成」并排读出来就是「41 个全成功」（用户 2026-10-07 报障）。
  const summary = workflowSummaryRender({ active, agentsDone, agentsTotal, phases });
  // 失败视图：清洗 `<tool_use_error>`、识别引擎内部兜底串、error 回落 summary、
  // 同文摘要去重与卡头点击意图全部在共享件里判一次；端内不得再读 `wf.error/summary`。
  const failure = workflowFailureView({
    status: wfStatus,
    error: wf?.error,
    summary: wf?.summary,
    memberCount,
  });
  const reasonText = failure.text || t(WORKFLOW_FAILURE_MISSING_KEY);
  // 箭头 / aria-expanded 必须反映**此刻真正生效的展开态**：失败原因与 step 列表是两个
  // 不同的可见性来源，各写一份就会出现「箭头朝下但内容是收起的」。
  const headerExpanded = isWorkflowHeaderExpanded(cardState, failure.headerIntent);

  /** 结局分解 → 文案（`成功 39 · 失败 2`）。段序与键名由共享件定，此处只做拼接。 */
  const outcomeText = (segments: readonly WorkflowOutcomeSegment[]): string =>
    segments.map((s) => t(WORKFLOW_OUTCOME_KEYS[s.outcome], { n: s.count })).join(' · ');

  /** 计数计划 → 文案（卡头与阶段行同一渲染口径，避免两处各写一份分流）。 */
  const countText = (render: WorkflowSummaryRender): string => {
    if (render.kind === 'progress') return `${render.done}/${render.total}`;
    if (render.kind === 'outcome') return outcomeText(render.segments);
    return t('workflowAgents', { n: render.total });
  };

  /** 卡头胶囊（窄屏只留计数：进度态 `done/total` 分母已含子代理总数，不再重复追加「N 个子代理」）。 */
  const headerCount = countText(summary);

  /** 阶段行计数（同一口径）：运行态 `2/3`、终态该阶段结局分解。 */
  const phaseCountText = (phase: RemoteWorkflowPhaseView): string => countText(workflowSummaryRender({
    active,
    agentsDone: phase.agents.filter((a) => a.state === 'done' || a.state === 'failed' || a.state === 'cancelled').length,
    agentsTotal: phase.agents.length,
    phases: [phase],
  }));
  // 运行态不出文字（星轨即信号，见卡头注释），故本式只在终态被求值。
  // 状态词由共享件给键：proposed 是「排队中」而不是旧三元的「已完成」。
  const statusText = t(workflowStatusLabelKey(wfStatus));
  // 1s 走针（契约 273 / 双端同构）：仅运行态挂定时器、终态不跑，卸载清理；Hook 无条件顶层。
  // 与桌面 WorkflowCard 同口径 —— 引擎只在 workflow_agent 帧到达时刷新时间戳，帧间会冻结
  // （用户报障「时间怎么是跳变的」）。run 起点取 msg.createdAt（落库字段，重挂载后仍在）。
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  const runBaseMs = msg.createdAt;
  // 运行态本地走针读数缓存（引擎累计值与本机墙钟取大）。终态沿用最后一次运行读数而非回落
  // 裸引擎值 —— 引擎累计值只在帧到达时刷新、可能落后墙钟，回落会让终态瞬间向后小跳
  // （评审逮出）。冷启动直开已完成卡时该 ref 恒 0，自然回落引擎值。（与桌面同口径）
  const liveMsRef = useRef(0);
  if (active) liveMsRef.current = Math.max(usage?.durationMs ?? 0, nowTick - runBaseMs);
  // 子代理执行过程：按 (msg.id, agentId) 经 RPC 按需拉取，复用 SubagentTranscriptSheet（契约 150）。
  // 运行中 3s 轮询（转录文件流式追加），成员或 run 任一终态即停表；**拉取异常（unavailable）
  // 不再续排** —— 永久性失败（如守卫拒绝）会让轮询每 3s 必败空转，关掉抽屉重开即可重试。
  // 泳道（赛马角色会话）经 `useWorkflowTranscriptFetcher` 覆盖走 race.workflowTranscript。
  const [execAgent, setExecAgent] = useState<{ id: string; label: string } | null>(null);
  const toggleAgent = useCallback((agentId: string, nextOpen: boolean): void => {
    haptics.impact('light');
    setWorkflowAgentOpen(cardKey, agentId, nextOpen);
  }, [cardKey]);
  const openExecAgent = useCallback((id: string, label: string): void => {
    haptics.impact('light');
    setExecAgent({ id, label });
  }, []);
  const laneWfFetch = useWorkflowTranscriptFetcher();
  const viewingAgent = execAgent
    ? phases.flatMap((p) => p.agents).find((a) => a.id === execAgent.id)
    : undefined;
  const execAgentState = viewingAgent?.state;
  const execStateRef = useRef<string | undefined>(undefined);
  execStateRef.current = execAgentState;
  const runActiveRef = useRef(false);
  runActiveRef.current = active;
  const wfWakeSig = execAgent
    ? `${wfStatus}|${phases.length}|${execAgentState ?? ''}|${viewingAgent?.toolCalls ?? ''}|${viewingAgent?.lastProgressAt ?? ''}|${viewingAgent?.lastToolName ?? ''}|${viewingAgent?.lastToolSummary ?? ''}`
    : undefined;
  const execView = useTranscriptSheetPoll({
    enabled: !!execAgent,
    targetId: execAgent?.id,
    sessionId,
    messageId: msg.id,
    laneFetcher: laneWfFetch,
    isLive: () => runActiveRef.current && (execStateRef.current === 'running' || execStateRef.current === 'queued'),
    fingerprintOf: (r) => r.entries.at(-1)?.seq,
    wakeSignal: wfWakeSig,
  });
  // 底缘扫描线门禁（契约 300，与 TaskCard 的 showSweep 同范式）：仅**运行态且卡头下方确有
  // 分行内容**时才挂；终态一律不挂，防误导「仍在运行」。阶段行只在 `memberCount > 0` 时渲染
  // （`phaseCount` 即实际渲染的阶段数），0 成员时预建空阶段不产下行，故不得再用
  // `phases.length` 把扫描线挂住；旧注释说「阶段行随 hasPhases 恒渲染」已失真。
  const hasPhases = phaseCount > 0;
  const hasUsageStats = !!usage && (usage.totalTokens > 0 || usage.toolUses > 0 || usage.durationMs > 0 || liveMsRef.current > 0);
  // 统计行**只承载读数**（说明触发器已上提到卡头，见卡头条注释）：有读数才渲染该行，
  // 零读数整行不渲染 —— 用户 2026-10-12 实拍报障「第二行信息为何是空的，只有后面一个
  // 信息图标」：DSH 的 run 用量只在 run-end 补读，运行中的卡「有说明、零读数」是常态，
  // ⓘ 挂在统计行上就会让这行只剩右端一个图标。扫描线门禁（契约 300）同源。
  const hasMetaRow = hasUsageStats;
  const hasBottomContent = open || hasPhases || hasMetaRow;
  const showSweep = active && hasBottomContent;

  return (
    <div
      data-workflow-card="1"
      className={`overflow-hidden rounded-xl border transition-all duration-200 ${
        active
          ? 'border-accent/30 bg-bg-panel shadow-[0_2px_12px_rgba(212,168,83,0.06)]'
          : 'border-line bg-bg-panel/60'
      }`}
    >
      {/* 卡头行 = 折叠开关（左，占满剩余宽度）+ 说明触发器（右，**兄弟节点**）+ 展开箭头。
          ⓘ 放这里而不是统计行里：统计行是「有读数才有」的行，把触发器挂在它上面，会让
          「有说明、零读数」（DSH 的 run 用量只在 run-end 补读，运行中的卡恒为此态）多出
          一条只有 ⓘ 的空行 —— 用户 2026-10-12 实拍报障「第二行信息为何是空的，只有后面
          一个信息图标」。触屏热区 28px（`h-7 w-7`，契约 296/346）不变，只换挂载位。 */}
      <div className={`flex w-full items-center gap-0.5 px-2.5 ${showSweep ? 'card-sweep' : ''}`}>
        <button
          type="button"
          data-workflow-header="1"
          disabled={!collapsible || failure.headerIntent === 'none'}
          onClick={() => {
            // 禁用的卡头不再发触觉：没有可兑现的意图却震动一下，等于告诉用户「有反应」。
            if (!collapsible || failure.headerIntent === 'none') return;

            haptics.impact('light');
            toggleWorkflowCardHeader(cardKey, failure.headerIntent);
          }}
          aria-expanded={!collapsible || failure.headerIntent === 'none' ? undefined : headerExpanded}
          className="flex min-w-0 flex-1 items-center gap-2.5 px-1 py-2.5 text-left disabled:cursor-default"
        >
          {/* 左侧 24px 复合圆片 + 金色引力星轨与公转星芒（与 TaskCard 100% 同构，契约 29） */}
          <span
            className={`relative flex h-6 w-6 shrink-0 self-center items-center justify-center rounded-full transition-all duration-300 ${CARD_ICON_SLOT_CLASS[statusTone]}`}
            aria-hidden
          >
            <Infinity
              size={13}
              strokeWidth={2.2}
              className={CARD_ICON_CLASS[statusTone]}
            />
            {active && <AgentOrbitRing />}
          </span>
  
          {/* 标题与统计胶囊 */}
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <span className="truncate text-[13px] font-semibold text-ink leading-tight">
              {msg.title || t('workflowTask')}
            </span>
            <span className="shrink-0 rounded-full bg-bg-active/70 px-1.5 py-0.5 text-[9.5px] font-mono text-ink-faint tabular-nums">
              {headerCount}
            </span>
          </div>

          {/* 终态状态文字。运行态不挂文字：左侧 24px 圆片已有金色引力星轨 + 公转星芒（契约 29），
              卡框金描边与底缘扫描线（契约 300）同为其在跑信号。终态无星轨，文字是唯一出口。 */}
          {!active && (
            <span data-workflow-status-badge="current" className={`shrink-0 text-[11.5px] ${CARD_STATUS_CLASS[statusTone]}`}>{statusText}</span>
          )}
        </button>

        {/* 说明触发器（ⓘ）：置于折叠箭头左侧，作为卡头辅助入口（用户裁决：info 按钮不得位于折叠箭头右侧）。
            触屏无 hover（契约 346），走点按就地展开。热区 28px（h-7 w-7，契约 296/346）。 */}
        {descText && (
          <button
            type="button"
            aria-label={t('workflowDescLabel')}
            aria-expanded={descOpen}
            aria-controls={wfDescId}
            onClick={() => {
              haptics.impact('light');
              setDescOpen((v) => !v);
            }}
            className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-xl transition-colors active:opacity-70 ${descOpen ? 'text-accent' : 'text-ink-faint/70'}`}
          >
            <Ic name="info" size={12} />
          </button>
        )}

        {/* 展开/折叠箭头（行尾终极操作，置于最右端）：与卡头共用同一意图迁移。
            箭头方向取「此刻真正生效的展开态」；没有可兑现意图（`headerIntent === 'none'`）
            时不渲染箭头 —— 画一个点了不动的手柄比没有手柄更糟。 */}
        {collapsible && failure.headerIntent !== 'none' && (
          <button
            type="button"
            data-workflow-header-arrow="1"
            data-expanded={headerExpanded}
            onClick={() => {
              haptics.impact('light');
              toggleWorkflowCardHeader(cardKey, failure.headerIntent);
            }}
            aria-hidden="true"
            tabIndex={-1}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-xl text-ink-faint transition-colors active:opacity-70"
          >
            <Ic name={headerExpanded ? 'chevD' : 'chevR'} size={12} className="shrink-0" />
          </button>
        )}
      </div>

      {/* 失败原因块：位于卡头与 meta 行之间，**在 `max-h-[380px]` 内容滚动容器之外** ——
          失败原因不该随内容区一起滚走。中性底衬、无红框（契约 81）。
          0 成员与有成员共用同一块：前者是「为什么一个都没起来」的唯一答案。 */}
      {failure.show && (
        <div data-workflow-failure="1" className="border-t border-line/60 bg-bg-canvas/20 px-3 py-2">
          <div className="mb-1 flex items-center justify-between gap-2">
            <span className="flex min-w-0 items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-err">
              <CircleAlert size={10} aria-hidden />
              {t('workflowFailureReason')}
            </span>
            <div className="flex shrink-0 items-center gap-1">
              {failure.text && (
                <button
                  type="button"
                  aria-expanded={cardState.reasonOpen}
                  aria-controls={wfFailureId}
                  onClick={() => {
                    haptics.impact('light');
                    toggleWorkflowCardHeader(cardKey, 'reason');
                  }}
                  className="flex h-7 items-center rounded-lg px-2 text-[11px] text-ink-faint transition-colors active:bg-bg-hover"
                >
                  {cardState.reasonOpen ? t('collapse') : t('expand')}
                </button>
              )}
              {failure.text && (
                <button
                  type="button"
                  aria-label={t('workflowCopyReason')}
                  // 触觉只由 useCopyFeedback 发声（成功/失败各一次 notification）：
                  // 同一动作再叠 impact 是双震动、没有信息增量（契约 176 已由 Hook 兑现）。
                  onClick={() => void copy(failure.text, 'reason')}
                  className="flex h-7 w-7 items-center justify-center rounded-lg text-ink-faint transition-colors active:bg-bg-hover"
                >
                  <Ic
                    name={isCopied('reason') ? 'check' : 'copy'}
                    size={12}
                    className={isCopied('reason') ? 'text-ok' : undefined}
                  />
                </button>
              )}
            </div>
          </div>
          <div
            id={wfFailureId}
            data-workflow-failure-body="1"
            className={`whitespace-pre-wrap break-words text-[11.5px] leading-relaxed text-ink-soft ${
              cardState.reasonOpen ? 'max-h-[200px] overflow-y-auto scroll-quiet' : 'line-clamp-2'
            }`}
          >
            {reasonText}
          </div>
        </div>
      )}

      {/* 聚合用量行（**纯读数行**）：有读数才渲染、零读数整行不渲染。说明触发器不在这里
          （已在卡头，见卡头条注释）—— 它若挂本行，零读数时本行就只剩一个右端图标、
          读成一条空条（用户 2026-10-12 报障）。 */}
      {hasMetaRow && (
        <div
          data-meta-row
          className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-line/60 bg-bg-canvas/30 px-3 py-1.5 font-mono text-[10px] text-ink-faint"
        >
          {usage && usage.totalTokens > 0 && (
            <span className="flex items-center gap-1">
              <span className="text-[9px] uppercase font-sans text-ink-faint/70 tracking-wider">{t('workflowStatTokens')}</span>
              <span className="text-ink-soft tabular-nums">{fmtTokens(usage.totalTokens)}</span>
            </span>
          )}
          {usage && usage.toolUses > 0 && (
            <span className="flex items-center gap-1">
              <span className="text-[9px] uppercase font-sans text-ink-faint/70 tracking-wider">{t('workflowStatCalls')}</span>
              <span className="text-ink-soft tabular-nums">{fmtInt(usage.toolUses)}</span>
            </span>
          )}
          {usage && (usage.durationMs > 0 || liveMsRef.current > 0) && (
            <span className="flex items-center gap-1">
              <span className="text-[9px] uppercase font-sans text-ink-faint/70 tracking-wider">{t('workflowStatTime')}</span>
              <span className="text-ink-soft tabular-nums">
                {fmtDurationShort(
                  active ? liveMsRef.current : Math.max(usage.durationMs, liveMsRef.current),
                )}
              </span>
            </span>
          )}
        </div>
      )}

      {/* 说明揭示条：随 ⓘ 开合，紧贴统计行下方、内容区之外 —— 内容区有 `max-h-[380px]`
          滚动限高，说明放进去会被滚动裁掉。 */}
      {descText && descOpen && (
        <div
          id={wfDescId}
          className="border-t border-line/60 bg-bg-canvas/20 px-3 py-2 text-[11.5px] leading-relaxed text-ink-soft whitespace-pre-wrap"
        >
          {descText}
        </div>
      )}

      {/* 卡级折叠**只收起 step 列表** —— 用量行、阶段摘要行（阶段标题 + 计数）与底部结论
          摘要**恒在**。用户 2026-10-09 实测的卡就是这个形态（折叠态下箭头朝右、三行阶段
          摘要照样在屏上）。这同时是「一次点击一个意图」的前提：阶段行在折叠态下可点，
          否则「点阶段要点两下」根本无从发生。
          内容区滚动条走 `.scroll-quiet`（默认全透明、交互才淡显）。
          挂载 `.scrollbar-stable` 与 `scrollbarGutter: 'stable'` 常驻预留滚动条槽位（契约 96），
          杜绝展开子代理列表生成垂直滚动条时可用宽度突变导致右侧 0/4 等指标横向左移抖动。 */}
      <div
        className={`${
          collapsible
            ? 'max-h-[380px] overflow-y-auto scroll-quiet scrollbar-stable [scrollbar-gutter:stable]'
            : ''
        } border-t border-line/60 bg-bg-panel/40 pl-3 pr-2 py-2 space-y-2`}
        style={collapsible ? { scrollbarGutter: 'stable' } : undefined}
      >
        {memberCount === 0 && <div className="py-1 text-[11.5px] text-ink-faint">{t(workflowEmptyStateKey(wfStatus))}</div>}
        {/* 0 成员时连预建的空阶段头也不渲染：`Phase 1 0/0` 对用户是纯噪声，空态句已说明。 */}
        {phaseCount > 0 && phases.map((phase, phaseIdx) => {
          // 阶段多状态细分判据：
          // - isPhaseRunning：活跃卡中存在 running 子代理，折叠态与展开态均由金边/微背景/BrandSpinner 强显
          // - isPhaseFailed：存在失败子代理且无重跑中成员（终态或阻断态）
          // - isPhaseDone：全部子代理完成且无失败、无取消（契约 374：图形信号由 CircleCheck 承担，仅全成功出绿对号）
          // - isPhaseEmpty：预置步骤但尚未注入任何子代理（如 0/0 阶段）
          const totalAgents = phase.agents.length;
          const runningAgents = phase.agents.filter((a) => a.state === 'running').length;
          const doneAgents = phase.agents.filter((a) => a.state === 'done').length;
          const failedAgents = phase.agents.filter((a) => a.state === 'failed').length;

          const isPhaseRunning = active && runningAgents > 0;
          const isPhaseFailed = failedAgents > 0 && !isPhaseRunning;
          const isPhaseDone = totalAgents > 0 && doneAgents === totalAgents;
          const isPhaseEmpty = totalAgents === 0;

          // 箭头与 aria 反映**此刻是否真的看得见**（卡级折叠 ∧ 阶段折叠，契约 385）
          const phaseVisible = isWorkflowPhaseVisible(cardKey, phase.title);
          return (
            <div key={phase.title} className={phaseIdx > 0 ? "pt-2 space-y-1" : "space-y-1"}>
              {/* 阶段标题行（克制极简 Section Header）：
                  左缘零缩进（与子代理图标槽严格同列垂线对齐，杜绝 Step 反向缩进问题）；
                  去整行背景色与边框（契约 2 去嵌套框）；去冗余的「步骤 N」文本 Tag；
                  在途信号完全收敛于右侧胶囊（BrandSpinner 动效 + 计数），折叠态一目了然且版面通透克制。 */}
              <button
                type="button"
                onClick={() => {
                  haptics.impact('light');
                  toggleWorkflowPhase(cardKey, phase.title);
                }}
                aria-expanded={phaseVisible}
                className="group/phase flex w-full items-center gap-2 py-1.5 text-left transition-opacity active:opacity-70 select-none"
              >
                <span
                  className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center self-center transition-colors ${
                    isPhaseRunning ? 'text-accent' : isPhaseFailed ? 'text-err' : 'text-ink-faint'
                  }`}
                >
                  <Ic name={phaseVisible ? 'chevD' : 'chevR'} size={11} />
                </span>
                <span
                  className={`min-w-0 flex-1 truncate text-[12px] font-semibold ${
                    isPhaseRunning
                      ? 'text-ink'
                      : isPhaseFailed
                        ? 'text-err'
                        : isPhaseEmpty
                          ? 'text-ink-faint/70'
                          : 'text-ink-soft'
                  }`}
                >
                  {phase.title}
                </span>
                <span
                  className={`shrink-0 flex items-center gap-1.5 text-[10px] font-mono tabular-nums rounded px-2 py-0.5 transition-colors ${
                    isPhaseRunning
                      ? 'bg-accent/15 border border-accent/25 text-accent font-semibold'
                      : isPhaseFailed
                        ? 'bg-err/10 border border-err/20 text-err font-medium'
                        : isPhaseDone
                          ? 'bg-bg-active/70 text-ink-soft'
                          : 'bg-bg-active/40 text-ink-faint/60'
                  }`}
                >
                  {isPhaseRunning && (
                    <BrandSpinner size={10} className="text-accent shrink-0" />
                  )}
                  {isPhaseDone && (
                    <CircleCheck size={10} className="text-ok/80 shrink-0" />
                  )}
                  {isPhaseFailed && (
                    <CircleAlert size={10} className="text-err shrink-0" />
                  )}
                  <span>{phaseCountText(phase)}</span>
                </span>
              </button>

              {/* 成员行与阶段箭头、内容区同轴；不占布局的额外缩进。 */}
              <Collapsible open={phaseVisible}>
                <div className="space-y-1 pt-0.5 pb-1">
                  {phase.agents.map((agent) => (
                    <WorkflowAgentRow
                      key={agent.id}
                      agent={agent}
                      active={active}
                      nowTick={active && agent.state === 'running' ? nowTick : 0}
                      open={!!agentOpen[agent.id]}
                      onToggle={toggleAgent}
                      onOpenProcess={openExecAgent}
                    />
                  ))}
                </div>
              </Collapsible>
              </div>
            );
          })}

        {/* 底部工作流全局结论/摘要卡片：与用户实测通过的形态一致 —— 它仍随卡级折叠收起
            （长正文属明细；恒可见的是阶段标题与计数，不是结论全文）。
            正文只读共享清洗后的 `summaryText`：同文摘要与引擎内部兜底串已在共享层清空，
            这里不再直接读 `wf.summary`（否则失败原因会在同屏出现两遍）。 */}
        {open && failure.summaryText && (
          <div data-workflow-summary="1" className="mt-2 rounded-2xl border border-line/50 bg-bg-canvas/40 p-2">
            <div className="mb-1 text-[9.5px] font-semibold uppercase tracking-wider text-ink-faint">
              {t('subagentResult')}
            </div>
            <div className="max-h-60 overflow-y-auto scroll-quiet whitespace-pre-wrap font-sans text-[11.5px] leading-relaxed text-ink-soft">
              {failure.summaryText}
            </div>
          </div>
        )}
      </div>

      {/* 子代理执行过程（复用 SubagentTranscriptSheet，契约 150）：读盘按需、运行中 3s 轮询。
          降级说明（缺失/不可得/超限）传进抽屉内如实呈现（契约 225），勿只留空态。
          closed 按「被查看 agent 自己的状态 ∧ run 未终态」判定 —— 整场还在跑而该 agent 已
          结束时，一份已完结的转录不该被当「未封闭」处理；反向 agent 卡在 running 而 run
          已终态时同样收折（与桌面大窗同口径）。 */}
      <SubagentTranscriptSheet
        open={execAgent != null}
        title={execAgent?.label ?? ''}
        onClose={() => setExecAgent(null)}
        entries={execView?.entries ?? []}
        closed={!active || (execAgentState !== undefined && execAgentState !== 'running' && execAgentState !== 'queued')}
        taskPrompt={execView?.taskPrompt}
        notice={
          execView?.missing
            ? t('workflowProcessMissing')
            : execView?.unavailable
              ? t('workflowProcessUnavailable')
              : execView?.tooLarge
                ? t('workflowProcessTooLarge')
                : undefined
        }
      />
    </div>
  );
}

/** 独立工具分派（桌面 ToolCallItem 手机口径）：分派类别与叶子卡统一收口在
 *  `./ToolLeafCards`；此处注入 WorkflowCard / TaskCard 两张含转录下钻的卡片槽位。 */
export function ToolStandalone({ msg }: { msg: ToolCallMsg }): JSX.Element {
  return (
    <ToolStandaloneView
      msg={msg}
      renderTask={(m) => <TaskCard msg={m} />}
      renderWorkflow={(m) => <WorkflowCard msg={m} />}
    />
  );
}

/** 稳定引用的 tool_call 渲染器，供主对话 / SideChat / 赛马泳道传入 StreamRenderContext。 */
export const renderToolStandalone = (msg: ToolCallMsg): JSX.Element => <ToolStandalone msg={msg} />;

/** 四角星芒路径：中心点 + 四个尖角（凹菱形）。 */
// 轨道小星 path 已下沉 @shared/starGlyphs（与桌面/手机 PlanetOrbit 同一份）。

export { SubagentStats };

/** 子代理任务卡（TaskCard 移动端高科技感重塑）：
 *  左侧星环公转 Loading + 纯净宽标题 + 模型 Badge + 在途进度行 + 过程流（Process Events）+
 *  性能指标（Stats）+ 结果摘要（Summary）。执行中去 Delegating/免审批，完成态收敛无 Done。 */
function TaskCard({ msg }: { msg: ToolCallMsg }): JSX.Element {
  const t = useT();
  const sessionId = useSessionId();
  const [open, setOpen] = useState(false);
  const [sheet, setSheet] = useState(false);
  const overlay = useRemoteStore((s) =>
    sessionId ? s.taskProgressByKey?.[taskProgressKey(sessionId, msg.id)] : undefined,
  );
  const { body, loading: bodyLoading, ensure: ensureBody } = useMessageBody(msg);
  const taskView = msg.task;
  const effective = resolveEffectiveTaskState({
    msgStatus: msg.status,
    taskView,
    bodyProgress: body?.progress,
    overlay,
  });
  const active = effective.active;
  const failed = effective.status === 'failed';
  const canceled = effective.status === 'canceled';
  const sub = taskView?.subagent;
  // 运行中子代理的单独停止：能力由数据在场判定（卡上有引擎侧 ids），不按引擎名
  // 硬编码；前台/后台都显示（OMP 的 cancel_subagent 支持任意运行中成员，且不打断
  // 主回合）。批量卡聚合多个 id → 一次全停。
  const subagentIds = sub?.ids ?? [];
  const canCancel = active && subagentIds.length > 0;
  const [cancelBusy, setCancelBusy] = useState(false);
  const [cancelRequested, setCancelRequested] = useState(false);
  useEffect(() => {
    if (!active) setCancelRequested(false);
  }, [active]);
  useEffect(() => {
    if (!cancelRequested) return;
    const timer = setTimeout(() => {
      setCancelRequested(false);
      useRemoteStore.getState().showToast(t('subagentCancelPending'));
    }, 12_000);
    return () => clearTimeout(timer);
  }, [cancelRequested, t]);
  const handleCancel = async (): Promise<void> => {
    if (cancelBusy || subagentIds.length === 0) return;
    setCancelBusy(true);
    try {
      // 超时跟 `rpc/client.ts` 的覆盖表同值：主进程对每个 id 最多等引擎 60s，
      // 客户端先超时会把「其实已停」误报成失败（65s = 主进程 60s + 余量）。
      const r = (await client.call(
        'session.cancelSubagents',
        { sessionId, subagentIds },
        65_000,
      )) as { cancelled?: number; noop?: number; failed?: number } | undefined;
      const cancelled = r?.cancelled ?? 0;
      const noop = r?.noop ?? 0;
      const failed = r?.failed ?? 0;
      if (cancelled > 0) {
        setCancelRequested(true);
        // 部分失败不能静默：用户需要知道有 id 没停成（否则以为全停了）。
        useRemoteStore
          .getState()
          .showToast(failed > 0 ? t('subagentCancelPartial', { n: failed }) : t('subagentCancelSent'));
      } else if (noop > 0) {
        useRemoteStore.getState().showToast(t('subagentCancelAlreadyDone'));
      } else {
        useRemoteStore.getState().showToast(t('subagentCancelFailed'));
      }
    } catch {
      useRemoteStore.getState().showToast(t('subagentCancelFailed'));
    } finally {
      setCancelBusy(false);
    }
  };
  // 后台任务等待卡：引擎「等后台任务」调用因带 progress 行而套用本卡外观，
  // 但它不是子代理 —— 卡头换沙漏且不显子代理星环（见 content.bgWait 契约）。
  const wait = taskView?.wait === true;
  // 执行态微标（唯一判据在 @shared/taskExecBadge，与桌面共用同一份源码）：运行中才有标；
  // 结束一律清标、不留痕（用户裁定 2026-09-22）；detached = 引擎无逐任务终态事件。
  // 词面刻意不写「运行中」—— 本标只在运行期出现，运行态已由卡头星轨公转 + 底缘
  // card-sweep 承载（badge 可见 ⟹ active && !wait ⟹ 动效必然在跑），文案重复是冗余。
  const execBadge = taskExecBadge({ background: taskView?.background, tracking: taskView?.bgTracking, wait }, active ? 'running' : 'settled');
  // 子代理模型调用重试微标（claude tool_progress.subagent_retry）：中性色，仅运行期显示
  // —— 重试是瞬时状态，不是失败（不借用错误色，契约 81）。
  const retryBadge = active ? msg.retry : undefined;
  const modelBadge = sub?.modelsUsed?.length ? sub.modelsUsed.join('→') : sub?.model;
  // 推断模型（引擎未回报实际值，如 codex 未指定模型的 fork）：以 ≈ 前缀 + 弱化色与权威值
  // 区分渲染，title 挂解释（手机端无 Tooltip 基件，原生 title 属移动端独立口径）——
  // 绝不与引擎自报值同形（防「看着像实测」的静默误导，与桌面 TaskCard 同口径）。
  // 推断值两种依据：inherited（跟随主模型）/ configured（按本应用为该角色配的模型）。
  const inferredSource = !sub?.modelsUsed?.length && modelBadge ? sub?.modelSource : undefined;
  const modelInferred = inferredSource === 'inherited' || inferredSource === 'configured';

  // 「我配的 → 实际跑的」对账（与桌面同口径，紧凑单行，中性呈现）：配置被改写时同屏两个取值。
  const modelDrift = !!modelBadge && !sub?.modelsUsed?.length && sub?.drift === true && !!sub?.configured;
  // 卡标题已带类别名（派发描述常以类别开头）时不再重复渲染类别徽标。
  const roleBadge = subagentRoleBadge(sub?.agentType, msg.title);
  const stats = sub?.stats;
  // 引擎没给用量：终态卡展开区如实说明（与桌面同键同文案）；派发回执卡不挂。
  const statsMissing = !!sub && !taskView?.receipt && !active && !stats;
  // 结果段标签：preview 来源（wait 快照只给 `<preview>`）如实标「结果预览」，
  // 避免把截断预览当全文；全文在成员转录里。
  const resultLabel = taskView?.receipt
    ? t('subagentReceipt')
    : active
      ? t('subagentBrief')
      : sub?.resultSource === 'preview'
        ? t('subagentResultPreview')
        : t('subagentResult');
  const progressLine = effective.progressLine;
  const activity = effective.activity;
  const events = taskView?.progress?.events ?? body?.progress?.events ?? [];
  const transcript = effective.transcript;
  const tail = taskView?.progress?.tail ?? body?.progress?.tail;
  const summary = msg.detail;
  const laneWfFetch = useWorkflowTranscriptFetcher();
  const legacyMembers = effective.transcriptIds ?? [];
  const legacyBatch = legacyMembers.length > 1;
  const [selectedMemberId, setSelectedMemberId] = useState<string | undefined>(undefined);
  const taskTranscriptId = legacyBatch ? (selectedMemberId ?? legacyMembers[0]) : legacyMembers[0];
  const badges = legacyBadgeVisibility({ legacyBatch, role: roleBadge, model: modelBadge, retry: retryBadge, execBadge });
  const taskActiveRef = useRef(false);
  taskActiveRef.current = active;
  const tailTx = transcript.at(-1);
  const taskWakeSig = `${effective.status}|${sub?.runEpoch ?? ''}|${transcript.length}|${tailTx?.seq ?? ''}|${tailTx?.text?.length ?? ''}|${tailTx?.output?.length ?? ''}|${tailTx?.streaming ? '1' : '0'}|${progressLine ?? ''}`;
  const taskExecView = useTranscriptSheetPoll({
    enabled: sheet && !!taskTranscriptId,
    targetId: taskTranscriptId,
    sessionId,
    messageId: msg.id,
    laneFetcher: laneWfFetch,
    isLive: () => taskActiveRef.current,
    fingerprintOf: (r) => r.nextByte ?? r.entries.at(-1)?.seq,
    wakeSignal: taskWakeSig,
  });
  // 完整历史非空才覆盖 live；拉取失败时不能把仍在更新的 live 窗口换成空白。
  const fullTaskEntries = taskExecView?.entries?.length ? taskExecView.entries : undefined;
  const taskNotice = taskTranscriptNotice({
    hasTarget: taskTranscriptId !== undefined,
    view: taskExecView,
    hasFullEntries: fullTaskEntries !== undefined,
    hasLiveEntries: transcript.length > 0,
    legacyBatch,
    t,
  });
  // 任务书与卡内文本的关系（决定「任务」栏要不要、放哪）：
  //  ① 有派发任务书 → 它已以提问气泡呈现在流首，卡内同文本再渲染一遍纯属重复（KAP 的
  //     agent_call 就是这样：content.text = display.prompt）→ 不再要「任务」栏；
  //  ② 没有任务书（旧卡未捕获）→ 运行中的 text 就是任务书本身 → 用带标签的「任务」栏
  //     承载，且必须排在最前（此前它被当状态摘要排在过程流之后，读起来像任务卡跑到了后面）。
  const briefInBubble = !!taskView?.taskPrompt;
  const briefOnly = !!summary && !taskView?.receipt && (briefInBubble ? summary === taskView.taskPrompt : active);
  // 结果摘要段是否渲染：唯一判据在 `@shared/subagentTranscript` 的
  // `shouldRenderSubagentResult`（卡内 / 大窗 / 宿主三处同源）。卡内额外保留
  // `briefOnly`：没有任务书的旧卡，运行中的 `text` 就是任务书本身，不当作结果摘要。
  // 用已合并 `body` 的 `transcript`：卡内与抽屉同源，不会「抽屉抑制、卡内没抑制」。
  const showResult = shouldRenderSubagentResult({
    summary,
    taskPrompt: taskView?.taskPrompt,
    entries: transcript,
    receipt: taskView?.receipt,
  });
  const hasDetail = legacyBatch || !!(events.length || tail?.length || summary || stats || transcript.length || taskView?.taskPrompt
    || taskView?.taskPromptMissing || taskView?.bgTracking === 'detached' || taskView?.bgFallbackSettled || statsMissing
    // 过程流未随帧时同样要可展开（点按取回后才有内容）。
    || taskView?.eventsDeferred || taskView?.tailDeferred || taskView?.transcriptDeferred);
  // fetch-then-open：**未随帧的字段**还没到手时才先取回、再打开（避免展开区二次长高）。
  // 注意不能只看「卡里有没有内容」—— task 卡的 summary（detail）恒内联，若把它算作
  // 「已就位」，一张只 defer 了 transcript 的卡会直接展开成空的（正文永远不取回）。
  const deferredMissing =
    (!!taskView?.eventsDeferred && events.length === 0) ||
    (!!taskView?.tailDeferred && !tail?.length) ||
    (!!taskView?.transcriptDeferred && effective.rawTranscriptLen === 0);
  const openWithBody = (): void => {
    if (open || !deferredMissing) {
      setOpen(!open);
      return;
    }
    void ensureBody().then((ok) => {
      if (ok) setOpen(true);
    });
  };
  const openSheet = (): void => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    // 放大抽屉要展示过程流：未随帧时先取回，到位再开（抽屉内容一次性就位，无二次布局）。
    if (deferredMissing) {
      void ensureBody().then((ok) => {
        if (ok) setSheet(true);
      });
      return;
    }
    setSheet(true);
  };
  // 底部流光（card-sweep）：仅在卡片分行（下方有在途执行行 progressLine，或已展开详情）时
  // 充当卡头与下方内容的分割流动金线；单行紧凑态无下方行时不挂，避免底边框重叠重影。
  const hasBottomContent = !!progressLine || !!activity || (open && hasDetail);
  const showSweep = active && hasBottomContent;
  // 拆卡（有 runEpoch）但尚无真实 transcript id（receipt 卡或 ack 只给占位 id）：
  // ⤢ 不得打开空抽屉；旧卡（无 runEpoch）即使只有任务书也保留放大入口（原有行为）。
  const hasZoom = !(sub?.runEpoch !== undefined && legacyMembers.length === 0)
    && (transcript.length > 0 || !!taskView?.taskPrompt || taskView?.transcriptDeferred
      || taskView?.eventsDeferred || taskView?.tailDeferred);

  return (
    <div
      className={`overflow-hidden rounded-xl border transition-all duration-200 ${
        active
          ? 'border-accent/30 bg-bg-panel shadow-[0_2px_12px_rgba(212,168,83,0.06)]'
          : 'border-line bg-bg-panel/60'
      }`}
    >
      {/* 头部行：整行按钮（点击展开/收起卡片）+ 右端放大按钮（点击直接进入全屏大抽屉）。
          card-sweep 底缘流动金线仅在分行时挂在满宽父容器上，保证光效完整流动至最右侧（含放大按钮下方）。
          `relative`：放大按钮**绝对定位于首行**（见下方注释），本容器是它的定位上下文。 */}
      <div className={`relative flex items-stretch ${showSweep ? 'card-sweep' : ''}`}>
      <button
        type="button"
        onClick={() => hasDetail && openWithBody()}
        className={`flex min-w-0 flex-1 items-center gap-2.5 px-3 py-2 text-left ${
          hasDetail ? '' : 'cursor-default'
        }`}
      >
        {/* 左侧图标：子代理卡为 Bot + 执行态微型金色星环公转绕转；
            等待卡为沙漏（等待中翻转、终态静止，都不套子代理星环）。 */}
        <span
          className={`relative flex h-6 w-6 shrink-0 self-center items-center justify-center rounded-full transition-all duration-300 ${
            active
              ? 'ring-1 ring-accent/35 bg-accent/10'
              : failed
                ? 'bg-err/10 text-err'
                : 'bg-bg-hover text-ink-faint'
          }`}
          aria-hidden
        >
          {/* 取回中把既有 24px 图标圈的内容换成 spinner（几何零变化）——
              卡头点按也会触发取数，中继链路下没有它就表现为「点了没反应→突然展开」。 */}
          {bodyLoading ? (
            <BrandSpinner size={12} color="var(--accent)" />
          ) : (
            <Ic name={wait ? 'hourglass' : 'bot'} size={12} className={wait && active ? 'hourglass-flip' : undefined} />
          )}
          {active && !wait && <AgentOrbitRing />}
        </span>
        {/* 标题（第一行独占空间）+ 自适应元数据（有角色/模型时出第二行，无则纯净单行）。
            对齐判据收在 taskCardLegacy.taskTitleAlignClass（几何细节见该函数 JSDoc）：
            有徽标行或 ⤢ 时顶对齐、标题行中心与 ⤢ 同轴（契约 381）；纯单行且无放大入口时
            卡内居中、与 24px 图标圈同心。 */}
        <div className={`min-w-0 flex-1 ${taskTitleAlignClass(badges.metadataRow, !!hasZoom)}`}>
          {/* `min-h-5`（20px 最小高）把标题行钉成定高带（与 Workflow 子代理行同款）：⤢ 的命中盒
              `top-0 h-8`（0..32px）+ `pt-1` ⇒ 内容盒 4..32，图标中心 18px 与标题行同心；
              下缘 32px 正好落在徽标行顶缘（8 + 20 + mt-1 4 = 32），故不占徽标行任何空间。
              **刻意用 `min-h-5` 而非 `h-5`**：字号或文本缩放把行盒顶高时行跟着长高（不再向
              `mt-1` 的 4px 间隙外溢），⤢ 中心只随增量上移半个 ⇒ 残差仍 ≤1px。`pr-4`（16px）+
              按钮 `px-3`（12px）= 28px，正好等于 ⤢ 命中盒宽：标题内容右缘与热区左缘严格齐平
              （残差 0px），标题绝不钻到图标底下。徽标行**不加**右让位，故贯穿到按钮内容右缘
              —— 这正是 ⤢ 上提换来的空间。 */}
          <div className={`flex min-h-5 items-center gap-1.5 ${hasZoom ? 'pr-4' : ''}`}>
            <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">
              {taskCardTitle({ members: legacyMembers, title: msg.title, fallbackTitle: t('subagentTask') })}
            </span>
            {failed ? (
              <span className="shrink-0 text-[11px] font-medium text-err">Failed</span>
            ) : canceled ? (
              <span className="shrink-0 text-[11px] text-ink-faint">Canceled</span>
            ) : null}
          </div>
          {badges.metadataRow && (
            /* 元数据行**恒为单行**（用户裁定 2026-09-24）：后台任务绝大多数没有类别徽标
               （实测全库 codex 217 / omp 150 / kimi 34 张后台卡的 agentType 全空），
               这条窄行只剩「模型 + 执行态微标」—— 一旦允许折行，微标就会被挤到第三行
               单独占一行（手机截图实证），白吃一行高度。改为模型名截断、微标与类别徽标
               恒完整可见（shrink-0）：状态指示绝不截断，长模型名才是可牺牲的那个。 */
            <div className="mt-1 flex items-center gap-1.5 font-mono text-[9.5px] text-ink-soft">
              {badges.role && (
                <span className="inline-flex shrink-0 items-center gap-1 rounded bg-bg-hover px-1.5 py-0.5">
                  {badges.role.icon} {badges.role.label}
                </span>
              )}
              {badges.model && (
                <span
                  className={'inline-flex min-w-0 shrink items-center rounded bg-bg-hover px-1.5 py-0.5'
                    + (modelInferred ? ' text-ink-faint' : '')}
                  title={modelDrift
                    ? t('subagentModelDriftTip', { configured: sub?.configured ?? '', actual: badges.model })
                    : modelInferred
                      ? t(inferredSource === 'configured' ? 'subagentModelConfiguredTip' : 'subagentModelInheritedTip')
                      : undefined}
                >
                  <span className="min-w-0 truncate">
                    {modelDrift ? `${sub?.configured} → ${badges.model}` : modelInferred ? `≈ ${badges.model}` : badges.model}
                  </span>
                </span>
              )}
              {badges.retry && (
                <span
                  data-badge="subagent-retry"
                  className="inline-flex shrink-0 items-center whitespace-nowrap rounded bg-bg-hover px-1.5 pt-px pb-[3px] font-sans text-ink-soft"
                >
                  retry {badges.retry.attempt}/{badges.retry.maxRetries}
                </span>
              )}
              {execBadge !== 'none' && (
                <span
                  data-badge="subagent-bg"
                  data-badge-kind={execBadge}
                  className={`inline-flex shrink-0 items-center whitespace-nowrap rounded px-1.5 pt-px pb-[3px] font-sans transition-colors ${
                    execBadge === 'bg-running'
                      ? 'bg-accent/10 text-accent ring-1 ring-inset ring-accent/25'
                      : 'bg-bg-hover text-ink-soft'
                  }`}
                  title={t(TASK_EXEC_BADGE_KEYS[execBadge].tip)}
                >
                  {t(TASK_EXEC_BADGE_KEYS[execBadge].label)}
                </span>
              )}
            </div>
          )}
        </div>
      </button>
      {/* 子代理过程流放大入口：右端唯一动作按钮，与展开解耦，点击打开全屏贴底大抽屉。
          **绝对定位于标题行**（不再纵向贯穿两行）：此前它是 `alignSelf: stretch` 的弹性子项，
          徽标行被它恒定吃掉约 33px（用户 2026-10-08 截图裁决「放大按钮提到标题那行水平对齐，
          不占用第二行空间。这样第二行的时间等可以往右放，给左侧的执行过程预览和模型名留出
          空间」）。与标题行水平对齐：卡头 py-2 8px + 标题行 `min-h-5` 20px ⇒ 行心 18px。
          **热区在「下缘不得越过徽标行顶缘（32px）」这条硬约束内取满**：命中盒 `top-0 h-8`
          （0..32px）再用 `pt-1` 把内容盒压回 4..32（28px）⇒ 图标中心 4 + 14 = 18px（与标题行
          残差 0.0px），命中盒却拿到 **28×32** 而不是只 28×28 —— 触控面积是「上提」的固有代价，
          能在约束内补回的必须补满。
          **必须是原生 `<button>`**（不是 `span[role=button]`）：原生按钮自带 Enter/Space 激活
          与 Space 的 `preventDefault`，根除「按空格既开抽屉又滚动消息列表」；手机端它与卡头
          按钮是**平级兄弟**，本就不必像桌面那样为躲嵌套而降级成 span（桌面形态见契约 381 注）。 */}
      {hasZoom && (
        <button
          type="button"
          aria-label={t('subagentExpand')}
          onClick={(e) => {
            e.stopPropagation();
            openSheet();
          }}
          className="absolute right-0 top-0 flex h-8 w-7 items-center justify-center pt-1 text-ink-faint active:text-ink"
        >
          {/* 取回中只替换既有 13px 图标的内容：不新增行/容器，几何零变化。 */}
          {bodyLoading ? <BrandSpinner size={13} color="var(--accent)" /> : <Ic name="maximize" size={13} />}
        </button>
      )}
      </div>
      {/* 在途实时指令行。上缘紧贴卡头 `card-sweep`（1px 金线）——再挂 `border-t` 就是
          「扫描线 + 分隔线」同位双线（与桌面同款缺陷，用户 2026-09-26 截图裁决）。
          行本身靠 `bg-bg-canvas/30` 底衬与卡头区分，不靠那条线。 */}
      {active && (progressLine || activity) && (
        <div className="flex items-center gap-2 bg-bg-canvas/30 px-3 py-1.5 font-mono text-[11px]">
          <span className="shrink-0 text-[10px] text-accent">✦</span>
          <span className="min-w-0 flex-1 truncate text-ink-soft">{progressLine}</span>
          {activity && <SubagentLivenessChip activity={activity} />}
        </div>
      )}

      {/* 展开的详情面板 */}
      <Collapsible open={open && hasDetail}>
        {legacyBatch ? (
          <>
            {/* 卡级诚实性说明保留（不是 last-writer 单成员字段）。 */}
            {taskView?.bgTracking === 'detached' && (
              <p className="px-3 pt-2 pb-2.5 text-[11px] leading-5 text-ink-faint">{t('subagentDetachedNote')}</p>
            )}
            {taskView?.bgFallbackSettled && (
              <p className="px-3 pt-2 pb-2.5 text-[11px] leading-5 text-ink-faint">{t('subagentFallbackSettled')}</p>
            )}
            <TaskLegacyMembers
              members={legacyMembers}
              active={active}
              onOpen={(memberId) => {
                setSelectedMemberId(memberId);
                setSheet(true);
              }}
            />
          </>
        ) : (
          <>
        {/* 「任务」栏（仅没有派发任务书气泡的旧卡需要）：排在最前 —— 它是这张卡的输入，
            不是结果。有气泡时不出此栏（同一份文本重复渲染）。 */}
        {briefOnly && !briefInBubble && (
          /* 任务书段：任务书自身**没有尺寸上限**（数据层 2026-09-23 已整体去截断，一条可到
             MB 级），就地平铺 = 全量 markdown 解析 + 挂载；超阈值默认收起（与桌面
             SubagentSection 同阈值同交互），展开仍是全文。 */
          <div className="border-t border-line/60 bg-bg-canvas/40 px-3 py-2.5">
            <div className="mb-1.5 text-[9.5px] font-semibold uppercase tracking-wider text-ink-faint">{t('subagentBrief')}</div>
            {/* 左缘口径与结果摘要段/手风琴/思考行同轴：`ml-[6px] border-l-2 pl-3.5`
                （旧实现裸 `border-l-2 pl-2.5` 无 `ml`，比同卡过程流缩进差 4px；
                2026-09-27 随结果摘要段一并统一）。 */}
            <div className="max-h-60 overflow-auto ml-[6px] border-l-2 border-accent/40 pl-3.5">
              <LongBodyMd text={summary!} />
            </div>
          </div>
        )}
        {/* 子代理自己的对话流：与主对话同一条渲染管线。有转录时以它为主视图 ——
            只有真实 transcript 存在才让旧 events 摘要行让位（任务书不算）。 */}
        {/* 无终态通道的卡：终态后微标已清，只有这句常驻说明留下"本应用并不知道它何时结束"的事实（与桌面同键）。 */}
        {taskView?.bgTracking === 'detached' && (
          <p className="px-3 pt-2 pb-2.5 text-[11px] leading-5 text-ink-faint">{t('subagentDetachedNote')}</p>
        )}
        {/* 兜底收尾（引擎自始至终没给终态）：与桌面同键同文案。 */}
        {taskView?.bgFallbackSettled && (
          <p className="px-3 pt-2 pb-2.5 text-[11px] leading-5 text-ink-faint">{t('subagentFallbackSettled')}</p>
        )}
        {statsMissing && (
          <p className="px-3 pt-2 pb-2.5 text-[11px] leading-5 text-ink-faint">{t('subagentStatsUnavailable')}</p>
        )}
        {/* 引擎未下发任务书：中性占位（与桌面同键同文案）。 */}
        {taskView?.taskPromptMissing && !taskView?.taskPrompt && (
          <p className="px-3 pt-2 pb-2.5 text-[11px] leading-5 text-ink-faint">{t('subagentTaskPromptMissing')}</p>
        )}
        {/* 过程区（stats + 转录）：**本区唯一入口线在此**，底色也在此 —— stats 与转录
            共用这一份 `bg-bg-canvas/30` 才读成一片（2026-09-27 分隔线收敛：旧实现
            stats 顶边 / 转录容器顶边各一条，加结果摘要顶边就是三根连排横线）。
            与下方旧卡分支**互斥**（那里是 `transcript.length === 0`）：只有 stats 而无
            转录的卡走下方旧面板，此处不含 `stats`，否则同一份用量会渲染两遍。
            无结果摘要段时补齐 pb-2.5 底部留白，消除转录视口直贴卡片底边缘（有摘要时
            由 SubagentResultSummary 自身的 py-2.5 承担，不重复叠加）。 */}
        {transcript.length > 0 || taskView?.taskPrompt ? (
          <div
            className={`border-t border-line/60 bg-bg-canvas/30 ${
              transcript.length > 0 && showResult && summary && !briefOnly ? '' : 'pb-2.5'
            }`}
          >
            {stats && (
              <div className="px-3 pt-2.5">
                <SubagentStats stats={stats} />
              </div>
            )}
            <SubagentTranscript entries={transcript} closed={!active} taskId={msg.id} taskPrompt={taskView?.taskPrompt} taskPromptTruncated={taskView?.taskPromptTruncated} />
            {/* 无转录时摘要由下方旧进度区展示，避免重复；任务书同文本的卡（isBriefOnly）
                由流首的任务书气泡呈现，不再在末尾重复一遍。 */}
            {transcript.length > 0 && showResult && summary && !briefOnly && (
              <SubagentResultSummary
                text={summary}
                label={resultLabel}
              />
            )}
          </div>
        ) : null}
        {/* 旧面板的**入口条件必须与块内实际会渲染的东西一致** —— 否则「条件为真、里面全被
            门控挡掉」就会留下一个空的 `border-t` + 底色条（用户看到一条无缘无故的横线与留白）。
            本次教训（2026-10-07）：回执行被共享判据隐藏后，`!!summary` 这一项
            仍然为真，于是本块照常渲染、里面却一行都没有。`briefOnly`（既有形态）同款，
            一并按「摘要真的会渲染」收紧。 */}
        {transcript.length === 0
          && (events.length > 0 || !!tail?.length || !!stats || (!!showResult && summary && !briefOnly)) && (
          <div className="space-y-2.5 border-t border-line/60 bg-bg-canvas/40 px-3 py-2.5 text-[11.5px]">
            {/* 性能指标（旧卡）：与有转录分支同款呈现，排在面板首位（AGENTS.md 契约 29）。
                条件里含 `stats` —— 只有 stats、没有 events/tail/summary 的卡也要出本面板。 */}
            {stats && <SubagentStats stats={stats} />}
            {/* 过程事件流 */}
            {events.length > 0 && (
              <div className="border-b border-line/60 pb-2">
                <div className="mb-1.5 text-[9.5px] font-semibold uppercase tracking-wider text-ink-faint">
                  {t('subagentProcess')}
                </div>
                <div className="space-y-1">
                  {events.map((e, i) => (
                    <div
                      key={i}
                      className={`flex gap-1.5 font-mono text-[11px] leading-4 ${
                        e.kind === 'tool_call' || e.kind === 'tool_result'
                          ? 'pl-2 text-ink-soft'
                          : 'text-ink-faint'
                      }`}
                    >
                      <span className="shrink-0 text-accent/70">
                        {e.kind === 'text' ? '·' : e.kind === 'think' ? '…' : e.kind === 'tool_call' ? '↳' : '↩'}
                      </span>
                      <span className="min-w-0 flex-1 break-words">
                        {e.title}
                        {e.detail ? ` — ${e.detail}` : ''}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* 尾部日志 */}
            {tail && tail.length > 0 && (
              <pre className="max-h-48 overflow-auto rounded-lg bg-bg-active/80 p-2 font-mono text-[10.5px] leading-4 text-ink-faint">
                {tail.join('\n')}
              </pre>
            )}

            {/* 结果摘要：与「有转录」分支同款（markdown + 左缘强调条）—— 该分支多为旧数据
                （无转录 = 过程流功能之前落盘的卡），样式与语义保持一致不留两套。
                是「任务」栏内容的卡（briefOnly）已在最前渲染，此处不再重复。 */}
            {showResult && summary && !briefOnly && (
              <SubagentResultSummary
                text={summary}
                label={resultLabel}
              />
            )}
          </div>
        )}
          </>
        )}
      </Collapsible>
      <SubagentTranscriptSheet
        open={sheet}
        {...taskSheetProps({
          members: legacyMembers,
          selected: selectedMemberId,
          title: msg.title,
          fallbackTitle: t('subagentTask'),
          cardTaskPrompt: taskView?.taskPrompt,
          cardTaskPromptTruncated: taskView?.taskPromptTruncated,
          summary,
          receipt: taskView?.receipt,
          fullEntries: fullTaskEntries,
          liveEntries: transcript,
          memberTaskPrompt: taskExecView?.taskPrompt,
        })}
        taskId={msg.id}
        name={legacyBatch ? undefined : sub?.name}
        closed={!active}
        canCancel={canCancel}
        cancelBusy={cancelBusy || cancelRequested}
        onCancel={() => void handleCancel()}
        onClose={() => setSheet(false)}
        notice={taskNotice}
      />
    </div>
  );
}

export { ActivityGroup } from './ActivityGroup';
export { PermissionWaitRow, QuestionRecordCard, TurnStats, WorkedForRow, useTurnTexts } from './TurnStats';

