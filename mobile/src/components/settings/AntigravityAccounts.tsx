import { useCallback, useEffect, useState } from 'react';
import { Check, RefreshCw } from 'lucide-react';

import type { AntigravityAccountPoolSnapshot, AntigravityAccountSlotId, AntigravityAccountView } from '@shared/antigravity';

import { useHaptic, haptics } from '../../hooks/useHaptic';
import { useT } from '../../i18n';
import { copyText } from '../../services/clipboard';
import { client } from '../../store/remoteStore';
import { BrandSpinner } from '../BrandSpinner';
import { SettingGroup } from '../SettingRow';

type AuthDrafts = Partial<Record<AntigravityAccountSlotId, string>>;

export function AntigravityAccounts(): JSX.Element {
  const t = useT();
  const haptic = useHaptic();
  const [pool, setPool] = useState<AntigravityAccountPoolSnapshot>();
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [loginSlot, setLoginSlot] = useState<AntigravityAccountSlotId>();
  const [authDrafts, setAuthDrafts] = useState<AuthDrafts>({});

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
    setDraft(slot, '');
    void call(`login-${slot}`, () => client.call('antigravity.accountLogin', { slot }, 60_000));
  };

  const statusLabel = (account: AntigravityAccountView): string => {
    switch (account.status) {
      case 'ready': return t('antigravityAccountReady');
      case 'auth-required': return t('antigravityAccountAuthRequired');
      case 'restricted': return t('antigravityAccountRestricted');
      case 'unverified': return t('antigravityAccountUnverified');
      case 'error': return account.error ?? t('antigravityAccountError');
      default: return account.email ? t('antigravityAccountVerifying') : t('antigravityAccountUnknown');
    }
  };

  return (
    <div className="mt-4">
      <div className="mb-2 flex items-center justify-between gap-3 px-1">
        <div>
          <div className="text-[12px] font-semibold text-ink-soft">{t('antigravityAccountsTitle')}</div>
          <div className="mt-1 text-[11px] leading-4 text-ink-faint">{t('antigravityAccountsHint')}</div>
        </div>
        <button type="button" aria-label={t('antigravityRefreshQuotas')} disabled={busy !== undefined} onClick={() => void call('refresh', () => client.call('antigravity.accounts', { refresh: true }, 60_000))} className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-ink-faint transition active:scale-[0.98] active:bg-bg-hover disabled:opacity-40">
          {busy === 'refresh' ? <BrandSpinner size={13} color="var(--accent)" /> : <RefreshCw size={15} />}
        </button>
      </div>
      {error && <div role="alert" className="mb-2 px-1 text-[11px] text-err">{error}</div>}
      <SettingGroup>
        {(pool?.accounts ?? []).map((account) => {
          const active = pool?.activeSlot === account.slot;
          const login = account.login;
          const loginReady = login?.status === 'ready';
          const showLogin = !loginReady && (loginSlot === account.slot || login !== undefined);
          const authorizationUrl = login?.authorizationUrl;
          const authInput = authDrafts[account.slot] ?? '';
          return (
            <div key={account.slot} className="px-4 py-3">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
                <div className="min-w-0">
                  <div className="truncate text-[13px] font-medium leading-snug text-ink">{account.email ?? t('antigravityAccountN', { n: account.slot })}</div>
                  <div className={`mt-0.5 text-[11.5px] leading-normal ${account.status === 'restricted' || account.status === 'error' ? 'text-err' : 'text-ink-faint'}`}>
                    {account.email ? `${t('antigravityAccountN', { n: account.slot })} · ` : ''}
                    {t(account.isolated ? 'antigravityIsolatedProfile' : 'antigravityDefaultProfile')} · {statusLabel(account)}
                  </div>
                </div>
                <div className="grid w-full shrink-0 grid-cols-[minmax(0,1fr)_52px] items-center gap-1 sm:w-[176px]">
                  <button
                    type="button"
                    disabled={busy !== undefined || account.status === 'unverified' || active}
                    onClick={() => {
                      haptic.impact('light');
                      void call(`select-${account.slot}`, () => client.call('antigravity.accountSelect', { slot: account.slot }, 60_000));
                    }}
                    className={`flex h-8 min-w-0 items-center justify-center gap-1 whitespace-nowrap rounded-lg px-1.5 text-[11px] transition active:scale-[0.98] ${active ? 'text-accent disabled:opacity-100' : 'text-ink-soft active:bg-bg-hover disabled:opacity-40'}`}
                  >
                    {active && <Check size={12} strokeWidth={2.5} className="shrink-0" />}
                    <span className="truncate">{t(active ? 'antigravityAccountCurrent' : 'antigravityUseAccount')}</span>
                  </button>
                  <button
                    type="button"
                    disabled={busy !== undefined || account.status === 'unverified'}
                    onClick={() => startLogin(account.slot)}
                    className="flex h-8 items-center justify-center whitespace-nowrap rounded-lg px-1 text-[11px] text-accent transition active:scale-[0.98] active:bg-accent/10 disabled:opacity-40"
                  >
                    {busy === `login-${account.slot}` ? <BrandSpinner size={12} color="var(--accent)" /> : t('antigravityLogin')}
                  </button>
                </div>
              </div>
              {showLogin && (
                <div className="mt-2 rounded-xl bg-bg-input/60 p-2.5">
                  {authorizationUrl && (
                    <div>
                      <div className="text-[11px] leading-4 text-ink-faint">{t('antigravityLoginUrlHint')}</div>
                      <textarea readOnly rows={3} value={authorizationUrl} onFocus={(event) => event.currentTarget.select()} className="mt-1.5 w-full resize-none rounded-lg border border-line bg-bg-input p-2 font-mono text-[10px] outline-none" />
                      <button type="button" onClick={() => void copyText(authorizationUrl).then((ok) => haptics.notification(ok ? 'success' : 'error'))} className="mt-1 flex h-8 items-center rounded-lg bg-bg-panel px-2 text-[11px] text-ink transition active:scale-[0.98] active:bg-bg-hover">
                        {t('antigravityLoginCopy')}
                      </button>
                    </div>
                  )}
                  <div className="mt-1 text-[11px] leading-4 text-ink-faint">{t(login?.status === 'finishing' ? 'antigravityLoginWaiting' : 'antigravityLoginCodeHint')}</div>
                  {login?.error && <div className="mt-1 text-[11px] text-err">{login.error}</div>}
                  {(!login || login.status === 'starting' || login.status === 'waiting-for-code') && (
                    <div className="mt-2 space-y-2">
                      <input value={authInput} onChange={(event) => setDraft(account.slot, event.target.value)} placeholder={t('antigravityLoginCodePlaceholder')} className="w-full rounded-lg border border-line bg-bg-input px-2.5 py-2 font-mono text-[10px] outline-none" />
                      <button type="button" disabled={busy !== undefined || !authInput.trim()} onClick={() => void call(`submit-${account.slot}`, () => client.call('antigravity.accountAuthSubmit', { slot: account.slot, input: authInput }, 60_000))} className="h-8 w-full rounded-lg bg-accent/12 px-2 text-[11px] text-accent transition active:scale-[0.98] disabled:opacity-40">{t('antigravityLoginSubmit')}</button>
                    </div>
                  )}
                  <button type="button" onClick={() => { setLoginSlot(undefined); void call(`cancel-${account.slot}`, () => client.call('antigravity.accountLoginCancel', { slot: account.slot }, 60_000)); }} className="mt-2 flex h-8 items-center rounded-lg bg-bg-panel px-3 text-[11px] text-ink transition active:scale-[0.98] active:bg-bg-hover">{t('antigravityLoginCancel')}</button>
                </div>
              )}
            </div>
          );
        })}
      </SettingGroup>
      {!pool && !error && <div className="flex justify-center py-3"><BrandSpinner size={14} color="var(--accent)" /></div>}
    </div>
  );
}
