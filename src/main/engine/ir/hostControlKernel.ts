import { canCompactSession, isSessionArchiveBlocked } from '@shared/sessionActivity';
import type { SessionStatus } from '@shared/types';

export interface HostControlState {
  readonly status: SessionStatus;
  readonly closing: boolean;
  readonly undoing: boolean;
  readonly compacting: boolean;
  readonly dispatching: boolean;
  readonly worktreeBusy: boolean;
  readonly archived: boolean;
  readonly locked: boolean;
  readonly cancelling: boolean;
}

export type HostControlCommand =
  | 'startRuntime'
  | 'prompt'
  | 'undo'
  | 'compact'
  | 'archive'
  | 'worktreeOp'
  | 'worktreePlanBranch'
  | 'close';

export type HostControlRejectReason =
  | 'closing'
  | 'undoing'
  | 'cancelling'
  | 'compacting'
  | 'archived'
  | 'locked'
  | 'worktree-busy'
  | 'dispatching'
  | 'status-busy';

export type HostControlDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: HostControlRejectReason };

/** 纯宿主控制面状态机：裁决 startRuntime / prompt / undo / compact / archive / worktreeOp / close 互斥边界。 */
export function evaluateHostControlCommand(
  state: HostControlState,
  command: HostControlCommand,
): HostControlDecision {
  if (command === 'close') return { allowed: true };

  if (state.closing) return { allowed: false, reason: 'closing' };

  if (command === 'startRuntime') {
    if (state.undoing) return { allowed: false, reason: 'undoing' };
    return { allowed: true };
  }

  if (state.undoing) return { allowed: false, reason: 'undoing' };
  if (state.cancelling) return { allowed: false, reason: 'cancelling' };

  if (command === 'archive') {
    if (state.locked) return { allowed: false, reason: 'locked' };
    if (state.compacting) return { allowed: false, reason: 'compacting' };
    if (state.worktreeBusy) return { allowed: false, reason: 'worktree-busy' };
    if (
      isSessionArchiveBlocked({
        locked: state.locked,
        status: state.status,
        dispatching: state.dispatching,
        undoing: state.undoing,
        compacting: state.compacting,
      })
    ) {
      return { allowed: false, reason: state.dispatching ? 'dispatching' : 'status-busy' };
    }
    return { allowed: true };
  }

  if (command === 'prompt') {
    if (state.compacting) return { allowed: false, reason: 'compacting' };
    if (state.archived) return { allowed: false, reason: 'archived' };
    if (state.worktreeBusy) return { allowed: false, reason: 'worktree-busy' };
    return { allowed: true };
  }

  if (command === 'compact') {
    if (state.compacting) return { allowed: false, reason: 'compacting' };
    if (state.archived) return { allowed: false, reason: 'archived' };
    if (state.worktreeBusy) return { allowed: false, reason: 'worktree-busy' };
    if (
      !canCompactSession({
        archived: state.archived,
        status: state.status,
        dispatching: state.dispatching,
        undoing: state.undoing,
        compacting: state.compacting,
      })
    ) {
      return { allowed: false, reason: state.dispatching ? 'dispatching' : 'status-busy' };
    }
    return { allowed: true };
  }

  if (command === 'undo') {
    if (state.archived) return { allowed: false, reason: 'archived' };
    if (state.compacting) return { allowed: false, reason: 'compacting' };
    if (state.worktreeBusy) return { allowed: false, reason: 'worktree-busy' };
    if (state.dispatching) return { allowed: false, reason: 'dispatching' };
    if (state.status === 'running' || state.status === 'awaiting') {
      return { allowed: false, reason: 'status-busy' };
    }
    return { allowed: true };
  }

  // command === 'worktreeOp' | 'worktreePlanBranch'
  if (state.compacting) return { allowed: false, reason: 'compacting' };
  if (state.worktreeBusy) return { allowed: false, reason: 'worktree-busy' };
  if (state.dispatching) return { allowed: false, reason: 'dispatching' };
  if (
    state.status === 'running' ||
    state.status === 'starting' ||
    (command === 'worktreeOp' && state.status === 'awaiting')
  ) {
    return { allowed: false, reason: 'status-busy' };
  }
  return { allowed: true };
}

/** 异步启动/重连/热切换落地窗口是否必须中止写回。 */
export function shouldAbortRuntimeStart(
  state: Pick<HostControlState, 'closing' | 'undoing'>,
  startGen: number,
  currentGen: number,
  startEpoch: number,
  currentEpoch: number,
): boolean {
  return state.closing || state.undoing || startGen !== currentGen || startEpoch !== currentEpoch;
}
