import type { UsageInfo } from '@shared/types';
import type { CanonicalLifecycleKernel, TurnLifecycleKernel } from '../ir';
import type { TurnWatchdog } from '../turnWatchdog';
import type { AcpConfigOptionLike } from './acpWire';
import type { AcpSessionCore } from './acpSessionCore';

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
  plugins?: readonly AcpTurnPlugin[];
  now?: () => number;
  /** 业务回合结束载荷构建与广播（如错误前缀规则、backgroundPending / resolvedModel）。 */
  emitTurnEnd?: (ctx: AcpTurnEndContext) => void;
  /** 撤销回合内挂起审批。 */
  onCancelPermissions?: (reason: 'turn-end' | 'cancel' | 'dispose') => void;
  onAdoptSelfResumed?: (reason: string, turnId: number) => void;
}

/**
 * 组合式 ACP 回合驱动（Stage 3B）：
 * 统一托管 AG / Qoder 的回合序号、活跃状态、看门狗租约、`AcpSessionCore` 状态复位、
 * `CanonicalLifecycleKernel` 标准起止事件以及可插拔 `TranscriptSyncPlugin` /
 * `BackgroundCommandPlugin` 钩子。
 */
export class AcpTurnDriver<
  TPerm,
  TConfigOpt extends AcpConfigOptionLike = AcpConfigOptionLike,
> {
  turnId = 0;
  turnActive = false;
  turnStartAt = 0;
  selfResumed = false;

  private readonly now: () => number;
  private readonly plugins: readonly AcpTurnPlugin[];
  private turnDone: (() => void) | undefined;

  constructor(private readonly opts: AcpTurnDriverOptions<TPerm, TConfigOpt>) {
    this.now = opts.now ?? (() => Date.now());
    this.plugins = opts.plugins ?? [];
  }

  startTurn(opts?: { selfResumed?: boolean; adoptReason?: string }): number {
    const isSelfResumed = Boolean(opts?.selfResumed);
    for (const plugin of this.plugins) {
      if (plugin.name === 'background-command') {
        plugin.onBeforeTurnStart?.({ selfResumed: isSelfResumed });
      }
    }
    this.selfResumed = isSelfResumed;
    this.turnId += 1;
    this.turnActive = true;
    this.turnDone = undefined;
    this.turnStartAt = this.now();
    this.opts.core.resetTurnState();

    const ctx: AcpTurnContext = {
      turnId: this.turnId,
      startedAt: this.turnStartAt,
      selfResumed: this.selfResumed,
    };
    if ('beginPrompt' in this.opts.kernel) {
      this.opts.kernel.beginPrompt({ turnId: this.turnId });
    } else {
      this.opts.kernel.ingest({ kind: 'turn.started', turnId: this.turnId });
      this.opts.kernel.ingest({ kind: 'session.status', status: 'running' });
    }
    this.opts.watchdog.arm();

    if (isSelfResumed && opts?.adoptReason) {
      this.opts.onAdoptSelfResumed?.(opts.adoptReason, this.turnId);
    }
    for (const plugin of this.plugins) {
      plugin.onTurnStart?.(ctx);
    }
    return this.turnId;
  }

  markPromptDispatch(): void {
    if (!this.turnActive) return;
    const ctx: AcpTurnContext = {
      turnId: this.turnId,
      startedAt: this.turnStartAt,
      selfResumed: this.selfResumed,
    };
    for (const plugin of this.plugins) {
      if (plugin.name === 'transcript-sync') {
        plugin.onPromptDispatch?.(ctx);
      }
    }
  }

  waitTurnDone(): Promise<void> {
    if (!this.turnActive) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.turnDone = resolve;
    });
  }

  finishTurn(stopReason: string): AcpTurnEndContext | undefined {
    if (!this.turnActive) return undefined;
    const turnId = this.turnId;
    const startedAt = this.turnStartAt;
    const selfResumed = this.selfResumed;
    const durationMs = startedAt ? Math.max(0, this.now() - startedAt) : 0;
    const usage = this.opts.core.finishTurnUsage();
    const endCtx: AcpTurnEndContext = {
      turnId,
      startedAt,
      selfResumed,
      stopReason,
      durationMs,
      ...(usage === undefined ? {} : { usage }),
    };

    for (const plugin of this.plugins) {
      if (plugin.name === 'background-command') {
        plugin.onBeforeTurnEnd?.(endCtx);
      }
    }

    // 状态切换先于任何外部事件，防止回调重入
    const done = this.turnDone;
    this.turnDone = undefined;
    this.turnActive = false;
    this.selfResumed = false;
    this.opts.watchdog.disarm();
    this.opts.onCancelPermissions?.('turn-end');

    if (this.opts.emitTurnEnd) {
      this.opts.emitTurnEnd(endCtx);
    } else {
      this.opts.kernel.ingest({
        kind: 'turn.ended',
        turnId,
        stopReason,
        ...(usage === undefined ? {} : { usage }),
        durationMs,
      });
      this.opts.kernel.ingest({ kind: 'session.status', status: 'idle' });
    }

    for (const plugin of this.plugins) {
      plugin.onTurnEnd?.(endCtx);
    }
    done?.();
    return endCtx;
  }

  notifyCancel(): void {
    if (!this.turnActive) return;
    const ctx: AcpTurnContext = {
      turnId: this.turnId,
      startedAt: this.turnStartAt,
      selfResumed: this.selfResumed,
    };
    this.opts.onCancelPermissions?.('cancel');
    for (const plugin of this.plugins) {
      if (plugin.name === 'background-command') {
        plugin.onCancel?.(ctx);
      }
    }
  }

  dispose(opts?: { cancelActiveTurn?: boolean }): void {
    const cancelActiveTurn = opts?.cancelActiveTurn ?? true;
    if (this.turnActive) {
      if (cancelActiveTurn) {
        this.finishTurn('cancelled');
      } else {
        // 个别引擎（如 Qoder，见契约 529）dispose 只发 session.status=closed，不补 turn.ended。
        const done = this.turnDone;
        this.turnDone = undefined;
        this.turnActive = false;
        this.selfResumed = false;
        this.opts.core.finishTurnUsage();
        done?.();
      }
    }
    this.opts.watchdog.disarm();
    this.opts.onCancelPermissions?.('dispose');
    for (const plugin of this.plugins) {
      plugin.onDispose?.();
    }
  }
}
