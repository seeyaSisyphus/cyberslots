/**
 * Session read/control, trust, sidechat, approval, and XAgent RPC route definitions & orchestration helpers.
 */

import { randomUUID } from 'node:crypto';
import { antigravityAccountPoolSupported } from '@shared/antigravity';
import { codexProviderScopeForSession } from '../engine/modelContextWindow';
import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import {
  CLAUDE_EFFORTS,
  CODEX_FALLBACK_EFFORTS,
  engineHasModelProvider,
  mergeKimiProviderMap,
} from '@shared/engineModelCatalog';
import { ENGINE_MANIFESTS, type EngineModelCatalogSource } from '@shared/engines';
import { sanitizePublicEndpointUrl } from '@shared/modelCatalog';
import type { EngineInfo, SessionSummary } from '@shared/remote';
import { serializeSelections } from '@shared/selectionChips';
import { hasDispatchSessionLinkItems, sanitizeSessionLinkDraftItems } from '@shared/sessionLink';
import { type SessionMeta, type SubagentApplyStatus, coerceEngineId } from '@shared/types';
import { AppCodedError } from '../app/appResult';
import type { ApplicationServices } from '../composition/application';
import * as engineCatalogFacade from '../engine/engineCatalogFacade';
import { discoverCodexProviderCatalog, resolveCodexProviderLaunchPlan } from '../config/codexProviders';
import { resolveRemoteCatalogScope } from './remoteCatalogFallbacks';
import { fetchOmpCatalogCached } from '../engine/ompShared/resolveOmp';
import { getPiCatalog } from '../engine/pi/piCatalog';
import { piCatalogSnapshotFromProbe, warmPiCatalog } from '../engine/pi/piCatalogProbe';
import { log } from '../log/logger';
import { mainLang } from '../i18n';
import { UntrustedWorkspaceError } from '../trust/trustService';
import { hydrateAntigravityAccountCatalog } from './antigravityAccounts';
import { sessionAttachmentLimits } from './attachmentStore';
import { RemoteError } from './deviceRegistry';
import { defineRpcRoutes, type RpcRouteTable } from './rpcRoutes';
import * as sessionControlHandlers from './rpcSessionControlHandlers';
import { handleSessionMarkRead, handleSessionResumeInterrupted } from './rpcSessionInterrupted';
import * as sessionReadHandlers from './rpcSessionReadHandlers';
import {
  MAX_SEND_TEXT_CHARS,
  NONCE_RE,
  SCOPE,
  assertNotUndoing,
  ingestAttachments,
  ingestFileAttachments,
  ingestSelections,
  ingestXAgentDispatch,
  modelLabelsFrom,
  msgLang,
  requireRemoteSession,
  requireRemoteSessionOrSidechat,
  str,
  throwAsRemoteError,
  wrapAppRpc,
  type RpcCtx,
  type RpcDeps,
} from './rpcShared';
import { toSessionSummary } from './settingsProjection';
import { assertSessionWriteControlAllowed } from '../engine/session/sessionAccessGuard';
import { dispatchXAgentRpc } from './xagentRpc';

interface SendInFlightEntry {
  promise: Promise<{ accepted: true; messageId: string; queued?: true }>;
}

/** 同 nonce 重试去重键必须含 deviceId 与 sessionId。 */
const sendInFlight = new Map<string, SendInFlightEntry>();

const SEND_DEDUPE_TTL_MS = 120_000;

/** goal 提交的同 nonce 去重（独立于 send：同 nonce 语义各管各的通道）。 */
const goalInFlight = new Map<string, SendInFlightEntry>();

export interface RpcSessionRouteHost {
  readonly deps: RpcDeps;
  readonly apps: ApplicationServices;
  sessionReadHost: () => sessionReadHandlers.RpcSessionReadHost;
  sessionControlHost: () => sessionControlHandlers.RpcSessionControlHost;
  engineList: (force: boolean) => Promise<EngineInfo[]>;
  engineAvailable?: (engine: import('@shared/types').EngineId, force: boolean) => Promise<boolean>;
  pushRuntime: (sessionId: string) => void;
  sessionSetArchived: (params: Record<string, unknown>) => Record<string, never>;
  sessionDelete: (params: Record<string, unknown>) => Promise<Record<string, never>>;
  sidechatClose: (params: Record<string, unknown>) => Promise<Record<string, never>>;
}

export async function remoteSessionSend(
  host: RpcSessionRouteHost,
  params: Record<string, unknown>,
  ctx: RpcCtx,
): Promise<{ accepted: true; messageId: string; queued?: true }> {
  const { deps } = host;
  const sessions = deps.sessions;
  const meta = requireRemoteSessionOrSidechat(sessions, params.sessionId);
  const text = str(params.text, 'text', MAX_SEND_TEXT_CHARS);
  const hasAttachments = Array.isArray(params.attachments) && params.attachments.length > 0;
  const selections = ingestSelections(deps, params.selections, meta);
  if (!text.trim() && !hasAttachments && !selections.length) throw new RemoteError(-32602, 'invalid_params: text');
  const nonce = str(params.nonce, 'nonce', 64);
  if (!NONCE_RE.test(nonce)) throw new RemoteError(-32602, 'invalid_params: nonce');
  const preserveFifo = params.preserveFifo === true;

  const key = `${ctx.deviceId}|${meta.id}|${nonce}`;
  const existing = sendInFlight.get(key);
  if (existing) {
    // 去重仅复用同一空闲派发；忙状态下仍先守门。
    if (meta.status === 'running' || meta.status === 'awaiting' || sessions.isDispatching(meta.id) || sessions.isUndoing(meta.id)) {
      throw new RemoteError(4009, 'busy');
    }
    return existing.promise;
  }

  // 附件（手机图片 + 文档）：先分类校验再落盘，失败即整个请求报错（不产生半条消息）。
  // 文件引用（魔法贴）：会话工作区边界校验（resolveSessionFs），合并进消息附件。
  const fileRefPaths = ingestFileAttachments(deps, meta, params.fileAttachments);
  const xagentDispatch = ingestXAgentDispatch(params.xagentDispatch, meta, deps.settings);
  if (params.sessionLinks !== undefined && (!Array.isArray(params.sessionLinks) || hasDispatchSessionLinkItems(params.sessionLinks))) {
    throw new RemoteError(-32602, 'invalid_params: sessionLinks dispatch requires sessionLink.submit');
  }
  const sessionLinks = sanitizeSessionLinkDraftItems(params.sessionLinks);
  const attachmentPaths = [
    ...(await ingestAttachments(deps, meta.id, params.attachments, sessionAttachmentLimits(meta.engine))),
    ...fileRefPaths,
  ];
  // 移动端在「空闲但主进程 Outbox 已有排队项（如停止/错误闩锁扣留）」下提交时，
  // 禁止越过既有队首裸发：按 FIFO 追加至桌面 Outbox 并带 resumeHeldQueue 推进旧队首。
  if (preserveFifo) {
    const outboxCount =
      typeof sessions.outboxList === 'function'
        ? sessions.outboxList(meta.id).length
        : (deps.service.getQueuedSnapshot?.(meta.id)?.length ?? 0);
    if (outboxCount > 0) {
      assertNotUndoing(sessions, meta);
      await wrapAppRpc(async () => {
        await host.apps.sessionDispatch.enqueueRemote({
          sessionId: meta.id,
          text,
          attachments: attachmentPaths.length ? attachmentPaths : undefined,
          clientId: nonce,
          selections: selections.length ? selections : undefined,
          xagentDispatch,
          sessionLinks,
          resumeHeldQueue: true,
        });
      });
      const queuedResult = { accepted: true as const, messageId: nonce, queued: true as const };
      log.info(SCOPE, 'session send preserved FIFO via outbox resume', {
        sessionId: meta.id,
        chars: text.length,
        attachments: attachmentPaths.length,
        outboxCount,
      });
      const entry: SendInFlightEntry = { promise: Promise.resolve(queuedResult) };
      sendInFlight.set(key, entry);
      setTimeout(() => {
        if (sendInFlight.get(key) === entry) sendInFlight.delete(key);
      }, SEND_DEDUPE_TTL_MS).unref();
      return queuedResult;
    }
  }
  const effort = deps.service.promptEffort(meta);
  const engineText = (selections.length ? serializeSelections(selections, mainLang()) : '') + text;
  const messageId = randomUUID();
  const delivery = await wrapAppRpc(() =>
    host.apps.sessionDispatch.prompt({
      sessionId: meta.id,
      text: engineText,
      attachments: attachmentPaths.length ? attachmentPaths : undefined,
      effort,
      userMessageId: messageId,
      origin: 'user',
      selections: selections.length ? selections : undefined,
      displayText: text,
      xagentDispatch,
      sessionLinks,
      ack: 'dispatch',
      enforceIdleGate: true,
      autoTitle: true,
      fileRefPaths,
    }),
  );
  if (!delivery.delivered) throw new RemoteError(-32000, 'prompt_not_delivered');
  const result = { accepted: true as const, messageId };
  log.info(SCOPE, 'session send accepted', { sessionId: meta.id, chars: text.length, attachments: attachmentPaths.length });

  const entry: SendInFlightEntry = { promise: Promise.resolve(result) };
  sendInFlight.set(key, entry);
  setTimeout(() => {
    if (sendInFlight.get(key) === entry) sendInFlight.delete(key);
  }, SEND_DEDUPE_TTL_MS).unref();
  return result;
}

/** session.goalSet：手机端提交引擎原生 Goal（桌面 Composer 目标模式发送同语义）。 */
async function remoteSessionGoalSet(
  host: RpcSessionRouteHost,
  params: Record<string, unknown>,
  ctx: RpcCtx,
): Promise<{ accepted: true; messageId: string }> {
  const { deps } = host;
  const sessions = deps.sessions;
  const meta = requireRemoteSessionOrSidechat(sessions, params.sessionId);
  const objective = str(params.text, 'text', MAX_SEND_TEXT_CHARS);
  const goalSelections = ingestSelections(deps, params.selections, meta);
  if (!objective.trim() && !goalSelections.length) throw new RemoteError(-32602, 'invalid_params: text');
  const nonce = str(params.nonce, 'nonce', 64);
  if (!NONCE_RE.test(nonce)) throw new RemoteError(-32602, 'invalid_params: nonce');
  const key = `${ctx.deviceId}|${meta.id}|${nonce}`;
  const existing = goalInFlight.get(key);
  if (existing) return existing.promise;
  const goalFileRefPaths = ingestFileAttachments(deps, meta, params.fileAttachments);
  const attachmentPaths = [
    ...(await ingestAttachments(deps, meta.id, params.attachments, sessionAttachmentLimits(meta.engine))),
    ...goalFileRefPaths,
  ];
  const engineObjective = (goalSelections.length ? serializeSelections(goalSelections, mainLang()) : '') + objective;
  const promise = (async (): Promise<{ accepted: true; messageId: string }> => {
    const messageId = randomUUID();
    try {
      assertSessionWriteControlAllowed(meta, 'setGoal');
      await host.apps.sessionDispatch.setGoal({
        sessionId: meta.id,
        objective: engineObjective,
        attachments: attachmentPaths.length ? attachmentPaths : undefined,
        userMessageId: messageId,
        extras: goalSelections.length ? { selections: goalSelections, displayText: objective } : undefined,
        enforceRemoteGate: true,
        autoTitle: true,
        fileRefPaths: goalFileRefPaths,
      });
    } catch (err) {
      if (err instanceof AppCodedError && (err.code === 'busy' || err.code === 'sidechat-guard')) throwAsRemoteError(err);
      throw err instanceof RemoteError ? err : new RemoteError(4000, (err instanceof Error ? err.message : String(err)).slice(0, 160));
    }
    log.info(SCOPE, 'session goal set via remote', { sessionId: meta.id, chars: objective.length, attachments: attachmentPaths.length });
    return { accepted: true as const, messageId };
  })();
  const entry: SendInFlightEntry = { promise };
  goalInFlight.set(key, entry);
  // 去重台账只承担「网络层重试窗口」—— 失败结果不应被后续重试复用，立即撤账。
  promise.catch(() => {
    if (goalInFlight.get(key) === entry) goalInFlight.delete(key);
  });
  setTimeout(() => {
    if (goalInFlight.get(key) === entry) goalInFlight.delete(key);
  }, SEND_DEDUPE_TTL_MS).unref();
  return promise;
}

/** 按 `(service, engine, scope)` 隔离的目录水合单调代次：防止并发慢请求倒灌覆盖新快照。 */
const hydrateGenerations = new WeakMap<object, Map<string, number>>();

function nextHydrateGeneration(service: object, key: string): number {
  let map = hydrateGenerations.get(service);
  if (!map) {
    map = new Map();
    hydrateGenerations.set(service, map);
  }
  const next = (map.get(key) ?? 0) + 1;
  map.set(key, next);
  return next;
}

function currentHydrateGeneration(service: object, key: string): number {
  return hydrateGenerations.get(service)?.get(key) ?? 0;
}

function safeEngineConfigsGeneration(): number {
  return Object.keys(engineCatalogFacade).includes('engineConfigsGeneration') &&
    typeof engineCatalogFacade.engineConfigsGeneration === 'function'
    ? engineCatalogFacade.engineConfigsGeneration()
    : 0;
}

function safeKimiCatalogRevision(deps: RpcDeps): number | undefined {
  return typeof deps.sessions.kimiCatalogRevision === 'function'
    ? deps.sessions.kimiCatalogRevision()
    : undefined;
}

function safeEngineConfigsRevision(): number {
  return Object.keys(engineCatalogFacade).includes('engineConfigsRevision') &&
    typeof engineCatalogFacade.engineConfigsRevision === 'function'
    ? engineCatalogFacade.engineConfigsRevision()
    : 0;
}

export interface RemoteHydrateDiag {
  readonly snapMs: number;
  readonly hydratorMs: number;
}

const SOURCES_REQUIRING_CONFIG_SNAP = new Set<EngineModelCatalogSource>([
  'codex-config',
  'kimi-catalog',
  'pi-probe',
]);

/** 引擎目录 → runtime 兜底表（RemoteService.buildRuntimeView 消费）：思考档位与模型展示名。 */
export async function remoteHydrateEngineCatalog(
  deps: RpcDeps,
  meta: SessionMeta,
): Promise<RemoteHydrateDiag> {
  let snapMs = 0;
  let hydratorMs = 0;
  try {
    const manifest = ENGINE_MANIFESTS[meta.engine];
    const source = manifest.modelCatalogSource;
    const agySlotScope = antigravityAccountPoolSupported(meta.engine)
      ? (meta.antigravityAccountSlot ?? 'active')
      : undefined;
    const providerBucketScope = agySlotScope === undefined ? resolveRemoteCatalogScope(meta) : undefined;
    const targetScope = agySlotScope ?? providerBucketScope;
    const hydrateKey = `${meta.engine}:${targetScope ?? 'default'}`;
    const hydrateGen = nextHydrateGeneration(deps.service, hydrateKey);
    const configGenAtStart = safeEngineConfigsGeneration();

    let snap: import('@shared/types').EngineConfigsSnapshot | undefined;
    let configRevAfterSnap = safeEngineConfigsRevision();
    if (SOURCES_REQUIRING_CONFIG_SNAP.has(source)) {
      const tSnap = Date.now();
      if (typeof engineCatalogFacade.loadSingleEngineConfigSnap === 'function') {
        const res = await engineCatalogFacade.loadSingleEngineConfigSnap(meta.engine, false, deps.settings);
        if (res.invalidated) return { snapMs: Date.now() - tSnap, hydratorMs };
        snap = res.snap;
        configRevAfterSnap = res.revision;
      } else {
        snap = await engineCatalogFacade.loadEngineConfigsSnap(false, deps.settings);
        configRevAfterSnap = safeEngineConfigsRevision();
      }
      snapMs = Date.now() - tSnap;
    }
    if (
      currentHydrateGeneration(deps.service, hydrateKey) !== hydrateGen ||
      safeEngineConfigsGeneration() !== configGenAtStart
    ) {
      return { snapMs, hydratorMs };
    }

    type HydratedCatalog = {
      efforts?: string[];
      defaultEffort?: string;
      kimiRevision?: number;
      kimiRevisionStale?: boolean;
      catalog?: ReadonlyArray<{
        slug: string;
        displayName?: string;
        provider?: string;
        providerID?: string;
        providerName?: string;
        baseUrl?: string;
        efforts?: readonly string[];
        defaultEffort?: string;
      }>;
      kimiCommit?: {
        providerRecord: Record<string, string>;
        fillOnlyProviders: boolean;
        cfgFallbackAliases?: string[];
        providerBaseUrls: Record<string, string>;
        modelBaseUrls: Record<string, string>;
      };
    };
    const hydrateFromRuntimeCatalog = async (
      fetchCat:
        | (() => Promise<{
            error?: string;
            models: ReadonlyArray<{
              slug: string;
              displayName?: string;
              provider?: string;
              providerID?: string;
              providerName?: string;
              baseUrl?: string;
            }>;
          }>)
        | undefined,
    ): Promise<HydratedCatalog> => {
      const info = await deps.sessions.engineEffortsFor(meta.engine, meta.modelId);
      const cat = fetchCat ? await fetchCat().catch(() => null) : null;
      return {
        efforts: info?.efforts,
        defaultEffort: info?.defaultEffort,
        ...(cat && !cat.error ? { catalog: cat.models } : {}),
      };
    };
    const hydrators: Record<EngineModelCatalogSource, () => Promise<HydratedCatalog>> = {
      'codex-config': async () => {
        const codexSnap = snap!.codex;
        const scope = codexProviderScopeForSession(codexSnap, meta.codexProviderId);
        const plan = resolveCodexProviderLaunchPlan({
          codexCfg: codexSnap,
          sessionProviderId: scope.providerId === scope.activeProvider ? undefined : meta.codexProviderId,
        });
        let models = plan.catalogModels;
        let providerDefaultEffort = plan.profileEffort
          ?? (scope.providerId === scope.activeProvider ? codexSnap.reasoningEffort : undefined);
        if (!plan.hasCatalogModels) {
          const discovered = await discoverCodexProviderCatalog(scope.providerId, {
            home: codexSnap.home,
            version: codexSnap.version,
          }).catch(() => undefined);
          if (discovered?.models.length) models = [...discovered.models];
          if (discovered?.defaultEffort) providerDefaultEffort = discovered.defaultEffort;
        }
        const entry = models.find((m) => m.slug === meta.modelId);
        const efforts = entry?.efforts ?? CODEX_FALLBACK_EFFORTS;
        const defaultEffort = [providerDefaultEffort, entry?.defaultEffort, 'medium'].find((e) => e && efforts?.includes(e)) ?? efforts[efforts.length - 1];
        return { efforts, defaultEffort, ...(models.length ? { catalog: models } : {}) };
      },
      'kimi-catalog': async () => {
        const kimiSnap = snap!.kimi;
        const hasSnapshot = typeof deps.sessions.kimiCatalogSnapshot === 'function';
        const snapshot = hasSnapshot
          ? await deps.sessions.kimiCatalogSnapshot(false, false).catch(() => undefined)
          : undefined;
        const fallbackRevisionAtStart = snapshot || hasSnapshot ? undefined : safeKimiCatalogRevision(deps);
        const entries = snapshot?.models ?? (hasSnapshot
          ? []
          : await deps.sessions.kimiCatalog(false, false, false).catch(() => []));
        const kimiRevision = snapshot?.revision ?? safeKimiCatalogRevision(deps);
        const kimiRevisionStale = fallbackRevisionAtStart !== undefined && fallbackRevisionAtStart !== kimiRevision;
        const entry = entries.find((m) => m.model === meta.modelId);
        const cfg = kimiSnap.providers
          .flatMap((p) => p.models)
          .find((m) => m.model === meta.modelId || m.alias === meta.modelId);
        const efforts = entry?.efforts ?? cfg?.efforts;
        const defaultEffort = entry?.defaultEffort ?? cfg?.defaultEffort;
        let catalog: ReadonlyArray<{ slug: string; displayName?: string; provider?: string }> | undefined;
        // 双目录合并：runtime 优先，config providers 按 alias + 上游 model 双键补充；
        // 纯数据返回，在代次/切引擎守卫通过后统一落桶，绝不在 hydrator 内提前写共享状态。
        const mergedProviders = mergeKimiProviderMap(entries, kimiSnap.providers);
        const providerRecord: Record<string, string> = {};
        for (const [key, pid] of mergedProviders.entries()) providerRecord[key] = pid;
        const kimiProviderBaseUrls: Record<string, string> = {};
        const kimiModelBaseUrls: Record<string, string> = {};
        for (const p of kimiSnap.providers) {
          const providerOrigin = sanitizePublicEndpointUrl(p.baseUrl);
          if (p.id && providerOrigin && !(p.id in kimiProviderBaseUrls)) {
            kimiProviderBaseUrls[p.id] = providerOrigin;
          }
          for (const m of p.models) {
            const modelOrigin = sanitizePublicEndpointUrl(m.baseUrl);
            if (!modelOrigin || modelOrigin === providerOrigin) continue;
            if (m.alias && !(m.alias in kimiModelBaseUrls)) kimiModelBaseUrls[m.alias] = modelOrigin;
            if (m.model && !(m.model in kimiModelBaseUrls)) kimiModelBaseUrls[m.model] = modelOrigin;
          }
        }
        let cfgFallbackAliases: string[] | undefined;
        let fillOnlyProviders = false;
        if (entries.length) {
          const cfgs = kimiSnap.providers.flatMap((p) => p.models);
          catalog = entries
            .map((m) => ({ slug: m.model, displayName: m.displayName, ...(m.provider ? { provider: m.provider } : {}) }))
            .filter((e) => {
              if (!e.displayName) return true;
              const matched = cfgs.find((c) => c.alias === e.slug);
              return matched?.model !== e.displayName;
            });
        } else if (kimiSnap.providers?.length) {
          // 运行时目录暂缺/瞬时为空：仅补空缺兜底，严禁把无 displayName 的配置别名送进
          // setModelLabels（会清空既有展示名）、覆盖已水合 modelFallback 或冲掉运行时独有 provider。
          const seen = new Set<string>();
          cfgFallbackAliases = [];
          for (const p of kimiSnap.providers) {
            for (const m of p.models) {
              if (!m.alias || seen.has(m.alias)) continue;
              seen.add(m.alias);
              cfgFallbackAliases.push(m.alias);
            }
          }
          fillOnlyProviders = true;
        }
        return {
          efforts,
          defaultEffort,
          kimiRevision,
          kimiRevisionStale,
          catalog,
          kimiCommit: {
            providerRecord,
            fillOnlyProviders,
            ...(cfgFallbackAliases?.length ? { cfgFallbackAliases } : {}),
            providerBaseUrls: kimiProviderBaseUrls,
            modelBaseUrls: kimiModelBaseUrls,
          },
        };
      },
      'claude-aliases': async () => ({ efforts: CLAUDE_EFFORTS }),
      'omp-catalog': async () => hydrateFromRuntimeCatalog(() => fetchOmpCatalogCached()),
      'pi-probe': async () => {
        const settled = snap?.pi?.installed
          ? await engineCatalogFacade.settleSegment(
              warmPiCatalog({ explicitPath: deps.settings.get().piCliPath, force: false }).then(piCatalogSnapshotFromProbe),
              engineCatalogFacade.PI_CATALOG_BUDGET_MS,
              'pi',
            )
          : null;
        // 探测超时（settled===null）或报错（即便快照附带旧缓存模型）一律按失败处理：
        // 不返回陈旧 catalog，交由外层清空旧端点桶且不动 labels/fallback、不推进 revision。
        if (!settled || settled.error) {
          const info = await deps.sessions.engineEffortsFor(meta.engine, meta.modelId);
          return { efforts: info?.efforts, defaultEffort: info?.defaultEffort };
        }
        const identity = settled.cliIdentity || undefined;
        const info = await deps.sessions.engineEffortsFor(meta.engine, meta.modelId);
        const piCatalog = getPiCatalog(identity);
        return {
          efforts: info?.efforts,
          defaultEffort: info?.defaultEffort,
          catalog: piCatalog?.models.map((m) => ({
            slug: m.slug,
            provider: m.provider,
            modelID: m.modelID,
            displayName: m.displayName,
            ...(m.baseUrl ? { baseUrl: m.baseUrl } : {}),
            contextWindow: m.contextWindow,
            efforts: m.thinkingLevels,
            defaultEffort: m.defaultEffort,
          })),
        };
      },
      'antigravity-probe': () =>
        hydrateAntigravityAccountCatalog(
          deps.settings.get().antigravityCliPath,
          meta.antigravityAccountSlot,
          meta.modelId,
          engineCatalogFacade.settleSegment,
          (modelId, catalogKey) => deps.sessions.engineEffortsFor(meta.engine, modelId, catalogKey),
        ),
      'opencode-catalog': () => hydrateFromRuntimeCatalog(deps.opencodeHost ? () => deps.opencodeHost!.getCatalog(false) : undefined),
      'dsh-catalog': () => hydrateFromRuntimeCatalog(deps.dshCatalog ? () => deps.dshCatalog!.get(false) : undefined),
    };
    // 必须先登记本次 Codex 配置快照，再捕获代次：否则后续尾部复核会把本次刚推进的代次误判为陈旧并丢弃刚发现的目录。
    if (source === 'codex-config' && snap) {
      deps.service.setCodexConfigSnapshot?.(snap.codex);
      deps.service.markModelBaseUrlsHydrated?.(meta.engine, configRevAfterSnap);
    }
    const agyEpochAtStart =
      agySlotScope !== undefined && typeof deps.service.antigravityCatalogEpoch === 'function'
        ? deps.service.antigravityCatalogEpoch(agySlotScope)
        : undefined;
    const codexEpochAtStart =
      providerBucketScope !== undefined && typeof deps.service.codexCatalogEpoch === 'function'
        ? deps.service.codexCatalogEpoch(providerBucketScope)
        : undefined;
    const tHydrator = Date.now();
    const { efforts, defaultEffort, catalog, kimiCommit, kimiRevision, kimiRevisionStale } = await hydrators[source]();
    hydratorMs = Date.now() - tHydrator;
    // 在途水合期间若有更新的水合发起、配置作废、账号池或 Codex 配置已失效，或会话已切引擎/切槽/切 Provider，严禁倒灌旧快照
    if (currentHydrateGeneration(deps.service, hydrateKey) !== hydrateGen) {
      return { snapMs, hydratorMs };
    }
    if (safeEngineConfigsGeneration() !== configGenAtStart) {
      return { snapMs, hydratorMs };
    }
    if (kimiRevisionStale || (kimiRevision !== undefined && safeKimiCatalogRevision(deps) !== kimiRevision)) {
      return { snapMs, hydratorMs };
    }
    if (
      agyEpochAtStart !== undefined &&
      typeof deps.service.antigravityCatalogEpoch === 'function' &&
      deps.service.antigravityCatalogEpoch(agySlotScope) !== agyEpochAtStart
    ) {
      return { snapMs, hydratorMs };
    }
    if (
      codexEpochAtStart !== undefined &&
      typeof deps.service.codexCatalogEpoch === 'function' &&
      deps.service.codexCatalogEpoch(providerBucketScope) !== codexEpochAtStart
    ) {
      return { snapMs, hydratorMs };
    }
    const latestMeta = deps.sessions.metaOf?.(meta.id);
    if (
      latestMeta &&
      (latestMeta.engine !== meta.engine ||
        (agySlotScope !== undefined && latestMeta.antigravityAccountSlot !== meta.antigravityAccountSlot) ||
        (providerBucketScope !== undefined && latestMeta.codexProviderId !== meta.codexProviderId))
    ) {
      return { snapMs, hydratorMs };
    }
    if (kimiCommit) {
      if (kimiCommit.cfgFallbackAliases?.length && !deps.service.hasCatalogFallback?.('kimi')) {
        deps.service.setModelFallback('kimi', kimiCommit.cfgFallbackAliases);
      }
      if (Object.keys(kimiCommit.providerRecord).length) {
        if (kimiCommit.fillOnlyProviders) {
          deps.service.setModelProviders?.('kimi', kimiCommit.providerRecord, true);
        } else {
          deps.service.setModelProviders?.('kimi', kimiCommit.providerRecord);
        }
      }
      deps.service.setModelProviderBaseUrls?.('kimi', kimiCommit.providerBaseUrls);
      deps.service.setModelBaseUrls?.('kimi', kimiCommit.modelBaseUrls);
      deps.service.markModelBaseUrlsHydrated?.('kimi', configRevAfterSnap);
    }
    if (catalog) {
      if (agySlotScope !== undefined) {
        for (const m of catalog) {
          if (m.efforts?.length) {
            deps.service.setThinkingFallback(meta.engine, m.slug, [...m.efforts], m.defaultEffort, agySlotScope);
          }
        }
        deps.service.setModelLabels(meta.engine, modelLabelsFrom(catalog), agySlotScope);
        deps.service.setModelFallback(meta.engine, catalog.map((m) => m.slug), agySlotScope);
      } else {
        deps.service.setModelLabels(meta.engine, modelLabelsFrom(catalog), targetScope);
        deps.service.setModelFallback(meta.engine, catalog.map((m) => m.slug), targetScope);
        if (engineHasModelProvider(meta.engine) && source !== 'kimi-catalog') {
          const providers: Record<string, string> = {};
          const providerNames: Record<string, string> = {};
          const providerModelsUrls = new Map<string, Map<string, string>>();
          const providerModelCounts = new Map<string, number>();
          for (const m of catalog) {
            const pid = m.provider ?? m.providerID;
            if (!pid) continue;
            if (!(m.slug in providers)) {
              providers[m.slug] = pid;
              providerModelCounts.set(pid, (providerModelCounts.get(pid) ?? 0) + 1);
            }
            if (m.providerName && !(pid in providerNames)) providerNames[pid] = m.providerName;
            const cleanUrl = sanitizePublicEndpointUrl(m.baseUrl);
            if (cleanUrl) {
              let bySlug = providerModelsUrls.get(pid);
              if (!bySlug) {
                bySlug = new Map();
                providerModelsUrls.set(pid, bySlug);
              }
              if (!bySlug.has(m.slug)) bySlug.set(m.slug, cleanUrl);
            }
          }
          const providerBaseUrls: Record<string, string> = {};
          const modelBaseUrls: Record<string, string> = {};
          for (const [pid, bySlug] of providerModelsUrls.entries()) {
            const uniqueUrls = new Set(bySlug.values());
            const totalInProvider = providerModelCounts.get(pid) ?? 0;
            if (uniqueUrls.size === 1 && bySlug.size === totalInProvider) {
              providerBaseUrls[pid] = bySlug.values().next().value!;
            } else {
              for (const [slug, url] of bySlug.entries()) {
                modelBaseUrls[slug] = url;
              }
            }
          }
          if (Object.keys(providers).length || manifest.hydratesRemoteCatalog) {
            deps.service.setModelProviders?.(meta.engine, providers);
          }
          if (Object.keys(providerNames).length || manifest.hydratesRemoteCatalog) {
            deps.service.setModelProviderNames?.(meta.engine, providerNames);
          }
          // 权威目录已到：无条件同步端点桶（为空时清掉旧私站域名，避免删改配置后残留）
          deps.service.setModelProviderBaseUrls?.(meta.engine, providerBaseUrls);
          deps.service.setModelBaseUrls?.(meta.engine, modelBaseUrls);
          deps.service.markModelBaseUrlsHydrated?.(meta.engine, configRevAfterSnap);
        }
      }
    } else if (engineHasModelProvider(meta.engine) && source !== 'kimi-catalog') {
      // 目录探测失败/不可用时清空旧端点桶（不动 labels/fallback），避免已删除或变更的旧私站域名残留
      deps.service.setModelProviderBaseUrls?.(meta.engine, {});
      deps.service.setModelBaseUrls?.(meta.engine, {});
    }
    if (efforts?.length) {
      const targetScope = agySlotScope ?? providerBucketScope;
      if (targetScope !== undefined) {
        deps.service.setThinkingFallback(meta.engine, meta.modelId, efforts, defaultEffort, targetScope);
      } else {
        deps.service.setThinkingFallback(meta.engine, meta.modelId, efforts, defaultEffort);
      }
    }
  } catch {
    /* 目录探测失败静默（codex/claude/omp 仍有 buildRuntimeView 静态兜底） */
  }
  return { snapMs, hydratorMs };
}

async function remoteSessionCreate(
  host: RpcSessionRouteHost,
  params: Record<string, unknown>,
): Promise<{ sessionId: string; session: SessionSummary }> {
  const { deps } = host;
  const engineId = coerceEngineId(str(params.engineId, 'engineId', 64));
  const available = host.engineAvailable
    ? await host.engineAvailable(engineId, false)
    : Boolean((await host.engineList(false)).find((e) => e.id === engineId)?.available);
  if (!available) throw new RemoteError(-32602, 'engine_unavailable');
  const title = typeof params.title === 'string' && params.title.trim() ? params.title.trim().slice(0, 80) : undefined;
  let cwd = '';
  if (typeof params.cwd === 'string' && params.cwd.trim()) {
    cwd = params.cwd.trim();
    if (cwd.length > 1024 || cwd.includes('\0')) throw new RemoteError(-32602, 'invalid_params: cwd');
  }
  let workspaceId: string | undefined;
  if (typeof params.workspaceId === 'string' && params.workspaceId) {
    workspaceId = params.workspaceId.slice(0, 128);
    if (!deps.settings.get().workspaces.some((w) => w.id === workspaceId)) {
      throw new RemoteError(-32602, 'workspace_not_found');
    }
  }
  try {
    const created = await deps.sessions.create({
      engine: engineId,
      cwd: workspaceId ? '' : cwd,
      ...(workspaceId ? { workspaceId } : {}),
      title,
      permissionMode: deps.settings.get().defaultPermissionMode,
      planMode: deps.settings.get().defaultPlanMode,
      ...(engineSupportsAgentPreset(engineId) && typeof params.agentPreset === 'string' && params.agentPreset.trim()
        ? { agentPreset: params.agentPreset.trim().slice(0, 64) }
        : {}),
      ...(params.worktree === true ? { worktree: { mode: 'new' as const } } : {}),
    });
    const session = toSessionSummary(created);
    deps.sessions.notifyMetasChanged();
    deps.service.push('session.updated', session);
    log.info(SCOPE, 'session created via remote', { sessionId: created.id, engineId, chatMode: created.chatMode, workspaceId });
    return { sessionId: created.id, session };
  } catch (err) {
    if (err instanceof UntrustedWorkspaceError) {
      throw new RemoteError(4030, 'workspace_untrusted', { engine: err.engine, cwd: err.cwd });
    }
    if (err instanceof Error && err.name === 'WorktreeError') {
      throw new RemoteError(-32602, err.message);
    }
    throw err;
  }
}

async function remoteSessionSetSubagentModel(
  host: RpcSessionRouteHost,
  params: Record<string, unknown>,
): Promise<{ applyStatus?: SubagentApplyStatus; sessionPending?: boolean }> {
  const { deps } = host;
  const sessions = deps.sessions;
  const meta = requireRemoteSessionOrSidechat(sessions, params.sessionId);
  assertNotUndoing(sessions, meta);
  const slug = str(params.slug, 'slug', 64);
  const model = str(params.model, 'model', 256);
  const res = await wrapAppRpc(() =>
    host.apps.subagentRole.setSessionModel({
      sessionId: meta.id,
      engine: meta.engine,
      slug,
      model,
      enforceRemoteRules: true,
    }),
  );
  host.pushRuntime(meta.id);
  return res;
}

export function createSessionRoutes(getHost: () => RpcSessionRouteHost): RpcRouteTable {
  const dispatchXAgent = (method: string) => (params: Record<string, unknown>, ctx?: RpcCtx) => {
    const { deps, apps } = getHost();
    return dispatchXAgentRpc(method, params, {
      xagent: deps.xagent,
      requireSession: (id) => requireRemoteSession(deps.sessions, id),
      onComposerPresence: (id, active) => apps.sessionLink.setComposerPresence(id, active),
    }, ctx);
  };

  return defineRpcRoutes({
    'session.list': (_params, ctx) => sessionReadHandlers.sessionList(getHost().sessionReadHost(), ctx),
    'session.listArchived': () => sessionReadHandlers.sessionListArchived(getHost().sessionReadHost()),
    'session.digests': (params, ctx) => sessionReadHandlers.sessionDigests(getHost().sessionReadHost(), params, ctx),
    'session.search': (params) => sessionReadHandlers.sessionSearch(getHost().sessionReadHost(), params),
    'session.getMeta': (params) => sessionReadHandlers.sessionGetMeta(getHost().sessionReadHost(), params),
    'session.getMessages': (params) => sessionReadHandlers.sessionGetMessages(getHost().sessionReadHost(), params),
    'session.workflowTranscript': (params) => sessionReadHandlers.sessionWorkflowTranscript(getHost().sessionReadHost(), params),
    'session.messageBody': (params) => sessionReadHandlers.sessionMessageBody(getHost().sessionReadHost(), params),
    'session.getMessagesTail': (params) => sessionReadHandlers.sessionGetMessagesTail(getHost().sessionReadHost(), params),
    'session.getTurnOutline': (params) => sessionReadHandlers.sessionGetTurnOutline(getHost().sessionReadHost(), params),
    'session.exportData': (params) => sessionReadHandlers.sessionExportData(getHost().sessionReadHost(), params),
    'session.exportToHost': (params) => sessionReadHandlers.sessionExportToHost(getHost().sessionReadHost(), params),
    'session.getUserImages': (params) => sessionReadHandlers.sessionGetUserImages(getHost().sessionReadHost(), params),
    'session.selectionSnapshot': (params) => sessionReadHandlers.sessionSelectionSnapshot(getHost().sessionReadHost(), params),
    'session.getRuntime': (params) => sessionReadHandlers.sessionGetRuntime(getHost().sessionReadHost(), params),
    'session.getQueued': (params, ctx) => sessionControlHandlers.sessionGetQueued(getHost().sessionControlHost(), params, ctx),
    'session.locate': (params) => sessionReadHandlers.sessionLocate(getHost().sessionReadHost(), params),
    'session.markPlanImplemented': (params) => sessionReadHandlers.sessionMarkPlanImplemented(getHost().sessionReadHost(), params),
    'trust.confirm': (params) => sessionControlHandlers.trustConfirm(getHost().sessionControlHost(), params),
    'session.send': (params, ctx) => remoteSessionSend(getHost(), params, ctx),
    'session.goalSet': (params, ctx) => remoteSessionGoalSet(getHost(), params, ctx),
    'session.goalControl': (params) => sessionControlHandlers.sessionGoalControl(getHost().sessionControlHost(), params),
    'session.enqueue': (params) => sessionControlHandlers.sessionEnqueue(getHost().sessionControlHost(), params),
    'session.steerQueued': (params) => sessionControlHandlers.sessionSteerQueued(getHost().sessionControlHost(), params),
    'session.cancelSteer': (params) => sessionControlHandlers.sessionCancelSteer(getHost().sessionControlHost(), params),
    'session.removeQueued': (params) => sessionControlHandlers.sessionRemoveQueued(getHost().sessionControlHost(), params),
    'session.moveQueued': (params) => sessionControlHandlers.sessionMoveQueued(getHost().sessionControlHost(), params),
    'session.create': (params) => remoteSessionCreate(getHost(), params),
    'session.cancel': (params) => sessionControlHandlers.sessionCancel(getHost().sessionControlHost(), params),
    'session.cancelSubagents': (params) => sessionControlHandlers.sessionCancelSubagents(getHost().sessionControlHost(), params),
    'session.retryCancel': (params) => sessionControlHandlers.sessionRetryCancel(getHost().sessionControlHost(), params),
    'session.retryNow': (params) => sessionControlHandlers.sessionRetryNow(getHost().sessionControlHost(), params),
    'session.continue': (params) => sessionControlHandlers.sessionContinue(getHost().sessionControlHost(), params),
    'session.compact': (params) => sessionControlHandlers.sessionCompact(getHost().sessionControlHost(), params),
    'session.warmUp': (params, ctx) => sessionControlHandlers.sessionWarmUp(getHost().sessionControlHost(), params, ctx),
    'session.markRead': (params) => {
      const { deps } = getHost();
      return handleSessionMarkRead(params, {
        sessions: deps.sessions,
        notifications: deps.notifications,
        requireSession: (id) => requireRemoteSession(deps.sessions, id),
      });
    },
    'session.resumeInterrupted': (params, ctx) => {
      const host = getHost();
      return handleSessionResumeInterrupted(params, {
        msgLang: () => msgLang(host.deps),
        requireSession: (id) => requireRemoteSession(host.deps.sessions, id),
        parseNonce: (raw) => str(raw, 'nonce', 64),
        sendPrompt: (meta, text, nonce) => remoteSessionSend(host, { sessionId: meta.id, text, nonce }, ctx),
      });
    },
    'session.setArchived': (params) => getHost().sessionSetArchived(params),
    'session.delete': (params) => getHost().sessionDelete(params),
    'session.setPinned': (params) => sessionControlHandlers.sessionToggleFlag(getHost().sessionControlHost(), params, 'pinned'),
    'session.setLocked': (params) => sessionControlHandlers.sessionToggleFlag(getHost().sessionControlHost(), params, 'locked'),
    'session.rename': (params) => sessionControlHandlers.sessionRename(getHost().sessionControlHost(), params),
    'session.setModel': (params) => sessionControlHandlers.sessionSetModel(getHost().sessionControlHost(), params),
    'session.setEffort': (params) => sessionControlHandlers.sessionSetEffort(getHost().sessionControlHost(), params),
    'session.setSubagentModel': (params) => remoteSessionSetSubagentModel(getHost(), params),
    'session.setMode': (params) => sessionControlHandlers.sessionSetMode(getHost().sessionControlHost(), params),
    'session.setPlanMode': (params) => sessionControlHandlers.sessionSetPlanMode(getHost().sessionControlHost(), params),
    'session.switchAntigravityAccount': (params) => sessionControlHandlers.sessionSwitchAntigravityAccount(getHost().sessionControlHost(), params),
    'session.getProviderCatalog': (params) => sessionControlHandlers.sessionGetProviderCatalog(getHost().sessionControlHost(), params),
    'session.switchProvider': (params) => sessionControlHandlers.sessionSwitchProvider(getHost().sessionControlHost(), params),
    'session.swarmSnapshot': (params) => sessionControlHandlers.sessionSwarmSnapshot(getHost().sessionControlHost(), params),
    'session.swarmBoard': (params) => sessionControlHandlers.sessionSwarmBoard(getHost().sessionControlHost(), params),
    'session.setSwarm': (params) => sessionControlHandlers.sessionSetSwarm(getHost().sessionControlHost(), params),
    'session.setTower': (params) => sessionControlHandlers.sessionSetTower(getHost().sessionControlHost(), params),
    'session.towerInbox': (params) => sessionControlHandlers.sessionTowerInbox(getHost().sessionControlHost(), params),
    'session.towerSnapshot': (params) => sessionControlHandlers.sessionTowerSnapshot(getHost().sessionControlHost(), params),
    'session.fork': (params) => sessionControlHandlers.sessionFork(getHost().sessionControlHost(), params),
    'session.forkToEngine': (params) => sessionControlHandlers.sessionForkToEngine(getHost().sessionControlHost(), params),
    'session.engineSwitchPlan': (params) => sessionControlHandlers.sessionEngineSwitchPlan(getHost().sessionControlHost(), params),
    'sidechat.open': (params) => sessionControlHandlers.sidechatOpen(getHost().sessionControlHost(), params),
    'sidechat.promote': (params) => sessionControlHandlers.sidechatPromote(getHost().sessionControlHost(), params),
    'sidechat.close': (params) => getHost().sidechatClose(params),
    'approval.respond': (params) => sessionControlHandlers.approvalRespond(getHost().sessionControlHost(), params),
    'xagent.tasks': dispatchXAgent('xagent.tasks'),
    'xagent.dispatchReturn': dispatchXAgent('xagent.dispatchReturn'),
    'xagent.cancel': dispatchXAgent('xagent.cancel'),
    'xagent.composerPresence': dispatchXAgent('xagent.composerPresence'),
  });
}
