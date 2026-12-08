import type { AnyOwnedEngineEvent } from './engineEventOwnership';

export type EngineEventType = AnyOwnedEngineEvent['type'];
export type EngineEventBatchMode = 'ui-batch' | 'queue-only-batch' | 'immediate';
export type EngineEventCoalesceMode = 'append' | 'latest' | 'none';

export interface EngineEventPerfPolicy {
  readonly batchMode: EngineEventBatchMode;
  readonly coalesce: EngineEventCoalesceMode;
  readonly affectsMessages: boolean;
  readonly runtimePatch?: boolean;
}

const immediate = (affectsMessages: boolean, coalesce: EngineEventCoalesceMode = 'none', runtimePatch = false): EngineEventPerfPolicy => ({
  batchMode: 'immediate',
  coalesce,
  affectsMessages,
  ...(runtimePatch ? { runtimePatch: true } : {}),
});
const uiBatch = (affectsMessages: boolean, coalesce: EngineEventCoalesceMode = 'latest', runtimePatch = false): EngineEventPerfPolicy => ({
  batchMode: 'ui-batch',
  coalesce,
  affectsMessages,
  ...(runtimePatch ? { runtimePatch: true } : {}),
});
const queueOnlyBatch = (): EngineEventPerfPolicy => ({
  batchMode: 'queue-only-batch',
  coalesce: 'none',
  affectsMessages: false,
});

export const ENGINE_EVENT_PERF_POLICY: Readonly<Record<EngineEventType, EngineEventPerfPolicy>> = Object.freeze({
  'session.status': immediate(false, 'latest'),
  'session.meta': immediate(false, 'latest', true),
  'turn.started': immediate(false),
  'user.echo': immediate(true, 'append'),
  'steer.confirmed': immediate(false),
  'steer.cancelled': immediate(false),
  'system.notice': uiBatch(true, 'append'),
  'text.delta': uiBatch(true, 'append'),
  'thinking.delta': uiBatch(true, 'append'),
  'tool.upsert': uiBatch(true, 'none'),
  'plan.update': uiBatch(true),
  'plan.document': immediate(true, 'append'),
  'permission.request': immediate(true, 'latest'),
  'permission.resolved': immediate(true, 'latest'),
  'commands.update': uiBatch(false, 'latest', true),
  'models.update': immediate(false, 'none', true),
  'subagents.update': uiBatch(false, 'latest', true),
  'modes.update': immediate(false, 'none', true),
  'thinking.update': uiBatch(false, 'latest', true),
  'usage.update': uiBatch(false, 'latest', true),
  'goal.update': immediate(false, 'latest'),
  'background.status': uiBatch(false, 'latest', true),
  'background.task.upsert': immediate(false, 'latest'),
  'background.task.settled': immediate(false),
  'background.task.lost': immediate(false),
  'background.task.reset': immediate(false),
  'background.tasks': uiBatch(false, 'latest', true),
  'turn.ended': immediate(true),
  error: immediate(true, 'append'),
  'session.contextLost': immediate(false),
  'session.noteAppended': immediate(true, 'append'),
  'session.dispatchAborted': immediate(true),
  'session.dispatching': immediate(false, 'latest'),
  'session.shadowRefusal': uiBatch(false, 'latest', true),
  'tower.snapshot': uiBatch(false, 'latest', true),
  'swarm.snapshot': immediate(false, 'latest', true),
  'cron.enqueue': queueOnlyBatch(),
  'remote.enqueue': queueOnlyBatch(),
  'remote.steer': queueOnlyBatch(),
  'remote.remove': queueOnlyBatch(),
  'remote.move': queueOnlyBatch(),
  'turn.retry.scheduled': immediate(false),
  'turn.retry.started': immediate(false),
  'turn.retry.recovered': immediate(false),
  'turn.retry.exhausted': immediate(false),
  'turn.retry.cancelled': immediate(false),
  'thinking.promote': immediate(true, 'latest'),
  'text.continued': immediate(true, 'latest'),
  'subagents.conflict': uiBatch(false, 'latest', true),
  'usage.subagent-duration': immediate(false, 'append'),
  'swarm.update': uiBatch(false, 'latest', true),
  'tower.update': immediate(false, 'latest', true),
  'tower.members': uiBatch(false, 'latest', true),
});

export function isBatchableUiEventType(type: EngineEventType): boolean {
  const mode = ENGINE_EVENT_PERF_POLICY[type].batchMode;
  return mode === 'ui-batch' || mode === 'queue-only-batch';
}

export function isMainOwnedQueueEventType(type: EngineEventType): boolean {
  return ENGINE_EVENT_PERF_POLICY[type].batchMode === 'queue-only-batch';
}

export function hasRuntimePatchEventType(type: EngineEventType): boolean {
  return ENGINE_EVENT_PERF_POLICY[type].runtimePatch === true;
}
