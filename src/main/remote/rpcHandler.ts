/**
 * RpcHandler — 远程 RPC 方法字典分发与会话生命周期应用服务委派门面（docs/远程控制实施规格.md §3.4/§3.5/§4.4）。
 *
 * 路由字典按领域切片至 `rpcSessionRoutes / rpcRaceRoutes / rpcWorktreeRoutes /
 * rpcEngineRoutes / rpcCronSkillRoutes / rpcSystemRoutes`，`handle()` 仅做 O(1) 字典查找与分发。
 */
import { join } from 'node:path';
import { app } from 'electron';
import { type AppSettings, type SessionMeta, type SubagentApplyStatus } from '@shared/types';
import { hiddenModelsChanged, isRemoteEventVisible, type EngineInfo, type PublicSettings, type RemoteCronTask, type RemoteEngineSettingsCatalog } from '@shared/remote';
import { DSH_CATALOG_BUDGET_MS, OPENCODE_CATALOG_BUDGET_MS, PI_CATALOG_BUDGET_MS, getEngineSettingsCatalog, invalidateEngineSettingsCatalog, isEngineAvailable, listAvailableEngines } from '../engine/engineCatalogFacade';
import { isSessionArchiveBlocked, indexRacesByHost, summarizeHostRaces } from '@shared/sessionActivity';
import { log } from '../log/logger';
import { createDomainEventBus, type DomainEventBus } from '../app/domainEventBus';
import { assertHarnessRpcAllowed, beginHarnessIpc, endHarnessIpc, trackHarnessRpcResult } from '../devHarness/isolationPolicy';
import { createApplicationServices, type ApplicationServices } from '../composition/application';
import { sanitizeCronAgentPreset } from '../cron/CronService';
import { normalizeCronHandover } from '../cron/cronHandover';
import { actCronRail, attachCronRail } from '../cron/rail';
import { trustService } from '../trust/trustService';
import { warmAntigravityAccountCatalog } from './antigravityAccounts';
import { RemoteError } from './deviceRegistry';
import { sanitizeRemotePublicPatch } from './rpcSettingsPatch';
import { createCronSkillRoutes } from './rpcCronSkillRoutes';
import { createEngineRoutes } from './rpcEngineRoutes';
import { createRaceRoutes } from './rpcRaceRoutes';
import type { RpcRouteTable } from './rpcRoutes';
import {
  createSessionRoutes,
  remoteHydrateEngineCatalog,
  type RpcSessionRouteHost,
} from './rpcSessionRoutes';
import { createArchiveDeleteFlowRoutes } from './rpcArchiveDeleteFlow';
import { createPromptRoutes } from './rpcPromptRoutes';
import { createSessionLinkRoutes } from './rpcSessionLinkRoutes';
import { createSystemRoutes } from './rpcSystemRoutes';
import { createWorktreeRoutes } from './rpcWorktreeRoutes';
import {
  SCOPE,
  ingestFileAttachments,
  requireArchivedRemoteSession,
  requireRemoteSession,
  str,
  type RpcCtx,
  type RpcDeps,
} from './rpcShared';
import { toPublicSettings } from './settingsProjection';
import * as cronSkillHandlers from './rpcCronSkillHandlers';
import * as deviceHandlers from './rpcDeviceHandlers';
import * as raceHandlers from './rpcRaceHandlers';
import * as sessionControlHandlers from './rpcSessionControlHandlers';
import * as sessionReadHandlers from './rpcSessionReadHandlers';
import * as worktreeFsHandlers from './rpcWorktreeFsHandlers';

export {
  MAX_APPROVAL_NOTE_CHARS,
  MAX_SEND_TEXT_CHARS,
  REMOTE_TERMINAL_PREFIX,
  remoteTerminalKey,
  type RpcCtx,
  type RpcDeps,
} from './rpcShared';
export { sanitizeRemotePublicPatch } from './rpcSettingsPatch';
export { DSH_CATALOG_BUDGET_MS, OPENCODE_CATALOG_BUDGET_MS, PI_CATALOG_BUDGET_MS, invalidateEngineSettingsCatalog };

export class RpcHandler {
  private readonly routes: RpcRouteTable;

  constructor(private readonly deps: RpcDeps) {
    this.routes = {
      ...createRaceRoutes(() => this.raceHost()),
      ...createWorktreeRoutes(() => this.worktreeFsHost()),
      ...createEngineRoutes({
        deps: this.deps,
        deviceHost: () => this.deviceHost(),
        engineList: (f) => this.engineList(f),
        engineSettingsCatalog: (f, c, r, engines) => this.engineSettingsCatalog(f, c, r, engines),
      }),
      ...createCronSkillRoutes(() => this.cronSkillHost()),
      ...createSystemRoutes({
        deps: this.deps,
        deviceHost: () => this.deviceHost(),
        publicSettings: () => this.publicSettings(),
        subagentApplyStatus: () => this.subagentApplyStatus(),
        updateSettings: (p) => this.updateSettings(p),
      }),
      ...createSessionRoutes(() => this.sessionRouteHost()),
      ...createArchiveDeleteFlowRoutes(() => ({ apps: this.applications() })),
      ...createSessionLinkRoutes(() => ({
        apps: this.applications(),
        deps: this.deps,
        requireSession: (sid) => requireRemoteSession(this.deps.sessions, sid),
      })),
      ...createPromptRoutes(() => ({
        apps: this.applications(),
      })),
    };
  }

  /** 缺省 application 的兜底实例（仍走 composition 唯一工厂，懒建一次）。 */
  private fallbackApplications?: ApplicationServices;

  /** 本地领域事件总线（独立构造未接入主进程全局总线时懒建并桥接 settings.changed）。 */
  private localDomainBus?: DomainEventBus;

  private domainEvents(): DomainEventBus {
    if (this.deps.domainEvents) return this.deps.domainEvents;
    if (!this.localDomainBus) {
      const bus = createDomainEventBus();
      bus.on('settings.changed', ({ next, before }) => {
        if (this.deps.managedSettingsBroadcast) return;
        if (before) this.applyHiddenModelsSideEffects(before, next);
        this.deps.onSettingsChanged?.(next);
        this.deps.service.push('settings.updated', toPublicSettings(next));
      });
      this.localDomainBus = bus;
    }
    return this.localDomainBus;
  }

  /** 应用服务入口：显式注入优先，缺省回落到同一工厂的兜底实例。 */
  private applications(): ApplicationServices {
    if (this.deps.application) return this.deps.application;
    return (this.fallbackApplications ??= createApplicationServices({
      settings: this.deps.settings,
      sessions: this.deps.sessions,
      cron: this.deps.cron,
      ...(this.deps.race ? { race: this.deps.race } : {}),
      notifications: this.deps.notifications,
      domainEvents: this.domainEvents(),
      skillService: this.deps.skillService,
      managedSkillsRoot: () => join(app.getPath('userData'), 'skills'),
      directUsage: this.deps.directUsage,
      xagent: this.deps.xagent,
      cronAttachRail: (meta, parentId) => (this.deps.cron ? attachCronRail(this.deps.sessions, this.deps.cron, meta, parentId) : meta),
      cronHelpers: {
        actRail: actCronRail,
        sanitizeAgentPreset: sanitizeCronAgentPreset,
        normalizeHandover: normalizeCronHandover,
      },
      trust: trustService,
    }));
  }

  /** engine.listAvailable 数据源（remoteService 转发用，委托 engineCatalogFacade）。 */
  async engineList(force: boolean): Promise<EngineInfo[]> {
    return listAvailableEngines(force, this.deps.settings);
  }

  /** 单引擎可用性查询（避免远端 session.create / forkToEngine 触发全 8 引擎探测）。 */
  async engineAvailable(engine: import('@shared/types').EngineId, force: boolean): Promise<boolean> {
    return isEngineAvailable(engine, force, this.deps.settings);
  }

  /** engine.settingsCatalog — 手机端引擎设置页的模型/思考深度目录（委托 engineCatalogFacade）。 */
  async engineSettingsCatalog(
    force: boolean,
    ctx?: RpcCtx,
    refresh = false,
    engines?: import('@shared/types').EngineId[],
  ): Promise<RemoteEngineSettingsCatalog> {
    return getEngineSettingsCatalog(
      {
        settings: this.deps.settings,
        opencodeHost: this.deps.opencodeHost,
        dshCatalog: this.deps.dshCatalog,
        ...(typeof this.deps.sessions.kimiCatalog === 'function'
          ? { kimiCatalog: (force = false) => this.deps.sessions.kimiCatalog(force, true, false) }
          : {}),
        ...(typeof this.deps.sessions.kimiCatalogSnapshot === 'function'
          ? {
              kimiCatalogSnapshot: (force = false) => this.deps.sessions.kimiCatalogSnapshot(force, false),
              kimiCatalogRevision: () => this.deps.sessions.kimiCatalogRevision(),
            }
          : {}),
        warmAntigravity: warmAntigravityAccountCatalog,
        onOcProviderNames: (names) => this.deps.service.setModelProviderNames('opencode', names),
      },
      {
        force,
        refresh,
        ...(engines !== undefined ? { engines } : {}),
        onDiag: ctx ? (diag) => { ctx.diag = diag; } : undefined,
      },
    );
  }

  async handle(method: string, params: Record<string, unknown>, ctx: RpcCtx): Promise<unknown> {
    beginHarnessIpc();
    try {
      const sanitizedSettingsPatch =
        method === 'settings.update' ? sanitizeRemotePublicPatch(params, this.deps.settings.get()) : undefined;
      assertHarnessRpcAllowed(method, params, { sanitizedSettingsPatch });
      const route = this.routes[method];
      if (!route) throw new RemoteError(-32601, 'method_not_found');
      const result = await route(params, ctx);
      trackHarnessRpcResult(method, result);
      return result;
    } finally {
      endHarnessIpc();
    }
  }

  /** 摘要缓存：key = `${sessionId}`，值带消息签名 + status/interrupted + 预读 usedTokens（防二次命中重开同步 getMessages）。 */
  private digestCache = new Map<string, sessionReadHandlers.SessionDigestCacheEntry>();

  /** 远端发起中的压缩会话：防重入。 */
  private readonly compactingSessions = new Set<string>();

  private publicSettings(): PublicSettings {
    return toPublicSettings(this.deps.settings.get());
  }

  /** subagent.getApplyStatus — 子代理配置生效进度的全量快照。 */
  private subagentApplyStatus(): { statuses: SubagentApplyStatus[] } {
    return { statuses: this.applications().subagentRole.applyStatusSnapshot() };
  }

  /** settings.update — 手机端修改公开设置。只接受 PublicSettings 白名单字段。 */
  private updateSettings(params: Record<string, unknown>): PublicSettings {
    const current = this.deps.settings.get();
    const sanitized = sanitizeRemotePublicPatch(params, current);
    if (!sanitized) throw new RemoteError(-32602, 'invalid_params');
    const { before, next } = this.applications().settings.update(sanitized);
    if (!this.deps.managedSettingsBroadcast) {
      this.domainEvents().emit({ type: 'settings.changed', next, before });
    }
    return toPublicSettings(next);
  }

  /** 模型展示黑名单变更后的副作用（手机 RPC `settings.update` 与桌面 `IPC.settingsSet` 共用）。 */
  applyHiddenModelsSideEffects(before: AppSettings | undefined, next: AppSettings): void {
    if (!before) return;
    if (!hiddenModelsChanged(before, next)) return;
    invalidateEngineSettingsCatalog();
    for (const meta of this.deps.sessions.list()) {
      if (isRemoteEventVisible(meta)) this.deps.service.pushRuntimeFor(meta.id);
    }
  }

  /** session.setArchived — 手机端左滑归档与撤销还原。
   *  archived=true 时 busy 拦截同桌面 chatStore.archiveSession 口径：starting/running、
   *  发送在途（dispatching/undoing/compacting）、宿主名下有进行中赛马 → 4009，手机端提示后
   *  卡片弹回不归档。archived=false 时支持对已归档会话执行还原撤销。
   *  成功后 touch→persistMetas→onMetasChanged 链路自动推 session.listChanged 对账。 */
  private sessionSetArchived(params: Record<string, unknown>): Record<string, never> {
    const sessions = this.deps.sessions;
    const archived = params.archived !== undefined ? Boolean(params.archived) : true;
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
    if (!sessionId) throw new RemoteError(-32602, 'invalid_params');
    const meta = archived
      ? requireRemoteSession(sessions, sessionId)
      : sessions.list().find((s) => s.id === sessionId && !s.sidechat && !s.raceId);
    if (!meta) throw new RemoteError(4004, 'session not found');
    if (archived) {
      if (meta.locked) throw new RemoteError(4011, 'locked');
      const raceActive = this.deps.race
        ? summarizeHostRaces(indexRacesByHost(this.deps.race.viewModels({ includeBodies: false })).get(meta.id)).active
        : false;
      const sidechatActive = sessions.list().some(
        (b) =>
          b.sidechat &&
          b.parentId === meta.id &&
          isSessionArchiveBlocked({
            status: b.status,
            dispatching: sessions.isDispatching(b.id),
            undoing: sessions.isUndoing(b.id),
            compacting: this.compactingSessions.has(b.id) || sessions.isCompacting(b.id),
          }),
      );
      const blocked = isSessionArchiveBlocked({
        status: meta.status,
        dispatching: sessions.isDispatching(meta.id),
        undoing: sessions.isUndoing(meta.id),
        compacting: this.compactingSessions.has(meta.id) || sessions.isCompacting(meta.id),
        raceActive,
        sidechatActive,
      });
      if (blocked) throw new RemoteError(4009, 'busy');
    }
    this.applications().sessionLifecycle.archive(meta.id, archived);
    log.info(SCOPE, archived ? 'session archived via remote' : 'session unarchived via remote', { sessionId: meta.id });
    return {};
  }

  /** session.delete — 手机归档页彻底删除（只允许已归档普通会话）。 */
  private async sessionDelete(params: Record<string, unknown>): Promise<Record<string, never>> {
    const meta = requireArchivedRemoteSession(this.deps.sessions, params.sessionId);
    await this.applications().sessionLifecycle.delete(meta.id);
    log.info(SCOPE, 'session deleted via remote', { sessionId: meta.id });
    return {};
  }

  /** sidechat.close — 删除分支会话（阅后即焚，同桌面关 tab 语义）。
   *  只放行 sidechat 会话：普通会话的删除能力不开放给手机。
   *  级联与桌面/手机普通删除共用同一应用服务（通知→定时任务→赛马标记→会话本体），
   *  避免阅后即焚分支漏清绑定任务/后台挂起标记。 */
  private async sidechatClose(params: Record<string, unknown>): Promise<Record<string, never>> {
    const sessions = this.deps.sessions;
    const sessionId = str(params.sessionId, 'sessionId', 128);
    const meta = sessions.list().find((s) => s.id === sessionId);
    if (!meta || !meta.sidechat) throw new RemoteError(4004, 'session not found');
    await this.applications().sessionLifecycle.delete(meta.id);
    log.info(SCOPE, 'sidechat closed via remote', { sessionId: meta.id });
    return {};
  }

  private pushRuntime(sessionId: string): void {
    this.deps.service.pushRuntimeFor(sessionId);
  }

  private sessionRouteHost(): RpcSessionRouteHost {
    const self = this;
    return {
      deps: this.deps,
      get apps() {
        return self.applications();
      },
      sessionReadHost: () => this.sessionReadHost(),
      sessionControlHost: () => this.sessionControlHost(),
      engineList: (f) => this.engineList(f),
      engineAvailable: (e, f) => this.engineAvailable(e, f),
      pushRuntime: (id) => this.pushRuntime(id),
      sessionSetArchived: (p) => this.sessionSetArchived(p),
      sessionDelete: (p) => this.sessionDelete(p),
      sidechatClose: (p) => this.sidechatClose(p),
    };
  }

  private raceHost(): raceHandlers.RpcRaceHost {
    const self = this;
    return {
      deps: this.deps,
      get apps() {
        return self.applications();
      },
    };
  }

  private worktreeFsHost(): worktreeFsHandlers.RpcWorktreeFsHost {
    const self = this;
    return {
      deps: this.deps,
      get apps() {
        return self.applications();
      },
    };
  }

  private deviceHost(): deviceHandlers.RpcDeviceHost {
    return { deps: this.deps };
  }

  private cronSkillHost(): cronSkillHandlers.RpcCronSkillHost {
    const self = this;
    return {
      deps: this.deps,
      get apps() {
        return self.applications();
      },
    };
  }

  private sessionReadHost(): sessionReadHandlers.RpcSessionReadHost {
    return {
      deps: this.deps,
      digestCache: this.digestCache,
      compactingSessions: this.compactingSessions,
      hydrateEngineCatalog: (m) => remoteHydrateEngineCatalog(this.deps, m).then(() => undefined),
    };
  }

  private sessionControlHost(): sessionControlHandlers.RpcSessionControlHost {
    const self = this;
    return {
      deps: this.deps,
      get apps() {
        return self.applications();
      },
      compactingSessions: this.compactingSessions,
      engineList: (f) => this.engineList(f),
      engineAvailable: (e, f) => this.engineAvailable(e, f),
      hydrateEngineCatalog: (m) => remoteHydrateEngineCatalog(this.deps, m),
      pushRuntime: (id) => this.pushRuntime(id),
    };
  }

  /** 定时任务推送与部分测试直调入口的薄委托。 */
  pushCronUpdated(): RemoteCronTask[] {
    return cronSkillHandlers.pushCronUpdated(this.cronSkillHost());
  }

  pushCronRunsUpdated(): void {
    cronSkillHandlers.pushCronRunsUpdated(this.cronSkillHost());
  }

  private ingestFileAttachments(meta: SessionMeta, raw: unknown): string[] {
    return ingestFileAttachments(this.deps, meta, raw);
  }
  private slashList(params: Record<string, unknown>) {
    return cronSkillHandlers.slashList(this.cronSkillHost(), params);
  }
  private fsResolve(params: Record<string, unknown>) {
    return worktreeFsHandlers.fsResolve(this.worktreeFsHost(), params);
  }
  private fsRead(params: Record<string, unknown>) {
    return worktreeFsHandlers.fsRead(this.worktreeFsHost(), params);
  }
  private fsWrite(params: Record<string, unknown>) {
    return worktreeFsHandlers.fsWrite(this.worktreeFsHost(), params);
  }
  private fsExists(params: Record<string, unknown>) {
    return worktreeFsHandlers.fsExists(this.worktreeFsHost(), params);
  }
  private fsGitBase(params: Record<string, unknown>) {
    return worktreeFsHandlers.fsGitBase(this.worktreeFsHost(), params);
  }
  private fsTree(params: Record<string, unknown>) {
    return worktreeFsHandlers.fsTree(this.worktreeFsHost(), params);
  }
  private sessionMessageBody(params: Record<string, unknown>) {
    return sessionReadHandlers.sessionMessageBody(this.sessionReadHost(), params);
  }
  private raceCreate(params: Record<string, unknown>) {
    return raceHandlers.raceCreate(this.raceHost(), params);
  }
  private raceMessages(params: Record<string, unknown>) {
    return raceHandlers.raceMessages(this.raceHost(), params);
  }
  private raceMessageBody(params: Record<string, unknown>) {
    return raceHandlers.raceMessageBody(this.raceHost(), params);
  }
  private raceWorkflowTranscript(params: Record<string, unknown>) {
    return raceHandlers.raceWorkflowTranscript(this.raceHost(), params);
  }
  private raceArtifact(params: Record<string, unknown>) {
    return raceHandlers.raceArtifact(this.raceHost(), params);
  }
  private raceStopRole(params: Record<string, unknown>) {
    return raceHandlers.raceStopRole(this.raceHost(), params);
  }
  private raceUpdateRole(params: Record<string, unknown>) {
    return raceHandlers.raceUpdateRole(this.raceHost(), params);
  }
}
