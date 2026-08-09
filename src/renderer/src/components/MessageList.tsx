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

import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Clock, Telescope, TerminalSquare } from 'lucide-react';

import type { UnifiedMessage } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import MessageItem, { Collapsible, ShellCard, ThinkingBlock, ToolLine, fmtDuration, toolLabel } from './MessageItem';
import { BrandSpinner } from './brand';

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
    // 空计划不渲染（避免空 wrapper 擑大 flex gap）。
    if (m.kind === 'plan' && m.entries.length === 0) continue;
    // 已定稿的空 text 段同理跳过（个别引擎回合里会留下空段，
    // 空 md-body 也会白占一个 gap 槽位）；流式中的保留——正在往里写。
    if (m.kind === 'text' && !m.streaming && !m.planDoc && !m.text.trim()) continue;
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
    if (it.type === 'tools') return true;
    const m = it.msg;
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

export default function MessageList({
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
  const items = foldFinishedTurns(buildStream(messages), messages);
  return (
    <>
      {items.map((it) =>
        it.type === 'msg' ? (
          <div key={it.msg.id} data-msg-id={it.msg.id}>
            <MessageItem msg={it.msg} sessionId={sessionId} />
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
      {(status === 'running' || status === 'awaiting' || sending) && !hasVisibleActivity(messages) && <ActivityIndicator />}
    </>
  );
}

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
      <button onClick={() => setOpen(!open)} className="group flex items-center gap-1.5">
        <Clock size={13} className="shrink-0 text-ink-faint transition group-hover:text-ink-soft" />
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

  // 进行中 → 活动窗（不可折叠；1~3 行渐进增高，3 行后恒定）。
  if (active) return <ActivityWindow gkind={gkind} entries={entries} />;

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
  return <ToolSummary Icon={gkind === 'shell' ? TerminalSquare : Telescope} summary={summary} failed={failed} entries={entries} gkind={gkind} />;
}

/** 进行中的活动窗：状态行（品牌 spinner + 动词流光 + 步数·用时）
 *  + 扫描线 + 历史视窗。视窗按可见行数 20/40/60px 渐进——1~2 行时收紧
 *  不留空档（早先固定 60px，仅 1 行时该行被钉在视窗底部，扫描线与明细
 *  行之间空出 40px 大缝）；3 行后定高不再增长。内容底部对齐，新行推入、
 *  旧行溢出顶部被渐隐遮罩吞掉（遮罩仅在溢出时启用，否则会把仅有的行
 *  也淡掉）。只渲染尾部若干行（完整历史在折叠态可查）。 */
function ActivityWindow({ gkind, entries }: { gkind: GroupKind; entries: GroupEntry[] }): JSX.Element {
  const start = entries[0]?.createdAt ?? Date.now();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  // 遮罩视窗内无法行内展开（会被裁切），故被点开的思考正文
  // 渲染到视窗下方（抽屉）——用户主动展开，允许的高度变化。
  const [openThink, setOpenThink] = useState<string | null>(null);
  const steps = entries.filter((e) => e.kind === 'tool_call').length;
  const tail = entries.slice(-8);
  // 视窗行数封顶 3 行；超过即溢出（启用顶部渐隐遮罩吞旧行）。
  const rows = Math.min(tail.length, 3);
  const overflowing = tail.length > rows;
  const revealed = openThink
    ? (entries.find((e) => e.id === openThink && e.kind === 'thinking') as ThinkMsg | undefined)
    : undefined;
  return (
    <div className="text-ui">
      <div className="flex items-baseline gap-2" style={{ height: 22 }}>
        <BrandSpinner size={14} className="shrink-0 self-center text-accent" />
        <span className="shimmer-text text-[12.5px] font-medium leading-[22px]">{gkind === 'shell' ? 'Running' : 'Exploring'}</span>
        <span className="ml-auto shrink-0 font-mono text-[11px] leading-none tabular-nums text-ink-faint">
          {steps > 0 ? `${steps} ${steps === 1 ? 'step' : 'steps'} · ` : ''}
          {fmtElapsed(now - start)}
        </span>
      </div>
      <div className="tool-scan my-[3px]" />
      <div
        className="overflow-hidden transition-[height] duration-150 ease-out"
        style={{
          // 行高 20px × min(行数, 3)：1~2 行时视窗随之收窄，消除状态行与
          // 明细行之间的空档；3 行后定高，增高由外层 ResizeObserver 贴底跟随。
          height: rows * 20,
          WebkitMaskImage: overflowing ? 'linear-gradient(to bottom, transparent 0, #000 22px)' : undefined,
          maskImage: overflowing ? 'linear-gradient(to bottom, transparent 0, #000 22px)' : undefined,
        }}
      >
        <div className="flex min-h-full flex-col justify-end">
          {tail.map((e) => (
            <CompactRow
              key={e.id}
              entry={e}
              expanded={openThink === e.id}
              onToggle={() => setOpenThink((prev) => (prev === e.id ? null : e.id))}
            />
          ))}
        </div>
      </div>
      {/* 展开的思考正文（阐述推理——真内容，区别于工具行）。 */}
      {revealed && <ThinkingReveal text={revealed.text} streaming={revealed.streaming} />}
    </div>
  );
}

/** 活动窗内的单行紧凑态（20px）：3px 状态刻度 + 动词 + 对象 + 辅助数。
 *  工具行纯知情不可展；思考行是真推理内容，带箭头可点击展开（正文在
 *  视窗下方阐述）。 */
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
    return (
      <button
        onClick={() => hasText && onToggle?.()}
        className={`group flex w-full items-baseline gap-2 text-left ${hasText ? '' : 'cursor-default'}`}
        style={{ height: 20 }}
      >
        <span className={`h-[11px] w-[3px] shrink-0 self-center rounded-full ${running ? 'bg-accent tool-tick-run' : 'bg-ink-faint/50'}`} />
        <span className={`shrink-0 text-[12px] leading-[20px] ${running ? 'shimmer-text font-medium' : 'text-ink-soft'}`}>Thinking</span>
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
  const matches = entry.content?.matches;
  return (
    <div className="flex items-baseline gap-2" style={{ height: 20 }}>
      <span className={`h-[11px] w-[3px] shrink-0 self-center rounded-full ${running ? 'bg-accent tool-tick-run' : failed ? 'bg-err' : 'bg-ink-faint/50'}`} />
      <span className={`shrink-0 text-[12px] leading-[20px] ${running ? 'shimmer-text font-medium' : failed ? 'text-err' : 'text-ink-soft'}`}>{verb}</span>
      {object && object !== verb && (
        <span className="min-w-0 truncate font-mono text-[11.5px] leading-[1.2] text-ink-faint">{object}</span>
      )}
      {matches != null && !running && (
        <span className="ml-auto shrink-0 text-[10.5px] leading-none tabular-nums text-ink-faint/80">{matches}</span>
      )}
      {failed && <span className="ml-auto shrink-0 text-[10.5px] leading-none text-err">failed</span>}
    </div>
  );
}

/** 活动窗内思考行展开后的推理正文（视窗下方，不受遮罩限高）：
 *  流式中自动贴底，与 ThinkingBlock 正文同样式。 */
function ThinkingReveal({ text, streaming }: { text: string; streaming: boolean }): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (streaming && ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [text, streaming]);
  return (
    <div
      ref={ref}
      className="ml-[5px] mt-1.5 max-h-56 overflow-y-auto whitespace-pre-wrap border-l-2 border-line pl-3.5 text-[12.5px] leading-6 text-ink-faint [overflow-wrap:anywhere]"
    >
      {text}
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
}: {
  Icon: typeof Telescope;
  summary: string;
  failed: number;
  entries: GroupEntry[];
  gkind: GroupKind;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <div className="text-ui">
      <button onClick={() => setOpen(!open)} className="group flex items-center gap-1.5">
        <Icon size={13} className="shrink-0 text-ink-faint transition group-hover:text-ink-soft" />
        <span className="text-ink-faint transition group-hover:text-ink-soft">{summary}</span>
        {failed > 0 && <span className="shrink-0 text-[11.5px] text-err">{failed} failed</span>}
        {open ? (
          <ChevronDown size={12} className="shrink-0 text-ink-faint" />
        ) : (
          <ChevronRight size={12} className="shrink-0 text-ink-faint opacity-0 transition group-hover:opacity-100" />
        )}
      </button>
      <Collapsible open={open}>
        <div className="ml-[5px] mt-1.5 flex flex-col gap-1.5 border-l-2 border-line pl-3.5">
          {entries.map((e) =>
            e.kind === 'thinking' ? (
              <ThinkingBlock
                key={e.id}
                text={e.text}
                streaming={e.streaming}
                createdAt={e.createdAt}
                durationMs={e.durationMs}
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

/** 活动窗计时：秒级用时（<60s 显 Ns，否则 Nm Ns）。 */
function fmtElapsed(ms: number): string {
  const s = Math.max(0, ms) / 1000;
  if (s < 60) return `${Math.round(s)}s`;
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
    <div className="flex items-baseline gap-1.5 text-ui">
      {/* 全局进行态指示 — 规范要求品牌 spinner，不用 lucide 图标旋转 */}
      <BrandSpinner size={14} className="self-center" />
      <span className="shimmer-text font-medium">Working…</span>
    </div>
  );
}
