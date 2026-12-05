/**
 * Typed host-projection boundary for unpair / pairing target switches.
 *
 * Isolates every field owned by the currently paired desktop host so switching hosts
 * or unpairing resets 100% of stale host projections while preserving local compose
 * drafts and local unsent queue items (marked paused so they never auto-dispatch to
 * the wrong session/host without explicit user action).
 */
import type { AntigravityWarmupStatus } from '@shared/antigravityWarmup';
import type { DevicePerformanceMetrics } from '@shared/deviceMetrics';
import type { RaceSnapshotCursor } from '@shared/raceSnapshotSync';
import type { RaceViewModel } from '@shared/raceViewModel';
import type { MessageWindow } from '../pages/messageWindow';
import type {
  CronRun,
  EngineInfo,
  PendingApproval,
  PublicSettings,
  RemoteCronTask,
  RemoteMessage,
  RemoteMessageBody,
  RemoteNotificationItem,
  RemoteQueueConsumedItem,
  RemoteRaceDefaults,
  RemoteRaceGroup,
  SafeSessionMeta,
  SessionDigest,
  SessionRuntimeView,
  SessionSummary,
  SubagentApplyStatus,
  WorktreePendingSummary,
} from '../rpc/protocol';
import type { DispatchAbortedNotice } from './dispatchAborted';
import type { ArchiveDeleteFlowSnapshot } from './archiveBatchActions';
import type { QueuedMessage } from './remoteStoreEvents';
import type { StreamBufferEntry } from './streamBuffer';
import type { TaskProgressMap, ToolActivityMap } from './taskProgressOverlay';

export interface RemoteHostProjectionState {
  replacedNotice: boolean;
  hostInfo: { hostName: string; appVersion: string } | null;
  latencyMs: number | null;
  deviceMetrics: DevicePerformanceMetrics | null;
  sessionsLoaded: boolean;
  pendingMerge: WorktreePendingSummary | null;
  worktreeMergeActionError: Record<string, { msg: string; ts: number }>;
  sessions: SessionSummary[];
  archivedLoaded: boolean;
  archivedSessions: SessionSummary[];
  archiveDeleteFlow: ArchiveDeleteFlowSnapshot | null;
  archiveBatchRestoring: boolean;
  digests: Record<string, SessionDigest>;
  raceDefaults: RemoteRaceDefaults | null;
  antigravityWarmupStatus: AntigravityWarmupStatus | null;
  approvals: PendingApproval[];
  notifications: RemoteNotificationItem[];
  crons: RemoteCronTask[];
  cronRuns: CronRun[];
  settings: PublicSettings | null;
  engines: EngineInfo[];
  runtimeBySession: Record<string, SessionRuntimeView>;
  races: RemoteRaceGroup[];
  raceViewModels: Record<string, RaceViewModel<string>>;
  raceCursors: Record<string, RaceSnapshotCursor>;
  racesLoaded: boolean;
  raceMessages: Record<string, RemoteMessage[]>;
  raceMessageWindows: Record<string, MessageWindow>;
  raceArtifacts: Record<string, string>;
  messageBodies: Record<string, RemoteMessageBody>;
  dispatching: Record<string, boolean>;
  dispatchAborted: Record<string, DispatchAbortedNotice | undefined>;
  toolActivity: ToolActivityMap;
  taskProgressByKey: TaskProgressMap;
  streamBySession: Record<string, StreamBufferEntry>;
  thinkingBySession: Record<string, StreamBufferEntry>;
  metaBySession: Record<string, SafeSessionMeta>;
  messagesInvalidated: Record<string, number>;
  consumedQueued: Record<string, RemoteQueueConsumedItem[]>;
  subagentApply: Record<string, SubagentApplyStatus>;
  subagentApplyEvidence: Record<string, 'ack' | 'assumed'>;
  backgroundRailDismissed: Record<string, string | undefined>;
  modelPickerRequests: Record<string, number>;
  queues: Record<string, QueuedMessage[]>;
}

/**
 * Strips remote-mirrored (`synced === true`) queue entries while preserving unsent
 * local entries (`!q.synced`), pausing them so they cannot auto-dispatch unexpectedly
 * when reconnecting to a new or previous host.
 */
export function retainPausedLocalQueues(
  queues: Readonly<Record<string, readonly QueuedMessage[]>>,
): Record<string, QueuedMessage[]> {
  const next: Record<string, QueuedMessage[]> = {};
  for (const [sid, list] of Object.entries(queues)) {
    const locals = list
      .filter((q) => !q.synced)
      .map((q) => ({ ...q, paused: true }));
    if (locals.length > 0) next[sid] = locals;
  }
  return next;
}

/**
 * Builds the complete reset patch for `unpair()` and `setPairingTarget()`.
 * Intentionally omits local compose drafts (`drafts`, `draftImages`, `draftDocs`,
 * `draftFiles`, `draftSelections`) so unsent user text/attachments survive re-pairing.
 */
export function buildHostProjectionResetPatch(
  currentQueues: Readonly<Record<string, readonly QueuedMessage[]>>,
): RemoteHostProjectionState {
  return {
    replacedNotice: false,
    hostInfo: null,
    latencyMs: null,
    deviceMetrics: null,
    sessionsLoaded: false,
    pendingMerge: null,
    worktreeMergeActionError: {},
    sessions: [],
    archivedLoaded: false,
    archivedSessions: [],
    archiveDeleteFlow: null,
    archiveBatchRestoring: false,
    digests: {},
    raceDefaults: null,
    antigravityWarmupStatus: null,
    approvals: [],
    notifications: [],
    crons: [],
    cronRuns: [],
    settings: null,
    engines: [],
    runtimeBySession: {},
    races: [],
    raceViewModels: {},
    raceCursors: {},
    racesLoaded: false,
    raceMessages: {},
    raceMessageWindows: {},
    raceArtifacts: {},
    messageBodies: {},
    dispatching: {},
    dispatchAborted: {},
    toolActivity: {},
    taskProgressByKey: {},
    streamBySession: {},
    thinkingBySession: {},
    metaBySession: {},
    messagesInvalidated: {},
    consumedQueued: {},
    subagentApply: {},
    subagentApplyEvidence: {},
    backgroundRailDismissed: {},
    modelPickerRequests: {},
    queues: retainPausedLocalQueues(currentQueues),
  };
}
