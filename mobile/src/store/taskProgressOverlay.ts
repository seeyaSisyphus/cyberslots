/**
 * taskProgressOverlay — 手机端 `session.taskProgress` / `session.toolActivity` 轻量实时叠加层。
 *
 * 为什么拆分并单调合并：
 *  1) 抽离自祖父基线 `remoteStore.ts`（契约 452 体量棘轮），守住主 store 预算；
 *  2) 与 `session.invalidate`（2.5s refetch）+ `getMessagesTail` 并发到达时，任一侧都可能
 *     携带更早或更晚的快照：合并遵循单调推进（代次 runEpoch → 终态/settled → 字节长度），
 *     绝不让迟到的旧推送或正在途中的旧列表回退已完成的步骤。
 */

import type { SubagentTranscriptEntry } from '@shared/types';
import type { RemoteSubagentActivity } from '@shared/subagentLiveness';
import { mergeSubagentTranscript } from '@shared/messageFold';
import type {
  RemoteTaskCardView,
  RemoteTaskProgressEvent,
  RemoteToolActivity,
  RemoteTranscriptEntry,
  RemoteWorkflowRunView,
  ToolCallStatus,
} from '../rpc/protocol';

const MAX_TASK_PROGRESS_OVERLAYS = 120;

export type ToolActivityMap = Record<string, { browser?: RemoteToolActivity; computer?: RemoteToolActivity }>;

export interface TaskProgressOverlay {
  sessionId: string;
  messageId: string;
  status: ToolCallStatus;
  runEpoch?: number;
  wave?: number;
  line?: string;
  transcriptReset?: boolean;
  transcript?: RemoteTranscriptEntry[];
  transcriptIds?: string[];
  activity?: RemoteSubagentActivity;
  workflow?: RemoteWorkflowRunView;
  updatedAt: number;
}

export type TaskProgressMap = Record<string, TaskProgressOverlay>;

export function taskProgressKey(sessionId: string, messageId: string): string {
  return `${sessionId}\0${messageId}`;
}

export function isActiveToolStatus(status: ToolCallStatus): boolean {
  return status === 'pending' || status === 'in_progress';
}

export function applyToolActivityEvent(curMap: ToolActivityMap, payload: unknown): ToolActivityMap {
  const a = payload as RemoteToolActivity;
  const sid = String(a?.sessionId ?? '');
  if (!sid || (a.kind !== 'browser' && a.kind !== 'computer')) return curMap;
  const cur = curMap[sid] ?? {};
  const prev = cur[a.kind];
  const merged = prev ? { ...prev, ...a } : a;
  return { ...curMap, [sid]: { ...cur, [a.kind]: merged } };
}

/**
 * Reconciles a session's authoritative tool-activity snapshot (from `screencast.activity` RPC).
 * When a kind is present, updates it; when absent, marks/clears any stale `acting: true` entry.
 */
export function reconcileToolActivitiesSnapshot(
  curMap: ToolActivityMap,
  sessionId: string,
  activities: readonly RemoteToolActivity[],
): ToolActivityMap {
  if (!sessionId) return curMap;
  const byKind: { browser?: RemoteToolActivity; computer?: RemoteToolActivity } = {};
  for (const act of activities) {
    if (!act || act.sessionId !== sessionId) continue;
    if (act.kind === 'browser' || act.kind === 'computer') {
      byKind[act.kind] = act;
    }
  }
  const hasAny = Boolean(byKind.browser || byKind.computer);
  if (!hasAny) {
    if (!(sessionId in curMap)) return curMap;
    const next = { ...curMap };
    delete next[sessionId];
    return next;
  }
  return { ...curMap, [sessionId]: byKind };
}

export function applyTaskProgressEvent(
  curMap: TaskProgressMap,
  payload: unknown,
  now = Date.now(),
): TaskProgressMap {
  const ev = payload as Partial<RemoteTaskProgressEvent> | null | undefined;
  const sid = String(ev?.sessionId ?? '');
  const mid = String(ev?.messageId ?? '');
  if (!sid || !mid || !ev?.status) return curMap;

  const key = taskProgressKey(sid, mid);
  const prev = curMap[key];
  if (
    prev !== undefined &&
    prev.runEpoch !== undefined &&
    ev.runEpoch !== undefined &&
    ev.runEpoch < prev.runEpoch
  ) {
    return curMap;
  }
  const epochChanged =
    prev !== undefined &&
    ev.runEpoch !== undefined &&
    (prev.runEpoch !== undefined ? ev.runEpoch > prev.runEpoch : ev.runEpoch > 1);
  if (!epochChanged && prev !== undefined && ev.wave !== undefined && ev.wave < (prev.wave ?? 1)) {
    return curMap;
  }
  const waveChanged =
    !epochChanged && prev !== undefined && (ev.wave ?? 1) > (prev.wave ?? 1);
  const nextWave =
    epochChanged
      ? ev.wave !== undefined && ev.wave > 1
        ? ev.wave
        : undefined
      : Math.max(prev?.wave ?? 1, ev.wave ?? 1) > 1
        ? Math.max(prev?.wave ?? 1, ev.wave ?? 1)
        : undefined;
  const reset = !!ev.transcriptReset || epochChanged;

  const prevTx = reset ? undefined : prev?.transcript;
  const mergedTx = ev.transcript?.length
    ? (mergeSubagentTranscript(
        prevTx as SubagentTranscriptEntry[] | undefined,
        ev.transcript as SubagentTranscriptEntry[],
      ) as RemoteTranscriptEntry[])
    : prevTx;

  const next: TaskProgressOverlay = {
    sessionId: sid,
    messageId: mid,
    status: ev.status,
    runEpoch: ev.runEpoch ?? prev?.runEpoch,
    ...(nextWave !== undefined ? { wave: nextWave } : {}),
    line: ev.line !== undefined ? (ev.line || undefined) : (waveChanged ? undefined : prev?.line),
    ...(reset || prev?.transcriptReset ? { transcriptReset: true } : {}),
    ...(mergedTx ? { transcript: mergedTx } : {}),
    transcriptIds: ev.transcriptIds?.length ? ev.transcriptIds : prev?.transcriptIds,
    activity: ev.activity ?? (reset || waveChanged ? undefined : prev?.activity),
    workflow: (ev.workflow as RemoteWorkflowRunView | undefined) ?? (epochChanged ? undefined : prev?.workflow),
    updatedAt: now,
  };

  const out: TaskProgressMap = { ...curMap, [key]: next };
  const keys = Object.keys(out);
  if (keys.length > MAX_TASK_PROGRESS_OVERLAYS) {
    // 先淘汰已终态的最旧条目，再淘汰活跃的最旧条目，保证活跃视图不被挤掉。
    let evictKey: string | undefined;
    let oldestSettledAt = Infinity;
    let oldestAnyKey: string | undefined;
    let oldestAnyAt = Infinity;
    for (const k of keys) {
      if (k === key) continue;
      const item = out[k];
      if (item.updatedAt < oldestAnyAt) {
        oldestAnyAt = item.updatedAt;
        oldestAnyKey = k;
      }
      if (!isActiveToolStatus(item.status) && item.updatedAt < oldestSettledAt) {
        oldestSettledAt = item.updatedAt;
        evictKey = k;
      }
    }
    const target = evictKey ?? oldestAnyKey;
    if (target) delete out[target];
  }
  return out;
}

export function pruneTaskProgressForSession(curMap: TaskProgressMap, sessionId: string): TaskProgressMap {
  if (!sessionId) return curMap;
  const prefix = `${sessionId}\0`;
  let touched = false;
  for (const k of Object.keys(curMap)) {
    if (k.startsWith(prefix)) {
      touched = true;
      break;
    }
  }
  if (!touched) return curMap;
  const next: TaskProgressMap = {};
  for (const [k, v] of Object.entries(curMap)) {
    if (!k.startsWith(prefix)) next[k] = v;
  }
  return next;
}

function entryPayloadLength(e: RemoteTranscriptEntry): number {
  return (
    (e.text?.length ?? 0) +
    (e.input?.length ?? 0) +
    (e.output?.length ?? 0) +
    (e.patch?.length ?? 0) +
    (e.diff?.oldText?.length ?? 0) +
    (e.diff?.newText?.length ?? 0)
  );
}

function entryEditMetaCount(e: RemoteTranscriptEntry): number {
  let n = 0;
  if (e.locations?.length) n += 1;
  if (e.diff !== undefined) n += 1;
  if (e.patch !== undefined) n += 1;
  if (e.changeKind !== undefined) n += 1;
  if (e.additions !== undefined) n += 1;
  if (e.deletions !== undefined) n += 1;
  return n;
}

function isEntryMoreAdvanced(cand: RemoteTranscriptEntry, base: RemoteTranscriptEntry): boolean {
  const candSettled = cand.streaming !== true;
  const baseSettled = base.streaming !== true;
  if (candSettled !== baseSettled) return candSettled;
  if (cand.ok !== undefined && base.ok === undefined) return true;
  if (cand.ok === undefined && base.ok !== undefined) return false;
  const candHasStructured = cand.diff !== undefined || cand.patch !== undefined;
  const baseHasStructured = base.diff !== undefined || base.patch !== undefined;
  if (candHasStructured !== baseHasStructured) return candHasStructured;
  const candMeta = entryEditMetaCount(cand);
  const baseMeta = entryEditMetaCount(base);
  if (candMeta < baseMeta) return false;
  return entryPayloadLength(cand) >= entryPayloadLength(base);
}

export function mergeLiveTranscript(params: {
  base: RemoteTranscriptEntry[] | undefined;
  overlay: TaskProgressOverlay | undefined;
  msgRunEpoch: number | undefined;
}): RemoteTranscriptEntry[] {
  const { base, overlay, msgRunEpoch } = params;
  const overlayTx = overlay?.transcript;
  if (!overlay || !overlayTx?.length) return base ?? [];

  if (msgRunEpoch !== undefined && overlay.runEpoch !== undefined && overlay.runEpoch < msgRunEpoch) {
    return base ?? [];
  }
  if (overlay.runEpoch !== undefined && (msgRunEpoch === undefined || overlay.runEpoch > msgRunEpoch)) {
    return overlayTx;
  }
  if (
    overlay.transcriptReset &&
    base?.length &&
    base.every((b) => !overlayTx.some((o) => o.seq === b.seq)) &&
    base[0].seq < overlayTx[0].seq
  ) {
    return overlayTx;
  }

  const out: RemoteTranscriptEntry[] = base ? [...base] : [];
  const at = new Map<number, number>();
  out.forEach((e, i) => at.set(e.seq, i));
  const minBaseSeq = out.length ? out[0].seq : -Infinity;
  let lastOutSeq = out.length ? out[out.length - 1].seq : -Infinity;
  let needsSort = false;

  for (const cand of overlayTx) {
    const idx = at.get(cand.seq);
    if (idx !== undefined) {
      if (isEntryMoreAdvanced(cand, out[idx])) out[idx] = cand;
      continue;
    }
    if (out.length === 0 || cand.seq > minBaseSeq) {
      if (cand.seq < lastOutSeq) needsSort = true;
      else lastOutSeq = cand.seq;
      at.set(cand.seq, out.length);
      out.push(cand);
    }
  }
  if (needsSort) out.sort((a, b) => a.seq - b.seq);
  return out;
}

export function resolveEffectiveTaskState(params: {
  msgStatus: ToolCallStatus;
  taskView: RemoteTaskCardView | undefined;
  bodyProgress: RemoteTaskCardView['progress'] | undefined;
  overlay: TaskProgressOverlay | undefined;
}) {
  const { msgStatus, taskView, bodyProgress, overlay } = params;
  const msgEpoch = taskView?.subagent?.runEpoch;
  const msgWave = taskView?.subagent?.wave ?? 1;
  const staleByEpoch =
    !!overlay && msgEpoch !== undefined && overlay.runEpoch !== undefined && overlay.runEpoch < msgEpoch;
  const sameOrUnsetEpoch =
    overlay?.runEpoch === undefined || msgEpoch === undefined || overlay.runEpoch === msgEpoch;
  const staleByWave = !!overlay && sameOrUnsetEpoch && (overlay.wave ?? 1) < msgWave;
  const staleOverlay = staleByEpoch || staleByWave;
  const validOverlay = staleOverlay ? undefined : overlay;

  const epochAhead =
    !!validOverlay &&
    validOverlay.runEpoch !== undefined &&
    (msgEpoch === undefined || validOverlay.runEpoch > msgEpoch);
  const waveAhead = !!validOverlay && (validOverlay.wave ?? 1) > msgWave;
  const overlayAhead = epochAhead || waveAhead;

  const status: ToolCallStatus = !validOverlay
    ? msgStatus
    : overlayAhead
      ? validOverlay.status
      : !isActiveToolStatus(msgStatus)
        ? msgStatus
        : validOverlay.status;

  const active = isActiveToolStatus(status);
  const baseTranscript = taskView?.progress?.transcript ?? bodyProgress?.transcript;
  const transcript = mergeLiveTranscript({
    base: baseTranscript,
    overlay: validOverlay,
    msgRunEpoch: msgEpoch,
  });

  const progressLine = active
    ? validOverlay?.line !== undefined
      ? validOverlay.line
      : overlayAhead
        ? undefined
        : taskView?.progress?.line
    : taskView?.progress?.line;
  const activity = active
    ? (validOverlay?.activity ?? (overlayAhead ? undefined : taskView?.progress?.activity))
    : undefined;
  const transcriptIds = validOverlay?.transcriptIds?.length
    ? validOverlay.transcriptIds
    : taskView?.subagent?.transcriptIds;
  const resolvedWave = Math.max(msgWave, validOverlay?.wave ?? 1);

  return {
    status,
    active,
    wave: resolvedWave > 1 ? resolvedWave : undefined,
    overlayAhead,
    transcript,
    rawTranscriptLen: baseTranscript?.length ?? 0,
    progressLine,
    activity,
    transcriptIds,
  };
}

function workflowProgressScore(wf: RemoteWorkflowRunView): number {
  let score = wf.agentsDone * 10_000 + (wf.usage?.toolUses ?? 0) * 5;
  if (!isActiveToolStatus(wf.status)) score += 1_000_000;
  for (const phase of wf.phases) {
    for (const a of phase.agents) {
      if (a.state === 'done' || a.state === 'failed' || a.state === 'cancelled') score += 10_000;
      else if (a.state === 'running') score += 100;
      score += (a.toolCalls ?? 0) + (a.attempt ?? 0) * 10 + (a.lastToolSummary ? 1 : 0);
    }
  }
  return score;
}

export function resolveEffectiveWorkflowState(params: {
  msgStatus: ToolCallStatus;
  workflow: RemoteWorkflowRunView | undefined;
  overlay: TaskProgressOverlay | undefined;
}): { status: ToolCallStatus; workflow: RemoteWorkflowRunView | undefined; active: boolean } {
  const { msgStatus, workflow, overlay } = params;
  const ovWf = overlay?.workflow;
  if (!overlay || !ovWf) {
    return { status: msgStatus, workflow, active: isActiveToolStatus(msgStatus) };
  }
  if (!workflow) {
    const status = overlay.status;
    return { status, workflow: ovWf, active: isActiveToolStatus(status) };
  }
  const msgActive = isActiveToolStatus(msgStatus);
  const ovActive = isActiveToolStatus(overlay.status);
  if (!msgActive && ovActive) {
    return { status: msgStatus, workflow, active: false };
  }
  if (!ovActive && msgActive) {
    return { status: overlay.status, workflow: ovWf, active: false };
  }
  const preferOverlay = workflowProgressScore(ovWf) >= workflowProgressScore(workflow);
  return {
    status: preferOverlay ? overlay.status : msgStatus,
    workflow: preferOverlay ? ovWf : workflow,
    active: isActiveToolStatus(preferOverlay ? overlay.status : msgStatus),
  };
}
