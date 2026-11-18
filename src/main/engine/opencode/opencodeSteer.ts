/**
 * opencodeSteer — opencode v2 运行期实时引导（steer）、inbox 对账与撤回结算。
 *
 * 从 `OpencodeAdapter` 抽出的 steer 协议台账：前置登记 `msg_` 锚点、处理
 * `409 ConflictError` 重试与已撤回 id 甄别、降级 `delivery !== 'steer'`、
 * `session.inbox.delivered|cancelled` 确认/取消对账，以及并发幂等 `cancelSteer` 与中止清账。
 */

import type { SteerCancelResult } from '@shared/types';
import type { CanonicalFrameSink } from '../ir';
import { compatAudit } from '../compatAudit';
import { log } from '../../log/logger';
import { ocV2SessionRoute } from './opencodeProtocol';
import { errMsg, firstString } from './opencodeFrames';

type Json = Record<string, unknown>;

export const STEER_POST_TIMEOUT_MS = 60_000;
export const STEER_CANCEL_ACK_TIMEOUT_MS = 3_000;
export const MAX_PENDING_STEER_ACKS = 64;
const MAX_CANCELLED_INBOX_IDS = 64;

export function stripMsgPrefix(id: string): string {
  return id.startsWith('msg_') ? id.slice(4) : id;
}

export interface OpencodeSteerHost {
  getSessionId: () => string;
  getTurnId: () => number;
  hasActiveTurn: () => boolean;
  ensureLive: () => Promise<void>;
  buildAttachments: (attachments?: string[]) => { files: Json[]; pathNotes: string[] };
  readonly emitFrame: CanonicalFrameSink;
  emitSteerConfirmed: (turnId: number, messageId: string) => void;
  api: (
    path: string,
    init?: { method?: string; body?: string },
    timeoutMs?: number,
  ) => Promise<{ ok: boolean; status: number; json: unknown }>;
}

interface PendingCancelWaiter {
  resolve: (r: SteerCancelResult) => void;
  timer: ReturnType<typeof setTimeout>;
  promise: Promise<SteerCancelResult>;
}

export class OpencodeSteerController {
  readonly pendingSteerAck = new Map<string, string>();
  private readonly cancelledInboxIds = new Set<string>();
  private readonly pendingSteerCancels = new Map<string, PendingCancelWaiter>();

  constructor(private readonly host: OpencodeSteerHost) {}

  /** 运行中引导：`POST /api/session/{id}/prompt` with `{delivery:'steer'}`。 */
  async steer(text: string, attachments?: string[], messageId?: string): Promise<boolean> {
    if (!this.host.hasActiveTurn()) return false;
    const engineId = messageId ? `msg_${stripMsgPrefix(messageId)}` : undefined;
    if (engineId) {
      this.pendingSteerAck.set(engineId, messageId!);
      this.trimSteerAcks();
    }
    try {
      await this.host.ensureLive();
    } catch (err) {
      log.warn('engine.opencode', 'steer aborted: runtime not live', {
        sessionId: this.host.getSessionId(),
        message: errMsg(err),
      });
      compatAudit.record('opencode', 'rejected-method', 'session/prompt(delivery=steer)', `运行时就绪失败：${errMsg(err)}`);
      return false;
    }
    const { files, pathNotes } = this.host.buildAttachments(attachments);
    let full = text;
    if (pathNotes.length) full += (full ? '\n' : '') + pathNotes.map((p) => '[附件] ' + p).join('\n');
    const body: Json = { text: full, delivery: 'steer' };
    if (files.length) body.files = files;
    if (engineId) body.id = engineId;

    let res: { ok: boolean; status: number; json: unknown };
    try {
      res = await this.host.api(
        ocV2SessionRoute(this.host.getSessionId(), 'prompt'),
        { method: 'POST', body: JSON.stringify(body) },
        STEER_POST_TIMEOUT_MS,
      );
    } catch (err) {
      log.warn('engine.opencode', 'steer channel failed', {
        sessionId: this.host.getSessionId(),
        message: errMsg(err),
      });
      compatAudit.record(
        'opencode',
        'rejected-method',
        'session/prompt(delivery=steer)',
        `通道异常（结果不确定）：${errMsg(err)}`,
      );
      return false;
    }

    if (!res.ok) {
      if (res.status === 409 && engineId) {
        if (this.cancelledInboxIds.delete(engineId)) {
          this.pendingSteerAck.delete(engineId);
          log.warn('engine.opencode', 'steer id was cancelled earlier — 409 is not a delivery', {
            sessionId: this.host.getSessionId(),
            inboxId: engineId,
          });
          return false;
        }
        log.warn('engine.opencode', 'steer id already admitted — treating as delivered', {
          sessionId: this.host.getSessionId(),
          inboxId: engineId,
        });
        return true;
      }
      log.warn('engine.opencode', 'steer rejected by engine', {
        sessionId: this.host.getSessionId(),
        status: res.status,
      });
      if (res.status !== 404) {
        compatAudit.record('opencode', 'rejected-method', 'session/prompt(delivery=steer)', `HTTP ${res.status}`);
      }
      return false;
    }

    const j = res.json as Json | undefined;
    const inner = (j?.data ?? {}) as Json;
    const inboxId = firstString(inner.id, j?.id);
    const delivery = firstString(inner.delivery, j?.delivery);
    if (delivery && delivery !== 'steer') {
      log.warn('engine.opencode', 'steer downgraded by engine', {
        sessionId: this.host.getSessionId(),
        delivery,
        inboxId,
      });
      compatAudit.record(
        'opencode',
        'protocol-mismatch',
        'session/prompt(delivery=steer)',
        `引擎降级为 delivery=${delivery}`,
      );
      return false;
    }
    if (inboxId) {
      if (inboxId !== engineId) {
        this.pendingSteerAck.set(inboxId, messageId ?? inboxId);
        this.trimSteerAcks();
        if (engineId) {
          compatAudit.record(
            'opencode',
            'protocol-mismatch',
            'session/prompt(delivery=steer)',
            `回执 id 与请求 id 不一致（${engineId} → ${inboxId}）`,
          );
        }
      }
    } else if (!engineId) {
      compatAudit.record('opencode', 'protocol-mismatch', 'session/prompt(delivery=steer)', 'response carries no inbox id');
    }
    return true;
  }

  /** 撤回一条已被引擎受理、尚未消费的 steer。 */
  async cancelSteer(messageId: string): Promise<SteerCancelResult> {
    const derived = `msg_${stripMsgPrefix(messageId)}`;
    let inboxId = this.pendingSteerAck.has(derived) ? derived : undefined;
    if (!inboxId) {
      for (const [id, mid] of this.pendingSteerAck) {
        if (mid === messageId) {
          inboxId = id;
          break;
        }
      }
    }
    if (!inboxId) return 'consumed';
    const sessionId = this.host.getSessionId();
    if (!sessionId) return 'unknown';

    const inFlight = this.pendingSteerCancels.get(inboxId);
    if (inFlight) return inFlight.promise;

    const verdict = this.waitSteerCancel(inboxId);
    let res: { ok: boolean; status: number; json: unknown };
    try {
      res = await this.host.api(ocV2SessionRoute(sessionId, `inbox/${encodeURIComponent(inboxId)}`), {
        method: 'DELETE',
      });
    } catch (err) {
      log.warn('engine.opencode', 'steer cancel channel failed', {
        sessionId,
        messageId,
        inboxId,
        message: errMsg(err),
      });
      compatAudit.record('opencode', 'rejected-method', 'session/inbox(DELETE)', `撤回通道异常（结果不确定）：${errMsg(err)}`);
      this.settleSteerCancel(inboxId, 'unknown');
      return verdict;
    }
    if (!res.ok) {
      if (res.status === 404 || res.status === 409) {
        this.settleSteerCancel(inboxId, 'consumed');
      } else {
        compatAudit.record('opencode', 'rejected-method', 'session/inbox(DELETE)', `HTTP ${res.status}`);
        this.settleSteerCancel(inboxId, 'unknown');
      }
    }
    return verdict;
  }

  /** `session.inbox.delivered` → `steer.confirmed`。 */
  ackSteer(inboxId: string): void {
    if (!this.pendingSteerAck.has(inboxId)) return;
    this.settleSteerCancel(inboxId, 'consumed');
    this.confirmSteer(inboxId);
  }

  /** `session.inbox.cancelled` → `steer.cancelled` + 记住作废 id 防后续 409 误判。 */
  handleInboxCancelled(inboxId: string): void {
    const messageId = this.pendingSteerAck.get(inboxId);
    const known = this.pendingSteerAck.delete(inboxId);
    if (known) this.rememberCancelledInbox(inboxId);
    const userInitiated = this.pendingSteerCancels.has(inboxId);
    this.settleSteerCancel(inboxId, 'cancelled');
    if (!known) return;
    this.host.emitFrame({ kind: 'steer.cancelled', messageId: messageId ?? inboxId, reason: userInitiated ? 'user' : 'engine' });
    compatAudit.record(
      'opencode',
      'rejected-method',
      'session/prompt(delivery=steer)',
      `引擎取消该输入（inboxID=${inboxId}${messageId ? `, messageId=${messageId}` : ''}）—— 未进入模型`,
    );
    log.warn('engine.opencode', 'steer cancelled by engine (never delivered)', { messageId, inboxId });
  }

  /** 用户中止回合：未消费 steer 在唯一 `turn.ended` 前逐条结算。 */
  cancelUnconsumedSteers(): void {
    for (const [inboxId, messageId] of [...this.pendingSteerAck]) {
      this.pendingSteerAck.delete(inboxId);
      this.rememberCancelledInbox(inboxId);
      this.settleSteerCancel(inboxId, 'cancelled');
      this.host.emitFrame({ kind: 'steer.cancelled', messageId, reason: 'engine' });
      compatAudit.record(
        'opencode',
        'rejected-method',
        'session/prompt(delivery=steer)',
        `回合被用户中止，该输入未进入模型（inboxID=${inboxId}）`,
      );
      log.info('engine.opencode', 'steer settled by aborted turn', { messageId, inboxId });
    }
  }

  /** dispose 清账：所有在途撤回以 `'unknown'` 收口，清空全部映射与定时器。 */
  disposeAll(): void {
    this.pendingSteerAck.clear();
    this.cancelledInboxIds.clear();
    for (const waiter of this.pendingSteerCancels.values()) {
      clearTimeout(waiter.timer);
      waiter.resolve('unknown');
    }
    this.pendingSteerCancels.clear();
  }

  private confirmSteer(inboxId: string): void {
    const messageId = this.pendingSteerAck.get(inboxId);
    if (!messageId) return;
    this.pendingSteerAck.delete(inboxId);
    this.host.emitSteerConfirmed(this.host.getTurnId(), messageId);
    log.info('engine.opencode', 'steer confirmed by engine', { messageId, inboxId });
  }

  private rememberCancelledInbox(inboxId: string): void {
    this.cancelledInboxIds.add(inboxId);
    while (this.cancelledInboxIds.size > MAX_CANCELLED_INBOX_IDS) {
      const oldest = this.cancelledInboxIds.values().next().value;
      if (oldest === undefined) break;
      this.cancelledInboxIds.delete(oldest);
    }
  }

  private waitSteerCancel(inboxId: string): Promise<SteerCancelResult> {
    const existing = this.pendingSteerCancels.get(inboxId);
    if (existing) return existing.promise;
    let resolveFn!: (r: SteerCancelResult) => void;
    const promise = new Promise<SteerCancelResult>((resolve) => {
      resolveFn = resolve;
    });
    const timer = setTimeout(() => {
      this.pendingSteerCancels.delete(inboxId);
      resolveFn('unknown');
    }, STEER_CANCEL_ACK_TIMEOUT_MS);
    this.pendingSteerCancels.set(inboxId, { resolve: resolveFn, timer, promise });
    return promise;
  }

  private settleSteerCancel(inboxId: string, result: SteerCancelResult): void {
    const waiter = this.pendingSteerCancels.get(inboxId);
    if (!waiter) return;
    this.pendingSteerCancels.delete(inboxId);
    clearTimeout(waiter.timer);
    waiter.resolve(result);
  }

  private trimSteerAcks(): void {
    while (this.pendingSteerAck.size > MAX_PENDING_STEER_ACKS) {
      const oldest = this.pendingSteerAck.keys().next().value;
      if (oldest === undefined) break;
      this.pendingSteerAck.delete(oldest);
    }
  }
}
