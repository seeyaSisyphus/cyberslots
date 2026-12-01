import type { EngineId, SessionStatus, TurnOrigin } from '@shared/types';
import { isBlockingInteraction } from '@shared/interactionPolicy';
import type { ToolCardController, ToolCardControllerCallOpts, ToolCardControllerOptions } from '../lifecycle/toolCardController';
import type { SweepReason, ToolCardState } from '../lifecycle/toolCardRegistry';
import type { NormalizedIntent, WireDecodeResult } from './decoderContract';
import {
  CanonicalLifecycleKernel,
  type CanonicalLifecycleDisposeOptions,
  type EmittedEventSink,
} from './lifecycleKernel';
import { reportProtocolIssues } from './protocolIssue';
import { ShadowDualRunComparator } from './shadowComparator';
import type { CanonicalFrame } from './types';
/** 宿主托管 TurnLifecycleKernel 的 6 个显式会话状态（与 `SessionStatus` 对齐）。 */
export type TurnLifecycleState = 'starting' | 'idle' | 'running' | 'awaiting' | 'error' | 'closed';

/** 内核与每个回合交互的唯一键：绑定会话 id 与适配器代次。 */
export interface TurnKernelKey {
  readonly sessionId: string;
  readonly adapterEpoch: number;
}

export type PromptTurnOutcome =
  | { status: 'commandAccepted'; key: TurnKernelKey; turnId: number }
  | { status: 'commandRejected'; key: TurnKernelKey; reason: string; staleEpoch?: boolean }
  | { status: 'turnSettled'; key: TurnKernelKey; turnId: number; stopReason: string };

/** 多槽并发回合的槽位分类（BP-ENG-020：防止自发后台/压缩回合覆盖前台主槽）。 */
export type TurnSlotKind = 'foreground' | 'spontaneous-bg' | 'compact';

export interface TurnSlotState {
  readonly localTurnId: number;
  readonly kind: TurnSlotKind;
  readonly origin: TurnOrigin;
  readonly status: 'open' | 'settled' | 'rejected';
  readonly engineTurnId?: string;
  readonly settledReason?: string;
}

export interface BeginPromptOptions {
  /** 显式指定回合号；缺省由内核单调自增。 */
  turnId?: number;
  /** 槽位类别；缺省 `'foreground'`。 */
  kind?: TurnSlotKind;
  /** 可选：创建槽位时预绑定引擎原生 turnId。 */
  engineTurnId?: string;
  /** 调用方预期代次；与当前代次不等时拒绝派单，防跨重启误发。 */
  expectedEpoch?: number;
  /** 是否同时发射 `turn.started` 与 `session.status('running')`。默认 true。 */
  emitFrames?: boolean;
}

export interface PromptTurnHandle {
  readonly key: TurnKernelKey;
  readonly initial: PromptTurnOutcome;
  /** 等候该回合进入 `turnSettled` 或 `commandRejected` 终态。 */
  whenSettled(): Promise<PromptTurnOutcome>;
  /** 若投递尚未结案且命令失败，主动以 rejected 结束该 handle。 */
  reject(reason: string): void;
  /** 若回合仍在运行，主动以指定 stopReason 结算回合（幂等）。 */
  settle(stopReason: string, extra?: Omit<Extract<CanonicalFrame, { kind: 'turn.ended' }>, 'kind' | 'turnId' | 'stopReason'>): void;
}

export { ShadowDualRunComparator, type ShadowDualRunOptions, type ShadowMismatch } from './shadowComparator';

export interface TurnLifecycleKernelOptions {
  readonly sessionId: string;
  readonly emit: EmittedEventSink;
  readonly engine?: EngineId;
  readonly initialEpoch?: number;
  readonly initialState?: TurnLifecycleState;
  readonly toolCards?: ToolCardController;
  readonly toolCardOptions?: Omit<ToolCardControllerOptions, 'emit'>;
  readonly validate?: boolean;
  readonly onInvalid?: 'throw' | 'warn';
  readonly onValidationError?: (frame: unknown, errors: readonly string[]) => void;
  readonly onLifecycleAnomaly?: (detail: string, frame?: CanonicalFrame) => void;
  /** 可选：挂接影子双跑器接收每一次 kernel 输出，用于渐进收敛验证。 */
  readonly shadowComparator?: ShadowDualRunComparator;
  readonly onEpochAdvanced?: () => void;
}

interface PendingTurnSettlement {
  readonly key: TurnKernelKey;
  readonly turnId: number;
  settled: boolean;
  resolve: (outcome: PromptTurnOutcome) => void;
}

/**
 * TurnLifecycleKernel —— 按 `(sessionId, adapterEpoch)` 键控的宿主权威回合状态机。
 *
 * 收编各适配器散落的 `turn.started / turn.ended / session.status` 手工维护：
 *  · 明确 6 态（`starting | idle | running | awaiting | error | closed`）；
 *  · `beginPrompt()` 提供 3 态结果（`commandAccepted` / `commandRejected` / `turnSettled`）
 *    并锁定创建时代次，重启/dispose 后的过期回执自动被代次隔离；
 *  · 消费纯解码器产出的 `WireDecodeResult { intents, issues }`，零静默丢帧。
 */
export class TurnLifecycleKernel {
  readonly sessionId: string;
  readonly engine: EngineId | undefined;
  readonly canonical: CanonicalLifecycleKernel;
  readonly toolCards: ToolCardController;

  private readonly shadow: ShadowDualRunComparator | undefined;
  private readonly onLifecycleAnomaly: ((detail: string, frame?: CanonicalFrame) => void) | undefined;
  private readonly onEpochAdvanced: (() => void) | undefined;
  private lifecycleState: TurnLifecycleState;
  /** 仅追踪经由 `canonical` 真实对外发射过的 `session.status`（决不从 `initialState` 或 `turn.ended` 推定）。 */
  private emittedStatus: TurnLifecycleState | undefined = undefined;
  private nextTurnId = 0;
  private activeSettlement: PendingTurnSettlement | undefined;
  private readonly settlementsByTurn = new Map<number, PendingTurnSettlement>();
  private readonly slots = new Map<number, TurnSlotState>();
  private readonly engineTurnIdToLocal = new Map<string, number>();

  constructor(options: TurnLifecycleKernelOptions) {
    this.sessionId = options.sessionId;
    this.engine = options.engine;
    this.shadow = options.shadowComparator;
    this.onLifecycleAnomaly = options.onLifecycleAnomaly;
    this.onEpochAdvanced = options.onEpochAdvanced;
    this.lifecycleState = options.initialState ?? 'idle';

    this.canonical = new CanonicalLifecycleKernel({
      emit: (event) => {
        this.shadow?.recordKernel(event);
        if (event.type === 'session.status') {
          this.emittedStatus = event.status;
        } else if (event.type === 'turn.started' && this.emittedStatus === 'idle') {
          // 新回合开跑时复位 idle 发射闩，确保未另发 `running` 帧的回合收尾仍可补发唯一 idle。
          this.emittedStatus = undefined;
        }
        options.emit(event);
      },
      ...(options.engine !== undefined ? { engine: options.engine } : {}),
      sessionId: options.sessionId,
      ...(options.initialEpoch !== undefined ? { initialEpoch: options.initialEpoch } : {}),
      ...(options.toolCards !== undefined ? { toolCards: options.toolCards } : {}),
      ...(options.toolCardOptions !== undefined ? { toolCardOptions: options.toolCardOptions } : {}),
      ...(options.validate !== undefined ? { validate: options.validate } : {}),
      ...(options.onInvalid !== undefined ? { onInvalid: options.onInvalid } : {}),
      ...(options.onValidationError !== undefined ? { onValidationError: options.onValidationError } : {}),
      ...(options.onLifecycleAnomaly !== undefined ? { onLifecycleAnomaly: options.onLifecycleAnomaly } : {}),
    });
    this.toolCards = this.canonical.toolCards;
  }

  key(): TurnKernelKey {
    return { sessionId: this.sessionId, adapterEpoch: this.canonical.currentEpoch() };
  }

  keyString(): string {
    return `${this.sessionId}:${this.canonical.currentEpoch()}`;
  }

  currentEpoch(): number {
    return this.canonical.currentEpoch();
  }

  /** 当前 6 态生命周期值（`starting | idle | running | awaiting | error | closed`）。 */
  state(): TurnLifecycleState {
    return this.lifecycleState;
  }

  currentState(): SessionStatus {
    return this.lifecycleState;
  }

  openTurnId(): number | undefined {
    return this.canonical.openTurnId();
  }

  hasOpenTurn(): boolean {
    return this.canonical.hasOpenTurn();
  }

  shouldEmitIdleOnFinally(disposed: boolean, extraTurnActive = false): boolean {
    return (
      !disposed &&
      !this.canonical.isDisposed() &&
      !extraTurnActive &&
      !this.canonical.hasOpenTurn() &&
      this.lifecycleState !== 'error' &&
      this.lifecycleState !== 'closed' &&
      this.emittedStatus !== 'idle' &&
      this.emittedStatus !== 'error' &&
      this.emittedStatus !== 'closed'
    );
  }

  /** 若会话已完全静默且尚未发射 `idle` / 终态，则发射唯一 `session.status('idle')`。 */
  emitIdleIfQuiescent(disposed: boolean, extraTurnActive = false): boolean {
    if (!this.shouldEmitIdleOnFinally(disposed, extraTurnActive)) return false;
    this.setStatus('idle');
    return true;
  }

  isDisposed(): boolean {
    return this.canonical.isDisposed();
  }

  isTurnRetired(turnId: number): boolean {
    return this.canonical.isTurnRetired(turnId);
  }

  /** 判断某本地回合槽位是否已锁定（settled/rejected/retired）；锁定后阻断迟到帧劫持。 */
  isSlotLocked(localTurnId: number): boolean {
    const slot = this.slots.get(localTurnId);
    if (slot && slot.status !== 'open') return true;
    return this.canonical.isTurnRetired(localTurnId);
  }

  /** 绑定引擎原生 turnId（字符串或数字）到对应本地回合槽；已锁定槽拒绝绑定。 */
  bindEngineTurnId(localTurnId: number, engineTurnId: string | number): boolean {
    const eid = String(engineTurnId);
    const existing = this.slots.get(localTurnId);
    if (existing && existing.status !== 'open') {
      this.onLifecycleAnomaly?.(`locked-slot-bind:${localTurnId}:${eid}`);
      return false;
    }
    this.engineTurnIdToLocal.set(eid, localTurnId);
    if (existing) {
      this.slots.set(localTurnId, { ...existing, engineTurnId: eid });
    }
    return true;
  }

  resolveTurnId(engineOrLocalTurnId?: number | string): number | undefined {
    if (engineOrLocalTurnId === undefined) return this.openTurnId();
    if (typeof engineOrLocalTurnId === 'number') return engineOrLocalTurnId;
    const mapped = this.engineTurnIdToLocal.get(engineOrLocalTurnId);
    if (mapped !== undefined) return mapped;
    const parsed = Number(engineOrLocalTurnId);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
  }

  slotForTurnId(localTurnId: number): TurnSlotState | undefined {
    return this.slots.get(localTurnId);
  }

  slotForEngineTurnId(engineTurnId: string | number): TurnSlotState | undefined {
    const localId = this.engineTurnIdToLocal.get(String(engineTurnId));
    return localId !== undefined ? this.slots.get(localId) : undefined;
  }

  openSlots(): readonly TurnSlotState[] {
    return [...this.slots.values()].filter((s) => s.status === 'open');
  }

  allSlots(): readonly TurnSlotState[] {
    return [...this.slots.values()];
  }

  /**
   * 推进适配器代次并拒绝未决 settlement 合同。
   * 注意：契约要求本方法严禁代发 `turn.ended`，且刻意保留 `canonical.openTurnIds`
   * （见 `ir.test.ts` 与 `p3.epochStaleIsolation`）；在途回合须由宿主对账/收尾显式发出 `turn.ended` 闭合。
   */
  advanceEpoch(): number {
    const prevKey = this.key();
    for (const [turnId, pending] of this.settlementsByTurn.entries()) {
      if (!pending.settled) {
        pending.settled = true;
        pending.resolve({
          status: 'commandRejected',
          key: prevKey,
          reason: 'adapter-epoch-advanced',
          staleEpoch: true,
        });
      }
      const slot = this.slots.get(turnId);
      if (slot && slot.status === 'open') {
        this.slots.set(turnId, { ...slot, status: 'rejected', settledReason: 'adapter-epoch-advanced' });
      }
    }
    this.settlementsByTurn.clear();
    this.activeSettlement = undefined;
    const epoch = this.canonical.advanceEpoch();
    this.onEpochAdvanced?.();
    return epoch;
  }

  /** 启动一次托管回合：仅在非 closed / 非 staleEpoch 时受理；多槽并发互不挤兑，前台重发按旧语义替换前一个前台未决合同。 */
  beginPrompt(opts: BeginPromptOptions = {}): PromptTurnHandle {
    const key = this.key();
    if (this.canonical.isDisposed() || this.lifecycleState === 'closed') {
      return this.rejectedHandle(key, 'kernel-closed', false);
    }
    if (opts.expectedEpoch !== undefined && opts.expectedEpoch !== key.adapterEpoch) {
      return this.rejectedHandle(key, `stale-epoch:${opts.expectedEpoch}!=${key.adapterEpoch}`, true);
    }

    const slotKind: TurnSlotKind = opts.kind ?? 'foreground';
    const slotOrigin: TurnOrigin = slotKind === 'foreground' ? 'user' : 'background';
    const turnId = opts.turnId ?? this.nextTurnId + 1;
    if (turnId > this.nextTurnId) this.nextTurnId = turnId;
    else this.nextTurnId += 1;

    if (slotKind === 'foreground' && this.activeSettlement && !this.activeSettlement.settled) {
      const prev = this.activeSettlement;
      prev.settled = true;
      this.settlementsByTurn.delete(prev.turnId);
      prev.resolve({
        status: 'commandRejected',
        key: prev.key,
        reason: 'superseded-by-new-prompt',
      });
      this.activeSettlement = undefined;
    }

    let resolvePromise!: (outcome: PromptTurnOutcome) => void;
    const promise = new Promise<PromptTurnOutcome>((resolve) => {
      resolvePromise = resolve;
    });
    const entry: PendingTurnSettlement = {
      key,
      turnId,
      settled: false,
      resolve: resolvePromise,
    };
    this.settlementsByTurn.set(turnId, entry);
    if (slotKind === 'foreground') {
      this.activeSettlement = entry;
    }

    this.slots.set(turnId, {
      localTurnId: turnId,
      kind: slotKind,
      origin: slotOrigin,
      status: 'open',
      ...(opts.engineTurnId !== undefined ? { engineTurnId: opts.engineTurnId } : {}),
    });
    if (opts.engineTurnId !== undefined) {
      this.engineTurnIdToLocal.set(opts.engineTurnId, turnId);
    }

    if (opts.emitFrames !== false) {
      this.emitTurnStarted(turnId, slotKind === 'foreground' ? undefined : slotOrigin);
      this.setStatus('running');
    } else {
      this.lifecycleState = 'running';
    }

    const initial: PromptTurnOutcome = { status: 'commandAccepted', key, turnId };
    return {
      key,
      initial,
      whenSettled: () => promise,
      reject: (reason: string) => {
        if (entry.settled) return;
        entry.settled = true;
        this.settlementsByTurn.delete(turnId);
        if (this.activeSettlement === entry) this.activeSettlement = undefined;
        const slot = this.slots.get(turnId);
        if (slot && slot.status === 'open') {
          this.slots.set(turnId, { ...slot, status: 'rejected', settledReason: reason });
        }
        resolvePromise({
          status: 'commandRejected',
          key,
          reason,
          staleEpoch: key.adapterEpoch !== this.canonical.currentEpoch(),
        });
      },
      settle: (stopReason, extra) => {
        if (key.adapterEpoch !== this.canonical.currentEpoch()) {
          if (!entry.settled) {
            entry.settled = true;
            this.settlementsByTurn.delete(turnId);
            if (this.activeSettlement === entry) this.activeSettlement = undefined;
            const slot = this.slots.get(turnId);
            if (slot && slot.status === 'open') {
              this.slots.set(turnId, { ...slot, status: 'rejected', settledReason: 'stale-epoch-on-settle' });
            }
            resolvePromise({
              status: 'commandRejected',
              key,
              reason: 'stale-epoch-on-settle',
              staleEpoch: true,
            });
          }
          return;
        }
        if (this.isSlotLocked(turnId)) return;
        this.emitTurnEnded({ turnId, stopReason, ...extra });
      },
    };
  }

  /** 推进强类型 CanonicalFrame / NormalizedIntent，并维护多槽隔离、6 态与 Prompt 结算。 */
  ingest(frame: CanonicalFrame, toolOpts?: Omit<ToolCardControllerCallOpts, 'emit'>): void {
    const frameTurnId =
      'turnId' in frame && typeof frame.turnId === 'number' ? frame.turnId : undefined;
    if (frameTurnId !== undefined) {
      if (frame.kind === 'turn.started' && this.isSlotLocked(frameTurnId)) {
        this.onLifecycleAnomaly?.(`locked-slot-reopen:${frameTurnId}`, frame);
        return;
      }
      if (
        (frame.kind === 'text.delta' ||
          frame.kind === 'thinking.delta' ||
          frame.kind === 'thinking.promote' ||
          frame.kind === 'text.continued') &&
        this.isSlotLocked(frameTurnId)
      ) {
        this.onLifecycleAnomaly?.(`late-frame-on-settled-slot:${frame.kind}:${frameTurnId}`, frame);
        return;
      }
    }

    const activeTurn = this.canonical.openTurnId();
    const wasRetired = frame.kind === 'turn.ended' && this.canonical.isTurnRetired(frame.turnId);
    this.canonical.ingest(frame, toolOpts);

    if (this.canonical.isDisposed()) {
      this.lifecycleState = 'closed';
      return;
    }

    switch (frame.kind) {
      case 'turn.started': {
        if (frame.turnId > this.nextTurnId) this.nextTurnId = frame.turnId;
        if (!this.slots.has(frame.turnId)) {
          const origin: TurnOrigin = frame.origin ?? 'user';
          const kind: TurnSlotKind = origin === 'background' ? 'spontaneous-bg' : 'foreground';
          this.slots.set(frame.turnId, {
            localTurnId: frame.turnId,
            kind,
            origin,
            status: 'open',
          });
        }
        this.lifecycleState = 'running';
        break;
      }
      case 'session.status':
        this.lifecycleState = frame.status;
        if (frame.status === 'closed') {
          for (const [tid, pending] of this.settlementsByTurn.entries()) {
            if (!pending.settled) {
              pending.settled = true;
              pending.resolve({
                status: 'commandRejected',
                key: pending.key,
                reason: frame.detail ?? 'session-closed',
              });
            }
            const slot = this.slots.get(tid);
            if (slot && slot.status === 'open') {
              this.slots.set(tid, { ...slot, status: 'rejected', settledReason: frame.detail ?? 'session-closed' });
            }
          }
          this.settlementsByTurn.clear();
          this.activeSettlement = undefined;
        }
        break;
      case 'permission.request':
        if (isBlockingInteraction(frame) && (this.lifecycleState === 'running' || this.lifecycleState === 'idle')) {
          this.lifecycleState = 'awaiting';
        }
        break;
      case 'permission.resolved':
        if (this.lifecycleState === 'awaiting' && this.canonical.openTurnId() !== undefined) {
          this.lifecycleState = 'running';
        }
        break;
      case 'error':
        if (activeTurn === undefined && this.lifecycleState !== 'closed') {
          this.lifecycleState = 'error';
        }
        break;
      case 'turn.ended': {
        if (!wasRetired) {
          const existingSlot = this.slots.get(frame.turnId);
          this.slots.set(frame.turnId, {
            localTurnId: frame.turnId,
            kind: existingSlot?.kind ?? 'foreground',
            origin: existingSlot?.origin ?? 'user',
            status: 'settled',
            settledReason: frame.stopReason,
            ...(existingSlot?.engineTurnId ? { engineTurnId: existingSlot.engineTurnId } : {}),
          });
          const pending = this.settlementsByTurn.get(frame.turnId);
          if (pending && !pending.settled) {
            this.settlementsByTurn.delete(frame.turnId);
            if (this.activeSettlement === pending) this.activeSettlement = undefined;
            pending.settled = true;
            pending.resolve({
              status: 'turnSettled',
              key: pending.key,
              turnId: frame.turnId,
              stopReason: frame.stopReason,
            });
          }
        }
        if (
          (this.lifecycleState === 'running' || this.lifecycleState === 'awaiting') &&
          !this.canonical.hasOpenTurn()
        ) {
          this.lifecycleState = 'idle';
        }
        break;
      }
    }
  }

  applyIntent(intent: NormalizedIntent, toolOpts?: Omit<ToolCardControllerCallOpts, 'emit'>): void {
    this.ingest(intent, toolOpts);
  }

  ingestAll(frames: readonly CanonicalFrame[]): void {
    for (const frame of frames) {
      this.ingest(frame);
    }
  }

  applyDecodeResult(result: WireDecodeResult, toolOpts?: Omit<ToolCardControllerCallOpts, 'emit'>): void {
    if (result.issues.length > 0) {
      reportProtocolIssues(
        result.issues.map((issue) => (issue.sessionId ? issue : { ...issue, sessionId: this.sessionId })),
      );
    }
    for (const intent of result.intents) {
      this.ingest(intent, toolOpts);
    }
  }

  setStatus(status: TurnLifecycleState, detail?: string): void {
    this.ingest({
      kind: 'session.status',
      status,
      ...(detail !== undefined ? { detail } : {}),
    });
  }

  emitTurnStarted(turnId: number, origin?: TurnOrigin): void {
    this.ingest({ kind: 'turn.started', turnId, ...(origin !== undefined ? { origin } : {}) });
  }

  emitTurnEnded(payload: Omit<Extract<CanonicalFrame, { kind: 'turn.ended' }>, 'kind'>): void {
    this.ingest({ kind: 'turn.ended', ...payload });
  }

  getToolCard(toolCallId: string): ToolCardState | undefined {
    return this.canonical.getToolCard(toolCallId);
  }

  sweepOpenTools(reason: SweepReason): readonly ToolCardState[] {
    return this.canonical.sweepOpenTools(reason);
  }

  resetToolCards(opts?: { keepSettled?: boolean }): void {
    this.canonical.resetToolCards(opts);
  }

  dispose(opts: CanonicalLifecycleDisposeOptions = {}): void {
    this.canonical.dispose(opts);
    this.lifecycleState = 'closed';
    for (const [tid, pending] of this.settlementsByTurn.entries()) {
      if (!pending.settled) {
        pending.settled = true;
        pending.resolve({
          status: 'commandRejected',
          key: pending.key,
          reason: opts.stopReason ?? 'disposed',
        });
      }
      const slot = this.slots.get(tid);
      if (slot && slot.status === 'open') {
        this.slots.set(tid, { ...slot, status: 'rejected', settledReason: opts.stopReason ?? 'disposed' });
      }
    }
    this.settlementsByTurn.clear();
    this.activeSettlement = undefined;
  }

  private rejectedHandle(key: TurnKernelKey, reason: string, staleEpoch: boolean): PromptTurnHandle {
    const initial: PromptTurnOutcome = { status: 'commandRejected', key, reason, staleEpoch };
    return {
      key,
      initial,
      whenSettled: () => Promise.resolve(initial),
      reject: () => undefined,
      settle: () => undefined,
    };
  }
}
