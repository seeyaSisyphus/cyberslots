/**
 * SubagentTranscript — 子代理「自己的对话」视图（展开即像主对话一样读）。
 *
 * 数据链路：适配层把子代理的过程流按条目下发（SubagentTranscriptEntry）→
 * chatStore 按 seq 合并成完整转录 → 本组件用 `@shared/subagentTranscript`
 * 还原成消息流 → 走与主对话同一条 `@shared/turnFold` 分组/折叠规则
 * （buildStream 的连续活动分组、collapseSnapshotRuns 的同签名快照 `×N`、
 * foldFinishedTurns 的 `Worked for`）。
 *
 * 视觉刻意与主对话同构：思考块开合、按类别计数的活动组摘要（同源
 * `@shared/toolPresentation`）、工具行展开看输出、正文 markdown —— 直接复用
 * MessageItem 已导出的那些组件，不新造第二套风格。
 *
 * 两种承载：
 *  - `SubagentTranscript`：卡内就地展开（限高内滚，进行中贴底跟随）；
 *  - `SubagentTranscriptModal`：⤢ 全屏模态（Esc / 点遮罩 / ✕ 关闭，复刻 RaceView.LaneZoom
 *    的遮罩壳）。**内容只读**；后台子代理运行中时 header 提供「停止」生命周期动作
 *    （与内容编辑无关，见契约 343 的措辞）。
 */
import { useMemo, useState, type CSSProperties, type ReactNode } from 'react';

import { ChevronDown, ChevronRight, CircleAlert, CircleCheck, CircleSlash, Clock, Square, X } from 'lucide-react';

import type { SubagentTranscriptEntry, UnifiedMessage, WorkflowAgentState } from '@shared/types';
import {
  buildTranscriptMessages,
  isLongSubagentBody,
  isReceiptRowRedundant,
  isSummaryRedundantByTranscript,
  SUBAGENT_LONG_BODY_CHARS,
  SUBAGENT_PROMPT_ID,
  SUBAGENT_TRANSCRIPT_WINDOW,
  tailWindowStart,
  type TranscriptMessage,
} from '@shared/subagentTranscript';
import { buildStream, collapseSnapshotRuns, foldFinishedTurns, type CollapsedRow, type GroupEntryOf, type RenderItemOf, type StreamItemOf } from '@shared/turnFold';
import { formatActivitySummary, summarizeActivity, toolPresentationOf } from '@shared/toolPresentation';
import { fmtDurationShort, fmtTokens, fmtElapsed } from '@shared/format';
import { Collapsible, MdCode, RowIconSlot, ShellCard, SnapshotRun, ThinkingBlock, ToolLine, UserBubble } from './MessageItem';
import { BrandSpinner } from './brand';
import ColumnOverlay from './ColumnOverlay';
import MdLink from './MdLink';
import { MdRender } from './MdRender';
import { useT } from '../i18n';
import { useEscClose } from '../hooks/useEscClose';
import { useOverlayTransition } from '../hooks/useOverlayTransition';
import { useStickToBottom } from '../hooks/useStickToBottom';
import { MOTION_MODAL } from '../lib/motionTokens';

type TxMessage = TranscriptMessage;
type TxStreamItem = StreamItemOf<TxMessage>;
type TxRenderItem = RenderItemOf<TxMessage>;
type GroupEntry = GroupEntryOf<TxMessage>;
type ToolCallMsg = Extract<UnifiedMessage, { kind: 'tool_call' }>;

/** 转录消息与 UnifiedMessage 的工具卡同形（前者是后者的最小子集），
 *  在这里做唯一一次收口转换，下游组件签名保持主对话原样。 */
function asToolCall(m: TxMessage): ToolCallMsg {
  return {
    kind: 'tool_call',
    id: m.id,
    turnId: m.turnId,
    toolCallId: m.toolCallId ?? m.id,
    title: m.title ?? m.toolName ?? 'tool',
    toolKind: m.toolKind ?? 'other',
    toolName: m.toolName,
    status: (m.status ?? 'completed') as ToolCallMsg['status'],
    content: m.content,
    createdAt: m.createdAt,
  } as ToolCallMsg;
}

/** 流项稳定 key（tools 组用组 id，消息用消息 id）——与主对话 streamItemKey 同口径。 */
function entryKey(it: TxStreamItem): string {
  return it.type === 'tools' ? it.id : it.msg.id;
}

/** 渲染项稳定 key（worked 段用段 key，其余同流项口径）——与 TailWindowed 的 keyOf 同规。 */
function renderItemKey(it: TxRenderItem): string {
  return it.type === 'worked' ? `w-${it.key}` : entryKey(it);
}

/**
 * 条目层尾部窗口宽度 —— **显示层**刀口：不改数据、不删内容，只决定哪些条目
 * 「此刻」进 DOM（往上点几次后与全量渲染逐条等同）。
 *
 * 值本身已**下沉到 `@shared/subagentTranscript`**（`SUBAGENT_TRANSCRIPT_WINDOW`，
 * 双端唯一真源；依据见那边的注释）。这里保留同名别名只为不破坏既有导入面
 * （本文件单测直接从本模块 import）—— **不要再把数字写回来**，`engineParity` 的
 * `deny.local-transcript-window` 规则会拦下。
 */
export const TRANSCRIPT_ITEM_WINDOW = SUBAGENT_TRANSCRIPT_WINDOW;

/** 单条正文的「超大」阈值（字符数）——超过即默认收起，点开才把 markdown 挂进 DOM。
 *  真源同上（`SUBAGENT_LONG_BODY_CHARS`）；别名保留给既有导入面。 */
export const TRANSCRIPT_LONG_BODY_CHARS = SUBAGENT_LONG_BODY_CHARS;

/**
 * 长正文折叠状态 —— **桌面唯一实现**（过程流正文 / 任务书 / 结果摘要共用同一口径）。
 * 「算不算超大」由 `@shared/subagentTranscript` 的 `isLongSubagentBody` 判定（双端同源）。
 *
 * 「一旦展开过就不再自动回落」：正文随流式 delta 长大，跨过阈值那一帧若按「超阈值即
 * 收起」重算，正在读的正文会从眼前被折叠掉（用户看着正文读到一半，正文变成一行按钮）。
 * 故「已平铺在屏上」是一个**钉住态**（`pinned`）：钉住时保持展开，只有用户显式点
 * 「折叠」才解除。首帧即超阈值（打开一张历史卡）的默认收起 —— 折叠的钱只花在
 * 「一眼看不完且没人在读」的正文上。
 */
function useLongBodyFold(text: string): { long: boolean; expanded: boolean; toggle: () => void } {
  // `pinned` 的**初值**就是「挂载那一刻是不是短正文」：正文只增不减、实例又按消息 id
  // 复用，所以这一个初值就是「曾平铺在屏上」的全部事实 —— 短起手的实例跨过阈值时不会
  // 被收起，长起手的默认收起。**必须是 state 而不是 ref**：用户点「折叠」要真的收起，
  // 收起 = 把这个钉住态翻回 false，只改 ref 不触发重渲染，点了没反应（本实现第一版
  // 正是 ref，自检当场抓出来）。
  const [pinned, setPinned] = useState<boolean>(() => !isLongSubagentBody(text));
  const [open, setOpen] = useState(false);
  const long = isLongSubagentBody(text);
  // 兜底：同一实例被复用到更短的正文（长起手 → 变短）时同样保持展开。
  if (!long && !pinned) setPinned(true);
  const expanded = open || pinned;
  const toggle = (): void => {
    if (expanded) {
      setPinned(false);
      setOpen(false);
    } else {
      setOpen(true);
    }
  };
  return { long, expanded, toggle };
}

/** 折叠行：展开/收起长正文的唯一呈现（过程流正文与任务书/结果摘要段共用）。 */
function LongBodyToggle({ expanded, chars, onToggle }: { expanded: boolean; chars: number; onToggle: () => void }): JSX.Element {
  const t = useT();
  return (
    <button onClick={onToggle} className="group flex items-center gap-2">
      <RowIconSlot>
        <span className="h-[12px] w-[3px] shrink-0 rounded-full bg-ink-faint/50" />
      </RowIconSlot>
      <span className="text-[12px] leading-[20px] text-ink-soft transition group-hover:text-ink">
        {expanded ? t('subagentLongBodyCollapse') : t('subagentLongBody', { n: chars })}
      </span>
      {expanded ? (
        <ChevronDown size={12} className="shrink-0 text-ink-faint" />
      ) : (
        <ChevronRight size={12} className="shrink-0 text-ink-faint opacity-0 transition group-hover:opacity-100" />
      )}
    </button>
  );
}

/**
 * 长序列的尾部窗口 —— 默认只渲染最后 `TRANSCRIPT_ITEM_WINDOW` 条，顶部一行按钮
 * 「显示更早的 N 条」逐次往前多放同样多条（可反复，直到最早一条）。
 *
 * 状态是**本地 state**，且存的是**窗口起点**而不是「已多放的条数」：子代理还在跑时
 * 新条目不断追加，存条数会让窗口整体右移 —— 用户刚放出来的历史又被推回不可见，
 * 看起来就像「展开进度被重置了」；存起点则原地不动，放出来的就一直在。
 *
 * 承载包裹标 `data-tx-item`（测试断言「进 DOM 的条目数」用），外层 `contents`
 * 让这层包裹在版式上等于不存在 —— 视觉与全量渲染一致。
 */
function TailWindowed<T>({
  items,
  keyOf,
  render,
}: {
  items: readonly T[];
  keyOf: (item: T) => string;
  render: (item: T) => ReactNode;
}): JSX.Element {
  const t = useT();
  const [anchor, setAnchor] = useState<number | null>(null);
  // 起点算法在 `@shared/subagentTranscript` 的 `tailWindowStart`（双端唯一实现）——
  // 本组件只持有 anchor state，与移动端 `useTailWindow` 共用同一份钳位语义。
  const start = tailWindowStart(items.length, anchor, TRANSCRIPT_ITEM_WINDOW);
  return (
    <>
      {start > 0 && (
        <button
          onClick={() => setAnchor(Math.max(0, start - TRANSCRIPT_ITEM_WINDOW))}
          className="mx-auto shrink-0 rounded-md px-2 py-1 text-[11.5px] leading-none text-ink-faint transition hover:bg-bg-hover hover:text-ink-soft"
        >
          {t('subagentShowEarlier', { n: Math.min(TRANSCRIPT_ITEM_WINDOW, start) })}
        </button>
      )}
      {items.slice(start).map((it) => (
        <div className="contents" data-tx-item key={keyOf(it)}>
          {render(it)}
        </div>
      ))}
    </>
  );
}

/** 正文 markdown 块（子代理回复正文的唯一渲染入口）。
 *  左缘口径：卡内工具行（RowIconSlot 14px + gap-2 8px = 22px）、思考行、
 *  分段块（SubagentSection 的 ml-[6px] border-l-2 pl-3.5 = 22px）文字均起始于 22px；
 *  此处为过程流正文添加 `pl-[22px]`，使正文左边缘与工具调用/思考文本列绝对对齐，
 *  左侧与工具图标槽形成对齐留白，为卡内正文留出充裕呼吸空间。 */
function MarkdownBody({ text }: { text: string }): JSX.Element {
  return <MdRender text={text} className="md-body max-w-none text-[13px] pl-[22px]" />;
}

/** 正文段：超过 `TRANSCRIPT_LONG_BODY_CHARS` 的正文**默认收起** —— markdown 解析与
 *  DOM 都推迟到点开那一刻（去截断后单条正文可以到 MB 级，平铺进 DOM 就是一次
 *  卡顿）；阈值以内的正文与既有渲染逐字一致，不受影响。 */
function LongBodyText({ text }: { text: string }): JSX.Element {
  const { long, expanded, toggle } = useLongBodyFold(text);
  if (!long) return <MarkdownBody text={text} />;
  return (
    <div className="text-ui">
      <LongBodyToggle expanded={expanded} chars={text.length} onToggle={toggle} />
      <Collapsible open={expanded}>
        <div className="mt-1">
          <MarkdownBody text={text} />
        </div>
      </Collapsible>
    </div>
  );
}

/** 折叠行 `Worked for`：与主对话工作折叠同款，点开还原明细。
 *
 *  与主对话 `WorkedFor`（MessageList.tsx）逐项同口径：①折叠行下方的通宽分隔线
 *  （`mt-2 border-t border-line`，把「过程折叠区」与回合结论正文分开）；②折叠行
 *  **整行右移 22px**，使时钟图标与过程流正文列贯通 —— 转录正文挂 `pl-[22px]`
 *  （契约 305），而本行原是裸行从 0 起排，两者左缘相差整 22px（用户 2026-09-28
 *  截图实测：时钟图标墨迹 x=274、正文首字 x=296）。此处移行而非去掉正文缩进 ——
 *  正文的 22px 是与工具行文本列对齐的呼吸带，动它会把已对齐的过程流全部带偏。
 *
 *  缩进只挂**按钮**、不挂外层容器：展开区里是折叠下来的过程块（工具行/思考行，
 *  各自带 0 起的 `RowIconSlot`），跟着缩进就会与顶层过程行错开一整格。分隔线同理
 *  取通宽 —— 它的语义是「过程区到此为止」，跟着缩进会读成局部装饰而非分区边界。 */
function WorkedRow({ item, render }: { item: Extract<TxRenderItem, { type: 'worked' }>; render: (it: TxStreamItem) => JSX.Element }): JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <div className="text-ui">
      <button onClick={() => setOpen(!open)} className="group flex items-center gap-2 pl-[22px]">
        <RowIconSlot>
          <Clock size={13} className="shrink-0 text-ink-faint transition group-hover:text-ink-soft" />
        </RowIconSlot>
        <span className="text-ink-faint transition group-hover:text-ink-soft">
          Worked{item.durationMs != null && item.durationMs > 0 ? ` for ${fmtElapsed(item.durationMs)}` : ''}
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
        {/* 一段跑了几百上千个过程块的子代理，展开这一行同样是「一次性全挂」——
            内层与顶层同粒度窗口化（语义不变：仍是一条可展开的 Worked for）。 */}
        <div className="mt-2 flex flex-col gap-1.5">
          <TailWindowed
            items={item.items}
            keyOf={renderItemKey}
            render={(c) => (c.type === 'worked' ? <WorkedRow item={c} render={render} /> : render(c))}
          />
        </div>
      </Collapsible>
    </div>
  );
}

/** 单条流项：工具组折一行摘要；其余按主对话同款视觉分派。
 *  开合状态提在函数顶（条件 hook 会触发 React #310 黑屏，项目守卫强制）。 */
/** 子代理系统行（压缩/告警）：弱色小字，不伪装成模型正文。 */
function NoticeLine({
  text,
  level,
}: {
  text: string;
  level?: 'info' | 'warning' | 'error';
}): JSX.Element {
  const tone = level === 'error' ? 'text-danger' : level === 'warning' ? 'text-warn' : 'text-ink-faint';
  return (
    <div className={`flex items-start gap-2 px-1 py-1 text-[11.5px] leading-5 ${tone}`} data-subagent-notice={level ?? 'info'}>
      <span className="mt-[2px] shrink-0">•</span>
      <span className="min-w-0 whitespace-pre-wrap break-words">{text}</span>
    </div>
  );
}

function TranscriptItem({ it, sessionId }: { it: TxStreamItem; sessionId?: string }): JSX.Element {
  const [open, setOpen] = useState(false);
  // 摘要 / 快照折叠只随流项引用变化重算（ActivityWindow 那种每秒计时器不在这里，
  // 但组内条目可能上千，仍不在每次渲染重跑 parseAgentRoster）。
  const { summary, rows } = useMemo(() => {
    if (it.type !== 'tools') return { summary: '', rows: [] as Array<CollapsedRow<TxMessage>> };
    const counts = summarizeActivity(it.entries as TxMessage[]);
    return {
      summary: formatActivitySummary(counts),
      rows: collapseSnapshotRuns(it.entries as TxMessage[]),
    };
  }, [it]);
  if (it.type === 'tools') {
    // 摘要文案与主对话 ToolGroup 同源（@shared/toolPresentation 的
    // summarizeActivity / formatActivitySummary）：只数工具卡（不计思考行）、按类别
    // 计数、复数随数量走；该行是引擎行为的英文标注，不随界面语言变化。
    return (
      <div className="text-ui">
        <button onClick={() => setOpen(!open)} className="group flex items-center gap-2">
          <RowIconSlot>
            <span className="h-[12px] w-[3px] shrink-0 rounded-full bg-ink-faint/50" />
          </RowIconSlot>
          <span className="text-[12px] leading-[20px] text-ink-soft">{summary}</span>
          {open ? (
            <ChevronDown size={12} className="shrink-0 text-ink-faint" />
          ) : (
            <ChevronRight size={12} className="shrink-0 text-ink-faint opacity-0 transition group-hover:opacity-100" />
          )}
        </button>
        <Collapsible open={open}>
          {/* 组内条目同样可能上百上千（去截断后一组连续 read/search 会全并进一组）——
              展开组摘要时按「折叠后的行」同粒度窗口化（×N 不会被窗口边界切开）。
              左缘与上方 14px 行图标插槽同轴（`ml-[6px]`：2px 边框中心落在插槽中心
              7px 处）——与主对话 ToolGroup 同款口径。 */}
          <div className="ml-[6px] mt-1 flex flex-col gap-0.5 border-l-2 border-line pb-0.5 pl-3.5">
            <TailWindowed
              items={rows}
              keyOf={(row) => row.entries[0]!.id}
              render={(row) => <RowLine row={row} />}
            />
          </div>
        </Collapsible>
      </div>
    );
  }
  const m = it.msg;
  // 任务书合成气泡（readOnly 用户气泡）：与主对话同款呈现，但无回退入口 ——
  // 它不在会话消息流里，`sessionUndoPreview` 找不到这条 id（readOnly 下 UserBubble
  // 自身已拒绝回退与富文本复制）。显式构造（禁止 as any），字段与 UnifiedMessage 的
  // user 分支逐项对齐。
  if (m.kind === 'user') {
    return (
      <UserBubble
        msg={{ kind: 'user', id: m.id, turnId: m.turnId, text: m.text ?? '', createdAt: m.createdAt }}
        sessionId={sessionId ?? ''}
        readOnly
      />
    );
  }
  if (m.kind === 'thinking') return <ThinkingBlock text={m.text ?? ''} streaming={m.streaming === true} createdAt={m.createdAt} />;
  if (m.kind === 'notice') return <NoticeLine text={m.text ?? ''} level={m.noticeLevel} />;
  if (m.kind === 'tool_call') return <EntryLine entry={m} />;
  // turn_end 只是折叠边界（转录合成），不渲染为内容行。
  if (m.kind === 'turn_end') return <></>;
  return <LongBodyText text={m.text ?? ''} />;
}

/** 折叠后的一行：思考 → ThinkingBlock；×N → SnapshotRun；工具 → EntryLine。 */
function RowLine({ row }: { row: CollapsedRow<TxMessage> }): JSX.Element {
  const first = row.entries[0]!;
  if (first.kind === 'thinking') {
    return <ThinkingBlock text={first.text ?? ''} streaming={first.streaming === true} createdAt={first.createdAt} />;
  }
  if (row.repeat > 1) {
    const runs = row.entries.filter((e) => e.kind === 'tool_call').map((e) => asToolCall(e));
    return <SnapshotRun entries={runs} repeat={row.repeat} />;
  }
  return <EntryLine entry={first} />;
}

/** 组内条目行：条目本身就是消息（thinking / tool_call 两种），按共享呈现分类分派
 *  （shell → ShellCard，其余 → ToolLine），不再手写 `toolKind === 'execute'` 第二套映射。 */
function EntryLine({ entry }: { entry: TxMessage }): JSX.Element {
  if (entry.kind === 'thinking') return <ThinkingBlock text={entry.text ?? ''} streaming={entry.streaming === true} createdAt={entry.createdAt} />;
  const msg = asToolCall(entry);
  return toolPresentationOf(msg) === 'shell' ? <ShellCard msg={msg} /> : <ToolLine msg={msg} />;
}

/** 转录 → 渲染项（分组 + 已结束段折叠）。导出供单测直接断言。 */
export function buildTranscriptItems(
  entries: readonly SubagentTranscriptEntry[],
  closed: boolean,
  taskPrompt?: string,
): TxRenderItem[] {
  const messages: TranscriptMessage[] = buildTranscriptMessages(entries, { closed });
  // 任务书作为流首 user 气泡注入（先注入再判空：entries 为空但有任务书时也要出气泡）。
  // createdAt 取首条条目的时间（无条目则 0）——它只影响排序/展示锚点，不参与折叠。
  if (taskPrompt?.trim()) {
    messages.unshift({ id: SUBAGENT_PROMPT_ID, turnId: 0, kind: 'user', text: taskPrompt, createdAt: entries[0]?.ts ?? 0 });
  }
  if (!messages.length) return [];
  return foldFinishedTurns(buildStream(messages), messages);
}

/** 过程流本体（供卡内与模态共用的内层，自身不设外框）。 */
export function SubagentTranscriptBody({
  entries,
  closed,
  className = '',
  style,
  before,
  after,
  taskPrompt,
  taskPromptTruncated,
  sessionId,
  notice,
}: {
  entries: readonly SubagentTranscriptEntry[];
  /** 子代理已终态：整段折成 `Worked for` 一行；进行中保持全程展开。 */
  closed: boolean;
  className?: string;
  /** 卡内承载时限高（模态传 flex-1 不限高）。 */
  style?: CSSProperties;
  /** 流首/流末附加段（结果摘要等）：随内容滚动，不占常驻空间。任务书不再走这里，
   *  由 taskPrompt 以流首 user 气泡注入并恒定置顶（对齐移动端口径）。 */
  before?: ReactNode;
  after?: ReactNode;
  /** 派发任务书：作为流首 user 气泡注入，摘出尾部窗口恒定渲染。
   *  超长任务书与移动端同口径：气泡 CSS 限高（正文全量在 DOM、展开逐字可见），
   *  不再走 SubagentSection 的「>4000 字默认不挂 DOM」收起 —— 2026-09-28 双端
   *  统一裁决（数据层本就不截断，收缩只落在看得见的地方），不是遗漏。 */
  taskPrompt?: string;
  /** 任务书被截断（数据层标记）：气泡上方小字如实提示。 */
  taskPromptTruncated?: boolean;
  /** 用户气泡内行内文件 chip / 复制的会话通道。 */
  sessionId?: string;
  /** 降级/不可得说明（如 workflow 转录缺失/被清理/超限只给尾部）：流首如实告知，
   *  绝不静默空白（契约 225）。由调用方按数据源标记传入，本件只负责呈现。 */
  notice?: string;
}): JSX.Element | null {
  const t = useT();
  // turn_end 已在 foldFinishedTurns 里当过折叠边界，落到渲染项就是一条**渲染为空**的
  // 占位（见 TranscriptItem）—— 在窗口化之前剔除，别让它白占一个窗口名额与一个 DOM 节点。
  const items = useMemo(
    () => buildTranscriptItems(entries, closed, taskPrompt).filter((it) => !(it.type === 'msg' && it.msg.kind === 'turn_end')),
    [entries, closed, taskPrompt],
  );
  // 任务书气泡**恒定置顶**：从渲染项里摘出，尾部窗口只作用于其余条目（否则流式
  // 追加会把窗口起点右移，任务书随「显示更早的 N 条」一起被推走）。仅当它确实是
  // 首项时摘出；否则（理论上不会发生）留在窗口内按普通 user 气泡渲染。
  const headItem = items[0];
  const promptHead = headItem?.type === 'msg' && headItem.msg.id === SUBAGENT_PROMPT_ID ? headItem : null;
  const rest = promptHead ? items.slice(1) : items;
  // 贴底跟随下沉到共享件（桌面唯一真源，含「输入层立即打断 + 位置归属校验 +
  // 粘性打断复挂门禁」三道闸）：过程流是流式最密的区域（思考/工具行逐条推入），
  // 此前那份私有实现只按 `items` 变化无条件钉底、且跟随态只由 scroll 读数维护 ——
  // 用户上翻后推流一到就被拽回底部（与 ChatView 同类竞争，只是触发源是 React
  // 重渲染而非 ResizeObserver）。
  //
  // resetKey 取**原始条目的 seq**（数据层稳定 id），不取渲染项的 key：
  // `foldFinishedTurns` 会在回合封闭时把首项换成 `w-<turnId>#<gen>`，多回合子代理
  // 跑起来后这个 key 会突变 → 复位 effect 无 restoreRatio → 强制钉底，把正在上翻
  // 阅读的用户拽回底部。seq 只在「换子代理任务」时才换，正是我们要的复位时机。
  const stick = useStickToBottom(items, entries.length ? String(entries[0]!.seq) : '', {
    // 有任务书：复位到顶部且不进入贴底跟随（首屏先读派发内容），直到用户自己滚回底缘。
    initialPosition: taskPrompt ? 'top' : 'bottom',
  });
  if (!items.length && !taskPrompt?.trim() && !before && !after) {
    // 无正文但有降级说明：仍渲染，让说明可见（否则模态落进通用「无输出」空态，
    // 与「记录已被清理」语义不符）。有 before/after 时由它们承载，不进此分支。
    if (!notice) return null;
    return <div className={className} style={style}><div className="px-1 py-2 text-[11.5px] text-ink-faint">{notice}</div></div>;
  }
  return (
    <div
      ref={stick.scrollRef}
      onScroll={stick.onScroll}
      className={`scroll-quiet flex flex-col gap-2 overflow-y-auto overscroll-contain ${className}`}
      style={style}
    >
      <div ref={stick.contentRef} className="flex min-w-0 flex-col gap-2">
        {notice && <div className="text-[11px] text-ink-faint">{notice}</div>}
        {before}
        {promptHead && (
          <div data-msg-id={SUBAGENT_PROMPT_ID}>
            {taskPromptTruncated && <div className="text-[11px] text-ink-faint">{t('subagentPromptTruncated')}</div>}
            <TranscriptItem it={promptHead} sessionId={sessionId} />
          </div>
        )}
        {/* 条目层尾部窗口：默认只把最后 TRANSCRIPT_ITEM_WINDOW 条挂进 DOM，顶部按钮
            逐次往前放出（折叠段语义不变 —— 窗口只切条目序列，不动 Worked for 等分段）。 */}
        <TailWindowed
          items={rest}
          keyOf={renderItemKey}
          render={(it) =>
            it.type === 'worked' ? (
              <WorkedRow item={it} render={(c) => <TranscriptItem it={c} sessionId={sessionId} />} />
            ) : (
              <TranscriptItem it={it} sessionId={sessionId} />
            )
          }
        />
        {after}
      </div>
    </div>
  );
}

/** 子代理卡的分段块（任务书 / 结果摘要共用）：标签 + markdown 正文 + 左缘强调条 ——
 *  「结论 ≠ 过程」的视觉分层；限高滚动由用户自己翻。与手机端 SubagentResultSummary 同口径。
 *
 *  超 `SUBAGENT_LONG_BODY_CHARS` 的正文**默认收起**：任务书与结果摘要都没有尺寸上限
 *  （数据层 2026-09-23 已整体去截断，一条可到 MB 级），`max-h-60 overflow-auto` 只裁
 *  视觉 —— DOM 与 markdown 解析照样全量，展开那一刻就是一次主线程卡顿。折叠把「解析
 *  与挂载」推迟到点开那一刻；展开后仍是逐字全文（折叠 ≠ 截断）。 */
export function SubagentSection({
  label,
  text,
  sessionId,
  bare,
}: {
  label: string;
  text: string;
  sessionId: string;
  /** 去掉外层面板 chrome（`border-t`/`bg-bg-panel`/padding）：供**已自带同类容器**的旧卡
   *  摘要复用本件（避免双层 padding/border）。内容与折叠语义完全一致 —— 只为「不留第二份
   *  手写 markdown 块」而存在的档位。
   *  左缘口径：`bare` 时内容左缘恒等于**父容器内容左缘**（父级已给过 padding，段不能再
   *  自带 `px-3`，否则比同卡过程流缩进一格）；非 `bare` 时自带卡级 chrome（`px-3` 与卡
   *  头按钮同列）。用户 2026-09-26 截图裁决的正是前者。 */
  bare?: boolean;
}): JSX.Element {
  const { long, expanded, toggle } = useLongBodyFold(text);
  const body = (
    <>
      <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-ink-faint">{label}</div>
      {long && <LongBodyToggle expanded={expanded} chars={text.length} onToggle={toggle} />}
      {(!long || expanded) && (
        /* 左缘强调条与「折叠长正文」行图标同轴：行内 14px 插槽中心落在段左缘 +7px，
           故边框取 `ml-[6px]`（2px 边框中心 = 7px，与主对话/手机端手风琴同款口径），
           正文再 `pl-3.5` 与行文本左缘贯通。此前裸 `border-l-2` 让强调条与行图标
           差 6px，且正文比过程流缩进一格（用户 2026-09-26 截图裁决：应对齐）。 */
        <MdRender
          text={text}
          className="md-body max-h-60 overflow-auto ml-[6px] border-l-2 border-accent/40 pl-3.5"
          sessionId={sessionId}
          code={(props) => <MdCode {...props} sessionId={sessionId} />}
          a={(props) => <MdLink {...props} sessionId={sessionId} />}
        />
      )}
    </>
  );
  return bare ? body : <div className="border-t border-line bg-bg-panel px-3 py-2">{body}</div>;
}

/** 子代理三维性能指标（tok / 耗时 / 工具数）—— 双端同款（手机 `SubagentStats` 镜像件）。
 *
 *  **不自带上边框**：本件与转录同属「过程区」，区内不画线，入口线由容器唯一承担
 *  （2026-09-27 分隔线收敛）。桌面此前**有转录时根本不渲染本块** —— 那是 b4e19d1
 *  引入转录流时把整个旧面板（stats/events/tail/summary）原样降级成 `transcript===0`
 *  回退分支的连带结果，并非有意设计；手机端自始恒渲染，且 AGENTS.md 契约 29 明确
 *  「展开首位呈现性能指标」（无「有转录时不显示」条件），故此处补齐双端一致。
 *
 *  **模块身份靠标签而非分隔线**：`用量` 小标与转录的 `过程` 同款（uppercase tracking
 *  弱色），线少了但「这是另一块」照样一眼可辨。 */
export function SubagentStats({
  stats,
}: {
  stats: { totalTokens?: number; totalDurationMs?: number; totalToolUseCount?: number };
}): JSX.Element {
  const t = useT();
  return (
    <>
      <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-ink-faint">{t('subagentUsage')}</div>
      <div className="flex flex-wrap items-center gap-2 font-mono text-[10.5px] text-ink-faint">
        {stats.totalTokens != null && <span>{fmtTokens(stats.totalTokens)} tok</span>}
        {stats.totalDurationMs != null && <span>{fmtDurationShort(stats.totalDurationMs)}</span>}
        {stats.totalToolUseCount != null && <span>{stats.totalToolUseCount} tools</span>}
      </div>
    </>
  );
}

/** 卡内就地展开：限高内滚。 */
export function SubagentTranscript({
  entries,
  closed,
  maxHeight = 320,
  taskPrompt,
  taskPromptTruncated,
  summary,
  stats,
  sessionId,
}: {
  entries: readonly SubagentTranscriptEntry[];
  closed: boolean;
  maxHeight?: number;
  /** 派发任务书（流首 user 气泡、恒定置顶；与任务书同文本的 summary 不重复出「结果摘要」段）。 */
  taskPrompt?: string;
  /** 任务书被截断（数据层标记）：气泡上方小字如实提示。 */
  taskPromptTruncated?: boolean;
  summary?: string;
  /** 三维性能指标：**有转录时同样呈现**（AGENTS.md 契约 29），与转录同属「过程区」。 */
  stats?: { totalTokens?: number; totalDurationMs?: number; totalToolUseCount?: number };
  /** 行内代码/链接的文件预览通道（与卡内摘要段同口径；必填以免漏传静默退化）。 */
  sessionId: string;
}): JSX.Element | null {
  const t = useT();
  /* 调用方（MessageItem 的「有转录或仅有任务书」支）保证了转录或任务书至少其一非空；
     `stats` 单独在条件里只是防御性的（本件在无转录/无任务书时也接受只带 stats 的调用，
     不致 null 掉用量）。 */
  if (!entries.length && !taskPrompt && !stats) return null;
  return (
    /* **过程区容器**：本区唯一的入口分隔线在此（`border-t`），stats 与转录同属
       「过程」，区内一律不画线（2026-09-27 分隔线收敛；旧实现 stats 与转录各画一条，
       与结果摘要顶边叠成三根连排横线）。 */
    <div className="border-t border-line bg-bg-panel px-3 py-2">
      {stats && (
        <div className="mb-2">
          <SubagentStats stats={stats} />
        </div>
      )}
      <SubagentTranscriptBody
        entries={entries}
        closed={closed}
        style={{ maxHeight }}
        /* 任务书走 user 气泡（与主对话同款，readOnly），不再走 SubagentSection ——
           气泡自身已与过程流同列。结果摘要段仍走 `bare`：本容器已自带 border-t / bg /
           px-3，段再叠一层 chrome 就是「双分隔线 + 多缩进一格」；结果摘要在流末，它需要
           的分隔线由 wrapper 补（本容器那层不重复用）。 */
        taskPrompt={taskPrompt}
        taskPromptTruncated={taskPromptTruncated}
        sessionId={sessionId}
        after={
          summary && summary !== taskPrompt && !isSummaryRedundantByTranscript(summary, entries) ? (
            <div className="border-t border-line pt-2">
              <SubagentSection bare label={t('subagentResult')} text={summary} sessionId={sessionId} />
            </div>
          ) : undefined
        }
      />
    </div>
  );
}

/** 子代理状态徽标（大窗 header）——「执行中 / 已完成 / 失败 / 已取消」一眼可辨。
 *
 *  词汇与卡头 `statusText`、agent 行状态图标**同一套** `WorkflowAgentState`
 *  （`queued | running | done | failed | cancelled`），文案复用 `workflowAgent*`
 *  既有键 —— 不另造第二套状态口径（否则卡上写「运行中」、大窗写别的，同一事实两说）。
 *
 *  进行态给品牌星芒脉冲（与卡头 `activity-text` 流光同语义的紧凑替代：header 只有
 *  单行高度，流光需要 `data-text` 复制层，在胶囊里反而糊成一团）。 */
function AgentStateBadge({ state }: { state: WorkflowAgentState }): JSX.Element {
  const t = useT();
  if (state === 'running' || state === 'queued') {
    return (
      <span className="flex shrink-0 items-center gap-1.5 rounded-full bg-accent/10 px-2 py-0.5 text-[11px] font-medium text-accent ring-1 ring-accent/25">
        <BrandSpinner size={10} spinning={state === 'running'} />
        {state === 'running' ? t('workflowAgentRunning') : t('workflowAgentQueued')}
      </span>
    );
  }
  const done = state === 'done';
  const failed = state === 'failed';
  return (
    <span
      className={`flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
        done ? 'bg-ok/10 text-ok' : failed ? 'bg-err/10 text-err' : 'bg-bg-hover text-ink-faint'
      }`}
    >
      {done ? <CircleCheck size={11} /> : failed ? <CircleAlert size={11} /> : <CircleSlash size={11} />}
      {done ? t('workflowAgentDone') : failed ? t('workflowAgentFailed') : t('workflowAgentCancelled')}
    </span>
  );
}

/** ⤢ 全屏模态（Esc / 点遮罩 / ✕ 关闭）。**内容只读**；后台子代理运行中时
 *  header 额外提供「停止」生命周期动作（不是内容编辑，见契约 343）。
 *  渲染必须走 `ColumnOverlay`：dock「网页」tab 的原生 WebContentsView 恒在
 *  HTML 之上，裸 `fixed inset-0` 伸进其区域会被盖住（用户报障：展开执行过程
 *  被内置浏览器挡住）；portal 进会话列后浮层与原生 view 物理不重叠。 */
export function SubagentTranscriptModal({
  open,
  title,
  status,
  entries,
  closed,
  taskPrompt,
  taskPromptTruncated,
  summary,
  receipt,
  sessionId,
  notice,
  canCancel,
  cancelBusy,
  onCancel,
  onClose,
}: {
  open: boolean;
  title: string;
  /** 被查看子代理的实时状态：header 徽标的数据源（缺省不挂徽标，不猜状态）。 */
  status?: WorkflowAgentState;
  entries: readonly SubagentTranscriptEntry[];
  closed: boolean;
  /** 派发任务书 / 收卡摘要：放大视图里与卡片同款分段（任务在最前、结果摘要在最后）。 */
  taskPrompt?: string;
  taskPromptTruncated?: boolean;
  summary?: string;
  /** 派发回执卡标记：回执文案不是结论，不得被等价去重抑制（与卡内 `!receipt` 同款）。 */
  receipt?: boolean;
  sessionId: string;
  /** 降级/不可得说明（契约 225）：模态内如实呈现，勿被模态遮罩吞掉。 */
  notice?: string;
  /** 单独停止（仅后台运行态）：能力由数据在场判定（卡上有引擎侧 ids），
   *  不按引擎名硬编码；前台子代理跟回合停，不显示。 */
  canCancel?: boolean;
  cancelBusy?: boolean;
  onCancel?: () => void;
  onClose: () => void;
}): JSX.Element | null {
  const t = useT();
  const { mounted, stage } = useOverlayTransition(open, MOTION_MODAL);
  useEscClose(open, onClose);
  if (!mounted) return null;
  const backdropCls = stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in';
  const modalCls = stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in';
  return (
    <ColumnOverlay
      z="z-50"
      className={`flex items-center justify-center bg-transparent p-8 ${backdropCls}`}
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={`flex h-full w-full max-w-4xl flex-col rounded-2xl border border-line bg-bg shadow-2xl ${modalCls}`}
      >
        <div className="flex shrink-0 items-center gap-2 border-b border-line px-5 py-2.5">
          <span className="min-w-0 flex-1 truncate text-sm font-semibold text-ink">{title}</span>
          {/* 停止（仅后台运行态）：放在状态徽标左侧、远离 ✕，防误触；内容仍只读。 */}
          {canCancel && onCancel && (
            <button
              type="button"
              onClick={onCancel}
              disabled={cancelBusy === true}
              aria-label={t(cancelBusy === true ? 'subagentCancelling' : 'subagentCancel')}
              className="flex h-7 shrink-0 items-center gap-1 rounded-full border border-line/60 px-2.5 text-[11px] text-ink-soft transition hover:border-err/40 hover:bg-bg-hover hover:text-err disabled:opacity-60"
            >
              {cancelBusy === true ? <BrandSpinner size={11} /> : <Square size={11} />}
              <span>{t(cancelBusy === true ? 'subagentCancelling' : 'subagentCancel')}</span>
            </button>
          )}
          {/* 状态徽标贴 ✕ 左侧：用户报障「弹窗里看不出还在跑还是已经完了」——
              原先只能靠正文有没有 `Worked for` 反推（且终态折叠后连这点线索都收进了一行）。 */}
          {status && <AgentStateBadge state={status} />}
          <button
            aria-label={t('close')}
            onClick={onClose}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
          >
            <X size={16} />
          </button>
        </div>
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-4 py-3">
          <SubagentTranscriptBody
            entries={entries}
            closed={closed}
            className="min-h-0 flex-1"
            /* 任务书走 user 气泡（恒定置顶，截断小字由 Body 挂在气泡上方）；
               结果摘要段仍走 `bare` —— 本容器已给 `px-4`，段再叠 `px-3` 会多缩进一格。 */
            taskPrompt={taskPrompt}
            taskPromptTruncated={taskPromptTruncated}
            sessionId={sessionId}
            notice={notice}
            after={
              summary && summary !== taskPrompt && !isReceiptRowRedundant(receipt, taskPrompt)
                && !(receipt !== true && isSummaryRedundantByTranscript(summary, entries)) ? (
                <div className="border-t border-line pt-2">
                  <SubagentSection bare label={t('subagentResult')} text={summary} sessionId={sessionId} />
                </div>
              ) : undefined
            }
          />
        </div>
      </div>
    </ColumnOverlay>
  );
}
