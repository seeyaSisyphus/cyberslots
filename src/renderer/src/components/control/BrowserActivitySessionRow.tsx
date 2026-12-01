/**
 * BrowserActivitySessionRow — 「浏览器活动中心」单会话卡片行子视图。
 *
 * 按设计固定三层摘要（谁与状态 / 正在做或待审批动作 / 所在页面与操作入口），
 * 展开区按需展示多页签逐页查看（仅 builtin 暴露）、完整 URL 与最近 5 步动作。
 */

import { ArrowUpRight, ChevronRight, CircleAlert, CircleHelp, Globe } from 'lucide-react';

import { timeAgoHuman } from '@shared/format';
import type { BrowserSessionActivity, BrowserSessionActivityState } from '@shared/types';
import { useT, type MsgKey } from '../../i18n';
import { BrandSpinner } from '../brand';
import { Tip } from '../Tip';
import { formatUrlHost } from './browserActivityModel';

function StateChip({
  state,
  t,
}: {
  state: BrowserSessionActivityState;
  t: (k: MsgKey) => string;
}): JSX.Element {
  if (state === 'awaiting') {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 self-center rounded-full bg-warn/15 px-1.5 py-0.5 text-[10px] font-medium text-warn">
        <CircleHelp size={10} className="shrink-0 animate-pulse" />
        <span>{t('browserActivityStateAwaiting')}</span>
      </span>
    );
  }
  if (state === 'acting') {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 self-center rounded-full bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent">
        <BrandSpinner size={11} className="shrink-0" />
        <span>{t('browserActivityStateActing')}</span>
      </span>
    );
  }
  if (state === 'error') {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 self-center rounded-full bg-err/12 px-1.5 py-0.5 text-[10px] font-medium text-err">
        <CircleAlert size={10} className="shrink-0" />
        <span>{t('browserActivityStateError')}</span>
      </span>
    );
  }
  return (
    <span className="inline-flex shrink-0 items-center self-center rounded-full bg-bg-panel px-1.5 py-0.5 text-[10px] font-medium text-ink-faint">
      {t('browserActivityStateIdle')}
    </span>
  );
}

function ActivityActionLine({
  text,
  tip,
  toneClass,
  timestamp,
  t,
}: {
  text: string;
  tip?: string;
  toneClass: string;
  timestamp?: number;
  t: (k: MsgKey, params?: Record<string, string | number>) => string;
}): JSX.Element {
  return (
    <div className="flex items-baseline justify-between gap-2 text-[11px] leading-4">
      <Tip content={tip ?? text} onlyOverflow delay={500} maxWidth={320}>
        <span className={`min-w-0 truncate ${toneClass}`}>{text}</span>
      </Tip>
      {timestamp !== undefined && (
        <span className="shrink-0 font-mono text-[10px] tabular-nums text-ink-faint">
          {timeAgoHuman(timestamp, t)}
        </span>
      )}
    </div>
  );
}

function cardSurfaceClass(state: BrowserSessionActivityState): string {
  if (state === 'awaiting') return 'border-warn/35 bg-warn/[0.06]';
  if (state === 'error') return 'border-err/30 bg-err/[0.04]';
  return 'border-line/45 bg-bg/65 hover:border-line/80';
}

export interface BrowserActivitySessionRowProps {
  item: BrowserSessionActivity;
  sessionName: string;
  isCurrentSession: boolean;
  canOpenSession?: boolean;
  canRevealSession?: boolean;
  expanded: boolean;
  busy: boolean;
  onToggleExpand: () => void;
  onOpenSession: (sessionId: string) => void;
  onRevealPage: (sessionId: string, pageId?: string) => void;
}

export function BrowserActivitySessionRow({
  item,
  sessionName,
  isCurrentSession,
  canOpenSession = true,
  canRevealSession = true,
  expanded,
  busy,
  onToggleExpand,
  onOpenSession,
  onRevealPage,
}: BrowserActivitySessionRowProps): JSX.Element {
  const t = useT();
  const hasSessionId = Boolean(item.sessionId);
  const canOpen = hasSessionId && canOpenSession;
  const host = formatUrlHost(item.pageUrl, {
    blankPage: t('browserActivityBlankPage'),
    localFile: t('browserActivityLocalFile'),
  });
  const locationParts = [item.pageTitle, host && host !== item.pageTitle ? host : undefined].filter(Boolean);
  const locationText =
    locationParts.length > 0 ? locationParts.join(' · ') : t('browserActivityNoPage');

  const hasDetails = Boolean(item.pageUrl) || item.recentActions.length > 0 || item.tabs.length > 1;
  const detailsId = item.sessionId ? `browser-activity-details-${item.sessionId}` : `browser-activity-details-anon-${item.order}`;

  let actionLine: JSX.Element;
  if (item.state === 'awaiting' && item.pendingApproval) {
    actionLine = (
      <ActivityActionLine
        text={t('browserActivityWaitingApproval', { summary: item.pendingApproval.summary })}
        toneClass="font-medium text-warn"
        timestamp={item.pendingApproval.requestedAt}
        t={t}
      />
    );
  } else if (item.state === 'acting') {
    const doingText = item.inFlight
      ? t('browserActivityDoing', { summary: item.inFlight.summary })
      : item.lastAction
        ? t('browserActivityDoing', { summary: item.lastAction.summary })
        : t('controlActing');
    actionLine = (
      <ActivityActionLine
        text={doingText}
        toneClass="text-ink-soft"
        timestamp={item.inFlight?.startedAt}
        t={t}
      />
    );
  } else if (item.state === 'error' && item.lastAction) {
    const failText = t('browserActivityFailed', { summary: item.lastAction.summary });
    actionLine = (
      <ActivityActionLine
        text={failText}
        tip={item.lastAction.error || failText}
        toneClass="text-err"
        timestamp={item.lastAction.at}
        t={t}
      />
    );
  } else if (item.lastAction) {
    actionLine = (
      <ActivityActionLine
        text={t('browserActivityLast', { summary: item.lastAction.summary })}
        toneClass="text-ink-faint"
        timestamp={item.lastAction.at}
        t={t}
      />
    );
  } else {
    actionLine = <ActivityActionLine text={t('browserActivityReadyHint')} toneClass="text-ink-faint" t={t} />;
  }

  return (
    <div
      data-testid={item.sessionId ? `browser-activity-row-${item.sessionId}` : 'browser-activity-row-anon'}
      className={`overflow-hidden rounded-xl border transition-colors ${cardSurfaceClass(item.state)}`}
    >
      <div className="space-y-1 px-3 py-2.5">
        {/* 第一行：会话标题 + 状态标签 */}
        <div className="flex items-baseline justify-between gap-2">
          <div className="flex min-w-0 items-baseline gap-1.5">
            {canOpen ? (
              <Tip content={sessionName} onlyOverflow delay={500} maxWidth={280}>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onOpenSession(item.sessionId)}
                  className="min-w-0 truncate text-left text-[12px] font-medium text-ink transition-colors hover:text-accent disabled:opacity-50"
                >
                  {sessionName}
                </button>
              </Tip>
            ) : (
              <span className="min-w-0 truncate text-[12px] font-medium text-ink">{sessionName}</span>
            )}
            {isCurrentSession && (
              <span className="shrink-0 self-center rounded bg-bg-panel px-1 py-px text-[9.5px] font-medium text-ink-faint">
                {t('browserActivityCurrentSessionTag')}
              </span>
            )}
          </div>
          <StateChip state={item.state} t={t} />
        </div>

        {/* 第二行：正在/等待/最近做什么 */}
        {actionLine}

        {/* 第三行：所在页面 + 多页签角标 + 操作入口 + 展开箭头 */}
        <div className="flex items-center justify-between gap-2 pt-0.5">
          <div className="flex min-w-0 items-center gap-1.5 text-[10.5px] text-ink-faint">
            <Globe size={11} className="shrink-0 opacity-75" />
            <Tip content={item.pageUrl || locationText} onlyOverflow delay={500} maxWidth={340}>
              <span className="min-w-0 truncate">{locationText}</span>
            </Tip>
            {item.tabCount > 1 && (
              <span className="shrink-0 rounded bg-bg-panel px-1 py-px font-mono text-[10px] tabular-nums text-ink-soft">
                {t('browserActivityTabsBadge', { n: item.tabCount })}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {canRevealSession && item.canReveal && hasSessionId && (
              <button
                type="button"
                disabled={busy}
                data-testid={`browser-activity-reveal-${item.sessionId}`}
                onClick={() => onRevealPage(item.sessionId, item.pageId)}
                className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium text-accent transition hover:bg-accent-soft active:scale-95 disabled:opacity-50"
              >
                <span>{t('browserActivityViewPage')}</span>
                <ArrowUpRight size={11} className="shrink-0" />
              </button>
            )}
            {canOpen && (item.state === 'awaiting' || !isCurrentSession) && (
              <button
                type="button"
                disabled={busy}
                data-testid={`browser-activity-open-${item.sessionId}`}
                onClick={() => onOpenSession(item.sessionId)}
                className={`inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium transition active:scale-95 disabled:opacity-50 ${
                  item.state === 'awaiting'
                    ? 'bg-warn/15 text-warn hover:bg-warn/25'
                    : 'text-ink-soft hover:bg-bg-hover hover:text-ink'
                }`}
              >
                <span>{item.state === 'awaiting' ? t('browserActivityGoApprove') : t('browserActivityOpenSession')}</span>
              </button>
            )}
            {hasDetails && (
              <Tip content={t('browserActivityDetailsToggle')}>
                <button
                  type="button"
                  aria-expanded={expanded}
                  aria-controls={expanded ? detailsId : undefined}
                  aria-label={t('browserActivityDetailsToggle')}
                  data-testid={item.sessionId ? `browser-activity-expand-${item.sessionId}` : undefined}
                  onClick={onToggleExpand}
                  className="flex h-5 w-5 items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                >
                  <ChevronRight
                    size={12}
                    className={`transition-transform duration-150 ${expanded ? 'rotate-90' : ''}`}
                  />
                </button>
              </Tip>
            )}
          </div>
        </div>
      </div>

      {expanded && hasDetails && (
        <div id={detailsId} className="space-y-2 border-t border-line/35 bg-bg/40 px-3 py-2 text-[10.5px]">
          {/* 多页签明细（仅 > 1 页签时展示） */}
          {item.tabs.length > 1 && (
            <div className="space-y-1">
              <div className="text-[10px] font-medium text-ink-faint">
                {t('browserActivityTabsHeading', { n: item.tabs.length })}
              </div>
              <div className="space-y-1">
                {item.tabs.map((tab, idx) => {
                  const tabHost = formatUrlHost(tab.url, {
                    blankPage: t('browserActivityBlankPage'),
                    localFile: t('browserActivityLocalFile'),
                  });
                  const tabLabel = [tab.title, tabHost && tabHost !== tab.title ? tabHost : undefined]
                    .filter(Boolean)
                    .join(' · ') || t('browserActivityBlankPage');
                  return (
                    <div
                      key={tab.pageId || `${idx}`}
                      className="flex items-center justify-between gap-2 rounded-lg bg-bg-panel/60 px-2 py-1"
                    >
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span
                          className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                            tab.active ? 'bg-accent' : 'bg-ink-faint/45'
                          }`}
                        />
                        {tab.tabOwner && (
                          <span className="shrink-0 rounded bg-bg px-1 py-px text-[9.5px] font-medium text-ink-faint">
                            {tab.tabOwner === 'agent'
                              ? t('browserActivityTabAgent')
                              : t('browserActivityTabUser')}
                          </span>
                        )}
                        <Tip content={tab.url || tabLabel} onlyOverflow delay={500} maxWidth={320}>
                          <span className="min-w-0 truncate text-ink-soft">{tabLabel}</span>
                        </Tip>
                        {tab.active && (
                          <span className="shrink-0 text-[9.5px] font-medium text-accent">
                            {t('browserActivityTabCurrent')}
                          </span>
                        )}
                      </div>
                      {canRevealSession && tab.canReveal && hasSessionId && tab.pageId && (
                        <button
                          type="button"
                          disabled={busy}
                          data-testid={`browser-activity-reveal-tab-${tab.pageId}`}
                          onClick={() => onRevealPage(item.sessionId, tab.pageId)}
                          className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium text-accent transition hover:bg-accent-soft disabled:opacity-50"
                        >
                          {t('browserActivityViewTab')}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* 完整 URL */}
          {item.pageUrl && (
            <div className="break-all font-mono text-[10px] leading-normal text-ink-faint select-text">
              {item.pageUrl}
            </div>
          )}

          {/* 最近动作轨迹（最多 5 条） */}
          {item.recentActions.length > 0 && (
            <div className="space-y-1">
              <div className="text-[10px] font-medium text-ink-faint">{t('browserActivityRecentActions')}</div>
              <div className="space-y-0.5">
                {item.recentActions.map((act) => (
                  <div key={act.id} className="flex items-baseline justify-between gap-2 text-[10.5px]">
                    <div className="flex min-w-0 items-baseline gap-1.5">
                      <span
                        className={`h-1.5 w-1.5 shrink-0 self-center rounded-full ${
                          act.ok ? 'bg-ok' : 'bg-err'
                        }`}
                      />
                      <Tip content={act.error || act.summary} onlyOverflow delay={500} maxWidth={320}>
                        <span className={`min-w-0 truncate ${act.ok ? 'text-ink-soft' : 'text-err'}`}>
                          {act.summary}
                        </span>
                      </Tip>
                    </div>
                    <span className="shrink-0 font-mono text-[9.5px] tabular-nums text-ink-faint">
                      {timeAgoHuman(act.at, t)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
