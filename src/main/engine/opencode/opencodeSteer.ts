/**
 * opencodeSteer — opencode v2 运行期实时引导（steer）、inbox 对账与撤回结算。
 *
 * 协议细节（`delivery:"steer"`、inbox id 预登记、409 甄别、降级判定）保留在
 * 本文件；**在途台账、确认幂等与撤回竞态全部交给 K8**（`SteerKernelController`），
 * 本类不再维护第二份 pending map。
 */

import type { SteerCancelResult } from '@shared/types';
import { L } from '../../i18n';
import type { CanonicalFrameSink } from '../ir';
import { SteerKernelController, type SteerCancelTicket, type SteerKernelProfile } from '../ir';
import { compatAudit } from '../compatAudit';
import { DEFAULT_OPENCODE_FALLBACK_PROFILE } from '../plugins/opencode.plugin';
import { log } from '../../log/logger';
import { ocV2SessionRoute } from './opencodeProtocol';
import { errMsg, firstString } from './opencodeFrames';

type Json = Record<string, unknown>;

export const STEER_POST_TIMEOUT_MS = 60_000;
export const STEER_CANCEL_ACK_TIMEOUT_MS = 3_000;

/** 独立构造（单测直跑）时直接复用插件画像，避免第二份声明。 */
const OPENCODE_STEER_PROFILE: SteerKernelProfile = DEFAULT_OPENCODE_FALLBACK_PROFILE.steer;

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
  /** 生产路径注入 `pipeline.steer`；单测直跑时缺省自建一份同画像内核。 */
  readonly steerKernel?: SteerKernelController;
  api: (
    path: string,
    init?: { method?: string; body?: string },
    timeoutMs?: number,
  ) => Promise<{ ok: boolean; status: number; json: unknown }>;
}

export class OpencodeSteerController {
  private readonly kernel: SteerKernelController;
  private abortSeq = 0;

  constructor(private readonly host: OpencodeSteerHost) {
    this.kernel =
      host.steerKernel ??
      new SteerKernelController(OPENCODE_STEER_PROFILE, (frame) => host.emitFrame(frame));
  }

  /** 单测私有桥接：inboxID → messageId 的在途映射快照。 */
  get pendingSteerAck(): Map<string, string> {
    return new Map(this.kernel.pendingExternalKeys());
  }

  /** 运行中引导：`POST /api/session/{id}/prompt` with `{delivery:'steer'}`。 */
  async steer(text: string, attachments?: string[], messageId?: string): Promise<boolean> {
    if (!this.host.hasActiveTurn()) return false;
    const abortSeqBefore = this.abortSeq;
    const engineId = messageId ? `msg_${stripMsgPrefix(messageId)}` : undefined;
    if (messageId) {
      this.kernel.registerPending({
        messageId,
        turnId: this.host.getTurnId(),
        ...(engineId ? { externalKey: engineId } : {}),
      });
    }
    try {
      await this.host.ensureLive();
    } catch (err) {
      if (messageId) this.kernel.forget(messageId);
      log.warn('engine.opencode', 'steer aborted: runtime not live', {
        sessionId: this.host.getSessionId(),
        message: errMsg(err),
      });
      compatAudit.record('opencode', 'rejected-method', 'session/prompt(delivery=steer)', `运行时就绪失败：${errMsg(err)}`);
      return false;
    }
    const { files, pathNotes } = this.host.buildAttachments(attachments);
    let full = text;
    if (pathNotes.length) {
      const tag = L('[附件]', '[Attachment]');
      full += (full ? '\n' : '') + pathNotes.map((p) => `${tag} ${p}`).join('\n');
    }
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
      if (messageId) this.kernel.forget(messageId);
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
        if (this.kernel.consumeExternalRetired(engineId)) {
          if (messageId) this.kernel.forget(messageId);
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
      if (messageId) this.kernel.forget(messageId);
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
      if (messageId) this.kernel.forget(messageId);
      return false;
    }
    if (inboxId) {
      if (inboxId !== engineId && messageId) {
        this.kernel.bindExternalKey(messageId, inboxId);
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
    if (this.abortSeq !== abortSeqBefore) {
      const targetInboxId = inboxId ?? engineId;
      if (targetInboxId) void this.withdrawSingleOnAbort(targetInboxId, 1_500);
    }
    return true;
  }

  /** 回合中止前并行 best-effort 撤回服务端 inbox 中未消费 steer（有界短超时、不等 SSE、不阻塞停止）。 */
  async withdrawPendingOnAbort(timeoutMs = 1_500): Promise<void> {
    this.abortSeq += 1;
    const entries = this.kernel.pendingViews();
    if (entries.length === 0) return;
    const sessionId = this.host.getSessionId();
    if (!sessionId) return;
    const inboxIds = [...new Set(entries.map((e) => e.externalKey ?? e.messageId).filter(Boolean))];
    if (inboxIds.length === 0) return;
    await Promise.all(inboxIds.map((inboxId) => this.withdrawSingleOnAbort(inboxId, timeoutMs)));
  }

  private async withdrawSingleOnAbort(inboxId: string, timeoutMs: number): Promise<void> {
    const sessionId = this.host.getSessionId();
    if (!sessionId || !inboxId) return;
    try {
      const res = await this.host.api(
        ocV2SessionRoute(sessionId, `inbox/${encodeURIComponent(inboxId)}`),
        { method: 'DELETE' },
        timeoutMs,
      );
      if (!res.ok && res.status !== 404 && res.status !== 409) {
        log.warn('engine.opencode', 'steer withdraw on abort rejected', { sessionId, inboxId, status: res.status });
        compatAudit.record('opencode', 'rejected-method', 'session/inbox(DELETE on abort)', `HTTP ${res.status}`);
      }
    } catch (err) {
      log.warn('engine.opencode', 'steer withdraw on abort failed', {
        sessionId,
        inboxId,
        message: errMsg(err),
      });
      compatAudit.record('opencode', 'rejected-method', 'session/inbox(DELETE on abort)', errMsg(err));
    }
  }

  /** 撤回一条已被引擎受理、尚未消费的 steer。 */
  async cancelSteer(messageId: string): Promise<SteerCancelResult> {
    const begun = this.kernel.beginCancel(messageId, { timeoutMs: STEER_CANCEL_ACK_TIMEOUT_MS });
    if (begun.status !== 'pending') {
      if (begun.status === 'unsupported') return 'unsupported';
      if (begun.status === 'unknown') return 'unknown';
      return 'consumed';
    }
    const ticket: SteerCancelTicket = begun.ticket;
    // 并发撤回共享同一裁决：只有首个调用方下发 DELETE。
    if (ticket.joined) return ticket.promise;

    const sessionId = this.host.getSessionId();
    if (!sessionId) {
      this.kernel.settleCancel(messageId, 'unknown');
      return 'unknown';
    }
    const inboxId = ticket.externalKey ?? messageId;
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
      this.kernel.settleCancel(messageId, 'unknown');
      return ticket.promise;
    }
    if (!res.ok) {
      if (res.status === 404 || res.status === 409) {
        this.kernel.settleCancel(messageId, 'consumed');
      } else {
        compatAudit.record('opencode', 'rejected-method', 'session/inbox(DELETE)', `HTTP ${res.status}`);
        this.kernel.settleCancel(messageId, 'unknown');
      }
    }
    // 2xx 只代表 DELETE 被接受；真正裁决来自 `session.inbox.cancelled`（SSE）或超时。
    return ticket.promise;
  }

  /** `session.inbox.delivered` → `steer.confirmed`。 */
  ackSteer(inboxId: string): void {
    const outcome = this.kernel.confirm(
      inboxId,
      this.host.hasActiveTurn() ? this.host.getTurnId() : undefined,
    );
    if (outcome.status === 'confirmed' || outcome.status === 'late-confirmed') {
      log.info('engine.opencode', 'steer confirmed by engine', {
        messageId: outcome.messageId,
        inboxId,
      });
    }
  }

  /** `session.inbox.cancelled` → `steer.cancelled` + 记住作废 id 防后续 409 误判。 */
  handleInboxCancelled(inboxId: string): void {
    const messageId = this.kernel.pendingExternalKeys().get(inboxId);
    const known = this.kernel.cancelByEngine(inboxId);
    if (!known) return;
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
    // 回合中止竞态：引擎可能刚消费、确认帧还在路上 → 允许同代迟到确认透传一次。
    for (const messageId of this.kernel.cancelAllByEngine({ allowLateConfirm: true })) {
      compatAudit.record(
        'opencode',
        'rejected-method',
        'session/prompt(delivery=steer)',
        `回合被用户中止，该输入未进入模型（messageId=${messageId}）`,
      );
      log.info('engine.opencode', 'steer settled by aborted turn', { messageId });
    }
  }

  /** dispose 清账：所有在途撤回以 `'unknown'` 收口，清空全部映射与定时器。 */
  disposeAll(): void {
    this.kernel.reset('dispose');
  }
}
