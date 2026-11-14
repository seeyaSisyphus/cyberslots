import { randomUUID } from 'node:crypto';

import type { EngineEvent, EngineEventEnvelope } from '@shared/types';

/** 远程队列操作事件（enqueue/steer/remove/move）—— 唯一需要渲染层回执的四种指令。 */
export type RemoteQueueEvent = Extract<
  EngineEvent,
  { type: 'remote.enqueue' | 'remote.steer' | 'remote.remove' | 'remote.move' }
>;

export interface RemoteQueueAckHost {
  /** 渲染帧当前是否可用。必须晚绑定（每次调用现查）：attach() 在构造之后才设置 target。 */
  isTargetUsable(): boolean;
  /** 把事件交给 SessionManager 的转发通道。必须晚绑定，禁止构造期 bind/cache。 */
  send(sessionId: string, event: EngineEvent): void;
  /** opId 生成器，默认 randomUUID（测试可注入确定性 id）。 */
  newId?(): string;
  /** 回执超时，默认 REMOTE_QUEUE_ACK_TIMEOUT_MS。 */
  ackTimeoutMs?: number;
}

/** 渲染层回执超时：普通队列操作按未应用失败；remote.steer 由 RPC 分流为未决。 */
export const REMOTE_QUEUE_ACK_TIMEOUT_MS = 5_000;

export class RemoteQueueAckTimeoutError extends Error {
  constructor() {
    super('renderer ack timeout');
    this.name = 'RemoteQueueAckTimeoutError';
  }
}

export class RemoteQueueAckTracker {
  /** 远程队列操作（enqueue/remove/move/steer）的渲染层回执台账：opId → 待命
   *  Promise。ack 语义红线：session.enqueue 等 RPC 的 ok 必须代表「渲染层已实际
   *  应用」（桌面队列是唯一权威：可见/outbox 落盘/回合结束派发），而非「事件已
   *  转发」——16ms 合批窗口内渲染帧销毁会让 fire-and-forget 静默丢单，手机端
   *  乐观 synced 镜像永远得不到纠正（用户消息无声丢失，与 undo 假成功同构）。 */
  private readonly ops = new Map<string, { settle: (ok: boolean) => void; timer: NodeJS.Timeout }>();
  private readonly newId: () => string;
  private readonly ackTimeoutMs: number;

  constructor(private readonly host: RemoteQueueAckHost) {
    this.newId = host.newId ?? (() => randomUUID());
    this.ackTimeoutMs = host.ackTimeoutMs ?? REMOTE_QUEUE_ACK_TIMEOUT_MS;
  }

  /** 渲染层回执入口（remote:queue-op-ack IPC）：应用结果落定 RPC 应答。 */
  ack(opId: string, ok: boolean): void {
    const pending = this.ops.get(opId);
    if (!pending) return;
    this.ops.delete(opId);
    clearTimeout(pending.timer);
    pending.settle(ok);
  }

  /** 转发远程队列指令并等待渲染层应用回执；渲染帧不可用/应用失败均 reject。
   *  超时用具名错误：普通操作由 RPC 转错误，remote.steer 分流为 pending 并对账。 */
  forward(sessionId: string, event: RemoteQueueEvent): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
      if (!this.host.isTargetUsable()) {
        reject(new Error('renderer unavailable'));
        return;
      }
      const opId = this.newId();
      const timer = setTimeout(() => {
        this.ops.delete(opId);
        reject(new RemoteQueueAckTimeoutError());
      }, this.ackTimeoutMs);
      this.ops.set(opId, {
        timer,
        settle: (ok) => (ok ? resolve(true) : reject(new Error('renderer rejected'))),
      });
      this.host.send(sessionId, { ...event, opId });
    });
  }

  /** 合批被丢弃（渲染帧销毁/发送抛错）时立即失败其中的远程队列操作，
   *  让 RPC 快速返回错误走手机端兜底，而不是干等 5s 超时。 */
  failDropped(batch: readonly EngineEventEnvelope[]): void {
    for (const env of batch) {
      const ev = env.event;
      if ((ev.type === 'remote.enqueue' || ev.type === 'remote.steer' || ev.type === 'remote.remove' || ev.type === 'remote.move') && ev.opId) {
        const pending = this.ops.get(ev.opId);
        if (pending) {
          this.ops.delete(ev.opId);
          clearTimeout(pending.timer);
          pending.settle(false);
        }
      }
    }
  }

  /** 应用退出（disposeAll）：撤销所有在途远程队列等待并清理定时器，防止退出挂起。 */
  clearAll(): void {
    for (const pending of this.ops.values()) {
      clearTimeout(pending.timer);
      pending.settle(false);
    }
    this.ops.clear();
  }
}
