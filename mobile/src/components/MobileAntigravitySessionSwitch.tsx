import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw, Users } from 'lucide-react';

import {
  ANTIGRAVITY_DISABLED_REASON_I18N,
  ANTIGRAVITY_TONE_TEXT_CLASS,
  antigravityAccountChannelBadge,
  antigravityAccountPoolSupported,
  antigravityChannelBadgeWindows,
  antigravityChannelForModel,
  antigravityMultiAccountSupported,
  antigravityQuotaSummaryChannels,
  antigravityRefreshableAccount,
  antigravityResolvedSessionSlot,
  antigravitySessionInspectOptions,
  antigravityVisibleAccounts,
  formatAntigravityAccountEmail,
  type AntigravityAccountPoolSnapshot,
  type AntigravityAccountSlotId,
  type AntigravityQuotaModelChannel,
  type AntigravitySessionSwitchOption,
} from '@shared/antigravity';
import { countdown, timeAgo } from '@shared/format';
import {
  readAntigravityPoolCache,
  subscribeAntigravityPoolCache,
  writeAntigravityPoolCache,
} from '@shared/antigravityPoolCache';

import { useI18nStore, useT, type MobileMsgKey } from '../i18n';
import type { SessionSummary } from '../rpc/protocol';
import { client, useRemoteStore } from '../store/remoteStore';
import { haptics } from '../services/haptics';
import { BrandSpinner } from './BrandSpinner';
import { QuotaChannelSummary } from './QuotaChannelSummary';
import { MobileSelect, type SelectOption } from './SelectSheet';

const DISABLED_REASON_KEY: Partial<Record<NonNullable<AntigravitySessionSwitchOption['disabledReason']>, MobileMsgKey>> =
  ANTIGRAVITY_DISABLED_REASON_I18N;

function statusLabelForOption(
  opt: AntigravitySessionSwitchOption,
  t: (key: MobileMsgKey, vars?: Record<string, string | number>) => string,
): string | undefined {
  if (opt.current) return t('antigravityAccountCurrent');
  if (opt.disabledReason && DISABLED_REASON_KEY[opt.disabledReason]) {
    return t(DISABLED_REASON_KEY[opt.disabledReason]!);
  }
  return undefined;
}

function formatOptionSublabel(
  opt: AntigravitySessionSwitchOption,
  t: (key: MobileMsgKey, vars?: Record<string, string | number>) => string,
  lang: string,
): string | undefined {
  const parts: string[] = [];
  const statusLabel = statusLabelForOption(opt, t);
  if (statusLabel) parts.push(statusLabel);
  const reasonKey = !opt.current && opt.disabledReason ? DISABLED_REASON_KEY[opt.disabledReason] : undefined;
  if (!reasonKey) {
    const channels = antigravityQuotaSummaryChannels(
      opt.quotaSummary,
      'unknown',
      (resetsAt) => {
        const cd = countdown(resetsAt);
        return cd ? t('usageQuotaResets', { cd }) : undefined;
      },
      (w) => t(w === 'weekly' ? 'usageQuota7d' : 'usageQuota5h'),
    );
    const quotaText = channels
      .map((ch) => {
        if (ch.windows.length > 0) {
          const winText = ch.windows
            .map((w) => (w.resetsText ? `${w.label} ${w.percent}% ${w.resetsText}` : `${w.label} ${w.percent}%`))
            .join(' / ');
          return `${ch.label} ${winText}`;
        }
        return ch.resetsText ? `${ch.label} ${ch.percent}% ${ch.resetsText}` : `${ch.label} ${ch.percent}%`;
      })
      .join(' · ');
    if (quotaText) parts.push(quotaText);
    if (opt.quotaStale && opt.quotaQueriedAt) {
      parts.push(t('antigravityQuotaStale', { time: timeAgo(opt.quotaQueriedAt, lang) }));
    }
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

function MobileAccountOptionDetail({
  opt,
  activeChannel,
  lang,
}: {
  opt: AntigravitySessionSwitchOption;
  activeChannel: AntigravityQuotaModelChannel;
  lang: string;
}): JSX.Element | null {
  const t = useT();
  const reasonKey = !opt.current && opt.disabledReason ? DISABLED_REASON_KEY[opt.disabledReason] : undefined;
  if (reasonKey) {
    return <div className="truncate text-[11px] leading-4 text-ink-faint">{t(reasonKey)}</div>;
  }
  if (opt.quotaSummary.length === 0) return null;
  return (
    <QuotaChannelSummary
      summary={opt.quotaSummary}
      activeChannel={activeChannel}
      stale={opt.quotaStale}
      queriedAt={opt.quotaQueriedAt}
      lang={lang}
    />
  );
}

export function MobileAntigravitySessionSwitch({
  sessionId,
  session,
  currentModelId,
  busy,
  menuOpen,
  closeMenu,
  onToast,
}: {
  sessionId: string;
  session: SessionSummary;
  currentModelId: string | undefined;
  busy: boolean;
  menuOpen: boolean;
  closeMenu: () => void;
  onToast: (msg: string, opts?: { duration?: number; loading?: boolean }) => void;
}): JSX.Element | null {
  const t = useT();
  const lang = useI18nStore((s) => s.locale);
  const supported = antigravityAccountPoolSupported(session.engine);
  const [pool, setPool] = useState<AntigravityAccountPoolSnapshot | undefined>(() =>
    supported ? readAntigravityPoolCache(client.call) : undefined,
  );
  const [refreshing, setRefreshing] = useState(false);
  const [refreshingSlot, setRefreshingSlot] = useState<AntigravityAccountSlotId>();
  const [sheetOpen, setSheetOpen] = useState(false);
  const switchingSlot = useRemoteStore((s) => s.antigravityAccountSwitching?.[sessionId]);
  const switching = switchingSlot !== undefined;
  const mountedRef = useRef(true);
  const sheetOpenRef = useRef(sheetOpen);
  sheetOpenRef.current = sheetOpen;
  const closeMenuRef = useRef(closeMenu);
  closeMenuRef.current = closeMenu;
  const wasSwitchingRef = useRef<AntigravityAccountSlotId | undefined>(switchingSlot);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const prev = wasSwitchingRef.current;
    wasSwitchingRef.current = switchingSlot;
    if (
      prev !== undefined &&
      switchingSlot === undefined &&
      session.antigravityAccountSlot === prev &&
      sheetOpenRef.current
    ) {
      sheetOpenRef.current = false;
      setSheetOpen(false);
      closeMenuRef.current();
    }
  }, [switchingSlot, session.antigravityAccountSlot]);

  useEffect(() => {
    if (!supported) return undefined;
    const cached = readAntigravityPoolCache(client.call);
    if (cached) setPool(cached);
    return subscribeAntigravityPoolCache(client.call, setPool);
  }, [supported]);

  const loadPool = useCallback(
    async (refresh = false): Promise<void> => {
      if (refresh) setRefreshing(true);
      try {
        const params =
          session.antigravityAccountSlot !== undefined
            ? { refresh, prioritySlot: session.antigravityAccountSlot }
            : { refresh };
        const snap = await client.call<AntigravityAccountPoolSnapshot>('antigravity.accounts', params, 60_000);
        if (snap && Array.isArray(snap.accounts)) {
          setPool(writeAntigravityPoolCache(client.call, snap));
        }
      } catch {
        /* 静默降级：不阻塞 + 菜单其余操作 */
      } finally {
        if (refresh) setRefreshing(false);
      }
    },
    [session.antigravityAccountSlot],
  );

  const handleRefreshSlot = useCallback(async (slot: AntigravityAccountSlotId): Promise<void> => {
    haptics.impact('light');
    setRefreshingSlot(slot);
    try {
      const snap = await client.call<AntigravityAccountPoolSnapshot>('antigravity.accountRefresh', { slot }, 60_000);
      if (snap && Array.isArray(snap.accounts)) {
        setPool(writeAntigravityPoolCache(client.call, snap));
      }
    } catch {
      /* 静默保留现有快照 */
    } finally {
      setRefreshingSlot((cur) => (cur === slot ? undefined : cur));
    }
  }, []);

  useEffect(() => {
    if (!supported || !menuOpen) return;
    void loadPool(false);
  }, [supported, menuOpen, loadPool]);

  useEffect(() => {
    if (!supported || (!menuOpen && !sheetOpen) || !pool?.refreshing) return;
    const timer = setTimeout(() => {
      void loadPool(false);
    }, 1500);
    return () => clearTimeout(timer);
  }, [supported, menuOpen, sheetOpen, pool, loadPool]);

  const visibleAccounts = useMemo(() => antigravityVisibleAccounts(pool), [pool]);
  const multiAccount = antigravityMultiAccountSupported(pool);
  const activeModelId = currentModelId ?? session.modelId;
  const activeModelDisplayName = useRemoteStore((s) =>
    activeModelId ? s.runtimeBySession?.[sessionId]?.models?.labels?.[activeModelId] : undefined,
  );
  const activeChannel = activeModelId ? antigravityChannelForModel(activeModelId) : 'unknown';
  const currentSlot = antigravityResolvedSessionSlot(pool, session.antigravityAccountSlot);
  const switchOptions = useMemo(
    () =>
      antigravitySessionInspectOptions(pool, session.antigravityAccountSlot, activeModelId, {
        modelDisplayName: activeModelDisplayName,
      }),
    [pool, session.antigravityAccountSlot, activeModelId, activeModelDisplayName],
  );
  const badge = useMemo(
    () => antigravityAccountChannelBadge(pool, currentSlot, activeModelId),
    [pool, currentSlot, activeModelId],
  );

  const selectOptions: SelectOption<string>[] = useMemo(() => {
    const activeSlots = new Set(pool?.refreshingSlots ?? []);
    return switchOptions.map((opt) => {
      const slotRefreshing = (pool?.refreshing === true && activeSlots.has(opt.slot)) || refreshingSlot === opt.slot;
      const isSwitchingTarget = switchingSlot === opt.slot;
      const canRefreshSlot = antigravityRefreshableAccount(opt);
      const displayEmail = formatAntigravityAccountEmail(opt.email);
      const prefix = multiAccount ? t('antigravityAccountN', { n: opt.slot }) : t('antigravityDefaultAccount');
      const label = displayEmail ? `${prefix} · ${displayEmail}` : prefix;
      const hasReason = Boolean(!opt.current && opt.disabledReason && DISABLED_REASON_KEY[opt.disabledReason]);
      const hasDetail = hasReason || opt.quotaSummary.length > 0;
      const detail =
        !isSwitchingTarget && hasDetail ? (
          <MobileAccountOptionDetail opt={opt} activeChannel={activeChannel} lang={lang} />
        ) : null;
      return {
        value: String(opt.slot),
        label,
        sublabel: isSwitchingTarget ? t('antigravitySessionSwitchSwitching') : formatOptionSublabel(opt, t, lang),
        ...(detail ? { sublabelContent: detail } : {}),
        selectedTag: opt.current ? t('antigravityAccountCurrent') : undefined,
        pending: isSwitchingTarget,
        // 当前绑定槽保持高亮，运行中或切号在途时仅禁选其他切号目标，仍可保持清晰对比度查看与刷新额度
        disabled: !opt.current && (!opt.selectable || busy || switching),
        keepOpacityWhenDisabled: opt.selectable,
        ...(canRefreshSlot
          ? {
              trailing: (
                <button
                  type="button"
                  aria-label={t('antigravityRefreshAccount')}
                  disabled={slotRefreshing || switching}
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleRefreshSlot(opt.slot);
                  }}
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink disabled:opacity-40"
                >
                  {slotRefreshing ? <BrandSpinner size={12} color="var(--accent)" /> : <RefreshCw size={13} />}
                </button>
              ),
            }
          : {}),
      };
    });
  }, [
    switchOptions,
    multiAccount,
    activeChannel,
    t,
    lang,
    busy,
    pool?.refreshing,
    pool?.refreshingSlots,
    refreshingSlot,
    switching,
    switchingSlot,
    handleRefreshSlot,
  ]);

  if (!supported || !pool || pool.cliMissing || visibleAccounts.length === 0) return null;

  const batchRefreshing = pool?.refreshing === true && pool.refreshingScope !== 'single';

  const handleSelect = async (rawValue: string): Promise<void> => {
    const slot = Number(rawValue);
    if (!Number.isInteger(slot) || slot < 1) return;
    if (slot === currentSlot && !switching) {
      sheetOpenRef.current = false;
      setSheetOpen(false);
      closeMenu();
      return;
    }
    if (!multiAccount) return;
    if (busy) {
      onToast(t('antigravitySessionSwitchBusy'));
      return;
    }
    if (switching) return;
    const ok = await useRemoteStore.getState().switchAntigravityAccount(sessionId, slot, onToast);
    if (ok && mountedRef.current && sheetOpenRef.current) {
      sheetOpenRef.current = false;
      setSheetOpen(false);
      closeMenu();
    }
  };

  return (
    <MobileSelect<string>
      title={t(multiAccount ? 'antigravitySessionSwitchTitle' : 'antigravitySingleAccountTitle')}
      headerExtra={(
        <button
          type="button"
          aria-label={t('antigravityRefreshQuotas')}
          disabled={refreshing || batchRefreshing || switching}
          onClick={() => {
            haptics.impact('light');
            void loadPool(true);
          }}
          className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink disabled:opacity-40"
        >
          {refreshing || batchRefreshing ? <BrandSpinner size={12} color="var(--accent)" /> : <RefreshCw size={14} />}
        </button>
      )}
      banner={
        multiAccount && busy ? (
          <div role="status" className="mx-4 mb-2 rounded-xl bg-warn/10 px-3 py-1.5 text-[11.5px] leading-snug text-warn">
            {t('antigravitySessionSwitchBusy')}
          </div>
        ) : undefined
      }
      value={String(currentSlot)}
      options={selectOptions}
      onChange={(v) => void handleSelect(v)}
      open={sheetOpen}
      onOpenChange={setSheetOpen}
      closeOnSelect={false}
      searchable={selectOptions.length >= 7}
      searchPlaceholder={t('antigravityAccountSearchPlaceholder')}
      emptyText={t('antigravitySessionSwitchNoAccounts')}
      renderTrigger={(_selected, handleOpen) => (
        <button
          type="button"
          onClick={handleOpen}
          className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
        >
          <span className="flex h-5 w-5 shrink-0 items-center justify-center">
            <Users size={14} className="text-ink-soft" />
          </span>
          <span className="min-w-0 flex-1 truncate whitespace-nowrap text-ink">
            {t(multiAccount ? 'antigravitySessionSwitchMenu' : 'antigravitySingleAccountTitle')}
          </span>
          {switching ? (
            <span className="flex shrink-0 items-center gap-1.5 text-[11.5px] font-medium text-ink-faint">
              <BrandSpinner size={11} color="var(--accent)" />
              <span className="activity-text" data-text={t('antigravitySessionSwitchSwitching')}>
                {t('antigravitySessionSwitchSwitching')}
              </span>
            </span>
          ) : (
            <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-line/60 bg-bg-panel px-2.5 py-0.5 text-[11.5px] font-medium tabular-nums text-ink-soft">
              <span className="font-mono">
                {multiAccount ? t('antigravityAccountN', { n: currentSlot }) : t('antigravityDefaultAccount')}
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
          )}
        </button>
      )}
    />
  );
}
