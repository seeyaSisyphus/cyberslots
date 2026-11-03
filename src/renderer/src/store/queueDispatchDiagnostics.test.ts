// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

import { rlog } from '../log/logger';
import {
  logQueueDispatchDecision,
  queueDispatchBlockReason,
  type QueueDispatchBlockReason,
  type QueueDispatchGet,
} from './queueDispatchDiagnostics';

function baseState(sessionId = 's') {
  return {
    sessions: [{ id: sessionId, status: 'idle', archived: false }],
    sending: {} as Record<string, boolean | undefined>,
    dispatching: {} as Record<string, boolean | undefined>,
    cancelling: {} as Record<string, boolean | undefined>,
    undoing: {} as Record<string, boolean | undefined>,
    turnRetry: {} as Record<string, { phase?: string } | undefined>,
    ui: {} as Record<string, { bgPending?: { alive: number; pending: number } } | undefined>,
  };
}

type TestState = ReturnType<typeof baseState>;

const getState = (st: TestState): QueueDispatchGet => () => st;

describe('queueDispatchBlockReason', () => {
  it('空闲会话允许派发', () => {
    expect(queueDispatchBlockReason(getState(baseState()), 's')).toBeNull();
  });

  const cases: Array<[string, (st: TestState) => void, QueueDispatchBlockReason]> = [
    ['missing-session', (st) => { st.sessions = []; }, 'missing-session'],
    ['running', (st) => { st.sessions[0]!.status = 'running'; }, 'status'],
    ['awaiting', (st) => { st.sessions[0]!.status = 'awaiting'; }, 'status'],
    ['starting', (st) => { st.sessions[0]!.status = 'starting'; }, 'status'],
    ['sending', (st) => { st.sending.s = true; }, 'sending'],
    ['dispatching', (st) => { st.dispatching.s = true; }, 'dispatching'],
    ['cancelling', (st) => { st.cancelling.s = true; }, 'cancelling'],
    ['undoing', (st) => { st.undoing.s = true; }, 'undoing'],
    ['turn-retry', (st) => { st.turnRetry.s = { phase: 'waiting' }; }, 'turn-retry'],
    ['turn-retry without phase', (st) => { st.turnRetry.s = {}; }, 'turn-retry'],
    ['background', (st) => { st.ui.s = { bgPending: { alive: 1, pending: 0 } }; }, 'background'],
  ];

  it.each(cases)('%s', (_name, mutate, expected) => {
    const st = baseState();
    mutate(st);
    expect(queueDispatchBlockReason(getState(st), 's')).toBe(expected);
  });
});

describe('logQueueDispatchDecision', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('记录阻断原因且相同状态去重，状态变化后重新记录', () => {
    const info = vi.spyOn(rlog, 'info').mockImplementation(() => undefined);
    const st = baseState('dedup');
    st.turnRetry.dedup = { phase: 'waiting' };
    const get = getState(st);
    const details = { queueLength: 1, steeringCount: 0, userStopped: false, noRetry: false };

    logQueueDispatchDecision(get, 'dedup', 'blocked', details, 'turn-retry');
    logQueueDispatchDecision(get, 'dedup', 'blocked', details, 'turn-retry');

    expect(info).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenLastCalledWith('chat', 'queue dispatch decision', expect.objectContaining({
      sessionId: 'dedup',
      outcome: 'blocked',
      blockedBy: 'turn-retry',
      retryActive: true,
      retryPhase: 'waiting',
      queueLength: 1,
    }));

    st.sending.dedup = true;
    logQueueDispatchDecision(get, 'dedup', 'blocked', details, 'turn-retry');
    expect(info).toHaveBeenCalledTimes(2);

    st.turnRetry = {};
    logQueueDispatchDecision(get, 'dedup', 'blocked', details, 'sending');
    expect(info).toHaveBeenCalledTimes(3);
    expect(info).toHaveBeenLastCalledWith('chat', 'queue dispatch decision', expect.objectContaining({
      blockedBy: 'sending',
      retryActive: false,
    }));
  });

  it('出队决策不去重，并清除此前的阻断签名', () => {
    const info = vi.spyOn(rlog, 'info').mockImplementation(() => undefined);
    const st = baseState('dispatch-reset');
    const get = getState(st);
    const details = { queueLength: 1, steeringCount: 0, userStopped: false, noRetry: false };

    logQueueDispatchDecision(get, 'dispatch-reset', 'blocked', details, 'sending');
    logQueueDispatchDecision(get, 'dispatch-reset', 'dispatch', details);
    logQueueDispatchDecision(get, 'dispatch-reset', 'blocked', details, 'sending');

    expect(info).toHaveBeenCalledTimes(3);
    expect(info.mock.calls.map((call) => call[2])).toEqual([
      expect.objectContaining({ outcome: 'blocked', blockedBy: 'sending' }),
      expect.objectContaining({ outcome: 'dispatch' }),
      expect.objectContaining({ outcome: 'blocked', blockedBy: 'sending' }),
    ]);
  });
});
