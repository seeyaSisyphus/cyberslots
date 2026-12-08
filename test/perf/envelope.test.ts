// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('../../src/main/log/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/renderer/src/log/logger', () => ({ rlog: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), flush: vi.fn() } }));

import { ipcMain } from 'electron';
import WebSocket from 'ws';

import { MessageStore } from '../../src/main/engine/messageStore';
import { RelayLeg } from '../../src/main/remote/relayLeg';
import { disposeManagedRuntime, managedRuntime, managedRuntimeStats } from '../../src/main/system/managedRuntime';
import { handleIpc } from '../../src/main/util/ipcHandle';
import { applyEnvelopeBatch, useChatStore } from '../../src/renderer/src/store/chatStore';
import { cleanupSessionRuntime, estimateMessagesBytes, historyTouchedAt } from '../../src/renderer/src/store/chatStoreRuntime';
import { createInterleavedEnvelopes, largePayload, makePerfTempDir, SeamWorkCounter, textMessage } from './helpers';

const BASELINE_PATH = join(process.cwd(), 'scripts/perf-envelope-baseline.json');
const METRICS = ['projectorSetCalls', 'ipcHandleCalls', 'messageStoreReads', 'relayOutboundFrames', 'residentBytes', 'managedChildProcesses'] as const;
type Metric = (typeof METRICS)[number];
type Metrics = Record<Metric, number>;

const INITIAL_BASELINE_FLOOR: Metrics = {
  projectorSetCalls: 1,
  ipcHandleCalls: 1,
  messageStoreReads: 1,
  relayOutboundFrames: 4,
  residentBytes: 8960,
  managedChildProcesses: 0,
};

interface EnvelopeBaseline {
  version: 1;
  metrics: Metrics;
  history: Array<{ at: string; kind: 'accept-regression'; metric: Metric; reason: string; before: number; after: number }>;
}

function readBaseline(): EnvelopeBaseline {
  const parsed = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as EnvelopeBaseline;
  for (const metric of METRICS) {
    if (!Number.isSafeInteger(parsed.metrics[metric]) || parsed.metrics[metric] < 0) throw new Error(`invalid envelope metric ${metric}`);
    let previous = 0;
    for (const entry of parsed.history.filter((item) => item.metric === metric)) {
      if (!entry.reason.trim() || entry.before !== previous || entry.after < entry.before) {
        throw new Error(`invalid envelope history for ${metric}`);
      }
      previous = entry.after;
    }
    const floor = parsed.history.length > 0 ? previous : INITIAL_BASELINE_FLOOR[metric];
    if (parsed.metrics[metric] > floor) throw new Error(`envelope metric ${metric} exceeds its accepted history`);
  }
  return parsed;
}

function acceptRegression(metrics: Metrics): Metric | undefined {
  const metric = process.env.CS_ENVELOPE_ACCEPT_METRIC as Metric | undefined;
  if (!metric) return undefined;
  if (!METRICS.includes(metric)) throw new Error(`unknown envelope metric ${metric}`);
  const reason = process.env.CS_ENVELOPE_ACCEPT_REASON?.trim();
  if (!reason) throw new Error('accept-regression requires a reason');
  const baseline = readBaseline();
  if (metrics[metric] < baseline.metrics[metric]) {
    throw new Error(`accept-regression requires a non-decreasing metric ${metric} (${baseline.metrics[metric]} → ${metrics[metric]})`);
  }
  baseline.history.push({
    at: new Date().toISOString(),
    kind: 'accept-regression',
    metric,
    reason,
    before: baseline.metrics[metric],
    after: metrics[metric],
  });
  baseline.metrics[metric] = metrics[metric];
  writeFileSync(BASELINE_PATH, `${JSON.stringify(baseline, null, 2)}\n`, 'utf8');
  return metric;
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

async function runCompositeLoad(): Promise<{ metrics: Metrics; correctnessHash: string }> {
  const counter = new SeamWorkCounter();
  const ids = Array.from({ length: 16 }, (_, index) => `s-${index}`);
  useChatStore.setState({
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
  };
  let setCalls = 0;
  const countedSet: typeof useChatStore.setState = ((partial: unknown) => {
    setCalls += 1;
    return useChatStore.setState(partial as never);
  }) as typeof useChatStore.setState;
  const envelopes = createInterleavedEnvelopes(ids, 200, (sessionId, frame) => ({
    event: { type: 'text.delta', turnId: 1, text: `frame-${frame}` },
    ops: [{ op: 'appendText', id: `m-${sessionId}`, text: `frame-${frame}` }],
  }));
  applyEnvelopeBatch(countedSet, useChatStore.getState, envelopes);
  counter.increment('projectorSetCalls', setCalls);

  handleIpc('perf:envelope', () => {
    counter.increment('ipcHandleCalls');
    return { ok: true };
  });
  const handler = vi.mocked(ipcMain.handle).mock.calls.find(([channel]) => channel === 'perf:envelope')?.[1];
  if (!handler) throw new Error('envelope IPC handler was not registered');
  const ipcResult = await handler({}, {});
  expect(ipcResult).toEqual({ ok: true });

  const dir = makePerfTempDir('cs-perf-envelope-');
  let store: MessageStore | undefined;
  let reader: MessageStore | undefined;
  try {
    store = new MessageStore(() => dir);
    store.replaceAll('cold', [textMessage('cold', largePayload(128 * 1024), false)]);
    await store.snapshot('cold', { awaitFresh: true });
    reader = new MessageStore(() => dir);
    const cold = await reader.getAsync('cold');
    expect(cold[0]?.kind === 'text' ? cold[0].text.length : 0).toBe(128 * 1024);
    counter.increment('messageStoreReads', reader.coldLoadStats().coldLoads);
  } finally {
    await store?.flushAll();
    await reader?.flushAll();
    rmSync(dir, { recursive: true, force: true });
  }

  const leg = new RelayLeg('ws://127.0.0.1:0/ws', 'r0', {
    resolveAuth: () => ({ hostId: 'h', secret: 's' }), alive: () => true,
    onMessage: () => undefined, onOpen: () => undefined, onClose: () => undefined, onState: () => undefined,
  });
  const send = vi.fn();
  (leg as unknown as { ws: unknown }).ws = { readyState: WebSocket.OPEN, bufferedAmount: 0, send, terminate: vi.fn() };
  for (let frame = 0; frame < 4; frame += 1) {
    expect(leg.sendRaw({ v: 1, conn: 'c', rpc: { jsonrpc: '2.0', method: 'terminal.data', params: { data: `frame-${frame}` } } })).toBe(true);
  }
  counter.increment('relayOutboundFrames', send.mock.calls.length);

  const child = Object.assign(new (await import('node:events')).EventEmitter(), { pid: 99991, kill: vi.fn() }) as never;
  managedRuntime.registerChild('envelope', 'session', child, { scopeId: 's-0' });
  expect(managedRuntimeStats().childProcesses).toBe(1);
  disposeManagedRuntime();
  expect(managedRuntimeStats().childProcesses).toBe(0);
  counter.increment('managedChildProcesses', managedRuntimeStats().childProcesses);

  const residentMessages = ids.map((id) => useChatStore.getState().ui[id]?.messages ?? []);
  const residentBytes = residentMessages.reduce((sum, messages) => sum + estimateMessagesBytes(messages), 0);
  counter.increment('residentBytes', residentBytes);

  const finalTexts = ids.map((id) => {
    const message = useChatStore.getState().ui[id]?.messages[0];
    return message?.kind === 'text' ? message.text : '';
  });
  for (const text of finalTexts) expect(text).toBe(Array.from({ length: 200 }, (_, frame) => `frame-${frame}`).join(''));
  expect(ids.map((id) => useChatStore.getState().ui[id]?.messages.length)).toEqual(ids.map(() => 1));
  const relayData = send.mock.calls.map((call) => JSON.parse(call[0] as string).rpc.params.data);
  expect(relayData).toEqual(['frame-0', 'frame-1', 'frame-2', 'frame-3']);
  const correctnessHash = createHash('sha256').update(JSON.stringify({ finalTexts, relayData, ipcResult })).digest('hex');
  return { metrics: counter.snapshot() as Metrics, correctnessHash };
}

afterEach(() => {
  for (const id of Object.keys(useChatStore.getState().ui)) cleanupSessionRuntime(id);
  historyTouchedAt.clear();
  delete process.env.CS_ENVELOPE_ACCEPT_METRIC;
  delete process.env.CS_ENVELOPE_ACCEPT_REASON;
});

describe('global performance cost envelope', () => {
  it('keeps stable seam counters within the ratchet and preserves exact results', async () => {
    expect(existsSync(BASELINE_PATH)).toBe(true);
    const { metrics, correctnessHash } = await runCompositeLoad();
    const expectedHash = createHash('sha256').update(JSON.stringify({
      finalTexts: Array.from({ length: 16 }, () => Array.from({ length: 200 }, (_, frame) => `frame-${frame}`).join('')),
      relayData: ['frame-0', 'frame-1', 'frame-2', 'frame-3'],
      ipcResult: { ok: true },
    })).digest('hex');
    expect(correctnessHash).toBe(expectedHash);
    acceptRegression(metrics);
    const baseline = readBaseline();
    for (const metric of METRICS) expect(metrics[metric], metric).toBeLessThanOrEqual(baseline.metrics[metric]);
  });
});
