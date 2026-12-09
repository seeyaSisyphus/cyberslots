/**
 * SessionLinkAuditBubble — 移动端消息流中的跨对话审计卡（notice.type === 'sessionLink'）。
 */

import { useState } from 'react';
import { AlertTriangle, ArrowUpRight, ChevronDown, ChevronUp, Link2 } from 'lucide-react';
import {
  deriveSessionLinkAuditView,
  formatSessionLinkChipScopeTag,
  type SessionLinkSystemNotice,
} from '@shared/sessionLink';

import { useT } from '../i18n';
import { haptics } from '../services/haptics';
import { useRemoteStore } from '../store/remoteStore';
import { useMobileSessionLinkStore } from '../store/sessionLinkStore';
import { BrandSpinner } from './BrandSpinner';
import { Md } from './MdBody';
import { canJumpToMobileLinkedSessionId } from './sessionLink/mobileSessionLinkJump';

export function SessionLinkAuditBubble({
  notice,
  fallbackText,
  onOpenSession,
  onImage,
}: {
  notice: SessionLinkSystemNotice;
  fallbackText?: string;
  onOpenSession?: (sessionId: string) => void;
  onImage?: (src: string) => void;
}): JSX.Element {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const targetExists = useRemoteStore((s) =>
    canJumpToMobileLinkedSessionId(s, notice.targetSessionId),
  );
  const record = useMobileSessionLinkStore((s) => s.records.find((r) => r.linkId === notice.linkId));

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
            {sourceScopeLabel ? (
              <span className="inline-flex shrink-0 items-center rounded bg-accent/10 px-1.5 py-0.5 text-[10px] text-accent">
                {t('sessionLinkAuditSourceContextTag', { scope: sourceScopeLabel })}
              </span>
            ) : null}
          </div>
          {isReturned ? (
            !expanded ? (
              <div className="mt-1 line-clamp-2 break-words text-[11px] leading-relaxed text-ink-faint">
                {collapsedReturnPreview || t('sessionLinkReturnEmpty')}
              </div>
            ) : null
          ) : (
            preview && (
              <div
                className={`mt-1 line-clamp-3 break-words text-[11px] leading-relaxed ${
                  notice.error && !notice.summary ? 'text-err' : 'text-ink-faint'
                }`}
              >
                {preview}
              </div>
            )
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {canExpand ? (
            <button
              type="button"
              onClick={() => {
                haptics.impact('light');
                setExpanded((v) => !v);
              }}
              className="inline-flex shrink-0 items-center gap-0.5 rounded-lg px-2 py-1 text-[11px] font-medium text-accent active:opacity-70"
            >
              <span>{expanded ? t('sessionLinkReturnCollapse') : t('sessionLinkReturnExpand')}</span>
              {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            </button>
          ) : null}
          {targetExists ? (
            onOpenSession ? (
              <button
                type="button"
                onClick={() => {
                  haptics.impact('light');
                  onOpenSession(notice.targetSessionId);
                }}
                className="inline-flex shrink-0 items-center gap-0.5 rounded-lg px-2 py-1 text-[11px] font-medium text-info active:opacity-70"
              >
                <ArrowUpRight size={12} className="shrink-0" />
                <span>{t('sessionLinkAuditViewTarget')}</span>
              </button>
            ) : null
          ) : (
            <span className="shrink-0 text-[10.5px] text-ink-faint">
              {t('sessionLinkAuditTargetDeleted')}
            </span>
          )}
        </div>
      </div>
      {isReturned && expanded && rawSummary ? (
        <div
          className="mt-2 max-h-72 overflow-y-auto overscroll-contain pt-2 text-[12px] text-ink"
          style={{ borderTop: '1px solid color-mix(in srgb, var(--line) 45%, transparent)' }}
        >
          <Md text={rawSummary} onImage={onImage} />
          {summaryTruncated ? (
            <div
              className="mt-2 pt-1.5 text-[10.5px] text-ink-faint"
              style={{ borderTop: '1px solid color-mix(in srgb, var(--line) 35%, transparent)' }}
            >
              {t('sessionLinkSummaryTruncated')}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
