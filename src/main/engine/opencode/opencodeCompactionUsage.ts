/**
 * opencodeCompactionUsage — opencode v2 用量账本、上下文水位回填与压缩卡片状态机。
 *
 * 从 `OpencodeAdapter` 抽出的计费与压缩子控制器：
 * - 回合账（`turnUsage` 以 `session.step.ended` 逐步值为正源，`session.usage.updated`
 *   累计差分仅作异常/中断回合兜底，且无基准跳过）；
 * - 后台子代理未入账携带池（`backgroundUsage` / `backgroundDurationMs` + `takeBackgroundUsage()`）；
 * - resume 上下文水位防回盖补拉（`stepSeq` 代次守卫 + completed compaction 边界）；
 * - 手动/自动压缩起跑与成对 `before → after · 释放量` 压缩卡片结算。
 */

import type { UsageInfo } from '@shared/types';
import type { InFlightUsageSnapshot } from '../EngineAdapter';
import type { UsageKernelProfile } from '../ir';
import type { ToolCardController } from '../lifecycle/toolCardController';
import { buildToolContent, syntheticCardId } from '../toolCard';
import {
  addBreakdown,
  breakdownOf,
  bucketsToBreakdown,
  diffCumulative,
  snapshotFromBreakdown,
  TurnUsageAccumulator,
} from '../turnUsage';
import { L } from '../../i18n';
import { compatAudit } from '../compatAudit';
import { log } from '../../log/logger';
import { ocV2SessionRoute } from './opencodeProtocol';
import { errMsg, tokensOf } from './opencodeFrames';

type Json = Record<string, unknown>;

export interface OpencodeTokenBucket {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface OpencodeCompactionUsageHost {
  getSessionId: () => string;
  getTurnId: () => number;
  getModelId: () => string;
  isTurnActive: () => boolean;
  isDisposed: () => boolean;
  getContextWindow: (modelId: string) => number | undefined;
  usageProfile?: UsageKernelProfile;
  toolCards: ToolCardController;
  emitUsageUpdate: (frame: { used: number; size: number; costUsd?: number }) => void;
  api: (path: string, init?: { method?: string; body?: string }) => Promise<{ ok: boolean; status: number; json: unknown }>;
}

export class OpencodeCompactionUsage {
  turnTokens: OpencodeTokenBucket | undefined;
  lastStepTokens: OpencodeTokenBucket | undefined;
  private lastCumulative: OpencodeTokenBucket | undefined;
  private turnBaseCumulative: OpencodeTokenBucket | undefined;
  private stepSeq = 0;
  private readonly turnUsage: TurnUsageAccumulator;
  private hasStepUsage = false;
  private turnCost = 0;
  private readonly backgroundUsage: TurnUsageAccumulator;
  private backgroundDurationMs = 0;
  private compactionCardId = '';
  private compactionBefore: number | undefined;

  constructor(private readonly host: OpencodeCompactionUsageHost) {
    this.turnUsage = new TurnUsageAccumulator({ profile: host.usageProfile });
    this.backgroundUsage = new TurnUsageAccumulator({ profile: host.usageProfile });
  }

  /** 新回合起跑（prompt 回合 & 自发接续回合共用）：捕获差分基准并重置回合账。 */
  onTurnStart(): void {
    this.turnTokens = undefined;
    this.turnBaseCumulative = this.lastCumulative;
    this.lastCumulative = undefined;
    this.turnUsage.reset();
    this.hasStepUsage = false;
    this.turnCost = 0;
  }

  /** `session.step.ended`：逐步用量入回合账，刷新上下文水位与 `stepSeq` 代次。 */
  onStepEnded(t: OpencodeTokenBucket, cost = 0): void {
    this.turnUsage.addRaw(
      { input: t.input, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite, output: t.output + t.reasoning },
      { calls: 1 },
    );
    this.hasStepUsage = true;
    this.turnCost += cost;
    this.stepSeq++;
    this.lastStepTokens = t;
    const used = t.input + t.output + t.reasoning + t.cacheRead + t.cacheWrite;
    if (used > 0 && this.host.isTurnActive()) {
      this.host.emitUsageUpdate({ used, size: this.host.getContextWindow(this.host.getModelId()) ?? 0 });
    }
  }

  /** `session.usage.updated`：记录会话累计值，仅作兜底差分与基准来源。 */
  onUsageUpdated(t: OpencodeTokenBucket): void {
    this.lastCumulative = t;
    this.turnTokens = t;
  }
  addChildTurnUsage(
    raw: { input: number; cacheRead: number; cacheWrite: number; output: number },
    opts: { calls: number; model?: string },
  ): void {
    this.turnUsage.addRaw(raw, opts);
    this.hasStepUsage = true;
  }

  addChildBackgroundUsage(
    raw: { input: number; cacheRead: number; cacheWrite: number; output: number },
    opts: { calls: number; model?: string },
  ): void {
    this.backgroundUsage.addRaw(raw, opts);
  }

  addBackgroundDurationMs(ms: number): void {
    this.backgroundDurationMs += ms;
  }

  dispose(): void {
    this.compactionCardId = '';
    this.compactionBefore = undefined;
    this.warnLeftoverBackgroundOnDispose();
  }

  /** dispose 时检查未冲账的携带池：有残量则写入兼容审计 + 告警，不静默丢弃。 */
  warnLeftoverBackgroundOnDispose(): void {
    const leftover = this.backgroundUsage.peek();
    if (leftover && (leftover.inputTokens || leftover.outputTokens || leftover.cachedInputTokens)) {
      compatAudit.record(
        'opencode',
        'usage-dropped',
        `background subagent usage dropped at dispose: in=${leftover.inputTokens} out=${leftover.outputTokens} cached=${leftover.cachedInputTokens}`,
        leftover,
      );
      log.warn('engine.opencode', 'background usage dropped at dispose (not flushed to ledger)', {
        inputTokens: leftover.inputTokens,
        outputTokens: leftover.outputTokens,
        cachedInputTokens: leftover.cachedInputTokens,
      });
    }
  }

  /** 取出并清空未入账的后台子代理用量与派生时长。 */
  takeBackgroundUsage(): UsageInfo | undefined {
    const u = this.backgroundUsage.finish();
    if (!u) return undefined;
    const durationMs = this.backgroundDurationMs;
    this.backgroundUsage.reset();
    this.backgroundDurationMs = 0;
    log.info('engine.opencode', 'background subagent usage taken for ledger flush', {
      inputTokens: u.inputTokens,
      outputTokens: u.outputTokens,
      cachedInputTokens: u.cachedInputTokens ?? 0,
      apiCalls: u.apiCalls ?? 0,
      durationMs,
    });
    return durationMs > 0 ? { ...u, durationMs } : u;
  }

  /** 在途检查点用量只读快照（与兜底差分同口径、不写回累加器）。 */
  snapshotInFlightUsage(): InFlightUsageSnapshot | null {
    this.syncUsageContext();
    const base = this.turnUsage.snapshot();
    const t = this.turnTokens;
    if (this.hasStepUsage || !t) return base;
    const cum = this.turnBaseCumulative;
    if (!cum) return base;
    const fallback = bucketsToBreakdown({
      input: Math.max(0, t.input - cum.input),
      cacheRead: Math.max(0, t.cacheRead - cum.cacheRead),
      cacheWrite: Math.max(0, t.cacheWrite - cum.cacheWrite),
      output: Math.max(0, t.output + t.reasoning - (cum.output + cum.reasoning)),
    });
    const cur = base ? breakdownOf(base.inputTokens, base.cachedInputTokens, base.outputTokens) : undefined;
    return snapshotFromBreakdown(addBreakdown(cur, fallback), base?.apiCalls ?? 0, base?.contextUsed);
  }

  /** 回合收尾汇总：`feedFallbackUsage` + 上下文同步 + `turnCost` 上报，返回本回合 `UsageInfo`。 */
  finishTurnUsage(): UsageInfo | undefined {
    this.feedFallbackUsage();
    this.syncUsageContext();
    const usage = this.turnUsage.finish();
    if (this.turnCost > 0) {
      this.host.emitUsageUpdate({
        used: usage?.contextUsed ?? 0,
        size: usage?.contextMax ?? 0,
        costUsd: this.turnCost,
      });
    }
    return usage;
  }

  /** 回合收尾后清零当轮统计，保留 `lastCumulative` / `lastStepTokens` 供下轮基准与水位使用。 */
  resetAfterTurnEnd(): void {
    this.turnTokens = undefined;
    this.turnBaseCumulative = undefined;
    this.turnUsage.reset();
    this.hasStepUsage = false;
    this.turnCost = 0;
  }

  /** resume 后 fire-and-forget 回拉最近上下文水位（带 `stepSeq` 防覆盖代次守卫）。 */
  async backfillContextUsage(): Promise<void> {
    const seq = this.stepSeq;
    try {
      const res = await this.host.api(`${ocV2SessionRoute(this.host.getSessionId(), 'message')}?limit=50&order=desc`);
      if (!res.ok) {
        log.debug('engine.opencode', 'resume usage backfill skipped (fetch failed)', { status: res.status });
        return;
      }
      const rows = (res.json as Json | undefined)?.data;
      if (!Array.isArray(rows)) return;
      for (const row of rows as Json[]) {
        const type = String(row?.type ?? '');
        if (type === 'compaction') {
          if (String((row as Json)?.status ?? '') === 'completed') return;
          continue;
        }
        if (type !== 'assistant') continue;
        const tokens = row?.tokens as Json | undefined;
        if (!tokens) continue;
        const t = tokensOf(tokens);
        if (t.output <= 0) continue;
        const used = t.input + t.output + t.reasoning + t.cacheRead + t.cacheWrite;
        if (used <= 0 || this.host.isDisposed()) return;
        if (seq !== this.stepSeq) return;
        this.lastStepTokens = t;
        this.host.emitUsageUpdate({ used, size: this.host.getContextWindow(this.host.getModelId()) ?? 0 });
        return;
      }
    } catch (err) {
      log.debug('engine.opencode', 'resume usage backfill failed — skipped', { err: errMsg(err) });
    }
  }

  /** 当前已知上下文总水位（五桶求和）。 */
  contextUsed(): number | undefined {
    const t = this.lastStepTokens;
    if (!t) return undefined;
    return t.input + t.output + t.reasoning + t.cacheRead + t.cacheWrite;
  }

  /** 手动 `compact()` 触发起跑卡。 */
  openCompactionCard(): void {
    this.compactionBefore = this.contextUsed();
    this.compactionCardId = syntheticCardId('compact');
    this.host.toolCards.emitOpen({
      turnId: this.host.getTurnId(),
      toolCallId: this.compactionCardId,
      mode: 'patch',
      title: L('正在压缩上下文', 'Compacting context'),
      toolKind: 'compact',
      status: 'in_progress',
    });
  }

  /** `session.compaction.started`：复用已有起跑卡或自发建卡，补填压缩前水位。 */
  onCompactionStarted(): void {
    if (!this.compactionCardId) {
      this.compactionCardId = syntheticCardId('compact');
      this.host.toolCards.emitOpen({
        turnId: this.host.getTurnId(),
        toolCallId: this.compactionCardId,
        mode: 'patch',
        title: L('正在压缩上下文', 'Compacting context'),
        toolKind: 'compact',
        status: 'in_progress',
      });
    }
    if (this.compactionBefore === undefined) this.compactionBefore = this.contextUsed();
  }

  /** `session.compaction.ended|failed`：清过时水位并落成对终态压缩卡。 */
  finishCompaction(ok: boolean, errorMessage?: string): void {
    this.lastStepTokens = undefined;
    this.emitCompactionCard(ok, errorMessage);
  }

  private emitCompactionCard(ok: boolean, errorMessage?: string): void {
    const after = this.contextUsed();
    const before = this.compactionBefore;
    const window = this.host.getContextWindow(this.host.getModelId()) ?? 0;
    const pct = (v: number | undefined): string =>
      window > 0 && v !== undefined ? ` (${Math.round((v / window) * 100)}%)` : '';
    const saved = before !== undefined && after !== undefined ? Math.max(0, before - after) : undefined;
    const text = ok
      ? L(
          `已压缩上下文：${before ?? '?'}${pct(before)} → ${after ?? '?'}${pct(after)}${saved !== undefined ? ` · 释放 ${saved}${pct(saved)}` : ''}`,
          `Context compacted: ${before ?? '?'}${pct(before)} → ${after ?? '?'}${pct(after)}${saved !== undefined ? ` · freed ${saved}${pct(saved)}` : ''}`,
        )
      : L(
          `压缩失败：${errorMessage ?? ''}`,
          `Compaction failed: ${errorMessage ?? ''}`,
        );
    this.host.toolCards.emitSettle({
      turnId: this.host.getTurnId(),
      toolCallId: this.compactionCardId || syntheticCardId('compact'),
      mode: 'snapshot',
      title: ok ? L('已压缩上下文', 'Context compacted') : L('压缩失败', 'Compaction failed'),
      toolKind: 'compact',
      status: ok ? 'completed' : 'failed',
      content: buildToolContent({ text }),
    });
    this.compactionCardId = '';
    this.compactionBefore = undefined;
  }

  private feedFallbackUsage(): void {
    const t = this.turnTokens;
    if (this.hasStepUsage || !t) return;
    const base = this.turnBaseCumulative;
    if (!base) return;
    const baseB = bucketsToBreakdown({
      input: base.input,
      cacheRead: base.cacheRead,
      cacheWrite: base.cacheWrite,
      output: base.output + base.reasoning,
    });
    const curB = bucketsToBreakdown({
      input: t.input,
      cacheRead: t.cacheRead,
      cacheWrite: t.cacheWrite,
      output: t.output + t.reasoning,
    });
    const delta = diffCumulative(baseB, curB, this.host.usageProfile?.supportsNegativeResetDetection ?? true);
    if (delta.inputTokens || delta.outputTokens || delta.cachedInputTokens) {
      this.turnUsage.add(delta);
    }
    this.hasStepUsage = true;
  }

  private syncUsageContext(): void {
    const t = this.lastStepTokens;
    const acc = t ? undefined : this.turnUsage.peek();
    const used = t
      ? t.input + t.output + t.reasoning + t.cacheRead + t.cacheWrite
      : acc
        ? acc.inputTokens + acc.outputTokens
        : undefined;
    this.turnUsage.setContext({ used, max: this.host.getContextWindow(this.host.getModelId()) });
  }
}
