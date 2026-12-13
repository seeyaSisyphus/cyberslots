/**
 * Pure two-stage runtime reducer shared between main process (`SessionEventRouter` /
 * `RemoteService`) and desktop renderer (`chatStore` / `desktopEventProjector`).
 *
 * `foldSessionRuntime` ONLY reduces deterministic, event-driven state and emits minimal
 * field patches (`undefined` explicitly denotes "cleared", preserving the critical
 * distinction between `backgroundTasks === undefined` [no authoritative ledger yet] vs
 * `{ tasks: [], structuralRevision > 0 }` [authoritative empty ledger]).
 *
 * Clocks (`turnElapsedMs`) are NEVER cached here — `selectRuntimeView` computes them
 * on read using a caller-supplied timestamp anchor.
 */

import type { BackgroundTaskSnapshot } from './backgroundTask';
import { cleanGoalObjective } from './goal';
import type {
  EngineEvent,
  GoalInfo,
  KimiCatalogModel,
  PermissionMode,
  SessionStatus,
  ShadowRefusal,
  SlashCommandInfo,
  SwarmSnapshot,
  TowerSnapshot,
} from './types';

export interface TurnRetryFoldState {
  retryId?: string;
  turnId?: number;
  attempt: number;
  maxAttempts: number;
  phase: 'waiting' | 'running' | 'exhausted';
  message?: string;
  nextAt?: number;
  reason?: 'rate-limit' | 'transient';
  canRetryNow?: boolean;
}

export interface SubagentsFoldState {
  pendingKey?: string;
  appliedKey?: string;
  degraded?: boolean;
  conflictEnv?: string;
  conflictActive?: boolean;
}

/** Pure event-driven runtime state per session. */
export interface SessionRuntimeFoldState {
  status?: SessionStatus;
  models?: { current: string; available: string[]; catalog?: KimiCatalogModel[] };
  thinking?: { current: string; available: string[]; model?: string };
  modes?: { current: PermissionMode; available: PermissionMode[]; planMode: boolean };
  commands?: SlashCommandInfo[];
  swarm?: boolean;
  swarmSnapshot?: SwarmSnapshot;
  tower?: boolean;
  towerSnapshot?: TowerSnapshot;
  towerRunning?: number;
  bg?: { alive: number; pending: number };
  /** undefined = no authoritative ledger yet; defined = authoritative ledger snapshot. */
  backgroundTasks?: BackgroundTaskSnapshot;
  shadowRefusal?: ShadowRefusal;
  usage?: { used: number; size: number; costUsd?: number };
  goal?: GoalInfo | null;
  retry?: TurnRetryFoldState;
  subagents?: SubagentsFoldState;
  dispatching?: boolean;
}

export interface FoldRuntimeOptions {
  /** Whether the session's engine/agentPreset supports planMode (from `planModeSupported`). Default: true. */
  planModeAllowed?: boolean;
}

export interface FoldRuntimeResult {
  state: SessionRuntimeFoldState;
  /** Keys modified by this event (explicit `undefined` means clear that field). */
  patch?: Partial<SessionRuntimeFoldState>;
  changed: boolean;
}

function withPatch(
  state: SessionRuntimeFoldState,
  patch: Partial<SessionRuntimeFoldState>,
): FoldRuntimeResult {
  const next = applyRuntimeFoldPatch(state, patch);
  return { state: next, patch, changed: true };
}

/** Apply an explicit partial patch using `key in patch` semantics so `undefined` clears fields. */
export function applyRuntimeFoldPatch(
  state: SessionRuntimeFoldState,
  patch: Partial<SessionRuntimeFoldState>,
): SessionRuntimeFoldState {
  const next: SessionRuntimeFoldState = { ...state };
  const target = next as Record<keyof SessionRuntimeFoldState, SessionRuntimeFoldState[keyof SessionRuntimeFoldState]>;
  for (const key of Object.keys(patch) as (keyof SessionRuntimeFoldState)[]) {
    if (patch[key] === undefined) {
      delete target[key];
    } else {
      target[key] = patch[key];
    }
  }
  return next;
}

/**
 * Pure reducer for runtime projection state across `SessionEventRouter`, `RemoteService`,
 * and desktop `chatStore`. Returns the unchanged `state` reference when an event does
 * not mutate runtime projection state.
 */
export function foldSessionRuntime(
  state: SessionRuntimeFoldState,
  event: EngineEvent,
  options?: FoldRuntimeOptions,
): FoldRuntimeResult {
  switch (event.type) {
    case 'session.status':
      return withPatch(state, { status: event.status });

    case 'session.dispatching':
      return withPatch(state, { dispatching: event.active });

    case 'models.update': {
      const nextModels: NonNullable<SessionRuntimeFoldState['models']> = {
        current: event.current,
        available: event.available.length ? event.available : (state.models?.available ?? []),
        ...(event.catalog?.length
          ? { catalog: event.catalog }
          : state.models?.catalog
            ? { catalog: state.models.catalog }
            : {}),
      };
      return withPatch(state, { models: nextModels });
    }

    case 'thinking.update':
      return withPatch(state, {
        thinking: { current: event.current, available: event.available, model: event.model },
      });

    case 'modes.update': {
      const planMode = options?.planModeAllowed === false ? false : event.planMode;
      const available = event.available.length ? event.available : (state.modes?.available ?? []);
      return withPatch(state, {
        modes: { current: event.current, available, planMode },
      });
    }

    case 'commands.update':
      return withPatch(state, { commands: event.commands });

    case 'swarm.update':
      return withPatch(state, { swarm: event.active });

    case 'swarm.snapshot':
      return withPatch(state, { swarmSnapshot: event.snapshot });

    case 'tower.update':
      return withPatch(
        state,
        event.active
          ? { tower: true }
          : { tower: false, towerSnapshot: undefined, towerRunning: 0 },
      );

    case 'tower.snapshot':
      return withPatch(state, { towerSnapshot: event.snapshot });

    case 'tower.members':
      return withPatch(state, { towerRunning: event.running });

    case 'background.status':
      return withPatch(state, { bg: { alive: event.alive, pending: event.pending } });

    case 'background.tasks': {
      const next = event.snapshot;
      if (!next || typeof next.generation !== 'number' || !Array.isArray(next.tasks)) {
        throw new TypeError('Invalid background.tasks snapshot');
      }
      const prev = state.backgroundTasks;
      if (
        prev &&
        (prev.generation > next.generation ||
          (prev.generation === next.generation && prev.revision > next.revision))
      ) {
        return { state, changed: false };
      }
      return withPatch(state, { backgroundTasks: next });
    }

    case 'session.shadowRefusal':
      return withPatch(state, {
        shadowRefusal: event.refusal ? { ...event.refusal } : undefined,
      });

    case 'usage.update':
      return withPatch(state, {
        usage: { used: event.used, size: event.size, ...(event.costUsd !== undefined ? { costUsd: event.costUsd } : {}) },
      });

    case 'goal.update': {
      const prevGoal = state.goal;
      const cleanedObj = event.goal ? cleanGoalObjective(event.goal.objective) : undefined;
      const sameGoal =
        prevGoal !== null &&
        prevGoal !== undefined &&
        event.goal !== null &&
        prevGoal.objective === event.goal.objective;
      const merged: GoalInfo | null = event.goal
        ? {
            ...(sameGoal ? prevGoal : {}),
            ...event.goal,
            objective: cleanedObj!,
          }
        : null;
      const nextGoal = merged && merged.status !== 'complete' ? merged : null;
      return withPatch(state, { goal: nextGoal });
    }

    case 'turn.retry.scheduled':
      return withPatch(state, {
        retry: {
          retryId: event.retryId,
          turnId: event.turnId,
          attempt: event.attempt,
          maxAttempts: event.maxAttempts,
          phase: 'waiting',
          nextAt: event.nextAt,
          message: event.message,
          ...(event.reason !== undefined ? { reason: event.reason } : {}),
          ...(event.canRetryNow !== undefined ? { canRetryNow: event.canRetryNow } : {}),
        },
      });

    case 'turn.retry.started': {
      const existing = state.retry;
      return withPatch(state, {
        retry: {
          retryId: event.retryId,
          turnId: event.turnId,
          attempt: event.attempt,
          maxAttempts: event.maxAttempts ?? existing?.maxAttempts ?? 0,
          phase: 'running',
          ...(event.message ?? existing?.message ? { message: event.message ?? existing?.message } : {}),
          ...(event.reason ?? existing?.reason ? { reason: event.reason ?? existing?.reason } : {}),
          ...(event.canRetryNow ?? existing?.canRetryNow !== undefined
            ? { canRetryNow: event.canRetryNow ?? existing?.canRetryNow }
            : {}),
        },
      });
    }

    case 'turn.retry.exhausted': {
      const existing = state.retry;
      return withPatch(state, {
        retry: {
          retryId: event.retryId,
          turnId: event.turnId,
          attempt: event.attempts,
          maxAttempts: existing?.maxAttempts ?? event.attempts,
          phase: 'exhausted',
          ...(event.message ?? existing?.message !== undefined
            ? { message: event.message ?? existing?.message }
            : {}),
          ...(existing?.reason !== undefined ? { reason: existing.reason } : {}),
        },
      });
    }

    case 'turn.retry.recovered':
      if (state.retry?.retryId && state.retry.retryId !== event.retryId) {
        return { state, changed: false };
      }
      return withPatch(state, { retry: undefined });

    case 'turn.retry.cancelled':
      return withPatch(state, { retry: undefined });

    case 'subagents.update': {
      const prevKey = state.subagents?.pendingKey;
      const clearsPending = event.applied && (prevKey === undefined || event.key === undefined || prevKey === event.key);
      return withPatch(state, {
        subagents: {
          ...(state.subagents ?? {}),
          pendingKey: event.applied ? (clearsPending ? undefined : prevKey) : (event.key ?? 'pending'),
          appliedKey: event.applied && !event.reverted && clearsPending ? event.key : state.subagents?.appliedKey,
          degraded: event.reverted ? state.subagents?.degraded : event.degraded || state.subagents?.degraded,
        },
      });
    }

    case 'subagents.conflict':
      return withPatch(state, {
        subagents: {
          ...(state.subagents ?? {}),
          conflictEnv: event.env,
          conflictActive: event.active,
        },
      });

    case 'session.meta': {
      const patch: Partial<SessionRuntimeFoldState> = {};
      let dirty = false;
      if (typeof event.patch.engine === 'string') {
        patch.models = undefined;
        patch.thinking = undefined;
        patch.modes = undefined;
        patch.swarmSnapshot = undefined;
        dirty = true;
      } else if ('antigravityAccountSlot' in event.patch) {
        patch.models = undefined;
        patch.thinking = undefined;
        patch.swarmSnapshot = undefined;
        dirty = true;
      } else if (state.models && typeof event.patch.modelId === 'string') {
        patch.models = { ...state.models, current: event.patch.modelId };
        dirty = true;
      }
      if (!dirty) return { state, changed: false };
      return withPatch(state, patch);
    }

    default:
      return { state, changed: false };
  }
}

/** Wire-safe patch representation for IPC / JSON transport.
 *  `undefined` keys meaning "explicitly clear" do not survive `JSON.stringify`, so
 *  `encodeRuntimeFoldWirePatch` serializes them as `null` (and `decodeRuntimeFoldWirePatch`
 *  converts `null` back to `undefined`, except `goal` whose native cleared state is `null`). */
export type RuntimeFoldWirePatch = {
  [K in keyof SessionRuntimeFoldState]?: SessionRuntimeFoldState[K] | null;
};

export function encodeRuntimeFoldWirePatch(
  patch: Partial<SessionRuntimeFoldState>,
): RuntimeFoldWirePatch {
  const wire: Record<string, unknown> = {};
  for (const key of Object.keys(patch) as (keyof SessionRuntimeFoldState)[]) {
    const value = patch[key];
    wire[key] = value === undefined ? null : value;
  }
  return wire as RuntimeFoldWirePatch;
}

export function decodeRuntimeFoldWirePatch(
  wire: RuntimeFoldWirePatch,
): Partial<SessionRuntimeFoldState> {
  const patch: Record<string, unknown> = {};
  for (const key of Object.keys(wire) as (keyof SessionRuntimeFoldState)[]) {
    const value = wire[key];
    if (key === 'goal') {
      patch[key] = value;
    } else {
      patch[key] = value === null ? undefined : value;
    }
  }
  return patch as Partial<SessionRuntimeFoldState>;
}
