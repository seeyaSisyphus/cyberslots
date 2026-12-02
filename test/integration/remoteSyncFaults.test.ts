/**
 * @vitest-environment jsdom
 *
 * Cross-end synchronization 11-dimension distributed fault matrix.
 *
 * Tests real production modules (`RemoteSessionResume`, `RemoteSyncVersionTracker`,
 * `SyncRequestGate`, `remoteStoreEvents`, `remoteHostProjection`, `xagentRemoteActions`,
 * `taskProgressOverlay`, `raceSnapshotReducer`, `RpcClient`) under reordered pushes,
 * delayed stale RPC pulls, pull-vs-pull races, host epoch restarts, dropped pushes +
 * authoritative reconciliation, 1-RTT reconnects, unpair/repair resets, and legacy hosts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AntigravityWarmupStatus } from '@shared/antigravityWarmup';
import type {
  PendingApproval,
  PublicSettings,
  RemoteCronTask,
  RemoteNotificationItem,
  RemoteRaceGroup,
  RemoteToolActivity,
  SessionDigest,
  SessionSummary,
} from '@shared/remote';
import { buildSyncEntityKey } from '@shared/remoteEventContracts';
import type { XAgentTaskPublicView } from '@shared/xagent';
import { xagentDigestFields, type XAgentRemotePort } from '../../src/main/remote/xagentRpc';
import { attachRpcSync, readClientResumeEpoch, readRpcSync } from '../../mobile/src/rpc/client';
import { remoteSyncGate } from '../../mobile/src/store/syncRequestGate';
import {
  client,
  useRemoteStore,
  type QueuedMessage,
} from '../../mobile/src/store/remoteStore';
import { resolveRefreshAllPatch, type SettledRpc } from '../../mobile/src/store/remoteStoreEvents';
import {
  applyRacePullList,
  reduceRaceUpdatedPush,
  type MobileRaceStateSlice,
} from '../../mobile/src/store/raceSnapshotReducer';
import {
  applyToolActivityEvent,
  reconcileToolActivitiesSnapshot,
} from '../../mobile/src/store/taskProgressOverlay';
import {
  beginMobileXAgentDigestSync,
  commitMobileXAgentDigestSnapshot,
  finishMobileXAgentDigestSync,
  handleXAgentRemoteEvent,
  registerXAgentRpcTransport,
  resetMobileXAgentStore,
  useMobileXAgentStore,
} from '../../mobile/src/store/xagentRemoteActions';
import {
  SimulatedSyncHost,
  setFakeResumeEpoch,
  type BufferedWirePush,
} from '../helpers/remoteSyncHarness';

function makeApproval(sessionId: string, requestId: string, title = requestId): PendingApproval {
  return {
    sessionId,
    requestId,
    isQuestion: false,
    title,
    options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }],
    dangerous: false,
    createdAt: 1000,
  };
}

function makeSession(id: string, status: SessionSummary['status'] = 'idle', title = id): SessionSummary {
  return {
    id,
    engine: 'codex',
    title,
    cwd: '/tmp/proj',
    status,
    createdAt: 1000,
    updatedAt: 2000,
  } as unknown as SessionSummary;
}

function makeXAgentTask(
  parentSessionId: string,
  taskId: string,
  status: XAgentTaskPublicView['status'],
  returnedToParent = false,
): XAgentTaskPublicView {
  return {
    taskId,
    parentSessionId,
    engine: 'kimi',
    role: 'Worker',
    status,
    returnedToParent,
    createdAt: 1000,
    updatedAt: 2000,
  } as unknown as XAgentTaskPublicView;
}

function deliverPushToMobile(frame: BufferedWirePush): void {
  if (handleXAgentRemoteEvent(frame.method, frame.params as Record<string, unknown>, frame.sync)) {
    return;
  }
  useRemoteStore.getState().handleEvent(frame.method, frame.params, frame.sync);
}

describe('Cross-End Sync Distributed Fault Matrix (11 Dimensions)', () => {
  let host: SimulatedSyncHost;

  beforeEach(() => {
    localStorage.clear();
    remoteSyncGate.resetAll();
    resetMobileXAgentStore();
    useRemoteStore.getState().unpair();
    host = new SimulatedSyncHost();
    setFakeResumeEpoch(client, host.currentCursor().hostEpoch);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    registerXAgentRpcTransport(null);
  });

  it('D1: 1-RTT replayed recovers multi-parent xagent, multi-race, per-kind toolActivity, and cancels paired approval.new+resolved', () => {
    const startCursor = host.currentCursor();

    host.push('xagent.tasksChanged', {
      parentSessionId: 'p1',
      tasks: [makeXAgentTask('p1', 't1', 'running')],
    });
    host.push('xagent.tasksChanged', {
      parentSessionId: 'p2',
      tasks: [makeXAgentTask('p2', 't2', 'running')],
    });
    host.push('xagent.tasksChanged', {
      parentSessionId: 'p1',
      tasks: [makeXAgentTask('p1', 't1', 'completed')],
    });
    host.push('race.updated', { raceId: 'r1', seq: 1 });
    host.push('race.updated', { raceId: 'r2', seq: 1 });
    host.push('race.updated', { raceId: 'r1', seq: 2 });
    host.push('session.toolActivity', {
      sessionId: 's1',
      kind: 'browser',
      acting: true,
      running: 1,
      at: 10,
    });
    host.push('session.toolActivity', {
      sessionId: 's1',
      kind: 'computer',
      acting: true,
      running: 1,
      at: 11,
    });
    host.push('session.toolActivity', {
      sessionId: 's1',
      kind: 'browser',
      acting: false,
      running: 0,
      at: 12,
    });
    host.push('approval.new', makeApproval('s1', 'req-gone'));
    host.push('approval.new', makeApproval('s2', 'req-live'));
    host.push('approval.resolved', { sessionId: 's1', requestId: 'req-gone' });

    const resume = host.negotiateResume(startCursor);
    expect(resume.status).toBe('replayed');
    const events = resume.events ?? [];

    expect(
      events.some((e) => e.method === 'approval.new' && (e.params as PendingApproval).requestId === 'req-gone'),
    ).toBe(false);
    expect(
      events.some(
        (e) => e.method === 'approval.resolved' && (e.params as { requestId: string }).requestId === 'req-gone',
      ),
    ).toBe(true);
    expect(
      events.some((e) => e.method === 'approval.new' && (e.params as PendingApproval).requestId === 'req-live'),
    ).toBe(true);

    for (const ev of events) {
      if (handleXAgentRemoteEvent(ev.method, ev.params as Record<string, unknown>, ev.sync)) continue;
      if (ev.method === 'race.updated') continue;
      useRemoteStore.getState().handleEvent(ev.method, ev.params, ev.sync);
    }

    expect(useMobileXAgentStore.getState().parentSignals['p1']?.active).toBe(false);
    expect(useMobileXAgentStore.getState().parentSignals['p2']?.active).toBe(true);
    expect(useRemoteStore.getState().toolActivity['s1']?.browser?.acting).toBe(false);
    expect(useRemoteStore.getState().toolActivity['s1']?.computer?.acting).toBe(true);
    expect(useRemoteStore.getState().approvals.map((a) => a.requestId)).toEqual(['req-live']);
    expect(events.filter((e) => e.method === 'race.updated').map((e) => e.params)).toEqual([
      { raceId: 'r2', seq: 1 },
      { raceId: 'r1', seq: 2 },
    ]);
  });

  it('D2: stale in-flight RPC pulls never overwrite or delete newer pushes across approvals, sessions, queues, xagent, and settings', async () => {
    const epoch = host.currentCursor().hostEpoch;
    remoteSyncGate.setAuthoritativeEpoch(epoch);

    // 1) approvals: pull starts while empty (rev 1), then new card pushes (rev 2) and lands first
    const tokApprovals = remoteSyncGate.beginPull('approvals');
    const preEmptyApprovals = host.pullApprovals();
    const cardC = makeApproval('s1', 'req-C');
    host.approvals.set(buildSyncEntityKey('s1', 'req-C'), cardC);
    deliverPushToMobile(host.push('approval.new', cardC));
    const colRes = remoteSyncGate.resolveCollectionPull(
      tokApprovals,
      useRemoteStore.getState().approvals,
      preEmptyApprovals.data,
      (a) => buildSyncEntityKey(a.sessionId, a.requestId),
      preEmptyApprovals.sync,
    );
    expect(colRes.applied).toBe(true);
    expect(colRes.items.map((a) => a.requestId)).toContain('req-C');

    // 2) sessions: stale session.list (rev < push) keeps newly updated status
    const tokSessions = remoteSyncGate.beginPull('sessions');
    const staleSessions = host.pullSessions();
    const sNew = makeSession('s-new', 'running', 'Fresh Session');
    host.sessions.set('s-new', sNew);
    deliverPushToMobile(host.push('session.updated', sNew));
    const sessRes = remoteSyncGate.resolveCollectionPull(
      tokSessions,
      useRemoteStore.getState().sessions,
      staleSessions.data,
      (s) => s.id,
      staleSessions.sync,
    );
    expect(sessRes.items.some((s) => s.id === 's-new')).toBe(true);

    // 3) queues: stale session.getQueued blocked after newer session.queued push
    const tokQueue = remoteSyncGate.beginPull('queues', 's1');
    const oldQueueSnap = host.pullQueued('s1');
    deliverPushToMobile(
      host.push('session.queued', { sessionId: 's1', items: [{ id: 'q1', text: 'queued-1' }] }),
    );
    expect(useRemoteStore.getState().queues['s1']?.map((q) => q.id)).toEqual(['q1']);
    expect(remoteSyncGate.acceptScalarPull(tokQueue, oldQueueSnap.sync).accept).toBe(false);

    // 4) xagent hydrateAskReturn vs xagent.askReturnReady + dispatchReturn
    let releaseSlowTasks!: () => void;
    const slowTasksPromise = new Promise<void>((r) => {
      releaseSlowTasks = r;
    });
    const slowAskTasks = host.pullXAgentTasks('p-ask'); // earlier revision before return
    host.xagentTasks.set('p-ask', [makeXAgentTask('p-ask', 'tx1', 'completed', false)]);
    registerXAgentRpcTransport({
      call: <T>(method: string) => {
        if (method === 'xagent.tasks') {
          const p = slowTasksPromise.then(() => ({
            tasks: [makeXAgentTask('p-ask', 'tx1', 'completed', false)],
          })) as Promise<T>;
          return attachRpcSync(p, slowAskTasks.sync);
        }
        return Promise.resolve({ dispatched: true, count: 1 } as unknown as T);
      },
    });
    const hydrateJob = useMobileXAgentStore.getState().hydrateAskReturn('p-ask', true);
    deliverPushToMobile(
      host.push('xagent.askReturnReady', {
        parentSessionId: 'p-ask',
        tasks: [makeXAgentTask('p-ask', 'tx1', 'completed', false)],
      }),
    );
    expect(useMobileXAgentStore.getState().askReturn['p-ask']).toHaveLength(1);
    const dispatched = await useMobileXAgentStore.getState().dispatchReturn('p-ask');
    expect(dispatched).toBe(true);
    expect(useMobileXAgentStore.getState().askReturn['p-ask']).toBeUndefined();

    releaseSlowTasks();
    await hydrateJob;
    expect(useMobileXAgentStore.getState().askReturn['p-ask']).toBeUndefined();

    // 5) settings stale pull blocked when newer settings.updated arrived
    const tokSettings = remoteSyncGate.beginPull('settings');
    const oldSettings = host.pullSettings();
    const newSettings = { engineOrder: ['kimi', 'codex'] } as unknown as PublicSettings;
    deliverPushToMobile(host.push('settings.updated', newSettings));
    expect(useRemoteStore.getState().settings?.engineOrder).toEqual(['kimi', 'codex']);
    expect(remoteSyncGate.acceptScalarPull(tokSettings, oldSettings.sync).accept).toBe(false);
  });

  it('D3: expired epoch refreshAll cannot overwrite approvals/notifications/crons/settings; digests & cronRuns honor monotonic pull order', () => {
    const existingApproval = makeApproval('s1', 'current-app');
    const existingNotif: RemoteNotificationItem = {
      id: 'n-cur',
      kind: 'cron',
      title: 'Current',
      body: 'new',
      createdAt: 20,
      read: false,
    };
    const existingCron: RemoteCronTask = { id: 'c-cur', name: 'cur' } as unknown as RemoteCronTask;
    const existingSettings = { engineOrder: ['claude', 'codex'] } as unknown as PublicSettings;
    useRemoteStore.setState({
      approvals: [existingApproval],
      notifications: [existingNotif],
      crons: [existingCron],
      settings: existingSettings,
    });

    const staleResults: [
      SettledRpc<SessionSummary[]>,
      SettledRpc<SessionSummary[]>,
      SettledRpc<PendingApproval[]>,
      SettledRpc<RemoteNotificationItem[]>,
      SettledRpc<RemoteCronTask[]>,
      SettledRpc<PublicSettings>,
    ] = [
      { ok: true, v: [makeSession('stale-sess')] },
      { ok: true, v: [] },
      { ok: true, v: [makeApproval('s1', 'stale-app')] },
      { ok: true, v: [{ ...existingNotif, id: 'n-stale' }] },
      { ok: true, v: [{ id: 'c-stale' } as unknown as RemoteCronTask] },
      { ok: true, v: { engineOrder: ['omp'] } as unknown as PublicSettings },
    ];

    const tokens = {
      sessions: remoteSyncGate.beginPull('sessions'),
      approvals: remoteSyncGate.beginPull('approvals'),
      notifications: remoteSyncGate.beginPull('notifications'),
      crons: remoteSyncGate.beginPull('crons'),
      settings: remoteSyncGate.beginPull('settings'),
    };
    const out = resolveRefreshAllPatch(
      {
        epoch: 1,
        currentEpoch: 2,
        archivedEpoch: 1,
        results: staleResults,
        isBuried: () => false,
        syncTokens: tokens,
      },
      useRemoteStore.getState(),
    );
    expect(out.patch?.approvals).toBeUndefined();
    expect(out.patch?.notifications).toBeUndefined();
    expect(out.patch?.crons).toBeUndefined();
    expect(out.patch?.settings).toBeUndefined();
    expect(useRemoteStore.getState().approvals).toEqual([existingApproval]);
    expect(useRemoteStore.getState().settings?.engineOrder).toEqual(['claude', 'codex']);

    const seq1 = beginMobileXAgentDigestSync();
    const seq2 = beginMobileXAgentDigestSync();
    expect(commitMobileXAgentDigestSnapshot(seq1, [{ id: 's1', bgActive: true, xagentActive: true }])).toBeNull();
    const freshCommit = commitMobileXAgentDigestSnapshot(seq2, [{ id: 's1', xagentActive: false }]);
    expect(freshCommit?.['s1']?.xagentActive).toBe(false);
    finishMobileXAgentDigestSync(seq2);

    const tokT1 = remoteSyncGate.beginPull('cronRuns', 't1');
    const runsT1 = host.pullCronRuns('t1');
    const tokT2 = remoteSyncGate.beginPull('cronRuns', 't2');
    const runsT2 = host.pullCronRuns('t2');
    expect(remoteSyncGate.acceptScalarPull(tokT2, runsT2.sync).accept).toBe(true);
    expect(remoteSyncGate.acceptScalarPull(tokT1, runsT1.sync).accept).toBe(true);

    const tokT1Old = remoteSyncGate.beginPull('cronRuns', 't1');
    const runsT1Old = host.pullCronRuns('t1');
    deliverPushToMobile(host.push('cron.runsUpdated', { runs: [] }));
    expect(remoteSyncGate.acceptScalarPull(tokT1Old, runsT1Old.sync).accept).toBe(false);
  });

  it('D4: push vs push out-of-order & duplicate delivery rejects older revisions monotonically', () => {
    const p1 = host.push('session.updated', makeSession('s1', 'running', 'Phase 1'));
    const p2 = host.push('session.updated', makeSession('s1', 'idle', 'Phase 2'));

    deliverPushToMobile(p2);
    expect(useRemoteStore.getState().sessions.find((s) => s.id === 's1')?.title).toBe('Phase 2');

    deliverPushToMobile(p1);
    expect(useRemoteStore.getState().sessions.find((s) => s.id === 's1')?.title).toBe('Phase 2');

    deliverPushToMobile(p2);
    expect(useRemoteStore.getState().sessions.filter((s) => s.id === 's1')).toHaveLength(1);
  });

  it('D5: missing-means-deleted removes dropped-push entities at <= snapRev while preserving entities added at > snapRev', () => {
    const keyGone = buildSyncEntityKey('s1', 'gone');
    const keyKeep = buildSyncEntityKey('s1', 'keep');
    const keyNew = buildSyncEntityKey('s1', 'new');
    host.approvals.set(keyGone, makeApproval('s1', 'gone'));
    host.approvals.set(keyKeep, makeApproval('s1', 'keep'));
    deliverPushToMobile(host.push('approval.new', makeApproval('s1', 'gone')));
    deliverPushToMobile(host.push('approval.new', makeApproval('s1', 'keep')));

    host.approvals.delete(keyGone);
    host.push('approval.resolved', { sessionId: 's1', requestId: 'gone' }); // dropped push

    const pullTok = remoteSyncGate.beginPull('approvals');
    const snap = host.pullApprovals();

    const cardNew = makeApproval('s1', 'new');
    host.approvals.set(keyNew, cardNew);
    deliverPushToMobile(host.push('approval.new', cardNew));

    const res = remoteSyncGate.resolveCollectionPull(
      pullTok,
      useRemoteStore.getState().approvals,
      snap.data,
      (a) => buildSyncEntityKey(a.sessionId, a.requestId),
      snap.sync,
    );
    expect(res.applied).toBe(true);
    expect(res.items.map((a) => a.requestId).sort()).toEqual(['keep', 'new']);
  });

  it('D6: host epoch restart supersedes older high revision without retired epoch flip-back', () => {
    const sOld = makeSession('s-old', 'idle', 'OldEpoch');
    for (let i = 0; i < 10; i++) {
      host.sessions.set('s-old', { ...sOld, title: `OldEpoch-${i}` });
      deliverPushToMobile(host.push('session.updated', host.sessions.get('s-old')!));
    }
    const oldEpoch = host.currentCursor().hostEpoch;
    expect(remoteSyncGate.getCursor('sessions').maxRevision).toBe(10);

    const strayOldEpochPush = host.push('session.updated', makeSession('s-old', 'idle', 'Stray-From-E1'));

    host.sessions.clear();
    const newSession = makeSession('s-fresh', 'running', 'FreshEpoch');
    host.sessions.set('s-fresh', newSession);
    const newEpoch = host.restartEpoch();
    expect(newEpoch).not.toBe(oldEpoch);
    setFakeResumeEpoch(client, newEpoch);
    remoteSyncGate.setAuthoritativeEpoch(newEpoch);

    const e2Push = host.push('session.updated', newSession);
    expect(e2Push.sync?.revision).toBe(1);
    deliverPushToMobile(e2Push);
    expect(useRemoteStore.getState().sessions.find((s) => s.id === 's-fresh')?.title).toBe('FreshEpoch');

    deliverPushToMobile(strayOldEpochPush);
    expect(useRemoteStore.getState().sessions.find((s) => s.id === 's-old')?.title).toBe('OldEpoch-9');
  });

  it('D7: legacy desktop mode (missing sync metadata) still pins in-flight pulls safely', async () => {
    host.legacyMode = true;
    const tok = remoteSyncGate.beginPull('approvals');
    const oldSnap = host.pullApprovals();
    expect(oldSnap.sync).toBeUndefined();

    deliverPushToMobile(host.push('approval.new', makeApproval('s1', 'req-legacy')));

    const res = remoteSyncGate.resolveCollectionPull(
      tok,
      useRemoteStore.getState().approvals,
      oldSnap.data,
      (a) => buildSyncEntityKey(a.sessionId, a.requestId),
      oldSnap.sync,
    );
    expect(res.legacy).toBe(true);
    expect(res.items.map((a) => a.requestId)).toEqual(['req-legacy']);

    let resolveLegacyTasks!: () => void;
    const waiter = new Promise<void>((r) => {
      resolveLegacyTasks = r;
    });
    registerXAgentRpcTransport({
      call: async <T>(method: string) => {
        if (method === 'xagent.tasks') {
          await waiter;
          return { tasks: [makeXAgentTask('p-leg', 't-leg', 'completed', false)] } as unknown as T;
        }
        return {} as T;
      },
    });
    const hydrate = useMobileXAgentStore.getState().hydrateAskReturn('p-leg', true);
    deliverPushToMobile(
      host.push('xagent.tasksChanged', {
        parentSessionId: 'p-leg',
        tasks: [makeXAgentTask('p-leg', 't-leg', 'completed', true)],
      }),
    );
    resolveLegacyTasks();
    await hydrate;
    expect(useMobileXAgentStore.getState().askReturn['p-leg']).toBeUndefined();
  });

  it('D8: race.list full pull preserves new races pushed while in flight and deletes genuinely absent ones on next pull', () => {
    const baseRace = {
      roles: {},
      sessions: {},
      roleViews: {},
      stage: 'planning',
      stageAt: 10,
      createdAt: 10,
      repairRound: 0,
      maxRepairRounds: 1,
      finalPlanVersion: 0,
      hasFinalPlan: false,
      awaitingDecision: false,
      awaitingFinalize: false,
      preJudgeReviewing: false,
    };
    const rOld = {
      ...baseRace,
      id: 'r1',
      prompt: 'one',
      updatedAt: 10,
      producerEpoch: 1,
      seq: 1,
      revision: 1,
    } as unknown as RemoteRaceGroup;
    const rNew = {
      ...baseRace,
      id: 'r2',
      prompt: 'two',
      stageAt: 20,
      createdAt: 20,
      updatedAt: 20,
      producerEpoch: 1,
      seq: 1,
      revision: 1,
    } as unknown as RemoteRaceGroup;

    let state: MobileRaceStateSlice = {
      races: [rOld],
      raceViewModels: {},
      raceCursors: { r1: { producerEpoch: 1, seq: 1, revision: 1 } },
    };
    const baselineCursors = { ...state.raceCursors };

    const pushed = reduceRaceUpdatedPush(state, { raceId: 'r2', race: rNew, producerEpoch: 1, seq: 1, revision: 1 });
    state = pushed.nextState!;
    expect(state.races.map((r) => r.id)).toEqual(['r2', 'r1']);

    state = applyRacePullList(state, [rOld], undefined, { baselineCursors });
    expect(state.races.map((r) => r.id).sort()).toEqual(['r1', 'r2']);

    const freshBaseline = { ...state.raceCursors };
    state = applyRacePullList(state, [rOld], undefined, { baselineCursors: freshBaseline });
    expect(state.races.map((r) => r.id)).toEqual(['r1']);
  });

  it('D9: session.toolActivity & screencast.activity recover missed acting=false edge without wiping concurrent newer kind', () => {
    useRemoteStore.setState({
      toolActivity: {
        s1: {
          browser: { sessionId: 's1', kind: 'browser', acting: true, running: 1, at: 10 },
        },
      },
    });
    const browserKey = buildSyncEntityKey('s1', 'browser');
    const computerKey = buildSyncEntityKey('s1', 'computer');

    const tok = remoteSyncGate.beginPull('toolActivity', 's1');
    const snap = host.pullToolActivity('s1');
    expect(snap.data.activities).toEqual([]);

    const compAct: RemoteToolActivity = { sessionId: 's1', kind: 'computer', acting: true, running: 1, at: 50 };
    host.toolActivities.set(computerKey, compAct);
    deliverPushToMobile(host.push('session.toolActivity', compAct));
    expect(useRemoteStore.getState().toolActivity['s1']?.computer?.acting).toBe(true);

    const cur = useRemoteStore.getState().toolActivity['s1'] ?? {};
    const curByKey: Record<string, RemoteToolActivity> = {};
    if (cur.browser) curByKey[browserKey] = cur.browser;
    if (cur.computer) curByKey[computerKey] = cur.computer;
    const res = remoteSyncGate.resolveScopedRecordPull(tok, [browserKey, computerKey], curByKey, {}, snap.sync);
    expect(res.applied).toBe(true);
    const reconciled = reconcileToolActivitiesSnapshot(
      useRemoteStore.getState().toolActivity,
      's1',
      Object.values(res.record),
    );
    expect(reconciled['s1']?.browser).toBeUndefined();
    expect(reconciled['s1']?.computer?.acting).toBe(true);
    const settled = applyToolActivityEvent(reconciled, { ...compAct, acting: false, running: 0 });
    expect(settled['s1']?.computer?.acting).toBe(false);
    // Settled acting:false linger entry must survive subsequent empty screencast.activity pulls
    const afterEmptyPull = reconcileToolActivitiesSnapshot(settled, 's1', []);
    expect(afterEmptyPull['s1']?.computer?.acting).toBe(false);
  });

  it('D10: unpair & setPairingTarget reset ALL host projections, abort in-flight pulls, preserve local drafts, and pause local queues', () => {
    const localQueueItem: QueuedMessage = { id: 'loc-1', text: 'unsent local prompt', createdAt: 10 };
    const remoteQueueItem: QueuedMessage = { id: 'rem-1', text: 'remote synced', createdAt: 20, synced: true };

    const staleToken = remoteSyncGate.beginPull('settings');
    useRemoteStore.setState({
      deviceToken: 'tok-old',
      deviceId: 'dev-old',
      settings: { engineOrder: ['codex'] } as unknown as PublicSettings,
      subagentApply: { codex: { engine: 'codex', pending: 2 } },
      subagentApplyEvidence: { codex: 'assumed' },
      antigravityWarmupStatus: { enabled: true, running: true, accounts: {} } as unknown as AntigravityWarmupStatus,
      runtimeBySession: { s1: { models: { current: 'm1', available: ['m1'] } } as never },
      dispatching: { s1: true },
      streamBySession: { s1: { turnId: 1, text: 'streaming...' } },
      approvals: [makeApproval('s1', 'r1')],
      notifications: [{ id: 'n1', kind: 'cron', title: 't', body: 'b', createdAt: 1, read: false }],
      crons: [{ id: 'c1', name: 'c1' } as unknown as RemoteCronTask],
      toolActivity: { s1: { browser: { sessionId: 's1', kind: 'browser', acting: true, running: 1, at: 1 } } },
      queues: { s1: [remoteQueueItem, localQueueItem] },
      drafts: { s1: 'my precious unsent draft' },
      draftFiles: { s1: [{ path: 'src/app.ts', name: 'app.ts' } as never] },
    });
    useMobileXAgentStore.setState({
      parentSignals: { s1: { active: true, activeAt: 999 } },
      askReturn: { s1: [makeXAgentTask('s1', 'xt1', 'completed')] },
    });

    useRemoteStore.getState().unpair();
    const afterUnpair = useRemoteStore.getState();
    expect(afterUnpair.settings).toBeNull();
    expect(afterUnpair.subagentApply).toEqual({});
    expect(afterUnpair.subagentApplyEvidence).toEqual({});
    expect(afterUnpair.antigravityWarmupStatus).toBeNull();
    expect(afterUnpair.runtimeBySession).toEqual({});
    expect(afterUnpair.dispatching).toEqual({});
    expect(afterUnpair.streamBySession).toEqual({});
    expect(afterUnpair.approvals).toEqual([]);
    expect(afterUnpair.notifications).toEqual([]);
    expect(afterUnpair.crons).toEqual([]);
    expect(afterUnpair.toolActivity).toEqual({});
    expect(useMobileXAgentStore.getState().parentSignals).toEqual({});
    expect(useMobileXAgentStore.getState().askReturn).toEqual({});
    expect(afterUnpair.drafts).toEqual({ s1: 'my precious unsent draft' });
    expect(afterUnpair.draftFiles.s1).toHaveLength(1);
    expect(afterUnpair.queues.s1).toHaveLength(1);
    expect(afterUnpair.queues.s1![0]!.id).toBe('loc-1');
    expect(afterUnpair.queues.s1![0]!.paused).toBe(true);
    expect(remoteSyncGate.acceptScalarPull(staleToken, host.pullSettings().sync).accept).toBe(false);

    const tokenBeforePair = remoteSyncGate.beginPull('crons');
    useRemoteStore.setState({
      subagentApplyEvidence: { kimi: 'ack' },
      antigravityWarmupStatus: { enabled: true, running: false, accounts: {} } as unknown as AntigravityWarmupStatus,
      drafts: { s2: 'draft-for-next' },
      queues: { s2: [remoteQueueItem, localQueueItem] },
    });
    useRemoteStore.getState().setPairingTarget('wss://new.example/ws', 'host-new');
    const afterPair = useRemoteStore.getState();
    expect(afterPair.subagentApplyEvidence).toEqual({});
    expect(afterPair.antigravityWarmupStatus).toBeNull();
    expect(afterPair.drafts).toEqual({ s2: 'draft-for-next' });
    expect(afterPair.queues.s2?.every((q) => !q.synced && q.paused === true)).toBe(true);
    expect(remoteSyncGate.acceptScalarPull(tokenBeforePair, host.pullCrons().sync).accept).toBe(false);
  });

  it('D11: atomic engineBgActive settles XAgent star-orbit cleanly without prevD guess, and device.revoked triggers revocation lifecycle', () => {
    const port: XAgentRemotePort = {
      listTasksForParent: () => [makeXAgentTask('s1', 't-done', 'completed', true)],
      dispatchPendingReturn: async () => ({ dispatched: false, count: 0 }),
      cancelTaskFromUi: async () => false,
      setComposerPresence: () => undefined,
      onParentUserTurn: () => undefined,
    };
    const fields = xagentDigestFields(port, 's1', [{ status: 'running', owner: 'engine' }], { alive: 1, pending: 0 });
    expect(fields.engineBgActive).toBe(true);
    expect(fields.bgActive).toBe(true);
    expect(fields.xagentActive).toBe(false);

    const seq = beginMobileXAgentDigestSync();
    useMobileXAgentStore.getState().syncTasks('s1', [makeXAgentTask('s1', 't-done', 'completed', true)]);
    const digestSnap: SessionDigest[] = [
      { id: 's1', bgActive: true, engineBgActive: true, xagentActive: false },
      { id: 's2', bgActive: true, xagentActive: true },
    ];
    const committed = commitMobileXAgentDigestSnapshot(seq, digestSnap);
    expect(committed?.['s1']?.bgActive).toBe(true);
    finishMobileXAgentDigestSync(seq);

    client.configure('wss://relay.example/ws', 'host-1', 'secret-tok', 'dev-1');
    setFakeResumeEpoch(client, host.currentCursor().hostEpoch);
    expect(readClientResumeEpoch(client)).toBe(host.currentCursor().hostEpoch);
    let revokedCalls = 0;
    const off = client.onRevoked(() => {
      revokedCalls += 1;
    });
    const handleMsg = (client as unknown as { handleMessage: (raw: string) => void }).handleMessage;
    handleMsg.call(client, JSON.stringify({ v: 1, rpc: { jsonrpc: '2.0', method: 'device.revoked', params: {} } }));
    expect(revokedCalls).toBe(1);
    expect(client.token).toBe('');
    expect(client.deviceId).toBe('');
    expect(readClientResumeEpoch(client)).toBeUndefined();
    expect(readRpcSync(Promise.resolve({}))).toBeUndefined();
    off();
  });
});
