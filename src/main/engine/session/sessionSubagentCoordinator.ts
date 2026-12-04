import type {
  AppSettings,
  EngineEvent,
  EngineId,
  PermissionMode,
  ResolvedSubagentDef,
  SessionMeta,
  SubagentApplyStatus,
  UnifiedMessage,
} from '@shared/types';
import { ENGINE_LABELS, planModeSupported } from '@shared/types';
import { isPermissionModeSupported, permissionModesFor } from '@shared/permissionModes';
import type { SessionPolicy } from '@shared/sessionPolicy';
import {
  SUBAGENT_CAPABLE_ENGINES,
  isValidSubagentModel,
  subagentCapability,
} from '@shared/subagentCapabilities';
import { mergedSubagentRoles } from '@shared/subagentPresets';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import { AskFreeTextUnsupportedError } from '../askFreeTextError';
import {
  asEffortSyncable,
  asSessionLifecycleFacet,
  asSubagentConfigurable,
  type FacetedEngineAdapter,
  type PermissionAnswerOutcome,
} from '../EngineAdapter';
import type { EngineCliUpdateBlocker } from '../engineCliUpdate';
import { cliUpdateBlockersOf, type CliUpdateBusyFacts } from '../cliUpdateBusyGate';
import type { MessageStore } from '../messageStore';
import { persistAskUserAnswer } from './askUserPatch';
import type { LiveSession } from './sessionTypes';

export interface SubagentHost {
  readonly sessions: Map<string, LiveSession>;
  readonly settings: { get: () => AppSettings };
  readonly messageStore: Pick<MessageStore, 'patch'>;
  readonly subagentApplyPending: Map<EngineId, Set<string>>;
  readonly sharedSubagentApplyPending: Set<EngineId>;
  readonly subagentEvidence: Map<EngineId, 'ack' | 'assumed'>;
  readonly turnOpen: Set<string>;
  readonly dispatchingCount: Map<string, number>;
  readonly pendingDispatchAborts: Map<string, Set<AbortController>>;
  readonly undoingSessions: Set<string>;
  readonly goalStatus: Map<string, string>;
  require: (sessionId: string) => LiveSession;
  getMessages: (sessionId: string) => UnifiedMessage[];
  hasSteerPending: (sessionId: string) => boolean;
  policyOf: (meta: Pick<SessionMeta, 'raceId' | 'sidechat'>) => SessionPolicy;
  canSuspendAdapter: (s: LiveSession) => boolean;
  suspendAdapter: (s: LiveSession, reason: string) => void;
  ensureRuntime: (s: LiveSession) => Promise<void>;
  flushBackgroundUsage: (sessionId: string, adapterOverride?: FacetedEngineAdapter) => void;
  markRetiredEpoch: (s: LiveSession, epoch?: number) => void;
  bumpAdapterEpoch: (s: LiveSession) => number;
  forward: (sessionId: string, event: EngineEvent) => void;
  persistMetas: () => void;
  knownModelsFor: (sessionId: string) => { current: string; available: string[] } | undefined;
  noteRuntimeSnap: (
    sessionId: string,
    patch: { models?: { current: string; available: string[] } },
  ) => void;
  syncContextWindowForModel: (sessionId: string, modelId: string) => void;
  getPermissionInterceptor: () => ((requestId: string, optionId?: string) => boolean) | undefined;
  dispatchPermissionRoute?: (requestId: string, optionId?: string | string[], note?: string) => boolean;
  resetEngineBgTasks?: (s: LiveSession) => void;
  emitSubagentApplyStatus: (status: SubagentApplyStatus) => void;
  getOnEngineIdleForCliUpdate: () => ((engine: EngineId) => void) | undefined;
  listEngineIds: () => readonly EngineId[];
  attachHostConfigProviders: (
    getSettings: () => AppSettings,
    onApplyChange: (engine: EngineId) => void,
  ) => void;
  restartSharedHostForSubagents: (engine: EngineId) => 'restarted' | 'external-adopted' | undefined;
  subagentApplyDegradedReason: (engine: EngineId) => 'external' | 'residual' | undefined;
  externalEngineRunning: (engine: EngineId) => boolean;
  stopSharedHostSync: (engine: EngineId) => void;
  resolveSubagentDefsForMeta: (meta: SessionMeta, settings: AppSettings) => ResolvedSubagentDef[];
}

/** 子代理生效状态机、模型/权限设置与 CLI 升级热停协调器。 */
export class SessionSubagentCoordinator {
  private desiredModelSeq = 0;
  private readonly desiredModelTokens = new Map<string, number>();

  constructor(private readonly host: SubagentHost) {}

  attachHostConfigProviders(): void {
    this.host.attachHostConfigProviders(
      () => this.host.settings.get(),
      (engine) => this.notifySubagentApply(engine),
    );
  }

  recordSubagentApplyEvidence(engine: EngineId, evidence: 'ack' | 'assumed'): void {
    if (this.host.subagentEvidence.get(engine) !== evidence) {
      this.host.subagentEvidence.set(engine, evidence);
      this.notifySubagentApply(engine);
    }
  }

  markSubagentApplyPending(engine: EngineId, onlySessionId?: string): void {
    const cap = subagentCapability(engine);
    if (!cap || cap.hotApply) return;
    if (cap.scope === 'global') {
      this.host.sharedSubagentApplyPending.add(engine);
      this.flushSharedSubagentApply(engine);
      return;
    }
    let set = this.host.subagentApplyPending.get(engine);
    if (!set) {
      set = new Set();
      this.host.subagentApplyPending.set(engine, set);
    }
    for (const [id, s] of this.host.sessions) {
      if (s.meta.engine !== engine) continue;
      if (!this.host.policyOf(s.meta).suspendable) continue;
      if (onlySessionId && id !== onlySessionId) continue;
      set.add(id);
    }
    this.flushSubagentApplyPending(engine);
  }

  engineFullyIdle(engine: EngineId): boolean {
    return this.engineBusySessions(engine) === 0;
  }

  engineBusySessions(engine: EngineId): number {
    let busy = 0;
    for (const s of this.host.sessions.values()) {
      if (s.meta.engine !== engine) continue;
      if (s.meta.status === 'closed') continue;
      if (s.starting || s.meta.status === 'starting') {
        busy++;
        continue;
      }
      if (s.adapter && !this.host.canSuspendAdapter(s)) busy++;
    }
    return busy;
  }

  flushSharedSubagentApply(engine: EngineId): void {
    if (!this.host.sharedSubagentApplyPending.has(engine)) return;
    if (!this.engineFullyIdle(engine)) {
      this.notifySubagentApply(engine);
      return;
    }
    this.host.sharedSubagentApplyPending.delete(engine);
    try {
      const outcome = this.host.restartSharedHostForSubagents(engine);
      if (outcome === 'external-adopted') {
        log.warn('session', 'shared subagent config not applied (external host adopted)', { engine });
        this.notifySubagentApply(engine);
        return;
      }
    } catch (err) {
      log.warn('session', 'shared engine restart for subagent config failed', { engine }, err);
    }
    log.info('session', 'shared engine restarted for subagent config', { engine });
    this.notifySubagentApply(engine);
  }

  flushSubagentApplyPending(engine: EngineId): void {
    const set = this.host.subagentApplyPending.get(engine);
    if (!set) return;
    for (const id of [...set]) {
      const s = this.host.sessions.get(id);
      if (!s) {
        set.delete(id);
        continue;
      }
      if (!s.adapter || s.meta.status === 'closed') {
        set.delete(id);
        continue;
      }
      if (!this.host.canSuspendAdapter(s)) continue;
      this.host.suspendAdapter(s, 'subagent-config-change');
      set.delete(id);
    }
    if (set.size === 0) this.host.subagentApplyPending.delete(engine);
    this.notifySubagentApply(engine);
  }

  subagentApplyDegradedFor(engine: EngineId): 'external' | 'residual' | undefined {
    return this.host.subagentApplyDegradedReason(engine);
  }

  computeSubagentApplyStatus(engine: EngineId): SubagentApplyStatus {
    let pending: number;
    if (subagentCapability(engine)?.scope === 'global') {
      pending = 0;
      if (this.host.sharedSubagentApplyPending.has(engine)) pending = this.engineBusySessions(engine);
    } else {
      pending = this.host.subagentApplyPending.get(engine)?.size ?? 0;
    }
    const evidence = this.host.subagentEvidence.get(engine);
    const degraded = this.subagentApplyDegradedFor(engine);
    return {
      engine,
      pending,
      degraded: degraded !== undefined,
      ...(degraded ? { degradedReason: degraded } : {}),
      ...(evidence ? { evidence } : {}),
    };
  }

  notifySubagentApply(engine: EngineId): void {
    try {
      this.host.emitSubagentApplyStatus(this.computeSubagentApplyStatus(engine));
    } catch (err) {
      log.warn('session', 'subagent apply status push failed', { engine }, err);
    }
  }

  subagentApplyStatusSnapshot(): SubagentApplyStatus[] {
    return SUBAGENT_CAPABLE_ENGINES.map((engine) => this.computeSubagentApplyStatus(engine));
  }

  subagentApplyPendingFor(engine: EngineId, sessionId: string): boolean {
    return this.host.subagentApplyPending.get(engine)?.has(sessionId) === true;
  }

  pushSubagentApplyStatus(): void {
    const degradedNow = this.host
      .listEngineIds()
      .filter((e) => this.subagentApplyDegradedFor(e));
    const engines = new Set<EngineId>([
      ...this.host.subagentApplyPending.keys(),
      ...this.host.sharedSubagentApplyPending,
      ...degradedNow,
      ...this.host.subagentEvidence.keys(),
    ]);
    for (const engine of engines) this.notifySubagentApply(engine);
  }

  flushEngineSubagentApply(engine: EngineId): void {
    if (this.host.sharedSubagentApplyPending.has(engine)) this.flushSharedSubagentApply(engine);
    else this.flushSubagentApplyPending(engine);
    this.host.getOnEngineIdleForCliUpdate()?.(engine);
  }

  pruneSubagentApplyPending(sessionId: string): void {
    for (const [engine, set] of this.host.subagentApplyPending) {
      if (!set.delete(sessionId)) continue;
      if (set.size === 0) this.host.subagentApplyPending.delete(engine);
      this.notifySubagentApply(engine);
    }
  }

  async setModel(sessionId: string, modelId: string): Promise<void> {
    const s = this.host.require(sessionId);
    const prev = s.meta.modelId;
    const token = ++this.desiredModelSeq;
    this.desiredModelTokens.set(sessionId, token);
    s.desiredModel = modelId;
    s.modelFailureCount?.delete(modelId);
    const superseded = (): boolean =>
      this.desiredModelTokens.get(sessionId) !== token || s.desiredModel !== modelId;
    try {
      if (s.starting) {
        let startErr: unknown;
        try {
          await s.starting;
        } catch (err) {
          startErr = err;
        }
        if (superseded()) return;
        if (startErr !== undefined) {
          const staleColdFailure = !s.adapter && s.meta.modelId !== modelId;
          if (!staleColdFailure) throw startErr;
          log.info('session', 'setModel ignored stale startup failure', {
            sessionId,
            from: s.meta.modelId,
            to: modelId,
          });
        }
      }
      if (superseded()) return;
      await s.adapter?.setModel(modelId);
      if (superseded()) return;
      s.meta.modelId = modelId;
    } catch (err) {
      if (superseded()) return;
      s.meta.modelId = prev;
      this.host.persistMetas();
      throw err;
    } finally {
      if (this.desiredModelTokens.get(sessionId) === token) {
        this.desiredModelTokens.delete(sessionId);
        if (s.desiredModel === modelId) s.desiredModel = undefined;
      }
    }
    const knownModels = this.host.knownModelsFor(sessionId);
    this.host.noteRuntimeSnap(sessionId, {
      models: { current: modelId, available: knownModels?.available ?? [] },
    });
    this.host.forward(sessionId, { type: 'session.meta', patch: { modelId } });
    this.host.persistMetas();
    this.host.syncContextWindowForModel(sessionId, modelId);
  }

  async takeoverSession(sessionId: string): Promise<void> {
    const s = this.host.require(sessionId);
    if (s.starting) await s.starting;
    if (!s.adapter) await this.host.ensureRuntime(s);
    const lifecycle = asSessionLifecycleFacet(s.adapter);
    if (!lifecycle?.takeoverSession) {
      throw new Error(L('当前引擎不支持会话接管', 'This engine does not support session takeover'));
    }
    await lifecycle.takeoverSession();
  }

  async reloadSession(sessionId: string): Promise<void> {
    const s = this.host.require(sessionId);
    if (s.starting) await s.starting;
    if (!s.adapter) await this.host.ensureRuntime(s);
    const lifecycle = asSessionLifecycleFacet(s.adapter);
    if (!lifecycle?.reloadSession) {
      throw new Error(L('当前引擎不支持会话重载', 'This engine does not support session reload'));
    }
    await lifecycle.reloadSession();
  }

  async setSubagentModel(sessionId: string, engine: EngineId, slug: string, model: string): Promise<void> {
    const s = this.host.require(sessionId);
    if (subagentCapability(engine)?.scope === 'global') {
      throw new Error(
        L(
          '该引擎的子代理模型为全局作用域，请在设置页修改',
          'This engine uses global subagent models  edit them in Settings',
        ),
      );
    }
    if (s.starting) await s.starting;
    const roles = mergedSubagentRoles(engine, this.host.settings.get().subagentRoles?.[engine]);
    if (!roles.some((r) => r.slug === slug)) {
      throw new Error(L('子代理角色不存在：' + slug, 'Subagent role not found: ' + slug));
    }
    if (!isValidSubagentModel(engine, model)) {
      throw new Error(L('子代理模型不合法：' + model, 'Invalid subagent model: ' + model));
    }
    const prev = s.meta.subagentOverrides?.[engine]?.[slug];
    const engineOverrides = { ...(s.meta.subagentOverrides?.[engine] ?? {}) };
    engineOverrides[slug] = model;
    s.meta.subagentOverrides = { ...(s.meta.subagentOverrides ?? {}), [engine]: engineOverrides };
    this.host.forward(sessionId, {
      type: 'session.meta',
      patch: { subagentOverrides: s.meta.subagentOverrides },
    });
    this.host.persistMetas();
    const defs = this.host.resolveSubagentDefsForMeta(s.meta, this.host.settings.get());
    await asSubagentConfigurable(s.adapter)?.setSubagentModels?.(defs);
    this.markSubagentApplyPending(engine, sessionId);
    log.info('session', 'subagent model set', { sessionId, engine, slug, model, prev });
  }

  refreshSubagentRoles(changed?: EngineId[]): void {
    const engines = new Set<EngineId>(
      changed ?? [...this.host.sessions.values()].map((s) => s.meta.engine),
    );
    const settings = this.host.settings.get();
    for (const [sessionId, s] of this.host.sessions) {
      if (!engines.has(s.meta.engine)) continue;
      const subConfig = asSubagentConfigurable(s.adapter);
      if (!subConfig?.setSubagentModels) continue;
      subConfig.setSubagentModels(this.host.resolveSubagentDefsForMeta(s.meta, settings));
      log.info('session', 'subagent roles refreshed', { sessionId, engine: s.meta.engine });
    }
    for (const engine of engines) this.markSubagentApplyPending(engine);
  }

  refreshBuiltinAgentOverrides(changed?: EngineId[]): void {
    const settings = this.host.settings.get();
    const engines = new Set<EngineId>(
      changed ?? [...this.host.sessions.values()].map((s) => s.meta.engine),
    );
    for (const [sessionId, s] of this.host.sessions) {
      if (!engines.has(s.meta.engine)) continue;
      const subConfig = asSubagentConfigurable(s.adapter);
      subConfig?.setBuiltinAgentSwitches?.(settings.builtinAgentSwitches);
      subConfig?.setBuiltinAgentTakeovers?.(settings.builtinAgentTakeovers);
      if (subConfig?.setBuiltinAgentSwitches || subConfig?.setBuiltinAgentTakeovers) {
        log.info('session', 'builtin agent overrides refreshed', {
          sessionId,
          engine: s.meta.engine,
        });
      }
    }
    for (const engine of engines) this.markSubagentApplyPending(engine);
  }

  requestSubagentApply(engine: EngineId): void {
    this.markSubagentApplyPending(engine);
  }

  engineCliUpdateBlockers(engine: EngineId): number {
    return this.engineCliUpdateBlockersDetail(engine).length;
  }

  engineCliUpdateBlockersDetail(engine: EngineId): EngineCliUpdateBlocker[] {
    const facts: CliUpdateBusyFacts[] = [];
    for (const s of this.host.sessions.values()) {
      if (s.meta.engine !== engine || s.meta.status === 'closed') continue;
      const id = s.meta.id;
      facts.push({
        sessionId: id,
        status: s.meta.status,
        archived: s.meta.archived === true,
        starting: s.starting !== undefined,
        turnOpen: this.host.turnOpen.has(id),
        dispatching: this.host.dispatchingCount.get(id) ?? 0,
        dispatchAbort: this.host.pendingDispatchAborts.has(id),
        steerPending: this.host.hasSteerPending(id),
        undoing: this.host.undoingSessions.has(id),
        goal: this.host.goalStatus.get(id),
        bgAlive: s.bgAlive,
        bgPending: s.bgPending,
        bgActiveTasks: s.bgTasks?.snapshot().activeCount ?? 0,
      });
    }
    return cliUpdateBlockersOf(facts);
  }

  externalEngineRunning(engine: EngineId): boolean {
    try {
      return this.host.externalEngineRunning(engine);
    } catch {
      return false;
    }
  }

  async stopEngineForCliUpdate(engine: EngineId): Promise<void> {
    const pending: Array<Promise<void>> = [];
    for (const s of this.host.sessions.values()) {
      if (s.meta.engine !== engine) continue;
      this.host.flushBackgroundUsage(s.meta.id, s.adapter);
      if (this.host.resetEngineBgTasks) {
        this.host.resetEngineBgTasks(s);
      } else {
        s.bgTasks?.reset();
        s.bgTasks?.dispose();
        s.bgTasks = undefined;
      }
      if (s.adapter) {
        const adapter = s.adapter;
        this.host.markRetiredEpoch(s);
        this.host.bumpAdapterEpoch(s);
        s.adapter = undefined;
        pending.push(
          adapter.dispose().catch((err) => {
            log.warn(
              'session',
              'adapter dispose failed for CLI update',
              { sessionId: s.meta.id, engine },
              err,
            );
          }),
        );
      }
    }
    try {
      this.host.stopSharedHostSync(engine);
    } catch (err) {
      log.warn('session', 'shared engine stop failed for CLI update', { engine }, err);
    }
    await Promise.all(pending);
    await new Promise<void>((r) => setTimeout(r, 400));
    log.info('session', 'engine stopped for CLI update', { engine, sessions: pending.length });
  }

  setEffort(sessionId: string, effort: string | null): void {
    const s = this.host.require(sessionId);
    const next = effort?.trim() ? effort : undefined;
    if (s.meta.effort === next) return;
    s.meta.effort = next;
    asEffortSyncable(s.adapter)?.setEffort(next);
    this.host.forward(sessionId, { type: 'session.meta', patch: { effort: next } });
    this.host.persistMetas();
    log.info('session', 'session effort set', { sessionId, effort: next });
  }

  async setMode(sessionId: string, mode: PermissionMode): Promise<PermissionMode> {
    const s = this.host.require(sessionId);
    if (!isPermissionModeSupported(s.meta.engine, mode)) {
      const available = permissionModesFor(s.meta.engine).join('/');
      throw new Error(
        L(
          `${ENGINE_LABELS[s.meta.engine]} 不支持权限模式 ${mode}（可用：${available}）`,
          `${ENGINE_LABELS[s.meta.engine]} does not support permission mode "${mode}" (available: ${available})`,
        ),
      );
    }
    if (s.starting) await s.starting;
    await s.adapter?.setMode(mode);
    s.meta.permissionMode = mode;
    this.host.persistMetas();
    return mode;
  }

  async setPlanMode(sessionId: string, active: boolean): Promise<boolean> {
    const s = this.host.require(sessionId);
    if (s.starting) await s.starting;
    const effective = active && planModeSupported(s.meta.engine, s.meta.agentPreset);
    await s.adapter?.setPlanMode(effective);
    s.meta.planMode = effective;
    this.host.persistMetas();
    return effective;
  }

  answerPermission(
    sessionId: string,
    requestId: string,
    optionId?: string | string[],
    note?: string,
  ): void | Promise<void> {
    const cleanNote = note?.trim();
    const messages = this.host.getMessages(sessionId);
    if (cleanNote) {
      const askCard = messages.find(
        (m) => m.kind === 'ask_user' && m.requestId === requestId && m.answeredOptionId === undefined,
      );
      if (askCard && askCard.kind === 'ask_user' && askCard.allowFreeText === false) {
        log.warn('session', 'ask_user free-text rejected by main gate', { sessionId, requestId });
        throw new AskFreeTextUnsupportedError();
      }
    }
    const routedOption = Array.isArray(optionId) ? (optionId.length > 1 ? optionId : optionId[0]) : optionId;
    const singleOption = Array.isArray(optionId) ? optionId[0] : optionId;
    const handledByRoute =
      Boolean(this.host.dispatchPermissionRoute?.(requestId, routedOption, note)) ||
      Boolean(this.host.getPermissionInterceptor()?.(requestId, singleOption));
    const adapterRes = handledByRoute
      ? undefined
      : this.host.require(sessionId).adapter?.answerPermission(requestId, optionId, note);
    const persist = (): void => {
      persistAskUserAnswer(
        this.host.getMessages(sessionId),
        (id, updater) => this.host.messageStore.patch(sessionId, id, updater),
        requestId,
        optionId,
        note,
      );
    };
    const applyOutcome = (res: PermissionAnswerOutcome | boolean | void): void => {
      if (res === false) return;
      if (typeof res === 'object' && res !== null && !res.ok) {
        if (res.ignored) return;
        throw res.error instanceof Error ? res.error : new Error(String(res.error ?? 'Failed to answer permission'));
      }
      persist();
    };
    const isThenable = (
      v: unknown,
    ): v is PromiseLike<PermissionAnswerOutcome | boolean | void> =>
      (typeof v === 'object' || typeof v === 'function') &&
      v !== null &&
      typeof (v as { then?: unknown }).then === 'function';
    if (isThenable(adapterRes)) {
      return Promise.resolve(adapterRes).then(applyOutcome);
    }
    applyOutcome(adapterRes);
  }
}
