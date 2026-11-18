import { describe, expect, it } from 'vitest';
import {
  canCompactSession,
  isConversationBusy,
  isSessionArchiveBlocked,
  isSessionTurnActive,
} from './sessionActivity';

describe('sessionActivity', () => {
  it('distinguishes active turn states from idle/starting/closed/error', () => {
    expect(isSessionTurnActive('running')).toBe(true);
    expect(isSessionTurnActive('awaiting')).toBe(true);
    expect(isSessionTurnActive('starting')).toBe(false);
    expect(isSessionTurnActive('idle')).toBe(false);
    expect(isSessionTurnActive('closed')).toBe(false);
    expect(isSessionTurnActive('error')).toBe(false);

    expect(isConversationBusy('idle', true)).toBe(true);
    expect(isConversationBusy('starting', false)).toBe(false);
    expect(isConversationBusy('awaiting', false)).toBe(true);
  });

  it('blocks archiving across awaiting, starting, running, dispatching, raceActive, locked, undoing, compacting', () => {
    expect(isSessionArchiveBlocked({ status: 'idle' })).toBe(false);
    expect(isSessionArchiveBlocked({ status: 'closed' })).toBe(false);
    expect(isSessionArchiveBlocked({ status: 'error' })).toBe(false);
    expect(isSessionArchiveBlocked({ status: 'awaiting' })).toBe(true);
    expect(isSessionArchiveBlocked({ status: 'starting' })).toBe(true);
    expect(isSessionArchiveBlocked({ status: 'running' })).toBe(true);
    expect(isSessionArchiveBlocked({ status: 'idle', dispatching: true })).toBe(true);
    expect(isSessionArchiveBlocked({ status: 'idle', raceActive: true })).toBe(true);
    expect(isSessionArchiveBlocked({ status: 'idle', locked: true })).toBe(true);
    expect(isSessionArchiveBlocked({ status: 'idle', undoing: true })).toBe(true);
    expect(isSessionArchiveBlocked({ status: 'idle', compacting: true })).toBe(true);
  });

  it('allows compacting from idle/starting/closed/error but rejects active/archived/undoing/compacting', () => {
    expect(canCompactSession({ status: 'idle' })).toBe(true);
    expect(canCompactSession({ status: 'starting' })).toBe(true);
    expect(canCompactSession({ status: 'closed' })).toBe(true);
    expect(canCompactSession({ status: 'running' })).toBe(false);
    expect(canCompactSession({ status: 'awaiting' })).toBe(false);
    expect(canCompactSession({ status: 'idle', dispatching: true })).toBe(false);
    expect(canCompactSession({ status: 'idle', undoing: true })).toBe(false);
    expect(canCompactSession({ status: 'idle', compacting: true })).toBe(false);
    expect(canCompactSession({ status: 'idle', archived: true })).toBe(false);
  });
});
