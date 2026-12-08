// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import { readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta, SubagentTranscriptEntry, UnifiedMessage, UsageRow } from '@shared/types';
import { sessionPolicyFor } from '@shared/sessionPolicy';
import { mergeSlidingTail } from '@shared/messageFoldHelpers';
import WebSocket from 'ws';

const telemetry = vi.hoisted(() => ({ applyOpsTolerant: 0, diffMessages: 0, syncReads: 0, sidecarReads: 0 }));
vi.mock('@shared/messageOps', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shared/messageOps')>();
  return {
    ...actual,
    applyOpsTolerant: (...args: Parameters<typeof actual.applyOpsTolerant>) => {
      telemetry.applyOpsTolerant += 1;
      return actual.applyOpsTolerant(...args);
    },
    diffMessages: (...args: Parameters<typeof actual.diffMessages>) => {
      telemetry.diffMessages += 1;
      return actual.diffMessages(...args);
    },
  };
});
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: vi.fn((...args: Parameters<typeof actual.readFileSync>) => {
      telemetry.syncReads += 1;
      return actual.readFileSync(...args);
    }),
  };
});
vi.mock('../../src/main/engine/transcriptSidecar', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/engine/transcriptSidecar')>();
  return {
    ...actual,
    readTranscriptSidecarAsync: (...args: Parameters<typeof actual.readTranscriptSidecarAsync>) => {
      telemetry.sidecarReads += 1;
      return actual.readTranscriptSidecarAsync(...args);
    },
  };
});
vi.mock('../../src/main/log/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/renderer/src/log/logger', () => ({ rlog: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), flush: vi.fn() } }));

import { applyEnvelopeBatch, useChatStore } from '../../src/renderer/src/store/chatStore';
import { cleanupSessionRuntime, estimateMessagesBytes, evictSessionHistories, historyTouchedAt, MAX_RESIDENT_HISTORIES, MAX_RESIDENT_HISTORY_BYTES } from '../../src/renderer/src/store/chatStoreRuntime';
import { MessageStore } from '../../src/main/engine/messageStore';
import { SessionUsageRuntimeCoordinator, type UsageRuntimeHost } from '../../src/main/engine/session/sessionUsageRuntimeCoordinator';
import { reconcilePersistedMessages } from '../../src/main/engine/session/sessionPersistenceHelpers';
import { RelayLeg, RAW_CRITICAL_HIGH_WATER_BYTES, RAW_EVENT_HIGH_WATER_BYTES } from '../../src/main/remote/relayLeg';
import { createTestLiveSession } from '../helpers/engineCompatibility/adapterTestSeams';
import { createInterleavedEnvelopes, makePerfTempDir, runExposeGcProbe, textMessage } from './helpers';

const tempRoots: string[] = [];
const stores: MessageStore[] = [];

function root(): string {
  const dir = makePerfTempDir('cs-perf-budget-');
  tempRoots.push(dir);
  return dir;
}

function storeAt(dir: string, reconcile?: (messages: UnifiedMessage[], sessionId: string) => UnifiedMessage[]): MessageStore {
  const store = new MessageStore(() => dir, reconcile);
  stores.push(store);
  return store;
}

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

function runInterleaved(sessionCount: number, framesPerSession: number) {
  const ids = Array.from({ length: sessionCount }, (_, index) => `s-${index}`);
  const ui = Object.fromEntries(ids.map((id) => [id, {
    hydrated: false,
    messages: [textMessage(`m-${id}`, '')],
    models: { current: 'm0', available: ['m0'] },
    modes: { current: 'default', available: ['default'], planMode: false },
    commands: [],
    lastActivityAt: 0,
  }]));
  useChatStore.setState({ sessions: ids.map(meta), ui, goals: {}, turnRetry: {}, dispatching: {}, queues: {} } as never);
  const hydrate = vi.fn();
  const sessionMessagesGet = vi.fn(async () => []);
  useChatStore.setState({ hydrateSession: hydrate } as never);
  (window as unknown as { cyberslots: unknown }).cyberslots = { sessionMessagesGet, sessionMarkRead: vi.fn(async () => undefined) };
  let setCalls = 0;
  const countedSet: typeof useChatStore.setState = ((partial: unknown) => {
    setCalls += 1;
    return useChatStore.setState(partial as never);
  }) as typeof useChatStore.setState;
  const envelopes = createInterleavedEnvelopes(ids, framesPerSession, (sessionId) => ({
    event: { type: 'text.delta', turnId: 1, text: 'x' },
    ops: [{ op: 'appendText', id: `m-${sessionId}`, text: 'x' }],
  }));
  telemetry.applyOpsTolerant = 0;
  applyEnvelopeBatch(countedSet, useChatStore.getState, envelopes);
  return { setCalls, applyOps: telemetry.applyOpsTolerant, hydrate, sessionMessagesGet, ids, envelopes: envelopes.length };
}

function pricingWork(messageCount: number): { reads: number; iteratedMessages: number; cost: number } {
  const sessionMeta = meta('pricing');
  const messages: UnifiedMessage[] = Array.from({ length: messageCount }, (_, index) => ({
    id: `te-${index}`,
    kind: 'turn_end',
    turnId: index + 1,
    createdAt: index + 1,
    durationMs: 10,
    usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0, apiCalls: 1 },
  } as UnifiedMessage));
  const liveRows: UsageRow[] = [{ ts: 1, turnId: 1, calls: 1, input: 10, output: 5, cached: 0, model: 'claude-sonnet-4-5', display: 'claude-sonnet-4-5', engine: 'claude' }];
  let iteratedMessages = 0;
  const messageWork = new Proxy(messages, {
    get(target, property, receiver) {
      if (property === Symbol.iterator) {
        return () => {
          iteratedMessages += target.length;
          return target[Symbol.iterator]();
        };
      }
      if (/^\d+$/u.test(String(property))) iteratedMessages += 1;
      return Reflect.get(target, property, receiver);
    },
  });
  const getMessages = vi.fn(() => messageWork);
  let coordinator: SessionUsageRuntimeCoordinator;
  const host: UsageRuntimeHost = {
    sessions: new Map([[sessionMeta.id, createTestLiveSession(sessionMeta)]]),
    settings: { get: () => ({ cnyRate: 7.2, usageGrouping: { enabled: false }, notifications: { taskComplete: false, question: false, error: false } }) },
    usageRollbackLedger: { entries: () => [] },
    usageCheckpointLedger: { entries: () => [], append: vi.fn(async () => undefined), removeTurns: vi.fn(async () => undefined) },
    resolveModelContextWindow: vi.fn(async () => undefined),
    turnOpen: new Set(),
    turnOutputDuration: new Map(),
    turnIdBase: new Map(),
    maxSessionTurnId: new Map(),
    bgFlushTs: new Map(),
    deferredCompletion: new Set(),
    deferredRealizeTimers: new Map(),
    lastUsageSnapshot: new Map(),
    usageSeedCache: new Map(),
    inFlightTurn: new Map(),
    policyOf: (m) => ({ ...sessionPolicyFor(m), usageRollupExcluded: false }),
    messageRevisionStamp: () => `d1:${messageCount}`,
    getMessages,
    knownContextWindowFor: () => undefined,
    persistMetas: () => undefined,
    forward: () => undefined,
    raceRoleSessionsOf: () => [],
    usageRows: () => liveRows,
    repairLedgerRows: (_sid, _eng, rows) => [...rows],
    authoritativeRowsFor: () => [],
    notifyTaskComplete: () => undefined,
    flushBackgroundUsage: () => undefined,
    tagsUsageRepairedOnWrite: () => false,
    ownUsageCost: (id) => coordinator.ownUsageCost(id),
  };
  coordinator = new SessionUsageRuntimeCoordinator(host);
  const first = coordinator.ownUsageCost(sessionMeta.id)!;
  coordinator.ownUsageCost(sessionMeta.id);
  return { reads: getMessages.mock.calls.length, iteratedMessages, cost: first.cost.costUsd };
}

beforeEach(() => {
  historyTouchedAt.clear();
});

afterEach(async () => {
  for (const store of stores.splice(0)) await store.flushAll().catch(() => undefined);
  while (tempRoots.length) rmSync(tempRoots.pop()!, { recursive: true, force: true });
  for (const id of Object.keys(useChatStore.getState().ui)) cleanupSessionRuntime(id);
});

describe('deterministic performance budgets', () => {
  it('16 sessions x 200 interleaved frames use one set and one op pass per session with zero rehydration', () => {
    const result = runInterleaved(16, 200);
    expect(result.setCalls).toBe(1);
    expect(result.applyOps).toBe(16);
    expect(result.hydrate).not.toHaveBeenCalled();
    expect(result.sessionMessagesGet).not.toHaveBeenCalled();
    for (const id of result.ids) {
      const message = useChatStore.getState().ui[id]?.messages[0];
      expect(message?.kind === 'text' ? message.text.length : 0).toBe(200);
    }
  });

  it('2000 deltas stay on appendText fast path with zero whole-message puts or full snapshot writes', async () => {
    const store = storeAt(root());
    let snapshotWrites = 0;
    const original = Reflect.get(store, 'writeSnapshot') as (...args: unknown[]) => Promise<void>;
    Reflect.set(store, 'writeSnapshot', async (...args: unknown[]) => {
      snapshotWrites += 1;
      return original.apply(store, args);
    });
    store.fold('s1', { type: 'text.delta', turnId: 1, text: 'x', messageId: 'm1' });
    telemetry.diffMessages = 0;
    for (let index = 1; index < 2000; index += 1) {
      const ops = store.fold('s1', { type: 'text.delta', turnId: 1, text: 'x', messageId: 'm1' });
      expect(ops).toHaveLength(1);
      expect(ops[0]?.op).toBe('appendText');
    }
    expect(telemetry.diffMessages).toBe(0);
    expect(snapshotWrites).toBe(0);
    expect(store.snapshotStats().count).toBe(0);
  });

  it('N to 2N keeps fold, cold-load and cached-pricing work counts linear', async () => {
    const foldWork = (count: number) => {
      const store = storeAt(root());
      store.fold('s', { type: 'text.delta', turnId: 1, text: 'x', messageId: 'm' });
      telemetry.diffMessages = 0;
      let journalBytes = 0;
      for (let index = 1; index < count; index += 1) {
        const ops = store.fold('s', { type: 'text.delta', turnId: 1, text: 'x', messageId: 'm' });
        journalBytes += JSON.stringify(ops).length;
      }
      return { journalBytes, fullDiffs: telemetry.diffMessages };
    };
    const n = foldWork(200);
    const doubleN = foldWork(400);
    expect(n.fullDiffs).toBe(0);
    expect(doubleN.fullDiffs).toBe(0);
    expect(doubleN.journalBytes / n.journalBytes).toBeLessThanOrEqual(2.5);

    const coldWork = async (size: number) => {
      const dir = root();
      const writer = storeAt(dir);
      writer.replaceAll('cold', [textMessage('large', 'x'.repeat(size), false)]);
      await writer.snapshot('cold', { awaitFresh: true });
      telemetry.syncReads = 0;
      let parsedChars = 0;
      const originalParse = JSON.parse;
      const parseSpy = vi.spyOn(JSON, 'parse').mockImplementation((text: string) => {
        parsedChars += text.length;
        return originalParse(text) as unknown;
      });
      const reader = storeAt(dir);
      const messages = await reader.getAsync('cold');
      parseSpy.mockRestore();
      return { reads: reader.coldLoadStats().coldLoads, parsedChars, syncReads: telemetry.syncReads, bytes: JSON.stringify(messages).length };
    };
    const coldN = await coldWork(100_000);
    const cold2N = await coldWork(200_000);
    expect(coldN.syncReads).toBe(0);
    expect(cold2N.syncReads).toBe(0);
    expect(coldN.reads).toBe(1);
    expect(cold2N.reads).toBe(1);
    expect(cold2N.parsedChars / coldN.parsedChars).toBeLessThanOrEqual(2.5);
    expect(cold2N.bytes / coldN.bytes).toBeLessThanOrEqual(2.5);

    const priceN = pricingWork(20);
    const price2N = pricingWork(40);
    expect(priceN.reads).toBe(1);
    expect(price2N.reads).toBe(1);
    expect(price2N.iteratedMessages / priceN.iteratedMessages).toBeLessThanOrEqual(2.5);
    expect(price2N.cost).toBeGreaterThan(0);

    const projectionN = runInterleaved(16, 10);
    const projection2N = runInterleaved(16, 20);
    expect(projectionN.setCalls).toBe(1);
    expect(projection2N.setCalls).toBe(1);
    expect(projectionN.applyOps).toBe(16);
    expect(projection2N.applyOps).toBe(16);
    expect(projection2N.envelopes / projectionN.envelopes).toBeLessThanOrEqual(2.5);
  });

  it('detaches 120 x 1MB parents in V8 and keeps sliding tail snapshots unique', () => {
    const textUrl = pathToFileURL(join(process.cwd(), 'src/shared/text.ts')).href;
    const probe = `
      const { detachDisplayText } = await import(${JSON.stringify(textUrl)});
      const v8 = await import('node:v8');
      const kept = [];
      for (let i = 0; i < 120; i++) {
        const big = (String(i % 10) + 'X').repeat(500_000);
        kept.push(detachDisplayText(big.slice(200, 400)));
      }
      global.gc(); global.gc();
      const large = v8.getHeapSpaceStatistics().find((s) => s.space_name === 'large_object_space');
      process.stdout.write(JSON.stringify({ heap: process.memoryUsage().heapUsed, large: large?.space_used_size ?? 0, n: kept.length }));
    `;
    const result = runExposeGcProbe<{ heap: number; large: number; n: number }>(probe);
    expect(result.n).toBe(120);
    expect(result.heap).toBeLessThan(35 * 1024 * 1024);
    expect(result.large).toBeLessThan(20 * 1024 * 1024);

    let tail: string[] = [];
    for (let index = 0; index < 120; index += 1) {
      const next = Array.from({ length: 40 }, (_, offset) => `line-${index + offset}`);
      tail = mergeSlidingTail(tail, next, 40, 'snapshot');
    }
    expect(tail).toHaveLength(40);
    expect(new Set(tail).size).toBe(40);
  });

  it('offloads large transcripts, reads once on expansion and holds renderer budgets over 20 switches', async () => {
    const dir = root();
    const transcript: SubagentTranscriptEntry[] = Array.from({ length: 20 }, (_, index) => ({ seq: index, kind: 'text', text: 'x'.repeat(1024 * 1024), ts: index }));
    const tool = {
      id: 'tool-large', kind: 'tool_call', turnId: 1, createdAt: 1, toolCallId: 'task-1', toolName: 'Task', status: 'completed',
      content: { progress: { transcript } },
    } as UnifiedMessage;
    const writer = storeAt(dir);
    writer.replaceAll('large', [tool]);
    await writer.snapshot('large', { awaitFresh: true });
    const snapshotPath = join(dir, 'large.json');
    const raw = JSON.parse(readFileSync(snapshotPath, 'utf8')) as Array<Record<string, unknown>>;
    const progress = (raw[0]?.content as { progress?: { transcript?: unknown; transcriptRef?: string } }).progress;
    expect(progress?.transcript).toBeUndefined();
    expect(progress?.transcriptRef).toBeTruthy();
    const mtime = statSync(snapshotPath).mtimeMs;

    const reader = storeAt(dir);
    telemetry.syncReads = 0;
    const desktop = await reader.getForDesktopAsync('large');
    expect(telemetry.syncReads).toBe(0);
    const projected = (desktop[0] as { content?: { progress?: { transcript?: unknown } } }).content?.progress;
    expect(projected?.transcript).toBeUndefined();
    telemetry.sidecarReads = 0;
    const expanded = await reader.readTranscriptAsync('large', 'tool-large');
    expect(telemetry.sidecarReads).toBe(1);
    expect(createHash('sha256').update(JSON.stringify(expanded)).digest('hex')).toBe(createHash('sha256').update(JSON.stringify(transcript)).digest('hex'));

    const second = storeAt(dir);
    await second.getAsync('large');
    const third = storeAt(dir);
    await third.getAsync('large');
    expect(statSync(snapshotPath).mtimeMs).toBe(mtime);

    const ids = ['A', 'B', ...Array.from({ length: 8 }, (_, index) => `idle-${index}`)];
    historyTouchedAt.clear();
    useChatStore.setState({ activeSessionId: 'A', sessions: ids.map(meta), ui: Object.fromEntries(ids.map((id) => [id, {
      hydrated: true,
      messages: [textMessage(`m-${id}`, 'x'.repeat(id === 'A' || id === 'B' ? 6_000_000 : 4_000_000), false)],
      models: { current: 'm0', available: ['m0'] }, modes: { current: 'default', available: ['default'], planMode: false }, commands: [], lastActivityAt: 0,
    }])) } as never);
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      sessionMarkRead: vi.fn(async () => undefined),
      sessionMessagesGet: vi.fn(async () => []),
      sessionWarmUp: vi.fn(async () => undefined),
    };
    vi.useFakeTimers();
    try {
      for (let index = 0; index < 20; index += 1) {
        const active = index % 2 === 0 ? 'B' : 'A';
        useChatStore.getState().selectSession(active);
        evictSessionHistories((fn) => useChatStore.setState(fn), useChatStore.getState);
        const state = useChatStore.getState();
        const evictable = Object.entries(state.ui).filter(([id, ui]) => id !== active && (ui?.messages.length ?? 0) > 0);
        expect(evictable.length).toBeLessThanOrEqual(MAX_RESIDENT_HISTORIES);
        expect(evictable.reduce((sum, [, ui]) => sum + estimateMessagesBytes(ui!.messages), 0)).toBeLessThanOrEqual(MAX_RESIDENT_HISTORY_BYTES);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('heals command echo once without dirty rewrites, and rewrites when the idempotence marker is broken', async () => {
    const dir = root();
    const command = 'npm test';
    const tool = {
      id: 'tool-echo', kind: 'tool_call', turnId: 1, createdAt: 1, toolCallId: 'shell-1', toolName: 'Bash', toolKind: 'execute', status: 'completed',
      content: { command, title: command, text: `${command}\n${command}\nactual result` },
    } as UnifiedMessage;
    const writer = storeAt(dir);
    writer.replaceAll('s1', [tool]);
    await writer.snapshot('s1', { awaitFresh: true });

    const first = storeAt(dir, (messages) => reconcilePersistedMessages(messages));
    const healed = await first.getAsync('s1');
    expect((healed[0] as { content: { text: string; commandEchoHealed?: boolean } }).content).toMatchObject({ text: `${command}\nactual result`, commandEchoHealed: true });
    await first.evict('s1');
    expect(first.snapshotStats().count).toBe(1);
    const snapshotPath = join(dir, 's1.json');
    const mtime = statSync(snapshotPath).mtimeMs;

    for (let index = 0; index < 2; index += 1) {
      const cold = storeAt(dir, (messages) => reconcilePersistedMessages(messages));
      await cold.getAsync('s1');
      await cold.evict('s1');
      expect(cold.snapshotStats().count).toBe(0);
      expect(statSync(snapshotPath).mtimeMs).toBe(mtime);
    }

    const broken = storeAt(dir, (messages) => reconcilePersistedMessages(messages.map((message) => {
      if (message.kind !== 'tool_call' || !message.content) return message;
      return { ...message, content: { ...message.content, commandEchoHealed: undefined } };
    })));
    const damaged = await broken.getAsync('s1');
    expect((damaged[0] as { content: { text: string } }).content.text).toBe('actual result');
    await broken.evict('s1');
    expect(broken.snapshotStats().count).toBe(1);
  });

  it('relay backpressure drops only replaceable pushes, never append-only streams, and terminates at the hard limit', () => {
    const leg = new RelayLeg('ws://127.0.0.1:0/ws', 'r0', {
      resolveAuth: () => ({ hostId: 'h', secret: 's' }), alive: () => true,
      onMessage: () => undefined, onOpen: () => undefined, onClose: () => undefined, onState: () => undefined,
    });
    const send = vi.fn();
    const terminate = vi.fn();
    (leg as unknown as { ws: unknown }).ws = { readyState: WebSocket.OPEN, bufferedAmount: RAW_EVENT_HIGH_WATER_BYTES + 1, send, terminate };
    const frame = (method: string, id?: number) => ({ v: 1, conn: 'c', rpc: { jsonrpc: '2.0', method, ...(id ? { id } : {}) } });
    expect(leg.sendRaw(frame('device.metrics'))).toBe(false);
    expect(leg.sendRaw(frame('terminal.data'))).toBe(true);
    expect(leg.sendRaw(frame('session.taskProgress'))).toBe(true);
    expect(leg.sendRaw({ v: 1, conn: 'c', rpc: { jsonrpc: '2.0', id: 1, result: {} } })).toBe(true);
    expect(send).toHaveBeenCalledTimes(3);
    (leg as unknown as { ws: { bufferedAmount: number } }).ws.bufferedAmount = RAW_CRITICAL_HIGH_WATER_BYTES + 1;
    expect(leg.sendRaw(frame('terminal.data'))).toBe(false);
    expect(terminate).toHaveBeenCalledTimes(1);
  });
});
