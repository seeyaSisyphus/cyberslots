/**
 * RemoteProjectionSubscriber — 主进程领域事件的移动端只读投影订阅器。
 *
 * 将原本散落在 `src/main/index.ts` 的全部远程队列投影、XAgent 可见性过滤、
 * warmup/race/notification 远端推送统一收口到订阅器：
 *  - `isRemoteEventVisible` 守卫保留 sidechat 实时消息，过滤 archived/race/xagent；
 *  - WebSocket 增量补丁清空字段一律写显式 `null`（防 BP-REMOTE-002 吞键）。
 */
import { projectQueuedAttachments } from '@shared/mobileAttachmentPolicy';
import { isRemoteEventVisible, type RemoteQueueConsumedItem, type RemoteQueuedItem, type RemoteRaceUpdatedEvent } from '@shared/remote';
import { toRemoteSelectionRefs } from '@shared/selectionChips';
import type { AppSettings, QueuedMessage, SessionMeta } from '@shared/types';
import type { DomainEventBus } from '../app/domainEventBus';
import type { SettingsStore } from '../config/settings';
import type { RemoteService } from './remoteService';
import {
  pickQueueSessionLinkFields,
  pickQueueWebDebugCardFields,
  pickQueueXAgentFields,
  toPublicSettings,
} from './settingsProjection';
import { stripXAgentTaskPayloadsForRemote } from './xagentRpc';
import { filterVisibleSessionLinkState } from './rpcSessionLinkRoutes';

export interface RemoteProjectionSessionsPort {
  metaOf(sessionId: string): SessionMeta | undefined;
  outboxSnapshot(): Record<string, QueuedMessage[]>;
}

/** 显式 null 清空字段哨兵（防 JSON.stringify 丢键，BP-REMOTE-002）。 */
export function wireClearField<T extends string>(key: T): Record<T, null> {
  return { [key]: null } as Record<T, null>;
}

function coerceUndefinedPatchFieldsToNull(obj: Record<string, unknown>): Record<string, unknown> {
  let mutated = false;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) {
      Object.assign(out, wireClearField(k));
      mutated = true;
    } else {
      out[k] = v;
    }
  }
  return mutated ? out : obj;
}

/**
 * 远端增量补丁序列化守卫（BP-REMOTE-002）：
 * 对 `session.runtime`（`partial: true`）与 `screencast.state` 等增量补丁对象中的
 * 显式 `undefined` 键统一转为 `wireClearField` (`null`)，防止 `JSON.stringify` 吞键。
 */
export function sanitizeIncrementalWirePatch(method: string, params: unknown): unknown {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return params;
  const p = params as Record<string, unknown>;
  if (method === 'session.runtime' && p.partial === true && p.runtime && typeof p.runtime === 'object' && !Array.isArray(p.runtime)) {
    const nextRuntime = coerceUndefinedPatchFieldsToNull(p.runtime as Record<string, unknown>);
    return nextRuntime === p.runtime ? params : { ...p, runtime: nextRuntime };
  }
  if (method === 'screencast.state' && p.state && typeof p.state === 'object' && !Array.isArray(p.state)) {
    const nextState = coerceUndefinedPatchFieldsToNull(p.state as Record<string, unknown>);
    return nextState === p.state ? params : { ...p, state: nextState };
  }
  return params;
}

export function toRemoteQueuedItem(q: QueuedMessage, lang: 'zh' | 'en'): RemoteQueuedItem {
  const selRefs = toRemoteSelectionRefs(q.selections, lang);
  return {
    id: q.id,
    text: q.text,
    ...projectQueuedAttachments(q.attachments),
    ...(selRefs ? { selections: selRefs } : {}),
    ...pickQueueWebDebugCardFields(q),
    ...(q.steering ? { steering: true } : {}),
    ...(q.steerAcked === false ? { steerAcked: false } : {}),
    ...(q.goal ? { goal: true } : {}),
    ...pickQueueXAgentFields(q),
    ...pickQueueSessionLinkFields(q),
  };
}

export function toRemoteQueueConsumedItem(item: QueuedMessage, lang: 'zh' | 'en'): RemoteQueueConsumedItem {
  const selRefs = toRemoteSelectionRefs(item.selections, lang);
  return {
    id: item.id,
    text: item.text,
    ...projectQueuedAttachments(item.attachments),
    ...(selRefs ? { selections: selRefs } : {}),
    ...pickQueueWebDebugCardFields(item),
    ...(item.goal ? { goal: true } : {}),
    ...pickQueueXAgentFields(item),
    ...pickQueueSessionLinkFields(item),
  };
}

/** 设置变更的远端白名单差集投影：先触发隐藏模型派生副作用，再以 `toPublicSettings` 差集决定是否广播。 */
export function applySettingsChangedProjection(
  remote: RemoteService | undefined,
  before: AppSettings | undefined,
  next: AppSettings,
): void {
  if (!remote) return;
  if (!before) {
    remote.onSettingsApplied(undefined, next);
    remote.push('settings.updated', toPublicSettings(next));
    return;
  }
  remote.onSettingsApplied(before, next);
  const beforePublic = toPublicSettings(before);
  const nextPublic = toPublicSettings(next);
  if (JSON.stringify(beforePublic) !== JSON.stringify(nextPublic)) {
    remote.push('settings.updated', nextPublic);
  }
}

/** 将主进程领域事件同步投影到 RemoteService；remote 未启用时安全退化为 no-op。 */
export function attachRemoteProjectionSubscriber(
  bus: DomainEventBus,
  deps: {
    getRemote: () => RemoteService | undefined;
    settings: SettingsStore;
    sessions: RemoteProjectionSessionsPort;
  },
): () => void {
  const lang = (): 'zh' | 'en' => (deps.settings.get().language === 'en' ? 'en' : 'zh');
  const unsubs = [
    bus.on('session.eventsBatch', ({ batch }) => {
      deps.getRemote()?.ingestEngineEvents([...batch]);
    }),
    bus.on('session.metasChanged', () => {
      deps.getRemote()?.scheduleListChanged();
    }),
    bus.on('session.closed', ({ sessionId }) => {
      deps.getRemote()?.dropSession(sessionId);
    }),
    bus.on('session.archived', ({ sessionId }) => {
      deps.getRemote()?.dropSession(sessionId);
    }),
    bus.on('session.deleted', ({ sessionId }) => {
      deps.getRemote()?.dropSession(sessionId, { deleted: true });
    }),
    bus.on('session.subagentApplied', ({ status }) => {
      deps.getRemote()?.ingestSubagentApplyStatus(status);
    }),
    bus.on('session.planImplemented', ({ sessionId }) => {
      const remote = deps.getRemote();
      if (!remote) return;
      const meta = deps.sessions.metaOf(sessionId);
      if (meta && isRemoteEventVisible(meta)) {
        remote.push('session.invalidate', { sessionId, reason: 'plan-implemented' });
      }
    }),
    bus.on('outbox.snapshot', ({ sessionId, items }) => {
      const remote = deps.getRemote();
      if (!remote) return;
      const curLang = lang();
      remote.handleQueuesSync([{ sessionId, items: items.map((q) => toRemoteQueuedItem(q, curLang)) }]);
    }),
    bus.on('outbox.consumed', ({ sessionId, item }) => {
      const remote = deps.getRemote();
      if (!remote) return;
      remote.handleQueueConsumed({
        sessionId,
        item: toRemoteQueueConsumedItem(item, lang()),
      });
    }),
    bus.on('cron.changed', () => {
      deps.getRemote()?.rpc.pushCronUpdated();
    }),
    bus.on('cron.runsChanged', () => {
      deps.getRemote()?.rpc.pushCronRunsUpdated();
    }),
    bus.on('race.updated', ({ raceId, event, wirePayload }) => {
      const remote = deps.getRemote();
      if (!remote) return;
      const payload = wirePayload
        ? { ...(wirePayload as Partial<RemoteRaceUpdatedEvent>), raceId }
        : { raceId, event };
      remote.push('race.updated', payload);
    }),
    bus.on('xagent.changed', ({ parentSessionId, tasks }) => {
      const remote = deps.getRemote();
      if (!remote) return;
      const meta = deps.sessions.metaOf(parentSessionId);
      if (meta && isRemoteEventVisible(meta)) {
        remote.push('xagent.tasksChanged', { parentSessionId, tasks: stripXAgentTaskPayloadsForRemote(tasks) });
        remote.markSessionUpdated(parentSessionId);
      }
    }),
    bus.on('xagent.askReady', ({ parentSessionId, tasks }) => {
      const remote = deps.getRemote();
      if (!remote) return;
      const meta = deps.sessions.metaOf(parentSessionId);
      if (meta && isRemoteEventVisible(meta)) {
        remote.push('xagent.askReturnReady', { parentSessionId, tasks: stripXAgentTaskPayloadsForRemote(tasks) });
        remote.pushRuntimeFor?.(parentSessionId);
      }
    }),
    bus.on('sessionLink.changed', ({ snapshot }) => {
      const remote = deps.getRemote();
      if (!remote) return;
      const filtered = filterVisibleSessionLinkState(deps.sessions, snapshot.records, snapshot.alerts);
      remote.push('sessionLink.changed', {
        records: filtered.records,
        alerts: filtered.alerts,
      });
    }),
    bus.on('notification.updated', ({ items }) => {
      deps.getRemote()?.handleNotificationsChanged(items);
    }),
    bus.on('antigravity.warmupUpdated', ({ status }) => {
      const remote = deps.getRemote();
      if (!remote) return;
      remote.push('antigravity.warmup', status);
    }),
    bus.on('settings.changed', ({ next, before }) => {
      applySettingsChangedProjection(deps.getRemote(), before, next);
    }),
  ];
  return () => {
    for (const off of unsubs) off();
  };
}

/** 启动期一次性将主进程持久化的排队快照同步进远程镜像。 */
export function seedRemoteInitialQueues(
  remote: RemoteService | undefined,
  settings: SettingsStore,
  outboxSnapshot: Record<string, QueuedMessage[]>,
): void {
  if (!remote) return;
  const lang: 'zh' | 'en' = settings.get().language === 'en' ? 'en' : 'zh';
  const entries = Object.entries(outboxSnapshot).map(([sessionId, items]) => ({
    sessionId,
    items: items.map((q) => toRemoteQueuedItem(q, lang)),
  }));
  if (entries.length > 0) remote.handleQueuesSync(entries);
}
