import type { EngineId } from '@shared/types';
import {
  createInitialBackgroundState,
  reduceBackgroundKernel,
  type BackgroundKernelState,
  type BackgroundKernelStepResult,
  type BackgroundSnapshotItem,
  type ExtendedBackgroundEvidence,
} from './backgroundKernel';
import {
  CompactionKernelController,
  type CompactionKernelControllerOptions,
} from './compactionKernel';
import type { WireDecodeResult } from './decoderContract';
import type { CanonicalLifecycleDisposeOptions, EmittedEventSink } from './lifecycleKernel';
import { reportProtocolIssues } from './protocolIssue';
import {
  resolveProtocolProfile,
  type ProtocolProfile,
  type ResolvedProtocolProfile,
} from './protocolProfile';
import {
  QuestionKernelController,
  type QuestionKernelControllerOptions,
  type QuestionKernelStepResult,
  type QuestionSettleReason,
} from './questionKernel';
import { RetryKernelController, type RetryKernelControllerOptions } from './retryKernel';
import type { ShadowDualRunComparator } from './shadowComparator';
import { SteerKernelController, type SteerKernelControllerOptions } from './steerKernel';
import {
  SubagentCardKernelController,
  type SubagentCardKernelControllerOptions,
} from './subagentCardKernel';
import {
  TurnLifecycleKernel,
  type BeginPromptOptions,
  type PromptTurnHandle,
  type TurnLifecycleState,
} from './turnLifecycleKernel';
import {
  TurnSettlementController,
  type TurnSettlementClock,
} from './turnSettlementKernel';
import type { CanonicalFrame } from './types';
import { UsageKernelController } from './usageKernel';
import type { ToolCardController, ToolCardControllerCallOpts, ToolCardControllerOptions } from '../lifecycle/toolCardController';

export interface SettleQuestionsOnTurnEndOptions {
  /** 显式结清原因（缺省由 stopReason / userStopped 推导）。 */
  readonly reason?: QuestionSettleReason;
  readonly stopReason?: string;
  readonly userStopped?: boolean;
  readonly turnId?: number;
  /** 是否发 `permission.resolved`（缺省 true；turn-end 一律裸 resolved）。 */
  readonly emitResolved?: boolean;
  readonly skipOptionId?: string | null;
  readonly clearFlows?: boolean;
  readonly forceSettle?: boolean;
}

/** stopReason → K6 结清原因：只有 end_turn / background 是正常收尾。 */
export function questionSettleReasonOfStop(
  stopReason: string | undefined,
  userStopped?: boolean,
): QuestionSettleReason {
  if (userStopped === true) return 'cancel';
  if (stopReason === 'end_turn' || stopReason === 'background') return 'turn-end';
  if (stopReason === 'error') return 'error';
  if (stopReason === 'dispose') return 'dispose';
  return 'cancel';
}

export interface EngineSessionPipelineOptions {
  readonly engine: EngineId;
  readonly sessionId: string;
  readonly emit: EmittedEventSink;
  readonly profile: ProtocolProfile;
  readonly engineVersion?: string;
  readonly initialEpoch?: number;
  readonly initialState?: TurnLifecycleState;
  readonly initialTurnId?: number;
  readonly toolCards?: ToolCardController;
  readonly toolCardOptions?: Omit<ToolCardControllerOptions, 'emit'>;
  readonly validate?: boolean;
  readonly onInvalid?: 'throw' | 'warn';
  readonly onValidationError?: (frame: unknown, errors: readonly string[]) => void;
  readonly onLifecycleAnomaly?: (detail: string, frame?: CanonicalFrame) => void;
  readonly shadowComparator?: ShadowDualRunComparator;
  readonly clock?: TurnSettlementClock;
  readonly compactionOptions?: Omit<CompactionKernelControllerOptions, 'clock' | 'shadow'>;
  readonly retryOptions?: Omit<RetryKernelControllerOptions, 'clock' | 'shadow'>;
  readonly questionOptions?: Omit<QuestionKernelControllerOptions, 'clock' | 'shadow'>;
  readonly subagentCardOptions?: Omit<SubagentCardKernelControllerOptions, 'clock' | 'shadow'>;
  readonly steerOptions?: Omit<SteerKernelControllerOptions, 'clock' | 'initialEpoch'>;
}

const DEFAULT_PIPELINE_CLOCK: TurnSettlementClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    if (typeof (t as { unref?: () => void }).unref === 'function') {
      (t as { unref: () => void }).unref();
    }
    return t;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * EngineSessionPipeline — 由 `ProtocolProfile` 数据驱动的 K1–K7 + 多槽 `TurnLifecycleKernel` 统一会话管线。
 *
 * 零引擎 id 硬编码：所有静默窗、用量记账、压缩卡、重试、提问与后台生命周期参数
 * 一律通过 `resolveProtocolProfile(profile, engineVersion)` 自动装配并绑定到共享宿主内核。
 */
export class EngineSessionPipeline {
  readonly engine: EngineId;
  readonly sessionId: string;
  readonly profile: ResolvedProtocolProfile;
  readonly turnKernel: TurnLifecycleKernel;
  readonly settlement: TurnSettlementController;
  readonly usage: UsageKernelController;
  readonly compaction: CompactionKernelController;
  readonly retry: RetryKernelController;
  readonly question: QuestionKernelController;
  readonly subagentCard: SubagentCardKernelController;
  /** K8 steer 唯一权威账：确认幂等、撤回竞态与回合末取消归口。 */
  readonly steer: SteerKernelController;

  private readonly clock: TurnSettlementClock;
  private bgState: BackgroundKernelState = createInitialBackgroundState();
  private bgTimer: unknown | undefined;
  private disposed = false;

  constructor(options: EngineSessionPipelineOptions) {
    this.engine = options.engine;
    this.sessionId = options.sessionId;
    this.clock = options.clock ?? DEFAULT_PIPELINE_CLOCK;
    this.profile = resolveProtocolProfile(options.profile, options.engineVersion);

    // K8 的回合末取消必须发生在 `turn.ended` 送达宿主之前（契约 504：逐条
    // `steer.cancelled` 先于唯一 turn.ended）。TurnLifecycleKernel 的所有回合
    // 收尾（含 settlement / dispose）都汇到 emit 出口，故在此包装，而不是在
    // 每个适配器的收尾分支重复调用。
    const steerRef: { current?: SteerKernelController } = {};
    this.turnKernel = new TurnLifecycleKernel({
      sessionId: options.sessionId,
      emit: (event) => {
        if (event.type === 'turn.started') {
          steerRef.current?.onTurnStarted(event.turnId);
        }
        if (event.type === 'turn.ended') {
          steerRef.current?.onTurnEnded({
            turnId: event.turnId,
            stopReason: event.stopReason,
            userStopped: event.userStopped === true,
          });
        }
        options.emit(event);
      },
      engine: options.engine,
      initialEpoch: options.initialEpoch,
      initialState: options.initialState,
      toolCards: options.toolCards,
      toolCardOptions: options.toolCardOptions,
      validate: options.validate,
      onInvalid: options.onInvalid,
      onValidationError: options.onValidationError,
      onLifecycleAnomaly: options.onLifecycleAnomaly,
      shadowComparator: options.shadowComparator,
      onEpochAdvanced: () => this.steer.reset('epoch'),
    });

    const shadow = options.shadowComparator;
    this.settlement = new TurnSettlementController(
      this.profile.turnSettlement,
      this.turnKernel,
      this.clock,
      shadow,
      options.initialTurnId ?? 0,
    );
    this.usage = new UsageKernelController(this.profile.usage, this.turnKernel, this.clock, shadow);
    this.compaction = new CompactionKernelController(this.profile.compaction, this.turnKernel, {
      ...options.compactionOptions,
      clock: this.clock,
      shadow,
    });
    this.retry = new RetryKernelController(this.profile.retry, this.turnKernel, {
      ...options.retryOptions,
      clock: this.clock,
      shadow,
    });
    this.question = new QuestionKernelController(this.profile.question, this.turnKernel, {
      ...options.questionOptions,
      clock: this.clock,
      shadow,
    });
    this.subagentCard = new SubagentCardKernelController(this.profile.subagentCard, this.turnKernel, {
      ...options.subagentCardOptions,
      clock: this.clock,
      shadow,
    });
    this.steer = new SteerKernelController(this.profile.steer, this.turnKernel, {
      ...options.steerOptions,
      initialEpoch: options.initialEpoch,
      clock: {
        now: () => this.clock.now(),
        setTimeout: (fn, ms) => this.clock.setTimeout(fn, ms),
        clearTimeout: (handle) => this.clock.clearTimeout(handle),
      },
    });
    steerRef.current = this.steer;
  }

  backgroundState(): BackgroundKernelState {
    return this.bgState;
  }

  isDisposed(): boolean {
    return this.disposed || this.turnKernel.isDisposed();
  }

  beginPrompt(opts: BeginPromptOptions = {}): PromptTurnHandle {
    return this.turnKernel.beginPrompt(opts);
  }

  setStatus(status: TurnLifecycleState, detail?: string): void {
    this.turnKernel.setStatus(status, detail);
  }

  advanceEpoch(): number {
    this.clearBgTimer();
    this.submitBackground({ kind: 'bg.evidence.ext', op: 'quiet-reset', atMs: this.clock.now() });
    return this.turnKernel.advanceEpoch();
  }

  submitBackground(evidence: ExtendedBackgroundEvidence): BackgroundKernelStepResult {
    const res = reduceBackgroundKernel(
      this.bgState,
      evidence,
      this.profile.background,
      this.clock.now(),
    );
    this.bgState = res.state;
    for (const ev of res.events) {
      this.turnKernel.ingest(ev);
    }
    this.scheduleBgDeadline(res.nextDeadlineMs);
    return res;
  }

  /** 对账外部快照清单，清理已结束的历史后台任务并更新 K1 存活计数。 */
  reconcileSnapshot(items: readonly BackgroundSnapshotItem[]): BackgroundKernelStepResult {
    return this.submitBackground({
      kind: 'bg.evidence.ext',
      op: 'snapshot-reconcile',
      items,
      atMs: this.clock.now(),
    });
  }

  /**
   * 回合终态 / 取消 / dispose 的开放提问统一收口。
   *
   * K6 自己把 `permission.resolved` 推进 turnKernel；本方法只返回 settled ids/frames，
   * 调用方不得重复发帧（只用于写 tombstone、清本地台账等宿主侧副作用）。
   * 正常 end_turn/background 只收口回合级前台卡，会话级（background）卡存活；
   * 取消 / 错误 / dispose 全清。
   */
  settleQuestionsOnTurnEnd(opts: SettleQuestionsOnTurnEndOptions = {}): QuestionKernelStepResult {
    const reason = opts.reason ?? questionSettleReasonOfStop(opts.stopReason, opts.userStopped);
    // abort / error / dispose 始终强制收口；正常 end_turn/background 缺省从
    // profile.question 派生（与 K6 的真实行为一致，不写“假档”）。
    const forced = reason === 'cancel' || reason === 'error' || reason === 'dispose';
    const forceSettle = forced
      ? true
      : (opts.forceSettle ?? this.profile.question.settleOpenOnTurnEnd);
    const emitResolved = forced
      ? true
      : (opts.emitResolved ?? this.profile.question.emitResolvedOnSettleOpen === true);
    return this.question.submit({
      kind: 'question.control',
      op: 'turn-ended',
      reason,
      ...(opts.turnId === undefined ? {} : { turnId: opts.turnId }),
      forceSettle,
      emitResolved,
      ...(opts.skipOptionId !== undefined ? { skipOptionId: opts.skipOptionId } : {}),
      ...(opts.clearFlows !== undefined ? { clearFlows: opts.clearFlows } : {}),
    });
  }

  /** 将纯解码结果推进到内核；校验告警自动落库，并在回合结束统一收口开放提问。 */
  applyDecodeResult(result: WireDecodeResult, toolOpts?: Omit<ToolCardControllerCallOpts, 'emit'>): void {
    if (result.issues.length > 0) {
      reportProtocolIssues(
        result.issues.map((issue) => (issue.sessionId ? issue : { ...issue, sessionId: this.sessionId })),
      );
    }
    for (const intent of result.intents) {
      this.turnKernel.ingest(intent, toolOpts);
      if (intent.kind === 'turn.ended' && this.profile.turnSettlement.settleOpenQuestionsOnTurnEnd) {
        // K6 发裸 resolved（不重复发 frame）；settled ids/frames 由需要写 tombstone 的
        // 适配器从返回值 / 自身快照获取。
        this.settleQuestionsOnTurnEnd({
          stopReason: intent.stopReason,
          userStopped: intent.userStopped === true,
          turnId: intent.turnId,
        });
      }
    }
  }

  dispose(opts: CanonicalLifecycleDisposeOptions = {}): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearBgTimer();
    // steer 账先清（含等待器），再让 settlement / turnKernel 收尾：dispose 后
    // 不再有确认通道，也不补发 steer.cancelled。
    this.steer.reset('dispose');
    // dispose 无条件全清开放交互（与 profile 无关）：销毁后不再有任何作答通道。
    this.settleQuestionsOnTurnEnd({ reason: 'dispose', emitResolved: true });
    this.settlement.submit({
      kind: 'turn.settlement',
      op: 'disposed',
      ...(opts.settleOpenTurn !== undefined ? { settleOpenTurn: opts.settleOpenTurn } : {}),
      stopReason: opts.stopReason,
    });
    this.turnKernel.dispose(opts);
  }

  private clearBgTimer(): void {
    if (this.bgTimer !== undefined) {
      this.clock.clearTimeout(this.bgTimer);
      this.bgTimer = undefined;
    }
  }

  private scheduleBgDeadline(nextDeadlineMs: number | null | undefined): void {
    if (nextDeadlineMs === undefined) return;
    this.clearBgTimer();
    if (nextDeadlineMs === null || this.disposed) return;
    const delay = Math.max(1, nextDeadlineMs - this.clock.now());
    this.bgTimer = this.clock.setTimeout(() => {
      this.bgTimer = undefined;
      if (this.disposed) return;
      this.submitBackground({ kind: 'bg.evidence', action: 'ttl-sweep', atMs: this.clock.now() });
    }, delay);
  }
}
