import type { ChatSelection, EngineEvent, EngineId, WebDebugCard } from '@shared/types';
import type { XAgentDispatchSpec } from '@shared/xagentDispatch';
import type { SessionLinkDraftItem } from '@shared/sessionLink';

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
  webDebugCard?: WebDebugCard;
  xagentDispatch?: XAgentDispatchSpec;
  sessionLinks?: SessionLinkDraftItem[];
  commandId?: string;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * codex 等「steer 可确认」引擎的待回显登记：RPC 已接受、引擎尚未真正
 * 消费（drain pending input）的 steer。真实确认后回显；超时仅审计，
 * 未确认项由撤回或回合结束统一取消，不合成 user.echo。
 */
export class SteerEchoTracker {
  private readonly pending = new Map<string, Map<string, PendingSteerEcho>>();
  private readonly lateAfterEngineCancel = new Map<string, Map<string, PendingSteerEcho>>();
  private readonly timeoutMs: number;

  constructor(private readonly host: SteerEchoHost) {
    this.timeoutMs = host.timeoutMs ?? STEER_CONFIRM_TIMEOUT_MS;
  }

  /** 登记待确认的 steer 回显；真实确认或回合末取消时结算。 */
  track(
    sessionId: string,
    messageId: string,
    text: string,
    attachments?: string[],
    selections?: ChatSelection[],
    xagentDispatch?: XAgentDispatchSpec,
    commandId?: string,
    webDebugCard?: WebDebugCard,
    sessionLinks?: SessionLinkDraftItem[],
  ): void {
    this.cancel(sessionId, messageId);
    this.lateAfterEngineCancel.get(sessionId)?.delete(messageId);
    const timer = setTimeout(() => this.unconfirmed(sessionId, messageId), this.timeoutMs);
    let byMessage = this.pending.get(sessionId);
    if (!byMessage) {
      byMessage = new Map();
      this.pending.set(sessionId, byMessage);
    }
    byMessage.set(messageId, {
      text,
      attachments,
      ...(selections?.length ? { selections } : {}),
      ...(webDebugCard ? { webDebugCard } : {}),
      ...(xagentDispatch ? { xagentDispatch } : {}),
      ...(sessionLinks?.length ? { sessionLinks } : {}),
      ...(commandId ? { commandId } : {}),
      timer,
    });
    log.info('session', 'steer echo tracked', { sessionId, messageId });
  }

  /** 读取待回显条目的因果 commandId（用于 turnId<=0 跨回合移交 DispatchOwner）。 */
  commandIdOf(sessionId: string, messageId: string): string | undefined {
    return (
      this.pending.get(sessionId)?.get(messageId)?.commandId ??
      this.lateAfterEngineCancel.get(sessionId)?.get(messageId)?.commandId
    );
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

  /** 取消登记；引擎/回合末取消保留同代迟到真实确认，用户撤回与关闭则彻底清账。 */
  cancel(sessionId: string, messageId: string, preserveLateConfirmation = false): void {
    const lateByMessage = this.lateAfterEngineCancel.get(sessionId);
    lateByMessage?.delete(messageId);
    if (lateByMessage?.size === 0) this.lateAfterEngineCancel.delete(sessionId);
    const byMessage = this.pending.get(sessionId);
    const entry = byMessage?.get(messageId);
    if (!entry) return;
    clearTimeout(entry.timer);
    byMessage!.delete(messageId);
    if (byMessage!.size === 0) this.pending.delete(sessionId);
    if (!preserveLateConfirmation || !this.host.hasSession(sessionId)) return;
    const late = this.lateAfterEngineCancel.get(sessionId) ?? new Map<string, PendingSteerEcho>();
    late.delete(messageId);
    late.set(messageId, entry);
    while (late.size > 64) {
      const oldest = late.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      late.delete(oldest);
    }
    this.lateAfterEngineCancel.set(sessionId, late);
  }

  /** 真实 steer.confirmed 的唯一回显出口。 */
  flush(sessionId: string, messageId: string, turnId = 0): boolean {
    const byMessage = this.pending.get(sessionId);
    const lateByMessage = this.lateAfterEngineCancel.get(sessionId);
    const entry = byMessage?.get(messageId) ?? lateByMessage?.get(messageId);
    if (!entry) {
      log.info('session', 'steer echo flush skipped unregistered', { sessionId, messageId, turnId });
      return false;
    }
    log.info('session', 'steer echo flushed', {
      sessionId,
      messageId,
      turnId,
      late: byMessage?.has(messageId) !== true,
    });
    clearTimeout(entry.timer);
    byMessage?.delete(messageId);
    lateByMessage?.delete(messageId);
    if (byMessage?.size === 0) this.pending.delete(sessionId);
    if (lateByMessage?.size === 0) this.lateAfterEngineCancel.delete(sessionId);
    if (!this.host.hasSession(sessionId)) return false;
    this.host.forward(sessionId, {
      type: 'user.echo',
      turnId,
      text: entry.text,
      attachments: entry.attachments,
      ...(entry.selections?.length ? { selections: entry.selections } : {}),
      ...(entry.webDebugCard ? { webDebugCard: entry.webDebugCard } : {}),
      ...(entry.xagentDispatch ? { xagentDispatch: entry.xagentDispatch } : {}),
      ...(entry.sessionLinks?.length ? { sessionLinks: entry.sessionLinks } : {}),
      messageId,
    });
    return true;
  }

  /** 是否存在待接收的「同代引擎取消后迟到确认」（契约 504 放行判据）。 */
  hasLateConfirmCandidate(sessionId: string, messageId?: string): boolean {
    return Boolean(messageId && this.lateAfterEngineCancel.get(sessionId)?.has(messageId));
  }

  pendingIds(sessionId: string): string[] {
    return [...(this.pending.get(sessionId)?.keys() ?? [])];
  }

  /** 会话关闭：清该会话全部待回显登记（不回显）。 */
  clear(sessionId: string): void {
    const byMessage = this.pending.get(sessionId);
    if (byMessage) {
      for (const entry of byMessage.values()) clearTimeout(entry.timer);
      this.pending.delete(sessionId);
    }
    this.lateAfterEngineCancel.delete(sessionId);
  }

  /** 应用退出（disposeAll）：清全部会话待回显定时器与台账，防退出后定时器孤立触发。 */
  clearAll(): void {
    for (const byMessage of this.pending.values()) {
      for (const entry of byMessage.values()) clearTimeout(entry.timer);
    }
    this.pending.clear();
    this.lateAfterEngineCancel.clear();
  }

  /** 该会话是否有待确认的 steer（消息常驻淘汰与 adapter 挂起的忙碌判据）。 */
  hasPending(sessionId: string): boolean {
    return this.pending.has(sessionId);
  }
}
