import { useEffect, useMemo, useRef, useState } from 'react';

import { antigravityAccountPoolSupported, mergeAntigravityCatalogModels } from '@shared/antigravity';
import { modelDisplayLabel, engineUsesDshCatalog } from '@shared/engineModelCatalog';
import { engineUsesOmpCatalog, engineUsesOpencodeCatalog } from '@shared/engines';
import { type ModelOption } from '@shared/modelCatalog';
import { isSettingEffectBusy } from '@shared/settingSwitchEffect';
import { CLAUDE_SUBAGENT_MODEL_SLUGS, subagentCapability } from '@shared/subagentCapabilities';
import { mergedSubagentRoles } from '@shared/subagentPresets';
import type { OpencodeModelEntry, SubagentRole } from '@shared/types';
import { resolveEffectiveEffort, resolvePickedModelEfforts } from '../../effort';
import { useMenuAnimation } from '../../hooks/useMenuAnimation';
import { useT } from '../../i18n';
import { antigravityModelsForSession } from '../../store/antigravityCatalogLoader';
import { useChatStore } from '../../store/chatStore';
import { needsPiCatalog } from '../../store/piCatalogLoader';
import {
  changeSessionEffort,
  changeSessionModel,
  changeSessionSubagentModel,
} from '../../store/sessionSettingController';
import { hiddenModelSlugs, modelPickerFallback } from '../modelPickerFallback';
import { EFFORT_LABEL_KEYS } from './composerHelpers';
import { activeModelHeading, buildModelChoices } from './modelPickerHelpers';

/** ModelPicker 的状态、目录水合、生效思考深度与切换操作封装，确保 hook 顺序恒定。 */
export function useModelPickerState(sessionId: string) {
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
  const kimiModels = useChatStore((s) => s.kimiModels);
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
  const ompLoading =
    usesOmpCatalog && (!ompCatalog || (!uiModels?.available?.length && meta?.status !== 'closed' && meta?.status !== 'error'));
  const ocLoading =
    usesOpencodeCatalog && (!ocCatalog || (!uiModels?.available?.length && meta?.status !== 'closed' && meta?.status !== 'error'));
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

  const catalogSlugs = catalog.map((c) => c.slug);
  const { current, available, active: fallbackActive } = modelPickerFallback({
    engine: meta?.engine,
    current: uiModels?.current || meta?.modelId || '',
    runtimeAvailable: uiModels?.available ?? [],
    codexSlugs: catalogSlugs,
    codexDefaultModel: codexDefaultModel || catalog.find((c) => c.isDefault)?.slug,
    ompCatalog,
    opencodeCatalog: ocCatalog,
    piModels,
    antigravityModels: antigravitySlotModels,
    hidden: hiddenModelSlugs(settings, meta?.engine),
    settings,
    dshCatalog,
  });
  const [open, setOpen] = useState(false);
  const [cardView, setCardView] = useState<'dashboard' | 'models' | 'subagents'>('dashboard');
  const [expandedSlug, setExpandedSlug] = useState<string | null>(null);
  const [hoveredSlug, setHoveredSlug] = useState<string | null>(null);
  const [modelQuery, setModelQuery] = useState('');

  const btnRef = useRef<HTMLButtonElement>(null);
  const { menuOpen, leaving } = useMenuAnimation(open);
  // 外部请求展开（超窗行条「换大模型」快捷入口）：nonce 驱动，重复点击重开。
  const pickerRequest = useChatStore((s) => s.modelPickerRequests[sessionId]);
  const consumedPickerRequest = useRef(pickerRequest);
  useEffect(() => {
    if (pickerRequest === undefined || pickerRequest === consumedPickerRequest.current) return;
    consumedPickerRequest.current = pickerRequest;
    setOpen(true);
  }, [pickerRequest]);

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
  const ocEntryOf = (id: string): OpencodeModelEntry | undefined => (usesOpencodeCatalog ? ocCatalog?.models.find((c) => c.slug === id) : undefined);
  const labelFor = (id: string, short?: boolean): string =>
    modelDisplayLabel(meta?.engine, id, { codexCatalog: catalog, ompCatalog, opencodeCatalog: ocCatalog, dshCatalog, piModels, antigravityModels: antigravityLabelModels, kimiCatalog: uiModels?.catalog, kimiModels, claudeLabels, lang, short });

  /** 仪表盘头部当前模型名：多 provider 引擎补 `<provider>/` 前缀（触发胶囊仍用短名）。 */
  const activeHeading = useMemo(
    () =>
      activeModelHeading(
        {
          engine: meta?.engine,
          piCatalogEngine,
          codexCatalog: catalog,
          ompCatalog,
          opencodeCatalog: ocCatalog,
          dshCatalog,
          piModels,
          kimiCatalog: uiModels?.catalog,
        },
        activeId,
        labelFor(activeId),
      ),
    [meta?.engine, activeId, piCatalogEngine, catalog, ompCatalog, ocCatalog, dshCatalog, piModels, uiModels?.catalog, kimiModels, claudeLabels, lang, antigravityLabelModels],
  );

  const subagentCap = subagentCapability(meta?.engine);
  const subagentEntryVisible = subagentCap?.level === 'per-role' && subagentRows.length > 0;
  const kimiUnifiedVisible = subagentCap?.level === 'unified';
  const subagentSpecificCount = subagentRows.filter((r) => r.effective !== 'inherit').length;
  const subagentConflict = subagentUi?.conflictActive === true && !!subagentUi?.conflictEnv;

  const resolved = resolveEffectiveEffort({
    engine: meta?.engine,
    override,
    activeModel: activeId,
    kimiModels,
    kimiCatalog: uiModels?.catalog,
    codexCatalog: catalog,
    codexDefaultEffort: cfgDefault,
    opencodeCatalog: ocCatalog,
    ompCatalog,
    dshCatalog,
    piModels,
    antigravityModels: antigravitySlotModels,
    ompThinking,
  });

  const handleEffortSelect = (i: number): void => {
    if (!resolved) return;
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
    const { newOptions, defaultEffort, domainKnown } = resolvePickedModelEfforts({
      engine: meta?.engine,
      modelId: id,
      codexCatalog: catalog,
      codexDefaultEffort: cfgDefault,
      ompCatalog,
      opencodeCatalog: ocCatalog,
      dshCatalog,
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

  const modelChoices = (): ModelOption[] =>
    buildModelChoices({
      engine: meta?.engine,
      available,
      piCatalogEngine,
      codexCatalog: catalog,
      ompCatalog,
      opencodeCatalog: ocCatalog,
      dshCatalog,
      piModels,
      kimiCatalog: uiModels?.catalog,
      labelFor: (slug) => labelFor(slug),
    });

  return {
    t,
    current,
    available,
    ompLoading,
    ocLoading,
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
    activeHeading,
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
    setSubagentModel: (sid: string, slug: string, model: string) => changeSessionSubagentModel(sid, slug, model),
    pick,
    closeMenu,
    modelChoices,
  };
}
