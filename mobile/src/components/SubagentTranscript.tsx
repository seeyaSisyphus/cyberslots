/**
 * SubagentTranscript (mobile) — 子代理「自己的对话」视图。
 *
 * 与桌面同源：`@shared/subagentTranscript` 把转录条目还原成消息流，
 * `@shared/turnFold` 做分组与折叠（explore/shell 组、`Worked for`），
 * 渲染落到手机端已有的 TurnParts/StreamItems 组件上 —— 不新造第二套风格。
 *
 * 两种承载：
 *  - `SubagentTranscript`：卡内就地展开（限高内滚，进行中贴底跟随）；
 *  - `SubagentTranscriptSheet`：贴底大抽屉（82vh + 物理返回键拦截），
 *    复刻 RaceLaneSheet 的承载方式。
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';

import { buildTranscriptMessages, type TranscriptMessage } from '@shared/subagentTranscript';
import { buildStream, foldFinishedTurns, type GroupEntryOf, type RenderItemOf, type StreamItemOf } from '@shared/turnFold';
import { fmtElapsed } from '@shared/format';
import type { RemoteMessage, RemoteTranscriptEntry } from '../rpc/protocol';
import { useT } from '../i18n';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { Sheet } from './Sheet';
import { Ic, ThinkingBlock, ToolStandalone } from './TurnParts';
import { MessageBubble } from './MessageBubble';

type MobileItem = RenderItemOf<RemoteMessage>;
type MobileStreamItem = StreamItemOf<RemoteMessage>;
type GroupEntry = GroupEntryOf<RemoteMessage>;

/** 转录消息 → 手机端消息类型：补齐手机端要求的必填字段（status/streaming），
 *  其余字段名与 shared 转换器输出一致，无信息损失。 */
function toRemote(m: TranscriptMessage): RemoteMessage {
  if (m.kind === 'turn_end') {
    return {
      kind: 'turn_end',
      id: m.id,
      turnId: m.turnId,
      stopReason: 'end_turn',
      createdAt: m.createdAt,
    } as RemoteMessage;
  }
  if (m.kind === 'text') {
    return { kind: 'text', id: m.id, turnId: m.turnId, text: m.text ?? '', streaming: false, createdAt: m.createdAt };
  }
  if (m.kind === 'thinking') {
    return { kind: 'thinking', id: m.id, turnId: m.turnId, text: m.text ?? '', streaming: false, createdAt: m.createdAt };
  }
  return {
    kind: 'tool_call',
    id: m.id,
    turnId: m.turnId,
    title: m.title ?? m.toolName ?? 'tool',
    toolKind: m.toolKind ?? 'other',
    toolName: m.toolName,
    status: (m.status ?? 'completed') as Extract<RemoteMessage, { kind: 'tool_call' }>['status'],
    detail: m.content?.text,
    createdAt: m.createdAt,
  };
}

/** 转录 → 渲染项（分组 + 已结束段折叠）。导出供单测直接断言。 */
export function buildMobileTranscriptItems(entries: readonly RemoteTranscriptEntry[], closed: boolean): MobileItem[] {
  const messages = buildTranscriptMessages(entries as never, { closed }).map(toRemote);
  if (!messages.length) return [];
  return foldFinishedTurns(buildStream(messages), messages);
}

/** 单条流项：工具组折一行摘要，其余落到手机端既有组件。 */
function TranscriptItem({ it }: { it: MobileStreamItem }): JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(false);
  if (it.type === 'tools') {
    const n = String(it.entries.length);
    return (
      <div className="text-[13px]">
        <button onClick={() => setOpen(!open)} className="flex items-center gap-2">
          <span className="h-[12px] w-[3px] shrink-0 rounded-full bg-ink-faint/50" />
          <span className="text-[12px] leading-[20px] text-ink-soft">
            {it.gkind === 'explore' ? t('subagentExplored', { n }) : t('subagentRan', { n })}
          </span>
          <span className="text-ink-faint">
            <Ic name={open ? 'chevD' : 'chevR'} size={12} />
          </span>
        </button>
        {open && (
          <div className="mt-1 flex flex-col gap-0.5 border-l-2 border-line pb-0.5 pl-3.5">
            {it.entries.map((e) => (
              <EntryLine key={e.id} entry={e} />
            ))}
          </div>
        )}
      </div>
    );
  }
  const m = it.msg;
  if (m.kind === 'thinking') return <ThinkingBlock msg={m} />;
  if (m.kind === 'tool_call') return <ToolStandalone msg={m} />;
  if (m.kind !== 'text') return <></>;
  return <MessageBubble msg={m} canUndo={false} />;
}

/** 组内条目行：思考/工具（移动端 GroupEntry 直接是消息本身）。 */
function EntryLine({ entry }: { entry: GroupEntry }): JSX.Element {
  if (entry.kind === 'thinking') return <ThinkingBlock msg={entry} />;
  return <ToolStandalone msg={entry} />;
}

/** 过程流本体（卡内与抽屉共用；自身不设外框）。 */
export function SubagentTranscriptBody({
  entries,
  closed,
  className = '',
  style,
}: {
  entries: readonly RemoteTranscriptEntry[];
  closed: boolean;
  className?: string;
  style?: CSSProperties;
}): JSX.Element | null {
  const items = useMemo(() => buildMobileTranscriptItems(entries, closed), [entries, closed]);
  const bodyRef = useRef<HTMLDivElement>(null);
  // 贴底跟随：新增内容滚到底；用户上翻查看历史时不再打扰。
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
          <WorkedRow key={`w-${it.key}`} item={it} render={(c) => <TranscriptItem key={c.type === 'tools' ? c.id : c.msg.id} it={c} />} />
        ) : (
          <TranscriptItem key={it.type === 'tools' ? it.id : it.msg.id} it={it} />
        ),
      )}
    </div>
  );
}

/** 已结束段的 `Worked for` 折叠行。 */
function WorkedRow({ item, render }: { item: Extract<MobileItem, { type: 'worked' }>; render: (it: MobileStreamItem) => JSX.Element }): JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <div className="text-[13px]">
      <button onClick={() => setOpen(!open)} className="flex items-center gap-2">
        <span className="text-ink-faint">
          <Ic name="clock" size={13} />
        </span>
        <span className="text-ink-faint">
          Worked{item.durationMs != null && item.durationMs > 0 ? ` for ${fmtElapsed(item.durationMs)}` : ''}
        </span>
        <span className="text-ink-faint">
          <Ic name={open ? 'chevD' : 'chevR'} size={12} />
        </span>
      </button>
      {open && <div className="mt-2 flex flex-col gap-1.5">{item.items.map((c) => render(c))}</div>}
    </div>
  );
}

/** 卡内就地展开：限高内滚。 */
export function SubagentTranscript({
  entries,
  closed,
  maxHeight = 260,
}: {
  entries: readonly RemoteTranscriptEntry[];
  closed: boolean;
  maxHeight?: number;
}): JSX.Element | null {
  if (!entries.length) return null;
  return (
    <div className="border-t border-line/60 bg-bg-canvas/30 px-3 py-2">
      <SubagentTranscriptBody entries={entries} closed={closed} style={{ maxHeight }} />
    </div>
  );
}

/** 贴底大抽屉（82vh + 返回键拦截；复刻 RaceLaneSheet 承载）。 */
export function SubagentTranscriptSheet({
  open,
  title,
  entries,
  closed,
  onClose,
}: {
  open: boolean;
  title: string;
  entries: readonly RemoteTranscriptEntry[];
  closed: boolean;
  onClose: () => void;
}): JSX.Element | null {
  const t = useT();
  useBackIntercept(open, onClose, { modal: 'subagent-transcript' });
  return (
    <Sheet open={open} onClose={onClose} dock cardClassName="h-[82vh] p-0" dismissable={false}>
      <div className="flex shrink-0 items-center gap-2 px-4 pb-2 pt-3">
        <span className="min-w-0 flex-1 truncate text-[14px] font-medium text-ink">{title}</span>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('close')}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint active:scale-90 active:bg-bg-hover"
        >
          <Ic name="x" size={15} />
        </button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col px-4 pb-3">
        <SubagentTranscriptBody entries={entries} closed={closed} className="min-h-0 flex-1" />
      </div>
    </Sheet>
  );
}
