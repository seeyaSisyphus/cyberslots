import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Check, Copy, RefreshCw } from 'lucide-react';

import {
  antigravityAccountRowActions,
  antigravityMultiAccountSupported,
  antigravityVisibleAccounts,
  type AntigravityAccountPoolSnapshot,
  type AntigravityAccountSlotId,
  type AntigravityAccountView,
} from '@shared/antigravity';

import { useHaptic, haptics } from '../../hooks/useHaptic';
import { useT } from '../../i18n';
import { copyText } from '../../services/clipboard';
import { client } from '../../store/remoteStore';
import { BrandSpinner } from '../BrandSpinner';
import { SettingGroup } from '../SettingRow';

type AuthDrafts = Partial<Record<AntigravityAccountSlotId, string>>;

export function AntigravityAccounts({
  onPoolChange,
}: {
  onPoolChange?: (pool: AntigravityAccountPoolSnapshot | undefined) => void;
} = {}): JSX.Element {
  const t = useT();
  const haptic = useHaptic();
  const [pool, setPool] = useState<AntigravityAccountPoolSnapshot>();
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [loginSlot, setLoginSlot] = useState<AntigravityAccountSlotId>();
  const [logoutSlot, setLogoutSlot] = useState<AntigravityAccountSlotId>();
  const [authDrafts, setAuthDrafts] = useState<AuthDrafts>({});
  const [copiedUrl, setCopiedUrl] = useState(false);
  const onPoolChangeRef = useRef(onPoolChange);
  onPoolChangeRef.current = onPoolChange;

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
      setPool(await request());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(undefined);
    }
  }, []);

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
      if (next) setPool(next);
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
      if (next) setPool(next);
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
    setDraft(slot, '');
    void call(`login-${slot}`, () => client.call('antigravity.accountLogin', { slot }, 60_000));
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
      default: return account.email ? t('antigravityAccountVerifying') : pool?.refreshing ? t('loading') : t('antigravityAccountUnknown');
    }
  };

  return (
    <div className="mt-5">
      <div className="mb-2.5 flex items-center justify-between gap-3 px-1">
        <div>
          <div className="text-[13px] font-semibold text-ink">{t(multiAccount ? 'antigravityAccountsTitle' : 'antigravitySingleAccountTitle')}</div>
          <div className="mt-0.5 text-[11.5px] leading-normal text-ink-faint">{t(multiAccount ? 'antigravityAccountsHint' : 'antigravitySingleAccountHint')}</div>
        </div>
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
      {error && <div role="alert" className="mb-2.5 rounded-xl border border-err/20 bg-err/10 px-3 py-2 text-[11px] text-err">{error}</div>}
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
              <div
                key={account.slot}
                className={`relative px-4 py-3.5 transition-colors ${
                  active ? 'bg-accent/[0.035]' : ''
                }`}
              >
                <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-[13.5px] font-semibold leading-snug text-ink">
                        {account.email ?? t(multiAccount ? 'antigravityAccountN' : 'antigravityDefaultAccount', { n: account.slot })}
                      </span>
                      {active && (
                        <span className="inline-flex h-1.5 w-1.5 shrink-0 rounded-full bg-accent ring-2 ring-accent/25" />
                      )}
                    </div>
                    <div
                      className={`mt-1 flex items-center gap-1.5 text-[11.5px] leading-normal ${
                        account.status === 'restricted' || account.status === 'error' ? 'text-err' : 'text-ink-faint'
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${
                          account.status === 'ready'
                            ? 'bg-ok'
                            : account.status === 'restricted' || account.status === 'error'
                              ? 'bg-err'
                              : 'bg-warn'
                        }`}
                      />
                      <span className="truncate">
                        {multiAccount && account.email ? `${t('antigravityAccountN', { n: account.slot })} · ` : ''}
                        {t(account.isolated ? 'antigravityIsolatedProfile' : 'antigravityDefaultProfile')} · {statusLabel(account)}
                      </span>
                    </div>
                  </div>
                  {(showSelect || showAuthAction) && (
                    <div className={multiAccount ? 'flex w-full shrink-0 items-center justify-end gap-2 sm:w-[176px]' : 'flex shrink-0 items-center justify-end'}>
                      {showSelect && (
                        <button
                          type="button"
                          disabled={busy !== undefined || account.status === 'unverified' || active}
                          onClick={() => {
                            haptic.impact('light');
                            void call(`select-${account.slot}`, () => client.call('antigravity.accountSelect', { slot: account.slot }, 60_000));
                          }}
                          className={`flex h-8 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl px-3 text-[11px] font-medium transition active:scale-[0.98] ${
                            active
                              ? 'border border-accent/30 bg-accent/12 text-accent disabled:opacity-100 shadow-xs'
                              : 'border border-line/70 bg-bg-panel text-ink-soft hover:bg-bg-hover hover:text-ink active:bg-bg-hover disabled:opacity-40'
                          }`}
                        >
                          {active && <Check size={12} strokeWidth={2.5} className="shrink-0 text-accent" />}
                          <span className="truncate">{t(active ? 'antigravityAccountCurrent' : 'antigravityUseAccount')}</span>
                        </button>
                      )}
                      {showAuthAction && (multiAccount && configured && !needsLogin ? (
                        <button
                          type="button"
                          disabled={busy !== undefined || account.status === 'unverified'}
                          onClick={() => {
                            haptic.impact('light');
                            setLogoutSlot(account.slot);
                          }}
                          className="flex h-8 items-center justify-center whitespace-nowrap rounded-xl border border-err/20 bg-err/10 px-3 text-[11px] font-medium text-err transition active:scale-[0.98] active:bg-err/20 disabled:opacity-40"
                        >
                          {t('antigravityLogout')}
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={busy !== undefined || account.status === 'unverified'}
                          onClick={() => startLogin(account.slot)}
                          className="flex h-8 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl border border-accent/30 bg-accent/15 px-3.5 text-[11px] font-semibold text-accent transition active:scale-[0.98] active:bg-accent/25 disabled:opacity-40"
                        >
                          {busy === `login-${account.slot}` ? <BrandSpinner size={12} color="var(--accent)" /> : t('antigravityLogin')}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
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
