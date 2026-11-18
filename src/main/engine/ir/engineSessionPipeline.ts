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
} from './questionKernel';
import { RetryKernelController, type RetryKernelControllerOptions } from './retryKernel';
import type { ShadowDualRunComparator } from './shadowComparator';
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

  private readonly clock: TurnSettlementClock;
  private bgState: BackgroundKernelState = createInitialBackgroundState();
  private bgTimer: unknown | undefined;
  private disposed = false;

  constructor(options: EngineSessionPipelineOptions) {
    this.engine = options.engine;
    this.sessionId = options.sessionId;
    this.clock = options.clock ?? DEFAULT_PIPELINE_CLOCK;
    this.profile = resolveProtocolProfile(options.profile, options.engineVersion);

    this.turnKernel = new TurnLifecycleKernel({
      sessionId: options.sessionId,
      emit: options.emit,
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

  /** 将纯解码结果推进到内核；校验告警自动落库，并在回合结束按配置收尾未答提问流。 */
  applyDecodeResult(result: WireDecodeResult, toolOpts?: Omit<ToolCardControllerCallOpts, 'emit'>): void {
    if (result.issues.length > 0) {
      reportProtocolIssues(
        result.issues.map((issue) => (issue.sessionId ? issue : { ...issue, sessionId: this.sessionId })),
      );
    }
    for (const intent of result.intents) {
      this.turnKernel.ingest(intent, toolOpts);
      if (
        intent.kind === 'turn.ended' &&
        this.profile.turnSettlement.settleOpenQuestionsOnTurnEnd &&
        this.question.pendingCount() > 0
      ) {
        this.question.submit({
          kind: 'question.control',
          op: 'turn-ended',
          turnId: intent.turnId,
          forceSettle: true,
        });
      }
    }
  }

  dispose(opts: CanonicalLifecycleDisposeOptions = {}): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearBgTimer();
    if (this.profile.turnSettlement.settleOpenQuestionsOnTurnEnd && this.question.pendingCount() > 0) {
      this.question.submit({ kind: 'question.control', op: 'turn-ended', forceSettle: true });
    }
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
