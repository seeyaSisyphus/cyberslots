import { useState, type ReactNode, type RefObject } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, Search, Users, X } from 'lucide-react';
import type { SessionProviderScope } from '@shared/codexProvider';
import {
  buildEffectiveModelOptions,
  filterModelOptions,
  formatSelectedModelLabel,
  shouldShowModelSearch,
  summarizeModelProviders,
  type ModelDisplayParts,
  type ModelOption,
} from '@shared/modelCatalog';
import { type SubagentCapability } from '@shared/subagentCapabilities';
import type { EngineId, OpencodeModelEntry, SubagentRole } from '@shared/types';
import type { SubagentRow } from '../../store/chatStore';
import { subagentInheritLabel, useT } from '../../i18n';
import { BrandSpinner } from '../brand';
import { ENGINE_LABELS } from '../EngineIcon';
import { HeightMorph } from '../HeightMorph';
import { ModelList } from '../ModelList';
import { ModelLoadingRow } from '../ModelLoadingRow';
import { ModelPillLabel } from '../ModelPillLabel';
import { Tip } from '../Tip';
import { CodexProviderSwitcher } from './CodexProviderSwitcher';
import { EffortSlider } from './ComposerBars';

/** 计算 ModelPicker 触发胶囊的展示元信息并统一收敛 disabled 点击切换守卫（从 Composer 抽离守 arch-budget-guard）。 */
export function resolveModelPickerTriggerState(input: {
  disabled: boolean;
  open: boolean;
  pillShouldShowProvider: boolean;
  hideModelProvider: boolean;
  activeShortParts: ModelDisplayParts;
  activeEndpointHost?: string;
  activeEndpointBaseUrl?: string;
  maybeRefreshEngineConfigs: () => Promise<unknown> | void;
  setOpen: (next: boolean) => void;
}): {
  showProviderInPill: boolean;
  providerHiddenByWidth: boolean;
  pillTipContent: ReactNode;
  toggle: () => void;
} {
  const showProviderInPill = input.pillShouldShowProvider && !input.hideModelProvider;
  const providerHiddenByWidth = input.pillShouldShowProvider && input.hideModelProvider;
  const pillTipLabel = input.pillShouldShowProvider ? input.activeShortParts.combined : input.activeShortParts.model;
  return {
    showProviderInPill,
    providerHiddenByWidth,
    pillTipContent: renderModelPillTip(pillTipLabel, input.activeEndpointHost, input.activeEndpointBaseUrl),
    toggle: () => {
      if (input.disabled) return;
      if (!input.open) void input.maybeRefreshEngineConfigs();
      input.setOpen(!input.open);
    },
  };
}

export function ModelPickerLoadingTrigger({
  btnRef,
  onClick,
  menu,
  disabled = false,
}: {
  btnRef: RefObject<HTMLButtonElement>;
  onClick: () => void;
  menu?: ReactNode;
  disabled?: boolean;
}): JSX.Element {
  const t = useT();
  const expanded = !disabled && Boolean(menu);
  return (
    <div className="relative flex min-w-0 shrink-0">
      <Tip content={t('ocModelLoading')}>
        <button
          ref={btnRef}
          type="button"
          data-model-loading-trigger=""
          aria-haspopup="menu"
          aria-expanded={expanded}
          aria-busy="true"
          aria-label={t('ocModelLoading')}
          disabled={disabled}
          onClick={onClick}
          className="flex h-8 cursor-pointer items-center rounded-full px-2.5 text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-45"
        >
          <span className="shrink-0" aria-hidden="true">
            <BrandSpinner size={12} color="var(--accent)" className="shrink-0" />
          </span>
        </button>
      </Tip>
      {!expanded && (
        <span role="status" aria-live="polite" className="sr-only">
          {t('ocModelLoading')}
        </span>
      )}
      {!disabled && menu}
    </div>
  );
}

/** 自定义 ACP 未收到模型目录（如旧模型失效回退 CLI 默认）时的诚实占位胶囊，避免底栏模型区整块消失。 */
export function ModelPickerCliDefaultTrigger(): JSX.Element {
  const t = useT();
  const label = t('customAcpCliDefaultModel');
  return (
    <div className="relative flex min-w-0 max-w-[min(280px,44vw)]">
      <Tip content={t('customAcpCliDefaultModelTip')}>
        <span
          role="status"
          tabIndex={0}
          data-model-cli-default-trigger=""
          className="flex h-8 min-w-0 max-w-full cursor-default select-none items-center gap-2 overflow-hidden rounded-full px-3 text-ui text-ink-faint outline-none focus-visible:ring-1 focus-visible:ring-accent/50"
        >
          <span className="min-w-0 truncate">{label}</span>
        </span>
      </Tip>
    </div>
  );
}

export function renderModelPillTip(
  pillLabel: string,
  endpointHost?: string,
  endpointBaseUrl?: string,
): ReactNode {
  if (!endpointHost) return pillLabel;
  return (
    <span className="block">
      <span>{pillLabel}</span>
      <span className="mt-0.5 block font-mono text-[10.5px] opacity-75">
        {endpointBaseUrl || endpointHost}
      </span>
    </span>
  );
}

export function OpenCodeDetailCard({
  detail,
  align,
}: {
  detail: OpencodeModelEntry;
  align: 'left' | 'right';
}): JSX.Element {
  const t = useT();
  return (
    <div className={`pointer-events-none absolute bottom-0 z-50 w-60 rounded-xl border border-line/70 bg-bg-input p-3 shadow-xl backdrop-blur-md ${align === 'left' ? 'left-full ml-2' : 'right-full mr-2'}`}>
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span className="min-w-0 truncate text-ui font-semibold text-ink">
          {detail.displayName ?? detail.modelID}
        </span>
      </div>
      <div className="mb-2 truncate font-mono text-[10px] text-ink-faint">
        {detail.slug}
      </div>
      <div className="space-y-1 text-[10.5px] leading-4 text-ink-soft">
        <div className="flex justify-between gap-3">
          <span className="shrink-0 text-ink-faint">{t('ocDetailCapability')}</span>
          <span className="min-w-0 truncate text-right">
            {[
              detail.toolCall && 'Tool calling',
              detail.reasoning && 'Reasoning',
              detail.attachment && t('ocDetailAttachment'),
            ]
              .filter(Boolean)
              .join(' · ') || '—'}
          </span>
        </div>
        <div className="flex justify-between gap-3">
          <span className="shrink-0 text-ink-faint">{t('ocDetailIO')}</span>
          <span className="min-w-0 truncate text-right">
            {`${(detail.inputModalities ?? ['text']).join(',')} → ${(detail.outputModalities ?? ['text']).join(',')}`}
          </span>
        </div>
        <div className="flex justify-between gap-3">
          <span className="shrink-0 text-ink-faint">{t('ocDetailPrice')}</span>
          <span className="min-w-0 truncate text-right">
            {detail.costInput == null && detail.costOutput == null
              ? t('ocDetailUnpriced')
              : `In $${detail.costInput ?? '?'} · Out $${detail.costOutput ?? '?'}`}
          </span>
        </div>
      </div>
    </div>
  );
}

export function ModelPickerDashboard({
  activeParts,
  endpointHost,
  endpointBaseUrl,
  showProviderHost = false,
  resolved,
  effortDisplay,
  effortItemLabel,
  onOpenModels,
  onSelectEffort,
  showSubagentEntry,
  kimiUnifiedVisible,
  kimiUnifiedModel,
  subagentSpecificCount,
  subagentCount,
  onOpenSubagents,
}: {
  activeParts: ModelDisplayParts;
  endpointHost?: string;
  endpointBaseUrl?: string;
  showProviderHost?: boolean;
  resolved: { index: number; options: string[]; value: string; explicit?: boolean } | null;
  effortDisplay: string;
  effortItemLabel: (e: string) => string;
  onOpenModels: () => void;
  onSelectEffort: (i: number) => void;
  showSubagentEntry: boolean;
  kimiUnifiedVisible: boolean;
  kimiUnifiedModel?: string;
  subagentSpecificCount: number;
  subagentCount: number;
  onOpenSubagents: () => void;
}): JSX.Element {
  const t = useT();
  const [previewIdx, setPreviewIdx] = useState<number | null>(null);
  const shownEffortLabel =
    resolved && previewIdx !== null && resolved.options[previewIdx]
      ? effortItemLabel(resolved.options[previewIdx]!)
      : effortDisplay;
  const shownEffortValue =
    resolved && previewIdx !== null && resolved.options[previewIdx]
      ? resolved.options[previewIdx]
      : resolved?.value;
  const headingTip = renderModelPillTip(activeParts.combined, endpointHost, endpointBaseUrl);
  return (
    <div className="space-y-3 p-3">
      <div>
        <button
          type="button"
          onClick={onOpenModels}
          className="group flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl px-2 py-1.5 text-center transition hover:bg-bg-hover active:scale-[0.99]"
        >
          <span className="shrink-0 text-accent text-[12px]">✦</span>
          {/* 长 `provider/模型名` 在 320px 浮层里复用输入框同款 ModelPillLabel：优先保模型名，Provider 柔和上限截断；溢出或有自定义端点时 Tip 展示完整组合与脱敏地址。 */}
          <Tip content={headingTip} onlyOverflow={!endpointHost} overflowScope="children">
            <span className="min-w-0 text-[13.5px]">
              <ModelPillLabel
                parts={activeParts}
                showProvider={Boolean(activeParts.provider)}
                modelClassName="font-semibold text-ink transition-colors group-hover:text-accent"
                providerClassName="font-normal text-ink-faint"
              />
            </span>
          </Tip>
          <ChevronRight size={13} className="shrink-0 text-ink-faint transition-transform group-hover:translate-x-0.5 group-hover:text-ink" />
        </button>
        {showProviderHost && endpointHost && (
          <Tip content={endpointBaseUrl || endpointHost} onlyOverflow>
            <div
              data-model-dashboard-host=""
              className="mt-0.5 truncate px-4 text-center font-mono text-[10.5px] text-ink-faint/80"
            >
              {endpointHost}
            </div>
          </Tip>
        )}
      </div>

      <HeightMorph open={!!resolved} duration={180}>
        {resolved ? (
          <div className="space-y-1.5 px-1 pt-0.5">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-medium text-ink-faint">{t('effort')}</span>
              <span className="text-[12px] font-medium text-ink transition-colors duration-200">
                {shownEffortLabel}
              </span>
            </div>
            <div className="py-0.5">
              <EffortSlider
                index={resolved.index}
                count={resolved.options.length}
                followDefault={resolved.explicit === false}
                valueText={shownEffortLabel}
                onSelect={onSelectEffort}
                onPreviewChange={setPreviewIdx}
              />
            </div>
            {resolved.options.length > 1 && (
              <div className="flex justify-between px-0.5 text-[10px] text-ink-faint transition-opacity duration-200">
                {resolved.options.map((e) => (
                  <span
                    key={e}
                    className={`transition-colors duration-150 ${e === shownEffortValue ? 'font-semibold text-ink' : ''}`}
                  >
                    {effortItemLabel(e)}
                  </span>
                ))}
              </div>
            )}
          </div>
        ) : null}
      </HeightMorph>

      {(showSubagentEntry || kimiUnifiedVisible) && (
        <button
          onClick={onOpenSubagents}
          className="group flex w-full cursor-pointer items-center justify-between rounded-lg px-2 py-1 text-left text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-[0.99]"
        >
          <div className="flex min-w-0 flex-1 items-center gap-1.5 text-[11px]">
            <Users size={12} className="shrink-0 text-ink-faint transition-colors group-hover:text-ink" />
            <span className="truncate">
              {t('subagentModels')} ({kimiUnifiedVisible
                ? ((kimiUnifiedModel ?? 'inherit') === 'inherit' ? '0' : '1') + '/1'
                : `${subagentSpecificCount}/${subagentCount}`})
            </span>
          </div>
          <ChevronRight size={12} className="shrink-0 text-ink-faint transition-transform group-hover:translate-x-0.5 group-hover:text-ink" />
        </button>
      )}
    </div>
  );
}

export interface ModelCatalogCodexProviderProps {
  scope: SessionProviderScope;
  browsingProviderId: string;
  browsingDifferentProvider: boolean;
  loading: boolean;
  switching: boolean;
  catalogError?: string;
  onSelectProvider: (providerId: string) => void;
}

export function ModelCatalogView({
  choices,
  showGroups,
  showProviderHost = false,
  modelQuery,
  activeId,
  loading = false,
  disableChoices = false,
  onBack,
  onQueryChange,
  onPick,
  onHover,
  title,
  codexProvider,
  hiddenChoiceIds,
}: {
  choices: ModelOption[];
  showGroups?: boolean;
  showProviderHost?: boolean;
  modelQuery: string;
  activeId: string;
  /** 会话启动期或异步目录拉取中：顶部展示统一加载行。 */
  loading?: boolean;
  /** 仅禁用确认由 current 合成的启动兜底项；独立目录加载不得禁用已有候选。 */
  disableChoices?: boolean;
  onBack: () => void;
  onQueryChange: (v: string) => void;
  onPick: (id: string) => void;
  onHover?: (slug: string | null) => void;
  title?: string;
  codexProvider?: ModelCatalogCodexProviderProps;
  /** 被隐藏的 Codex 模型 slug：自定义模型入口不得绕过展示黑名单。 */
  hiddenChoiceIds?: ReadonlySet<string>;
}): JSX.Element {
  const t = useT();
  const effectiveShowGroups = showGroups ?? summarizeModelProviders(choices).isMultiProvider;
  const shown = filterModelOptions(choices, modelQuery);
  const trimmedQuery = modelQuery.trim();
  const browsingChoice = codexProvider?.scope.providers.find((p) => p.id === codexProvider.browsingProviderId);
  const browsingBlocked = Boolean(
    codexProvider &&
      ((!browsingChoice?.ready && !browsingChoice?.authUnknown) ||
        browsingChoice?.invalidReason ||
        codexProvider.switching),
  );
  const showSearch = Boolean(codexProvider) || shouldShowModelSearch(choices.length);
  const canUseCustomModel =
    Boolean(codexProvider && trimmedQuery && !browsingBlocked && !hiddenChoiceIds?.has(trimmedQuery)) &&
    !choices.some((c) => c.value === trimmedQuery);
  const listActiveId = codexProvider?.browsingDifferentProvider ? '' : activeId;
  const sessionLoading = loading && !codexProvider?.browsingDifferentProvider;
  const codexEmptyLoading = Boolean(codexProvider?.loading && choices.length === 0);
  const showTopLoadingRow = sessionLoading && !codexEmptyLoading;
  const showSwitcherSpinner = Boolean(codexProvider?.loading && !codexEmptyLoading && !sessionLoading);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-1.5 border-b border-line/60 px-2.5 pb-2 pt-1.5">
        <button
          onClick={onBack}
          data-nav="back"
          className="group flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-left text-ui transition hover:bg-bg-hover active:scale-[0.98]"
        >
          <ChevronLeft size={14} className="shrink-0 text-ink-faint transition-colors group-hover:text-ink" />
          <span className="font-medium text-[12.5px] text-ink">{t('back')}</span>
        </button>
        {showSearch ? (
          <div className="relative min-w-0 flex-1">
            <input
              type="text"
              autoFocus
              value={modelQuery}
              onChange={(e) => onQueryChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && canUseCustomModel) {
                  e.preventDefault();
                  onPick(trimmedQuery);
                }
              }}
              placeholder={codexProvider ? t('codexProviderCustomModelPlaceholder') : t('ocSearchModel')}
              className="h-7 w-full rounded-lg border border-line/60 bg-bg pl-7 pr-6 text-[12px] text-ink outline-none placeholder:text-ink-faint focus:border-accent/60"
            />
            <Search size={12} className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-ink-faint" />
            {modelQuery && (
              <button
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onQueryChange('')}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 text-ink-faint hover:text-ink"
              >
                <X size={12} />
              </button>
            )}
          </div>
        ) : (
          <span className="ml-auto pr-1 text-[11px] font-medium text-ink-faint">{title ?? t('model')}</span>
        )}
      </div>

      {codexProvider && (
        <CodexProviderSwitcher
          scope={codexProvider.scope}
          browsingProviderId={codexProvider.browsingProviderId}
          showProviderHost={showProviderHost}
          loading={showSwitcherSpinner}
          switching={codexProvider.switching}
          onSelectProvider={codexProvider.onSelectProvider}
        />
      )}

      {showTopLoadingRow && (
        <div className="shrink-0 px-1.5 pt-1">
          <ModelLoadingRow variant="list" />
        </div>
      )}

      <div className="min-h-0 max-h-80 overflow-y-auto overscroll-contain px-1.5 py-1">
        {canUseCustomModel && (
          <button
            type="button"
            onClick={() => onPick(trimmedQuery)}
            className="mb-1 flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg bg-accent/10 px-2.5 py-1.5 text-left text-[12px] font-medium text-accent transition hover:bg-accent/15"
          >
            <span className="min-w-0 truncate">
              {t('codexProviderCustomModelUse', { model: trimmedQuery })}
            </span>
          </button>
        )}
        {codexEmptyLoading ? (
          <ModelLoadingRow variant="list" label={t('codexProviderCatalogLoading')} />
        ) : (
          <ModelList
            items={browsingBlocked || disableChoices ? shown.map((item) => ({ ...item, disabled: true })) : shown}
            showGroups={effectiveShowGroups}
            showGroupHost={showProviderHost}
            showRowHost={showProviderHost && !effectiveShowGroups && Boolean(trimmedQuery)}
            current={listActiveId}
            onPick={onPick}
            onHover={onHover}
            emptyText={
              sessionLoading && !(choices.length > 0 && trimmedQuery)
                ? undefined
                : codexProvider && !trimmedQuery
                  ? codexProvider.catalogError || t('codexProviderCatalogEmpty')
                  : t('ocNoMatch')
            }
          />
        )}
      </div>
    </div>
  );
}

export function ModelSubagentsView({
  subagentCap,
  subagentEngine,
  subagentConflict,
  conflictEnv,
  kimiUnifiedVisible,
  kimiUnified,
  kimiSubagentModelOptions,
  subagentRows,
  expandedSlug,
  subagentOptions,
  modelOptionOf,
  effectBusy,
  labelFor,
  onBack,
  onGoEngineSettings,
  onSaveKimiSubagent,
  onToggleExpand,
  onPickSubagentModel,
}: {
  subagentCap: SubagentCapability | null;
  subagentEngine: EngineId | undefined;
  subagentConflict: boolean;
  conflictEnv?: string;
  kimiUnifiedVisible: boolean;
  kimiUnified?: { model?: string; force?: boolean };
  kimiSubagentModelOptions: readonly ModelOption[];
  subagentRows: Array<SubagentRole & SubagentRow>;
  expandedSlug: string | null;
  subagentOptions: string[];
  modelOptionOf: (id: string) => ModelOption;
  effectBusy: boolean;
  labelFor: (id: string) => string;
  onBack: () => void;
  onGoEngineSettings: (engine: EngineId) => void;
  onSaveKimiSubagent: (patch: { model: string; force: boolean }) => void;
  onToggleExpand: (slug: string | null) => void;
  onPickSubagentModel: (roleSlug: string, model: string, changed: boolean) => void;
}): JSX.Element {
  const t = useT();
  const baseSubagentItems = subagentOptions.filter((m) => m !== 'inherit').map(modelOptionOf);
  const kimiMultiProvider = summarizeModelProviders(kimiSubagentModelOptions).isMultiProvider;
  const subagentDisplayFor = (roleSlug: string, model: string): string => {
    if (model === 'inherit') return subagentInheritLabel(t, subagentEngine, roleSlug);
    const items = buildEffectiveModelOptions({
      fullOptions: baseSubagentItems,
      current: model,
      sentinel: { value: 'inherit', label: subagentInheritLabel(t, subagentEngine, roleSlug) },
      makeGhost: modelOptionOf,
    });
    return formatSelectedModelLabel(items, model, summarizeModelProviders(items).isMultiProvider, labelFor(model));
  };
  return (
    <div className="flex flex-col">
      <div className="flex shrink-0 items-center gap-1.5 border-b border-line/60 px-2.5 pb-2 pt-1.5">
        <button
          onClick={onBack}
          className="group flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-left text-ui transition hover:bg-bg-hover active:scale-[0.98]"
        >
          <ChevronLeft size={14} className="shrink-0 text-ink-faint transition-colors group-hover:text-ink" />
          <span className="font-medium text-[12.5px] text-ink">{t('subagentModels')}</span>
        </button>
        <span className="ml-auto shrink-0 rounded-md bg-bg-hover px-1.5 py-0.5 text-[10px] text-ink-faint">
          {subagentCap?.scope === 'global' ? t('subagentScopeEngine') : t('subagentScopeSession')}
        </span>
      </div>
      <div className="min-h-0 max-h-80 overflow-y-auto overscroll-contain px-1.5 py-1">
        {subagentConflict && (
          <div className="mx-3 my-1 rounded-md bg-warn/10 px-2 py-1.5 text-[10.5px] leading-4 text-warn">
            {t('subagentEnvConflict', { env: String(conflictEnv ?? '') })}
          </div>
        )}
        {subagentCap?.scope === 'global' && subagentEngine ? (
          <div className="px-3 py-2">
            <p className="mb-1.5 text-[10.5px] leading-4 text-ink-faint">
              {t('subagentReadonlyHint', { engine: ENGINE_LABELS[subagentEngine] })}
            </p>
            {kimiUnifiedVisible ? (
              <div className="flex items-center justify-between gap-2 rounded-lg bg-bg-hover/60 px-2 py-1.5">
                <span className="text-[11px] text-ink-soft">{t('kimiSubagentCardTitle')}</span>
                <span className="min-w-0 truncate font-mono text-[10.5px] text-ink">
                  {(kimiUnified?.model ?? 'inherit') === 'inherit'
                    ? t('subagentFollowMain')
                    : formatSelectedModelLabel(
                        kimiSubagentModelOptions,
                        kimiUnified!.model!,
                        kimiMultiProvider,
                        kimiUnified!.model!,
                      )}
                </span>
              </div>
            ) : (
              subagentRows.map((row) => (
                <div key={row.slug} className="flex items-center justify-between gap-2 px-0.5 py-1">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className="w-4 shrink-0 text-center text-[12px]">{row.icon ?? ''}</span>
                    <span className="truncate text-[11.5px] text-ink-soft">{row.displayName}</span>
                  </span>
                  <span className="min-w-0 shrink-0 truncate font-mono text-[10.5px] text-ink-faint">
                    {subagentDisplayFor(row.slug, row.effective)}
                  </span>
                </div>
              ))
            )}
            <button
              onClick={() => onGoEngineSettings(subagentEngine)}
              className="mt-1.5 flex items-center gap-1 rounded-lg px-1.5 py-1 text-[11px] text-accent transition hover:bg-bg-hover"
            >
              {t('subagentGoEngineSettings')} <ChevronRight size={11} />
            </button>
          </div>
        ) : null}
        {kimiUnifiedVisible && subagentCap?.scope !== 'global' && (
          <div className="px-1 py-1">
            <div className="px-3 pb-1 pt-0.5">
              <span className="block text-[10px] text-ink-faint">{t('kimiSubagentCardHint')}</span>
            </div>
            <ModelList
              items={kimiSubagentModelOptions}
              showGroups={kimiMultiProvider}
              current={kimiUnified?.model ?? 'inherit'}
              onPick={(m) => onSaveKimiSubagent({ model: m, force: false })}
            />
            <label className="mt-1 flex items-center gap-2 border-t border-line px-3 py-1.5">
              <input
                type="checkbox"
                disabled={(kimiUnified?.model ?? 'inherit') === 'inherit'}
                checked={kimiUnified?.force === true}
                onChange={(e) => onSaveKimiSubagent({ model: kimiUnified?.model ?? 'inherit', force: e.target.checked })}
              />
              <span className="text-[11px] text-ink-soft">{t('kimiSubagentForce')}</span>
            </label>
          </div>
        )}
        {!kimiUnifiedVisible && subagentCap?.scope !== 'global' && subagentRows.map((row) => {
          const expanded = expandedSlug === row.slug;
          const rowItems = buildEffectiveModelOptions({
            fullOptions: baseSubagentItems,
            current: row.effective,
            sentinel: { value: 'inherit', label: subagentInheritLabel(t, subagentEngine, row.slug) },
            makeGhost: modelOptionOf,
          });
          const rowMultiProvider = summarizeModelProviders(rowItems).isMultiProvider;
          const value =
            row.effective === 'inherit'
              ? subagentInheritLabel(t, subagentEngine, row.slug)
              : formatSelectedModelLabel(rowItems, row.effective, rowMultiProvider, labelFor(row.effective));
          return (
            <div key={row.slug}>
              <button
                disabled={subagentConflict}
                onClick={() => onToggleExpand(expanded ? null : row.slug)}
                className="block w-full px-3 py-1.5 text-left transition hover:bg-bg-hover disabled:cursor-default disabled:opacity-50"
              >
                <span className="flex items-center gap-2">
                  <span className="w-4 shrink-0 text-center text-[12px]">{row.icon ?? ''}</span>
                  <span className="min-w-0 flex-1 truncate text-ui font-medium text-ink">{row.displayName}</span>
                  <span className="shrink-0 rounded bg-bg-hover px-1.5 py-0.5 text-[10.5px] text-ink-soft">
                    {value}
                  </span>
                  {expanded ? <ChevronDown size={12} className="shrink-0 text-ink-faint" /> : <ChevronRight size={12} className="shrink-0 text-ink-faint" />}
                </span>
                <span className="mt-0.5 block truncate pl-6 text-[10px] text-ink-faint">{row.description}</span>
              </button>
              {expanded && !subagentConflict && (
                <div className="pb-1">
                  <ModelList
                    className="pl-6"
                    items={rowItems}
                    showGroups={rowMultiProvider}
                    current={row.effective}
                    onPick={(m) => onPickSubagentModel(row.slug, m, m !== row.effective)}
                  />
                </div>
              )}
            </div>
          );
        })}
        {!subagentCap?.hotApply && subagentCap?.scope !== 'global' && effectBusy && (
          <p className="border-t border-line/60 px-3 pb-1 pt-1.5 text-[10.5px] leading-4 text-ink-faint">
            {t('subagentApplyBusyHint')}
          </p>
        )}
      </div>
    </div>
  );
}
