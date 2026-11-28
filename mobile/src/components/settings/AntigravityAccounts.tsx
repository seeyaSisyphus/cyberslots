import { Fragment, useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, Check, Copy, LogOut, MoreHorizontal, Plus, RefreshCw, Trash2, X } from 'lucide-react';

import {
  antigravityAccountQuotaSummary,
  antigravityAccountRowActions,
  antigravityAddedSlot,
  antigravityDisplayQuota,
  antigravityLoginInProgress,
  antigravityLoginModalState,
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
import { Sheet } from '../Sheet';

type AuthDrafts = Partial<Record<AntigravityAccountSlotId, string>>;
type LoginSheetErrors = Partial<Record<AntigravityAccountSlotId, string>>;

function scrollMobileRowIntoView(el: HTMLElement): void {
  const elRect = el.getBoundingClientRect();
  let parent = el.parentElement;
  while (parent && parent !== document.documentElement) {
    const style = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(parent) : undefined;
    const overflowY = style?.overflowY;
    if ((overflowY === 'auto' || overflowY === 'scroll') && parent.scrollHeight > parent.clientHeight) {
      const parentRect = parent.getBoundingClientRect();
      const margin = Math.min(32, Math.floor(parent.clientHeight / 4));
      if (elRect.top < parentRect.top + margin || elRect.bottom > parentRect.bottom - margin) {
        const delta = (elRect.top + elRect.height / 2) - (parentRect.top + parentRect.height / 2);
        const maxTop = Math.max(0, parent.scrollHeight - parent.clientHeight);
        const nextTop = Math.max(0, Math.min(maxTop, parent.scrollTop + delta));
        if (Math.abs(nextTop - parent.scrollTop) >= 1) {
          if (typeof parent.scrollTo === 'function') {
            parent.scrollTo({ top: nextTop, behavior: 'smooth' });
          } else {
            parent.scrollTop = nextTop;
          }
        }
      }
      return;
    }
    parent = parent.parentElement;
  }
}

function scheduleScrollMobileIntoView(el: HTMLElement): (() => void) | undefined {
  const run = (): void => {
    if (el.isConnected) scrollMobileRowIntoView(el);
  };
  if (typeof window.requestAnimationFrame === 'function') {
    const frame = window.requestAnimationFrame(run);
    return () => window.cancelAnimationFrame(frame);
  }
  run();
  return undefined;
}

const CHANNEL_DOT_CLASS: Record<AntigravityQuotaChannel, string> = {
  thirdParty: 'bg-amber-500',
  gemini: 'bg-blue-500',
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

function MobileAntigravityLoginSheet({
  open,
  slot,
  account,
  multiAccount,
  starting,
  busy,
  rpcError,
  sawActiveLogin,
  authInput,
  copied,
  onDraftChange,
  onCopyUrl,
  onSubmit,
  onRetry,
  onCancelLogin,
  onClose,
}: {
  open: boolean;
  slot: AntigravityAccountSlotId | undefined;
  account: AntigravityAccountView | undefined;
  multiAccount: boolean;
  starting: boolean;
  busy: string | undefined;
  rpcError: string | undefined;
  sawActiveLogin: boolean;
  authInput: string;
  copied: boolean;
  onDraftChange: (value: string) => void;
  onCopyUrl: (url: string) => void;
  onSubmit: () => void;
  onRetry: () => void;
  onCancelLogin: () => void;
  onClose: () => void;
}): JSX.Element {
  const t = useT();
  const haptic = useHaptic();
  useBackIntercept(open, onClose, { modal: 'antigravity-login-sheet' });

  const liveModalState =
    slot !== undefined
      ? antigravityLoginModalState(account, { starting, rpcError, sawActiveLogin })
      : undefined;
  const liveAccountLabel =
    slot !== undefined
      ? account?.email ??
        t(multiAccount ? 'antigravityAccountN' : 'antigravityDefaultAccount', { n: slot })
      : '';
  const liveDialogTitle =
    slot !== undefined ? t('antigravityLoginDialogTitle', { account: liveAccountLabel }) : '';

  const snapshotRef = useRef<{
    slot: AntigravityAccountSlotId | undefined;
    account: AntigravityAccountView | undefined;
    modalState: ReturnType<typeof antigravityLoginModalState> | undefined;
    dialogTitle: string;
  }>({
    slot: undefined,
    account: undefined,
    modalState: undefined,
    dialogTitle: '',
  });
  if (open && liveModalState && liveModalState.phase !== 'completed') {
    snapshotRef.current = {
      slot,
      account,
      modalState: liveModalState,
      dialogTitle: liveDialogTitle,
    };
  }
  const view =
    open && liveModalState && liveModalState.phase !== 'completed'
      ? { slot, account, modalState: liveModalState, dialogTitle: liveDialogTitle }
      : snapshotRef.current;

  const modalState = view.modalState;
  const viewSlot = view.slot;
  const authorizationUrl = modalState?.authorizationUrl;
  const submitting = viewSlot !== undefined && busy === `submit-${viewSlot}`;
  const cancelling = viewSlot !== undefined && busy === `cancel-${viewSlot}`;
  const canSubmit = Boolean(modalState?.canEnterCode && authInput.trim() && busy === undefined && !starting);

  return (
    <Sheet open={open} onClose={onClose} dock portal dismissable={false}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={view.dialogTitle || t('antigravityLogin')}
        className="px-5 pt-4 pb-6"
      >
        <div className="flex items-start justify-between gap-3 pb-3">
          <div className="min-w-0 flex-1">
            <h2 className="text-[15px] font-semibold text-ink">{view.dialogTitle}</h2>
            {modalState?.hasActiveLogin && (
              <p className="mt-0.5 text-[11.5px] leading-relaxed text-ink-faint">
                {t('antigravityLoginDialogBgHint')}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={() => {
              haptic.impact('light');
              onClose();
            }}
            aria-label={t('close')}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-bg-panel/80 text-ink-soft transition active:scale-90"
          >
            <X size={15} />
          </button>
        </div>

        <div className="max-h-[64vh] space-y-3 overflow-y-auto scroll-quiet">
          {modalState?.error && (
            <div role="alert" className="rounded-2xl bg-err/10 px-3.5 py-2.5 text-[11.5px] leading-relaxed text-err">
              {modalState.error}
            </div>
          )}

          {modalState?.preparing && (
            <div className="flex items-center gap-2.5 rounded-2xl bg-bg-panel/75 px-3.5 py-3 text-[12px] leading-relaxed text-ink-soft">
              <BrandSpinner size={14} color="var(--accent)" />
              <span>{t('antigravityLoginPreparing')}</span>
            </div>
          )}

          {authorizationUrl && modalState?.phase !== 'error' && (
            <div className="rounded-2xl bg-bg-panel/75 p-3.5">
              <div className="text-[11.5px] leading-relaxed text-ink-soft">{t('antigravityLoginUrlHint')}</div>
              <textarea
                readOnly
                rows={3}
                aria-label={t('antigravityLoginUrlHint')}
                value={authorizationUrl}
                onFocus={(event) => event.currentTarget.select()}
                className="mt-2 w-full resize-none rounded-xl bg-bg px-3 py-2 font-mono text-[11px] text-ink outline-none focus:ring-1 focus:ring-accent/40"
              />
              <button
                type="button"
                onClick={() => onCopyUrl(authorizationUrl)}
                className="mt-2 flex h-8 items-center gap-1.5 rounded-xl bg-bg px-3 text-[11px] font-medium text-ink transition active:scale-[0.98] active:bg-bg-hover"
              >
                {copied ? <Check size={12} className="text-ok" /> : <Copy size={12} className="text-ink-faint" />}
                <span>{t('antigravityLoginCopy')}</span>
              </button>
            </div>
          )}

          {modalState?.canEnterCode && (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                if (canSubmit) onSubmit();
              }}
              className="space-y-2.5"
            >
              <div className="text-[11.5px] leading-relaxed text-ink-soft">{t('antigravityLoginCodeHint')}</div>
              <input
                value={authInput}
                onChange={(event) => onDraftChange(event.target.value)}
                placeholder={t('antigravityLoginCodePlaceholder')}
                className="w-full rounded-xl bg-bg-panel px-3 py-2.5 font-mono text-[11.5px] text-ink outline-none placeholder:text-ink-faint focus:ring-1 focus:ring-accent/50"
              />
              <button
                type="submit"
                disabled={!canSubmit}
                className="flex h-8 w-full items-center justify-center gap-1.5 rounded-xl bg-accent px-3 text-[11.5px] font-semibold text-white shadow-xs transition active:scale-[0.98] active:bg-accent/90 disabled:opacity-40"
              >
                {submitting ? <BrandSpinner size={12} color="#ffffff" /> : t('antigravityLoginSubmit')}
              </button>
            </form>
          )}

          {modalState?.phase === 'finishing' && (
            <div className="flex items-center gap-2.5 rounded-2xl bg-bg-panel/75 px-3.5 py-3 text-[12px] leading-relaxed text-ink-soft">
              <BrandSpinner size={14} color="var(--accent)" />
              <span>{t('antigravityLoginWaiting')}</span>
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            {modalState?.hasActiveLogin ? (
              <button
                type="button"
                disabled={cancelling}
                onClick={() => {
                  haptic.impact('light');
                  onCancelLogin();
                }}
                className="flex h-8 items-center justify-center rounded-xl bg-bg-panel px-3 text-[11px] font-medium text-ink transition active:scale-[0.98] active:bg-bg-hover disabled:opacity-40"
              >
                {cancelling ? <BrandSpinner size={11} color="var(--accent)" /> : t('antigravityLoginCancelAction')}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => {
                    haptic.impact('light');
                    onClose();
                  }}
                  className="flex h-8 items-center justify-center rounded-xl bg-bg-panel px-3 text-[11px] font-medium text-ink transition active:scale-[0.98] active:bg-bg-hover"
                >
                  {t('antigravityLoginCancel')}
                </button>
                <button
                  type="button"
                  disabled={starting}
                  onClick={() => {
                    haptic.impact('light');
                    onRetry();
                  }}
                  className="flex h-8 items-center justify-center rounded-xl bg-accent px-3.5 text-[11px] font-semibold text-white shadow-xs transition active:scale-[0.98] active:bg-accent/90 disabled:opacity-40"
                >
                  {t('antigravityLoginRetry')}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </Sheet>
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
  const [loginSheetOpen, setLoginSheetOpen] = useState(false);
  const [loginStartingSlot, setLoginStartingSlot] = useState<AntigravityAccountSlotId>();
  const [loginSheetErrors, setLoginSheetErrors] = useState<LoginSheetErrors>({});
  const [copiedSlot, setCopiedSlot] = useState<AntigravityAccountSlotId>();
  const [highlightedSlot, setHighlightedSlot] = useState<AntigravityAccountSlotId>();
  const [revealReq, setRevealReq] = useState<{ slot: AntigravityAccountSlotId; seq: number }>();
  const [logoutSlot, setLogoutSlot] = useState<AntigravityAccountSlotId>();
  const [removeSlot, setRemoveSlot] = useState<AntigravityAccountSlotId>();
  const [confirmRevealReq, setConfirmRevealReq] = useState<{
    key: `${'logout' | 'remove'}-${AntigravityAccountSlotId}`;
    seq: number;
  }>();
  const [authDrafts, setAuthDrafts] = useState<AuthDrafts>({});
  const onPoolChangeRef = useRef(onPoolChange);
  onPoolChangeRef.current = onPoolChange;
  const rowRefs = useRef<Map<AntigravityAccountSlotId, HTMLDivElement>>(new Map());
  const confirmRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const revealSeqRef = useRef(0);
  const handledRevealSeqRef = useRef(0);
  const confirmRevealSeqRef = useRef(0);
  const handledConfirmRevealSeqRef = useRef(0);
  const sawActiveLoginSlotsRef = useRef<Set<AntigravityAccountSlotId>>(new Set());
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const requestReveal = useCallback((slot: AntigravityAccountSlotId): void => {
    setHighlightedSlot(slot);
    setRevealReq({ slot, seq: ++revealSeqRef.current });
  }, []);

  const openConfirm = useCallback((kind: 'logout' | 'remove', slot: AntigravityAccountSlotId): void => {
    setLogoutSlot(kind === 'logout' ? slot : undefined);
    setRemoveSlot(kind === 'remove' ? slot : undefined);
    setConfirmRevealReq({ key: `${kind}-${slot}`, seq: ++confirmRevealSeqRef.current });
  }, []);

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
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);

  const call = useCallback(async (key: string, request: () => Promise<AntigravityAccountPoolSnapshot>): Promise<void> => {
    setBusy(key);
    setError(undefined);
    try {
      const next = await request();
      setPool(writeAntigravityPoolCache(client.call, next));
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
      setPool(writeAntigravityPoolCache(client.call, next));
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
    const timer = setTimeout(() => {
      void client
        .call<AntigravityAccountPoolSnapshot>('antigravity.accounts', { refresh: false }, 60_000)
        .then((next) => {
          if (!cancelled) {
            setPool(writeAntigravityPoolCache(client.call, next));
          }
        })
        .catch(() => undefined);
    }, 1500);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [pool]);

  useEffect(() => {
    const active = pool?.accounts.some((account) => account.login && account.login.status !== 'ready' && account.login.status !== 'error');
    if (!active) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async (): Promise<void> => {
      const next = await client.call<AntigravityAccountPoolSnapshot>('antigravity.accounts', { refresh: false }, 60_000).catch(() => undefined);
      if (cancelled) return;
      if (next) {
        setPool(writeAntigravityPoolCache(client.call, next));
      }
      if (next?.accounts.some((account) => account.login && account.login.status !== 'ready' && account.login.status !== 'error')) timer = setTimeout(() => void poll(), 1500);
    };
    timer = setTimeout(() => void poll(), 1500);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [pool]);

  const activeLoginAccount = loginSlot !== undefined
    ? pool?.accounts.find((account) => account.slot === loginSlot)
    : undefined;

  useEffect(() => {
    if (loginSlot === undefined || !activeLoginAccount?.login) return;
    const status = activeLoginAccount.login.status;
    if (status === 'starting' || status === 'waiting-for-code' || status === 'finishing') {
      sawActiveLoginSlotsRef.current.add(loginSlot);
    }
  }, [loginSlot, activeLoginAccount]);

  const activeModalState = loginSheetOpen && loginSlot !== undefined
    ? antigravityLoginModalState(activeLoginAccount, {
        starting: loginStartingSlot === loginSlot,
        rpcError: loginSheetErrors[loginSlot],
        sawActiveLogin: sawActiveLoginSlotsRef.current.has(loginSlot),
      })
    : undefined;

  useEffect(() => {
    if (!loginSheetOpen || loginSlot === undefined || !activeModalState) return;
    if (activeModalState.phase === 'completed') {
      sawActiveLoginSlotsRef.current.delete(loginSlot);
      setAuthDrafts((drafts) => {
        if (!(loginSlot in drafts)) return drafts;
        const next = { ...drafts };
        delete next[loginSlot];
        return next;
      });
      setLoginSheetOpen(false);
      requestReveal(loginSlot);
    }
  }, [loginSheetOpen, loginSlot, activeModalState, requestReveal]);

  useEffect(() => {
    if (!revealReq || revealReq.seq === handledRevealSeqRef.current) return;
    const rowEl = rowRefs.current.get(revealReq.slot);
    if (!rowEl) return;
    handledRevealSeqRef.current = revealReq.seq;
    return scheduleScrollMobileIntoView(rowEl);
  }, [pool, revealReq]);

  useEffect(() => {
    if (!confirmRevealReq || confirmRevealReq.seq === handledConfirmRevealSeqRef.current) return;
    const confirmEl = confirmRefs.current.get(confirmRevealReq.key);
    if (!confirmEl) return;
    handledConfirmRevealSeqRef.current = confirmRevealReq.seq;
    return scheduleScrollMobileIntoView(confirmEl);
  }, [confirmRevealReq]);

  useEffect(() => {
    if (highlightedSlot === undefined) return;
    const timer = setTimeout(() => setHighlightedSlot(undefined), 2000);
    return () => clearTimeout(timer);
  }, [highlightedSlot]);

  const setDraft = (slot: AntigravityAccountSlotId, value: string): void => {
    setAuthDrafts((drafts) => ({ ...drafts, [slot]: value }));
  };

  const clearLoginSheetError = (slot: AntigravityAccountSlotId): void => {
    setLoginSheetErrors((errors) => {
      if (!(slot in errors)) return errors;
      const next = { ...errors };
      delete next[slot];
      return next;
    });
  };

  const clearDraft = (slot: AntigravityAccountSlotId): void => {
    setAuthDrafts((drafts) => {
      if (!(slot in drafts)) return drafts;
      const next = { ...drafts };
      delete next[slot];
      return next;
    });
  };

  const startLogin = (slot: AntigravityAccountSlotId): void => {
    haptic.impact('light');
    setLoginSlot(slot);
    setLoginSheetOpen(true);
    setLogoutSlot(undefined);
    setRemoveSlot(undefined);
    clearDraft(slot);
    clearLoginSheetError(slot);
    sawActiveLoginSlotsRef.current.delete(slot);
    setLoginStartingSlot(slot);
    void client
      .call<AntigravityAccountPoolSnapshot>('antigravity.accountLogin', { slot }, 60_000)
      .then((next) => {
        const synced = writeAntigravityPoolCache(client.call, next);
        setPool(synced);
        const nextAcc = synced.accounts.find((account) => account.slot === slot);
        const status = nextAcc?.login?.status;
        if (status === 'starting' || status === 'waiting-for-code' || status === 'finishing') {
          sawActiveLoginSlotsRef.current.add(slot);
        }
        setLoginStartingSlot((cur) => (cur === slot ? undefined : cur));
      })
      .catch((cause) => {
        const msg = cause instanceof Error ? cause.message : String(cause);
        setLoginSheetErrors((prev) => ({ ...prev, [slot]: msg }));
        setLoginStartingSlot((cur) => (cur === slot ? undefined : cur));
      });
  };

  const resumeLogin = (slot: AntigravityAccountSlotId): void => {
    haptic.impact('light');
    setLoginSlot(slot);
    setLoginSheetOpen(true);
    setLogoutSlot(undefined);
    setRemoveSlot(undefined);
    clearLoginSheetError(slot);
    sawActiveLoginSlotsRef.current.add(slot);
  };

  const submitLogin = (slot: AntigravityAccountSlotId): void => {
    const input = authDrafts[slot] ?? '';
    setBusy(`submit-${slot}`);
    clearLoginSheetError(slot);
    void client
      .call<AntigravityAccountPoolSnapshot>('antigravity.accountAuthSubmit', { slot, input }, 60_000)
      .then((next) => {
        const synced = writeAntigravityPoolCache(client.call, next);
        setPool(synced);
      })
      .catch((cause) => {
        const msg = cause instanceof Error ? cause.message : String(cause);
        setLoginSheetErrors((prev) => ({ ...prev, [slot]: msg }));
      })
      .finally(() => {
        setBusy((cur) => (cur === `submit-${slot}` ? undefined : cur));
      });
  };

  const cancelLogin = (slot: AntigravityAccountSlotId): void => {
    setLoginSheetOpen(false);
    clearLoginSheetError(slot);
    clearDraft(slot);
    sawActiveLoginSlotsRef.current.delete(slot);
    void call(`cancel-${slot}`, () => client.call('antigravity.accountLoginCancel', { slot }, 60_000));
  };

  const closeLoginSheet = (): void => {
    if (loginSlot !== undefined) clearLoginSheetError(loginSlot);
    setLoginSheetOpen(false);
  };

  const handleAddSlot = (): void => {
    haptic.impact('light');
    const prevPool = pool;
    void call('add-slot', async () => {
      const next = await client.call<AntigravityAccountPoolSnapshot>('antigravity.accountAdd', {}, 60_000);
      const added = antigravityAddedSlot(prevPool, next);
      if (added !== undefined) requestReveal(added);
      return next;
    });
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
              onClick={handleAddSlot}
              className="flex h-8 items-center gap-1 whitespace-nowrap rounded-xl border border-line/50 bg-bg-panel/75 px-2.5 text-[11px] font-medium text-ink-soft transition active:scale-[0.95] active:bg-bg-hover active:text-ink disabled:opacity-40"
            >
              <Plus size={13} />
              <span>{t('antigravityAddSlot')}</span>
            </button>
          )}
          <button
            type="button"
            aria-label={t('antigravityRefreshQuotas')}
            disabled={busy !== undefined || batchRefreshing}
            onClick={() => {
              haptic.impact('light');
              void call('refresh', () => client.call('antigravity.accounts', { refresh: true }, 60_000));
            }}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-line/50 bg-bg-panel/75 text-ink-faint transition active:scale-[0.95] active:bg-bg-hover active:text-ink disabled:opacity-40"
          >
            {busy === 'refresh' || batchRefreshing ? <BrandSpinner size={13} color="var(--accent)" /> : <RefreshCw size={14} />}
          </button>
        </div>
      </div>
      {error && <div role="alert" className="mb-2.5 rounded-xl border border-err/20 bg-err/10 px-3 py-2 text-[11px] text-err">{error}</div>}
      {visibleAccounts.length > 0 && (
        <SettingGroup>
          {visibleAccounts.map((account) => {
            const { active, configured, needsLogin, showSelect, showAuthAction, showRemove } = antigravityAccountRowActions(account, pool?.activeSlot, multiAccount);
            const loggingIn = antigravityLoginInProgress(account);
            const startingHere = loginStartingSlot === account.slot;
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
            const showStatusLine = loggingIn || account.status !== 'ready';
            const showSlotBadge = multiAccount && Boolean(account.email);
            const titleText =
              account.email ?? t(multiAccount ? 'antigravityAccountN' : 'antigravityDefaultAccount', { n: account.slot });
            const staleTimeText =
              displayQuota?.stale && displayQuota.quota.queriedAt
                ? t('antigravityQuotaStale', { time: timeAgo(displayQuota.quota.queriedAt, lang) })
                : undefined;
            return (
              <div
                key={account.slot}
                ref={(el) => {
                  if (el) rowRefs.current.set(account.slot, el);
                  else rowRefs.current.delete(account.slot);
                }}
                data-antigravity-slot={account.slot}
                className={`relative px-4 py-3 transition-colors ${
                  active ? 'bg-accent/[0.035]' : ''
                } ${highlightedSlot === account.slot ? 'search-flash' : ''}`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-1 items-center gap-1.5">
                    {showSlotBadge && (
                      <span
                        data-antigravity-slot-badge={account.slot}
                        aria-label={t('antigravityAccountN', { n: account.slot })}
                        className="shrink-0 rounded-md bg-bg-hover/80 px-1.5 py-0.5 text-[10.5px] font-medium leading-[14px] text-ink-soft tabular-nums"
                      >
                        {t('antigravityAccountN', { n: account.slot })}
                      </span>
                    )}
                    <span className="min-w-0 truncate text-[13px] font-semibold leading-snug text-ink">
                      {titleText}
                    </span>
                  </div>
                  {(canRefreshSlot || showSelect || showAuthAction || showRemove) && (
                    <div className="flex shrink-0 items-center justify-end gap-1">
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
                        <span className="inline-flex h-7 items-center gap-1 whitespace-nowrap px-1 text-[11px] font-medium text-accent">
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
                          className="flex h-7 items-center justify-center whitespace-nowrap rounded-lg border border-line/70 bg-bg-panel px-2 text-[11px] font-medium text-ink-soft transition active:scale-[0.98] active:bg-bg-hover disabled:opacity-40"
                        >
                          {t('antigravityUseAccount')}
                        </button>
                      ))}
                      {showAuthAction && (multiAccount && configured && !needsLogin ? (
                        <MobileAccountOverflowMenu
                          disabled={busy !== undefined || account.status === 'unverified'}
                          triggerLabel={t('antigravityAccountActions')}
                          logoutLabel={t('antigravityLogout')}
                          onLogout={() => openConfirm('logout', account.slot)}
                          {...(showRemove ? {
                            removeLabel: t('antigravityRemoveSlot'),
                            onRemove: () => openConfirm('remove', account.slot),
                          } : {})}
                        />
                      ) : (
                        <>
                          <button
                            type="button"
                            disabled={busy !== undefined || account.status === 'unverified'}
                            onClick={() => (loggingIn ? resumeLogin(account.slot) : startLogin(account.slot))}
                            className="flex h-7 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-accent/30 bg-accent/15 px-2.5 text-[11px] font-semibold text-accent transition active:scale-[0.98] active:bg-accent/25 disabled:opacity-40"
                          >
                            {(startingHere || loggingIn) && <BrandSpinner size={12} color="var(--accent)" />}
                            <span>{t(loggingIn || startingHere ? 'antigravityLoginResume' : 'antigravityLogin')}</span>
                          </button>
                          {showRemove && (
                            <button
                              type="button"
                              aria-label={t('antigravityRemoveSlot')}
                              disabled={busy !== undefined}
                              onClick={() => {
                                haptic.impact('light');
                                if (configured) {
                                  openConfirm('remove', account.slot);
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
                {showStatusLine && (
                  <div
                    className={`mt-1 flex items-center gap-1.5 text-[11.5px] leading-normal ${
                      !loggingIn && (account.status === 'restricted' || account.status === 'error') ? 'text-err' : 'text-ink-faint'
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`inline-block h-1.5 w-1.5 shrink-0 self-center rounded-full ${statusDotClass(account)}`}
                    />
                    <span className="truncate">{statusLabel(account)}</span>
                  </div>
                )}
                {(quotaSummary.length > 0 || staleTimeText) && (
                  <div
                    className={`${
                      showStatusLine ? 'mt-1' : 'mt-1.5'
                    } flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-[11px] leading-4 tabular-nums`}
                  >
                    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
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
                    {staleTimeText && (
                      <span data-account-stale className="shrink-0 text-[10.5px] text-ink-faint">
                        {staleTimeText}
                      </span>
                    )}
                  </div>
                )}
                {multiAccount && logoutSlot === account.slot && (
                <div
                  ref={(el) => {
                    const key = `logout-${account.slot}`;
                    if (el) confirmRefs.current.set(key, el);
                    else confirmRefs.current.delete(key);
                  }}
                  data-antigravity-confirm={`logout-${account.slot}`}
                  className="mt-3 rounded-2xl border border-err/20 bg-err/[0.04] p-3.5"
                >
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
                <div
                  ref={(el) => {
                    const key = `remove-${account.slot}`;
                    if (el) confirmRefs.current.set(key, el);
                    else confirmRefs.current.delete(key);
                  }}
                  data-antigravity-confirm={`remove-${account.slot}`}
                  className="mt-3 rounded-2xl border border-err/20 bg-err/[0.04] p-3.5"
                >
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
            </div>
          );
        })}
        </SettingGroup>
      )}
      {!pool && !error && <div className="flex justify-center py-4"><BrandSpinner size={14} color="var(--accent)" /></div>}

      <MobileAntigravityLoginSheet
        open={loginSheetOpen && loginSlot !== undefined && activeModalState?.phase !== 'completed'}
        slot={loginSlot}
        account={activeLoginAccount}
        multiAccount={multiAccount}
        starting={loginSlot !== undefined && loginStartingSlot === loginSlot}
        busy={busy}
        rpcError={loginSlot !== undefined ? loginSheetErrors[loginSlot] : undefined}
        sawActiveLogin={loginSlot !== undefined && sawActiveLoginSlotsRef.current.has(loginSlot)}
        authInput={loginSlot !== undefined ? (authDrafts[loginSlot] ?? '') : ''}
        copied={loginSlot !== undefined && copiedSlot === loginSlot}
        onDraftChange={(value) => {
          if (loginSlot === undefined) return;
          clearLoginSheetError(loginSlot);
          setDraft(loginSlot, value);
        }}
        onCopyUrl={(authorizationUrl) => {
          if (loginSlot === undefined) return;
          const targetSlot = loginSlot;
          void copyText(authorizationUrl).then((ok) => {
            haptics.notification(ok ? 'success' : 'error');
            if (ok) {
              setCopiedSlot(targetSlot);
              if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
              copyTimerRef.current = setTimeout(() => {
                setCopiedSlot((cur) => (cur === targetSlot ? undefined : cur));
              }, 2000);
            }
          });
        }}
        onSubmit={() => {
          if (loginSlot !== undefined) submitLogin(loginSlot);
        }}
        onRetry={() => {
          if (loginSlot !== undefined) startLogin(loginSlot);
        }}
        onCancelLogin={() => {
          if (loginSlot !== undefined) cancelLogin(loginSlot);
        }}
        onClose={closeLoginSheet}
      />
    </div>
  );
}
