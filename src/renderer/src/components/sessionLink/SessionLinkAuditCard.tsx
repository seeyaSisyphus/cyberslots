import { useMemo, useState } from 'react';
import { AlertTriangle, ArrowUpRight, ChevronDown, ChevronUp, Link2 } from 'lucide-react';

import {
  deriveSessionLinkAuditView,
  formatSessionLinkChipScopeTag,
  type SessionLinkSystemNotice,
} from '@shared/sessionLink';
import { useT } from '../../i18n';
import { useChatStore } from '../../store/chatStore';
import { useSessionLinkStore } from '../../store/sessionLinkStore';
import { Lightbox } from '../attachments';
import { BrandSpinner } from '../brand';
import MdLink from '../MdLink';
import { MdRender, type MdRenderComponents } from '../MdRender';
import { MdCode } from '../stream/leaves/MdCode';
import { getLinkedSessionJumpState } from './sessionLinkJump';

export interface SessionLinkAuditCardProps {
  notice: SessionLinkSystemNotice;
  fallbackText?: string;
  sessionId?: string;
  onOpenSession?: (sessionId: string) => void;
}

export function SessionLinkAuditCard({
  notice,
  fallbackText,
  sessionId,
  onOpenSession,
}: SessionLinkAuditCardProps): JSX.Element {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const [zoomSrc, setZoomSrc] = useState<string | null>(null);
  const effectiveSessionId = sessionId ?? notice.targetSessionId;
  const targetJumpState = useChatStore((s) =>
    getLinkedSessionJumpState(s.sessions.find((m) => m.id === notice.targetSessionId)),
  );
  const record = useSessionLinkStore((s) => s.records.find((r) => r.linkId === notice.linkId));
  const { warning, awaiting, targetLabel } = deriveSessionLinkAuditView(notice, record);
  const Icon = warning ? AlertTriangle : Link2;
  const iconClass = warning ? 'text-err' : notice.action === 'dispatched' ? 'text-accent' : 'text-info';
  const isReturned = notice.action === 'returned';
  const rawSummary = notice.summary?.trim() || '';
  const summaryTruncated = Boolean(
    notice.summaryTruncated || (rawSummary && /\n…\[truncated \d+ chars\]…\n/.test(rawSummary)),
  );
  const collapsedReturnPreview = rawSummary ? rawSummary.replace(/\s+/g, ' ').trim() : '';
  const canExpand = isReturned && (rawSummary.includes('\n') || rawSummary.length > 80);
  const mdOverrides = useMemo<Pick<MdRenderComponents, 'a' | 'code' | 'img'>>(
    () => ({
      a: (props) => <MdLink {...props} sessionId={effectiveSessionId} />,
      code: (props) => <MdCode {...props} sessionId={effectiveSessionId} />,
      img: ({ src, alt }) =>
        src ? (
          <img
            src={src}
            alt={alt ?? ''}
            loading="lazy"
            onClick={() => setZoomSrc(src)}
            className="my-1 max-h-48 max-w-full cursor-zoom-in rounded-lg object-contain"
          />
        ) : null,
    }),
    [effectiveSessionId],
  );
  const preview = notice.summary || notice.error || notice.reason || fallbackText;
  const sourceScopeLabel =
    notice.action === 'dispatched' && notice.sourceContextScope
      ? formatSessionLinkChipScopeTag(
          {
            mode: 'read',
            readScope: notice.sourceContextScope,
            ...(notice.sourceContextScope === 'turns' && notice.sourceContextTurnCount
              ? { turnIndices: Array.from({ length: notice.sourceContextTurnCount }, (_, i) => i) }
              : {}),
          },
          {
            lastTurn: t('sessionLinkScopeShortLastTurn'),
            recent3: t('sessionLinkScopeShortRecent3'),
            recent6: t('sessionLinkScopeShortRecent6'),
            full: t('sessionLinkScopeShortFull'),
            turns: t('sessionLinkScopeShortTurns'),
          },
        )
      : undefined;

  let title: string;
  switch (notice.action) {
    case 'dispatched':
      title = t('sessionLinkAuditDispatched', { target: targetLabel });
      break;
    case 'returned':
      title = t('sessionLinkAuditReturned', { target: targetLabel });
      break;
    case 'failed':
      title = t('sessionLinkAuditFailed', { target: targetLabel });
      break;
    case 'loopBlocked':
      title = t('sessionLinkAuditLoopBlocked');
      break;
    case 'readOnly':
      title = targetLabel;
      break;
  }

  return (
    <div
      data-sessionlink-audit={notice.action}
      className="my-2 mx-auto max-w-[680px] rounded-xl border border-line/70 bg-bg-panel px-3 py-2 text-[12px] text-ink-soft"
    >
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
            {sourceScopeLabel ? (
              <span className="inline-flex shrink-0 items-center rounded-md bg-accent/10 px-1.5 py-0.5 text-[10px] text-accent">
                {t('sessionLinkAuditSourceContextTag', { scope: sourceScopeLabel })}
              </span>
            ) : null}
          </div>
          {isReturned ? (
            !expanded ? (
              <div className="mt-1 line-clamp-2 pb-0.5 text-[11px] leading-normal text-ink-faint">
                {collapsedReturnPreview || t('sessionLinkReturnEmpty')}
              </div>
            ) : null
          ) : preview ? (
            <div className={`mt-1 line-clamp-2 pb-0.5 text-[11px] leading-normal ${notice.error && !notice.summary ? 'text-err' : 'text-ink-faint'}`}>
              {preview}
            </div>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1 self-center">
          {canExpand ? (
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="inline-flex shrink-0 items-center gap-0.5 rounded-lg px-2 py-1 text-[11px] font-medium text-accent transition hover:bg-bg-hover active:scale-[0.98]"
            >
              <span>{expanded ? t('sessionLinkReturnCollapse') : t('sessionLinkReturnExpand')}</span>
              {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            </button>
          ) : null}
          {targetJumpState === 'jumpable' ? (
            onOpenSession ? (
              <button
                type="button"
                onClick={() => onOpenSession(notice.targetSessionId)}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-info transition hover:bg-bg-hover active:scale-[0.98]"
              >
                <ArrowUpRight size={12} className="shrink-0" />
                <span className="whitespace-nowrap">{t('sessionLinkAuditViewTarget')}</span>
              </button>
            ) : null
          ) : (
            <span className="shrink-0 text-[10.5px] text-ink-faint">
              {t(
                targetJumpState === 'unavailable'
                  ? 'sessionLinkAuditTargetUnavailable'
                  : 'sessionLinkAuditTargetDeleted',
              )}
            </span>
          )}
        </div>
      </div>
      {isReturned && expanded && rawSummary ? (
        <div className="mt-2 max-h-80 overflow-y-auto overscroll-contain scroll-quiet border-t border-line/45 pt-2 text-[12px] text-ink">
          <MdRender
            text={rawSummary}
            className="md-body max-w-none text-[12px]"
            sessionId={effectiveSessionId}
            messageId={notice.linkId}
            a={mdOverrides.a}
            code={mdOverrides.code}
            img={mdOverrides.img}
          />
          {summaryTruncated ? (
            <div className="mt-2 border-t border-line/35 pt-1.5 text-[10.5px] text-ink-faint">
              {t('sessionLinkSummaryTruncated')}
            </div>
          ) : null}
        </div>
      ) : null}
      <Lightbox
        srcs={zoomSrc ? [zoomSrc] : []}
        index={zoomSrc ? 0 : null}
        onIndexChange={() => {}}
        onClose={() => setZoomSrc(null)}
      />
    </div>
  );
}
