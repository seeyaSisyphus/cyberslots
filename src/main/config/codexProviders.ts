/**
 * codexProviders — Codex `[model_providers.*]` + `[profiles.*]` 解析、配置体检、
 * 单 Provider 目录发现与启动路由解析的单一真源。
 *
 * 设计红线：
 *  - 永不改写用户 `~/.codex/config.toml` 或 `auth.json`；
 *  - 任何明文 token / header 仅在本模块内存内用于可选 `/models` 发现，绝不入快照、绝不落日志；
 *  - 第三方 `/models`（OpenAI `{ data: [{ id }] }`）仅作 UI 选单发现，绝不伪造成 Codex `model_catalog_json` 喂给 CLI。
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { parse as tomlParse } from 'smol-toml';
import { isCodexAuthed } from '@shared/domain/engine';

import {
  CODEX_BUILTIN_NON_OPENAI_PROVIDERS,
  CODEX_RESERVED_PROVIDER_TABLE_IDS,
  DEFAULT_CODEX_PROVIDER_ID,
  buildCodexSessionProviderScope,
  codexProviderDisplayLabel,
  mergeCodexCatalogModels,
  resolveCodexEffectiveProviderId,
  shouldDisableCodexWebSearch,
  type CodexProviderAuthKind,
  type CodexProviderCatalog,
  type SessionProviderScope,
} from '@shared/codexProvider';
import { normalizeCodexMultiAgentVersion } from '@shared/codexMultiAgent';
import { isPlainRecord } from '@shared/jsonNarrow';
import type { CodexCatalogModel, CodexConfigProvider, CodexConfigSnapshot } from '@shared/types';
import { codexHomeDir } from '../engine/codex/codexHome';
import {
  normalizeCodexAuthMode,
  probeCodexRuntimeAsync,
  type CodexAuthMode,
  type CodexRuntimeProbeOptions,
  type CodexRuntimeProbeResult,
} from '../engine/codex/codexCatalogProbe';
import { log } from '../log/logger';

type Json = Record<string, unknown>;

const PROVIDER_CATALOG_CACHE_TTL_MS = 5 * 60_000;
const PROVIDER_CATALOG_FAIL_TTL_MS = 30_000;
const ENDPOINT_FETCH_TIMEOUT_MS = 3_500;
const ENDPOINT_MAX_BODY_BYTES = 2 * 1024 * 1024;

interface ParsedCodexProviderInternal {
  readonly entry: CodexConfigProvider;
  /** 仅限主进程内存内用于 `/models` 发现；永不外传/落日志。 */
  readonly rawBaseUrl: string;
  readonly bearerToken?: string;
  readonly httpHeaders?: Record<string, string>;
  readonly envHttpHeaders?: Record<string, string>;
}

/** 剥离 base_url 中的 userinfo / query / fragment，避免内嵌凭据流入公开快照或 UI（非 http(s) 或无法可靠解析时置空）。 */
export function sanitizePublicBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return '';
  }
}

function urlHasAuthMaterial(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return Boolean(parsed.username || parsed.password || parsed.search);
  } catch {
    return true;
  }
}

export interface ParsedCodexProvidersDoc {
  readonly activeProvider: string;
  readonly topModel?: string;
  readonly topEffort?: string;
  readonly topCatalogRef?: string;
  readonly explicitWebSearch: boolean;
  readonly providers: CodexConfigProvider[];
  readonly internal: Map<string, ParsedCodexProviderInternal>;
  readonly providerConfigIssue?: string;
}

export interface CodexProviderLaunchPlan {
  readonly effectiveProviderId: string;
  readonly explicitPin: boolean;
  readonly providerMissing?: boolean;
  readonly baseUrl?: string;
  readonly catalogRef?: string;
  readonly catalogModels: CodexCatalogModel[];
  readonly hasCatalogModels: boolean;
  readonly defaultModel?: string;
  readonly profileEffort?: string;
  readonly explicitWebSearch: boolean;
  readonly disableWebSearch: boolean;
}

/** 脱敏 `smol-toml` 解析错误：丢弃源码代码块片段（避免把含密钥的邻行透传至 UI/RPC/日志），仅保留行列号与摘要。 */
export function sanitizeTomlError(err: unknown): string {
  if (err && typeof err === 'object') {
    const rec = err as { line?: unknown; column?: unknown; message?: unknown };
    const line = typeof rec.line === 'number' && Number.isFinite(rec.line) ? rec.line : undefined;
    const col = typeof rec.column === 'number' && Number.isFinite(rec.column) ? rec.column : undefined;
    if (line !== undefined) {
      return col !== undefined
        ? `Invalid TOML syntax at line ${line}, column ${col}`
        : `Invalid TOML syntax at line ${line}`;
    }
    if (typeof rec.message === 'string' && rec.message.trim()) {
      return 'Invalid TOML syntax';
    }
  }
  return 'Invalid TOML syntax';
}

function optStr(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t ? t : undefined;
}

function optNum(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function envValue(name: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  if (!name) return undefined;
  const v = env[name];
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function expandCodexPath(home: string, ref: string): string {
  if (ref.startsWith('~/') || ref.startsWith('~\\')) {
    return join(homedir(), ref.slice(2));
  }
  return isAbsolute(ref) ? ref : join(home, ref);
}

/** 解析 Codex `model_catalog_json` 文件；支持相对 `CODEX_HOME` 与 `~/` 路径，失败返回 undefined。 */
export function parseCodexCatalogFile(home: string, ref: string): CodexCatalogModel[] | undefined {
  try {
    const targetPath = expandCodexPath(home, ref);
    if (!existsSync(targetPath)) return undefined;
    const doc = JSON.parse(readFileSync(targetPath, 'utf8').replace(/^\uFEFF/, '')) as Json;
    const models = Array.isArray(doc.models) ? (doc.models as Json[]) : [];
    const out: CodexCatalogModel[] = [];
    for (const m of models) {
      if (!isPlainRecord(m)) continue;
      const slug = optStr(m.slug);
      const vis = optStr(m.visibility)?.toLowerCase();
      if (!slug || vis === 'hidden' || vis === 'hide') continue;
      const levels = Array.isArray(m.supported_reasoning_levels)
        ? (m.supported_reasoning_levels as Json[])
            .map((l) => (isPlainRecord(l) ? optStr(l.effort) : undefined))
            .filter((e): e is string => Boolean(e))
        : [];
      const multiAgentVersion = normalizeCodexMultiAgentVersion(m.multi_agent_version);
      out.push({
        slug,
        ...(optStr(m.display_name) ? { displayName: optStr(m.display_name) } : {}),
        ...(optNum(m.context_window) !== undefined ? { contextWindow: optNum(m.context_window) } : {}),
        ...(Array.isArray(m.input_modalities)
          ? { inputModalities: (m.input_modalities as unknown[]).map(String) }
          : {}),
        ...(levels.length ? { efforts: levels } : {}),
        ...(optStr(m.default_reasoning_level) ? { defaultEffort: optStr(m.default_reasoning_level) } : {}),
        ...(multiAgentVersion ? { multiAgentVersion } : {}),
      });
    }
    return out.length ? out : undefined;
  } catch {
    return undefined;
  }
}

function readStringMap(raw: unknown): Record<string, string> | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const val = optStr(v);
    if (k.trim() && val) out[k.trim()] = val;
  }
  return Object.keys(out).length ? out : undefined;
}

function detectProviderInvalidReason(id: string, p: Json): string | undefined {
  if (CODEX_RESERVED_PROVIDER_TABLE_IDS.has(id)) {
    return `reserved provider id "${id}" cannot be overridden in [model_providers.*]`;
  }
  const wireApi = optStr(p.wire_api)?.toLowerCase();
  if (wireApi === 'chat') {
    return `provider "${id}" uses removed wire_api="chat" (must use "responses")`;
  }
  if (!optStr(p.name)) {
    return `provider "${id}" is missing required "name" field`;
  }
  return undefined;
}

function classifyProviderAuth(
  id: string,
  p: Json,
  authMode: CodexAuthMode,
  env: NodeJS.ProcessEnv,
): {
  authKind: CodexProviderAuthKind;
  ready: boolean;
  envKey?: string;
  bearerToken?: string;
  httpHeaders?: Record<string, string>;
  envHttpHeaders?: Record<string, string>;
  requiresOpenaiAuth?: boolean;
} {
  const bearerToken = optStr(p.experimental_bearer_token);
  const envKey = optStr(p.env_key);
  const httpHeaders = readStringMap(p.http_headers);
  const envHttpHeaders = readStringMap(p.env_http_headers);
  const hasAuthBlock = isPlainRecord(p.auth) || isPlainRecord(p.aws) || isPlainRecord(p.gateway_oauth);
  const requiresOpenaiAuth = typeof p.requires_openai_auth === 'boolean' ? p.requires_openai_auth : undefined;

  if (bearerToken) {
    return {
      authKind: 'bearer',
      ready: true,
      envKey,
      bearerToken,
      httpHeaders,
      envHttpHeaders,
      requiresOpenaiAuth,
    };
  }
  if (envKey) {
    return {
      authKind: 'env-key',
      ready: Boolean(envValue(envKey, env)),
      envKey,
      httpHeaders,
      envHttpHeaders,
      requiresOpenaiAuth,
    };
  }
  if (httpHeaders || envHttpHeaders || hasAuthBlock) {
    const resolvedEnvHeaders = envHttpHeaders
      ? Object.values(envHttpHeaders).some((envName) => Boolean(envValue(envName, env)))
      : false;
    const ready = Boolean(httpHeaders || hasAuthBlock || resolvedEnvHeaders);
    return {
      authKind: 'headers',
      ready,
      httpHeaders,
      envHttpHeaders,
      requiresOpenaiAuth,
    };
  }
  if (requiresOpenaiAuth === true) {
    return {
      authKind: 'openai-auth',
      ready: isCodexAuthed(authMode),
      requiresOpenaiAuth,
    };
  }
  if (CODEX_BUILTIN_NON_OPENAI_PROVIDERS.has(id)) {
    return {
      authKind: 'builtin-local',
      ready: true,
      requiresOpenaiAuth,
    };
  }
  return {
    authKind: 'none',
    ready: true,
    requiresOpenaiAuth,
  };
}

/** 从已解析的 `config.toml` 对象提取全部 `[model_providers.*]` 与 `[profiles.*]` 关联信息。 */
export function parseCodexProvidersFromDoc(
  doc: Json,
  opts: {
    home: string;
    authMode: CodexAuthMode;
    env?: NodeJS.ProcessEnv;
  },
): ParsedCodexProvidersDoc {
  const env = opts.env ?? process.env;
  const activeProvider = optStr(doc.model_provider) ?? DEFAULT_CODEX_PROVIDER_ID;
  const topModel = optStr(doc.model);
  const topEffort = optStr(doc.model_reasoning_effort);
  const topCatalogRef = optStr(doc.model_catalog_json);
  const explicitWebSearch = doc.web_search !== undefined;

  // 关联扫描 `[profiles.*]`，聚合各 provider 的模型与独立目录指针（magpie 经验）。
  const profileAgg = new Map<
    string,
    { models: string[]; defaultModel?: string; defaultEffort?: string; catalogRef?: string }
  >();
  if (isPlainRecord(doc.profiles)) {
    for (const prof of Object.values(doc.profiles)) {
      if (!isPlainRecord(prof)) continue;
      const pid = optStr(prof.model_provider) ?? activeProvider;
      let bucket = profileAgg.get(pid);
      if (!bucket) {
        bucket = { models: [] };
        profileAgg.set(pid, bucket);
      }
      const m = optStr(prof.model);
      if (m) {
        if (!bucket.defaultModel) bucket.defaultModel = m;
        if (!bucket.models.includes(m)) bucket.models.push(m);
      }
      const eff = optStr(prof.model_reasoning_effort);
      if (eff && !bucket.defaultEffort) bucket.defaultEffort = eff;
      const cat = optStr(prof.model_catalog_json);
      if (cat && !bucket.catalogRef) bucket.catalogRef = cat;
    }
  }

  const providers: CodexConfigProvider[] = [];
  const internal = new Map<string, ParsedCodexProviderInternal>();
  const issues: string[] = [];

  if (topCatalogRef) {
    const resolvedTopCatalog = expandCodexPath(opts.home, topCatalogRef);
    if (!existsSync(resolvedTopCatalog)) {
      issues.push(`model_catalog_json not found: ${topCatalogRef}`);
    }
  }

  if (isPlainRecord(doc.model_providers)) {
    for (const [id, raw] of Object.entries(doc.model_providers)) {
      if (!isPlainRecord(raw)) continue;
      const invalidReason = detectProviderInvalidReason(id, raw);
      if (invalidReason) issues.push(invalidReason);
      const auth = classifyProviderAuth(id, raw, opts.authMode, env);
      const prof = profileAgg.get(id);
      if (prof?.catalogRef) {
        const resolvedProfCatalog = expandCodexPath(opts.home, prof.catalogRef);
        if (!existsSync(resolvedProfCatalog)) {
          issues.push(`provider "${id}" model_catalog_json not found: ${prof.catalogRef}`);
        }
      }
      const rawBaseUrl = optStr(raw.base_url) ?? '';
      const entry: CodexConfigProvider = {
        id,
        name: optStr(raw.name),
        baseUrl: sanitizePublicBaseUrl(rawBaseUrl),
        wireApi: optStr(raw.wire_api) ?? 'responses',
        envKey: auth.envKey,
        hasKey: invalidReason ? false : auth.ready,
        authKind: auth.authKind,
        ready: invalidReason ? false : auth.ready,
        ...(invalidReason ? { invalidReason } : {}),
        ...(prof?.defaultModel ? { profileModel: prof.defaultModel } : {}),
        ...(prof?.defaultEffort ? { profileEffort: prof.defaultEffort } : {}),
        ...(prof?.catalogRef ? { profileCatalogRef: prof.catalogRef } : {}),
        ...(prof?.models.length ? { profileModels: prof.models } : {}),
        ...(auth.requiresOpenaiAuth !== undefined ? { requiresOpenaiAuth: auth.requiresOpenaiAuth } : {}),
      };
      providers.push(entry);
      internal.set(id, {
        entry,
        rawBaseUrl,
        bearerToken: auth.bearerToken,
        httpHeaders: auth.httpHeaders,
        envHttpHeaders: auth.envHttpHeaders,
      });
    }
  }

  for (const [id, prof] of profileAgg) {
    if (internal.has(id) || (id !== DEFAULT_CODEX_PROVIDER_ID && !CODEX_BUILTIN_NON_OPENAI_PROVIDERS.has(id))) continue;
    if (prof.catalogRef && !existsSync(expandCodexPath(opts.home, prof.catalogRef))) {
      issues.push(`provider "${id}" model_catalog_json not found: ${prof.catalogRef}`);
    }
    const ready = id === DEFAULT_CODEX_PROVIDER_ID ? isCodexAuthed(opts.authMode) : true;
    const entry: CodexConfigProvider = {
      id,
      isBuiltin: true,
      baseUrl: '',
      wireApi: 'responses',
      hasKey: ready,
      ready,
      authKind: id === DEFAULT_CODEX_PROVIDER_ID ? 'openai-auth' : 'builtin-local',
      ...(prof.defaultModel ? { profileModel: prof.defaultModel } : {}),
      ...(prof.defaultEffort ? { profileEffort: prof.defaultEffort } : {}),
      ...(prof.catalogRef ? { profileCatalogRef: prof.catalogRef } : {}),
      ...(prof.models.length ? { profileModels: prof.models } : {}),
    };
    providers.push(entry);
    internal.set(id, { entry, rawBaseUrl: '' });
  }

  return {
    activeProvider,
    topModel,
    topEffort,
    topCatalogRef,
    explicitWebSearch,
    providers,
    internal,
    ...(issues.length ? { providerConfigIssue: issues[0] } : {}),
  };
}

/** 独立读取 `<codexHome>/auth.json` + `CODEX_ACCESS_TOKEN` 判定 OpenAI 鉴权态。 */
export function readCodexAuthMode(home: string, env: NodeJS.ProcessEnv = process.env): CodexAuthMode {
  const hasAuthPayload = (v: unknown): boolean =>
    typeof v === 'string' ? v.trim().length > 0 : Boolean(v && typeof v === 'object');
  try {
    const authPath = join(home, 'auth.json');
    if (existsSync(authPath)) {
      const auth = JSON.parse(readFileSync(authPath, 'utf8')) as Json;
      const declared = normalizeCodexAuthMode(auth.auth_mode);
      if (declared !== 'none') return declared;
      if (hasAuthPayload(auth.tokens) || hasAuthPayload(auth.token)) return 'chatgpt';
      if (
        hasAuthPayload(auth.OPENAI_API_KEY) ||
        hasAuthPayload(auth.personal_access_token) ||
        hasAuthPayload(auth.agent_identity) ||
        hasAuthPayload(auth.bedrock_api_key) ||
        hasAuthPayload(auth.bedrock_access_keys)
      ) {
        return 'apikey';
      }
    }
  } catch {
    /* unreadable auth.json */
  }
  if (env.CODEX_ACCESS_TOKEN?.trim()) return 'apikey';
  return 'none';
}

/** 直接读取 `<codexHome>/config.toml` 解析 Provider 汇总（无需 CLI 版本探测，供切换与启动复用）。 */
export function readCodexProvidersSummary(
  home = codexHomeDir(),
  env: NodeJS.ProcessEnv = process.env,
): {
  home: string;
  authMode: CodexAuthMode;
  parsed: ParsedCodexProvidersDoc;
  parseError?: string;
} {
  const authMode = readCodexAuthMode(home, env);
  const configPath = join(home, 'config.toml');
  if (!existsSync(configPath)) {
    return {
      home,
      authMode,
      parsed: parseCodexProvidersFromDoc({}, { home, authMode, env }),
    };
  }
  try {
    const doc = tomlParse(readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '')) as Json;
    return {
      home,
      authMode,
      parsed: parseCodexProvidersFromDoc(doc, { home, authMode, env }),
    };
  } catch (err) {
    return {
      home,
      authMode,
      parsed: parseCodexProvidersFromDoc({}, { home, authMode, env }),
      parseError: sanitizeTomlError(err),
    };
  }
}

/** 从快照与会话绑定直接推导 `SessionProviderScope`（主进程远程投影共用）。 */
export function buildCodexProviderScopeFromSnapshot(
  snap: CodexConfigSnapshot | undefined,
  sessionProviderId: string | undefined,
): SessionProviderScope | undefined {
  return buildCodexSessionProviderScope({ snapshot: snap, sessionProviderId });
}

/** 解析单个 Codex 会话在启动 `CodexAdapter` 时应采用的 Provider 路由与目录计划。 */
export function resolveCodexProviderLaunchPlan(input: {
  home?: string;
  sessionProviderId?: string;
  codexCfg: CodexConfigSnapshot;
  modelId?: string;
  env?: NodeJS.ProcessEnv;
}): CodexProviderLaunchPlan {
  const home = input.home ?? input.codexCfg.home;
  const activeConfigProvider = input.codexCfg.activeProvider?.trim() || DEFAULT_CODEX_PROVIDER_ID;
  const explicitPin = Boolean(input.sessionProviderId?.trim());
  const effectiveProviderId = resolveCodexEffectiveProviderId(input.sessionProviderId, input.codexCfg.activeProvider);
  const providerEntry = (input.codexCfg.providers ?? []).find((p) => p.id === effectiveProviderId);
  const providerMissing =
    explicitPin &&
    !providerEntry &&
    effectiveProviderId !== DEFAULT_CODEX_PROVIDER_ID &&
    !CODEX_BUILTIN_NON_OPENAI_PROVIDERS.has(effectiveProviderId);
  const isDefaultProvider = effectiveProviderId === activeConfigProvider;

  // 绝不把 config.toml 顶层 active provider 的 model_catalog_json 或默认 model 错带给另一个 provider！
  const catalogRef = providerEntry?.profileCatalogRef ?? (isDefaultProvider ? input.codexCfg.catalogRef : undefined);
  let catalogModels: CodexCatalogModel[] = [];
  if (providerEntry?.profileCatalogRef) {
    catalogModels = parseCodexCatalogFile(home, providerEntry.profileCatalogRef) ?? [];
  } else if (isDefaultProvider) {
    catalogModels = input.codexCfg.catalogModels ?? [];
  }
  if (providerEntry?.profileModels?.length) {
    catalogModels = mergeCodexCatalogModels(providerEntry.profileModels.map((slug) => ({ slug })), catalogModels);
  }

  const catalogDefault = catalogModels.find((m) => m.isDefault)?.slug;
  const defaultModel =
    providerEntry?.profileModel ??
    (isDefaultProvider ? input.codexCfg.model : undefined) ??
    catalogDefault ??
    catalogModels[0]?.slug;

  const hasCatalogModels = catalogModels.length > 0;
  catalogModels = mergeCodexCatalogModels(defaultModel ? [{ slug: defaultModel }] : [], catalogModels);
  const targetModel = input.modelId?.trim() || defaultModel;
  const explicitWebSearch = input.codexCfg.explicitWebSearch === true;
  const disableWebSearch =
    !explicitWebSearch &&
    effectiveProviderId !== DEFAULT_CODEX_PROVIDER_ID &&
    shouldDisableCodexWebSearch(providerEntry?.baseUrl, targetModel);

  return {
    effectiveProviderId,
    explicitPin,
    ...(providerMissing ? { providerMissing: true } : {}),
    baseUrl: providerEntry?.baseUrl || undefined,
    catalogRef,
    catalogModels,
    hasCatalogModels,
    defaultModel,
    ...(providerEntry?.profileEffort ? { profileEffort: providerEntry.profileEffort } : {}),
    explicitWebSearch,
    disableWebSearch,
  };
}

// ─────────────────────── 按 Provider 目录发现（UI 浏览态）───────────────────────

interface CachedProviderCatalog {
  readonly stamp: string;
  readonly at: number;
  readonly catalog: CodexProviderCatalog;
}

const providerCatalogCache = new Map<string, CachedProviderCatalog>();
const providerCatalogInflight = new Map<string, { stamp: string; gen: number; promise: Promise<CodexProviderCatalog> }>();
const providerCatalogGen = new Map<string, number>();

function nextProviderCatalogGen(cacheKey: string): number {
  const next = (providerCatalogGen.get(cacheKey) ?? 0) + 1;
  providerCatalogGen.set(cacheKey, next);
  return next;
}

function configStamp(home: string): string {
  const tag = (p: string): string => {
    try {
      const st = statSync(p);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return '0';
    }
  };
  return `${home}|${tag(join(home, 'config.toml'))}|${tag(join(home, 'auth.json'))}`;
}

/** 纯内存只读查询所有驻留缓存的 Provider 目录模型（零 stat/readFile/spawn，供热路径展示别名查表）。 */
export function peekCodexProviderCatalogModels(): CodexCatalogModel[] {
  const models: CodexCatalogModel[] = [];
  for (const hit of providerCatalogCache.values()) {
    if (hit.catalog.error || hit.catalog.models.length === 0) continue;
    for (const model of hit.catalog.models) models.push(model);
  }
  return models;
}

/** 当前 home 配置版本下、仍在有效期内的已发现 Provider 目录（只读，不触发探测）。 */
export function cachedCodexProviderCatalogs(home = codexHomeDir()): CodexProviderCatalog[] {
  const stamp = configStamp(home);
  const now = Date.now();
  const out: CodexProviderCatalog[] = [];
  for (const hit of providerCatalogCache.values()) {
    if (hit.stamp !== stamp) continue;
    const ttl = hit.catalog.error || hit.catalog.models.length === 0 ? PROVIDER_CATALOG_FAIL_TTL_MS : PROVIDER_CATALOG_CACHE_TTL_MS;
    if (now - hit.at < ttl) out.push(hit.catalog);
  }
  return out;
}

export function codexProviderCatalogsWithActiveProfile(
  snap: CodexConfigSnapshot,
  catalogs = cachedCodexProviderCatalogs(),
): CodexProviderCatalog[] {
  const plan = resolveCodexProviderLaunchPlan({ codexCfg: snap });
  const providerId = plan.effectiveProviderId;
  const profile = (snap.providers ?? []).find((provider) => provider.id === providerId);
  const cachedActive = catalogs.find((catalog) => catalog.providerId === providerId);
  if (
    (!profile?.profileCatalogRef && !profile?.profileModel && !profile?.profileModels?.length)
    || (cachedActive && !cachedActive.error && cachedActive.catalogReady !== false && cachedActive.models.length > 0)
  ) return catalogs;
  const active: CodexProviderCatalog = {
    providerId,
    providerLabel: codexProviderDisplayLabel(providerId, snap.providers),
    models: mergeCodexCatalogModels(plan.defaultModel ? [{ slug: plan.defaultModel }] : [], plan.catalogModels),
    defaultModel: plan.defaultModel,
    defaultEffort: profile?.profileEffort ?? snap.reasoningEffort,
    source: 'catalog-json',
    ready: plan.hasCatalogModels,
    catalogReady: plan.hasCatalogModels,
    ...(cachedActive?.error && !plan.hasCatalogModels ? { error: cachedActive.error } : {}),
  };
  return [...catalogs.filter((catalog) => catalog.providerId !== providerId), active];
}

export function invalidateCodexProviderCatalogCache(home?: string): void {
  if (!home) {
    for (const k of [...providerCatalogGen.keys()]) nextProviderCatalogGen(k);
    for (const k of [...providerCatalogCache.keys()]) nextProviderCatalogGen(k);
    for (const k of [...providerCatalogInflight.keys()]) nextProviderCatalogGen(k);
    providerCatalogCache.clear();
    providerCatalogInflight.clear();
    return;
  }
  for (const key of [...providerCatalogCache.keys()]) {
    if (key.startsWith(`${home}|`)) {
      nextProviderCatalogGen(key);
      providerCatalogCache.delete(key);
    }
  }
  for (const key of [...providerCatalogInflight.keys()]) {
    if (key.startsWith(`${home}|`)) {
      nextProviderCatalogGen(key);
      providerCatalogInflight.delete(key);
    }
  }
}

function buildAuthHeadersForEndpoint(
  meta: ParsedCodexProviderInternal,
  env: NodeJS.ProcessEnv,
): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (meta.httpHeaders) Object.assign(headers, meta.httpHeaders);
  if (meta.envHttpHeaders) {
    for (const [headerName, envKey] of Object.entries(meta.envHttpHeaders)) {
      const v = envValue(envKey, env);
      if (v) headers[headerName] = v;
    }
  }
  const token = meta.bearerToken ?? envValue(meta.entry.envKey, env);
  if (token && !Object.keys(headers).some((k) => k.toLowerCase() === 'authorization')) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

/** 解析 OpenAI `/models`（`{ data: [{ id }] }`）或 Codex `{ models: [{ slug }] }` 响应体（仅用于 UI 列表）。 */
export function parseRemoteModelsResponse(raw: unknown): CodexCatalogModel[] {
  if (!isPlainRecord(raw)) return [];
  const out: CodexCatalogModel[] = [];
  const seen = new Set<string>();
  const add = (slug: string | undefined, displayName?: string, contextWindow?: number): void => {
    const clean = slug?.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    out.push({
      slug: clean,
      ...(displayName && displayName !== clean ? { displayName } : {}),
      ...(contextWindow !== undefined && contextWindow > 0 ? { contextWindow } : {}),
    });
  };
  if (Array.isArray(raw.models)) {
    for (const item of raw.models) {
      if (!isPlainRecord(item)) continue;
      const vis = optStr(item.visibility)?.toLowerCase();
      if (vis === 'hidden' || vis === 'hide') continue;
      add(optStr(item.slug) ?? optStr(item.id), optStr(item.display_name) ?? optStr(item.name), optNum(item.context_window));
    }
  }
  if (Array.isArray(raw.data)) {
    for (const item of raw.data) {
      if (!isPlainRecord(item)) continue;
      add(
        optStr(item.id) ?? optStr(item.slug),
        optStr(item.display_name) ?? optStr(item.name),
        optNum(item.context_window) ?? optNum(item.context_length),
      );
    }
  }
  return out;
}

async function fetchEndpointModels(
  baseUrl: string,
  headers: Record<string, string>,
  fetchImpl: typeof fetch,
  hasAuthMaterial: boolean,
): Promise<{ models: CodexCatalogModel[]; error?: string }> {
  const cleanBase = baseUrl.trim().replace(/\/+$/, '');
  if (!cleanBase || !/^https?:\/\//i.test(cleanBase)) {
    return { models: [] };
  }
  const candidates = /\/v\d+(?:alpha|beta)?$/i.test(cleanBase)
    ? [`${cleanBase}/models`]
    : [`${cleanBase}/models`, `${cleanBase}/v1/models`];

  let lastError: string | undefined;
  const hasSensitiveOrCustomHeader =
    hasAuthMaterial ||
    urlHasAuthMaterial(cleanBase) ||
    Object.keys(headers).some((k) => k.toLowerCase() !== 'accept');
  for (const url of candidates) {
    if (hasSensitiveOrCustomHeader && /^http:\/\//i.test(url)) {
      log.warn('engine.codex', 'refusing to send credentials or custom headers over plaintext http /models discovery');
      lastError = 'plaintext http rejected for authenticated /models discovery';
      break;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ENDPOINT_FETCH_TIMEOUT_MS);
    try {
      const res = await fetchImpl(url, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: ctrl.signal,
      });
      if (res.status >= 300 && res.status < 400) {
        lastError = `HTTP ${res.status} redirect rejected`;
        break;
      }
      if (!res.ok) {
        lastError = `HTTP ${res.status}`;
        if (res.status === 404 && candidates.length > 1) continue;
        break;
      }
      const contentLen = Number(res.headers?.get?.('content-length') ?? '');
      if (Number.isFinite(contentLen) && contentLen > ENDPOINT_MAX_BODY_BYTES) {
        lastError = 'models response too large';
        break;
      }
      let text = '';
      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        let overflow = false;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          total += value.byteLength;
          if (total > ENDPOINT_MAX_BODY_BYTES) {
            overflow = true;
            await reader.cancel().catch(() => undefined);
            break;
          }
          chunks.push(value);
        }
        if (overflow) {
          lastError = 'models response too large';
          break;
        }
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          merged.set(chunk, offset);
          offset += chunk.byteLength;
        }
        text = new TextDecoder('utf-8').decode(merged);
      } else {
        text = await res.text();
        if (Buffer.byteLength(text, 'utf8') > ENDPOINT_MAX_BODY_BYTES) {
          lastError = 'models response too large';
          break;
        }
      }
      const parsed = parseRemoteModelsResponse(JSON.parse(text));
      if (parsed.length > 0) return { models: parsed };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    } finally {
      clearTimeout(timer);
    }
  }
  return { models: [], ...(lastError ? { error: lastError } : {}) };
}

export interface DiscoverCodexProviderCatalogOptions {
  home?: string;
  force?: boolean;
  version?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  probeRuntime?: (opts: CodexRuntimeProbeOptions) => Promise<CodexRuntimeProbeResult>;
}

/**
 * 纯只读发现指定 Codex Provider 的可用模型目录（不修改会话、不修改全局配置）。
 *
 * 优先级：
 *  1. 该 Provider 专属 `[profiles.*].model_catalog_json`；
 *  2. 若目标恰好是 `config.toml` 当前默认 Provider 且顶层有 `model_catalog_json` → 解析之；
 *  3. 内置 Provider（如 `openai` / `ollama`）→ 启动隔离短命 `codex app-server -c model_provider=<id>` 探针；
 *  4. 自定义第三方 Provider（无独立 catalog json）→ 合并 `[profiles.*]` 声明模型 + 受控 `GET <base_url>/models`（UI 展示专用）。
 */
export function discoverCodexProviderCatalog(
  rawProviderId: string,
  opts: DiscoverCodexProviderCatalogOptions = {},
): Promise<CodexProviderCatalog> {
  const home = opts.home ?? codexHomeDir();
  const providerId = rawProviderId.trim() || DEFAULT_CODEX_PROVIDER_ID;
  const stamp = configStamp(home);
  const cacheKey = `${home}|${providerId}`;
  const useCache = !opts.fetchImpl && !opts.probeRuntime;

  if (useCache) {
    if (!opts.force) {
      const hit = providerCatalogCache.get(cacheKey);
      if (hit && hit.stamp === stamp) {
        const ttl = hit.catalog.error || hit.catalog.models.length === 0 ? PROVIDER_CATALOG_FAIL_TTL_MS : PROVIDER_CATALOG_CACHE_TTL_MS;
        if (Date.now() - hit.at < ttl) return Promise.resolve(hit.catalog);
      }
      const inflight = providerCatalogInflight.get(cacheKey);
      if (inflight && inflight.stamp === stamp) return inflight.promise;
    }
  }
  const gen = useCache ? nextProviderCatalogGen(cacheKey) : 0;

  const run = (async (): Promise<CodexProviderCatalog> => {
    const env = opts.env ?? process.env;
    const { authMode, parsed, parseError } = readCodexProvidersSummary(home, env);
    const providerLabel = codexProviderDisplayLabel(providerId, parsed.providers);
    if (parseError) {
      return {
        providerId,
        providerLabel,
        models: [],
        source: 'fallback',
        ready: false,
        error: parseError,
      };
    }

    const internal = parsed.internal.get(providerId);
    const entry = internal?.entry;
    const isDefaultProvider = providerId === parsed.activeProvider;
    const isBuiltin = providerId === DEFAULT_CODEX_PROVIDER_ID || CODEX_BUILTIN_NON_OPENAI_PROVIDERS.has(providerId);

    if (!entry && !isBuiltin) {
      return {
        providerId,
        providerLabel,
        models: [],
        source: 'fallback',
        ready: false,
        error: `Provider "${providerId}" not found in config.toml`,
      };
    }

    if (entry?.invalidReason) {
      return {
        providerId,
        providerLabel,
        models: [],
        source: 'fallback',
        ready: false,
        error: entry.invalidReason,
      };
    }

    const ready = entry
      ? (entry.ready ?? entry.hasKey)
      : providerId === DEFAULT_CODEX_PROVIDER_ID
        ? isCodexAuthed(authMode)
        : true;
    const profileModels: CodexCatalogModel[] = (entry?.profileModels ?? []).map((slug) => ({ slug }));
    const defaultModel = entry?.profileModel ?? (isDefaultProvider ? parsed.topModel : undefined);
    const defaultEffort = entry?.profileEffort ?? (isDefaultProvider ? parsed.topEffort : undefined);

    // 1) Provider 独立 profile catalog_json
    if (entry?.profileCatalogRef) {
      const catModels = parseCodexCatalogFile(home, entry.profileCatalogRef);
      if (catModels?.length) {
        return {
          providerId,
          providerLabel,
          models: mergeCodexCatalogModels(
            profileModels,
            mergeCodexCatalogModels(defaultModel ? [{ slug: defaultModel }] : [], catModels),
          ),
          defaultModel: defaultModel ?? catModels.find((m) => m.isDefault)?.slug ?? catModels[0]?.slug,
          defaultEffort,
          source: 'catalog-json',
          ready,
        };
      }
    }

    // 2) 当前活跃 Provider 复用顶层 model_catalog_json
    if (isDefaultProvider && !entry?.profileCatalogRef && parsed.topCatalogRef) {
      const catModels = parseCodexCatalogFile(home, parsed.topCatalogRef);
      if (catModels?.length) {
        return {
          providerId,
          providerLabel,
          models: mergeCodexCatalogModels(
            profileModels,
            mergeCodexCatalogModels(defaultModel ? [{ slug: defaultModel }] : [], catModels),
          ),
          defaultModel: defaultModel ?? catModels.find((m) => m.isDefault)?.slug ?? catModels[0]?.slug,
          defaultEffort,
          source: 'catalog-json',
          ready,
        };
      }
    }

    // 3) 内置 Provider（openai / ollama 等）：隔离短命 app-server 探针
    if (isBuiltin) {
      const probe = opts.probeRuntime ?? probeCodexRuntimeAsync;
      const runtime = await probe({
        home,
        version: opts.version,
        providerId,
        force: opts.force,
      });
      const probeReady =
        ready || isCodexAuthed(runtime.authMode) || runtime.requiresOpenaiAuth === false;
      if (!runtime.error && runtime.models.length > 0) {
        return {
          providerId,
          providerLabel,
          models: mergeCodexCatalogModels(
            profileModels,
            mergeCodexCatalogModels(defaultModel ? [{ slug: defaultModel }] : [], runtime.models),
          ),
          defaultModel: defaultModel ?? runtime.models.find((m) => m.isDefault)?.slug ?? runtime.models[0]?.slug,
          defaultEffort,
          source: 'probe',
          ready: probeReady,
        };
      }
      const fallbackModels = mergeCodexCatalogModels(profileModels, defaultModel ? [{ slug: defaultModel }] : []);
      const hasRealModels = profileModels.length > 0;
      return {
        providerId,
        providerLabel,
        models: fallbackModels,
        defaultModel,
        defaultEffort,
        source: 'fallback',
        ready: probeReady,
        catalogReady: hasRealModels,
        ...(!hasRealModels && runtime.error ? { error: runtime.error } : {}),
      };
    }

    // 4) 第三方自定义 Provider（无独立 catalog_json）：合并 [profiles.*] 与 GET <base_url>/models
    const merged: CodexCatalogModel[] = [];
    const bySlug = new Map<string, CodexCatalogModel>();
    const pushModel = (m: CodexCatalogModel): void => {
      if (!m.slug) return;
      const existing = bySlug.get(m.slug);
      if (!existing) {
        bySlug.set(m.slug, m);
        merged.push(m);
        return;
      }
      Object.assign(existing, mergeCodexCatalogModels([existing], [m])[0]);
    };
    if (defaultModel) pushModel({ slug: defaultModel });
    for (const m of profileModels) pushModel(m);

    let endpointError: string | undefined;
    let fromEndpoint = false;
    if (internal && internal.rawBaseUrl && ready) {
      const headers = buildAuthHeadersForEndpoint(internal, env);
      const hasAuthMaterial = Boolean(
        internal.bearerToken ||
          envValue(internal.entry.envKey, env) ||
          (internal.httpHeaders && Object.keys(internal.httpHeaders).length > 0) ||
          (internal.envHttpHeaders && Object.keys(internal.envHttpHeaders).length > 0),
      );
      const fetched = await fetchEndpointModels(
        internal.rawBaseUrl,
        headers,
        opts.fetchImpl ?? fetch,
        hasAuthMaterial,
      );
      if (fetched.models.length > 0) {
        fromEndpoint = true;
        for (const m of fetched.models) pushModel(m);
      } else if (fetched.error) {
        endpointError = fetched.error;
        log.debug('engine.codex', 'codex provider endpoint model discovery returned empty', {
          providerId,
          reason: fetched.error,
        });
      }
    }

    const hasRealModels = profileModels.length > 0 || fromEndpoint;
    return {
      providerId,
      providerLabel,
      models: merged,
      defaultModel: defaultModel ?? merged[0]?.slug,
      defaultEffort,
      source: fromEndpoint ? 'endpoint' : profileModels.length > 0 ? 'profiles' : 'fallback',
      ready,
      catalogReady: hasRealModels,
      ...(!hasRealModels && endpointError ? { error: endpointError } : {}),
    };
  })();

  if (useCache) {
    const entry = { stamp, gen, promise: run };
    providerCatalogInflight.set(cacheKey, entry);
    void run
      .then((catalog) => {
        if (providerCatalogGen.get(cacheKey) === gen && configStamp(home) === stamp) {
          providerCatalogCache.set(cacheKey, { stamp, at: Date.now(), catalog });
        }
      })
      .finally(() => {
        if (providerCatalogInflight.get(cacheKey) === entry) {
          providerCatalogInflight.delete(cacheKey);
        }
      });
  }
  return run;
}
