import { projectBackgroundActivity, type BackgroundTaskStatus, type BackgroundTaskView } from '@shared/backgroundTask';
import { rlog } from '../log/logger';

interface QueueDispatchStateLike {
  sessions: Array<{ id: string; status?: string; archived?: boolean }>;
  sending: Record<string, boolean | undefined>;
  dispatching: Record<string, boolean | undefined>;
  cancelling: Record<string, boolean | undefined>;
  undoing: Record<string, boolean | undefined>;
  turnRetry: Record<string, { phase?: string } | undefined>;
  ui: Record<
    string,
    | {
        bgPending?: { alive: number; pending: number };
        backgroundTasks?: { tasks?: readonly { status: BackgroundTaskStatus; kind?: BackgroundTaskView['kind']; owner?: BackgroundTaskView['owner'] }[] };
      }
    | undefined
  >;
}

export type QueueDispatchGet = () => QueueDispatchStateLike;
export type QueueDispatchBlockReason =
  | 'missing-session'
  | 'status'
  | 'sending'
  | 'dispatching'
  | 'cancelling'
  | 'undoing'
  | 'turn-retry'
  | 'background';
export type QueueDispatchOutcome =
  | 'empty'
  | 'steering'
  | 'user-stopped'
  | 'archived'
  | 'in-flight'
  | 'blocked'
  | 'dispatch';

interface QueueDispatchGateState {
  hasSession: boolean;
  status?: string;
  archived: boolean;
  sending: boolean;
  dispatching: boolean;
  cancelling: boolean;
  undoing: boolean;
  retryActive: boolean;
  retryPhase?: string;
  bgAlive: number;
  bgPending: number;
  bgBlocksTurn: boolean;
}

function gateState(get: QueueDispatchGet, sessionId: string): QueueDispatchGateState {
  const st = get();
  const meta = st.sessions.find((m) => m.id === sessionId);
  const bg = st.ui[sessionId]?.bgPending;
  const tasks = st.ui[sessionId]?.backgroundTasks?.tasks;
  const activity = projectBackgroundActivity({
    bgAlive: bg?.alive,
    bgPending: bg?.pending,
    tasks,
  });
  return {
    hasSession: !!meta,
    status: meta?.status,
    archived: meta?.archived === true,
    sending: !!st.sending[sessionId],
    dispatching: !!st.dispatching[sessionId],
    cancelling: !!st.cancelling[sessionId],
    undoing: !!st.undoing[sessionId],
    retryActive: !!st.turnRetry[sessionId],
    retryPhase: st.turnRetry[sessionId]?.phase,
    bgAlive: bg?.alive ?? 0,
    bgPending: bg?.pending ?? 0,
    bgBlocksTurn: activity.blocksTurnCompletion,
  };
}

export function queueDispatchBlockReason(get: QueueDispatchGet, sessionId: string): QueueDispatchBlockReason | null {
  const st = gateState(get, sessionId);
  if (!st.hasSession) return 'missing-session';
  if (st.status === 'running' || st.status === 'awaiting' || st.status === 'starting') return 'status';
  if (st.sending) return 'sending';
  if (st.dispatching) return 'dispatching';
  if (st.cancelling) return 'cancelling';
  if (st.undoing) return 'undoing';
  if (st.retryActive) return 'turn-retry';
  if (st.bgBlocksTurn) return 'background';
  return null;
}

const lastSignatures = new Map<string, string>();

export function logQueueDispatchDecision(
  get: QueueDispatchGet,
  sessionId: string,
  outcome: QueueDispatchOutcome,
  details: { queueLength: number; steeringCount: number; userStopped: boolean; noRetry: boolean },
  blockedBy?: QueueDispatchBlockReason,
): void {
  const signature = JSON.stringify([outcome, blockedBy, details, gateState(get, sessionId)]);
  if (outcome !== 'dispatch' && lastSignatures.get(sessionId) === signature) return;
  if (outcome === 'dispatch') lastSignatures.delete(sessionId);
  else lastSignatures.set(sessionId, signature);
  rlog.info('chat', 'queue dispatch decision', {
    sessionId,
    outcome,
    ...(blockedBy ? { blockedBy } : {}),
    ...details,
    ...gateState(get, sessionId),
  });
}
