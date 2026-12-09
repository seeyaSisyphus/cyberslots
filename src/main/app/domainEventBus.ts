/**
 * domainEventBus — 主进程统一领域事件单向投影总线。
 *
 * 硬约束（契约 246 & 单向正交架构）：
 *  - `emit()` 必须同步同帧遍历所有已注册订阅器（禁止微任务/setTimeout 延后，
 *    保持与 SessionEventRouter 16ms `flushBatchNow()` 的严格因果时序）；
 *  - 逐订阅器 `try/catch` 隔离异常并经 `log.error` 留痕，单个订阅器报错绝不
 *    阻断后续平行订阅器（DesktopShellSubscriber 与 RemoteProjectionSubscriber
 *    互不干扰）；
 *  - 位于 `src/main/app/`，严守 D9/D11：不引用传输层、electron、cron/race 实值。
 */
import type { AntigravityWarmupStatus } from '@shared/antigravityWarmup';
import type { RaceEvent } from '@shared/race';
import type {
  AppSettings,
  EngineEventEnvelope,
  NotificationCenterItem,
  QueuedMessage,
  SubagentApplyStatus,
} from '@shared/types';
import type { XAgentTaskPublicView } from '@shared/xagent';
import type { SessionLinkUiStateSnapshot } from '@shared/sessionLink';
import type { SessionDomainEventPort } from '../engine/session/domainEventPort';
import { log } from '../log/logger';

export type MainDomainEvent =
  | { type: 'session.eventsBatch'; batch: readonly EngineEventEnvelope[] }
  | { type: 'session.metasChanged' }
  | { type: 'session.closed'; sessionId: string }
  | { type: 'session.archived'; sessionId: string }
  | { type: 'session.deleted'; sessionId: string }
  | { type: 'session.userTurnDispatched'; sessionId: string }
  | { type: 'session.subagentApplied'; status: SubagentApplyStatus }
  | { type: 'session.planImplemented'; sessionId: string; messageId: string }
  | { type: 'outbox.snapshot'; sessionId: string; items: QueuedMessage[] }
  | { type: 'outbox.consumed'; sessionId: string; item: QueuedMessage }
  | { type: 'settings.changed'; next: AppSettings; before?: AppSettings }
  | { type: 'cron.changed' }
  | { type: 'cron.runsChanged' }
  | { type: 'race.updated'; raceId: string; event: RaceEvent; wirePayload?: Record<string, unknown> }
  | { type: 'xagent.changed'; parentSessionId: string; tasks: XAgentTaskPublicView[] }
  | { type: 'xagent.askReady'; parentSessionId: string; tasks: XAgentTaskPublicView[] }
  | { type: 'sessionLink.changed'; snapshot: SessionLinkUiStateSnapshot }
  | { type: 'notification.updated'; items: NotificationCenterItem[] }
  | { type: 'antigravity.warmupUpdated'; status: AntigravityWarmupStatus };

export type DomainEventType = MainDomainEvent['type'];
export type DomainEventByType<T extends DomainEventType> = Extract<MainDomainEvent, { type: T }>;
export type AnyDomainEventListener = (event: MainDomainEvent) => void;

export interface DomainEventBus {
  emit(event: MainDomainEvent): void;
  on<T extends DomainEventType>(type: T, listener: (event: DomainEventByType<T>) => void): () => void;
  subscribe(listener: AnyDomainEventListener): () => void;
  clear(): void;
}

/** 创建同步派发、单订阅器异常隔离的主进程领域事件总线。 */
export function createDomainEventBus(): DomainEventBus {
  const byType = new Map<DomainEventType, Set<(event: MainDomainEvent) => void>>();
  const globalListeners = new Set<AnyDomainEventListener>();
  // 同一 settings.set 事务可能先后经过 SettingsStore.onChanged 与 UpdateSettingsService.emit：
  // 按 (next, before) 同引用去重，避免平行订阅器同帧收到两次重复设置事件。
  let lastSettingsPair: { next: AppSettings; before?: AppSettings } | undefined;

  return {
    emit(event) {
      if (event.type === 'settings.changed') {
        // 无 before（如技能落盘无法快照前值的幂等重推）不得按 next 同引用误吞；
        // 仅在带 before 的同一次 settings.set 事务穿过 SettingsStore 与 UpdateSettingsService 时去重。
        if (event.before !== undefined) {
          if (lastSettingsPair && lastSettingsPair.next === event.next && lastSettingsPair.before === event.before) {
            return;
          }
          lastSettingsPair = { next: event.next, before: event.before };
        } else {
          lastSettingsPair = undefined;
        }
      }
      const typed = byType.get(event.type);
      if (typed && typed.size > 0) {
        for (const listener of [...typed]) {
          try {
            listener(event);
          } catch (err) {
            log.error('app.bus', 'domain event typed listener failed', { type: event.type }, err);
          }
        }
      }
      if (globalListeners.size > 0) {
        for (const listener of [...globalListeners]) {
          try {
            listener(event);
          } catch (err) {
            log.error('app.bus', 'domain event subscriber failed', { type: event.type }, err);
          }
        }
      }
    },
    on(type, listener) {
      let set = byType.get(type);
      if (!set) {
        set = new Set();
        byType.set(type, set);
      }
      const wrapped = listener as (event: MainDomainEvent) => void;
      set.add(wrapped);
      return () => {
        set.delete(wrapped);
      };
    },
    subscribe(listener) {
      globalListeners.add(listener);
      return () => {
        globalListeners.delete(listener);
      };
    },
    clear() {
      byType.clear();
      globalListeners.clear();
    },
  };
}

/** 将 SessionManager.domainEvents 同步桥接到主进程 DomainEventBus。 */
export function bridgeSessionDomainPort(bus: DomainEventBus, port: SessionDomainEventPort): () => void {
  const unsubs = [
    port.onEnvelopeBatch((batch) => bus.emit({ type: 'session.eventsBatch', batch })),
    port.onMetasChanged(() => bus.emit({ type: 'session.metasChanged' })),
    port.onSessionClosed((sessionId) => bus.emit({ type: 'session.closed', sessionId })),
    port.onSessionArchived((sessionId) => bus.emit({ type: 'session.archived', sessionId })),
    port.onSessionDeleted((sessionId) => bus.emit({ type: 'session.deleted', sessionId })),
    port.onUserTurnDispatched((sessionId) => bus.emit({ type: 'session.userTurnDispatched', sessionId })),
    port.onOutboxSnapshot((sessionId, items) => bus.emit({ type: 'outbox.snapshot', sessionId, items })),
    port.onOutboxConsumed((sessionId, item) => bus.emit({ type: 'outbox.consumed', sessionId, item })),
    port.onSubagentApplied((status) => bus.emit({ type: 'session.subagentApplied', status })),
    port.onPlanImplemented((sessionId, messageId) => bus.emit({ type: 'session.planImplemented', sessionId, messageId })),
  ];
  return () => {
    for (const off of unsubs) off();
  };
}
