/**
 * Session read/control, trust, sidechat, approval, and XAgent RPC route definitions & orchestration helpers.
 */

import { randomUUID } from 'node:crypto';
import { engineSupportsAgentPreset, engineSupportsGoalLiveEdit } from '@shared/engineCapabilities';
import { CLAUDE_EFFORTS, CODEX_FALLBACK_EFFORTS } from '@shared/engineModelCatalog';
import { ENGINE_MANIFESTS, type EngineModelCatalogSource } from '@shared/engines';
import type { EngineInfo, SessionSummary } from '@shared/remote';
import { serializeSelections } from '@shared/selectionChips';
import { SIDECHAT_GUARD, sidechatNeedsGuard } from '@shared/sidechat';
import { subagentCapability } from '@shared/subagentCapabilities';
import { type SessionMeta, type SubagentApplyStatus, coerceEngineId } from '@shared/types';
import {
  PI_CATALOG_BUDGET_MS,
  loadEngineConfigsSnap,
  settleSegment,
} from '../engine/engineCatalogFacade';
import { fetchOmpCatalogCached } from '../engine/ompShared/resolveOmp';
import { getPiCatalog } from '../engine/pi/piCatalog';
import { piCatalogSnapshotFromProbe, warmPiCatalog } from '../engine/pi/piCatalogProbe';
import { log } from '../log/logger';
import { UntrustedWorkspaceError } from '../trust/trustService';
import { WorktreeError } from '../worktree/WorktreeService';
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
  autoTitleRemote,
  ingestAttachments,
  ingestFileAttachments,
  ingestSelections,
  modelLabelsFrom,
  msgLang,
  requireRemoteSession,
  requireRemoteSessionOrSidechat,
  str,
  type RpcCtx,
  type RpcDeps,
} from './rpcShared';
import { toSessionSummary } from './settingsProjection';
import { dispatchXAgentRpc } from './xagentRpc';

interface SendInFlightEntry {
  promise: Promise<{ accepted: true; messageId: string }>;
}

/** 同 nonce 重试去重键必须含 deviceId 与 sessionId。 */
const sendInFlight = new Map<string, SendInFlightEntry>();

const SEND_DEDUPE_TTL_MS = 120_000;

/** goal 提交的同 nonce 去重（独立于 send：同 nonce 语义各管各的通道）。 */
const goalInFlight = new Map<string, SendInFlightEntry>();

export interface RpcSessionRouteHost {
  deps: RpcDeps;
  sessionReadHost: () => sessionReadHandlers.RpcSessionReadHost;
  sessionControlHost: () => sessionControlHandlers.RpcSessionControlHost;
  engineList: (force: boolean) => Promise<EngineInfo[]>;
  pushRuntime: (sessionId: string) => void;
  sessionSetArchived: (params: Record<string, unknown>) => Record<string, never>;
  sessionDelete: (params: Record<string, unknown>) => Promise<Record<string, never>>;
  sidechatClose: (params: Record<string, unknown>) => Promise<Record<string, never>>;
}

export async function remoteSessionSend(
  host: RpcSessionRouteHost,
  params: Record<string, unknown>,
  ctx: RpcCtx,
): Promise<{ accepted: true; messageId: string }> {
  const { deps } = host;
  const sessions = deps.sessions;
  const meta = requireRemoteSessionOrSidechat(sessions, params.sessionId);
  const text = str(params.text, 'text', MAX_SEND_TEXT_CHARS);
  const hasAttachments = Array.isArray(params.attachments) && params.attachments.length > 0;
  const selections = ingestSelections(deps, params.selections, meta);
  if (!text.trim() && !hasAttachments && !selections.length) throw new RemoteError(-32602, 'invalid_params: text');
  const nonce = str(params.nonce, 'nonce', 64);
  if (!NONCE_RE.test(nonce)) throw new RemoteError(-32602, 'invalid_params: nonce');

  // busy 预检：running/awaiting 一律拒绝（手机端转排队）。starting 放行 ——
  // 与桌面渲染层 sendPromptTo 同语义：主进程 prompt 会先等引擎启动完再投递；
  // 若把 starting 折进队列，新建会话没有可依赖的 turn.ended 触发点，首条消息会滞留。
  // closed 不拦 —— 桌面语义里它是懒挂起标记，prompt 会自动复活（同桌面行为）。
  if (meta.status === 'running' || meta.status === 'awaiting') {
    throw new RemoteError(4009, 'busy');
  }
  if (sessions.isDispatching(meta.id) || sessions.isUndoing(meta.id)) throw new RemoteError(4009, 'busy');

  // nonce 去重：同 nonce 重试复用同一 messageId，绝不二次投递。
  // 响应已改为即时返回（见下），TTL 只覆盖网络层重试窗口。
  const key = `${ctx.deviceId}|${meta.id}|${nonce}`;
  const existing = sendInFlight.get(key);
  if (existing) return existing.promise;

  // 附件（手机图片 + 文档）：先分类校验再落盘，失败即整个请求报错（不产生半条消息）。
  // 文件引用（魔法贴）：会话工作区边界校验（resolveSessionFs），合并进消息附件。
  const fileRefPaths = ingestFileAttachments(deps, meta, params.fileAttachments);
  const attachmentPaths = [
    ...(await ingestAttachments(deps, meta.id, params.attachments, sessionAttachmentLimits(meta.engine))),
    ...fileRefPaths,
  ];

  // ⚠ 不能 await prompt()：adapter.prompt 语义 = 等到回合结束才 resolve
  // （实测长回合 871s），await 会把 RPC 拖过手机端超时 → 手机误判失败、
  // 撤气泡回显输入框。与桌面渲染层同构：announce 后台投递、状态走事件推送。
  const messageId = randomUUID();
  autoTitleRemote(deps, meta.id, text, fileRefPaths, selections);
  // 思考深度所见即所得：与桌面 sendPromptTo 同解析口径。会话显式选档优先；
  // 未显选时 codex/kimi/claude/omp 下发 buildRuntimeView 解析出的默认档，
  // opencode/dsh 无默认声明则不下发、跟随引擎当前档。
  const effort = deps.service.promptEffort(meta);
  // sidechat 只读护栏（kimi/opencode）与选区信封仅随引擎正文下发；气泡保留 displayText（含胶囊标记）。
  const selPrefix = selections.length ? serializeSelections(selections) : '';
  const sidechatPrefix = meta.sidechat && sidechatNeedsGuard(meta.engine) ? `${SIDECHAT_GUARD}\n\n` : '';
  const engineText = `${sidechatPrefix}${selPrefix}${text}`;
  // displayText 保持引擎下发文本与气泡文本双轨；投递中止由 session.dispatchAborted 收敛 pending。
  deps.xagent?.onParentUserTurn(meta.id);
  void sessions
    .prompt(meta.id, engineText, attachmentPaths.length ? attachmentPaths : undefined, effort, messageId, 'user', {
      displayText: text,
      ...(selections.length ? { selections } : {}),
    })
    .then((delivery) => {
      if (!delivery.delivered) {
        log.warn(SCOPE, 'remote send dispatch aborted before reaching engine', {
          sessionId: meta.id,
          messageId,
          reason: delivery.reason,
          persisted: delivery.persisted,
          phase: delivery.phase,
        });
      }
    })
    .catch((err) => {
      log.error(SCOPE, 'remote send dispatch failed', { sessionId: meta.id, messageId }, err instanceof Error ? err : undefined);
    });
  log.info(SCOPE, 'session send accepted', { sessionId: meta.id, chars: text.length, attachments: attachmentPaths.length });

  const result = { accepted: true as const, messageId };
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
  const meta = requireRemoteSession(sessions, params.sessionId);
  const objective = str(params.text, 'text', MAX_SEND_TEXT_CHARS);
  const goalSelections = ingestSelections(deps, params.selections, meta);
  if (!objective.trim() && !goalSelections.length) throw new RemoteError(-32602, 'invalid_params: text');
  const nonce = str(params.nonce, 'nonce', 64);
  if (!NONCE_RE.test(nonce)) throw new RemoteError(-32602, 'invalid_params: nonce');
  // 中途替换能力（goalLiveEdit，codex 线程级元数据与回合正交）：busy 也放行
  // 直发 —— 这是「替换原 goal 继续任务」而非排队等新 goal。不支持的引擎维持
  // 4009（手机转排队，回合结束后按 goal 补发）。投递在途/回退中仍一律拦截。
  const liveEdit = meta.capabilities?.goalLiveEdit ?? engineSupportsGoalLiveEdit(meta.engine);
  if (!liveEdit && (meta.status === 'running' || meta.status === 'awaiting')) {
    throw new RemoteError(4009, 'busy');
  }
  if (sessions.isDispatching(meta.id) || sessions.isUndoing(meta.id)) throw new RemoteError(4009, 'busy');
  const key = `${ctx.deviceId}|${meta.id}|${nonce}`;
  const existing = goalInFlight.get(key);
  if (existing) return existing.promise;
  const goalFileRefPaths = ingestFileAttachments(deps, meta, params.fileAttachments);
  const attachmentPaths = [
    ...(await ingestAttachments(deps, meta.id, params.attachments, sessionAttachmentLimits(meta.engine))),
    ...goalFileRefPaths,
  ];
  const engineObjective = (goalSelections.length ? serializeSelections(goalSelections) : '') + objective;
  const promise = (async (): Promise<{ accepted: true; messageId: string }> => {
    const messageId = randomUUID();
    autoTitleRemote(deps, meta.id, objective, goalFileRefPaths, goalSelections);
    sessions.announceUser(
      meta.id,
      objective,
      attachmentPaths.length ? attachmentPaths : undefined,
      messageId,
      { sentAsGoal: true, ...(goalSelections.length ? { selections: goalSelections } : {}) },
    );
    try {
      await sessions.setGoal(
        meta.id,
        engineObjective,
        attachmentPaths.length ? attachmentPaths : undefined,
        messageId,
        undefined,
        undefined,
        goalSelections.length ? { selections: goalSelections, displayText: objective } : undefined,
      );
      deps.xagent?.onParentUserTurn(meta.id);
    } catch (err) {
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

/** 引擎目录 → runtime 兜底表（RemoteService.buildRuntimeView 消费）：思考档位与模型展示名。 */
export async function remoteHydrateEngineCatalog(deps: RpcDeps, meta: SessionMeta): Promise<void> {
  try {
    const snap = await loadEngineConfigsSnap(false, deps.settings);
    type HydratedCatalog = {
      efforts?: string[];
      defaultEffort?: string;
      catalog?: ReadonlyArray<{ slug: string; displayName?: string }>;
    };
    const hydrateFromRuntimeCatalog = async (
      fetchCat: (() => Promise<{ error?: string; models: ReadonlyArray<{ slug: string; displayName?: string }> }>) | undefined,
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
        const models = snap.codex.catalogModels;
        const entry = models?.find((m) => m.slug === meta.modelId);
        const efforts = entry?.efforts ?? CODEX_FALLBACK_EFFORTS;
        const defaultEffort = [snap.codex.reasoningEffort, entry?.defaultEffort, 'medium'].find((e) => e && efforts?.includes(e)) ?? efforts[efforts.length - 1];
        return { efforts, defaultEffort, ...(models ? { catalog: models } : {}) };
      },
      'kimi-catalog': async () => {
        const entries = await deps.sessions.kimiCatalog().catch(() => []);
        const entry = entries.find((m) => m.model === meta.modelId);
        const cfg = snap.kimi.providers
          .flatMap((p) => p.models)
          .find((m) => m.model === meta.modelId || m.alias === meta.modelId);
        const efforts = entry?.efforts ?? cfg?.efforts;
        const defaultEffort = entry?.defaultEffort ?? cfg?.defaultEffort;
        let catalog: ReadonlyArray<{ slug: string; displayName?: string }> | undefined;
        // alias guard（与桌面 @shared/engineModelCatalog 的 kimi 分支同判据，契约 260 双端同构）
        if (entries.length) {
          const cfgs = snap.kimi.providers.flatMap((p) => p.models);
          catalog = entries
            .map((m) => ({ slug: m.model, displayName: m.displayName }))
            .filter((e) => {
              if (!e.displayName) return true;
              const matched = cfgs.find((c) => c.alias === e.slug);
              return matched?.model !== e.displayName;
            });
          const providers: Record<string, string> = {};
          for (const m of entries) if (m.provider) providers[m.model] = m.provider;
          if (Object.keys(providers).length) deps.service.setModelProviders('kimi', providers);
        }
        return { efforts, defaultEffort, catalog };
      },
      'claude-aliases': async () => ({ efforts: CLAUDE_EFFORTS, defaultEffort: 'max' }),
      'omp-catalog': async () => hydrateFromRuntimeCatalog(() => fetchOmpCatalogCached()),
      'pi-probe': async () => {
        const settled = snap.pi?.installed
          ? await settleSegment(
              warmPiCatalog({ explicitPath: deps.settings.get().piCliPath, force: false }).then(piCatalogSnapshotFromProbe),
              PI_CATALOG_BUDGET_MS,
              'pi',
            )
          : null;
        if (settled?.error && settled.models.length === 0) {
          const info = await deps.sessions.engineEffortsFor(meta.engine, meta.modelId);
          return { efforts: info?.efforts, defaultEffort: info?.defaultEffort };
        }
        const identity = settled?.cliIdentity || undefined;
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
          settleSegment,
          (modelId, catalogKey) => deps.sessions.engineEffortsFor(meta.engine, modelId, catalogKey),
        ),
      'opencode-catalog': () => hydrateFromRuntimeCatalog(deps.opencodeHost ? () => deps.opencodeHost!.getCatalog(false) : undefined),
      'dsh-catalog': () => hydrateFromRuntimeCatalog(deps.dshCatalog ? () => deps.dshCatalog!.get(false) : undefined),
    };
    const source = ENGINE_MANIFESTS[meta.engine].modelCatalogSource;
    const { efforts, defaultEffort, catalog } = await hydrators[source]();
    if (efforts?.length) deps.service.setThinkingFallback(meta.engine, meta.modelId, efforts, defaultEffort);
    if (catalog) {
      deps.service.setModelLabels(meta.engine, modelLabelsFrom(catalog));
      deps.service.setModelFallback(meta.engine, catalog.map((m) => m.slug));
    }
  } catch {
    /* 目录探测失败静默（codex/claude/omp 仍有 buildRuntimeView 静态兜底） */
  }
}

async function remoteSessionCreate(
  host: RpcSessionRouteHost,
  params: Record<string, unknown>,
): Promise<{ sessionId: string; session: SessionSummary }> {
  const { deps } = host;
  const engineId = coerceEngineId(str(params.engineId, 'engineId', 64));
  const engines = await host.engineList(false);
  const info = engines.find((e) => e.id === engineId);
  if (!info || !info.available) throw new RemoteError(-32602, 'engine_unavailable');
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
    if (err instanceof WorktreeError) {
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
  const cap = subagentCapability(meta.engine);
  if (cap?.scope === 'global') {
    throw new RemoteError(-32602, `invalid_params: ${meta.engine} subagent models are engine-wide`);
  }
  const slug = str(params.slug, 'slug', 64);
  const model = str(params.model, 'model', 256);
  await sessions.setSubagentModel(meta.id, meta.engine, slug, model);
  host.pushRuntime(meta.id);
  if (meta.sidechat && !cap?.hotApply) return {};
  const applyStatus = sessions.subagentApplyStatusSnapshot().find((s) => s.engine === meta.engine);
  return {
    ...(applyStatus ? { applyStatus } : {}),
    sessionPending: sessions.subagentApplyPendingFor(meta.engine, meta.id),
  };
}

export function createSessionRoutes(getHost: () => RpcSessionRouteHost): RpcRouteTable {
  const dispatchXAgent = (method: string) => (params: Record<string, unknown>) => {
    const { deps } = getHost();
    return dispatchXAgentRpc(method, params, {
      xagent: deps.xagent,
      requireSession: (id) => requireRemoteSession(deps.sessions, id),
    });
  };

  return defineRpcRoutes({
    'session.list': () => sessionReadHandlers.sessionList(getHost().sessionReadHost()),
    'session.listArchived': () => sessionReadHandlers.sessionListArchived(getHost().sessionReadHost()),
    'session.digests': () => sessionReadHandlers.sessionDigests(getHost().sessionReadHost()),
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
    'session.getQueued': (params) => sessionControlHandlers.sessionGetQueued(getHost().sessionControlHost(), params),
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
    'session.swarmSnapshot': (params) => sessionControlHandlers.sessionSwarmSnapshot(getHost().sessionControlHost(), params),
    'session.swarmBoard': (params) => sessionControlHandlers.sessionSwarmBoard(getHost().sessionControlHost(), params),
    'session.setTower': (params) => sessionControlHandlers.sessionSetTower(getHost().sessionControlHost(), params),
    'session.towerInbox': (params) => sessionControlHandlers.sessionTowerInbox(getHost().sessionControlHost(), params),
    'session.towerSnapshot': (params) => sessionControlHandlers.sessionTowerSnapshot(getHost().sessionControlHost(), params),
    'session.fork': (params) => sessionControlHandlers.sessionFork(getHost().sessionControlHost(), params),
    'session.forkToEngine': (params) => sessionControlHandlers.sessionForkToEngine(getHost().sessionControlHost(), params),
    'session.engineSwitchPlan': (params) => sessionControlHandlers.sessionEngineSwitchPlan(getHost().sessionControlHost(), params),
    'sidechat.open': (params) => sessionControlHandlers.sidechatOpen(getHost().sessionControlHost(), params),
    'sidechat.close': (params) => getHost().sidechatClose(params),
    'approval.respond': (params) => sessionControlHandlers.approvalRespond(getHost().sessionControlHost(), params),
    'xagent.tasks': dispatchXAgent('xagent.tasks'),
    'xagent.dispatchReturn': dispatchXAgent('xagent.dispatchReturn'),
    'xagent.cancel': dispatchXAgent('xagent.cancel'),
    'xagent.composerPresence': dispatchXAgent('xagent.composerPresence'),
  });
}
