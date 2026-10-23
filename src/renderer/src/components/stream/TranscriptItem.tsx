/**
 * TranscriptItem — 桌面子代理转录的「单条渲染项」内核（从 `SubagentTranscript.tsx` 逐字搬出）。
 *
 * 分派与主对话同构：工具组 → 活动组摘要行；user → 任务书气泡；thinking / notice /
 * tool_call / 正文各走同款视觉。折叠行分派复用 `./ToolRow`（与主对话同一份）。
 *
 * 宿主叶子（`UserBubble` / `ThinkingBlock` / `ShellCard` / `ToolLine` / `SnapshotRun` /
 * `Collapsible`）一律经 `leaves` 插槽注入：内核按设计 §3.5 **不得** import
 * `MessageItem`（依赖方向由 `test/streamKernel.imports.test.ts` 守门），跨层依赖只走
 * props/插槽 —— 与 `stream/ToolRow`、`stream/ActivityGroupSummary` 同款边界。
 *
 * 长正文折叠（`useLongBodyFold` / `LongBodyToggle`）也随本件下沉，服务转录正文；
 * 卡内分段块已改走 shared-ui `SubagentResultSectionView`，其折叠状态在共享件内
 * 独立持有（后续应把状态机收口为单一 hook，见架构审核 P3）。
 */
import { useMemo, useState, type ReactNode } from 'react';

import { ChevronDown, ChevronRight } from 'lucide-react';

import { isLongSubagentBody, type TranscriptMessage } from '@shared/subagentTranscript';
import { collapseSnapshotRuns, type CollapsedRow, type RenderItemOf, type StreamItemOf } from '@shared/turnFold';
import { formatActivitySummary, summarizeActivity, toolPresentationOf } from '@shared/toolPresentation';
import type { UnifiedMessage } from '@shared/types';

import { useT } from '../../i18n';
import { MdRender } from '../MdRender';
import { RowIconSlot } from '../RowIconSlot';
import { ActivityGroupSummary } from './ActivityGroupSummary';
import { ToolRow } from './ToolRow';

export type TxMessage = TranscriptMessage;
export type TxStreamItem = StreamItemOf<TxMessage>;
export type TxRenderItem = RenderItemOf<TxMessage>;
export type ToolCallMsg = Extract<UnifiedMessage, { kind: 'tool_call' }>;

/** 宿主叶子插槽（内核不 import MessageItem，见文件头）。 */
export interface TranscriptLeaves {
  /** 任务书合成气泡（readOnly 用户气泡，与主对话同款呈现）。 */
  UserBubble: (props: {
    msg: Extract<UnifiedMessage, { kind: 'user' }>;
    sessionId: string;
    readOnly?: boolean;
  }) => JSX.Element;
  /** 思考块（转录侧是**非受控**展开，组件自持开合态）。 */
  ThinkingBlock: (props: { text: string; streaming: boolean; createdAt: number }) => JSX.Element;
  /** shell 工具卡。 */
  ShellCard: (props: { msg: ToolCallMsg }) => JSX.Element;
  /** 其余工具行。 */
  ToolLine: (props: { msg: ToolCallMsg }) => JSX.Element;
  /** 同签名快照 `×N` 行。 */
  SnapshotRun: (props: { entries: ToolCallMsg[]; repeat: number }) => JSX.Element;
  /** 桌面唯一折叠动画容器（宿主 `MessageItem.Collapsible`）。 */
  Collapsible: (props: { open: boolean; children: ReactNode }) => JSX.Element | null;
}

/** 转录消息与 UnifiedMessage 的工具卡同形（前者是后者的最小子集），
 *  在这里做唯一一次收口转换，下游组件签名保持主对话原样。 */
export function asToolCall(m: TxMessage): ToolCallMsg {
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
export function useLongBodyFold(text: string): { long: boolean; expanded: boolean; toggle: () => void } {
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
export function LongBodyToggle({ expanded, chars, onToggle }: { expanded: boolean; chars: number; onToggle: () => void }): JSX.Element {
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

/** 正文 markdown 块（子代理回复正文的唯一渲染入口）。
 *  左缘口径（契约 305，2026-10-07 用户截图裁决）：正文、`Worked for` 折叠行、
 *  折叠行下方通宽分隔线三者左缘同轴 0 起排 —— 正文**不得**挂 `pl-[22px]` 一类
 *  外边距缩进；缩进层级由各自内部图标槽承担（工具行 `RowIconSlot` 14px + gap-2
 *  8px = 22px、思考行、分段块 `ml-[6px] border-l-2 pl-3.5` = 22px）。 */
function MarkdownBody({ text }: { text: string }): JSX.Element {
  return <MdRender text={text} className="md-body max-w-none text-[13px]" />;
}

/** 正文段：超过 `TRANSCRIPT_LONG_BODY_CHARS` 的正文**默认收起** —— markdown 解析与
 *  DOM 都推迟到点开那一刻（去截断后单条正文可以到 MB 级，平铺进 DOM 就是一次
 *  卡顿）；阈值以内的正文与既有渲染逐字一致，不受影响。 */
function LongBodyText({ text, leaves }: { text: string; leaves: TranscriptLeaves }): JSX.Element {
  const { Collapsible } = leaves;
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

/** 子代理系统行（压缩/告警）：弱色小字，不伪装成模型正文。 */
export function NoticeLine({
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

/** 单条流项：工具组折一行摘要；其余按主对话同款视觉分派。
 *  开合状态提在函数顶（条件 hook 会触发 React #310 黑屏，项目守卫强制）。 */
export function TranscriptItem({ it, sessionId, leaves }: { it: TxStreamItem; sessionId?: string; leaves: TranscriptLeaves }): JSX.Element {
  const { UserBubble, ThinkingBlock, Collapsible } = leaves;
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
    //
    // 摘要行 chrome 在流内核 `./stream/ActivityGroupSummary`（与主对话同一份）；
    // 本件只注入过程流侧的差异：3px 竖条图标、小字常亮、密集导轨、组内窗口化。
    // 组内条目同样可能上百上千（去截断后一组连续 read/search 会全并进一组）——
    // 展开组摘要时按「折叠后的行」同粒度窗口化（×N 不会被窗口边界切开，见内核
    // `windowed`）；导轨左缘与上方 14px 行图标插槽同轴（`ml-[6px]`：2px 边框中心
    // 落在插槽中心 7px 处）——与主对话 ToolGroup 同款口径。
    return (
      <ActivityGroupSummary
        icon={<span className="h-[12px] w-[3px] shrink-0 rounded-full bg-ink-faint/50" />}
        summary={summary}
        summaryClassName="text-[12px] leading-[20px] text-ink-soft"
        railClassName="ml-[6px] mt-1 flex flex-col gap-0.5 border-l-2 border-line pb-0.5 pl-3.5"
        windowed
        rows={rows}
        open={open}
        onOpenChange={setOpen}
        collapsible={(o, body) => <Collapsible open={o}>{body}</Collapsible>}
        renderRow={(row) => <RowLine row={row} leaves={leaves} />}
      />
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
  if (m.kind === 'tool_call') return <EntryLine entry={m} leaves={leaves} />;
  // turn_end 只是折叠边界（转录合成），不渲染为内容行。
  if (m.kind === 'turn_end') return <></>;
  return <LongBodyText text={m.text ?? ''} leaves={leaves} />;
}

/** 折叠后的一行：分派顺序在流内核 `stream/ToolRow`（与主对话同一份）；
 *  本件只注入**非受控**思考块、转录侧 `asToolCall` 收口后的快照与工具行。 */
export function RowLine({ row, leaves }: { row: CollapsedRow<TxMessage>; leaves: TranscriptLeaves }): JSX.Element {
  const { ThinkingBlock, SnapshotRun } = leaves;
  return (
    <ToolRow<TxMessage, TxMessage>
      row={row}
      renderThinking={(first) => (
        <ThinkingBlock text={first.text ?? ''} streaming={first.streaming === true} createdAt={first.createdAt} />
      )}
      renderSnapshot={(runs, repeat) => <SnapshotRun entries={runs.map((e) => asToolCall(e))} repeat={repeat} />}
      renderTool={(entry) => <EntryLine entry={entry} leaves={leaves} />}
    />
  );
}

/** 组内条目行：条目本身就是消息（thinking / tool_call 两种），按共享呈现分类分派
 *  （shell → ShellCard，其余 → ToolLine），不再手写 `toolKind === 'execute'` 第二套映射。 */
export function EntryLine({ entry, leaves }: { entry: TxMessage; leaves: TranscriptLeaves }): JSX.Element {
  const { ThinkingBlock, ShellCard, ToolLine } = leaves;
  if (entry.kind === 'thinking') return <ThinkingBlock text={entry.text ?? ''} streaming={entry.streaming === true} createdAt={entry.createdAt} />;
  const msg = asToolCall(entry);
  return toolPresentationOf(msg) === 'shell' ? <ShellCard msg={msg} /> : <ToolLine msg={msg} />;
}
