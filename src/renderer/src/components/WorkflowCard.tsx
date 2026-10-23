/**
 * WorkflowCard — 动态工作流（Claude Code Workflow / DSH workflow）聚合卡。
 *
 * 一次 Workflow 工具调用下的大量子代理按 phase 分组展示，不再拆成几十张 TaskCard。
 *
 * 来源：`MessageItem.tsx` 的同名导出**逐字搬移**（设计 R16 / B9*），签名保持
 * `({ msg, sessionId })`，卡面 DOM 与行为零变化。
 *
 * 为什么落在组件层 `components/` 而不是 `components/stream/`：卡片点 ⤢ 必须调
 * `openExecTranscript`（单槽大窗目标），而设计 §3.5 / §4.3 把 `execTranscriptStore` /
 * `ExecTranscriptModalHost` 列为 stream 内核的**禁止依赖**（`test/streamKernel.imports.test.ts`
 * 会直接判红）。大窗宿主仍由消息流层的 `ExecTranscriptModalHost` 渲染，本卡只置目标
 * （契约 343）；把 store 拧成插槽会改原签名与卡内调用面，故优先逐字搬移。
 *
 * 三张 tone → className 表随卡片同源搬移：状态语义（tone / 活跃态 / 计数 / 失败视图 /
 * 展开偏好）全部来自 `@shared/workflow*` 共享件，端内只留样式映射。
 *
 * 逐字搬移的**唯一例外**：删掉原实现里从未被任何渲染或判据引用的 `queuedAgents` /
 * `isPhaseQueued` 两个死变量（纯计算、无副作用，卡面零变化）。理由：`lint-guard` 的存量
 * 基线按「路径|规则」记账，该违规原本挂在 `MessageItem.tsx` 名下；搬移后会被算成新文件的
 * **新违规**（棘轮只减不增），删死代码是唯一不扩基线文件改动面的解法。
 */

import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleAlert,
  CircleCheck,
  Copy,
  Info,
  Infinity as InfinityIcon,
  Maximize2,
} from 'lucide-react';

import type { UnifiedMessage, WorkflowPhaseView } from '@shared/types';
import { fmtDurationShort, fmtElapsed as fmtDuration, fmtInt, fmtTokens } from '@shared/format';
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
  isWorkflowStatusActive,
  workflowEmptyStateKey,
  workflowStatusLabelKey,
  workflowStatusTone,
  type WorkflowStatusTone,
} from '@shared/workflowStatus';
import { WORKFLOW_FAILURE_MISSING_KEY, workflowFailureView } from '@shared/workflowFailure';
import { workflowMemberTally } from '@shared/workflowMembers';
import { useCopyFeedback } from '../hooks/useCopyFeedback';
import { useT } from '../i18n';
import { openExecTranscript } from '../store/execTranscriptStore';
import { AgentOrbitRing } from './AgentOrbitRing';
import { RowIconSlot } from './RowIconSlot';
import { Collapsible } from './stream/leaves/Collapsible';
import { Tip } from './Tip';
import { BrandSpinner } from './brand';

/**
 * 工作流卡的 tone → className 表（样式留在端内，状态语义全部来自 `@shared/workflowStatus`）。
 * 卡片刻意只把 failed 染红：canceled 沿用既有的中性灰（与 Rail 的琥珀口径不同，属卡片既有视觉），
 * 所以这里按 tone 出类而不是再写 `msg.status === 'failed' ? …` —— 状态三元回抄就是双端分叉的起点。
 */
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

/** Claude Code Workflow / 动态工作流聚合卡：
 *  一次 Workflow 工具调用下的大量子代理按 phase 分组展示，不再拆成几十张 TaskCard。 */
export function WorkflowCard({ msg, sessionId }: { msg: Extract<UnifiedMessage, { kind: 'tool_call' }>; sessionId: string }): JSX.Element {
  const t = useT();
  // 展开态放**组件之外**（`@shared/workflowCardState`，双端同一份）：卡片是回合折叠的子树，
  // 子代理一终态 `foldFinishedTurns` 就把整条 tool_call 折进 `Worked for` 并**卸载**本卡 ——
  // 组件内 `useState` 会随卸载清零，用户展开后一折一展偏好就没了。键按会话 + 消息 id 隔离，
  // 流式新增 phase/agent 不挪动既有选择。
  const cardKey = workflowCardKey(sessionId, msg.id);
  const subscribe = useCallback(
    (listener: () => void) => subscribeWorkflowCardState(cardKey, listener),
    [cardKey],
  );
  const getSnapshot = useCallback((): WorkflowCardExpansion => getWorkflowCardState(cardKey), [cardKey]);
  const cardState = useSyncExternalStore(subscribe, getSnapshot);
  // 复制反馈与原因块的 `id` 都必须顶层无条件执行（契约 389）：本组件没有 early return，
  // 但仍放在既有 hooks 同区，避免将来加早退分支时踩到调度链表错位。
  // `useId` 而不是 `wf-failure-${msg.id}`：主消息流与大窗会同时挂载同一张卡，固定 id 会撞。
  const { isCopied, copy } = useCopyFeedback();
  const wfFailureId = useId();
  // 卡级折叠只收起 step 列表，阶段摘要行恒可见（阶段标题与计数永远在屏上）。
  // 阶段开合与可见性一律经共享谓词读取（`isWorkflowPhaseVisible` / `toggleWorkflowPhase`），
  // 端内不再自己拼 `open && !phaseCollapsed[...]` —— 双端各拼一份正是「要点两下」那类分叉的温床。
  const open = cardState.open;
  const agentOpen = cardState.agentOpen;
  // 说明揭示态：**瞬态 UI 用本地态**（与展开偏好相反 —— 那是跨卸载要保留的用户选择，故进
  // 共享 store；说明是「看一眼就关」的揭示条，契约 306「瞬态 UI 反馈禁持久化」同精神）。
  const [descOpen, setDescOpen] = useState(false);
  // 说明揭示条的「贴底同帧补偿」：展开动作发生在滚动容器内容中段，提交后内容
  // 高度增加会把下方 job_output 顶出视口；父级 ResizeObserver 虽会贴底，但它的
  // 回调晚于本次提交（部分 WebView 更会晚到下一帧），用户先看到 job_output 下坠、
  // 再看到整页上移。这里在点击瞬间记下「当时是否贴底」，并由 useLayoutEffect 在
  // DOM 提交后、绘制前同步补到新底部 —— 中间态不绘制（契约 201 同精神）。
  const wf = msg.content?.workflow;
  const active = isWorkflowStatusActive(msg.status);
  const phases = wf?.phases ?? [];
  // 成员数与「实际会渲染的阶段数」只有共享件一份归一：端内各写 `?? 求和` + `Math.max`
  // 时，任一端改一处就会让空态、卡头计数与失败原因块对「这张卡有没有成员」给出不同结论
  // —— Claude 预建 `{ title, agents: [] }` 的空阶段正是这种分叉的入口。
  const { agentsTotal, memberCount, phaseCount } = workflowMemberTally({
    agentsTotal: wf?.agentsTotal,
    phases,
  });
  const statusTone = workflowStatusTone(msg.status);
  const agentsDone = wf?.agentsDone ?? phases.reduce(
    (n, p) => n + p.agents.filter((a) => a.state === 'done' || a.state === 'failed' || a.state === 'cancelled').length,
    0,
  );
  const usage = wf?.usage;
  // 工作流说明（脚本 meta.description / 调用入参 description）：**按需揭示的正文，绝不常驻
  // 卡面**（用户 2026-10-09 裁定「不适合显示」，点按 ⓘ 就地展开）。空白串按缺席处理 ——
  // 不渲染触发器、不空占位。判空与显示**共用同一份 trim 结果**：只判空不 trim，则
  // `"  hello\n"` 这类合法非空白串会把首尾空白/空行带进 `whitespace-pre-wrap` 揭示条。
  const descText = wf?.description?.trim() || undefined;
  /** 揭示条 id（`aria-controls` 指向它）。按消息 id 派生 —— 同会话内消息 id 唯一。 */
  const wfDescId = `wf-desc-${msg.id}`;
  // 卡头/阶段行计数口径（契约 206 单一真源）：**运行态出进度、终态出结局分解** —— 判据与
  // 文案选择全在 `@shared/workflowOutcome`，本卡只把计划拼成字符串。修复前的计数恒为
  // `{已落地}/{总数}`，而「已落地」把 failed/cancelled 一并计入分子 ⇒ run 结束时失败成员
  // 照样进分子，卡头 `41/41` 与右侧「已完成」并排读出来就是「41 个全成功」（用户
  // 2026-10-07 报障）。端内再写一遍 `active ? a : b` 就是双端口径分叉的起点，严禁。
  const summary = workflowSummaryRender({ active, agentsDone, agentsTotal, phases });
  // 失败视图模型（清洗 / 内部兜底串 / 回落 / 摘要去重 / 卡头意图）只有共享件一份实现；
  // 端内只消费返回值 —— 原因块、空态、卡头与箭头全部由它驱动，避免第二份判据。
  const failure = workflowFailureView({
    status: msg.status,
    error: wf?.error,
    summary: wf?.summary,
    memberCount,
  });
  const reasonText = failure.text || t(WORKFLOW_FAILURE_MISSING_KEY);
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

  /** 卡头胶囊：进度态补「N 个子代理」；只有实际渲染了阶段行时才补「N 个阶段」。
   *  0 成员时阶段行整批不渲染，再报「N 个阶段」会让卡头与内容区互相打脸。 */
  const phaseText = phaseCount > 0 ? ` · ${t('workflowPhases', { n: phaseCount })}` : '';
  const headerCount = summary.kind === 'progress'
    ? `${countText(summary)} · ${t('workflowAgents', { n: summary.total })}${phaseText}`
    : `${countText(summary)}${phaseText}`;

  /** 阶段行计数（同一口径）：运行态 `2/3`、终态该阶段结局分解。终态恒为 `N/N` 的旧式
   *  在阶段层面同样把失败算成完成 —— 卡头已如实分解，阶段行不得留旧口径。 */
  const phaseCountText = (phase: WorkflowPhaseView): string => countText(workflowSummaryRender({
    active,
    agentsDone: phase.agents.filter((a) => a.state === 'done' || a.state === 'failed' || a.state === 'cancelled').length,
    agentsTotal: phase.agents.length,
    phases: [phase],
  }));
  // 1s 走针（契约 273 同口径，与赛马 rail 的每秒走针一致）：**仅运行态挂定时器**、终态不跑，
  // 卸载清理。Hook 无条件顶层执行（hooks-guard 硬性守卫），绝不放进条件分支。
  // 走针把「帧驱动跳变」改为「每秒递增」——引擎只在 workflow_agent 帧到达时刷新时间戳，
  // 帧间本会冻结（用户报障「时间怎么是跳变的」）。
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  // run 墙钟起点取 **msg.createdAt**（卡片创建时落库、messageFold 跨 tool.upsert 保留、
  // 重挂载后仍在）—— 不用组件内 ref：ref 每次挂载重起表，切会话/冷启动打开在跑的历史
  // 会话时会重新计时（评审逮出的缺陷）。createdAt 单调且与 run 起点同源。
  const runBaseMs = msg.createdAt;
  // 运行态本地走针读数缓存（引擎累计值与本机墙钟取大）。终态**沿用最后一次运行读数**而非
  // 回落裸引擎值 —— 引擎累计值只在帧到达时刷新、可能落后墙钟，回落会让终态瞬间向后小跳
  // （如 5.2s → 4.8s，评审逮出）。冷启动直接打开已完成的卡时该 ref 恒 0，自然回落引擎值。
  const liveMsRef = useRef(0);
  if (active) liveMsRef.current = Math.max(usage?.durationMs ?? 0, nowTick - runBaseMs);
  // 子代理执行过程（读盘转录）：点 ⤢ **只置一个单槽目标**，大窗本体由消息流层的
  // `ExecTranscriptModalHost` 渲染 —— 原先大窗挂在本卡内部，而本卡是回合折叠的子树：
  // 子代理一终态，`foldFinishedTurns` 把整张卡折进 `Worked for`，卡片连同大窗一起被
  // 卸载（用户报障「查看时还在执行，完成后自动把弹窗关了」）。目标提成 store 后，
  // 折叠只影响卡片自己，大窗照旧开着、照旧轮询（契约 150 复用同一模态，不另造）。
  const openExec = (agentId: string, label: string): void =>
    openExecTranscript({ sessionId, msgId: msg.id, kind: 'workflow', agentId, label });
  // 底缘扫描线门禁（契约 300，与 TaskCard 的 showSweep 同范式）：仅 **运行态且卡头下方确有
  // 分行内容**时才挂 card-sweep；终态（完成/失败/取消）一律不挂 —— 否则终态卡挂着持续游走的
  // 金线，会被误读成「仍在运行」。门禁与「下方是否真有分行内容」同源：阶段行只在
  // `memberCount > 0` 时渲染（`phaseCount` 即实际渲染的阶段数），0 成员时既有实现只留空态句、
  // 不产阶段行，故不得再用 `phases.length` 把扫描线挂住。旧注释说「阶段行随 hasPhases 恒渲染」
  // 对 Claude 预建的空阶段已失真。
  const hasPhases = phaseCount > 0;
  const hasUsageStats = !!usage && (usage.totalTokens > 0 || usage.toolUses > 0 || usage.durationMs > 0 || liveMsRef.current > 0);
  // 统计行**只承载读数**（说明触发器已上提到卡头，见卡头条注释）：有读数才渲染该行，零读数
  // 时整行不渲染 —— 用户 2026-10-12 实拍报障「第二行信息为何是空的，只有后面一个信息图标」：
  // DSH 的 run 用量只在 run-end 补读（`workflowViewAddUsage` 全零不产 `usage`），运行中的卡
  // 「有说明、零读数」是**常态**，把 ⓘ 挂在统计行上就会让这行只剩右端一个图标、左侧全空。
  // 扫描线门禁（契约 300）与「下方是否真有分行内容」同源：卡头恒在（ⓘ 也在卡头），
  // 故有读数时才算分行内容。
  const hasMetaRow = hasUsageStats;
  const hasBottomContent = open || hasPhases || hasMetaRow;
  const showSweep = active && hasBottomContent;
  // 运行态不出文字（星轨即信号，见卡头注释），故本式只在终态被求值。
  // 状态词走共享访问器：旧三元把 proposed 落进「已完成」，那是双端各写一份的直接后果。
  const statusText = t(workflowStatusLabelKey(msg.status));

  return (
    <div
      data-workflow-card="1"
      className={`overflow-hidden rounded-xl border transition-all duration-200 ${
        active
          ? 'border-accent/30 bg-bg-panel shadow-[0_2px_12px_rgba(212,168,83,0.06)]'
          : 'border-line bg-bg-panel/40'
      }`}
    >
      {/* 卡头行 = 折叠开关（左，占满剩余宽度）+ 说明触发器（右，**兄弟节点**）+ 展开箭头。
          ⓘ 放这里而不是统计行里：统计行是「有读数才有」的行，把触发器挂在它上面会让
          「有说明、零读数」（DSH 的 run 用量只在 run-end 补读，运行中的卡恒为此态）多出
          一条只有 ⓘ 的空行 —— 用户 2026-10-12 实拍报障「第二行信息为何是空的，只有后面
          一个信息图标」。进来当作**动作位**紧邻展开箭头，与卡头动作语义同侧。
          `ml-auto` 由本行的折叠开关承担（它 `flex-1` 吸收剩余宽度），箭头留在按钮内。 */}
      <div className={`flex w-full items-center gap-1 px-3.5 ${showSweep ? 'card-sweep' : ''}`}>
        <button
          type="button"
          data-workflow-header="1"
          onClick={() => toggleWorkflowCardHeader(cardKey, failure.headerIntent)}
          // 0 成员失败且连兜底串都没有时，卡头没有任何可兑现的内容：禁用而不是制造
          // 「点了没变化」的死操作；`aria-expanded` 也无意义，故不挂。
          disabled={failure.headerIntent === 'none'}
          aria-expanded={failure.headerIntent === 'none' ? undefined : headerExpanded}
          className="flex min-w-0 flex-1 items-center gap-2.5 py-2.5 text-left hover:bg-bg-hover/60 transition-colors disabled:cursor-default disabled:hover:bg-transparent"
        >
          {/* 左侧 24px 复合圆片 + 金色引力星轨与公转星芒（与 TaskCard 100% 同构，契约 29） */}
          <span
            className={`relative flex h-6 w-6 shrink-0 self-center items-center justify-center rounded-full transition-all duration-300 ${CARD_ICON_SLOT_CLASS[statusTone]}`}
            aria-hidden
          >
            <InfinityIcon
              size={13}
              strokeWidth={2.2}
              className={CARD_ICON_CLASS[statusTone]}
            />
            {active && <AgentOrbitRing />}
          </span>
  
          {/* 标题与统计胶囊 */}
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span className="truncate text-[13px] font-semibold text-ink leading-tight">
              {msg.title || t('workflowTask')}
            </span>
            <span className="shrink-0 rounded-full bg-bg-active/70 px-2 py-0.5 text-[10.5px] font-mono text-ink-faint tabular-nums">
              {headerCount}
            </span>
          </div>
  
          {/* 终态状态文字。运行态不挂文字：卡头 24px 圆片已有金色引力星轨 + 三颗公转星芒（契约 29），
              卡框金描边与底缘扫描线（契约 300）同为其在跑信号。终态无星轨，文字是唯一出口。 */}
          {!active && (
            <span className={`shrink-0 text-[11.5px] ${CARD_STATUS_CLASS[statusTone]}`}>{statusText}</span>
          )}
        </button>

        {/* 说明触发器（ⓘ）：置于折叠箭头左侧，作为卡头辅助入口（用户裁决：info 按钮不得位于折叠箭头右侧）。 */}
        {descText && (
          <Tip content={t('workflowDescLabel')}>
            <button
              type="button"
              aria-label={t('workflowDescLabel')}
              aria-expanded={descOpen}
              aria-controls={wfDescId}
              onClick={() => {
                setDescOpen((v) => !v);
              }}
              className={`flex h-6 w-6 shrink-0 items-center justify-center rounded transition-colors hover:bg-bg-hover hover:text-ink ${descOpen ? 'text-accent' : 'text-ink-faint/70'}`}
            >
              <Info size={12} />
            </button>
          </Tip>
        )}

        {/* 展开/折叠箭头（行尾终极操作，置于最右端）：点击展开/收起卡片。
            主卡头已暴露完整可访问性（aria-expanded 与键盘焦点），此处作为右缘对齐手柄，标 aria-hidden 避免无障碍重复报读。
            方向必须跟「生效展开态」而不是卡级 `open`：0 成员失败卡的卡头翻的是失败原因，
            绑 `open` 会让箭头朝下而 `aria-expanded=false`（契约 385）。无意图时不渲染箭头。 */}
        {failure.headerIntent !== 'none' && (
          <button
            type="button"
            data-workflow-header-arrow="1"
            data-expanded={headerExpanded}
            onClick={() => toggleWorkflowCardHeader(cardKey, failure.headerIntent)}
            aria-hidden="true"
            tabIndex={-1}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-ink-faint transition-colors hover:bg-bg-hover hover:text-ink"
          >
            {headerExpanded ? (
              <ChevronDown size={13} className="shrink-0" />
            ) : (
              <ChevronRight size={13} className="shrink-0" />
            )}
          </button>
        )}
      </div>

      {/* 失败原因块：位于卡头与 meta/阶段列表之间，**在内容滚动容器之外**，也不随卡级
          `open` 消失 —— 它回答的是「这张卡为什么失败」，属于卡头级信息而不是列表明细。
          中性底衬、无红框、无扫描线（契约 81/300）：失败信号由卡头红 ∞ 与标题色承担。 */}
      {failure.show && (
        <div data-workflow-failure="1" className="border-t border-line/60 bg-bg-canvas/20 px-3.5 py-2">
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
                  onClick={() => toggleWorkflowCardHeader(cardKey, 'reason')}
                  className="rounded px-1.5 py-0.5 text-[10.5px] text-ink-faint transition-colors hover:bg-bg-hover hover:text-ink"
                >
                  {cardState.reasonOpen ? t('collapse') : t('expand')}
                </button>
              )}
              {failure.text && (
                <Tip content={isCopied('reason') ? t('copied') : t('workflowCopyReason')}>
                  <button
                    type="button"
                    aria-label={t('workflowCopyReason')}
                    onClick={() => void copy(failure.text, 'reason')}
                    className="flex h-6 w-6 items-center justify-center rounded text-ink-faint transition-colors hover:bg-bg-hover hover:text-ink"
                  >
                    {isCopied('reason') ? <Check size={11} className="text-ok" /> : <Copy size={11} />}
                  </button>
                </Tip>
              )}
            </div>
          </div>
          <div
            id={wfFailureId}
            data-workflow-failure-body="1"
            className={`whitespace-pre-wrap break-words text-[11.5px] leading-relaxed text-ink-soft ${
              cardState.reasonOpen ? 'max-h-[240px] overflow-y-auto scroll-quiet' : 'line-clamp-2'
            }`}
          >
            {reasonText}
          </div>
        </div>
      )}

      {/* 卡级折叠**只收起 step 列表** —— 用量行、阶段摘要行（阶段标题 + 计数）与底部结论
          摘要**恒在**。用户 2026-10-09 实测的卡就是这个形态（折叠态下箭头朝右、三行阶段
          摘要照样在屏上）。这同时是「一次点击一个意图」的前提：阶段行在折叠态下可点，
          否则「点阶段要点两下」根本无从发生。 */}
      {/* 聚合用量行（**纯读数行**）：结构化指标分段呈现，有读数才渲染、零读数整行不渲染。
          说明触发器不在这里（已在卡头，见卡头条注释）—— 它若挂本行，零读数时本行就只剩
          一个右端图标、读成一条空条（用户 2026-10-12 报障）。 */}
      {hasMetaRow && (
        <div
          data-meta-row
          className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-line/60 bg-bg-canvas/30 px-3.5 py-1.5 font-mono text-[11px] text-ink-faint"
        >
          {usage && usage.totalTokens > 0 && (
            <span className="flex items-center gap-1.5">
              <span className="text-[10px] font-sans uppercase tracking-wider text-ink-faint/70">{t('workflowStatTokens')}</span>
              <span className="text-ink-soft tabular-nums font-medium">{fmtTokens(usage.totalTokens)}</span>
            </span>
          )}
          {usage && usage.toolUses > 0 && (
            <span className="flex items-center gap-1.5">
              <span className="text-[10px] font-sans uppercase tracking-wider text-ink-faint/70">{t('workflowStatCalls')}</span>
              <span className="text-ink-soft tabular-nums font-medium">{fmtInt(usage.toolUses)}</span>
            </span>
          )}
          {usage && (usage.durationMs > 0 || liveMsRef.current > 0) && (
            <span className="flex items-center gap-1.5">
              <span className="text-[10px] font-sans uppercase tracking-wider text-ink-faint/70">{t('workflowStatTime')}</span>
              <span className="text-ink-soft tabular-nums font-medium">
                {fmtDuration(
                  active ? liveMsRef.current : Math.max(usage.durationMs, liveMsRef.current),
                )}
              </span>
            </span>
          )}
        </div>
      )}

      {/* 说明揭示条：随 ⓘ 开合，紧贴统计行下方、内容区之外 —— 内容区有 `max-h-[440px]`
          滚动限高，说明放进去会被滚动裁掉。 */}
      {descText && descOpen && (
        <div
          id={wfDescId}
          className="border-t border-line/60 bg-bg-canvas/20 px-3.5 py-2 text-[11.5px] leading-relaxed text-ink-soft whitespace-pre-wrap"
        >
          {descText}
        </div>
      )}

      {/* 卡级折叠**只收起 step 列表** —— 用量行、阶段摘要行（阶段标题 + 计数）与底部结论
          摘要**恒在**。用户 2026-10-09 实测的卡就是这个形态（折叠态下箭头朝右、三行阶段
          摘要照样在屏上）。这同时是「一次点击一个意图」的前提：阶段行在折叠态下可点，
          否则「点阶段要点两下」根本无从发生。
          内容区滚动条走 `.scroll-quiet`。挂载 `scrollbarGutter: 'stable'` 常驻预留滚动条槽位，
          杜绝展开子代理列表生成垂直滚动条时可用宽度突变导致右侧指标横向左移抖动。 */}
      <div
        className="max-h-[440px] overflow-y-auto border-t border-line/60 bg-bg-panel/40 pl-3.5 pr-2.5 py-2.5 space-y-3 scroll-quiet [scrollbar-gutter:stable]"
        style={{ scrollbarGutter: 'stable' }}
      >
        {/* 空态按生命周期分流（`workflowEmptyStateKey`）：终态零成员不再显示「等待子代理…」；
            判据看成员总数而不是阶段数 —— Claude 预建的 `agents: []` 空阶段曾让阶段行门禁为真，
            导致 0 成员卡既不显示空态句、又渲染一个「Phase 1」空阶段头。 */}
        {memberCount === 0 && (
          <div className="py-2 text-[11.5px] text-ink-faint">{t(workflowEmptyStateKey(msg.status))}</div>
        )}
        {phaseCount > 0 && phases.map((phase, phaseIdx) => {
          const totalAgents = phase.agents.length;
          const runningAgents = phase.agents.filter((a) => a.state === 'running').length;
          const doneAgents = phase.agents.filter((a) => a.state === 'done').length;
          const failedAgents = phase.agents.filter((a) => a.state === 'failed').length;
          const cancelledAgents = phase.agents.filter((a) => a.state === 'cancelled').length;

          const isPhaseRunning = active && runningAgents > 0;
          const isPhaseFailed = failedAgents > 0 && !isPhaseRunning;
          const isPhaseDone = totalAgents > 0 && (doneAgents + cancelledAgents === totalAgents) && failedAgents === 0;
          const isPhaseEmpty = totalAgents === 0;

          // 箭头与 aria 反映**此刻是否真的看得见**（卡级折叠 ∧ 阶段折叠，契约 385）
          const phaseVisible = isWorkflowPhaseVisible(cardKey, phase.title);
          return (
            <div key={phase.title} className={phaseIdx > 0 ? "pt-2 space-y-1.5" : "space-y-1.5"}>
              {/* 阶段标题行（克制极简 Section Header）：左缘与子代理列齐平，去整行背景色与边框，在途信号收敛于右侧胶囊 */}
              <button
                type="button"
                onClick={() => toggleWorkflowPhase(cardKey, phase.title)}
                aria-expanded={phaseVisible}
                className="group/phase flex w-full items-center gap-2 py-1.5 text-left transition-opacity hover:opacity-90 select-none"
              >
                {/* 左侧 14px 状态插槽：与子代理状态图标同列同轴，在途出 BrandSpinner，终态出 CircleCheck */}
                <RowIconSlot className="text-ink-faint">
                  {isPhaseRunning ? (
                    <BrandSpinner size={11} className="text-accent" />
                  ) : isPhaseDone ? (
                    <CircleCheck size={11} className="text-ok/80" />
                  ) : isPhaseFailed ? (
                    <CircleAlert size={11} className="text-err" />
                  ) : (
                    <Circle size={9} className="text-ink-faint/60" />
                  )}
                </RowIconSlot>
                <span
                  className={`min-w-0 flex-1 truncate text-[12px] font-semibold ${
                    isPhaseRunning
                      ? 'text-ink'
                      : isPhaseFailed
                        ? 'text-err'
                        : isPhaseEmpty
                          ? 'text-ink-faint/70'
                          : 'text-ink-soft group-hover/phase:text-ink'
                  }`}
                >
                  {phase.title}
                </span>
                {/* 右侧：计数胶囊 + 折叠箭头（Accordion 标准布局） */}
                <div className="shrink-0 flex items-center gap-2 text-ink-faint">
                  <span
                    className={`text-[10.5px] font-mono tabular-nums rounded-md px-1.5 py-0.5 ${
                      isPhaseRunning
                        ? 'bg-accent/15 text-accent font-semibold'
                        : isPhaseFailed
                          ? 'bg-err/10 text-err font-medium'
                          : isPhaseDone
                            ? 'bg-bg-active/80 text-ink-soft'
                            : 'bg-bg-active/60 text-ink-faint'
                    }`}
                  >
                    {phaseCountText(phase)}
                  </span>
                  <ChevronRight
                    size={11}
                    className={`transition-transform duration-150 ${phaseVisible ? 'rotate-90' : ''}`}
                  />
                </div>
              </button>

              {/* 子代理列表：嵌套导轨与刚性列对齐 */}
              <Collapsible open={phaseVisible}>
                <div className="ml-[6px] border-l-2 border-line/60 pl-3.5 space-y-1 pt-1 pb-1">
                {phase.agents.map((agent) => {
                  const durText =
                    agent.state === 'running' && agent.startedAt != null && agent.lastProgressAt != null
                      ? fmtDurationShort(
                          Math.max(
                            0,
                            (active ? nowTick : agent.lastProgressAt) - agent.startedAt,
                          ),
                        )
                      : agent.durationMs != null
                        ? fmtDurationShort(agent.durationMs)
                        : '';

                  const expandable = !!(agent.promptPreview || agent.resultPreview);

                  return (
                    <div key={agent.id} className="group">
                      <div className="relative flex items-center rounded-lg">
                      <button
                        type="button"
                        onClick={() => {
                          if (!expandable) return;
                          setWorkflowAgentOpen(cardKey, agent.id, !agentOpen[agent.id]);
                        }}
                        aria-expanded={expandable ? !!agentOpen[agent.id] : undefined}
                        className={`flex min-w-0 flex-1 items-center gap-2 py-1.5 pl-2 pr-0 text-left text-[11.5px] ${expandable ? 'cursor-pointer' : 'cursor-default'}`}
                      >
                        {/* 状态图标（14px 定宽插槽） */}
                        <RowIconSlot className="text-ink-faint">
                          {agent.state === 'running' ? (
                            <BrandSpinner size={11} className="text-accent" />
                          ) : agent.state === 'done' ? (
                            <CircleCheck size={11} className="text-ink-faint" />
                          ) : agent.state === 'failed' ? (
                            <CircleAlert size={11} className="text-err" />
                          ) : (
                            <Circle size={9} className="text-ink-faint" />
                          )}
                        </RowIconSlot>

                        {/* 任务名称与实时状态（优先保证标题可读，实时命令享有充裕展开空间） */}
                        <div className="flex items-center gap-1.5 min-w-0 flex-1">
                          <span className="shrink-0 max-w-[200px] truncate text-ink font-medium">
                            {agent.label}
                          </span>
                          {/* 运行中「当前工具」实时信号：给予充裕的展开空间与轻量中性底衬，与名称清晰分区 */}
                          {agent.state === 'running' && agent.lastToolSummary && (
                            <span
                              className="hidden min-w-0 max-w-[260px] truncate font-mono text-[9.5px] text-ink-faint/90 bg-bg-active/60 rounded px-1.5 py-0.5 md:inline"
                            >
                              {agent.lastToolSummary}
                            </span>
                          )}
                          {agent.agentType && (
                            <span className="shrink-0 rounded bg-bg-active/80 px-1 py-px text-[9.5px] text-ink-faint font-mono">{agent.agentType}</span>
                          )}
                          {(agent.isolation === 'worktree' || agent.isolation === 'remote') && (
                            <span className="shrink-0 text-[9.5px] text-ink-faint font-mono">{agent.isolation}</span>
                          )}
                          {/* 「未真正执行、直接复用已保存结果」微标 */}
                          {agent.cached && (
                            <Tip content={t('workflowCachedTip')}>
                              <span className="shrink-0 text-[9.5px] text-accent font-sans">{t('workflowCached')}</span>
                            </Tip>
                          )}
                          {agent.error && (
                            <span className="shrink-0 max-w-[140px] truncate text-[10px] text-err font-medium">{agent.error}</span>
                          )}
                        </div>

                        {/* 指标列：模型名 + 用量 Tokens + 耗时，间距收敛为 gap-2，为左侧标题与状态腾出空间 */}
                        <div className="flex items-center gap-2 shrink-0 font-mono text-ink-faint">
                          {/* 模型列：收紧至 96px，超长自动截断，空位破折号 */}
                          <div className="w-[96px] shrink-0 truncate text-left text-[10px]">
                            {agent.model || <span className="opacity-20">—</span>}
                          </div>

                          {/* Tokens 列：收紧至 46px，等宽右对齐 */}
                          <div className="w-[46px] shrink-0 text-right text-[10.5px] tabular-nums">
                            {agent.tokens != null && agent.tokens > 0 ? (
                              fmtTokens(agent.tokens)
                            ) : (
                              <span className="opacity-20">—</span>
                            )}
                          </div>

                          {/* 耗时列：收紧至 44px，等宽右对齐 */}
                          <div className="w-[44px] shrink-0 text-right text-[10.5px] tabular-nums">
                            {durText || <span className="opacity-20">—</span>}
                          </div>
                        </div>

                        {/* 快捷查看过程按钮的预留槽位（20px），保证非 hover 时也有自然呼吸留白 */}
                        <div className="w-5 shrink-0" />

                        {/* 展开折叠箭头：放置在行按钮最右侧末尾（pr-0），与 Step 标题行的 ChevronRight 绝对垂直对齐 */}
                        {expandable ? (
                          <ChevronRight
                            size={11}
                            className={`shrink-0 text-ink-faint transition-transform duration-150 ${agentOpen[agent.id] ? 'rotate-90' : ''}`}
                          />
                        ) : (
                          <span className="w-[11px] shrink-0" />
                        )}
                      </button>

                      {/* 快捷「查看执行过程」：绝对定位在展开箭头左侧（right-[17px]），hover 该行时平滑显现 */}
                      <Tip content={t('workflowViewProcess')} side="top">
                        <button
                          type="button"
                          aria-label={t('workflowViewProcess')}
                          onClick={(e) => {
                            e.stopPropagation();
                            openExec(agent.id, agent.label);
                          }}
                          className="pointer-events-none absolute right-[17px] top-1/2 -translate-y-1/2 flex h-5 w-5 shrink-0 items-center justify-center rounded text-ink-faint opacity-0 transition hover:bg-bg-hover hover:text-accent focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100"
                        >
                          <Maximize2 size={11} />
                        </button>
                      </Tip>
                    </div>

                      {/* 结构化展开卡片（契约 43 同心圆角 rounded-xl 搭配内层 rounded-lg，告别生硬大黑字 pre） */}
                      {agentOpen[agent.id] && (agent.promptPreview || agent.resultPreview) && (
                        <div className="ml-5 my-2 space-y-2 rounded-2xl border border-line/50 bg-bg-canvas/50 p-2">
                          {agent.promptPreview && (
                            <div>
                              <div className="mb-1 flex items-center gap-1.5 text-[9.5px] font-semibold uppercase tracking-wider text-ink-faint">
                                <span className="h-1.5 w-1.5 rounded-full bg-accent/70" />
                                {t('workflowShowPrompt')}
                              </div>
                              <div className="rounded-lg border border-line/30 bg-bg-panel/80 p-2.5 text-[11.5px] font-sans leading-relaxed text-ink-soft whitespace-pre-wrap max-h-40 overflow-y-auto scroll-quiet">
                                {agent.promptPreview}
                              </div>
                            </div>
                          )}
                          {agent.resultPreview && (
                            <div>
                              <div className="mb-1 flex items-center gap-1.5 text-[9.5px] font-semibold uppercase tracking-wider text-ink-faint">
                                <span className="h-1.5 w-1.5 rounded-full bg-ok/70" />
                                {t('workflowShowResult')}
                              </div>
                              <div className="rounded-lg border border-line/30 bg-bg-panel/80 p-2.5 text-[11.5px] font-sans leading-relaxed text-ink-soft whitespace-pre-wrap max-h-40 overflow-y-auto scroll-quiet">
                                {agent.resultPreview}
                              </div>
                            </div>
                          )}
                          <div className="flex items-center justify-between pt-1">
                            <span className="font-mono text-[9.5px] text-ink-faint/60 truncate max-w-[140px]">
                              {agent.id}
                            </span>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                openExec(agent.id, agent.label);
                              }}
                              className="flex items-center gap-1.5 rounded-lg border border-line bg-bg-panel px-2.5 py-1 text-[11px] font-medium text-ink transition hover:border-accent/40 hover:bg-bg-hover active:scale-[0.98]"
                            >
                              <Maximize2 size={11} className="text-accent" />
                              {t('workflowViewProcess')}
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
                  </div>
                </Collapsible>
              </div>
            );
          })}

        {/* 底部工作流全局结论/摘要卡片：与用户实测通过的形态一致 —— 它仍随卡级折叠收起
            （长正文属明细；恒可见的是阶段标题与计数，不是结论全文）。
            正文只读 `failure.summaryText`：失败时引擎常把 summary 写成与 error 同值，直接渲染
            `wf.summary` 会让原因在屏上出现两遍，纯空白 summary 还会留下一个只有标题的空块。 */}
        {open && failure.summaryText && (
          <div data-workflow-summary="1" className="mt-2 rounded-2xl border border-line/50 bg-bg-canvas/40 p-2">
            <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-ink-faint">
              {t('subagentResult')}
            </div>
            <div className="max-h-60 overflow-y-auto scroll-quiet whitespace-pre-wrap font-sans text-[12px] leading-relaxed text-ink-soft">
              {failure.summaryText}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
