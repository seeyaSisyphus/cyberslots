import { AlertTriangle, ArrowUpRight, Link2 } from 'lucide-react';

import type { SessionLinkSystemNotice } from '@shared/sessionLink';
import { useT } from '../../i18n';
import { useChatStore } from '../../store/chatStore';
import { useSessionLinkStore } from '../../store/sessionLinkStore';
import { BrandSpinner } from '../brand';

export interface SessionLinkAuditCardProps {
  notice: SessionLinkSystemNotice;
  fallbackText?: string;
  onOpenSession?: (sessionId: string) => void;
}

export function SessionLinkAuditCard({
  notice,
  fallbackText,
  onOpenSession,
}: SessionLinkAuditCardProps): JSX.Element {
  const t = useT();
  const targetExists = useChatStore((s) => s.sessions.some((m) => m.id === notice.targetSessionId));
  const record = useSessionLinkStore((s) => s.records.find((r) => r.linkId === notice.linkId));
  const warning = notice.action === 'loopBlocked' || notice.action === 'failed';
  const Icon = warning ? AlertTriangle : Link2;
  const iconClass = warning ? 'text-err' : notice.action === 'dispatched' ? 'text-accent' : 'text-info';
  const awaiting = record?.status === 'running' || (notice.awaitReturn && record?.status === 'pending');
  const preview = notice.summary || notice.error || notice.reason || fallbackText;

  let title: string;
  switch (notice.action) {
    case 'dispatched':
      title = t('sessionLinkAuditDispatched', { target: notice.targetTitle });
      break;
    case 'returned':
      title = t('sessionLinkAuditReturned', { target: notice.targetTitle });
      break;
    case 'failed':
      title = t('sessionLinkAuditFailed', { target: notice.targetTitle });
      break;
    case 'loopBlocked':
      title = t('sessionLinkAuditLoopBlocked');
      break;
    case 'readOnly':
      title = notice.targetTitle;
      break;
  }

  return (
    <div className="my-2 mx-auto max-w-[680px] rounded-xl border border-line/70 bg-bg-panel px-3 py-2 text-[12px] text-ink-soft">
      <div className="flex items-start gap-2">
        <span className={`mt-0.5 shrink-0 self-center ${iconClass}`}>
          <Icon size={14} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="min-w-0 break-words leading-normal text-ink">{title}</span>
            {awaiting ? (
              <span className="inline-flex shrink-0 items-center gap-1 self-center rounded-md bg-bg-hover px-1.5 py-0.5 text-[10px] text-ink-soft">
                {record?.status === 'running' ? <BrandSpinner size={11} /> : null}
                <span>{t('sessionLinkAuditAwaitReturnTag')}</span>
              </span>
            ) : null}
          </div>
          {preview ? (
            <div className={`mt-1 line-clamp-2 pb-0.5 text-[11px] leading-normal ${notice.error && !notice.summary ? 'text-err' : 'text-ink-faint'}`}>
              {preview}
            </div>
          ) : null}
        </div>
        {targetExists && onOpenSession ? (
          <button
            type="button"
            onClick={() => onOpenSession(notice.targetSessionId)}
            className="inline-flex shrink-0 items-center gap-1 self-center rounded-lg px-2 py-1 text-[11px] text-info transition hover:bg-bg-hover active:scale-[0.98]"
          >
            <ArrowUpRight size={12} className="shrink-0" />
            <span className="whitespace-nowrap">{t('sessionLinkAuditViewTarget')}</span>
          </button>
        ) : (
          <span className="shrink-0 self-center text-[10.5px] text-ink-faint">{t('sessionLinkAuditTargetDeleted')}</span>
        )}
      </div>
    </div>
  );
}
