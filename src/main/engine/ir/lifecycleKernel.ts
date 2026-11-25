import type { EngineEvent, EngineId, SessionStatus } from '@shared/types';
import { isBlockingInteraction } from '@shared/interactionPolicy';
import { readInteractionResolution, withInteractionResolution } from '@shared/interactionResolution';
import { log } from '../../log/logger';
import {
  ToolCardController,
  type ToolCardControllerCallOpts,
  type ToolCardControllerOptions,
} from '../lifecycle/toolCardController';
import type { SweepReason, ToolCardState } from '../lifecycle/toolCardRegistry';
import { reportProtocolIssue } from './protocolIssue';
import type { CanonicalFrame } from './types';
import { validateCanonicalFrame } from './validator';

export function isIrTestEnvironment(): boolean {
  return (
    process.env.NODE_ENV === 'test' ||
    Boolean(process.env.VITEST) ||
    Boolean(process.env.VITEST_WORKER_ID)
  );
}

export function defaultOnInvalidMode(): 'throw' | 'warn' {
  return isIrTestEnvironment() ? 'throw' : 'warn';
}

export type EmittedEventSink = (event: EngineEvent) => void;

export interface CanonicalLifecycleKernelOptions {
  emit: EmittedEventSink;
  /** 可选引擎标识：配置后将在异常状态/校验降级时经 `reportProtocolIssue` 上报。 */
  engine?: EngineId;
  sessionId?: string;
  initialEpoch?: number;
  /** 可复用现有 ToolCardController（如 AcpSessionCore.toolCards）；缺省则内部自建。 */
  toolCards?: ToolCardController;
  toolCardOptions?: Omit<ToolCardControllerOptions, 'emit'>;
  /** 是否在 ingest 时运行结构化 IR 校验；缺省 true。 */
  validate?: boolean;
  /** 校验失败处理：测试态默认 'throw'（尽早暴露解码错），生产/开发态默认 'warn'（告警 + issue + 取证）。 */
  onInvalid?: 'throw' | 'warn';
  onValidationError?: (frame: unknown, errors: readonly string[]) => void;
  /** 生命周期状态机异常回调（如重复 `turn.ended`、dispose 后迟到帧）。 */
  onLifecycleAnomaly?: (detail: string, frame?: CanonicalFrame) => void;
}

export interface CanonicalLifecycleDisposeOptions {
  /** 是否自动收尾尚未结束的回合（发射唯一的 `turn.ended`）。默认 true。 */
  settleOpenTurn?: boolean;
  /** 自动收尾回合时的 `stopReason`（默认 `'cancelled'`）。 */
  stopReason?: string;
  /** 自动收尾回合时携带的可选错误详情。 */
  errorMessage?: string;
  /** 收尾时清扫未完成工具卡的原因（传 false 跳过清扫）。默认 `'cancel'`。 */
  sweepReason?: SweepReason | false;
  /** 是否重置/保留工具卡态（默认 `{ keepSettled: true }`，传 false 跳过）。 */
  clearToolCards?: { keepSettled?: boolean } | false;
  /** 是否在核状态未达 `'closed'` 时自动发射 `session.status('closed')`。默认 false（调用方按需开启）。 */
  emitClosedStatus?: boolean;
  closedDetail?: string;
}

/**
 * 将强类型 CanonicalFrame 投影为传统 `EngineEvent` 形态（供过渡期内部桥接调用）。
 */
export function canonicalFrameToEngineEvent(frame: CanonicalFrame): EngineEvent {
  const { kind, ...rest } = frame;
  const event = { ...rest, type: kind } as EngineEvent;
  // 收口来源只活在对象身份的 WeakMap 里：帧 → 事件的桥接必须原样带上，
  // 否则 G1 提前取消判定会把所有合法取消都当成无来源裸收口。
  const source = readInteractionResolution(frame);
  return source === undefined ? event : withInteractionResolution(event, source);
}

/**
 * 统一生命周期内核：消费强类型 `CanonicalFrame` -> 校验 -> 状态机/代次/去重收敛 ->
 * 工具卡收敛 -> 发射 `EngineEvent`。
 */
export class CanonicalLifecycleKernel {
  readonly toolCards: ToolCardController;
  private readonly emitSink: EmittedEventSink;
  private readonly engine: EngineId | undefined;
  private readonly sessionId: string | undefined;
  private readonly shouldValidate: boolean;
  private readonly onInvalid: 'throw' | 'warn';
  private readonly onValidationError: ((frame: unknown, errors: readonly string[]) => void) | undefined;
  private readonly onLifecycleAnomaly: ((detail: string, frame?: CanonicalFrame) => void) | undefined;

  private epoch: number;
  private state: SessionStatus = 'idle';
  private readonly openTurnIds = new Set<number>();
  private readonly retiredTurnIds = new Set<number>();
  private disposed = false;

  constructor(options: CanonicalLifecycleKernelOptions) {
    this.emitSink = options.emit;
    this.engine = options.engine;
    this.sessionId = options.sessionId;
    this.epoch = options.initialEpoch ?? 1;
    this.shouldValidate = options.validate !== false;
    this.onInvalid = options.onInvalid ?? defaultOnInvalidMode();
    this.onValidationError = options.onValidationError;
    this.onLifecycleAnomaly = options.onLifecycleAnomaly;
    this.toolCards =
      options.toolCards ??
      new ToolCardController({
        ...options.toolCardOptions,
        emit: (event) => this.emitSink(event),
      });
  }

  currentEpoch(): number {
    return this.epoch;
  }

  currentState(): SessionStatus {
    return this.state;
  }

  openTurnId(): number | undefined {
    let last: number | undefined;
    for (const id of this.openTurnIds) last = id;
    return last;
  }

  hasOpenTurn(): boolean {
    return this.openTurnIds.size > 0;
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  isTurnRetired(turnId: number): boolean {
    return this.retiredTurnIds.has(turnId);
  }

  /** 进程重启/重连时递增代次，使跨代迟到帧可被上层识别隔离。 */
  advanceEpoch(): number {
    this.epoch += 1;
    return this.epoch;
  }

  ingest(frame: CanonicalFrame, toolOpts?: Omit<ToolCardControllerCallOpts, 'emit'>): void {
    if (this.shouldValidate) {
      const check = validateCanonicalFrame(frame);
      if (!check.ok) {
        this.onValidationError?.(frame, check.errors);
        const detail = `invalid-ir:${String(frame?.kind)}:${check.errors[0] ?? 'validation-failed'}`;
        if (this.engine) {
          reportProtocolIssue({
            engine: this.engine,
            kind: 'parse-fail',
            detail,
            ...(this.sessionId ? { sessionId: this.sessionId } : {}),
            raw: frame,
          });
        } else {
          log.warn('compat', 'invalid canonical frame degraded', {
            detail,
            errorCount: check.errors.length,
          });
        }
        if (this.onInvalid === 'throw') {
          throw new Error(`Invalid CanonicalFrame (${String(frame?.kind)}): ${check.errors.join('; ')}`);
        }
        return;
      }
    }

    if (this.disposed) {
      this.onLifecycleAnomaly?.(`post-dispose-frame:${frame.kind}`, frame);
      return;
    }

    if (frame.kind === 'turn.ended') {
      if (this.retiredTurnIds.has(frame.turnId)) {
        const detail = `duplicate-turn-ended:${frame.turnId}`;
        this.onLifecycleAnomaly?.(detail, frame);
        if (this.engine) {
          reportProtocolIssue({
            engine: this.engine,
            kind: 'schema-drift',
            detail,
            ...(this.sessionId ? { sessionId: this.sessionId } : {}),
            raw: frame,
          });
        }
        return;
      }
      this.retiredTurnIds.add(frame.turnId);
      this.openTurnIds.delete(frame.turnId);
      if ((this.state === 'running' || this.state === 'awaiting') && this.openTurnIds.size === 0) {
        this.state = 'idle';
      }
    } else if (frame.kind === 'turn.started') {
      this.openTurnIds.delete(frame.turnId);
      this.openTurnIds.add(frame.turnId);
      while (this.openTurnIds.size > 64) {
        const oldest = this.openTurnIds.values().next().value;
        if (oldest === undefined) break;
        this.openTurnIds.delete(oldest);
      }
      this.state = 'running';
    } else if (frame.kind === 'session.status') {
      this.state = frame.status;
    } else if (frame.kind === 'permission.request') {
      if (isBlockingInteraction(frame) && (this.state === 'running' || this.state === 'idle')) {
        this.state = 'awaiting';
      }
    } else if (frame.kind === 'permission.resolved') {
      if (this.state === 'awaiting' && this.openTurnIds.size > 0) {
        this.state = 'running';
      }
    }

    if (frame.kind === 'tool.upsert') {
      const { kind: _kind, ...toolFrame } = frame;
      this.toolCards.emitUpsert(toolFrame, toolOpts);
      return;
    }

    const event = canonicalFrameToEngineEvent(frame);
    this.emitSink(event);
  }

  ingestAll(frames: readonly CanonicalFrame[]): void {
    for (const frame of frames) {
      this.ingest(frame);
    }
  }

  getToolCard(toolCallId: string): ToolCardState | undefined {
    return this.toolCards.get(toolCallId);
  }

  sweepOpenTools(reason: SweepReason): readonly ToolCardState[] {
    return this.toolCards.sweepOpen(reason);
  }

  resetToolCards(opts?: { keepSettled?: boolean }): void {
    this.toolCards.clear(opts);
  }

  /**
   * 显式幂等收尾内核：先清扫未结工具卡并结算在途回合（发射唯一 `turn.ended`），
   * 再按需发射 `session.status('closed')`，最后置位 `disposed` 阻断后续迟到帧。
   */
  dispose(opts: CanonicalLifecycleDisposeOptions = {}): void {
    if (this.disposed) return;

    const sweepReason = opts.sweepReason ?? 'cancel';
    if (sweepReason !== false) {
      this.toolCards.sweepOpen(sweepReason);
    }

    if (opts.settleOpenTurn !== false) {
      for (const turnId of [...this.openTurnIds]) {
        if (this.retiredTurnIds.has(turnId)) continue;
        this.ingest({
          kind: 'turn.ended',
          turnId,
          stopReason: opts.stopReason ?? 'cancelled',
          usage: undefined,
          durationMs: undefined,
          ...(opts.errorMessage !== undefined ? { error: opts.errorMessage } : {}),
        });
      }
    }

    if (opts.emitClosedStatus && this.state !== 'closed') {
      this.ingest({
        kind: 'session.status',
        status: 'closed',
        ...(opts.closedDetail !== undefined ? { detail: opts.closedDetail } : {}),
      });
    }

    if (opts.clearToolCards !== false) {
      this.toolCards.clear(opts.clearToolCards ?? { keepSettled: true });
    }

    this.disposed = true;
  }
}
