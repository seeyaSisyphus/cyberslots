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
 */
import { useMemo, useState, type ReactNode } from 'react';

import { type TranscriptMessage } from '@shared/subagentTranscript';
import { collapseSnapshotRuns, type CollapsedRow, type RenderItemOf, type StreamItemOf } from '@shared/turnFold';
import { formatActivitySummary, summarizeActivity, toolPresentationOf } from '@shared/toolPresentation';
import type { UnifiedMessage } from '@shared/types';

import { MdRender } from '../MdRender';
import { ACTIVITY_RAIL_AXIS_CLASS } from '../RowIconSlot';
import { ActivityGroupSummary } from './ActivityGroupSummary';
import { ActivityWindow } from './ActivityWindow';
import { useFoldDefaults } from './StreamFoldContext';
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
  /** edit 工具卡（需传 sessionId 供相对路径归一）。 */
  EditCard: (props: { msg: ToolCallMsg; sessionId: string }) => JSX.Element;
  /** shell 工具卡。 */
  ShellCard: (props: { msg: ToolCallMsg }) => JSX.Element;
  /** 其余工具行。 */
  ToolLine: (props: { msg: ToolCallMsg }) => JSX.Element;
  /** 同签名快照 `×N` 行。 */
  SnapshotRun: (props: { entries: ToolCallMsg[]; repeat: number }) => JSX.Element;
  /** 桌面唯一折叠动画容器（宿主 `MessageItem.Collapsible`）。 */
  Collapsible: (props: { open: boolean; children: ReactNode }) => JSX.Element | null;
}

/** `TranscriptMessage` 转成叶子组件可消费的 `tool_call` 形状。 */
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
    ...(m.locations?.length ? { locations: m.locations } : {}),
    content: m.content,
    createdAt: m.createdAt,
  } as ToolCallMsg;
}

/** 正文 markdown 块（子代理回复正文的唯一渲染入口，直接全文平铺，与主对话一致）。
 *  左缘口径（契约 305，2026-10-07 用户截图裁决）：正文、`Worked for` 折叠行、
 *  折叠行下方通宽分隔线三者左缘同轴 0 起排 —— 正文**不得**挂 `pl-[22px]` 一类
 *  外边距缩进；缩进层级由各自内部图标槽承担（工具行 `RowIconSlot` 14px + gap-2
 *  8px = 22px、思考行、分段块 `ml-[6px] border-l-2 pl-3.5` = 22px）。 */
function MarkdownBody({ text }: { text: string }): JSX.Element {
  return <MdRender text={text} className="md-body max-w-none text-[13px]" />;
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
export function TranscriptItem({ it, sessionId, leaves, live = false }: { it: TxStreamItem; sessionId?: string; leaves: TranscriptLeaves; live?: boolean }): JSX.Element {
  const { UserBubble, ThinkingBlock, Collapsible } = leaves;
  const { toolSummaryOpen } = useFoldDefaults();
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const open = userOpen ?? toolSummaryOpen;
  // 活动窗内思考展开态（与主对话同构：只有用户点击才展开，流式结束不自动合拢）。
  const [thinkOverrides, setThinkOverrides] = useState<Record<string, boolean>>({});
  // 摘要 / 快照折叠只随流项引用变化重算（ActivityWindow 那种每秒计时器不在这里，
  // 但组内条目可能上千，仍不在每次渲染重跑 parseAgentRoster）。
  const { summary, breakdown, rows, counts } = useMemo(() => {
    if (it.type !== 'tools') {
      return { summary: '', breakdown: '', rows: [] as Array<CollapsedRow<TxMessage>>, counts: null };
    }
    const activity = summarizeActivity(it.entries as TxMessage[]);
    return {
      summary: formatActivitySummary(activity),
      breakdown: formatActivitySummary(activity, 'expanded'),
      rows: collapseSnapshotRuns(it.entries as TxMessage[]),
      counts: activity,
    };
  }, [it]);
  if (it.type === 'tools') {
    // 运行中的尾组：与主对话同款活动窗（3 行视窗 + 驻留 + 思考单行预览）。
    // 终态组 / 历史组仍走摘要行，保持「完整转录可回溯」。
    if (live && counts) {
      return (
        <ActivityWindow
          rows={rows}
          counts={counts}
          entries={it.entries as TxMessage[]}
          thinkOverrides={thinkOverrides}
          onThinkOverride={(id, open) => setThinkOverrides((prev) => ({ ...prev, [id]: open }))}
        />
      );
    }
    // 摘要文案与主对话 ToolGroup 同源（@shared/toolPresentation 的
    // summarizeActivity / formatActivitySummary）：只数工具卡（不计思考行）、按类别
    // 计数、复数随数量走；折叠态单类别给具体短语、多类别只报真实调用数，展开态
    // 分类明细由 shared 生成。该行是引擎行为的英文标注，不随界面语言变化。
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
        breakdown={breakdown}
        summaryClassName="text-[12px] leading-[20px] text-ink-soft"
        railClassName={`${ACTIVITY_RAIL_AXIS_CLASS} mt-1 flex flex-col gap-0.5 border-line pb-0.5`}
        windowed
        rows={rows}
        open={open}
        onOpenChange={setUserOpen}
        collapsible={(o, body) => <Collapsible open={o}>{body}</Collapsible>}
        renderRow={(row) => <RowLine row={row} leaves={leaves} sessionId={sessionId} />}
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
  if (m.kind === 'tool_call') return <EntryLine entry={m} leaves={leaves} sessionId={sessionId} />;
  // turn_end 只是折叠边界（转录合成），不渲染为内容行。
  if (m.kind === 'turn_end') return <></>;
  return <MarkdownBody text={m.text ?? ''} />;
}

/** 折叠后的一行：分派顺序在流内核 `stream/ToolRow`（与主对话同一份）；
 *  本件只注入**非受控**思考块、转录侧 `asToolCall` 收口后的快照与工具行。 */
export function RowLine({ row, leaves, sessionId }: { row: CollapsedRow<TxMessage>; leaves: TranscriptLeaves; sessionId?: string }): JSX.Element {
  const { ThinkingBlock, SnapshotRun } = leaves;
  return (
    <ToolRow<TxMessage, TxMessage>
      row={row}
      renderThinking={(first) => (
        <ThinkingBlock text={first.text ?? ''} streaming={first.streaming === true} createdAt={first.createdAt} />
      )}
      renderSnapshot={(runs, repeat) => <SnapshotRun entries={runs.map((e) => asToolCall(e))} repeat={repeat} />}
      renderTool={(entry) => <EntryLine entry={entry} leaves={leaves} sessionId={sessionId} />}
    />
  );
}

/** 组内条目行：条目本身就是消息（thinking / tool_call 两种），按共享呈现分类分派
 *  （edit → EditCard，shell → ShellCard，其余 → ToolLine），不再手写第二套映射。 */
export function EntryLine({ entry, leaves, sessionId }: { entry: TxMessage; leaves: TranscriptLeaves; sessionId?: string }): JSX.Element {
  const { ThinkingBlock, EditCard, ShellCard, ToolLine } = leaves;
  if (entry.kind === 'thinking') return <ThinkingBlock text={entry.text ?? ''} streaming={entry.streaming === true} createdAt={entry.createdAt} />;
  const msg = asToolCall(entry);
  const pres = toolPresentationOf(msg);
  if (pres === 'edit') return <EditCard msg={msg} sessionId={sessionId ?? ''} />;
  return pres === 'shell' ? <ShellCard msg={msg} /> : <ToolLine msg={msg} />;
}
