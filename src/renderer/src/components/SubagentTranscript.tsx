/**
 * SubagentTranscript — 子代理「自己的对话」视图（展开即像主对话一样读）。
 *
 * 数据链路：适配层把子代理的过程流按条目下发（SubagentTranscriptEntry）→
 * chatStore 按 seq 合并成完整转录 → 本组件用 `@shared/subagentTranscript`
 * 还原成消息流 → 走与主对话同一条 `@shared/turnFold` 分组/折叠规则
 * （buildStream 的 explore/shell 分组、foldFinishedTurns 的 `Worked for`）。
 *
 * 视觉刻意与主对话同构：思考块开合、探索/命令组摘要、工具行展开看输出、正文
 * markdown —— 直接复用 MessageItem 已导出的那些组件，不新造第二套风格。
 *
 * 两种承载：
 *  - `SubagentTranscript`：卡内就地展开（限高内滚，进行中贴底跟随）；
 *  - `SubagentTranscriptModal`：⤢ 全屏只读模态（Esc / 点遮罩 / ✕ 关闭，
 *    复刻 RaceView.LaneZoom 的遮罩壳）。
 */
import { useMemo, useState, type CSSProperties, type ReactNode } from 'react';

import ReactMarkdown from 'react-markdown';
import { ChevronDown, ChevronRight, Clock, X } from 'lucide-react';

import type { SubagentTranscriptEntry, UnifiedMessage } from '@shared/types';
import {
  buildTranscriptMessages,
  isLongSubagentBody,
  SUBAGENT_LONG_BODY_CHARS,
  SUBAGENT_TRANSCRIPT_WINDOW,
  type TranscriptMessage,
} from '@shared/subagentTranscript';
import { buildStream, foldFinishedTurns, type GroupEntryOf, type RenderItemOf, type StreamItemOf } from '@shared/turnFold';
import { fmtElapsed } from '@shared/format';
import { defaultRehypePlugins, defaultRemarkPlugins, markdownUrlTransform } from '../mdPlugins';
import { MdFenceScope } from '../mdFence';
import { repairStrayFence } from '@shared/mdFence';
import { Collapsible, MdCode, RowIconSlot, ShellCard, ThinkingBlock, ToolLine } from './MessageItem';
import MdLink from './MdLink';
import MdPre from './MdCodeBlock';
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
  const tailStart = Math.max(0, items.length - TRANSCRIPT_ITEM_WINDOW);
  const start = anchor == null ? tailStart : Math.min(anchor, tailStart);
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

/** 正文 markdown 块（子代理回复正文的唯一渲染入口）。 */
function MarkdownBody({ text }: { text: string }): JSX.Element {
  return (
    <div className="md-body max-w-none text-[13px]">
      {/* repairStrayFence：子代理正文的游离围栏会吞掉其后整段（实测事故形态）。 */}
      <MdFenceScope text={repairStrayFence(text)}>
        <ReactMarkdown remarkPlugins={defaultRemarkPlugins} urlTransform={markdownUrlTransform} rehypePlugins={defaultRehypePlugins} components={{ pre: MdPre }}>
          {repairStrayFence(text)}
        </ReactMarkdown>
      </MdFenceScope>
    </div>
  );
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

/** 折叠行 `Worked for`：与主对话工作折叠同款，点开还原明细。 */
function WorkedRow({ item, render }: { item: Extract<TxRenderItem, { type: 'worked' }>; render: (it: TxStreamItem) => JSX.Element }): JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <div className="text-ui">
      <button onClick={() => setOpen(!open)} className="group flex items-center gap-2">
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
      <Collapsible open={open}>
        {/* 一段跑了几百上千个过程块的子代理，展开这一行同样是「一次性全挂」——
            内层与顶层同粒度窗口化（语义不变：仍是一条可展开的 Worked for）。 */}
        <div className="mt-2 flex flex-col gap-1.5">
          <TailWindowed items={item.items} keyOf={entryKey} render={(c) => render(c)} />
        </div>
      </Collapsible>
    </div>
  );
}

/** 单条流项：工具组折一行摘要；其余按主对话同款视觉分派。
 *  开合状态提在函数顶（条件 hook 会触发 React #310 黑屏，项目守卫强制）。 */
function TranscriptItem({ it }: { it: TxStreamItem }): JSX.Element {
  const [open, setOpen] = useState(false);
  if (it.type === 'tools') {
    // 摘要文案与主对话 ToolGroup 逐字同口径（MessageList.tsx:246-257）：只数
    // 工具卡（不计思考行）、explore 拆 files/searches、复数随数量走；该行是
    // 引擎行为的英文标注，不随界面语言变化 —— 与正文保持一致。
    const tools = (it.entries as TxMessage[]).filter((e) => e.kind === 'tool_call');
    let summary: string;
    if (it.gkind === 'shell') {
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
              展开组摘要时按同粒度窗口化。
              左缘与上方 14px 行图标插槽同轴（`ml-[6px]`：2px 边框中心落在插槽中心
              7px 处）——与主对话 ToolGroup 同款口径。 */}
          <div className="ml-[6px] mt-1 flex flex-col gap-0.5 border-l-2 border-line pb-0.5 pl-3.5">
            <TailWindowed
              items={it.entries as readonly TxMessage[]}
              keyOf={(e) => e.id}
              render={(e) => <EntryLine entry={e} />}
            />
          </div>
        </Collapsible>
      </div>
    );
  }
  const m = it.msg;
  if (m.kind === 'thinking') return <ThinkingBlock text={m.text ?? ''} streaming={m.streaming === true} createdAt={m.createdAt} />;
  if (m.kind === 'tool_call') {
    // 命令类走 ShellCard（含输出折叠），其余走 ToolLine —— 与主对话分派同口径。
    return m.toolKind === 'execute' ? <ShellCard msg={asToolCall(m)} /> : <ToolLine msg={asToolCall(m)} />;
  }
  // turn_end 只是折叠边界（转录合成），不渲染为内容行。
  if (m.kind === 'turn_end') return <></>;
  return <LongBodyText text={m.text ?? ''} />;
}

/** 组内条目行：条目本身就是消息（thinking / tool_call 两种），按 kind 分派。 */
function EntryLine({ entry }: { entry: TxMessage }): JSX.Element {
  if (entry.kind === 'thinking') return <ThinkingBlock text={entry.text ?? ''} streaming={entry.streaming === true} createdAt={entry.createdAt} />;
  return <ToolLine msg={asToolCall(entry)} />;
}

/** 转录 → 渲染项（分组 + 已结束段折叠）。导出供单测直接断言。 */
export function buildTranscriptItems(entries: readonly SubagentTranscriptEntry[], closed: boolean): TxRenderItem[] {
  const messages = buildTranscriptMessages(entries, { closed });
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
}: {
  entries: readonly SubagentTranscriptEntry[];
  /** 子代理已终态：整段折成 `Worked for` 一行；进行中保持全程展开。 */
  closed: boolean;
  className?: string;
  /** 卡内承载时限高（模态传 flex-1 不限高）。 */
  style?: CSSProperties;
  /** 流首/流末附加段（任务书、结果摘要）：随内容滚动，不占常驻空间。 */
  before?: ReactNode;
  after?: ReactNode;
}): JSX.Element | null {
  // turn_end 已在 foldFinishedTurns 里当过折叠边界，落到渲染项就是一条**渲染为空**的
  // 占位（见 TranscriptItem）—— 在窗口化之前剔除，别让它白占一个窗口名额与一个 DOM 节点。
  const items = useMemo(
    () => buildTranscriptItems(entries, closed).filter((it) => !(it.type === 'msg' && it.msg.kind === 'turn_end')),
    [entries, closed],
  );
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
  const stick = useStickToBottom(items, entries.length ? String(entries[0]!.seq) : '');
  if (!items.length && !before && !after) return null;
  return (
    <div
      ref={stick.scrollRef}
      onScroll={stick.onScroll}
      className={`scroll-quiet flex flex-col gap-2 overflow-y-auto overscroll-contain ${className}`}
      style={style}
    >
      {before}
      {/* 条目层尾部窗口：默认只把最后 TRANSCRIPT_ITEM_WINDOW 条挂进 DOM，顶部按钮
          逐次往前放出（折叠段语义不变 —— 窗口只切条目序列，不动 Worked for 等分段）。 */}
      <TailWindowed
        items={items}
        keyOf={renderItemKey}
        render={(it) => (it.type === 'worked' ? <WorkedRow item={it} render={(c) => <TranscriptItem it={c} />} /> : <TranscriptItem it={it} />)}
      />
      {after}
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
        <div className="md-body max-h-60 overflow-auto ml-[6px] border-l-2 border-accent/40 pl-3.5">
          <MdFenceScope text={repairStrayFence(text)}>
            <ReactMarkdown
              remarkPlugins={defaultRemarkPlugins} urlTransform={markdownUrlTransform} rehypePlugins={defaultRehypePlugins}
              components={{ code: (props) => <MdCode {...props} sessionId={sessionId} />, pre: MdPre, a: (props) => <MdLink {...props} sessionId={sessionId} /> }}
            >
              {repairStrayFence(text)}
            </ReactMarkdown>
          </MdFenceScope>
        </div>
      )}
    </>
  );
  return bare ? body : <div className="border-t border-line bg-bg-panel px-3 py-2">{body}</div>;
}

/** 卡内就地展开：限高内滚。 */
export function SubagentTranscript({
  entries,
  closed,
  maxHeight = 320,
  taskPrompt,
  summary,
  sessionId,
}: {
  entries: readonly SubagentTranscriptEntry[];
  closed: boolean;
  maxHeight?: number;
  /** 派发任务书（流首「任务」段；与任务书同文本的 summary 不重复出「结果摘要」段）。 */
  taskPrompt?: string;
  summary?: string;
  /** 行内代码/链接的文件预览通道（与卡内摘要段同口径；必填以免漏传静默退化）。 */
  sessionId: string;
}): JSX.Element | null {
  const t = useT();
  if (!entries.length && !taskPrompt) return null;
  return (
    <div className="border-t border-line bg-bg-panel px-3 py-2">
      <SubagentTranscriptBody
        entries={entries}
        closed={closed}
        style={{ maxHeight }}
        /* 两段都走 `bare`：本容器已自带 border-t / bg / px-3，段再叠一层 chrome 就是
           「双分隔线 + 多缩进一格」——任务段此前正是这样与过程流差 12px（用户
           2026-09-26 截图裁决：任务卡、展开竖线、思考图标三者左缘应对齐）。结果摘要在
           流末，它需要的分隔线由 wrapper 补（本容器那层不重复用）。 */
        before={taskPrompt ? <SubagentSection bare label={t('subagentBrief')} text={taskPrompt} sessionId={sessionId} /> : undefined}
        after={
          summary && summary !== taskPrompt ? (
            <div className="border-t border-line pt-2">
              <SubagentSection bare label={t('subagentResult')} text={summary} sessionId={sessionId} />
            </div>
          ) : undefined
        }
      />
    </div>
  );
}

/** ⤢ 全屏只读模态（Esc / 点遮罩 / ✕ 关闭）。 */
export function SubagentTranscriptModal({
  open,
  title,
  entries,
  closed,
  taskPrompt,
  taskPromptTruncated,
  summary,
  sessionId,
  onClose,
}: {
  open: boolean;
  title: string;
  entries: readonly SubagentTranscriptEntry[];
  closed: boolean;
  /** 派发任务书 / 收卡摘要：放大视图里与卡片同款分段（任务在最前、结果摘要在最后）。 */
  taskPrompt?: string;
  taskPromptTruncated?: boolean;
  summary?: string;
  sessionId: string;
  onClose: () => void;
}): JSX.Element | null {
  const t = useT();
  const { mounted, stage } = useOverlayTransition(open, MOTION_MODAL);
  useEscClose(open, onClose);
  if (!mounted) return null;
  const backdropCls = stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in';
  const modalCls = stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in';
  return (
    <div
      className={`fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-8 ${backdropCls}`}
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={`flex h-full w-full max-w-4xl flex-col rounded-2xl border border-line bg-bg shadow-2xl ${modalCls}`}
      >
        <div className="flex shrink-0 items-center gap-2 border-b border-line px-5 py-2.5">
          <span className="min-w-0 flex-1 truncate text-sm font-semibold text-ink">{title}</span>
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
            /* 与卡内同规：本容器已给 `px-4`，两段走 `bare` 才与过程流同列（段的
               `px-3` 会再叠 12px，比流内条目多缩进一格）。 */
            before={
              taskPrompt ? (
                <SubagentSection bare label={taskPromptTruncated ? t('subagentPromptTruncated') : t('subagentBrief')} text={taskPrompt} sessionId={sessionId} />
              ) : undefined
            }
            after={
              summary && summary !== taskPrompt ? (
                <div className="border-t border-line pt-2">
                  <SubagentSection bare label={t('subagentResult')} text={summary} sessionId={sessionId} />
                </div>
              ) : undefined
            }
          />
        </div>
      </div>
    </div>
  );
}
