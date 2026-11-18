import type { EngineId, SessionStatus, TurnOrigin } from '@shared/types';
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

export interface BeginPromptOptions {
  /** 显式指定回合号；缺省由内核单调自增。 */
  turnId?: number;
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
  private lifecycleState: TurnLifecycleState;
  private nextTurnId = 0;
  private activeSettlement: PendingTurnSettlement | undefined;

  constructor(options: TurnLifecycleKernelOptions) {
    this.sessionId = options.sessionId;
    this.engine = options.engine;
    this.shadow = options.shadowComparator;
    this.lifecycleState = options.initialState ?? 'idle';

    this.canonical = new CanonicalLifecycleKernel({
      emit: (event) => {
        this.shadow?.recordKernel(event);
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
      !extraTurnActive &&
      !this.canonical.hasOpenTurn() &&
      this.lifecycleState !== 'error' &&
      this.lifecycleState !== 'closed'
    );
  }

  isDisposed(): boolean {
    return this.canonical.isDisposed();
  }

  isTurnRetired(turnId: number): boolean {
    return this.canonical.isTurnRetired(turnId);
  }

  advanceEpoch(): number {
    const prevKey = this.key();
    if (this.activeSettlement && !this.activeSettlement.settled) {
      const pending = this.activeSettlement;
      this.activeSettlement = undefined;
      pending.settled = true;
      pending.resolve({
        status: 'commandRejected',
        key: prevKey,
        reason: 'adapter-epoch-advanced',
        staleEpoch: true,
      });
    }
    return this.canonical.advanceEpoch();
  }

  /** 启动一次托管回合：仅在非 closed / 非 staleEpoch 且无悬空未决合同时受理。 */
  beginPrompt(opts: BeginPromptOptions = {}): PromptTurnHandle {
    const key = this.key();
    if (this.canonical.isDisposed() || this.lifecycleState === 'closed') {
      return this.rejectedHandle(key, 'kernel-closed', false);
    }
    if (opts.expectedEpoch !== undefined && opts.expectedEpoch !== key.adapterEpoch) {
      return this.rejectedHandle(key, `stale-epoch:${opts.expectedEpoch}!=${key.adapterEpoch}`, true);
    }

    const turnId = opts.turnId ?? this.nextTurnId + 1;
    if (turnId > this.nextTurnId) this.nextTurnId = turnId;
    else this.nextTurnId += 1;

    if (this.activeSettlement && !this.activeSettlement.settled) {
      this.activeSettlement.settled = true;
      this.activeSettlement.resolve({
        status: 'commandRejected',
        key: this.activeSettlement.key,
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
    this.activeSettlement = entry;

    if (opts.emitFrames !== false) {
      this.emitTurnStarted(turnId);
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
        if (this.activeSettlement === entry) this.activeSettlement = undefined;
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
            if (this.activeSettlement === entry) this.activeSettlement = undefined;
            resolvePromise({
              status: 'commandRejected',
              key,
              reason: 'stale-epoch-on-settle',
              staleEpoch: true,
            });
          }
          return;
        }
        if (this.canonical.isTurnRetired(turnId)) return;
        this.emitTurnEnded({ turnId, stopReason, ...extra });
      },
    };
  }

  /** 推进强类型 CanonicalFrame / NormalizedIntent，并维护 6 态与 Prompt 结算。 */
  ingest(frame: CanonicalFrame, toolOpts?: Omit<ToolCardControllerCallOpts, 'emit'>): void {
    const activeTurn = this.canonical.openTurnId();
    this.canonical.ingest(frame, toolOpts);

    if (this.canonical.isDisposed()) {
      this.lifecycleState = 'closed';
      return;
    }

    switch (frame.kind) {
      case 'turn.started':
        if (frame.turnId > this.nextTurnId) this.nextTurnId = frame.turnId;
        this.lifecycleState = 'running';
        break;
      case 'session.status':
        this.lifecycleState = frame.status;
        if (frame.status === 'closed' && this.activeSettlement && !this.activeSettlement.settled) {
          const pending = this.activeSettlement;
          this.activeSettlement = undefined;
          pending.settled = true;
          pending.resolve({
            status: 'commandRejected',
            key: pending.key,
            reason: frame.detail ?? 'session-closed',
          });
        }
        break;
      case 'permission.request':
        if (this.lifecycleState === 'running' || this.lifecycleState === 'idle') {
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
      case 'turn.ended':
        if (
          (this.lifecycleState === 'running' || this.lifecycleState === 'awaiting') &&
          !this.canonical.hasOpenTurn()
        ) {
          this.lifecycleState = 'idle';
        }
        if (
          this.activeSettlement &&
          !this.activeSettlement.settled &&
          this.activeSettlement.turnId === frame.turnId
        ) {
          const pending = this.activeSettlement;
          this.activeSettlement = undefined;
          pending.settled = true;
          pending.resolve({
            status: 'turnSettled',
            key: pending.key,
            turnId: frame.turnId,
            stopReason: frame.stopReason,
          });
        }
        break;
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
    if (this.activeSettlement && !this.activeSettlement.settled) {
      const pending = this.activeSettlement;
      this.activeSettlement = undefined;
      pending.settled = true;
      pending.resolve({
        status: 'commandRejected',
        key: pending.key,
        reason: opts.stopReason ?? 'disposed',
      });
    }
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
