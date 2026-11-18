import type { UsageInfo } from '@shared/types';
import {
  TurnSettlementController,
  type CanonicalLifecycleKernel,
  type TurnLifecycleKernel,
  type TurnSettlementKernelProfile,
} from '../ir';
import type { TurnWatchdog } from '../turnWatchdog';
import type { AcpConfigOptionLike } from './acpWire';
import type { AcpSessionCore } from './acpSessionCore';

export interface AcpTurnEndMeta {
  readonly error?: { message: string; code?: string; transient?: boolean; quotaExhausted?: boolean };
  readonly backgroundPending?: boolean;
  readonly resolvedModel?: string;
  readonly showStats?: boolean;
}

const DEFAULT_ACP_TURN_SETTLEMENT_PROFILE: TurnSettlementKernelProfile = {
  quietWindowMs: 2_000,
  selfResumedQuietMs: 30_000,
  noOpVerifyMs: 45_000,
  supportsSpontaneousTurns: true,
  spontaneousStopReason: 'background',
  continuationFlagMode: 'spontaneous',
  supportsNoOpReplayGuard: true,
  spontaneousShowStats: false,
  keepDurationKey: true,
  keepUsageKey: false,
  errorCodeFallbackToMessage: true,
  watchdogKillStopReason: 'error',
  settleOpenQuestionsOnTurnEnd: false,
};

export interface AcpTurnContext {
  readonly turnId: number;
  readonly startedAt: number;
  readonly selfResumed: boolean;
}

export interface AcpTurnEndContext extends AcpTurnContext {
  readonly stopReason: string;
  readonly durationMs: number;
  readonly usage?: UsageInfo;
}

/**
 * 转录尾随同步插件钩子（Antigravity 自起/空闲唤醒后转录追帧等异构行为）。
 */
export interface TranscriptSyncPlugin {
  readonly name: 'transcript-sync';
  onTurnStart?(ctx: AcpTurnContext): void;
  onPromptDispatch?(ctx: AcpTurnContext): void;
  onTurnEnd?(ctx: AcpTurnEndContext): void;
  onDispose?(): void;
}

/**
 * 后台命令与队列感知插件钩子（后台任务挂账交接、QueueNotice/Steer 排空等）。
 */
export interface BackgroundCommandPlugin {
  readonly name: 'background-command';
  onBeforeTurnStart?(opts: { selfResumed: boolean }): void;
  onTurnStart?(ctx: AcpTurnContext): void;
  onBeforeTurnEnd?(ctx: AcpTurnEndContext): void;
  onTurnEnd?(ctx: AcpTurnEndContext): void;
  onCancel?(ctx: AcpTurnContext): void;
  onDispose?(): void;
}

export type AcpTurnPlugin = TranscriptSyncPlugin | BackgroundCommandPlugin;

export interface AcpTurnDriverOptions<
  TPerm,
  TConfigOpt extends AcpConfigOptionLike = AcpConfigOptionLike,
> {
  core: AcpSessionCore<TPerm, TConfigOpt>;
  kernel: TurnLifecycleKernel | CanonicalLifecycleKernel;
  watchdog: TurnWatchdog;
  turnSettlement?: TurnSettlementKernelProfile;
  turnSettlementController?: TurnSettlementController;
  plugins?: readonly AcpTurnPlugin[];
  now?: () => number;
  /** 回合结束前准备附加元数据（如错误、backgroundPending、resolvedModel 等）。 */
  prepareTurnEnd?: (ctx: AcpTurnEndContext) => AcpTurnEndMeta | undefined;
  /** 撤销回合内挂起审批。 */
  onCancelPermissions?: (reason: 'turn-end' | 'cancel' | 'dispose') => void;
  onAdoptSelfResumed?: (reason: string, turnId: number) => void;
}

/**
 * 组合式 ACP 回合驱动（Stage 3B + K2 TurnSettlementKernel）：
 * 统一托管 AG / Qoder 的回合序号、活跃状态、看门狗租约、`AcpSessionCore` 状态复位、
 * `TurnSettlementController` + `CanonicalLifecycleKernel` 结算事件以及可插拔插件钩子。
 */
export class AcpTurnDriver<
  TPerm,
  TConfigOpt extends AcpConfigOptionLike = AcpConfigOptionLike,
> {
  readonly turnSettlement: TurnSettlementController;

  private readonly now: () => number;
  private readonly plugins: readonly AcpTurnPlugin[];
  private selfResumedCleared = false;
  private finishing = false;

  get turnId(): number {
    return this.turnSettlement.turnId;
  }

  get turnActive(): boolean {
    return !this.finishing && this.turnSettlement.isTurnActive();
  }

  get turnStartAt(): number {
    return this.turnSettlement.startedAtMs;
  }

  get selfResumed(): boolean {
    return !this.selfResumedCleared && this.turnSettlement.isSpontaneous();
  }

  set selfResumed(value: boolean) {
    this.selfResumedCleared = !value;
  }

  constructor(private readonly opts: AcpTurnDriverOptions<TPerm, TConfigOpt>) {
    this.now = opts.now ?? (() => Date.now());
    this.plugins = opts.plugins ?? [];
    this.turnSettlement =
      opts.turnSettlementController ??
      new TurnSettlementController(
        opts.turnSettlement ?? DEFAULT_ACP_TURN_SETTLEMENT_PROFILE,
      opts.kernel,
      {
        now: this.now,
        setTimeout: () => 0,
        clearTimeout: () => undefined,
      },
    );
  }

  startTurn(opts?: { selfResumed?: boolean; adoptReason?: string }): number {
    const isSelfResumed = Boolean(opts?.selfResumed);
    for (const plugin of this.plugins) {
      if (plugin.name === 'background-command') {
        plugin.onBeforeTurnStart?.({ selfResumed: isSelfResumed });
      }
    }
    this.selfResumedCleared = false;
    this.opts.core.resetTurnState();

    if (isSelfResumed) {
      this.turnSettlement.submit({
        kind: 'turn.settlement',
        op: 'spontaneous-started',
        origin: 'continuation',
        backgroundKind: 'task',
      });
    } else {
      const nextTurnId = this.turnSettlement.turnId + 1;
      if ('beginPrompt' in this.opts.kernel) {
        this.opts.kernel.beginPrompt({ turnId: nextTurnId, emitFrames: false });
      }
      this.turnSettlement.submit({
        kind: 'turn.settlement',
        op: 'prompt-dispatched',
        turnId: nextTurnId,
        exactTurnId: true,
        origin: 'user',
        keepDurationKey: true,
      });
    }

    const ctx: AcpTurnContext = {
      turnId: this.turnSettlement.turnId,
      startedAt: this.turnSettlement.startedAtMs,
      selfResumed: isSelfResumed,
    };
    this.opts.watchdog.arm();

    if (isSelfResumed && opts?.adoptReason) {
      this.opts.onAdoptSelfResumed?.(opts.adoptReason, ctx.turnId);
    }
    for (const plugin of this.plugins) {
      plugin.onTurnStart?.(ctx);
    }
    return ctx.turnId;
  }

  markPromptDispatch(): void {
    if (!this.turnActive) return;
    const ctx: AcpTurnContext = {
      turnId: this.turnSettlement.turnId,
      startedAt: this.turnSettlement.startedAtMs,
      selfResumed: this.selfResumed,
    };
    for (const plugin of this.plugins) {
      if (plugin.name === 'transcript-sync') {
        plugin.onPromptDispatch?.(ctx);
      }
    }
  }

  resolveTurnId(turnId?: number): number {
    return turnId ?? this.turnSettlement.turnId;
  }

  waitTurnDone(): Promise<void> {
    if (!this.turnActive) return Promise.resolve();
    return this.turnSettlement.createPromptWaiter();
  }

  finishTurn(stopReason: string, opts?: { emitIdle?: boolean }): AcpTurnEndContext | undefined {
    if (this.finishing || !this.turnSettlement.isTurnActive()) return undefined;
    const turnId = this.turnSettlement.turnId;
    const startedAt = this.turnSettlement.startedAtMs;
    const selfResumed = this.turnSettlement.isSpontaneous();
    const elapsedMs = startedAt > 0 ? Math.max(0, this.now() - startedAt) : 0;
    const usage = this.opts.core.finishTurnUsage();
    const endCtx: AcpTurnEndContext = {
      turnId,
      startedAt,
      selfResumed,
      stopReason,
      durationMs: elapsedMs,
      ...(usage === undefined ? {} : { usage }),
    };

    this.finishing = true;
    try {
      for (const plugin of this.plugins) {
        if (plugin.name === 'background-command') {
          plugin.onBeforeTurnEnd?.(endCtx);
        }
      }

      // 状态切换先于任何外部事件，防止回调重入
      this.opts.watchdog.disarm();
      this.opts.onCancelPermissions?.('turn-end');

      const meta = this.opts.prepareTurnEnd?.(endCtx);
      this.turnSettlement.submit({
        kind: 'turn.settlement',
        op: 'turn-finished',
        turnId,
        stopReason,
        ...(selfResumed ? {} : { backgroundKind: undefined }),
        ...(meta?.backgroundPending !== undefined ? { backgroundPending: meta.backgroundPending } : {}),
        ...(usage === undefined ? {} : { usage }),
        ...(startedAt > 0 && elapsedMs > 0 ? { durationMs: elapsedMs } : {}),
        ...(meta?.resolvedModel ? { resolvedModel: meta.resolvedModel } : {}),
        ...(meta?.showStats !== undefined ? { showStats: meta.showStats } : {}),
        ...(meta?.error
          ? {
              errorMessage: meta.error.message,
              ...(meta.error.code !== undefined ? { errorCode: meta.error.code } : {}),
              ...(meta.error.transient !== undefined ? { errorTransient: meta.error.transient } : {}),
              ...(meta.error.quotaExhausted ? { quotaExhausted: true } : {}),
            }
          : {}),
        ...(opts?.emitIdle !== undefined ? { emitIdle: opts.emitIdle } : {}),
      });

      for (const plugin of this.plugins) {
        plugin.onTurnEnd?.(endCtx);
      }
      return endCtx;
    } finally {
      this.finishing = false;
    }
  }

  notifyCancel(): void {
    if (!this.turnActive) return;
    const ctx: AcpTurnContext = {
      turnId: this.turnSettlement.turnId,
      startedAt: this.turnSettlement.startedAtMs,
      selfResumed: this.selfResumed,
    };
    this.opts.onCancelPermissions?.('cancel');
    for (const plugin of this.plugins) {
      if (plugin.name === 'background-command') {
        plugin.onCancel?.(ctx);
      }
    }
  }

  dispose(opts?: { cancelActiveTurn?: boolean; emitIdle?: boolean }): void {
    const cancelActiveTurn = opts?.cancelActiveTurn ?? true;
    if (this.turnActive) {
      if (cancelActiveTurn) {
        this.finishTurn('cancelled', opts?.emitIdle !== undefined ? { emitIdle: opts.emitIdle } : undefined);
      } else {
        // 个别引擎（如 Qoder，见契约 529）dispose 只发 session.status=closed，不补 turn.ended。
        this.opts.core.finishTurnUsage();
      }
    }
    this.turnSettlement.submit({ kind: 'turn.settlement', op: 'disposed', settleOpenTurn: false });
    this.opts.watchdog.disarm();
    this.opts.onCancelPermissions?.('dispose');
    for (const plugin of this.plugins) {
      plugin.onDispose?.();
    }
  }
}
