import { useCallback, useEffect, useMemo, useState, type RefObject } from 'react';

import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import { dshPresetLabel } from '@shared/dshPresets';
import { effortLabel } from '@shared/format';
import { withCurrent } from '@shared/modelCatalog';
import { MAX_XAGENT_DISPATCH_TARGETS } from '@shared/xagentDispatch';
import { normalizeLinkedOverride } from '@shared/engineTargetDefaults';
import { engineLabel, type EngineId } from '@shared/types';
import type { useXAgentDraftController } from '@shared-ui/hooks/useXAgentDraftController';
import { useEngineTargetResolver } from '../../hooks/useEngineTargetResolver';
import { usePiCatalogLazyLoad } from '../../hooks/useEngineRoleSelection';
import { useEscClose } from '../../hooks/useEscClose';
import { useMenuAnimation } from '../../hooks/useMenuAnimation';
import { useLang, useT } from '../../i18n';
import { useChatStore } from '../../store/chatStore';
import { CollapsibleGroup } from '../CollapsibleGroup';
import { ENGINE_LABELS, EngineIcon, useEngineOrder } from '../EngineIcon';
import PopoverSurface from '../PopoverSurface';
import { Select } from '../Select';
import { Tip } from '../Tip';
import { ModelCatalogView } from './ModelPickerViews';
import { EFFORT_LABEL_KEYS } from './composerHelpers';

export interface XAgentPopoverProps {
  controller: ReturnType<typeof useXAgentDraftController>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  activeEngine?: EngineId;
  onActiveEngine: (engine?: EngineId) => void;
  anchorRef: RefObject<HTMLButtonElement>;
  autoExpandParams?: boolean;
}

export function XAgentPopover({
  controller,
  open,
  onOpenChange,
  activeEngine,
  onActiveEngine,
  anchorRef,
  autoExpandParams = false,
}: XAgentPopoverProps): JSX.Element {
  const t = useT();
  const lang = useLang();
  const availability = useChatStore((s) => s.engineAvailability);
  const engineOrder = useEngineOrder();
  const targets = controller.spec?.targets ?? [];
  const concrete = useMemo(() => targets.filter((target) => target.engine !== undefined), [targets]);
  const activeTarget = concrete.find((target) => target.engine === activeEngine) ?? concrete[0];
  const { menuOpen, leaving } = useMenuAnimation(open);
  const dismiss = useCallback(() => onOpenChange(false), [onOpenChange]);
  const { catalogs, resolveTarget } = useEngineTargetResolver(open);
  const { modelOptions } = catalogs;
  usePiCatalogLazyLoad(open, concrete.map((target) => target.engine));
  const [view, setView] = useState<'root' | 'models'>('root');
  const [paramsOpen, setParamsOpen] = useState(false);
  const [modelQuery, setModelQuery] = useState('');
  const close = useCallback(() => {
    if (view === 'models') setView('root');
    else dismiss();
  }, [dismiss, view]);
  useEscClose(open, close);

  useEffect(() => {
    if (activeEngine && concrete.some((target) => target.engine === activeEngine)) return;
    onActiveEngine(concrete[0]?.engine);
  }, [activeEngine, concrete, onActiveEngine]);
  useEffect(() => {
    setView('root');
    setModelQuery('');
  }, [activeEngine, open]);
  useEffect(() => {
    if (open && autoExpandParams) setParamsOpen(true);
  }, [autoExpandParams, open]);

  const activeEngineId = activeTarget?.engine;
  const dshPresets = catalogs.dshCatalog?.presets ?? [];
  const resolved = activeEngineId
    ? resolveTarget(activeEngineId, activeTarget, {
        dshPresets: engineSupportsAgentPreset(activeEngineId) ? dshPresets : undefined,
        fallbackToMaxEffort: false,
        unknownEffortPolicy: 'clear-when-no-efforts',
      })
    : undefined;
  const modelChoices = useMemo(() => {
    if (!activeEngineId) return [];
    return [...withCurrent(
      modelOptions(activeEngineId),
      resolved?.effectiveModelId || undefined,
      (value) => ({ value, label: value }),
    )];
  }, [activeEngineId, modelOptions, resolved?.effectiveModelId]);
  const efforts = resolved?.efforts ?? [];
  const effortLabelOf = (effort: string): string =>
    EFFORT_LABEL_KEYS[effort] ? t(EFFORT_LABEL_KEYS[effort]!) : effortLabel(effort);
  const activeModelLabel = resolved?.effectiveModelId
    ? (modelChoices.find((m) => m.value === resolved.effectiveModelId)?.label ?? resolved.effectiveModelId)
    : '';
  const activePresetLabel = resolved?.effectiveAgentPreset
    ? dshPresetLabel(
        dshPresets.find((p) => p.id === resolved.effectiveAgentPreset) ?? {
          id: resolved.effectiveAgentPreset,
          label: resolved.effectiveAgentPreset,
        },
        lang,
      )
    : '';
  const activeEffortLabel = resolved?.effectiveEffort ? effortLabelOf(resolved.effectiveEffort) : '';
  const paramSummary = [activeModelLabel, activeEffortLabel, activePresetLabel]
    .filter((value): value is string => Boolean(value))
    .join(' · ');

  return (
    <PopoverSurface
      open={menuOpen}
      leaving={leaving}
      anchorRef={anchorRef}
      align="top-start"
      gap={6}
      z="z-40"
      backdropZ="z-30"
      fitViewport
      onDismiss={dismiss}
      source="composer.xagent"
    >
      <div className="flex w-[312px] max-w-[calc(100vw-24px)] max-h-[min(420px,calc(100vh-120px))] flex-col overflow-hidden rounded-[18px] border border-line/70 bg-bg-input shadow-xl">
        {view === 'models' && activeEngineId && activeTarget ? (
          <ModelCatalogView
            choices={modelChoices}
            modelQuery={modelQuery}
            activeId={resolved?.effectiveModelId ?? ''}
            onBack={() => setView('root')}
            onQueryChange={setModelQuery}
            onPick={(modelId) => {
              if (modelId !== resolved?.effectiveModelId) {
                controller.updateTarget(
                  activeEngineId,
                  normalizeLinkedOverride(
                    {},
                    { modelId: modelId && modelId !== resolved?.defaultModelId ? modelId : undefined },
                    'undefined',
                  ),
                );
              }
              setView('root');
            }}
            title={ENGINE_LABELS[activeEngineId] ?? activeEngineId}
          />
        ) : (
          <>
            <div className="flex shrink-0 items-center justify-between px-3.5 pt-2.5 pb-1.5">
              <span className="text-[12px] font-semibold text-ink">{t('xagentTitle')}</span>
              {controller.active ? (
                <button type="button" onClick={controller.clear} className="text-[11px] text-ink-faint transition hover:text-ink">
                  {t('xagentClear')}
                </button>
              ) : null}
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain scroll-quiet p-2 pt-0">
              <div className="grid grid-cols-2 gap-0.5 rounded-2xl border border-line/65 bg-bg-panel p-1">
                {engineOrder.map((engine) => {
                  const selected = concrete.some((target) => target.engine === engine);
                  const unavailable = availability?.[engine] === false;
                  const atLimit = !selected && concrete.length >= MAX_XAGENT_DISPATCH_TARGETS;
                  const disabled = (unavailable && !selected) || atLimit;
                  const button = (
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => {
                        controller.toggleEngine(engine);
                        if (!selected && !atLimit) onActiveEngine(engine);
                      }}
                      className={`flex h-8 w-full items-center gap-1.5 rounded-xl px-2 text-left text-[12px] transition active:scale-[0.98] ${selected ? 'bg-bg font-medium text-ink shadow-sm' : 'text-ink-soft hover:bg-bg-hover hover:text-ink'} ${disabled ? 'opacity-40 cursor-not-allowed text-ink-faint' : ''}`}
                    >
                      <EngineIcon engine={engine} size={14} />
                      <span className="min-w-0 flex-1 truncate">{engineLabel(engine, { short: true })}</span>
                    </button>
                  );
                  return unavailable ? <Tip key={engine} content={t('engineNotDetectedTitle')}>{button}</Tip> : <div key={engine}>{button}</div>;
                })}
              </div>
              <CollapsibleGroup expanded={concrete.length > 0}>
                <div className="mt-1.5 border-t border-line/50 pt-1.5">
                  {concrete.length > 1 && activeEngineId ? (
                    <div className="mb-1.5 flex items-center gap-1 overflow-x-auto no-scrollbar">
                      {concrete.map((target) => (
                        <button
                          key={target.engine}
                          type="button"
                          onClick={() => onActiveEngine(target.engine)}
                          className={`shrink-0 rounded-full px-2 py-1 text-[11px] transition ${target.engine === activeEngineId ? 'bg-accent-soft font-medium text-accent' : 'text-ink-faint hover:bg-bg-hover hover:text-ink-soft'}`}
                        >
                          {target.engine ? engineLabel(target.engine, { short: true }) : ''}
                        </button>
                      ))}
                    </div>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => setParamsOpen((value) => !value)}
                    className="flex w-full items-center justify-between gap-2 rounded-xl px-2 py-1.5 text-[11.5px] text-ink-soft transition hover:bg-bg-hover"
                  >
                    <span className="min-w-0 truncate">{paramSummary || t('xagentModelEffortDefault')}</span>
                    <span className="shrink-0">{paramsOpen ? '▴' : '▾'}</span>
                  </button>
                  {paramsOpen && activeEngineId && activeTarget ? (
                    <div className="mt-1 space-y-1.5">
                      <button
                        type="button"
                        onClick={() => setView('models')}
                        className="flex w-full items-center justify-between gap-2 rounded-xl px-2 py-1.5 text-[11.5px] text-ink-soft transition hover:bg-bg-hover"
                      >
                        <span>{t('model')}</span>
                        <span className="min-w-0 truncate text-ink">{activeModelLabel || '—'}</span>
                      </button>
                      {efforts.length > 0 ? (
                        <div className="px-1">
                          <div className="px-1 pb-1 text-[11.5px] text-ink-soft">{t('effort')}</div>
                          <div className="flex flex-wrap gap-1">
                            {efforts.map((effort) => (
                              <button
                                key={effort}
                                type="button"
                                aria-pressed={resolved?.effectiveEffort === effort}
                                onClick={() =>
                                  controller.updateTarget(activeEngineId, {
                                    effort: effort === resolved?.defaultEffort ? undefined : effort,
                                  })
                                }
                                className={`rounded-lg px-2 py-1 text-[11px] font-medium transition ${resolved?.effectiveEffort === effort ? 'bg-bg-hover text-ink' : 'text-ink-faint hover:bg-bg-hover/60 hover:text-ink-soft'}`}
                              >
                                {effortLabelOf(effort)}
                              </button>
                            ))}
                          </div>
                        </div>
                      ) : null}
                      {engineSupportsAgentPreset(activeEngineId) && dshPresets.length > 0 ? (
                        <div className="flex items-center justify-between gap-2 px-2 py-1.5 text-[11.5px] text-ink-soft">
                          <span className="shrink-0">{t('agentPreset')}</span>
                          <Select
                            value={resolved?.effectiveAgentPreset ?? ''}
                            onChange={(agentPreset) =>
                              controller.updateTarget(activeEngineId, {
                                agentPreset: agentPreset && agentPreset !== resolved?.defaultAgentPreset ? agentPreset : undefined,
                              })
                            }
                            aria-label={t('agentPreset')}
                            className="min-w-0 max-w-[176px] flex-1"
                          >
                            {dshPresets.map((preset) => <option key={preset.id} value={preset.id}>{dshPresetLabel(preset, lang)}</option>)}
                          </Select>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </CollapsibleGroup>
            </div>
          </>
        )}
      </div>
    </PopoverSurface>
  );
}
