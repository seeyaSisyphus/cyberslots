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
  antigravityMultiAccountSupported,
  type AntigravityAccountPoolSnapshot,
  type AntigravityAccountSlotId,
  type AntigravityCatalogModelView,
} from '@shared/antigravity';
import {
  ANTIGRAVITY_WARMUP_CHANNELS,
  ANTIGRAVITY_WARMUP_PROMPT_MAX_LEN,
  DEFAULT_ANTIGRAVITY_WARMUP_PROMPT,
  antigravityWarmupAccountTierLabels,
  antigravityWarmupChannelLabel,
  antigravityWarmupConfiguredAccounts,
  antigravityWarmupModelOptions,
  antigravityWarmupOutcomeMeta,
  antigravityWarmupTargetSlots,
  mergeAntigravityWarmupPatch,
  normalizeWarmupChannelEffort,
  normalizeWarmupChannelModelId,
  resolveWarmupChannelUiState,
  sanitizeAntigravityWarmup,
  type AntigravityWarmupChannelResult,
  type AntigravityWarmupSettingsPatch,
  type AntigravityWarmupStatus,
} from '@shared/antigravityWarmup';
import { effortLabel } from '@shared/format';
import { applyHiddenModels, withCurrent } from '@shared/modelCatalog';
import { canonicalizeEngineModelIds } from '@shared/engineModelCatalog';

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
  hiddenSlugs?: readonly string[];
}

export function AntigravityWarmupSection({
  pool,
  activeModels,
  activeCatalogLoading = false,
  hiddenSlugs = [],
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

  const mountedRef = useRef(true);
  const statusTouchedRef = useRef(false);
  const promptFocusedRef = useRef(false);
  const promptDraftRef = useRef(warmup.prompt);
  const committedPromptRef = useRef(warmup.prompt);
  const commitRef = useRef<(patch: AntigravityWarmupSettingsPatch) => void>(() => {});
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
  const allModels = activeModels;
  const canonicalHiddenSlugs = useMemo(
    () => canonicalizeEngineModelIds('antigravity', hiddenSlugs, allModels.map((model) => model.slug)),
    [hiddenSlugs, allModels],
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
                    const tierSummary = antigravityWarmupAccountTierLabels(acc)?.join(' · ');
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
                          <div className="flex min-w-0 items-center gap-1.5 text-[11.5px] font-medium text-ink">
                            {acc.email && (
                              <span
                                data-warmup-slot-badge={acc.slot}
                                className="shrink-0 rounded-md bg-bg-hover/80 px-1.5 py-0.5 text-[10px] font-medium leading-[14px] text-ink-soft tabular-nums"
                              >
                                {t('antigravityAccountN', { n: acc.slot })}
                              </span>
                            )}
                            <span className="min-w-0 truncate">
                              {acc.email ?? t('antigravityAccountN', { n: acc.slot })}
                            </span>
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
              const uiState = resolveWarmupChannelUiState(chCfg, allModels, channel, canonicalHiddenSlugs);
              const { resolved, defaultModelId, modelDefaultEffort, effortChoices, effectiveEffort } = uiState;
              const currentModelId = resolved?.modelId ?? '';
              const bucketModels = applyHiddenModels(
                antigravityWarmupModelOptions(allModels, channel),
                canonicalHiddenSlugs,
                currentModelId,
              );
              const modelItems = resolved
                ? withCurrent(bucketModels, currentModelId, (value) => ({ value, label: value }))
                : withCurrent(
                    [{ value: '', label: '—' }, ...bucketModels],
                    chCfg.modelId ?? '',
                    (value) => ({ value, label: value }),
                    '',
                  );
              const showEffortEmptyOption = effortChoices.length === 0 || !effectiveEffort;
              const showActiveSlotHint =
                chCfg.enabled &&
                multiAccount &&
                targetSlots.length > 1 &&
                resolved !== undefined &&
                !resolved.explicitModel;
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
                            disabled={activeCatalogLoading}
                            value={currentModelId}
                            items={modelItems}
                            searchPlaceholder={t('ocSearchModel')}
                            emptyText={t('ocNoMatch')}
                            onChange={(modelId) => {
                              const normalizedModelId = normalizeWarmupChannelModelId(modelId, defaultModelId);
                              if (
                                modelId === currentModelId &&
                                normalizedModelId === (chCfg.modelId?.trim() ?? '')
                              ) {
                                return;
                              }
                              commit({ channels: { [channel]: { modelId: normalizedModelId, effort: '' } } });
                            }}
                            className="h-7 w-full rounded-lg border border-line bg-bg-input px-2.5 text-[11.5px] text-ink-soft outline-none transition hover:border-line-strong focus:border-accent"
                          />
                        </div>
                        <div className="w-28 shrink-0">
                          <Select
                            aria-label={`${label} · ${t('antigravityWarmupEffort')}`}
                            value={effectiveEffort}
                            disabled={effortChoices.length === 0}
                            onChange={(effort) => {
                              const normalizedEffort = normalizeWarmupChannelEffort(effort, modelDefaultEffort);
                              if (
                                effort === effectiveEffort &&
                                normalizedEffort === (chCfg.effort?.trim() ?? '')
                              ) {
                                return;
                              }
                              commit({ channels: { [channel]: { effort: normalizedEffort } } });
                            }}
                            className="h-7 w-full rounded-lg border border-line bg-bg-input px-2.5 text-[11.5px] text-ink-soft outline-none transition hover:border-line-strong focus:border-accent disabled:cursor-default disabled:opacity-45"
                          >
                            {showEffortEmptyOption && <option value="">—</option>}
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

                  {chCfg.enabled && !activeCatalogLoading && bucketModels.length === 0 && (
                    <div className="mt-1.5 text-[10px] leading-4 text-ink-faint sm:pl-[124px]">
                      {t('antigravityWarmupNoBucketModels')}
                    </div>
                  )}
                  {showActiveSlotHint && (
                    <div className="mt-1 text-[10px] leading-4 text-ink-faint sm:pl-[124px]">
                      {t('antigravityWarmupActiveSlotHint', { slot: pool?.activeSlot ?? 1 })}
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
                    className="flex min-w-0 items-center gap-1.5 px-3.5 py-2"
                  >
                    {multiAccount && accView?.email && (
                      <span
                        data-warmup-slot-badge={acc.slot}
                        className="shrink-0 rounded-md bg-bg-hover/80 px-1.5 py-0.5 text-[10px] font-medium leading-[14px] text-ink-soft tabular-nums"
                      >
                        {t('antigravityAccountN', { n: acc.slot })}
                      </span>
                    )}
                    <span className="min-w-0 truncate text-[12px] font-medium text-ink">
                      {accName}
                    </span>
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
