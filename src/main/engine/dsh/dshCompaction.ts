/**
 * dshCompaction — DSH 手动 `/compact` 与自动 `compaction/start|end` 压缩卡及水位回流（已收敛至 K4 `CompactionKernelController`）。
 */

import { L } from '../../i18n';
import type { ToolCardFrame } from '../toolCard';
import {
  CompactionKernelController,
  type CanonicalFrame,
  type CompactionKernelProfile,
} from '../ir';
import {
  dshRpc,
  parseSessionProjections,
  sessionProjectionsArgs,
  SESSION_PROJECTIONS_ENDPOINT,
  type DshConnection,
  type DshNormalizedEvent,
} from './protocol';

const DEFAULT_DSH_COMPACTION_PROFILE: CompactionKernelProfile = {
  mode: 'slash-execute',
  autoTriggersSpontaneousTurn: false,
  noopMeansCancel: true,
  requiresProjectionRefreshAfter: true,
  autoCardDedupMax: 16,
  openCardMode: 'patch',
  settleCardMode: 'snapshot',
};

/** `/compact` 阻塞式长命令超时（大历史一次 summarize 可能数分钟）。 */
const DSH_COMPACT_TIMEOUT_MS = 600_000;
/** `command-compact` 的 noop 成功回执（`result === null` 时返回，非压缩）。 */
const DSH_COMPACT_NOOP_RECEIPT = 'No compactable history yet.';
/** `command-compact` 的取消回执。 */
const DSH_COMPACT_CANCELLED_RECEIPT = 'Compaction cancelled.';

/** 展开 Error 及其 cause 链（undici "fetch failed" 的真因通常在 `err.cause`）。 */
export function errMsg(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const parts: string[] = [];
  let cur: unknown = err;
  const seen = new Set<unknown>();
  while (cur instanceof Error && !seen.has(cur)) {
    seen.add(cur);
    if (cur.message) parts.push(cur.message);
    cur = cur.cause;
  }
  return parts.join(' ← ') || err.message;
}

export interface DshCompactionHost {
  conn: () => DshConnection | undefined;
  isDisposed: () => boolean;
  getSessionId: () => string;
  getTurnId: () => number;
  getLastCallTotal: () => number;
  getContextMax: () => number;
  applyContextPressure: (used: number, size: number) => void;
  kernelSink?: { ingest(frame: CanonicalFrame): void };
  emitToolUpsert?: (frame: ToolCardFrame) => void;
  compactionProfile?: CompactionKernelProfile;
  runSlashCommand: (
    line: string,
    label: string,
    opts?: { timeoutMs?: number; notFound?: string },
  ) => Promise<string>;
  controlTimeoutMs: number;
}

export class DshCompaction {
  private readonly compaction: CompactionKernelController;

  constructor(private readonly host: DshCompactionHost) {
    const sink =
      host.kernelSink ??
      ((frame: CanonicalFrame) => {
        if (frame.kind === 'tool.upsert') {
          const { kind: _kind, mode: _mode, ...toolFrame } = frame;
          host.emitToolUpsert?.(toolFrame as ToolCardFrame);
        }
      });
    this.compaction = new CompactionKernelController(
      host.compactionProfile ?? DEFAULT_DSH_COMPACTION_PROFILE,
      sink,
      { cardPrefix: 'compact' },
    );
  }

  /** 手动上下文压缩（UI「压缩」按钮或 `/compact` 无参触发）。 */
  async compact(): Promise<void> {
    const turnId = this.host.getTurnId();
    const lastCallTotal = this.host.getLastCallTotal();
    const before = lastCallTotal > 0 ? lastCallTotal : undefined;
    const contextMax = this.host.getContextMax();
    const opened = this.compaction.submit({
      kind: 'compaction.signal',
      phase: 'started',
      isAuto: false,
      turnId,
      ...(before !== undefined ? { tokensBefore: before } : {}),
      ...(contextMax > 0 ? { contextMax } : {}),
    });
    const cardId = opened.cardId;
    try {
      const receipt = await this.host.runSlashCommand('/compact', '/compact', {
        timeoutMs: DSH_COMPACT_TIMEOUT_MS,
        notFound: L(
          '当前 dsh 模式未挂载 /compact（极简模式不含上下文压缩）',
          'This dsh mode has no /compact mounted (minimal does not include compaction)',
        ),
      });
      if (receipt === DSH_COMPACT_NOOP_RECEIPT) {
        this.compaction.submit({
          kind: 'compaction.signal',
          phase: 'noop',
          isAuto: false,
          turnId,
          cardId,
        });
        return;
      }
      const after = await this.refreshContextPressure();
      const latestContextMax = this.host.getContextMax();
      this.compaction.submit({
        kind: 'compaction.signal',
        phase: 'completed',
        isAuto: false,
        turnId,
        cardId,
        ...(before !== undefined ? { tokensBefore: before } : {}),
        ...(after !== undefined ? { tokensAfter: after } : {}),
        ...(latestContextMax > 0 ? { contextMax: latestContextMax } : {}),
      });
    } catch (err) {
      const message = errMsg(err);
      if (message.trim() === DSH_COMPACT_CANCELLED_RECEIPT) {
        this.compaction.submit({
          kind: 'compaction.signal',
          phase: 'canceled',
          isAuto: false,
          turnId,
          cardId,
          title: L('已中止压缩上下文', 'Context compaction aborted'),
        });
        return;
      }
      this.compaction.submit({
        kind: 'compaction.signal',
        phase: 'failed',
        isAuto: false,
        turnId,
        cardId,
        title: message,
      });
      throw err;
    }
  }

  /** 引擎自动压缩起卡（忽略携带 `sourceCommandId` 的手动触发事件）。 */
  openAutoCompactionCard(evt: Extract<DshNormalizedEvent, { kind: 'compactionStart' }>): void {
    if (evt.sourceCommandId !== undefined) return;
    if (
      this.compaction.activeCard?.compactionId === evt.compactionId ||
      this.compaction.hasSettledCompaction(evt.compactionId)
    ) {
      return;
    }
    const lastCallTotal = this.host.getLastCallTotal();
    const before = lastCallTotal > 0 ? lastCallTotal : undefined;
    this.compaction.submit({
      kind: 'compaction.signal',
      phase: 'started',
      compactionId: evt.compactionId,
      isAuto: true,
      turnId: this.host.getTurnId(),
      ...(before !== undefined ? { tokensBefore: before } : {}),
      title: L('正在自动压缩上下文…', 'Auto-compacting context…'),
    });
  }

  /** 引擎自动压缩终态收卡（缺 start 仍建终态卡；成功后补读投影水位）。 */
  settleAutoCompactionCard(evt: Extract<DshNormalizedEvent, { kind: 'compactionEnd' }>): void {
    if (evt.sourceCommandId !== undefined) return;
    if (this.compaction.hasSettledCompaction(evt.compactionId)) return;
    const lastCallTotal = this.host.getLastCallTotal();
    const fallbackBefore = lastCallTotal > 0 ? lastCallTotal : undefined;
    if (evt.error !== undefined) {
      this.compaction.submit({
        kind: 'compaction.signal',
        phase: 'failed',
        compactionId: evt.compactionId,
        isAuto: true,
        turnId: this.host.getTurnId(),
        title: evt.error,
      });
      void this.refreshContextPressure().catch(() => {});
      return;
    }
    const pending = this.compaction.submit({
      kind: 'compaction.control',
      op: 'begin-settle',
      compactionId: evt.compactionId,
      isAuto: true,
      turnId: this.host.getTurnId(),
      ...(fallbackBefore !== undefined ? { tokensBefore: fallbackBefore } : {}),
    });
    if (pending.dedupSkipped) return;
    void (async () => {
      const after = await this.refreshContextPressure();
      if (this.host.isDisposed()) return;
      const contextMax = this.host.getContextMax();
      this.compaction.submit({
        kind: 'compaction.signal',
        phase: 'completed',
        compactionId: evt.compactionId,
        isAuto: true,
        ...(after !== undefined ? { tokensAfter: after } : {}),
        ...(contextMax > 0 ? { contextMax } : {}),
      });
    })().catch(() => {});
  }

  /** 主动拉取会话投影 `contextPressure` 并回写水位。 */
  async refreshContextPressure(): Promise<number | undefined> {
    if (this.host.isDisposed()) return undefined;
    const conn = this.host.conn();
    if (!conn) return undefined;
    const call = await dshRpc(
      conn,
      SESSION_PROJECTIONS_ENDPOINT,
      sessionProjectionsArgs(this.host.getSessionId()),
      this.host.controlTimeoutMs,
    ).catch(() => undefined);
    if (this.host.isDisposed() || !call?.ok) return undefined;
    const pressure = parseSessionProjections(call.value);
    if (!pressure) return undefined;
    const { used, size } = pressure;
    if (used === undefined || used <= 0 || size === undefined || size <= 0) return undefined;
    this.host.applyContextPressure(used, size);
    return used;
  }
}
