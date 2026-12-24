import { useEffect, useMemo, useRef, useState } from 'react';

import type { CodexProviderCatalog, SessionRuntimeView } from '../rpc/protocol';
import { useRemoteStore } from '../store/remoteStore';
import { useEnterLeave } from '../hooks/useEnterLeave';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { translate, useT, useI18nStore } from '../i18n';
import { haptics } from '../services/haptics';
import {
  readMobileBootstrapDisplayLabels,
  recordMobileBootstrapDisplayLabels,
} from '../services/bootstrapDisplayCache';
import {
  fetchMobileProviderCatalog,
  switchMobileSessionProvider,
} from '../services/sessionProviderController';
import {
  changeMobileEffort,
  changeMobileModel,
  changeMobileSubagentModel,
} from '../services/sessionSettingController';
import { BrandSpinner } from './BrandSpinner';
import { EffortPicker, EffortSlider, showsAllEffortLabels } from './EffortPicker';
import { ModeSwitch } from './ModeSwitch';
import { SubagentApplyStatusLine } from './SubagentApplyStatusLine';
import { ModelList } from './ModelList';
import { ModelLoadingRow } from './ModelLoadingRow';
import { MobileSelect } from './SelectSheet';
import { Sheet } from './Sheet';
import { ConfirmDialog } from './ConfirmDialog';
import { TowerGlyph } from './TowerPill';
import { Cpu, ChevronLeft, ChevronRight, Search, X } from 'lucide-react';

import {
  resolveSessionProviderDisplayParts,
} from '@shared/codexProvider';
import {
  resolveComposerModelProviderMode,
  resolveComposerShowModelProvider,
  resolveComposerShowProviderHost,
  type ComposerModelProviderMode,
} from '@shared/composerLayout';
import { effortLabel, fmtTokens } from '@shared/format';
import {
  CLAUDE_OFFICIAL_HOSTS,
  CODEX_OFFICIAL_HOSTS,
  applyHiddenModels,
  extractEndpointHost,
  filterModelOptions,
  formatSelectedModelLabel,
  hiddenModelSlugs,
  modelDisplayLabel,
  resolveModelDisplayParts,
  sanitizePublicEndpointUrl,
  shouldShowModelSearch,
  summarizeModelProviders,
  withCurrent,
  type ModelDisplayParts,
  type ModelOption,
} from '@shared/modelCatalog';
import { resolveModelListLoading } from '@shared/modelLoading';
import { ModelPillLabel } from './ModelPillLabel';
import { builtinRoleInheritAlias } from '@shared/subagentPresets';
import { isValidSubagentModel } from '@shared/subagentCapabilities';
import { hasSubagentApplyNotice } from '@shared/subagentApply';
import { isSettingEffectBusy } from '@shared/settingSwitchEffect';
// 引擎显示名单一真源在 @shared/types；移动端 EngineId 是 string 别名，调用处断言。
import { engineDisplayLabel, type EngineId as SharedEngineId } from '@shared/types';
import { usesClaudeModelLabels } from '@shared/claudeModelLabels';
import {
  engineStripsModelPrefix,
  resolveWireModelGroup,
} from '@shared/engineModelCatalog';

export { EffortPicker, EffortSlider, ModeSwitch };

/** 移动端会话模型展示唯一派生入口（供 `ModelEffortPicker` 与宽度求解器同源消费）。 */
export interface MobileSessionModelPresentation {
  readonly modelOptions: ModelOption[];
  readonly activeParts: ModelDisplayParts;
  readonly activeShortParts: ModelDisplayParts;
  /** 三态判据：true = 实际多 provider；false = 实际单 provider；undefined = 元数据未就绪。 */
  readonly multiProvider?: boolean;
  /** 按三态模式（multi / always / never）推导的胶囊是否应展示前缀（不含宽度退避）。 */
  readonly pillShouldShowProvider: boolean;
  /** 喂给宽度退避求解器的 provider 文案（仅 `pillShouldShowProvider` 为 true 时非空）。 */
  readonly providerLabelForLayout: string;
  /** 当前会话生效的脱敏自定义站点域名（仅非官方自定义端点存在）。 */
  readonly activeEndpointHost?: string;
  /** 当前会话生效的脱敏完整端点 URL。 */
  readonly activeEndpointBaseUrl?: string;
}

export function resolveMobileSessionModelPresentation(input: {
  runtime: SessionRuntimeView | undefined;
  engine: string | undefined;
  locale: 'zh' | 'en';
  langAutoLabel: string;
  showModelProvider: boolean;
  fallbackLabels?: Record<string, string>;
  modelProviderMode?: ComposerModelProviderMode;
  showProviderHost?: boolean;
  customFallbackLabel?: string;
}): MobileSessionModelPresentation {
  const {
    runtime,
    engine,
    locale,
    langAutoLabel,
    showModelProvider,
    fallbackLabels,
    showProviderHost = false,
    customFallbackLabel = 'Custom',
  } = input;
  const mode: ComposerModelProviderMode = input.modelProviderMode ?? (showModelProvider ? 'multi' : 'never');
  const currentModel = runtime?.models?.current ?? '';
  const cleanModels = runtime?.models?.available?.filter(Boolean) ?? [];
  const runtimeLabels = runtime?.models?.labels;
  const effectiveLabels =
    runtimeLabels && Object.keys(runtimeLabels).length > 0 ? runtimeLabels : fallbackLabels;
  const labelSources = {
    labels: effectiveLabels,
    claudeAliases: usesClaudeModelLabels(engine) ? (effectiveLabels ?? {}) : undefined,
    stripPrefix: engineStripsModelPrefix(engine),
    lang: locale,
  };
  const labelModel = (id: string): string => modelDisplayLabel(id, labelSources);
  const providerBaseUrls = runtime?.models?.providerBaseUrls;
  const modelBaseUrls = runtime?.models?.modelBaseUrls;
  const modelOptionOf = (value: string): ModelOption => {
    const { group, groupLabel } = resolveWireModelGroup(
      engine,
      value,
      runtime?.models?.providers,
      runtime?.models?.providerNames,
    );
    const rawBaseUrl = modelBaseUrls?.[value] ?? (group ? providerBaseUrls?.[group] : undefined);
    const groupBaseUrl = sanitizePublicEndpointUrl(rawBaseUrl);
    const groupHost = extractEndpointHost(groupBaseUrl);
    return {
      value,
      label: labelModel(value),
      ...(group ? { group, groupLabel } : {}),
      ...(groupHost ? { groupHost } : {}),
      ...(groupBaseUrl ? { groupBaseUrl } : {}),
    };
  };
  const modelOptions = [...withCurrent(cleanModels.map(modelOptionOf), currentModel, modelOptionOf)];
  const activeName = currentModel ? labelModel(currentModel) : langAutoLabel;
  const activeShortName = currentModel ? modelDisplayLabel(currentModel, labelSources, { short: true }) : langAutoLabel;

  if (runtime?.providerScope) {
    const scope = runtime.providerScope;
    const isMulti = scope.effectiveMultiProvider;
    const showInPill = mode === 'always' || (mode === 'multi' && isMulti);
    const showInDashboard = mode === 'always' || isMulti;
    const endpointHost =
      extractEndpointHost(scope.currentBaseUrl, { excludeOfficialHosts: CODEX_OFFICIAL_HOSTS }) || undefined;
    const endpointBaseUrl = endpointHost ? sanitizePublicEndpointUrl(scope.currentBaseUrl) || undefined : undefined;
    const activeParts = showInDashboard
      ? resolveSessionProviderDisplayParts(activeName, scope, {
          allowSingleProvider: mode === 'always',
        })
      : { model: activeName, combined: activeName, alreadyPrefixed: false };
    const activeShortParts = showInPill
      ? resolveSessionProviderDisplayParts(activeShortName, scope, {
          allowSingleProvider: mode === 'always',
        })
      : { model: activeShortName, combined: activeShortName, alreadyPrefixed: false };
    const pillShouldShowProvider = showInPill && Boolean(activeShortParts.provider);
    return {
      modelOptions,
      activeParts,
      activeShortParts,
      multiProvider: isMulti,
      pillShouldShowProvider,
      providerLabelForLayout: pillShouldShowProvider ? (activeShortParts.provider ?? '') : '',
      ...(endpointHost ? { activeEndpointHost: endpointHost } : {}),
      ...(endpointBaseUrl ? { activeEndpointBaseUrl: endpointBaseUrl } : {}),
    };
  }

  let multiProvider: boolean | undefined = runtime?.models?.multiProvider;
  if (multiProvider === undefined && runtime?.models?.pending !== true && cleanModels.length > 0) {
    multiProvider = summarizeModelProviders(modelOptions).isMultiProvider;
  }

  const allowDashboardPrefix = multiProvider === true;
  const activeGroup = currentModel
    ? resolveWireModelGroup(engine, currentModel, runtime?.models?.providers, runtime?.models?.providerNames)
    : { group: '', groupLabel: '' };
  const activeOpt = currentModel ? modelOptions.find((o) => o.value === currentModel) : undefined;
  const rawClaudeBaseUrl = usesClaudeModelLabels(engine)
    ? sanitizePublicEndpointUrl(runtime?.models?.endpointBaseUrl) || undefined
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
    if (usesClaudeModelLabels(engine)) {
      const claudeProviderLabel = claudeHost
        ? (showProviderHost ? claudeHost : customFallbackLabel)
        : 'Anthropic';
      return resolveModelDisplayParts(label, claudeProviderLabel, claudeProviderLabel, true);
    }
    return resolveModelDisplayParts(label, '', '', false);
  };

  const activeParts =
    mode === 'always' && !allowDashboardPrefix
      ? resolveSingleProviderParts(activeName)
      : resolveModelDisplayParts(activeName, activeGroup.group, activeGroup.groupLabel, allowDashboardPrefix);

  const activeShortParts =
    mode === 'never'
      ? resolveModelDisplayParts(activeShortName, '', '', false)
      : mode === 'always' && !allowDashboardPrefix
        ? resolveSingleProviderParts(activeShortName)
        : resolveModelDisplayParts(activeShortName, activeGroup.group, activeGroup.groupLabel, allowDashboardPrefix);

  const pillShouldShowProvider =
    mode !== 'never' && (mode === 'always' || allowDashboardPrefix) && Boolean(activeShortParts.provider);
  const providerLabelForLayout = pillShouldShowProvider ? (activeShortParts.provider ?? '') : '';

  return {
    modelOptions,
    activeParts,
    activeShortParts,
    multiProvider,
    pillShouldShowProvider,
    providerLabelForLayout,
    ...(activeEndpointHost ? { activeEndpointHost } : {}),
    ...(activeEndpointBaseUrl ? { activeEndpointBaseUrl } : {}),
  };
}

/** ContextRing — 上下文占用圆环（桌面 Composer 同款视觉）：环色随占比
 *  ink-faint→warn→err；点按弹信息卡（百分比大字 + 分段进度条 + 已用/剩余/窗口），
 *  卡内提供主动压缩入口（桌面 ContextRing 同款能力）。 */
export function ContextRing({
  sessionId,
  runtime,
  busy = false,
  disabled = false,
}: {
  sessionId: string;
  runtime: SessionRuntimeView | undefined;
  /** 当前回合/投递在途：与桌面 ContextRing 同口径，busy 时不提供压缩按钮。 */
  busy?: boolean;
  /** 显式禁用触发器并收起卡片（如 Sidechat 转正在途）。 */
  disabled?: boolean;
}): JSX.Element | null {
  const t = useT();
  const compactSession = useRemoteStore((s) => s.compactSession);
  const [open, setOpen] = useState(false);
  const [compacting, setCompacting] = useState(false);
  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);
  const usage = runtime?.usage;
  const card = useEnterLeave(open && !disabled, 160);
  useBackIntercept(open && !disabled, () => setOpen(false), { modal: 'context-ring' });
  if (!usage || usage.size <= 0) return null;
  const supportsCompact = runtime?.capabilities?.compact !== false;
  const pct = Math.min(1, usage.used / usage.size);
  const R = 6.5;
  const CIRC = 2 * Math.PI * R;
  const color = pct > 0.85 ? 'var(--err)' : pct > 0.65 ? 'var(--warn)' : 'var(--ink-soft)';
  const barColor = pct > 0.85 ? 'var(--err)' : pct > 0.65 ? 'var(--warn)' : 'var(--accent)';

  const startCompact = (): void => {
    if (compacting || disabled) return;
    haptics.impact('light');
    setCompacting(true);
    // 成功后才收卡；失败保留卡面便于用户重试（store 内已 toast 原因）。
    void compactSession(sessionId)
      .then(() => setOpen(false))
      .catch(() => undefined)
      .finally(() => setCompacting(false));
  };

  return (
    <div className="relative shrink-0 self-center">
      <button
        type="button"
        disabled={disabled}
        onClick={() => {
          if (disabled) return;
          setOpen(!open);
        }}
        aria-label={t('contextUsage')}
        aria-busy={compacting}
        className="flex h-7 w-7 items-center justify-center disabled:pointer-events-none disabled:opacity-45"
      >
        <svg width="17" height="17" viewBox="0 0 17 17">
          <circle cx="8.5" cy="8.5" r={R} fill="none" stroke="var(--line)" strokeWidth="2" />
          <circle
            cx="8.5"
            cy="8.5"
            r={R}
            fill="none"
            stroke={color}
            strokeWidth="2"
            strokeLinecap="round"
            strokeDasharray={`${pct * CIRC} ${CIRC}`}
            transform="rotate(-90 8.5 8.5)"
          />
        </svg>
      </button>
      {card.mounted && (
        <>
          <div
            className={`fixed inset-0 z-30 ${card.leaving ? 'overlay-out' : 'overlay-in'}`}
            style={card.leaving ? { pointerEvents: 'none' } : undefined}
            onClick={() => setOpen(false)}
          />
          <div
            className={`absolute bottom-9 right-0 z-40 w-64 rounded-2xl border border-line bg-bg p-4 shadow-xl ${card.leaving ? 'pop-out' : 'pop-in'}`}
            style={{ pointerEvents: card.leaving ? 'none' : undefined }}
          >
            <div className="mb-3 flex items-baseline justify-between">
              <span className="text-[13px] font-semibold text-ink">{t('contextUsage')}</span>
              <span className="text-lg font-semibold tabular-nums" style={{ color: pct > 0.85 ? 'var(--err)' : pct > 0.65 ? 'var(--warn)' : 'var(--ink)' }}>
                {Math.round(pct * 100)}%
              </span>
            </div>
            <div className="mb-3 h-2 overflow-hidden rounded-full bg-bg-active">
              <div
                className="h-full rounded-full transition-all duration-300"
                style={{ width: `${pct * 100}%`, background: barColor }}
              />
            </div>
            <div className="mb-3 space-y-1.5 text-[11.5px]">
              <div className="flex justify-between">
                <span className="text-ink-faint">{useI18nStore.getState().locale === 'zh' ? '已用' : 'Used'}</span>
                <span className="font-mono tabular-nums text-ink">{fmtTokens(usage.used)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-ink-faint">{useI18nStore.getState().locale === 'zh' ? '剩余' : 'Remaining'}</span>
                <span className="font-mono tabular-nums text-ink">{fmtTokens(Math.max(0, usage.size - usage.used))}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-ink-faint">{useI18nStore.getState().locale === 'zh' ? '窗口' : 'Window'}</span>
                <span className="font-mono tabular-nums text-ink">{fmtTokens(usage.size)}</span>
              </div>
            </div>
            {compacting ? (
              <div className="flex items-center gap-2 rounded-lg bg-bg-panel px-3 py-2 text-[11px] leading-5 text-ink-soft">
                <BrandSpinner size={14} color="var(--accent)" />
                <span>{t('compacting')}</span>
              </div>
            ) : busy ? (
              <div className="rounded-lg bg-bg-panel px-3 py-2 text-[11px] leading-5" style={{ color: 'var(--warn)' }}>
                {t('compactBusy')}
              </div>
            ) : !supportsCompact ? (
              <div className="rounded-lg bg-bg-panel px-3 py-2 text-[11px] leading-5 text-ink-soft">{t('compactUnsupported')}</div>
            ) : (
              <button
                onClick={startCompact}
                className="w-full rounded-lg bg-accent py-1.5 text-ui font-medium text-white transition hover:opacity-90 active:scale-[0.98]"
              >
                {t('compactStart')}
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}

/** ModelEffortPicker — 移动端复合算力抽屉（单胶囊合并 · 贴底抽屉 · 宽管星尘能量舱） */
export function ModelEffortPicker({
  sessionId,
  runtime,
  engine,
  onToast,
  busy,
  disabled = false,
  hideEffort = false,
  hideModelProvider = false,
}: {
  sessionId: string;
  runtime: SessionRuntimeView | undefined;
  engine?: string;
  onToast: (s: string, opts?: { duration?: number }) => void;
  /** 本会话是否真正在执行/等审批（可选覆盖：sidechat 分支不在会话列表里，
   *  由调用方传层内 running）。缺省按会话列表状态取，与桌面 effectBusy 同口径。 */
  busy?: boolean;
  /** 显式禁用触发器与全部选择回调（如 Sidechat 转正在途）。 */
  disabled?: boolean;
  /** 宽度退避：底栏胶囊不再显示思考深度后缀；抽屉内仍可调（能力不丢）。 */
  hideEffort?: boolean;
  /** 宽度退避：底栏胶囊不再显示 provider 前缀；抽屉内仪表盘仍完整显示。 */
  hideModelProvider?: boolean;
}): JSX.Element | null {
  const t = useT();
  const locale = useI18nStore((s) => s.locale);
  const sessionStatus = useRemoteStore((s) => s.sessions.find((m) => m.id === sessionId)?.status);
  const hostId = useRemoteStore((s) => s.hostId);
  const settings = useRemoteStore((s) => s.settings);
  const agySlot = useRemoteStore((s) => s.sessions.find((m) => m.id === sessionId)?.antigravityAccountSlot);
  const slotKey = agySlot !== undefined ? `#account-${agySlot}` : undefined;
  const showModelProvider = useRemoteStore((s) =>
    resolveComposerShowModelProvider(s.settings?.composerLayout, 'mobile'),
  );
  const modelProviderMode = useRemoteStore((s) =>
    resolveComposerModelProviderMode(s.settings?.composerLayout, 'mobile'),
  );
  const showProviderHost = useRemoteStore((s) =>
    resolveComposerShowProviderHost(s.settings?.composerLayout, 'mobile'),
  );
  const sessionBusy = isSettingEffectBusy(sessionStatus, busy);
  /** 本引擎当前是否有待生效/未应用的子代理配置（决定静态机制提示是否让位）。
   *  必须在任何 early return 之前订阅：放到 `if (!runtime) return null` 之后
   *  会变成条件 hook（React #310 黑屏）。 */
  const applyStatus = useRemoteStore((s) => (engine ? s.subagentApply[engine] : undefined));
  const applyNotice = hasSubagentApplyNotice(applyStatus);
  const [sheetOpen, setSheetOpen] = useState(false);
  useEffect(() => {
    if (disabled) setSheetOpen(false);
  }, [disabled]);
  const [view, setView] = useState<'dashboard' | 'models' | 'subagents'>('dashboard');
  const [query, setQuery] = useState('');
  const [previewIdx, setPreviewIdx] = useState<number | null>(null);
  const providerScope = runtime?.providerScope;
  const currentProviderId = providerScope?.current ?? '';
  const [browsingProviderId, setBrowsingProviderId] = useState<string>(currentProviderId);
  const effectiveBrowsingProviderId = providerScope?.effectiveMultiProvider
    ? providerScope.providers.some((p) => p.id === browsingProviderId)
      ? browsingProviderId
      : currentProviderId
    : '';
  const [browsingCatalog, setBrowsingCatalog] = useState<CodexProviderCatalog | null>(null);
  const [browsingLoading, setBrowsingLoading] = useState(false);
  const [providerSwitching, setProviderSwitching] = useState(false);

  // 外部请求展开（超窗行条「换大模型」快捷入口）：nonce 驱动，重复点击重开。
  const pickerRequest = useRemoteStore((s) => s.modelPickerRequests[sessionId]);
  const consumedPickerRequest = useRef(pickerRequest);
  useEffect(() => {
    if (pickerRequest === undefined || pickerRequest === consumedPickerRequest.current) return;
    consumedPickerRequest.current = pickerRequest;
    if (disabled) return;
    setSheetOpen(true);
  }, [pickerRequest, disabled]);

  useEffect(() => {
    setBrowsingProviderId(currentProviderId);
    setBrowsingCatalog(null);
    setQuery('');
  }, [sessionId, currentProviderId]);

  useEffect(() => {
    if (!sheetOpen) {
      setView('dashboard');
      setQuery('');
      setPreviewIdx(null);
      setBrowsingProviderId(currentProviderId);
      setBrowsingCatalog(null);
    }
  }, [sheetOpen, currentProviderId]);

  useEffect(() => {
    if (effectiveBrowsingProviderId !== browsingProviderId) {
      setBrowsingProviderId(effectiveBrowsingProviderId);
    }
  }, [effectiveBrowsingProviderId, browsingProviderId]);

  useEffect(() => {
    if (!sheetOpen || view !== 'models' || !providerScope?.effectiveMultiProvider || !effectiveBrowsingProviderId) {
      setBrowsingCatalog(null);
      setBrowsingLoading(false);
      return;
    }
    if (effectiveBrowsingProviderId === providerScope.current) {
      setBrowsingCatalog(null);
      setBrowsingLoading(false);
      return;
    }
    let cancelled = false;
    setBrowsingCatalog(null);
    setBrowsingLoading(true);
    void fetchMobileProviderCatalog(sessionId, effectiveBrowsingProviderId)
      .then((cat) => {
        if (!cancelled) setBrowsingCatalog(cat);
      })
      .finally(() => {
        if (!cancelled) setBrowsingLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [sheetOpen, view, providerScope?.effectiveMultiProvider, providerScope?.current, effectiveBrowsingProviderId, sessionId]);

  const runtimeLabels = runtime?.models?.labels;
  const hasRuntimeLabels = Boolean(runtimeLabels && Object.keys(runtimeLabels).length > 0);
  const fallbackDisplayLabels = useMemo(
    () => (hasRuntimeLabels ? undefined : readMobileBootstrapDisplayLabels(hostId, engine, slotKey)),
    [hasRuntimeLabels, hostId, engine, slotKey],
  );
  useEffect(() => {
    if (hasRuntimeLabels && runtimeLabels) {
      recordMobileBootstrapDisplayLabels(hostId, engine, slotKey, runtimeLabels);
    }
  }, [hasRuntimeLabels, hostId, engine, slotKey, runtimeLabels]);

  useBackIntercept(
    sheetOpen && !disabled,
    () => {
      if (view !== 'dashboard') setView('dashboard');
      else setSheetOpen(false);
    },
    { modal: 'model-effort-drawer' }
  );

  if (!runtime) return null;

  const currentModel = runtime.models?.current ?? '';
  const cleanModels = runtime.models?.available?.filter(Boolean) ?? [];
  const availableModels = cleanModels.includes(currentModel) || !currentModel ? cleanModels : [currentModel, ...cleanModels];
  const effectiveLabels = hasRuntimeLabels ? runtimeLabels : fallbackDisplayLabels;
  /** 展示名解析的注入式数据源（`@shared/modelCatalog` 引擎无关，枚举留在端内）：
   *  - `labels` = 服务端 `runtime.models.labels`（目录 displayName / claude 别名映射，未就绪时仅用 Display-Only 兜底）；
   *  - claude 的展示名**唯一来源**是这份投影（契约 260/171），故同时作为
   *    `claudeAliases` 传入 —— 缺投影时传空表，保证回落内置友好别名（`Claude Sonnet`）
   *    而不是裸别名；kimi / codex 的 id 本身是真实模型键，不去 `provider/` 前缀。 */
  const labelSources = {
    labels: effectiveLabels,
    claudeAliases: usesClaudeModelLabels(engine) ? (effectiveLabels ?? {}) : undefined,
    stripPrefix: engineStripsModelPrefix(engine),
    lang: locale,
  };
  const labelModel = (id: string): string => modelDisplayLabel(id, labelSources);
  const presentation = resolveMobileSessionModelPresentation({
    runtime,
    engine,
    locale,
    langAutoLabel: t('langAuto'),
    showModelProvider,
    fallbackLabels: fallbackDisplayLabels,
    modelProviderMode,
    showProviderHost,
    customFallbackLabel: t('composerSettingsProviderCustomFallback'),
  });
  const activeParts = presentation.activeParts;
  const activeShortParts = presentation.activeShortParts;
  const activeEndpointHost = presentation.activeEndpointHost;
  const isMultiProvider = presentation.multiProvider === true;
  const showProviderInBar = presentation.pillShouldShowProvider && !hideModelProvider;
  // 严守契约 380：远端仅消费主进程投影的 `runtime.models.pending`，禁止按 sessionStatus 本地复算。
  const modelLoading = resolveModelListLoading({
    mode: 'remote',
    remotePending: runtime.models?.pending === true,
    disableProvisional: true,
  });

  const effortAvailable = runtime.thinking?.available.filter(Boolean) ?? [];
  /** 有档位面就显示（与桌面 ModelPicker 同口径）：单档模型（如 pi / omp 仅 high）
   *  底栏胶囊带档位后缀、抽屉内显示档位名 + 「该模型只有一个思考深度」，不得整块消失；
   *  零档（模型无思考面）才不渲染。窄宽仍由宽度求解器 `hideEffort` 退避。 */
  const hasEffort = effortAvailable.length >= 1;
  const showEffortInBar = hasEffort && !hideEffort;
  const currentEffort = runtime.thinking?.current ?? '';
  const followDefaultEffort = !currentEffort || !effortAvailable.includes(currentEffort);
  const effortIndex = followDefaultEffort ? 0 : effortAvailable.indexOf(currentEffort);
  const effortName = followDefaultEffort ? t('engineDefaultFollow') : effortLabel(currentEffort);
  const previewEffortValue =
    previewIdx !== null && effortAvailable[previewIdx] ? effortAvailable[previewIdx]! : currentEffort;
  const previewEffortName =
    previewIdx !== null && effortAvailable[previewIdx] ? effortLabel(effortAvailable[previewIdx]!) : effortName;

  // 子代理：行来自 runtime 投影（服务端已折叠 inherit），全局作用域只能读。
  const subagentRows = runtime.subagents?.rows ?? [];
  /** unified 引擎（kimi）的统一模型真值：无逐角色语义，对话内只读 + 引导去设置页
   *  （与桌面 Composer 的 kimi 卡同构）。 */
  const subagentsUnified = runtime.subagents?.unified;
  const hasSubagents = subagentRows.length > 0 || !!subagentsUnified;
  const subagentsGlobal = !subagentsUnified && subagentRows.length > 0 && runtime.subagents?.overrides === undefined;
  const formatUnifiedSubagentModel = (model: string): string => {
    if (model === 'inherit') return t('subagentFollowMain');
    if (presentation.modelOptions.some((o) => o.value === model)) {
      return formatSelectedModelLabel(presentation.modelOptions, model, isMultiProvider, model);
    }
    const g = resolveWireModelGroup(engine, model, runtime.models?.providers, runtime.models?.providerNames);
    return resolveModelDisplayParts(labelModel(model), g.group, g.groupLabel, isMultiProvider).combined;
  };
  /** 摘要与桌面同口径：per-role 是 N/M（已指定模型的角色数 / 角色总数），
   *  unified 直接是当前统一模型（inherit 落「引擎默认」）。 */
  const subagentSummary = subagentsUnified
    ? formatUnifiedSubagentModel(subagentsUnified.model)
    : `${subagentRows.filter((r) => r.model).length}/${subagentRows.length}`;
  /** 引擎显示名（全局作用域文案里点名用）；未知引擎回落协议原值。 */
  const engineLabel = engine ? engineDisplayLabel(engine) : '';
  /** 角色候选 = 主模型目录 ∩ 角色模型合法槽位：claude 的 'default'（跟随登录）只是
   *  主模型选择器槽位，写进 AgentDefinition 会被引擎拒绝。判定单一真源在
   *  @shared/subagentCapabilities，与桌面 Composer / SettingsSubagents 同口径。 */
  const subagentModels = availableModels.filter(
    (m) => m !== 'default' && isValidSubagentModel(engine as SharedEngineId | undefined, m),
  );

  /** 「不覆盖」的真实含义：omp 的 scout/sonic 走 @smol、reviewer 走 @slow，与
   *  task/其余角色按当前主模型解不同 —— 别名语义与桌面同源（@shared），
   *  这正是「切主模型后子代理仍用旧模型」在 UI 上的解释入口。 */
  const inheritLabel = (slug: string): string => {
    const alias = builtinRoleInheritAlias(engine, slug);
    return alias ? t('subagentInheritUsesRole', { role: alias }) : t('subagentFollowMain');
  };

  /** 单个模型 → 选择器条目（短名 + provider 组头）。分组与友好名解析走共享
   *  `resolveWireModelGroup`（无 provider 维度引擎不分组，kimi 不回落 slug 首段）。 */
  const modelOptionOf = (value: string): ModelOption => {
    const { group, groupLabel } = resolveWireModelGroup(
      engine,
      value,
      runtime.models?.providers,
      runtime.models?.providerNames,
    );
    return {
      value,
      label: labelModel(value),
      ...(group ? { group, groupLabel } : {}),
    };
  };

  /** 角色选择器选项：可见模型（服务端已按展示黑名单过滤 runtime.available）；
   *  **当前角色模型即使被隐藏也保留** —— 否则选择器显示空值、用户也无法改回原模型。
   *  哨兵 `inherit` 恒在首位（`withCurrent` 的位置规则）。 */
  const subagentOptionsFor = (role: { slug: string; model?: string }): ModelOption[] => [
    ...withCurrent(
      [{ value: 'inherit', label: inheritLabel(role.slug) }, ...subagentModels.map(modelOptionOf)],
      role.model ?? 'inherit',
      modelOptionOf,
      'inherit',
    ),
  ];

  const hasCodexMultiProvider = providerScope?.effectiveMultiProvider === true;
  const browsingDifferentProvider =
    hasCodexMultiProvider && Boolean(effectiveBrowsingProviderId && effectiveBrowsingProviderId !== providerScope!.current);
  const browsingProviderChoice = hasCodexMultiProvider
    ? providerScope!.providers.find((p) => p.id === effectiveBrowsingProviderId)
    : undefined;
  const browsingBlocked = Boolean(
    hasCodexMultiProvider &&
      ((!browsingProviderChoice?.ready && !browsingProviderChoice?.authUnknown) ||
        browsingProviderChoice?.invalidReason ||
        providerSwitching),
  );
  /** 模型列表条目：浏览当前 Provider 复用 `resolveMobileSessionModelPresentation`，浏览其他 Provider 使用发现目录。 */
  const hiddenCodexModels = new Set(hiddenModelSlugs(settings, 'codex'));
  const modelOptions: ModelOption[] = browsingDifferentProvider
    ? [
        ...applyHiddenModels(
          (browsingCatalog?.models ?? []).map((m) => ({
            value: m.slug,
            label: m.displayName || m.slug,
          })),
          [...hiddenCodexModels],
        ),
      ]
    : presentation.modelOptions;
  const filteredModels = filterModelOptions(modelOptions, query);
  const trimmedQuery = query.trim();
  const showModelSearch = hasCodexMultiProvider || shouldShowModelSearch(modelOptions.length);
  const canUseCustomModel =
    Boolean(hasCodexMultiProvider && trimmedQuery && !browsingBlocked && !hiddenCodexModels.has(trimmedQuery)) &&
    !modelOptions.some((o) => o.value === trimmedQuery);
  const formatSubagentModel = (slug: string, model: string | undefined): string => {
    if (!model) return inheritLabel(slug);
    const items = subagentOptionsFor({ slug, model });
    return formatSelectedModelLabel(items, model, summarizeModelProviders(items).isMultiProvider, labelModel(model));
  };

  const handleSelectEffort = (i: number): void => {
    if (disabled) return;
    const value = effortAvailable[Math.max(0, Math.min(effortAvailable.length - 1, i))]!;
    void changeMobileEffort({
      sessionId,
      engine,
      effort: value,
      currentEffective: currentEffort,
      followDefault: followDefaultEffort,
      busy: sessionBusy,
      onToast,
    });
  };

  const executeMobileProviderSwitch = async (
    providerId: string,
    modelId: string,
  ): Promise<void> => {
    if (disabled) return;
    setProviderSwitching(true);
    try {
      const outcome = await switchMobileSessionProvider({
        sessionId,
        providerId,
        modelId,
        confirmRebuild: true,
        onToast,
      });
      if (outcome.ok) {
        setView('dashboard');
        setQuery('');
      }
    } finally {
      setProviderSwitching(false);
    }
  };

  const handlePickModel = (id: string): void => {
    if (disabled) return;
    const cleanId = id.trim();
    if (!cleanId) return;
    if (
      hasCodexMultiProvider &&
      hiddenCodexModels.has(cleanId) &&
      !modelOptions.some((option) => option.value === cleanId)
    ) {
      return;
    }
    haptics.impact('light');
    if (browsingDifferentProvider && browsingProviderChoice) {
      if (browsingBlocked) return;
      void executeMobileProviderSwitch(browsingProviderChoice.id, cleanId);
      return;
    }
    setView('dashboard');
    void changeMobileModel({
      sessionId,
      engine,
      modelId: cleanId,
      currentModelId: currentModel,
      busy: sessionBusy,
      onToast,
    });
  };

  const handlePickSubagent = (slug: string, model: string): void => {
    if (disabled) return;
    haptics.impact('light');
    void changeMobileSubagentModel({ sessionId, slug, model, onToast });
  };

  // omp：全名展示（不自截断 provider 前缀）。
  const allLabels = showsAllEffortLabels(engine);

  return (
    <>
      {/* 单一幽灵触发胶囊 (Ghost Capsule Pill)，无右侧箭头，单行防折行 */}
      <button
        type="button"
        disabled={disabled}
        onClick={() => {
          if (disabled) return;
          haptics.impact('light');
          setSheetOpen(true);
        }}
        aria-label={`${t('model')}: ${showProviderInBar ? activeShortParts.combined : activeShortParts.model}`}
        className={`flex h-7 min-w-0 shrink items-center gap-2 self-center rounded-md px-2 py-0.5 text-[11.5px] font-medium text-ink-soft transition hover:text-ink active:scale-95 active:bg-bg-hover disabled:pointer-events-none disabled:opacity-45 ${
          showProviderInBar ? 'max-w-[min(280px,68vw)]' : 'max-w-[50vw]'
        }`}
      >
        <ModelPillLabel parts={activeShortParts} showProvider={showProviderInBar} />
        {showEffortInBar && (
          <>
            <span className="h-2.5 w-px shrink-0 self-center bg-line/90" />
            <span className="shrink-0 font-medium text-ink-soft">
              {effortName}
            </span>
          </>
        )}
      </button>

      {/* 贴底复合算力抽屉 (Sheet Dock，禁用下拉关闭，防手势误触) */}
      <Sheet
        open={sheetOpen && !disabled}
        onClose={() => setSheetOpen(false)}
        dock
        portal
        dragToDismiss={false}
        cardClassName="max-h-[78vh] flex flex-col bg-bg border-t border-line/60 rounded-t-[28px] overflow-hidden"
      >
        {/* 顶部标头（双端一致标题、无硬线、无下拉手柄、带关闭按钮） */}
        <div className="flex items-center justify-between px-4 pb-2 pt-3 shrink-0">
          <div className="flex items-center gap-2">
            <Cpu size={14} className="text-accent" />
            <span className="text-[13px] font-semibold text-ink">
              {t('model')} & {t('thinking')}
            </span>
          </div>
          <div className="flex items-center gap-2">
            {engine && (
              <span className="rounded-md bg-bg-panel px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider text-ink-faint">
                {engine}
              </span>
            )}
            <button
              onClick={() => setSheetOpen(false)}
              className="flex h-6 w-6 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-panel hover:text-ink active:scale-95"
            >
              <X size={14} />
            </button>
          </div>
        </div>

        {/* 抽屉内容区：Dashboard 或 Model List */}
        <div className="flex-1 overflow-y-auto px-4 py-3">
          {view === 'dashboard' ? (
            <div className="space-y-4 px-1 py-1">
              {/* 1. 主脑模型行（水平居中，大字纯净，整行点击切模型） */}
              <div>
                <div
                  data-model-dashboard-row=""
                  onClick={() => {
                    if (disabled) return;
                    haptics.impact('light');
                    setView('models');
                  }}
                  className="flex cursor-pointer items-center justify-center gap-1.5 rounded-xl px-3 py-2 text-center transition active:bg-bg-hover"
                >
                  <span className="shrink-0 text-accent text-[13px]">✦</span>
                  <span className="min-w-0 text-[15px]">
                    <ModelPillLabel
                      parts={activeParts}
                      showProvider={Boolean(activeParts.provider)}
                      modelClassName="font-semibold text-ink"
                      providerClassName="font-normal text-ink-faint"
                    />
                  </span>
                  {/* 引擎启动期列表仍是兜底：主模型名旁给转圈，否则用户会把这唯一的
                      兜底名当成「该引擎只有一个模型」（桌面退化态胶囊转圈的手机端对应物）。 */}
                  {modelLoading.showLoading && (
                    <span className="shrink-0" aria-hidden="true">
                      <BrandSpinner size={12} />
                    </span>
                  )}
                  <ChevronRight size={15} className="shrink-0 text-ink-faint" />
                </div>
                {modelLoading.showLoading && (
                  <span role="status" aria-live="polite" className="sr-only">
                    {t('loading')}
                  </span>
                )}
                {showProviderHost && activeEndpointHost && (
                  <div
                    data-model-dashboard-host=""
                    className="mt-0.5 truncate px-4 text-center font-mono text-[10.5px] text-ink-faint/80"
                  >
                    {activeEndpointHost}
                  </div>
                )}
              </div>

              {/* 2. 思考深度星尘能量舱（紧随主脑，自然延展，无嵌套小框） */}
              {hasEffort && (
                <div className="space-y-2 px-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[11.5px] font-medium text-ink-faint">
                      {t('thinking')}
                    </span>
                    <span className="text-[12.5px] font-medium text-ink">
                      {previewEffortName}
                    </span>
                  </div>
                  <div className={disabled ? 'pointer-events-none py-1 opacity-50' : 'py-1'}>
                    <EffortSlider
                      index={effortIndex}
                      count={effortAvailable.length}
                      followDefault={followDefaultEffort}
                      disabled={disabled}
                      valueText={previewEffortName}
                      onSelect={handleSelectEffort}
                      onPreviewChange={setPreviewIdx}
                    />
                  </div>
                  {/* 首末档刻度只在多档时出现：单档会把同一个档位名印两遍（桌面同口径 `options.length > 1`）。 */}
                  {effortAvailable.length > 1 && (
                    <div className="flex justify-between px-0.5 text-[10.5px] text-ink-faint">
                      {allLabels ? (
                        effortAvailable.map((e, i) => (
                          <span
                            key={`${e}-${i}`}
                            className={e === previewEffortValue ? 'font-semibold text-ink' : ''}
                          >
                            {effortLabel(e)}
                          </span>
                        ))
                      ) : (
                        <>
                          <span className={effortAvailable[0] === previewEffortValue ? 'font-semibold text-ink' : ''}>
                            {effortLabel(effortAvailable[0]!)}
                          </span>
                          <span className={effortAvailable[effortAvailable.length - 1] === previewEffortValue ? 'font-semibold text-ink' : ''}>
                            {effortLabel(effortAvailable[effortAvailable.length - 1]!)}
                          </span>
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* 3. 子代理模型入口（引擎有逐角色能力时才出现） */}
              {hasSubagents && (
                <div
                  onClick={() => {
                    if (disabled) return;
                    haptics.impact('light');
                    setView('subagents');
                  }}
                  className="flex cursor-pointer items-center justify-between rounded-xl px-3 py-2 transition active:bg-bg-hover"
                >
                  <span className="text-[11.5px] font-medium text-ink-faint">{t('subagentModels')}</span>
                  <span className="flex min-w-0 items-center gap-1.5">
                    {/* 有待生效/未应用配置时给琥珀点：合上抽屉也能看到「还没轮到生效」
                        （或 kimi 外部实例接管未应用）。数量仅排队>0 时报，明细进子视图看。 */}
                    {applyNotice && (
                      <span className="flex shrink-0 items-center gap-1 text-[10.5px] text-warn">
                        <span className="h-1.5 w-1.5 rounded-full bg-warn" />
                        {applyStatus!.pending > 0 ? applyStatus!.pending : null}
                      </span>
                    )}
                    <span className="truncate text-[12.5px] font-medium text-ink">
                      {subagentSummary}
                    </span>
                    <ChevronRight size={15} className="shrink-0 text-ink-faint" />
                  </span>
                </div>
              )}
            </div>
          ) : view === 'models' ? (
            <div className="flex flex-col -mx-2">
              {/* 返回与搜索行 */}
              <div className="mb-2 flex items-center justify-between gap-2 px-2">
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => {
                    if (disabled) return;
                    setView('dashboard');
                  }}
                  className="flex items-center gap-1 text-[12px] font-medium text-accent active:opacity-75 disabled:opacity-45"
                >
                  <ChevronLeft size={16} />
                  <span>{t('back')}</span>
                </button>
                {/* 搜索框可见性按**查询前**候选数（过滤后变少不能把搜索框自己弄没） */}
                {showModelSearch ? (
                  <div className="relative flex-1">
                    <input
                      type="text"
                      value={query}
                      disabled={disabled}
                      onChange={(e) => {
                        if (disabled) return;
                        setQuery(e.target.value);
                      }}
                      onKeyDown={(e) => {
                        if (disabled) return;
                        if (e.key === 'Enter' && canUseCustomModel) {
                          e.preventDefault();
                          handlePickModel(trimmedQuery);
                        }
                      }}
                      placeholder={hasCodexMultiProvider ? t('codexProviderCustomModelPlaceholder') : t('modelSearchPlaceholder')}
                      className="h-8 w-full rounded-full border border-line/60 bg-bg-panel pl-8 pr-3 text-[12px] text-ink outline-none placeholder:text-ink-faint focus:border-accent/60 disabled:opacity-50"
                    />
                    <Search size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-faint" />
                    {query && (
                      <button
                        type="button"
                        disabled={disabled}
                        onClick={() => {
                          if (disabled) return;
                          setQuery('');
                        }}
                        className="absolute right-2 top-1/2 -translate-y-1/2 text-ink-faint active:text-ink disabled:opacity-45"
                      >
                        <X size={12} />
                      </button>
                    )}
                  </div>
                ) : (
                  <span className="text-[12px] font-semibold text-ink-faint pr-1">{t('model')}</span>
                )}
              </div>

              {/* Codex 会话级 Provider 切换条（单 Provider 场景不渲染） */}
              {hasCodexMultiProvider && providerScope && (
                <div className="mb-2 space-y-1.5 px-2" data-codex-provider-switcher="">
                  <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label={t('codexProviderLabel')}>
                    {providerScope.providers.map((p) => {
                      const active = p.id === effectiveBrowsingProviderId;
                      const isCurrent = p.id === providerScope.current;
                      const dotClass = p.invalidReason
                        ? 'bg-err'
                        : p.authUnknown
                          ? 'bg-ink-faint/50'
                          : !p.ready
                            ? 'bg-warn'
                            : 'bg-ok';
                      return (
                        <button
                          key={p.id}
                          type="button"
                          role="tab"
                          aria-selected={active}
                          aria-current={isCurrent ? 'true' : undefined}
                          data-codex-provider-tab={p.id}
                          disabled={disabled || providerSwitching}
                          onClick={() => {
                            haptics.impact('light');
                            if (p.id !== effectiveBrowsingProviderId) {
                              setBrowsingCatalog(null);
                              setBrowsingLoading(p.id !== providerScope.current);
                            }
                            setBrowsingProviderId(p.id);
                            setQuery('');
                          }}
                          className={`flex h-7 max-w-[160px] items-center gap-1.5 rounded-lg px-2.5 text-[11.5px] transition active:scale-95 disabled:opacity-50 ${
                            active
                              ? 'bg-accent/15 font-semibold text-accent'
                              : 'bg-bg-panel font-medium text-ink-soft'
                          }`}
                        >
                          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`} aria-hidden="true" />
                          <span className="min-w-0 truncate">{p.label}</span>
                          {isCurrent && <span className="shrink-0 text-[9px] opacity-70" aria-hidden="true">●</span>}
                        </button>
                      );
                    })}
                    {browsingDifferentProvider && browsingLoading && modelOptions.length > 0 && (
                      <span className="shrink-0" aria-hidden="true">
                        <BrandSpinner size={12} color="var(--accent)" />
                      </span>
                    )}
                  </div>
                  {showProviderHost &&
                    extractEndpointHost(browsingProviderChoice?.baseUrl, {
                      excludeOfficialHosts: CODEX_OFFICIAL_HOSTS,
                    }) && (
                      <div
                        data-codex-provider-host=""
                        className="truncate px-0.5 font-mono text-[10.5px] text-ink-faint/85"
                      >
                        {extractEndpointHost(browsingProviderChoice?.baseUrl, {
                          excludeOfficialHosts: CODEX_OFFICIAL_HOSTS,
                        })}
                      </div>
                    )}
                  {providerScope.configIssue && (
                    <div className="rounded-lg bg-warn/10 px-2.5 py-1.5 text-[11px] leading-relaxed text-warn">
                      {t('codexProviderConfigIssueHint', { issue: providerScope.configIssue })}
                    </div>
                  )}
                  {browsingProviderChoice && ((!browsingProviderChoice.ready && !browsingProviderChoice.authUnknown) || browsingProviderChoice.invalidReason) && (
                    <div className="rounded-lg bg-err/10 px-2.5 py-1.5 text-[11px] leading-relaxed text-err">
                      {browsingProviderChoice.invalidReason
                        ? browsingProviderChoice.invalidReason
                        : browsingProviderChoice.unavailableReason === 'provider-not-found'
                          ? t('codexProviderUnavailableMissing')
                          : t('codexProviderUnavailableAuth')}
                    </div>
                  )}
                </div>
              )}

              {/* 引擎启动期列表仍是兜底：显式加载行（复用跨端共享 ModelLoadingRow），
                  否则这唯一一条兜底会被当成真实目录。 */}
              {!browsingDifferentProvider && modelLoading.showLoading && <ModelLoadingRow />}

              {/* 模型列表（渲染件与设置页子代理选择器共用 `ModelList`，分组/选中态单源） */}
              {canUseCustomModel && (
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => handlePickModel(trimmedQuery)}
                  className="mx-2 mb-1.5 flex items-center justify-between rounded-xl bg-accent/10 px-3 py-2 text-left text-[12px] font-medium text-accent active:bg-accent/15 disabled:pointer-events-none disabled:opacity-45"
                >
                  <span className="min-w-0 truncate">
                    {t('codexProviderCustomModelUse', { model: trimmedQuery })}
                  </span>
                </button>
              )}
              {browsingDifferentProvider && browsingLoading && modelOptions.length === 0 ? (
                <ModelLoadingRow label={t('codexProviderCatalogLoading')} />
              ) : (
                <ModelList
                  items={
                    disabled || browsingBlocked || (!browsingDifferentProvider && modelLoading.disableChoices)
                      ? filteredModels.map((item) => ({ ...item, disabled: true }))
                      : filteredModels
                  }
                  showGroups={isMultiProvider && !hasCodexMultiProvider}
                  showGroupHost={showProviderHost}
                  showRowHost={showProviderHost && !(isMultiProvider && !hasCodexMultiProvider) && Boolean(trimmedQuery)}
                  current={browsingDifferentProvider ? '' : currentModel}
                  onPick={handlePickModel}
                  emptyText={
                    !browsingDifferentProvider && modelLoading.showLoading && !(modelOptions.length > 0 && trimmedQuery)
                      ? undefined
                      : hasCodexMultiProvider && !trimmedQuery
                        ? browsingCatalog?.error || t('codexProviderCatalogEmpty')
                        : t('ocNoMatch')
                  }
                />
              )}
            </div>
          ) : (
            <div className="flex flex-col -mx-2">
              {/* 二级导航头（与模型视图同构：返回 + 标题） */}
              <div className="mb-2 flex items-center gap-2 px-2">
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => {
                    if (disabled) return;
                    setView('dashboard');
                  }}
                  className="flex items-center gap-1 text-[12px] font-medium text-accent active:opacity-75 disabled:opacity-45"
                >
                  <ChevronLeft size={16} />
                  <span>{t('back')}</span>
                </button>
                <span className="text-[12px] font-semibold text-ink-faint">{t('subagentModels')}</span>
              </div>

              <div className="px-3 pb-1 text-[11px] leading-relaxed text-ink-faint">
                {subagentsGlobal || subagentsUnified
                  ? t('subagentGlobalScopeHint', { engine: engineLabel })
                  : t('subagentHint', { follow: t('engineDefaultFollow') })}
              </div>

              {/* unified（kimi）：单一统一模型，只读真值一行 —— 与桌面 Composer 的
                  kimi 卡同构；改动的家在引擎设置页。 */}
              {subagentsUnified ? (
                <div className="divide-y divide-line/40">
                  <div className="flex items-center justify-between gap-3 px-2.5 py-2.5">
                    <span className="min-w-0 truncate text-[12.5px] text-ink">{t('kimiSubagentTitle')}</span>
                    <span className="min-w-0 truncate text-[11.5px] text-ink-faint">
                      {formatUnifiedSubagentModel(subagentsUnified.model)}
                    </span>
                  </div>
                </div>
              ) : subagentsGlobal ? (
                <div className="divide-y divide-line/40">
                  {subagentRows.map((r) => (
                    <div key={r.slug} className="flex items-center justify-between gap-3 px-2.5 py-2.5">
                      <span className="min-w-0 truncate text-[12.5px] text-ink">{r.displayName}</span>
                      <span className="min-w-0 truncate text-[11.5px] text-ink-faint">
                        {formatSubagentModel(r.slug, r.model)}
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="divide-y divide-line/40">
                  {subagentRows.map((r) => (
                    <div key={r.slug} className={disabled ? 'pointer-events-none px-2.5 py-2 opacity-50' : 'px-2.5 py-2'}>
                      <div className="mb-1 text-[12.5px] text-ink">{r.displayName}</div>
                      <MobileSelect
                        title={r.displayName}
                        value={r.model ?? 'inherit'}
                        options={subagentOptionsFor(r)}
                        onChange={(m) => handlePickSubagent(r.slug, m)}
                        disabled={disabled}
                        variant="ghost"
                        className="w-full"
                        listStyle="model"
                      />
                    </div>
                  ))}
                </div>
              )}

              {/* 生效进度（主进程真源）：刚在这里改过角色模型时，直接给真实状态而
                  不是静态说教 —— 只有「当前确实没有待生效」时才回落到机制说明。 */}
              <SubagentApplyStatusLine engine={engine ?? ''} className="px-3 pt-2" />
              {!subagentsGlobal && !subagentsUnified && runtime.subagents?.appliesOnSuspend && !applyNotice && (
                <div className="px-3 pt-2 text-[11px] leading-relaxed text-warn">
                  {t('subagentSuspendHint')}
                </div>
              )}
              {(subagentsGlobal || subagentsUnified) && engine && (
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => {
                    if (disabled) return;
                    haptics.impact('light');
                    location.hash = `#settings?engine=${encodeURIComponent(engine)}`;
                  }}
                  className="mx-3 mt-2 self-start rounded-full bg-bg-active px-3 py-1.5 text-[11.5px] font-medium text-accent active:scale-95 disabled:pointer-events-none disabled:opacity-45"
                >
                  {t('subagentGoEngineSettings')}
                </button>
              )}
            </div>
          )}
        </div>
      </Sheet>
    </>
  );
}

/** 同时识别引擎失败 token 与当前实际消息文本，避免只认 token 时退化成无归因报错。 */
export function describeTowerFailure(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/experiment-off|tower experiment is disabled|KIMI_CODE_EXPERIMENTAL_TOWER/i.test(msg)) return translate('towerErrExperimentOff');
  if (/feature-not-assembled|tower feature is not assembled/i.test(msg)) return translate('towerErrNotAssembled');
  if (/owned-by-live-session|another live session owns|already.*tower|another session/i.test(msg)) return translate('towerErrOwned');
  if (/not-main-agent|only supported by the main agent/i.test(msg)) return translate('towerErrNotMain');
  if (/基准分支|不是 git 仓库|Base branch|not a git repository/i.test(msg)) return msg;
  return translate('towerErrGeneric', { detail: msg });
}

/**
 * TowerSwitch — 塔模式开关（kimi 原生 `tower_mode`），与 Plan / Goal 开关同区。
 *
 * ## 为什么开关不在塔行条里
 *
 * 行条的可见性由 `@shared/towerRail` 判定：**塔已开启才渲染**（塔关着时没有看板可
 * 展示）。所以「开塔」在行条里**永远点不到** —— 开关必须有一处常驻可达面。桌面把
 * 它放在 Composer 工具条（`TowerToggle`），手机端放在 ＋ 菜单（本组件），
 * 行条那边只留「汇报 / 收尾」。**两端同一分工**。
 *
 * ## 二次确认
 *
 * 开关都是写动作，而开塔会让引擎在当前分支上建立塔基准（`git checkout -b` 切走
 * 主检出，可能把未提交改动带进新分支）—— 触屏误触率高，故必须过应用内确认
 * （契约 127：禁原生 confirm/alert）。**base 不在此选择**：主进程按「当前分支」
 * 解析（与官方 TUI `/tower on`、Web 🗼 同口径），分支选择器留在桌面。
 */
export function TowerSwitch({
  capable,
  active,
  onSetTower,
  variant = 'menu',
}: {
  /** 引擎是否有原生塔面（`capabilities.tower` 投影）。false = 整行不渲染 ——
   *  能力判定走投影单一真源，本组件不猜引擎（契约 311）。 */
  capable: boolean;
  active: boolean;
  onSetTower?: (active: boolean) => void;
  /** menu = ＋ 菜单整行（默认）；inline = 底栏 32px 圆钮。确认弹层两种形态共用。 */
  variant?: 'menu' | 'inline';
}): JSX.Element | null {
  const t = useT();
  // hook 必须在 early return 之前（hooks-guard 硬拦）。
  const [pending, setPending] = useState<'enter' | 'exit' | null>(null);
  if (!capable || !onSetTower) return null;

  const toggle = (): void => {
    haptics.impact('light');
    setPending(active ? 'exit' : 'enter');
  };

  return (
    <>
      {variant === 'inline' ? (
        <button
          type="button"
          onPointerDown={(e) => e.preventDefault()}
          onClick={toggle}
          aria-label={t('towerRailTitle')}
          aria-pressed={active}
          className="relative -ml-1 flex h-8 w-8 shrink-0 items-center justify-center self-center rounded-full transition active:bg-bg-hover active:scale-90"
          style={{ color: active ? 'var(--accent)' : 'var(--ink-soft)' }}
        >
          <TowerGlyph size={14.5} />
        </button>
      ) : (
        <div
          onClick={toggle}
          className="flex cursor-pointer items-center gap-2.5 rounded-xl px-2.5 py-2 text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
        >
          <span className="flex h-5 w-5 shrink-0 items-center justify-center">
            <span style={{ color: active ? 'var(--accent)' : 'var(--ink-soft)' }}>
              <TowerGlyph size={14} />
            </span>
          </span>
          <span className="min-w-0 flex-1 text-ink">{t('towerRailTitle')}</span>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              toggle();
            }}
            className="rounded-full border px-2.5 py-0.5 text-[11.5px] font-medium transition active:scale-95"
            style={{
              borderColor: active ? 'transparent' : 'color-mix(in srgb, var(--line) 60%, transparent)',
              background: active ? 'var(--accent)' : 'var(--bg-panel)',
              color: active ? '#fff' : 'var(--ink-faint)',
            }}
          >
            {active ? t('towerSwitchOn') : t('towerSwitchOff')}
          </button>
        </div>
      )}

      {/* 开塔确认：把「基准分支取当前分支」与后果讲清（见上方注释）。 */}
      <ConfirmDialog
        open={pending === 'enter'}
        portal
        title={t('towerEnterConfirmTitle')}
        message={t('towerEnterConfirmBody')}
        confirmLabel={t('towerEnter')}
        onConfirm={() => {
          setPending(null);
          onSetTower(true);
        }}
        onClose={() => setPending(null)}
      />
      {/* 关塔确认：只退出塔模式，不拆检出、不删分支（要拆用行条的「收尾」）。 */}
      <ConfirmDialog
        open={pending === 'exit'}
        portal
        title={t('towerExitConfirmTitle')}
        message={t('towerExitConfirmBody')}
        confirmLabel={t('towerExit')}
        onConfirm={() => {
          setPending(null);
          onSetTower(false);
        }}
        onClose={() => setPending(null)}
      />
    </>
  );
}
