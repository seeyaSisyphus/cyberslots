/**
 * OmpCompactCards — 压缩卡机械（手动 `compact` RPC 与自动 `auto_compaction_*` 帧
 * 共用的卡片生命周期），从 OmpAdapter 抽出的组合件（同 OmpApprovalMode 范式）。
 *
 * 归属：卡片 id 记忆化、自动压缩终态映射与「收卡前补读压缩后水位」收拢在此，
 * 适配器只保留 RPC 编排与回合收尾。标题的标准指标形态在共享叶子
 * `compactionCardTitleText` 定型，本处只补引擎自己的窗口口径（自报优先、兜底垫后）。
 */
import type { ToolCallStatus } from '@shared/types';
import { L } from '../../i18n';
import type { CanonicalFrame } from '../ir';
import type { EngineEventSink } from '../EngineAdapter';
import { compactionCardTitleText } from '../compactionFormat';
import { buildToolCard, buildToolContent, syntheticCardId, type ToolCardOpts } from '../toolCard';
import { decodeOmpCompactCardFrame } from './ompWireDecoder';
import type { OmpFrame } from './rpcTransport';

/**
 * 压缩收尾补读「压缩后水位」的上界（`get_session_stats`）。
 *
 * omp 的两条压缩回执都只带 `tokensBefore`（手动 `CompactionResult` 无 `tokensAfter`、
 * 自动 `auto_compaction_end.result` 同 —— 32 报告 §06c / 28 号 §5），压缩后读数只能靠
 * 压缩边界之后的一次 `contextUsage` 补读。**不能沿用控制面 60s**：补读挡在「收卡」与
 * 「压缩回合收尾」之前，引擎半死时会让卡片一直转圈 —— 读不到就退化（标题只报前值），
 * 绝不拿超时换一张停在 in_progress 的僵尸卡（契约 349）。
 */
const COMPACT_AFTER_READ_TIMEOUT_MS = 10_000;

export interface CompactCardHooks {
  /** 卡片事件出口（适配器构造器注入的 EngineEventSink）。 */
  emit: EngineEventSink;
  /** 可选规范帧入口：注入后压缩卡直接走 CanonicalLifecycleKernel（显式 mode）。 */
  ingest?: (frame: CanonicalFrame) => void;
  /** 卡片归属回合：无在途回合时先开一个（有副作用，原 compactionTurnId 语义）。 */
  turnId(): number;
  /** buildToolCard 构建参数（cwd + settled 守卫）。 */
  cardOpts(): ToolCardOpts;
  /** 窗口口径原始值（0 = 未知）：engine 自报优先、fallback 主进程下发兜底。 */
  windows(): { engine: number; fallback: number };
  /** 主动拉上下文水位（失败静默降级，返回本次真读到的占用）。 */
  refreshUsage(timeoutMs?: number): Promise<number | undefined>;
}

export class OmpCompactCards {
  private cardId: { turnId: number; id: string } | undefined;

  constructor(private readonly hooks: CompactCardHooks) {}

  /** 当前回合的压缩卡 id（同回合复用、跨回合换新，tool.upsert 按 id 原位更新）。 */
  idFor(turnId: number): string {
    if (this.cardId?.turnId === turnId) return this.cardId.id;
    const id = syntheticCardId('compact');
    this.cardId = { turnId, id };
    return id;
  }

  /** 压缩收尾的「压缩后水位」补读（带上界，见 COMPACT_AFTER_READ_TIMEOUT_MS）。 */
  readAfter(): Promise<number | undefined> {
    return this.hooks.refreshUsage(COMPACT_AFTER_READ_TIMEOUT_MS);
  }

  emit(turnId: number, cardId: string, status: ToolCallStatus, title: string, extra?: { reason?: string }): void {
    if (this.hooks.ingest) {
      this.hooks.ingest(
        decodeOmpCompactCardFrame({
          turnId,
          toolCallId: cardId,
          status,
          title,
          ...(extra?.reason ? { reason: extra.reason } : {}),
        }),
      );
      return;
    }
    const card = buildToolCard(
      {
        turnId,
        toolCallId: cardId,
        title,
        toolKind: 'compact',
        status,
        ...(extra?.reason ? { content: buildToolContent({ text: extra.reason }) } : {}),
      },
      this.hooks.cardOpts(),
    );
    if (card) this.hooks.emit(card);
  }

  /** 标题标准指标形态的百分比口径：引擎自报窗口优先，主进程下发兜底。 */
  titleFor(before: number | undefined, after: number | undefined, isAuto: boolean): string {
    const { engine, fallback } = this.hooks.windows();
    return compactionCardTitleText(before, after, engine || fallback || undefined, isAuto);
  }

  onAutoStart(frame: OmpFrame): void {
    const turnId = this.hooks.turnId();
    this.emit(turnId, this.idFor(turnId), 'in_progress', L('自动压缩上下文…', 'Auto-compacting context…'), {
      reason: str(frame.reason),
    });
  }

  onAutoEnd(frame: OmpFrame): void {
    const turnId = this.hooks.turnId();
    const cardId = this.idFor(turnId);
    const result = isRecord(frame.result) ? frame.result : undefined;
    const before = result ? num(result.tokensBefore) : undefined;
    if (frame.aborted === true) {
      this.emit(turnId, cardId, 'canceled', L('自动压缩已中止', 'Auto-compaction aborted'));
      void this.hooks.refreshUsage();
      return;
    }
    const errorMessage = str(frame.errorMessage);
    if (errorMessage) {
      this.emit(turnId, cardId, 'failed', errorMessage);
      void this.hooks.refreshUsage();
      return;
    }
    // 成功：先补读压缩后水位再收卡（`auto_compaction_end.result` 同样只有 tokensBefore）。
    // 收卡用**帧到达时**的 turnId/cardId —— 补读期间回合可能已被下一帧推进。
    void (async () => {
      const after = await this.readAfter();
      this.emit(turnId, cardId, 'completed', this.titleFor(before, after, true));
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
