import type { ChatSelection, EngineEvent, EngineId } from '@shared/types';
import type { XAgentDispatchSpec } from '@shared/xagentDispatch';

import { log } from '../../log/logger';

/** steer 未确认告警时限；到点只审计，不冒充引擎已消费。 */
export const STEER_CONFIRM_TIMEOUT_MS = 60_000;

export interface SteerEchoHost {
  /** 会话是否仍存活（已关闭/删除的会话不再回显）。 */
  hasSession(sessionId: string): boolean;
  /** 会话引擎（超时兜底的审计归属；模块内保留 `?? 'opencode'` 兜底）。 */
  engineOf(sessionId: string): EngineId | undefined;
  /** 下发渲染层（晚绑定：`(id, e) => this.forward(id, e)`，禁止构造期缓存）。 */
  forward(sessionId: string, event: EngineEvent): void;
  /** 协议审计记账（映射 `compatAudit.record`；模块不 import 该单例）。 */
  recordAudit(engine: EngineId, kind: 'steer-unconfirmed', detail: string, raw: string): void;
  /** 确认兜底上限，默认 STEER_CONFIRM_TIMEOUT_MS（测试可注入更短时限）。 */
  timeoutMs?: number;
}

interface PendingSteerEcho {
  text: string;
  attachments?: string[];
  selections?: ChatSelection[];
  xagentDispatch?: XAgentDispatchSpec;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * codex 等「steer 可确认」引擎的待回显登记：RPC 已接受、引擎尚未真正
 * 消费（drain pending input）的 steer。真实确认后回显；超时仅审计，
 * 未确认项由撤回或回合结束统一取消，不合成 user.echo。
 */
export class SteerEchoTracker {
  private readonly pending = new Map<string, Map<string, PendingSteerEcho>>();
  private readonly timeoutMs: number;

  constructor(private readonly host: SteerEchoHost) {
    this.timeoutMs = host.timeoutMs ?? STEER_CONFIRM_TIMEOUT_MS;
  }

  /** 登记待确认的 steer 回显；真实确认或回合末取消时结算。 */
  track(sessionId: string, messageId: string, text: string, attachments?: string[], selections?: ChatSelection[], xagentDispatch?: XAgentDispatchSpec): void {
    this.cancel(sessionId, messageId);
    const timer = setTimeout(() => this.unconfirmed(sessionId, messageId), this.timeoutMs);
    let byMessage = this.pending.get(sessionId);
    if (!byMessage) {
      byMessage = new Map();
      this.pending.set(sessionId, byMessage);
    }
    byMessage.set(messageId, { text, attachments, ...(selections?.length ? { selections } : {}), ...(xagentDispatch ? { xagentDispatch } : {}), timer });
  }

  private unconfirmed(sessionId: string, messageId: string): void {
    if (!this.pending.get(sessionId)?.has(messageId)) return;
    if (!this.host.hasSession(sessionId)) {
      this.clear(sessionId);
      return;
    }
    const engine = this.host.engineOf(sessionId) ?? 'opencode';
    this.host.recordAudit(
      engine,
      'steer-unconfirmed',
      'steer',
      `超过 ${Math.round(this.timeoutMs / 1000)}s 未收到引擎确认，保持待确认且不合成用户回显`,
    );
    log.warn('session', 'steer unconfirmed; keeping pending without synthetic echo', { sessionId, messageId, engine });
  }

  /** 取消登记（注入被拒/会话关闭）：不回显、只清定时器。 */
  cancel(sessionId: string, messageId: string): void {
    const byMessage = this.pending.get(sessionId);
    const entry = byMessage?.get(messageId);
    if (!entry) return;
    clearTimeout(entry.timer);
    byMessage!.delete(messageId);
    if (byMessage!.size === 0) this.pending.delete(sessionId);
  }

  /** 真实 steer.confirmed 的唯一回显出口。 */
  flush(sessionId: string, messageId: string, turnId = 0): void {
    const byMessage = this.pending.get(sessionId);
    const entry = byMessage?.get(messageId);
    if (!entry) return;
    clearTimeout(entry.timer);
    byMessage!.delete(messageId);
    if (byMessage!.size === 0) this.pending.delete(sessionId);
    if (!this.host.hasSession(sessionId)) return;
    this.host.forward(sessionId, {
      type: 'user.echo',
      turnId,
      text: entry.text,
      attachments: entry.attachments,
      ...(entry.selections?.length ? { selections: entry.selections } : {}),
      ...(entry.xagentDispatch ? { xagentDispatch: entry.xagentDispatch } : {}),
      messageId,
    });
  }

  pendingIds(sessionId: string): string[] {
    return [...(this.pending.get(sessionId)?.keys() ?? [])];
  }

  /** 会话关闭：清该会话全部待回显登记（不回显）。 */
  clear(sessionId: string): void {
    const byMessage = this.pending.get(sessionId);
    if (!byMessage) return;
    for (const entry of byMessage.values()) clearTimeout(entry.timer);
    this.pending.delete(sessionId);
  }

  /** 应用退出（disposeAll）：清全部会话待回显定时器与台账，防退出后定时器孤立触发。 */
  clearAll(): void {
    for (const byMessage of this.pending.values()) {
      for (const entry of byMessage.values()) clearTimeout(entry.timer);
    }
    this.pending.clear();
  }

  /** 该会话是否有待确认的 steer（消息常驻淘汰与 adapter 挂起的忙碌判据）。 */
  hasPending(sessionId: string): boolean {
    return this.pending.has(sessionId);
  }
}
