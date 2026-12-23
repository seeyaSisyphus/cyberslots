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
import { modelSwitchEffect, type ModelSwitchEffect } from '@shared/modelSwitchEffect';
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
import { assertSessionModeMutable } from './sessionAccessGuard';
import { persistAskUserAnswer } from './askUserPatch';
import type { LiveSession } from './sessionTypes';

export interface SubagentHost {
  readonly sessions: Map<string, LiveSession>;
  readonly settings: { get: () => AppSettings };
  readonly messageStore: Pick<MessageStore, 'patch'>;
  readonly subagentApplyPending: Map<EngineId, Set<string>>;
  /** 适配器自管重启的待生效会话集（如 Claude `subagents.update(applied:false/true)`），独立于挂起队列。 */
  readonly adapterSubagentApplyPending?: Map<EngineId, Set<string>>;
  /** 适配器自管子代理挂起键（`${engine}\0${sessionId}` -> pending key）。 */
  readonly adapterSubagentApplyKeys?: Map<string, string>;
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
  clampAntigravityEffortForSession?: (
    sessionId: string,
    effort: string | undefined,
    modelIdOverride?: string,
  ) => string | undefined;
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
  private readonly providerSwitchEpochs = new Map<string, number>();
  private readonly modelWriteChains = new Map<string, Promise<unknown>>();
  /** adapter 已切换为 modelId、但后续请求已在途排队时暂缓广播 `session.meta`，待并发收尾后再按落点对齐（防 UI 闪烁）。 */
  private readonly deferredModelBroadcast = new Map<string, string>();
  private desiredModeSeq = 0;
  private readonly desiredModeTokens = new Map<string, number>();
  private readonly modeWriteChains = new Map<string, Promise<unknown>>();
  private readonly fallbackAdapterPending = new Map<EngineId, Set<string>>();
  private readonly fallbackAdapterPendingKeys = new Map<string, string>();
  /** 最近一次 pending→0 因回合前恢复原配置而触发回退的引擎（阻止误播「已应用/已重启」，待下次变更清除）。 */
  private readonly revertedEngines = new Set<EngineId>();

  constructor(private readonly host: SubagentHost) {}

  private adapterPendingMap(): Map<EngineId, Set<string>> {
    return this.host.adapterSubagentApplyPending ?? this.fallbackAdapterPending;
  }

  private adapterPendingKeyMap(): Map<string, string> {
    return this.host.adapterSubagentApplyKeys ?? this.fallbackAdapterPendingKeys;
  }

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

  /** 记录适配器自报的子代理应用状态（仅 hotApply 引擎；`applied: false` 登记 pending+key，`applied: true` 校验 key 并更新证据）。 */
  recordSubagentApplyState(
    engine: EngineId,
    sessionId: string,
    applied: boolean,
    evidence?: 'ack' | 'assumed',
    key?: string,
    reverted?: boolean,
  ): void {
    // 只有 hotApply 引擎（Claude）由适配器自报生效状态；!hotApply（如 Codex）仅走挂起/重启通道。
    if (subagentCapability(engine)?.hotApply !== true) return;
    const adapt = this.adapterPendingMap();
    const keys = this.adapterPendingKeyMap();
    const composite = `${engine}\0${sessionId}`;
    let changed = false;
    if (!applied) {
      if (this.revertedEngines.delete(engine)) changed = true;
      let set = adapt.get(engine);
      if (!set) {
        set = new Set();
        adapt.set(engine, set);
      }
      if (!set.has(sessionId)) {
        set.add(sessionId);
        changed = true;
      }
      if (key !== undefined) keys.set(composite, key);
      else keys.delete(composite);
    } else {
      const pendingKey = keys.get(composite);
      if (pendingKey !== undefined && key !== undefined && pendingKey !== key) {
        // 旧配置 ACK（K1）到达时新配置（K2）已在途：忽略旧状态，绝不提前清 pending 或改写证据档。
        return;
      }
      keys.delete(composite);
      const set = adapt.get(engine);
      if (set?.delete(sessionId)) {
        if (set.size === 0) adapt.delete(engine);
        changed = true;
      }
      if (reverted === true) {
        if (!this.revertedEngines.has(engine)) {
          this.revertedEngines.add(engine);
          changed = true;
        }
      } else {
        if (this.revertedEngines.delete(engine)) changed = true;
        if (evidence && this.host.subagentEvidence.get(engine) !== evidence) {
          this.host.subagentEvidence.set(engine, evidence);
          changed = true;
        }
      }
    }
    if (changed) this.notifySubagentApply(engine);
  }

  markSubagentApplyPending(engine: EngineId, onlySessionId?: string): void {
    const cap = subagentCapability(engine);
    if (!cap || cap.hotApply) return;
    this.revertedEngines.delete(engine);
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
      const suspendSet = this.host.subagentApplyPending.get(engine);
      const adapterSet = this.adapterPendingMap().get(engine);
      if (suspendSet && adapterSet) {
        const union = new Set(suspendSet);
        for (const id of adapterSet) union.add(id);
        pending = union.size;
      } else {
        pending = suspendSet?.size ?? adapterSet?.size ?? 0;
      }
    }
    const evidence = this.host.subagentEvidence.get(engine);
    const degraded = this.subagentApplyDegradedFor(engine);
    const reverted = this.revertedEngines.has(engine);
    return {
      engine,
      pending,
      degraded: degraded !== undefined,
      ...(degraded ? { degradedReason: degraded } : {}),
      ...(evidence ? { evidence } : {}),
      ...(reverted ? { reverted: true } : {}),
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
    return (
      this.host.subagentApplyPending.get(engine)?.has(sessionId) === true ||
      this.adapterPendingMap().get(engine)?.has(sessionId) === true
    );
  }

  pushSubagentApplyStatus(): void {
    const degradedNow = this.host
      .listEngineIds()
      .filter((e) => this.subagentApplyDegradedFor(e));
    const engines = new Set<EngineId>([
      ...this.host.subagentApplyPending.keys(),
      ...this.adapterPendingMap().keys(),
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
    const affected = new Set<EngineId>();
    for (const [engine, set] of this.host.subagentApplyPending) {
      if (!set.delete(sessionId)) continue;
      if (set.size === 0) this.host.subagentApplyPending.delete(engine);
      affected.add(engine);
    }
    const adapt = this.adapterPendingMap();
    for (const [engine, set] of adapt) {
      if (!set.delete(sessionId)) continue;
      if (set.size === 0) adapt.delete(engine);
      affected.add(engine);
    }
    const keys = this.adapterPendingKeyMap();
    for (const k of keys.keys()) {
      if (k.endsWith(`\0${sessionId}`)) keys.delete(k);
    }
    for (const engine of affected) this.notifySubagentApply(engine);
  }

  /**
   * 串行排队同一会话的异步写入（模型/模式），尾部吸收前序拒收错误以防阻塞后续切换，并在末段完成后清理链条。
   */
  private enqueueSessionWrite<T>(
    chains: Map<string, Promise<unknown>>,
    sessionId: string,
    runTask: () => Promise<T>,
  ): Promise<T> {
    const prevChain = chains.get(sessionId);
    const run = prevChain ? prevChain.catch(() => undefined).then(runTask) : runTask();
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    chains.set(sessionId, tail);
    void tail.finally(() => {
      if (chains.get(sessionId) === tail) {
        chains.delete(sessionId);
      }
    });
    return run;
  }

  /** 当前会话显式 Provider 切换代次（仅在 `switchCodexSessionProvider` 提交时递增，不被 `autoPersistProvider` 递增）。 */
  providerSwitchEpochOf(sessionId: string): number {
    return this.providerSwitchEpochs.get(sessionId) ?? 0;
  }

  bumpProviderSwitchEpoch(sessionId: string): number {
    const next = (this.providerSwitchEpochs.get(sessionId) ?? 0) + 1;
    this.providerSwitchEpochs.set(sessionId, next);
    return next;
  }

  /** 与 `setModel` 共用同一条按会话串行的模型写链，供 Provider 切换与模型切换互斥排期。 */
  runSerializedModelWrite<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    const token = ++this.desiredModelSeq;
    this.desiredModelTokens.set(sessionId, token);
    const live = this.host.sessions.get(sessionId);
    if (live) live.desiredModel = undefined;
    this.deferredModelBroadcast.delete(sessionId);
    return this.enqueueSessionWrite(this.modelWriteChains, sessionId, async () => {
      try {
        return await task();
      } finally {
        if (this.desiredModelTokens.get(sessionId) === token) {
          this.desiredModelTokens.delete(sessionId);
          // 若前序 setModel 已完成 adapter 切换但因本事务抢占令牌而写入 deferredModelBroadcast，
          // 本事务若未提交/失败回滚，必须补发该模型以免双端 UI 长期停留在旧模型。
          const pendingModel = this.deferredModelBroadcast.get(sessionId);
          this.deferredModelBroadcast.delete(sessionId);
          const cur = this.host.sessions.get(sessionId);
          if (pendingModel && cur && cur.meta.modelId === pendingModel) {
            const clampedEffort = this.clampEffortAfterModelCommit(sessionId, cur, pendingModel);
            this.host.forward(sessionId, {
              type: 'session.meta',
              patch: { modelId: pendingModel, ...(clampedEffort !== undefined ? { effort: clampedEffort } : {}) },
            });
          }
        }
      }
    });
  }

  async setModel(sessionId: string, modelId: string): Promise<ModelSwitchEffect | undefined> {
    const s = this.host.require(sessionId);
    const entryProviderEpoch = this.providerSwitchEpochOf(sessionId);
    const token = ++this.desiredModelSeq;
    this.desiredModelTokens.set(sessionId, token);
    s.desiredModel = modelId;
    s.modelFailureCount?.delete(modelId);
    const isCurrentSession = (): boolean => this.host.sessions.get(sessionId) === s;
    const isTokenLatest = (): boolean =>
      this.desiredModelTokens.get(sessionId) === token && s.desiredModel === modelId;
    // 以显式 Provider 切换代次拦截并发未 pin/已 pin 切换后的迟到 setModel，绝不误伤冷启首次 autoPersistProvider 固化。
    const providerDrifted = (): boolean => this.providerSwitchEpochOf(sessionId) !== entryProviderEpoch;
    const superseded = (): boolean => !isTokenLatest() || providerDrifted();

    return this.enqueueSessionWrite(this.modelWriteChains, sessionId, async () => {
      if (!isCurrentSession()) {
        this.deferredModelBroadcast.delete(sessionId);
        return;
      }
      // 在串行写链真正轮到本次执行时再读取 prev，保证 m1→m2(成)→m3(败) 回落到 m2 而非爆发前 m1。
      const prev = s.meta.modelId;
      let switched = false;
      let stillLatest = false;
      let adapterEffect: ModelSwitchEffect | void = undefined;
      try {
        if (s.starting) {
          let startErr: unknown;
          try {
            await s.starting;
          } catch (err) {
            startErr = err;
          }
          if (!isCurrentSession() || superseded()) return;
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
        if (!isCurrentSession() || superseded()) return;
        if (s.adapter) {
          adapterEffect = await s.adapter.setModel(modelId);
        }
        if (!isCurrentSession() || providerDrifted()) return;
        // adapter 已真实切换后，即使后续请求在 await 期间入队也必须落账；
        // 且只要当前仍为最新模型令牌（单纯 codexProviderId 变更），照常广播 session.meta 不挂死 deferredModelBroadcast。
        s.meta.modelId = modelId;
        switched = true;
        stillLatest = isTokenLatest();
      } catch (err) {
        if (!isCurrentSession() || superseded()) return;
        s.meta.modelId = prev;
        if (this.deferredModelBroadcast.get(sessionId) === prev) {
          this.deferredModelBroadcast.delete(sessionId);
          const clampedPrevEffort = this.clampEffortAfterModelCommit(sessionId, s, prev);
          this.host.persistMetas();
          this.host.forward(sessionId, {
            type: 'session.meta',
            patch: { modelId: prev, ...(clampedPrevEffort !== undefined ? { effort: clampedPrevEffort } : {}) },
          });
        } else {
          this.host.persistMetas();
        }
        throw err;
      } finally {
        if (this.desiredModelTokens.get(sessionId) === token) {
          this.desiredModelTokens.delete(sessionId);
          if (s.desiredModel === modelId) s.desiredModel = undefined;
        }
        if (!isCurrentSession()) {
          this.deferredModelBroadcast.delete(sessionId);
        }
      }
      if (!switched || !isCurrentSession()) {
        this.deferredModelBroadcast.delete(sessionId);
        return;
      }
      const knownModels = this.host.knownModelsFor(sessionId);
      if (!isCurrentSession()) return;
      this.host.noteRuntimeSnap(sessionId, {
        models: { current: modelId, available: knownModels?.available ?? [] },
      });
      if (!stillLatest) {
        this.deferredModelBroadcast.set(sessionId, modelId);
      } else {
        this.deferredModelBroadcast.delete(sessionId);
        const clampedEffort = this.clampEffortAfterModelCommit(sessionId, s, modelId);
        this.host.forward(sessionId, {
          type: 'session.meta',
          patch: { modelId, ...(clampedEffort !== undefined ? { effort: clampedEffort } : {}) },
        });
      }
      this.host.persistMetas();
      this.host.syncContextWindowForModel(sessionId, modelId);
      return adapterEffect ?? modelSwitchEffect(s.meta.engine);
    });
  }

  private clampEffortAfterModelCommit(
    sessionId: string,
    s: LiveSession,
    modelId: string,
  ): string | undefined {
    if (!s.meta.effort || !this.host.clampAntigravityEffortForSession) return undefined;
    const clamped = this.host.clampAntigravityEffortForSession(sessionId, s.meta.effort, modelId);
    if (!clamped || clamped === s.meta.effort) return undefined;
    s.meta.effort = clamped;
    asEffortSyncable(s.adapter)?.setEffort(clamped);
    return clamped;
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
    this.revertedEngines.delete(engine);
    const defs = this.host.resolveSubagentDefsForMeta(s.meta, this.host.settings.get());
    await asSubagentConfigurable(s.adapter)?.setSubagentModels?.(defs);
    this.markSubagentApplyPending(engine, sessionId);
    log.info('session', 'subagent model set', { sessionId, engine, slug, model, prev });
  }

  refreshSubagentRoles(changed?: EngineId[]): void {
    const engines = new Set<EngineId>(
      changed ?? [...this.host.sessions.values()].map((s) => s.meta.engine),
    );
    for (const engine of engines) this.revertedEngines.delete(engine);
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
    for (const engine of engines) this.revertedEngines.delete(engine);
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
    assertSessionModeMutable(s.meta, 'setMode');
    if (!isPermissionModeSupported(s.meta.engine, mode)) {
      const available = permissionModesFor(s.meta.engine).join('/');
      throw new Error(
        L(
          `${ENGINE_LABELS[s.meta.engine]} 不支持权限模式 ${mode}（可用：${available}）`,
          `${ENGINE_LABELS[s.meta.engine]} does not support permission mode "${mode}" (available: ${available})`,
        ),
      );
    }
    const token = ++this.desiredModeSeq;
    this.desiredModeTokens.set(sessionId, token);
    const isCurrentSession = (): boolean => this.host.sessions.get(sessionId) === s;
    const superseded = (): boolean => this.desiredModeTokens.get(sessionId) !== token;

    return this.enqueueSessionWrite(this.modeWriteChains, sessionId, async () => {
      if (!isCurrentSession() || superseded()) return s.meta.permissionMode ?? mode;
      const prev = s.meta.permissionMode;
      try {
        if (s.starting) await s.starting;
        if (!isCurrentSession() || superseded()) return s.meta.permissionMode ?? mode;
        await s.adapter?.setMode(mode);
        if (!isCurrentSession()) return s.meta.permissionMode ?? mode;
        // 与 setModel 一致：adapter.setMode 已成功后即使在途被后续请求取代，也必须提交真实引擎态，
        // 避免后续切换失败时按过时元数据回落并撕裂双端权限展示。
        s.meta.permissionMode = mode;
        this.host.persistMetas();
        return mode;
      } catch (err) {
        if (!isCurrentSession() || superseded()) return s.meta.permissionMode ?? mode;
        s.meta.permissionMode = prev;
        this.host.persistMetas();
        throw err;
      } finally {
        if (this.desiredModeTokens.get(sessionId) === token) {
          this.desiredModeTokens.delete(sessionId);
        }
      }
    });
  }

  async setPlanMode(sessionId: string, active: boolean): Promise<boolean> {
    const s = this.host.require(sessionId);
    assertSessionModeMutable(s.meta, 'setPlanMode');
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
