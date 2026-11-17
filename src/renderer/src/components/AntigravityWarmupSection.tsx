/**
 * AntigravityWarmupSection — 桌面端 Antigravity (agy) 周限额自动预热配置与状态卡片。
 *
 * 复用：
 * - `@shared/antigravityWarmup` 的配置清洗、分桶过滤与选中模型/思考深度推导；
 * - `@shared/modelCatalog` 的 `withCurrent` + `<Select items={...}>`（内含共享 `ModelList`）；
 * - `@shared/format` 的 `effortLabel` + `<Select>`；
 * - `SettingGroup` / `SettingRow` / `Toggle` 与契约 149 中性复选行原语。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, X, Zap } from 'lucide-react';

import {
  antigravityAccountAvailableChannels,
  antigravityChannelForModel,
  antigravityMultiAccountSupported,
  mergeAntigravityCatalogModels,
  type AntigravityAccountPoolSnapshot,
  type AntigravityAccountSlotId,
  type AntigravityCatalogModelView,
} from '@shared/antigravity';
import {
  ANTIGRAVITY_WARMUP_CHANNELS,
  ANTIGRAVITY_WARMUP_PROMPT_MAX_LEN,
  DEFAULT_ANTIGRAVITY_WARMUP_PROMPT,
  antigravityWarmupChannelLabel,
  antigravityWarmupConfiguredAccounts,
  antigravityWarmupModelOptions,
  antigravityWarmupOutcomeMeta,
  antigravityWarmupTargetSlots,
  mergeAntigravityWarmupPatch,
  resolveWarmupChannelSelection,
  sanitizeAntigravityWarmup,
  type AntigravityWarmupChannelResult,
  type AntigravityWarmupSettingsPatch,
  type AntigravityWarmupStatus,
} from '@shared/antigravityWarmup';
import { effortLabel } from '@shared/format';
import { withCurrent } from '@shared/modelCatalog';

import { useT } from '../i18n';
import { useChatStore } from '../store/chatStore';
import { BrandSpinner } from './brand';
import DialogFrame from './DialogFrame';
import { Select } from './Select';
import { SettingGroup, SettingRow, Toggle } from './SettingRow';

export interface AntigravityWarmupSectionProps {
  pool: AntigravityAccountPoolSnapshot | undefined;
  activeModels: AntigravityCatalogModelView[];
  activeCatalogLoading?: boolean;
}

export function AntigravityWarmupSection({
  pool,
  activeModels,
  activeCatalogLoading = false,
}: AntigravityWarmupSectionProps): JSX.Element {
  const t = useT();
  const rawWarmup = useChatStore((s) => s.settings?.antigravityWarmup);
  const saveSettings = useChatStore((s) => s.saveSettings);
  const warmup = useMemo(() => sanitizeAntigravityWarmup(rawWarmup), [rawWarmup]);

  const [status, setStatus] = useState<AntigravityWarmupStatus>();
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string>();
  const [promptDraft, setPromptDraft] = useState(warmup.prompt);
  const [resultsOpen, setResultsOpen] = useState(false);
  const [slotCatalogs, setSlotCatalogs] = useState<
    Partial<Record<AntigravityAccountSlotId, AntigravityCatalogModelView[]>>
  >({});

  const mountedRef = useRef(true);
  const statusTouchedRef = useRef(false);
  const promptFocusedRef = useRef(false);
  const promptDraftRef = useRef(warmup.prompt);
  const committedPromptRef = useRef(warmup.prompt);
  const commitRef = useRef<(patch: AntigravityWarmupSettingsPatch) => void>(() => {});
  const probedSlotsRef = useRef<Map<AntigravityAccountSlotId, string>>(new Map());
  const api = window.cyberslots;

  const commit = useCallback(
    (patch: AntigravityWarmupSettingsPatch): void => {
      const next = mergeAntigravityWarmupPatch(warmup, patch);
      void saveSettings({ antigravityWarmup: next });
    },
    [saveSettings, warmup],
  );
  commitRef.current = commit;

  useEffect(() => {
    committedPromptRef.current = warmup.prompt;
    if (!promptFocusedRef.current) {
      promptDraftRef.current = warmup.prompt;
      setPromptDraft(warmup.prompt);
    }
  }, [warmup.prompt]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const pending = promptDraftRef.current.trim().slice(0, ANTIGRAVITY_WARMUP_PROMPT_MAX_LEN);
      if (pending !== committedPromptRef.current) {
        committedPromptRef.current = pending;
        commitRef.current({ prompt: pending });
      }
    };
  }, []);

  // 初始化并实时订阅主进程预热状态推送
  useEffect(() => {
    let cancelled = false;
    void api?.antigravityWarmupStatus?.()
      .then((snap) => {
        if (!cancelled && snap && !statusTouchedRef.current) setStatus(snap);
      })
      .catch(() => undefined);
    const unsubscribe = api?.onAntigravityWarmupUpdated?.((next) => {
      if (!cancelled) {
        statusTouchedRef.current = true;
        setStatus(next);
      }
    });
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [api]);

  const multiAccount = antigravityMultiAccountSupported(pool);
  const configuredAccounts = useMemo(() => antigravityWarmupConfiguredAccounts(pool), [pool]);

  // 若当前激活账号（例如免费 Gemini 账号）的目录缺某些限额桶的模型，但其它就绪备用账号拥有该桶，
  // 仅按需补采该备用账号的目录一次并合并，避免影响单账号性能；账号切换/下线时清掉失效缓存。
  useEffect(() => {
    if (!multiAccount || activeCatalogLoading || typeof api?.antigravityCatalogGet !== 'function') return;
    let cancelled = false;
    const activeChannels = new Set(activeModels.map((m) => antigravityChannelForModel(m.slug)));
    const standbyAccounts = configuredAccounts.filter(
      (acc) => acc.status === 'ready' && acc.slot !== pool?.activeSlot,
    );
    const activeStandby = new Set(standbyAccounts.map((acc) => acc.slot));

    for (const oldSlot of [...probedSlotsRef.current.keys()]) {
      if (!activeStandby.has(oldSlot)) {
        probedSlotsRef.current.delete(oldSlot);
        setSlotCatalogs((prev) => {
          if (!(oldSlot in prev)) return prev;
          const next = { ...prev };
          delete next[oldSlot];
          return next;
        });
      }
    }

    for (const acc of standbyAccounts) {
      const accChannels = antigravityAccountAvailableChannels(acc);
      const sig = `${acc.email ?? ''}|${accChannels ? [...accChannels].join(',') : ''}`;
      const prevSig = probedSlotsRef.current.get(acc.slot);
      if (prevSig === sig) continue;
      if (prevSig !== undefined) {
        setSlotCatalogs((prev) => {
          if (!(acc.slot in prev)) return prev;
          const next = { ...prev };
          delete next[acc.slot];
          return next;
        });
      }
      probedSlotsRef.current.set(acc.slot, sig);
      const needsProbe = accChannels ? [...accChannels].some((ch) => !activeChannels.has(ch)) : false;
      if (!needsProbe) continue;
      void api.antigravityCatalogGet(false, acc.slot)
        .then((snap) => {
          if (cancelled || probedSlotsRef.current.get(acc.slot) !== sig) return;
          if (snap?.models?.length) {
            setSlotCatalogs((prev) => ({ ...prev, [acc.slot]: snap.models }));
          }
        })
        .catch(() => {
          if (probedSlotsRef.current.get(acc.slot) === sig) probedSlotsRef.current.delete(acc.slot);
        });
    }
    return () => {
      cancelled = true;
    };
  }, [activeCatalogLoading, activeModels, api, configuredAccounts, multiAccount, pool?.activeSlot]);

  const allModels = useMemo(
    () =>
      mergeAntigravityCatalogModels(
        activeModels,
        ...Object.values(slotCatalogs).filter(
          (list): list is AntigravityCatalogModelView[] => list !== undefined,
        ),
      ),
    [activeModels, slotCatalogs],
  );

  const flushPrompt = useCallback((draft: string): void => {
    const nextPrompt = draft.trim().slice(0, ANTIGRAVITY_WARMUP_PROMPT_MAX_LEN);
    if (nextPrompt !== committedPromptRef.current) {
      committedPromptRef.current = nextPrompt;
      commitRef.current({ prompt: nextPrompt });
    }
  }, []);

  const toggleSlot = (slot: AntigravityAccountSlotId): void => {
    const exists = warmup.slots.includes(slot);
    const nextSlots = exists
      ? warmup.slots.filter((s) => s !== slot)
      : [...warmup.slots, slot].sort((a, b) => a - b);
    commit({ slots: nextSlots });
  };

  const targetSlots = useMemo(
    () => antigravityWarmupTargetSlots(pool, warmup.slots),
    [pool, warmup.slots],
  );
  const anyChannelEnabled = ANTIGRAVITY_WARMUP_CHANNELS.some((ch) => warmup.channels[ch]?.enabled !== false);
  const isBusy = running || status?.running === true;
  const canRunNow = !isBusy && anyChannelEnabled && pool !== undefined && targetSlots.length > 0;

  const handleRunNow = async (): Promise<void> => {
    if (typeof api?.antigravityWarmupRun !== 'function' || !canRunNow) return;
    flushPrompt(promptDraftRef.current);
    statusTouchedRef.current = true;
    setRunning(true);
    setError(undefined);
    try {
      const next = await api.antigravityWarmupRun(multiAccount ? targetSlots : [1]);
      if (mountedRef.current) setStatus(next);
    } catch (cause) {
      if (mountedRef.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (mountedRef.current) setRunning(false);
    }
  };

  const outcomeDisplay = (result: AntigravityWarmupChannelResult): { label: string; className: string } => {
    const meta = antigravityWarmupOutcomeMeta(result);
    const label = meta.rawError
      ? meta.rawError
      : meta.suffix
        ? `${t(meta.key)} · ${meta.suffix}`
        : t(meta.key);
    return { label, className: meta.className };
  };

  const statusLine = isBusy
    ? t('antigravityWarmupRunning')
    : status?.lastRunAt
      ? t('antigravityWarmupLastRun', { time: new Date(status.lastRunAt).toLocaleString() })
      : t('antigravityWarmupNeverRun');

  const statusAccounts = (status?.accounts ?? []).filter(
    (entry) => entry.results && Object.keys(entry.results).length > 0,
  );

  return (
    <section data-settings-section>
      <div className="mb-2 flex items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div data-settings-section-title className="text-[12px] font-semibold text-ink-soft">
            {t('antigravityWarmupTitle')}
          </div>
          <div className="mt-0.5 text-[11px] leading-4 text-ink-faint">{t('antigravityWarmupHint')}</div>
        </div>
        <button
          type="button"
          onClick={() => void handleRunNow()}
          disabled={!canRunNow}
          className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg border border-line bg-bg-panel px-2.5 text-[11px] font-medium text-ink transition active:scale-[0.98] enabled:hover:border-accent/40 enabled:hover:bg-bg-hover disabled:cursor-not-allowed disabled:opacity-45"
        >
          {isBusy ? <BrandSpinner size={11} color="var(--accent)" /> : <Zap size={12} className="text-accent" />}
          <span>{t(isBusy ? 'antigravityWarmupRunning' : 'antigravityWarmupRunNow')}</span>
        </button>
      </div>

      {error && (
        <div role="alert" className="mb-2 text-[11px] text-err">
          {error}
        </div>
      )}

      <SettingGroup>
        <SettingRow label={t('antigravityWarmupEnabled')} hint={t('antigravityWarmupEnabledHint')}>
          <Toggle
            checked={warmup.enabled}
            ariaLabel={t('antigravityWarmupEnabled')}
            onChange={(enabled) => commit({ enabled })}
          />
        </SettingRow>

        <SettingRow label={t('antigravityWarmupPrompt')} hint={t('antigravityWarmupPromptHint')}>
          <input
            type="text"
            aria-label={t('antigravityWarmupPrompt')}
            value={promptDraft}
            maxLength={ANTIGRAVITY_WARMUP_PROMPT_MAX_LEN}
            placeholder={DEFAULT_ANTIGRAVITY_WARMUP_PROMPT}
            onFocus={() => {
              promptFocusedRef.current = true;
            }}
            onChange={(e) => {
              const nextDraft = e.target.value;
              promptDraftRef.current = nextDraft;
              setPromptDraft(nextDraft);
            }}
            onBlur={(e) => {
              promptFocusedRef.current = false;
              flushPrompt(e.currentTarget.value);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.currentTarget.blur();
              }
            }}
            className="h-7 w-36 rounded-lg border border-line bg-bg-input px-2.5 text-ui text-ink placeholder:text-ink-faint focus:border-accent focus:outline-none"
          />
        </SettingRow>

        {multiAccount && (
          <SettingRow
            label={t('antigravityWarmupAccounts')}
            hint={t('antigravityWarmupAccountsHint')}
            extra={
              configuredAccounts.length === 0 ? (
                <div className="text-[11px] text-ink-faint">{t('antigravityWarmupNeedAccount')}</div>
              ) : (
                <div className="-mx-2 divide-y divide-line/40">
                  {configuredAccounts.map((acc) => {
                    const selected = warmup.slots.includes(acc.slot);
                    const available = antigravityAccountAvailableChannels(acc);
                    const tierSummary = available
                      ? [...available].map((ch) => antigravityWarmupChannelLabel(ch)).join(' · ')
                      : undefined;
                    return (
                      <button
                        key={acc.slot}
                        type="button"
                        role="checkbox"
                        aria-checked={selected}
                        onClick={() => toggleSlot(acc.slot)}
                        className="flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left transition hover:bg-bg-hover"
                      >
                        <span
                          className={`flex h-[15px] w-[15px] shrink-0 items-center justify-center rounded border transition ${
                            selected ? 'border-accent bg-accent text-bg' : 'border-line-strong bg-transparent'
                          }`}
                        >
                          {selected && <Check size={11} strokeWidth={2.75} />}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[11.5px] font-medium text-ink">
                            {acc.email ?? t('antigravityAccountN', { n: acc.slot })}
                            {acc.email && (
                              <span className="ml-1.5 font-normal text-ink-faint">
                                · {t('antigravityAccountN', { n: acc.slot })}
                              </span>
                            )}
                          </div>
                          <div className="mt-0.5 truncate text-[10px] text-ink-faint">
                            {tierSummary
                              ? t('antigravityWarmupTierProbed', { tiers: tierSummary })
                              : t('antigravityWarmupTierUnprobed')}
                          </div>
                        </div>
                        {acc.status !== 'ready' && (
                          <span className="shrink-0 text-[10px] text-err">
                            {acc.status === 'restricted'
                              ? t('antigravityAccountRestricted')
                              : t('antigravityAccountAuthRequired')}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )
            }
          />
        )}

        <div className="px-4 py-3">
          <div className="mb-2.5 text-ui font-medium text-ink">{t('antigravityWarmupChannels')}</div>
          <div className="divide-y divide-line/40">
            {ANTIGRAVITY_WARMUP_CHANNELS.map((channel) => {
              const chCfg = warmup.channels[channel] ?? { enabled: true };
              const bucketModels = antigravityWarmupModelOptions(allModels, channel);
              const modelItems = withCurrent(
                [{ value: '', label: t('antigravityWarmupModelAuto') }, ...bucketModels],
                chCfg.modelId ?? '',
                (value) => ({ value, label: value }),
                '',
              );
              const resolved = resolveWarmupChannelSelection(chCfg, allModels, channel);
              const efforts = resolved?.efforts ?? [];
              const effortChoices =
                chCfg.effort && !efforts.includes(chCfg.effort) ? [chCfg.effort, ...efforts] : efforts;
              const label = antigravityWarmupChannelLabel(channel);

              return (
                <div key={channel} className="py-2 first:pt-0 last:pb-0">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-2 sm:flex-nowrap">
                    <span className="w-28 shrink-0 text-[12px] font-medium text-ink-soft">{label}</span>
                    {chCfg.enabled ? (
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        <div className="min-w-0 flex-1">
                          <Select
                            aria-label={`${label} · ${t('antigravityWarmupModel')}`}
                            value={chCfg.modelId ?? ''}
                            items={modelItems}
                            searchPlaceholder={t('ocSearchModel')}
                            emptyText={t('ocNoMatch')}
                            onChange={(modelId) => {
                              commit({ channels: { [channel]: { modelId, effort: '' } } });
                            }}
                            className="h-7 w-full rounded-lg border border-line bg-bg-input px-2.5 text-[11.5px] text-ink-soft outline-none transition hover:border-line-strong focus:border-accent"
                          />
                        </div>
                        <div className="w-28 shrink-0">
                          <Select
                            aria-label={`${label} · ${t('antigravityWarmupEffort')}`}
                            value={chCfg.effort ?? ''}
                            disabled={effortChoices.length === 0}
                            onChange={(effort) => {
                              commit({ channels: { [channel]: { effort } } });
                            }}
                            className="h-7 w-full rounded-lg border border-line bg-bg-input px-2.5 text-[11.5px] text-ink-soft outline-none transition hover:border-line-strong focus:border-accent disabled:cursor-default disabled:opacity-45"
                          >
                            <option value="">{t('antigravityWarmupEffortDefault')}</option>
                            {effortChoices.map((ef) => (
                              <option key={ef} value={ef}>
                                {effortLabel(ef)}
                              </option>
                            ))}
                          </Select>
                        </div>
                      </div>
                    ) : (
                      <div className="flex-1" />
                    )}
                    <Toggle
                      checked={chCfg.enabled}
                      ariaLabel={`${label} · ${t('antigravityWarmupChannelEnabled')}`}
                      onChange={(enabled) => commit({ channels: { [channel]: { enabled } } })}
                    />
                  </div>

                  {chCfg.enabled && bucketModels.length === 0 && (
                    <div className="mt-1.5 text-[10px] leading-4 text-ink-faint sm:pl-[124px]">
                      {t('antigravityWarmupNoBucketModels')}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        <div className="flex items-center justify-between gap-3 bg-bg-panel/50 px-4 py-2">
          <span className="min-w-0 truncate text-[11px] leading-4 text-ink-faint">{statusLine}</span>
          <button
            type="button"
            onClick={() => setResultsOpen(true)}
            className="inline-flex h-6 shrink-0 items-center rounded-md border border-line bg-bg-panel px-2.5 text-[11px] font-medium text-ink-soft transition hover:border-accent/40 hover:bg-bg-hover hover:text-ink"
          >
            {t('antigravityWarmupResultsButton')}
          </button>
        </div>
      </SettingGroup>

      <DialogFrame
        open={resultsOpen}
        onClose={() => setResultsOpen(false)}
        z="z-50"
        closeOnBackdrop
        ariaLabel={t('antigravityWarmupResultsTitle')}
        className="w-[460px] max-w-[calc(100vw-2rem)] rounded-modal border border-line bg-bg p-5 shadow-2xl"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h3 className="text-[13.5px] font-semibold text-ink">
              {t('antigravityWarmupResultsTitle')}
            </h3>
            <p className="mt-0.5 text-[11px] text-ink-faint">{statusLine}</p>
          </div>
          <button
            type="button"
            onClick={() => setResultsOpen(false)}
            aria-label={t('close')}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
          >
            <X size={14} />
          </button>
        </div>

        <div className="mt-3 max-h-[60vh] space-y-2.5 overflow-y-auto pr-0.5">
          {statusAccounts.length === 0 ? (
            <div className="rounded-xl border border-line bg-bg-panel/40 px-4 py-3 text-[11.5px] leading-relaxed text-ink-faint">
              {t('antigravityWarmupResultsEmpty')}
            </div>
          ) : (
            statusAccounts.map((acc) => {
              const accView = pool?.accounts.find((item) => item.slot === acc.slot);
              const accName =
                accView?.email ??
                t(multiAccount ? 'antigravityAccountN' : 'antigravityDefaultAccount', {
                  n: acc.slot,
                });
              const results = ANTIGRAVITY_WARMUP_CHANNELS.map((ch) => acc.results?.[ch]).filter(
                (r): r is AntigravityWarmupChannelResult => r !== undefined,
              );
              if (results.length === 0) return null;
              return (
                <SettingGroup key={acc.slot}>
                  <div
                    data-warmup-account-header={acc.slot}
                    className="flex items-center justify-between gap-2 px-3.5 py-2"
                  >
                    <span className="min-w-0 truncate text-[12px] font-medium text-ink">
                      {accName}
                    </span>
                    {multiAccount && accView?.email && (
                      <span className="shrink-0 text-[10.5px] text-ink-faint">
                        {t('antigravityAccountN', { n: acc.slot })}
                      </span>
                    )}
                  </div>
                  {results.map((res) => {
                    const view = outcomeDisplay(res);
                    return (
                      <div
                        key={res.channel}
                        data-warmup-channel-row={res.channel}
                        className="flex items-start justify-between gap-3 px-3.5 py-2 text-[11.5px] leading-4"
                      >
                        <span className="shrink-0 font-medium text-ink-soft">
                          {antigravityWarmupChannelLabel(res.channel)}
                        </span>
                        <span className={`min-w-0 break-words text-right ${view.className}`}>
                          {view.label}
                        </span>
                      </div>
                    );
                  })}
                </SettingGroup>
              );
            })
          )}
        </div>
      </DialogFrame>
    </section>
  );
}
