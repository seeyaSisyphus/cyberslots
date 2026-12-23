import { useEffect, useMemo, useState } from 'react';
import { X } from 'lucide-react';

import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import { dshPresetLabel } from '@shared/dshPresets';
import { effortLabel } from '@shared/format';
import { engineLabel, type EngineId as SharedEngineId } from '@shared/types';
import { normalizeLinkedOverride } from '@shared/engineTargetDefaults';
import { MAX_XAGENT_DISPATCH_TARGETS, sanitizeXAgentDispatch, type XAgentDispatchSpec } from '@shared/xagentDispatch';
import { useXAgentDraftController } from '@shared-ui/hooks/useXAgentDraftController';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { useI18nStore, useT } from '../i18n';
import { client, useRemoteStore } from '../store/remoteStore';
import type { EngineInfo } from '../rpc/protocol';
import { haptics } from '../services/haptics';
import { deriveEngineTargetModel, xagentOverrideModelLabel } from './engineTargetModel';
import { refreshEngineSettingsCatalog, useEngineSettingsCatalogState } from '../hooks/useEngineSettingsCatalog';
import { EngineCatalogDegradedNotice } from './EngineCatalogDegradedNotice';
import { EnginePicker } from './EnginePicker';
import { SelectSheet } from './SelectSheet';
import { Sheet } from './Sheet';

export interface XAgentConfigSheetProps {
  open: boolean;
  onClose: () => void;
  spec?: XAgentDispatchSpec;
  onChange: (spec?: XAgentDispatchSpec) => void;
  engines: EngineInfo[];
  focusEngine?: SharedEngineId;
}

export function XAgentConfigSheet({ open, onClose, spec, onChange, engines, focusEngine }: XAgentConfigSheetProps): JSX.Element {
  const t = useT();
  const locale = useI18nStore((state) => state.locale);
  const [draft, setDraft] = useState<XAgentDispatchSpec | undefined>(() => sanitizeXAgentDispatch(spec));
  const [activeEngine, setActiveEngine] = useState<SharedEngineId | undefined>(() => sanitizeXAgentDispatch(spec)?.targets[0]?.engine);
  const { catalog, loading: catalogLoading, error: catalogError } = useEngineSettingsCatalogState(open);
  const [fallbackEngines, setFallbackEngines] = useState<EngineInfo[]>([]);
  const [selector, setSelector] = useState<'model' | 'effort' | 'preset' | null>(null);
  useBackIntercept(open, onClose, { modal: 'xagent-config' });

  useEffect(() => {
    if (!open) {
      setSelector(null);
      return;
    }
    const current = sanitizeXAgentDispatch(spec);
    setDraft(current);
    setActiveEngine(current?.targets.find((target) => target.engine === focusEngine)?.engine ?? current?.targets[0]?.engine);
    setSelector(null);
  }, [open]);

  useEffect(() => {
    if (!open || !focusEngine) return;
    setActiveEngine((prev) => (draft?.targets.some((target) => target.engine === focusEngine) ? focusEngine : prev));
  }, [open, focusEngine, draft]);

  useEffect(() => {
    if (!open || engines.length > 0) return;
    let cancelled = false;
    void client.call<EngineInfo[]>('engine.listAvailable', {}, 30_000)
      .then((value) => {
        if (!cancelled && Array.isArray(value)) setFallbackEngines(value);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [open, engines.length]);

  const hadSpec = Boolean(sanitizeXAgentDispatch(spec));
  const effectiveEngines = engines.length > 0 ? engines : fallbackEngines;
  const engineDefaults = useRemoteStore((state) => state.settings?.engineDefaults);
  const controller = useXAgentDraftController({
    spec: draft,
    onChange: setDraft,
    engineLabel: (engine) => engineLabel(engine, { short: true }),
    modelLabel: (target) => xagentOverrideModelLabel(target, catalog, locale),
    effortLabel,
  });
  const concrete = useMemo(() => controller.spec?.targets ?? [], [controller.spec]);
  const activeTarget = concrete.find((target) => target.engine === activeEngine) ?? concrete[0];
  useEffect(() => {
    if (activeEngine && concrete.some((target) => target.engine === activeEngine)) return;
    setActiveEngine(concrete[0]?.engine);
  }, [activeEngine, concrete]);

  const activeCatalog = activeTarget?.engine;
  const presetOptions = useMemo(
    () => (activeCatalog && engineSupportsAgentPreset(activeCatalog) ? (catalog[activeCatalog]?.presets ?? []) : []),
    [activeCatalog, catalog],
  );
  const targetModel = useMemo(
    () =>
      activeCatalog
        ? deriveEngineTargetModel({
            engine: activeCatalog,
            target: activeTarget,
            catalog,
            engineDefaults,
            locale,
            showAgentPreset: true,
            effortLabel,
            fallbackToMaxEffort: false,
            unknownEffortPolicy: 'clear-when-no-efforts',
          })
        : undefined,
    [activeCatalog, activeTarget, catalog, engineDefaults, locale],
  );
  const resolved = targetModel?.resolved;
  const activePresetLabel = resolved?.effectiveAgentPreset
    ? dshPresetLabel(
        presetOptions.find((preset) => preset.id === resolved.effectiveAgentPreset) ?? {
          id: resolved.effectiveAgentPreset,
          label: resolved.effectiveAgentPreset,
        },
        locale,
      )
    : '';
  const activeEffortLabel = resolved?.effectiveEffort
    ? targetModel?.efforts.find((option) => option.value === resolved.effectiveEffort)?.label ?? effortLabel(resolved.effectiveEffort)
    : '';
  const activeEngineId = activeTarget?.engine;

  return (
    <>
      <Sheet open={open} onClose={onClose} dock dismissable={false}>
        <div className="flex shrink-0 items-center justify-between px-4 pt-4 pb-2">
          <h3 className="text-[15px] font-semibold text-ink">{t('xagentTitle')}</h3>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('close')}
            className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition active:bg-bg-hover active:scale-95"
          >
            <X size={16} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain scroll-quiet px-4 pb-2">
          <EngineCatalogDegradedNotice
            catalog={catalog}
            engineIds={[activeCatalog]}
            onRetry={refreshEngineSettingsCatalog}
            loading={catalogLoading}
            failed={catalogError}
          />
          <EnginePicker
            engines={effectiveEngines}
            engineId={activeEngine ?? ''}
            selectedIds={concrete.map((target) => target.engine)}
            maxSelected={MAX_XAGENT_DISPATCH_TARGETS}
            onSelect={(id) => {
              const engine = id as SharedEngineId;
              const selected = concrete.some((target) => target.engine === engine);
              controller.toggleEngine(engine);
              if (!selected) setActiveEngine(engine);
            }}
          />
          {activeTarget && activeEngineId ? (
            <div className="mt-3">
              {concrete.length > 1 ? (
                <div className="mb-2 flex items-center gap-1.5 overflow-x-auto no-scrollbar">
                  {concrete.map((target) => (
                    <button
                      key={target.engine}
                      type="button"
                      onClick={() => {
                        haptics.selection();
                        setActiveEngine(target.engine);
                      }}
                      className={`shrink-0 rounded-full px-2.5 py-1 text-[11px] font-medium transition ${target.engine === activeEngineId ? 'bg-accent-soft text-accent' : 'bg-bg-panel/75 text-ink-faint active:bg-bg-hover'}`}
                    >
                      {engineLabel(target.engine, { short: true })}
                    </button>
                  ))}
                </div>
              ) : null}
              <div className="overflow-hidden rounded-2xl bg-bg-panel/75 divide-y divide-[color-mix(in_srgb,var(--line)_40%,transparent)]">
                <button
                  type="button"
                  onClick={() => {
                    haptics.impact('light');
                    setSelector('model');
                  }}
                  className="flex min-h-[44px] w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left text-[13px] active:bg-bg-hover"
                >
                  <span className="text-ink-soft">{t('model')}</span>
                  <span className="min-w-0 truncate text-ink">{targetModel?.modelShortText || '—'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    haptics.impact('light');
                    setSelector('effort');
                  }}
                  disabled={!targetModel || targetModel.effortDisabled}
                  className="flex min-h-[44px] w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left text-[13px] active:bg-bg-hover disabled:opacity-45"
                >
                  <span className="text-ink-soft">{t('thinking')}</span>
                  <span className="text-ink-soft">{activeEffortLabel || '—'}</span>
                </button>
                {engineSupportsAgentPreset(activeEngineId) && presetOptions.length > 0 ? (
                  <button
                    type="button"
                    onClick={() => {
                      haptics.impact('light');
                      setSelector('preset');
                    }}
                    className="flex min-h-[44px] w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left text-[13px] active:bg-bg-hover"
                  >
                    <span className="text-ink-soft">{t('agentPreset')}</span>
                    <span className="text-ink-soft">{activePresetLabel || '—'}</span>
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-2.5 px-4 pt-2 pb-4">
          {controller.active ? (
            <button
              type="button"
              onClick={() => {
                setDraft(undefined);
                onChange(undefined);
                onClose();
              }}
              className="h-10 rounded-full bg-bg-panel px-4 text-[13px] font-medium text-ink-soft transition active:scale-95"
            >
              {t('xagentClear')}
            </button>
          ) : null}
          <button
            type="button"
            disabled={!controller.active && !hadSpec}
            onClick={() => {
              haptics.impact('light');
              onChange(draft);
              onClose();
            }}
            className="h-10 flex-1 rounded-full bg-accent text-[13.5px] font-medium text-white transition active:scale-[0.98] disabled:opacity-40"
          >
            {controller.active ? t('xagentApplyCount', { n: concrete.length }) : t('xagentApply')}
          </button>
        </div>
      </Sheet>
      <SelectSheet
        open={open && selector === 'model' && !!activeEngineId}
        onClose={() => setSelector(null)}
        title={t('model')}
        value={resolved?.effectiveModelId ?? ''}
        options={targetModel?.models ?? []}
        onChange={(modelId) => {
          if (!activeEngineId || modelId === resolved?.effectiveModelId) return;
          controller.updateTarget(
            activeEngineId,
            normalizeLinkedOverride(
              {},
              { modelId: modelId && modelId !== resolved?.defaultModelId ? modelId : undefined },
              'undefined',
            ),
          );
        }}
        searchPlaceholder={t('modelSearchPlaceholder')}
        dismissable={false}
        listStyle="model"
      />
      <SelectSheet
        open={open && selector === 'effort' && !!activeEngineId}
        onClose={() => setSelector(null)}
        title={t('thinking')}
        value={resolved?.effectiveEffort ?? ''}
        options={targetModel?.efforts ?? []}
        onChange={(nextEffort) => {
          if (!activeEngineId) return;
          controller.updateTarget(activeEngineId, {
            effort: nextEffort && nextEffort !== resolved?.defaultEffort ? nextEffort : undefined,
          });
        }}
        searchable={false}
        dismissable={false}
      />
      <SelectSheet
        open={open && selector === 'preset' && !!activeEngineId}
        onClose={() => setSelector(null)}
        title={t('agentPreset')}
        value={resolved?.effectiveAgentPreset ?? ''}
        options={presetOptions.map((preset) => ({ value: preset.id, label: dshPresetLabel(preset, locale) }))}
        onChange={(agentPreset) => {
          if (!activeEngineId) return;
          controller.updateTarget(activeEngineId, {
            agentPreset: agentPreset && agentPreset !== resolved?.defaultAgentPreset ? agentPreset : undefined,
          });
        }}
        searchable={false}
        dismissable={false}
      />
    </>
  );
}
