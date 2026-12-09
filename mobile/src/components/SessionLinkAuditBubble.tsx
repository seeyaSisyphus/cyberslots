/**
 * SessionLinkAuditBubble — 移动端消息流中的跨对话审计卡（notice.type === 'sessionLink'）。
 */

import { AlertTriangle, ArrowUpRight, Link2 } from 'lucide-react';
import type { SessionLinkSystemNotice } from '@shared/sessionLink';

import { useT } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import { useMobileSessionLinkStore } from '../store/sessionLinkStore';
import { BrandSpinner } from './BrandSpinner';

export function SessionLinkAuditBubble({
  notice,
  fallbackText,
  onOpenSession,
}: {
  notice: SessionLinkSystemNotice;
  fallbackText?: string;
  onOpenSession?: (sessionId: string) => void;
}): JSX.Element {
  const t = useT();
  const targetExists = useRemoteStore(
    (s) =>
      s.sessions.some((m) => m.id === notice.targetSessionId) ||
      (Array.isArray(s.archivedSessions) && s.archivedSessions.some((m) => m.id === notice.targetSessionId)),
  );
  const record = useMobileSessionLinkStore((s) => s.records.find((r) => r.linkId === notice.linkId));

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
    <div
      data-sessionlink-audit=""
      className="my-1.5 rounded-xl border px-3 py-2 text-[12px]"
      style={{
        borderColor: 'color-mix(in srgb, var(--line) 75%, transparent)',
        background: 'var(--bg-panel)',
        color: 'var(--ink-soft)',
      }}
    >
      <div className="flex items-start gap-2">
        <span className={`mt-0.5 shrink-0 ${iconClass}`}>
          <Icon size={14} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="min-w-0 break-words font-medium text-ink">{title}</span>
            {awaiting && (
              <span className="inline-flex shrink-0 items-center gap-1 rounded bg-bg-hover px-1.5 py-0.5 text-[10px] text-ink-soft">
                {record?.status === 'running' && <BrandSpinner size={10} />}
                <span>{t('sessionLinkAuditAwaitReturnTag')}</span>
              </span>
            )}
          </div>
          {preview && (
            <div
              className={`mt-1 line-clamp-3 break-words text-[11px] leading-relaxed ${
                notice.error && !notice.summary ? 'text-err' : 'text-ink-faint'
              }`}
            >
              {preview}
            </div>
          )}
        </div>
        {targetExists && onOpenSession ? (
          <button
            type="button"
            onClick={() => onOpenSession(notice.targetSessionId)}
            className="inline-flex shrink-0 items-center gap-0.5 rounded-lg px-2 py-1 text-[11px] font-medium text-info active:opacity-70"
          >
            <ArrowUpRight size={12} className="shrink-0" />
            <span>{t('sessionLinkAuditViewTarget')}</span>
          </button>
        ) : (
          <span className="shrink-0 text-[10.5px] text-ink-faint">
            {t('sessionLinkAuditTargetDeleted')}
          </span>
        )}
      </div>
    </div>
  );
}
