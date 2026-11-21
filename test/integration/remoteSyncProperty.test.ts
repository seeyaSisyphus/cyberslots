import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { buildSyncEntityKey, resolveSyncTargetForRemoteEvent } from '@shared/remoteEventContracts';
import {
  reconcileVersionedRecord,
  type RemoteSyncEnvelopeMeta,
} from '@shared/remoteSync';
import type { RaceSnapshotCursor } from '@shared/raceSnapshotSync';
import { RemoteSessionResume } from '../../src/main/remote/remoteSessionResume';
import { RemoteSyncVersionTracker } from '../../src/main/remote/remoteSyncVersions';
import {
  applyRacePullList,
  reduceRaceUpdatedPush,
  type MobileRaceStateSlice,
} from '../../mobile/src/store/raceSnapshotReducer';
import { SyncRequestGate, type PullToken } from '../../mobile/src/store/syncRequestGate';
import type { RemoteRaceGroup } from '../../mobile/src/rpc/protocol';

// Production mutation checks are outside this task's explicitly single-file change boundary.

type CollectionLane = 'approvals' | 'sessions';

interface EntityValue {
  key: string;
  value: number;
}

interface CollectionFrame {
  lane: CollectionLane;
  key: string;
  value?: EntityValue;
  sync: RemoteSyncEnvelopeMeta;
}

interface CollectionPull {
  lane: CollectionLane;
  token: PullToken;
  items: EntityValue[];
  sync: RemoteSyncEnvelopeMeta;
}

type CollectionCommand =
  | { type: 'upsert'; lane: CollectionLane; id: string; value: number }
  | { type: 'delete'; lane: CollectionLane; id: string }
  | { type: 'capturePull'; lane: CollectionLane }
  | { type: 'deliverPull'; index: number }
  | { type: 'deliverPush'; index: number }
  | { type: 'duplicatePush'; index: number }
  | { type: 'dropPush'; index: number }
  | { type: 'restart' }
  | { type: 'reconcile'; lane: CollectionLane }
  | { type: 'unpair' };

const collectionLane = fc.constantFrom<CollectionLane>('approvals', 'sessions');
const entityId = fc.constantFrom('alpha', 'beta', 'gamma', 'delta');
const bufferIndex = fc.nat({ max: 1_000 });

const collectionCommand: fc.Arbitrary<CollectionCommand> = fc.oneof(
  fc.record({ type: fc.constant('upsert'), lane: collectionLane, id: entityId, value: fc.integer() }),
  fc.record({ type: fc.constant('delete'), lane: collectionLane, id: entityId }),
  fc.record({ type: fc.constant('capturePull'), lane: collectionLane }),
  fc.record({ type: fc.constant('deliverPull'), index: bufferIndex }),
  fc.record({ type: fc.constant('deliverPush'), index: bufferIndex }),
  fc.record({ type: fc.constant('duplicatePush'), index: bufferIndex }),
  fc.record({ type: fc.constant('dropPush'), index: bufferIndex }),
  fc.record({ type: fc.constant('restart') }),
  fc.record({ type: fc.constant('reconcile'), lane: collectionLane }),
  fc.record({ type: fc.constant('unpair') }),
);

function collectionKey(lane: CollectionLane, id: string): string {
  return lane === 'approvals' ? buildSyncEntityKey(id, 'approval') : id;
}

function mapOfEntities(items: readonly EntityValue[]): Map<string, EntityValue> {
  return new Map(items.map((item) => [item.key, item]));
}

function entityValues(map: ReadonlyMap<string, EntityValue>): Record<string, number> {
  return Object.fromEntries([...map.entries()].map(([key, item]) => [key, item.value]).sort(([a], [b]) => a.localeCompare(b)));
}

function expectSameEntity(before: ReadonlyMap<string, EntityValue>, after: ReadonlyMap<string, EntityValue>, key: string): void {
  expect(after.has(key)).toBe(before.has(key));
  if (before.has(key)) expect(after.get(key)).toEqual(before.get(key));
}

describe('remote sync collection reference model', () => {
  it('converges approvals and sessions exactly under loss, duplication, reordering, restarts, and resets', () => {
    fc.assert(
      fc.property(fc.array(collectionCommand, { minLength: 5, maxLength: 60 }), (commands) => {
        const resume = new RemoteSessionResume(() => 1_000);
        const versions = new RemoteSyncVersionTracker(() => resume.currentCursor().hostEpoch);
        const gate = new SyncRequestGate();
        gate.setAuthoritativeEpoch(resume.currentCursor().hostEpoch);

        const host: Record<CollectionLane, Map<string, EntityValue>> = {
          approvals: new Map(),
          sessions: new Map(),
        };
        const client: Record<CollectionLane, Map<string, EntityValue>> = {
          approvals: new Map(),
          sessions: new Map(),
        };
        const network: CollectionFrame[] = [];
        const delivered: CollectionFrame[] = [];
        const pulls: CollectionPull[] = [];

        const capturePull = (lane: CollectionLane): CollectionPull => ({
          lane,
          token: gate.beginPull(lane, '*'),
          items: [...host[lane].values()].map((item) => ({ ...item })),
          sync: versions.stampAuthoritative(lane, '*', true),
        });

        const deliverPull = (pull: CollectionPull): void => {
          const before = new Map(client[pull.lane]);
          const currentItems = [...before.values()];
          const beforeCursor = gate.getCursor(pull.lane);
          const priorByKey = { ...beforeCursor.byKeyRevision };
          const resolved = gate.resolveCollectionPull(
            pull.token,
            currentItems,
            pull.items,
            (item) => item.key,
            pull.sync,
          );

          if (!resolved.applied) {
            expect(entityValues(client[pull.lane])).toEqual(entityValues(before));
            return;
          }

          client[pull.lane] = mapOfEntities(resolved.items);
          for (const [key, revision] of Object.entries(priorByKey)) {
            if (revision > pull.sync.revision) expectSameEntity(before, client[pull.lane], key);
          }
          for (const revision of Object.values(gate.getCursor(pull.lane).byKeyRevision)) {
            expect(revision).toBeGreaterThan(pull.sync.revision);
          }
        };

        const deliverPush = (frame: CollectionFrame): void => {
          const accepted = gate.acceptPush(frame.lane, frame.key, frame.sync);
          if (!accepted.accept) return;
          if (frame.value) client[frame.lane].set(frame.key, { ...frame.value });
          else client[frame.lane].delete(frame.key);
        };

        for (const command of commands) {
          switch (command.type) {
            case 'upsert': {
              const key = collectionKey(command.lane, command.id);
              const value = { key, value: command.value };
              const method = command.lane === 'approvals' ? 'approval.new' : 'session.updated';
              const params = command.lane === 'approvals'
                ? { sessionId: command.id, requestId: 'approval', title: String(command.value) }
                : { id: command.id, title: String(command.value) };
              const sync = versions.stampEvent(method, params)!;
              host[command.lane].set(key, value);
              resume.recordBroadcast(method, params, sync);
              network.push({ lane: command.lane, key, value, sync });
              break;
            }
            case 'delete': {
              const key = collectionKey(command.lane, command.id);
              const method = command.lane === 'approvals' ? 'approval.resolved' : 'session.invalidate';
              const params = command.lane === 'approvals'
                ? { sessionId: command.id, requestId: 'approval' }
                : { sessionId: command.id };
              const sync = command.lane === 'approvals'
                ? versions.stampEvent(method, params)!
                : versions.next(command.lane, key);
              host[command.lane].delete(key);
              resume.recordBroadcast(method, params, sync);
              network.push({ lane: command.lane, key, sync });
              break;
            }
            case 'capturePull':
              pulls.push(capturePull(command.lane));
              break;
            case 'deliverPull':
              if (pulls.length > 0) deliverPull(pulls.splice(command.index % pulls.length, 1)[0]!);
              break;
            case 'deliverPush':
              if (network.length > 0) {
                const frame = network.splice(command.index % network.length, 1)[0]!;
                delivered.push(frame);
                deliverPush(frame);
              }
              break;
            case 'duplicatePush':
              if (delivered.length > 0) deliverPush(delivered[command.index % delivered.length]!);
              break;
            case 'dropPush':
              if (network.length > 0) network.splice(command.index % network.length, 1);
              break;
            case 'restart':
              resume.resetEpoch();
              gate.setAuthoritativeEpoch(resume.currentCursor().hostEpoch);
              break;
            case 'reconcile':
              deliverPull(capturePull(command.lane));
              break;
            case 'unpair':
              gate.resetAll();
              client.approvals.clear();
              client.sessions.clear();
              break;
          }
        }

        gate.setAuthoritativeEpoch(resume.currentCursor().hostEpoch);
        for (const frame of network.splice(0).reverse()) deliverPush(frame);
        for (const pull of pulls.splice(0).reverse()) deliverPull(pull);
        for (const lane of ['approvals', 'sessions'] as const) {
          deliverPull(capturePull(lane));
          expect(entityValues(client[lane])).toEqual(entityValues(host[lane]));
        }
      }),
      { numRuns: 120 },
    );
  });
});

type ActivityKind = 'browser' | 'computer';

interface ActivityValue {
  key: string;
  kind: ActivityKind;
  marker: number;
}

interface ApplyValue {
  engine: string;
  pending: number;
}

interface ActivityPull {
  token: PullToken;
  incoming: Record<string, ActivityValue>;
  sync: RemoteSyncEnvelopeMeta;
}

interface ApplyPull {
  token: PullToken;
  incoming: Record<string, ApplyValue>;
  sync: RemoteSyncEnvelopeMeta;
}

type RecordCommand =
  | { type: 'activity'; kind: ActivityKind; active: boolean; marker: number }
  | { type: 'apply'; engine: string; pending: number }
  | { type: 'captureActivity' }
  | { type: 'deliverActivity'; index: number }
  | { type: 'captureApply' }
  | { type: 'deliverApply'; index: number };

const recordCommand: fc.Arbitrary<RecordCommand> = fc.oneof(
  fc.record({
    type: fc.constant('activity'),
    kind: fc.constantFrom<ActivityKind>('browser', 'computer'),
    active: fc.boolean(),
    marker: fc.integer(),
  }),
  fc.record({
    type: fc.constant('apply'),
    engine: fc.constantFrom('codex', 'kimi', 'omp'),
    pending: fc.nat({ max: 30 }),
  }),
  fc.record({ type: fc.constant('captureActivity') }),
  fc.record({ type: fc.constant('deliverActivity'), index: bufferIndex }),
  fc.record({ type: fc.constant('captureApply') }),
  fc.record({ type: fc.constant('deliverApply'), index: bufferIndex }),
);

function recordFromMap<T>(map: ReadonlyMap<string, T>): Record<string, T> {
  return Object.fromEntries(map);
}

describe('remote sync scoped record reference model', () => {
  it('arbitrates browser/computer and subagentApply keys independently across delayed snapshots', () => {
    fc.assert(
      fc.property(fc.array(recordCommand, { minLength: 5, maxLength: 60 }), (commands) => {
        const resume = new RemoteSessionResume(() => 2_000);
        const versions = new RemoteSyncVersionTracker(() => resume.currentCursor().hostEpoch);
        const gate = new SyncRequestGate();
        gate.setAuthoritativeEpoch(resume.currentCursor().hostEpoch);
        const hostActivity = new Map<string, ActivityValue>();
        const clientActivity = new Map<string, ActivityValue>();
        const hostApply = new Map<string, ApplyValue>();
        const clientApply = new Map<string, ApplyValue>();
        const activityPulls: ActivityPull[] = [];
        const applyPulls: ApplyPull[] = [];

        const captureActivity = (): ActivityPull => ({
          token: gate.beginPull('toolActivity', 'scoped'),
          incoming: recordFromMap(hostActivity),
          sync: versions.stampAuthoritative('toolActivity', '*', true),
        });
        const captureApply = (): ApplyPull => ({
          token: gate.beginPull('subagentApply', '*'),
          incoming: recordFromMap(hostApply),
          sync: versions.stampAuthoritative('subagentApply', '*', true),
        });

        const deliverActivity = (pull: ActivityPull): void => {
          const before = new Map(clientActivity);
          const beforeCursor = gate.getCursor('toolActivity');
          const priorByKey = { ...beforeCursor.byKeyRevision };
          const scopedKeys = [buildSyncEntityKey('scoped', 'browser'), buildSyncEntityKey('scoped', 'computer')];
          const resolved = gate.resolveScopedRecordPull(
            pull.token,
            scopedKeys,
            recordFromMap(before),
            pull.incoming,
            pull.sync,
          );
          expect(resolved.applied).toBe(true);
          clientActivity.clear();
          for (const [key, value] of Object.entries(resolved.record)) clientActivity.set(key, value);

          for (const key of scopedKeys) {
            const priorRevision = Math.max(beforeCursor.authoritativeRevision, priorByKey[key] ?? 0);
            if (pull.sync.revision <= priorRevision) {
              expect(clientActivity.has(key)).toBe(before.has(key));
              if (before.has(key)) expect(clientActivity.get(key)).toEqual(before.get(key));
            } else {
              const incoming = pull.incoming[key];
              expect(clientActivity.has(key)).toBe(incoming !== undefined);
              if (incoming !== undefined) expect(clientActivity.get(key)).toEqual(incoming);
            }
          }
        };

        const deliverApply = (pull: ApplyPull): void => {
          const before = new Map(clientApply);
          const priorByKey = { ...gate.getCursor('subagentApply').byKeyRevision };
          const resolved = gate.resolveRecordPull(
            pull.token,
            recordFromMap(before),
            pull.incoming,
            pull.sync,
          );
          if (!resolved.applied) {
            expect(recordFromMap(clientApply)).toEqual(recordFromMap(before));
            return;
          }
          clientApply.clear();
          for (const [key, value] of Object.entries(resolved.record)) clientApply.set(key, value);
          for (const [key, revision] of Object.entries(priorByKey)) {
            if (revision <= pull.sync.revision) continue;
            expect(clientApply.has(key)).toBe(before.has(key));
            if (before.has(key)) expect(clientApply.get(key)).toEqual(before.get(key));
          }
          for (const revision of Object.values(gate.getCursor('subagentApply').byKeyRevision)) {
            expect(revision).toBeGreaterThan(pull.sync.revision);
          }
        };

        for (const command of commands) {
          switch (command.type) {
            case 'activity': {
              const key = buildSyncEntityKey('scoped', command.kind);
              const params = {
                sessionId: 'scoped',
                kind: command.kind,
                acting: command.active,
                running: command.active ? 1 : 0,
                at: command.marker,
              };
              const sync = versions.stampEvent('session.toolActivity', params)!;
              resume.recordBroadcast('session.toolActivity', params, sync);
              if (command.active) hostActivity.set(key, { key, kind: command.kind, marker: command.marker });
              else hostActivity.delete(key);
              const accepted = gate.acceptPush('toolActivity', key, sync);
              expect(accepted.accept).toBe(true);
              if (command.active) clientActivity.set(key, { key, kind: command.kind, marker: command.marker });
              else clientActivity.delete(key);
              break;
            }
            case 'apply': {
              const params = { engine: command.engine, pending: command.pending };
              const sync = versions.stampEvent('subagent.applyStatus', params)!;
              resume.recordBroadcast('subagent.applyStatus', params, sync);
              hostApply.set(command.engine, params);
              const accepted = gate.acceptPush('subagentApply', command.engine, sync);
              expect(accepted.accept).toBe(true);
              clientApply.set(command.engine, params);
              break;
            }
            case 'captureActivity':
              activityPulls.push(captureActivity());
              break;
            case 'deliverActivity':
              if (activityPulls.length > 0) {
                deliverActivity(activityPulls.splice(command.index % activityPulls.length, 1)[0]!);
              }
              break;
            case 'captureApply':
              applyPulls.push(captureApply());
              break;
            case 'deliverApply':
              if (applyPulls.length > 0) deliverApply(applyPulls.splice(command.index % applyPulls.length, 1)[0]!);
              break;
          }
        }

        for (const pull of activityPulls.splice(0).reverse()) deliverActivity(pull);
        for (const pull of applyPulls.splice(0).reverse()) deliverApply(pull);
        deliverActivity(captureActivity());
        deliverApply(captureApply());
        expect(recordFromMap(clientActivity)).toEqual(recordFromMap(hostActivity));
        expect(recordFromMap(clientApply)).toEqual(recordFromMap(hostApply));
      }),
      { numRuns: 120 },
    );
  });

  it('keeps a post-snapshot computer update while clearing the stale browser entry', () => {
    const resume = new RemoteSessionResume(() => 3_000);
    const versions = new RemoteSyncVersionTracker(() => resume.currentCursor().hostEpoch);
    const gate = new SyncRequestGate();
    gate.setAuthoritativeEpoch(resume.currentCursor().hostEpoch);
    const browserKey = buildSyncEntityKey('s1', 'browser');
    const computerKey = buildSyncEntityKey('s1', 'computer');
    const host = new Map<string, ActivityValue>();
    const client = new Map<string, ActivityValue>();

    const push = (kind: ActivityKind, marker: number | null): void => {
      const key = buildSyncEntityKey('s1', kind);
      const params = {
        sessionId: 's1',
        kind,
        acting: marker !== null,
        running: marker === null ? 0 : 1,
        at: marker ?? 0,
      };
      const sync = versions.stampEvent('session.toolActivity', params)!;
      if (marker === null) host.delete(key);
      else host.set(key, { key, kind, marker });
      const accepted = gate.acceptPush('toolActivity', key, sync);
      expect(accepted.accept).toBe(true);
      if (marker === null) client.delete(key);
      else client.set(key, { key, kind, marker });
    };

    push('browser', 1);
    push('computer', 2);

    const clearParams = { sessionId: 's1', kind: 'browser', acting: false, running: 0, at: 3 };
    const clearSync = versions.stampEvent('session.toolActivity', clearParams)!;
    host.delete(browserKey);
    resume.recordBroadcast('session.toolActivity', clearParams, clearSync);

    const token = gate.beginPull('toolActivity', 's1');
    const incoming = recordFromMap(host);
    const snapshotSync = versions.stampAuthoritative('toolActivity', '*', true);
    push('computer', 4);

    const resolved = gate.resolveScopedRecordPull(
      token,
      [browserKey, computerKey],
      recordFromMap(client),
      incoming,
      snapshotSync,
    );
    expect(resolved.applied).toBe(true);
    expect(resolved.record[browserKey]).toBeUndefined();
    expect(resolved.record[computerKey]).toEqual({ key: computerKey, kind: 'computer', marker: 4 });
  });

  it('rejects late E1 packets after E2 and leaves full and scoped records unchanged', () => {
    const gate = new SyncRequestGate();
    gate.setAuthoritativeEpoch('E1');
    const e1Apply: RemoteSyncEnvelopeMeta = { lane: 'subagentApply', producerEpoch: 'E1', revision: 1, key: 'codex' };
    expect(gate.acceptPush('subagentApply', 'codex', e1Apply).accept).toBe(true);
    gate.setAuthoritativeEpoch('E2');
    const e2Apply: RemoteSyncEnvelopeMeta = { lane: 'subagentApply', producerEpoch: 'E2', revision: 1, key: 'codex' };
    expect(gate.acceptPush('subagentApply', 'codex', e2Apply).accept).toBe(true);

    const lateApply: RemoteSyncEnvelopeMeta = { lane: 'subagentApply', producerEpoch: 'E1', revision: 99, key: 'codex' };
    const latePush = gate.acceptPush('subagentApply', 'codex', lateApply);
    expect(latePush.accept).toBe(false);
    expect(latePush.decision?.reason).toBe('epoch_mismatch');

    const current = { codex: { engine: 'codex', pending: 2 } };
    const lateRecord = reconcileVersionedRecord(
      gate.getCursor('subagentApply'),
      current,
      { codex: { engine: 'codex', pending: 99 } },
      lateApply,
      { expectedLane: 'subagentApply' },
    );
    expect(lateRecord.applied).toBe(false);
    expect(lateRecord.reason).toBe('retired_epoch');
    expect(lateRecord.record).toEqual(current);

    const activityKey = buildSyncEntityKey('s1', 'browser');
    const currentActivity = { [activityKey]: { key: activityKey, kind: 'browser' as const, marker: 2 } };
    const token = gate.beginPull('toolActivity', 's1');
    const lateActivity: RemoteSyncEnvelopeMeta = {
      lane: 'toolActivity',
      producerEpoch: 'E1',
      revision: 100,
      key: '*',
      authoritative: true,
    };
    const lateScoped = gate.resolveScopedRecordPull(token, [activityKey], currentActivity, {}, lateActivity);
    expect(lateScoped.applied).toBe(false);
    expect(lateScoped.record).toEqual(currentActivity);
  });
});

type ResumeCommand =
  | { type: 'session'; id: string; marker: number }
  | { type: 'xagent'; id: string; marker: number }
  | { type: 'race'; id: string; marker: number }
  | { type: 'activity'; id: string; kind: ActivityKind; marker: number }
  | { type: 'approval'; id: string; requestId: string; resolved: boolean; marker: number }
  | { type: 'stream'; id: string; progress: boolean; marker: number }
  | { type: 'settings'; marker: number }
  | { type: 'metrics'; marker: number }
  | { type: 'terminal'; id: string; marker: number };

interface ResumeEvent {
  method: string;
  params: unknown;
  sync?: RemoteSyncEnvelopeMeta;
}

interface ResumeEntity {
  method: string;
  params: unknown;
  present: boolean;
}

const resumeCommand: fc.Arbitrary<ResumeCommand> = fc.oneof(
  fc.record({ type: fc.constant('session'), id: entityId, marker: fc.integer() }),
  fc.record({ type: fc.constant('xagent'), id: entityId, marker: fc.integer() }),
  fc.record({ type: fc.constant('race'), id: entityId, marker: fc.integer() }),
  fc.record({
    type: fc.constant('activity'),
    id: entityId,
    kind: fc.constantFrom<ActivityKind>('browser', 'computer'),
    marker: fc.integer(),
  }),
  fc.record({
    type: fc.constant('approval'),
    id: entityId,
    requestId: fc.constantFrom('r0', 'r1'),
    resolved: fc.boolean(),
    marker: fc.integer(),
  }),
  fc.record({ type: fc.constant('stream'), id: entityId, progress: fc.boolean(), marker: fc.integer() }),
  fc.record({ type: fc.constant('settings'), marker: fc.integer() }),
  fc.record({ type: fc.constant('metrics'), marker: fc.integer() }),
  fc.record({ type: fc.constant('terminal'), id: entityId, marker: fc.integer() }),
);

function materializeResumeCommand(command: ResumeCommand): ResumeEvent {
  switch (command.type) {
    case 'session':
      return { method: 'session.updated', params: { id: command.id, title: String(command.marker) } };
    case 'xagent':
      return {
        method: 'xagent.tasksChanged',
        params: { parentSessionId: command.id, tasks: [{ taskId: 'task', marker: command.marker }] },
      };
    case 'race':
      return {
        method: 'race.updated',
        params: { raceId: command.id, producerEpoch: 1, seq: command.marker + 1, revision: command.marker + 1 },
      };
    case 'activity':
      return {
        method: 'session.toolActivity',
        params: { sessionId: command.id, kind: command.kind, acting: true, running: 1, at: command.marker },
      };
    case 'approval':
      return command.resolved
        ? { method: 'approval.resolved', params: { sessionId: command.id, requestId: command.requestId } }
        : {
            method: 'approval.new',
            params: { sessionId: command.id, requestId: command.requestId, title: String(command.marker) },
          };
    case 'stream':
      return command.progress
        ? {
            method: 'session.taskProgress',
            params: { sessionId: command.id, messageId: 'message', status: 'running', line: String(command.marker) },
          }
        : {
            method: 'session.stream',
            params: { sessionId: command.id, turnId: 1, append: String(command.marker) },
          };
    case 'settings':
      return { method: 'settings.updated', params: { themeMode: 'dark', marker: command.marker } };
    case 'metrics':
      return { method: 'device.metrics', params: { cpuPercent: command.marker } };
    case 'terminal':
      return { method: 'terminal.data', params: { sessionId: command.id, data: String(command.marker) } };
  }
}

function commandReferenceKey(command: ResumeCommand): string | null {
  switch (command.type) {
    case 'session': return `session:${command.id}`;
    case 'xagent': return `xagent:${command.id}`;
    case 'race': return `race:${command.id}`;
    case 'activity': return `activity:${command.id}\n${command.kind}`;
    case 'approval': return `approval:${command.id}\n${command.requestId}`;
    case 'settings': return 'settings';
    case 'stream':
    case 'metrics':
    case 'terminal':
      return null;
  }
}

function stringField(params: unknown, field: string): string | null {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return null;
  const value = (params as Record<string, unknown>)[field];
  return typeof value === 'string' && value ? value : null;
}

function eventReferenceKey(method: string, params: unknown): string | null {
  switch (method) {
    case 'session.updated': {
      const id = stringField(params, 'id');
      return id ? `session:${id}` : null;
    }
    case 'xagent.tasksChanged': {
      const id = stringField(params, 'parentSessionId');
      return id ? `xagent:${id}` : null;
    }
    case 'race.updated': {
      const id = stringField(params, 'raceId');
      return id ? `race:${id}` : null;
    }
    case 'session.toolActivity': {
      const id = stringField(params, 'sessionId');
      const kind = stringField(params, 'kind');
      return id && kind ? `activity:${id}\n${kind}` : null;
    }
    case 'approval.new':
    case 'approval.resolved': {
      const id = stringField(params, 'sessionId');
      const requestId = stringField(params, 'requestId');
      return id && requestId ? `approval:${id}\n${requestId}` : null;
    }
    case 'settings.updated':
      return 'settings';
    default:
      return null;
  }
}

describe('RemoteSessionResume reference model', () => {
  it('replays every latest entity without cross-entity loss and ignores ephemeral frames', () => {
    fc.assert(
      fc.property(
        fc.array(resumeCommand, { minLength: 5, maxLength: 60 }),
        fc.integer({ min: 0, max: 60 }),
        (commands, requestedCut) => {
          const resume = new RemoteSessionResume(() => 4_000);
          const versions = new RemoteSyncVersionTracker(() => resume.currentCursor().hostEpoch);
          const gate = new SyncRequestGate();
          gate.setAuthoritativeEpoch(resume.currentCursor().hostEpoch);
          const expected = new Map<string, ResumeEntity>();
          const mirror = new Map<string, ResumeEntity>();
          const cut = Math.min(requestedCut, commands.length);
          const suffixStreamSessions = new Set<string>();

          const applyToMirror = (event: ResumeEvent): void => {
            const key = eventReferenceKey(event.method, event.params);
            if (!key) return;
            const target = resolveSyncTargetForRemoteEvent(event.method, event.params);
            if (target) {
              const accepted = gate.acceptPush(target.lane, target.key, event.sync);
              expect(accepted.accept).toBe(true);
            }
            mirror.set(key, {
              method: event.method,
              params: event.params,
              present: event.method !== 'approval.resolved',
            });
          };

          const record = (command: ResumeCommand, deliver: boolean): void => {
            const event = materializeResumeCommand(command);
            const sync = versions.stampEvent(event.method, event.params);
            const before = resume.currentCursor();
            resume.recordBroadcast(event.method, event.params, sync);
            const after = resume.currentCursor();
            if (command.type === 'metrics' || command.type === 'terminal') {
              expect(after).toEqual(before);
              expect(resume.negotiate(before).status).toBe('up-to-date');
            } else {
              expect(after.seq).toBe(before.seq + 1);
            }

            const key = commandReferenceKey(command);
            if (key) {
              expected.set(key, {
                method: event.method,
                params: event.params,
                present: event.method !== 'approval.resolved',
              });
            }
            if (deliver) applyToMirror({ ...event, ...(sync ? { sync } : {}) });
          };

          for (let index = 0; index < cut; index += 1) record(commands[index]!, true);
          const disconnectCursor = resume.currentCursor();
          for (let index = cut; index < commands.length; index += 1) {
            const command = commands[index]!;
            if (command.type === 'stream') suffixStreamSessions.add(command.id);
            record(command, false);
          }

          const negotiated = resume.negotiate(disconnectCursor);
          expect(negotiated.status).not.toBe('stale');
          const replayed = negotiated.status === 'replayed' ? negotiated.events : [];
          expect(replayed.length).toBeLessThanOrEqual(commands.length);
          for (const event of replayed) {
            expect(['device.metrics', 'terminal.data', 'session.stream', 'session.taskProgress']).not.toContain(event.method);
            applyToMirror(event);
          }
          for (const sessionId of suffixStreamSessions) {
            expect(replayed.some((event) =>
              event.method === 'session.invalidate' && stringField(event.params, 'sessionId') === sessionId,
            )).toBe(true);
          }
          expect(mirror).toEqual(expected);
        },
      ),
      { numRuns: 120 },
    );
  });
});

type RaceCommand =
  | { type: 'push'; raceId: string; marker: number; advanceEpoch: boolean }
  | { type: 'capture' }
  | { type: 'deliver'; index: number };

interface RacePull {
  list: RemoteRaceGroup[];
  heads: Record<string, RaceSnapshotCursor>;
  baselineCursors: Record<string, RaceSnapshotCursor>;
}

const raceCommand: fc.Arbitrary<RaceCommand> = fc.oneof(
  fc.record({
    type: fc.constant('push'),
    raceId: fc.constantFrom('race-a', 'race-b', 'race-c', 'race-d'),
    marker: fc.integer(),
    advanceEpoch: fc.boolean(),
  }),
  fc.record({ type: fc.constant('capture') }),
  fc.record({ type: fc.constant('deliver'), index: bufferIndex }),
);

function makeRace(raceId: string, marker: number, head: RaceSnapshotCursor): RemoteRaceGroup {
  return {
    id: raceId,
    prompt: `prompt-${marker}-${head.revision}`,
    stage: 'planning',
    repairRound: 0,
    roles: {},
    sessions: {},
    roleViews: {},
    finalPlanVersion: 0,
    hasFinalPlan: false,
    awaitingDecision: false,
    awaitingFinalize: false,
    preJudgeReviewing: false,
    maxRepairRounds: 3,
    createdAt: 1,
    updatedAt: head.revision,
    producerEpoch: head.producerEpoch,
    seq: head.seq,
    revision: head.revision,
  };
}

function compareRaceCursors(a: RaceSnapshotCursor, b: RaceSnapshotCursor): number {
  if (a.producerEpoch !== b.producerEpoch) return a.producerEpoch < b.producerEpoch ? -1 : 1;
  if (a.seq !== b.seq) return a.seq < b.seq ? -1 : 1;
  if (a.revision !== b.revision) return a.revision < b.revision ? -1 : 1;
  return 0;
}

function cloneCursors(cursors: Readonly<Record<string, RaceSnapshotCursor>>): Record<string, RaceSnapshotCursor> {
  return Object.fromEntries(Object.entries(cursors).map(([id, cursor]) => [id, { ...cursor }]));
}

describe('race snapshot reducer membership reference model', () => {
  it('preserves post-baseline pushes and never downgrades newer cursors through delayed race.list pulls', () => {
    fc.assert(
      fc.property(fc.array(raceCommand, { minLength: 5, maxLength: 60 }), (commands) => {
        let state: MobileRaceStateSlice = { races: [], raceViewModels: {}, raceCursors: {} };
        const host = new Map<string, RemoteRaceGroup>();
        const heads = new Map<string, RaceSnapshotCursor>();
        const pulls: RacePull[] = [];
        let producerEpoch = 1;
        let revision = 0;

        for (const command of commands) {
          switch (command.type) {
            case 'push': {
              if (command.advanceEpoch) producerEpoch += 1;
              const previous = heads.get(command.raceId);
              const head: RaceSnapshotCursor = {
                producerEpoch,
                seq: previous?.producerEpoch === producerEpoch ? previous.seq + 1 : 1,
                revision: ++revision,
              };
              const race = makeRace(command.raceId, command.marker, head);
              heads.set(command.raceId, head);
              host.set(command.raceId, race);
              const reduced = reduceRaceUpdatedPush(state, {
                raceId: command.raceId,
                producerEpoch,
                seq: head.seq,
                revision: head.revision,
                race,
              });
              expect(reduced.nextState).toBeDefined();
              expect(reduced.fetchRaceId).toBeUndefined();
              expect(reduced.refetchAll).toBeUndefined();
              state = reduced.nextState!;
              break;
            }
            case 'capture':
              pulls.push({
                list: [...host.values()].map((race) => ({ ...race })),
                heads: cloneCursors(Object.fromEntries(heads)),
                baselineCursors: cloneCursors(state.raceCursors),
              });
              break;
            case 'deliver': {
              if (pulls.length === 0) break;
              const pull = pulls.splice(command.index % pulls.length, 1)[0]!;
              const before = state;
              state = applyRacePullList(state, pull.list, undefined, { baselineCursors: pull.baselineCursors });

              for (const [raceId, currentHead] of heads) {
                const capturedHead = pull.heads[raceId];
                if (capturedHead && compareRaceCursors(currentHead, capturedHead) <= 0) continue;
                expect(state.races.find((race) => race.id === raceId)).toEqual(host.get(raceId));
                expect(state.raceCursors[raceId]).toEqual(currentHead);
              }

              for (const previousRace of before.races) {
                const currentCursor = before.raceCursors[previousRace.id];
                if (!currentCursor) continue;
                const baseline = pull.baselineCursors[previousRace.id];
                if (!baseline || compareRaceCursors(currentCursor, baseline) > 0) {
                  expect(state.races.find((race) => race.id === previousRace.id)).toEqual(previousRace);
                  expect(state.raceCursors[previousRace.id]).toEqual(currentCursor);
                }
                const incoming = pull.list.find((race) => race.id === previousRace.id);
                if (!incoming || incoming.producerEpoch === undefined || incoming.seq === undefined) continue;
                const incomingHead: RaceSnapshotCursor = {
                  producerEpoch: incoming.producerEpoch,
                  seq: incoming.seq,
                  revision: incoming.revision ?? 0,
                };
                if (compareRaceCursors(incomingHead, currentCursor) < 0) {
                  expect(state.races.find((race) => race.id === previousRace.id)).toEqual(previousRace);
                  expect(state.raceCursors[previousRace.id]).toEqual(currentCursor);
                }
              }
              break;
            }
          }
        }

        state = applyRacePullList(state, [...host.values()], undefined, {
          baselineCursors: cloneCursors(state.raceCursors),
        });
        expect(state.races.map((race) => race.id).sort()).toEqual([...host.keys()].sort());
        for (const [raceId, hostRace] of host) {
          expect(state.races.find((race) => race.id === raceId)).toEqual(hostRace);
          expect(state.raceCursors[raceId]).toEqual(heads.get(raceId));
        }
      }),
      { numRuns: 120 },
    );
  });
});
