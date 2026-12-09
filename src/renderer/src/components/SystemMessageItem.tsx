import { Info } from 'lucide-react';
import { bgNoticeRender, bgNoticeSeparator } from '@shared/bgNotice';
import { parseEngineSwitchDivider, parseSystemNoteView } from '@shared/engineSwitch';
import { sanitizeGoalSystemMessage } from '@shared/goal';
import type { UnifiedMessage } from '@shared/types';
import { translate, useT, type MsgKey } from '../i18n';
import { useChatStore } from '../store/chatStore';
import { SessionLinkAuditCard } from './sessionLink/SessionLinkAuditCard';
import { openLinkedSessionTarget } from './sessionLink/sessionLinkJump';
import { Tip } from './Tip';

function systemNoticeText(msg: Extract<UnifiedMessage, { kind: 'system' }>): string {
  if (msg.notice?.type !== 'bgDone') return sanitizeGoalSystemMessage(msg.text);
  const lang = useChatStore.getState().settings?.language ?? 'zh';
  const r = bgNoticeRender(msg.notice, bgNoticeSeparator(lang));
  return translate(r.key as MsgKey, r.params);
}

export function SystemMessageItem({
  msg,
  sessionId,
}: {
  msg: Extract<UnifiedMessage, { kind: 'system' }>;
  sessionId?: string;
}): JSX.Element {
  const t = useT();

  if (msg.notice?.type === 'sessionLink') {
    return (
      <SessionLinkAuditCard
        notice={msg.notice}
        fallbackText={msg.text}
        sessionId={sessionId}
        onOpenSession={(targetId) => {
          openLinkedSessionTarget(targetId);
        }}
      />
    );
  }

  if (msg.text.startsWith('⇄')) {
    const switchView = parseEngineSwitchDivider(msg);
    return (
      <div className="flex items-center gap-3 py-1 text-[11px] text-ink-faint">
        <span className="h-px flex-1 bg-line" />
        <div className="inline-flex items-center gap-1.5 shrink-0 max-w-full">
          <span>{switchView.title}</span>
          {switchView.detail && (
            <Tip
              content={
                <div className="max-w-sm whitespace-pre-line text-xs leading-relaxed text-ink p-1">
                  {switchView.detail}
                </div>
              }
            >
              <span
                role="button"
                tabIndex={0}
                data-action="handover-detail"
                className="inline-flex h-4 w-4 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink cursor-pointer"
                aria-label={t('engineSwitchDetail')}
              >
                <Info size={12} />
              </span>
            </Tip>
          )}
        </div>
        <span className="h-px flex-1 bg-line" />
      </div>
    );
  }

  const noteView = parseSystemNoteView({ text: systemNoticeText(msg), detail: msg.detail });
  return (
    <div className="whitespace-pre-wrap text-[11.5px] leading-5 text-ink-faint">
      <span>{noteView.text}</span>
      {noteView.detail && (
        <Tip
          content={
            <div className="max-w-sm whitespace-pre-line text-xs leading-relaxed text-ink p-1">
              {noteView.detail}
            </div>
          }
        >
          <span
            role="button"
            tabIndex={0}
            data-action="system-note-detail"
            className="ml-1 inline-flex h-4 w-4 align-text-bottom items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink cursor-pointer"
            aria-label={t('systemNoteDetail')}
          >
            <Info size={12} />
          </span>
        </Tip>
      )}
    </div>
  );
}
