import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy, LogOut, MoreHorizontal, Plus, RefreshCw, Trash2, X } from 'lucide-react';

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
import { timeAgo } from '@shared/format';

import { useEscClose } from '../hooks/useEscClose';
import { useMenuAnimation } from '../hooks/useMenuAnimation';
import { useT } from '../i18n';
import { copyText } from '../lib/clipboard';
import { useChatStore } from '../store/chatStore';
import { showToast } from '../store/toastStore';
import { BrandSpinner } from './brand';
import DialogFrame from './DialogFrame';
import PopoverSurface from './PopoverSurface';
import { SettingGroup } from './SettingRow';
import { Tip } from './Tip';
import {
  readDesktopAntigravityPool,
  subscribeDesktopAntigravityPool,
  writeDesktopAntigravityPool,
} from './UsageQuota';

type AuthDrafts = Partial<Record<AntigravityAccountSlotId, string>>;
type LoginModalErrors = Partial<Record<AntigravityAccountSlotId, string>>;

function scrollElementIntoScrollableAncestors(el: HTMLElement): void {
  const elRect = el.getBoundingClientRect();
  let pendingShiftY = 0;
  let parent = el.parentElement;
  while (parent && parent !== document.documentElement) {
    const style = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(parent) : undefined;
    const overflowY = style?.overflowY;
    const isScrollable = overflowY === 'auto' || overflowY === 'scroll';
    if (isScrollable && parent.scrollHeight > parent.clientHeight) {
      const parentRect = parent.getBoundingClientRect();
      const topInParent = elRect.top - pendingShiftY;
      const bottomInParent = elRect.bottom - pendingShiftY;
      const margin = Math.min(28, Math.floor(parent.clientHeight / 4));
      if (topInParent < parentRect.top + margin || bottomInParent > parentRect.bottom - margin) {
        const currentCenter = (topInParent + bottomInParent) / 2;
        const targetCenter = parentRect.top + parentRect.height / 2;
        const maxTop = Math.max(0, parent.scrollHeight - parent.clientHeight);
        const nextTop = Math.max(0, Math.min(maxTop, parent.scrollTop + (currentCenter - targetCenter)));
        const actualDelta = nextTop - parent.scrollTop;
        if (Math.abs(actualDelta) >= 1) {
          if (typeof parent.scrollTo === 'function') {
            parent.scrollTo({ top: nextTop, behavior: 'smooth' });
          } else {
            parent.scrollTop = nextTop;
          }
          pendingShiftY += actualDelta;
        }
      }
    }
    parent = parent.parentElement;
  }
}

function scheduleScrollIntoScrollableAncestors(el: HTMLElement): (() => void) | undefined {
  const run = (): void => {
    if (el.isConnected) scrollElementIntoScrollableAncestors(el);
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

function DesktopAntigravityLoginDialog({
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
  const view = open && liveModalState && liveModalState.phase !== 'completed'
    ? { slot, account, modalState: liveModalState, dialogTitle: liveDialogTitle }
    : snapshotRef.current;

  const modalState = view.modalState;
  const viewSlot = view.slot;
  const authorizationUrl = modalState?.authorizationUrl;
  const submitting = viewSlot !== undefined && busy === `submit-${viewSlot}`;
  const cancelling = viewSlot !== undefined && busy === `cancel-${viewSlot}`;
  const canSubmit = Boolean(modalState?.canEnterCode && authInput.trim() && busy === undefined && !starting);

  return (
    <DialogFrame
      open={open}
      onClose={onClose}
      z="z-50"
      closeOnBackdrop={false}
      ariaLabel={view.dialogTitle || t('antigravityLogin')}
      className="w-[460px] max-w-[calc(100vw-2rem)] rounded-modal border border-line bg-bg p-5 shadow-2xl"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="text-[13.5px] font-semibold text-ink">{view.dialogTitle}</h3>
          {modalState?.hasActiveLogin && (
            <p className="mt-0.5 text-[11px] leading-4 text-ink-faint">
              {t('antigravityLoginDialogBgHint')}
            </p>
          )}
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('close')}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
        >
          <X size={14} />
        </button>
      </div>

      <div className="mt-3.5 space-y-3">
        {modalState?.error && (
          <div role="alert" className="rounded-xl border border-err/25 bg-err/[0.06] px-3 py-2 text-[11px] leading-4 text-err">
            {modalState.error}
          </div>
        )}

        {modalState?.preparing && (
          <div className="flex items-center gap-2 rounded-xl border border-line/70 bg-bg-panel/70 px-3 py-2.5 text-[11.5px] leading-4 text-ink-soft">
            <BrandSpinner size={13} color="var(--accent)" />
            <span>{t('antigravityLoginPreparing')}</span>
          </div>
        )}

        {authorizationUrl && modalState?.phase !== 'error' && (
          <div className="rounded-xl border border-line/70 bg-bg-panel/60 p-3">
            <div className="mb-1.5 text-[11px] leading-4 text-ink-soft">{t('antigravityLoginUrlHint')}</div>
            <div className="flex items-center gap-1.5">
              <input
                type="text"
                readOnly
                aria-label={t('antigravityLoginUrlHint')}
                value={authorizationUrl}
                onFocus={(event) => event.currentTarget.select()}
                className="h-8 min-w-0 flex-1 rounded-lg border border-line bg-bg-input px-2.5 font-mono text-[10.5px] text-ink outline-none focus:border-accent"
              />
              <button
                type="button"
                onClick={() => onCopyUrl(authorizationUrl)}
                className="flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg bg-bg-panel px-2.5 text-[11px] font-medium text-ink transition hover:bg-bg-hover active:scale-[0.98]"
              >
                {copied ? <Check size={12} className="text-ok" /> : <Copy size={12} className="text-ink-faint" />}
                <span>{t('antigravityLoginCopy')}</span>
              </button>
            </div>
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
            <div>
              <div className="mb-1.5 text-[11px] leading-4 text-ink-faint">{t('antigravityLoginCodeHint')}</div>
              <input
                data-autofocus
                value={authInput}
                onChange={(event) => onDraftChange(event.target.value)}
                placeholder={t('antigravityLoginCodePlaceholder')}
                className="h-8 w-full rounded-lg border border-line bg-bg-input px-2.5 font-mono text-[11px] text-ink outline-none placeholder:text-ink-faint focus:border-accent"
              />
            </div>
            <div className="flex items-center justify-between gap-2 pt-0.5">
              <button
                type="button"
                disabled={cancelling}
                onClick={onCancelLogin}
                className="flex h-8 items-center gap-1.5 rounded-lg bg-bg-panel px-3 text-[11.5px] font-medium text-ink transition hover:bg-bg-hover active:scale-[0.98] disabled:opacity-40"
              >
                {cancelling ? <BrandSpinner size={11} color="var(--accent)" /> : t('antigravityLoginCancelAction')}
              </button>
              <button
                type="submit"
                disabled={!canSubmit}
                className="flex h-8 items-center gap-1.5 rounded-lg bg-accent px-3.5 text-[11.5px] font-medium text-white shadow-xs transition hover:bg-accent/90 active:scale-[0.98] disabled:opacity-40"
              >
                {submitting ? <BrandSpinner size={11} color="#ffffff" /> : t('antigravityLoginSubmit')}
              </button>
            </div>
          </form>
        )}

        {modalState?.phase === 'finishing' && (
          <div className="space-y-3">
            <div className="flex items-center gap-2 rounded-xl border border-line/70 bg-bg-panel/70 px-3 py-2.5 text-[11.5px] leading-4 text-ink-soft">
              <BrandSpinner size={13} color="var(--accent)" />
              <span>{t('antigravityLoginWaiting')}</span>
            </div>
            <div className="flex justify-end">
              <button
                type="button"
                disabled={cancelling}
                onClick={onCancelLogin}
                className="flex h-8 items-center gap-1.5 rounded-lg bg-bg-panel px-3 text-[11.5px] font-medium text-ink transition hover:bg-bg-hover active:scale-[0.98] disabled:opacity-40"
              >
                {cancelling ? <BrandSpinner size={11} color="var(--accent)" /> : t('antigravityLoginCancelAction')}
              </button>
            </div>
          </div>
        )}

        {modalState?.phase === 'preparing' && (
          <div className="flex justify-end">
            <button
              type="button"
              disabled={cancelling}
              onClick={onCancelLogin}
              className="flex h-8 items-center gap-1.5 rounded-lg bg-bg-panel px-3 text-[11.5px] font-medium text-ink transition hover:bg-bg-hover active:scale-[0.98] disabled:opacity-40"
            >
              {cancelling ? <BrandSpinner size={11} color="var(--accent)" /> : t('antigravityLoginCancelAction')}
            </button>
          </div>
        )}

        {modalState?.phase === 'error' && (
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              className="flex h-8 items-center rounded-lg bg-bg-panel px-3 text-[11.5px] font-medium text-ink transition hover:bg-bg-hover active:scale-[0.98]"
            >
              {t('antigravityLoginCancel')}
            </button>
            <button
              type="button"
              disabled={starting}
              onClick={onRetry}
              className="flex h-8 items-center gap-1.5 rounded-lg bg-accent px-3.5 text-[11.5px] font-medium text-white shadow-xs transition hover:bg-accent/90 active:scale-[0.98] disabled:opacity-40"
            >
              {t('antigravityLoginRetry')}
            </button>
          </div>
        )}
      </div>
    </DialogFrame>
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
  const [loginModalOpen, setLoginModalOpen] = useState(false);
  const [loginStartingSlot, setLoginStartingSlot] = useState<AntigravityAccountSlotId>();
  const [loginModalErrors, setLoginModalErrors] = useState<LoginModalErrors>({});
  const [copiedSlot, setCopiedSlot] = useState<AntigravityAccountSlotId>();
  const [highlightedSlot, setHighlightedSlot] = useState<AntigravityAccountSlotId>();
  const [revealReq, setRevealReq] = useState<{ slot: AntigravityAccountSlotId; seq: number }>();
  const [logoutSlot, setLogoutSlot] = useState<AntigravityAccountSlotId>();
  const [removeSlot, setRemoveSlot] = useState<AntigravityAccountSlotId>();
  const [confirmRevealReq, setConfirmRevealReq] = useState<{
    key: `${'logout' | 'remove'}-${AntigravityAccountSlotId}`;
    seq: number;
  }>();
  const [menuSlot, setMenuSlot] = useState<AntigravityAccountSlotId>();
  const [authDrafts, setAuthDrafts] = useState<AuthDrafts>({});
  const api = window.cyberslots;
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
    setMenuSlot(undefined);
    setLogoutSlot(kind === 'logout' ? slot : undefined);
    setRemoveSlot(kind === 'remove' ? slot : undefined);
    setConfirmRevealReq({ key: `${kind}-${slot}`, seq: ++confirmRevealSeqRef.current });
  }, []);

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
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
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

  const activeModalState = loginModalOpen && loginSlot !== undefined
    ? antigravityLoginModalState(activeLoginAccount, {
        starting: loginStartingSlot === loginSlot,
        rpcError: loginModalErrors[loginSlot],
        sawActiveLogin: sawActiveLoginSlotsRef.current.has(loginSlot),
      })
    : undefined;

  useEffect(() => {
    if (!loginModalOpen || loginSlot === undefined || !activeModalState) return;
    if (activeModalState.phase === 'completed') {
      sawActiveLoginSlotsRef.current.delete(loginSlot);
      setAuthDrafts((drafts) => {
        if (!(loginSlot in drafts)) return drafts;
        const next = { ...drafts };
        delete next[loginSlot];
        return next;
      });
      setLoginModalOpen(false);
      requestReveal(loginSlot);
    }
  }, [loginModalOpen, loginSlot, activeModalState, requestReveal]);

  useEffect(() => {
    if (!revealReq || revealReq.seq === handledRevealSeqRef.current) return;
    const rowEl = rowRefs.current.get(revealReq.slot);
    if (!rowEl) return;
    handledRevealSeqRef.current = revealReq.seq;
    return scheduleScrollIntoScrollableAncestors(rowEl);
  }, [pool, revealReq]);

  useEffect(() => {
    if (!confirmRevealReq || confirmRevealReq.seq === handledConfirmRevealSeqRef.current) return;
    const confirmEl = confirmRefs.current.get(confirmRevealReq.key);
    if (!confirmEl) return;
    handledConfirmRevealSeqRef.current = confirmRevealReq.seq;
    return scheduleScrollIntoScrollableAncestors(confirmEl);
  }, [confirmRevealReq]);

  useEffect(() => {
    if (highlightedSlot === undefined) return;
    const timer = setTimeout(() => setHighlightedSlot(undefined), 2000);
    return () => clearTimeout(timer);
  }, [highlightedSlot]);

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

  const clearLoginModalError = (slot: AntigravityAccountSlotId): void => {
    setLoginModalErrors((errors) => {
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
    setLoginSlot(slot);
    setLoginModalOpen(true);
    setLogoutSlot(undefined);
    setRemoveSlot(undefined);
    setMenuSlot(undefined);
    clearDraft(slot);
    clearLoginModalError(slot);
    sawActiveLoginSlotsRef.current.delete(slot);
    setLoginStartingSlot(slot);
    void api
      .antigravityAccountLogin(slot)
      .then((next) => {
        const synced = writeDesktopAntigravityPool(next);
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
        setLoginModalErrors((prev) => ({ ...prev, [slot]: msg }));
        setLoginStartingSlot((cur) => (cur === slot ? undefined : cur));
      });
  };

  const resumeLogin = (slot: AntigravityAccountSlotId): void => {
    setLoginSlot(slot);
    setLoginModalOpen(true);
    setLogoutSlot(undefined);
    setRemoveSlot(undefined);
    setMenuSlot(undefined);
    clearLoginModalError(slot);
    sawActiveLoginSlotsRef.current.add(slot);
  };

  const submitLogin = (slot: AntigravityAccountSlotId): void => {
    const input = authDrafts[slot] ?? '';
    setBusy(`submit-${slot}`);
    clearLoginModalError(slot);
    void api
      .antigravityAccountAuthSubmit(slot, input)
      .then((next) => {
        const synced = writeDesktopAntigravityPool(next);
        setPool(synced);
      })
      .catch((cause) => {
        const msg = cause instanceof Error ? cause.message : String(cause);
        setLoginModalErrors((prev) => ({ ...prev, [slot]: msg }));
      })
      .finally(() => {
        setBusy((cur) => (cur === `submit-${slot}` ? undefined : cur));
      });
  };

  const cancelLogin = (slot: AntigravityAccountSlotId): void => {
    setLoginModalOpen(false);
    clearLoginModalError(slot);
    clearDraft(slot);
    sawActiveLoginSlotsRef.current.delete(slot);
    void perform(`cancel-${slot}`, () => api.antigravityAccountLoginCancel(slot));
  };

  const closeLoginModal = (): void => {
    if (loginSlot !== undefined) clearLoginModalError(loginSlot);
    setLoginModalOpen(false);
  };

  const handleAddSlot = (): void => {
    const prevPool = pool;
    void perform('add-slot', async () => {
      const next = await api.antigravityAccountAdd();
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
              onClick={handleAddSlot}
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
        <SettingGroup className={visibleAccounts.length > 6 ? 'max-h-[420px] overflow-y-auto overscroll-contain scroll-quiet' : ''}>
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
              typeof api.antigravityAccountRefresh === 'function' &&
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
                className={`px-4 py-2.5 transition-colors ${active ? 'bg-accent/[0.035]' : ''} ${highlightedSlot === account.slot ? 'search-flash' : ''}`}
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="flex min-w-0 flex-1 items-center gap-1.5">
                    {showSlotBadge && (
                      <span
                        data-antigravity-slot-badge={account.slot}
                        aria-label={t('antigravityAccountN', { n: account.slot })}
                        className="shrink-0 rounded-md bg-bg-hover/80 px-1.5 py-0.5 text-[10px] font-medium leading-[14px] text-ink-soft tabular-nums"
                      >
                        {t('antigravityAccountN', { n: account.slot })}
                      </span>
                    )}
                    <Tip content={account.email} side="bottom" align="start" onlyOverflow disabled={!account.email}>
                      <span className="min-w-0 truncate text-[12px] font-medium leading-4 text-ink">
                        {titleText}
                      </span>
                    </Tip>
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
                            className="flex h-7 items-center justify-center gap-1 whitespace-nowrap rounded-md px-2 text-[11px] text-accent transition active:scale-[0.98] enabled:hover:bg-accent/10 disabled:opacity-40"
                          >
                            {(startingHere || loggingIn) && <BrandSpinner size={11} color="var(--accent)" />}
                            <span>{t(loggingIn || startingHere ? 'antigravityLoginResume' : 'antigravityLogin')}</span>
                          </button>
                          {showRemove && (
                            <Tip content={t('antigravityRemoveSlot')} side="bottom" disabled={busy !== undefined}>
                              <button
                                type="button"
                                aria-label={t('antigravityRemoveSlot')}
                                disabled={busy !== undefined}
                                onClick={() => {
                                  if (configured) {
                                    openConfirm('remove', account.slot);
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
                {showStatusLine && (
                  <div className={`mt-1 flex items-center gap-1.5 text-[10.5px] leading-4 ${!loggingIn && (account.status === 'restricted' || account.status === 'error') ? 'text-err' : 'text-ink-faint'}`}>
                    <span aria-hidden="true" className={`inline-block h-1.5 w-1.5 shrink-0 self-center rounded-full ${statusDotClass(account)}`} />
                    <span className="truncate">{statusLabel(account)}</span>
                  </div>
                )}
                {(quotaSummary.length > 0 || staleTimeText) && (
                  <div className={`${showStatusLine ? 'mt-1' : 'mt-1.5'} flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-[11px] leading-4 tabular-nums`}>
                    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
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
                    {staleTimeText && (
                      <Tip content={t('antigravityQuotaStaleHint')} side="bottom">
                        <span data-account-stale className="shrink-0 text-[10.5px] text-ink-faint">
                          {staleTimeText}
                        </span>
                      </Tip>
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
                  className="mt-2 rounded-lg border border-line/70 bg-bg-input/50 p-2"
                >
                  <div className="text-[10px] leading-4 text-ink-faint">{t('antigravityLogoutConfirmBody')}</div>
                  <div className="mt-1.5 flex items-center justify-end gap-1.5">
                    <button type="button" onClick={() => setLogoutSlot(undefined)} className="flex h-7 items-center rounded-md bg-bg-panel px-2 text-[11px] text-ink transition hover:bg-bg-hover active:scale-[0.98]">{t('antigravityLoginCancel')}</button>
                    <button type="button" disabled={busy !== undefined} onClick={() => void perform(`logout-${account.slot}`, async () => { const next = await api.antigravityAccountLogout(account.slot); setLogoutSlot(undefined); return next; })} className="flex h-7 items-center rounded-md bg-err/12 px-2 text-[11px] text-err transition active:scale-[0.98] disabled:opacity-40">{t('antigravityLogoutConfirm')}</button>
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
                  className="mt-2 rounded-lg border border-err/25 bg-err/[0.04] p-2"
                >
                  <div className="text-[10px] leading-4 text-ink-faint">{t('antigravityRemoveSlotConfirmBody')}</div>
                  <div className="mt-1.5 flex items-center justify-end gap-1.5">
                    <button type="button" onClick={() => setRemoveSlot(undefined)} className="flex h-7 items-center rounded-md bg-bg-panel px-2 text-[11px] text-ink transition hover:bg-bg-hover active:scale-[0.98]">{t('antigravityLoginCancel')}</button>
                    <button type="button" disabled={busy !== undefined} onClick={() => void perform(`remove-${account.slot}`, async () => { const next = await api.antigravityAccountRemove(account.slot); setRemoveSlot(undefined); return next; })} className="flex h-7 items-center rounded-md bg-err/12 px-2 text-[11px] text-err transition active:scale-[0.98] disabled:opacity-40">{t('antigravityRemoveSlotConfirm')}</button>
                  </div>
                </div>
              )}
            </div>
            );
          })}
        </SettingGroup>
      )}
      {!pool && !error && <div className="py-3 text-[11px] text-ink-faint"><BrandSpinner size={12} color="var(--accent)" /></div>}

      <DesktopAntigravityLoginDialog
        open={loginModalOpen && loginSlot !== undefined && activeModalState?.phase !== 'completed'}
        slot={loginSlot}
        account={activeLoginAccount}
        multiAccount={multiAccount}
        starting={loginSlot !== undefined && loginStartingSlot === loginSlot}
        busy={busy}
        rpcError={loginSlot !== undefined ? loginModalErrors[loginSlot] : undefined}
        sawActiveLogin={loginSlot !== undefined && sawActiveLoginSlotsRef.current.has(loginSlot)}
        authInput={loginSlot !== undefined ? (authDrafts[loginSlot] ?? '') : ''}
        copied={loginSlot !== undefined && copiedSlot === loginSlot}
        onDraftChange={(value) => {
          if (loginSlot === undefined) return;
          clearLoginModalError(loginSlot);
          setDraft(loginSlot, value);
        }}
        onCopyUrl={(authorizationUrl) => {
          if (loginSlot === undefined) return;
          const targetSlot = loginSlot;
          void copyText(authorizationUrl).then((ok) => {
            showToast({ message: t(ok ? 'antigravityCopied' : 'antigravityCopyFailed'), kind: ok ? 'success' : 'error' });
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
        onClose={closeLoginModal}
      />
    </section>
  );
}
