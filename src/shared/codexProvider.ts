/**
 * codexProvider — 会话级 Provider 轴（Codex 多 `[model_providers.*]`）的共享类型与纯函数真源。
 *
 * 与模型级 Provider 轴（opencode / omp / dsh / pi / kimi 的 `engineHasModelProvider`）严格正交：
 *  - Codex 单个聚合 Provider 下的模型 slug 常自带 `/`（如 `wb/g:deepseek-flash` 与 `minimax-m4` 混排），
 *    因此绝不将 Codex 塞入 `engineHasModelProvider` 或按 `/` 拆组；
 *  - Codex 的 Provider 轴来自 `~/.codex/config.toml` 的 `[model_providers.*]`（以及已鉴权/激活的内置 `openai`），
 *    仅在有效可选 Provider ≥ 2 家时激活双端展示与会话级切换 UI；
 *  - 零引擎字面量比较（满足 `check-engine-literals` 零基线要求）。
 */

import type { CodexCatalogModel, CodexConfigProvider, CodexConfigSnapshot, EngineId } from './domain/engine';
import { isCodexAuthed } from './engineAuth';
import { engineManifest } from './engines';
import type { ModelDisplayParts } from './modelCatalog';
import {
  CODEX_OFFICIAL_HOSTS,
  PROVIDER_DISPLAY_NAMES,
  extractEndpointHost,
  sanitizePublicEndpointUrl,
} from './modelCatalog';

/** 该引擎是否支持会话级 Provider 轴（当前为 Codex `[model_providers.*]`，由清单能力位派生，零引擎字面量）。 */
export function engineSupportsSessionProviderSwitch(engine: EngineId | string | undefined): boolean {
  if (!engine) return false;
  return engineManifest(engine as EngineId)?.modelCatalogSource === 'codex-config';
}

export const DEFAULT_CODEX_PROVIDER_ID = 'openai';

/** 已有历史/已绑定线程的会话切换 Provider 时，需显式确认重建的稳定错误码与 IPC 透传标记。 */
export const CONFIRM_REBUILD_REQUIRED_CODE = 'CONFIRM_REBUILD_REQUIRED';
export const CONFIRM_REBUILD_ERROR_TAG = '[CONFIRM_REBUILD_REQUIRED]';

export function isConfirmRebuildError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return typeof err === 'string' && err.includes(CONFIRM_REBUILD_ERROR_TAG);
  }
  const rec = err as { code?: unknown; message?: unknown; data?: { code?: unknown } };
  if (rec.code === CONFIRM_REBUILD_REQUIRED_CODE || rec.data?.code === CONFIRM_REBUILD_REQUIRED_CODE) {
    return true;
  }
  return typeof rec.message === 'string' && rec.message.includes(CONFIRM_REBUILD_ERROR_TAG);
}

/** Codex 0.148+ 禁止在 `[model_providers.*]` 中覆写的保留内置表 ID（覆写会让 Codex 丢弃整份 config.toml）。 */
export const CODEX_RESERVED_PROVIDER_TABLE_IDS: ReadonlySet<string> = new Set([
  'openai',
  'ollama',
  'lmstudio',
]);

/** Codex 内置非 OpenAI Provider（无需 OpenAI OAuth / API Key）。 */
export const CODEX_BUILTIN_NON_OPENAI_PROVIDERS: ReadonlySet<string> = new Set([
  'ollama',
  'lmstudio',
  'amazon-bedrock',
  'amazon-bedrock-runtime',
  'gcp',
]);

/** Codex Provider 鉴权方式（替代失真的 `hasKey` 布尔判断）。 */
export type CodexProviderAuthKind =
  | 'bearer'
  | 'env-key'
  | 'headers'
  | 'openai-auth'
  | 'builtin-local'
  | 'none';

/** 会话级 Provider 选项（桌面与手机渲染共用，不含任何密钥或本地路径）。 */
export interface SessionProviderChoice {
  readonly id: string;
  readonly label: string;
  readonly ready: boolean;
  /** 认证探针尚未确认（如 fast 档或超时降级），UI 应给中性提示且允许浏览模型。 */
  readonly authUnknown?: boolean;
  readonly authKind?: CodexProviderAuthKind;
  readonly isDefault?: boolean;
  readonly isBuiltin?: boolean;
  readonly defaultModel?: string;
  /** 脱敏后的公开 baseUrl（已剥 userinfo / query / fragment），仅自定义 Provider 存在。 */
  readonly baseUrl?: string;
  readonly invalidReason?: string;
  readonly unavailableReason?: string;
}

/** 会话级 Provider 作用域投影（正交于模型级 `models.providers` / `models.multiProvider`）。 */
export interface SessionProviderScope {
  readonly kind: 'codex-provider';
  /** 本会话当前生效的 Provider ID（`meta.codexProviderId || activeProvider || 'openai'`）。 */
  readonly current: string;
  /** 本会话当前生效的 Provider 友好名。 */
  readonly currentLabel: string;
  /** 本会话当前生效 Provider 的脱敏公开 baseUrl（仅自定义端点存在）。 */
  readonly currentBaseUrl?: string;
  /** 本机可切换的 Provider 列表。 */
  readonly providers: readonly SessionProviderChoice[];
  /** 是否实际具备 ≥ 2 个可用/声明的 Provider（场景 A 单 Provider 时为 false，零 UI 侵入）。 */
  readonly effectiveMultiProvider: boolean;
  /** 当 `config.toml` 存在会令 Codex 丢弃整份配置的坏 `[model_providers.*]` 时透出摘要。 */
  readonly configIssue?: string;
}

/** 单个 Codex Provider 的目录发现结果（纯发现态，不改动会话状态）。 */
export function mergeCodexCatalogModels(
  primary: readonly CodexCatalogModel[],
  fallback: readonly CodexCatalogModel[],
): CodexCatalogModel[] {
  const remaining = new Map(fallback.map((model) => [model.slug, model]));
  const out: CodexCatalogModel[] = [];
  for (const model of primary) {
    if (!model.slug || remaining.has(model.slug) === false && out.some((entry) => entry.slug === model.slug)) continue;
    const base = remaining.get(model.slug);
    const merged = base ? { ...base, ...model } : model;
    if (base?.isDefault || model.isDefault) merged.isDefault = true;
    out.push(merged);
    remaining.delete(model.slug);
  }
  for (const model of remaining.values()) out.push(model);
  return out;
}

export interface CodexProviderCatalog {
  readonly providerId: string;
  readonly providerLabel: string;
  readonly models: readonly CodexCatalogModel[];
  readonly defaultModel?: string;
  readonly defaultEffort?: string;
  readonly source: 'catalog-json' | 'probe' | 'endpoint' | 'profiles' | 'fallback';
  readonly ready: boolean;
  readonly catalogReady?: boolean;
  readonly error?: string;
}

/** 会话级切换 Provider 的原子提交请求（发现态与提交态分离）。 */
export interface SwitchProviderRequest {
  readonly sessionId: string;
  readonly providerId: string;
  /** 目标模型 ID；必须显式给定或通过 `useProviderDefault: true` 使用目标 Provider 声明的默认模型。 */
  readonly modelId?: string;
  readonly useProviderDefault?: boolean;
  readonly effort?: string | null;
  /** 会话已有历史消息或已绑定引擎线程时默认直接重建并携带本地历史；仅显式传 `false` 时主进程以 `CONFIRM_REBUILD_REQUIRED` 拒绝。 */
  readonly confirmRebuild?: boolean;
}

/** 会话级切换 Provider 的结构化结果。 */
export interface SwitchProviderResult {
  readonly sessionId: string;
  readonly providerId: string;
  readonly providerLabel: string;
  readonly modelId: string;
  readonly effort?: string;
  readonly rebuiltThread: boolean;
  /** 主进程是否已将该 Provider 持久化绑定在 `SessionMeta.codexProviderId`（同 Provider 快路径未落 pin 时为 false）。 */
  readonly pinned?: boolean;
}

/** 已知拒收 Codex 内置 `web_search` 托管工具的原生第三方 Responses 端点主域名（DNS 标签边界匹配）。 */
const CODEX_WEB_SEARCH_REJECT_HOSTS: readonly string[] = [
  'minimaxi.com',
  'minimax.io',
  'minimax.cn',
  'bigmodel.cn',
  'z.ai',
  'xiaomimimo.com',
  'longcat.chat',
  'stepfun.com',
  'stepfun.ai',
];

/** 已知原生网关拒收 `web_search` 的模型品牌前缀（按末段 `/` 之后匹配）。 */
const CODEX_WEB_SEARCH_REJECT_MODEL_PREFIXES: readonly string[] = [
  'minimax',
  'glm',
  'mimo',
  'longcat',
];

/** 从 URL / host 提取小写主机名（不抛错）。 */
export function extractCodexHost(urlOrHost: string | undefined): string {
  const trimmed = (urlOrHost ?? '').trim();
  if (!trimmed) return '';
  const withoutScheme = trimmed.includes('://') ? trimmed.slice(trimmed.indexOf('://') + 3) : trimmed;
  const authority = withoutScheme.split(/[/?#]/, 1)[0] ?? '';
  const hostPort = authority.includes('@') ? authority.slice(authority.lastIndexOf('@') + 1) : authority;
  const host = hostPort.startsWith('[')
    ? (hostPort.slice(1).split(']', 1)[0] ?? '')
    : (hostPort.split(':', 1)[0] ?? '');
  return host.replace(/\.+$/, '').toLowerCase();
}

/** DNS 标签边界匹配（避免 `z.ai` 误匹配 `xyz.ai`）。 */
export function codexHostMatchesAny(urlOrHost: string | undefined, hosts: readonly string[]): boolean {
  const host = extractCodexHost(urlOrHost);
  if (!host) return false;
  return hosts.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

/** 判定第三方 Responses 端点/模型是否需要兜底关闭 `web_search`（仅在用户未显式配置 `web_search` 时调用）。 */
export function shouldDisableCodexWebSearch(
  baseUrl: string | undefined,
  modelId: string | undefined,
): boolean {
  if (codexHostMatchesAny(baseUrl, CODEX_WEB_SEARCH_REJECT_HOSTS)) return true;
  const rawModel = (modelId ?? '').trim().toLowerCase();
  if (!rawModel) return false;
  const leaf = rawModel.includes('/') ? rawModel.slice(rawModel.lastIndexOf('/') + 1) : rawModel;
  return CODEX_WEB_SEARCH_REJECT_MODEL_PREFIXES.some(
    (prefix) => leaf === prefix || leaf.startsWith(`${prefix}-`) || leaf.startsWith(`${prefix}_`),
  );
}

/** 解析会话当前生效的 Codex Provider ID。 */
export function resolveCodexEffectiveProviderId(
  sessionProviderId: string | undefined,
  activeConfigProvider: string | undefined,
): string {
  const pinned = sessionProviderId?.trim();
  if (pinned) return pinned;
  const active = activeConfigProvider?.trim();
  if (active) return active;
  return DEFAULT_CODEX_PROVIDER_ID;
}

/** Provider 友好展示名：优先 `[model_providers.<id>].name` → 内置表 → `PROVIDER_DISPLAY_NAMES` → 原 ID。 */
export function codexProviderDisplayLabel(
  id: string,
  providers?: readonly Pick<CodexConfigProvider, 'id' | 'name'>[],
): string {
  const trimmed = id.trim();
  if (!trimmed) return '';
  const hit = providers?.find((p) => p.id === trimmed);
  const declared = hit?.name?.trim();
  if (declared) return declared;
  const lower = trimmed.toLowerCase();
  if (lower === 'openai') return 'OpenAI';
  if (lower === 'ollama') return 'Ollama';
  if (lower === 'lmstudio') return 'LM Studio';
  if (lower === 'custom') return 'Custom';
  return PROVIDER_DISPLAY_NAMES[lower] ?? PROVIDER_DISPLAY_NAMES[trimmed] ?? trimmed;
}

/**
 * 从 Codex 配置快照 + 会话绑定值构建 `SessionProviderScope`。
 *
 * 规则：
 *  - 收录所有 `[model_providers.*]`；
 *  - 内置 `openai` 仅在以下任一条件满足时收录：
 *    ① 当前配置默认走 `openai`（未设 `activeProvider` 或为 `'openai'`）；
 *    ② 当前会话显式绑定 `'openai'`；
 *    ③ 检测到 OpenAI 登录态（`authMode !== 'none'`）；
 *  - `effectiveMultiProvider` 为 `choices.length >= 2`；
 *  - 若当前会话绑定的 `sessionProviderId` 不在列表中（例如配置被删除），仍补一条 `ready: false` 幽灵项，
 *    遵守「读取时不静默篡改持久化选择」原则，交由 UI 显式提示。
 */
export function buildCodexSessionProviderScope(input: {
  snapshot: Pick<
    CodexConfigSnapshot,
    'activeProvider' | 'providers' | 'authMode' | 'authProbeState' | 'requiresOpenaiAuth' | 'model' | 'providerConfigIssue'
  > | null | undefined;
  sessionProviderId?: string;
}): SessionProviderScope | undefined {
  const snap = input.snapshot;
  if (!snap) return undefined;
  const providers = snap.providers ?? [];

  const activeConfigProvider = snap.activeProvider?.trim() || DEFAULT_CODEX_PROVIDER_ID;
  const current = resolveCodexEffectiveProviderId(input.sessionProviderId, snap.activeProvider);
  const choices: SessionProviderChoice[] = [];
  const seen = new Set<string>();

  const hasCustomOpenAiTable = providers.some((p) => p.id === DEFAULT_CODEX_PROVIDER_ID && p.invalidReason);
  const includeBuiltinOpenAi =
    !hasCustomOpenAiTable &&
    (activeConfigProvider === DEFAULT_CODEX_PROVIDER_ID ||
      current === DEFAULT_CODEX_PROVIDER_ID ||
      isCodexAuthed(snap.authMode));

  if (includeBuiltinOpenAi) {
    seen.add(DEFAULT_CODEX_PROVIDER_ID);
    const authUnknown = snap.authMode === 'unknown' || snap.authProbeState === 'unknown';
    const openAiReady =
      isCodexAuthed(snap.authMode) ||
      (activeConfigProvider === DEFAULT_CODEX_PROVIDER_ID && snap.requiresOpenaiAuth === false);
    const openAiDefaultModel = providers.find((p) => p.id === DEFAULT_CODEX_PROVIDER_ID)?.profileModel
      ?? (activeConfigProvider === DEFAULT_CODEX_PROVIDER_ID ? snap.model : undefined);
    choices.push({
      id: DEFAULT_CODEX_PROVIDER_ID,
      label: codexProviderDisplayLabel(DEFAULT_CODEX_PROVIDER_ID),
      ready: openAiReady,
      authKind: 'openai-auth',
      isBuiltin: true,
      ...(activeConfigProvider === DEFAULT_CODEX_PROVIDER_ID ? { isDefault: true } : {}),
      ...(openAiDefaultModel ? { defaultModel: openAiDefaultModel } : {}),
      // 认证探针尚未确认时（unknown）不得谎报 openai-auth-missing，改透 authUnknown。
      ...(!openAiReady && authUnknown ? { authUnknown: true } : {}),
      ...(!openAiReady && !authUnknown ? { unavailableReason: 'openai-auth-missing' } : {}),
    });
  }

  for (const p of providers) {
    if (!p.id || seen.has(p.id)) continue;
    if (p.isBuiltin) {
      if (!CODEX_BUILTIN_NON_OPENAI_PROVIDERS.has(p.id)) continue;
      seen.add(p.id);
      const isDefault = p.id === activeConfigProvider;
      const defaultModel = p.profileModel || (isDefault ? snap.model : undefined);
      choices.push({
        id: p.id,
        label: codexProviderDisplayLabel(p.id, providers),
        ready: p.ready ?? p.hasKey,
        authKind: 'builtin-local',
        isBuiltin: true,
        ...(isDefault ? { isDefault: true } : {}),
        ...(defaultModel ? { defaultModel } : {}),
      });
      continue;
    }
    if (p.id === DEFAULT_CODEX_PROVIDER_ID && !p.invalidReason) continue;
    seen.add(p.id);
    const isDefault = p.id === activeConfigProvider;
    const ready = p.invalidReason ? false : (p.ready ?? p.hasKey);
    const defaultModel = p.profileModel || (isDefault ? snap.model : undefined);
    const publicOrigin =
      extractEndpointHost(p.baseUrl, { excludeOfficialHosts: CODEX_OFFICIAL_HOSTS })
        ? sanitizePublicEndpointUrl(p.baseUrl)
        : '';
    choices.push({
      id: p.id,
      label: codexProviderDisplayLabel(p.id, providers),
      ready,
      ...(p.authKind ? { authKind: p.authKind } : {}),
      ...(isDefault ? { isDefault: true } : {}),
      ...(defaultModel ? { defaultModel } : {}),
      ...(publicOrigin ? { baseUrl: publicOrigin } : {}),
      ...(p.invalidReason ? { invalidReason: p.invalidReason } : {}),
      ...(!ready && !p.invalidReason ? { unavailableReason: 'auth-missing' } : {}),
    });
  }

  if (CODEX_BUILTIN_NON_OPENAI_PROVIDERS.has(activeConfigProvider) && !seen.has(activeConfigProvider)) {
    seen.add(activeConfigProvider);
    const activeProfile = providers.find((provider) => provider.id === activeConfigProvider);
    const defaultModel = activeProfile?.profileModel || snap.model;
    choices.unshift({
      id: activeConfigProvider,
      label: codexProviderDisplayLabel(activeConfigProvider, providers),
      ready: true,
      authKind: 'builtin-local',
      isBuiltin: true,
      isDefault: true,
      ...(defaultModel ? { defaultModel } : {}),
    });
  }

  if (current && !seen.has(current)) {
    const isBuiltinNonOpenAi = CODEX_BUILTIN_NON_OPENAI_PROVIDERS.has(current);
    const defaultModel = providers.find((provider) => provider.id === current)?.profileModel
      || (current === activeConfigProvider ? snap.model : undefined);
    choices.unshift({
      id: current,
      label: codexProviderDisplayLabel(current, providers),
      ready: isBuiltinNonOpenAi,
      ...(isBuiltinNonOpenAi ? { authKind: 'builtin-local' as const, isBuiltin: true } : {}),
      ...(current === activeConfigProvider ? { isDefault: true } : {}),
      ...(defaultModel ? { defaultModel } : {}),
      ...(!isBuiltinNonOpenAi ? { unavailableReason: 'provider-not-found' } : {}),
    });
  }

  const currentChoice = choices.find((c) => c.id === current);
  const currentLabel = currentChoice?.label || codexProviderDisplayLabel(current, providers);
  const realChoiceCount = choices.filter(
    (c) => c.unavailableReason !== 'provider-not-found' && c.unavailableReason !== 'openai-auth-missing',
  ).length;
  return {
    kind: 'codex-provider',
    current,
    currentLabel,
    ...(currentChoice?.baseUrl ? { currentBaseUrl: currentChoice.baseUrl } : {}),
    providers: choices,
    effectiveMultiProvider: realChoiceCount >= 2,
    ...(snap.providerConfigIssue ? { configIssue: snap.providerConfigIssue } : {}),
  };
}

/**
 * 会话级 Provider 展示拆分（**故意不做 `alreadyPrefixed` 前缀去重**）：
 * 场景 A 下的 `wb/g:deepseek-flash` 配在 provider `wb` 或 `custom` 下时，`wb/` 是真实模型路由前缀，
 * 必须原样保留在 `model` 字段中，绝不误剥成 `g:deepseek-flash`。
 */
export function resolveSessionProviderDisplayParts(
  modelLabel: string,
  providerScope: Pick<SessionProviderScope, 'effectiveMultiProvider' | 'currentLabel'> | null | undefined,
  opts?: { allowSingleProvider?: boolean },
): ModelDisplayParts {
  const cleanModel = modelLabel.trim();
  const provider =
    providerScope && (providerScope.effectiveMultiProvider || opts?.allowSingleProvider)
      ? providerScope.currentLabel.trim()
      : '';
  if (!cleanModel || !provider) {
    return { model: cleanModel, combined: cleanModel, alreadyPrefixed: false };
  }
  return {
    provider,
    model: cleanModel,
    combined: `${provider} / ${cleanModel}`,
    alreadyPrefixed: false,
  };
}

export function resolveCodexEffectiveProviderForSession(input: {
  sessionProviderId?: string;
  codexSnap: Pick<CodexConfigSnapshot, 'activeProvider' | 'providers' | 'authMode' | 'requiresOpenaiAuth' | 'model' | 'providerConfigIssue'> | null | undefined;
}): string {
  const activeProvider = input.codexSnap?.activeProvider?.trim() || DEFAULT_CODEX_PROVIDER_ID;
  const scope = input.codexSnap
    ? buildCodexSessionProviderScope({ snapshot: input.codexSnap, sessionProviderId: input.sessionProviderId })
    : undefined;
  const currentChoice = scope?.providers.find((choice) => choice.id === scope.current);
  return currentChoice?.unavailableReason === 'provider-not-found' && scope?.effectiveMultiProvider !== true
    ? activeProvider
    : scope?.current ?? resolveCodexEffectiveProviderId(input.sessionProviderId, input.codexSnap?.activeProvider);
}

export function resolveCodexActiveProviderCatalog(input: {
  profile?: Pick<CodexConfigProvider, 'profileModel' | 'profileModels' | 'profileCatalogRef' | 'profileEffort'>;
  entry?: CodexProviderCatalog;
  globalCatalog: readonly CodexCatalogModel[];
  globalDefaultModel?: string;
  globalDefaultEffort?: string;
}): {
  catalog: CodexCatalogModel[];
  defaultModel?: string;
  defaultEffort?: string;
  catalogReady: boolean;
} {
  const profile = input.profile;
  const trustedEntry = input.entry && !input.entry.error && input.entry.catalogReady !== false && input.entry.models.length > 0
    ? input.entry
    : undefined;
  const profileModels = (profile?.profileModels ?? []).map((slug) => ({ slug }));
  const base = profile?.profileCatalogRef ? [] : input.globalCatalog;
  const models = mergeCodexCatalogModels(profileModels, mergeCodexCatalogModels(trustedEntry?.models ?? [], base));
  const defaultModel = profile?.profileModel ?? trustedEntry?.defaultModel ?? input.globalDefaultModel;
  return {
    catalog: mergeCodexCatalogModels(defaultModel ? [{ slug: defaultModel }] : [], models),
    defaultModel,
    defaultEffort: profile?.profileEffort ?? trustedEntry?.defaultEffort ?? input.globalDefaultEffort,
    catalogReady: !profile?.profileCatalogRef || trustedEntry !== undefined,
  };
}

/** 按会话绑定的 Codex Provider 挑选有效目录与默认思考档/模型（无显式绑定或场景 A 才回退全局默认目录）。 */
export function resolveCodexCatalogForSession(input: {
  engine: EngineId | string | undefined;
  sessionProviderId?: string;
  codexSnap: Pick<
    CodexConfigSnapshot,
    'activeProvider' | 'providers' | 'authMode' | 'requiresOpenaiAuth' | 'model' | 'providerConfigIssue'
  > | null | undefined;
  codexProviderCatalogs?: Readonly<Record<string, CodexProviderCatalog>> | null;
  globalCatalog: CodexCatalogModel[];
  globalDefaultEffort?: string;
  globalDefaultModel?: string;
}): {
  catalog: CodexCatalogModel[];
  defaultEffort?: string;
  defaultModel?: string;
  /** 非默认 Provider 的专属目录是否已加载（未就绪前禁止误钳制思考档或用全局目录循环切换）。 */
  catalogReady: boolean;
} {
  if (!engineSupportsSessionProviderSwitch(input.engine)) {
    return {
      catalog: input.globalCatalog,
      defaultEffort: input.globalDefaultEffort,
      defaultModel: input.globalDefaultModel,
      catalogReady: true,
    };
  }
  const activeConfigProvider = input.codexSnap?.activeProvider?.trim() || DEFAULT_CODEX_PROVIDER_ID;
  const effectiveProviderId = resolveCodexEffectiveProviderForSession({
    sessionProviderId: input.sessionProviderId,
    codexSnap: input.codexSnap,
  });
  const entry = input.codexProviderCatalogs?.[effectiveProviderId];
  if (effectiveProviderId !== activeConfigProvider) {
    if (entry) {
      return {
        catalog: mergeCodexCatalogModels(entry.defaultModel ? [{ slug: entry.defaultModel }] : [], entry.models),
        defaultEffort: input.codexSnap?.providers?.find((provider) => provider.id === effectiveProviderId)?.profileEffort ?? entry.defaultEffort,
        defaultModel: entry.defaultModel,
        catalogReady: entry.error === undefined && entry.models.length > 0,
      };
    }
    return {
      catalog: [],
      defaultEffort: undefined,
      defaultModel: undefined,
      catalogReady: false,
    };
  }
  const activeProfile = input.codexSnap?.providers?.find((provider) => provider.id === activeConfigProvider);
  return resolveCodexActiveProviderCatalog({
    profile: activeProfile,
    entry,
    globalCatalog: input.globalCatalog,
    globalDefaultModel: activeProfile?.profileCatalogRef ? input.codexSnap?.model : input.globalDefaultModel,
    globalDefaultEffort: input.globalDefaultEffort,
  });
}
