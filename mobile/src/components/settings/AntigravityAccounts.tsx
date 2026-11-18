import { Fragment, useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, Check, Copy, LogOut, MoreHorizontal, Plus, RefreshCw, Trash2 } from 'lucide-react';

import {
  antigravityAccountQuotaSummary,
  antigravityAccountRowActions,
  antigravityDisplayQuota,
  antigravityLoginInProgress,
  antigravityMultiAccountSupported,
  antigravityVisibleAccounts,
  type AntigravityAccountPoolSnapshot,
  type AntigravityAccountSlotId,
  type AntigravityAccountView,
  type AntigravityQuotaChannel,
  type AntigravityQuotaTone,
} from '@shared/antigravity';
import {
  readAntigravityPoolCache,
  subscribeAntigravityPoolCache,
  writeAntigravityPoolCache,
} from '@shared/antigravityPoolCache';
import { timeAgo } from '@shared/format';

import { useBackIntercept } from '../../hooks/useBackIntercept';
import { useEnterLeave } from '../../hooks/useEnterLeave';
import { useHaptic, haptics } from '../../hooks/useHaptic';
import { useI18nStore, useT } from '../../i18n';
import { copyText } from '../../services/clipboard';
import { client } from '../../store/remoteStore';
import { BrandSpinner } from '../BrandSpinner';
import { SettingGroup } from '../SettingRow';

type AuthDrafts = Partial<Record<AntigravityAccountSlotId, string>>;

const CHANNEL_DOT_CLASS: Record<AntigravityQuotaChannel, string> = {
  thirdParty: 'bg-amber-500',
  gemini: 'bg-blue-500',
  argon: 'bg-violet-500',
};

const TONE_TEXT_CLASS: Record<AntigravityQuotaTone, string> = {
  ok: 'text-ok',
  warn: 'text-warn',
  err: 'text-err',
};

function statusDotClass(account: AntigravityAccountView): string {
  if (antigravityLoginInProgress(account)) return 'bg-warn';
  if (account.status === 'ready') return 'bg-ok';
  if (account.status === 'restricted' || account.status === 'error') return 'bg-err';
  return 'bg-warn';
}

function MobileAccountOverflowMenu({
  disabled,
  triggerLabel,
  logoutLabel,
  removeLabel,
  onLogout,
  onRemove,
}: {
  disabled: boolean;
  triggerLabel: string;
  logoutLabel: string;
  removeLabel?: string;
  onLogout: () => void;
  onRemove?: () => void;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const [anchorRect, setAnchorRect] = useState<DOMRect | null>(null);
  const { mounted, leaving } = useEnterLeave(open, 160);
  const close = useCallback((): void => setOpen(false), []);

  useBackIntercept(open, close, { modal: 'antigravity-account-menu' });

  useEffect(() => {
    if (!open) return;
    const dismiss = (): void => setOpen(false);
    window.addEventListener('scroll', dismiss, { capture: true, passive: true });
    window.addEventListener('resize', dismiss);
    return () => {
      window.removeEventListener('scroll', dismiss, { capture: true });
      window.removeEventListener('resize', dismiss);
    };
  }, [open]);

  const popupStyle = (): CSSProperties => {
    if (!anchorRect) return { top: 12, right: 12 };
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const right = Math.max(12, vw - anchorRect.right);
    const preferAbove = vh - anchorRect.bottom < 84 && anchorRect.top > vh - anchorRect.bottom;
    return preferAbove
      ? { bottom: vh - anchorRect.top + 6, right }
      : { top: anchorRect.bottom + 6, right };
  };

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        aria-label={triggerLabel}
        aria-expanded={open}
        disabled={disabled}
        onClick={() => {
          haptics.impact('light');
          setAnchorRect(btnRef.current?.getBoundingClientRect() ?? null);
          setOpen((prev) => !prev);
        }}
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-ink-faint transition active:scale-[0.95] active:bg-bg-hover active:text-ink disabled:opacity-40"
      >
        <MoreHorizontal size={15} />
      </button>
      {mounted &&
        createPortal(
          <div
            className={`fixed inset-0 z-50 select-none ${leaving ? 'overlay-out pointer-events-none' : 'overlay-in'}`}
            onClick={(e) => {
              e.stopPropagation();
              close();
            }}
          >
            <div
              style={{
                ...popupStyle(),
                background: 'var(--bg)',
                transformOrigin: 'top right',
                pointerEvents: leaving ? 'none' : undefined,
              }}
              onClick={(e) => e.stopPropagation()}
              className={`fixed z-50 min-w-[136px] rounded-[20px] border border-line/60 p-2 popup-ambient-shadow ${
                leaving ? 'pop-out' : 'pop-in'
              }`}
            >
              <button
                type="button"
                onClick={() => {
                  haptics.impact('light');
                  close();
                  onLogout();
                }}
                className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left text-[12px] font-medium text-err transition active:scale-[0.98] active:bg-err/10"
              >
                <LogOut size={13} className="shrink-0" />
                <span>{logoutLabel}</span>
              </button>
              {onRemove && removeLabel && (
                <button
                  type="button"
                  onClick={() => {
                    haptics.impact('light');
                    close();
                    onRemove();
                  }}
                  className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left text-[12px] font-medium text-err transition active:scale-[0.98] active:bg-err/10"
                >
                  <Trash2 size={13} className="shrink-0" />
                  <span>{removeLabel}</span>
                </button>
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

export function AntigravityAccounts({
  onPoolChange,
}: {
  onPoolChange?: (pool: AntigravityAccountPoolSnapshot | undefined) => void;
} = {}): JSX.Element {
  const t = useT();
  const lang = useI18nStore((s) => s.locale);
  const haptic = useHaptic();
  const [pool, setPool] = useState<AntigravityAccountPoolSnapshot | undefined>(() =>
    readAntigravityPoolCache(client.call),
  );
  const [busy, setBusy] = useState<string>();
  const [refreshingSlot, setRefreshingSlot] = useState<AntigravityAccountSlotId>();
  const [error, setError] = useState<string>();
  const [loginSlot, setLoginSlot] = useState<AntigravityAccountSlotId>();
  const [logoutSlot, setLogoutSlot] = useState<AntigravityAccountSlotId>();
  const [removeSlot, setRemoveSlot] = useState<AntigravityAccountSlotId>();
  const [authDrafts, setAuthDrafts] = useState<AuthDrafts>({});
  const [copiedUrl, setCopiedUrl] = useState(false);
  const onPoolChangeRef = useRef(onPoolChange);
  onPoolChangeRef.current = onPoolChange;

  useEffect(() => {
    const cached = readAntigravityPoolCache(client.call);
    if (cached) setPool(cached);
    return subscribeAntigravityPoolCache(client.call, setPool);
  }, []);

  useEffect(() => {
    onPoolChangeRef.current?.(pool);
  }, [pool]);

  useEffect(() => () => {
    onPoolChangeRef.current?.(undefined);
  }, []);

  const call = useCallback(async (key: string, request: () => Promise<AntigravityAccountPoolSnapshot>): Promise<void> => {
    setBusy(key);
    setError(undefined);
    try {
      const next = await request();
      writeAntigravityPoolCache(client.call, next);
      setPool(next);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(undefined);
    }
  }, []);

  const refreshSingleSlot = useCallback(async (slot: AntigravityAccountSlotId): Promise<void> => {
    haptic.impact('light');
    setRefreshingSlot(slot);
    setError(undefined);
    try {
      const next = await client.call<AntigravityAccountPoolSnapshot>('antigravity.accountRefresh', { slot }, 60_000);
      writeAntigravityPoolCache(client.call, next);
      setPool(next);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setRefreshingSlot((cur) => (cur === slot ? undefined : cur));
    }
  }, [haptic]);

  useEffect(() => {
    void call('refresh', () => client.call('antigravity.accounts', { refresh: false }, 60_000));
  }, [call]);

  useEffect(() => {
    if (!pool?.refreshing) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async (): Promise<void> => {
      const next = await client.call<AntigravityAccountPoolSnapshot>('antigravity.accounts', { refresh: false }, 60_000).catch(() => undefined);
      if (cancelled) return;
      if (next) {
        writeAntigravityPoolCache(client.call, next);
        setPool(next);
      }
      if (next?.refreshing) timer = setTimeout(() => void poll(), 1500);
    };
    timer = setTimeout(() => void poll(), 1500);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [pool?.refreshing]);

  useEffect(() => {
    const active = pool?.accounts.some((account) => account.login && account.login.status !== 'ready' && account.login.status !== 'error');
    if (!active) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async (): Promise<void> => {
      const next = await client.call<AntigravityAccountPoolSnapshot>('antigravity.accounts', { refresh: false }, 60_000).catch(() => undefined);
      if (cancelled) return;
      if (next) {
        writeAntigravityPoolCache(client.call, next);
        setPool(next);
      }
      if (next?.accounts.some((account) => account.login && account.login.status !== 'ready' && account.login.status !== 'error')) timer = setTimeout(() => void poll(), 1500);
    };
    timer = setTimeout(() => void poll(), 1500);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [pool]);

  useEffect(() => {
    if (loginSlot === undefined || !pool) return;
    const login = pool.accounts.find((account) => account.slot === loginSlot)?.login;
    // 成功后主进程删除 login 视图，不能只认 ready，否则表单会一直挂着。
    if (!login || login.status === 'ready' || login.status === 'error') setLoginSlot(undefined);
  }, [loginSlot, pool]);

  const setDraft = (slot: AntigravityAccountSlotId, value: string): void => {
    setAuthDrafts((drafts) => ({ ...drafts, [slot]: value }));
  };

  const startLogin = (slot: AntigravityAccountSlotId): void => {
    haptic.impact('light');
    setLoginSlot(slot);
    setLogoutSlot(undefined);
    setRemoveSlot(undefined);
    setDraft(slot, '');
    void call(`login-${slot}`, () => client.call('antigravity.accountLogin', { slot }, 60_000));
  };

  const multiAccount = antigravityMultiAccountSupported(pool);
  const visibleAccounts = antigravityVisibleAccounts(pool);

  const statusLabel = (account: AntigravityAccountView): string => {
    if (antigravityLoginInProgress(account)) {
      return t(account.login?.status === 'finishing' ? 'antigravityAccountLoggingInFinishing' : 'antigravityAccountLoggingIn');
    }
    switch (account.status) {
      case 'ready': return t('antigravityAccountReady');
      case 'auth-required': return t('antigravityAccountAuthRequired');
      case 'restricted': return t(multiAccount ? 'antigravityAccountRestricted' : 'antigravityAccountRestrictedSingle');
      case 'unverified': return t('antigravityAccountUnverified');
      case 'error': return account.error ?? t('antigravityAccountError');
      default: return account.email && account.login?.status !== 'error'
        ? t('antigravityAccountVerifying')
        : pool?.refreshing && (!pool.refreshingSlots || pool.refreshingSlots.includes(account.slot))
          ? t('loading')
          : t('antigravityAccountUnknown');
    }
  };

  return (
    <div className="mt-5">
      <div className="mb-2.5 flex items-center justify-between gap-3 px-1">
        <div>
          <div className="text-[13px] font-semibold text-ink">{t(multiAccount ? 'antigravityAccountsTitle' : 'antigravitySingleAccountTitle')}</div>
          <div className="mt-0.5 text-[11.5px] leading-normal text-ink-faint">{t(multiAccount ? 'antigravityAccountsHint' : 'antigravitySingleAccountHint')}</div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {multiAccount && (
            <button
              type="button"
              disabled={busy !== undefined}
              onClick={() => {
                haptic.impact('light');
                void call('add-slot', () => client.call('antigravity.accountAdd', {}, 60_000));
              }}
              className="flex h-8 items-center gap-1 whitespace-nowrap rounded-xl border border-line/50 bg-bg-panel/75 px-2.5 text-[11px] font-medium text-ink-soft transition active:scale-[0.95] active:bg-bg-hover active:text-ink disabled:opacity-40"
            >
              <Plus size={13} />
              <span>{t('antigravityAddSlot')}</span>
            </button>
          )}
          <button
            type="button"
            aria-label={t('antigravityRefreshQuotas')}
            disabled={busy !== undefined}
            onClick={() => {
              haptic.impact('light');
              void call('refresh', () => client.call('antigravity.accounts', { refresh: true }, 60_000));
            }}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-line/50 bg-bg-panel/75 text-ink-faint transition active:scale-[0.95] active:bg-bg-hover active:text-ink disabled:opacity-40"
          >
            {busy === 'refresh' || pool?.refreshing ? <BrandSpinner size={13} color="var(--accent)" /> : <RefreshCw size={14} />}
          </button>
        </div>
      </div>
      {error && <div role="alert" className="mb-2.5 rounded-xl border border-err/20 bg-err/10 px-3 py-2 text-[11px] text-err">{error}</div>}
      {visibleAccounts.length > 0 && (
        <SettingGroup>
          {visibleAccounts.map((account) => {
            const { active, configured, needsLogin, showSelect, showAuthAction, showRemove } = antigravityAccountRowActions(account, pool?.activeSlot, multiAccount);
            const loggingIn = antigravityLoginInProgress(account);
            const login = account.login;
            const loginReady = login?.status === 'ready';
            const showLogin = !loginReady && (loginSlot === account.slot || login !== undefined);
            const authorizationUrl = login?.authorizationUrl;
            const authInput = authDrafts[account.slot] ?? '';
            const quotaSummary = antigravityAccountQuotaSummary(account);
            const displayQuota = antigravityDisplayQuota(account);
            const slotRefreshing =
              (pool?.refreshing === true && (!pool.refreshingSlots || pool.refreshingSlots.includes(account.slot))) ||
              refreshingSlot === account.slot;
            const canRefreshSlot =
              configured &&
              account.status !== 'unverified' &&
              account.status !== 'restricted' &&
              !loggingIn;
            return (
              <div
                key={account.slot}
                className={`relative px-4 py-3.5 transition-colors ${
                  active ? 'bg-accent/[0.035]' : ''
                }`}
              >
                <div className="flex items-center justify-between gap-2.5">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13.5px] font-semibold leading-snug text-ink">
                      {account.email ?? t(multiAccount ? 'antigravityAccountN' : 'antigravityDefaultAccount', { n: account.slot })}
                    </div>
                  </div>
                  {(canRefreshSlot || showSelect || showAuthAction || showRemove) && (
                    <div className="flex shrink-0 items-center justify-end gap-1.5">
                      {canRefreshSlot && (
                        <button
                          type="button"
                          aria-label={t('antigravityRefreshAccount')}
                          disabled={busy !== undefined || slotRefreshing}
                          onClick={() => void refreshSingleSlot(account.slot)}
                          className="flex h-7 w-7 items-center justify-center rounded-lg text-ink-faint transition active:scale-[0.95] active:bg-bg-hover active:text-ink disabled:opacity-40"
                        >
                          {slotRefreshing ? <BrandSpinner size={12} color="var(--accent)" /> : <RefreshCw size={13} />}
                        </button>
                      )}
                      {showSelect && (active ? (
                        <span className="inline-flex h-7 items-center gap-1 whitespace-nowrap px-1.5 text-[11px] font-medium text-accent">
                          <Check size={12} strokeWidth={2.5} className="shrink-0" />
                          <span>{t('antigravityAccountCurrent')}</span>
                        </span>
                      ) : (
                        <button
                          type="button"
                          disabled={busy !== undefined || account.status === 'unverified'}
                          onClick={() => {
                            haptic.impact('light');
                            void call(`select-${account.slot}`, () => client.call('antigravity.accountSelect', { slot: account.slot }, 60_000));
                          }}
                          className="flex h-7 items-center justify-center whitespace-nowrap rounded-lg border border-line/70 bg-bg-panel px-2.5 text-[11px] font-medium text-ink-soft transition active:scale-[0.98] active:bg-bg-hover disabled:opacity-40"
                        >
                          {t('antigravityUseAccount')}
                        </button>
                      ))}
                      {showAuthAction && (multiAccount && configured && !needsLogin ? (
                        <MobileAccountOverflowMenu
                          disabled={busy !== undefined || account.status === 'unverified'}
                          triggerLabel={t('antigravityAccountActions')}
                          logoutLabel={t('antigravityLogout')}
                          onLogout={() => {
                            setRemoveSlot(undefined);
                            setLogoutSlot(account.slot);
                          }}
                          {...(showRemove ? {
                            removeLabel: t('antigravityRemoveSlot'),
                            onRemove: () => {
                              setLogoutSlot(undefined);
                              setRemoveSlot(account.slot);
                            },
                          } : {})}
                        />
                      ) : (
                        <>
                          <button
                            type="button"
                            disabled={busy !== undefined || account.status === 'unverified'}
                            onClick={() => startLogin(account.slot)}
                            className="flex h-7 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-accent/30 bg-accent/15 px-2.5 text-[11px] font-semibold text-accent transition active:scale-[0.98] active:bg-accent/25 disabled:opacity-40"
                          >
                            {busy === `login-${account.slot}` ? <BrandSpinner size={12} color="var(--accent)" /> : t('antigravityLogin')}
                          </button>
                          {showRemove && (
                            <button
                              type="button"
                              aria-label={t('antigravityRemoveSlot')}
                              disabled={busy !== undefined}
                              onClick={() => {
                                haptic.impact('light');
                                if (configured) {
                                  setLogoutSlot(undefined);
                                  setRemoveSlot(account.slot);
                                } else {
                                  void call(`remove-${account.slot}`, () => client.call('antigravity.accountRemove', { slot: account.slot }, 60_000));
                                }
                              }}
                              className="flex h-7 w-7 items-center justify-center rounded-lg text-ink-faint transition active:scale-[0.95] active:bg-err/10 active:text-err disabled:opacity-40"
                            >
                              <Trash2 size={13} />
                            </button>
                          )}
                        </>
                      ))}
                    </div>
                  )}
                </div>
                <div
                  className={`mt-1 flex items-center gap-1.5 text-[11.5px] leading-normal ${
                    !loggingIn && (account.status === 'restricted' || account.status === 'error') ? 'text-err' : 'text-ink-faint'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className={`inline-block h-1.5 w-1.5 shrink-0 self-center rounded-full ${statusDotClass(account)}`}
                  />
                  <span className="truncate">
                    {multiAccount && account.email ? `${t('antigravityAccountN', { n: account.slot })} · ` : ''}
                    {t(account.isolated ? 'antigravityIsolatedProfile' : 'antigravityDefaultProfile')} · {statusLabel(account)}
                    {displayQuota?.stale && displayQuota.quota.queriedAt
                      ? ` · ${t('antigravityQuotaStale', { time: timeAgo(displayQuota.quota.queriedAt, lang) })}`
                      : ''}
                  </span>
                </div>
                {quotaSummary.length > 0 && (
                  <div className="mt-1.5 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-[11px] leading-4 tabular-nums">
                    {quotaSummary.map((item) => (
                      <span key={item.channel} className="inline-flex items-baseline gap-1 whitespace-nowrap">
                        <span
                          aria-hidden="true"
                          className={`inline-block h-1.5 w-1.5 shrink-0 self-center rounded-full ${CHANNEL_DOT_CLASS[item.channel]}`}
                        />
                        <span className="text-ink-faint">{item.label}</span>
                        <span className="font-medium">
                          {item.windows.map((win, idx) => (
                            <Fragment key={win.window}>
                              {idx > 0 && <span className="text-ink-faint/60">/</span>}
                              <span className={TONE_TEXT_CLASS[win.tone]}>{win.percent}%</span>
                            </Fragment>
                          ))}
                        </span>
                      </span>
                    ))}
                  </div>
                )}
                {multiAccount && logoutSlot === account.slot && (
                <div className="mt-3 rounded-2xl border border-err/20 bg-err/[0.04] p-3.5">
                  <div className="flex items-center gap-1.5 text-[12px] font-semibold text-err">
                    <AlertTriangle size={13} className="shrink-0" />
                    <span>{t('antigravityLogoutConfirm')}</span>
                  </div>
                  <div className="mt-1.5 text-[11.5px] leading-relaxed text-ink-soft">
                    {t('antigravityLogoutConfirmBody')}
                  </div>
                  <div className="mt-3 flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setLogoutSlot(undefined)}
                      className="flex h-8 items-center justify-center rounded-xl border border-line bg-bg-panel px-3 text-[11px] font-medium text-ink transition active:scale-[0.98] active:bg-bg-hover"
                    >
                      {t('antigravityLoginCancel')}
                    </button>
                    <button
                      type="button"
                      disabled={busy !== undefined}
                      onClick={() => {
                        haptic.impact('light');
                        void call(`logout-${account.slot}`, async () => {
                          const next = await client.call<AntigravityAccountPoolSnapshot>('antigravity.accountLogout', { slot: account.slot }, 60_000);
                          setLogoutSlot(undefined);
                          return next;
                        });
                      }}
                      className="flex h-8 items-center justify-center gap-1.5 rounded-xl bg-err px-3.5 text-[11px] font-medium text-white shadow-xs transition active:scale-[0.98] active:bg-err/90 disabled:opacity-40"
                    >
                      {busy === `logout-${account.slot}` ? <BrandSpinner size={11} color="#ffffff" /> : t('antigravityLogoutConfirm')}
                    </button>
                  </div>
                </div>
              )}
              {multiAccount && removeSlot === account.slot && (
                <div className="mt-3 rounded-2xl border border-err/20 bg-err/[0.04] p-3.5">
                  <div className="flex items-center gap-1.5 text-[12px] font-semibold text-err">
                    <AlertTriangle size={13} className="shrink-0" />
                    <span>{t('antigravityRemoveSlotConfirm')}</span>
                  </div>
                  <div className="mt-1.5 text-[11.5px] leading-relaxed text-ink-soft">
                    {t('antigravityRemoveSlotConfirmBody')}
                  </div>
                  <div className="mt-3 flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setRemoveSlot(undefined)}
                      className="flex h-8 items-center justify-center rounded-xl border border-line bg-bg-panel px-3 text-[11px] font-medium text-ink transition active:scale-[0.98] active:bg-bg-hover"
                    >
                      {t('antigravityLoginCancel')}
                    </button>
                    <button
                      type="button"
                      disabled={busy !== undefined}
                      onClick={() => {
                        haptic.impact('light');
                        void call(`remove-${account.slot}`, async () => {
                          const next = await client.call<AntigravityAccountPoolSnapshot>('antigravity.accountRemove', { slot: account.slot }, 60_000);
                          setRemoveSlot(undefined);
                          return next;
                        });
                      }}
                      className="flex h-8 items-center justify-center gap-1.5 rounded-xl bg-err px-3.5 text-[11px] font-medium text-white shadow-xs transition active:scale-[0.98] active:bg-err/90 disabled:opacity-40"
                    >
                      {busy === `remove-${account.slot}` ? <BrandSpinner size={11} color="#ffffff" /> : t('antigravityRemoveSlotConfirm')}
                    </button>
                  </div>
                </div>
              )}
              {showLogin && (
                <div className="mt-3 space-y-3 rounded-2xl border border-accent/25 bg-accent/[0.035] p-3.5">
                  {authorizationUrl && (
                    <div>
                      <div className="text-[11.5px] leading-relaxed text-ink-soft">{t('antigravityLoginUrlHint')}</div>
                      <textarea
                        readOnly
                        rows={3}
                        value={authorizationUrl}
                        onFocus={(event) => event.currentTarget.select()}
                        className="mt-2 w-full resize-none rounded-xl border border-line bg-bg-panel p-2.5 font-mono text-[11px] text-ink outline-none focus:border-accent/40"
                      />
                      <button
                        type="button"
                        onClick={() => void copyText(authorizationUrl).then((ok) => {
                          haptics.notification(ok ? 'success' : 'error');
                          setCopiedUrl(true);
                          setTimeout(() => setCopiedUrl(false), 2000);
                        })}
                        className="mt-2 flex h-8 items-center gap-1.5 rounded-xl border border-line bg-bg-panel px-3 text-[11px] font-medium text-ink transition active:scale-[0.98] active:bg-bg-hover"
                      >
                        {copiedUrl ? <Check size={12} className="text-ok" /> : <Copy size={12} className="text-ink-faint" />}
                        <span>{t('antigravityLoginCopy')}</span>
                      </button>
                    </div>
                  )}
                  <div className="text-[11.5px] leading-relaxed text-ink-soft">
                    {t(login?.status === 'finishing' ? 'antigravityLoginWaiting' : 'antigravityLoginCodeHint')}
                  </div>
                  {login?.error && (
                    <div className="rounded-xl border border-err/20 bg-err/10 px-3 py-2 text-[11px] leading-relaxed text-err">
                      {login.error}
                    </div>
                  )}
                  {(!login || login.status === 'starting' || login.status === 'waiting-for-code') && (
                    <div className="space-y-2">
                      <input
                        value={authInput}
                        onChange={(event) => setDraft(account.slot, event.target.value)}
                        placeholder={t('antigravityLoginCodePlaceholder')}
                        className="w-full rounded-xl border border-line bg-bg-panel px-3 py-2 font-mono text-[11px] text-ink outline-none focus:border-accent/50 placeholder:text-ink-faint"
                      />
                      <button
                        type="button"
                        disabled={busy !== undefined || !authInput.trim()}
                        onClick={() => void call(`submit-${account.slot}`, () => client.call('antigravity.accountAuthSubmit', { slot: account.slot, input: authInput }, 60_000))}
                        className="flex h-8 w-full items-center justify-center gap-1.5 rounded-xl bg-accent px-3 text-[11px] font-semibold text-white shadow-xs transition active:scale-[0.98] active:bg-accent/90 disabled:opacity-40"
                      >
                        {busy === `submit-${account.slot}` ? <BrandSpinner size={12} color="#ffffff" /> : t('antigravityLoginSubmit')}
                      </button>
                    </div>
                  )}
                  <div className="flex justify-end pt-1">
                    <button
                      type="button"
                      onClick={() => {
                        setLoginSlot(undefined);
                        void call(`cancel-${account.slot}`, () => client.call('antigravity.accountLoginCancel', { slot: account.slot }, 60_000));
                      }}
                      className="flex h-8 items-center justify-center rounded-xl border border-line bg-bg-panel px-3 text-[11px] font-medium text-ink transition active:scale-[0.98] active:bg-bg-hover"
                    >
                      {t('antigravityLoginCancel')}
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
        </SettingGroup>
      )}
      {!pool && !error && <div className="flex justify-center py-4"><BrandSpinner size={14} color="var(--accent)" /></div>}
    </div>
  );
}
