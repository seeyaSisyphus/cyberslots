/**
 * OmpCompactCards — 压缩卡机械（已收敛至 K4 `CompactionKernelController`）。
 */
import { L } from '../../i18n';
import {
  CompactionKernelController,
  type CanonicalFrame,
  type CompactionKernelProfile,
} from '../ir';
import type { OmpFrame } from './rpcTransport';

const COMPACT_AFTER_READ_TIMEOUT_MS = 10_000;

const DEFAULT_OMP_COMPACTION_PROFILE: CompactionKernelProfile = {
  mode: 'control-rpc',
  autoTriggersSpontaneousTurn: false,
  noopMeansCancel: true,
  requiresProjectionRefreshAfter: true,
  openCardMode: 'patch',
  settleCardMode: 'snapshot',
};

export interface CompactCardHooks {
  /** 规范帧入口：压缩卡经 CanonicalLifecycleKernel 显式 mode 出卡。 */
  ingest: (frame: CanonicalFrame) => void;
  /** 卡片归属回合：无在途回合时先开一个（有副作用，原 compactionTurnId 语义）。 */
  turnId(): number;
  /** 窗口口径原始值（0 = 未知）：engine 自报优先、fallback 主进程下发兜底。 */
  windows(): { engine: number; fallback: number };
  /** 主动拉上下文水位（失败静默降级，返回本次真读到的占用）。 */
  refreshUsage(timeoutMs?: number): Promise<number | undefined>;
  /** K4 协议策略配置。 */
  compactionProfile?: CompactionKernelProfile;
}

export class OmpCompactCards {
  private readonly compaction: CompactionKernelController;
  private cardByTurn: { turnId: number; id: string } | undefined;
  private autoSeq = 0;

  constructor(private readonly hooks: CompactCardHooks) {
    this.compaction = new CompactionKernelController(
      hooks.compactionProfile ?? DEFAULT_OMP_COMPACTION_PROFILE,
      hooks.ingest,
      { cardPrefix: 'compact' },
    );
  }

  /** 压缩收尾的「压缩后水位」补读（带上界，见 COMPACT_AFTER_READ_TIMEOUT_MS）。 */
  readAfter(): Promise<number | undefined> {
    return this.hooks.refreshUsage(COMPACT_AFTER_READ_TIMEOUT_MS);
  }

  startManual(turnId: number): string {
    const existing = this.cardByTurn?.turnId === turnId ? this.cardByTurn.id : undefined;
    const res = this.compaction.submit({
      kind: 'compaction.signal',
      phase: 'started',
      isAuto: false,
      turnId,
      ...(existing ? { cardId: existing } : {}),
    });
    const cardId = res.cardId!;
    this.cardByTurn = { turnId, id: cardId };
    return cardId;
  }

  completeManual(turnId: number, cardId: string, before: number | undefined, after: number | undefined): void {
    const { engine, fallback } = this.hooks.windows();
    const contextMax = engine || fallback || undefined;
    this.compaction.submit({
      kind: 'compaction.signal',
      phase: 'completed',
      isAuto: false,
      turnId,
      cardId,
      ...(before !== undefined ? { tokensBefore: before } : {}),
      ...(after !== undefined ? { tokensAfter: after } : {}),
      ...(contextMax !== undefined ? { contextMax } : {}),
    });
  }

  settleManualFailure(
    turnId: number,
    cardId: string,
    phase: 'failed' | 'canceled' | 'noop',
    title: string,
  ): void {
    this.compaction.submit({
      kind: 'compaction.signal',
      phase,
      isAuto: false,
      turnId,
      cardId,
      title,
    });
  }

  /** adapter 销毁时若手动 compact 仍在途，必须在 kernel 关门前先把卡标为失败。 */
  settleOpenOnDispose(title: string): void {
    const active = this.compaction.activeCard;
    if (!active || active.isAuto) return;
    this.settleManualFailure(active.turnId, active.cardId, 'failed', title);
  }

  onAutoStart(frame: OmpFrame): void {
    const turnId = this.hooks.turnId();
    const existing = this.cardByTurn?.turnId === turnId ? this.cardByTurn.id : undefined;
    const reason = str(frame.reason);
    const res = this.compaction.submit({
      kind: 'compaction.signal',
      phase: 'started',
      isAuto: true,
      turnId,
      ...(existing ? { cardId: existing } : {}),
      title: L('自动压缩上下文…', 'Auto-compacting context…'),
      ...(reason ? { summaryText: reason } : {}),
    });
    if (res.cardId) this.cardByTurn = { turnId, id: res.cardId };
  }

  onAutoEnd(frame: OmpFrame): void {
    const turnId = this.hooks.turnId();
    const tracked = this.cardByTurn?.turnId === turnId ? this.cardByTurn.id : undefined;
    const result = isRecord(frame.result) ? frame.result : undefined;
    const before = result ? num(result.tokensBefore) : undefined;
    if (frame.aborted === true) {
      this.compaction.submit({
        kind: 'compaction.signal',
        phase: 'canceled',
        isAuto: true,
        turnId,
        ...(tracked ? { cardId: tracked } : {}),
        title: L('自动压缩已中止', 'Auto-compaction aborted'),
      });
      void this.hooks.refreshUsage();
      return;
    }
    const errorMessage = str(frame.errorMessage);
    if (errorMessage) {
      this.compaction.submit({
        kind: 'compaction.signal',
        phase: 'failed',
        isAuto: true,
        turnId,
        ...(tracked ? { cardId: tracked } : {}),
        title: errorMessage,
      });
      void this.hooks.refreshUsage();
      return;
    }
    // 成功：先补读压缩后水位再收卡（`auto_compaction_end.result` 同样只有 tokensBefore）。
    // 收卡用**帧到达时**的 turnId/cardId —— 补读期间回合可能已被下一帧推进。
    const pendingKey = `auto-${turnId}-${++this.autoSeq}`;
    const begun = this.compaction.submit({
      kind: 'compaction.control',
      op: 'begin-settle',
      compactionId: pendingKey,
      isAuto: true,
      turnId,
      ...(before !== undefined ? { tokensBefore: before } : {}),
    });
    const cardId = tracked ?? begun.cardId;
    if (cardId) this.cardByTurn = { turnId, id: cardId };
    void (async () => {
      const after = await this.readAfter();
      const { engine, fallback } = this.hooks.windows();
      const contextMax = engine || fallback || undefined;
      this.compaction.submit({
        kind: 'compaction.signal',
        phase: 'completed',
        compactionId: pendingKey,
        isAuto: true,
        turnId,
        ...(cardId ? { cardId } : {}),
        ...(before !== undefined ? { tokensBefore: before } : {}),
        ...(after !== undefined ? { tokensAfter: after } : {}),
        ...(contextMax !== undefined ? { contextMax } : {}),
      });
    })();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
