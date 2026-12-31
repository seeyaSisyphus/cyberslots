/**
 * AntigravityWarmup — 手机端 Antigravity (agy) 周限额自动预热设置与手动触发卡片。
 *
 * 复用：
 * - `@shared/antigravityWarmup` 的配置清洗、分桶模型过滤、目标账号过滤与结果标签映射；
 * - `@shared/modelCatalog` 的 `withCurrent` + `<MobileSelect listStyle="model" />`（直达 `ModelList`）；
 * - `@shared/format` 的 `effortLabel` + 中性墨色 `<MobileSelect />`；
 * - `SettingGroup` / `SettingRow` / `Toggle` 与契约 53（Inset Grouped 零盒套盒）、契约 149（复选框选中真源）。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronRight, X, Zap } from 'lucide-react';

import {
  antigravityMultiAccountSupported,
  type AntigravityAccountPoolSnapshot,
  type AntigravityAccountSlotId,
} from '@shared/antigravity';
import {
  ANTIGRAVITY_WARMUP_CHANNELS,
  ANTIGRAVITY_WARMUP_PROMPT_MAX_LEN,
  DEFAULT_ANTIGRAVITY_WARMUP_PROMPT,
  antigravityWarmupAccountTierLabels,
  antigravityWarmupCatalogFromWire,
  antigravityWarmupChannelLabel,
  antigravityWarmupConfiguredAccounts,
  antigravityWarmupModelOptions,
  antigravityWarmupOutcomeMeta,
  antigravityWarmupTargetSlots,
  normalizeWarmupChannelEffort,
  normalizeWarmupChannelModelId,
  resolveWarmupChannelUiState,
  sanitizeAntigravityWarmup,
  type AntigravityWarmupChannelResult,
  type AntigravityWarmupSettings,
  type AntigravityWarmupSettingsPatch,
  type AntigravityWarmupStatus,
} from '@shared/antigravityWarmup';
import { effortLabel } from '@shared/format';
import { applyHiddenModels, withCurrent, type WireVisibilityModelOption } from '@shared/modelCatalog';

import { useBackIntercept } from '../../hooks/useBackIntercept';
import { useHaptic } from '../../hooks/useHaptic';
import { useT } from '../../i18n';
import type { PublicSettingsPatch } from '../../rpc/protocol';
import { readRpcSync } from '../../rpc/client';
import { client, useRemoteStore } from '../../store/remoteStore';
import { remoteSyncGate } from '../../store/syncRequestGate';
import { BrandSpinner } from '../BrandSpinner';
import { MobileSelect } from '../SelectSheet';
import { SettingGroup, SettingRow, Toggle } from '../SettingRow';
import { Sheet } from '../Sheet';

export interface AntigravityWarmupProps {
  pool: AntigravityAccountPoolSnapshot | undefined;
  models: readonly WireVisibilityModelOption[];
  hiddenSlugs?: readonly string[];
  commit: (patch: PublicSettingsPatch) => void;
}

/**
 * 设置快照的稳定取值签名（只含 UI 消费的字段，通道顺序固定）。
 * 同步本地草稿时用它做值相等判断：对象引用变化但取值等价的重投递不得重置编辑态。
 */
function warmupValueSignature(settings: AntigravityWarmupSettings): string {
  return JSON.stringify([
    settings.enabled,
    settings.slots,
    settings.prompt,
    ANTIGRAVITY_WARMUP_CHANNELS.map((channel) => {
      const cfg = settings.channels[channel] ?? { enabled: true };
      return [channel, cfg.enabled, cfg.modelId ?? '', cfg.effort ?? ''];
    }),
  ]);
}

export function AntigravityWarmup({
  pool,
  models,
  hiddenSlugs = [],
  commit,
}: AntigravityWarmupProps): JSX.Element {
  const t = useT();
  const haptic = useHaptic();
  const rawWarmup = useRemoteStore((s) => s.settings?.antigravityWarmup);
  const status = useRemoteStore((s) => s.antigravityWarmupStatus);
  const warmup = useMemo(() => sanitizeAntigravityWarmup(rawWarmup), [rawWarmup]);
  const warmupSignature = useMemo(() => warmupValueSignature(warmup), [warmup]);

  const [promptDraft, setPromptDraft] = useState(warmup.prompt);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string>();
  const [resultsOpen, setResultsOpen] = useState(false);
  useBackIntercept(resultsOpen, () => setResultsOpen(false));
  const mountedRef = useRef(true);
  const promptFocusedRef = useRef(false);
  const promptDirtyRef = useRef(false);
  const promptDraftRef = useRef(warmup.prompt);
  const committedPromptRef = useRef(warmup.prompt);
  const lastSyncedPromptRef = useRef(warmup.prompt);
  const warmupSignatureRef = useRef(warmupSignature);
  const commitRef = useRef(commit);
  commitRef.current = commit;

  useEffect(() => {
    // 值等价的重投递（新对象、同取值）不动本地编辑态；只有真正变化到 prompt 时才同步。
    if (warmupSignature === warmupSignatureRef.current) return;
    warmupSignatureRef.current = warmupSignature;
    if (warmup.prompt === lastSyncedPromptRef.current) return;
    lastSyncedPromptRef.current = warmup.prompt;
    committedPromptRef.current = warmup.prompt;
    // 用户正在输入/有未保存草稿：保留本地草稿，失焦或卸载时再冲刷；服务端已同步到 committed。
    if (promptFocusedRef.current || promptDirtyRef.current) return;
    promptDraftRef.current = warmup.prompt;
    setPromptDraft(warmup.prompt);
  }, [warmup.prompt, warmupSignature]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // 仅在用户确实改过且未失焦冲刷时提交，避免把「只聚焦未编辑」的旧草稿反写覆盖服务端推送。
      const pending = promptDraftRef.current.trim().slice(0, ANTIGRAVITY_WARMUP_PROMPT_MAX_LEN);
      if (promptDirtyRef.current && pending !== committedPromptRef.current) {
        committedPromptRef.current = pending;
        commitRef.current({ antigravityWarmup: { prompt: pending } });
      }
      promptDirtyRef.current = false;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const tok = remoteSyncGate.beginPull('antigravityWarmup');
    const req = client.call<AntigravityWarmupStatus>('antigravity.warmupStatus', {}, 20_000);
    void req
      .then((snap) => {
        const sync = readRpcSync(req);
        const decision = remoteSyncGate.acceptScalarPull(tok, sync);
        if (cancelled || !snap || !decision.accept) return;
        useRemoteStore.setState({ antigravityWarmupStatus: snap });
      })
      .catch(() => {
        remoteSyncGate.abortPull(tok);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const allModels = useMemo(() => antigravityWarmupCatalogFromWire(models), [models]);
  const multiAccount = antigravityMultiAccountSupported(pool);
  const configuredAccounts = useMemo(() => antigravityWarmupConfiguredAccounts(pool), [pool]);
  const targetSlots = useMemo(
    () => antigravityWarmupTargetSlots(pool, warmup.slots),
    [pool, warmup.slots],
  );

  const anyChannelEnabled = ANTIGRAVITY_WARMUP_CHANNELS.some(
    (ch) => warmup.channels[ch]?.enabled !== false,
  );
  const isBusy = running || status?.running === true;
  const canRunNow = !isBusy && anyChannelEnabled && pool !== undefined && targetSlots.length > 0;

  const commitWarmup = (patch: AntigravityWarmupSettingsPatch): void => {
    commit({ antigravityWarmup: patch });
  };

  const flushPrompt = (draft: string): void => {
    const wasDirty = promptDirtyRef.current;
    promptDirtyRef.current = false;
    if (!wasDirty) {
      // 只聚焦未编辑：若期间收到服务端新值，失焦时让视图追上，不把旧草稿写回。
      if (mountedRef.current && promptDraftRef.current !== committedPromptRef.current) {
        promptDraftRef.current = committedPromptRef.current;
        setPromptDraft(committedPromptRef.current);
      }
      return;
    }
    const nextPrompt = draft.trim().slice(0, ANTIGRAVITY_WARMUP_PROMPT_MAX_LEN);
    if (nextPrompt !== committedPromptRef.current) {
      committedPromptRef.current = nextPrompt;
      commitRef.current({ antigravityWarmup: { prompt: nextPrompt } });
    }
  };

  const toggleSlot = (slot: AntigravityAccountSlotId): void => {
    haptic.selection();
    const exists = warmup.slots.includes(slot);
    const nextSlots = exists
      ? warmup.slots.filter((s) => s !== slot)
      : [...warmup.slots, slot].sort((a, b) => a - b);
    commitWarmup({ slots: nextSlots });
  };

  const handleRunNow = async (): Promise<void> => {
    if (!canRunNow) return;
    haptic.impact('medium');
    flushPrompt(promptDraftRef.current);
    setRunning(true);
    setError(undefined);
    try {
      const next = await client.call<AntigravityWarmupStatus>(
        'antigravity.warmupRun',
        { slots: multiAccount ? targetSlots : [1] },
        120_000,
      );
      if (next) useRemoteStore.setState({ antigravityWarmupStatus: next });
    } catch (cause) {
      if (mountedRef.current) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      if (mountedRef.current) setRunning(false);
    }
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
    <div className="mt-5">
      <div className="mb-2.5 flex items-center justify-between gap-3 px-1">
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-semibold text-ink">{t('antigravityWarmupTitle')}</div>
          <div className="mt-0.5 text-[11.5px] leading-normal text-ink-faint">
            {t('antigravityWarmupHint')}
          </div>
        </div>
        <button
          type="button"
          onClick={() => void handleRunNow()}
          disabled={!canRunNow}
          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-xl border border-line/60 bg-bg-panel/80 px-3 text-[11.5px] font-medium text-ink transition active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-40"
        >
          {isBusy ? (
            <BrandSpinner size={13} color="var(--accent)" />
          ) : (
            <Zap size={13} className="text-accent" />
          )}
          <span>{t(isBusy ? 'antigravityWarmupRunning' : 'antigravityWarmupRunNow')}</span>
        </button>
      </div>

      {error && (
        <div
          role="alert"
          className="mb-2.5 rounded-xl border border-err/20 bg-err/10 px-3 py-2 text-[11px] text-err"
        >
          {error}
        </div>
      )}

      <SettingGroup>
        <SettingRow
          label={t('antigravityWarmupEnabled')}
          hint={t('antigravityWarmupEnabledHint')}
        >
          <Toggle
            checked={warmup.enabled}
            ariaLabel={t('antigravityWarmupEnabled')}
            onChange={(enabled) => commitWarmup({ enabled })}
          />
        </SettingRow>

        <SettingRow
          label={t('antigravityWarmupPrompt')}
          hint={t('antigravityWarmupPromptHint')}
        >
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
              promptDirtyRef.current = true;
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
            className="w-36 rounded-xl bg-bg-hover/80 px-2.5 py-1.5 text-right text-[12.5px] text-ink placeholder:text-ink-faint outline-none transition focus:ring-1 focus:ring-accent"
          />
        </SettingRow>

        <button
          type="button"
          onClick={() => {
            haptic.impact('light');
            setResultsOpen(true);
          }}
          className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition active:bg-bg-hover/40"
        >
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-medium leading-snug text-ink">
              {t('antigravityWarmupResultsButton')}
            </div>
            <div className="mt-0.5 text-[11.5px] leading-normal text-ink-faint">{statusLine}</div>
          </div>
          <ChevronRight size={16} className="shrink-0 text-ink-faint" />
        </button>
      </SettingGroup>

      {multiAccount && (
        <div className="mt-4">
          <div className="mb-1.5 px-1">
            <div className="text-[12px] font-semibold text-ink-soft">
              {t('antigravityWarmupAccounts')}
            </div>
            <div className="mt-0.5 text-[11px] leading-normal text-ink-faint">
              {t('antigravityWarmupAccountsHint')}
            </div>
          </div>
          <SettingGroup>
            {configuredAccounts.length === 0 ? (
              <div className="px-4 py-3 text-[12px] text-ink-faint">
                {t('antigravityWarmupNeedAccount')}
              </div>
            ) : (
              configuredAccounts.map((acc) => {
                const selected = warmup.slots.includes(acc.slot);
                const tierSummary = antigravityWarmupAccountTierLabels(acc)?.join(' · ');
                return (
                  <button
                    key={acc.slot}
                    type="button"
                    role="checkbox"
                    aria-checked={selected}
                    onClick={() => toggleSlot(acc.slot)}
                    className="flex w-full items-center gap-3 px-4 py-3 text-left transition active:bg-bg-hover/60"
                  >
                    <span
                      className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border transition ${
                        selected
                          ? 'border-accent bg-accent text-bg'
                          : 'border-line-strong bg-transparent'
                      }`}
                    >
                      {selected && <Check size={11} strokeWidth={2.75} />}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-center gap-1.5 text-[13px] font-medium leading-snug text-ink">
                        {acc.email && (
                          <span
                            data-warmup-slot-badge={acc.slot}
                            className="shrink-0 rounded-md bg-bg-hover/80 px-1.5 py-0.5 text-[10.5px] font-medium leading-[14px] text-ink-soft tabular-nums"
                          >
                            {t('antigravityAccountN', { n: acc.slot })}
                          </span>
                        )}
                        <span className="min-w-0 truncate">
                          {acc.email ?? t('antigravityAccountN', { n: acc.slot })}
                        </span>
                      </div>
                      <div className="mt-0.5 truncate text-[11.5px] leading-normal text-ink-faint">
                        {tierSummary
                          ? t('antigravityWarmupTierProbed', { tiers: tierSummary })
                          : t('antigravityWarmupTierUnprobed')}
                      </div>
                    </div>
                    {acc.status !== 'ready' && (
                      <span className="shrink-0 text-[11px] text-err">
                        {acc.status === 'restricted'
                          ? t('antigravityAccountRestricted')
                          : t('antigravityAccountAuthRequired')}
                      </span>
                    )}
                  </button>
                );
              })
            )}
          </SettingGroup>
        </div>
      )}

      <div className="mt-4">
        <div className="mb-1.5 px-1 text-[12px] font-semibold text-ink-soft">
          {t('antigravityWarmupChannels')}
        </div>
        <div className="space-y-2.5">
          {ANTIGRAVITY_WARMUP_CHANNELS.map((channel) => {
            const chCfg = warmup.channels[channel] ?? { enabled: true };
            const uiState = resolveWarmupChannelUiState(chCfg, allModels, channel, hiddenSlugs);
            const { resolved, defaultModelId, modelDefaultEffort, effortChoices, effectiveEffort } = uiState;
            const currentModelId = resolved?.modelId ?? '';
            const bucketModels = applyHiddenModels(
              antigravityWarmupModelOptions(allModels, channel),
              hiddenSlugs,
              currentModelId,
            );
            const modelOptions = resolved
              ? [...withCurrent(bucketModels, currentModelId, (value) => ({ value, label: value }))]
              : [
                  ...withCurrent(
                    [{ value: '', label: '—' }, ...bucketModels],
                    chCfg.modelId ?? '',
                    (value) => ({ value, label: value }),
                    '',
                  ),
                ];
            const effortOptions = [
              ...(!effectiveEffort && effortChoices.length > 0
                ? [{ value: '', label: '—' }]
                : []),
              ...effortChoices.map((ef) => ({ value: ef, label: effortLabel(ef) })),
            ];
            const showActiveSlotHint =
              chCfg.enabled &&
              multiAccount &&
              targetSlots.length > 1 &&
              resolved !== undefined &&
              !resolved.explicitModel;
            const label = antigravityWarmupChannelLabel(channel);

            return (
              <SettingGroup key={channel}>
                <SettingRow
                  label={label}
                  subtitle={
                    chCfg.enabled && bucketModels.length === 0
                      ? t('antigravityWarmupNoBucketModels')
                      : showActiveSlotHint
                        ? t('antigravityWarmupActiveSlotHint', { slot: pool?.activeSlot ?? 1 })
                        : undefined
                  }
                >
                  <Toggle
                    checked={chCfg.enabled}
                    ariaLabel={`${label} · ${t('antigravityWarmupChannelEnabled')}`}
                    onChange={(enabled) =>
                      commitWarmup({ channels: { [channel]: { enabled } } })
                    }
                  />
                </SettingRow>

                {chCfg.enabled && (
                  <>
                    <SettingRow label={t('antigravityWarmupModel')}>
                      <MobileSelect
                        variant="ghost"
                        listStyle="model"
                        title={`${label} · ${t('antigravityWarmupModel')}`}
                        value={currentModelId}
                        options={modelOptions}
                        onChange={(modelId) => {
                          const normalizedModelId = normalizeWarmupChannelModelId(modelId, defaultModelId);
                          if (
                            modelId === currentModelId &&
                            normalizedModelId === (chCfg.modelId?.trim() ?? '')
                          ) {
                            return;
                          }
                          commitWarmup({ channels: { [channel]: { modelId: normalizedModelId, effort: '' } } });
                        }}
                        placeholder="—"
                        className="max-w-[210px] text-ink"
                      />
                    </SettingRow>
                    <SettingRow label={t('antigravityWarmupEffort')}>
                      <MobileSelect
                        variant="ghost"
                        title={`${label} · ${t('antigravityWarmupEffort')}`}
                        value={effectiveEffort}
                        disabled={effortChoices.length === 0}
                        options={effortOptions}
                        onChange={(effort) => {
                          const normalizedEffort = normalizeWarmupChannelEffort(effort, modelDefaultEffort);
                          if (
                            effort === effectiveEffort &&
                            normalizedEffort === (chCfg.effort?.trim() ?? '')
                          ) {
                            return;
                          }
                          commitWarmup({ channels: { [channel]: { effort: normalizedEffort } } });
                        }}
                        placeholder="—"
                        className="max-w-[150px] text-ink-soft"
                      />
                    </SettingRow>
                  </>
                )}
              </SettingGroup>
            );
          })}
        </div>
      </div>

      <Sheet
        open={resultsOpen}
        onClose={() => setResultsOpen(false)}
        dock
        portal
        dismissable
      >
        <div
          role="dialog"
          aria-label={t('antigravityWarmupResultsTitle')}
          className="px-5 pt-4 pb-6"
        >
          <div className="flex items-start justify-between gap-3 pb-3">
            <div className="min-w-0 flex-1">
              <h2 className="text-[15px] font-semibold text-ink">
                {t('antigravityWarmupResultsTitle')}
              </h2>
              <p className="mt-0.5 text-[12px] text-ink-faint">{statusLine}</p>
            </div>
            <button
              type="button"
              onClick={() => {
                haptic.impact('light');
                setResultsOpen(false);
              }}
              aria-label={t('close')}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-bg-panel/80 text-ink-soft transition active:scale-90"
            >
              <X size={15} />
            </button>
          </div>

          <div className="max-h-[62vh] space-y-3 overflow-y-auto">
            {statusAccounts.length === 0 ? (
              <div className="rounded-2xl bg-bg-panel/75 px-4 py-4 text-[12.5px] leading-relaxed text-ink-faint">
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
                      className="flex min-w-0 items-center gap-1.5 px-4 py-2.5"
                    >
                      {multiAccount && accView?.email && (
                        <span
                          data-warmup-slot-badge={acc.slot}
                          className="shrink-0 rounded-md bg-bg-hover/80 px-1.5 py-0.5 text-[10.5px] font-medium leading-[14px] text-ink-soft tabular-nums"
                        >
                          {t('antigravityAccountN', { n: acc.slot })}
                        </span>
                      )}
                      <span className="min-w-0 truncate text-[12.5px] font-semibold text-ink">
                        {accName}
                      </span>
                    </div>
                    {results.map((res) => {
                      const meta = antigravityWarmupOutcomeMeta(res);
                      const outcomeText = meta.rawError
                        ? meta.rawError
                        : meta.suffix
                          ? `${t(meta.key)} · ${meta.suffix}`
                          : t(meta.key);
                      return (
                        <div
                          key={res.channel}
                          data-warmup-channel-row={res.channel}
                          className="flex items-start justify-between gap-3 px-4 py-2.5 text-[12px] leading-4"
                        >
                          <span className="shrink-0 font-medium text-ink-soft">
                            {antigravityWarmupChannelLabel(res.channel)}
                          </span>
                          <span className={`min-w-0 break-words text-right ${meta.className}`}>
                            {outcomeText}
                          </span>
                        </div>
                      );
                    })}
                  </SettingGroup>
                );
              })
            )}
          </div>
        </div>
      </Sheet>
    </div>
  );
}
