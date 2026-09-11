/**
 * MessageList — 消息流渲染层（ChatView / SideChatPanel 共用）：
 * 1. 连续的同类工具调用聚合成可折叠组（qoder 风格）：
 *    - explore 组（read/search/fetch）：进行中 "Exploring" 展开明细流，
 *      结束自动折叠成 "Explored N files · M searches"；
 *    - shell 组（execute）：进行中 "Running" 展开命令卡流，结束自动
 *      折叠成 "Ran N commands"（带失败计数）。
 *    两类组都允许思考段并入组内渲染（Thought 行不切断分组）。
 * 2. 流尾挂活动指示器：仅在静默空窗期（末尾没有任何可见进行态）
 *    显示旋转 ✻ + "Working…"。思考/探索/编辑/命令/审批各块自带
 *    进行态标签，指示器不再重复同一个词（避免两行 Thinking 挨着）。
 */

import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Clock, Telescope, TerminalSquare } from 'lucide-react';

import type { TurnUsageCost, TurnUsageCostRequest, UnifiedMessage } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { useT } from '../i18n';
import MessageItem, { Collapsible, RowIconSlot, ShellCard, ThinkingBlock, ToolLine, fmtDuration, fmtSeconds, toolLabel } from './MessageItem';
import { BrandSpinner } from './brand';
import { buildTurnConclusions } from './turnConclusion';
import { isFenceOnlyText } from '../mdFence';

type ToolMsg = Extract<UnifiedMessage, { kind: 'tool_call' }>;
type ThinkMsg = Extract<UnifiedMessage, { kind: 'thinking' }>;
type GroupEntry = ToolMsg | ThinkMsg;
type GroupKind = 'explore' | 'shell';

const EXPLORE_KINDS = new Set(['read', 'search', 'fetch']);

/** 该工具调用归属哪类可折叠组（null = 不入组，单独渲染）。 */
function groupKindOf(m: ToolMsg): GroupKind | null {
  if (EXPLORE_KINDS.has(m.toolKind)) return 'explore';
  if (m.toolKind === 'execute') return 'shell';
  return null;
}

type StreamItem =
  | { type: 'msg'; msg: UnifiedMessage }
  | { type: 'tools'; id: string; gkind: GroupKind; entries: GroupEntry[] };

function buildStream(messages: UnifiedMessage[]): StreamItem[] {
  const items: StreamItem[] = [];
  for (const m of messages) {
    // 空计划不渲染（避免空 wrapper 撑大 flex gap）；会话级待办卡（引擎持久
    // 待办的启动回填，turnId=0）不属于任何回合，只喂输入框上方 PlanWidget，
    // 不落对话流 —— 否则恢复会话后卡片拖在最后一回合统计行后面。
    if (m.kind === 'plan' && (m.entries.length === 0 || m.sessionLevel === true || m.turnId === 0)) continue;
    // 已定稿的空 text 段同理跳过（个别引擎回合里会留下空段，
    // 空 md-body 也会白占一个 gap 槽位）；流式中的保留——正在往里写。
    if (m.kind === 'text' && !m.streaming && !m.planDoc && !m.text.trim()) continue;
      // 引擎在工具调用之间吐出的裸 ``` / ~~~ 围栏碎片：不是真实代码块，
      // 渲染成空代码块卡片也会切断工具分组，直接跳过。
      if (m.kind === 'text' && !m.planDoc && isFenceOnlyText(m.text)) continue;
    // 已作答的授权/提问不留痕——授权结果不展示（只在进行中给一行知情提示），
    // 空 wrapper 也会撑出多余 flex gap，故在建流阶段整体跳过。
    if (m.kind === 'permission' && m.answeredOptionId !== undefined) continue;
    // todowrite/todoread 工具行不渲染 — 内容已由内联 To-dos 卡片呈现。
    if (m.kind === 'tool_call' && (m.toolName ?? '').toLowerCase().includes('todo')) continue;
    if (m.kind === 'tool_call') {
      const gk = groupKindOf(m);
      if (gk) {
        const last = items[items.length - 1];
        if (last && last.type === 'tools' && last.gkind === gk) {
          last.entries.push(m);
          continue;
        }
        // 紧邻的前一段思考回拉并入新组（qoder：组可以 Thought 行开头）。
        if (last && last.type === 'msg' && last.msg.kind === 'thinking') {
          items[items.length - 1] = { type: 'tools', id: `tools-${m.id}`, gkind: gk, entries: [last.msg, m] };
          continue;
        }
        items.push({ type: 'tools', id: `tools-${m.id}`, gkind: gk, entries: [m] });
        continue;
      }
    }
    // 工具间隙的思考不切断分组 — 作为组内 Thought 行继续收集。
    if (m.kind === 'thinking') {
      const last = items[items.length - 1];
      if (last && last.type === 'tools') {
        last.entries.push(m);
        continue;
      }
    }
    items.push({ type: 'msg', msg: m });
  }
  return items;
}

// --------------------------------------------- turn-level "Worked for" fold

type RenderItem = StreamItem | { type: 'worked'; key: string; durationMs?: number; items: StreamItem[] };

/** 过程块判定（思考 / 独立工具 / 工具组）— trailing text 分界用。 */
const isProcessItem = (it: StreamItem): boolean =>
  it.type === 'tools' || (it.type === 'msg' && (it.msg.kind === 'thinking' || it.msg.kind === 'tool_call'));

/**
 * 回合级二次坦缩（codex 桌面版 “Worked for Xm Xs” 同款）：只对「已有
 * turn_end 的回合」生效 — 把该回合的过程块（思考 / 工具组 / 独立工具 /
 * 夹在中间的陈述 text）归入一个 Worked for 折叠行；回合末尾的 trailing
 * text（最终结论）、To-dos / Plan 文档卡、error / system / turn_end / 用户
 * 气泡保持可见。进行中回合（无 turn_end）完全走现状渲染，折叠只在回合
 * 边界发生一次，不破坏活动窗/流式贴底体验。
 */
function foldFinishedTurns(items: StreamItem[], messages: UnifiedMessage[]): RenderItem[] {
  // 回合「代」划分：同一 turnId 一旦被 turn_end 封闭，之后再出现的同号
  // 消息属于新一代 —— 引擎切换/重启后 turnId 从 1 重计的存量数据会撞号
  // （新数据已由主进程重映射保证全局唯一，这里兜底存量）；折叠以「代」
  // 为单位，进行中的代（其后无 turn_end）永不折叠。
  const genOf = new Map<string, number>(); // message.id → 代
  const turnEnds = new Map<string, { durationMs?: number; createdAt: number }>(); // 代键 → turn_end（Worked for 的数据源）
  const nextGen = new Map<number, number>();
  for (const m of messages) {
    const gen = nextGen.get(m.turnId) ?? 0;
    genOf.set(m.id, gen);
    if (m.kind === 'turn_end') {
      turnEnds.set(m.turnId + '#' + gen, { durationMs: m.durationMs, createdAt: m.createdAt });
      nextGen.set(m.turnId, gen + 1);
    }
  }
  if (turnEnds.size === 0) return items;

  const itemGenKey = (it: StreamItem): string => {
    const head = it.type === 'msg' ? it.msg : it.entries[0]!;
    return head.turnId + '#' + (genOf.get(head.id) ?? 0);
  };

  // 各回合最后一个过程块的位置 — 之后的 text 是最终结论（pinned）。
  const lastProcessIdx = new Map<string, number>();
  items.forEach((it, i) => {
    if (isProcessItem(it)) lastProcessIdx.set(itemGenKey(it), i);
  });
  // 各回合最后一个 text 段的位置 — 若该位置在最后一个过程块之后，则
  // 存在真正的 trailing text（最终结论）；否则整段 text 都是中间陈述。
  const lastTextIdx = new Map<string, number>();
  items.forEach((it, i) => {
    if (it.type === 'msg' && it.msg.kind === 'text' && !it.msg.planDoc) {
      lastTextIdx.set(itemGenKey(it), i);
    }
  });

  const collapsed = (it: StreamItem, i: number): boolean => {
    const key = itemGenKey(it);
    if (!turnEnds.has(key)) return false; // 进行中回合一律走现状。
    if (it.type === 'tools') {
      // 组内有仍在跑的卡（异步后台工具跨回合执行）→ 整组不折叠，保住实时进度。
      return !it.entries.some((e) => e.kind === 'tool_call' && (e.status === 'in_progress' || e.status === 'pending'));
    }
    const m = it.msg;
    // 仍在跑的子代理卡（claude 异步 Agent 跨回合执行是常态）不折叠 —— 折进
    // 「Worked for」会把卡内实时进度行藏起来，用户看不到它还在干活。
    if (m.kind === 'tool_call' && (m.status === 'in_progress' || m.status === 'pending')) return false;
    if (m.kind === 'thinking' || m.kind === 'tool_call') return true;
    // 中间陈述 text（在末个过程块之前）收进折叠；trailing / planDoc 保持可见。
    // 关键修正：仅当存在真正的 trailing text（最后一个 text 段位于最后一个
    // 过程块之后）时，中间的 text 才折叠。若整段只有一个 text 段（无论前面
    // 是否有工具调用），该 text 就是最终结论，必须保持可见——否则会出现
    // 「Worked for 下面只剩 token 统计、正文全被吞」的过度折叠。
    if (m.kind === 'text' && !m.planDoc) {
      const hasTrailing = (lastTextIdx.get(key) ?? -1) > (lastProcessIdx.get(key) ?? -1);
      return hasTrailing && i < (lastProcessIdx.get(key) ?? -1);
    }
    return false; // user / plan / turn_end / system / error / ask_user … 均 pinned。
  };

  const rendered: RenderItem[] = [];
  const workedByTurn = new Map<string, Extract<RenderItem, { type: 'worked' }>>();
  items.forEach((it, i) => {
    if (!collapsed(it, i)) {
      rendered.push(it);
      return;
    }
    const key = itemGenKey(it);
    let w = workedByTurn.get(key);
    if (!w) {
      const end = turnEnds.get(key)!;
      // 历史数据缺 durationMs → 退回「首个过程块 → turn_end」时间跨度。
      const start = it.type === 'msg' ? it.msg.createdAt : it.entries[0]!.createdAt;
      const fallback = end.createdAt > start ? end.createdAt - start : undefined;
      w = { type: 'worked', key, durationMs: end.durationMs ?? fallback, items: [] };
      workedByTurn.set(key, w);
      rendered.push(w);
    }
    w.items.push(it);
  });
  return rendered;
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
  const items = useMemo(() => foldFinishedTurns(buildStream(messages), messages), [messages]);
  const turnConclusions = useMemo(() => buildTurnConclusions(messages), [messages]);
  const visibleActivity = useMemo(() => hasVisibleActivity(messages), [messages]);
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
            />
          </div>
        ) : it.type === 'tools' ? (
          <div key={it.id} data-msg-id={it.entries[0]!.id}>
            <ToolGroup gkind={it.gkind} entries={it.entries} />
          </div>
        ) : (
          <div key={`worked-${it.key}`} data-msg-id={it.items[0]!.type === 'msg' ? (it.items[0] as Extract<StreamItem, { type: 'msg' }>).msg.id : (it.items[0] as Extract<StreamItem, { type: 'tools' }>).entries[0]!.id}>
            <WorkedFor durationMs={it.durationMs} items={it.items} sessionId={sessionId} />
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
      {(status === 'running' || status === 'awaiting' || sending || dispatching) && !vision && !visibleActivity && <ActivityIndicator />}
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
}: {
  durationMs?: number;
  items: StreamItem[];
  sessionId: string;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <div className="text-ui">
      <button onClick={() => setOpen(!open)} className="group flex items-center gap-2">
        <RowIconSlot>
          <Clock size={13} className="shrink-0 text-ink-faint transition group-hover:text-ink-soft" />
        </RowIconSlot>
        <span className="text-ink-faint transition group-hover:text-ink-soft">
          Worked{durationMs != null && durationMs > 0 ? ` for ${fmtDuration(durationMs)}` : ''}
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
            it.type === 'msg' ? (
              <MessageItem key={it.msg.id} msg={it.msg} sessionId={sessionId} />
            ) : (
              <ToolGroup key={it.id} gkind={it.gkind} entries={it.entries} />
            ),
          )}
        </div>
      </Collapsible>
    </div>
  );
}

// -------------------------------------------------------------- tool group

/** 工具活动组（explore / shell）—— 活动窗方案：
 *  进行中 = 状态行 + 1px 扫描线 + 历史视窗（按可见行数 20/40/60px 渐进，
 *  3 行封顶；新行从底部推入、旧行上移到顶部被渐隐遮罩吞掉），回合结束
 *  坍缩成单行摘要，点击展开完整历史（含各行的输出/diff 查看入口）。
 *  3 行后高度恒定不随步数增长，「进行→折叠」的高度突变只发生一次且在
 *  回合边界，页面跳动被压到最小。 */
function ToolGroup({ gkind, entries }: { gkind: GroupKind; entries: GroupEntry[] }): JSX.Element {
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

  // 进行中 → 活动窗（不可折叠；1~3 行渐进增高，3 行后恒定）。
  if (active) {
    return <ActivityWindow gkind={gkind} entries={entries} thinkOverrides={thinkOverrides} onThinkOverride={setThinkOverride} />;
  }

  // 已完成 → 单行摘要，点击展开完整历史。
  const failed = tools.filter((m) => m.status === 'failed').length;
  let summary: string;
  if (gkind === 'shell') {
    summary = `Ran ${tools.length} ${tools.length === 1 ? 'command' : 'commands'}`;
  } else {
    const files = tools.filter((m) => m.toolKind === 'read').length;
    const searches = tools.length - files;
    const parts: string[] = [];
    if (files > 0) parts.push(`${files} ${files === 1 ? 'file' : 'files'}`);
    if (searches > 0) parts.push(`${searches} ${searches === 1 ? 'search' : 'searches'}`);
    summary = `Explored ${parts.join(' · ')}`;
  }
  return (
    <ToolSummary
      Icon={gkind === 'shell' ? TerminalSquare : Telescope}
      summary={summary}
      failed={failed}
      entries={entries}
      gkind={gkind}
      open={summaryOpen}
      onOpenChange={setSummaryOpen}
      thinkOverrides={thinkOverrides}
      onThinkOverride={setThinkOverride}
    />
  );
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
  gkind,
  entries,
  thinkOverrides,
  onThinkOverride,
}: {
  gkind: GroupKind;
  entries: GroupEntry[];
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
  const steps = entries.filter((e) => e.kind === 'tool_call').length;
  const tail = entries.slice(-8);
  const tailIds = new Set(tail.map((e) => e.id));
  const openInTail = tail.some((e) => e.kind === 'thinking' && isThinkOpen(e.id));
  // 视窗行数封顶 3 行。折叠态 only render 最后 N 条 → 底部行严格 = 最新条目；
  // 展开态 render 全 tail（行数仍按 min(8,3) 用于高度 fallback，正式高度靠内容自决）。
  const windowRows = Math.min(tail.length, 3);
  const visibleTail = openInTail ? tail : tail.slice(-windowRows);
  const rows = visibleTail.length;

  // 被展开的思考行已滚出尾部视窗（不在 tail 内）时，正文仍渲染到视窗下方。
  const revealed = entries.filter(
    (e): e is ThinkMsg => e.kind === 'thinking' && isThinkOpen(e.id) && !tailIds.has(e.id),
  );
  return (
    <div className="text-ui">
      <div className="flex items-baseline gap-2" style={{ height: 22 }}>
        <RowIconSlot className="self-center">
          <BrandSpinner size={14} className="shrink-0 text-accent" />
        </RowIconSlot>
        <span className="activity-text text-[12.5px] font-medium leading-[22px]" data-text={gkind === 'shell' ? 'Running' : 'Exploring'}>{gkind === 'shell' ? 'Running' : 'Exploring'}</span>
        <span className="ml-auto shrink-0 font-mono text-[11px] leading-[22px] tabular-nums text-ink-faint">
          {steps > 0 ? `${steps} ${steps === 1 ? 'step' : 'steps'} · ` : ''}
          {fmtElapsed(now - start)}
        </span>
      </div>
      <div className="tool-scan my-[3px]" />
      <div
        className="overflow-hidden transition-[height] duration-150 ease-out"
        style={{
          // 行高 20px × N：1~2 行时视窗随之收窄，消除状态行与明细行之间的空档；
          // N=3 后定高不再增长。思考行展开（手风琴）期间解除定高让正文落地。
          // 顶部渐隐遮罩仅在折叠态 + 有「被裁掉」的更早条目时启用，提示用户
          // 上方还有历史（见 ToolSummary 展开入口）。
          height: openInTail ? undefined : rows * 20,
          WebkitMaskImage: !openInTail && tail.length > windowRows ? 'linear-gradient(to bottom, transparent 0, #000 22px)' : undefined,
          maskImage: !openInTail && tail.length > windowRows ? 'linear-gradient(to bottom, transparent 0, #000 22px)' : undefined,
        }}
      >
        <div className={`flex flex-col ${openInTail ? '' : 'min-h-full justify-end'}`}>
          {visibleTail.map((e) => (
            <div key={e.id}>
              <CompactRow
                entry={e}
                expanded={isThinkOpen(e.id)}
                onToggle={() => toggleThink(e.id)}
              />
              {/* 展开的思考正文（阐述推理——真内容，区别于工具行）内联在该行正下方。 */}
              {isThinkOpen(e.id) && e.kind === 'thinking' && <ThinkingReveal text={e.text} streaming={e.streaming} />}
            </div>
          ))}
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
 *  风琴式内联在该行正下方）。 */
function CompactRow({
  entry,
  expanded,
  onToggle,
}: {
  entry: GroupEntry;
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
  const running = entry.status === 'in_progress' || entry.status === 'pending';
  const failed = entry.status === 'failed';
  const isShell = entry.toolKind === 'execute';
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
      {failed && <span className="ml-auto shrink-0 text-[10.5px] leading-[20px] text-err">failed</span>}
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
          WebkitMaskImage: hasScrolledTop
            ? 'linear-gradient(to bottom, transparent 0px, rgba(0, 0, 0, 0.22) 20px, #000 40px, #000 100%)'
            : undefined,
          maskImage: hasScrolledTop
            ? 'linear-gradient(to bottom, transparent 0px, rgba(0, 0, 0, 0.22) 20px, #000 40px, #000 100%)'
            : undefined,
        }}
      >
        {text.trimEnd()}
      </div>
    </div>
  );
}

/** 完成态摘要行：图标 + 概览（Explored/Ran …），点击展开完整历史。
 *  展开区沿用原明细：explore → ToolLine、shell → ShellCard（含输出查看）、
 *  思考 → ThinkingBlock。 */
function ToolSummary({
  Icon,
  summary,
  failed,
  entries,
  gkind,
  open,
  onOpenChange,
  thinkOverrides,
  onThinkOverride,
}: {
  Icon: typeof Telescope;
  summary: string;
  failed: number;
  entries: GroupEntry[];
  gkind: GroupKind;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  thinkOverrides: Record<string, boolean>;
  onThinkOverride: (id: string, open: boolean) => void;
}): JSX.Element {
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
      <Collapsible open={open}>
        <div className="ml-[6px] mt-1.5 flex flex-col gap-1.5 border-l-2 border-line pl-3.5">
          {entries.map((e) =>
            e.kind === 'thinking' ? (
              <ThinkingBlock
                key={e.id}
                text={e.text}
                streaming={e.streaming}
                createdAt={e.createdAt}
                durationMs={e.durationMs}
                expanded={thinkOverrides[e.id] === true}
                onExpandedChange={(next) => onThinkOverride(e.id, next)}
              />
            ) : gkind === 'shell' ? (
              <ShellCard key={e.id} msg={e} />
            ) : (
              <ToolLine key={e.id} msg={e} />
            ),
          )}
        </div>
      </Collapsible>
    </div>
  );
}

/** 活动窗计时：秒级一位小数，整秒去掉 .0（7s / 7.5s / 1m 2s）。
 *  直接取整会丢 <500ms，快速思考会误导成「Thought for 0s」。 */
export function fmtElapsed(ms: number): string {
  const s = Math.max(0, ms) / 1000;
  if (s < 60) return `${fmtSeconds(s)}s`;
  return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
}

// ------------------------------------------------------ activity indicator

/** 流末尾是否已有可见的进行态元素（自带 Thinking/Exploring/Generating/
 *  Running/Waiting 标签）— 有则指示器静默，避免同词重复。
 *  与渲染管线的两条同规约定（违反即「指示器静默但画面全空」）：
 *  ① todo 工具行不渲染（buildStream 同规）→ 不算可见活动；
 *  ② 已被 turn_end 封闭的「代」折进 Worked 行不可见（foldFinishedTurns
 *  同规；撞号存量数据里同号新一代位置更晚，不受 closedTurns 影响）。 */
function hasVisibleActivity(messages: UnifiedMessage[]): boolean {
  const closedTurns = new Set<number>(); // 倒扫途中已遇 turn_end 的 turnId
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.kind === 'turn_end') {
      closedTurns.add(m.turnId);
      continue;
    }
    if (closedTurns.has(m.turnId)) continue;
    if (m.kind === 'user') return false;
    if (m.kind === 'tool_call' && (m.toolName ?? '').toLowerCase().includes('todo')) continue;
    if ((m.kind === 'thinking' || m.kind === 'text') && m.streaming) return true;
    if (m.kind === 'tool_call' && (m.status === 'in_progress' || m.status === 'pending')) return true;
    if ((m.kind === 'permission' || m.kind === 'ask_user') && m.answeredOptionId === undefined) return true;
  }
  return false;
}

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
          <button
            onClick={onSkipHistory}
            disabled={skipping}
            title={t('visionSkipHistoryTitle')}
            className="shrink-0 rounded-md border border-line bg-bg-panel px-1.5 py-0.5 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-60"
          >
            {skipping ? t('visionSkippingHistory') : t('visionSkipHistory')}
          </button>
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
