/**
 * MessageList — 消息流渲染层（ChatView / SideChatPanel 共用）：
 * 1. 一段连续的工具活动聚合成**一个**可折叠组（qoder 风格）：
 *    - 进行中按类别动词 "Running"（有命令）/ "Exploring"（无命令），展开活动窗；
 *    - 结束自动折叠成按类别计数的英文摘要，例如
 *      "Ran 18 commands · 3 files · 1 search · 1 agent query" /
 *      "Explored 1 file · 1 search · 2 tools"；
 *    - 同签名终态快照（ListAgents）相邻时收成一行 `×N`，展开可逐条查看。
 *    思考段并入组内渲染（Thought 行不切断分组）；产物卡（workflow/task/review/
 *    edit/monitor/compact/skillProposal）独立成卡并打断活动组。
 * 2. 流尾挂活动指示器：仅在静默空窗期（末尾没有任何可见进行态）
 *    显示旋转 ✻ + "Working…"。思考/探索/编辑/命令/审批各块自带
 *    进行态标签，指示器不再重复同一个词（避免两行 Thinking 挨着）。
 */

import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Clock, Telescope, TerminalSquare } from 'lucide-react';

import type { TurnUsageCost, TurnUsageCostRequest, UnifiedMessage } from '@shared/types';
import { fmtDurationShort, fmtElapsed } from '@shared/format';
import { toolGroupSummary } from '@shared/turnFold';
import { BODY_TOP_FADE_MASK, WINDOW_TOP_FADE_MASK } from '@shared/fadeMasks';
import { summarizeTurnMetrics, type TurnMetrics } from '@shared/usageSummary';
import { useChatStore } from '../store/chatStore';
import { useT } from '../i18n';
import MessageItem, { Collapsible, RowIconSlot, ShellCard, SnapshotRun, ThinkingBlock, ToolLine } from './MessageItem';
import ExecTranscriptModalHost from './ExecTranscriptModalHost';
import { BrandSpinner } from './brand';
import { buildTurnConclusions } from './turnConclusion';
import { IconButton } from './IconButton';
import {
  buildStream,
  collapseSnapshotRuns,
  foldFinishedTurns,
  shouldShowWorkingTail,
  toolLabel,
  type CollapsedRow,
  type GroupEntryOf,
  type RenderItemOf,
  type StreamItemOf,
} from '@shared/turnFold';
import {
  activityCategoryOf,
  activityLeadKind,
  formatActivitySummary,
  summarizeActivity,
  toolPresentationOf,
  type ActivityCounts,
} from '@shared/toolPresentation';

// 流构建 / 回合折叠 / 活动判定 / 工具标签的唯一实现在 @shared/turnFold（双端共享，
// 由 scripts/check-reuse.mjs 守门）；这里按桌面消息类型落地泛型别名，组件壳留端内。
type ToolMsg = Extract<UnifiedMessage, { kind: 'tool_call' }>;
type ThinkMsg = Extract<UnifiedMessage, { kind: 'thinking' }>;
type GroupEntry = GroupEntryOf<UnifiedMessage>;
/** 折叠后的一行（同签名快照合并；`entries` 保留全部条目供 ×N 逐条展开）。 */
type ToolRow = CollapsedRow<GroupEntry>;
type StreamItem = StreamItemOf<UnifiedMessage>;

/** 一个流项包含的全部消息 id（供 rail/搜索定位；工具组只挂首条 id 会漏点）。 */
function streamItemIds(item: StreamItem): string[] {
  return item.type === 'msg' ? [item.msg.id] : item.entries.map((e) => e.id);
}
type RenderItem = RenderItemOf<UnifiedMessage>;
/** 渲染项包含的全部消息 id：外层任务 Worked for 是递归嵌套，必须逐层展开。 */
function renderItemIds(item: RenderItem): string[] {
  if (item.type === 'worked') return item.items.flatMap(renderItemIds);
  return streamItemIds(item);
}
function renderItemHeadId(item: RenderItem): string | undefined {
  return renderItemIds(item)[0];
}

function MessageList({
  sessionId,
  messages,
}: {
  sessionId: string;
  messages: UnifiedMessage[];
}): JSX.Element {
  const status = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.status);
  // 启动期已发送（prompt 在途等引擎就绪）也算进行态 — 否则用户发完
  // 首条消息到回合真正开始的 1~5s 窗口内界面像死机。
  const sending = useChatStore((s) => !!s.sending[sessionId]);
  const bgPending = useChatStore((s) => s.ui[sessionId]?.bgPending);
  const goalActive = useChatStore((s) => s.goals[sessionId]?.status === 'active');
  const retryState = useChatStore((s) => s.turnRetry[sessionId]);
  const retryPending = !!retryState && retryState.phase !== 'exhausted';
  const searchHighlight = useChatStore((s) => s.searchHighlight);
  const highlightId = searchHighlight?.sessionId === sessionId ? searchHighlight.messageId : undefined;
  // 主进程侧投递在途（cron/赛马等来源无 sending）：转写/引擎启动期同样算进行态。
  const dispatching = useChatStore((s) => !!s.dispatching[sessionId]);
  // 视觉转写进行态（主进程 vision.progress）：独立于通用 Working… 指示 —
  // 转写期发送在途/steer 期流仍活动，两种场景都要能看到转写进度。
  const vision = useChatStore((s) => s.visionProgress[sessionId]);
  // 单条回答费用：收集当前消息流里的 turn_end 快照，交给主进程按当前
  // 费率表批量计算。version 用请求快照序列化值 —— 仅回合统计行的
  // usage/模型快照变化（含 kimi 迟到的 usage.update 回填）才重算，
  // 普通流式 text.delta 不触发 IPC。
  const turnCostRequests = useMemo<TurnUsageCostRequest[]>(
    () =>
      messages.flatMap((m) =>
        m.kind === 'turn_end'
          ? [
              {
                messageId: m.id,
                createdAt: m.createdAt,
                usage: m.usage,
                modelId: m.modelId,
                resolvedModel: m.resolvedModel,
              },
            ]
          : [],
      ),
    [messages],
  );
  const turnCostVersion = useMemo(() => JSON.stringify(turnCostRequests), [turnCostRequests]);
  const userPricing = useChatStore((s) => s.settings?.userPricing);
  const pricingExcluded = useChatStore((s) => s.settings?.pricingExcluded);
  const [turnCosts, setTurnCosts] = useState<Record<string, TurnUsageCost>>({});
  useEffect(() => {
    let alive = true;
    if (turnCostRequests.length === 0) {
      setTurnCosts({});
      return () => {
        alive = false;
      };
    }
    void window.cyberslots
      .turnUsageCosts(sessionId, turnCostRequests)
      .then((list) => {
        if (!alive) return;
        const next: Record<string, TurnUsageCost> = {};
        for (const item of list) next[item.messageId] = item;
        setTurnCosts(next);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [sessionId, turnCostVersion, userPricing, pricingExcluded]);

  // 流式热路径：buildStream / 回合折叠 / 结论提取 / 活动判定都是 O(n)
  // 遍历，只在 messages 引用变化（尾替换/边界折叠）时重算；否则每次无关
  // store 更新（usage/models/草稿等）都会整段重扫长历史。
  // 旧消息兜底：会话已真正消停（无运行回合、无后台存活/待接续）时，允许折叠层
  // 把缺 backgroundKind/backgroundPending 的历史自发回合当作任务链终点；新消息
  // 带精确字段时该位不参与判定。
  const taskRunSettled =
    status !== undefined &&
    status !== 'starting' &&
    status !== 'running' &&
    status !== 'awaiting' &&
    !sending &&
    !dispatching &&
    !(bgPending && bgPending.alive + bgPending.pending > 0);
  const items = useMemo(
    () => foldFinishedTurns(buildStream(messages), messages, { taskRunSettled, goalActive, retryPending }),
    [messages, taskRunSettled, goalActive, retryPending],
  );
  const turnConclusions = useMemo(() => buildTurnConclusions(messages), [messages]);
  // 单回合过程指标（API 调用 / LLM 时间 / 工具调用与耗时）：回答信息 tip 用，
  // 与 summarizeMessages 同源（@shared/usageSummary），只在 messages 引用变化时重算。
  const turnMetrics = useMemo(() => summarizeTurnMetrics(messages), [messages]);
  // Working… 准入判据（可见进行态 ⊕ 流尾未收尾回合）已收口到共享真源，随渲染现算。
  return (
    <>
      {items.map((it) =>
        it.type === 'msg' ? (
          <div key={it.msg.id} data-msg-id={it.msg.id}>
            <MessageItem
              msg={it.msg}
              sessionId={sessionId}
              conclusionText={it.msg.kind === 'turn_end' ? (turnConclusions.get(it.msg.id) ?? '') : undefined}
              turnCost={it.msg.kind === 'turn_end' ? turnCosts[it.msg.id] : undefined}
              turnMetrics={it.msg.kind === 'turn_end' ? turnMetrics.get(it.msg.id) : undefined}
            />
          </div>
        ) : it.type === 'tools' ? (
          <div key={it.id} data-msg-id={it.entries[0]!.id} data-message-ids={it.entries.map((e) => e.id).join(' ')}>
            <ToolGroup entries={it.entries} />
          </div>
        ) : (
          <div
            key={`worked-${it.key}`}
            data-msg-id={renderItemHeadId(it)}
            data-message-ids={renderItemIds(it).join(' ')}
          >
            <WorkedFor
              durationMs={it.durationMs}
              items={it.items}
              sessionId={sessionId}
              turnConclusions={turnConclusions}
              turnCosts={turnCosts}
              turnMetrics={turnMetrics}
              highlightId={highlightId}
            />
          </div>
        ),
      )}
      {vision && (
        <VisionIndicator
          sessionId={sessionId}
          done={vision.done}
          total={vision.total}
          startedAt={vision.startedAt}
          currentDone={vision.currentDone}
          currentTotal={vision.currentTotal}
          historyDone={vision.historyDone}
          historyTotal={vision.historyTotal}
          imageIndex={vision.imageIndex}
          text={vision.text}
        />
      )}
      {/* Working… 准入与手机端同源（@shared/turnFold.shouldShowWorkingTail）：除「无可见
          进行态」外还必须「流尾确有未收尾回合」——只按会话状态门控时，状态投影晚于
          消息流落地（推送乱序/丢帧）会在「已停止」统计行下留一行虚假进行态（契约 8
          双端同构；2026-10-13 真机报障）。 */}
      {(status === 'running' || status === 'awaiting' || sending || dispatching) && !vision && shouldShowWorkingTail(messages) && <ActivityIndicator />}
      {/* 子代理执行过程大窗宿主：挂在**折叠之上**（本层正是折叠的决策者），故卡片被折进
          `Worked for` 后大窗照旧存活 —— 修「subagent 完成后弹窗被自动关掉」。 */}
      <ExecTranscriptModalHost sessionId={sessionId} messages={messages} />
    </>
  );
}

/**
 * memo：ChatView 的 meta/usage/草稿等更新不一定改变 messages；长历史下
 * 避免父级无关重渲染触发 MessageList 整树协调。foldMessage 的尾替换保证
 * 非尾部消息对象引用不变，内部 MessageItemMemo 仍可继续命中。
 */
export default memo(MessageList);

/** 已结束回合的过程总折叠行：一行 “Worked for Xm Xs”，点开还原现有
 *  分组明细（Thought/Explored/Ran 两级折叠都保留）。样式对齐 ToolSummary。 */
function WorkedFor({
  durationMs,
  items,
  sessionId,
  turnConclusions,
  turnCosts,
  turnMetrics,
  highlightId,
}: {
  durationMs?: number;
  items: RenderItem[];
  sessionId: string;
  turnConclusions?: Map<string, string>;
  turnCosts?: Record<string, TurnUsageCost>;
  turnMetrics?: Map<string, TurnMetrics>;
  highlightId?: string;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const containsHighlight = highlightId != null && items.some((it) => renderItemIds(it).includes(highlightId));
  useEffect(() => {
    if (containsHighlight) setOpen(true);
  }, [containsHighlight]);
  return (
    <div className="text-ui">
      <button onClick={() => setOpen(!open)} className="group flex items-center gap-2">
        <RowIconSlot>
          <Clock size={13} className="shrink-0 text-ink-faint transition group-hover:text-ink-soft" />
        </RowIconSlot>
        <span className="text-ink-faint transition group-hover:text-ink-soft">
          Worked{durationMs != null && durationMs > 0 ? ` for ${fmtElapsed(durationMs)}` : ''}
        </span>
        {open ? (
          <ChevronDown size={12} className="shrink-0 text-ink-faint" />
        ) : (
          <ChevronRight size={12} className="shrink-0 text-ink-faint opacity-0 transition group-hover:opacity-100" />
        )}
      </button>
      {/* codex 同款：折叠行下方的通宽分隔线，把「过程折叠区」与回合结论正文分开 */}
      <div className="mt-2 border-t border-line" />
      <Collapsible open={open}>
        <div className="mt-2 flex flex-col gap-3">
          {items.map((it) =>
            it.type === 'worked' ? (
              // 终态任务链的外层 Worked for：展开后原样复现阶段内的内层
              // Worked for（每个阶段自己仍可独立展开），不新造阶段组件。
              <WorkedFor
                key={it.key}
                durationMs={it.durationMs}
                items={it.items}
                sessionId={sessionId}
                turnConclusions={turnConclusions}
                turnCosts={turnCosts}
                turnMetrics={turnMetrics}
                highlightId={highlightId}
              />
            ) : it.type === 'msg' ? (
              <div key={it.msg.id} data-msg-id={it.msg.id}>
                <MessageItem
                  msg={it.msg}
                  sessionId={sessionId}
                  conclusionText={it.msg.kind === 'turn_end' ? turnConclusions?.get(it.msg.id) : undefined}
                  turnCost={it.msg.kind === 'turn_end' ? turnCosts?.[it.msg.id] : undefined}
                  turnMetrics={it.msg.kind === 'turn_end' ? turnMetrics?.get(it.msg.id) : undefined}
                />
              </div>
            ) : (
              <ToolGroup key={it.id} entries={it.entries} />
            ),
          )}
        </div>
      </Collapsible>
    </div>
  );
}

// -------------------------------------------------------------- tool group

/** 工具活动组 —— 活动窗方案：
 *  进行中 = 状态行 + 1px 扫描线 + 历史视窗（按可见行数 20/40/60px 渐进，
 *  3 行封顶；新行从底部推入、旧行上移到顶部被渐隐遮罩吞掉），回合结束
 *  坍缩成单行摘要，点击展开完整历史（含各行的输出/diff 查看入口）。
 *  3 行后高度恒定不随步数增长，「进行→折叠」的高度突变只发生一次且在
 *  回合边界，页面跳动被压到最小。
 *
 *  分类 / 入组 / 摘要 / 快照签名全部读 @shared/toolPresentation 与
 *  @shared/turnFold，端内只做呈现映射（契约 202/431）。 */
function ToolGroup({ entries }: { entries: GroupEntry[] }): JSX.Element {
  const tools = entries.filter((e): e is ToolMsg => e.kind === 'tool_call');
  const active = entries.some((e) =>
    e.kind === 'tool_call' ? e.status === 'in_progress' || e.status === 'pending' : e.streaming,
  );

  // 活动窗 ↔ 完成摘要按 active 条件渲染会卸载/重挂载子树：用户手动展开的
  // 思考正文会在迟到的 thinking 流式开始→结束的往返切换中丢失。因此把两个
  // 视图的展开状态都提升到 ToolGroup 级，active 边界切换不再吞掉用户展开。
  // 用 Record 保存每条 thinking 的用户显式开合（默认态之外），天然支持
  // 多条思考同时展开 —— 点开历史思考不会挤掉正在流式自动展开的思考。
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [thinkOverrides, setThinkOverrides] = useState<Record<string, boolean>>({});
  const setThinkOverride = (id: string, open: boolean): void => {
    setThinkOverrides((prev) => (prev[id] === open ? prev : { ...prev, [id]: open }));
  };

  // 组从活动态收拢为摘要的那一刻，若用户正展开着任意一条思考，保持摘要
  // 打开，让正在阅读的正文连续可见，而不是随新 thinking 落幕一起被自动折回
  // 单行摘要。useLayoutEffect 与本次渲染同帧修正，避免先闪一帧折叠再展开。
  const prevActive = useRef(active);
  useLayoutEffect(() => {
    if (prevActive.current && !active && Object.values(thinkOverrides).some(Boolean)) {
      setSummaryOpen(true);
    }
    prevActive.current = active;
  }, [active, thinkOverrides]);

  // 引擎对这批工具调用的一行摘要（claude tool_use_summary）：折叠/进行中都显示，
  // 取组内最后一个非空 groupSummary（按 id 归组，不受到达顺序影响）。
  const groupSummary = toolGroupSummary(entries);

  // **先折叠、后开窗**：签名计算（含 parseAgentRoster）只在 entries 引用变化时跑一次，
  // ActivityWindow 的 1s 计时重渲染只消费 rows（契约 315）。活动窗与摘要展开区
  // 都按「行」切窗，窗口边界不会把同一个 run 切成两行。
  const { counts, rows } = useMemo(
    () => ({ counts: summarizeActivity(entries), rows: collapseSnapshotRuns(entries) }),
    [entries],
  );

  // 进行中 → 活动窗（不可折叠；1~3 行渐进增高，3 行后恒定）。
  if (active) {
    return (
      <ActivityWindow
        rows={rows}
        counts={counts}
        entries={entries}
        groupSummary={groupSummary}
        thinkOverrides={thinkOverrides}
        onThinkOverride={setThinkOverride}
      />
    );
  }

  // 完成态优先「纯快照单行组」：工具侧只剩一行且被折叠（repeat > 1）→ 不套组摘要，
  // 组行本身就是 `Listed … ×N`（thinking 行照常逐条渲染）。
  const toolRows = rows.filter((r) => r.entries[0]!.kind === 'tool_call');
  if (toolRows.length === 1 && toolRows[0]!.repeat > 1) {
    return <CollapsedRows rows={rows} thinkOverrides={thinkOverrides} onThinkOverride={setThinkOverride} />;
  }

  // 单条 line 工具的行组（agent / other）：不套 `1 agent query` 摘要，直接出行 ——
  // 紧邻思考之后的 ListAgents / MCP 仍带计数与行内语义。shell 单条与 read/search/fetch
  // 单条继续走 ToolSummary（`Ran 1 command` / `Explored 1 file`），既有行为不变。
  if (counts.total === 1 && tools[0]) {
    const only = tools[0];
    const category = activityCategoryOf(only);
    if (toolPresentationOf(only) === 'line' && (category === 'agent' || category === 'other')) {
      return <CollapsedRows rows={rows} thinkOverrides={thinkOverrides} onThinkOverride={setThinkOverride} />;
    }
  }

  // 其余 → 单行摘要，点击展开完整历史（按 rows 逐行：思考 / SnapshotRun / ShellCard / ToolLine）。
  return (
    <ToolSummary
      lead={activityLeadKind(counts)}
      summary={formatActivitySummary(counts)}
      groupSummary={groupSummary}
      failed={counts.failed}
      rows={rows}
      open={summaryOpen}
      onOpenChange={setSummaryOpen}
      thinkOverrides={thinkOverrides}
      onThinkOverride={setThinkOverride}
    />
  );
}

/** 完成态无组摘要时的逐行视图（纯快照单行组 / 单条 line 工具）：思考与明细原样落地。 */
function CollapsedRows({
  rows,
  thinkOverrides,
  onThinkOverride,
}: {
  rows: ToolRow[];
  thinkOverrides: Record<string, boolean>;
  onThinkOverride: (id: string, open: boolean) => void;
}): JSX.Element {
  return (
    <div className="text-ui flex flex-col gap-0.5">
      {rows.map((row) => (
        <CollapsedRow key={row.entries[0]!.id} row={row} thinkOverrides={thinkOverrides} onThinkOverride={onThinkOverride} />
      ))}
    </div>
  );
}

/** 一行折叠条目：思考 → ThinkingBlock；同签名快照（repeat>1）→ SnapshotRun；
 *  命令 → ShellCard；其余 → ToolLine。展开区与无摘要分支共用这一份映射。 */
function CollapsedRow({
  row,
  thinkOverrides,
  onThinkOverride,
}: {
  row: ToolRow;
  thinkOverrides: Record<string, boolean>;
  onThinkOverride: (id: string, open: boolean) => void;
}): JSX.Element {
  const first = row.entries[0]!;
  if (first.kind === 'thinking') {
    return (
      <ThinkingBlock
        text={first.text}
        streaming={first.streaming}
        createdAt={first.createdAt}
        durationMs={first.durationMs}
        expanded={thinkOverrides[first.id] === true}
        onExpandedChange={(next) => onThinkOverride(first.id, next)}
      />
    );
  }
  if (row.repeat > 1) {
    const runs = row.entries.filter((e): e is ToolMsg => e.kind === 'tool_call');
    return <SnapshotRun entries={runs} repeat={row.repeat} />;
  }
  return toolPresentationOf(first) === 'shell' ? <ShellCard msg={first} /> : <ToolLine msg={first} />;
}

/** 进行中的活动窗：状态行（品牌 spinner + `activity-text` 双层流光动词 + 步数·用时）
 *  + 扫描线 + 历史视窗。视窗按可见行数 20/40/60px 渐进——1~2 行时收紧
 *  不留空档（早先固定 60px，仅 1 行时该行被钉在视窗底部，扫描线与明细
 *  行之间空出 40px 大缝）；3 行后定高不再增长。内容底部对齐。
 *
 *  **折叠态只 render 末尾视窗能放下的最后 N 条**——刻意不全 render tail
 *  再靠 overflow:hidden 裁顶。那样 `justify-end` 会把整列贴底，旧条目被
 *  顶上「裁出视窗」，而留在 60px 视窗里的「底部第 3 行」是 `tail[len-3]`
 *  不是真正的最新一条；用户点这个看似「最底」的 Thinking 展开后，更新的
 *  vitest / build 行会从下方冒出来，体感「折叠态最新状态不对，不是最后
 *  一行 tool_call」。修法：折叠态 `.slice(-rows)`，bottom-aligned 后
 *  底部行 = `tail[tail.length-1]` = 真正最新；展开态（手风琴在尾部视窗内）
 *  回落到 render 全 tail + 解除定高，让内联正文落地。 */
function ActivityWindow({
  rows,
  counts,
  entries,
  groupSummary,
  thinkOverrides,
  onThinkOverride,
}: {
  /** 已按同签名快照折叠后的行 —— 开窗按行切，run 不会被窗口边界切成两行。 */
  rows: ToolRow[];
  counts: ActivityCounts;
  entries: GroupEntry[];
  groupSummary?: string;
  thinkOverrides: Record<string, boolean>;
  onThinkOverride: (id: string, open: boolean) => void;
}): JSX.Element {
  const start = entries[0]?.createdAt ?? Date.now();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  // 被点开的思考正文内联插到该 Thinking 行正下方（手风琴），视窗解除
  // 定高/遮罩让出空间——用户主动展开，允许的高度变化。
  // 桌面端默认：流式思考自动展开；用户点击仅覆盖被点的那一条；流式结束且
  // 无用户操作时自动收起（与独立 ThinkingBlock 行为对齐）。多条思考可同时
  // 展开（历史手动展开 + 最新流式自动展开互不挤占）。展开状态由 ToolGroup
  // 持有，避免 active 边界切换卸载本组件时丢失。
  const autoOpenId = [...entries].reverse().find((e) => e.kind === 'thinking' && e.streaming)?.id ?? null;
  const isThinkOpen = (id: string): boolean => thinkOverrides[id] ?? (id === autoOpenId);
  const toggleThink = (id: string): void => onThinkOverride(id, !isThinkOpen(id));
  // steps 按 rows 内的工具条目总数计（不是行数）——折叠后的 ×N 仍是 N 次调用。
  const steps = counts.total;
  // 先折叠、后开窗：tail 取最后 8 行。
  const tail = rows.slice(-8);
  const tailIds = new Set(tail.map((r) => r.entries[0]!.id));
  const openInTail = tail.some((r) => {
    const head = r.entries[0]!;
    return head.kind === 'thinking' && isThinkOpen(head.id);
  });
  // 视窗行数封顶 3 行。折叠态 only render 最后 N 行 → 底部行严格 = 最新条目；
  // 展开态 render 全 tail（行数仍按 min(8,3) 用于高度 fallback，正式高度靠内容自决）。
  const windowRows = Math.min(tail.length, 3);
  const visibleTail = openInTail ? tail : tail.slice(-windowRows);
  const visibleRows = visibleTail.length;

  // 被展开的思考行已滚出尾部视窗（不在 tail 内）时，正文仍渲染到视窗下方。
  const revealed = entries.filter(
    (e): e is ThinkMsg => e.kind === 'thinking' && isThinkOpen(e.id) && !tailIds.has(e.id),
  );
  // 图标与进行态动词同源（activityLeadKind）：有命令走 shell（Running），否则 explore（Exploring）。
  const verb = activityLeadKind(counts) === 'shell' ? 'Running' : 'Exploring';
  return (
    <div className="text-ui">
      <div className="flex items-baseline gap-2" style={{ height: 22 }}>
        <RowIconSlot className="self-center">
          <BrandSpinner size={14} className="shrink-0 text-accent" />
        </RowIconSlot>
        <span className="activity-text text-[12.5px] font-medium leading-[22px]" data-text={verb}>{verb}</span>
        <span className="ml-auto shrink-0 font-mono text-[11px] leading-[22px] tabular-nums text-ink-faint">
          {steps > 0 ? `${steps} ${steps === 1 ? 'step' : 'steps'} · ` : ''}
          {fmtElapsed(now - start)}
        </span>
      </div>
      {/* 引擎摘要（第二行，与标题左缘同轴）：一行、可截断；不参与点击（细节看展开）。 */}
      {groupSummary && (
        <div className="truncate pl-[22px] text-[11.5px] leading-[16px] text-ink-soft/90" data-tool-group-summary>
          {groupSummary}
        </div>
      )}
      <div className="tool-scan my-[3px]" />
      <div
        className="overflow-hidden transition-[height] duration-150 ease-out"
        style={{
          // 行高 20px × N：1~2 行时视窗随之收窄，消除状态行与明细行之间的空档；
          // N=3 后定高不再增长。思考行展开（手风琴）期间解除定高让正文落地。
          // 顶部渐隐遮罩仅在折叠态 + 有「被裁掉」的更早行时启用，提示用户
          // 上方还有历史（见 ToolSummary 展开入口）。
          height: openInTail ? undefined : visibleRows * 20,
          WebkitMaskImage: !openInTail && tail.length > windowRows ? WINDOW_TOP_FADE_MASK : undefined,
          maskImage: !openInTail && tail.length > windowRows ? WINDOW_TOP_FADE_MASK : undefined,
        }}
      >
        <div className={`flex flex-col ${openInTail ? '' : 'min-h-full justify-end'}`}>
          {visibleTail.map((row) => {
            const head = row.entries[0]!;
            const think = head.kind === 'thinking' ? head : undefined;
            return (
              <div key={head.id}>
                <CompactRow
                  entry={head}
                  repeat={row.repeat}
                  expanded={think ? isThinkOpen(think.id) : undefined}
                  onToggle={think ? () => toggleThink(think.id) : undefined}
                />
                {/* 展开的思考正文（阐述推理——真内容，区别于工具行）内联在该行正下方。 */}
                {think && isThinkOpen(think.id) && <ThinkingReveal text={think.text} streaming={think.streaming} />}
              </div>
            );
          })}
        </div>
      </div>
      {/* 兜底：被展开的思考行已滚出尾部视窗（不在 tail 内）时，正文仍渲染到视窗下方。 */}
      {revealed.map((r) => (
        <ThinkingReveal key={r.id} text={r.text} streaming={r.streaming} />
      ))}
    </div>
  );
}

/** 活动窗内的单行紧凑态（20px）：3px 状态刻度 + 动词 + 对象 + 辅助数。
 *  工具行纯知情不可展；思考行是真推理内容，带箭头可点击展开（正文手
 *  风琴式内联在该行正下方）。`repeat`：同签名快照折叠后的次数，>1 时行尾 `×N`。 */
function CompactRow({
  entry,
  repeat,
  expanded,
  onToggle,
}: {
  entry: GroupEntry;
  repeat?: number;
  expanded?: boolean;
  onToggle?: () => void;
}): JSX.Element {
  if (entry.kind === 'thinking') {
    const running = entry.streaming;
    const hasText = !!entry.text;
    // 流式中 = "Thinking"（`activity-text` 双层流光）；落幕 = "Thought for Xs"（对齐 codex
    // 桌面版）。折叠态堆叠多条 thinking 时，已结束条目用静态文字 + 时长区分，
    // 避免「最下面在思考，上一条也长『Thinking』」的错觉。无 durationMs
    // 的历史数据退回单 "Thought"。
    const verb = running ? 'Thinking' : `Thought${entry.durationMs ? ` for ${fmtElapsed(entry.durationMs)}` : ''}`;
    return (
      <button
        onClick={() => hasText && onToggle?.()}
        className={`group flex w-full items-baseline gap-2 text-left ${hasText ? '' : 'cursor-default'}`}
        style={{ height: 20 }}
      >
        <RowIconSlot>
          <span className={`h-[12px] w-[3px] shrink-0 rounded-full ${running ? 'bg-accent tool-tick-run' : 'bg-ink-faint/50'}`} />
        </RowIconSlot>
        <span className={`shrink-0 text-[12px] leading-[20px] ${running ? 'activity-text font-medium' : 'text-ink-soft'}`} data-text={verb}>{verb}</span>
        {hasText &&
          (expanded ? (
            <ChevronDown size={12} className="shrink-0 self-center text-ink-faint" />
          ) : (
            <ChevronRight size={12} className="shrink-0 self-center text-ink-faint opacity-0 transition group-hover:opacity-100" />
          ))}
      </button>
    );
  }
  // 活动窗内的工具行是**纯知情、不可展**（含 ListAgents）：窗口是 3 行定高视窗，
  // 内联展开会打穿高度；花名册在原地展开的入口有两个 —— 组终态后的摘要展开
  // （`ToolSummary` → `ToolLine`），或组内只有这一条 line 工具时的单行渲染。
  const running = entry.status === 'in_progress' || entry.status === 'pending';
  const failed = entry.status === 'failed';
  // 呈现分类走共享真源（不再本地手写 toolKind === 'execute'）。
  const isShell = toolPresentationOf(entry) === 'shell';
  const label = toolLabel(entry);
  const verb = isShell ? (running ? 'Running' : 'Ran') : label.verb;
  const object = isShell ? entry.title : label.object;
  const hasObject = !!object && object !== verb;
  const matches = entry.content?.matches;
  return (
    <div className="flex items-baseline gap-2" style={{ height: 20 }}>
      <RowIconSlot>
        <span className={`h-[12px] w-[3px] shrink-0 rounded-full ${running ? 'bg-accent tool-tick-run' : failed ? 'bg-err' : 'bg-ink-faint/50'}`} />
      </RowIconSlot>
      <span className={`${hasObject ? 'shrink-0' : 'min-w-0 truncate'} text-[12px] leading-[20px] ${running ? 'activity-text font-medium' : failed ? 'text-err' : 'text-ink-soft'}`} data-text={verb}>{verb}</span>
      {hasObject && (
        <span className="min-w-0 truncate font-mono text-[11.5px] leading-[20px] text-ink-faint">{object}</span>
      )}
      {matches != null && !running && (
        <span className="ml-auto shrink-0 text-[10.5px] leading-[20px] tabular-nums text-ink-faint/80">{matches}</span>
      )}
      {/* 进行中已耗时（引擎自报；活动窗是最需要它的地方 —— 长工具在这里只有一个动词）。 */}
      {running && entry.content?.elapsedMs != null && entry.content.elapsedMs >= 2000 && (
        <span className="ml-auto shrink-0 font-mono text-[10.5px] leading-[20px] tabular-nums text-ink-faint/80">
          {/* 工具耗时统一用 fmtDurationShort（整秒）：与 ShellCard/ToolLine/手机端同一口径，
              不混入 fmtElapsed 的一位小数（引擎上报本就是整秒）。 */}
          {fmtDurationShort(entry.content.elapsedMs)}
        </span>
      )}
      {failed && <span className="ml-auto shrink-0 text-[10.5px] leading-[20px] text-err">failed</span>}
      {/* 同签名快照折叠后的次数（先折叠后开窗，窗口行也带计数）。 */}
      {repeat != null && repeat > 1 && (
        <span className="shrink-0 font-mono text-[10.5px] leading-[20px] tabular-nums text-ink-faint" data-tool-repeat>
          ×{repeat}
        </span>
      )}
    </div>
  );
}

/** 活动窗内思考行展开后的推理正文（内联在该行正下方，不受视窗定高遮罩限制）：
 *  流式思考过程最大展开 5 行，自动贴底，无滚动条，顶部文字渐隐柔化防硬切、不加块状阴影，与 ThinkingBlock 正文同构。 */
function ThinkingReveal({ text, streaming }: { text: string; streaming: boolean }): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  const [hasScrolledTop, setHasScrolledTop] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (el) {
      if (streaming) {
        el.scrollTop = el.scrollHeight;
      }
      setHasScrolledTop(el.scrollTop > 2);
    }
  }, [text, streaming]);

  const handleScroll = (e: React.UIEvent<HTMLDivElement>): void => {
    const scrolled = e.currentTarget.scrollTop > 2;
    if (scrolled !== hasScrolledTop) {
      setHasScrolledTop(scrolled);
    }
  };

  return (
    <div className="ml-[6px] mt-1.5 border-l-2 border-line pl-3.5">
      {/* 滚动视窗：最大展开 5 行自动贴底、无滚动条；向上卷入顶部时以柔和文字渐隐遮罩柔化（不加块状阴影层） */}
      <div
        ref={ref}
        onScroll={handleScroll}
        className={`no-scrollbar h-auto whitespace-pre-wrap text-[12.5px] leading-6 text-ink-faint [overflow-wrap:anywhere] ${
          streaming ? 'max-h-[120px] overflow-y-auto' : 'max-h-72 overflow-y-auto'
        }`}
        style={{
          WebkitMaskImage: hasScrolledTop ? BODY_TOP_FADE_MASK : undefined,
          maskImage: hasScrolledTop ? BODY_TOP_FADE_MASK : undefined,
        }}
      >
        {text.trimEnd()}
      </div>
    </div>
  );
}

/** 完成态摘要行：图标 + 概览（按类别计数），点击展开完整历史。
 *  展开区按「折叠后的行」渲染：思考 → ThinkingBlock、×N → SnapshotRun、
 *  命令 → ShellCard（含输出查看）、其余 → ToolLine。 */
function ToolSummary({
  lead,
  summary,
  groupSummary,
  failed,
  rows,
  open,
  onOpenChange,
  thinkOverrides,
  onThinkOverride,
}: {
  /** 图标来源（activityLeadKind）：有命令 shell，否则 explore。 */
  lead: 'shell' | 'explore';
  summary: string;
  groupSummary?: string;
  failed: number;
  rows: ToolRow[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  thinkOverrides: Record<string, boolean>;
  onThinkOverride: (id: string, open: boolean) => void;
}): JSX.Element {
  const Icon = lead === 'shell' ? TerminalSquare : Telescope;
  return (
    <div className="text-ui">
      <button onClick={() => onOpenChange(!open)} className="group flex items-center gap-2">
        <RowIconSlot>
          <Icon size={13} className="shrink-0 text-ink-faint transition group-hover:text-ink-soft" />
        </RowIconSlot>
        <span className="text-ink-faint transition group-hover:text-ink-soft">{summary}</span>
        {failed > 0 && <span className="shrink-0 text-err">{failed} failed</span>}
        {open ? (
          <ChevronDown size={12} className="shrink-0 text-ink-faint" />
        ) : (
          <ChevronRight size={12} className="shrink-0 text-ink-faint opacity-0 transition group-hover:opacity-100" />
        )}
      </button>
      {/* 引擎摘要（第二行，与摘要文字左缘同轴）：模型原文，不翻译；不可点。 */}
      {groupSummary && (
        <div className="truncate pl-[22px] text-[11.5px] leading-[16px] text-ink-faint" data-tool-group-summary>
          {groupSummary}
        </div>
      )}
      <Collapsible open={open}>
        <div className="ml-[6px] mt-1.5 flex flex-col gap-1.5 border-l-2 border-line pl-3.5">
          {rows.map((row) => (
            <CollapsedRow
              key={row.entries[0]!.id}
              row={row}
              thinkOverrides={thinkOverrides}
              onThinkOverride={onThinkOverride}
            />
          ))}
        </div>
      </Collapsible>
    </div>
  );
}

// ------------------------------------------------------ activity indicator

/** 流末尾是否已有可见的进行态元素（自带 Thinking/Exploring/Generating/
 *  Running/Waiting 标签）— 有则指示器静默，避免同词重复。
 *  与渲染管线的两条同规约定（违反即「指示器静默但画面全空」）：
 *  ① todo 工具行不渲染（buildStream 同规）→ 不算可见活动；
 *  ② 已被 turn_end 封闭的「代」折进 Worked 行不可见（foldFinishedTurns
 *  同规；撞号存量数据里同号新一代位置更晚，不受 closedTurns 影响）。 */
function ActivityIndicator(): JSX.Element {
  return (
    <div className="flex items-baseline gap-2 text-ui">
      {/* 全局进行态指示 — 规范要求品牌 spinner，不用 lucide 图标旋转 */}
      <RowIconSlot className="self-center">
        <BrandSpinner size={14} className="shrink-0 text-accent" />
      </RowIconSlot>
      <span className="font-medium activity-text" data-text="Working…">Working…</span>
    </div>
  );
}

/** 视觉转写进行态指示（用户知情）：主进程 vision.progress 事件驱动。
 *  本次附件与历史补注两批分开显示：本次批进行时先报本次进度；本次批完成后
 *  若历史批仍在转写，切换为「本次图片已转写完成，正在转写历史图片…」，并给
 *  出「跳过历史转写」按钮 —— 用户常常只需要本轮图片，历史图片转写可随时关掉。
 *  text = 视觉模型流式输出的实时快照：指示行下方滚动预览、自动贴底；
 *  多图并发时显示最近产出增量的那张图（imageIndex 0 基，多图时标注图序）。 */
function VisionIndicator({
  sessionId,
  done,
  total,
  startedAt,
  currentDone,
  currentTotal,
  historyDone,
  historyTotal,
  imageIndex,
  text,
}: {
  sessionId: string;
  done: number;
  total: number;
  startedAt: number;
  currentDone?: number;
  currentTotal?: number;
  historyDone?: number;
  historyTotal?: number;
  imageIndex?: number;
  text?: string;
}): JSX.Element {
  const t = useT();
  const skipHistoryVision = useChatStore((s) => s.skipHistoryVision);
  const [skipping, setSkipping] = useState(false);
  const [, setTick] = useState(0);
  const streamRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const timer = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, []);
  // 流式预览自动贴底跟随最新输出。
  useEffect(() => {
    const el = streamRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [text]);
  const sec = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
  const curDone = currentDone ?? 0;
  const curTotal = currentTotal ?? 0;
  const histDone = historyDone ?? 0;
  const histTotal = historyTotal ?? 0;
  const currentActive = curTotal > 0 && curDone < curTotal;
  const historyActive = histTotal > 0 && histDone < histTotal;
  // 按钮只在本轮图片全部完成后出现：它跳过的是「本条消息之前」的历史图片，
  // 本轮图片此时已转写完成，不在跳过范围内。
  const showSkipHistory = historyActive && !currentActive;
  let labelKey: 'visionTranscribing' | 'visionTranscribingCurrent' | 'visionCurrentDoneHistory' | 'visionTranscribingHistory' | 'visionTranscribedSending' =
    'visionTranscribing';
  let labelDone = done;
  let labelTotal = total;
  if (currentActive) {
    labelKey = 'visionTranscribingCurrent';
    labelDone = curDone;
    labelTotal = curTotal;
  } else if (historyActive) {
    labelKey = curTotal > 0 ? 'visionCurrentDoneHistory' : 'visionTranscribingHistory';
    labelDone = histDone;
    labelTotal = histTotal;
  } else if (total > 0 && done >= total) {
    labelKey = 'visionTranscribedSending';
  }
  const onSkipHistory = (): void => {
    if (skipping || !historyActive) return;
    setSkipping(true);
    void skipHistoryVision(sessionId).finally(() => setSkipping(false));
  };
  const label = t(labelKey, { done: labelDone, total: labelTotal, sec });
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-1.5 text-ui">
        {/* 与 ActivityIndicator 同规：品牌 spinner（Lv1）+ activity-text 双层流光文案 */}
        <BrandSpinner size={14} className="self-center shrink-0 text-accent" />
        <span className="font-medium activity-text" data-text={label}>{label}</span>
        {showSkipHistory ? (
          <IconButton
            onClick={onSkipHistory}
            disabled={skipping}
            bare
            label={t('visionSkipHistoryTitle')}
            className="shrink-0 rounded-md border border-line bg-bg-panel px-1.5 py-0.5 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-60"
          >
            {skipping ? t('visionSkippingHistory') : t('visionSkipHistory')}
          </IconButton>
        ) : null}
      </div>
      {text ? (
        <div
          ref={streamRef}
          className="max-h-28 overflow-y-auto whitespace-pre-wrap rounded-lg border border-line bg-bg-panel px-2 py-1.5 font-mono text-[11px] leading-[1.5] text-ink-soft"
        >
          {imageIndex !== undefined && total > 1 ? `【图片 ${imageIndex + 1}】` : ''}
          {text}
        </div>
      ) : null}
    </div>
  );
}
