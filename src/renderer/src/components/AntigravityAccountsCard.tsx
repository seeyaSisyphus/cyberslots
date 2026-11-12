import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, RefreshCw } from 'lucide-react';

import {
  antigravityAccountRowActions,
  antigravityMultiAccountSupported,
  antigravityVisibleAccounts,
  type AntigravityAccountPoolSnapshot,
  type AntigravityAccountSlotId,
  type AntigravityAccountView,
} from '@shared/antigravity';

import { useT } from '../i18n';
import { copyText } from '../lib/clipboard';
import { showToast } from '../store/toastStore';
import { BrandSpinner } from './brand';
import { SettingGroup } from './SettingRow';

type AuthDrafts = Partial<Record<AntigravityAccountSlotId, string>>;

export function AntigravityAccountsCard({
  onPoolChange,
}: {
  onPoolChange?: (pool: AntigravityAccountPoolSnapshot | undefined) => void;
} = {}): JSX.Element {
  const t = useT();
  const [pool, setPool] = useState<AntigravityAccountPoolSnapshot>();
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [loginSlot, setLoginSlot] = useState<AntigravityAccountSlotId>();
  const [logoutSlot, setLogoutSlot] = useState<AntigravityAccountSlotId>();
  const [authDrafts, setAuthDrafts] = useState<AuthDrafts>({});
  const api = window.cyberslots;
  const onPoolChangeRef = useRef(onPoolChange);
  onPoolChangeRef.current = onPoolChange;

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
      setPool(await api.antigravityAccountsGet(force));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(undefined);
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
      setPool(next);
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
          if (!cancelled) setPool(next);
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
    try {
      setPool(await action());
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
    setDraft(slot, '');
    void perform(`login-${slot}`, () => api.antigravityAccountLogin(slot));
  };

  const multiAccount = antigravityMultiAccountSupported(pool);
  const visibleAccounts = antigravityVisibleAccounts(pool);

  const statusLabel = (account: AntigravityAccountView): string => {
    switch (account.status) {
      case 'ready': return t('antigravityAccountReady');
      case 'auth-required': return t('antigravityAccountAuthRequired');
      case 'restricted': return t(multiAccount ? 'antigravityAccountRestricted' : 'antigravityAccountRestrictedSingle');
      case 'unverified': return t('antigravityAccountUnverified');
      case 'error': return account.error ?? t('antigravityAccountError');
      default: return account.email ? t('antigravityAccountVerifying') : pool?.refreshing ? t('quotaLoading') : t('antigravityAccountUnknown');
    }
  };

  return (
    <div className="mt-3">
      <div className="mb-2 flex items-center justify-between gap-3">
        <div>
          <div className="text-[11px] font-medium text-ink-faint">{t(multiAccount ? 'antigravityAccountsTitle' : 'antigravitySingleAccountTitle')}</div>
          <div className="mt-0.5 text-[10px] leading-4 text-ink-faint">{t(multiAccount ? 'antigravityAccountsHint' : 'antigravitySingleAccountHint')}</div>
        </div>
        <button
          type="button"
          onClick={() => void refresh(true)}
          disabled={busy !== undefined}
          aria-label={t('antigravityRefreshQuotas')}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-ink-faint transition active:scale-[0.98] enabled:hover:bg-bg-hover enabled:hover:text-ink disabled:opacity-50"
        >
          {busy === 'refresh' || pool?.refreshing ? <BrandSpinner size={12} color="var(--accent)" /> : <RefreshCw size={13} />}
        </button>
      </div>
      {error && <div role="alert" className="mb-2 text-[11px] text-err">{error}</div>}
      {visibleAccounts.length > 0 && (
        <SettingGroup>
          {visibleAccounts.map((account) => {
            const { active, configured, needsLogin, showSelect, showAuthAction } = antigravityAccountRowActions(account, pool?.activeSlot, multiAccount);
            const login = account.login;
            const loginReady = login?.status === 'ready';
            const showLogin = !loginReady && (loginSlot === account.slot || login !== undefined);
            const authorizationUrl = login?.authorizationUrl;
            const authInput = authDrafts[account.slot] ?? '';
            return (
              <div key={account.slot} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 px-4 py-2.5">
                <div className="min-w-0">
                  <div className="truncate text-[12px] font-medium">
                    {account.email ?? t(multiAccount ? 'antigravityAccountN' : 'antigravityDefaultAccount', { n: account.slot })}
                    <span className="ml-1.5 font-normal text-ink-faint">· {t(account.isolated ? 'antigravityIsolatedProfile' : 'antigravityDefaultProfile')}</span>
                  </div>
                  <div className={`mt-0.5 text-[10px] leading-4 ${account.status === 'restricted' || account.status === 'error' ? 'text-err' : 'text-ink-faint'}`}>
                    {multiAccount && account.email ? `${t('antigravityAccountN', { n: account.slot })} · ` : ''}
                    {statusLabel(account)}
                  </div>
                </div>
                {(showSelect || showAuthAction) && (
                  <div className={multiAccount ? 'grid w-[196px] shrink-0 grid-cols-[minmax(0,1fr)_56px] items-center gap-1' : 'flex shrink-0 items-center justify-end'}>
                    {showSelect ? (
                      <button
                        type="button"
                        disabled={busy !== undefined || account.status === 'unverified' || active}
                        onClick={() => void perform(`select-${account.slot}`, () => api.antigravityAccountSelect(account.slot))}
                        className={`flex h-7 min-w-0 items-center justify-center gap-1 whitespace-nowrap rounded-md px-2 text-[11px] transition active:scale-[0.98] enabled:hover:bg-bg-hover ${active ? 'text-accent disabled:opacity-100' : 'text-ink-soft disabled:opacity-40'}`}
                      >
                        {active && <Check size={11} strokeWidth={2.5} className="shrink-0 text-accent" />}
                        {t(active ? 'antigravityAccountCurrent' : 'antigravityUseAccount')}
                      </button>
                    ) : multiAccount ? <span /> : null}
                    {showAuthAction && (multiAccount && configured && !needsLogin ? (
                      <button
                        type="button"
                        disabled={busy !== undefined || account.status === 'unverified'}
                        onClick={() => setLogoutSlot(account.slot)}
                        className="flex h-7 items-center justify-center whitespace-nowrap rounded-md px-1.5 text-[11px] text-err transition active:scale-[0.98] enabled:hover:bg-err/10 disabled:opacity-40"
                      >
                        {t('antigravityLogout')}
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={busy !== undefined || account.status === 'unverified'}
                        onClick={() => startLogin(account.slot)}
                        className="flex h-7 items-center justify-center whitespace-nowrap rounded-md px-1.5 text-[11px] text-accent transition active:scale-[0.98] enabled:hover:bg-accent/10 disabled:opacity-40"
                      >
                        {busy === `login-${account.slot}` ? <BrandSpinner size={11} color="var(--accent)" /> : t('antigravityLogin')}
                      </button>
                    ))}
                  </div>
                )}
                {multiAccount && logoutSlot === account.slot && (
                <div className="col-span-2 mt-1.5 rounded-lg border border-line/70 bg-bg-input/50 p-2">
                  <div className="text-[10px] leading-4 text-ink-faint">{t('antigravityLogoutConfirmBody')}</div>
                  <div className="mt-1.5 flex items-center gap-1.5">
                    <button type="button" onClick={() => setLogoutSlot(undefined)} className="flex h-7 items-center rounded-md bg-bg-panel px-2 text-[11px] text-ink transition hover:bg-bg-hover active:scale-[0.98]">{t('antigravityLoginCancel')}</button>
                    <button type="button" disabled={busy !== undefined} onClick={() => void perform(`logout-${account.slot}`, async () => { const next = await api.antigravityAccountLogout(account.slot); setLogoutSlot(undefined); return next; })} className="flex h-7 items-center rounded-md bg-err/12 px-2 text-[11px] text-err transition active:scale-[0.98] disabled:opacity-40">{t('antigravityLogoutConfirm')}</button>
                  </div>
                </div>
              )}
              {showLogin && (
                <div className="col-span-2 mt-1.5 rounded-lg border border-line/70 bg-bg-input/50 p-2">
                  {authorizationUrl && (
                    <div className="mb-2">
                      <div className="mb-1 text-[10px] leading-4 text-ink-faint">{t('antigravityLoginUrlHint')}</div>
                      <textarea readOnly rows={2} value={authorizationUrl} onFocus={(event) => event.currentTarget.select()} className="w-full resize-none rounded-md border border-line bg-bg-input p-2 font-mono text-[10px] outline-none" />
                      <button
                        type="button"
                        onClick={() => void copyText(authorizationUrl).then((ok) => showToast({ message: t(ok ? 'antigravityCopied' : 'antigravityCopyFailed'), kind: ok ? 'success' : 'error' }))}
                        className="mt-1 flex h-7 items-center rounded-md bg-bg-panel px-2 text-[11px] text-ink transition hover:bg-bg-hover active:scale-[0.98]"
                      >
                        {t('antigravityLoginCopy')}
                      </button>
                    </div>
                  )}
                  <div className="text-[10px] leading-4 text-ink-faint">{t(login?.status === 'finishing' ? 'antigravityLoginWaiting' : 'antigravityLoginCodeHint')}</div>
                  {login?.error && <div className="mt-1 text-[10px] leading-4 text-err">{login.error}</div>}
                  {(!login || login.status === 'starting' || login.status === 'waiting-for-code') && (
                    <div className="mt-1.5 flex items-center gap-1.5">
                      <input
                        value={authInput}
                        onChange={(event) => setDraft(account.slot, event.target.value)}
                        placeholder={t('antigravityLoginCodePlaceholder')}
                        className="min-w-0 flex-1 rounded-md border border-line bg-bg-input px-2 py-1.5 font-mono text-[10px] outline-none"
                      />
                      <button
                        type="button"
                        disabled={busy !== undefined || !authInput.trim()}
                        onClick={() => void perform(`submit-${account.slot}`, () => api.antigravityAccountAuthSubmit(account.slot, authInput))}
                        className="h-7 rounded-md bg-accent/12 px-2 text-[11px] text-accent transition active:scale-[0.98] disabled:opacity-40"
                      >
                        {t('antigravityLoginSubmit')}
                      </button>
                    </div>
                  )}
                  <button type="button" onClick={() => { setLoginSlot(undefined); void perform(`cancel-${account.slot}`, () => api.antigravityAccountLoginCancel(account.slot)); }} className="mt-1.5 flex h-7 items-center rounded-md bg-bg-panel px-2 text-[11px] text-ink transition hover:bg-bg-hover active:scale-[0.98]">
                    {t('antigravityLoginCancel')}
                  </button>
                </div>
              )}
            </div>
          );
        })}
        </SettingGroup>
      )}
      {!pool && !error && <div className="py-3 text-[11px] text-ink-faint"><BrandSpinner size={12} color="var(--accent)" /></div>}
    </div>
  );
}
