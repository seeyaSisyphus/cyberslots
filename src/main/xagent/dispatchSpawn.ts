import type { XAgentTaskRecord } from '@shared/xagent';
import { isXAgentActiveStatus } from '@shared/xagentStateMachine';

export interface DispatchSpawnToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

export function inFlightDispatchKey(parentSessionId: string, args: Record<string, unknown>): string | undefined {
  const rawId = args.dispatch_id;
  const targetIndex = args.target_index === undefined ? 0 : args.target_index;
  if (typeof rawId !== 'string') return undefined;
  const dispatchId = rawId.trim();
  if (!dispatchId || dispatchId.length > 64 || !/^[A-Za-z0-9_-]+$/.test(dispatchId)) return undefined;
  if (typeof targetIndex !== 'number' || !Number.isInteger(targetIndex) || targetIndex < 0) return undefined;
  return `${parentSessionId}\0${dispatchId}:${targetIndex}`;
}

export function findReusableDispatchTask(
  tasks: readonly XAgentTaskRecord[],
  dispatchKey: string,
): XAgentTaskRecord | undefined {
  return tasks.find((task) =>
    task.dispatchKey === dispatchKey && (isXAgentActiveStatus(task.status) || task.status === 'completed'));
}

export function dispatchTaskResult(task: XAgentTaskRecord): Record<string, unknown> {
  return {
    ok: true,
    taskId: task.id,
    engine: task.engine,
    ...(task.modelId ? { modelId: task.modelId } : {}),
    ...(task.role ? { role: task.role } : {}),
    access: task.access,
    permissionMode: task.permissionMode,
    status: task.status,
    deduplicated: true,
  };
}

export function asDeduplicatedSpawnResult(result: DispatchSpawnToolResult): DispatchSpawnToolResult | undefined {
  if (result.isError) return undefined;
  try {
    const parsed: unknown = JSON.parse(result.content[0]?.text ?? '');
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    const data = parsed as Record<string, unknown>;
    if (typeof data.taskId !== 'string' || !data.taskId) return undefined;
    return {
      content: [{ type: 'text', text: JSON.stringify({ ...data, deduplicated: true }, null, 2) }],
    };
  } catch {
    return undefined;
  }
}
