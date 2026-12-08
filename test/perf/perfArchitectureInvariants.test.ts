// @vitest-environment jsdom
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { checkChannelPayload, PerfBudgetViolationError } from '@shared/channelPerfPolicy';
import { ENGINE_EVENT_OWNERSHIP } from '@shared/engineEventOwnership';
import { ENGINE_EVENT_PERF_POLICY, isBatchableUiEventType, type EngineEventType } from '@shared/engineEventPerfPolicy';
import { REMOTE_EVENT_CONTRACTS } from '@shared/remoteEventContracts';
import { SessionScopedRegistry } from '@shared/sessionScopedRegistry';
import type { EngineEvent, EngineEventEnvelope, RemoteSettings, SessionMeta } from '@shared/types';
import WebSocket from 'ws';

vi.mock('electron', () => ({
  app: { getName: () => 'CyberSlots', getVersion: () => '0.1.0', getPath: () => '/tmp/cyberslots-test-data' },
  BrowserWindow: class {},
  powerMonitor: { on: vi.fn(), off: vi.fn() },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('../../src/main/log/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/renderer/src/log/logger', () => ({ rlog: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), flush: vi.fn() } }));

import { ipcMain } from 'electron';

import { MessageStore } from '../../src/main/engine/messageStore';
import { inspectUnoffloadedLargeFields } from '../../src/main/engine/transcriptSidecar';
import { RAW_EVENT_HIGH_WATER_BYTES, RelayLeg } from '../../src/main/remote/relayLeg';
import { SessionEventRouter } from '../../src/main/engine/session/sessionEventRouter';
import type { EventRouterHost } from '../../src/main/engine/session/sessionRouterTypes';
import { handleIpc } from '../../src/main/util/ipcHandle';
import { sendToRenderer } from '../../src/main/util/ipcSend';
import { RemoteService, resetRemotePerfGuardsForTest, type RemoteServiceDeps } from '../../src/main/remote/remoteService';
import type { SettingsStore } from '../../src/main/config/settings';
import { log } from '../../src/main/log/logger';
import { applyEnvelopeBatch, useChatStore } from '../../src/renderer/src/store/chatStore';
import {
  activityLatestTurn,
  activityTerminalSessions,
  changePreviewSeq,
  chatRuntimeSessionStats,
  cleanupSessionRuntime,
  estimateMessagesBytes,
  evictSessionHistories,
  historyTouchedAt,
  persistSessionEffort,
  pinnedHistories,
  resetQueueDispatchForTest,
  sampleUnknownMessageFieldBytes,
} from '../../src/renderer/src/store/chatStoreRuntime';
import { desktopEnvelopeStateStats } from '../../src/renderer/src/store/desktopEventProjector';
import { largePayload, makePerfTempDir, runExposeGcProbe, textMessage } from './helpers';

const tempDirs: string[] = [];
const stores: MessageStore[] = [];

function meta(id: string): SessionMeta {
  return {
    id,
    engine: 'kimi',
    title: id,
    cwd: '/tmp/ws',
    chatMode: 'work',
    modelId: 'm0',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
  };
}

function eventFor(type: EngineEventType, sessionId: string, frame: number): EngineEvent {
  switch (type) {
    case 'text.delta': return { type, turnId: 1, text: 'x', messageId: `m-${sessionId}` };
    case 'thinking.delta': return { type, turnId: 1, text: 't', messageId: `th-${sessionId}` };
    case 'tool.upsert': return { type, turnId: 1, toolCallId: `tc-${sessionId}-${frame}`, title: 'tool', status: 'completed' };
    case 'plan.update': return { type, turnId: 1, entries: [] };
    case 'usage.update': return { type, used: frame, size: 1000 };
    case 'system.notice': return { type, turnId: 1, text: 'notice' };
    case 'session.shadowRefusal': return { type, refusal: null };
    case 'background.status': return { type, change: 'reset', alive: 0, pending: 0 };
    case 'background.tasks': return { type, snapshot: { sessionId, generation: 1, tasks: [], revision: frame, structuralRevision: frame, activeCount: 0, updatedAt: frame } };
    case 'subagents.update': return { type, applied: true };
    case 'subagents.conflict': return { type, active: false };
    case 'thinking.update': return { type, current: 'low', available: ['low'] };
    case 'commands.update': return { type, commands: [] };
    case 'swarm.update': return { type, active: false };
    case 'tower.snapshot': return { type, snapshot: {} as never };
    case 'tower.members': return { type, running: 0, total: 0 };
    case 'cron.enqueue': return { type, text: 'queued' };
    case 'remote.enqueue': return { type, text: 'queued', clientId: `client-${frame}` };
    case 'remote.steer': return { type, id: `queue-${frame}`, text: 'queued' };
    case 'remote.remove': return { type, id: `queue-${frame}` };
    case 'remote.move': return { type, id: `queue-${frame}`, to: 0 };
    default: throw new Error(`unexpected batch event ${type}`);
  }
}

function envelopeFor(type: EngineEventType, sessionId: string, frame: number): EngineEventEnvelope {
  const event = eventFor(type, sessionId, frame);
  if (type === 'text.delta') return { sessionId, ts: frame, event, ops: [{ op: 'appendText', id: `m-${sessionId}`, text: 'x' }] };
  return { sessionId, ts: frame, event };
}

function seedSessions(ids: string[]): void {
  useChatStore.setState({
    activeSessionId: null,
    sessions: ids.map(meta),
    ui: Object.fromEntries(ids.map((id) => [id, {
      hydrated: false,
      messages: [textMessage(`m-${id}`, '')],
      models: { current: 'm0', available: ['m0'] },
      modes: { current: 'default', available: ['default'], planMode: false },
      commands: [],
      lastActivityAt: 0,
    }])),
    goals: {},
    turnRetry: {},
    dispatching: {},
    queues: {},
  } as never);
  useChatStore.setState({ hydrateSession: vi.fn(async () => undefined) } as never);
  (window as unknown as { cyberslots: unknown }).cyberslots = {
    sessionMessagesGet: vi.fn(async () => []),
    sessionMarkRead: vi.fn(async () => undefined),
    sessionWarmUp: vi.fn(async () => undefined),
    sessionSetEffort: vi.fn(async () => undefined),
  };
}

function makeRemoteService(): RemoteService {
  const remote: RemoteSettings = {
    enabled: true,
    relayUrl: 'wss://example.com/ws',
    hostId: 'b1ee489f-60a4-4670-82ef-2f341d21f032',
    hostSecretEncrypted: '',
    devices: [],
    deviceTrustHours: 168,
  };
  let current = { remote };
  const settings = {
    get: () => current,
    set: (patch: Partial<typeof current>) => {
      current = { ...current, ...patch };
      return current;
    },
  } as unknown as SettingsStore;
  const deps: RemoteServiceDeps = {
    settings,
    sessions: {} as RemoteServiceDeps['sessions'],
    notifications: {} as RemoteServiceDeps['notifications'],
    cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
  };
  return new RemoteService(deps, () => undefined);
}

function attachAuthedConn(svc: RemoteService) {
  const sendRaw = vi.fn((_frame: unknown) => true);
  const conn = {
    connId: 'r0:c1',
    rawConnId: 'c1',
    authed: true,
    deviceId: 'device-1',
    authFailures: 0,
    lastSeenAt: Date.now(),
    leg: { sendRaw } as unknown as RelayLeg,
    rate: { tokens: 90, lastAt: Date.now(), overLimitStreak: 0, limited: 0, limitedByMethod: new Map(), limitedSince: Date.now() },
  };
  (svc as unknown as { conns: Map<string, typeof conn> }).conns.set(conn.connId, conn);
  return sendRaw;
}

beforeEach(() => {
  resetQueueDispatchForTest();
  resetRemotePerfGuardsForTest();
  historyTouchedAt.clear();
  pinnedHistories.clear();
  activityLatestTurn.clear();
  activityTerminalSessions.clear();
  changePreviewSeq.clear();
  vi.clearAllMocks();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const id of Object.keys(useChatStore.getState().ui)) cleanupSessionRuntime(id);
  for (const store of stores.splice(0)) await store.flushAll().catch(() => undefined);
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('I1 · engine event policy invariants', () => {
  it('covers every owned event and preserves final content, order and queue-only isolation', async () => {
    const types = Object.keys(ENGINE_EVENT_OWNERSHIP) as EngineEventType[];
    expect(Object.keys(ENGINE_EVENT_PERF_POLICY).sort()).toEqual([...types].sort());
    const batchTypes = types.filter(isBatchableUiEventType);
    const ids = Array.from({ length: 16 }, (_, index) => `s-${index}`);
    seedSessions(ids);
    let setCalls = 0;
    const countedSet: typeof useChatStore.setState = ((partial: unknown) => {
      setCalls += 1;
      return useChatStore.setState(partial as never);
    }) as typeof useChatStore.setState;
    const envelopes = [envelopeFor('text.delta', 's-0', 0), ...batchTypes.map((type, index) => envelopeFor(type, ids[index % ids.length]!, Math.floor(index / ids.length)))];
    envelopes.push({
      sessionId: 's-0', ts: 99,
      event: { type: 'text.delta', turnId: 1, text: 'y', messageId: 'm-s-0' },
      ops: [{ op: 'appendText', id: 'm-s-0', text: 'y' }],
    });
    applyEnvelopeBatch(countedSet, useChatStore.getState, envelopes);
    expect(setCalls).toBe(1);
    expect(useChatStore.getState().hydrateSession).not.toHaveBeenCalled();
    expect(useChatStore.getState().ui['s-0']?.messages).toHaveLength(1);
    expect(useChatStore.getState().ui['s-0']?.messages[0]).toMatchObject({ kind: 'text', text: 'xy' });

    const queueTypes = batchTypes.filter((type) => ENGINE_EVENT_PERF_POLICY[type].batchMode === 'queue-only-batch');
    seedSessions(ids);
    setCalls = 0;
    applyEnvelopeBatch(countedSet, useChatStore.getState, queueTypes.map((type, index) => ({
      ...envelopeFor(type, ids[index]!, index),
      runtimePatch: { usage: { used: 999, size: 1000 } } as never,
    })));
    expect(setCalls).toBe(1);
    for (const id of ids) {
      expect(useChatStore.getState().ui[id]?.models.current).toBe('m0');
      expect(useChatStore.getState().ui[id]?.usage).toBeUndefined();
    }
  });
});

describe('I2 · remote backpressure invariants', () => {
  it('matches every declared policy with measured high-water behavior', () => {
    for (const [method, contract] of Object.entries(REMOTE_EVENT_CONTRACTS)) {
      const leg = new RelayLeg('ws://127.0.0.1:0/ws', 'r0', {
        resolveAuth: () => ({ hostId: 'h', secret: 's' }), alive: () => true,
        onMessage: () => undefined, onOpen: () => undefined, onClose: () => undefined, onState: () => undefined,
      });
      const send = vi.fn();
      (leg as unknown as { ws: unknown }).ws = {
        readyState: WebSocket.OPEN,
        bufferedAmount: RAW_EVENT_HIGH_WATER_BYTES + 1,
        send,
        terminate: vi.fn(),
      };
      const sent = leg.sendRaw({ v: 1, conn: 'c', rpc: { jsonrpc: '2.0', method, params: {} } });
      const shed = contract.backpressure === 'shed-ephemeral' || contract.backpressure === 'drop-frame';
      expect(sent, method).toBe(!shed);
      expect(send.mock.calls).toHaveLength(shed ? 0 : 1);
    }
  });
});

describe('I3 · unknown payload invariants', () => {
  it('captures large and wide fields, enforces the real 24MiB eviction and inspects real snapshots', async () => {
    const messages = Array.from({ length: 7 }, (_, index) => {
      const message = textMessage(`m-${index}`, '', false);
      let payload: Record<string, unknown> = { value: largePayload(2 * 1024 * 1024) };
      for (let depth = 0; depth < 3; depth += 1) payload = { nested: payload };
      Object.assign(message, { futurePayload: payload });
      return message;
    });
    expect(estimateMessagesBytes(messages)).toBeGreaterThan(24 * 1024 * 1024);
    expect(inspectUnoffloadedLargeFields(messages)).toHaveLength(7);
    const ids = ['active-s', ...messages.map((_, index) => `idle-${index}`)];
    seedSessions(ids);
    for (const [index, id] of ids.entries()) {
      historyTouchedAt.set(id, index);
      useChatStore.setState((state) => ({
        ui: {
          ...state.ui,
          [id]: { ...state.ui[id]!, messages: index === 0 ? [] : [messages[index - 1]!] },
        },
      }));
    }
    evictSessionHistories((fn) => useChatStore.setState(fn), useChatStore.getState);
    expect(useChatStore.getState().ui['idle-0']?.messages).toHaveLength(0);
    expect(useChatStore.getState().ui['idle-6']?.messages).toHaveLength(1);

    const wide = Object.assign(textMessage('wide', '', false), {
      futurePayload: Object.fromEntries(Array.from({ length: 256 }, (_, index) => [`field-${index}`, 'x'.repeat(1024)])),
    });
    const bounded = sampleUnknownMessageFieldBytes(wide);
    expect(bounded.nodes).toBeLessThanOrEqual(128);
    expect(bounded.truncated).toBe(true);

    const dir = makePerfTempDir('cs-perf-invariants-');
    tempDirs.push(dir);
    const store = new MessageStore(() => dir);
    stores.push(store);
    store.replaceAll('large', messages.slice(0, 1));
    await store.snapshot('large', { awaitFresh: true });
    expect(log.warn).toHaveBeenCalledWith('perf.store', 'unoffloaded large field', expect.objectContaining({ sessionId: 'large', messageId: 'm-0' }));
  });
});

describe('I4 · session lifecycle invariants', () => {
  it('leaves zero structural residue after 100 create/stream/switch/delete rounds with reused runtimes', async () => {
    const dir = makePerfTempDir('cs-perf-invariants-');
    tempDirs.push(dir);
    const store = new MessageStore(() => dir);
    stores.push(store);
    const registry = new SessionScopedRegistry({ evictionPolicy: { kind: 'session-bound' } });
    const map = registry.createMap<string, Uint8Array>();
    const set = registry.createSet<string>();
    const router = new SessionEventRouter({} as EventRouterHost);
    const internals = router as unknown as {
      runtimeFolds: Map<string, unknown>;
      adapterEpochWarnAt: Map<string, number>;
      adapterEpochDropsSinceWarn: Map<string, number>;
      localListeners: Map<string, Set<() => void>>;
      sequencer: { next(sessionId: string): unknown; peekSeq(sessionId: string): number };
    };
    for (let round = 0; round < 100; round += 1) {
      const id = `session-${round}`;
      seedSessions([id]);
      useChatStore.getState().selectSession(id);
      const mixed: EngineEventEnvelope[] = [
        { sessionId: id, producerEpoch: 1, seq: 1, ts: 1, event: { type: 'text.delta', turnId: 1, text: 'x' }, ops: [{ op: 'appendText', id: `m-${id}`, text: 'x' }] },
        { sessionId: id, producerEpoch: 1, seq: 3, ts: 2, event: { type: 'thinking.delta', turnId: 1, text: 't' } },
        { sessionId: id, producerEpoch: 1, seq: 4, ts: 3, event: { type: 'tool.upsert', turnId: 1, toolCallId: `tc-${id}`, title: 'tool', status: 'completed' } },
        { sessionId: id, producerEpoch: 1, seq: 5, ts: 4, event: { type: 'usage.update', used: round, size: 1000 } },
        { sessionId: id, producerEpoch: 1, seq: 6, ts: 5, event: { type: 'background.status', change: 'started', alive: 1, pending: 0 } },
      ];
      applyEnvelopeBatch(useChatStore.setState, useChatStore.getState, mixed);
      expect(desktopEnvelopeStateStats().cursors).toBeGreaterThan(0);
      expect(desktopEnvelopeStateStats().gapBuffers).toBeGreaterThan(0);
      pinnedHistories.add(id);
      activityLatestTurn.set(id, round);
      activityTerminalSessions.add(id);
      changePreviewSeq.set(id, round);
      persistSessionEffort(id, 'high');
      map.set(id, new Uint8Array(1024));
      set.add(id);
      registry.createTimer(id, vi.fn(), 1000);
      internals.runtimeFolds.set(id, {});
      internals.adapterEpochWarnAt.set(id, round);
      internals.adapterEpochDropsSinceWarn.set(id, 1);
      internals.localListeners.set(id, new Set([vi.fn()]));
      internals.sequencer.next(id);
      store.replaceAll(id, [textMessage(`m-${id}`, 'x', false)]);
      await store.snapshot(id, { awaitFresh: true });

      expect(chatRuntimeSessionStats(id)).toMatchObject({ effortWriteChains: 1, changePreviewSeq: 1 });
      router.forgetSession(id);
      expect(internals.runtimeFolds.size + internals.adapterEpochWarnAt.size + internals.adapterEpochDropsSinceWarn.size + internals.localListeners.size).toBe(0);
      expect(internals.sequencer.peekSeq(id)).toBe(0);
      registry.disposeSession(id);
      expect(registry.stats()).toMatchObject({ entries: 0, sessions: 0, timers: 0 });
      cleanupSessionRuntime(id);
      expect(desktopEnvelopeStateStats()).toEqual({ cursors: 0, gapBuffers: 0 });
      expect(chatRuntimeSessionStats(id)).toEqual({ effortWriteChains: 0, changePreviewSeq: 0, modelSwitchSeq: 0, inFlightHydrate: 0, activityPendingLabels: 0, activityThrottleTimers: 0, cancelWatchdogs: 0, modelSwitchTracks: 0, hydrateSeq: 0 });
      expect(historyTouchedAt.has(id)).toBe(false);
      expect(pinnedHistories.has(id)).toBe(false);
      expect(activityLatestTurn.has(id)).toBe(false);
      expect(activityTerminalSessions.has(id)).toBe(false);
      await store.delete(id);
      expect(store.residentStats()).toMatchObject({ sessions: 0, pendingEvict: 0 });
      const ledgers = store as unknown as { revFloor: Map<string, number>; stateGen: Map<string, number>; deleteGen: Map<string, number>; loadingStates: Map<string, unknown>; deleting: Set<string> };
      expect([ledgers.revFloor.has(id), ledgers.stateGen.has(id), ledgers.deleteGen.has(id), ledgers.loadingStates.has(id), ledgers.deleting.has(id)]).toEqual([false, false, false, false, false]);
    }
  });

  it('measures arrayBuffers with a reused registry and proves the leak detector can fail', () => {
    const registryUrl = pathToFileURL(join(process.cwd(), 'src/shared/sessionScopedRegistry.ts')).href;
    const result = runExposeGcProbe<{ rounds: number; payloadBytes: number; arrayBuffersGrowth: number }>(`
      const fs = await import('node:fs');
      const ts = await import('typescript');
      const source = fs.readFileSync(${JSON.stringify(fileURLToPath(registryUrl))}, 'utf8');
      const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
      const { SessionScopedRegistry } = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));
      const payloadBytes = 1024 * 1024;
      const registry = new SessionScopedRegistry({ evictionPolicy: { kind: 'session-bound' } });
      const map = registry.createMap();
      const set = registry.createSet();
      let baseline = 0;
      for (let round = 1; round <= 30; round++) {
        const id = 'session-' + round;
        map.set(id, new Uint8Array(payloadBytes));
        set.add(id);
        registry.createTimer(id, () => {}, 1000);
        registry.disposeSession(id);
        const stats = registry.stats();
        if (stats.entries !== 0 || stats.timers !== 0 || stats.sessions !== 0) throw new Error('residue at round ' + round);
        if (round === 10 || round === 30) {
          global.gc(); global.gc();
          const usage = process.memoryUsage();
          if (round === 10) baseline = usage.arrayBuffers;
          else process.stdout.write(JSON.stringify({ rounds: round, payloadBytes, arrayBuffersGrowth: Math.max(0, usage.arrayBuffers - baseline) }));
        }
      }
    `);
    expect(result.rounds).toBe(30);
    expect(result.arrayBuffersGrowth).toBeLessThan(2 * result.payloadBytes);

    const leakControl = runExposeGcProbe<{ growth: number }>(`
      const kept = [];
      let baseline = 0;
      for (let round = 1; round <= 30; round++) {
        kept.push(new Uint8Array(1024 * 1024));
        if (round === 10 || round === 30) {
          global.gc(); global.gc();
          const usage = process.memoryUsage().arrayBuffers;
          if (round === 10) baseline = usage;
          else process.stdout.write(JSON.stringify({ growth: Math.max(0, usage - baseline) }));
        }
      }
    `);
    expect(leakControl.growth).toBeGreaterThan(2 * 1024 * 1024);
  });
});

describe('I5 · strict performance gates', () => {
  it('uses real IPC/RPC/snapshot entries and restores warning-only business behavior when strict is disabled', async () => {
    const large = largePayload(300 * 1024);
    for (const transport of ['ipc', 'rpc'] as const) {
      expect(() => checkChannelPayload(transport, transport === 'ipc' ? 'session:list' : 'session.list', large, { CS_PERF_STRICT: '1', NODE_ENV: 'development' })).toThrow(PerfBudgetViolationError);
      expect(checkChannelPayload(transport, transport === 'ipc' ? 'session:list' : 'session.list', large, { CS_PERF_STRICT: '0', NODE_ENV: 'development' }).violation).toBeInstanceOf(PerfBudgetViolationError);
    }

    vi.stubEnv('CS_PERF_STRICT', '1');
    vi.stubEnv('NODE_ENV', 'development');
    handleIpc('perf:strict-bloat', () => large);
    let handler = vi.mocked(ipcMain.handle).mock.calls.at(-1)?.[1];
    await expect(handler!({}, {})).rejects.toBeInstanceOf(PerfBudgetViolationError);
    vi.stubEnv('CS_PERF_STRICT', '0');
    await expect(handler!({}, {})).resolves.toBe(large);
    expect(log.warn).toHaveBeenCalledWith('perf.ipc', 'payload bloat', expect.objectContaining({ channel: 'perf:strict-bloat' }));

    const dir = makePerfTempDir('cs-perf-strict-');
    tempDirs.push(dir);
    const store = new MessageStore(() => dir);
    stores.push(store);
    const message = Object.assign(textMessage('large', '', false), { futurePayload: largePayload(64 * 1024) });
    store.replaceAll('strict', [message]);
    await store.whenIdle('strict');
    vi.clearAllMocks();
    store.append('strict', Object.assign(textMessage('large-next', '', false), { futurePayload: largePayload(64 * 1024) }));
    vi.stubEnv('CS_PERF_STRICT', '1');
    await expect(store.snapshot('strict', { awaitFresh: true })).rejects.toBeInstanceOf(PerfBudgetViolationError);
    vi.stubEnv('CS_PERF_STRICT', '0');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    await expect(store.snapshot('strict', { awaitFresh: true })).resolves.toBeUndefined();
    clock.mockRestore();
    expect(log.warn).toHaveBeenCalledWith('perf.store', 'unoffloaded large field', expect.objectContaining({ sessionId: 'strict' }));

    const svc = makeRemoteService();
    const sendRaw = attachAuthedConn(svc);
    vi.spyOn(svc.rpc, 'handle').mockResolvedValue(large);
    const invoke = () => (svc as unknown as { handleClientRpc: (connId: string, rpc: { method: string; id: number }) => Promise<void> })
      .handleClientRpc('r0:c1', { method: 'session.list', id: 1 });
    vi.stubEnv('CS_PERF_STRICT', '1');
    await expect(invoke()).rejects.toBeInstanceOf(PerfBudgetViolationError);
    expect(sendRaw.mock.calls.at(-1)?.[0]).toMatchObject({ rpc: { id: 1, error: { message: 'perf_budget_exceeded' } } });
    vi.stubEnv('CS_PERF_STRICT', '0');
    await expect(invoke()).resolves.toBeUndefined();
    expect(sendRaw.mock.calls.at(-1)?.[0]).toMatchObject({ rpc: { id: 1, result: large } });

    vi.stubEnv('CS_PERF_STRICT', '1');
    for (let index = 0; index < 60; index += 1) svc.pushTo('r0:c1', 'session.listChanged', {});
    expect(() => svc.pushTo('r0:c1', 'session.listChanged', {})).toThrow(PerfBudgetViolationError);
    vi.stubEnv('CS_PERF_STRICT', '0');
    resetRemotePerfGuardsForTest();
    for (let index = 0; index <= 60; index += 1) svc.pushTo('r0:c1', 'session.listChanged', {});
    expect(log.warn).toHaveBeenCalledWith('perf.remote', 'push flood', expect.objectContaining({ method: 'session.listChanged', frames: 61 }));
    svc.dispose();

    const send = vi.fn();
    const win = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send } } as never;
    for (let index = 0; index < 61; index += 1) {
      expect(() => sendToRenderer(win, 'ordered-stream', index, { mode: 'ordered-stream' })).not.toThrow();
    }
    expect(send).toHaveBeenCalledTimes(61);
  });
});
