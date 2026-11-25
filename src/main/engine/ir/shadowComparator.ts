import type { EngineEvent, EngineId } from '@shared/types';
import { log } from '../../log/logger';
import type { KernelId } from './protocolProfile';

/**
 * ShadowDualRunComparator (P2) — 按内核过滤结论子序列并做关键字段与注入时钟比对。
 *
 * 为什么不能按全流下标 1:1 逐帧比对：
 *   迁移动态只按单个内核进行（K1 后台 -> K2 收尾 -> K3 用量 ...），非本内核事件会
 *   穿插在全流中间，且真实墙钟毫秒字段具有非确定性。故按 `kernel` 抽出各自的结论
 *   子序列对齐比较关键字段，并在检测到分歧时记录诊断与触发取证回调，绝不双发。
 */

export interface ShadowMismatch {
  readonly index: number;
  readonly sessionId: string;
  readonly reason: string;
  readonly kernelId?: KernelId;
  readonly observedAtMs?: number;
  readonly legacy?: EngineEvent;
  readonly kernel?: EngineEvent;
}

export interface ShadowDualRunOptions {
  readonly sessionId: string;
  readonly engine?: EngineId;
  /** 指定单一内核时，自动从全流过滤该内核产出的结论子序列。 */
  readonly kernel?: KernelId;
  /** 可选自定义事件过滤器（优先级高于 `kernel` 默认过滤）。 */
  readonly filter?: (event: EngineEvent) => boolean;
  /** 注入时钟（用于确定性记录分歧时刻）。 */
  readonly now?: () => number;
  readonly onMismatch?: (mismatch: ShadowMismatch) => void;
}

export function isKernelConclusionEvent(kernel: KernelId, event: EngineEvent): boolean {
  switch (kernel) {
    case 'background':
      return (
        event.type === 'background.status' ||
        event.type === 'background.task.upsert' ||
        event.type === 'background.task.settled' ||
        event.type === 'background.task.lost' ||
        event.type === 'background.task.reset' ||
        event.type === 'background.tasks'
      );
    case 'turnSettlement':
      return event.type === 'turn.started' || event.type === 'turn.ended' || event.type === 'session.status';
    case 'usage':
      return event.type === 'usage.update' || (event.type === 'turn.ended' && event.usage !== undefined);
    case 'compaction':
      return event.type === 'tool.upsert' && event.toolKind === 'compact';
    case 'retry':
      return (
        event.type === 'turn.retry.scheduled' ||
        event.type === 'turn.retry.started' ||
        event.type === 'turn.retry.recovered' ||
        event.type === 'turn.retry.exhausted' ||
        event.type === 'turn.retry.cancelled'
      );
    case 'question':
      return (
        (event.type === 'permission.request' && event.isQuestion === true) ||
        event.type === 'permission.resolved'
      );
    case 'subagentCard':
      return (
        event.type === 'tool.upsert' &&
        (event.toolKind === 'task' ||
          event.content?.subagent !== undefined ||
          event.content?.taskPrompt !== undefined)
      );
    case 'steer':
      return event.type === 'steer.confirmed' || event.type === 'steer.cancelled';
  }
}

function stableFieldValue(v: unknown): string {
  if (v === undefined) return 'undefined';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableFieldValue).join(',')}]`;
  const rec = v as Record<string, unknown>;
  const keys = Object.keys(rec).filter((k) => rec[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableFieldValue(rec[k])}`).join(',')}}`;
}

export function diffKernelConclusionEvents(
  legacy: EngineEvent,
  kernel: EngineEvent,
  kernelId?: KernelId,
): string | null {
  if (legacy.type !== kernel.type) {
    return `type:${legacy.type}!=${kernel.type}`;
  }
  if ('turnId' in legacy && 'turnId' in kernel && legacy.turnId !== kernel.turnId) {
    return `turnId:${String(legacy.turnId)}!=${String(kernel.turnId)}`;
  }
  if (legacy.type === 'turn.started' && kernel.type === 'turn.started') {
    if (legacy.origin !== undefined && kernel.origin !== undefined && legacy.origin !== kernel.origin) {
      return `origin:${legacy.origin}!=${kernel.origin}`;
    }
    return null;
  }
  if (legacy.type === 'session.status' && kernel.type === 'session.status') {
    if (legacy.status !== kernel.status) return `status:${legacy.status}!=${kernel.status}`;
    return null;
  }
  if (legacy.type === 'turn.ended' && kernel.type === 'turn.ended') {
    if (legacy.stopReason !== kernel.stopReason) {
      return `stopReason:${legacy.stopReason}!=${kernel.stopReason}`;
    }
    if (legacy.backgroundPending !== kernel.backgroundPending) {
      return `backgroundPending:${String(legacy.backgroundPending)}!=${String(kernel.backgroundPending)}`;
    }
    if (legacy.backgroundKind !== kernel.backgroundKind) {
      return `backgroundKind:${String(legacy.backgroundKind)}!=${String(kernel.backgroundKind)}`;
    }
    if (kernelId === 'usage' && stableFieldValue(legacy.usage) !== stableFieldValue(kernel.usage)) {
      return `usage:${stableFieldValue(legacy.usage)}!=${stableFieldValue(kernel.usage)}`;
    }
    return null;
  }
  if (legacy.type === 'background.status' && kernel.type === 'background.status') {
    if (legacy.change !== kernel.change) return `change:${legacy.change}!=${kernel.change}`;
    if (legacy.alive !== kernel.alive) return `alive:${legacy.alive}!=${kernel.alive}`;
    if (legacy.pending !== kernel.pending) return `pending:${legacy.pending}!=${kernel.pending}`;
    return null;
  }
  if (legacy.type === 'background.task.upsert' && kernel.type === 'background.task.upsert') {
    if (legacy.task.id !== kernel.task.id) return `task.id:${legacy.task.id}!=${kernel.task.id}`;
    if (legacy.task.status !== kernel.task.status) return `task.status:${legacy.task.status}!=${kernel.task.status}`;
    return null;
  }
  if (legacy.type === 'background.task.settled' && kernel.type === 'background.task.settled') {
    if (legacy.taskId !== kernel.taskId) return `taskId:${legacy.taskId}!=${kernel.taskId}`;
    if (legacy.status !== kernel.status) return `status:${legacy.status}!=${kernel.status}`;
    return null;
  }
  if (legacy.type === 'usage.update' && kernel.type === 'usage.update') {
    if (legacy.used !== kernel.used || legacy.size !== kernel.size) {
      return `usage.update:${legacy.used}/${legacy.size}!=${kernel.used}/${kernel.size}`;
    }
    return null;
  }
  if (legacy.type === 'tool.upsert' && kernel.type === 'tool.upsert') {
    if (legacy.toolCallId !== kernel.toolCallId) {
      return `toolCallId:${legacy.toolCallId}!=${kernel.toolCallId}`;
    }
    if (legacy.status !== kernel.status) {
      return `toolStatus:${String(legacy.status)}!=${String(kernel.status)}`;
    }
    return null;
  }
  if (legacy.type === 'permission.request' && kernel.type === 'permission.request') {
    if (legacy.requestId !== kernel.requestId) return `requestId:${legacy.requestId}!=${kernel.requestId}`;
    if (legacy.isQuestion !== kernel.isQuestion) return `isQuestion:${String(legacy.isQuestion)}!=${String(kernel.isQuestion)}`;
    return null;
  }
  if (legacy.type === 'permission.resolved' && kernel.type === 'permission.resolved') {
    if (legacy.requestId !== kernel.requestId) return `requestId:${legacy.requestId}!=${kernel.requestId}`;
    if (stableFieldValue(legacy.optionId) !== stableFieldValue(kernel.optionId)) {
      return `optionId:${stableFieldValue(legacy.optionId)}!=${stableFieldValue(kernel.optionId)}`;
    }
    return null;
  }
  if (
    (legacy.type === 'turn.retry.scheduled' && kernel.type === 'turn.retry.scheduled') ||
    (legacy.type === 'turn.retry.started' && kernel.type === 'turn.retry.started') ||
    (legacy.type === 'turn.retry.recovered' && kernel.type === 'turn.retry.recovered') ||
    (legacy.type === 'turn.retry.exhausted' && kernel.type === 'turn.retry.exhausted') ||
    (legacy.type === 'turn.retry.cancelled' && kernel.type === 'turn.retry.cancelled')
  ) {
    if (legacy.retryId !== kernel.retryId) return `retryId:${legacy.retryId}!=${kernel.retryId}`;
    if ('attempt' in legacy && 'attempt' in kernel && legacy.attempt !== kernel.attempt) {
      return `attempt:${legacy.attempt}!=${kernel.attempt}`;
    }
    return null;
  }
  return null;
}

export class ShadowDualRunComparator {
  private readonly legacyEvents: EngineEvent[] = [];
  private readonly kernelEvents: EngineEvent[] = [];
  private readonly mismatches: ShadowMismatch[] = [];
  private readonly filter: ((event: EngineEvent) => boolean) | undefined;
  private readonly now: () => number;
  private comparedCount = 0;

  constructor(private readonly opts: ShadowDualRunOptions) {
    this.filter = opts.filter ?? (opts.kernel ? (ev) => isKernelConclusionEvent(opts.kernel!, ev) : undefined);
    this.now = opts.now ?? (() => Date.now());
  }

  recordLegacy(event: EngineEvent): void {
    if (this.filter && !this.filter(event)) return;
    this.legacyEvents.push(event);
    this.compareAvailable();
  }

  recordKernel(event: EngineEvent): void {
    if (this.filter && !this.filter(event)) return;
    this.kernelEvents.push(event);
    this.compareAvailable();
  }

  summary(): {
    matched: number;
    mismatched: number;
    pendingLegacy: number;
    pendingKernel: number;
    mismatches: readonly ShadowMismatch[];
  } {
    const matched = Math.max(0, this.comparedCount - this.mismatches.length);
    return {
      matched,
      mismatched: this.mismatches.length,
      pendingLegacy: Math.max(0, this.legacyEvents.length - this.comparedCount),
      pendingKernel: Math.max(0, this.kernelEvents.length - this.comparedCount),
      mismatches: [...this.mismatches],
    };
  }

  private compareAvailable(): void {
    while (this.comparedCount < this.legacyEvents.length && this.comparedCount < this.kernelEvents.length) {
      const idx = this.comparedCount;
      const legacy = this.legacyEvents[idx]!;
      const kernel = this.kernelEvents[idx]!;
      this.comparedCount += 1;

      const mismatchReason = diffKernelConclusionEvents(legacy, kernel, this.opts.kernel);
      if (mismatchReason) {
        const entry: ShadowMismatch = {
          index: idx,
          sessionId: this.opts.sessionId,
          reason: mismatchReason,
          ...(this.opts.kernel ? { kernelId: this.opts.kernel } : {}),
          observedAtMs: this.now(),
          legacy,
          kernel,
        };
        this.mismatches.push(entry);
        log.warn('compat', 'shadow dual-run mismatch', {
          sessionId: this.opts.sessionId,
          engine: this.opts.engine,
          kernel: this.opts.kernel,
          index: idx,
          reason: mismatchReason,
          legacyType: legacy.type,
          kernelType: kernel.type,
        });
        this.opts.onMismatch?.(entry);
      }
    }
  }
}
