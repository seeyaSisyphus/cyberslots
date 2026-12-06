import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, RefreshCw, Users } from 'lucide-react';

import {
  ANTIGRAVITY_DISABLED_REASON_I18N,
  ANTIGRAVITY_TONE_TEXT_CLASS,
  antigravityAccountChannelBadge,
  antigravityAccountPoolSupported,
  antigravityChannelBadgeWindows,
  antigravityChannelForModel,
  antigravityMultiAccountSupported,
  antigravityRefreshableAccount,
  antigravityResolvedSessionSlot,
  antigravitySessionInspectOptions,
  antigravityVisibleAccounts,
  formatAntigravityAccountEmail,
  type AntigravityAccountPoolSnapshot,
  type AntigravityAccountSlotId,
  type AntigravitySessionSwitchOption,
} from '@shared/antigravity';
import { computeCenteredScrollTop } from '@shared/scrollReveal';
import type { SessionMeta } from '@shared/types';

import { useT, type MsgKey } from '../../i18n';
import { findAntigravityModelMetadata } from '../../store/antigravityCatalogLoader';
import { useChatStore } from '../../store/chatStore';
import { BrandSpinner } from '../brand';
import { QuotaChannelSummary } from '../QuotaChannelSummary';
import { Tip } from '../Tip';
import {
  readDesktopAntigravityPool,
  subscribeDesktopAntigravityPool,
  writeDesktopAntigravityPool,
} from '../UsageQuota';

const STATUS_DOT_CLASS: Record<AntigravitySessionSwitchOption['status'], string> = {
  ready: 'bg-ok',
  restricted: 'bg-err',
  'auth-required': 'bg-err',
  unverified: 'bg-err',
  error: 'bg-warn',
  unknown: 'bg-warn',
};

const DISABLED_REASON_KEY: Partial<Record<NonNullable<AntigravitySessionSwitchOption['disabledReason']>, MsgKey>> =
  ANTIGRAVITY_DISABLED_REASON_I18N;

export function useAntigravityMenuPool(
  enabled: boolean,
  menuOpen: boolean,
  prioritySlot?: AntigravityAccountSlotId,
  sessionId?: string,
): {
  pool: AntigravityAccountPoolSnapshot | undefined;
  refreshing: boolean;
  refresh: (force?: boolean) => Promise<void>;
  switching: boolean;
  switchingLabel: string | undefined;
} {
  const t = useT();
  const [pool, setPool] = useState<AntigravityAccountPoolSnapshot | undefined>(() =>
    enabled ? readDesktopAntigravityPool() : undefined,
  );
  const [fetching, setFetching] = useState(false);
  const switchingSlot = useChatStore((s) =>
    enabled && sessionId ? s.antigravityAccountSwitching?.[sessionId] : undefined,
  );

  useEffect(() => {
    if (!enabled) return undefined;
    const cached = readDesktopAntigravityPool();
    if (cached) setPool(cached);
    return subscribeDesktopAntigravityPool(setPool);
  }, [enabled]);

  const load = useCallback(
    async (force = false): Promise<void> => {
      const fn = window.cyberslots?.antigravityAccountsGet;
      if (typeof fn !== 'function') return;
      setFetching(true);
      try {
        const next = await (prioritySlot !== undefined ? fn(force, prioritySlot) : fn(force));
        if (next && Array.isArray(next.accounts)) {
          setPool(writeDesktopAntigravityPool(next));
        }
      } catch {
        /* 静默失败，不阻断 + 菜单其他入口 */
      } finally {
        setFetching(false);
      }
    },
    [prioritySlot],
  );

  useEffect(() => {
    if (!enabled || !menuOpen) return;
    void load(false);
  }, [enabled, menuOpen, load]);

  useEffect(() => {
    if (!enabled || !menuOpen || !pool?.refreshing) return;
    const fn = window.cyberslots?.antigravityAccountsGet;
    if (typeof fn !== 'function') return;
    let cancelled = false;
    const timer = setTimeout(() => {
      const call = prioritySlot !== undefined ? fn(false, prioritySlot) : fn(false);
      void call
        .then((next) => {
          if (!cancelled && next && Array.isArray(next.accounts)) {
            setPool(writeDesktopAntigravityPool(next));
          }
        })
        .catch(() => undefined);
    }, 1500);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [enabled, menuOpen, pool, prioritySlot]);

  return {
    pool,
    refreshing: fetching || (pool?.refreshing === true && pool.refreshingScope !== 'single'),
    refresh: load,
    switching: switchingSlot !== undefined,
    switchingLabel:
      switchingSlot !== undefined ? t('antigravitySessionSwitchInProgress', { n: switchingSlot }) : undefined,
  };
}

export function AntigravityAddMenuRow({
  meta,
  pool,
  onOpenAccounts,
}: {
  meta: SessionMeta | undefined;
  pool: AntigravityAccountPoolSnapshot | undefined;
  onOpenAccounts: () => void;
}): JSX.Element | null {
  const t = useT();
  const switchingSlot = useChatStore((s) => (meta?.id ? s.antigravityAccountSwitching?.[meta.id] : undefined));
  const currentModelId = useChatStore((s) => (meta ? s.ui[meta.id]?.models.current : undefined)) || meta?.modelId;
  if (!meta || !antigravityAccountPoolSupported(meta.engine) || !pool || pool.cliMissing) {
    return null;
  }
  const visibleAccounts = antigravityVisibleAccounts(pool);
  if (visibleAccounts.length === 0) return null;
  const multiAccount = antigravityMultiAccountSupported(pool);
  const activeSlot = antigravityResolvedSessionSlot(pool, meta.antigravityAccountSlot);
  const badge = antigravityAccountChannelBadge(pool, activeSlot, currentModelId);
  const pillTip = badge?.windows?.length
    ? badge.windows.map((w) => `${t(w.window === '5h' ? 'usageQuota5h' : 'usageQuota7d')} ${w.percent}%`).join(' · ')
    : '';
  return (
    <button
      type="button"
      onClick={onOpenAccounts}
      className="flex w-full items-center justify-between gap-2 whitespace-nowrap px-3 py-1.5 text-left text-ui text-ink transition hover:bg-bg-hover"
    >
      <span className="flex min-w-0 items-center gap-2">
        <Users size={13} className="shrink-0 text-ink-faint" />
        <span className="truncate">
          {t(multiAccount ? 'antigravitySessionSwitchMenu' : 'antigravitySingleAccountTitle')}
        </span>
      </span>
      <span className="flex shrink-0 items-center gap-1 text-[11px] text-ink-faint">
        {switchingSlot !== undefined ? (
          <>
            <BrandSpinner size={11} color="var(--accent)" />
            <span className="activity-text" data-text={t('antigravitySessionSwitchSwitching')}>
              {t('antigravitySessionSwitchSwitching')}
            </span>
          </>
        ) : (
          <Tip content={pillTip} side="top" disabled={!pillTip}>
            <span className="inline-flex items-center gap-1 rounded-full border border-line/60 bg-bg-panel px-2 py-0.5 text-[10.5px] font-medium tabular-nums text-ink-soft">
              <span>
                {multiAccount ? t('antigravityAccountN', { n: activeSlot }) : t('antigravityDefaultAccount')}
              </span>
              {badge && (
                <>
                  <span className="text-ink-faint/60">·</span>
                  <span data-account-pill-quota>
                    {antigravityChannelBadgeWindows(badge).map((win, idx) => (
                      <Fragment key={win.window}>
                        {idx > 0 && <span className="text-ink-faint/60">/</span>}
                        <span className={ANTIGRAVITY_TONE_TEXT_CLASS[win.tone]}>{win.percent}%</span>
                      </Fragment>
                    ))}
                  </span>
                </>
              )}
            </span>
          </Tip>
        )}
        <ChevronRight size={12} />
      </span>
    </button>
  );
}

export function AntigravityAccountSubmenu({
  sessionId,
  meta,
  pool,
  refreshing,
  onRefresh,
  onBack,
  onClose,
}: {
  sessionId: string;
  meta: SessionMeta | undefined;
  pool: AntigravityAccountPoolSnapshot | undefined;
  refreshing: boolean;
  onRefresh: () => Promise<void>;
  onBack: () => void;
  onClose: () => void;
}): JSX.Element | null {
  const t = useT();
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  const switchingSlot = useChatStore((s) => s.antigravityAccountSwitching?.[sessionId]);
  const switchSessionAccount = useChatStore((s) => s.switchAntigravityAccount);
  const [pendingSlotRefresh, setPendingSlotRefresh] = useState<AntigravityAccountSlotId | undefined>(undefined);
  const currentModelId = useChatStore((s) => s.ui[sessionId]?.models.current) || meta?.modelId;
  const currentModelDisplayName = useChatStore((s) =>
    findAntigravityModelMetadata(s, meta?.antigravityAccountSlot, currentModelId)?.displayName,
  );
  const busy = useChatStore((s) => {
    const m = s.sessions.find((item) => item.id === sessionId);
    return (
      m?.status === 'running' ||
      m?.status === 'awaiting' ||
      m?.status === 'starting' ||
      !!s.sending[sessionId] ||
      !!s.dispatching[sessionId]
    );
  });
  const wasSwitchingRef = useRef<AntigravityAccountSlotId | undefined>(switchingSlot);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const listRef = useRef<HTMLDivElement>(null);
  const currentRowRef = useRef<HTMLDivElement>(null);
  const locatedRef = useRef(false);
  const prevSlotRef = useRef(meta?.antigravityAccountSlot);
  if (prevSlotRef.current !== meta?.antigravityAccountSlot) {
    prevSlotRef.current = meta?.antigravityAccountSlot;
    locatedRef.current = false;
  }

  useEffect(() => {
    const prev = wasSwitchingRef.current;
    wasSwitchingRef.current = switchingSlot;
    if (prev !== undefined && switchingSlot === undefined && meta?.antigravityAccountSlot === prev) {
      onCloseRef.current();
    }
  }, [switchingSlot, meta?.antigravityAccountSlot]);

  const supported = Boolean(meta && antigravityAccountPoolSupported(meta.engine));
  const options = useMemo(
    () =>
      supported && meta
        ? antigravitySessionInspectOptions(pool, meta.antigravityAccountSlot, currentModelId, {
            modelDisplayName: currentModelDisplayName,
          })
        : [],
    [supported, pool, meta, currentModelId, currentModelDisplayName],
  );

  // 打开子菜单后仅首次定位：只改列表容器 scrollTop 把当前账号移入视窗中央（不用 scrollIntoView）。
  // 需按容器实际缩放比例反算 .pop-in 动画初帧 scale(.96) 下的未缩放几何坐标。
  useLayoutEffect(() => {
    if (!supported || locatedRef.current) return;
    const scroller = listRef.current;
    const target = currentRowRef.current;
    if (!scroller || !target || scroller.clientHeight <= 0) return;
    const sRect = scroller.getBoundingClientRect();
    const tRect = target.getBoundingClientRect();
    const scale = sRect.height > 0 ? sRect.height / scroller.clientHeight : 1;
    scroller.scrollTop = computeCenteredScrollTop({
      scrollTop: scroller.scrollTop,
      containerTop: sRect.top / scale,
      containerHeight: scroller.clientHeight,
      scrollHeight: scroller.scrollHeight,
      targetTop: tRect.top / scale,
      targetHeight: tRect.height / scale,
    });
    locatedRef.current = true;
  }, [supported, options, meta?.antigravityAccountSlot]);

  if (!supported || !meta) return null;
  const multiAccount = antigravityMultiAccountSupported(pool);
  const activeChannel = currentModelId ? antigravityChannelForModel(currentModelId) : 'unknown';
  const refreshingSlots = new Set(pool?.refreshingSlots ?? []);
  const canRefreshSlot = typeof window.cyberslots?.antigravityAccountRefresh === 'function';

  const triggerSlotRefresh = async (slot: AntigravityAccountSlotId): Promise<void> => {
    const fn = window.cyberslots?.antigravityAccountRefresh;
    if (typeof fn !== 'function') return;
    setPendingSlotRefresh(slot);
    try {
      const next = await fn(slot);
      if (next && Array.isArray(next.accounts)) {
        writeDesktopAntigravityPool(next);
      }
    } catch {
      /* 静默保留现有快照 */
    } finally {
      setPendingSlotRefresh((cur) => (cur === slot ? undefined : cur));
    }
  };

  const pickSlot = async (slot: AntigravityAccountSlotId): Promise<void> => {
    if (!multiAccount || busy || switchingSlot !== undefined) return;
    await switchSessionAccount?.(sessionId, slot);
  };

  return (
    <div className="w-[360px] max-w-[calc(100vw-32px)] py-0.5">
      {/* 头行：对称三列（左右 1fr 等宽槽位）→ 标题真正落在浮层水平中线上，返回/刷新两侧镜像。
          行内所有项锁 24px 行盒（h-6 + leading-6），返回图标再补 1px 光学下移，
          使「‹」与「返回/Back」墨迹中线、标题、刷新图标共用同一条水平中线。 */}
      <div className="grid grid-cols-[1fr_minmax(0,auto)_1fr] items-center gap-2 px-2 pb-1">
        <button
          type="button"
          onClick={onBack}
          className="flex h-6 min-w-0 items-center justify-self-start gap-0.5 rounded-lg px-1.5 text-[11px] font-medium leading-6 text-ink-soft transition hover:bg-bg-hover hover:text-ink"
        >
          <ChevronLeft size={13} className="relative top-px shrink-0" />
          <span className="truncate">{t('antigravitySessionSwitchBack')}</span>
        </button>
        <span className="min-w-0 truncate text-center text-[12px] font-semibold leading-6 text-ink">
          {t(multiAccount ? 'antigravitySessionSwitchTitle' : 'antigravitySingleAccountTitle')}
        </span>
        <Tip content={t('antigravityRefreshQuotas')} side="bottom">
          <button
            type="button"
            disabled={refreshing || switchingSlot !== undefined}
            aria-label={t('antigravityRefreshQuotas')}
            onClick={() => void onRefresh()}
            className="flex h-6 w-6 shrink-0 items-center justify-center justify-self-end rounded-md text-ink-faint transition enabled:hover:bg-bg-hover enabled:hover:text-ink disabled:opacity-45"
          >
            {refreshing ? <BrandSpinner size={12} color="var(--accent)" /> : <RefreshCw size={12} />}
          </button>
        </Tip>
      </div>
      {multiAccount && (
        <div className="px-3 pb-1.5 text-[10.5px] leading-snug text-ink-faint">{t('antigravitySessionSwitchHint')}</div>
      )}
      {multiAccount && busy && (
        <div role="status" className="mx-2 mb-1.5 rounded-lg bg-warn/10 px-2.5 py-1.5 text-[11px] text-warn">
          {t('antigravitySessionSwitchBusy')}
        </div>
      )}
      <div ref={listRef} className="max-h-64 space-y-0.5 overflow-y-auto overscroll-contain scroll-quiet px-1">
        {options.length === 0 ? (
          <div className="px-2 py-3 text-center text-[11.5px] text-ink-faint">{t('antigravitySessionSwitchNoAccounts')}</div>
        ) : (
          options.map((opt) => {
            const accountId = formatAntigravityAccountEmail(opt.email);
            const reasonKey = !opt.current && opt.disabledReason ? DISABLED_REASON_KEY[opt.disabledReason] : undefined;
            const isSwitchingTarget = switchingSlot === opt.slot;
            const disabled = !opt.current && (!opt.selectable || busy || switchingSlot !== undefined);
            const slotRefreshing = (pool?.refreshing === true && refreshingSlots.has(opt.slot)) || pendingSlotRefresh === opt.slot;
            const showSlotRefresh = canRefreshSlot && antigravityRefreshableAccount(opt);
            const row = (
              <button
                type="button"
                aria-current={opt.current ? 'true' : undefined}
                aria-busy={isSwitchingTarget || undefined}
                disabled={opt.current || disabled}
                onClick={() => {
                  if (!opt.current && !disabled) void pickSlot(opt.slot);
                }}
                className={`flex w-full items-start gap-2 rounded-xl px-2.5 py-2 text-left transition ${
                  opt.current
                    ? 'bg-accent/[0.06] text-ink cursor-default'
                    : isSwitchingTarget
                      ? 'bg-accent/[0.06] text-ink cursor-wait'
                      : disabled
                        ? `${opt.selectable ? '' : 'opacity-45 '}cursor-not-allowed text-ink`
                        : 'text-ink hover:bg-bg-hover'
                }`}
              >
                <span className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${STATUS_DOT_CLASS[opt.status]}`} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2 leading-[18px]">
                    <span className="flex min-w-0 items-baseline gap-1.5">
                      <span className="shrink-0 text-[12px] font-medium">
                        {multiAccount ? t('antigravityAccountN', { n: opt.slot }) : t('antigravityDefaultAccount')}
                      </span>
                      {accountId && (
                        <span className="truncate text-[11px] font-normal text-ink-faint">{accountId}</span>
                      )}
                    </span>
                    {isSwitchingTarget ? (
                      <span className="inline-flex shrink-0 items-center gap-1.5 text-[10.5px] font-medium">
                        <BrandSpinner size={12} color="var(--accent)" />
                        <span className="activity-text" data-text={t('antigravitySessionSwitchSwitching')}>
                          {t('antigravitySessionSwitchSwitching')}
                        </span>
                      </span>
                    ) : opt.current ? (
                      <span className="inline-flex shrink-0 items-center gap-0.5 text-[10.5px] font-medium text-accent">
                        <Check size={11} strokeWidth={2.5} />
                        <span>{t('antigravityAccountCurrent')}</span>
                      </span>
                    ) : null}
                  </div>
                  {reasonKey ? (
                    <div className="mt-0.5 truncate text-[10.5px] leading-4 text-ink-faint">{t(reasonKey)}</div>
                  ) : opt.quotaSummary.length > 0 ? (
                    <QuotaChannelSummary
                      summary={opt.quotaSummary}
                      activeChannel={activeChannel}
                      stale={opt.quotaStale}
                      queriedAt={opt.quotaQueriedAt}
                      lang={lang}
                      className="mt-1"
                    />
                  ) : null}
                </div>
              </button>
            );
            const wrappedRow = reasonKey ? (
              <Tip content={t(reasonKey)} side="right">
                <span className="block w-full flex-1 min-w-0">{row}</span>
              </Tip>
            ) : (
              <div className="min-w-0 flex-1">{row}</div>
            );
            return (
              <div
                key={opt.slot}
                ref={opt.current ? currentRowRef : undefined}
                data-account-current-row={opt.current ? 'true' : undefined}
                className="flex items-start gap-0.5"
              >
                {wrappedRow}
                {showSlotRefresh && (
                  <Tip content={slotRefreshing ? t('antigravityAccountRefreshing') : t('antigravityRefreshAccount')} side="right">
                    <button
                      type="button"
                      aria-label={t('antigravityRefreshAccount')}
                      disabled={slotRefreshing || switchingSlot !== undefined}
                      onClick={() => void triggerSlotRefresh(opt.slot)}
                      className="mt-1.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-ink-faint transition enabled:hover:bg-bg-hover enabled:hover:text-ink disabled:pointer-events-none disabled:opacity-45"
                    >
                      {slotRefreshing ? <BrandSpinner size={11} color="var(--accent)" /> : <RefreshCw size={11} />}
                    </button>
                  </Tip>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
