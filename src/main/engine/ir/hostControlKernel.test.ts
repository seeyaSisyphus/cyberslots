import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import type { SessionStatus } from '@shared/types';
import {
  evaluateHostControlCommand,
  type HostControlState,
} from './hostControlKernel';

const BASE_STATE: HostControlState = {
  status: 'idle',
  closing: false,
  undoing: false,
  compacting: false,
  dispatching: false,
  worktreeBusy: false,
  archived: false,
  locked: false,
  cancelling: false,
};

const ALL_STATUSES: readonly SessionStatus[] = ['idle', 'starting', 'running', 'awaiting', 'error', 'closed'];

const arbState: fc.Arbitrary<HostControlState> = fc.record({
  status: fc.constantFrom(...ALL_STATUSES),
  closing: fc.boolean(),
  undoing: fc.boolean(),
  compacting: fc.boolean(),
  dispatching: fc.boolean(),
  worktreeBusy: fc.boolean(),
  archived: fc.boolean(),
  locked: fc.boolean(),
  cancelling: fc.boolean(),
});

describe('hostControlKernel worktreePlanBranch', () => {
  it('allows status === awaiting (zero-interruption plan branching) while worktreeOp rejects it', () => {
    const awaitingState: HostControlState = { ...BASE_STATE, status: 'awaiting' };
    expect(evaluateHostControlCommand(awaitingState, 'worktreePlanBranch')).toEqual({ allowed: true });
    expect(evaluateHostControlCommand(awaitingState, 'worktreeOp')).toEqual({
      allowed: false,
      reason: 'status-busy',
    });
  });

  it('rejects running, starting, and all mutex guards identically to worktreeOp', () => {
    expect(evaluateHostControlCommand({ ...BASE_STATE, status: 'running' }, 'worktreePlanBranch')).toEqual({
      allowed: false,
      reason: 'status-busy',
    });
    expect(evaluateHostControlCommand({ ...BASE_STATE, status: 'starting' }, 'worktreePlanBranch')).toEqual({
      allowed: false,
      reason: 'status-busy',
    });

    const awaitingBase: HostControlState = { ...BASE_STATE, status: 'awaiting' };
    expect(evaluateHostControlCommand({ ...awaitingBase, closing: true }, 'worktreePlanBranch')).toEqual({
      allowed: false,
      reason: 'closing',
    });
    expect(evaluateHostControlCommand({ ...awaitingBase, undoing: true }, 'worktreePlanBranch')).toEqual({
      allowed: false,
      reason: 'undoing',
    });
    expect(evaluateHostControlCommand({ ...awaitingBase, cancelling: true }, 'worktreePlanBranch')).toEqual({
      allowed: false,
      reason: 'cancelling',
    });
    expect(evaluateHostControlCommand({ ...awaitingBase, compacting: true }, 'worktreePlanBranch')).toEqual({
      allowed: false,
      reason: 'compacting',
    });
    expect(evaluateHostControlCommand({ ...awaitingBase, worktreeBusy: true }, 'worktreePlanBranch')).toEqual({
      allowed: false,
      reason: 'worktree-busy',
    });
    expect(evaluateHostControlCommand({ ...awaitingBase, dispatching: true }, 'worktreePlanBranch')).toEqual({
      allowed: false,
      reason: 'dispatching',
    });
  });

  it('matches worktreeOp across every status except awaiting (property)', () => {
    fc.assert(
      fc.property(arbState, (state) => {
        const planDecision = evaluateHostControlCommand(state, 'worktreePlanBranch');
        const opDecision = evaluateHostControlCommand(state, 'worktreeOp');
        if (state.status !== 'awaiting') {
          expect(planDecision).toEqual(opDecision);
          return;
        }
        const blockedByMutex =
          state.closing ||
          state.undoing ||
          state.cancelling ||
          state.compacting ||
          state.worktreeBusy ||
          state.dispatching;
        if (blockedByMutex) {
          expect(planDecision).toEqual(opDecision);
        } else {
          expect(planDecision).toEqual({ allowed: true });
          expect(opDecision).toEqual({ allowed: false, reason: 'status-busy' });
        }
      }),
      { numRuns: 200 },
    );
  });
});
