import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  canCompactSession,
  collectHostRaceActiveAt,
  encodeHostRaceStatusSignature,
  encodeHostSidechatStatusSignature,
  indexRacesByHost,
  isConversationBusy,
  isSessionArchiveBlocked,
  isSessionTurnActive,
  isSessionUnreadVisible,
  mobileRaceHintForSession,
  NO_HOST_RACE,
  NO_HOST_SIDECHAT,
  parseHostRaceStatusSignature,
  parseHostSidechatStatusSignature,
  raceHostSignals,
  resolveSessionActivity,
  summarizeHostRaces,
  summarizeHostSidechats,
  type HostRaceSummary,
  type HostRaceViewModel,
  type SessionActivityInput,
  type SessionActivitySnapshot,
} from './sessionActivity';
import type { RaceGroup } from './race';
import { effectiveSessionRank, SESSION_STATUS_RANK } from './sessionFamily';
import type { SessionStatus } from './types';

const STATUSES = ['starting', 'idle', 'running', 'awaiting', 'error', 'closed'] as const satisfies readonly SessionStatus[];

function activity(
  status: SessionStatus,
  overrides: Omit<SessionActivityInput, 'status'> = {},
): SessionActivitySnapshot {
  return resolveSessionActivity({ status, ...overrides });
}

function race(overrides: Partial<HostRaceViewModel> & Pick<HostRaceViewModel, 'id'>): HostRaceViewModel {
  const base: HostRaceViewModel = {
    id: overrides.id,
    parentSessionId: 'host',
    stage: 'building',
    interrupted: false,
    awaitingDecision: false,
    awaitingFinalize: false,
    activeAt: 100,
    updatedAt: 100,
  };
  return Object.assign(base, overrides);
}

function hostSummary(overrides: Partial<HostRaceSummary> = {}): HostRaceSummary {
  const base: HostRaceSummary = {
    hasRace: true,
    hasAwaiting: false,
    hasRunning: false,
    hasInterrupted: false,
    active: false,
    phase: null,
    latestId: null,
    latestActive: false,
  };
  return Object.assign(base, overrides);
}

const raceRunning = summarizeHostRaces([race({ id: 'r-running', stage: 'building' })]);
const raceJudgingInitial = summarizeHostRaces([race({ id: 'r-judging', stage: 'judging' })]);
const raceAwaitingDecision = summarizeHostRaces([
  race({ id: 'r-decide', stage: 'judging', awaitingDecision: true }),
]);
const raceAwaitingFinalize = summarizeHostRaces([
  race({ id: 'r-final', stage: 'judging', awaitingFinalize: true }),
]);
const raceInterrupted = summarizeHostRaces([
  race({ id: 'r-interrupted', stage: 'building', interrupted: true }),
]);
const raceDone = summarizeHostRaces([race({ id: 'r-done', stage: 'done', awaitingDecision: true })]);
const raceConfig = summarizeHostRaces([race({ id: 'r-config', stage: 'config' })]);
const raceAwaitingAndRunning = summarizeHostRaces([
  race({ id: 'r-await', stage: 'judging', awaitingDecision: true }),
  race({ id: 'r-run', stage: 'building' }),
]);
const raceInterruptedAndRunning = summarizeHostRaces([
  race({ id: 'r-stop', stage: 'building', interrupted: true }),
  race({ id: 'r-run', stage: 'building' }),
]);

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
    expect(isSessionArchiveBlocked({ status: 'idle', sidechatActive: true })).toBe(true);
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

describe('host race summary', () => {
  it('returns a frozen stable empty summary without races', () => {
    expect(summarizeHostRaces(undefined)).toBe(NO_HOST_RACE);
    expect(summarizeHostRaces([])).toBe(NO_HOST_RACE);
    expect(summarizeHostRaces([race({ id: 'orphan', parentSessionId: undefined })])).not.toBe(NO_HOST_RACE);
    expect(Object.isFrozen(NO_HOST_RACE)).toBe(true);
    expect(NO_HOST_RACE).toEqual({
      hasRace: false,
      hasAwaiting: false,
      hasRunning: false,
      hasInterrupted: false,
      active: false,
      phase: null,
      latestId: null,
      latestActive: false,
    });
  });

  it('classifies non-terminal races into awaiting/running and interrupted into its own phase', () => {
    expect(raceRunning).toMatchObject({
      hasRace: true,
      hasRunning: true,
      hasAwaiting: false,
      hasInterrupted: false,
      active: true,
      phase: 'running',
      latestId: 'r-running',
      latestActive: true,
    });
    expect(raceJudgingInitial).toMatchObject({ hasRunning: true, hasAwaiting: false, phase: 'running' });
    expect(raceAwaitingDecision).toMatchObject({ hasAwaiting: true, hasRunning: false, phase: 'awaiting' });
    expect(raceAwaitingFinalize).toMatchObject({ hasAwaiting: true, hasRunning: false, phase: 'awaiting' });
    expect(raceInterrupted).toMatchObject({
      hasInterrupted: true,
      hasAwaiting: false,
      hasRunning: false,
      active: false,
      phase: 'interrupted',
      latestActive: true,
    });
  });

  it('keeps config/done out of the orthogonal work bits but still exposes latest*', () => {
    expect(raceDone).toMatchObject({
      hasRace: true,
      hasAwaiting: false,
      hasRunning: false,
      hasInterrupted: false,
      active: false,
      phase: null,
      latestId: 'r-done',
      latestActive: false,
    });
    expect(raceConfig).toMatchObject({
      hasRace: true,
      phase: null,
      latestId: 'r-config',
      latestActive: false,
    });
    expect(summarizeHostRaces([
      race({ id: 'r-done-later', stage: 'done', updatedAt: 500 }),
      race({ id: 'r-running-older', stage: 'building', updatedAt: 100 }),
    ])).toMatchObject({ latestId: 'r-done-later', latestActive: false, hasRunning: true, phase: 'running' });
  });

  it('keeps awaiting and running bits simultaneously with awaiting phase priority', () => {
    expect(raceAwaitingAndRunning).toMatchObject({
      hasAwaiting: true,
      hasRunning: true,
      active: true,
      phase: 'awaiting',
    });
    expect(raceInterruptedAndRunning).toMatchObject({
      hasInterrupted: true,
      hasRunning: true,
      hasAwaiting: false,
      active: true,
      phase: 'running',
    });
    expect(summarizeHostRaces([
      race({ id: 'r-stop', stage: 'building', interrupted: true }),
      race({ id: 'r-await', stage: 'judging', awaitingDecision: true }),
    ])).toMatchObject({ hasInterrupted: true, hasAwaiting: true, phase: 'awaiting' });
  });

  it('indexes races by host for arrays and records, skipping races without a host', () => {
    const list = [
      race({ id: 'a', parentSessionId: 'h1', updatedAt: 10 }),
      race({ id: 'b', parentSessionId: 'h2', updatedAt: 20 }),
      race({ id: 'c', parentSessionId: 'h1', updatedAt: 30 }),
      race({ id: 'd', parentSessionId: undefined, updatedAt: 40 }),
    ];
    const fromArray = indexRacesByHost(list);
    expect([...fromArray.keys()]).toEqual(['h1', 'h2']);
    expect(fromArray.get('h1')?.map((r) => r.id)).toEqual(['a', 'c']);
    expect(fromArray.get('h2')?.map((r) => r.id)).toEqual(['b']);
    expect(indexRacesByHost(undefined).size).toBe(0);

    const record = { a: list[0]!, b: list[1]!, c: list[2]! };
    expect(indexRacesByHost(record).get('h1')?.map((r) => r.id)).toEqual(['a', 'c']);
  });

  it('collects host activeAt as max(activeAt ?? updatedAt) including terminal races', () => {
    const activeAt = collectHostRaceActiveAt([
      race({ id: 'a', parentSessionId: 'h1', activeAt: 500, updatedAt: 100 }),
      race({ id: 'b', parentSessionId: 'h1', activeAt: undefined, updatedAt: 900 }),
      race({ id: 'c', parentSessionId: 'h2', activeAt: 300, updatedAt: 300 }),
      race({ id: 'd', parentSessionId: 'h2', activeAt: undefined, updatedAt: 700, stage: 'done' }),
      race({ id: 'e', parentSessionId: undefined, activeAt: 9999, updatedAt: 9999 }),
    ]);
    expect(activeAt.get('h1')).toBe(900);
    expect(activeAt.get('h2')).toBe(700);
    expect(activeAt.has('host')).toBe(false);
    expect(collectHostRaceActiveAt(undefined).size).toBe(0);
  });
});

describe('resolveSessionActivity', () => {
  it('resolves the six own statuses without external activity', () => {
    const expectations: Record<SessionStatus, Partial<SessionActivitySnapshot>> = {
      starting: {
        conversationRunning: false,
        ownBlocking: false,
        isRunning: false,
        isAwaiting: false,
        isError: false,
        isInterrupted: false,
        displayPhase: 'starting',
        source: null,
        rank: SESSION_STATUS_RANK.starting,
        archiveBlocked: true,
      },
      idle: {
        conversationRunning: false,
        isRunning: false,
        isAwaiting: false,
        isError: false,
        isInterrupted: false,
        displayPhase: 'idle',
        source: null,
        rank: SESSION_STATUS_RANK.idle,
        archiveBlocked: false,
      },
      running: {
        conversationRunning: true,
        isRunning: true,
        isAwaiting: false,
        isError: false,
        isInterrupted: false,
        displayPhase: 'running',
        source: 'turn',
        rank: SESSION_STATUS_RANK.running,
        archiveBlocked: true,
      },
      awaiting: {
        conversationRunning: false,
        ownBlocking: true,
        isRunning: false,
        isAwaiting: true,
        isError: false,
        isInterrupted: false,
        displayPhase: 'awaiting',
        source: 'turn',
        rank: SESSION_STATUS_RANK.awaiting,
        archiveBlocked: true,
      },
      error: {
        conversationRunning: false,
        ownBlocking: true,
        isRunning: false,
        isAwaiting: false,
        isError: true,
        isInterrupted: false,
        displayPhase: 'error',
        source: null,
        rank: SESSION_STATUS_RANK.error,
        archiveBlocked: false,
      },
      closed: {
        conversationRunning: false,
        isRunning: false,
        isAwaiting: false,
        isError: false,
        isInterrupted: false,
        displayPhase: 'idle',
        source: null,
        rank: SESSION_STATUS_RANK.closed,
        archiveBlocked: false,
      },
    };
    for (const status of STATUSES) {
      expect(activity(status)).toMatchObject(expectations[status]);
    }
    for (const status of STATUSES) expect(activity(status).inFlight).toBe(false);
  });

  it('covers the full status × in-flight × background × host-race matrix', () => {
    const inFlightModes = [
      { label: 'no in-flight', input: {}, inFlight: false },
      { label: 'sending', input: { sending: true }, inFlight: true },
      { label: 'dispatching', input: { dispatching: true }, inFlight: true },
    ] as const;
    const backgroundModes = [
      { label: 'no background', input: {}, active: false },
      { label: 'background', input: { bg: { alive: 1, pending: 0 } }, active: true },
    ] as const;
    const raceModes = [
      { label: 'no race', race: undefined, hasAwaiting: false, hasRunning: false, hasInterrupted: false },
      { label: 'race running', race: raceRunning, hasAwaiting: false, hasRunning: true, hasInterrupted: false },
      { label: 'race judging initial', race: raceJudgingInitial, hasAwaiting: false, hasRunning: true, hasInterrupted: false },
      { label: 'race awaiting decision', race: raceAwaitingDecision, hasAwaiting: true, hasRunning: false, hasInterrupted: false },
      { label: 'race awaiting finalize', race: raceAwaitingFinalize, hasAwaiting: true, hasRunning: false, hasInterrupted: false },
      { label: 'race interrupted', race: raceInterrupted, hasAwaiting: false, hasRunning: false, hasInterrupted: true },
      { label: 'race done', race: raceDone, hasAwaiting: false, hasRunning: false, hasInterrupted: false },
      { label: 'race config', race: raceConfig, hasAwaiting: false, hasRunning: false, hasInterrupted: false },
      { label: 'race awaiting+running', race: raceAwaitingAndRunning, hasAwaiting: true, hasRunning: true, hasInterrupted: false },
      { label: 'race interrupted+running', race: raceInterruptedAndRunning, hasAwaiting: false, hasRunning: true, hasInterrupted: true },
    ] as const;

    for (const status of STATUSES) {
      for (const inFlightMode of inFlightModes) {
        for (const backgroundMode of backgroundModes) {
          for (const raceMode of raceModes) {
            const label = `${status} / ${inFlightMode.label} / ${backgroundMode.label} / ${raceMode.label}`;
            const conversationRunning = status === 'running' || inFlightMode.inFlight;
            const bgRunning =
              !conversationRunning &&
              backgroundMode.active &&
              (status === 'idle' || status === 'closed' || status === 'starting');
            const ownBlocking = status === 'awaiting' || status === 'error';
            const isRunning =
              conversationRunning || (!ownBlocking && (bgRunning || raceMode.hasRunning));
            const isAwaiting =
              status === 'awaiting' || (!conversationRunning && !ownBlocking && raceMode.hasAwaiting);
            const isInterrupted =
              !conversationRunning &&
              !ownBlocking &&
              !raceMode.hasAwaiting &&
              !raceMode.hasRunning &&
              !bgRunning &&
              raceMode.hasInterrupted;
            const displayPhase: SessionActivitySnapshot['displayPhase'] = conversationRunning
              ? 'running'
              : status === 'awaiting'
                ? 'awaiting'
                : status === 'error'
                  ? 'error'
                  : raceMode.hasAwaiting
                    ? 'awaiting'
                    : raceMode.hasRunning
                      ? 'running'
                      : bgRunning
                        ? 'running'
                        : isInterrupted
                          ? 'interrupted'
                          : status === 'starting'
                            ? 'starting'
                            : 'idle';
            const source: SessionActivitySnapshot['source'] =
              displayPhase === 'running'
                ? inFlightMode.inFlight
                  ? 'dispatch'
                  : status === 'running'
                    ? 'turn'
                    : raceMode.hasRunning
                      ? 'race'
                      : bgRunning
                        ? 'background'
                        : null
                : displayPhase === 'awaiting'
                  ? status === 'awaiting'
                    ? 'turn'
                    : raceMode.hasAwaiting
                      ? 'race'
                      : null
                  : null;
            const raceActive = raceMode.hasAwaiting || raceMode.hasRunning;
            const expected: SessionActivitySnapshot = {
              inFlight: inFlightMode.inFlight,
              conversationRunning,
              bgRunning,
              ownBlocking,
              isRunning,
              isAwaiting,
              isError: status === 'error',
              isInterrupted,
              displayPhase,
              source,
              rank: effectiveSessionRank(status, {
                dispatching: inFlightMode.inFlight,
                bgRunning,
                raceHint: raceMode.hasRunning ? 'running' : raceMode.hasAwaiting ? 'awaiting' : undefined,
              }),
              raceActive,
              sidechatActive: false,
              sidechatUnread: false,
              archiveBlocked: isSessionArchiveBlocked({
                status,
                dispatching: inFlightMode.inFlight,
                raceActive,
              }),
            };
            const snapshot = resolveSessionActivity({
              status,
              ...inFlightMode.input,
              ...backgroundMode.input,
              hostRace: raceMode.race,
            });
            expect(snapshot, label).toEqual(expected);
          }
        }
      }
    }
  });

  it('treats sending/dispatching as conversation running with dispatch as the main source', () => {
    expect(activity('idle', { sending: true })).toMatchObject({
      inFlight: true,
      conversationRunning: true,
      isRunning: true,
      displayPhase: 'running',
      source: 'dispatch',
      rank: SESSION_STATUS_RANK.running,
      archiveBlocked: true,
    });
    expect(activity('closed', { dispatching: true })).toMatchObject({
      inFlight: true,
      conversationRunning: true,
      displayPhase: 'running',
      source: 'dispatch',
    });
    expect(activity('starting', { sending: true })).toMatchObject({
      displayPhase: 'running',
      source: 'dispatch',
      rank: SESSION_STATUS_RANK.running,
    });
    expect(activity('running', { sending: true })).toMatchObject({
      source: 'dispatch',
      rank: SESSION_STATUS_RANK.running,
    });
    expect(activity('awaiting', { dispatching: true })).toMatchObject({
      conversationRunning: true,
      isAwaiting: true,
      isRunning: true,
      displayPhase: 'running',
      source: 'dispatch',
      rank: SESSION_STATUS_RANK.running,
      archiveBlocked: true,
    });
    expect(activity('error', { sending: true })).toMatchObject({
      conversationRunning: true,
      isRunning: true,
      isError: true,
      displayPhase: 'running',
      source: 'dispatch',
      rank: SESSION_STATUS_RANK.running,
    });
  });

  it('treats real background work as running for idle/closed/starting, not for own-blocking states', () => {
    expect(activity('starting')).toMatchObject({ bgRunning: false, isRunning: false, displayPhase: 'starting' });
    expect(activity('starting', { bg: { alive: 1, pending: 0 } })).toMatchObject({
      bgRunning: true,
      isRunning: true,
      displayPhase: 'running',
      source: 'background',
      rank: SESSION_STATUS_RANK.running,
    });
    expect(activity('starting', { bgActive: true })).toMatchObject({
      bgRunning: true,
      isRunning: true,
      displayPhase: 'running',
      source: 'background',
    });
    expect(activity('idle', { backgroundTasks: [{ status: 'running' }] })).toMatchObject({
      bgRunning: true,
      isRunning: true,
      displayPhase: 'running',
      source: 'background',
    });
    expect(activity('closed', { bg: { alive: 0, pending: 2 } })).toMatchObject({
      bgRunning: true,
      isRunning: true,
      displayPhase: 'running',
      source: 'background',
      archiveBlocked: false,
    });
    expect(activity('idle', { backgroundTasks: [{ status: 'completed' }] })).toMatchObject({
      bgRunning: false,
      isRunning: false,
      displayPhase: 'idle',
    });
    expect(activity('idle', { bgActive: true, backgroundTasks: [{ status: 'completed' }] })).toMatchObject({
      bgRunning: true,
      isRunning: true,
    });
    expect(activity('idle', { bgActive: false, backgroundTasks: [{ status: 'running' }] })).toMatchObject({
      bgRunning: true,
      isRunning: true,
    });
    expect(activity('starting', { sending: true, bg: { alive: 1, pending: 0 } })).toMatchObject({
      inFlight: true,
      bgRunning: false,
      conversationRunning: true,
      displayPhase: 'running',
      source: 'dispatch',
    });
    for (const status of ['running', 'awaiting', 'error'] as const) {
      expect(activity(status, { bg: { alive: 1, pending: 1 } }).bgRunning).toBe(false);
    }
    expect(activity('awaiting', { bg: { alive: 1, pending: 1 } })).toMatchObject({
      displayPhase: 'awaiting',
      isAwaiting: true,
    });
    expect(activity('error', { bg: { alive: 1, pending: 1 } })).toMatchObject({
      displayPhase: 'error',
      isError: true,
      isRunning: false,
    });
  });

  it('maps host race running/judging/awaiting/finalize/interrupted/done/config for an idle host', () => {
    const cases: Array<[string, HostRaceSummary, Partial<SessionActivitySnapshot>]> = [
      [
        'running',
        raceRunning,
        {
          isRunning: true,
          isAwaiting: false,
          isInterrupted: false,
          displayPhase: 'running',
          source: 'race',
          rank: SESSION_STATUS_RANK.running,
          raceActive: true,
          archiveBlocked: true,
        },
      ],
      [
        'judging initial review',
        raceJudgingInitial,
        {
          isRunning: true,
          isAwaiting: false,
          displayPhase: 'running',
          source: 'race',
          rank: SESSION_STATUS_RANK.running,
          raceActive: true,
          archiveBlocked: true,
        },
      ],
      [
        'judging awaiting decision',
        raceAwaitingDecision,
        {
          isRunning: false,
          isAwaiting: true,
          displayPhase: 'awaiting',
          source: 'race',
          rank: SESSION_STATUS_RANK.awaiting,
          raceActive: true,
          archiveBlocked: true,
        },
      ],
      [
        'judging awaiting finalize',
        raceAwaitingFinalize,
        {
          isRunning: false,
          isAwaiting: true,
          displayPhase: 'awaiting',
          source: 'race',
          rank: SESSION_STATUS_RANK.awaiting,
          raceActive: true,
          archiveBlocked: true,
        },
      ],
      [
        'interrupted',
        raceInterrupted,
        {
          isRunning: false,
          isAwaiting: false,
          isInterrupted: true,
          displayPhase: 'interrupted',
          source: null,
          rank: SESSION_STATUS_RANK.idle,
          raceActive: false,
          archiveBlocked: false,
        },
      ],
      [
        'done',
        raceDone,
        {
          isRunning: false,
          isAwaiting: false,
          isInterrupted: false,
          displayPhase: 'idle',
          source: null,
          rank: SESSION_STATUS_RANK.idle,
          raceActive: false,
          archiveBlocked: false,
        },
      ],
      [
        'config',
        raceConfig,
        {
          isRunning: false,
          isAwaiting: false,
          displayPhase: 'idle',
          source: null,
          rank: SESSION_STATUS_RANK.idle,
          raceActive: false,
          archiveBlocked: false,
        },
      ],
    ];
    for (const [label, hostRace, expected] of cases) {
      expect(activity('idle', { hostRace }), label).toMatchObject(expected);
    }
  });

  it('keeps both awaiting and running facts when the same host has multiple races', () => {
    expect(activity('idle', { hostRace: raceAwaitingAndRunning })).toMatchObject({
      isRunning: true,
      isAwaiting: true,
      displayPhase: 'awaiting',
      source: 'race',
      rank: SESSION_STATUS_RANK.running,
      raceActive: true,
      archiveBlocked: true,
    });
    expect(activity('idle', { hostRace: raceInterruptedAndRunning })).toMatchObject({
      isRunning: true,
      isInterrupted: false,
      displayPhase: 'running',
      source: 'race',
      rank: SESSION_STATUS_RANK.running,
      raceActive: true,
      archiveBlocked: true,
    });
  });

  it('keeps own turn/awaiting/error precedence over host race signals', () => {
    expect(activity('running', { hostRace: raceAwaitingDecision })).toMatchObject({
      displayPhase: 'running',
      source: 'turn',
      isAwaiting: false,
      rank: SESSION_STATUS_RANK.running,
    });
    expect(activity('awaiting', { hostRace: raceRunning })).toMatchObject({
      displayPhase: 'awaiting',
      source: 'turn',
      isRunning: false,
      isAwaiting: true,
      rank: SESSION_STATUS_RANK.awaiting,
    });
    expect(activity('error', { hostRace: raceRunning })).toMatchObject({
      displayPhase: 'error',
      source: null,
      isError: true,
      isRunning: false,
      rank: SESSION_STATUS_RANK.error,
      archiveBlocked: true,
    });
  });

  it('lifts idle/starting/closed hosts into the host race phase', () => {
    expect(activity('starting', { hostRace: raceRunning })).toMatchObject({
      displayPhase: 'running',
      source: 'race',
      isRunning: true,
      rank: SESSION_STATUS_RANK.running,
      archiveBlocked: true,
    });
    expect(activity('closed', { hostRace: raceAwaitingDecision })).toMatchObject({
      displayPhase: 'awaiting',
      source: 'race',
      isAwaiting: true,
      rank: SESSION_STATUS_RANK.awaiting,
      archiveBlocked: true,
    });
  });

  it('only reports interrupted when no own blocking, background, or host work exists', () => {
    expect(activity('idle', { interrupted: true })).toMatchObject({
      isInterrupted: true,
      displayPhase: 'interrupted',
      source: null,
      rank: SESSION_STATUS_RANK.idle,
      archiveBlocked: false,
    });
    expect(activity('idle', { hostRace: raceInterrupted })).toMatchObject({
      isInterrupted: true,
      displayPhase: 'interrupted',
      source: null,
    });
    expect(activity('starting', { interrupted: true })).toMatchObject({
      isInterrupted: true,
      displayPhase: 'interrupted',
      archiveBlocked: true,
    });
    expect(activity('idle', { interrupted: true, hostRace: raceRunning })).toMatchObject({
      isInterrupted: false,
      displayPhase: 'running',
      source: 'race',
    });
    expect(activity('idle', { interrupted: true, hostRace: raceAwaitingDecision })).toMatchObject({
      isInterrupted: false,
      displayPhase: 'awaiting',
      source: 'race',
    });
    expect(activity('idle', { interrupted: true, bg: { alive: 1, pending: 0 } })).toMatchObject({
      isInterrupted: false,
      displayPhase: 'running',
      source: 'background',
    });
    expect(activity('idle', { interrupted: true, hostRace: raceDone })).toMatchObject({
      isInterrupted: true,
      displayPhase: 'interrupted',
    });
    expect(activity('running', { interrupted: true })).toMatchObject({
      isInterrupted: false,
      displayPhase: 'running',
      source: 'turn',
    });
    expect(activity('awaiting', { interrupted: true })).toMatchObject({
      isInterrupted: false,
      displayPhase: 'awaiting',
    });
    expect(activity('error', { interrupted: true })).toMatchObject({
      isInterrupted: false,
      displayPhase: 'error',
    });
  });

  it('derives rank from effectiveSessionRank with the same in-flight/background/race signals', () => {
    const cases: Array<{
      label: string;
      status: SessionStatus;
      input: Omit<SessionActivityInput, 'status'>;
      signals: Parameters<typeof effectiveSessionRank>[1];
      rank: number;
    }> = [
      { label: 'idle', status: 'idle', input: {}, signals: {}, rank: SESSION_STATUS_RANK.idle },
      { label: 'starting', status: 'starting', input: {}, signals: {}, rank: SESSION_STATUS_RANK.starting },
      { label: 'sending', status: 'idle', input: { sending: true }, signals: { dispatching: true }, rank: SESSION_STATUS_RANK.running },
      { label: 'background', status: 'idle', input: { bg: { alive: 1, pending: 0 } }, signals: { bgRunning: true }, rank: SESSION_STATUS_RANK.running },
      { label: 'starting background', status: 'starting', input: { bgActive: true }, signals: { bgRunning: true }, rank: SESSION_STATUS_RANK.running },
      { label: 'race running', status: 'idle', input: { hostRace: raceRunning }, signals: { raceHint: 'running' }, rank: SESSION_STATUS_RANK.running },
      { label: 'race awaiting', status: 'idle', input: { hostRace: raceAwaitingDecision }, signals: { raceHint: 'awaiting' }, rank: SESSION_STATUS_RANK.awaiting },
      { label: 'race awaiting+running', status: 'idle', input: { hostRace: raceAwaitingAndRunning }, signals: { raceHint: 'running' }, rank: SESSION_STATUS_RANK.running },
      { label: 'error owns rank', status: 'error', input: { hostRace: raceRunning }, signals: { raceHint: 'running' }, rank: SESSION_STATUS_RANK.error },
      { label: 'awaiting owns rank', status: 'awaiting', input: { hostRace: raceRunning }, signals: { raceHint: 'running' }, rank: SESSION_STATUS_RANK.awaiting },
      { label: 'running owns rank', status: 'running', input: { hostRace: raceAwaitingDecision }, signals: { raceHint: 'awaiting' }, rank: SESSION_STATUS_RANK.running },
      { label: 'closed race awaiting', status: 'closed', input: { hostRace: raceAwaitingDecision }, signals: { raceHint: 'awaiting' }, rank: SESSION_STATUS_RANK.awaiting },
    ];
    for (const { label, status, input, signals, rank } of cases) {
      const snapshot = activity(status, input);
      expect(snapshot.rank, label).toBe(rank);
      expect(snapshot.rank, label).toBe(effectiveSessionRank(status, signals));
    }
  });

  it('delegates archive gating with locked/undoing/compacting/raceActive/in-flight', () => {
    expect(activity('idle').archiveBlocked).toBe(false);
    expect(activity('closed').archiveBlocked).toBe(false);
    expect(activity('error').archiveBlocked).toBe(false);
    expect(activity('idle', { locked: true }).archiveBlocked).toBe(true);
    expect(activity('idle', { undoing: true }).archiveBlocked).toBe(true);
    expect(activity('idle', { compacting: true }).archiveBlocked).toBe(true);
    expect(activity('idle', { sending: true }).archiveBlocked).toBe(true);
    expect(activity('idle', { dispatching: true }).archiveBlocked).toBe(true);
    expect(activity('starting').archiveBlocked).toBe(true);
    expect(activity('running').archiveBlocked).toBe(true);
    expect(activity('awaiting').archiveBlocked).toBe(true);
    expect(activity('idle', { hostRace: raceRunning }).archiveBlocked).toBe(true);
    expect(activity('idle', { hostRace: raceAwaitingDecision }).archiveBlocked).toBe(true);
    expect(activity('idle', { hostRace: raceInterrupted }).archiveBlocked).toBe(false);
    expect(activity('idle', { hostRace: raceDone }).archiveBlocked).toBe(false);
  });
});

describe('host race status signature', () => {
  it('encodes hosts in stable sorted order across map/record/insertion orders', () => {
    const hostA = hostSummary({ phase: 'awaiting', hasAwaiting: true, active: true, latestId: 'r1', latestActive: true });
    const hostB = hostSummary({ phase: 'running', hasRunning: true, active: true, latestId: 'r2', latestActive: true });
    const map = new Map<string, HostRaceSummary>([
      ['host-b', hostB],
      ['host-a', hostA],
    ]);
    const reverse = new Map<string, HostRaceSummary>([
      ['host-a', hostA],
      ['host-b', hostB],
    ]);
    const record = { 'host-b': hostB, 'host-a': hostA };
    expect(encodeHostRaceStatusSignature(map)).toBe(encodeHostRaceStatusSignature(reverse));
    expect(encodeHostRaceStatusSignature(map)).toBe(encodeHostRaceStatusSignature(record));
    expect(encodeHostRaceStatusSignature(new Map())).toBe('[]');
  });

  it('changes when latestId switches races even if every other bit is equal', () => {
    const older = summarizeHostRaces([
      race({ id: 'race-1', stage: 'done', updatedAt: 100 }),
      race({ id: 'race-2', stage: 'done', updatedAt: 200 }),
    ]);
    const newer = summarizeHostRaces([
      race({ id: 'race-1', stage: 'done', updatedAt: 300 }),
      race({ id: 'race-2', stage: 'done', updatedAt: 200 }),
    ]);
    expect(older.latestId).toBe('race-2');
    expect(newer.latestId).toBe('race-1');
    expect(encodeHostRaceStatusSignature(new Map([['host', older]]))).not.toBe(
      encodeHostRaceStatusSignature(new Map([['host', newer]])),
    );
  });

  it('ignores high-frequency fields such as activity/elapsedMs/updatedAt/activeAt/seq', () => {
    const base = hostSummary({ phase: 'running', hasRunning: true, active: true, latestId: 'r1', latestActive: true });
    type NoisySummary = HostRaceSummary & {
      activity: string;
      elapsedMs: number;
      updatedAt: number;
      activeAt: number;
      seq: number;
    };
    const noisy: NoisySummary = {
      ...base,
      activity: 'streaming',
      elapsedMs: 987,
      updatedAt: 1234,
      activeAt: 5678,
      seq: 42,
    };
    expect(encodeHostRaceStatusSignature(new Map([['host', noisy]]))).toBe(
      encodeHostRaceStatusSignature(new Map([['host', base]])),
    );

    const before = summarizeHostRaces([race({ id: 'r1', stage: 'building', activeAt: 100, updatedAt: 100 })]);
    const after = summarizeHostRaces([race({ id: 'r1', stage: 'building', activeAt: 900, updatedAt: 1000 })]);
    expect(encodeHostRaceStatusSignature(new Map([['host', before]]))).toBe(
      encodeHostRaceStatusSignature(new Map([['host', after]])),
    );
  });

  it('round-trips phase-derived bits and is idempotent under encode→parse→encode', () => {
    const summaries = new Map<string, HostRaceSummary>([
      ['host-a', hostSummary({ phase: 'awaiting', hasAwaiting: true, hasRunning: true, active: true, latestId: 'r1', latestActive: true })],
      ['host-b', hostSummary({ phase: 'interrupted', hasInterrupted: true, latestId: 'r2', latestActive: true })],
      ['host-c', hostSummary({ phase: 'running', hasRunning: true, active: true, latestId: 'r3', latestActive: true })],
    ]);
    const encoded = encodeHostRaceStatusSignature(summaries);
    const parsed = parseHostRaceStatusSignature(encoded);
    expect([...parsed.keys()]).toEqual(['host-a', 'host-b', 'host-c']);
    expect(parsed.get('host-a')).toMatchObject({
      hasAwaiting: true,
      hasRunning: true,
      hasInterrupted: false,
      active: true,
      phase: 'awaiting',
      latestId: 'r1',
      latestActive: true,
    });
    expect(parsed.get('host-b')).toMatchObject({
      hasAwaiting: false,
      hasRunning: false,
      hasInterrupted: true,
      active: false,
      phase: 'interrupted',
      latestId: 'r2',
      latestActive: true,
    });
    expect(parsed.get('host-c')).toMatchObject({
      hasAwaiting: false,
      hasRunning: true,
      hasInterrupted: false,
      phase: 'running',
    });
    expect(encodeHostRaceStatusSignature(parsed)).toBe(encoded);
  });

  it('drops the interrupted bit in mixed phases because phase alone governs downstream verdicts', () => {
    const mixed = hostSummary({
      phase: 'running',
      hasRunning: true,
      hasInterrupted: true,
      active: true,
      latestId: 'r-mixed',
      latestActive: true,
    });
    const parsed = parseHostRaceStatusSignature(encodeHostRaceStatusSignature(new Map([['host', mixed]])));
    expect(parsed.get('host')).toMatchObject({
      phase: 'running',
      hasRunning: true,
      hasInterrupted: false,
      active: true,
    });
    // 语义不受影响：hasRunning 已让 isInterrupted 恒为 false。
    expect(
      resolveSessionActivity({ status: 'idle', hostRace: parsed.get('host') }).isInterrupted,
    ).toBe(false);
  });

  it('returns an empty map for empty or malformed signatures', () => {
    expect(parseHostRaceStatusSignature('').size).toBe(0);
    expect(parseHostRaceStatusSignature(undefined).size).toBe(0);
    expect(parseHostRaceStatusSignature('not-json').size).toBe(0);
    expect(parseHostRaceStatusSignature('null').size).toBe(0);
    expect(parseHostRaceStatusSignature('{}').size).toBe(0);
    expect(parseHostRaceStatusSignature('[]').size).toBe(0);
  });
});

describe('mobile race projections', () => {
  const list = [
    race({ id: 'a', parentSessionId: 'h1', stage: 'judging', awaitingDecision: true }),
    race({ id: 'b', parentSessionId: 'h1', stage: 'building' }),
    race({ id: 'c', parentSessionId: 'h2', stage: 'config' }),
    race({ id: 'd', parentSessionId: 'h2', stage: 'done' }),
    race({ id: 'e', parentSessionId: 'h3', stage: 'building', interrupted: true }),
    race({ id: 'f', parentSessionId: undefined, stage: 'building' }),
  ];

  it('delegates hints to the shared phase (awaiting/running only)', () => {
    expect(mobileRaceHintForSession(list, 'h1')).toBe('awaiting');
    expect(mobileRaceHintForSession(list, 'h2')).toBe(null);
    expect(mobileRaceHintForSession(list, 'h3')).toBe(null);
    expect(mobileRaceHintForSession(list, 'missing')).toBe(null);
    expect(mobileRaceHintForSession(undefined, 'h1')).toBe(null);

    const record = { a: list[0]!, b: list[1]!, c: list[2]! };
    expect(mobileRaceHintForSession(record, 'h1')).toBe('awaiting');
    expect(mobileRaceHintForSession(record, 'h2')).toBe(null);
  });

  it('builds host sort signals from summarizeHostRaces + collectHostRaceActiveAt', () => {
    const signalRaces = [
      race({ id: 'a', parentSessionId: 'h1', stage: 'building', activeAt: 500, updatedAt: 100 }),
      race({ id: 'b', parentSessionId: 'h1', stage: 'done', activeAt: undefined, updatedAt: 900 }),
      race({ id: 'c', parentSessionId: 'h2', stage: 'building', interrupted: true, activeAt: 300, updatedAt: 300 }),
      race({ id: 'd', parentSessionId: 'h3', stage: 'done', activeAt: 250, updatedAt: 250 }),
      race({ id: 'e', parentSessionId: undefined, stage: 'building', activeAt: 9999, updatedAt: 9999 }),
    ];
    const signals = raceHostSignals(signalRaces);
    expect(signals.get('h1')).toEqual({ hint: 'running', activeAt: 900 });
    expect(signals.get('h2')).toEqual({ hint: null, activeAt: 300 });
    expect(signals.get('h3')).toEqual({ hint: null, activeAt: 250 });
    expect(signals.size).toBe(3);
    expect(signals.has('host')).toBe(false);
    expect(raceHostSignals(undefined).size).toBe(0);

    for (const hostId of ['h1', 'h2', 'h3']) {
      expect(signals.get(hostId)?.hint).toBe(mobileRaceHintForSession(signalRaces, hostId));
    }
  });
});

describe('host race view-model compatibility', () => {
  it('keeps RaceGroup out of the view-model input type', () => {
    expectTypeOf<RaceGroup>().not.toMatchTypeOf<HostRaceViewModel>();
  });
});

describe('isSessionUnreadVisible', () => {
  it('only returns true when unread is set, not locally read, and displayPhase is idle', () => {
    expect(isSessionUnreadVisible({ status: 'idle', unread: true, updatedAt: 100 })).toBe(true);
    expect(isSessionUnreadVisible({ status: 'closed', unread: true, updatedAt: 100 })).toBe(true);
    expect(isSessionUnreadVisible({ status: 'idle', unread: false, updatedAt: 100 })).toBe(false);
    expect(isSessionUnreadVisible({ status: 'idle', updatedAt: 100 })).toBe(false);
  });

  it('suppresses unread when locallyReadAt covers updatedAt', () => {
    expect(isSessionUnreadVisible({ status: 'idle', unread: true, updatedAt: 100 }, undefined, 100)).toBe(false);
    expect(isSessionUnreadVisible({ status: 'idle', unread: true, updatedAt: 100 }, undefined, 150)).toBe(false);
    expect(isSessionUnreadVisible({ status: 'idle', unread: true, updatedAt: 200 }, undefined, 100)).toBe(true);
  });

  it('suppresses unread across non-idle own statuses and interrupted state even without activity snapshot', () => {
    for (const status of ['running', 'awaiting', 'error', 'starting'] as const) {
      expect(isSessionUnreadVisible({ status, unread: true, updatedAt: 100 })).toBe(false);
      expect(isSessionUnreadVisible({ status, unread: true, updatedAt: 100 }, activity(status))).toBe(false);
    }
    expect(
      isSessionUnreadVisible({ status: 'idle', unread: true, updatedAt: 100, interrupted: { at: 50 } }),
    ).toBe(false);
    expect(
      isSessionUnreadVisible(
        { status: 'idle', unread: true, updatedAt: 100, interrupted: { at: 50 } },
        activity('idle', { interrupted: true }),
      ),
    ).toBe(false);
  });

  it('suppresses unread when external activity (background / dispatching / host race) makes displayPhase non-idle', () => {
    expect(
      isSessionUnreadVisible(
        { status: 'idle', unread: true, updatedAt: 100 },
        activity('idle', { bgActive: true }),
      ),
    ).toBe(false);
    expect(
      isSessionUnreadVisible(
        { status: 'idle', unread: true, updatedAt: 100 },
        activity('idle', { dispatching: true }),
      ),
    ).toBe(false);
    expect(
      isSessionUnreadVisible(
        { status: 'idle', unread: true, updatedAt: 100 },
        activity('idle', { sending: true }),
      ),
    ).toBe(false);
    expect(
      isSessionUnreadVisible(
        { status: 'idle', unread: true, updatedAt: 100 },
        activity('idle', { hostRace: raceRunning }),
      ),
    ).toBe(false);
    expect(
      isSessionUnreadVisible(
        { status: 'idle', unread: true, updatedAt: 100 },
        activity('idle', { hostRace: raceAwaitingDecision }),
      ),
    ).toBe(false);
    expect(
      isSessionUnreadVisible(
        { status: 'idle', unread: true, updatedAt: 100 },
        activity('idle', { hostRace: raceInterrupted }),
      ),
    ).toBe(false);
  });

  it('surfaces sidechatUnread when host itself is idle and not interrupted', () => {
    const sideUnread = summarizeHostSidechats([{ id: 'b1', status: 'idle', unread: true }]);
    const sideRunning = summarizeHostSidechats([{ id: 'b1', status: 'running', unread: true }]);
    expect(isSessionUnreadVisible({ status: 'idle', unread: false }, activity('idle', { hostSidechat: sideUnread }))).toBe(true);
    expect(isSessionUnreadVisible({ status: 'idle', unread: false }, activity('idle', { hostSidechat: sideRunning }))).toBe(false);
    expect(isSessionUnreadVisible({ status: 'running', unread: false }, activity('running', { hostSidechat: sideUnread }))).toBe(false);
    expect(
      isSessionUnreadVisible(
        { status: 'idle', unread: false, interrupted: { at: 1 } },
        activity('idle', { interrupted: true, hostSidechat: sideUnread }),
      ),
    ).toBe(false);
  });
});

describe('host sidechat summary & activity resolution', () => {
  it('returns frozen empty summary for empty branches', () => {
    expect(summarizeHostSidechats(undefined)).toBe(NO_HOST_SIDECHAT);
    expect(summarizeHostSidechats([])).toBe(NO_HOST_SIDECHAT);
    expect(Object.isFrozen(NO_HOST_SIDECHAT)).toBe(true);
  });

  it('aggregates awaiting > error > unread > running priority target and orthogonal flags', () => {
    const mixed = summarizeHostSidechats([
      { id: 'b-run', status: 'running', unread: true },
      { id: 'b-unread', status: 'idle', unread: true },
      { id: 'b-err', status: 'error' },
      { id: 'b-await', status: 'awaiting' },
    ]);
    expect(mixed).toMatchObject({
      count: 4,
      hasAwaiting: true,
      hasRunning: true,
      hasError: true,
      hasUnread: true,
      active: true,
      hasAttentionOrUnread: true,
      priorityTargetId: 'b-await',
      phase: 'awaiting',
    });

    const unreadAndRunning = summarizeHostSidechats([
      { id: 'b-run', status: 'running' },
      { id: 'b-unread', status: 'idle', unread: true },
    ]);
    expect(unreadAndRunning.priorityTargetId).toBe('b-unread');
    expect(unreadAndRunning.phase).toBe('running');

    const calm = summarizeHostSidechats([{ id: 'b-idle', status: 'idle', unread: false }]);
    expect(calm).toMatchObject({
      count: 1,
      active: false,
      hasAttentionOrUnread: false,
      priorityTargetId: 'b-idle',
      phase: null,
    });
  });

  it('elevates idle host displayPhase and blocks archive when sidechat is active', () => {
    const running = summarizeHostSidechats([{ id: 'b1', status: 'running' }]);
    const awaiting = summarizeHostSidechats([{ id: 'b1', status: 'awaiting' }]);
    const err = summarizeHostSidechats([{ id: 'b1', status: 'error' }]);
    const starting = summarizeHostSidechats([{ id: 'b1', status: 'starting' }]);

    expect(activity('idle', { hostSidechat: running })).toMatchObject({
      displayPhase: 'running',
      source: 'sidechat',
      isRunning: true,
      sidechatActive: true,
      archiveBlocked: true,
    });
    expect(activity('idle', { hostSidechat: awaiting })).toMatchObject({
      displayPhase: 'awaiting',
      source: 'sidechat',
      isAwaiting: true,
      sidechatActive: true,
      archiveBlocked: true,
    });
    expect(activity('idle', { hostSidechat: err })).toMatchObject({
      displayPhase: 'error',
      source: 'sidechat',
      isError: true,
      sidechatActive: false,
      archiveBlocked: false,
    });
    expect(activity('idle', { hostSidechat: starting })).toMatchObject({
      displayPhase: 'idle',
      isRunning: false,
      sidechatActive: true,
      archiveBlocked: true,
    });
    // Own status beats sidechat.
    expect(activity('running', { hostSidechat: awaiting })).toMatchObject({
      displayPhase: 'running',
      source: 'turn',
    });
  });

  it('round-trips low-frequency sidechat summary signature', () => {
    const map = new Map([
      ['h1', summarizeHostSidechats([{ id: 'b1', status: 'idle', unread: true }])],
      ['h2', summarizeHostSidechats([{ id: 'b2', status: 'awaiting' }])],
    ]);
    const sig = encodeHostSidechatStatusSignature(map);
    const parsed = parseHostSidechatStatusSignature(sig);
    expect(parsed.get('h1')).toEqual(map.get('h1'));
    expect(parsed.get('h2')).toEqual(map.get('h2'));
    expect(parseHostSidechatStatusSignature('{broken').size).toBe(0);
    expect(encodeHostSidechatStatusSignature(new Map())).toBe('');
  });
});
