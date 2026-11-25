/**
 * RecordCards — 桌面流内状态记录卡集合（DecisionRecord / QuestionRecord / TodoCard）。
 * 从 MessageItem.tsx 抽出至 stream/leaves/（设计 §3.5 宿主叶子）。
 */

import { useState } from 'react';
import { Check, ChevronRight, Circle, CircleCheck, MessageCircleQuestion, X } from 'lucide-react';

import { CANCELLED_INTERACTION_OPTION_ID } from '@shared/interactionPolicy';
import type { PlanEntry, UnifiedMessage } from '@shared/types';
import { useT } from '../../../i18n';
import { BrandSpinner } from '../../brand';
import { RowIconSlot } from '../../RowIconSlot';

/**
 * 授权交换的进行态提示。用户明确：授权结果不需展示 —— 已作答
 * 不留痕（已在 buildStream 过滤，这里再兜底一道）。仅在等待中给一行
 * 知情提示（品牌 spinner + activity-text 双层流光——正文实色保 LCD 抗锯齿，
 * ::after 高光层走 background-clip:text 遮罩），真正的作答入口在底部 PermissionSheet。
 */
export function DecisionRecord({ msg }: { msg: Extract<UnifiedMessage, { kind: 'permission' }> }): JSX.Element | null {
  if (msg.answeredOptionId !== undefined) return null;
  return (
    <div className="flex items-baseline gap-2 text-ui" style={{ minHeight: 20 }}>
      <RowIconSlot className="translate-y-[1.5px]">
        <BrandSpinner size={12} className="shrink-0 text-warn" />
      </RowIconSlot>
      <span className="activity-text shrink-0 text-[12px] font-medium" data-text="Waiting for approval">Waiting for approval</span>
      <span className="min-w-0 truncate font-mono text-[11.5px] text-ink-faint">{msg.title}</span>
    </div>
  );
}

/**
 * ask_user 的流内记录卡（对照 ChatGPT "Questions Answers"）：保留加粗
 * 问题上下文，下方一行回答 — 选项作答显✓+选项名，自定义回答以
 * Other: 原文留档，跳过/取消显灰色小字；作答入口仍在底部 Sheet。
 */
export function QuestionRecord({ msg }: { msg: Extract<UnifiedMessage, { kind: 'ask_user' }> }): JSX.Element {
  const t = useT();
  const answered = msg.answeredOptionId !== undefined;
  const chosen = msg.options.find((o) => o.optionId === msg.answeredOptionId);
  // 多选作答：按选项顺序 join 展示名（缺名的兜底回 id）。
  const chosenMulti =
    msg.answeredOptionIds && msg.answeredOptionIds.length > 0
      ? msg.answeredOptionIds.map((id) => msg.options.find((o) => o.optionId === id)?.name ?? id).join(t('punctListSep'))
      : undefined;
  const skipped =
    !msg.answeredNote &&
    (chosen ? chosen.kind.startsWith('reject') : msg.answeredOptionId === CANCELLED_INTERACTION_OPTION_ID);
  return (
    <div className="overflow-hidden rounded-lg border border-line">
      <div className="flex items-center gap-2 border-b border-line bg-bg-panel px-3 py-2 text-ui">
        <MessageCircleQuestion size={13} className="shrink-0 text-ink-faint" />
        <span className="font-medium text-ink-soft">{t('modelQuestion')}</span>
        <span className="ml-auto shrink-0">
          {!answered ? (
            <BrandSpinner size={13} className="text-warn" />
          ) : skipped ? (
            <X size={13} className="text-ink-faint" />
          ) : (
            <Check size={13} className="text-ok" />
          )}
        </span>
      </div>
      <div className="space-y-1.5 px-3 py-2.5">
        <div className="text-ui font-semibold leading-snug break-words [overflow-wrap:anywhere]">{msg.question}</div>
        {!answered ? (
          <div className="activity-text text-ui" data-text={t('awaitingAnswer')}>{t('awaitingAnswer')}</div>
        ) : msg.answeredNote ? (
          <div className="text-ui leading-snug text-ink-soft [overflow-wrap:anywhere]">
            <span className="text-ink-faint">Other: </span>
            {msg.answeredNote}
          </div>
        ) : skipped ? (
          <div className="text-ui text-ink-faint">{t('answerSkipped')}</div>
        ) : (
          <div className="flex items-start gap-1.5 text-ui leading-snug text-ink-soft">
            <Check size={13} className="mt-[2.5px] shrink-0 text-ok" />
            <span className="min-w-0">{chosenMulti ?? chosen?.name}</span>
          </div>
        )}
      </div>
    </div>
  );
}

/** 内联 To-dos 卡片：折叠箭头 + 待办标题 + 进度计数 Header；条目行状态
 *  图标随 plan.update 就地刷新（待办圆圈 / 进行中旋转 / 完成划掉）。 */
export function TodoCard({ entries }: { entries: PlanEntry[] }): JSX.Element | null {
  const t = useT();
  const [open, setOpen] = useState(true);
  if (entries.length === 0) return null;
  const done = entries.filter((e) => e.status === 'completed').length;
  const total = entries.length;
  return (
    <div className="overflow-hidden rounded-lg border border-line bg-bg-panel text-ui transition">
      <button
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-bg-hover"
      >
        <ChevronRight size={12} className={`shrink-0 text-ink-faint transition-transform ${open ? 'rotate-90' : ''}`} />
        <span className="shrink-0 font-medium text-ink">{t('todoLabel')}</span>
        <span className="flex-1" />
        <span className="shrink-0 tabular-nums text-ink-faint">
          {done}/{total}
        </span>
      </button>
      {open && (
        <div className="flex flex-col gap-1.5 border-t border-line px-3 py-2.5">
          {entries.map((e, i) => (
            <div key={i} className="flex items-baseline gap-2 text-ui">
              <RowIconSlot>
                {e.status === 'completed' ? (
                  <CircleCheck size={13} className="shrink-0 text-ink-faint" />
                ) : e.status === 'in_progress' ? (
                  <BrandSpinner size={13} className="shrink-0 text-accent" />
                ) : (
                  <Circle size={13} className="shrink-0 text-ink-faint" />
                )}
              </RowIconSlot>
              <span className={e.status === 'completed' ? 'text-ink-soft' : e.status === 'in_progress' ? 'font-medium text-ink' : 'text-ink'}>{e.content}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
