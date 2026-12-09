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
import type { EngineEventEnvelope, QueuedMessage, SubagentApplyStatus } from '@shared/types';

import { log } from '../../log/logger';

export type DomainEnvelopeBatchSubscriber = (batch: readonly EngineEventEnvelope[]) => void;
export type SessionClosedSubscriber = (sessionId: string) => void;
export type SessionArchivedSubscriber = (sessionId: string) => void;
export type SessionDeletedSubscriber = (sessionId: string) => void;
export type UserTurnDispatchedSubscriber = (sessionId: string) => void;
export type OutboxSnapshotSubscriber = (sessionId: string, items: QueuedMessage[]) => void;
export type OutboxConsumedSubscriber = (sessionId: string, item: QueuedMessage) => void;
export type SubagentAppliedSubscriber = (status: SubagentApplyStatus) => void;
export type PlanImplementedSubscriber = (sessionId: string, messageId: string) => void;

export interface SessionDomainEventPort {
  onEnvelopeBatch(listener: DomainEnvelopeBatchSubscriber): () => void;
  onSessionClosed(listener: SessionClosedSubscriber): () => void;
  onSessionArchived(listener: SessionArchivedSubscriber): () => void;
  onSessionDeleted(listener: SessionDeletedSubscriber): () => void;
  onUserTurnDispatched(listener: UserTurnDispatchedSubscriber): () => void;
  onMetasChanged(listener: () => void): () => void;
  onOutboxSnapshot(listener: OutboxSnapshotSubscriber): () => void;
  onOutboxConsumed(listener: OutboxConsumedSubscriber): () => void;
  onSubagentApplied(listener: SubagentAppliedSubscriber): () => void;
  onPlanImplemented(listener: PlanImplementedSubscriber): () => void;
  emitEnvelopeBatch(batch: readonly EngineEventEnvelope[]): void;
  emitSessionClosed(sessionId: string): void;
  emitSessionArchived(sessionId: string): void;
  emitSessionDeleted(sessionId: string): void;
  emitUserTurnDispatched(sessionId: string): void;
  emitMetasChanged(): void;
  emitOutboxSnapshot(sessionId: string, items: QueuedMessage[]): void;
  emitOutboxConsumed(sessionId: string, item: QueuedMessage): void;
  emitSubagentApplied(status: SubagentApplyStatus): void;
  emitPlanImplemented(sessionId: string, messageId: string): void;
  clear(): void;
}

/** 创建隔离异常的窄领域事件港，供主进程各跨模块订阅者统一消费。 */
export function createDomainEventPort(): SessionDomainEventPort {
  const batchListeners = new Set<DomainEnvelopeBatchSubscriber>();
  const closedListeners = new Set<SessionClosedSubscriber>();
  const archivedListeners = new Set<SessionArchivedSubscriber>();
  const deletedListeners = new Set<SessionDeletedSubscriber>();
  const userTurnListeners = new Set<UserTurnDispatchedSubscriber>();
  const metaListeners = new Set<() => void>();
  const outboxSnapListeners = new Set<OutboxSnapshotSubscriber>();
  const outboxConsumedListeners = new Set<OutboxConsumedSubscriber>();
  const subagentAppliedListeners = new Set<SubagentAppliedSubscriber>();
  const planImplementedListeners = new Set<PlanImplementedSubscriber>();

  return {
    onEnvelopeBatch(listener) {
      batchListeners.add(listener);
      return () => batchListeners.delete(listener);
    },
    onSessionClosed(listener) {
      closedListeners.add(listener);
      return () => closedListeners.delete(listener);
    },
    onSessionArchived(listener) {
      archivedListeners.add(listener);
      return () => archivedListeners.delete(listener);
    },
    onSessionDeleted(listener) {
      deletedListeners.add(listener);
      return () => deletedListeners.delete(listener);
    },
    onUserTurnDispatched(listener) {
      userTurnListeners.add(listener);
      return () => userTurnListeners.delete(listener);
    },
    onMetasChanged(listener) {
      metaListeners.add(listener);
      return () => metaListeners.delete(listener);
    },
    onOutboxSnapshot(listener) {
      outboxSnapListeners.add(listener);
      return () => outboxSnapListeners.delete(listener);
    },
    onOutboxConsumed(listener) {
      outboxConsumedListeners.add(listener);
      return () => outboxConsumedListeners.delete(listener);
    },
    onSubagentApplied(listener) {
      subagentAppliedListeners.add(listener);
      return () => subagentAppliedListeners.delete(listener);
    },
    onPlanImplemented(listener) {
      planImplementedListeners.add(listener);
      return () => planImplementedListeners.delete(listener);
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
    emitSessionArchived(sessionId) {
      for (const listener of [...archivedListeners]) {
        try {
          listener(sessionId);
        } catch (err) {
          log.error('session', 'domain event sessionArchived listener failed', { sessionId }, err);
        }
      }
    },
    emitSessionDeleted(sessionId) {
      for (const listener of [...deletedListeners]) {
        try {
          listener(sessionId);
        } catch (err) {
          log.error('session', 'domain event sessionDeleted listener failed', { sessionId }, err);
        }
      }
    },
    emitUserTurnDispatched(sessionId) {
      for (const listener of [...userTurnListeners]) {
        try {
          listener(sessionId);
        } catch (err) {
          log.error('session', 'domain event userTurnDispatched listener failed', { sessionId }, err);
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
    emitOutboxSnapshot(sessionId, items) {
      for (const listener of [...outboxSnapListeners]) {
        try {
          listener(sessionId, items);
        } catch (err) {
          log.error('session', 'domain event outboxSnapshot listener failed', { sessionId }, err);
        }
      }
    },
    emitOutboxConsumed(sessionId, item) {
      for (const listener of [...outboxConsumedListeners]) {
        try {
          listener(sessionId, item);
        } catch (err) {
          log.error('session', 'domain event outboxConsumed listener failed', { sessionId }, err);
        }
      }
    },
    emitSubagentApplied(status) {
      for (const listener of [...subagentAppliedListeners]) {
        try {
          listener(status);
        } catch (err) {
          log.error('session', 'domain event subagentApplied listener failed', { engine: status.engine }, err);
        }
      }
    },
    emitPlanImplemented(sessionId, messageId) {
      for (const listener of [...planImplementedListeners]) {
        try {
          listener(sessionId, messageId);
        } catch (err) {
          log.error('session', 'domain event planImplemented listener failed', { sessionId, messageId }, err);
        }
      }
    },
    clear() {
      batchListeners.clear();
      closedListeners.clear();
      archivedListeners.clear();
      deletedListeners.clear();
      userTurnListeners.clear();
      metaListeners.clear();
      outboxSnapListeners.clear();
      outboxConsumedListeners.clear();
      subagentAppliedListeners.clear();
      planImplementedListeners.clear();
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
