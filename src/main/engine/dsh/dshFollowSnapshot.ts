/**
 * dshFollowSnapshot — `session/follow` 首订/重连快照投影恢复与断档补发。
 *
 * 从 `DshAdapter.onEvent` 的 `followSnapshot` 分支抽出：首订恢复持久投影
 * （agentPreset/goal/plan/todos）、重连按 seq 增量重放窗口记录、路由模型
 * 采纳、上下文水位投影恢复与首订斜杠命令补拉，全流程通过宿主回调执行，
 * 不持有状态，便于纯单测验证两条分流分支。
 */

import type { DshModelSelection, DshNormalizedEvent } from './protocol';

export type DshFollowSnapshotEvent = Extract<DshNormalizedEvent, { kind: 'followSnapshot' }>;

export interface DshFollowSnapshotHost {
  syncAgentPreset: (projection: NonNullable<DshFollowSnapshotEvent['agentPresetProjection']>) => void;
  replayEvent: (evt: DshNormalizedEvent) => void;
  applyGoalSnapshot: (goal: Exclude<DshFollowSnapshotEvent['goalProjection'], undefined>) => void;
  applyPlanState: (active: boolean) => void;
  emitTodos: (entries: Array<{ content: string; status: 'pending' | 'in_progress' | 'completed' }>) => void;
  adoptSelection: (sel: DshModelSelection) => void;
  emitModels: () => void;
  applyContextPressure: (used: number, size: number) => void;
  refreshCommands: () => void;
}

/**
 * 处理一条 `followSnapshot` 帧，返回更新后的 `lastSeq`。
 * 首订（`lastSeq < 0`）仅恢复持久投影，不重放历史正文/工具；重连按 `onEvent`
 * 回放窗口内游标之后的新事件。
 */
export function applyFollowSnapshot(
  evt: DshFollowSnapshotEvent,
  lastSeq: number,
  explicitModel: boolean,
  host: DshFollowSnapshotHost,
): number {
  if (evt.agentPresetProjection !== undefined) {
    host.syncAgentPreset(evt.agentPresetProjection);
  }
  const firstOpen = lastSeq < 0;
  if (lastSeq >= 0) {
    for (const e of evt.events) host.replayEvent(e);
  } else {
    const proj = evt.goalProjection;
    if (proj !== undefined) {
      host.applyGoalSnapshot(proj);
      for (const e of evt.events) {
        if (e.kind === 'userMessage' && e.goalRound !== undefined) host.replayEvent(e);
      }
    } else {
      for (const e of evt.events) {
        if (e.kind === 'goalChange' || (e.kind === 'userMessage' && e.goalRound !== undefined)) {
          host.replayEvent(e);
        }
      }
    }
    const planProj = evt.planProjection;
    if (planProj === undefined) {
      for (const e of evt.events) {
        if (e.kind === 'planMode') host.replayEvent(e);
      }
    } else if (planProj !== null) {
      host.applyPlanState(planProj.active);
    }
    const todosProj = evt.todosProjection;
    if (todosProj === undefined) {
      for (const e of evt.events) {
        if (e.kind === 'todoWrite') host.replayEvent(e);
      }
    } else if (todosProj !== null) {
      host.emitTodos(todosProj.map((t) => ({ content: t.content, status: t.status })));
    }
  }
  const nextSeq = evt.cursor > lastSeq ? evt.cursor : lastSeq;
  if (evt.modelSelection && !explicitModel) {
    host.adoptSelection(evt.modelSelection);
    host.emitModels();
  }
  if (evt.contextPressure) {
    const { used, size } = evt.contextPressure;
    if (used !== undefined && used > 0 && size !== undefined && size > 0) {
      host.applyContextPressure(used, size);
    }
  }
  if (firstOpen) host.refreshCommands();
  return nextSeq;
}
