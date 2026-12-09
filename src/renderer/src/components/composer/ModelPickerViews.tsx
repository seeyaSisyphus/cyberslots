import { useState } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, Search, Users, X } from 'lucide-react';
import { filterModelOptions, shouldShowModelSearch, withCurrent, type ModelOption } from '@shared/modelCatalog';
import { isValidSubagentModel, type SubagentCapability } from '@shared/subagentCapabilities';
import type { EngineId, KimiConfigModel, OpencodeModelEntry, SubagentRole } from '@shared/types';
import type { SubagentRow } from '../../store/chatStore';
import { subagentInheritLabel, useT } from '../../i18n';
import { ENGINE_LABELS } from '../EngineIcon';
import { HeightMorph } from '../HeightMorph';
import { ModelList } from '../ModelList';
import { Tip } from '../Tip';
import { DropdownItem, EffortSlider } from './ComposerBars';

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
  activeLabel,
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
  activeLabel: string;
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
  return (
    <div className="space-y-3 p-3">
      <button
        type="button"
        onClick={onOpenModels}
        className="group flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl px-2 py-1.5 text-center transition hover:bg-bg-hover active:scale-[0.99]"
      >
        <span className="shrink-0 text-accent text-[12px]">✦</span>
        {/* 长 `provider/模型名` 在 320px 浮层里会被 truncate 掉模型名尾部：截断时才弹完整组合（Tooltip 规范：禁原生 title）。 */}
        <Tip content={activeLabel} onlyOverflow>
          <span className="truncate text-[13.5px] font-semibold text-ink transition-colors group-hover:text-accent">
            {activeLabel}
          </span>
        </Tip>
        <ChevronRight size={13} className="shrink-0 text-ink-faint transition-transform group-hover:translate-x-0.5 group-hover:text-ink" />
      </button>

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

export function ModelCatalogView({
  choices,
  modelQuery,
  activeId,
  onBack,
  onQueryChange,
  onPick,
  onHover,
  title,
}: {
  choices: ModelOption[];
  modelQuery: string;
  activeId: string;
  onBack: () => void;
  onQueryChange: (v: string) => void;
  onPick: (id: string) => void;
  onHover?: (slug: string | null) => void;
  title?: string;
}): JSX.Element {
  const t = useT();
  const shown = filterModelOptions(choices, modelQuery);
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
        {shouldShowModelSearch(choices.length) ? (
          <div className="relative min-w-0 flex-1">
            <input
              type="text"
              autoFocus
              value={modelQuery}
              onChange={(e) => onQueryChange(e.target.value)}
              placeholder={t('ocSearchModel')}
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

      <div className="min-h-0 max-h-80 overflow-y-auto overscroll-contain px-1.5 py-1">
        <ModelList
          items={shown}
          current={activeId}
          onPick={onPick}
          onHover={onHover}
          emptyText={t('ocNoMatch')}
        />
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
  kimiModels,
  subagentRows,
  expandedSlug,
  subagentOptions,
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
  kimiModels: KimiConfigModel[];
  subagentRows: Array<SubagentRole & SubagentRow>;
  expandedSlug: string | null;
  subagentOptions: string[];
  effectBusy: boolean;
  labelFor: (id: string) => string;
  onBack: () => void;
  onGoEngineSettings: (engine: EngineId) => void;
  onSaveKimiSubagent: (patch: { model: string; force: boolean }) => void;
  onToggleExpand: (slug: string | null) => void;
  onPickSubagentModel: (roleSlug: string, model: string, changed: boolean) => void;
}): JSX.Element {
  const t = useT();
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
                <span className="shrink-0 font-mono text-[10.5px] text-ink">
                  {(kimiUnified?.model ?? 'inherit') === 'inherit' ? t('subagentFollowMain') : kimiUnified?.model}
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
                    {row.effective === 'inherit' ? subagentInheritLabel(t, subagentEngine, row.slug) : labelFor(row.effective)}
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
            <DropdownItem
              active={(kimiUnified?.model ?? 'inherit') === 'inherit'}
              onClick={() => onSaveKimiSubagent({ model: 'inherit', force: false })}
            >
              <span className="pl-6">{t('subagentFollowMain')}</span>
            </DropdownItem>
            {kimiModels
              .filter((m) => (subagentEngine ? isValidSubagentModel(subagentEngine, m.alias) : false))
              .map((m) => (
                <DropdownItem
                  key={m.alias}
                  active={kimiUnified?.model === m.alias}
                  onClick={() => onSaveKimiSubagent({ model: m.alias, force: false })}
                >
                  <span className="pl-6">{m.alias}</span>
                </DropdownItem>
              ))}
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
          const value = row.effective === 'inherit' ? subagentInheritLabel(t, subagentEngine, row.slug) : labelFor(row.effective);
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
                    items={withCurrent(
                      [
                        { value: 'inherit', label: subagentInheritLabel(t, subagentEngine, row.slug) },
                        ...subagentOptions
                          .filter((m) => m !== 'inherit')
                          .map((m) => ({ value: m, label: labelFor(m) })),
                      ],
                      row.effective,
                      (v) => ({
                        value: v,
                        label: v === 'inherit' ? subagentInheritLabel(t, subagentEngine, row.slug) : labelFor(v),
                      }),
                      'inherit',
                    )}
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
