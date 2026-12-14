/**
 * DSH 适配器会话回放（双轨覆盖）：
 *   1. 全 17 个场景保持锁定的 `expected.json`（`normalizeFollowItem` / `normalizeEventsItem`
 *      + `replayScenario` 结构断言与 subagent structuralChildId 等不变量）；
 *   2. 全 14 个完整会话 wire 场景通过真实 `DshAdapter` + `EngineTestDriver` 公共生命周期
 *      （start / prompt / steer / cancel / compact / plan / approval / question / resume
 *      / dispose + TurnInvariantMonitor + foldMessages + toRemoteMessages + ChangeTracker.settle）。
 *
 * 边界（契约 520）：只替换进程/WS 与 HTTP I/O 边界：
 *   · Typed `FakeDshServerHost implements DshServerHostLike`（不 spawn 子进程）；
 *   · `globalThis.fetch` stub（用真实 `Response` 返回 dsh RPC 信封 `{ type: 'server-response', rpcId, result }`）；
 *   · `electron.app.getPath('userData')` 指向临时目录，与 `dshHome` 隔离。
 * 全程零 `as never` / `as any` / `as unknown as`、零私有成员访问。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineEvent, ToolCallContent, UnifiedMessage } from '@shared/types';
import type { RemoteMessage } from '@shared/remote';
import { DshAdapter, type DshServerHostLike } from '../../src/main/engine/dsh/DshAdapter';
import type { DshMuxListener, DshServerInfo } from '../../src/main/engine/dsh/DshServerHost';
import {
  normalizeEventsItem,
  normalizeFollowItem,
  type DshConnection,
  type DshNormalizedEvent,
  type DshNormalizedEvent as ProtocolNormalizedEvent,
  type DshSubagentAddressMode,
} from '../../src/main/engine/dsh/protocol';
import { createEngineEventSource, EngineTestDriver } from '../helpers/engineCompatibility/driver';
import {
  assertRecordAllowed,
  assertBuildStreamProjection,
  inferDriverType,
  listScenarios,
  normalizeTokens,
  readExpected,
  readMeta,
  readWireFrames,
  snapshotMode,
  stableStringify,
  writeExpected,
  type ScenarioRef,
} from './replay';
import { assertScenarioOutcome } from '../../scripts/engine-recorders/observer.mjs';

const hoisted = vi.hoisted(() => {
  const nodePath = require('node:path') as typeof import('node:path');
  const nodeOs = require('node:os') as typeof import('node:os');
  const nodeFs = require('node:fs') as typeof import('node:fs');
  const userDataDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'cyberslots-dsh-replay-'));
  const dshHomeDir = nodePath.join(userDataDir, 'dsh-home');
  nodeFs.mkdirSync(nodePath.join(userDataDir, 'logs'), { recursive: true });
  nodeFs.mkdirSync(dshHomeDir, { recursive: true });
  return { userDataDir, dshHomeDir };
});

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: (name: string) => (name === 'userData' ? hoisted.userDataDir : '/tmp'),
  },
}));

const ENGINE = 'dsh';
/** 录制里的会话 id 在归一化时会被替换成 `<sessionId>` 令牌，这里给一个稳定值即可。 */
const SESSION_ID = 'ses-replay-fixture';

/** 录制器脱敏占位的形状（结构 id 不得落成这些形态）。 */
const WIRE_PLACEHOLDER_RE = /^<(?:text|path|base64|binary|redacted)(?::[^>]*)?>$/;


interface WsEnvelope {
  channel: 'ws';
  direction: 'in' | 'out';
  payload: Record<string, unknown>;
}

interface HttpCall {
  endpoint: string;
}

interface RespondCall {
  eventId: string;
  body: Record<string, unknown>;
}

interface ParsedDshWire {
  origin: string;
  sessionId: string;
  rpcValues: Map<string, unknown[]>;
  wsInFrames: Array<{ streamId: string; value: unknown }>;
  firstPromptIdx: number;
  turn1EndIndex: number;
  recordedSteerRpcId?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isWsEnvelope(frame: unknown): frame is WsEnvelope {
  return isRecord(frame) && frame.channel === 'ws' && isRecord(frame.payload);
}

function normalizedEventsOf(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function structuralChildId(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label} 应为字符串，实际：${typeof value}`);
  expect(value.trim(), `${label} 不得为空`).not.toBe('');
  expect(value, `${label} 不得是脱敏占位（结构 id 必须保留原文）`).not.toMatch(WIRE_PLACEHOLDER_RE);
  return value;
}

/** 保持与既有 expected.json 逐字节兼容的协议归一化器。 */
function normalizeFrames(frames: unknown[]): ProtocolNormalizedEvent[] {
  const out: ProtocolNormalizedEvent[] = [];
  for (const item of frames) {
    let frame: unknown = item;
    if (isRecord(item) && 'channel' in item && 'direction' in item && 'payload' in item) {
      if (item.channel !== 'ws' || item.direction !== 'in') continue;
      frame = item.payload;
      if (isRecord(frame) && frame.type === 'item' && 'value' in frame) {
        frame = frame.value;
      }
    }
    if (isRecord(frame) && frame.type === 'waterfall') {
      const normalized = normalizeEventsItem(frame);
      if (
        normalized &&
        normalized.kind !== 'ready' &&
        normalized.kind !== 'catalogSignal' &&
        normalized.kind !== 'commandsChange' &&
        normalized.kind !== 'pluginsChange'
      ) {
        out.push(normalized);
      }
      continue;
    }
    const normalized = normalizeFollowItem(SESSION_ID, frame);
    if (normalized) out.push(normalized);
  }
  return out;
}

function parseDshWire(frames: unknown[]): ParsedDshWire {
  let origin = 'http://127.0.0.1:33191';
  let sessionId = '';
  const rpcValues = new Map<string, unknown[]>();
  const wsInFrames: Array<{ streamId: string; value: unknown }> = [];
  let firstPromptIdx = -1;
  let turn1EndIndex = -1;
  let recordedSteerRpcId: string | undefined;

  for (const frame of frames) {
    if (!isRecord(frame)) continue;
    if (frame.channel === 'http' && isRecord(frame.payload)) {
      const urlStr = asString(frame.payload.url);
      if (urlStr) {
        try {
          const parsedUrl = new URL(urlStr);
          origin = parsedUrl.origin;
          if (frame.direction === 'out' && parsedUrl.pathname === '/api/session/prompt') {
            const outBody = frame.payload.body;
            const outPayload = isRecord(outBody) && isRecord(outBody.payload) ? outBody.payload : undefined;
            const outArgs = outPayload && isRecord(outPayload.args) ? outPayload.args : undefined;
            const outReq = outArgs && isRecord(outArgs.request) ? outArgs.request : undefined;
            if (outReq && outReq.mode === 'steer' && !recordedSteerRpcId) {
              recordedSteerRpcId = asString(outReq.requestId);
            }
          }
          if (frame.direction === 'in' && parsedUrl.pathname.startsWith('/api/')) {
            const endpoint = parsedUrl.pathname.slice('/api/'.length);
            const body = frame.payload.body;
            let value: unknown = body;
            if (isRecord(body) && body.type === 'server-response' && isRecord(body.result) && 'value' in body.result) {
              value = body.result.value;
            }
            const list = rpcValues.get(endpoint) ?? [];
            list.push(value);
            rpcValues.set(endpoint, list);
            if (endpoint === 'session/create' && !sessionId && isRecord(value)) {
              sessionId = asString(value.sessionId) ?? '';
            }
          }
        } catch {
          // 忽略异常 URL
        }
      }
      continue;
    }

    if (isWsEnvelope(frame) && frame.direction === 'in' && frame.payload.type === 'item') {
      const streamId = asString(frame.payload.streamId) ?? '';
      if (!sessionId && streamId.startsWith('follow:')) {
        sessionId = streamId.slice('follow:'.length);
      }
      const wsIndex = wsInFrames.length;
      const value = frame.payload.value;
      wsInFrames.push({ streamId, value });

      if (streamId.startsWith('follow:') && isRecord(value) && value.type === 'event' && isRecord(value.event)) {
        const evType = asString(value.event.type);
        if (evType === 'turn/start' && firstPromptIdx < 0) firstPromptIdx = wsIndex;
        if (evType === 'turn/end' && turn1EndIndex < 0) turn1EndIndex = wsIndex;
      }
    }
  }

  if (!sessionId) sessionId = 'wire-dsh-replay';
  return {
    origin,
    sessionId,
    rpcValues,
    wsInFrames,
    firstPromptIdx,
    turn1EndIndex,
    ...(recordedSteerRpcId ? { recordedSteerRpcId } : {}),
  };
}

class FakeDshServerHost implements DshServerHostLike {
  readonly gen = 1;
  private readonly connection: DshConnection;
  private readonly exitListeners = new Set<() => void>();
  private readonly catalogSignalListeners = new Set<(event: string) => void>();
  private readonly commandSignalListeners = new Set<() => void>();
  private readonly pluginSignalListeners = new Set<(reason: string) => void>();
  private readonly sessionListeners = new Map<string, Set<DshMuxListener>>();
  private readonly subagentListeners = new Map<string, Set<DshMuxListener>>();
  private readonly waterfallSessions = new Map<string, string>();
  readonly respondCalls: RespondCall[] = [];

  constructor(origin: string) {
    this.connection = { origin, cookie: 'dsh-auth=fake-replay' };
  }

  conn(): DshConnection {
    return this.connection;
  }

  async ensure(): Promise<DshServerInfo> {
    return { origin: this.connection.origin, gen: this.gen };
  }

  onExit(listener: () => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  onCatalogSignal(listener: (event: string) => void): () => void {
    this.catalogSignalListeners.add(listener);
    return () => this.catalogSignalListeners.delete(listener);
  }

  onCommandsChanged(listener: () => void): () => void {
    this.commandSignalListeners.add(listener);
    return () => this.commandSignalListeners.delete(listener);
  }

  onPluginsChanged(listener: (reason: string) => void): () => void {
    this.pluginSignalListeners.add(listener);
    return () => this.pluginSignalListeners.delete(listener);
  }

  subscribeSession(sessionId: string, listener: DshMuxListener): () => void {
    const set = this.sessionListeners.get(sessionId) ?? new Set<DshMuxListener>();
    set.add(listener);
    this.sessionListeners.set(sessionId, set);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.sessionListeners.delete(sessionId);
    };
  }

  subscribeSubagent(
    _parentSessionId: string,
    childId: string,
    _mode: DshSubagentAddressMode,
    listener: DshMuxListener,
  ): () => void {
    const set = this.subagentListeners.get(childId) ?? new Set<DshMuxListener>();
    set.add(listener);
    this.subagentListeners.set(childId, set);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.subagentListeners.delete(childId);
    };
  }

  async respondEvent(eventId: string, body: Record<string, unknown>): Promise<{ ok: boolean; reason?: string }> {
    this.respondCalls.push({ eventId, body });
    return { ok: true };
  }

  stop(): void {
    // 进程桩无需真实 kill
  }

  async reclaimOrphanedServers(): Promise<number> {
    return 0;
  }

  dispatchWsItem(streamId: string, value: unknown, defaultSessionId: string): void {
    if (streamId === 'events') {
      const ev = normalizeEventsItem(value);
      if (!ev) return;
      if (ev.kind === 'catalogSignal') {
        for (const fn of [...this.catalogSignalListeners]) fn(ev.event);
        return;
      }
      if (ev.kind === 'commandsChange') {
        for (const fn of [...this.commandSignalListeners]) fn();
        return;
      }
      if (ev.kind === 'pluginsChange') {
        for (const fn of [...this.pluginSignalListeners]) fn(ev.reason);
        return;
      }
      if (ev.kind === 'approvalRequested' || ev.kind === 'questionRequested') {
        this.waterfallSessions.set(ev.eventId, ev.sessionId);
        this.deliverSession(ev.sessionId, ev);
        return;
      }
      if (ev.kind === 'waterfallCancelled') {
        const sid = this.waterfallSessions.get(ev.eventId);
        this.waterfallSessions.delete(ev.eventId);
        if (sid) this.deliverSession(sid, { ...ev, sessionId: sid });
        return;
      }
      if (ev.kind === 'agentError') {
        this.deliverSession(ev.sessionId, ev);
      }
      return;
    }

    if (streamId.startsWith('subfollow:')) {
      const childId = streamId.slice('subfollow:'.length);
      const ev = normalizeFollowItem(childId, value);
      if (!ev) return;
      const listeners = this.subagentListeners.get(childId);
      if (!listeners) return;
      for (const fn of [...listeners]) fn(ev);
      return;
    }

    const sessionId = streamId.startsWith('follow:') ? streamId.slice('follow:'.length) : defaultSessionId;
    const ev = normalizeFollowItem(sessionId, value);
    if (!ev) return;
    this.deliverSession(sessionId, ev);
  }

  private deliverSession(sessionId: string, ev: DshNormalizedEvent): void {
    const listeners = this.sessionListeners.get(sessionId);
    if (!listeners) return;
    for (const fn of [...listeners]) fn(ev);
  }
}

function rpcResponse(value: unknown): Response {
  return new Response(
    JSON.stringify({
      type: 'server-response',
      rpcId: 'replay-rpc',
      result: { ok: true, value },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function remapSteerRpcId(value: unknown, fromRpcId: string | undefined, toRpcId: string | undefined): unknown {
  if (!fromRpcId || !toRpcId || fromRpcId === toRpcId) return value;
  if (!isRecord(value) || value.type !== 'event' || !isRecord(value.event)) return value;
  const evType = asString(value.event.type);
  const data = value.event.data;
  if (!isRecord(data)) return value;
  if (evType === 'user/message' && isRecord(data.source) && data.source.rpcId === fromRpcId) {
    const copy = cloneJson(value);
    ((copy.event as Record<string, unknown>).data as Record<string, unknown> & { source: Record<string, unknown> }).source.rpcId = toRpcId;
    return copy;
  }
  if (evType === 'agent/inbox/spliced' && Array.isArray(data.inserted)) {
    const hasMatch = data.inserted.some(
      (entry) => isRecord(entry) && isRecord(entry.source) && entry.source.rpcId === fromRpcId,
    );
    if (!hasMatch) return value;
    const copy = cloneJson(value);
    const copiedInserted = ((copy.event as Record<string, unknown>).data as { inserted: unknown[] }).inserted;
    for (const entry of copiedInserted) {
      if (isRecord(entry) && isRecord(entry.source) && entry.source.rpcId === fromRpcId) {
        entry.source.rpcId = toRpcId;
      }
    }
    return copy;
  }
  return value;
}

function installFetchStub(
  parsed: ParsedDshWire,
  httpCalls: HttpCall[],
  onPromptCall?: (steerRequestId?: string) => void,
): void {
  const rpcCounters = new Map<string, number>();

  const nextRecordedValue = (endpoint: string): unknown => {
    const list = parsed.rpcValues.get(endpoint);
    if (!list || list.length === 0) return undefined;
    const idx = rpcCounters.get(endpoint) ?? 0;
    rpcCounters.set(endpoint, idx + 1);
    return cloneJson(list[Math.min(idx, list.length - 1)]);
  };

  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const pathname = new URL(urlStr).pathname;
    const endpoint = pathname.startsWith('/api/') ? pathname.slice('/api/'.length) : pathname;
    httpCalls.push({ endpoint });

    if (endpoint === 'session/create') {
      const recorded = nextRecordedValue(endpoint);
      const base = isRecord(recorded) ? recorded : {};
      return rpcResponse({
        ...base,
        sessionId: parsed.sessionId,
        agentPreset: 'standard',
      });
    }
    if (endpoint === 'models/catalog') {
      const recorded = nextRecordedValue(endpoint);
      if (recorded !== undefined) {
        return rpcResponse({
          ...(isRecord(recorded) ? recorded : {}),
          routableProviders: ['deepseek-official'],
        });
      }
      if (parsed.rpcValues.has('session/modelCatalog')) {
        return new Response('Not Found', { status: 404 });
      }
      return rpcResponse({ routableProviders: ['deepseek-official'] });
    }
    if (endpoint === 'session/modelCatalog') {
      const recorded = nextRecordedValue(endpoint);
      if (isRecord(recorded)) {
        return rpcResponse({
          ...recorded,
          routableProviders: ['deepseek-official'],
        });
      }
      return rpcResponse({ routableProviders: ['deepseek-official'] });
    }
    if (endpoint === 'agentPresets/list') {
      const recorded = nextRecordedValue(endpoint);
      return rpcResponse(recorded ?? { presets: [{ id: 'standard', order: 1, isDefault: true }] });
    }
    if (endpoint === 'commands/list') {
      return rpcResponse([]);
    }
    if (endpoint === 'pluginManager/listBundles') {
      return rpcResponse([]);
    }
    if (endpoint === 'commands/execute') {
      const recorded = nextRecordedValue(endpoint);
      return rpcResponse(recorded ?? { commandId: 'cmd-replay', result: { kind: 'success', text: 'ok' } });
    }
    if (endpoint === 'session/prompt') {
      let steerRequestId: string | undefined;
      if (typeof init?.body === 'string') {
        try {
          const bodyJson = JSON.parse(init.body) as unknown;
          const req =
            isRecord(bodyJson) && isRecord(bodyJson.payload) && isRecord(bodyJson.payload.args) && isRecord(bodyJson.payload.args.request)
              ? bodyJson.payload.args.request
              : undefined;
          if (req?.mode === 'steer') steerRequestId = asString(req.requestId);
        } catch {
          // 忽略非 JSON body
        }
      }
      onPromptCall?.(steerRequestId);
      return rpcResponse({ accepted: true });
    }
    if (endpoint === 'session/cancel' || endpoint === 'session/selectModel') {
      return rpcResponse({});
    }
    if (endpoint === 'session/projections') {
      const recorded = nextRecordedValue(endpoint);
      return rpcResponse(recorded ?? { kind: 'sequenced', asOfSeq: 20, values: {} });
    }
    return rpcResponse(nextRecordedValue(endpoint) ?? {});
  });
}

interface DshScenarioRunResult {
  allEvents: EngineEvent[];
  preDisposeEvents: EngineEvent[];
  messages: UnifiedMessage[];
  remoteMessages: RemoteMessage[];
  httpCalls: HttpCall[];
  respondCalls: RespondCall[];
  violations: ReturnType<EngineTestDriver['finalize']>['violations'];
}

async function runDshAdapterScenario(scenario: string, cwd: string): Promise<DshScenarioRunResult> {
  const frames = readWireFrames({ engine: ENGINE, scenario });
  const parsed = parseDshWire(frames);
  const httpCalls: HttpCall[] = [];
  let promptResolveIdx = 0;
  let liveSteerRequestId: string | undefined;
  const promptWaiters: Array<() => void> = [];
  const nextPromptPromise = (): Promise<void> =>
    new Promise<void>((resolve) => {
      promptWaiters.push(resolve);
    });

  installFetchStub(parsed, httpCalls, (steerRequestId) => {
    if (steerRequestId) liveSteerRequestId = steerRequestId;
    const waiter = promptWaiters[promptResolveIdx];
    promptResolveIdx += 1;
    waiter?.();
  });

  const host = new FakeDshServerHost(parsed.origin);
  const source = createEngineEventSource();
  const captured: EngineEvent[] = [];
  const adapter = new DshAdapter(
    {
      cwd,
      sessionId: parsed.sessionId,
      permissionMode: 'default',
      turnTimeoutMin: 0,
      dshHome: hoisted.dshHomeDir,
    },
    host,
    (evt) => {
      captured.push(evt);
      source.emit(evt);
    },
  );
  const driver = new EngineTestDriver({
    adapter,
    engine: ENGINE,
    sessionId: parsed.sessionId,
    cwd,
    eventSource: source,
  });

  await driver.start();
  await flushMicrotasks();

  if (scenario === 'plan') {
    await adapter.setPlanMode(true);
    await flushMicrotasks();
  }

  const prompt1Gate = nextPromptPromise();
  const turn1Promise = driver.prompt('replay scenario');
  await prompt1Gate;
  await flushMicrotasks();

  const turn1End = parsed.turn1EndIndex >= 0 ? parsed.turn1EndIndex : parsed.wsInFrames.length - 1;
  let cancelTriggered = false;
  let steerTriggered = false;
  let steerPromise: Promise<boolean> | undefined;

  const answerPendingPermissions = async (fromIndex: number): Promise<void> => {
    const end = captured.length;
    for (let k = fromIndex; k < end; k += 1) {
      const evt = captured[k];
      if (evt.type !== 'permission.request') continue;
      const optionId = evt.options[0]?.optionId ?? 'once';
      const nextFrom = captured.length;
      driver.answerPermission(evt.requestId, optionId);
      await flushMicrotasks();
      if (captured.length > nextFrom) {
        await answerPendingPermissions(nextFrom);
      }
    }
  };

  for (let i = 0; i <= turn1End; i += 1) {
    const item = parsed.wsInFrames[i];
    const beforeLen = captured.length;
    host.dispatchWsItem(
      item.streamId,
      remapSteerRpcId(item.value, parsed.recordedSteerRpcId, liveSteerRequestId),
      parsed.sessionId,
    );
    await flushMicrotasks();

    if (scenario === 'approval' || scenario === 'question' || scenario === 'question-multi') {
      await answerPendingPermissions(beforeLen);
    }

    if (scenario === 'cancel' && !cancelTriggered && i > parsed.firstPromptIdx + 1) {
      cancelTriggered = true;
      await driver.cancel();
    }

    if (scenario === 'steer' && !steerTriggered && i > parsed.firstPromptIdx + 1) {
      steerTriggered = true;
      const steerPromptGate = nextPromptPromise();
      steerPromise = adapter.steer('steer follow-up', undefined, 'replay-steer-1');
      await steerPromptGate;
    }
  }

  if (steerPromise) {
    expect(await steerPromise).toBe(true);
  }
  await turn1Promise;
  await flushMicrotasks();

  if (scenario === 'compact') {
    const compactPromise = adapter.compact();
    for (let i = turn1End + 1; i < parsed.wsInFrames.length; i += 1) {
      const item = parsed.wsInFrames[i];
      host.dispatchWsItem(item.streamId, item.value, parsed.sessionId);
      await flushMicrotasks();
    }
    await compactPromise;
    await flushMicrotasks();
  } else if (scenario === 'resume') {
    await driver.dispose({ waitForSettle: true });
    await driver.settleChanges();
    expect(driver.finalize().violations).toEqual([]);

    const host2 = new FakeDshServerHost(parsed.origin);
    const source2 = createEngineEventSource();
    const adapter2 = new DshAdapter(
      {
        cwd,
        sessionId: parsed.sessionId,
        resumeSessionId: parsed.sessionId,
        permissionMode: 'default',
        turnTimeoutMin: 0,
        dshHome: hoisted.dshHomeDir,
      },
      host2,
      (evt) => {
        source2.emit(evt);
      },
    );
    const driver2 = new EngineTestDriver({
      adapter: adapter2,
      engine: ENGINE,
      sessionId: parsed.sessionId,
      cwd,
      eventSource: source2,
    });
    await driver2.start();
    const prompt2Gate = nextPromptPromise();
    const turn2Promise = driver2.prompt('resume turn 2');
    await prompt2Gate;
    await flushMicrotasks();
    for (let i = turn1End + 1; i < parsed.wsInFrames.length; i += 1) {
      const item = parsed.wsInFrames[i];
      host2.dispatchWsItem(item.streamId, item.value, parsed.sessionId);
      await flushMicrotasks();
    }
    await turn2Promise;
    await driver2.dispose({ waitForSettle: true });
    await driver2.settleChanges();
    const report2 = driver2.finalize();
    return {
      allEvents: [...driver.events, ...driver2.events],
      preDisposeEvents: [...driver.events, ...driver2.events],
      messages: [...driver.messages, ...driver2.messages],
      remoteMessages: [...driver.remoteMessages, ...driver2.remoteMessages],
      httpCalls,
      respondCalls: [...host.respondCalls, ...host2.respondCalls],
      violations: report2.violations,
    };
  } else {
    for (let i = turn1End + 1; i < parsed.wsInFrames.length; i += 1) {
      const item = parsed.wsInFrames[i];
      host.dispatchWsItem(item.streamId, item.value, parsed.sessionId);
      await flushMicrotasks();
    }
  }

  const preDisposeEvents = [...driver.events];
  await driver.dispose({ waitForSettle: true });
  await driver.settleChanges();
  const report = driver.finalize();
  return {
    allEvents: [...driver.events],
    preDisposeEvents,
    messages: [...driver.messages],
    remoteMessages: [...driver.remoteMessages],
    httpCalls,
    respondCalls: host.respondCalls,
    violations: report.violations,
  };
}

function normalizeCwdPath(target: string, cwd: string): string {
  const rel = path.relative(cwd, target);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return `<cwd>/${rel.replace(/\\/g, '/')}`;
  }
  if (target === cwd) return '<cwd>';
  return target.replaceAll(cwd, '<cwd>');
}

function summarizeDshDiff(diff: ToolCallContent['diff'] | undefined, cwd: string): unknown {
  if (!diff) return undefined;
  return {
    ...(diff.path === undefined ? {} : { path: normalizeCwdPath(diff.path, cwd) }),
    ...(diff.oldText === undefined ? {} : { oldText: diff.oldText }),
    ...(diff.newText === undefined ? {} : { newText: diff.newText }),
  };
}

function summarizeDshEvents(events: readonly EngineEvent[], cwd: string): unknown[] {
  const out: unknown[] = [];
  for (const event of events) {
    switch (event.type) {
      case 'turn.started':
        out.push({ type: event.type, turnId: event.turnId });
        break;
      case 'text.delta':
        out.push({ type: event.type, turnId: event.turnId, text: normalizeCwdPath(event.text, cwd) });
        break;
      case 'thinking.delta':
        out.push({ type: event.type, turnId: event.turnId, text: normalizeCwdPath(event.text, cwd) });
        break;
      case 'thinking.promote':
        out.push({ type: event.type, turnId: event.turnId, text: normalizeCwdPath(event.text, cwd) });
        break;
      case 'tool.upsert': {
        const diff = summarizeDshDiff(event.content?.diff, cwd);
        out.push({
          type: event.type,
          turnId: event.turnId,
          status: event.status,
          toolKind: event.toolKind,
          toolName: event.toolName,
          ...(event.title === undefined ? {} : { title: normalizeCwdPath(event.title, cwd) }),
          ...(event.locations === undefined
            ? {}
            : { locations: event.locations.map((loc) => normalizeCwdPath(loc, cwd)) }),
          ...(diff === undefined ? {} : { diff }),
          ...(event.content?.text === undefined ? {} : { text: normalizeCwdPath(event.content.text, cwd) }),
          ...(event.content?.taskPrompt === undefined ? {} : { taskPrompt: event.content.taskPrompt }),
          ...(event.content?.subagent === undefined ? {} : { subagent: event.content.subagent }),
          ...(event.content?.receipt === undefined ? {} : { receipt: event.content.receipt }),
          ...(event.content?.background === undefined ? {} : { background: event.content.background }),
          ...(event.content?.bgTracking === undefined ? {} : { bgTracking: event.content.bgTracking }),
          ...(event.content?.progress?.transcript === undefined
            ? {}
            : {
                transcript: event.content.progress.transcript.map((entry) => ({
                  seq: entry.seq,
                  kind: entry.kind,
                  ...(entry.text === undefined ? {} : { text: entry.text }),
                  ...(entry.toolKind === undefined ? {} : { toolKind: entry.toolKind }),
                  ...(entry.toolName === undefined ? {} : { toolName: entry.toolName }),
                  ...(entry.streaming === undefined ? {} : { streaming: entry.streaming }),
                  ...(entry.ok === undefined ? {} : { ok: entry.ok }),
                })),
              }),
        });
        break;
      }
      case 'permission.request':
        out.push({
          type: event.type,
          isQuestion: event.isQuestion === true,
          multiSelect: event.multiSelect === true,
          ...(event.planReview ? { planReview: true } : {}),
          ...(event.planReviewIntent ? { planReviewIntent: true } : {}),
          optionIds: event.options.map((option) => option.optionId),
        });
        break;
      case 'permission.resolved':
        out.push({
          type: event.type,
          ...(event.optionId === undefined ? {} : { optionId: event.optionId }),
        });
        break;
      case 'plan.update':
        out.push({
          type: event.type,
          turnId: event.turnId,
          entries: event.entries,
          ...(event.sessionLevel ? { sessionLevel: true } : {}),
        });
        break;
      case 'plan.document':
        out.push({
          type: event.type,
          turnId: event.turnId,
          text: event.text,
        });
        break;
      case 'modes.update':
        out.push({
          type: event.type,
          current: event.current,
          available: event.available,
          planMode: event.planMode,
        });
        break;
      case 'models.update':
        out.push({
          type: event.type,
          current: event.current,
          available: event.available,
        });
        break;
      case 'commands.update':
        out.push({
          type: event.type,
          names: event.commands.map((c) => c.name),
        });
        break;
      case 'usage.update':
        out.push({
          type: event.type,
          used: event.used,
          size: event.size,
          ...(event.costUsd === undefined ? {} : { costUsd: event.costUsd }),
          ...(event.origin === undefined ? {} : { origin: event.origin }),
        });
        break;
      case 'background.status':
        out.push({
          type: event.type,
          change: event.change,
          alive: event.alive,
          pending: event.pending,
          ...(event.title === undefined ? {} : { title: event.title }),
        });
        break;
      case 'background.task.upsert':
        out.push({
          type: event.type,
          id: event.task.id,
          kind: event.task.kind,
          status: event.task.status,
        });
        break;
      case 'background.task.settled':
        out.push({
          type: event.type,
          taskId: event.taskId,
          status: event.status,
          ...(event.exitCode === undefined ? {} : { exitCode: event.exitCode }),
        });
        break;
      case 'background.task.lost':
      case 'background.task.reset':
        out.push({ type: event.type });
        break;
      case 'subagents.update':
        out.push({
          type: event.type,
          applied: event.applied,
          ...(event.degraded ? { degraded: true } : {}),
        });
        break;
      case 'turn.ended':
        out.push({
          type: event.type,
          turnId: event.turnId,
          stopReason: event.stopReason,
          ...(event.backgroundPending === undefined ? {} : { backgroundPending: event.backgroundPending }),
          ...(event.backgroundKind === undefined ? {} : { backgroundKind: event.backgroundKind }),
          ...(event.usage === undefined ? {} : { usage: event.usage }),
        });
        break;
      case 'session.status':
        out.push({
          type: event.type,
          status: event.status,
          ...(event.detail === undefined ? {} : { detail: event.detail }),
        });
        break;
      case 'system.notice':
        out.push({ type: event.type, turnId: event.turnId, text: event.text });
        break;
      case 'error':
        out.push({
          type: event.type,
          source: event.source,
          ...(event.code === undefined ? {} : { code: event.code }),
          message: event.message,
        });
        break;
      case 'session.contextLost':
        out.push({ type: event.type, reason: event.reason });
        break;
      default:
        out.push(cloneJson(event));
        break;
    }
  }
  return out;
}

function summarizeDshMessages(messages: readonly UnifiedMessage[], cwd: string): unknown[] {
  const out: unknown[] = [];
  for (const message of messages) {
    if (message.kind === 'text' || message.kind === 'thinking') {
      out.push({
        kind: message.kind,
        turnId: message.turnId,
        text: normalizeCwdPath(message.text, cwd),
        streaming: message.streaming,
        ...(message.kind === 'text' && message.planDoc ? { planDoc: true } : {}),
      });
    } else if (message.kind === 'tool_call') {
      const diff = summarizeDshDiff(message.content?.diff, cwd);
      out.push({
        kind: message.kind,
        turnId: message.turnId,
        toolKind: message.toolKind,
        toolName: message.toolName,
        status: message.status,
        locations: message.locations?.map((loc) => normalizeCwdPath(loc, cwd)),
        ...(diff === undefined ? {} : { diff }),
        ...(message.content?.text === undefined ? {} : { text: normalizeCwdPath(message.content.text, cwd) }),
        ...(message.content?.subagent === undefined ? {} : { subagent: message.content.subagent }),
        ...(message.content?.receipt === undefined ? {} : { receipt: message.content.receipt }),
        ...(message.content?.background === undefined ? {} : { background: message.content.background }),
      });
    } else if (message.kind === 'permission') {
      out.push({
        kind: message.kind,
        turnId: message.turnId,
        optionIds: message.options.map((option) => option.optionId),
        ...(message.answeredOptionId === undefined ? {} : { answeredOptionId: message.answeredOptionId }),
      });
    } else if (message.kind === 'ask_user') {
      out.push({
        kind: message.kind,
        turnId: message.turnId,
        multiSelect: message.multiSelect === true,
        answeredOptionId: message.answeredOptionId,
        optionIds: message.options?.map((option) => option.optionId),
      });
    } else if (message.kind === 'plan') {
      out.push({
        kind: message.kind,
        turnId: message.turnId,
        entries: message.entries,
      });
    } else if (message.kind === 'turn_end') {
      out.push({
        kind: message.kind,
        turnId: message.turnId,
        stopReason: message.stopReason,
        engine: message.engine,
      });
    } else if (message.kind === 'error') {
      out.push({
        kind: message.kind,
        turnId: message.turnId,
        text: message.message,
      });
    } else if (message.kind === 'system') {
      out.push({
        kind: message.kind,
        turnId: message.turnId,
        text: message.text,
      });
    }
  }
  return out;
}

function summarizeDshRemote(messages: readonly RemoteMessage[], cwd: string): unknown[] {
  const out: unknown[] = [];
  for (const message of messages) {
    if (message.kind === 'text' || message.kind === 'thinking') {
      out.push({
        kind: message.kind,
        turnId: message.turnId,
        text: normalizeCwdPath(message.text, cwd),
        streaming: message.streaming,
        ...(message.kind === 'text' && message.planDoc ? { planDoc: true } : {}),
      });
    } else if (message.kind === 'tool_call') {
      const diff = summarizeDshDiff(message.diff, cwd);
      out.push({
        kind: message.kind,
        turnId: message.turnId,
        toolKind: message.toolKind,
        toolName: message.toolName,
        status: message.status,
        locations: message.locations?.map((loc) => normalizeCwdPath(loc, cwd)),
        ...(diff === undefined ? {} : { diff }),
        ...(message.detail === undefined ? {} : { detail: normalizeCwdPath(message.detail, cwd) }),
      });
    } else if (message.kind === 'ask_user' || message.kind === 'permission') {
      out.push({
        kind: message.kind,
        turnId: message.turnId,
        answeredOptionId: message.answeredOptionId,
        optionIds: message.options?.map((option) => option.optionId),
      });
    } else if (message.kind === 'turn_end') {
      out.push({
        kind: message.kind,
        turnId: message.turnId,
        stopReason: message.stopReason,
      });
    }
  }
  return out;
}

function summarizeDshAdapterRun(
  res: DshScenarioRunResult,
  frames: unknown[],
  cwd: string,
): Record<string, unknown> {
  return {
    eventTypes: [...new Set(res.allEvents.map((e) => e.type))],
    events: summarizeDshEvents(res.allEvents, cwd),
    messages: summarizeDshMessages(res.messages, cwd),
    remoteMessages: summarizeDshRemote(res.remoteMessages, cwd),
    httpEndpoints: res.httpCalls.map((c) => c.endpoint),
    respondCalls: res.respondCalls.map((c) => ({ kind: c.body.kind, value: c.body.value })),
    protocolNormalized: normalizeFrames(frames),
  };
}

describe(`dsh 适配器会话回放（protocol expected + 真实 DshAdapter / EngineTestDriver）`, () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cyberslots-dsh-cwd-'));
  const scenarios = listScenarios(ENGINE);

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(hoisted.userDataDir, { recursive: true, force: true });
  });

  it('场景目录非空且按职责显式声明 production-composition / adapter / normalize-only driverType（防隐式兜底）', () => {
    expect(scenarios.length).toBeGreaterThan(0);
    for (const scenario of scenarios) {
      const expected = scenario === 'basic-turn' ? 'production-composition' : 'adapter';
      expect(inferDriverType(readMeta({ engine: ENGINE, scenario }))).toBe(expected);
    }
  });

  it('信封筛选：只取 channel:ws / direction:in 的 payload，http 与出站帧不参与归一化', () => {
    const frames = [
      {
        channel: 'http',
        direction: 'out',
        payload: { type: 'event', event: { type: 'turn/start', seq: 1, time: 1, data: { turn: 9 } } },
      },
      { channel: 'ws', direction: 'out', payload: { type: 'follow.open' } },
      {
        channel: 'ws',
        direction: 'in',
        payload: {
          type: 'item',
          value: {
            type: 'assistant-stream',
            frame: {
              type: 'chunk',
              attemptId: 'a1',
              revision: 2,
              index: 0,
              time: 2,
              chunk: { type: 'text-delta', text: 'hi' },
            },
          },
        },
      },
    ];
    const normalized = normalizeFrames(frames);
    expect(normalized).toHaveLength(1);
    expect(normalized[0]).toMatchObject({ kind: 'textDelta', text: 'hi' });
  });

  for (const scenario of scenarios) {
    const ref: ScenarioRef = { engine: ENGINE, scenario };

      it(`${scenario}：真实 DshAdapter + EngineTestDriver 行为与 expected.json 全对齐`, async () => {
        const mode = snapshotMode();
        assertRecordAllowed(mode);
        const meta = readMeta(ref);
        expect(meta.normalizer, `${scenario}/snapshot.json 的 normalizer 与测试不符`).toBe(
          'dsh.normalizeFollowItem',
        );
        expect(meta.description.length, `${scenario} 缺少 description`).toBeGreaterThan(0);
        expect(meta.source, `${scenario}/snapshot.json 必须标注 source:'recorded'`).toBe('recorded');
        expect(meta.protocolGen, `${scenario}/snapshot.json 缺少 protocolGen`).toBeTruthy();

        const frames = readWireFrames(ref);
        const res = await runDshAdapterScenario(scenario, cwd);
        expect(res.violations).toEqual([]);
        expect(res.allEvents.length).toBeGreaterThan(0);
        expect(res.messages.length).toBeGreaterThan(0);
        expect(res.remoteMessages.length).toBeGreaterThan(0);
        expect(res.messages.every((m) => typeof m.id === 'string' && m.id.length > 0)).toBe(true);
        expect(res.remoteMessages.every((m) => typeof m.id === 'string' && m.id.length > 0)).toBe(true);
        assertBuildStreamProjection(res.messages, res.remoteMessages, `dsh/${scenario}`);

        const summary = normalizeTokens(summarizeDshAdapterRun(res, frames, cwd));
        const serialized = stableStringify(summary);
        if (mode === 'refresh') {
          writeExpected(ref, summary);
        } else if (mode !== 'eval') {
          const expected = readExpected(ref);
          expect(serialized, `${scenario} DshAdapter 行为或协议与期望不符`).toBe(
            stableStringify(expected),
          );
        }

        const protocolEvents = normalizedEventsOf(normalizeFrames(frames));
        if (scenario === 'background') {
          const text = frames.map((frame) => JSON.stringify(frame)).join('\n');
          expect(text, 'background 场景没有 subagent/catalog 帧（后台子代理未登记）').toContain('subagent/catalog');
          expect(text, 'background 场景没有 tool/call 帧（连派发都没有）').toContain('tool/call');
          const activeBg = res.preDisposeEvents.filter(
            (event) => event.type === 'background.task.upsert' || (event.type === 'background.status' && event.alive > 0),
          );
          assertScenarioOutcome('background', {
            scenario: 'background',
            errors: 0,
            answerErrors: [],
            backgroundTasks: activeBg.length,
            backgroundActive: activeBg.length > 0 ? 1 : 0,
            lifecycleEvents: res.preDisposeEvents,
          }, cwd, 'dsh');
        }
        if (scenario === 'plan') {
          const planModes = frames.filter((frame) => {
            const text = JSON.stringify(frame);
            return text.includes('"plan/mode"') && text.includes('"active":true');
          });
          expect(planModes.length, 'plan 场景没有 plan/mode{active:true} 帧').toBeGreaterThan(0);
        }
        if (scenario === 'compact') {
          const phases = meta.phases;
          if (phases === undefined || phases.length !== 2) {
            throw new Error('compact: 录制缺少 phases 两段边界');
          }
          const phase2Text = frames.slice(phases[0]!.frames).map((frame) => JSON.stringify(frame)).join('\n');
          expect(phase2Text, 'compact 第二段没有 compaction/start').toContain('compaction/start');
          expect(phase2Text, 'compact 第二段没有 compaction/end').toContain('compaction/end');
        }
        if (scenario === 'resume') {
          const phases = meta.phases;
          if (phases === undefined || phases.length !== 2) {
            throw new Error('resume: 录制缺少 phases 两段边界');
          }
          const phase2 = frames.slice(phases[0]!.frames);
          const outUrls = phase2
            .filter((frame) => isRecord(frame) && frame.channel === 'http' && frame.direction === 'out')
            .map((frame) => (isRecord(frame) && isRecord(frame.payload) ? String(frame.payload.url ?? '') : ''));
          expect(
            outUrls.some((url) => url.endsWith('/api/session/projections')),
            'resume 第二段没有做会话存在性探针（session/projections）',
          ).toBe(true);
          expect(
            outUrls.some((url) => url.endsWith('/api/session/create')),
            'resume 第二段出现了 session/create（等于新建会话）',
          ).toBe(false);
          expect(res.httpCalls.some((c) => c.endpoint === 'session/projections')).toBe(true);
        }
        if (scenario === 'approval') {
          const approval = protocolEvents.find((event) => event.kind === 'approvalRequested');
          expect(approval, 'approval 场景缺少 approvalRequested').toBeDefined();
          expect(['bash', 'write']).toContain(approval?.toolName);
          expect(
            protocolEvents.some((event) => event.kind === 'toolResult'),
            'approval 场景缺少被审批工具的结果帧',
          ).toBe(true);
          expect(res.respondCalls.some((c) => c.body.kind === 'result' && c.body.value === 'allowed-once')).toBe(true);
        }
        if (scenario === 'question' || scenario === 'question-multi') {
          expect(res.respondCalls.some((c) => c.body.kind === 'result')).toBe(true);
        }
        if (scenario === 'cancel') {
          expect(res.httpCalls.some((c) => c.endpoint === 'session/cancel')).toBe(true);
        }
        if (scenario === 'steer') {
          expect(
            res.preDisposeEvents.some((e) => e.type === 'steer.confirmed' && e.messageId === 'replay-steer-1' && e.turnId === 1),
            'steer 场景应由 recorded user/message(rpcId) 真实触发 steer.confirmed',
          ).toBe(true);
          expect(res.preDisposeEvents.some((e) => e.type === 'steer.cancelled')).toBe(false);
        }
        if (scenario === 'subagent') {
          const catalog = protocolEvents.find((event) => event.kind === 'subagentCatalog');
          const settled = protocolEvents.find((event) => event.kind === 'subagentSettled');
          expect(catalog, 'subagent 场景缺少 subagentCatalog').toBeDefined();
          expect(settled, 'subagent 场景缺少 subagentSettled').toBeDefined();
          const catalogChildId = structuralChildId(catalog?.childId, 'subagentCatalog.childId');
          const settledChildId = structuralChildId(settled?.childId, 'subagentSettled.childId');
          expect(settledChildId, 'subagentSettled 与 subagentCatalog 应指向同一子代理').toBe(catalogChildId);
          expect('<text:length=36>').toMatch(WIRE_PLACEHOLDER_RE);
          expect('<redacted:string:length=36>').toMatch(WIRE_PLACEHOLDER_RE);
        }
        if (scenario === 'tool-result-v4') {
          const calls = protocolEvents.filter((event) => event.kind === 'toolCall');
          const results = protocolEvents.filter((event) => event.kind === 'toolResult');
          expect(calls.length, 'tool-result-v4 缺少 toolCall').toBeGreaterThanOrEqual(1);
          expect(results.length, 'tool-result-v4 应收敛多个结果形态').toBeGreaterThanOrEqual(2);
          const callIds = new Set(calls.map((call) => call.callId));
          expect(
            results.some((r) => callIds.has(r.callId)),
            'tool-result-v4 的结果帧没有一个能对上调用卡 callId',
          ).toBe(true);
        }
        if (scenario === 'snapshot-projections') {
          const snapshot = protocolEvents.find((event) => event.kind === 'followSnapshot');
          if (snapshot?.kind !== 'followSnapshot') {
            throw new Error('snapshot-projections 缺少 followSnapshot');
          }
          const window = snapshot.events;
          expect(Array.isArray(window), 'followSnapshot.events 必须是数组').toBe(true);
          expect(Array.isArray(window) ? window.length : 0, 'followSnapshot 必须带历史窗口').toBeGreaterThan(0);
          expect(snapshot.contextPressure, 'followSnapshot 缺少 contextPressure 投影').toBeDefined();
        }
      });
  }
});
