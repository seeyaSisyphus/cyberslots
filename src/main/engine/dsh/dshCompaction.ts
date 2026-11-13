/**
 * dshCompaction — DSH 手动 `/compact` 与自动 `compaction/start|end` 压缩卡及水位回流。
 *
 * 把 `DshAdapter` 中的手动压缩生命周期、自动压缩 16 条有界去重台账与
 * `session/projections` 水位回流收口为独立模块化组件；同时导出 `errMsg` 错误原因展开工具。
 */

import type { ToolCallStatus } from '@shared/types';
import { L } from '../../i18n';
import { compactionCardTitleText } from '../compactionFormat';
import { syntheticCardId, type ToolCardFrame } from '../toolCard';
import {
  dshRpc,
  parseSessionProjections,
  sessionProjectionsArgs,
  SESSION_PROJECTIONS_ENDPOINT,
  type DshConnection,
  type DshNormalizedEvent,
} from './protocol';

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
  emitToolUpsert: (frame: ToolCardFrame) => void;
  runSlashCommand: (
    line: string,
    label: string,
    opts?: { timeoutMs?: number; notFound?: string },
  ) => Promise<string>;
  controlTimeoutMs: number;
}

export class DshCompaction {
  /** 自动压缩在途卡（compactionId → 卡描述）。 */
  private readonly autoCompactionCards = new Map<string, { id: string; turnId: number; before?: number }>();
  /** 已收口的自动压缩 id 有界台账（上限 16，防断线重放重发重复卡片）。 */
  private readonly settledAutoCompactions = new Set<string>();

  constructor(private readonly host: DshCompactionHost) {}

  /** 手动上下文压缩（UI「压缩」按钮或 `/compact` 无参触发）。 */
  async compact(): Promise<void> {
    const turnId = this.host.getTurnId();
    const lastCallTotal = this.host.getLastCallTotal();
    const before = lastCallTotal > 0 ? lastCallTotal : undefined;
    const card = { id: syntheticCardId('compact'), turnId };
    this.emitCompactCard(card, 'in_progress', L('正在压缩上下文…', 'Compacting context…'));
    try {
      const receipt = await this.host.runSlashCommand('/compact', '/compact', {
        timeoutMs: DSH_COMPACT_TIMEOUT_MS,
        notFound: L(
          '当前 dsh 模式未挂载 /compact（极简模式不含上下文压缩）',
          'This dsh mode has no /compact mounted (minimal does not include compaction)',
        ),
      });
      if (receipt === DSH_COMPACT_NOOP_RECEIPT) {
        this.emitCompactCard(card, 'canceled', L('未发生压缩', 'No compaction happened'));
        return;
      }
      const after = await this.refreshContextPressure();
      const contextMax = this.host.getContextMax();
      this.emitCompactCard(
        card,
        'completed',
        compactionCardTitleText(before, after, contextMax > 0 ? contextMax : undefined, false),
      );
    } catch (err) {
      const message = errMsg(err);
      if (message.trim() === DSH_COMPACT_CANCELLED_RECEIPT) {
        this.emitCompactCard(card, 'canceled', L('已中止压缩上下文', 'Context compaction aborted'));
        return;
      }
      this.emitCompactCard(card, 'failed', message);
      throw err;
    }
  }

  /** 引擎自动压缩起卡（忽略携带 `sourceCommandId` 的手动触发事件）。 */
  openAutoCompactionCard(evt: Extract<DshNormalizedEvent, { kind: 'compactionStart' }>): void {
    if (evt.sourceCommandId !== undefined) return;
    if (this.autoCompactionCards.has(evt.compactionId) || this.settledAutoCompactions.has(evt.compactionId)) return;
    const lastCallTotal = this.host.getLastCallTotal();
    const card = {
      id: syntheticCardId('compact'),
      turnId: this.host.getTurnId(),
      before: lastCallTotal > 0 ? lastCallTotal : undefined,
    };
    this.autoCompactionCards.set(evt.compactionId, card);
    this.emitCompactCard(card, 'in_progress', L('正在自动压缩上下文…', 'Auto-compacting context…'));
  }

  /** 引擎自动压缩终态收卡（缺 start 仍建终态卡；成功后补读投影水位）。 */
  settleAutoCompactionCard(evt: Extract<DshNormalizedEvent, { kind: 'compactionEnd' }>): void {
    if (evt.sourceCommandId !== undefined) return;
    if (this.settledAutoCompactions.has(evt.compactionId)) return;
    const lastCallTotal = this.host.getLastCallTotal();
    const card = this.autoCompactionCards.get(evt.compactionId) ?? {
      id: syntheticCardId('compact'),
      turnId: this.host.getTurnId(),
      before: lastCallTotal > 0 ? lastCallTotal : undefined,
    };
    this.autoCompactionCards.delete(evt.compactionId);
    this.markAutoCompactionSettled(evt.compactionId);
    if (evt.error !== undefined) {
      this.emitCompactCard(card, 'failed', evt.error);
      void this.refreshContextPressure().catch(() => {});
      return;
    }
    void (async () => {
      const after = await this.refreshContextPressure();
      if (this.host.isDisposed()) return;
      const contextMax = this.host.getContextMax();
      this.emitCompactCard(
        card,
        'completed',
        compactionCardTitleText(card.before, after, contextMax > 0 ? contextMax : undefined, true),
      );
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

  private markAutoCompactionSettled(compactionId: string): void {
    this.settledAutoCompactions.add(compactionId);
    if (this.settledAutoCompactions.size <= 16) return;
    const oldest = this.settledAutoCompactions.values().next().value;
    if (oldest !== undefined) this.settledAutoCompactions.delete(oldest);
  }

  private emitCompactCard(card: { id: string; turnId: number }, status: ToolCallStatus, title: string): void {
    this.host.emitToolUpsert({ turnId: card.turnId, toolCallId: card.id, title, toolKind: 'compact', status });
  }
}
