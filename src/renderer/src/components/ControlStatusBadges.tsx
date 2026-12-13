/**
 * ControlStatusBadges — 标题栏右侧的浏览器控制 / 电脑控制全局状态胶囊（按需浮现）。
 *
 * 作用域与交互心智：
 * - BrowserService / ComputerService 为应用级全局单例，放在标题栏对齐 DeviceOverloadBadge，
 *   切会话、看总控台或赛马时也能感知全球独占与远程观测状态；平时 off 且无占用/观测时零占位。
 * - 双胶囊各自独立呈现：浏览器控制用 AppWindow（与内置浏览器 Globe、XAgent Bot 区分），
 *   电脑控制用 Monitor。点击弹出轻量 PopoverSurface 控制卡（portal 到 body + no-drag + airspace）。
 */

import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  AppWindow,
  ArrowUpRight,
  CircleHelp,
  Lock,
  Monitor,
  Settings2,
  Smartphone,
  Square,
  X,
} from 'lucide-react';

import type { BrowserPanelState, ComputerPanelState } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { showToast } from '../store/toastStore';
import { useEscClose } from '../hooks/useEscClose';
import { useMenuAnimation } from '../hooks/useMenuAnimation';
import { useT, type MsgKey } from '../i18n';
import { BrandSpinner } from './brand';
import PopoverSurface from './PopoverSurface';
import { Tip } from './Tip';
import { BrowserActivityPanel } from './control/BrowserActivityPanel';
import {
  BROWSER_STATUS_LABEL_KEY,
  COMPUTER_STATUS_LABEL_KEY,
  CONTROL_STATUS_DOT_CLS,
  deriveBrowserBadgeSignal,
  resolveSessionDisplayName,
} from './control/browserActivityModel';
import { navigateToBrowserSession } from './control/browserActivityNavigate';

type ControlKind = 'browser' | 'computer';
type ControlStatus = BrowserPanelState['status'] | ComputerPanelState['status'];

function isOwnerLeaseActive(ownerSessionId: string | undefined, ownerExpiresAt: number | undefined, now = Date.now()): boolean {
  return Boolean(ownerSessionId) && (ownerExpiresAt === undefined || ownerExpiresAt > now);
}

function formatActionError(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

function runEnsureAction(
  ensureFn: () => Promise<{ status: ControlStatus; error?: string } | undefined>,
  label: string,
  t: (key: MsgKey, params?: Record<string, string | number>) => string,
): void {
  void ensureFn()
    .then((res) => {
      if (res?.status === 'error') {
        showToast({ message: res.error || t('controlStartFailedToast', { name: label }), kind: 'error' });
      }
    })
    .catch((err) => {
      showToast({ message: formatActionError(err, t('controlStartFailedToast', { name: label })), kind: 'error' });
    });
}

function runStopAction(
  stopFn: () => Promise<void>,
  label: string,
  t: (key: MsgKey, params?: Record<string, string | number>) => string,
): void {
  void stopFn().catch((err) => {
    showToast({ message: formatActionError(err, t('controlStopFailedToast', { name: label })), kind: 'error' });
  });
}

/** 浏览器控制胶囊可见性：非 off、存在活跃会话或手机实时观测时才显示，平时零占位。 */
export function shouldShowBrowserControlBadge(
  state: Pick<BrowserPanelState, 'status' | 'remoteObservers' | 'sessions'>,
): boolean {
  return (
    state.status !== 'off' ||
    (state.remoteObservers ?? 0) > 0 ||
    (state.sessions?.length ?? 0) > 0
  );
}

/** 电脑控制胶囊可见性：非 off、存在未过期的会话独占或手机实时观测时才显示。 */
export function shouldShowComputerControlBadge(
  state: Pick<ComputerPanelState, 'status' | 'ownerSessionId' | 'ownerExpiresAt' | 'remoteObservers'>,
): boolean {
  return (
    state.status !== 'off' ||
    isOwnerLeaseActive(state.ownerSessionId, state.ownerExpiresAt) ||
    (state.remoteObservers ?? 0) > 0
  );
}

interface ControlDescriptor {
  kind: ControlKind;
  visible: boolean;
  title: string;
  tip: string;
  ariaLabel?: string;
  icon: typeof AppWindow;
  status: ControlStatus;
  statusLabel: string;
  acting: boolean;
  awaiting?: boolean;
  hasError?: boolean;
  locked: boolean;
  error?: string;
  remoteObservers: number;
  modeLabel?: string;
  modeHint?: string;
  sessionId?: string;
  sessionNote?: string;
  sessionClickable: boolean;
  startLabel: string;
  onStart: () => void;
  onStop: () => void;
  renderCustomPanel?: (ctx: { open: boolean; onClose: () => void }) => ReactNode;
}

function openBrowserToolSettings(onClose: () => void): void {
  useChatStore.getState().openSettings({ category: 'tool-browser' });
  onClose();
}

function SingleControlBadge({ desc }: { desc: ControlDescriptor }): JSX.Element | null {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [jumping, setJumping] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const mountedRef = useRef(true);
  const jumpingRef = useRef(false);
  const { menuOpen, leaving } = useMenuAnimation(open);

  useEscClose(open, () => setOpen(false));

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!desc.visible) setOpen(false);
  }, [desc.visible]);

  // 停机/隐藏若直接 return null 会硬切 160ms pop-out 离场动画；等到 menuOpen 收尾再卸载。
  if (!desc.visible && !menuOpen) return null;

  const Icon = desc.icon;
  const busy = desc.status === 'starting' || desc.acting;

  const jumpToSession = (targetId: string): void => {
    if (jumpingRef.current) return;
    jumpingRef.current = true;
    setJumping(true);
    void navigateToBrowserSession(targetId)
      .then((nav) => {
        if (!mountedRef.current) return;
        if (!nav.opened) {
          showToast({ kind: 'warn', message: t('browserActivityOpenUnavailableToast') });
          return;
        }
        setOpen(false);
      })
      .catch(() => {
        if (mountedRef.current) {
          showToast({ kind: 'warn', message: t('browserActivityOpenUnavailableToast') });
        }
      })
      .finally(() => {
        jumpingRef.current = false;
        if (mountedRef.current) setJumping(false);
      });
  };

  return (
    <div className="relative">
      <Tip content={desc.tip} disabled={open || !desc.visible}>
        <button
          ref={btnRef}
          type="button"
          data-testid={`control-badge-${desc.kind}`}
          aria-label={desc.ariaLabel ?? desc.tip}
          aria-expanded={open}
          tabIndex={desc.visible ? undefined : -1}
          onClick={() => setOpen((v) => !v)}
          className={`no-drag flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2 text-[11px] font-medium transition-colors hover:bg-bg-hover active:scale-95 ${
            !desc.visible ? 'invisible pointer-events-none ' : ''
          }${
            open
              ? 'bg-bg-hover text-ink'
              : desc.hasError
                ? 'text-err'
                : desc.awaiting
                  ? 'text-warn'
                  : desc.acting
                    ? 'text-accent'
                    : 'text-ink-soft hover:text-ink'
          }`}
        >
          <Icon size={13} className="shrink-0" />
          {desc.status === 'error' || desc.hasError ? (
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-err" />
          ) : desc.awaiting ? (
            <CircleHelp size={11} className="shrink-0 animate-pulse text-warn" />
          ) : busy ? (
            <BrandSpinner size={11} className="shrink-0" />
          ) : (
            !desc.locked && <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${CONTROL_STATUS_DOT_CLS[desc.status]}`} />
          )}
          {desc.locked && <Lock size={11} className="shrink-0 text-warn" />}
          {desc.remoteObservers > 0 && (
            <span className="flex items-center gap-0.5 font-mono text-[10px] tabular-nums text-accent">
              <Smartphone size={10} className="shrink-0" />
              {desc.remoteObservers}
            </span>
          )}
        </button>
      </Tip>

      <PopoverSurface
        open={menuOpen}
        anchorRef={btnRef}
        align="bottom-end"
        gap={6}
        fitViewport
        z="z-50"
        backdropZ="z-40"
        leaving={leaving}
        onDismiss={() => setOpen(false)}
        source={`header.control.${desc.kind}`}
      >
        {desc.renderCustomPanel ? (
          desc.renderCustomPanel({ open, onClose: () => setOpen(false) })
        ) : (
          <div
            data-testid={`control-badge-panel-${desc.kind}`}
            className="no-drag flex w-72 flex-col gap-2.5 overflow-hidden rounded-2xl border border-line bg-bg-panel p-3.5 text-left shadow-xl"
          >
            {/* 头部：图标 + 标题 + 状态标签 + 关闭 */}
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-baseline gap-1.5">
                <Icon size={14} className="shrink-0 self-center text-accent" />
                <span className="truncate text-[12px] font-semibold text-ink">{desc.title}</span>
                <span className="inline-flex shrink-0 items-baseline gap-1 self-center rounded-md bg-bg px-1.5 py-0.5 text-[10px] font-medium text-ink-soft">
                  <span className={`h-1.5 w-1.5 self-center rounded-full ${CONTROL_STATUS_DOT_CLS[desc.status]}`} />
                  <span>{desc.statusLabel}</span>
                </span>
              </div>
              <Tip content={t('close')}>
                <button
                  type="button"
                  onClick={() => setOpen(false)}
                  aria-label={t('close')}
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
                >
                  <X size={13} />
                </button>
              </Tip>
            </div>

            {/* 详细信息卡 */}
            <div className="space-y-2 rounded-xl border border-line/40 bg-bg/60 p-2.5 text-[11.5px]">
              {(desc.modeLabel || desc.acting) && (
                <div className="flex items-baseline justify-between gap-2">
                  <span className="font-medium text-ink">{desc.modeLabel}</span>
                  {desc.acting && (
                    <span className="flex items-baseline gap-1 self-center text-[10.5px] font-medium text-accent">
                      <BrandSpinner size={11} className="shrink-0 self-center" />
                      <span>{t('controlActing')}</span>
                    </span>
                  )}
                </div>
              )}

              {desc.modeHint && <div className="text-[11px] leading-4 text-ink-faint">{desc.modeHint}</div>}

              {desc.status === 'error' && desc.error && (
                <div className="rounded-lg bg-err/10 px-2 py-1.5 text-[11px] leading-4 text-err">{desc.error}</div>
              )}

              {desc.locked && (
                <div className="flex items-baseline gap-1.5 rounded-lg bg-warn/10 px-2 py-1.5 text-[11px] leading-4 text-warn">
                  <Lock size={11} className="shrink-0 self-center" />
                  <span>{t('computerLockedHint')}</span>
                </div>
              )}

              {desc.sessionNote && (
                <div className="flex items-baseline justify-between gap-2 text-[11px]">
                  <span className="min-w-0 truncate text-ink-soft">{desc.sessionNote}</span>
                  {desc.sessionClickable && desc.sessionId && (
                    <button
                      type="button"
                      disabled={jumping}
                      onClick={() => jumpToSession(desc.sessionId!)}
                      className="inline-flex shrink-0 items-baseline gap-0.5 self-center rounded-md px-1.5 py-0.5 text-[10.5px] font-medium text-accent transition hover:bg-accent-soft disabled:opacity-50"
                    >
                      <span>{t('controlJumpSession')}</span>
                      <ArrowUpRight size={11} className="shrink-0 self-center" />
                    </button>
                  )}
                </div>
              )}

              {desc.remoteObservers > 0 && (
                <Tip content={t('panelRemoteObserversHint')}>
                  <div className="flex w-fit items-baseline gap-1.5 rounded-md bg-accent/15 px-2 py-0.5 text-[10.5px] font-medium text-accent">
                    <Smartphone size={11} className="shrink-0 self-center" />
                    <span>{t('panelRemoteObservers', { n: desc.remoteObservers })}</span>
                  </div>
                </Tip>
              )}
            </div>

            {/* 操作区：停止 / 启动 + 去设置 */}
            <div className="flex items-center justify-between gap-2">
              {desc.status === 'starting' ? (
                <span className="inline-flex items-baseline gap-1.5 rounded-lg border border-line px-2.5 py-1 text-[11px] text-ink-faint">
                  <BrandSpinner size={12} className="shrink-0 self-center" />
                  <span>{desc.statusLabel}</span>
                </span>
              ) : desc.status === 'running' ? (
                <button
                  type="button"
                  data-testid={`control-stop-${desc.kind}`}
                  onClick={() => {
                    desc.onStop();
                    setOpen(false);
                  }}
                  className="inline-flex items-baseline gap-1.5 rounded-lg bg-err/10 px-2.5 py-1 text-[11px] font-medium text-err transition hover:bg-err/15 active:scale-[0.98]"
                >
                  <Square size={10} fill="currentColor" className="shrink-0 self-center" />
                  <span>{t('controlStop')}</span>
                </button>
              ) : (
                <button
                  type="button"
                  data-testid={`control-start-${desc.kind}`}
                  onClick={() => {
                    desc.onStart();
                    setOpen(false);
                  }}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-bg-panel px-2.5 py-1 text-[11px] font-medium text-ink ring-1 ring-line transition hover:bg-bg-hover active:scale-[0.98]"
                >
                  <span>{desc.startLabel}</span>
                </button>
              )}
              <button
                type="button"
                data-testid={`control-settings-${desc.kind}`}
                onClick={() => openBrowserToolSettings(() => setOpen(false))}
                className="inline-flex items-baseline gap-1 rounded-lg px-2 py-1 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
              >
                <Settings2 size={12} className="shrink-0 self-center" />
                <span>{t('settings')}</span>
              </button>
            </div>
          </div>
        )}
      </PopoverSurface>
    </div>
  );
}

export function ControlStatusBadges(): JSX.Element {
  const t = useT();
  const browser = useChatStore((s) => s.browser);
  const computer = useChatStore((s) => s.computer);
  const sessions = useChatStore((s) => s.sessions);
  const activeSessionId = useChatStore((s) => s.activeSessionId);
  const computerUseMode = useChatStore((s) => s.settings?.computerUseMode ?? 'foreground');

  const showBrowser = shouldShowBrowserControlBadge(browser);
  const showComputer = shouldShowComputerControlBadge(computer);
  const browserSignal = deriveBrowserBadgeSignal(browser);

  const now = Date.now();
  const ownerNavSessionId = computer.ownerHostSessionId || computer.ownerSessionId;
  const ownerName = resolveSessionDisplayName(sessions, computer.ownerSessionId, {
    hostSessionId: computer.ownerHostSessionId,
    hostLabel: computer.ownerHostLabel,
  });
  const ownerMinsLeft =
    typeof computer.ownerExpiresAt === 'number' ? Math.ceil((computer.ownerExpiresAt - now) / 60_000) : undefined;
  const showOwnerNote = Boolean(ownerName) && isOwnerLeaseActive(computer.ownerSessionId, computer.ownerExpiresAt, now);
  const computerSessionNote = showOwnerNote
    ? `${t('computerOwnerHint', { name: ownerName! })}${
        ownerMinsLeft !== undefined ? ` · ${t('computerOwnerReleaseIn', { n: ownerMinsLeft })}` : ''
      }`
    : undefined;

  const browserTitle = t('browserControl');
  const computerTitle = t('computerControl');

  const browserStatusText = t(BROWSER_STATUS_LABEL_KEY[browser.status]);
  const computerStatusText = t(COMPUTER_STATUS_LABEL_KEY[computer.status]);

  const browserDetailParts: string[] = [];
  if (browserSignal.awaitingCount > 0) {
    browserDetailParts.push(t('browserActivityAwaitingCount', { n: browserSignal.awaitingCount }));
  }
  if (browserSignal.errorCount > 0) {
    browserDetailParts.push(t('browserActivityErrorCount', { n: browserSignal.errorCount }));
  }
  if (browserSignal.actingCount > 0) {
    browserDetailParts.push(t('browserActivityActingCount', { n: browserSignal.actingCount }));
  }
  const browserTipBase =
    browserSignal.sessionCount > 0
      ? browserDetailParts.length > 0
        ? t('browserTipMultiSummary', {
            title: browserTitle,
            sessions: t('browserActivityCount', { n: browserSignal.sessionCount }),
            detail: browserDetailParts.join(' · '),
          })
        : `${browserTitle} · ${t('browserActivityCount', { n: browserSignal.sessionCount })}`
      : `${browserTitle} · ${browserStatusText}`;
  const browserTipWithStatus =
    browserSignal.sessionCount > 0 && browser.status !== 'running'
      ? `${browserTipBase} · ${browserStatusText}`
      : browserTipBase;
  const browserObservers = browser.remoteObservers ?? 0;
  const computerObservers = computer.remoteObservers ?? 0;
  const browserTip =
    browserObservers > 0
      ? `${browserTipWithStatus} · ${t('panelRemoteObservers', { n: browserObservers })}`
      : browserTipWithStatus;
  const browserAriaLabel = browserTip;
  const computerTipBase = `${computerTitle} · ${computerStatusText}`;
  const computerTip =
    computerObservers > 0
      ? `${computerTipBase} · ${t('panelRemoteObservers', { n: computerObservers })}`
      : computerTipBase;
  const computerAriaLabel = computerTip;

  const browserDesc: ControlDescriptor = {
    kind: 'browser',
    visible: showBrowser,
    title: browserTitle,
    tip: browserTip,
    ariaLabel: browserAriaLabel,
    icon: AppWindow,
    status: browser.status,
    statusLabel: browserStatusText,
    acting: browserSignal.tone === 'busy',
    awaiting: browserSignal.tone === 'awaiting',
    hasError: browserSignal.tone === 'error',
    locked: false,
    error: browser.error,
    remoteObservers: browserObservers,
    sessionClickable: false,
    startLabel: t('browserStart'),
    onStart: () => runEnsureAction(() => window.cyberslots.browserEnsure(), browserTitle, t),
    onStop: () => runStopAction(() => window.cyberslots.browserStop(), browserTitle, t),
    renderCustomPanel: ({ open, onClose }) => (
      <BrowserActivityPanel
        browser={browser}
        open={open}
        onClose={onClose}
        onStart={() => runEnsureAction(() => window.cyberslots.browserEnsure(), browserTitle, t)}
        onStop={() => runStopAction(() => window.cyberslots.browserStop(), browserTitle, t)}
        onOpenSettings={() => openBrowserToolSettings(onClose)}
      />
    ),
  };

  const computerDesc: ControlDescriptor = {
    kind: 'computer',
    visible: showComputer,
    title: computerTitle,
    tip: computerTip,
    ariaLabel: computerAriaLabel,
    icon: Monitor,
    status: computer.status,
    statusLabel: computerStatusText,
    acting: Boolean(computer.acting),
    locked: computer.locked,
    error: computer.error,
    remoteObservers: computerObservers,
    modeLabel: computerUseMode === 'background' ? t('controlModeBackground') : t('controlModeForeground'),
    sessionId: showOwnerNote ? ownerNavSessionId : undefined,
    sessionNote: computerSessionNote,
    sessionClickable: Boolean(showOwnerNote && ownerNavSessionId && ownerNavSessionId !== activeSessionId),
    startLabel: t('computerStart'),
    onStart: () => runEnsureAction(() => window.cyberslots.computerEnsure(), computerTitle, t),
    onStop: () => runStopAction(() => window.cyberslots.computerStop(), computerTitle, t),
  };

  return (
    <>
      <SingleControlBadge desc={browserDesc} />
      <SingleControlBadge desc={computerDesc} />
    </>
  );
}
