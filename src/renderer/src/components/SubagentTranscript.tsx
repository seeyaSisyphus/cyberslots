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
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import ReactMarkdown from 'react-markdown';
import { ChevronDown, ChevronRight, Clock, X } from 'lucide-react';

import type { SubagentTranscriptEntry, UnifiedMessage } from '@shared/types';
import { buildTranscriptMessages, type TranscriptMessage } from '@shared/subagentTranscript';
import { buildStream, foldFinishedTurns, type GroupEntryOf, type RenderItemOf, type StreamItemOf } from '@shared/turnFold';
import { fmtElapsed } from '@shared/format';
import { defaultRehypePlugins, defaultRemarkPlugins, markdownUrlTransform } from '../mdPlugins';
import { MdFenceScope } from '../mdFence';
import { Collapsible, RowIconSlot, ShellCard, ThinkingBlock, ToolLine } from './MessageItem';
import MdPre from './MdCodeBlock';
import { useT } from '../i18n';
import { useEscClose } from '../hooks/useEscClose';
import { useOverlayTransition } from '../hooks/useOverlayTransition';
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
        <div className="mt-2 flex flex-col gap-1.5">{item.items.map((c) => render(c))}</div>
      </Collapsible>
    </div>
  );
}

/** 单条流项：工具组折一行摘要；其余按主对话同款视觉分派。
 *  开合状态提在函数顶（条件 hook 会触发 React #310 黑屏，项目守卫强制）。 */
function TranscriptItem({ it }: { it: TxStreamItem }): JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(false);
  if (it.type === 'tools') {
    const n = String(it.entries.length);
    const label = it.gkind === 'explore' ? t('subagentExplored', { n }) : t('subagentRan', { n });
    return (
      <div className="text-ui">
        <button onClick={() => setOpen(!open)} className="group flex items-center gap-2">
          <RowIconSlot>
            <span className="h-[12px] w-[3px] shrink-0 rounded-full bg-ink-faint/50" />
          </RowIconSlot>
          <span className="text-[12px] leading-[20px] text-ink-soft">{label}</span>
          {open ? (
            <ChevronDown size={12} className="shrink-0 text-ink-faint" />
          ) : (
            <ChevronRight size={12} className="shrink-0 text-ink-faint opacity-0 transition group-hover:opacity-100" />
          )}
        </button>
        <Collapsible open={open}>
          <div className="mt-1 flex flex-col gap-0.5 border-l-2 border-line pb-0.5 pl-3.5">
            {it.entries.map((e) => (
              <EntryLine key={(e as TxMessage).id} entry={e as TxMessage} />
            ))}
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
  return (
    <div className="md-body max-w-none text-[13px]">
      <MdFenceScope text={m.text ?? ''}>
        <ReactMarkdown remarkPlugins={defaultRemarkPlugins} urlTransform={markdownUrlTransform} rehypePlugins={defaultRehypePlugins} components={{ pre: MdPre }}>
          {m.text ?? ''}
        </ReactMarkdown>
      </MdFenceScope>
    </div>
  );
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
}: {
  entries: readonly SubagentTranscriptEntry[];
  /** 子代理已终态：整段折成 `Worked for` 一行；进行中保持全程展开。 */
  closed: boolean;
  className?: string;
  /** 卡内承载时限高（模态传 flex-1 不限高）。 */
  style?: CSSProperties;
}): JSX.Element | null {
  const items = useMemo(() => buildTranscriptItems(entries, closed), [entries, closed]);
  const bodyRef = useRef<HTMLDivElement>(null);
  // 贴底跟随：新增内容滚到底；用户上翻查看历史时不再打扰（回到底部附近恢复）。
  const stick = useRef(true);
  useEffect(() => {
    const el = bodyRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [items]);
  if (!items.length) return null;
  return (
    <div
      ref={bodyRef}
      onScroll={(e) => {
        const el = e.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      }}
      className={`scroll-quiet flex flex-col gap-2 overflow-y-auto overscroll-contain ${className}`}
      style={style}
    >
      {items.map((it) =>
        it.type === 'worked' ? (
          <WorkedRow
            key={`w-${it.key}`}
            item={it}
            render={(c) => <TranscriptItem key={c.type === 'tools' ? c.id : c.msg.id} it={c} />}
          />
        ) : (
          <TranscriptItem key={it.type === 'tools' ? it.id : it.msg.id} it={it} />
        ),
      )}
    </div>
  );
}

/** 卡内就地展开：限高内滚。 */
export function SubagentTranscript({
  entries,
  closed,
  maxHeight = 320,
}: {
  entries: readonly SubagentTranscriptEntry[];
  closed: boolean;
  maxHeight?: number;
}): JSX.Element | null {
  if (!entries.length) return null;
  return (
    <div className="border-t border-line bg-bg-panel px-3 py-2">
      <SubagentTranscriptBody entries={entries} closed={closed} style={{ maxHeight }} />
    </div>
  );
}

/** ⤢ 全屏只读模态（Esc / 点遮罩 / ✕ 关闭）。 */
export function SubagentTranscriptModal({
  open,
  title,
  entries,
  closed,
  onClose,
}: {
  open: boolean;
  title: string;
  entries: readonly SubagentTranscriptEntry[];
  closed: boolean;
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
            className="rounded-md p-1.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          >
            <X size={16} />
          </button>
        </div>
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-4 py-3">
          <SubagentTranscriptBody entries={entries} closed={closed} className="min-h-0 flex-1" />
        </div>
      </div>
    </div>
  );
}
