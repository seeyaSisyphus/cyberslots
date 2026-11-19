import { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshCw, Users } from 'lucide-react';

import {
  antigravityAccountPoolSupported,
  antigravityMultiAccountSupported,
  antigravitySessionSwitchOptions,
  type AntigravityAccountPoolSnapshot,
  type AntigravityAccountSlotId,
  type AntigravitySessionSwitchOption,
} from '@shared/antigravity';
import { timeAgo } from '@shared/format';
import {
  readAntigravityPoolCache,
  subscribeAntigravityPoolCache,
  writeAntigravityPoolCache,
} from '@shared/antigravityPoolCache';

import { useI18nStore, useT, type MobileMsgKey } from '../i18n';
import type { SessionRuntimeView, SessionSummary } from '../rpc/protocol';
import { client, useRemoteStore } from '../store/remoteStore';
import { haptics } from '../services/haptics';
import { BrandSpinner } from './BrandSpinner';
import { MobileSelect, type SelectOption } from './SelectSheet';

const DISABLED_REASON_KEY: Partial<Record<NonNullable<AntigravitySessionSwitchOption['disabledReason']>, MobileMsgKey>> = {
  'pro-missing': 'antigravitySessionSwitchProMissing',
  'channel-missing': 'antigravitySessionSwitchChannelMissing',
  restricted: 'antigravityAccountRestricted',
  'auth-required': 'antigravityAccountAuthRequired',
  unverified: 'antigravityAccountUnverified',
};

function formatOptionSublabel(
  opt: AntigravitySessionSwitchOption,
  t: (key: MobileMsgKey, vars?: Record<string, string | number>) => string,
  lang: string,
): string | undefined {
  const parts: string[] = [];
  if (opt.current) parts.push(t('antigravityAccountCurrent'));
  else if (opt.disabledReason && DISABLED_REASON_KEY[opt.disabledReason]) {
    parts.push(t(DISABLED_REASON_KEY[opt.disabledReason]!));
  } else if (opt.hasPro === true) {
    parts.push(t('antigravitySessionSwitchTierPro'));
  } else if (opt.hasPro === false) {
    parts.push(t('antigravitySessionSwitchTierFree'));
  }
  const quotaText = opt.quotaSummary
    .map((q) => {
      const minPct = Math.min(...q.windows.map((w) => w.percent));
      return `${q.label} ${minPct}%`;
    })
    .join(' · ');
  if (quotaText) parts.push(quotaText);
  if (opt.quotaStale && opt.quotaQueriedAt) {
    parts.push(t('antigravityQuotaStale', { time: timeAgo(opt.quotaQueriedAt, lang) }));
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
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
  onToast: (msg: string, opts?: { duration?: number }) => void;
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
  const [switching, setSwitching] = useState(false);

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
        setPool(writeAntigravityPoolCache(client.call, snap));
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
      setPool(writeAntigravityPoolCache(client.call, snap));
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

  const currentSlot = session.antigravityAccountSlot ?? pool?.activeSlot ?? 1;
  const switchOptions = useMemo(
    () => antigravitySessionSwitchOptions(pool, session.antigravityAccountSlot, currentModelId ?? session.modelId),
    [pool, session.antigravityAccountSlot, currentModelId, session.modelId],
  );

  const selectOptions: SelectOption<string>[] = useMemo(() => {
    const activeSlots = new Set(pool?.refreshingSlots ?? []);
    return switchOptions.map((opt) => {
      const slotRefreshing = (pool?.refreshing === true && activeSlots.has(opt.slot)) || refreshingSlot === opt.slot;
      const canRefreshSlot =
        opt.status !== 'unverified' && opt.status !== 'restricted' && opt.status !== 'auth-required';
      return {
        value: String(opt.slot),
        label: opt.email
          ? `${t('antigravityAccountN', { n: opt.slot })} · ${opt.email}`
          : t('antigravityAccountN', { n: opt.slot }),
        sublabel: formatOptionSublabel(opt, t, lang),
        // 当前绑定槽保持可高亮（点选即无副作用关闭），仅禁选不可用/缺 Pro 的切换目标
        disabled: !opt.current && !opt.selectable,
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
  }, [switchOptions, t, lang, pool?.refreshing, pool?.refreshingSlots, refreshingSlot, switching, handleRefreshSlot]);

  if (!supported || !antigravityMultiAccountSupported(pool)) return null;

  const batchRefreshing = pool?.refreshing === true && pool.refreshingScope !== 'single';

  const handleSelect = async (rawValue: string): Promise<void> => {
    const slot = Number(rawValue);
    if (!Number.isInteger(slot) || slot < 1) return;
    if (slot === currentSlot) {
      closeMenu();
      return;
    }
    if (busy) {
      onToast(t('antigravitySessionSwitchBusy'));
      return;
    }
    setSwitching(true);
    try {
      const res = await client.call<{ session?: SessionSummary }>(
        'session.switchAntigravityAccount',
        { sessionId, slot },
        60_000,
      );
      if (res?.session) useRemoteStore.getState().upsertSession(res.session);
      void client
        .call<SessionRuntimeView>('session.getRuntime', { sessionId }, 60_000)
        .then((rt) => {
          if (rt?.models) useRemoteStore.getState().setRuntime?.(sessionId, rt);
        })
        .catch(() => undefined);
      onToast(t('antigravitySessionSwitchSwitched', { n: slot }));
      closeMenu();
    } catch (err) {
      onToast(
        t('antigravitySessionSwitchFailed', {
          err: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      setSwitching(false);
    }
  };

  return (
    <div className="flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-[13px]">
      <span className="flex h-5 w-5 shrink-0 items-center justify-center">
        <Users size={14} className="text-ink-soft" />
      </span>
      <span className="min-w-0 flex-1 text-ink">{t('antigravitySessionSwitchMenu')}</span>
      <MobileSelect<string>
        title={t('antigravitySessionSwitchTitle')}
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
        value={String(currentSlot)}
        options={selectOptions}
        onChange={(v) => void handleSelect(v)}
        onOpenChange={setSheetOpen}
        disabled={busy || switching}
        searchable={selectOptions.length >= 7}
        emptyText={t('antigravitySessionSwitchNoAccounts')}
        renderTrigger={(_selected, handleOpen) => (
          <button
            type="button"
            disabled={switching}
            onClick={() => {
              if (busy) {
                haptics.impact('light');
                onToast(t('antigravitySessionSwitchBusy'));
                return;
              }
              handleOpen();
            }}
            className={`rounded-full border border-line/60 bg-bg-panel px-2.5 py-0.5 text-[11.5px] font-medium text-ink-soft transition active:scale-95 ${
              busy || switching ? 'opacity-50' : ''
            }`}
          >
            <span className="font-mono">{t('antigravityAccountN', { n: currentSlot })}</span>
          </button>
        )}
      />
    </div>
  );
}
