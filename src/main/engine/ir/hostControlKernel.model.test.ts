import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import type { SessionStatus } from '@shared/types';
import {
  evaluateHostControlCommand,
  shouldAbortRuntimeStart,
  type HostControlCommand,
  type HostControlState,
} from './hostControlKernel';

const ALL_STATUSES: readonly SessionStatus[] = ['idle', 'starting', 'running', 'awaiting', 'error', 'closed'];
const ALL_COMMANDS: readonly HostControlCommand[] = [
  'startRuntime',
  'prompt',
  'undo',
  'compact',
  'archive',
  'worktreeOp',
  'close',
];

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

describe('HostControlKernel property & mutex invariants', () => {
  it('enforces mutual exclusion across arbitrary states and command sequences (250 runs)', () => {
    fc.assert(
      fc.property(arbState, fc.array(fc.constantFrom(...ALL_COMMANDS), { minLength: 1, maxLength: 12 }), (state, cmds) => {
        for (const cmd of cmds) {
          const decision = evaluateHostControlCommand(state, cmd);

          if (cmd === 'close') {
            expect(decision).toEqual({ allowed: true });
            continue;
          }
          if (state.closing) {
            expect(decision).toEqual({ allowed: false, reason: 'closing' });
            continue;
          }
          if (state.undoing) {
            expect(decision).toEqual({ allowed: false, reason: 'undoing' });
            expect(shouldAbortRuntimeStart(state, 1, 1, 1, 1)).toBe(true);
            continue;
          }
          if (cmd === 'startRuntime') {
            expect(decision).toEqual({ allowed: true });
            continue;
          }
          if (state.cancelling) {
            expect(decision).toEqual({ allowed: false, reason: 'cancelling' });
            continue;
          }
          if (state.compacting && (cmd === 'prompt' || cmd === 'compact' || cmd === 'undo' || cmd === 'archive' || cmd === 'worktreeOp')) {
            expect(decision.allowed).toBe(false);
          }
          if (cmd === 'archive' && state.status === 'awaiting') {
            expect(decision.allowed).toBe(false);
          }
          if (cmd === 'compact' && state.status === 'starting' && !state.archived && !state.compacting && !state.worktreeBusy && !state.dispatching) {
            expect(decision).toEqual({ allowed: true });
          }
        }
      }),
      { numRuns: 250 },
    );
  });

  it('returns exact reject reasons across all host commands', () => {
    const base: HostControlState = {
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
    expect(evaluateHostControlCommand({ ...base, cancelling: true }, 'prompt')).toEqual({ allowed: false, reason: 'cancelling' });
    expect(evaluateHostControlCommand({ ...base, compacting: true }, 'prompt')).toEqual({ allowed: false, reason: 'compacting' });
    expect(evaluateHostControlCommand({ ...base, archived: true }, 'prompt')).toEqual({ allowed: false, reason: 'archived' });
    expect(evaluateHostControlCommand({ ...base, worktreeBusy: true }, 'prompt')).toEqual({ allowed: false, reason: 'worktree-busy' });
    expect(evaluateHostControlCommand({ ...base, status: 'running' }, 'prompt')).toEqual({ allowed: true });

    expect(evaluateHostControlCommand({ ...base, locked: true }, 'archive')).toEqual({ allowed: false, reason: 'locked' });
    expect(evaluateHostControlCommand({ ...base, dispatching: true }, 'archive')).toEqual({ allowed: false, reason: 'dispatching' });
    expect(evaluateHostControlCommand({ ...base, status: 'awaiting' }, 'archive')).toEqual({ allowed: false, reason: 'status-busy' });

    expect(evaluateHostControlCommand({ ...base, status: 'running' }, 'undo')).toEqual({ allowed: false, reason: 'status-busy' });
    expect(evaluateHostControlCommand({ ...base, dispatching: true }, 'undo')).toEqual({ allowed: false, reason: 'dispatching' });
    expect(evaluateHostControlCommand({ ...base, status: 'starting' }, 'undo')).toEqual({ allowed: true });

    expect(evaluateHostControlCommand({ ...base, worktreeBusy: true }, 'worktreeOp')).toEqual({ allowed: false, reason: 'worktree-busy' });
    expect(evaluateHostControlCommand({ ...base, status: 'starting' }, 'worktreeOp')).toEqual({ allowed: false, reason: 'status-busy' });

    expect(evaluateHostControlCommand({ ...base, status: 'awaiting' }, 'compact')).toEqual({ allowed: false, reason: 'status-busy' });
    expect(evaluateHostControlCommand({ ...base, archived: true }, 'compact')).toEqual({ allowed: false, reason: 'archived' });
  });

  it('aborts in-flight runtime start on closing, undoing, gen mismatch, or epoch mismatch and re-enables prompt after undo completes', () => {
    expect(shouldAbortRuntimeStart({ closing: false, undoing: true }, 1, 1, 1, 1)).toBe(true);
    expect(shouldAbortRuntimeStart({ closing: true, undoing: false }, 1, 1, 1, 1)).toBe(true);
    expect(shouldAbortRuntimeStart({ closing: false, undoing: false }, 1, 2, 1, 1)).toBe(true);
    expect(shouldAbortRuntimeStart({ closing: false, undoing: false }, 1, 1, 1, 2)).toBe(true);
    expect(shouldAbortRuntimeStart({ closing: false, undoing: false }, 1, 1, 1, 1)).toBe(false);

    const idleRecovered: HostControlState = {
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
    expect(evaluateHostControlCommand(idleRecovered, 'startRuntime')).toEqual({ allowed: true });
    expect(evaluateHostControlCommand(idleRecovered, 'prompt')).toEqual({ allowed: true });
  });
});
