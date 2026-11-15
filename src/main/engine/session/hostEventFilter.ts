/**
 * hostEventFilter — 宿主受控事件注入白名单校验（SessionManager.injectHostEvent）。
 * 防止绕过前缀与归属约束篡改引擎态任务或伪造普通引擎消息。
 */
import type { EngineEvent } from '@shared/types';
import { isBackgroundTaskEvent } from '../backgroundTaskRegistry';

const HOST_EVENT_PREFIX_RE = /^(?:browser|computer|xagent):/;

export type HostEventValidation =
  | { kind: 'background' }
  | { kind: 'forwarded' }
  | { kind: 'reject'; unsupportedType: boolean };

export function classifyHostEvent(
  event: EngineEvent,
  isExistingHostTask: (taskId: string) => boolean,
): HostEventValidation {
  if (isBackgroundTaskEvent(event)) {
    if (event.type === 'background.task.upsert') {
      return event.task.owner === 'host' || HOST_EVENT_PREFIX_RE.test(event.task.id)
        ? { kind: 'background' }
        : { kind: 'reject', unsupportedType: false };
    }
    if (event.type === 'background.task.settled') {
      return HOST_EVENT_PREFIX_RE.test(event.taskId) || isExistingHostTask(event.taskId)
        ? { kind: 'background' }
        : { kind: 'reject', unsupportedType: false };
    }
    return { kind: 'reject', unsupportedType: false };
  }
  if (event.type === 'tool.upsert') {
    return HOST_EVENT_PREFIX_RE.test(event.toolCallId)
      ? { kind: 'forwarded' }
      : { kind: 'reject', unsupportedType: false };
  }
  if (event.type === 'permission.request' || event.type === 'permission.resolved') {
    return HOST_EVENT_PREFIX_RE.test(event.requestId)
      ? { kind: 'forwarded' }
      : { kind: 'reject', unsupportedType: false };
  }
  return { kind: 'reject', unsupportedType: true };
}
