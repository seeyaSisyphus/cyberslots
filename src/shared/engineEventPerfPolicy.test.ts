import { describe, expect, it } from 'vitest';

import { ENGINE_EVENT_OWNERSHIP, type AnyOwnedEngineEvent } from './engineEventOwnership';
import {
  ENGINE_EVENT_PERF_POLICY,
  hasRuntimePatchEventType,
  isBatchableUiEventType,
  isMainOwnedQueueEventType,
  type EngineEventType,
} from './engineEventPerfPolicy';

const LEGACY_BATCHABLE_UI_EVENTS: ReadonlySet<EngineEventType> = new Set([
  'text.delta',
  'thinking.delta',
  'tool.upsert',
  'plan.update',
  'usage.update',
  'system.notice',
  'session.shadowRefusal',
  'background.tasks',
  'background.status',
  'subagents.update',
  'subagents.conflict',
  'thinking.update',
  'commands.update',
  'swarm.update',
  'tower.snapshot',
  'tower.members',
]);
const LEGACY_RUNTIME_PATCH_EVENTS: ReadonlySet<EngineEventType> = new Set([
  'session.meta', 'models.update', 'thinking.update', 'modes.update', 'commands.update',
  'swarm.update', 'swarm.snapshot', 'tower.update', 'tower.snapshot', 'tower.members',
  'background.status', 'background.tasks', 'session.shadowRefusal', 'usage.update',
  'subagents.update', 'subagents.conflict',
]);
const LEGACY_MAIN_OWNED_QUEUE_EVENTS: ReadonlySet<EngineEventType> = new Set([
  'cron.enqueue',
  'remote.enqueue',
  'remote.steer',
  'remote.remove',
  'remote.move',
]);

describe('ENGINE_EVENT_PERF_POLICY', () => {
  const types = Object.keys(ENGINE_EVENT_OWNERSHIP) as EngineEventType[];

  it('与所有权表一一穷举且每条策略字段完整', () => {
    expect(Object.keys(ENGINE_EVENT_PERF_POLICY).sort()).toEqual(types.sort());
    for (const type of types) {
      const policy = ENGINE_EVENT_PERF_POLICY[type];
      expect(['ui-batch', 'queue-only-batch', 'immediate']).toContain(policy.batchMode);
      expect(['append', 'latest', 'none']).toContain(policy.coalesce);
      expect(typeof policy.affectsMessages).toBe('boolean');
    }
  });

  it('逐事件保持迁移前 isBatchableUiEnvelope 与 isQueueOnly 行为等价', () => {
    for (const type of types) {
      const legacyQueueOnly = LEGACY_MAIN_OWNED_QUEUE_EVENTS.has(type);
      const legacyBatchable = legacyQueueOnly || LEGACY_BATCHABLE_UI_EVENTS.has(type);
      expect(isMainOwnedQueueEventType(type), `${type} queue-only`).toBe(legacyQueueOnly);
      expect(isBatchableUiEventType(type), `${type} batchable`).toBe(legacyBatchable);
      expect(hasRuntimePatchEventType(type), `${type} runtime patch`).toBe(LEGACY_RUNTIME_PATCH_EVENTS.has(type));
      expect(ENGINE_EVENT_PERF_POLICY[type].batchMode === 'queue-only-batch').toBe(legacyQueueOnly);
    }
  });

  it('有序追加流声明 append，主进程队列事件不进入 runtimePatch 语义', () => {
    expect(ENGINE_EVENT_PERF_POLICY['text.delta'].coalesce).toBe('append');
    expect(ENGINE_EVENT_PERF_POLICY['thinking.delta'].coalesce).toBe('append');
    for (const type of LEGACY_MAIN_OWNED_QUEUE_EVENTS) {
      expect(ENGINE_EVENT_PERF_POLICY[type].affectsMessages).toBe(false);
    }
  });

  it('类型覆盖所有 AnyOwnedEngineEvent 变体', () => {
    const sample = { type: 'text.delta' } as AnyOwnedEngineEvent;
    expect(ENGINE_EVENT_PERF_POLICY[sample.type]).toBeDefined();
    expect(types).toHaveLength(53);
  });
});
