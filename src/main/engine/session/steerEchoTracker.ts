import type { EngineEvent, EngineId } from '@shared/types';

import { log } from '../../log/logger';

/** steer 确认兜底：引擎接受后迟迟没有 userMessage item（回合中断/连接
 *  异常）时按已送达回显，避免队列项和气泡永久卡在「引导中」。 */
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
  timer: ReturnType<typeof setTimeout>;
}

/**
 * codex 等「steer 可确认」引擎的待回显登记：RPC 已接受、引擎尚未真正
 * 消费（drain pending input）的 steer。确认或超时后补发 user.echo。
 */
export class SteerEchoTracker {
  private readonly pending = new Map<string, Map<string, PendingSteerEcho>>();
  private readonly timeoutMs: number;

  constructor(private readonly host: SteerEchoHost) {
    this.timeoutMs = host.timeoutMs ?? STEER_CONFIRM_TIMEOUT_MS;
  }

  /** 登记待确认的 steer 回显；确认到达或超时后统一补发 user.echo。 */
  track(sessionId: string, messageId: string, text: string, attachments?: string[]): void {
    this.cancel(sessionId, messageId);
    const timer = setTimeout(() => this.flush(sessionId, messageId), this.timeoutMs);
    let byMessage = this.pending.get(sessionId);
    if (!byMessage) {
      byMessage = new Map();
      this.pending.set(sessionId, byMessage);
    }
    byMessage.set(messageId, { text, attachments, timer });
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

  /** 确认/超时路径统一出口：补发 user.echo 并清理登记。
   *
   *  `confirmed` 区分两条来路：引擎真确认（`steer.confirmed`）vs **60s 超时兜底**。
   *  两者都发 `user.echo`（渲染层据此把队列项移出「引导中」，否则会永久卡住），但
   *  超时那条**并不知道模型有没有看到** —— 旧实现让它静默冒充「已送达」。现在如实
   *  记一条协议审计 + 告警：用户侧的观感与旧行为一致（气泡照常落地），但
   *  「这条引导其实没被引擎确认」在兼容性诊断里查得到，不再无声无息。 */
  flush(sessionId: string, messageId: string, turnId = 0, confirmed = false): void {
    const byMessage = this.pending.get(sessionId);
    const entry = byMessage?.get(messageId);
    if (!entry) return;
    clearTimeout(entry.timer);
    byMessage!.delete(messageId);
    if (byMessage!.size === 0) this.pending.delete(sessionId);
    if (!this.host.hasSession(sessionId)) return; // 会话已关闭/删除：不再回显
    if (!confirmed) {
      const engine = this.host.engineOf(sessionId) ?? 'opencode';
      this.host.recordAudit(
        engine,
        'steer-unconfirmed',
        'steer',
        `超过 ${Math.round(this.timeoutMs / 1000)}s 未收到引擎确认，已按「已送达」回显（模型可能并未看到这条输入）`,
      );
      log.warn('session', 'steer unconfirmed — echoed by timeout fallback', { sessionId, messageId, engine });
    }
    this.host.forward(sessionId, {
      type: 'user.echo',
      turnId,
      text: entry.text,
      attachments: entry.attachments,
      messageId,
    });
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
