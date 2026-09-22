/** 子代理与赛马共用消息渲染与阅读区，仅在此转换转录数据。 */
import { useMemo, type CSSProperties } from 'react';
import { buildTranscriptMessages, type TranscriptMessage } from '@shared/subagentTranscript';
import type { RemoteMessage, RemoteTranscriptEntry } from '../rpc/protocol';
import { useT } from '../i18n';
import { Md } from './MdBody';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { useRemoteStore } from '../store/remoteStore';
import { Sheet } from './Sheet';
import { Ic } from './TurnParts';
import { BrandSpinner } from './BrandSpinner';
import { buildRenderItems } from './StreamItems';
import { StreamPane } from './StreamPane';
import { copyText } from '../services/clipboard';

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

export function buildMobileTranscriptItems(entries: readonly RemoteTranscriptEntry[], closed: boolean, taskPrompt?: string) {
  const messages = buildTranscriptMessages(entries as never, { closed }).map(toRemote);
  if (taskPrompt?.trim()) messages.unshift({ kind: 'user', id: 'st-prompt', turnId: 0, text: taskPrompt, createdAt: entries[0]?.ts ?? 0 });
  return buildRenderItems(messages, { hideTurnStats: true });
}

type TranscriptProps = {
  entries: readonly RemoteTranscriptEntry[];
  closed: boolean;
  taskPrompt?: string;
  taskPromptTruncated?: boolean;
  /** 收卡摘要（结果摘要段）：卡片与放大弹窗共用同一呈现。 */
  summary?: string;
  taskId?: string;
};

/** 结果摘要段（卡片 / 放大弹窗共用）：标签 + markdown 正文 + 左缘强调条 ——
 *  「结论 ≠ 过程」的视觉分层；限高滚动由用户自己翻。 */
export function SubagentResultSummary({ text, label }: { text: string; label: string }): JSX.Element {
  return (
    <div className="border-t border-line/60 bg-bg-canvas/40 px-3 py-2.5">
      <div className="mb-1.5 text-[9.5px] font-semibold uppercase tracking-wider text-ink-faint">{label}</div>
      <div className="max-h-60 overflow-auto border-l-2 border-accent/40 pl-2.5">
        <Md text={text} />
      </div>
    </div>
  );
}

export function SubagentTranscriptBody({ entries, closed, taskPrompt, taskPromptTruncated, summary, taskId = 'subagent', className, style, showMissing = false, showBackToBottom = true }:
  TranscriptProps & { className?: string; style?: CSSProperties; showMissing?: boolean; showBackToBottom?: boolean }): JSX.Element {
  const t = useT();
  const showToast = useRemoteStore((s) => s.showToast);
  const items = useMemo(() => buildMobileTranscriptItems(entries, closed, taskPrompt), [entries, closed, taskPrompt]);
  // 结果摘要段：与任务书同文本时不重复（KAP 的卡 text 就是派发任务书）。
  const showSummary = !!summary && summary !== taskPrompt;
  return <StreamPane items={items} scrollKey={taskId} initialPosition={taskPrompt ? 'top' : 'bottom'} className={className} style={style}
    showBackToBottom={showBackToBottom}
    ctx={{ canUndo: false, busy: !closed, onCopyUserPrompt: (text) => {
      // copyText 永不抛（非安全上下文下 navigator.clipboard 是 undefined）。
      void copyText(text).then((ok) => showToast(t(ok ? 'copied' : 'copyFailed')));
    } }}
    before={taskPromptTruncated || (showMissing && !taskPrompt) ? <div className="mb-2 text-[11px] text-ink-faint">{t(taskPromptTruncated ? 'subagentPromptTruncated' : 'subagentPromptMissing')}</div> : undefined}
    after={showSummary ? <SubagentResultSummary text={summary!} label={t('subagentResult')} /> : undefined}
    empty={<div className="flex items-center justify-center gap-2 py-8 text-[12px] text-ink-faint">{!closed && <BrandSpinner size={13} />}{t(closed ? 'raceNoOutput' : 'raceWaitingOutput')}</div>}
  />;
}

export function SubagentTranscript({ maxHeight = 260, ...props }: TranscriptProps & { maxHeight?: number }): JSX.Element | null {
  if (!props.entries.length && !props.taskPrompt) return null;
  return <div className="border-t border-line/60 bg-bg-canvas/30"><SubagentTranscriptBody {...props} showBackToBottom={false} className="min-h-0" style={{ maxHeight }} /></div>;
}

export function SubagentTranscriptSheet({ open, title, onClose, ...props }: TranscriptProps & { open: boolean; title: string; onClose: () => void }): JSX.Element | null {
  const t = useT();
  useBackIntercept(open, onClose, { modal: 'subagent-transcript' });
  return (
    <Sheet open={open} onClose={onClose} dock portal cardClassName="h-[82vh] p-0" dismissable={false}>
      <div className="flex shrink-0 items-start gap-2 border-b border-line/50 px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="mb-1 text-[10.5px] text-ink-faint">{t('subagentTask')} · {t('subagentProcess')}</div>
          <div className="text-[14px] font-medium text-ink break-words">{title}</div>
        </div>
        <button type="button" onClick={onClose} aria-label={t('close')} className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint active:scale-90 active:bg-bg-hover"><Ic name="x" size={15} /></button>
      </div>
      <SubagentTranscriptBody {...props} showMissing />
    </Sheet>
  );
}
