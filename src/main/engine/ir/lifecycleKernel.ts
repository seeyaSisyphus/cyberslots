import type { EngineEvent } from '@shared/types';
import type { EngineEventSink } from '../EngineAdapter';
import {
  ToolCardController,
  type ToolCardControllerCallOpts,
  type ToolCardControllerOptions,
} from '../lifecycle/toolCardController';
import type { SweepReason, ToolCardState } from '../lifecycle/toolCardRegistry';
import type { CanonicalFrame } from './types';
import { validateCanonicalFrame } from './validator';

export interface CanonicalLifecycleKernelOptions {
  emit: EngineEventSink;
  /** 可复用现有 ToolCardController（如 AcpSessionCore.toolCards）；缺省则内部自建。 */
  toolCards?: ToolCardController;
  toolCardOptions?: Omit<ToolCardControllerOptions, 'emit'>;
  /** 是否在 ingest 时运行结构化 IR 校验；缺省 true。 */
  validate?: boolean;
  /** 校验失败处理：'throw'（默认，尽早暴露解码错）或 'warn'。 */
  onInvalid?: 'throw' | 'warn';
  onValidationError?: (frame: unknown, errors: readonly string[]) => void;
}

/**
 * 将强类型 CanonicalFrame 投影为传统 `EngineEvent` 形态（供过渡期内部桥接调用）。
 */
export function canonicalFrameToEngineEvent(frame: CanonicalFrame): EngineEvent {
  const { kind, ...rest } = frame;
  return { ...rest, type: kind } as EngineEvent;
}

/**
 * 统一生命周期内核：消费强类型 `CanonicalFrame` -> 校验 -> 工具卡收敛 -> 发射 `EngineEvent`。
 */
export class CanonicalLifecycleKernel {
  readonly toolCards: ToolCardController;
  private readonly emitSink: EngineEventSink;
  private readonly shouldValidate: boolean;
  private readonly onInvalid: 'throw' | 'warn';
  private readonly onValidationError: ((frame: unknown, errors: readonly string[]) => void) | undefined;

  constructor(options: CanonicalLifecycleKernelOptions) {
    this.emitSink = options.emit;
    this.shouldValidate = options.validate !== false;
    this.onInvalid = options.onInvalid ?? 'throw';
    this.onValidationError = options.onValidationError;
    this.toolCards =
      options.toolCards ??
      new ToolCardController({
        ...options.toolCardOptions,
        emit: (event) => this.emitSink(event),
      });
  }

  ingest(frame: CanonicalFrame, toolOpts?: Omit<ToolCardControllerCallOpts, 'emit'>): void {
    if (this.shouldValidate) {
      const check = validateCanonicalFrame(frame);
      if (!check.ok) {
        this.onValidationError?.(frame, check.errors);
        if (this.onInvalid === 'throw') {
          throw new Error(`Invalid CanonicalFrame (${String(frame?.kind)}): ${check.errors.join('; ')}`);
        }
        return;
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
}
