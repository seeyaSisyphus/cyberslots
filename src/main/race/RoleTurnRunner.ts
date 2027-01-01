/**
 * RoleTurnRunner — 赛马单角色回合生命周期与因果归属的唯一持有者。
 *
 * 统一收编原分散在 RaceOrchestrator / RaceManager 的 pendingTurns、
 * retryWaits、awaitingBgDrain 与角色计时窗委托（契约 350 / 569）：
 *  - 七元因果身份：{ raceId, generation, attemptId, sessionId, commandId, adapterEpoch, turnId }
 *  - 十态显式尝试状态机：delivering | running | awaiting | bg-drain | settling
 *    | succeeded | failed | cancelled | interrupted | superseded
 *  - 旧 generation / attemptId / adapterEpoch 迟到事件入口即丢弃，零状态污染
 *  - abortRoleTurn('user-stop' | 'supersede' | 'retire-session') 结构化保序：
 *    ① 叫停在飞回合或仅摘空闲 bgDrain（绝不向 idle 适配器发 adapter.cancel）
 *    ② 关闭阶段/角色计时窗 ③ 仅在 retire-session 末尾解绑 g.sessions[role]
 */

import { randomUUID } from 'node:crypto';
import { isCompletedCompactionToolEvent } from '@shared/compaction';
import type { EngineEventEnvelope, UsageInfo } from '@shared/types';
import type { RaceGroup, RaceRole, RaceRoleConfig, RaceWorkStage } from '@shared/race';
import { RACE_RUNTIME_ROLES, isWorkStage } from '@shared/race';
import { L } from '../i18n';
import { log } from '../log/logger';
import { BG_DRAIN_MAX_WAIT_MS } from '../infra/turnSettle';
import { isNotDeliveredError, RaceControlError, shouldRetryTurnError } from './raceChainError';

const EVENT_PRODUCER_EPOCH_MAP_SYM = Symbol.for('cyberslots.eventProducerEpochMap');

/** 读取会话路由在事件对象上标记的进程内 adapterEpoch（遵循 D4 边界，不反向值依赖 engine 层）。 */
function readStampedEventProducerEpoch(event: object): number | undefined {
  const map = (globalThis as Record<symbol, WeakMap<object, number> | undefined>)[EVENT_PRODUCER_EPOCH_MAP_SYM];
  return map?.get(event);
}

export type RoleTurnAttemptState =
  | 'delivering'
  | 'running'
  | 'awaiting'
  | 'bg-drain'
  | 'settling'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'interrupted'
  | 'superseded';

export type RoleAbortMode = 'user-stop' | 'supersede' | 'retire-session';

export interface RoleTurnCausalIdentity {
  raceId: string;
  generation: number;
  attemptId: string;
  sessionId: string;
  commandId: string;
  adapterEpoch: number;
  turnId?: number;
}

export interface RoleTurnLiveState {
  raceId: string;
  role: RaceRole;
  sessionId: string;
  generation: number;
  attemptId: string;
  commandId: string;
  adapterEpoch: number;
  turnId?: number;
  state: RoleTurnAttemptState;
  inFlight: boolean;
  retryingWait: boolean;
  bgDrain: boolean;
  foregroundIdle: boolean;
  startedAt: number;
  updatedAt: number;
}

export interface ExecuteRoleTurnSpec {
  group: RaceGroup;
  role: RaceRole;
  sessionId: string;
  text: string;
  cfg: RaceRoleConfig;
  retryText?: string;
  attachments?: string[];
  echoMessageId?: string;
  /** true = 走瞬时错误自动重试链；false = 仅执行单次尝试（等价原 runTurn）。 */
  retryOnTransient?: boolean;
  /** 首次原始提示词已被引擎受理（`turn.started` 或 `host.prompt` 成功返回）时触发一次。 */
  onDispatched?: () => void;
}

export interface RoleTurnRunnerClock {
  now(): number;
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
}

export interface RoleTurnRunnerOptions {
  clock?: RoleTurnRunnerClock;
  idGenerator?: () => string;
  retryBackoffBaseMs?: number;
  bgDrainMaxWaitMs?: number;
}

export interface RoleTurnRunnerHost {
  prompt(
    sessionId: string,
    text: string,
    effort?: string,
    attachments?: string[],
    echoMessageId?: string,
    commandId?: string,
  ): Promise<void>;
  cancelTurn(sessionId: string): void;
  cancelTurnWait?(sessionId: string): Promise<void>;
  transcript(sessionId: string): string;
  onTurnEnded(
    sessionId: string,
    cb: (stopReason: string, usage?: UsageInfo, quotaExhausted?: boolean, costUsd?: number, costPartial?: boolean) => void,
    expectedCommandId?: string,
  ): () => void;
  isSessionBusy?(sessionId: string): boolean;
  isForegroundBusy?(sessionId: string): boolean;
  hasActiveBackgroundWork?(sessionId: string, raceId?: string): boolean;
  adapterEpochOf?(sessionId: string): number;
  commandIdForTurn?(sessionId: string, turnId: number, producerEpoch?: number): string | undefined;
  subscribeDomainEvents?(listener: (batch: readonly EngineEventEnvelope[]) => void): () => void;
  /** 会话上下文压缩完成后回调（用于使该会话的需求已投递内存账本失效，下一轮强制全量重发）。 */
  onSessionCompacted?(sessionId: string): void;
  onBgDrainChanged?(sessionId: string, awaiting: boolean, emitEvent: boolean): void;
  openTurnWindow(group: RaceGroup): () => void;
  openRoleTurnWindow(group: RaceGroup, sessionId: string): () => void;
  recordUsage(group: RaceGroup, usage?: UsageInfo, costUsd?: number, stage?: RaceWorkStage, costPartial?: boolean): void;
  currentGeneration(raceId: string): number;
  isTerminal(raceId: string): boolean;
  resolveSessionId?(raceId: string, role: RaceRole): string | undefined;
  onRetireSession?(raceId: string, role: RaceRole, sessionId: string): void;
}

interface ActiveAttempt {
  causal: RoleTurnCausalIdentity;
  role: RaceRole;
  state: RoleTurnAttemptState;
  startedAt: number;
  updatedAt: number;
  foregroundIdle: boolean;
  settled: boolean;
  cancelRequested: boolean;
  preDispatchAbort?: AbortController;
  closeWindow: () => void;
  offTurnEnded: () => void;
  supersede: (reason?: RaceControlError) => void;
  cancelUserStop: (notDelivered?: boolean) => void;
  markDispatched?: () => void;
}

interface RetryWaitHandle {
  raceId: string;
  role: RaceRole;
  sessionId: string;
  generation: number;
  attemptId: string;
  startedAt: number;
  abort: (mode: RoleAbortMode) => void;
}

interface BgDrainEntry {
  timer: NodeJS.Timeout;
  onCancel?: () => void;
}

function roleSlotKey(raceId: string, role: RaceRole): string {
  return `${raceId}:${role}`;
}

const SETTLING_ACTIVE_STATES: ReadonlySet<RoleTurnAttemptState> = new Set<RoleTurnAttemptState>([
  'delivering',
  'running',
  'awaiting',
  'bg-drain',
  'settling',
]);

export class RoleTurnRunner {
  private readonly clock?: RoleTurnRunnerClock;
  private readonly nextId: () => string;
  private readonly retryBackoffBaseMs: number;
  private readonly bgDrainMaxWaitMs: number;
  private readonly attempts = new Map<string, ActiveAttempt>();
  private readonly sessionToKey = new Map<string, string>();
  private readonly retryWaits = new Map<string, RetryWaitHandle>();
  private readonly bgDrains = new Map<string, BgDrainEntry>();
  private readonly completingKeys = new Map<string, { sessionId: string; attemptId: string }>();
  private offDomainEvents: (() => void) | undefined;

  constructor(
    private readonly host: RoleTurnRunnerHost,
    opts: RoleTurnRunnerOptions = {},
  ) {
    this.clock = opts.clock;
    this.nextId = opts.idGenerator ?? randomUUID;
    this.retryBackoffBaseMs = opts.retryBackoffBaseMs ?? 1500;
    this.bgDrainMaxWaitMs = opts.bgDrainMaxWaitMs ?? BG_DRAIN_MAX_WAIT_MS;
    if (host.subscribeDomainEvents) {
      this.offDomainEvents = host.subscribeDomainEvents((batch) => {
        this.handleDomainEnvelopes(batch);
      });
    }
  }

  private nowMs(): number {
    return this.clock ? this.clock.now() : Date.now();
  }

  /** 将收到的领域事件信封按七元因果身份过滤并推进十态尝试状态机；旧 generation/attemptId/epoch 入口即丢弃。 */
  handleDomainEnvelopes(batch: readonly EngineEventEnvelope[]): void {
    for (const envelope of batch) {
      const ev = envelope.event;
      if (
        (ev.type === 'tool.upsert' && isCompletedCompactionToolEvent(ev)) ||
        (ev.type === 'usage.update' && ev.origin === 'compaction-reset') ||
        ev.type === 'session.contextLost'
      ) {
        this.host.onSessionCompacted?.(envelope.sessionId);
      }
      const slotKey = this.sessionToKey.get(envelope.sessionId);
      if (!slotKey) continue;
      const attempt = this.attempts.get(slotKey);
      if (!attempt || attempt.settled) continue;

      const { causal } = attempt;
      if (this.host.isTerminal(causal.raceId)) continue;
      if (this.host.currentGeneration(causal.raceId) !== causal.generation) continue;

      const epoch = readStampedEventProducerEpoch(ev) ?? envelope.producerEpoch;
      if (epoch !== undefined && epoch < causal.adapterEpoch) {
        continue;
      }

      const evTurnId = 'turnId' in ev && typeof ev.turnId === 'number' ? ev.turnId : undefined;
      const ownerCmd =
        evTurnId !== undefined && this.host.commandIdForTurn
          ? this.host.commandIdForTurn(causal.sessionId, evTurnId, epoch)
          : undefined;
      if (ownerCmd !== undefined && ownerCmd !== causal.commandId) {
        continue;
      }

      if (epoch !== undefined && epoch > causal.adapterEpoch) {
        // 账号切号（handover -> bumpAdapterEpoch）后新适配器世代递增：
        // 仅在确属本命令（或新代 turn.started 未归属他命令）时推进 causal.adapterEpoch 与 turnId。
        const canAdoptEpoch =
          ev.type === 'turn.started' ||
          (ownerCmd !== undefined && ownerCmd === causal.commandId);
        if (!canAdoptEpoch) {
          continue;
        }
        causal.adapterEpoch = epoch;
        causal.turnId = evTurnId;
      } else if (evTurnId !== undefined) {
        if (ev.type === 'turn.started') {
          causal.turnId = evTurnId;
        } else if (causal.turnId !== undefined && evTurnId !== causal.turnId) {
          continue;
        }
      }

      const now = this.nowMs();
      if (ev.type === 'turn.started') {
        attempt.state = 'running';
        attempt.foregroundIdle = false;
        attempt.updatedAt = now;
        attempt.markDispatched?.();
      } else if (ev.type === 'permission.request') {
        attempt.state = 'awaiting';
        attempt.foregroundIdle = false;
        attempt.updatedAt = now;
      } else if (ev.type === 'permission.resolved') {
        if (attempt.state === 'awaiting') {
          attempt.state = 'running';
          attempt.updatedAt = now;
        }
      } else if (ev.type === 'turn.ended') {
        if (ev.stopReason === 'cancelled') {
          attempt.state = 'cancelled';
        } else if (ev.stopReason === 'error' || ev.stopReason === 'interrupted') {
          attempt.state = 'interrupted';
        } else if (ev.backgroundPending === true) {
          attempt.state = 'bg-drain';
        } else {
          attempt.state = 'settling';
        }
        attempt.updatedAt = now;
      } else if (ev.type === 'session.status') {
        if (ev.status === 'idle') {
          attempt.foregroundIdle = true;
        } else if (ev.status === 'awaiting') {
          attempt.foregroundIdle = false;
          attempt.state = 'awaiting';
        } else if (ev.status === 'running' || ev.status === 'starting') {
          attempt.foregroundIdle = false;
        }
        attempt.updatedAt = now;
      }
    }
  }

  /** 执行单角色回合（可选按瞬时错误自动重试）；重试退避与在飞状态全量受 Runner 托管。 */
  async executeRoleTurn(spec: ExecuteRoleTurnSpec): Promise<string> {
    if (spec.retryOnTransient === false) {
      return this.runSingleAttempt(
        spec.group,
        spec.role,
        spec.sessionId,
        spec.text,
        spec.cfg,
        spec.attachments,
        spec.echoMessageId,
        spec.onDispatched,
      );
    }

    const maxAttempts = spec.retryText ? 3 : 2;
    const raceId = spec.group.id;
    const generation = this.host.currentGeneration(raceId);
    let redeliverOriginal = false;

    for (let attempt = 1; ; attempt++) {
      if (this.host.isTerminal(raceId) || this.host.currentGeneration(raceId) !== generation) {
        throw new RaceControlError('superseded', 'superseded');
      }
      try {
        const original = attempt === 1 || redeliverOriginal;
        return await this.runSingleAttempt(
          spec.group,
          spec.role,
          spec.sessionId,
          original ? spec.text : (spec.retryText ?? spec.text),
          spec.cfg,
          original ? spec.attachments : undefined,
          attempt === 1 ? spec.echoMessageId : undefined,
          original ? spec.onDispatched : undefined,
        );
      } catch (err) {
        if (!shouldRetryTurnError(err)) throw err;
        if (attempt >= maxAttempts) throw err;
        redeliverOriginal = isNotDeliveredError(err);
        try {
          await this.waitRetry(raceId, spec.role, spec.sessionId, generation, this.retryBackoffBaseMs * attempt);
        } catch (waitErr) {
          if (this.host.isTerminal(raceId) || this.host.currentGeneration(raceId) !== generation) {
            throw new RaceControlError('superseded', 'superseded');
          }
          throw waitErr;
        }
        if (this.host.isTerminal(raceId) || this.host.currentGeneration(raceId) !== generation) {
          throw new RaceControlError('superseded', 'superseded');
        }
      }
    }
  }

  private waitRetry(
    raceId: string,
    role: RaceRole,
    sessionId: string,
    generation: number,
    delayMs: number,
  ): Promise<void> {
    const { setTimeout: set = setTimeout, clearTimeout: clear = clearTimeout } = this.clock ?? {};
    const key = roleSlotKey(raceId, role);
    const attemptId = this.nextId();
    const startedAt = this.nowMs();
    return new Promise<void>((resolve, reject) => {
      const cleanup = (): void => {
        if (this.retryWaits.get(key)?.attemptId === attemptId) {
          this.retryWaits.delete(key);
        }
      };
      const timer = set(() => {
        cleanup();
        resolve();
      }, delayMs);
      this.retryWaits.set(key, {
        raceId,
        role,
        sessionId,
        generation,
        attemptId,
        startedAt,
        abort: (mode) => {
          clear(timer);
          cleanup();
          reject(
            mode === 'user-stop'
              ? new RaceControlError('user-abort', L('已手动停止该角色回合', 'Role turn stopped manually'))
              : new RaceControlError('superseded', 'superseded'),
          );
        },
      });
    });
  }

  private clearCompleting(key: string, attemptId?: string): void {
    if (!attemptId) {
      this.completingKeys.delete(key);
      return;
    }
    if (this.completingKeys.get(key)?.attemptId === attemptId) {
      this.completingKeys.delete(key);
    }
  }

  private scheduleCompletingCleanup(key: string, attemptId: string): void {
    // 覆盖 executeRoleTurn -> runTurnWithRetry/runTurn -> runRepairTurn/runFuse -> runAuditing 等多跳 async/await 与 Promise 解包微任务。
    const step = (remaining: number): void => {
      if (remaining <= 0) {
        this.clearCompleting(key, attemptId);
        return;
      }
      queueMicrotask(() => step(remaining - 1));
    };
    step(5);
  }

  private runSingleAttempt(
    g: RaceGroup,
    role: RaceRole,
    sessionId: string,
    text: string,
    cfg: RaceRoleConfig,
    attachments?: string[],
    echoMessageId?: string,
    onDispatched?: () => void,
  ): Promise<string> {
    const key = roleSlotKey(g.id, role);
    this.completingKeys.delete(key);
    // 若同角色槽位仍有未结清旧尝试，先按 superseded 清理后再启动新尝试。
    if (this.attempts.has(key)) {
      this.abortRoleTurn(g.id, role, 'supersede', { cancelHost: false });
    }

    const generation = this.host.currentGeneration(g.id);
    const adapterEpoch = this.host.adapterEpochOf?.(sessionId) ?? 0;
    const causal: RoleTurnCausalIdentity = {
      raceId: g.id,
      generation,
      attemptId: this.nextId(),
      sessionId,
      commandId: this.nextId(),
      adapterEpoch,
    };
    const ownerStage = isWorkStage(g.stage) ? g.stage : undefined;

    return new Promise<string>((resolve, reject) => {
      const now = this.nowMs();
      let off: () => void = () => undefined;
      let closeTurnWindow: () => void = () => undefined;
      let closeRoleWindow: () => void = () => undefined;
      let windowsClosed = false;
      const closeWindow = (): void => {
        if (windowsClosed) return;
        windowsClosed = true;
        closeRoleWindow();
        closeTurnWindow();
      };

      const detachAttempt = (): void => {
        if (this.attempts.get(key) === active) {
          this.attempts.delete(key);
        }
        if (this.sessionToKey.get(sessionId) === key) {
          this.sessionToKey.delete(sessionId);
        }
      };

      const finishFailed = (
        state: RoleTurnAttemptState,
        err: unknown,
      ): void => {
        if (active.settled) return;
        active.settled = true;
        active.state = state;
        active.updatedAt = this.nowMs();
        if (active.preDispatchAbort) {
          const ctrl = active.preDispatchAbort;
          active.preDispatchAbort = undefined;
          ctrl.abort();
        }
        this.clearCompleting(key, causal.attemptId);
        detachAttempt();
        off();
        closeWindow();
        reject(err);
      };

      let dispatchedFired = false;
      const markDispatched = (): void => {
        if (dispatchedFired) return;
        dispatchedFired = true;
        onDispatched?.();
      };

      const active: ActiveAttempt = {
        causal,
        role,
        state: 'delivering',
        startedAt: now,
        updatedAt: now,
        foregroundIdle: false,
        settled: false,
        cancelRequested: false,
        closeWindow,
        offTurnEnded: () => off(),
        markDispatched,
        supersede: (reason) => {
          finishFailed(
            'superseded',
            reason ??
              new RaceControlError(
                'superseded',
                L('角色回合等待被打断（superseded：剔除或重跑）', 'Role turn wait superseded (eliminated or re-run)'),
              ),
          );
        },
        cancelUserStop: (notDelivered = false) => {
          finishFailed(
            'cancelled',
            new RaceControlError(
              'user-abort',
              L(
                '已手动停止该角色回合，可重试当前阶段（可先调整角色配置）',
                'Role turn stopped manually — retry the current stage (optionally adjust the role config first)',
              ),
              { stopReason: 'cancelled', ...(notDelivered ? { notDelivered: true } : {}) },
            ),
          );
        },
      };

      this.attempts.set(key, active);
      this.sessionToKey.set(sessionId, key);

      // R11 P1-1：必须先登记 attempts 再开计时窗，确保 openTurnWindow / openRoleTurnWindow
      // 同步广播 race.timer / race.roleTimer 投影时 isRoleTurnSettling 恒为 true，绝不闪 stopped。
      try {
        closeTurnWindow = this.host.openTurnWindow(g);
        closeRoleWindow = this.host.openRoleTurnWindow(g, sessionId);
      } catch (err) {
        finishFailed('failed', err);
        return;
      }

      off = this.host.onTurnEnded(
        sessionId,
        (stopReason, usage, quotaExhausted, costUsd, costPartial) => {
          if (active.settled) return;
          if (this.host.currentGeneration(causal.raceId) !== causal.generation) {
            active.supersede();
            return;
          }
          const latestEpoch = this.host.adapterEpochOf?.(sessionId);
          if (latestEpoch !== undefined && latestEpoch < causal.adapterEpoch) {
            return;
          }

          active.settled = true;
          active.updatedAt = this.nowMs();
          if (active.preDispatchAbort) {
            const ctrl = active.preDispatchAbort;
            active.preDispatchAbort = undefined;
            ctrl.abort();
          }
          detachAttempt();
          off();
          const normalCompletion =
            !this.host.isTerminal(causal.raceId) &&
            stopReason !== 'cancelled' &&
            !active.cancelRequested &&
            stopReason !== 'error' &&
            stopReason !== 'interrupted';
          if (normalCompletion) {
            this.completingKeys.set(key, { sessionId, attemptId: causal.attemptId });
          }
          closeWindow();
          this.host.recordUsage(g, usage, costUsd, ownerStage, costPartial);
          if (this.host.isTerminal(causal.raceId)) {
            this.clearCompleting(key, causal.attemptId);
            active.state = 'superseded';
            reject(
              new RaceControlError(
                'superseded',
                L('角色回合等待被打断（superseded：剔除或重跑）', 'Role turn wait superseded (eliminated or re-run)'),
              ),
            );
            return;
          }

          if (stopReason === 'cancelled' || active.cancelRequested) {
            this.clearCompleting(key, causal.attemptId);
            active.state = 'cancelled';
            reject(
              new RaceControlError(
                'user-abort',
                L(
                  '已手动停止该角色回合，可重试当前阶段（可先调整角色配置）',
                  'Role turn stopped manually — retry the current stage (optionally adjust the role config first)',
                ),
                { stopReason: 'cancelled', quotaExhausted },
              ),
            );
            return;
          }
          if (stopReason === 'error' || stopReason === 'interrupted') {
            this.clearCompleting(key, causal.attemptId);
            active.state = stopReason === 'interrupted' ? 'interrupted' : 'failed';
            reject(
              new RaceControlError(
                quotaExhausted ? 'quota-exhausted' : 'turn-failed',
                L(
                  `角色回合异常结束（${stopReason}），可重试当前阶段（可先调整选手配置）`,
                  `Role turn ended abnormally (${stopReason}) — retry the current stage (optionally adjust the racer config first)`,
                ),
                { stopReason, quotaExhausted },
              ),
            );
            return;
          }
          let transcriptText = '';
          try {
            transcriptText = this.host.transcript(sessionId);
          } catch (err) {
            this.clearCompleting(key, causal.attemptId);
            active.state = 'failed';
            reject(err);
            return;
          }
          active.state = 'succeeded';
          markDispatched();
          resolve(transcriptText);
          this.scheduleCompletingCleanup(key, causal.attemptId);
        },
        causal.commandId,
      );
      active.offTurnEnded = off;

      // 每次派发前重读同引擎同模型下的最新 effort，避免瞬时重试 / queued_after_turn 把已热切档位覆盖回旧值。
      const latestRoleCfg = role === 'preJudge' ? (g.roles.preJudge ?? g.roles.judge) : g.roles[role];
      const effectiveEffort =
        latestRoleCfg &&
        latestRoleCfg.engine === cfg.engine &&
        (latestRoleCfg.modelId ?? '') === (cfg.modelId ?? '')
          ? latestRoleCfg.effort
          : cfg.effort;

      log.info('race', 'role turn dispatched', {
        raceId: g.id,
        role,
        sessionId,
        engine: cfg.engine,
        modelId: cfg.modelId || 'engine-default',
        effort: effectiveEffort || 'engine-current',
        attemptId: causal.attemptId,
        commandId: causal.commandId,
      });
      try {
        this.host.prompt(sessionId, text, effectiveEffort, attachments, echoMessageId, causal.commandId).then(
          () => {
            if (!active.settled) markDispatched();
          },
          (err) => {
            finishFailed('failed', err instanceof Error ? err : new Error(String(err)));
          },
        );
      } catch (err) {
        finishFailed('failed', err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /**
   * 单角色中止原语：统一取代散落的 `pendingTurns / retryWaits / awaitingBgDrain / delete session` 清理。
   *  - `'user-stop'`：仅停该角色；空闲 `bg-drain` 下绝不向适配器发 `cancelTurn`（契约 569）
   *  - `'supersede'`：以 superseded 静默退场并关计时窗，但不解绑 `g.sessions[role]`
   *  - `'retire-session'`：严格保序 ① 叫停在飞/清退避或空闲 bgDrain → ② 关闭计时窗 → ③ 解绑 `g.sessions[role]`（契约 350）
   */
  abortRoleTurn(
    raceId: string,
    role: RaceRole,
    mode: RoleAbortMode,
    opts?: { cancelHost?: boolean; sessionId?: string; cancelIfIdle?: boolean; captureCancelPromise?: boolean },
  ): { stopped: boolean; hadActiveAttempt: boolean; cancelPromise?: Promise<void> } {
    const key = roleSlotKey(raceId, role);
    const active = this.attempts.get(key);
    const retryWait = this.retryWaits.get(key);
    const completing = this.completingKeys.get(key);
    this.completingKeys.delete(key);
    const sessionId =
      opts?.sessionId ??
      active?.causal.sessionId ??
      retryWait?.sessionId ??
      completing?.sessionId ??
      this.host.resolveSessionId?.(raceId, role);

    const foregroundBusy = Boolean(sessionId && this.isForegroundBusy(sessionId));
    const hasBgWork = Boolean(sessionId && this.host.hasActiveBackgroundWork?.(sessionId, raceId));
    const idleBgDrain =
      Boolean(sessionId) &&
      !foregroundBusy &&
      ((active?.state === 'bg-drain' && active.foregroundIdle) || this.isAwaitingBgDrain(sessionId!));
    const idleSettling =
      Boolean(sessionId) &&
      !foregroundBusy &&
      active?.state === 'settling' &&
      (Boolean(this.host.isForegroundBusy) || active.foregroundIdle);

    if (mode === 'user-stop') {
      const busy =
        Boolean(active) ||
        Boolean(retryWait) ||
        Boolean(completing) ||
        (Boolean(sessionId) && (this.isAwaitingBgDrain(sessionId!) || hasBgWork || Boolean(this.host.isSessionBusy?.(sessionId!))));
      if (!sessionId || !busy) return { stopped: false, hadActiveAttempt: false };

      if (retryWait) {
        retryWait.abort('user-stop');
        return { stopped: true, hadActiveAttempt: true };
      }
      if (idleBgDrain) {
        if (active && !active.settled) {
          active.cancelUserStop();
          this.unmarkBgDrain(sessionId);
        } else {
          this.consumeIdleBgDrainCancel(sessionId, false);
        }
        return { stopped: true, hadActiveAttempt: true };
      }
      if (idleSettling && active && !active.settled) {
        active.cancelUserStop();
        return { stopped: true, hadActiveAttempt: true };
      }
      if (active && !active.settled && active.preDispatchAbort) {
        // 尚在派发前静默等待（未调用 sessions.prompt）：直接中止等待并按未送达 user-abort 结算，
        // 绝不向已收尾/空闲适配器补发空转 cancel（防止污染 ClaudeAdapter.cancelRequested）。
        active.cancelRequested = true;
        active.cancelUserStop(true);
        return { stopped: true, hadActiveAttempt: true };
      }
      if (completing && !active && !foregroundBusy && !hasBgWork) {
        // 刚收尾处于微任务衔接窗口（适配器已空闲，无后台任务）：标记已停但不向空闲适配器发 cancelTurn。
        return { stopped: true, hadActiveAttempt: false };
      }
      if (active && !active.settled) {
        active.cancelRequested = true;
      }
      const ret: unknown = (this.host.cancelTurn as (sessionId: string) => unknown)(sessionId);
      if (ret && typeof (ret as PromiseLike<void>).then === 'function') {
        void Promise.resolve(ret as PromiseLike<void>).catch((err) => {
          log.warn('race', 'async cancelTurn failed on user-stop (best-effort)', { raceId, role, sessionId }, err);
        });
      }
      return { stopped: true, hadActiveAttempt: Boolean(active) };
    }

    // 'supersede' | 'retire-session'：严格遵循 ① 叫停/清等待 → ② 关计时窗 → ③ 解绑会话（契约 350）
    // 先摘除 onTurnEnded 监听再叫停：防同步 cancelTurn 在回调里抢先落成 user-abort，
    // 同时保持 cancelTurn → closeRoleWindow / closeTurnWindow → onRetireSession 严格顺序。
    const cancelHost = opts?.cancelHost ?? true;
    const waitingPreDispatch = Boolean(active && !active.settled && active.preDispatchAbort);
    const shouldCallCancel =
      Boolean(sessionId) &&
      cancelHost &&
      (!idleBgDrain || hasBgWork) &&
      !idleSettling &&
      !waitingPreDispatch &&
      (opts?.cancelIfIdle !== false || Boolean(active) || hasBgWork || Boolean(this.host.isSessionBusy?.(sessionId!)));

    if (active && !active.settled) {
      active.offTurnEnded();
    }

    let cancelPromise: Promise<void> | undefined;
    try {
      if (shouldCallCancel && sessionId) {
        const ret: unknown = this.host.cancelTurnWait
          ? this.host.cancelTurnWait(sessionId)
          : (this.host.cancelTurn as (sessionId: string) => unknown)(sessionId);
        if (ret && typeof (ret as PromiseLike<void>).then === 'function') {
          const p = Promise.resolve(ret as PromiseLike<void>).then(() => undefined);
          if (opts?.captureCancelPromise) {
            cancelPromise = p;
          } else {
            void p.catch((err) => {
              log.warn('race', 'async cancelTurnWait failed on abort (best-effort)', { raceId, role, sessionId, mode }, err);
            });
          }
        }
      } else if (sessionId && idleBgDrain) {
        this.unmarkBgDrain(sessionId);
      }
    } finally {
      if (retryWait) {
        retryWait.abort(mode);
      }
      if (active && !active.settled) {
        active.supersede();
      } else if (active) {
        active.closeWindow();
      }
    }

    if (sessionId && this.bgDrains.has(sessionId)) {
      this.unmarkBgDrain(sessionId);
    }

    if (mode === 'retire-session' && sessionId) {
      this.host.onRetireSession?.(raceId, role, sessionId);
    }

    return {
      stopped: Boolean(active || retryWait || shouldCallCancel),
      hadActiveAttempt: Boolean(active || retryWait),
      ...(cancelPromise ? { cancelPromise } : {}),
    };
  }

  /** 只唤醒处于重试退避中的等待句柄（不惊动正常在飞回合；供 updateRacer 改思考档时复用）。 */
  wakeRetryWait(raceId: string, role: RaceRole): boolean {
    const retryWait = this.retryWaits.get(roleSlotKey(raceId, role));
    if (!retryWait) return false;
    retryWait.abort('supersede');
    return true;
  }

  /** 叫停整场赛马所有角色回合与退避等待（用于 cancel）。 */
  abortRaceTurns(raceId: string, mode: RoleAbortMode, opts?: { cancelIfIdle?: boolean }): void {
    const seenRoles = new Set<RaceRole>();
    for (const active of [...this.attempts.values()]) {
      if (active.causal.raceId === raceId) {
        seenRoles.add(active.role);
        this.abortRoleTurn(raceId, active.role, mode, opts);
      }
    }
    for (const rw of [...this.retryWaits.values()]) {
      if (rw.raceId === raceId && !seenRoles.has(rw.role)) {
        seenRoles.add(rw.role);
        this.abortRoleTurn(raceId, rw.role, mode, opts);
      }
    }
    const prefix = `${raceId}:`;
    for (const k of [...this.completingKeys.keys()]) {
      if (k.startsWith(prefix)) this.completingKeys.delete(k);
    }
    const allRoles: readonly RaceRole[] = RACE_RUNTIME_ROLES;
    for (const role of allRoles) {
      if (seenRoles.has(role)) continue;
      const sid = this.host.resolveSessionId?.(raceId, role);
      if (sid && (this.isSessionBusy(sid, raceId) || mode === 'retire-session')) {
        this.abortRoleTurn(raceId, role, mode, { ...opts, sessionId: sid });
      }
    }
  }

  /** 会话被外部删除时，唤醒所有关联赛马中的在飞回合并按 retire-session 顺序清理。 */
  abortSessionTurns(sessionId: string): void {
    const key = this.sessionToKey.get(sessionId);
    if (key) {
      const active = this.attempts.get(key);
      if (active) {
        this.abortRoleTurn(active.causal.raceId, active.role, 'retire-session', { cancelHost: false, sessionId });
      }
    }
    for (const rw of [...this.retryWaits.values()]) {
      if (rw.sessionId === sessionId) {
        this.abortRoleTurn(rw.raceId, rw.role, 'retire-session', { cancelHost: false, sessionId });
      }
    }
    for (const [k, entry] of [...this.completingKeys.entries()]) {
      if (entry.sessionId === sessionId) this.completingKeys.delete(k);
    }
    this.unmarkBgDrain(sessionId);
  }

  getRoleLiveState(raceId: string, role: RaceRole): RoleTurnLiveState | undefined {
    const key = roleSlotKey(raceId, role);
    const active = this.attempts.get(key);
    const retryWait = this.retryWaits.get(key);
    if (active) {
      return {
        raceId,
        role,
        sessionId: active.causal.sessionId,
        generation: active.causal.generation,
        attemptId: active.causal.attemptId,
        commandId: active.causal.commandId,
        adapterEpoch: active.causal.adapterEpoch,
        ...(active.causal.turnId !== undefined ? { turnId: active.causal.turnId } : {}),
        state: active.state,
        inFlight: !active.settled,
        retryingWait: false,
        bgDrain: active.state === 'bg-drain' || this.isAwaitingBgDrain(active.causal.sessionId),
        foregroundIdle: active.foregroundIdle,
        startedAt: active.startedAt,
        updatedAt: active.updatedAt,
      };
    }
    if (retryWait) {
      return {
        raceId,
        role,
        sessionId: retryWait.sessionId,
        generation: retryWait.generation,
        attemptId: retryWait.attemptId,
        commandId: retryWait.attemptId,
        adapterEpoch: this.host.adapterEpochOf?.(retryWait.sessionId) ?? 0,
        state: 'awaiting',
        inFlight: true,
        retryingWait: true,
        bgDrain: this.isAwaitingBgDrain(retryWait.sessionId),
        foregroundIdle: true,
        startedAt: retryWait.startedAt,
        updatedAt: this.nowMs(),
      };
    }
    return undefined;
  }

  hasPendingTurnForSession(raceId: string, role: RaceRole, sessionId: string): boolean {
    const active = this.attempts.get(roleSlotKey(raceId, role));
    return Boolean(active && !active.settled && active.causal.sessionId === sessionId);
  }

  isCommandActive(sessionId: string, commandId: string): boolean {
    const key = this.sessionToKey.get(sessionId);
    if (!key) return false;
    const active = this.attempts.get(key);
    return Boolean(
      active &&
        !active.settled &&
        !active.cancelRequested &&
        active.causal.sessionId === sessionId &&
        active.causal.commandId === commandId,
    );
  }

  beginPreDispatchWait(sessionId: string, commandId: string): AbortSignal | undefined {
    const key = this.sessionToKey.get(sessionId);
    if (!key) return undefined;
    const active = this.attempts.get(key);
    if (
      !active ||
      active.settled ||
      active.cancelRequested ||
      active.causal.sessionId !== sessionId ||
      active.causal.commandId !== commandId
    ) {
      return undefined;
    }
    const ctrl = new AbortController();
    active.preDispatchAbort = ctrl;
    return ctrl.signal;
  }

  endPreDispatchWait(sessionId: string, commandId: string): void {
    const key = this.sessionToKey.get(sessionId);
    if (!key) return;
    const active = this.attempts.get(key);
    if (!active || active.causal.sessionId !== sessionId || active.causal.commandId !== commandId) return;
    active.preDispatchAbort = undefined;
  }

  /** 该角色回合是否仍在编排器/结算器持有期内（派发中 / 运行中 / 等审批 / 后台 drain / 静默防抖窗 / 重试退避 / 同步收尾衔接）。 */
  isRoleTurnSettling(raceId: string, role: RaceRole, sessionId: string | undefined): boolean {
    if (!sessionId) return false;
    const key = roleSlotKey(raceId, role);
    const active = this.attempts.get(key);
    if (
      active &&
      !active.settled &&
      active.causal.sessionId === sessionId &&
      SETTLING_ACTIVE_STATES.has(active.state)
    ) {
      return true;
    }
    const retryWait = this.retryWaits.get(key);
    if (retryWait && retryWait.sessionId === sessionId) return true;
    const completing = this.completingKeys.get(key);
    return Boolean(completing && completing.sessionId === sessionId);
  }

  isSessionBusy(sessionId: string | undefined, raceId?: string): boolean {
    if (!sessionId) return false;
    const key = this.sessionToKey.get(sessionId);
    if (key && this.attempts.has(key)) return true;
    for (const rw of this.retryWaits.values()) {
      if (rw.sessionId === sessionId) return true;
    }
    return (
      this.bgDrains.has(sessionId) ||
      Boolean(this.host.hasActiveBackgroundWork?.(sessionId, raceId)) ||
      Boolean(this.host.isSessionBusy?.(sessionId))
    );
  }

  private isForegroundBusy(sessionId: string): boolean {
    if (this.host.isForegroundBusy) return this.host.isForegroundBusy(sessionId);
    return Boolean(this.host.isSessionBusy?.(sessionId));
  }

  // ------------------------------------------------ awaitingBgDrain 单一真源

  markBgDrain(sessionId: string, onTimeout: () => void, onCancel?: () => void): void {
    if (this.bgDrains.has(sessionId)) return;
    const schedule = this.clock?.setTimeout ?? setTimeout;
    const timer = schedule(() => {
      this.bgDrains.delete(sessionId);
      this.host.onBgDrainChanged?.(sessionId, false, true);
      onTimeout();
    }, this.bgDrainMaxWaitMs);
    this.bgDrains.set(sessionId, { timer, onCancel });
    const key = this.sessionToKey.get(sessionId);
    const active = key ? this.attempts.get(key) : undefined;
    if (active && !active.settled) {
      active.state = 'bg-drain';
      active.updatedAt = this.nowMs();
    }
    this.host.onBgDrainChanged?.(sessionId, true, true);
    log.info('race', 'role turn withheld pending background drain', { sessionId });
  }

  unmarkBgDrain(sessionId: string, emitEvent = true): boolean {
    const entry = this.bgDrains.get(sessionId);
    if (!entry) return false;
    const clear = this.clock?.clearTimeout ?? clearTimeout;
    clear(entry.timer);
    this.bgDrains.delete(sessionId);
    this.host.onBgDrainChanged?.(sessionId, false, emitEvent);
    return true;
  }

  isAwaitingBgDrain(sessionId: string): boolean {
    return this.bgDrains.has(sessionId);
  }

  /** 若会话当前处于空闲 awaitingBgDrain（无适配器前程忙碌），仅摘除挂起并按 cancelled 回调，绝不透传 cancelTurn。 */
  consumeIdleBgDrainCancel(sessionId: string, foregroundBusy = this.isForegroundBusy(sessionId)): boolean {
    const entry = this.bgDrains.get(sessionId);
    if (!entry || foregroundBusy) return false;
    this.unmarkBgDrain(sessionId);
    if (entry.onCancel) queueMicrotask(() => entry.onCancel?.());
    return true;
  }

  dispose(): void {
    this.offDomainEvents?.();
    this.offDomainEvents = undefined;
    this.completingKeys.clear();
    for (const sid of [...this.bgDrains.keys()]) {
      this.unmarkBgDrain(sid);
    }
    for (const rw of [...this.retryWaits.values()]) {
      rw.abort('supersede');
    }
    for (const active of [...this.attempts.values()]) {
      if (!active.settled) active.supersede();
    }
  }
}
