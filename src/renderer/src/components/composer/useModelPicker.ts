import { useEffect, useMemo, useRef, useState } from 'react';

import { antigravityAccountPoolSupported, mergeAntigravityCatalogModels } from '@shared/antigravity';
import {
  buildCodexSessionProviderScope,
  engineSupportsSessionProviderSwitch,
  resolveCodexCatalogForSession,
  resolveCodexEffectiveProviderForSession,
  type CodexProviderCatalog,
  type SessionProviderScope,
} from '@shared/codexProvider';
import {
  resolveComposerModelProviderMode,
  resolveComposerShowModelProvider,
  resolveComposerShowProviderHost,
} from '@shared/composerLayout';
import { fmtCtxWindow } from '@shared/format';
import { createEngineModelGroupResolver, enumerateRawEngineModelOptions, modelDisplayLabel, engineUsesDshCatalog } from '@shared/engineModelCatalog';
import { engineManifest, engineUsesOmpCatalog, engineUsesOpencodeCatalog } from '@shared/engines';
import { applyHiddenModels, buildEffectiveModelOptions, type ModelOption } from '@shared/modelCatalog';
import { resolveModelListLoading } from '@shared/modelLoading';
import { isSettingEffectBusy } from '@shared/settingSwitchEffect';
import { CLAUDE_SUBAGENT_MODEL_SLUGS, isValidSubagentModel, subagentCapability } from '@shared/subagentCapabilities';
import { mergedSubagentRoles } from '@shared/subagentPresets';
import type { OpencodeModelEntry, SubagentRole } from '@shared/types';
import { resolveEffectiveEffort, resolvePickedModelEfforts } from '../../effort';
import { useEngineCatalogLoading } from '../../hooks/useEngineCatalogLoading';
import { useMenuAnimation } from '../../hooks/useMenuAnimation';
import { useT } from '../../i18n';
import { antigravityModelsForSession } from '../../store/antigravityCatalogLoader';
import { useChatStore } from '../../store/chatStore';
import { useEngineConfigsSnapshot } from '../../store/engineConfigsSnapshot';
import { needsPiCatalog } from '../../store/piCatalogLoader';
import {
  changeSessionEffort,
  changeSessionModel,
  changeSessionSubagentModel,
} from '../../store/sessionSettingController';
import { hiddenModelSlugs, modelPickerFallback } from '../modelPickerFallback';
import { EFFORT_LABEL_KEYS } from './composerHelpers';
import { resolveSessionModelPresentation } from './modelPickerHelpers';

/** ModelPicker 的状态、目录水合、生效思考深度与切换操作封装，确保 hook 顺序恒定。 */
export function useModelPickerState(sessionId: string, disabled = false) {
  const t = useT();
  const meta = useChatStore((s) => s.sessions.find((m) => m.id === sessionId));
  const uiModels = useChatStore((s) => s.ui[sessionId]?.models);
  // 只有真正在跑/等待操作时才提示生效说明；引擎启动/投递在途不弹（与共享真源同口径）。
  const effectBusy = useChatStore((s) => isSettingEffectBusy(s.sessions.find((m) => m.id === sessionId)?.status));
  const saveSettings = useChatStore((s) => s.saveSettings);
  const kimiUnified = useChatStore((s) => s.settings?.kimiSubagentModel);
  const subagentEngine = meta?.engine;
  const subagentRoles = useChatStore((s): SubagentRole[] | undefined => (subagentEngine ? s.settings?.subagentRoles?.[subagentEngine] : undefined));
  const subagentUi = useChatStore((s) => s.ui[sessionId]?.subagents);
  const subagentRows = useMemo(() => {
    const cap = subagentCapability(subagentEngine);
    const overrides = subagentEngine && meta && cap?.scope !== 'global' ? (meta.subagentOverrides?.[subagentEngine] ?? {}) : {};
    return mergedSubagentRoles(subagentEngine, subagentRoles).map((role) => ({ ...role, effective: overrides[role.slug] ?? role.model }));
  }, [subagentRoles, meta, subagentEngine]);

  const catalog = useChatStore((s) => s.codexCatalog);
  const codexProviderCatalogs = useChatStore((s) => s.codexProviderCatalogs);
  const codexProviderCatalogLoading = useChatStore((s) => s.codexProviderCatalogLoading);
  const codexProviderSwitching = useChatStore((s) => s.codexProviderSwitching?.[sessionId] === true);
  const loadCodexProviderCatalog = useChatStore((s) => s.loadCodexProviderCatalog);
  const switchSessionProvider = useChatStore((s) => s.switchSessionProvider);
  const kimiModels = useChatStore((s) => s.kimiModels);
  const engineSnap = useEngineConfigsSnapshot();
  const kimiProviders = engineSnap?.kimi.providers;
  const claudeLabels = useChatStore((s) => s.claudeModelLabels);
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  const settings = useChatStore((s) => s.settings);
  const maybeRefreshEngineConfigs = useChatStore((s) => s.maybeRefreshEngineConfigs);
  const ompCatalog = useChatStore((s) => s.ompCatalog);
  const dshCatalog = useChatStore((s) => s.dshCatalog);
  const piModels = useChatStore((s) => s.piModels);
  const ocCatalog = useChatStore((s) => s.opencodeCatalog);
  const loadOmpCatalog = useChatStore((s) => s.loadOmpCatalog);
  const loadDshCatalog = useChatStore((s) => s.loadDshCatalog);
  const loadOpencodeCatalog = useChatStore((s) => s.loadOpencodeCatalog);
  const loadPiCatalog = useChatStore((s) => s.loadPiCatalog);
  const usesOmpCatalog = engineUsesOmpCatalog(meta?.engine);
  const usesDshCatalog = engineUsesDshCatalog(meta?.engine);
  const usesOpencodeCatalog = engineUsesOpencodeCatalog(meta?.engine);
  const piCatalogEngine = needsPiCatalog(meta?.engine);
  const agyCatalogEngine = antigravityAccountPoolSupported(meta?.engine);
  const agyAccountSlot = meta?.antigravityAccountSlot;
  const loadAntigravityCatalog = useChatStore((s) => s.loadAntigravityCatalog);
  useEffect(() => {
    if (usesOmpCatalog) void loadOmpCatalog();
  }, [usesOmpCatalog, loadOmpCatalog]);
  useEffect(() => {
    if (usesDshCatalog) void loadDshCatalog();
  }, [usesDshCatalog, loadDshCatalog]);
  useEffect(() => {
    if (usesOpencodeCatalog) void loadOpencodeCatalog();
  }, [usesOpencodeCatalog, loadOpencodeCatalog]);
  // Pi 目录：活会话启动时会写主进程缓存；恢复的会话/未启动会话走一次性只读探针。
  useEffect(() => {
    if (piCatalogEngine) void loadPiCatalog();
  }, [piCatalogEngine, loadPiCatalog]);
  // Antigravity 对话内模型选择器只拉取当前会话账号的单槽目录（未绑槽时走 'active' 当前活跃单槽），绝不混入池级总集。
  useEffect(() => {
    if (agyCatalogEngine) {
      void loadAntigravityCatalog(false, agyAccountSlot ?? 'active');
    }
  }, [agyCatalogEngine, agyAccountSlot, loadAntigravityCatalog]);
  // 思考深度（Effort）状态与数据源
  const override = useChatStore((s) => s.efforts[sessionId]);
  const cfgDefault = useChatStore((s) => s.codexDefaultEffort);
  const codexDefaultModel = useChatStore((s) => s.codexDefaultModel);
  const ompThinking = useChatStore((s) => s.ui[sessionId]?.thinking);
  const antigravitySlotModels = useChatStore((s) => antigravityModelsForSession(s, agyAccountSlot));
  const antigravityPoolModels = useChatStore((s) => s.antigravityModels);
  // 展示名查询允许逐模型回落池级总集（不影响可选模型列表与思考档严格单槽隔离）。
  const antigravityLabelModels = useMemo(
    () =>
      agyCatalogEngine
        ? mergeAntigravityCatalogModels(antigravitySlotModels, antigravityPoolModels)
        : antigravitySlotModels,
    [agyCatalogEngine, antigravitySlotModels, antigravityPoolModels],
  );

  const codexProviderScope: SessionProviderScope | undefined = useMemo(
    () =>
      engineSupportsSessionProviderSwitch(meta?.engine)
        ? buildCodexSessionProviderScope({
            snapshot: engineSnap?.codex,
            sessionProviderId: meta?.codexProviderId,
          })
        : undefined,
    [meta?.engine, meta?.codexProviderId, engineSnap?.codex],
  );
  const currentCodexProviderId = codexProviderScope?.current ?? '';
  const effectiveCodexProviderId = engineSupportsSessionProviderSwitch(meta?.engine)
    ? resolveCodexEffectiveProviderForSession({ sessionProviderId: meta?.codexProviderId, codexSnap: engineSnap?.codex })
    : '';
  const sessionPinnedNonDefaultCodex =
    Boolean(
      currentCodexProviderId &&
        currentCodexProviderId !== (engineSnap?.codex.activeProvider?.trim() || 'openai') &&
        codexProviderScope?.providers.find((provider) => provider.id === currentCodexProviderId)?.unavailableReason !== 'provider-not-found',
    );
  const sessionCodexCatalog = useMemo(
    () =>
      resolveCodexCatalogForSession({
        engine: meta?.engine,
        sessionProviderId: meta?.codexProviderId,
        codexSnap: engineSnap?.codex,
        codexProviderCatalogs,
        globalCatalog: catalog,
        globalDefaultEffort: cfgDefault,
        globalDefaultModel: codexDefaultModel,
      }),
    [meta?.engine, meta?.codexProviderId, engineSnap?.codex, codexProviderCatalogs, catalog, cfgDefault, codexDefaultModel],
  );

  const activeProfileCatalogLoading = Boolean(
    engineSnap?.codex.providers?.find((provider) => provider.id === effectiveCodexProviderId)?.profileCatalogRef
    && !sessionCodexCatalog.catalogReady,
  );
  const catalogLoading = useEngineCatalogLoading(meta?.engine, {
    scope: 'session',
    slot: agyAccountSlot,
    providerId: sessionPinnedNonDefaultCodex || activeProfileCatalogLoading ? effectiveCodexProviderId : undefined,
    treatUnloadedAsLoading: true,
  });
  const catalogSlugs = sessionCodexCatalog.catalog.map((c) => c.slug);
  const { current, available, active: fallbackActive, currentFallbackOnly } = modelPickerFallback({
    engine: meta?.engine,
    current: uiModels?.current || meta?.modelId || '',
    runtimeAvailable: uiModels?.available ?? [],
    codexSlugs: catalogSlugs,
    codexCatalog: sessionCodexCatalog.catalog,
    codexDefaultModel: sessionCodexCatalog.defaultModel || sessionCodexCatalog.catalog.find((c) => c.isDefault)?.slug,
    ompCatalog,
    opencodeCatalog: ocCatalog,
    piModels,
    antigravityModels: antigravitySlotModels,
    hidden: hiddenModelSlugs(settings, meta?.engine),
    settings,
    dshCatalog,
  });
  const modelLoadingState = resolveModelListLoading({
    mode: 'local',
    sessionStatus: meta?.status,
    runtimeAvailableCount: uiModels?.available?.length ?? 0,
    catalogLoading,
    currentFallbackOnly,
    hasCurrent: Boolean(current),
  });
  const modelLoading = modelLoadingState.showLoading;
  const disableFallbackChoices = modelLoadingState.disableChoices;
  const cliDefaultFallback = Boolean(
    meta?.engine && engineManifest(meta.engine)?.modelCatalogSource === 'acp-custom',
  );
  const [open, setOpen] = useState(false);
  const [cardView, setCardView] = useState<'dashboard' | 'models' | 'subagents'>('dashboard');
  const [expandedSlug, setExpandedSlug] = useState<string | null>(null);
  const [hoveredSlug, setHoveredSlug] = useState<string | null>(null);
  const [modelQuery, setModelQuery] = useState('');
  const [browsingProviderId, setBrowsingProviderId] = useState<string>(currentCodexProviderId);
  const effectiveBrowsingProviderId = codexProviderScope?.effectiveMultiProvider
    ? codexProviderScope.providers.some((p) => p.id === browsingProviderId)
      ? browsingProviderId
      : currentCodexProviderId
    : currentCodexProviderId;
  const catalogProviderId = effectiveBrowsingProviderId === codexProviderScope?.current
    ? effectiveCodexProviderId
    : effectiveBrowsingProviderId;
  const browsingCatalog = catalogProviderId
    ? codexProviderCatalogs?.[catalogProviderId]
    : undefined;
  const browsingProfileNeedsCatalog = Boolean(
    engineSnap?.codex.providers?.find((provider) => provider.id === catalogProviderId)?.profileCatalogRef
    && (!browsingCatalog || browsingCatalog.error),
  );
  const shouldLoadBrowsingCodexCatalog = Boolean(
    effectiveBrowsingProviderId &&
      (effectiveBrowsingProviderId !== codexProviderScope?.current || sessionPinnedNonDefaultCodex || browsingProfileNeedsCatalog),
  );

  useEffect(() => {
    if (!current && !available.length && !modelLoading && open) {
      setOpen(false);
    }
  }, [current, available.length, modelLoading, open]);

  useEffect(() => {
    setBrowsingProviderId(currentCodexProviderId);
    setModelQuery('');
    setExpandedSlug(null);
  }, [sessionId, currentCodexProviderId]);

  useEffect(() => {
    if (!open) {
      setBrowsingProviderId(currentCodexProviderId);
    }
  }, [open, currentCodexProviderId]);

  useEffect(() => {
    if (effectiveBrowsingProviderId !== browsingProviderId) {
      setBrowsingProviderId(effectiveBrowsingProviderId);
    }
  }, [effectiveBrowsingProviderId, browsingProviderId]);

  useEffect(() => {
    if (shouldLoadBrowsingCodexCatalog && effectiveBrowsingProviderId) {
      void loadCodexProviderCatalog(catalogProviderId);
    }
  }, [open, shouldLoadBrowsingCodexCatalog, catalogProviderId, loadCodexProviderCatalog]);

  const btnRef = useRef<HTMLButtonElement>(null);
  const { menuOpen, leaving } = useMenuAnimation(open);
  // 外部请求展开（超窗行条「换大模型」快捷入口）：nonce 驱动，重复点击重开。
  const pickerRequest = useChatStore((s) => s.modelPickerRequests[sessionId]);
  const consumedPickerRequest = useRef(pickerRequest);
  useEffect(() => {
    if (pickerRequest === undefined || pickerRequest === consumedPickerRequest.current) return;
    consumedPickerRequest.current = pickerRequest;
    if (disabled) return;
    setOpen(true);
  }, [pickerRequest, disabled]);

  // 重置子视图；展开选择器时若单槽已标脏则立刻补拉（未标脏 O(1) 零 IPC 短路）。
  useEffect(() => {
    if (open) {
      if (agyCatalogEngine) void loadAntigravityCatalog(false, agyAccountSlot ?? 'active');
      return;
    }
    setCardView('dashboard');
    setExpandedSlug(null);
    setHoveredSlug(null);
    setModelQuery('');
  }, [open, agyCatalogEngine, agyAccountSlot, loadAntigravityCatalog]);

  const activeId = current || fallbackActive || available[0] || '';
  const ocEntryOf = (id: string): OpencodeModelEntry | undefined => (usesOpencodeCatalog ? ocCatalog?.models?.find((c) => c.slug === id) : undefined);
  const labelFor = (id: string, short?: boolean): string =>
    modelDisplayLabel(meta?.engine, id, { codexCatalog: sessionCodexCatalog.catalog, ompCatalog, opencodeCatalog: ocCatalog, dshCatalog, piModels, antigravityModels: antigravityLabelModels, kimiCatalog: uiModels?.catalog, kimiModels, claudeLabels, customAcpModelLabels: uiModels?.labels, lang, short });

  const showModelProvider = resolveComposerShowModelProvider(settings?.composerLayout, 'desktop');
  const modelProviderMode = resolveComposerModelProviderMode(settings?.composerLayout, 'desktop');
  const showProviderHost = resolveComposerShowProviderHost(settings?.composerLayout, 'desktop');
  const claudeCustomBaseUrl = engineSnap?.claude.customBaseUrl;
  const customFallbackLabel = t('composerSettingsProviderCustomFallback');
  const presentation = useMemo(
    () =>
      resolveSessionModelPresentation({
        engine: meta?.engine,
        available,
        piCatalogEngine,
        codexCatalog: sessionCodexCatalog.catalog,
        ompCatalog,
        opencodeCatalog: ocCatalog,
        dshCatalog,
        piModels,
        kimiCatalog: uiModels?.catalog,
        kimiProviders,
        providerScope: codexProviderScope,
        activeId,
        showModelProvider,
        modelProviderMode,
        showProviderHost,
        claudeCustomBaseUrl,
        customFallbackLabel,
        catalogPending: modelLoadingState.disableChoices,
        labelFor: (slug) => labelFor(slug),
        shortLabelFor: (slug) => labelFor(slug, true),
      }),
    [
      meta?.engine,
      available,
      piCatalogEngine,
      sessionCodexCatalog.catalog,
      ompCatalog,
      ocCatalog,
      dshCatalog,
      piModels,
      uiModels?.catalog,
      kimiProviders,
      codexProviderScope,
      activeId,
      showModelProvider,
      modelProviderMode,
      showProviderHost,
      claudeCustomBaseUrl,
      customFallbackLabel,
      modelLoadingState.disableChoices,
      kimiModels,
      claudeLabels,
      lang,
      antigravityLabelModels,
    ],
  );
  const activeHeadingParts = presentation.activeParts;

  const subagentCap = subagentCapability(meta?.engine);
  const subagentEntryVisible = subagentCap?.level === 'per-role' && subagentRows.length > 0;
  const kimiUnifiedVisible = subagentCap?.level === 'unified';
  const subagentSpecificCount = subagentRows.filter((r) => r.effective !== 'inherit').length;
  const subagentConflict = subagentUi?.conflictActive === true && !!subagentUi?.conflictEnv;

  useEffect(() => {
    if (sessionPinnedNonDefaultCodex && currentCodexProviderId) {
      void loadCodexProviderCatalog(currentCodexProviderId);
    }
  }, [sessionPinnedNonDefaultCodex, currentCodexProviderId, loadCodexProviderCatalog]);

  const resolved = resolveEffectiveEffort({
    engine: meta?.engine,
    override,
    activeModel: activeId,
    kimiModels,
    kimiCatalog: uiModels?.catalog,
    codexCatalog: sessionCodexCatalog.catalog,
    codexDefaultEffort: sessionCodexCatalog.defaultEffort,
    codexCatalogReady: sessionCodexCatalog.catalogReady,
    opencodeCatalog: ocCatalog,
    ompCatalog,
    dshCatalog,
    piModels,
    antigravityModels: antigravitySlotModels,
    ompThinking,
  });

  const handleEffortSelect = (i: number): void => {
    if (disabled || !resolved) return;
    const value = resolved.options[Math.max(0, Math.min(resolved.options.length - 1, i))]!;
    void changeSessionEffort(sessionId, value, {
      currentEffective: resolved.value,
      followDefault: !resolved.explicit,
    });
  };

  const effortItemLabel = (e: string): string => (EFFORT_LABEL_KEYS[e] ? t(EFFORT_LABEL_KEYS[e]!) : e);
  const showFollowDefault = resolved ? !resolved.explicit : false;
  const effortDisplay = resolved
    ? showFollowDefault
      ? t('effortFollowDefault')
      : effortItemLabel(resolved.value)
    : '';

  const pick = (id: string): void => {
    if (disabled) return;
    const { newOptions, defaultEffort, domainKnown } = resolvePickedModelEfforts({
      engine: meta?.engine,
      modelId: id,
      codexCatalog: sessionCodexCatalog.catalog,
      codexDefaultEffort: sessionCodexCatalog.defaultEffort,
      codexCatalogReady: sessionCodexCatalog.catalogReady,
      ompCatalog,
      opencodeCatalog: ocCatalog,
      dshCatalog,
      dshDefaultEffort: settings?.engineDefaults?.dsh?.effort,
      piModels,
      antigravityModels: antigravitySlotModels,
      kimiCatalog: uiModels?.catalog,
      kimiModels,
      ompThinking,
    });
    void changeSessionModel(sessionId, id, {
      clampEffort: { domainKnown, newOptions, defaultEffort },
    });
  };

  const closeMenu = (): void => {
    if (expandedSlug) {
      setExpandedSlug(null);
    } else if (cardView !== 'dashboard') {
      setCardView('dashboard');
      setModelQuery('');
    } else {
      setOpen(false);
    }
  };

  const subagentOptions: string[] =
    subagentCapability(meta?.engine)?.usesStaticModelSlots
      ? [
          ...(uiModels?.available?.length
            ? CLAUDE_SUBAGENT_MODEL_SLUGS.filter((m) => uiModels.available.includes(m))
            : [...CLAUDE_SUBAGENT_MODEL_SLUGS]),
          ...(uiModels?.available?.includes('custom') ? ['custom'] : []),
        ]
      : available.filter((m) => m !== 'default');

  const subagentGroupOf = useMemo(
    () =>
      createEngineModelGroupResolver({
        engine: meta?.engine,
        ompCatalog,
        opencodeCatalog: ocCatalog,
        dshCatalog,
        piModels,
        kimiCatalog: uiModels?.catalog,
        kimiProviders,
      }),
    [meta?.engine, ompCatalog, ocCatalog, dshCatalog, piModels, uiModels?.catalog, kimiProviders],
  );

  const subagentModelOptionOf = (value: string): ModelOption => {
    const { group, groupLabel } = subagentGroupOf(value);
    return { value, label: labelFor(value), ...(group ? { group, groupLabel } : {}) };
  };

  const kimiSubagentModelOptions = useMemo(() => {
    const base = enumerateRawEngineModelOptions('kimi', {
      snap: engineSnap,
      ocCatalog,
      ompCatalog,
      dshCatalog,
      piModels,
      antigravityModels: [],
      kimiCatalog: uiModels?.catalog,
      settings,
      lang,
    }).filter((option) => subagentEngine && isValidSubagentModel(subagentEngine, option.value));
    return buildEffectiveModelOptions({
      fullOptions: base,
      hidden: hiddenModelSlugs(settings, 'kimi'),
      current: kimiUnified?.model,
      sentinel: { value: 'inherit', label: t('subagentFollowMain') },
      makeGhost: subagentModelOptionOf,
    });
  }, [
    kimiModels,
    kimiUnified?.model,
    settings,
    engineSnap,
    subagentEngine,
    subagentGroupOf,
    t,
    claudeLabels,
    lang,
    antigravityLabelModels,
    uiModels?.catalog,
    catalog,
    ompCatalog,
    ocCatalog,
    dshCatalog,
    piModels,
  ]);

  const activeBrowsingCatalog: CodexProviderCatalog | undefined = catalogProviderId
    ? codexProviderCatalogs?.[catalogProviderId]
    : undefined;
  const browsingDifferentProvider =
    Boolean(
      codexProviderScope?.effectiveMultiProvider &&
        effectiveBrowsingProviderId &&
        effectiveBrowsingProviderId !== codexProviderScope?.current,
    );

  const codexHiddenModels = useMemo(() => new Set(hiddenModelSlugs(settings, 'codex')), [settings]);

  const modelChoices = (): ModelOption[] => {
    if (browsingDifferentProvider || sessionPinnedNonDefaultCodex) {
      const keepCurrent = browsingDifferentProvider ? '' : activeId;
      const opts: ModelOption[] = (activeBrowsingCatalog?.models ?? []).map((entry) => {
        const image = entry.inputModalities?.includes('image') === true;
        const metaInfo =
          entry.contextWindow || image
            ? {
                ...(entry.contextWindow ? { ctx: fmtCtxWindow(entry.contextWindow) } : {}),
                ...(image ? { image: true } : {}),
              }
            : undefined;
        return {
          value: entry.slug,
          label: entry.displayName || entry.slug,
          ...(metaInfo ? { meta: metaInfo } : {}),
        };
      });
      const visible = [...applyHiddenModels(opts, [...codexHiddenModels], keepCurrent)];
      if (!browsingDifferentProvider && activeId && !visible.some((o) => o.value === activeId)) {
        visible.unshift({ value: activeId, label: labelFor(activeId) });
      }
      return visible;
    }
    return presentation.options;
  };

  const handlePickModelOrProvider = async (modelId: string): Promise<boolean> => {
    if (disabled) return false;
    const cleanModel = modelId.trim();
    if (!cleanModel) return false;
    if (
      codexProviderScope?.effectiveMultiProvider &&
      codexHiddenModels.has(cleanModel) &&
      !modelChoices().some((option) => option.value === cleanModel)
    ) {
      return false;
    }
    if (!browsingDifferentProvider || !codexProviderScope) {
      pick(cleanModel);
      return true;
    }
    const choice = codexProviderScope.providers.find((p) => p.id === effectiveBrowsingProviderId);
    if (!choice || (!choice.ready && !choice.authUnknown) || choice.invalidReason) return false;
    return switchSessionProvider({
      sessionId,
      providerId: effectiveBrowsingProviderId,
      modelId: cleanModel,
      confirmRebuild: true,
    });
  };

  return {
    t,
    current,
    available,
    modelLoading,
    cliDefaultFallback,
    disableFallbackChoices,
    open,
    setOpen,
    cardView,
    setCardView,
    expandedSlug,
    setExpandedSlug,
    hoveredSlug,
    setHoveredSlug,
    modelQuery,
    setModelQuery,
    btnRef,
    menuOpen,
    leaving,
    maybeRefreshEngineConfigs,
    activeId,
    ocEntryOf,
    labelFor,
    activeHeadingParts,
    activeShortParts: presentation.activeShortParts,
    multiProvider: presentation.multiProvider,
    pillShouldShowProvider: presentation.pillShouldShowProvider,
    activeEndpointHost: presentation.activeEndpointHost,
    activeEndpointBaseUrl: presentation.activeEndpointBaseUrl,
    showModelProvider,
    showProviderHost,
    codexProviderScope,
    codexHiddenModels,
    browsingProviderId: effectiveBrowsingProviderId,
    setBrowsingProviderId: (pid: string) => {
      setBrowsingProviderId(pid);
      setModelQuery('');
      setExpandedSlug(null);
    },
    browsingDifferentProvider,
    codexProviderLoading: Boolean(
      shouldLoadBrowsingCodexCatalog &&
        effectiveBrowsingProviderId &&
        codexProviderCatalogLoading?.[effectiveBrowsingProviderId],
    ),
    codexProviderSwitching,
    codexProviderCatalogError: activeBrowsingCatalog?.error,
    subagentModelOptionOf,
    kimiSubagentModelOptions,
    resolved,
    effortDisplay,
    effortItemLabel,
    handleEffortSelect,
    subagentCap,
    subagentEngine,
    subagentEntryVisible,
    kimiUnifiedVisible,
    kimiUnified,
    kimiModels,
    subagentRows,
    subagentSpecificCount,
    subagentConflict,
    subagentUi,
    subagentOptions,
    effectBusy,
    saveSettings,
    setSubagentModel: (sid: string, slug: string, model: string) =>
      disabled ? Promise.resolve() : changeSessionSubagentModel(sid, slug, model),
    pick,
    handlePickModelOrProvider,
    closeMenu,
    modelChoices,
  };
}
