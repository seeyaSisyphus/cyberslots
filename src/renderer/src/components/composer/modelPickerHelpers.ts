import { usesClaudeModelLabels } from '@shared/claudeModelLabels';
import type { ComposerModelProviderMode } from '@shared/composerLayout';
import { fmtCtxWindow } from '@shared/format';
import {
  resolveSessionProviderDisplayParts,
  type SessionProviderScope,
} from '@shared/codexProvider';
import {
  createEngineModelGroupResolver,
  engineHasModelProvider,
  engineModelProviderPrefixFallback,
  engineUsesCatalogProvider,
  engineUsesDshCatalog,
} from '@shared/engineModelCatalog';
import { engineUsesOmpCatalog, engineUsesOpencodeCatalog } from '@shared/engines';
import {
  CLAUDE_OFFICIAL_HOSTS,
  CODEX_OFFICIAL_HOSTS,
  extractEndpointHost,
  formatModelHeadingWithProvider,
  resolveModelDisplayParts,
  sanitizePublicEndpointUrl,
  summarizeModelProviders,
  type ModelDisplayParts,
  type ModelOption,
} from '@shared/modelCatalog';
import type {
  CodexCatalogModel,
  DshCatalog,
  EngineId,
  KimiCatalogModel,
  KimiConfigModel,
  OmpCatalog,
  OpencodeCatalog,
  PiConfigModelView,
} from '@shared/types';

export interface BuildModelChoicesInput {
  engine: EngineId | undefined;
  available: string[];
  piCatalogEngine: boolean;
  codexCatalog: CodexCatalogModel[];
  ompCatalog: OmpCatalog | null;
  opencodeCatalog: OpencodeCatalog | null;
  dshCatalog: DshCatalog | null;
  piModels: PiConfigModelView[];
  kimiCatalog?: KimiCatalogModel[];
  kimiProviders?: readonly { id: string; baseUrl?: string; models: readonly KimiConfigModel[] }[] | null;
  labelFor: (slug: string) => string;
}

/** 分组解析所需的目录源（不含 `available` / `labelFor`）。 */
export type ModelGroupSource = Omit<BuildModelChoicesInput, 'available' | 'labelFor'>;

/** slug → provider 分组键 + 组头友好名（`group` 空 = 不分组）。 */
export interface ModelGroupInfo {
  group: string;
  groupLabel: string;
}

/** 薄委托 `@shared/engineModelCatalog.createEngineModelGroupResolver`（全仓唯一分组解析真源）。 */
export function createModelGroupResolver(input: ModelGroupSource): (slug: string) => ModelGroupInfo {
  return createEngineModelGroupResolver({
    engine: input.engine,
    ompCatalog: input.ompCatalog,
    opencodeCatalog: input.opencodeCatalog,
    dshCatalog: input.dshCatalog,
    piModels: input.piModels,
    kimiCatalog: input.kimiCatalog,
    kimiProviders: input.kimiProviders,
  });
}

/** 选择器仪表盘「当前模型」标题：复用共享去重口径（`resolveModelDisplayParts`）。 */
export function activeModelHeading(input: ModelGroupSource, activeId: string, label: string): string {
  if (!activeId || !label) return label;
  const { group, groupLabel } = createModelGroupResolver(input)(activeId);
  return formatModelHeadingWithProvider(label, group, groupLabel);
}

export function buildModelChoices(input: BuildModelChoicesInput): ModelOption[] {
  const {
    engine,
    available,
    piCatalogEngine,
    codexCatalog,
    ompCatalog,
    opencodeCatalog,
    dshCatalog,
    piModels,
    labelFor,
  } = input;
  const usesOmpCatalog = engineUsesOmpCatalog(engine);
  const usesOpencodeCatalog = engineUsesOpencodeCatalog(engine);
  const usesDshCatalog = engineUsesDshCatalog(engine);
  const usesKimiCatalog = engineUsesCatalogProvider(engine);
  const groupOf = createModelGroupResolver(input);

  return available.map((slug) => {
    const entry = codexCatalog.find((c) => c.slug === slug);
    const oEntry = usesOmpCatalog ? ompCatalog?.models?.find((c) => c.slug === slug) : undefined;
    const ocEntry = usesOpencodeCatalog ? opencodeCatalog?.models?.find((c) => c.slug === slug) : undefined;
    const dEntry = usesDshCatalog ? dshCatalog?.models?.find((c) => c.slug === slug) : undefined;
    const pEntry = piCatalogEngine ? piModels.find((m) => m.slug === slug) : undefined;

    const { group, groupLabel } = groupOf(slug);
    let rawBaseUrl: string | undefined;
    if (usesOmpCatalog) {
      rawBaseUrl = oEntry?.baseUrl;
    } else if (usesOpencodeCatalog) {
      rawBaseUrl = ocEntry?.baseUrl;
    } else if (piCatalogEngine) {
      rawBaseUrl = pEntry?.baseUrl;
    } else if (usesKimiCatalog) {
      const kimiProvider = group ? input.kimiProviders?.find((p) => p.id === group) : undefined;
      const kimiModel =
        kimiProvider?.models.find((m) => m.alias === slug || m.model === slug) ??
        input.kimiProviders
          ?.flatMap((p) => p.models)
          .find((m) => m.alias === slug || m.model === slug);
      rawBaseUrl = kimiModel?.baseUrl || kimiProvider?.baseUrl;
    }
    const groupBaseUrl = sanitizePublicEndpointUrl(rawBaseUrl);
    const groupHost = extractEndpointHost(groupBaseUrl);

    const ctxWindow =
      entry?.contextWindow ??
      oEntry?.contextWindow ??
      ocEntry?.contextWindow ??
      dEntry?.contextWindow ??
      pEntry?.contextWindow;
    const image =
      entry?.inputModalities?.includes('image') === true ||
      ocEntry?.inputModalities?.includes('image') === true;
    const metaInfo =
      ctxWindow || image
        ? { ...(ctxWindow ? { ctx: fmtCtxWindow(ctxWindow) } : {}), ...(image ? { image: true } : {}) }
        : undefined;

    return {
      value: slug,
      label: labelFor(slug),
      ...(group ? { group, groupLabel: groupLabel || group } : {}),
      ...(groupHost ? { groupHost } : {}),
      ...(groupBaseUrl ? { groupBaseUrl } : {}),
      ...(metaInfo ? { meta: metaInfo } : {}),
    };
  });
}

/** 会话级模型展示唯一值对象：供桌面 `useComposerBarLayout` 与 `useModelPickerState` 同源消费。 */
export interface SessionModelPresentation {
  readonly options: ModelOption[];
  readonly activeParts: ModelDisplayParts;
  readonly activeShortParts: ModelDisplayParts;
  /** 三态判据：true = 实际多 provider；false = 实际单 provider；undefined = 元数据尚未就绪。 */
  readonly multiProvider?: boolean;
  /** 按当前「输入框显示 Provider 名」三态模式（multi / always / never）推导的胶囊是否应展示前缀（不含宽度退避）。 */
  readonly pillShouldShowProvider: boolean;
  /** 喂给宽度退避求解器的 provider 文案（仅 `pillShouldShowProvider` 为 true 时非空）。 */
  readonly providerLabelForLayout: string;
  /** 当前会话生效的脱敏自定义站点域名（仅非官方自定义端点存在，如 Claude ANTHROPIC_BASE_URL / Codex 自定义表 / Kimi / Pi）。 */
  readonly activeEndpointHost?: string;
  /** 当前会话生效的脱敏完整端点 URL（已剥 userinfo / query / fragment，供悬停 Tip 展示）。 */
  readonly activeEndpointBaseUrl?: string;
}

export function resolveSessionModelPresentation(
  input: BuildModelChoicesInput & {
    activeId: string;
    shortLabelFor: (slug: string) => string;
    showModelProvider: boolean;
    /** 三态模式：multi（默认）/ always（含单 Provider）/ never（关闭）。缺省按 `showModelProvider` 推导。 */
    modelProviderMode?: ComposerModelProviderMode;
    /** 副开关：是否显示自定义站点地址（Host）。 */
    showProviderHost?: boolean;
    /** Claude 非官方 `ANTHROPIC_BASE_URL` 脱敏地址（仅自定义端点存在）。 */
    claudeCustomBaseUrl?: string;
    /** Claude 配有非官方端点且未开 Host 开关时的 1B 兜底来源名（如「自定义」/ Custom）。 */
    customFallbackLabel?: string;
    /** 会话级 Provider 作用域（Codex 多 `[model_providers.*]`，与模型级 `engineHasModelProvider` 正交）。 */
    providerScope?: SessionProviderScope;
    /** 当前会话可用列表是否尚未就绪（启动期单条暂定态）。 */
    catalogPending?: boolean;
  },
): SessionModelPresentation {
  const {
    activeId,
    shortLabelFor,
    showModelProvider,
    showProviderHost = false,
    claudeCustomBaseUrl,
    customFallbackLabel = 'Custom',
    providerScope,
    catalogPending = false,
  } = input;
  const mode: ComposerModelProviderMode = input.modelProviderMode ?? (showModelProvider ? 'multi' : 'never');
  const options = buildModelChoices(input);
  const groupOf = createModelGroupResolver(input);
  const activeLabel = activeId ? input.labelFor(activeId) : '';
  const activeShortLabel = activeId ? shortLabelFor(activeId) : '';

  if (providerScope) {
    const endpointHost =
      extractEndpointHost(providerScope.currentBaseUrl, { excludeOfficialHosts: CODEX_OFFICIAL_HOSTS }) || undefined;
    const endpointBaseUrl = endpointHost ? sanitizePublicEndpointUrl(providerScope.currentBaseUrl) || undefined : undefined;
    const isMulti = providerScope.effectiveMultiProvider;
    const showInPill = mode === 'always' || (mode === 'multi' && isMulti);
    const showInDashboard = mode === 'always' || isMulti;
    const activeParts = showInDashboard
      ? resolveSessionProviderDisplayParts(activeLabel, providerScope, {
          allowSingleProvider: mode === 'always',
        })
      : { model: activeLabel, combined: activeLabel, alreadyPrefixed: false };
    const activeShortParts = showInPill
      ? resolveSessionProviderDisplayParts(activeShortLabel, providerScope, {
          allowSingleProvider: mode === 'always',
        })
      : { model: activeShortLabel, combined: activeShortLabel, alreadyPrefixed: false };
    const pillShouldShowProvider = showInPill && Boolean(activeShortParts.provider);
    return {
      options,
      activeParts,
      activeShortParts,
      multiProvider: isMulti,
      pillShouldShowProvider,
      providerLabelForLayout: pillShouldShowProvider ? (activeShortParts.provider ?? '') : '',
      ...(endpointHost ? { activeEndpointHost: endpointHost } : {}),
      ...(endpointBaseUrl ? { activeEndpointBaseUrl: endpointBaseUrl } : {}),
    };
  }

  let multiProvider: boolean | undefined;
  if (!engineHasModelProvider(input.engine)) {
    multiProvider = false;
  } else if (catalogPending) {
    multiProvider = undefined;
  } else {
    const summary = summarizeModelProviders(options);
    if (summary.isMultiProvider) {
      multiProvider = true;
    } else if (!engineModelProviderPrefixFallback(input.engine)) {
      const hasMissing = options.some((o) => Boolean(o.value) && !o.group);
      const hasAnyCatalog = Boolean(input.kimiCatalog?.length || input.kimiProviders?.length);
      multiProvider = hasMissing && !hasAnyCatalog ? undefined : false;
    } else {
      multiProvider = false;
    }
  }

  const activeGroup = activeId ? groupOf(activeId) : { group: '', groupLabel: '' };
  const allowDashboardPrefix = multiProvider === true;
  const activeOpt = activeId ? options.find((o) => o.value === activeId) : undefined;
  const rawClaudeBaseUrl = usesClaudeModelLabels(input.engine)
    ? sanitizePublicEndpointUrl(claudeCustomBaseUrl) || undefined
    : undefined;
  const claudeHost = rawClaudeBaseUrl
    ? extractEndpointHost(rawClaudeBaseUrl, { excludeOfficialHosts: CLAUDE_OFFICIAL_HOSTS }) || undefined
    : undefined;
  const claudeBaseUrl = claudeHost ? rawClaudeBaseUrl : undefined;
  const activeEndpointBaseUrl = activeOpt?.groupBaseUrl || claudeBaseUrl;
  const activeEndpointHost = activeOpt?.groupHost || claudeHost;

  const resolveSingleProviderParts = (label: string): ModelDisplayParts => {
    if (activeGroup.group) {
      return resolveModelDisplayParts(label, activeGroup.group, activeGroup.groupLabel, true);
    }
    if (usesClaudeModelLabels(input.engine)) {
      const claudeProviderLabel = claudeHost
        ? (showProviderHost ? claudeHost : customFallbackLabel)
        : 'Anthropic';
      return resolveModelDisplayParts(label, claudeProviderLabel, claudeProviderLabel, true);
    }
    return resolveModelDisplayParts(label, '', '', false);
  };

  // 仪表盘标题：multi / never 下维持多 Provider 消歧；always 下同步放开单 Provider，与输入框胶囊同口径。
  const activeParts =
    mode === 'always' && !allowDashboardPrefix
      ? resolveSingleProviderParts(activeLabel)
      : resolveModelDisplayParts(activeLabel, activeGroup.group, activeGroup.groupLabel, allowDashboardPrefix);

  // 胶囊前缀按三态模式派生：never 恒去前缀（含悬停 Tip）；multi 保持原口径；always 放开单 Provider（1B 原样名）。
  const activeShortParts =
    mode === 'never'
      ? resolveModelDisplayParts(activeShortLabel, '', '', false)
      : mode === 'always' && !allowDashboardPrefix
        ? resolveSingleProviderParts(activeShortLabel)
        : resolveModelDisplayParts(
            activeShortLabel,
            activeGroup.group,
            activeGroup.groupLabel,
            allowDashboardPrefix,
          );

  const pillShouldShowProvider =
    mode !== 'never' && (mode === 'always' || allowDashboardPrefix) && Boolean(activeShortParts.provider);
  const providerLabelForLayout = pillShouldShowProvider ? (activeShortParts.provider ?? '') : '';

  return {
    options,
    activeParts,
    activeShortParts,
    multiProvider,
    pillShouldShowProvider,
    providerLabelForLayout,
    ...(activeEndpointHost ? { activeEndpointHost } : {}),
    ...(activeEndpointBaseUrl ? { activeEndpointBaseUrl } : {}),
  };
}
