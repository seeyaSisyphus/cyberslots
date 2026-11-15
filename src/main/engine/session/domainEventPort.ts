/**
 * domainEventPort — 主进程内的会话领域事件窄端口与幂等消费适配器。
 *
 * 将会话/工具批准的有序信封流（含 `(sessionId, lane, producerEpoch, seq)` 游标）
 * 解耦为窄订阅港，供 RemoteService / NotificationCenter / XAgent 等旁路订阅使用，
 * 避免直接依赖 SessionEventRouter 内部或重放时重复投影。
 */

import {
  advanceEnvelopeCursor,
  envelopeCursorKey,
  type EnvelopeCursor,
} from '@shared/envelopeSequence';
import type { EngineEventEnvelope } from '@shared/types';

import { log } from '../../log/logger';

export type DomainEnvelopeBatchSubscriber = (batch: readonly EngineEventEnvelope[]) => void;
export type SessionClosedSubscriber = (sessionId: string) => void;

export interface SessionDomainEventPort {
  onEnvelopeBatch(listener: DomainEnvelopeBatchSubscriber): () => void;
  onSessionClosed(listener: SessionClosedSubscriber): () => void;
  onMetasChanged(listener: () => void): () => void;
  emitEnvelopeBatch(batch: readonly EngineEventEnvelope[]): void;
  emitSessionClosed(sessionId: string): void;
  emitMetasChanged(): void;
  clear(): void;
}

/** 创建隔离异常的窄领域事件港，供主进程各跨模块订阅者统一消费。 */
export function createDomainEventPort(): SessionDomainEventPort {
  const batchListeners = new Set<DomainEnvelopeBatchSubscriber>();
  const closedListeners = new Set<SessionClosedSubscriber>();
  const metaListeners = new Set<() => void>();

  return {
    onEnvelopeBatch(listener) {
      batchListeners.add(listener);
      return () => batchListeners.delete(listener);
    },
    onSessionClosed(listener) {
      closedListeners.add(listener);
      return () => closedListeners.delete(listener);
    },
    onMetasChanged(listener) {
      metaListeners.add(listener);
      return () => metaListeners.delete(listener);
    },
    emitEnvelopeBatch(batch) {
      if (batch.length === 0) return;
      for (const listener of [...batchListeners]) {
        try {
          listener(batch);
        } catch (err) {
          log.error('session', 'domain event batch listener failed', { count: batch.length }, err);
        }
      }
    },
    emitSessionClosed(sessionId) {
      for (const listener of [...closedListeners]) {
        try {
          listener(sessionId);
        } catch (err) {
          log.error('session', 'domain event sessionClosed listener failed', { sessionId }, err);
        }
      }
    },
    emitMetasChanged() {
      for (const listener of [...metaListeners]) {
        try {
          listener();
        } catch {
          /* 单个监听器异常隔离 */
        }
      }
    },
    clear() {
      batchListeners.clear();
      closedListeners.clear();
      metaListeners.clear();
    },
  };
}

export interface IdempotentEnvelopeConsumer {
  consume(envelope: EngineEventEnvelope): boolean;
  consumeBatch(batch: readonly EngineEventEnvelope[]): void;
  forgetSession(sessionId: string): void;
  reset(): void;
}

/** 按 `(sessionId, lane, producerEpoch, seq)` 过滤迟到/重复信封后再交给下游处理器。 */
export function createIdempotentEnvelopeConsumer(
  handler: (envelope: EngineEventEnvelope) => void,
): IdempotentEnvelopeConsumer {
  const cursors = new Map<string, EnvelopeCursor>();

  const consume = (envelope: EngineEventEnvelope): boolean => {
    const key = envelopeCursorKey(envelope.sessionId, envelope.lane ?? 'session');
    if (!advanceEnvelopeCursor(cursors, key, envelope.producerEpoch, envelope.seq)) {
      return false;
    }
    handler(envelope);
    return true;
  };

  return {
    consume,
    consumeBatch(batch) {
      for (const envelope of batch) {
        try {
          consume(envelope);
        } catch (err) {
          log.error('session', 'idempotent envelope consumer failed', {
            sessionId: envelope.sessionId,
            type: envelope.event.type,
          }, err);
        }
      }
    },
    forgetSession(sessionId) {
      const prefix = `${sessionId}\0`;
      for (const key of [...cursors.keys()]) {
        if (key.startsWith(prefix)) cursors.delete(key);
      }
    },
    reset() {
      cursors.clear();
    },
  };
}
