import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { Check, LogOut, MoreHorizontal, Plus, RefreshCw, Trash2 } from 'lucide-react';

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
import { timeAgo } from '@shared/format';

import { useEscClose } from '../hooks/useEscClose';
import { useMenuAnimation } from '../hooks/useMenuAnimation';
import { useT } from '../i18n';
import { copyText } from '../lib/clipboard';
import { useChatStore } from '../store/chatStore';
import { showToast } from '../store/toastStore';
import { BrandSpinner } from './brand';
import PopoverSurface from './PopoverSurface';
import { SettingGroup } from './SettingRow';
import { Tip } from './Tip';
import {
  readDesktopAntigravityPool,
  subscribeDesktopAntigravityPool,
  writeDesktopAntigravityPool,
} from './UsageQuota';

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

function DesktopAccountOverflowMenu({
  open,
  disabled,
  triggerLabel,
  logoutLabel,
  removeLabel,
  onToggle,
  onClose,
  onLogout,
  onRemove,
}: {
  open: boolean;
  disabled: boolean;
  triggerLabel: string;
  logoutLabel: string;
  removeLabel?: string;
  onToggle: () => void;
  onClose: () => void;
  onLogout: () => void;
  onRemove?: () => void;
}): JSX.Element {
  const btnRef = useRef<HTMLButtonElement>(null);
  const { menuOpen, leaving } = useMenuAnimation(open);
  useEscClose(open, onClose);
  return (
    <>
      <Tip content={triggerLabel} side="bottom" disabled={open || disabled}>
        <button
          ref={btnRef}
          type="button"
          aria-label={triggerLabel}
          aria-expanded={open}
          disabled={disabled}
          onClick={onToggle}
          className="flex h-7 w-7 items-center justify-center rounded-md text-ink-faint transition active:scale-[0.98] enabled:hover:bg-bg-hover enabled:hover:text-ink disabled:opacity-40"
        >
          <MoreHorizontal size={14} />
        </button>
      </Tip>
      <PopoverSurface
        open={menuOpen}
        leaving={leaving}
        anchorRef={btnRef}
        align="bottom-end"
        fitViewport
        z="z-[70]"
        backdropZ="z-[60]"
        source="antigravity.accountMenu"
        onDismiss={onClose}
        className="min-w-36 rounded-xl border border-line/70 bg-bg-input p-1 shadow-xl"
      >
        <button
          type="button"
          onClick={onLogout}
          className="flex w-full items-center gap-2 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-left text-[11.5px] font-medium text-err transition hover:bg-err/10 active:scale-[0.98]"
        >
          <LogOut size={13} className="shrink-0" />
          <span>{logoutLabel}</span>
        </button>
        {onRemove && removeLabel && (
          <button
            type="button"
            onClick={onRemove}
            className="flex w-full items-center gap-2 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-left text-[11.5px] font-medium text-err transition hover:bg-err/10 active:scale-[0.98]"
          >
            <Trash2 size={13} className="shrink-0" />
            <span>{removeLabel}</span>
          </button>
        )}
      </PopoverSurface>
    </>
  );
}

export function AntigravityAccountsCard({
  onPoolChange,
}: {
  onPoolChange?: (pool: AntigravityAccountPoolSnapshot | undefined) => void;
} = {}): JSX.Element {
  const t = useT();
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  const [pool, setPool] = useState<AntigravityAccountPoolSnapshot | undefined>(() => readDesktopAntigravityPool());
  const [busy, setBusy] = useState<string>();
  const [refreshingSlot, setRefreshingSlot] = useState<AntigravityAccountSlotId>();
  const [error, setError] = useState<string>();
  const [loginSlot, setLoginSlot] = useState<AntigravityAccountSlotId>();
  const [logoutSlot, setLogoutSlot] = useState<AntigravityAccountSlotId>();
  const [removeSlot, setRemoveSlot] = useState<AntigravityAccountSlotId>();
  const [menuSlot, setMenuSlot] = useState<AntigravityAccountSlotId>();
  const [authDrafts, setAuthDrafts] = useState<AuthDrafts>({});
  const api = window.cyberslots;
  const onPoolChangeRef = useRef(onPoolChange);
  onPoolChangeRef.current = onPoolChange;

  useEffect(() => {
    const cached = readDesktopAntigravityPool();
    if (cached) setPool(cached);
    return subscribeDesktopAntigravityPool(setPool);
  }, []);

  useEffect(() => {
    onPoolChangeRef.current?.(pool);
  }, [pool]);

  useEffect(() => () => {
    onPoolChangeRef.current?.(undefined);
  }, []);

  const refresh = useCallback(async (force: boolean): Promise<void> => {
    setBusy('refresh');
    setError(undefined);
    try {
      const next = await api.antigravityAccountsGet(force);
      setPool(writeDesktopAntigravityPool(next));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(undefined);
    }
  }, [api]);

  const refreshSingleSlot = useCallback(async (slot: AntigravityAccountSlotId): Promise<void> => {
    if (typeof api.antigravityAccountRefresh !== 'function') return;
    setRefreshingSlot(slot);
    setError(undefined);
    try {
      const next = await api.antigravityAccountRefresh(slot);
      setPool(writeDesktopAntigravityPool(next));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setRefreshingSlot((cur) => (cur === slot ? undefined : cur));
    }
  }, [api]);

  useEffect(() => {
    void refresh(false);
  }, [refresh]);

  useEffect(() => {
    const active = pool?.accounts.some((account) => account.login && account.login.status !== 'ready' && account.login.status !== 'error');
    if (!active) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async (): Promise<void> => {
      const next = await api.antigravityAccountsGet(false).catch(() => undefined);
      if (!next || cancelled) return;
      setPool(writeDesktopAntigravityPool(next));
      if (next.accounts.some((account) => account.login && account.login.status !== 'ready' && account.login.status !== 'error')) timer = setTimeout(() => void poll(), 1500);
    };
    timer = setTimeout(() => void poll(), 1500);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [api, pool]);

  useEffect(() => {
    if (loginSlot === undefined || !pool) return;
    const login = pool.accounts.find((account) => account.slot === loginSlot)?.login;
    // 成功后主进程会删除 login 视图（只留账号状态与额度）；不能只认 ready，
    // 否则表单会一直挂在该槽位上，看起来像“登录没成功”。
    if (!login || login.status === 'ready' || login.status === 'error') setLoginSlot(undefined);
  }, [loginSlot, pool]);

  // 账号池首屏立即返回快照、后台继续查额度：轮询到刷新收尾，账号行先可见。
  useEffect(() => {
    if (!pool?.refreshing) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void api
        .antigravityAccountsGet(false)
        .then((next) => {
          if (!cancelled) {
            setPool(writeDesktopAntigravityPool(next));
          }
        })
        .catch(() => undefined);
    }, 1500);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [api, pool]);

  const perform = async (key: string, action: () => Promise<AntigravityAccountPoolSnapshot>): Promise<void> => {
    setBusy(key);
    setError(undefined);
    setMenuSlot(undefined);
    try {
      const next = await action();
      setPool(writeDesktopAntigravityPool(next));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(undefined);
    }
  };

  const setDraft = (slot: AntigravityAccountSlotId, value: string): void => {
    setAuthDrafts((drafts) => ({ ...drafts, [slot]: value }));
  };

  const startLogin = (slot: AntigravityAccountSlotId): void => {
    setLoginSlot(slot);
    setLogoutSlot(undefined);
    setRemoveSlot(undefined);
    setMenuSlot(undefined);
    setDraft(slot, '');
    void perform(`login-${slot}`, () => api.antigravityAccountLogin(slot));
  };

  const multiAccount = antigravityMultiAccountSupported(pool);
  const visibleAccounts = antigravityVisibleAccounts(pool);
  const batchRefreshing = pool?.refreshing === true && pool.refreshingScope !== 'single';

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
          ? t('quotaLoading')
          : t('antigravityAccountUnknown');
    }
  };

  return (
    <section data-settings-section>
      <div className="mb-2 flex items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div data-settings-section-title className="text-[12px] font-semibold text-ink-soft">
            {t(multiAccount ? 'antigravityAccountsTitle' : 'antigravitySingleAccountTitle')}
          </div>
          <div className="mt-0.5 text-[11px] leading-4 text-ink-faint">
            {t(multiAccount ? 'antigravityAccountsHint' : 'antigravitySingleAccountHint')}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {multiAccount && (
            <button
              type="button"
              disabled={busy !== undefined}
              onClick={() => void perform('add-slot', () => api.antigravityAccountAdd())}
              className="flex h-7 items-center gap-1 whitespace-nowrap rounded-lg border border-line bg-bg-panel px-2.5 text-[11px] font-medium text-ink-soft transition active:scale-[0.98] enabled:hover:border-accent/40 enabled:hover:bg-bg-hover enabled:hover:text-ink disabled:opacity-50"
            >
              <Plus size={12} />
              <span>{t('antigravityAddSlot')}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => void refresh(true)}
            disabled={busy !== undefined || batchRefreshing}
            aria-label={t('antigravityRefreshQuotas')}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-line bg-bg-panel text-ink-faint transition active:scale-[0.98] enabled:hover:border-accent/40 enabled:hover:bg-bg-hover enabled:hover:text-ink disabled:opacity-50"
          >
            {busy === 'refresh' || batchRefreshing ? <BrandSpinner size={12} color="var(--accent)" /> : <RefreshCw size={13} />}
          </button>
        </div>
      </div>
      {error && <div role="alert" className="mb-2 text-[11px] text-err">{error}</div>}
      {visibleAccounts.length > 0 && (
        <SettingGroup className={visibleAccounts.length > 6 ? 'max-h-[420px] overflow-y-auto' : ''}>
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
              typeof api.antigravityAccountRefresh === 'function' &&
              configured &&
              account.status !== 'unverified' &&
              account.status !== 'restricted' &&
              !loggingIn;
            return (
              <div
                key={account.slot}
                className={`px-4 py-2.5 transition-colors ${active ? 'bg-accent/[0.035]' : ''}`}
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[12px] font-medium text-ink">
                      {account.email ?? t(multiAccount ? 'antigravityAccountN' : 'antigravityDefaultAccount', { n: account.slot })}
                      <span className="ml-1.5 font-normal text-ink-faint">· {t(account.isolated ? 'antigravityIsolatedProfile' : 'antigravityDefaultProfile')}</span>
                    </div>
                  </div>
                  {(canRefreshSlot || showSelect || showAuthAction || showRemove) && (
                    <div className="flex shrink-0 items-center justify-end gap-1">
                      {canRefreshSlot && (
                        <Tip content={slotRefreshing ? t('antigravityAccountRefreshing') : t('antigravityRefreshAccount')} side="bottom">
                          <button
                            type="button"
                            aria-label={t('antigravityRefreshAccount')}
                            disabled={busy !== undefined || slotRefreshing}
                            onClick={() => void refreshSingleSlot(account.slot)}
                            className="flex h-7 w-7 items-center justify-center rounded-md text-ink-faint transition active:scale-[0.98] enabled:hover:bg-bg-hover enabled:hover:text-ink disabled:opacity-40"
                          >
                            {slotRefreshing ? <BrandSpinner size={11} color="var(--accent)" /> : <RefreshCw size={12} />}
                          </button>
                        </Tip>
                      )}
                      {showSelect && (active ? (
                        <span className="inline-flex h-7 items-center gap-1 whitespace-nowrap px-1.5 text-[11px] font-medium text-accent">
                          <Check size={11} strokeWidth={2.5} className="shrink-0" />
                          <span>{t('antigravityAccountCurrent')}</span>
                        </span>
                      ) : (
                        <button
                          type="button"
                          disabled={busy !== undefined || account.status === 'unverified'}
                          onClick={() => void perform(`select-${account.slot}`, () => api.antigravityAccountSelect(account.slot))}
                          className="flex h-7 items-center justify-center whitespace-nowrap rounded-md px-2 text-[11px] text-ink-soft transition active:scale-[0.98] enabled:hover:bg-bg-hover enabled:hover:text-ink disabled:opacity-40"
                        >
                          {t('antigravityUseAccount')}
                        </button>
                      ))}
                      {showAuthAction && (multiAccount && configured && !needsLogin ? (
                        <DesktopAccountOverflowMenu
                          open={menuSlot === account.slot}
                          disabled={busy !== undefined || account.status === 'unverified'}
                          triggerLabel={t('antigravityAccountActions')}
                          logoutLabel={t('antigravityLogout')}
                          onToggle={() => setMenuSlot((prev) => (prev === account.slot ? undefined : account.slot))}
                          onClose={() => setMenuSlot(undefined)}
                          onLogout={() => {
                            setMenuSlot(undefined);
                            setRemoveSlot(undefined);
                            setLogoutSlot(account.slot);
                          }}
                          {...(showRemove ? {
                            removeLabel: t('antigravityRemoveSlot'),
                            onRemove: () => {
                              setMenuSlot(undefined);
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
                            className="flex h-7 items-center justify-center gap-1 whitespace-nowrap rounded-md px-2 text-[11px] text-accent transition active:scale-[0.98] enabled:hover:bg-accent/10 disabled:opacity-40"
                          >
                            {busy === `login-${account.slot}` ? <BrandSpinner size={11} color="var(--accent)" /> : t('antigravityLogin')}
                          </button>
                          {showRemove && (
                            <Tip content={t('antigravityRemoveSlot')} side="bottom" disabled={busy !== undefined}>
                              <button
                                type="button"
                                aria-label={t('antigravityRemoveSlot')}
                                disabled={busy !== undefined}
                                onClick={() => {
                                  if (configured) {
                                    setLogoutSlot(undefined);
                                    setRemoveSlot(account.slot);
                                  } else {
                                    void perform(`remove-${account.slot}`, () => api.antigravityAccountRemove(account.slot));
                                  }
                                }}
                                className="flex h-7 w-7 items-center justify-center rounded-md text-ink-faint transition active:scale-[0.98] enabled:hover:bg-err/10 enabled:hover:text-err disabled:opacity-40"
                              >
                                <Trash2 size={12} />
                              </button>
                            </Tip>
                          )}
                        </>
                      ))}
                    </div>
                  )}
                </div>
                <div className={`mt-0.5 flex items-center gap-1.5 text-[10.5px] leading-4 ${!loggingIn && (account.status === 'restricted' || account.status === 'error') ? 'text-err' : 'text-ink-faint'}`}>
                  <span aria-hidden="true" className={`inline-block h-1.5 w-1.5 shrink-0 self-center rounded-full ${statusDotClass(account)}`} />
                  <span className="truncate">
                    {multiAccount && account.email ? `${t('antigravityAccountN', { n: account.slot })} · ` : ''}
                    {statusLabel(account)}
                    {displayQuota?.stale && displayQuota.quota.queriedAt
                      ? ` · ${t('antigravityQuotaStale', { time: timeAgo(displayQuota.quota.queriedAt, lang) })}`
                      : ''}
                  </span>
                </div>
                {quotaSummary.length > 0 && (
                  <div className="mt-1.5 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-[11px] leading-4 tabular-nums">
                    {quotaSummary.map((item) => {
                      const tipContent = `${item.fullLabel}: ${item.windows
                        .map((win) => `${t(win.window === '5h' ? 'quota5h' : 'quota7d')} ${win.percent}%`)
                        .join(' · ')}`;
                      return (
                        <Tip key={item.channel} content={tipContent} side="bottom">
                          <span className="inline-flex items-baseline gap-1 whitespace-nowrap">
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
                        </Tip>
                      );
                    })}
                  </div>
                )}
                {multiAccount && logoutSlot === account.slot && (
                <div className="mt-2 rounded-lg border border-line/70 bg-bg-input/50 p-2">
                  <div className="text-[10px] leading-4 text-ink-faint">{t('antigravityLogoutConfirmBody')}</div>
                  <div className="mt-1.5 flex items-center justify-end gap-1.5">
                    <button type="button" onClick={() => setLogoutSlot(undefined)} className="flex h-7 items-center rounded-md bg-bg-panel px-2 text-[11px] text-ink transition hover:bg-bg-hover active:scale-[0.98]">{t('antigravityLoginCancel')}</button>
                    <button type="button" disabled={busy !== undefined} onClick={() => void perform(`logout-${account.slot}`, async () => { const next = await api.antigravityAccountLogout(account.slot); setLogoutSlot(undefined); return next; })} className="flex h-7 items-center rounded-md bg-err/12 px-2 text-[11px] text-err transition active:scale-[0.98] disabled:opacity-40">{t('antigravityLogoutConfirm')}</button>
                  </div>
                </div>
              )}
              {multiAccount && removeSlot === account.slot && (
                <div className="mt-2 rounded-lg border border-err/25 bg-err/[0.04] p-2">
                  <div className="text-[10px] leading-4 text-ink-faint">{t('antigravityRemoveSlotConfirmBody')}</div>
                  <div className="mt-1.5 flex items-center justify-end gap-1.5">
                    <button type="button" onClick={() => setRemoveSlot(undefined)} className="flex h-7 items-center rounded-md bg-bg-panel px-2 text-[11px] text-ink transition hover:bg-bg-hover active:scale-[0.98]">{t('antigravityLoginCancel')}</button>
                    <button type="button" disabled={busy !== undefined} onClick={() => void perform(`remove-${account.slot}`, async () => { const next = await api.antigravityAccountRemove(account.slot); setRemoveSlot(undefined); return next; })} className="flex h-7 items-center rounded-md bg-err/12 px-2 text-[11px] text-err transition active:scale-[0.98] disabled:opacity-40">{t('antigravityRemoveSlotConfirm')}</button>
                  </div>
                </div>
              )}
              {showLogin && (
                <div className="mt-2 rounded-lg border border-line/70 bg-bg-input/50 p-2">
                  {authorizationUrl && (
                    <div className="mb-2">
                      <div className="mb-1 text-[10px] leading-4 text-ink-faint">{t('antigravityLoginUrlHint')}</div>
                      <div className="flex items-center gap-1.5">
                        <input
                          type="text"
                          readOnly
                          aria-label={t('antigravityLoginUrlHint')}
                          value={authorizationUrl}
                          onFocus={(event) => event.currentTarget.select()}
                          className="h-7 min-w-0 flex-1 rounded-md border border-line bg-bg-input px-2 font-mono text-[10px] outline-none"
                        />
                        <button
                          type="button"
                          onClick={() => void copyText(authorizationUrl).then((ok) => showToast({ message: t(ok ? 'antigravityCopied' : 'antigravityCopyFailed'), kind: ok ? 'success' : 'error' }))}
                          className="flex h-7 shrink-0 items-center whitespace-nowrap rounded-md bg-bg-panel px-2 text-[11px] text-ink transition hover:bg-bg-hover active:scale-[0.98]"
                        >
                          {t('antigravityLoginCopy')}
                        </button>
                      </div>
                    </div>
                  )}
                  <div className="text-[10px] leading-4 text-ink-faint">{t(login?.status === 'finishing' ? 'antigravityLoginWaiting' : 'antigravityLoginCodeHint')}</div>
                  {login?.error && <div className="mt-1 text-[10px] leading-4 text-err">{login.error}</div>}
                  {(!login || login.status === 'starting' || login.status === 'waiting-for-code') ? (
                    <div className="mt-1.5 flex items-center gap-1.5">
                      <input
                        value={authInput}
                        onChange={(event) => setDraft(account.slot, event.target.value)}
                        placeholder={t('antigravityLoginCodePlaceholder')}
                        className="h-7 min-w-0 flex-1 rounded-md border border-line bg-bg-input px-2 font-mono text-[10px] outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => { setLoginSlot(undefined); void perform(`cancel-${account.slot}`, () => api.antigravityAccountLoginCancel(account.slot)); }}
                        className="flex h-7 shrink-0 items-center whitespace-nowrap rounded-md bg-bg-panel px-2 text-[11px] text-ink transition hover:bg-bg-hover active:scale-[0.98]"
                      >
                        {t('antigravityLoginCancel')}
                      </button>
                      <button
                        type="button"
                        disabled={busy !== undefined || !authInput.trim()}
                        onClick={() => void perform(`submit-${account.slot}`, () => api.antigravityAccountAuthSubmit(account.slot, authInput))}
                        className="flex h-7 shrink-0 items-center whitespace-nowrap rounded-md bg-accent/12 px-2 text-[11px] text-accent transition active:scale-[0.98] disabled:opacity-40"
                      >
                        {t('antigravityLoginSubmit')}
                      </button>
                    </div>
                  ) : (
                    <div className="mt-1.5 flex justify-end">
                      <button
                        type="button"
                        onClick={() => { setLoginSlot(undefined); void perform(`cancel-${account.slot}`, () => api.antigravityAccountLoginCancel(account.slot)); }}
                        className="flex h-7 shrink-0 items-center whitespace-nowrap rounded-md bg-bg-panel px-2 text-[11px] text-ink transition hover:bg-bg-hover active:scale-[0.98]"
                      >
                        {t('antigravityLoginCancel')}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
        </SettingGroup>
      )}
      {!pool && !error && <div className="py-3 text-[11px] text-ink-faint"><BrandSpinner size={12} color="var(--accent)" /></div>}
    </section>
  );
}
