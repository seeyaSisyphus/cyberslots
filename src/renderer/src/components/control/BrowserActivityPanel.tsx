/**
 * BrowserActivityPanel — 顶栏「浏览器活动中心」弹层本体。
 *
 * 按会话投影正在使用浏览器的对话：
 * - 分桶防跳动排序（待确认 > 出错 > 操作中 > 空闲，桶内按建连序号固定）；
 * - 行内三层信息委托 `BrowserActivitySessionRow`；
 * - 面板保持合理宽度与最大高度（中间滚动，头尾固定），底部提供模式知悉、设置入口及二段确认停服。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AppWindow,
  ChevronRight,
  HelpCircle,
  Settings2,
  Smartphone,
  Square,
  X,
} from 'lucide-react';

import type { BrowserPanelState, BrowserSessionActivity } from '@shared/types';
import { useChatStore } from '../../store/chatStore';
import { useRaceStore } from '../../store/raceStore';
import { showToast } from '../../store/toastStore';
import { useT, type MsgKey } from '../../i18n';
import { BrandHero, BrandSpinner } from '../brand';
import { Tip } from '../Tip';
import {
  BROWSER_STATUS_LABEL_KEY,
  CONTROL_STATUS_DOT_CLS,
  deriveBrowserBadgeSignal,
  isBrowserSubsession,
  partitionBrowserSessions,
  resolveSessionDisplayName,
} from './browserActivityModel';
import { navigateToBrowserSession } from './browserActivityNavigate';
import { BrowserActivitySessionRow } from './BrowserActivitySessionRow';

function modeMeta(
  mode: BrowserPanelState['mode'],
  t: (k: MsgKey) => string,
): { label: string; hint: string } {
  if (mode === 'everyday') return { label: t('controlModeEveryday'), hint: t('browserPanelEveryday') };
  if (mode === 'builtin') return { label: t('controlModeBuiltin'), hint: t('browserPanelBuiltin') };
  return { label: t('controlModeManaged'), hint: t('browserModeHintManaged') };
}

export interface BrowserActivityPanelProps {
  browser: BrowserPanelState;
  open: boolean;
  onClose: () => void;
  onStart: () => void;
  onStop: () => void;
  onOpenSettings: () => void;
}

export function BrowserActivityPanel({
  browser,
  open,
  onClose,
  onStart,
  onStop,
  onOpenSettings,
}: BrowserActivityPanelProps): JSX.Element {
  const t = useT();
  const sessionsMeta = useChatStore((s) => s.sessions);
  const activeSessionId = useChatStore((s) => s.activeSessionId);
  const dashboardOpen = useChatStore((s) => s.dashboardOpen);
  const activeRaceId = useRaceStore((s) => s.activeRaceId);

  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [idleExpanded, setIdleExpanded] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const [revealing, setRevealing] = useState(false);
  const [navigating, setNavigating] = useState(false);
  const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const busyRef = useRef(false);
  const busy = revealing || navigating;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!open || browser.status !== 'running') {
      setConfirmStop(false);
      if (confirmTimerRef.current) {
        clearTimeout(confirmTimerRef.current);
        confirmTimerRef.current = null;
      }
    }
    if (!open) {
      setIdleExpanded(false);
      setExpandedIds(new Set());
    }
  }, [open, browser.status]);

  const effectiveSessions = useMemo(() => browser.sessions ?? [], [browser.sessions]);
  const signal = useMemo(
    () => deriveBrowserBadgeSignal({ ...browser, sessions: effectiveSessions }),
    [browser, effectiveSessions],
  );
  const { primary, collapsedIdle } = useMemo(
    () => partitionBrowserSessions(effectiveSessions),
    [effectiveSessions],
  );

  useEffect(() => {
    if (collapsedIdle.length === 0) setIdleExpanded(false);
  }, [collapsedIdle.length]);

  const mode = modeMeta(browser.mode, t);
  const remoteObservers = browser.remoteObservers ?? 0;

  const headerSubtitleParts: string[] = [];
  if (effectiveSessions.length > 0) {
    headerSubtitleParts.push(t('browserActivityCount', { n: effectiveSessions.length }));
    if (signal.awaitingCount > 0) {
      headerSubtitleParts.push(t('browserActivityAwaitingCount', { n: signal.awaitingCount }));
    }
    if (signal.errorCount > 0) {
      headerSubtitleParts.push(t('browserActivityErrorCount', { n: signal.errorCount }));
    }
    if (signal.actingCount > 0) {
      headerSubtitleParts.push(t('browserActivityActingCount', { n: signal.actingCount }));
    }
  }

  const toggleExpand = (key: string): void => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleOpenSession = (sessionId: string): void => {
    if (!sessionId || busyRef.current) return;
    busyRef.current = true;
    setNavigating(true);
    void navigateToBrowserSession(sessionId)
      .then((nav) => {
        if (!mountedRef.current) return;
        if (!nav.opened) {
          showToast({ kind: 'warn', message: t('browserActivityOpenUnavailableToast') });
          return;
        }
        onClose();
      })
      .catch(() => {
        if (mountedRef.current) {
          showToast({ kind: 'warn', message: t('browserActivityOpenUnavailableToast') });
        }
      })
      .finally(() => {
        busyRef.current = false;
        if (mountedRef.current) setNavigating(false);
      });
  };

  const handleRevealPage = (sessionId: string, pageId?: string): void => {
    if (!sessionId || busyRef.current) return;
    if (typeof window.cyberslots?.browserRevealSessionPage !== 'function') {
      showToast({ kind: 'warn', message: t('browserActivityRevealUnavailableToast') });
      return;
    }
    busyRef.current = true;
    setRevealing(true);
    void window.cyberslots
      .browserRevealSessionPage(sessionId, pageId)
      .then(async (res) => {
        if (!mountedRef.current) return;
        if (!res?.ok) {
          showToast({
            kind: 'warn',
            message:
              res?.reason === 'stale'
                ? t('browserActivityPageStaleToast')
                : t('browserActivityRevealUnavailableToast'),
          });
          if (res?.reason === 'stale') {
            void window.cyberslots
              .browserGetState?.()
              .then((fresh) => {
                if (fresh) useChatStore.setState({ browser: fresh });
              })
              .catch(() => undefined);
          }
          return;
        }
        if (res.mode === 'dock') {
          const dockSessionId =
            res.hostSessionId ||
            effectiveSessions.find((s) => s.sessionId === sessionId)?.hostSessionId ||
            sessionId;
          const nav = await navigateToBrowserSession(dockSessionId);
          if (!mountedRef.current) return;
          if (!nav.opened) {
            showToast({ kind: 'warn', message: t('browserActivityOpenUnavailableToast') });
            return;
          }
          if (nav.mode === 'chat' && nav.activeSessionId === dockSessionId) {
            useChatStore.getState().setRightPanel(dockSessionId, { activeTab: 'web', open: true });
          } else {
            showToast({ kind: 'warn', message: t('browserActivityRevealUnavailableToast') });
            return;
          }
        }
        onClose();
      })
      .catch(() => {
        if (mountedRef.current) {
          showToast({ kind: 'warn', message: t('browserActivityRevealUnavailableToast') });
        }
      })
      .finally(() => {
        busyRef.current = false;
        if (mountedRef.current) setRevealing(false);
      });
  };

  const armStopConfirm = (): void => {
    setConfirmStop(true);
    if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
    confirmTimerRef.current = setTimeout(() => {
      if (mountedRef.current) setConfirmStop(false);
    }, 4000);
  };

  const renderRow = (item: BrowserSessionActivity): JSX.Element => {
    const rowKey = item.sessionId || `anon-${item.order}`;
    const navSessionId = item.hostSessionId || item.sessionId;
    const sessionMeta = navSessionId ? sessionsMeta.find((s) => s.id === navSessionId) : undefined;
    const hasSessionMeta = Boolean(sessionMeta);
    const name =
      resolveSessionDisplayName(sessionsMeta, item.sessionId, {
        hostSessionId: item.hostSessionId,
        hostLabel: item.hostLabel,
      }) ?? t('browserControl');
    const isCurrent =
      Boolean(navSessionId) &&
      navSessionId === activeSessionId &&
      !dashboardOpen &&
      !activeRaceId;
    return (
      <BrowserActivitySessionRow
        key={rowKey}
        item={item}
        sessionName={name}
        isCurrentSession={isCurrent}
        canOpenSession={hasSessionMeta}
        canRevealSession={hasSessionMeta && !isBrowserSubsession(sessionMeta)}
        expanded={expandedIds.has(rowKey)}
        busy={busy}
        onToggleExpand={() => toggleExpand(rowKey)}
        onOpenSession={() => handleOpenSession(navSessionId)}
        onRevealPage={handleRevealPage}
      />
    );
  };

  return (
    <div
      data-testid="control-badge-panel-browser"
      className="no-drag flex max-h-[min(540px,70vh)] w-96 max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-2xl border border-line bg-bg-panel text-left shadow-xl"
    >
      {/* 头部：固定不随列表滚动 */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line/40 px-3.5 py-2.5">
        <div className="flex min-w-0 items-baseline gap-2">
          <AppWindow size={14} className="shrink-0 self-center text-accent" />
          <span className="shrink-0 text-[12.5px] font-semibold text-ink">
            {t('browserActivityTitle')}
          </span>
          {headerSubtitleParts.length > 0 && (
            <span className="min-w-0 truncate text-[11px] text-ink-faint">
              {headerSubtitleParts.join(' · ')}
            </span>
          )}
        </div>
        <Tip content={t('close')}>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('close')}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
          >
            <X size={13} />
          </button>
        </Tip>
      </div>

      {/* 服务异常横幅 */}
      {browser.status === 'error' && browser.error && (
        <div className="mx-2.5 mt-2 shrink-0 rounded-xl bg-err/10 px-2.5 py-1.5 text-[11px] leading-4 text-err">
          {browser.error}
        </div>
      )}

      {/* 中部：按会话滚动列表 */}
      <div className="scroll-quiet min-h-0 flex-1 space-y-1.5 overflow-y-auto overscroll-contain px-2.5 py-2">
        {effectiveSessions.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-1.5 rounded-xl border border-line/40 bg-bg/45 px-3 py-5 text-center">
            {browser.status === 'starting' || browser.acting ? (
              <BrandHero size={48} />
            ) : (
              <AppWindow size={16} className="text-ink-faint/70" />
            )}
            <div className="text-[11.5px] text-ink-faint">
              {browser.status === 'starting'
                ? t('browserStatusStarting')
                : browser.acting
                  ? t('controlActing')
                  : t('browserActivityEmpty')}
            </div>
          </div>
        ) : (
          <>
            {primary.map(renderRow)}
            {collapsedIdle.length > 0 && (
              <div className="space-y-1.5">
                <button
                  type="button"
                  data-testid="browser-activity-idle-toggle"
                  aria-expanded={idleExpanded}
                  aria-controls={idleExpanded ? 'browser-activity-idle-list' : undefined}
                  onClick={() => setIdleExpanded((v) => !v)}
                  className="flex w-full items-center justify-between rounded-xl border border-line/35 bg-bg/40 px-3 py-1.5 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                >
                  <span>
                    {idleExpanded
                      ? t('browserActivityHideIdle', { n: collapsedIdle.length })
                      : t('browserActivityShowIdle', { n: collapsedIdle.length })}
                  </span>
                  <ChevronRight
                    size={12}
                    className={`shrink-0 transition-transform duration-150 ${idleExpanded ? 'rotate-90' : ''}`}
                  />
                </button>
                {idleExpanded && (
                  <div id="browser-activity-idle-list" className="space-y-1.5">
                    {collapsedIdle.map(renderRow)}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>

      {/* 底部：宿主流派信息 + 手机观测 + 设置 + 启停控制（二段确认） */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-line/40 bg-bg-panel px-3.5 py-2">
        <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-ink-soft">
          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${CONTROL_STATUS_DOT_CLS[browser.status]}`} />
          <span className="truncate font-medium text-ink">{mode.label}</span>
          <span className="shrink-0 text-ink-faint">· {t(BROWSER_STATUS_LABEL_KEY[browser.status])}</span>
          <Tip content={mode.hint} side="top" variant="card" maxWidth={260}>
            <button
              type="button"
              aria-label={mode.hint}
              className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink"
            >
              <HelpCircle size={11} />
            </button>
          </Tip>
          {remoteObservers > 0 && (
            <Tip content={t('panelRemoteObserversHint')} side="top">
              <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-accent/15 px-1.5 py-0.5 text-[10px] font-medium text-accent">
                <Smartphone size={10} className="shrink-0" />
                <span className="font-mono tabular-nums">{remoteObservers}</span>
              </span>
            </Tip>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            data-testid="control-settings-browser"
            onClick={onOpenSettings}
            className="inline-flex items-baseline gap-1 rounded-lg px-2 py-1 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
          >
            <Settings2 size={12} className="shrink-0 self-center" />
            <span>{t('settings')}</span>
          </button>

          {browser.status === 'starting' ? (
            <span className="inline-flex items-baseline gap-1 rounded-lg border border-line px-2 py-1 text-[11px] text-ink-faint">
              <BrandSpinner size={11} className="shrink-0 self-center" />
              <span>{t('browserStatusStarting')}</span>
            </span>
          ) : browser.status === 'running' ? (
            confirmStop ? (
              <div className="flex items-center gap-1">
                <Tip content={t('browserStopConfirmHint')} side="top">
                  <button
                    type="button"
                    data-testid="control-stop-confirm-browser"
                    onClick={() => {
                      setConfirmStop(false);
                      onStop();
                      onClose();
                    }}
                    className="inline-flex items-baseline gap-1 rounded-lg bg-err px-2 py-1 text-[11px] font-medium text-white transition hover:opacity-90 active:scale-[0.98]"
                  >
                    <span>{t('browserStopConfirm')}</span>
                  </button>
                </Tip>
                <Tip content={t('cancel')} side="top">
                  <button
                    type="button"
                    aria-label={t('cancel')}
                    onClick={() => setConfirmStop(false)}
                    className="flex h-6 w-6 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                  >
                    <X size={11} />
                  </button>
                </Tip>
              </div>
            ) : (
              <button
                type="button"
                data-testid="control-stop-browser"
                onClick={armStopConfirm}
                className="inline-flex items-baseline gap-1 rounded-lg bg-err/10 px-2 py-1 text-[11px] font-medium text-err transition hover:bg-err/15 active:scale-[0.98]"
              >
                <Square size={9} fill="currentColor" className="shrink-0 self-center" />
                <span>{t('controlStop')}</span>
              </button>
            )
          ) : (
            <button
              type="button"
              data-testid="control-start-browser"
              onClick={() => {
                onStart();
                onClose();
              }}
              className="inline-flex items-center gap-1 rounded-lg bg-bg px-2.5 py-1 text-[11px] font-medium text-ink ring-1 ring-line transition hover:bg-bg-hover active:scale-[0.98]"
            >
              <span>{browser.status === 'error' ? t('retry') : t('browserStart')}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
